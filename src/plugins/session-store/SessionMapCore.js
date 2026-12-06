// @ts-check
/**
 * 积木 AI 会话地图纯内存图谱组装内核（归属 plugins/session-store 插件目录）：
 * 1. 核心职责：生成受控字节短预览、多 Bot 归属轨迹、耗时与工具调用统计，并组装前后台树形与主干脉络边；
 * 2. 协作关系：由同目录 MapQueryHelper.js 独占调用，统一复用 RecordUtils.ID20_RE / clipSingleLine / 规整去重标识列表；
 * 3. 核心导出：assembleMapGraph 及 DbSessionStats / SessionMapNode / SessionMapEdge 类型定义。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 用户首句预览最大字符数。 */
const PROMPT_PREVIEW_MAX_CHARS = 160;

/** 助手回复预览最大字符数。 */
const REPLY_PREVIEW_MAX_CHARS = 200;

/** 同并发波次允许的起始创建时间最大间隔（15 秒）。 */
const CONCURRENT_WAVE_GAP_MS = 15_000;

/** 判定并发时间窗重叠的单会话最大窗口跨度（10 分钟，防远古续聊会话吞并后续波次）。 */
const MAX_OVERLAP_WINDOW_MS = 10 * 60_000;

/**
 * 数据库聚合提取的单会话消息统计与截断预览。
 * @typedef {Object} DbSessionStats
 * @property {number} messageCount 会话累计消息总条数。
 * @property {number} toolCallCount 会话累计工具调用次数。
 * @property {string} firstPrompt 首条用户提问截断文本。
 * @property {string} lastReply 末条非空助手回复截断文本。
 */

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
 * @property {import('../../types/Types.ts').SessionState} state 运行状态。
 * @property {number} steps 累计模型推理步数。
 * @property {string} model 模型标识。
 * @property {import('../../types/Types.ts').ThinkingEffort} thinkingEffort 模型思考强度档位（缺省为 default）。
 * @property {number} createdAt 创建毫秒时间戳。
 * @property {number} updatedAt 最近更新毫秒时间戳。
 * @property {number} elapsedMs 运行耗时毫秒数。
 * @property {string} promptPreview 首条用户提问短预览（≤160 字符）。
 * @property {string} replyPreview 最终回复短预览（≤200 字符）。
 * @property {number} messageCount 消息总条数。
 * @property {number} toolCallCount 工具调用总次数。
 * @property {string} [title] 会话简短目的标题（可选）。
 * @property {'auto' | 'manual'} [titleSource] 标题来源标记（自动提炼或手动修改）。
 * @property {string} [note] 地图节点备注说明（可选）。
 * @property {boolean} [struck] 是否已划掉作废（保留可见但显示删除线）。
 * @property {string} [struckReason] 节点划掉原因说明（可选）。
 * @property {import('../../types/Types.ts').MapNodePosition} [aiPosition] AI 决策模型指定坐标（可选）。
 * @property {boolean} [archived] 是否已归档隐藏。
 * @property {number} [archivedAt] 归档隐藏毫秒时间戳。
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
 * 从内存会话实例中统计消息数、工具调用数与首末预览（兼容刚入队尚未搬运的首条文本）。
 * @param {import('../../types/Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {DbSessionStats} 提取后的预览与计数快照。
 */
function readMemoryStats(memSession) {
  let firstPrompt = '';                                                        // 首条非空用户提问文本
  let lastReply = '';                                                          // 末条非空助手回复文本
  let toolCallsSum = 0;                                                        // assistant.toolCalls 累计条数
  let toolResultsSum = 0;                                                      // toolResult 消息累计条数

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

  let effectiveTools = toolCallsSum;                                           // 生效的工具调用统计次数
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
 * @param {import('../../types/Types.ts').StoredSessionSummary} item 会话摘要。
 * @returns {{
 *   readonly originBotId: string,
 *   readonly currentBotId: string,
 *   readonly handledBotIds: string[],
 * }} 多 Bot 归属三列。
 */
function resolveNodeBotAttribution(item) {
  let originBotId = '';                                                        // 来源机器人 ID
  if (typeof item.originBotId === 'string' && item.originBotId.trim().length > 0) {
    originBotId = item.originBotId.trim();
  }
  if (originBotId.length === 0 && item.botId.trim().length > 0) {
    originBotId = item.botId.trim();
  }
  let currentBotId = '';                                                       // 当前处理机器人 ID
  if (typeof item.currentBotId === 'string' && item.currentBotId.trim().length > 0) {
    currentBotId = item.currentBotId.trim();
  }
  if (currentBotId.length === 0 && item.botId.trim().length > 0) {
    currentBotId = item.botId.trim();
  }
  const handledBotIds = recordUtils.规整去重标识列表({
    rawList: item.handledBotIds,
    ensureIds: [originBotId, currentBotId, item.botId],
  });
  return { originBotId, currentBotId, handledBotIds };
}

/**
 * 从会话摘要解析所属工作区编号（兼容 workspaceId 与历史 workspace 字段）。
 * @param {import('../../types/Types.ts').StoredSessionSummary} item 会话摘要。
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
 * 调用方：由 src/plugins/session-store/MapQueryHelper.js 的 buildSessionMapGraph 调用。
 * @param {{
 *   readonly summaries: readonly import('../../types/Types.ts').StoredSessionSummary[],
 *   readonly memById: ReadonlyMap<string, import('../../types/Types.ts').SessionInstance>,
 *   readonly dbStatsById: ReadonlyMap<string, DbSessionStats>,
 *   readonly nowMs: number,
 * }} input 候选会话摘要、内存映射、数据库消息统计与当前时间戳。
 * @returns {{ readonly nodes: SessionMapNode[], readonly edges: SessionMapEdge[] }} 地图节点与边集合。
 */
export function assembleMapGraph(input) {

  //==========================================================
  //  1. 合并库内统计与内存实时运行态，组装会话节点数组
  //==========================================================
  /** 组装后的地图节点列表 @type {SessionMapNode[]} */
  const nodes = [];
  for (const item of input.summaries) {
    const dbStats = input.dbStatsById.get(item.id);
    const mem = input.memById.get(item.id);
    let memStats;
    if (mem !== undefined) {
      memStats = readMemoryStats(mem);
    }

    let messageCount = 0;                                                      // 合并后的消息总条数
    let toolCallCount = 0;                                                     // 合并后的工具调用总次数
    let rawPrompt = '';                                                        // 首条用户提问原文
    let rawReply = '';                                                         // 末条助手回复原文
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

    let elapsedMs = Math.max(0, item.updatedAt - item.createdAt);              // 节点展示耗时毫秒数
    if (item.state === 'running' && mem !== undefined && mem.runStartedAt > 0) {
      elapsedMs = Math.max(0, input.nowMs - mem.runStartedAt);
    }

    const rawFork = recordUtils.readStringField({ record: item.meta, keys: ['forkFromSessionId'] });
    /** 合法 20 位分叉父会话 ID（无分叉或指向自身时置为 null） @type {string | null} */
    let forkFromSessionId = null;
    if (recordUtils.ID20_RE.test(rawFork) && rawFork !== item.id) {
      forkFromSessionId = rawFork;
    }
    let kind = 'front';                                                        // 会话类型标识
    if (typeof item.kind === 'string' && item.kind.trim().length > 0) {
      kind = item.kind.trim();
    }
    const botAttr = resolveNodeBotAttribution(item);
    let rawEffort = item.thinkingEffort;
    if (rawEffort === undefined) {
      rawEffort = recordUtils.normalizeThinkingEffort({ value: item.meta.thinkingEffort });
    }
    const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });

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
      thinkingEffort,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      elapsedMs,
      promptPreview: recordUtils.clipSingleLine({ text: rawPrompt, maxChars: PROMPT_PREVIEW_MAX_CHARS }),
      replyPreview: recordUtils.clipSingleLine({ text: rawReply, maxChars: REPLY_PREVIEW_MAX_CHARS }),
      messageCount,
      toolCallCount,
      title: item.title,
      titleSource: item.titleSource,
      note: item.note,
      struck: item.struck === true,
      struckReason: item.struckReason,
      aiPosition: item.aiPosition,
      archived: item.archived === true,
      archivedAt: item.archivedAt,
      forkFromSessionId,
      concurrentGroup: 'wave-1',
    });
  }

  //==========================================================
  //  2. 按创建时间升序排序并划分并发执行波次（wave-N）
  //==========================================================
  nodes.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  });

  let waveIndex = 0;                                                           // 当前并发波次序号
  let prevCreatedAt = 0;                                                       // 上一节点创建时间
  let waveMaxEndAt = 0;                                                        // 当前波次最大活跃截止时间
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

  //==========================================================
  //  3. 组装 fork 显式分叉树边与根节点时序 sequence 主干边
  //==========================================================
  const nodeIds = new Set(nodes.map((n) => n.id));
  const forkPairs = new Set();
  /** 地图全部连线集合 @type {SessionMapEdge[]} */
  const edges = [];
  /** 无父节点的根会话编号列表 @type {string[]} */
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
