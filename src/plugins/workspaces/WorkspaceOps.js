// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）核心管理操作模块：
 * 1. 启动自动同步 config.yaml 工作区声明与兜底 default 目录；
 * 2. 列出工作区及关联会话总数、运行中数量与最近活跃时间（零宿主机绝对路径）；
 * 3. 安全创建新工作区与安全列出工作区内相对目录/文件清单（深度与条目数上限保护）。
 */
import * as drizzle from 'drizzle-orm';
import * as sessionMapDb from '../../utils/SessionMapDb.js';
import * as workspaceSchema from './Schema.js';
import * as fileOps from './WorkspaceFileOps.js';
import * as helpers from './WorkspaceHelpers.js';

/**
 * 启动同步：将 config.yaml 中配置的 workspaces（含兜底 default）写入 workspaces 表并确保物理目录存在。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 * }} input 总线门面与 Drizzle ORM 实例。
 */
export function syncConfiguredWorkspaces(input) {
  const config = input.bus.readVal({
    from: 'workspaces',
    plugin: 'resources',
    key: 'config',
    reason: '读取 config.yaml 同步配置声明的工作区列表',
  });
  const items = helpers.parseConfiguredWorkspaces({ config });
  const nowMs = Date.now();
  const wsTbl = workspaceSchema.workspacesTable;

  for (const item of items) {
    helpers.ensureWorkspaceDiskDir({ bus: input.bus, safeId: item.id });
    const existing = input.db.select().from(wsTbl).where(drizzle.eq(wsTbl.id, item.id)).get();
    if (existing === undefined) {
      input.db.insert(wsTbl).values({
        id: item.id,
        name: item.name,
        rootRelPath: item.id,
        description: item.description,
        defaultBotId: item.defaultBotId,
        createdAt: nowMs,
        updatedAt: nowMs,
      }).run();
      continue;
    }
    if (item.explicitMeta) {
      input.db.update(wsTbl).set({
        name: item.name,
        description: item.description,
        defaultBotId: item.defaultBotId,
        updatedAt: nowMs,
      }).where(drizzle.eq(wsTbl.id, item.id)).run();
    }
  }
}

/**
 * 按 ID 查询单个持久化工作区基本记录（不存在返回 undefined，不含宿主机绝对路径）。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly workspaceId: string,
 * }} input Drizzle 实例与工作区 ID。
 * @returns {import('../../Types.ts').WorkspaceRecord | undefined} 工作区记录或 undefined。
 */
export function getWorkspaceRecord(input) {
  const cleanId = input.workspaceId.trim();
  if (!helpers.SAFE_WORKSPACE_ID_RE.test(cleanId)) return undefined;

  const wsTbl = workspaceSchema.workspacesTable;
  const row = input.db.select().from(wsTbl).where(drizzle.eq(wsTbl.id, cleanId)).get();
  if (row === undefined) return undefined;

  return workspaceSchema.rowToWorkspaceRecord(row);
}

/**
 * 将单场会话统计计入对应工作区聚合桶。
 * @param {{
 *   readonly statsByWs: Map<string, { sessionCount: number, runningCount: number, lastActiveAt: number }>,
 *   readonly wsId: string,
 *   readonly state: string,
 *   readonly activeAt: number,
 * }} entry 聚合桶字典与单场会话指标。
 */
function addWorkspaceSessionStat(entry) {
  if (entry.wsId.length === 0) return;

  let bucket = entry.statsByWs.get(entry.wsId);
  if (bucket === undefined) {
    bucket = { sessionCount: 0, runningCount: 0, lastActiveAt: 0 };
    entry.statsByWs.set(entry.wsId, bucket);
  }
  bucket.sessionCount += 1;
  if (entry.state === 'running') bucket.runningCount += 1;
  if (entry.activeAt > bucket.lastActiveAt) bucket.lastActiveAt = entry.activeAt;
}

/**
 * 列出全部已登记工作区及其关联会话总数、运行中会话数与最近活跃时间戳（零宿主机绝对路径）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 * }} input 总线门面与 Drizzle 实例。
 * @returns {Promise<import('../../Types.ts').WorkspaceSummary[]>} 含聚合统计的工作区摘要数组。
 */
