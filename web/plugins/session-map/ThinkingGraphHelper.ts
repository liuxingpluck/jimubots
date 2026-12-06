/**
 * 积木 AI 思考图（Thinking Graph）与并发会话图谱合并辅助工具（归位 web/plugins/session-map/）：
 * 1. 将思考图节点（中心主题 / 子主题 / 强行约束 / 执行分支）转化为统一画布节点并统计合规登记汇总；
 * 2. 建立「中心主题 -> 子分支/强行约束 -> 多对多关联会话」有向分叉连线，点击任意节点即整链亮起；
 * 3. 调用方：web/plugins/session-map/SessionMapPane.tsx。
 */
import type * as mapTypes from '../../types/MapTypes.ts';

/**
 * 将后端思考图节点、检查登记记录与实时并发会话合并为统一可虚拟渲染的图谱节点与连线。
 * @param input 实时并发会话节点/边与思考图快照。
 * @returns 合并后的全量节点列表与连线列表。
 */
export function mergeThinkingGraphIntoMap(input: {
  /** 合并了实时运行态的会话节点列表。 */
  readonly sessionNodes: readonly mapTypes.SessionMapNode[];
  /** 原始会话血缘与时序连线列表。 */
  readonly sessionEdges: readonly mapTypes.SessionMapEdge[];
  /** 后端思考图快照（未加载时为 undefined）。 */
  readonly graph: mapTypes.ThinkingGraphSnapshot | undefined;
}): {
  /** 合并后的全量节点（思考节点在前、会话节点按原序）。 */
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 合并后的全量连线（含主题->分支及主题<->会话多对多链）。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
} {
  if (input.graph === undefined || input.graph.nodes.length === 0) {
    return { nodes: input.sessionNodes, edges: input.sessionEdges };
  }

  //==========================================================
  //  1. 统计各思考约束节点的遵守/豁免/待查次数并收集合法会话索引
  //==========================================================
  const statsByNode = new Map<
    string,
    { followed: number; waived: number; pending: number }
  >();
  for (const chk of input.graph.checks) {
    let bucket = statsByNode.get(chk.nodeId);
    if (bucket === undefined) {
      bucket = { followed: 0, waived: 0, pending: 0 };
      statsByNode.set(chk.nodeId, bucket);
    }
    if (chk.status === 'followed') {
      bucket.followed += 1;
    }
    if (chk.status === 'waived') {
      bucket.waived += 1;
    }
    if (chk.status === 'pending') {
      bucket.pending += 1;
    }
  }

  const sessionIdSet = new Set(input.sessionNodes.map((n) => n.id));
  const thinkingNodeIds = new Set(input.graph.nodes.map((n) => n.id));

  //==========================================================
  //  2. 将思考节点转为可虚拟排版卡片并生成主题/约束/会话连线
  //==========================================================
  const convertedNodes: mapTypes.SessionMapNode[] = [];
  const extraEdges: mapTypes.SessionMapEdge[] = [];

  for (const tNode of input.graph.nodes) {
    let parentLink: string | null = null;
    if (tNode.parentId.length > 0 && thinkingNodeIds.has(tNode.parentId)) {
      parentLink = tNode.parentId;
      extraEdges.push({
        id: `tgedge::${tNode.parentId}::${tNode.id}`,
        source: tNode.parentId,
        target: tNode.id,
        kind: 'fork',
      });
    }

    const stats = statsByNode.get(tNode.id);
    let checkSummary = tNode.summary;
    if (tNode.nodeType === 'constraint' && stats !== undefined) {
      checkSummary = [
        tNode.summary,
        `检查登记：已遵循 ${String(stats.followed)} 次 / 说明豁免 ${String(stats.waived)} 次`,
      ]
        .filter((s) => s.length > 0)
        .join('\n');
    }

    let validLinkedCount = 0;
    for (const sid of tNode.sessionIds) {
      if (!sessionIdSet.has(sid)) {
        continue;
      }
      validLinkedCount += 1;
      extraEdges.push({
        id: `tglink::${sid}::${tNode.id}`,
        source: sid,
        target: tNode.id,
        kind: 'fork',
      });
    }

    convertedNodes.push({
      id: tNode.id,
      botId: tNode.botId,
      botName: tNode.botId,
      originBotId: tNode.botId,
      currentBotId: tNode.botId,
      handledBotIds: [tNode.botId],
      kind: 'thinking',
      state: 'done',
      steps: validLinkedCount,
      model: tNode.nodeType,
      createdAt: tNode.createdAt,
      updatedAt: tNode.updatedAt,
      elapsedMs: 0,
      promptPreview: tNode.title,
      replyPreview: checkSummary,
      messageCount: validLinkedCount,
      toolCallCount: 0,
      forkFromSessionId: parentLink,
      title: tNode.title,
      titleSource: 'manual',
      note: undefined,
      struck: false,
      concurrentGroup: `tg-${tNode.id}`,
      graphRole: tNode.nodeType,
      mandatory: tNode.mandatory,
      linkedSessionIds: tNode.sessionIds,
      checkStats: stats,
    });
  }

  return {
    nodes: [...convertedNodes, ...input.sessionNodes],
    edges: [...extraEdges, ...input.sessionEdges],
  };
}
