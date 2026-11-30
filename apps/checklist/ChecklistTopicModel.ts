/**
 * 积木清单主题块聚合与聚焦作用域纯逻辑模块（ChecklistTopicModel）：
 * 零 React / JSX / DOM 依赖，供 TopicBlocksView、App 与自动化单测共用。
 * - 支持两种兼容分组模式：`root_and_custom`（自定义标签主题块 + 顶层任务树主题块 + 零散事项防爆卡桶）与 `by_tag`（按标签聚合）；
 * - 精准统计总任务、待办、AI 正在弄（未过期 claim）、待拍板（decision.status === 'pending'）、已完成与完成进度百分比；
 * - 提供 `getTopicScopeItemIds(topic, items)`，确保进入单个主题块后左侧树严格限定在该主题作用域内。
 */
import * as viewStateMod from './ChecklistViewState.ts';
import type {
  FilterableChecklistItem,
  SavedVirtualView,
} from './ChecklistViewState.ts';

/** 顶层清单布局视图模式（主题块总览 / 传统树形清单）。 */
export type ChecklistLayoutMode = 'topics' | 'tree';

/** 主题块总览分组模式（默认按主题树与自定义标签 / 按全量标签）。 */
export type TopicGroupingMode = 'root_and_custom' | 'by_tag';

/** 主题块来源类型标识。 */
export type TopicBlockKind = 'custom_tag' | 'root_tree' | 'tag_facet' | 'standalone_bucket';

/** 主题块强调色枚举（在 4 套内置主题下均保持温和耐看）。 */
export type TopicAccentColor = 'blue' | 'violet' | 'emerald' | 'amber' | 'rose' | 'cyan';

/** 可选主题强调色有序列表（供配色选择器与确定性着色使用）。 */
export const TOPIC_ACCENT_COLORS: readonly TopicAccentColor[] = [
  'blue',
  'violet',
  'emerald',
  'amber',
  'rose',
  'cyan',
];

/** 合法主题强调色集合。 */
const VALID_ACCENT_COLOR_SET: ReadonlySet<string> = new Set(TOPIC_ACCENT_COLORS);

/** 零散事项防爆卡聚合桶固定主题 ID。 */
export const STANDALONE_TOPIC_BUCKET_ID = 'bucket:standalone';

/** 零散事项防爆卡聚合桶标题（按主题树模式）。 */
export const STANDALONE_TOPIC_BUCKET_TITLE = '未归类 / 零散事项';

/** 未打标签事项聚合桶标题（按标签模式）。 */
export const UNTAGGED_TOPIC_BUCKET_TITLE = '未打标签事项';

/** 默认主题块下拉预览最大展示任务数。 */
export const DEFAULT_TOPIC_PREVIEW_LIMIT = 5;

/** 供主题模型读取的最小决策状态契约。 */
export interface TopicDecisionSummary {
  readonly status: 'pending' | 'resolved'; /** 当前决策状态（待拍板 / 已拍板） */
}

/** 供主题聚合模型读取的清单项最小结构契约（兼容 App.tsx 的 ChecklistItem）。 */
export interface TopicChecklistItem extends FilterableChecklistItem {
  readonly sortOrder?: number;               /** 可选固有排序号（升序） */
  readonly decision?: TopicDecisionSummary;  /** 可选统一决策拍板状态 */
}

/** 持久化自定义标签主题块配置（与 SavedVirtualView 100% 兼容）。 */
export interface ChecklistTopicConfig extends SavedVirtualView {
  readonly tags: readonly string[];          /** 匹配标签列表（AND 逻辑，去前导 #） */
  readonly color?: TopicAccentColor;         /** 可选主题卡片强调色 */
}

/** 主题块下拉展开的单条任务预览项。 */
export interface TopicPreviewTask {
  readonly id: string;                       /** 任务主键 ID */
  readonly title: string;                    /** 任务标题 */
  readonly done: boolean;                    /** 是否已完成 */
  readonly isClaimed: boolean;               /** 当前是否有有效 AI 占坑锁 */
  readonly claimAgent?: string;              /** 有效占坑 AI 名称 */
  readonly hasPendingDecision: boolean;      /** 是否存在待拍板决策 */
  readonly updatedAt: number;                /** 最近更新毫秒时间戳 */
}

