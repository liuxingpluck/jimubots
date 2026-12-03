// @ts-check
/**
 * 积木 AI 独立数据库增量升级脚本（面向 Bun 原生 bun:sqlite）：
 * 运行时 Store.registerTable 仅做纯粹建表而不执行 ALTER TABLE；
 * 所有历史库缺列补齐（如每张表预留 ext_json 冗余扩展列）统一收口到本独立脚本，支持 --dry-run 与幂等重跑。
 *
 * 用法：
 *   bun scripts/Db_Upgrade.js [--data <数据目录>] [--db <数据库文件>] [--dry-run]
 *   bun run db:upgrade -- --data <数据目录> [--dry-run]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as util from 'node:util';
import { Database } from 'bun:sqlite';

/** 默认数据目录名称。 */
const DEFAULT_DATA_DIR = 'jimubotsData';

/** 默认 SQLite 数据库文件名。 */
const DEFAULT_DB_FILE = 'jimu.db';

/** 合法 SQL 标识符正则（防 PRAGMA / ALTER TABLE 拼接注入）。 */
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** 禁止触碰的受保护目录段名集合（小写匹配）。 */
const FORBIDDEN_SEGMENTS = new Set(['legacydata']);

/** 内置需要统一校验缺列的核心表名列表。 */
const BUILTIN_UPGRADE_TABLES = [
  '_store_tables',
  'sessions',
  'messages',
  'bot_messages',
  'workspaces',
  'web_preferences',
  'feishu_dedupe',
];

/**
 * 每张业务表统一的增量补列规则表（支持后续追加新版本列）。
 * @type {readonly { readonly column: string, readonly alterSqlSuffix: string, readonly label: string }[]}
 */
const COMMON_COLUMN_RULES = [
  {
    column: 'ext_json',
    alterSqlSuffix: "TEXT NOT NULL DEFAULT '{}'",
    label: '预留 ext_json 冗余扩展列',
  },
];

/**
 * 特定业务表按需补齐的新增列规则映射表。
 * @type {Readonly<Record<string, readonly { readonly column: string, readonly alterSqlSuffix: string, readonly label: string }[]>>}
 */
const TABLE_SPECIFIC_COLUMN_RULES = {
  sessions: [
    {
      column: 'origin_bot_id',
      alterSqlSuffix: "TEXT NOT NULL DEFAULT ''",
      label: '多 Bot 来源机器人 ID 列',
    },
    {
      column: 'current_bot_id',
      alterSqlSuffix: "TEXT NOT NULL DEFAULT ''",
      label: '多 Bot 当前处理机器人 ID 列',
    },
    {
      column: 'handled_bot_ids',
      alterSqlSuffix: "TEXT NOT NULL DEFAULT '[]'",
      label: '多 Bot 历史处理轨迹 JSON 列',
    },
    {
      column: 'workspace_id',
      alterSqlSuffix: "TEXT NOT NULL DEFAULT ''",
      label: '工作区关联标识列',
    },
  ],
};

/**
 * 特定业务表需补齐的加速索引规则映射表。
 * @type {Readonly<Record<string, readonly { readonly indexName: string, readonly sql: string, readonly label: string }[]>>}
 */
const TABLE_INDEX_RULES = {
  sessions: [
    {
      indexName: 'idx_sessions_workspace_id',
      sql: 'CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id ON sessions (workspace_id, id DESC);',
      label: '会话按工作区标识倒序索引',
    },
  ],
  bot_messages: [
    {
      indexName: 'idx_bot_messages_bot_created',
      sql: 'CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_created ON bot_messages(bot_id, created_at DESC, id DESC);',
      label: '机器人聊天流按时间倒序分页复合索引',
    },
  ],
  feishu_dedupe: [
    {
      indexName: 'idx_feishu_dedupe_created',
      sql: 'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
      label: '飞书消息去重表过期时间清理索引',
    },
  ],
};

/**
 * 校验输入路径安全性，阻止 `..` 目录穿越及触碰受保护目录。
 * @param {string} rawPath 原始目录或文件路径。
 * @returns {void} 校验不通过直接抛出错误。
 */
