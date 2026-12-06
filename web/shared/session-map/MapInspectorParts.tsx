/**
 * 积木 AI 会话地图与工作区共用节点头部与检查面板子部件（归属 web/shared/session-map/）：
 * 1. 提供会话状态标签查表、共用 SessionMetaHeader 节点元信息头与多 Bot 归属协作轨迹组件；
 * 2. 提供只读问答正文视图（InspectorReadView），工具配对统一委托 web/utils/SessionToolUtils.ts；
 * 3. 挂载方：web/plugins/session-map/MapInspector.tsx、web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as sessionToolUtils from '../../utils/SessionToolUtils.ts';
import * as effortUtils from '../../utils/ThinkingEffortUtils.ts';
import * as markdownBody from '../MarkdownBody.tsx';
import * as thinkingEffortSelect from '../ThinkingEffortSelect.tsx';
import * as toolExecCard from '../ToolExecutionCard.tsx';

/** 状态对应的 Ant Design Tag 颜色与中文标签查表。 */
export const INSPECTOR_STATUS_MAP: Readonly<
  Record<types.SessionState, {
    /** Tag 主题色彩名称。 */
    readonly color: string;
    /** 状态中文标签文案。 */
    readonly label: string;
  }>
> = {
  idle: { color: 'default', label: '空闲' },
  running: { color: 'processing', label: '运行中' },
  done: { color: 'success', label: '已完成' },
  stopped: { color: 'warning', label: '已停止' },
  failed: { color: 'error', label: '失败' },
  archived: { color: 'default', label: '已归档' },
};

/**
 * 从会话详情中提取用户首条提问、最终回答正文与配对工具执行列表（内部辅助）。
 * @param input 完整会话详情与节点摘要兜底对象。
 * @returns 整理后的提问、回答与可展开工具执行清单。
 */
function extractInspectorBodies(input: {
  /** 懒加载获取的会话完整详情。 */
  readonly detail: types.SessionDetail | undefined;
  /** 详情尚未就绪时的地图节点摘要兜底。 */
  readonly fallbackNode: mapTypes.SessionMapNode;
}): {
  /** 用户首条非空提问正文。 */
  readonly promptText: string;
  /** 助手最近一条非空回复正文。 */
  readonly replyText: string;
  /** 配对完成的全部工具执行清单。 */
  readonly toolItems: readonly types.PairedToolExecution[];
} {
  const detail = input.detail;
  if (detail === undefined) {
    return {
      promptText: input.fallbackNode.promptPreview,
      replyText: input.fallbackNode.replyPreview,
      toolItems: [],
    };
  }

  let promptText = '';
  let replyText = '';
  for (const msg of detail.transcript) {
    if (msg.role === 'user' && promptText.length === 0 && msg.text.trim().length > 0) {
      promptText = msg.text;
    }
    if (msg.role === 'assistant' && msg.text.trim().length > 0) {
      replyText = msg.text;
    }
  }
  if (promptText.length === 0) {
    promptText = input.fallbackNode.promptPreview;
  }
  if (replyText.length === 0) {
    replyText = input.fallbackNode.replyPreview;
    if (detail.reply.trim().length > 0) {
      replyText = detail.reply;
    }
  }

  const toolItems = sessionToolUtils.collectTranscriptPairedTools({ transcript: detail.transcript });
  return { promptText, replyText, toolItems };
}

/** 多 Bot 归属展示组件属性。 */
export interface InspectorBotAttributionProps {
  /** 当前选中的会话地图节点摘要。 */
  readonly node: mapTypes.SessionMapNode;
}

/**
 * 渲染选中会话的多 Bot 归属与协作轨迹（单 Bot 时简洁，多 Bot 时展示来源、当前与历史链条）。
 * 挂载方：SessionMetaHeader（本模块内部）、MapInspector.tsx、WorkspaceSessionChatPane.tsx。
 * @param props 选中节点摘要。
 * @returns 多 Bot 归属区域 JSX 元素或空。
 */
