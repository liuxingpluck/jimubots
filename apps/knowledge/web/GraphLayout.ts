/**
 * JimuBots v0.8 独立知识库关系图谱确定性纯函数布局引擎（GraphLayout.ts）：
 * - 零外部图谱库依赖、零 DOM 依赖、零随机数，相同输入 100% 稳定复现二维坐标；
 * - 按节点度数（入度 + 出度）与实体类型（`kb` 知识文档 / `ctlist` 关联任务 / `mem` 关联记忆）执行核心居中 + 同心环初始排布 + 有限次力导引松弛 + 确定性防重叠分离；
 * - 完整覆盖空图、单节点、多类型节点与 50+ 大规模节点边界，提供 1 跳邻居高亮集合与自适应 SVG `viewBox` 计算。
 */
import type * as types from './Types.ts';

/** 图谱最小缩放倍率（0.5x）。 */
export const GRAPH_MIN_ZOOM = 0.5;

/** 图谱最大缩放倍率（2.2x）。 */
export const GRAPH_MAX_ZOOM = 2.2;

/** 非聚焦节点降透明系数（0.25）。 */
export const GRAPH_DIMMED_OPACITY = 0.25;

/** 默认图谱逻辑画布宽度。 */
export const GRAPH_DEFAULT_WIDTH = 960;

/** 默认图谱逻辑画布高度。 */
export const GRAPH_DEFAULT_HEIGHT = 600;

/** 实体类型稳定排序权重表（禁止 switch）。 */
const ENTITY_KIND_ORDER: Readonly<Record<types.KbGraphEntityKind, number>> = {
  kb: 0,       /** 知识库文档核心实体 */
  ctlist: 1,   /** 关联任务清单实体 */
  mem: 2,      /** 关联长期记忆实体 */
};

/** 实体类型中文展示名称表（禁止 switch）。 */
export const GRAPH_ENTITY_KIND_LABEL: Readonly<Record<types.KbGraphEntityKind, string>> = {
  kb: '知识文档',     /** 知识文档图例名称 */
  ctlist: '关联任务', /** 关联任务图例名称 */
  mem: '关联记忆',    /** 关联记忆图例名称 */
};

/** 单个图谱节点布局后的坐标与度数指标。 */
export interface GraphNodeLayoutItem {
  readonly id: string;                       /** 节点唯一 ID */
  readonly entityKind: types.KbGraphEntityKind; /** 归一化后的实体类型 */
  readonly inDegree: number;                 /** 入链数量 */
  readonly outDegree: number;                /** 出链数量 */
  readonly degree: number;                   /** 总连接度（入度 + 出度） */
  readonly radius: number;                   /** 渲染圆形半径 */
  readonly x: number;                        /** 确定性横坐标 */
  readonly y: number;                        /** 确定性纵坐标 */
  readonly ringIndex: number;                /** 所属同心环层级（0 为中心） */
}

/** 图谱布局边界与自适应 SVG viewBox 描述。 */
export interface GraphLayoutBounds {
  readonly minX: number;     /** 内容区最小横坐标 */
  readonly minY: number;     /** 内容区最小纵坐标 */
  readonly maxX: number;     /** 内容区最大横坐标 */
  readonly maxY: number;     /** 内容区最大纵坐标 */
  readonly width: number;    /** 含留白视口宽度 */
  readonly height: number;   /** 含留白视口高度 */
  readonly viewBox: string;  /** 自适应 SVG viewBox 字符串 */
}

/** 确定性图谱布局完整计算结果。 */
export interface GraphLayoutResult {
  readonly positions: ReadonlyMap<string, GraphNodeLayoutItem>; /** 节点 ID 到布局指标的映射 */
  readonly orderedNodeIds: readonly string[];                   /** 稳定排序后的节点 ID 列表 */
  readonly bounds: GraphLayoutBounds;                           /** 自适应边界与 viewBox */
  readonly maxDegree: number;                                   /** 当前图谱最大节点度数 */
}

/** 1 跳直接邻居高亮集合结构。 */
export interface GraphOneHopHighlight {
  readonly centerNodeId: string | null;            /** 当前聚焦中心节点 ID */
  readonly activeNodeIds: ReadonlySet<string>;     /** 聚焦中心与全部 1 跳直接邻居 ID 集合 */
  readonly activeEdgeIndices: ReadonlySet<number>; /** 关联边在 edges 数组中的索引集合 */
  readonly inNeighborIds: ReadonlySet<string>;     /** 指向中心节点的入链邻居集合 */
  readonly outNeighborIds: ReadonlySet<string>;    /** 由中心节点指向的出链邻居集合 */
}

