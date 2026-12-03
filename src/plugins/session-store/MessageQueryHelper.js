// @ts-check
/**
 * 积木 AI 会话存储在线迁移与机器人聊天消息高效查询辅助模块（归属 session-store 插件目录）：
 * 1. 启动时检测老版本 SQLite sessions 表并幂等补齐多 Bot 三列与复合分页索引；
 * 2. 将历史 messages 行一次性增量同步至 bot_messages，配合 (bot_id, created_at DESC, id DESC) 实现无扫描分页。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionSchema from './Schema.js';

/** sessions 表多 Bot 归属与工作区列在线增量迁移规则。 */
const SESSION_MULTI_BOT_COLUMNS = [
  { column: 'origin_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'current_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'handled_bot_ids', suffix: "TEXT NOT NULL DEFAULT '[]'" },
  { column: 'workspace_id', suffix: "TEXT NOT NULL DEFAULT ''" },
];

/** 单次增量回填 legacy messages 的最大批大小。 */
const BACKFILL_BATCH_SIZE = 500;

/**
 * 在线幂等校验并补齐旧库 sessions 表多 Bot 三列及 bot_messages 复合索引。
 * 建议英文：ensureLegacySessionColumns
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function 确保旧库多Bot结构(input) {
  const colRows = input.bus.callFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'PRAGMA table_info("sessions");' }],
    reason: '启动自检 sessions 表结构，兼容老库自动补齐多 Bot 三列',
  });
  const existingCols = new Set();
  for (const row of colRows) {
    if (typeof row.name === 'string' && row.name.length > 0) {
      existingCols.add(row.name);
    }
  }
  for (const spec of SESSION_MULTI_BOT_COLUMNS) {
    if (!existingCols.has(spec.column)) {
      input.bus.callFn({
        from: 'session-store',
        plugin: 'store',
        fn: 'runSql',
        args: [{ sql: `ALTER TABLE "sessions" ADD COLUMN ${spec.column} ${spec.suffix};` }],
        reason: `在线兼容迁移：为旧库 sessions 表补齐 ${spec.column} 列`,
      });
    }
  }
  input.bus.callFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'runSql',
    args: [{ sql: sessionSchema.SESSION_INDEXES_SQL[2] }],
    reason: '确保旧库 bot_messages 具备 (bot_id, created_at DESC, id DESC) 复合索引',
  });
  input.bus.callFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'runSql',
    args: [{ sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);' }],
    reason: '确保 sessions 表具备 (workspace_id, id DESC) 查询索引',
  });
}

/**
 * O(1) 读取 messages 表当前最大 rowid（用于判断是否需要增量补同步历史消息）。
 * 建议英文：readMaxMessageRowid
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 * @returns {number} 最大 rowid（空表返回 0）。
 */
export function 读取消息最大行号(input) {
  const rows = input.bus.callFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'SELECT COALESCE(MAX(rowid), 0) AS max_rid FROM messages;' }],
    reason: '快速检查 messages 表是否有未回填至 bot_messages 的外部增量行',
  });
  if (rows.length === 0) return 0;

  const parsed = Number(rows[0].max_rid);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;

  return 0;
}

/**
 * 将 messages 表中 rowid 大于 minRowid 且尚未进入 bot_messages 的历史消息增量回填落盘。
 * 建议英文：backfillUnmigratedMessages
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly minRowid: number,
 * }} input 总线、Drizzle 实例与已同步最大行号下界。
 * @returns {number} 同步完成后的最新 max rowid。
 */
export function 回填未迁移消息(input) {
  const latestMax = 读取消息最大行号({ bus: input.bus });
  if (latestMax <= input.minRowid) return latestMax;

  let cursorRowid = input.minRowid;
  for (;;) {
    const fetchSql = [
      'SELECT m.rowid AS rid, m.id, s.bot_id, m.session_id, m.role, s.channel, m.text,',
      'm.timestamp, m.tool_calls_json, m.tool_call_id, m.is_error',
      'FROM messages m',
      'INNER JOIN sessions s ON m.session_id = s.id',
      'WHERE m.rowid > ?',
      'AND NOT EXISTS (SELECT 1 FROM bot_messages bm WHERE bm.id = m.id)',
      'ORDER BY m.rowid ASC',
      'LIMIT ?',
    ].join(' ');
    const rows = input.bus.callFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: fetchSql, params: [cursorRowid, BACKFILL_BATCH_SIZE] }],
      reason: '一次性增量补同步仅存在于旧 messages 表的历史消息至 bot_messages',
    });
    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      const rid = Number(row.rid);
      if (Number.isFinite(rid) && rid > cursorRowid) {
        cursorRowid = rid;
      }
      const id = recordUtils.readStringField({ record: row, keys: ['id'] });
      if (id.length === 0) {
        continue;
      }
      const parsed = sessionSchema.buildBotChatMessage({
        ...row,
        sender: row.role,
        content: row.text,
        created_at: row.timestamp,
      });
      /** @type {'user' | 'assistant' | 'toolResult'} */
      let msgRole = 'user';
      if (parsed.role === 'assistant' || parsed.role === 'toolResult') {
        msgRole = parsed.role;
      }
      const extJson = sessionSchema.buildMessageExtJson({
        role: msgRole,
        text: parsed.content,
        toolCalls: parsed.toolCalls,
        toolCallId: parsed.toolCallId,
        isError: parsed.isError,
        timestamp: parsed.createdAt,
      });
      input.db
        .insert(sessionSchema.botMessagesTable)
        .values({
          id,
          botId: parsed.botId,
          sessionId: parsed.sessionId,
          sender: parsed.sender,
          role: parsed.role,
          channel: parsed.channel,
          content: parsed.content,
          createdAt: parsed.createdAt,
          extJson,
        })
        .onConflictDoNothing({ target: sessionSchema.botMessagesTable.id })
        .run();
    }
    if (rows.length < BACKFILL_BATCH_SIZE) {
      break;
    }
  }
  return latestMax;
}

