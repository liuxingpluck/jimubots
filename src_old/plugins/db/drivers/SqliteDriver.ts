/**
 * SQLite 驱动实现（bun:sqlite + drizzle-orm/bun-sqlite）。
 * 本文件是全仓唯一允许直接导入 bun:sqlite 的边界层，内部实现异步 DbDriver 统一契约，不向外泄露同步 API。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import * as drizzle from 'drizzle-orm';
import * as sqliteDrizzle from 'drizzle-orm/bun-sqlite';
import * as schema from '../Schema.ts';
import type {
  DbConnectOptions,
  DbDriver,
  DbFindOptions,
  DbSession,
  DbTableSchema,
  MigrationRecord,
} from './DbDriver.ts';

/** 绑定 bun:sqlite 客户端的 Drizzle SQLite 数据库句柄类型。 */
type SqliteOrm = sqliteDrizzle.BunSQLiteDatabase & { $client: sqlite.Database };

/** bun:sqlite 原生参数绑定允许的标量或二进制类型。 */
type SqliteBinding = string | number | bigint | boolean | Uint8Array | null;

/** 支持显式释放的 SQLite 预编译语句契约（用于关库前彻底释放 Windows 文件句柄）。 */
interface FinalizableStatement {
  finalize(): void;  /** 释放底层 SQLite 预编译语句句柄 */
}

/** 迁移/DDL 多语句断点分隔符（与 drizzle-kit 约定一致）。 */
const STATEMENT_BREAKPOINT = '--> statement-breakpoint';

/** SQL 表名与列名合法标识符白名单正则（防拼接注入）。 */
const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** 禁止出现在迁移/DDL 顶层的裸事务控制语句正则。 */
const FORBIDDEN_TX_STMT = /^(?:COMMIT|ROLLBACK|END(?:\s+TRANSACTION)?)\b/iu;

/** 底层迁移账本表物理名称。 */
const LEDGER_TABLE_NAME = 'db_migrations';

/** 底层迁移账本表 SQLite 建表 DDL（仅在调用迁移账本方法时按需建表）。 */
const LEDGER_DDL = [
  'CREATE TABLE IF NOT EXISTS `db_migrations` (',    /** 按需创建底层迁移账本表 */
  '  `plugin` text NOT NULL,',                       /** 所属业务插件名 */
  '  `version` integer NOT NULL,',                   /** 连续正整数迁移版本号 */
  '  `hash` text NOT NULL,',                         /** 迁移 SQL SHA-256 防篡改摘要 */
  '  `applied_at` integer NOT NULL,',                /** 迁移落账毫秒时间戳 */
  '  PRIMARY KEY(`plugin`, `version`)',              /** 插件名与版本号联合主键 */
  ');',                                              /** 建表语句结束 */
].join('\n');

/**
 * 校验表名或列名符合标准 SQL 标识符规范，防止标识符拼接注入。
 * @param ident 表名或列名。
 * @returns Drizzle Identifier SQL 片段。
 */
function safeIdent(ident: string): drizzle.Name {
  //G 仅放行字母、数字与下划线组成的标准标识符，彻底阻断反引号逃逸。
  if (!SAFE_SQL_IDENT.test(ident)) {
    throw new Error(`db：非法的 SQL 标识符：${ident}`);
  }
  return drizzle.sql.identifier(ident);
}

/**
 * 按 drizzle 断点分隔符拆分多语句 SQL 并剔除空白片段。
 * @param sqlText 多语句 SQL 文本。
 * @returns 非空 SQL 语句段数组。
 */
function splitSqlSegments(sqlText: string): string[] {
  return sqlText
    .split(STATEMENT_BREAKPOINT)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * 剥离单条语句前导空白与 SQL 注释（-- 行注释与块注释），用于拦截顶层裸 COMMIT/ROLLBACK。
 * @param statement 单个分号分隔语句。
 * @returns 剥离注释后的语句前导正文。
 */
function stripLeadingSqlComments(statement: string): string {
  let cursor = 0;
  while (cursor < statement.length) {
    const ch = statement[cursor];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      cursor += 1;
      continue;
    }
    if (statement.startsWith('--', cursor)) {
      const nl = statement.indexOf('\n', cursor + 2);
      if (nl < 0) return '';

      cursor = nl + 1;
      continue;
    }
    if (statement.startsWith('/*', cursor)) {
      const end = statement.indexOf('*/', cursor + 2);
      if (end < 0) return '';

      cursor = end + 2;
      continue;
    }
    break;
  }
  return statement.slice(cursor).trim();
}

