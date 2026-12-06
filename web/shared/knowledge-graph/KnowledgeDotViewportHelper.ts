/**
 * 积木 AI Obsidian 点状思考网视口计算、工具提示构造与节点类别元数据辅助模块（归位 web/shared/knowledge-graph/）：
 * 1. 提供真实画布安全中心计算、命中子图框选居中与定点缩放数学工具；
 * 2. 生成工具节点下方短调用摘要与完整悬浮提示文本；
 * 3. 调用方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 */
import type * as mapTypes from '../../types/MapTypes.ts';
import * as dotLayout from './KnowledgeDotLayout.ts';
import type * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';

export const KB_DOT_POS_KEY = 'jimubots.kb-dot.positions.v1';
export const MIN_SCALE = 0.2;
export const MAX_SCALE = 2.2;
export const PRESET_CLEAR_SCALE = 0.6;
const TITLE_ELLIPSIS_LIMIT = 14;
const TOOL_HINT_ELLIPSIS_LIMIT = 16;
const HUD_SAFE_TOP_PX = 82;

/** 知识图谱节点类别中文名映射表。 */
export const TYPE_LABEL_MAP: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀',
  constraint: '强行约束',
  tool: '工具档案',
  topic: '核心主题',
  execution: '执行经验',
};

/** 节点类别下拉选项列表。 */
export const TYPE_OPTIONS = Object.entries(TYPE_LABEL_MAP).map(([value, label]) => ({
  value: value as mapTypes.ThinkingNodeType,
  label,
}));

/** 调用状态简短中文标签映射表（用于工具提示展示）。 */
const INVOCATION_STATUS_LABEL: Readonly<Record<mapTypes.ThinkingCheckStatus, string>> = {
  used: '已调用',
  traversed: '已查阅',
  followed: '已遵循',
  waived: '已豁免',
  pending: '待确认',
};

/** 截断超长圆点标题并保留省略号。 */
export function formatDotShortTitle(input: { readonly title: string }): string {
  const clean = input.title.trim();
  if (clean.length <= TITLE_ELLIPSIS_LIMIT) return clean;

  return `${clean.slice(0, TITLE_ELLIPSIS_LIMIT)}…`;
}

/** 计算画布安全可视区几何中心坐标（扣除左侧悬浮面板与顶部工具栏留白）。 */
export function getVisualCenter(input: {
  readonly width: number;
  readonly height: number;
  readonly safeLeftInsetPx?: number;
}): {
  readonly centerX: number;
  readonly centerY: number;
  readonly availW: number;
  readonly availH: number;
} {
  const safeW = Math.max(320, input.width);
  const safeH = Math.max(260, input.height);
  let leftInset = 0;
  if (input.safeLeftInsetPx !== undefined && Number.isFinite(input.safeLeftInsetPx)) {
    leftInset = Math.max(0, Math.min(Math.round(safeW * 0.45), Math.round(input.safeLeftInsetPx)));
  }
  const availW = Math.max(240, safeW - leftInset);
  const availH = Math.max(200, safeH - HUD_SAFE_TOP_PX - 16);
  return {
    centerX: leftInset + availW / 2,
    centerY: HUD_SAFE_TOP_PX + availH / 2,
    availW,
    availH,
  };
}

/** 筛选当前会话命中的高亮圆点子集（优先 used，其次 traversed）。 */
export function pickSessionHitDots(input: {
  readonly dots: readonly dotLayout.KnowledgeDotNode[];
  readonly activeSessionId: string;
}): readonly dotLayout.KnowledgeDotNode[] {
  if (input.activeSessionId.trim().length === 0) return [];

  const usedDots = input.dots.filter((d) => d.tier === 'used');
  if (usedDots.length > 0) return usedDots;

  return input.dots.filter((d) => d.tier === 'traversed');
}

