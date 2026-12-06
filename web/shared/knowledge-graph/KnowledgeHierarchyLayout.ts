/**
 * 积木 AI 多形态知识画布层级布局与掌握度判定纯算法模块（归位 web/shared/knowledge-graph/）：
 * 1. 导出约定标签掌握度识别（mastered / focus / normal）与过滤计数纯函数供卡片墙、子内容与画布复用；
 * 2. 实现左→右层级思维树（tree-lr）与三次贝塞尔连接线（M x1,y1 C mx,y1 mx,y2 x2,y2）确定性排版；
 * 3. 实现自上而下金字塔层级图（pyramid）与梯形层级导引带（第 1 层 · 顶层总纲 等）确定性排版。
 */
import type * as mapTypes from '../../types/MapTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 知识条目掌握度枚举（已掌握略读 / 重点精读增量 / 普通）。 */
export type KnowledgeMasteryLevel = 'mastered' | 'focus' | 'normal';

/** 掌握度一键筛选状态枚举。 */
export type KnowledgeMasteryFilter = 'all' | 'focus' | 'mastered';

/** 知识画布结构图形模式枚举（左→右思维树 / 金字塔 / 星网双链）。 */
export type KnowledgeCanvasLayoutMode = 'tree-lr' | 'pyramid' | 'star';

/** 树与金字塔卡片统一固定宽高与间距常量（像素）。 */
export const HIERARCHY_CARD_WIDTH = 248;
export const HIERARCHY_CARD_HEIGHT = 152;
const TREE_COL_GAP_X = 90;
const TREE_SIBLING_GAP_Y = 22;
const TREE_ROOT_GAP_Y = 48;
const PYRAMID_CARD_GAP_X = 24;
const PYRAMID_ROW_GAP_Y = 20;
const PYRAMID_BAND_PAD_TOP = 42;
const PYRAMID_BAND_PAD_BOTTOM = 22;
const PYRAMID_BAND_GAP_Y = 28;
const MAX_TREE_DEPTH = 48;

const MASTERED_TAGS = new Set<string>(['已掌握', '略读即可', '已会']);
const FOCUS_TAGS = new Set<string>(['需精读', '核心增量', '待补齐', '重点精读']);
const PYRAMID_LAYER_TITLES: readonly string[] = [
  '第 1 层 · 顶层总纲',
  '第 2 层 · 核心模块',
  '第 3 层 · 实操拆解',
  '第 4 层 · 细节落地',
  '第 5 层 · 延伸明细',
];

/** 层级布局输入节点最小契约（兼容 KnowledgeDotNode 与 ThinkingNodeItem）。 */
export interface HierarchyInputNode {
  readonly id: string;                        /** 节点唯一 ID */
  readonly parentId: string;                  /** 父节点 ID（根节点为空串） */
  readonly nodeType: mapTypes.ThinkingNodeType; /** 节点语义类别 */
  readonly categoryLabel: string;             /** 展示用分类名称 */
  readonly title: string;                     /** 节点标题 */
  readonly summary: string;                   /** 节点正文 Markdown 或摘要 */
  readonly tags: readonly string[];           /** 语义标签列表 */
  readonly mandatory: boolean;                /** 是否为强行约束 */
  readonly sortOrder: number;                 /** 同级排序权重 */
  readonly createdAt: number;                 /** 创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 更新毫秒时间戳 */
}

/** 层级画布单张思维卡片几何与渲染描述。 */
export interface KnowledgeHierarchyCard {
  readonly id: string;                        /** 节点唯一 ID */
  readonly nodeType: mapTypes.ThinkingNodeType; /** 节点语义类别 */
  readonly categoryLabel: string;             /** 展示分类名称 */
  readonly title: string;                     /** 节点标题 */
  readonly excerpt: string;                   /** 纯文本 2 行摘要 */
  readonly tags: readonly string[];           /** 语义标签列表 */
  readonly mastery: KnowledgeMasteryLevel;    /** 判定后的掌握度级别 */
  readonly mandatory: boolean;                /** 是否强行约束 */
  readonly depth: number;                     /** 树深度（顶层为 0） */
  readonly childCount: number;                /** 可见直属子项数量 */
  readonly x: number;                         /** 卡片中心横坐标 */
  readonly y: number;                         /** 卡片中心纵坐标 */
  readonly width: number;                     /** 卡片宽度 */
  readonly height: number;                    /** 卡片高度 */
}

