/**
 * 积木 AI 「知识库」左侧 Obsidian 折叠树目录与多维过滤侧栏组件（KnowledgeSidebar）：
 * 1. 顶部 `知识库 (N)` 标题即总览入口按钮（点击返回全部知识总览），已精简去除冗余机器人下拉与总览按钮；
 * 2. `#标签` 多选筛选旁挂载紧凑「且 / 或」组合逻辑切换，支持 N 个标签 AND / OR 实时组合筛选；
 * 3. 基于 parentId 渲染可折叠父子层级树，支持行内直接拖拽挂载到任意合法上级或顶部「拖放到此处设为顶层知识」。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as parentHelper from './KnowledgeParentHelper.ts';

/** 节点类别中文名映射表（自定义分类缺失时的兜底标签）。 */
export const KNOW_TYPE_LABELS: Readonly<Record<mapTypes.ThinkingNodeType, string>> = {
  knowledge: '知识沉淀',
  constraint: '强行约束',
  tool: '工具档案',
  topic: '核心主题',
  execution: '执行经验',
};

/** 节点类别下拉选项列表。 */
export const KNOW_TYPE_OPTIONS = Object.entries(KNOW_TYPE_LABELS).map(([value, label]) => ({
  value: value as mapTypes.ThinkingNodeType,
  label,
}));

const CATEGORY_TO_NODE_TYPE: Readonly<Record<string, mapTypes.ThinkingNodeType>> = {
  知识沉淀: 'knowledge',
  强行约束: 'constraint',
  工具档案: 'tool',
  核心主题: 'topic',
  执行经验: 'execution',
};

const MAX_TREE_DEPTH = 48;
const MAX_VISUAL_INDENT = 4;

/** 提取知识条目最新更新时间戳（用于目录倒序排列）。 */
export function getKnowUpdateTime(node: mapTypes.ThinkingNodeItem): number {
  let updated = 0;
  if (Number.isFinite(node.updatedAt) && node.updatedAt > 0) { updated = node.updatedAt; }
  let created = 0;
  if (Number.isFinite(node.createdAt) && node.createdAt > 0) { created = node.createdAt; }
  return Math.max(updated, created);
}

/** 解析知识文档最终展示分类名（优先自定义 category，缺失回退 nodeType 中文名）。 */
export function getKnowDisplayCategory(node: mapTypes.ThinkingNodeItem): string {
  if (typeof node.category === 'string' && node.category.trim().length > 0) {
    return node.category.trim();
  }
  return KNOW_TYPE_LABELS[node.nodeType];
}

/** 根据分类名称推导兼容性 nodeType 枚举。 */
export function resolveNodeTypeFromCategory(input: {
  readonly category: string;
  readonly fallback?: mapTypes.ThinkingNodeType;
}): mapTypes.ThinkingNodeType {
  const mapped = CATEGORY_TO_NODE_TYPE[input.category.trim()];
  if (mapped !== undefined) return mapped;
  if (input.fallback !== undefined) return input.fallback;

  return 'knowledge';
}

/** 将 Markdown 正文剥离格式符号提取卡片墙用的纯文本摘要。 */
export function extractKnowSummaryExcerpt(input: {
  readonly markdownText: string;
  readonly maxLength?: number;
}): string {
  const raw = input.markdownText.trim();
  if (raw.length === 0) return '';

  let maxLen = 180;
  if (input.maxLength !== undefined && input.maxLength > 0) { maxLen = input.maxLength; }
  const clean = raw
    .replace(/```[\s\S]*?```/gu, ' [代码] ')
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
  if (clean.length <= maxLen) return clean;

  return `${clean.slice(0, maxLen).trimEnd()}…`;
}

/** 构建带环路防护的「子节点 ID -> 有效父节点 ID」安全映射。 */
function buildSafeKnowParentMap(allNodes: readonly mapTypes.ThinkingNodeItem[]): {
  readonly nodeById: ReadonlyMap<string, mapTypes.ThinkingNodeItem>;
  readonly parentById: ReadonlyMap<string, string>;
} {
  const nodeById = new Map<string, mapTypes.ThinkingNodeItem>();
  for (const node of allNodes) {
    if (node.id.length > 0) { nodeById.set(node.id, node); }
  }
  const candParent = new Map<string, string>();
  for (const node of allNodes) {
    const pid = node.parentId.trim();
    if (node.id.length > 0 && pid.length > 0 && pid !== node.id && nodeById.has(pid)) {
      candParent.set(node.id, pid);
    }
  }
  const safeParent = new Map<string, string>();
  for (const node of allNodes) {
    const firstPid = candParent.get(node.id);
    if (firstPid === undefined) { continue; }
    const seen = new Set<string>([node.id]);
    let cur: string | undefined = firstPid;
    let hasCycle = false;
    let steps = 0;
    while (cur !== undefined && steps < MAX_TREE_DEPTH) {
      steps += 1;
      if (seen.has(cur)) { hasCycle = true; break; }
      seen.add(cur);
      cur = candParent.get(cur);
    }
    if (!hasCycle) { safeParent.set(node.id, firstPid); }
  }
  return { nodeById, parentById: safeParent };
}

