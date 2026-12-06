/**
 * 积木 AI Obsidian 点状思考网图谱确定性布局与会话 3 级高亮引擎（归位 web/shared/knowledge-graph/）：
 * 1. 汇总正式知识节点与仅在当前会话关联/被调用过的工具节点（及未建档虚工具），构造成对无向双链；
 * 2. 按主标签环区初始化 + 100 轮斥力/弹簧引力迭代 + 最小圆心间距保护，适配高清居中浏览；
 * 3. 针对当前激活会话计算 3 级亮度（used / traversed / unused）、顺序号与工具本轮调用明细数组。
 */
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as hierarchyLayout from './KnowledgeHierarchyLayout.ts';

const NODE_CATEGORY_FALLBACK: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀',
  constraint: '强行约束',
  tool: '工具档案',
  topic: '核心主题',
  execution: '执行经验',
};

/** 知识图谱圆点对当前激活会话的 3 级高亮状态。 */
export type KnowledgeDotTier = 'used' | 'traversed' | 'unused';

/** 知识图谱无向连线语义类别（显式双链 / 同标签聚簇连线）。 */
export type KnowledgeDotEdgeKind = 'tag' | 'link';

/** 工具节点在当前激活会话内的单次调用明细记录。 */
export interface KnowledgeToolInvocation {
  readonly orderIndex: number;                    /** 会话内步骤顺序号（未指定为 0） */
  readonly status: mapTypes.ThinkingCheckStatus;  /** 本次调用登记状态 */
  readonly usageKind: string;                     /** 用途分类标识 */
  readonly note: string;                          /** 本次如何被调用或参数意图说明 */
  readonly actor: string;                         /** 调用登记执行方 */
  readonly createdAt: number;                     /** 登记毫秒时间戳 */
}

/** 知识节点标签与关联节点数量统计条目。 */
export interface KnowledgeTagStat {
  readonly tag: string;    /** 归一化标签名称 */
  readonly count: number;  /** 包含该标签的圆点数量 */
}

/** 布局完成后的单个知识库或工具圆点描述。 */
export interface KnowledgeDotNode {
  readonly id: string;                                    /** 节点唯一 ID（tg_... 或 vtool::名称） */
  readonly parentId: string;                              /** 父节点 ID（根节点为空串） */
  readonly nodeType: mapTypes.ThinkingNodeType;           /** 节点语义类别 */
  readonly categoryLabel: string;                         /** 展示分类名称 */
  readonly title: string;                                 /** 节点标题 */
  readonly summary: string;                               /** 节点正文摘要或工具说明 */
  readonly tags: readonly string[];                       /** 语义标签列表 */
  readonly primaryTag: string;                            /** 主聚类标签 */
  readonly mastery: hierarchyLayout.KnowledgeMasteryLevel; /** 掌握度标识级别 */
  readonly mandatory: boolean;                            /** 是否强行约束 */
  readonly sortOrder: number;                             /** 同级排序权重 */
  readonly createdAt: number;                             /** 创建毫秒时间戳 */
  readonly updatedAt: number;                             /** 更新毫秒时间戳 */
  readonly links: readonly string[];                      /** 显式双向关联节点 ID 列表 */
  readonly sessionIds: readonly string[];                 /** 历史关联会话 ID 列表 */
  readonly toolName: string;                              /** 对应工具目录名称 */
  readonly isVirtualTool: boolean;                        /** 是否为未建档虚拟工具节点 */
  readonly x: number;                                     /** 世界横坐标 */
  readonly y: number;                                     /** 世界纵坐标 */
  readonly tier: KnowledgeDotTier;                        /** 当前会话 3 级高亮状态 */
  readonly orderIndex: number;                            /** 会话内命中顺序号（1,2,3...） */
  readonly usageNote: string;                             /** 本会话用法启发或弃用原因说明 */
  readonly invocations: readonly KnowledgeToolInvocation[]; /** 本会话调用明细数组 */
}

