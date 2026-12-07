// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）底层安全校验、目录守卫与配置解析工具：
 * 1. 核心职责：严格校验工作区短标识（^[A-Za-z0-9_-]{1,48}$）、安全解析真实磁盘目录并解析 config.yaml 声明；
 * 2. 表边界守卫：不跨插件导入 session-store 内部文件，不直接读写 sessions/messages 表；
 * 3. 核心导出：DEFAULT_WORKSPACE_ID / DEFAULT_WORKSPACE_NAME /
 *    createWorkspaceError / assertSafeWorkspaceId / resolveWorkspaceDiskDir / parseConfiguredWorkspaces。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as pathGuard from '../../utils/PathGuard.js';

/** 默认兜底工作区唯一编号。 */
export const DEFAULT_WORKSPACE_ID = 'default';

/** 默认兜底工作区中文展示名称。 */
export const DEFAULT_WORKSPACE_NAME = '默认工作区';

/**
 * 构造携带明确 HTTP 状态码与安全中文消息的工作区业务错误对象（绝不含宿主机路径）。
 * 调用方：由本插件 WorkspaceOps / WorkspaceFileOps / WorkspaceSessionOps / WorkspaceSessionGuards 调用。
 * @param {{ readonly statusCode: number, readonly message: string }} input 状态码与安全提示。
 * @returns {Error & { statusCode: number }} 业务错误实例。
 */
export function createWorkspaceError(input) {
  const err = /** @type {Error & { statusCode: number }} */ (new Error(input.message));
  err.statusCode = input.statusCode;
  return err;
}

/**
 * 严格校验工作区标识安全性（拦截空串、路径分隔符、..、盘符、保留设备名与超长字符）。
 * 调用方：由 WorkspaceOps.js、WorkspaceSessionOps.js 与本文件 resolveWorkspaceDiskDir 调用。
 * @param {unknown} rawId 原始工作区 ID。
 * @returns {string} 校验通过的干净工作区 ID。
 */
export function assertSafeWorkspaceId(rawId) {
  if (typeof rawId !== 'string') {
    throw createWorkspaceError({ statusCode: 400, message: '非法工作区 ID：必须为字符串' });
  }
  const clean = rawId.trim();                                                  // 去除首尾空白后的候选工作区 ID
  if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(clean) || pathGuard.RESERVED_DEVICE_RE.test(clean)) {
    throw createWorkspaceError({
      statusCode: 400,
      message: `非法工作区 ID（仅允许 1-48 位字母/数字/_/-）：${clean}`,
    });
  }
  return clean;
}

/**
 * 解析工作区总根目录真实磁盘路径（包装底层异常，绝不泄露宿主机绝对路径）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面。
 * @returns {string} 工作区总根目录真实路径。
 */
function resolveWorkspacesRealRoot(input) {
  const channelsRoot = input.bus.CallFn({
    from: 'workspaces',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['channels'],
    reason: '获取并确保 channels 统一根目录存在（工作区统一归入 channels/ws_<id>）',
  });
  try {
    return fs.realpathSync.native(channelsRoot);
  } catch {
    throw createWorkspaceError({ statusCode: 500, message: '工作区根目录访问失败，请检查目录权限' });
  }
}

/**
 * 解析并校验 `<dataDir>/channels/ws_<safeId>` 真实磁盘目录（按需创建，绝不向外返回此绝对路径）。
 * 调用方：由 WorkspaceOps.js（createIfMissing: true）与 WorkspaceFileOps.js（createIfMissing: false）调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly safeId: string,
 *   readonly createIfMissing?: boolean,
 * }} input 总线门面、安全工作区 ID 与目录不存在时是否自动创建开关。
 * @returns {string | undefined} 通过 realpath 校验的工作区真实绝对路径；未要求创建且目录不存在时返回 undefined。
 */
export function resolveWorkspaceDiskDir(input) {

  //==========================================================
  //  1. 校验安全标识与目录边界，探测现有磁盘节点类型
  //==========================================================
  const safeId = assertSafeWorkspaceId(input.safeId);                          // 校验后的安全工作区短标识
  const realRoot = resolveWorkspacesRealRoot({ bus: input.bus });              // channels 总根目录真实路径
  const candidateDir = path.resolve(realRoot, `ws_${safeId}`);                 // 候选工作区磁盘目录 channels/ws_<id>
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: candidateDir, allowRoot: false })) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区目录越界：${safeId}` });
  }

  const stat = pathGuard.安全读取链接状态({ targetPath: candidateDir });   // 现有目标路径的 lstat 元信息
  if (stat !== undefined) {
    if (stat.isSymbolicLink()) {
      throw createWorkspaceError({ statusCode: 400, message: `非法工作区目录：禁止符号链接 ${safeId}` });
    }
    if (!stat.isDirectory()) {
      throw createWorkspaceError({ statusCode: 400, message: `工作区路径不是目录：${safeId}` });
    }
  }

  //==========================================================
  //  2. 目录缺失时按 createIfMissing 决定返回或创建，再做 realpath 防逃逸复核
  //==========================================================
  if (stat === undefined) {
    if (input.createIfMissing !== true) return undefined;

    try {
      fs.mkdirSync(candidateDir, { recursive: true });
    } catch {
      throw createWorkspaceError({ statusCode: 500, message: `创建工作区目录失败：${safeId}` });
    }
  }

  /** 解析后的工作区真实磁盘路径 @type {string} */
  let realWsDir;
  try {
    realWsDir = fs.realpathSync.native(candidateDir);
  } catch {
    throw createWorkspaceError({ statusCode: 500, message: `工作区目录访问失败：${safeId}` });
  }
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realWsDir, allowRoot: false })) {
    throw createWorkspaceError({ statusCode: 400, message: `工作区目录逃逸拦截：${safeId}` });
  }
  return realWsDir;
}

/**
 * 解析 config.yaml 中的 workspaces 声明列表（兼容字典与数组写法，并强制保证 default 存在）。
 * 调用方：由 src/plugins/workspaces/WorkspaceOps.js 的 syncConfiguredWorkspaces 调用。
 * @param {{ readonly config: import('../../types/Types.ts').ConfigSnapshot }} input 当前配置快照。
 * @returns {Array<{
 *   readonly id: string,
 *   readonly name: string,
 *   readonly description: string,
 *   readonly defaultBotId: string,
 *   readonly explicitMeta: boolean,
 * }>} 规整后的初始工作区清单。
 */
export function parseConfiguredWorkspaces(input) {
  /** 按工作区 ID 索引的配置声明映射表 @type {Map<string, {
   *   readonly id: string,
   *   readonly name: string,
   *   readonly description: string,
   *   readonly defaultBotId: string,
   *   readonly explicitMeta: boolean,
   * }>} */
  const itemsById = new Map();
  let fallbackDefaultBotId = '';                                               // 系统默认兜底机器人 ID
  const firstBot = input.config.bots[0];
  if (firstBot !== undefined) {
    fallbackDefaultBotId = firstBot.id;
  }

  const seenLowerIds = new Set();                                              // 大小写不敏感去重集合
  /**
   * 尝试登记单条配置声明工作区（忽略非法 ID、原型污染键或大小写重复别名）。
   * @param {{ readonly id: unknown, readonly entry: unknown }} rawItem 原始键值。
   */
  const tryAdd = (rawItem) => {
    if (typeof rawItem.id !== 'string') return;

    const cleanId = rawItem.id.trim();
    if (recordUtils.RESERVED_PROTO_KEYS.has(cleanId)) return;
    if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanId) || pathGuard.RESERVED_DEVICE_RE.test(cleanId)) return;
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
