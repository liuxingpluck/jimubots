// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）核心管理操作模块：
 * 1. 启动自动同步 config.yaml 工作区声明与兜底 default 目录；
 * 2. 列出工作区及关联会话总数、运行中数量与最近活跃时间（零宿主机绝对路径）；
 * 3. 安全创建新工作区与安全列出工作区内相对目录/文件清单（深度与条目数上限保护）。
 */
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionMapDb from '../../utils/SessionMapDb.js';
import * as workspaceSchema from './Schema.js';
import * as fileOps from './WorkspaceFileOps.js';
import * as helpers from './WorkspaceHelpers.js';

/** 创建工作区显示名称最大字符数上限。 */
const MAX_WS_NAME_CHARS = 80;

/** 创建工作区说明描述最大字符数上限。 */
const MAX_WS_DESC_CHARS = 500;

/** 创建工作区默认机器人标识最大字符数上限。 */
const MAX_WS_BOT_ID_CHARS = 128;

/**
 * 判断异常是否为 SQLite 唯一键或主键冲突错误。
 * @param {unknown} err 捕获的数据库错误对象。
 * @returns {boolean} 为唯一性约束冲突返回 true。
 */
function isSqliteUniqueConstraintError(err) {
  if (typeof err === 'object' && err !== null) {
    /** @type {unknown} */
    const code = Reflect.get(err, 'code');
    if (code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return true;
    }
  }
  const msg = recordUtils.getErrorMessage(err);
  return msg.includes('UNIQUE constraint failed') || msg.includes('PRIMARY KEY constraint failed');
}

/**
 * 按大小写不敏感条件查询是否已存在同名或大小写碰撞的工作区记录。
 * @param {{ readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase, readonly workspaceId: string }} input 入参。
 * @returns {typeof workspaceSchema.workspacesTable.$inferSelect | undefined} 工作区行或 undefined。
 */