/** 解析节点实体类型的入参对象。 */
export interface ResolveGraphEntityKindInput {
  readonly node: types.KbGraphNode;   /** 待识别实体类型的图谱节点 */
}

/** 执行确定性图谱布局的入参对象。 */
export interface ComputeGraphLayoutInput {
  readonly nodes: readonly types.KbGraphNode[];  /** 图谱节点数组 */
  readonly edges: readonly types.KbGraphEdge[];  /** 图谱有向边数组 */
  readonly width?: number;                       /** 可选容器逻辑宽度 */
  readonly height?: number;                      /** 可选容器逻辑高度 */
}

/** 计算 1 跳邻居高亮集合的入参对象。 */
export interface ComputeOneHopHighlightInput {
  readonly focusNodeId: string | null;           /** 当前聚焦节点 ID（空表示无聚焦） */
  readonly nodes: readonly types.KbGraphNode[];  /** 图谱节点数组 */
  readonly edges: readonly types.KbGraphEdge[];  /** 图谱连线数组 */
}

/** 计算节点渲染透明度的入参对象。 */
export interface GetGraphNodeOpacityInput {
  readonly nodeId: string;                              /** 目标节点 ID */
  readonly highlight: GraphOneHopHighlight;             /** 当前 1 跳聚焦高亮结果 */
  readonly matchedSearchIds: ReadonlySet<string> | null;/** 可选关键词匹配节点集合 */
}

/** 缩放倍率钳制入参对象。 */
export interface ClampGraphZoomInput {
  readonly zoom: number;   /** 原始缩放倍率 */
}

/** 关键词过滤图谱节点的入参对象。 */
export interface MatchGraphKeywordNodesInput {
  readonly nodes: readonly types.KbGraphNode[];  /** 图谱节点数组 */
  readonly query: string;                        /** 关键词查询文本 */
}

/** 将文档关联外部实体（ctlist/mem）并入图谱的入参对象。 */
export interface MergeExternalLinksInput {
  readonly nodes: readonly types.KbGraphNode[];             /** 后端图谱原始节点列表 */
  readonly edges: readonly types.KbGraphEdge[];             /** 后端图谱原始边列表 */
  readonly activeDocId: string | null;                      /** 当前选中文档 ID */
  readonly outgoingLinks?: readonly types.KbResolvedLinkItem[]; /** 当前文档已解析出链 */
  readonly backlinkItems?: readonly types.KbResolvedLinkItem[]; /** 当前文档反向链接 */
}

/** 计算自适应缩放与平移后 SVG viewBox 的入参对象。 */
export interface ComputeInteractiveViewBoxInput {
  readonly bounds: GraphLayoutBounds;   /** 布局边界 */
  readonly zoom: number;                /** 缩放倍率（0.5 ~ 2.2） */
  readonly panX: number;                /** 逻辑坐标水平平移偏移 */
  readonly panY: number;                /** 逻辑坐标垂直平移偏移 */
}

/**
 * 将数值钳制到闭区间 `[minVal, maxVal]` 内，并防范 NaN / Infinity。
 * @param val 待钳制数值。
 * @param minVal 区间下界。
 * @param maxVal 区间上界。
 * @returns 保证有限且位于区间内的数值。
 */
function clampFinite(val: number, minVal: number, maxVal: number): number {
  if (!Number.isFinite(val)) return minVal;

  if (val < minVal) return minVal;

  if (val > maxVal) return maxVal;

  return val;
}

/**
 * 将浮点坐标规整为 1 位小数，消除跨平台浮点尾数抖动并防 `-0`。
 * @param rawVal 原始数值。
 * @returns 规整后的有限坐标值。
 */
function roundCoord(rawVal: number): number {
  if (!Number.isFinite(rawVal)) return 0;

  const rounded = Math.round(rawVal * 10) / 10;
  if (Object.is(rounded, -0)) return 0;

  return rounded;
}

/**
 * 将图谱缩放倍率钳制至 `[0.5, 2.2]` 区间。
 * @param input 含原始缩放倍率的参数对象。
 * @returns 合法缩放倍率。
 */
export function clampGraphZoom(input: ClampGraphZoomInput): number {
  return clampFinite(Math.round(input.zoom * 1000) / 1000, GRAPH_MIN_ZOOM, GRAPH_MAX_ZOOM);
}

/**
 * 解析图谱节点的实体类型（`kb` 知识文档 / `ctlist` 关联任务 / `mem` 关联记忆）。
 * @param input 含图谱节点的参数对象。
 * @returns 规范化的三栏实体类型枚举值。
 */
