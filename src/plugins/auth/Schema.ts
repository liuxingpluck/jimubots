/**
 * auth 插件持久化表结构定义（Drizzle ORM SQLite + MySQL 双驱动模型 + 方言无关 DbTableSchema + 最新版 DDL）。
 * 严守 `#762` 零运行期在线升级铁律与 `#862/#863` 核心索引列 + `meta_json` 扩展列原则。
 */
import * as mysqlCore from 'drizzle-orm/mysql-core';
import * as sqliteCore from 'drizzle-orm/sqlite-core';
import type { DbTableSchema, DialectSql } from '../db/index.ts';

/** auth 插件在 schema_version 版本表中的组件主键名。 */
export const AUTH_SCHEMA_COMPONENT = 'auth';

/** auth 插件当前代码期望的最新版数据库表结构版本号。 */
export const AUTH_SCHEMA_VERSION = 1;

/** 允许创建与持久化的账号角色枚举。 */
export const USER_ROLES = ['boss_admin', 'member', 'guest'] as const;

/** 账号角色联合类型。 */
export type UserRole = (typeof USER_ROLES)[number];

/** 允许的账号启用状态枚举。 */
export const USER_STATUSES = ['active', 'disabled'] as const;

/** 账号启用状态联合类型。 */
export type UserStatus = (typeof USER_STATUSES)[number];

/** users 表强类型物理行记录（JS 属性映射）。 */
export interface UserRow {
  readonly id: string;                       /** 账号主键 ID（usr_xxx） */
  readonly username: string;                 /** 归一化小写登录用户名（全局唯一） */
  readonly displayName: string;              /** 界面展示名称 */
  readonly role: string;                     /** 账号角色（boss_admin / member / guest） */
  readonly passwordScrypt: string;           /** scrypt 密码哈希字符串（绝不对外透出） */
  readonly status: string;                   /** 账号状态（active / disabled） */
  readonly allowedWorkspacesJson: string;    /** 授权工作区白名单 JSON 数组 */
  readonly metaJson: string;                 /** 扩展元数据 JSON 对象 */
  readonly createdAt: number;                /** 账号创建毫秒时间戳 */
  readonly updatedAt: number;                /** 账号最近更新毫秒时间戳 */
}

/** auth_sessions 表强类型物理行记录（JS 属性映射）。 */
export interface AuthSessionRow {
  readonly tokenHash: string;     /** 会话令牌 SHA-256 十六进制摘要（主键，不落明文令牌） */
  readonly userId: string;        /** 关联账号主键 ID */
  readonly role: string;          /** 会话签发或同步时的账号角色 */
  readonly expiresAt: number;     /** 会话过期毫秒时间戳 */
  readonly createdAt: number;     /** 会话创建毫秒时间戳 */
  readonly lastUsedAt: number;    /** 会话最近使用毫秒时间戳 */
  readonly userAgent: string;     /** 登录客户端 User-Agent 摘要 */
}

/** 方言无关 users 仓储描述符（映射 JS 属性名与物理列名）。 */
export const usersTable: DbTableSchema<UserRow> = {
  tableName: 'users',                                     /** 物理表名：账号主表 */
  columns: {                                              /** JS 属性名到物理数据库列名的映射表 */
    id: 'id',                                             /** 账号主键 ID 列 */
    username: 'username',                                 /** 归一化登录用户名列 */
    displayName: 'display_name',                          /** 账号展示名称列 */
    role: 'role',                                         /** 账号角色列 */
    passwordScrypt: 'password_scrypt',                    /** scrypt 密码哈希列 */
    status: 'status',                                     /** 账号状态列 */
    allowedWorkspacesJson: 'allowed_workspaces_json',     /** 授权工作区白名单 JSON 列 */
    metaJson: 'meta_json',                                /** 扩展元数据 JSON 列 */
    createdAt: 'created_at',                              /** 创建毫秒时间戳列 */
    updatedAt: 'updated_at',                              /** 更新毫秒时间戳列 */
  },
};

