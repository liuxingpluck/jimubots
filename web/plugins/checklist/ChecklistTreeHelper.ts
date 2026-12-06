/**
 * 积木 AI 「工作清单 / 工作台」父子树形结构与筛选祖先保留纯函数模块（ChecklistTreeHelper）：
 * 1. 基于 items[].parentId 构建支持任意多级嵌套的工作清单树，自动断开环路并将孤儿 parentId 优雅升为根项；
 * 2. 精确计算每个父任务的直属及全后代子任务完成进度（subtaskTotal / subtaskDone / directTotal / directDone）；
 * 3. 在关键词、标签交集或状态筛选命中子任务时，自动向上保留其完整祖先链以清晰定位树形上下文；
 * 4. 调用方：ChecklistBoard.tsx、ChecklistDetailPane.tsx、ChecklistSubtaskSection.tsx。
 */
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as helpers from './ChecklistHelpers.ts';

/** 环路与超深祖先回溯保护上限。 */
const MAX_TREE_DEPTH_GUARD = 64;

/** 单个父任务关联的子任务完成进度统计结构。 */
export interface ChecklistSubtaskStats {
  /** 直属直接子任务总数。 */
  readonly directTotal: number;
  /** 直属直接子任务已完成数。 */
  readonly directDone: number;
  /** 全部后代子任务总数（含直属与深层嵌套子任务）。 */
  readonly subtaskTotal: number;
  /** 全部后代子任务已完成数。 */
  readonly subtaskDone: number;
}

/** 工作清单中间树形卡片流单行渲染元数据。 */
export interface ChecklistTreeRow {
  /** 对应的工作清单任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
  /** 当前树节点深度（根任务为 0）。 */
  readonly depth: number;
  /** 是否存在有效父任务。 */
  readonly hasParent: boolean;
  /** 当前节点下是否存在可见子任务。 */
  readonly hasChildren: boolean;
  /** 当前父节点是否处于折叠收起态。 */
  readonly isCollapsed: boolean;
  /** 在当前同级可见兄弟中是否为最后一个节点（用于绘制 ┘ / ├ 引导线）。 */
  readonly isLastChild: boolean;
  /** 各祖先层级竖线延续标志数组（true 表示该层继续向下绘制竖向连接线）。 */
  readonly guideContinues: readonly boolean[];
  /** 当前任务的子任务统计（基于全量树计算，不受部分折叠影响）。 */
  readonly stats: ChecklistSubtaskStats;
  /** 该任务自身是否直接命中当前筛选条件（false 表示仅为子任务命中的上下文祖先）。 */
  readonly isDirectMatch: boolean;
}

/** 空白子任务统计常量。 */
const EMPTY_STATS: ChecklistSubtaskStats = {
  directTotal: 0,
  directDone: 0,
  subtaskTotal: 0,
  subtaskDone: 0,
};

/**
 * 构建带环路检测的安全「子任务 ID -> 父任务 ID」映射（孤儿与自引用自动忽略以升为根项）。
 * @param items 全量工作清单任务数组。
 * @returns 无环的父任务索引映射表与按 ID 索引字典。
 */
function buildSafeParentMap(items: readonly checklistTypes.ChecklistItem[]): {
  /** 任务主键到任务对象的查找表。 */
  readonly itemById: ReadonlyMap<string, checklistTypes.ChecklistItem>;
  /** 任务主键到原始数组下标的排序表。 */
  readonly orderById: ReadonlyMap<string, number>;
  /** 无环且存在的「子 ID -> 父 ID」映射表。 */
  readonly parentById: ReadonlyMap<string, string>;
} {
  const itemById = new Map<string, checklistTypes.ChecklistItem>();
  const orderById = new Map<string, number>();

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (item !== undefined && item.id.length > 0) {
      itemById.set(item.id, item);
      orderById.set(item.id, idx);
    }
  }

  const candidateParent = new Map<string, string>();
  for (const item of items) {
    if (item.id.length === 0 || item.parentId === null) {
      continue;
    }
    const cleanParent = item.parentId.trim();
    if (cleanParent.length === 0 || cleanParent === item.id || !itemById.has(cleanParent)) {
      continue;
    }
    candidateParent.set(item.id, cleanParent);
  }

  // 逐节点沿着父链探测，若发现环路则将当前节点的父指针断开以优雅升为根项。
  const safeParentById = new Map<string, string>();
  for (const item of items) {
    const firstParent = candidateParent.get(item.id);
    if (firstParent === undefined) {
      continue;
    }
    const seen = new Set<string>([item.id]);
    let cursor: string | undefined = firstParent;
    let hasCycle = false;
    let steps = 0;
    while (cursor !== undefined && steps < MAX_TREE_DEPTH_GUARD) {
      steps += 1;
      if (seen.has(cursor)) {
        hasCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = candidateParent.get(cursor);
    }
    if (!hasCycle) {
      safeParentById.set(item.id, firstParent);
    }
  }

  return { itemById, orderById, parentById: safeParentById };
}

