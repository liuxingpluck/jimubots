// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）底层安全校验、目录守卫与会话摘要转换辅助模块：
 * 1. 严格校验工作区短标识（^[A-Za-z0-9_-]{1,48}$），防路径穿越与系统保留名；
 * 2. 解析 config.yaml 中 workspaces 配置并补全兜底 default 工作区；
 * 3. 从 SQLite sessions 表安全查询并还原兼容老库 meta_json.workspace 的会话摘要。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as workspaceGuard from '../../utils/WorkspaceGuard.js';
import * as sessionSchema from '../session-store/Schema.js';
import * as workspaceSchema from './Schema.js';

/** 合法工作区安全短标识正则（仅允许字母/数字/下划线/短横线，最长 48 字符）。 */
export const SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;

/** Windows 保留设备名拦截正则。 */
const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

/** 默认兜底工作区编号与中文名称。 */
export const DEFAULT_WORKSPACE_ID = 'default';
export const DEFAULT_WORKSPACE_NAME = '默认工作区';

/** 从数据库单次查询工作区关联会话的最大上限。 */
const MAX_WORKSPACE_SESSION_SCAN = 1000;

/** 批量按主键查询会话运行状态的单批参数上限（远离 SQLite 999 参数阈值）。 */
const SQL_IN_BATCH_SIZE = 90;

