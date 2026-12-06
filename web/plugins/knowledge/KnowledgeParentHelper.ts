/**
 * 积木 AI 「知识库」父子层级防环校验、上级选项构造与检索过滤纯函数辅助模块（KnowledgeParentHelper）：
 * 1. 导出 collectDescendantIds / buildValidParentOptions / isValidReparentTarget 供编辑器与拖拽树共用；
 * 2. 导出标签统计、分类选项、双向链接候选与知识条目多维过滤（支持 N 标签且 AND / 或 OR），大幅精简 KnowledgeView.tsx。
 * 调用方：KnowledgeView.tsx、KnowledgeSidebar.tsx、KnowledgeEditorPane.tsx。
 */
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 多标签组合筛选逻辑枚举（且 AND / 或 OR）。 */
export type KnowledgeTagMatchMode = 'and' | 'or';

/** 下拉选择器单条标准候选项结构。 */
export interface KnowledgeSelectOption {
  readonly value: string; /** 选项唯一值（节点 ID 或分类名） */
  readonly label: string; /** 带路径或分类提示的可读文本 */
}

const KNOW_TYPE_LABELS: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀',
  constraint: '强行约束',
  tool: '工具档案',
  topic: '核心主题',
  execution: '执行经验',
};

const MAX_ANCESTOR_HOPS = 12;

/** 提取知识条目展示分类名（与 KnowledgeSidebar 规则保持一致）。 */
function getCategoryLabel(node: mapTypes.ThinkingNodeItem): string {
  if (typeof node.category === 'string' && node.category.trim().length > 0) {
    return node.category.trim();
  }
  return KNOW_TYPE_LABELS[node.nodeType];
}

/** 提取知识条目最新时间戳（用于目录与卡片墙降序排列）。 */
function getUpdateStamp(node: mapTypes.ThinkingNodeItem): number {
  let updated = 0;
  if (Number.isFinite(node.updatedAt) && node.updatedAt > 0) {
    updated = node.updatedAt;
  }
  let created = 0;
  if (Number.isFinite(node.createdAt) && node.createdAt > 0) {
    created = node.createdAt;
  }
  return Math.max(updated, created);
}

/**
 * 基于 BFS 收集指定知识节点的全部后代子孙节点 ID 集合（含环路免疫，不含 rootId 自身）。
 * @param input 全量知识节点数组与目标根节点 ID。
 * @returns 全部子孙节点 ID 只读集合。
 */
export function collectDescendantIds(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; /** 全量知识文档数组 */
  readonly rootId: string;                                  /** 目标根节点唯一 ID */
}): ReadonlySet<string> {
  const cleanRoot = input.rootId.trim();
  const descendants = new Set<string>();
  if (cleanRoot.length === 0) return descendants;

  const childrenMap = new Map<string, string[]>();
  for (const node of input.allNodes) {
    const pid = node.parentId.trim();
    if (node.id.length === 0 || pid.length === 0 || pid === node.id) {
      continue;
    }
    let list = childrenMap.get(pid);
    if (list === undefined) {
      list = [];
      childrenMap.set(pid, list);
    }
    list.push(node.id);
  }

  const queue: string[] = [cleanRoot];
  let cursorIdx = 0;
  while (cursorIdx < queue.length) {
    const curId = queue[cursorIdx];
    cursorIdx += 1;
    if (curId === undefined) {
      continue;
    }
    const kids = childrenMap.get(curId);
    if (kids === undefined) {
      continue;
    }
    for (const kidId of kids) {
      if (!descendants.has(kidId) && kidId !== cleanRoot) {
        descendants.add(kidId);
        queue.push(kidId);
      }
    }
  }
  return descendants;
}

/**
 * 校验将 `nodeId` 重新挂载到 `nextParentId`（空串表示顶层）是否合法且无环路。
 * @param input 全量节点数组、当前节点 ID 与目标上级节点 ID。
 * @returns 允许调整上级返回 true，否则返回 false。
 */