/**
 * 递归统计全量树中每个父任务的直属与后代子任务进度。
 * @param input 全量任务、有效父子映射及下标排序表。
 * @returns 每个任务 ID 对应的子任务进度统计表。
 */
export function computeChecklistStatsMap(input: {
  /** 全量任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 安全父级映射表（可选，未传时自动构建）。 */
  readonly parentById?: ReadonlyMap<string, string>;
}): ReadonlyMap<string, ChecklistSubtaskStats> {
  let parentMap = input.parentById;
  if (parentMap === undefined) {
    parentMap = buildSafeParentMap(input.items).parentById;
  }

  const childrenById = new Map<string, checklistTypes.ChecklistItem[]>();
  for (const item of input.items) {
    const pId = parentMap.get(item.id);
    if (pId === undefined) {
      continue;
    }
    let bucket = childrenById.get(pId);
    if (bucket === undefined) {
      bucket = [];
      childrenById.set(pId, bucket);
    }
    bucket.push(item);
  }

  const cache = new Map<string, ChecklistSubtaskStats>();
  const visiting = new Set<string>();

  const computeForId = (targetId: string): ChecklistSubtaskStats => {
    const cached = cache.get(targetId);
    if (cached !== undefined) return cached;
    if (visiting.has(targetId)) return EMPTY_STATS;

    visiting.add(targetId);
    const kids = childrenById.get(targetId);
    if (kids === undefined || kids.length === 0) {
      visiting.delete(targetId);
      cache.set(targetId, EMPTY_STATS);
      return EMPTY_STATS;
    }

    let directDone = 0;
    let subtaskTotal = 0;
    let subtaskDone = 0;
    for (const kid of kids) {
      if (kid.done) {
        directDone += 1;
        subtaskDone += 1;
      }
      subtaskTotal += 1;

      const subStats = computeForId(kid.id);
      subtaskTotal += subStats.subtaskTotal;
      subtaskDone += subStats.subtaskDone;
    }

    const stats: ChecklistSubtaskStats = {
      directTotal: kids.length,
      directDone,
      subtaskTotal,
      subtaskDone,
    };
    visiting.delete(targetId);
    cache.set(targetId, stats);
    return stats;
  };

  for (const item of input.items) {
    computeForId(item.id);
  }
  return cache;
}

/**
 * 构建工作清单树形扁平渲染行列表：
 * 1. 按状态/标签/关键词筛选命中节点，若子节点命中则自动保留其完整祖先链上下文；
 * 2. 展开态遵循 collapsedIds（激活关键词或标签筛选时自动展开命中路径以防漏看）；
 * 3. 输出深度、引导竖线与进度统计元数据。
 * 调用方：web/plugins/checklist/ChecklistBoard.tsx。
 * @param input 全量任务列表、筛选条件与折叠节点集合。
 * @returns 扁平化 DFS 树形渲染行数组。
 */
