/**
 * 积木 AI 会话地图前后台树形层次排版引擎（归位 web/shared/session-map/）：
 * 1. 前台（front）及无父节点会话按时间先后对齐在同一主干列（depth = 0）；
 * 2. 由前台派生的后台 work 子会话或手动分叉子会话按父子血缘向右缩进展开（支持多级嵌套且零重叠）；
 * 3. 调用方：web/shared/session-map/SessionMapCanvas.tsx。
 */
import type * as mapTypes from '../../types/MapTypes.ts';
import * as mapGeometry from './MapGeometry.ts';
import * as spatial from './MapSpatialIndex.ts';
import * as thinkingZoneLayout from './ThinkingZoneLayout.ts';

/** 卡片固定宽度透传。 */
export const MAP_CARD_WIDTH = spatial.MAP_CARD_WIDTH;

/** 卡片固定高度透传。 */
export const MAP_CARD_HEIGHT = spatial.MAP_CARD_HEIGHT;

/** 概览 LOD 缩放阈值透传。 */
export const OVERVIEW_SCALE_THRESHOLD = spatial.OVERVIEW_SCALE_THRESHOLD;

/** 视口可见节点查询函数透传。 */
export const queryVisibleLayoutNodes = spatial.queryVisibleLayoutNodes;

/** 批量构建连线曲线函数透传。 */
export const buildAllEdgeCurves = mapGeometry.buildAllEdgeCurves;

/** 血缘高亮集合计算函数透传。 */
export const computeLineageHighlightSet = mapGeometry.computeLineageHighlightSet;

/** 全图居中视口计算函数透传。 */
export const computeFitViewport = mapGeometry.computeFitViewport;

/** 查找最后一次真实对话节点函数透传。 */
export const findLatestRealSession = mapGeometry.findLatestRealSession;

/** 聚焦最后一条对话与右侧知识星图的初屏镜头计算函数透传。 */
export const computeLatestFocusViewport = mapGeometry.computeLatestFocusViewport;

/** 状态与关键词节点过滤函数透传。 */
export const filterNodesAndEdges = mapGeometry.filterNodesAndEdges;

/** 树形分支每级缩进水平步距（像素）。 */
const TREE_INDENT_X = 120;

/** 树形节点行垂直间距（像素）。 */
const TREE_ROW_GAP_Y = 30;

/** 画布自动排版起点横坐标偏移。 */
const START_X = 72;

/** 画布自动排版顶部边距偏移。 */
const START_Y = 84;

/**
 * 判定两个卡片世界坐标框是否发生矩形重叠。
 * @param input 两个待比较卡片的位置与尺寸。
 * @returns 发生重叠返回 true。
 */
function hasCardOverlap(input: {
  /** 卡片 A 左上角坐标。 */
  readonly a: mapTypes.MapPosition;
  /** 卡片 B 左上角坐标。 */
  readonly b: mapTypes.MapPosition;
  /** 卡片宽度。 */
  readonly width: number;
  /** 卡片高度。 */
  readonly height: number;
}): boolean {
  const { a, b, width, height } = input;
  return a.x < b.x + width && a.x + width > b.x && a.y < b.y + height && a.y + height > b.y;
}

/**
 * 利用空间网格寻找不与已有节点重叠的最近下方空位坐标。
 * @param input 期望起点坐标与已占用空间索引。
 * @returns 无碰撞的最终世界坐标。
 */
function resolveCollisionFreePosition(input: {
  /** 初始期望落点世界坐标。 */
  readonly desired: mapTypes.MapPosition;
  /** 已占用卡片的空间哈希索引。 */
  readonly occupied: spatial.RegionIndex;
}): mapTypes.MapPosition {
  const candX = input.desired.x;
  let candY = Math.max(START_Y, input.desired.y);
  let guard = 0;

  while (guard < 80) {
    guard += 1;
    const nearby = input.occupied.query({
      bounds: {
        left: candX,
        right: candX + MAP_CARD_WIDTH,
        top: candY,
        bottom: candY + MAP_CARD_HEIGHT,
      },
    });
    const collisions = nearby.filter((other) =>
      hasCardOverlap({
        a: { x: candX, y: candY },
        b: other.position,
        width: MAP_CARD_WIDTH,
        height: MAP_CARD_HEIGHT,
      }),
    );
    if (collisions.length === 0) {
      break;
    }
    let maxBottom = candY;
    for (const hit of collisions) {
      const bottom = hit.position.y + MAP_CARD_HEIGHT + TREE_ROW_GAP_Y;
      if (bottom > maxBottom) {
        maxBottom = bottom;
      }
    }
    candY = maxBottom;
  }
  return { x: candX, y: candY };
}