function findWorkspaceByCaseInsensitiveId(input) {
  const wsTbl = workspaceSchema.workspacesTable;
  return input.db
    .select()
    .from(wsTbl)
    .where(drizzle.sql`LOWER(${wsTbl.id}) = LOWER(${input.workspaceId})`)
    .get();
}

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
    const existing = findWorkspaceByCaseInsensitiveId({ db: input.db, workspaceId: item.id });
    if (existing === undefined) {
      try {
        input.db.insert(wsTbl).values({
          id: item.id,
          name: item.name,
          rootRelPath: item.id,
          description: item.description,
          defaultBotId: item.defaultBotId,
          createdAt: nowMs,
          updatedAt: nowMs,
        }).run();
      } catch (insertErr) {
        if (!isSqliteUniqueConstraintError(insertErr)) {
          throw insertErr;
        }
      }
      continue;
    }
    if (item.explicitMeta) {
      input.db.update(wsTbl).set({
        name: item.name,
        description: item.description,
        defaultBotId: item.defaultBotId,
        updatedAt: nowMs,
      }).where(drizzle.eq(wsTbl.id, existing.id)).run();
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
 * 确保统计桶存在并返回可变引用。
 * @param {{
 *   readonly statsByWs: Map<string, { sessionCount: number, runningCount: number, lastActiveAt: number }>,
 *   readonly wsId: string,
 * }} input 聚合桶字典与工作区 ID。
 * @returns {{ sessionCount: number, runningCount: number, lastActiveAt: number }} 聚合桶对象。
 */
function ensureWorkspaceBucket(input) {
  let bucket = input.statsByWs.get(input.wsId);
  if (bucket === undefined) {
    bucket = { sessionCount: 0, runningCount: 0, lastActiveAt: 0 };
    input.statsByWs.set(input.wsId, bucket);
  }
  return bucket;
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
  await helpers.flushSessionStoreIfOnline({ bus: input.bus });
  const wsTbl = workspaceSchema.workspacesTable;
  const wsRows = input.db.select().from(wsTbl).orderBy(drizzle.asc(wsTbl.createdAt), drizzle.asc(wsTbl.id)).all();
  const statsByWs = helpers.queryWorkspaceSessionStatsFromDb({ bus: input.bus });
  const memRows = input.bus.callFn({
    from: 'workspaces', plugin: 'sessions', fn: 'list', args: [], reason: '聚合统计工作区关联的实时内存会话运行状态',
  });
  /** @type {Map<string, import('../../Types.ts').SessionInstance>} */
  const memById = new Map();
  for (const rowSnap of memRows) {
    const inst = input.bus.callFn({
      from: 'workspaces', plugin: 'sessions', fn: 'peek', args: [rowSnap.id], reason: '只读读取内存活跃会话的工作区归属与状态',
    });
    if (inst !== undefined) memById.set(inst.row.id, inst);
  }

  const dbStatesById = helpers.querySessionStatesByIds({
    bus: input.bus,
    sessionIds: [...memById.keys()],
  });
  const nowMs = Date.now();
  for (const liveMem of memById.values()) {
    const memWs = sessionMapDb.resolveMemorySessionWorkspaceId(liveMem);
    const dbState = dbStatesById.get(liveMem.row.id);
    let targetWs = memWs;
    if (targetWs.length === 0 && dbState !== undefined) {
      targetWs = dbState.wsId;
    }
    if (targetWs.length === 0) {
      continue;
    }

    const bucket = ensureWorkspaceBucket({ statsByWs, wsId: targetWs });
    if (dbState === undefined) {
      bucket.sessionCount += 1;
      if (liveMem.row.state === 'running') bucket.runningCount += 1;
      let activeAt = sessionMapDb.parseId20TimestampMs({ sessionId: liveMem.row.id, fallbackMs: nowMs });
      if (liveMem.row.state === 'running' || liveMem.runStartedAt > 0) {
        activeAt = Math.max(activeAt, liveMem.runStartedAt, nowMs);
      }
      if (activeAt > bucket.lastActiveAt) bucket.lastActiveAt = activeAt;
      continue;
    }

    if (dbState.state === 'running' && liveMem.row.state !== 'running' && bucket.runningCount > 0) {
      bucket.runningCount -= 1;
    }
    if (dbState.state !== 'running' && liveMem.row.state === 'running') {
      bucket.runningCount += 1;
    }
    if (liveMem.row.state === 'running' && nowMs > bucket.lastActiveAt) {
      bucket.lastActiveAt = nowMs;
    }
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
    throw helpers.createWorkspaceError({ statusCode: 400, message: '创建工作区请求体必须为对象' });
  }
  const safeId = helpers.assertSafeWorkspaceId(params.input.id);
  const existing = findWorkspaceByCaseInsensitiveId({ db: params.db, workspaceId: safeId });
  if (existing !== undefined) {
    throw helpers.createWorkspaceError({ statusCode: 409, message: `工作区已存在：${safeId}` });
  }

  let displayName = safeId;
  if (typeof params.input.name === 'string' && params.input.name.trim().length > 0) {
    const cleanName = params.input.name.trim();
    if (cleanName.length > MAX_WS_NAME_CHARS) {
      throw helpers.createWorkspaceError({
        statusCode: 400,
        message: `工作区名称长度超出限制（最大 ${String(MAX_WS_NAME_CHARS)} 字符）`,
      });
    }
    displayName = cleanName;
  }
  let description = '';
  if (typeof params.input.description === 'string') {
    const cleanDesc = params.input.description.trim();
    if (cleanDesc.length > MAX_WS_DESC_CHARS) {
      throw helpers.createWorkspaceError({
        statusCode: 400,
        message: `工作区描述长度超出限制（最大 ${String(MAX_WS_DESC_CHARS)} 字符）`,
      });
    }
    description = cleanDesc;
  }
  let defaultBotId = '';
  if (typeof params.input.defaultBotId === 'string') {
    const cleanBot = params.input.defaultBotId.trim();
    if (cleanBot.length > MAX_WS_BOT_ID_CHARS) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: '默认机器人标识长度超出限制' });
    }
    defaultBotId = cleanBot;
  }

  helpers.ensureWorkspaceDiskDir({ bus: params.bus, safeId });
  const nowMs = Date.now();
  try {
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
  } catch (insertErr) {
    if (isSqliteUniqueConstraintError(insertErr)) {
      throw helpers.createWorkspaceError({ statusCode: 409, message: `工作区已存在：${safeId}` });
    }
    throw insertErr;
  }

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
    throw helpers.createWorkspaceError({ statusCode: 404, message: `工作区不存在：${safeId}` });
  }
  return fileOps.listSafeWorkspaceFiles({
    bus: params.bus,
    workspaceRootRel: record.rootRelPath,
    workspaceId: safeId,
    subPath: params.input.subPath,
  });
}
