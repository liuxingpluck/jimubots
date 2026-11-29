/**
 * tasks 插件持久化表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 V2 极简任务底座（单张 tasks 表收编个人清单与 AI 任务控制面）及 `#762` 铁律（零运行期在线 ALTER TABLE）。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** tasks 插件在 schema_version 版本表中的组件主键名。 */
export const TASKS_SCHEMA_COMPONENT = 'tasks';

/** tasks 插件当前代码期望的最新版数据库表结构版本号。 */
export const TASKS_SCHEMA_VERSION = 1;

/** 统一任务生命周期状态枚举。 */
export const TASK_STATUSES = ['inbox', 'todo', 'doing', 'blocked', 'done', 'cancelled'] as const;

/** 统一任务生命周期状态联合类型。 */
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** 任务执行主体类型枚举（human 个人待办 / bot 机器智能体）。 */
export const TASK_EXECUTORS = ['human', 'bot'] as const;

/** 任务执行主体联合类型。 */
export type TaskExecutor = (typeof TASK_EXECUTORS)[number];

/** 定时巡检触发策略枚举（none 不巡检 / watch 仅观测提醒 / auto 自动认领执行）。 */
export const TASK_PATROL_MODES = ['none', 'watch', 'auto'] as const;

/** 定时巡检触发策略联合类型。 */
export type TaskPatrolMode = (typeof TASK_PATROL_MODES)[number];

/** tasks 表强类型物理行记录（JS 属性映射）。 */
export interface TaskRow {
  readonly id: string;                        /** 任务主键 ID */
  readonly title: string;                     /** 任务标题 */
  readonly description: string;               /** 任务详细描述或方案简报 */
  readonly status: string;                    /** 任务状态（inbox/todo/doing/blocked/done/cancelled） */
  readonly priority: number;                  /** 优先级权重（0=P0紧急 .. 3=P3低优） */
  readonly executor: string;                  /** 执行主体类型（human / bot） */
  readonly patrol: string;                    /** 定时巡检模式（none / watch / auto） */
  readonly owner: string;                     /** 负责人或认领节点标识 */
  readonly workspace: string;                 /** 关联工作区名称 */
  readonly sessionId: string | null;          /** 当前执行会话 ID（可空） */
  readonly originSessionId: string | null;    /** 来源或分叉源会话 ID（可空） */
  readonly lockTagsJson: string;              /** 占坑互斥锁标签 JSON 数组 */
  readonly tagsJson: string;                  /** 业务分类标签 JSON 数组 */
  readonly dueAt: number | null;              /** 截止毫秒时间戳（可空） */
  readonly remindAt: number | null;           /** 提醒或下次巡检毫秒时间戳（可空） */
  readonly humanOnly: number;                 /** 人类专属硬锁标志（0=允许协同 / 1=严禁 AI 越权操作） */
  readonly pinnedEntry: number;               /** 常驻置顶协同入口卡标志（0=普通任务 / 1=常驻置顶入口卡） */
  readonly targetAgent: string;               /** 目标协同中控标识（如 hanxin、zhouxiaoling） */
  readonly linksJson: string;                 /** 节点网址快链 JSON 数组 */
  readonly resultSummary: string;             /** 执行结果或验收总结文本 */
  readonly metaJson: string;                  /** 工作台扩展元数据 JSON（list/quadrant/checkIns/replies 等） */
  readonly createdAt: number;                 /** 创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 最近更新毫秒时间戳 */
  readonly completedAt: number | null;        /** 完成毫秒时间戳（可空） */
}

/** 方言无关 tasks 仓储描述符（映射 JS 属性名与物理列名）。 */
export const tasksTable: DbTableSchema<TaskRow> = {
  tableName: 'tasks',                       /** 物理表名：统一任务主表 */
  columns: {                                /** JS 属性名到物理数据库列名的映射表 */
    id: 'id',                                /** 任务主键 ID 列 */
    title: 'title',                          /** 任务标题列 */
    description: 'description',              /** 任务详细描述列 */
    status: 'status',                        /** 任务生命周期状态列 */
    priority: 'priority',                    /** 优先级整数列（0..3） */
    executor: 'executor',                    /** 执行主体列（human/bot） */
    patrol: 'patrol',                        /** 巡检模式列（none/watch/auto） */
    owner: 'owner',                          /** 负责人标识列 */
    workspace: 'workspace',                  /** 关联工作区名称列 */
    sessionId: 'session_id',                 /** 执行会话 ID 列（可空） */
    originSessionId: 'origin_session_id',    /** 源会话 ID 列（可空） */
    lockTagsJson: 'lock_tags_json',          /** 占坑互斥锁 JSON 列 */
    tagsJson: 'tags_json',                   /** 分类标签 JSON 列 */
    dueAt: 'due_at',                         /** 截止毫秒时间戳列（可空） */
    remindAt: 'remind_at',                   /** 提醒唤醒毫秒时间戳列（可空） */
    humanOnly: 'human_only',                 /** 人类专属硬锁标志列（0/1） */
    pinnedEntry: 'pinned_entry',             /** 常驻置顶协同入口卡标志列（0/1） */
    targetAgent: 'target_agent',             /** 目标协同中控标识列 */
    linksJson: 'links_json',                 /** 节点网址快链 JSON 列 */
    resultSummary: 'result_summary',         /** 执行结果摘要列 */
    metaJson: 'meta_json',                   /** 扩展元数据 JSON 列 */
    createdAt: 'created_at',                 /** 创建毫秒时间戳列 */
    updatedAt: 'updated_at',                 /** 最近更新毫秒时间戳列 */
    completedAt: 'completed_at',             /** 完成毫秒时间戳列（可空） */
  },
};

