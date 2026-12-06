/**
 * 积木 AI 聊天内嵌交互画布统一排版入口与思维导图排版引擎（ChatCanvasLayout，归属 web/shared/）：
 * 1. 思维导图（mindmap）：后序递归计算子树总宽，父节点水平居中于子节点之上，自顶向下展开并连平滑贝塞尔线；
 * 2. 流程图（flowchart）：委托 ChatCanvasFlowLayout 执行防环分层与有向连线绕行；
 * 3. 提供首屏自动居中缩放（fitView）、倍率限幅与内嵌卡片自适应高度（300px ~ 50vh）计算纯函数；
 * 4. 调用方：web/shared/ChatCanvasCard.tsx、web/shared/MarkdownBody.tsx。
 */
import type * as canvasTypes from '../types/CanvasTypes.ts';
import * as flowLayout from './ChatCanvasFlowLayout.ts';
import * as parser from './ChatCanvasParser.ts';

/** 画布允许缩小的最低缩放倍率。 */
export const CANVAS_MIN_SCALE = 0.2;

/** 画布允许放大的最高缩放倍率。 */
export const CANVAS_MAX_SCALE = 3.0;

/** 聊天内嵌画布卡片的最小像素高度（严格遵守 300px 下限）。 */
export const INLINE_CARD_MIN_HEIGHT_PX = 300;

/** 聊天内嵌画布卡片顶栏工具条预估像素高度。 */
const INLINE_HEADER_HEIGHT_PX = 44;

/** 聊天内嵌模式下默认适应视口时的最大自动倍率（防小图过度放大）。 */
const INLINE_FIT_MAX_SCALE = 1.1;

/** 全屏放大模式下默认适应视口时的最大自动倍率。 */
const FULLSCREEN_FIT_MAX_SCALE = 1.35;

/** 思维导图画布四周统一留白边距（世界坐标像素）。 */
const MINDMAP_WORLD_PADDING = 36;

/** 思维导图相邻兄弟子树之间的水平间距。 */
const MINDMAP_SIBLING_GAP = 24;

/** 思维导图相邻父子层级之间的垂直间距。 */
const MINDMAP_LEVEL_GAP = 54;

/** 内部排版使用的思维导图可变树度量节点。 */
interface MeasuredMindmapNode {
  /** 原始导图规范节点。 */
  readonly spec: canvasTypes.MindmapNodeSpec;
  /** 折行后的文案行数组。 */
  readonly lines: readonly string[];
  /** 节点自身像素宽度。 */
  readonly width: number;
  /** 节点自身像素高度。 */
  readonly height: number;
  /** 节点文字字号。 */
  readonly fontSize: number;
  /** 节点文本行高。 */
  readonly lineHeight: number;
  /** 已度量子节点数组。 */
  readonly children: readonly MeasuredMindmapNode[];
  /** 整棵子树占用总宽度（含兄弟间距）。 */
  subtreeWidth: number;
  /** 子节点总水平宽度之和。 */
  childrenTotalWidth: number;
  /** 最终落点左上角横坐标。 */
  x: number;
  /** 最终落点左上角纵坐标。 */
  y: number;
}

/**
 * 按思维导图树深选取对应字号、折行宽度与内边距度量配置。
 * @param depth 当前节点树深（0 为中心主题）。
 * @returns 节点尺寸度量配置。
 */
function getMindmapMeasureConfig(depth: number): canvasTypes.NodeTextMeasureConfig {
  if (depth === 0) {
    return {
      fontSize: 14.5,
      lineHeight: 21,
      maxUnitsPerLine: 14,
      maxLines: 3,
      padX: 22,
      padY: 13,
      minWidth: 136,
      maxWidth: 264,
    };
  }
  if (depth === 1) {
    return {
      fontSize: 13,
      lineHeight: 19,
      maxUnitsPerLine: 13,
      maxLines: 3,
      padX: 16,
      padY: 10,
      minWidth: 104,
      maxWidth: 220,
    };
  }
  return {
    fontSize: 12.5,
    lineHeight: 18,
    maxUnitsPerLine: 12,
    maxLines: 4,
    padX: 14,
    padY: 9,
    minWidth: 92,
    maxWidth: 204,
  };
}

