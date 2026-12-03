/**
 * 积木 AI 非阻塞并发消息派发与独立停止辅助模块：
 * 保持 ChatStore 主切片精简，每次发消息均在连续聊天流底部追加乐观气泡并直开独立 20 位并发会话，绝不清屏。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as streamHelper from './ChatStreamHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';

/** 当前机器人聊天视图代数（每次切换机器人或显式全量重置递增，防在途异步误改新视图计数）。 */
let activeViewEpoch = 0;

/**
 * 递增视图代数，令切走前发起的在途派发自动失去修改当前视图权限。
 * @returns 无返回值。
 */
export function bumpViewEpoch(): void {
  activeViewEpoch += 1;
}

/** 派发消息所需 Store 状态读取与更新回调函数集合。 */
export interface DispatchMessageInput {
  readonly botId: string;                                                    /** 目标机器人 ID */
  readonly botName: string;                                                  /** 机器人展示名称 */
  readonly model?: string;                                                   /** 可选模型覆盖 */
  readonly text: string;                                                     /** 发送正文 */
  readonly forkFromSessionId?: string;                                       /** 可选分叉血缘会话 ID */
  readonly getSnapshot: () => {
    readonly timelineEntries: readonly types.ChatStreamEntry[];
    readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly pendingDispatches: number;
  };                                                                         /** 读取当前切片快照回调 */
  readonly setPatch: (
    updater: (prev: {
      readonly timelineEntries: readonly types.ChatStreamEntry[];
      readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
      readonly pendingDispatches: number;
      readonly errorMessage: string;
    }) => {
      readonly timelineEntries?: readonly types.ChatStreamEntry[];
      readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
      readonly pendingDispatches?: number;
      readonly errorMessage?: string;
    },
  ) => void;                                                                 /** 函数式局部更新回调 */
  readonly patchDirect: (patch: {
    readonly timelineEntries?: readonly types.ChatStreamEntry[];
    readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly errorMessage?: string;
  }) => void;                                                                /** 直接局部更新回调 */
}

/**
 * 非阻塞派发一条用户消息：直接在当前机器人连续聊天流底部追加乐观气泡与占位，后端直开全新 20 位并发会话。
 * @param input 机器人、正文、可选分叉来源及 Store 读写回调对象。
 * @returns 受理的新 20 位会话编号（失败返回 undefined）。
 */
export async function dispatchConcurrentMessage(input: DispatchMessageInput): Promise<string | undefined> {
  const cleanText = input.text.trim();
  if (cleanText.length === 0 || input.botId.trim().length === 0) return undefined;

  let cleanForkId = '';
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.trim().length > 0) {
    cleanForkId = input.forkFromSessionId.trim();
  }

  const startEpoch = activeViewEpoch;
  const nowMs = Date.now();
  const turnKey = timelineHelper.createLocalTurnKey();
  const userEntryId = `user-${turnKey}`;
  const runEntryId = `run-${turnKey}`;

  const userEntry: types.ChatStreamEntry = {
    id: userEntryId,
    sessionId: '',
    role: 'user',
    text: cleanText,
    timestamp: nowMs,
    sessionModel: input.model,
  };
  const runEntry: types.ChatStreamEntry = {
    id: runEntryId,
    sessionId: '',
    role: 'running-turn',
    text: '',
    timestamp: nowMs + 1,
    replyToText: cleanText,
    turnState: 'running',
    steps: 0,
    sessionModel: input.model,
  };

  storeMiddleware.runWithStateMeta({
    storeName: 'ChatStore',
    action: 'sendMessage',
    reason: '在机器人连续聊天流底部追加乐观消息并派发异步并发会话',
    fn: () =>
      input.setPatch((prev) => ({
        timelineEntries: [...prev.timelineEntries, userEntry, runEntry],
        pendingDispatches: prev.pendingDispatches + 1,
        errorMessage: '',
      })),
  });

  try {
    let forkOpt: string | undefined;
    if (cleanForkId.length > 0) {
      forkOpt = cleanForkId;
    }
    const accepted = await apiClient.sendMessageAsync({
      botId: input.botId,
      model: input.model,
      forkFromSessionId: forkOpt,
      text: cleanText,
    });
    const sid = accepted.sessionId;
    const stillInView = input.getSnapshot().timelineEntries.some((item) => item.id === runEntryId);
    if (!stillInView) {
      if (startEpoch === activeViewEpoch) {
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'sendMessage',
          reason: `派发等待期间切换机器人，归零派发计数且不污染新视图 ${sid}`,
          fn: () => input.setPatch((prev) => ({ pendingDispatches: Math.max(0, prev.pendingDispatches - 1) })),
        });
      }
      return sid;
    }

    if (accepted.merged === true) {
      storeMiddleware.runWithStateMeta({
        storeName: 'ChatStore',
        action: 'sendMessage',
        reason: `本条已在 1 秒窗口内并入会话 ${sid}，移除冗余运行占位`,
        fn: () =>
          input.setPatch((prev) => ({
            pendingDispatches: Math.max(0, prev.pendingDispatches - 1),
            timelineEntries: timelineHelper.dropRunAndBindUser({
              entries: prev.timelineEntries,
              userEntryId,
              runEntryId,
              sessionId: sid,
            }),
          })),
      });
      return sid;
    }

    let runBotId = input.botId;
    if (typeof accepted.botId === 'string' && accepted.botId.length > 0) {
      runBotId = accepted.botId;
    }
    let runBotName = input.botName;
    if (typeof accepted.botName === 'string' && accepted.botName.length > 0) {
      runBotName = accepted.botName;
    }
    let runState: types.SessionState = 'running';
    if (accepted.status !== 'merged') {
      runState = accepted.status;
    }
    let runModel = '';
    if (typeof accepted.model === 'string' && accepted.model.trim().length > 0) {
      runModel = accepted.model.trim();
    }
    if (runModel.length === 0 && input.model !== undefined && input.model.trim().length > 0) {
      runModel = input.model.trim();
    }

    const runMeta: types.RunningTurnMeta = {
      sessionId: sid,
      botId: runBotId,
      botName: runBotName,
      originBotId: runBotId,
      currentBotId: runBotId,
      handledBotIds: [runBotId],
      kind: 'front',
      model: runModel,
      state: runState,
      steps: 0,
      liveReplyPreview: '',
      promptText: cleanText,
      entryId: runEntryId,
      baseTranscriptLen: 0,
      startedAt: nowMs,
    };

    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'sendMessage',
      reason: `受理并发会话 ${sid}，挂载独立 SSE 推流`,
      fn: () =>
        input.setPatch((prev) => ({
          pendingDispatches: Math.max(0, prev.pendingDispatches - 1),
          runningTurns: { ...prev.runningTurns, [sid]: runMeta },
          timelineEntries: timelineHelper.bindSessionIdToEntries({
            entries: prev.timelineEntries,
            userEntryId,
            runEntryId,
            sessionId: sid,
            model: runModel,
          }),
        })),
    });

    streamHelper.attachConcurrentSessionStream({
      sessionId: sid,
      botId: input.botId,
      runEntryId,
      promptText: cleanText,
      baseTranscriptLen: 0,
      getTimelineEntries: () => input.getSnapshot().timelineEntries,
      getRunningTurns: () => input.getSnapshot().runningTurns,
      updateChatState: input.patchDirect,
    });
    return sid;
  } catch (err: unknown) {
    const stillInView = input.getSnapshot().timelineEntries.some((item) => item.id === runEntryId);
    if (!stillInView) {
      if (startEpoch === activeViewEpoch) {
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'sendMessage',
          reason: '派发失败且用户已切换视图，仅归零派发计数',
          fn: () => input.setPatch((prev) => ({ pendingDispatches: Math.max(0, prev.pendingDispatches - 1) })),
        });
      }
      return undefined;
    }

    const errText = `发送失败：${timelineHelper.readErrorText({ err })}`;
    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'sendMessage',
      reason: '派发并发对话消息失败',
      fn: () =>
        input.setPatch((prev) => ({
          pendingDispatches: Math.max(0, prev.pendingDispatches - 1),
          errorMessage: errText,
          timelineEntries: timelineHelper.failRunningEntry({
            entries: prev.timelineEntries,
            runEntryId,
            sessionId: '',
            errorText: errText,
          }),
        })),
    });
    return undefined;
  }
}

