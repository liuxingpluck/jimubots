/**
 * 积木 AI 「工作清单 / 工作台」右侧任务详情极简编辑面板组件（ChecklistDetailPane）：
 * 1. 复用 usePaneResize（edge: 'left'）提供左侧可拖宽握把、双击复位与 localStorage 持久化宽度；
 * 2. 顶部保留父任务面包屑跳转与「升为根任务」、标题直改、完成切换、二次确认删除与关闭面板；
 * 3. 标题正下方嵌入极简单行标签条（支持行内增删标签），绝不浪费纵向空间；
 * 4. 主体直出全高 TipTap Markdown 编辑器（直接读写、失焦与 1.2s 停手自动保存 + 顶部微状态栏）；
 * 5. 底部嵌入默认收起追加框的 ChecklistBlockList 展示与按需添加进展记录块（子任务统一由左侧树管理）。
 * 挂载方：web/plugins/checklist/ChecklistView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as richTextEditor from '../../shared/RichTextEditor.tsx';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as deepLinkUtils from '../../utils/DeepLinkUtils.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as blockList from './ChecklistBlockList.tsx';
import * as subtaskSection from './ChecklistSubtaskSection.tsx';

/** 正文编辑停手防抖自动保存延迟（毫秒）。 */
const CONTENT_AUTOSAVE_DEBOUNCE_MS = 1_200;

/** 右侧详情编辑面板组件属性契约。 */
export interface ChecklistDetailPaneProps {
  /** 当前选中并展示的任务条目对象。 */
  readonly item: checklistTypes.ChecklistItem;
}

/**
 * 渲染工作清单右侧可拖宽任务详情编辑面板。
 * 挂载方：web/plugins/checklist/ChecklistView.tsx。
 * @param props 包含当前选中任务对象的属性。
 * @returns 右侧详情编辑面板 JSX 元素。
 */
