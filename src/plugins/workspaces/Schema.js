// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）SQLite Drizzle 表结构与旧库兼容辅助：
 * 1. 定义 workspaces 表 Schema 与幂等 DDL（全列中文对齐注释 + ext_json）；
 * 2. 兼容老版本 sessions 表缺失 workspace_id 列与 meta_json.workspace 历史字段读取。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionMapDb from '../../utils/SessionMapDb.js';

/** 一次性幂等回填老库 sessions.workspace_id 的单批上限。 */
const LEGACY_WS_BACKFILL_BATCH = 500;

/** 工作区登记表 Drizzle Schema（主键为安全短标识 ^[A-Za-z0-9_-]{1,48}$）。 */
export const workspacesTable = sqliteCore.sqliteTable('workspaces', {
  id: sqliteCore.text('id').primaryKey(),                            /** 工作区安全短标识 */
  name: sqliteCore.text('name').notNull(),                          /** 工作区中文显示名称 */
  rootRelPath: sqliteCore.text('root_rel_path').notNull(),          /** 相对工作区总根的安全相对路径 */
  description: sqliteCore.text('description').notNull().default(''),/** 工作区说明描述 */
  defaultBotId: sqliteCore.text('default_bot_id').notNull().default(''), /** 默认关联机器人 ID */
  createdAt: sqliteCore.integer('created_at').notNull(),            /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),            /** 更新毫秒时间戳 */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),     /** 预留扩展字段 JSON */
});

/** workspaces 表幂等建表 DDL（每列换行对齐中文注释，预留 ext_json 扩展列）。 */
export const WORKSPACES_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS workspaces (
  id              TEXT    PRIMARY KEY,                    -- 工作区安全短标识（字母/数字/下划线/短横线）
  name            TEXT    NOT NULL,                       -- 工作区中文显示名称
  root_rel_path   TEXT    NOT NULL,                       -- 相对数据目录 workspaces 根的安全相对路径
  description     TEXT    NOT NULL DEFAULT '',            -- 工作区说明描述
  default_bot_id  TEXT    NOT NULL DEFAULT '',            -- 默认关联机器人 ID
  created_at      INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at      INTEGER NOT NULL,                       -- 最近更新毫秒时间戳
  ext_json        TEXT    NOT NULL DEFAULT '{}'           -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
);`.trim();

/** workspaces 表查询加速索引 DDL 列表。 */
export const WORKSPACES_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_workspaces_updated ON workspaces (updated_at DESC, id ASC);',
];

/**
 * 一次性幂等回填老库 sessions.workspace_id 列（按 meta_json.workspaceId/workspace -> workspace -> 'default'）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
function backfillLegacySessionWorkspaceIds(input) {
  let cursorRowid = 0;
  for (;;) {
    const legacyRows = input.bus.callFn({
      from: 'workspaces',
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
          params: [cursorRowid, LEGACY_WS_BACKFILL_BATCH],
        },
      ],
      reason: '一次性幂等回填老库 sessions.workspace_id 工作区关联字段',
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
      let resolvedWs = sessionMapDb.resolveSessionRowWorkspaceId(row);
      if (resolvedWs.length === 0) {
        resolvedWs = 'default';
      }
      input.bus.callFn({
        from: 'workspaces',
        plugin: 'store',
        fn: 'runSql',
        args: [{ sql: 'UPDATE sessions SET workspace_id = ? WHERE id = ?', params: [resolvedWs, sessionId] }],
        reason: '回填历史会话的 workspace_id 列以便走 idx_sessions_workspace_id 索引',
      });
    }
    if (legacyRows.length < LEGACY_WS_BACKFILL_BATCH) break;
  }
}

/**
 * 注册 workspaces 表并在老库上幂等补齐 sessions.workspace_id 列、唯一索引与历史行回填。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function ensureWorkspacesSchema(input) {
  input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'registerTable',
    args: [
      {
        plugin: 'workspaces',
        name: 'workspaces',
        createSql: WORKSPACES_CREATE_SQL,
        indexes: WORKSPACES_INDEXES_SQL,
      },
    ],
    reason: '初始化：注册 workspaces 工作区登记表',
  });

  const dupCaseRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'SELECT LOWER(id) AS low_id FROM workspaces GROUP BY LOWER(id) HAVING COUNT(*) > 1 LIMIT 1;' }],
    reason: '检查 workspaces 是否存在大小写重名再建唯一索引',
  });
  if (dupCaseRows.length === 0) {
    input.bus.callFn({
      from: 'workspaces',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_id_nocase ON workspaces (LOWER(id));' }],
      reason: '确保工作区 ID 大小写不敏感唯一性以防 Windows 同目录别名冲突',
    });
  }

  const colRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'PRAGMA table_info("sessions");' }],
    reason: '检查 sessions 表是否具备 workspace_id 关联列',
  });
  if (colRows.length === 0) return;

  const hasWorkspaceId = colRows.some((row) => row.name === 'workspace_id');
  if (!hasWorkspaceId) {
    input.bus.callFn({
      from: 'workspaces',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql: 'ALTER TABLE "sessions" ADD COLUMN workspace_id TEXT NOT NULL DEFAULT \'\';' }],
      reason: '在线兼容迁移：为老库 sessions 表补齐 workspace_id 列',
    });
  }
  input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'runSql',
    args: [{ sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);' }],
    reason: '确保 sessions 表具备 workspace_id 倒序查询索引',
  });
  backfillLegacySessionWorkspaceIds({ bus: input.bus });
}

/**
 * 兼容解析持久化会话行的生效工作区 ID：优先 workspace_id 列，其次 meta_json.workspaceId / workspace，最后回落 workspace 列。
 * @param {Record<string, unknown>} row SQLite sessions 查询原始行。
 * @returns {string} 生效工作区编号（未知返回空串）。
 */
export function resolveRowWorkspaceId(row) {
  return sessionMapDb.resolveSessionRowWorkspaceId(row);
}

/**
 * 将 Drizzle 查询出的 workspaces 表记录转换为纯净的 WorkspaceRecord 对外结构（零宿主机绝对路径）。
 * @param {typeof workspacesTable.$inferSelect} dbRow Drizzle 行对象。
 * @returns {import('../../Types.ts').WorkspaceRecord} 对外安全工作区记录。
 */
export function rowToWorkspaceRecord(dbRow) {
  return {
    id: dbRow.id,
    name: dbRow.name,
    rootRelPath: dbRow.rootRelPath,
    description: dbRow.description,
    defaultBotId: dbRow.defaultBotId,
    createdAt: dbRow.createdAt,
    updatedAt: dbRow.updatedAt,
  };
}
