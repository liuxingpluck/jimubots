// @ts-check
/**
 * 积木 AI 会话地图共享查询与内存合并辅助模块（供 ch_web_api 与 workspaces 共用）：
 * 1. 分批执行 SQLite 受控字节查询，汇总各会话消息总数、工具调用数与首末预览；
 * 2. 将持久化摘要与内存中正在运行的会话实时快照合并，支持按 botId 与 workspaceId 过滤。
 */
import * as recordUtils from './RecordUtils.js';

/** 单批 SQL IN 查询参数个数上限（远离 SQLite 999 参数阈值）。 */
const SQL_IN_BATCH_SIZE = 90;

/** 20 位数字会话编号正则。 */
const ID20_RE = /^\d{20}$/u;

/**
 * 数据库聚合提取的单会话消息统计与截断预览。
 * @typedef {Object} DbSessionStats
 * @property {number} messageCount 会话累计消息总条数。
 * @property {number} toolCallCount 会话累计工具调用次数。
 * @property {string} firstPrompt 首条用户提问截断文本。
 * @property {string} lastReply 末条非空助手回复截断文本。
 */

/**
 * 从 20 位时间有序编号前 17 位还原本地毫秒时间戳（非法格式兜底返回当前时间）。
 * @param {{ readonly sessionId: string, readonly fallbackMs: number }} input 会话编号与兜底时间。
 * @returns {number} 毫秒时间戳。
 */
