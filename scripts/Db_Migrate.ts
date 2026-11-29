/**
 * JimuBots 独立数据库离线迁移脚本（#762 铁律配套工具）：
 * 负责将历史老库（如缺少 schema_version、缺少 sessions.meta_json 的 v1 库，或缺少分叉/节点列的 v2 库）
 * 安全迁移至最新版（v3）并登记 schema_version；支持 `--data <dir>`、`--dry-run` 预检与幂等重跑。
 * 严禁在业务启动路径内执行在线 ALTER TABLE。
 *
 * 用法：
 *   bun scripts/Db_Migrate.ts --data <数据目录> [--dry-run]
 *   jimubots db-migrate --data <数据目录> [--dry-run]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as botsSchema from '../src/plugins/agent-core/BotsSchema.ts';
import * as dbPlugin from '../src/plugins/db/index.ts';
import type { DbDialect, DialectSql } from '../src/plugins/db/index.ts';
import * as resourcesMod from '../src/Resources.ts';
import * as checks from '../src/utils/Checks.ts';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 严禁作为数据目录路径段出现的旧版受保护目录名（小写归一化匹配）。 */
const FORBIDDEN_DATA_SEGMENTS = new Set(['jmbotsdata', 'jmbotsdatas4']);

/** 合法 SQL 表名标识校验正则（防 PRAGMA 拼接注入）。 */
const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** 独立迁移命令帮助文案。 */
const MIGRATE_USAGE_TEXT = [
  '用法：',
  '  bun scripts/Db_Migrate.ts [--data <数据目录>] [--dry-run]',
  '  jimubots db-migrate [--data <数据目录>] [--dry-run]',
  '',
  '参数：',
  `  --data <dir>   指定数据根目录（默认 ${checks.DEFAULT_DATA_DIR_NAME}，内部读取 config.yaml 的 db 配置）`,
  '  --dry-run      仅执行只读预检并输出待迁移步骤，不创建或修改数据库文件',
  '  -h, --help     显示本帮助信息',
].join('\n');

/** 独立补建最新版（v3）sessions 表的跨方言 DDL（用于极端缺表修复）。 */
const BOTS_CREATE_SESSIONS_DDL: DialectSql = {
  sqlite: [
    'CREATE TABLE IF NOT EXISTS `sessions` (',
    '  `id` text PRIMARY KEY NOT NULL,',                    /** 会话主键 ID */
    '  `bot_id` text NOT NULL,',                            /** 所属机器人配置 ID */
    '  `bot_name` text NOT NULL,',                          /** 所属机器人显示名称 */
    '  `workspace` text NOT NULL,',                         /** 绑定授权工作区名称 */
    '  `model` text NOT NULL,',                             /** 本会话使用的模型标识 */
    '  `state` text NOT NULL,',                             /** 会话当前运行状态 */
    '  `steps` integer NOT NULL,',                          /** 累计模型推理步数 */
    '  `reply` text NOT NULL,',                             /** 最近一轮最终回复文本 */
    '  `transcript_json` text NOT NULL,',                   /** 序列化完整消息轨迹 JSON */
    "  `meta_json` text NOT NULL DEFAULT '{}',",            /** 插件扩展元数据 JSON */
    "  `kind` text NOT NULL DEFAULT 'front',",              /** 会话类型（front / background） */
    "  `origin_session_id` text NOT NULL DEFAULT '',",      /** 最初源会话 ID */
    "  `fork_from_node_id` text NOT NULL DEFAULT '',",      /** 分叉来源锚点节点 ID */
    "  `task_id` text NOT NULL DEFAULT '',",                /** 可选关联任务 ID */
    '  `created_at` integer NOT NULL,',                     /** 会话创建毫秒时间戳 */
    '  `updated_at` integer NOT NULL',                      /** 会话最近更新毫秒时间戳 */
    ');',
  ].join('\n'),                                                 /** SQLite 最新版 sessions 建表 DDL */
  mysql: [
    'CREATE TABLE IF NOT EXISTS `sessions` (',
    '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                    /** 会话主键 ID（VARCHAR 191） */
    '  `bot_id` VARCHAR(191) NOT NULL,',                            /** 所属机器人配置 ID */
    '  `bot_name` VARCHAR(255) NOT NULL,',                          /** 所属机器人显示名称 */
    '  `workspace` VARCHAR(191) NOT NULL,',                         /** 绑定授权工作区名称 */
    '  `model` VARCHAR(255) NOT NULL,',                             /** 本会话使用的模型标识 */
    '  `state` VARCHAR(64) NOT NULL,',                              /** 会话当前运行状态 */
    '  `steps` INT NOT NULL,',                                      /** 累计模型推理步数 */
    '  `reply` MEDIUMTEXT NOT NULL,',                               /** 最近一轮最终回复正文 */
    '  `transcript_json` LONGTEXT NOT NULL,',                       /** 序列化完整消息轨迹 JSON */
    '  `meta_json` LONGTEXT NOT NULL,',                             /** 插件扩展元数据 JSON */
    "  `kind` VARCHAR(32) NOT NULL DEFAULT 'front',",               /** 会话类型（front / background） */
    "  `origin_session_id` VARCHAR(191) NOT NULL DEFAULT '',",      /** 最初源会话 ID */
    "  `fork_from_node_id` VARCHAR(191) NOT NULL DEFAULT '',",      /** 分叉来源锚点节点 ID */
    "  `task_id` VARCHAR(191) NOT NULL DEFAULT '',",                /** 可选关联任务 ID */
    '  `created_at` BIGINT NOT NULL,',                              /** 会话创建毫秒时间戳 */
    '  `updated_at` BIGINT NOT NULL',                               /** 会话最近更新毫秒时间戳 */
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
  ].join('\n'),                                                 /** MySQL 最新版 sessions 建表 DDL */
};

