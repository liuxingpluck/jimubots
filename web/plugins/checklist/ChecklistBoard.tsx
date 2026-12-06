/**
 * 积木 AI 「工作清单 / 工作台」中间工作台主区组件（ChecklistBoard）：
 * 1. 全区居中留足 16% 水平呼吸留白（width: 84%, max-width: 1320px），支持「卡片墙（默认）」与「树形列表」双视图切换；
 * 2. 顶栏下方紧邻挂载公共 CustomTagCardsBar，支持自定义标签筛选卡片一键过滤；
 * 3. 「卡片墙」模式以响应式网格展示任务完成勾、标题、Markdown 摘要、#标签、子任务进度与前 2 条直属子任务预览及 `+ 子任务`。
 * 挂载方：web/plugins/checklist/ChecklistView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as customTagCardsBar from '../../shared/CustomTagCardsBar.tsx';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as createModal from './ChecklistCreateModal.tsx';
import * as helpers from './ChecklistHelpers.ts';
import * as treeHelper from './ChecklistTreeHelper.ts';

const STATUS_HEADER_TITLE_MAP: Readonly<Record<checklistTypes.ChecklistStatusFilter, string>> = {
  todo: '未完成任务',
  all: '全部任务',
  done: '已完成任务',
};

const MAX_VISUAL_INDENT_DEPTH = 4;

/** 单个卡片或树形行共用的交互上下文。 */
interface CardRenderCtx {
  readonly selectedItemId: string;
  readonly selectedTags: readonly string[];
  readonly togglingId: string;
  readonly itemById: ReadonlyMap<string, checklistTypes.ChecklistItem>;
  readonly directChildrenById: ReadonlyMap<string, readonly checklistTypes.ChecklistItem[]>;
  readonly statsById: ReadonlyMap<string, treeHelper.ChecklistSubtaskStats>;
  readonly onSelect: (input: { readonly itemId: string }) => void;
  readonly onToggleDone: (input: {
    readonly ev: react.MouseEvent<HTMLButtonElement>;
    readonly item: checklistTypes.ChecklistItem;
  }) => void;
  readonly onToggleTag: (input: { readonly tag: string }) => void;
  readonly onRequestSubtask: (input: { readonly itemId: string }) => void;
}

/** 渲染卡片墙与树形列表共用的底部 `#标签` 与子任务/记录块/相对时间元信息区。 */
function renderTaskCardFooter(input: {
  readonly item: checklistTypes.ChecklistItem;
  readonly subtaskTotal: number;
  readonly subtaskDone: number;
  readonly timeText: string;
  readonly maxTags?: number;
  readonly ctx: CardRenderCtx;
}): react.JSX.Element {
  const { item, subtaskTotal, subtaskDone, timeText, maxTags, ctx } = input;
  let visibleTags = item.tags;
  let extraCount = 0;
  if (maxTags !== undefined && item.tags.length > maxTags) {
    visibleTags = item.tags.slice(0, maxTags);
    extraCount = item.tags.length - maxTags;
  }

  return (
    <div className="jb-chk-card__footer">
      <div className="jb-chk-card__tags">
        {visibleTags.map((tag) => (
          <button
            key={tag}
            type="button"
            className="jb-chk-card-tag"
            data-active={ctx.selectedTags.includes(tag)}
            title={`点击切换 #${tag} 标签筛选`}
            onClick={(ev) => { ev.stopPropagation(); ctx.onToggleTag({ tag }); }}
          >
            #{tag}
          </button>
        ))}
        {extraCount > 0 && <span className="jb-chk-grid-card__tagmore">+{String(extraCount)}</span>}
      </div>

      <div className="jb-chk-card__meta">
        {subtaskTotal > 0 && (
          <span
            className="jb-chk-subtask-progress-pill"
            data-all-done={subtaskDone === subtaskTotal}
            title={`已完成 ${String(subtaskDone)} / 共 ${String(subtaskTotal)} 个子任务`}
          >
            <antdIcons.NodeIndexOutlined />
            <span>子任务 {String(subtaskDone)}/{String(subtaskTotal)}</span>
          </span>
        )}
        {item.blocks.length > 0 && (
          <span className="jb-chk-card__blocks-badge" title="关联进展记录块数量">
            <antdIcons.MessageOutlined />
            <span>{String(item.blocks.length)}</span>
          </span>
        )}
        {timeText.length > 0 && <span className="jb-chk-card__time">{timeText}</span>}
      </div>
    </div>
  );
}

