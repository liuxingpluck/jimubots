/**
 * JimuBots 独立「骨架竖图」（SkeletonSpineView）交互式 ReactFlow 画布组件：
 * - 零侧边抽屉/弹窗隐藏：每个文件是大框，每个函数直接在画布卡片展示签名、实时行号区间、大白话中文作用与发射事件徽章；
 * - 严格按源码自上而下顺序排列，并配以编号执行箭头（① 入口启动 / ② 装配启动 / ③ 退出清理）；
 * - 右栏完整展示 9 个核心事件（ctx.serial 琥珀色关口 vs ctx.emit 翠绿色通知）及按插件归组的真实订阅文件与行号；
 * - 顶部紧凑浮动工具栏支持三档视角筛选、9 事件一键聚焦高亮、图例与自适应全览。
 */
import * as antdIcons from '@ant-design/icons';
import * as xyflow from '@xyflow/react';
import * as antd from 'antd';
import * as react from 'react';
import * as generated from './SkeletonSpineGenerated.ts';
import * as graphMod from './SkeletonSpineGraph.ts';

/** SkeletonSpineView 组件入参属性。 */
export interface SkeletonSpineViewProps {
  readonly active?: boolean;
  readonly isCompactViewport?: boolean;
}

/** 点击事件徽章时回调触发事件聚焦的 React 上下文。 */
const EventFocusContext = react.createContext<(evName: generated.SkeletonEventName) => void>(() => undefined);

/** 插件分层中文短徽标查表（遵循 JM003 禁 switch）。 */
const PLUGIN_TIER_BADGE: Readonly<Record<generated.SkeletonPluginTier, string>> = {
  canonical: '生产',
  extension: '扩展',
  test: '测试验证',
};

/**
 * 文件/事件区块大框自定义节点渲染器。
 * @param props ReactFlow 自定义节点属性。
 * @returns 文件大框 DOM。
 */
