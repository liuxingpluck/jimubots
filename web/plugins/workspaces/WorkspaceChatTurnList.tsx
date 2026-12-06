/**
 * 积木 AI 工作区右侧真多轮聊天消息流渲染组件（WorkspaceChatTurnList）：
 * 1. 基于共用 web/shared/ChatTurnCards.tsx 渲染多轮对话流（用户气泡 + 助手回复 + 模型徽章 + 可折叠工具入参/结果）；
 * 2. 支持刚提交续聊消息后的乐观用户气泡、运行中实时等待卡片、新会话首帧预览兜底与详情加载失败可重试提示；
 * 3. 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as chatTurnCards from '../../shared/ChatTurnCards.tsx';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import type * as sessionToolUtils from '../../utils/SessionToolUtils.ts';

/** 尚未落盘到服务端 transcript 前的乐观用户消息条目结构。 */
export interface OptimisticUserTurn {
  /** 本地临时唯一标识键。 */
  readonly id: string;
  /** 用户刚发送的提问正文。 */
  readonly text: string;
  /** 本地提交时的毫秒时间戳。 */
  readonly timestamp: number;
  /** 提交瞬间已拉取到的服务端 transcript 长度基线（用于新记录落盘后自动去重清除）。 */
  readonly baselineTranscriptLen: number;
}