/** SQLite 方言 tasks 表 Drizzle ORM 定义（最新版表结构）。 */
export const tasks = sqliteCore.sqliteTable('tasks', {
  id: sqliteCore.text('id').primaryKey(),                                     /** 任务主键 ID */
  title: sqliteCore.text('title').notNull(),                                  /** 任务标题 */
  description: sqliteCore.text('description').notNull().default(''),          /** 任务详细描述 */
  status: sqliteCore.text('status').notNull().default('todo'),                /** 任务状态 */
  priority: sqliteCore.integer('priority').notNull().default(1),              /** 优先级（0..3） */
  executor: sqliteCore.text('executor').notNull().default('human'),           /** 执行主体（human/bot） */
  patrol: sqliteCore.text('patrol').notNull().default('none'),                /** 巡检模式（none/watch/auto） */
  owner: sqliteCore.text('owner').notNull().default(''),                      /** 负责人标识 */
  workspace: sqliteCore.text('workspace').notNull().default(''),              /** 关联工作区名称 */
  sessionId: sqliteCore.text('session_id'),                                   /** 执行会话 ID（可空） */
  originSessionId: sqliteCore.text('origin_session_id'),                      /** 源会话 ID（可空） */
  lockTagsJson: sqliteCore.text('lock_tags_json').notNull().default('[]'),    /** 占坑互斥锁 JSON 数组 */
  tagsJson: sqliteCore.text('tags_json').notNull().default('[]'),             /** 分类标签 JSON 数组 */
  dueAt: sqliteCore.integer('due_at'),                                        /** 截止毫秒时间戳（可空） */
  remindAt: sqliteCore.integer('remind_at'),                                  /** 提醒毫秒时间戳（可空） */
  humanOnly: sqliteCore.integer('human_only').notNull().default(0),           /** 人类专属硬锁标志（0/1） */
  pinnedEntry: sqliteCore.integer('pinned_entry').notNull().default(0),       /** 常驻置顶入口卡标志（0/1） */
  targetAgent: sqliteCore.text('target_agent').notNull().default(''),         /** 目标协同中控标识 */
  linksJson: sqliteCore.text('links_json').notNull().default('[]'),           /** 节点网址快链 JSON 数组 */
  resultSummary: sqliteCore.text('result_summary').notNull().default(''),     /** 执行结果摘要 */
  metaJson: sqliteCore.text('meta_json').notNull().default('{}'),             /** 工作台扩展元数据 JSON */
  createdAt: sqliteCore.integer('created_at').notNull(),                      /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                      /** 更新毫秒时间戳 */
  completedAt: sqliteCore.integer('completed_at'),                            /** 完成毫秒时间戳（可空） */
});