/** 单个主题块卡片聚合结果。 */
export interface TopicBlockSummary {
  readonly id: string;                            /** 唯一主题块 ID（custom:/root:/tag:/bucket:） */
  readonly kind: TopicBlockKind;                  /** 主题块来源类型 */
  readonly title: string;                         /** 主题展示标题 */
  readonly tags: readonly string[];               /** 规范化关联标签列表 */
  readonly color: TopicAccentColor;               /** 卡片强调色 */
  readonly rootItemId?: string;                   /** 顶层树主题对应的根任务 ID */
  readonly savedViewId?: string;                  /** 自定义标签主题对应的 SavedVirtualView ID */
  readonly searchQuery?: string;                  /** 自定义视图附加关键词（如有） */
  readonly totalCount: number;                    /** 归属总任务数 */
  readonly todoCount: number;                     /** 待办未完成任务数 */
  readonly activeClaimCount: number;              /** AI 正在弄（有效占坑锁）任务数 */
  readonly pendingDecisionCount: number;          /** 待拍板任务数 */
  readonly doneCount: number;                     /** 已完成任务数 */
  readonly progressPct: number;                   /** 完成进度百分比（0~100 整数） */
  readonly previewTasks: readonly TopicPreviewTask[]; /** 下拉预览任务列表（最多 5 条） */
  readonly itemIds: readonly string[];            /** 主题核心归属任务 ID 列表 */
  readonly latestUpdatedAt: number;               /** 主题内最新活跃时间戳 */
  readonly canEditTags: boolean;                  /** 是否支持在卡片/聚焦条内直接编辑标签 */
}

/** 主题块总览顶部统计条汇总数据。 */
export interface TopicOverviewStats {
  readonly topicCount: number;                    /** 当前可见主题块总数 */
  readonly totalItems: number;                    /** 全量清单任务总数 */
  readonly todoCount: number;                     /** 全量待办未完成数 */
  readonly activeClaimCount: number;              /** 全量 AI 正在弄任务数 */
  readonly pendingDecisionCount: number;          /** 全量待拍板任务数 */
  readonly doneCount: number;                     /** 全量已完成任务数 */
}

/** 构建主题块列表的输入参数。 */
export interface BuildTopicBlocksInput {
  readonly items: readonly TopicChecklistItem[];                          /** 全量清单任务列表 */
  readonly customTopics?: readonly (SavedVirtualView | ChecklistTopicConfig)[]; /** 可选自定义标签主题/常用视图列表 */
  readonly groupingMode?: TopicGroupingMode;                              /** 分组模式（默认 root_and_custom） */
  readonly nowMs: number;                                                 /** 当前毫秒时间戳（用于校验 claim 租约） */
  readonly searchQuery?: string;                                          /** 可选主题总览过滤关键词 */
  readonly maxPreviewTasks?: number;                                      /** 可选下拉预览条数上限（默认 5） */
}

/**
 * 将任意标签列表规范化并按大小写无关去重（保留首次出现的大小写形态）。
 * @param rawTags 原始标签数组。
 * @returns 清理去重后的标签数组。
 */
export function normalizeUniqueTopicTags(rawTags: readonly string[] | undefined): string[] {
  if (rawTags === undefined || rawTags.length === 0) return [];

  const result: string[] = [];
  const seenLower = new Set<string>();
  for (const rawTag of rawTags) {
    const cleaned = viewStateMod.normalizeChecklistTag(rawTag);
    if (cleaned.length === 0) continue;

    const lowerKey = cleaned.toLowerCase();
    if (seenLower.has(lowerKey)) continue;

    seenLower.add(lowerKey);
    result.push(cleaned);
  }
  return result;
}

/**
 * 解析并规整主题强调色；若未提供或非法，则依据种子字符串做确定性映射。
 * @param seed 确定性着色种子（如主题 ID 或标题）。
 * @param preferredColor 可选显式指定颜色。
 * @returns 合法的 TopicAccentColor。
 */
export function resolveTopicAccentColor(
  seed: string,
  preferredColor?: string,
): TopicAccentColor {
  if (preferredColor !== undefined && VALID_ACCENT_COLOR_SET.has(preferredColor)) {
    return preferredColor as TopicAccentColor;
  }

  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  const colorIndex = hash % TOPIC_ACCENT_COLORS.length;
  return TOPIC_ACCENT_COLORS[colorIndex] ?? 'blue';
}

