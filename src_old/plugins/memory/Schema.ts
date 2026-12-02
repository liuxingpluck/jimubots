/**
 * memory 插件持久化表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 `#762` 数据库铁律：业务代码只保留最新版表结构（v1），严禁运行期在线升级或 ALTER TABLE。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** memory 插件在 schema_version 版本表中的组件主键名。 */
export const MEMORY_SCHEMA_COMPONENT = 'memory';

/** memory 插件当前代码期望的最新版数据库表结构版本号。 */
export const MEMORY_SCHEMA_VERSION = 1;

/** 记忆文档生命周期状态（有效激活 / 已逻辑失效）。 */
export type MemoryDocStatus = 'active' | 'invalidated';

/** memory_docs 表强类型行记录（JS 属性映射）。 */
export interface MemoryDocRow {
  readonly docId: string;                        /** 记忆文档显式归档主键（如 proj/jimubots/arch-v2） */
  readonly scope: string;                        /** 隔离域标识（global / workspace:<name> / bot:<id> / session:<id>） */
  readonly title: string;                        /** 记忆文档标题 */
  readonly content: string;                      /** 经 SEC-02 脱敏后的记忆正文内容 */
  readonly tags: string;                         /** 标签列表 JSON 字符串数组 */
  readonly source: string;                       /** 记忆来源标识 */
  readonly status: MemoryDocStatus;              /** 文档当前状态（active 或 invalidated） */
  readonly version: number;                      /** 递增整数版本号（每次 put 覆写 +1） */
  readonly metadata: string;                     /** 经 SEC-02 脱敏后的扩展元数据 JSON 对象 */
  readonly invalidatedReason: string | null;     /** 逻辑失效原因说明（未失效为 null） */
  readonly createdAt: number;                    /** 首次入库毫秒时间戳 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
  readonly invalidatedAt: number | null;         /** 逻辑失效毫秒时间戳（未失效为 null） */
}

/** memory_doc_tags 精准标签索引表强类型行记录（JS 属性映射）。 */
export interface MemoryDocTagRow {
  readonly docId: string;        /** 关联记忆文档主键 */
  readonly tag: string;          /** 归一化后的单个标签字符串 */
  readonly scope: string;        /** 冗余存储隔离域便于按域联合检索 */
  readonly updatedAt: number;    /** 最近写入毫秒时间戳 */
}

/** 方言无关 memory_docs 仓储描述符（映射 JS 字段名与物理列名）。 */
export const memoryDocsTable: DbTableSchema<MemoryDocRow> = {
  tableName: 'memory_docs',                   /** 物理表名：轻量记忆文档主表 */
  columns: {                                  /** JS 属性名到物理数据库列名的字段映射表 */
    docId: 'doc_id',                            /** 显式归档主键列 */
    scope: 'scope',                             /** 隔离域标识列 */
    title: 'title',                             /** 文档标题列 */
    content: 'content',                         /** 脱敏正文内容列 */
    tags: 'tags',                               /** 标签数组 JSON 列 */
    source: 'source',                           /** 来源标识列 */
    status: 'status',                           /** 文档激活/失效状态列 */
    version: 'version',                         /** 递增版本号列 */
    metadata: 'metadata',                       /** 脱敏扩展元数据 JSON 列 */
    invalidatedReason: 'invalidated_reason',    /** 逻辑失效原因列（可空） */
    createdAt: 'created_at',                    /** 创建毫秒时间戳列 */
    updatedAt: 'updated_at',                    /** 更新毫秒时间戳列 */
    invalidatedAt: 'invalidated_at',            /** 失效毫秒时间戳列（可空） */
  },
};

/** 方言无关 memory_doc_tags 仓储描述符（映射 JS 字段名与物理列名）。 */
export const memoryDocTagsTable: DbTableSchema<MemoryDocTagRow> = {
  tableName: 'memory_doc_tags',    /** 物理表名：记忆标签精准关联索引表 */
  columns: {                       /** JS 属性名到物理数据库列名的字段映射表 */
    docId: 'doc_id',               /** 关联文档主键列 */
    tag: 'tag',                    /** 标签值列 */
    scope: 'scope',                /** 所属隔离域列 */
    updatedAt: 'updated_at',       /** 更新毫秒时间戳列 */
  },
};

