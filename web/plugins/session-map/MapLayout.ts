/**
 * 积木 AI 会话地图前后台树形层次排版引擎：
 * 1. 前台（front）及无父节点会话按时间先后对齐在同一主干列（depth = 0）；
 * 2. 由前台派生的后台 work 子会话或手动分叉子会话按父子血缘向右缩进展开（支持多级嵌套且零重叠）；
 * 3. 重导出空间索引与几何辅助函数以保持模块接口整洁（全文件严格 ≤300 行）。
 */
import * as mapGeometry from './MapGeometry.ts';
import * as spatial from './MapSpatialIndex.ts';
import type * as mapTypes from './MapTypes.ts';

export const MAP_CARD_WIDTH = spatial.MAP_CARD_WIDTH;
export const MAP_CARD_HEIGHT = spatial.MAP_CARD_HEIGHT;
export const OVERVIEW_SCALE_THRESHOLD = spatial.OVERVIEW_SCALE_THRESHOLD;
export const MIN_MAP_SCALE = spatial.MIN_MAP_SCALE;
export const MAX_MAP_SCALE = spatial.MAX_MAP_SCALE;
export const RegionIndex = spatial.RegionIndex;
export const queryVisibleLayoutNodes = spatial.queryVisibleLayoutNodes;
export const buildBezierEdgeCurve = mapGeometry.buildBezierEdgeCurve;
export const buildAllEdgeCurves = mapGeometry.buildAllEdgeCurves;
export const computeLineageHighlightSet = mapGeometry.computeLineageHighlightSet;
export const computeFitViewport = mapGeometry.computeFitViewport;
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
  readonly a: mapTypes.MapPosition;
  readonly b: mapTypes.MapPosition;
  readonly width: number;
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
  readonly desired: mapTypes.MapPosition;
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
 * @returns 带树深度与波次序号的有序条目列表。
 */
function buildDfsTreeOrder(input: {
  readonly sortedNodes: readonly mapTypes.SessionMapNode[];
}): readonly { readonly node: mapTypes.SessionMapNode; readonly depth: number; readonly wave: number }[] {
  const waveIndexByGroup = new Map<string, number>();
  const nodeById = new Map<string, mapTypes.SessionMapNode>();
  for (const node of input.sortedNodes) {
    nodeById.set(node.id, node);
    if (!waveIndexByGroup.has(node.concurrentGroup)) {
      waveIndexByGroup.set(node.concurrentGroup, waveIndexByGroup.size);
    }
  }

  const childrenByParent = new Map<string, mapTypes.SessionMapNode[]>();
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

  const visited = new Set<string>();
  const ordered: Array<{ readonly node: mapTypes.SessionMapNode; readonly depth: number; readonly wave: number }> = [];

  const visitSubtree = (args: { readonly cur: mapTypes.SessionMapNode; readonly depth: number }): void => {
    if (visited.has(args.cur.id)) return;

    visited.add(args.cur.id);
    let wave = waveIndexByGroup.get(args.cur.concurrentGroup);
    if (wave === undefined) {
      wave = 0;
    }
    ordered.push({ node: args.cur, depth: args.depth, wave });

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
 * @param input 会话节点数组与按会话 ID 索引的手动坐标映射表。
 * @returns 排版后节点列表、按 ID 映射表与空间索引实例。
 */
export function computeMapLayout(input: {
  readonly nodes: readonly mapTypes.SessionMapNode[];
  readonly savedPositions: Readonly<Record<string, mapTypes.MapPosition>>;
}): {
  readonly layoutNodes: readonly mapTypes.MapLayoutNode[];
  readonly byId: ReadonlyMap<string, mapTypes.MapLayoutNode>;
  readonly spatialIndex: spatial.RegionIndex;
} {
  const sortedNodes = [...input.nodes].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  });

  const dfsEntries = buildDfsTreeOrder({ sortedNodes });
  const occupied = new spatial.RegionIndex();
  const layoutNodes: mapTypes.MapLayoutNode[] = [];
  const byId = new Map<string, mapTypes.MapLayoutNode>();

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
    let finalPos: mapTypes.MapPosition = natPos;
    if (hasSaved && saved !== undefined) {
      finalPos = { x: Math.round(saved.x), y: Math.round(saved.y) };
    }
    if (!hasSaved) {
      finalPos = resolveCollisionFreePosition({ desired: natPos, occupied });
    }

    const laidOut: mapTypes.MapLayoutNode = {
      node: entry.node,
      position: finalPos,
      naturalPosition: natPos,
      waveIndex: entry.wave,
      laneIndex: entry.depth,
      width: MAP_CARD_WIDTH,
      height: MAP_CARD_HEIGHT,
      isManuallyMoved: hasSaved,
    };
    occupied.set({ item: laidOut });
    layoutNodes.push(laidOut);
    byId.set(entry.node.id, laidOut);
  }

  return { layoutNodes, byId, spatialIndex: occupied };
}