/**
 * 判断清单项是否处于待拍板决策状态。
 * @param item 清单项记录。
 * @returns 是否待拍板。
 */
export function isPendingDecisionItem(item: TopicChecklistItem): boolean {
  return item.decision?.status === 'pending';
}

/**
 * 判断单条清单项是否包含目标标签列表中的全部标签（忽略前导 `#` 与大小写）。
 * @param itemTags 任务标签列表。
 * @param requiredTags 必选标签列表（AND）。
 * @returns 是否全部命中。
 */
function itemMatchesAllTags(
  itemTags: readonly string[],
  requiredTags: readonly string[],
): boolean {
  if (requiredTags.length === 0) return false;

  const itemLowerSet = new Set<string>();
  for (const rawTag of itemTags) {
    const cleaned = viewStateMod.normalizeChecklistTag(rawTag).toLowerCase();
    if (cleaned.length > 0) {
      itemLowerSet.add(cleaned);
    }
  }
  for (const requiredTag of requiredTags) {
    const targetLower = viewStateMod.normalizeChecklistTag(requiredTag).toLowerCase();
    if (targetLower.length === 0 || !itemLowerSet.has(targetLower)) {
      return false;
    }
  }
  return true;
}

/**
 * 检测某个节点的父指针链是否存在环路，防止异常脏数据引发死循环。
 * @param startRecord 起点任务记录。
 * @param itemById 全量任务索引映射。
 * @returns 是否存在环路。
 */
function hasParentCycle(
  startRecord: TopicChecklistItem,
  itemById: ReadonlyMap<string, TopicChecklistItem>,
): boolean {
  const visitedIds = new Set<string>([startRecord.id]);
  let cursorParentId = startRecord.parentId ?? null;
  while (cursorParentId !== null && cursorParentId.length > 0) {
    if (visitedIds.has(cursorParentId)) return true;

    visitedIds.add(cursorParentId);
    const parentRecord = itemById.get(cursorParentId);
    if (parentRecord === undefined) return false;

    cursorParentId = parentRecord.parentId ?? null;
  }
  return false;
}

/**
 * 内部父子层级图构建结果。
 */
interface TopicTreeGraph {
  readonly itemById: ReadonlyMap<string, TopicChecklistItem>;             /** ID -> 清单项映射 */
  readonly rootItems: readonly TopicChecklistItem[];                      /** 全部有效顶级根任务列表 */
  readonly childrenByParent: ReadonlyMap<string, readonly TopicChecklistItem[]>; /** 父 ID -> 直接子任务映射 */
}

/**
 * 构建带防环与孤儿归顶保护的父子层级图。
 * @param items 全量任务列表。
 * @returns 规范化父子层级图。
 */
function buildTopicTreeGraph(items: readonly TopicChecklistItem[]): TopicTreeGraph {
  const itemById = new Map<string, TopicChecklistItem>();
  for (const record of items) {
    itemById.set(record.id, record);
  }

  const rootItems: TopicChecklistItem[] = [];
  const childrenByParent = new Map<string, TopicChecklistItem[]>();
  for (const record of items) {
    const rawParentId = record.parentId ?? null;
    const hasValidParent = rawParentId !== null
      && rawParentId.length > 0
      && rawParentId !== record.id
      && itemById.has(rawParentId)
      && !hasParentCycle(record, itemById);

    if (!hasValidParent) {
      rootItems.push(record);
      continue;
    }

    const bucket = childrenByParent.get(rawParentId);
    if (bucket !== undefined) {
      bucket.push(record);
      continue;
    }
    childrenByParent.set(rawParentId, [record]);
  }

  return {
    itemById,
    rootItems,
    childrenByParent,
  };
}

/**
 * 收集指定节点及其全部子孙任务（含节点自身，按层级前序遍历）。
 * @param rootId 起点任务 ID。
 * @param graph 父子层级图。
 * @returns 子树内全部任务列表。
 */
