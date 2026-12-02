/**
 * 数据库底座插件（Cordis Service: db）：
 * 封装方言无关的异步读写契约、多方言驱动边界（默认 SQLite，可插拔 MySQL）、
 * `#762` `schema_version` Fail-Fast 版本校验、迁移账本与事务管理。
 */
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import type { PluginContract } from '../Contract.ts';
import * as dbDriver from './drivers/DbDriver.ts';
import type {
  DbDialect,
  DbDriver,
  DbFindOptions,
  DbSession,
  DbTableSchema,
  DialectSql,
  MigrationEntry,
  MigrationRecord,
  SchemaVersionCheckResult,
  SchemaVersionRow,
} from './drivers/DbDriver.ts';
import * as sqliteDriver from './drivers/SqliteDriver.ts';
import * as schema from './Schema.ts';

export type {
  DbConnectOptions,
  DbDialect,
  DbDriver,
  DbDriverFactory,
  DbFindOptions,
  DbSession,
  DbTableSchema,
  DialectSql,
  MigrationEntry,
  MigrationRecord,
  SchemaVersionCheckResult,
  SchemaVersionCheckStatus,
  SchemaVersionRow,
} from './drivers/DbDriver.ts';

export { SCHEMA_VERSION_DDL, schemaVersionTable } from './Schema.ts';

/** 插件唯一名称标识。 */
export const name = 'db';

/** 插件语义化版本号。 */
export const version = '0.3.0';

/** Cordis 前置依赖注入声明（依赖 resources 提供数据根目录与 db 配置段）。 */
export const inject = ['resources'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L0',
    summary: '方言无关异步数据库基座（SQLite / MySQL 驱动、schema_version 校验与事务）',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: [],
    coreServices: ['resources'],
  },
  reads: {
    configKeys: [
      'config.db.dialect',
      'config.db.file',
      'plugins[db].dialect',
      'plugins[db].location',
      'plugins[db].readonly',
    ],
    envVars: [],
    tables: ['schema_version', 'db_migrations'],
    events: [],
  },
  writes: {
    tables: ['schema_version', 'db_migrations'],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: ['db'],
  },
  exits: {
    routes: [],
    tools: [],
    gates: [],
    lifecycle: 'hot-reloadable',
  },
  cleanup: 'ctx.effect 在卸载时调用 db.close() 优雅关闭底层数据库连接；SQLite 驱动工厂在模块加载时登记。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    db: DbService;  /** 统一异步数据库服务（方言无关仓储契约 + schema_version 校验 + 事务） */
  }
}

/** db 插件可选挂载参数。 */
export interface DbPluginConfig {
  readonly dialect?: DbDialect;    /** 覆盖使用的数据库方言（sqlite / mysql） */
  readonly location?: string;      /** 覆盖数据库路径或连接位置 */
  readonly readonly?: boolean;     /** 是否以只读预检模式打开连接 */
}

/** DbService 构造函数入参选项。 */
export interface DbServiceOptions {
  readonly dialect: DbDialect;     /** 目标数据库方言（sqlite / mysql） */
  readonly location: string;       /** 数据库文件路径、:memory: 或连接串 */
  readonly readonly?: boolean;     /** 是否以只读预检模式打开连接 */
}

//M 启动模块时向驱动注册表登记默认 SQLite 驱动（MySQL 驱动可按同样契约插件化接入）。
dbDriver.registerDriverFactory('sqlite', sqliteDriver.createSqliteDriver);

/**
 * 计算迁移 SQL 的跨平台归一化 SHA-256 摘要（防篡改校验）。
 * @param sqlText 迁移 SQL 原文。
 * @returns 十六进制 SHA-256 摘要。
 */