export function resolveGraphEntityKind(input: ResolveGraphEntityKindInput): types.KbGraphEntityKind {
  const { node } = input;
  if (node.entityKind === 'kb' || node.entityKind === 'ctlist' || node.entityKind === 'mem') {
    return node.entityKind;
  }

  const lowerUrn = (node.urn ?? '').trim().toLowerCase();
  if (lowerUrn.startsWith('jimu://ctlist/')) return 'ctlist';

  if (lowerUrn.startsWith('jimu://mem/')) return 'mem';

  if (lowerUrn.startsWith('jimu://kb/')) return 'kb';

  const lowerId = node.id.trim().toLowerCase();
  if (lowerId.startsWith('jimu://ctlist/') || lowerId.startsWith('ctlist:') || lowerId.startsWith('chk_')) {
    return 'ctlist';
  }
  if (lowerId.startsWith('jimu://mem/') || lowerId.startsWith('mem:') || lowerId.startsWith('mem_')) {
    return 'mem';
  }

  return 'kb';
}

/**
 * 将当前文档关联的外部实体（`ctlist` 任务与 `mem` 记忆）无重复地并入图谱视图节点与边中。
 * @param input 含原始图谱与当前文档双向链接的参数对象。
 * @returns 合并后的节点与边列表（不修改原数组）。
 */
export function mergeExternalEntityLinksIntoGraph(input: MergeExternalLinksInput): {
  readonly nodes: readonly types.KbGraphNode[];   /** 合并后的图谱节点 */
  readonly edges: readonly types.KbGraphEdge[];   /** 合并后的图谱连线 */
} {
  if (input.activeDocId === null) {
    return { nodes: input.nodes, edges: input.edges };
  }

  const hasActiveNode = input.nodes.some((n) => n.id === input.activeDocId);
  if (!hasActiveNode) {
    return { nodes: input.nodes, edges: input.edges };
  }

  const nextNodes: types.KbGraphNode[] = [...input.nodes];
  const nextEdges: types.KbGraphEdge[] = [...input.edges];
  const existingNodeIds = new Set(nextNodes.map((n) => n.id));
  const existingEdgeKeys = new Set(
    nextEdges.map((e) => `${e.source}|${e.target}|${e.kind ?? ''}`),
  );

  const appendExternalLink = (item: types.KbResolvedLinkItem, direction: 'out' | 'in'): void => {
    if (item.entityKind === 'kb') return;

    const extNodeId = item.urn.trim();
    if (extNodeId.length === 0) return;

    if (!existingNodeIds.has(extNodeId)) {
      existingNodeIds.add(extNodeId);
      nextNodes.push({
        id: extNodeId,
        urn: extNodeId,
        entityKind: item.entityKind,
        entityId: item.entityId,
        title: item.title.trim() || item.entityId,
        tags: [],
        excerpt: item.snippet,
      });
    }

    let sourceId = input.activeDocId ?? '';
    let targetId = extNodeId;
    if (direction === 'in') {
      sourceId = extNodeId;
      targetId = input.activeDocId ?? '';
    }
    if (sourceId.length === 0 || targetId.length === 0 || sourceId === targetId) return;

    const edgeKind = item.linkType || 'explicit';
    const edgeKey = `${sourceId}|${targetId}|${edgeKind}`;
    if (existingEdgeKeys.has(edgeKey)) return;

    existingEdgeKeys.add(edgeKey);
    nextEdges.push({
      id: `ext-${edgeKey}`,
      source: sourceId,
      target: targetId,
      kind: edgeKind,
      label: item.snippet || item.linkType,
    });
  };

  for (const outItem of input.outgoingLinks ?? []) {
    appendExternalLink(outItem, 'out');
  }
  for (const inItem of input.backlinkItems ?? []) {
    appendExternalLink(inItem, 'in');
  }

  return { nodes: nextNodes, edges: nextEdges };
}

/**
 * 分配每个排序后节点所在的同心环层级（中心环容量 1，外环容量按 6 的倍数递增）。
 * @param sortedCount 节点总数。
 * @param hasHub 是否存在高连接度核心节点置于中心。
 * @returns 每个索引对应的环层级、环内序号与该环总容量。
 */
