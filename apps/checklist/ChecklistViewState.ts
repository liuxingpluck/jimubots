/**
 * 积木清单筛选、状态计数与历史选中校验纯逻辑模块（ChecklistViewState）：
 * 零 JSX / DOM / React 运行时依赖，供前端 ChecklistNavRail / App 与自动化测试共用。
 */

/** 内置 6 大虚拟目录标识。 */
export type SmartViewId = 'all' | 'todo' | 'done' | 'ai_ready' | 'ai_claimed' | 'recent';

/** 工作清单默认内置虚拟目录（默认展示未完成事项，避免被历史已完成淹没）。 */
export const DEFAULT_CHECKLIST_SMART_VIEW: SmartViewId = 'todo';

/** 最近 24 小时时间窗口毫秒数。 */
export const RECENT_WINDOW_MS = 24 * 3600 * 1000;

/** 递归提取结构化块文本的最大深度。 */
const MAX_DATA_EXTRACT_DEPTH = 5;

/** 单条任务从结构化载荷提取的最大字符串片段数。 */
const MAX_DATA_TEXT_SEGMENTS = 160;

/** 合法内置虚拟目录集合（供本地存储校验）。 */
export const VALID_SMART_VIEW_IDS: ReadonlySet<string> = new Set([
  'all',
  'todo',
  'done',
  'ai_ready',
  'ai_claimed',
  'recent',
]);

/** 多 AI 占坑租约锁状态结构。 */
export interface ChecklistItemClaim {
  readonly agent: string;       /** 占坑认领的 AI 代理名称 */
  readonly claimedAt: number;   /** 认领开始毫秒时间戳 */
  readonly leaseUntil: number;  /** 租约截止毫秒时间戳 */
  readonly note?: string;       /** 可选占坑说明备注 */
}

/** 供筛选引擎读取的最小块结构契约。 */
export interface FilterableChecklistBlock {
  readonly title?: string;                 /** 可选块标题 */
  readonly content: string;                /** 块正文内容 */
  readonly data?: Record<string, unknown>; /** 可选结构化载荷 */
}

/** 供筛选引擎读取的清单项最小结构契约。 */
export interface FilterableChecklistItem {
  readonly id: string;                                  /** 清单项主键 ID */
  readonly parentId?: string | null;                    /** 可选父任务主键 ID */
  readonly title: string;                               /** 清单标题 */
  readonly content: string;                             /** 兼容正文摘要 */
  readonly tags: readonly string[];                     /** 标签列表（不含前导 #） */
  readonly done: boolean;                               /** 是否已完成 */
  readonly blocks: readonly FilterableChecklistBlock[]; /** 块流列表 */
  readonly blockCount?: number;                         /** 可选摘要模式块总数 */
  readonly hasBlocks?: boolean;                         /** 可选摘要模式含块标记 */
  readonly summaryPreview?: string;                     /** 可选摘要模式截断预览文本 */
  readonly searchMatched?: boolean;                     /** 可选服务端全文搜索直接命中标记 */
  readonly matchedSnippet?: string;                     /** 可选服务端全文搜索命中上下文片段 */
  readonly _summaryOnly?: boolean;                      /** 可选内部标记：尚未拉取完整 blocks */
  readonly claim?: ChecklistItemClaim;                  /** 可选多 AI 占坑锁状态 */
  readonly createdAt: number;                           /** 创建毫秒时间戳 */
  readonly updatedAt: number;                           /** 最近更新毫秒时间戳 */
}

/** 用户自定义保存的虚拟目录定义（同时兼容主题块总览的自定义标签主题）。 */
export interface SavedVirtualView {
  readonly id: string;                /** 虚拟目录主键 ID */
  readonly name: string;              /** 虚拟目录显示名称 */
  readonly smartView?: SmartViewId;   /** 可选内置目录过滤条件 */
  readonly tags?: readonly string[];  /** 可选多选标签过滤条件（AND） */
  readonly searchQuery?: string;      /** 可选关键词搜索条件 */
  readonly color?: string;            /** 可选主题块强调色（兼容主题块总览卡片） */
}

