/**
 * 积木 AI 右侧思考图 Obsidian 径向星图排版引擎（归位 web/shared/session-map/）：
 * 1. 与左侧纯会话区强制保持 2 倍以上卡片宽度隔离带，互不粘连；
 * 2. 以每个「中心主题」为局部星心，一级子主题 360° 径向发散、二三级约束/执行分支沿父角扇形外扩，
 *    并通过带大净距的径向推斥彻底消除卡片挤压；
 * 3. 整体纵向对齐左侧最新一条真实对话，支持默认视野同时看清最新对话与右侧知识星图；
 * 4. 调用方：web/shared/session-map/MapLayout.ts。
 */
import type * as mapTypes from '../../types/MapTypes.ts';
import * as spatial from './MapSpatialIndex.ts';

/** 左右两区之间的最小水平隔离宽度（超过 2 倍卡片宽度 592px）。 */
export const THINKING_ZONE_GAP_X = spatial.MAP_CARD_WIDTH * 2 + 28;

/** 右侧相邻中心主题星图集群之间的水平间距（像素）。 */
const CLUSTER_GAP_X = 240;

/** 右侧相邻中心主题星图集群行之间的垂直间距（像素）。 */
const CLUSTER_GAP_Y = 220;

/** 思考图卡片之间额外保留的呼吸水平净距（像素）。 */
const CARD_CLEARANCE_X = 44;

/** 思考图卡片之间额外保留的呼吸垂直净距（像素）。 */
const CARD_CLEARANCE_Y = 36;

/** 思考图最小安全顶部边距（像素）。 */
const ZONE_TOP_MARGIN = 84;

/** 单行最多排列的星图集群数量。 */
const MAX_CLUSTERS_PER_ROW = 2;

/** 径向防重叠推斥最大迭代轮次与单步推斥像素。 */
const REPULSE_MAX_STEPS = 24;
const REPULSE_STEP_PX = 36;

/** 局部星图节点定位记录。 */
interface LocalStarNode {
  /** 思考图节点数据。 */
  readonly node: mapTypes.SessionMapNode;
  /** 在当前中心主题局部坐标系下的 X。 */
  x: number;
  /** 在当前中心主题局部坐标系下的 Y。 */
  y: number;
  /** 相对局部原点（0,0）的发散方向角（弧度）。 */
  readonly angle: number;
}

/** 局部集群外包框与放置偏移。 */
interface PlacedCluster {
  /** 集群内局部排版节点列表。 */
  readonly items: readonly LocalStarNode[];
  /** 局部最左 X。 */
  readonly minX: number;
  /** 局部最上 Y。 */
  readonly minY: number;
  /** 整体放置后的左上角世界坐标 X。 */
  readonly worldOriginX: number;
  /** 整体放置后的左上角世界坐标 Y。 */
  readonly worldOriginY: number;
}

/**
 * 在单个中心主题集群内执行 Obsidian 径向星图排布并做宽松避碰外推。
 * @param input 中心主题根节点与内部父子邻接映射。
 * @returns 带局部包围盒的局部排版节点集合。
 */