/**
 * 按分号拆分单段迁移 SQL（忽略引号与注释内部的分号），并拦截顶层裸 COMMIT/ROLLBACK/END 语句。
 * @param segment 迁移段文本。
 */
function assertNoBareTxControl(segment: string): void {
  const statements: string[] = [];      /** 按顶层分号拆出的单条 SQL 语句切片 */
  let start = 0;                        /** 当前 SQL 语句切片起始索引 */
  let quote: string | undefined;        /** 当前所处 SQL 字符串/标识符引号字符 */
  let inLineComment = false;            /** 是否处于 `--` 单行注释内 */
  let inBlockComment = false;           /** 是否处于块注释内 */

  //M 逐字符扫描状态机，确保字符串字面量与注释内部的分号不会被误切。
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    const next = segment[i + 1] ?? '';

    //M 行注释遇到换行符即结束。
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
      }
      continue;
    }

    //M 块注释遇到 `*/` 成对闭合即结束。
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    //M 引号内部连续双写同引号视作转义字符，单个同引号则闭合字符串。
    if (quote !== undefined) {
      if (ch === quote && next === quote) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }

    //M 识别行注释、块注释与字符串/反引号起始边界。
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === ';') {
      statements.push(segment.slice(start, i));
      start = i + 1;
    }
  }
  statements.push(segment.slice(start));

  //G 拦截任何顶层裸 COMMIT / ROLLBACK / END，防止破坏外层驱动事务边界。
  for (const rawStmt of statements) {
    const body = stripLeadingSqlComments(rawStmt);
    if (body.length > 0 && FORBIDDEN_TX_STMT.test(body)) {
      throw new Error('db：迁移 SQL 禁止包含顶层裸 COMMIT/ROLLBACK 事务控制语句');
    }
  }
}

/**
 * 将入参规整为 bun:sqlite 安全绑定数组。
 * @param params 原始绑定参数数组。
 * @returns SqliteBinding 数组。
 */
function toSqliteBindings(params: readonly unknown[] | undefined): SqliteBinding[] {
  if (params === undefined) return [];

  const bindings: SqliteBinding[] = [];  //M 归一化后的标量绑定参数列表
  for (const item of params) {
    //M undefined 与 null 统一映射为 SQL NULL 绑定。
    if (item === undefined || item === null) {
      bindings.push(null);
      continue;
    }
    if (
      typeof item === 'string'
      || typeof item === 'number'
      || typeof item === 'bigint'
      || typeof item === 'boolean'
      || item instanceof Uint8Array
    ) {
      bindings.push(item);
      continue;
    }
    //G 拒绝对象或函数等非标量参数，防止隐式字符串化引发逻辑错误。
    throw new Error(`db：不支持的 SQL 参数类型：${typeof item}`);
  }
  return bindings;
}

/**
 * 将 JS 过滤条件对象转为 Drizzle SQL WHERE 子句。
 * @param table 表描述。
 * @param where JS 字段名到过滤值的映射。
 * @returns WHERE SQL 片段或空 SQL。
 */
function buildWhereClause<TRow extends object>(
  table: DbTableSchema<TRow>,
  where: Partial<TRow> | undefined,
): drizzle.SQL {
  if (where === undefined) return drizzle.sql.empty();

  const conditions: drizzle.SQL[] = [];  //M 逐列拼接的 AND 过滤表达式集合
  const colMap = table.columns as Record<string, string>;
  for (const [jsKey, value] of Object.entries(where as Record<string, unknown>)) {
    if (value === undefined) {
      continue;
    }
    //G 仅允许白名单表定义中的 JS 属性键，防止未知字段注入列名。
    if (!Object.hasOwn(colMap, jsKey)) {
      throw new Error(`db：表 ${table.tableName} 不存在字段 ${jsKey}`);
    }
    const colId = safeIdent(colMap[jsKey]);
    if (value === null) {
      conditions.push(drizzle.sql`${colId} IS NULL`);
      continue;
    }
    conditions.push(drizzle.sql`${colId} = ${drizzle.sql.param(value)}`);
  }

  if (conditions.length === 0) return drizzle.sql.empty();

  return drizzle.sql` WHERE ${drizzle.sql.join(conditions, drizzle.sql` AND `)}`;
}