/** 知识图谱中的无向去重连线数据。 */
export interface KnowledgeDotEdge {
  readonly id: string;                   /** 连线唯一标识 */
  readonly source: string;               /** 端点 A 节点 ID */
  readonly target: string;               /** 端点 B 节点 ID */
  readonly kind: KnowledgeDotEdgeKind;   /** 连线语义（link 双链 / tag 标签连线） */
}

/** 命中知识节点单步序列数据。 */
export interface KnowledgeUsageStep {
  readonly nodeId: string;                       /** 目标圆点 ID */
  readonly title: string;                        /** 圆点展示标题 */
  readonly nodeType: mapTypes.ThinkingNodeType;  /** 节点类别 */
  readonly orderIndex: number;                   /** 顺序号（1, 2, 3...） */
  readonly usageNote: string;                    /** 用法或启发简短说明 */
}

/** 知识库星网布局计算输出结果。 */
export interface KnowledgeDotLayoutResult {
  readonly dots: readonly KnowledgeDotNode[];           /** 全部可渲染知识圆点 */
  readonly edges: readonly KnowledgeDotEdge[];          /** 全部无向双链与标签连线 */
  readonly allTags: readonly string[];                  /** 去重标签列表 */
  readonly tagStats: readonly KnowledgeTagStat[];       /** 按频次降序排列的标签统计列表 */
  readonly usedSequence: readonly KnowledgeUsageStep[]; /** 1 -> 2 -> 3 命中芯片序列 */
}

interface SimPt { readonly id: string; readonly primaryTag: string; x: number; y: number; dx: number; dy: number }
const FORCE_ITERS = 100; const REPULSE_RANGE = 270; const REPULSE_K = 92_000;
const MIN_DOT_DIST_X = 186; const MIN_DOT_DIST_Y = 92; const MAX_STEP_PX = 16;

/** 向分组桶追加元素。 */
function pushBucket<T>(input: { readonly map: Map<string, T[]>; readonly key: string; readonly item: T }): void {
  const arr = input.map.get(input.key);
  if (arr !== undefined) { arr.push(input.item); }
  if (arr === undefined) { input.map.set(input.key, [input.item]); }
}

/** 按步骤顺序号升序比较两条检查记录（未标序号者排在后面按创建时间排序）。 */
function compareCheckByOrder(a: mapTypes.ThinkingCheckItem, b: mapTypes.ThinkingCheckItem): number {
  let aOrder = Number.MAX_SAFE_INTEGER;
  if (a.orderIndex > 0) { aOrder = a.orderIndex; }
  let bOrder = Number.MAX_SAFE_INTEGER;
  if (b.orderIndex > 0) { bOrder = b.orderIndex; }
  if (aOrder !== bOrder) return aOrder - bOrder;

  return a.createdAt - b.createdAt;
}

/** 收集单个节点（含其关联工具名虚拟 ID）在当前会话中的检查与调用记录。 */
function collectDotSessionChecks(input: {
  readonly dotId: string;
  readonly toolName: string;
  readonly checksByNode: ReadonlyMap<string, readonly mapTypes.ThinkingCheckItem[]>;
}): readonly mapTypes.ThinkingCheckItem[] {
  const result: mapTypes.ThinkingCheckItem[] = [];
  const seenIds = new Set<string>();
  const directList = input.checksByNode.get(input.dotId);
  if (directList !== undefined) {
    for (const chk of directList) {
      if (!seenIds.has(chk.id)) {
        seenIds.add(chk.id);
        result.push(chk);
      }
    }
  }
  const cleanTool = input.toolName.trim();
  if (cleanTool.length > 0) {
    const candidateKeys = [`vtool::${cleanTool}`, cleanTool];
    for (const key of candidateKeys) {
      if (key === input.dotId) { continue; }
      const extraList = input.checksByNode.get(key);
      if (extraList === undefined) { continue; }
      for (const chk of extraList) {
        if (!seenIds.has(chk.id)) {
          seenIds.add(chk.id);
          result.push(chk);
        }
      }
    }
  }
  result.sort(compareCheckByOrder);
  return result;
}

