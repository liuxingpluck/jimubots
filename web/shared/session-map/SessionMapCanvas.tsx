/**
 * 积木 AI 统一二维会话地图画布组件（SessionMapCanvas，归位 web/shared/session-map/）：
 * 1. 彻底合并原「机器人会话地图（SessionMapPane）」与「工作区会话地图（WorkspaceMapPanel + useWorkspaceMapData）」
 *    两份克隆代码，统一使用 scopeId 标识作用域；
 * 2. 内部收口状态/关键词筛选、树形分层排版、空间网格裁剪、首屏镜头适配、血缘高亮、SVG 贝塞尔连线、
 *    HUD 控制条及已打开执行轨迹抽屉的实时终态同步；
 * 3. 挂载方：web/plugins/session-map/SessionMapPane.tsx、web/plugins/workspaces/WorkspacesView.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as posHelper from '../../stores/MapPositionHelper.ts';
import * as sessionLogStoreMod from '../../stores/SessionLogStore.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as mapEdgeLayer from './MapEdgeLayer.tsx';
import * as mapHud from './MapHudControls.tsx';
import * as mapLayout from './MapLayout.ts';
import * as mapNodeCard from './MapNodeCard.tsx';
import * as gesturesHook from './useCanvasGestures.ts';

/** 统一二维会话地图画布组件属性契约。 */
export interface SessionMapCanvasProps {
  /** 当前作用域唯一标识（机器人 ID 或工作区 ID）。 */
  readonly scopeId: string;
  /** 画布区域无障碍朗读标题。 */
  readonly ariaLabel: string;
  /** 当前作用域下的全部会话地图节点列表。 */
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 当前作用域下的全部图谱连线列表。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
  /** 是否正在拉取图谱快照。 */
  readonly loadingMap: boolean;
  /** 最近一次拉取地图失败的中文错误提示。 */
  readonly mapError: string;
  /** 当前二维画布视口镜头状态。 */
  readonly viewport: mapTypes.MapViewport;
  /** 已完成首屏镜头适配的作用域 ID。 */
  readonly viewportInitializedScopeId: string;
  /** 当前选中的 20 位会话节点 ID。 */
  readonly selectedNodeId: string;
  /** 当前节点状态筛选条件。 */
  readonly stateFilter: mapTypes.MapStateFilter;
  /** 当前节点关键词过滤文本。 */
  readonly searchKeyword: string;
  /** 按作用域 ID 分组持久化的手动拖拽坐标字典。 */
  readonly manualPositionsByScope: mapTypes.ScopedManualPositionsMap;
  /** 实时读取当前缩放倍率的无闭包滞后回调。 */
  readonly getCurrentScale: () => number;
  /** 点击重置自动排版按钮后的成功提示文案。 */
  readonly resetLayoutSuccessText: string;
  /** 可选自定义无节点空态主标题。 */
  readonly emptyTitle?: string;
  /** 可选自定义无节点空态辅助描述。 */
  readonly emptyDescription?: string;
  /** 可选无节点空态底部操作节点（如工作区「新建根会话」按钮）。 */
  readonly emptyAction?: react.ReactNode;
  /** 可选附加舞台容器类名。 */
  readonly className?: string;
  /** 是否处于覆盖式检查面板激活态（用于把右下角缩放栏向左避让悬浮检查器）。 */
  readonly hasOverlayInspector?: boolean;
  /** 单击画布空白处是否取消当前选中节点（默认 true）。 */
  readonly deselectOnBlankClick?: boolean;
  /** 可选画布内悬浮面板插槽（如机器人地图的 MapInspector）。 */
  readonly overlayPanel?: react.ReactNode;
  /** 点击手动刷新按钮回调。 */
  readonly onRefresh: () => void;
  /** 更新视口镜头状态回调。 */
  readonly onSetViewport: (input: {
    /** 目标视口镜头状态。 */
    readonly viewport: mapTypes.MapViewport;
  }) => void;
  /** 标记指定作用域已完成首屏镜头适配回调。 */
  readonly onMarkViewportInitialized: (input: {
    /** 已完成适配的作用域 ID。 */
    readonly scopeId: string;
  }) => void;
  /** 按锚点缩放画布回调。 */
  readonly onZoomAtPoint: (input: {
    /** 缩放后的目标倍率。 */
    readonly nextScale: number;
    /** 缩放中心点横坐标。 */
    readonly anchorX: number;
    /** 缩放中心点纵坐标。 */
    readonly anchorY: number;
  }) => void;
  /** 选中或清空指定节点回调。 */
  readonly onSelectNode: (input: {
    /** 目标 20 位会话 ID（空串表示清空选中）。 */
    readonly sessionId: string;
  }) => void;
  /** 切换状态筛选条件回调。 */
  readonly onSetStateFilter: (input: {
    /** 目标状态筛选值。 */
    readonly filter: mapTypes.MapStateFilter;
  }) => void;
  /** 更新关键词过滤输入回调。 */
  readonly onSetSearchKeyword: (input: {
    /** 最新搜索关键词。 */
    readonly keyword: string;
  }) => void;
  /** 持久化单个节点手动拖拽落点坐标回调。 */
  readonly onSetNodeManualPosition: (input: {
    /** 归属作用域 ID。 */
    readonly scopeId: string;
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
    /** 最终落点世界坐标。 */
    readonly position: mapTypes.MapPosition;
  }) => void;
  /** 清空指定作用域的手动坐标并恢复自动树形排版回调。 */
  readonly onResetManualPositions: (input: {
    /** 待重置布局的作用域 ID。 */
    readonly scopeId: string;
  }) => void;
  /** 点击节点卡片「定位到对话流」回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 点击节点卡片「查看执行轨迹」回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
    /** 可选初始视图模式。 */
    readonly viewMode?: types.SessionLogViewMode;
  }) => void;
  /** 点击节点卡片「从此节点分叉」回调。 */
  readonly onForkNode: (input: {
    /** 目标父会话 20 位 ID。 */
    readonly sessionId: string;
  }) => void;
  /** 点击节点卡片「停止运行中会话」回调。 */
  readonly onStopSession: (input: {
    /** 待停止的 20 位会话 ID。 */
    readonly sessionId: string;
  }) => void;
}

