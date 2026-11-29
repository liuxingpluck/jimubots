/**
 * relay 插件持久化表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 `#762` 数据库铁律：业务代码只保留最新版表结构（v1），严禁运行期在线升级或 ALTER TABLE。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** relay 插件在 schema_version 版本表中的组件主键名。 */
export const RELAY_SCHEMA_COMPONENT = 'relay';

/** relay 插件当前代码期望的最新版数据库表结构版本号。 */
export const RELAY_SCHEMA_VERSION = 1;

/** 远端协同节点在线状态枚举（online 在线 / stale 租约过期失联 / offline 主动下线）。 */
export const RELAY_WORKER_STATUSES = ['online', 'stale', 'offline'] as const;

/** 远端协同节点在线状态联合类型。 */
export type RelayWorkerStatus = (typeof RELAY_WORKER_STATUSES)[number];

/** 协同消息流向枚举（inbound 业务入站投递 / peer 跨中控点对点直发 / outbound 出站投递）。 */
export const RELAY_MESSAGE_DIRECTIONS = ['inbound', 'peer', 'outbound'] as const;

/** 协同消息流向联合类型。 */
export type RelayMessageDirection = (typeof RELAY_MESSAGE_DIRECTIONS)[number];

/** 协同消息处理状态枚举（pending 待消费 / replied 已回执 / closed 批量连带关闭）。 */
export const RELAY_MESSAGE_STATES = ['pending', 'replied', 'closed'] as const;

/** 协同消息处理状态联合类型。 */
export type RelayMessageState = (typeof RELAY_MESSAGE_STATES)[number];

/** relay_workers 表强类型物理行记录（JS 属性映射）。 */
export interface RelayWorkerRow {
  readonly workerId: string;           /** 远端协同节点唯一主键（如 HanXin-130 / HaJiMi-132） */
  readonly displayName: string;        /** 节点展示名称 */
  readonly endpoint: string;           /** 节点可选回调地址（纯轮询模式为空串） */
  readonly capabilities: string;       /** 节点能力标签 JSON 数组字符串 */
  readonly status: string;             /** 节点状态（online | stale | offline） */
  readonly leaseTtlMs: number;         /** 租约有效期毫秒数 */
  readonly lastHeartbeatAt: number;    /** 最近一次心跳或注册毫秒时间戳 */
  readonly registeredAt: number;       /** 首次注册毫秒时间戳 */
  readonly updatedAt: number;          /** 最近记录更新毫秒时间戳 */
}

/** relay_messages 表强类型物理行记录（JS 属性映射）。 */
export interface RelayMessageRow {
  readonly id: number;                        /** 全局单调递增整数消息主键 */
  readonly direction: string;                 /** 消息流向（inbound | peer | outbound） */
  readonly fromWorker: string;                /** 发送方节点或来源标识 */
  readonly toWorker: string;                  /** 目标消费节点 ID */
  readonly sessionId: string | null;          /** 关联会话 ID（可空） */
  readonly originSessionId: string | null;    /** 跨机 Session Fork 源会话 ID（可空） */
  readonly forkFromNodeId: string | null;     /** 跨机 Session Fork 锚点 turnNodeId（可空） */
  readonly taskId: string | null;             /** 可选关联任务 ID（可空） */
  readonly hopCount: number;                  /** 跨节点转发跳数（默认 0，maxHops=1 硬防环） */
  readonly state: string;                     /** 消息状态（pending | replied | closed） */
  readonly text: string;                      /** 经 SEC-02 脱敏的消息正文 */
  readonly replyText: string | null;          /** 经 SEC-02 脱敏的回执正文（可空） */
  readonly attachments: string;               /** 经 SEC-03/SEC-05 校验的附件清单 JSON 数组 */
  readonly createdAt: number;                 /** 入队毫秒时间戳 */
  readonly repliedAt: number | null;          /** 回执或关闭毫秒时间戳（可空） */
}

