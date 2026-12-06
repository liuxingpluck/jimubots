/**
 * 积木 AI 聊天内嵌流程图分层有向排版纯函数模块（ChatCanvasFlowLayout，归属 web/shared/）：
 * 1. 基于 DFS 祖先栈检测温和标记回边防死循环，再对前向子图执行 Kahn 最长路拓扑分层与重心法排序减交叉；
 * 2. 区分 start / decision / step / end 节点盒尺寸度量，同层节点水平居中、垂直中线对齐；
 * 3. 委托 ChatCanvasFlowEdgeRouter 生成正常下行、跨层避让、同层侧连与回边绕行曲线；
 * 4. 调用方：web/shared/ChatCanvasLayout.ts。
 */
import type * as canvasTypes from '../types/CanvasTypes.ts';
import * as edgeRouter from './ChatCanvasFlowEdgeRouter.ts';
import * as parser from './ChatCanvasParser.ts';

/** 流程图画布四周统一留白边距（世界坐标像素）。 */
const FLOW_WORLD_PADDING = 36;

/** 流程图同一层级相邻节点之间的水平间距。 */
const FLOW_COL_GAP = 48;

/** 流程图相邻层级之间的垂直间距（为有向箭头与边标签留足呼吸空间）。 */
const FLOW_ROW_GAP = 66;

/**
 * 安全读取 Map 中的数值条目，缺失时回退给定默认值。
 * @param input 目标映射表、键名与缺省值。
 * @returns 映射中的数值或默认值。
 */
function getMapNumber(input: {
  /** 键值数值映射表。 */
  readonly map: ReadonlyMap<string, number>;
  /** 待读取的键名。 */
  readonly key: string;
  /** 缺失时的默认数值。 */
  readonly fallback: number;
}): number {
  const val = input.map.get(input.key);
  if (val !== undefined) return val;

  return input.fallback;
}

/**
 * 按流程图节点类别返回对应字号、折行宽度与内边距配置。
 * @param kind 流程图节点类别（start / decision / step / end）。
 * @returns 节点尺寸度量配置。
 */
function getFlowMeasureConfig(kind: canvasTypes.FlowNodeKind): canvasTypes.NodeTextMeasureConfig {
  if (kind === 'decision') {
    return {
      fontSize: 13,
      lineHeight: 19,
      maxUnitsPerLine: 11.5,
      maxLines: 3,
      padX: 28,
      padY: 12,
      minWidth: 140,
      maxWidth: 256,
    };
  }
  if (kind === 'start' || kind === 'end') {
    return {
      fontSize: 13,
      lineHeight: 19,
      maxUnitsPerLine: 12.5,
      maxLines: 2,
      padX: 24,
      padY: 10,
      minWidth: 112,
      maxWidth: 224,
    };
  }
  return {
    fontSize: 13,
    lineHeight: 19,
    maxUnitsPerLine: 14,
    maxLines: 4,
    padX: 16,
    padY: 11,
    minWidth: 128,
    maxWidth: 248,
  };
}

/**
 * 计算流程图 DFS 遍历起点排序权重（start 节点最优先，其次零入度节点）。
 * @param input 流程图节点与入度表。
 * @returns 排序权重数值（越小越靠前）。
 */
function getFlowStartPriority(input: {
  /** 待比较的流程图节点。 */
  readonly node: canvasTypes.FlowchartNodeSpec;
  /** 全部节点入度映射表。 */
  readonly inDegree: ReadonlyMap<string, number>;
}): number {
  if (input.node.kind === 'start') return 0;
  if (getMapNumber({ map: input.inDegree, key: input.node.id, fallback: 0 }) === 0) return 1;

  return 2;
}

/**
 * 使用 DFS 栈检测标记流程图中的有向回边索引集合，避免分层阶段陷入死循环。
 * @param input 流程图节点列表与连线列表。
 * @returns 被识别为回边的连线索引集合。
 */