function assignConcentricSlots(
  sortedCount: number,
  hasHub: boolean,
): readonly {
  readonly ringIndex: number;   /** 同心环编号 */
  readonly slotIndex: number;   /** 环内槽位编号 */
  readonly ringSize: number;    /** 该环实际节点数 */
}[] {
  const slots: { ringIndex: number; slotIndex: number; ringSize: number }[] = [];
  if (sortedCount === 0) return slots;

  let cursor = 0;
  let ringIndex = 0;
  if (hasHub) {
    slots.push({ ringIndex: 0, slotIndex: 0, ringSize: 1 });
    cursor = 1;
    ringIndex = 1;
  }
  if (!hasHub) {
    ringIndex = 1;
  }

  while (cursor < sortedCount) {
    const capacity = Math.max(6, ringIndex * 6);
    const takeCount = Math.min(capacity, sortedCount - cursor);
    for (let slotIdx = 0; slotIdx < takeCount; slotIdx += 1) {
      slots.push({ ringIndex, slotIndex: slotIdx, ringSize: takeCount });
    }
    cursor += takeCount;
    ringIndex += 1;
  }

  return slots;
}

/**
 * 计算确定性、无重叠的二维图谱坐标与自适应 SVG `viewBox`：
 * 1. 按度数与实体类型确定性排序，高连接度节点居中、其余分层分布于同心圆；
 * 2. 运行有限步长弹簧-斥力松弛，保持关联成簇且孤立节点收敛；
 * 3. 执行确定性防重叠分离，确保任意两节点中心距不小于半径和与最小间距；
 * 4. 严格守卫空图、单节点与 50+ 节点场景，全部输出坐标有限无 NaN。
 * @param input 含节点数组、边数组与可选容器尺寸的参数对象。
 * @returns 完整布局结果（含每个节点的坐标、入出度、半径与自适应 viewBox）。
 */
