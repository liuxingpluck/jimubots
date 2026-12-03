// @ts-check
/**
 * 积木 AI HTTP 渠道薄收件提交辅助（归属 ch_web_api 插件目录）：
 * 把 /api/chat、/api/message、/api/message/async 的入站消息统一转发给 bots.receiveMessage 处理，
 * 自身仅保留已并入回执构造与批次尾条判断。
 */

/**
 * 单次对话提交参数。
 * @typedef {Object} ChatSubmitInput
 * @property {import('../../Bus.ts').Bus} bus 总线门面。
 * @property {string} text 本条消息正文。
 * @property {string | undefined} [forkFromSessionId] 可选：分叉来源 20 位会话 ID。
 * @property {string | undefined} [sender] 可选：发言人标识。
 * @property {string | undefined} botId 可选：机器人 ID 或名称。
 * @property {string | undefined} model 可选：覆盖模型标识。
 * @property {import('../../Types.ts').EntryTraceSnapshot | undefined} [entryTrace] 可选：入站入口与调用链追踪快照。
 */

/**
 * 提交连发对话：直接委派给 bots.receiveMessage 完成机器人解析、1 秒合并与开跑会话。
 * 建议英文：submitMergedChat
 * @param {ChatSubmitInput} input 提交参数。
 * @returns {Promise<import('../../Types.ts').MergeOutcome>} 批次派发结果（含本条序号与批次条数）。
 */
export function 提交连发对话(input) {
  return input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'bots',
    fn: 'receiveMessage',
    args: [
      {
        channel: 'web',
        botId: input.botId,
        sender: input.sender,
        text: input.text,
        model: input.model,
        forkFromSessionId: input.forkFromSessionId,
        entryTrace: input.entryTrace,
      },
    ],
    reason: '委托 bots.receiveMessage 统一收件、1 秒合并并开跑 20 位并发会话',
  });
}

/**
 * 判断本条是否为批次尾条（尾条负责等待并返回模型回复）。
 * 建议英文：isMergeTail
 * @param {{ readonly outcome: import('../../Types.ts').MergeOutcome }} input 批次结果。
 * @returns {boolean} 尾条返回 true。
 */
export function 是否批次尾条(input) {
  return input.outcome.index === input.outcome.count - 1;
}

/**
 * 构造已并入回执：批次内非尾条的统一返回体（不等待模型，避免前端挂起或重复渲染回复）。
 * 建议英文：buildMergedReceipt
 * @param {{ readonly outcome: import('../../Types.ts').MergeOutcome }} input 批次结果。
 * @returns {Record<string, unknown>} JSON 返回体。
 */
export function 构造已并入回执(input) {
  const session = input.outcome.turn.session;
  const sessionId = session.row.id;
  let botId = '';
  const rawBotId = session.读取扩展数据('botId');
  if (typeof rawBotId === 'string') {
    botId = rawBotId;
  }
  let botName = '';
  const rawBotName = session.读取扩展数据('botName');
  if (typeof rawBotName === 'string') {
    botName = rawBotName;
  }
  return {
    ok: true,
    accepted: true,
    merged: true,
    mergedInto: sessionId,
    mergedCount: input.outcome.count,
    mergedIndex: input.outcome.index,
    sessionId,
    botId,
    botName,
    state: 'merged',
    status: 'merged',
    reply: '',
  };
}