function buildRadialCluster(input: {
  /** 当前中心主题根节点。 */
  readonly root: mapTypes.SessionMapNode;
  /** 仅限思考节点内部的父子邻接表。 */
  readonly childrenByParent: ReadonlyMap<string, readonly mapTypes.SessionMapNode[]>;
  /** 防止异常环路重复访问的全局已访问集合。 */
  readonly visited: Set<string>;
}): {
  /** 集群内所有思考节点（含局部坐标）。 */
  readonly items: readonly LocalStarNode[];
  /** 局部外包框最左 X。 */
  readonly minX: number;
  /** 局部外包框最上 Y。 */
  readonly minY: number;
  /** 局部外包框总宽度。 */
  readonly width: number;
  /** 局部外包框总高度。 */
  readonly height: number;
} {

  //==========================================================
  //  1. 广度优先按树深生成径向（Depth 1）与扇形外扩（Depth >= 2）坐标
  //==========================================================
  const items: LocalStarNode[] = [];
  if (input.visited.has(input.root.id)) {
    return { items, minX: 0, minY: 0, width: spatial.MAP_CARD_WIDTH, height: spatial.MAP_CARD_HEIGHT };
  }
  input.visited.add(input.root.id);
  const rootItem: LocalStarNode = { node: input.root, x: 0, y: 0, angle: 0 };
  items.push(rootItem);

  const queue: Array<{ readonly parent: LocalStarNode; readonly depth: number }> = [
    { parent: rootItem, depth: 0 },
  ];

  while (queue.length > 0) {
    const front = queue.shift();
    if (front === undefined) {
      continue;
    }
    const rawKids = input.childrenByParent.get(front.parent.node.id);
    if (rawKids === undefined || rawKids.length === 0) {
      continue;
    }
    const kids = rawKids.filter((kid) => !input.visited.has(kid.id));
    if (kids.length === 0) {
      continue;
    }

    const nextDepth = front.depth + 1;
    const count = kids.length;
    const rx = Math.max(380, Math.ceil((count * (spatial.MAP_CARD_WIDTH + 60)) / (2 * Math.PI)));
    const ry = Math.max(240, Math.ceil((count * (spatial.MAP_CARD_HEIGHT + 60)) / (2 * Math.PI)));
    const fanSpan = Math.max(1.05, Math.min(1.65, (count - 1) * 0.85));

    for (let idx = 0; idx < count; idx += 1) {
      const child = kids[idx];
      if (child === undefined) {
        continue;
      }
      input.visited.add(child.id);

      let childAngle = front.parent.angle;
      let nextX = front.parent.x;
      let nextY = front.parent.y;

      if (nextDepth === 1) {
        if (count === 1) {
          childAngle = 0;
        }
        if (count === 2) {
          if (idx === 0) {
            childAngle = -0.38 * Math.PI;
          }
          if (idx !== 0) {
            childAngle = 0.38 * Math.PI;
          }
        }
        if (count >= 3) {
          childAngle = -Math.PI / 2 + (idx / count) * 2 * Math.PI;
        }
        nextX = Math.round(rx * Math.cos(childAngle));
        nextY = Math.round(ry * Math.sin(childAngle));
      }

      if (nextDepth >= 2) {
        if (count > 1) {
          childAngle = front.parent.angle - fanSpan / 2 + (idx / (count - 1)) * fanSpan;
        }
        nextX = Math.round(front.parent.x + 360 * Math.cos(childAngle));
        nextY = Math.round(front.parent.y + 230 * Math.sin(childAngle));
      }

      const placed: LocalStarNode = { node: child, x: nextX, y: nextY, angle: childAngle };
      items.push(placed);
      queue.push({ parent: placed, depth: nextDepth });
    }
  }

  //==========================================================
  //  2. 执行带大净距的径向避碰外推，彻底消除集群内部拥挤
  //==========================================================
  const clearW = spatial.MAP_CARD_WIDTH + CARD_CLEARANCE_X;
  const clearH = spatial.MAP_CARD_HEIGHT + CARD_CLEARANCE_Y;

  for (let round = 0; round < REPULSE_MAX_STEPS; round += 1) {
    let moved = false;
    for (let i = 0; i < items.length; i += 1) {
      const a = items[i];
      if (a === undefined) {
        continue;
      }
      for (let j = i + 1; j < items.length; j += 1) {
        const b = items[j];
        if (b === undefined) {
          continue;
        }
        const overlaps =
          a.x < b.x + clearW && a.x + clearW > b.x && a.y < b.y + clearH && a.y + clearH > b.y;
        if (!overlaps) {
          continue;
        }
        let dirX = b.x - a.x;
        let dirY = b.y - a.y;
        if (Math.hypot(dirX, dirY) <= 0.001) {
          dirX = Math.cos(b.angle);
          dirY = Math.sin(b.angle);
        }
        const len = Math.hypot(dirX, dirY);
        let ux = 1;
        let uy = 0.35;
        if (len > 0.001) {
          ux = dirX / len;
          uy = dirY / len;
        }
        b.x = Math.round(b.x + ux * REPULSE_STEP_PX);
        b.y = Math.round(b.y + uy * REPULSE_STEP_PX);
        moved = true;
      }
    }
    if (!moved) {
      break;
    }
  }

  //==========================================================
  //  3. 计算集群局部外包框供多集群矩阵排布使用
  //==========================================================
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, item.x + spatial.MAP_CARD_WIDTH);
    maxY = Math.max(maxY, item.y + spatial.MAP_CARD_HEIGHT);
  }
  return {
    items,
    minX,
    minY,
    width: Math.max(spatial.MAP_CARD_WIDTH, maxX - minX),
    height: Math.max(spatial.MAP_CARD_HEIGHT, maxY - minY),
  };
}

/**
 * 排布右侧全部思考图中心主题星图，确保与左侧会话区留出超 2 倍卡宽并纵向对齐最新对话。
 * 调用方：web/shared/session-map/MapLayout.ts。
 * @param input 思考节点列表、右侧起点 X、目标对齐中心 Y、手动坐标及空间索引。
 * @returns 排版后的右侧思考节点数组。
 */