/** 提取目标知识节点从根文档到直接父文档的有序祖先链（供面包屑导航）。 */
export function collectKnowledgeAncestors(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly targetId: string;
}): readonly mapTypes.ThinkingNodeItem[] {
  const { nodeById, parentById } = buildSafeKnowParentMap(input.allNodes);
  const chain: mapTypes.ThinkingNodeItem[] = [];
  const seen = new Set<string>([input.targetId]);
  let cur = parentById.get(input.targetId);
  let steps = 0;
  while (cur !== undefined && steps < MAX_TREE_DEPTH) {
    steps += 1;
    if (seen.has(cur)) { break; }
    seen.add(cur);
    const parentNode = nodeById.get(cur);
    if (parentNode === undefined) { break; }
    chain.push(parentNode);
    cur = parentById.get(cur);
  }
  chain.reverse();
  return chain;
}

/** 左侧 Obsidian 树形目录单行渲染数据结构。 */
export interface KnowledgeTreeRow {
  readonly node: mapTypes.ThinkingNodeItem;     /** 知识文档节点 */
  readonly depth: number;                       /** 树层级深度（根为 0） */
  readonly hasChildren: boolean;                /** 当前可见子节点是否存在 */
  readonly childCount: number;                  /** 全量直接子节点数 */
  readonly isCollapsed: boolean;                /** 是否折叠收起 */
  readonly isDirectMatch: boolean;              /** 是否直接命中当前筛选 */
  readonly guideContinues: readonly boolean[];  /** 祖先层缩进连接线延续标记 */
}

/** 按父子层级排序并展开 Obsidian 目录树渲染行。 */
export function buildKnowledgeTreeRows(input: {
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];
  readonly directMatchIds: ReadonlySet<string>;
  readonly collapsedIds: ReadonlySet<string>;
  readonly forceExpand: boolean;
}): readonly KnowledgeTreeRow[] {
  if (input.allNodes.length === 0 || input.directMatchIds.size === 0) return [];

  const { parentById } = buildSafeKnowParentMap(input.allNodes);
  const totalChildCounts = new Map<string, number>();
  for (const node of input.allNodes) {
    const pid = parentById.get(node.id);
    if (pid !== undefined) {
      totalChildCounts.set(pid, (totalChildCounts.get(pid) ?? 0) + 1);
    }
  }

  const keptIds = new Set<string>();
  for (const hitId of input.directMatchIds) {
    let cur: string | undefined = hitId;
    let steps = 0;
    while (cur !== undefined && steps < MAX_TREE_DEPTH) {
      steps += 1;
      if (keptIds.has(cur)) { break; }
      keptIds.add(cur);
      cur = parentById.get(cur);
    }
  }

  const roots: mapTypes.ThinkingNodeItem[] = [];
  const childrenMap = new Map<string, mapTypes.ThinkingNodeItem[]>();
  for (const node of input.allNodes) {
    if (!keptIds.has(node.id)) { continue; }
    const pid = parentById.get(node.id);
    if (pid !== undefined && keptIds.has(pid)) {
      let bucket = childrenMap.get(pid);
      if (bucket === undefined) { bucket = []; childrenMap.set(pid, bucket); }
      bucket.push(node);
      continue;
    }
    roots.push(node);
  }

  const compareNodes = (a: mapTypes.ThinkingNodeItem, b: mapTypes.ThinkingNodeItem): number => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;

    const diff = getKnowUpdateTime(b) - getKnowUpdateTime(a);
    if (diff !== 0) return diff;

    return b.id.localeCompare(a.id);
  };
  roots.sort(compareNodes);
  for (const kids of childrenMap.values()) { kids.sort(compareNodes); }

  const rows: KnowledgeTreeRow[] = [];
  const visited = new Set<string>();
  const visit = (args: {
    readonly cur: mapTypes.ThinkingNodeItem;
    readonly depth: number;
    readonly isLastChild: boolean;
    readonly guideContinues: readonly boolean[];
  }): void => {
    if (visited.has(args.cur.id)) return;

    visited.add(args.cur.id);
    const kids = childrenMap.get(args.cur.id);
    const hasChildren = kids !== undefined && kids.length > 0;
    const isCollapsed = hasChildren && !input.forceExpand && input.collapsedIds.has(args.cur.id);
    rows.push({
      node: args.cur,
      depth: args.depth,
      hasChildren,
      childCount: totalChildCounts.get(args.cur.id) ?? 0,
      isCollapsed,
      isDirectMatch: input.directMatchIds.has(args.cur.id),
      guideContinues: args.guideContinues,
    });
    if (!hasChildren || isCollapsed || kids === undefined) return;

    let nextGuides = args.guideContinues;
    if (args.depth > 0) { nextGuides = [...args.guideContinues, !args.isLastChild]; }
    for (let idx = 0; idx < kids.length; idx += 1) {
      const kid = kids[idx];
      if (kid !== undefined) {
        visit({ cur: kid, depth: args.depth + 1, isLastChild: idx === kids.length - 1, guideContinues: nextGuides });
      }
    }
  };

  for (let idx = 0; idx < roots.length; idx += 1) {
    const r = roots[idx];
    if (r !== undefined) {
      visit({ cur: r, depth: 0, isLastChild: idx === roots.length - 1, guideContinues: [] });
    }
  }
  return rows;
}

