/**
 * 积木 AI 会话列表与多会话并发实时对话状态切片（Zustand 5）：
 * 1. 支持不阻塞输入框的无限连发，每条并发消息自动生成独立 20 位会话并挂载独立 SSE 流；
 * 2. 支持单条运行中消息的独立手动停止；
 * 3. 支持点击任意消息打开右侧抽屉拉取展示该 20 位会话完整执行轨迹日志。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as webBusMod from '../core/WebBus.ts';
import * as botStoreMod from './BotStore.ts';
import * as dispatchHelper from './ChatDispatchHelper.ts';
import * as streamHelper from './ChatStreamHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';
import * as logHelper from './SessionLogHelper.ts';

/** 会话与并发消息流状态切片接口定义。 */
export interface ChatStoreState {
  readonly sessions: readonly types.SessionSummary[];                       /** 当前机器人的历史会话摘要列表 */
  readonly activeSessionId: string;                                         /** 最近激活或选中的 20 位会话 ID */
  readonly activeDetail: types.SessionDetail | undefined;                   /** 最近激活会话的详情快照 */
  readonly timelineEntries: readonly types.ChatStreamEntry[];               /** 主聊天流展示条目数组 */
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;   /** 当前并发运行中的会话状态字典 */
  readonly pendingDispatches: number;                                       /** 尚未拿到 202 会话编号的派发计数 */
  readonly loadingSessions: boolean;                                        /** 是否正在拉取历史会话列表 */
  readonly loadingDetail: boolean;                                          /** 是否正在加载单个历史会话详情 */
  readonly errorMessage: string;                                            /** 最近一次对话错误提示 */
  readonly logDrawerOpen: boolean;                                          /** 右侧执行轨迹日志抽屉开关 */
  readonly logTargetSessionId: string;                                      /** 日志抽屉当前查看的 20 位会话 ID */
  readonly logPath: string;                                                 /** 服务端切片日志磁盘绝对路径 */
  readonly logLines: readonly string[];                                     /** 当前加载的执行轨迹日志行列表 */
  readonly loadingLog: boolean;                                             /** 是否正在拉取会话执行轨迹日志 */
  readonly logError: string;                                                /** 读取执行轨迹日志失败文案 */
  readonly loadSessions: (input: {
    readonly botId: string;
    readonly silent?: boolean;
  }) => Promise<void>;                                                      /** 刷新指定机器人最近会话列表 */
  readonly selectSession: (input: {
    readonly sessionId: string;
  }) => Promise<void>;                                                      /** 打开历史会话并按需续连运行中 SSE */
  readonly startNewSession: () => void;                                     /** 重置进入全新空白对话窗口 */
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
  }) => Promise<void>;                                                      /** 点击消息打开并加载对应会话轨迹日志 */
  readonly refreshSessionLog: (input?: {
    readonly silent?: boolean;
  }) => Promise<void>;                                                      /** 刷新当前抽屉中的会话轨迹日志 */
  readonly closeSessionLog: () => void;                                     /** 关闭右侧执行轨迹日志抽屉 */
  readonly disposeStream: () => void;                                       /** 卸载并关闭全部活跃 SSE 流连接 */
}