function collectSubtreeItems(
  rootId: string,
  graph: TopicTreeGraph,
): TopicChecklistItem[] {
  const rootRecord = graph.itemById.get(rootId);
  if (rootRecord === undefined) return [];

  const collected: TopicChecklistItem[] = [];
  const visited = new Set<string>();
  const stack: TopicChecklistItem[] = [rootRecord];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || visited.has(current.id)) continue;

    visited.add(current.id);
    collected.push(current);
    const directChildren = graph.childrenByParent.get(current.id);
    if (directChildren !== undefined && directChildren.length > 0) {
      for (let idx = directChildren.length - 1; idx >= 0; idx -= 1) {
        const child = directChildren[idx];
        if (child !== undefined && !visited.has(child.id)) {
          stack.push(child);
        }
      }
    }
  }
  return collected;
}

/**
 * 按行动优先级（待拍板 → AI 正在弄 → 未完成待办 → 最近活跃）挑出最多 `maxPreview` 条预览任务。
 * 若为顶层树主题且存在子任务，优先展示子任务而非根标题自身，确保下拉即见可执行项。
 * @param memberItems 主题归属任务集合。
 * @param nowMs 当前毫秒时间戳。
 * @param maxPreview 预览上限条数。
 * @param rootItemId 可选根任务 ID（用于在有子任务时降权根标题）。
 * @returns 排序截断后的预览任务列表。
 */
function buildTopicPreviewTasks(
  memberItems: readonly TopicChecklistItem[],
  nowMs: number,
  maxPreview: number,
  rootItemId?: string,
): TopicPreviewTask[] {
  if (memberItems.length === 0 || maxPreview <= 0) return [];

  const hasChildItems = rootItemId !== undefined
    && memberItems.some((item) => item.id !== rootItemId);

  let candidatePool = memberItems;
  if (hasChildItems) {
    const childOnly = memberItems.filter((item) => item.id !== rootItemId);
    const activeChildren = childOnly.filter((item) => !item.done);
    if (activeChildren.length > 0) {
      candidatePool = activeChildren;
    } else {
      candidatePool = childOnly;
    }
  } else {
    const activeItems = memberItems.filter((item) => !item.done);
    if (activeItems.length > 0) {
      candidatePool = activeItems;
    }
  }

  const scored = candidatePool.map((item) => {
    const isClaimed = viewStateMod.isActiveItemClaim(item.claim, nowMs);
    const hasPendingDecision = isPendingDecisionItem(item);
    let priorityRank = 4;
    if (!item.done && hasPendingDecision) {
      priorityRank = 0;
    } else if (!item.done && isClaimed) {
      priorityRank = 1;
    } else if (!item.done) {
      priorityRank = 2;
    } else if (hasPendingDecision) {
      priorityRank = 3;
    }
    return {
      item,
      isClaimed,
      hasPendingDecision,
      priorityRank,
    };
  });

  scored.sort((left, right) => {
    if (left.priorityRank !== right.priorityRank) {
      return left.priorityRank - right.priorityRank;
    }
    if (left.item.updatedAt !== right.item.updatedAt) {
      return right.item.updatedAt - left.item.updatedAt;
    }
    const leftOrder = left.item.sortOrder ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = right.item.sortOrder ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }
    return left.item.title.localeCompare(right.item.title, 'zh-CN');
  });

  const previews: TopicPreviewTask[] = [];
  for (const entry of scored.slice(0, maxPreview)) {
    previews.push({
      id: entry.item.id,
      title: entry.item.title,
      done: entry.item.done,
      isClaimed: entry.isClaimed,
      claimAgent: entry.isClaimed ? entry.item.claim?.agent : undefined,
      hasPendingDecision: entry.hasPendingDecision,
      updatedAt: entry.item.updatedAt,
    });
  }
  return previews;
}

/** 构造单个 TopicBlockSummary 的聚合入参。 */
interface CreateTopicBlockParams {
  readonly id: string;
  readonly kind: TopicBlockKind;
  readonly title: string;
  readonly tags: readonly string[];
  readonly color: TopicAccentColor;
  readonly memberItems: readonly TopicChecklistItem[];
  readonly nowMs: number;
  readonly maxPreview: number;
  readonly canEditTags: boolean;
  readonly rootItemId?: string;
  readonly savedViewId?: string;
  readonly searchQuery?: string;
}

/**
 * 根据归属任务集合统计各项指标并生成标准 `TopicBlockSummary`。
 * @param params 主题元信息与成员任务列表。
 * @returns 主题块汇总对象。
 */