/** 渲染「卡片墙」模式下的单张响应式任务卡片。 */
function renderGridTaskCard(input: {
  readonly item: checklistTypes.ChecklistItem;
  readonly ctx: CardRenderCtx;
}): react.JSX.Element {
  const { item, ctx } = input;
  const isSelected = item.id === ctx.selectedItemId;
  const previewText = helpers.extractMarkdownPreview({ markdownText: item.content, maxLength: 140 });
  const timeText = formatUtils.formatRelativeTimeLabel({ timestamp: item.updatedAt });
  const directSubs = ctx.directChildrenById.get(item.id) ?? [];
  const stats = ctx.statsById.get(item.id);
  let subtaskTotal = 0;
  let subtaskDone = 0;
  if (stats !== undefined) {
    subtaskTotal = stats.subtaskTotal;
    subtaskDone = stats.subtaskDone;
  }

  let parentTitle = '';
  if (item.parentId !== null) {
    const parentObj = ctx.itemById.get(item.parentId);
    if (parentObj !== undefined) { parentTitle = parentObj.title; }
  }
  let toggleAriaLabel = '标记任务为已完成';
  if (item.done) { toggleAriaLabel = '将任务重新标为未完成'; }

  return (
    <article
      key={item.id}
      role="listitem"
      className="jb-chk-grid-card"
      data-active={isSelected}
      data-done={item.done}
      onClick={() => ctx.onSelect({ itemId: item.id })}
    >
      <div className="jb-chk-grid-card__top">
        <button
          type="button"
          className="jb-chk-card__check"
          data-checked={item.done}
          disabled={ctx.togglingId === item.id}
          aria-label={toggleAriaLabel}
          title={toggleAriaLabel}
          onClick={(ev) => ctx.onToggleDone({ ev, item })}
        >
          {item.done && <antdIcons.CheckOutlined />}
        </button>

        <div className="jb-chk-grid-card__heading">
          <div className="jb-chk-card__title">{item.title}</div>
          {parentTitle.length > 0 && <div className="jb-chk-grid-card__parent">↳ {parentTitle}</div>}
        </div>

        <button
          type="button"
          className="jb-chk-card__add-sub"
          title="为该任务快速添加子任务"
          onClick={(ev) => {
            ev.stopPropagation();
            ctx.onRequestSubtask({ itemId: item.id });
          }}
        >
          <antdIcons.PlusOutlined />
          <span>子任务</span>
        </button>
      </div>

      {previewText.length > 0 && <div className="jb-chk-grid-card__preview">{previewText}</div>}

      {directSubs.length > 0 && (
        <div className="jb-chk-grid-card__sublist" aria-label="直属子任务预览">
          {directSubs.slice(0, 2).map((sub) => (
            <div key={sub.id} className="jb-chk-grid-card__subitem" data-done={sub.done}>
              <span className="jb-chk-grid-card__subdot" aria-hidden="true">
                {sub.done && <antdIcons.CheckOutlined />}
              </span>
              <span className="jb-chk-grid-card__subtitle">{sub.title}</span>
            </div>
          ))}
          {directSubs.length > 2 && (
            <div className="jb-chk-grid-card__submore">还有 {String(directSubs.length - 2)} 项子任务…</div>
          )}
        </div>
      )}

      {renderTaskCardFooter({ item, subtaskTotal, subtaskDone, timeText, maxTags: 4, ctx })}
    </article>
  );
}