/** 标签云聚合统计单项。 */
export interface TagFacetEntry {
  readonly tag: string;    /** 规范化标签名称 */
  readonly count: number;  /** 匹配到的任务数量 */
}

/** 任务树智能筛选计算结果（含命中集与祖先上下文集）。 */
export interface FilterMatchResult {
  readonly hasActiveFilter: boolean;                 /** 是否存在任一激活筛选条件 */
  readonly directMatchIds: ReadonlySet<string>;      /** 直接命中条件的任务 ID 集合 */
  readonly ancestorContextIds: ReadonlySet<string>;  /** 仅作层级上下文保留的祖先 ID 集合 */
  readonly allowedIds: ReadonlySet<string>;          /** 树中允许渲染的全部 ID 集合 */
  readonly matchedCount: number;                     /** 直接命中任务总数 */
}

/** 单次筛选求值入参。 */
export interface EvaluateFilterParams {
  readonly items: readonly FilterableChecklistItem[];      /** 全量清单任务列表 */
  readonly smartView: SmartViewId;                         /** 当前内置虚拟目录 */
  readonly selectedTags: readonly string[];                /** 当前已选标签列表（AND） */
  readonly searchQuery: string;                            /** 当前关键词搜索文本 */
  readonly nowMs: number;                                  /** 当前毫秒时间戳 */
  readonly searchIndex?: ReadonlyMap<string, string>;      /** 可选预计算搜索索引 */
  readonly extraSearchMatchedIds?: ReadonlySet<string>;    /** 可选服务端全文搜索命中的任务 ID 集合 */
}

/** 启动或刷新恢复历史选中项的输入参数。 */
export interface ResolveInitialSelectionParams<TItem extends FilterableChecklistItem> {
  readonly items: readonly TItem[];           /** 全量已排序清单项列表 */
  readonly smartView: SmartViewId;            /** 当前默认/激活内置虚拟目录 */
  readonly nowMs: number;                     /** 当前毫秒时间戳 */
  readonly currentSelectedId?: string | null; /** 内存当前已选任务 ID（如有） */
  readonly urlItemId?: string | null;         /** URL `?item=` 历史参数 ID */
  readonly storedItemId?: string | null;      /** localStorage 缓存选中 ID */
}

/** 启动或刷新恢复历史选中项的校验结果。 */
export interface ResolveInitialSelectionResult<TItem extends FilterableChecklistItem> {
  readonly selectedItem: TItem | undefined;     /** 有效的历史选中任务；不存在或已关闭时为 undefined */
  readonly shouldClearStaleSelection: boolean;  /** 是否存在失效/已关闭的旧选中残留需要清除 */
  readonly requiredSmartView?: SmartViewId;     /** URL `?item=` 显式直达项被当前视图过滤时需切换的目标视图 */
  readonly urlTargetMissing?: boolean;          /** URL `?item=` 指定的任务不存在（禁止静默回落至历史缓存项） */
}

/**
 * 规范化单个标签字符串（去除首尾空格与前导 `#`）。
 * @param rawTag 原始标签文本。
 * @returns 清理后的标签字符串。
 */