function detectFlowBackEdges(input: {
  /** 流程图节点数组。 */
  readonly nodes: readonly canvasTypes.FlowchartNodeSpec[];
  /** 流程图连线数组。 */
  readonly edges: readonly canvasTypes.FlowchartEdgeSpec[];
}): Set<number> {

  //==========================================================
  //  1. 统计各节点出边列表与入度并排序 DFS 起点
  //==========================================================
  /** 节点 ID 到出边索引数组的映射。 */
  const outEdgeMap = new Map<string, number[]>();
  /** 节点入度统计映射。 */
  const inDegree = new Map<string, number>();

  for (const node of input.nodes) {
    outEdgeMap.set(node.id, []);
    inDegree.set(node.id, 0);
  }
  for (let idx = 0; idx < input.edges.length; idx += 1) {
    const edge = input.edges[idx];
    if (edge === undefined) {
      continue;
    }
    const list = outEdgeMap.get(edge.from);
    if (list !== undefined) {
      list.push(idx);
    }
    inDegree.set(edge.to, getMapNumber({ map: inDegree, key: edge.to, fallback: 0 }) + 1);
  }

  /** 排序后的 DFS 遍历顺序（起点与零入度优先）。 */
  const visitOrder = [...input.nodes].sort((a, b) => {
    const pa = getFlowStartPriority({ node: a, inDegree });
    const pb = getFlowStartPriority({ node: b, inDegree });
    return pa - pb;
  });

  //==========================================================
  //  2. 执行 DFS 栈检测并标记指向当前祖先的回边
  //==========================================================
  const visited = new Set<string>();
  const onStack = new Set<string>();
  const backEdges = new Set<number>();

  /** 深度优先遍历单个节点并标记指向当前祖先栈的回边。 */
  const dfsVisit = (nodeId: string): void => {
    visited.add(nodeId);
    onStack.add(nodeId);
    const edgeIndices = outEdgeMap.get(nodeId);
    if (edgeIndices !== undefined) {
      for (const edgeIdx of edgeIndices) {
        const edge = input.edges[edgeIdx];
        if (edge === undefined) {
          continue;
        }
        if (onStack.has(edge.to)) {
          backEdges.add(edgeIdx);
          continue;
        }
        if (!visited.has(edge.to)) {
          dfsVisit(edge.to);
        }
      }
    }
    onStack.delete(nodeId);
  };

  for (const node of visitOrder) {
    if (!visited.has(node.id)) {
      dfsVisit(node.id);
    }
  }
  return backEdges;
}

/**
 * 为流程图节点计算拓扑分层结果与层内重心排序后的二维分组。
 * @param input 流程图节点、连线与已识别回边索引集合。
 * @returns 按层排好序的二维节点分组数组。
 */
function assignFlowchartLayers(input: {
  /** 流程图全部节点。 */
  readonly nodes: readonly canvasTypes.FlowchartNodeSpec[];
  /** 流程图全部连线。 */
  readonly edges: readonly canvasTypes.FlowchartEdgeSpec[];
  /** 已识别的回边索引集合。 */
  readonly backEdgeSet: ReadonlySet<number>;
}): canvasTypes.FlowchartNodeSpec[][] {

  //==========================================================
  //  1. 初始化节点顺位表、前向邻接表与入度映射
  //==========================================================
  const orderIndexMap = new Map<string, number>();
  const forwardOut = new Map<string, string[]>();
  const forwardIn = new Map<string, string[]>();
  const remainingIn = new Map<string, number>();
  const layerMap = new Map<string, number>();

  for (let idx = 0; idx < input.nodes.length; idx += 1) {
    const node = input.nodes[idx];
    if (node === undefined) {
      continue;
    }
    orderIndexMap.set(node.id, idx);
    forwardOut.set(node.id, []);
    forwardIn.set(node.id, []);
    remainingIn.set(node.id, 0);
    layerMap.set(node.id, 0);
  }

  for (let idx = 0; idx < input.edges.length; idx += 1) {
    if (input.backEdgeSet.has(idx)) {
      continue;
    }
    const edge = input.edges[idx];
    if (edge === undefined) {
      continue;
    }
    const outList = forwardOut.get(edge.from);
    const inList = forwardIn.get(edge.to);
    if (outList !== undefined && inList !== undefined) {
      outList.push(edge.to);
      inList.push(edge.from);
      remainingIn.set(edge.to, getMapNumber({ map: remainingIn, key: edge.to, fallback: 0 }) + 1);
    }
  }

  //==========================================================
  //  2. 执行拓扑分层推进并按最深父级确定各节点层级
  //==========================================================
  const topoQueue: string[] = [];
  for (const node of input.nodes) {
    if (getMapNumber({ map: remainingIn, key: node.id, fallback: 0 }) === 0) {
      topoQueue.push(node.id);
    }
  }
  let head = 0;
  while (head < topoQueue.length) {
    const curId = topoQueue[head];
    head += 1;
    if (curId === undefined) {
      continue;
    }
    const baseLayer = getMapNumber({ map: layerMap, key: curId, fallback: 0 });
    const neighbors = forwardOut.get(curId);
    if (neighbors === undefined) {
      continue;
    }
    for (const nextId of neighbors) {
      const existingLayer = getMapNumber({ map: layerMap, key: nextId, fallback: 0 });
      if (baseLayer + 1 > existingLayer) {
        layerMap.set(nextId, baseLayer + 1);
      }
      const decremented = getMapNumber({ map: remainingIn, key: nextId, fallback: 1 }) - 1;
      remainingIn.set(nextId, decremented);
      if (decremented === 0) {
        topoQueue.push(nextId);
      }
    }
  }

  //==========================================================
  //  3. 组装层级二维分组并按父节点重心排序同层节点
  //==========================================================
  let maxLayer = 0;
  for (const layerVal of layerMap.values()) {
    if (layerVal > maxLayer) {
      maxLayer = layerVal;
    }
  }
  const layers: canvasTypes.FlowchartNodeSpec[][] = [];
  for (let lv = 0; lv <= maxLayer; lv += 1) {
    layers.push([]);
  }
  for (const node of input.nodes) {
    const bucket = layers[getMapNumber({ map: layerMap, key: node.id, fallback: 0 })];
    if (bucket !== undefined) {
      bucket.push(node);
    }
  }

  const slotIndexMap = new Map<string, number>();
  /** 计算节点父级在上一层中的平均横坐标位次（用于重心排序减少交叉）。 */
  const getParentBarycenter = (id: string): number => {
    const parents = forwardIn.get(id);
    if (parents === undefined || parents.length === 0) {
      return getMapNumber({ map: orderIndexMap, key: id, fallback: 0 });
    }
    let sum = 0;
    let cnt = 0;
    for (const pid of parents) {
      const slot = slotIndexMap.get(pid);
      if (slot !== undefined) {
        sum += slot;
        cnt += 1;
      }
    }
    if (cnt === 0) return getMapNumber({ map: orderIndexMap, key: id, fallback: 0 });

    return sum / cnt;
  };

  for (let lv = 0; lv < layers.length; lv += 1) {
    const bucket = layers[lv];
    if (bucket === undefined) {
      continue;
    }
    if (lv > 0) {
      bucket.sort((a, b) => {
        const diff = getParentBarycenter(a.id) - getParentBarycenter(b.id);
        if (Math.abs(diff) > 0.001) return diff;

        const ordA = getMapNumber({ map: orderIndexMap, key: a.id, fallback: 0 });
        const ordB = getMapNumber({ map: orderIndexMap, key: b.id, fallback: 0 });
        return ordA - ordB;
      });
    }
    for (let slot = 0; slot < bucket.length; slot += 1) {
      const item = bucket[slot];
      if (item !== undefined) {
        slotIndexMap.set(item.id, slot);
      }
    }
  }
  return layers;
}