/**
 * 将数据库列名行对象反向映射为 JS 字段名对象。
 * @param table 表描述。
 * @param rawDbRow 数据库原始行。
 * @returns 按 JS 字段名组织的行对象。
 */
function mapDbRowToJs<TRow extends object>(table: DbTableSchema<TRow>, rawDbRow: Record<string, unknown>): TRow {
  const mapped: Record<string, unknown> = {};  //M 以 JS 属性名组织的目标行对象
  for (const [jsKey, dbCol] of Object.entries(table.columns as Record<string, string>)) {
    mapped[jsKey] = rawDbRow[dbCol];
  }
  return mapped as TRow;
}

/**
 * 基于 bun:sqlite 与 drizzle-orm/bun-sqlite 的 SQLite 驱动实现。
 */
export class SqliteDriver implements DbDriver {
  readonly dialect = 'sqlite' as const;                                    /** 固定数据库方言标识 */
  readonly location: string;                                               /** 数据库文件路径或 :memory: */
  private readonly readonlyMode: boolean;                                  /** 是否以只读模式打开（用于离线预检） */
  private readonly client: sqlite.Database;                                /** 底层 bun:sqlite 连接句柄 */
  private readonly orm: SqliteOrm;                                         /** Drizzle SQLite ORM 实例 */
  private readonly pendingStatements = new Set<FinalizableStatement>();    /** 待显式释放的预编译语句集合 */
  private txTail: Promise<void> = Promise.resolve();                       /** 串行化即时事务队列尾指针 */
  private closed = false;                                                  /** 数据库连接是否已关闭 */

  /**
   * 按读写或只读模式打开 SQLite 文件并配置 busy_timeout/WAL/外键；中途失败必关底层句柄。
   * 注意：构造阶段不主动建任何业务表或迁移表，避免对未升级老库产生隐式写操作。
   * @param options 建连参数（location 为数据库文件路径或 :memory:，可选 readonly）。
   */
  constructor(options: DbConnectOptions) {
    this.location = options.location;
    this.readonlyMode = options.readonly === true;

    //G 只读预检模式下禁止对内存库建连，且跳过目录创建与 WAL 写入。
    if (this.readonlyMode) {
      if (options.location === ':memory:') {
        throw new Error('db：:memory: 不支持只读模式打开');
      }
      this.client = new sqlite.Database(options.location, { readonly: true });
      try {
        this.client.exec('PRAGMA busy_timeout = 5000;');    /** 设置只读连接锁等待超时为 5000ms */
        this.installPrepareTracker();
        this.orm = sqliteDrizzle.drizzle({ client: this.client });
      } catch (error: unknown) {
        //G 初始化异常时立即清理预编译句柄并强制关库，防止泄漏文件锁。
        this.closed = true;
        this.finalizePendingStatements();
        this.client.close(true);
        throw error;
      }
      return;
    }

    //M 磁盘数据库自动建父目录，`:memory:` 内存库无需创建目录。
    if (options.location !== ':memory:') {
      fs.mkdirSync(path.dirname(options.location), { recursive: true });
    }

    this.client = new sqlite.Database(options.location, { create: true });
    try {
      //M 启用 WAL、外键约束、5000ms busy_timeout 及缓存/WAL 自动检查点调优；任一步失败立即关闭句柄防止泄漏。
      this.client.exec(
        [
          'PRAGMA journal_mode = WAL;',           /** 启用 WAL 预写日志模式提升并发读写性能 */
          'PRAGMA foreign_keys = ON;',            /** 强制启用 SQLite 外键约束检查 */
          'PRAGMA busy_timeout = 5000;',          /** 设置锁冲突等待超时为 5000ms */
          'PRAGMA cache_size = -16000;',          /** 限制单连接页缓存约 16MB，兼顾读性能与内存体量 */
          'PRAGMA wal_autocheckpoint = 1000;',    /** 累积 1000 页自动触发 WAL 检查点，控制 WAL 体积自然增长 */
        ].join(' '),
      );
      this.installPrepareTracker();
      this.orm = sqliteDrizzle.drizzle({ client: this.client });
    } catch (error: unknown) {
      //G 建连或 PRAGMA 初始化失败时回收预编译句柄并强制关库。
      this.closed = true;
      this.finalizePendingStatements();
      this.client.close(true);
      throw error;
    }
  }

