// @ts-check
/**
 * 积木 AI 工作子会话（kind='work'）并发名额与墙钟超时统一守卫：
 * 供 BuiltinTools.create_work_session 与 SessionTools.append_to_session 共用，
 * 确保无论是新建还是唤醒已结束 work 会话均严格受 4/父、8/全局与 5 分钟超时保护。
 */

/** 单个派生工作子会话墙钟超时上限（5 分钟）。 */
export const MAX_WORK_SESSION_MS = 5 * 60_000;

/** 单个父会话同时活跃的派生工作子会话上限。 */
export const MAX_CONCURRENT_WORK_PER_PARENT = 4;

/** 进程全局同时活跃的派生工作子会话上限。 */
export const MAX_GLOBAL_ACTIVE_WORK_SESSIONS = 8;

/** 工作子会话默认最大推理步数上限。 */
export const WORK_SESSION_MAX_STEPS = 24;

/**
 * 按父会话 ID 统计当前并发运行中的工作子会话数。
 * @type {Map<string, number>}
 */
const 父会话并发工作数表 = new Map();

/** 进程全局当前活跃的派生工作子会话数。 */
let 全局活跃工作会话数 = 0;

/**
 * 读取当前全局与指定父会话的活跃 work 并发计数快照（供自检与监控观测）。
 * 建议英文：getWorkConcurrencyStats
 * @param {{ readonly parentId?: string }} [input] 可选父会话编号。
 * @returns {{ readonly globalActive: number, readonly parentActive: number }} 并发计数快照。
 */
export function 读取工作并发计数(input = {}) {
  let parentActive = 0;
  if (input.parentId !== undefined) {
    const count = 父会话并发工作数表.get(input.parentId);
    if (count !== undefined) {
      parentActive = count;
    }
  }
  return { globalActive: 全局活跃工作会话数, parentActive };
}

/**
 * 申请工作子会话并发名额（单父上限 4、全局上限 8），超限时显式抛错拒绝。
 * 建议英文：acquireWorkConcurrencySlot
 * @param {{ readonly parentId: string }} input 父会话 20 位编号。
 */
export function 申请工作并发名额(input) {
  let parentActive = 父会话并发工作数表.get(input.parentId);
  if (parentActive === undefined) {
    parentActive = 0;
  }
  if (parentActive >= MAX_CONCURRENT_WORK_PER_PARENT) {
    throw new Error(`当前会话并发工作子会话数已达上限（${String(MAX_CONCURRENT_WORK_PER_PARENT)}）`);
  }
  if (全局活跃工作会话数 >= MAX_GLOBAL_ACTIVE_WORK_SESSIONS) {
    throw new Error(`全局活跃工作子会话数已达上限（${String(MAX_GLOBAL_ACTIVE_WORK_SESSIONS)}），请稍后重试`);
  }
  父会话并发工作数表.set(input.parentId, parentActive + 1);
  全局活跃工作会话数 += 1;
}

/**
 * 释放单次派生或唤醒工作会话占用的父会话与全局并发名额。
 * 建议英文：releaseWorkConcurrencySlot
 * @param {{ readonly parentId: string }} input 父会话 20 位编号。
 */
export function 释放工作并发名额(input) {
  if (全局活跃工作会话数 > 0) {
    全局活跃工作会话数 -= 1;
  }
  const curCount = 父会话并发工作数表.get(input.parentId);
  if (curCount === undefined || curCount <= 1) {
    父会话并发工作数表.delete(input.parentId);
    return;
  }
  父会话并发工作数表.set(input.parentId, curCount - 1);
}

/**
 * 在墙钟超时（默认 5 分钟）与可选父信号联动保护下运行指定 work 会话主循环。
 * 建议英文：runWorkSessionWithTimeout
 * @param {{
 *   readonly workSession: import('../Types.ts').SessionInstance,
 *   readonly parentSignal?: AbortSignal,
 *   readonly timeoutMs?: number,
 *   readonly timeoutReason?: string,
 * }} input 目标工作会话、可选父级中止信号、超时毫秒与超时原因。
 * @returns {Promise<import('../Types.ts').SessionRow>} 运行收工后的会话状态行快照。
 */
export async function 带超时运行工作会话(input) {
  let timeoutMs = MAX_WORK_SESSION_MS;
  if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutMs = Math.floor(input.timeoutMs);
  }
  let timeoutReason = '工作子会话执行超时自动停止（>5 分钟）';
  if (typeof input.timeoutReason === 'string' && input.timeoutReason.trim().length > 0) {
    timeoutReason = input.timeoutReason.trim();
  }

  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort();
  }, timeoutMs);
  if (typeof timeoutTimer.unref === 'function') {
    timeoutTimer.unref();
  }

  /** @type {AbortSignal[]} */
  const signals = [timeoutController.signal];
  if (input.parentSignal !== undefined) {
    signals.push(input.parentSignal);
  }
  const mergedSignal = AbortSignal.any(signals);
  const onMergedAbort = () => {
    const curState = input.workSession.row.state;
    if (curState !== 'running' && !input.workSession.loopRunning) return;
    if (input.parentSignal !== undefined && input.parentSignal.aborted) {
      input.workSession.stop('父会话已停止');
      return;
    }
    input.workSession.stop(timeoutReason);
  };
  mergedSignal.addEventListener('abort', onMergedAbort, { once: true });

  try {
    return await input.workSession.run();
  } finally {
    clearTimeout(timeoutTimer);
    mergedSignal.removeEventListener('abort', onMergedAbort);
  }
}
