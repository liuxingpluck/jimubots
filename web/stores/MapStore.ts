/**
 * 积木 AI 机器人会话地图全局状态切片（Zustand 5，归位 web/stores/ 齐整架构）：
 * 1. 管理机器人工作区视图模式（对话流 / 会话地图）、图谱快照、按作用域持久化的手动拖拽坐标、
 *    二维视口镜头、选中节点、状态筛选与关键词搜索；
 * 2. 统一采用 scopeId 坐标与视口适配接口，直接接入共用 SessionMapCanvas 零转换层；
 * 3. 调用方：App.tsx、ChatPane.tsx、ChatStore.ts、ChatPollHelper.ts、
 *           SessionMapPane.tsx、WorkspacesView.tsx。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import type * as mapTypes from '../types/MapTypes.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as botStoreMod from './BotStore.ts';
import * as posHelper from './MapPositionHelper.ts';

/** localStorage 存储各机器人手动拖拽节点坐标的键名。 */
const BOT_MAP_POSITIONS_STORAGE_KEY = 'jimubots.session-map.positions.v1';

/** 当前递增的会话地图请求序号（用于丢弃晚到的乱序旧响应）。 */
let mapRequestSeq = 0;

/** 按机器人编号统计在途地图拉取请求数（用于静默轮询在途去重）。 */
const inFlightCountByBot = new Map<string, number>();

/** 合并服务端地图快照与前端运行中回合的辅助函数（透传自 MapPositionHelper）。 */
export const mergeSnapshotWithLiveTurns = posHelper.mergeSnapshotWithLiveTurns;

