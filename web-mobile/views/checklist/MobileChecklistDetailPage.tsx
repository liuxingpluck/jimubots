/**
 * 积木 AI 独立手机端「工作清单」全屏滑出任务详情编辑页组件：
 * 1. 全屏右滑抽屉承载单条任务完整信息：返回列表、编号复制、完成切换与 Popconfirm 删除；
 * 2. 存在父任务时顶部展示可点击跳回的父任务面包屑与「升为根任务」快捷按钮；
 * 3. 详细说明正文升级为触控 TipTap 富文本编辑器（支持传图/挂附件/源码切换与编辑预览）；
 * 4. 内嵌 MobileChecklistSubtasksSection（「子任务（已完成/总数）」+ 单行极速添加）与 MobileChecklistBlockList；
 * 5. 挂载方：web-mobile/views/checklist/MobileChecklistView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as markdownBody from '../../shared/MarkdownBody.tsx';
import * as richTextEditor from '../../shared/MobileRichTextEditor.tsx';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as helpers from './ChecklistHelpers.ts';
import * as treeHelper from './ChecklistTreeHelper.ts';
import * as blockList from './MobileChecklistBlockList.tsx';
import * as subtasksSection from './MobileChecklistSubtasksSection.tsx';

/** 全屏详情编辑页组件属性契约。 */
export interface MobileChecklistDetailPageProps {
  /** 当前选中的任务详情对象（为空时不展示抽屉）。 */
  readonly item: checklistTypes.ChecklistItem | undefined;
}

/**
 * 渲染手机端工作清单全屏滑出详情编辑页。
 * 挂载方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param props 当前选中任务条目对象。
 * @returns 全屏滑出 Drawer JSX 元素。
 */