/** MySQL 方言 tasks 表 Drizzle ORM 定义（VARCHAR(191) 主键 + BIGINT 毫秒时间戳 + TINYINT 强守卫）。 */
export const tasksMysql = mysqlCore.mysqlTable('tasks', {
  id: mysqlCore.varchar('id', { length: 191 }).primaryKey(),                                /** 任务主键 ID */
  title: mysqlCore.varchar('title', { length: 255 }).notNull(),                             /** 任务标题 */
  description: mysqlCore.mediumtext('description').notNull(),                               /** 任务详细描述 */
  status: mysqlCore.varchar('status', { length: 32 }).notNull().default('todo'),            /** 任务状态 */
  priority: mysqlCore.int('priority').notNull().default(1),                                 /** 优先级（0..3） */
  executor: mysqlCore.varchar('executor', { length: 16 }).notNull().default('human'),       /** 执行主体 */
  patrol: mysqlCore.varchar('patrol', { length: 16 }).notNull().default('none'),            /** 巡检模式 */
  owner: mysqlCore.varchar('owner', { length: 191 }).notNull().default(''),                 /** 负责人标识 */
  workspace: mysqlCore.varchar('workspace', { length: 191 }).notNull().default(''),         /** 关联工作区 */
  sessionId: mysqlCore.varchar('session_id', { length: 191 }),                              /** 执行会话 ID */
  originSessionId: mysqlCore.varchar('origin_session_id', { length: 191 }),                 /** 源会话 ID */
  lockTagsJson: mysqlCore.longtext('lock_tags_json').notNull(),                             /** 占坑锁 JSON */
  tagsJson: mysqlCore.longtext('tags_json').notNull(),                                      /** 标签 JSON */
  dueAt: mysqlCore.bigint('due_at', { mode: 'number' }),                                    /** 截止时间戳 */
  remindAt: mysqlCore.bigint('remind_at', { mode: 'number' }),                              /** 提醒时间戳 */
  humanOnly: mysqlCore.tinyint('human_only').notNull().default(0),                          /** 人类专属锁 */
  pinnedEntry: mysqlCore.tinyint('pinned_entry').notNull().default(0),                      /** 常驻置顶入口卡 */
  targetAgent: mysqlCore.varchar('target_agent', { length: 191 }).notNull().default(''),    /** 目标协同中控 */
  linksJson: mysqlCore.longtext('links_json').notNull(),                                    /** 节点快链 JSON */
  resultSummary: mysqlCore.mediumtext('result_summary').notNull(),                          /** 结果摘要 */
  metaJson: mysqlCore.longtext('meta_json').notNull(),                                      /** 扩展元数据 */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),                  /** 创建时间戳 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),                  /** 更新时间戳 */
  completedAt: mysqlCore.bigint('completed_at', { mode: 'number' }),                        /** 完成时间戳 */
});