/**
 * 计算流程图分层有向图排版（拓扑防环分层、重心排序减交叉、层内水平居中、回边与跨层绕行）。
 * 调用方：web/shared/ChatCanvasLayout.ts。
 * @param input 包含已校验流程图规范的对象。
 * @returns 可直接交付 SVG 渲染的布局结果。
 */
export function layoutFlowchartSpec(input: {
  /** 已校验的流程图协议规范。 */
  readonly spec: canvasTypes.FlowchartCanvasSpec;
}): canvasTypes.ChatCanvasLayoutResult {
  const spec = input.spec;

  //==========================================================
  //  1. 检测回边并执行 Kahn 拓扑最长路分层与重心排序
  //==========================================================
  const backEdgeSet = detectFlowBackEdges({ nodes: spec.nodes, edges: spec.edges });
  const layers = assignFlowchartLayers({ nodes: spec.nodes, edges: spec.edges, backEdgeSet });

  //==========================================================
  //  2. 度量每个节点尺寸，按层水平居中摆放并垂直对齐
  //==========================================================
  const boxMap = new Map<
    string,
    {
      /** 折行文本行数组。 */
      readonly lines: readonly string[];
      /** 节点像素宽度。 */
      readonly width: number;
      /** 节点像素高度。 */
      readonly height: number;
      /** 节点字号。 */
      readonly fontSize: number;
      /** 节点行高。 */
      readonly lineHeight: number;
    }
  >();
  for (const node of spec.nodes) {
    const cfg = getFlowMeasureConfig(node.kind);
    const box = parser.measureNodeBox({ label: node.label, cfg });
    boxMap.set(node.id, {
      lines: box.lines,
      width: box.width,
      height: box.height,
      fontSize: cfg.fontSize,
      lineHeight: cfg.lineHeight,
    });
  }

  const layerWidths: number[] = [];
  const layerHeights: number[] = [];
  let maxLayerWidth = 0;

  for (const bucket of layers) {
    let rowW = 0;
    let rowH = 0;
    for (let i = 0; i < bucket.length; i += 1) {
      const node = bucket[i];
      if (node === undefined) {
        continue;
      }
      const box = boxMap.get(node.id);
      if (box === undefined) {
        continue;
      }
      rowW += box.width;
      if (i > 0) {
        rowW += FLOW_COL_GAP;
      }
      if (box.height > rowH) {
        rowH = box.height;
      }
    }
    layerWidths.push(rowW);
    layerHeights.push(rowH);
    if (rowW > maxLayerWidth) {
      maxLayerWidth = rowW;
    }
  }

  const layoutNodes: canvasTypes.CanvasLayoutNode[] = [];
  const layoutById = new Map<string, canvasTypes.CanvasLayoutNode>();
  let cursorY = FLOW_WORLD_PADDING;
  const centerAxisX = FLOW_WORLD_PADDING + maxLayerWidth / 2;

  for (let lv = 0; lv < layers.length; lv += 1) {
    const bucket = layers[lv];
    const rowW = layerWidths[lv];
    const rowH = layerHeights[lv];
    if (bucket === undefined || rowW === undefined || rowH === undefined || bucket.length === 0) {
      continue;
    }
    let cursorX = centerAxisX - rowW / 2;
    for (const node of bucket) {
      const box = boxMap.get(node.id);
      if (box === undefined) {
        continue;
      }
      const placed: canvasTypes.CanvasLayoutNode = {
        id: node.id,
        label: node.label,
        lines: box.lines,
        x: Math.round(cursorX),
        y: Math.round(cursorY + (rowH - box.height) / 2),
        width: box.width,
        height: box.height,
        fontSize: box.fontSize,
        lineHeight: box.lineHeight,
        variant: node.kind,
        depth: lv,
        branchIndex: -1,
      };
      layoutNodes.push(placed);
      layoutById.set(node.id, placed);
      cursorX += box.width + FLOW_COL_GAP;
    }
    cursorY += rowH + FLOW_ROW_GAP;
  }

  //==========================================================
  //  3. 委托连线路由器生成有向曲线，必要时整体下移保留顶部弧线留白
  //==========================================================
  let baseNodeRight = FLOW_WORLD_PADDING + maxLayerWidth;
  for (const item of layoutNodes) {
    const right = item.x + item.width;
    if (right > baseNodeRight) {
      baseNodeRight = right;
    }
  }

  /** 执行单轮流程图连线路由，并返回连线清单与最新右界/顶界状态。 */
  const routeAllEdges = (inputRoute: {
    readonly nodes: readonly canvasTypes.CanvasLayoutNode[];
    readonly byId: ReadonlyMap<string, canvasTypes.CanvasLayoutNode>;
  }): {
    readonly edges: canvasTypes.CanvasLayoutEdge[];
    readonly state: edgeRouter.FlowEdgeRouteState;
  } => {
    const state: edgeRouter.FlowEdgeRouteState = {
      baseNodeRight,
      maxContentRight: baseNodeRight,
      minContentTop: FLOW_WORLD_PADDING,
      backEdgeSlot: 0,
      skipEdgeSlot: 0,
      sameLayerSkipSlot: 0,
    };
    const edges: canvasTypes.CanvasLayoutEdge[] = [];
    for (let idx = 0; idx < spec.edges.length; idx += 1) {
      const edge = spec.edges[idx];
      if (edge === undefined) {
        continue;
      }
      const src = inputRoute.byId.get(edge.from);
      const dst = inputRoute.byId.get(edge.to);
      if (src === undefined || dst === undefined) {
        continue;
      }
      const isBack = backEdgeSet.has(idx) || dst.depth < src.depth;
      edges.push(
        edgeRouter.buildFlowchartEdge({
          idx,
          edge,
          src,
          dst,
          isBack,
          allNodes: inputRoute.nodes,
          routeState: state,
        }),
      );
    }
    return { edges, state };
  };

  let finalNodes = layoutNodes;
  let routed = routeAllEdges({ nodes: finalNodes, byId: layoutById });
  if (routed.state.minContentTop < FLOW_WORLD_PADDING) {
    const topShift = FLOW_WORLD_PADDING - routed.state.minContentTop;
    const shiftedById = new Map<string, canvasTypes.CanvasLayoutNode>();
    finalNodes = finalNodes.map((item) => {
      const shifted: canvasTypes.CanvasLayoutNode = { ...item, y: item.y + topShift };
      shiftedById.set(shifted.id, shifted);
      return shifted;
    });
    cursorY += topShift;
    routed = routeAllEdges({ nodes: finalNodes, byId: shiftedById });
  }

  let maxContentBottom = Math.max(FLOW_WORLD_PADDING + 80, cursorY - FLOW_ROW_GAP);
  for (const item of finalNodes) {
    const bottom = item.y + item.height;
    if (bottom > maxContentBottom) {
      maxContentBottom = bottom;
    }
  }

  return {
    kind: 'flowchart',
    title: spec.title,
    nodes: finalNodes,
    edges: routed.edges,
    bounds: {
      width: Math.max(220, routed.state.maxContentRight + FLOW_WORLD_PADDING),
      height: Math.max(140, maxContentBottom + FLOW_WORLD_PADDING),
    },
    nodeCount: finalNodes.length,
    edgeCount: routed.edges.length,
  };
}
