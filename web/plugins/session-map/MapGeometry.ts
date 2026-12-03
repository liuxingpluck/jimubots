/**
 * 积木 AI 会话地图几何与图谱过滤算法：
 * 1. 前台主干纵向脊线、树形派生弯折线与手动分叉贝塞尔连线路径生成；
 * 2. 双向 BFS 分叉血缘高亮集合计算；
 * 3. 全图居中适配视口与状态/多 Bot/关键词节点过滤。
 */
import type * as mapTypes from './MapTypes.ts';

/** 允许的画布最小缩放比例。 */
export const MIN_MAP_SCALE = 0.25;

/** 允许的画布最大缩放比例。 */
export const MAX_MAP_SCALE = 1.8;

/** 树形主干纵向连线在卡片左侧的脊线横偏移（像素）。 */
const TREE_SPINE_OFFSET_X = 28;

/**
 * 解析图谱边的视觉语义变体（主干演进 / 后台 work 派生 / 手动分叉）。
 * @param input 边元数据与终点节点。
 * @returns 语义变体枚举。
 */
function resolveEdgeVariant(input: {
  readonly edge: mapTypes.SessionMapEdge;
  readonly toNode: mapTypes.MapLayoutNode;
}): mapTypes.MapForkEdgeVariant {
  if (input.edge.kind !== 'fork') return 'sequence';
  if (input.toNode.node.kind === 'work') return 'work';

  return 'fork';
}

/**
 * 构建树形垂直主干脊线或树形直角平滑分叉路径。
 * @param input 边元数据、起止布局节点、连线变体与高亮节点集合。
 * @returns 连线路径描述对象。
 */
export function buildBezierEdgeCurve(input: {
  readonly edge: mapTypes.SessionMapEdge;
  readonly fromNode: mapTypes.MapLayoutNode;
  readonly toNode: mapTypes.MapLayoutNode;
  readonly highlightedIds: ReadonlySet<string>;
}): mapTypes.MapEdgeCurve {
  const { fromNode, toNode } = input;
  const edgeVariant = resolveEdgeVariant({ edge: input.edge, toNode });
  const isFork = input.edge.kind === 'fork';
  const isHighlighted =
    input.highlightedIds.has(input.edge.source) && input.highlightedIds.has(input.edge.target);

  let pathD = '';
  if (edgeVariant === 'sequence') {
    const startX = fromNode.position.x + TREE_SPINE_OFFSET_X;
    const startY = fromNode.position.y + fromNode.height;
    const endX = toNode.position.x + TREE_SPINE_OFFSET_X;
    const endY = toNode.position.y;
    if (endY >= startY) {
      const midY = (startY + endY) / 2;
      pathD = [
        `M ${String(startX)} ${String(startY)}`,
        `C ${String(startX)} ${String(midY)}, ${String(endX)} ${String(midY)}, ${String(endX)} ${String(endY)}`,
      ].join(' ');
    }
  }

  const isTreeDownRight =
    toNode.position.x > fromNode.position.x + 16
    && toNode.position.y >= fromNode.position.y + fromNode.height - 12;
  if (isFork && isTreeDownRight) {
    const startX = fromNode.position.x + TREE_SPINE_OFFSET_X;
    const startY = fromNode.position.y + fromNode.height;
    const endX = toNode.position.x;
    const endY = toNode.position.y + toNode.height / 2;
    const c1y = startY + (endY - startY) * 0.72;
    const c2x = startX + (endX - startX) * 0.36;
    pathD = [
      `M ${String(startX)} ${String(startY)}`,
      `C ${String(startX)} ${String(c1y)}, ${String(c2x)} ${String(endY)}, ${String(endX)} ${String(endY)}`,
    ].join(' ');
  }

  if (pathD.length === 0) {
    const fromX = fromNode.position.x + fromNode.width;
    const fromY = fromNode.position.y + fromNode.height / 2;
    const toX = toNode.position.x;
    const toY = toNode.position.y + toNode.height / 2;
    let bend = Math.min(120, Math.max(42, Math.abs(toX - fromX) * 0.35));
    if (toX < fromX + 16) {
      bend = 84;
    }
    const c1x = fromX + bend;
    const c2x = toX - bend;
    pathD = [
      `M ${String(fromX)} ${String(fromY)}`,
      `C ${String(c1x)} ${String(fromY)}, ${String(c2x)} ${String(toY)}, ${String(toX)} ${String(toY)}`,
    ].join(' ');
  }

  return { edge: input.edge, pathD, isFork, edgeVariant, isHighlighted };
}

/**
 * 使用双向 BFS 计算选中会话的分叉血缘祖先与后代节点集合。
 * @param input 选中节点编号与全部图谱边数组。
 * @returns 命中的血缘节点编号集合。
 */
