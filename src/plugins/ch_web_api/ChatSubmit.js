// @ts-check
/**
 * 积木 AI HTTP 渠道连发对话提交辅助（归属 ch_web_api 插件目录）：
 * 把 /api/chat、/api/message、/api/message/async 的入站消息交给 bots 插件 1 秒合并器，
 * 窗口收口后只为合并文本开跑一个会话；续聊目标仍在运行时改开全新 20 位 ID 会话并发直跑。
 */
import * as chatHelpers from './ChatHelpers.js';

/**
 * 单次对话提交参数。
 * @typedef {Object} ChatSubmitInput
 * @property {import('../../Bus.ts').Bus} bus 总线门面。
 * @property {string} text 本条消息正文（派发时为合并后正文）。
 * @property {string | undefined} sessionId 可选：希望续聊的会话 ID。
 * @property {string | undefined} [forkFromSessionId] 可选：分叉来源 20 位会话 ID。
 * @property {string | undefined} botId 可选：机器人 ID 或名称。
 * @property {string | undefined} model 可选：覆盖模型标识。
 */

/**
 * 解析续聊目标：目标会话仍在运行时放弃续聊该 ID，并沿用其机器人 ID 另开新会话。
 * 建议英文：resolveResumeTarget
 * @param {ChatSubmitInput} input 提交参数。
 * @returns {{ readonly sessionId: string | undefined, readonly botId: string | undefined }} 实际续聊 ID 与机器人。
 */
function 解析续聊目标(input) {
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.length > 0) {
    return { sessionId: undefined, botId: input.botId };
  }
  if (input.sessionId === undefined) return { sessionId: undefined, botId: input.botId };

  const liveSession = input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'sessions',
    fn: 'get',
    args: [input.sessionId],
    reason: '检查续聊目标是否仍在运行，运行中则另开新会话',
  });
  if (liveSession === undefined || liveSession.row.state !== 'running') {
    return { sessionId: input.sessionId, botId: input.botId };
  }
  let botId = input.botId;
  const liveBotId = liveSession.读取扩展数据('botId');
  if (botId === undefined && typeof liveBotId === 'string') {
    botId = liveBotId;
  }
  // 严禁往运行中会话硬塞新消息：丢弃旧 ID，交给 sessions.create 生成全新 20 位 ID。
  return { sessionId: undefined, botId };
}

/**
 * 开跑合并会话：准备会话、写入合并文本并启动主循环（不等待收工）。
 * 建议英文：startMergedTurn
 * @param {ChatSubmitInput} input 提交参数（text 已为合并后文本）。
 * @returns {Promise<import('../../Types.ts').MergedTurn>} 会话句柄与收工承诺。
 */
async function 开跑合并会话(input) {
  const target = 解析续聊目标(input);
  const prepared = await chatHelpers.准备对话会话({
    bus: input.bus,
    sessionId: target.sessionId,
    forkFromSessionId: input.forkFromSessionId,
    botId: target.botId,
    model: input.model,
  });
  prepared.session.send(input.text);
  const runResult = prepared.session.run();
  return { session: prepared.session, runResult };
}

/**
 * 提交连发对话：按「渠道 + 机器人 + 续聊会话」分组交给 bots 合并器，返回本条所在批次结果。
 * 建议英文：submitMergedChat
 * @param {ChatSubmitInput} input 提交参数。
 * @returns {Promise<import('../../Types.ts').MergeOutcome>} 批次派发结果（含本条序号与批次条数）。
 */
export function 提交连发对话(input) {
  let botKey = 'default';
  if (input.botId !== undefined) {
    botKey = input.botId;
  }
  let sessionKey = 'new';
  if (input.sessionId !== undefined) {
    sessionKey = input.sessionId;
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
    args: [{ key: `http:${botKey}:${sessionKey}${forkKey}`, text: input.text, dispatch }],
    reason: '1 秒窗口内同机器人连发碎片合并为一句，只开跑一个会话',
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