export async function listWorkspaces(input) {
  const wsTbl = workspaceSchema.workspacesTable;
  const wsRows = input.db.select().from(wsTbl).orderBy(drizzle.asc(wsTbl.createdAt), drizzle.asc(wsTbl.id)).all();
  const storedSessions = helpers.queryStoredSessionsForWorkspace({ bus: input.bus });
  const memRows = input.bus.callFn({
    from: 'workspaces', plugin: 'sessions', fn: 'list', args: [], reason: '聚合统计工作区关联的实时内存会话运行状态',
  });
  /** @type {Map<string, import('../../Types.ts').SessionInstance>} */
  const memById = new Map();
  for (const rowSnap of memRows) {
    const inst = input.bus.callFn({
      from: 'workspaces', plugin: 'sessions', fn: 'get', args: [rowSnap.id], reason: '读取内存活跃会话的工作区归属与状态',
    });
    if (inst !== undefined) memById.set(inst.row.id, inst);
  }

  const nowMs = Date.now();
  /** @type {Map<string, { sessionCount: number, runningCount: number, lastActiveAt: number }>} */
  const statsByWs = new Map();
  const seenSessionIds = new Set();

  for (const stored of storedSessions) {
    seenSessionIds.add(stored.id);
    const liveMem = memById.get(stored.id);
    let wsId = '';
    if (typeof stored.workspaceId === 'string') wsId = stored.workspaceId;
    let state = String(stored.state);
    let activeAt = Math.max(stored.updatedAt, stored.createdAt);
    if (liveMem !== undefined) {
      const memWs = sessionMapDb.resolveMemorySessionWorkspaceId(liveMem);
      if (memWs.length > 0) wsId = memWs;
      state = liveMem.row.state;
      if (state === 'running') activeAt = Math.max(activeAt, nowMs);
    }
    addWorkspaceSessionStat({ statsByWs, wsId, state, activeAt });
  }

  for (const liveMem of memById.values()) {
    if (seenSessionIds.has(liveMem.row.id)) {
      continue;
    }
    const wsId = sessionMapDb.resolveMemorySessionWorkspaceId(liveMem);
    let activeAt = sessionMapDb.parseId20TimestampMs({ sessionId: liveMem.row.id, fallbackMs: nowMs });
    if (liveMem.row.state === 'running' || liveMem.runStartedAt > 0) {
      activeAt = Math.max(activeAt, liveMem.runStartedAt, nowMs);
    }
    addWorkspaceSessionStat({ statsByWs, wsId, state: liveMem.row.state, activeAt });
  }

  /** @type {import('../../Types.ts').WorkspaceSummary[]} */
  const summaries = [];
  for (const wsRow of wsRows) {
    const rec = workspaceSchema.rowToWorkspaceRecord(wsRow);
    const stat = statsByWs.get(rec.id);
    let sessionCount = 0;
    let runningCount = 0;
    let lastActiveAt = 0;
    if (stat !== undefined) {
      sessionCount = stat.sessionCount;
      runningCount = stat.runningCount;
      lastActiveAt = stat.lastActiveAt;
    }
    summaries.push({ ...rec, sessionCount, runningCount, lastActiveAt });
  }
  return summaries;
}

/**
 * 校验工作区 ID 安全性、在 `<dataDir>/workspaces/<id>` 创建受控目录并入库。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../Types.ts').CreateWorkspaceInput,
 * }} params 总线、Drizzle 实例与创建入参。
 * @returns {Promise<import('../../Types.ts').WorkspaceSummary>} 新建工作区摘要（零宿主机绝对路径）。
 */
export async function createWorkspace(params) {
  if (typeof params.input !== 'object' || params.input === null) {
    throw new Error('创建工作区请求体必须为对象');
  }
  const safeId = helpers.assertSafeWorkspaceId(params.input.id);
  const existing = getWorkspaceRecord({ db: params.db, workspaceId: safeId });
  if (existing !== undefined) {
    throw new Error(`工作区已存在：${safeId}`);
  }

  let displayName = safeId;
  if (typeof params.input.name === 'string' && params.input.name.trim().length > 0) {
    displayName = params.input.name.trim();
  }
  let description = '';
  if (typeof params.input.description === 'string') {
    description = params.input.description.trim();
  }
  let defaultBotId = '';
  if (typeof params.input.defaultBotId === 'string') {
    defaultBotId = params.input.defaultBotId.trim();
  }

  helpers.ensureWorkspaceDiskDir({ bus: params.bus, safeId });
  const nowMs = Date.now();
  params.db
    .insert(workspaceSchema.workspacesTable)
    .values({
      id: safeId,
      name: displayName,
      rootRelPath: safeId,
      description,
      defaultBotId,
      createdAt: nowMs,
      updatedAt: nowMs,
    })
    .run();

  return {
    id: safeId,
    name: displayName,
    rootRelPath: safeId,
    description,
    defaultBotId,
    sessionCount: 0,
    runningCount: 0,
    lastActiveAt: 0,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

/**
 * 复用 WorkspaceGuard 五道安全防线与敏感目录过滤，安全列出工作区内相对文件与目录（零宿主机绝对路径）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../Types.ts').WorkspaceFilesQuery,
 * }} params 总线、Drizzle 实例与查询入参。
 * @returns {Promise<import('../../Types.ts').WorkspaceFilesResult>} 受控相对文件与目录列表。
 */
export async function listWorkspaceFiles(params) {
  const safeId = helpers.assertSafeWorkspaceId(params.input.workspaceId);
  const record = getWorkspaceRecord({ db: params.db, workspaceId: safeId });
  if (record === undefined) {
    throw new Error(`工作区不存在：${safeId}`);
  }
  return fileOps.listSafeWorkspaceFiles({
    bus: params.bus,
    workspaceRootRel: record.rootRelPath,
    workspaceId: safeId,
    subPath: params.input.subPath,
  });
}
