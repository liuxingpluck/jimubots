// @ts-check
/**
 * 积木 AI SQLite + Drizzle ORM 存储底座插件（Cordis Service: store，基于 Bun 原生 bun:sqlite）：
 * 统一管理唯一 SQLite 连接与 Drizzle 实例，遵循「Store 管库，业务插件管表与查询」原则；
 * 运行时 registerTable 只做幂等建表，结构升级统一收口至独立脚本 scripts/Db_Upgrade.js。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import * as cordis from 'cordis';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import * as dbUtils from './DbUtils.js';

/** 迁移账本表物理名称。 */
const STORE_LEDGER_TABLE = '_store_tables';

/** 迁移账本建表语句（每列附对齐 SQL 中文注释，预留 ext_json 扩展列）。 */
const STORE_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS ${STORE_LEDGER_TABLE} (
  table_name  TEXT    PRIMARY KEY,                    -- 已登记的物理数据表名
  plugin      TEXT    NOT NULL,                       -- 注册该表的业务插件名称
  create_sql  TEXT    NOT NULL,                       -- 建表 DDL 原始语句快照
  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
  updated_at  INTEGER NOT NULL                        -- 最近登记毫秒时间戳
);`.trim();

/**
 * Cordis 存储底座服务：统一管理唯一 bun:sqlite 连接、Drizzle ORM 实例与业务表注册台账。
 * 调用方：由 src/plugins/Index.js 在启用 enableStore 时挂载，全仓经 Bus 访问。
 */
export class Store extends cordis.Service {
  /** 依赖 resources 服务推导数据目录路径。 */
  static inject = ['resources'];

  /**
   * 插件自声明能力清单：暴露共享 Drizzle db、路径及表登记/参数化 SQL 原语。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'store',                                                              /** 插件唯一名称 */
    serviceKey: 'store',                                                        /** 挂载到 Cordis 的服务键名 */
    summary: '统一管理 bun:sqlite 连接与 Drizzle ORM 实例，受理业务插件声明式建表并保留参数化 SQL 兜底', /** 核心职责 */
    inject: ['resources'],                                                      /** 依赖 resources 服务 */
    emits: [],                                                                  /** 本底座不发业务事件 */
    listens: [],                                                                /** 本底座不监听业务事件 */
    exports: [
      { name: 'dbPath', kind: 'readonly', description: '当前 SQLite 数据库文件路径' },
      { name: 'db', kind: 'readonly', description: '共享 Drizzle ORM 实例（供各插件自行定义表与查询）' },
      { name: 'registerTable', kind: 'method', description: '注册数据表：登记并幂等执行业务表 DDL 与索引' },
      { name: 'runSql', kind: 'method', description: '执行语句：执行参数化 SQL 写语句并返回影响行数' },
      { name: 'queryAll', kind: 'method', description: '查询多行：执行参数化 SQL 查询并返回普通对象数组' },
      { name: 'queryOne', kind: 'method', description: '查询单行：执行参数化 SQL 查询并返回首行对象或 undefined' },
    ],                                                                          /** 对外服务成员白名单 */
  };

  /**
   * 构造并初始化 bun:sqlite + Drizzle ORM 底座，自动建台账表并在卸载时释放语句与连接句柄。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在启用 store 时经 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly dbPath?: string }} config 总线与可选数据库路径。
   */
  constructor(ctx, config) {
    super(ctx, 'store');
    /**
     * 强类型总线显式门面实例（用于访问 resources 服务读取数据根目录）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    const dataRoot = this.bus.ReadVal({
      from: 'store',
      plugin: 'resources',
      key: 'root',
      reason: '初始化：读取数据根目录以确定默认 jimu.db 存储路径',
    });

    /**
     * 当前 SQLite 数据库文件绝对路径（内存测试库为 :memory:）。
     * @readonly
     * @type {string}
     */
    this.dbPath = dbUtils.resolveDbPath({ dataRoot, customDbPath: config.dbPath });
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    /**
     * 底层 bun:sqlite 原生数据库连接句柄。
     * @private
     * @readonly
     * @type {import('bun:sqlite').Database}
     */
    this.rawDb = new Database(this.dbPath);
    /**
     * 预编译语句句柄追踪器（停机卸载前统一 finalize 防句柄泄漏）。
     * @private
     * @readonly
     */
    this.stmtTracker = dbUtils.trackPreparedStatements(this.rawDb);
    this.rawDb.exec('PRAGMA journal_mode = WAL;');
    this.rawDb.exec('PRAGMA busy_timeout = 5000;');
    this.rawDb.exec('PRAGMA foreign_keys = ON;');
    this.rawDb.exec(STORE_LEDGER_DDL);

    /**
     * 共享 Drizzle SQLite ORM 实例（供各业务插件声明表结构与类型安全查询）。
     * @readonly
     * @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase}
     */
    this.db = drizzle({ client: this.rawDb });
    /**
     * 存储底座是否已执行停机关闭标记（防止重复释放连接句柄）。
     * @private
     * @type {boolean}
     */
    this.closed = false;

    this.ctx.effect(() => {
      return () => {
        if (!this.closed) {
          this.closed = true;
          this.stmtTracker.finalizeAll();
          if (this.dbPath !== ':memory:') {
            try {
              this.rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            } catch {
              // 忽略关闭前只读库或无 WAL 时的检查点告警。
            }
          }
          try {
            this.rawDb.close();
          } catch {
            // 忽略重复关闭导致的句柄异常，确保容器卸载不崩。
          }
        }
      };
    });
  }

  /**
   * 注册数据表：由业务插件初始化时调用，幂等执行建表 DDL 与索引并记入 `_store_tables` 台账。
   * 调用方：由 session-store、workspaces、checklist、scheduler、bots、ch_feishu、ch_web_api 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').StoreRegisterTableInput} input 插件名、物理表名、建表 SQL 与索引列表。
   * @returns {import('../../types/Types.ts').StoreRegisterTableResult} 登记确认结果。
   */
  registerTable(input) {
    const pluginName = input.plugin.trim();
    if (pluginName.length === 0) {
      throw new Error('[Store] registerTable 缺少 plugin 名称');
    }
    const tableName = dbUtils.assertSafeTableName(input.name);
    if (input.createSql.trim().length === 0) {
      throw new Error(`[Store] 数据表 ${tableName} 的 createSql 不能为空`);
    }

    this.rawDb.exec(input.createSql);
    if (input.indexes !== undefined) {
      for (const indexSql of input.indexes) {
        if (indexSql.trim().length > 0) {
          this.rawDb.exec(indexSql);
        }
      }
    }

    const upsertSql = [
      `INSERT INTO ${STORE_LEDGER_TABLE} (table_name, plugin, create_sql, updated_at)`,
      'VALUES (?, ?, ?, ?)',
      'ON CONFLICT(table_name) DO UPDATE SET',
      '  plugin = excluded.plugin,',
      '  create_sql = excluded.create_sql,',
      '  updated_at = excluded.updated_at;',
    ].join('\n');
    this.runSql({ sql: upsertSql, params: [tableName, pluginName, input.createSql, Date.now()] });

    return {
      plugin: pluginName,    /** 登记归属插件 */
      name: tableName,       /** 登记表名称 */
      registered: true,      /** 登记完成标记 */
    };
  }

  /**
   * 执行语句：执行原生参数化 SQL 写语句（INSERT / UPDATE / DELETE / DDL）。
   * 调用方：由 ch_web_api、session-store、ch_feishu、workspaces 与本类 registerTable 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').StoreSqlInput} input SQL 语句与参数数组。
   * @returns {import('../../types/Types.ts').StoreSqlRunResult} 影响行数与自增行编号。
   */
  runSql(input) {
    const bindings = dbUtils.normalizeSqlParams(input.params);
    const stmt = this.rawDb.prepare(input.sql);
    try {
      const res = stmt.run(...bindings);
      return {
        changes: Number(res.changes),
        lastInsertRowid: Number(res.lastInsertRowid),
      };
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 查询多行：执行原生参数化 SELECT 查询并返回行对象数组。
   * 调用方：由 ch_web_api（ApiRoutes / RelayRoutes）与 session-store 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').StoreSqlInput} input SQL 查询与参数数组。
   * @returns {Record<string, unknown>[]} 普通键值对象数组。
   */
  queryAll(input) {
    const bindings = dbUtils.normalizeSqlParams(input.params);
    const stmt = this.rawDb.prepare(input.sql);
    try {
      /**
       * bun:sqlite 返回的多行原始查询结果集。
       * @type {unknown}
       */
      const rawRows = stmt.all(...bindings);
      return /** 转为标准键值对象数组 @type {Record<string, unknown>[]} */ (rawRows);
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 查询单行：执行原生参数化 SELECT 查询并返回首行对象（无结果返回 undefined）。
   * 调用方：由 ch_web_api（ApiRoutes / RelayRoutes）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').StoreSqlInput} input SQL 查询与参数数组。
   * @returns {Record<string, unknown> | undefined} 首行对象或 undefined。
   */
  queryOne(input) {
    const bindings = dbUtils.normalizeSqlParams(input.params);
    const stmt = this.rawDb.prepare(input.sql);
    try {
      /**
       * bun:sqlite 返回的单行原始查询结果。
       * @type {unknown}
       */
      const row = stmt.get(...bindings);
      if (row === null || row === undefined) return undefined;

      return /** 转为标准键值对象 @type {Record<string, unknown>} */ (row);
    } finally {
      stmt.finalize();
    }
  }
}
