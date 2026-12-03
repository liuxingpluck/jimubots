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

/** 递增工作区地图请求序号，丢弃切换工作区后的乱序旧响应。 */
let wsMapRequestSeq = 0;

/** 按工作区统计在途地图请求数，实现静默轮询去重。 */
const inFlightMapByWs = new Map<string, number>();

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
        if (!silent) {
          set({ loadingWorkspaces: true, workspaceError: '' });
        }
        try {
          const list = await apiClient.fetchWorkspaces({ silent });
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
          set({ loadingWorkspaces: false, workspaceError: wsHelper.readWorkspaceErrorText({ err }) });
          return get().selectedWorkspaceId;
        }
      },

      selectWorkspace(input): void {
        const cleanId = input.workspaceId.trim();
        if (cleanId.length === 0 || cleanId === get().selectedWorkspaceId) return;

        wsHelper.persistSavedWorkspaceId({ workspaceId: cleanId });
        set({
          selectedWorkspaceId: cleanId,
          selectedNodeId: '',
          mapSnapshot: undefined,
          filesPath: '.',
          filesEntries: [],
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

        const silent = input.silent === true;
        if (silent && typeof document !== 'undefined' && document.hidden) return;

        const existingCount = inFlightMapByWs.get(cleanId);
        if (silent && existingCount !== undefined && existingCount > 0) return;

        wsMapRequestSeq += 1;
        const mySeq = wsMapRequestSeq;
        let nextCount = 1;
        if (existingCount !== undefined) {
          nextCount = existingCount + 1;
        }
        inFlightMapByWs.set(cleanId, nextCount);
        if (!silent) {
          set({ loadingMap: true, mapError: '' });
        }
        try {
          const data = await apiClient.fetchWorkspaceSessionMap({ workspaceId: cleanId, limit: 200, silent });
          if (mySeq !== wsMapRequestSeq) return;

          if (get().selectedWorkspaceId.length > 0 && get().selectedWorkspaceId !== cleanId) {
            set({ loadingMap: false });
            return;
          }
          set({ mapSnapshot: data, loadingMap: false, mapError: '' });
        } catch (err: unknown) {
          if (mySeq !== wsMapRequestSeq) return;

          set({ loadingMap: false, mapError: wsHelper.readWorkspaceErrorText({ err }) });
        } finally {
          const curCount = inFlightMapByWs.get(cleanId);
          if (curCount !== undefined && curCount > 1) {
            inFlightMapByWs.set(cleanId, curCount - 1);
          }
          if (curCount === undefined || curCount <= 1) {
            inFlightMapByWs.delete(cleanId);
          }
        }
      },

      async startOrForkSession(input): Promise<types.WorkspaceSessionStartResult> {
        const started = await apiClient.startOrForkWorkspaceSession(input);
        set({ selectedNodeId: started.sessionId });
        await Promise.all([
          get().loadWorkspaces({ silent: true }),
          get().loadWorkspaceMap({ workspaceId: input.workspaceId, silent: true }),
        ]);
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

        set({ loadingFiles: true, filesError: '' });
        try {
          const res = await apiClient.fetchWorkspaceFiles({
            workspaceId: cleanId,
            subPath: input.subPath,
            silent: input.silent,
          });
          if (get().selectedWorkspaceId !== cleanId) {
            set({ loadingFiles: false });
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
