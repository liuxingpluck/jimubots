/**
 * 积木 AI 非阻塞并发消息派发与独立停止辅助模块：
 * 保持 ChatStore 主切片精简，封装并发会话编号判定、乐观条目写入与按 sessionId 停止生成逻辑。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as streamHelper from './ChatStreamHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';

/** 当前会话视图代数（每次切换会话或新开对话递增，防异步返回误改新视图计数）。 */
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
  readonly botId: string;
  readonly botName: string;
  readonly model?: string;
  readonly text: string;
  readonly forkFromSessionId?: string;
  readonly getSelectedBotId: () => string;
  readonly getSnapshot: () => {
    readonly activeSessionId: string;
    readonly activeDetail: types.SessionDetail | undefined;
    readonly timelineEntries: readonly types.ChatStreamEntry[];
    readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly pendingDispatches: number;
  };
  readonly setPatch: (
    updater: (prev: {
      readonly activeSessionId: string;
      readonly timelineEntries: readonly types.ChatStreamEntry[];
      readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
      readonly pendingDispatches: number;
      readonly errorMessage: string;
    }) => {
      readonly activeSessionId?: string;
      readonly timelineEntries?: readonly types.ChatStreamEntry[];
      readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
      readonly pendingDispatches?: number;
      readonly errorMessage?: string;
    },
  ) => void;
  readonly patchDirect: (patch: {
    readonly timelineEntries?: readonly types.ChatStreamEntry[];
    readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly activeDetail?: types.SessionDetail;
    readonly errorMessage?: string;
  }) => void;
  readonly reloadSessions: (input: { readonly botId: string; readonly silent?: boolean }) => Promise<void>;
}

/**
 * 非阻塞派发一条用户消息：若当前已有运行中会话、分叉会话或空白会话，自动生成独立 20 位会话并发直跑。
 * @param input 机器人、正文、可选分叉来源及 Store 读写回调对象。
 * @returns 受理的新 20 位会话编号（被合并或失败返回 undefined）。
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

  const before = input.getSnapshot();
  const hasConcurrentRunning =
    Object.keys(before.runningTurns).length > 0 || before.pendingDispatches > 0;
  const activeDetail = before.activeDetail;
  let canResume = false;
  if (activeDetail !== undefined && activeDetail.id === before.activeSessionId) {
    canResume = activeDetail.state !== 'running';
  }

  let targetSessionId = '';
  let optionalSessionId: string | undefined;
  let baseTranscriptLen = 0;
  const allowResume = cleanForkId.length === 0 && before.activeSessionId.length > 0;
  if (allowResume && canResume && !hasConcurrentRunning && activeDetail !== undefined) {
    targetSessionId = before.activeSessionId;
    optionalSessionId = before.activeSessionId;
    baseTranscriptLen = activeDetail.transcript.length;
  }

  const userEntry: types.ChatStreamEntry = {
    id: userEntryId,
    sessionId: targetSessionId,
    role: 'user',
    text: cleanText,
    timestamp: nowMs,
  };
  const runEntry: types.ChatStreamEntry = {
    id: runEntryId,
    sessionId: targetSessionId,
    role: 'running-turn',
    text: '',
    timestamp: nowMs + 1,
    replyToText: cleanText,
    turnState: 'running',
    steps: 0,
  };

  storeMiddleware.runWithStateMeta({
    storeName: 'ChatStore',
    action: 'sendMessage',
    reason: '非阻塞追加消息并派发异步推理',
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
      sessionId: optionalSessionId,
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
          reason: `派发等待期间视图变更，归零派发计数且不抢占视图 ${sid}`,
          fn: () => input.setPatch((prev) => ({ pendingDispatches: Math.max(0, prev.pendingDispatches - 1) })),
        });
      }
      if (input.getSelectedBotId() === input.botId) {
        await input.reloadSessions({ botId: input.botId, silent: true });
      }
      return sid;
    }

    if (accepted.merged === true) {
      storeMiddleware.runWithStateMeta({
        storeName: 'ChatStore',
        action: 'sendMessage',
        reason: `本条已在 1 秒窗口内并入会话 ${sid}，移除独立运行占位`,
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
    let effectiveBaseLen = baseTranscriptLen;
    if (targetSessionId.length > 0 && sid !== targetSessionId) {
      effectiveBaseLen = 0;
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
      model: runModel,
      state: runState,
      steps: 0,
      liveReplyPreview: '',
      promptText: cleanText,
      entryId: runEntryId,
      baseTranscriptLen: effectiveBaseLen,
      startedAt: nowMs,
    };

    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'sendMessage',
      reason: `受理并发会话 ${sid}，挂载独立 SSE 推流`,
      fn: () =>
        input.setPatch((prev) => ({
          activeSessionId: sid,
          pendingDispatches: Math.max(0, prev.pendingDispatches - 1),
          runningTurns: { ...prev.runningTurns, [sid]: runMeta },
          timelineEntries: timelineHelper.bindSessionIdToEntries({
            entries: prev.timelineEntries,
            userEntryId,
            runEntryId,
            sessionId: sid,
          }),
        })),
    });

    streamHelper.attachConcurrentSessionStream({
      sessionId: sid,
      botId: input.botId,
      runEntryId,
      promptText: cleanText,
      baseTranscriptLen: effectiveBaseLen,
      getTimelineEntries: () => input.getSnapshot().timelineEntries,
      getRunningTurns: () => input.getSnapshot().runningTurns,
      getActiveSessionId: () => input.getSnapshot().activeSessionId,
      getSelectedBotId: input.getSelectedBotId,
      updateChatState: input.patchDirect,
      reloadSessions: input.reloadSessions,
    });
    if (input.getSelectedBotId() === input.botId) {
      await input.reloadSessions({ botId: input.botId, silent: true });
    }
    return sid;
  } catch (err: unknown) {
    const stillInView = input.getSnapshot().timelineEntries.some((item) => item.id === runEntryId);
    if (!stillInView) {
      if (startEpoch === activeViewEpoch) {
        storeMiddleware.runWithStateMeta({
          storeName: 'ChatStore',
          action: 'sendMessage',
          reason: '派发失败且用户已切走视图，仅归零派发计数',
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
            sessionId: targetSessionId,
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
    readonly activeSessionId: string;
    readonly timelineEntries: readonly types.ChatStreamEntry[];
    readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
  };
  readonly patchDirect: (patch: {
    readonly timelineEntries?: readonly types.ChatStreamEntry[];
    readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly activeDetail?: types.SessionDetail;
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
    const isActiveSession = snapNow.activeSessionId === detail.id;
    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'stopSessionById',
      reason: `停止会话 ${cleanId} 并同步最新终态轨迹`,
      fn: () => {
        if (isActiveSession) {
          input.patchDirect({ timelineEntries: nextEntries, runningTurns: nextRunning, activeDetail: detail });
          return;
        }
        input.patchDirect({ timelineEntries: nextEntries, runningTurns: nextRunning });
      },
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
