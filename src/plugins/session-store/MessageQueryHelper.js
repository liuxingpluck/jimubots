// @ts-check
/**
 * 积木 AI 会话存储在线迁移与机器人聊天消息高效查询辅助工具（归属 session-store 插件目录）：
 * 1. 启动时单一入口检测老版本 SQLite sessions 表：幂等补齐多 Bot 三列、workspace_id 列、查询索引与历史空工作区回填；
 * 2. 启动时一次性将旧 messages 表中尚未进入 bot_messages 的历史消息增量同步落盘；
 * 3. 走 (bot_id, created_at DESC, id DESC) 复合索引实现无扫描 keyset 分页查询。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionSchema from './Schema.js';
import * as workspaceStatsHelper from './WorkspaceStatsHelper.js';

/** sessions 表老库在线增量补列规则清单（多 Bot 三列与工作区关联列）。 */
const SESSION_LEGACY_COLUMNS = [
  { column: 'origin_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'current_bot_id', suffix: "TEXT NOT NULL DEFAULT ''" },
  { column: 'handled_bot_ids', suffix: "TEXT NOT NULL DEFAULT '[]'" },
  { column: 'workspace_id', suffix: "TEXT NOT NULL DEFAULT ''" },
];

/** 单次增量回填老库历史记录的最大批大小。 */
const BACKFILL_BATCH_SIZE = 500;

/**
 * 缓存每个总线实例的 sessions 表是否包含 ext_json 列（兼容无 ext_json 的历史测试库）。
 * @type {WeakMap<object, boolean>}
 */
const sessionExtJsonColCache = new WeakMap();

/**
 * 检测当前数据库 sessions 表是否包含 ext_json 列（按总线实例缓存一次 PRAGMA 结果）。
 * @param {import('../../Bus.ts').Bus} bus 总线门面实例。
 * @returns {boolean} 存在 ext_json 列返回 true。
 */
function hasSessionsExtJsonColumn(bus) {
  const cached = sessionExtJsonColCache.get(bus);
  if (typeof cached === 'boolean') return cached;

  const colRows = bus.CallFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'PRAGMA table_info("sessions");' }],
    reason: '检测 sessions 表是否包含 ext_json 列以安全联查思考强度字段',
  });
  const exists = colRows.some((row) => row.name === 'ext_json');
  sessionExtJsonColCache.set(bus, exists);
  return exists;
}

/**
 * 一次性幂等回填老库 sessions.workspace_id 为空的历史行（按 meta_json.workspaceId/workspace -> workspace -> 'default'）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
function backfillLegacyWorkspaceIds(input) {
  const probeRows = input.bus.CallFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: "SELECT 1 AS hit FROM sessions WHERE workspace_id = '' LIMIT 1;" }],
    reason: '快速检查 sessions 表是否存在尚未回填 workspace_id 的历史老行',
  });
  if (probeRows.length === 0) return;

  let cursorRowid = 0;                                                         // 分批扫描单调递增行号游标
  for (;;) {
    const legacyRows = input.bus.CallFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [
        {
          sql: [
            'SELECT rowid AS rid, id, workspace, workspace_id, meta_json',
            'FROM sessions',
            "WHERE workspace_id = '' AND rowid > ?",
            'ORDER BY rowid ASC LIMIT ?',
          ].join(' '),
          params: [cursorRowid, BACKFILL_BATCH_SIZE],
        },
      ],
      reason: '一次性分批回填老库 sessions.workspace_id 工作区关联字段',
    });
    if (legacyRows.length === 0) break;

    for (const row of legacyRows) {
      const rid = Number(row.rid);
      if (Number.isFinite(rid) && rid > cursorRowid) {
        cursorRowid = rid;
      }
      const sessionId = recordUtils.readStringField({ record: row, keys: ['id'] });
      if (sessionId.length === 0) {
        continue;
      }
      let resolvedWs = workspaceStatsHelper.resolveSessionRowWorkspaceId(row);
      if (resolvedWs.length === 0) {
        resolvedWs = 'default';
      }
      input.bus.CallFn({
        from: 'session-store',
        plugin: 'store',
        fn: 'runSql',
        args: [{ sql: 'UPDATE sessions SET workspace_id = ? WHERE id = ?', params: [resolvedWs, sessionId] }],
        reason: '回填历史会话的 workspace_id 列以走 idx_sessions_workspace_id 索引',
      });
    }
    if (legacyRows.length < BACKFILL_BATCH_SIZE) break;
  }
}

/**
 * 启动单一入口：幂等检查并补齐老库 sessions 表多 Bot 三列与 workspace_id 列、建索引并一次性回填历史空工作区。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.constructor 在建表后调用一次。
 * 建议英文：ensureLegacySessionSchema
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function 确保旧库结构与回填(input) {

  //==========================================================
  //  1. 单次 PRAGMA 探测缺失列并按需补齐老库 sessions 列
  //==========================================================
  const colRows = input.bus.CallFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'PRAGMA table_info("sessions");' }],
    reason: '启动自检 sessions 表结构，单一入口兼容老库补齐多 Bot 与工作区列',
  });
  const existingCols = new Set();
  for (const row of colRows) {
    if (typeof row.name === 'string' && row.name.length > 0) {
      existingCols.add(row.name);
    }
  }
  for (const spec of SESSION_LEGACY_COLUMNS) {
    if (!existingCols.has(spec.column)) {
      input.bus.CallFn({
        from: 'session-store',
        plugin: 'store',
        fn: 'runSql',
        args: [{ sql: `ALTER TABLE "sessions" ADD COLUMN ${spec.column} ${spec.suffix};` }],
        reason: `在线兼容迁移：为旧库 sessions 表补齐 ${spec.column} 列`,
      });
    }
  }

  //==========================================================
  //  2. 确保工作区倒序索引并一次性回填历史空 workspace_id 记录
  //==========================================================
  input.bus.CallFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'runSql',
    args: [{ sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);' }],
    reason: '确保 sessions 表具备 (workspace_id, id DESC) 查询索引',
  });
  backfillLegacyWorkspaceIds({ bus: input.bus });
}

/**
 * 启动时一次性将旧 messages 表中尚未进入 bot_messages 的历史消息增量回填落盘。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.constructor 在启动阶段调用一次。
 * 建议英文：backfillUnmigratedMessages
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 * }} input 总线门面与共享 Drizzle 实例。
 */
