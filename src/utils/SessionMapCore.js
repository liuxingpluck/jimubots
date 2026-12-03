// @ts-check
/**
 * 积木 AI 会话地图共享图谱组装内核（供 ch_web_api 与 workspaces 插件共同复用）：
 * 生成受控字节短预览、多 Bot 归属轨迹、耗时与工具调用统计，并组装前后台树形与主干脉络边。
 */
import * as recordUtils from './RecordUtils.js';
import * as sessionUtils from './SessionUtils.js';

/** 用户首句预览最大字符数。 */
const PROMPT_PREVIEW_MAX_CHARS = 160;

/** 助手回复预览最大字符数。 */
const REPLY_PREVIEW_MAX_CHARS = 200;

/** 同并发波次允许的起始创建时间最大间隔（15 秒）。 */
const CONCURRENT_WAVE_GAP_MS = 15_000;

/** 判定并发时间窗重叠的单会话最大窗口跨度（10 分钟，防远古续聊会话吞并后续波次）。 */
const MAX_OVERLAP_WINDOW_MS = 10 * 60_000;

/** 20 位数字会话编号正则。 */
const ID20_RE = /^\d{20}$/u;

/**
 * 会话地图单节点结构（对应单个 20 位并发会话）。
 * @typedef {Object} SessionMapNode
 * @property {string} id 20 位时间有序会话编号。
 * @property {string} botId 归属机器人 ID。
 * @property {string} botName 归属机器人展示名称。
 * @property {string} originBotId 来源机器人 ID。
 * @property {string} currentBotId 当前正在处理的机器人 ID。
 * @property {readonly string[]} handledBotIds 历史处理过的机器人 ID 列表（去重保序）。
 * @property {string} workspaceId 所属工作区编号。
 * @property {string} kind 会话类型（front / work 等）。
 * @property {import('../Types.ts').SessionState} state 运行状态。
 * @property {number} steps 累计模型推理步数。
 * @property {string} model 模型标识。
 * @property {number} createdAt 创建毫秒时间戳。
 * @property {number} updatedAt 最近更新毫秒时间戳。
 * @property {number} elapsedMs 运行耗时毫秒数。
 * @property {string} promptPreview 首条用户提问短预览（≤160 字符）。
 * @property {string} replyPreview 最终回复短预览（≤200 字符）。
 * @property {number} messageCount 消息总条数。
 * @property {number} toolCallCount 工具调用总次数。
 * @property {string | null} forkFromSessionId 分叉来源会话编号（无分叉时为 null）。
 * @property {string} concurrentGroup 并发波次分组标识（如 wave-1）。
 */

/**
 * 会话地图边结构（fork 显式分叉线 / sequence 主干时序演进线）。
 * @typedef {Object} SessionMapEdge
 * @property {string} id 边唯一编号。
 * @property {string} source 起点会话编号。
 * @property {string} target 终点会话编号。
 * @property {'fork' | 'sequence'} kind 边语义类别。
 */

/**
 * 规整并截断单行文本预览（去除多余空白并附加省略号）。
 * 建议英文：clipPreviewText
 * @param {{ readonly text: string, readonly maxChars: number }} input 原文本与字符上限。
 * @returns {string} 受控长度的单行预览文本。
 */
export function 截断单行预览(input) {
  const clean = input.text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= input.maxChars) return clean;

  return `${clean.slice(0, input.maxChars)}…`;
}

/**
 * 从内存会话实例中统计消息数、工具调用数与首末预览（兼容刚入队尚未搬运的首条文本）。
 * @param {import('../Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {import('./SessionMapDb.js').DbSessionStats} 提取后的预览与计数快照。
 */
function readMemoryStats(memSession) {
  let firstPrompt = '';
  let lastReply = '';
  let toolCallsSum = 0;
  let toolResultsSum = 0;

  for (const msg of memSession.messages) {
    if (msg.role === 'user' && firstPrompt.length === 0 && msg.text.trim().length > 0) {
      firstPrompt = msg.text;
    }
    if (msg.role === 'assistant' && msg.text.trim().length > 0) {
      lastReply = msg.text;
    }
    if (msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      toolCallsSum += msg.toolCalls.length;
    }
    if (msg.role === 'toolResult') {
      toolResultsSum += 1;
    }
  }
  if (firstPrompt.length === 0 && memSession.appendMessages.length > 0) {
    const firstQueued = memSession.appendMessages[0];
    if (firstQueued !== undefined && firstQueued.content.trim().length > 0) {
      firstPrompt = firstQueued.content;
    }
  }

  let effectiveTools = toolCallsSum;
  if (effectiveTools === 0) {
    effectiveTools = toolResultsSum;
  }
  return {
    messageCount: memSession.messages.length + memSession.appendMessages.length,
    toolCallCount: effectiveTools,
    firstPrompt,
    lastReply,
  };
}

