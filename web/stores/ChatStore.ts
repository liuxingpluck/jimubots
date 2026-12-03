/**
 * 积木 AI 机器人统一连续聊天流与并发执行会话状态切片（Zustand 5）：
 * 1. 切换或选中机器人时加载该机器人完整连续历史聊天记录（GET ./api/bots/:botId/messages）；
 * 2. 支持不阻塞输入框的无限连发，每条跨秒消息开跑独立 20 位并发会话并原地替换回复，绝不清屏重置历史；
 * 3. 支持按 sessionId 滚动定位高亮消息与右侧打开 AntD Timeline 执行轨迹日志抽屉。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as botStoreMod from './BotStore.ts';
import * as dispatchHelper from './ChatDispatchHelper.ts';
import * as streamHelper from './ChatStreamHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';
import * as logHelper from './SessionLogHelper.ts';

/** 机器人连续聊天流与并发会话日志状态切片接口定义。 */
export interface ChatStoreState {
  readonly activeBotId: string;                                             /** 当前连续聊天流归属机器人 ID */
  readonly timelineEntries: readonly types.ChatStreamEntry[];               /** 主聊天流展示条目数组 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;   /** 当前并发运行中的会话状态字典 */
  readonly pendingDispatches: number;                                       /** 尚未拿到 202 会话编号的派发计数 */
  readonly loadingMessages: boolean;                                        /** 是否正在加载机器人连续聊天历史 */
  readonly highlightedSessionId: string;                                    /** 会话地图定位跳转高亮的 20 位会话 ID */
  readonly locateTick: number;                                              /** 每次触发定位跳转自增计数（驱动滚动） */
  readonly errorMessage: string;                                            /** 最近一次对话错误提示 */
  readonly logDrawerOpen: boolean;                                          /** 右侧执行轨迹日志抽屉开关 */
  readonly logTargetSessionId: string;                                      /** 日志抽屉当前查看的 20 位会话 ID */
  readonly logViewMode: types.SessionLogViewMode;                           /** 执行轨迹抽屉当前展示视图 */
  readonly logPath: string;                                                 /** 服务端切片日志磁盘绝对路径 */
  readonly logLines: readonly string[];                                     /** 当前加载的执行轨迹日志行列表 */
  readonly loadingLog: boolean;                                             /** 是否正在拉取会话执行轨迹日志 */
  readonly logError: string;                                                /** 读取执行轨迹日志失败文案 */
  readonly loadBotMessages: (input: {
    readonly botId: string;
    readonly limit?: number;
    readonly silent?: boolean;
  }) => Promise<void>;                                                      /** 加载并同步指定机器人的全部连续聊天记录 */
  readonly clearForBotSwitch: (input: { readonly botId: string }) => void;  /** 切换机器人时重置旧流并准备加载新流 */
  readonly locateSessionInStream: (input: {
    readonly sessionId: string;
  }) => void;                                                               /** 在连续聊天流中滚动并高亮指定会话消息 */
  readonly sendMessage: (input: {
    readonly botId: string;
    readonly botName: string;
    readonly model?: string;
    readonly text: string;
    readonly forkFromSessionId?: string;
  }) => Promise<string | undefined>;                                        /** 非阻塞发送消息并挂载独立并发 SSE */
  readonly stopSessionById: (input: {
    readonly sessionId: string;
  }) => Promise<void>;                                                      /** 独立手动停止指定 20 位运行中会话 */
  readonly openSessionLog: (input: {
    readonly sessionId: string;
    readonly viewMode?: types.SessionLogViewMode;
  }) => Promise<void>;                                                      /** 点击消息打开并加载对应会话轨迹日志 */
  readonly setLogViewMode: (input: {
    readonly viewMode: types.SessionLogViewMode;
  }) => void;                                                               /** 切换执行轨迹抽屉视图模式 */
  readonly refreshSessionLog: (input?: {
    readonly silent?: boolean;
  }) => Promise<void>;                                                      /** 刷新当前抽屉中的会话轨迹日志 */
  readonly closeSessionLog: () => void;                                     /** 关闭右侧执行轨迹日志抽屉 */
  readonly disposeStream: () => void;                                       /** 卸载并关闭全部活跃 SSE 流连接 */
}

