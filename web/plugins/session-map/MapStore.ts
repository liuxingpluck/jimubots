/**
 * 积木 AI 会话地图全局状态切片（Zustand 5）：
 * 管理视图模式（对话流 / 会话地图）、图谱快照、按 botId 持久化的手动拖拽坐标、
 * 二维视口镜头、选中节点、状态筛选与关键词搜索。
 */
import * as zustand from 'zustand';
import * as apiClient from '../../core/ApiClient.ts';
import * as storeMiddleware from '../../core/StoreMiddleware.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as mapSpatial from './MapSpatialIndex.ts';
import * as storeHelper from './MapStoreHelper.ts';
import type * as mapTypes from './MapTypes.ts';

/** 当前递增的会话地图请求序号（用于丢弃晚到的乱序旧响应）。 */
let mapRequestSeq = 0;

/** 按机器人编号统计在途地图拉取请求数（用于静默轮询在途去重）。 */
const inFlightCountByBot = new Map<string, number>();

export const mergeSnapshotWithLiveTurns = storeHelper.mergeSnapshotWithLiveTurns;
export const mergeManualAndDragPositions = storeHelper.mergeManualAndDragPositions;

/** 会话地图状态切片接口定义。 */
export interface MapStoreState {
  readonly workspaceView: mapTypes.WorkspaceViewMode;                                        /** 当前主工作区视图模式 */
  readonly snapshot: mapTypes.SessionMapSnapshot | undefined;                                /** 最近拉取的图谱快照 */
  readonly loadingMap: boolean;                                                              /** 是否正在拉取图谱快照 */
  readonly mapError: string;                                                                 /** 最近一次拉取错误消息 */
  readonly viewport: mapTypes.MapViewport;                                                   /** 当前视口平移与缩放比例 */
  readonly viewportInitializedBotId: string;                                                 /** 已完成初始适配的机器人 ID */
  readonly selectedNodeId: string;                                                           /** 当前右侧检查器选中的会话 ID */
  readonly stateFilter: mapTypes.MapStateFilter;                                             /** 当前状态筛选条件 */
  readonly searchKeyword: string;                                                            /** 当前关键词搜索文本 */
  readonly manualPositionsByBot: Readonly<
    Record<string, Readonly<Record<string, mapTypes.MapPosition>>>
  >;                                                                                         /** 手动坐标表 */
  readonly setWorkspaceView: (input: { readonly view: mapTypes.WorkspaceViewMode }) => void; /** 切换视图模式 */
  readonly loadMapSnapshot: (input: {
    readonly botId: string;
    readonly silent?: boolean;
  }) => Promise<void>;                                                                       /** 刷新地图数据 */
  readonly setViewport: (input: { readonly viewport: mapTypes.MapViewport }) => void;        /** 更新二维画布视口 */
  readonly markViewportInitialized: (input: { readonly botId: string }) => void;             /** 标记已完成初始镜头适配 */
  readonly zoomAtPoint: (input: {
    readonly nextScale: number;
    readonly anchorX: number;
    readonly anchorY: number;
  }) => void;                                                                                /** 以鼠标指针为中心缩放 */
  readonly selectNode: (input: { readonly sessionId: string }) => void;                      /** 选中或取消选中节点 */
  readonly setStateFilter: (input: { readonly filter: mapTypes.MapStateFilter }) => void;    /** 更新状态筛选条件 */
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;                  /** 更新关键词过滤文本 */
  readonly setNodeManualPosition: (input: {
    readonly botId: string;
    readonly sessionId: string;
    readonly position: mapTypes.MapPosition;
  }) => void;                                                                                /** 持久化手动拖拽坐标 */
  readonly resetManualPositions: (input: { readonly botId: string }) => void;                /** 清空手动坐标恢复排版 */
}