/** 登记无向去重连线（link 优先于 tag）。 */
function addEdge(input: {
  readonly edgeMap: Map<string, KnowledgeDotEdge>; readonly validIds: ReadonlySet<string>;
  readonly a: string; readonly b: string; readonly kind: KnowledgeDotEdgeKind;
}): void {
  if (input.a === input.b || !input.validIds.has(input.a) || !input.validIds.has(input.b)) return;

  let first = input.a; let second = input.b;
  if (second < first) { first = input.b; second = input.a; }
  const key = `${first}::${second}`;
  const old = input.edgeMap.get(key);
  if (old !== undefined && old.kind === 'link') return;

  if (old === undefined || input.kind === 'link') {
    input.edgeMap.set(key, { id: `kb-${input.kind}::${key}`, source: first, target: second, kind: input.kind });
  }
}

/** 按主标签环区初始化并执行 100 轮温和斥力/弹簧引力与最小间距保护。 */
function runStarLayout(input: { readonly pts: readonly SimPt[]; readonly edges: readonly KnowledgeDotEdge[] }): void {
  const groups = new Map<string, SimPt[]>();
  for (const pt of input.pts) { pushBucket({ map: groups, key: pt.primaryTag, item: pt }); }
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  const ringR = Math.max(240, keys.length * 76);
  for (let g = 0; g < keys.length; g += 1) {
    const members = groups.get(keys[g] as string) as SimPt[];
    const gAng = -Math.PI / 2 + (g / Math.max(1, keys.length)) * 2 * Math.PI;
    let cx = 0; let cy = 0; if (keys.length > 1) { cx = Math.cos(gAng) * ringR; cy = Math.sin(gAng) * ringR; }
    const subR = Math.max(76, Math.sqrt(members.length) * 54);
    for (let m = 0; m < members.length; m += 1) {
      const p = members[m] as SimPt;
      const mAng = -Math.PI / 2 + (m / Math.max(1, members.length)) * 2 * Math.PI + g * 0.35;
      let offR = subR; if (members.length === 1) { offR = 0; }
      p.x = cx + Math.cos(mAng) * offR; p.y = cy + Math.sin(mAng) * offR;
    }
  }
  const byId = new Map<string, SimPt>(input.pts.map((p) => [p.id, p]));
  for (let r = 0; r < FORCE_ITERS; r += 1) {
    for (const p of input.pts) { p.dx = -p.x * 0.012; p.dy = -p.y * 0.012; }
    for (let i = 0; i < input.pts.length; i += 1) {
      const a = input.pts[i] as SimPt;
      for (let j = i + 1; j < input.pts.length; j += 1) {
        const b = input.pts[j] as SimPt;
        let dx = b.x - a.x; let dy = b.y - a.y; let dist = Math.hypot(dx, dy);
        if (dist < 0.01) { dx = Math.cos((i + j + 1) * 2.39996); dy = Math.sin((i + j + 1) * 2.39996); dist = 1; }
        if (dist < REPULSE_RANGE) {
          const f = (REPULSE_K / Math.max(dist * dist, 900)) / dist;
          a.dx -= dx * f; a.dy -= dy * f; b.dx += dx * f; b.dy += dy * f;
        }
      }
    }
    for (const edge of input.edges) {
      const a = byId.get(edge.source); const b = byId.get(edge.target);
      if (a === undefined || b === undefined) { continue; }
      const dx = b.x - a.x; const dy = b.y - a.y; const dist = Math.hypot(dx, dy);
      if (dist < 0.01) { continue; }
      let ideal = 155; let k = 0.022; if (edge.kind === 'link') { ideal = 130; k = 0.06; }
      const pull = ((dist - ideal) * k) / dist;
      a.dx += dx * pull; a.dy += dy * pull; b.dx -= dx * pull; b.dy -= dy * pull;
    }
    for (const p of input.pts) {
      const mag = Math.hypot(p.dx, p.dy);
      if (mag > 0.01) { const s = Math.min(mag, MAX_STEP_PX) / mag; p.x += p.dx * s; p.y += p.dy * s; }
    }
  }
  for (let pass = 0; pass < 14; pass += 1) {
    for (let i = 0; i < input.pts.length; i += 1) {
      const a = input.pts[i] as SimPt;
      for (let j = i + 1; j < input.pts.length; j += 1) {
        const b = input.pts[j] as SimPt;
        let dx = b.x - a.x; let dy = b.y - a.y;
        if (Math.hypot(dx, dy) < 0.01) { dx = 18; dy = 9; }
        const nx = dx / MIN_DOT_DIST_X; const ny = dy / MIN_DOT_DIST_Y;
        const eDist = Math.hypot(nx, ny);
        if (eDist < 1) {
          const factor = (1 - eDist) * 0.54 / Math.max(eDist, 0.05);
          const pushX = nx * factor * MIN_DOT_DIST_X;
          const pushY = ny * factor * MIN_DOT_DIST_Y;
          a.x -= pushX; a.y -= pushY; b.x += pushX; b.y += pushY;
        }
      }
    }
  }
}

