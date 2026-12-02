/**
 * 积木 AI 并发多会话实时 SSE 流管理器：
 * 按 sessionId 维护独立的 EventSource 取消句柄映射，支持多句连发同时推流、各自进度刷新与独立终态落盘。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as sseClient from '../core/SseClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as webBusMod from '../core/WebBus.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';

/** 当前活跃的多会话 SSE 订阅取消句柄映射表（键为 20 位 sessionId）。 */
const streamsBySession = new Map<string, () => void>();

/**
 * 释放指定单个会话的 SSE 订阅句柄。
 * @param input 目标会话编号包装对象。
 * @returns 无返回值。
 */
export function closeStreamForSession(input: { readonly sessionId: string }): void {
  const cleanup = streamsBySession.get(input.sessionId);
  if (cleanup !== undefined) {
    streamsBySession.delete(input.sessionId);
    cleanup();
  }
}

/**
 * 释放全部正在运行的并发会话 SSE 订阅句柄。
 * @returns 无返回值。
 */
export function closeAllStreams(): void {
  for (const cleanup of streamsBySession.values()) {
    cleanup();
  }
  streamsBySession.clear();
}

/** 挂载并发单会话 SSE 推流所需的 Store 读取与更新回调契约。 */
export interface AttachConcurrentStreamInput {
  readonly sessionId: string;
  readonly botId: string;
  readonly runEntryId: string;
  readonly promptText: string;
  readonly baseTranscriptLen: number;
  readonly getTimelineEntries: () => readonly types.ChatStreamEntry[];
  readonly getRunningTurns: () => Readonly<Record<string, types.RunningTurnMeta>>;
  readonly updateChatState: (patch: {
    readonly timelineEntries?: readonly types.ChatStreamEntry[];
    readonly runningTurns?: Readonly<Record<string, types.RunningTurnMeta>>;
    readonly activeDetail?: types.SessionDetail;
    readonly errorMessage?: string;
  }) => void;
  readonly reloadSessions: (input: { readonly botId: string; readonly silent?: boolean }) => Promise<void>;
}

/**
 * 移除运行态索引中的指定会话条目。
 * @param input 当前运行态字典与待清理会话 ID。
 * @returns 清理后的新字典。
 */
export function removeRunningTurnRecord(input: {
  readonly runningTurns: Readonly<Record<string, types.RunningTurnMeta>>;
  readonly sessionId: string;
}): Readonly<Record<string, types.RunningTurnMeta>> {
  const nextMap: Record<string, types.RunningTurnMeta> = {};
  for (const [key, val] of Object.entries(input.runningTurns)) {
    if (key !== input.sessionId) {
      nextMap[key] = val;
    }
  }
  return nextMap;
}

/**
 * 检查指定运行占位条目当前是否仍留存在对话流中。
 * @param input 当前流条目列表与目标运行条目 ID。
 * @returns 仍存在返回 true。
 */
function hasRunEntry(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly runEntryId: string;
}): boolean {
  return input.entries.some((item) => item.id === input.runEntryId);
}

/**
 * 为指定并发会话挂载独立 SSE 实时流，仅更新该会话所属的 Virtuoso 条目与终态记录。
 * @param input 会话元信息与状态读写回调。
 * @returns 无返回值。
 */