/** 全局连续聊天流请求序号，防止快慢并发响应乱序覆盖。 */
let botMessagesRequestSeq = 0;

/** 全局连续聊天流与并发日志 Store 实例。 */
export const useChatStore = zustand.create<ChatStoreState>(
  storeMiddleware.withStateLogging<ChatStoreState>({
    storeName: 'ChatStore',
    creator: (set, get) => ({
      activeBotId: '',
      timelineEntries: [],
      runningTurns: {},
      pendingDispatches: 0,
      loadingMessages: false,
      highlightedSessionId: '',
      locateTick: 0,
      errorMessage: '',
      logDrawerOpen: false,
      logTargetSessionId: '',
      logViewMode: 'timeline',
      logPath: '',
      logLines: [],
      loadingLog: false,
      logError: '',

      /** 切换机器人前清理旧 SSE 流并重置加载视图。 */
      clearForBotSwitch(input): void {
        const cleanBotId = input.botId.trim();
        botMessagesRequestSeq += 1;
        dispatchHelper.bumpViewEpoch();
        streamHelper.closeAllStreams();
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'clearForBotSwitch',
          reason: `切换至机器人 ${cleanBotId} 连续聊天流`,
          fn: () =>
            set({
              activeBotId: cleanBotId,
              timelineEntries: [],
              runningTurns: {},
              pendingDispatches: 0,
              loadingMessages: true,
              highlightedSessionId: '',
              errorMessage: '',
            }),
        });
      },

      /** 加载指定机器人的连续聊天流并自动接管活跃 running 并发会话 SSE。 */
      async loadBotMessages(input): Promise<void> {
        const cleanBotId = input.botId.trim();
        if (cleanBotId.length === 0) return;

        const silent = input.silent === true;
        const isSwitchingBot = get().activeBotId !== cleanBotId;
        if (!isSwitchingBot && silent && get().pendingDispatches > 0) return;

        botMessagesRequestSeq += 1;
        const mySeq = botMessagesRequestSeq;
        if (isSwitchingBot) {
          dispatchHelper.bumpViewEpoch();
          streamHelper.closeAllStreams();
          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'loadBotMessages',
            reason: `切换机器人 ${cleanBotId} 并加载连续聊天记录`,
            fn: () =>
              set({
                activeBotId: cleanBotId,
                timelineEntries: [],
                runningTurns: {},
                pendingDispatches: 0,
                loadingMessages: true,
                highlightedSessionId: '',
                errorMessage: '',
              }),
          });
        }
        if (!isSwitchingBot && !silent) {
          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'loadBotMessages',
            reason: `刷新机器人 ${cleanBotId} 连续聊天记录`,
            fn: () => set({ loadingMessages: true, errorMessage: '' }),
          });
        }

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

          streamHelper.closeAllStreams();
          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'loadBotMessages',
            reason: `已载入机器人 ${cleanBotId} 共 ${String(messages.length)} 条连续消息`,
            fn: () =>
              set({
                activeBotId: cleanBotId,
                timelineEntries: built.entries,
                runningTurns: built.runningTurns,
                loadingMessages: false,
                errorMessage: '',
              }),
          });

          for (const turn of Object.values(built.runningTurns)) {
            streamHelper.attachConcurrentSessionStream({
              sessionId: turn.sessionId,
              botId: cleanBotId,
              runEntryId: turn.entryId,
              promptText: turn.promptText,
              baseTranscriptLen: turn.baseTranscriptLen,
              getTimelineEntries: () => get().timelineEntries,
              getRunningTurns: () => get().runningTurns,
              updateChatState: (patch) => set(patch),
            });
          }
        } catch (err: unknown) {
          if (mySeq !== botMessagesRequestSeq) return;

          const selectedBotId = botStoreMod.useBotStore.getState().selectedBotId;
          if (selectedBotId.length > 0 && selectedBotId !== cleanBotId) return;

          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'loadBotMessages',
            reason: '加载机器人连续聊天记录失败',
            fn: () => set({ loadingMessages: false, errorMessage: timelineHelper.readErrorText({ err }) }),
          });
        }
      },

      /** 在连续聊天流中滚动并高亮对应 20 位并发会话的消息。 */
      locateSessionInStream(input): void {
        const cleanId = input.sessionId.trim();
        if (cleanId.length === 0) return;

        const hasMatch = get().timelineEntries.some((item) => item.sessionId === cleanId);
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'locateSessionInStream',
          reason: `在连续对话流中滚动定位并高亮会话 ${cleanId}`,
          fn: () => set((prev) => ({ highlightedSessionId: cleanId, locateTick: prev.locateTick + 1 })),
        });
        if (!hasMatch && get().activeBotId.length > 0) {
          void get().loadBotMessages({ botId: get().activeBotId, limit: 500, silent: true }).then(() => {
            set((prev) => ({ highlightedSessionId: cleanId, locateTick: prev.locateTick + 1 }));
          });
        }
      },

      /** 非阻塞并发提交对话消息，直接在连续聊天流底部追加并生成独立 20 位并发会话。 */
      async sendMessage(input): Promise<string | undefined> {
        let activeModel = '';
        if (input.model !== undefined && input.model.trim().length > 0) {
          activeModel = input.model.trim();
        }
        if (activeModel.length === 0) {
          const botState = botStoreMod.useBotStore.getState();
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
        return dispatchHelper.dispatchConcurrentMessage({
          botId: input.botId,
          botName: input.botName,
          model: optionalModel,
          text: input.text,
          forkFromSessionId: input.forkFromSessionId,
          getSnapshot: () => get(),
          setPatch: (updater) => set(updater),
          patchDirect: (patch) => set(patch),
        });
      },

      /** 独立喊停指定 20 位并发运行中会话并同步其最终轨迹状态。 */
      async stopSessionById(input): Promise<void> {
        await dispatchHelper.stopSingleSession({
          sessionId: input.sessionId,
          getSnapshot: () => get(),
          patchDirect: (patch) => set(patch),
          refreshLogIfMatching: async (sid) => {
            if (get().logDrawerOpen && get().logTargetSessionId === sid) {
              await get().refreshSessionLog({ silent: true });
            }
          },
        });
      },

      /** 切换执行轨迹抽屉展示视图模式（时间轨迹 / 链路矩阵 / 原始日志）。 */
      setLogViewMode(input): void {
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'setLogViewMode',
          reason: `切换执行轨迹视图为 ${input.viewMode}`,
          fn: () => set({ logViewMode: input.viewMode }),
        });
      },

      /** 点击消息打开右侧抽屉并拉取对应 20 位会话完整服务端执行日志。 */
      async openSessionLog(input): Promise<void> {
        const cleanId = input.sessionId.trim();
        if (cleanId.length === 0) return;

        let nextViewMode: types.SessionLogViewMode = 'timeline';
        if (input.viewMode !== undefined) {
          nextViewMode = input.viewMode;
        }
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'openSessionLog',
          reason: `打开右侧抽屉查看会话 ${cleanId} 执行轨迹日志`,
          fn: () =>
            set({
              logDrawerOpen: true,
              logTargetSessionId: cleanId,
              logViewMode: nextViewMode,
              logPath: '',
              logLines: [],
              loadingLog: true,
              logError: '',
            }),
        });
        await logHelper.loadSessionLogIntoDrawer({
          sessionId: cleanId,
          silent: false,
          getCurrentTargetId: () => get().logTargetSessionId,
          getCurrentLines: () => get().logLines,
          patchState: (patch) => set(patch),
        });
      },

      /** 刷新当前抽屉打开会话的最新执行轨迹日志。 */
      async refreshSessionLog(input): Promise<void> {
        const targetId = get().logTargetSessionId;
        if (!get().logDrawerOpen || targetId.length === 0) return;

        await logHelper.loadSessionLogIntoDrawer({
          sessionId: targetId,
          silent: input !== undefined && input.silent === true,
          getCurrentTargetId: () => get().logTargetSessionId,
          getCurrentLines: () => get().logLines,
          patchState: (patch) => set(patch),
        });
      },

      /** 关闭右侧会话执行轨迹日志抽屉。 */
      closeSessionLog(): void {
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'closeSessionLog',
          reason: '关闭会话执行轨迹日志抽屉',
          fn: () => set({ logDrawerOpen: false }),
        });
      },

      /** 清理全部并发 SSE 订阅连接。 */
      disposeStream(): void {
        streamHelper.closeAllStreams();
      },
    }),
  }),
);
