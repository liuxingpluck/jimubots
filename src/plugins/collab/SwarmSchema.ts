/**
 * swarm 插件持久化表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 `#762` 数据库铁律：业务代码只保留最新版表结构（v1），严禁运行期在线升级或 ALTER TABLE。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** swarm 插件在 schema_version 版本表中的组件主键名。 */
export const SWARM_SCHEMA_COMPONENT = 'swarm';

/** swarm 插件当前代码期望的最新版数据库表结构版本号。 */
export const SWARM_SCHEMA_VERSION = 1;

/** 蜂群批次生命周期状态枚举（running 执行中 / done 全部完成 / aborted 级联中止 / failed 存在失败）。 */
export const SWARM_BATCH_STATUSES = ['running', 'done', 'aborted', 'failed'] as const;

/** 蜂群批次生命周期状态联合类型。 */
export type SwarmBatchStatus = (typeof SWARM_BATCH_STATUSES)[number];

/** 蜂群子成员生命周期状态枚举（pending 待启动 / running 执行中 / done 完成 / failed 失败 / aborted 中止）。 */
export const SWARM_MEMBER_STATUSES = ['pending', 'running', 'done', 'failed', 'aborted'] as const;

/** 蜂群子成员生命周期状态联合类型。 */
export type SwarmMemberStatus = (typeof SWARM_MEMBER_STATUSES)[number];

/** 工作区读写锁模式枚举（readonly 共享只读 / write 独占排他写入）。 */
export const SWARM_LOCK_MODES = ['readonly', 'write'] as const;

/** 工作区读写锁模式联合类型。 */
export type SwarmLockMode = (typeof SWARM_LOCK_MODES)[number];

/** swarm_batches 表强类型物理行记录（JS 属性映射）。 */
export interface SwarmBatchRow {
  readonly id: string;                   /** 蜂群批次唯一主键 ID */
  readonly parentSessionId: string;      /** 发起派生的前台父会话 ID */
  readonly originSessionId: string;      /** 分叉溯源最初源会话 ID */
  readonly forkFromNodeId: string;       /** 分叉锚点 turnNodeId */
  readonly status: string;               /** 批次状态（running | done | aborted | failed） */
  readonly totalWorkers: number;         /** 批次子成员总数 */
  readonly completedWorkers: number;     /** 已成功完成的子成员计数 */
  readonly failedWorkers: number;        /** 失败或被中止的子成员计数 */
  readonly summary: string;              /** 批次聚合结果摘要 */
  readonly createdAt: number;            /** 批次创建毫秒时间戳 */
  readonly updatedAt: number;            /** 批次最近更新毫秒时间戳 */
  readonly finishedAt: number | null;    /** 批次结束毫秒时间戳（进行中为 null） */
}

/** swarm_members 表强类型物理行记录（JS 属性映射）。 */
export interface SwarmMemberRow {
  readonly id: string;                 /** 蜂群子成员唯一主键 ID */
  readonly batchId: string;            /** 所属蜂群批次 ID */
  readonly workerName: string;         /** 子任务工人角色名称 */
  readonly botId: string;              /** 执行任务的机器人配置 ID */
  readonly workspace: string;          /** 绑定的授权工作区名称 */
  readonly lockMode: string;           /** 工作区读写锁模式（readonly | write） */
  readonly childSessionId: string;     /** 派生出的后台子会话 ID */
  readonly taskId: string | null;      /** 可选关联任务 ID（可空） */
  readonly status: string;             /** 子成员状态（pending | running | done | failed | aborted） */
  readonly reply: string;              /** 子成员执行结果文本 */
  readonly error: string;              /** 子成员失败或中止原因文本 */
  readonly createdAt: number;          /** 子成员创建毫秒时间戳 */
  readonly updatedAt: number;          /** 子成员最近更新毫秒时间戳 */
}