/**
 * 依据思维导图节点深度映射视觉样式变体。
 * @param depth 当前节点树深。
 * @returns 节点视觉变体名称。
 */
function getMindmapVariant(depth: number): 'root' | 'branch' | 'sub' | 'leaf' {
  if (depth === 0) return 'root';
  if (depth === 1) return 'branch';
  if (depth === 2) return 'sub';

  return 'leaf';
}

/**
 * 后序递归计算思维导图每个节点盒子尺寸与整棵子树占用的总宽度。
 * @param spec 当前思维导图规范节点。
 * @returns 携带 subtreeWidth 的度量树节点。
 */
function measureMindmapSubtree(spec: canvasTypes.MindmapNodeSpec): MeasuredMindmapNode {
  const cfg = getMindmapMeasureConfig(spec.depth);
  const box = parser.measureNodeBox({ label: spec.label, cfg });
  const measuredChildren: MeasuredMindmapNode[] = [];
  let childrenTotalWidth = 0;

  for (let idx = 0; idx < spec.children.length; idx += 1) {
    const childSpec = spec.children[idx];
    if (childSpec === undefined) {
      continue;
    }
    const measured = measureMindmapSubtree(childSpec);
    measuredChildren.push(measured);
    childrenTotalWidth += measured.subtreeWidth;
    if (idx > 0) {
      childrenTotalWidth += MINDMAP_SIBLING_GAP;
    }
  }

  const subtreeWidth = Math.max(box.width, childrenTotalWidth);
  return {
    spec,
    lines: box.lines,
    width: box.width,
    height: box.height,
    fontSize: cfg.fontSize,
    lineHeight: cfg.lineHeight,
    children: measuredChildren,
    subtreeWidth,
    childrenTotalWidth,
    x: 0,
    y: 0,
  };
}

/**
 * 先序递归为思维导图节点分配居中向下树状坐标，并生成平滑竖向三次贝塞尔连线。
 * @param input 当前节点、子树左边界、当前层顶坐标以及节点/连线收集数组。
 */
function placeMindmapSubtree(input: {
  /** 当前待摆放的度量树节点。 */
  readonly node: MeasuredMindmapNode;
  /** 当前子树分配到的水平左起点坐标。 */
  readonly leftX: number;
  /** 当前节点顶部纵坐标。 */
  readonly topY: number;
  /** 输出的排版节点收集数组。 */
  readonly outNodes: canvasTypes.CanvasLayoutNode[];
  /** 输出的排版连线收集数组。 */
  readonly outEdges: canvasTypes.CanvasLayoutEdge[];
}): void {

  //==========================================================
  //  1. 计算当前节点水平居中坐标并写入输出节点数组
  //==========================================================
  const node = input.node;
  const centerX = input.leftX + node.subtreeWidth / 2;
  node.x = Math.round(centerX - node.width / 2);
  node.y = Math.round(input.topY);

  input.outNodes.push({
    id: node.spec.id,
    label: node.spec.label,
    lines: node.lines,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    fontSize: node.fontSize,
    lineHeight: node.lineHeight,
    variant: getMindmapVariant(node.spec.depth),
    depth: node.spec.depth,
    branchIndex: node.spec.branchIndex,
  });

  if (node.children.length === 0) return;

  //==========================================================
  //  2. 递归摆放置底子树并生成平滑竖向三次贝塞尔连线
  //==========================================================
  let cursorX = input.leftX + (node.subtreeWidth - node.childrenTotalWidth) / 2;
  const childTopY = node.y + node.height + MINDMAP_LEVEL_GAP;
  const parentAnchorX = Math.round(node.x + node.width / 2);
  const parentAnchorY = node.y + node.height;

  for (const child of node.children) {
    placeMindmapSubtree({
      node: child,
      leftX: cursorX,
      topY: childTopY,
      outNodes: input.outNodes,
      outEdges: input.outEdges,
    });

    const childAnchorX = Math.round(child.x + child.width / 2);
    const childAnchorY = child.y;
    const midY = Math.round(parentAnchorY + (childAnchorY - parentAnchorY) * 0.5);
    const pathD =
      `M ${String(parentAnchorX)} ${String(parentAnchorY)} `
      + `C ${String(parentAnchorX)} ${String(midY)}, `
      + `${String(childAnchorX)} ${String(midY)}, `
      + `${String(childAnchorX)} ${String(childAnchorY)}`;

    input.outEdges.push({
      id: `${node.spec.id}->${child.spec.id}`,
      pathD,
      startX: parentAnchorX,
      startY: parentAnchorY,
      endX: childAnchorX,
      endY: childAnchorY,
      hasArrow: false,
      isBackEdge: false,
      depth: node.spec.depth,
      label: '',
      labelX: 0,
      labelY: 0,
      labelWidth: 0,
    });

    cursorX += child.subtreeWidth + MINDMAP_SIBLING_GAP;
  }
}

