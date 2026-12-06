/**
 * 积木 AI 独立手机端「工作清单」领域纯逻辑辅助工具模块：
 * 1. 快速创建 `#标签` 解析、多标签交集筛选、全量标签频次聚合与 Markdown 纯文本预览；
 * 2. 提供子任务计数聚合与防成环的父任务可选列表构造函数；
 * 3. 调用方：web-mobile/views/checklist/*。
 */
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 快速创建文本中识别 `#标签` 令牌的正则表达式。 */
const INLINE_HASH_TAG_RE = /(?:^|\s)#([^\s#]+)/gu;

/** 卡片正文纯文本预览默认最大保留字符数。 */
const DEFAULT_PREVIEW_MAX_LEN = 120;

/** 快速创建栏解析后的标题与标签结构。 */
export interface ParsedQuickCreateResult {
  /** 剥离 `#标签` 并压缩多余空白后的纯任务标题。 */
  readonly title: string;
  /** 从输入文本中提取并去重后的标签数组（不含井号前缀）。 */
  readonly tags: readonly string[];
}

/** 父任务归属选择器选项结构。 */
export interface ParentTaskOption {
  /** 目标父任务 ID（空串表示设回顶层任务，对应接口传入 null）。 */
  readonly value: string;
  /** 可读选项标题。 */
  readonly label: string;
}

/**
 * 解析单行快速创建输入，自动拆出任务标题与内联 `#标签` 集合。
 * 调用方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param input 包含用户原始输入文本的对象。
 * @returns 拆分后的标题与去重标签数组。
 */
