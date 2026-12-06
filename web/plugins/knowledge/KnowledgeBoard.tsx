/**
 * 积木 AI 「知识库」默认卡片墙总览主区组件（KnowledgeBoard）：
 * 1. 采用 84% 舒适居中宽度（留足 16% 水平呼吸留白），集成计数徽章、列表/画布切换、检索框、刷新与「+ 新建知识」；
 * 2. 已精简移除冗余分类胶囊栏与强行约束徽章，聚焦「掌握度筛选 + 公共 CustomTagCardsBar（且/或组合标签）」；
 * 3. 响应式多列卡片网格展示掌握度徽章、3 行纯文本摘要、可点 #标签、子内容计数与 `+ 子内容`。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx（selectedNodeId === '' 时默认展示）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as customTagCardsBar from '../../shared/CustomTagCardsBar.tsx';
import * as hierarchyLayout from '../../shared/knowledge-graph/KnowledgeHierarchyLayout.ts';
import * as masteryWidgets from '../../shared/knowledge-graph/KnowledgeMasteryWidgets.tsx';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import type * as parentHelper from './KnowledgeParentHelper.ts';
import * as sidebarMod from './KnowledgeSidebar.tsx';

/** 知识库主舞台双视图模式（列表卡片墙 / 知识画布）。 */
export type KnowledgeViewMode = 'board' | 'canvas';

/** 双视图切换分段器组件属性契约。 */
export interface KnowledgeViewModeSwitchProps {
  readonly value: KnowledgeViewMode;                                          /** 当前激活视图模式 */
  readonly onChange: (input: { readonly mode: KnowledgeViewMode }) => void;   /** 切换视图模式回调 */
}

/**
 * 渲染知识库「列表 | 画布」双视图分段切换器。
 * 挂载方：KnowledgeBoard.tsx、KnowledgeCanvasStage.tsx。
 * @param props 当前视图模式与切换回调。
 * @returns 双视图分段切换 JSX 元素。
 */
export function KnowledgeViewModeSwitch(props: KnowledgeViewModeSwitchProps): react.JSX.Element {
  return (
    <div className="jb-know-view-switch" role="group" aria-label="切换知识库展示视图">
      <button
        type="button"
        className="jb-know-view-switch__btn"
        data-active={props.value === 'board'}
        aria-pressed={props.value === 'board'}
        onClick={() => props.onChange({ mode: 'board' })}
      >
        <antdIcons.AppstoreOutlined />
        <span>列表</span>
      </button>
      <button
        type="button"
        className="jb-know-view-switch__btn"
        data-active={props.value === 'canvas'}
        aria-pressed={props.value === 'canvas'}
        onClick={() => props.onChange({ mode: 'canvas' })}
      >
        <antdIcons.PartitionOutlined />
        <span>画布</span>
      </button>
    </div>
  );
}

/** 知识库默认卡片墙组件属性契约。 */
export interface KnowledgeBoardProps {
  readonly bots: readonly types.BotProfile[];                      /** 全部机器人清单 */
  readonly activeBotId: string;                                    /** 当前筛选机器人 ID 或 'all' */
  readonly allNodes: readonly mapTypes.ThinkingNodeItem[];         /** 当前作用域全部知识文档 */
  readonly filteredNodes: readonly mapTypes.ThinkingNodeItem[];    /** 经过滤与排序后的可见文档 */
  readonly allTagNames: readonly string[];                         /** 按频次降序排列的全库标签列表 */
  readonly selectedCategory: string;                               /** URL 兼容激活分类名称（可为空） */
  readonly selectedTags: readonly string[];                        /** 当前激活的标签列表 */
  readonly tagMatchMode: parentHelper.KnowledgeTagMatchMode;       /** 多标签组合逻辑（且 AND / 或 OR） */
  readonly searchKeyword: string;                                  /** 当前检索关键词 */
  readonly viewMode: KnowledgeViewMode;                            /** 当前视图模式 */
  readonly masteryFilter: hierarchyLayout.KnowledgeMasteryFilter;  /** 当前掌握度筛选 */
  readonly masteryCounts: {                                        /** 当前作用域下各掌握度计数 */
    readonly all: number;
    readonly focus: number;
    readonly mastered: number;
  };
  readonly loading: boolean;                                       /** 是否正在加载 */
  readonly onChangeViewMode: (input: { readonly mode: KnowledgeViewMode }) => void; /** 切换视图模式回调 */
  readonly onChangeMasteryFilter: (input: {                       /** 切换掌握度筛选回调 */
    readonly filter: hierarchyLayout.KnowledgeMasteryFilter;
  }) => void;
  readonly onChangeSearch: (input: { readonly keyword: string }) => void; /** 搜索词变更回调 */
  readonly onToggleTag: (input: { readonly tag: string }) => void; /** 点击卡片内标签切换筛选 */
  readonly onApplyCardFilter: (input: {                           /** 自定义标签卡片栏一键应用回调 */
    readonly tags: readonly string[];
    readonly tagMode?: parentHelper.KnowledgeTagMatchMode;
    readonly category: string;
  }) => void;
  readonly onClearFilters: () => void;                             /** 一键清空全部筛选 */
  readonly onRefresh: () => void;                                  /** 刷新知识库列表 */
  readonly onSelectNode: (input: { readonly nodeId: string }) => void; /** 点击卡片打开编辑器 */
  readonly onOpenCreate: () => void;                               /** 打开新建知识弹窗 */
  readonly onQuickAddChild: (input: { readonly parentNode: mapTypes.ThinkingNodeItem }) => void; /** 新增子内容 */
}

