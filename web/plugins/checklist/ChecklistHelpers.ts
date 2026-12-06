/**
 * 积木 AI 「工作清单 / 工作台」领域纯逻辑辅助工具模块：
 * 1. 负责快速创建 `#标签` 解析、多标签交集筛选、全量标签频次聚合与 Markdown 纯文本预览；
 * 2. 通用标签归一化、相对时间格式化与错误提取已收口至 web/utils/FormatUtils.ts 与 ErrorUtils.ts；
 * 3. 调用方：ChecklistSidebar.tsx、ChecklistBoard.tsx。
 */
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 快速创建文本中识别 `#标签` 令牌的正则表达式（要求位于行首或空白之后）。 */
const INLINE_HASH_TAG_RE = /(?:^|\s)#([^\s#]+)/gu;

/** 卡片正文纯文本预览默认最大保留字符数。 */
const DEFAULT_PREVIEW_MAX_LEN = 140;

/** 快速创建栏解析后的标题与标签结构。 */
export interface ParsedQuickCreateResult {
  /** 剥离 `#标签` 并压缩多余空白后的纯任务标题。 */
  readonly title: string;
  /** 从输入文本中提取并去重后的标签数组（不含井号前缀）。 */
  readonly tags: readonly string[];
}

/**
 * 解析单行快速创建输入，自动拆出任务标题与内联 `#标签` 集合。
 * 例如输入「完善文档 #架构 #核心」将拆出标题「完善文档」与标签 ['架构', '核心']。
 * 调用方：web/plugins/checklist/ChecklistBoard.tsx。
 * @param input 包含用户原始输入文本的对象。
 * @returns 拆分后的标题与去重标签数组。
 */
export function parseQuickCreateInput(input: {
  /** 用户输入的单行快建原始文本。 */
  readonly rawText: string;
}): ParsedQuickCreateResult {
  /** 去除首尾空白后的原始输入。 */
  const trimmed = input.rawText.trim();
  if (trimmed.length === 0) return { title: '', tags: [] };

  //==========================================================
  //  1. 扫描并提取全部以空白或行首起头的 `#标签` 令牌
  //==========================================================
  /** 按出现顺序收集的标签原始数组。 */
  const rawTags: string[] = [];
  for (const matched of trimmed.matchAll(INLINE_HASH_TAG_RE)) {
    const tagToken = matched[1];
    if (tagToken !== undefined && tagToken.trim().length > 0) {
      rawTags.push(tagToken);
    }
  }

  //==========================================================
  //  2. 从原文剥离已识别标签令牌并整理干净标题
  //==========================================================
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
 * 调用方：web/plugins/checklist/ChecklistSidebar.tsx。
 * @param input 全量任务列表。
 * @returns 排序后的标签云聚合条目数组。
 */
export function buildTagCloudCounts(input: {
  /** 全量工作清单任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
}): readonly checklistTypes.ChecklistTagCountItem[] {
  /** 各标签名对应的任务计数表。 */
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

  /** 转换为可排序数组并按频次降序排列。 */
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
 * 判断单条任务是否命中实时关键词搜索（匹配标题、正文、标签与全部进展记录块）。
 * @param input 单条任务与已转小写的关键词。
 * @returns 命中任意字段返回 true。
 */
function matchesSearchKeyword(input: {
  /** 待检查的工作清单任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
  /** 已转小写的查询关键词。 */
  readonly lowerKeyword: string;
}): boolean {
  const item = input.item;
  const kw = input.lowerKeyword;
  if (kw.length === 0) return true;

  if (item.title.toLowerCase().includes(kw)) return true;
  if (item.content.toLowerCase().includes(kw)) return true;

  /** 去除前导井号后的标签匹配关键词（支持用户直接搜 `#标签`）。 */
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
 * 按状态筛选、多标签组合（AND / OR）与实时关键词综合过滤工作清单任务。
 * 调用方：web/plugins/checklist/ChecklistBoard.tsx。
 * @param input 全量任务列表及当前筛选条件。
 * @returns 满足全部条件的任务条目数组。
 */
export function filterChecklistItems(input: {
  /** 全量任务条目列表。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前状态筛选值。 */
  readonly statusFilter: checklistTypes.ChecklistStatusFilter;
  /** 已选中的多标签数组。 */
  readonly selectedTags: readonly string[];
  /** 多标签组合逻辑（默认 'and'）。 */
  readonly tagMatchMode?: 'and' | 'or';
  /** 实时检索关键词。 */
  readonly searchKeyword: string;
}): readonly checklistTypes.ChecklistItem[] {

  //==========================================================
  //  1. 预处理关键词与结果数组
  //==========================================================
  /** 去除首尾空白并转小写的查询词。 */
  const lowerKeyword = input.searchKeyword.trim().toLowerCase();
  /** 标签匹配模式（默认交集 AND）。 */
  let matchMode: 'and' | 'or' = 'and';
  if (input.tagMatchMode === 'or') {
    matchMode = 'or';
  }
  /** 筛选通过的任务结果数组。 */
  const matched: checklistTypes.ChecklistItem[] = [];

  //==========================================================
  //  2. 逐条按完成状态、标签组合与关键词进行过滤
  //==========================================================
  for (const item of input.items) {
    if (input.statusFilter === 'todo' && item.done) {
      continue;
    }
    if (input.statusFilter === 'done' && !item.done) {
      continue;
    }

    if (input.selectedTags.length > 0) {
      let tagsMatched = false;
      if (matchMode === 'and') {
        tagsMatched = input.selectedTags.every((reqTag) => item.tags.includes(reqTag));
      }
      if (matchMode === 'or') {
        tagsMatched = input.selectedTags.some((reqTag) => item.tags.includes(reqTag));
      }
      if (!tagsMatched) {
        continue;
      }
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
 * 调用方：web/plugins/checklist/ChecklistBoard.tsx。
 * @param input Markdown 原始文本与可选最大字符数。
 * @returns 干净单行纯文本预览。
 */
export function extractMarkdownPreview(input: {
  /** Markdown 原始正文文本。 */
  readonly markdownText: string;
  /** 可选最大保留字符数（默认 140）。 */
  readonly maxLength?: number;
}): string {
  const raw = input.markdownText.trim();
  if (raw.length === 0) return '';

  /** 本次预览允许保留的最大字符长度。 */
  let maxLen = DEFAULT_PREVIEW_MAX_LEN;
  if (input.maxLength !== undefined && input.maxLength > 0) {
    maxLen = input.maxLength;
  }

  /** 剥离围栏代码块标记、链接语法、标题井号与列表符号后的纯文本。 */
  const stripped = raw
    .replace(/```[\s\S]*?```/gu, ' [代码块] ')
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

  if (stripped.length <= maxLen) return stripped;

  return `${stripped.slice(0, maxLen).trimEnd()}…`;
}
