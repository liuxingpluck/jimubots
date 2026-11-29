/**
 * 数据库驱动抽象契约与多方言驱动注册表（面向未来平滑扩展 MySQL 等多库）。
 * 业务插件严禁直接导入 bun:sqlite 或方言连接客户端，一律依赖本异步统一契约与仓储接口。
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

/**
 * 数据库驱动统一异步契约：封装方言初始化、DDL 执行、迁移账本、异步读写、事务与优雅关闭。
 */
export interface DbDriver extends DbSession {
  readonly dialect: DbDialect;                                           /** 当前驱动所属数据库方言 */
  readonly location: string;                                             /** 当前连接的数据库位置 */
  ensureLedger(): Promise<void>;                                         /** 确保 db_migrations 迁移账本表就绪 */
  executeDdl(sqlText: string): Promise<void>;                            /** 校验并拆段执行 DDL 建表或迁移语句 */
  listAppliedMigrations(plugin?: string): Promise<MigrationRecord[]>;    /** 查询已落账迁移记录 */
  applyMigration(
    plugin: string,
    version: number,
    hash: string,
    sqlText: string,
  ): Promise<void>;                                                     /** 执行迁移并落账 */
  transaction<T>(fn: (tx: DbSession) => Promise<T> | T): Promise<T>;    /** 在异步事务中执行回调 */
  close(): Promise<void>;                                               /** 优雅关闭底层数据库连接 */
}

/** 驱动工厂函数签名（支持同步或异步建连）。 */
export type DbDriverFactory = (options: DbConnectOptions) => Promise<DbDriver> | DbDriver;

/** 方言标识 → 驱动工厂函数映射表（支持动态插件化注册 MySQL 等扩展驱动）。 */
const driverRegistry = new Map<DbDialect, DbDriverFactory>();

/**
 * 按当前数据库方言解析 DDL 或迁移 SQL 文本。
 * @param sqlDef 跨方言 SQL 定义。
 * @param dialect 当前数据库方言。
 * @returns 该方言对应的 SQL 文本。
 */
export function resolveDialectSql(sqlDef: DialectSql, dialect: DbDialect): string {
  //M 通用字符串或方言推导函数直接取 SQL，按方言映射对象则按目标方言分支取值。
  if (typeof sqlDef === 'string') return sqlDef;
  if (typeof sqlDef === 'function') return sqlDef(dialect);
  if (dialect === 'sqlite') return sqlDef.sqlite;

  //G 非 SQLite 方言未显式声明 DDL 时立即显式报错，禁止静默降级。
  if (sqlDef.mysql === undefined || sqlDef.mysql.trim().length === 0) {
    throw new Error(`db：迁移未提供 ${dialect} 方言 DDL`);
  }
  return sqlDef.mysql;
}

/**
 * 注册指定方言的数据库驱动工厂（例如未来接入 MysqlDriver）。
 * @param dialect 数据库方言标识。
 * @param factory 驱动工厂函数。
 */
export function registerDriverFactory(dialect: DbDialect, factory: DbDriverFactory): void {
  driverRegistry.set(dialect, factory);
}

/**
 * 注销指定方言的驱动工厂（供单测隔离使用）。
 * @param dialect 数据库方言标识。
 */
export function unregisterDriverFactory(dialect: DbDialect): void {
  driverRegistry.delete(dialect);
}

/**
 * 按方言查找已注册的驱动工厂。
 * @param dialect 数据库方言标识。
 * @returns 驱动工厂或 undefined。
 */
export function getDriverFactory(dialect: DbDialect): DbDriverFactory | undefined {
  return driverRegistry.get(dialect);
}

/**
 * 列出当前已注册的数据库方言清单。
 * @returns 已注册方言数组。
 */
export function listRegisteredDialects(): DbDialect[] {
  return [...driverRegistry.keys()];
}