/** 层级画布父子平滑三次贝塞尔连线描述。 */
export interface KnowledgeHierarchyEdge {
  readonly id: string;      /** 连线唯一标识 */
  readonly source: string;  /** 父节点 ID */
  readonly target: string;  /** 子节点 ID */
  readonly pathD: string;   /** SVG 三次贝塞尔曲线 path d 字符串 */
}

/** 金字塔底层半透明梯形层级导引带几何描述。 */
export interface KnowledgePyramidBand {
  readonly depth: number;          /** 层级深度（0 起） */
  readonly label: string;          /** 层级中文标题 */
  readonly count: number;          /** 该层包含卡片数量 */
  readonly topY: number;           /** 梯形上边纵坐标 */
  readonly bottomY: number;        /** 梯形下边纵坐标 */
  readonly topHalfW: number;       /** 梯形上底半宽 */
  readonly bottomHalfW: number;    /** 梯形下底半宽 */
  readonly points: string;         /** SVG polygon points 字符串 */
}

/** 轴对齐边界盒（用于层级画布视口自适应居中）。 */
export interface HierarchyWorldBounds {
  readonly left: number;    /** 左边界 */
  readonly right: number;   /** 右边界 */
  readonly top: number;     /** 上边界 */
  readonly bottom: number;  /** 下边界 */
}

/** 左→右思维树与金字塔统一布局输出结果。 */
export interface KnowledgeHierarchyLayoutResult {
  readonly mode: 'tree-lr' | 'pyramid';               /** 当前层级图形模式 */
  readonly cards: readonly KnowledgeHierarchyCard[];  /** 全部可渲染层级卡片 */
  readonly edges: readonly KnowledgeHierarchyEdge[];  /** 全部父子连接线 */
  readonly bands: readonly KnowledgePyramidBand[];    /** 金字塔梯形层级带（tree-lr 为空） */
  readonly bounds: HierarchyWorldBounds;              /** 整体图形世界边界盒 */
}

interface TreeSubtree {
  readonly node: HierarchyInputNode;
  readonly depth: number;
  readonly children: TreeSubtree[];
  subtreeHeight: number;
  x: number;
  y: number;
}

/**
 * 根据节点标签判定掌握度等级：
 * 包含「已掌握 / 略读即可 / 已会」判定为 mastered；
 * 包含「需精读 / 核心增量 / 待补齐 / 重点精读」判定为 focus；其余为 normal。
 * @param input 包含节点标签数组的参数对象。
 * @returns 掌握度级别。
 */
export function resolveKnowledgeMastery(input: {
  readonly tags: readonly string[];
}): KnowledgeMasteryLevel {
  const cleanTags = formatUtils.normalizeTagList({ raw: input.tags });
  for (const tag of cleanTags) {
    if (MASTERED_TAGS.has(tag)) return 'mastered';
  }
  for (const tag of cleanTags) {
    if (FOCUS_TAGS.has(tag)) return 'focus';
  }
  return 'normal';
}

/**
 * 判断指定节点标签是否命中当前掌握度筛选条件。
 * @param input 节点标签列表与当前筛选条件。
 * @returns 命中返回 true。
 */
export function matchesMasteryFilter(input: {
  readonly tags: readonly string[];
  readonly filter: KnowledgeMasteryFilter;
}): boolean {
  if (input.filter === 'all') return true;

  return resolveKnowledgeMastery({ tags: input.tags }) === input.filter;
}

/**
 * 统计节点集合在全部、需精读增量与已掌握略读各维度的数量。
 * @param input 包含节点列表的参数对象。
 * @returns 各掌握度维度计数。
 */