/** 方言无关 swarm_batches 仓储描述符（映射 JS 字段名与物理列名）。 */
export const swarmBatchesTable: DbTableSchema<SwarmBatchRow> = {
  tableName: 'swarm_batches',                  /** 物理表名：蜂群批次汇合栅栏表 */
  columns: {                                   /** JS 属性名到物理数据库列名的字段映射表 */
    id: 'id',                                  /** 批次主键 ID 列 */
    parentSessionId: 'parent_session_id',      /** 前台父会话 ID 列 */
    originSessionId: 'origin_session_id',      /** 最初源会话 ID 列 */
    forkFromNodeId: 'fork_from_node_id',       /** 分叉锚点节点 ID 列 */
    status: 'status',                          /** 批次生命周期状态列 */
    totalWorkers: 'total_workers',             /** 子成员总数列 */
    completedWorkers: 'completed_workers',     /** 已完成子成员数列 */
    failedWorkers: 'failed_workers',           /** 失败或中止子成员数列 */
    summary: 'summary',                        /** 批次聚合结果摘要列 */
    createdAt: 'created_at',                   /** 创建毫秒时间戳列 */
    updatedAt: 'updated_at',                   /** 最近更新毫秒时间戳列 */
    finishedAt: 'finished_at',                 /** 完成毫秒时间戳列（可空） */
  },
};

/** 方言无关 swarm_members 仓储描述符（映射 JS 字段名与物理列名）。 */
export const swarmMembersTable: DbTableSchema<SwarmMemberRow> = {
  tableName: 'swarm_members',                /** 物理表名：蜂群子任务成员明细表 */
  columns: {                                 /** JS 属性名到物理数据库列名的字段映射表 */
    id: 'id',                                /** 子成员主键 ID 列 */
    batchId: 'batch_id',                     /** 所属批次 ID 列 */
    workerName: 'worker_name',               /** 工人角色名称列 */
    botId: 'bot_id',                         /** 执行机器人 ID 列 */
    workspace: 'workspace',                  /** 绑定工作区名称列 */
    lockMode: 'lock_mode',                   /** 工作区锁模式列 */
    childSessionId: 'child_session_id',      /** 后台子会话 ID 列 */
    taskId: 'task_id',                       /** 可选关联任务 ID 列（可空） */
    status: 'status',                        /** 子成员运行状态列 */
    reply: 'reply',                          /** 执行结果文本列 */
    error: 'error',                          /** 失败或中止原因列 */
    createdAt: 'created_at',                 /** 创建毫秒时间戳列 */
    updatedAt: 'updated_at',                 /** 最近更新毫秒时间戳列 */
  },
};

/** SQLite 方言 swarm_batches 表 Drizzle ORM 定义（最新版表结构）。 */
export const swarmBatches = sqliteCore.sqliteTable('swarm_batches', {
  id: sqliteCore.text('id').primaryKey(),                                            /** 批次主键 ID */
  parentSessionId: sqliteCore.text('parent_session_id').notNull().default(''),       /** 前台父会话 ID */
  originSessionId: sqliteCore.text('origin_session_id').notNull().default(''),       /** 最初源会话 ID */
  forkFromNodeId: sqliteCore.text('fork_from_node_id').notNull().default(''),        /** 分叉锚点节点 ID */
  status: sqliteCore.text('status').notNull().default('running'),                    /** 批次状态 */
  totalWorkers: sqliteCore.integer('total_workers').notNull().default(0),            /** 子成员总数 */
  completedWorkers: sqliteCore.integer('completed_workers').notNull().default(0),    /** 成功完成计数 */
  failedWorkers: sqliteCore.integer('failed_workers').notNull().default(0),          /** 失败或中止计数 */
  summary: sqliteCore.text('summary').notNull().default(''),                         /** 聚合结果摘要 */
  createdAt: sqliteCore.integer('created_at').notNull(),                             /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                             /** 更新毫秒时间戳 */
  finishedAt: sqliteCore.integer('finished_at'),                                     /** 结束毫秒时间戳（可空） */
});