/** 工作区多轮消息流组件属性契约。 */
export interface WorkspaceChatTurnListProps {
  /** 当前选中的会话地图节点摘要。 */
  readonly node: mapTypes.SessionMapNode;
  /** 已配对工具执行结果的多轮展示条目列表。 */
  readonly turnItems: readonly sessionToolUtils.SessionTurnDisplayItem[];
  /** 等待落盘的乐观用户消息列表。 */
  readonly optimisticTurns: readonly OptimisticUserTurn[];
  /** 是否正在首次加载会话详情。 */
  readonly loadingDetail: boolean;
  /** 首次加载或手动重试会话详情失败时的可读中文报错。 */
  readonly detailError: string;
  /** 当前会话是否处于运行中（含刚发送消息待回传态）。 */
  readonly isRunning: boolean;
  /** 当前会话负责展示的机器人友好名称。 */
  readonly botDisplayName: string;
  /** 当前会话展示使用的模型标识（用于助手模型徽章与运行中卡片）。 */
  readonly displayModel: string;
  /** 当前会话生效的思考强度档位。 */
  readonly displayThinkingEffort?: types.ThinkingEffort;
  /** 首次加载详情失败时点击重试按钮回调。 */
  readonly onRetryLoadDetail: () => void;
  /** 点击打开完整执行轨迹抽屉回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 可选初始视图模式。 */
    readonly viewMode?: types.SessionLogViewMode;
  }) => void;
  /** 点击主动终止运行中会话回调。 */
  readonly onStopSession: (input: {
    /** 待终止的 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}

/**
 * 渲染工作区右侧选中会话的完整多轮消息流、可折叠工具调用与实时运行卡片。
 * 挂载方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param props 多轮消息列表、状态标记与轨迹/停止/重试回调。
 * @returns 多轮消息流 JSX 元素。
 */
export function WorkspaceChatTurnList(props: WorkspaceChatTurnListProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 封装一键复制消息正文工具与空轨迹首帧预览判断
  //==========================================================
  /** 安全复制单条消息正文到剪贴板并弹出轻提示。 */
  const handleCopyText = (input: {
    /** 待复制文本。 */
    readonly text: string;
    /** 提示对象标签名。 */
    readonly label: string;
  }): void => {
    void clipboardUtils.copyTextSafe({ text: input.text }).then((ok) => {
      if (ok) {
        void antdMsg.success(`已复制${input.label}`);
      }
    });
  };

  /** 当前是否无任何正式转录条目且无乐观条目（需依赖节点预览兜底）。 */
  const hasFormalTurns = props.turnItems.length > 0;
  /** 节点摘要兜底提问预览文本。 */
  const fallbackPrompt = props.node.promptPreview.trim();
  /** 节点摘要兜底回复预览文本。 */
  const fallbackReply = props.node.replyPreview.trim();
  /** 是否展示新会话首帧预览兜底卡片。 */
  const showFallbackPreview =
    !hasFormalTurns
    && !props.loadingDetail
    && props.optimisticTurns.length === 0
    && (fallbackPrompt.length > 0 || fallbackReply.length > 0);

  //==========================================================
  //  2. 按时间顺序渲染加载态、错误重试态、正式多轮、乐观气泡与运行中等待条
  //==========================================================
  return (
    <div className="jb-ws-chat-turns">
      {props.loadingDetail && !hasFormalTurns && props.optimisticTurns.length === 0 && (
        <div className="jb-pending-card">
          <antd.Spin size="small" />
          <span>正在加载会话多轮历史与工具调用记录…</span>
        </div>
      )}

      {props.detailError.length > 0 && (
        <antd.Alert
          type="error"
          showIcon
          message="加载会话多轮记录失败"
          description={props.detailError}
          action={
            <antd.Button size="small" onClick={props.onRetryLoadDetail}>
              重试
            </antd.Button>
          }
        />
      )}

      {showFallbackPreview && (
        <>
          {fallbackPrompt.length > 0 && (
            <chatTurnCards.UserTurnCard
              markdownText={fallbackPrompt}
              footerExtra={<span>首条提问摘要</span>}
            />
          )}
          {fallbackReply.length > 0 && (
            <chatTurnCards.AssistantTurnCard
              botName={props.botDisplayName}
              model={props.displayModel}
              modelTitle={`当前会话模型：${props.displayModel}`}
              thinkingEffort={props.displayThinkingEffort}
              markdownText={fallbackReply}
              headActions={
                <antd.Tooltip title="复制完整回复">
                  <button
                    type="button"
                    className="jb-turn__foot-btn jb-turn__foot-btn--icon"
                    aria-label="复制助手回复"
                    onClick={() => handleCopyText({ text: fallbackReply, label: '助手回复' })}
                  >
                    <antdIcons.CopyOutlined />
                  </button>
                </antd.Tooltip>
              }
            />
          )}
        </>
      )}

      {!props.loadingDetail
        && props.detailError.length === 0
        && !hasFormalTurns
        && props.optimisticTurns.length === 0
        && !showFallbackPreview
        && !props.isRunning && (
          <div className="jb-empty-hint">当前会话尚无持久化消息记录，可在下方直接输入并发送消息。</div>
        )}

      {props.turnItems.map((item) => {
        /** 本条消息的本地时钟文本（HH:mm:ss）。 */
        const clockStr = formatUtils.formatClockTime({ timestampMs: item.timestamp });

        if (item.role === 'user') {
          let copyBtn: react.ReactNode;
          if (item.text.trim().length > 0) {
            copyBtn = (
              <button
                type="button"
                className="jb-turn__foot-btn"
                onClick={() => handleCopyText({ text: item.text, label: '用户消息' })}
              >
                <antdIcons.CopyOutlined />
                <span>复制</span>
              </button>
            );
          }
          return (
            <chatTurnCards.UserTurnCard
              key={item.id}
              markdownText={item.text}
              clockStr={clockStr}
              footerExtra={copyBtn}
            />
          );
        }

        if (item.role === 'toolResult') {
          /** 孤立工具返回状态标签文案。 */
          let statusLabel = '工具返回';
          /** 孤立工具返回状态颜色。 */
          let statusColor = 'cyan';
          if (item.isError) {
            statusLabel = '工具报错';
            statusColor = 'error';
          }
          /** 孤立工具返回标识。 */
          let callLabel = '';
          if (item.toolCallId !== undefined && item.toolCallId.trim().length > 0) {
            callLabel = `#${item.toolCallId.trim()}`;
          }
          return (
            <chatTurnCards.ToolResultTurnCard
              key={item.id}
              statusLabel={statusLabel}
              statusTagColor={statusColor}
              callLabel={callLabel}
              clockStr={clockStr}
              isError={item.isError}
              text={item.text}
            />
          );
        }

        /** 助手卡片是否同时既无正文又无工具记录。 */
        const hasBody = item.text.trim().length > 0;
        const hasTools = item.pairedTools.length > 0;
        if (!hasBody && !hasTools) return null;

        let statusTagLabel: string | undefined;
        let statusTagColor: string | undefined;
        if (item.isError) {
          statusTagLabel = '异常';
          statusTagColor = 'error';
        }

        let turnEffort = item.thinkingEffort;
        if (turnEffort === undefined) {
          turnEffort = props.displayThinkingEffort;
        }

        let copyAssistantBtn: react.ReactNode;
        if (hasBody) {
          copyAssistantBtn = (
            <antd.Tooltip title="复制完整回复">
              <button
                type="button"
                className="jb-turn__foot-btn jb-turn__foot-btn--icon"
                aria-label="复制助手回复"
                onClick={() => handleCopyText({ text: item.text, label: '助手回复' })}
              >
                <antdIcons.CopyOutlined />
              </button>
            </antd.Tooltip>
          );
        }

        let toolsSummaryNode: react.ReactNode;
        if (hasTools) {
          toolsSummaryNode = <span>调用 {String(item.pairedTools.length)} 个工具</span>;
        }

        return (
          <chatTurnCards.AssistantTurnCard
            key={item.id}
            botName={props.botDisplayName}
            clockStr={clockStr}
            model={props.displayModel}
            modelTitle={`执行模型：${props.displayModel}`}
            thinkingEffort={turnEffort}
            statusTagLabel={statusTagLabel}
            statusTagColor={statusTagColor}
            tools={item.pairedTools}
            compactTools
            markdownText={item.text}
            headActions={copyAssistantBtn}
            footerContent={toolsSummaryNode}
          />
        );
      })}

      {props.optimisticTurns.map((opt) => {
        const optClock = formatUtils.formatClockTime({ timestampMs: opt.timestamp });
        return (
          <chatTurnCards.UserTurnCard
            key={opt.id}
            markdownText={opt.text}
            clockStr={optClock}
            footerExtra={
              <>
                <span>·</span>
                <span>已送达会话</span>
              </>
            }
          />
        );
      })}

      {props.isRunning && (
        <chatTurnCards.RunningStatusTurnCard
          ariaLabel="当前会话运行中"
          model={props.displayModel}
          fallbackLabel={props.botDisplayName}
          modelTitle={`模型：${props.displayModel} · 已执行 ${String(props.node.steps)} 步`}
          thinkingEffort={props.displayThinkingEffort}
          actions={
            <>
              <antd.Tooltip title="查看实时执行轨迹">
                <button
                  type="button"
                  className="jb-running-turn__icon-btn"
                  aria-label="查看实时轨迹"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    props.onInspectLog({ sessionId: props.node.id, viewMode: 'timeline' });
                  }}
                >
                  <antdIcons.ProfileOutlined />
                </button>
              </antd.Tooltip>
              <antd.Tooltip title="停止生成">
                <button
                  type="button"
                  className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
                  aria-label="停止生成"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    props.onStopSession({ sessionId: props.node.id });
                  }}
                >
                  <span className="jb-running-turn__stop-sq" aria-hidden="true" />
                </button>
              </antd.Tooltip>
            </>
          }
        />
      )}
    </div>
  );
}