  /**
   * 检测物理数据表是否已存在于当前 SQLite 数据库中（只读查询 sqlite_master）。
   * @param tableName 目标物理表名。
   * @returns 表已存在返回 true，否则返回 false。
   */
  async tableExists(tableName: string): Promise<boolean> {
    this.assertOpen();
    const cleanName = tableName.trim();
    //G 拦截非法表名字符，防止 sqlite_master 元数据查询越权。
    if (!SAFE_SQL_IDENT.test(cleanName)) {
      throw new Error(`db：非法的表名查询：${tableName}`);
    }

    const nameParam = drizzle.sql.param(cleanName);
    const stmt = drizzle.sql.join(
      [
        drizzle.sql`SELECT name`,                /** 投影 SQLite 系统表名称列 */
        drizzle.sql`FROM sqlite_master`,         /** 检索 SQLite 元数据主表 */
        drizzle.sql`WHERE type = 'table'`,       /** 限定仅匹配物理数据表对象 */
        drizzle.sql`AND name = ${nameParam}`,    /** 参数化匹配目标物理表名 */
        drizzle.sql`LIMIT 1`,                    /** 命中一条即可确认表存在 */
      ],
      drizzle.sql` `,
    );
    const rows = this.runWithCleanup(() => this.orm.all<{ name: string }>(stmt));
    return rows.length > 0;
  }

  /**
   * 校验并拆段执行 DDL 建表或迁移语句（拦截顶层裸 COMMIT/ROLLBACK）。
   * @param sqlText DDL 全文（支持 `--> statement-breakpoint` 分段）。
   */
  async executeDdl(sqlText: string): Promise<void> {
    this.assertWritable();
    //M 先全段校验禁止裸事务语句再逐段执行，避免前段已落库后半段被拦截。
    const segments = splitSqlSegments(sqlText);
    for (const segment of segments) {
      assertNoBareTxControl(segment);
    }
    for (const segment of segments) {
      this.client.exec(segment);
    }
  }

  /**
   * 确保 db_migrations 迁移账本表存在。
   */
  async ensureLedger(): Promise<void> {
    this.assertWritable();
    this.client.exec(LEDGER_DDL);
  }

  /**
   * 查询已落账的迁移记录（按插件筛选或查询全量，按插件与版本号升序；账本表尚不存在时返回空数组）。
   * @param plugin 可选插件名。
   * @returns 已应用迁移记录数组。
   */
  async listAppliedMigrations(plugin?: string): Promise<MigrationRecord[]> {
    this.assertOpen();
    const hasLedger = await this.tableExists(LEDGER_TABLE_NAME);
    if (!hasLedger) return [];

    //M 账本表存在时，按单插件过滤或全量返回升序迁移记录。
    const table = schema.dbMigrations;
    if (plugin !== undefined) {
      return this.runWithCleanup(() =>
        this.orm.select().from(table).where(drizzle.eq(table.plugin, plugin)).orderBy(table.version).all(),
      );
    }

    return this.runWithCleanup(() => this.orm.select().from(table).orderBy(table.plugin, table.version).all());
  }

  /**
   * 在同一事务中校验并拆段执行多条迁移 SQL 并落账版本摘要。
   * @param plugin 业务插件名。
   * @param version 连续正整数版本号。
   * @param hash 规范化 SQL 的 SHA-256 摘要。
   * @param sqlText 迁移 SQL 全文。
   */
  async applyMigration(plugin: string, version: number, hash: string, sqlText: string): Promise<void> {
    this.assertWritable();
    await this.ensureLedger();
    const segments = splitSqlSegments(sqlText);
    for (const segment of segments) {
      assertNoBareTxControl(segment);
    }

    await this.transaction(async () => {
      for (const segment of segments) {
        this.client.exec(segment);
      }

      this.runWithCleanup(() => {
        this.orm
          .insert(schema.dbMigrations)
          .values({
            plugin,                   /** 所属业务插件名称 */
            version,                  /** 迁移递增整数版本号 */
            hash,                     /** 规范化 SQL SHA-256 校验摘要 */
            appliedAt: Date.now(),    /** 迁移落账毫秒时间戳 */
          })
          .run();
      });
    });
  }

