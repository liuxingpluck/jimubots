/**
 * 积木 AI 并发多会话实时 SSE 流管理器：
 * 按 sessionId 维护 fetch 流式 SSE 与降级轮询取消句柄，限制活跃长连接并发上限并支持断流重连与终态落盘。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as sseClient from '../core/SseClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as webBusMod from '../core/WebBus.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';

/** 同时保持的 SSE 长连接上限（为 HTTP/1.1 单域 6 连接预留 2 条给普通请求）。 */
const MAX_LIVE_SSE = 4;

/** 超额会话自动降级为单会话状态轮询的周期（毫秒）。 */
const POLL_FALLBACK_MS = 2_000;

/** 非主动断流后允许的指数退避重连最大次数。 */
const MAX_SSE_RETRY = 3;

/** 当前活跃的多会话流取消句柄映射表（键为 20 位 sessionId，含实时 SSE 与降级轮询）。 */
const streamsBySession = new Map<string, () => void>();

/** 当前真实占用 HTTP/1.1 长连接槽位的会话编号集合。 */
const liveSseSessions = new Set<string>();

/** 处于降级轮询等待空闲 SSE 槽位接管的挂载配置映射表。 */
const pollingFallbackInputs = new Map<string, AttachConcurrentStreamInput>();

/** 各会话已累计的断流重连尝试次数。 */
const retryCountBySession = new Map<string, number>();

/** 各会话等待触发指数退避重连的定时器句柄。 */
const retryTimersBySession = new Map<string, number>();

/**
 * 清理指定会话的断流重连计数与待执行退避定时器。
 * @param input 目标会话编号包装对象。
 * @returns 无返回值。
 */
function clearRetryStateForSession(input: { readonly sessionId: string }): void {
  retryCountBySession.delete(input.sessionId);
  const timerId = retryTimersBySession.get(input.sessionId);
  if (timerId !== undefined) {
    retryTimersBySession.delete(input.sessionId);
    window.clearTimeout(timerId);
  }
}

/**
 * 读取指定会话已累计的断流重连次数。
 * @param input 目标会话编号包装对象。
 * @returns 已重连次数。
 */
function readRetryCount(input: { readonly sessionId: string }): number {
  const count = retryCountBySession.get(input.sessionId);
  if (count === undefined) return 0;

  return count;
}

/**
 * 释放单个会话流句柄，并按需将排队轮询中的超额会话升级接管为实时 SSE。
 * @param input 会话编号与是否触发空闲槽位接管开关。
 * @returns 无返回值。
 */
function releaseStreamEntry(input: { readonly sessionId: string; readonly promote: boolean }): void {
  const cleanup = streamsBySession.get(input.sessionId);
  if (cleanup !== undefined) {
    streamsBySession.delete(input.sessionId);
    cleanup();
  }
  if (input.promote) {
    promoteNextPollingSession();
  }
}

/**
 * 释放指定单个会话的 SSE 订阅句柄并清理其待重试定时器。
 * @param input 目标会话编号包装对象。
 * @returns 无返回值。
 */
export function closeStreamForSession(input: { readonly sessionId: string }): void {
  clearRetryStateForSession({ sessionId: input.sessionId });
  releaseStreamEntry({ sessionId: input.sessionId, promote: true });
}

/**
 * 释放全部正在运行的并发会话 SSE 订阅句柄与降级轮询/退避定时器。
 * @returns 无返回值。
 */