export function parseQuickCreateInput(input: {
  /** 用户输入的单行快建原始文本。 */
  readonly rawText: string;
}): ParsedQuickCreateResult {
  const trimmed = input.rawText.trim();
  if (trimmed.length === 0) return { title: '', tags: [] };

  const rawTags: string[] = [];
  for (const matched of trimmed.matchAll(INLINE_HASH_TAG_RE)) {
    const tagToken = matched[1];
    if (tagToken !== undefined && tagToken.trim().length > 0) {
      rawTags.push(tagToken);
    }
  }

  const titleWithoutTags = trimmed
    .replace(INLINE_HASH_TAG_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

  return {
    title: titleWithoutTags,
    tags: formatUtils.normalizeTagList({ raw: rawTags }),
  };
}

/**
 * 统计全部任务中每个 `#标签` 的出现频次，并按频次降序、字典序升序排列。
 * 调用方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param input 全量任务列表。
 * @returns 排序后的标签云聚合条目数组。
 */
export function buildTagCloudCounts(input: {
  /** 全量工作清单任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
}): readonly checklistTypes.ChecklistTagCountItem[] {
  const countMap = new Map<string, number>();

  for (const item of input.items) {
    for (const tag of item.tags) {
      const cleanTag = formatUtils.normalizeTagText({ raw: tag });
      if (cleanTag.length === 0) {
        continue;
      }
      const prev = countMap.get(cleanTag);
      let nextCount = 1;
      if (prev !== undefined) {
        nextCount = prev + 1;
      }
      countMap.set(cleanTag, nextCount);
    }
  }

  const list: checklistTypes.ChecklistTagCountItem[] = [];
  for (const [tag, count] of countMap.entries()) {
    list.push({ tag, count });
  }
  list.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;

    return a.tag.localeCompare(b.tag, 'zh-CN');
  });
  return list;
}

/**
 * 统计每个任务挂载的直接子任务数量映射表。
 * 调用方：MobileChecklistView.tsx、MobileChecklistDetailPage.tsx。
 * @param input 全量任务条目数组。
 * @returns 父任务 ID 到子任务数量的只读映射表。
 */
export function buildChildCountMap(input: {
  /** 全量工作清单任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
}): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const item of input.items) {
    if (item.parentId !== null && item.parentId.trim().length > 0) {
      const pId = item.parentId.trim();
      let cur = 0;
      const existing = counts.get(pId);
      if (existing !== undefined) {
        cur = existing;
      }
      counts.set(pId, cur + 1);
    }
  }
  return counts;
}

/**
 * 构造防成环的父任务下拉选项列表（自动排除自身及全部下级子孙任务）。
 * 调用方：MobileChecklistDetailPage.tsx、MobileChecklistCreateModal.tsx。
 * @param input 全量任务列表与当前编辑任务 ID（新建传空串）。
 * @returns 安全的父任务候选选项列表。
 */
export function buildParentTaskOptions(input: {
  /** 全量工作清单任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前编辑的任务 ID（新建弹窗传空串）。 */
  readonly currentItemId: string;
}): readonly ParentTaskOption[] {
  const forbiddenIds = new Set<string>();
  const cleanCurrent = input.currentItemId.trim();

  if (cleanCurrent.length > 0) {
    const childrenByParent = new Map<string, string[]>();
    for (const item of input.items) {
      if (item.parentId !== null && item.parentId.trim().length > 0) {
        const pId = item.parentId.trim();
        let list = childrenByParent.get(pId);
        if (list === undefined) {
          list = [];
          childrenByParent.set(pId, list);
        }
        list.push(item.id);
      }
    }
    const stack: string[] = [cleanCurrent];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || forbiddenIds.has(id)) {
        continue;
      }
      forbiddenIds.add(id);
      const kids = childrenByParent.get(id);
      if (kids !== undefined) {
        for (const kid of kids) {
          stack.push(kid);
        }
      }
    }
  }

  const options: ParentTaskOption[] = [{ value: '', label: '顶层独立任务（无父任务）' }];
  for (const item of input.items) {
    if (forbiddenIds.has(item.id)) {
      continue;
    }
    let donePrefix = '';
    if (item.done) {
      donePrefix = '[已完成] ';
    }
    options.push({
      value: item.id,
      label: `${donePrefix}${item.title}`,
    });
  }
  return options;
}

/**
 * 判断单条任务是否命中实时关键词搜索（内部辅助）。
 * @param input 单条任务与已转小写的关键词。
 * @returns 命中任意字段返回 true。
 */
function matchesSearchKeyword(input: {
  readonly item: checklistTypes.ChecklistItem;
  readonly lowerKeyword: string;
}): boolean {
  const item = input.item;
  const kw = input.lowerKeyword;
  if (kw.length === 0) return true;

  if (item.title.toLowerCase().includes(kw)) return true;
  if (item.content.toLowerCase().includes(kw)) return true;

  const cleanTagKw = kw.replace(/^#+/u, '');
  for (const tag of item.tags) {
    const lowerTag = tag.toLowerCase();
    if (lowerTag.includes(kw)) return true;
    if (cleanTagKw.length > 0 && lowerTag.includes(cleanTagKw)) return true;
  }

  for (const block of item.blocks) {
    if (block.title.toLowerCase().includes(kw)) return true;
    if (block.author.toLowerCase().includes(kw)) return true;
    if (block.content.toLowerCase().includes(kw)) return true;
  }
  return false;
}

/**
 * 按状态筛选、多标签交集（AND）与实时关键词综合过滤工作清单任务。
 * 调用方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param input 全量任务列表及当前筛选条件。
 * @returns 满足全部条件的任务条目数组。
 */
export function filterChecklistItems(input: {
  /** 全量任务条目列表。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前状态筛选值。 */
  readonly statusFilter: checklistTypes.ChecklistStatusFilter;
  /** 已选中的多标签交集数组。 */
  readonly selectedTags: readonly string[];
  /** 实时检索关键词。 */
  readonly searchKeyword: string;
}): readonly checklistTypes.ChecklistItem[] {
  const lowerKeyword = input.searchKeyword.trim().toLowerCase();
  const matched: checklistTypes.ChecklistItem[] = [];

  for (const item of input.items) {
    if (input.statusFilter === 'todo' && item.done) {
      continue;
    }
    if (input.statusFilter === 'done' && !item.done) {
      continue;
    }

    let allTagsMatched = true;
    for (const reqTag of input.selectedTags) {
      if (!item.tags.includes(reqTag)) {
        allTagsMatched = false;
        break;
      }
    }
    if (!allTagsMatched) {
      continue;
    }

    if (!matchesSearchKeyword({ item, lowerKeyword })) {
      continue;
    }
    matched.push(item);
  }
  return matched;
}

/**
 * 将 Markdown 正文剥离常见格式符号后提取为适合卡片 1~2 行展示的纯文本预览。
 * 调用方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param input Markdown 原始文本与可选最大字符数。
 * @returns 干净单行纯文本预览。
 */
export function extractMarkdownPreview(input: {
  /** Markdown 原始正文文本。 */
  readonly markdownText: string;
  /** 可选最大保留字符数（默认 120）。 */
  readonly maxLength?: number;
}): string {
  const raw = input.markdownText.trim();
  if (raw.length === 0) return '';

  let maxLen = DEFAULT_PREVIEW_MAX_LEN;
  if (input.maxLength !== undefined && input.maxLength > 0) {
    maxLen = input.maxLength;
  }

  const stripped = raw
    .replace(/```[\s\S]*?```/gu, ' [代码块] ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, (_match, alt: string) => {
      const cleanAlt = alt.trim();
      if (cleanAlt.length > 0) return ` [图片:${cleanAlt}] `;

      return ' [图片] ';
    })
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*>\s?/gmu, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gmu, '')
    .replace(/^\s*[-*+]\s+/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();

  if (stripped.length <= maxLen) return stripped;

  return `${stripped.slice(0, maxLen).trimEnd()}…`;
}