/** 构建工具圆点下方短调用摘要与完整悬浮提示文本。 */
export function buildDotTooltipAndSub(input: { readonly dot: dotLayout.KnowledgeDotNode }): {
  readonly tooltip: string;
  readonly subLabel: string;
} {
  const { dot } = input;
  let masteryTip = '';
  if (dot.mastery === 'mastered') { masteryTip = ' · ✓ 已掌握·过一眼即可'; }
  if (dot.mastery === 'focus') { masteryTip = ' · ★ 重点精读'; }
  const lines: string[] = [`${dot.title}（${dot.categoryLabel}${masteryTip}）`];
  let subLabel = '';

  if (dot.nodeType === 'tool' && dot.invocations.length > 0) {
    const firstInv = dot.invocations[0] as dotLayout.KnowledgeToolInvocation;
    let firstStep = '本轮调用';
    if (firstInv.orderIndex > 0) { firstStep = `第${String(firstInv.orderIndex)}步`; }
    let firstDesc = INVOCATION_STATUS_LABEL[firstInv.status];
    if (firstInv.note.length > 0) { firstDesc = firstInv.note; }
    const rawSub = `${firstStep}·${firstDesc}`;
    subLabel = rawSub;
    if (rawSub.length > TOOL_HINT_ELLIPSIS_LIMIT) {
      subLabel = `${rawSub.slice(0, TOOL_HINT_ELLIPSIS_LIMIT)}…`;
    }
    for (let idx = 0; idx < dot.invocations.length; idx += 1) {
      const inv = dot.invocations[idx] as dotLayout.KnowledgeToolInvocation;
      let stepTag = `第 ${String(idx + 1)} 次`;
      if (inv.orderIndex > 0) { stepTag = `第 ${String(inv.orderIndex)} 步`; }
      const stLabel = INVOCATION_STATUS_LABEL[inv.status];
      let noteSeg = '';
      if (inv.note.length > 0) { noteSeg = ` · ${inv.note}`; }
      lines.push(`${stepTag} · ${stLabel}${noteSeg}`);
    }
  }

  if (lines.length === 1 && dot.usageNote.length > 0) {
    lines.push(`本会话说明：${dot.usageNote}`);
  }
  if (lines.length === 1 && dot.summary.length > 0) {
    lines.push(dot.summary.slice(0, 90));
  }
  return { tooltip: lines.join('\n'), subLabel };
}

/** 以画布指定像素坐标为中心缩放视口并钳位到 [0.2, 2.2]。 */
export function zoomViewportAt(input: {
  readonly prev: mapTypes.MapViewport;
  readonly nextScale: number;
  readonly ax: number;
  readonly ay: number;
}): mapTypes.MapViewport {
  const safeScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, input.nextScale));
  const ratio = safeScale / input.prev.scale;
  const x = Math.round(input.ax - (input.ax - input.prev.x) * ratio);
  return { x, y: Math.round(input.ay - (input.ay - input.prev.y) * ratio), scale: safeScale };
}

/** 计算将目标圆点集合居中适配画布可视区域中心的目标视口参数。 */
export function computeFitViewport(input: {
  readonly dots: readonly dotLayout.KnowledgeDotNode[];
  readonly width: number;
  readonly height: number;
  readonly safeLeftInsetPx?: number;
  readonly targetScale?: number;
}): mapTypes.MapViewport {
  const geo = getVisualCenter({
    width: input.width,
    height: input.height,
    safeLeftInsetPx: input.safeLeftInsetPx,
  });
  if (input.dots.length === 0) {
    return { x: Math.round(geo.centerX), y: Math.round(geo.centerY), scale: PRESET_CLEAR_SCALE };
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const d of input.dots) {
    minX = Math.min(minX, d.x);
    maxX = Math.max(maxX, d.x);
    minY = Math.min(minY, d.y);
    maxY = Math.max(maxY, d.y);
  }
  const spanX = Math.max(260, maxX - minX + 220);
  const spanY = Math.max(220, maxY - minY + 200);
  const fitScale = Math.min((geo.availW - 80) / spanX, (geo.availH - 80) / spanY);
  let scale = Math.max(MIN_SCALE, Math.min(0.95, fitScale));
  if (input.targetScale !== undefined) {
    scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, input.targetScale));
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return {
    x: Math.round(geo.centerX - cx * scale),
    y: Math.round(geo.centerY - cy * scale),
    scale,
  };
}

/**
 * 计算将左→右思维树或金字塔完整包围盒居中适配画布可视区中心的目标视口参数。
 * 调用方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 * @param input 世界坐标边界、容器宽高、可选左侧悬浮留白与强制倍率。
 * @returns 适配后的 MapViewport 镜头参数。
 */
export function computeBoundsFitViewport(input: {
  readonly bounds: hierarchyLayout.HierarchyWorldBounds;
  readonly width: number;
  readonly height: number;
  readonly safeLeftInsetPx?: number;
  readonly targetScale?: number;
}): mapTypes.MapViewport {
  const geo = getVisualCenter({
    width: input.width,
    height: input.height,
    safeLeftInsetPx: input.safeLeftInsetPx,
  });
  const spanX = Math.max(300, input.bounds.right - input.bounds.left + 96);
  const spanY = Math.max(220, input.bounds.bottom - input.bounds.top + 96);
  const fitScale = Math.min((geo.availW - 48) / spanX, (geo.availH - 48) / spanY);
  let scale = Math.max(MIN_SCALE, Math.min(1.0, fitScale));
  if (input.targetScale !== undefined) {
    scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, input.targetScale));
  }
  const cx = (input.bounds.left + input.bounds.right) / 2;
  const cy = (input.bounds.top + input.bounds.bottom) / 2;
  return {
    x: Math.round(geo.centerX - cx * scale),
    y: Math.round(geo.centerY - cy * scale),
    scale,
  };
}