function getMigrationHash(sqlText: string): string {
  const normalized = sqlText.replaceAll('\r\n', '\n').trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/**
 * 解析并安全校验数据库落盘路径（默认落在数据目录下的 data/jimubots.db）。
 * @param root 数据根目录。
 * @param rawFile 配置中的相对路径或 :memory:。
 * @returns 绝对数据库路径或 :memory:。
 */
function resolveDbLocation(root: string, rawFile: string): string {
  //M `:memory:` 内存库与合法绝对路径直接透传，不拼接数据根目录。
  if (rawFile === ':memory:') return ':memory:';
  if (path.isAbsolute(rawFile)) return rawFile;

  const segments = rawFile.split(/[\\/]/u);
  //G 禁止通过相对路径或盘符逃逸数据根目录。
  if (rawFile.startsWith('\\') || /^[A-Za-z]:/u.test(rawFile) || segments.includes('..')) {
    throw new Error(`db：非法数据库路径：${rawFile}`);
  }
  return path.join(root, rawFile);
}

/**
 * 构造数据库 schema_version 版本不匹配时的中英文 Fail-Fast 错误信息（含独立迁移命令指引）。
 * @param component 组件名称。
 * @param storedVersion 数据库中已登记的版本号。
 * @param expectedVersion 当前代码期望的版本号。
 * @param dataDirHint 当前数据目录提示路径。
 * @returns 清晰的中英文错误提示文本。
 */
function buildVersionMismatchError(
  component: string,
  storedVersion: number,
  expectedVersion: number,
  dataDirHint: string,
): string {
  return [
    `[db] Schema 版本不匹配（Fail-Fast 拒绝启动）：组件 "${component}" 当前库版本为 v${String(storedVersion)}，`,
    `代码期望版本为 v${String(expectedVersion)}。严禁在业务启动路径自动升级表结构，请先执行独立迁移命令：`,
    `bun scripts/Db_Migrate.ts --data "${dataDirHint}" 或 jimubots db-migrate --data "${dataDirHint}"`,
    `(Schema version mismatch for "${component}": stored v${String(storedVersion)}, `,
    `expected v${String(expectedVersion)}; run standalone migration script before starting)`,
  ].join('');
}

/**
 * 构造老库缺少 schema_version 记录时的中英文 Fail-Fast 错误信息（严禁业务启动期偷跑 ALTER TABLE）。
 * @param component 组件名称。
 * @param expectedVersion 当前代码期望的版本号。
 * @param dataDirHint 当前数据目录提示路径。
 * @param hasVersionTable 是否已存在 schema_version 表但缺少对应组件行。
 * @returns 清晰的中英文错误提示文本。
 */
function buildLegacyMissingVersionError(
  component: string,
  expectedVersion: number,
  dataDirHint: string,
  hasVersionTable: boolean,
): string {
  let reasonZh = '缺少 schema_version 版本表';
  let reasonEn = 'missing schema_version table';
  //M 若版本表已存在但缺该组件记录，提示精确到具体组件名。
  if (hasVersionTable) {
    reasonZh = `schema_version 表缺少 "${component}" 版本记录`;
    reasonEn = `missing schema_version entry for "${component}"`;
  }
  return [
    `[db] 检测到已有旧版业务表但${reasonZh}（Fail-Fast 拒绝启动，组件 "${component}" 期望 v${String(expectedVersion)}）。`,
    '严禁在业务启动路径执行在线 ALTER TABLE 升级，请先运行独立迁移命令：',
    `bun scripts/Db_Migrate.ts --data "${dataDirHint}" 或 jimubots db-migrate --data "${dataDirHint}" `,
    `(Legacy database detected with ${reasonEn}; expected v${String(expectedVersion)}; `,
    'run standalone migration script before starting)',
  ].join('');
}

/**
 * 数据库核心服务：向业务插件提供方言无关的异步读写、schema_version 版本校验、迁移账本与事务能力。
 */
export class DbService extends cordis.Service implements DbSession {
  readonly dialect: DbDialect;                                                 /** 当前生效的数据库方言 */
  readonly location: string;                                                   /** 数据库文件路径或连接位置 */
  private readonly readonlyMode: boolean;                                      /** 是否以只读预检模式打开连接 */
  private readonly pendingMigrations = new Map<string, MigrationEntry[]>();    /** 插件名 → 待执行迁移清单 */
  private readonly factory: dbDriver.DbDriverFactory;                          /** 当前方言对应的驱动建连工厂 */
  private driver: DbDriver | undefined;                                        /** 已建立连接的底层异步驱动实例 */

  /**
   * 校验注册表并准备异步建连，并在 Cordis 卸载时自动优雅关闭。
   * @param ctx Cordis 上下文。
   * @param options 建连选项（含 dialect、location 与可选 readonly）。
   */
  constructor(ctx: cordis.Context, options: DbServiceOptions) {
    super(ctx, 'db');
    const factory = dbDriver.getDriverFactory(options.dialect);
    //G 方言驱动尚未注册时立即明确报错（如配置 mysql 但尚未挂载 MysqlDriver）。
    if (factory === undefined) {
      throw new Error(
        `db：尚未注册 ${options.dialect} 驱动（当前已注册：${dbDriver.listRegisteredDialects().join(', ')}）`,
      );
    }

    this.dialect = options.dialect;
    this.location = options.location;
    this.readonlyMode = options.readonly === true;
    this.factory = factory;
    //M 绑定 Cordis 生命周期副作用，确保插件卸载或进程退出时优雅关闭数据库。
    ctx.effect(() => {
      return async () => {
        await this.close();
      };
    });
  }

  /**
   * 异步建立底层驱动连接（不在连接阶段写入任何表，确保 Fail-Fast 场景对老库零篡改）。
   */
  async init(): Promise<void> {
    if (this.driver !== undefined) return;

    const drv = await this.factory({
      dialect: this.dialect,          /** 目标数据库方言 */
      location: this.location,        /** 数据库文件路径或连接串 */
      readonly: this.readonlyMode,    /** 是否为只读预检连接 */
    });
    this.driver = drv;
  }

  /**
   * 贯彻 `#762` 数据库铁律：校验指定业务组件的 schema_version 版本状态。
   * 1. 若 schema_version 存在且有该组件记录：版本一致放行，版本不一致立即 Fail-Fast 报错且不改库；
   * 2. 若无该组件记录：先调用 detectLegacyTablesFn 检测是否已有旧业务表，有则立即 Fail-Fast 报错且不改库；
   * 3. 确认为全新空库时，在事务中创建 schema_version 表、调用 initLatestTablesFn 建最新版表结构并写入版本号。
   * @param component 业务组件或插件名（如 'bots'）。
   * @param expectedVersion 当前代码期望的整数版本号（必须 ≥ 1）。
   * @param initLatestTablesFn 全新空库建最新版表结构回调。
   * @param detectLegacyTablesFn 检测是否已存在未登记版本的旧业务表回调。
   * @returns 版本核验结果（initialized 或 ok）。
   */
  async ensureSchemaVersion(
    component: string,
    expectedVersion: number,
    initLatestTablesFn: () => Promise<void> | void,
    detectLegacyTablesFn: () => Promise<boolean> | boolean,
  ): Promise<SchemaVersionCheckResult> {
    const cleanComponent = component.trim();
    //G 拦截空组件名或非正整数期望版本号，防止 schema_version 写入脏主键或非法版本。
    if (cleanComponent.length === 0) {
      throw new Error('db：schema_version 组件名不能为空');
    }
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error(`db：${cleanComponent} 期望版本号必须为正整数`);
    }

    const drv = this.requireDriver();
    const dataDirHint = this.ctx.resources?.root ?? '<数据目录>';
    const hasVersionTable = await drv.tableExists(schema.schemaVersionTable.tableName);

    //M 分支 1：schema_version 表已存在时，优先读取并比对当前组件版本号。
    if (hasVersionTable) {
      const storedRecord = await drv.findOne(schema.schemaVersionTable, { component: cleanComponent });
      if (storedRecord !== undefined) {
        if (storedRecord.version === expectedVersion) {
          return {
            component: cleanComponent,    /** 核验通过的组件名称 */
            status: 'ok',                 /** 核验结果：版本一致 */
            version: expectedVersion,     /** 当前生效表结构版本号 */
          };
        }

        //G 版本号不一致立即 Fail-Fast 拒绝启动，严禁运行期执行在线表结构变更。
        throw new Error(buildVersionMismatchError(cleanComponent, storedRecord.version, expectedVersion, dataDirHint));
      }
    }

    //M 分支 2：无当前组件版本记录时，先只读探测是否存在历史遗留业务表。
    const hasLegacyTables = await detectLegacyTablesFn();
    if (hasLegacyTables) {
      //G 老库缺失 schema_version 或缺少组件登记时立即 Fail-Fast 退出，且绝不改动旧库任何字节/表结构。
      throw new Error(buildLegacyMissingVersionError(cleanComponent, expectedVersion, dataDirHint, hasVersionTable));
    }

    //M 分支 3：确认为全新空库，在同一事务内创建 schema_version、建最新版业务表并写入当前期望版本。
    const schemaVersionSql = dbDriver.resolveDialectSql(schema.SCHEMA_VERSION_DDL, this.dialect);
    await drv.transaction(async () => {
      if (!hasVersionTable) {
        await drv.executeDdl(schemaVersionSql);
      }
      await initLatestTablesFn();
      await drv.upsert(
        schema.schemaVersionTable,
        {
          component: cleanComponent,    /** 写入版本表的组件主键 */
          version: expectedVersion,     /** 初始化的期望表结构版本 */
          updatedAt: Date.now(),        /** 初始化完成毫秒时间戳 */
        },
        'component',
        ['version', 'updatedAt'],
      );
    });

    return {
      component: cleanComponent,    /** 初始化完成的组件名称 */
      status: 'initialized',        /** 核验结果：空库已建表写版本 */
      version: expectedVersion,     /** 当前生效表结构版本号 */
    };
  }

  /**
   * 按物理表名读取 schema_version 中的单条组件版本记录（表不存在或记录缺失时返回 undefined）。
   * @param component 组件或业务插件名称。
   * @returns 版本记录行或 undefined。
   */
  async getSchemaVersion(component: string): Promise<SchemaVersionRow | undefined> {
    const cleanComponent = component.trim();
    if (cleanComponent.length === 0) return undefined;

    const drv = this.requireDriver();
    const hasVersionTable = await drv.tableExists(schema.schemaVersionTable.tableName);
    if (!hasVersionTable) return undefined;

    return drv.findOne(schema.schemaVersionTable, { component: cleanComponent });
  }

  /**
   * 检测指定物理数据表是否已存在于当前数据库中（方言无关抽象）。
   * @param tableName 物理数据库表名。
   * @returns 表存在返回 true，否则返回 false。
   */
  async tableExists(tableName: string): Promise<boolean> {
    return this.requireDriver().tableExists(tableName);
  }

  /**
   * 按当前数据库方言解析并拆段执行 DDL 建表或迁移语句。
   * @param sqlDef 跨方言 DDL 定义。
   */
  async executeDdl(sqlDef: DialectSql): Promise<void> {
    const resolvedSql = dbDriver.resolveDialectSql(sqlDef, this.dialect);
    await this.requireDriver().executeDdl(resolvedSql);
  }

  /**
   * 登记业务插件的一条底层迁移（支持字符串或按方言映射 DDL，版本号从 1 连续递增）。
   * @param plugin 业务插件名。
   * @param migration 迁移条目。
   */
  registerMigration(plugin: string, migration: MigrationEntry): void {
    const cleanPlugin = plugin.trim();
    //G 拒绝空插件名或非正整数迁移版本号，保证迁移账本命名空间严谨。
    if (cleanPlugin.length === 0) {
      throw new Error('db：迁移插件名不能为空');
    }
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(`db：${cleanPlugin} 迁移版本号必须为正整数`);
    }

    let list = this.pendingMigrations.get(cleanPlugin);
    if (list === undefined) {
      list = [];
      this.pendingMigrations.set(cleanPlugin, list);
    }

    //G 禁止同一插件重复注册相同版本号的迁移条目。
    const dup = list.find((item) => item.version === migration.version);
    if (dup !== undefined) {
      throw new Error(`db：${cleanPlugin} 重复登记了版本 ${String(migration.version)} 的迁移`);
    }
    list.push({
      version: migration.version,    /** 连续正整数迁移版本号 */
      sql: migration.sql,            /** 跨方言迁移 SQL 定义 */
    });
    list.sort((a, b) => a.version - b.version);
  }

  /**
   * 按插件与版本顺序异步执行全部已登记迁移：已应用版本校验 SHA-256 防篡改，未应用版本原子执行并落账。
   */
  async runMigrations(): Promise<void> {
    const drv = this.requireDriver();
    await drv.ensureLedger();

    for (const [plugin, migrations] of this.pendingMigrations.entries()) {
      const applied = await drv.listAppliedMigrations(plugin);
      //G 库内已应用迁移数超过代码当前声明数时拒绝继续，防止版本回退或漏登记。
      if (applied.length > migrations.length) {
        throw new Error(`db：${plugin} 数据库已应用迁移数多于当前代码声明`);
      }

      for (let idx = 0; idx < migrations.length; idx += 1) {
        const expectedVersion = idx + 1;
        const entry = migrations[idx];
        //G 强制迁移版本号从 1 连续递增，禁止跳号。
        if (entry.version !== expectedVersion) {
          throw new Error(`db：${plugin} 迁移版本必须从 1 连续递增，期望 ${String(expectedVersion)}`);
        }

        const resolvedSql = dbDriver.resolveDialectSql(entry.sql, this.dialect);
        const hash = getMigrationHash(resolvedSql);
        const existing = applied[idx];
        if (existing !== undefined) {
          //G 防篡改校验：已执行过的历史迁移内容若被改动，立即拒绝启动。
          if (existing.version !== expectedVersion || existing.hash !== hash) {
            throw new Error(`db：${plugin} 迁移 v${String(expectedVersion)} 校验和不匹配（可能被篡改）`);
          }
          continue;
        }

        //M 仅对尚未落账的新版本迁移执行 SQL 并写入账本。
        await drv.applyMigration(plugin, expectedVersion, hash, resolvedSql);
      }
    }
  }

  /**
   * 向底层方言驱动委托插入单行记录。
   * @param table 方言无关表结构描述符。
   * @param row 待插入行对象。
   */
  async insert<TRow extends object>(table: DbTableSchema<TRow>, row: TRow): Promise<void> {
    return this.requireDriver().insert(table, row);
  }

  /**
   * 向底层方言驱动委托按冲突主键执行插入或更新（UPSERT）。
   * @param table 方言无关表结构描述符。
   * @param row 行数据对象。
   * @param conflictKey 冲突检测主键属性名。
   * @param updateKeys 冲突时需要更新的字段属性名列表。
   */
  async upsert<TRow extends object>(
    table: DbTableSchema<TRow>,
    row: TRow,
    conflictKey: keyof TRow & string,
    updateKeys: ReadonlyArray<keyof TRow & string>,
  ): Promise<void> {
    return this.requireDriver().upsert(table, row, conflictKey, updateKeys);
  }

  /**
   * 向底层方言驱动委托按过滤条件批量更新记录。
   * @param table 方言无关表结构描述符。
   * @param values 待更新字段集合。
   * @param where 过滤条件。
   * @returns 受影响记录行数。
   */
  async updateWhere<TRow extends object>(
    table: DbTableSchema<TRow>,
    values: Partial<TRow>,
    where: Partial<TRow>,
  ): Promise<number> {
    return this.requireDriver().updateWhere(table, values, where);
  }

  /**
   * 向底层方言驱动委托查询匹配条件的首条记录。
   * @param table 方言无关表结构描述符。
   * @param where 等值过滤条件。
   * @returns 匹配首行或 undefined。
   */
  async findOne<TRow extends object>(table: DbTableSchema<TRow>, where: Partial<TRow>): Promise<TRow | undefined> {
    return this.requireDriver().findOne(table, where);
  }

  /**
   * 向底层方言驱动委托按过滤、排序与条数上限查询多条记录。
   * @param table 方言无关表结构描述符。
   * @param options 查询过滤与分页选项。
   * @returns 匹配记录数组。
   */
  async findMany<TRow extends object>(table: DbTableSchema<TRow>, options?: DbFindOptions<TRow>): Promise<TRow[]> {
    return this.requireDriver().findMany(table, options);
  }

  /**
   * 向底层方言驱动委托执行只读参数化 SQL 查询。
   * @param sqlText SQL 查询文本。
   * @param params 位置参数数组。
   * @returns 查询行记录数组。
   */
  async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params?: readonly unknown[],
  ): Promise<TRow[]> {
    return this.requireDriver().query<TRow>(sqlText, params);
  }

  /**
   * 向底层方言驱动委托执行写操作参数化 SQL 语句。
   * @param sqlText SQL 语句文本。
   * @param params 位置参数数组。
   * @returns 包含变更行数的结果对象。
   */
  async execute(sqlText: string, params?: readonly unknown[]): Promise<{ changes: number }> {
    return this.requireDriver().execute(sqlText, params);
  }

  /**
   * 在异步数据库事务内执行回调，异常自动回滚。
   * @param fn 事务内异步或同步读写回调。
   * @returns 回调返回值。
   */
  async transaction<T>(fn: (tx: DbSession) => Promise<T> | T): Promise<T> {
    return this.requireDriver().transaction(fn);
  }

  /**
   * 列出迁移账本中的已执行记录。
   * @param plugin 可选插件过滤名。
   * @returns 迁移历史记录列表。
   */
  async listMigrations(plugin?: string): Promise<MigrationRecord[]> {
    return this.requireDriver().listAppliedMigrations(plugin);
  }

  /**
   * 优雅关闭底层数据库连接。
   */
  async close(): Promise<void> {
    if (this.driver === undefined) return;

    await this.driver.close();
  }

  /**
   * 获取已初始化的底层异步数据库驱动句柄，未完成 init 时显式报错。
   * @returns 已就绪的 DbDriver 实例。
   */
  private requireDriver(): DbDriver {
    if (this.driver === undefined) {
      throw new Error('db：驱动尚未完成初始化');
    }
    return this.driver;
  }
}

