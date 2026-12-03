// @ts-check
/**
 * 积木 AI 统一渠道收件核心模块（归属 bots 插件目录）：
 * 统一收口正文校验、pickBot 与模型解析、1 秒连发合并、20 位并发会话创建、appendMessage 入队与主循环启动，
 * 供 ch_web_api / ch_feishu / cli 等所有入站渠道通过 bots.receiveMessage 复用。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 20 位数字会话编号校验正则。 */
const SESSION_ID20_RE = /^\d{20}$/u;

/** 外部渠道 metadata 严禁覆盖的系统保留元数据键名集合。 */
const RESERVED_META_KEYS = new Set([
  'scopeKey',
  'botId',
  'botName',
  'workspace',
  'channel',
  'sender',
  'forkFromSessionId',
  'originBotId',
  'currentBotId',
  'handledBotIds',
  'maxSteps',
]);

/**
 * 读取非空字符串字段（缺省或全空白返回兜底值）。
 * 建议英文：readTrimmedOrFallback
 * @param {{ readonly value: unknown, readonly fallback: string }} input 原始值与默认兜底串。
 * @returns {string} 裁剪后的字符串或兜底值。
 */
function 读取非空文本(input) {
  if (typeof input.value === 'string' && input.value.trim().length > 0) return input.value.trim();

  return input.fallback;
}

/**
 * 校验并提取可选的 20 位分叉来源会话编号。
 * 建议英文：parseForkSessionId
 * @param {string | undefined} rawForkId 原始分叉来源编号。
 * @returns {string} 合法 20 位编号或空串。
 */
function 解析分叉来源编号(rawForkId) {
  if (rawForkId === undefined || rawForkId.trim().length === 0) return '';

  const trimmed = rawForkId.trim();
  if (!SESSION_ID20_RE.test(trimmed)) throw new Error('无效的 forkFromSessionId，必须为 20 位数字');

  return trimmed;
}

/**
 * 解析目标机器人配置与生效模型标识（优先级：显式 model > 机器人 model > 全局 default_model）。
 * 建议英文：resolveBotAndModel
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId?: string,
 *   readonly model?: string,
 * }} input 总线门面、可选机器人标识与覆盖模型。
 * @returns {{
 *   readonly botId: string, readonly botName: string, readonly workspace: string, readonly model: string,
 * }} 解析后的机器人与模型摘要。
 */
function 解析机器人与模型(input) {
  const bus = input.bus;
  const selectedBot = bus.callFn({
    from: 'bots', plugin: 'resources', fn: 'pickBot', args: [input.botId],
    reason: '统一收件：定位目标机器人配置与默认模型',
  });

  let botId = 'default';
  let botName = '默认助手';
  let workspace = 'default';
  let activeModel = '';
  if (selectedBot !== undefined) {
    botId = selectedBot.id;
    botName = selectedBot.name;
    workspace = selectedBot.workspace;
    activeModel = selectedBot.model;
  }
  activeModel = 读取非空文本({ value: input.model, fallback: activeModel });
  if (activeModel.length === 0) {
    const config = bus.readVal({
      from: 'bots', plugin: 'resources', key: 'config',
      reason: '统一收件：读取全局 default_model 兜底模型配置',
    });
    activeModel = recordUtils.readStringField({ record: config.raw, keys: ['default_model', 'defaultModel'] });
  }
  if (activeModel.length === 0) throw new Error('未指定模型且机器人配置缺少 model 字段');

  return { botId, botName, workspace, model: activeModel };
}

/**
 * 构造写入新会话 meta 的安全扩展元数据字典（过滤原型污染键并锁定核心标识字段）。
 * 建议英文：buildSessionMeta
 * @param {{
 *   readonly bot: { readonly botId: string, readonly botName: string, readonly workspace: string },
 *   readonly channel: string,
 *   readonly sender: string,
 *   readonly scopeKey: string,
 *   readonly forkFromSessionId: string,
 *   readonly metadata?: Record<string, unknown>,
 * }} input 机器人摘要、渠道上下文与附加元数据。
 * @returns {Record<string, unknown>} 规整后的会话扩展元数据对象。
 */