/** 知识库左侧目录组件属性契约。 */
export interface KnowledgeSidebarProps {
  readonly totalCount: number;                                                   /** 全量文档条数 */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];                       /** 全量知识文档列表 */
  readonly filteredNodes: readonly mapTypes.ThinkingNodeItem[];                  /** 过滤命中的文档列表 */
  readonly selectedNodeId: string;                                               /** 当前选中条目 ID */
  readonly tagOptions: readonly { readonly value: string; readonly label: string }[]; /** 标签统计选项 */
  readonly selectedTags: readonly string[];                                      /** 已选筛选标签 */
  readonly tagMatchMode: parentHelper.KnowledgeTagMatchMode;                     /** 多标签组合逻辑（and / or） */
  readonly selectedCategory: string;                                             /** 已选分类名 */
  readonly searchKeyword: string;                                                /** 当前检索词 */
  readonly loading: boolean;                                                     /** 加载中状态 */
  readonly onChangeTags: (input: { readonly tags: readonly string[] }) => void;  /** 标签筛选回调 */
  readonly onToggleTagMatchMode: () => void;                                     /** 切换标签且/或逻辑回调 */
  readonly onChangeSearch: (input: { readonly keyword: string }) => void;        /** 检索词变更回调 */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void;           /** 选中文档或返回总览 */
  readonly onOpenCreate: () => void;                                             /** 打开新建弹窗回调 */
  readonly onQuickAddChild: (input: { readonly parentNode: mapTypes.ThinkingNodeItem }) => void; /** 新增子内容 */
  readonly onReparentNode: (input: {                                            /** 拖拽调整所属上级回调 */
    readonly nodeId: string;
    readonly nextParentId: string;
  }) => void;
}

/**
 * 渲染知识库左侧 Obsidian 文件夹树形目录（含可点击 `知识库 (N)` 总览标题、且/或标签切换与拖拽挂载）。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 * @param props 全量节点、过滤态、组合逻辑与拖拽挂载交互回调。
 * @returns 知识库侧边栏 JSX 元素。
 */