/** 独立补建最新版（v3）messages 表的跨方言 DDL（用于缺少 messages 表的老库补齐）。 */
const BOTS_CREATE_MESSAGES_DDL: DialectSql = {
  sqlite: [
    'CREATE TABLE IF NOT EXISTS `messages` (',
    '  `id` text PRIMARY KEY NOT NULL,',                /** 消息主键 ID */
    '  `session_id` text NOT NULL,',                    /** 所属会话外键 ID */
    '  `bot_id` text NOT NULL,',                        /** 处理消息机器人 ID */
    '  `bot_name` text NOT NULL,',                      /** 处理消息机器人名称 */
    '  `sender` text NOT NULL,',                        /** 入站消息发送方标识 */
    '  `workspace` text NOT NULL,',                     /** 本轮消息生效工作区名 */
    '  `text` text NOT NULL,',                          /** 用户入站消息正文 */
    '  `reply` text NOT NULL,',                         /** 机器人本轮最终回复正文 */
    '  `status` text NOT NULL,',                        /** 消息处理状态 */
    '  `tool_records_json` text NOT NULL,',             /** 工具调用明细 JSON */
    "  `turn_node_id` text NOT NULL DEFAULT '',",       /** 本轮完结可寻址节点 ID */
    '  `created_at` integer NOT NULL,',                 /** 消息创建毫秒时间戳 */
    '  `updated_at` integer NOT NULL',                  /** 消息最近更新毫秒时间戳 */
    ');',
  ].join('\n'),                                         /** SQLite 最新版 messages 建表 DDL */
  mysql: [
    'CREATE TABLE IF NOT EXISTS `messages` (',
    '  `id` VARCHAR(191) NOT NULL PRIMARY KEY,',                /** 消息主键 ID（VARCHAR 191） */
    '  `session_id` VARCHAR(191) NOT NULL,',                    /** 所属会话外键 ID */
    '  `bot_id` VARCHAR(191) NOT NULL,',                        /** 处理消息机器人 ID */
    '  `bot_name` VARCHAR(255) NOT NULL,',                      /** 处理消息机器人名称 */
    '  `sender` VARCHAR(191) NOT NULL,',                        /** 入站消息发送方标识 */
    '  `workspace` VARCHAR(191) NOT NULL,',                     /** 本轮消息生效工作区名 */
    '  `text` MEDIUMTEXT NOT NULL,',                            /** 用户入站消息正文 */
    '  `reply` MEDIUMTEXT NOT NULL,',                           /** 机器人本轮最终回复正文 */
    '  `status` VARCHAR(64) NOT NULL,',                         /** 消息处理状态 */
    '  `tool_records_json` LONGTEXT NOT NULL,',                 /** 工具调用明细 JSON */
    "  `turn_node_id` VARCHAR(191) NOT NULL DEFAULT '',",       /** 本轮完结可寻址节点 ID */
    '  `created_at` BIGINT NOT NULL,',                          /** 消息创建毫秒时间戳 */
    '  `updated_at` BIGINT NOT NULL,',                          /** 消息最近更新毫秒时间戳 */
    '  INDEX `idx_messages_session_id` (`session_id`),',        /** 按会话 ID 检索消息索引 */
    '  INDEX `idx_messages_turn_node_id` (`turn_node_id`)',     /** 按可寻址分叉节点检索索引 */
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;',
  ].join('\n'),                                                 /** MySQL 最新版 messages 建表 DDL */
};