export function closeAllStreams(): void {
  const cleanups = [...streamsBySession.values()];
  streamsBySession.clear();
  pollingFallbackInputs.clear();
  liveSseSessions.clear();
  retryCountBySession.clear();
  for (const timerId of retryTimersBySession.values()) {
    window.clearTimeout(timerId);
  }
  retryTimersBySession.clear();
  for (const cleanup of cleanups) {
    cleanup();
  }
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
  readonly getActiveSessionId: () => string;
  readonly getSelectedBotId: () => string;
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
 * 当运行占位已被切走清除时，顺手清理残留的 runningTurns 记录以防后续发送被误判并发。
 * @param args 包含挂载配置的包装对象。
 * @returns 无返回值。
 */
function cleanupOrphanRunningTurn(args: { readonly input: AttachConcurrentStreamInput }): void {
  const currentRunning = args.input.getRunningTurns();
  if (currentRunning[args.input.sessionId] === undefined) return;

  const cleaned = removeRunningTurnRecord({ runningTurns: currentRunning, sessionId: args.input.sessionId });
  storeMiddleware.runWithStateMeta({
    storeName: 'ChatStore',
    action: 'sseCleanupOrphan',
    reason: `会话 ${args.input.sessionId} 占位已移除，清理残留运行态记录`,
    fn: () => args.input.updateChatState({ runningTurns: cleaned }),
  });
}

/**
 * 根据一次进度帧或轮询详情更新运行中占位与 runningTurns 预览。
 * @param args 挂载配置与标准化进度帧。
 * @returns 无返回值。
 */
function applyProgressFrame(args: {
  readonly input: AttachConcurrentStreamInput;
  readonly frame: types.SseSessionFrame;
}): void {
  const { input, frame } = args;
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
    fn: () => input.updateChatState({ timelineEntries: patchedEntries, runningTurns: nextRunning }),
  });
}

/**
 * 已有活跃 SSE 槽位释放时，从降级轮询队列接管下一个运行中会话为实时 SSE。
 * @returns 无返回值。
 */
function promoteNextPollingSession(): void {
  if (liveSseSessions.size >= MAX_LIVE_SSE) return;

  const nextIter = pollingFallbackInputs.entries().next();
  if (nextIter.done === true) return;

  const [nextId, nextAttach] = nextIter.value;
  if (!hasRunEntry({ entries: nextAttach.getTimelineEntries(), runEntryId: nextAttach.runEntryId })) {
    releaseStreamEntry({ sessionId: nextId, promote: false });
    cleanupOrphanRunningTurn({ input: nextAttach });
    promoteNextPollingSession();
    return;
  }
  attachConcurrentSessionStream(nextAttach);
}

/**
 * 对超出并发 SSE 上限的会话启动 2 秒状态轮询降级，待空闲槽位释放或终态到达后接管收口。
 * @param args 挂载配置包装对象。
 * @returns 停止轮询与退队清理函数。
 */
function startPollingFallback(args: { readonly attach: AttachConcurrentStreamInput }): () => void {
  const attach = args.attach;
  let stopped = false;
  let inFlight = false;
  pollingFallbackInputs.set(attach.sessionId, attach);

  const pollOnce = async (): Promise<void> => {
    if (stopped || inFlight) return;

    if (!hasRunEntry({ entries: attach.getTimelineEntries(), runEntryId: attach.runEntryId })) {
      releaseStreamEntry({ sessionId: attach.sessionId, promote: false });
      cleanupOrphanRunningTurn({ input: attach });
      return;
    }

    inFlight = true;
    try {
      const detail = await apiClient.fetchSessionDetail({ sessionId: attach.sessionId, silent: true });
      if (stopped) return;

      if (detail.state === 'running') {
        applyProgressFrame({
          input: attach,
          frame: {
            sessionId: detail.id,
            state: detail.state,
            status: detail.state,
            botId: detail.botId,
            botName: detail.botName,
            steps: detail.steps,
            reply: detail.reply,
            updatedAt: detail.updatedAt,
          },
        });
        return;
      }

      clearRetryStateForSession({ sessionId: attach.sessionId });
      releaseStreamEntry({ sessionId: attach.sessionId, promote: true });
      await finalizeSessionTurn({ input: attach, fallbackState: detail.state, fallbackReason: '' });
    } catch {
      return;
    } finally {
      inFlight = false;
    }
  };

  const timerId = window.setInterval(() => {
    void pollOnce();
  }, POLL_FALLBACK_MS);

  return () => {
    stopped = true;
    pollingFallbackInputs.delete(attach.sessionId);
    window.clearInterval(timerId);
  };
}

/**
 * 为指定并发会话挂载独立 SSE 实时流（超出上限自动降级轮询），仅更新该会话所属条目与终态记录。
 * @param input 会话元信息与状态读写回调。
 * @returns 无返回值。
 */
