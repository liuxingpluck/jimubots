/**
 * 积木 AI 独立手机端「工作清单」详情页直属子任务管理区块组件：
 * 1. 展示「子任务（已完成/总数）」计数标题及全部直属子任务列表；
 * 2. 支持直属子任务触控勾选完成、点击切入子任务详情页、Popconfirm 确认删除；
 * 3. 内嵌单行极速「+ 添加子任务」输入框，回车或点击按钮立即创建 `parentId: item.id`；
 * 4. 挂载方：web-mobile/views/checklist/MobileChecklistDetailPage.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';

/** 详情页直属子任务管理区块属性契约。 */
export interface MobileChecklistSubtasksSectionProps {
  /** 当前正在查看详情的父任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
  /** 工作清单全量任务条目列表（用于派生直属子任务）。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
}

/**
 * 渲染工作清单详情页专属「子任务（已完成/总数）」区块及单行极速新增输入框。
 * 挂载方：web-mobile/views/checklist/MobileChecklistDetailPage.tsx。
 * @param props 当前父任务对象与全量任务列表。
 * @returns 子任务管理区块 JSX 元素。
 */
export function MobileChecklistSubtasksSection(
  props: MobileChecklistSubtasksSectionProps,
): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const createItem = checklistStore.useChecklistStore((state) => state.createItem);
  const toggleItemDone = checklistStore.useChecklistStore((state) => state.toggleItemDone);
  const deleteItem = checklistStore.useChecklistStore((state) => state.deleteItem);
  const selectItem = checklistStore.useChecklistStore((state) => state.selectItem);

  const [subtaskDraft, setSubtaskDraft] = react.useState<string>('');
  const [adding, setAdding] = react.useState<boolean>(false);
  const [busyId, setBusyId] = react.useState<string>('');

  react.useEffect(() => {
    setSubtaskDraft('');
  }, [props.item.id]);

  const childItems = react.useMemo(() => {
    return props.items.filter((it) => it.parentId === props.item.id);
  }, [props.items, props.item.id]);

  let doneCount = 0;
  for (const child of childItems) {
    if (child.done) {
      doneCount += 1;
    }
  }

  const handleAddSubtask = async (): Promise<void> => {
    const cleanTitle = subtaskDraft.trim();
    if (cleanTitle.length === 0 || adding) return;

    setAdding(true);
    try {
      await createItem({
        title: cleanTitle,
        parentId: props.item.id,
        done: false,
        openDetail: false,
      });
      setSubtaskDraft('');
      void antdMsg.success('已添加子任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '添加子任务失败' }));
    } finally {
      setAdding(false);
    }
  };

  const handleToggleChild = async (child: checklistTypes.ChecklistItem): Promise<void> => {
    if (busyId === child.id) return;

    setBusyId(child.id);
    try {
      await toggleItemDone({ id: child.id, done: !child.done });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setBusyId('');
    }
  };

  const handleDeleteChild = async (childId: string): Promise<void> => {
    if (busyId === childId) return;

    setBusyId(childId);
    try {
      await deleteItem({ id: childId });
      void antdMsg.success('已删除子任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setBusyId('');
    }
  };

  return (
    <section className="jb-m-chk-children-sec" aria-label="子任务管理区块">
      <div className="jb-chk-detail-section-head">
        <span className="jb-chk-detail-section-head__title">
          <antdIcons.ApartmentOutlined />
          <span>
            子任务（{String(doneCount)}/{String(childItems.length)}）
          </span>
        </span>
      </div>

      {childItems.length === 0 && (
        <div className="jb-empty-hint">暂无直属子任务，可在下方单行输入快速拆分子任务</div>
      )}

      {childItems.length > 0 && (
        <div className="jb-m-chk-children-list" role="list" aria-label="直属子任务列表">
          {childItems.map((child) => {
            let rowClass = 'jb-m-chk-sub-row';
            if (child.done) {
              rowClass += ' is-done';
            }
            let checkAria = '标记子任务为已完成';
            if (child.done) {
              checkAria = '重新标为未完成';
            }
            return (
              <div key={child.id} className={rowClass} role="listitem">
                <button
                  type="button"
                  className="jb-m-chk-sub-row__check"
                  aria-label={checkAria}
                  aria-pressed={child.done}
                  disabled={busyId === child.id}
                  onClick={() => void handleToggleChild(child)}
                >
                  <span className="jb-m-chk-sub-row__circle">
                    {child.done && <antdIcons.CheckOutlined />}
                  </span>
                </button>

                <button
                  type="button"
                  className="jb-m-chk-sub-row__main"
                  onClick={() => selectItem({ itemId: child.id })}
                >
                  <span className="jb-m-chk-sub-row__title">{child.title}</span>
                  {(child.tags.length > 0 || child.blocks.length > 0) && (
                    <span className="jb-m-chk-sub-row__meta">
                      {child.tags.slice(0, 2).map((tag) => (
                        <span key={tag} className="jb-m-chk-card__tag">
                          #{tag}
                        </span>
                      ))}
                      {child.blocks.length > 0 && (
                        <span className="jb-mono-chip">记录 {String(child.blocks.length)}</span>
                      )}
                    </span>
                  )}
                </button>

                <antd.Popconfirm
                  title="确定删除这条子任务吗？"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void handleDeleteChild(child.id)}
                >
                  <antd.Button
                    type="text"
                    size="small"
                    danger
                    className="jb-m-chk-sub-row__del"
                    loading={busyId === child.id}
                    icon={<antdIcons.DeleteOutlined />}
                    aria-label={`删除子任务 ${child.title}`}
                  />
                </antd.Popconfirm>
              </div>
            );
          })}
        </div>
      )}

      <div className="jb-m-chk-sub-add-bar">
        <antd.Input
          size="small"
          disabled={adding}
          value={subtaskDraft}
          placeholder="+ 添加子任务，回车立刻创建…"
          aria-label="添加子任务输入框"
          onChange={(ev) => setSubtaskDraft(ev.target.value)}
          onPressEnter={() => void handleAddSubtask()}
        />
        <antd.Button
          type="primary"
          size="small"
          loading={adding}
          disabled={subtaskDraft.trim().length === 0}
          icon={<antdIcons.PlusOutlined />}
          onClick={() => void handleAddSubtask()}
        >
          添加
        </antd.Button>
      </div>
    </section>
  );
}