  /**
   * 插入单行记录（内部经 Drizzle ORM 参数化执行）。
   * @param table 表结构描述。
   * @param row 待插入行。
   */
  async insert<TRow extends object>(table: DbTableSchema<TRow>, row: TRow): Promise<void> {
    this.assertWritable();
    const cols: drizzle.SQLChunk[] = [];    //M 待插入物理列名片段
    const vals: drizzle.SQL[] = [];         //M 对应参数化值占位片段
    const colMap = table.columns as Record<string, string>;
    for (const [jsKey, dbCol] of Object.entries(colMap)) {
      const value = (row as Record<string, unknown>)[jsKey];
      if (value === undefined) {
        continue;
      }
      cols.push(safeIdent(dbCol));
      vals.push(drizzle.sql`${drizzle.sql.param(value)}`);
    }

    const tableId = safeIdent(table.tableName);
    const colList = drizzle.sql.join(cols, drizzle.sql`, `);
    const valList = drizzle.sql.join(vals, drizzle.sql`, `);
    const stmt = drizzle.sql.join(
      [
        drizzle.sql`INSERT INTO ${tableId} (${colList})`,    /** 目标物理表与插入列清单 */
        drizzle.sql`VALUES (${valList})`,                    /** 对应参数化值列表 */
      ],
      drizzle.sql` `,
    );
    this.runWithCleanup(() => {
      this.orm.run(stmt);
    });
  }

  /**
   * 插入或按冲突主键更新单行记录（支持多轮同 sessionId 安全复用）。
   * @param table 表结构描述。
   * @param row 行数据。
   * @param conflictKey 冲突检测键名（JS 属性名）。
   * @param updateKeys 冲突时需要覆盖更新的字段列表（JS 属性名）。
   */
  async upsert<TRow extends object>(
    table: DbTableSchema<TRow>,
    row: TRow,
    conflictKey: keyof TRow & string,
    updateKeys: ReadonlyArray<keyof TRow & string>,
  ): Promise<void> {
    this.assertWritable();
    const colMap = table.columns as Record<string, string>;
    //G 冲突检测键必须存在于表结构映射中，防止非法列名拼接。
    if (!Object.hasOwn(colMap, conflictKey)) {
      throw new Error(`db：表 ${table.tableName} 不存在冲突键 ${conflictKey}`);
    }

    const cols: drizzle.SQLChunk[] = [];    //M 待插入列名列表
    const vals: drizzle.SQL[] = [];         //M 参数化插入值列表
    for (const [jsKey, dbCol] of Object.entries(colMap)) {
      const value = (row as Record<string, unknown>)[jsKey];
      if (value === undefined) {
        continue;
      }
      cols.push(safeIdent(dbCol));
      vals.push(drizzle.sql`${drizzle.sql.param(value)}`);
    }

    const tableId = safeIdent(table.tableName);
    const colList = drizzle.sql.join(cols, drizzle.sql`, `);
    const valList = drizzle.sql.join(vals, drizzle.sql`, `);
    const insertHead = drizzle.sql.join(
      [
        drizzle.sql`INSERT INTO ${tableId} (${colList})`,    /** 目标物理表与插入列清单 */
        drizzle.sql`VALUES (${valList})`,                    /** 对应参数化值列表 */
      ],
      drizzle.sql` `,
    );
    const conflictCol = safeIdent(colMap[conflictKey]);
    if (updateKeys.length === 0) {
      this.runWithCleanup(() => {
        this.orm.run(
          drizzle.sql`${insertHead} ON CONFLICT(${conflictCol}) DO NOTHING`,    /** 主键冲突时跳过插入 */
        );
      });
      return;
    }

    //M 构造冲突时覆盖更新的 SET col = excluded.col 子句。
    const updates: drizzle.SQL[] = [];
    for (const jsKey of updateKeys) {
      if (!Object.hasOwn(colMap, jsKey)) {
        throw new Error(`db：表 ${table.tableName} 不存在更新字段 ${jsKey}`);
      }
      const colId = safeIdent(colMap[jsKey]);
      updates.push(drizzle.sql`${colId} = excluded.${colId}`);
    }

    const updateList = drizzle.sql.join(updates, drizzle.sql`, `);
    this.runWithCleanup(() => {
      this.orm.run(
        drizzle.sql`${insertHead} ON CONFLICT(${conflictCol}) DO UPDATE SET ${updateList}`,    /** 冲突时按列覆盖更新 */
      );
    });
  }