export function computeDeterministicGraphLayout(input: ComputeGraphLayoutInput): GraphLayoutResult {
  const baseWidth = clampFinite(input.width ?? GRAPH_DEFAULT_WIDTH, 320, 4000);
  const baseHeight = clampFinite(input.height ?? GRAPH_DEFAULT_HEIGHT, 240, 3000);
  const positions = new Map<string, GraphNodeLayoutItem>();

  if (input.nodes.length === 0) {
    return {
      positions,
      orderedNodeIds: [],
      bounds: {
        minX: -baseWidth / 2,
        minY: -baseHeight / 2,
        maxX: baseWidth / 2,
        maxY: baseHeight / 2,
        width: baseWidth,
        height: baseHeight,
        viewBox: `${String(-baseWidth / 2)} ${String(-baseHeight / 2)} ${String(baseWidth)} ${String(baseHeight)}`,
      },
      maxDegree: 0,
    };
  }

  //M 1. 去重节点并统计每个节点的入度、出度与实体类型。
  const uniqueNodes: types.KbGraphNode[] = [];
  const nodeKindMap = new Map<string, types.KbGraphEntityKind>();
  const inDegreeMap = new Map<string, number>();
  const outDegreeMap = new Map<string, number>();

  for (const nodeItem of input.nodes) {
    if (nodeKindMap.has(nodeItem.id)) {
      continue;
    }

    uniqueNodes.push(nodeItem);
    nodeKindMap.set(nodeItem.id, resolveGraphEntityKind({ node: nodeItem }));
    inDegreeMap.set(nodeItem.id, 0);
    outDegreeMap.set(nodeItem.id, 0);
  }

  const validEdges: types.KbGraphEdge[] = [];
  for (const edgeItem of input.edges) {
    if (edgeItem.source === edgeItem.target) {
      continue;
    }

    if (!nodeKindMap.has(edgeItem.source) || !nodeKindMap.has(edgeItem.target)) {
      continue;
    }

    validEdges.push(edgeItem);
    outDegreeMap.set(edgeItem.source, (outDegreeMap.get(edgeItem.source) ?? 0) + 1);
    inDegreeMap.set(edgeItem.target, (inDegreeMap.get(edgeItem.target) ?? 0) + 1);
  }

  let maxDegree = 0;
  const degreeMap = new Map<string, number>();
  const radiusMap = new Map<string, number>();
  for (const nodeItem of uniqueNodes) {
    const deg = (inDegreeMap.get(nodeItem.id) ?? 0) + (outDegreeMap.get(nodeItem.id) ?? 0);
    degreeMap.set(nodeItem.id, deg);
    if (deg > maxDegree) {
      maxDegree = deg;
    }
    const entityKind = nodeKindMap.get(nodeItem.id) ?? 'kb';
    let baseRadius = 15;
    if (entityKind !== 'kb') {
      baseRadius = 13;
    }
    radiusMap.set(nodeItem.id, clampFinite(baseRadius + Math.sqrt(deg) * 4.2, 13, 30));
  }

  //M 2. 确定性排序：核心高连接度节点优先，其次实体类型（kb -> ctlist -> mem），最后按 ID 字典序。
  const sortedNodes = [...uniqueNodes].sort((a, b) => {
    const degDiff = (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0);
    if (degDiff !== 0) return degDiff;

    const kindA = ENTITY_KIND_ORDER[nodeKindMap.get(a.id) ?? 'kb'];
    const kindB = ENTITY_KIND_ORDER[nodeKindMap.get(b.id) ?? 'kb'];
    if (kindA !== kindB) return kindA - kindB;

    return a.id.localeCompare(b.id);
  });

  const orderedNodeIds = sortedNodes.map((n) => n.id);

  //M 3. 单节点直接居中返回，避免无意义迭代。
  if (sortedNodes.length === 1) {
    const onlyNode = sortedNodes[0];
    if (onlyNode !== undefined) {
      const onlyKind = nodeKindMap.get(onlyNode.id) ?? 'kb';
      const onlyRadius = radiusMap.get(onlyNode.id) ?? 18;
      positions.set(onlyNode.id, {
        id: onlyNode.id,
        entityKind: onlyKind,
        inDegree: 0,
        outDegree: 0,
        degree: 0,
        radius: roundCoord(onlyRadius),
        x: 0,
        y: 0,
        ringIndex: 0,
      });
    }
    const spanW = Math.max(360, Math.min(baseWidth, 560));
    const spanH = Math.max(260, Math.min(baseHeight, 380));
    const halfW = roundCoord(spanW / 2);
    const halfH = roundCoord(spanH / 2);
    return {
      positions,
      orderedNodeIds,
      bounds: {
        minX: -halfW,
        minY: -halfH,
        maxX: halfW,
        maxY: halfH,
        width: roundCoord(spanW),
        height: roundCoord(spanH),
        viewBox: `${String(-halfW)} ${String(-halfH)} ${String(roundCoord(spanW))} ${String(roundCoord(spanH))}`,
      },
      maxDegree: 0,
    };
  }

  //M 4. 同心环确定性初排：核心高连接度节点放中心环，其余按同心圆均匀排布并按实体类型微调扇区。
  const hasHub = maxDegree > 0;
  const slots = assignConcentricSlots(sortedNodes.length, hasHub);
  const ringStep = clampFinite(118 + Math.min(sortedNodes.length, 80) * 0.9, 118, 190);
  const posX = new Map<string, number>();
  const posY = new Map<string, number>();
  const targetRadiusMap = new Map<string, number>();
  const ringIndexMap = new Map<string, number>();

  for (let idx = 0; idx < sortedNodes.length; idx += 1) {
    const nodeItem = sortedNodes[idx];
    const slot = slots[idx];
    if (nodeItem === undefined || slot === undefined) {
      continue;
    }

    ringIndexMap.set(nodeItem.id, slot.ringIndex);
    const ringRadius = slot.ringIndex * ringStep;
    targetRadiusMap.set(nodeItem.id, ringRadius);

    if (slot.ringIndex === 0) {
      posX.set(nodeItem.id, 0);
      posY.set(nodeItem.id, 0);
      continue;
    }

    const entityKind = nodeKindMap.get(nodeItem.id) ?? 'kb';
    const sectorBias = ENTITY_KIND_ORDER[entityKind] * 0.22;
    const phaseOffset = (slot.ringIndex % 2) * (Math.PI / Math.max(6, slot.ringSize));
    const baseAngle = (slot.slotIndex / Math.max(1, slot.ringSize)) * Math.PI * 2 - Math.PI / 2;
    const angle = baseAngle + phaseOffset + sectorBias;
    posX.set(nodeItem.id, Math.cos(angle) * ringRadius);
    posY.set(nodeItem.id, Math.sin(angle) * ringRadius);
  }

  //M 5. 有限次确定性力导引松弛（大规模节点自动收敛迭代次数，保障帧率与 O(N^2) 有界耗时）。
  let iterations = 64;
  if (sortedNodes.length > 40) {
    iterations = 42;
  }
  if (sortedNodes.length > 90) {
    iterations = 24;
  }

  const velX = new Map<string, number>();
  const velY = new Map<string, number>();
  for (const nodeItem of sortedNodes) {
    velX.set(nodeItem.id, 0);
    velY.set(nodeItem.id, 0);
  }

  const repulsionK = 16500;
  const idealEdgeLen = 148;
  const springK = 0.036;
  const radialK = 0.022;
  const damping = 0.76;

  for (let iter = 0; iter < iterations; iter += 1) {
    const forceX = new Map<string, number>();
    const forceY = new Map<string, number>();
    for (const nodeItem of sortedNodes) {
      forceX.set(nodeItem.id, 0);
      forceY.set(nodeItem.id, 0);
    }

    //M 两两排斥力避免节点聚集重叠。
    for (let i = 0; i < sortedNodes.length; i += 1) {
      const nodeA = sortedNodes[i];
      if (nodeA === undefined) {
        continue;
      }

      const ax = posX.get(nodeA.id) ?? 0;
      const ay = posY.get(nodeA.id) ?? 0;
      const rA = radiusMap.get(nodeA.id) ?? 15;

      for (let j = i + 1; j < sortedNodes.length; j += 1) {
        const nodeB = sortedNodes[j];
        if (nodeB === undefined) {
          continue;
        }

        const bx = posX.get(nodeB.id) ?? 0;
        const by = posY.get(nodeB.id) ?? 0;
        const rB = radiusMap.get(nodeB.id) ?? 15;

        let dx = ax - bx;
        let dy = ay - by;
        const distSq = dx * dx + dy * dy + 25;
        const dist = Math.sqrt(distSq);
        if (dist < 0.01) {
          dx = 1;
          dy = 0;
        }
        const minGap = rA + rB + 38;
        let push = repulsionK / distSq;
        if (dist < minGap) {
          push += (minGap - dist) * 0.45;
        }
        const fx = (dx / dist) * push;
        const fy = (dy / dist) * push;
        forceX.set(nodeA.id, (forceX.get(nodeA.id) ?? 0) + fx);
        forceY.set(nodeA.id, (forceY.get(nodeA.id) ?? 0) + fy);
        forceX.set(nodeB.id, (forceX.get(nodeB.id) ?? 0) - fx);
        forceY.set(nodeB.id, (forceY.get(nodeB.id) ?? 0) - fy);
      }
    }

    //M 连线弹簧引力使关联节点自然靠近。
    for (const edgeItem of validEdges) {
      const sx = posX.get(edgeItem.source) ?? 0;
      const sy = posY.get(edgeItem.source) ?? 0;
      const tx = posX.get(edgeItem.target) ?? 0;
      const ty = posY.get(edgeItem.target) ?? 0;
      const dx = tx - sx;
      const dy = ty - sy;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const pull = (dist - idealEdgeLen) * springK;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      forceX.set(edgeItem.source, (forceX.get(edgeItem.source) ?? 0) + fx);
      forceY.set(edgeItem.source, (forceY.get(edgeItem.source) ?? 0) + fy);
      forceX.set(edgeItem.target, (forceX.get(edgeItem.target) ?? 0) - fx);
      forceY.set(edgeItem.target, (forceY.get(edgeItem.target) ?? 0) - fy);
    }

    //M 径向锚定拉力：核心枢纽锚定中心，外环节点维持同心环收敛。
    for (const nodeItem of sortedNodes) {
      const x = posX.get(nodeItem.id) ?? 0;
      const y = posY.get(nodeItem.id) ?? 0;
      const targetR = targetRadiusMap.get(nodeItem.id) ?? 0;
      const curR = Math.hypot(x, y);
      let radialFx = 0;
      let radialFy = 0;
      if (targetR === 0) {
        radialFx = -x * 0.08;
        radialFy = -y * 0.08;
      }
      if (targetR > 0 && curR > 0.01) {
        const diffR = targetR - curR;
        radialFx = (x / curR) * diffR * radialK;
        radialFy = (y / curR) * diffR * radialK;
      }

      const fx = (forceX.get(nodeItem.id) ?? 0) + radialFx;
      const fy = (forceY.get(nodeItem.id) ?? 0) + radialFy;
      const nextVx = clampFinite(((velX.get(nodeItem.id) ?? 0) + fx) * damping, -28, 28);
      const nextVy = clampFinite(((velY.get(nodeItem.id) ?? 0) + fy) * damping, -28, 28);
      velX.set(nodeItem.id, nextVx);
      velY.set(nodeItem.id, nextVy);
      posX.set(nodeItem.id, x + nextVx);
      posY.set(nodeItem.id, y + nextVy);
    }
  }

  //M 6. 确定性硬防重叠扫掠（至多 6 轮，确保无任何两个节点圆发生碰撞重叠）。
  for (let sweep = 0; sweep < 6; sweep += 1) {
    let anyOverlap = false;
    for (let i = 0; i < sortedNodes.length; i += 1) {
      const nodeA = sortedNodes[i];
      if (nodeA === undefined) {
        continue;
      }

      const rA = radiusMap.get(nodeA.id) ?? 15;
      for (let j = i + 1; j < sortedNodes.length; j += 1) {
        const nodeB = sortedNodes[j];
        if (nodeB === undefined) {
          continue;
        }

        const rB = radiusMap.get(nodeB.id) ?? 15;
        const ax = posX.get(nodeA.id) ?? 0;
        const ay = posY.get(nodeA.id) ?? 0;
        const bx = posX.get(nodeB.id) ?? 0;
        const by = posY.get(nodeB.id) ?? 0;
        const dx = ax - bx;
        const dy = ay - by;
        const dist = Math.hypot(dx, dy);
        const minSeparation = rA + rB + 22;
        if (dist >= minSeparation) {
          continue;
        }

        anyOverlap = true;
        let ux = 1;
        let uy = 0;
        if (dist > 0.001) {
          ux = dx / dist;
          uy = dy / dist;
        }
        if (dist <= 0.001) {
          const fallbackAngle = ((i + j + 1) * 2.399963) % (Math.PI * 2);
          ux = Math.cos(fallbackAngle);
          uy = Math.sin(fallbackAngle);
        }
        const shift = (minSeparation - dist) * 0.52;
        posX.set(nodeA.id, ax + ux * shift);
        posY.set(nodeA.id, ay + uy * shift);
        posX.set(nodeB.id, bx - ux * shift);
        posY.set(nodeB.id, by - uy * shift);
      }
    }
    if (!anyOverlap) {
      break;
    }
  }

  //M 7. 组装规整后的有限坐标并计算自适应包围盒与 viewBox。
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const nodeItem of sortedNodes) {
    const finalX = roundCoord(posX.get(nodeItem.id) ?? 0);
    const finalY = roundCoord(posY.get(nodeItem.id) ?? 0);
    const finalRadius = roundCoord(radiusMap.get(nodeItem.id) ?? 15);
    const inDeg = inDegreeMap.get(nodeItem.id) ?? 0;
    const outDeg = outDegreeMap.get(nodeItem.id) ?? 0;

    positions.set(nodeItem.id, {
      id: nodeItem.id,
      entityKind: nodeKindMap.get(nodeItem.id) ?? 'kb',
      inDegree: inDeg,
      outDegree: outDeg,
      degree: inDeg + outDeg,
      radius: finalRadius,
      x: finalX,
      y: finalY,
      ringIndex: ringIndexMap.get(nodeItem.id) ?? 0,
    });

    if (finalX - finalRadius < minX) {
      minX = finalX - finalRadius;
    }
    if (finalY - finalRadius < minY) {
      minY = finalY - finalRadius;
    }
    if (finalX + finalRadius > maxX) {
      maxX = finalX + finalRadius;
    }
    if (finalY + finalRadius > maxY) {
      maxY = finalY + finalRadius;
    }
  }

  const paddingX = 96;
  const paddingY = 84;
  const contentW = Math.max(240, maxX - minX + paddingX * 2);
  const contentH = Math.max(200, maxY - minY + paddingY * 2);
  const aspectRatio = baseWidth / baseHeight;

  let boxW = contentW;
  let boxH = contentH;
  if (boxW / boxH < aspectRatio) {
    boxW = boxH * aspectRatio;
  }
  if (boxW / boxH > aspectRatio) {
    boxH = boxW / aspectRatio;
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const vbMinX = roundCoord(centerX - boxW / 2);
  const vbMinY = roundCoord(centerY - boxH / 2);
  const vbW = roundCoord(boxW);
  const vbH = roundCoord(boxH);

  return {
    positions,
    orderedNodeIds,
    bounds: {
      minX: vbMinX,
      minY: vbMinY,
      maxX: roundCoord(vbMinX + vbW),
      maxY: roundCoord(vbMinY + vbH),
      width: vbW,
      height: vbH,
      viewBox: `${String(vbMinX)} ${String(vbMinY)} ${String(vbW)} ${String(vbH)}`,
    },
    maxDegree,
  };
}

