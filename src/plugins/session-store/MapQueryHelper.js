// @ts-check
/**
 * 积木 AI 会话地图图谱组装查询辅助工具（归属 session-store 插件目录）：
 * 1. 核心职责：确立 sessions / messages 表的地图独占查询边界，统一合并持久化会话摘要、
 *    内存实时活跃会话与受控消息预览统计，输出标准会话树图谱；
 * 2. 协作依赖：复用同目录 SessionMapCore.js 纯内存图谱算法、sessions.listInstances 只读接口与
 *    WorkspaceStatsHelper.js 的 20 位 ID 时间解析；
 * 3. 核心导出：buildSessionMapGraph（由 src/plugins/session-store/Index.js 的 SessionStore.buildSessionMap 调用）。
 */
import * as drizzle from 'drizzle-orm';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionSchema from './Schema.js';
import * as sessionMapCore from './SessionMapCore.js';
import * as workspaceStatsHelper from './WorkspaceStatsHelper.js';

/** 单批 SQL IN 查询参数个数上限（远离 SQLite 999 参数阈值）。 */
const SQL_IN_BATCH_SIZE = 90;

/** 默认兜底工作区编号。 */
const DEFAULT_WORKSPACE_ID = 'default';

/** 会话地图默认返回节点条数上限。 */
const DEFAULT_MAP_LIMIT = 120;

/** 会话地图允许单次查询的最大节点条数上限。 */
const MAX_MAP_LIMIT = 400;

/**
 * 分批查询指定会话集合的消息计数、工具调用计数与首末受控字节短预览（独占查询 messages 表）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionIds: readonly string[],
 * }} input 总线门面与待统计会话编号列表。
 * @returns {Map<string, import('./SessionMapCore.js').DbSessionStats>} 按会话编号索引的统计映射。
 */
function queryMapMessageStats(input) {
  /** 按会话编号索引的库内消息统计映射表 @type {Map<string, import('./SessionMapCore.js').DbSessionStats>} */
  const statsMap = new Map();
  if (input.sessionIds.length === 0) return statsMap;

  for (let offset = 0; offset < input.sessionIds.length; offset += SQL_IN_BATCH_SIZE) {
    const batchIds = input.sessionIds.slice(offset, offset + SQL_IN_BATCH_SIZE);
    const placeholders = batchIds.map(() => '?').join(', ');

    //==========================================================
    //  1. 聚合消息总条数与工具调用次数
    //==========================================================
    const countSql = [
      'SELECT session_id, COUNT(*) AS msg_count,',
      "SUM(CASE WHEN role = 'toolResult' THEN 1 ELSE 0 END) AS tool_result_count,",
      "SUM(CASE WHEN tool_calls_json != '' AND json_valid(tool_calls_json) = 1",
      "  AND json_type(tool_calls_json) = 'array' THEN json_array_length(tool_calls_json) ELSE 0 END) AS tc_count",
      `FROM messages WHERE session_id IN (${placeholders}) GROUP BY session_id`,
    ].join(' ');
    const countRows = input.bus.CallFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: countSql, params: batchIds }],
      reason: '汇总会话地图节点的消息与工具调用计数',
    });
    for (const row of countRows) {
      const sid = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      if (sid.length === 0) {
        continue;
      }
      const tcCount = Number(row.tc_count);
      const trCount = Number(row.tool_result_count);
      let effectiveTools = 0;                                                  // 有效工具调用次数
      if (Number.isFinite(tcCount) && tcCount > 0) {
        effectiveTools = tcCount;
      }
      if (effectiveTools === 0 && Number.isFinite(trCount) && trCount > 0) {
        effectiveTools = trCount;
      }
      const rawMsgCount = Number(row.msg_count);
      let messageCount = 0;                                                    // 会话消息总条数
      if (Number.isFinite(rawMsgCount) && rawMsgCount > 0) {
        messageCount = rawMsgCount;
      }
      statsMap.set(sid, {
        messageCount,
        toolCallCount: effectiveTools,
        firstPrompt: '',
        lastReply: '',
      });
    }

    //==========================================================
    //  2. 读取各会话首条用户提问与末条非空助手回复短预览
    //==========================================================
    const promptSql = [
      'SELECT m.session_id, SUBSTR(m.text, 1, 320) AS prompt_text FROM messages m',
      'INNER JOIN (SELECT session_id, MIN(seq) AS min_seq FROM messages',
      `WHERE session_id IN (${placeholders}) AND role = 'user' GROUP BY session_id) first_u`,
      'ON m.session_id = first_u.session_id AND m.seq = first_u.min_seq',
    ].join(' ');
    const promptRows = input.bus.CallFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: promptSql, params: batchIds }],
      reason: '按需读取各会话首条用户提问受控短预览',
    });
    for (const row of promptRows) {
      const sid = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      const target = statsMap.get(sid);
      if (target !== undefined && typeof row.prompt_text === 'string' && row.prompt_text.trim().length > 0) {
        target.firstPrompt = row.prompt_text;
      }
    }

    const replySql = [
      'SELECT m.session_id, SUBSTR(m.text, 1, 400) AS reply_text FROM messages m',
      'INNER JOIN (SELECT session_id, MAX(seq) AS max_seq FROM messages',
      `WHERE session_id IN (${placeholders}) AND role = 'assistant' AND TRIM(text) != ''`,
      'GROUP BY session_id) last_a ON m.session_id = last_a.session_id AND m.seq = last_a.max_seq',
    ].join(' ');
    const replyRows = input.bus.CallFn({
      from: 'session-store',
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: replySql, params: batchIds }],
      reason: '按需读取各会话末条助手回复受控短预览',
    });
    for (const row of replyRows) {
      const sid = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      const target = statsMap.get(sid);
      if (target !== undefined && typeof row.reply_text === 'string' && row.reply_text.trim().length > 0) {
        target.lastReply = row.reply_text;
      }
    }
  }
  return statsMap;
}