/** 方言无关 relay_workers 仓储描述符（映射 JS 字段名与物理列名）。 */
export const relayWorkersTable: DbTableSchema<RelayWorkerRow> = {
  tableName: 'relay_workers',                /** 物理表名：远端协同节点登记与租约表 */
  columns: {                                 /** JS 属性名到物理数据库列名的字段映射表 */
    workerId: 'worker_id',                   /** 远端节点主键列 */
    displayName: 'display_name',             /** 节点展示名列 */
    endpoint: 'endpoint',                    /** 回调端点地址列 */
    capabilities: 'capabilities',            /** 能力标签 JSON 列 */
    status: 'status',                        /** 在线租约状态列 */
    leaseTtlMs: 'lease_ttl_ms',              /** 租约 TTL 毫秒数列 */
    lastHeartbeatAt: 'last_heartbeat_at',    /** 最近心跳毫秒时间戳列 */
    registeredAt: 'registered_at',           /** 首次注册毫秒时间戳列 */
    updatedAt: 'updated_at',                 /** 最近更新毫秒时间戳列 */
  },
};

/** 方言无关 relay_messages 仓储描述符（映射 JS 字段名与物理列名）。 */
export const relayMessagesTable: DbTableSchema<RelayMessageRow> = {
  tableName: 'relay_messages',                  /** 物理表名：远端协同收件箱与直发消息表 */
  columns: {                                    /** JS 属性名到物理数据库列名的字段映射表 */
    id: 'id',                                   /** 单调递增整数主键列 */
    direction: 'direction',                     /** 消息流向列 */
    fromWorker: 'from_worker',                  /** 发送方标识列 */
    toWorker: 'to_worker',                      /** 目标消费节点列 */
    sessionId: 'session_id',                    /** 关联会话 ID 列（可空） */
    originSessionId: 'origin_session_id',       /** Fork 源会话 ID 列（可空） */
    forkFromNodeId: 'fork_from_node_id',        /** Fork 锚点节点 ID 列（可空） */
    taskId: 'task_id',                          /** 可选关联任务 ID 列（可空） */
    hopCount: 'hop_count',                      /** 转发跳数列 */
    state: 'state',                             /** 处理状态列 */
    text: 'text',                               /** 脱敏消息正文列 */
    replyText: 'reply_text',                    /** 脱敏回执正文列（可空） */
    attachments: 'attachments',                 /** 安全附件元数据 JSON 列 */
    createdAt: 'created_at',                    /** 入队毫秒时间戳列 */
    repliedAt: 'replied_at',                    /** 回执关闭毫秒时间戳列（可空） */
  },
};

/** SQLite 方言 relay_workers 表 Drizzle ORM 定义（最新版表结构）。 */
export const relayWorkers = sqliteCore.sqliteTable('relay_workers', {
  workerId: sqliteCore.text('worker_id').primaryKey(),                       /** 协同节点唯一主键 */
  displayName: sqliteCore.text('display_name').notNull(),                    /** 节点展示名 */
  endpoint: sqliteCore.text('endpoint').notNull().default(''),               /** 可选节点回调地址 */
  capabilities: sqliteCore.text('capabilities').notNull().default('[]'),     /** 能力数组 JSON */
  status: sqliteCore.text('status').notNull().default('online'),             /** 在线态（online|stale|offline） */
  leaseTtlMs: sqliteCore.integer('lease_ttl_ms').notNull(),                  /** 租约 TTL 毫秒数 */
  lastHeartbeatAt: sqliteCore.integer('last_heartbeat_at').notNull(),        /** 最近心跳时间戳 */
  registeredAt: sqliteCore.integer('registered_at').notNull(),               /** 注册时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                     /** 更新时间戳 */
});