export function computeLineageHighlightSet(input: {
  readonly selectedId: string;
  readonly edges: readonly mapTypes.SessionMapEdge[];
}): ReadonlySet<string> {
  const cleanId = input.selectedId.trim();
  const result = new Set<string>();
  if (cleanId.length === 0) return result;

  result.add(cleanId);
  const parentsByChild = new Map<string, string[]>();
  const childrenByParent = new Map<string, string[]>();
  for (const edge of input.edges) {
    if (edge.kind !== 'fork') {
      continue;
    }
    let pList = parentsByChild.get(edge.target);
    if (pList === undefined) {
      pList = [];
      parentsByChild.set(edge.target, pList);
    }
    pList.push(edge.source);

    let cList = childrenByParent.get(edge.source);
    if (cList === undefined) {
      cList = [];
      childrenByParent.set(edge.source, cList);
    }
    cList.push(edge.target);
  }

  const upQueue: string[] = [cleanId];
  while (upQueue.length > 0) {
    const cur = upQueue.shift();
    if (cur === undefined) {
      continue;
    }
    const parents = parentsByChild.get(cur);
    if (parents !== undefined) {
      for (const pId of parents) {
        if (!result.has(pId)) {
          result.add(pId);
          upQueue.push(pId);
        }
      }
    }
  }

  const downQueue: string[] = [cleanId];
  while (downQueue.length > 0) {
    const cur = downQueue.shift();
    if (cur === undefined) {
      continue;
    }
    const children = childrenByParent.get(cur);
    if (children !== undefined) {
      for (const cId of children) {
        if (!result.has(cId)) {
          result.add(cId);
          downQueue.push(cId);
        }
      }
    }
  }
  return result;
}

/**
 * 计算一键居中适配全部可见卡片的理想视口平移与缩放比例。
 * @param input 排版后节点集合及容器像素宽高。
 * @returns 适配后的视口状态。
 */
export function computeFitViewport(input: {
  readonly layoutNodes: readonly mapTypes.MapLayoutNode[];
  readonly containerWidth: number;
  readonly containerHeight: number;
}): mapTypes.MapViewport {
  if (input.layoutNodes.length === 0) return { x: 0, y: 0, scale: 1 };

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const item of input.layoutNodes) {
    minX = Math.min(minX, item.position.x);
    minY = Math.min(minY, item.position.y);
    maxX = Math.max(maxX, item.position.x + item.width);
    maxY = Math.max(maxY, item.position.y + item.height);
  }

  const pad = 64;
  const contentW = Math.max(200, maxX - minX);
  const contentH = Math.max(160, maxY - minY);
  const availW = Math.max(240, input.containerWidth - pad * 2);
  const availH = Math.max(200, input.containerHeight - pad * 2);
  const rawScale = Math.min(availW / contentW, availH / contentH);
  const scale = Math.max(MIN_MAP_SCALE, Math.min(1.05, Number(rawScale.toFixed(3))));
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  return {
    x: Math.round(input.containerWidth / 2 - centerX * scale),
    y: Math.round(input.containerHeight / 2 - centerY * scale),
    scale,
  };
}

/**
 * 根据状态筛选与搜索关键词（支持 ID、问答、模型、前后台类型与多 Bot 标识）过滤会话地图节点。
 * @param input 原始节点数组、边数组、状态筛选项与搜索关键词。
 * @returns 过滤后的节点与有效边集合。
 */
export function filterNodesAndEdges(input: {
  readonly nodes: readonly mapTypes.SessionMapNode[];
  readonly edges: readonly mapTypes.SessionMapEdge[];
  readonly stateFilter: mapTypes.MapStateFilter;
  readonly keyword: string;
}): {
  readonly nodes: readonly mapTypes.SessionMapNode[];
  readonly edges: readonly mapTypes.SessionMapEdge[];
} {
  const cleanKw = input.keyword.trim().toLowerCase();
  const filteredNodes = input.nodes.filter((item) => {
    if (input.stateFilter !== 'all' && item.state !== input.stateFilter) return false;
    if (cleanKw.length === 0) return true;

    const handledText = item.handledBotIds.join(',').toLowerCase();
    return (
      item.id.toLowerCase().includes(cleanKw)
      || item.promptPreview.toLowerCase().includes(cleanKw)
      || item.replyPreview.toLowerCase().includes(cleanKw)
      || item.model.toLowerCase().includes(cleanKw)
      || item.kind.toLowerCase().includes(cleanKw)
      || item.originBotId.toLowerCase().includes(cleanKw)
      || item.currentBotId.toLowerCase().includes(cleanKw)
      || handledText.includes(cleanKw)
    );
  });

  const visibleIds = new Set(filteredNodes.map((n) => n.id));
  const filteredEdges = input.edges.filter(
    (edge) => visibleIds.has(edge.source) && visibleIds.has(edge.target),
  );
  return { nodes: filteredNodes, edges: filteredEdges };
}

/**
 * 批量生成全部可见图谱边的贝塞尔曲线路径数组。
 * @param input 边集合、节点坐标索引表及血缘高亮节点集合。
 * @returns 连线路径数组。
 */
export function buildAllEdgeCurves(input: {
  readonly edges: readonly mapTypes.SessionMapEdge[];
  readonly layoutById: ReadonlyMap<string, mapTypes.MapLayoutNode>;
  readonly highlightedIds: ReadonlySet<string>;
}): readonly mapTypes.MapEdgeCurve[] {
  const curves: mapTypes.MapEdgeCurve[] = [];
  for (const edge of input.edges) {
    const fromNode = input.layoutById.get(edge.source);
    const toNode = input.layoutById.get(edge.target);
    if (fromNode === undefined || toNode === undefined) {
      continue;
    }
    curves.push(
      buildBezierEdgeCurve({ edge, fromNode, toNode, highlightedIds: input.highlightedIds }),
    );
  }
  return curves;
}