/**
 * 基于布局边界与当前缩放/平移状态计算交互式 SVG `viewBox` 字符串。
 * @param input 含基础边界、缩放倍率与平移偏移的参数对象。
 * @returns 可直接绑定到 `<svg viewBox={...}>` 的合法字符串。
 */
export function computeInteractiveViewBox(input: ComputeInteractiveViewBoxInput): string {
  const safeZoom = clampGraphZoom({ zoom: input.zoom });
  const baseCenterX = input.bounds.minX + input.bounds.width / 2;
  const baseCenterY = input.bounds.minY + input.bounds.height / 2;
  const viewW = roundCoord(input.bounds.width / safeZoom);
  const viewH = roundCoord(input.bounds.height / safeZoom);
  const safePanX = clampFinite(input.panX, -50000, 50000);
  const safePanY = clampFinite(input.panY, -50000, 50000);
  const originX = roundCoord(baseCenterX - viewW / 2 - safePanX);
  const originY = roundCoord(baseCenterY - viewH / 2 - safePanY);
  return `${String(originX)} ${String(originY)} ${String(viewW)} ${String(viewH)}`;
}

/**
 * 计算聚焦节点的 1 跳直接邻居节点集合与关联边索引集合，用于因果与知识关系聚焦高亮。
 * @param input 含聚焦节点 ID、全量节点与全量边的参数对象。
 * @returns 1 跳高亮节点/边/出入邻居集合。
 */