/**
 * 按父子分叉/派生血缘将节点组织为前序遍历的树形序列（含环路兜底保护）。
 * @param input 按时间升序排列的会话节点列表。
 * @returns 带树深度缩进层级的有序条目列表。
 */
function buildDfsTreeOrder(input: {
  /** 按创建时间升序排列的节点数组。 */
  readonly sortedNodes: readonly mapTypes.SessionMapNode[];
}): readonly { readonly node: mapTypes.SessionMapNode; readonly depth: number }[] {

  //==========================================================
  //  1. 建立节点索引与父子血缘邻接表
  //==========================================================
  /** 按会话 ID 索引的节点字典。 */
  const nodeById = new Map<string, mapTypes.SessionMapNode>();
  for (const node of input.sortedNodes) {
    nodeById.set(node.id, node);
  }

  /** 按父节点 ID 分组的子节点数组映射表。 */
  const childrenByParent = new Map<string, mapTypes.SessionMapNode[]>();
  /** 无有效父节点的主干根节点列表。 */
  const roots: mapTypes.SessionMapNode[] = [];
  for (const node of input.sortedNodes) {
    const parentId = node.forkFromSessionId;
    if (parentId !== null && parentId !== node.id && nodeById.has(parentId)) {
      let bucket = childrenByParent.get(parentId);
      if (bucket === undefined) {
        bucket = [];
        childrenByParent.set(parentId, bucket);
      }
      bucket.push(node);
      continue;
    }
    roots.push(node);
  }

  //==========================================================
  //  2. 前序遍历构建带深度的有序序列（含环路兜底）
  //==========================================================
  /** 已访问会话 ID 集合，防止环路递归死循环。 */
  const visited = new Set<string>();
  /** 最终前序输出的树形节点列表。 */
  const ordered: Array<{ readonly node: mapTypes.SessionMapNode; readonly depth: number }> = [];

  const visitSubtree = (args: {
    /** 当前遍历节点。 */
    readonly cur: mapTypes.SessionMapNode;
    /** 当前缩进深度层级。 */
    readonly depth: number;
  }): void => {
    if (visited.has(args.cur.id)) return;

    visited.add(args.cur.id);
    ordered.push({ node: args.cur, depth: args.depth });

    const kids = childrenByParent.get(args.cur.id);
    if (kids !== undefined) {
      for (const child of kids) {
        visitSubtree({ cur: child, depth: args.depth + 1 });
      }
    }
  };

  for (const root of roots) {
    visitSubtree({ cur: root, depth: 0 });
  }
  for (const extra of input.sortedNodes) {
    if (!visited.has(extra.id)) {
      visitSubtree({ cur: extra, depth: 0 });
    }
  }
  return ordered;
}

/**
 * 计算会话地图前后台树形缩进布局、手动覆盖坐标与空间网格避碰。
 * 调用方：web/shared/session-map/SessionMapCanvas.tsx。
 * @param input 会话节点数组与按会话 ID 索引的手动坐标映射表。
 * @returns 排版后节点列表、按 ID 映射表与空间索引实例。
 */
