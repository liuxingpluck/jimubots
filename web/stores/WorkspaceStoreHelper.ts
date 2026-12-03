/**
 * 积木 AI 工作区视图辅助模块：
 * 持久化工作区列表选中项与各工作区手动拖拽节点坐标、缩放计算与错误文本提取。
 */
import type * as types from '../core/Types.ts';
import * as mapSpatial from '../plugins/session-map/MapSpatialIndex.ts';
import type * as mapTypes from '../plugins/session-map/MapTypes.ts';

/** 工作区 Zustand 状态切片契约。 */
export interface WorkspaceStoreState {
  readonly workspaces: readonly types.WorkspaceSummary[];                               /** 工作区摘要列表 */
  readonly selectedWorkspaceId: string;                                                 /** 当前选中工作区 ID */
  readonly loadingWorkspaces: boolean;                                                  /** 是否正在加载列表 */
  readonly workspaceError: string;                                                      /** 列表错误提示 */
  readonly mapSnapshot: types.WorkspaceSessionMapSnapshot | undefined;                  /** 当前工作区地图快照 */
  readonly loadingMap: boolean;                                                         /** 是否正在拉取地图 */
  readonly mapError: string;                                                            /** 地图错误提示 */
  readonly viewport: mapTypes.MapViewport;                                              /** 二维画布视口镜头 */
  readonly viewportInitializedWsId: string;                                             /** 已初始适配的工作区 */
  readonly selectedNodeId: string;                                                      /** 当前选中节点 ID */
  readonly stateFilter: mapTypes.MapStateFilter;                                        /** 状态筛选器 */
  readonly searchKeyword: string;                                                       /** 搜索关键词 */
  readonly manualPositionsByWs: Readonly<
    Record<string, Readonly<Record<string, mapTypes.MapPosition>>>
  >;                                                                                    /** 按工作区持久化坐标 */
  readonly filesDrawerOpen: boolean;                                                    /** 文件抽屉开关 */
  readonly filesPath: string;                                                           /** 当前浏览相对路径 */
  readonly filesEntries: readonly types.WorkspaceFileEntry[];                           /** 当前目录条目列表 */
  readonly filesTruncated: boolean;                                                     /** 条目是否截断 */
  readonly loadingFiles: boolean;                                                       /** 是否正在拉取文件 */
  readonly filesError: string;                                                          /** 文件清单报错 */
  readonly loadWorkspaces: (input?: { readonly silent?: boolean }) => Promise<string>;  /** 刷新工作区列表 */
  readonly selectWorkspace: (input: { readonly workspaceId: string }) => void;          /** 切换工作区 */
  readonly createWorkspace: (input: types.CreateWorkspaceInput) => Promise<types.WorkspaceSummary>;
  readonly loadWorkspaceMap: (input: {
    readonly workspaceId: string;
    readonly silent?: boolean;
  }) => Promise<void>;                                                                  /** 加载树形会话地图 */
  readonly startOrForkSession: (
    input: types.StartWorkspaceSessionInput,
  ) => Promise<types.WorkspaceSessionStartResult>;                                      /** 发起或分叉会话 */
  readonly openFilesDrawer: () => void;                                                 /** 打开文件抽屉 */
  readonly closeFilesDrawer: () => void;                                                /** 关闭文件抽屉 */
  readonly loadWorkspaceFiles: (input: {
    readonly workspaceId: string;
    readonly subPath?: string;
    readonly silent?: boolean;
  }) => Promise<void>;                                                                  /** 加载相对文件清单 */
  readonly setViewport: (input: { readonly viewport: mapTypes.MapViewport }) => void;   /** 更新画布视口 */
  readonly markViewportInitialized: (input: { readonly workspaceId: string }) => void;  /** 标记镜头已适配 */
  readonly zoomAtPoint: (input: {
    readonly nextScale: number;
    readonly anchorX: number;
    readonly anchorY: number;
  }) => void;                                                                           /** 按锚点缩放 */
  readonly selectNode: (input: { readonly sessionId: string }) => void;                 /** 选中或清空节点 */
  readonly setStateFilter: (input: { readonly filter: mapTypes.MapStateFilter }) => void;
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  readonly setNodeManualPosition: (input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly position: mapTypes.MapPosition;
  }) => void;                                                                           /** 保存拖拽坐标 */
  readonly resetManualPositions: (input: { readonly workspaceId: string }) => void;     /** 重置自动布局 */
}

/** localStorage 存储工作区手动拖拽坐标的键名。 */
const WS_MAP_POSITIONS_KEY = 'jimubots.workspace-map.positions.v1';

/** localStorage 记录上次选中工作区 ID 的键名。 */
const SELECTED_WORKSPACE_KEY = 'jimubots.web.selectedWorkspace';

/** 防止原型污染的保留键名集合。 */
const RESERVED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 提取未知异常的可读中文或字符串描述。
 * @param input 异常对象。
 * @returns 可读文本。
 */
export function readWorkspaceErrorText(input: { readonly err: unknown }): string {
  if (input.err instanceof Error) return input.err.message;

  return String(input.err);
}

/**
 * 从 localStorage 安全恢复上次选中的工作区编号。
 * @returns 上次保存的工作区编号（缺省空串）。
 */
