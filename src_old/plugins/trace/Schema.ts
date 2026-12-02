/**
 * trace 插件持久化表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 `#762` 数据库铁律：业务代码只保留最新版表结构（v1），严禁运行期在线升级或 ALTER TABLE。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** trace 插件在 schema_version 版本表中的组件主键名。 */
export const TRACE_SCHEMA_COMPONENT = 'trace';

/** trace 插件当前代码期望的最新版数据库表结构版本号。 */
export const TRACE_SCHEMA_VERSION = 1;

/** context_blobs 表强类型行记录（按内容 SHA-256 去重存放完整快照或提示词）。 */
export interface ContextBlobRow {
  readonly hash: string;         /** 快照内容 SHA-256 哈希主键 */
  readonly content: string;      /** 经 SEC-02 脱敏后的完整快照正文 */
  readonly byteLen: number;      /** 快照内容 UTF-8 字节长度 */
  readonly createdAt: number;    /** 首次落库毫秒时间戳 */
}

/** trace_events 表强类型行记录（按全局单调递增 seq 记录全量内外部事件）。 */
export interface TraceEventRow {
  readonly seq: number;                 /** 全局单调递增事件序号主键 */
  readonly sessionId: string | null;    /** 关联会话 ID（全局事件可为 null） */
  readonly eventName: string;           /** 事件名称（如 session/before-model） */
  readonly kind: string;                /** 事件分类标识（如 dispatch / context-fit） */
  readonly source: string;              /** 触发来源位置或模块函数名 */
  readonly factsJson: string;           /** 经 SEC-02 脱敏后的关键运行变量 JSON */
  readonly changedKeysJson: string;     /** 相比同会话历史发生变化的变量键数组 JSON */
  readonly blobHash: string | null;     /** 关联 context_blobs 的快照哈希（无快照为 null） */
  readonly createdAt: number;           /** 事件入库毫秒时间戳 */
}

/** 方言无关 context_blobs 仓储描述符（映射 JS 字段名与物理列名）。 */
export const contextBlobsTable: DbTableSchema<ContextBlobRow> = {
  tableName: 'context_blobs',     /** 物理表名：内容寻址快照去重表 */
  columns: {                      /** JS 属性名到数据库物理列名的映射表 */
    hash: 'hash',                 /** 内容 SHA-256 哈希主键列 */
    content: 'content',           /** 脱敏后快照正文列 */
    byteLen: 'byte_len',          /** UTF-8 字节长度列 */
    createdAt: 'created_at',      /** 首次创建毫秒时间戳列 */
  },
};

/** 方言无关 trace_events 仓储描述符（映射 JS 字段名与物理列名）。 */
export const traceEventsTable: DbTableSchema<TraceEventRow> = {
  tableName: 'trace_events',               /** 物理表名：全量事件轨迹表 */
  columns: {                               /** JS 属性名到数据库物理列名的映射表 */
    seq: 'seq',                              /** 全局单调递增事件序号主键列 */
    sessionId: 'session_id',                 /** 关联会话 ID 列（可空） */
    eventName: 'event_name',                 /** 事件名称列 */
    kind: 'kind',                            /** 事件分类标识列 */
    source: 'source',                        /** 触发来源列 */
    factsJson: 'facts_json',                 /** 脱敏后关键变量 JSON 列 */
    changedKeysJson: 'changed_keys_json',    /** 变化变量键名数组 JSON 列 */
    blobHash: 'blob_hash',                   /** 关联快照哈希外键列（可空） */
    createdAt: 'created_at',                 /** 入库毫秒时间戳列 */
  },
};

/** SQLite 方言 context_blobs 表 Drizzle ORM 定义（最新版表结构）。 */
export const contextBlobs = sqliteCore.sqliteTable('context_blobs', {
  hash: sqliteCore.text('hash').primaryKey(),               /** 快照内容 SHA-256 哈希主键 */
  content: sqliteCore.text('content').notNull(),            /** 脱敏后完整快照正文 */
  byteLen: sqliteCore.integer('byte_len').notNull(),        /** UTF-8 字节长度 */
  createdAt: sqliteCore.integer('created_at').notNull(),    /** 首次落库毫秒时间戳 */
});

/** SQLite 方言 trace_events 表 Drizzle ORM 定义（最新版表结构）。 */
export const traceEvents = sqliteCore.sqliteTable('trace_events', {
  seq: sqliteCore.integer('seq').primaryKey(),                        /** 全局单调递增序号主键 */
  sessionId: sqliteCore.text('session_id'),                           /** 关联会话 ID（可空） */
  eventName: sqliteCore.text('event_name').notNull(),                 /** 事件名 */
  kind: sqliteCore.text('kind').notNull(),                            /** 事件分类 */
  source: sqliteCore.text('source').notNull(),                        /** 事件来源 */
  factsJson: sqliteCore.text('facts_json').notNull(),                 /** 脱敏关键变量 JSON */
  changedKeysJson: sqliteCore.text('changed_keys_json').notNull(),    /** 变化键列表 JSON */
  blobHash: sqliteCore.text('blob_hash'),                             /** 关联快照哈希（可空） */
  createdAt: sqliteCore.integer('created_at').notNull(),              /** 落库毫秒时间戳 */
});

