/**
 * 积木 AI 独立手机端工作区树形会话目录纯数据构建辅助模块：
 * 1. 按 parentSessionId / forkFromSessionId / fork 边组装父子树形层级（根对话倒序，子会话正序展开）；
 * 2. 支持关键词搜索自动保留命中节点及其全部祖先路径、已归档显隐过滤与环路防死循环保护；
 * 3. 调用方：web-mobile/views/workspaces/MobileWorkspaceTreeView.tsx。
 */
import type * as wsTypes from '../../types/WorkspaceTypes.ts';

/** 树行单节点渲染元数据。 */
export interface TreeRenderItem {
  /** 对应的会话节点数据。 */
  readonly node: wsTypes.SessionMapNode;
  /** 树层级深度（根节点为 0）。 */
  readonly depth: number;
  /** 是否挂接在父节点下（非根节点）。 */
  readonly hasParent: boolean;
  /** 在同级兄弟中是否为最后一个节点。 */
  readonly isLastChild: boolean;
  /** 祖先各级是否仍有后续兄弟（true 表示需绘制竖向延续线）。 */
  readonly guideContinues: readonly boolean[];
}

/**
 * 判断单个会话节点是否处于已归档/已删除隐藏态。
 * 调用方：MobileWorkspaceTreeView.tsx 及本模块。
 * @param node 会话节点对象。
 * @returns 已归档返回 true。
 */
export function isNodeArchived(node: wsTypes.SessionMapNode): boolean {
  return node.archived === true || node.state === 'archived';
}

/**
 * 解析节点指向的有效父会话编号（内部辅助）。
 * @param input 目标节点、当前候选节点 ID 集合与边列表索引。
 * @returns 父会话 ID，不存在返回空串。
 */
function resolveValidParentId(input: {
  readonly node: wsTypes.SessionMapNode;
  readonly nodeIds: ReadonlySet<string>;
  readonly edgeParentById: ReadonlyMap<string, string>;
}): string {
  const { node, nodeIds, edgeParentById } = input;
  if (typeof node.parentSessionId === 'string') {
    const pId = node.parentSessionId.trim();
    if (pId.length > 0 && pId !== node.id && nodeIds.has(pId)) return pId;
  }
  if (node.forkFromSessionId !== null) {
    const fId = node.forkFromSessionId.trim();
    if (fId.length > 0 && fId !== node.id && nodeIds.has(fId)) return fId;
  }
  const edgeParent = edgeParentById.get(node.id);
  if (edgeParent !== undefined && edgeParent !== node.id && nodeIds.has(edgeParent)) {
    return edgeParent;
  }
  return '';
}

/**
 * 判断节点是否匹配搜索关键词（内部辅助）。
 * @param input 会话节点与小写裁剪关键词。
 * @returns 命中返回 true。
 */
function matchesSearchKeyword(input: {
  readonly node: wsTypes.SessionMapNode;
  readonly lowerKeyword: string;
}): boolean {
  const { node, lowerKeyword } = input;
  const haystacks = [
    node.title,
    node.promptPreview,
    node.replyPreview,
    node.id,
    node.model,
    node.botId,
    node.botName,
  ];
  for (const field of haystacks) {
    if (typeof field === 'string' && field.toLowerCase().includes(lowerKeyword)) return true;
  }
  return false;
}

/**
 * 按父子层级与时间顺序构建树形扁平渲染行序列。
 * 调用方：web-mobile/views/workspaces/MobileWorkspaceTreeView.tsx。
 * @param input 原始节点列表、边列表、关键词与归档显示开关。
 * @returns 带缩进层级与引导线标记的渲染行列表。
 */
