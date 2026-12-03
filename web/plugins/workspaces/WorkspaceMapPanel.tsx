/**
 * 积木 AI 工作区树形会话地图核心画布（WorkspaceMapPanel）：
 * 复用 session-map 的树形分层排版、SVG 贝塞尔连线、MapNodeCard、MapHudControls 与缩放手势，
 * 渲染当前工作区下「前台主干 → 后台 work 分支 → 任意节点再分叉」的多级会话树与多 Bot 归属。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as mapEdgeLayer from '../session-map/MapEdgeLayer.tsx';
import * as mapHud from '../session-map/MapHudControls.tsx';
import * as mapLayout from '../session-map/MapLayout.ts';
import * as mapNodeCard from '../session-map/MapNodeCard.tsx';
import * as wsInspector from './WorkspaceInspector.tsx';
import * as mapDataHook from './useWorkspaceMapData.ts';

/** 工作区画布属性。 */
export interface WorkspaceMapPanelProps {
  readonly workspaceId: string;        /** 当前选中的工作区 ID */
  readonly defaultBotId: string;       /** 当前工作区默认 Bot ID */
  readonly onOpenNewRoot: () => void;  /** 点击空态快捷新建根会话回调 */
}

/**
 * 渲染工作区树形会话地图画布与右侧检查分叉面板。
 * @param props 工作区地图面板属性。
 * @returns 画布主舞台 JSX 元素。
 */
export function WorkspaceMapPanel(props: WorkspaceMapPanelProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [focusForkTick, setFocusForkTick] = react.useState<number>(0);

  const onFocusFork = react.useCallback((): void => {
    setFocusForkTick((prev) => prev + 1);
  }, []);

  const vm = mapDataHook.useWorkspaceMapData({
    workspaceId: props.workspaceId,
    onFocusFork,
  });

  const isOverview = vm.viewport.scale < mapLayout.OVERVIEW_SCALE_THRESHOLD;
  const runningCount = vm.rawNodes.filter((n) => n.state === 'running').length;
  const waveCount = new Set(vm.rawNodes.map((n) => n.concurrentGroup)).size;
  const hasLineageFilter = vm.highlightedIds.size > 1;
  const gridStep = Math.max(12, Math.round(28 * vm.viewport.scale));
  const dotBgStyle: react.CSSProperties = {
    backgroundSize: `${String(gridStep)}px ${String(gridStep)}px`,
    backgroundPosition: `${String(vm.viewport.x)}px ${String(vm.viewport.y)}px`,
  };
  const posTranslate = `translate(${String(vm.viewport.x)}px, ${String(vm.viewport.y)}px)`;
  const worldTransform = `${posTranslate} scale(${String(vm.viewport.scale)})`;
  let stageClass = 'jb-smap-stage';
  if (vm.gestures.isPanning) {
    stageClass += ' is-panning';
  }
  if (vm.selectedNodeData !== undefined) {
    stageClass += ' has-inspector';
  }

  return (
    <section className={stageClass} aria-label="工作区多级树形会话地图">
      <div
        ref={vm.gestures.viewportRef}
        className="jb-smap-viewport"
        style={dotBgStyle}
        onPointerDown={vm.gestures.handleViewportPointerDown}
        onPointerMove={vm.gestures.handleViewportPointerMove}
        onPointerUp={vm.gestures.handleViewportPointerUp}
        onPointerCancel={vm.gestures.handleViewportPointerUp}
      >
        <div className="jb-smap-world" style={{ transform: worldTransform }}>
          <mapEdgeLayer.MapEdgesSvg edgeCurves={vm.edgeCurves} />
          <div className="jb-smap-cards">
            {vm.visibleLayoutNodes.map((item) => (
              <mapNodeCard.MapNodeCard
                key={item.node.id}
                item={item}
                isOverview={isOverview}
                isSelected={item.node.id === vm.selectedNodeId}
                isHighlighted={vm.highlightedIds.has(item.node.id)}
                isDimmed={hasLineageFilter && !vm.highlightedIds.has(item.node.id)}
                onSelect={vm.selectNode}
                onLocateChat={vm.handleLocateChat}
                onInspectLog={vm.handleInspectLog}
                onForkNode={vm.handleForkNode}
                onStopSession={vm.handleStopNode}
                onDragStart={vm.gestures.handleCardDragStart}
              />
            ))}
          </div>
        </div>

        {vm.rawNodes.length === 0 && !vm.loadingMap && (
          <div className="jb-smap-empty">
            <antdIcons.DeploymentUnitOutlined className="jb-smap-empty__icon" />
            <strong>当前工作区尚无会话树节点</strong>
            <p>点击上方或下方「新建根会话」，即可在此工作区开启前台主干或后台任务并逐级分叉展开。</p>
            <antd.Button type="primary" size="small" icon={<antdIcons.PlusOutlined />} onClick={props.onOpenNewRoot}>
              新建根会话
            </antd.Button>
          </div>
        )}

        {vm.rawNodes.length > 0 && vm.layoutResult.layoutNodes.length === 0 && (
          <mapEdgeLayer.MapEmptyOverlay
            totalCount={vm.rawNodes.length}
            filteredCount={0}
            loadingMap={vm.loadingMap}
            onClearFilter={() => {
              vm.setStateFilter({ filter: 'all' });
              vm.setSearchKeyword({ keyword: '' });
            }}
          />
        )}
      </div>

      <mapHud.MapHudControls
        stateFilter={vm.stateFilter}
        searchKeyword={vm.searchKeyword}
        loadingMap={vm.loadingMap}
        nodeCount={vm.rawNodes.length}
        waveCount={waveCount}
        runningCount={runningCount}
        isOverview={isOverview}
        scale={vm.viewport.scale}
        mapError={vm.mapError}
        onChangeFilter={vm.setStateFilter}
        onChangeKeyword={vm.setSearchKeyword}
        onRefresh={() => void vm.loadWorkspaceMap({ workspaceId: props.workspaceId, silent: false })}
        onZoomStep={(args) => {
          vm.zoomAtPoint({
            nextScale: vm.viewport.scale * args.factor,
            anchorX: vm.gestures.boxSize.width / 2,
            anchorY: vm.gestures.boxSize.height / 2,
          });
        }}
        onFitView={() => {
          const fitted = mapLayout.computeFitViewport({
            layoutNodes: vm.layoutResult.layoutNodes,
            containerWidth: vm.gestures.boxSize.width,
            containerHeight: vm.gestures.boxSize.height,
          });
          vm.setViewport({ viewport: fitted });
        }}
        onResetLayout={() => {
          vm.resetManualPositions({ workspaceId: props.workspaceId });
          void antdMsg.success('已恢复工作区树形自动排版');
        }}
      />

      <wsInspector.WorkspaceInspector
        workspaceId={props.workspaceId}
        defaultBotId={props.defaultBotId}
        node={vm.selectedNodeData}
        focusForkTick={focusForkTick}
        onClose={() => vm.selectNode({ sessionId: '' })}
        onSelectNode={vm.selectNode}
        onLocateChat={vm.handleLocateChat}
        onInspectLog={vm.handleInspectLog}
        onStopSession={vm.handleStopNode}
      />
    </section>
  );
}