/** 匹配 Windows 盘符、UNC 路径与常见 POSIX 系统绝对路径的脱敏正则。 */
const HOST_ABS_PATH_RE = new RegExp(
  [
    '[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);

/**
 * 构造携带明确 HTTP 状态码与安全中文消息的工作区业务错误对象（绝不含宿主机路径）。
 * @param {{ readonly statusCode: number, readonly message: string }} input 状态码与安全提示。
 * @returns {Error & { statusCode: number }} 业务错误实例。
 */
export function createWorkspaceError(input) {
  const err = /** @type {Error & { statusCode: number }} */ (new Error(input.message));
  err.statusCode = input.statusCode;
  return err;
}

/**
 * 擦除异常文本中可能混入的 Windows / UNC / POSIX 宿主机绝对路径。
 * @param {string} rawText 原始文本。
 * @returns {string} 脱敏后的安全文本。
 */
export function stripHostAbsolutePaths(rawText) {
  return rawText.replace(HOST_ABS_PATH_RE, '<path>');
}

/**
 * 若 session-store 在线，读库前等待其当前写批次快照落盘完成，消除写后读竞态。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 * @returns {Promise<void>} 落盘屏障完成承诺。
 */
export async function flushSessionStoreIfOnline(input) {
  const online = input.bus.callFn({
    from: 'workspaces',
    plugin: 'resources',
    fn: 'listOnlinePlugins',
    args: [],
    reason: '检测 session-store 是否在线以等待写入快照屏障',
  });
  if (!online.some((item) => item.name === 'session-store' && item.state === 'ok')) return;

  await input.bus.callFn({
    from: 'workspaces',
    plugin: 'sessionStore',
    fn: 'flushSnapshot',
    args: [],
    reason: '工作区读库前等待 session-store 当前批次落盘完成',
  });
}

/**
 * 严格校验工作区标识安全性（拦截空串、路径分隔符、..、盘符、保留设备名与超长字符）。
 * @param {unknown} rawId 原始工作区 ID。
 * @returns {string} 校验通过的干净工作区 ID。
 */
export function assertSafeWorkspaceId(rawId) {
  if (typeof rawId !== 'string') {
    throw createWorkspaceError({ statusCode: 400, message: '非法工作区 ID：必须为字符串' });
  }
  const clean = rawId.trim();
  if (!SAFE_WORKSPACE_ID_RE.test(clean) || RESERVED_DEVICE_RE.test(clean)) {
    throw createWorkspaceError({
      statusCode: 400,
      message: `非法工作区 ID（仅允许 1-48 位字母/数字/_/-）：${clean}`,
    });
  }
  const segments = workspaceGuard.校验相对路径段({ rawPath: clean, allowRoot: false });
  if (segments.length !== 1 || segments[0] !== clean) {
    throw createWorkspaceError({ statusCode: 400, message: `非法工作区 ID：${clean}` });
  }
  return clean;
}

/**
 * 解析工作区总根目录真实磁盘路径（包装底层异常，绝不泄露宿主机绝对路径）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面。
 * @returns {string} 工作区总根目录真实路径。
 */
function resolveWorkspacesRealRoot(input) {
  const workspacesRoot = input.bus.callFn({
    from: 'workspaces',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['workspaces'],
    reason: '获取并确保工作区总根目录存在',
  });
  try {
    return fs.realpathSync.native(workspacesRoot);
  } catch {
    throw createWorkspaceError({ statusCode: 500, message: '工作区根目录访问失败，请检查目录权限' });
  }
}

/**
 * 只读解析已存在的工作区磁盘根目录（绝不隐式 mkdirSync，目录不存在时返回 undefined）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly safeId: string }} input 总线与安全工作区 ID。
 * @returns {string | undefined} 已存在且通过校验的工作区真实绝对路径，不存在返回 undefined。
 */
export function resolveExistingWorkspaceDir(input) {
  const safeId = assertSafeWorkspaceId(input.safeId);
  const realRoot = resolveWorkspacesRealRoot({ bus: input.bus });
  const candidateDir = path.resolve(realRoot, safeId);
  if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: candidateDir, allowRoot: false })) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区目录越界：${safeId}` });
  }

  const stat = workspaceGuard.安全读取链接状态({ targetPath: candidateDir });
  if (stat === undefined) return undefined;
  if (stat.isSymbolicLink()) {
    throw createWorkspaceError({ statusCode: 400, message: `非法工作区目录：禁止符号链接 ${safeId}` });
  }
  if (!stat.isDirectory()) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区路径不是目录：${safeId}` });
  }
  /** @type {string} */
  let realWsDir;
  try {
    realWsDir = fs.realpathSync.native(candidateDir);
  } catch {
    throw createWorkspaceError({ statusCode: 500, message: `工作区目录访问失败：${safeId}` });
  }
  if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: realWsDir, allowRoot: false })) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区目录逃逸拦截：${safeId}` });
  }
  return realWsDir;
}

/**
 * 在 `<dataDir>/workspaces/<safeId>` 安全创建并校验工作区真实磁盘根目录（绝不向外返回此绝对路径）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly safeId: string }} input 总线与安全工作区 ID。
 * @returns {string} 已通过 realpath 校验的工作区磁盘绝对路径（仅限服务端内部使用）。
 */
export function ensureWorkspaceDiskDir(input) {
  const safeId = assertSafeWorkspaceId(input.safeId);
  const realRoot = resolveWorkspacesRealRoot({ bus: input.bus });
  const candidateDir = path.resolve(realRoot, safeId);
  if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: candidateDir, allowRoot: false })) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区目录越界：${safeId}` });
  }

  const stat = workspaceGuard.安全读取链接状态({ targetPath: candidateDir });
  if (stat !== undefined) {
    if (stat.isSymbolicLink()) {
      throw createWorkspaceError({ statusCode: 400, message: `非法工作区目录：禁止符号链接 ${safeId}` });
    }
    if (!stat.isDirectory()) {
      throw createWorkspaceError({ statusCode: 400, message: `工作区路径不是目录：${safeId}` });
    }
  }
  if (stat === undefined) {
    try {
      fs.mkdirSync(candidateDir, { recursive: true });
    } catch {
      throw createWorkspaceError({ statusCode: 500, message: `创建工作区目录失败：${safeId}` });
    }
  }
  /** @type {string} */
  let realWsDir;
  try {
    realWsDir = fs.realpathSync.native(candidateDir);
  } catch {
    throw createWorkspaceError({ statusCode: 500, message: `工作区目录解析失败：${safeId}` });
  }
  if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: realWsDir, allowRoot: false })) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区目录逃逸拦截：${safeId}` });
  }
  return realWsDir;
}

/**
 * 解析 config.yaml 中的 workspaces 声明列表（兼容字典与数组写法，并强制保证 default 存在）。
 * @param {{ readonly config: import('../../Types.ts').ConfigSnapshot }} input 当前配置快照。
 * @returns {Array<{
 *   readonly id: string,
 *   readonly name: string,
 *   readonly description: string,
 *   readonly defaultBotId: string,
 *   readonly explicitMeta: boolean,
 * }>} 规整后的初始工作区清单。
 */
export function parseConfiguredWorkspaces(input) {
  /** @type {Map<string, {
   *   readonly id: string,
   *   readonly name: string,
   *   readonly description: string,
   *   readonly defaultBotId: string,
   *   readonly explicitMeta: boolean,
   * }>} */
  const itemsById = new Map();
  let fallbackDefaultBotId = '';
  const firstBot = input.config.bots[0];
  if (firstBot !== undefined) {
    fallbackDefaultBotId = firstBot.id;
  }

  const seenLowerIds = new Set();
  /**
   * 尝试登记单条配置声明工作区（忽略非法 ID、原型污染键或大小写重复别名）。
   * @param {{ readonly id: unknown, readonly entry: unknown }} rawItem 原始键值。
   */
  const tryAdd = (rawItem) => {
    if (typeof rawItem.id !== 'string') return;

    const cleanId = rawItem.id.trim();
    if (recordUtils.RESERVED_PROTO_KEYS.has(cleanId)) return;
    if (!SAFE_WORKSPACE_ID_RE.test(cleanId) || RESERVED_DEVICE_RE.test(cleanId)) return;
    const lowerId = cleanId.toLowerCase();
    if (seenLowerIds.has(lowerId)) return;

    seenLowerIds.add(lowerId);
    let displayName = cleanId;
    if (cleanId === DEFAULT_WORKSPACE_ID) {
      displayName = DEFAULT_WORKSPACE_NAME;
    }
    let description = '';
    let defaultBotId = '';
    let explicitMeta = false;
    if (recordUtils.isPlainObject(rawItem.entry)) {
      const cfgName = recordUtils.readStringField({ record: rawItem.entry, keys: ['name', 'title'] });
      if (cfgName.length > 0) {
        displayName = cfgName;
        explicitMeta = true;
      }
      description = recordUtils.readStringField({ record: rawItem.entry, keys: ['description', 'desc'] });
      defaultBotId = recordUtils.readStringField({
        record: rawItem.entry,
        keys: ['defaultBotId', 'default_bot_id'],
      });
      if (description.length > 0 || defaultBotId.length > 0) {
        explicitMeta = true;
      }
    }
    itemsById.set(cleanId, { id: cleanId, name: displayName, description, defaultBotId, explicitMeta });
  };

  const rawWorkspaces = input.config.raw.workspaces;
  if (recordUtils.isPlainObject(rawWorkspaces)) {
    for (const [key, val] of Object.entries(rawWorkspaces)) {
      tryAdd({ id: key, entry: val });
    }
  }
  if (Array.isArray(rawWorkspaces)) {
    for (const entry of rawWorkspaces) {
      if (typeof entry === 'string') {
        tryAdd({ id: entry, entry: undefined });
        continue;
      }
      if (recordUtils.isPlainObject(entry)) {
        tryAdd({ id: entry.id, entry });
      }
    }
  }

  if (!seenLowerIds.has(DEFAULT_WORKSPACE_ID)) {
    itemsById.set(DEFAULT_WORKSPACE_ID, {
      id: DEFAULT_WORKSPACE_ID,
      name: DEFAULT_WORKSPACE_NAME,
      description: '系统默认工作区',
      defaultBotId: fallbackDefaultBotId,
      explicitMeta: false,
    });
  }
  return [...itemsById.values()];
}

/**
 * 将 SQLite sessions 原生查询行转换为 StoredSessionSummary（单次解析 meta_json 消除重复反序列化）。
 * @param {Record<string, unknown>} row 原始 SQLite 行对象。
 * @returns {import('../../Types.ts').StoredSessionSummary} 规整后的会话摘要。
 */
export function rawRowToSessionSummary(row) {
  const id = recordUtils.readStringField({ record: row, keys: ['id'] });
  const botId = recordUtils.readStringField({ record: row, keys: ['bot_id'] });
  let botName = recordUtils.readStringField({ record: row, keys: ['bot_name'] });
  if (botName.length === 0) botName = botId;

  const workspaceId = recordUtils.readStringField({ record: row, keys: ['workspace_id', 'workspaceId'] });
  let workspace = recordUtils.readStringField({ record: row, keys: ['workspace'] });
  if (workspace.length === 0) workspace = workspaceId;

  let handledBotIds = '[]';
  if (typeof row.handled_bot_ids === 'string' && row.handled_bot_ids.length > 0) {
    handledBotIds = row.handled_bot_ids;
  }
  let metaJson = '{}';
  if (typeof row.meta_json === 'string' && row.meta_json.length > 0) {
    metaJson = row.meta_json;
  }
  let extJson = '{}';
  if (typeof row.ext_json === 'string' && row.ext_json.length > 0) {
    extJson = row.ext_json;
  }
  let steps = 0;
  if (typeof row.steps === 'number' && Number.isFinite(row.steps)) steps = row.steps;
  let createdAt = 0;
  if (typeof row.created_at === 'number' && Number.isFinite(row.created_at)) createdAt = row.created_at;
  let updatedAt = 0;
  if (typeof row.updated_at === 'number' && Number.isFinite(row.updated_at)) updatedAt = row.updated_at;

  return sessionSchema.buildSessionSummary({
    id,
    botId,
    botName,
    originBotId: recordUtils.readStringField({ record: row, keys: ['origin_bot_id'] }),
    currentBotId: recordUtils.readStringField({ record: row, keys: ['current_bot_id'] }),
    handledBotIds,
    workspace,
    workspaceId,
    kind: recordUtils.readStringField({ record: row, keys: ['kind'] }),
    channel: recordUtils.readStringField({ record: row, keys: ['channel'] }),
    model: recordUtils.readStringField({ record: row, keys: ['model'] }),
    state: recordUtils.readStringField({ record: row, keys: ['state'] }),
    steps,
    reply: recordUtils.readStringField({ record: row, keys: ['reply'] }),
    metaJson,
    extJson,
    createdAt,
    updatedAt,
  });
}

/**
 * 走 idx_sessions_workspace_id 索引从 SQLite 查询指定工作区（或全部工作区）的最近会话摘要列表。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspaceIdFilter?: string,
 *   readonly limit?: number,
 * }} input 总线、可选工作区过滤与条数上限。
 * @returns {import('../../Types.ts').StoredSessionSummary[]} 匹配的会话摘要数组。
 */
export function queryStoredSessionsForWorkspace(input) {
  let maxRows = MAX_WORKSPACE_SESSION_SCAN;
  if (typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0) {
    maxRows = Math.min(input.limit, MAX_WORKSPACE_SESSION_SCAN);
  }
  let cleanFilter = '';
  if (typeof input.workspaceIdFilter === 'string' && input.workspaceIdFilter.trim().length > 0) {
    cleanFilter = input.workspaceIdFilter.trim();
  }

  const selectCols = [
    'SELECT id, bot_id, bot_name, origin_bot_id, current_bot_id, handled_bot_ids,',
    'workspace, workspace_id, kind, channel, model, state, steps, reply, meta_json, created_at, updated_at',
    'FROM sessions',
  ].join(' ');

  if (cleanFilter.length === 0) {
    const rawAll = input.bus.callFn({
      from: 'workspaces',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: `${selectCols} ORDER BY id DESC LIMIT ?`, params: [maxRows] }],
      reason: '按最新倒序读取最近 sessions 持久化记录',
    });
    /** @type {import('../../Types.ts').StoredSessionSummary[]} */
    const allOut = [];
    for (const row of rawAll) {
      const summary = rawRowToSessionSummary(row);
      if (summary.id.length > 0) {
        allOut.push(summary);
      }
    }
    return allOut;
  }

  const indexedRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: `${selectCols} WHERE workspace_id = ? ORDER BY id DESC LIMIT ?`, params: [cleanFilter, maxRows] }],
    reason: '走 idx_sessions_workspace_id 索引按工作区精确倒序查询会话记录',
  });
  /** @type {import('../../Types.ts').StoredSessionSummary[]} */
  const out = [];
  const seenIds = new Set();
  for (const row of indexedRows) {
    const summary = rawRowToSessionSummary(row);
    if (summary.id.length > 0 && !seenIds.has(summary.id)) {
      seenIds.add(summary.id);
      out.push(summary);
    }
  }

  if (out.length < maxRows) {
    const legacyRows = input.bus.callFn({
      from: 'workspaces',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: `${selectCols} WHERE workspace_id = '' ORDER BY id DESC LIMIT ?`, params: [maxRows] }],
      reason: '走索引兜底检查尚未回填 workspace_id 的遗留会话记录',
    });
    for (const row of legacyRows) {
      const summary = rawRowToSessionSummary(row);
      if (summary.id.length === 0 || seenIds.has(summary.id)) {
        continue;
      }
      if (summary.workspaceId === cleanFilter) {
        seenIds.add(summary.id);
        out.push(summary);
      }
    }
    if (legacyRows.length > 0) {
      out.sort((a, b) => b.id.localeCompare(a.id));
    }
  }
  return out.slice(0, maxRows);
}

/**
 * 通过 SQL GROUP BY 聚合统计全部工作区的持久化会话总数、运行中数量与最近活跃时间戳（免扫全表与 JSON.parse）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 * @returns {Map<string, { sessionCount: number, runningCount: number, lastActiveAt: number }>} 按工作区 ID 聚合统计映射。
 */
export function queryWorkspaceSessionStatsFromDb(input) {
  /** @type {Map<string, { sessionCount: number, runningCount: number, lastActiveAt: number }>} */
  const statsByWs = new Map();
  const aggSql = [
    'SELECT workspace_id,',
    'COUNT(*) AS session_count,',
    "SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS running_count,",
    'MAX(CASE WHEN updated_at > created_at THEN updated_at ELSE created_at END) AS last_active_at',
    "FROM sessions WHERE workspace_id != '' GROUP BY workspace_id",
  ].join(' ');
  const aggRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: aggSql }],
    reason: '按 workspace_id 分组聚合统计各工作区历史会话总数与活跃时间',
  });
  for (const row of aggRows) {
    const wsId = recordUtils.readStringField({ record: row, keys: ['workspace_id'] });
    if (wsId.length === 0) {
      continue;
    }
    const sessionCount = Math.max(0, Number(row.session_count) || 0);
    const runningCount = Math.max(0, Number(row.running_count) || 0);
    const lastActiveAt = Math.max(0, Number(row.last_active_at) || 0);
    statsByWs.set(wsId, { sessionCount, runningCount, lastActiveAt });
  }

  const unmigratedRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [
      {
        sql: [
          'SELECT id, workspace, workspace_id, state, meta_json, created_at, updated_at',
          "FROM sessions WHERE workspace_id = ''",
        ].join(' '),
      },
    ],
    reason: '走索引补充聚合极少数尚未回填 workspace_id 的遗留会话',
  });
  for (const row of unmigratedRows) {
    let wsId = workspaceSchema.resolveRowWorkspaceId(row);
    if (wsId.length === 0) wsId = DEFAULT_WORKSPACE_ID;
    let bucket = statsByWs.get(wsId);
    if (bucket === undefined) {
      bucket = { sessionCount: 0, runningCount: 0, lastActiveAt: 0 };
      statsByWs.set(wsId, bucket);
    }
    bucket.sessionCount += 1;
    if (recordUtils.readStringField({ record: row, keys: ['state'] }) === 'running') {
      bucket.runningCount += 1;
    }
    const activeAt = Math.max(Number(row.updated_at) || 0, Number(row.created_at) || 0);
    if (activeAt > bucket.lastActiveAt) {
      bucket.lastActiveAt = activeAt;
    }
  }
  return statsByWs;
}

/**
 * 分批按主键查询指定内存会话在数据库中的持久化状态与工作区归属（避免与内存统计重复计数）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly sessionIds: readonly string[] }} input 总线与会话编号列表。
 * @returns {Map<string, { readonly wsId: string, readonly state: string }>} 按会话 ID 索引的库内状态快照。
 */
export function querySessionStatesByIds(input) {
  /** @type {Map<string, { readonly wsId: string, readonly state: string }>} */
  const out = new Map();
  if (input.sessionIds.length === 0) return out;

  for (let offset = 0; offset < input.sessionIds.length; offset += SQL_IN_BATCH_SIZE) {
    const batch = input.sessionIds.slice(offset, offset + SQL_IN_BATCH_SIZE);
    const placeholders = batch.map(() => '?').join(', ');
    const rows = input.bus.callFn({
      from: 'workspaces',
      plugin: 'store',
      fn: 'queryAll',
      args: [
        {
          sql: `SELECT id, state, workspace, workspace_id, meta_json FROM sessions WHERE id IN (${placeholders})`,
          params: batch,
        },
      ],
      reason: '按主键校验内存活跃会话是否已入库及状态差异',
    });
    for (const row of rows) {
      const id = recordUtils.readStringField({ record: row, keys: ['id'] });
      if (id.length === 0) {
        continue;
      }
      let wsId = workspaceSchema.resolveRowWorkspaceId(row);
      if (wsId.length === 0) wsId = DEFAULT_WORKSPACE_ID;
      out.set(id, {
        wsId,
        state: recordUtils.readStringField({ record: row, keys: ['state'] }),
      });
    }
  }
  return out;
}