export function countNodesByMastery(input: {
  readonly nodes: ReadonlyArray<{ readonly tags: readonly string[] }>;
}): { readonly all: number; readonly focus: number; readonly mastered: number; readonly normal: number } {
  let focus = 0;
  let mastered = 0;
  let normal = 0;
  for (const item of input.nodes) {
    const level = resolveKnowledgeMastery({ tags: item.tags });
    if (level === 'focus') { focus += 1; continue; }
    if (level === 'mastered') { mastered += 1; continue; }
    normal += 1;
  }
  return { all: input.nodes.length, focus, mastered, normal };
}

/** 将 Markdown 正文剥离格式符号提炼简洁纯文本摘要。 */
function extractPlainExcerpt(input: { readonly markdownText: string; readonly maxLength: number }): string {
  const raw = input.markdownText.trim();
  if (raw.length === 0) return '';

  const clean = raw
    .replace(/```[\s\S]*?```/gu, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*>\s?/gmu, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gmu, '')
    .replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (clean.length <= input.maxLength) return clean;

  return `${clean.slice(0, input.maxLength).trimEnd()}…`;
}

/** 比较同层节点的稳定展示顺序（sortOrder 升序 -> 最新更新倒序 -> ID）。 */
function compareHierarchyNodes(a: HierarchyInputNode, b: HierarchyInputNode): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;

  const aTime = Math.max(a.updatedAt, a.createdAt);
  const bTime = Math.max(b.updatedAt, b.createdAt);
  if (aTime !== bTime) return bTime - aTime;

  return a.id.localeCompare(b.id);
}

/** 构建带环路防护的层级森林结构。 */
function buildSafeForest(nodes: readonly HierarchyInputNode[]): readonly TreeSubtree[] {
  const nodeById = new Map<string, HierarchyInputNode>();
  for (const node of nodes) {
    if (node.id.length > 0) { nodeById.set(node.id, node); }
  }
  const candParent = new Map<string, string>();
  for (const node of nodes) {
    const pid = node.parentId.trim();
    if (node.id.length > 0 && pid.length > 0 && pid !== node.id && nodeById.has(pid)) {
      candParent.set(node.id, pid);
    }
  }
  const safeParent = new Map<string, string>();
  for (const node of nodes) {
    const firstPid = candParent.get(node.id);
    if (firstPid === undefined) { continue; }
    const seen = new Set<string>([node.id]);
    let cur: string | undefined = firstPid;
    let hasCycle = false;
    let steps = 0;
    while (cur !== undefined && steps < MAX_TREE_DEPTH) {
      steps += 1;
      if (seen.has(cur)) { hasCycle = true; break; }
      seen.add(cur);
      cur = candParent.get(cur);
    }
    if (!hasCycle) { safeParent.set(node.id, firstPid); }
  }

  const rootNodes: HierarchyInputNode[] = [];
  const kidsByParent = new Map<string, HierarchyInputNode[]>();
  for (const node of nodes) {
    const pid = safeParent.get(node.id);
    if (pid === undefined) { rootNodes.push(node); continue; }
    let list = kidsByParent.get(pid);
    if (list === undefined) { list = []; kidsByParent.set(pid, list); }
    list.push(node);
  }
  rootNodes.sort(compareHierarchyNodes);
  for (const list of kidsByParent.values()) { list.sort(compareHierarchyNodes); }

  const visited = new Set<string>();
  const buildSubtree = (node: HierarchyInputNode, depth: number): TreeSubtree => {
    visited.add(node.id);
    const rawKids = kidsByParent.get(node.id) ?? [];
    const children: TreeSubtree[] = [];
    for (const kid of rawKids) {
      if (!visited.has(kid.id)) { children.push(buildSubtree(kid, depth + 1)); }
    }
    return { node, depth, children, subtreeHeight: HIERARCHY_CARD_HEIGHT, x: 0, y: 0 };
  };

  const roots: TreeSubtree[] = [];
  for (const rootNode of rootNodes) {
    if (!visited.has(rootNode.id)) { roots.push(buildSubtree(rootNode, 0)); }
  }
  return roots;
}