export function attachConcurrentSessionStream(input: AttachConcurrentStreamInput): void {
  closeStreamForSession({ sessionId: input.sessionId });

  const cleanup = sseClient.subscribeSessionEvents({
    sessionId: input.sessionId,
    onSession: (frame) => {
      const currentEntries = input.getTimelineEntries();
      if (!hasRunEntry({ entries: currentEntries, runEntryId: input.runEntryId })) return;

      const currentRunning = input.getRunningTurns();
      const prevMeta = currentRunning[input.sessionId];
      const nextRunning: Record<string, types.RunningTurnMeta> = { ...currentRunning };
      if (prevMeta !== undefined) {
        nextRunning[input.sessionId] = {
          ...prevMeta,
          state: frame.state,
          steps: frame.steps,
          liveReplyPreview: frame.reply,
        };
      }
      const patchedEntries = timelineHelper.patchRunningEntryByFrame({
        entries: currentEntries,
        runEntryId: input.runEntryId,
        frame,
      });

      storeMiddleware.runWithStateMeta({
        storeName: 'ChatStore',
        action: 'sseSessionFrame',
        reason: `收到并发会话 ${input.sessionId} 进度帧（状态 ${frame.state}）`,
        fn: () =>
          input.updateChatState({
            timelineEntries: patchedEntries,
            runningTurns: nextRunning,
          }),
      });
    },
    onDone: (frame) => {
      closeStreamForSession({ sessionId: input.sessionId });
      void finalizeSessionTurn({ input, fallbackState: frame.state, fallbackReason: '' });
    },
    onError: (reasonText) => {
      closeStreamForSession({ sessionId: input.sessionId });
      void finalizeSessionTurn({ input, fallbackState: 'failed', fallbackReason: reasonText });
    },
  });

  streamsBySession.set(input.sessionId, cleanup);
}

/**
 * 回合结束或断流时拉取服务端详情，局部替换对应运行条目并广播结束事件。
 * @param args 挂载配置、兜底状态与错误文案。
 * @returns 同步完成承诺。
 */
async function finalizeSessionTurn(args: {
  readonly input: AttachConcurrentStreamInput;
  readonly fallbackState: types.SessionState;
  readonly fallbackReason: string;
}): Promise<void> {
  const { input } = args;
  try {
    const detail = await apiClient.fetchSessionDetail({ sessionId: input.sessionId, silent: true });
    const entriesNow = input.getTimelineEntries();
    if (!hasRunEntry({ entries: entriesNow, runEntryId: input.runEntryId })) return;

    const nextEntries = timelineHelper.finalizeRunningEntryFromDetail({
      entries: entriesNow,
      runEntryId: input.runEntryId,
      promptText: input.promptText,
      baseTranscriptLen: input.baseTranscriptLen,
      detail,
    });
    const nextRunning = removeRunningTurnRecord({
      runningTurns: input.getRunningTurns(),
      sessionId: input.sessionId,
    });

    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'sseDoneSync',
      reason: `会话 ${input.sessionId} 结束（${detail.state}），局部替换消息轨迹`,
      fn: () =>
        input.updateChatState({
          timelineEntries: nextEntries,
          runningTurns: nextRunning,
          activeDetail: detail,
        }),
    });
  } catch (err: unknown) {
    const entriesNow = input.getTimelineEntries();
    if (!hasRunEntry({ entries: entriesNow, runEntryId: input.runEntryId })) return;

    let msgText = args.fallbackReason;
    if (msgText.length === 0) {
      msgText = timelineHelper.readErrorText({ err });
    }
    if (args.fallbackState === 'stopped' && args.fallbackReason.length === 0) {
      msgText = '会话已停止';
    }
    const nextEntries = timelineHelper.failRunningEntry({
      entries: entriesNow,
      runEntryId: input.runEntryId,
      sessionId: input.sessionId,
      errorText: msgText,
    });
    const nextRunning = removeRunningTurnRecord({
      runningTurns: input.getRunningTurns(),
      sessionId: input.sessionId,
    });
    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'sseDoneFallback',
      reason: `会话 ${input.sessionId} 终态收敛（${args.fallbackState}）`,
      fn: () =>
        input.updateChatState({
          timelineEntries: nextEntries,
          runningTurns: nextRunning,
        }),
    });
  }

  await input.reloadSessions({ botId: input.botId, silent: true });
  webBusMod.webBus.emit({
    from: 'ChatStore',
    event: 'session/completed',
    payload: { sessionId: input.sessionId },
    reason: '通知全端并发对话回合已落库结束',
  });
}