export function KnowledgeSidebar(props: KnowledgeSidebarProps): react.JSX.Element {
  const [collapsedIds, setCollapsedIds] = react.useState<ReadonlySet<string>>(() => new Set());
  const [draggingNodeId, setDraggingNodeId] = react.useState<string>('');
  const [dropTargetId, setDropTargetId] = react.useState<string | null>(null);

  const hasActiveFilter =
    props.selectedTags.length > 0
    || props.selectedCategory.trim().length > 0
    || props.searchKeyword.trim().length > 0;

  const blockedDropIds = react.useMemo(() => {
    if (draggingNodeId.length === 0) return new Set<string>();

    const desc = parentHelper.collectDescendantIds({
      allNodes: props.allNodes,
      rootId: draggingNodeId,
    });
    const blocked = new Set<string>(desc);
    blocked.add(draggingNodeId);
    return blocked;
  }, [draggingNodeId, props.allNodes]);

  const treeRows = react.useMemo(() => {
    const matchIds = new Set(props.filteredNodes.map((n) => n.id));
    return buildKnowledgeTreeRows({
      allNodes: props.allNodes,
      directMatchIds: matchIds,
      collapsedIds,
      forceExpand: hasActiveFilter,
    });
  }, [props.allNodes, props.filteredNodes, collapsedIds, hasActiveFilter]);

  const toggleCollapse = (input: { readonly ev: react.MouseEvent; readonly nodeId: string }): void => {
    input.ev.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(input.nodeId)) {
        next.delete(input.nodeId);
        return next;
      }
      next.add(input.nodeId);
      return next;
    });
  };

  const resolveDragSourceId = (ev: react.DragEvent): string => {
    if (draggingNodeId.length > 0) return draggingNodeId;

    return ev.dataTransfer.getData('text/plain').trim();
  };

  let tagModeLabel = '且';
  let tagModeTitle = '当前：同时包含全部所选标签（且 AND），点击切换为「或」';
  if (props.tagMatchMode === 'or') {
    tagModeLabel = '或';
    tagModeTitle = '当前：包含任一所选标签（或 OR），点击切换为「且」';
  }

  return (
    <div className="jb-know-sidebar__inner">
      <div className="jb-know-sidebar__top">
        <div className="jb-section-head">
          <button
            type="button"
            className="jb-know-title-btn"
            data-active={props.selectedNodeId === ''}
            aria-pressed={props.selectedNodeId === ''}
            title="点击返回全部知识总览"
            onClick={() => props.onSelectNode({ nodeId: '' })}
          >
            <antdIcons.ReadOutlined />
            <span>知识库 ({String(props.totalCount)})</span>
          </button>
          <span className="jb-section-head__actions">
            <antd.Button size="small" type="primary" icon={<antdIcons.PlusOutlined />} onClick={props.onOpenCreate}>
              新建知识
            </antd.Button>
          </span>
        </div>

        <div className="jb-know-sidebar__tag-row">
          <antd.Select<string[]>
            mode="multiple"
            size="small"
            allowClear
            showSearch={{ optionFilterProp: 'label' }}
            virtual
            maxTagCount="responsive"
            popupMatchSelectWidth={false}
            className="jb-know-sidebar__tag-select"
            placeholder={`筛选 #标签 (全部 ${String(props.tagOptions.length)})`}
            aria-label="按标签筛选知识库条目"
            value={[...props.selectedTags]}
            options={[...props.tagOptions]}
            onChange={(vals) => props.onChangeTags({ tags: vals })}
          />
          <button
            type="button"
            className="jb-tag-mode-btn"
            data-mode={props.tagMatchMode}
            aria-label="切换标签且/或组合筛选"
            title={tagModeTitle}
            onClick={props.onToggleTagMatchMode}
          >
            {tagModeLabel}
          </button>
        </div>

        <antd.Input
          size="small"
          allowClear
          prefix={<antdIcons.SearchOutlined />}
          placeholder="搜索标题、正文或标签…"
          aria-label="关键词检索知识库"
          value={props.searchKeyword}
          onChange={(ev) => props.onChangeSearch({ keyword: ev.target.value })}
        />
      </div>

      <div className="jb-know-sidebar__list" role="tree" aria-label="知识库树形文件夹目录">
        {draggingNodeId.length > 0 && (
          <div
            className="jb-know-sidebar__root-drop"
            data-drop-target={dropTargetId === ''}
            onDragOver={(ev) => {
              ev.preventDefault();
              ev.dataTransfer.dropEffect = 'move';
              if (dropTargetId !== '') { setDropTargetId(''); }
            }}
            onDragLeave={(ev) => {
              const nextRelated = ev.relatedTarget;
              if (nextRelated instanceof Node && ev.currentTarget.contains(nextRelated)) return;

              if (dropTargetId === '') { setDropTargetId(null); }
            }}
            onDrop={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const sourceId = resolveDragSourceId(ev);
              setDraggingNodeId('');
              setDropTargetId(null);
              if (sourceId.length > 0) {
                props.onReparentNode({ nodeId: sourceId, nextParentId: '' });
              }
            }}
          >
            <antdIcons.VerticalAlignTopOutlined />
            <span>拖放到此处设为顶层知识</span>
          </div>
        )}

        {props.loading && treeRows.length === 0 && (
          <div className="jb-know-sidebar__empty">
            <antd.Spin size="small" />
            <span>正在加载知识库…</span>
          </div>
        )}

        {!props.loading && treeRows.length === 0 && (
          <div className="jb-empty-hint">
            {props.totalCount === 0 && '暂无知识条目，点击上方「+ 新建知识」开始沉淀'}
            {props.totalCount > 0 && '未找到匹配的知识条目，可调整筛选条件'}
          </div>
        )}

        {treeRows.map((row) => {
          const item = row.node;
          const isSelected = item.id === props.selectedNodeId;
          const visualDepth = Math.min(row.depth, MAX_VISUAL_INDENT);
          const canDropHere = draggingNodeId.length > 0 && !blockedDropIds.has(item.id);
          let chevronAriaLabel = '收起子内容';
          if (row.isCollapsed) { chevronAriaLabel = '展开子内容'; }
          return (
            <div
              key={item.id}
              role="treeitem"
              tabIndex={0}
              draggable
              aria-selected={isSelected}
              className="jb-know-tree-row"
              data-active={isSelected}
              data-context-only={!row.isDirectMatch}
              data-dragging={draggingNodeId === item.id}
              data-drop-target={canDropHere && dropTargetId === item.id}
              title={`${item.title}（支持拖拽调整所属上级）`}
              onClick={() => props.onSelectNode({ nodeId: item.id })}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault();
                  props.onSelectNode({ nodeId: item.id });
                }
              }}
              onDragStart={(ev) => {
                ev.dataTransfer.effectAllowed = 'move';
                ev.dataTransfer.setData('text/plain', item.id);
                setDraggingNodeId(item.id);
                setDropTargetId(null);
              }}
              onDragEnd={() => {
                setDraggingNodeId('');
                setDropTargetId(null);
              }}
              onDragOver={(ev) => {
                if (!canDropHere) return;

                ev.preventDefault();
                ev.dataTransfer.dropEffect = 'move';
                if (dropTargetId !== item.id) { setDropTargetId(item.id); }
              }}
              onDragLeave={(ev) => {
                const nextRelated = ev.relatedTarget;
                if (nextRelated instanceof Node && ev.currentTarget.contains(nextRelated)) return;

                if (dropTargetId === item.id) { setDropTargetId(null); }
              }}
              onDrop={(ev) => {
                if (!canDropHere) return;

                ev.preventDefault();
                ev.stopPropagation();
                const sourceId = resolveDragSourceId(ev);
                setDraggingNodeId('');
                setDropTargetId(null);
                if (sourceId.length === 0 || sourceId === item.id || blockedDropIds.has(item.id)) {
                  return;
                }

                setCollapsedIds((prev) => {
                  if (!prev.has(item.id)) return prev;

                  const next = new Set(prev);
                  next.delete(item.id);
                  return next;
                });
                props.onReparentNode({ nodeId: sourceId, nextParentId: item.id });
              }}
            >
              {visualDepth > 0 && (
                <span className="jb-know-tree-row__guides" aria-hidden="true">
                  {Array.from({ length: visualDepth }, (_, idx) => (
                    <span key={String(idx)} className="jb-know-tree-row__indent" />
                  ))}
                </span>
              )}

              {row.hasChildren && (
                <button
                  type="button"
                  className="jb-know-tree-row__chevron"
                  aria-label={chevronAriaLabel}
                  onClick={(ev) => toggleCollapse({ ev, nodeId: item.id })}
                >
                  {row.isCollapsed && <antdIcons.CaretRightOutlined />}
                  {!row.isCollapsed && <antdIcons.CaretDownOutlined />}
                </button>
              )}
              {!row.hasChildren && <span className="jb-know-tree-row__leaf-spacer" aria-hidden="true" />}

              <span className={`jb-know-dot jb-know-dot--${item.nodeType}`} aria-hidden="true" />
              <span className="jb-know-tree-row__title">{item.title}</span>

              {row.childCount > 0 && <span className="jb-know-tree-row__count">{String(row.childCount)}</span>}

              <button
                type="button"
                className="jb-know-tree-row__add"
                aria-label={`在 ${item.title} 下添加子内容`}
                title="添加子内容"
                onClick={(ev) => {
                  ev.stopPropagation();
                  props.onQuickAddChild({ parentNode: item });
                }}
              >
                <antdIcons.PlusOutlined />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