/** 递归计算单棵子树在左→右布局下所需的垂直高度。 */
function measureSubtreeHeight(subtree: TreeSubtree): number {
  if (subtree.children.length === 0) {
    subtree.subtreeHeight = HIERARCHY_CARD_HEIGHT;
    return subtree.subtreeHeight;
  }

  let childrenSum = (subtree.children.length - 1) * TREE_SIBLING_GAP_Y;
  for (const child of subtree.children) { childrenSum += measureSubtreeHeight(child); }
  subtree.subtreeHeight = Math.max(HIERARCHY_CARD_HEIGHT, childrenSum);
  return subtree.subtreeHeight;
}

/** 递归为左→右思维树节点分配中心世界坐标。 */
function assignTreeLeftRightCoords(input: {
  readonly subtree: TreeSubtree;
  readonly topY: number;
  readonly collect: TreeSubtree[];
}): void {
  const { subtree, topY, collect } = input;
  subtree.x = subtree.depth * (HIERARCHY_CARD_WIDTH + TREE_COL_GAP_X) + HIERARCHY_CARD_WIDTH / 2;
  subtree.y = Math.round(topY + subtree.subtreeHeight / 2);
  collect.push(subtree);
  if (subtree.children.length === 0) return;

  let childrenSum = (subtree.children.length - 1) * TREE_SIBLING_GAP_Y;
  for (const child of subtree.children) { childrenSum += child.subtreeHeight; }
  let cursorY = topY + (subtree.subtreeHeight - childrenSum) / 2;
  for (const child of subtree.children) {
    assignTreeLeftRightCoords({ subtree: child, topY: cursorY, collect });
    cursorY += child.subtreeHeight + TREE_SIBLING_GAP_Y;
  }
}

/** 根据定位后的子树对象构造标准层级卡片快照。 */
function toHierarchyCard(subtree: TreeSubtree): KnowledgeHierarchyCard {
  const { node } = subtree;
  return {
    id: node.id,
    nodeType: node.nodeType,
    categoryLabel: node.categoryLabel,
    title: node.title,
    excerpt: extractPlainExcerpt({ markdownText: node.summary, maxLength: 96 }),
    tags: node.tags,
    mastery: resolveKnowledgeMastery({ tags: node.tags }),
    mandatory: node.mandatory,
    depth: subtree.depth,
    childCount: subtree.children.length,
    x: subtree.x,
    y: subtree.y,
    width: HIERARCHY_CARD_WIDTH,
    height: HIERARCHY_CARD_HEIGHT,
  };
}

/** 统一生成左→右树形或金字塔上下流向的 SVG 三次贝塞尔曲线连线。 */
function buildHierarchyEdges(input: {
  readonly parents: readonly TreeSubtree[];
  readonly mode: 'tree-lr' | 'pyramid';
}): readonly KnowledgeHierarchyEdge[] {
  const edges: KnowledgeHierarchyEdge[] = [];
  for (const parent of input.parents) {
    for (const child of parent.children) {
      let pathD = '';
      if (input.mode === 'tree-lr') {
        const x1 = Math.round(parent.x + HIERARCHY_CARD_WIDTH / 2);
        const y1 = Math.round(parent.y);
        const x2 = Math.round(child.x - HIERARCHY_CARD_WIDTH / 2);
        const y2 = Math.round(child.y);
        const mx = Math.round((x1 + x2) / 2);
        pathD = `M ${String(x1)},${String(y1)} C ${String(mx)},${String(y1)} `
          + `${String(mx)},${String(y2)} ${String(x2)},${String(y2)}`;
      }
      if (input.mode === 'pyramid') {
        const x1 = Math.round(parent.x);
        const y1 = Math.round(parent.y + HIERARCHY_CARD_HEIGHT / 2);
        const x2 = Math.round(child.x);
        const y2 = Math.round(child.y - HIERARCHY_CARD_HEIGHT / 2);
        const my = Math.round((y1 + y2) / 2);
        pathD = `M ${String(x1)},${String(y1)} C ${String(x1)},${String(my)} `
          + `${String(x2)},${String(my)} ${String(x2)},${String(y2)}`;
      }
      edges.push({
        id: `h${input.mode}::${parent.node.id}::${child.node.id}`,
        source: parent.node.id,
        target: child.node.id,
        pathD,
      });
    }
  }
  return edges;
}

