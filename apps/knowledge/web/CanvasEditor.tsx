/**
 * JimuBots v0.8 独立知识库纯 React + SVG 交互式画布与教程绘图引擎（CanvasEditor）：
 * - 支持新增节点、鼠标拖拽节点实时更新贝塞尔连线、空白区拖拽平移、滚轮居中缩放、适应画布、自动整理布局；
 * - 支持「连线模式」（点源节点 -> 跟随虚线预览 -> 点目标节点自动创建有向平滑贝塞尔箭头连线，并可写标签/反转/删除）；
 * - 支持「教程演练模式」（按 stepOrder 逐步高亮回放节点与连线，并在侧栏以 Markdown 呈现详尽步骤讲解与关联文档直达）；
 * - 任何修改通过 onChange 实时回传父级触发 3 秒防抖自动保存。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** Markdown 渲染组件别名（兼容 ESM 命名空间导入）。 */
const MarkdownRenderer = reactMarkdown.default;

/** GFM 扩展插件别名（支持表格与任务列表）。 */
const gfmRemarkPlugin = remarkGfm.default;

/** 最小缩放倍率。 */
const MIN_ZOOM = 0.35;

/** 最大缩放倍率。 */
const MAX_ZOOM = 2.2;

/** 默认新建节点卡片宽度。 */
const DEFAULT_NODE_WIDTH = 240;

/** 默认新建节点卡片高度。 */
const DEFAULT_NODE_HEIGHT = 128;

/** 交互画布组件入参契约。 */
export interface CanvasEditorProps {
  readonly docId: string;                                  /** 当前编辑画布所属文档 ID */
  readonly canvas: types.KbCanvasData;                     /** 当前画布节点/连线/视口数据 */
  readonly allDocs: readonly types.KbDocSummary[];         /** 全库文档列表（用于关联文档选择与直达） */
  readonly themeMode: types.KbThemeMode;                   /** 当前深浅主题模式 */
  readonly isCompactViewport: boolean;                     /** 是否为移动端窄屏 */
  readonly onChange: (nextCanvas: types.KbCanvasData) => void;  /** 画布数据变更回调 */
  readonly onOpenLinkedDoc: (targetDocId: string) => void; /** 打开节点关联知识库文档回调 */
}

/** 画布内部二维坐标点。 */
interface CanvasPoint {
  readonly x: number;    /** 横坐标 */
  readonly y: number;    /** 纵坐标 */
}

/** 画布指针拖拽会话状态。 */
interface DragSessionState {
  readonly mode: 'pan' | 'node';     /** 拖拽类型（画布平移 / 节点移动） */
  readonly nodeId?: string;          /** 被拖拽节点 ID（仅 mode === 'node'） */
  readonly startClientX: number;     /** 按下时的屏幕横坐标 */
  readonly startClientY: number;     /** 按下时的屏幕纵坐标 */
  readonly originX: number;          /** 初始视口或节点横坐标 */
  readonly originY: number;          /** 初始视口或节点纵坐标 */
  readonly moved: boolean;           /** 是否已超过点击判定阈值 */
}

/** 贝塞尔连线几何计算结果。 */
interface EdgeGeometry {
  readonly pathD: string;     /** SVG 三次贝塞尔路径字符串 */
  readonly labelX: number;    /** 连线标签居中横坐标 */
  readonly labelY: number;    /** 连线标签居中纵坐标 */
}

//=== 纯几何与布局辅助工具

/**
 * 将数值约束在给定闭区间内。
 * @param val 原始数值。
 * @param minVal 下限。
 * @param maxVal 上限。
 * @returns 截断后的数值。
 */
function clampNumber(val: number, minVal: number, maxVal: number): number {
  if (val < minVal) return minVal;
  if (val > maxVal) return maxVal;
  return val;
}

/**
 * 生成短随机节点或连线唯一 ID。
 * @param prefix ID 前缀（如 `node` / `edge`）。
 * @returns 唯一标识符字符串。
 */
function createElementId(prefix: string): string {
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${timePart}-${randPart}`;
}

/**
 * 将屏幕指针坐标转换为画布世界坐标。
 * @param clientX 指针客户端横坐标。
 * @param clientY 指针客户端纵坐标。
 * @param rect SVG 容器包围盒。
 * @param viewport 当前画布视口状态。
 * @returns 对应的画布世界坐标。
 */
function clientToWorldPoint(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  viewport: types.KbCanvasViewport,
): CanvasPoint {
  return {
    x: (clientX - rect.left - viewport.x) / viewport.zoom,    /** 转换后的世界横坐标 */
    y: (clientY - rect.top - viewport.y) / viewport.zoom,     /** 转换后的世界纵坐标 */
  };
}

/**
 * 计算两个节点间的智能锚点与平滑三次贝塞尔连线路径。
 * @param sourceNode 源节点。
 * @param targetNode 目标节点。
 * @returns 连线路径字符串与中点标签坐标。
 */
function computeBezierEdgeGeometry(
  sourceNode: types.KbCanvasNode,
  targetNode: types.KbCanvasNode,
): EdgeGeometry {
  const srcCenterX = sourceNode.x + sourceNode.width / 2;
  const srcCenterY = sourceNode.y + sourceNode.height / 2;
  const dstCenterX = targetNode.x + targetNode.width / 2;
  const dstCenterY = targetNode.y + targetNode.height / 2;
  const deltaX = dstCenterX - srcCenterX;
  const deltaY = dstCenterY - srcCenterY;

  let startX = sourceNode.x + sourceNode.width;
  let startY = srcCenterY;
  let endX = targetNode.x;
  let endY = dstCenterY;
  let c1x = startX + 70;
  let c1y = startY;
  let c2x = endX - 70;
  let c2y = endY;

  if (Math.abs(deltaX) >= Math.abs(deltaY)) {
    const curveOffset = clampNumber(Math.abs(deltaX) * 0.42, 48, 180);
    if (deltaX >= 0) {
      startX = sourceNode.x + sourceNode.width;
      startY = srcCenterY;
      endX = targetNode.x;
      endY = dstCenterY;
      c1x = startX + curveOffset;
      c1y = startY;
      c2x = endX - curveOffset;
      c2y = endY;
    }
    if (deltaX < 0) {
      startX = sourceNode.x;
      startY = srcCenterY;
      endX = targetNode.x + targetNode.width;
      endY = dstCenterY;
      c1x = startX - curveOffset;
      c1y = startY;
      c2x = endX + curveOffset;
      c2y = endY;
    }
  }

  if (Math.abs(deltaX) < Math.abs(deltaY)) {
    const curveOffset = clampNumber(Math.abs(deltaY) * 0.42, 44, 160);
    if (deltaY >= 0) {
      startX = srcCenterX;
      startY = sourceNode.y + sourceNode.height;
      endX = dstCenterX;
      endY = targetNode.y;
      c1x = startX;
      c1y = startY + curveOffset;
      c2x = endX;
      c2y = endY - curveOffset;
    }
    if (deltaY < 0) {
      startX = srcCenterX;
      startY = sourceNode.y;
      endX = dstCenterX;
      endY = targetNode.y + targetNode.height;
      c1x = startX;
      c1y = startY - curveOffset;
      c2x = endX;
      c2y = endY + curveOffset;
    }
  }

  //M 三次贝塞尔曲线在 t=0.5 处的精确中点坐标，供连线标签居中渲染。
  const labelX = 0.125 * startX + 0.375 * c1x + 0.375 * c2x + 0.125 * endX;
  const labelY = 0.125 * startY + 0.375 * c1y + 0.375 * c2y + 0.125 * endY;
  const pathD = `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
  return {
    pathD,     /** SVG 路径指令 */
    labelX,    /** 标签中点横坐标 */
    labelY,    /** 标签中点纵坐标 */
  };
}

