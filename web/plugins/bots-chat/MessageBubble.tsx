/**
 * 积木 AI 单条对话消息气泡与无多余框线通透流渲染组件：
 * 1. 助手回复沿用暗黑科技风通透流质感，展示 1 行 | 回复：<原提问>；
 * 2. 每条消息与回复底栏均清晰关联对应 20 位并发会话「会话 #后8位 · 轨迹」，一键展开右侧执行堆栈；
 * 3. 支持右键「引用回复 / 复制全文」及地图跳转高亮标记。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import * as markdownBody from './MarkdownBody.tsx';
import * as quoteHelper from './ReplyQuoteHelper.tsx';
import * as turnSubCards from './TurnSubCards.tsx';

/** 提取用户消息中前置 `【回复的消息：...】\n` 引用头正则。 */
const USER_LEADING_QUOTE_RE = /^【回复的消息：([^\n】]*)】\s*\n?/u;

/** 单条消息组件属性。 */
export interface MessageBubbleProps {
  readonly entry: types.ChatStreamEntry;                                    /** 规范化聊天流条目 */
  readonly botName: string;                                                 /** 当前机器人展示名 */
  readonly isLogSelected: boolean;                                          /** 当前条目是否正打开轨迹日志 */
  readonly isLocated?: boolean;                                             /** 是否被会话地图定位高亮 */
  readonly onQuote: (quote: types.QuotedMessageRef) => void;                /** 右键或点击引用消息回调 */
  readonly onInspectLog: (input: { readonly sessionId: string }) => void;   /** 点击打开右侧轨迹日志回调 */
  readonly onStopSession: (input: { readonly sessionId: string }) => void;  /** 点击独立终止会话回调 */
}

/**
 * 格式化消息本地时钟文本（HH:mm:ss）。
 * @param input 包含毫秒时间戳的包装对象。
 * @returns 时分秒字符串。
 */
