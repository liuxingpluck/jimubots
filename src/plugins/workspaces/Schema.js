// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）SQLite Drizzle 表结构定义：
 * 1. 核心职责：独占维护 workspaces 表的 Drizzle Schema、幂等 DDL 与大小写不敏感唯一索引；
 * 2. 表边界守卫：不触碰 sessions / messages 表结构或迁移（sessions 表列迁移与回填统一归属 session-store）；
 * 3. 核心导出：workspacesTable / WORKSPACES_CREATE_SQL / WORKSPACES_INDEXES_SQL /
 *    ensureWorkspacesSchema / rowToWorkspaceRecord。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';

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
 * 注册 workspaces 数据表并按需创建大小写不敏感唯一索引（防 Windows 同目录别名冲突）。
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.constructor 在启动阶段调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function ensureWorkspacesSchema(input) {

  //==========================================================
  //  1. 向 Store 幂等登记 workspaces 主表与基础排序索引
  //==========================================================
  input.bus.CallFn({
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

  //==========================================================
  //  2. 无大小写冲突时补建 LOWER(id) 唯一索引
  //==========================================================
  const dupCaseRows = input.bus.CallFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'SELECT LOWER(id) AS low_id FROM workspaces GROUP BY LOWER(id) HAVING COUNT(*) > 1 LIMIT 1;' }],
    reason: '检查 workspaces 是否存在大小写重名再建唯一索引',
  });
  if (dupCaseRows.length === 0) {
    input.bus.CallFn({
      from: 'workspaces',
      plugin: 'store',
      fn: 'runSql',
      args: [{ sql: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_id_nocase ON workspaces (LOWER(id));' }],
      reason: '确保工作区 ID 大小写不敏感唯一性以防 Windows 同目录别名冲突',
    });
  }
}

/**
 * 将 Drizzle 查询出的 workspaces 表记录转换为纯净的 WorkspaceRecord 对外结构（零宿主机绝对路径）。
 * 调用方：由 src/plugins/workspaces/WorkspaceOps.js 的 getWorkspaceRecord 与 listWorkspaces 调用。
 * @param {typeof workspacesTable.$inferSelect} dbRow Drizzle 行对象。
 * @returns {import('../../types/Types.ts').WorkspaceRecord} 对外安全工作区记录。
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