/**
 * 渲染通用可缩放、可平移、可拖拽与树形排版的二维会话地图画布。
 * 挂载方：web/plugins/session-map/SessionMapPane.tsx、web/plugins/workspaces/WorkspacesView.tsx。
 * @param props 统一画布数据、视口状态与全部交互回调。
 * @returns 二维会话画布主舞台 JSX 元素。
 */
export function SessionMapCanvas(props: SessionMapCanvasProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 挂载画布手势与窗口尺寸监听，并同步已打开轨迹抽屉的终态
  //==========================================================
  const gestures = gesturesHook.useCanvasGestures({
    scopeId: props.scopeId,
    selectedNodeId: props.selectedNodeId,
    viewport: props.viewport,
    getCurrentScale: props.getCurrentScale,
    deselectOnBlankClick: props.deselectOnBlankClick,
    setViewport: props.onSetViewport,
    zoomAtPoint: props.onZoomAtPoint,
    selectNode: props.onSelectNode,
    setNodeManualPosition: props.onSetNodeManualPosition,
  });

  react.useEffect(() => {
    const logState = sessionLogStoreMod.useSessionLogStore.getState();
    if (!logState.open || logState.targetSessionId.length === 0) return;

    const matchedNode = props.nodes.find((item) => item.id === logState.targetSessionId);
    if (matchedNode === undefined) return;

    const running = matchedNode.state === 'running';
    if (logState.targetRunning !== running || (matchedNode.model.length > 0 && logState.sessionModel.length === 0)) {
      logState.syncSessionStatus({
        sessionId: matchedNode.id,
        isRunning: running,
        model: matchedNode.model,
      });
      if (!running) {
        void logState.refreshSessionLog({ silent: true });
      }
    }
  }, [props.nodes]);

  //==========================================================
  //  2. 执行节点过滤、树形排版、首屏自动居中与空间视口可见裁剪
  //==========================================================
  const filtered = react.useMemo(() => {
    return mapLayout.filterNodesAndEdges({
      nodes: props.nodes,
      edges: props.edges,
      stateFilter: props.stateFilter,
      keyword: props.searchKeyword,
    });
  }, [props.nodes, props.edges, props.stateFilter, props.searchKeyword]);

  const effectivePositions = react.useMemo(() => {
    return posHelper.mergeManualAndDragPositions({
      manualPositionsByScope: props.manualPositionsByScope,
      scopeId: props.scopeId,
      dragOverride: gestures.dragOverride,
    });
  }, [props.manualPositionsByScope, props.scopeId, gestures.dragOverride]);

  const layoutResult = react.useMemo(() => {
    return mapLayout.computeMapLayout({ nodes: filtered.nodes, savedPositions: effectivePositions });
  }, [filtered.nodes, effectivePositions]);

  const onSetViewport = props.onSetViewport;
  const onMarkViewportInitialized = props.onMarkViewportInitialized;
  react.useEffect(() => {
    if (props.scopeId.length === 0 || layoutResult.layoutNodes.length === 0) return;
    if (props.viewportInitializedScopeId === props.scopeId) return;

    const fitted = mapLayout.computeLatestFocusViewport({
      layoutNodes: layoutResult.layoutNodes,
      containerWidth: gestures.boxSize.width,
      containerHeight: gestures.boxSize.height,
    });
    onSetViewport({ viewport: fitted });
    onMarkViewportInitialized({ scopeId: props.scopeId });
  }, [
    props.scopeId,
    props.viewportInitializedScopeId,
    layoutResult.layoutNodes,
    gestures.boxSize,
    onSetViewport,
    onMarkViewportInitialized,
  ]);

  const visibleLayoutNodes = react.useMemo(() => {
    return mapLayout.queryVisibleLayoutNodes({
      spatialIndex: layoutResult.spatialIndex,
      viewport: props.viewport,
      containerWidth: gestures.boxSize.width,
      containerHeight: gestures.boxSize.height,
    });
  }, [layoutResult.spatialIndex, props.viewport, gestures.boxSize]);

  const latestSessionNode = react.useMemo(() => {
    return mapLayout.findLatestRealSession({ layoutNodes: layoutResult.layoutNodes });
  }, [layoutResult.layoutNodes]);

  let effectiveHighlightId = props.selectedNodeId;
  if (effectiveHighlightId.length === 0 && latestSessionNode !== undefined) {
    effectiveHighlightId = latestSessionNode.node.id;
  }

  const highlightedIds = react.useMemo(() => {
    return mapLayout.computeLineageHighlightSet({ selectedId: effectiveHighlightId, edges: filtered.edges });
  }, [effectiveHighlightId, filtered.edges]);

  const edgeCurves = react.useMemo(() => {
    return mapLayout.buildAllEdgeCurves({
      edges: filtered.edges,
      layoutById: layoutResult.byId,
      highlightedIds,
    });
  }, [filtered.edges, layoutResult.byId, highlightedIds]);

  const visibleEdgeCurves = react.useMemo(() => {
    const visibleIds = new Set(visibleLayoutNodes.map((item) => item.node.id));
    return edgeCurves.filter(
      (curve) =>
        curve.isHighlighted
        || visibleIds.has(curve.edge.source)
        || visibleIds.has(curve.edge.target),
    );
  }, [edgeCurves, visibleLayoutNodes]);

  //==========================================================
  //  3. 组装点阵背景、世界变换样式并渲染画布与 HUD 浮层
  //==========================================================
  const isOverview = props.viewport.scale < mapLayout.OVERVIEW_SCALE_THRESHOLD;
  const runningCount = props.nodes.filter((n) => n.state === 'running').length;
  const waveCount = new Set(props.nodes.map((n) => n.concurrentGroup)).size;
  const hasLineageFilter = highlightedIds.size > 1;
  const gridStep = Math.max(12, Math.round(28 * props.viewport.scale));
  const dotBgStyle: react.CSSProperties = {
    backgroundSize: `${String(gridStep)}px ${String(gridStep)}px`,
    backgroundPosition: `${String(props.viewport.x)}px ${String(props.viewport.y)}px`,
  };
  const posTranslate = `translate(${String(props.viewport.x)}px, ${String(props.viewport.y)}px)`;
  const worldTransform = `${posTranslate} scale(${String(props.viewport.scale)})`;

  let stageClass = 'jb-smap-stage';
  if (props.className !== undefined && props.className.trim().length > 0) {
    stageClass += ` ${props.className.trim()}`;
  }
  if (gestures.isPanning) {
    stageClass += ' is-panning';
  }
  if (props.hasOverlayInspector === true) {
    stageClass += ' has-inspector';
  }

  return (
    <section className={stageClass} aria-label={props.ariaLabel}>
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
          <mapEdgeLayer.MapEdgesSvg edgeCurves={visibleEdgeCurves} />
          <div className="jb-smap-cards">
            {visibleLayoutNodes.map((item) => (
              <mapNodeCard.MapNodeCard
                key={item.node.id}
                item={item}
                isOverview={isOverview}
                isSelected={item.node.id === props.selectedNodeId}
                isHighlighted={highlightedIds.has(item.node.id)}
                isDimmed={hasLineageFilter && !highlightedIds.has(item.node.id)}
                isDragging={gestures.draggingSessionId === item.node.id}
                onSelect={(args) => {
                  if (gestures.shouldSuppressCardClick({ sessionId: args.sessionId })) return;

                  props.onSelectNode(args);
                }}
                onLocateChat={props.onLocateChat}
                onInspectLog={props.onInspectLog}
                onForkNode={props.onForkNode}
                onStopSession={props.onStopSession}
                onDragStart={gestures.handleCardDragStart}
              />
            ))}
          </div>
        </div>

        <mapEdgeLayer.MapEmptyOverlay
          totalCount={props.nodes.length}
          filteredCount={layoutResult.layoutNodes.length}
          loadingMap={props.loadingMap}
          emptyTitle={props.emptyTitle}
          emptyDescription={props.emptyDescription}
          emptyAction={props.emptyAction}
          onClearFilter={() => {
            props.onSetStateFilter({ filter: 'all' });
            props.onSetSearchKeyword({ keyword: '' });
          }}
        />
      </div>

      <mapHud.MapHudControls
        stateFilter={props.stateFilter}
        searchKeyword={props.searchKeyword}
        loadingMap={props.loadingMap}
        nodeCount={props.nodes.length}
        waveCount={waveCount}
        runningCount={runningCount}
        isOverview={isOverview}
        scale={props.viewport.scale}
        mapError={props.mapError}
        onChangeFilter={props.onSetStateFilter}
        onChangeKeyword={props.onSetSearchKeyword}
        onRefresh={props.onRefresh}
        onZoomStep={(args) => {
          props.onZoomAtPoint({
            nextScale: props.viewport.scale * args.factor,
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
          props.onSetViewport({ viewport: fitted });
        }}
        onResetLayout={() => {
          props.onResetManualPositions({ scopeId: props.scopeId });
          const freshLayout = mapLayout.computeMapLayout({ nodes: filtered.nodes, savedPositions: {} });
          const focusVp = mapLayout.computeLatestFocusViewport({
            layoutNodes: freshLayout.layoutNodes,
            containerWidth: gestures.boxSize.width,
            containerHeight: gestures.boxSize.height,
          });
          props.onSetViewport({ viewport: focusVp });
          void antdMsg.success(props.resetLayoutSuccessText);
        }}
      />

      {props.overlayPanel}
    </section>
  );
}
