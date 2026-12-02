/**
 * 单会话突发连发消息防抖合并器（`#429` / `#430`，零外部运行时依赖）：
 * - 同 `(botId, sessionId)` 在 `windowMs > 0` 防抖窗口内连续抵达的消息自动换行拼接并保序合并附件为单轮，
 *   批次内全部调用方共享同一终态结果；
 * - 窗口到期后直接非阻塞并发派发，不再卡在旧在途轮次之后排队等待；
 * - `cancel(sessionId)` 与 `dispose()` 立即清理定时器并干净收敛缓冲等待方，零定时器泄漏与零未处理拒绝。
 */
import type { ChatAttachment } from './Bots.ts';

/** 默认单批次允许合并保留的最大附件数。 */
export const DEFAULT_COALESCE_MAX_ATTACHMENTS = 8;

/** 进入合并缓冲区的单条消息条目。 */
export interface CoalesceEntry {
  readonly botId: string;                              /** 目标机器人 ID */
  readonly sessionId: string;                          /** 目标会话 ID */
  readonly text: string;                               /** 单条入站消息正文 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选附件列表 */
}

/** 防抖窗口收敛后合并生成的单轮批次载荷。 */
export interface CoalescedBatch extends CoalesceEntry {
  readonly count: number;    /** 合并的原始消息条数 */
}

/** 合并提交结果联合类型（取消时干净收敛而非 reject，避免未处理 Promise 拒绝）。 */
export type CoalesceOutcome<TResult> =
  | { readonly cancelled: false; readonly mergedCount: number; readonly result: TResult }
  | { readonly cancelled: true; readonly mergedCount: number; readonly reason: string };

/** 合并器构造配置项。 */
export interface MessageCoalescerOptions {
  readonly windowMs?: number;          /** 防抖合并窗口毫秒数（默认 0 禁用） */
  readonly maxAttachments?: number;    /** 单批次最大合并附件数（默认 8） */
}

/** 单次提交入参（`#783`）。 */
export interface CoalesceSubmitInput<TResult> {
  readonly entry: CoalesceEntry;                                     /** 入站消息条目 */
  readonly dispatch: (batch: CoalescedBatch) => Promise<TResult>;    /** 窗口收敛后的派发回调 */
}

/** 内部缓冲等待者记录。 */
interface BufferedWaiter {
  readonly entry: CoalesceEntry;                                     /** 原始消息条目 */
  readonly resolve: (outcome: CoalesceOutcome<unknown>) => void;     /** 收敛回调 */
  readonly reject: (error: unknown) => void;                         /** 异常透传回调 */
}

/** 内部单个 `(botId, sessionId)` 活跃防抖槽位。 */
interface PendingCoalesceSlot {
  readonly botId: string;                                            /** 归属机器人 ID */
  readonly sessionId: string;                                        /** 归属会话 ID */
  readonly dispatch: (batch: CoalescedBatch) => Promise<unknown>;    /** 派发回调 */
  readonly waiters: BufferedWaiter[];                                /** 同批次等待者列表 */
  timer: ReturnType<typeof setTimeout>;                              /** 防抖定时器句柄 */
}

/** 规整合并窗口毫秒数（非法值或非正数统一收敛为 0）。 */
function normalizeWindowMs(rawMs: number | undefined): number {
  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs) || rawMs <= 0) return 0;

  return Math.floor(rawMs);
}

/** 合并同一防抖槽位内的多条消息正文与附件列表（保序截断至附件上限）。 */
function buildCoalescedBatch(slot: PendingCoalesceSlot, maxAttachments: number): CoalescedBatch {
  const textParts: string[] = [];
  const merged: ChatAttachment[] = [];
  for (const waiter of slot.waiters) {
    if (waiter.entry.text.length > 0) {
      textParts.push(waiter.entry.text);
    }
    for (const att of waiter.entry.attachments ?? []) {
      if (merged.length < maxAttachments) {
        merged.push(att);
      }
    }
  }
  return {
    botId: slot.botId,
    sessionId: slot.sessionId,
    text: textParts.join('\n'),
    ...(merged.length > 0 && { attachments: merged }),
    count: slot.waiters.length,
  };
}

/** 零依赖单会话突发消息防抖合并器（超窗口直接并发派发，绝不卡死在旧在途轮次后）。 */
export class MessageCoalescer {
  private windowMs: number;                                             /** 当前防抖合并窗口毫秒数 */
  private readonly maxAttachments: number;                              /** 单批次最大合并附件数 */
  private readonly pending = new Map<string, PendingCoalesceSlot>();    /** `${botId}\0${sessionId}` -> 槽位 */
  private disposed = false;                                             /** 实例是否已销毁 */

  /** 构造突发消息防抖合并器（默认 windowMs=0 零延迟直通）。 */
  constructor(options?: MessageCoalescerOptions) {
    this.windowMs = normalizeWindowMs(options?.windowMs);
    const rawMax = options?.maxAttachments;
    this.maxAttachments = DEFAULT_COALESCE_MAX_ATTACHMENTS;
    if (typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax > 0) {
      this.maxAttachments = rawMax;
    }
  }

