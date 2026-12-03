// @ts-check
/**
 * 积木 AI 1 秒连发消息合并工具（归属 bots）：同键 1000ms 内直接 push 进 texts，到期 \n 拼起派发一次。
 */
export const DEFAULT_MERGE_WINDOW_MS = 1000;

/**
 * 创建 1 秒连发合并器（Map 存 { texts, resolves, rejects, timer }）。
 * @param {{ readonly windowMs?: number }} [options] 可选窗口毫秒数。
 * @returns {{
 *   readonly add: (i: import('../../Types.ts').MergeMessageInput) => Promise<import('../../Types.ts').MergeOutcome>,
 *   readonly clear: () => void,
 * }} 合并提交函数与卸载清理函数。
 */
export function 创建连发合并器(options = {}) {
  let windowMs = DEFAULT_MERGE_WINDOW_MS;                                        // 连发合帧等待窗口毫秒数
  if (typeof options.windowMs === 'number' && options.windowMs >= 0) windowMs = options.windowMs;
  /**
   * @type {Map<string, {
   *   texts: string[],
   *   resolves: Array<(r: import('../../Types.ts').MergeOutcome) => void>,
   *   rejects: Array<(e: unknown) => void>,
   *   timer: ReturnType<typeof setTimeout>,
   * }>}
   */
  const batches = new Map();                                                     // 分组键到待合帧批次映射

  // ==================== 1. 同键消息入窗，首条到达开启定时窗口 ====================
  /** @param {import('../../Types.ts').MergeMessageInput} input */
  const add = (input) => new Promise((resolve, reject) => {
    const slot = batches.get(input.key);                                         // 当前键已开启的合并批次
    if (slot !== undefined) {
      slot.texts.push(input.text);
      slot.resolves.push(resolve);
      slot.rejects.push(reject);
      return;
    }
    const texts = [input.text];                                                  // 按到达序累计的正文数组
    /** @type {Array<(r: import('../../Types.ts').MergeOutcome) => void>} */ const resolves = [resolve];
    /** @type {Array<(e: unknown) => void>} */ const rejects = [reject];
    const timer = setTimeout(() => {
      // ==================== 2. 窗口到期摘除批次，拼接并派发一次 ====================
      batches.delete(input.key);
      void input.dispatch(texts.join('\n')).then((turn) => {
        const count = resolves.length;                                           // 本批合并的总消息条数
        for (let idx = 0; idx < count; idx += 1) resolves[idx]({ turn, index: idx, count });
      }, (err) => { for (const fail of rejects) fail(err); });
    }, windowMs);
    batches.set(input.key, { texts, resolves, rejects, timer });
  });

  // ==================== 3. 插件卸载时取消未触发的定时器 ====================
  const clear = () => { for (const item of batches.values()) clearTimeout(item.timer); batches.clear(); };
  return { add, clear };
}