/** 迁移计划原子步骤标识符类型。 */
type MigrationStepKind =
  | 'create-schema-version'
  | 'init-latest-tables'
  | 'create-sessions-latest'
  | 'add-sessions-meta-json'
  | 'add-sessions-kind'
  | 'add-sessions-origin-session-id'
  | 'add-sessions-fork-from-node-id'
  | 'add-sessions-task-id'
  | 'create-messages-latest'
  | 'add-messages-turn-node-id'
  | 'upsert-schema-version';

/** 按需补列检查规则描述符。 */
interface ColumnMigrationRule {
  readonly columnName: string;          /** 物理数据库列名 */
  readonly stepKind: MigrationStepKind; /** 缺失该列时触发的迁移步骤标识 */
}

/** sessions 表按版本累计演进所需的物理列检查清单（v1 -> v2 -> v3）。 */
const SESSION_COLUMN_RULES: readonly ColumnMigrationRule[] = [
  { columnName: 'meta_json', stepKind: 'add-sessions-meta-json' },                    /** v2 扩展元数据列 */
  { columnName: 'kind', stepKind: 'add-sessions-kind' },                              /** v3 前/后台类型列 */
  { columnName: 'origin_session_id', stepKind: 'add-sessions-origin-session-id' },    /** v3 最初源会话 ID 列 */
  { columnName: 'fork_from_node_id', stepKind: 'add-sessions-fork-from-node-id' },    /** v3 分叉来源节点列 */
  { columnName: 'task_id', stepKind: 'add-sessions-task-id' },                        /** v3 可选关联任务 ID 列 */
];

/** messages 表按版本累计演进所需的物理列检查清单（v2 -> v3）。 */
const MESSAGE_COLUMN_RULES: readonly ColumnMigrationRule[] = [
  { columnName: 'turn_node_id', stepKind: 'add-messages-turn-node-id' },              /** v3 轮次节点 ID 列 */
];

/** 单步迁移标识对应的跨方言 DDL 映射表（仅在本离线脚本中使用）。 */
const STEP_DDL_MAP: Partial<Record<MigrationStepKind, DialectSql>> = {
  'create-schema-version': dbPlugin.SCHEMA_VERSION_DDL,
  'init-latest-tables': botsSchema.BOTS_LATEST_DDL,
  'create-sessions-latest': BOTS_CREATE_SESSIONS_DDL,
  'add-sessions-meta-json': {
    sqlite: "ALTER TABLE `sessions` ADD COLUMN `meta_json` text NOT NULL DEFAULT '{}';",  /** SQLite 补列 DDL */
    mysql: 'ALTER TABLE `sessions` ADD COLUMN `meta_json` LONGTEXT NOT NULL;',              /** MySQL 补列 DDL */
  },
  'add-sessions-kind': {
    sqlite: "ALTER TABLE `sessions` ADD COLUMN `kind` text NOT NULL DEFAULT 'front';",             /** SQLite 补列 */
    mysql: "ALTER TABLE `sessions` ADD COLUMN `kind` VARCHAR(32) NOT NULL DEFAULT 'front';",       /** MySQL 补列 */
  },
  'add-sessions-origin-session-id': {
    sqlite: "ALTER TABLE `sessions` ADD COLUMN `origin_session_id` text NOT NULL DEFAULT '';",          /** SQLite */
    mysql: "ALTER TABLE `sessions` ADD COLUMN `origin_session_id` VARCHAR(191) NOT NULL DEFAULT '';",   /** MySQL */
  },
  'add-sessions-fork-from-node-id': {
    sqlite: "ALTER TABLE `sessions` ADD COLUMN `fork_from_node_id` text NOT NULL DEFAULT '';",          /** SQLite */
    mysql: "ALTER TABLE `sessions` ADD COLUMN `fork_from_node_id` VARCHAR(191) NOT NULL DEFAULT '';",   /** MySQL */
  },
  'add-sessions-task-id': {
    sqlite: "ALTER TABLE `sessions` ADD COLUMN `task_id` text NOT NULL DEFAULT '';",             /** SQLite 补列 DDL */
    mysql: "ALTER TABLE `sessions` ADD COLUMN `task_id` VARCHAR(191) NOT NULL DEFAULT '';",      /** MySQL 补列 DDL */
  },
  'create-messages-latest': BOTS_CREATE_MESSAGES_DDL,
  'add-messages-turn-node-id': {
    sqlite: "ALTER TABLE `messages` ADD COLUMN `turn_node_id` text NOT NULL DEFAULT '';",             /** SQLite 补列 */
    mysql: "ALTER TABLE `messages` ADD COLUMN `turn_node_id` VARCHAR(191) NOT NULL DEFAULT '';",      /** MySQL 补列 */
  },
};