function 构造会话元数据(input) {
  /** @type {Record<string, unknown>} */
  const meta = {};
  if (recordUtils.isPlainObject(input.metadata)) {
    for (const [key, value] of Object.entries(input.metadata)) {
      if (recordUtils.RESERVED_PROTO_KEYS.has(key) || RESERVED_META_KEYS.has(key)) continue;
      meta[key] = value;
    }
  }
  meta.botId = input.bot.botId;
  meta.botName = input.bot.botName;
  meta.workspace = input.bot.workspace;
  meta.channel = input.channel;
  meta.sender = input.sender;
  meta.originBotId = input.bot.botId;
  meta.currentBotId = input.bot.botId;
  meta.handledBotIds = [input.bot.botId];
  if (input.scopeKey.length > 0) meta.scopeKey = input.scopeKey;
  if (input.forkFromSessionId.length > 0) meta.forkFromSessionId = input.forkFromSessionId;
  return meta;
}

/**
 * 生成 1 秒合并分组键（含 channel/botId/scopeKey/sender/model/sessionKind/fork，自定义键强制加前缀命名空间）。
 * 建议英文：resolveMergeKey
 * @param {{
 *   readonly channel: string,
 *   readonly botId: string,
 *   readonly scopeKey: string,
 *   readonly sender: string,
 *   readonly model: string,
 *   readonly sessionKind: string,
 *   readonly forkFromSessionId: string,
 *   readonly mergeKey?: string,
 * }} input 渠道、机器人、隔离域、发言人、模型、会话类型、分叉编号与可选自定义键。
 * @returns {string} 合并分组键。
 */
function 计算合并分组键(input) {
  const customKey = 读取非空文本({ value: input.mergeKey, fallback: '' });
  if (customKey.length > 0) {
    const namespaced = `${input.channel}:${input.botId}:${input.scopeKey}:${customKey}`;
    return JSON.stringify([
      'custom',
      namespaced,
      input.sender,
      input.model,
      input.sessionKind,
      input.forkFromSessionId,
    ]);
  }

  return JSON.stringify([
    'default',
    input.channel,
    input.botId,
    input.scopeKey,
    input.sender,
    input.model,
    input.sessionKind,
    input.forkFromSessionId,
  ]);
}

/**
 * 统一渠道收件核心流程：校验正文、定位机器人与模型、1 秒窗口合并并创建 20 位并发会话压入 appendMessage 开跑。
 * 建议英文：receiveChannelMessage
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly merger: import('./MessageMerge.js').连发合并器,
 *   readonly input: import('../../Types.ts').ReceiveMessageInput,
 * }} params 总线门面、合并器实例与标准收件参数。
 * @returns {Promise<import('../../Types.ts').MergeOutcome>} 本条消息所在批次的合并与会话句柄结果。
 */
export function 接收渠道消息(params) {
  const input = params.input;
  if (typeof input !== 'object' || input === null || typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new Error('消息正文不能为空');
  }

  const channel = 读取非空文本({ value: input.channel, fallback: 'web' });
  const sender = 读取非空文本({ value: input.sender, fallback: 'user' });
  const scopeKey = 读取非空文本({ value: input.scopeKey, fallback: '' });
  const sessionKind = 读取非空文本({ value: input.sessionKind, fallback: 'front' });
  const forkFromSessionId = 解析分叉来源编号(input.forkFromSessionId);
  const bot = 解析机器人与模型({ bus: params.bus, botId: input.botId, model: input.model });
  const meta = 构造会话元数据({ bot, channel, sender, scopeKey, forkFromSessionId, metadata: input.metadata });
  const mergeKey = 计算合并分组键({
    channel,
    botId: bot.botId,
    scopeKey,
    sender,
    model: bot.model,
    sessionKind,
    forkFromSessionId,
    mergeKey: input.mergeKey,
  });

  /**
   * 窗口到期派发：创建 20 位并发会话并通过 appendMessage 入队后启动主循环。
   * @param {string} mergedText 合并后的消息正文。
   * @returns {Promise<import('../../Types.ts').MergedTurn>} 会话实例与运行收工承诺。
   */
  const dispatch = async (mergedText) => {
    const session = params.bus.callFn({
      from: 'bots', plugin: 'sessions', fn: 'create',
      args: [
        {
          kind: sessionKind,
          model: bot.model,
          originBotId: bot.botId,
          currentBotId: bot.botId,
          handledBotIds: [bot.botId],
          meta,
        },
      ],
      reason: '统一渠道收件：窗口收口后新建 20 位并发会话并开跑',
    });
    session.appendMessage({ content: mergedText });
    const runResult = session.run();
    return { session, runResult };
  };

  return params.merger.add({ key: mergeKey, text: input.text, dispatch });
}
