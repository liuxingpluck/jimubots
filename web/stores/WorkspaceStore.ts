/**
 * 积木 AI 工作区导航页全局状态切片（Zustand 5）：
 * 管理工作区列表、当前选中工作区、树形会话地图、相对文件清单与新建/分叉动作（≤260 行）。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as webBusMod from '../core/WebBus.ts';
import * as wsHelper from './WorkspaceStoreHelper.ts';

/** 导出工作区状态切片类型供视图复用。 */
export type WorkspaceStoreState = wsHelper.WorkspaceStoreState;

/** 递增工作区列表请求序号，丢弃慢响应覆盖。 */
let wsListRequestSeq = 0;

/** 递增工作区地图请求序号，丢弃切换工作区后的乱序旧响应。 */
let wsMapRequestSeq = 0;

/** 最新一次非静默工作区地图请求序号，确保 loadingMap 不被后台请求锁死。 */
let latestNonSilentMapSeq = 0;

/** 递增工作区文件请求序号，防止快速点击目录乱序覆写。 */
let wsFilesRequestSeq = 0;

/** 按工作区统计在途地图请求承诺与序号，实现同工作区单飞去重。 */
const inFlightMapPromiseByWs = new Map<string, { readonly seq: number; readonly promise: Promise<void> }>();

