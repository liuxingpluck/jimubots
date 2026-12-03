/**
 * 积木 AI 会话地图并发泳道排版引擎：
 * 1. 按时间波次从左向右排列，同波次并发 N 条 20 位会话垂直展开为平行泳道；
 * 2. 带 forkFromSessionId 的分叉会话紧贴父节点右侧衍生分支并自动避碰；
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

/** 相邻时间波次列间距（像素）。 */
const WAVE_GAP_X = 96;

/** 同波次垂直泳道间距（像素）。 */
const LANE_GAP_Y = 38;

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

  while (guard < 60) {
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
      const bottom = hit.position.y + MAP_CARD_HEIGHT + LANE_GAP_Y;
      if (bottom > maxBottom) {
        maxBottom = bottom;
      }
    }
    candY = maxBottom;
  }
  return { x: candX, y: candY };
}

/**
 * 计算积木原生并发泳道布局、分叉派生位置、手动覆盖坐标与空间网格避碰。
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
  const sorted = [...input.nodes].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  });

  const waveIndexByGroup = new Map<string, number>();
  const laneCountByWave = new Map<number, number>();
  const forkCountByParent = new Map<string, number>();
  const naturalById = new Map<
    string,
    { readonly pos: mapTypes.MapPosition; readonly wave: number; readonly lane: number }
  >();

  for (const node of sorted) {
    let waveIdx = waveIndexByGroup.get(node.concurrentGroup);
    if (waveIdx === undefined) {
      waveIdx = waveIndexByGroup.size;
      waveIndexByGroup.set(node.concurrentGroup, waveIdx);
    }
    let laneIdx = laneCountByWave.get(waveIdx);
    if (laneIdx === undefined) {
      laneIdx = 0;
    }

    let natX = START_X + waveIdx * (MAP_CARD_WIDTH + WAVE_GAP_X);
    let natY = START_Y + laneIdx * (MAP_CARD_HEIGHT + LANE_GAP_Y);

    let parentNatural;
    if (node.forkFromSessionId !== null) {
      parentNatural = naturalById.get(node.forkFromSessionId);
    }
    if (parentNatural !== undefined && node.forkFromSessionId !== null) {
      let childOrdinal = forkCountByParent.get(node.forkFromSessionId);
      if (childOrdinal === undefined) {
        childOrdinal = 0;
      }
      forkCountByParent.set(node.forkFromSessionId, childOrdinal + 1);
      natX = Math.max(natX, parentNatural.pos.x + MAP_CARD_WIDTH + WAVE_GAP_X);
      natY = parentNatural.pos.y + childOrdinal * (MAP_CARD_HEIGHT + LANE_GAP_Y);
    }
    if (parentNatural === undefined) {
      laneCountByWave.set(waveIdx, laneIdx + 1);
    }

    naturalById.set(node.id, {
      pos: { x: Math.round(natX), y: Math.round(natY) },
      wave: waveIdx,
      lane: laneIdx,
    });
  }

  const occupied = new spatial.RegionIndex();
  const layoutNodes: mapTypes.MapLayoutNode[] = [];
  const byId = new Map<string, mapTypes.MapLayoutNode>();

  for (const node of sorted) {
    const nat = naturalById.get(node.id);
    if (nat === undefined) {
      continue;
    }
    const saved = input.savedPositions[node.id];
    const hasSaved = saved !== undefined && Number.isFinite(saved.x) && Number.isFinite(saved.y);
    let finalPos: mapTypes.MapPosition = { x: nat.pos.x, y: nat.pos.y };
    if (hasSaved && saved !== undefined) {
      finalPos = { x: Math.round(saved.x), y: Math.round(saved.y) };
    }
    if (!hasSaved) {
      finalPos = resolveCollisionFreePosition({ desired: finalPos, occupied });
    }

    const laidOut: mapTypes.MapLayoutNode = {
      node,
      position: finalPos,
      naturalPosition: nat.pos,
      waveIndex: nat.wave,
      laneIndex: nat.lane,
      width: MAP_CARD_WIDTH,
      height: MAP_CARD_HEIGHT,
      isManuallyMoved: hasSaved,
    };
    occupied.set({ item: laidOut });
    layoutNodes.push(laidOut);
    byId.set(node.id, laidOut);
  }

  return { layoutNodes, byId, spatialIndex: occupied };
}