/**
 * 计算连线预览模式下的动态虚线路径（从源节点中心向光标位置延伸）。
 * @param sourceNode 源节点。
 * @param pointerWorld 当前光标画布世界坐标。
 * @returns SVG 贝塞尔路径字符串。
 */
function computeDraftEdgePath(sourceNode: types.KbCanvasNode, pointerWorld: CanvasPoint): string {
  const startX = sourceNode.x + sourceNode.width / 2;
  const startY = sourceNode.y + sourceNode.height / 2;
  const deltaX = pointerWorld.x - startX;
  const offset = clampNumber(Math.abs(deltaX) * 0.4, 40, 150);
  let sign = 1;
  if (deltaX < 0) {
    sign = -1;
  }
  return `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${(startX + sign * offset).toFixed(1)} ${startY.toFixed(1)}, ${(pointerWorld.x - sign * offset).toFixed(1)} ${pointerWorld.y.toFixed(1)}, ${pointerWorld.x.toFixed(1)} ${pointerWorld.y.toFixed(1)}`;
}

/**
 * 对全部节点按教程步骤序号（stepOrder）与坐标稳定排序，用于教程演练模式回放。
 * @param nodes 画布节点列表。
 * @returns 排好序的演练节点序列。
 */
function buildWalkthroughOrder(nodes: readonly types.KbCanvasNode[]): types.KbCanvasNode[] {
  return [...nodes].sort((nodeA, nodeB) => {
    const orderA = nodeA.stepOrder ?? Number.MAX_SAFE_INTEGER;
    const orderB = nodeB.stepOrder ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    if (nodeA.y !== nodeB.y) return nodeA.y - nodeB.y;
    return nodeA.x - nodeB.x;
  });
}

/**
 * 将多行节点摘要文本按近似视觉宽度拆分为最多 3 行用于 SVG 节点卡片预览。
 * @param rawSummary 原始摘要文本。
 * @param maxCharsPerLine 每行近似字符数上限。
 * @returns 拆分后的文本行数组（最多 3 行）。
 */
function wrapSvgPreviewLines(rawSummary: string, maxCharsPerLine: number): string[] {
  const cleanText = rawSummary.replace(/\s+/gu, ' ').trim();
  if (cleanText.length === 0) return ['点击节点编辑详细讲解...'];

  const lines: string[] = [];
  let currentLine = '';
  let currentWeight = 0;

  for (const ch of cleanText) {
    let charWeight = 0.6;
    if (ch.charCodeAt(0) > 127) {
      charWeight = 1;
    }
    if (currentWeight + charWeight > maxCharsPerLine) {
      lines.push(currentLine);
      currentLine = ch;
      currentWeight = charWeight;
      if (lines.length >= 3) break;
      continue;
    }
    currentLine += ch;
    currentWeight += charWeight;
  }

  if (lines.length < 3 && currentLine.length > 0) {
    lines.push(currentLine);
  }
  if (lines.length === 3 && cleanText.length > lines.join('').length) {
    const lastIdx = 2;
    const lastLine = lines[lastIdx] ?? '';
    lines[lastIdx] = `${lastLine.slice(0, Math.max(1, lastLine.length - 1))}…`;
  }
  return lines;
}

/**
 * 截断单行 SVG 标题防止溢出卡片宽度。
 * @param rawTitle 原始标题。
 * @param maxWeight 最大视觉权重字符数。
 * @returns 截断后的展示标题。
 */
function truncateSvgTitle(rawTitle: string, maxWeight: number): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length === 0) return '未命名节点';
  let acc = '';
  let weight = 0;
  for (const ch of trimmed) {
    let charWeight = 0.6;
    if (ch.charCodeAt(0) > 127) {
      charWeight = 1;
    }
    if (weight + charWeight > maxWeight) return `${acc}…`;
    acc += ch;
    weight += charWeight;
  }
  return acc;
}

/**
 * 计算让全部节点居中适配指定画布容器尺寸的目标视口。
 * @param nodes 画布全部节点。
 * @param stageWidth 容器像素宽度。
 * @param stageHeight 容器像素高度。
 * @returns 计算出的最优视口状态。
 */
function computeFitViewport(
  nodes: readonly types.KbCanvasNode[],
  stageWidth: number,
  stageHeight: number,
): types.KbCanvasViewport {
  if (nodes.length === 0) return { x: 40, y: 40, zoom: 1 };

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const nodeItem of nodes) {
    if (nodeItem.x < minX) minX = nodeItem.x;
    if (nodeItem.y < minY) minY = nodeItem.y;
    if (nodeItem.x + nodeItem.width > maxX) maxX = nodeItem.x + nodeItem.width;
    if (nodeItem.y + nodeItem.height > maxY) maxY = nodeItem.y + nodeItem.height;
  }

  const padding = 64;
  const contentWidth = Math.max(120, maxX - minX);
  const contentHeight = Math.max(120, maxY - minY);
  const availWidth = Math.max(200, stageWidth - padding * 2);
  const availHeight = Math.max(200, stageHeight - padding * 2);
  const zoom = clampNumber(Math.min(availWidth / contentWidth, availHeight / contentHeight, 1.15), MIN_ZOOM, 1.35);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  return {
    x: stageWidth / 2 - centerX * zoom,    /** 居中水平偏移 */
    y: stageHeight / 2 - centerY * zoom,   /** 居中垂直偏移 */
    zoom,                                  /** 适配缩放比例 */
  };
}

/**
 * 根据拓扑入度与步骤顺序自动分层整理全部画布节点位置，避免节点重叠。
 * @param nodes 现有节点列表。
 * @param edges 现有连线列表。
 * @returns 重新排布坐标后的节点列表。
 */
function computeAutoLayoutNodes(
  nodes: readonly types.KbCanvasNode[],
  edges: readonly types.KbCanvasEdge[],
): types.KbCanvasNode[] {
  if (nodes.length === 0) return [];

  const inDegreeMap = new Map<string, number>();
  const outgoingMap = new Map<string, string[]>();
  for (const nodeItem of nodes) {
    inDegreeMap.set(nodeItem.id, 0);
    outgoingMap.set(nodeItem.id, []);
  }
  for (const edgeItem of edges) {
    if (!inDegreeMap.has(edgeItem.source) || !inDegreeMap.has(edgeItem.target)) continue;
    inDegreeMap.set(edgeItem.target, (inDegreeMap.get(edgeItem.target) ?? 0) + 1);
    const outList = outgoingMap.get(edgeItem.source);
    if (outList !== undefined) {
      outList.push(edgeItem.target);
    }
  }

  const orderedSeeds = buildWalkthroughOrder(nodes);
  const layerMap = new Map<string, number>();
  const queue: string[] = [];

  for (const seed of orderedSeeds) {
    if ((inDegreeMap.get(seed.id) ?? 0) === 0) {
      layerMap.set(seed.id, 0);
      queue.push(seed.id);
    }
  }
  if (queue.length === 0 && orderedSeeds[0] !== undefined) {
    layerMap.set(orderedSeeds[0].id, 0);
    queue.push(orderedSeeds[0].id);
  }

  let cursor = 0;
  while (cursor < queue.length) {
    const currentId = queue[cursor];
    cursor += 1;
    if (currentId === undefined) continue;
    const curLayer = layerMap.get(currentId) ?? 0;
    const neighbors = outgoingMap.get(currentId) ?? [];
    for (const nextId of neighbors) {
      const nextLayer = curLayer + 1;
      const prevLayer = layerMap.get(nextId);
      if (prevLayer === undefined) {
        layerMap.set(nextId, nextLayer);
        queue.push(nextId);
      }
      if (prevLayer !== undefined && nextLayer > prevLayer && nextLayer < nodes.length) {
        layerMap.set(nextId, nextLayer);
      }
    }
  }

  //M 处理孤立环或未访问到的剩余节点，顺序放入尾部层级。
  let maxLayer = 0;
  for (const lv of layerMap.values()) {
    if (lv > maxLayer) maxLayer = lv;
  }
  for (const nodeItem of orderedSeeds) {
    if (!layerMap.has(nodeItem.id)) {
      maxLayer += 1;
      layerMap.set(nodeItem.id, maxLayer);
    }
  }

  const columns = new Map<number, types.KbCanvasNode[]>();
  for (const nodeItem of orderedSeeds) {
    const colIndex = layerMap.get(nodeItem.id) ?? 0;
    const bucket = columns.get(colIndex) ?? [];
    bucket.push(nodeItem);
    columns.set(colIndex, bucket);
  }

  const horizontalGap = 320;
  const verticalGap = 176;
  const startX = 72;
  const startY = 84;
  const positionedMap = new Map<string, { readonly x: number; readonly y: number }>();

  for (const [colIdx, colNodes] of columns.entries()) {
    let rowIdx = 0;
    for (const colNode of colNodes) {
      positionedMap.set(colNode.id, {
        x: startX + colIdx * horizontalGap,    /** 整理后的节点横坐标 */
        y: startY + rowIdx * verticalGap,      /** 整理后的节点纵坐标 */
      });
      rowIdx += 1;
    }
  }

  return nodes.map((nodeItem) => {
    const pos = positionedMap.get(nodeItem.id);
    if (pos === undefined) return nodeItem;
    return {
      ...nodeItem,
      x: pos.x,
      y: pos.y,
    };
  });
}

