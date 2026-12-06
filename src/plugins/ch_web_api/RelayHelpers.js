// @ts-check
/**
 * 积木 AI 外置中继持久化与多渠道分发辅助工具（归属 ch_web_api 插件目录）：
 * 1. 核心职责：承接 relay_messages 读写 SQL、参数提取、行对象规整、委派 sessionStore.recordExternalMessage 写会话与飞书回复发送；
 * 2. 表边界守卫：严禁直接操作 sessions / messages / bot_messages 表或篡改内存会话，且 relay_messages 建表 DDL 统一由前置插件 bots 单点维护；
 * 3. 核心导出：SQL_INS_RELAY / execSQL / 规整渠道列表 / 规整飞书元信息 /
 *    解析中继行 / 写入Web会话消息 / 发送飞书回复（均由 RelayRoutes.js 调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as routeUtils from './RouteUtils.js';

/** 向 relay_messages 插入一条新中继收件记录的参数化 SQL。 */
export const SQL_INS_RELAY =
  'INSERT INTO relay_messages (worker_id, bot_id, source_channel, session_id, text, feishu_meta_json,'
  + ' default_channels_json, state, reply_text, created_at, replied_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/**
 * 经强类型 Bus 调用 store.runSql 执行参数化写 SQL。
 * 调用方：由 src/plugins/ch_web_api/RelayRoutes.js 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sql: string,
 *   readonly params: readonly unknown[],
 *   readonly reason: string,
 * }} input 总线门面、SQL 文本、绑定参数数组与业务理由。
 * @returns {import('../../types/Types.ts').StoreSqlRunResult} 受影响行数与最近插入主键。
 */
export function execSQL(input) {
  return input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'store',
    fn: 'runSql',
    args: [{ sql: input.sql, params: input.params }],
    reason: input.reason,
  });
}

/**
 * 规整回复目标渠道列表：统一转小写、去除首尾空白、过滤空项并去重保序。
 * 调用方：由本文件 解析中继行 与 src/plugins/ch_web_api/RelayRoutes.js 调用。
 * 建议英文：normalizeChannels
 * @param {unknown} raw 原始渠道列表值。
 * @returns {string[]} 规整后的目标渠道名数组。
 */
export function 规整渠道列表(raw) {
  if (!Array.isArray(raw)) return [];

  // 仅保留字符串元素并规整为小写非空标识。
  const cleanedList = raw
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  return [...new Set(cleanedList)];
}

/**
 * 规整飞书来路元数据（兼容对象与 JSON 字符串），提取 appId / chatId / messageId。
 * 调用方：由本文件 解析中继行、发送飞书回复 与 src/plugins/ch_web_api/RelayRoutes.js 调用。
 * 建议英文：normalizeFeishuMeta
 * @param {unknown} raw 原始飞书元信息对象或 JSON 字符串。
 * @returns {{ readonly appId: string, readonly chatId: string, readonly messageId: string } | null} 规整后的对象或 null。
 */
export function 规整飞书元信息(raw) {
  /** 待进一步提取字段的中间对象视图 @type {unknown} */
  let parsedObj = raw;

  // 若传入为非空 JSON 字符串，先安全反序列化，解析失败直接视作无飞书元数据。
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      parsedObj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!recordUtils.isPlainObject(parsedObj)) return null;

  const appId = recordUtils.readTextWithFallback({ record: parsedObj, keys: ['appId', 'app_id'] });
  const chatId = recordUtils.readTextWithFallback({ record: parsedObj, keys: ['chatId', 'chat_id'] });
  const messageId = recordUtils.readTextWithFallback({ record: parsedObj, keys: ['messageId', 'message_id'] });
  if (appId.length === 0 && chatId.length === 0 && messageId.length === 0) return null;

  return { appId, chatId, messageId };
}

/**
 * 将 SQLite relay_messages 原始数据库行转换为对外 JSON 响应对象。
 * 调用方：由 src/plugins/ch_web_api/RelayRoutes.js（GET /api/relay/inbox 与 POST /api/relay/reply）调用。
 * 建议英文：parseRelayRow
 * @param {Record<string, unknown>} row 数据库查询返回的单行记录。
 * @returns {Record<string, unknown>} 规整后的中继消息对外结构体。
 */
export function 解析中继行(row) {

  //==========================================================
  //  1. 解析默认回复目标渠道数组（损坏或空值回退 ['web']）
  //==========================================================
  let defaultChannels = ['web'];                                               // 默认回复目标渠道数组
  const rawDefaultJson = recordUtils.readTextWithFallback({ record: row, keys: ['default_channels_json'] });
  if (rawDefaultJson.length > 0) {
    try {
      const parsedChannels = 规整渠道列表(JSON.parse(rawDefaultJson));
      if (parsedChannels.length > 0) {
        defaultChannels = parsedChannels;
      }
    } catch {
      defaultChannels = ['web'];
    }
  }

  //==========================================================
  //  2. 解析回复完成时间戳并组装标准响应字段
  //==========================================================
  /** 回复完成毫秒时间戳（0 或未回复时对外返回 null） @type {number | null} */
  let repliedAt = null;
  const rawRepliedAt = Number(row.replied_at);                                 // 数据库原始回复时间戳数值
  if (Number.isFinite(rawRepliedAt) && rawRepliedAt > 0) {
    repliedAt = rawRepliedAt;
  }

  return {
    id: Number(row.id),
    workerId: recordUtils.readTextWithFallback({ record: row, keys: ['worker_id'] }),
    botId: recordUtils.readTextWithFallback({ record: row, keys: ['bot_id'] }),
    sourceChannel: recordUtils.readTextWithFallback({ record: row, keys: ['source_channel'] }),
    sessionId: recordUtils.readTextWithFallback({ record: row, keys: ['session_id'] }),
    text: String(row.text),
    feishuMeta: 规整飞书元信息(row.feishu_meta_json),
    defaultChannels,
    state: recordUtils.readTextWithFallback({ record: row, keys: ['state'] }),
    replyText: String(row.reply_text),
    createdAt: Number(row.created_at),
    repliedAt,
  };
}