export function InspectorBotAttribution(props: InspectorBotAttributionProps): react.JSX.Element | null {
  const attr = botAttrUtils.resolveBotAttribution({ node: props.node });
  if (attr.chain.length === 0) return null;

  if (!attr.isMulti) {
    return (
      <div className="jb-smap-inspector__bot-single">
        <span className="jb-smap-inspector__bot-key">归属 Bot</span>
        <antd.Tag className="jb-tag-tight">{attr.origin}</antd.Tag>
      </div>
    );
  }

  return (
    <div className="jb-smap-inspector__bot-trail">
      <div className="jb-smap-inspector__bot-row">
        <span className="jb-smap-inspector__bot-key">来源</span>
        <antd.Tag color="geekblue" className="jb-tag-tight">{attr.origin}</antd.Tag>
        <span className="jb-smap-inspector__bot-arrow">→</span>
        <span className="jb-smap-inspector__bot-key">当前</span>
        <antd.Tag color="cyan" className="jb-tag-tight">{attr.current}</antd.Tag>
      </div>
      <div className="jb-smap-inspector__bot-row">
        <span className="jb-smap-inspector__bot-key">协作轨迹</span>
        <span className="jb-smap-inspector__bot-chain">{attr.chain.join(' → ')}</span>
      </div>
    </div>
  );
}

/** 共用会话节点元信息头部组件属性。 */
export interface SessionMetaHeaderProps {
  /** 当前选中的会话地图节点摘要。 */
  readonly node: mapTypes.SessionMapNode;
  /** 当前实时生效的会话状态（工作区详情优先于快照摘要）。 */
  readonly effectiveState: types.SessionState;
  /** 展示步数计数。 */
  readonly steps: number;
  /** 展示消息条数计数。 */
  readonly messageCount: number;
  /** 展示的执行模型标识（空串时不渲染模型段）。 */
  readonly displayModel: string;
  /** 可选当前会话思考强度档位。 */
  readonly displayThinkingEffort?: types.ThinkingEffort;
  /** 可选展示的会话简短标题（支持行内重命名展示）。 */
  readonly sessionTitle?: string;
  /** 可选标题行外层自定义类名（默认 jb-smap-inspector__title-row）。 */
  readonly titleRowClassName?: string;
  /** 可选标题行右侧动作区（如关闭按钮或「工作区文件 / + 新对话」按钮）。 */
  readonly titleAction?: react.ReactNode;
  /** 是否将多 Bot 归属与父节点链接同排包裹在 jb-ws-chat-pane__attr-row 内。 */
  readonly inlineAttributionRow?: boolean;
  /** 后台工作分支父节点链接文案前缀（默认「派生自父节点」）。 */
  readonly workParentPrefix?: string;
  /** 切换选中指定父节点会话回调。 */
  readonly onSelectNode: (input: {
    /** 目标 20 位父会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 可选行内标题重命名保存回调（传入时支持点击编辑或双击标题改名）。 */
  readonly onRenameTitle?: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 修改后的简短标题文本。 */
    readonly nextTitle: string;
  }) => Promise<void>;
}

/**
 * 渲染会话地图检查面板与工作区多轮聊天区共用的节点元信息头部（可编辑简短标题、类型/状态标签、可复制 ID、最后活跃时间与多 Bot 归属）。
 * 挂载方：web/plugins/session-map/MapInspector.tsx、web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param props 节点元数据、实时状态计数与父节点跳转回调属性。
 * @returns 节点元信息头部内容片段 JSX 元素。
 */
