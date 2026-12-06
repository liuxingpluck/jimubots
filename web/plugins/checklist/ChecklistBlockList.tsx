/**
 * 积木 AI 「工作清单 / 工作台」任务进展 / 记录块列表与按需折叠追加组件（ChecklistBlockList）：
 * 1. 默认收起追加输入框不占空地，顶部紧凑单行展示「进展记录 (N)」与右侧「+ 添加记录块」切换按钮；
 * 2. 点击「+ 添加记录块」按需展开紧凑版 TipTap RichTextEditor，追加成功后自动收起；
 * 3. 若已有记录块则紧凑渲染列表（区分「人工 / AI」署名徽章、支持行内编辑与删除）；
 * 4. 挂载方：web/plugins/checklist/ChecklistDetailPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as markdownBody from '../../shared/MarkdownBody.tsx';
import * as richTextEditor from '../../shared/RichTextEditor.tsx';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import * as uiStore from '../../stores/UiStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 进展记录块区组件属性契约。 */
export interface ChecklistBlockListProps {
  /** 当前右侧详情面板正在查看的任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
}

/**
 * 渲染单条任务底部的「进展 / 记录块」时间列表与 TipTap 富文本追加框。
 * 挂载方：web/plugins/checklist/ChecklistDetailPane.tsx。
 * @param props 包含当前任务对象的属性。
 * @returns 进展记录块区域 JSX 元素。
 */
export function ChecklistBlockList(props: ChecklistBlockListProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 订阅当前用户署名与记录块增删改 Store 动作
  //==========================================================
  /** 当前已鉴权登录用户信息（用于人工记录块默认署名）。 */
  const authMe = uiStore.useUiStore((state) => state.authMe);
  /** 追加新记录块动作。 */
  const addBlock = checklistStore.useChecklistStore((state) => state.addBlock);
  /** 修改已有记录块动作。 */
  const updateBlock = checklistStore.useChecklistStore((state) => state.updateBlock);
  /** 删除已有记录块动作。 */
  const deleteBlock = checklistStore.useChecklistStore((state) => state.deleteBlock);

  /** 是否展开底部追加新记录块的紧凑富文本输入框（默认折叠）。 */
  const [composerOpen, setComposerOpen] = react.useState<boolean>(false);
  /** 底部快速追加记录块的 Markdown 正文草稿。 */
  const [newContent, setNewContent] = react.useState<string>('');
  /** 追加记录块提交中状态。 */
  const [adding, setAdding] = react.useState<boolean>(false);
  /** 当前正在行内编辑的记录块唯一 ID（空串表示未处于编辑态）。 */
  const [editingBlockId, setEditingBlockId] = react.useState<string>('');
  /** 正在编辑记录块的标题草稿。 */
  const [editTitleDraft, setEditTitleDraft] = react.useState<string>('');
  /** 正在编辑记录块的正文草稿。 */
  const [editContentDraft, setEditContentDraft] = react.useState<string>('');
  /** 行内编辑保存中状态。 */
  const [savingEdit, setSavingEdit] = react.useState<boolean>(false);

  /** 切换不同任务时立即收起追加框并重置草稿与行内编辑态，防止跨任务串稿。 */
  react.useEffect(() => {
    setComposerOpen(false);
    setNewContent('');
    setEditingBlockId('');
    setEditTitleDraft('');
    setEditContentDraft('');
  }, [props.item.id]);

  /** 解析当前人工提交记录块使用的默认署名。 */
  let humanAuthorName = '我';
  if (authMe !== undefined && authMe.user.displayName.trim().length > 0) {
    humanAuthorName = authMe.user.displayName.trim();
  }

  //==========================================================
  //  2. 处理记录块快速追加、行内编辑保存与确认删除事件
  //==========================================================
  /** 提交底部快速追加的新进展记录块。 */
  const handleAppendBlock = async (): Promise<void> => {
    const cleanText = newContent.trim();
    if (cleanText.length === 0 || adding) return;

    setAdding(true);
    try {
      await addBlock({
        itemId: props.item.id,
        type: 'markdown',
        author: humanAuthorName,
        authorRole: 'human',
        content: cleanText,
      });
      setNewContent('');
      setComposerOpen(false);
      void antdMsg.success('已追加进展记录');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setAdding(false);
    }
  };

  /** 进入指定人工记录块的行内编辑模式。 */
  const handleStartEdit = (block: checklistTypes.ChecklistBlock): void => {
    setEditingBlockId(block.id);
    setEditTitleDraft(block.title);
    setEditContentDraft(block.content);
  };

  /** 保存正在行内编辑的记录块标题与正文修改。 */
  const handleSaveEdit = async (): Promise<void> => {
    const cleanContent = editContentDraft.trim();
    if (editingBlockId.length === 0 || savingEdit) return;

    if (cleanContent.length === 0) {
      void antdMsg.warning('记录块正文不能为空');
      return;
    }

    setSavingEdit(true);
    try {
      await updateBlock({
        itemId: props.item.id,
        blockId: editingBlockId,
        title: editTitleDraft.trim(),
        content: cleanContent,
      });
      setEditingBlockId('');
      void antdMsg.success('已保存进展记录修改');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setSavingEdit(false);
    }
  };

  /** 删除指定进展记录块。 */
  const handleDeleteBlock = async (blockId: string): Promise<void> => {
    try {
      await deleteBlock({ itemId: props.item.id, blockId });
      if (editingBlockId === blockId) {
        setEditingBlockId('');
      }
      void antdMsg.success('已删除该条进展记录');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    }
  };

  //==========================================================
  //  3. 渲染紧凑单行头部、按需展开的追加框与已有记录块列表
  //==========================================================
  let composerToggleLabel = '+ 添加记录块';
  let composerToggleType: 'default' | 'text' = 'default';
  if (composerOpen) {
    composerToggleLabel = '收起';
    composerToggleType = 'text';
  }

  return (
    <section className="jb-chk-blocks" aria-label="任务进展与记录块区域">
      <div className="jb-chk-detail-section-head">
        <span className="jb-chk-detail-section-head__title">
          <antdIcons.MessageOutlined />
          <span>进展记录 ({String(props.item.blocks.length)})</span>
        </span>

        <antd.Button
          size="small"
          type={composerToggleType}
          className="jb-chk-blocks__add-btn"
          aria-expanded={composerOpen}
          onClick={() => setComposerOpen((prev) => !prev)}
        >
          {composerToggleLabel}
        </antd.Button>
      </div>

      {composerOpen && (
        <div className="jb-chk-block-composer">
          <richTextEditor.RichTextEditor
            compact
            disabled={adding}
            value={newContent}
            minHeightPx={80}
            placeholder="快速追加进展、截图或附件（Ctrl+V 贴图，拖拽传附件，Ctrl+Enter 提交）…"
            ariaLabel="快速追加进展记录富文本输入框"
            onChange={setNewContent}
            onSubmitShortcut={() => void handleAppendBlock()}
          />
          <div className="jb-chk-block-composer__foot">
            <span className="jb-chk-block-composer__hint">
              署名：{humanAuthorName} · Ctrl+Enter 追加
            </span>
            <div className="jb-chk-block-composer__actions">
              <antd.Button
                size="small"
                disabled={adding}
                onClick={() => setComposerOpen(false)}
              >
                取消
              </antd.Button>
              <antd.Button
                type="primary"
                size="small"
                loading={adding}
                disabled={newContent.trim().length === 0}
                icon={<antdIcons.SendOutlined />}
                onClick={() => void handleAppendBlock()}
              >
                追加记录
              </antd.Button>
            </div>
          </div>
        </div>
      )}

      {props.item.blocks.length > 0 && (
        <div className="jb-chk-blocks__list">
          {props.item.blocks.map((block) => {
            const isEditing = editingBlockId === block.id;
            const isAiBlock = block.authorRole === 'ai';
            const blockTimeText = formatUtils.formatRelativeTimeLabel({ timestamp: block.updatedAt });

            let roleColor = 'blue';
            let roleLabel = '人工';
            let roleIcon = <antdIcons.UserOutlined />;
            if (isAiBlock) {
              roleColor = 'cyan';
              roleLabel = 'AI';
              roleIcon = <antdIcons.RobotOutlined />;
            }

            return (
              <div key={block.id} className="jb-chk-block-card" data-role={block.authorRole}>
                <div className="jb-chk-block-card__head">
                  <div className="jb-chk-block-card__author">
                    <antd.Tag color={roleColor} icon={roleIcon} className="jb-chk-block-card__role-tag">
                      {roleLabel}
                    </antd.Tag>
                    <span className="jb-chk-block-card__name">{block.author}</span>
                    {block.title.trim().length > 0 && (
                      <span className="jb-chk-block-card__title">{block.title}</span>
                    )}
                  </div>

                  <div className="jb-chk-block-card__ops">
                    {blockTimeText.length > 0 && (
                      <span className="jb-chk-block-card__time">{blockTimeText}</span>
                    )}
                    {!isAiBlock && !isEditing && (
                      <>
                        <antd.Button
                          type="text"
                          size="small"
                          icon={<antdIcons.EditOutlined />}
                          aria-label="编辑此条进展记录"
                          onClick={() => handleStartEdit(block)}
                        />
                        <antd.Popconfirm
                          title="确定删除这条进展记录吗？"
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void handleDeleteBlock(block.id)}
                        >
                          <antd.Button
                            type="text"
                            size="small"
                            danger
                            icon={<antdIcons.DeleteOutlined />}
                            aria-label="删除此条进展记录"
                          />
                        </antd.Popconfirm>
                      </>
                    )}
                  </div>
                </div>

                {isEditing && (
                  <div className="jb-chk-block-card__editor">
                    <antd.Input
                      size="small"
                      disabled={savingEdit}
                      value={editTitleDraft}
                      placeholder="可选小标题…"
                      onChange={(ev) => setEditTitleDraft(ev.target.value)}
                    />
                    <richTextEditor.RichTextEditor
                      compact
                      disabled={savingEdit}
                      value={editContentDraft}
                      minHeightPx={96}
                      placeholder="编辑进展记录（支持贴图与拖入附件，Ctrl+Enter 保存）…"
                      ariaLabel="编辑进展记录内容"
                      onChange={setEditContentDraft}
                      onSubmitShortcut={() => void handleSaveEdit()}
                    />
                    <div className="jb-chk-block-card__editor-actions">
                      <antd.Button
                        size="small"
                        disabled={savingEdit}
                        onClick={() => setEditingBlockId('')}
                      >
                        取消
                      </antd.Button>
                      <antd.Button
                        type="primary"
                        size="small"
                        loading={savingEdit}
                        icon={<antdIcons.SaveOutlined />}
                        onClick={() => void handleSaveEdit()}
                      >
                        保存
                      </antd.Button>
                    </div>
                  </div>
                )}

                {!isEditing && (
                  <div className="jb-chk-block-card__content">
                    <markdownBody.MarkdownBody markdownText={block.content} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