  /** 读取当前防抖合并窗口毫秒数（0 表示关闭）。 */
  getWindowMs(): number {
    return this.windowMs;
  }

  /** 动态更新防抖合并窗口毫秒数（<=0 关闭）。 */
  setWindowMs(windowMs: number): void {
    this.windowMs = normalizeWindowMs(windowMs);
  }

  /** 查询指定会话当前是否存在未派发的防抖缓冲消息。 */
  hasPending(sessionId: string): boolean {
    return this.getPendingCount(sessionId) > 0;
  }

  /** 统计全部或指定会话当前缓冲中的待合并消息条数。 */
  getPendingCount(sessionId?: string): number {
    const cleanId = sessionId?.trim();
    let total = 0;
    for (const slot of this.pending.values()) {
      if (cleanId === undefined || cleanId.length === 0 || slot.sessionId === cleanId) {
        total += slot.waiters.length;
      }
    }
    return total;
  }

  /** 提交单条入站消息：窗口关闭时直通执行；开启时在防抖窗口内缓冲合并后非阻塞派发。 */
  async submit<TResult>(input: CoalesceSubmitInput<TResult>): Promise<CoalesceOutcome<TResult>> {
    if (this.disposed) return { cancelled: true, mergedCount: 1, reason: 'disposed' };

    const cleanSessionId = input.entry.sessionId.trim();
    const cleanBotId = input.entry.botId.trim();
    const entry: CoalesceEntry = { ...input.entry, botId: cleanBotId, sessionId: cleanSessionId };
    if (this.windowMs <= 0) {
      const atts = entry.attachments?.slice(0, this.maxAttachments);
      const batch: CoalescedBatch = {
        ...entry,
        ...(atts !== undefined && atts.length > 0 && { attachments: atts }),
        count: 1,
      };
      const result = await input.dispatch(batch);
      return { cancelled: false, mergedCount: 1, result };
    }

    const slotKey = `${cleanBotId}\0${cleanSessionId}`;
    return new Promise<CoalesceOutcome<TResult>>((resolve, reject) => {
      const waiter: BufferedWaiter = { entry, resolve: resolve as BufferedWaiter['resolve'], reject };
      const existing = this.pending.get(slotKey);
      if (existing !== undefined) {
        clearTimeout(existing.timer);
        existing.waiters.push(waiter);
        existing.timer = this.scheduleFlush(slotKey);
        return;
      }
      this.pending.set(slotKey, {
        botId: cleanBotId,
        sessionId: cleanSessionId,
        dispatch: input.dispatch,
        waiters: [waiter],
        timer: this.scheduleFlush(slotKey),
      });
    });
  }

  /** 取消指定会话缓冲中的全部待合并消息，清理定时器并干净收敛所有等待方。 */
  cancel(sessionId: string, reason = 'cancelled'): number {
    const cleanId = sessionId.trim();
    if (cleanId.length === 0) return 0;

    let total = 0;
    for (const [slotKey, slot] of [...this.pending.entries()]) {
      if (slot.sessionId === cleanId) {
        total += this.abortSlot(slotKey, slot, reason);
      }
    }
    return total;
  }

  /** 销毁合并器：清理全部定时器并干净收敛全部待合并等待方。 */
  dispose(): void {
    this.disposed = true;
    for (const [slotKey, slot] of [...this.pending.entries()]) {
      this.abortSlot(slotKey, slot, 'disposed');
    }
  }

  /** 清理单个槽位定时器并以取消结果收敛全部等待方。 */
  private abortSlot(slotKey: string, slot: PendingCoalesceSlot, reason: string): number {
    clearTimeout(slot.timer);
    this.pending.delete(slotKey);
    const outcome: CoalesceOutcome<unknown> = { cancelled: true, mergedCount: slot.waiters.length, reason };
    for (const waiter of slot.waiters) {
      waiter.resolve(outcome);
    }
    return slot.waiters.length;
  }

  /** 为指定槽位创建防抖定时器（`cancel`/`dispose` 保证零泄漏）。 */
  private scheduleFlush(slotKey: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => { void this.flushSlot(slotKey); }, this.windowMs);
  }

  /** 摘除已到期槽位、合并正文与附件并直接派发结果（不阻塞在同会话前序在途轮次后）。 */
  private async flushSlot(slotKey: string): Promise<void> {
    const slot = this.pending.get(slotKey);
    if (slot === undefined) return;

    this.pending.delete(slotKey);
    if (this.disposed) {
      this.abortSlot(slotKey, slot, 'disposed');
      return;
    }
    const batch = buildCoalescedBatch(slot, this.maxAttachments);
    try {
      const result = await slot.dispatch(batch);
      for (const waiter of slot.waiters) {
        waiter.resolve({ cancelled: false, mergedCount: batch.count, result });
      }
    } catch (error: unknown) {
      for (const waiter of slot.waiters) {
        waiter.reject(error);
      }
    }
  }
}