function formatMsgClock(input: { readonly timestampMs: number }): string {
  const d = new Date(input.timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * 判断当前是否正在选中文字（避免拖拽划词复制时误触发日志抽屉打开）。
 * @returns 存在非空文本选区返回 true。
 */
function hasActiveTextSelection(): boolean {
  const selection = window.getSelection();
  if (selection === null) return false;

  return selection.toString().trim().length > 0;
}

/**
 * 拆分用户消息可选前导引用头与提问正文。
 * @param input 包含原始用户文本的对象。
 * @returns 分离后的引用预览与正文。
 */
function splitUserQuoteHeader(input: { readonly text: string }): {
  readonly quoteText: string | undefined;
  readonly bodyText: string;
} {
  const matched = USER_LEADING_QUOTE_RE.exec(input.text);
  if (matched === null) return { quoteText: undefined, bodyText: input.text };

  const rest = input.text.slice(matched[0].length).trim();
  const captured = matched[1];
  if (captured !== undefined && captured.trim().length > 0 && rest.length > 0) {
    return { quoteText: captured.trim(), bodyText: rest };
  }
  return { quoteText: undefined, bodyText: input.text };
}

/**
 * 渲染单条虚拟流消息（用户气泡 / 并发运行态 / 透明助手回复 / 工具回执）。
 * @param props 消息条目与交互回调属性。
 * @returns 单行对话消息 JSX 元素。
 */
export function MessageBubble(props: MessageBubbleProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const entry = props.entry;
  const hasSid = entry.sessionId.length > 0;
  const clockStr = formatMsgClock({ timestampMs: entry.timestamp });

  const handleInspect = (): void => {
    if (!hasSid || hasActiveTextSelection()) return;

    props.onInspectLog({ sessionId: entry.sessionId });
  };

  if (entry.role === 'running-turn') {
    return (
      <turnSubCards.RunningTurnCard
        entry={entry}
        botName={props.botName}
        isLogSelected={props.isLogSelected}
        isLocated={props.isLocated}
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
        onInspect={handleInspect}
      />
    );
  }

  if (entry.role === 'user') {
    const parsedUser = splitUserQuoteHeader({ text: entry.text });
    const copyFull = (): void => {
      void markdownBody.copyTextSafe({ text: entry.text }).then((ok) => {
        if (ok) {
          void antdMsg.success('已复制消息全文');
        }
      });
    };
    const quoteUser = (): void => {
      props.onQuote({ id: entry.id, senderLabel: '我', preview: parsedUser.bodyText });
    };

    return (
      <div
        className="jb-turn jb-turn--user jb-turn--inspectable"
        data-log-selected={props.isLogSelected}
        data-trace-active={props.isLogSelected}
        data-located={props.isLocated === true}
        onClick={handleInspect}
      >
        <quoteHelper.MessageContextMenuWrapper
          canQuote={parsedUser.bodyText.trim().length > 0}
          canCopy={entry.text.trim().length > 0}
          onQuote={quoteUser}
          onCopy={copyFull}
        >
          <div className="jb-user-bubble">
            <quoteHelper.ReplyOriginQuoteLine text={parsedUser.quoteText} />
            <markdownBody.MarkdownBody markdownText={parsedUser.bodyText} />
          </div>
        </quoteHelper.MessageContextMenuWrapper>
        <div className="jb-turn__foot">
          <span>我</span>
          <span>·</span>
          <span>{clockStr}</span>
          {hasSid && (
            <antd.Tooltip title={`点击查看关联会话 ${entry.sessionId} 完整执行轨迹`}>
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
          )}
          <button
            type="button"
            className="jb-turn__foot-btn"
            onClick={(ev) => {
              ev.stopPropagation();
              quoteUser();
            }}
          >
            <antdIcons.RollbackOutlined />
            <span>引用</span>
          </button>
        </div>
      </div>
    );
  }

  const hasToolCalls = entry.toolCalls !== undefined && entry.toolCalls.length > 0;
  const copyAssistant = (): void => {
    void markdownBody.copyTextSafe({ text: entry.text }).then((ok) => {
      if (ok) {
        void antdMsg.success('已复制助手回复');
      }
    });
  };
  const quoteAssistant = (): void => {
    props.onQuote({ id: entry.id, senderLabel: props.botName, preview: entry.text });
  };

  return (
    <div
      className="jb-turn jb-turn--assistant jb-turn--inspectable"
      data-log-selected={props.isLogSelected}
      data-trace-active={props.isLogSelected}
      data-located={props.isLocated === true}
      onClick={handleInspect}
    >
      <quoteHelper.MessageContextMenuWrapper
        canQuote={entry.text.trim().length > 0}
        canCopy={entry.text.trim().length > 0}
        onQuote={quoteAssistant}
        onCopy={copyAssistant}
      >
        <div className="jb-assistant-card">
          <div className="jb-assistant-card__head">
            <span className="jb-assistant-card__who">
              <antdIcons.RobotOutlined style={{ color: 'var(--jb-cyan)' }} />
              <span>{props.botName}</span>
              {entry.turnState === 'stopped' && <antd.Tag color="warning">已终止</antd.Tag>}
              {entry.turnState === 'failed' && <antd.Tag color="error">失败</antd.Tag>}
            </span>
            <span className="jb-assistant-card__meta">
              {entry.text.trim().length > 0 && (
                <antd.Tooltip title="引用回复">
                  <antd.Button
                    size="small"
                    type="text"
                    icon={<antdIcons.RollbackOutlined />}
                    aria-label="引用助手回复"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      quoteAssistant();
                    }}
                  />
                </antd.Tooltip>
              )}
              {entry.text.trim().length > 0 && (
                <antd.Tooltip title="复制完整回复">
                  <antd.Button
                    size="small"
                    type="text"
                    icon={<antdIcons.CopyOutlined />}
                    aria-label="复制助手回复"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      copyAssistant();
                    }}
                  />
                </antd.Tooltip>
              )}
            </span>
          </div>

          <quoteHelper.ReplyOriginQuoteLine text={entry.replyToText} />

          {hasToolCalls && entry.toolCalls !== undefined && (
            <div className="jb-traces-wrap">
              {entry.toolCalls.map((tool) => (
                <div key={tool.id} className="jb-tool-pill">
                  调用工具：{tool.name}({JSON.stringify(tool.arguments)})
                </div>
              ))}
            </div>
          )}

          {entry.text.trim().length > 0 && <markdownBody.MarkdownBody markdownText={entry.text} />}
        </div>
      </quoteHelper.MessageContextMenuWrapper>

      <div className="jb-turn__foot">
        <span>{props.botName}</span>
        <span>·</span>
        <span>{clockStr}</span>
        {hasSid && (
          <antd.Tooltip title={`点击查看关联会话 ${entry.sessionId} 完整执行轨迹`}>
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
        )}
      </div>
    </div>
  );
}