/**
 * 从会话摘要中解析去重后的来源/当前/历史处理机器人三列（缺失时安全回落至 botId）。
 * @param {import('../Types.ts').StoredSessionSummary} item 会话摘要。
 * @returns {{
 *   readonly originBotId: string,
 *   readonly currentBotId: string,
 *   readonly handledBotIds: string[],
 * }} 多 Bot 归属三列。
 */
function resolveNodeBotAttribution(item) {
  let originBotId = '';
  if (typeof item.originBotId === 'string' && item.originBotId.trim().length > 0) {
    originBotId = item.originBotId.trim();
  }
  if (originBotId.length === 0 && item.botId.trim().length > 0) {
    originBotId = item.botId.trim();
  }
  let currentBotId = '';
  if (typeof item.currentBotId === 'string' && item.currentBotId.trim().length > 0) {
    currentBotId = item.currentBotId.trim();
  }
  if (currentBotId.length === 0 && item.botId.trim().length > 0) {
    currentBotId = item.botId.trim();
  }
  const handledBotIds = sessionUtils.规整去重标识列表({
    rawList: item.handledBotIds,
    ensureIds: [originBotId, currentBotId, item.botId],
  });
  return { originBotId, currentBotId, handledBotIds };
}

/**
 * 从会话摘要解析所属工作区编号（兼容 workspaceId 与历史 workspace 字段）。
 * @param {import('../Types.ts').StoredSessionSummary} item 会话摘要。
 * @returns {string} 归一化工作区编号。
 */
function resolveSummaryWorkspaceId(item) {
  if (typeof item.workspaceId === 'string' && item.workspaceId.trim().length > 0) {
    return item.workspaceId.trim();
  }
  const metaWsId = recordUtils.readStringField({ record: item.meta, keys: ['workspaceId', 'workspace'] });
  if (metaWsId.length > 0) return metaWsId;

  if (typeof item.workspace === 'string' && item.workspace.trim().length > 0) {
    return item.workspace.trim();
  }
  return '';
}

/**
 * 组装完整会话地图节点与图谱边（含多 Bot 归属三列、并发波次、fork 树分支边与主干 sequence 边）。
 * @param {{
 *   readonly summaries: readonly import('../Types.ts').StoredSessionSummary[],
 *   readonly memById: ReadonlyMap<string, import('../Types.ts').SessionInstance>,
 *   readonly dbStatsById: ReadonlyMap<string, import('./SessionMapDb.js').DbSessionStats>,
 *   readonly nowMs: number,
 * }} input 候选会话摘要、内存映射、数据库消息统计与当前时间戳。
 * @returns {{ readonly nodes: SessionMapNode[], readonly edges: SessionMapEdge[] }} 地图节点与边集合。
 */