/** SQLite 方言 memory_docs 表 Drizzle ORM 定义（最新版表结构）。 */
export const memoryDocs = sqliteCore.sqliteTable('memory_docs', {
  docId: sqliteCore.text('doc_id').primaryKey(),                         /** 记忆文档主键字符串 */
  scope: sqliteCore.text('scope').notNull().default('global'),           /** 隔离域（默认 global） */
  title: sqliteCore.text('title').notNull().default(''),                 /** 文档标题 */
  content: sqliteCore.text('content').notNull(),                         /** 记忆正文 */
  tags: sqliteCore.text('tags').notNull().default('[]'),                 /** 标签数组 JSON */
  source: sqliteCore.text('source').notNull().default(''),               /** 来源标识 */
  status: sqliteCore.text('status').notNull().default('active'),         /** 生命周期状态 */
  version: sqliteCore.integer('version').notNull().default(1),           /** 递增版本号 */
  metadata: sqliteCore.text('metadata').notNull().default('{}'),         /** 扩展元数据 JSON */
  invalidatedReason: sqliteCore.text('invalidated_reason'),              /** 失效原因（可空） */
  createdAt: sqliteCore.integer('created_at').notNull(),                 /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                 /** 更新毫秒时间戳 */
  invalidatedAt: sqliteCore.integer('invalidated_at'),                   /** 失效毫秒时间戳（可空） */
});

/** SQLite 方言 memory_doc_tags 表 Drizzle ORM 定义（联合主键防重复标签）。 */
export const memoryDocTags = sqliteCore.sqliteTable(
  'memory_doc_tags',
  {
    docId: sqliteCore.text('doc_id').notNull(),               /** 关联文档主键 */
    tag: sqliteCore.text('tag').notNull(),                    /** 归一化标签字符串 */
    scope: sqliteCore.text('scope').notNull(),                /** 所属隔离域 */
    updatedAt: sqliteCore.integer('updated_at').notNull(),    /** 写入毫秒时间戳 */
  },
  (row) => [sqliteCore.primaryKey({ columns: [row.docId, row.tag] })],
);

/** MySQL 方言 memory_docs 表 Drizzle ORM 定义（VARCHAR(191) 主键 + BIGINT 毫秒时间戳 + LONGTEXT 正文）。 */
export const memoryDocsMysql = mysqlCore.mysqlTable('memory_docs', {
  docId: mysqlCore.varchar('doc_id', { length: 191 }).primaryKey(),           /** 记忆文档主键 */
  scope: mysqlCore.varchar('scope', { length: 191 }).notNull(),               /** 隔离域标识 */
  title: mysqlCore.text('title').notNull(),                                   /** 文档标题 */
  content: mysqlCore.longtext('content').notNull(),                           /** 记忆正文 */
  tags: mysqlCore.mediumtext('tags').notNull(),                               /** 标签 JSON 数组 */
  source: mysqlCore.varchar('source', { length: 255 }).notNull(),             /** 来源标识 */
  status: mysqlCore.varchar('status', { length: 32 }).notNull(),              /** 状态枚举 */
  version: mysqlCore.int('version').notNull(),                                /** 递增版本号 */
  metadata: mysqlCore.longtext('metadata').notNull(),                         /** 扩展元数据 JSON */
  invalidatedReason: mysqlCore.text('invalidated_reason'),                    /** 失效原因（可空） */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),    /** 创建毫秒时间戳 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),    /** 更新毫秒时间戳 */
  invalidatedAt: mysqlCore.bigint('invalidated_at', { mode: 'number' }),      /** 失效时间戳（可空） */
});