export function buildChecklistTreeRows(input: {
  /** 全量任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前状态筛选条件。 */
  readonly statusFilter: checklistTypes.ChecklistStatusFilter;
  /** 已选中的标签数组。 */
  readonly selectedTags: readonly string[];
  /** 多标签组合筛选逻辑（默认 'and'）。 */
  readonly tagMatchMode?: 'and' | 'or';
  /** 当前关键词搜索文本。 */
  readonly searchKeyword: string;
  /** 当前被手动折叠收起的父任务 ID 集合。 */
  readonly collapsedIds: ReadonlySet<string>;
}): readonly ChecklistTreeRow[] {
  if (input.items.length === 0) return [];

  //==========================================================
  //  1. 建立无环父子映射与全量树的子任务进度统计表
  //==========================================================
  const { orderById, parentById } = buildSafeParentMap(input.items);
  const statsById = computeChecklistStatsMap({ items: input.items, parentById });

  //==========================================================
  //  2. 执行筛选并沿 parentById 向上自动保留命中子任务的全部祖先链
  //==========================================================
  const directMatches = helpers.filterChecklistItems({
    items: input.items,
    statusFilter: input.statusFilter,
    selectedTags: input.selectedTags,
    tagMatchMode: input.tagMatchMode,
    searchKeyword: input.searchKeyword,
  });
  if (directMatches.length === 0) return [];

  const directMatchIds = new Set<string>(directMatches.map((item) => item.id));
  const keptIds = new Set<string>();
  for (const hit of directMatches) {
    let cursor: string | undefined = hit.id;
    let steps = 0;
    while (cursor !== undefined && steps < MAX_TREE_DEPTH_GUARD) {
      steps += 1;
      if (keptIds.has(cursor)) {
        break;
      }
      keptIds.add(cursor);
      cursor = parentById.get(cursor);
    }
  }

  //==========================================================
  //  3. 组装可见根节点与同级有序子节点桶并深度优先展开渲染行
  //==========================================================
  const visibleChildren = new Map<string, checklistTypes.ChecklistItem[]>();
  const visibleRoots: checklistTypes.ChecklistItem[] = [];

  for (const item of input.items) {
    if (!keptIds.has(item.id)) {
      continue;
    }
    const pId = parentById.get(item.id);
    if (pId !== undefined && keptIds.has(pId)) {
      let bucket = visibleChildren.get(pId);
      if (bucket === undefined) {
        bucket = [];
        visibleChildren.set(pId, bucket);
      }
      bucket.push(item);
      continue;
    }
    visibleRoots.push(item);
  }

  const compareOrder = (a: checklistTypes.ChecklistItem, b: checklistTypes.ChecklistItem): number => {
    const idxA = orderById.get(a.id);
    const idxB = orderById.get(b.id);
    if (idxA !== undefined && idxB !== undefined) return idxA - idxB;

    return 0;
  };
  visibleRoots.sort(compareOrder);
  for (const kids of visibleChildren.values()) {
    kids.sort(compareOrder);
  }

  const forceExpandMatches =
    input.searchKeyword.trim().length > 0 || input.selectedTags.length > 0;
  const rows: ChecklistTreeRow[] = [];
  const visited = new Set<string>();

  const visit = (args: {
    /** 当前遍历任务节点。 */
    readonly cur: checklistTypes.ChecklistItem;
    /** 当前嵌套层级深度。 */
    readonly depth: number;
    /** 是否挂接在父节点下。 */
    readonly hasParent: boolean;
    /** 是否为父节点下最后一条兄弟。 */
    readonly isLastChild: boolean;
    /** 各祖先层竖线延续标记。 */
    readonly guideContinues: readonly boolean[];
  }): void => {
    if (visited.has(args.cur.id)) return;

    visited.add(args.cur.id);
    const kids = visibleChildren.get(args.cur.id);
    const hasChildren = kids !== undefined && kids.length > 0;
    const isCollapsed = hasChildren && !forceExpandMatches && input.collapsedIds.has(args.cur.id);

    let stats = statsById.get(args.cur.id);
    if (stats === undefined) {
      stats = EMPTY_STATS;
    }

    rows.push({
      item: args.cur,
      depth: args.depth,
      hasParent: args.hasParent,
      hasChildren,
      isCollapsed,
      isLastChild: args.isLastChild,
      guideContinues: args.guideContinues,
      stats,
      isDirectMatch: directMatchIds.has(args.cur.id),
    });

    if (!hasChildren || isCollapsed || kids === undefined) return;

    let nextGuides = args.guideContinues;
    if (args.depth > 0) {
      nextGuides = [...args.guideContinues, !args.isLastChild];
    }
    for (let idx = 0; idx < kids.length; idx += 1) {
      const child = kids[idx];
      if (child !== undefined) {
        visit({
          cur: child,
          depth: args.depth + 1,
          hasParent: true,
          isLastChild: idx === kids.length - 1,
          guideContinues: nextGuides,
        });
      }
    }
  };

  for (let idx = 0; idx < visibleRoots.length; idx += 1) {
    const rootItem = visibleRoots[idx];
    if (rootItem !== undefined) {
      visit({
        cur: rootItem,
        depth: 0,
        hasParent: false,
        isLastChild: idx === visibleRoots.length - 1,
        guideContinues: [],
      });
    }
  }

  return rows;
}

/**
 * 提取目标任务从顶层根任务到直接父任务的有序祖先链（供详情面板面包屑跳转使用）。
 * 调用方：web/plugins/checklist/ChecklistSubtaskSection.tsx、ChecklistDetailPane.tsx。
 * @param input 全量任务数组与目标任务 ID。
 * @returns 由远及近排列的祖先任务列表（不包含目标任务自身）。
 */
export function getChecklistAncestors(input: {
  /** 全量任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 目标任务唯一标识。 */
  readonly targetId: string;
}): readonly checklistTypes.ChecklistItem[] {
  const { itemById, parentById } = buildSafeParentMap(input.items);
  const chain: checklistTypes.ChecklistItem[] = [];
  const seen = new Set<string>([input.targetId]);

  let cursor = parentById.get(input.targetId);
  let steps = 0;
  while (cursor !== undefined && steps < MAX_TREE_DEPTH_GUARD) {
    steps += 1;
    if (seen.has(cursor)) {
      break;
    }
    seen.add(cursor);
    const parentItem = itemById.get(cursor);
    if (parentItem === undefined) {
      break;
    }
    chain.push(parentItem);
    cursor = parentById.get(cursor);
  }
  chain.reverse();
  return chain;
}