/**
 * 渲染知识库默认卡片墙网格工作区。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 * @param props 机器人、全量节点、过滤后节点、分类标签聚合与交互回调。
 * @returns 知识库卡片墙 JSX 元素。
 */
export function KnowledgeBoard(props: KnowledgeBoardProps): react.JSX.Element {
  const botNameMap = react.useMemo(() => new Map(props.bots.map((b) => [b.id, b.name])), [props.bots]);

  const nodeTitleMap = react.useMemo(
    () => new Map(props.allNodes.map((n) => [n.id, n.title])),
    [props.allNodes],
  );

  const childCountMap = react.useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of props.allNodes) {
      if (node.parentId.length > 0 && nodeTitleMap.has(node.parentId)) {
        counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1);
      }
    }
    return counts;
  }, [props.allNodes, nodeTitleMap]);

  const hasFilters =
    props.selectedCategory.trim().length > 0
    || props.selectedTags.length > 0
    || props.searchKeyword.trim().length > 0
    || props.masteryFilter !== 'all';

  let countChipText = String(props.allNodes.length);
  if (props.filteredNodes.length !== props.allNodes.length) {
    countChipText = `${String(props.filteredNodes.length)} / ${String(props.allNodes.length)}`;
  }

  return (
    <main className="jb-know-board" aria-label="知识库卡片墙总览">
      <div className="jb-know-board__inner">
        <header className="jb-know-board__header">
          <div className="jb-know-board__title-wrap">
            <span className="jb-mono-chip" aria-label="知识条目数量">
              {countChipText}
            </span>
            <KnowledgeViewModeSwitch value={props.viewMode} onChange={props.onChangeViewMode} />
          </div>

          <div className="jb-know-board__actions">
            <antd.Input
              size="small"
              allowClear
              className="jb-know-board__search"
              prefix={<antdIcons.SearchOutlined />}
              placeholder="搜索知识标题、正文或 #标签…"
              aria-label="在知识卡片墙检索"
              value={props.searchKeyword}
              onChange={(ev) => props.onChangeSearch({ keyword: ev.target.value })}
            />
            {hasFilters && (
              <antd.Button size="small" icon={<antdIcons.ClearOutlined />} onClick={props.onClearFilters}>
                清空
              </antd.Button>
            )}
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              loading={props.loading}
              onClick={props.onRefresh}
            >
              刷新
            </antd.Button>
            <antd.Button
              size="small"
              type="primary"
              icon={<antdIcons.PlusOutlined />}
              onClick={props.onOpenCreate}
            >
              新建知识
            </antd.Button>
          </div>
        </header>

        <div className="jb-know-board__filter-row">
          <masteryWidgets.KnowledgeMasteryFilterPills
            value={props.masteryFilter}
            counts={props.masteryCounts}
            onChange={props.onChangeMasteryFilter}
          />
        </div>

        <customTagCardsBar.CustomTagCardsBar
          prefKey="kbCustomCards"
          activeTags={props.selectedTags}
          activeTagMode={props.tagMatchMode}
          activeCategory={props.selectedCategory}
          availableTags={props.allTagNames}
          onApplyFilter={({ tags, tagMode, category }) => {
            let nextCategory = '';
            if (category !== undefined) { nextCategory = category; }
            props.onApplyCardFilter({ tags, tagMode, category: nextCategory });
          }}
        />

        {props.loading && props.allNodes.length === 0 && (
          <div className="jb-know-board__empty">
            <antd.Spin />
            <span>正在加载知识库文档…</span>
          </div>
        )}

        {!props.loading && props.allNodes.length === 0 && (
          <div className="jb-know-board__empty">
            <antdIcons.InboxOutlined className="jb-know-board__empty-icon" />
            <strong>知识库还是空的</strong>
            <p>点击右上角「+ 新建知识」，或通过左侧文件夹树沉淀机器人规则与业务知识。</p>
            <antd.Button type="primary" icon={<antdIcons.PlusOutlined />} onClick={props.onOpenCreate}>
              新建第一篇知识
            </antd.Button>
          </div>
        )}

        {!props.loading && props.allNodes.length > 0 && props.filteredNodes.length === 0 && (
          <div className="jb-know-board__empty">
            <antdIcons.SearchOutlined className="jb-know-board__empty-icon" />
            <strong>没有匹配当前筛选条件的知识卡片</strong>
            <p>可放宽关键词、切换分类胶囊或点击下方按钮清空筛选。</p>
            <antd.Button size="small" icon={<antdIcons.ClearOutlined />} onClick={props.onClearFilters}>
              清空筛选条件
            </antd.Button>
          </div>
        )}

        {props.filteredNodes.length > 0 && (
          <div className="jb-know-board__grid" role="list" aria-label="知识卡片网格">
            {props.filteredNodes.map((node) => {
              const excerpt = sidebarMod.extractKnowSummaryExcerpt({ markdownText: node.summary });
              const childCount = childCountMap.get(node.id) ?? 0;
              const relTime = formatUtils.formatRelativeTimeLabel({
                timestamp: sidebarMod.getKnowUpdateTime(node),
              });
              const parentTitle = nodeTitleMap.get(node.parentId);
              const botDisplayName = botNameMap.get(node.botId) ?? node.botId;
              const mastery = hierarchyLayout.resolveKnowledgeMastery({ tags: node.tags });
              return (
                <article
                  key={node.id}
                  role="listitem"
                  className="jb-know-card"
                  data-mastery={mastery}
                  onClick={() => props.onSelectNode({ nodeId: node.id })}
                >
                  <div className="jb-know-card__head">
                    <div className="jb-know-card__badges">
                      <span className={`jb-know-dot jb-know-dot--${node.nodeType}`} aria-hidden="true" />
                      <masteryWidgets.KnowledgeMasteryBadge mastery={mastery} />
                    </div>

                    <button
                      type="button"
                      className="jb-know-card__add-sub"
                      title="为该知识新建子内容"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        props.onQuickAddChild({ parentNode: node });
                      }}
                    >
                      <antdIcons.PlusOutlined />
                      <span>子内容</span>
                    </button>
                  </div>

                  <div className="jb-know-card__title-block">
                    <h3 className="jb-know-card__title">{node.title}</h3>
                    {parentTitle !== undefined && (
                      <div className="jb-know-card__parent">↳ {parentTitle}</div>
                    )}
                  </div>

                  {excerpt.length > 0 && <p className="jb-know-card__excerpt">{excerpt}</p>}
                  {excerpt.length === 0 && (
                    <p className="jb-know-card__excerpt is-empty">暂无正文内容，点击卡片进入编辑…</p>
                  )}

                  <div className="jb-know-card__footer">
                    <div className="jb-know-card__tags">
                      {node.tags.slice(0, 4).map((tag) => {
                        const tagActive = props.selectedTags.includes(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            className="jb-know-card__tag"
                            data-active={tagActive}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              props.onToggleTag({ tag });
                            }}
                          >
                            #{tag}
                          </button>
                        );
                      })}
                      {node.tags.length > 4 && (
                        <span className="jb-know-card__tag-more">+{String(node.tags.length - 4)}</span>
                      )}
                    </div>

                    <div className="jb-know-card__meta">
                      {childCount > 0 && (
                        <span className="jb-know-card__children-pill">
                          <antdIcons.FolderOutlined />
                          <span>子内容 {String(childCount)}</span>
                        </span>
                      )}
                      {props.activeBotId === 'all' && botDisplayName.length > 0 && (
                        <span className="jb-know-card__bot">{botDisplayName}</span>
                      )}
                      {relTime.length > 0 && <span className="jb-know-card__time">{relTime}</span>}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}