/**
 * 计算思维导图完整居中向下树状布局与整体包围盒。
 * @param spec 已校验的思维导图规范对象。
 * @returns 可直接交付 SVG 渲染的布局结果。
 */
function layoutMindmapSpec(spec: canvasTypes.MindmapCanvasSpec): canvasTypes.ChatCanvasLayoutResult {

  //==========================================================
  //  1. 后序递归度量每棵子树占宽，确保父节点严格居中于全部子节点之上
  //==========================================================
  const rootMeasured = measureMindmapSubtree(spec.root);
  /** 排版完成的导图节点列表。 */
  const nodes: canvasTypes.CanvasLayoutNode[] = [];
  /** 排版完成的导图贝塞尔连线列表。 */
  const edges: canvasTypes.CanvasLayoutEdge[] = [];

  //==========================================================
  //  2. 先序递归分配节点坐标、生成平滑竖向贝塞尔曲线并汇总整体包围盒
  //==========================================================
  placeMindmapSubtree({
    node: rootMeasured,
    leftX: MINDMAP_WORLD_PADDING,
    topY: MINDMAP_WORLD_PADDING,
    outNodes: nodes,
    outEdges: edges,
  });

  let maxX = 0;
  let maxY = 0;
  for (const item of nodes) {
    const right = item.x + item.width;
    const bottom = item.y + item.height;
    if (right > maxX) {
      maxX = right;
    }
    if (bottom > maxY) {
      maxY = bottom;
    }
  }

  return {
    kind: 'mindmap',
    title: spec.title,
    nodes,
    edges,
    bounds: {
      width: Math.max(200, maxX + MINDMAP_WORLD_PADDING),
      height: Math.max(140, maxY + MINDMAP_WORLD_PADDING),
    },
    nodeCount: nodes.length,
    edgeCount: edges.length,
  };
}

/**
 * 纯函数排版统一入口：按画布协议类型分派至思维导图或流程图自动排版算法。
 * 调用方：web/shared/ChatCanvasCard.tsx。
 * @param input 包含已校验画布协议的对象。
 * @returns 完整可渲染的节点、连线与包围盒尺寸。
 */
export function computeChatCanvasLayout(input: {
  /** 已通过校验的画布协议规范。 */
  readonly spec: canvasTypes.ChatCanvasSpec;
}): canvasTypes.ChatCanvasLayoutResult {
  if (input.spec.type === 'mindmap') return layoutMindmapSpec(input.spec);

  return flowLayout.layoutFlowchartSpec({ spec: input.spec });
}

/**
 * 将缩放倍率限制在合法区间 `[CANVAS_MIN_SCALE, CANVAS_MAX_SCALE]` 内。
 * 调用方：web/shared/ChatCanvasCard.tsx。
 * @param input 待裁剪的目标缩放倍率包装对象。
 * @returns 裁剪后的合法缩放倍率。
 */
