/**
 * 积木 AI 独立手机端工作区导航页全局状态切片（Zustand 5）：
 * 1. 管理工作区列表、当前选中工作区（优先 default）、一级树形会话目录、二级全屏会话钻取态；
 * 2. 支持搜索过滤、显示已删除（includeArchived=1）、会话改名/归档/恢复、新建/分叉与相对文件抽屉；
 * 3. 调用方：web-mobile/App.tsx、web-mobile/stores/JumpHelper.ts、
 *           web-mobile/stores/ChatPollHelper.ts、web-mobile/views/workspaces/*。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import type * as wsTypes from '../types/WorkspaceTypes.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as storageUtils from '../utils/StorageUtils.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';

/** localStorage 记录上次选中工作区 ID 的键名。 */
const MOBILE_WORKSPACE_KEY = 'jimubots.mobile.selectedWorkspace';

/** 手机端工作区全局 Zustand 5 状态切片与动作契约。 */
export interface WorkspaceStoreState {
  /** 全部可用工作区摘要列表。 */
  readonly workspaces: readonly wsTypes.WorkspaceSummary[];
  /** 当前选中的工作区 ID。 */
  readonly selectedWorkspaceId: string;
  /** 是否正在拉取工作区列表。 */
  readonly loadingWorkspaces: boolean;
  /** 当前选中工作区的树形会话快照。 */
  readonly mapSnapshot: wsTypes.WorkspaceSessionMapSnapshot | undefined;
  /** 是否正在拉取当前工作区会话树。 */
  readonly loadingMap: boolean;
  /** 最近一次拉取会话树失败的中文错误提示。 */
  readonly mapError: string;
  /** 当前选中的 20 位会话节点 ID（空串表示新建根会话草稿态）。 */
  readonly selectedNodeId: string;
  /** 手机端两级钻取控制标记（false 停留一级树目录，true 进入二级全屏对话页）。 */
  readonly inSessionView: boolean;
  /** 一级树形会话搜索关键词过滤文本。 */
  readonly searchKeyword: string;
  /** 是否显示已删除/已归档会话开关。 */
  readonly includeArchived: boolean;
  /** 工作区安全相对文件抽屉是否展开。 */
  readonly filesDrawerOpen: boolean;
  /** 当前文件浏览器所在相对路径。 */
  readonly filesPath: string;
  /** 当前目录文件与子目录条目列表。 */
  readonly filesEntries: readonly wsTypes.WorkspaceFileEntry[];
  /** 当前目录条目列表是否达到 200 项截断上限。 */
  readonly filesTruncated: boolean;
  /** 是否正在拉取相对文件清单。 */
  readonly loadingFiles: boolean;
  /** 文件清单加载失败提示文本。 */
  readonly filesError: string;
  /** 刷新全部工作区列表并自动校准有效选中工作区（优先 default）。 */
  readonly loadWorkspaces: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<string>;
  /** 切换当前选中的工作区上下文并退回一级树目录。 */
  readonly selectWorkspace: (input: {
    /** 目标工作区唯一 ID。 */
    readonly workspaceId: string;
  }) => void;
  /** 创建新隔离工作区并切换进入该工作区。 */
  readonly createWorkspace: (input: wsTypes.CreateWorkspaceInput) => Promise<wsTypes.WorkspaceSummary>;
  /** 拉取指定工作区的树形会话快照。 */
  readonly loadWorkspaceMap: (input: {
    /** 目标工作区 ID。 */
    readonly workspaceId: string;
    /** 是否静默轮询拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 在工作区内发起根会话或从任意同工作区节点分叉子会话，并进入二级会话详情。 */
  readonly startOrForkSession: (
    input: wsTypes.StartWorkspaceSessionInput,
  ) => Promise<wsTypes.WorkspaceSessionStartResult>;
  /** 更新工作区会话标题或归档隐藏/恢复状态（PATCH /api/sessions/:id）。 */
  readonly patchSession: (input: types.PatchSessionInput) => Promise<types.PatchSessionResult>;
  /** 打开工作区文件浏览抽屉并加载文件列表。 */
  readonly openFilesDrawer: () => void;
  /** 关闭工作区文件浏览抽屉。 */
  readonly closeFilesDrawer: () => void;
  /** 加载指定工作区相对目录下的安全文件清单。 */
  readonly loadWorkspaceFiles: (input: {
    /** 目标工作区 ID。 */
    readonly workspaceId: string;
    /** 可选相对子目录路径。 */
    readonly subPath?: string;
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 选中并钻取进入指定 20 位会话全屏多轮对话页。 */
  readonly enterSessionView: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 进入二级「+ 新对话」全屏界面（清空旧选中节点）。 */
  readonly enterNewSessionView: () => void;
  /** 返回一级树形会话目录页。 */
  readonly exitSessionView: () => void;
  /** 更新树形会话搜索关键词过滤输入文本。 */
  readonly setSearchKeyword: (input: {
    /** 最新搜索关键词。 */
    readonly keyword: string;
  }) => void;
  /** 切换是否显示已删除/已归档会话并立即刷新当前工作区会话树。 */
  readonly setIncludeArchived: (input: {
    /** 目标显隐布尔值。 */
    readonly includeArchived: boolean;
  }) => void;
}

/** 递增工作区列表请求序号。 */
let wsListRequestSeq = 0;

/** 递增工作区会话树请求序号。 */
let wsMapRequestSeq = 0;

/** 最新一次非静默工作区会话树请求序号。 */
let latestNonSilentMapSeq = 0;

/** 递增工作区文件请求序号。 */
let wsFilesRequestSeq = 0;

/** 按「工作区::归档开关」单飞去重池。 */
const inFlightMapPromiseByKey = new Map<string, {
  readonly seq: number;
  readonly promise: Promise<void>;
}>();

/**
 * 构造会话列表单飞去重键（内部辅助）。
 * @param input 工作区编号与归档显隐开关。
 * @returns 单飞缓存键字符串。
 */
function buildMapFlightKey(input: {
  /** 工作区 ID。 */
  readonly workspaceId: string;
  /** 是否包含已归档会话。 */
  readonly includeArchived: boolean;
}): string {
  let flag = '0';
  if (input.includeArchived) {
    flag = '1';
  }
  return `${input.workspaceId}::${flag}`;
}

/**
 * 手机端工作区全局 Zustand 5 Store 实例。
 * 调用方：web-mobile/App.tsx、JumpHelper.ts、web-mobile/views/workspaces/*。
 */
export const useWorkspaceStore = zustand.create<WorkspaceStoreState>((set, get) => ({
  workspaces: [],
  selectedWorkspaceId: storageUtils.readStorageString({ key: MOBILE_WORKSPACE_KEY }).trim(),
  loadingWorkspaces: false,
  mapSnapshot: undefined,
  loadingMap: false,
  mapError: '',
  selectedNodeId: '',
  inSessionView: false,
  searchKeyword: '',
  includeArchived: false,
  filesDrawerOpen: false,
  filesPath: '.',
  filesEntries: [],
  filesTruncated: false,
  loadingFiles: false,
  filesError: '',

  /** 拉取全部工作区摘要列表并优先锁定上次选中或 default 工作区。 */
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
      if (resolvedId.length === 0 && list.some((w) => w.id === 'default')) {
        resolvedId = 'default';
      }
      if (resolvedId.length === 0 && list.length > 0 && list[0] !== undefined) {
        resolvedId = list[0].id;
      }
      if (resolvedId.length > 0) {
        storageUtils.writeStorageString({ key: MOBILE_WORKSPACE_KEY, value: resolvedId });
      }
      set({ workspaces: list, selectedWorkspaceId: resolvedId, loadingWorkspaces: false });
      return resolvedId;
    } catch {
      if (mySeq !== wsListRequestSeq) return get().selectedWorkspaceId;

      set({ loadingWorkspaces: false });
      return get().selectedWorkspaceId;
    }
  },

  /** 切换当前工作区上下文，退回一级目录并重置树快照与文件列表。 */
  selectWorkspace(input): void {
    const cleanId = input.workspaceId.trim();
    if (cleanId.length === 0 || cleanId === get().selectedWorkspaceId) return;

    storageUtils.writeStorageString({ key: MOBILE_WORKSPACE_KEY, value: cleanId });
    wsMapRequestSeq += 1;
    wsFilesRequestSeq += 1;
    inFlightMapPromiseByKey.clear();
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({
      selectedWorkspaceId: cleanId,
      selectedNodeId: '',
      inSessionView: false,
      mapSnapshot: undefined,
      loadingMap: false,
      mapError: '',
      searchKeyword: '',
      includeArchived: false,
      filesPath: '.',
      filesEntries: [],
      filesTruncated: false,
      loadingFiles: false,
      filesError: '',
    });

    if (get().filesDrawerOpen) {
      void get().loadWorkspaceFiles({ workspaceId: cleanId, subPath: '.' });
    }
  },

  /** 新建隔离工作区、刷新列表并立即切换至新建工作区。 */
  async createWorkspace(input): Promise<wsTypes.WorkspaceSummary> {
    const created = await apiClient.createWorkspace(input);
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileWorkspaceStore',
      target: 'createWorkspace',
      reason: '用户在手机端新建工作区',
      detail: created.id,
    });
    await get().loadWorkspaces({ silent: true });
    get().selectWorkspace({ workspaceId: created.id });
    return created;
  },

  /** 拉取指定工作区的树形会话快照。 */
  async loadWorkspaceMap(input): Promise<void> {
    const cleanId = input.workspaceId.trim();
    if (cleanId.length === 0) return;

    const curSelectedBefore = get().selectedWorkspaceId;
    if (curSelectedBefore.length > 0 && curSelectedBefore !== cleanId) return;

    const silent = input.silent === true;
    if (silent && typeof document !== 'undefined' && document.hidden) return;

    const includeArchived = get().includeArchived;
    const flightKey = buildMapFlightKey({ workspaceId: cleanId, includeArchived });
    const existingFlight = inFlightMapPromiseByKey.get(flightKey);
    if (existingFlight !== undefined) return existingFlight.promise;

    wsMapRequestSeq += 1;
    const mySeq = wsMapRequestSeq;
    if (!silent) {
      latestNonSilentMapSeq = mySeq;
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
        const curSelectedAfter = get().selectedWorkspaceId;
        const stillMatches =
          (curSelectedAfter.length === 0 || curSelectedAfter === cleanId)
          && get().includeArchived === includeArchived;
        if (!stillMatches || mySeq !== wsMapRequestSeq) {
          if (mySeq === latestNonSilentMapSeq) {
            set({ loadingMap: false });
          }
          return;
        }
        set({ mapSnapshot: data, loadingMap: false, mapError: '' });
      } catch (err: unknown) {
        const curSelectedAfter = get().selectedWorkspaceId;
        const stillMatches =
          (curSelectedAfter.length === 0 || curSelectedAfter === cleanId)
          && get().includeArchived === includeArchived;
        if (!stillMatches || mySeq !== wsMapRequestSeq) {
          if (mySeq === latestNonSilentMapSeq) {
            set({ loadingMap: false });
          }
          return;
        }
        set({
          loadingMap: false,
          mapError: errorUtils.extractErrorMessage({ err, fallback: '拉取工作区会话目录失败' }),
        });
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

  /** 在工作区内新建根会话或分叉子会话，立即插入乐观节点并切入二级全屏会话页。 */
  async startOrForkSession(input): Promise<wsTypes.WorkspaceSessionStartResult> {
    const started = await apiClient.startOrForkWorkspaceSession(input);
    const targetWs = input.workspaceId.trim();
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileWorkspaceStore',
      target: 'startOrForkSession',
      reason: '用户在手机端工作区发起或分叉会话',
      detail: `ws=${targetWs} session=${started.sessionId}`,
    });
    if (get().selectedWorkspaceId === targetWs) {
      const curSnap = get().mapSnapshot;
      let nextSnap = curSnap;
      if (curSnap !== undefined && curSnap.workspaceId === targetWs) {
        const exists = curSnap.nodes.some((n) => n.id === started.sessionId);
        if (!exists) {
          let forkRef: string | null = null;
          if (started.forkFromSessionId !== undefined && started.forkFromSessionId.length > 0) {
            forkRef = started.forkFromSessionId;
          }
          const optimisticNode: wsTypes.SessionMapNode = {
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
            createdAt: started.createdAt,
            updatedAt: started.createdAt,
            elapsedMs: 0,
            promptPreview: input.text.trim().slice(0, 160),
            replyPreview: '',
            messageCount: 1,
            toolCallCount: 0,
            forkFromSessionId: forkRef,
            concurrentGroup: 'wave-live',
          };
          const nextNodes = [...curSnap.nodes, optimisticNode];
          nextSnap = { ...curSnap, count: nextNodes.length, nodes: nextNodes };
        }
      }
      set({ selectedNodeId: started.sessionId, inSessionView: true, mapSnapshot: nextSnap });
      wsMapRequestSeq += 1;
      inFlightMapPromiseByKey.clear();
      await Promise.all([
        get().loadWorkspaces({ silent: true }),
        get().loadWorkspaceMap({ workspaceId: targetWs, silent: true }),
      ]);
      return started;
    }
    await get().loadWorkspaces({ silent: true });
    return started;
  },

  /** 局部更新会话标题或归档隐藏/恢复状态，立即更新本地快照并静默回刷。 */
  async patchSession(input): Promise<types.PatchSessionResult> {
    const cleanId = input.sessionId.trim();
    const res = await apiClient.patchSession({
      sessionId: cleanId,
      archived: input.archived,
      title: input.title,
    });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileWorkspaceStore',
      target: 'patchSession',
      reason: '手机端更新工作区会话标题或归档状态',
      detail: `session=${cleanId} archived=${String(res.archived)}`,
    });

    const curWsId = get().selectedWorkspaceId;
    const includeArch = get().includeArchived;
    const curSnap = get().mapSnapshot;
    if (curSnap !== undefined && curSnap.workspaceId === curWsId) {
      let nextNodes = curSnap.nodes.map((node) => {
        if (node.id !== cleanId) return node;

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
      if (!includeArch && res.archived) {
        nextNodes = nextNodes.filter((node) => node.id !== cleanId);
      }
      let nextArchivedCount = curSnap.archivedCount;
      if (typeof nextArchivedCount === 'number') {
        if (input.archived === true) {
          nextArchivedCount += 1;
        }
        if (input.archived === false && nextArchivedCount > 0) {
          nextArchivedCount -= 1;
        }
      }
      set({
        mapSnapshot: {
          ...curSnap,
          count: nextNodes.length,
          archivedCount: nextArchivedCount,
          nodes: nextNodes,
        },
      });
    }

    if (res.archived && !includeArch && get().selectedNodeId === cleanId) {
      sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
      set({ selectedNodeId: '', inSessionView: false });
    }

    if (curWsId.length > 0) {
      wsMapRequestSeq += 1;
      inFlightMapPromiseByKey.clear();
      void get().loadWorkspaceMap({ workspaceId: curWsId, silent: true });
      void get().loadWorkspaces({ silent: true });
    }
    return res;
  },

  /** 展开工作区安全相对文件抽屉并立即拉取当前路径条目。 */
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

  /** 拉取指定工作区下相对目录的文件条目清单。 */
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

      set({
        loadingFiles: false,
        filesError: errorUtils.extractErrorMessage({ err, fallback: '读取工作区文件清单失败' }),
      });
    }
  },