/** 全局工作区 Zustand 5 Store 实例。 */
export const useWorkspaceStore = zustand.create<WorkspaceStoreState>(
  storeMiddleware.withStateLogging<WorkspaceStoreState>({
    storeName: 'WorkspaceStore',
    creator: (set, get) => ({
      workspaces: [],
      selectedWorkspaceId: wsHelper.readSavedWorkspaceId(),
      loadingWorkspaces: false,
      workspaceError: '',
      mapSnapshot: undefined,
      loadingMap: false,
      mapError: '',
      viewport: { x: 0, y: 0, scale: 1 },
      viewportInitializedWsId: '',
      selectedNodeId: '',
      stateFilter: 'all',
      searchKeyword: '',
      manualPositionsByWs: wsHelper.loadWorkspacePositionsFromStorage(),
      filesDrawerOpen: false,
      filesPath: '.',
      filesEntries: [],
      filesTruncated: false,
      loadingFiles: false,
      filesError: '',

      async loadWorkspaces(input): Promise<string> {
        const silent = input !== undefined && input.silent === true;
        wsListRequestSeq += 1;
        const mySeq = wsListRequestSeq;
        if (!silent) {
          set({ loadingWorkspaces: true, workspaceError: '' });
        }
        try {
          const list = await apiClient.fetchWorkspaces({ silent });
          if (mySeq !== wsListRequestSeq) return get().selectedWorkspaceId;

          const cur = get().selectedWorkspaceId;
          let resolvedId = '';
          if (cur.length > 0 && list.some((w) => w.id === cur)) {
            resolvedId = cur;
          }
          if (resolvedId.length === 0 && list.length > 0 && list[0] !== undefined) {
            resolvedId = list[0].id;
          }
          if (resolvedId.length > 0) {
            wsHelper.persistSavedWorkspaceId({ workspaceId: resolvedId });
          }
          set({ workspaces: list, selectedWorkspaceId: resolvedId, loadingWorkspaces: false, workspaceError: '' });
          return resolvedId;
        } catch (err: unknown) {
          if (mySeq !== wsListRequestSeq) return get().selectedWorkspaceId;

          set({ loadingWorkspaces: false, workspaceError: wsHelper.readWorkspaceErrorText({ err }) });
          return get().selectedWorkspaceId;
        }
      },

      selectWorkspace(input): void {
        const cleanId = input.workspaceId.trim();
        if (cleanId.length === 0 || cleanId === get().selectedWorkspaceId) return;

        wsHelper.persistSavedWorkspaceId({ workspaceId: cleanId });
        wsMapRequestSeq += 1;
        wsFilesRequestSeq += 1;
        inFlightMapPromiseByWs.clear();
        set({
          selectedWorkspaceId: cleanId,
          selectedNodeId: '',
          mapSnapshot: undefined,
          loadingMap: false,
          mapError: '',
          stateFilter: 'all',
          searchKeyword: '',
          filesPath: '.',
          filesEntries: [],
          filesTruncated: false,
          loadingFiles: false,
          filesError: '',
        });
        webBusMod.webBus.emit({
          from: 'WorkspaceStore',
          event: 'workspace/selected',
          payload: { workspaceId: cleanId },
          reason: '切换当前工作区上下文',
        });
      },

      async createWorkspace(input): Promise<types.WorkspaceSummary> {
        const created = await apiClient.createWorkspace(input);
        await get().loadWorkspaces({ silent: true });
        get().selectWorkspace({ workspaceId: created.id });
        return created;
      },

      async loadWorkspaceMap(input): Promise<void> {
        const cleanId = input.workspaceId.trim();
        if (cleanId.length === 0) return;

        const curSelectedBefore = get().selectedWorkspaceId;
        if (curSelectedBefore.length > 0 && curSelectedBefore !== cleanId) return;

        const silent = input.silent === true;
        if (silent && typeof document !== 'undefined' && document.hidden) return;

        const existingFlight = inFlightMapPromiseByWs.get(cleanId);
        if (existingFlight !== undefined) return existingFlight.promise;

        wsMapRequestSeq += 1;
        const mySeq = wsMapRequestSeq;
        if (!silent) {
          latestNonSilentMapSeq = mySeq;
          set({ loadingMap: true, mapError: '' });
        }

        const flightTask = (async (): Promise<void> => {
          try {
            const data = await apiClient.fetchWorkspaceSessionMap({ workspaceId: cleanId, limit: 200, silent });
            const curSelectedAfter = get().selectedWorkspaceId;
            if (curSelectedAfter.length > 0 && curSelectedAfter !== cleanId) {
              if (mySeq === latestNonSilentMapSeq) {
                set({ loadingMap: false });
              }
              return;
            }
            if (mySeq !== wsMapRequestSeq) {
              if (mySeq === latestNonSilentMapSeq) {
                set({ loadingMap: false });
              }
              return;
            }
            set({ mapSnapshot: data, loadingMap: false, mapError: '' });
          } catch (err: unknown) {
            const curSelectedAfter = get().selectedWorkspaceId;
            if (curSelectedAfter.length > 0 && curSelectedAfter !== cleanId) {
              if (mySeq === latestNonSilentMapSeq) {
                set({ loadingMap: false });
              }
              return;
            }
            if (mySeq !== wsMapRequestSeq) {
              if (mySeq === latestNonSilentMapSeq) {
                set({ loadingMap: false });
              }
              return;
            }
            set({ loadingMap: false, mapError: wsHelper.readWorkspaceErrorText({ err }) });
          } finally {
            const curFlight = inFlightMapPromiseByWs.get(cleanId);
            if (curFlight !== undefined && curFlight.seq === mySeq) {
              inFlightMapPromiseByWs.delete(cleanId);
            }
          }
        })();

        inFlightMapPromiseByWs.set(cleanId, { seq: mySeq, promise: flightTask });
        return flightTask;
      },

      async startOrForkSession(input): Promise<types.WorkspaceSessionStartResult> {
        const started = await apiClient.startOrForkWorkspaceSession(input);
        const targetWs = input.workspaceId.trim();
        if (get().selectedWorkspaceId === targetWs) {
          set({ selectedNodeId: started.sessionId });
          await Promise.all([
            get().loadWorkspaces({ silent: true }),
            get().loadWorkspaceMap({ workspaceId: targetWs, silent: true }),
          ]);
          return started;
        }
        await get().loadWorkspaces({ silent: true });
        return started;
      },

      openFilesDrawer(): void {
        set({ filesDrawerOpen: true, filesError: '' });
        const wsId = get().selectedWorkspaceId;
        if (wsId.length > 0) {
          void get().loadWorkspaceFiles({ workspaceId: wsId, subPath: get().filesPath });
        }
      },

      closeFilesDrawer(): void {
        set({ filesDrawerOpen: false });
      },

      async loadWorkspaceFiles(input): Promise<void> {
        const cleanId = input.workspaceId.trim();
        if (cleanId.length === 0) return;

        const curSelectedBefore = get().selectedWorkspaceId;
        if (curSelectedBefore.length > 0 && curSelectedBefore !== cleanId) return;

        wsFilesRequestSeq += 1;
        const mySeq = wsFilesRequestSeq;
        set({ loadingFiles: true, filesError: '' });
        try {
          const res = await apiClient.fetchWorkspaceFiles({
            workspaceId: cleanId,
            subPath: input.subPath,
            silent: input.silent,
          });
          if (mySeq !== wsFilesRequestSeq || get().selectedWorkspaceId !== cleanId) {
            if (mySeq === wsFilesRequestSeq) {
              set({ loadingFiles: false });
            }
            return;
          }
          set({
            filesPath: res.path,
            filesEntries: res.entries,
            filesTruncated: res.truncated,
            loadingFiles: false,
            filesError: '',
          });
        } catch (err: unknown) {
          if (mySeq !== wsFilesRequestSeq || get().selectedWorkspaceId !== cleanId) return;

          set({ loadingFiles: false, filesError: wsHelper.readWorkspaceErrorText({ err }) });
        }
      },

      setViewport(input): void {
        set({ viewport: input.viewport });
      },

      markViewportInitialized(input): void {
        set({ viewportInitializedWsId: input.workspaceId });
      },

      zoomAtPoint(input): void {
        const next = wsHelper.computeZoomedViewport({
          prev: get().viewport,
          nextScale: input.nextScale,
          anchorX: input.anchorX,
          anchorY: input.anchorY,
        });
        if (next !== undefined) {
          set({ viewport: next });
        }
      },

      selectNode(input): void {
        set({ selectedNodeId: input.sessionId.trim() });
      },

      setStateFilter(input): void {
        set({ stateFilter: input.filter });
      },

      setSearchKeyword(input): void {
        set({ searchKeyword: input.keyword });
      },

      setNodeManualPosition(input): void {
        const nextAll = wsHelper.updateWorkspacePositionMap({
          prevAll: get().manualPositionsByWs,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          position: input.position,
        });
        set({ manualPositionsByWs: nextAll });
      },

      resetManualPositions(input): void {
        const nextAll = wsHelper.clearWorkspacePositionMap({
          prevAll: get().manualPositionsByWs,
          workspaceId: input.workspaceId,
        });
        set({ manualPositionsByWs: nextAll, viewportInitializedWsId: '' });
      },
    }),
  }),
);
