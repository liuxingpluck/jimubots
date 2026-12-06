/**
 * 积木 AI 独立手机端「工作清单」真实父子树形结构构建辅助模块：
 * 1. 基于 parentId 构造任意层级父子树，自动识别并拆解成环保护，孤儿任务安全退化为根任务；
 * 2. 统计每个父任务的直属与全量后代进度（subtaskTotal / subtaskDone）；
 * 3. 状态/多标签/关键词筛选命中子任务时自动保留祖先链上下文；
 * 4. 调用方：MobileChecklistView.tsx、MobileChecklistDetailPage.tsx。
 */
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as helpers from './ChecklistHelpers.ts';

/** 手机端树形缩进引导线的视觉最大深度上限（防止 390px 窄屏深层嵌套压扁卡片）。 */
const MAX_VISUAL_GUIDE_DEPTH = 4;

/** 单条任务的子任务进度计数统计结构。 */
export interface ChecklistSubtaskStats {
  /** 直接子任务总数量。 */
  readonly directTotal: number;
  /** 直接子任务已完成数量。 */
  readonly directDone: number;
  /** 含孙任务在内的全部后代子任务总数量。 */
  readonly subtaskTotal: number;
  /** 含孙任务在内的全部后代子任务已完成数量。 */
  readonly subtaskDone: number;
}

/** 手机端树形清单单行渲染数据载体。 */
export interface ChecklistTreeRow {
  /** 对应的工作清单任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
  /** 树层级深度（根任务为 0）。 */
  readonly depth: number;
  /** 是否挂载在可见父任务下。 */
  readonly hasParent: boolean;
  /** 直接父任务标题（孤儿或根任务为空串）。 */
  readonly parentTitle: string;
  /** 在同级兄弟节点中是否为最后一个。 */
  readonly isLastChild: boolean;
  /** 祖先各级是否仍有后续兄弟（true 表示需绘制竖向延续线）。 */
  readonly guideContinues: readonly boolean[];
  /** 当前展示树下是否拥有可见子任务（可折叠展开）。 */
  readonly hasChildren: boolean;
  /** 全量树中该任务下属全部后代子任务总数。 */
  readonly subtaskTotal: number;
  /** 全量树中该任务下属全部后代子任务已完成数。 */
  readonly subtaskDone: number;
  /** 当前是否处于折叠隐藏子任务状态。 */
  readonly isCollapsed: boolean;
  /** 当前行是否因后代命中筛选条件而作为父链上下文保留展示。 */
  readonly isContextOnly: boolean;
}

/**
 * 构建无环有效父任务映射与父到子列表索引（孤儿自动退化为根任务）。
 * @param items 全量工作清单任务数组。
 * @returns 任务索引表、无环父级映射及子节点分组表。
 */
function buildValidatedTreeGraph(items: readonly checklistTypes.ChecklistItem[]): {
  readonly itemById: ReadonlyMap<string, checklistTypes.ChecklistItem>;
  readonly validParentById: ReadonlyMap<string, string>;
  readonly childrenByParent: ReadonlyMap<string, readonly checklistTypes.ChecklistItem[]>;
} {
  const itemById = new Map<string, checklistTypes.ChecklistItem>();
  for (const item of items) {
    if (item.id.trim().length > 0) {
      itemById.set(item.id, item);
    }
  }

  const rawParentById = new Map<string, string>();
  for (const item of items) {
    if (item.parentId !== null) {
      const cleanParent = item.parentId.trim();
      if (cleanParent.length > 0 && cleanParent !== item.id && itemById.has(cleanParent)) {
        rawParentById.set(item.id, cleanParent);
      }
    }
  }

  //==========================================================
  //  1. 断环保护：逐节点沿父链上溯，若成环则断开当前边退化为根任务
  //==========================================================
  const validParentById = new Map<string, string>();
  for (const item of items) {
    const firstParent = rawParentById.get(item.id);
    if (firstParent === undefined) {
      continue;
    }
    const seen = new Set<string>([item.id]);
    let cursor: string | undefined = firstParent;
    let hasCycle = false;
    while (cursor !== undefined) {
      if (seen.has(cursor)) {
        hasCycle = true;
        break;
      }
      seen.add(cursor);
      cursor = rawParentById.get(cursor);
    }
    if (!hasCycle) {
      validParentById.set(item.id, firstParent);
    }
  }

  //==========================================================
  //  2. 按原列表顺序聚合每个父任务下的直属子任务数组
  //==========================================================
  const childrenByParent = new Map<string, checklistTypes.ChecklistItem[]>();
  for (const item of items) {
    const pId = validParentById.get(item.id);
    if (pId === undefined) {
      continue;
    }
    let list = childrenByParent.get(pId);
    if (list === undefined) {
      list = [];
      childrenByParent.set(pId, list);
    }
    list.push(item);
  }

  return { itemById, validParentById, childrenByParent };
}