/** 迁移步骤标识 → 可读中文操作说明映射表。 */
const STEP_LABELS: Record<MigrationStepKind, string> = {
  'create-schema-version': '创建 schema_version 版本登记表',                    /** 创建版本表步骤说明 */
  'init-latest-tables': '初始化最新版 sessions 与 messages 业务表',              /** 空库初始化步骤说明 */
  'create-sessions-latest': '创建最新版 sessions 表（含分叉溯源列）',            /** 补建会话表步骤说明 */
  'add-sessions-meta-json': '为旧版 sessions 表新增 meta_json 扩展列',           /** v1->v2 补列说明 */
  'add-sessions-kind': '为旧版 sessions 表新增 kind 会话类型列',                 /** v2->v3 补列说明 */
  'add-sessions-origin-session-id': '为旧版 sessions 表新增 origin_session_id',  /** v2->v3 补列说明 */
  'add-sessions-fork-from-node-id': '为旧版 sessions 表新增 fork_from_node_id',  /** v2->v3 补列说明 */
  'add-sessions-task-id': '为旧版 sessions 表新增 task_id 关联任务列',           /** v2->v3 补列说明 */
  'create-messages-latest': '补建最新版 messages 消息表（含 turn_node_id）',     /** 补建消息表步骤说明 */
  'add-messages-turn-node-id': '为旧版 messages 表新增 turn_node_id 节点列',     /** v2->v3 补列说明 */
  'upsert-schema-version': '写入并更新 schema_version (bots -> v3)',             /** 写入版本号步骤说明 */
};

/** 解析后的数据库迁移 CLI 参数。 */
export interface DbMigrateCliOptions {
  readonly dataDir: string;    /** 目标数据根目录路径 */
  readonly dryRun: boolean;    /** 是否仅作只读预检而不改动数据库 */
  readonly help: boolean;      /** 是否请求打印命令行帮助 */
}

/** 编程调用 runBotsMigration 的输入配置。 */
export interface RunBotsMigrationOptions {
  readonly dataDir: string;       /** 数据根目录路径 */
  readonly dryRun?: boolean;      /** 是否启用预检模式（默认 false） */
  readonly dialect?: DbDialect;   /** 可选覆盖数据库方言 */
  readonly location?: string;     /** 可选覆盖数据库文件或连接位置 */
}

/** 单次数据库迁移执行或预检结果摘要。 */
export interface DbMigrateReport {
  readonly status: 'up-to-date' | 'migrated' | 'planned';    /** 执行结果状态（无需迁移/已完成/预检计划） */
  readonly component: string;                                /** 目标组件名称（固定为 bots） */
  readonly dialect: DbDialect;                               /** 当前生效的数据库方言 */
  readonly location: string;                                 /** 数据库文件路径或连接位置 */
  readonly fromVersion: number;                              /** 迁移前版本号（0=空库，1=无版本老库或v1，2=v2） */
  readonly toVersion: number;                                /** 目标期望版本号（当前为 3） */
  readonly actions: readonly string[];                       /** 已执行或计划执行的操作说明列表 */
  readonly message: string;                                  /** 中文结果汇总提示信息 */
}

/**
 * 判断候选路径是否与受保护目录相同或位于其内部（兼容跨平台大小写差异）。
 * @param candidate 归一化绝对路径。
 * @param blockedRoot 受保护根目录绝对路径。
 * @returns 命中受保护路径返回 true。
 */
function isSameOrInside(candidate: string, blockedRoot: string): boolean {
  const normCandidate = path.resolve(candidate).toLowerCase();
  const normBlocked = path.resolve(blockedRoot).toLowerCase();
  if (normCandidate === normBlocked) return true;

  return normCandidate.startsWith(normBlocked + path.sep);
}

/**
 * 校验迁移目标目录安全性：严禁包含 `..` 穿越或触碰受保护的旧版数据目录（jmbotsData / jmbotsDataS4）与旧仓库。
 * @param rawInput 原始输入的目录或文件路径。
 * @param resolvedPath 解析后的绝对路径。
 * @param repoRoot 仓库根目录（默认 REPO_ROOT）。
 * @returns 命中护栏时返回中文错误说明，安全放行返回 undefined。
 */