export function ChecklistDetailPane(props: ChecklistDetailPaneProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 绑定 Store 动作与编辑态本地草稿
  //==========================================================
  const updateItem = checklistStore.useChecklistStore((state) => state.updateItem);
  const toggleItemDone = checklistStore.useChecklistStore((state) => state.toggleItemDone);
  const deleteItem = checklistStore.useChecklistStore((state) => state.deleteItem);
  const closeDetail = checklistStore.useChecklistStore((state) => state.closeDetail);

  const item = props.item;

  /** 标题行内编辑草稿。 */
  const [titleDraft, setTitleDraft] = react.useState<string>(item.title);
  /** 正文 Markdown 编辑草稿。 */
  const [contentDraft, setContentDraft] = react.useState<string>(item.content);
  /** 行内新增标签输入框文本。 */
  const [tagDraft, setTagDraft] = react.useState<string>('');
  /** 正文是否正在提交保存。 */
  const [savingContent, setSavingContent] = react.useState<boolean>(false);
  /** 状态切换或删除操作是否进行中。 */
  const [mutatingHeader, setMutatingHeader] = react.useState<boolean>(false);

  /** 正文停手防抖自动保存定时器句柄。 */
  const autosaveTimerRef = react.useRef<number | undefined>(undefined);
  /** 防止同一瞬间重复发起保存请求的状态锁。 */
  const savingLockRef = react.useRef<boolean>(false);
  /** 当前展示任务 ID 与最新服务端内容引用（防止异步防抖串写）。 */
  const itemMetaRef = react.useRef<{ readonly id: string; readonly savedContent: string }>({
    id: item.id,
    savedContent: item.content,
  });
  itemMetaRef.current = { id: item.id, savedContent: item.content };
  const contentDraftRef = react.useRef<string>(contentDraft);
  contentDraftRef.current = contentDraft;

  /** 当切换到不同任务或远端标题/正文更新时同步本地编辑草稿并清理旧防抖定时器。 */
  react.useEffect(() => {
    if (autosaveTimerRef.current !== undefined) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = undefined;
    }
    setTitleDraft(item.title);
    setContentDraft(item.content);
    setTagDraft('');
  }, [item.id, item.title, item.content]);

  react.useEffect(() => {
    return () => {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
      }
    };
  }, []);

  /** 正文草稿相对已保存内容是否存在未落盘修改。 */
  const hasUnsavedContent = contentDraft !== item.content;

  //==========================================================
  //  2. 处理标题直改、状态切换、删除任务与标签增删事件
  //==========================================================
  /** 失焦或回车保存标题修改（为空则回滚原值，未改动则跳过请求）。 */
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

  /** 点击顶部按钮立即切换任务完成状态。 */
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

  /** 确认后删除当前任务并关闭面板（直属子任务自动升格）。 */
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

  /** 移除指定标签并立即持久化更新。 */
  const handleRemoveTag = async (targetTag: string): Promise<void> => {
    const nextTags = item.tags.filter((existing) => existing !== targetTag);
    try {
      await updateItem({ id: item.id, tags: nextTags });
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    }
  };

  /** 回车新增一个或多个行内标签（自动去 `#` 并去重）。 */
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

  //==========================================================
  //  3. 处理富文本正文显式保存、失焦保存与停手防抖自动保存
  //==========================================================
  /** 保存任务正文草稿至 PATCH ./api/checklist/items/:id。 */
  const commitContentDraft = react.useCallback(
    async (input: { readonly showToast: boolean }): Promise<void> => {
      if (autosaveTimerRef.current !== undefined) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = undefined;
      }

      const targetId = itemMetaRef.current.id;
      const savedText = itemMetaRef.current.savedContent;
      const latestDraft = contentDraftRef.current;
      if (latestDraft === savedText || savingLockRef.current) return;

      savingLockRef.current = true;
      setSavingContent(true);
      try {
        await updateItem({ id: targetId, content: latestDraft });
        if (input.showToast) {
          void antdMsg.success('已保存任务正文');
        }
      } catch (err: unknown) {
        void antdMsg.error(errorUtils.extractErrorMessage({ err }));
      } finally {
        savingLockRef.current = false;
        setSavingContent(false);
      }
    },
    [antdMsg, updateItem],
  );

  /** 编辑内容变动时重置 1.2 秒停手自动保存定时器。 */
  const handleContentDraftChange = (nextMarkdown: string): void => {
    setContentDraft(nextMarkdown);
    contentDraftRef.current = nextMarkdown;

    if (autosaveTimerRef.current !== undefined) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = undefined;
    }
    if (nextMarkdown === item.content) return;

    const scheduledItemId = item.id;
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined;
      if (itemMetaRef.current.id === scheduledItemId) {
        void commitContentDraft({ showToast: false });
      }
    }, CONTENT_AUTOSAVE_DEBOUNCE_MS);
  };

  /** 复制任务唯一 ID 到剪贴板（便于命令行脚本协同定位）。 */
  const handleCopyItemId = async (): Promise<void> => {
    const copied = await clipboardUtils.copyTextSafe({ text: item.id });
    if (copied) {
      void antdMsg.success('已复制任务编号');
    }
  };

  /** 复制工作清单任务直达链接到剪贴板（支持全站一键跳回该任务详情）。 */
  const handleCopyItemLink = async (): Promise<void> => {
    const url = deepLinkUtils.buildChecklistItemUrl(item.id);
    const copied = await clipboardUtils.copyTextSafe({ text: url });
    if (copied) {
      void antdMsg.success('已复制任务直达链接');
    }
  };

  //==========================================================
  //  4. 计算顶部状态按钮、正文自动保存微状态与渲染极简详情面板
  //==========================================================
  let statusBtnLabel = '标记完成';
  let statusBtnIcon = <antdIcons.CheckCircleOutlined />;
  let statusBtnType: 'primary' | 'default' = 'primary';
  if (item.done) {
    statusBtnLabel = '已完成';
    statusBtnIcon = <antdIcons.ClockCircleOutlined />;
    statusBtnType = 'default';
  }

  let saveStatusLabel = '已自动保存';
  let saveStatusClass = 'jb-chk-detail__time';
  if (savingContent) {
    saveStatusLabel = '保存中…';
    saveStatusClass = 'jb-chk-detail__save-status is-saving';
  }
  if (!savingContent && hasUnsavedContent) {
    saveStatusLabel = '待保存';
    saveStatusClass = 'jb-chk-dirty-dot';
  }

  let saveBtnType: 'primary' | 'default' = 'default';
  if (hasUnsavedContent) {
    saveBtnType = 'primary';
  }

  const updatedText = formatUtils.formatRelativeTimeLabel({ timestamp: item.updatedAt });

  return (
    <main className="jb-chk-detail" aria-label="任务详情编辑工作台">
      <div className="jb-chk-detail__inner">
        <header className="jb-chk-detail__head">
          <div className="jb-chk-detail__nav-row">
            <antd.Button
              size="small"
              icon={<antdIcons.ArrowLeftOutlined />}
              onClick={closeDetail}
            >
              返回任务卡片
            </antd.Button>
            <subtaskSection.ChecklistParentBreadcrumb item={item} />
          </div>

          <div className="jb-chk-detail__top-actions">
            <div className="jb-chk-detail__meta">
              <button
                type="button"
                className="jb-mono-chip jb-mono-chip--btn"
                title="点击复制任务编号"
                onClick={() => void handleCopyItemId()}
              >
                <span>{item.id}</span>
                <antdIcons.CopyOutlined />
              </button>
              {updatedText.length > 0 && <span className="jb-chk-detail__time">更新于 {updatedText}</span>}
            </div>

            <div className="jb-chk-detail__btns">
              <antd.Button
                size="small"
                icon={<antdIcons.LinkOutlined />}
                title="复制当前任务的站内直达链接"
                onClick={() => void handleCopyItemLink()}
              >
                复制链接
              </antd.Button>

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
                description="删除后其关联进展记录块会一并移除，直属子任务将自动升为上级/根任务。"
                okText="确认删除"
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

              <antd.Button
                type="text"
                size="small"
                icon={<antdIcons.CloseOutlined />}
                aria-label="关闭详情面板"
                onClick={closeDetail}
              />
            </div>
          </div>

          <antd.Input
            className="jb-chk-detail__title-input"
            value={titleDraft}
            placeholder="输入任务标题…"
            aria-label="任务标题"
            onChange={(ev) => setTitleDraft(ev.target.value)}
            onBlur={() => void handleCommitTitle()}
            onPressEnter={(ev) => {
              ev.currentTarget.blur();
            }}
          />

          <div className="jb-chk-detail__tags-inline" aria-label="任务标签管理">
            <antdIcons.TagOutlined className="jb-chk-detail__tags-icon" />
            {item.tags.map((tag) => (
              <antd.Tag
                key={tag}
                color="blue"
                closable
                className="jb-chk-detail__tag-chip"
                onClose={(ev) => {
                  ev.preventDefault();
                  void handleRemoveTag(tag);
                }}
              >
                #{tag}
              </antd.Tag>
            ))}

            <antd.Input
              size="small"
              className="jb-chk-detail__tag-input"
              value={tagDraft}
              placeholder="+ 标签"
              aria-label="行内新增标签"
              onChange={(ev) => setTagDraft(ev.target.value)}
              onPressEnter={() => void handleAddTag()}
            />
          </div>
        </header>

        <div className="jb-chk-detail__scroll">
          <section className="jb-chk-detail__content-section" aria-label="任务正文全高富文本编辑器">
            <div className="jb-chk-detail__content-bar">
              <span className={saveStatusClass}>{saveStatusLabel}</span>

              <antd.Button
                type={saveBtnType}
                size="small"
                className="jb-chk-detail__save-btn"
                icon={<antdIcons.SaveOutlined />}
                loading={savingContent}
                disabled={!hasUnsavedContent}
                onClick={() => void commitContentDraft({ showToast: true })}
              >
                保存
              </antd.Button>
            </div>

            <div className="jb-chk-detail__editor-wrap">
              <richTextEditor.RichTextEditor
                value={contentDraft}
                minHeightPx={320}
                placeholder="直接书写任务背景、步骤或验收要点（支持标题、列表、代码块、粘贴图片与拖入附件，停手自动保存）…"
                ariaLabel="任务正文富文本编辑器"
                onChange={handleContentDraftChange}
                onBlur={() => {
                  if (contentDraftRef.current !== itemMetaRef.current.savedContent) {
                    void commitContentDraft({ showToast: false });
                  }
                }}
                onSubmitShortcut={() => void commitContentDraft({ showToast: true })}
              />
            </div>
          </section>

          <subtaskSection.ChecklistSubtaskSection item={item} />

          <blockList.ChecklistBlockList item={item} />
        </div>
      </div>
    </main>
  );
}