export function computeOneHopHighlight(input: ComputeOneHopHighlightInput): GraphOneHopHighlight {
  const emptyNodeSet = new Set<string>();
  const emptyEdgeSet = new Set<number>();
  const emptyInSet = new Set<string>();
  const emptyOutSet = new Set<string>();

  if (input.focusNodeId === null || input.focusNodeId.trim().length === 0) {
    return {
      centerNodeId: null,
      activeNodeIds: emptyNodeSet,
      activeEdgeIndices: emptyEdgeSet,
      inNeighborIds: emptyInSet,
      outNeighborIds: emptyOutSet,
    };
  }

  const nodeExists = input.nodes.some((n) => n.id === input.focusNodeId);
  if (!nodeExists) {
    return {
      centerNodeId: null,
      activeNodeIds: emptyNodeSet,
      activeEdgeIndices: emptyEdgeSet,
      inNeighborIds: emptyInSet,
      outNeighborIds: emptyOutSet,
    };
  }

  const centerId = input.focusNodeId;
  const activeNodeIds = new Set<string>([centerId]);
  const activeEdgeIndices = new Set<number>();
  const inNeighborIds = new Set<string>();
  const outNeighborIds = new Set<string>();

  for (let idx = 0; idx < input.edges.length; idx += 1) {
    const edgeItem = input.edges[idx];
    if (edgeItem === undefined) {
      continue;
    }

    if (edgeItem.source === centerId) {
      activeEdgeIndices.add(idx);
      activeNodeIds.add(edgeItem.target);
      outNeighborIds.add(edgeItem.target);
    }
    if (edgeItem.target === centerId) {
      activeEdgeIndices.add(idx);
      activeNodeIds.add(edgeItem.source);
      inNeighborIds.add(edgeItem.source);
    }
  }

  return {
    centerNodeId: centerId,
    activeNodeIds,
    activeEdgeIndices,
    inNeighborIds,
    outNeighborIds,
  };
}