/**
 * 统计每个任务节点的直属与全量后代子任务完成进度。
 * 调用方：MobileChecklistView.tsx 及本模块。
 * @param input 全量工作清单任务数组。
 * @returns 任务 ID 到子任务进度统计的映射表。
 */
export function buildChecklistStatsMap(input: {
  /** 全量工作清单任务数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
}): ReadonlyMap<string, ChecklistSubtaskStats> {
  const { itemById, childrenByParent } = buildValidatedTreeGraph(input.items);
  const statsMap = new Map<string, ChecklistSubtaskStats>();
  const visiting = new Set<string>();

  const computeStats = (itemId: string): ChecklistSubtaskStats => {
    const cached = statsMap.get(itemId);
    if (cached !== undefined) return cached;

    if (visiting.has(itemId)) {
      return { directTotal: 0, directDone: 0, subtaskTotal: 0, subtaskDone: 0 };
    }

    visiting.add(itemId);
    const kids = childrenByParent.get(itemId);
    let directTotal = 0;
    let directDone = 0;
    let subtaskTotal = 0;
    let subtaskDone = 0;

    if (kids !== undefined) {
      for (const kid of kids) {
        directTotal += 1;
        subtaskTotal += 1;
        if (kid.done) {
          directDone += 1;
          subtaskDone += 1;
        }
        const kidStats = computeStats(kid.id);
        subtaskTotal += kidStats.subtaskTotal;
        subtaskDone += kidStats.subtaskDone;
      }
    }

    visiting.delete(itemId);
    const computed: ChecklistSubtaskStats = {
      directTotal,
      directDone,
      subtaskTotal,
      subtaskDone,
    };
    statsMap.set(itemId, computed);
    return computed;
  };

  for (const itemId of itemById.keys()) {
    computeStats(itemId);
  }
  return statsMap;
}

/**
 * 构建指定任务从顶层祖先到直接父任务的有序面包屑链（含防环保护）。
 * 调用方：web-mobile/views/checklist/MobileChecklistDetailPage.tsx。
 * @param input 全量任务列表与当前详情任务 ID。
 * @returns 由远及近排列的祖先任务数组（不包含当前任务本身）。
 */
export function buildChecklistAncestorChain(input: {
  /** 全量工作清单任务数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前查看的任务唯一 ID。 */
  readonly itemId: string;
}): readonly checklistTypes.ChecklistItem[] {
  const { itemById, validParentById } = buildValidatedTreeGraph(input.items);
  const chain: checklistTypes.ChecklistItem[] = [];
  const visited = new Set<string>([input.itemId]);

  let cursor = validParentById.get(input.itemId);
  while (cursor !== undefined) {
    if (visited.has(cursor)) {
      break;
    }
    visited.add(cursor);
    const parentObj = itemById.get(cursor);
    if (parentObj === undefined) {
      break;
    }
    chain.push(parentObj);
    cursor = validParentById.get(cursor);
  }
  chain.reverse();
  return chain;
}

/**
 * 基于真实父子层级、筛选条件与折叠状态生成手机端树形渲染行序列。
 * 调用方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param input 全量任务、状态/标签/搜索筛选及当前折叠父节点集合。
 * @returns 可直接按序渲染的扁平树形行数组。
 */
export function buildChecklistTreeRows(input: {
  /** 全量工作清单任务数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 状态筛选枚举值。 */
  readonly statusFilter: checklistTypes.ChecklistStatusFilter;
  /** 当前激活的多标签交集数组。 */
  readonly selectedTags: readonly string[];
  /** 当前实时搜索关键词。 */
  readonly searchKeyword: string;
  /** 用户手动折叠隐藏子任务的父节点 ID 集合。 */
  readonly collapsedIds: ReadonlySet<string>;
}): readonly ChecklistTreeRow[] {
  if (input.items.length === 0) return [];

  //==========================================================
  //  1. 校验父子图谱、计算全量进度并提取命中任务的完整祖先链
  //==========================================================
  const { itemById, validParentById } = buildValidatedTreeGraph(input.items);
  const statsMap = buildChecklistStatsMap({ items: input.items });
  const directMatches = helpers.filterChecklistItems({
    items: input.items,
    statusFilter: input.statusFilter,
    selectedTags: input.selectedTags,
    searchKeyword: input.searchKeyword,
  });

  const directMatchIds = new Set<string>(directMatches.map((item) => item.id));
  const keptIds = new Set<string>();
  for (const matched of directMatches) {
    let cursor: string | undefined = matched.id;
    let guard = 0;
    while (cursor !== undefined && guard < 40) {
      guard += 1;
      if (keptIds.has(cursor)) {
        break;
      }
      keptIds.add(cursor);
      cursor = validParentById.get(cursor);
    }
  }
  if (keptIds.size === 0) return [];

  //==========================================================
  //  2. 构建可见树结构并保留列表自然排列顺序
  //==========================================================
  const visibleRoots: checklistTypes.ChecklistItem[] = [];
  const visibleChildrenByParent = new Map<string, checklistTypes.ChecklistItem[]>();

  for (const item of input.items) {
    if (!keptIds.has(item.id)) {
      continue;
    }
    const pId = validParentById.get(item.id);
    if (pId !== undefined && keptIds.has(pId)) {
      let bucket = visibleChildrenByParent.get(pId);
      if (bucket === undefined) {
        bucket = [];
        visibleChildrenByParent.set(pId, bucket);
      }
      bucket.push(item);
      continue;
    }
    visibleRoots.push(item);
  }

  //==========================================================
  //  3. 先序遍历输出带层级引导线、折叠态与统计数据的扁平树行
  //==========================================================
  const forceExpand = input.selectedTags.length > 0 || input.searchKeyword.trim().length > 0;
  const rows: ChecklistTreeRow[] = [];
  const visited = new Set<string>();

  const visit = (args: {
    readonly item: checklistTypes.ChecklistItem;
    readonly depth: number;
    readonly hasParent: boolean;
    readonly isLastChild: boolean;
    readonly guideContinues: readonly boolean[];
  }): void => {
    if (visited.has(args.item.id)) return;

    visited.add(args.item.id);
    const visibleKids = visibleChildrenByParent.get(args.item.id);
    let hasChildren = false;
    if (visibleKids !== undefined && visibleKids.length > 0) {
      hasChildren = true;
    }

    const stats = statsMap.get(args.item.id);
    let subtaskTotal = 0;
    let subtaskDone = 0;
    if (stats !== undefined) {
      subtaskTotal = stats.subtaskTotal;
      subtaskDone = stats.subtaskDone;
    }

    let parentTitle = '';
    const pId = validParentById.get(args.item.id);
    if (pId !== undefined) {
      const parentObj = itemById.get(pId);
      if (parentObj !== undefined) {
        parentTitle = parentObj.title;
      }
    }

    const isCollapsed = !forceExpand && input.collapsedIds.has(args.item.id) && hasChildren;
    let cappedGuides = args.guideContinues;
    if (cappedGuides.length >= MAX_VISUAL_GUIDE_DEPTH) {
      cappedGuides = cappedGuides.slice(0, MAX_VISUAL_GUIDE_DEPTH - 1);
    }

    rows.push({
      item: args.item,
      depth: args.depth,
      hasParent: args.hasParent,
      parentTitle,
      isLastChild: args.isLastChild,
      guideContinues: cappedGuides,
      hasChildren,
      subtaskTotal,
      subtaskDone,
      isCollapsed,
      isContextOnly: !directMatchIds.has(args.item.id),
    });

    if (isCollapsed || visibleKids === undefined || visibleKids.length === 0) return;

    let nextGuides = args.guideContinues;
    if (args.depth > 0 && nextGuides.length < MAX_VISUAL_GUIDE_DEPTH - 1) {
      nextGuides = [...args.guideContinues, !args.isLastChild];
    }

    for (let idx = 0; idx < visibleKids.length; idx += 1) {
      const kid = visibleKids[idx];
      if (kid !== undefined) {
        visit({
          item: kid,
          depth: args.depth + 1,
          hasParent: true,
          isLastChild: idx === visibleKids.length - 1,
          guideContinues: nextGuides,
        });
      }
    }
  };

  for (let idx = 0; idx < visibleRoots.length; idx += 1) {
    const rootItem = visibleRoots[idx];
    if (rootItem !== undefined) {
      visit({
        item: rootItem,
        depth: 0,
        hasParent: false,
        isLastChild: idx === visibleRoots.length - 1,
        guideContinues: [],
      });
    }
  }

  return rows;
}
