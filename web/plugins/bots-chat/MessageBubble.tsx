/**
 * 积木 AI 单条对话消息气泡与无多余框线通透流渲染组件：
 * 1. 右键收口「引用回复」与「复制全文」菜单，去除卡片右上角与气泡底栏冗余引用按钮（仅保留简洁复制图标）；
 * 2. 支持「原消息 ↔ 对应回复」双向一键滚跳定位（点击顶部引用条回原消息，点击底栏 `↳ 跳到回复` 跳至对应回复）；
 * 3. 全面复用 web/shared/ChatTurnCards 与 web/utils/ClipboardUtils、FormatUtils；
 * 4. 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as chatTurnCards from '../../shared/ChatTurnCards.tsx';
import type * as types from '../../types/Types.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as quoteHelper from './ReplyQuoteHelper.tsx';
import * as turnSubCards from './TurnSubCards.tsx';

/** 单条消息组件属性。 */
export interface MessageBubbleProps {
  /** 规范化聊天流条目。 */
  readonly entry: types.ChatStreamEntry;
  /** 当前机器人展示名。 */
  readonly botName: string;
  /** 当前条目是否正打开轨迹日志。 */
  readonly isLogSelected: boolean;
  /** 是否被会话地图定位高亮。 */
  readonly isLocated?: boolean;
  /** 是否处于原消息/回复双向跳转短暂高亮闪烁态。 */
  readonly isJumpHighlighted?: boolean;
  /** 该条目顶部引用条是否存在可跳转回的原消息目标。 */
  readonly hasOriginTarget?: boolean;
  /** 该条目对应的下游回复或引用回复数量（大于 0 时底栏显示跳转回复标签）。 */
  readonly replyCount?: number;
  /** 右键引用消息回调。 */
  readonly onQuote: (quote: types.QuotedMessageRef) => void;
  /** 点击顶部引用条跳回原消息回调。 */
  readonly onJumpToOrigin?: () => void;
  /** 点击底栏 `↳ 跳到回复` 跳转到对应回复回调。 */
  readonly onJumpToReply?: () => void;
  /** 点击打开右侧轨迹日志回调。 */
  readonly onInspectLog: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 点击独立终止会话回调。 */
  readonly onStopSession: (input: {
    /** 待终止的 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}

/**
 * 渲染单条虚拟流消息（用户气泡 / 迷你运行胶囊 / 透明助手回复 / 工具回执）。
 * 点普通气泡不再弹出执行轨迹；仅点击「会话 #xxxx · 轨迹」直跳对应工作区具体会话并展开轨迹。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 * @param props 消息条目与交互回调属性。
 * @returns 单行对话消息 JSX 元素。
 */
export function MessageBubble(props: MessageBubbleProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 准备会话轨迹直跳按钮、跳回回复标签与时钟格式化
  //==========================================================
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  const clockStr = formatUtils.formatClockTime({ timestampMs: entry.timestamp });

  /** 渲染关联 20 位并发会话的轨迹直跳按钮。 */
  let traceFootBtn: react.ReactNode;
  if (hasSid) {
    traceFootBtn = (
      <antd.Tooltip title={`直跳工作区查看会话 ${entry.sessionId} 完整执行轨迹`}>
        <button
          type="button"
          className="jb-turn__foot-btn jb-turn__foot-btn--trace"
          data-active={props.isLogSelected}
          onClick={(ev) => {
            ev.stopPropagation();
            props.onInspectLog({ sessionId: entry.sessionId });
          }}
        >
          <antdIcons.ProfileOutlined />
          <span>会话 #{entry.sessionId.slice(-8)} · 轨迹</span>
        </button>
      </antd.Tooltip>
    );
  }

  /** 渲染底栏「↳ 跳到回复 / ↳ N 条回复」极简直跳按钮。 */
  let replyTotal = 0;
  if (props.replyCount !== undefined && props.replyCount > 0) {
    replyTotal = props.replyCount;
  }
  let jumpReplyBtn: react.ReactNode;
  if (replyTotal > 0 && props.onJumpToReply !== undefined) {
    let jumpLabel = '↳ 跳到回复';
    let jumpTip = '点击滚跳定位到对应回复';
    if (replyTotal > 1) {
      jumpLabel = `↳ ${String(replyTotal)} 条回复`;
      jumpTip = `存在 ${String(replyTotal)} 条对应回复，连续点击可循环跳转`;
    }
    const jumpReplyFn = props.onJumpToReply;
    jumpReplyBtn = (
      <antd.Tooltip title={jumpTip}>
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
      </antd.Tooltip>
    );
  }

  //==========================================================
  //  2. 分派并发运行态迷你胶囊、工具回执卡与用户提问气泡
  //==========================================================
  if (entry.role === 'running-turn') {
    return (
      <turnSubCards.RunningTurnCard
        entry={entry}
        botName={props.botName}
        isLogSelected={props.isLogSelected}
        isLocated={props.isLocated}
        isJumpHighlighted={props.isJumpHighlighted}
        hasOriginTarget={props.hasOriginTarget}
        onJumpToOrigin={props.onJumpToOrigin}
        onInspectLog={props.onInspectLog}
        onStopSession={props.onStopSession}
      />
    );
  }

  if (entry.role === 'toolResult') {
    return (
      <turnSubCards.ToolResultCard
        entry={entry}
        clockStr={clockStr}
        isLogSelected={props.isLogSelected}
        isLocated={props.isLocated}
        isJumpHighlighted={props.isJumpHighlighted}
        onInspectLog={props.onInspectLog}
      />
    );
  }

  if (entry.role === 'user') {
    const parsedUser = quoteHelper.splitUserQuoteHeader({ text: entry.text });
    const copyFull = (): void => {
      void clipboardUtils.copyTextSafe({ text: entry.text }).then((ok) => {
        if (ok) {
          void antdMsg.success('已复制消息全文');
        }
      });
    };
    const quoteUser = (): void => {
      props.onQuote({ id: entry.id, senderLabel: '我', preview: parsedUser.bodyText });
    };

    return (
      <chatTurnCards.UserTurnCard
        className="jb-turn jb-turn--user"
        traceActive={props.isLogSelected}
        located={props.isLocated === true}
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
        wrapBubble={(bubbleEl) => (
          <quoteHelper.MessageContextMenuWrapper
            canQuote={parsedUser.bodyText.trim().length > 0}
            canCopy={entry.text.trim().length > 0}
            onQuote={quoteUser}
            onCopy={copyFull}
          >
            {bubbleEl}
          </quoteHelper.MessageContextMenuWrapper>
        )}
        footerExtra={
          <>
            {traceFootBtn}
            {jumpReplyBtn}
            <antd.Tooltip title="复制消息">
              <button
                type="button"
                className="jb-turn__foot-btn jb-turn__foot-btn--icon"
                aria-label="复制消息"
                onClick={(ev) => {
                  ev.stopPropagation();
                  copyFull();
                }}
              >
                <antdIcons.CopyOutlined />
              </button>
            </antd.Tooltip>
          </>
        }
      />
    );
  }

  //==========================================================
  //  3. 组装助手回复模型徽章与状态标签（机器人聊天模式仅展示 AI 正文输出，工具过程留工作区会话查看）
  //==========================================================
  let sessionModel = '';
  if (entry.sessionModel !== undefined && entry.sessionModel.trim().length > 0) {
    sessionModel = entry.sessionModel.trim();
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

  const hasAssistantBody = entry.text.trim().length > 0;
  const copyAssistant = (): void => {
    void clipboardUtils.copyTextSafe({ text: entry.text }).then((ok) => {
      if (ok) {
        void antdMsg.success('已复制助手回复');
      }
    });
  };
  const quoteAssistant = (): void => {
    props.onQuote({ id: entry.id, senderLabel: props.botName, preview: entry.text });
  };

  let copyAssistantBtn: react.ReactNode;
  if (hasAssistantBody) {
    copyAssistantBtn = (
      <antd.Tooltip title="复制完整回复">
        <button
          type="button"
          className="jb-turn__foot-btn jb-turn__foot-btn--icon"
          aria-label="复制助手回复"
          onClick={(ev) => {
            ev.stopPropagation();
            copyAssistant();
          }}
        >
          <antdIcons.CopyOutlined />
        </button>
      </antd.Tooltip>
    );
  }

  let assistantFooterExtra: react.ReactNode;
  if (traceFootBtn !== undefined || jumpReplyBtn !== undefined) {
    assistantFooterExtra = (
      <>
        {traceFootBtn}
        {jumpReplyBtn}
      </>
    );
  }

  return (
    <chatTurnCards.AssistantTurnCard
      className="jb-turn jb-turn--assistant"
      traceActive={props.isLogSelected}
      located={props.isLocated === true}
      jumpHighlighted={props.isJumpHighlighted === true}
      botName={props.botName}
      clockStr={clockStr}
      model={sessionModel}
      modelTitle={`本次回复使用模型：${sessionModel}`}
      thinkingEffort={entry.thinkingEffort}
      statusTagLabel={statusTagLabel}
      statusTagColor={statusTagColor}
      quoteLine={
        <quoteHelper.ReplyOriginQuoteLine
          text={entry.replyToText}
          jumpable={props.hasOriginTarget === true}
          onJumpOrigin={props.onJumpToOrigin}
        />
      }
      markdownText={entry.text}
      wrapCard={(cardEl) => (
        <quoteHelper.MessageContextMenuWrapper
          canQuote={hasAssistantBody}
          canCopy={hasAssistantBody}
          onQuote={quoteAssistant}
          onCopy={copyAssistant}
        >
          {cardEl}
        </quoteHelper.MessageContextMenuWrapper>
      )}
      headActions={copyAssistantBtn}
      footerContent={assistantFooterExtra}
    />
  );
}
