/**
 * 积木 AI 「工作清单 / 工作台」父任务面包屑与直属子任务交互区块组件（ChecklistSubtaskSection）：
 * 1. ChecklistParentBreadcrumb：展示祖先任务可点击面包屑（点击直跳父任务）及「升为根任务」按钮；
 * 2. ChecklistSubtaskSection：展示「子任务（已完成/总数）」清单（实时勾选 done、点击进入详情、标签摘要、
 *    确认删除）以及顶部单行极速「+ 添加子任务」输入框（零弹窗打断，创建后保持当前父任务视图）；
 * 3. 调用方：web/plugins/checklist/ChecklistDetailPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import type { InputRef } from 'antd';
import * as react from 'react';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as treeHelper from './ChecklistTreeHelper.ts';

/** 父任务面包屑导航组件属性契约。 */
export interface ChecklistParentBreadcrumbProps {
  /** 当前右侧详情面板展示的子任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
}

/** 直属子任务列表与极速创建区组件属性契约。 */
export interface ChecklistSubtaskSectionProps {
  /** 当前右侧详情面板展示的父任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
}

/**
 * 渲染当前子任务顶部的祖先面包屑导航与「升为根任务」按钮。
 * 调用方：web/plugins/checklist/ChecklistDetailPane.tsx。
 * @param props 包含当前任务对象的属性。
 * @returns 面包屑导航 JSX 元素，无父任务时返回 null。
 */
export function ChecklistParentBreadcrumb(
  props: ChecklistParentBreadcrumbProps,
): react.JSX.Element | null {
  const { message: antdMsg } = antd.App.useApp();
  const items = checklistStore.useChecklistStore((state) => state.items);
  const selectItem = checklistStore.useChecklistStore((state) => state.selectItem);
  const updateItem = checklistStore.useChecklistStore((state) => state.updateItem);
  const [promoting, setPromoting] = react.useState<boolean>(false);

  const ancestors = react.useMemo(() => {
    return treeHelper.getChecklistAncestors({ items, targetId: props.item.id });
  }, [items, props.item.id]);

  if (props.item.parentId === null && ancestors.length === 0) return null;

  const handlePromoteToRoot = async (): Promise<void> => {
    if (promoting) return;

    setPromoting(true);
    try {
      await updateItem({ id: props.item.id, parentId: null });
      void antdMsg.success('已升为顶层根任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div className="jb-chk-breadcrumb" aria-label="所属父任务路径">
      <div className="jb-chk-breadcrumb__trail">
        <span className="jb-chk-breadcrumb__prefix">
          <antdIcons.ApartmentOutlined />
          <span>上级：</span>
        </span>

        {ancestors.length === 0 && (
          <span className="jb-chk-breadcrumb__orphan">未找到原父任务</span>
        )}

        {ancestors.map((anc, idx) => (
          <react.Fragment key={anc.id}>
            {idx > 0 && <span className="jb-chk-breadcrumb__sep">/</span>}
            <button
              type="button"
              className="jb-chk-breadcrumb__link"
              title={`点击跳转至父任务：${anc.title}`}
              onClick={() => selectItem({ itemId: anc.id })}
            >
              {anc.title}
            </button>
          </react.Fragment>
        ))}
      </div>

      <antd.Button
        size="small"
        type="link"
        className="jb-chk-breadcrumb__promote"
        icon={<antdIcons.VerticalAlignTopOutlined />}
        loading={promoting}
        onClick={() => void handlePromoteToRoot()}
      >
        升为根任务
      </antd.Button>
    </div>
  );
}

/**
 * 渲染当前任务的「子任务（已完成/总数）」交互区块与极速单行新增栏。
 * 调用方：web/plugins/checklist/ChecklistDetailPane.tsx。
 * @param props 包含当前父任务对象的属性。
 * @returns 子任务区块 JSX 元素。
 */
export function ChecklistSubtaskSection(props: ChecklistSubtaskSectionProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅工作清单任务树数据、子任务聚焦脉冲与读写动作
  //==========================================================
  const items = checklistStore.useChecklistStore((state) => state.items);
  const subtaskFocusTargetId = checklistStore.useChecklistStore((state) => state.subtaskFocusTargetId);
  const subtaskFocusTick = checklistStore.useChecklistStore((state) => state.subtaskFocusTick);
  const selectItem = checklistStore.useChecklistStore((state) => state.selectItem);
  const createItem = checklistStore.useChecklistStore((state) => state.createItem);
  const toggleItemDone = checklistStore.useChecklistStore((state) => state.toggleItemDone);
  const deleteItem = checklistStore.useChecklistStore((state) => state.deleteItem);

  /** 单行极速添子任务输入框草稿。 */
  const [subTitleDraft, setSubTitleDraft] = react.useState<string>('');
  /** 正在提交新增子任务状态。 */
  const [creating, setCreating] = react.useState<boolean>(false);
  /** 正在切换完成态或删除中的子任务 ID。 */
  const [busySubId, setBusySubId] = react.useState<string>('');
  /** 极速添加输入框组件引用（供列表页「+ 子任务」一键聚焦）。 */
  const addInputRef = react.useRef<InputRef | null>(null);

  react.useEffect(() => {
    setSubTitleDraft('');
  }, [props.item.id]);

  react.useEffect(() => {
    if (subtaskFocusTick <= 0 || subtaskFocusTargetId !== props.item.id) return undefined;

    const rafId = window.requestAnimationFrame(() => {
      if (addInputRef.current !== null) {
        addInputRef.current.focus();
        if (addInputRef.current.input !== null) {
          addInputRef.current.input.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [subtaskFocusTick, subtaskFocusTargetId, props.item.id]);

  //==========================================================
  //  2. 过滤当前直属子任务列表并统计后代进度
  //==========================================================
  const directSubtasks = react.useMemo(() => {
    return items.filter((entry) => entry.parentId === props.item.id);
  }, [items, props.item.id]);

  const statsById = react.useMemo(() => {
    return treeHelper.computeChecklistStatsMap({ items });
  }, [items]);

  let doneCount = 0;
  for (const sub of directSubtasks) {
    if (sub.done) {
      doneCount += 1;
    }
  }
  const totalCount = directSubtasks.length;

  //==========================================================
  //  3. 处理极速创建子任务、勾选完成状态与删除子任务动作
  //==========================================================
  const handleAddSubtask = async (): Promise<void> => {
    const cleanTitle = subTitleDraft.trim();
    if (cleanTitle.length === 0 || creating) return;

    setCreating(true);
    try {
      await createItem({
        title: cleanTitle,
        parentId: props.item.id,
        done: false,
        preserveSelection: true,
      });
      setSubTitleDraft('');
      if (addInputRef.current !== null) {
        addInputRef.current.focus();
      }
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setCreating(false);
    }
  };

  const handleToggleSubDone = async (sub: checklistTypes.ChecklistItem): Promise<void> => {
    if (busySubId === sub.id) return;

    setBusySubId(sub.id);
    try {
      await toggleItemDone({ id: sub.id, done: !sub.done });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setBusySubId('');
    }
  };

  const handleDeleteSub = async (subId: string): Promise<void> => {
    if (busySubId === subId) return;

    setBusySubId(subId);
    try {
      await deleteItem({ id: subId });
      void antdMsg.success('已删除子任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setBusySubId('');
    }
  };

  //==========================================================
  //  4. 渲染子任务统计头部、极速添加输入行与直属子任务列表
  //==========================================================
  return (
    <section className="jb-chk-subtasks" aria-label="直属子任务管理">
      <div className="jb-chk-detail-section-head">
        <span className="jb-chk-detail-section-head__title">
          <antdIcons.NodeIndexOutlined />
          <span>
            子任务（{String(doneCount)}/{String(totalCount)}）
          </span>
        </span>
        {totalCount > 0 && (
          <span
            className="jb-chk-subtask-progress-pill"
            data-all-done={doneCount === totalCount}
          >
            {String(doneCount)}/{String(totalCount)}
          </span>
        )}
      </div>

      <div className="jb-chk-subtasks__add-row">
        <antd.Input
          ref={addInputRef}
          size="small"
          disabled={creating}
          value={subTitleDraft}
          prefix={<antdIcons.PlusOutlined className="jb-chk-quickbar__plus" />}
          placeholder="+ 添加子任务（回车立刻创建）…"
          aria-label="添加直属子任务输入框"
          onChange={(ev) => setSubTitleDraft(ev.target.value)}
          onPressEnter={() => void handleAddSubtask()}
        />
        <antd.Button
          size="small"
          type="primary"
          loading={creating}
          disabled={subTitleDraft.trim().length === 0}
          onClick={() => void handleAddSubtask()}
        >
          添加
        </antd.Button>
      </div>

      {totalCount === 0 && (
        <div className="jb-empty-hint">暂无子任务，可在上方直接输入标题回车拆分步骤</div>
      )}

      {totalCount > 0 && (
        <div className="jb-chk-subtasks__list" role="list" aria-label="直属子任务列表">
          {directSubtasks.map((sub) => {
            const subStats = statsById.get(sub.id);
            const hasNestedChildren = subStats !== undefined && subStats.subtaskTotal > 0;
            let toggleTitle = '标为已完成';
            if (sub.done) {
              toggleTitle = '标为未完成';
            }

            return (
              <div
                key={sub.id}
                role="listitem"
                className="jb-chk-subtask-row"
                data-done={sub.done}
              >
                <button
                  type="button"
                  className="jb-chk-card__check jb-chk-subtask-row__check"
                  data-checked={sub.done}
                  disabled={busySubId === sub.id}
                  aria-label={toggleTitle}
                  title={toggleTitle}
                  onClick={() => void handleToggleSubDone(sub)}
                >
                  {sub.done && <antdIcons.CheckOutlined />}
                </button>

                <button
                  type="button"
                  className="jb-chk-subtask-row__main"
                  title="点击进入该子任务详情"
                  onClick={() => selectItem({ itemId: sub.id })}
                >
                  <span className="jb-chk-subtask-row__title">{sub.title}</span>
                  {sub.tags.length > 0 && (
                    <span className="jb-chk-subtask-row__tags">
                      {sub.tags.slice(0, 3).map((tag) => (
                        <span key={tag} className="jb-chk-subtask-row__tag">
                          #{tag}
                        </span>
                      ))}
                    </span>
                  )}
                  {hasNestedChildren && subStats !== undefined && (
                    <span className="jb-chk-subtask-row__nested">
                      {String(subStats.subtaskDone)}/{String(subStats.subtaskTotal)}
                    </span>
                  )}
                </button>

                <antd.Popconfirm
                  title="确定删除这条子任务吗？"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void handleDeleteSub(sub.id)}
                >
                  <button
                    type="button"
                    className="jb-chk-subtask-row__del"
                    disabled={busySubId === sub.id}
                    title="删除子任务"
                    aria-label={`删除子任务 ${sub.title}`}
                  >
                    <antdIcons.DeleteOutlined />
                  </button>
                </antd.Popconfirm>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