export function SessionMetaHeader(props: SessionMetaHeaderProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const node = props.node;

  //==========================================================
  //  1. 维护行内标题编辑状态与防重复提交锁
  //==========================================================
  /** 是否处于行内重命名编辑态。 */
  const [editingTitle, setEditingTitle] = react.useState<boolean>(false);
  /** 标题输入框当前草稿文本。 */
  const [titleDraft, setTitleDraft] = react.useState<string>('');
  /** 标题保存请求是否进行中。 */
  const [savingTitle, setSavingTitle] = react.useState<boolean>(false);
  /** 防止 Enter 与 Blur 连触重复提交的互斥锁。 */
  const renameLockRef = react.useRef<boolean>(false);

  react.useEffect(() => {
    setEditingTitle(false);
    setTitleDraft('');
    renameLockRef.current = false;
  }, [node.id]);

  /** 解析当前展示的会话简短标题。 */
  let shownTitle = '';
  if (typeof props.sessionTitle === 'string' && props.sessionTitle.trim().length > 0) {
    shownTitle = props.sessionTitle.trim();
  }
  if (shownTitle.length === 0 && typeof node.title === 'string' && node.title.trim().length > 0) {
    shownTitle = node.title.trim();
  }

  /** 启动行内标题编辑。 */
  const handleStartEditTitle = (): void => {
    if (props.onRenameTitle === undefined) return;

    setTitleDraft(shownTitle);
    setEditingTitle(true);
  };

  /** 提交行内标题保存并退出编辑态。 */
  const handleCommitTitle = async (): Promise<void> => {
    if (props.onRenameTitle === undefined || renameLockRef.current || !editingTitle) return;

    const cleanNext = titleDraft.trim();
    if (cleanNext.length === 0 || cleanNext === shownTitle) {
      setEditingTitle(false);
      return;
    }

    renameLockRef.current = true;
    setSavingTitle(true);
    try {
      await props.onRenameTitle({ sessionId: node.id, nextTitle: cleanNext });
    } finally {
      renameLockRef.current = false;
      setSavingTitle(false);
      setEditingTitle(false);
    }
  };

  //==========================================================
  //  2. 映射节点类型标签、状态标签、最后活跃时刻与父节点跳转前缀
  //==========================================================
  let statusMeta = INSPECTOR_STATUS_MAP.idle;
  const matchedStatus = INSPECTOR_STATUS_MAP[props.effectiveState];
  if (matchedStatus !== undefined) {
    statusMeta = matchedStatus;
  }

  let kindTagColor = 'cyan';
  let kindTagLabel = '前台主干';
  let parentPrefix = '分叉自父节点';
  if (node.kind === 'work') {
    kindTagColor = 'gold';
    kindTagLabel = '后台分支';
    parentPrefix = '派生自父节点';
    if (props.workParentPrefix !== undefined && props.workParentPrefix.length > 0) {
      parentPrefix = props.workParentPrefix;
    }
  }

  let titleRowClass = 'jb-smap-inspector__title-row';
  if (props.titleRowClassName !== undefined && props.titleRowClassName.length > 0) {
    titleRowClass = props.titleRowClassName;
  }
  const cleanModel = props.displayModel.trim();
  const activityLabel = formatUtils.formatSessionActivityLabel({
    updatedAt: node.updatedAt,
    createdAt: node.createdAt,
  });
  const activityTooltip = formatUtils.formatSessionTimeTooltip({
    updatedAt: node.updatedAt,
    createdAt: node.createdAt,
  });
  const canRename = props.onRenameTitle !== undefined;
  const hasTitleBar = shownTitle.length > 0 || canRename;

  //==========================================================
  //  3. 组装标题行、标签芯片、最后活跃元信息、多 Bot 归属与父节点跳转
  //==========================================================
  const attrAndParent = (
    <>
      <InspectorBotAttribution node={node} />

      {node.forkFromSessionId !== null && (
        <button
          type="button"
          className="jb-smap-inspector__parent-link"
          onClick={() => {
            if (node.forkFromSessionId !== null) {
              props.onSelectNode({ sessionId: node.forkFromSessionId });
            }
          }}
        >
          <antdIcons.ForkOutlined />
          <span>
            {parentPrefix} #{node.forkFromSessionId.slice(-6)}
          </span>
        </button>
      )}
    </>
  );

  let titleTooltip = shownTitle;
  if (canRename) {
    titleTooltip = `${shownTitle}（双击可重命名）`;
  }

  return (
    <>
      {hasTitleBar && (
        <div className="jb-smap-inspector__session-bar">
          {!editingTitle && (
            <div className="jb-smap-inspector__session-left">
              <span
                className="jb-smap-inspector__session-title"
                title={titleTooltip}
                onDoubleClick={handleStartEditTitle}
              >
                {shownTitle}
              </span>
              {canRename && (
                <antd.Tooltip title="重命名会话标题">
                  <button
                    type="button"
                    className="jb-smap-inspector__edit-btn"
                    aria-label="重命名会话标题"
                    onClick={handleStartEditTitle}
                  >
                    <antdIcons.EditOutlined />
                  </button>
                </antd.Tooltip>
              )}
            </div>
          )}
          {editingTitle && (
            <div className="jb-smap-inspector__session-left">
              <antd.Input
                size="small"
                autoFocus
                className="jb-smap-inspector__title-input"
                value={titleDraft}
                disabled={savingTitle}
                maxLength={120}
                placeholder="输入会话简短标题…"
                onChange={(ev) => setTitleDraft(ev.target.value)}
                onPressEnter={() => void handleCommitTitle()}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape') {
                    setEditingTitle(false);
                  }
                }}
                onBlur={() => void handleCommitTitle()}
              />
            </div>
          )}
          {props.titleAction}
        </div>
      )}

      <div className={titleRowClass}>
        <div className="jb-smap-inspector__chips">
          <antd.Tag color={kindTagColor} className="jb-tag-tight">
            {kindTagLabel}
          </antd.Tag>
          <antd.Tag color={statusMeta.color} className="jb-tag-tight">
            {statusMeta.label}
          </antd.Tag>
          <button
            type="button"
            className="jb-mono-chip jb-mono-chip--btn"
            title="复制完整 20 位会话编号"
            onClick={() => {
              void clipboardUtils.copyTextSafe({ text: node.id }).then((copied) => {
                if (copied) {
                  void antdMsg.success('已复制 20 位会话 ID');
                  return;
                }
                void antdMsg.error('复制失败，当前环境不支持剪贴板写入');
              });
            }}
          >
            <span>{node.id}</span>
            <antdIcons.CopyOutlined />
          </button>
        </div>
        {!hasTitleBar && props.titleAction}
      </div>

      <div className="jb-smap-inspector__meta">
        <span title={activityTooltip}>{activityLabel}</span>
        <span>·</span>
        <span>{String(props.steps)} 步</span>
        <span>·</span>
        <span>{String(props.messageCount)} 条消息</span>
        {cleanModel.length > 0 && (
          <>
            <span>·</span>
            <span className="jb-smap-inspector__model" title={`当前会话模型：${cleanModel}`}>
              {cleanModel}
            </span>
          </>
        )}
        {props.displayThinkingEffort !== undefined
          && effortUtils.isConcreteThinkingEffort({ effort: props.displayThinkingEffort }) && (
          <>
            <span>·</span>
            <thinkingEffortSelect.ThinkingEffortBadge effort={props.displayThinkingEffort} compact />
          </>
        )}
      </div>

      {props.inlineAttributionRow === true && <div className="jb-ws-chat-pane__attr-row">{attrAndParent}</div>}
      {props.inlineAttributionRow !== true && attrAndParent}
    </>
  );
}