export function assembleMapGraph(input) {
  /** @type {SessionMapNode[]} */
  const nodes = [];
  for (const item of input.summaries) {
    const dbStats = input.dbStatsById.get(item.id);
    const mem = input.memById.get(item.id);
    let memStats;
    if (mem !== undefined) {
      memStats = readMemoryStats(mem);
    }

    let messageCount = 0;
    let toolCallCount = 0;
    let rawPrompt = '';
    let rawReply = '';
    if (dbStats !== undefined) {
      messageCount = dbStats.messageCount;
      toolCallCount = dbStats.toolCallCount;
      rawPrompt = dbStats.firstPrompt;
      rawReply = dbStats.lastReply;
    }
    if (memStats !== undefined) {
      messageCount = Math.max(messageCount, memStats.messageCount);
      toolCallCount = Math.max(toolCallCount, memStats.toolCallCount);
      if (rawPrompt.length === 0 && memStats.firstPrompt.length > 0) {
        rawPrompt = memStats.firstPrompt;
      }
      if (memStats.lastReply.length > 0) {
        rawReply = memStats.lastReply;
      }
    }
    if (rawReply.length === 0 && item.reply.trim().length > 0) {
      rawReply = item.reply;
    }

    let elapsedMs = Math.max(0, item.updatedAt - item.createdAt);
    if (item.state === 'running' && mem !== undefined && mem.runStartedAt > 0) {
      elapsedMs = Math.max(0, input.nowMs - mem.runStartedAt);
    }

    const rawFork = recordUtils.readStringField({ record: item.meta, keys: ['forkFromSessionId'] });
    /** @type {string | null} */
    let forkFromSessionId = null;
    if (ID20_RE.test(rawFork) && rawFork !== item.id) {
      forkFromSessionId = rawFork;
    }
    let kind = 'front';
    if (typeof item.kind === 'string' && item.kind.trim().length > 0) {
      kind = item.kind.trim();
    }
    const botAttr = resolveNodeBotAttribution(item);

    nodes.push({
      id: item.id,
      botId: item.botId,
      botName: item.botName,
      originBotId: botAttr.originBotId,
      currentBotId: botAttr.currentBotId,
      handledBotIds: botAttr.handledBotIds,
      workspaceId: resolveSummaryWorkspaceId(item),
      kind,
      state: item.state,
      steps: item.steps,
      model: item.model,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      elapsedMs,
      promptPreview: 截断单行预览({ text: rawPrompt, maxChars: PROMPT_PREVIEW_MAX_CHARS }),
      replyPreview: 截断单行预览({ text: rawReply, maxChars: REPLY_PREVIEW_MAX_CHARS }),
      messageCount,
      toolCallCount,
      forkFromSessionId,
      concurrentGroup: 'wave-1',
    });
  }

  nodes.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  });

  let waveIndex = 0;
  let prevCreatedAt = 0;
  let waveMaxEndAt = 0;
  for (const node of nodes) {
    let endAt = node.createdAt;
    if (node.state === 'running') {
      endAt = Math.max(node.createdAt, input.nowMs);
    }
    if (node.state !== 'running' && node.updatedAt > node.createdAt) {
      endAt = Math.min(node.updatedAt, node.createdAt + MAX_OVERLAP_WINDOW_MS);
    }

    const joinsWave = waveIndex > 0
      && (node.createdAt - prevCreatedAt <= CONCURRENT_WAVE_GAP_MS || node.createdAt <= waveMaxEndAt);
    if (!joinsWave) {
      waveIndex += 1;
      waveMaxEndAt = endAt;
    }
    if (joinsWave) {
      waveMaxEndAt = Math.max(waveMaxEndAt, endAt);
    }
    prevCreatedAt = node.createdAt;
    node.concurrentGroup = `wave-${String(waveIndex)}`;
  }

  const nodeIds = new Set(nodes.map((n) => n.id));
  const forkPairs = new Set();
  /** @type {SessionMapEdge[]} */
  const edges = [];
  /** @type {string[]} */
  const trunkRootIds = [];

  for (const node of nodes) {
    const hasParent = node.forkFromSessionId !== null && nodeIds.has(node.forkFromSessionId);
    if (hasParent && node.forkFromSessionId !== null) {
      const pairKey = `${node.forkFromSessionId}->${node.id}`;
      forkPairs.add(pairKey);
      edges.push({
        id: `fork:${pairKey}`,
        source: node.forkFromSessionId,
        target: node.id,
        kind: 'fork',
      });
    }
    if (node.forkFromSessionId === null) {
      trunkRootIds.push(node.id);
    }
  }

  // 主干按时间串联根节点，避免派生 work/分叉节点横插进前台主干脉络线。
  for (let idx = 1; idx < trunkRootIds.length; idx += 1) {
    const prevRoot = trunkRootIds[idx - 1];
    const curRoot = trunkRootIds[idx];
    const pairKey = `${prevRoot}->${curRoot}`;
    if (!forkPairs.has(pairKey)) {
      edges.push({
        id: `seq:${pairKey}`,
        source: prevRoot,
        target: curRoot,
        kind: 'sequence',
      });
    }
  }

  return { nodes, edges };
}