/**
 * 从内存会话实例读取可选标题、标题来源、归档状态与归档时间戳扩展快照。
 * @param {import('../../types/Types.ts').SessionInstance} mem 内存会话实例。
 * @returns {{
 *   readonly title?: string,
 *   readonly titleSource?: 'auto' | 'manual',
 *   readonly note?: string,
 *   readonly struck?: boolean,
 *   readonly struckReason?: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 *   readonly archived: boolean,
 *   readonly archivedAt?: number,
 *   readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 *   readonly hasThinkingEffort: boolean,
 * }} 内存标题、地图编辑扩展与归档扩展字段快照。
 */
function readMemoryMapExtras(mem) {
  let title;                                                                   // 内存中缓存的简短目的标题
  const rawTitle = mem.读取扩展数据('title');
  if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
    title = rawTitle.trim();
  }
  /** 内存中缓存的标题来源标记 @type {'auto' | 'manual' | undefined} */
  let titleSource;
  const rawSource = mem.读取扩展数据('titleSource');
  if (title !== undefined && (rawSource === 'auto' || rawSource === 'manual')) {
    titleSource = rawSource;
  }
  let note;                                                                    // 内存中缓存的地图节点备注
  const rawNote = mem.读取扩展数据('note');
  if (typeof rawNote === 'string' && rawNote.trim().length > 0) {
    note = rawNote.trim();
  }
  const rawStruck = mem.读取扩展数据('struck');
  let struck;                                                                  // 内存中缓存的划掉标记
  if (typeof rawStruck === 'boolean') {
    struck = rawStruck;
  }
  let struckReason;                                                            // 内存中缓存的划掉原因
  const rawReason = mem.读取扩展数据('struckReason');
  if (typeof rawReason === 'string' && rawReason.trim().length > 0) {
    struckReason = rawReason.trim();
  }
  const aiPosition = sessionSchema.parseMapNodePosition(mem.读取扩展数据('aiPosition'));
  const archived = mem.row.archived === true
    || mem.row.state === 'archived'
    || mem.读取扩展数据('archived') === true;
  let archivedAt;                                                              // 内存中缓存的归档时间戳
  const rawArchivedAt = mem.读取扩展数据('archivedAt');
  if (archived && typeof rawArchivedAt === 'number' && Number.isFinite(rawArchivedAt) && rawArchivedAt > 0) {
    archivedAt = rawArchivedAt;
  }
  const rawEffort = mem.读取扩展数据('thinkingEffort');
  const hasThinkingEffort = typeof rawEffort === 'string' && rawEffort.trim().length > 0;
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
  return {
    title,
    titleSource,
    note,
    struck,
    struckReason,
    aiPosition,
    archived,
    archivedAt,
    thinkingEffort,
    hasThinkingEffort,
  };
}