export function isValidReparentTarget(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; /** 全量知识文档数组 */
  readonly nodeId: string;                                  /** 待移动的知识节点 ID */
  readonly nextParentId: string;                            /** 目标上级节点 ID（空串设为顶层） */
}): boolean {
  const cleanNodeId = input.nodeId.trim();
  const cleanTarget = input.nextParentId.trim();
  if (cleanNodeId.length === 0 || cleanTarget === cleanNodeId) return false;

  const current = input.allNodes.find((item) => item.id === cleanNodeId);
  if (current === undefined) return false;
  if (current.parentId.trim() === cleanTarget) return false;
  if (cleanTarget.length === 0) return true;

  const targetExists = input.allNodes.some((item) => item.id === cleanTarget);
  if (!targetExists) return false;

  const descendants = collectDescendantIds({ allNodes: input.allNodes, rootId: cleanNodeId });
  return !descendants.has(cleanTarget);
}

/**
 * 为指定知识节点构造合法「所属上级」可搜索下拉选项列表（自动剔除自身及全部子孙，并附带路径层级提示）。
 * @param input 全量知识节点数组与当前编辑节点 ID。
 * @returns 首项为「顶层知识（无上级）」的可选父节点选项数组。
 */
export function buildValidParentOptions(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; /** 全量知识文档数组 */
  readonly currentNodeId: string;                           /** 当前正在编辑的知识节点 ID */
}): KnowledgeSelectOption[] {
  const cleanCurrent = input.currentNodeId.trim();
  const blockedIds = collectDescendantIds({ allNodes: input.allNodes, rootId: cleanCurrent });
  const nodeById = new Map(input.allNodes.map((item) => [item.id, item]));

  const resolveAncestorHint = (node: mapTypes.ThinkingNodeItem): string => {
    const trail: string[] = [];
    const seen = new Set<string>([node.id]);
    let pid = node.parentId.trim();
    let hops = 0;
    while (pid.length > 0 && hops < MAX_ANCESTOR_HOPS && !seen.has(pid)) {
      hops += 1;
      seen.add(pid);
      const pNode = nodeById.get(pid);
      if (pNode === undefined) {
        break;
      }
      trail.push(pNode.title);
      pid = pNode.parentId.trim();
    }
    if (trail.length === 0) return '顶层';

    trail.reverse();
    return trail.join(' / ');
  };

  const candidates = input.allNodes
    .filter((item) => item.id.length > 0 && item.id !== cleanCurrent && !blockedIds.has(item.id))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
    .map((item) => ({
      value: item.id,
      label: `${item.title}（${resolveAncestorHint(item)}）`,
    }));

  return [{ value: '', label: '顶层知识（无上级）' }, ...candidates];
}

/**
 * 按分类、N 个标签（支持且 AND / 或 OR）与关键词过滤知识文档并按最新更新时间降序排列。
 * @param input 全量节点与当前多维过滤条件。
 * @returns 过滤并排序后的知识文档只读数组。
 */
export function filterAndSortKnowledgeNodes(input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[]; /** 当前全量知识文档列表 */
  readonly selectedCategory: string;                    /** 当前选中分类名称 */
  readonly selectedTags: readonly string[];             /** 当前选中的 #标签 数组 */
  readonly tagMatchMode: KnowledgeTagMatchMode;         /** 多标签组合逻辑（and / or） */
  readonly searchKeyword: string;                       /** 当前实时搜索关键词 */
}): readonly mapTypes.ThinkingNodeItem[] {
  const cleanKw = input.searchKeyword.trim().toLowerCase();
  const cleanCat = input.selectedCategory.trim();

  const filtered = input.nodes.filter((item) => {
    if (cleanCat.length > 0 && getCategoryLabel(item) !== cleanCat && !item.tags.includes(cleanCat)) {
      return false;
    }

    if (input.selectedTags.length > 0) {
      let tagHit = false;
      if (input.tagMatchMode === 'and') {
        tagHit = input.selectedTags.every((t) => item.tags.includes(t));
      }
      if (input.tagMatchMode === 'or') {
        tagHit = input.selectedTags.some((t) => item.tags.includes(t));
      }
      if (!tagHit) return false;
    }

    if (cleanKw.length === 0) return true;

    const catText = getCategoryLabel(item);
    const haystack = `${item.title} ${item.summary} ${catText} ${item.tags.join(' ')} ${item.toolName}`.toLowerCase();
    return haystack.includes(cleanKw);
  });

  return [...filtered].sort((a, b) => {
    const diff = getUpdateStamp(b) - getUpdateStamp(a);
    if (diff !== 0) return diff;

    return b.id.localeCompare(a.id);
  });
}