/** 会话地图状态切片接口定义。 */
export interface MapStoreState {
  /** 当前机器人工作区视图模式（对话流 chat / 会话地图 map）。 */
  readonly workspaceView: mapTypes.WorkspaceViewMode;
  /** 最近一次拉取到的会话地图节点与连线快照。 */
  readonly snapshot: mapTypes.SessionMapSnapshot | undefined;
  /** 是否正在请求拉取图谱快照。 */
  readonly loadingMap: boolean;
  /** 最近一次拉取地图失败的错误提示文本。 */
  readonly mapError: string;
  /** 当前二维画布视口平移与缩放比例。 */
  readonly viewport: mapTypes.MapViewport;
  /** 已完成首屏镜头适配的作用域 ID（防轮询重置视角）。 */
  readonly viewportInitializedScopeId: string;
  /** 当前右侧检查器选中的 20 位会话 ID。 */
  readonly selectedNodeId: string;
  /** 当前节点状态筛选条件。 */
  readonly stateFilter: mapTypes.MapStateFilter;
  /** 当前节点关键词过滤文本。 */
  readonly searchKeyword: string;
  /** 按机器人 ID 分组持久化的手动拖拽节点坐标字典。 */
  readonly manualPositionsByScope: mapTypes.ScopedManualPositionsMap;
  /** 在对话流与会话地图之间无跳转切换。 */
  readonly setWorkspaceView: (input: {
    /** 目标工作区视图模式。 */
    readonly view: mapTypes.WorkspaceViewMode;
  }) => void;
  /** 按机器人拉取最新会话地图快照数据。 */
  readonly loadMapSnapshot: (input: {
    /** 目标机器人唯一 ID。 */
    readonly botId: string;
    /** 是否静默轮询拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 直接更新二维画布平移或缩放视口。 */
  readonly setViewport: (input: {
    /** 目标画布视口坐标与缩放倍率。 */
    readonly viewport: mapTypes.MapViewport;
  }) => void;
  /** 标记指定作用域（机器人 ID）已完成初始镜头适配。 */
  readonly markViewportInitialized: (input: {
    /** 已完成适配的作用域 ID。 */
    readonly scopeId: string;
  }) => void;
  /** 以指定容器像素坐标为锚点执行平滑缩放。 */
  readonly zoomAtPoint: (input: {
    /** 缩放后的目标倍率。 */
    readonly nextScale: number;
    /** 缩放中心点相对容器左缘像素坐标。 */
    readonly anchorX: number;
    /** 缩放中心点相对容器顶缘像素坐标。 */
    readonly anchorY: number;
  }) => void;
  /** 选中指定会话节点或传空串取消选中。 */
  readonly selectNode: (input: {
    /** 目标 20 位会话 ID（空串表示清空选中）。 */
    readonly sessionId: string;
  }) => void;
  /** 切换机器人时清空旧地图快照、选中态与首次镜头适配标记，防止残留快照破坏首次 fitView。 */
  readonly clearForBotSwitch: () => void;
  /** 更新节点状态筛选条件。 */
  readonly setStateFilter: (input: {
    /** 目标状态筛选值。 */
    readonly filter: mapTypes.MapStateFilter;
  }) => void;
  /** 更新节点关键词过滤输入文本。 */
  readonly setSearchKeyword: (input: {
    /** 最新搜索关键词。 */
    readonly keyword: string;
  }) => void;
  /** 持久化单个节点手动拖拽后的画布坐标。 */
  readonly setNodeManualPosition: (input: {
    /** 归属作用域 ID（机器人 ID）。 */
    readonly scopeId: string;
    /** 目标会话节点 ID。 */
    readonly sessionId: string;
    /** 拖拽落点画布坐标。 */
    readonly position: mapTypes.MapPosition;
  }) => void;
  /** 清空指定作用域的手动节点坐标，恢复自动树形排版。 */
  readonly resetManualPositions: (input: {
    /** 目标作用域 ID（机器人 ID）。 */
    readonly scopeId: string;
  }) => void;
}

/**
 * 全局机器人会话地图 Zustand 5 Store 实例。
 * 调用方：App.tsx、ChatPane.tsx、ChatStore.ts、ChatPollHelper.ts、SessionMapPane.tsx、WorkspacesView.tsx。
 */
export const useMapStore = zustand.create<MapStoreState>((set, get) => ({
  workspaceView: 'chat',
  snapshot: undefined,
  loadingMap: false,
  mapError: '',
  viewport: { x: 0, y: 0, scale: 1 },
  viewportInitializedScopeId: '',
  selectedNodeId: '',
  stateFilter: 'all',
  searchKeyword: '',
  manualPositionsByScope: posHelper.loadScopedPositionsFromStorage({
    storageKey: BOT_MAP_POSITIONS_STORAGE_KEY,
  }),

  /** 在对话流与会话地图之间零跳页切换。 */
  setWorkspaceView(input): void {
    if (get().workspaceView === input.view) return;

    set({ workspaceView: input.view });
  },

  /** 按机器人拉取轻量会话地图快照（支持在途去重、后台跳过与切机器人过期响应丢弃校验）。 */
  async loadMapSnapshot(input): Promise<void> {

    //==========================================================
    //  1. 校验目标机器人编号、页面可见性与静默轮询在途去重
    //==========================================================
    const cleanBotId = input.botId.trim();
    if (cleanBotId.length === 0) return;

    const silent = input.silent === true;
    if (silent && typeof document !== 'undefined' && document.hidden) return;

    const existingCount = inFlightCountByBot.get(cleanBotId);
    if (silent && existingCount !== undefined && existingCount > 0) return;

    mapRequestSeq += 1;
    /** 本次图谱请求对应的唯一递增序号。 */
    const mySeq = mapRequestSeq;
    let nextCount = 1;
    if (existingCount !== undefined) {
      nextCount = existingCount + 1;
    }
    inFlightCountByBot.set(cleanBotId, nextCount);

    if (!silent) {
      set({ loadingMap: true, mapError: '' });
    }

    //==========================================================
    //  2. 向服务端拉取会话地图快照并核验序号与当前激活机器人
    //==========================================================
    try {
      const data = await apiClient.fetchSessionMap({
        botId: cleanBotId,
        limit: 120,
        includeArchived: true,
        silent,
      });
      if (mySeq !== mapRequestSeq) return;

      const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
      if (activeBotId.length > 0 && activeBotId !== cleanBotId) {
        set({ loadingMap: false });
        return;
      }
      set({ snapshot: data, loadingMap: false, mapError: '' });
    } catch (err: unknown) {
      if (mySeq !== mapRequestSeq) return;

      const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
      if (activeBotId.length > 0 && activeBotId !== cleanBotId) {
        set({ loadingMap: false });
        return;
      }
      set({
        loadingMap: false,
        mapError: errorUtils.extractErrorMessage({ err, fallback: '拉取会话地图失败' }),
      });
    } finally {
      const latestCount = inFlightCountByBot.get(cleanBotId);
      if (latestCount !== undefined && latestCount > 1) {
        inFlightCountByBot.set(cleanBotId, latestCount - 1);
      }
      if (latestCount === undefined || latestCount <= 1) {
        inFlightCountByBot.delete(cleanBotId);
      }
    }
  },

  /** 直接更新视口平移或缩放状态。 */
  setViewport(input): void {
    set({ viewport: input.viewport });
  },

  /** 标记指定作用域已完成首次镜头适配，避免后台轮询重置视角。 */
  markViewportInitialized(input): void {
    set({ viewportInitializedScopeId: input.scopeId });
  },

  /** 以指定容器坐标为锚点缩放画布，保证鼠标指向的卡片位置不动。 */
  zoomAtPoint(input): void {
    const next = posHelper.computeZoomedViewport({
      prev: get().viewport,
      nextScale: input.nextScale,
      anchorX: input.anchorX,
      anchorY: input.anchorY,
    });
    if (next !== undefined) {
      set({ viewport: next });
    }
  },

  /** 选中指定节点或传空串关闭检查面板。 */
  selectNode(input): void {
    set({ selectedNodeId: input.sessionId.trim() });
  },

  /** 切换机器人时重置快照与首屏镜头适配标记，丢弃旧机器人待决请求防止首次 fitView 跑偏。 */
  clearForBotSwitch(): void {
    mapRequestSeq += 1;
    inFlightCountByBot.clear();
    set({
      snapshot: undefined,
      loadingMap: false,
      mapError: '',
      viewportInitializedScopeId: '',
      selectedNodeId: '',
    });
  },

  /** 切换状态筛选器。 */
  setStateFilter(input): void {
    set({ stateFilter: input.filter });
  },

  /** 更新关键词过滤文本。 */
  setSearchKeyword(input): void {
    set({ searchKeyword: input.keyword });
  },

  /** 保存拖拽后的节点覆盖坐标至状态树与 localStorage。 */
  setNodeManualPosition(input): void {
    const nextAll = posHelper.updateScopedPositionMap({
      storageKey: BOT_MAP_POSITIONS_STORAGE_KEY,
      prevAll: get().manualPositionsByScope,
      scopeId: input.scopeId,
      sessionId: input.sessionId,
      position: input.position,
    });
    set({ manualPositionsByScope: nextAll });
  },

  /** 清空指定作用域的手动坐标覆盖，恢复自动树形排版。 */
  resetManualPositions(input): void {
    const nextAll = posHelper.clearScopedPositionMap({
      storageKey: BOT_MAP_POSITIONS_STORAGE_KEY,
      prevAll: get().manualPositionsByScope,
      scopeId: input.scopeId,
    });
    set({ manualPositionsByScope: nextAll, viewportInitializedScopeId: '' });
  },
}));