export function getBlockedMigratePathReason(
  rawInput: string,
  resolvedPath: string,
  repoRoot: string = REPO_ROOT,
): string | undefined {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) return '数据目录 --data 不能为空';

  //G 入口拦截任何含 `..` 路径段的输入，防止目录穿越访问外部文件。
  for (const inputCandidate of [trimmed, resolvedPath]) {
    const segments = inputCandidate.split(/[\\/]+/u);
    if (segments.includes('..')) return `路径安全护栏拦截：禁止包含目录穿越段 \`..\`（${rawInput}）`;

    for (const seg of segments) {
      if (FORBIDDEN_DATA_SEGMENTS.has(seg.toLowerCase())) {
        return `路径安全护栏拦截：严禁触碰受保护旧版数据目录 ${seg}（${resolvedPath}）`;
      }
    }
  }

  const sourceRoot = path.resolve(repoRoot, '..');
  const aidataRoot = path.resolve(repoRoot, '..', '..');
  const protectedDirs = [
    path.join(sourceRoot, 'jmbots'),
    path.join(sourceRoot, 'jimubox'),
    path.join(aidataRoot, 'AIJMBots', 'jmbotsData'),
    path.join(aidataRoot, 'AIJMBots', 'jmbotsDataS4'),
  ];
  for (const blockedDir of protectedDirs) {
    if (isSameOrInside(resolvedPath, blockedDir)) return `路径安全护栏拦截：严禁操作受保护目录 ${blockedDir}`;
  }

  return undefined;
}

/**
 * 安全解析并校验迁移目标数据库物理路径（与 DbService 口径完全一致）。
 * @param root 数据根目录绝对路径。
 * @param rawFile 配置中的数据库相对路径或 `:memory:`。
 * @returns 解析后的数据库绝对路径或 `:memory:`。
 */
function resolveMigrationDbLocation(root: string, rawFile: string): string {
  if (rawFile === ':memory:') return ':memory:';
  if (path.isAbsolute(rawFile)) return rawFile;

  const segments = rawFile.split(/[\\/]/u);
  if (rawFile.startsWith('\\') || /^[A-Za-z]:/u.test(rawFile) || segments.includes('..')) {
    throw new Error(`db-migrate：非法的数据库路径配置：${rawFile}`);
  }
  return path.join(root, rawFile);
}

/**
 * 解析独立迁移命令参数（支持 `--data <dir>`、`--data=<dir>`、`--dry-run` 与 `--help`）。
 * @param args 命令行参数切片（不含运行时与脚本/子命令名）。
 * @returns 校验后的迁移 CLI 参数对象。
 */
export function parseDbMigrateArgs(args: readonly string[]): DbMigrateCliOptions {
  let dataDir = checks.DEFAULT_DATA_DIR_NAME;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--dry-run' || arg === '--dry_run') {
      dryRun = true;
      continue;
    }
    if (arg.startsWith('--dry-run=') || arg.startsWith('--dry_run=')) {
      const flagVal = arg.split('=')[1] ?? '';
      dryRun = flagVal === 'true' || flagVal === 'yes' || flagVal === '1';
      continue;
    }
    if (arg === '--data') {
      const nextVal = args[i + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('参数 --data 后面必须指定数据目录路径');
      }
      dataDir = nextVal.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--data=')) {
      dataDir = arg.slice('--data='.length).trim();
      continue;
    }

    throw new Error(`db-migrate 不支持的命令行参数：${arg}`);
  }

  //G 对非帮助模式立即做路径护栏与目录穿越校验。
  if (!help) {
    const resolvedDir = path.resolve(dataDir);
    const blockedReason = getBlockedMigratePathReason(dataDir, resolvedDir);
    if (blockedReason !== undefined) {
      throw new Error(blockedReason);
    }
  }

  return {
    dataDir,    /** 目标数据目录 */
    dryRun,     /** 是否为预检模式 */
    help,       /** 是否输出帮助 */
  };
}

/**
 * 按当前数据库方言只读探测指定数据表的全部物理列名集合（严禁放在业务启动路径内）。
 * @param db 已初始化的 DbService 实例。
 * @param tableName 目标物理表名。
 * @returns 表中已存在的列名集合（小写/原始名按表定义保留）。
 */
async function inspectTableColumns(db: dbPlugin.DbService, tableName: string): Promise<Set<string>> {
  if (!SAFE_SQL_IDENT.test(tableName)) {
    throw new Error(`db-migrate：非法表名：${tableName}`);
  }

  const colNames = new Set<string>();
  if (db.dialect === 'sqlite') {
    const rows = await db.query<{ name?: unknown }>(`PRAGMA table_info(\`${tableName}\`);`);
    for (const row of rows) {
      if (typeof row.name === 'string' && row.name.length > 0) {
        colNames.add(row.name);
      }
    }
    return colNames;
  }

  const mysqlRows = await db.query<{ COLUMN_NAME?: unknown; column_name?: unknown }>(
    'SELECT COLUMN_NAME FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?',
    [tableName],
  );
  for (const row of mysqlRows) {
    const colName = row.COLUMN_NAME ?? row.column_name;
    if (typeof colName === 'string' && colName.length > 0) {
      colNames.add(colName);
    }
  }
  return colNames;
}

