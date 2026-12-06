/**
 * 积木 AI 独立手机端机器人模式纯净对话气泡与运行胶囊渲染组件：
 * 1. 极致纯净展示：仅渲染用户气泡、AI 最终输出助手正文（+ 模型徽章 + 内嵌交互画布）与 32px 运行胶囊；
 * 2. 不渲染任何工具调用卡片与工具返回回执气泡（查看执行过程直接点「轨迹」直达工作区查看）；
 * 3. 支持「| 回复：...」跳回原消息 与「↳ 跳到回复 / ↳ N 条回复」双向滚跳并高亮闪烁；
 * 4. 长按气泡或点击右上角/底栏 ⋯ 按钮弹出底部快捷菜单（引用回复 / 复制全文 / 查看轨迹与会话）；
 * 5. 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import * as chatTurnCards from '../../shared/ChatTurnCards.tsx';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as quoteHelper from './ReplyQuoteHelper.tsx';

/** 消息快捷操作目标载荷（用于弹出底部操作表）。 */
export interface MobileMessageActionTarget {
  /** 消息条目主键。 */
  readonly entryId: string;
  /** 发送者显示标签（我 / 机器人名）。 */
  readonly senderLabel: string;
  /** 可用于引用回复的正文。 */
  readonly quoteBody: string;
  /** 可复制全文正文。 */
  readonly copyText: string;
  /** 可选关联 20 位并发会话编号。 */
  readonly sessionId: string;
  /** 可选模型标识。 */
  readonly model: string;
  /** 关联会话是否仍在运行。 */
  readonly isRunning: boolean;
}