/** SQLite 方言最新版（v1）全量建表与索引 DDL（严守 `#762` 零运行期 ALTER TABLE）。 */
const TASKS_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `tasks` (',                     /** 创建统一任务主表 */
  '  `id` text PRIMARY KEY NOT NULL,',                        /** 任务主键 ID */
  '  `title` text NOT NULL,',                                 /** 任务标题 */
  "  `description` text NOT NULL DEFAULT '',",                /** 任务详细描述 */
  "  `status` text NOT NULL DEFAULT 'todo',",                 /** 任务生命周期状态 */
  '  `priority` integer NOT NULL DEFAULT 1,',                 /** 优先级（0..3） */
  "  `executor` text NOT NULL DEFAULT 'human',",              /** 执行主体（human/bot） */
  "  `patrol` text NOT NULL DEFAULT 'none',",                 /** 巡检模式（none/watch/auto） */
  "  `owner` text NOT NULL DEFAULT '',",                      /** 负责人或 AI 节点 */
  "  `workspace` text NOT NULL DEFAULT '',",                  /** 关联工作区名称 */
  '  `session_id` text,',                                     /** 执行会话 ID（可空） */
  '  `origin_session_id` text,',                              /** 源会话 ID（可空） */
  "  `lock_tags_json` text NOT NULL DEFAULT '[]',",           /** 占坑互斥锁 JSON 数组 */
  "  `tags_json` text NOT NULL DEFAULT '[]',",                /** 分类标签 JSON 数组 */
  '  `due_at` integer,',                                      /** 截止毫秒时间戳（可空） */
  '  `remind_at` integer,',                                   /** 提醒毫秒时间戳（可空） */
  '  `human_only` integer NOT NULL DEFAULT 0,',               /** 人类专属硬锁（0/1） */
  '  `pinned_entry` integer NOT NULL DEFAULT 0,',             /** 常驻置顶入口卡（0/1） */
  "  `target_agent` text NOT NULL DEFAULT '',",               /** 目标协同中控标识 */
  "  `links_json` text NOT NULL DEFAULT '[]',",               /** 节点网址快链 JSON 数组 */
  "  `result_summary` text NOT NULL DEFAULT '',",             /** 执行结果摘要 */
  "  `meta_json` text NOT NULL DEFAULT '{}',",                /** 工作台扩展元数据 JSON */
  '  `created_at` integer NOT NULL,',                         /** 创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL,',                         /** 更新毫秒时间戳 */
  '  `completed_at` integer',                                 /** 完成毫秒时间戳（可空） */
  ');',                                                       /** 统一任务主表定义结束 */
  '--> statement-breakpoint',                                 /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_tasks_patrol`',            /** 巡检预筛联合索引头部 */
  '  ON `tasks` (`status`, `executor`, `patrol`);',           /** 巡检预筛联合索引列 */
  '--> statement-breakpoint',                                 /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_tasks_ws_owner`',          /** 工作区与负责人索引头部 */
  '  ON `tasks` (`workspace`, `owner`);',                     /** 工作区与负责人索引列 */
  '--> statement-breakpoint',                                 /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_tasks_due_remind`',        /** 截止与提醒时间索引头部 */
  '  ON `tasks` (`due_at`, `remind_at`);',                    /** 截止与提醒时间索引列 */
  '--> statement-breakpoint',                                 /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_tasks_pinned_agent`',      /** 常驻入口卡与目标中控索引头部 */
  '  ON `tasks` (`pinned_entry`, `target_agent`);',           /** 常驻入口卡与目标中控索引列 */
  '--> statement-breakpoint',                                 /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_tasks_status_updated`',    /** 状态与更新时间高频索引头部 */
  '  ON `tasks` (`status`, `updated_at`);',                   /** 状态与更新时间高频索引列 */
].join('\n');

/** MySQL 方言最新版（v1）全量建表与索引 DDL（禁 TEXT 主键、禁 32 位时间戳溢出）。 */
const TASKS_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `tasks` (',                                            /** 创建统一任务主表 */
  '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                                       /** 任务主键 ID */
  '  `title` VARCHAR(255) NOT NULL,',                                                /** 任务标题 */
  '  `description` MEDIUMTEXT NOT NULL,',                                            /** 任务详细描述 */
  "  `status` VARCHAR(32) NOT NULL DEFAULT 'todo',",                                 /** 任务生命周期状态 */
  '  `priority` INT NOT NULL DEFAULT 1,',                                            /** 优先级（0..3） */
  "  `executor` VARCHAR(16) NOT NULL DEFAULT 'human',",                              /** 执行主体（human/bot） */
  "  `patrol` VARCHAR(16) NOT NULL DEFAULT 'none',",                                 /** 巡检模式（none/watch/auto） */
  "  `owner` VARCHAR(191) NOT NULL DEFAULT '',",                                     /** 负责人标识 */
  "  `workspace` VARCHAR(191) NOT NULL DEFAULT '',",                                 /** 关联工作区名称 */
  '  `session_id` VARCHAR(191) NULL,',                                               /** 执行会话 ID（可空） */
  '  `origin_session_id` VARCHAR(191) NULL,',                                        /** 源会话 ID（可空） */
  '  `lock_tags_json` LONGTEXT NOT NULL,',                                           /** 占坑互斥锁 JSON 数组 */
  '  `tags_json` LONGTEXT NOT NULL,',                                                /** 分类标签 JSON 数组 */
  '  `due_at` BIGINT NULL,',                                                         /** 截止毫秒时间戳（可空） */
  '  `remind_at` BIGINT NULL,',                                                      /** 提醒毫秒时间戳（可空） */
  '  `human_only` TINYINT(1) NOT NULL DEFAULT 0,',                                   /** 人类专属硬锁（0/1） */
  '  `pinned_entry` TINYINT(1) NOT NULL DEFAULT 0,',                                 /** 常驻置顶入口卡（0/1） */
  "  `target_agent` VARCHAR(191) NOT NULL DEFAULT '',",                              /** 目标协同中控标识 */
  '  `links_json` LONGTEXT NOT NULL,',                                               /** 节点网址快链 JSON 数组 */
  '  `result_summary` MEDIUMTEXT NOT NULL,',                                         /** 执行结果摘要 */
  '  `meta_json` LONGTEXT NOT NULL,',                                                /** 工作台扩展元数据 JSON */
  '  `created_at` BIGINT NOT NULL,',                                                 /** 创建毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL,',                                                 /** 更新毫秒时间戳 */
  '  `completed_at` BIGINT NULL,',                                                   /** 完成毫秒时间戳（可空） */
  '  INDEX `idx_tasks_status_executor_patrol` (`status`, `executor`, `patrol`),',    /** 巡检预筛联合索引 */
  '  INDEX `idx_tasks_workspace_owner` (`workspace`, `owner`),',                     /** 工作区与负责人索引 */
  '  INDEX `idx_tasks_due_remind` (`due_at`, `remind_at`),',                         /** 截止与提醒时间索引 */
  '  INDEX `idx_tasks_pinned_agent` (`pinned_entry`, `target_agent`),',              /** 常驻入口卡与目标中控索引 */
  '  INDEX `idx_tasks_status_updated` (`status`, `updated_at`)',                     /** 状态与更新时间高频索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                        /** 统一任务主表定义结束 */
].join('\n');

/** tasks 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const TASKS_LATEST_DDL: DialectSql = {
  sqlite: TASKS_SQLITE_LATEST,    /** SQLite 最新版 tasks 建表 DDL */
  mysql: TASKS_MYSQL_LATEST,      /** MySQL 最新版 tasks 建表 DDL */
};