/**
 * 依据检查规则收集当前缺失列对应的按需 ALTER TABLE 步骤。
 * @param existingCols 物理表中已存在的列名集合。
 * @param rules 待检查的列规则数组。
 * @param steps 待追加的步骤队列。
 */
function appendMissingColumnSteps(
  existingCols: ReadonlySet<string>,
  rules: readonly ColumnMigrationRule[],
  steps: MigrationStepKind[],
): void {
  for (const rule of rules) {
    if (!existingCols.has(rule.columnName)) {
      steps.push(rule.stepKind);
    }
  }
}

/**
 * 依据当前库表与版本状态规划待执行的迁移步骤队列（支持 v1->v3、v2->v3 及任意缺列补齐）。
 * @param state 当前数据库探测状态。
 * @returns 迁移步骤标识数组与推导出的迁移前起始版本号。
 */
function buildBotsMigrationPlan(state: {
  readonly hasVersionTable: boolean;       /** 是否存在 schema_version 表 */
  readonly storedVersion?: number;         /** schema_version 中记录的 bots 版本号 */
  readonly hasSessionsTable: boolean;      /** 是否存在 sessions 表 */
  readonly hasMessagesTable: boolean;      /** 是否存在 messages 表 */
  readonly sessionCols: ReadonlySet<string>; /** sessions 表已包含物理列名集合 */
  readonly messageCols: ReadonlySet<string>; /** messages 表已包含物理列名集合 */
}): { readonly steps: MigrationStepKind[]; readonly fromVersion: number } {
  const steps: MigrationStepKind[] = [];
  let fromVersion = 0;

  //M 判定起始版本号：有版本记录取存储版本；无记录但已有业务表视作遗留 v1 老库。
  if (state.storedVersion !== undefined) {
    fromVersion = state.storedVersion;
  }
  if (state.storedVersion === undefined && (state.hasSessionsTable || state.hasMessagesTable)) {
    fromVersion = 1;
  }

  if (!state.hasVersionTable) {
    steps.push('create-schema-version');
  }

  //M 全新空库：直接建最新版表结构，不走任何 ALTER TABLE。
  if (!state.hasSessionsTable && !state.hasMessagesTable) {
    steps.push('init-latest-tables');
    steps.push('upsert-schema-version');
    return { steps, fromVersion };
  }

  //M 已有部分或全部业务表：缺表则直接建最新版，缺列则按 v1->v2->v3 顺序安全补列。
  if (!state.hasSessionsTable) {
    steps.push('create-sessions-latest');
  }
  if (state.hasSessionsTable) {
    appendMissingColumnSteps(state.sessionCols, SESSION_COLUMN_RULES, steps);
  }

  if (!state.hasMessagesTable) {
    steps.push('create-messages-latest');
  }
  if (state.hasMessagesTable) {
    appendMissingColumnSteps(state.messageCols, MESSAGE_COLUMN_RULES, steps);
  }

  steps.push('upsert-schema-version');
  return { steps, fromVersion };
}

/**
 * 在数据库事务中执行单条规划好的迁移步骤。
 * @param db DbService 实例。
 * @param tx 事务会话句柄。
 * @param step 待执行的迁移步骤标识。
 */
async function executeMigrationStep(
  db: dbPlugin.DbService,
  tx: dbPlugin.DbSession,
  step: MigrationStepKind,
): Promise<void> {
  const ddlSpec = STEP_DDL_MAP[step];
  if (ddlSpec !== undefined) {
    await db.executeDdl(ddlSpec);
    return;
  }

  //M 最终将 bots 版本号原子写入 schema_version（v3）。
  await tx.upsert(
    dbPlugin.schemaVersionTable,
    {
      component: botsSchema.BOTS_SCHEMA_COMPONENT,  /** 组件名 bots */
      version: botsSchema.BOTS_SCHEMA_VERSION,      /** 最新目标版本号 3 */
      updatedAt: Date.now(),                        /** 迁移完成毫秒时间戳 */
    },
    'component',
    ['version', 'updatedAt'],
  );
}

/**
 * 执行独立 bots 数据库迁移（支持 v1->v3、v2->v3 补列升级、缺失 schema_version 补登、--dry-run 与幂等重跑）。
 * @param options 数据目录、预检开关与可选方言/位置覆盖。
 * @returns 迁移或预检结果摘要。
 */
