/**
 * 积木 AI 独立手机端「工作清单」任务进展 / 记录块列表与富文本追加编辑组件：
 * 1. 按时间展示全部进展记录块，区分「人工 / AI」署名徽章、更新时间与 MarkdownBody（含图片预览与附件下载卡片）；
 * 2. 新增与编辑人工记录块全面升级为紧凑版 TipTap 富文本编辑器（支持传图、挂附件、粘贴图片与源码切换）；
 * 3. 挂载方：web-mobile/views/checklist/MobileChecklistDetailPage.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as markdownBody from '../../shared/MarkdownBody.tsx';
import * as richTextEditor from '../../shared/MobileRichTextEditor.tsx';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import * as uiStore from '../../stores/UiStore.ts';
import type * as checklistTypes from '../../types/ChecklistTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 进展记录块区组件属性契约。 */
export interface MobileChecklistBlockListProps {
  /** 当前详情页正在查看的任务对象。 */
  readonly item: checklistTypes.ChecklistItem;
}

/**
 * 渲染单条任务底部的「进展 / 记录块」时间列表与 TipTap 富文本追加框。
 * 挂载方：web-mobile/views/checklist/MobileChecklistDetailPage.tsx。
 * @param props 包含当前任务对象的属性。
 * @returns 进展记录块区域 JSX 元素。
 */
export function MobileChecklistBlockList(props: MobileChecklistBlockListProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const authMe = uiStore.useUiStore((state) => state.authMe);
  const addBlock = checklistStore.useChecklistStore((state) => state.addBlock);
  const updateBlock = checklistStore.useChecklistStore((state) => state.updateBlock);
  const deleteBlock = checklistStore.useChecklistStore((state) => state.deleteBlock);

  const [newContent, setNewContent] = react.useState<string>('');
  const [adding, setAdding] = react.useState<boolean>(false);
  const [editingBlockId, setEditingBlockId] = react.useState<string>('');
  const [editTitleDraft, setEditTitleDraft] = react.useState<string>('');
  const [editContentDraft, setEditContentDraft] = react.useState<string>('');
  const [savingEdit, setSavingEdit] = react.useState<boolean>(false);

  react.useEffect(() => {
    setNewContent('');
    setEditingBlockId('');
    setEditTitleDraft('');
    setEditContentDraft('');
  }, [props.item.id]);

  let humanAuthorName = '我';
  if (authMe !== undefined && authMe.user.displayName.trim().length > 0) {
    humanAuthorName = authMe.user.displayName.trim();
  }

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
      void antdMsg.success('已追加进展记录');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err }));
    } finally {
      setAdding(false);
    }
  };

  const handleStartEdit = (block: checklistTypes.ChecklistBlock): void => {
    setEditingBlockId(block.id);
    setEditTitleDraft(block.title);
    setEditContentDraft(block.content);
  };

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

  return (
    <section className="jb-chk-blocks" aria-label="任务进展与记录块区域">
      <div className="jb-chk-detail-section-head">
        <span className="jb-chk-detail-section-head__title">
          <antdIcons.MessageOutlined />
          <span>进展记录块</span>
        </span>
        <span className="jb-mono-chip">{String(props.item.blocks.length)}</span>
      </div>

      {props.item.blocks.length === 0 && (
        <div className="jb-empty-hint">暂无进展记录，可在下方输入过程结论、截图或附件</div>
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
                          aria-label="编辑进展记录"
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
                            aria-label="删除进展记录"
                          />
                        </antd.Popconfirm>
                      </>
                    )}
                  </div>
                </div>

                {isEditing && (
                  <div className="jb-chk-block-card__editor">
                    <antd.Input
                      disabled={savingEdit}
                      value={editTitleDraft}
                      placeholder="可选小标题…"
                      onChange={(ev) => setEditTitleDraft(ev.target.value)}
                    />
                    <richTextEditor.MobileRichTextEditor
                      compact
                      disabled={savingEdit}
                      value={editContentDraft}
                      placeholder="编辑进展正文、上传图片或挂附件…"
                      onChange={setEditContentDraft}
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

      <div className="jb-chk-block-composer">
        <richTextEditor.MobileRichTextEditor
          compact
          disabled={adding}
          value={newContent}
          placeholder="追加进展结论、📷 传图或 📎 挂附件…"
          onChange={setNewContent}
        />
        <div className="jb-chk-block-composer__foot">
          <span className="jb-chk-block-composer__hint">署名：{humanAuthorName}</span>
          <antd.Button
            type="primary"
            size="small"
            loading={adding}
            disabled={newContent.trim().length === 0}
            icon={<antdIcons.PlusOutlined />}
            onClick={() => void handleAppendBlock()}
          >
            追加记录
          </antd.Button>
        </div>
      </div>
    </section>
  );
}