function createTopicBlockSummary(params: CreateTopicBlockParams): TopicBlockSummary {
  let todoCount = 0;
  let doneCount = 0;
  let activeClaimCount = 0;
  let pendingDecisionCount = 0;
  let latestUpdatedAt = 0;
  const itemIds: string[] = [];

  for (const item of params.memberItems) {
    itemIds.push(item.id);
    if (item.done) {
      doneCount += 1;
    } else {
      todoCount += 1;
    }
    if (viewStateMod.isActiveItemClaim(item.claim, params.nowMs)) {
      activeClaimCount += 1;
    }
    if (isPendingDecisionItem(item)) {
      pendingDecisionCount += 1;
    }
    if (item.updatedAt > latestUpdatedAt) {
      latestUpdatedAt = item.updatedAt;
    }
  }

  const totalCount = params.memberItems.length;
  let progressPct = 0;
  if (totalCount > 0) {
    progressPct = Math.round((doneCount / totalCount) * 100);
  }

  return {
    id: params.id,
    kind: params.kind,
    title: params.title,
    tags: params.tags,
    color: params.color,
    rootItemId: params.rootItemId,
    savedViewId: params.savedViewId,
    searchQuery: params.searchQuery,
    totalCount,
    todoCount,
    activeClaimCount,
    pendingDecisionCount,
    doneCount,
    progressPct,
    previewTasks: buildTopicPreviewTasks(
      params.memberItems,
      params.nowMs,
      params.maxPreview,
      params.rootItemId,
    ),
    itemIds,
    latestUpdatedAt,
    canEditTags: params.canEditTags,
  };
}

/**
 * 判断自定义标签主题是否匹配指定任务（支持多标签 AND + 可选关键词检索）。
 * @param item 清单项记录。
 * @param requiredTags 规范化后的必选标签列表。
 * @param queryTokens 拆分后的小写搜索词数组。
 * @param searchIndex 预计算全文索引。
 * @returns 是否命中。
 */
function matchesCustomTopicItem(
  item: TopicChecklistItem,
  requiredTags: readonly string[],
  queryTokens: readonly string[],
  searchIndex: ReadonlyMap<string, string>,
): boolean {
  if (requiredTags.length > 0 && !itemMatchesAllTags(item.tags, requiredTags)) {
    return false;
  }
  if (requiredTags.length === 0 && queryTokens.length === 0) {
    return false;
  }
  if (queryTokens.length === 0) return true;

  const haystack = searchIndex.get(item.id) ?? item.title.toLowerCase();
  for (const token of queryTokens) {
    if (!haystack.includes(token)) return false;
  }
  return true;
}

/**
 * 依据当前主题搜索词判断主题块是否应保留展示（匹配主题标题、标签或成员任务标题）。
 * @param block 主题块摘要。
 * @param queryTokens 拆分后的小写过滤词。
 * @param itemById 全量任务索引。
 * @returns 是否命中过滤词。
 */
function matchesTopicOverviewQuery(
  block: TopicBlockSummary,
  queryTokens: readonly string[],
  itemById: ReadonlyMap<string, TopicChecklistItem>,
): boolean {
  if (queryTokens.length === 0) return true;

  const haystackParts: string[] = [block.title];
  for (const tag of block.tags) {
    haystackParts.push(tag, `#${tag}`);
  }
  for (const itemId of block.itemIds) {
    const member = itemById.get(itemId);
    if (member !== undefined) {
      haystackParts.push(member.title);
    }
  }
  const combined = haystackParts.join('\n').toLowerCase();
  for (const token of queryTokens) {
    if (!combined.includes(token)) return false;
  }
  return true;
}

/**
 * 对主题块列表执行温和稳定的默认排序：
 * 1. 防爆卡零散桶始终沉底，避免压过正式主题；
 * 2. 有待拍板或 AI 正在弄的活跃主题适度靠前，其余按未完成数降序与最近活跃降序排列。
 * @param blocks 待排序主题块数组。
 * @returns 排序后的新数组。
 */
