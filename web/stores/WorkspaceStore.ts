/**
 * 积木 AI 工作区导航页全局状态切片（Zustand 5）：
 * 1. 管理工作区列表、当前选中工作区、全工作区树形会话快照字典 mapsByWorkspaceId、已归档显隐开关与文件清单；
 * 2. 支持跨全部工作区并行批量拉取与全局搜索/显示已删除，同时保留当前工作区 mapSnapshot 向后兼容；
 * 3. 调用方：App.tsx、WorkspacesView.tsx、WorkspaceSidebar.tsx、WorkspaceSessionTree.tsx、
 *           WorkspaceFilesDrawer.tsx、WorkspaceForkBox.tsx、WorkspaceSessionChatPane.tsx、
 *           WorkspaceSessionComposer.tsx、useWorkspaceSessionDetail.ts。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as mapTypes from '../types/MapTypes.ts';
import type * as types from '../types/Types.ts';
import type * as wsTypes from '../types/WorkspaceTypes.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as storageUtils from '../utils/StorageUtils.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';

/** localStorage 记录上次选中工作区 ID 的键名。 */
const SELECTED_WORKSPACE_STORAGE_KEY = 'jimubots.web.selectedWorkspace';

/** 工作区全局 Zustand 5 状态切片与动作契约。 */
export interface WorkspaceStoreState {
  readonly workspaces: readonly wsTypes.WorkspaceSummary[];                                 /** 全部工作区摘要列表 */
  readonly selectedWorkspaceId: string;                                                     /** 当前选中工作区 ID */
  readonly loadingWorkspaces: boolean;                                                      /** 是否正在拉取工作区列表 */
  readonly mapSnapshot: wsTypes.WorkspaceSessionMapSnapshot | undefined;                    /** 当前工作区树形快照 */
  readonly mapsByWorkspaceId: Readonly<Record<string, wsTypes.WorkspaceSessionMapSnapshot>>;/** 全量工作区会话快照字典 */
  readonly loadingMap: boolean;                                                             /** 是否正在拉取会话目录 */
  readonly mapError: string;                                                                /** 会话树拉取中文报错 */
  readonly selectedNodeId: string;                                                          /** 当前选中 20 位会话 ID */
  readonly searchKeyword: string;                                                           /** 全局工作区搜索关键词 */
  readonly includeArchived: boolean;                                                        /** 全局是否显示已删除开关 */
  readonly filesDrawerOpen: boolean;                                                        /** 右侧文件抽屉是否展开 */
  readonly filesPath: string;                                                               /** 当前文件浏览相对路径 */
  readonly filesEntries: readonly wsTypes.WorkspaceFileEntry[];                             /** 当前目录文件条目列表 */
  readonly filesTruncated: boolean;                                                         /** 是否达到 200 项截断上限 */
  readonly loadingFiles: boolean;                                                           /** 是否正在拉取文件清单 */
  readonly filesError: string;                                                              /** 文件清单加载失败提示 */
  /** 刷新全部工作区列表并自动校准有效选中工作区。 */
  readonly loadWorkspaces: (input?: { readonly silent?: boolean }) => Promise<string>;
  /** 切换当前选中的工作区上下文（保留全局搜索词与归档开关）。 */
  readonly selectWorkspace: (input: { readonly workspaceId: string }) => void;
  /** 创建新隔离工作区并切换进入该工作区。 */
  readonly createWorkspace: (input: wsTypes.CreateWorkspaceInput) => Promise<wsTypes.WorkspaceSummary>;
  /** 拉取指定工作区的树形会话快照。 */
  readonly loadWorkspaceMap: (input: { readonly workspaceId: string; readonly silent?: boolean }) => Promise<void>;
  /** 并行批量拉取全部已知工作区的树形会话快照。 */
  readonly loadAllWorkspaceMaps: (input?: {
    readonly includeArchived?: boolean;
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 在工作区内发起根会话或从任意同工作区节点分叉子会话。 */
  readonly startOrForkSession: (
    input: wsTypes.StartWorkspaceSessionInput,
  ) => Promise<wsTypes.WorkspaceSessionStartResult>;
  /** 更新工作区会话标题或归档隐藏/恢复状态（PATCH /api/sessions/:id）。 */
  readonly patchSession: (input: types.PatchSessionInput) => Promise<types.PatchSessionResult>;
  /** 打开右侧工作区文件浏览抽屉并加载文件列表。 */
  readonly openFilesDrawer: () => void;
  /** 关闭右侧工作区文件浏览抽屉。 */
  readonly closeFilesDrawer: () => void;
  /** 加载指定工作区相对目录下的安全文件清单。 */
  readonly loadWorkspaceFiles: (input: {
    readonly workspaceId: string;
    readonly subPath?: string;
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 选中指定 20 位会话节点（传空串进入常规新对话界面）。 */
  readonly selectNode: (input: { readonly sessionId: string }) => void;
  /** 更新全局树形会话关键词过滤输入文本。 */
  readonly setSearchKeyword: (input: { readonly keyword: string }) => void;
  /** 切换全局是否显示已删除/已归档会话并立即并行重拉全部工作区会话树。 */
  readonly setIncludeArchived: (input: { readonly includeArchived: boolean }) => void;
}

let wsListRequestSeq = 0;         /** 递增工作区列表请求序号 */
let wsMapRequestSeq = 0;          /** 递增单工作区会话树请求序号 */
let wsAllMapsRequestSeq = 0;      /** 递增全工作区批量会话树请求序号 */
let latestNonSilentAllSeq = 0;    /** 最新一次非静默批量请求序号 */
let wsFilesRequestSeq = 0;        /** 递增工作区文件请求序号 */
const latestSeqByWsId = new Map<string, number>();  /** 按工作区 ID 记录最新单工作区请求序号 */
const inFlightMapPromiseByKey = new Map<string, { readonly seq: number; readonly promise: Promise<void> }>();

/**
 * 构造会话列表单飞去重键（内部辅助）。
 * @param input 工作区编号与归档显隐开关。
 * @returns 单飞缓存键字符串。
 */
function buildMapFlightKey(input: { readonly workspaceId: string; readonly includeArchived: boolean }): string {
  let flag = '0';
  if (input.includeArchived) {
    flag = '1';
  }
  return `${input.workspaceId}::${flag}`;
}

/**
 * 在发起新会话或分叉后向工作区快照乐观插入新节点（内部辅助）。
 * @param input 目标快照、创建回执、提示词正文与思考强度。
 * @returns 插入新节点后的快照副本。
 */
function insertOptimisticNodeToSnapshot(input: {
  readonly snap: wsTypes.WorkspaceSessionMapSnapshot;
  readonly started: wsTypes.WorkspaceSessionStartResult;
  readonly promptText: string;
  readonly thinkingEffort?: types.ThinkingEffort;
}): wsTypes.WorkspaceSessionMapSnapshot {
  const { snap, started } = input;
  if (snap.nodes.some((n) => n.id === started.sessionId)) return snap;

  let forkRef: string | null = null;
  if (started.forkFromSessionId !== undefined && started.forkFromSessionId.length > 0) {
    forkRef = started.forkFromSessionId;
  }
  let nodeEffort = input.thinkingEffort;
  if (started.thinkingEffort !== undefined) {
    nodeEffort = started.thinkingEffort;
  }
  const optimisticNode: mapTypes.SessionMapNode = {
    id: started.sessionId,
    botId: started.botId,
    botName: started.botName,
    originBotId: started.botId,
    currentBotId: started.botId,
    handledBotIds: [started.botId],
    kind: started.kind,
    state: started.state,
    steps: 0,
    model: started.model,
    thinkingEffort: nodeEffort,
    createdAt: started.createdAt,
    updatedAt: started.createdAt,
    elapsedMs: 0,
    promptPreview: input.promptText.trim().slice(0, 160),
    replyPreview: '',
    messageCount: 1,
    toolCallCount: 0,
    forkFromSessionId: forkRef,
    concurrentGroup: 'wave-live',
  };
  const nextNodes = [...snap.nodes, optimisticNode];
  return { ...snap, count: nextNodes.length, nodes: nextNodes };
}

/**
 * 将单条会话标题或归档补丁响应应用到指定工作区快照（内部辅助）。
 * @param input 目标快照、补丁回执、原始归档开关参数与当前全局归档显示状态。
 * @returns 更新后的快照与是否命中标志。
 */
function applyPatchToSnapshot(input: {
  readonly snap: wsTypes.WorkspaceSessionMapSnapshot;
  readonly res: types.PatchSessionResult;
  readonly archivedArg?: boolean;
  readonly includeArchived: boolean;
}): { readonly snap: wsTypes.WorkspaceSessionMapSnapshot; readonly hit: boolean } {
  const { snap, res } = input;
  if (!snap.nodes.some((n) => n.id === res.sessionId)) return { snap, hit: false };

  let nextNodes = snap.nodes.map((node) => {
    if (node.id !== res.sessionId) return node;

    let nextState = node.state;
    if (res.archived) {
      nextState = 'archived';
    }
    if (!res.archived && node.state === 'archived') {
      nextState = 'done';
    }
    return {
      ...node,
      title: res.title,
      titleSource: res.titleSource,
      archived: res.archived,
      archivedAt: res.archivedAt,
      state: nextState,
    };
  });
  if (!input.includeArchived && res.archived) {
    nextNodes = nextNodes.filter((node) => node.id !== res.sessionId);
  }
  let nextArchivedCount = snap.archivedCount;
  if (typeof nextArchivedCount === 'number') {
    if (input.archivedArg === true) {
      nextArchivedCount += 1;
    }
    if (input.archivedArg === false && nextArchivedCount > 0) {
      nextArchivedCount -= 1;
    }
  }
  return { hit: true, snap: { ...snap, count: nextNodes.length, archivedCount: nextArchivedCount, nodes: nextNodes } };
}

/**
 * 全局工作区 Zustand 5 Store 实例。
 * 调用方：App.tsx、WorkspacesView.tsx、WorkspaceSidebar.tsx、WorkspaceSessionTree.tsx、
 *        WorkspaceFilesDrawer.tsx、WorkspaceForkBox.tsx、WorkspaceSessionChatPane.tsx、
 *        WorkspaceSessionComposer.tsx、useWorkspaceSessionDetail.ts。
 */
export const useWorkspaceStore = zustand.create<WorkspaceStoreState>((set, get) => ({
  workspaces: [],
  selectedWorkspaceId: storageUtils.readStorageString({ key: SELECTED_WORKSPACE_STORAGE_KEY }).trim(),
  loadingWorkspaces: false,
  mapSnapshot: undefined,
  mapsByWorkspaceId: {},
  loadingMap: false,
  mapError: '',
  selectedNodeId: '',
  searchKeyword: '',
  includeArchived: false,
  filesDrawerOpen: false,
  filesPath: '.',
  filesEntries: [],
  filesTruncated: false,
  loadingFiles: false,
  filesError: '',

  /** 拉取全部工作区摘要列表并自动校准有效选中工作区编号。 */
  async loadWorkspaces(input): Promise<string> {
    const silent = input !== undefined && input.silent === true;
    wsListRequestSeq += 1;
    const mySeq = wsListRequestSeq;
    if (!silent) {
      set({ loadingWorkspaces: true });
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
        storageUtils.writeStorageString({ key: SELECTED_WORKSPACE_STORAGE_KEY, value: resolvedId });
      }
      set({ workspaces: list, selectedWorkspaceId: resolvedId, loadingWorkspaces: false });
      return resolvedId;
    } catch {
      if (mySeq !== wsListRequestSeq) return get().selectedWorkspaceId;

      set({ loadingWorkspaces: false });
      return get().selectedWorkspaceId;
    }
  },

  /** 切换当前工作区上下文，复用缓存快照并保留全局搜索词与已删除开关。 */
  selectWorkspace(input): void {
    const cleanId = input.workspaceId.trim();
    if (cleanId.length === 0 || cleanId === get().selectedWorkspaceId) return;

    storageUtils.writeStorageString({ key: SELECTED_WORKSPACE_STORAGE_KEY, value: cleanId });
    wsFilesRequestSeq += 1;
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({
      selectedWorkspaceId: cleanId, selectedNodeId: '', mapSnapshot: get().mapsByWorkspaceId[cleanId],
      loadingMap: false, mapError: '', filesPath: '.', filesEntries: [],
      filesTruncated: false, loadingFiles: false, filesError: '',
    });
    if (get().filesDrawerOpen) {
      void get().loadWorkspaceFiles({ workspaceId: cleanId, subPath: '.' });
    }
  },

  /** 新建隔离工作区、刷新列表并立即切换至新建工作区上下文。 */
  async createWorkspace(input): Promise<wsTypes.WorkspaceSummary> {
    const created = await apiClient.createWorkspace(input);
    logger.logLine({
      tag: 'ACTION',
      from: 'WorkspaceStore',
      target: 'createWorkspace',
      reason: '用户新建工作区',
      detail: created.id,
    });
    await get().loadWorkspaces({ silent: true });
    get().selectWorkspace({ workspaceId: created.id });
    return created;
  },

  /** 拉取指定工作区的树形会话快照，同步写入 mapsByWorkspaceId 与当前 mapSnapshot。 */
  async loadWorkspaceMap(input): Promise<void> {
    const cleanId = input.workspaceId.trim();
    if (cleanId.length === 0) return;

    const silent = input.silent === true;
    if (silent && typeof document !== 'undefined' && document.hidden) return;

    const includeArchived = get().includeArchived;
    const flightKey = buildMapFlightKey({ workspaceId: cleanId, includeArchived });
    const existingFlight = inFlightMapPromiseByKey.get(flightKey);
    if (existingFlight !== undefined) return existingFlight.promise;

    wsMapRequestSeq += 1;
    const mySeq = wsMapRequestSeq;
    latestSeqByWsId.set(cleanId, mySeq);
    if (!silent && cleanId === get().selectedWorkspaceId) {
      set({ loadingMap: true, mapError: '' });
    }

    const flightTask = (async (): Promise<void> => {
      try {
        const data = await apiClient.fetchWorkspaceSessionMap({
          workspaceId: cleanId,
          limit: 200,
          includeArchived,
          silent,
        });
        if (latestSeqByWsId.get(cleanId) !== mySeq || get().includeArchived !== includeArchived) {
          if (!silent && cleanId === get().selectedWorkspaceId) {
            set({ loadingMap: false });
          }
          return;
        }
        set((state) => {
          const nextMaps = { ...state.mapsByWorkspaceId, [cleanId]: data };
          if (cleanId === state.selectedWorkspaceId || state.selectedWorkspaceId.length === 0) {
            return { mapsByWorkspaceId: nextMaps, mapSnapshot: data, loadingMap: false, mapError: '' };
          }
          return { mapsByWorkspaceId: nextMaps };
        });
      } catch (err: unknown) {
        if (latestSeqByWsId.get(cleanId) !== mySeq || get().includeArchived !== includeArchived) {
          if (!silent && cleanId === get().selectedWorkspaceId) {
            set({ loadingMap: false });
          }
          return;
        }
        if (cleanId === get().selectedWorkspaceId) {
          const msg = errorUtils.extractErrorMessage({ err, fallback: '拉取工作区会话目录失败' });
          set({ loadingMap: false, mapError: msg });
        }
      } finally {
        const curFlight = inFlightMapPromiseByKey.get(flightKey);
        if (curFlight !== undefined && curFlight.seq === mySeq) {
          inFlightMapPromiseByKey.delete(flightKey);
        }
      }
    })();

    inFlightMapPromiseByKey.set(flightKey, { seq: mySeq, promise: flightTask });
    return flightTask;
  },

  /** 并行批量拉取全部工作区的会话树快照，支撑全局搜索与全库已删除统计。 */
  async loadAllWorkspaceMaps(input): Promise<void> {
    const silent = input !== undefined && input.silent === true;
    if (silent && typeof document !== 'undefined' && document.hidden) return;

    const wsList = get().workspaces;
    if (wsList.length === 0) return;

    let includeArch = get().includeArchived;
    if (input !== undefined && input.includeArchived !== undefined) {
      includeArch = input.includeArchived;
    }

    wsAllMapsRequestSeq += 1;
    const mySeq = wsAllMapsRequestSeq;
    if (!silent) {
      latestNonSilentAllSeq = mySeq;
      set({ loadingMap: true, mapError: '' });
    }

    const batchResults = await Promise.all(
      wsList.map(async (ws) => {
        try {
          const snap = await apiClient.fetchWorkspaceSessionMap({
            workspaceId: ws.id,
            limit: 200,
            includeArchived: includeArch,
            silent,
          });
          return { wsId: ws.id, snap, errorMsg: '' };
        } catch (err: unknown) {
          const errorMsg = errorUtils.extractErrorMessage({ err, fallback: '拉取工作区会话目录失败' });
          return { wsId: ws.id, snap: undefined, errorMsg };
        }
      }),
    );

    if (mySeq !== wsAllMapsRequestSeq || get().includeArchived !== includeArch) {
      if (mySeq === latestNonSilentAllSeq) {
        set({ loadingMap: false });
      }
      return;
    }

    set((state) => {
      const nextMaps: Record<string, wsTypes.WorkspaceSessionMapSnapshot> = { ...state.mapsByWorkspaceId };
      let selectedErr = '';
      for (const item of batchResults) {
        if (item.snap !== undefined) {
          nextMaps[item.wsId] = item.snap;
          continue;
        }
        if (item.wsId === state.selectedWorkspaceId && item.errorMsg.length > 0) {
          selectedErr = item.errorMsg;
        }
      }
      let resolvedSnap = state.mapSnapshot;
      const nextSelectedSnap = nextMaps[state.selectedWorkspaceId];
      if (nextSelectedSnap !== undefined) {
        resolvedSnap = nextSelectedSnap;
      }
      return { mapsByWorkspaceId: nextMaps, mapSnapshot: resolvedSnap, loadingMap: false, mapError: selectedErr };
    });
  },

  /** 在指定工作区内新建根会话或从任意节点分叉子会话，立即插入乐观节点并静默同步。 */
  async startOrForkSession(input): Promise<wsTypes.WorkspaceSessionStartResult> {
    const started = await apiClient.startOrForkWorkspaceSession(input);
    const targetWs = input.workspaceId.trim();
    logger.logLine({
      tag: 'ACTION',
      from: 'WorkspaceStore',
      target: 'startOrForkSession',
      reason: '用户在工作区发起或分叉会话',
      detail: `ws=${targetWs} session=${started.sessionId}`,
    });

    set((state) => {
      const existingSnap = state.mapsByWorkspaceId[targetWs];
      let nextMaps = state.mapsByWorkspaceId;
      let nextSelectedSnap = state.mapSnapshot;
      let sourceSnap = existingSnap;
      if (sourceSnap === undefined && state.selectedWorkspaceId === targetWs) {
        sourceSnap = state.mapSnapshot;
      }
      if (sourceSnap !== undefined) {
        const updated = insertOptimisticNodeToSnapshot({
          snap: sourceSnap,
          started,
          promptText: input.text,
          thinkingEffort: input.thinkingEffort,
        });
        if (existingSnap !== undefined) {
          nextMaps = { ...state.mapsByWorkspaceId, [targetWs]: updated };
        }
        if (state.selectedWorkspaceId === targetWs) {
          nextSelectedSnap = updated;
        }
      }
      if (state.selectedWorkspaceId === targetWs) {
        return { selectedNodeId: started.sessionId, mapSnapshot: nextSelectedSnap, mapsByWorkspaceId: nextMaps };
      }
      return { mapsByWorkspaceId: nextMaps };
    });

    inFlightMapPromiseByKey.clear();
    const wsProm = get().loadWorkspaces({ silent: true });
    const mapProm = get().loadWorkspaceMap({ workspaceId: targetWs, silent: true });
    await Promise.all([wsProm, mapProm]);
    return started;
  },

  /** 局部更新任意工作区会话标题或归档状态，同步更新全部缓存快照并静默回刷。 */
  async patchSession(input): Promise<types.PatchSessionResult> {
    const cleanId = input.sessionId.trim();
    const res = await apiClient.patchSession({ sessionId: cleanId, archived: input.archived, title: input.title });
    logger.logLine({
      tag: 'ACTION',
      from: 'WorkspaceStore',
      target: 'patchSession',
      reason: '更新工作区会话标题或归档状态',
      detail: `session=${cleanId} archived=${String(res.archived)}`,
    });

    const curWsId = get().selectedWorkspaceId;
    const includeArch = get().includeArchived;
    const affectedWsIds: string[] = [];

    set((state) => {
      const nextMaps: Record<string, wsTypes.WorkspaceSessionMapSnapshot> = { ...state.mapsByWorkspaceId };
      for (const [wsId, snap] of Object.entries(state.mapsByWorkspaceId)) {
        const patched = applyPatchToSnapshot({ snap, res, archivedArg: input.archived, includeArchived: includeArch });
        if (patched.hit) {
          nextMaps[wsId] = patched.snap;
          affectedWsIds.push(wsId);
        }
      }
      let nextSelectedSnap = state.mapSnapshot;
      if (curWsId.length > 0 && nextMaps[curWsId] !== undefined) {
        nextSelectedSnap = nextMaps[curWsId];
      }
      if (nextSelectedSnap !== undefined && nextSelectedSnap === state.mapSnapshot) {
        const pCur = applyPatchToSnapshot({
          snap: nextSelectedSnap,
          res,
          archivedArg: input.archived,
          includeArchived: includeArch,
        });
        if (pCur.hit) {
          nextSelectedSnap = pCur.snap;
        }
      }
      let nextSelectedNodeId = state.selectedNodeId;
      if (res.archived && !includeArch && state.selectedNodeId === cleanId) {
        nextSelectedNodeId = '';
      }
      return { mapsByWorkspaceId: nextMaps, mapSnapshot: nextSelectedSnap, selectedNodeId: nextSelectedNodeId };
    });

    inFlightMapPromiseByKey.clear();
    for (const wsId of affectedWsIds) {
      void get().loadWorkspaceMap({ workspaceId: wsId, silent: true });
    }
    if (affectedWsIds.length === 0 && curWsId.length > 0) {
      void get().loadWorkspaceMap({ workspaceId: curWsId, silent: true });
    }
    void get().loadWorkspaces({ silent: true });
    return res;
  },

  /** 展开工作区安全相对文件抽屉并立即拉取当前路径下的文件条目。 */
  openFilesDrawer(): void {
    set({ filesDrawerOpen: true, filesError: '' });
    const wsId = get().selectedWorkspaceId;
    if (wsId.length > 0) {
      void get().loadWorkspaceFiles({ workspaceId: wsId, subPath: get().filesPath });
    }
  },

  /** 关闭工作区相对文件浏览抽屉。 */
  closeFilesDrawer(): void {
    set({ filesDrawerOpen: false });
  },

  /** 拉取指定工作区下相对目录的文件条目清单（带请求序号防乱序覆盖）。 */
  async loadWorkspaceFiles(input): Promise<void> {
    const cleanId = input.workspaceId.trim();
    if (cleanId.length === 0) return;

    const curSelectedBefore = get().selectedWorkspaceId;
    if (curSelectedBefore.length > 0 && curSelectedBefore !== cleanId) return;

    wsFilesRequestSeq += 1;
    const mySeq = wsFilesRequestSeq;
    set({ loadingFiles: true, filesError: '' });
    try {
      const { subPath, silent } = input;
      const res = await apiClient.fetchWorkspaceFiles({ workspaceId: cleanId, subPath, silent });
      if (mySeq !== wsFilesRequestSeq || get().selectedWorkspaceId !== cleanId) {
        if (mySeq === wsFilesRequestSeq) {
          set({ loadingFiles: false });
        }
        return;
      }
      set({
        filesPath: res.path, filesEntries: res.entries, filesTruncated: res.truncated,
        loadingFiles: false, filesError: '',
      });
    } catch (err: unknown) {
      if (mySeq !== wsFilesRequestSeq || get().selectedWorkspaceId !== cleanId) return;

      const filesError = errorUtils.extractErrorMessage({ err, fallback: '读取工作区文件清单失败' });
      set({ loadingFiles: false, filesError });
    }
  },

  /** 选中工作区树形会话中的指定节点或传空串进入右侧新对话界面，切换或清空时自动收起旧轨迹抽屉。 */
  selectNode(input): void {
    const cleanId = input.sessionId.trim();
    const logStore = sessionLogStoreMod.useSessionLogStore.getState();
    if (logStore.open && (cleanId.length === 0 || logStore.targetSessionId !== cleanId)) {
      logStore.closeSessionLog();
    }
    set({ selectedNodeId: cleanId });
  },

  /** 更新全局树形会话关键词实时过滤文本。 */
  setSearchKeyword(input): void {
    set({ searchKeyword: input.keyword });
  },

  /** 切换全局是否展示已删除/已归档会话开关，并立即并行重拉全部工作区会话树。 */
  setIncludeArchived(input): void {
    if (get().includeArchived === input.includeArchived) return;

    wsMapRequestSeq += 1;
    wsAllMapsRequestSeq += 1;
    inFlightMapPromiseByKey.clear();
    set({ includeArchived: input.includeArchived });
    void get().loadAllWorkspaceMaps({ includeArchived: input.includeArchived, silent: false });
  },
}));
