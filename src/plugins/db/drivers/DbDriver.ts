/**
 * 数据库驱动抽象契约与多方言驱动注册表（面向未来平滑扩展 MySQL 等多库）。
 * 业务插件严禁直接导入 bun:sqlite 或方言连接客户端，一律依赖本异步统一契约与仓储接口。
 */
import type {
  DbConnectOptions,
  DbDialect,
  DbSession,
  DialectSql,
  MigrationRecord,
} from '../../../types/Db.ts';

export type {
  DbConnectOptions,
  DbDialect,
  DbFindOptions,
  DbSession,
  DbTableSchema,
  DialectSql,
  MigrationEntry,
  MigrationRecord,
  SchemaVersionCheckResult,
  SchemaVersionCheckStatus,
  SchemaVersionRow,
} from '../../../types/Db.ts';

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