function sortTopicBlocks(blocks: readonly TopicBlockSummary[]): TopicBlockSummary[] {
  const sorted = [...blocks];
  sorted.sort((left, right) => {
    const leftIsBucket = left.kind === 'standalone_bucket';
    const rightIsBucket = right.kind === 'standalone_bucket';
    if (leftIsBucket !== rightIsBucket) {
      return leftIsBucket ? 1 : -1;
    }

    const leftHot = left.pendingDecisionCount > 0 || left.activeClaimCount > 0;
    const rightHot = right.pendingDecisionCount > 0 || right.activeClaimCount > 0;
    if (leftHot !== rightHot) {
      return leftHot ? -1 : 1;
    }

    if (left.todoCount !== right.todoCount) {
      return right.todoCount - left.todoCount;
    }
    if (left.totalCount !== right.totalCount) {
      return right.totalCount - left.totalCount;
    }
    if (left.latestUpdatedAt !== right.latestUpdatedAt) {
      return right.latestUpdatedAt - left.latestUpdatedAt;
    }
    return left.title.localeCompare(right.title, 'zh-CN');
  });
  return sorted;
}

/**
 * 构建主题块总览卡片列表（支持 `root_and_custom` 与 `by_tag` 两种兼容模式）。
 * - `root_and_custom`：
 *   1) 自定义标签主题块（兼容 SavedVirtualView，含可编辑名称、标签与配色）；
 *   2) 顶层任务树主题块（有子任务，或带显式标签且未被自定义主题覆盖的顶级根任务，聚合整棵子树）；
 *   3) 防爆卡兜底桶「未归类 / 零散事项」（收纳 0 子任务且未被自定义主题覆盖的零散顶级任务）。
 * - `by_tag`：按全量标签频次聚合生成标签主题块，未打标签任务统一收纳至「未打标签事项」桶。
 * @param input 主题构建输入参数。
 * @returns 排序与过滤后的主题块摘要列表。
 */