  /**
   * 按条件批量更新字段并返回影响行数。
   * @param table 表结构描述。
   * @param values 待更新字段集合。
   * @param where 过滤条件。
   * @returns 变更行数。
   */
  async updateWhere<TRow extends object>(
    table: DbTableSchema<TRow>,
    values: Partial<TRow>,
    where: Partial<TRow>,
  ): Promise<number> {
    this.assertWritable();
    const colMap = table.columns as Record<string, string>;
    const assignments: drizzle.SQL[] = [];  //M SET 赋值表达式集合
    for (const [jsKey, val] of Object.entries(values as Record<string, unknown>)) {
      if (val === undefined) {
        continue;
      }
      if (!Object.hasOwn(colMap, jsKey)) {
        throw new Error(`db：表 ${table.tableName} 不存在字段 ${jsKey}`);
      }
      assignments.push(drizzle.sql`${safeIdent(colMap[jsKey])} = ${drizzle.sql.param(val)}`);
    }
    if (assignments.length === 0) return 0;

    const tableId = safeIdent(table.tableName);
    const setList = drizzle.sql.join(assignments, drizzle.sql`, `);
    const whereClause = buildWhereClause(table, where);
    const stmt = drizzle.sql.join(
      [
        drizzle.sql`UPDATE ${tableId}`,    /** 目标更新物理表 */
        drizzle.sql` SET ${setList}`,      /** 参数化 SET 赋值清单 */
        whereClause,                       /** 可选 WHERE 过滤条件子句 */
      ],
      drizzle.sql``,
    );
    return this.runWithCleanup(() => {
      this.orm.run(stmt);
      const countRow = this.orm.get<{ changes: number }>(
        drizzle.sql`SELECT changes() AS changes`,    /** 查询本次写操作实际受影响行数 */
      );
      return countRow?.changes ?? 0;
    });
  }

  /**
   * 按条件查询单行记录。
   * @param table 表结构描述。
   * @param where 过滤条件。
   * @returns 匹配首行或 undefined。
   */
  async findOne<TRow extends object>(table: DbTableSchema<TRow>, where: Partial<TRow>): Promise<TRow | undefined> {
    this.assertOpen();
    const rows = await this.findMany(table, {
      where,       /** 等值过滤条件 */
      limit: 1,    /** 仅取首条匹配记录 */
    });
    return rows[0];
  }

  /**
   * 按条件、排序与条数上限查询多行记录。
   * @param table 表结构描述。
   * @param options 查询选项。
   * @returns 匹配记录数组。
   */
  async findMany<TRow extends object>(table: DbTableSchema<TRow>, options?: DbFindOptions<TRow>): Promise<TRow[]> {
    this.assertOpen();
    const colMap = table.columns as Record<string, string>;
    const selectCols = Object.values(colMap).map((dbCol) => safeIdent(dbCol));
    const whereClause = buildWhereClause(table, options?.where);

    //M 按表字段白名单校验排序列与排序方向（ASC / DESC）。
    let orderClause = drizzle.sql.empty();
    if (options?.orderBy !== undefined) {
      if (!Object.hasOwn(colMap, options.orderBy)) {
        throw new Error(`db：表 ${table.tableName} 不存在排序字段 ${options.orderBy}`);
      }
      let dirSql = drizzle.sql.raw('ASC');
      if (options.orderDir === 'desc') {
        dirSql = drizzle.sql.raw('DESC');
      }
      orderClause = drizzle.sql` ORDER BY ${safeIdent(colMap[options.orderBy])} ${dirSql}`;
    }

    let limitClause = drizzle.sql.empty();
    if (options?.limit !== undefined) {
      limitClause = drizzle.sql` LIMIT ${drizzle.sql.param(options.limit)}`;
    }

    const selectList = drizzle.sql.join(selectCols, drizzle.sql`, `);
    const tableId = safeIdent(table.tableName);
    const stmt = drizzle.sql.join(
      [
        drizzle.sql`SELECT ${selectList}`,    /** 投影表定义全部物理列 */
        drizzle.sql` FROM ${tableId}`,        /** 目标查询物理数据表 */
        whereClause,                          /** 可选 WHERE 过滤子句 */
        orderClause,                          /** 可选 ORDER BY 排序子句 */
        limitClause,                          /** 可选 LIMIT 条数上限子句 */
      ],
      drizzle.sql``,
    );
    const rawRows = this.runWithCleanup(() => this.orm.all<Record<string, unknown>>(stmt));
    return rawRows.map((item) => mapDbRowToJs<TRow>(table, item));
  }