export function buildSessionTreeRows(input: {
  /** 工作区全部会话节点。 */
  readonly nodes: readonly wsTypes.SessionMapNode[];
  /** 工作区边集合。 */
  readonly edges: readonly wsTypes.SessionMapEdge[];
  /** 关键词过滤文本。 */
  readonly searchKeyword: string;
  /** 是否显示已归档节点。 */
  readonly includeArchived: boolean;
}): readonly TreeRenderItem[] {
  let baseNodes = input.nodes;
  if (!input.includeArchived) {
    baseNodes = input.nodes.filter((item) => !isNodeArchived(item));
  }
  if (baseNodes.length === 0) return [];

  const edgeParentById = new Map<string, string>();
  for (const edge of input.edges) {
    if (edge.kind === 'fork' && !edgeParentById.has(edge.target)) {
      edgeParentById.set(edge.target, edge.source);
    }
  }

  const baseIdSet = new Set<string>(baseNodes.map((item) => item.id));
  const rawParentById = new Map<string, string>();
  for (const item of baseNodes) {
    const pId = resolveValidParentId({ node: item, nodeIds: baseIdSet, edgeParentById });
    if (pId.length > 0) {
      rawParentById.set(item.id, pId);
    }
  }

  let visibleNodes = baseNodes;
  const cleanKeyword = input.searchKeyword.trim().toLowerCase();
  if (cleanKeyword.length > 0) {
    const keptIds = new Set<string>();
    for (const item of baseNodes) {
      if (!matchesSearchKeyword({ node: item, lowerKeyword: cleanKeyword })) {
        continue;
      }
      let cursor: string | undefined = item.id;
      let guard = 0;
      while (cursor !== undefined && cursor.length > 0 && guard < 40) {
        guard += 1;
        if (keptIds.has(cursor)) {
          break;
        }
        keptIds.add(cursor);
        cursor = rawParentById.get(cursor);
      }
    }
    visibleNodes = baseNodes.filter((item) => keptIds.has(item.id));
  }
  if (visibleNodes.length === 0) return [];

  const visibleIds = new Set<string>(visibleNodes.map((item) => item.id));
  const childrenByParent = new Map<string, wsTypes.SessionMapNode[]>();
  const roots: wsTypes.SessionMapNode[] = [];

  for (const item of visibleNodes) {
    const pId = rawParentById.get(item.id);
    if (pId !== undefined && visibleIds.has(pId)) {
      let bucket = childrenByParent.get(pId);
      if (bucket === undefined) {
        bucket = [];
        childrenByParent.set(pId, bucket);
      }
      bucket.push(item);
      continue;
    }
    roots.push(item);
  }

  roots.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;

    return b.id.localeCompare(a.id);
  });

  for (const kids of childrenByParent.values()) {
    kids.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

      return a.id.localeCompare(b.id);
    });
  }

  const rows: TreeRenderItem[] = [];
  const visited = new Set<string>();

  const visit = (args: {
    readonly cur: wsTypes.SessionMapNode;
    readonly depth: number;
    readonly hasParent: boolean;
    readonly isLastChild: boolean;
    readonly guideContinues: readonly boolean[];
  }): void => {
    if (visited.has(args.cur.id)) return;

    visited.add(args.cur.id);
    rows.push({
      node: args.cur,
      depth: args.depth,
      hasParent: args.hasParent,
      isLastChild: args.isLastChild,
      guideContinues: args.guideContinues,
    });

    const kids = childrenByParent.get(args.cur.id);
    if (kids === undefined || kids.length === 0) return;

    let nextGuides = args.guideContinues;
    if (args.depth > 0) {
      nextGuides = [...args.guideContinues, !args.isLastChild];
    }
    for (let idx = 0; idx < kids.length; idx += 1) {
      const child = kids[idx];
      if (child === undefined) {
        continue;
      }
      visit({
        cur: child,
        depth: args.depth + 1,
        hasParent: true,
        isLastChild: idx === kids.length - 1,
        guideContinues: nextGuides,
      });
    }
  };

  for (let idx = 0; idx < roots.length; idx += 1) {
    const rootNode = roots[idx];
    if (rootNode !== undefined) {
      visit({
        cur: rootNode,
        depth: 0,
        hasParent: false,
        isLastChild: idx === roots.length - 1,
        guideContinues: [],
      });
    }
  }

  for (const extra of visibleNodes) {
    if (!visited.has(extra.id)) {
      visit({ cur: extra, depth: 0, hasParent: false, isLastChild: true, guideContinues: [] });
    }
  }
  return rows;
}