export function buildTopicBlocks(input: BuildTopicBlocksInput): TopicBlockSummary[] {
  const groupingMode: TopicGroupingMode = input.groupingMode ?? 'root_and_custom';
  const maxPreview = input.maxPreviewTasks ?? DEFAULT_TOPIC_PREVIEW_LIMIT;
  const graph = buildTopicTreeGraph(input.items);
  const searchIndex = viewStateMod.buildChecklistSearchIndex(input.items);
  const overviewTokens = viewStateMod.splitSearchTokens((input.searchQuery ?? '').trim().toLowerCase());

  const blocks: TopicBlockSummary[] = [];

  if (groupingMode === 'by_tag') {
    const facets = viewStateMod.computeTagFacets(input.items);
    const itemsByLowerTag = new Map<string, TopicChecklistItem[]>();
    const untaggedItems: TopicChecklistItem[] = [];

    //M C8 + C9：单遍按大小写无关键聚合任务与标签，避免 `AI` / `ai` 重复建卡并消除 O(F*N*T) 重复建集。
    for (const item of input.items) {
      const uniqueItemTags = normalizeUniqueTopicTags(item.tags);
      if (uniqueItemTags.length === 0) {
        untaggedItems.push(item);
        continue;
      }
      for (const cleanTag of uniqueItemTags) {
        const lowerKey = cleanTag.toLowerCase();
        const bucket = itemsByLowerTag.get(lowerKey);
        if (bucket !== undefined) {
          bucket.push(item);
          continue;
        }
        itemsByLowerTag.set(lowerKey, [item]);
      }
    }

    const seenLowerFacetKeys = new Set<string>();
    for (const facet of facets) {
      const lowerKey = viewStateMod.normalizeChecklistTag(facet.tag).toLowerCase();
      if (lowerKey.length === 0 || seenLowerFacetKeys.has(lowerKey)) {
        continue;
      }
      seenLowerFacetKeys.add(lowerKey);
      const matchedItems = itemsByLowerTag.get(lowerKey) ?? [];
      const blockId = `tag:${facet.tag}`;
      blocks.push(
        createTopicBlockSummary({
          id: blockId,
          kind: 'tag_facet',
          title: `#${facet.tag}`,
          tags: [facet.tag],
          color: resolveTopicAccentColor(blockId),
          memberItems: matchedItems,
          nowMs: input.nowMs,
          maxPreview,
          canEditTags: false,
        }),
      );
    }

    if (untaggedItems.length > 0) {
      blocks.push(
        createTopicBlockSummary({
          id: STANDALONE_TOPIC_BUCKET_ID,
          kind: 'standalone_bucket',
          title: UNTAGGED_TOPIC_BUCKET_TITLE,
          tags: [],
          color: 'amber',
          memberItems: untaggedItems,
          nowMs: input.nowMs,
          maxPreview,
          canEditTags: false,
        }),
      );
    }
  } else {
    const coveredByCustomIds = new Set<string>();
    const customTopics = input.customTopics ?? [];
    for (const customView of customTopics) {
      const normalizedTags = normalizeUniqueTopicTags(customView.tags);
      const trimmedViewQuery = (customView.searchQuery ?? '').trim();
      if (normalizedTags.length === 0 && trimmedViewQuery.length === 0) {
        continue;
      }

      const viewTokens = viewStateMod.splitSearchTokens(trimmedViewQuery.toLowerCase());
      const matchedItems: TopicChecklistItem[] = [];
      for (const item of input.items) {
        if (matchesCustomTopicItem(item, normalizedTags, viewTokens, searchIndex)) {
          matchedItems.push(item);
          coveredByCustomIds.add(item.id);
        }
      }

      const blockId = `custom:${customView.id}`;
      const preferredColor = 'color' in customView && typeof customView.color === 'string'
        ? customView.color
        : undefined;
      blocks.push(
        createTopicBlockSummary({
          id: blockId,
          kind: 'custom_tag',
          title: customView.name,
          tags: normalizedTags,
          color: resolveTopicAccentColor(blockId, preferredColor),
          memberItems: matchedItems,
          nowMs: input.nowMs,
          maxPreview,
          canEditTags: true,
          savedViewId: customView.id,
          searchQuery: trimmedViewQuery.length > 0 ? trimmedViewQuery : undefined,
        }),
      );
    }

    const standaloneRoots: TopicChecklistItem[] = [];
    for (const rootRecord of graph.rootItems) {
      const subtreeItems = collectSubtreeItems(rootRecord.id, graph);
      const hasChildren = subtreeItems.length > 1;
      const rootTags = normalizeUniqueTopicTags(rootRecord.tags);
      const isCoveredByCustom = coveredByCustomIds.has(rootRecord.id);

      //M 有子任务的顶级根节点始终独立成主题块；0 子任务但自带标签且未被自定义主题收纳的也独立成主题块。
      if (hasChildren || (rootTags.length > 0 && !isCoveredByCustom)) {
        const blockId = `root:${rootRecord.id}`;
        blocks.push(
          createTopicBlockSummary({
            id: blockId,
            kind: 'root_tree',
            title: rootRecord.title,
            tags: rootTags,
            color: resolveTopicAccentColor(blockId),
            memberItems: subtreeItems,
            nowMs: input.nowMs,
            maxPreview,
            canEditTags: true,
            rootItemId: rootRecord.id,
          }),
        );
        continue;
      }

      //G 0 子任务且未被自定义标签主题覆盖的零散顶级项统一归入防爆卡兜底桶，绝不炸出 50 张单条碎卡。
      if (!isCoveredByCustom) {
        standaloneRoots.push(rootRecord);
      }
    }

    if (standaloneRoots.length > 0) {
      blocks.push(
        createTopicBlockSummary({
          id: STANDALONE_TOPIC_BUCKET_ID,
          kind: 'standalone_bucket',
          title: STANDALONE_TOPIC_BUCKET_TITLE,
          tags: [],
          color: 'amber',
          memberItems: standaloneRoots,
          nowMs: input.nowMs,
          maxPreview,
          canEditTags: false,
        }),
      );
    }
  }

  const filtered = blocks.filter((block) =>
    matchesTopicOverviewQuery(block, overviewTokens, graph.itemById),
  );
  return sortTopicBlocks(filtered);
}

/**
 * 在已构建好的全量主题块列表上按总览搜索词执行轻量二次过滤，避免重复执行 `buildTopicBlocks`（C9）。
 * @param blocks 已排序的全量主题块列表。
 * @param searchQuery 主题总览搜索关键词。
 * @param itemById 全量任务 ID 索引表。
 * @returns 命中搜索词的主题块列表（无搜索词时原样返回）。
 */
export function filterTopicBlocks(
  blocks: readonly TopicBlockSummary[],
  searchQuery: string,
  itemById: ReadonlyMap<string, TopicChecklistItem>,
): readonly TopicBlockSummary[] {
  const overviewTokens = viewStateMod.splitSearchTokens(searchQuery.trim().toLowerCase());
  if (overviewTokens.length === 0) return blocks;

  return blocks.filter((block) => matchesTopicOverviewQuery(block, overviewTokens, itemById));
}

