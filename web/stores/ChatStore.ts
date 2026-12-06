/**
 * 积木 AI 机器人统一连续聊天流与并发执行会话状态切片（Zustand 5）：
 * 1. 切换或选中机器人时加载该机器人完整连续历史聊天记录（GET ./api/bots/:botId/messages）；
 * 2. 支持不阻塞输入框的无限连发，每条跨秒消息开跑独立 20 位并发会话并原地替换回复，绝不清屏重置历史；
 * 3. 已将 MapStore 归位同层 web/stores/，彻底清除 stores -> plugins 反向依赖；
 * 4. 调用方：App.tsx、BotSidebar.tsx、ChatPane.tsx、SessionMapPane.tsx、MapInspector.tsx、WorkspacesView.tsx。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as thinkingEffortUtils from '../utils/ThinkingEffortUtils.ts';
import * as botStoreMod from './BotStore.ts';
import * as dispatchHelper from './ChatDispatchHelper.ts';
import * as pollHelper from './ChatPollHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';
import * as mapStoreMod from './MapStore.ts';

/** 机器人连续聊天流与并发会话状态切片接口定义。 */
export interface ChatStoreState extends pollHelper.ChatMutableSlice {
  /** 是否正在加载机器人连续聊天历史记录。 */
  readonly loadingMessages: boolean;
  /** 从会话地图定位跳转高亮的 20 位会话编号。 */
  readonly highlightedSessionId: string;
  /** 每次触发定位跳转递增计数器（驱动 Virtuoso 平滑滚动）。 */
  readonly locateTick: number;
  /** 加载并同步指定机器人的全部连续聊天记录。 */
  readonly loadBotMessages: (input: {
    /** 目标机器人唯一 ID。 */
    readonly botId: string;
    /** 可选返回历史消息条数上限。 */
    readonly limit?: number;
    /** 是否静默拉取（静默模式不显示顶部加载胶囊）。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 切换机器人时停止旧轮询、重置当前对话流并进入加载态。 */
  readonly clearForBotSwitch: (input: {
    /** 即将切换进入的目标机器人 ID。 */
    readonly botId: string;
  }) => void;
  /** 在连续聊天流中滚动定位并高亮指定 20 位并发会话消息。 */
  readonly locateSessionInStream: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 非阻塞发送消息并挂载 2 秒静默轮询。 */
  readonly sendMessage: (input: {
    /** 目标机器人唯一 ID。 */
    readonly botId: string;
    /** 目标机器人展示名称。 */
    readonly botName: string;
    /** 可选单次模型覆盖标识。 */
    readonly model?: string;
    /** 可选思考强度档位（未传时自动读取该机器人持久化偏好）。 */
    readonly thinkingEffort?: types.ThinkingEffort;
    /** 可选 CLI 工具执行模式（approve 审核确认 / auto 自动放行）。 */
    readonly executionMode?: 'auto' | 'approve';
    /** 发送正文内容。 */
    readonly text: string;
    /** 可选分叉血缘父会话编号。 */
    readonly forkFromSessionId?: string;
  }) => Promise<string | undefined>;
  /** 独立手动停止指定 20 位运行中并发会话。 */
  readonly stopSessionById: (input: {
    /** 待停止的 20 位会话编号。 */
    readonly sessionId: string;
  }) => Promise<void>;
  /** 卸载并关闭全部活跃并发会话轮询定时器。 */
  readonly disposePolls: () => void;
}

/** 全局连续聊天流请求序号，防止快慢并发响应乱序覆盖。 */
let botMessagesRequestSeq = 0;

/**
 * 检查聊天流中是否仍存在尚未拿到 202 会话编号的乐观派发占位（内部辅助）。
 * @param input 当前聊天流条目列表包装。
 * @returns 存在未受理乐观占位返回 true。
 */
function hasPendingOptimisticDispatch(input: {
  /** 当前连续聊天流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
}): boolean {
  return input.entries.some((item) => item.role === 'running-turn' && item.sessionId.length === 0);
}

/**
 * 全局机器人连续聊天流 Zustand 5 Store 实例。
 * 调用方：App.tsx、BotSidebar.tsx、ChatPane.tsx、SessionMapPane.tsx、MapInspector.tsx、WorkspacesView.tsx。
 */
export const useChatStore = zustand.create<ChatStoreState>((set, get) => {
  /** 传给派发与轮询辅助模块的精简 Store 读写句柄（直传 Zustand get / set）。 */
  const storeAccess: pollHelper.ChatStoreAccess = { get, set };

  return {
    activeBotId: '',
    timelineEntries: [],
    runningTurns: {},
    loadingMessages: false,
    highlightedSessionId: '',
    locateTick: 0,
    errorMessage: '',

    /** 切换机器人前清理旧轮询任务并重置加载视图。 */
    clearForBotSwitch(input): void {
      const cleanBotId = input.botId.trim();
      botMessagesRequestSeq += 1;
      pollHelper.stopAllPolls();
      set({
        activeBotId: cleanBotId,
        timelineEntries: [],
        runningTurns: {},
        loadingMessages: true,
        highlightedSessionId: '',
        errorMessage: '',
      });
    },

    /** 加载指定机器人的连续聊天流并自动接管活跃 running 并发会话轮询。 */
    async loadBotMessages(input): Promise<void> {

      //==========================================================
      //  1. 校验机器人编号并在存在未受理乐观派发时跳过静默覆写
      //==========================================================
      const cleanBotId = input.botId.trim();
      if (cleanBotId.length === 0) return;

      const silent = input.silent === true;
      const isSwitchingBot = get().activeBotId !== cleanBotId;
      if (!isSwitchingBot && silent && hasPendingOptimisticDispatch({ entries: get().timelineEntries })) {
        return;
      }

      botMessagesRequestSeq += 1;
      /** 本次聊天记录拉取请求的唯一递增序号。 */
      const mySeq = botMessagesRequestSeq;
      if (isSwitchingBot) {
        pollHelper.stopAllPolls();
        set({
          activeBotId: cleanBotId,
          timelineEntries: [],
          runningTurns: {},
          loadingMessages: true,
          highlightedSessionId: '',
          errorMessage: '',
        });
      }
      if (!isSwitchingBot && !silent) {
        set({ loadingMessages: true, errorMessage: '' });
      }

      //==========================================================
      //  2. 向服务端拉取连续聊天记录并校验序号与当前选中机器人
      //==========================================================
      try {
        const messages = await apiClient.fetchBotMessages({
          botId: cleanBotId,
          limit: input.limit,
          silent,
        });
        if (mySeq !== botMessagesRequestSeq) return;

        const selectedBotId = botStoreMod.useBotStore.getState().selectedBotId;
        if (selectedBotId.length > 0 && selectedBotId !== cleanBotId) return;

        const matchedBot = botStoreMod.useBotStore.getState().bots.find((item) => item.id === cleanBotId);
        let botName = cleanBotId;
        if (matchedBot !== undefined && matchedBot.name.trim().length > 0) {
          botName = matchedBot.name;
        }
        const built = timelineHelper.buildEntriesFromBotMessages({
          messages,
          botId: cleanBotId,
          botName,
        });

        //==========================================================
        //  3. 同步聊天流条目并为全部运行中并发会话挂接 2 秒轮询
        //==========================================================
        pollHelper.stopAllPolls();
        set({
          activeBotId: cleanBotId,
          timelineEntries: built.entries,
          runningTurns: built.runningTurns,
          loadingMessages: false,
          errorMessage: '',
        });

        for (const turn of Object.values(built.runningTurns)) {
          pollHelper.startConcurrentSessionPoll({
            sessionId: turn.sessionId,
            botId: cleanBotId,
            runEntryId: turn.entryId,
            promptText: turn.promptText,
            baseTranscriptLen: turn.baseTranscriptLen,
            store: storeAccess,
          });
        }
      } catch (err: unknown) {
        if (mySeq !== botMessagesRequestSeq) return;

        const selectedBotId = botStoreMod.useBotStore.getState().selectedBotId;
        if (selectedBotId.length > 0 && selectedBotId !== cleanBotId) return;

        set({
          loadingMessages: false,
          errorMessage: errorUtils.extractErrorMessage({ err, fallback: '加载对话历史失败' }),
        });
      }
    },

    /** 在连续聊天流中滚动并高亮对应 20 位并发会话的消息（已在加载时不重复并发拉取）。 */
    locateSessionInStream(input): void {
      const cleanId = input.sessionId.trim();
      if (cleanId.length === 0) return;

      const hasMatch = get().timelineEntries.some((item) => item.sessionId === cleanId);
      set((prev) => ({ highlightedSessionId: cleanId, locateTick: prev.locateTick + 1 }));
      if (!hasMatch && get().activeBotId.length > 0 && !get().loadingMessages) {
        void get().loadBotMessages({ botId: get().activeBotId, limit: 500, silent: true }).then(() => {
          if (get().highlightedSessionId === cleanId) {
            set((prev) => ({ locateTick: prev.locateTick + 1 }));
          }
        });
      }
    },

    /** 非阻塞并发提交对话消息，直接在连续聊天流底部追加并生成独立 20 位并发会话。 */
    async sendMessage(input): Promise<string | undefined> {
      /** 解析最终生效的模型标识（优先本次覆盖 -> 按机器人偏好 -> 机器人默认模型）。 */
      let activeModel = '';
      if (input.model !== undefined && input.model.trim().length > 0) {
        activeModel = input.model.trim();
      }
      const botState = botStoreMod.useBotStore.getState();
      if (activeModel.length === 0) {
        const savedOverride = botState.selectedModelByBot[input.botId];
        if (typeof savedOverride === 'string' && savedOverride.trim().length > 0) {
          activeModel = savedOverride.trim();
        }
        if (activeModel.length === 0) {
          const matchedBot = botState.bots.find((item) => item.id === input.botId);
          if (matchedBot !== undefined && matchedBot.model.trim().length > 0) {
            activeModel = matchedBot.model.trim();
          }
        }
      }
      let optionalModel: string | undefined;
      if (activeModel.length > 0) {
        optionalModel = activeModel;
      }
      const modelSpec = thinkingEffortUtils.resolveModelReasoningSpec({
        models: botState.models,
        modelId: activeModel,
      });
      let activeEffort: types.ThinkingEffort | undefined;
      if (modelSpec.reasoningLevels.length > 0) {
        if (input.thinkingEffort !== undefined) {
          const normalized = thinkingEffortUtils.normalizeThinkingEffort({
            value: input.thinkingEffort,
          });
          if (normalized !== 'default' && modelSpec.reasoningLevels.includes(normalized)) {
            activeEffort = normalized;
          }
        }
        if (activeEffort === undefined) {
          activeEffort = thinkingEffortUtils.resolveEffectiveThinkingEffort({
            scopeKey: `bot:${input.botId}`,
            modelId: activeModel,
            levels: modelSpec.reasoningLevels,
            defaultLevel: modelSpec.defaultReasoningLevel,
          });
        }
      }

      return dispatchHelper.dispatchConcurrentMessage({
        botId: input.botId,
        botName: input.botName,
        model: optionalModel,
        thinkingEffort: activeEffort,
        executionMode: input.executionMode,
        text: input.text,
        forkFromSessionId: input.forkFromSessionId,
        store: storeAccess,
      });
    },

    /** 独立喊停指定 20 位并发运行中会话并同步其最终轨迹状态。 */
    async stopSessionById(input): Promise<void> {
      await dispatchHelper.stopSingleSession({
        sessionId: input.sessionId,
        store: storeAccess,
      });
    },

    /** 清理全部并发会话轮询句柄。 */
    disposePolls(): void {
      pollHelper.stopAllPolls();
    },
  };
});

/**
 * 显式切换当前激活机器人并联动清空会话地图选中态、重拉新机器人连续聊天流（替代原总线事件广播）。
 * 调用方：web/plugins/bots-chat/BotSidebar.tsx、web/plugins/workspaces/WorkspacesView.tsx。
 * @param input 目标机器人唯一 ID 包装对象。
 * @returns 无返回值。
 */
export function switchActiveBot(input: {
  /** 待切换的目标机器人唯一 ID。 */
  readonly botId: string;
}): void {
  const cleanBotId = input.botId.trim();
  if (cleanBotId.length === 0) return;

  const changed = botStoreMod.useBotStore.getState().selectBot({ botId: cleanBotId });
  if (!changed) return;

  mapStoreMod.useMapStore.getState().clearForBotSwitch();
  const chatStore = useChatStore.getState();
  chatStore.clearForBotSwitch({ botId: cleanBotId });
  void chatStore.loadBotMessages({ botId: cleanBotId });
}