/** MySQL 方言 memory_doc_tags 表 Drizzle ORM 定义（联合主键防重复标签）。 */
export const memoryDocTagsMysql = mysqlCore.mysqlTable(
  'memory_doc_tags',
  {
    docId: mysqlCore.varchar('doc_id', { length: 191 }).notNull(),              /** 关联文档主键 */
    tag: mysqlCore.varchar('tag', { length: 191 }).notNull(),                   /** 归一化标签字符串 */
    scope: mysqlCore.varchar('scope', { length: 191 }).notNull(),               /** 所属隔离域 */
    updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),    /** 写入毫秒时间戳 */
  },
  (row) => [mysqlCore.primaryKey({ columns: [row.docId, row.tag] })],
);

/** SQLite 方言最新版（v1）全量建表、Tag 精准索引及 FTS5 全文虚表 DDL。 */
const MEMORY_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `memory_docs` (',                     /** 创建记忆文档主表 */
  '  `doc_id` text PRIMARY KEY NOT NULL,',                          /** 记忆文档显式归档主键 */
  "  `scope` text NOT NULL DEFAULT 'global',",                      /** 隔离域标识（默认 global） */
  "  `title` text NOT NULL DEFAULT '',",                            /** 文档标题 */
  '  `content` text NOT NULL,',                                     /** 经 SEC-02 脱敏的记忆正文 */
  "  `tags` text NOT NULL DEFAULT '[]',",                           /** 标签数组 JSON 文本 */
  "  `source` text NOT NULL DEFAULT '',",                           /** 记忆来源标识 */
  "  `status` text NOT NULL DEFAULT 'active',",                     /** 文档状态（active / invalidated） */
  '  `version` integer NOT NULL DEFAULT 1,',                        /** 递增整数版本号 */
  "  `metadata` text NOT NULL DEFAULT '{}',",                       /** 脱敏后的元数据 JSON 对象 */
  '  `invalidated_reason` text,',                                   /** 逻辑失效原因说明（可空） */
  '  `created_at` integer NOT NULL,',                               /** 创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL,',                               /** 最近更新毫秒时间戳 */
  '  `invalidated_at` integer',                                     /** 逻辑失效毫秒时间戳（可空） */
  ');',                                                             /** memory_docs 建表语句结束 */
  '--> statement-breakpoint',                                       /** Drizzle 多语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_memory_docs_scope_status`',      /** 创建 scope+status 组合索引头 */
  '  ON `memory_docs` (`scope`, `status`, `updated_at`);',          /** 按隔离域与状态加速排序查询 */
  '--> statement-breakpoint',                                       /** Drizzle 多语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_memory_docs_status_updated`',    /** 创建全局状态组合索引头 */
  '  ON `memory_docs` (`status`, `updated_at`);',                   /** 按状态与最近更新时间加速查询 */
  '--> statement-breakpoint',                                       /** Drizzle 多语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `memory_doc_tags` (',                 /** 创建精准标签索引关联表 */
  '  `doc_id` text NOT NULL,',                                      /** 关联记忆文档主键 */
  '  `tag` text NOT NULL,',                                         /** 归一化标签字符串 */
  '  `scope` text NOT NULL,',                                       /** 冗余隔离域字段 */
  '  `updated_at` integer NOT NULL,',                               /** 写入毫秒时间戳 */
  '  PRIMARY KEY (`doc_id`, `tag`)',                                /** 文档主键与标签联合主键 */
  ');',                                                             /** memory_doc_tags 建表语句结束 */
  '--> statement-breakpoint',                                       /** Drizzle 多语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_memory_doc_tags_tag`',           /** 创建标签反查索引头 */
  '  ON `memory_doc_tags` (`tag`, `doc_id`);',                      /** 按单个标签精准反查文档主键 */
  '--> statement-breakpoint',                                       /** Drizzle 多语句断点分隔符 */
  'CREATE VIRTUAL TABLE IF NOT EXISTS `memory_docs_fts`',           /** 创建 SQLite FTS5 全文检索引擎虚表 */
  '  USING fts5(',                                                  /** 启用 SQLite FTS5 扩展引擎 */
  '    `doc_id`,',                                                  /** 文档主键索引列 */
  '    `title_tokens`,',                                            /** 中英文分词后标题索引列 */
  '    `content_tokens`,',                                          /** 中英文分词后正文索引列 */
  '    `tags_tokens`,',                                             /** 中英文分词后标签索引列 */
  "    tokenize = 'unicode61'",                                     /** 使用 unicode61 通用词元分词器 */
  '  );',                                                           /** FTS5 虚表建表语句结束 */
].join('\n');