function assertSafeTargetPath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error('[db:upgrade] 目标路径不能为空');
  }
  const resolved = path.resolve(trimmed);
  for (const candidate of [trimmed, resolved]) {
    const segments = candidate.split(/[\\/]+/u);
    if (segments.includes('..')) {
      throw new Error(`[db:upgrade] 禁止包含目录穿越段 \`..\`：${rawPath}`);
    }
    for (const seg of segments) {
      if (FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) {
        throw new Error(`[db:upgrade] 禁止触碰受保护历史目录 ${seg}：${resolved}`);
      }
    }
  }
}

/**
 * 解析命令行参数为升级运行配置。
 * @param {readonly string[]} argv 命令行参数切片（不含运行时与脚本路径）。
 * @returns {{
 *   readonly dataDir: string,
 *   readonly dbPath: string,
 *   readonly dryRun: boolean,
 *   readonly help: boolean,
 * }} 归一化升级选项。
 */
export function parseDbUpgradeArgs(argv) {
  const parsed = util.parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: {
      data: { type: 'string' },
      db: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  let dataDir = DEFAULT_DATA_DIR;
  if (parsed.values.data !== undefined && parsed.values.data.trim().length > 0) {
    dataDir = parsed.values.data.trim();
  }
  const dryRun = parsed.values['dry-run'] === true;
  const help = parsed.values.help === true;

  let dbPath = path.join(path.resolve(dataDir), DEFAULT_DB_FILE);
  if (parsed.values.db !== undefined && parsed.values.db.trim().length > 0) {
    const customDb = parsed.values.db.trim();
    dbPath = customDb;
    if (customDb !== ':memory:') {
      dbPath = path.resolve(customDb);
    }
  }

  if (!help) {
    assertSafeTargetPath(dataDir);
    if (dbPath !== ':memory:') {
      assertSafeTargetPath(dbPath);
    }
  }

  return { dataDir, dbPath, dryRun, help };
}

/**
 * 使用 bun:sqlite 预编译只读查询并在结束后立即 finalize 释放句柄。
 * @param {{ readonly db: import('bun:sqlite').Database, readonly sqlText: string }} input 数据库句柄与查询语句。
 * @returns {Array<Record<string, unknown>>} 查询结果行数组。
 */
function queryAllFinalized(input) {
  const stmt = input.db.prepare(input.sqlText);
  try {
    return /** @type {Array<Record<string, unknown>>} */ (stmt.all());
  } finally {
    stmt.finalize();
  }
}

/**
 * 查询当前数据库已存在的全部物理表名集合与 `_store_tables` 登记表名。
 * @param {import('bun:sqlite').Database} db bun:sqlite 数据库句柄。
 * @returns {Set<string>} 需校验升级的现有物理表名集合。
 */
function collectExistingTargetTables(db) {
  const tableRows = queryAllFinalized({ db, sqlText: "SELECT name FROM sqlite_master WHERE type = 'table'" });
  /** @type {Set<string>} */
  const existingSet = new Set();
  for (const row of tableRows) {
    if (typeof row.name === 'string' && SAFE_IDENT_RE.test(row.name)) {
      existingSet.add(row.name);
    }
  }

  /** @type {Set<string>} */
  const targetTables = new Set();
  for (const builtinName of BUILTIN_UPGRADE_TABLES) {
    if (existingSet.has(builtinName)) {
      targetTables.add(builtinName);
    }
  }
  if (existingSet.has('_store_tables')) {
    const ledgerRows = queryAllFinalized({ db, sqlText: 'SELECT table_name FROM _store_tables' });
    for (const row of ledgerRows) {
      if (typeof row.table_name === 'string' && existingSet.has(row.table_name)) {
        targetTables.add(row.table_name);
      }
    }
  }
  return targetTables;
}

/**
 * 读取指定物理表的已有列名集合与 PRAGMA 列详情行。
 * @param {{ readonly db: import('bun:sqlite').Database, readonly tableName: string }} input 数据库句柄与表名。
 * @returns {{ readonly cols: Set<string>, readonly infoRows: readonly Record<string, unknown>[] }} 列名集合与结构详情。
 */
function readTableColumns(input) {
  if (!SAFE_IDENT_RE.test(input.tableName)) {
    throw new Error(`[db:upgrade] 非法表名：${input.tableName}`);
  }
  const infoRows = queryAllFinalized({ db: input.db, sqlText: `PRAGMA table_info("${input.tableName}");` });
  /** @type {Set<string>} */
  const cols = new Set();
  for (const row of infoRows) {
    if (typeof row.name === 'string' && row.name.length > 0) {
      cols.add(row.name);
    }
  }
  return { cols, infoRows };
}

/**
 * 检测 feishu_dedupe 表是否已使用 (app_id, message_id) 复合主键。
 * @param {{ readonly infoRows: readonly Record<string, unknown>[] }} input PRAGMA table_info 结果行。
 * @returns {boolean} 同时包含 app_id 与 message_id 主键列返回 true。
 */
function hasCompositeDedupePrimaryKey(input) {
  let appPk = 0;
  let msgPk = 0;
  for (const row of input.infoRows) {
    if (row.name === 'app_id') appPk = Number(row.pk);
    if (row.name === 'message_id') msgPk = Number(row.pk);
  }
  return appPk > 0 && msgPk > 0;
}

/**
 * 构造旧版单列主键 feishu_dedupe 平滑重建为 (app_id, message_id) 复合主键表的 SQL 步骤列表。
 * @param {{ readonly existingCols: Set<string> }} input 现有列名集合。
 * @returns {string[]} 按顺序执行的迁移 SQL 语句列表。
 */
function buildFeishuDedupeRebuildSqlList(input) {
  let extExpr = "'{}'";
  if (input.existingCols.has('ext_json')) extExpr = "COALESCE(ext_json, '{}')";
  const tempTable = 'feishu_dedupe_upgrade_tmp';
  const createTempSql = [
    `CREATE TABLE ${tempTable} (`,
    '  app_id      TEXT    NOT NULL,                       -- 接收消息的飞书应用 ID（复合主键首列）',
    '  message_id  TEXT    NOT NULL,                       -- 飞书入站消息唯一 ID（复合主键次列）',
    '  chat_id     TEXT    NOT NULL,                       -- 所属飞书聊天 ID',
    '  created_at  INTEGER NOT NULL,                       -- 首次原子抢占入库毫秒时间戳',
    "  ext_json    TEXT    NOT NULL DEFAULT '{}',          -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表",
    '  PRIMARY KEY (app_id, message_id)',
    ');',
  ].join('\n');
  const copySql = [
    `INSERT OR IGNORE INTO ${tempTable} (app_id, message_id, chat_id, created_at, ext_json)`,
    `SELECT COALESCE(app_id, ''), message_id, COALESCE(chat_id, ''), COALESCE(created_at, 0), ${extExpr}`,
    "FROM feishu_dedupe WHERE message_id IS NOT NULL AND message_id != '';",
  ].join(' ');
  return [
    `DROP TABLE IF EXISTS ${tempTable};`,
    createTempSql,
    copySql,
    'DROP TABLE feishu_dedupe;',
    `ALTER TABLE ${tempTable} RENAME TO feishu_dedupe;`,
    'CREATE INDEX IF NOT EXISTS idx_feishu_dedupe_created ON feishu_dedupe (created_at);',
  ];
}

/**
 * 解析历史会话行应回填的 workspace_id（优先 meta_json.workspaceId / workspace，其次 workspace 列，兜底 default）。
 * @param {Record<string, unknown>} row SQLite sessions 历史行对象。
 * @returns {string} 非空工作区标识。
 */
function resolveLegacyWorkspaceIdForUpgrade(row) {
  if (typeof row.meta_json === 'string' && row.meta_json.trim().length > 0) {
    try {
      /** @type {unknown} */
      const decoded = JSON.parse(row.meta_json);
      if (typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) {
        const metaObj = /** @type {Record<string, unknown>} */ (decoded);
        if (typeof metaObj.workspaceId === 'string' && metaObj.workspaceId.trim().length > 0) {
          return metaObj.workspaceId.trim();
        }
        if (typeof metaObj.workspace === 'string' && metaObj.workspace.trim().length > 0) {
          return metaObj.workspace.trim();
        }
      }
    } catch {
      // 忽略损坏的 meta_json，继续回落至 workspace 列
    }
  }
  if (typeof row.workspace === 'string' && row.workspace.trim().length > 0) {
    return row.workspace.trim();
  }
  return 'default';
}

/**
 * 统计当前库中尚需回填 workspace_id 的历史 sessions 行数。
 * @param {{ readonly db: import('bun:sqlite').Database, readonly hasWorkspaceIdCol: boolean }} input 数据库句柄与列存在标志。
 * @returns {number} 待回填行数。
 */
function countPendingWorkspaceBackfill(input) {
  let countSql = 'SELECT COUNT(*) AS cnt FROM sessions;';
  if (input.hasWorkspaceIdCol) {
    countSql = "SELECT COUNT(*) AS cnt FROM sessions WHERE workspace_id = '';";
  }
  const rows = queryAllFinalized({ db: input.db, sqlText: countSql });
  if (rows.length === 0) return 0;

  const cnt = Number(rows[0].cnt);
  if (Number.isFinite(cnt) && cnt > 0) return cnt;

  return 0;
}

/**
 * 幂等批量回填 sessions 表中 workspace_id 为空串的历史行（须在事务内调用）。
 * @param {import('bun:sqlite').Database} db bun:sqlite 数据库句柄。
 */
function backfillUpgradeSessionWorkspaceIds(db) {
  const selectStmt = db.prepare(
    "SELECT rowid AS rid, id, workspace, meta_json FROM sessions WHERE workspace_id = '' AND rowid > ? ORDER BY rowid ASC LIMIT 500;",
  );
  const updateStmt = db.prepare('UPDATE sessions SET workspace_id = ? WHERE id = ?;');
  try {
    let cursorRowid = 0;
    for (;;) {
      const rows = /** @type {Array<Record<string, unknown>>} */ (selectStmt.all(cursorRowid));
      if (rows.length === 0) {
        break;
      }
      for (const row of rows) {
        const rid = Number(row.rid);
        if (Number.isFinite(rid) && rid > cursorRowid) {
          cursorRowid = rid;
        }
        if (typeof row.id !== 'string' || row.id.length === 0) {
          continue;
        }
        const resolvedWs = resolveLegacyWorkspaceIdForUpgrade(row);
        updateStmt.run(resolvedWs, row.id);
      }
      if (rows.length < 500) {
        break;
      }
    }
  } finally {
    selectStmt.finalize();
    updateStmt.finalize();
  }
}

/**
 * 执行一次幂等增量结构检查与缺列补齐升级。
 * @param {{ readonly dbPath: string, readonly dryRun?: boolean }} options 升级数据库路径与预检开关。
 * @returns {{
 *   readonly status: 'missing-db' | 'up-to-date' | 'planned' | 'upgraded',
 *   readonly dbPath: string,
 *   readonly actions: readonly string[],
 *   readonly sqlList: readonly string[],
 * }} 升级执行报告摘要。
 */
export function runDbUpgrade(options) {
  const dryRun = options.dryRun === true;
  if (options.dbPath !== ':memory:' && !fs.existsSync(options.dbPath)) {
    return {
      status: 'missing-db',
      dbPath: options.dbPath,
      actions: [],
      sqlList: [],
    };
  }

  let db;
  if (dryRun && options.dbPath !== ':memory:') {
    db = new Database(options.dbPath, { readonly: true });
  }
  if (!dryRun || options.dbPath === ':memory:') {
    db = new Database(options.dbPath);
  }
  const activeDb = /** @type {import('bun:sqlite').Database} */ (db);

  try {
    activeDb.exec('PRAGMA busy_timeout = 5000;');
    const targetTables = collectExistingTargetTables(activeDb);
    /** @type {string[]} */
    const actions = [];
    /** @type {string[]} */
    const sqlList = [];
    let pendingWorkspaceBackfill = 0;

    for (const tableName of targetTables) {
      const schemaInfo = readTableColumns({ db: activeDb, tableName });
      const existingCols = schemaInfo.cols;
      if (tableName === 'feishu_dedupe' && !hasCompositeDedupePrimaryKey({ infoRows: schemaInfo.infoRows })) {
        sqlList.push(...buildFeishuDedupeRebuildSqlList({ existingCols }));
        actions.push('feishu_dedupe (升级复合主键 PRIMARY KEY (app_id, message_id) 与 ext_json)');
        continue;
      }
      for (const rule of COMMON_COLUMN_RULES) {
        if (!existingCols.has(rule.column)) {
          sqlList.push(`ALTER TABLE "${tableName}" ADD COLUMN ${rule.column} ${rule.alterSqlSuffix};`);
          actions.push(`${tableName}.${rule.column}（${rule.label}）`);
        }
      }
      const extraRules = TABLE_SPECIFIC_COLUMN_RULES[tableName];
      if (extraRules !== undefined) {
        for (const rule of extraRules) {
          if (!existingCols.has(rule.column)) {
            sqlList.push(`ALTER TABLE "${tableName}" ADD COLUMN ${rule.column} ${rule.alterSqlSuffix};`);
            actions.push(`${tableName}.${rule.column}（${rule.label}）`);
          }
        }
      }
      const indexRules = TABLE_INDEX_RULES[tableName];
      if (indexRules !== undefined) {
        const idxRows = queryAllFinalized({
          db: activeDb,
          sqlText: `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${tableName}';`,
        });
        const existingIdx = new Set(idxRows.map((r) => String(r.name)));
        for (const idxRule of indexRules) {
          if (!existingIdx.has(idxRule.indexName)) {
            sqlList.push(idxRule.sql);
            actions.push(`${tableName}@${idxRule.indexName}（${idxRule.label}）`);
          }
        }
      }
      if (tableName === 'sessions') {
        pendingWorkspaceBackfill = countPendingWorkspaceBackfill({
          db: activeDb,
          hasWorkspaceIdCol: existingCols.has('workspace_id'),
        });
        if (pendingWorkspaceBackfill > 0) {
          actions.push(`sessions.workspace_id（回填 ${String(pendingWorkspaceBackfill)} 条历史会话工作区关联）`);
        }
      }
    }

    if (sqlList.length === 0 && pendingWorkspaceBackfill === 0) {
      return { status: 'up-to-date', dbPath: options.dbPath, actions, sqlList };
    }
    if (dryRun) {
      return { status: 'planned', dbPath: options.dbPath, actions, sqlList };
    }

    activeDb.exec('BEGIN IMMEDIATE;');
    try {
      for (const alterSql of sqlList) {
        activeDb.exec(alterSql);
      }
      if (pendingWorkspaceBackfill > 0) {
        backfillUpgradeSessionWorkspaceIds(activeDb);
      }
      activeDb.exec('COMMIT;');
    } catch (txError) {
      try {
        activeDb.exec('ROLLBACK;');
      } catch {
        // 忽略事务回滚兜底异常，保留原始升级报错。
      }
      throw txError;
    }

    return { status: 'upgraded', dbPath: options.dbPath, actions, sqlList };
  } finally {
    activeDb.close(true);
  }
}

/**
 * 运行数据库升级 CLI 主入口并输出清晰可读的执行摘要。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {number} 进程退出码（0 成功）。
 */
export function runDbUpgradeCli(argv) {
  const opts = parseDbUpgradeArgs(argv);
  if (opts.help) {
    console.log('用法：bun scripts/Db_Upgrade.js [--data <数据目录>] [--db <数据库路径>] [--dry-run]');
    return 0;
  }

  const report = runDbUpgrade({ dbPath: opts.dbPath, dryRun: opts.dryRun });
  if (report.status === 'missing-db') {
    console.log(`[db:upgrade] 未找到数据库文件（跳过升级）：${report.dbPath}`);
    return 0;
  }
  if (report.status === 'up-to-date') {
    console.log(`[db:upgrade] 表结构已是最新，无需升级：${report.dbPath}`);
    return 0;
  }
  if (report.status === 'planned') {
    console.log(`[db:upgrade] [dry-run] 检测到 ${String(report.actions.length)} 项待补列：${report.dbPath}`);
    for (const item of report.actions) {
      console.log(`[db:upgrade]   - ${item}`);
    }
    return 0;
  }

  console.log(`[db:upgrade] 升级完成，共补齐 ${String(report.actions.length)} 项：${report.dbPath}`);
  for (const item of report.actions) {
    console.log(`[db:upgrade]   - ${item}`);
  }
  return 0;
}

if (import.meta.main) {
  try {
    const code = runDbUpgradeCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[db:upgrade] 升级失败：${detail}`);
    process.exit(1);
  }
}
