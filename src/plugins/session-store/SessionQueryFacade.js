// @ts-check
/**
 * 积木 AI 会话持久化查询与外置中继落盘门面辅助模块（归属 session-store 插件目录）：
 * 1. 核心职责：实现 listRecentSessions / getSessionDetail / getSessionMessages / listBotMessages /
 *    recordExternalMessage 五大持久化读写业务；
 * 2. 拆出原因：保持 session-store/Index.js 严格低于 600 行红线，专注生命周期、表注册与串行写锁管理；
 * 3. 核心导出：listRecentSessionsFromStore / getSessionDetailFromStore / getSessionMessagesFromStore /
 *    listBotMessagesFromStore / recordExternalMessageInStore。
 */
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as messageQueryHelper from './MessageQueryHelper.js';
import * as sessionSchema from './Schema.js';
import * as writeHelper from './WriteHelper.js';

/** 默认查询最近会话条数上限。 */
const DEFAULT_RECENT_LIMIT = 100;

/** 默认查询机器人连续聊天流消息条数上限。 */
const DEFAULT_BOT_MESSAGES_LIMIT = 200;

/**
 * 列出最近会话：按 20 位时间有序编号倒序列出最近会话摘要（默认最多 100 条）。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly waitFlush: () => Promise<void>,
 *   readonly query?: import('../../types/Types.ts').SessionListQuery,
 * }} input Drizzle 实例、快照等待回调与筛选条件。
 * @returns {Promise<import('../../types/Types.ts').StoredSessionSummary[]>} 持久化会话摘要列表。
 */
export async function listRecentSessionsFromStore(input) {
  await input.waitFlush();
  const query = input.query ?? {};

  let maxRows = DEFAULT_RECENT_LIMIT;
  if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0) {
    maxRows = Math.min(query.limit, 500);
  }
  const includeArchived = query.includeArchived === true;

  const baseQuery = input.db.select().from(sessionSchema.sessionsTable);
  /** @type {Array<typeof sessionSchema.sessionsTable.$inferSelect>} */
  let rows = [];
  if (query.botId !== undefined && query.botId.trim().length > 0) {
    const cleanBotId = query.botId.trim();
    rows = baseQuery
      .where(drizzle.eq(sessionSchema.sessionsTable.botId, cleanBotId))
      .orderBy(drizzle.desc(sessionSchema.sessionsTable.id))
      .all();
  }
  if (query.botId === undefined || query.botId.trim().length === 0) {
    rows = baseQuery.orderBy(drizzle.desc(sessionSchema.sessionsTable.id)).all();
  }

  /** @type {import('../../types/Types.ts').StoredSessionSummary[]} */
  const result = [];
  for (const row of rows) {
    const summary = sessionSchema.buildSessionSummary(row);
    if (!includeArchived && summary.archived === true) {
      continue;
    }
    result.push(summary);
    if (result.length >= maxRows) {
      break;
    }
  }
  return result;
}

/**
 * 读取会话消息：按时间与序号正序读取指定会话的持久化消息列表。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly waitFlush: () => Promise<void>,
 *   readonly query: import('../../types/Types.ts').SessionMessagesQuery,
 * }} input Drizzle 实例、快照等待回调与查询对象。
 * @returns {Promise<import('../../types/Types.ts').SessionMessage[]>} 结构化会话消息列表。
 */
export async function getSessionMessagesFromStore(input) {
  await input.waitFlush();

  const cleanId = input.query.sessionId.trim();
  if (cleanId.length === 0) return [];

  let maxRows = 500;
  if (input.query.limit !== undefined && Number.isInteger(input.query.limit) && input.query.limit > 0) {
    maxRows = input.query.limit;
  }

  const descRows = input.db
    .select()
    .from(sessionSchema.messagesTable)
    .where(drizzle.eq(sessionSchema.messagesTable.sessionId, cleanId))
    .orderBy(
      drizzle.desc(sessionSchema.messagesTable.seq),
      drizzle.desc(sessionSchema.messagesTable.id),
    )
    .limit(maxRows)
    .all();
  descRows.reverse();

  /** @type {import('../../types/Types.ts').SessionMessage[]} */
  const messages = [];
  for (const msgRow of descRows) {
    messages.push(sessionSchema.buildSessionMessage(msgRow));
  }
  return messages;
}

/**
 * 读取会话详情：按会话 ID 查询持久化详情与全部历史消息轨迹。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly waitFlush: () => Promise<void>,
 *   readonly query: import('../../types/Types.ts').SessionDetailQuery,
 * }} input Drizzle 实例、快照等待回调与查询对象。
 * @returns {Promise<import('../../types/Types.ts').StoredSessionDetail | undefined>} 会话完整详情或 undefined。
 */
