/**
 * 会话持久化 FIFO 队列（`session_queue`）表结构定义（方言无关 `DbTableSchema` + SQLite/MySQL 最新版 DDL）。
 * 严守 `#762` 数据库铁律：以独立 schema 组件 `session_queue@1` 登记版本，绝不改动 `BOTS_SCHEMA_VERSION = 3`。
 */
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** session_queue 在 schema_version 版本表中的独立组件主键名。 */
export const SESSION_QUEUE_SCHEMA_COMPONENT = 'session_queue';

/** session_queue 当前代码期望的最新版数据库表结构版本号。 */
export const SESSION_QUEUE_SCHEMA_VERSION = 1;

/** session_queue 表强类型行记录（JS 属性映射）。 */
export interface SessionQueueRow {
  readonly id: number;             /** 单调递增主键（同会话严格 FIFO 序） */
  readonly sessionId: string;      /** 目标会话唯一 ID */
  readonly claimKey: string;       /** 全局唯一幂等认领键（≤191 字符） */
  readonly kind: string;           /** 队列项类型（user / result / stop） */
  readonly status: string;         /** 队列项状态（pending / processing / done / dead / cancelled） */
  readonly attempts: number;       /** 已被认领执行次数（防崩溃毒丸） */
  readonly messageId: string;      /** 预分配的 messages 表主键 ID（stop 项为空串） */
  readonly payloadJson: string;    /** 序列化执行入参 JSON（终态统一清空为 '{}'） */
  readonly originJson: string;     /** 序列化来源快照 JSON（回话渠道/气泡/子会话信息） */
  readonly outcomeJson: string;    /** 序列化终态结果摘要 JSON */
  readonly returnTo: string;       /** 终态时自动回传结果的父会话 ID（无则为空串） */
  readonly observedAt: number;     /** 系统首次观测该消息的毫秒时间戳（stop 截断基准） */
  readonly createdAt: number;      /** 入队落库毫秒时间戳 */
  readonly updatedAt: number;      /** 最近状态变更毫秒时间戳 */
}

/** 方言无关 session_queue 仓储描述符（映射 JS 属性名与物理列名）。 */
export const sessionQueueTable: DbTableSchema<SessionQueueRow> = {
  tableName: 'session_queue',           /** 物理表名：会话持久化 FIFO 队列表 */
  columns: {                            /** JS 属性名到物理数据库列名的映射表 */
    id: 'id',                           /** 单调递增主键列 */
    sessionId: 'session_id',            /** 目标会话 ID 列 */
    claimKey: 'claim_key',              /** 全局唯一幂等键列 */
    kind: 'kind',                       /** 队列项类型列 */
    status: 'status',                   /** 队列项状态列 */
    attempts: 'attempts',               /** 认领次数列 */
    messageId: 'message_id',            /** 预分配消息 ID 列 */
    payloadJson: 'payload_json',        /** 执行入参 JSON 列 */
    originJson: 'origin_json',          /** 来源快照 JSON 列 */
    outcomeJson: 'outcome_json',        /** 终态结果 JSON 列 */
    returnTo: 'return_to',              /** 回传父会话 ID 列 */
    observedAt: 'observed_at',          /** 首次观测毫秒时间戳列 */
    createdAt: 'created_at',            /** 入队毫秒时间戳列 */
    updatedAt: 'updated_at',            /** 最近更新毫秒时间戳列 */
  },
};

/** SQLite 方言最新版（v1）session_queue 建表与索引 DDL。 */
const SESSION_QUEUE_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `session_queue` (',
  '  `id` integer PRIMARY KEY NOT NULL,',
  '  `session_id` text NOT NULL,',
  '  `claim_key` text NOT NULL,',
  '  `kind` text NOT NULL,',
  "  `status` text NOT NULL DEFAULT 'pending',",
  '  `attempts` integer NOT NULL DEFAULT 0,',
  "  `message_id` text NOT NULL DEFAULT '',",
  "  `payload_json` text NOT NULL DEFAULT '{}',",
  "  `origin_json` text NOT NULL DEFAULT '{}',",
  "  `outcome_json` text NOT NULL DEFAULT '{}',",
  "  `return_to` text NOT NULL DEFAULT '',",
  '  `observed_at` integer NOT NULL,',
  '  `created_at` integer NOT NULL,',
  '  `updated_at` integer NOT NULL',
  ');',
  '--> statement-breakpoint',
  'CREATE UNIQUE INDEX IF NOT EXISTS `uq_session_queue_claim_key` ON `session_queue` (`claim_key`);',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_session_queue_drain` ON `session_queue` (`session_id`, `status`, `id`);',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_session_queue_kind` ON `session_queue` (`session_id`, `kind`, `id`);',
  '--> statement-breakpoint',
  'CREATE INDEX IF NOT EXISTS `idx_session_queue_status` ON `session_queue` (`status`, `id`);',
].join('\n');

/** MySQL 方言最新版（v1）session_queue 建表与索引 DDL（VARCHAR(191) 键 + BIGINT 毫秒时间戳）。 */
const SESSION_QUEUE_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `session_queue` (',
  '  `id` BIGINT NOT NULL PRIMARY KEY,',
  '  `session_id` VARCHAR(191) NOT NULL,',
  '  `claim_key` VARCHAR(191) NOT NULL,',
  '  `kind` VARCHAR(16) NOT NULL,',
  "  `status` VARCHAR(16) NOT NULL DEFAULT 'pending',",
  '  `attempts` INT NOT NULL DEFAULT 0,',
  "  `message_id` VARCHAR(64) NOT NULL DEFAULT '',",
  '  `payload_json` LONGTEXT NOT NULL,',
  '  `origin_json` MEDIUMTEXT NOT NULL,',
  '  `outcome_json` LONGTEXT NOT NULL,',
  "  `return_to` VARCHAR(191) NOT NULL DEFAULT '',",
  '  `observed_at` BIGINT NOT NULL,',
  '  `created_at` BIGINT NOT NULL,',
  '  `updated_at` BIGINT NOT NULL,',
  '  UNIQUE KEY `uq_session_queue_claim_key` (`claim_key`),',
  '  INDEX `idx_session_queue_drain` (`session_id`, `status`, `id`),',
  '  INDEX `idx_session_queue_kind` (`session_id`, `kind`, `id`),',
  '  INDEX `idx_session_queue_status` (`status`, `id`)',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
].join('\n');

/** session_queue 跨方言最新版建表 DDL。 */
export const SESSION_QUEUE_LATEST_DDL: DialectSql = {
  sqlite: SESSION_QUEUE_SQLITE_LATEST,    /** SQLite 建表与索引语句 */
  mysql: SESSION_QUEUE_MYSQL_LATEST,      /** MySQL 建表与索引语句 */
};
