/**
 * 积木 AI 非阻塞并发消息派发与独立停止辅助模块：
 * 保持 ChatStore 主切片精简，封装并发会话编号判定、乐观条目写入与按 sessionId 停止生成逻辑。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as streamHelper from './ChatStreamHelper.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';

/** 派发消息所需 Store 状态读取与更新回调函数集合。 */
export interface DispatchMessageInput {
  readonly botId: string;
  readonly botName: string;
  readonly text: string;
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
 * 非阻塞派发一条用户消息：若当前已有运行中会话或空白会话，自动生成独立 20 位会话并发直跑。
 * @param input 机器人、正文及 Store 读写回调对象。
 * @returns 派发与异步挂载完成承诺。
 */
export async function dispatchConcurrentMessage(input: DispatchMessageInput): Promise<void> {
  const cleanText = input.text.trim();
  if (cleanText.length === 0 || input.botId.trim().length === 0) return;

  const nowMs = Date.now();
  const turnKey = timelineHelper.createLocalTurnKey();
  const userEntryId = `user-${turnKey}`;
  const runEntryId = `run-${turnKey}`;

  const before = input.getSnapshot();
  const hasConcurrentRunning =
    Object.keys(before.runningTurns).length > 0 || before.pendingDispatches > 0;
  const isCurrentDetailRunning = before.activeDetail !== undefined && before.activeDetail.state === 'running';

  let targetSessionId = '';
  let optionalSessionId: string | undefined;
  let baseTranscriptLen = 0;
  if (before.activeSessionId.length > 0 && !hasConcurrentRunning && !isCurrentDetailRunning) {
    targetSessionId = before.activeSessionId;
    optionalSessionId = before.activeSessionId;
    if (before.activeDetail !== undefined && before.activeDetail.id === targetSessionId) {
      baseTranscriptLen = before.activeDetail.transcript.length;
    }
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
    const accepted = await apiClient.sendMessageAsync({
      botId: input.botId,
      sessionId: optionalSessionId,
      text: cleanText,
    });
    const sid = accepted.sessionId;
    const runMeta: types.RunningTurnMeta = {
      sessionId: sid,
      botId: accepted.botId,
      botName: accepted.botName,
      state: accepted.status,
      steps: 0,
      liveReplyPreview: '',
      promptText: cleanText,
      entryId: runEntryId,
      baseTranscriptLen,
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
      baseTranscriptLen,
      getTimelineEntries: () => input.getSnapshot().timelineEntries,
      getRunningTurns: () => input.getSnapshot().runningTurns,
      updateChatState: input.patchDirect,
      reloadSessions: input.reloadSessions,
    });
    await input.reloadSessions({ botId: input.botId, silent: true });
  } catch (err: unknown) {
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

    const snapNow = input.getSnapshot();
    const nextEntries = timelineHelper.finalizeRunningEntryFromDetail({
      entries: snapNow.timelineEntries,
      runEntryId: meta.entryId,
      promptText: meta.promptText,
      baseTranscriptLen: meta.baseTranscriptLen,
      detail,
    });
    const nextRunning = streamHelper.removeRunningTurnRecord({
      runningTurns: snapNow.runningTurns,
      sessionId: cleanId,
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