export async function runBotsMigration(options: RunBotsMigrationOptions): Promise<DbMigrateReport> {
  const dryRun = options.dryRun === true;
  const resolvedDataDir = path.resolve(options.dataDir);
  const blockedDataDir = getBlockedMigratePathReason(options.dataDir, resolvedDataDir);
  if (blockedDataDir !== undefined) {
    throw new Error(blockedDataDir);
  }

  //M 仅挂载 Resources 骨架读取配置，绝不挂载 bots 插件，避免触发启动期的 Fail-Fast 阻断。
  const ctx = new cordis.Context();
  await ctx.plugin(resourcesMod.Resources, { dir: resolvedDataDir });
  try {
    const dbCfg = ctx.resources.config.db;
    const dialect = options.dialect ?? dbCfg.dialect;
    const location = resolveMigrationDbLocation(ctx.resources.root, options.location ?? dbCfg.file);
    if (location !== ':memory:') {
      const blockedDbLoc = getBlockedMigratePathReason(location, location);
      if (blockedDbLoc !== undefined) {
        throw new Error(blockedDbLoc);
      }
    }

    //G 预检模式且 SQLite 文件尚不存在时，不创建空库文件直接返回计划摘要。
    if (dryRun && dialect === 'sqlite' && location !== ':memory:' && !fs.existsSync(location)) {
      const emptyPlanSteps: MigrationStepKind[] = [
        'create-schema-version',
        'init-latest-tables',
        'upsert-schema-version',
      ];
      const targetVer = String(botsSchema.BOTS_SCHEMA_VERSION);
      const dryEmptyMsg =
        `[dry-run] 数据库文件尚不存在，正式执行将初始化最新版表结构（bots v${targetVer}）并登记 schema_version。`;
      return {
        status: 'planned',                                           /** 预检状态 */
        component: botsSchema.BOTS_SCHEMA_COMPONENT,                 /** 目标组件 */
        dialect,                                                     /** 数据库方言 */
        location,                                                    /** 数据库路径 */
        fromVersion: 0,                                              /** 空库起始版本 */
        toVersion: botsSchema.BOTS_SCHEMA_VERSION,                   /** 目标版本 */
        actions: emptyPlanSteps.map((step) => STEP_LABELS[step]),    /** 计划步骤文本 */
        message: dryEmptyMsg,                                        /** 预检结果摘要 */
      };
    }

    //M 按读写或只读模式挂载 db 插件并建连（预检只读模式对存量文件 0 字节改动）。
    await ctx.plugin(dbPlugin, { dialect, location, readonly: dryRun });

    const hasVersionTable = await ctx.db.tableExists(dbPlugin.schemaVersionTable.tableName);
    const hasSessionsTable = await ctx.db.tableExists(botsSchema.botSessionsTable.tableName);
    const hasMessagesTable = await ctx.db.tableExists(botsSchema.botMessagesTable.tableName);

    let storedVersion: number | undefined;
    if (hasVersionTable) {
      const storedRow = await ctx.db.getSchemaVersion(botsSchema.BOTS_SCHEMA_COMPONENT);
      storedVersion = storedRow?.version;
    }

    //G 数据库版本高于当前程序支持版本时直接拒绝降级，防止破坏高版本数据结构。
    if (storedVersion !== undefined && storedVersion > botsSchema.BOTS_SCHEMA_VERSION) {
      throw new Error(
        `db-migrate：数据库当前版本 v${String(storedVersion)} 高于程序支持的最新版本 `
          + `v${String(botsSchema.BOTS_SCHEMA_VERSION)}，拒绝降级`,
      );
    }

    let sessionCols = new Set<string>();
    if (hasSessionsTable) {
      sessionCols = await inspectTableColumns(ctx.db, botsSchema.botSessionsTable.tableName);
    }
    let messageCols = new Set<string>();
    if (hasMessagesTable) {
      messageCols = await inspectTableColumns(ctx.db, botsSchema.botMessagesTable.tableName);
    }

    const hasAllSessionCols =
      hasSessionsTable && SESSION_COLUMN_RULES.every((rule) => sessionCols.has(rule.columnName));
    const hasAllMessageCols =
      hasMessagesTable && MESSAGE_COLUMN_RULES.every((rule) => messageCols.has(rule.columnName));

    //M 幂等检查：版本已是最新且表结构完整时直接安全放行。
    const isAlreadyLatest =
      storedVersion === botsSchema.BOTS_SCHEMA_VERSION && hasAllSessionCols && hasAllMessageCols;
    if (isAlreadyLatest) {
      const targetVer = String(botsSchema.BOTS_SCHEMA_VERSION);
      const upToDateMsg = `已是最新版本，无需迁移（component=${botsSchema.BOTS_SCHEMA_COMPONENT}, version=${targetVer}）`;
      return {
        status: 'up-to-date',                         /** 已是最新版本 */
        component: botsSchema.BOTS_SCHEMA_COMPONENT,  /** 目标组件 */
        dialect,                                      /** 数据库方言 */
        location,                                     /** 数据库路径 */
        fromVersion: botsSchema.BOTS_SCHEMA_VERSION,  /** 当前版本 */
        toVersion: botsSchema.BOTS_SCHEMA_VERSION,    /** 目标版本 */
        actions: [],                                  /** 无需额外操作 */
        message: upToDateMsg,                         /** 幂等跳过提示 */
      };
    }

    const plan = buildBotsMigrationPlan({
      hasVersionTable,   /** 是否存在版本表 */
      storedVersion,     /** 已存储版本号 */
      hasSessionsTable,  /** 是否存在 sessions 表 */
      hasMessagesTable,  /** 是否存在 messages 表 */
      sessionCols,       /** sessions 表已存在列名集合 */
      messageCols,       /** messages 表已存在列名集合 */
    });
    const actionLabels = plan.steps.map((step) => STEP_LABELS[step]);

    if (dryRun) {
      const fromVer = String(plan.fromVersion);
      const toVer = String(botsSchema.BOTS_SCHEMA_VERSION);
      const dryPlanMsg = `[dry-run] 预检完成（未修改数据库）：v${fromVer} -> v${toVer}`;
      return {
        status: 'planned',                              /** 预检状态 */
        component: botsSchema.BOTS_SCHEMA_COMPONENT,    /** 目标组件 */
        dialect,                                        /** 数据库方言 */
        location,                                       /** 数据库路径 */
        fromVersion: plan.fromVersion,                  /** 迁移前版本 */
        toVersion: botsSchema.BOTS_SCHEMA_VERSION,      /** 目标版本 */
        actions: actionLabels,                          /** 待执行操作清单 */
        message: dryPlanMsg,                            /** 预检结果摘要 */
      };
    }

    //M 在同一事务内按顺序落地 DDL 变更并写入 schema_version（异常整批回滚）。
    await ctx.db.transaction(async (tx) => {
      for (const step of plan.steps) {
        await executeMigrationStep(ctx.db, tx, step);
      }
    });

    const fromVer = String(plan.fromVersion);
    const toVer = String(botsSchema.BOTS_SCHEMA_VERSION);
    const migratedMsg = `迁移完成：${botsSchema.BOTS_SCHEMA_COMPONENT} v${fromVer} -> v${toVer}（已更新 schema_version）`;
    return {
      status: 'migrated',                               /** 已完成迁移 */
      component: botsSchema.BOTS_SCHEMA_COMPONENT,      /** 目标组件 */
      dialect,                                          /** 数据库方言 */
      location,                                         /** 数据库路径 */
      fromVersion: plan.fromVersion,                    /** 迁移前版本 */
      toVersion: botsSchema.BOTS_SCHEMA_VERSION,        /** 目标版本 */
      actions: actionLabels,                            /** 已执行操作清单 */
      message: migratedMsg,                             /** 迁移成功摘要 */
    };
  } finally {
    await ctx.fiber.dispose();
  }
}

