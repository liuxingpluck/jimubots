/**
 * 积木 AI 会话地图几何与图谱过滤算法（归位 web/shared/session-map/）：
 * 1. 前台主干纵向脊线、树形派生弯折线与手动分叉贝塞尔连线路径生成；
 * 2. 双向 BFS 分叉血缘高亮集合计算；
 * 3. 全图居中适配视口与状态/多 Bot/关键词节点过滤；
 * 4. 调用方：web/shared/session-map/MapLayout.ts、web/shared/session-map/MapSpatialIndex.ts。
 */
import type * as mapTypes from '../../types/MapTypes.ts';

/** 允许的画布最小缩放比例。 */
export const MIN_MAP_SCALE = 0.15;

/** 允许的画布最大缩放比例。 */
export const MAX_MAP_SCALE = 1.8;

/** 树形主干纵向连线在卡片左侧的脊线横偏移（像素）。 */
const TREE_SPINE_OFFSET_X = 28;

/**
 * 解析图谱边的视觉语义变体（主干演进 / 后台 work 派生 / 手动分叉 / 知识星图 / 跨区关联）。
 * @param input 边元数据与起止节点。
 * @returns 语义变体枚举。
 */
function resolveEdgeVariant(input: {
  /** 原始图谱边元数据。 */
  readonly edge: mapTypes.SessionMapEdge;
  /** 边起点对应的排版节点。 */
  readonly fromNode: mapTypes.MapLayoutNode;
  /** 边终点对应的排版节点。 */
  readonly toNode: mapTypes.MapLayoutNode;
}): mapTypes.MapForkEdgeVariant {
  if (input.edge.kind !== 'fork') return 'sequence';

  if (input.fromNode.node.kind === 'thinking' && input.toNode.node.kind === 'thinking') {
    return 'knowledge';
  }
  if (input.fromNode.node.kind !== 'thinking' && input.toNode.node.kind === 'thinking') {
    return 'crosslink';
  }
  if (input.toNode.node.kind === 'work') return 'work';

  return 'fork';
}

/**
 * 计算从卡片中心射向目标中心时与卡片四条矩形边框的精确交点锚点。
 * @param input 卡片布局框与目标卡片中心坐标。
 * @returns 矩形边框上的连线起止坐标。
 */
function computeRectBorderAnchor(input: {
  /** 源卡片布局矩形。 */
  readonly rect: mapTypes.MapLayoutNode;
  /** 对端卡片中心世界坐标。 */
  readonly targetCenter: mapTypes.MapPosition;
}): mapTypes.MapPosition {
  const cx = input.rect.position.x + input.rect.width / 2;
  const cy = input.rect.position.y + input.rect.height / 2;
  const dx = input.targetCenter.x - cx;
  const dy = input.targetCenter.y - cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: Math.round(cx), y: Math.round(cy) };

  const halfW = input.rect.width / 2;
  const halfH = input.rect.height / 2;
  let scale = Number.POSITIVE_INFINITY;
  if (Math.abs(dx) > 0.001) {
    scale = Math.min(scale, halfW / Math.abs(dx));
  }
  if (Math.abs(dy) > 0.001) {
    scale = Math.min(scale, halfH / Math.abs(dy));
  }
  return { x: Math.round(cx + dx * scale), y: Math.round(cy + dy * scale) };
}

/**
 * 构建树形垂直主干脊线、Obsidian 星图射线或跨区关联平滑弧线（内部辅助，供 buildAllEdgeCurves 调用）。
 * @param input 边元数据、起止布局节点与高亮节点集合。
 * @returns 连线路径描述对象。
 */
