// @ts-check
/**
 * 积木 AI 会话轮次调度、单循环互斥重入、停跑收敛与缓存实例装配辅助模块（供 src/Sessions.js 复用）：
 * 1. 核心职责：校验并入队 appendMessages、维护 run/rerun 单循环互斥状态机、处理 stop 中止收敛、
 *    实现 Sessions.create 的 ID 生成/LRU 复用以及 stopAllRunning 批量收敛；
 * 2. 拆出原因：从 src/Sessions.js 拆出轮次调度与缓存装配逻辑，确保 Sessions.js 严格 <= 600 行；
 * 3. 核心导出：enqueueSessionAppend / runSessionMutex / executeSessionStop /
 *    createOrReuseSession / stopAllRunningSessions。
 */
import * as sessionLoopHelper from './LoopHelper.js';
import * as sessionStateHelper from './StateHelper.js';
import * as recordUtils from '../utils/RecordUtils.js';
import * as sessionTraceSink from './SessionTraceSink.js';

/**
 * 校验会话未归档与消息入参，将用户消息推入待搬运队列 appendMessages。
 * @param {{
 *   readonly row: import('../types/Types.ts').SessionRow,
 *   readonly appendMessages: import('../types/Types.ts').QueuedAppendMessage[],
 *   readonly input: import('../types/Types.ts').AppendMessageInput,
 * }} params 会话状态行、追加队列与消息入参。
 */
export function enqueueSessionAppend(params) {
  if (params.row.state === 'archived' || params.row.archived === true) {
    throw new Error(`会话 ${params.row.id} 已归档，禁止追加消息`);
  }
  if (typeof params.input !== 'object' || params.input === null || typeof params.input.content !== 'string') {
    throw new Error('追加消息必须提供字符串类型的 content 字段');
  }
  let createdAt = Date.now();
  if (typeof params.input.createdAt === 'number' && Number.isFinite(params.input.createdAt)) {
    createdAt = params.input.createdAt;
  }
  params.appendMessages.push({ role: 'user', content: params.input.content, createdAt });
}

/**
 * 执行会话停跑动作：标记停跑状态、触发 AbortSignal、写入终止理由并在空闲时排干队列。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly row: import('../types/Types.ts').SessionRow,
 *   readonly appendMessages: import('../types/Types.ts').QueuedAppendMessage[],
 *   readonly reason: string,
 *   readonly markStoppedState: () => AbortController | undefined,
 *   readonly isLoopRunning: () => boolean,
 *   readonly changeState: (nextState: import('../types/Types.ts').SessionState) => void,
 *   readonly drainQueue: () => number,
 * }} params 停跑上下文与回调。
 */
export function executeSessionStop(params) {
  if (params.row.state === 'archived' || params.row.archived === true) {
    throw new Error(`会话 ${params.row.id} 已归档，禁止停止或修改`);
  }
  const abortController = params.markStoppedState();
  if (abortController !== undefined) {
    abortController.abort();
  }
  params.row.reply = params.reason;
  sessionTraceSink.runInSessionScope({
    bus: params.bus,
    sessionId: params.row.id,
    fn: () => {
      params.changeState('stopped');
      if (!params.isLoopRunning() && params.appendMessages.length > 0) {
        params.drainQueue();
      }
    },
  });
}

/**
 * 推进会话单循环互斥主循环，并在停跑期间收到新消息时自动等待上一代结束后重跑。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly session: import('../types/Types.ts').SessionInstance,
 *   readonly ctrl: {
 *     loopRunning: boolean,
 *     stopRequested: boolean,
 *     rerunRequested: boolean,
 *     runGeneration: number,
 *     runStartedAt: number,
 *     abortController: AbortController | undefined,
 *     activeRunPromise: Promise<import('../types/Types.ts').SessionRow> | undefined,
 *     pendingRerunPromise: Promise<import('../types/Types.ts').SessionRow> | undefined,
 *   },
 *   readonly runOneStep: (signal: AbortSignal) => Promise<'continue' | 'halt'>,
 *   readonly changeState: (nextState: import('../types/Types.ts').SessionState) => void,
 *   readonly drainQueue: () => number,
 * }} params 会话实例、循环控制状态与单步回调。
 * @returns {Promise<import('../types/Types.ts').SessionRow>} 推进完成后的会话状态行。
 */