/**
 * 合并数据库持久化会话摘要与内存中活跃会话实例（最新状态覆盖、未落盘新会话补全并倒序截断）。
 * @param {{
 *   readonly storedList: readonly import('../../types/Types.ts').StoredSessionSummary[],
 *   readonly memSessions: readonly import('../../types/Types.ts').SessionInstance[],
 *   readonly archivedIds: Set<string>,
 *   readonly includeArchived: boolean,
 *   readonly limit: number,
 *   readonly nowMs: number,
 * }} input 库摘要列表、已过滤内存会话实例列表、已归档集合、归档过滤开关、返回上限与当前毫秒时间。
 * @returns {{
 *   readonly summaries: import('../../types/Types.ts').StoredSessionSummary[],
 *   readonly memById: Map<string, import('../../types/Types.ts').SessionInstance>,
 *   readonly archivedCount: number,
 * }} 合并排序后的摘要列表、内存会话索引与已归档总数。
 */
function mergeStoredAndMemorySessions(input) {
  /** 按会话 ID 索引的合并摘要表 @type {Map<string, import('../../types/Types.ts').StoredSessionSummary>} */
  const byId = new Map();
  for (const stored of input.storedList) {
    byId.set(stored.id, stored);
  }

  /** 按会话 ID 索引的内存活跃会话映射表 @type {Map<string, import('../../types/Types.ts').SessionInstance>} */
  const memById = new Map();
  for (const mem of input.memSessions) {
    const memExtras = readMemoryMapExtras(mem);
    if (memExtras.archived) {
      input.archivedIds.add(mem.row.id);
    }
    if (!input.includeArchived && memExtras.archived) {
      byId.delete(mem.row.id);
      continue;
    }

    memById.set(mem.row.id, mem);
    const memWsId = mem.getWorkspaceId();
    const existing = byId.get(mem.row.id);
    if (existing !== undefined) {
      let nextTitle = existing.title;
      let nextTitleSource = existing.titleSource;
      if (memExtras.title !== undefined) {
        nextTitle = memExtras.title;
        nextTitleSource = memExtras.titleSource;
      }
      if (mem.读取扩展数据('title') === '') {
        nextTitle = undefined;
        nextTitleSource = undefined;
      }
      const nextArchived = existing.archived === true || memExtras.archived;
      let nextArchivedAt = existing.archivedAt;
      if (memExtras.archivedAt !== undefined) {
        nextArchivedAt = memExtras.archivedAt;
      }
      let nextNote = existing.note;
      if (memExtras.note !== undefined) {
        nextNote = memExtras.note;
      }
      if (mem.读取扩展数据('note') === '') {
        nextNote = undefined;
      }
      let nextStruck = existing.struck === true;
      if (memExtras.struck !== undefined) {
        nextStruck = memExtras.struck;
      }
      let nextStruckReason = existing.struckReason;
      if (nextStruck && memExtras.struckReason !== undefined) {
        nextStruckReason = memExtras.struckReason;
      }
      if (!nextStruck) {
        nextStruckReason = undefined;
      }
      let nextAiPosition = existing.aiPosition;
      if (memExtras.aiPosition !== undefined) {
        nextAiPosition = memExtras.aiPosition;
      }
      let nextThinkingEffort = recordUtils.normalizeThinkingEffort({ value: existing.thinkingEffort });
      if (memExtras.hasThinkingEffort) {
        nextThinkingEffort = memExtras.thinkingEffort;
      }

      const hasPendingOrLive =
        mem.row.state === 'running' || mem.messages.length > 0 || mem.appendMessages.length > 0;
      if (hasPendingOrLive) {
        let nextUpdated = existing.updatedAt;
        if (mem.row.state === 'running') {
          nextUpdated = Math.max(existing.updatedAt, input.nowMs);
        }
        let nextOrigin = existing.originBotId;
        if (mem.row.originBotId.length > 0) {
          nextOrigin = mem.row.originBotId;
        }
        let nextCurrent = existing.currentBotId;
        if (mem.row.currentBotId.length > 0) {
          nextCurrent = mem.row.currentBotId;
        }
        let nextHandled = existing.handledBotIds;
        if (mem.row.handledBotIds.length > 0) {
          nextHandled = mem.row.handledBotIds;
        }
        let nextWorkspaceId = existing.workspaceId;
        if (memWsId.length > 0) {
          nextWorkspaceId = memWsId;
        }
        byId.set(mem.row.id, {
          ...existing,
          originBotId: nextOrigin,
          currentBotId: nextCurrent,
          handledBotIds: nextHandled,
          workspaceId: nextWorkspaceId,
          model: mem.row.model,
          state: mem.row.state,
          steps: mem.row.steps,
          reply: mem.row.reply,
          title: nextTitle,
          titleSource: nextTitleSource,
          note: nextNote,
          struck: nextStruck,
          struckReason: nextStruckReason,
          aiPosition: nextAiPosition,
          archived: nextArchived,
          archivedAt: nextArchivedAt,
          thinkingEffort: nextThinkingEffort,
          meta: mem.row.meta,
          updatedAt: nextUpdated,
        });
        continue;
      }
      byId.set(mem.row.id, {
        ...existing,
        title: nextTitle,
        titleSource: nextTitleSource,
        note: nextNote,
        struck: nextStruck,
        struckReason: nextStruckReason,
        aiPosition: nextAiPosition,
        archived: nextArchived,
        archivedAt: nextArchivedAt,
        thinkingEffort: nextThinkingEffort,
      });
      continue;
    }

    const rawBot = mem.读取扩展数据('botId');
    let memBotId = 'default';
    if (typeof rawBot === 'string' && rawBot.trim().length > 0) {
      memBotId = rawBot.trim();
    }
    const rawBotName = mem.读取扩展数据('botName');
    let memBotName = memBotId;
    if (typeof rawBotName === 'string' && rawBotName.trim().length > 0) {
      memBotName = rawBotName.trim();
    }
    let memWorkspace = DEFAULT_WORKSPACE_ID;
    if (memWsId.length > 0) {
      memWorkspace = memWsId;
    }
    const rawChannel = mem.读取扩展数据('channel');
    let memChannel = 'http';
    if (typeof rawChannel === 'string' && rawChannel.trim().length > 0) {
      memChannel = rawChannel.trim();
    }
    if (memChannel === 'http_tool') {
      continue;
    }
    let createdAt = workspaceStatsHelper.parseId20TimestampMs({ sessionId: mem.row.id, fallbackMs: input.nowMs });
    if (mem.runStartedAt > 0 && mem.runStartedAt < createdAt) {
      createdAt = mem.runStartedAt;
    }
    let originBotId = mem.row.originBotId;
    if (originBotId.length === 0) {
      originBotId = memBotId;
    }
    let currentBotId = mem.row.currentBotId;
    if (currentBotId.length === 0) {
      currentBotId = memBotId;
    }
    let handledBotIds = mem.row.handledBotIds;
    if (handledBotIds.length === 0 && currentBotId.length > 0) {
      handledBotIds = [currentBotId];
    }
    byId.set(mem.row.id, {
      id: mem.row.id,
      botId: memBotId,
      botName: memBotName,
      originBotId,
      currentBotId,
      handledBotIds,
      workspace: memWorkspace,
      workspaceId: memWsId,
      kind: mem.row.kind,
      channel: memChannel,
      model: mem.row.model,
      state: mem.row.state,
      steps: mem.row.steps,
      reply: mem.row.reply,
      title: memExtras.title,
      titleSource: memExtras.titleSource,
      note: memExtras.note,
      struck: memExtras.struck === true,
      struckReason: memExtras.struckReason,
      aiPosition: memExtras.aiPosition,
      archived: memExtras.archived,
      archivedAt: memExtras.archivedAt,
      thinkingEffort: memExtras.thinkingEffort,
      meta: mem.row.meta,
      createdAt,
      updatedAt: input.nowMs,
    });
  }

  const sortedNewest = [...byId.values()].sort((a, b) => b.id.localeCompare(a.id));
  return {
    summaries: sortedNewest.slice(0, input.limit),
    memById,
    archivedCount: input.archivedIds.size,
  };
}

