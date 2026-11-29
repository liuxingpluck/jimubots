/**
 * JimuBots v0.8 独立知识库纯 SVG 交互式知识关系图谱视图（GraphView.tsx）：
 * - 调用 `GET ./api/kb/graph` 加载全库图谱（内置 AbortController 与单调请求序号防并发竞态）；
 * - 复用 `GraphLayout.ts` 确定性纯函数布局与自适应 SVG `viewBox`，支持滚轮/按钮缩放（0.5x–2.2x）、拖拽平移、单节点微调与一键重置视图；
 * - 支持按当前选中文档自动高亮 1 跳直接邻居节点与关联边（非关联节点降透明至 0.25）、按关键词高亮过滤、节点悬停浮层（标题/入链/出链数）；
 * - 清晰区分「知识文档（kb）」「关联任务（ctlist）」「关联记忆（mem）」三类实体图例，点击知识文档节点直达打开编辑，完整适配深浅双主题 CSS 变量。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as api from './Api.ts';
import * as deepLink from './DeepLink.ts';
import * as graphLayout from './GraphLayout.ts';
import type * as types from './Types.ts';

/** 关系图谱组件入参契约。 */
export interface GraphViewProps {
  readonly tags: readonly types.KbTagCount[];                       /** 全库标签统计列表（供下拉筛选） */
  readonly initialTag?: string;                                     /** 可选初始筛选标签 */
  readonly activeDocId?: string | null;                             /** 当前选中知识库文档 ID（用于 1 跳聚焦） */
  readonly outgoingLinks?: readonly types.KbResolvedLinkItem[];     /** 可选当前文档已解析出链（含任务/记忆节点） */
  readonly backlinkItems?: readonly types.KbResolvedLinkItem[];     /** 可选当前文档反向链接（含任务/记忆节点） */
  readonly themeMode: types.KbThemeMode;                            /** 当前深浅主题模式 */
  readonly refreshNonce: number;                                    /** 外部触发的图谱刷新计数器 */
  readonly onOpenDoc: (docId: string) => void;                      /** 点击知识文档节点直接打开回调 */
  readonly onBackWorkspace: () => void;                             /** 返回三栏编辑工作区回调 */
  readonly onUnauthorized: () => void;                              /** 鉴权失效回调 */
}

/** 图谱拖拽会话状态。 */
interface GraphDragState {
  readonly mode: 'pan' | 'node';     /** 拖拽类型（画布平移或单节点微调） */
  readonly nodeId?: string;          /** 被拖拽节点 ID */
  readonly startClientX: number;     /** 按下屏幕横坐标 */
  readonly startClientY: number;     /** 按下屏幕纵坐标 */
  readonly originX: number;          /** 初始平移或节点横坐标 */
  readonly originY: number;          /** 初始平移或节点纵坐标 */
  readonly moved: boolean;           /** 是否已移动超过点击阈值 */
}

/** 实体类型视觉配色与徽标映射（禁止 switch）。 */
const ENTITY_VISUAL_META: Readonly<
  Record<
    types.KbGraphEntityKind,
    {
      readonly fill: string;        /** 主体填充色 */
      readonly icon: string;        /** 节点浮层前缀图标 */
      readonly label: string;       /** 中文图例标签 */
      readonly badgeCls: string;    /** 浮层徽标样式类 */
    }
  >
> = {
  kb: {
    fill: 'var(--kb-accent)',
    icon: '📝',
    label: '知识文档',
    badgeCls: 'kb-graph-kind-badge kind-kb',
  },
  ctlist: {
    fill: 'var(--kb-ok)',
    icon: '☑️',
    label: '关联任务',
    badgeCls: 'kb-graph-kind-badge kind-ctlist',
  },
  mem: {
    fill: '#8b5cf6',
    icon: '🧠',
    label: '关联记忆',
    badgeCls: 'kb-graph-kind-badge kind-mem',
  },
};

/** 缩放按钮单步增量。 */
const ZOOM_BUTTON_STEP = 0.2;

/**
 * 截断图谱节点下方的展示标题，避免超长文本遮挡相邻节点。
 * @param rawTitle 原始节点标题。
 * @param maxChars 最大保留字符数。
 * @returns 截断后的展示标题。
 */