function FileGroupNodeView(props: xyflow.NodeProps<xyflow.Node<graphMod.FileGroupNodeData>>): react.JSX.Element {
  const { data } = props;
  let stateClass = '';
  if (data.dimmed) {
    stateClass = ' is-dimmed';
  }
  if (data.highlighted) {
    stateClass = ' is-highlighted';
  }

  return (
    <div className={`jb-spine-group jb-spine-group--${data.accent}${stateClass}`}>
      <xyflow.Handle id="top" type="target" position={xyflow.Position.Top} className="jb-spine-handle" />
      <xyflow.Handle id="bottom" type="source" position={xyflow.Position.Bottom} className="jb-spine-handle" />
      <div className="jb-spine-group__head">
        <div className="jb-spine-group__title-row">
          <span className="jb-spine-group__title">{data.title}</span>
          <span className="jb-spine-group__badge">{data.badge}</span>
        </div>
        <div className="jb-spine-group__sub-row">
          <span className="jb-spine-group__subtitle">{data.subtitle}</span>
          <span className="jb-spine-group__stats">{data.statsText}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * 骨架函数卡片自定义节点渲染器（签名 + 精确行号 + 大白话中文说明 + 内联事件徽章全部直接展示）。
 * @param props ReactFlow 自定义节点属性。
 * @returns 函数卡片 DOM。
 */
function FnCardNodeView(props: xyflow.NodeProps<xyflow.Node<graphMod.FnCardNodeData>>): react.JSX.Element {
  const { data } = props;
  const onFocusEvent = react.useContext(EventFocusContext);
  const { fn } = data;

  let stateClass = '';
  if (data.dimmed) {
    stateClass = ' is-dimmed';
  }
  if (data.highlighted) {
    stateClass = ' is-highlighted';
  }
  let entryClass = '';
  if (fn.isEntryStart === true) {
    entryClass = ' jb-spine-fn--entry';
  }

  const lineBadgeText = `L${String(fn.startLine)}-${String(fn.endLine)}`;

  return (
    <div className={`jb-spine-fn jb-spine-fn--${data.accent}${entryClass}${stateClass}`}>
      <xyflow.Handle id="left-src" type="source" position={xyflow.Position.Left} className="jb-spine-handle" />
      <xyflow.Handle id="left-tgt" type="target" position={xyflow.Position.Left} className="jb-spine-handle" />
      <xyflow.Handle id="right-src" type="source" position={xyflow.Position.Right} className="jb-spine-handle" />
      <xyflow.Handle id="right-tgt" type="target" position={xyflow.Position.Right} className="jb-spine-handle" />

      {data.classHeaderLabel !== undefined && (
        <div className="jb-spine-fn__class-ribbon">{data.classHeaderLabel}</div>
      )}

      {fn.isEntryStart === true && (
        <div className="jb-spine-fn__start-banner">
          <antdIcons.ThunderboltFilled />
          <span>入口起点 START · 进程直接执行从这里向上调用 runMain → createApp</span>
        </div>
      )}

      <div className="jb-spine-fn__head">
        <code className="jb-spine-fn__sig">{fn.signature}</code>
        <span className="jb-spine-fn__lines">{lineBadgeText}</span>
      </div>

      <p className="jb-spine-fn__summary">{fn.summary}</p>

      {fn.steps !== undefined && fn.steps.length > 0 && (
        <div className="jb-spine-fn__steps">
          {fn.steps.map((step) => (
            <div key={step.label} className="jb-spine-fn__step-item">
              <div className="jb-spine-fn__step-top">
                <span className="jb-spine-fn__step-label">{step.label}</span>
                <span className="jb-spine-fn__step-line">{step.lineRange}</span>
              </div>
              <div className="jb-spine-fn__step-detail">{step.detail}</div>
            </div>
          ))}
        </div>
      )}

      {fn.emittedEvents.length > 0 && (
        <div className="jb-spine-fn__events">
          {fn.emittedEvents.map((evRef) => {
            let kindClass = 'jb-spine-pill--emit';
            let kindText = 'ctx.emit';
            if (evRef.dispatchKind === 'serial') {
              kindClass = 'jb-spine-pill--serial';
              kindText = 'ctx.serial';
            }
            let activePillClass = '';
            if (data.activeEventName === evRef.eventName) {
              activePillClass = ' is-active';
            }

            return (
              <button
                key={`${fn.id}:${evRef.eventName}`}
                type="button"
                className={`jb-spine-pill ${kindClass}${activePillClass}`}
                onClick={(domEvent) => {
                  domEvent.stopPropagation();
                  onFocusEvent(evRef.eventName);
                }}
                title={`点击聚焦高亮事件 ${evRef.eventName}`}
              >
                <span className="jb-spine-pill__kind">{kindText}</span>
                <span className="jb-spine-pill__name">{evRef.eventName}</span>
                <span className="jb-spine-pill__line">L{evRef.line}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 右栏核心事件接收 + 多文件插件订阅卡片渲染器。
 * @param props ReactFlow 自定义节点属性。
 * @returns 事件与订阅插件卡片 DOM。
 */
function EventCardNodeView(props: xyflow.NodeProps<xyflow.Node<graphMod.EventCardNodeData>>): react.JSX.Element {
  const { data } = props;
  const onFocusEvent = react.useContext(EventFocusContext);
  const { event, pluginGroups, pullGateNote } = data;

  let kindClass = 'jb-spine-event--emit';
  if (event.dispatchKind === 'serial') {
    kindClass = 'jb-spine-event--serial';
  }
  let stateClass = '';
  if (data.dimmed) {
    stateClass = ' is-dimmed';
  }
  if (data.highlighted) {
    stateClass = ' is-highlighted';
  }

  return (
    <div
      className={`jb-spine-event ${kindClass}${stateClass}`}
      onClick={() => onFocusEvent(event.name)}
    >
      <xyflow.Handle id="left-tgt" type="target" position={xyflow.Position.Left} className="jb-spine-handle" />
      <xyflow.Handle id="right-src" type="source" position={xyflow.Position.Right} className="jb-spine-handle" />

      <div className="jb-spine-event__head">
        <div className="jb-spine-event__title-wrap">
          <span className="jb-spine-event__gate">{event.gateLabel}</span>
          <code className="jb-spine-event__name">{event.name}</code>
        </div>
        <span className="jb-spine-event__origin">
          {event.emitterFileRelPath} · L{event.emitLine}
        </span>
      </div>

      <p className="jb-spine-event__summary">{event.summary}</p>

      {pluginGroups.length === 0 && (
        <div className="jb-spine-event__empty">
          暂无直接 ctx.on 生产插件订阅（由下方旁路观测或按需扩展接入）
        </div>
      )}

      {pluginGroups.length > 0 && (
        <div className="jb-spine-event__plugins">
          {pluginGroups.map((pg) => (
            <div
              key={`${event.name}:${pg.pluginName}`}
              className={`jb-spine-subbox jb-spine-subbox--${pg.pluginTier}`}
            >
              <div className="jb-spine-subbox__head">
                <span className="jb-spine-subbox__plugin">{pg.pluginName}</span>
                <span className="jb-spine-subbox__tier">{PLUGIN_TIER_BADGE[pg.pluginTier]}</span>
                {pg.files.length > 1 && (
                  <span className="jb-spine-subbox__count">{pg.files.length} 个文件</span>
                )}
              </div>
              <div className="jb-spine-subbox__files">
                {pg.files.map((listener) => (
                  <div key={`${listener.fileRelPath}:${String(listener.line)}`} className="jb-spine-subbox__row">
                    <span className="jb-spine-subbox__file">
                      <code>{listener.fileShortName}</code>
                      <span className="jb-spine-subbox__line">L{listener.line}</span>
                      {listener.prepend && (
                        <span className="jb-spine-subbox__prepend">prepend</span>
                      )}
                    </span>
                    <span className="jb-spine-subbox__role">{listener.roleSummary}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {pullGateNote !== undefined && (
        <div className="jb-spine-event__note">{pullGateNote}</div>
      )}

      {event.dispatchObservers.length > 0 && (
        <div className="jb-spine-event__observers">
          <div className="jb-spine-event__obs-title">Cordis internal/dispatch 旁路观测：</div>
          {event.dispatchObservers.map((obs) => (
            <div key={`${event.name}:obs:${obs.fileRelPath}`} className="jb-spine-event__obs-row">
              <code>
                {obs.pluginName}/{obs.fileShortName} L{obs.line}
              </code>
              <span>{obs.roleSummary}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 插件拓扑总装台卡片自定义节点渲染器。
 * @param props ReactFlow 自定义节点属性。
 * @returns 插件总装台卡片 DOM。
 */
function PluginGroupNodeView(props: xyflow.NodeProps<xyflow.Node<graphMod.PluginGroupNodeData>>): react.JSX.Element {
  const { data } = props;
  let stateClass = '';
  if (data.dimmed) {
    stateClass = ' is-dimmed';
  }
  if (data.highlighted) {
    stateClass = ' is-highlighted';
  }

  return (
    <div className={`jb-spine-plugins-card${stateClass}`}>
      <xyflow.Handle id="top" type="target" position={xyflow.Position.Top} className="jb-spine-handle" />
      <xyflow.Handle id="right-src" type="source" position={xyflow.Position.Right} className="jb-spine-handle" />
      <div className="jb-spine-plugins-card__head">
        <span className="jb-spine-plugins-card__title">{data.title}</span>
        <span className="jb-spine-plugins-card__path">{data.relPath}</span>
      </div>
      <p className="jb-spine-plugins-card__sub">{data.subtitle}</p>
      <div className="jb-spine-plugins-card__tiers">
        {data.tiers.map((tier) => (
          <div key={tier.badge} className="jb-spine-plugins-card__tier">
            <div className="jb-spine-plugins-card__tier-head">
              <span>{tier.label}</span>
              <span className="jb-spine-plugins-card__tier-badge">{tier.badge}</span>
            </div>
            <div className="jb-spine-plugins-card__chips">
              {tier.items.map((item) => (
                <span key={item} className="jb-spine-plugins-card__chip">
                  {item}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 注册给 ReactFlow 的自定义节点映射表（模块级常量防重复重建）。 */
const SPINE_NODE_TYPES: xyflow.NodeTypes = {
  fileGroupNode: FileGroupNodeView,
  fnCardNode: FnCardNodeView,
  eventCardNode: EventCardNodeView,
  pluginGroupNode: PluginGroupNodeView,
};

/**
 * 骨架竖图内部 ReactFlow 画布主体（依赖 ReactFlowProvider 提供 fitView 句柄）。
 * @param props 外部激活与紧凑视口状态。
 * @returns 完整交互画布 DOM。
 */
function SkeletonSpineCanvasInner(props: SkeletonSpineViewProps): react.JSX.Element {
  const flowInstance = xyflow.useReactFlow();
  const [scope, setScope] = react.useState<graphMod.SkeletonSpineScope>('all');
  const [activeEventName, setActiveEventName] = react.useState<generated.SkeletonEventName | undefined>(undefined);
  const [selectedNodeId, setSelectedNodeId] = react.useState<string | undefined>(undefined);

  const snapshot = generated.SKELETON_SPINE_SNAPSHOT;
  const graph = react.useMemo(
    () =>
      graphMod.buildSkeletonSpineGraph({
        snapshot,
        scope,
        activeEventName,
        selectedNodeId,
      }),
    [snapshot, scope, activeEventName, selectedNodeId],
  );

  const handleFitView = react.useCallback((): void => {
    void flowInstance.fitView({ padding: 0.08, duration: 280, maxZoom: 1.05 });
  }, [flowInstance]);

  //M 首次激活或切换视角范围时自动平滑适应视口，确保全景或子视图完整落框。
  react.useEffect(() => {
    if (props.active === false) return;

    const timer = window.setTimeout(() => {
      void flowInstance.fitView({ padding: 0.08, duration: 260, maxZoom: 1.05 });
    }, 60);
    return () => {
      window.clearTimeout(timer);
    };
  }, [props.active, scope, flowInstance]);

  const handleToggleEventFocus = react.useCallback((evName: generated.SkeletonEventName): void => {
    setSelectedNodeId(undefined);
    setActiveEventName((prev) => {
      if (prev === evName) return undefined;

      return evName;
    });
  }, []);

  const handleResetFilters = react.useCallback((): void => {
    setActiveEventName(undefined);
    setSelectedNodeId(undefined);
  }, []);

  const totalFnCount = react.useMemo(
    () => snapshot.files.reduce((acc, fileItem) => acc + fileItem.functions.length, 0),
    [snapshot],
  );

  return (
    <EventFocusContext.Provider value={handleToggleEventFocus}>
      <div className="jb-spine-shell" aria-label="JimuBots 核心骨架竖图画布">
        {/* 顶部紧凑浮动控制栏 */}
        <div className="jb-spine-toolbar" role="toolbar" aria-label="骨架竖图筛选与图例工具栏">
          <div className="jb-spine-toolbar__row">
            <div className="jb-spine-toolbar__brand">
              <antdIcons.BranchesOutlined />
              <span className="jb-spine-toolbar__title">骨架竖图</span>
              <span className="jb-spine-toolbar__live-badge">
                4 核心文件 · {snapshot.totalPureCodeLines}/600 纯代码 · {totalFnCount} 函数 · 自动同步真实行号
              </span>
            </div>

            <div className="jb-spine-toolbar__scopes" role="tablist" aria-label="视图范围切换">
              {graphMod.SPINE_SCOPE_OPTIONS.map((opt) => {
                let btnLabel = opt.label;
                if (props.isCompactViewport === true) {
                  btnLabel = opt.shortLabel;
                }
                const isSelected = scope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="jb-spine-scope-btn"
                    data-active={isSelected}
                    onClick={() => {
                      setScope(opt.id);
                      setActiveEventName(undefined);
                      setSelectedNodeId(undefined);
                    }}
                  >
                    {btnLabel}
                  </button>
                );
              })}
            </div>

            <div className="jb-spine-toolbar__actions">
              {(activeEventName !== undefined || selectedNodeId !== undefined) && (
                <antd.Button
                  size="small"
                  type="default"
                  icon={<antdIcons.EyeOutlined />}
                  onClick={handleResetFilters}
                >
                  全部显示
                </antd.Button>
              )}
              <antd.Button
                size="small"
                type="primary"
                ghost
                icon={<antdIcons.CompressOutlined />}
                onClick={handleFitView}
              >
                自适应全览
              </antd.Button>
            </div>
          </div>

          <div className="jb-spine-toolbar__row jb-spine-toolbar__row--events">
            <div className="jb-spine-legend" aria-label="连线与角色图例">
              <span className="jb-spine-legend__item">
                <i className="jb-spine-legend__dot jb-spine-legend__dot--spine" />
                中轴主线
              </span>
              <span className="jb-spine-legend__item">
                <i className="jb-spine-legend__dot jb-spine-legend__dot--serial" />
                ctx.serial 串行关口
              </span>
              <span className="jb-spine-legend__item">
                <i className="jb-spine-legend__dot jb-spine-legend__dot--emit" />
                ctx.emit 异步通知
              </span>
            </div>

            <div className="jb-spine-event-chips" role="group" aria-label="点击聚焦 9 个核心事件">
              {snapshot.events.map((ev) => {
                const isChipActive = activeEventName === ev.name;
                let chipKindClass = 'jb-spine-chip--emit';
                if (ev.dispatchKind === 'serial') {
                  chipKindClass = 'jb-spine-chip--serial';
                }
                return (
                  <button
                    key={ev.name}
                    type="button"
                    className={`jb-spine-chip ${chipKindClass}`}
                    data-active={isChipActive}
                    onClick={() => handleToggleEventFocus(ev.name)}
                    title={`${ev.gateLabel} · ${ev.emitterFileRelPath} L${String(ev.emitLine)}`}
                  >
                    <span>{ev.name}</span>
                    <span className="jb-spine-chip__count">{ev.listeners.length}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* 全屏 ReactFlow 画布 */}
        <div className="jb-spine-canvas">
          <xyflow.ReactFlow
            nodes={[...graph.nodes]}
            edges={[...graph.edges]}
            nodeTypes={SPINE_NODE_TYPES}
            fitView
            fitViewOptions={{ padding: 0.08, maxZoom: 1.05 }}
            minZoom={0.18}
            maxZoom={1.85}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable
            zoomOnScroll
            panOnDrag
            proOptions={{ hideAttribution: true }}
            onNodeClick={(_mouseEvent, clickedNode) => {
              if (clickedNode.id.startsWith('event:')) {
                const evName = clickedNode.id.slice('event:'.length) as generated.SkeletonEventName;
                handleToggleEventFocus(evName);
                return;
              }
              setActiveEventName(undefined);
              setSelectedNodeId((prev) => {
                if (prev === clickedNode.id) return undefined;

                return clickedNode.id;
              });
            }}
            onPaneClick={handleResetFilters}
          >
            <xyflow.Background variant={xyflow.BackgroundVariant.Dots} gap={22} size={1.2} />
            <xyflow.Controls position="bottom-left" showInteractive={false} />
            {props.isCompactViewport !== true && (
              <xyflow.MiniMap
                position="bottom-right"
                pannable
                zoomable
                nodeColor={(node) => {
                  const data = node.data as graphMod.SkeletonSpineNodeData | undefined;
                  if (data?.kind === 'fileGroup') return 'rgba(76, 141, 255, 0.25)';

                  if (data?.kind === 'eventCard') {
                    if (data.event.dispatchKind === 'serial') return '#f59e0b';

                    return '#10b981';
                  }
                  if (data?.kind === 'pluginGroup') return '#f59e0b';

                  return '#60a5fa';
                }}
              />
            )}
          </xyflow.ReactFlow>
        </div>
      </div>
    </EventFocusContext.Provider>
  );
}

/**
 * 独立「骨架竖图」顶层导出组件（自带隔离 ReactFlowProvider，不干扰 CausalArchView）。
 * @param props 组件属性。
 * @returns 完整交互骨架竖图视图。
 */
export function SkeletonSpineView(props: SkeletonSpineViewProps): react.JSX.Element {
  return (
    <xyflow.ReactFlowProvider>
      <SkeletonSpineCanvasInner
        active={props.active}
        isCompactViewport={props.isCompactViewport}
      />
    </xyflow.ReactFlowProvider>
  );
}