export function readSavedWorkspaceId(): string {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return '';

    const saved = window.localStorage.getItem(SELECTED_WORKSPACE_KEY);
    if (saved !== null) return saved.trim();

    return '';
  } catch {
    return '';
  }
}

/**
 * 将选中的工作区编号写入浏览器 localStorage。
 * @param input 工作区编号。
 */
export function persistSavedWorkspaceId(input: { readonly workspaceId: string }): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;

    window.localStorage.setItem(SELECTED_WORKSPACE_KEY, input.workspaceId);
  } catch {
    return;
  }
}

/**
 * 从 localStorage 安全恢复按 workspaceId 分组的手动节点坐标表。
 * @returns 坐标映射字典。
 */
export function loadWorkspacePositionsFromStorage(): Readonly<
  Record<string, Readonly<Record<string, mapTypes.MapPosition>>>
> {
  try {
    if (typeof window === 'undefined') return {};

    const raw = window.localStorage.getItem(WS_MAP_POSITIONS_KEY);
    if (raw === null || raw.trim().length === 0) return {};

    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

    const out: Record<string, Record<string, mapTypes.MapPosition>> = {};
    for (const [wsId, wsMap] of Object.entries(parsed as Record<string, unknown>)) {
      if (RESERVED_PROTO_KEYS.has(wsId)) {
        continue;
      }
      if (typeof wsMap !== 'object' || wsMap === null || Array.isArray(wsMap)) {
        continue;
      }
      const cleanWs: Record<string, mapTypes.MapPosition> = {};
      for (const [sid, rawPos] of Object.entries(wsMap as Record<string, unknown>)) {
        if (RESERVED_PROTO_KEYS.has(sid)) {
          continue;
        }
        if (typeof rawPos !== 'object' || rawPos === null || Array.isArray(rawPos)) {
          continue;
        }
        const posObj = rawPos as { readonly x?: unknown; readonly y?: unknown };
        if (typeof posObj.x === 'number' && typeof posObj.y === 'number') {
          if (Number.isFinite(posObj.x) && Number.isFinite(posObj.y)) {
            cleanWs[sid] = { x: Math.round(posObj.x), y: Math.round(posObj.y) };
          }
        }
      }
      out[wsId] = cleanWs;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 将工作区手动节点坐标表写入浏览器 localStorage。
 * @param input 按 workspaceId 分组的坐标字典。
 */
export function persistWorkspacePositionsToStorage(input: {
  readonly data: Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>>;
}): void {
  try {
    if (typeof window === 'undefined') return;

    window.localStorage.setItem(WS_MAP_POSITIONS_KEY, JSON.stringify(input.data));
  } catch {
    return;
  }
}

/**
 * 以锚点坐标为中心计算缩放后的新视口状态（缩放倍率钳位至允许区间）。
 * @param input 原视口、目标缩放倍率与锚点像素坐标。
 * @returns 新视口状态（若倍率未变返回 undefined）。
 */
export function computeZoomedViewport(input: {
  readonly prev: mapTypes.MapViewport;
  readonly nextScale: number;
  readonly anchorX: number;
  readonly anchorY: number;
}): mapTypes.MapViewport | undefined {
  const clamped = Math.max(
    mapSpatial.MIN_MAP_SCALE,
    Math.min(mapSpatial.MAX_MAP_SCALE, Number(input.nextScale.toFixed(3))),
  );
  if (clamped === input.prev.scale) return undefined;

  const worldX = (input.anchorX - input.prev.x) / input.prev.scale;
  const worldY = (input.anchorY - input.prev.y) / input.prev.scale;
  return {
    x: Math.round(input.anchorX - worldX * clamped),
    y: Math.round(input.anchorY - worldY * clamped),
    scale: clamped,
  };
}

/**
 * 更新并持久化单个工作区下指定节点的手动覆盖坐标。
 * @param input 原坐标映射表、工作区 ID、会话 ID 与新坐标。
 * @returns 更新后的全量坐标映射表。
 */
export function updateWorkspacePositionMap(input: {
  readonly prevAll: Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>>;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly position: mapTypes.MapPosition;
}): Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>> {
  let prevWs: Readonly<Record<string, mapTypes.MapPosition>> = {};
  const found = input.prevAll[input.workspaceId];
  if (found !== undefined) {
    prevWs = found;
  }
  const nextWs: Record<string, mapTypes.MapPosition> = {
    ...prevWs,
    [input.sessionId]: { x: Math.round(input.position.x), y: Math.round(input.position.y) },
  };
  const nextAll = { ...input.prevAll, [input.workspaceId]: nextWs };
  persistWorkspacePositionsToStorage({ data: nextAll });
  return nextAll;
}

/**
 * 清除指定工作区的手动覆盖坐标并回写持久化存储。
 * @param input 原坐标映射表与目标工作区 ID。
 * @returns 清理后的全量坐标映射表。
 */
export function clearWorkspacePositionMap(input: {
  readonly prevAll: Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>>;
  readonly workspaceId: string;
}): Readonly<Record<string, Readonly<Record<string, mapTypes.MapPosition>>>> {
  const nextAll: Record<string, Readonly<Record<string, mapTypes.MapPosition>>> = {};
  for (const [k, v] of Object.entries(input.prevAll)) {
    if (k !== input.workspaceId) {
      nextAll[k] = v;
    }
  }
  persistWorkspacePositionsToStorage({ data: nextAll });
  return nextAll;
}
