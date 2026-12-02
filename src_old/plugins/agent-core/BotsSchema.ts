/**
 * bots 插件持久化表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 `#762` 数据库铁律：业务代码只保留最新版表结构（v3），严禁夹带在线 ALTER TABLE 升级逻辑。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** bots 插件在 schema_version 版本表中的组件主键名。 */
export const BOTS_SCHEMA_COMPONENT = 'bots';

/** bots 插件当前代码期望的最新版数据库表结构版本号。 */
export const BOTS_SCHEMA_VERSION = 3;

/** sessions 表强类型行记录（JS 属性映射）。 */
export interface BotSessionRow {
  readonly id: string;                 /** 会话主键 ID */
  readonly botId: string;              /** 所属机器人配置 ID */
  readonly botName: string;            /** 所属机器人显示名称 */
  readonly workspace: string;          /** 绑定的授权工作区名称 */
  readonly model: string;              /** 本会话使用的模型标识 */
  readonly state: string;              /** 会话当前状态（idle/running/done/stopped/failed） */
  readonly steps: number;              /** 累计模型推理步数 */
  readonly reply: string;              /** 最近一轮最终回复或终止原因 */
  readonly transcriptJson: string;     /** 序列化后的完整会话消息轨迹 JSON */
  readonly metaJson: string;           /** 序列化后的插件扩展元数据 JSON */
  readonly kind: string;               /** 会话类型（front 前台对话 / background 后台任务） */
  readonly originSessionId: string;    /** 最初源会话 ID（非分叉会话为空串） */
  readonly forkFromNodeId: string;     /** 从源会话分叉时的锚点节点 ID */
  readonly taskId: string;             /** 可选关联任务 ID（未关联为空串） */
  readonly createdAt: number;          /** 会话创建毫秒时间戳 */
  readonly updatedAt: number;          /** 会话最近更新毫秒时间戳 */
}

/** messages 表强类型行记录（JS 属性映射）。 */
export interface BotMessageRow {
  readonly id: string;                 /** 消息主键 ID */
  readonly sessionId: string;          /** 所属会话 ID */
  readonly botId: string;              /** 处理消息的机器人 ID */
  readonly botName: string;            /** 处理消息的机器人名称 */
  readonly sender: string;             /** 消息发送方标识 */
  readonly workspace: string;          /** 本轮消息生效的工作区名称 */
  readonly text: string;               /** 用户入站消息文本 */
  readonly reply: string;              /** 机器人本轮最终回复文本 */
  readonly status: string;             /** 消息处理状态（pending/done/stopped/failed） */
  readonly toolRecordsJson: string;    /** 序列化后的工具调用记录 JSON */
  readonly turnNodeId: string;         /** 本轮完结可寻址分叉节点 ID（如 node_xxx） */
  readonly createdAt: number;          /** 消息创建毫秒时间戳 */
  readonly updatedAt: number;          /** 消息最近更新毫秒时间戳 */
}

/** 方言无关 sessions 仓储描述符（映射 JS 属性名与物理列名）。 */
export const botSessionsTable: DbTableSchema<BotSessionRow> = {
  tableName: 'sessions',                       /** 物理表名：会话主表 */
  columns: {                                   /** JS 属性名到物理数据库列名的字段映射表 */
    id: 'id',                                  /** 会话主键 ID 列 */
    botId: 'bot_id',                           /** 所属机器人配置 ID 列 */
    botName: 'bot_name',                       /** 所属机器人显示名称列 */
    workspace: 'workspace',                    /** 绑定授权工作区名称列 */
    model: 'model',                            /** 本会话使用模型标识列 */
    state: 'state',                            /** 会话当前运行状态列 */
    steps: 'steps',                            /** 累计模型推理步数列 */
    reply: 'reply',                            /** 最近一轮回复文本列 */
    transcriptJson: 'transcript_json',         /** 序列化消息轨迹 JSON 列 */
    metaJson: 'meta_json',                     /** 插件扩展元数据 JSON 列 */
    kind: 'kind',                              /** 会话类型列（front / background） */
    originSessionId: 'origin_session_id',      /** 最初源会话 ID 列 */
    forkFromNodeId: 'fork_from_node_id',       /** 分叉来源节点 ID 列 */
    taskId: 'task_id',                         /** 可选关联任务 ID 列 */
    createdAt: 'created_at',                   /** 会话创建毫秒时间戳列 */
    updatedAt: 'updated_at',                   /** 会话最近更新毫秒时间戳列 */
  },
};