function truncateGraphLabel(rawTitle: string, maxChars: number): string {
  const clean = rawTitle.trim();
  if (clean.length <= maxChars) return clean;

  return `${clean.slice(0, maxChars - 1)}…`;
}

/**
 * 渲染纯 SVG 零依赖交互式知识关系图谱视图。
 * @param props 图谱组件属性对象。
 * @returns 关系图谱元素。
 */
export function GraphView(props: GraphViewProps): react.ReactElement {
  const {
    tags,
    initialTag,
    activeDocId,
    outgoingLinks,
    backlinkItems,
    themeMode,
    refreshNonce,
    onOpenDoc,
    onBackWorkspace,
    onUnauthorized,
  } = props;

  const stageRef = react.useRef<HTMLDivElement | null>(null);
  const svgRef = react.useRef<SVGSVGElement | null>(null);
  const graphLoadSeqRef = react.useRef<number>(0);
  const abortControllerRef = react.useRef<AbortController | null>(null);
  const onUnauthorizedRef = react.useRef<() => void>(onUnauthorized);

  react.useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  const [stageSize, setStageSize] = react.useState<{
    readonly width: number;
    readonly height: number;
  }>({
    width: graphLayout.GRAPH_DEFAULT_WIDTH,
    height: graphLayout.GRAPH_DEFAULT_HEIGHT,
  });
  const [selectedTag, setSelectedTag] = react.useState<string>(initialTag ?? '');
  const [highlightQuery, setHighlightQuery] = react.useState<string>('');
  const [loading, setLoading] = react.useState<boolean>(false);
  const [errorText, setErrorText] = react.useState<string>('');
  const [truncated, setTruncated] = react.useState<boolean>(false);
  const [rawNodes, setRawNodes] = react.useState<readonly types.KbGraphNode[]>([]);
  const [rawEdges, setRawEdges] = react.useState<readonly types.KbGraphEdge[]>([]);
  const [nodeOverrides, setNodeOverrides] = react.useState<
    ReadonlyMap<string, { readonly x: number; readonly y: number }>
  >(() => new Map());
  const [zoom, setZoom] = react.useState<number>(1);
  const [pan, setPan] = react.useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const [pinnedFocusId, setPinnedFocusId] = react.useState<string | null>(activeDocId ?? null);
  const [hoveredNodeId, setHoveredNodeId] = react.useState<string | null>(null);
  const [dragState, setDragState] = react.useState<GraphDragState | null>(null);

  //M 外部当前选中文档变化时，同步默认聚焦节点以便打开图谱直接高亮 1 跳邻居。
  react.useEffect(() => {
    setPinnedFocusId(activeDocId ?? null);
  }, [activeDocId]);

  //M 追踪图谱舞台容器尺寸以驱动自适应 viewBox 比例。
  react.useEffect(() => {
    const stageEl = stageRef.current;
    if (stageEl === null) return;

    const syncSize = (): void => {
      setStageSize({
        width: Math.max(320, stageEl.clientWidth),
        height: Math.max(240, stageEl.clientHeight),
      });
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(stageEl);
    return () => {
      observer.disconnect();
    };
  }, []);

  /**
   * 请求后端图谱接口（带 AbortController 与单调序号防竞态）。
   * @param tagFilter 可选标签过滤词。
   */
  const loadGraphData = react.useCallback(
    async (tagFilter: string): Promise<void> => {
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const reqSeq = graphLoadSeqRef.current + 1;
      graphLoadSeqRef.current = reqSeq;

      setLoading(true);
      setErrorText('');
      try {
        const resp = await api.fetchGraph(tagFilter, { signal: controller.signal });
        if (reqSeq !== graphLoadSeqRef.current || controller.signal.aborted) return;

        setRawNodes(resp.nodes);
        setRawEdges(resp.edges);
        setTruncated(resp.truncated === true);
        setNodeOverrides(new Map());
        setZoom(1);
        setPan({ x: 0, y: 0 });
      } catch (err: unknown) {
        if (reqSeq !== graphLoadSeqRef.current || controller.signal.aborted) return;

        if (err instanceof api.KbApiError && err.isAborted) return;

        if (err instanceof api.KbApiError && err.isUnauthorized) {
          onUnauthorizedRef.current();
        }
        setErrorText(api.getReadableError(err));
      } finally {
        if (reqSeq === graphLoadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  //M 依赖标签过滤词或外部 refreshNonce 刷新图谱，组件卸载时中止挂起请求。
  react.useEffect(() => {
    void loadGraphData(selectedTag);
    return () => {
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort();
      }
    };
  }, [loadGraphData, selectedTag, refreshNonce]);

  //M 将当前文档已解析的关联任务（ctlist）与关联记忆（mem）无缝并入可视化子图。
  const mergedGraph = react.useMemo(
    () =>
      graphLayout.mergeExternalEntityLinksIntoGraph({
        nodes: rawNodes,
        edges: rawEdges,
        activeDocId: activeDocId ?? null,
        outgoingLinks,
        backlinkItems,
      }),
    [activeDocId, backlinkItems, outgoingLinks, rawEdges, rawNodes],
  );

  const nodes = mergedGraph.nodes;
  const edges = mergedGraph.edges;

  //M 确定性纯函数布局计算。
  const layoutResult = react.useMemo(
    () =>
      graphLayout.computeDeterministicGraphLayout({
        nodes,
        edges,
        width: stageSize.width,
        height: stageSize.height,
      }),
    [edges, nodes, stageSize.height, stageSize.width],
  );

  //M 合并用户单节点微调坐标覆盖。
  const effectivePositions = react.useMemo(() => {
    if (nodeOverrides.size === 0) return layoutResult.positions;

    const merged = new Map<string, graphLayout.GraphNodeLayoutItem>(layoutResult.positions);
    for (const [nodeId, overridePos] of nodeOverrides.entries()) {
      const baseItem = merged.get(nodeId);
      if (baseItem !== undefined) {
        merged.set(nodeId, { ...baseItem, x: overridePos.x, y: overridePos.y });
      }
    }
    return merged;
  }, [layoutResult.positions, nodeOverrides]);

  //M 1 跳高亮聚焦：悬停节点优先，其次为当前锁定聚焦文档（默认当前选中文档）。
  const effectiveFocusNodeId = hoveredNodeId ?? pinnedFocusId;
  const oneHopHighlight = react.useMemo(
    () =>
      graphLayout.computeOneHopHighlight({
        focusNodeId: effectiveFocusNodeId,
        nodes,
        edges,
      }),
    [edges, effectiveFocusNodeId, nodes],
  );

  //M 关键词过滤高亮集合。
  const matchedSearchIds = react.useMemo(
    () => graphLayout.matchGraphKeywordNodes({ nodes, query: highlightQuery }),
    [highlightQuery, nodes],
  );

  const hoveredNode = react.useMemo((): types.KbGraphNode | null => {
    if (hoveredNodeId === null) return null;

    return nodes.find((nodeItem) => nodeItem.id === hoveredNodeId) ?? null;
  }, [hoveredNodeId, nodes]);

  const pinnedFocusNode = react.useMemo((): types.KbGraphNode | null => {
    if (pinnedFocusId === null) return null;

    return nodes.find((nodeItem) => nodeItem.id === pinnedFocusId) ?? null;
  }, [nodes, pinnedFocusId]);

  const pinnedFocusCtlistHref = react.useMemo((): string | null => {
    if (pinnedFocusNode === null) return null;

    const kind = graphLayout.resolveGraphEntityKind({ node: pinnedFocusNode });
    if (kind !== 'ctlist') return null;

    const safeEntityId = deepLink.extractSafeCtlistEntityId({
      entityId: pinnedFocusNode.entityId,
      urn: pinnedFocusNode.urn,
      id: pinnedFocusNode.id,
    });
    if (safeEntityId === null) return null;

    return deepLink.buildSafeCtlistItemHref({ entityId: safeEntityId });
  }, [pinnedFocusNode]);

  const activeSvgViewBox = react.useMemo(
    () =>
      graphLayout.computeInteractiveViewBox({
        bounds: layoutResult.bounds,
        zoom,
        panX: pan.x,
        panY: pan.y,
      }),
    [layoutResult.bounds, pan.x, pan.y, zoom],
  );

  /**
   * 调整缩放倍率至合法区间 `[0.5, 2.2]`。
   * @param deltaZoom 缩放增量。
   */
  const handleStepZoom = (deltaZoom: number): void => {
    setZoom((prev) => graphLayout.clampGraphZoom({ zoom: prev + deltaZoom }));
  };

  /**
   * 一键重置视图缩放、平移与手动拖拽覆盖，回到自适应全图居中态。
   */
  const handleResetView = (): void => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setNodeOverrides(new Map());
  };

  /**
   * 将屏幕像素位移换算为当前 SVG viewBox 逻辑坐标位移。
   * @param clientDx 屏幕水平位移。
   * @param clientDy 屏幕垂直位移。
   * @returns 逻辑坐标位移量。
   */
  const toLogicDelta = (
    clientDx: number,
    clientDy: number,
  ): { readonly dx: number; readonly dy: number } => {
    const svgEl = svgRef.current;
    let rectW = stageSize.width;
    let rectH = stageSize.height;
    if (svgEl !== null) {
      const rect = svgEl.getBoundingClientRect();
      if (rect.width > 0) rectW = rect.width;
      if (rect.height > 0) rectH = rect.height;
    }
    const viewW = layoutResult.bounds.width / zoom;
    const viewH = layoutResult.bounds.height / zoom;
    return {
      dx: (clientDx / rectW) * viewW,
      dy: (clientDy / rectH) * viewH,
    };
  };

  /**
   * 处理图谱空白区指针按下，开启画布平移（轻点空白区可取消当前锁定聚焦）。
   * @param event SVG 指针事件。
   */
  const handleSvgPointerDown = (event: react.PointerEvent<SVGSVGElement>): void => {
    if (event.button !== 0) return;

    event.currentTarget.setPointerCapture(event.pointerId);
    setDragState({
      mode: 'pan',
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: pan.x,
      originY: pan.y,
      moved: false,
    });
  };

  /**
   * 处理图谱节点指针按下，记录起点以区分单节点拖拽微调与点击打开文档。
   * @param event 节点指针按下事件。
   * @param nodeId 目标节点 ID。
   */
  const handleNodePointerDown = (
    event: react.PointerEvent<SVGGElement>,
    nodeId: string,
  ): void => {
    event.stopPropagation();
    if (event.button !== 0) return;

    const nodePos = effectivePositions.get(nodeId);
    if (nodePos === undefined) return;

    svgRef.current?.setPointerCapture(event.pointerId);
    setDragState({
      mode: 'node',
      nodeId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: nodePos.x,
      originY: nodePos.y,
      moved: false,
    });
  };

  /**
   * 处理图谱拖拽移动（平移视口或微调单个节点位置）。
   * @param event SVG 指针移动事件。
   */
  const handleSvgPointerMove = (event: react.PointerEvent<SVGSVGElement>): void => {
    if (dragState === null) return;

    const clientDx = event.clientX - dragState.startClientX;
    const clientDy = event.clientY - dragState.startClientY;
    const moved = dragState.moved || Math.hypot(clientDx, clientDy) > 4;
    if (!moved) return;

    const logicDelta = toLogicDelta(clientDx, clientDy);

    if (dragState.mode === 'pan') {
      setPan({
        x: Math.round((dragState.originX + logicDelta.dx) * 10) / 10,
        y: Math.round((dragState.originY + logicDelta.dy) * 10) / 10,
      });
      if (!dragState.moved) {
        setDragState({ ...dragState, moved: true });
      }
      return;
    }

    if (dragState.mode === 'node' && dragState.nodeId !== undefined) {
      const targetId = dragState.nodeId;
      const nextX = Math.round((dragState.originX + logicDelta.dx) * 10) / 10;
      const nextY = Math.round((dragState.originY + logicDelta.dy) * 10) / 10;
      setNodeOverrides((prevMap) => {
        const nextMap = new Map(prevMap);
        nextMap.set(targetId, { x: nextX, y: nextY });
        return nextMap;
      });
      if (!dragState.moved) {
        setDragState({ ...dragState, moved: true });
      }
    }
  };

  /**
   * 结束指针拖拽：点击 `kb` 知识文档节点直接关闭图谱并打开该文档；点击外部任务/记忆节点聚焦其 1 跳邻居。
   * @param event SVG 指针抬起事件。
   */
  const handleSvgPointerUp = (event: react.PointerEvent<SVGSVGElement>): void => {
    if (dragState === null) return;

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    let clickedNodeId: string | null = null;
    let clickedBlankStage = false;
    if (dragState.mode === 'node' && !dragState.moved && dragState.nodeId !== undefined) {
      clickedNodeId = dragState.nodeId;
    }
    if (dragState.mode === 'pan' && !dragState.moved) {
      clickedBlankStage = true;
    }

    setDragState(null);

    if (clickedBlankStage) {
      setPinnedFocusId(null);
      return;
    }

    if (clickedNodeId !== null) {
      const clickedNode = nodes.find((n) => n.id === clickedNodeId);
      if (clickedNode === undefined) return;

      const entityKind = graphLayout.resolveGraphEntityKind({ node: clickedNode });
      if (entityKind === 'kb') {
        onOpenDoc(clickedNode.id);
        return;
      }

      setPinnedFocusId(clickedNode.id);
      const kindLabel = ENTITY_VISUAL_META[entityKind].label;
      void antd.message.info(`已聚焦${kindLabel}「${clickedNode.title}」的关联文档`);
    }
  };

  /**
   * 处理指针意外中断（如触摸手势抢占或窗口失焦），释放指针捕获并重置拖拽状态避免画布卡死。
   * @param event SVG 指针取消事件。
   */
  const handleSvgPointerCancel = (event: react.PointerEvent<SVGSVGElement>): void => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragState(null);
  };

  //M 使用原生非被动 wheel 事件监听实现滚轮缩放（0.5x–2.2x），彻底消除 Chromium/WebView2 被动监听 preventDefault 警告。
  react.useEffect(() => {
    const svgEl = svgRef.current;
    if (svgEl === null) return;

    const handleNativeWheel = (event: WheelEvent): void => {
      event.preventDefault();
      let factor = 1.12;
      if (event.deltaY > 0) {
        factor = 0.89;
      }
      setZoom((prev) => graphLayout.clampGraphZoom({ zoom: prev * factor }));
    };

    svgEl.addEventListener('wheel', handleNativeWheel, { passive: false });
    return () => {
      svgEl.removeEventListener('wheel', handleNativeWheel);
    };
  }, []);

  let edgeBaseStroke = 'rgba(130, 152, 192, 0.42)';
  if (themeMode === 'light') {
    edgeBaseStroke = 'rgba(100, 116, 139, 0.36)';
  }

  let selectedTagValue: string | undefined = undefined;
  if (selectedTag.length > 0) {
    selectedTagValue = selectedTag;
  }

  const activeDocExistsInGraph =
    activeDocId !== undefined && activeDocId !== null && effectivePositions.has(activeDocId);

  //M 悬停时展示悬停节点详情；未悬停但已点击聚焦外部任务/记忆节点时，保持详情卡常驻以便点击「打开关联任务 ↗」。
  let activeCardNode: types.KbGraphNode | null = hoveredNode;
  if (activeCardNode === null && pinnedFocusNode !== null) {
    const pinnedKind = graphLayout.resolveGraphEntityKind({ node: pinnedFocusNode });
    if (pinnedKind !== 'kb') {
      activeCardNode = pinnedFocusNode;
    }
  }

  const cardMetrics = react.useMemo(() => {
    if (activeCardNode === null) return null;

    return effectivePositions.get(activeCardNode.id) ?? null;
  }, [activeCardNode, effectivePositions]);

  let cardKind: types.KbGraphEntityKind = 'kb';
  if (activeCardNode !== null) {
    cardKind = graphLayout.resolveGraphEntityKind({ node: activeCardNode });
  }
  const cardVisual = ENTITY_VISUAL_META[cardKind];

  let cardNodeIcon = cardVisual.icon;
  if (
    activeCardNode !== null
    && cardKind === 'kb'
    && activeCardNode.docType !== undefined
    && api.isCanvasDocType(activeCardNode.docType)
  ) {
    cardNodeIcon = '🎨';
  }

  let cardCtlistHref: string | null = null;
  if (activeCardNode !== null && cardKind === 'ctlist') {
    const safeCardEntityId = deepLink.extractSafeCtlistEntityId({
      entityId: activeCardNode.entityId,
      urn: activeCardNode.urn,
      id: activeCardNode.id,
    });
    if (safeCardEntityId !== null) {
      cardCtlistHref = deepLink.buildSafeCtlistItemHref({ entityId: safeCardEntityId });
    }
  }

  const zoomPercentText = `${String(Math.round(zoom * 100))}%`;

  let focusBtnType: 'primary' | 'default' = 'default';
  if (pinnedFocusId === activeDocId) {
    focusBtnType = 'primary';
  }

  let truncatedSuffix = '';
  if (truncated) {
    truncatedSuffix = '（已限流）';
  }

  let cardActionHint = '点击节点锁定聚焦 1 跳关联文档';
  if (cardKind === 'kb') {
    cardActionHint = '点击节点关闭图谱并打开该文档';
  }
  if (cardKind === 'ctlist') {
    cardActionHint = '点击节点聚焦 1 跳关联文档，可一键直达关联任务';
  }

  let cardClassName = 'kb-graph-hover-card';
  if (cardCtlistHref !== null) {
    cardClassName = 'kb-graph-hover-card has-action';
  }

  return (
    <div className="kb-graph-shell">
      <div className="kb-graph-toolbar">
        <div className="kb-graph-toolbar-left">
          <antd.Button
            size="small"
            icon={<antdIcons.ArrowLeftOutlined />}
            onClick={onBackWorkspace}
          >
            返回知识库
          </antd.Button>
          <antd.Select
            allowClear
            showSearch
            size="small"
            style={{ width: 172 }}
            placeholder="按 #标签 过滤图谱"
            value={selectedTagValue}
            options={tags.map((item) => ({
              value: item.tag,
              label: `#${item.tag} (${String(item.count)})`,
            }))}
            onChange={(nextVal) => {
              let nextTag = '';
              if (typeof nextVal === 'string') {
                nextTag = nextVal;
              }
              setSelectedTag(nextTag);
            }}
          />
          <antd.Input
            allowClear
            size="small"
            style={{ width: 204 }}
            prefix={<antdIcons.SearchOutlined />}
            placeholder="按关键词高亮过滤节点..."
            value={highlightQuery}
            onChange={(event) => setHighlightQuery(event.target.value)}
          />
          {activeDocExistsInGraph && (
            <antd.Button
              size="small"
              type={focusBtnType}
              onClick={() => {
                if (pinnedFocusId === activeDocId) {
                  setPinnedFocusId(null);
                  return;
                }
                setPinnedFocusId(activeDocId ?? null);
              }}
            >
              聚焦当前文档
            </antd.Button>
          )}
          {pinnedFocusCtlistHref !== null && (
            <a
              className="kb-graph-open-task-btn"
              href={pinnedFocusCtlistHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              打开关联任务 ↗
            </a>
          )}
        </div>

        <div className="kb-graph-toolbar-right">
          <span className="kb-graph-legend" title="知识库 Markdown 与画布文档">
            <i className="kb-graph-dot kb-graph-dot-kb" />
            知识文档
          </span>
          <span className="kb-graph-legend" title="关联的任务清单条目">
            <i className="kb-graph-dot kb-graph-dot-ctlist" />
            关联任务
          </span>
          <span className="kb-graph-legend" title="关联的长期记忆节点">
            <i className="kb-graph-dot kb-graph-dot-mem" />
            关联记忆
          </span>
          <span className="kb-graph-count">
            {nodes.length} 节点 · {edges.length} 关联
            {truncatedSuffix}
          </span>
          <div className="kb-graph-zoom-group">
            <antd.Tooltip title="缩小 (最小 50%)">
              <antd.Button
                size="small"
                disabled={zoom <= graphLayout.GRAPH_MIN_ZOOM}
                icon={<antdIcons.ZoomOutOutlined />}
                onClick={() => handleStepZoom(-ZOOM_BUTTON_STEP)}
              />
            </antd.Tooltip>
            <span className="kb-graph-zoom-val">{zoomPercentText}</span>
            <antd.Tooltip title="放大 (最大 220%)">
              <antd.Button
                size="small"
                disabled={zoom >= graphLayout.GRAPH_MAX_ZOOM}
                icon={<antdIcons.ZoomInOutlined />}
                onClick={() => handleStepZoom(ZOOM_BUTTON_STEP)}
              />
            </antd.Tooltip>
          </div>
          <antd.Tooltip title="重置视图">
            <antd.Button
              size="small"
              icon={<antdIcons.FullscreenExitOutlined />}
              onClick={handleResetView}
            >
              重置视图
            </antd.Button>
          </antd.Tooltip>
          <antd.Tooltip title="刷新图谱数据">
            <antd.Button
              size="small"
              loading={loading}
              icon={<antdIcons.ReloadOutlined />}
              onClick={() => {
                void loadGraphData(selectedTag);
              }}
            />
          </antd.Tooltip>
        </div>
      </div>

      <div ref={stageRef} className="kb-graph-stage">
        {errorText.length > 0 && (
          <div className="kb-graph-overlay-msg">
            <antd.Alert type="error" showIcon message={errorText} />
          </div>
        )}
        {!loading && errorText.length === 0 && nodes.length === 0 && (
          <div className="kb-graph-empty">
            <div className="kb-graph-empty-icon">🕸️</div>
            <div className="kb-graph-empty-title">当前筛选条件下暂无图谱节点</div>
            <div className="kb-graph-empty-sub">
              在 Markdown 正文中使用 [[文档标题]] 或关联任务与记忆节点，即可自动编织知识关系图谱。
            </div>
          </div>
        )}

        <svg
          ref={svgRef}
          className="kb-graph-svg"
          width="100%"
          height="100%"
          viewBox={activeSvgViewBox}
          preserveAspectRatio="xMidYMid meet"
          onPointerDown={handleSvgPointerDown}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={handleSvgPointerUp}
          onPointerCancel={handleSvgPointerCancel}
        >
          <defs>
            <marker
              id="kb-graph-arrow"
              viewBox="0 0 10 10"
              refX="14"
              refY="5"
              markerWidth="5.5"
              markerHeight="5.5"
              orient="auto"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill={edgeBaseStroke} />
            </marker>
            <marker
              id="kb-graph-arrow-hi"
              viewBox="0 0 10 10"
              refX="14"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--kb-accent)" />
            </marker>
          </defs>

          <g>
            {edges.map((edgeItem, idx) => {
              const srcPos = effectivePositions.get(edgeItem.source);
              const dstPos = effectivePositions.get(edgeItem.target);
              if (srcPos === undefined || dstPos === undefined) return null;

              const isOneHopEdge =
                oneHopHighlight.centerNodeId !== null && oneHopHighlight.activeEdgeIndices.has(idx);
              const isTagWeakEdge = edgeItem.kind === 'tag';

              let strokeColor = edgeBaseStroke;
              let strokeWidth = 1.5;
              let opacity = 0.82;
              let markerEnd = 'url(#kb-graph-arrow)';
              let dashArray: string | undefined = undefined;
              if (isTagWeakEdge) {
                dashArray = '4 4';
                opacity = 0.52;
              }
              if (oneHopHighlight.centerNodeId !== null && !isOneHopEdge) {
                opacity = 0.14;
              }
              if (isOneHopEdge) {
                strokeColor = 'var(--kb-accent)';
                strokeWidth = 2.4;
                opacity = 1;
                markerEnd = 'url(#kb-graph-arrow-hi)';
              }

              const edgeKey = edgeItem.id ?? `${edgeItem.source}->${edgeItem.target}-${String(idx)}`;
              return (
                <line
                  key={edgeKey}
                  x1={srcPos.x}
                  y1={srcPos.y}
                  x2={dstPos.x}
                  y2={dstPos.y}
                  stroke={strokeColor}
                  strokeWidth={strokeWidth}
                  strokeDasharray={dashArray}
                  opacity={opacity}
                  markerEnd={markerEnd}
                />
              );
            })}

            {nodes.map((nodeItem) => {
              const pos = effectivePositions.get(nodeItem.id);
              if (pos === undefined) return null;

              const visual = ENTITY_VISUAL_META[pos.entityKind];
              const isFocusedCenter = oneHopHighlight.centerNodeId === nodeItem.id;
              const isActiveDoc = activeDocId === nodeItem.id;
              const isSearchHit = matchedSearchIds !== null && matchedSearchIds.has(nodeItem.id);
              const nodeOpacity = graphLayout.getGraphNodeOpacity({
                nodeId: nodeItem.id,
                highlight: oneHopHighlight,
                matchedSearchIds,
              });

              let fillColor = visual.fill;
              if (pos.entityKind === 'kb' && nodeItem.pinned === true) {
                fillColor = 'var(--kb-warn)';
              }

              let showGlowRing = false;
              if (isFocusedCenter || isSearchHit || isActiveDoc) {
                showGlowRing = true;
              }

              let labelWeight = 500;
              if (isFocusedCenter || isSearchHit || isActiveDoc) {
                labelWeight = 650;
              }

              const halfBox = pos.radius * 0.92;
              return (
                <g
                  key={nodeItem.id}
                  className="kb-graph-node"
                  transform={`translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})`}
                  opacity={nodeOpacity}
                  onPointerDown={(event) => handleNodePointerDown(event, nodeItem.id)}
                  onMouseEnter={() => setHoveredNodeId(nodeItem.id)}
                  onMouseLeave={() => setHoveredNodeId(null)}
                >
                  {showGlowRing && (
                    <circle
                      r={pos.radius + 6}
                      fill="none"
                      stroke={fillColor}
                      strokeOpacity={0.45}
                      strokeWidth={3.8}
                    />
                  )}
                  {pos.entityKind === 'ctlist' && (
                    <rect
                      x={-halfBox}
                      y={-halfBox}
                      width={halfBox * 2}
                      height={halfBox * 2}
                      rx={5}
                      fill={fillColor}
                      stroke="var(--kb-bg-stage)"
                      strokeWidth={2.4}
                    />
                  )}
                  {pos.entityKind === 'mem' && (
                    <polygon
                      points={`0,${String(-pos.radius - 2)} ${String(pos.radius + 2)},0 0,${String(pos.radius + 2)} ${String(-pos.radius - 2)},0`}
                      fill={fillColor}
                      stroke="var(--kb-bg-stage)"
                      strokeWidth={2.4}
                    />
                  )}
                  {pos.entityKind === 'kb' && (
                    <circle
                      r={pos.radius}
                      fill={fillColor}
                      stroke="var(--kb-bg-stage)"
                      strokeWidth={2.4}
                    />
                  )}
                  <text
                    y={pos.radius + 17}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={labelWeight}
                    fill="var(--kb-text)"
                  >
                    {truncateGraphLabel(nodeItem.title, 18)}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>

        {activeCardNode !== null && (
          <div className={cardClassName}>
            <div className="kb-graph-hover-head">
              <div className="kb-graph-hover-title">
                <span>{cardNodeIcon}</span>
                <span>{activeCardNode.title}</span>
              </div>
              <span className={cardVisual.badgeCls}>{cardVisual.label}</span>
            </div>
            <div className="kb-graph-hover-stats">
              <span className="kb-graph-stat-pill">
                入链 {cardMetrics?.inDegree ?? 0}
              </span>
              <span className="kb-graph-stat-pill">
                出链 {cardMetrics?.outDegree ?? 0}
              </span>
              <span className="kb-graph-stat-pill">
                总连接 {cardMetrics?.degree ?? 0}
              </span>
            </div>
            <div className="kb-graph-hover-meta">{cardActionHint}</div>
            {cardCtlistHref !== null && (
              <div className="kb-graph-hover-actions">
                <a
                  className="kb-graph-open-task-btn"
                  href={cardCtlistHref}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  打开关联任务 ↗
                </a>
              </div>
            )}
            {(activeCardNode.excerpt ?? activeCardNode.summary ?? '').trim().length > 0 && (
              <div className="kb-graph-hover-summary">
                {(activeCardNode.excerpt ?? activeCardNode.summary ?? '').trim()}
              </div>
            )}
            {(activeCardNode.tags ?? []).length > 0 && (
              <div className="kb-graph-hover-tags">
                {(activeCardNode.tags ?? []).slice(0, 6).map((tagItem) => (
                  <span key={tagItem} className="kb-mini-tag">
                    #{api.normalizeTagLabel(tagItem)}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