/**
 * 解析可选 `before` 游标为精确 keyset 边界 `(createdAt, id)`。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly botId: string, readonly before?: string }} input 查询游标。
 * @returns {{ readonly found: boolean, readonly createdAt: number, readonly id: string } | undefined} 边界或无效标记。
 */
function resolveBeforeCursor(input) {
  if (typeof input.before !== 'string' || input.before.trim().length === 0) return undefined;

  const clean = input.before.trim();
  const compositeMatch = /^(\d{10,16}):(.+)$/u.exec(clean);
  if (compositeMatch !== null) {
    const ts = Number(compositeMatch[1]);
    const msgId = compositeMatch[2];
    if (Number.isFinite(ts) && msgId.length > 0) {
      return { found: true, createdAt: ts, id: msgId };
    }
  }

  const anchorRows = input.bus.callFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{
      sql: 'SELECT created_at, id FROM bot_messages WHERE id = ? AND bot_id = ? LIMIT 1',
      params: [clean, input.botId],
    }],
    reason: '按消息 ID 解析机器人聊天流向前翻页游标边界',
  });
  if (anchorRows.length > 0) {
    const ts = Number(anchorRows[0].created_at);
    const id = recordUtils.readStringField({ record: anchorRows[0], keys: ['id'] });
    if (Number.isFinite(ts) && id.length > 0) {
      return { found: true, createdAt: ts, id };
    }
  }

  if (/^\d{10,15}$/u.test(clean)) {
    return { found: true, createdAt: Number(clean), id: '\uffff' };
  }
  return { found: false, createdAt: 0, id: '' };
}

/**
 * 走复合索引 `(bot_id, created_at DESC, id DESC)` 分页查询机器人聊天流并反转为时间升序。
 * 建议英文：queryBotMessagesPage
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly limit: number,
 *   readonly before?: string,
 * }} input 机器人 ID、分页大小与可选游标。
 * @returns {import('../../Types.ts').BotChatMessage[]} 按时间升序排列的聊天消息列表。
 */
export function 分页查询Bot消息(input) {
  const cursor = resolveBeforeCursor({ bus: input.bus, botId: input.botId, before: input.before });
  if (cursor !== undefined && !cursor.found) return [];

  /** @type {unknown[]} */
  const params = [input.botId];
  let cursorClause = '';
  if (cursor !== undefined) {
    cursorClause = 'AND (bm.created_at < ? OR (bm.created_at = ? AND bm.id < ?))';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  params.push(input.limit);

  const querySql = [
    'SELECT bm.id, bm.bot_id, bm.session_id, bm.sender, bm.role, bm.channel, bm.content,',
    'bm.created_at, bm.ext_json,',
    's.state AS session_state, s.steps AS session_steps, s.model AS session_model',
    'FROM bot_messages bm',
    'LEFT JOIN sessions s ON bm.session_id = s.id',
    'WHERE bm.bot_id = ?',
    cursorClause,
    'ORDER BY bm.created_at DESC, bm.id DESC',
    'LIMIT ?',
  ]
    .filter((seg) => seg.length > 0)
    .join(' ');

  const botRows = input.bus.callFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: querySql, params }],
    reason: '按 (bot_id, created_at DESC, id DESC) 复合索引分页读取机器人连续聊天流',
  });
  botRows.reverse();

  /** @type {import('../../Types.ts').BotChatMessage[]} */
  const out = [];
  for (const row of botRows) {
    const item = sessionSchema.buildBotChatMessage(row);
    if (item.id.length > 0) {
      out.push(item);
    }
  }
  return out;
}