export function clampCanvasScale(input: {
  /** 目标缩放倍率。 */
  readonly value: number;
}): number {
  if (!Number.isFinite(input.value)) return 1;
  if (input.value < CANVAS_MIN_SCALE) return CANVAS_MIN_SCALE;
  if (input.value > CANVAS_MAX_SCALE) return CANVAS_MAX_SCALE;

  return Math.round(input.value * 1000) / 1000;
}

/**
 * 计算一键居中适应（fitView）的最佳视口平移偏移与缩放倍率。
 * 调用方：web/shared/ChatCanvasCard.tsx。
 * @param input 图形包围盒尺寸、容器实时宽高与是否全屏模式。
 * @returns 使整张图形水平与垂直居中完整呈现的视口镜头状态。
 */
export function computeCanvasFitViewport(input: {
  /** 图形完整世界包围盒尺寸。 */
  readonly bounds: canvasTypes.CanvasBounds;
  /** 视口容器实时像素宽度。 */
  readonly containerWidth: number;
  /** 视口容器实时像素高度。 */
  readonly containerHeight: number;
  /** 当前是否处于全网页放大模式。 */
  readonly isFullscreen: boolean;
}): canvasTypes.CanvasViewportState {
  const safeW = Math.max(120, input.containerWidth);
  const safeH = Math.max(120, input.containerHeight);
  const safeBoundsW = Math.max(1, input.bounds.width);
  const safeBoundsH = Math.max(1, input.bounds.height);

  let pad = 16;
  let maxAutoScale = INLINE_FIT_MAX_SCALE;
  if (input.isFullscreen) {
    pad = 40;
    maxAutoScale = FULLSCREEN_FIT_MAX_SCALE;
  }

  const availW = Math.max(80, safeW - pad * 2);
  const availH = Math.max(80, safeH - pad * 2);
  const rawScale = Math.min(availW / safeBoundsW, availH / safeBoundsH, maxAutoScale);
  const scale = clampCanvasScale({ value: rawScale });
  const x = Math.round((safeW - safeBoundsW * scale) / 2);
  const y = Math.round((safeH - safeBoundsH * scale) / 2);
  return { x, y, scale };
}

/**
 * 依据图形高宽比与当前视口高度，计算聊天内嵌画布卡片的自适应高度（严格锁定在 300px ~ 50vh 之间）。
 * 调用方：web/shared/ChatCanvasCard.tsx。
 * @param input 图形包围盒尺寸、当前卡片宽度与浏览器窗口视口高度。
 * @returns 裁剪在 `[300, 50vh]` 区间内的卡片总像素高度。
 */
export function computeInlineCardHeightPx(input: {
  /** 图形完整世界包围盒尺寸。 */
  readonly bounds: canvasTypes.CanvasBounds;
  /** 聊天内嵌卡片当前像素宽度。 */
  readonly containerWidth: number;
  /** 浏览器窗口实时像素高度。 */
  readonly viewportHeight: number;
}): number {
  const maxHalfScreenPx = Math.max(INLINE_CARD_MIN_HEIGHT_PX, Math.floor(input.viewportHeight * 0.5));
  const safeCardW = Math.max(280, input.containerWidth);
  const safeBoundsW = Math.max(1, input.bounds.width);
  const scaleByWidth = Math.min(1, Math.max(CANVAS_MIN_SCALE, (safeCardW - 28) / safeBoundsW));
  const desiredViewportH = Math.round(input.bounds.height * scaleByWidth + 32);
  const desiredCardH = desiredViewportH + INLINE_HEADER_HEIGHT_PX;

  if (desiredCardH < INLINE_CARD_MIN_HEIGHT_PX) return INLINE_CARD_MIN_HEIGHT_PX;
  if (desiredCardH > maxHalfScreenPx) return maxHalfScreenPx;

  return desiredCardH;
}