/** 注册指定方言的数据库驱动工厂（透传 DbDriver 注册契约）。 */
export const registerDriverFactory = dbDriver.registerDriverFactory;

/** 注销指定方言的数据库驱动工厂（供测试环境隔离使用）。 */
export const unregisterDriverFactory = dbDriver.unregisterDriverFactory;

/** 列出当前已注册的数据库方言标识集合。 */
export const listRegisteredDialects = dbDriver.listRegisteredDialects;

/**
 * 挂载 db 插件：依据 config.yaml 的 db 段与插件参数创建并异步初始化 DbService。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件覆盖配置。
 */
export async function apply(ctx: cordis.Context, rawConfig?: unknown): Promise<void> {
  const cfg = ctx.resources.config.db;
  let dialect: DbDialect = cfg.dialect;
  let rawFile = cfg.file;
  let readonlyMode = false;

  //M 允许通过插件挂载参数局部覆盖方言、数据库位置或只读预检标志。
  if (checks.isRecord(rawConfig)) {
    if (rawConfig.dialect === 'sqlite' || rawConfig.dialect === 'mysql') {
      dialect = rawConfig.dialect;
    }
    if (typeof rawConfig.location === 'string' && rawConfig.location.trim().length > 0) {
      rawFile = rawConfig.location.trim();
    }
    if (rawConfig.readonly === true) {
      readonlyMode = true;
    }
  }

  //M 校验并解析最终数据库路径，随后装配 Cordis DbService 并建立底层驱动连接。
  const location = resolveDbLocation(ctx.resources.root, rawFile);
  const service = new DbService(ctx, {
    dialect,                   /** 目标数据库方言 */
    location,                  /** 解析后的数据库文件或连接位置 */
    readonly: readonlyMode,    /** 是否以只读预检模式建连 */
  });
  await service.init();
}