export function normalizeChecklistTag(rawTag: string): string {
  return rawTag.trim().replace(/^#+/u, '').trim();
}

/**
 * 判断一条清单项当前是否处于未过期的有效 AI 占坑锁状态。
 * @param claim 可选占坑锁对象。
 * @param nowMs 当前毫秒时间戳。
 * @returns 是否为有效占坑锁。
 */
export function isActiveItemClaim(
  claim: ChecklistItemClaim | undefined,
  nowMs: number,
): claim is ChecklistItemClaim {
  if (claim === undefined) return false;
  if (typeof claim.agent !== 'string' || claim.agent.trim().length === 0) return false;
  if (typeof claim.leaseUntil !== 'number' || !Number.isFinite(claim.leaseUntil)) return false;

  return claim.leaseUntil > nowMs;
}

/**
 * 判断标签数组是否包含指定规范化标签（忽略前导 `#` 与大小写差异）。
 * @param tags 任务标签列表。
 * @param expectedTag 目标标签名。
 * @returns 是否命中。
 */
function hasNormalizedTag(tags: readonly string[], expectedTag: string): boolean {
  const targetLower = normalizeChecklistTag(expectedTag).toLowerCase();
  if (targetLower.length === 0) return false;

  for (const tagItem of tags) {
    if (normalizeChecklistTag(tagItem).toLowerCase() === targetLower) return true;
  }
  return false;
}

/**
 * 递归从结构化块数据（todo/table/mindmap/arch 等）安全收集简短可读文本片段（自动跳过 data:URI 图片串）。
 * @param node 待遍历值。
 * @param depth 当前递归深度。
 * @param collector 输出片段数组。
 */
function collectStructuredTextSegments(node: unknown, depth: number, collector: string[]): void {
  if (collector.length >= MAX_DATA_TEXT_SEGMENTS || depth > MAX_DATA_EXTRACT_DEPTH) return;
  if (node === null || node === undefined) return;

  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (trimmed.length === 0 || trimmed.startsWith('data:image/')) return;

    collector.push(trimmed);
    return;
  }
  if (Array.isArray(node)) {
    for (const element of node) {
      collectStructuredTextSegments(element, depth + 1, collector);
      if (collector.length >= MAX_DATA_TEXT_SEGMENTS) return;
    }
    return;
  }
  if (typeof node === 'object') {
    const recordObj = node as Record<string, unknown>;
    for (const fieldValue of Object.values(recordObj)) {
      collectStructuredTextSegments(fieldValue, depth + 1, collector);
      if (collector.length >= MAX_DATA_TEXT_SEGMENTS) return;
    }
  }
}

/**
 * 为全量任务列表构建小写全文检索索引（覆盖标题、标签、摘要与块标题/正文/结构化数据）。
 * @param items 全量清单任务列表。
 * @returns `itemId -> lowerCaseHaystack` 索引表。
 */
export function buildChecklistSearchIndex(
  items: readonly FilterableChecklistItem[],
): ReadonlyMap<string, string> {
  const indexMap = new Map<string, string>();
  for (const record of items) {
    const segments: string[] = [record.title];
    for (const tagText of record.tags) {
      const cleaned = normalizeChecklistTag(tagText);
      if (cleaned.length > 0) {
        segments.push(cleaned, `#${cleaned}`);
      }
    }
    if (record.content.trim().length > 0) {
      segments.push(record.content);
    }
    if (
      record.summaryPreview !== undefined
      && record.summaryPreview.trim().length > 0
      && record.summaryPreview !== record.content
    ) {
      segments.push(record.summaryPreview);
    }
    if (record.claim !== undefined) {
      segments.push(record.claim.agent);
      if (record.claim.note !== undefined && record.claim.note.trim().length > 0) {
        segments.push(record.claim.note);
      }
    }
    for (const block of record.blocks) {
      if (block.title !== undefined && block.title.trim().length > 0) {
        segments.push(block.title);
      }
      if (block.content.trim().length > 0) {
        segments.push(block.content);
      }
      if (block.data !== undefined) {
        collectStructuredTextSegments(block.data, 0, segments);
      }
    }
    indexMap.set(record.id, segments.join('\n').toLowerCase());
  }
  return indexMap;
}

/**
 * 判断单条清单任务是否满足指定内置虚拟目录规则。
 * @param record 清单任务记录。
 * @param smartView 目标内置目录。
 * @param nowMs 当前毫秒时间戳。
 * @returns 是否满足。
 */