/** 汇总所有卡片与可选金字塔梯形带的包围盒边界。 */
function computeLayoutBounds(input: {
  readonly cards: readonly KnowledgeHierarchyCard[];
  readonly bands: readonly KnowledgePyramidBand[];
}): HierarchyWorldBounds {
  if (input.cards.length === 0 && input.bands.length === 0) {
    return { left: -200, right: 200, top: -120, bottom: 120 };
  }

  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const card of input.cards) {
    left = Math.min(left, card.x - card.width / 2);
    right = Math.max(right, card.x + card.width / 2);
    top = Math.min(top, card.y - card.height / 2);
    bottom = Math.max(bottom, card.y + card.height / 2);
  }
  for (const band of input.bands) {
    left = Math.min(left, -band.bottomHalfW);
    right = Math.max(right, band.bottomHalfW);
    top = Math.min(top, band.topY);
    bottom = Math.max(bottom, band.bottomY);
  }
  return { left, right, top, bottom };
}

/** 执行左→右层级思维树布局并生成三次贝塞尔曲线连线。 */
function computeTreeLeftRightLayout(nodes: readonly HierarchyInputNode[]): KnowledgeHierarchyLayoutResult {
  const roots = buildSafeForest(nodes);
  const placed: TreeSubtree[] = [];
  let cursorY = 0;
  for (const root of roots) {
    measureSubtreeHeight(root);
    assignTreeLeftRightCoords({ subtree: root, topY: cursorY, collect: placed });
    cursorY += root.subtreeHeight + TREE_ROOT_GAP_Y;
  }

  const cards = placed.map(toHierarchyCard);
  const edges = buildHierarchyEdges({ parents: placed, mode: 'tree-lr' });
  return { mode: 'tree-lr', cards, edges, bands: [], bounds: computeLayoutBounds({ cards, bands: [] }) };
}

/** 获取金字塔指定深度的中文层级导引带名称及单行最大列数。 */
function getPyramidLayerMeta(depth: number): { readonly label: string; readonly maxPerRow: number } {
  const preset = PYRAMID_LAYER_TITLES[depth];
  let label = `第 ${String(depth + 1)} 层 · 延伸细化`;
  if (preset !== undefined) { label = preset; }
  let maxPerRow = 9;
  if (depth === 0) { maxPerRow = 3; }
  if (depth === 1) { maxPerRow = 5; }
  if (depth === 2) { maxPerRow = 7; }
  return { label, maxPerRow };
}