/**
 * 聚合全量知识文档中的 #标签 出现频次并输出下拉筛选选项（频次降序、中文字典序）。
 * @param input 全量知识文档数组。
 * @returns 带频次展示文本的标签选项数组。
 */
export function buildKnowledgeTagOptions(input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[]; /** 全量知识文档数组 */
}): readonly { readonly value: string; readonly label: string; readonly rawTag: string }[] {
  const counts = new Map<string, number>();
  for (const item of input.nodes) {
    for (const tag of formatUtils.normalizeTagList({ raw: item.tags })) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => {
      if (a[1] !== b[1]) return b[1] - a[1];

      return a[0].localeCompare(b[0], 'zh-CN');
    })
    .map(([tag, cnt]) => ({ value: tag, label: `#${tag} (${String(cnt)})`, rawTag: tag }));
}

/**
 * 合并预设类型名、现有文档分类与服务端额外分类生成无重分类下拉选项列表。
 * @param input 全量知识节点与服务端额外分类名数组。
 * @returns 分类选项数组。
 */
export function buildKnowledgeCategoryOptions(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; /** 全量知识文档数组 */
  readonly extraCategories: readonly string[];           /** 服务端聚合的额外分类列表 */
}): KnowledgeSelectOption[] {
  const seen = new Set<string>(Object.values(KNOW_TYPE_LABELS));
  for (const item of input.allNodes) {
    seen.add(getCategoryLabel(item));
  }
  for (const extraCat of input.extraCategories) {
    if (extraCat.trim().length > 0) {
      seen.add(extraCat.trim());
    }
  }
  return [...seen].map((cat) => ({ value: cat, label: cat }));
}

/**
 * 生成可建立双向链接 `[[关联知识]]` 的候选文档选项列表（剔除当前自身文档）。
 * @param input 全量知识节点与当前编辑节点 ID。
 * @returns 双链候选项数组。
 */
export function buildKnowledgeLinkOptions(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[]; /** 全量知识文档数组 */
  readonly currentNodeId: string;                           /** 当前编辑节点 ID */
}): KnowledgeSelectOption[] {
  return input.allNodes
    .filter((other) => other.id !== input.currentNodeId)
    .map((other) => ({
      value: other.id,
      label: `[[${other.title}]]`,
    }));
}

/**
 * 按掌握度过滤条件筛选基础过滤结果（封装供 KnowledgeView 直接调用）。
 * @param input 基础节点列表与掌握度筛选枚举。
 * @returns 满足掌握度条件的知识文档数组。
 */
export function filterNodesByMastery(input: {
  readonly nodes: readonly mapTypes.ThinkingNodeItem[];   /** 经过分类/标签/关键词筛选的节点 */
  readonly masteryFilter: hierarchyLayout.KnowledgeMasteryFilter; /** 掌握度筛选态 */
}): readonly mapTypes.ThinkingNodeItem[] {
  return input.nodes.filter((item) =>
    hierarchyLayout.matchesMasteryFilter({ tags: item.tags, filter: input.masteryFilter }),
  );
}