/** MySQL 方言最新版（v1）全量建表与索引 DDL（禁 TEXT 主键、禁 32 位时间戳溢出、分离无 FTS5）。 */
const MEMORY_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `memory_docs` (',                                   /** 创建 MySQL 记忆文档主表 */
  '  `doc_id` VARCHAR(191) NOT NULL PRIMARY KEY,',                                /** 记忆文档主键（VARCHAR 191） */
  "  `scope` VARCHAR(191) NOT NULL DEFAULT 'global',",                            /** 隔离域标识 */
  '  `title` TEXT NOT NULL,',                                                     /** 文档标题 */
  '  `content` LONGTEXT NOT NULL,',                                               /** 脱敏记忆正文（LONGTEXT） */
  '  `tags` MEDIUMTEXT NOT NULL,',                                                /** 标签数组 JSON 文本 */
  "  `source` VARCHAR(255) NOT NULL DEFAULT '',",                                 /** 记忆来源标识 */
  "  `status` VARCHAR(32) NOT NULL DEFAULT 'active',",                            /** 文档状态枚举 */
  '  `version` INT NOT NULL DEFAULT 1,',                                          /** 递增整数版本号 */
  '  `metadata` LONGTEXT NOT NULL,',                                              /** 脱敏元数据 JSON（LONGTEXT） */
  '  `invalidated_reason` TEXT NULL,',                                            /** 逻辑失效原因说明（可空） */
  '  `created_at` BIGINT NOT NULL,',                                              /** 创建毫秒时间戳（64 位） */
  '  `updated_at` BIGINT NOT NULL,',                                              /** 更新毫秒时间戳（64 位） */
  '  `invalidated_at` BIGINT NULL,',                                              /** 失效毫秒时间戳（可空 64 位） */
  '  INDEX `idx_memory_docs_scope_status` (`scope`, `status`, `updated_at`),',    /** 隔离域与状态索引 */
  '  INDEX `idx_memory_docs_status_updated` (`status`, `updated_at`)',            /** 全局状态与更新时间索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                     /** InnoDB + utf8mb4 字符集 */
  '--> statement-breakpoint',                                                     /** Drizzle 多语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `memory_doc_tags` (',                               /** 创建 MySQL 精准标签索引表 */
  '  `doc_id` VARCHAR(191) NOT NULL,',                                            /** 关联记忆文档主键 */
  '  `tag` VARCHAR(191) NOT NULL,',                                               /** 归一化标签字符串 */
  '  `scope` VARCHAR(191) NOT NULL,',                                             /** 冗余隔离域字段 */
  '  `updated_at` BIGINT NOT NULL,',                                              /** 写入毫秒时间戳（64 位） */
  '  PRIMARY KEY (`doc_id`, `tag`),',                                             /** 文档主键与标签联合主键 */
  '  INDEX `idx_memory_doc_tags_tag` (`tag`, `doc_id`)',                          /** 按标签反查文档主键索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                                     /** InnoDB + utf8mb4 字符集 */
].join('\n');

/** memory 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const MEMORY_LATEST_DDL: DialectSql = {
  sqlite: MEMORY_SQLITE_LATEST,    /** SQLite 最新版 memory_docs + memory_doc_tags + FTS5 DDL */
  mysql: MEMORY_MYSQL_LATEST,      /** MySQL 最新版 memory_docs + memory_doc_tags DDL */
};