function buildBezierEdgeCurve(input: {
  /** 原始图谱边元数据。 */
  readonly edge: mapTypes.SessionMapEdge;
  /** 连线起点排版节点。 */
  readonly fromNode: mapTypes.MapLayoutNode;
  /** 连线终点排版节点。 */
  readonly toNode: mapTypes.MapLayoutNode;
  /** 当前血缘高亮会话 ID 集合。 */
  readonly highlightedIds: ReadonlySet<string>;
}): mapTypes.MapEdgeCurve {

  //==========================================================
  //  1. 识别连线语义变体并优先构建知识星图射线与跨区光丝
  //==========================================================
  const { fromNode, toNode } = input;
  const edgeVariant = resolveEdgeVariant({ edge: input.edge, fromNode, toNode });
  const isFork = input.edge.kind === 'fork';
  const isHighlighted =
    input.highlightedIds.has(input.edge.source) && input.highlightedIds.has(input.edge.target);

  let pathD = '';
  if (edgeVariant === 'knowledge') {
    const fromCenter: mapTypes.MapPosition = {
      x: fromNode.position.x + fromNode.width / 2,
      y: fromNode.position.y + fromNode.height / 2,
    };
    const toCenter: mapTypes.MapPosition = {
      x: toNode.position.x + toNode.width / 2,
      y: toNode.position.y + toNode.height / 2,
    };
    const startPt = computeRectBorderAnchor({ rect: fromNode, targetCenter: toCenter });
    const endPt = computeRectBorderAnchor({ rect: toNode, targetCenter: fromCenter });
    const dx = endPt.x - startPt.x;
    const dy = endPt.y - startPt.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 1) {
      const nx = -dy / dist;
      const ny = dx / dist;
      const bend = Math.min(28, dist * 0.08);
      const ctrlX = Math.round((startPt.x + endPt.x) / 2 + nx * bend);
      const ctrlY = Math.round((startPt.y + endPt.y) / 2 + ny * bend);
      pathD = [
        `M ${String(startPt.x)} ${String(startPt.y)}`,
        `Q ${String(ctrlX)} ${String(ctrlY)}, ${String(endPt.x)} ${String(endPt.y)}`,
      ].join(' ');
    }
    if (dist <= 1) {
      pathD = `M ${String(startPt.x)} ${String(startPt.y)} L ${String(endPt.x)} ${String(endPt.y)}`;
    }
  }

  if (edgeVariant === 'crosslink') {
    const fromX = fromNode.position.x + fromNode.width;
    const fromY = fromNode.position.y + fromNode.height / 2;
    const toX = toNode.position.x;
    const toY = toNode.position.y + toNode.height / 2;
    const bend = Math.min(280, Math.max(120, Math.abs(toX - fromX) * 0.38));
    pathD = [
      `M ${String(fromX)} ${String(fromY)}`,
      `C ${String(fromX + bend)} ${String(fromY)}, ${String(toX - bend)} ${String(toY)}, ${String(toX)} ${String(toY)}`,
    ].join(' ');
  }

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

  //==========================================================
  //  2. 处理右下树状分叉直角曲率与兜底横向三次贝塞尔曲线
  //==========================================================
  const isTreeDownRight =
    edgeVariant !== 'knowledge'
    && edgeVariant !== 'crosslink'
    && toNode.position.x > fromNode.position.x + 16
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
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 选中节点编号与全部图谱边数组。
 * @returns 命中的血缘节点编号集合。
 */
