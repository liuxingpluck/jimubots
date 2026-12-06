/**
 * 积木 AI 「工作清单 / 工作台」新建任务弹窗组件（ChecklistCreateModal）：
 * 支持一次性完整填写任务标题、多个 `#标签` 与初始 Markdown 正文并提交创建。
 * 挂载方：web/plugins/checklist/ChecklistBoard.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as checklistStoreMod from '../../stores/ChecklistStore.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 新建任务弹窗组件属性契约。 */
export interface ChecklistCreateModalProps {
  /** 弹窗当前是否处于打开状态。 */
  readonly open: boolean;
  /** 关闭弹窗的回调函数。 */
  readonly onClose: () => void;
}

/**
 * 将标签输入框中的空白、逗号或分号分隔文本拆解为干净去重标签数组。
 * @param input 原始标签输入字符串。
 * @returns 规范化后的纯标签列表。
 */
function parseModalTagsText(input: { readonly rawText: string }): readonly string[] {
  const tokens = input.rawText.split(/[\s,，;；]+/u);
  return formatUtils.normalizeTagList({ raw: tokens });
}

/**
 * 渲染支持标题、标签与 Markdown 正文一次录入的新建任务弹窗。
 * 挂载方：web/plugins/checklist/ChecklistBoard.tsx。
 * @param props 弹窗开关与关闭回调属性。
 * @returns 新建任务 Modal JSX 元素。
 */
export function ChecklistCreateModal(props: ChecklistCreateModalProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  /** 创建任务 Store 动作。 */
  const createItem = checklistStoreMod.useChecklistStore((state) => state.createItem);

  /** 弹窗任务标题草稿。 */
  const [titleDraft, setTitleDraft] = react.useState<string>('');
  /** 弹窗标签输入草稿（支持空格、逗号或 `#标签` 格式）。 */
  const [tagsDraft, setTagsDraft] = react.useState<string>('');
  /** 弹窗 Markdown 详细正文草稿。 */
  const [contentDraft, setContentDraft] = react.useState<string>('');
  /** 是否正在提交新建请求。 */
  const [submitting, setSubmitting] = react.useState<boolean>(false);
  /** 弹窗内表单校验或服务端异常提示。 */
  const [formError, setFormError] = react.useState<string>('');

  /** 每次重新打开弹窗时清空历史草稿与残留报错。 */
  react.useEffect(() => {
    if (!props.open) return;

    setTitleDraft('');
    setTagsDraft('');
    setContentDraft('');
    setFormError('');
  }, [props.open]);

  /** 实时解析当前输入的标签预览数组。 */
  const previewTags = react.useMemo(() => {
    return parseModalTagsText({ rawText: tagsDraft });
  }, [tagsDraft]);

  /** 校验并提交新建任务请求，成功后关闭弹窗并给出轻提示。 */
  const handleSubmit = async (): Promise<void> => {

    //==========================================================
    //  1. 校验必填任务标题与防重复提交
    //==========================================================
    const cleanTitle = titleDraft.trim();
    if (cleanTitle.length === 0) {
      setFormError('请输入任务标题');
      return;
    }
    if (submitting) return;

    //==========================================================
    //  2. 提交创建任务并在成功后关闭弹窗
    //==========================================================
    setSubmitting(true);
    setFormError('');
    try {
      const created = await createItem({
        title: cleanTitle,
        content: contentDraft,
        tags: previewTags,
        done: false,
      });
      void antdMsg.success(`已创建任务「${created.title}」`);
      props.onClose();
    } catch (err: unknown) {
      setFormError(errorUtils.extractErrorMessage({ err }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <antd.Modal
      title="新建工作清单任务"
      open={props.open}
      closable={!submitting}
      maskClosable={!submitting}
      cancelButtonProps={{ disabled: submitting }}
      onCancel={() => {
        if (!submitting) {
          props.onClose();
        }
      }}
      onOk={() => void handleSubmit()}
      confirmLoading={submitting}
      okText="创建任务"
      cancelText="取消"
    >
      <div className="jb-modal-form">
        {formError.length > 0 && <antd.Alert type="error" showIcon message={formError} />}

        <div className="jb-modal-field">
          <label className="jb-modal-label">任务标题（必填）</label>
          <antd.Input
            disabled={submitting}
            placeholder="简明描述要完成的事项…"
            value={titleDraft}
            onChange={(ev) => setTitleDraft(ev.target.value)}
            onPressEnter={() => void handleSubmit()}
          />
        </div>

        <div className="jb-modal-field">
          <label className="jb-modal-label">标签（可选，空格或逗号分隔，自动去除井号）</label>
          <antd.Input
            disabled={submitting}
            placeholder="例如：架构 前端 待跟进"
            value={tagsDraft}
            onChange={(ev) => setTagsDraft(ev.target.value)}
          />
          {previewTags.length > 0 && (
            <div className="jb-chk-preview-tags">
              {previewTags.map((tag) => (
                <span key={tag} className="jb-chk-card-tag jb-chk-card-tag--preview">
                  #{tag}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="jb-modal-field">
          <label className="jb-modal-label">正文说明（可选，支持 Markdown）</label>
          <antd.Input.TextArea
            disabled={submitting}
            autoSize={{ minRows: 4, maxRows: 10 }}
            placeholder="补充背景上下文、验收要点或参考链接…"
            value={contentDraft}
            onChange={(ev) => setContentDraft(ev.target.value)}
          />
        </div>
      </div>
    </antd.Modal>
  );
}
