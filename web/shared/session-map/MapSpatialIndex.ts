/**
 * 积木 AI 会话地图 400x400 世界网格空间哈希索引（归位 web/shared/session-map/）：
 * 1. 实现视口外扩 360px 裁剪可见节点与高速卡片避碰查询；
 * 2. 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 */
import type * as mapTypes from '../../types/MapTypes.ts';
import * as mapGeometry from './MapGeometry.ts';

/** 卡片固定宽度（像素）。 */
export const MAP_CARD_WIDTH = 296;

/** 卡片固定高度（像素）。 */
export const MAP_CARD_HEIGHT = 176;

/** 缩放低于该倍率时切入紧凑概览 LOD 模式。 */
export const OVERVIEW_SCALE_THRESHOLD = 0.58;

/** 视口裁剪外扩缓冲区（屏幕像素）。 */
const VIEWPORT_PAD_PX = 360;

/** 空间哈希网格单元格边长（世界坐标像素）。 */
const GRID_CELL_SIZE = 400;

/** 画布允许最小缩放倍率透传。 */
export const MIN_MAP_SCALE = mapGeometry.MIN_MAP_SCALE;

/** 画布允许最大缩放倍率透传。 */
export const MAX_MAP_SCALE = mapGeometry.MAX_MAP_SCALE;

/**
 * 二维世界空间哈希网格索引（加速视口可见裁剪与布局避碰）。
 */
export class RegionIndex {
  /** 空间哈希网格单格边长（像素）。 */
  private readonly cellSize: number;
  /** 卡片固定宽度（像素）。 */
  private readonly width: number;
  /** 卡片固定高度（像素）。 */
  private readonly height: number;
  /** 网格坐标键到落入节点 ID 集合的映射。 */
  private readonly cells = new Map<string, Set<string>>();
  /** 节点 ID 到其所占网格键列表的反查索引。 */
  private readonly keysById = new Map<string, string[]>();
  /** 节点 ID 到完整排版节点的映射表。 */
  private readonly items = new Map<string, mapTypes.MapLayoutNode>();

  /**
   * 构造空间网格索引实例。
   * @param input 可选单元格尺寸与卡片宽高。
   */
  constructor(input?: {
    /** 可选网格单元边长（默认 400）。 */
    readonly cellSize?: number;
    /** 可选卡片固定宽度（默认 296）。 */
    readonly width?: number;
    /** 可选卡片固定高度（默认 176）。 */
    readonly height?: number;
  }) {
    let cellSize = GRID_CELL_SIZE;
    let width = MAP_CARD_WIDTH;
    let height = MAP_CARD_HEIGHT;
    if (input !== undefined && input.cellSize !== undefined) {
      cellSize = input.cellSize;
    }
    if (input !== undefined && input.width !== undefined) {
      width = input.width;
    }
    if (input !== undefined && input.height !== undefined) {
      height = input.height;
    }
    this.cellSize = cellSize;
    this.width = width;
    this.height = height;
  }

  /**
   * 计算给定世界矩形覆盖的所有网格坐标键列表。
   * @param input 世界矩形边界框。
   * @returns 网格坐标键名数组。
   */
  private getCellKeys(input: {
    /** 待计算覆盖网格的轴对齐世界矩形。 */
    readonly bounds: mapTypes.MapBounds;
  }): string[] {
    const left = Math.floor(input.bounds.left / this.cellSize);
    const right = Math.floor(input.bounds.right / this.cellSize);
    const top = Math.floor(input.bounds.top / this.cellSize);
    const bottom = Math.floor(input.bounds.bottom / this.cellSize);
    const valid =
      Number.isSafeInteger(left)
      && Number.isSafeInteger(right)
      && Number.isSafeInteger(top)
      && Number.isSafeInteger(bottom);
    if (!valid || (right - left + 1) * (bottom - top + 1) > 65536) return [];

    const keys: string[] = [];
    for (let x = left; x <= right; x += 1) {
      for (let y = top; y <= bottom; y += 1) {
        keys.push(`${String(x)},${String(y)}`);
      }
    }
    return keys;
  }

