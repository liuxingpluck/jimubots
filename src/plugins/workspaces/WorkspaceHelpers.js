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

/** 从数据库扫描工作区关联会话的最大候选上限。 */
const MAX_WORKSPACE_SESSION_SCAN = 1000;

/**
 * 严格校验工作区标识安全性（拦截空串、路径分隔符、..、盘符、保留设备名与超长字符）。
 * @param {unknown} rawId 原始工作区 ID。
 * @returns {string} 校验通过的干净工作区 ID。
 */
export function assertSafeWorkspaceId(rawId) {
  if (typeof rawId !== 'string') {
    throw new Error('非法工作区 ID：必须为字符串');
  }
  const clean = rawId.trim();
  if (!SAFE_WORKSPACE_ID_RE.test(clean) || RESERVED_DEVICE_RE.test(clean)) {
    throw new Error(`非法工作区 ID（仅允许 1-48 位字母/数字/_/-）：${clean}`);
  }
  const segments = workspaceGuard.校验相对路径段({ rawPath: clean, allowRoot: false });
  if (segments.length !== 1 || segments[0] !== clean) {
    throw new Error(`非法工作区 ID：${clean}`);
  }
  return clean;
}

/**
 * 在 `<dataDir>/workspaces/<safeId>` 安全创建并校验工作区真实磁盘根目录（绝不向外返回此绝对路径）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly safeId: string }} input 总线与安全工作区 ID。
 * @returns {string} 已通过 realpath 校验的工作区磁盘绝对路径（仅限服务端内部使用）。
 */
export function ensureWorkspaceDiskDir(input) {
  const safeId = assertSafeWorkspaceId(input.safeId);
  const workspacesRoot = input.bus.callFn({
    from: 'workspaces',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['workspaces'],
    reason: '获取并确保工作区总根目录存在',
  });
  const realRoot = fs.realpathSync.native(workspacesRoot);
  const candidateDir = path.resolve(realRoot, safeId);
  if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: candidateDir, allowRoot: false })) {
    throw new Error(`工作区目录越界：${safeId}`);
  }

  const stat = workspaceGuard.安全读取链接状态({ targetPath: candidateDir });
  if (stat !== undefined) {
    if (stat.isSymbolicLink()) throw new Error(`非法工作区目录：禁止符号链接 ${safeId}`);
    if (!stat.isDirectory()) throw new Error(`工作区路径不是目录：${safeId}`);
  }
  if (stat === undefined) {
    fs.mkdirSync(candidateDir, { recursive: true });
  }
  const realWsDir = fs.realpathSync.native(candidateDir);
  if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: realWsDir, allowRoot: false })) {
    throw new Error(`工作区目录逃逸拦截：${safeId}`);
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

  /**
   * 尝试登记单条配置声明工作区（忽略非法 ID 或原型污染键）。
   * @param {{ readonly id: unknown, readonly entry: unknown }} rawItem 原始键值。
   */
  const tryAdd = (rawItem) => {
    if (typeof rawItem.id !== 'string') return;

    const cleanId = rawItem.id.trim();
    if (recordUtils.RESERVED_PROTO_KEYS.has(cleanId)) return;
    if (!SAFE_WORKSPACE_ID_RE.test(cleanId) || RESERVED_DEVICE_RE.test(cleanId)) return;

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

  if (!itemsById.has(DEFAULT_WORKSPACE_ID)) {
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
 * 将 SQLite sessions 原生查询行转换为 StoredSessionSummary（复用 session-store 解析与兼容老库字段）。
 * @param {Record<string, unknown>} row 原始 SQLite 行对象。
 * @returns {import('../../Types.ts').StoredSessionSummary} 规整后的会话摘要。
 */
export function rawRowToSessionSummary(row) {
  const id = recordUtils.readStringField({ record: row, keys: ['id'] });
  const botId = recordUtils.readStringField({ record: row, keys: ['bot_id'] });
  let botName = recordUtils.readStringField({ record: row, keys: ['bot_name'] });
  if (botName.length === 0) botName = botId;

  const workspaceId = workspaceSchema.resolveRowWorkspaceId(row);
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
 * 从 SQLite 查询属于指定工作区（或全部工作区）的最近会话摘要列表。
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
  const selectSql = [
    'SELECT id, bot_id, bot_name, origin_bot_id, current_bot_id, handled_bot_ids,',
    'workspace, workspace_id, kind, channel, model, state, steps, reply, meta_json, created_at, updated_at',
    'FROM sessions ORDER BY id DESC LIMIT ?',
  ].join(' ');
  const rawRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: selectSql, params: [MAX_WORKSPACE_SESSION_SCAN] }],
    reason: '查询 sessions 持久化记录并兼容解析 workspace_id 与 meta_json.workspace',
  });

  /** @type {import('../../Types.ts').StoredSessionSummary[]} */
  const out = [];
  for (const row of rawRows) {
    const summary = rawRowToSessionSummary(row);
    if (summary.id.length === 0) {
      continue;
    }
    if (input.workspaceIdFilter !== undefined && summary.workspaceId !== input.workspaceIdFilter) {
      continue;
    }
    out.push(summary);
    if (out.length >= maxRows) {
      break;
    }
  }
  return out;
}