/** 方言无关 messages 仓储描述符（映射 JS 属性名与物理列名）。 */
export const botMessagesTable: DbTableSchema<BotMessageRow> = {
  tableName: 'messages',                   /** 物理表名：消息明细表 */
  columns: {                               /** JS 属性名到物理数据库列名的字段映射表 */
    id: 'id',                                /** 消息主键 ID 列 */
    sessionId: 'session_id',                 /** 所属会话外键 ID 列 */
    botId: 'bot_id',                         /** 处理消息机器人 ID 列 */
    botName: 'bot_name',                     /** 处理消息机器人名称列 */
    sender: 'sender',                        /** 入站消息发送方标识列 */
    workspace: 'workspace',                  /** 本轮消息工作区名称列 */
    text: 'text',                            /** 用户入站消息正文列 */
    reply: 'reply',                          /** 机器人最终回复正文列 */
    status: 'status',                        /** 消息处理状态列 */
    toolRecordsJson: 'tool_records_json',    /** 工具调用明细 JSON 列 */
    turnNodeId: 'turn_node_id',              /** 本轮完结可寻址节点 ID 列 */
    createdAt: 'created_at',                 /** 消息创建毫秒时间戳列 */
    updatedAt: 'updated_at',                 /** 消息最近更新毫秒时间戳列 */
  },
};

/** SQLite 方言会话表 Drizzle ORM 定义（最新版表结构）。 */
export const botSessions = sqliteCore.sqliteTable('sessions', {
  id: sqliteCore.text('id').primaryKey(),                                         /** 会话主键 ID */
  botId: sqliteCore.text('bot_id').notNull(),                                     /** 所属机器人 ID */
  botName: sqliteCore.text('bot_name').notNull(),                                 /** 所属机器人名称 */
  workspace: sqliteCore.text('workspace').notNull(),                              /** 授权工作区名称 */
  model: sqliteCore.text('model').notNull(),                                      /** 使用的模型标识 */
  state: sqliteCore.text('state').notNull(),                                      /** 会话当前状态 */
  steps: sqliteCore.integer('steps').notNull(),                                   /** 累计推理步数 */
  reply: sqliteCore.text('reply').notNull(),                                      /** 最近一轮回复文本 */
  transcriptJson: sqliteCore.text('transcript_json').notNull(),                   /** 完整消息轨迹 JSON */
  metaJson: sqliteCore.text('meta_json').notNull().default('{}'),                 /** 插件扩展元数据 JSON */
  kind: sqliteCore.text('kind').notNull().default('front'),                       /** 会话类型 */
  originSessionId: sqliteCore.text('origin_session_id').notNull().default(''),    /** 最初源会话 ID */
  forkFromNodeId: sqliteCore.text('fork_from_node_id').notNull().default(''),     /** 分叉来源节点 ID */
  taskId: sqliteCore.text('task_id').notNull().default(''),                       /** 可选关联任务 ID */
  createdAt: sqliteCore.integer('created_at').notNull(),                          /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                          /** 更新毫秒时间戳 */
});