export function computeLineageHighlightSet(input: {
  /** 当前选中的会话节点 ID。 */
  readonly selectedId: string;
  /** 全部可见图谱边列表。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
}): ReadonlySet<string> {

  //==========================================================
  //  1. 校验选中 ID 并建立分叉父子双向邻接映射表
  //==========================================================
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

  //==========================================================
  //  2. 分别执行向上祖先与向下后代广度优先血缘遍历
  //==========================================================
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
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 排版后节点集合及容器像素宽高。
 * @returns 适配后的视口状态。
 */
export function computeFitViewport(input: {
  /** 排版后的可见节点集合。 */
  readonly layoutNodes: readonly mapTypes.MapLayoutNode[];
  /** 画布容器像素宽度。 */
  readonly containerWidth: number;
  /** 画布容器像素高度。 */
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
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 原始节点数组、边数组、状态筛选项与搜索关键词。
 * @returns 过滤后的节点与有效边集合。
 */
export function filterNodesAndEdges(input: {
  /** 原始会话节点列表。 */
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 原始连线列表。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
  /** 当前状态筛选条件。 */
  readonly stateFilter: mapTypes.MapStateFilter;
  /** 当前搜索关键词。 */
  readonly keyword: string;
}): {
  /** 过滤后的节点列表。 */
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 两端节点均可见的有效边列表。 */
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
 * 从布局节点中定位最后发送的真实对话节点（优先含用户输入或对话消息者）。
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 排版后的全部图谱节点数组。
 * @returns 最新的对话布局节点（不存在会话时返回 undefined）。
 */
export function findLatestRealSession(input: {
  /** 已完成排版的图谱节点列表。 */
  readonly layoutNodes: readonly mapTypes.MapLayoutNode[];
}): mapTypes.MapLayoutNode | undefined {
  const sessionItems = input.layoutNodes.filter((item) => item.node.kind !== 'thinking');
  if (sessionItems.length === 0) return undefined;

  const realItems = sessionItems.filter(
    (item) => item.node.promptPreview.trim().length > 0 || item.node.replyPreview.trim().length > 0,
  );
  const activeRealItems = realItems.filter(
    (item) =>
      item.node.archived !== true
      && item.node.state !== 'archived'
      && item.node.struck !== true,
  );
  let candidates = sessionItems;
  if (realItems.length > 0) {
    candidates = realItems;
  }
  if (activeRealItems.length > 0) {
    candidates = activeRealItems;
  }
  let latest = candidates[0];
  for (const item of candidates) {
    if (latest === undefined) {
      latest = item;
      continue;
    }
    if (item.node.createdAt > latest.node.createdAt) {
      latest = item;
      continue;
    }
    if (item.node.createdAt === latest.node.createdAt && item.node.id.localeCompare(latest.node.id) > 0) {
      latest = item;
    }
  }
  return latest;
}

/**
 * 计算默认聚焦「最后一个发送过去的对话」及右侧知识星图关联视野的初屏镜头。
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 排版后节点集合及容器像素宽高。
 * @returns 聚焦最后对话的视口平移与缩放比例。
 */
export function computeLatestFocusViewport(input: {
  /** 排版后的可见节点集合。 */
  readonly layoutNodes: readonly mapTypes.MapLayoutNode[];
  /** 画布容器像素宽度。 */
  readonly containerWidth: number;
  /** 画布容器像素高度。 */
  readonly containerHeight: number;
}): mapTypes.MapViewport {
  const latest = findLatestRealSession({ layoutNodes: input.layoutNodes });
  if (latest === undefined) return computeFitViewport(input);

  const hasThinking = input.layoutNodes.some((item) => item.node.kind === 'thinking');
  if (hasThinking) {
    const scale = 0.66;
    const screenX = Math.max(36, Math.round(input.containerWidth * 0.04));
    const screenY = Math.round(input.containerHeight * 0.46);
    const cardMidY = latest.position.y + latest.height / 2;
    return {
      x: Math.round(screenX - latest.position.x * scale),
      y: Math.round(screenY - cardMidY * scale),
      scale,
    };
  }

  const soloScale = 0.92;
  const centerX = latest.position.x + latest.width / 2;
  const centerY = latest.position.y + latest.height / 2;
  return {
    x: Math.round(input.containerWidth / 2 - centerX * soloScale),
    y: Math.round(input.containerHeight * 0.46 - centerY * soloScale),
    scale: soloScale,
  };
}

/**
 * 批量生成全部可见图谱边的贝塞尔曲线路径数组。
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 边集合、节点坐标索引表及血缘高亮节点集合。
 * @returns 连线路径数组。
 */
export function buildAllEdgeCurves(input: {
  /** 可见边集合。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
  /** 按会话 ID 索引的排版节点映射表。 */
  readonly layoutById: ReadonlyMap<string, mapTypes.MapLayoutNode>;
  /** 当前血缘高亮节点 ID 集合。 */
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
