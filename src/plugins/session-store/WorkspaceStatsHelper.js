// @ts-check
/**
 * 积木 AI 工作区会话聚合统计与归属查询辅助工具（归属 session-store 插件目录）：
 * 1. 核心职责：独占承接按工作区分组聚合统计（queryWorkspaceStats）、单会话工作区归属查询
 *    （getSessionWorkspaceInfo）以及 20 位 ID 时间戳解析与老库 workspace_id 兼容解析；
 * 2. 拆出原因：从 MapQueryHelper.js 低耦合拆分统计与归属职责，确保两文件舒展可读且严控行数上限；
 * 3. 核心导出：parseId20TimestampMs / resolveSessionRowWorkspaceId / queryWorkspaceStatsFromStore /
 *    getSessionWorkspaceInfoFromStore（由 session-store/Index.js、MapQueryHelper.js 与 MessageQueryHelper.js 调用）。
 */
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionSchema from './Schema.js';

/** 默认兜底工作区编号。 */
const DEFAULT_WORKSPACE_ID = 'default';

/**
 * 从 20 位时间有序编号前 17 位还原本地毫秒时间戳（非法格式兜底返回给定时间）。
 * 调用方：由本文件 queryWorkspaceStatsFromStore 与 session-store/MapQueryHelper.js 调用。
 * @param {{ readonly sessionId: string, readonly fallbackMs: number }} input 会话编号与兜底毫秒时间。
 * @returns {number} 还原出的毫秒时间戳。
 */
export function parseId20TimestampMs(input) {
  if (!recordUtils.ID20_RE.test(input.sessionId)) return input.fallbackMs;

  const yyyy = Number(input.sessionId.slice(0, 4));
  const mm = Number(input.sessionId.slice(4, 6));
  const dd = Number(input.sessionId.slice(6, 8));
  const hh = Number(input.sessionId.slice(8, 10));
  const mi = Number(input.sessionId.slice(10, 12));
  const ss = Number(input.sessionId.slice(12, 14));
  const ms = Number(input.sessionId.slice(14, 17));
  const parsed = new Date(yyyy, mm - 1, dd, hh, mi, ss, ms).getTime();
  if (Number.isFinite(parsed) && parsed > 0) return parsed;

  return input.fallbackMs;
}

/**
 * 兼容解析持久化 sessions 原始行的生效工作区 ID：优先 workspace_id 列，其次 meta_json，最后回落 workspace 列。
 * 调用方：由 session-store/MessageQueryHelper.js（老库一次性回填）调用。
 * @param {Record<string, unknown>} row SQLite sessions 原始查询行对象。
 * @returns {string} 归一化后的工作区编号（无法解析时返回空串）。
 */
export function resolveSessionRowWorkspaceId(row) {
  const directId = recordUtils.readStringField({ record: row, keys: ['workspace_id', 'workspaceId'] });
  if (directId.length > 0) return directId;

  if (typeof row.meta_json === 'string' && row.meta_json.trim().length > 0) {
    try {
      /** 反序列化后的原始扩展元数据值 @type {unknown} */
      const decoded = JSON.parse(row.meta_json);
      const metaObj = recordUtils.toPlainObject(decoded);
      const metaWs = recordUtils.readStringField({ record: metaObj, keys: ['workspaceId', 'workspace'] });
      if (metaWs.length > 0) return metaWs;
    } catch {
      // 忽略损坏的 meta_json，继续回落至历史 workspace 列。
    }
  }
  return recordUtils.readStringField({ record: row, keys: ['workspace'] });
}

/**
 * 判断内存会话实例是否已处于归档隐藏状态（兼容 archived 布尔位、扩展标记与旧 state）。
 * @param {import('../../types/Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {boolean} 已归档返回 true，否则返回 false。
 */
function isMemorySessionArchived(memSession) {
  return (
    memSession.row.archived === true
    || memSession.row.state === 'archived'
    || memSession.读取扩展数据('archived') === true
  );
}

/**
 * 按工作区聚合统计持久化会话总数、运行中数量与最近活跃时间，自动排除已归档隐藏会话并叠加内存实时态。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.queryWorkspaceStats 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 * }} input 总线门面实例与共享 Drizzle 实例。
 * @returns {Record<string, import('../../types/Types.ts').WorkspaceSessionStat>} 按工作区 ID 索引的统计字典。
 */
