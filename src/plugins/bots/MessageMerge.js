// @ts-check
/**
 * 积木 AI 1 秒连发消息合并器（归属 bots 插件目录）：
 * 同一分组键从首条到达起的固定窗口内（默认 1000ms，不续期）的碎片按到达顺序换行拼接，窗口到期只派发一次；
 * 窗口外到达的消息另开新窗口，由派发回调开启全新 20 位 ID 会话并发直跑，绝不排队等待前序会话。
 */

/** 默认合并窗口毫秒数。 */
export const DEFAULT_MERGE_WINDOW_MS = 1000;

/**
 * 窗口内单条碎片消息的等待者。
 * @typedef {Object} MergeWaiter
 * @property {string} text 碎片消息正文。
 * @property {(outcome: import('../../Types.ts').MergeOutcome) => void} resolve 派发成功回告。
 * @property {(error: unknown) => void} reject 派发失败或合并器关闭回告。
 */

/**
 * 单个分组键的合并窗口槽位。
 * @typedef {Object} MergeSlot
 * @property {MergeWaiter[]} waiters 按到达顺序排列的等待者。
 * @property {(text: string) => Promise<import('../../Types.ts').MergedTurn>} dispatch 首条消息携带的派发回调。
 * @property {ReturnType<typeof setTimeout>} timer 窗口到期定时器。
 */

/**
 * 创建关闭错误：带 503 状态码，HTTP 渠道可直接透传给前端。
 * 建议英文：createClosedError
 * @returns {Error & { statusCode: number }} 关闭错误对象。
 */
function 创建关闭错误() {
  const error = /** @type {Error & { statusCode: number }} */ (new Error('服务正在关闭，消息未派发'));
  error.statusCode = 503;
  return error;
}

/**
 * 连发消息合并器。
 * 建议英文：MessageMerger
 */
export class 连发合并器 {
  /**
   * 构造连发合并器。
   * @param {{ readonly windowMs: number }} options 合并窗口毫秒数。
   */
  constructor(options) {
    /** @private @readonly @type {number} */
    this.windowMs = options.windowMs;
    /** @private @readonly @type {Map<string, MergeSlot>} */
    this.slots = new Map();
    /** @private @type {boolean} */
    this.closed = false;
  }

  /**
   * 提交一条碎片：同键窗口内追加，否则开新窗口；窗口到期统一派发后按到达序号回告每条消息。
   * @param {import('../../Types.ts').MergeMessageInput} input 分组键、正文与派发回调。
   * @returns {Promise<import('../../Types.ts').MergeOutcome>} 本条消息所在批次的派发结果。
   */
  add(input) {
    if (this.closed) return Promise.reject(创建关闭错误());

    return new Promise((resolve, reject) => {
      /** @type {MergeWaiter} */
      const waiter = { text: input.text, resolve, reject };
      const existing = this.slots.get(input.key);
      if (existing !== undefined) {
        existing.waiters.push(waiter);
        return;
      }
      const timer = setTimeout(() => {
        void this.收口派发({ key: input.key });
      }, this.windowMs);
      this.slots.set(input.key, { waiters: [waiter], dispatch: input.dispatch, timer });
    });
  }

  /** 关闭合并器：清理全部窗口定时器，并以 503 错误回告全部未派发的等待者。 */
  close() {
    this.closed = true;
    for (const slot of this.slots.values()) {
      clearTimeout(slot.timer);
      for (const waiter of slot.waiters) {
        waiter.reject(创建关闭错误());
      }
    }
    this.slots.clear();
  }

  /**
   * 收口派发：摘除槽位，换行拼接碎片后只派发一次，并把同一结果按序号回告全部等待者。
   * 建议英文：flushSlot
   * @private
   * @param {{ readonly key: string }} input 分组键。
   * @returns {Promise<void>} 派发与回告完成承诺。
   */
  async 收口派发(input) {
    const slot = this.slots.get(input.key);
    if (slot === undefined) return;

    this.slots.delete(input.key);
    /** @type {string[]} */
    const parts = [];
    for (const waiter of slot.waiters) {
      parts.push(waiter.text);
    }
    const count = slot.waiters.length;
    try {
      const turn = await slot.dispatch(parts.join('\n'));
      for (let index = 0; index < count; index += 1) {
        const waiter = slot.waiters[index];
        if (waiter !== undefined) {
          waiter.resolve({ turn, index, count });
        }
      }
    } catch (error) {
      // 派发失败时同批全部请求收到同一个错误，绝不留下永久挂起的等待者。
      for (const waiter of slot.waiters) {
        waiter.reject(error);
      }
    }
  }
}