/**
 * 经 sessionStore.recordExternalMessage 正式写入外置中继消息（三表同步落盘、按天归档与合法内存态同步）。
 * 调用方：由 src/plugins/ch_web_api/RelayRoutes.js（POST /api/relay/inbox 与 POST /api/relay/reply）调用。
 * 建议英文：appendWebSessionMessage
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionId: string,
 *   readonly botId: string,
 *   readonly sourceChannel: string,
 *   readonly role: 'user' | 'assistant',
 *   readonly text: string,
 * }} input 总线门面、会话编号、机器人标识、来源渠道、消息角色与正文。
 * @returns {Promise<import('../../types/Types.ts').RecordExternalMessageResult>} 实际落库的会话编号与消息编号。
 */
export function 写入Web会话消息(input) {
  return input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'sessionStore',
    fn: 'recordExternalMessage',
    args: [
      {
        sessionId: input.sessionId,
        botId: input.botId,
        channel: input.sourceChannel,
        role: input.role,
        text: input.text,
      },
    ],
    reason: '经 session-store 正式落盘外置中继消息并同步聊天流与归档',
  });
}

/**
 * 向飞书渠道发送文本回复（优先使用本次请求传入的 feishuTarget，缺省自动回退入站保存的 feishuMeta）。
 * 调用方：由 src/plugins/ch_web_api/RelayRoutes.js（POST /api/relay/reply）在投递 feishu 渠道时调用。
 * 建议英文：sendFeishuReply
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly text: string,
 *   readonly storedMeta: unknown,
 *   readonly feishuTarget: Record<string, unknown>,
 * }} input 总线门面、回复正文、入站保存的飞书元数据与请求覆盖目标参数。
 * @returns {Promise<Record<string, unknown>>} 飞书渠道分发结果对象（含 ok、分片数或失败原因）。
 */
export async function 发送飞书回复(input) {

  //==========================================================
  //  1. 合并目标飞书发送参数（feishuTarget 覆盖入站 feishuMeta）
  //==========================================================
  const storedMeta = 规整飞书元信息(input.storedMeta);                          // 入站时留存的飞书来路元信息
  let appId = recordUtils.readTextWithFallback({ record: input.feishuTarget, keys: ['appId', 'app_id'] });
  let chatId = recordUtils.readTextWithFallback({ record: input.feishuTarget, keys: ['chatId', 'chat_id'] });
  let replyToMessageId = recordUtils.readTextWithFallback({
    record: input.feishuTarget,
    keys: ['replyToMessageId', 'messageId', 'message_id'],
  });

  // 未显式指定目标字段时，逐项回退到入站消息自带的飞书会话元信息。
  if (storedMeta !== null) {
    if (appId.length === 0) {
      appId = storedMeta.appId;
    }
    if (chatId.length === 0) {
      chatId = storedMeta.chatId;
    }
    if (replyToMessageId.length === 0) {
      replyToMessageId = storedMeta.messageId;
    }
  }
  if (chatId.length === 0) {
    return { channel: 'feishu', ok: false, error: '缺少飞书目标 chatId' };
  }

  //==========================================================
  //  2. 检查飞书渠道插件在线状态（复用 RouteUtils.isPluginOnline）
  //==========================================================
  const isFeishuOnline = routeUtils.isPluginOnline({
    bus: input.bus,
    pluginName: 'ch_feishu',
    reason: '发送飞书回复前检查 ch_feishu 插件是否在线',
  });
  if (!isFeishuOnline) {
    return { channel: 'feishu', ok: false, error: '飞书渠道未挂载或未启用' };
  }

  //==========================================================
  //  3. 经总线调用 feishu.sendText 分片发送回复并收口异常
  //==========================================================
  try {
    /**
     * 传给 feishu.sendText 的标准出站文本发送载荷。
     * @type {{ chatId: string, text: string, appId?: string, replyToMessageId?: string }}
     */
    const sendArgs = { chatId, text: input.text };
    if (appId.length > 0) {
      sendArgs.appId = appId;
    }
    if (replyToMessageId.length > 0) {
      sendArgs.replyToMessageId = replyToMessageId;
    }

    const sendResult = await input.bus.CallFn({
      from: 'ch_web_api',
      plugin: 'feishu',
      fn: 'sendText',
      args: [sendArgs],
      reason: '外置中继回复向飞书聊天发送文本消息',
    });
    return {
      channel: 'feishu',
      ok: true,
      chunks: sendResult.chunks.length,
      messageIds: sendResult.messageIds,
    };
  } catch (sendError) {
    return {
      channel: 'feishu',
      ok: false,
      error: recordUtils.getErrorMessage(sendError),
    };
  }
}