/**
 * 为一组目标任务 ID 向上追溯并补全全部祖先节点 ID（含自身），供标签主题进入树视图时保留完整层级上下文。
 * @param directIds 直接命中的任务 ID 列表。
 * @param itemById 全量任务索引映射。
 * @returns 含直接命中与祖先上下文的完整 ID 集合。
 */
function expandWithAncestors(
  directIds: readonly string[],
  itemById: ReadonlyMap<string, TopicChecklistItem>,
): Set<string> {
  const scopeIds = new Set<string>();
  for (const directId of directIds) {
    if (!itemById.has(directId)) continue;

    scopeIds.add(directId);
    const visited = new Set<string>([directId]);
    let cursor = itemById.get(directId);
    while (cursor !== undefined) {
      const rawParentId = cursor.parentId ?? null;
      if (rawParentId === null || rawParentId.length === 0 || visited.has(rawParentId)) {
        break;
      }
      visited.add(rawParentId);
      const parentRecord = itemById.get(rawParentId);
      if (parentRecord === undefined) break;

      scopeIds.add(parentRecord.id);
      cursor = parentRecord;
    }
  }
  return scopeIds;
}

/**
 * 计算进入某个主题块（Focused Topic Mode）时，左侧树应严格限定展示的任务 ID 集合：
 * - `root_tree`：根任务自身 + 全量子树后代 ID；
 * - `custom_tag` / `tag_facet`：实时命中该主题标签（与可选关键词）的任务 ID + 向上追溯的祖先上下文 ID；
 * - `standalone_bucket`：桶内归属任务 ID（自动校验仍存在于当前列表）+ 必要祖先上下文 ID。
 * @param topic 当前进入的主题块摘要。
 * @param items 当前全量清单任务列表。
 * @returns 严格限定在该主题作用域内的任务 ID 只读集合。
 */
export function getTopicScopeItemIds(
  topic: TopicBlockSummary,
  items: readonly TopicChecklistItem[],
): ReadonlySet<string> {
  const graph = buildTopicTreeGraph(items);

  if (topic.kind === 'root_tree' && topic.rootItemId !== undefined) {
    const subtreeItems = collectSubtreeItems(topic.rootItemId, graph);
    const scopeIds = new Set<string>();
    for (const item of subtreeItems) {
      scopeIds.add(item.id);
    }
    return scopeIds;
  }

  if (topic.kind === 'custom_tag' || topic.kind === 'tag_facet') {
    const normalizedTags = normalizeUniqueTopicTags(topic.tags);
    const trimmedQuery = (topic.searchQuery ?? '').trim().toLowerCase();
    const queryTokens = viewStateMod.splitSearchTokens(trimmedQuery);
    const searchIndex = queryTokens.length > 0
      ? viewStateMod.buildChecklistSearchIndex(items)
      : new Map<string, string>();

    const matchedIds: string[] = [];
    for (const item of items) {
      if (matchesCustomTopicItem(item, normalizedTags, queryTokens, searchIndex)) {
        matchedIds.push(item.id);
      }
    }
    return expandWithAncestors(matchedIds, graph.itemById);
  }

  return expandWithAncestors(topic.itemIds, graph.itemById);
}

/**
 * 汇总主题块总览顶部紧凑统计条数据。
 * @param items 全量清单任务列表。
 * @param blocks 当前构建出的主题块列表。
 * @param nowMs 当前毫秒时间戳。
 * @returns 顶部统计摘要对象。
 */
export function computeTopicOverviewStats(
  items: readonly TopicChecklistItem[],
  blocks: readonly TopicBlockSummary[],
  nowMs: number,
): TopicOverviewStats {
  let todoCount = 0;
  let doneCount = 0;
  let activeClaimCount = 0;
  let pendingDecisionCount = 0;

  for (const item of items) {
    if (item.done) {
      doneCount += 1;
    } else {
      todoCount += 1;
    }
    if (viewStateMod.isActiveItemClaim(item.claim, nowMs)) {
      activeClaimCount += 1;
    }
    if (isPendingDecisionItem(item)) {
      pendingDecisionCount += 1;
    }
  }

  return {
    topicCount: blocks.length,
    totalItems: items.length,
    todoCount,
    activeClaimCount,
    pendingDecisionCount,
    doneCount,
  };
}