  /**
   * 写入或更新节点在空间网格中的索引记录。
   * @param input 排版后的地图节点对象。
   */
  set(input: {
    /** 待登记或更新的排版节点。 */
    readonly item: mapTypes.MapLayoutNode;
  }): void {
    const item = input.item;
    this.delete({ id: item.node.id });
    const { x, y } = item.position;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    const keys = this.getCellKeys({
      bounds: { left: x, right: x + this.width, top: y, bottom: y + this.height },
    });
    for (const key of keys) {
      let bucket = this.cells.get(key);
      if (bucket === undefined) {
        bucket = new Set<string>();
        this.cells.set(key, bucket);
      }
      bucket.add(item.node.id);
    }
    this.keysById.set(item.node.id, keys);
    this.items.set(item.node.id, item);
  }

  /**
   * 从空间网格索引移除指定节点。
   * @param input 待移除节点 ID。
   */
  delete(input: {
    /** 待移除节点 ID。 */
    readonly id: string;
  }): void {
    const prevKeys = this.keysById.get(input.id);
    if (prevKeys !== undefined) {
      for (const key of prevKeys) {
        const cell = this.cells.get(key);
        if (cell !== undefined) {
          cell.delete(input.id);
          if (cell.size === 0) {
            this.cells.delete(key);
          }
        }
      }
    }
    this.keysById.delete(input.id);
    this.items.delete(input.id);
  }

  /**
   * 查询与指定世界边界框相交的所有节点列表。
   * @param input 目标世界矩形边界框。
   * @returns 命中的排版节点数组。
   */
  query(input: {
    /** 查询窗口的世界坐标边界框。 */
    readonly bounds: mapTypes.MapBounds;
  }): mapTypes.MapLayoutNode[] {
    const seen = new Set<string>();
    const found: mapTypes.MapLayoutNode[] = [];
    const bounds = input.bounds;
    for (const key of this.getCellKeys({ bounds })) {
      const bucket = this.cells.get(key);
      if (bucket === undefined) {
        continue;
      }
      for (const id of bucket) {
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        const item = this.items.get(id);
        if (item === undefined) {
          continue;
        }
        const { x, y } = item.position;
        if (x + this.width < bounds.left || x > bounds.right || y + this.height < bounds.top || y > bounds.bottom) {
          continue;
        }
        found.push(item);
      }
    }
    return found;
  }
}

/**
 * 依据空间网格索引裁剪当前视口外扩 360px 内的可见卡片节点。
 * 调用方：web/shared/session-map/MapLayout.ts、SessionMapCanvas.tsx。
 * @param input 空间网格索引、当前视口坐标缩放及画布容器像素宽高。
 * @returns 处于可见缓冲窗口内的节点集合。
 */
export function queryVisibleLayoutNodes(input: {
  /** 已构建完成的空间网格索引。 */
  readonly spatialIndex: RegionIndex;
  /** 当前画布视口镜头状态。 */
  readonly viewport: mapTypes.MapViewport;
  /** 画布容器像素宽度。 */
  readonly containerWidth: number;
  /** 画布容器像素高度。 */
  readonly containerHeight: number;
}): readonly mapTypes.MapLayoutNode[] {
  const safeScale = Math.max(MIN_MAP_SCALE, input.viewport.scale);
  const padWorld = VIEWPORT_PAD_PX / safeScale;
  const worldLeft = (0 - input.viewport.x) / safeScale - padWorld;
  const worldTop = (0 - input.viewport.y) / safeScale - padWorld;
  const worldRight = (Math.max(400, input.containerWidth) - input.viewport.x) / safeScale + padWorld;
  const worldBottom = (Math.max(300, input.containerHeight) - input.viewport.y) / safeScale + padWorld;
  return input.spatialIndex.query({
    bounds: { left: worldLeft, right: worldRight, top: worldTop, bottom: worldBottom },
  });
}