export function matchesSmartView(
  record: FilterableChecklistItem,
  smartView: SmartViewId,
  nowMs: number,
): boolean {
  if (smartView === 'all') return true;
  if (smartView === 'todo') return !record.done;
  if (smartView === 'done') return record.done;
  if (smartView === 'ai_ready') return !record.done && hasNormalizedTag(record.tags, 'status.ready');
  if (smartView === 'ai_claimed') return isActiveItemClaim(record.claim, nowMs);
  if (smartView === 'recent') return nowMs - record.updatedAt <= RECENT_WINDOW_MS;

  return true;
}

/**
 * 实时计算 6 大内置虚拟目录各自命中的准确任务数。
 * @param items 全量清单任务列表。
 * @param nowMs 当前毫秒时间戳。
 * @returns 各内置目录实时计数映射。
 */
export function computeSmartViewCounts(
  items: readonly FilterableChecklistItem[],
  nowMs: number,
): Record<SmartViewId, number> {
  const counts: Record<SmartViewId, number> = {
    all: items.length,
    todo: 0,
    done: 0,
    ai_ready: 0,
    ai_claimed: 0,
    recent: 0,
  };
  for (const record of items) {
    if (!record.done) {
      counts.todo += 1;
      if (hasNormalizedTag(record.tags, 'status.ready')) {
        counts.ai_ready += 1;
      }
    }
    if (record.done) {
      counts.done += 1;
    }
    if (isActiveItemClaim(record.claim, nowMs)) {
      counts.ai_claimed += 1;
    }
    if (nowMs - record.updatedAt <= RECENT_WINDOW_MS) {
      counts.recent += 1;
    }
  }
  return counts;
}

/**
 * 汇总全量任务的所有标签与出现次数，按频次降序排列（同频按中文序升序）。
 * @param items 全量清单任务列表。
 * @returns 排序后的标签聚合列表。
 */
export function computeTagFacets(items: readonly FilterableChecklistItem[]): TagFacetEntry[] {
  const countByLowerKey = new Map<string, number>();
  const displayByLowerKey = new Map<string, string>();
  for (const record of items) {
    const seenLowerInItem = new Set<string>();
    for (const rawTag of record.tags) {
      const cleaned = normalizeChecklistTag(rawTag);
      if (cleaned.length === 0) {
        continue;
      }
      const lowerKey = cleaned.toLowerCase();
      if (seenLowerInItem.has(lowerKey)) {
        continue;
      }
      seenLowerInItem.add(lowerKey);
      if (!displayByLowerKey.has(lowerKey)) {
        displayByLowerKey.set(lowerKey, cleaned);
      }
      const prevCount = countByLowerKey.get(lowerKey) ?? 0;
      countByLowerKey.set(lowerKey, prevCount + 1);
    }
  }

  const facetList: TagFacetEntry[] = [];
  for (const [lowerKey, count] of countByLowerKey.entries()) {
    const tag = displayByLowerKey.get(lowerKey) ?? lowerKey;
    facetList.push({ tag, count });
  }
  facetList.sort((leftEntry, rightEntry) => {
    if (leftEntry.count !== rightEntry.count) {
      return rightEntry.count - leftEntry.count;
    }
    return leftEntry.tag.localeCompare(rightEntry.tag, 'zh-CN');
  });
  return facetList;
}

/**
 * 判断单条任务是否满足多选标签（AND）与关键词搜索条件。
 * @param record 清单任务记录。
 * @param selectedTags 已选标签列表。
 * @param searchTokens 拆分后的小写关键词数组。
 * @param searchIndex 预计算搜索索引。
 * @returns 是否全部命中。
 */
export function matchesTagsAndSearch(
  record: FilterableChecklistItem,
  selectedTags: readonly string[],
  searchTokens: readonly string[],
  searchIndex: ReadonlyMap<string, string>,
): boolean {
  for (const requiredTag of selectedTags) {
    if (!hasNormalizedTag(record.tags, requiredTag)) return false;
  }
  if (searchTokens.length === 0) return true;

  const haystack = searchIndex.get(record.id) ?? record.title.toLowerCase();
  for (const token of searchTokens) {
    if (!haystack.includes(token)) return false;
  }
  return true;
}