  /** 钻取进入指定 20 位会话的二级全屏多轮对话页。 */
  enterSessionView(input): void {
    const cleanId = input.sessionId.trim();
    if (cleanId.length === 0) return;

    const logStore = sessionLogStoreMod.useSessionLogStore.getState();
    if (logStore.open && logStore.targetSessionId !== cleanId) {
      logStore.closeSessionLog();
    }
    set({ selectedNodeId: cleanId, inSessionView: true });
  },

  /** 进入工作区二级「+ 新对话」空白引导页。 */
  enterNewSessionView(): void {
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({ selectedNodeId: '', inSessionView: true });
  },

  /** 从二级全屏会话页返回一级工作区树形目录。 */
  exitSessionView(): void {
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({ inSessionView: false });
  },

  /** 更新树形会话关键词实时过滤文本。 */
  setSearchKeyword(input): void {
    set({ searchKeyword: input.keyword });
  },

  /** 切换是否展示已删除/已归档会话开关，并立刻重拉工作区会话树。 */
  setIncludeArchived(input): void {
    if (get().includeArchived === input.includeArchived) return;

    wsMapRequestSeq += 1;
    inFlightMapPromiseByKey.clear();
    set({ includeArchived: input.includeArchived });
    const wsId = get().selectedWorkspaceId;
    if (wsId.length > 0) {
      void get().loadWorkspaceMap({ workspaceId: wsId, silent: false });
    }
  },
}));