/** SQLite 方言消息表 Drizzle ORM 定义（最新版表结构）。 */
export const botMessages = sqliteCore.sqliteTable('messages', {
  id: sqliteCore.text('id').primaryKey(),                                 /** 消息主键 ID */
  sessionId: sqliteCore.text('session_id').notNull(),                     /** 所属会话 ID */
  botId: sqliteCore.text('bot_id').notNull(),                             /** 处理消息机器人 ID */
  botName: sqliteCore.text('bot_name').notNull(),                         /** 处理消息机器人名称 */
  sender: sqliteCore.text('sender').notNull(),                            /** 发送方标识 */
  workspace: sqliteCore.text('workspace').notNull(),                      /** 生效工作区名称 */
  text: sqliteCore.text('text').notNull(),                                /** 用户入站消息正文 */
  reply: sqliteCore.text('reply').notNull(),                              /** 机器人最终回复正文 */
  status: sqliteCore.text('status').notNull(),                            /** 消息处理状态 */
  toolRecordsJson: sqliteCore.text('tool_records_json').notNull(),        /** 工具调用明细 JSON */
  turnNodeId: sqliteCore.text('turn_node_id').notNull().default(''),      /** 本轮完结可寻址节点 ID */
  createdAt: sqliteCore.integer('created_at').notNull(),                  /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                  /** 更新毫秒时间戳 */
});

/** MySQL 方言会话表 Drizzle ORM 定义（VARCHAR(191) 主键 + BIGINT 毫秒时间戳，杜绝 TEXT PK 与 32 位溢出）。 */
export const botSessionsMysql = mysqlCore.mysqlTable('sessions', {
  id: mysqlCore.varchar('id', { length: 191 }).primaryKey(),                                         /** 会话主键 */
  botId: mysqlCore.varchar('bot_id', { length: 191 }).notNull(),                                     /** 机器人 ID */
  botName: mysqlCore.varchar('bot_name', { length: 255 }).notNull(),                                 /** 机器人名 */
  workspace: mysqlCore.varchar('workspace', { length: 191 }).notNull(),                              /** 工作区名 */
  model: mysqlCore.varchar('model', { length: 255 }).notNull(),                                      /** 模型标识 */
  state: mysqlCore.varchar('state', { length: 64 }).notNull(),                                       /** 运行状态 */
  steps: mysqlCore.int('steps').notNull(),                                                           /** 推理步数 */
  reply: mysqlCore.mediumtext('reply').notNull(),                                                    /** 最新回复 */
  transcriptJson: mysqlCore.longtext('transcript_json').notNull(),                                   /** 消息轨迹 */
  metaJson: mysqlCore.longtext('meta_json').notNull(),                                               /** 扩展元数据 */
  kind: mysqlCore.varchar('kind', { length: 32 }).notNull().default('front'),                        /** 会话类型 */
  originSessionId: mysqlCore.varchar('origin_session_id', { length: 191 }).notNull().default(''),    /** 源会话 ID */
  forkFromNodeId: mysqlCore.varchar('fork_from_node_id', { length: 191 }).notNull().default(''),     /** 分叉节点 */
  taskId: mysqlCore.varchar('task_id', { length: 191 }).notNull().default(''),                       /** 任务 ID */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),                           /** 创建时间 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),                           /** 更新时间 */
});

/** MySQL 方言消息表 Drizzle ORM 定义（最新版表结构）。 */
export const botMessagesMysql = mysqlCore.mysqlTable('messages', {
  id: mysqlCore.varchar('id', { length: 191 }).primaryKey(),                               /** 消息主键（VARCHAR 191） */
  sessionId: mysqlCore.varchar('session_id', { length: 191 }).notNull(),                   /** 所属会话 ID */
  botId: mysqlCore.varchar('bot_id', { length: 191 }).notNull(),                           /** 处理机器人 ID */
  botName: mysqlCore.varchar('bot_name', { length: 255 }).notNull(),                       /** 处理机器人名称 */
  sender: mysqlCore.varchar('sender', { length: 191 }).notNull(),                          /** 发送方标识 */
  workspace: mysqlCore.varchar('workspace', { length: 191 }).notNull(),                    /** 生效工作区名称 */
  text: mysqlCore.mediumtext('text').notNull(),                                            /** 入站消息正文 */
  reply: mysqlCore.mediumtext('reply').notNull(),                                          /** 最终回复正文 */
  status: mysqlCore.varchar('status', { length: 64 }).notNull(),                           /** 处理状态 */
  toolRecordsJson: mysqlCore.longtext('tool_records_json').notNull(),                      /** 工具记录 JSON */
  turnNodeId: mysqlCore.varchar('turn_node_id', { length: 191 }).notNull().default(''),    /** 本轮完结节点 ID */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),                 /** 创建毫秒时间戳 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),                 /** 更新毫秒时间戳 */
});