/**
 * 渲染工作清单中间工作台（居中 84% 宽 + 自定义标签卡片 + 卡片墙/树形列表双视图）。
 * 挂载方：web/plugins/checklist/ChecklistView.tsx。
 * @returns 中间工作台主舞台 JSX 元素。
 */
export function ChecklistBoard(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅工作清单任务列表、筛选状态与读写动作
  //==========================================================
  const items = checklistStore.useChecklistStore((state) => state.items);
  const selectedItemId = checklistStore.useChecklistStore((state) => state.selectedItemId);
  const statusFilter = checklistStore.useChecklistStore((state) => state.statusFilter);
  const selectedTags = checklistStore.useChecklistStore((state) => state.selectedTags);
  const tagMatchMode = checklistStore.useChecklistStore((state) => state.tagMatchMode);
  const searchKeyword = checklistStore.useChecklistStore((state) => state.searchKeyword);
  const loading = checklistStore.useChecklistStore((state) => state.loading);
  const errorMessage = checklistStore.useChecklistStore((state) => state.errorMessage);
  const loadItems = checklistStore.useChecklistStore((state) => state.loadItems);
  const clearError = checklistStore.useChecklistStore((state) => state.clearError);
  const selectItem = checklistStore.useChecklistStore((state) => state.selectItem);
  const requestSubtaskFocus = checklistStore.useChecklistStore((state) => state.requestSubtaskFocus);
  const toggleTagFilter = checklistStore.useChecklistStore((state) => state.toggleTagFilter);
  const toggleTagMatchMode = checklistStore.useChecklistStore((state) => state.toggleTagMatchMode);
  const applyTagFilter = checklistStore.useChecklistStore((state) => state.applyTagFilter);
  const clearAllFilters = checklistStore.useChecklistStore((state) => state.clearAllFilters);
  const createItem = checklistStore.useChecklistStore((state) => state.createItem);
  const toggleItemDone = checklistStore.useChecklistStore((state) => state.toggleItemDone);

  const [viewMode, setViewMode] = react.useState<'grid' | 'tree'>('grid');
  const [quickInput, setQuickInput] = react.useState<string>('');
  const [quickCreating, setQuickCreating] = react.useState<boolean>(false);
  const [createModalOpen, setCreateModalOpen] = react.useState<boolean>(false);
  const [togglingId, setTogglingId] = react.useState<string>('');
  const [collapsedIds, setCollapsedIds] = react.useState<ReadonlySet<string>>(() => new Set());

  //==========================================================
  //  2. 构建树形行、卡片墙列表、直属子任务映射与标签统计
  //==========================================================
  const treeRows = react.useMemo(() => treeHelper.buildChecklistTreeRows({
    items, statusFilter, selectedTags, tagMatchMode, searchKeyword, collapsedIds,
  }), [items, statusFilter, selectedTags, tagMatchMode, searchKeyword, collapsedIds]);

  const directMatches = react.useMemo(() => helpers.filterChecklistItems({
    items, statusFilter, selectedTags, tagMatchMode, searchKeyword,
  }), [items, statusFilter, selectedTags, tagMatchMode, searchKeyword]);

  const itemById = react.useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);

  const directChildrenById = react.useMemo(() => {
    const map = new Map<string, checklistTypes.ChecklistItem[]>();
    for (const item of items) {
      if (item.parentId === null || item.parentId.length === 0) {
        continue;
      }
      let list = map.get(item.parentId);
      if (list === undefined) { list = []; map.set(item.parentId, list); }
      list.push(item);
    }
    return map;
  }, [items]);

  const statsById = react.useMemo(() => treeHelper.computeChecklistStatsMap({ items }), [items]);

  const allTagNames = react.useMemo(
    () => helpers.buildTagCloudCounts({ items }).map((entry) => entry.tag),
    [items],
  );

  const hasSearchOrTagFilter = searchKeyword.trim().length > 0 || selectedTags.length > 0;
  let gridItems: readonly checklistTypes.ChecklistItem[] = [];
  if (hasSearchOrTagFilter || statusFilter === 'done') {
    gridItems = directMatches;
  }
  if (!hasSearchOrTagFilter && statusFilter !== 'done') {
    gridItems = treeRows.filter((row) => row.depth === 0).map((row) => row.item);
  }

  let visibleCount = gridItems.length;
  if (viewMode === 'tree') { visibleCount = treeRows.length; }

  const parsedQuick = react.useMemo(
    () => helpers.parseQuickCreateInput({ rawText: quickInput }),
    [quickInput],
  );
  const headerTitle = STATUS_HEADER_TITLE_MAP[statusFilter];

  //==========================================================
  //  3. 处理单行回车快建、完成勾选与树形折叠交互
  //==========================================================
  const handleQuickCreate = async (): Promise<void> => {
    if (quickCreating) return;

    const cleanRaw = quickInput.trim();
    if (cleanRaw.length === 0) return;

    const parsed = helpers.parseQuickCreateInput({ rawText: cleanRaw });
    if (parsed.title.length === 0) {
      void antdMsg.warning('请输入任务标题，再通过 #标签 自动归类');
      return;
    }
    setQuickCreating(true);
    try {
      const created = await createItem({ title: parsed.title, tags: parsed.tags, done: false });
      setQuickInput('');
      void antdMsg.success(`已创建任务「${created.title}」`);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setQuickCreating(false);
    }
  };

  const handleToggleDone = async (input: {
    readonly ev: react.MouseEvent<HTMLButtonElement>;
    readonly item: checklistTypes.ChecklistItem;
  }): Promise<void> => {
    input.ev.stopPropagation();
    if (togglingId === input.item.id) return;

    setTogglingId(input.item.id);
    try {
      await toggleItemDone({ id: input.item.id, done: !input.item.done });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setTogglingId('');
    }
  };

  const handleToggleCollapse = (input: {
    readonly ev: react.MouseEvent<HTMLButtonElement>;
    readonly itemId: string;
  }): void => {
    input.ev.stopPropagation();
    setCollapsedIds((prev) => {
      const next = new Set<string>(prev);
      if (next.has(input.itemId)) {
        next.delete(input.itemId);
        return next;
      }
      next.add(input.itemId);
      return next;
    });
  };

  const cardCtx: CardRenderCtx = {
    selectedItemId,
    selectedTags,
    togglingId,
    itemById,
    directChildrenById,
    statsById,
    onSelect: ({ itemId }) => selectItem({ itemId }),
    onToggleDone: (args) => void handleToggleDone(args),
    onToggleTag: ({ tag }) => toggleTagFilter({ tag }),
    onRequestSubtask: ({ itemId }) => requestSubtaskFocus({ itemId }),
  };

  return (
    <main className="jb-chat-stage jb-chk-stage" aria-label="工作清单工作台">
      <div className="jb-chk-board__inner">
        <header className="jb-chk-board__header">
          <div className="jb-context-bar__bot">
            <antdIcons.CheckSquareOutlined className="jb-chk-context-bar__icon" />
            <span className="jb-context-bar__bot-name">{headerTitle}</span>
            <span className="jb-mono-chip">
              {String(visibleCount)} / {String(items.length)}
            </span>

            {selectedTags.length > 1 && (
              <button
                type="button"
                className="jb-tag-mode-btn"
                data-mode={tagMatchMode}
                title="点击切换标签「且 / 或」组合逻辑"
                onClick={toggleTagMatchMode}
              >
                {tagMatchMode === 'and' && '且'}
                {tagMatchMode === 'or' && '或'}
              </button>
            )}
            {selectedTags.map((tag) => (
              <antd.Tag
                key={tag}
                color="cyan"
                closable
                className="jb-chk-active-filter-tag"
                onClose={(ev) => {
                  ev.preventDefault();
                  toggleTagFilter({ tag });
                }}
              >
                #{tag}
              </antd.Tag>
            ))}
          </div>

          <div className="jb-context-bar__actions">
            <div className="jb-chk-view-switch" role="group" aria-label="切换任务视图模式">
              <button
                type="button" className="jb-chk-view-switch__btn" data-active={viewMode === 'grid'}
                onClick={() => setViewMode('grid')}
              >
                <antdIcons.AppstoreOutlined /><span>卡片墙</span>
              </button>
              <button
                type="button" className="jb-chk-view-switch__btn" data-active={viewMode === 'tree'}
                onClick={() => setViewMode('tree')}
              >
                <antdIcons.ApartmentOutlined /><span>树形列表</span>
              </button>
            </div>

            <antd.Button type="primary" size="small" icon={<antdIcons.PlusOutlined />}
              onClick={() => setCreateModalOpen(true)}>新建任务</antd.Button>
            <antd.Button size="small" icon={<antdIcons.ReloadOutlined />} loading={loading}
              onClick={() => void loadItems({ silent: false })}>刷新</antd.Button>
          </div>
        </header>

        <div className="jb-chk-custom-cards-wrap">
          <customTagCardsBar.CustomTagCardsBar
            prefKey="checklistCustomCards"
            activeTags={selectedTags}
            activeTagMode={tagMatchMode}
            availableTags={allTagNames}
            onApplyFilter={({ tags, tagMode }) => applyTagFilter({ tags, tagMode })}
          />
        </div>

        <section className="jb-chk-quickbar" aria-label="快速创建任务栏">
          <div className="jb-chk-quickbar__row">
            <antd.Input
              value={quickInput} disabled={quickCreating}
              prefix={<antdIcons.PlusOutlined className="jb-chk-quickbar__plus" />}
              placeholder="快速创建任务，输入 #标签 自动归类（例如：完善文档 #架构 #核心），回车提交…"
              aria-label="单行快速创建任务"
              onChange={(ev) => setQuickInput(ev.target.value)}
              onPressEnter={() => void handleQuickCreate()}
            />
            <antd.Button type="primary" loading={quickCreating} disabled={quickInput.trim().length === 0}
              onClick={() => void handleQuickCreate()}>快建</antd.Button>
          </div>

          {parsedQuick.tags.length > 0 && (
            <div className="jb-chk-quickbar__preview">
              <span className="jb-chk-quickbar__preview-label">将自动附加标签：</span>
              {parsedQuick.tags.map((tag) => (
                <span key={tag} className="jb-chk-card-tag jb-chk-card-tag--preview">#{tag}</span>
              ))}
            </div>
          )}
        </section>

        {errorMessage.length > 0 && (
          <div className="jb-chk-error-wrap">
            <antd.Alert
              type="error" showIcon closable message={errorMessage} onClose={clearError}
              action={<antd.Button size="small" onClick={() => void loadItems({ silent: false })}>重试</antd.Button>}
            />
          </div>
        )}

        {loading && items.length === 0 && (
          <div className="jb-chk-empty-state"><antd.Spin /><span>正在加载工作清单任务…</span></div>
        )}

        {!loading && items.length === 0 && (
          <div className="jb-chk-empty-state">
            <antdIcons.InboxOutlined className="jb-chk-empty-state__icon" />
            <div className="jb-chk-empty-state__title">工作清单还是空的</div>
            <div className="jb-chk-empty-state__desc">
              在上方输入框键入标题并回车即可快建任务，输入 #标签 会自动聚合到左侧筛选云。
            </div>
            <antd.Button type="primary" size="small" icon={<antdIcons.PlusOutlined />}
              onClick={() => setCreateModalOpen(true)}>新建第一条任务</antd.Button>
          </div>
        )}

        {!loading && items.length > 0 && visibleCount === 0 && (
          <div className="jb-chk-empty-state">
            <antdIcons.SearchOutlined className="jb-chk-empty-state__icon" />
            <div className="jb-chk-empty-state__title">当前筛选条件下没有匹配的任务</div>
            <div className="jb-chk-empty-state__desc">
              可以放宽关键词、调整标签组合条件，或切换到「全部任务」查看已完成事项。
            </div>
            <antd.Button size="small" icon={<antdIcons.ClearOutlined />} onClick={clearAllFilters}>
              清空筛选
            </antd.Button>
          </div>
        )}

        {viewMode === 'grid' && gridItems.length > 0 && (
          <div className="jb-chk-grid" role="list" aria-label="任务卡片墙">
            {gridItems.map((item) => renderGridTaskCard({ item, ctx: cardCtx }))}
          </div>
        )}

        {viewMode === 'tree' && treeRows.length > 0 && (
          <div className="jb-chk-card-list" role="list" aria-label="父子树形任务列表">
            {treeRows.map((row) => {
              const item = row.item;
              const isSelected = item.id === selectedItemId;
              const previewText = helpers.extractMarkdownPreview({ markdownText: item.content });
              const timeText = formatUtils.formatRelativeTimeLabel({ timestamp: item.updatedAt });
              const visualDepth = Math.min(row.depth, MAX_VISUAL_INDENT_DEPTH);
              const guideLevels = row.guideContinues.slice(0, Math.max(0, visualDepth - 1));
              let toggleAriaLabel = '标记任务为已完成';
              if (item.done) { toggleAriaLabel = '将任务重新标为未完成'; }
              let collapseLabel = '折叠子任务';
              if (row.isCollapsed) { collapseLabel = '展开子任务'; }

              return (
                <div key={item.id} role="listitem" className="jb-chk-tree-row">
                  {visualDepth > 0 && (
                    <span className="jb-chk-tree-row__guides" aria-hidden="true">
                      {guideLevels.map((continues, gIdx) => {
                        let guideCls = 'jb-chk-tree-row__guide-col';
                        if (continues) { guideCls += ' has-line'; }
                        return <span key={String(gIdx)} className={guideCls} />;
                      })}
                      <span className="jb-chk-tree-row__elbow" data-last={row.isLastChild} />
                    </span>
                  )}

                  <article
                    className="jb-chk-card"
                    data-active={isSelected}
                    data-done={item.done}
                    data-child={visualDepth > 0}
                    data-context-only={!row.isDirectMatch}
                    onClick={() => selectItem({ itemId: item.id })}
                  >
                    <div className="jb-chk-card__lead">
                      {row.hasChildren && (
                        <button
                          type="button"
                          className="jb-chk-card__collapse"
                          aria-expanded={!row.isCollapsed}
                          aria-label={collapseLabel}
                          title={collapseLabel}
                          onClick={(ev) => handleToggleCollapse({ ev, itemId: item.id })}
                        >
                          {row.isCollapsed && <antdIcons.CaretRightOutlined />}
                          {!row.isCollapsed && <antdIcons.CaretDownOutlined />}
                        </button>
                      )}

                      <button
                        type="button"
                        className="jb-chk-card__check"
                        data-checked={item.done}
                        disabled={togglingId === item.id}
                        aria-label={toggleAriaLabel}
                        title={toggleAriaLabel}
                        onClick={(ev) => void handleToggleDone({ ev, item })}
                      >
                        {item.done && <antdIcons.CheckOutlined />}
                      </button>
                    </div>

                    <div className="jb-chk-card__body">
                      <div className="jb-chk-card__title-row">
                        <div className="jb-chk-card__title">{item.title}</div>
                        <button
                          type="button"
                          className="jb-chk-card__add-sub"
                          title="为该任务快速添加子任务"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            requestSubtaskFocus({ itemId: item.id });
                          }}
                        >
                          <antdIcons.PlusOutlined />
                          <span>子任务</span>
                        </button>
                      </div>

                      {previewText.length > 0 && <div className="jb-chk-card__preview">{previewText}</div>}
                      {renderTaskCardFooter({
                        item,
                        subtaskTotal: row.stats.subtaskTotal,
                        subtaskDone: row.stats.subtaskDone,
                        timeText,
                        ctx: cardCtx,
                      })}
                    </div>
                  </article>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <createModal.ChecklistCreateModal open={createModalOpen} onClose={() => setCreateModalOpen(false)} />
    </main>
  );
}