/**
 * 将已 trim 且小写的搜索词按空白拆分为非空关键词数组。
 * @param lowerTrimmedQuery 小写去空白查询词。
 * @returns 关键词数组。
 */
export function splitSearchTokens(lowerTrimmedQuery: string): string[] {
  if (lowerTrimmedQuery.length === 0) return [];

  const rawParts = lowerTrimmedQuery.split(/\s+/u);
  const tokens: string[] = [];
  for (const part of rawParts) {
    if (part.length > 0) {
      tokens.push(part);
    }
  }
  return tokens;
}

/**
 * 计算自定义虚拟目录在当前任务列表下的实时命中数。
 * @param savedView 自定义虚拟目录。
 * @param items 全量任务列表。
 * @param nowMs 当前毫秒时间戳。
 * @param searchIndex 预计算搜索索引。
 * @returns 命中任务数。
 */
export function countSavedViewMatches(
  savedView: SavedVirtualView,
  items: readonly FilterableChecklistItem[],
  nowMs: number,
  searchIndex: ReadonlyMap<string, string>,
): number {
  const targetSmartView = savedView.smartView ?? 'all';
  const targetTags = savedView.tags ?? [];
  const trimmedQuery = (savedView.searchQuery ?? '').trim().toLowerCase();
  const queryTokens = splitSearchTokens(trimmedQuery);

  let matchedCount = 0;
  for (const record of items) {
    if (!matchesSmartView(record, targetSmartView, nowMs)) {
      continue;
    }
    if (!matchesTagsAndSearch(record, targetTags, queryTokens, searchIndex)) {
      continue;
    }
    matchedCount += 1;
  }
  return matchedCount;
}

/**
 * 综合计算智能筛选结果：直接命中集合 `directMatchIds` 与向上追溯收集的祖先上下文集合 `ancestorContextIds`。
 * @param params 筛选入参（全量任务、虚拟目录、多选标签、搜索词、当前时间与可选索引）。
 * @returns 筛选结果对象。
 */
export function evaluateChecklistFilter(params: EvaluateFilterParams): FilterMatchResult {
  const trimmedQuery = params.searchQuery.trim().toLowerCase();
  const hasActiveFilter = params.smartView !== 'all'
    || params.selectedTags.length > 0
    || trimmedQuery.length > 0;

  if (!hasActiveFilter) {
    const emptySet = new Set<string>();
    return {
      hasActiveFilter: false,
      directMatchIds: emptySet,
      ancestorContextIds: emptySet,
      allowedIds: emptySet,
      matchedCount: params.items.length,
    };
  }

  const effectiveIndex = params.searchIndex ?? buildChecklistSearchIndex(params.items);
  const queryTokens = splitSearchTokens(trimmedQuery);
  const itemById = new Map<string, FilterableChecklistItem>();
  for (const record of params.items) {
    itemById.set(record.id, record);
  }

  const directMatchIds = new Set<string>();
  for (const record of params.items) {
    if (!matchesSmartView(record, params.smartView, params.nowMs)) {
      continue;
    }
    let tagsOk = true;
    for (const requiredTag of params.selectedTags) {
      if (!hasNormalizedTag(record.tags, requiredTag)) {
        tagsOk = false;
        break;
      }
    }
    if (!tagsOk) {
      continue;
    }
    if (queryTokens.length > 0) {
      const matchedLocally = matchesTagsAndSearch(record, [], queryTokens, effectiveIndex);
      const matchedByServer = params.extraSearchMatchedIds?.has(record.id) === true;
      if (!matchedLocally && !matchedByServer) {
        continue;
      }
    }
    directMatchIds.add(record.id);
  }

  //M 向上追溯所有直接命中节点的祖先链，保留层级上下文防止迷路。
  const ancestorContextIds = new Set<string>();
  const allowedIds = new Set<string>(directMatchIds);
  for (const matchedId of directMatchIds) {
    const visitedIds = new Set<string>([matchedId]);
    let cursorRecord = itemById.get(matchedId);
    while (cursorRecord !== undefined) {
      const rawParentId = cursorRecord.parentId ?? null;
      if (rawParentId === null || rawParentId.length === 0 || visitedIds.has(rawParentId)) {
        break;
      }
      visitedIds.add(rawParentId);
      const parentRecord = itemById.get(rawParentId);
      if (parentRecord === undefined) {
        break;
      }
      allowedIds.add(parentRecord.id);
      if (!directMatchIds.has(parentRecord.id)) {
        ancestorContextIds.add(parentRecord.id);
      }
      cursorRecord = parentRecord;
    }
  }

  return {
    hasActiveFilter: true,
    directMatchIds,
    ancestorContextIds,
    allowedIds,
    matchedCount: directMatchIds.size,
  };
}