/**
 * 统一组装机器人或工作区会话地图（走 Drizzle 索引查询 + 单次 sessions.listInstances + 独占 messages 统计）。
 * 调用方：由 src/plugins/session-store/Index.js 的 SessionStore.buildSessionMap 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly query?: import('../../types/Types.ts').BuildSessionMapQuery,
 * }} input 总线门面、Drizzle 实例与可选机器人/工作区/条数筛选条件。
 * @returns {import('../../types/Types.ts').BuiltSessionMapResult} 图谱节点、血缘边、已归档总数与生成时间戳。
 */
export function buildSessionMapGraph(input) {

  //==========================================================
  //  1. 规整过滤条件并走索引读取持久化 sessions 摘要及统计归档数
  //==========================================================
  const query = input.query;
  let botId = '';                                                              // 可选机器人 ID 过滤值
  let workspaceId = '';                                                        // 可选工作区 ID 过滤值
  let limit = DEFAULT_MAP_LIMIT;                                               // 本次地图最大返回节点数
  let includeArchived = false;                                                 // 是否包含已归档隐藏会话
  if (query !== undefined) {
    if (typeof query.botId === 'string' && query.botId.trim().length > 0) {
      botId = query.botId.trim();
    }
    if (typeof query.workspaceId === 'string' && query.workspaceId.trim().length > 0) {
      workspaceId = query.workspaceId.trim();
    }
    if (typeof query.limit === 'number' && Number.isInteger(query.limit) && query.limit > 0) {
      limit = Math.min(query.limit, MAX_MAP_LIMIT);
    }
    if (query.includeArchived === true) {
      includeArchived = true;
    }
  }

  const tbl = sessionSchema.sessionsTable;                                     // sessions 表 Drizzle 定义
  /** 按条件构造的 Drizzle WHERE 筛选片段列表 @type {import('drizzle-orm').SQL[]} */
  const filters = [];
  if (botId.length > 0) {
    filters.push(drizzle.eq(tbl.botId, botId));
  }
  if (workspaceId.length > 0) {
    filters.push(drizzle.eq(tbl.workspaceId, workspaceId));
  }

  /** 查询出的数据库原始会话记录行 @type {Array<typeof sessionSchema.sessionsTable.$inferSelect>} */
  let dbRows = [];
  if (filters.length === 0) {
    dbRows = input.db.select().from(tbl).orderBy(drizzle.desc(tbl.id)).all();
  }
  if (filters.length === 1) {
    dbRows = input.db.select().from(tbl).where(filters[0]).orderBy(drizzle.desc(tbl.id)).all();
  }
  if (filters.length === 2) {
    dbRows = input.db
      .select()
      .from(tbl)
      .where(drizzle.and(filters[0], filters[1]))
      .orderBy(drizzle.desc(tbl.id))
      .all();
  }

  /** 转换后的持久化会话摘要列表 @type {import('../../types/Types.ts').StoredSessionSummary[]} */
  const storedList = [];
  /** 查询范围下已归档隐藏会话 ID 集合 @type {Set<string>} */
  const archivedIds = new Set();
  for (const row of dbRows) {
    const summary = sessionSchema.buildSessionSummary(row);
    if (summary.channel === 'http_tool') {
      continue;
    }
    if (summary.archived === true) {
      archivedIds.add(summary.id);
      if (!includeArchived) {
        continue;
      }
    }
    if (storedList.length < limit) {
      storedList.push(summary);
    }
  }

  //==========================================================
  //  2. 单次只读提取内存会话、合并统计并组装树形图谱
  //==========================================================
  /** 可选机器人 ID 过滤值 @type {string | undefined} */
  let memBotFilter;
  if (botId.length > 0) {
    memBotFilter = botId;
  }
  /** 可选工作区 ID 过滤值 @type {string | undefined} */
  let memWsFilter;
  if (workspaceId.length > 0) {
    memWsFilter = workspaceId;
  }
  const memSessions = input.bus.CallFn({
    from: 'session-store',
    plugin: 'sessions',
    fn: 'listInstances',
    args: [{ botId: memBotFilter, workspaceId: memWsFilter }],
    reason: '单次只读提取匹配条件的内存活跃会话以合并会话地图',
  });

  const nowMs = Date.now();                                                    // 地图快照生成毫秒时间戳
  const merged = mergeStoredAndMemorySessions({
    storedList,
    memSessions,
    archivedIds,
    includeArchived,
    limit,
    nowMs,
  });
  const dbStatsById = queryMapMessageStats({
    bus: input.bus,
    sessionIds: merged.summaries.map((item) => item.id),
  });
  const graph = sessionMapCore.assembleMapGraph({
    summaries: merged.summaries,
    memById: merged.memById,
    dbStatsById,
    nowMs,
  });

  return {
    nodes: graph.nodes,
    edges: graph.edges,
    archivedCount: merged.archivedCount,
    generatedAt: nowMs,
  };
}