/** 方言无关 auth_sessions 仓储描述符（映射 JS 属性名与物理列名）。 */
export const authSessionsTable: DbTableSchema<AuthSessionRow> = {
  tableName: 'auth_sessions',            /** 物理表名：登录会话表 */
  columns: {                             /** JS 属性名到物理数据库列名的映射表 */
    tokenHash: 'token_hash',             /** 会话令牌 SHA-256 摘要主键列 */
    userId: 'user_id',                   /** 所属用户主键 ID 列 */
    role: 'role',                        /** 会话角色快照列 */
    expiresAt: 'expires_at',             /** 会话过期毫秒时间戳列 */
    createdAt: 'created_at',             /** 会话创建毫秒时间戳列 */
    lastUsedAt: 'last_used_at',          /** 会话最近活跃毫秒时间戳列 */
    userAgent: 'user_agent',             /** 登录端 User-Agent 描述列 */
  },
};

/** SQLite 方言 users 表 Drizzle ORM 定义（最新版 v1 表结构）。 */
export const users = sqliteCore.sqliteTable('users', {
  id: sqliteCore.text('id').primaryKey(),                                                       /** 账号主键 ID */
  username: sqliteCore.text('username').notNull().unique(),                                     /** 唯一登录用户名 */
  displayName: sqliteCore.text('display_name').notNull().default(''),                           /** 账号显示名称 */
  role: sqliteCore.text('role').notNull().default('member'),                                    /** 账号角色 */
  passwordScrypt: sqliteCore.text('password_scrypt').notNull(),                                 /** scrypt 密码哈希 */
  status: sqliteCore.text('status').notNull().default('active'),                                /** 账号启用状态 */
  allowedWorkspacesJson: sqliteCore.text('allowed_workspaces_json').notNull().default('[]'),    /** 授权工作区 JSON */
  metaJson: sqliteCore.text('meta_json').notNull().default('{}'),                               /** 扩展元数据 JSON */
  createdAt: sqliteCore.integer('created_at').notNull(),                                        /** 创建毫秒时间戳 */
  updatedAt: sqliteCore.integer('updated_at').notNull(),                                        /** 更新毫秒时间戳 */
});

/** SQLite 方言 auth_sessions 表 Drizzle ORM 定义（最新版 v1 表结构）。 */
export const authSessions = sqliteCore.sqliteTable('auth_sessions', {
  tokenHash: sqliteCore.text('token_hash').primaryKey(),               /** 会话令牌 SHA-256 摘要 */
  userId: sqliteCore.text('user_id').notNull(),                        /** 关联账号 ID */
  role: sqliteCore.text('role').notNull(),                             /** 账号角色 */
  expiresAt: sqliteCore.integer('expires_at').notNull(),               /** 过期毫秒时间戳 */
  createdAt: sqliteCore.integer('created_at').notNull(),               /** 创建毫秒时间戳 */
  lastUsedAt: sqliteCore.integer('last_used_at').notNull(),            /** 最近活跃毫秒时间戳 */
  userAgent: sqliteCore.text('user_agent').notNull().default(''),      /** 登录端 User-Agent */
});

/** MySQL 方言 users 表 Drizzle ORM 定义（VARCHAR 主键/唯一列 + BIGINT 毫秒时间戳）。 */
export const usersMysql = mysqlCore.mysqlTable('users', {
  id: mysqlCore.varchar('id', { length: 191 }).primaryKey(),                                /** 账号主键 ID */
  username: mysqlCore.varchar('username', { length: 64 }).notNull().unique(),               /** 唯一登录用户名 */
  displayName: mysqlCore.varchar('display_name', { length: 128 }).notNull().default(''),    /** 账号显示名称 */
  role: mysqlCore.varchar('role', { length: 32 }).notNull().default('member'),              /** 账号角色 */
  passwordScrypt: mysqlCore.varchar('password_scrypt', { length: 255 }).notNull(),          /** scrypt 密码哈希 */
  status: mysqlCore.varchar('status', { length: 32 }).notNull().default('active'),          /** 账号启用状态 */
  allowedWorkspacesJson: mysqlCore.longtext('allowed_workspaces_json').notNull(),           /** 授权工作区 JSON */
  metaJson: mysqlCore.longtext('meta_json').notNull(),                                      /** 扩展元数据 JSON */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),                  /** 创建毫秒时间戳 */
  updatedAt: mysqlCore.bigint('updated_at', { mode: 'number' }).notNull(),                  /** 更新毫秒时间戳 */
});

