// @ts-check
/**
 * 积木 AI HTTP 渠道薄收件提交辅助（归属 ch_web_api 插件目录）：
 * 将 /api/message/async 入站消息直接透传给 bots.receiveMessage 处理。
 */

/**
 * 提交连发对话：直接委派给 bots.receiveMessage 完成机器人解析、1 秒合并与开跑会话。
 * 建议英文：submitMergedChat
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly text: string,
 *   readonly forkFromSessionId?: string,
 *   readonly sender?: string,
 *   readonly botId?: string,
 *   readonly model?: string,
 *   readonly entryTrace?: import('../../Types.ts').EntryTraceSnapshot,
 * }} input 提交参数。
 * @returns {Promise<import('../../Types.ts').MergeOutcome>} 批次派发结果。
 */
export function 提交连发对话(input) {
  return input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'bots',
    fn: 'receiveMessage',
    args: [{
      channel: 'web',
      botId: input.botId,
      sender: input.sender,
      text: input.text,
      model: input.model,
      forkFromSessionId: input.forkFromSessionId,
      entryTrace: input.entryTrace,
    }],
    reason: '委托 bots.receiveMessage 统一收件、1 秒合并并开跑 20 位并发会话',
  });
}