/** 全局会话地图 Zustand 5 Store 实例。 */
export const useMapStore = zustand.create<MapStoreState>(
  storeMiddleware.withStateLogging<MapStoreState>({
    storeName: 'MapStore',
    creator: (set, get) => ({
      workspaceView: 'chat',
      snapshot: undefined,
      loadingMap: false,
      mapError: '',
      viewport: { x: 0, y: 0, scale: 1 },
      viewportInitializedBotId: '',
      selectedNodeId: '',
      stateFilter: 'all',
      searchKeyword: '',
      manualPositionsByBot: storeHelper.loadSavedPositionsFromStorage(),

      /** 在对话流与会话地图之间零跳页切换。 */
      setWorkspaceView(input): void {
        if (get().workspaceView === input.view) return;

        storeMiddleware.runWithStateMeta({
          storeName: 'MapStore',
          action: 'setWorkspaceView',
          reason: `切换主工作区视图为 ${input.view}`,
          fn: () => set({ workspaceView: input.view }),
        });
      },

      /** 按机器人拉取轻量会话地图快照（支持在途去重、后台跳过与切机器人过期响应丢弃校验）。 */
      async loadMapSnapshot(input): Promise<void> {
        const cleanBotId = input.botId.trim();
        if (cleanBotId.length === 0) return;

        const silent = input.silent === true;
        if (silent && typeof document !== 'undefined' && document.hidden) return;

        const existingCount = inFlightCountByBot.get(cleanBotId);
        if (silent && existingCount !== undefined && existingCount > 0) return;

        mapRequestSeq += 1;
        const mySeq = mapRequestSeq;
        let nextCount = 1;
        if (existingCount !== undefined) {
          nextCount = existingCount + 1;
        }
        inFlightCountByBot.set(cleanBotId, nextCount);

        if (!silent) {
          storeMiddleware.runWithStateMeta({
            storeName: 'MapStore',
            action: 'loadMapSnapshot',
            reason: `拉取机器人 ${cleanBotId} 会话地图图谱`,
            fn: () => set({ loadingMap: true, mapError: '' }),
          });
        }
        try {
          const data = await apiClient.fetchSessionMap({ botId: cleanBotId, limit: 120, silent });
          if (mySeq !== mapRequestSeq) return;

          const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
          if (activeBotId.length > 0 && activeBotId !== cleanBotId) {
            set({ loadingMap: false });
            return;
          }
          if (silent) {
            set({ snapshot: data, loadingMap: false, mapError: '' });
            return;
          }
          storeMiddleware.runWithStateMeta({
            storeName: 'MapStore',
            action: 'loadMapSnapshot',
            reason: `更新机器人 ${cleanBotId} 会话地图（${String(data.nodes.length)} 个节点）`,
            fn: () => set({ snapshot: data, loadingMap: false, mapError: '' }),
          });
        } catch (err: unknown) {
          if (mySeq !== mapRequestSeq) return;

          const activeBotId = botStoreMod.useBotStore.getState().selectedBotId;
          if (activeBotId.length > 0 && activeBotId !== cleanBotId) {
            set({ loadingMap: false });
            return;
          }
          let errMsg = String(err);
          if (err instanceof Error) {
            errMsg = err.message;
          }
          set({ loadingMap: false, mapError: errMsg });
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

      /** 标记指定机器人已完成首次镜头适配，避免后台轮询重置视角。 */
      markViewportInitialized(input): void {
        set({ viewportInitializedBotId: input.botId });
      },

      /** 以指定容器坐标为锚点缩放画布，保证鼠标指向的卡片位置不动。 */
      zoomAtPoint(input): void {
        const prev = get().viewport;
        const clamped = Math.max(
          mapSpatial.MIN_MAP_SCALE,
          Math.min(mapSpatial.MAX_MAP_SCALE, Number(input.nextScale.toFixed(3))),
        );
        if (clamped === prev.scale) return;

        const worldX = (input.anchorX - prev.x) / prev.scale;
        const worldY = (input.anchorY - prev.y) / prev.scale;
        set({
          viewport: {
            x: Math.round(input.anchorX - worldX * clamped),
            y: Math.round(input.anchorY - worldY * clamped),
            scale: clamped,
          },
        });
      },

      /** 选中指定节点或传空串关闭检查面板。 */
      selectNode(input): void {
        const cleanId = input.sessionId.trim();
        let reasonText = '取消选中会话地图节点';
        if (cleanId.length > 0) {
          reasonText = `在会话地图选中节点 ${cleanId}`;
        }
        storeMiddleware.runWithStateMeta({
          storeName: 'MapStore',
          action: 'selectNode',
          reason: reasonText,
          fn: () => set({ selectedNodeId: cleanId }),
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
        const prevAll = get().manualPositionsByBot;
        let prevBot: Readonly<Record<string, mapTypes.MapPosition>> = {};
        const foundBot = prevAll[input.botId];
        if (foundBot !== undefined) {
          prevBot = foundBot;
        }
        const nextBot: Record<string, mapTypes.MapPosition> = {
          ...prevBot,
          [input.sessionId]: {
            x: Math.round(input.position.x),
            y: Math.round(input.position.y),
          },
        };
        const nextAll = { ...prevAll, [input.botId]: nextBot };
        storeHelper.persistPositionsToStorage({ data: nextAll });
        set({ manualPositionsByBot: nextAll });
      },

      /** 清空当前机器人的手动坐标覆盖，恢复自动泳道排版。 */
      resetManualPositions(input): void {
        const prevAll = get().manualPositionsByBot;
        const nextAll: Record<string, Readonly<Record<string, mapTypes.MapPosition>>> = {};
        for (const [k, v] of Object.entries(prevAll)) {
          if (k !== input.botId) {
            nextAll[k] = v;
          }
        }
        storeHelper.persistPositionsToStorage({ data: nextAll });
        storeMiddleware.runWithStateMeta({
          storeName: 'MapStore',
          action: 'resetManualPositions',
          reason: `重置机器人 ${input.botId} 会话地图自动排版坐标`,
          fn: () => set({ manualPositionsByBot: nextAll, viewportInitializedBotId: '' }),
        });
      },
    }),
  }),
);
