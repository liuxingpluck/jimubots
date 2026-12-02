/**
 * db 插件底座表结构定义（Drizzle ORM 多方言模型 + 方言无关 DbTableSchema）：
 * 1. `schema_version`：#762 数据库版本守卫表（component 主键、version 整数版本、updated_at 毫秒时间戳）；
 * 2. `db_migrations`：底层迁移账本表（保留供显式登记连续迁移的底层校验使用）。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql, SchemaVersionRow } from './drivers/DbDriver.ts';

/** 方言无关 schema_version 表结构描述符（业务启动版本校验与独立迁移脚本共用）。 */
export const schemaVersionTable: DbTableSchema<SchemaVersionRow> = {
  tableName: 'schema_version',    /** 物理表名：全局组件表结构版本记录表 */
  columns: {                      /** JS 属性名到数据库物理列名的映射表 */
    component: 'component',       /** 组件或业务插件唯一名称列（主键） */
    version: 'version',           /** 当前数据库已生效版本号列（整数） */
    updatedAt: 'updated_at',      /** 版本写入或迁移完成的毫秒时间戳列 */
  },
};

/** SQLite 方言 schema_version 表 Drizzle ORM 定义。 */
export const schemaVersions = sqliteCore.sqliteTable('schema_version', {
  component: sqliteCore.text('component').primaryKey(),     /** 组件或插件名主键（如 bots） */
  version: sqliteCore.integer('version').notNull(),         /** 已确认生效的整数版本号 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),    /** 最近写入或升级毫秒时间戳 */
});

/** MySQL 方言 schema_version 表 Drizzle ORM 定义（VARCHAR(191) 主键 + BIGINT 时间戳）。 */
export const schemaVersionsMysql = mysqlCore.mysqlTable('schema_version', {
  component: mysqlCore.varchar('component', { length: 191 }).primaryKey(),    /** 组件或插件名主键（VARCHAR 191） */
  version: mysqlCore.int('version').notNull(),                                /** 已确认生效的整数版本号 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),    /** 最近写入或升级毫秒时间戳 */
});

/** SQLite 方言 schema_version 建表 DDL。 */
const SCHEMA_VERSION_SQLITE_DDL = [
  'CREATE TABLE IF NOT EXISTS `schema_version` (',
  '  `component` text PRIMARY KEY NOT NULL,',    /** 组件或业务插件唯一主键名 */
  '  `version` integer NOT NULL,',               /** 已确认生效的整数版本号 */
  '  `updated_at` integer NOT NULL',             /** 版本写入或迁移完成毫秒时间戳 */
  ');',
].join('\n');

/** MySQL 方言 schema_version 建表 DDL（禁 TEXT 主键、禁 32 位 INT 时间戳）。 */
const SCHEMA_VERSION_MYSQL_DDL = [
  'CREATE TABLE IF NOT EXISTS `schema_version` (',
  '  `component` VARCHAR(191) NOT NULL PRIMARY KEY,',    /** 组件或业务插件唯一主键名 */
  '  `version` INT NOT NULL,',                           /** 已确认生效的整数版本号 */
  '  `updated_at` BIGINT NOT NULL',                      /** 版本写入或迁移完成毫秒时间戳 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
].join('\n');

/** schema_version 极简版本表跨方言建表 DDL（兼顾 SQLite 与 MySQL）。 */
export const SCHEMA_VERSION_DDL: DialectSql = {
  sqlite: SCHEMA_VERSION_SQLITE_DDL,    /** SQLite 方言建表 SQL */
  mysql: SCHEMA_VERSION_MYSQL_DDL,      /** MySQL 方言建表 SQL */
};

/** 已提交的底层迁移账本表，版本号在各插件命名空间内独立连续递增。 */
export const dbMigrations = sqliteCore.sqliteTable(
  'db_migrations',
  {
    plugin: sqliteCore.text('plugin').notNull(),              /** 所属业务插件名列 */
    version: sqliteCore.integer('version').notNull(),         /** 迁移递增整数版本号列 */
    hash: sqliteCore.text('hash').notNull(),                  /** 规范化迁移 SQL 的 SHA-256 摘要列 */
    appliedAt: sqliteCore.integer('applied_at').notNull(),    /** 迁移落账毫秒时间戳列 */
  },
  (row) => [sqliteCore.primaryKey({ columns: [row.plugin, row.version] })],
);