export function layoutThinkingZone(input: {
  /** 右侧全部思考图节点（kind === 'thinking'）。 */
  readonly thinkingNodes: readonly mapTypes.SessionMapNode[];
  /** 隔离带右侧起点的世界横坐标 X。 */
  readonly startX: number;
  /** 期望与右侧知识星图中心对齐的世界纵坐标 Y。 */
  readonly anchorCenterY: number;
  /** 已保存或拖拽中的手动坐标覆盖表。 */
  readonly savedPositions: Readonly<Record<string, mapTypes.MapPosition>>;
  /** 全局空间网格索引（用于登记思考节点以便视口裁剪）。 */
  readonly occupied: spatial.RegionIndex;
}): readonly mapTypes.MapLayoutNode[] {
  if (input.thinkingNodes.length === 0) return [];

  //==========================================================
  //  1. 按思考节点内部血缘构建中心主题根节点清单与子列表
  //==========================================================
  const nodeById = new Map<string, mapTypes.SessionMapNode>();
  for (const node of input.thinkingNodes) {
    nodeById.set(node.id, node);
  }

  const childrenByParent = new Map<string, mapTypes.SessionMapNode[]>();
  const roots: mapTypes.SessionMapNode[] = [];
  for (const node of input.thinkingNodes) {
    const pId = node.forkFromSessionId;
    if (pId !== null && pId !== node.id && nodeById.has(pId)) {
      let bucket = childrenByParent.get(pId);
      if (bucket === undefined) {
        bucket = [];
        childrenByParent.set(pId, bucket);
      }
      bucket.push(node);
      continue;
    }
    roots.push(node);
  }

  const sortOrderAsc = (a: mapTypes.SessionMapNode, b: mapTypes.SessionMapNode): number => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  };
  roots.sort(sortOrderAsc);
  for (const list of childrenByParent.values()) {
    list.sort(sortOrderAsc);
  }

  //==========================================================
  //  2. 为每个中心主题生成独立星图并按每行最多 2 个集群平铺
  //==========================================================
  const visited = new Set<string>();
  const clusters: ReturnType<typeof buildRadialCluster>[] = [];
  for (const root of roots) {
    if (!visited.has(root.id)) {
      clusters.push(buildRadialCluster({ root, childrenByParent, visited }));
    }
  }
  for (const extra of input.thinkingNodes) {
    if (!visited.has(extra.id)) {
      clusters.push(buildRadialCluster({ root: extra, childrenByParent, visited }));
    }
  }

  const placedClusters: PlacedCluster[] = [];
  let cursorX = input.startX;
  let cursorY = ZONE_TOP_MARGIN;
  let rowMaxBottom = ZONE_TOP_MARGIN;
  let colInRow = 0;

  let totalMinY = Number.POSITIVE_INFINITY;
  let totalMaxY = Number.NEGATIVE_INFINITY;

  for (const cl of clusters) {
    if (cl.items.length === 0) {
      continue;
    }
    if (colInRow >= MAX_CLUSTERS_PER_ROW) {
      cursorX = input.startX;
      cursorY = rowMaxBottom + CLUSTER_GAP_Y;
      colInRow = 0;
    }
    placedClusters.push({
      items: cl.items,
      minX: cl.minX,
      minY: cl.minY,
      worldOriginX: cursorX,
      worldOriginY: cursorY,
    });
    totalMinY = Math.min(totalMinY, cursorY);
    totalMaxY = Math.max(totalMaxY, cursorY + cl.height);
    rowMaxBottom = Math.max(rowMaxBottom, cursorY + cl.height);
    cursorX += cl.width + CLUSTER_GAP_X;
    colInRow += 1;
  }

  //==========================================================
  //  3. 整体纵向居中对齐最新对话、融合手动拖拽坐标并写入空间网格
  //==========================================================
  const desiredTop = input.anchorCenterY - Math.round((totalMaxY - totalMinY) * 0.58);
  let safeDeltaY = ZONE_TOP_MARGIN - totalMinY;
  if (Number.isFinite(desiredTop)) {
    safeDeltaY = Math.max(ZONE_TOP_MARGIN - totalMinY, desiredTop - totalMinY);
  }

  const result: mapTypes.MapLayoutNode[] = [];
  for (const cl of placedClusters) {
    const shiftX = cl.worldOriginX - cl.minX;
    const shiftY = cl.worldOriginY - cl.minY + safeDeltaY;

    for (const item of cl.items) {
      let finalPos: mapTypes.MapPosition = {
        x: Math.round(item.x + shiftX),
        y: Math.round(item.y + shiftY),
      };
      const saved = input.savedPositions[item.node.id];
      if (saved !== undefined && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        finalPos = { x: Math.round(saved.x), y: Math.round(saved.y) };
      }

      const laidOut: mapTypes.MapLayoutNode = {
        node: item.node,
        position: finalPos,
        width: spatial.MAP_CARD_WIDTH,
        height: spatial.MAP_CARD_HEIGHT,
      };
      input.occupied.set({ item: laidOut });
      result.push(laidOut);
    }
  }
  return result;
}
