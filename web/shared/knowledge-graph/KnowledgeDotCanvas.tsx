/**
 * 积木 AI 多形态知识图谱与 Obsidian 点状双链思考网画布组件（归位 web/shared/knowledge-graph/）：
 * 1. 支持「左→右思维树 (tree-lr) / 金字塔 (pyramid) / 星网双链 (star)」三种结构图形一键切换并自动适配视口；
 * 2. 顶部悬浮 HUD 集成三态图形切换、掌握度筛选胶囊、虚拟滚动多选 #标签、关键词检索与工具开关；
 * 3. 星网模式下保留既有按 botId 持久化拖拽与会话 3 级高亮；点击节点回调打开右侧检查或知识编辑详情。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as posHelper from '../../stores/MapPositionHelper.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as canvasHud from './KnowledgeCanvasHud.tsx';
import * as createModal from './KnowledgeDotCreateModal.tsx';
import * as dotLayout from './KnowledgeDotLayout.ts';
import * as viewportHelper from './KnowledgeDotViewportHelper.ts';
import * as hierarchyLayer from './KnowledgeHierarchyLayer.tsx';
import * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';

/** 知识图谱画布组件属性契约。 */
export interface KnowledgeDotCanvasProps {
  readonly botId: string;                                                /** 当前机器人 ID 或 'all' */
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];          /** 正式思考与知识节点 */
  readonly tools: readonly types.ToolCatalogEntry[];                     /** 后端注册工具目录 */
  readonly checks: readonly mapTypes.ThinkingCheckItem[];                /** 用法启发与约束检查台账 */
  readonly activeSessionId: string;                                      /** 当前激活会话 ID */
  readonly selectedDotId: string;                                        /** 当前选中高亮的节点 ID */
  readonly loading: boolean;                                             /** 是否加载中 */
  readonly hasInspector: boolean;                                        /** 右侧检查或编辑抽屉是否展开 */
  readonly safeLeftInsetPx?: number;                                     /** 左侧悬浮树展开时的安全留白（像素） */
  readonly defaultLayoutMode?: hierarchyLayout.KnowledgeCanvasLayoutMode; /** 默认结构图形模式（默认 star） */
  readonly layoutMode?: hierarchyLayout.KnowledgeCanvasLayoutMode;        /** 可选受控结构图形模式 */
  readonly onChangeLayoutMode?: (input: {                                 /** 可选受控图形切换回调 */
    readonly mode: hierarchyLayout.KnowledgeCanvasLayoutMode;
  }) => void;
  readonly defaultShowTools?: boolean;                                   /** 默认是否显示工具节点（默认 true） */
  readonly masteryFilter?: hierarchyLayout.KnowledgeMasteryFilter;       /** 可选受控掌握度筛选态 */
  readonly onChangeMasteryFilter?: (input: {                            /** 可选受控掌握度筛选切换回调 */
    readonly filter: hierarchyLayout.KnowledgeMasteryFilter;
  }) => void;
  readonly onSelectDot: (input: { readonly nodeId: string }) => void;    /** 选中节点或卡片回调 */
  readonly onRefresh: () => void;                                        /** 手动刷新回调 */
  readonly onNodeCreated: (input: { readonly nodeId: string }) => void;  /** 新建知识节点成功回调 */
  readonly onRequestCreate?: () => void;                                 /** 可选自定义新建知识触发回调 */
}

/**
 * 渲染多形态知识画布（左→右思维树 / 金字塔 / Obsidian 星网双链）与顶部控制 HUD。
 * @param props 画布输入数据、默认形态配置与交互回调。
 * @returns 多形态知识画布 JSX 元素。
 */
