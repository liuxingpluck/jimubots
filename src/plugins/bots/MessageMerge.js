// @ts-check
/**
 * 积木 AI 1 秒连发消息合并工具（归属 bots）：同键 1000ms 内直接 push 进 texts，到期 \n 拼起派发一次。
 */
export const DEFAULT_MERGE_WINDOW_MS = 1000;

/**
 * 创建 1 秒连发合并器（Map 存 { texts, resolves, rejects, timer }）。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.constructor 与离线探针调用。
 * @param {{ readonly windowMs?: number }} [options] 可选窗口毫秒数。
 * @returns {{
 *   readonly add: (
 *     i: import('../../types/Types.ts').MergeMessageInput,
 *   ) => Promise<import('../../types/Types.ts').MergeOutcome>,
 *   readonly clear: () => void,
 * }} 合并提交函数与卸载清理函数。
 */
export function 创建连发合并器(options = {}) {
  let windowMs = DEFAULT_MERGE_WINDOW_MS;                                        // 连发合帧等待窗口毫秒数
  if (typeof options.windowMs === 'number' && options.windowMs >= 0) windowMs = options.windowMs;
  /**
   * 分组键到待合帧批次状态（正文、承诺句柄与定时器）的映射表。
   * @type {Map<string, {
   *   texts: string[],
   *   resolves: Array<(r: import('../../types/Types.ts').MergeOutcome) => void>,
   *   rejects: Array<(e: unknown) => void>,
   *   timer: ReturnType<typeof setTimeout>,
   * }>}
   */
  const batches = new Map();

  //==========================================================
  //  1. 同键消息入窗，首条到达开启定时窗口
  //==========================================================
  /**
   * 将单条消息加入 1 秒连发合并窗口，到期后整批派发一次并返回本条序号结果。
   * @param {import('../../types/Types.ts').MergeMessageInput} input 合帧键值、消息正文与派发函数。
   * @returns {Promise<import('../../types/Types.ts').MergeOutcome>} 本条消息在批次内的派发结果。
   */
  const add = (input) => new Promise((resolve, reject) => {
    const slot = batches.get(input.key);                                         // 当前键已开启的合并批次
    if (slot !== undefined) {
      slot.texts.push(input.text);
      slot.resolves.push(resolve);
      slot.rejects.push(reject);
      return;
    }
    const texts = [input.text];                                                  // 按到达序累计的正文数组
    /**
     * 当前合并窗口内等待兑现的结果回调队列。
     * @type {Array<(r: import('../../types/Types.ts').MergeOutcome) => void>}
     */
    const resolves = [resolve];
    /**
     * 当前合并窗口内等待异常通知的拒绝回调队列。
     * @type {Array<(e: unknown) => void>}
     */
    const rejects = [reject];
    const timer = setTimeout(() => {

      //==========================================================
      //  2. 窗口到期摘除批次，拼接并派发一次
      //==========================================================
      batches.delete(input.key);
      void input.dispatch(texts.join('\n')).then(
        (turn) => {
          const count = resolves.length;                                         // 本批合并的总消息条数
          for (let idx = 0; idx < count; idx += 1) {
            resolves[idx]({ turn, index: idx, count });
          }
        },
        (err) => {
          for (const fail of rejects) {
            fail(err);
          }
        },
      );
    }, windowMs);
    batches.set(input.key, { texts, resolves, rejects, timer });
  });

  //==========================================================
  //  3. 插件卸载时取消未触发的定时器
  //==========================================================
  /**
   * 插件卸载停机时取消全部尚未到期的连发合帧定时器并清空批次表。
   */
  const clear = () => {
    for (const item of batches.values()) {
      clearTimeout(item.timer);
    }
    batches.clear();
  };
  return { add, clear };
}