/** 检查面板正文滚动区域组件属性。 */
export interface InspectorReadViewProps {
  /** 当前选中节点摘要。 */
  readonly node: mapTypes.SessionMapNode;
  /** 懒加载完整详情。 */
  readonly detail: types.SessionDetail | undefined;
  /** 是否正在懒加载正文。 */
  readonly loadingDetail: boolean;
}

/**
 * 渲染机器人会话地图检查面板中的用户指令、助手 Markdown 回复与可展开工具执行列表。
 * 挂载方：web/plugins/session-map/MapInspector.tsx。
 * @param props 正文展示所需属性。
 * @returns 正文区域 JSX 元素。
 */
export function InspectorReadView(props: InspectorReadViewProps): react.JSX.Element {
  const bodies = extractInspectorBodies({ detail: props.detail, fallbackNode: props.node });
  return (
    <div className="jb-smap-inspector__body">
      <section className="jb-smap-inspector__block">
        <div className="jb-smap-inspector__label">用户指令</div>
        <div className="jb-smap-inspector__prompt">
          {bodies.promptText.length > 0 && <markdownBody.MarkdownBody markdownText={bodies.promptText} />}
          {bodies.promptText.length === 0 && <span className="jb-smap-inspector__muted">（无用户提问文本）</span>}
        </div>
      </section>

      <section className="jb-smap-inspector__block">
        <div className="jb-smap-inspector__label">
          <span>助手回复</span>
          {props.loadingDetail && <antd.Spin size="small" />}
        </div>
        <div className="jb-smap-inspector__reply">
          {bodies.replyText.length > 0 && <markdownBody.MarkdownBody markdownText={bodies.replyText} />}
          {bodies.replyText.length === 0 && (
            <span className="jb-smap-inspector__muted">
              {props.node.state === 'running' && '模型正在并发推理中…'}
              {props.node.state !== 'running' && '暂无文本回复'}
            </span>
          )}
        </div>
      </section>

      {bodies.toolItems.length > 0 && (
        <section className="jb-smap-inspector__block">
          <div className="jb-smap-inspector__label">
            工具调用（{String(bodies.toolItems.length)} · 点击展开入参与结果）
          </div>
          <div className="jb-smap-inspector__tools">
            <toolExecCard.ToolExecutionList tools={bodies.toolItems} compact />
          </div>
        </section>
      )}
    </div>
  );
}