/** MySQL 方言 auth_sessions 表 Drizzle ORM 定义（VARCHAR(64) 摘要主键 + BIGINT 毫秒时间戳）。 */
export const authSessionsMysql = mysqlCore.mysqlTable('auth_sessions', {
  tokenHash: mysqlCore.varchar('token_hash', { length: 64 }).primaryKey(),              /** 会话令牌 SHA-256 摘要 */
  userId: mysqlCore.varchar('user_id', { length: 191 }).notNull(),                      /** 关联账号 ID */
  role: mysqlCore.varchar('role', { length: 32 }).notNull(),                            /** 账号角色 */
  expiresAt: mysqlCore.bigint('expires_at', { mode: 'number' }).notNull(),              /** 过期毫秒时间戳 */
  createdAt: mysqlCore.bigint('created_at', { mode: 'number' }).notNull(),              /** 创建毫秒时间戳 */
  lastUsedAt: mysqlCore.bigint('last_used_at', { mode: 'number' }).notNull(),           /** 最近活跃毫秒时间戳 */
  userAgent: mysqlCore.varchar('user_agent', { length: 512 }).notNull().default(''),    /** 登录端 User-Agent */
});

/** SQLite 方言最新版（v1）全量建表与索引 DDL（严守 `#762` 零运行期 ALTER TABLE）。 */
const AUTH_SQLITE_LATEST = [
  'CREATE TABLE IF NOT EXISTS `users` (',                                 /** 创建账号主表 */
  '  `id` text PRIMARY KEY NOT NULL,',                                    /** 账号主键 ID */
  '  `username` text NOT NULL UNIQUE,',                                   /** 归一化登录用户名（唯一） */
  "  `display_name` text NOT NULL DEFAULT '',",                           /** 账号显示名称 */
  "  `role` text NOT NULL DEFAULT 'member',",                             /** 账号角色 */
  '  `password_scrypt` text NOT NULL,',                                   /** scrypt 密码哈希 */
  "  `status` text NOT NULL DEFAULT 'active',",                           /** 账号启用状态 */
  "  `allowed_workspaces_json` text NOT NULL DEFAULT '[]',",              /** 授权工作区白名单 JSON */
  "  `meta_json` text NOT NULL DEFAULT '{}',",                            /** 扩展元数据 JSON */
  '  `created_at` integer NOT NULL,',                                     /** 创建毫秒时间戳 */
  '  `updated_at` integer NOT NULL',                                      /** 更新毫秒时间戳 */
  ');',                                                                   /** users 表定义结束 */
  '--> statement-breakpoint',                                             /** 语句断点分隔符 */
  'CREATE UNIQUE INDEX IF NOT EXISTS `idx_users_username`',               /** 用户名唯一索引头部 */
  '  ON `users` (`username`);',                                           /** 用户名唯一索引列 */
  '--> statement-breakpoint',                                             /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_users_role_status`',                   /** 角色与状态联合索引头部 */
  '  ON `users` (`role`, `status`);',                                     /** 角色与状态联合索引列 */
  '--> statement-breakpoint',                                             /** 语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `auth_sessions` (',                         /** 创建登录会话表 */
  '  `token_hash` text PRIMARY KEY NOT NULL,',                            /** 会话令牌 SHA-256 摘要主键 */
  '  `user_id` text NOT NULL,',                                           /** 关联账号主键 ID */
  '  `role` text NOT NULL,',                                              /** 账号角色 */
  '  `expires_at` integer NOT NULL,',                                     /** 会话过期毫秒时间戳 */
  '  `created_at` integer NOT NULL,',                                     /** 会话创建毫秒时间戳 */
  '  `last_used_at` integer NOT NULL,',                                   /** 最近使用毫秒时间戳 */
  "  `user_agent` text NOT NULL DEFAULT ''",                              /** 登录端 User-Agent */
  ');',                                                                   /** auth_sessions 表定义结束 */
  '--> statement-breakpoint',                                             /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_auth_sessions_user`',                  /** 会话所属用户索引头部 */
  '  ON `auth_sessions` (`user_id`);',                                    /** 会话所属用户索引列 */
  '--> statement-breakpoint',                                             /** 语句断点分隔符 */
  'CREATE INDEX IF NOT EXISTS `idx_auth_sessions_expires`',               /** 会话过期清理索引头部 */
  '  ON `auth_sessions` (`expires_at`);',                                 /** 会话过期清理索引列 */
].join('\n');

