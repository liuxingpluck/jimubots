/**
 * 积木 AI 「工作区」导航页清爽两栏主视图组件（WorkspacesView）：
 * 1. 左栏（约 280px~340px 可向右拖宽 + 窄屏抽屉）：展示可折叠工作区与嵌入式紧凑树形会话目录；
 * 2. 右栏（占满剩余全部宽屏）：直接承载真多轮对话界面（未选会话即常规新对话态，选中即完整多轮上下文）；
 * 3. 挂载右侧「工作区文件」安全相对文件浏览抽屉，共用统一执行轨迹抽屉；
 * 4. 挂载方：web/App.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as sessionLogDrawer from '../../shared/SessionLogDrawer.tsx';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as mapStoreMod from '../../stores/MapStore.ts';
import * as sessionLogStoreMod from '../../stores/SessionLogStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import type * as types from '../../types/Types.ts';
import * as filesDrawer from './WorkspaceFilesDrawer.tsx';
import * as wsChatPane from './WorkspaceSessionChatPane.tsx';
import * as wsSidebar from './WorkspaceSidebar.tsx';

/** 工作区树形会话目录后台静默轮询周期（2 秒）。 */
const WS_MAP_LIVE_POLL_MS = 2_000;

/** 工作区两栏左侧边栏默认宽度（像素，处于 280~340px 区间）。 */
const WS_SIDEBAR_DEFAULT_WIDTH = 312;

/** 工作区左侧边栏最小允许宽度（像素）。 */
const WS_SIDEBAR_MIN_WIDTH = 260;

/** 工作区左侧边栏最大允许向右拖宽像素值。 */
const WS_SIDEBAR_MAX_WIDTH = 520;

/** 工作区左侧边栏宽度 localStorage 存储键名。 */
const WS_SIDEBAR_WIDTH_STORAGE_KEY = 'jb:workspace:sidebar-width';

/** 工作区主视图组件属性契约。 */
export interface WorkspacesViewProps {
  /** 窄屏模式下工作区侧栏抽屉开关。 */
  readonly mobileSidebarOpen: boolean;
  /** 关闭窄屏侧栏抽屉回调函数。 */
  readonly onCloseMobileSidebar: () => void;
}

/**
 * 渲染工作区导航页清爽两栏主界面（左侧工作区树形目录 | 右侧宽屏真多轮对话 + 文件浏览抽屉）。
 * 挂载方：web/App.tsx。
 * @param props 移动端侧栏抽屉开关与关闭回调属性。
 * @returns 工作区两栏主界面 JSX 元素。
 */