export function attachConcurrentSessionStream(input: AttachConcurrentStreamInput): void {
  releaseStreamEntry({ sessionId: input.sessionId, promote: false });
  if (liveSseSessions.size >= MAX_LIVE_SSE) {
    streamsBySession.set(input.sessionId, startPollingFallback({ attach: input }));
    return;
  }

  liveSseSessions.add(input.sessionId);
  const cleanup = sseClient.subscribeSessionEvents({
    sessionId: input.sessionId,
    onSession: (frame) => applyProgressFrame({ input, frame }),
    onDone: (frame) => {
      clearRetryStateForSession({ sessionId: input.sessionId });
      releaseStreamEntry({ sessionId: input.sessionId, promote: true });
      void finalizeSessionTurn({ input, fallbackState: frame.state, fallbackReason: '' });
    },
    onError: (reasonText) => {
      releaseStreamEntry({ sessionId: input.sessionId, promote: true });
      if (!hasRunEntry({ entries: input.getTimelineEntries(), runEntryId: input.runEntryId })) {
        clearRetryStateForSession({ sessionId: input.sessionId });
        cleanupOrphanRunningTurn({ input });
        return;
      }

      const attempt = readRetryCount({ sessionId: input.sessionId });
      if (attempt < MAX_SSE_RETRY) {
        retryCountBySession.set(input.sessionId, attempt + 1);
        const timerId = window.setTimeout(() => {
          retryTimersBySession.delete(input.sessionId);
          if (!hasRunEntry({ entries: input.getTimelineEntries(), runEntryId: input.runEntryId })) {
            clearRetryStateForSession({ sessionId: input.sessionId });
            cleanupOrphanRunningTurn({ input });
            return;
          }
          attachConcurrentSessionStream(input);
        }, 1_000 * 2 ** attempt);
        retryTimersBySession.set(input.sessionId, timerId);
        return;
      }

      clearRetryStateForSession({ sessionId: input.sessionId });
      void finalizeSessionTurn({ input, fallbackState: 'failed', fallbackReason: reasonText });
    },
  });

  streamsBySession.set(input.sessionId, () => {
    liveSseSessions.delete(input.sessionId);
    cleanup();
  });
}

/**
 * 回合结束或断流重试耗尽时回查服务端详情，局部替换对应运行条目并广播结束事件。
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
    if (args.fallbackState === 'failed' && detail.state === 'running') {
      let errText = args.fallbackReason;
      if (errText.length === 0) {
        errText = 'SSE 连接意外中断且会话未收口';
      }
      throw new Error(errText);
    }

    const entriesNow = input.getTimelineEntries();
    if (!hasRunEntry({ entries: entriesNow, runEntryId: input.runEntryId })) {
      cleanupOrphanRunningTurn({ input });
    }
    if (hasRunEntry({ entries: entriesNow, runEntryId: input.runEntryId })) {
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
      const isActiveSession = input.getActiveSessionId() === detail.id;
      storeMiddleware.runWithStateMeta({
        storeName: 'ChatStore',
        action: 'sseDoneSync',
        reason: `会话 ${input.sessionId} 结束（${detail.state}），局部替换消息轨迹`,
        fn: () => {
          if (isActiveSession) {
            input.updateChatState({ timelineEntries: nextEntries, runningTurns: nextRunning, activeDetail: detail });
            return;
          }
          input.updateChatState({ timelineEntries: nextEntries, runningTurns: nextRunning });
        },
      });
    }
  } catch (err: unknown) {
    const entriesNow = input.getTimelineEntries();
    if (!hasRunEntry({ entries: entriesNow, runEntryId: input.runEntryId })) {
      cleanupOrphanRunningTurn({ input });
    }
    if (hasRunEntry({ entries: entriesNow, runEntryId: input.runEntryId })) {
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
        fn: () => input.updateChatState({ timelineEntries: nextEntries, runningTurns: nextRunning }),
      });
    }
  }

  if (input.getSelectedBotId() === input.botId) {
    await input.reloadSessions({ botId: input.botId, silent: true });
  }
  webBusMod.webBus.emit({
    from: 'ChatStore',
    event: 'session/completed',
    payload: { sessionId: input.sessionId },
    reason: '通知全端并发对话回合已落库结束',
  });
}