/**
 * 渲染纯 React + SVG 交互式画布与教程演练引擎。
 * @param props 画布数据与事件回调入参。
 * @returns 画布编辑器组件元素。
 */
export function CanvasEditor(props: CanvasEditorProps): react.ReactElement {
  const { docId, canvas, allDocs, themeMode, isCompactViewport, onChange, onOpenLinkedDoc } = props;
  const stageRef = react.useRef<HTMLDivElement | null>(null);
  const svgRef = react.useRef<SVGSVGElement | null>(null);

  const [stageSize, setStageSize] = react.useState<{ readonly width: number; readonly height: number }>({
    width: 820,
    height: 520,
  });
  const [viewport, setViewport] = react.useState<types.KbCanvasViewport>(
    canvas.viewport ?? { x: 24, y: 24, zoom: 1 },
  );
  const [selectedNodeId, setSelectedNodeId] = react.useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = react.useState<string | null>(null);
  const [connectMode, setConnectMode] = react.useState<boolean>(false);
  const [connectSourceId, setConnectSourceId] = react.useState<string | null>(null);
  const [draftPointerWorld, setDraftPointerWorld] = react.useState<CanvasPoint | null>(null);
  const [walkthroughActive, setWalkthroughActive] = react.useState<boolean>(false);
  const [walkthroughIndex, setWalkthroughIndex] = react.useState<number>(0);
  const [dragSession, setDragSession] = react.useState<DragSessionState | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = react.useState<boolean>(false);

  //M 切换文档时重置局部选中态、演练态并恢复该文档保存的视口。
  react.useEffect(() => {
    setViewport(canvas.viewport ?? { x: 24, y: 24, zoom: 1 });
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setConnectMode(false);
    setConnectSourceId(null);
    setDraftPointerWorld(null);
    setWalkthroughActive(false);
    setWalkthroughIndex(0);
    setMobileInspectorOpen(false);
  }, [docId]);

  //M 追踪画布容器真实尺寸，供适应画布与演练居中动画计算。
  react.useEffect(() => {
    const stageEl = stageRef.current;
    if (stageEl === null) return;
    const syncSize = (): void => {
      const nextWidth = Math.max(260, stageEl.clientWidth);
      const nextHeight = Math.max(260, stageEl.clientHeight);
      setStageSize({ width: nextWidth, height: nextHeight });
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(stageEl);
    return () => {
      observer.disconnect();
    };
  }, []);

  const nodeMap = react.useMemo(() => {
    const map = new Map<string, types.KbCanvasNode>();
    for (const nodeItem of canvas.nodes) {
      map.set(nodeItem.id, nodeItem);
    }
    return map;
  }, [canvas.nodes]);

  const docTitleMap = react.useMemo(() => {
    const map = new Map<string, string>();
    for (const docItem of allDocs) {
      map.set(docItem.id, docItem.title);
    }
    return map;
  }, [allDocs]);

  const walkthroughSteps = react.useMemo(() => buildWalkthroughOrder(canvas.nodes), [canvas.nodes]);

  const currentWalkthroughNode = react.useMemo((): types.KbCanvasNode | null => {
    if (!walkthroughActive || walkthroughSteps.length === 0) return null;
    const safeIdx = clampNumber(walkthroughIndex, 0, walkthroughSteps.length - 1);
    return walkthroughSteps[safeIdx] ?? null;
  }, [walkthroughActive, walkthroughSteps, walkthroughIndex]);

  const selectedNode = react.useMemo((): types.KbCanvasNode | null => {
    if (selectedNodeId === null) return null;
    return nodeMap.get(selectedNodeId) ?? null;
  }, [selectedNodeId, nodeMap]);

  const selectedEdge = react.useMemo((): types.KbCanvasEdge | null => {
    if (selectedEdgeId === null) return null;
    return canvas.edges.find((edgeItem) => edgeItem.id === selectedEdgeId) ?? null;
  }, [selectedEdgeId, canvas.edges]);

  /**
   * 聚焦并将指定节点居中平移到当前画布视野中央。
   * @param targetNode 待聚焦的目标节点。
   */
  const focusNodeInViewport = react.useCallback(
    (targetNode: types.KbCanvasNode): void => {
      const targetZoom = clampNumber(viewport.zoom, 0.85, 1.15);
      const centerX = targetNode.x + targetNode.width / 2;
      const centerY = targetNode.y + targetNode.height / 2;
      setViewport({
        x: stageSize.width / 2 - centerX * targetZoom,
        y: stageSize.height / 2 - centerY * targetZoom,
        zoom: targetZoom,
      });
    },
    [stageSize.height, stageSize.width, viewport.zoom],
  );

  //M 演练模式下切换步骤时自动聚焦当前高亮节点。
  react.useEffect(() => {
    if (currentWalkthroughNode === null) return;
    focusNodeInViewport(currentWalkthroughNode);
  }, [currentWalkthroughNode?.id]);

  /**
   * 提交新的画布节点/连线快照并连带保存当前视口参数。
   * @param nextNodes 更新后的节点列表。
   * @param nextEdges 更新后的连线列表。
   * @param nextViewport 可选覆盖视口状态。
   */
  const commitCanvasChange = react.useCallback(
    (
      nextNodes: readonly types.KbCanvasNode[],
      nextEdges: readonly types.KbCanvasEdge[],
      nextViewport?: types.KbCanvasViewport,
    ): void => {
      onChange({
        nodes: nextNodes,
        edges: nextEdges,
        viewport: nextViewport ?? viewport,
      });
    },
    [onChange, viewport],
  );

  /**
   * 更新单个节点的局部字段。
   * @param nodeId 目标节点 ID。
   * @param patch 需要修改的节点属性子集。
   */
  const handleUpdateNode = react.useCallback(
    (nodeId: string, patch: Partial<types.KbCanvasNode>): void => {
      const nextNodes = canvas.nodes.map((nodeItem) => {
        if (nodeItem.id !== nodeId) return nodeItem;
        return { ...nodeItem, ...patch };
      });
      commitCanvasChange(nextNodes, canvas.edges);
    },
    [canvas.edges, canvas.nodes, commitCanvasChange],
  );

  /**
   * 更新单条连线的局部字段。
   * @param edgeId 目标连线 ID。
   * @param patch 需要修改的连线属性子集。
   */
  const handleUpdateEdge = react.useCallback(
    (edgeId: string, patch: Partial<types.KbCanvasEdge>): void => {
      const nextEdges = canvas.edges.map((edgeItem) => {
        if (edgeItem.id !== edgeId) return edgeItem;
        return { ...edgeItem, ...patch };
      });
      commitCanvasChange(canvas.nodes, nextEdges);
    },
    [canvas.edges, canvas.nodes, commitCanvasChange],
  );

  /**
   * 删除指定节点及其所有关联入出连线。
   * @param nodeId 待删除节点 ID。
   */
  const handleDeleteNode = react.useCallback(
    (nodeId: string): void => {
      const nextNodes = canvas.nodes.filter((nodeItem) => nodeItem.id !== nodeId);
      const nextEdges = canvas.edges.filter(
        (edgeItem) => edgeItem.source !== nodeId && edgeItem.target !== nodeId,
      );
      if (selectedNodeId === nodeId) {
        setSelectedNodeId(null);
      }
      if (connectSourceId === nodeId) {
        setConnectSourceId(null);
      }
      commitCanvasChange(nextNodes, nextEdges);
    },
    [canvas.edges, canvas.nodes, commitCanvasChange, connectSourceId, selectedNodeId],
  );

  /**
   * 删除指定连线。
   * @param edgeId 待删除连线 ID。
   */
  const handleDeleteEdge = react.useCallback(
    (edgeId: string): void => {
      const nextEdges = canvas.edges.filter((edgeItem) => edgeItem.id !== edgeId);
      if (selectedEdgeId === edgeId) {
        setSelectedEdgeId(null);
      }
      commitCanvasChange(canvas.nodes, nextEdges);
    },
    [canvas.edges, canvas.nodes, commitCanvasChange, selectedEdgeId],
  );

  //M 支持键盘 Delete/Backspace 删除选中元素，Escape 退出连线/演练模式。
  react.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const targetEl = event.target as HTMLElement | null;
      const tagName = targetEl?.tagName.toLowerCase() ?? '';
      const isEditingField =
        tagName === 'input' ||
        tagName === 'textarea' ||
        tagName === 'select' ||
        targetEl?.isContentEditable === true;
      if (isEditingField) return;

      if (event.key === 'Escape') {
        setConnectMode(false);
        setConnectSourceId(null);
        setDraftPointerWorld(null);
        setWalkthroughActive(false);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (walkthroughActive) return;
        if (selectedNodeId !== null) {
          event.preventDefault();
          handleDeleteNode(selectedNodeId);
          return;
        }
        if (selectedEdgeId !== null) {
          event.preventDefault();
          handleDeleteEdge(selectedEdgeId);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleDeleteEdge, handleDeleteNode, selectedEdgeId, selectedNodeId, walkthroughActive]);

  /**
   * 在当前视野中心附近新增一个节点卡片并自动选中。
   */
  const handleAddNode = (): void => {
    let maxStep = 0;
    for (const nodeItem of canvas.nodes) {
      if (nodeItem.stepOrder !== undefined && nodeItem.stepOrder > maxStep) {
        maxStep = nodeItem.stepOrder;
      }
    }
    const nextStep = maxStep + 1;
    const offsetSeed = (canvas.nodes.length % 5) * 26;
    const centerWorldX = (stageSize.width / 2 - viewport.x) / viewport.zoom - DEFAULT_NODE_WIDTH / 2 + offsetSeed;
    const centerWorldY = (stageSize.height / 2 - viewport.y) / viewport.zoom - DEFAULT_NODE_HEIGHT / 2 + offsetSeed;
    const paletteItem = api.KB_CANVAS_NODE_COLORS[canvas.nodes.length % api.KB_CANVAS_NODE_COLORS.length];
    const nodeColor = paletteItem?.hex ?? '#4c7ef3';
    const newNode: types.KbCanvasNode = {
      id: createElementId('node'),
      x: Math.round(centerWorldX),
      y: Math.round(centerWorldY),
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT,
      title: `步骤 ${String(nextStep)}`,
      summary: '在此输入该节点的详细说明、注意事项或设计思路。',
      color: nodeColor,
      stepOrder: nextStep,
    };
    const nextNodes = [...canvas.nodes, newNode];
    commitCanvasChange(nextNodes, canvas.edges);
    setSelectedNodeId(newNode.id);
    setSelectedEdgeId(null);
    setWalkthroughActive(false);
    if (isCompactViewport) {
      setMobileInspectorOpen(true);
    }
  };

  /**
   * 复制当前选中的节点卡片到轻微偏移位置。
   * @param sourceNode 待复制的源节点。
   */
  const handleDuplicateNode = (sourceNode: types.KbCanvasNode): void => {
    let maxStep = 0;
    for (const nodeItem of canvas.nodes) {
      if (nodeItem.stepOrder !== undefined && nodeItem.stepOrder > maxStep) {
        maxStep = nodeItem.stepOrder;
      }
    }
    const clonedNode: types.KbCanvasNode = {
      ...sourceNode,
      id: createElementId('node'),
      x: sourceNode.x + 36,
      y: sourceNode.y + 36,
      title: `${sourceNode.title}（副本）`,
      stepOrder: maxStep + 1,
    };
    commitCanvasChange([...canvas.nodes, clonedNode], canvas.edges);
    setSelectedNodeId(clonedNode.id);
    setSelectedEdgeId(null);
  };

  /**
   * 切换连线绘制模式。
   */
  const handleToggleConnectMode = (): void => {
    if (connectMode) {
      setConnectMode(false);
      setConnectSourceId(null);
      setDraftPointerWorld(null);
      return;
    }
    setWalkthroughActive(false);
    setConnectMode(true);
    setConnectSourceId(null);
    setSelectedEdgeId(null);
  };

  /**
   * 开启或关闭教程演练模式。
   */
  const handleToggleWalkthrough = (): void => {
    if (walkthroughActive) {
      setWalkthroughActive(false);
      return;
    }
    if (canvas.nodes.length === 0) {
      void antd.message.info('当前画布暂无节点，请先新增节点后再启动演练');
      return;
    }
    setConnectMode(false);
    setConnectSourceId(null);
    setDraftPointerWorld(null);
    setSelectedEdgeId(null);
    setWalkthroughIndex(0);
    setWalkthroughActive(true);
    if (isCompactViewport) {
      setMobileInspectorOpen(true);
    }
  };

  /**
   * 以画布中心为锚点调整缩放倍率。
   * @param zoomFactor 相对当前缩放的乘数（如 1.15 或 0.85）。
   */
  const handleStepZoom = (zoomFactor: number): void => {
    const nextZoom = clampNumber(Number((viewport.zoom * zoomFactor).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
    const centerScreenX = stageSize.width / 2;
    const centerScreenY = stageSize.height / 2;
    const worldX = (centerScreenX - viewport.x) / viewport.zoom;
    const worldY = (centerScreenY - viewport.y) / viewport.zoom;
    setViewport({
      x: centerScreenX - worldX * nextZoom,
      y: centerScreenY - worldY * nextZoom,
      zoom: nextZoom,
    });
  };

  /**
   * 将所有节点一键居中适配当前画布可视区域。
   */
  const handleFitCanvas = (): void => {
    const nextViewport = computeFitViewport(canvas.nodes, stageSize.width, stageSize.height);
    setViewport(nextViewport);
  };

  /**
   * 按拓扑分层自动整理全部节点布局并适配画布视野。
   */
  const handleAutoLayout = (): void => {
    if (canvas.nodes.length === 0) return;
    const laidOutNodes = computeAutoLayoutNodes(canvas.nodes, canvas.edges);
    const nextViewport = computeFitViewport(laidOutNodes, stageSize.width, stageSize.height);
    setViewport(nextViewport);
    commitCanvasChange(laidOutNodes, canvas.edges, nextViewport);
    void antd.message.success('已按拓扑与步骤顺序自动整理画布布局');
  };

  /**
   * 处理画布空白区指针按下，开启视口平移拖拽。
   * @param event SVG 指针按下事件。
   */
  const handleSvgPointerDown = (event: react.PointerEvent<SVGSVGElement>): void => {
    if (event.button !== 0) return;
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    if (connectMode && connectSourceId !== null) {
      setConnectSourceId(null);
      setDraftPointerWorld(null);
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragSession({
      mode: 'pan',
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: viewport.x,
      originY: viewport.y,
      moved: false,
    });
  };

  /**
   * 处理节点卡片指针按下：连线模式下完成起止连接，普通模式下启动节点拖拽。
   * @param event 节点元素指针按下事件。
   * @param nodeItem 被点击的画布节点。
   */
  const handleNodePointerDown = (
    event: react.PointerEvent<SVGGElement>,
    nodeItem: types.KbCanvasNode,
  ): void => {
    event.stopPropagation();
    if (event.button !== 0) return;

    if (walkthroughActive) {
      const foundIdx = walkthroughSteps.findIndex((stepItem) => stepItem.id === nodeItem.id);
      if (foundIdx >= 0) {
        setWalkthroughIndex(foundIdx);
      }
      return;
    }

    if (connectMode) {
      if (connectSourceId === null) {
        setConnectSourceId(nodeItem.id);
        setSelectedNodeId(nodeItem.id);
        setSelectedEdgeId(null);
        return;
      }
      if (connectSourceId === nodeItem.id) {
        setConnectSourceId(null);
        setDraftPointerWorld(null);
        return;
      }
      const duplicateEdge = canvas.edges.find(
        (edgeItem) => edgeItem.source === connectSourceId && edgeItem.target === nodeItem.id,
      );
      if (duplicateEdge !== undefined) {
        setSelectedEdgeId(duplicateEdge.id);
        setSelectedNodeId(null);
        setConnectSourceId(null);
        setDraftPointerWorld(null);
        void antd.message.info('这两个节点之间已存在同向连线');
        return;
      }
      const createdEdge: types.KbCanvasEdge = {
        id: createElementId('edge'),
        source: connectSourceId,
        target: nodeItem.id,
        label: '',
      };
      commitCanvasChange(canvas.nodes, [...canvas.edges, createdEdge]);
      setSelectedEdgeId(createdEdge.id);
      setSelectedNodeId(null);
      setConnectSourceId(null);
      setDraftPointerWorld(null);
      if (isCompactViewport) {
        setMobileInspectorOpen(true);
      }
      return;
    }

    setSelectedNodeId(nodeItem.id);
    setSelectedEdgeId(null);
    if (isCompactViewport) {
      setMobileInspectorOpen(true);
    }
    svgRef.current?.setPointerCapture(event.pointerId);
    setDragSession({
      mode: 'node',
      nodeId: nodeItem.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: nodeItem.x,
      originY: nodeItem.y,
      moved: false,
    });
  };

  /**
   * 处理画布全局指针移动：驱动视口平移、节点拖动或连线虚线预览。
   * @param event SVG 指针移动事件。
   */
  const handleSvgPointerMove = (event: react.PointerEvent<SVGSVGElement>): void => {
    const svgEl = svgRef.current;
    if (svgEl !== null && connectMode && connectSourceId !== null) {
      const rect = svgEl.getBoundingClientRect();
      setDraftPointerWorld(clientToWorldPoint(event.clientX, event.clientY, rect, viewport));
    }

    if (dragSession === null) return;
    const dx = event.clientX - dragSession.startClientX;
    const dy = event.clientY - dragSession.startClientY;
    const hasMoved = dragSession.moved || Math.hypot(dx, dy) > 3;
    if (!hasMoved) return;

    if (dragSession.mode === 'pan') {
      setViewport({
        ...viewport,
        x: dragSession.originX + dx,
        y: dragSession.originY + dy,
      });
      if (!dragSession.moved) {
        setDragSession({ ...dragSession, moved: true });
      }
      return;
    }

    if (dragSession.mode === 'node' && dragSession.nodeId !== undefined) {
      const nextX = Math.round(dragSession.originX + dx / viewport.zoom);
      const nextY = Math.round(dragSession.originY + dy / viewport.zoom);
      const nextNodes = canvas.nodes.map((nodeItem) => {
        if (nodeItem.id !== dragSession.nodeId) return nodeItem;
        return { ...nodeItem, x: nextX, y: nextY };
      });
      commitCanvasChange(nextNodes, canvas.edges);
      if (!dragSession.moved) {
        setDragSession({ ...dragSession, moved: true });
      }
    }
  };

  /**
   * 结束指针拖拽并释放指针捕获。
   * @param event SVG 指针抬起事件。
   */
  const handleSvgPointerUp = (event: react.PointerEvent<SVGSVGElement>): void => {
    if (dragSession === null) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragSession(null);
  };

  /**
   * 处理画布滚轮缩放（以鼠标指针所在位置为中心缩放）。
   * @param event SVG 滚轮事件。
   */
  const handleSvgWheel = (event: react.WheelEvent<SVGSVGElement>): void => {
    event.preventDefault();
    const svgEl = svgRef.current;
    if (svgEl === null) return;
    const rect = svgEl.getBoundingClientRect();
    const pointerX = event.clientX - rect.left;
    const pointerY = event.clientY - rect.top;
    const worldX = (pointerX - viewport.x) / viewport.zoom;
    const worldY = (pointerY - viewport.y) / viewport.zoom;

    let zoomDelta = 1.09;
    if (event.deltaY > 0) {
      zoomDelta = 0.91;
    }
    const nextZoom = clampNumber(Number((viewport.zoom * zoomDelta).toFixed(3)), MIN_ZOOM, MAX_ZOOM);
    setViewport({
      x: pointerX - worldX * nextZoom,
      y: pointerY - worldY * nextZoom,
      zoom: nextZoom,
    });
  };

  /**
   * 选中某条连线并在右侧属性卡展示连线编辑项。
   * @param event 点击事件。
   * @param edgeId 目标连线 ID。
   */
  const handleSelectEdge = (event: react.MouseEvent, edgeId: string): void => {
    event.stopPropagation();
    if (walkthroughActive) return;
    setSelectedEdgeId(edgeId);
    setSelectedNodeId(null);
    if (isCompactViewport) {
      setMobileInspectorOpen(true);
    }
  };

  let connectSourceNode: types.KbCanvasNode | null = null;
  if (connectSourceId !== null) {
    connectSourceNode = nodeMap.get(connectSourceId) ?? null;
  }
  const gridGap = 24 * viewport.zoom;
  const gridOffsetX = ((viewport.x % gridGap) + gridGap) % gridGap;
  const gridOffsetY = ((viewport.y % gridGap) + gridGap) % gridGap;

  let gridDotColor = 'rgba(148, 163, 184, 0.22)';
  let cardSurfaceBg = '#161b26';
  let cardBorderColor = '#2b354a';
  let cardTitleColor = '#f1f5fb';
  let cardSummaryColor = '#9aa8c4';
  let edgeDefaultStroke = '#5b6b8a';
  let edgeLabelBg = '#121722';
  let edgeLabelText = '#cbd5e1';

  if (themeMode === 'light') {
    gridDotColor = 'rgba(100, 116, 139, 0.25)';
    cardSurfaceBg = '#ffffff';
    cardBorderColor = '#cfd8e8';
    cardTitleColor = '#151a26';
    cardSummaryColor = '#55617a';
    edgeDefaultStroke = '#7c8ba6';
    edgeLabelBg = '#ffffff';
    edgeLabelText = '#334155';
  }

  let cursorClass = 'kb-canvas-svg';
  if (connectMode) {
    cursorClass = 'kb-canvas-svg kb-canvas-svg-connect';
  }
  if (dragSession?.mode === 'pan') {
    cursorClass = 'kb-canvas-svg kb-canvas-svg-panning';
  }

  const showInspectorPanel = !isCompactViewport || mobileInspectorOpen;

  /**
   * 渲染画布右侧属性卡或教程演练讲解侧栏。
   * @returns 侧栏内容元素。
   */
  const renderInspectorBody = (): react.ReactElement => {
    if (walkthroughActive && currentWalkthroughNode !== null) {
      const safeIndex = clampNumber(walkthroughIndex, 0, Math.max(0, walkthroughSteps.length - 1));
      let linkedDocTitle: string | undefined = undefined;
      if (currentWalkthroughNode.linkedDocId !== undefined) {
        linkedDocTitle = docTitleMap.get(currentWalkthroughNode.linkedDocId);
      }
      const progressPct = Math.round(((safeIndex + 1) / Math.max(1, walkthroughSteps.length)) * 100);

      return (
        <div className="kb-canvas-inspector-body">
          <div className="kb-walkthrough-header">
            <span className="kb-walkthrough-badge">
              步骤 {safeIndex + 1} / {walkthroughSteps.length}
            </span>
            <antd.Button
              size="small"
              type="text"
              onClick={() => setWalkthroughActive(false)}
            >
              退出演练
            </antd.Button>
          </div>
          <div className="kb-walkthrough-progress">
            <div className="kb-walkthrough-progress-bar" style={{ width: `${String(progressPct)}%` }} />
          </div>
          <h3 className="kb-walkthrough-title">{currentWalkthroughNode.title}</h3>
          {currentWalkthroughNode.group !== undefined && currentWalkthroughNode.group.trim().length > 0 && (
            <div className="kb-walkthrough-group">分组：{currentWalkthroughNode.group}</div>
          )}
          <div className="kb-walkthrough-markdown kb-markdown-body">
            <MarkdownRenderer remarkPlugins={[gfmRemarkPlugin]}>
              {currentWalkthroughNode.summary || '该步骤暂未填写详细讲解。'}
            </MarkdownRenderer>
          </div>
          {currentWalkthroughNode.linkedDocId !== undefined && linkedDocTitle !== undefined && (
            <antd.Button
              type="primary"
              ghost
              block
              icon={<antdIcons.LinkOutlined />}
              onClick={() => {
                if (currentWalkthroughNode.linkedDocId !== undefined) {
                  onOpenLinkedDoc(currentWalkthroughNode.linkedDocId);
                }
              }}
            >
              打开关联文档：{linkedDocTitle}
            </antd.Button>
          )}
          <div className="kb-walkthrough-nav">
            <antd.Button
              disabled={safeIndex <= 0}
              onClick={() => setWalkthroughIndex(Math.max(0, safeIndex - 1))}
            >
              上一步
            </antd.Button>
            <antd.Button
              type="primary"
              disabled={safeIndex >= walkthroughSteps.length - 1}
              onClick={() => setWalkthroughIndex(Math.min(walkthroughSteps.length - 1, safeIndex + 1))}
            >
              下一步
            </antd.Button>
          </div>
          <div className="kb-walkthrough-steplist">
            <div className="kb-inspector-section-label">演练目录</div>
            {walkthroughSteps.map((stepNode, idx) => {
              let itemCls = 'kb-walkthrough-step-item';
              if (stepNode.id === currentWalkthroughNode.id) {
                itemCls = 'kb-walkthrough-step-item active';
              }
              return (
                <button
                  key={stepNode.id}
                  type="button"
                  className={itemCls}
                  onClick={() => setWalkthroughIndex(idx)}
                >
                  <span className="kb-walkthrough-step-num" style={{ backgroundColor: stepNode.color }}>
                    {idx + 1}
                  </span>
                  <span className="kb-walkthrough-step-text">{stepNode.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      );
    }

    if (selectedNode !== null) {
      let linkedDocTitle: string | undefined = undefined;
      if (selectedNode.linkedDocId !== undefined) {
        linkedDocTitle = docTitleMap.get(selectedNode.linkedDocId);
      }
      const selectableDocs = allDocs.filter((docItem) => docItem.id !== docId);

      return (
        <div className="kb-canvas-inspector-body">
          <div className="kb-inspector-title-row">
            <span className="kb-inspector-title">节点属性</span>
            <antd.Space size={4}>
              <antd.Tooltip title="复制节点">
                <antd.Button
                  size="small"
                  type="text"
                  icon={<antdIcons.CopyOutlined />}
                  onClick={() => handleDuplicateNode(selectedNode)}
                />
              </antd.Tooltip>
              <antd.Tooltip title="删除节点">
                <antd.Button
                  size="small"
                  type="text"
                  danger
                  icon={<antdIcons.DeleteOutlined />}
                  onClick={() => handleDeleteNode(selectedNode.id)}
                />
              </antd.Tooltip>
            </antd.Space>
          </div>

          <div className="kb-inspector-field">
            <label className="kb-inspector-label">节点标题</label>
            <antd.Input
              value={selectedNode.title}
              placeholder="输入节点标题"
              onChange={(event) => handleUpdateNode(selectedNode.id, { title: event.target.value })}
            />
          </div>

          <div className="kb-inspector-field">
            <label className="kb-inspector-label">详细讲解（演练模式支持 Markdown）</label>
            <antd.Input.TextArea
              value={selectedNode.summary}
              autoSize={{ minRows: 4, maxRows: 10 }}
              placeholder="编写该步骤或架构模块的详尽讲解..."
              onChange={(event) => handleUpdateNode(selectedNode.id, { summary: event.target.value })}
            />
          </div>

          <div className="kb-inspector-field">
            <label className="kb-inspector-label">强调配色</label>
            <div className="kb-color-swatches">
              {api.KB_CANVAS_NODE_COLORS.map((colorOpt) => {
                let swatchCls = 'kb-color-swatch';
                if (selectedNode.color.toLowerCase() === colorOpt.hex.toLowerCase()) {
                  swatchCls = 'kb-color-swatch active';
                }
                return (
                  <button
                    key={colorOpt.hex}
                    type="button"
                    className={swatchCls}
                    title={colorOpt.label}
                    style={{ backgroundColor: colorOpt.hex }}
                    onClick={() => handleUpdateNode(selectedNode.id, { color: colorOpt.hex })}
                  />
                );
              })}
            </div>
          </div>

          <div className="kb-inspector-row-2">
            <div className="kb-inspector-field">
              <label className="kb-inspector-label">步骤序号</label>
              <antd.InputNumber
                min={1}
                max={999}
                style={{ width: '100%' }}
                value={selectedNode.stepOrder ?? null}
                placeholder="如 1"
                onChange={(val) => {
                  let nextOrder: number | undefined = undefined;
                  if (typeof val === 'number' && Number.isFinite(val)) {
                    nextOrder = Math.max(1, Math.round(val));
                  }
                  handleUpdateNode(selectedNode.id, { stepOrder: nextOrder });
                }}
              />
            </div>
            <div className="kb-inspector-field">
              <label className="kb-inspector-label">分组标签</label>
              <antd.Input
                value={selectedNode.group ?? ''}
                placeholder="如 起点 / 核心"
                onChange={(event) => handleUpdateNode(selectedNode.id, { group: event.target.value })}
              />
            </div>
          </div>

          <div className="kb-inspector-field">
            <label className="kb-inspector-label">关联知识库文档</label>
            <antd.Select
              allowClear
              showSearch
              optionFilterProp="label"
              style={{ width: '100%' }}
              placeholder="选择要关联的知识库文档..."
              value={selectedNode.linkedDocId}
              options={selectableDocs.map((docItem) => ({
                value: docItem.id,
                label: docItem.title,
              }))}
              onChange={(nextLinkedId) => {
                let normalizedLinkedId: string | undefined = undefined;
                if (typeof nextLinkedId === 'string' && nextLinkedId.length > 0) {
                  normalizedLinkedId = nextLinkedId;
                }
                handleUpdateNode(selectedNode.id, { linkedDocId: normalizedLinkedId });
              }}
            />
            {selectedNode.linkedDocId !== undefined && linkedDocTitle !== undefined && (
              <antd.Button
                style={{ marginTop: 8 }}
                type="primary"
                ghost
                block
                icon={<antdIcons.ExportOutlined />}
                onClick={() => {
                  if (selectedNode.linkedDocId !== undefined) {
                    onOpenLinkedDoc(selectedNode.linkedDocId);
                  }
                }}
              >
                打开关联文档
              </antd.Button>
            )}
          </div>
        </div>
      );
    }

    if (selectedEdge !== null) {
      const sourceTitle = nodeMap.get(selectedEdge.source)?.title ?? selectedEdge.source;
      const targetTitle = nodeMap.get(selectedEdge.target)?.title ?? selectedEdge.target;
      return (
        <div className="kb-canvas-inspector-body">
          <div className="kb-inspector-title-row">
            <span className="kb-inspector-title">连线属性</span>
            <antd.Button
              size="small"
              type="text"
              danger
              icon={<antdIcons.DeleteOutlined />}
              onClick={() => handleDeleteEdge(selectedEdge.id)}
            >
              删除连线
            </antd.Button>
          </div>
          <div className="kb-edge-endpoints">
            <div className="kb-edge-endpoint-chip">{sourceTitle}</div>
            <span className="kb-edge-endpoint-arrow">→</span>
            <div className="kb-edge-endpoint-chip">{targetTitle}</div>
          </div>
          <div className="kb-inspector-field">
            <label className="kb-inspector-label">连线关系标签</label>
            <antd.Input
              value={selectedEdge.label ?? ''}
              placeholder="如：触发 / 调用 / 下一步"
              onChange={(event) => handleUpdateEdge(selectedEdge.id, { label: event.target.value })}
            />
          </div>
          <antd.Button
            block
            icon={<antdIcons.SwapOutlined />}
            onClick={() => {
              handleUpdateEdge(selectedEdge.id, {
                source: selectedEdge.target,
                target: selectedEdge.source,
              });
            }}
          >
            反转箭头方向
          </antd.Button>
        </div>
      );
    }

    return (
      <div className="kb-canvas-inspector-body kb-canvas-inspector-empty">
        <div className="kb-inspector-title">画布概览与快捷键</div>
        <div className="kb-canvas-stats-grid">
          <div className="kb-canvas-stat-card">
            <span className="kb-canvas-stat-val">{canvas.nodes.length}</span>
            <span className="kb-canvas-stat-label">节点卡片</span>
          </div>
          <div className="kb-canvas-stat-card">
            <span className="kb-canvas-stat-val">{canvas.edges.length}</span>
            <span className="kb-canvas-stat-label">关系连线</span>
          </div>
        </div>
        <ul className="kb-canvas-tips-list">
          <li>点击任意节点或连线即可在此编辑属性与关联文档</li>
          <li>拖动节点自动重算贝塞尔箭头，拖动空白区平移画布</li>
          <li>使用滚轮缩放视野，点击「连线模式」依次点选源与目标节点</li>
          <li>点击「教程演练」可按步骤序号逐步聚焦讲解</li>
          <li>按 Delete 键快速删除选中节点或连线</li>
        </ul>
      </div>
    );
  };

  let connectBtnType: 'primary' | 'default' = 'default';
  if (connectMode) {
    connectBtnType = 'primary';
  }
  let walkthroughBtnType: 'primary' | 'default' = 'default';
  if (walkthroughActive) {
    walkthroughBtnType = 'primary';
  }
  let connectBannerText = '🔗 连线模式已开启：请先点击一个源节点';
  if (connectSourceNode !== null) {
    connectBannerText = `🔗 已选源节点「${connectSourceNode.title}」：请点击目标节点完成连线（点空白处取消）`;
  }

  return (
    <div className="kb-canvas-shell">
      <div className="kb-canvas-toolbar">
        <div className="kb-canvas-toolbar-group">
          <antd.Button
            size="small"
            type="primary"
            icon={<antdIcons.PlusOutlined />}
            onClick={handleAddNode}
          >
            新增节点
          </antd.Button>
          <antd.Button
            size="small"
            type={connectBtnType}
            ghost={connectMode}
            icon={<antdIcons.BranchesOutlined />}
            onClick={handleToggleConnectMode}
          >
            连线模式
          </antd.Button>
          <antd.Button
            size="small"
            type={walkthroughBtnType}
            icon={<antdIcons.PlayCircleOutlined />}
            onClick={handleToggleWalkthrough}
          >
            教程演练
          </antd.Button>
        </div>
        <div className="kb-canvas-toolbar-group">
          <antd.Tooltip title="缩小">
            <antd.Button
              size="small"
              icon={<antdIcons.ZoomOutOutlined />}
              onClick={() => handleStepZoom(0.86)}
            />
          </antd.Tooltip>
          <span className="kb-canvas-zoom-label">{Math.round(viewport.zoom * 100)}%</span>
          <antd.Tooltip title="放大">
            <antd.Button
              size="small"
              icon={<antdIcons.ZoomInOutlined />}
              onClick={() => handleStepZoom(1.16)}
            />
          </antd.Tooltip>
          <antd.Tooltip title="适应画布">
            <antd.Button
              size="small"
              icon={<antdIcons.FullscreenExitOutlined />}
              onClick={handleFitCanvas}
            >
              适应画布
            </antd.Button>
          </antd.Tooltip>
          <antd.Tooltip title="按步骤与拓扑自动整理节点">
            <antd.Button
              size="small"
              icon={<antdIcons.ApartmentOutlined />}
              onClick={handleAutoLayout}
            >
              整理布局
            </antd.Button>
          </antd.Tooltip>
          {isCompactViewport && (
            <antd.Button
              size="small"
              icon={<antdIcons.SlidersOutlined />}
              onClick={() => setMobileInspectorOpen((prev) => !prev)}
            >
              属性
            </antd.Button>
          )}
        </div>
      </div>

      {connectMode && (
        <div className="kb-canvas-banner">
          <span>{connectBannerText}</span>
          <antd.Button size="small" type="link" onClick={handleToggleConnectMode}>
            退出连线模式
          </antd.Button>
        </div>
      )}

      <div className="kb-canvas-workspace">
        <div ref={stageRef} className="kb-canvas-stage">
          <svg
            ref={svgRef}
            className={cursorClass}
            width="100%"
            height="100%"
            onPointerDown={handleSvgPointerDown}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            onWheel={handleSvgWheel}
          >
            <defs>
              <pattern
                id="kb-canvas-dot-grid"
                width={gridGap}
                height={gridGap}
                patternUnits="userSpaceOnUse"
                x={gridOffsetX}
                y={gridOffsetY}
              >
                <circle cx={1.5} cy={1.5} r={1.25} fill={gridDotColor} />
              </pattern>
              <marker
                id="kb-arrow-default"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={edgeDefaultStroke} />
              </marker>
              <marker
                id="kb-arrow-active"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#4c7ef3" />
              </marker>
              <filter id="kb-node-shadow" x="-12%" y="-12%" width="124%" height="132%">
                <feDropShadow dx="0" dy="6" stdDeviation="6" floodColor="#000000" floodOpacity="0.22" />
              </filter>
            </defs>

            <rect width="100%" height="100%" fill="url(#kb-canvas-dot-grid)" />

            <g transform={`translate(${viewport.x.toFixed(1)}, ${viewport.y.toFixed(1)}) scale(${viewport.zoom.toFixed(3)})`}>
              {/* 连线渲染层 */}
              {canvas.edges.map((edgeItem) => {
                const srcNode = nodeMap.get(edgeItem.source);
                const dstNode = nodeMap.get(edgeItem.target);
                if (srcNode === undefined || dstNode === undefined) return null;

                const geom = computeBezierEdgeGeometry(srcNode, dstNode);
                const isSelected = selectedEdgeId === edgeItem.id;
                const isWalkthroughRelated =
                  currentWalkthroughNode !== null &&
                  (edgeItem.source === currentWalkthroughNode.id ||
                    edgeItem.target === currentWalkthroughNode.id);

                let strokeColor = edgeDefaultStroke;
                let strokeWidth = 2;
                let markerEndUrl = 'url(#kb-arrow-default)';
                let edgeOpacity = 0.9;

                if (walkthroughActive && !isWalkthroughRelated) {
                  edgeOpacity = 0.2;
                }
                if (isSelected || isWalkthroughRelated) {
                  strokeColor = '#4c7ef3';
                  strokeWidth = 2.8;
                  markerEndUrl = 'url(#kb-arrow-active)';
                  edgeOpacity = 1;
                }

                const cleanLabel = (edgeItem.label ?? '').trim();
                const pillWidth = Math.max(46, Math.min(180, cleanLabel.length * 12 + 20));

                return (
                  <g
                    key={edgeItem.id}
                    className="kb-canvas-edge-group"
                    opacity={edgeOpacity}
                    onClick={(event) => handleSelectEdge(event, edgeItem.id)}
                  >
                    <path d={geom.pathD} fill="none" stroke="transparent" strokeWidth={16} />
                    <path
                      d={geom.pathD}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={strokeWidth}
                      markerEnd={markerEndUrl}
                    />
                    {cleanLabel.length > 0 && (
                      <g transform={`translate(${geom.labelX.toFixed(1)}, ${geom.labelY.toFixed(1)})`}>
                        <rect
                          x={-pillWidth / 2}
                          y={-12}
                          width={pillWidth}
                          height={24}
                          rx={12}
                          fill={edgeLabelBg}
                          stroke={strokeColor}
                          strokeWidth={1.1}
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={11.5}
                          fill={edgeLabelText}
                        >
                          {truncateSvgTitle(cleanLabel, 13)}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {/* 连线模式动态虚线预览 */}
              {connectMode && connectSourceNode !== null && draftPointerWorld !== null && (
                <path
                  d={computeDraftEdgePath(connectSourceNode, draftPointerWorld)}
                  fill="none"
                  stroke="#4c7ef3"
                  strokeWidth={2.2}
                  strokeDasharray="6 5"
                  markerEnd="url(#kb-arrow-active)"
                  pointerEvents="none"
                />
              )}

              {/* 节点卡片渲染层 */}
              {canvas.nodes.map((nodeItem) => {
                const isSelected = selectedNodeId === nodeItem.id;
                const isConnectSource = connectSourceId === nodeItem.id;
                const isWalkthroughCurrent = currentWalkthroughNode?.id === nodeItem.id;
                const summaryLines = wrapSvgPreviewLines(nodeItem.summary, 18);
                let linkedDocTitle: string | undefined = undefined;
                if (nodeItem.linkedDocId !== undefined) {
                  linkedDocTitle = docTitleMap.get(nodeItem.linkedDocId);
                }

                let nodeOpacity = 1;
                if (walkthroughActive && !isWalkthroughCurrent) {
                  nodeOpacity = 0.28;
                }

                let borderColor = cardBorderColor;
                let borderWidth = 1.25;
                if (isSelected || isConnectSource || isWalkthroughCurrent) {
                  borderColor = nodeItem.color || '#4c7ef3';
                  borderWidth = 2.6;
                }

                return (
                  <g
                    key={nodeItem.id}
                    className="kb-canvas-node-group"
                    transform={`translate(${nodeItem.x.toFixed(1)}, ${nodeItem.y.toFixed(1)})`}
                    opacity={nodeOpacity}
                    onPointerDown={(event) => handleNodePointerDown(event, nodeItem)}
                  >
                    {(isSelected || isWalkthroughCurrent || isConnectSource) && (
                      <rect
                        x={-5}
                        y={-5}
                        width={nodeItem.width + 10}
                        height={nodeItem.height + 10}
                        rx={16}
                        fill="none"
                        stroke={nodeItem.color || '#4c7ef3'}
                        strokeOpacity={0.38}
                        strokeWidth={3.5}
                      />
                    )}
                    <rect
                      x={0}
                      y={0}
                      width={nodeItem.width}
                      height={nodeItem.height}
                      rx={12}
                      fill={cardSurfaceBg}
                      stroke={borderColor}
                      strokeWidth={borderWidth}
                      filter="url(#kb-node-shadow)"
                    />
                    <path
                      d={`M 12 0 L ${String(nodeItem.width - 12)} 0 Q ${String(nodeItem.width)} 0 ${String(nodeItem.width)} 12 L ${String(nodeItem.width)} 7 L 0 7 L 0 12 Q 0 0 12 0 Z`}
                      fill={nodeItem.color || '#4c7ef3'}
                    />
                    {nodeItem.stepOrder !== undefined && (
                      <g>
                        <rect
                          x={12}
                          y={16}
                          width={48}
                          height={18}
                          rx={9}
                          fill={nodeItem.color || '#4c7ef3'}
                          fillOpacity={0.18}
                        />
                        <text
                          x={36}
                          y={25}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={10.5}
                          fontWeight={600}
                          fill={nodeItem.color || '#4c7ef3'}
                        >
                          STEP {nodeItem.stepOrder}
                        </text>
                      </g>
                    )}
                    {nodeItem.group !== undefined && nodeItem.group.trim().length > 0 && (
                      <text
                        x={nodeItem.width - 12}
                        y={25}
                        textAnchor="end"
                        dominantBaseline="central"
                        fontSize={10.5}
                        fill={cardSummaryColor}
                      >
                        {truncateSvgTitle(nodeItem.group, 8)}
                      </text>
                    )}
                    <text
                      x={14}
                      y={50}
                      fontSize={13.5}
                      fontWeight={650}
                      fill={cardTitleColor}
                    >
                      {truncateSvgTitle(nodeItem.title, 15)}
                    </text>
                    {summaryLines.map((lineText, idx) => (
                      <text
                        key={`${nodeItem.id}-line-${String(idx)}`}
                        x={14}
                        y={71 + idx * 16}
                        fontSize={11.5}
                        fill={cardSummaryColor}
                      >
                        {lineText}
                      </text>
                    ))}
                    {linkedDocTitle !== undefined && (
                      <g transform={`translate(14, ${String(nodeItem.height - 14)})`}>
                        <text fontSize={10.5} fill="#4c7ef3" fontWeight={500}>
                          🔗 {truncateSvgTitle(linkedDocTitle, 16)}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        </div>

        {showInspectorPanel && (
          <aside className="kb-canvas-inspector">
            {isCompactViewport && (
              <div className="kb-mobile-inspector-bar">
                <span>属性与演练面板</span>
                <antd.Button
                  size="small"
                  type="text"
                  onClick={() => setMobileInspectorOpen(false)}
                >
                  收起
                </antd.Button>
              </div>
            )}
            {renderInspectorBody()}
          </aside>
        )}
      </div>
    </div>
  );
}
