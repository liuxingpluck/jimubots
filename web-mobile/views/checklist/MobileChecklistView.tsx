/**
 * 积木 AI 独立手机端「工作清单」主视图组件：
 * 1. 顶部提供「未完成 / 全部 / 已完成」状态分段切换、横向滚动标签过滤条与关键词检索框；
 * 2. 提供快速创建框（支持 `#标签` 自动解析预览）与「+ 新建」完整弹窗入口；
 * 3. 基于 ChecklistTreeHelper 渲染真实父子树形缩进列表，支持折叠/展开、进度胶囊与就地「+ 子任务」；
 * 4. 挂载方：web-mobile/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as helpers from './ChecklistHelpers.ts';
import * as treeHelper from './ChecklistTreeHelper.ts';
import * as createModal from './MobileChecklistCreateModal.tsx';
import * as detailPage from './MobileChecklistDetailPage.tsx';
import * as treeCard from './MobileChecklistTreeCard.tsx';

/**
 * 渲染手机端「工作清单」树形主界面与全屏详情滑出编辑页。
 * 挂载方：web-mobile/App.tsx。
 * @returns 工作清单视图 JSX 元素。
 */
export function MobileChecklistView(): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅工作清单全量状态与筛选/快速操作动作
  //==========================================================
  const items = checklistStore.useChecklistStore((state) => state.items);
  const selectedItemId = checklistStore.useChecklistStore((state) => state.selectedItemId);
  const statusFilter = checklistStore.useChecklistStore((state) => state.statusFilter);
  const selectedTags = checklistStore.useChecklistStore((state) => state.selectedTags);
  const searchKeyword = checklistStore.useChecklistStore((state) => state.searchKeyword);
  const loading = checklistStore.useChecklistStore((state) => state.loading);
  const errorMessage = checklistStore.useChecklistStore((state) => state.errorMessage);
  const loadItems = checklistStore.useChecklistStore((state) => state.loadItems);
  const clearError = checklistStore.useChecklistStore((state) => state.clearError);
  const selectItem = checklistStore.useChecklistStore((state) => state.selectItem);
  const setStatusFilter = checklistStore.useChecklistStore((state) => state.setStatusFilter);
  const toggleTagFilter = checklistStore.useChecklistStore((state) => state.toggleTagFilter);
  const setSearchKeyword = checklistStore.useChecklistStore((state) => state.setSearchKeyword);
  const clearAllFilters = checklistStore.useChecklistStore((state) => state.clearAllFilters);
  const createItem = checklistStore.useChecklistStore((state) => state.createItem);
  const toggleItemDone = checklistStore.useChecklistStore((state) => state.toggleItemDone);

  const [quickInput, setQuickInput] = react.useState<string>('');
  const [quickCreating, setQuickCreating] = react.useState<boolean>(false);
  const [createModalOpen, setCreateModalOpen] = react.useState<boolean>(false);
  const [togglingId, setTogglingId] = react.useState<string>('');
  const [collapsedIds, setCollapsedIds] = react.useState<ReadonlySet<string>>(() => new Set<string>());
  const [quickSubtaskParentId, setQuickSubtaskParentId] = react.useState<string>('');
  const [quickSubtaskDraft, setQuickSubtaskDraft] = react.useState<string>('');
  const [creatingSubtask, setCreatingSubtask] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (items.length === 0) {
      void loadItems({ silent: false });
    }
  }, [items.length, loadItems]);

  //==========================================================
  //  2. 计算状态计数、标签云频次、树形折叠列表与选中详情对象
  //==========================================================
  const todoCount = react.useMemo(() => {
    return items.filter((item) => !item.done).length;
  }, [items]);

  const doneCount = items.length - todoCount;

  const tagCounts = react.useMemo(() => {
    return helpers.buildTagCloudCounts({ items });
  }, [items]);

  const treeRows = react.useMemo(() => {
    return treeHelper.buildChecklistTreeRows({
      items,
      statusFilter,
      selectedTags,
      searchKeyword,
      collapsedIds,
    });
  }, [items, statusFilter, selectedTags, searchKeyword, collapsedIds]);

  const parsedQuick = react.useMemo(() => {
    return helpers.parseQuickCreateInput({ rawText: quickInput });
  }, [quickInput]);

  const selectedItem = react.useMemo(() => {
    if (selectedItemId.length === 0) return undefined;

    return items.find((it) => it.id === selectedItemId);
  }, [items, selectedItemId]);

  //==========================================================
  //  3. 处理顶部快速创建、折叠展开、就地新建子任务与勾选完成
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
      const created = await createItem({
        title: parsed.title,
        tags: parsed.tags,
        done: false,
      });
      setQuickInput('');
      void antdMsg.success(`已创建任务「${created.title}」`);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setQuickCreating(false);
    }
  };

  const handleToggleDone = async (
    ev: react.MouseEvent<HTMLButtonElement>,
    item: checklistTypes.ChecklistItem,
  ): Promise<void> => {
    ev.stopPropagation();
    if (togglingId === item.id) return;

    setTogglingId(item.id);
    try {
      await toggleItemDone({ id: item.id, done: !item.done });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setTogglingId('');
    }
  };

  const handleToggleCollapse = (itemId: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
        return next;
      }
      next.add(itemId);
      return next;
    });
  };

  const handleOpenQuickSubtask = (parentId: string): void => {
    if (quickSubtaskParentId === parentId) {
      setQuickSubtaskParentId('');
      setQuickSubtaskDraft('');
      return;
    }
    setCollapsedIds((prev) => {
      if (!prev.has(parentId)) return prev;

      const next = new Set(prev);
      next.delete(parentId);
      return next;
    });
    setQuickSubtaskParentId(parentId);
    setQuickSubtaskDraft('');
  };

  const handleSubmitQuickSubtask = async (parentId: string): Promise<void> => {
    const cleanTitle = quickSubtaskDraft.trim();
    if (cleanTitle.length === 0 || creatingSubtask) return;

    setCreatingSubtask(true);
    try {
      await createItem({
        title: cleanTitle,
        parentId,
        done: false,
        openDetail: false,
      });
      setCollapsedIds((prev) => {
        if (!prev.has(parentId)) return prev;

        const next = new Set(prev);
        next.delete(parentId);
        return next;
      });
      setQuickSubtaskDraft('');
      setQuickSubtaskParentId('');
      if (statusFilter === 'done') {
        void antdMsg.success('已添加子任务（切换至「未完成」或「全部」即可查看）');
        return;
      }
      void antdMsg.success('已添加子任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '添加子任务失败' }));
    } finally {
      setCreatingSubtask(false);
    }
  };

  const hasActiveFilter = selectedTags.length > 0 || searchKeyword.trim().length > 0;

  return (
    <section className="jb-m-checklist-view" aria-label="手机端工作清单视图">
      <div className="jb-m-chk-filters">
        <div className="jb-m-chk-status-row">
          <antd.Segmented
            block
            value={statusFilter}
            options={[
              { label: `未完成 (${String(todoCount)})`, value: 'todo' },
              { label: `全部 (${String(items.length)})`, value: 'all' },
              { label: `已完成 (${String(doneCount)})`, value: 'done' },
            ]}
            onChange={(val) => {
              if (val === 'todo' || val === 'all' || val === 'done') {
                setStatusFilter({ status: val });
              }
            }}
          />
        </div>

        <div className="jb-m-chk-search-row">
          <antd.Input
            allowClear
            prefix={<antdIcons.SearchOutlined />}
            placeholder="搜索标题、正文、#标签或进展…"
            value={searchKeyword}
            onChange={(ev) => setSearchKeyword({ keyword: ev.target.value })}
          />
          <antd.Button
            type="primary"
            icon={<antdIcons.PlusOutlined />}
            onClick={() => setCreateModalOpen(true)}
          >
            新建
          </antd.Button>
        </div>

        {tagCounts.length > 0 && (
          <div className="jb-m-chk-tag-strip" role="group" aria-label="标签多选筛选">
            {tagCounts.map((tc) => {
              const active = selectedTags.includes(tc.tag);
              let tagClass = 'jb-m-chk-tag-pill';
              if (active) {
                tagClass += ' is-active';
              }
              return (
                <button
                  key={tc.tag}
                  type="button"
                  className={tagClass}
                  onClick={() => toggleTagFilter({ tag: tc.tag })}
                >
                  <span>#{tc.tag}</span>
                  <span className="jb-m-chk-tag-pill__cnt">{String(tc.count)}</span>
                </button>
              );
            })}
            {hasActiveFilter && (
              <button
                type="button"
                className="jb-m-chk-tag-pill jb-m-chk-tag-pill--clear"
                onClick={clearAllFilters}
              >
                <antdIcons.ClearOutlined />
                <span>清空</span>
              </button>
            )}
          </div>
        )}

        <div className="jb-m-chk-quickbar">
          <div className="jb-m-chk-quickbar__row">
            <antd.Input
              value={quickInput}
              disabled={quickCreating}
              prefix={<antdIcons.PlusOutlined className="jb-icon-cyan" />}
              placeholder="快速添加：输入标题 #标签，回车即建…"
              onChange={(ev) => setQuickInput(ev.target.value)}
              onPressEnter={() => void handleQuickCreate()}
            />
            <antd.Button
              type="primary"
              ghost
              loading={quickCreating}
              disabled={quickInput.trim().length === 0}
              onClick={() => void handleQuickCreate()}
            >
              快建
            </antd.Button>
          </div>

          {parsedQuick.tags.length > 0 && (
            <div className="jb-m-chk-quickbar__tags">
              <span>识别标签：</span>
              {parsedQuick.tags.map((tag) => (
                <antd.Tag key={tag} color="cyan" className="jb-tag-tight">
                  #{tag}
                </antd.Tag>
              ))}
            </div>
          )}
        </div>
      </div>

      {errorMessage.length > 0 && (
        <div className="jb-m-alert-wrap">
          <antd.Alert
            type="error"
            showIcon
            closable
            message={errorMessage}
            onClose={clearError}
            action={
              <antd.Button size="small" onClick={() => void loadItems({ silent: false })}>
                重试
              </antd.Button>
            }
          />
        </div>
      )}

      <div className="jb-m-chk-list" role="list" aria-label="手机端树形任务卡片列表">
        {loading && items.length === 0 && (
          <div className="jb-m-center-state">
            <antd.Spin size="small" />
            <span>正在加载工作清单任务…</span>
          </div>
        )}

        {!loading && items.length === 0 && (
          <div className="jb-m-ws-empty">
            <antdIcons.InboxOutlined className="jb-m-ws-empty__icon" />
            <p className="jb-m-ws-empty__text">
              工作清单还是空的，使用上方快建栏或「新建」按钮添加第一条任务。
            </p>
          </div>
        )}

        {!loading && items.length > 0 && treeRows.length === 0 && (
          <div className="jb-m-ws-empty">
            <antdIcons.SearchOutlined className="jb-m-ws-empty__icon" />
            <p className="jb-m-ws-empty__text">当前筛选条件下暂无匹配任务。</p>
            <antd.Button size="small" icon={<antdIcons.ClearOutlined />} onClick={clearAllFilters}>
              恢复默认筛选
            </antd.Button>
          </div>
        )}

        {treeRows.map((row) => (
          <treeCard.MobileChecklistTreeCard
            key={row.item.id}
            row={row}
            toggling={togglingId === row.item.id}
            quickSubtaskOpen={quickSubtaskParentId === row.item.id}
            quickSubtaskDraft={quickSubtaskDraft}
            creatingSubtask={creatingSubtask}
            onSelectItem={(itemId) => selectItem({ itemId })}
            onToggleDone={(ev, targetItem) => void handleToggleDone(ev, targetItem)}
            onToggleCollapse={handleToggleCollapse}
            onOpenQuickSubtask={handleOpenQuickSubtask}
            onChangeQuickSubtaskDraft={setQuickSubtaskDraft}
            onSubmitQuickSubtask={(parentId) => void handleSubmitQuickSubtask(parentId)}
            onCancelQuickSubtask={() => {
              setQuickSubtaskParentId('');
              setQuickSubtaskDraft('');
            }}
          />
        ))}
      </div>

      <createModal.MobileChecklistCreateModal
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
      />

      <detailPage.MobileChecklistDetailPage item={selectedItem} />
    </section>
  );
}