/** SQLite 方言 swarm_members 表 Drizzle ORM 定义（最新版表结构）。 */
export const swarmMembers = sqliteCore.sqliteTable('swarm_members', {
  id: sqliteCore.text('id').primaryKey(),                                       /** 子成员主键 ID */
  batchId: sqliteCore.text('batch_id').notNull(),                               /** 所属批次 ID */
  workerName: sqliteCore.text('worker_name').notNull(),                         /** 工人角色名称 */
  botId: sqliteCore.text('bot_id').notNull(),                                   /** 执行机器人 ID */
  workspace: sqliteCore.text('workspace').notNull(),                            /** 绑定工作区名称 */
  lockMode: sqliteCore.text('lock_mode').notNull().default('readonly'),         /** 工作区锁模式 */
  childSessionId: sqliteCore.text('child_session_id').notNull().default(''),    /** 后台子会话 ID */
  taskId: sqliteCore.text('task_id'),                                           /** 可选关联任务 ID（可空） */
  status: sqliteCore.text('status').notNull().default('pending'),               /** 子成员状态 */
  reply: sqliteCore.text('reply').notNull().default(''),                        /** 执行结果正文 */
  error: sqliteCore.text('error').notNull().default(''),                        /** 失败或中止说明 */
  createdAt: sqliteCore.integer('created_at').notNull(),                        /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                        /** 更新毫秒时间戳 */
});

/** MySQL 方言 swarm_batches 表 Drizzle ORM 定义（VARCHAR(191) 主键 + BIGINT 毫秒时间戳）。 */
export const swarmBatchesMysql = mysqlCore.mysqlTable('swarm_batches', {
  id: mysqlCore.varchar('id', { length: 191 }).primaryKey(),                                         /** 批次主键 ID */
  parentSessionId: mysqlCore.varchar('parent_session_id', { length: 191 }).notNull().default(''),    /** 父会话 ID */
  originSessionId: mysqlCore.varchar('origin_session_id', { length: 191 }).notNull().default(''),    /** 源会话 ID */
  forkFromNodeId: mysqlCore.varchar('fork_from_node_id', { length: 191 }).notNull().default(''),     /** 分叉节点 */
  status: mysqlCore.varchar('status', { length: 32 }).notNull().default('running'),                  /** 批次状态 */
  totalWorkers: mysqlCore.int('total_workers').notNull().default(0),                                 /** 成员总数 */
  completedWorkers: mysqlCore.int('completed_workers').notNull().default(0),                         /** 成功计数 */
  failedWorkers: mysqlCore.int('failed_workers').notNull().default(0),                               /** 失败计数 */
  summary: mysqlCore.mediumtext('summary').notNull(),                                                /** 聚合摘要 */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),                           /** 创建时间 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),                           /** 更新时间 */
  finishedAt: mysqlCore.bigint('finished_at', { mode: 'number' }),                                   /** 结束时间 */
});

/** MySQL 方言 swarm_members 表 Drizzle ORM 定义（VARCHAR(191) 主键 + MEDIUMTEXT 正文）。 */
export const swarmMembersMysql = mysqlCore.mysqlTable('swarm_members', {
  id: mysqlCore.varchar('id', { length: 191 }).primaryKey(),                                       /** 子成员主键 */
  batchId: mysqlCore.varchar('batch_id', { length: 191 }).notNull(),                               /** 所属批次 ID */
  workerName: mysqlCore.varchar('worker_name', { length: 191 }).notNull(),                         /** 工人名称 */
  botId: mysqlCore.varchar('bot_id', { length: 191 }).notNull(),                                   /** 机器人 ID */
  workspace: mysqlCore.varchar('workspace', { length: 191 }).notNull(),                            /** 工作区名 */
  lockMode: mysqlCore.varchar('lock_mode', { length: 16 }).notNull().default('readonly'),          /** 锁模式 */
  childSessionId: mysqlCore.varchar('child_session_id', { length: 191 }).notNull().default(''),    /** 子会话 ID */
  taskId: mysqlCore.varchar('task_id', { length: 191 }),                                           /** 任务 ID */
  status: mysqlCore.varchar('status', { length: 32 }).notNull().default('pending'),                /** 成员状态 */
  reply: mysqlCore.mediumtext('reply').notNull(),                                                  /** 执行结果 */
  error: mysqlCore.mediumtext('error').notNull(),                                                  /** 错误说明 */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),                         /** 创建时间 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),                         /** 更新时间 */
});

