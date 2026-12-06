/**
 * 积木 AI 独立手机端「完整新建清单任务」弹窗组件：
 * 1. 支持填写任务标题、所属父任务、多个标签与紧凑版 TipTap 富文本初始说明（含图片/附件上传）；
 * 2. 创建成功后自动关闭弹窗并直接进入详情页；
 * 3. 挂载方：web-mobile/views/checklist/MobileChecklistView.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as richTextEditor from '../../shared/MobileRichTextEditor.tsx';
import * as checklistStore from '../../stores/ChecklistStore.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as helpers from './ChecklistHelpers.ts';

/** 完整新建任务弹窗属性契约。 */
export interface MobileChecklistCreateModalProps {
  /** 弹窗当前是否打开。 */
  readonly open: boolean;
  /** 关闭弹窗回调。 */
  readonly onClose: () => void;
}

/**
 * 渲染手机端「新建工作清单任务」完整表单弹窗。
 * 挂载方：web-mobile/views/checklist/MobileChecklistView.tsx。
 * @param props 弹窗开关与关闭回调。
 * @returns 新建任务 Modal JSX 元素。
 */
export function MobileChecklistCreateModal(props: MobileChecklistCreateModalProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  const items = checklistStore.useChecklistStore((state) => state.items);
  const createItem = checklistStore.useChecklistStore((state) => state.createItem);

  const [title, setTitle] = react.useState<string>('');
  const [parentId, setParentId] = react.useState<string>('');
  const [tagsRaw, setTagsRaw] = react.useState<string>('');
  const [content, setContent] = react.useState<string>('');
  const [submitting, setSubmitting] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (!props.open) return;

    setTitle('');
    setParentId('');
    setTagsRaw('');
    setContent('');
  }, [props.open]);

  const parentOptions = react.useMemo(() => {
    return helpers.buildParentTaskOptions({ items, currentItemId: '' });
  }, [items]);

  const handleSubmit = async (): Promise<void> => {
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0) {
      void antdMsg.warning('请输入任务标题');
      return;
    }

    const tags = formatUtils.normalizeTagList({
      raw: tagsRaw.split(/[\s,，;；]+/u),
    });

    let parentPayload: string | null = null;
    if (parentId.trim().length > 0) {
      parentPayload = parentId.trim();
    }

    setSubmitting(true);
    try {
      const created = await createItem({
        title: cleanTitle,
        content: content.trim(),
        tags,
        done: false,
        parentId: parentPayload,
        openDetail: true,
      });
      void antdMsg.success(`已创建任务「${created.title}」`);
      props.onClose();
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '创建任务失败' }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <antd.Modal
      title="新建清单任务"
      open={props.open}
      onCancel={props.onClose}
      confirmLoading={submitting}
      okText="创建任务"
      cancelText="取消"
      width="92vw"
      onOk={() => void handleSubmit()}
    >
      <div className="jb-m-modal-form">
        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">任务标题（必填）</label>
          <antd.Input
            placeholder="例如：补充移动端无障碍测试清单"
            value={title}
            onChange={(ev) => setTitle(ev.target.value)}
          />
        </div>

        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">父任务归属（可选）</label>
          <antd.Select
            showSearch={{ optionFilterProp: 'label' }}
            className="jb-full-width"
            value={parentId}
            options={[...parentOptions]}
            onChange={(val) => {
              if (typeof val === 'string') {
                setParentId(val);
              }
            }}
          />
        </div>

        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">标签（空格或逗号分隔，可选）</label>
          <antd.Input
            placeholder="例如：移动端 优化 P1"
            value={tagsRaw}
            onChange={(ev) => setTagsRaw(ev.target.value)}
          />
        </div>

        <div className="jb-bot-cfg-field">
          <label className="jb-bot-cfg-label">详细说明（富文本 / 图片 / 附件）</label>
          <richTextEditor.MobileRichTextEditor
            compact
            minHeight={84}
            maxHeight={180}
            value={content}
            placeholder="填写验收标准、背景或上传参考截图…"
            onChange={setContent}
          />
        </div>
      </div>
    </antd.Modal>
  );
}