/**
 * 计算单个图谱节点在 1 跳聚焦或关键词过滤状态下的渲染透明度（非关联节点降至 0.25）。
 * @param input 含节点 ID、1 跳高亮结果与关键词命中集的参数对象。
 * @returns 透明度数值（1 或 0.25）。
 */
export function getGraphNodeOpacity(input: GetGraphNodeOpacityInput): number {
  if (input.highlight.centerNodeId !== null) {
    if (input.highlight.activeNodeIds.has(input.nodeId)) return 1;

    return GRAPH_DIMMED_OPACITY;
  }

  if (input.matchedSearchIds !== null) {
    if (input.matchedSearchIds.has(input.nodeId)) return 1;

    return GRAPH_DIMMED_OPACITY;
  }

  return 1;
}

/**
 * 按空格分隔的多关键词（严格 AND）匹配图谱节点，供搜索定位高亮。
 * @param input 含节点列表与查询词的参数对象。
 * @returns 命中节点 ID 集合，空查询返回 null。
 */
export function matchGraphKeywordNodes(
  input: MatchGraphKeywordNodesInput,
): ReadonlySet<string> | null {
  const cleanQ = input.query.trim().toLowerCase();
  if (cleanQ.length === 0) return null;

  const words = cleanQ.split(/\s+/u).filter((word) => word.length > 0);
  if (words.length === 0) return null;

  const matched = new Set<string>();
  for (const nodeItem of input.nodes) {
    const entityKind = resolveGraphEntityKind({ node: nodeItem });
    const searchable = [
      nodeItem.title,
      nodeItem.id,
      nodeItem.urn ?? '',
      GRAPH_ENTITY_KIND_LABEL[entityKind],
      nodeItem.excerpt ?? '',
      nodeItem.summary ?? '',
      (nodeItem.tags ?? []).join(' '),
    ]
      .join(' ')
      .toLowerCase();

    if (words.every((w) => searchable.includes(w))) {
      matched.add(nodeItem.id);
    }
  }

  return matched;
}