export function parseId20TimestampMs(input) {
  if (!ID20_RE.test(input.sessionId)) return input.fallbackMs;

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
 * 读取内存会话实例的生效工作区编号（优先 workspaceId，其次兼容 workspace）。
 * @param {import('../Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {string} 工作区编号（缺省空串）。
 */
export function resolveMemorySessionWorkspaceId(memSession) {
  const rawWsId = memSession.读取扩展数据('workspaceId');
  if (typeof rawWsId === 'string' && rawWsId.trim().length > 0) {
    return rawWsId.trim();
  }
  const rawWs = memSession.读取扩展数据('workspace');
  if (typeof rawWs === 'string' && rawWs.trim().length > 0) {
    return rawWs.trim();
  }
  return '';
}

/**
 * 兼容解析持久化会话行的生效工作区 ID：优先 workspace_id 列，其次 meta_json.workspaceId / workspace，最后回落 workspace 列。
 * @param {Record<string, unknown>} row SQLite sessions 查询原始行。
 * @returns {string} 生效工作区编号（未知返回空串）。
 */
export function resolveSessionRowWorkspaceId(row) {
  const directId = recordUtils.readStringField({ record: row, keys: ['workspace_id', 'workspaceId'] });
  if (directId.length > 0) return directId;

  if (typeof row.meta_json === 'string' && row.meta_json.trim().length > 0) {
    try {
      /** @type {unknown} */
      const decoded = JSON.parse(row.meta_json);
      const metaObj = recordUtils.toPlainObject(decoded);
      const metaWs = recordUtils.readStringField({ record: metaObj, keys: ['workspaceId', 'workspace'] });
      if (metaWs.length > 0) return metaWs;
    } catch {
      // 忽略损坏的 meta_json，继续回落至 workspace 列
    }
  }
  return recordUtils.readStringField({ record: row, keys: ['workspace'] });
}

/**
 * 分批查询指定会话集合的消息计数、工具调用计数与首末短文本预览（字节受控）。
 * 建议英文：queryMapDbStats
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly from?: string,
 *   readonly sessionIds: readonly string[],
 * }} input 总线门面、调用模块名与会话编号列表。
 * @returns {Map<string, DbSessionStats>} 按会话编号索引的统计映射。
 */
export function 查询地图消息统计(input) {
  /** @type {Map<string, DbSessionStats>} */
  const statsMap = new Map();
  if (input.sessionIds.length === 0) return statsMap;

  let caller = 'ch_web_api';
  if (typeof input.from === 'string' && input.from.trim().length > 0) {
    caller = input.from.trim();
  }

  for (let offset = 0; offset < input.sessionIds.length; offset += SQL_IN_BATCH_SIZE) {
    const batchIds = input.sessionIds.slice(offset, offset + SQL_IN_BATCH_SIZE);
    const placeholders = batchIds.map(() => '?').join(', ');

    const countSql = [
      'SELECT session_id, COUNT(*) AS msg_count,',
      "SUM(CASE WHEN role = 'toolResult' THEN 1 ELSE 0 END) AS tool_result_count,",
      "SUM(CASE WHEN tool_calls_json != '' AND json_valid(tool_calls_json) = 1",
      "  AND json_type(tool_calls_json) = 'array' THEN json_array_length(tool_calls_json) ELSE 0 END) AS tc_count",
      `FROM messages WHERE session_id IN (${placeholders}) GROUP BY session_id`,
    ].join(' ');
    const countRows = input.bus.callFn({
      from: caller,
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
      let effectiveTools = 0;
      if (Number.isFinite(tcCount) && tcCount > 0) {
        effectiveTools = tcCount;
      }
      if (effectiveTools === 0 && Number.isFinite(trCount) && trCount > 0) {
        effectiveTools = trCount;
      }
      const rawMsgCount = Number(row.msg_count);
      let messageCount = 0;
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

    const promptSql = [
      'SELECT m.session_id, SUBSTR(m.text, 1, 320) AS prompt_text FROM messages m',
      'INNER JOIN (SELECT session_id, MIN(seq) AS min_seq FROM messages',
      `WHERE session_id IN (${placeholders}) AND role = 'user' GROUP BY session_id) first_u`,
      'ON m.session_id = first_u.session_id AND m.seq = first_u.min_seq',
    ].join(' ');
    const promptRows = input.bus.callFn({
      from: caller,
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: promptSql, params: batchIds }],
      reason: '按需读取各会话首条用户提问受控短预览',
    });
    for (const row of promptRows) {
      const sid = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      let text = '';
      if (typeof row.prompt_text === 'string') {
        text = row.prompt_text;
      }
      const target = statsMap.get(sid);
      if (target !== undefined && text.trim().length > 0) {
        target.firstPrompt = text;
      }
    }

    const replySql = [
      'SELECT m.session_id, SUBSTR(m.text, 1, 400) AS reply_text FROM messages m',
      'INNER JOIN (SELECT session_id, MAX(seq) AS max_seq FROM messages',
      `WHERE session_id IN (${placeholders}) AND role = 'assistant' AND TRIM(text) != ''`,
      'GROUP BY session_id) last_a ON m.session_id = last_a.session_id AND m.seq = last_a.max_seq',
    ].join(' ');
    const replyRows = input.bus.callFn({
      from: caller,
      plugin: 'store',
      fn: 'queryAll',
      args: [{ sql: replySql, params: batchIds }],
      reason: '按需读取各会话末条助手回复受控短预览',
    });
    for (const row of replyRows) {
      const sid = recordUtils.readStringField({ record: row, keys: ['session_id'] });
      let text = '';
      if (typeof row.reply_text === 'string') {
        text = row.reply_text;
      }
      const target = statsMap.get(sid);
      if (target !== undefined && text.trim().length > 0) {
        target.lastReply = text;
      }
    }
  }
  return statsMap;
}

/**
 * 合并 SQLite 会话摘要与内存活跃会话，输出按最新倒序截断后的候选列表（支持 Bot 与 Workspace 过滤）。
 * @param {{
 *   readonly storedList: readonly import('../Types.ts').StoredSessionSummary[],
 *   readonly memSessions: readonly import('../Types.ts').SessionInstance[],
 *   readonly botIdFilter: string,
 *   readonly workspaceIdFilter?: string,
 *   readonly limit: number,
 *   readonly nowMs: number,
 * }} input 数据库摘要、内存会话列表、机器人过滤条件、可选工作区过滤、条数上限与当前时刻。
 * @returns {{
 *   readonly summaries: import('../Types.ts').StoredSessionSummary[],
 *   readonly memById: Map<string, import('../Types.ts').SessionInstance>,
 * }} 合并后的会话摘要及内存索引。
 */
export function mergeStoredAndMemorySessions(input) {
  /** @type {Map<string, import('../Types.ts').StoredSessionSummary>} */
  const byId = new Map();
  for (const stored of input.storedList) {
    byId.set(stored.id, stored);
  }

  let wsFilter = '';
  if (typeof input.workspaceIdFilter === 'string' && input.workspaceIdFilter.trim().length > 0) {
    wsFilter = input.workspaceIdFilter.trim();
  }

  /** @type {Map<string, import('../Types.ts').SessionInstance>} */
  const memById = new Map();
  for (const mem of input.memSessions) {
    const rawBot = mem.读取扩展数据('botId');
    let memBotId = 'default';
    if (typeof rawBot === 'string' && rawBot.trim().length > 0) {
      memBotId = rawBot.trim();
    }
    if (input.botIdFilter.length > 0 && memBotId !== input.botIdFilter) {
      continue;
    }
    const memWsId = resolveMemorySessionWorkspaceId(mem);
    if (wsFilter.length > 0 && memWsId !== wsFilter) {
      continue;
    }
    memById.set(mem.row.id, mem);

    const existing = byId.get(mem.row.id);
    if (existing !== undefined) {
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
          meta: mem.row.meta,
          updatedAt: nextUpdated,
        });
      }
      continue;
    }

    const rawBotName = mem.读取扩展数据('botName');
    let memBotName = memBotId;
    if (typeof rawBotName === 'string' && rawBotName.trim().length > 0) {
      memBotName = rawBotName.trim();
    }
    let memWorkspace = 'default';
    if (memWsId.length > 0) {
      memWorkspace = memWsId;
    }
    const rawChannel = mem.读取扩展数据('channel');
    let memChannel = 'http';
    if (typeof rawChannel === 'string' && rawChannel.trim().length > 0) {
      memChannel = rawChannel.trim();
    }
    let createdAt = parseId20TimestampMs({ sessionId: mem.row.id, fallbackMs: input.nowMs });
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
      meta: mem.row.meta,
      createdAt,
      updatedAt: input.nowMs,
    });
  }

  const sortedNewest = [...byId.values()].sort((a, b) => b.id.localeCompare(a.id));
  return {
    summaries: sortedNewest.slice(0, input.limit),
    memById,
  };
}
