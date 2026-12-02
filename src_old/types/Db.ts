/**
 * 数据库底座插件（`db`）跨插件纯类型契约（零运行时代码）：
 * 供所有数据库消费插件以 `import type` 引用方言无关表结构、事务会话与迁移账本接口。
 */

/** 支持的数据库方言标识。 */
export type DbDialect = 'sqlite' | 'mysql';

/** 跨方言 DDL / 迁移 SQL 定义：支持通用字符串、按方言映射对象或方言推导函数。 */
export type DialectSql =
  | string
  | {
      readonly sqlite: string;    /** SQLite 方言 DDL 或迁移 SQL */
      readonly mysql?: string;    /** 可选 MySQL 方言 DDL 或迁移 SQL */
    }
  | ((dialect: DbDialect) => string);

/** 单个插件提交的一条迁移定义。 */
export interface MigrationEntry {
  readonly version: number;    /** 从 1 开始连续递增的迁移版本号 */
  readonly sql: DialectSql;    /** 迁移 DDL 文本或方言映射 */
}

/** 已落账的迁移历史记录。 */
export interface MigrationRecord {
  readonly plugin: string;       /** 所属业务插件名 */
  readonly version: number;      /** 已落账版本号 */
  readonly hash: string;         /** 规范化 SQL 的 SHA-256 防篡改摘要 */
  readonly appliedAt: number;    /** 落账毫秒时间戳 */
}

/** schema_version 表持久化行结构（记录各组件当前生效的数据库表结构版本）。 */
export interface SchemaVersionRow {
  readonly component: string;    /** 组件或业务插件唯一名称（主键，如 bots） */
  readonly version: number;      /** 当前数据库已生效的整数版本号 */
  readonly updatedAt: number;    /** 版本写入或升级完成的毫秒时间戳 */
}

/** schema_version 版本校验与初始化结果状态。 */
export type SchemaVersionCheckStatus = 'initialized' | 'ok';

/** ensureSchemaVersion 版本校验返回值。 */
export interface SchemaVersionCheckResult {
  readonly component: string;                   /** 校验的目标组件或插件名称 */
  readonly status: SchemaVersionCheckStatus;    /** 核验状态（initialized=空库建表写版本 / ok=版本一致放行） */
  readonly version: number;                     /** 当前已确认生效的数据库结构版本号 */
}

/** 建连入参（供各驱动工厂按方言解析）。 */
export interface DbConnectOptions {
  readonly dialect: DbDialect;     /** 目标数据库方言 */
  readonly location: string;       /** 连接位置（文件路径、:memory: 或连接串） */
  readonly readonly?: boolean;     /** 是否以只读模式打开连接（供离线预检使用） */
}

/** 方言无关表结构描述符（映射 JS 字段名到数据库列名）。 */
export interface DbTableSchema<TRow extends object> {
  readonly tableName: string;                                    /** 物理数据库表名 */
  readonly columns: { readonly [K in keyof TRow]-?: string };    /** JS 属性名到数据库列名的映射表 */
}

/** 通用查询过滤、排序与分页选项。 */
export interface DbFindOptions<TRow extends object> {
  readonly where?: Partial<TRow>;            /** 等值过滤条件对象 */
  readonly orderBy?: keyof TRow & string;    /** 排序字段名（JS 属性名） */
  readonly orderDir?: 'asc' | 'desc';        /** 排序方向（升序或降序） */
  readonly limit?: number;                   /** 返回记录条数上限 */
}

/** 方言无关异步数据读写会话契约（普通查询与事务句柄共享同一接口）。 */
export interface DbSession {
  tableExists(tableName: string): Promise<boolean>;                                       /** 检测物理数据表是否已存在 */
  insert<TRow extends object>(table: DbTableSchema<TRow>, row: TRow): Promise<void>;      /** 插入单行记录 */
  upsert<TRow extends object>(
    table: DbTableSchema<TRow>,
    row: TRow,
    conflictKey: keyof TRow & string,
    updateKeys: ReadonlyArray<keyof TRow & string>,
  ): Promise<void>;  /** 插入或按冲突主键更新单行记录 */
  updateWhere<TRow extends object>(
    table: DbTableSchema<TRow>,
    values: Partial<TRow>,
    where: Partial<TRow>,
  ): Promise<number>;  /** 按条件批量更新并返回受影响行数 */
  findOne<TRow extends object>(
    table: DbTableSchema<TRow>,
    where: Partial<TRow>,
  ): Promise<TRow | undefined>;  /** 按条件查询首条匹配记录 */
  findMany<TRow extends object>(
    table: DbTableSchema<TRow>,
    options?: DbFindOptions<TRow>,
  ): Promise<TRow[]>;  /** 按过滤、排序与条数上限查询多条记录 */
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params?: readonly unknown[],
  ): Promise<TRow[]>;                                                                     /** 执行只读参数化 SQL 查询 */
  execute(sqlText: string, params?: readonly unknown[]): Promise<{ changes: number }>;    /** 执行写 SQL */
}