/** 解析单个圆点在当前会话下的 3 级高亮、显式序号与用法备注。 */
function resolveSessionTier(input: {
  readonly sessionIds: readonly string[]; readonly activeSessionId: string;
  readonly nodeChecks: readonly mapTypes.ThinkingCheckItem[];
}): { readonly tier: KnowledgeDotTier; readonly explicitOrder: number; readonly usageNote: string } {
  if (input.activeSessionId.length === 0) { return { tier: 'unused', explicitOrder: 0, usageNote: '' }; }
  const used = input.nodeChecks.filter((c) => c.status === 'used' || c.status === 'followed');
  if (used.length > 0 || input.sessionIds.includes(input.activeSessionId)) {
    let explicitOrder = 0; let usageNote = '';
    for (const c of used) {
      if (c.orderIndex > 0 && (explicitOrder === 0 || c.orderIndex < explicitOrder)) { explicitOrder = c.orderIndex; }
      if (c.note.trim().length > 0 && usageNote.length === 0) { usageNote = c.note.trim(); }
    }
    return { tier: 'used', explicitOrder, usageNote };
  }
  const traversed = input.nodeChecks.filter((c) => c.status === 'traversed' || c.status === 'waived');
  if (traversed.length > 0) {
    let usageNote = '';
    for (const c of traversed) {
      if (c.note.trim().length > 0 && usageNote.length === 0) {
        usageNote = c.note.trim();
      }
    }
    return { tier: 'traversed', explicitOrder: 0, usageNote };
  }
  return { tier: 'unused', explicitOrder: 0, usageNote: '' };
}

/**
 * 计算 Obsidian 点状思考网图谱的确定性星网坐标、无向双链边与会话 3 级高亮序列。
 * 选中具体会话时，工具类节点仅保留与当前会话存在关联或调用台账记录的条目，并提取 invocations 明细。
 * @param input 正式知识节点、工具目录、台账、激活会话与手动拖拽坐标。
 * @returns 圆点坐标、无向边、标签统计与命中顺序集合。
 */