/** SQLite 方言 relay_messages 表 Drizzle ORM 定义（最新版表结构）。 */
export const relayMessages = sqliteCore.sqliteTable('relay_messages', {
  id: sqliteCore.integer('id').primaryKey(),                                 /** 序列整数主键 */
  direction: sqliteCore.text('direction').notNull(),                         /** 消息流向 */
  fromWorker: sqliteCore.text('from_worker').notNull(),                      /** 发送方标识 */
  toWorker: sqliteCore.text('to_worker').notNull(),                          /** 目标消费节点 ID */
  sessionId: sqliteCore.text('session_id'),                                  /** 关联会话 ID（可空） */
  originSessionId: sqliteCore.text('origin_session_id'),                     /** Fork 源会话 ID（可空） */
  forkFromNodeId: sqliteCore.text('fork_from_node_id'),                      /** Fork 锚点节点 ID（可空） */
  taskId: sqliteCore.text('task_id'),                                        /** 关联任务 ID（可空） */
  hopCount: sqliteCore.integer('hop_count').notNull().default(0),            /** 转发跳数 */
  state: sqliteCore.text('state').notNull().default('pending'),              /** 状态（pending|replied|closed） */
  text: sqliteCore.text('text').notNull(),                                   /** 脱敏消息正文 */
  replyText: sqliteCore.text('reply_text'),                                  /** 脱敏回执正文（可空） */
  attachments: sqliteCore.text('attachments').notNull().default('[]'),       /** 附件清单 JSON */
  createdAt: sqliteCore.integer('created_at').notNull(),                     /** 入队时间戳 */
  repliedAt: sqliteCore.integer('replied_at'),                               /** 回执关闭时间戳（可空） */
});

/** MySQL 方言 relay_workers 表 Drizzle ORM 定义（VARCHAR(191) 主键 + BIGINT 毫秒时间戳）。 */
export const relayWorkersMysql = mysqlCore.mysqlTable('relay_workers', {
  workerId: mysqlCore.varchar('worker_id', { length: 191 }).primaryKey(),          /** 协同节点唯一主键 */
  displayName: mysqlCore.varchar('display_name', { length: 255 }).notNull(),       /** 节点展示名 */
  endpoint: mysqlCore.varchar('endpoint', { length: 512 }).notNull(),              /** 节点回调端点 */
  capabilities: mysqlCore.mediumtext('capabilities').notNull(),                    /** 能力数组 JSON */
  status: mysqlCore.varchar('status', { length: 32 }).notNull(),                   /** 节点在线状态 */
  leaseTtlMs: mysqlCore.bigint('lease_ttl_ms', { mode: 'number' }).notNull(),      /** 租约 TTL 毫秒数 */
  lastHeartbeatAt: mysqlCore.bigint('last_heartbeat_at', { mode: 'number' }).notNull(),
  /** 最近心跳时间戳 */
  registeredAt: mysqlCore.bigint('registered_at', { mode: 'number' }).notNull(),
  /** 注册时间戳 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),         /** 更新时间戳 */
});

/** MySQL 方言 relay_messages 表 Drizzle ORM 定义（BIGINT 主键 + LONGTEXT 正文与附件）。 */
export const relayMessagesMysql = mysqlCore.mysqlTable('relay_messages', {
  id: mysqlCore.bigint('id', { mode: 'number' }).primaryKey(),                    /** 序列整数主键 */
  direction: mysqlCore.varchar('direction', { length: 32 }).notNull(),            /** 消息流向 */
  fromWorker: mysqlCore.varchar('from_worker', { length: 191 }).notNull(),        /** 发送方标识 */
  toWorker: mysqlCore.varchar('to_worker', { length: 191 }).notNull(),            /** 目标节点 ID */
  sessionId: mysqlCore.varchar('session_id', { length: 191 }),                    /** 关联会话 ID（可空） */
  originSessionId: mysqlCore.varchar('origin_session_id', { length: 191 }),       /** Fork 源会话 ID（可空） */
  forkFromNodeId: mysqlCore.varchar('fork_from_node_id', { length: 191 }),        /** Fork 锚点 ID（可空） */
  taskId: mysqlCore.varchar('task_id', { length: 191 }),                          /** 关联任务 ID（可空） */
  hopCount: mysqlCore.int('hop_count').notNull().default(0),                      /** 转发跳数 */
  state: mysqlCore.varchar('state', { length: 32 }).notNull().default('pending'),
  /** 处理状态 */
  text: mysqlCore.longtext('text').notNull(),                                     /** 脱敏消息正文 */
  replyText: mysqlCore.longtext('reply_text'),                                    /** 脱敏回执正文（可空） */
  attachments: mysqlCore.longtext('attachments').notNull(),                       /** 附件清单 JSON */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),        /** 入队时间戳 */
  repliedAt: mysqlCore.bigint('replied_at', { mode: 'number' }),                  /** 回执时间戳（可空） */
});