export function KnowledgeDotCanvas(props: KnowledgeDotCanvasProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  // ==================== 1. 初始化视口、结构形态、掌握度筛选与拖拽状态 ====================
  const [viewport, setViewport] = react.useState<mapTypes.MapViewport>({
    x: 400,
    y: 280,
    scale: viewportHelper.PRESET_CLEAR_SCALE,
  });
  const [boxSize, setBoxSize] = react.useState<{
    readonly width: number;
    readonly height: number;
    readonly measured: boolean;
  }>({ width: 0, height: 0, measured: false });
  const [localLayoutMode, setLocalLayoutMode] = react.useState<hierarchyLayout.KnowledgeCanvasLayoutMode>(
    () => props.layoutMode ?? props.defaultLayoutMode ?? 'star',
  );
  let layoutMode = localLayoutMode;
  if (props.layoutMode !== undefined) {
    layoutMode = props.layoutMode;
  }
  const handleChangeLayoutMode = (input: { readonly mode: hierarchyLayout.KnowledgeCanvasLayoutMode }): void => {
    if (props.onChangeLayoutMode !== undefined) {
      props.onChangeLayoutMode(input);
      return;
    }
    setLocalLayoutMode(input.mode);
  };
  const [localMasteryFilter, setLocalMasteryFilter] = react.useState<hierarchyLayout.KnowledgeMasteryFilter>('all');
  const [selectedTags, setSelectedTags] = react.useState<readonly string[]>([]);
  const [keyword, setKeyword] = react.useState<string>('');
  const [showTools, setShowTools] = react.useState<boolean>(() => props.defaultShowTools !== false);
  const [positionsByBot, setPositionsByBot] = react.useState<mapTypes.ScopedManualPositionsMap>(() => (
    posHelper.loadScopedPositionsFromStorage({ storageKey: viewportHelper.KB_DOT_POS_KEY })
  ));
  const [dragOverride, setDragOverride] = react.useState<{
    readonly sessionId: string;
    readonly position: mapTypes.MapPosition;
  } | null>(null);
  const [isPanning, setIsPanning] = react.useState<boolean>(false);
  const [createOpen, setCreateOpen] = react.useState<boolean>(false);

  const viewportRef = react.useRef<HTMLDivElement | null>(null);
  const scaleRef = react.useRef<number>(viewport.scale);
  scaleRef.current = viewport.scale;
  const centeredStateRef = react.useRef<{
    botId: string;
    sessionId: string;
    hadDots: boolean;
    layoutMode: hierarchyLayout.KnowledgeCanvasLayoutMode;
    masteryFilter: hierarchyLayout.KnowledgeMasteryFilter;
  }>({
    botId: '',
    sessionId: '',
    hadDots: false,
    layoutMode: props.defaultLayoutMode ?? 'star',
    masteryFilter: 'all',
  });
  const panRef = react.useRef<{ sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null);
  const dotDragRef = react.useRef<{
    id: string;
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    cx: number;
    cy: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = react.useRef<{ id: string; atMs: number } | null>(null);

  let activeMasteryFilter = localMasteryFilter;
  if (props.masteryFilter !== undefined) {
    activeMasteryFilter = props.masteryFilter;
  }

  const handleChangeMastery = (input: { readonly filter: hierarchyLayout.KnowledgeMasteryFilter }): void => {
    if (props.onChangeMasteryFilter !== undefined) {
      props.onChangeMasteryFilter(input);
      return;
    }
    setLocalMasteryFilter(input.filter);
  };

  react.useEffect(() => {
    centeredStateRef.current = {
      botId: '',
      sessionId: '',
      hadDots: false,
      layoutMode,
      masteryFilter: activeMasteryFilter,
    };
    setSelectedTags([]);
    setKeyword('');
  }, [props.botId]);

  // ==================== 2. 计算星网与层级布局、过滤可见节点并绑定尺寸缩放监听 ====================
  const effectivePositions = react.useMemo(() => posHelper.mergeManualAndDragPositions({
    manualPositionsByScope: positionsByBot,
    scopeId: props.botId,
    dragOverride,
  }), [positionsByBot, props.botId, dragOverride]);

  const layout = react.useMemo(() => dotLayout.computeKnowledgeDotLayout({
    thinkingNodes: props.thinkingNodes,
    tools: props.tools,
    checks: props.checks,
    activeSessionId: props.activeSessionId,
    savedPositions: effectivePositions,
  }), [props.thinkingNodes, props.tools, props.checks, props.activeSessionId, effectivePositions]);

  const baseVisibleDots = react.useMemo(() => {
    const cleanKw = keyword.trim().toLowerCase();
    return layout.dots.filter((dot) => {
      if (!showTools && dot.nodeType === 'tool') return false;

      if (selectedTags.length > 0 && !selectedTags.some((tag) => dot.tags.includes(tag))) {
        return false;
      }
      if (cleanKw.length === 0) return true;

      return `${dot.title} ${dot.summary} ${dot.tags.join(' ')} ${dot.toolName}`.toLowerCase().includes(cleanKw);
    });
  }, [layout.dots, showTools, selectedTags, keyword]);

  const masteryCounts = react.useMemo(
    () => hierarchyLayout.countNodesByMastery({ nodes: baseVisibleDots }),
    [baseVisibleDots],
  );

  const visibleDots = react.useMemo(
    () => baseVisibleDots.filter(
      (dot) => hierarchyLayout.matchesMasteryFilter({ tags: dot.tags, filter: activeMasteryFilter }),
    ),
    [baseVisibleDots, activeMasteryFilter],
  );

  const visibleDotById = react.useMemo(() => new Map(visibleDots.map((d) => [d.id, d])), [visibleDots]);
  const visibleEdges = react.useMemo(() => layout.edges.filter(
    (e) => visibleDotById.has(e.source) && visibleDotById.has(e.target),
  ), [layout.edges, visibleDotById]);

  const activeHierarchyLayout = react.useMemo(() => {
    if (layoutMode === 'star') return undefined;

    return hierarchyLayout.computeKnowledgeHierarchyLayout({
      nodes: visibleDots,
      mode: layoutMode,
    });
  }, [layoutMode, visibleDots]);

  const tagSelectOptions = react.useMemo(() => layout.tagStats.map((entry) => ({
    value: entry.tag,
    label: `#${entry.tag} (${String(entry.count)})`,
  })), [layout.tagStats]);

  react.useEffect(() => {
    const el = viewportRef.current;
    if (el === null) return undefined;

    const updateSize = (): void => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) {
        setBoxSize({ width: w, height: h, measured: true });
      }
    };
    updateSize();
    const obs = new ResizeObserver(updateSize);
    obs.observe(el);
    const handleWheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      let factor = 0.89;
      if (ev.deltaY < 0) { factor = 1.12; }
      setViewport((prev) => viewportHelper.zoomViewportAt({
        prev,
        nextScale: prev.scale * factor,
        ax: ev.clientX - rect.left,
        ay: ev.clientY - rect.top,
      }));
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      obs.disconnect();
      el.removeEventListener('wheel', handleWheel);
    };
  }, []);

  react.useEffect(() => {
    if (props.botId.length === 0 || !boxSize.measured) return;
    if (props.loading && props.thinkingNodes.length === 0) return;

    const hitDots = viewportHelper.pickSessionHitDots({
      dots: visibleDots,
      activeSessionId: props.activeSessionId,
    });
    const prev = centeredStateRef.current;
    const isNewBot = prev.botId !== props.botId;
    const isFirstDotsLoaded = !prev.hadDots && visibleDots.length > 0;
    const isNewSessionWithHits = prev.sessionId !== props.activeSessionId && hitDots.length > 0;
    const isNewMode = prev.layoutMode !== layoutMode;
    const isNewMastery = prev.masteryFilter !== activeMasteryFilter;
    const shouldRecenter = isNewBot || isFirstDotsLoaded || isNewSessionWithHits || isNewMode || isNewMastery;
    if (!shouldRecenter) return;

    if (activeHierarchyLayout !== undefined) {
      if (visibleDots.length > 0 || isNewBot || isNewMode || isNewMastery) {
        setViewport(viewportHelper.computeBoundsFitViewport({
          bounds: activeHierarchyLayout.bounds,
          width: boxSize.width,
          height: boxSize.height,
          safeLeftInsetPx: props.safeLeftInsetPx,
        }));
      }
    }
    if (activeHierarchyLayout === undefined) {
      let targetDots: readonly dotLayout.KnowledgeDotNode[] = visibleDots;
      if (hitDots.length > 0) { targetDots = hitDots; }
      if (targetDots.length === 0 && !isNewBot && !isNewMode && !isNewMastery) return;

      setViewport(viewportHelper.computeFitViewport({
        dots: targetDots,
        width: boxSize.width,
        height: boxSize.height,
        safeLeftInsetPx: props.safeLeftInsetPx,
      }));
    }

    centeredStateRef.current = {
      botId: props.botId,
      sessionId: props.activeSessionId,
      hadDots: visibleDots.length > 0,
      layoutMode,
      masteryFilter: activeMasteryFilter,
    };
  }, [
    props.botId,
    props.activeSessionId,
    props.loading,
    props.thinkingNodes.length,
    props.safeLeftInsetPx,
    boxSize.measured,
    boxSize.width,
    boxSize.height,
    visibleDots,
    activeHierarchyLayout,
    layoutMode,
    activeMasteryFilter,
  ]);

  react.useEffect(() => {
    const onMove = (ev: PointerEvent): void => {
      const drag = dotDragRef.current;
      if (drag === null) return;

      if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) > 4) { drag.moved = true; }
      if (!drag.moved) return;

      drag.cx = Math.round(drag.ox + (ev.clientX - drag.sx) / scaleRef.current);
      drag.cy = Math.round(drag.oy + (ev.clientY - drag.sy) / scaleRef.current);
      setDragOverride({ sessionId: drag.id, position: { x: drag.cx, y: drag.cy } });
    };
    const onUp = (): void => {
      const drag = dotDragRef.current;
      if (drag === null) return;

      dotDragRef.current = null;
      if (drag.moved) {
        suppressClickRef.current = { id: drag.id, atMs: Date.now() };
        if (drag.cx !== drag.ox || drag.cy !== drag.oy) {
          setPositionsByBot((prev) => posHelper.updateScopedPositionMap({
            storageKey: viewportHelper.KB_DOT_POS_KEY,
            prevAll: prev,
            scopeId: props.botId,
            sessionId: drag.id,
            position: { x: drag.cx, y: drag.cy },
          }));
        }
      }
      setDragOverride(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [props.botId]);

  // ==================== 3. 定义缩放预设与居中适配处理器 ====================
  const applyCenterScale = (targetScale: number): void => {
    const geo = viewportHelper.getVisualCenter({
      width: boxSize.width,
      height: boxSize.height,
      safeLeftInsetPx: props.safeLeftInsetPx,
    });
    setViewport((prev) => viewportHelper.zoomViewportAt({
      prev,
      nextScale: targetScale,
      ax: geo.centerX,
      ay: geo.centerY,
    }));
  };

  const fitToVisible = (targetScale?: number): void => {
    if (activeHierarchyLayout !== undefined) {
      setViewport(viewportHelper.computeBoundsFitViewport({
        bounds: activeHierarchyLayout.bounds,
        width: boxSize.width,
        height: boxSize.height,
        safeLeftInsetPx: props.safeLeftInsetPx,
        targetScale,
      }));
      return;
    }

    const hitDots = viewportHelper.pickSessionHitDots({
      dots: visibleDots,
      activeSessionId: props.activeSessionId,
    });
    let targetDots: readonly dotLayout.KnowledgeDotNode[] = visibleDots;
    if (hitDots.length > 0 && targetScale === undefined) {
      targetDots = hitDots;
    }
    setViewport(viewportHelper.computeFitViewport({
      dots: targetDots,
      width: boxSize.width,
      height: boxSize.height,
      safeLeftInsetPx: props.safeLeftInsetPx,
      targetScale,
    }));
  };

  // ==================== 4. 渲染多形态知识画布舞台、HUD 与缩放条 ====================
  const gridStep = Math.max(12, Math.round(28 * viewport.scale));
  const dotBgStyle: react.CSSProperties = {
    backgroundSize: `${String(gridStep)}px ${String(gridStep)}px`,
    backgroundPosition: `${String(viewport.x)}px ${String(viewport.y)}px`,
  };
  let canvasCls = `jb-kb-canvas is-mode-${layoutMode}`;
  if (isPanning) { canvasCls += ' is-panning'; }
  if (props.hasInspector) { canvasCls += ' has-inspector'; }
  if (props.activeSessionId.length === 0) { canvasCls += ' is-no-session'; }
  const worldTransform = `translate(${String(viewport.x)}px, ${String(viewport.y)}px) scale(${String(viewport.scale)})`;

  return (
    <section className={canvasCls} aria-label="多形态知识图谱与思考网画布">
      <div
        ref={viewportRef}
        className="jb-kb-viewport"
        style={dotBgStyle}
        onPointerDown={(ev) => {
          if (ev.button !== 0) return;

          const hitUi = ev.target instanceof HTMLElement
            && ev.target.closest('.jb-kb-dot, .jb-kb-hcard, .jb-kb-hud, .jb-kb-zoom-bar') !== null;
          if (hitUi) return;

          ev.currentTarget.setPointerCapture(ev.pointerId);
          panRef.current = { sx: ev.clientX, sy: ev.clientY, vx: viewport.x, vy: viewport.y, moved: false };
          setIsPanning(true);
        }}
        onPointerMove={(ev) => {
          const pan = panRef.current;
          if (pan === null || dotDragRef.current !== null) return;

          const dx = ev.clientX - pan.sx;
          const dy = ev.clientY - pan.sy;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) { pan.moved = true; }
          setViewport((prev) => ({ x: Math.round(pan.vx + dx), y: Math.round(pan.vy + dy), scale: prev.scale }));
        }}
        onPointerUp={() => {
          const pan = panRef.current;
          if (pan === null) return;

          panRef.current = null;
          setIsPanning(false);
          if (!pan.moved && props.selectedDotId.length > 0) { props.onSelectDot({ nodeId: '' }); }
        }}
        onPointerCancel={() => { panRef.current = null; setIsPanning(false); }}
      >
        <div className="jb-kb-world" style={{ transform: worldTransform }}>
          {activeHierarchyLayout !== undefined && (
            <hierarchyLayer.KnowledgeHierarchyLayer
              layout={activeHierarchyLayout}
              selectedNodeId={props.selectedDotId}
              onSelectNode={props.onSelectDot}
            />
          )}

          {activeHierarchyLayout === undefined && (
            <>
              <svg className="jb-kb-edges" width="1" height="1">
                {visibleEdges.map((edge) => {
                  const sDot = visibleDotById.get(edge.source);
                  const tDot = visibleDotById.get(edge.target);
                  if (sDot === undefined || tDot === undefined) return null;

                  const touchesSel = props.selectedDotId.length > 0
                    && (edge.source === props.selectedDotId || edge.target === props.selectedDotId);
                  const bothUsed = sDot.tier === 'used' && tDot.tier === 'used';
                  let edgeCls = `jb-kb-edge jb-kb-edge--${edge.kind}`;
                  if (touchesSel || bothUsed) { edgeCls += ' is-highlighted'; }
                  if (props.selectedDotId.length > 0 && !touchesSel) { edgeCls += ' is-dimmed'; }
                  return <line key={edge.id} x1={sDot.x} y1={sDot.y} x2={tDot.x} y2={tDot.y} className={edgeCls} />;
                })}
              </svg>

              {visibleDots.map((dot) => {
                let dotCls = `jb-kb-dot tier-${dot.tier} jb-kb-dot--${dot.nodeType}`;
                if (dot.mastery !== 'normal') { dotCls += ` is-${dot.mastery}`; }
                if (dot.isVirtualTool) { dotCls += ' is-virtual-tool'; }
                if (dot.id === props.selectedDotId) { dotCls += ' is-selected'; }
                if (dragOverride !== null && dragOverride.sessionId === dot.id) { dotCls += ' is-dragging'; }
                const tipAndSub = viewportHelper.buildDotTooltipAndSub({ dot });
                return (
                  <antd.Tooltip key={dot.id} title={tipAndSub.tooltip} placement="top">
                    <button
                      type="button"
                      className={dotCls}
                      aria-label={dot.title}
                      style={{ left: `${String(dot.x)}px`, top: `${String(dot.y)}px` }}
                      onPointerDown={(ev) => {
                        if (ev.button !== 0) return;

                        ev.stopPropagation();
                        dotDragRef.current = {
                          id: dot.id,
                          sx: ev.clientX,
                          sy: ev.clientY,
                          ox: dot.x,
                          oy: dot.y,
                          cx: dot.x,
                          cy: dot.y,
                          moved: false,
                        };
                      }}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        const sup = suppressClickRef.current;
                        const isSuppressed = sup !== null && sup.id === dot.id && Date.now() - sup.atMs < 260;
                        if (isSuppressed) return;

                        props.onSelectDot({ nodeId: dot.id });
                      }}
                    >
                      <span className="jb-kb-dot__orb">
                        {dot.nodeType === 'tool' && <antdIcons.ToolOutlined className="jb-kb-dot__icon" />}
                        {dot.tier === 'used' && dot.orderIndex > 0 && (
                          <span className="jb-kb-dot__order">{String(dot.orderIndex)}</span>
                        )}
                      </span>
                      <span className="jb-kb-dot__label">
                        {viewportHelper.formatDotShortTitle({ title: dot.title })}
                      </span>
                      {dot.mastery === 'focus' && (
                        <span className="jb-kb-dot__mastery is-focus">★ 重点精读</span>
                      )}
                      {dot.mastery === 'mastered' && (
                        <span className="jb-kb-dot__mastery is-mastered">✓ 已掌握·过一眼即可</span>
                      )}
                      {tipAndSub.subLabel.length > 0 && (
                        <span className="jb-kb-dot__sub">{tipAndSub.subLabel}</span>
                      )}
                    </button>
                  </antd.Tooltip>
                );
              })}
            </>
          )}
        </div>

        {visibleDots.length === 0 && !props.loading && (
          <div className="jb-smap-empty">
            <antdIcons.DeploymentUnitOutlined className="jb-smap-empty__icon" />
            <strong>当前过滤条件下暂无可见知识节点</strong>
            <p>可点击右上「+ 新建知识」沉淀业务知识，或切换掌握度与标签筛选条件。</p>
          </div>
        )}
      </div>

      <canvasHud.KnowledgeCanvasHud
        layoutMode={layoutMode}
        masteryFilter={activeMasteryFilter}
        masteryCounts={masteryCounts}
        visibleCount={visibleDots.length}
        totalCount={baseVisibleDots.length}
        tagOptions={tagSelectOptions}
        selectedTags={selectedTags}
        keyword={keyword}
        showTools={showTools}
        loading={props.loading}
        onChangeLayoutMode={handleChangeLayoutMode}
        onChangeMasteryFilter={handleChangeMastery}
        onChangeTags={({ tags }) => setSelectedTags(tags)}
        onChangeKeyword={({ keyword: nextKw }) => setKeyword(nextKw)}
        onToggleShowTools={setShowTools}
        onRefresh={props.onRefresh}
        onRequestCreate={() => {
          if (props.onRequestCreate !== undefined) {
            props.onRequestCreate();
            return;
          }
          setCreateOpen(true);
        }}
      />

      <canvasHud.KnowledgeCanvasZoomBar
        scale={viewport.scale}
        layoutMode={layoutMode}
        onApplyScale={applyCenterScale}
        onFitView={() => fitToVisible()}
        onResetStarPositions={() => {
          setPositionsByBot((prev) => posHelper.clearScopedPositionMap({
            storageKey: viewportHelper.KB_DOT_POS_KEY,
            prevAll: prev,
            scopeId: props.botId,
          }));
          fitToVisible(viewportHelper.PRESET_CLEAR_SCALE);
          void antdMsg.success('已重置星网坐标');
        }}
      />

      <createModal.KnowledgeDotCreateModal
        open={createOpen}
        botId={props.botId}
        activeSessionId={props.activeSessionId}
        onClose={() => setCreateOpen(false)}
        onCreated={props.onNodeCreated}
      />
    </section>
  );
}