/** MySQL 方言 context_blobs 表 Drizzle ORM 定义（VARCHAR(191) 主键 + LONGTEXT 正文）。 */
export const contextBlobsMysql = mysqlCore.mysqlTable('context_blobs', {
  hash: mysqlCore.varchar('hash', { length: 191 }).primaryKey(),               /** 内容 SHA-256 主键 */
  content: mysqlCore.longtext('content').notNull(),                            /** 脱敏后完整快照正文 */
  byteLen: mysqlCore.int('byte_len').notNull(),                                /** UTF-8 字节长度 */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),     /** 首次落库毫秒时间戳 */
});

/** MySQL 方言 trace_events 表 Drizzle ORM 定义（BIGINT seq 主键 + LONGTEXT 变量字段）。 */
export const traceEventsMysql = mysqlCore.mysqlTable('trace_events', {
  seq: mysqlCore.bigint('seq', { mode: 'number' }).primaryKey(),               /** 全局递增序号主键 */
  sessionId: mysqlCore.varchar('session_id', { length: 191 }),                 /** 关联会话 ID（可空） */
  eventName: mysqlCore.varchar('event_name', { length: 191 }).notNull(),       /** 事件名称 */
  kind: mysqlCore.varchar('kind', { length: 64 }).notNull(),                   /** 事件分类 */
  source: mysqlCore.varchar('source', { length: 255 }).notNull(),              /** 触发来源 */
  factsJson: mysqlCore.longtext('facts_json').notNull(),                       /** 脱敏关键变量 JSON */
  changedKeysJson: mysqlCore.mediumtext('changed_keys_json').notNull(),        /** 变化键列表 JSON */
  blobHash: mysqlCore.varchar('blob_hash', { length: 191 }),                   /** 关联快照哈希（可空） */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),     /** 落库毫秒时间戳 */
});

/** SQLite 方言最新版（v1）全量建表与索引 DDL。 */
const TRACE_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `context_blobs` (',
  '  `hash` text PRIMARY KEY NOT NULL,',
  '  `content` text NOT NULL,',
  '  `byte_len` integer NOT NULL,',
  '  `created_at` integer NOT NULL',
  ');',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `trace_events` (',
  '  `seq` integer PRIMARY KEY NOT NULL,',
  '  `session_id` text,',
  '  `event_name` text NOT NULL,',
  '  `kind` text NOT NULL,',
  '  `source` text NOT NULL,',
  '  `facts_json` text NOT NULL,',
  '  `changed_keys_json` text NOT NULL,',
  '  `blob_hash` text,',
  '  `created_at` integer NOT NULL',
  ');',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_trace_events_session_seq` ON `trace_events` (`session_id`, `seq`);',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_trace_events_event_name` ON `trace_events` (`event_name`, `seq`);',
].join('\n');

/** MySQL 方言最新版（v1）全量建表与索引 DDL（禁 TEXT 主键、禁 32 位时间戳溢出）。 */
const TRACE_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `context_blobs` (',
  '  `hash` VARCHAR(191) NOT NULL PRIMARY KEY,',
  '  `content` LONGTEXT NOT NULL,',
  '  `byte_len` INT NOT NULL,',
  '  `created_at` BIGINT NOT NULL',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `trace_events` (',
  '  `seq` BIGINT NOT NULL PRIMARY KEY,',
  '  `session_id` VARCHAR(191) NULL,',
  '  `event_name` VARCHAR(191) NOT NULL,',
  '  `kind` VARCHAR(64) NOT NULL,',
  '  `source` VARCHAR(255) NOT NULL,',
  '  `facts_json` LONGTEXT NOT NULL,',
  '  `changed_keys_json` MEDIUMTEXT NOT NULL,',
  '  `blob_hash` VARCHAR(191) NULL,',
  '  `created_at` BIGINT NOT NULL,',
  '  INDEX `idx_trace_events_session_seq` (`session_id`, `seq`),',
  '  INDEX `idx_trace_events_event_name` (`event_name`, `seq`)',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
].join('\n');

/** trace 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const TRACE_LATEST_DDL: DialectSql = {
  sqlite: TRACE_SQLITE_LATEST,    /** SQLite 最新版 context_blobs + trace_events 建表 DDL */
  mysql: TRACE_MYSQL_LATEST,      /** MySQL 最新版 context_blobs + trace_events 建表 DDL */
};