/** SQLite 方言最新版（v1）全量建表与索引 DDL（严守 `#762` 零运行期 ALTER TABLE）。 */
const SWARM_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `swarm_batches` (',                 /** 创建蜂群批次汇合栅栏表 */
  '  `id` text PRIMARY KEY NOT NULL,',                            /** 批次主键 ID */
  "  `parent_session_id` text NOT NULL DEFAULT '',",              /** 前台父会话 ID */
  "  `origin_session_id` text NOT NULL DEFAULT '',",              /** 最初源会话 ID */
  "  `fork_from_node_id` text NOT NULL DEFAULT '',",              /** 分叉锚点节点 ID */
  "  `status` text NOT NULL DEFAULT 'running',",                  /** 批次状态（running|done|aborted|failed） */
  '  `total_workers` integer NOT NULL DEFAULT 0,',                /** 子成员总数 */
  '  `completed_workers` integer NOT NULL DEFAULT 0,',            /** 已成功完成子成员数 */
  '  `failed_workers` integer NOT NULL DEFAULT 0,',               /** 失败或被中止子成员数 */
  "  `summary` text NOT NULL DEFAULT '',",                        /** 批次聚合结果摘要 */
  '  `created_at` integer NOT NULL,',                             /** 创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL,',                             /** 最近更新毫秒时间戳 */
  '  `finished_at` integer',                                      /** 结束毫秒时间戳（可空） */
  ');',                                                           /** swarm_batches 建表结束 */
  '--> statement-breakpoint',                                     /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_swarm_batches_parent`',        /** 创建父会话索引头 */
  '  ON `swarm_batches` (`parent_session_id`, `created_at`);',    /** 加速按父会话查批次 */
  '--> statement-breakpoint',                                     /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_swarm_batches_status`',        /** 创建批次状态索引头 */
  '  ON `swarm_batches` (`status`, `created_at`);',               /** 加速按状态过滤批次 */
  '--> statement-breakpoint',                                     /** 语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `swarm_members` (',                 /** 创建蜂群子成员明细表 */
  '  `id` text PRIMARY KEY NOT NULL,',                            /** 子成员主键 ID */
  '  `batch_id` text NOT NULL,',                                  /** 所属批次 ID */
  '  `worker_name` text NOT NULL,',                               /** 工人角色名称 */
  '  `bot_id` text NOT NULL,',                                    /** 执行机器人 ID */
  '  `workspace` text NOT NULL,',                                 /** 绑定授权工作区名 */
  "  `lock_mode` text NOT NULL DEFAULT 'readonly',",              /** 工作区读写锁模式 */
  "  `child_session_id` text NOT NULL DEFAULT '',",               /** 后台子会话 ID */
  '  `task_id` text,',                                            /** 可选关联任务 ID（可空） */
  "  `status` text NOT NULL DEFAULT 'pending',",                  /** 子成员状态 */
  "  `reply` text NOT NULL DEFAULT '',",                          /** 子成员结果正文 */
  "  `error` text NOT NULL DEFAULT '',",                          /** 子成员失败或中止说明 */
  '  `created_at` integer NOT NULL,',                             /** 创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL',                              /** 最近更新毫秒时间戳 */
  ');',                                                           /** swarm_members 建表结束 */
  '--> statement-breakpoint',                                     /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_swarm_members_batch`',         /** 创建批次成员索引头 */
  '  ON `swarm_members` (`batch_id`, `created_at`);',             /** 加速按批次查子成员 */
  '--> statement-breakpoint',                                     /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_swarm_members_child_ses`',     /** 创建子会话索引头 */
  '  ON `swarm_members` (`child_session_id`);',                   /** 加速 maxDepth 核验子会话血缘 */
].join('\n');