export function computeMapLayout(input: {
  /** 待排版的会话节点数组。 */
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 已保存或拖拽中的手动坐标覆盖表。 */
  readonly savedPositions: Readonly<Record<string, mapTypes.MapPosition>>;
}): {
  /** 完成坐标计算的渲染节点列表。 */
  readonly layoutNodes: readonly mapTypes.MapLayoutNode[];
  /** 按会话 ID 索引的排版节点映射表。 */
  readonly byId: ReadonlyMap<string, mapTypes.MapLayoutNode>;
  /** 填充完毕的空间哈希索引实例。 */
  readonly spatialIndex: spatial.RegionIndex;
} {

  //==========================================================
  //  1. 严格拆分纯会话区与右侧知识星图节点，先构建左侧纯会话树
  //==========================================================
  const sortOrderAsc = (a: mapTypes.SessionMapNode, b: mapTypes.SessionMapNode): number => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  };
  const sessionOnlyNodes = input.nodes.filter((n) => n.kind !== 'thinking').sort(sortOrderAsc);
  const thinkingOnlyNodes = input.nodes.filter((n) => n.kind === 'thinking').sort(sortOrderAsc);

  const dfsEntries = buildDfsTreeOrder({ sortedNodes: sessionOnlyNodes });
  const occupied = new spatial.RegionIndex();
  const layoutNodes: mapTypes.MapLayoutNode[] = [];
  const byId = new Map<string, mapTypes.MapLayoutNode>();

  //==========================================================
  //  2. 逐行分配左侧纯会话坐标，记录右边界并提取最后一条真实对话纵坐标
  //==========================================================
  let leftZoneMaxRight = START_X + MAP_CARD_WIDTH;
  for (let rowIndex = 0; rowIndex < dfsEntries.length; rowIndex += 1) {
    const entry = dfsEntries[rowIndex];
    if (entry === undefined) {
      continue;
    }
    const natPos: mapTypes.MapPosition = {
      x: Math.round(START_X + entry.depth * TREE_INDENT_X),
      y: Math.round(START_Y + rowIndex * (MAP_CARD_HEIGHT + TREE_ROW_GAP_Y)),
    };
    const saved = input.savedPositions[entry.node.id];
    const hasSaved = saved !== undefined && Number.isFinite(saved.x) && Number.isFinite(saved.y);
    const aiPos = entry.node.aiPosition;
    const hasAiPos = aiPos !== undefined && Number.isFinite(aiPos.x) && Number.isFinite(aiPos.y);
    let finalPos: mapTypes.MapPosition = natPos;
    if (hasSaved && saved !== undefined) {
      finalPos = { x: Math.round(saved.x), y: Math.round(saved.y) };
    }
    if (!hasSaved && hasAiPos && aiPos !== undefined) {
      finalPos = resolveCollisionFreePosition({
        desired: { x: Math.round(aiPos.x), y: Math.round(aiPos.y) },
        occupied,
      });
    }
    if (!hasSaved && !hasAiPos) {
      finalPos = resolveCollisionFreePosition({ desired: natPos, occupied });
    }

    const laidOut: mapTypes.MapLayoutNode = {
      node: entry.node,
      position: finalPos,
      width: MAP_CARD_WIDTH,
      height: MAP_CARD_HEIGHT,
    };
    occupied.set({ item: laidOut });
    layoutNodes.push(laidOut);
    byId.set(entry.node.id, laidOut);
    leftZoneMaxRight = Math.max(leftZoneMaxRight, finalPos.x + MAP_CARD_WIDTH);
  }

  //==========================================================
  //  3. 在右侧隔开 2 倍以上卡片宽度并以 Obsidian 星图形式展开知识节点
  //==========================================================
  if (thinkingOnlyNodes.length > 0) {
    let anchorCenterY = START_Y + Math.round(MAP_CARD_HEIGHT / 2);
    const latestSession = mapGeometry.findLatestRealSession({ layoutNodes });
    if (latestSession !== undefined) {
      anchorCenterY = Math.round(latestSession.position.y + latestSession.height / 2);
    }
    const thinkingStartX = leftZoneMaxRight + thinkingZoneLayout.THINKING_ZONE_GAP_X;
    const thinkingLayouts = thinkingZoneLayout.layoutThinkingZone({
      thinkingNodes: thinkingOnlyNodes,
      startX: thinkingStartX,
      anchorCenterY,
      savedPositions: input.savedPositions,
      occupied,
    });
    for (const item of thinkingLayouts) {
      layoutNodes.push(item);
      byId.set(item.node.id, item);
    }
  }

  return { layoutNodes, byId, spatialIndex: occupied };
}