/** 按深度聚合分层并计算自上而下的金字塔坐标与梯形导引带。 */
function computePyramidLayout(nodes: readonly HierarchyInputNode[]): KnowledgeHierarchyLayoutResult {
  const roots = buildSafeForest(nodes);
  const byDepth = new Map<number, TreeSubtree[]>();
  const parentEdgeList: TreeSubtree[] = [];
  const collectDfs = (sub: TreeSubtree): void => {
    let bucket = byDepth.get(sub.depth);
    if (bucket === undefined) { bucket = []; byDepth.set(sub.depth, bucket); }
    bucket.push(sub);
    parentEdgeList.push(sub);
    for (const child of sub.children) { collectDfs(child); }
  };
  for (const root of roots) { collectDfs(root); }

  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const bands: KnowledgePyramidBand[] = [];
  const placed: TreeSubtree[] = [];
  let cursorY = 0;
  let prevBottomHalfW = 0;

  for (const depth of depths) {
    const layerSubs = byDepth.get(depth) ?? [];
    const { label, maxPerRow } = getPyramidLayerMeta(depth);
    const rowCount = Math.max(1, Math.ceil(layerSubs.length / maxPerRow));
    const perRow = Math.max(1, Math.ceil(layerSubs.length / rowCount));

    let maxRowW = 0;
    for (let r = 0; r < rowCount; r += 1) {
      const sliceLen = layerSubs.slice(r * perRow, (r + 1) * perRow).length;
      const rowW = sliceLen * HIERARCHY_CARD_WIDTH + Math.max(0, sliceLen - 1) * PYRAMID_CARD_GAP_X;
      if (rowW > maxRowW) { maxRowW = rowW; }
    }

    const cardsBlockH = rowCount * HIERARCHY_CARD_HEIGHT + Math.max(0, rowCount - 1) * PYRAMID_ROW_GAP_Y;
    const bandH = PYRAMID_BAND_PAD_TOP + cardsBlockH + PYRAMID_BAND_PAD_BOTTOM;
    const bandTopY = cursorY;
    const bandBottomY = cursorY + bandH;
    let topHalfW = Math.max(196, Math.round(maxRowW / 2) + 46);
    if (depth > 0) { topHalfW = Math.max(topHalfW, prevBottomHalfW + 14); }
    const bottomHalfW = topHalfW + Math.max(54, Math.round(bandH * 0.34));
    prevBottomHalfW = bottomHalfW;

    const pts = `${String(-topHalfW)},${String(bandTopY)} ${String(topHalfW)},${String(bandTopY)} `
      + `${String(bottomHalfW)},${String(bandBottomY)} ${String(-bottomHalfW)},${String(bandBottomY)}`;
    bands.push({
      depth, label, count: layerSubs.length, topY: bandTopY, bottomY: bandBottomY,
      topHalfW, bottomHalfW, points: pts,
    });

    for (let r = 0; r < rowCount; r += 1) {
      const rowItems = layerSubs.slice(r * perRow, (r + 1) * perRow);
      const rowW = rowItems.length * HIERARCHY_CARD_WIDTH + Math.max(0, rowItems.length - 1) * PYRAMID_CARD_GAP_X;
      const startX = -rowW / 2 + HIERARCHY_CARD_WIDTH / 2;
      const rowCenterY = bandTopY + PYRAMID_BAND_PAD_TOP
        + r * (HIERARCHY_CARD_HEIGHT + PYRAMID_ROW_GAP_Y) + HIERARCHY_CARD_HEIGHT / 2;
      for (let c = 0; c < rowItems.length; c += 1) {
        const item = rowItems[c];
        if (item !== undefined) {
          item.x = Math.round(startX + c * (HIERARCHY_CARD_WIDTH + PYRAMID_CARD_GAP_X));
          item.y = Math.round(rowCenterY);
          placed.push(item);
        }
      }
    }
    cursorY = bandBottomY + PYRAMID_BAND_GAP_Y;
  }

  const cards = placed.map(toHierarchyCard);
  const edges = buildHierarchyEdges({ parents: parentEdgeList, mode: 'pyramid' });
  return { mode: 'pyramid', cards, edges, bands, bounds: computeLayoutBounds({ cards, bands }) };
}

/**
 * 按指定结构图形模式（tree-lr 左→右思维树 / pyramid 金字塔）计算层级画布坐标、连线与导引带。
 * 调用方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 * @param input 可见知识节点集合与目标层级图形模式。
 * @returns 层级卡片、贝塞尔连线、梯形导引带与包围盒。
 */
export function computeKnowledgeHierarchyLayout(input: {
  readonly nodes: readonly HierarchyInputNode[];
  readonly mode: 'tree-lr' | 'pyramid';
}): KnowledgeHierarchyLayoutResult {
  if (input.nodes.length === 0) {
    return {
      mode: input.mode,
      cards: [],
      edges: [],
      bands: [],
      bounds: { left: -200, right: 200, top: -120, bottom: 120 },
    };
  }
  if (input.mode === 'pyramid') return computePyramidLayout(input.nodes);

  return computeTreeLeftRightLayout(input.nodes);
}