/**
 * 在首次打开或刷新工作清单时，校验 URL `?item=` / localStorage 中的历史选中项：
 * - 若 URL `?item=` 显式指定了已存在的条目（即使 `done === true` 被默认 `todo` 视图过滤），仍严格尊重深度链接并返回 `requiredSmartView: 'all'`；
 * - 若 URL `?item=` 指向不存在的条目，禁止静默回落至 `storedItemId` 覆盖原链接，标记 `urlTargetMissing: true`；
 * - 无 URL 直达参数时，仅在 `storedItemId` 存在且命中当前 `smartView` 时恢复，否则提示清除失效缓存残留。
 * @param params 历史选中校验参数（已排序任务列表、当前默认视图、当前选中及存储 ID）。
 * @returns 有效历史选中结果、可选需切换视图与残留清理标记。
 */
export function resolveInitialChecklistSelection<TItem extends FilterableChecklistItem>(
  params: ResolveInitialSelectionParams<TItem>,
): ResolveInitialSelectionResult<TItem> {
  const cleanCurrentId = typeof params.currentSelectedId === 'string' ? params.currentSelectedId.trim() : '';
  const cleanUrlId = typeof params.urlItemId === 'string' ? params.urlItemId.trim() : '';
  const cleanStoredId = typeof params.storedItemId === 'string' ? params.storedItemId.trim() : '';

  if (cleanCurrentId.length === 0 && cleanUrlId.length === 0 && cleanStoredId.length === 0) {
    return { selectedItem: undefined, shouldClearStaleSelection: false, urlTargetMissing: false };
  }

  if (cleanCurrentId.length > 0) {
    const matchedCurrent = params.items.find((record) => record.id === cleanCurrentId);
    if (matchedCurrent !== undefined && matchesSmartView(matchedCurrent, params.smartView, params.nowMs)) {
      return { selectedItem: matchedCurrent, shouldClearStaleSelection: false, urlTargetMissing: false };
    }
  }

  //G C2：URL `?item=` 显式深度链接具有最高权威，绝不因默认 todo 过滤静默掉换为 storedItemId 覆盖链接。
  if (cleanUrlId.length > 0) {
    const matchedUrl = params.items.find((record) => record.id === cleanUrlId);
    if (matchedUrl !== undefined) {
      if (matchesSmartView(matchedUrl, params.smartView, params.nowMs)) {
        return { selectedItem: matchedUrl, shouldClearStaleSelection: false, urlTargetMissing: false };
      }
      return {
        selectedItem: matchedUrl,
        shouldClearStaleSelection: false,
        requiredSmartView: 'all',
        urlTargetMissing: false,
      };
    }
    return { selectedItem: undefined, shouldClearStaleSelection: true, urlTargetMissing: true };
  }

  if (cleanStoredId.length > 0) {
    const matchedStored = params.items.find((record) => record.id === cleanStoredId);
    if (matchedStored !== undefined && matchesSmartView(matchedStored, params.smartView, params.nowMs)) {
      return { selectedItem: matchedStored, shouldClearStaleSelection: false, urlTargetMissing: false };
    }
  }

  return { selectedItem: undefined, shouldClearStaleSelection: true, urlTargetMissing: false };
}