/**
 * 停止指定单个 20 位并发会话，并在无 SSE 连接兜底时主动同步其终态消息轨迹。
 * @param input 目标会话编号与 Store 读取回调。
 * @returns 停止处理完成承诺。
 */
export async function stopSingleSession(input: {
  readonly sessionId: string;
  readonly getSnapshot: () => {
    readonly timelineEntries: readonly types.ChatStreamEntry[];
    readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
  };
  readonly patchDirect: (patch: {
    readonly timelineEntries?: readonly types.ChatStreamEntry[];
    readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly errorMessage?: string;
  }) => void;
  readonly refreshLogIfMatching: (sessionId: string) => Promise<void>;
}): Promise<void> {
  const cleanId = input.sessionId.trim();
  if (cleanId.length === 0) return;

  try {
    await apiClient.stopSession({ sessionId: cleanId });
    await input.refreshLogIfMatching(cleanId);
    const snap = input.getSnapshot();
    const meta = snap.runningTurns[cleanId];
    if (meta === undefined) return;

    const detail = await apiClient.fetchSessionDetail({ sessionId: cleanId, silent: true });
    if (detail.state === 'running') return;

    streamHelper.closeStreamForSession({ sessionId: cleanId });
    const snapNow = input.getSnapshot();
    const nextRunning = streamHelper.removeRunningTurnRecord({
      runningTurns: snapNow.runningTurns,
      sessionId: cleanId,
    });
    const runStillPresent = snapNow.timelineEntries.some((item) => item.id === meta.entryId);
    if (!runStillPresent) {
      if (snapNow.runningTurns[cleanId] !== undefined) {
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'stopSessionById',
          reason: `停止会话 ${cleanId} 时占位已收口，清理运行记录`,
          fn: () => input.patchDirect({ runningTurns: nextRunning }),
        });
      }
      return;
    }

    const nextEntries = timelineHelper.finalizeRunningEntryFromDetail({
      entries: snapNow.timelineEntries,
      runEntryId: meta.entryId,
      promptText: meta.promptText,
      baseTranscriptLen: meta.baseTranscriptLen,
      detail,
    });
    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'stopSessionById',
      reason: `停止会话 ${cleanId} 并同步最新终态轨迹`,
      fn: () => input.patchDirect({ timelineEntries: nextEntries, runningTurns: nextRunning }),
    });
  } catch (err: unknown) {
    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'stopSessionById',
      reason: `停止会话 ${cleanId} 失败`,
      fn: () => input.patchDirect({ errorMessage: timelineHelper.readErrorText({ err }) }),
    });
  }
}