  /**
   * 执行只读参数化 SQL 查询并返回原始行数组。
   * @param sqlText SQL 查询文本。
   * @param params 位置参数列表。
   * @returns 行记录数组。
   */
  async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params?: readonly unknown[],
  ): Promise<TRow[]> {
    this.assertOpen();
    const stmt = this.client.prepare<TRow, SqliteBinding[]>(sqlText);
    try {
      return stmt.all(...toSqliteBindings(params));
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 执行写操作参数化 SQL 并返回变更行数。
   * @param sqlText SQL 语句文本。
   * @param params 位置参数列表。
   * @returns 变更计数对象。
   */
  async execute(sqlText: string, params?: readonly unknown[]): Promise<{ changes: number }> {
    this.assertWritable();
    const stmt = this.client.prepare<unknown, SqliteBinding[]>(sqlText);
    try {
      const info = stmt.run(...toSqliteBindings(params));
      return { changes: info.changes };
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 在串行化即时事务中执行异步或同步回调，任何异常立即 ROLLBACK 并透传。
   * @param fn 事务回调。
   * @returns 回调返回值。
   */
  async transaction<T>(fn: (tx: DbSession) => Promise<T> | T): Promise<T> {
    this.assertWritable();
    const prev = this.txTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.txTail = prev.then(() => gate);

    await prev;
    try {
      this.assertWritable();
      this.client.exec('BEGIN IMMEDIATE;');    /** 立即获取写锁开启排他事务，防并发死锁 */
      try {
        const result = await fn(this);
        this.client.exec('COMMIT;');           /** 回调成功完成，提交事务落盘 */
        return result;
      } catch (error: unknown) {
        try {
          this.client.exec('ROLLBACK;');       /** 回调抛出异常，回滚本事务全部变更 */
        } catch {
          //G 若连接已不在事务中则保留原始业务异常。
        }
        throw error;
      }
    } finally {
      release();
    }
  }

  /**
   * 优雅关闭底层 SQLite 连接（先 finalize 全部预编译语句再同步关库，避免 Windows 下目录 EBUSY）。
   */
  async close(): Promise<void> {
    if (this.closed) return;

    this.closed = true;
    this.finalizePendingStatements();
    this.client.close(true);
  }

  /**
   * 包装执行 Drizzle 同步调用并在 finally 中统一释放本次追踪的预编译语句。
   * @param fn 待执行的数据库操作回调。
   * @returns 回调返回值。
   */
  private runWithCleanup<T>(fn: () => T): T {
    try {
      return fn();
    } finally {
      this.finalizePendingStatements();
    }
  }

  /**
   * 包装 `client.prepare` 以收集所有预编译语句句柄，确保关闭数据库前可彻底 finalize。
   */
  private installPrepareTracker(): void {
    const rawPrepare = this.client.prepare.bind(this.client);
    const pending = this.pendingStatements;
    /** 代理 prepare 调用并登记所有生成的预编译语句句柄。 */
    this.client.prepare = function trackedPrepare<
      ReturnType,
      ParamsType extends sqlite.SQLQueryBindings | sqlite.SQLQueryBindings[],
    >(sqlText: string, params?: ParamsType) {
      if (params === undefined) {
        const stmt = rawPrepare<ReturnType, ParamsType>(sqlText);
        pending.add(stmt);
        return stmt;
      }

      const stmt = rawPrepare<ReturnType, ParamsType>(sqlText, params);
      pending.add(stmt);
      return stmt;
    };
  }

  /**
   * 逐条释放所有尚未显式 finalize 的 SQLite 预编译语句句柄并清空集合。
   */
  private finalizePendingStatements(): void {
    for (const stmt of this.pendingStatements) {
      stmt.finalize();
    }
    this.pendingStatements.clear();
  }

  /**
   * 校验当前数据库连接仍处于打开状态，若已关闭则立即抛出明确异常。
   */
  private assertOpen(): void {
    if (this.closed) {
      throw new Error('db：数据库连接已关闭，无法继续执行操作');
    }
  }

  /**
   * 校验当前数据库连接处于打开且可写状态（非只读预检连接）。
   */
  private assertWritable(): void {
    this.assertOpen();
    if (this.readonlyMode) {
      throw new Error('db：只读数据库连接禁止执行写入操作');
    }
  }
}

/**
 * 创建 SQLite 驱动实例（供驱动工厂注册表调用）。
 * @param options 建连选项。
 * @returns SqliteDriver 实例。
 */
export function createSqliteDriver(options: DbConnectOptions): SqliteDriver {
  return new SqliteDriver(options);
}