/**
 * 执行独立数据库迁移 CLI（同时供 `bun scripts/Db_Migrate.ts` 与 `jimubots db-migrate` 子命令调用）。
 * @param args 命令行参数切片。
 * @returns 进程退出码（0 表示成功或无需迁移）。
 */
export async function runDbMigrateCli(args: readonly string[]): Promise<number> {
  const cliOpts = parseDbMigrateArgs(args);
  if (cliOpts.help) {
    console.log(MIGRATE_USAGE_TEXT);
    return 0;
  }

  const report = await runBotsMigration({
    dataDir: cliOpts.dataDir,  /** 数据目录路径 */
    dryRun: cliOpts.dryRun,    /** 是否预检模式 */
  });

  console.log(`[db-migrate] ${report.message} (db=${report.location})`);
  for (const actionLabel of report.actions) {
    console.log(`[db-migrate]   - ${actionLabel}`);
  }
  return 0;
}

//M 支持作为独立脚本直接运行：bun scripts/Db_Migrate.ts --data <dir> [--dry-run]。
if (import.meta.main) {
  runDbMigrateCli(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((migrateError: unknown) => {
      let detail = String(migrateError);
      if (migrateError instanceof Error) {
        detail = migrateError.message;
      }
      console.error(`[db-migrate] 迁移失败：${detail}`);
      process.exit(1);
    });
}