/** MySQL 方言最新版（v1）全量建表与索引 DDL（禁 TEXT 主键、禁 32 位时间戳溢出）。 */
const AUTH_MYSQL_LATEST = [
  'CREATE TABLE IF NOT EXISTS `users` (',                                 /** 创建账号主表 */
  '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                            /** 账号主键 ID */
  '  `username` VARCHAR(64) NOT NULL,',                                   /** 归一化登录用户名 */
  "  `display_name` VARCHAR(128) NOT NULL DEFAULT '',",                   /** 账号显示名称 */
  "  `role` VARCHAR(32) NOT NULL DEFAULT 'member',",                      /** 账号角色 */
  '  `password_scrypt` VARCHAR(255) NOT NULL,',                           /** scrypt 密码哈希 */
  "  `status` VARCHAR(32) NOT NULL DEFAULT 'active',",                    /** 账号启用状态 */
  '  `allowed_workspaces_json` LONGTEXT NOT NULL,',                       /** 授权工作区白名单 JSON */
  '  `meta_json` LONGTEXT NOT NULL,',                                     /** 扩展元数据 JSON */
  '  `created_at` BIGINT NOT NULL,',                                      /** 创建毫秒时间戳 */
  '  `updated_at` BIGINT NOT NULL,',                                      /** 更新毫秒时间戳 */
  '  UNIQUE INDEX `idx_users_username` (`username`),',                    /** 用户名唯一索引 */
  '  INDEX `idx_users_role_status` (`role`, `status`)',                   /** 角色与状态联合索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                             /** users 表定义结束 */
  '--> statement-breakpoint',                                             /** 语句断点分隔符 */
  'CREATE TABLE IF NOT EXISTS `auth_sessions` (',                         /** 创建登录会话表 */
  '  `token_hash` VARCHAR(64) NOT NULL PRIMARY KEY,',                     /** 会话令牌 SHA-256 摘要主键 */
  '  `user_id` VARCHAR(191) NOT NULL,',                                   /** 关联账号主键 ID */
  '  `role` VARCHAR(32) NOT NULL,',                                       /** 账号角色 */
  '  `expires_at` BIGINT NOT NULL,',                                      /** 会话过期毫秒时间戳 */
  '  `created_at` BIGINT NOT NULL,',                                      /** 会话创建毫秒时间戳 */
  '  `last_used_at` BIGINT NOT NULL,',                                    /** 最近使用毫秒时间戳 */
  "  `user_agent` VARCHAR(512) NOT NULL DEFAULT '',",                     /** 登录端 User-Agent */
  '  INDEX `idx_auth_sessions_user` (`user_id`),',                        /** 会话所属用户索引 */
  '  INDEX `idx_auth_sessions_expires` (`expires_at`)',                   /** 会话过期清理索引 */
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',                             /** auth_sessions 表定义结束 */
].join('\n');

/** auth 插件最新版表结构跨方言初始化 DDL（仅用于全新空库首次建表，不含任何在线升级语句）。 */
export const AUTH_LATEST_DDL: DialectSql = {
  sqlite: AUTH_SQLITE_LATEST,    /** SQLite 最新版 auth 建表 DDL */
  mysql: AUTH_MYSQL_LATEST,      /** MySQL 最新版 auth 建表 DDL */
};