export async function getSessionDetailFromStore(input) {
  await input.waitFlush();

  const cleanId = input.query.sessionId.trim();
  if (cleanId.length === 0) return undefined;

  const foundRow = input.db
    .select()
    .from(sessionSchema.sessionsTable)
    .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId))
    .get();
  if (foundRow === undefined) return undefined;

  const summary = sessionSchema.buildSessionSummary(foundRow);
  const transcript = await getSessionMessagesFromStore({
    db: input.db,
    waitFlush: input.waitFlush,
    query: { sessionId: cleanId },
  });
  return { ...summary, transcript };
}

/**
 * 查询机器人聊天流：按复合索引分页读取 bot_messages 并支持 before 游标，按时间升序返回。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly waitFlush: () => Promise<void>,
 *   readonly query: import('../../types/Types.ts').BotMessagesQuery,
 * }} input 总线门面、快照等待回调与查询条件。
 * @returns {Promise<import('../../types/Types.ts').BotChatMessage[]>} 按时间升序排列的连续聊天记录列表。
 */
export async function listBotMessagesFromStore(input) {
  await input.waitFlush();

  const cleanBotId = input.query.botId.trim();
  if (cleanBotId.length === 0) return [];

  let maxRows = DEFAULT_BOT_MESSAGES_LIMIT;
  if (input.query.limit !== undefined && Number.isInteger(input.query.limit) && input.query.limit > 0) {
    maxRows = Math.min(input.query.limit, 500);
  }

  return messageQueryHelper.分页查询Bot消息({
    bus: input.bus,
    botId: cleanBotId,
    limit: maxRows,
    before: input.query.before,
  });
}

/**
 * 外置中继正式写消息入口：同步落盘 sessions、messages、bot_messages 与按天归档，并合法同步内存态。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly chatArchive: import('./ChatArchive.js').BotChatArchive,
 *   readonly data: import('../../types/Types.ts').RecordExternalMessageInput,
 *   readonly enqueueSessionWrite: (task: { readonly sessionId: string, readonly taskFn: () => void }) => Promise<void>,
 *   readonly allocateNextSeq: (args: { readonly sessionId: string }) => number,
 * }} params 总线、数据库、归档器、消息载荷与队列回调。
 * @returns {Promise<import('../../types/Types.ts').RecordExternalMessageResult>} 实际落库的会话编号与消息编号。
 */
export async function recordExternalMessageInStore(params) {
  const input = params.data;
  const nowMs = Date.now();
  let sessionId = '';
  if (typeof input.sessionId === 'string' && input.sessionId.trim().length > 0) {
    sessionId = input.sessionId.trim();
  }
  if (sessionId.length === 0) {
    sessionId = recordUtils.generateId20(new Date(nowMs));
  }

  const pickedBot = params.bus.CallFn({
    from: 'session-store',
    plugin: 'resources',
    fn: 'pickBot',
    args: [input.botId],
    reason: '外置消息落盘时解析关联机器人基础配置',
  });
  let botId = input.botId.trim();
  if (botId.length === 0) botId = 'default';
  let botName = botId;
  let workspaceId = 'default';
  let model = 'relay/external';
  if (pickedBot !== undefined) {
    botId = pickedBot.id;
    botName = pickedBot.name;
    workspaceId = pickedBot.workspace;
    if (pickedBot.model.length > 0) model = pickedBot.model;
  }
  if (typeof input.workspaceId === 'string' && input.workspaceId.trim().length > 0) {
    workspaceId = input.workspaceId.trim();
  }
  if (typeof input.model === 'string' && input.model.trim().length > 0) {
    model = input.model.trim();
  }

  let channel = 'web';
  if (typeof input.channel === 'string' && input.channel.trim().length > 0) {
    const cleanChan = input.channel.trim();
    if (cleanChan !== 'api') channel = cleanChan;
  }
  /** @type {import('../../types/Types.ts').SessionState} */
  let targetState = 'running';
  if (input.role === 'assistant') targetState = 'done';
  if (input.state !== undefined) targetState = input.state;

  let writtenMessageId = '';
  await params.enqueueSessionWrite({
    sessionId,
    taskFn: () => {
      const nextSeq = params.allocateNextSeq({ sessionId });
      writtenMessageId = writeHelper.writeExternalMessage({
        db: params.db,
        chatArchive: params.chatArchive,
        sessionId,
        botId,
        botName,
        workspaceId,
        channel,
        model,
        role: input.role,
        text: input.text,
        targetState,
        seq: nextSeq,
        nowMs,
      });
    },
  });

  const memSession = params.bus.CallFn({
    from: 'session-store',
    plugin: 'sessions',
    fn: 'peek',
    args: [sessionId],
    reason: '外置消息落盘后检查内存缓存并合法同步最新消息与状态',
  });
  if (memSession !== undefined) {
    memSession.applyExternalMessage({
      role: input.role,
      text: input.text,
      timestamp: nowMs,
      state: targetState,
    });
  }
  return { sessionId, messageId: writtenMessageId };
}