/** 全局并发会话与日志观察 Store 实例。 */
export const useChatStore = zustand.create<ChatStoreState>(
  storeMiddleware.withStateLogging<ChatStoreState>({
    storeName: 'ChatStore',
    creator: (set, get) => ({
      sessions: [],
      activeSessionId: '',
      activeDetail: undefined,
      timelineEntries: [],
      runningTurns: {},
      pendingDispatches: 0,
      loadingSessions: false,
      loadingDetail: false,
      errorMessage: '',
      logDrawerOpen: false,
      logTargetSessionId: '',
      logPath: '',
      logLines: [],
      loadingLog: false,
      logError: '',

      /** 刷新当前选中机器人的最近会话摘要列表。 */
      async loadSessions(input): Promise<void> {
        if (input.botId.trim().length === 0) return;

        const silent = input.silent === true;
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'loadSessions',
          reason: `拉取机器人 ${input.botId} 最近会话`,
          fn: () => set({ loadingSessions: true }),
        });
        try {
          const list = await apiClient.fetchSessions({ botId: input.botId, limit: 100, silent });
          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'loadSessions',
            reason: '更新机器人历史会话列表',
            fn: () => set({ sessions: list, loadingSessions: false }),
          });
        } catch (err: unknown) {
          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'loadSessions',
            reason: '拉取历史会话失败',
            fn: () => set({ loadingSessions: false, errorMessage: timelineHelper.readErrorText({ err }) }),
          });
        }
      },

      /** 切换到指定历史会话并载入完整虚拟流轨迹。 */
      async selectSession(input): Promise<void> {
        const cleanId = input.sessionId.trim();
        if (cleanId.length === 0) return;

        dispatchHelper.bumpViewEpoch();
        streamHelper.closeAllStreams();
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'selectSession',
          reason: `打开历史会话 ${cleanId}`,
          fn: () =>
            set({
              activeSessionId: cleanId,
              loadingDetail: true,
              runningTurns: {},
              pendingDispatches: 0,
              errorMessage: '',
            }),
        });
        webBusMod.webBus.emit({
          from: 'ChatStore',
          event: 'session/selected',
          payload: { sessionId: cleanId },
          reason: '通知会话切换事件',
        });

        try {
          const detail = await apiClient.fetchSessionDetail({ sessionId: cleanId });
          if (get().activeSessionId !== cleanId) return;

          const entries = timelineHelper.buildEntriesFromDetail({ detail });
          const nextRunning: Record<string, types.RunningTurnMeta> = {};
          if (detail.state === 'running') {
            nextRunning[cleanId] = {
              sessionId: cleanId,
              botId: detail.botId,
              botName: detail.botName,
              model: detail.model,
              state: detail.state,
              steps: detail.steps,
              liveReplyPreview: detail.reply,
              promptText: '',
              entryId: `run-${cleanId}`,
              baseTranscriptLen: detail.transcript.length,
              startedAt: detail.updatedAt,
            };
          }

          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'selectSession',
            reason: '渲染历史会话消息轨迹完成',
            fn: () =>
              set({
                activeDetail: detail,
                timelineEntries: entries,
                runningTurns: nextRunning,
                loadingDetail: false,
              }),
          });

          if (detail.state === 'running') {
            streamHelper.attachConcurrentSessionStream({
              sessionId: cleanId,
              botId: detail.botId,
              runEntryId: `run-${cleanId}`,
              promptText: '',
              baseTranscriptLen: detail.transcript.length,
              getTimelineEntries: () => get().timelineEntries,
              getRunningTurns: () => get().runningTurns,
              getActiveSessionId: () => get().activeSessionId,
              getSelectedBotId: () => botStoreMod.useBotStore.getState().selectedBotId,
              updateChatState: (patch) => set(patch),
              reloadSessions: (args) => get().loadSessions(args),
            });
          }
        } catch (err: unknown) {
          storeMiddleware.runWithStateMeta({
            storeName: 'ChatStore',
            action: 'selectSession',
            reason: '加载历史会话详情失败',
            fn: () => set({ loadingDetail: false, errorMessage: timelineHelper.readErrorText({ err }) }),
          });
        }
      },

      /** 清空当前展示进入新建空白会话窗口。 */
      startNewSession(): void {
        dispatchHelper.bumpViewEpoch();
        streamHelper.closeAllStreams();
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'startNewSession',
          reason: '新建空白对话窗口',
          fn: () =>
            set({
              activeSessionId: '',
              activeDetail: undefined,
              timelineEntries: [],
              runningTurns: {},
              pendingDispatches: 0,
              errorMessage: '',
            }),
        });
      },

      /** 非阻塞并发提交对话消息，正在运行中再次发送或分叉时生成全新独立 20 位 ID 会话并发推进。 */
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
          getSelectedBotId: () => botStoreMod.useBotStore.getState().selectedBotId,
          getSnapshot: () => get(),
          setPatch: (updater) => set(updater),
          patchDirect: (patch) => set(patch),
          reloadSessions: (args) => get().loadSessions(args),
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

      /** 点击消息打开右侧抽屉并拉取对应 20 位会话完整服务端执行日志。 */
      async openSessionLog(input): Promise<void> {
        const cleanId = input.sessionId.trim();
        if (cleanId.length === 0) return;

        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'openSessionLog',
          reason: `打开右侧抽屉查看会话 ${cleanId} 执行轨迹日志`,
          fn: () =>
            set({
              logDrawerOpen: true,
              logTargetSessionId: cleanId,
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
