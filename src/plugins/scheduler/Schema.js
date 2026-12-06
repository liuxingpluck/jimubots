// @ts-check
/**
 * 积木 AI 极简后台定时扫描插件（Scheduler）SQLite 表结构定义与行映射工具：
 * 1. 核心职责：定义 scheduled_jobs 单表 Drizzle Schema、多行对齐中文注释建表 DDL 与扫描索引；
 * 2. 数据映射：提供数据库行到对外 ScheduledJob 契约对象的无损转换；
 * 3. 核心导出：scheduledJobsTable / SCHEDULED_JOBS_CREATE_SQL / ensureSchedulerSchema / rowToJob。
 */
import * as sqliteCore from 'drizzle-orm/sqlite-core';

/** 后台定时扫描任务表 Drizzle Schema（主键为 20 位毫秒有序数字编号）。 */
export const scheduledJobsTable = sqliteCore.sqliteTable('scheduled_jobs', {
  id: sqliteCore.text('id').primaryKey(),                                                   /** 20 位有序定时任务编号 */
  name: sqliteCore.text('name').notNull(),                                                  /** 定时任务名称 */
  intervalMinutes: sqliteCore.integer('interval_minutes').notNull(),                        /** 执行间隔分钟数（最小 1） */
  prompt: sqliteCore.text('prompt').notNull(),                                              /** 每次触发发给后台会话的指令 */
  workspaceId: sqliteCore.text('workspace_id').notNull().default('default'),                /** 归属工作区 ID */
  botId: sqliteCore.text('bot_id').notNull().default(''),                                   /** 可选归属机器人 ID */
  model: sqliteCore.text('model').notNull().default(''),                                    /** 可选覆盖模型标识 */
  createdFromSessionId: sqliteCore.text('created_from_session_id').notNull().default(''),   /** 创建来源会话 ID */
  enabled: sqliteCore.integer('enabled').notNull().default(1),                              /** 是否启用（1 启用 / 0 暂停） */
  lastRunAt: sqliteCore.integer('last_run_at'),                                             /** 上次触发毫秒时间戳（可空） */
  lastSessionId: sqliteCore.text('last_session_id').notNull().default(''),                  /** 最近一次触发生成的会话 ID */
  createdAt: sqliteCore.integer('created_at').notNull(),                                    /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                                    /** 最近更新毫秒时间戳 */
  extJson: sqliteCore.text('ext_json').notNull().default('{}'),                             /** 预留扩展字段 JSON */
});

/** scheduled_jobs 表幂等建表 DDL（每列换行对齐中文注释，预留 ext_json 扩展列）。 */
export const SCHEDULED_JOBS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id                       TEXT    PRIMARY KEY,                    -- 20 位毫秒有序定时任务唯一编号
  name                     TEXT    NOT NULL,                       -- 定时任务名称
  interval_minutes         INTEGER NOT NULL,                       -- 执行间隔分钟数（整数，最小 1）
  prompt                   TEXT    NOT NULL,                       -- 每次定时触发发给后台会话的指令与约束
  workspace_id             TEXT    NOT NULL DEFAULT 'default',     -- 归属工作区 ID（支持独立定时工作区或指定工作区）
  bot_id                   TEXT    NOT NULL DEFAULT '',            -- 可选归属机器人 ID（空串走默认机器人）
  model                    TEXT    NOT NULL DEFAULT '',            -- 可选覆盖模型标识（空串用机器人或全局默认模型）
  created_from_session_id  TEXT    NOT NULL DEFAULT '',            -- 创建来源会话 ID（用于全链路溯源）
  enabled                  INTEGER NOT NULL DEFAULT 1,             -- 是否启用（1 启用 / 0 暂停）
  last_run_at              INTEGER,                                -- 上次触发毫秒时间戳（未触发过为 NULL）
  last_session_id          TEXT    NOT NULL DEFAULT '',            -- 最近一次触发生成的后台会话 ID
  created_at               INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at               INTEGER NOT NULL,                       -- 最近更新毫秒时间戳
  ext_json                 TEXT    NOT NULL DEFAULT '{}'           -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
);`.trim();

/** scheduled_jobs 表定时扫描加速索引 DDL 列表。 */
export const SCHEDULED_JOBS_INDEXES_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_enabled_last_run ON scheduled_jobs (enabled, last_run_at);',
];

/**
 * 幂等注册后台定时扫描核心数据表（scheduled_jobs）及其扫描索引。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.constructor 在插件初始化阶段调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 强类型总线门面实例。
 * @returns {void} 无返回值。
 */
export function ensureSchedulerSchema(input) {

  //==========================================================
  //  1. 向 Store 存储底座幂等登记 scheduled_jobs 数据表与扫描索引
  //==========================================================
  input.bus.CallFn({
    from: 'scheduler',
    plugin: 'store',
    fn: 'registerTable',
    args: [
      {
        plugin: 'scheduler',
        name: 'scheduled_jobs',
        createSql: SCHEDULED_JOBS_CREATE_SQL,
        indexes: SCHEDULED_JOBS_INDEXES_SQL,
      },
    ],
    reason: '初始化：注册后台定时扫描任务表 scheduled_jobs 及其索引',
  });
}

/**
 * 将 Drizzle 查询出的 scheduled_jobs 表行转换为对外 ScheduledJob 契约对象。
 * 调用方：由 src/plugins/scheduler/SchedulerOps.js 在查询、增改与触发回读时调用。
 * @param {typeof scheduledJobsTable.$inferSelect} dbRow 数据库定时任务行记录。
 * @returns {import('../../types/Types.ts').ScheduledJob} 规整后的对外定时任务对象。
 */
export function rowToJob(dbRow) {
  return {
    id: dbRow.id,                                 /** 20 位有序定时任务编号 */
    name: dbRow.name,                             /** 定时任务名称 */
    intervalMinutes: dbRow.intervalMinutes,       /** 执行间隔分钟数 */
    prompt: dbRow.prompt,                         /** 每次触发发给后台会话的指令 */
    workspaceId: dbRow.workspaceId,               /** 归属工作区编号 */
    botId: dbRow.botId,                           /** 可选归属机器人编号 */
    model: dbRow.model,                           /** 可选覆盖模型标识 */
    createdFromSessionId: dbRow.createdFromSessionId, /** 创建来源会话编号 */
    enabled: dbRow.enabled === 1,                 /** 布尔启用状态 */
    lastRunAt: dbRow.lastRunAt,                   /** 上次触发毫秒时间戳（可空） */
    lastSessionId: dbRow.lastSessionId,           /** 最近一次触发生成的会话编号 */
    createdAt: dbRow.createdAt,                   /** 创建毫秒时间戳 */
    updatedAt: dbRow.updatedAt,                   /** 最近更新毫秒时间戳 */
  };
}