export function 回填未迁移消息(input) {
  let cursorRowid = 0;                                                         // 分批扫描 messages 的行号游标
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
    const rows = input.bus.CallFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: fetchSql, params: [cursorRowid, BACKFILL_BATCH_SIZE] }],
      reason: '启动时一次性回填仅存在于旧 messages 表的历史消息至 bot_messages',
    });
    if (rows.length === 0) break;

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
      /** 规范化后的持久化消息角色 @type {'user' | 'assistant' | 'toolResult'} */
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
    if (rows.length < BACKFILL_BATCH_SIZE) break;
  }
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

  const anchorRows = input.bus.CallFn({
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
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.listBotMessages 调用。
 * 建议英文：queryBotMessagesPage
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly limit: number,
 *   readonly before?: string,
 * }} input 机器人 ID、分页大小与可选游标。
 * @returns {import('../../types/Types.ts').BotChatMessage[]} 按时间升序排列的聊天消息列表。
 */
export function 分页查询Bot消息(input) {
  const cursor = resolveBeforeCursor({ bus: input.bus, botId: input.botId, before: input.before });
  if (cursor !== undefined && !cursor.found) return [];

  /** SQL 参数绑定数组 @type {unknown[]} */
  const params = [input.botId];
  let cursorClause = '';                                                       // 可选向前翻页游标 WHERE 片段
  if (cursor !== undefined) {
    cursorClause = 'AND (bm.created_at < ? OR (bm.created_at = ? AND bm.id < ?))';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  params.push(input.limit);

  let sessionSelectClause = 's.state AS session_state, s.steps AS session_steps, '
    + 's.model AS session_model, s.meta_json AS session_meta_json';
  if (hasSessionsExtJsonColumn(input.bus)) {
    sessionSelectClause = `${sessionSelectClause}, s.ext_json AS session_ext_json`;
  }
  const querySql = [
    'SELECT bm.id, bm.bot_id, bm.session_id, bm.sender, bm.role, bm.channel, bm.content,',
    'bm.created_at, bm.ext_json,',
    sessionSelectClause,
    'FROM bot_messages bm',
    'LEFT JOIN sessions s ON bm.session_id = s.id',
    'WHERE bm.bot_id = ?',
    cursorClause,
    'ORDER BY bm.created_at DESC, bm.id DESC',
    'LIMIT ?',
  ]
    .filter((seg) => seg.length > 0)
    .join(' ');

  const botRows = input.bus.CallFn({
    from: 'session-store',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: querySql, params }],
    reason: '按 (bot_id, created_at DESC, id DESC) 复合索引分页读取机器人连续聊天流',
  });
  botRows.reverse();

  /** 规整后的时间升序聊天流输出数组 @type {import('../../types/Types.ts').BotChatMessage[]} */
  const out = [];
  for (const row of botRows) {
    const item = sessionSchema.buildBotChatMessage(row);
    if (item.id.length > 0) {
      out.push(item);
    }
  }
  return out;
}