/** SQLite 方言最新版（v1）全量建表与索引 DDL（严守 `#762` 零运行期 ALTER TABLE）。 */
const RELAY_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `relay_workers` (',                  /** 创建远端协同节点表 */
  '  `worker_id` text PRIMARY KEY NOT NULL,',                      /** 远端节点唯一主键 */
  '  `display_name` text NOT NULL,',                               /** 节点展示名 */
  "  `endpoint` text NOT NULL DEFAULT '',",                        /** 可选回调端点地址 */
  "  `capabilities` text NOT NULL DEFAULT '[]',",                  /** 节点能力列表 JSON */
  "  `status` text NOT NULL DEFAULT 'online',",                    /** 节点在线状态 */
  '  `lease_ttl_ms` integer NOT NULL,',                            /** 租约有效期毫秒数 */
  '  `last_heartbeat_at` integer NOT NULL,',                       /** 最近心跳毫秒时间戳 */
  '  `registered_at` integer NOT NULL,',                           /** 注册毫秒时间戳 */
  '  `updated_at` integer NOT NULL',                               /** 最近更新毫秒时间戳 */
  ');',                                                            /** relay_workers 建表结束 */
  '--> statement-breakpoint',                                      /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_relay_workers_status_hb`',      /** 创建节点状态心跳索引头 */
  '  ON `relay_workers` (`status`, `last_heartbeat_at`);',         /** 加速 Lease TTL 扫描 */
  '--> statement-breakpoint',                                      /** 语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `relay_messages` (',                 /** 创建协同收件与直发表 */
  '  `id` integer PRIMARY KEY NOT NULL,',                          /** 单调递增整数主键 */
  '  `direction` text NOT NULL,',                                  /** 消息流向（inbound|peer|outbound） */
  '  `from_worker` text NOT NULL,',                                /** 发送方标识 */
  '  `to_worker` text NOT NULL,',                                  /** 目标消费节点 ID */
  '  `session_id` text,',                                          /** 关联会话 ID（可空） */
  '  `origin_session_id` text,',                                   /** Fork 源会话 ID（可空） */
  '  `fork_from_node_id` text,',                                   /** Fork 锚点节点 ID（可空） */
  '  `task_id` text,',                                             /** 可选关联任务 ID（可空） */
  '  `hop_count` integer NOT NULL DEFAULT 0,',                     /** 转发跳数（防环计数） */
  "  `state` text NOT NULL DEFAULT 'pending',",                    /** 状态（pending|replied|closed） */
  '  `text` text NOT NULL,',                                       /** 脱敏消息正文 */
  '  `reply_text` text,',                                          /** 脱敏回执正文（可空） */
  "  `attachments` text NOT NULL DEFAULT '[]',",                   /** 附件清单 JSON 数组 */
  '  `created_at` integer NOT NULL,',                              /** 入队毫秒时间戳 */
  '  `replied_at` integer',                                        /** 回执或关单毫秒时间戳（可空） */
  ');',                                                            /** relay_messages 建表结束 */
  '--> statement-breakpoint',                                      /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_relay_messages_inbox`',         /** 创建收件箱联合索引头 */
  '  ON `relay_messages` (`to_worker`, `state`, `id`);',           /** 加速按节点与状态拉取队列 */
  '--> statement-breakpoint',                                      /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_relay_messages_session`',       /** 创建会话关联索引头 */
  '  ON `relay_messages` (`session_id`, `id`);',                   /** 加速按会话回查消息 */
].join('\n');

/** MySQL 方言最新版（v1）全量建表与索引 DDL（禁 TEXT 主键、禁 32 位时间戳溢出）。 */
const RELAY_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `relay_workers` (',                             /** 创建 MySQL 协同节点表 */
  '  `worker_id` VARCHAR(191) NOT NULL PRIMARY KEY,',                         /** 远端节点唯一主键 */
  '  `display_name` VARCHAR(255) NOT NULL,',                                  /** 节点展示名 */
  "  `endpoint` VARCHAR(512) NOT NULL DEFAULT '',",                           /** 可选回调端点地址 */
  '  `capabilities` MEDIUMTEXT NOT NULL,',                                    /** 节点能力列表 JSON */
  "  `status` VARCHAR(32) NOT NULL DEFAULT 'online',",                        /** 节点在线状态 */
  '  `lease_ttl_ms` BIGINT NOT NULL,',                                        /** 租约有效期毫秒数 */
  '  `last_heartbeat_at` BIGINT NOT NULL,',                                   /** 最近心跳毫秒时间戳 */
  '  `registered_at` BIGINT NOT NULL,',                                       /** 注册毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL,',                                          /** 最近更新毫秒时间戳 */
  '  INDEX `idx_relay_workers_status_hb` (`status`, `last_heartbeat_at`)',    /** Lease 扫描联合索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                 /** InnoDB + utf8mb4 字符集 */
  '--> statement-breakpoint',                                                 /** 语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `relay_messages` (',                            /** 创建 MySQL 协同消息表 */
  '  `id` BIGINT NOT NULL PRIMARY KEY,',                                      /** 单调递增整数主键 */
  '  `direction` VARCHAR(32) NOT NULL,',                                      /** 消息流向 */
  '  `from_worker` VARCHAR(191) NOT NULL,',                                   /** 发送方标识 */
  '  `to_worker` VARCHAR(191) NOT NULL,',                                     /** 目标消费节点 ID */
  '  `session_id` VARCHAR(191) NULL,',                                        /** 关联会话 ID（可空） */
  '  `origin_session_id` VARCHAR(191) NULL,',                                 /** Fork 源会话 ID（可空） */
  '  `fork_from_node_id` VARCHAR(191) NULL,',                                 /** Fork 锚点 ID（可空） */
  '  `task_id` VARCHAR(191) NULL,',                                           /** 关联任务 ID（可空） */
  '  `hop_count` INT NOT NULL DEFAULT 0,',                                    /** 转发跳数 */
  "  `state` VARCHAR(32) NOT NULL DEFAULT 'pending',",                        /** 处理状态 */
  '  `text` LONGTEXT NOT NULL,',                                              /** 脱敏消息正文 */
  '  `reply_text` LONGTEXT NULL,',                                            /** 脱敏回执正文（可空） */
  '  `attachments` LONGTEXT NOT NULL,',                                       /** 安全附件清单 JSON */
  '  `created_at` BIGINT NOT NULL,',                                          /** 入队毫秒时间戳 */
  '  `replied_at` BIGINT NULL,',                                              /** 回执关闭时间戳（可空） */
  '  INDEX `idx_relay_messages_inbox` (`to_worker`, `state`, `id`),',         /** 收件箱拉取索引 */
  '  INDEX `idx_relay_messages_session` (`session_id`, `id`)',                /** 会话回查索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                 /** InnoDB + utf8mb4 字符集 */
].join('\n');

/** relay 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const RELAY_LATEST_DDL: DialectSql = {
  sqlite: RELAY_SQLITE_LATEST,    /** SQLite 最新版 relay_workers + relay_messages DDL */
  mysql: RELAY_MYSQL_LATEST,      /** MySQL 最新版 relay_workers + relay_messages DDL */
};
