// @ts-check
/**
 * 积木 AI SQLite + Drizzle ORM 存储底座插件（Cordis Service: store）：
 * 统一管理唯一 SQLite 连接（Node v24 内置 node:sqlite / Bun 内置 bun:sqlite 双运行时直跑）与 Drizzle 实例，
 * 遵循「Store 管库，业务插件管表与查询」原则，提供表登记、参数化兜底查询与共享 db 实例。
 */
import * as fs from 'node:fs';
import * as moduleMod from 'node:module';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as sqliteProxy from 'drizzle-orm/sqlite-proxy';

/** SQLite 默认数据库文件名。 */
const DEFAULT_DB_FILE_NAME = 'jimu.db';

/** SQL 表名白名单正则（防 DDL 标识拼接注入）。 */
const SAFE_TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** 迁移账本表物理名称。 */
const STORE_LEDGER_TABLE = '_store_tables';

/** 迁移账本建表语句（每列附对齐 SQL 中文注释）。 */
const STORE_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS ${STORE_LEDGER_TABLE} (
  table_name  TEXT    PRIMARY KEY,       -- 已登记的物理数据表名
  plugin      TEXT    NOT NULL,          -- 注册该表的业务插件名称
  create_sql  TEXT    NOT NULL,          -- 建表 DDL 原始语句快照
  updated_at  INTEGER NOT NULL           -- 最近登记毫秒时间戳
);`.trim();

/**
 * 将 SQLite 原始绑定参数规整为 Node v24 与 Bun 均兼容的标量数组。
 * 建议英文：normalizeSqliteBindings
 * @param {readonly unknown[] | undefined} params 原始入参数组。
 * @returns {Array<string | number | bigint | Uint8Array | null>} 规整后的标量数组。
 */
function 规整绑定参数(params) {
  if (params === undefined) return [];

  /** @type {Array<string | number | bigint | Uint8Array | null>} */
  const normalized = [];
  for (const item of params) {
    if (item === undefined || item === null) {
      normalized.push(null);
      continue;
    }
    if (typeof item === 'boolean') {
      if (item) {
        normalized.push(1);
        continue;
      }
      normalized.push(0);
      continue;
    }
    if (
      typeof item === 'string'
      || typeof item === 'number'
      || typeof item === 'bigint'
      || item instanceof Uint8Array
    ) {
      normalized.push(item);
      continue;
    }
    throw new Error(`[Store] 不支持的 SQL 参数类型：${typeof item}`);
  }
  return normalized;
}

/**
 * 将数据库查询行复制为标准原型普通对象，避免 Node sqlite null-prototype 行对象引发兼容问题。
 * 建议英文：clonePlainRow
 * @param {unknown} rawRow 数据库返回的单行记录。
 * @returns {Record<string, unknown> | undefined} 标准键值对象或 undefined。
 */
function 拷贝普通行(rawRow) {
  if (typeof rawRow !== 'object' || rawRow === null || Array.isArray(rawRow)) return undefined;

  /** @type {Record<string, unknown>} */
  const plain = {};
  for (const [key, value] of Object.entries(rawRow)) {
    plain[key] = value;
  }
  return plain;
}

/**
 * 解析并校验最终 SQLite 数据库文件路径（支持 `:memory:` 或数据目录下文件）。
 * 建议英文：resolveDatabasePath
 * @param {string} dataRoot Resources 数据根目录绝对路径。
 * @param {string | undefined} customDbPath 可选覆盖路径。
 * @returns {string} 数据库路径（`:memory:` 或绝对文件路径）。
 */
function 解析数据库路径(dataRoot, customDbPath) {
  if (customDbPath !== undefined && customDbPath.trim().length > 0) {
    const trimmed = customDbPath.trim();
    if (trimmed === ':memory:') return ':memory:';

    return path.resolve(trimmed);
  }
  return path.join(dataRoot, DEFAULT_DB_FILE_NAME);
}

/**
 * 运行时按需加载内置 SQLite 模块（经 unknown 过渡避免 ESLint any 赋值告警）。
 * 建议英文：loadBuiltinSqliteModule
 * @param {string} moduleId 内置模块名（bun:sqlite 或 node:sqlite）。
 * @returns {unknown} 未知类型的模块命名空间对象。
 */
function 加载内置模块(moduleId) {
  const localRequire = moduleMod.createRequire(import.meta.url);
  /** @type {unknown} */
  const loadedModule = localRequire(moduleId);
  return loadedModule;
}

/**
 * 从开启 returnArrays 的 Node SQLite 语句按 Drizzle 模式读取位置数组行。
 * 建议英文：readNodeArrayRows
 * @param {import('node:sqlite').StatementSync} stmt 预编译查询语句。
 * @param {ReadonlyArray<string | number | bigint | Uint8Array | null>} bindings 规整参数数组。
 * @param {'all' | 'values' | 'get'} method 查询模式。
 * @returns {{ rows: unknown[] }} 适配 Drizzle 代理层的行包结构。
 */
function 读取Node数组行(stmt, bindings, method) {
  stmt.setReturnArrays(true);
  if (method === 'get') {
    /** @type {unknown} */
    const rawRow = stmt.get(...bindings);
    const singleRow = /** @type {unknown[]} */ (rawRow);
    return { rows: singleRow };
  }
  /** @type {unknown} */
  const rawList = stmt.all(...bindings);
  const multiRows = /** @type {unknown[]} */ (rawList);
  return { rows: multiRows };
}

/**
 * 根据当前运行时（Bun 或 Node v24）打开底层 SQLite 连接并生成统一代理适配器。
 * 建议英文：openRuntimeSqliteAdapter
 * @param {string} dbPath 目标数据库文件路径或 `:memory:`。
 * @returns {{
 *   exec: (sql: string) => void,
 *   run: (sql: string, params?: readonly unknown[]) => import('../Types.ts').StoreSqlRunResult,
 *   allObjects: (sql: string, params?: readonly unknown[]) => Record<string, unknown>[],
 *   getObject: (sql: string, params?: readonly unknown[]) => Record<string, unknown> | undefined,
 *   drizzleCallback: import('drizzle-orm/sqlite-proxy').RemoteCallback,
 *   close: () => void,
 * }} 统一底层 SQLite 适配器对象。
 */
function 打开双运行时连接(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const isBunRuntime = typeof (/** @type {{ readonly Bun?: unknown }} */ (globalThis)).Bun !== 'undefined';

  if (isBunRuntime) {
    const bunSqlite = /** @type {typeof import('bun:sqlite')} */ (加载内置模块('bun:sqlite'));
    const rawDb = new bunSqlite.Database(dbPath);
    rawDb.exec('PRAGMA journal_mode = WAL;');
    rawDb.exec('PRAGMA busy_timeout = 5000;');
    rawDb.exec('PRAGMA foreign_keys = ON;');

    /**
     * 准备并在回调后立即释放 Bun 预处理语句，防止 Windows 下关闭库后仍占用 WAL 句柄。
     * @template T
     * @param {string} sqlText SQL 语句。
     * @param {readonly unknown[] | undefined} params 原始入参。
     * @param {(
     *   stmt: import('bun:sqlite').Statement,
     *   bindings: Array<string | number | bigint | Uint8Array | null>,
     * ) => T} workFn 执行回调。
     * @returns {T} 回调返回值。
     */
    const withBunStmt = (sqlText, params, workFn) => {
      const bindings = 规整绑定参数(params);
      const stmt = rawDb.prepare(sqlText);
      try {
        return workFn(stmt, bindings);
      } finally {
        stmt.finalize();
      }
    };

    return {
      /**
       * 执行无返回值的 DDL/PRAGMA 语句。
       * @param {string} sqlText 原生 SQL 语句。
       * @returns {void} 无返回值。
       */
      exec(sqlText) {
        rawDb.exec(sqlText);
      },
      /**
       * 执行参数化写入语句并返回影响行数与自增行号。
       * @param {string} sqlText 参数化写 SQL 语句。
       * @param {readonly unknown[]} [params] 绑定参数数组。
       * @returns {import('../Types.ts').StoreSqlRunResult} 影响行数与最近插入行主键值。
       */
      run(sqlText, params) {
        return withBunStmt(sqlText, params, (stmt, bindings) => {
          const res = /** @type {{ readonly changes?: unknown, readonly lastInsertRowid?: unknown }} */ (
            stmt.run(...bindings)
          );
          return {
            changes: Number(res.changes || 0),
            lastInsertRowid: Number(res.lastInsertRowid || 0),
          };
        });
      },
      /**
       * 执行参数化查询并返回标准普通对象数组。
       * @param {string} sqlText 参数化 SELECT 语句。
       * @param {readonly unknown[]} [params] 绑定参数数组。
       * @returns {Record<string, unknown>[]} 拷贝后的普通键值对象行数组。
       */
      allObjects(sqlText, params) {
        return withBunStmt(sqlText, params, (stmt, bindings) => {
          const rawRows = stmt.all(...bindings);
          /** @type {Record<string, unknown>[]} */
          const output = [];
          for (const item of rawRows) {
            const row = 拷贝普通行(item);
            if (row !== undefined) {
              output.push(row);
            }
          }
          return output;
        });
      },
      /**
       * 执行参数化查询并返回首行普通对象（无结果返回 undefined）。
       * @param {string} sqlText 参数化 SELECT 语句。
       * @param {readonly unknown[]} [params] 绑定参数数组。
       * @returns {Record<string, unknown> | undefined} 首行普通对象或 undefined。
       */
      getObject(sqlText, params) {
        return withBunStmt(sqlText, params, (stmt, bindings) => 拷贝普通行(stmt.get(...bindings)));
      },
      /**
       * 供 `drizzle-orm/sqlite-proxy` 调用的 Bun SQLite 异步执行桥接。
       * @param {string} sqlText Drizzle 编译生成的参数化 SQL。
       * @param {readonly unknown[]} params Drizzle 传入的绑定参数数组。
       * @param {'run' | 'all' | 'values' | 'get'} method 查询执行模式。
       * @returns {Promise<{ rows: unknown[] }>} 适配 Drizzle 代理协议的行数组包。
       */
      async drizzleCallback(sqlText, params, method) {
        return withBunStmt(sqlText, params, (stmt, bindings) => {
          if (method === 'run') {
            stmt.run(...bindings);
            return { rows: [] };
          }
          // Bun sqlite 使用 stmt.values() 直接返回按列顺序排列的值数组供 Drizzle 映射。
          const valueRows = stmt.values(...bindings);
          if (method === 'get') return { rows: valueRows[0] };

          return { rows: valueRows };
        });
      },
      /**
       * 释放 Bun SQLite 数据库句柄（非内存库关闭前先截断收敛 WAL 日志）。
       * @returns {void} 无返回值。
       */
      close() {
        if (dbPath !== ':memory:') {
          try {
            rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          } catch {
            // 忽略关闭前只读库或无 WAL 时的检查点告警。
          }
        }
        rawDb.close();
      },
    };
  }

  // Node v24 分支：加载内置 node:sqlite DatabaseSync 并开启 WAL + 5s 锁等待。
  const nodeSqlite = /** @type {typeof import('node:sqlite')} */ (加载内置模块('node:sqlite'));
  const rawDb = new nodeSqlite.DatabaseSync(dbPath);
  rawDb.exec('PRAGMA journal_mode = WAL;');
  rawDb.exec('PRAGMA busy_timeout = 5000;');
  rawDb.exec('PRAGMA foreign_keys = ON;');

  return {
    /**
     * 执行无返回值的 DDL/PRAGMA 语句。
     * @param {string} sqlText 原生 SQL 语句。
     * @returns {void} 无返回值。
     */
    exec(sqlText) {
      rawDb.exec(sqlText);
    },
    /**
     * 执行参数化写入语句并返回影响行数与自增行号。
     * @param {string} sqlText 参数化写 SQL 语句。
     * @param {readonly unknown[]} [params] 绑定参数数组。
     * @returns {import('../Types.ts').StoreSqlRunResult} 影响行数与最近插入行主键值。
     */
    run(sqlText, params) {
      const bindings = 规整绑定参数(params);
      const stmt = rawDb.prepare(sqlText);
      const res = stmt.run(...bindings);
      return {
        changes: Number(res.changes),
        lastInsertRowid: Number(res.lastInsertRowid),
      };
    },
    /**
     * 执行参数化查询并返回标准普通对象数组。
     * @param {string} sqlText 参数化 SELECT 语句。
     * @param {readonly unknown[]} [params] 绑定参数数组。
     * @returns {Record<string, unknown>[]} 拷贝后的普通键值对象行数组。
     */
    allObjects(sqlText, params) {
      const bindings = 规整绑定参数(params);
      const stmt = rawDb.prepare(sqlText);
      const rawRows = stmt.all(...bindings);
      /** @type {Record<string, unknown>[]} */
      const output = [];
      for (const item of rawRows) {
        const row = 拷贝普通行(item);
        if (row !== undefined) {
          output.push(row);
        }
      }
      return output;
    },
    /**
     * 执行参数化查询并返回首行普通对象（无结果返回 undefined）。
     * @param {string} sqlText 参数化 SELECT 语句。
     * @param {readonly unknown[]} [params] 绑定参数数组。
     * @returns {Record<string, unknown> | undefined} 首行普通对象或 undefined。
     */
    getObject(sqlText, params) {
      const bindings = 规整绑定参数(params);
      const stmt = rawDb.prepare(sqlText);
      return 拷贝普通行(stmt.get(...bindings));
    },
    /**
     * 供 `drizzle-orm/sqlite-proxy` 调用的 Node SQLite 异步执行桥接。
     * @param {string} sqlText Drizzle 编译生成的参数化 SQL。
     * @param {readonly unknown[]} params Drizzle 传入的绑定参数数组。
     * @param {'run' | 'all' | 'values' | 'get'} method 查询执行模式。
     * @returns {Promise<{ rows: unknown[] }>} 适配 Drizzle 代理协议的行数组包。
     */
    async drizzleCallback(sqlText, params, method) {
      const bindings = 规整绑定参数(params);
      const stmt = rawDb.prepare(sqlText);
      if (method === 'run') {
        stmt.run(...bindings);
        return { rows: [] };
      }
      return 读取Node数组行(stmt, bindings, method);
    },
    /**
     * 释放 Node SQLite 数据库句柄。
     * @returns {void} 无返回值。
     */
    close() {
      rawDb.close();
    },
  };
}

/** Cordis 存储底座服务：统一管理唯一 SQLite 连接、Drizzle ORM 实例与业务表注册台账。 */
export class Store extends cordis.Service {
  static inject = ['resources'];  /** 依赖 resources 服务推导数据目录路径 */

  /**
   * 模块自声明能力清单：暴露共享 Drizzle db、路径及表登记/兜底 SQL 原语。
   * @type {import('../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'store',                                                              /** 模块唯一名称 */
    serviceKey: 'store',                                                        /** 挂载到 Cordis 的服务键名 */
    summary: '统一管理 SQLite 连接与 Drizzle ORM 实例，受理业务插件声明式建表并保留参数化 SQL 兜底', /** 核心职责 */
    inject: ['resources'],                                                      /** 依赖 resources 服务 */
    emits: [],                                                                  /** 本底座不发业务事件 */
    listens: [],                                                                /** 本底座不监听业务事件 */
    exports: [
      { name: 'dbPath', kind: 'readonly', description: '当前 SQLite 数据库文件路径' },
      { name: 'db', kind: 'readonly', description: '共享 Drizzle ORM 实例（供各插件自行定义表与查询）' },
      { name: '注册数据表', kind: 'method', description: '登记并幂等执行业务插件的数据表 DDL 与索引' },
      { name: '执行语句', kind: 'method', description: '执行参数化 SQL 写语句并返回影响行数' },
      { name: '查询多行', kind: 'method', description: '执行参数化 SQL 查询并返回普通对象行数组' },
      { name: '查询单行', kind: 'method', description: '执行参数化 SQL 查询并返回首行对象或 undefined' },
    ],                                                                          /** 对外服务成员白名单 */
  };

  /**
   * 构造并初始化 SQLite + Drizzle ORM 底座，自动建迁移台账表并在卸载时优雅关闭连接。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../Bus.ts').Bus, readonly dbPath?: string }} config 总线与可选数据库路径。
   */
  constructor(ctx, config) {
    super(ctx, 'store');
    /** @private @readonly @type {import('../Bus.ts').Bus} */
    this.bus = config.bus;
    const dataRoot = this.bus.readVal({
      from: 'store',
      plugin: 'resources',
      key: 'root',
      reason: '读取数据根目录以确定默认 jimu.db 存储路径',
    });

    /** @readonly @type {string} */
    this.dbPath = 解析数据库路径(dataRoot, config.dbPath);
    /** @private @readonly */
    this.adapter = 打开双运行时连接(this.dbPath);
    this.adapter.exec(STORE_LEDGER_DDL);

    /** @readonly @type {import('drizzle-orm/sqlite-proxy').SqliteRemoteDatabase} */
    this.db = sqliteProxy.drizzle(this.adapter.drizzleCallback);

    /** @private @type {boolean} */
    this.closed = false;

    const adapterRef = this.adapter;
    this.ctx.effect(() => {
      return () => {
        if (!this.closed) {
          this.closed = true;
          try {
            adapterRef.close();
          } catch {
            // 忽略重复关闭导致的句柄异常，确保容器卸载不崩。
          }
        }
      };
    });
  }

  /**
   * 由业务插件初始化时调用，幂等执行建表 DDL 与索引并记入迁移元数据表 `_store_tables`。
   * 建议英文：registerTable
   * @param {import('../Types.ts').StoreRegisterTableInput} input 插件名、物理表名、建表 SQL 与索引列表。
   * @returns {{ readonly plugin: string, readonly name: string, readonly registered: boolean }} 登记确认结果。
   */
  注册数据表(input) {
    const pluginName = input.plugin.trim();
    const tableName = input.name.trim();
    if (pluginName.length === 0) {
      throw new Error('[Store] 注册数据表缺少 plugin 名称');
    }
    if (!SAFE_TABLE_NAME_RE.test(tableName)) {
      throw new Error(`[Store] 非法的数据表名称：${input.name}`);
    }
    if (input.createSql.trim().length === 0) {
      throw new Error(`[Store] 数据表 ${tableName} 的 createSql 不能为空`);
    }

    this.adapter.exec(input.createSql);
    if (input.indexes !== undefined) {
      for (const indexSql of input.indexes) {
        if (indexSql.trim().length > 0) {
          this.adapter.exec(indexSql);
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
    this.adapter.run(upsertSql, [tableName, pluginName, input.createSql, Date.now()]);

    return {
      plugin: pluginName,    /** 登记归属插件 */
      name: tableName,       /** 登记表名称 */
      registered: true,      /** 登记完成标记 */
    };
  }

  /**
   * 执行原生参数化 SQL 写语句（INSERT / UPDATE / DELETE / DDL）。
   * 建议英文：runSql
   * @param {import('../Types.ts').StoreSqlInput} input SQL 语句与参数数组。
   * @returns {import('../Types.ts').StoreSqlRunResult} 影响行数与自增行编号。
   */
  执行语句(input) {
    return this.adapter.run(input.sql, input.params);
  }

  /**
   * 执行原生参数化 SELECT 查询并返回多行普通对象。
   * 建议英文：queryAll
   * @param {import('../Types.ts').StoreSqlInput} input SQL 查询与参数数组。
   * @returns {Record<string, unknown>[]} 规范化后的普通对象数组。
   */
  查询多行(input) {
    return this.adapter.allObjects(input.sql, input.params);
  }

  /**
   * 执行原生参数化 SELECT 查询并返回首行普通对象（无结果返回 undefined）。
   * 建议英文：queryOne
   * @param {import('../Types.ts').StoreSqlInput} input SQL 查询与参数数组。
   * @returns {Record<string, unknown> | undefined} 首行对象或 undefined。
   */
  查询单行(input) {
    return this.adapter.getObject(input.sql, input.params);
  }
}
