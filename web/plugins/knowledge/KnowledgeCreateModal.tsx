/**
 * 积木 AI 「知识库」新建知识/子内容弹窗组件（KnowledgeCreateModal）：
 * 1. 从 KnowledgeView.tsx 拆出以保持主容器简洁且严格控制单文件行数 < 560；
 * 2. 支持顶层知识（可选归属机器人）或挂接指定父知识的快速子内容创建，创建后立即跳转编辑。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as footerPanelMod from './KnowledgeFooterPanel.tsx';

/** 新建知识弹窗草稿状态结构。 */
export interface KnowledgeCreateDraft {
  readonly open: boolean;        /** 弹窗是否打开 */
  readonly botId: string;        /** 目标归属机器人 ID */
  readonly parentId: string;     /** 可选上级知识 ID */
  readonly parentTitle: string;  /** 上级知识展示标题 */
  readonly title: string;        /** 新建知识标题草稿 */
  readonly tagsText: string;     /** 逗号或空格分隔的标签输入文本 */
  readonly submitting: boolean;  /** 是否正在提交创建请求 */
}

/** 空白新建草稿初始常量。 */
export const INIT_KNOW_CREATE_DRAFT: KnowledgeCreateDraft = {
  open: false,
  botId: '',
  parentId: '',
  parentTitle: '',
  title: '',
  tagsText: '',
  submitting: false,
};

/** 新建知识弹窗组件属性契约。 */
export interface KnowledgeCreateModalProps {
  readonly draft: KnowledgeCreateDraft;                                           /** 当前弹窗表单草稿 */
  readonly bots: readonly types.BotProfile[];                                       /** 全部可用机器人列表 */
  readonly onChangeDraft: react.Dispatch<react.SetStateAction<KnowledgeCreateDraft>>; /** 更新草稿回调 */
  readonly onCreated: (input: { readonly node: mapTypes.ThinkingNodeItem }) => void; /** 创建成功回调 */
}

/**
 * 渲染新建知识与子内容弹窗。
 * 挂载方：web/plugins/knowledge/KnowledgeView.tsx。
 * @param props 草稿状态、机器人清单与提交回调。
 * @returns AntD Modal JSX 元素。
 */
export function KnowledgeCreateModal(props: KnowledgeCreateModalProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const { draft, onChangeDraft } = props;
  const botSelectOpts = react.useMemo(
    () => props.bots.map((b) => ({ value: b.id, label: `${b.name} (${b.id})` })),
    [props.bots],
  );

  const handleSubmit = async (): Promise<void> => {
    const cleanTitle = draft.title.trim();
    if (cleanTitle.length === 0 || draft.botId.length === 0 || draft.submitting) return;

    const tags = formatUtils.normalizeTagList({ raw: draft.tagsText.split(/[,，\s]+/u) });
    onChangeDraft((prev) => ({ ...prev, submitting: true }));
    try {
      const saved = await footerPanelMod.saveKbNode({
        botId: draft.botId,
        parentId: draft.parentId,
        nodeType: 'knowledge',
        category: '知识',
        title: cleanTitle,
        mandatory: false,
        tags,
        summary: '',
        actor: 'human/manual',
      });
      onChangeDraft(INIT_KNOW_CREATE_DRAFT);
      props.onCreated({ node: saved });
      void antdMsg.success('已创建知识条目');
    } catch (err: unknown) {
      onChangeDraft((prev) => ({ ...prev, submitting: false }));
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '创建知识条目失败' }));
    }
  };

  let modalTitle = '新建知识条目';
  if (draft.parentTitle.length > 0) {
    modalTitle = `在「${draft.parentTitle}」下新建子内容`;
  }

  return (
    <antd.Modal
      title={modalTitle}
      open={draft.open}
      confirmLoading={draft.submitting}
      okText="创建并编辑"
      cancelText="取消"
      onCancel={() => { if (!draft.submitting) { onChangeDraft(INIT_KNOW_CREATE_DRAFT); } }}
      onOk={() => void handleSubmit()}
      okButtonProps={{ disabled: draft.title.trim().length === 0 || draft.botId.length === 0 }}
    >
      <div className="jb-modal-form">
        {draft.parentId.length === 0 && props.bots.length > 0 && (
          <div className="jb-modal-field">
            <label className="jb-modal-label">归属机器人</label>
            <antd.Select<string>
              value={draft.botId}
              options={botSelectOpts}
              onChange={(val) => onChangeDraft((prev) => ({ ...prev, botId: val }))}
            />
          </div>
        )}
        <div className="jb-modal-field">
          <label className="jb-modal-label">标题（{String(draft.title.length)}/60）</label>
          <antd.Input
            maxLength={60}
            value={draft.title}
            placeholder="输入知识条目标题…"
            onChange={(ev) => onChangeDraft((prev) => ({ ...prev, title: ev.target.value }))}
          />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">#标签（逗号或空格分隔）</label>
          <antd.Input
            value={draft.tagsText}
            placeholder="例如：架构规范, 调试经验"
            onChange={(ev) => onChangeDraft((prev) => ({ ...prev, tagsText: ev.target.value }))}
          />
        </div>
      </div>
    </antd.Modal>
  );
}
