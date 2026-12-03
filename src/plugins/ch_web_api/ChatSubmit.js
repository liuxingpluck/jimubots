// @ts-check
/**
 * 积木 AI HTTP 渠道连发对话提交辅助（归属 ch_web_api 插件目录）：
 * 把 /api/chat、/api/message、/api/message/async 的入站消息交给 bots 插件 1 秒合并器，
 * 窗口收口后直接开跑一个全新 20 位并发会话，并发直跑不阻塞、不回滚历史。
 */
import * as chatHelpers from './ChatHelpers.js';

/**
 * 单次对话提交参数。
 * @typedef {Object} ChatSubmitInput
 * @property {import('../../Bus.ts').Bus} bus 总线门面。
 * @property {string} text 本条消息正文（派发时为合并后正文）。
 * @property {string | undefined} [forkFromSessionId] 可选：分叉来源 20 位会话 ID。
 * @property {string | undefined} botId 可选：机器人 ID 或名称。
 * @property {string | undefined} model 可选：覆盖模型标识。
 */

/**
 * 开跑合并会话：直接创建全新 20 位并发会话、写入合并文本并启动主循环（不等待收工）。
 * 建议英文：startMergedTurn
 * @param {ChatSubmitInput} input 提交参数（text 已为合并后文本）。
 * @returns {Promise<import('../../Types.ts').MergedTurn>} 会话句柄与收工承诺。
 */
async function 开跑合并会话(input) {
  const prepared = chatHelpers.准备对话会话({
    bus: input.bus,
    forkFromSessionId: input.forkFromSessionId,
    botId: input.botId,
    model: input.model,
  });
  prepared.session.send(input.text);
  const runResult = prepared.session.run();
  return { session: prepared.session, runResult };
}

/**
 * 提交连发对话：按「渠道 + 机器人 + 分叉来源」分组交给 bots 合并器，返回本条所在批次结果。
 * 建议英文：submitMergedChat
 * @param {ChatSubmitInput} input 提交参数。
 * @returns {Promise<import('../../Types.ts').MergeOutcome>} 批次派发结果（含本条序号与批次条数）。
 */
export function 提交连发对话(input) {
  let botKey = 'default';
  if (input.botId !== undefined) {
    botKey = input.botId;
  }
  let forkKey = '';
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.length > 0) {
    forkKey = `:fork:${input.forkFromSessionId}`;
  }
  /**
   * 窗口收口回调：用合并后正文开跑会话。
   * @param {string} mergedText 合并后的消息正文。
   * @returns {Promise<import('../../Types.ts').MergedTurn>} 会话句柄。
   */
  const dispatch = (mergedText) => 开跑合并会话({ ...input, text: mergedText });
  return input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'bots',
    fn: '合并连发消息',
    args: [{ key: `http:${botKey}${forkKey}`, text: input.text, dispatch }],
    reason: '1 秒窗口内同机器人连发碎片合并为一句，只开跑一个新并发会话',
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