export function computeKnowledgeDotLayout(input: {
  readonly thinkingNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly tools: readonly types.ToolCatalogEntry[];
  readonly checks: readonly mapTypes.ThinkingCheckItem[];
  readonly activeSessionId: string;
  readonly savedPositions: Readonly<Record<string, mapTypes.MapPosition>>;
}): KnowledgeDotLayoutResult {
  // ==================== 1. 预索引当前会话调用台账并筛选关联工具与知识节点 ====================
  const hasActiveSession = input.activeSessionId.trim().length > 0;
  const checksByNode = new Map<string, mapTypes.ThinkingCheckItem[]>();
  for (const chk of input.checks) {
    if (hasActiveSession && chk.sessionId === input.activeSessionId) {
      pushBucket({ map: checksByNode, key: chk.nodeId, item: chk });
    }
  }

  const documentedTools = new Set<string>();
  const rawList: Array<
    Omit<KnowledgeDotNode, 'x' | 'y' | 'tier' | 'orderIndex' | 'usageNote' | 'invocations'>
  > = [];
  const sortedNodes = [...input.thinkingNodes].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    return a.id.localeCompare(b.id);
  });

  for (const n of sortedNodes) {
    if (n.toolName.trim().length > 0) { documentedTools.add(n.toolName.trim()); }
    if (n.nodeType === 'tool' && n.title.trim().length > 0) { documentedTools.add(n.title.trim()); }

    if (hasActiveSession && n.nodeType === 'tool') {
      const nodeChecks = collectDotSessionChecks({
        dotId: n.id, toolName: n.toolName, checksByNode,
      });
      const linkedInSession = n.sessionIds.includes(input.activeSessionId);
      if (!linkedInSession && nodeChecks.length === 0) {
        continue;
      }
    }

    const tags = formatUtils.normalizeTagList({ raw: n.tags });
    let primaryTag = '未分类'; if (n.nodeType === 'tool') { primaryTag = '工具'; }
    if (tags[0] !== undefined && tags[0].length > 0) { primaryTag = tags[0]; }
    let categoryLabel = NODE_CATEGORY_FALLBACK[n.nodeType];
    if (typeof n.category === 'string' && n.category.trim().length > 0) {
      categoryLabel = n.category.trim();
    }
    rawList.push({
      id: n.id, parentId: n.parentId.trim(), nodeType: n.nodeType, categoryLabel,
      title: n.title.trim(), summary: n.summary.trim(), tags, primaryTag,
      mastery: hierarchyLayout.resolveKnowledgeMastery({ tags }),
      mandatory: n.mandatory, sortOrder: n.sortOrder, createdAt: n.createdAt, updatedAt: n.updatedAt,
      links: n.links, sessionIds: n.sessionIds, toolName: n.toolName.trim(), isVirtualTool: false,
    });
  }

  for (const tool of input.tools) {
    const name = tool.name.trim();
    if (name.length === 0 || documentedTools.has(name)) { continue; }
    const vId = `vtool::${name}`;
    const vChecks = checksByNode.get(vId);
    const plainChecks = checksByNode.get(name);
    const hasToolChecks = (vChecks !== undefined && vChecks.length > 0)
      || (plainChecks !== undefined && plainChecks.length > 0);
    if (hasActiveSession && !hasToolChecks) {
      continue;
    }
    const vTags = formatUtils.normalizeTagList({ raw: ['工具', tool.owner] });
    rawList.push({
      id: vId, parentId: '', nodeType: 'tool', categoryLabel: '工具档案',
      title: name, summary: tool.description.trim(),
      tags: vTags, primaryTag: '工具',
      mastery: hierarchyLayout.resolveKnowledgeMastery({ tags: vTags }),
      mandatory: false, sortOrder: 999, createdAt: 0, updatedAt: 0,
      links: [], sessionIds: [], toolName: name, isVirtualTool: true,
    });
  }

  // ==================== 2. 构造无向双链边、标签聚类连线与标签频次统计 ====================
  const validIds = new Set<string>(rawList.map((d) => d.id));
  const edgeMap = new Map<string, KnowledgeDotEdge>();
  for (const n of sortedNodes) {
    for (const lid of n.links) { addEdge({ edgeMap, validIds, a: n.id, b: lid, kind: 'link' }); }
    if (n.parentId.trim().length > 0) { addEdge({ edgeMap, validIds, a: n.id, b: n.parentId.trim(), kind: 'link' }); }
  }
  const tagCounts = new Map<string, number>(); const dotsByTag = new Map<string, string[]>();
  for (const dot of rawList) {
    for (const tag of dot.tags) {
      let cnt = 1; const prev = tagCounts.get(tag); if (prev !== undefined) { cnt = prev + 1; }
      tagCounts.set(tag, cnt);
      if (tag !== '工具' && tag !== '未分类') { pushBucket({ map: dotsByTag, key: tag, item: dot.id }); }
    }
  }
  for (const b of dotsByTag.values()) {
    for (let i = 1; i < b.length; i += 1) {
      addEdge({ edgeMap, validIds, a: b[i - 1] as string, b: b[i] as string, kind: 'tag' });
    }
  }
  const allTags = [...tagCounts.keys()].sort((a, b) => {
    const diff = (tagCounts.get(b) as number) - (tagCounts.get(a) as number);
    if (diff !== 0) return diff;

    return a.localeCompare(b);
  });
  const tagStats: KnowledgeTagStat[] = allTags.map((tag) => {
    let count = 0;
    const rawCount = tagCounts.get(tag);
    if (rawCount !== undefined) { count = rawCount; }
    return { tag, count };
  });
  const edges = [...edgeMap.values()];

  // ==================== 3. 执行星网布局迭代与会话 3 级高亮、调用明细计算 ====================
  const pts: SimPt[] = rawList.map((d) => ({ id: d.id, primaryTag: d.primaryTag, x: 0, y: 0, dx: 0, dy: 0 }));
  runStarLayout({ pts, edges });

  const reserved = new Set<number>();
  const resolvedChecksList = rawList.map((dot) => collectDotSessionChecks({
    dotId: dot.id, toolName: dot.toolName, checksByNode,
  }));
  const tierInfos = rawList.map((dot, idx) => {
    const nodeChecks = resolvedChecksList[idx] as readonly mapTypes.ThinkingCheckItem[];
    const info = resolveSessionTier({ sessionIds: dot.sessionIds, activeSessionId: input.activeSessionId, nodeChecks });
    if (info.tier === 'used' && info.explicitOrder > 0) { reserved.add(info.explicitOrder); }
    return info;
  });

  let autoCursor = 1; const usedSequence: KnowledgeUsageStep[] = [];
  const dots = rawList.map((dot, idx) => {
    const nodeChecks = resolvedChecksList[idx] as readonly mapTypes.ThinkingCheckItem[];
    const tierInfo = tierInfos[idx] as { tier: KnowledgeDotTier; explicitOrder: number; usageNote: string };
    let finalOrder = 0;
    if (tierInfo.tier === 'used') {
      finalOrder = tierInfo.explicitOrder;
      if (finalOrder === 0) {
        while (reserved.has(autoCursor)) { autoCursor += 1; }
        finalOrder = autoCursor; reserved.add(autoCursor); autoCursor += 1;
      }
      usedSequence.push({
        nodeId: dot.id, title: dot.title, nodeType: dot.nodeType, orderIndex: finalOrder, usageNote: tierInfo.usageNote,
      });
    }
    const invocations: KnowledgeToolInvocation[] = nodeChecks.map((chk) => ({
      orderIndex: chk.orderIndex,
      status: chk.status,
      usageKind: chk.usageKind,
      note: chk.note.trim(),
      actor: chk.actor,
      createdAt: chk.createdAt,
    }));
    const simPt = pts[idx] as SimPt; let x = Math.round(simPt.x); let y = Math.round(simPt.y);
    const saved = input.savedPositions[dot.id];
    if (saved !== undefined && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      x = Math.round(saved.x); y = Math.round(saved.y);
    }
    return {
      ...dot, x, y, tier: tierInfo.tier, orderIndex: finalOrder, usageNote: tierInfo.usageNote, invocations,
    };
  });
  usedSequence.sort((a, b) => a.orderIndex - b.orderIndex);
  return { dots, edges, allTags, tagStats, usedSequence };
}