export function queryWorkspaceStatsFromStore(input) {

  //==========================================================
  //  1. 走 Drizzle 查询持久化 sessions 并剔除已归档隐藏会话后按工作区聚合
  //==========================================================
  /**
   * 按工作区 ID 维护的可变统计桶映射。
   * @type {Map<string, { sessionCount: number, runningCount: number, lastActiveAt: number }>}
   */
  const buckets = new Map();
  /**
   * 按会话 ID 索引的库内状态与归档快照。
   * @type {Map<string, { readonly wsId: string, readonly state: string, readonly archived: boolean }>}
   */
  const dbStatesById = new Map();
  const tbl = sessionSchema.sessionsTable;                                     // sessions 表 Drizzle 定义
  const dbRows = input.db
    .select({
      id: tbl.id,
      workspaceId: tbl.workspaceId,
      state: tbl.state,
      extJson: tbl.extJson,
      createdAt: tbl.createdAt,
      updatedAt: tbl.updatedAt,
    })
    .from(tbl)
    .all();
  for (const row of dbRows) {
    let wsId = row.workspaceId.trim();                                         // 归一化工作区归属标识
    if (wsId.length === 0) {
      wsId = DEFAULT_WORKSPACE_ID;
    }
    const extState = sessionSchema.parseSessionExtState({
      rawExtJson: row.extJson,
      rawState: row.state,
    });
    dbStatesById.set(row.id, {
      wsId,
      state: row.state,
      archived: extState.archived,
    });
    if (extState.archived) {
      continue;
    }

    let bucket = buckets.get(wsId);
    if (bucket === undefined) {
      bucket = { sessionCount: 0, runningCount: 0, lastActiveAt: 0 };
      buckets.set(wsId, bucket);
    }
    bucket.sessionCount += 1;
    if (row.state === 'running') {
      bucket.runningCount += 1;
    }
    const activeAt = Math.max(row.createdAt, row.updatedAt);                   // 本会话最近活跃毫秒时间戳
    if (Number.isFinite(activeAt) && activeAt > bucket.lastActiveAt) {
      bucket.lastActiveAt = activeAt;
    }
  }

  //==========================================================
  //  2. 过滤未归档的活跃内存会话并与库内状态做差量对齐
  //==========================================================
  const memSessions = input.bus.CallFn({
    from: 'session-store',
    plugin: 'sessions',
    fn: 'listInstances',
    args: [],
    reason: '单次只读提取内存会话实例以叠加工作区实时运行统计',
  });
  const activeMemSessions = memSessions.filter(
    (item) => !isMemorySessionArchived(item) && (item.row.state === 'running' || item.appendMessages.length > 0),
  );
  const nowMs = Date.now();                                                    // 本次聚合参考毫秒时间戳
  for (const liveMem of activeMemSessions) {
    const memWs = liveMem.getWorkspaceId();
    const dbState = dbStatesById.get(liveMem.row.id);
    let targetWs = memWs;                                                      // 该会话最终归属统计工作区 ID
    if (targetWs.length === 0 && dbState !== undefined) {
      targetWs = dbState.wsId;
    }
    if (targetWs.length === 0) {
      continue;
    }
    if (dbState !== undefined && dbState.archived) {
      continue;
    }

    let bucket = buckets.get(targetWs);
    if (bucket === undefined) {
      bucket = { sessionCount: 0, runningCount: 0, lastActiveAt: 0 };
      buckets.set(targetWs, bucket);
    }
    if (dbState === undefined) {
      bucket.sessionCount += 1;
      if (liveMem.row.state === 'running') {
        bucket.runningCount += 1;
      }
      let activeAt = parseId20TimestampMs({ sessionId: liveMem.row.id, fallbackMs: nowMs });
      if (liveMem.row.state === 'running' || liveMem.runStartedAt > 0) {
        activeAt = Math.max(activeAt, liveMem.runStartedAt, nowMs);
      }
      if (activeAt > bucket.lastActiveAt) {
        bucket.lastActiveAt = activeAt;
      }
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

  /** 按工作区 ID 索引的只读统计结果字典 @type {Record<string, import('../../types/Types.ts').WorkspaceSessionStat>} */
  const result = {};
  for (const [workspaceId, stat] of buckets.entries()) {
    result[workspaceId] = {
      workspaceId,
      sessionCount: stat.sessionCount,
      runningCount: stat.runningCount,
      lastActiveAt: stat.lastActiveAt,
    };
  }
  return result;
}

/**
 * 查询单个会话的工作区归属、运行状态与归档标记（优先查内存零 SQL，未命中再经 Drizzle 按主键查询 sessions 表）。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.getSessionWorkspaceInfo 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly sessionId: string,
 *   readonly waitFlush: () => Promise<void>,
 * }} input 总线、Drizzle 实例、目标会话编号与写前落盘屏障回调。
 * @returns {Promise<import('../../types/Types.ts').SessionWorkspaceInfo | undefined>} 会话归属快照或 undefined。
 */
export async function getSessionWorkspaceInfoFromStore(input) {
  const cleanId = input.sessionId.trim();                                      // 裁剪空白后的会话编号
  if (cleanId.length === 0) return undefined;

  // 优先只读命中内存活跃会话，免刷盘零 SQL 立即返回。
  const memSession = input.bus.CallFn({
    from: 'session-store',
    plugin: 'sessions',
    fn: 'peek',
    args: [cleanId],
    reason: '优先只读查询内存会话的工作区归属与运行状态',
  });
  if (memSession !== undefined) {
    return {
      id: memSession.row.id,
      workspaceId: memSession.getWorkspaceId(),
      state: memSession.row.state,
      archived: isMemorySessionArchived(memSession),
    };
  }

  await input.waitFlush();
  const foundRow = input.db
    .select()
    .from(sessionSchema.sessionsTable)
    .where(drizzle.eq(sessionSchema.sessionsTable.id, cleanId))
    .get();
  if (foundRow === undefined) return undefined;

  const summary = sessionSchema.buildSessionSummary(foundRow);
  let workspaceId = '';                                                        // 归一化后的会话工作区编号
  if (summary.workspaceId !== undefined) {
    workspaceId = summary.workspaceId;
  }
  return {
    id: summary.id,
    workspaceId,
    state: summary.state,
    archived: summary.archived === true,
  };
}