/** MySQL 方言最新版（v1）全量建表与索引 DDL（禁 TEXT 主键、禁 32 位时间戳溢出）。 */
const SWARM_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `swarm_batches` (',                               /** 创建 MySQL 蜂群批次表 */
  '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                                  /** 批次主键 ID */
  "  `parent_session_id` VARCHAR(191) NOT NULL DEFAULT '',",                    /** 前台父会话 ID */
  "  `origin_session_id` VARCHAR(191) NOT NULL DEFAULT '',",                    /** 最初源会话 ID */
  "  `fork_from_node_id` VARCHAR(191) NOT NULL DEFAULT '',",                    /** 分叉锚点节点 ID */
  "  `status` VARCHAR(32) NOT NULL DEFAULT 'running',",                         /** 批次状态 */
  '  `total_workers` INT NOT NULL DEFAULT 0,',                                  /** 子成员总数 */
  '  `completed_workers` INT NOT NULL DEFAULT 0,',                              /** 成功完成计数 */
  '  `failed_workers` INT NOT NULL DEFAULT 0,',                                 /** 失败或中止计数 */
  '  `summary` MEDIUMTEXT NOT NULL,',                                           /** 批次聚合摘要 */
  '  `created_at` BIGINT NOT NULL,',                                            /** 创建毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL,',                                            /** 更新毫秒时间戳 */
  '  `finished_at` BIGINT NULL,',                                               /** 结束毫秒时间戳（可空） */
  '  INDEX `idx_swarm_batches_parent` (`parent_session_id`, `created_at`),',    /** 父会话检索索引 */
  '  INDEX `idx_swarm_batches_status` (`status`, `created_at`)',                /** 状态过滤索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                   /** InnoDB + utf8mb4 字符集 */
  '--> statement-breakpoint',                                                   /** 语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `swarm_members` (',                               /** 创建 MySQL 蜂群子成员表 */
  '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                                  /** 子成员主键 ID */
  '  `batch_id` VARCHAR(191) NOT NULL,',                                        /** 所属批次 ID */
  '  `worker_name` VARCHAR(191) NOT NULL,',                                     /** 工人角色名称 */
  '  `bot_id` VARCHAR(191) NOT NULL,',                                          /** 执行机器人 ID */
  '  `workspace` VARCHAR(191) NOT NULL,',                                       /** 绑定工作区名 */
  "  `lock_mode` VARCHAR(16) NOT NULL DEFAULT 'readonly',",                     /** 工作区读写锁模式 */
  "  `child_session_id` VARCHAR(191) NOT NULL DEFAULT '',",                     /** 后台子会话 ID */
  '  `task_id` VARCHAR(191) NULL,',                                             /** 可选关联任务 ID（可空） */
  "  `status` VARCHAR(32) NOT NULL DEFAULT 'pending',",                         /** 子成员状态 */
  '  `reply` MEDIUMTEXT NOT NULL,',                                             /** 执行结果正文 */
  '  `error` MEDIUMTEXT NOT NULL,',                                             /** 失败或中止说明 */
  '  `created_at` BIGINT NOT NULL,',                                            /** 创建毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL,',                                            /** 更新毫秒时间戳 */
  '  INDEX `idx_swarm_members_batch` (`batch_id`, `created_at`),',              /** 批次成员检索索引 */
  '  INDEX `idx_swarm_members_child_ses` (`child_session_id`)',                 /** 子会话血缘检索索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                   /** InnoDB + utf8mb4 字符集 */
].join('\n');

/** swarm 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const SWARM_LATEST_DDL: DialectSql = {
  sqlite: SWARM_SQLITE_LATEST,    /** SQLite 最新版 swarm_batches + swarm_members DDL */
  mysql: SWARM_MYSQL_LATEST,      /** MySQL 最新版 swarm_batches + swarm_members DDL */
};
