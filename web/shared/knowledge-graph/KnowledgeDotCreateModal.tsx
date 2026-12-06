/**
 * 积木 AI 思考网画布「+ 新建知识节点」弹窗组件（归位 web/shared/knowledge-graph/）：
 * 挂载方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as thinkingGraphApi from '../../core/ThinkingGraphApi.ts';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as viewportHelper from './KnowledgeDotViewportHelper.ts';

/** 新建知识节点弹窗组件属性契约。 */
export interface KnowledgeDotCreateModalProps {
  /** 弹窗开关态。 */
  readonly open: boolean;
  /** 目标归属机器人 ID。 */
  readonly botId: string;
  /** 当前激活会话 ID（创建时可选关联）。 */
  readonly activeSessionId: string;
  /** 关闭弹窗回调。 */
  readonly onClose: () => void;
  /** 创建成功回调。 */
  readonly onCreated: (input: { readonly nodeId: string }) => void;
}

/**
 * 渲染思考网画布「新建知识库节点」表单弹窗。
 * 挂载方：web/shared/knowledge-graph/KnowledgeDotCanvas.tsx。
 * @param props 弹窗显隐、机器人上下文与成功关闭回调。
 * @returns 新建知识弹窗 JSX 元素。
 */
export function KnowledgeDotCreateModal(props: KnowledgeDotCreateModalProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  // ==================== 1. 维护新建草稿状态并重置开关 ====================
  const [title, setTitle] = react.useState<string>('');
  const [nodeType, setNodeType] = react.useState<mapTypes.ThinkingNodeType>('knowledge');
  const [tagsText, setTagsText] = react.useState<string>('');
  const [summary, setSummary] = react.useState<string>('');
  const [submitting, setSubmitting] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (props.open) {
      setTitle('');
      setNodeType('knowledge');
      setTagsText('');
      setSummary('');
      setSubmitting(false);
    }
  }, [props.open]);

  // ==================== 2. 提交创建知识节点请求 ====================
  const handleCreateSubmit = async (): Promise<void> => {
    const cleanTitle = title.trim();
    if (cleanTitle.length === 0 || props.botId.length === 0 || submitting) return;

    const tags = formatUtils.normalizeTagList({ raw: tagsText.split(/[,，\s]+/u) });
    setSubmitting(true);
    try {
      const res = await thinkingGraphApi.upsertThinkingNode({
        botId: props.botId,
        nodeType,
        title: cleanTitle,
        summary: summary.trim(),
        mandatory: nodeType === 'constraint',
        tags,
        actor: 'human/manual',
        sessionId: props.activeSessionId,
      });
      void antdMsg.success('已新建知识节点');
      props.onClose();
      props.onCreated({ nodeId: res.node.id });
    } catch (err: unknown) {
      setSubmitting(false);
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '新建知识节点失败' }));
    }
  };

  return (
    <antd.Modal
      title="新建知识库节点"
      open={props.open}
      confirmLoading={submitting}
      okText="创建"
      cancelText="取消"
      onCancel={() => { if (!submitting) { props.onClose(); } }}
      onOk={() => void handleCreateSubmit()}
      okButtonProps={{ disabled: title.trim().length === 0 }}
    >
      <div className="jb-modal-form">
        <div className="jb-modal-field">
          <label className="jb-modal-label">
            标题（推荐 ≤16 字，60% 缩放清晰可读 · {String(title.length)}/20）
          </label>
          <antd.Input
            maxLength={20}
            value={title}
            placeholder="简明知识标题（≤20 字）…"
            onChange={(ev) => setTitle(ev.target.value)}
          />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">节点类别</label>
          <antd.Select
            value={nodeType}
            options={viewportHelper.TYPE_OPTIONS}
            onChange={(val) => setNodeType(val)}
          />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">#标签（逗号或空格分隔）</label>
          <antd.Input
            value={tagsText}
            placeholder="例如：架构规范, 工具手册"
            onChange={(ev) => setTagsText(ev.target.value)}
          />
        </div>
        <div className="jb-modal-field">
          <label className="jb-modal-label">正文详情与使用要点</label>
          <antd.Input.TextArea
            value={summary}
            autoSize={{ minRows: 3, maxRows: 6 }}
            placeholder="填写知识点正文、约束规则或工具使用技巧…"
            onChange={(ev) => setSummary(ev.target.value)}
          />
        </div>
      </div>
    </antd.Modal>
  );
}