export function WorkspacesView(props: WorkspacesViewProps): react.JSX.Element {

  //==========================================================
  //  1. 订阅工作区、树形会话快照与全局跳转 Store 状态
  //==========================================================
  /** 点击树行分叉快捷图标时递增，通知右侧聊天区自动展开并聚焦分叉表单。 */
  const [focusForkTick, setFocusForkTick] = react.useState<number>(0);
  /** 记录上一次触发侧栏运行路数徽标静默刷新的快照键（防同快照重复请求）。 */
  const lastBadgeSyncRef = react.useRef<string>('');

  /** 左侧工作区与树形会话侧边栏向右拖宽句柄。 */
  const sidebarResize = paneResize.usePaneResize({
    storageKey: WS_SIDEBAR_WIDTH_STORAGE_KEY,
    defaultWidth: WS_SIDEBAR_DEFAULT_WIDTH,
    minWidth: WS_SIDEBAR_MIN_WIDTH,
    getMaxWidth: () => WS_SIDEBAR_MAX_WIDTH,
    edge: 'right',
  });

  const stopSessionById = chatStoreMod.useChatStore((state) => state.stopSessionById);
  const locateSessionInStream = chatStoreMod.useChatStore((state) => state.locateSessionInStream);
  const openSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.openSessionLog);
  const setWorkspaceView = mapStoreMod.useMapStore((state) => state.setWorkspaceView);
  const setActiveNav = uiStoreMod.useUiStore((state) => state.setActiveNav);

  const workspaces = workspaceStoreMod.useWorkspaceStore((state) => state.workspaces);
  const selectedWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedWorkspaceId);
  const mapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);
  const mapsByWorkspaceId = workspaceStoreMod.useWorkspaceStore((state) => state.mapsByWorkspaceId);
  const selectedNodeId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedNodeId);

  const loadWorkspaces = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaces);
  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const loadAllWorkspaceMaps = workspaceStoreMod.useWorkspaceStore((state) => state.loadAllWorkspaceMaps);
  const openFilesDrawer = workspaceStoreMod.useWorkspaceStore((state) => state.openFilesDrawer);
  const selectNode = workspaceStoreMod.useWorkspaceStore((state) => state.selectNode);
  const logOpen = sessionLogStoreMod.useSessionLogStore((state) => state.open);
  const logTargetSessionId = sessionLogStoreMod.useSessionLogStore((state) => state.targetSessionId);
  const closeSessionLog = sessionLogStoreMod.useSessionLogStore((state) => state.closeSessionLog);

  const workspaceIdsKey = workspaces.map((ws) => ws.id).join(',');

  //==========================================================
  //  2. 维持全部工作区树形目录并行加载、2 秒静默轮询与运行徽标同步
  //==========================================================
  react.useEffect(() => {
    if (logOpen && (selectedNodeId.length === 0 || logTargetSessionId !== selectedNodeId)) {
      closeSessionLog();
    }
  }, [logOpen, selectedNodeId, logTargetSessionId, closeSessionLog]);

  react.useEffect(() => {
    if (workspaceIdsKey.length === 0) return;

    void loadAllWorkspaceMaps({ silent: false });
  }, [workspaceIdsKey, loadAllWorkspaceMaps]);

  react.useEffect(() => {
    if (selectedWorkspaceId.length === 0 || mapsByWorkspaceId[selectedWorkspaceId] !== undefined) {
      return;
    }

    void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: false });
  }, [selectedWorkspaceId, mapsByWorkspaceId, loadWorkspaceMap]);

  react.useEffect(() => {
    if (workspaceIdsKey.length === 0 && selectedWorkspaceId.length === 0) return undefined;

    const timerId = window.setInterval(() => {
      if (workspaceIdsKey.length > 0) {
        void loadAllWorkspaceMaps({ silent: true });
        return;
      }
      if (selectedWorkspaceId.length > 0) {
        void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: true });
      }
    }, WS_MAP_LIVE_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [workspaceIdsKey, selectedWorkspaceId, loadAllWorkspaceMaps, loadWorkspaceMap]);

  /** 当前选中的工作区元数据对象。 */
  const selectedWs = react.useMemo(() => {
    return workspaces.find((item) => item.id === selectedWorkspaceId);
  }, [workspaces, selectedWorkspaceId]);

  react.useEffect(() => {
    if (selectedWs === undefined || mapSnapshot === undefined) return;
    if (mapSnapshot.workspaceId !== selectedWorkspaceId) return;

    const mapRunning = mapSnapshot.nodes.filter((n) => n.state === 'running').length;
    if (mapRunning === selectedWs.runningCount) {
      lastBadgeSyncRef.current = '';
      return;
    }

    const syncKey = `${selectedWorkspaceId}:${String(mapSnapshot.generatedAt)}:${String(mapRunning)}`;
    if (lastBadgeSyncRef.current === syncKey) return;

    lastBadgeSyncRef.current = syncKey;
    void loadWorkspaces({ silent: true });
  }, [selectedWs, mapSnapshot, selectedWorkspaceId, loadWorkspaces]);

  /** 当前工作区图谱节点数组（优先读取 mapsByWorkspaceId，向后回退 mapSnapshot）。 */
  const activeWsMap = react.useMemo(() => {
    const byId = mapsByWorkspaceId[selectedWorkspaceId];
    if (byId !== undefined) return byId;

    if (mapSnapshot !== undefined && mapSnapshot.workspaceId === selectedWorkspaceId) {
      return mapSnapshot;
    }
    return undefined;
  }, [mapsByWorkspaceId, mapSnapshot, selectedWorkspaceId]);

  const rawNodes = react.useMemo(() => {
    if (activeWsMap !== undefined) return activeWsMap.nodes;

    return [];
  }, [activeWsMap]);

  /** 当前选中的会话节点完整摘要（传递给右侧宽屏真多轮聊天区）。 */
  const selectedNodeData = react.useMemo(() => {
    if (selectedNodeId.length === 0) return undefined;

    return rawNodes.find((item) => item.id === selectedNodeId);
  }, [rawNodes, selectedNodeId]);

  let wsTitle = '工作区';
  let wsRelPath = '';
  let defaultBotId = '';
  let runningCount = 0;
  if (selectedWs !== undefined) {
    wsTitle = selectedWs.name;
    wsRelPath = selectedWs.rootRelPath;
    defaultBotId = selectedWs.defaultBotId;
    runningCount = selectedWs.runningCount;
  }
  if (mapSnapshot !== undefined && mapSnapshot.workspaceId === selectedWorkspaceId) {
    runningCount = mapSnapshot.nodes.filter((n) => n.state === 'running').length;
  }

  //==========================================================
  //  3. 组装轨迹抽屉、跨栏定位、树行分叉与停止会话交互回调
  //==========================================================
  /** 点击右侧聊天区「时间轨迹 / 链路矩阵」打开共用执行轨迹抽屉。 */
  const handleInspectLog = react.useCallback(
    (args: {
      /** 目标 20 位会话编号。 */
      readonly sessionId: string;
      /** 可选初始轨迹视图模式。 */
      readonly viewMode?: types.SessionLogViewMode;
    }): void => {
      const matchedNode = rawNodes.find((item) => item.id === args.sessionId);
      let nodeModel = '';
      let nodeRunning = false;
      if (matchedNode !== undefined) {
        nodeModel = matchedNode.model;
        nodeRunning = matchedNode.state === 'running';
      }
      void openSessionLog({
        sessionId: args.sessionId,
        viewMode: args.viewMode,
        model: nodeModel,
        isRunning: nodeRunning,
      });
    },
    [rawNodes, openSessionLog],
  );

  /** 点击「Bot 对话流」切回对应机器人对话流并滚动高亮该会话。 */
  const handleLocateChat = react.useCallback(
    (args: {
      /** 目标 20 位会话编号。 */
      readonly sessionId: string;
    }): void => {
      const target = rawNodes.find((n) => n.id === args.sessionId);
      let botId = '';
      if (target !== undefined) {
        botId = target.currentBotId.trim();
        if (botId.length === 0) {
          botId = target.botId.trim();
        }
      }
      setWorkspaceView({ view: 'chat' });
      if (botId.length > 0) {
        chatStoreMod.switchActiveBot({ botId });
      }
      setActiveNav({ nav: 'bots' });
      locateSessionInStream({ sessionId: args.sessionId });
    },
    [rawNodes, setWorkspaceView, setActiveNav, locateSessionInStream],
  );

  /** 点击左侧树行分叉按钮：选中该节点并触发右侧折叠分叉表单展开与聚焦。 */
  const handleForkNode = react.useCallback(
    (args: {
      /** 待分叉的父会话编号。 */
      readonly sessionId: string;
    }): void => {
      selectNode({ sessionId: args.sessionId });
      setFocusForkTick((prev) => prev + 1);
    },
    [selectNode],
  );

  /** 主动停止指定运行中会话并静默刷新当前工作区会话树与列表摘要。 */
  const handleStopNode = react.useCallback(
    (args: {
      /** 待停止的 20 位会话编号。 */
      readonly sessionId: string;
    }): void => {
      void stopSessionById({ sessionId: args.sessionId }).then(() => {
        if (selectedWorkspaceId.length > 0) {
          void loadWorkspaceMap({ workspaceId: selectedWorkspaceId, silent: true });
          void loadWorkspaces({ silent: true });
        }
      });
    },
    [stopSessionById, selectedWorkspaceId, loadWorkspaceMap, loadWorkspaces],
  );

  let sidebarClass = 'jb-sidebar jb-ws-left-pane';
  let sidebarResizerClass = 'jb-pane-resizer jb-pane-resizer--right';
  if (sidebarResize.isResizing) {
    sidebarClass += ' is-resizing';
    sidebarResizerClass += ' is-active';
  }

  //==========================================================
  //  4. 渲染清爽两栏（左：工作区+树形目录 | 右：宽屏真多轮对话）与文件抽屉
  //==========================================================
  return (
    <div className="jb-workspace">
      <aside
        className={sidebarClass}
        style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }}
        aria-label="工作区与树形会话目录侧边栏"
      >
        <wsSidebar.WorkspaceSidebar onForkNode={handleForkNode} />
        <div
          className={sidebarResizerClass}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整工作区侧栏宽度（双击恢复默认）"
          title="拖动调整工作区侧栏宽度，双击恢复默认"
          onPointerDown={sidebarResize.handlePointerDown}
          onDoubleClick={sidebarResize.handleResetWidth}
        />
      </aside>

      <antd.Drawer
        title="工作区与会话目录"
        placement="left"
        size={312}
        open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
        <wsSidebar.WorkspaceSidebar
          onForkNode={handleForkNode}
          onAfterSelect={props.onCloseMobileSidebar}
        />
      </antd.Drawer>

      <wsChatPane.WorkspaceSessionChatPane
        workspaceId={selectedWorkspaceId}
        workspaceTitle={wsTitle}
        workspaceRelPath={wsRelPath}
        defaultBotId={defaultBotId}
        runningCount={runningCount}
        node={selectedNodeData}
        workspaceNodes={rawNodes}
        focusForkTick={focusForkTick}
        onOpenFiles={openFilesDrawer}
        onSelectNode={selectNode}
        onLocateChat={handleLocateChat}
        onInspectLog={handleInspectLog}
        onStopSession={handleStopNode}
      />

      <filesDrawer.WorkspaceFilesDrawer />
      {selectedNodeId.length > 0 && <sessionLogDrawer.SessionLogDrawer />}
    </div>
  );
}