export async function runSessionMutex(params) {
  const { session, ctrl } = params;
  if (session.row.state === 'archived' || session.row.archived === true) {
    throw new Error(`会话 ${session.row.id} 已归档，禁止继续运行`);
  }
  if (ctrl.loopRunning && ctrl.activeRunPromise !== undefined) {
    if (!ctrl.stopRequested && session.row.state === 'running') {
      return ctrl.activeRunPromise;
    }
    ctrl.rerunRequested = true;
    if (ctrl.pendingRerunPromise === undefined) {
      const priorLoop = ctrl.activeRunPromise;
      ctrl.pendingRerunPromise = (async () => {
        try {
          await priorLoop;
        } finally {
          ctrl.pendingRerunPromise = undefined;
        }
        if (session.row.state === 'archived' || session.row.archived === true) {
          throw new Error(`会话 ${session.row.id} 已归档，禁止继续运行`);
        }
        if (!ctrl.rerunRequested) return session.row;

        ctrl.rerunRequested = false;
        return runSessionMutex(params);
      })();
    }
    return ctrl.pendingRerunPromise;
  }

  ctrl.loopRunning = true;
  ctrl.runGeneration += 1;
  const loopGen = ctrl.runGeneration;
  ctrl.stopRequested = false;
  ctrl.rerunRequested = false;
  ctrl.abortController = new AbortController();
  const abortSignal = ctrl.abortController.signal;
  ctrl.runStartedAt = Date.now();

  const loopPromise = sessionTraceSink.runInSessionScope({
    bus: params.bus,
    sessionId: session.row.id,
    fn: () =>
      sessionLoopHelper.执行主循环生命周期({
        session,
        abortSignal,
        isStopRequested: () => ctrl.stopRequested,
        runOneStep: params.runOneStep,
        changeState: params.changeState,
        drainQueue: params.drainQueue,
        formatError: (err) => recordUtils.getErrorMessage(err),
        onFinally: () => {
          if (ctrl.runGeneration === loopGen) {
            ctrl.loopRunning = false;
            ctrl.activeRunPromise = undefined;
          }
        },
      }),
  });
  ctrl.activeRunPromise = loopPromise;
  return loopPromise;
}

/**
 * 创建或按 ID 复用内存会话实例，加载历史种子并按容量上限清理空闲缓存。
 * @template {import('../types/Types.ts').SessionInstance} T
 * @param {{
 *   readonly sessionRecords: Map<string, T>,
 *   readonly maxCachedSessions: number,
 *   readonly options?: import('../types/Types.ts').CreateSessionOptions,
 *   readonly instantiate: (row: import('../types/Types.ts').SessionRow) => T,
 * }} params 缓存映射、上限、建会话配置与实例工厂。
 * @returns {T} 新建或复用的会话实例。
 */
export function createOrReuseSession(params) {
  let sessionId = '';
  if (params.options !== undefined && params.options.id !== undefined) {
    sessionId = params.options.id;
  }
  if (sessionId.length === 0) {
    sessionId = recordUtils.generateId20();
  }

  const existing = params.sessionRecords.get(sessionId);
  if (existing !== undefined) {
    if (params.options !== undefined && params.options.model !== undefined) {
      existing.row.model = params.options.model;
    }
    sessionStateHelper.刷新缓存顺序({ map: params.sessionRecords, key: sessionId, value: existing });
    return existing;
  }

  const created = params.instantiate(sessionStateHelper.构造初始会话行({ id: sessionId, options: params.options }));
  if (params.options !== undefined && params.options.seed !== undefined && params.options.seed.messages !== undefined) {
    created.messages.push(...params.options.seed.messages);
  }
  sessionStateHelper.刷新缓存顺序({ map: params.sessionRecords, key: sessionId, value: created });
  sessionLoopHelper.清理空闲会话记录({
    sessionRecords: params.sessionRecords,
    maxCachedSessions: params.maxCachedSessions,
  });
  return created;
}

/**
 * 批量停止当前全部处于 running 状态的内存会话。
 * @param {{
 *   readonly sessions: Iterable<import('../types/Types.ts').SessionInstance>,
 *   readonly reason?: string,
 * }} params 内存会话集合与停止原因。
 * @returns {number} 本次实际触发停止的会话数量。
 */
export function stopAllRunningSessions(params) {
  let stopReason = '服务停机';
  if (typeof params.reason === 'string' && params.reason.trim().length > 0) {
    stopReason = params.reason.trim();
  }
  let stoppedCount = 0;
  for (const session of params.sessions) {
    if (session.row.state === 'running') {
      session.stop(stopReason);
      stoppedCount += 1;
    }
  }
  return stoppedCount;
}
