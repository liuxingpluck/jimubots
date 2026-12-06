// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）核心管理操作工具：
 * 1. 启动自动同步 config.yaml 工作区声明与兜底 default 目录；
 * 2. 列出工作区及关联会话总数、运行中数量与最近活跃时间（零宿主机绝对路径）；
 * 3. 安全创建新工作区与安全列出工作区内相对目录/文件清单（深度与条目数上限保护）。
 */
import * as drizzle from 'drizzle-orm';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as workspaceSchema from './Schema.js';
import * as fileOps from './WorkspaceFileOps.js';
import * as helpers from './WorkspaceHelpers.js';

/**
 * 判断异常是否为 SQLite 唯一键或主键冲突错误。
 * @param {unknown} err 捕获的数据库错误对象。
 * @returns {boolean} 为唯一性约束冲突返回 true。
 */
function isSqliteUniqueConstraintError(err) {
  if (typeof err === 'object' && err !== null) {
    /**
     * 反射读取的数据库约束异常错误码。
     * @type {unknown}
     */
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
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.constructor 在初始化阶段调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 * }} input 总线门面与 Drizzle ORM 实例。
 */
export function syncConfiguredWorkspaces(input) {
  const config = input.bus.ReadVal({
    from: 'workspaces',
    plugin: 'resources',
    key: 'config',
    reason: '读取 config.yaml 同步配置声明的工作区列表',
  });
  const items = helpers.parseConfiguredWorkspaces({ config });
  const nowMs = Date.now();
  const wsTbl = workspaceSchema.workspacesTable;

  for (const item of items) {
    helpers.resolveWorkspaceDiskDir({ bus: input.bus, safeId: item.id, createIfMissing: true });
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
 * 调用方：由本文件 listWorkspaceFiles 与 WorkspaceSessionOps.js 调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly workspaceId: string,
 * }} input Drizzle 实例与工作区 ID。
 * @returns {import('../../types/Types.ts').WorkspaceRecord | undefined} 工作区记录或 undefined。
 */
export function getWorkspaceRecord(input) {
  const cleanId = input.workspaceId.trim();
  if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanId)) return undefined;

  const wsTbl = workspaceSchema.workspacesTable;
  const row = input.db.select().from(wsTbl).where(drizzle.eq(wsTbl.id, cleanId)).get();
  if (row === undefined) return undefined;

  return workspaceSchema.rowToWorkspaceRecord(row);
}

/**
 * 列出全部已登记工作区及其关联会话总数、运行中会话数与最近活跃时间戳（零宿主机绝对路径）。
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.listWorkspaces 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 * }} input 总线门面与 Drizzle 实例。
 * @returns {Promise<import('../../types/Types.ts').WorkspaceSummary[]>} 含聚合统计的工作区摘要数组。
 */
export async function listWorkspaces(input) {

  //==========================================================
  //  1. 查询全部已登记工作区记录并经 session-store 获取合并聚合统计
  //==========================================================
  const wsTbl = workspaceSchema.workspacesTable;                               // workspaces 表 Drizzle 定义
  const wsRows = input.db.select().from(wsTbl).orderBy(drizzle.asc(wsTbl.createdAt), drizzle.asc(wsTbl.id)).all();
  const statsByWs = await input.bus.CallFn({
    from: 'workspaces',
    plugin: 'sessionStore',
    fn: 'queryWorkspaceStats',
    args: [],
    reason: '经 session-store 一次性聚合统计全部工作区的持久化与内存活跃会话状态',
  });

  //==========================================================
  //  2. 组装对外安全工作区摘要列表（零宿主机绝对路径）
  //==========================================================
  /** 含聚合统计的工作区摘要对外数组 @type {import('../../types/Types.ts').WorkspaceSummary[]} */
  const summaries = [];
  for (const wsRow of wsRows) {
    const rec = workspaceSchema.rowToWorkspaceRecord(wsRow);
    const stat = statsByWs[rec.id];
    let sessionCount = 0;                                                      // 关联会话总数量
    let runningCount = 0;                                                      // 当前运行中会话数量
    let lastActiveAt = 0;                                                      // 最近活跃毫秒时间戳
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
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.createWorkspace 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').CreateWorkspaceInput,
 * }} params 总线、Drizzle 实例与创建入参。
 * @returns {Promise<import('../../types/Types.ts').WorkspaceSummary>} 新建工作区摘要（零宿主机绝对路径）。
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

  let displayName = safeId;                                                    // 工作区展示名称（缺省回退 safeId）
  if (typeof params.input.name === 'string' && params.input.name.trim().length > 0) {
    displayName = params.input.name.trim();
  }
  let description = '';                                                        // 工作区简要说明
  if (typeof params.input.description === 'string') {
    description = params.input.description.trim();
  }
  let defaultBotId = '';                                                       // 工作区默认执行机器人 ID
  if (typeof params.input.defaultBotId === 'string') {
    defaultBotId = params.input.defaultBotId.trim();
  }

  helpers.resolveWorkspaceDiskDir({ bus: params.bus, safeId, createIfMissing: true });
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
 * 复用 PathGuard 路径安全防线与敏感目录过滤，安全列出工作区内相对文件与目录（零宿主机绝对路径）。
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.listWorkspaceFiles 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').WorkspaceFilesQuery,
 * }} params 总线、Drizzle 实例与查询入参。
 * @returns {Promise<import('../../types/Types.ts').WorkspaceFilesResult>} 受控相对文件与目录列表。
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