export function MobileChecklistDetailPage(props: MobileChecklistDetailPageProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const items = checklistStore.useChecklistStore((state) => state.items);
  const updateItem = checklistStore.useChecklistStore((state) => state.updateItem);
  const toggleItemDone = checklistStore.useChecklistStore((state) => state.toggleItemDone);
  const deleteItem = checklistStore.useChecklistStore((state) => state.deleteItem);
  const selectItem = checklistStore.useChecklistStore((state) => state.selectItem);
  const closeDetail = checklistStore.useChecklistStore((state) => state.closeDetail);

  const item = props.item;
  let itemId = '';
  let itemTitle = '';
  let itemContent = '';
  if (item !== undefined) {
    itemId = item.id;
    itemTitle = item.title;
    itemContent = item.content;
  }

  const [titleDraft, setTitleDraft] = react.useState<string>(itemTitle);
  const [contentDraft, setContentDraft] = react.useState<string>(itemContent);
  const [contentMode, setContentMode] = react.useState<'edit' | 'preview'>('edit');
  const [tagDraft, setTagDraft] = react.useState<string>('');
  const [savingContent, setSavingContent] = react.useState<boolean>(false);
  const [mutatingHeader, setMutatingHeader] = react.useState<boolean>(false);
  const [promotingRoot, setPromotingRoot] = react.useState<boolean>(false);

  react.useEffect(() => {
    setTitleDraft(itemTitle);
    setContentDraft(itemContent);
    setTagDraft('');
    setContentMode('edit');
  }, [itemId, itemTitle, itemContent]);

  const parentOptions = react.useMemo(() => {
    return helpers.buildParentTaskOptions({ items, currentItemId: itemId });
  }, [items, itemId]);

  const ancestorChain = react.useMemo(() => {
    if (itemId.length === 0) return [];

    return treeHelper.buildChecklistAncestorChain({ items, itemId });
  }, [items, itemId]);

  if (item === undefined) {
    return (
      <antd.Drawer
        placement="right"
        open={false}
        onClose={closeDetail}
        width="100vw"
      />
    );
  }

  const hasUnsavedContent = contentDraft !== item.content;

  const handleCommitTitle = async (): Promise<void> => {
    const cleanTitle = titleDraft.trim();
    if (cleanTitle.length === 0) {
      setTitleDraft(item.title);
      return;
    }
    if (cleanTitle === item.title) return;

    try {
      await updateItem({ id: item.id, title: cleanTitle });
      void antdMsg.success('已更新任务标题');
    } catch (err: unknown) {
      setTitleDraft(item.title);
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    }
  };

  const handleChangeParent = async (nextVal: string): Promise<void> => {
    let nextParentId: string | null = null;
    if (nextVal.trim().length > 0) {
      nextParentId = nextVal.trim();
    }
    if (nextParentId === item.parentId) return;

    try {
      await updateItem({ id: item.id, parentId: nextParentId });
      void antdMsg.success('已更新父任务归属');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    }
  };

  const handlePromoteToRoot = async (): Promise<void> => {
    if (item.parentId === null || promotingRoot) return;

    setPromotingRoot(true);
    try {
      await updateItem({ id: item.id, parentId: null });
      void antdMsg.success('已升为顶层根任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setPromotingRoot(false);
    }
  };

  const handleToggleStatus = async (): Promise<void> => {
    if (mutatingHeader) return;

    setMutatingHeader(true);
    try {
      await toggleItemDone({ id: item.id, done: !item.done });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setMutatingHeader(false);
    }
  };

  const handleConfirmDelete = async (): Promise<void> => {
    if (mutatingHeader) return;

    setMutatingHeader(true);
    try {
      await deleteItem({ id: item.id });
      void antdMsg.success('已删除该条任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setMutatingHeader(false);
    }
  };

  const handleRemoveTag = async (targetTag: string): Promise<void> => {
    const nextTags = item.tags.filter((existing) => existing !== targetTag);
    try {
      await updateItem({ id: item.id, tags: nextTags });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    }
  };

  const handleAddTag = async (): Promise<void> => {
    const tokens = tagDraft.split(/[\s,，;；]+/u);
    const cleanedIncoming = formatUtils.normalizeTagList({ raw: tokens });
    if (cleanedIncoming.length === 0) {
      setTagDraft('');
      return;
    }

    const mergedTags = formatUtils.normalizeTagList({ raw: [...item.tags, ...cleanedIncoming] });
    setTagDraft('');
    if (mergedTags.length === item.tags.length) return;

    try {
      await updateItem({ id: item.id, tags: mergedTags });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    }
  };

  const handleSaveContent = async (): Promise<void> => {
    if (!hasUnsavedContent || savingContent) return;

    setSavingContent(true);
    try {
      await updateItem({ id: item.id, content: contentDraft });
      void antdMsg.success('已保存任务正文');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setSavingContent(false);
    }
  };

  let statusBtnLabel = '标记完成';
  let statusBtnIcon = <antdIcons.CheckCircleOutlined />;
  let statusBtnType: 'primary' | 'default' = 'primary';
  if (item.done) {
    statusBtnLabel = '已完成';
    statusBtnIcon = <antdIcons.ClockCircleOutlined />;
    statusBtnType = 'default';
  }

  let currentParentValue = '';
  if (item.parentId !== null) {
    currentParentValue = item.parentId;
  }

  const hasParentId = item.parentId !== null && item.parentId.trim().length > 0;
  const updatedText = formatUtils.formatRelativeTimeLabel({ timestamp: item.updatedAt });

  return (
    <antd.Drawer
      placement="right"
      open
      onClose={closeDetail}
      closable={false}
      width="100vw"
      className="jb-m-fullscreen-drawer"
      styles={{ body: { padding: 0 } }}
    >
      <div className="jb-m-chk-detail">
        <header className="jb-m-admin-drawer__head">
          <button
            type="button"
            className="jb-m-ws-back-btn"
            onClick={closeDetail}
          >
            <antdIcons.LeftOutlined />
            <span>清单</span>
          </button>

          <button
            type="button"
            className="jb-mono-chip jb-mono-chip--btn"
            onClick={() => {
              void clipboardUtils.copyTextSafe({ text: item.id }).then((ok) => {
                if (ok) {
                  void antdMsg.success('已复制任务编号');
                }
              });
            }}
          >
            <span>{item.id.slice(0, 8)}…</span>
            <antdIcons.CopyOutlined />
          </button>

          <div className="jb-m-chk-detail__head-btns">
            <antd.Button
              size="small"
              type={statusBtnType}
              ghost={!item.done}
              loading={mutatingHeader}
              icon={statusBtnIcon}
              onClick={() => void handleToggleStatus()}
            >
              {statusBtnLabel}
            </antd.Button>

            <antd.Popconfirm
              title="确定删除这条任务吗？"
              description="删除后进展记录块也会一并移除。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void handleConfirmDelete()}
            >
              <antd.Button
                size="small"
                danger
                icon={<antdIcons.DeleteOutlined />}
                aria-label="删除任务"
              />
            </antd.Popconfirm>
          </div>
        </header>

        <div className="jb-m-chk-detail__body">
          {hasParentId && (
            <nav className="jb-m-chk-breadcrumb" aria-label="父任务路径面包屑">
              <div className="jb-m-chk-breadcrumb__trail">
                <span className="jb-m-chk-breadcrumb__label">上级：</span>
                {ancestorChain.length === 0 && (
                  <span className="jb-m-chk-breadcrumb__missing">原父任务已移除</span>
                )}
                {ancestorChain.map((anc, idx) => (
                  <react.Fragment key={anc.id}>
                    {idx > 0 && <span className="jb-m-chk-breadcrumb__sep">›</span>}
                    <button
                      type="button"
                      className="jb-m-chk-breadcrumb__link"
                      onClick={() => selectItem({ itemId: anc.id })}
                    >
                      {anc.title}
                    </button>
                  </react.Fragment>
                ))}
              </div>
              <antd.Button
                size="small"
                loading={promotingRoot}
                icon={<antdIcons.ArrowUpOutlined />}
                onClick={() => void handlePromoteToRoot()}
              >
                升为根任务
              </antd.Button>
            </nav>
          )}

          <div className="jb-m-chk-detail__title-block">
            <antd.Input
              className="jb-chk-detail__title-input"
              value={titleDraft}
              placeholder="输入任务标题…"
              onChange={(ev) => setTitleDraft(ev.target.value)}
              onBlur={() => void handleCommitTitle()}
              onPressEnter={() => void handleCommitTitle()}
            />
            {updatedText.length > 0 && (
              <div className="jb-m-chk-detail__time">更新于 {updatedText}</div>
            )}
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">父任务归属</label>
            <antd.Select
              showSearch={{ optionFilterProp: 'label' }}
              className="jb-full-width"
              value={currentParentValue}
              options={[...parentOptions]}
              onChange={(val) => {
                if (typeof val === 'string') {
                  void handleChangeParent(val);
                }
              }}
            />
          </div>

          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">标签</label>
            <div className="jb-m-chk-tags-edit">
              {item.tags.map((tag) => (
                <antd.Tag
                  key={tag}
                  closable
                  color="cyan"
                  onClose={(ev) => {
                    ev.preventDefault();
                    void handleRemoveTag(tag);
                  }}
                >
                  #{tag}
                </antd.Tag>
              ))}
              <div className="jb-m-chk-tags-add">
                <antd.Input
                  size="small"
                  placeholder="新增标签，回车添加…"
                  value={tagDraft}
                  onChange={(ev) => setTagDraft(ev.target.value)}
                  onPressEnter={() => void handleAddTag()}
                />
                <antd.Button
                  size="small"
                  disabled={tagDraft.trim().length === 0}
                  onClick={() => void handleAddTag()}
                >
                  添加
                </antd.Button>
              </div>
            </div>
          </div>

          <section className="jb-m-chk-content-sec" aria-label="任务详细正文">
            <div className="jb-chk-detail-section-head">
              <span className="jb-chk-detail-section-head__title">
                <antdIcons.FileMarkdownOutlined />
                <span>详细说明</span>
              </span>
              <antd.Segmented
                size="small"
                value={contentMode}
                options={[
                  { label: '编辑', value: 'edit' },
                  { label: '预览', value: 'preview' },
                ]}
                onChange={(val) => {
                  if (val === 'edit' || val === 'preview') {
                    setContentMode(val);
                  }
                }}
              />
            </div>

            {contentMode === 'edit' && (
              <div className="jb-m-chk-content-editor">
                <richTextEditor.MobileRichTextEditor
                  value={contentDraft}
                  placeholder="编写需求说明、验收条件，或点击 📷/📎 传图挂附件…"
                  onChange={setContentDraft}
                  onBlur={() => void handleSaveContent()}
                />
                <div className="jb-m-chk-content-editor__foot">
                  {hasUnsavedContent && (
                    <span className="jb-m-chk-unsaved">存在未保存修改</span>
                  )}
                  <antd.Button
                    type="primary"
                    size="small"
                    icon={<antdIcons.SaveOutlined />}
                    loading={savingContent}
                    disabled={!hasUnsavedContent}
                    onClick={() => void handleSaveContent()}
                  >
                    保存正文
                  </antd.Button>
                </div>
              </div>
            )}

            {contentMode === 'preview' && (
              <div className="jb-m-chk-content-preview">
                {contentDraft.trim().length === 0 && (
                  <div className="jb-empty-hint">暂无详细说明正文</div>
                )}
                {contentDraft.trim().length > 0 && (
                  <markdownBody.MarkdownBody markdownText={contentDraft} />
                )}
              </div>
            )}
          </section>

          <subtasksSection.MobileChecklistSubtasksSection item={item} items={items} />

          <blockList.MobileChecklistBlockList item={item} />
        </div>
      </div>
    </antd.Drawer>
  );
}
