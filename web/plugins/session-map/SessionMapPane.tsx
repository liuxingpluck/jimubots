/**
 * 积木 AI 真二维可交互会话地图画布容器（SessionMapPane）：
 * 1. 无限二维点阵画布：接入平移、指针中心缩放与卡片拖拽手势；
 * 2. 空间网格视口裁剪 + 缩放概览 LOD + 并发泳道自动排版 + 青紫发光分叉血缘线；
 * 3. 联动顶部 HUD 控制栏、左下角并发徽章、右下角缩放控制条与右侧检查分叉面板。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as mapEdgeLayer from './MapEdgeLayer.tsx';
import * as mapHud from './MapHudControls.tsx';
import * as mapInspector from './MapInspector.tsx';
import * as mapLayout from './MapLayout.ts';
import * as mapNodeCard from './MapNodeCard.tsx';
import * as mapStoreMod from './MapStore.ts';
import * as gesturesHook from './useCanvasGestures.ts';

/** 后台静默同步画布状态的轮询周期（2 秒）。 */
const MAP_LIVE_POLL_MS = 2_000;

/**
 * 渲染支持无限平移缩放、并发泳道排布与分叉血缘交互的二维会话地图画布。
 * @returns 会话地图主画布 JSX 元素。
 */
export function SessionMapPane(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [focusForkTick, setFocusForkTick] = react.useState<number>(0);

  const bots = botStoreMod.useBotStore((state) => state.bots);
  const selectedBotId = botStoreMod.useBotStore((state) => state.selectedBotId);
  const runningTurns = chatStoreMod.useChatStore((state) => state.runningTurns);
  const locateSessionInStream = chatStoreMod.useChatStore((state) => state.locateSessionInStream);
  const openSessionLog = chatStoreMod.useChatStore((state) => state.openSessionLog);
  const stopSessionById = chatStoreMod.useChatStore((state) => state.stopSessionById);
  const refreshTick = uiStoreMod.useUiStore((state) => state.refreshTick);

  const snapshot = mapStoreMod.useMapStore((state) => state.snapshot);
  const loadingMap = mapStoreMod.useMapStore((state) => state.loadingMap);
  const mapError = mapStoreMod.useMapStore((state) => state.mapError);
  const viewport = mapStoreMod.useMapStore((state) => state.viewport);
  const viewportInitBot = mapStoreMod.useMapStore((state) => state.viewportInitializedBotId);
  const selectedNodeId = mapStoreMod.useMapStore((state) => state.selectedNodeId);
  const stateFilter = mapStoreMod.useMapStore((state) => state.stateFilter);
  const searchKeyword = mapStoreMod.useMapStore((state) => state.searchKeyword);
  const manualPositionsByBot = mapStoreMod.useMapStore((state) => state.manualPositionsByBot);

  const setWorkspaceView = mapStoreMod.useMapStore((state) => state.setWorkspaceView);
  const loadMapSnapshot = mapStoreMod.useMapStore((state) => state.loadMapSnapshot);
  const setViewport = mapStoreMod.useMapStore((state) => state.setViewport);
  const markViewportInitialized = mapStoreMod.useMapStore((state) => state.markViewportInitialized);
  const zoomAtPoint = mapStoreMod.useMapStore((state) => state.zoomAtPoint);
  const selectNode = mapStoreMod.useMapStore((state) => state.selectNode);
  const setStateFilter = mapStoreMod.useMapStore((state) => state.setStateFilter);
  const setSearchKeyword = mapStoreMod.useMapStore((state) => state.setSearchKeyword);
  const setNodeManualPosition = mapStoreMod.useMapStore((state) => state.setNodeManualPosition);
  const resetManualPositions = mapStoreMod.useMapStore((state) => state.resetManualPositions);

  const gestures = gesturesHook.useCanvasGestures({
    selectedBotId,
    selectedNodeId,
    viewport,
    setViewport,
    zoomAtPoint,
    selectNode,
    setNodeManualPosition,
  });

  const selectedBot = react.useMemo(() => bots.find((item) => item.id === selectedBotId), [bots, selectedBotId]);
  let botName = '默认助手';
  if (selectedBot !== undefined) {
    botName = selectedBot.name;
  }

  react.useEffect(() => {
    if (selectedBotId.length === 0) return;

    void loadMapSnapshot({ botId: selectedBotId, silent: false });
  }, [selectedBotId, refreshTick, loadMapSnapshot]);

  react.useEffect(() => {
    if (selectedBotId.length === 0) return undefined;

    const timerId = window.setInterval(() => {
      void loadMapSnapshot({ botId: selectedBotId, silent: true });
    }, MAP_LIVE_POLL_MS);
    return () => window.clearInterval(timerId);
  }, [selectedBotId, loadMapSnapshot]);

  const mergedNodes = react.useMemo(() => {
    return mapStoreMod.mergeSnapshotWithLiveTurns({ snapshot, botId: selectedBotId, runningTurns });
  }, [snapshot, selectedBotId, runningTurns]);

  const rawEdges = react.useMemo(() => {
    if (snapshot !== undefined) return snapshot.edges;

    return [];
  }, [snapshot]);

  const filtered = react.useMemo(() => {
    return mapLayout.filterNodesAndEdges({ nodes: mergedNodes, edges: rawEdges, stateFilter, keyword: searchKeyword });
  }, [mergedNodes, rawEdges, stateFilter, searchKeyword]);

  const effectivePositions = react.useMemo(() => {
    return mapStoreMod.mergeManualAndDragPositions({
      manualPositionsByBot,
      botId: selectedBotId,
      dragOverride: gestures.dragOverride,
    });
  }, [manualPositionsByBot, selectedBotId, gestures.dragOverride]);

  const layoutResult = react.useMemo(() => {
    return mapLayout.computeMapLayout({ nodes: filtered.nodes, savedPositions: effectivePositions });
  }, [filtered.nodes, effectivePositions]);

  react.useEffect(() => {
    if (selectedBotId.length === 0 || layoutResult.layoutNodes.length === 0) return;
    if (viewportInitBot === selectedBotId) return;

    const fitted = mapLayout.computeFitViewport({
      layoutNodes: layoutResult.layoutNodes,
      containerWidth: gestures.boxSize.width,
      containerHeight: gestures.boxSize.height,
    });
    setViewport({ viewport: fitted });
    markViewportInitialized({ botId: selectedBotId });
  }, [
    selectedBotId,
    viewportInitBot,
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

    return mergedNodes.find((n) => n.id === selectedNodeId);
  }, [mergedNodes, selectedNodeId]);

  const handleLocateChat = react.useCallback((args: { readonly sessionId: string }): void => {
    setWorkspaceView({ view: 'chat' });
    locateSessionInStream({ sessionId: args.sessionId });
  }, [setWorkspaceView, locateSessionInStream]);

  const handleInspectLog = react.useCallback(
    (args: { readonly sessionId: string; readonly viewMode?: 'timeline' | 'matrix' | 'raw' }): void => {
      void openSessionLog({ sessionId: args.sessionId, viewMode: args.viewMode });
    },
    [openSessionLog],
  );

  const handleForkNode = react.useCallback((args: { readonly sessionId: string }): void => {
    selectNode({ sessionId: args.sessionId });
    setFocusForkTick((prev) => prev + 1);
  }, [selectNode]);

  const handleStopNode = react.useCallback((args: { readonly sessionId: string }): void => {
    void stopSessionById({ sessionId: args.sessionId }).then(() => {
      if (selectedBotId.length > 0) {
        void loadMapSnapshot({ botId: selectedBotId, silent: true });
      }
    });
  }, [stopSessionById, selectedBotId, loadMapSnapshot]);

  const isOverview = viewport.scale < mapLayout.OVERVIEW_SCALE_THRESHOLD;
  const runningCount = mergedNodes.filter((n) => n.state === 'running').length;
  const waveCount = new Set(mergedNodes.map((n) => n.concurrentGroup)).size;
  const hasLineageFilter = highlightedIds.size > 1;
  const gridStep = Math.max(12, Math.round(28 * viewport.scale));
  const dotBgStyle: react.CSSProperties = {
    backgroundSize: `${String(gridStep)}px ${String(gridStep)}px`,
    backgroundPosition: `${String(viewport.x)}px ${String(viewport.y)}px`,
  };
  const worldTransform = `translate(${String(viewport.x)}px, ${String(viewport.y)}px) scale(${String(viewport.scale)})`;
  let stageClass = 'jb-smap-stage';
  if (gestures.isPanning) {
    stageClass += ' is-panning';
  }
  if (selectedNodeData !== undefined) {
    stageClass += ' has-inspector';
  }

  return (
    <section className={stageClass} aria-label="多并发会话二维地图">
      <div
        ref={gestures.viewportRef}
        className="jb-smap-viewport"
        style={dotBgStyle}
        onPointerDown={gestures.handleViewportPointerDown}
        onPointerMove={gestures.handleViewportPointerMove}
        onPointerUp={gestures.handleViewportPointerUp}
        onPointerCancel={gestures.handleViewportPointerUp}
      >
        <div className="jb-smap-world" style={{ transform: worldTransform }}>
          <mapEdgeLayer.MapEdgesSvg edgeCurves={edgeCurves} />
          <div className="jb-smap-cards">
            {visibleLayoutNodes.map((item) => (
              <mapNodeCard.MapNodeCard
                key={item.node.id}
                item={item}
                isOverview={isOverview}
                isSelected={item.node.id === selectedNodeId}
                isHighlighted={highlightedIds.has(item.node.id)}
                isDimmed={hasLineageFilter && !highlightedIds.has(item.node.id)}
                onSelect={selectNode}
                onLocateChat={handleLocateChat}
                onInspectLog={handleInspectLog}
                onForkNode={handleForkNode}
                onStopSession={handleStopNode}
                onDragStart={gestures.handleCardDragStart}
              />
            ))}
          </div>
        </div>

        <mapEdgeLayer.MapEmptyOverlay
          totalCount={mergedNodes.length}
          filteredCount={layoutResult.layoutNodes.length}
          loadingMap={loadingMap}
          onClearFilter={() => {
            setStateFilter({ filter: 'all' });
            setSearchKeyword({ keyword: '' });
          }}
        />
      </div>

      <mapHud.MapHudControls
        stateFilter={stateFilter}
        searchKeyword={searchKeyword}
        loadingMap={loadingMap}
        nodeCount={mergedNodes.length}
        waveCount={waveCount}
        runningCount={runningCount}
        isOverview={isOverview}
        scale={viewport.scale}
        mapError={mapError}
        onChangeFilter={setStateFilter}
        onChangeKeyword={setSearchKeyword}
        onRefresh={() => void loadMapSnapshot({ botId: selectedBotId, silent: false })}
        onZoomStep={(args) => {
          zoomAtPoint({
            nextScale: viewport.scale * args.factor,
            anchorX: gestures.boxSize.width / 2,
            anchorY: gestures.boxSize.height / 2,
          });
        }}
        onFitView={() => {
          const fitted = mapLayout.computeFitViewport({
            layoutNodes: layoutResult.layoutNodes,
            containerWidth: gestures.boxSize.width,
            containerHeight: gestures.boxSize.height,
          });
          setViewport({ viewport: fitted });
        }}
        onResetLayout={() => {
          resetManualPositions({ botId: selectedBotId });
          void antdMsg.success('已恢复前后台树形自动排版');
        }}
      />

      <mapInspector.MapInspector
        node={selectedNodeData}
        botId={selectedBotId}
        botName={botName}
        focusForkTick={focusForkTick}
        onClose={() => selectNode({ sessionId: '' })}
        onSelectNode={selectNode}
        onLocateChat={handleLocateChat}
        onInspectLog={handleInspectLog}
        onStopSession={handleStopNode}
        onForkSubmitted={(args) => {
          selectNode({ sessionId: args.newSessionId });
          if (selectedBotId.length > 0) {
            void loadMapSnapshot({ botId: selectedBotId, silent: true });
          }
        }}
      />
    </section>
  );
}
