// @ts-check
/**
 * 积木 AI 外置中继动态分流路由解析辅助模块（归属 bots 插件目录）：
 * 1. 核心职责：读取 config.yaml 中的 relay 配置块，按优先级解析飞书/Web 入站消息的目标外置工作节点；
 * 2. 匹配顺序：sender_p2p_direct（好友私聊专属）→ group_direct（指定群直通）→ owner_group_direct →
 *    owner_p2p_direct → helpers 前缀指令 → exclusive_bots → 机器人默认 relayWorker；
 * 3. 核心导出：解析外置中继路由（由 ChannelInbox.js 在窗口收口派发前调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/**
 * 从配置快照安全提取 config.raw.relay 原始映射表。
 * @param {import('../../types/Types.ts').ConfigSnapshot} config 全局配置快照。
 * @returns {Record<string, unknown> | undefined} 原始 relay 配置对象或 undefined。
 */
function 读取中继配置块(config) {
  if (!recordUtils.isPlainObject(config.raw)) return undefined;
  const rawRelay = config.raw.relay;
  if (!recordUtils.isPlainObject(rawRelay)) return undefined;

  return rawRelay;
}

/**
 * 判断入站对象列表中的首条命中规则并返回目标 helper 名称。
 * @param {{
 *   readonly list: unknown,
 *   readonly match: (rec: Record<string, unknown>) => boolean,
 * }} input 原始规则数组与谓词函数。
 * @returns {string} 命中的 helper/worker 名称，未命中返回空串。
 */
function 匹配规则列表(input) {
  if (!Array.isArray(input.list)) return '';

  for (const item of input.list) {
    if (!recordUtils.isPlainObject(item)) continue;
    if (!input.match(item)) continue;

    const helper = recordUtils.readStringField({ record: item, keys: ['helper', 'worker', 'workerId'] });
    if (helper.length > 0) return helper;
  }
  return '';
}

/**
 * 检查消息正文是否命中 relay.helpers[] 中声明的前缀指令，命中则剥离前缀并返回目标 helper。
 * @param {{ readonly helpers: unknown, readonly text: string }} input 助手前缀规则与原始正文。
 * @returns {{ readonly workerId: string, readonly text: string } | undefined} 命中结果或 undefined。
 */
function 匹配助手前缀(input) {
  if (!Array.isArray(input.helpers)) return undefined;

  const trimmed = input.text.trimStart();                                      // 去除前导空白后的正文
  for (const item of input.helpers) {
    if (!recordUtils.isPlainObject(item)) continue;

    const helperName = recordUtils.readStringField({ record: item, keys: ['name', 'helper', 'worker'] });
    if (helperName.length === 0 || !Array.isArray(item.prefixes)) continue;

    for (const rawPrefix of item.prefixes) {
      if (typeof rawPrefix !== 'string' || rawPrefix.length === 0) continue;
      if (!trimmed.startsWith(rawPrefix)) continue;

      const stripped = trimmed.slice(rawPrefix.length).trim();                 // 剥离触发前缀后的实际正文
      if (stripped.length > 0) return { workerId: helperName, text: stripped };
      return { workerId: helperName, text: input.text };
    }
  }
  return undefined;
}

/**
 * 结合 config.yaml 的 relay 规则、发信人 open_id、群聊 chat_id 与老板身份，解析最终外置工作节点与正文。
 * 调用方：由 src/plugins/bots/ChannelInbox.js 的 接收渠道消息 在派发前调用。
 * 建议英文：resolveRelayRoute
 * @param {{
 *   readonly config: import('../../types/Types.ts').ConfigSnapshot,
 *   readonly botId: string,
 *   readonly defaultWorker: string,
 *   readonly channel: string,
 *   readonly sender: string,
 *   readonly metadata?: Record<string, unknown>,
 *   readonly text: string,
 * }} input 路由解析上下文。
 * @returns {{ readonly workerId: string, readonly text: string }} 解析后的目标工作节点与正文。
 */
export function 解析外置中继路由(input) {
  const fallback = { workerId: input.defaultWorker, text: input.text };        // 默认回退路由结果
  const rawRelay = 读取中继配置块(input.config);                               // 原始 config.yaml relay 配置块
  if (rawRelay === undefined) return fallback;

  const meta = recordUtils.toPlainObject(input.metadata);                      // 规范化入站渠道元数据
  const chatId = recordUtils.readStringField({ record: meta, keys: ['chatId', 'chat_id'] });
  const chatType = recordUtils.readStringField({ record: meta, keys: ['chatType', 'chat_type'] });
  let senderOpenId = recordUtils.readStringField({ record: meta, keys: ['senderOpenId', 'sender_open_id'] });
  if (senderOpenId.length === 0 && input.sender.startsWith('ou_')) {
    senderOpenId = input.sender;
  }
  const isOwner = meta.isOwner === true;                                       // 是否由 ch_feishu 鉴权为老板本人
  const isP2p = chatType === 'p2p' || (chatType.length === 0 && senderOpenId.length > 0);

  //==========================================================
  //  1. 最高优：好友私聊专属分流（sender_p2p_direct）与指定群直通（group_direct）
  //==========================================================
  if (isP2p && senderOpenId.length > 0) {
    const p2pWorker = 匹配规则列表({
      list: rawRelay.sender_p2p_direct,
      match: (r) =>
        recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId
        && recordUtils.readStringField({ record: r, keys: ['open_id', 'openId'] }) === senderOpenId,
    });
    if (p2pWorker.length > 0) return { workerId: p2pWorker, text: input.text };
  }

  if (chatId.length > 0) {
    const groupWorker = 匹配规则列表({
      list: rawRelay.group_direct,
      match: (r) =>
        recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId
        && recordUtils.readStringField({ record: r, keys: ['chat_id', 'chatId'] }) === chatId,
    });
    if (groupWorker.length > 0) return { workerId: groupWorker, text: input.text };
  }

  //==========================================================
  //  2. 老板专属群/私聊直通（owner_group_direct / owner_p2p_direct）
  //==========================================================
  if (isOwner && chatId.length > 0) {
    const ownerGroupWorker = 匹配规则列表({
      list: rawRelay.owner_group_direct,
      match: (r) =>
        recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId
        && recordUtils.readStringField({ record: r, keys: ['chat_id', 'chatId'] }) === chatId,
    });
    if (ownerGroupWorker.length > 0) return { workerId: ownerGroupWorker, text: input.text };
  }

  if (isOwner && isP2p) {
    const ownerP2pWorker = 匹配规则列表({
      list: rawRelay.owner_p2p_direct,
      match: (r) => recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId,
    });
    if (ownerP2pWorker.length > 0) return { workerId: ownerP2pWorker, text: input.text };
  }

  //==========================================================
  //  3. 文本前缀助手指令（helpers）与独占机器人兜底（exclusive_bots）
  //==========================================================
  if (isOwner || input.channel === 'web') {
    const prefixHit = 匹配助手前缀({ helpers: rawRelay.helpers, text: input.text });
    if (prefixHit !== undefined) return prefixHit;
  }

  const exclusiveWorker = 匹配规则列表({
    list: rawRelay.exclusive_bots,
    match: (r) => recordUtils.readStringField({ record: r, keys: ['bot', 'bot_id'] }) === input.botId,
  });
  if (exclusiveWorker.length > 0) return { workerId: exclusiveWorker, text: input.text };

  return fallback;
}
