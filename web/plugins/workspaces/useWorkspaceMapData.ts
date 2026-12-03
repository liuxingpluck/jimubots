/**
 * 积木 AI 工作区地图数据与交互编排自定义 Hook（useWorkspaceMapData）：
 * 封装工作区地图轮询、过滤排版、空间视口适配、多级血缘高亮与节点操作回调，
 * 使 WorkspaceMapPanel 专注声明式画布渲染（保持视图组件 ≤ 280 行）。
 */
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';
import * as mapLayout from '../session-map/MapLayout.ts';
import * as mapStoreHelper from '../session-map/MapStoreHelper.ts';
import * as gesturesHook from '../session-map/useCanvasGestures.ts';

/** 工作区树形地图后台静默轮询周期（2 秒）。 */
const WS_MAP_POLL_MS = 2_000;

/**
 * 聚合工作区树形地图的订阅状态、自动排版结果、手势交互句柄与动作回调。
 * @param input 当前工作区 ID 与外部点击分叉微按钮回调。
 * @returns 渲染 WorkspaceMapPanel 所需的全部状态与处理函数。
 */
export function useWorkspaceMapData(input: {
  readonly workspaceId: string;
  readonly onFocusFork: () => void;
}) {
  const openSessionLog = chatStoreMod.useChatStore((state) => state.openSessionLog);
  const stopSessionById = chatStoreMod.useChatStore((state) => state.stopSessionById);
  const locateSessionInStream = chatStoreMod.useChatStore((state) => state.locateSessionInStream);
  const selectBot = botStoreMod.useBotStore((state) => state.selectBot);
  const setActiveNav = uiStoreMod.useUiStore((state) => state.setActiveNav);
  const refreshTick = uiStoreMod.useUiStore((state) => state.refreshTick);

  const mapSnapshot = workspaceStoreMod.useWorkspaceStore((state) => state.mapSnapshot);
  const loadingMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadingMap);
  const mapError = workspaceStoreMod.useWorkspaceStore((state) => state.mapError);
  const viewport = workspaceStoreMod.useWorkspaceStore((state) => state.viewport);
  const viewportInitWs = workspaceStoreMod.useWorkspaceStore((state) => state.viewportInitializedWsId);
  const selectedNodeId = workspaceStoreMod.useWorkspaceStore((state) => state.selectedNodeId);
  const stateFilter = workspaceStoreMod.useWorkspaceStore((state) => state.stateFilter);
  const searchKeyword = workspaceStoreMod.useWorkspaceStore((state) => state.searchKeyword);
  const manualPositionsByWs = workspaceStoreMod.useWorkspaceStore((state) => state.manualPositionsByWs);

  const loadWorkspaceMap = workspaceStoreMod.useWorkspaceStore((state) => state.loadWorkspaceMap);
  const setViewport = workspaceStoreMod.useWorkspaceStore((state) => state.setViewport);
  const markViewportInitialized = workspaceStoreMod.useWorkspaceStore((state) => state.markViewportInitialized);
  const zoomAtPoint = workspaceStoreMod.useWorkspaceStore((state) => state.zoomAtPoint);
  const selectNode = workspaceStoreMod.useWorkspaceStore((state) => state.selectNode);
  const setStateFilter = workspaceStoreMod.useWorkspaceStore((state) => state.setStateFilter);
  const setSearchKeyword = workspaceStoreMod.useWorkspaceStore((state) => state.setSearchKeyword);
  const setNodeManualPosition = workspaceStoreMod.useWorkspaceStore((state) => state.setNodeManualPosition);
  const resetManualPositions = workspaceStoreMod.useWorkspaceStore((state) => state.resetManualPositions);

  const getCurrentScale = react.useCallback((): number => {
    return workspaceStoreMod.useWorkspaceStore.getState().viewport.scale;
  }, []);

  const handleSavePosition = react.useCallback(
    (args: {
      readonly botId: string;
      readonly sessionId: string;
      readonly position: { readonly x: number; readonly y: number };
    }) => {
      setNodeManualPosition({
        workspaceId: args.botId,
        sessionId: args.sessionId,
        position: args.position,
      });
    },
    [setNodeManualPosition],
  );

  const gestures = gesturesHook.useCanvasGestures({
    selectedBotId: input.workspaceId,
    selectedNodeId,
    viewport,
    getCurrentScale,
    setViewport,
    zoomAtPoint,
    selectNode,
    setNodeManualPosition: handleSavePosition,
  });

  react.useEffect(() => {
    if (input.workspaceId.length === 0) return;

    void loadWorkspaceMap({ workspaceId: input.workspaceId, silent: false });
  }, [input.workspaceId, refreshTick, loadWorkspaceMap]);

  react.useEffect(() => {
    if (input.workspaceId.length === 0) return undefined;

    const timerId = window.setInterval(() => {
      void loadWorkspaceMap({ workspaceId: input.workspaceId, silent: true });
    }, WS_MAP_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [input.workspaceId, loadWorkspaceMap]);

  const rawNodes = react.useMemo(() => {
    if (mapSnapshot !== undefined) return mapSnapshot.nodes;

    return [];
  }, [mapSnapshot]);

  const rawEdges = react.useMemo(() => {
    if (mapSnapshot !== undefined) return mapSnapshot.edges;

    return [];
  }, [mapSnapshot]);

  const filtered = react.useMemo(() => {
    return mapLayout.filterNodesAndEdges({ nodes: rawNodes, edges: rawEdges, stateFilter, keyword: searchKeyword });
  }, [rawNodes, rawEdges, stateFilter, searchKeyword]);

  const effectivePositions = react.useMemo(() => {
    return mapStoreHelper.mergeManualAndDragPositions({
      manualPositionsByBot: manualPositionsByWs,
      botId: input.workspaceId,
      dragOverride: gestures.dragOverride,
    });
  }, [manualPositionsByWs, input.workspaceId, gestures.dragOverride]);

  const layoutResult = react.useMemo(() => {
    return mapLayout.computeMapLayout({ nodes: filtered.nodes, savedPositions: effectivePositions });
  }, [filtered.nodes, effectivePositions]);

  react.useEffect(() => {
    if (input.workspaceId.length === 0 || layoutResult.layoutNodes.length === 0) return;
    if (viewportInitWs === input.workspaceId) return;

    const fitted = mapLayout.computeFitViewport({
      layoutNodes: layoutResult.layoutNodes,
      containerWidth: gestures.boxSize.width,
      containerHeight: gestures.boxSize.height,
    });
    setViewport({ viewport: fitted });
    markViewportInitialized({ workspaceId: input.workspaceId });
  }, [
    input.workspaceId,
    viewportInitWs,
    layoutResult.layoutNodes,
    gestures.boxSize,
    setViewport,
    markViewportInitialized,
  ]);

  const visibleLayoutNodes = react.useMemo(() => {
    return mapLayout.queryVisibleLayoutNodes({
      spatialIndex: layoutResult.spatialIndex,
      viewport,
      containerWidth: gestures.boxSize.width,
      containerHeight: gestures.boxSize.height,
    });
  }, [layoutResult.spatialIndex, viewport, gestures.boxSize]);

  const highlightedIds = react.useMemo(() => {
    return mapLayout.computeLineageHighlightSet({ selectedId: selectedNodeId, edges: filtered.edges });
  }, [selectedNodeId, filtered.edges]);

  const edgeCurves = react.useMemo(() => {
    return mapLayout.buildAllEdgeCurves({
      edges: filtered.edges,
      layoutById: layoutResult.byId,
      highlightedIds,
    });
  }, [filtered.edges, layoutResult.byId, highlightedIds]);

  const selectedNodeData = react.useMemo(() => {
    if (selectedNodeId.length === 0) return undefined;

    return rawNodes.find((n) => n.id === selectedNodeId);
  }, [rawNodes, selectedNodeId]);

  const handleInspectLog = react.useCallback(
    (args: { readonly sessionId: string; readonly viewMode?: types.SessionLogViewMode }): void => {
      void openSessionLog({ sessionId: args.sessionId, viewMode: args.viewMode });
    },
    [openSessionLog],
  );

  const handleLocateChat = react.useCallback(
    (args: { readonly sessionId: string }): void => {
      const target = rawNodes.find((n) => n.id === args.sessionId);
      let botId = '';
      if (target !== undefined) {
        botId = target.currentBotId.trim();
        if (botId.length === 0) {
          botId = target.botId.trim();
        }
      }
      if (botId.length > 0) {
        selectBot({ botId });
      }
      setActiveNav({ nav: 'bots' });
      locateSessionInStream({ sessionId: args.sessionId });
    },
    [rawNodes, selectBot, setActiveNav, locateSessionInStream],
  );

  const onFocusFork = input.onFocusFork;
  const handleForkNode = react.useCallback(
    (args: { readonly sessionId: string }): void => {
      selectNode({ sessionId: args.sessionId });
      onFocusFork();
    },
    [selectNode, onFocusFork],
  );

  const handleStopNode = react.useCallback(
    (args: { readonly sessionId: string }): void => {
      void stopSessionById({ sessionId: args.sessionId }).then(() => {
        if (input.workspaceId.length > 0) {
          void loadWorkspaceMap({ workspaceId: input.workspaceId, silent: true });
        }
      });
    },
    [stopSessionById, input.workspaceId, loadWorkspaceMap],
  );

  return {
    loadingMap,
    mapError,
    viewport,
    selectedNodeId,
    stateFilter,
    searchKeyword,
    gestures,
    rawNodes,
    layoutResult,
    visibleLayoutNodes,
    highlightedIds,
    edgeCurves,
    selectedNodeData,
    loadWorkspaceMap,
    setViewport,
    zoomAtPoint,
    selectNode,
    setStateFilter,
    setSearchKeyword,
    resetManualPositions,
    handleInspectLog,
    handleLocateChat,
    handleForkNode,
    handleStopNode,
  };
}