/** 手机端单条消息气泡组件属性契约。 */
export interface MobileMessageBubbleProps {
  /** 规范化聊天流条目。 */
  readonly entry: types.ChatStreamEntry;
  /** 当前机器人展示名。 */
  readonly botName: string;
  /** 是否处于双向跳转短暂高亮闪烁态。 */
  readonly isJumpHighlighted?: boolean;
  /** 顶部引用条是否存在可跳转回的原消息目标。 */
  readonly hasOriginTarget?: boolean;
  /** 对应的下游回复或引用回复数量。 */
  readonly replyCount?: number;
  /** 点击顶部引用条跳回原消息回调。 */
  readonly onJumpToOrigin?: () => void;
  /** 点击底栏 `↳ 跳到回复` 跳转到对应回复回调。 */
  readonly onJumpToReply?: () => void;
  /** 长按或点击 ⋯ 弹出快捷菜单回调。 */
  readonly onOpenActions: (target: MobileMessageActionTarget) => void;
  /** 直接点击查看执行轨迹回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 可选会话模型标识。 */
    readonly model?: string;
    /** 是否仍在运行中。 */
    readonly isRunning?: boolean;
  }) => void;
  /** 点击独立终止会话回调。 */
  readonly onStopSession: (input: {
    /** 待终止的 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}

/**
 * 渲染手机端单条虚拟流消息（用户气泡 / 32px 迷你运行胶囊 / 助手回复 / 工具回执）。
 * 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param props 消息条目与交互回调属性。
 * @returns 单行对话消息 JSX 元素。
 */
export function MobileMessageBubble(props: MobileMessageBubbleProps): react.JSX.Element {
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  const clockStr = formatUtils.formatClockTime({ timestampMs: entry.timestamp });

  let replyTotal = 0;
  if (props.replyCount !== undefined && props.replyCount > 0) {
    replyTotal = props.replyCount;
  }
  let jumpReplyBtn: react.ReactNode;
  if (replyTotal > 0 && props.onJumpToReply !== undefined) {
    let jumpLabel = '↳ 跳到回复';
    if (replyTotal > 1) {
      jumpLabel = `↳ ${String(replyTotal)} 条回复`;
    }
    const jumpReplyFn = props.onJumpToReply;
    jumpReplyBtn = (
      <button
        type="button"
        className="jb-turn__foot-btn jb-turn__foot-btn--jump"
        onClick={(ev) => {
          ev.stopPropagation();
          jumpReplyFn();
        }}
      >
        <span>{jumpLabel}</span>
      </button>
    );
  }

  let traceBtn: react.ReactNode;
  if (hasSid) {
    traceBtn = (
      <button
        type="button"
        className="jb-turn__foot-btn jb-turn__foot-btn--trace"
        onClick={(ev) => {
          ev.stopPropagation();
          props.onInspectLog({
            sessionId: entry.sessionId,
            model: entry.sessionModel,
            isRunning: entry.turnState === 'running',
          });
        }}
      >
        <antdIcons.ProfileOutlined />
        <span>查看轨迹</span>
      </button>
    );
  }

  //==========================================================
  //  1. 32px 运行中迷你转圈胶囊（[Spin] [模型名] + 停止 ■ / 轨迹）
  //==========================================================
  if (entry.role === 'running-turn') {
    let runModel = '';
    if (entry.sessionModel !== undefined && entry.sessionModel.trim().length > 0) {
      runModel = formatUtils.formatCompactModelName({ model: entry.sessionModel });
    }
    let stepNum = 0;
    if (entry.steps !== undefined) {
      stepNum = entry.steps;
    }
    let tooltipParts = `${props.botName} 正在思考`;
    if (runModel.length > 0) {
      tooltipParts = runModel;
    }
    if (stepNum > 0) {
      tooltipParts = `${tooltipParts} · 第 ${String(stepNum)} 步`;
    }

    const actions = (
      <>
        {hasSid && (
          <button
            type="button"
            className="jb-running-turn__icon-btn"
            aria-label="查看实时轨迹"
            onClick={(ev) => {
              ev.stopPropagation();
              props.onInspectLog({
                sessionId: entry.sessionId,
                model: entry.sessionModel,
                isRunning: true,
              });
            }}
          >
            <antdIcons.ProfileOutlined />
          </button>
        )}
        {hasSid && (
          <button
            type="button"
            className="jb-running-turn__icon-btn jb-running-turn__icon-btn--stop"
            aria-label="停止生成"
            onClick={(ev) => {
              ev.stopPropagation();
              props.onStopSession({ sessionId: entry.sessionId });
            }}
          >
            <span className="jb-running-turn__stop-sq" aria-hidden="true" />
          </button>
        )}
      </>
    );

    return (
      <chatTurnCards.RunningStatusTurnCard
        ariaLabel="并发运行中回合"
        quoteLine={
          <quoteHelper.ReplyOriginQuoteLine
            text={entry.replyToText}
            jumpable={props.hasOriginTarget === true}
            onJumpOrigin={props.onJumpToOrigin}
          />
        }
        model={runModel}
        fallbackLabel={props.botName}
        modelTitle={tooltipParts}
        actions={actions}
      />
    );
  }

  //==========================================================
  //  2. 工具输出回执在机器人模式隐藏（请通过工作区轨迹查看）
  //==========================================================
  if (entry.role === 'toolResult') return <></>;

  //==========================================================
  //  3. 用户提问气泡（支持长按与 ⋯ 菜单、双向跳回与引用展示）
  //==========================================================
  if (entry.role === 'user') {
    const parsedUser = quoteHelper.splitUserQuoteHeader({ text: entry.text });
    const openUserActions = (): void => {
      props.onOpenActions({
        entryId: entry.id,
        senderLabel: '我',
        quoteBody: parsedUser.bodyText,
        copyText: entry.text,
        sessionId: entry.sessionId,
        model: entry.sessionModel || '',
        isRunning: entry.turnState === 'running',
      });
    };

    return (
      <chatTurnCards.UserTurnCard
        jumpHighlighted={props.isJumpHighlighted === true}
        quoteLine={
          <quoteHelper.ReplyOriginQuoteLine
            text={parsedUser.quoteText}
            jumpable={props.hasOriginTarget === true}
            onJumpOrigin={props.onJumpToOrigin}
          />
        }
        markdownText={parsedUser.bodyText}
        clockStr={clockStr}
        onLongPress={openUserActions}
        footerExtra={
          <>
            {jumpReplyBtn}
            {traceBtn}
            <button
              type="button"
              className="jb-turn__foot-btn jb-turn__foot-btn--icon"
              aria-label="消息操作菜单"
              onClick={(ev) => {
                ev.stopPropagation();
                openUserActions();
              }}
            >
              <antdIcons.MoreOutlined />
            </button>
          </>
        }
      />
    );
  }

  //==========================================================
  //  4. 纯净助手最终回复卡片（模型徽章、正文中嵌交互画布、双向跳回与快捷菜单）
  //==========================================================
  if (entry.text.trim().length === 0) return <></>;

  let sessionModelFull = '';
  let sessionModelShort = '';
  if (entry.sessionModel !== undefined && entry.sessionModel.trim().length > 0) {
    sessionModelFull = entry.sessionModel.trim();
    sessionModelShort = formatUtils.formatCompactModelName({ model: sessionModelFull });
  }

  let statusTagLabel: string | undefined;
  let statusTagColor: string | undefined;
  if (entry.turnState === 'stopped') {
    statusTagLabel = '已终止';
    statusTagColor = 'warning';
  }
  if (entry.turnState === 'failed') {
    statusTagLabel = '失败';
    statusTagColor = 'error';
  }

  const openAssistantActions = (): void => {
    props.onOpenActions({
      entryId: entry.id,
      senderLabel: props.botName,
      quoteBody: entry.text,
      copyText: entry.text,
      sessionId: entry.sessionId,
      model: sessionModelFull,
      isRunning: entry.turnState === 'running',
    });
  };

  return (
    <chatTurnCards.AssistantTurnCard
      jumpHighlighted={props.isJumpHighlighted === true}
      botName={props.botName}
      model={sessionModelShort}
      modelTitle={sessionModelFull}
      statusTagLabel={statusTagLabel}
      statusTagColor={statusTagColor}
      onLongPress={openAssistantActions}
      headActions={
        <button
          type="button"
          className="jb-turn__foot-btn jb-turn__foot-btn--icon"
          aria-label="消息操作菜单"
          onClick={(ev) => {
            ev.stopPropagation();
            openAssistantActions();
          }}
        >
          <antdIcons.MoreOutlined />
        </button>
      }
      quoteLine={
        <quoteHelper.ReplyOriginQuoteLine
          text={entry.replyToText}
          jumpable={props.hasOriginTarget === true}
          onJumpOrigin={props.onJumpToOrigin}
        />
      }
      markdownText={entry.text}
      footerContent={
        <>
          {jumpReplyBtn}
          {traceBtn}
          {clockStr.length > 0 && <span>{clockStr}</span>}
          {entry.steps !== undefined && entry.steps > 0 && <span>{String(entry.steps)} 步</span>}
        </>
      }
    />
  );
}