/** SQLite 方言最新版（v3）全量建表 DDL（包含分叉溯源列与 turn_node_id 列）。 */
const BOTS_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `sessions` (',
  '  `id` text PRIMARY KEY NOT NULL,',                    /** 会话主键 ID */
  '  `bot_id` text NOT NULL,',                            /** 所属机器人配置 ID */
  '  `bot_name` text NOT NULL,',                          /** 所属机器人显示名称 */
  '  `workspace` text NOT NULL,',                         /** 绑定授权工作区名称 */
  '  `model` text NOT NULL,',                             /** 本会话使用的模型标识 */
  '  `state` text NOT NULL,',                             /** 会话当前运行状态 */
  '  `steps` integer NOT NULL,',                          /** 累计模型推理步数 */
  '  `reply` text NOT NULL,',                             /** 最近一轮最终回复文本 */
  '  `transcript_json` text NOT NULL,',                   /** 序列化完整消息轨迹 JSON */
  "  `meta_json` text NOT NULL DEFAULT '{}',",            /** 插件扩展元数据 JSON */
  "  `kind` text NOT NULL DEFAULT 'front',",              /** 会话类型（front / background） */
  "  `origin_session_id` text NOT NULL DEFAULT '',",      /** 最初源会话 ID（非分叉为空） */
  "  `fork_from_node_id` text NOT NULL DEFAULT '',",      /** 分叉来源锚点节点 ID */
  "  `task_id` text NOT NULL DEFAULT '',",                /** 可选关联任务 ID（可为空） */
  '  `created_at` integer NOT NULL,',                     /** 会话创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL',                      /** 会话最近更新毫秒时间戳 */
  ');',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `messages` (',
  '  `id` text PRIMARY KEY NOT NULL,',                /** 消息主键 ID */
  '  `session_id` text NOT NULL,',                    /** 所属会话外键 ID */
  '  `bot_id` text NOT NULL,',                        /** 处理消息机器人 ID */
  '  `bot_name` text NOT NULL,',                      /** 处理消息机器人名称 */
  '  `sender` text NOT NULL,',                        /** 入站消息发送方标识 */
  '  `workspace` text NOT NULL,',                     /** 本轮消息生效工作区名 */
  '  `text` text NOT NULL,',                          /** 用户入站消息正文 */
  '  `reply` text NOT NULL,',                         /** 机器人本轮最终回复正文 */
  '  `status` text NOT NULL,',                        /** 消息处理状态 */
  '  `tool_records_json` text NOT NULL,',             /** 工具调用明细 JSON */
  "  `turn_node_id` text NOT NULL DEFAULT '',",       /** 本轮完结可寻址节点 ID */
  '  `created_at` integer NOT NULL,',                 /** 消息创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL',                  /** 消息最近更新毫秒时间戳 */
  ');',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_messages_session_id_updated_at` ON `messages` (`session_id`, `updated_at`);',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_messages_updated_at` ON `messages` (`updated_at`);',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_messages_turn_node_id` ON `messages` (`turn_node_id`);',
].join('\n');

/** MySQL 方言最新版（v3）全量建表 DDL（含分叉溯源列与 turn_node_id 列，无 TEXT PK）。 */
const BOTS_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `sessions` (',
  '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                    /** 会话主键 ID（VARCHAR 191） */
  '  `bot_id` VARCHAR(191) NOT NULL,',                            /** 所属机器人配置 ID */
  '  `bot_name` VARCHAR(255) NOT NULL,',                          /** 所属机器人显示名称 */
  '  `workspace` VARCHAR(191) NOT NULL,',                         /** 绑定授权工作区名称 */
  '  `model` VARCHAR(255) NOT NULL,',                             /** 本会话使用的模型标识 */
  '  `state` VARCHAR(64) NOT NULL,',                              /** 会话当前运行状态 */
  '  `steps` INT NOT NULL,',                                      /** 累计模型推理步数 */
  '  `reply` MEDIUMTEXT NOT NULL,',                               /** 最近一轮最终回复正文 */
  '  `transcript_json` LONGTEXT NOT NULL,',                       /** 序列化完整消息轨迹 JSON */
  '  `meta_json` LONGTEXT NOT NULL,',                             /** 插件扩展元数据 JSON */
  "  `kind` VARCHAR(32) NOT NULL DEFAULT 'front',",               /** 会话类型（front / background） */
  "  `origin_session_id` VARCHAR(191) NOT NULL DEFAULT '',",      /** 最初源会话 ID（非分叉为空） */
  "  `fork_from_node_id` VARCHAR(191) NOT NULL DEFAULT '',",      /** 分叉来源锚点节点 ID */
  "  `task_id` VARCHAR(191) NOT NULL DEFAULT '',",                /** 可选关联任务 ID（可为空） */
  '  `created_at` BIGINT NOT NULL,',                              /** 会话创建毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL',                               /** 会话最近更新毫秒时间戳 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `messages` (',
  '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                                     /** 消息主键 ID（VARCHAR 191） */
  '  `session_id` VARCHAR(191) NOT NULL,',                                         /** 所属会话外键 ID */
  '  `bot_id` VARCHAR(191) NOT NULL,',                                             /** 处理消息机器人 ID */
  '  `bot_name` VARCHAR(255) NOT NULL,',                                           /** 处理消息机器人名称 */
  '  `sender` VARCHAR(191) NOT NULL,',                                             /** 入站消息发送方标识 */
  '  `workspace` VARCHAR(191) NOT NULL,',                                          /** 本轮消息生效工作区名 */
  '  `text` MEDIUMTEXT NOT NULL,',                                                 /** 用户入站消息正文 */
  '  `reply` MEDIUMTEXT NOT NULL,',                                                /** 机器人本轮最终回复正文 */
  '  `status` VARCHAR(64) NOT NULL,',                                              /** 消息处理状态 */
  '  `tool_records_json` LONGTEXT NOT NULL,',                                      /** 工具调用明细 JSON */
  "  `turn_node_id` VARCHAR(191) NOT NULL DEFAULT '',",                            /** 本轮完结可寻址节点 ID */
  '  `created_at` BIGINT NOT NULL,',                                               /** 消息创建毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL,',                                               /** 消息最近更新毫秒时间戳 */
  '  INDEX `idx_messages_session_id` (`session_id`),',                             /** 按会话 ID 检索消息索引 */
  '  INDEX `idx_messages_session_id_updated_at` (`session_id`, `updated_at`),',    /** 按会话 ID 与更新时间组合索引 */
  '  INDEX `idx_messages_updated_at` (`updated_at`),',                             /** 按更新时间倒序查询索引 */
  '  INDEX `idx_messages_turn_node_id` (`turn_node_id`)',                          /** 按可寻址分叉节点检索索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
].join('\n');

/** bots 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const BOTS_LATEST_DDL: DialectSql = {
  sqlite: BOTS_SQLITE_LATEST,    /** SQLite 最新版 sessions + messages 建表 DDL */
  mysql: BOTS_MYSQL_LATEST,      /** MySQL 最新版 sessions + messages 建表 DDL */
};
