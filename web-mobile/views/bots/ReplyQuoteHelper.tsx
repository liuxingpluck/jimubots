/**
 * 积木 AI 独立手机端消息引用回复辅助与双向跳转索引模块：
 * 1. extractQuotePreview / buildQuotedMessagePrefix / splitUserQuoteHeader：规整引用预览、前缀拼装与拆解；
 * 2. buildReplyJumpMaps：预先建立「回复/引用 -> 原消息」与「原消息 -> 回复列表」双向跳转索引；
 * 3. ReplyQuoteBar / ReplyOriginQuoteLine：输入区上方可关闭引用条与气泡内可点击跳回原消息引用线；
 * 4. 调用/挂载方：web-mobile/views/bots/MobileBotsView.tsx、MobileMessageBubble.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import type * as types from '../../types/Types.ts';

/** 单行引用预览默认最大字符上限。 */
const DEFAULT_QUOTE_PREVIEW_MAX_CHARS = 120;

/** 匹配已有前导 `【回复的消息：...】` 引用头（防止嵌套套娃）。 */
const LEADING_QUOTE_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;

/** 拆解用户消息前导 `【回复的消息：...】\n` 引用头与正文正则。 */
const USER_LEADING_QUOTE_RE = /^【回复的消息：([^\n】]*)】\s*\n?/u;

/** 前缀模糊匹配兜底的最少字符核心长度。 */
const MIN_PREFIX_MATCH_CHARS = 6;

/** 原消息与回复条目双向跳转索引集合。 */
export interface ReplyJumpMaps {
  /** 按流条目主键索引的 Virtuoso 列表下标映射。 */
  readonly indexByEntryId: ReadonlyMap<string, number>;
  /** 回复或引用消息条目 ID -> 对应原消息条目 ID 映射。 */
  readonly originIdByReplyId: ReadonlyMap<string, string>;
  /** 原消息条目 ID -> 全部对应回复/引用条目 ID 有序列表映射。 */
  readonly replyIdsByTargetId: ReadonlyMap<string, readonly string[]>;
}

/** 输入框上方引用提示横幅属性。 */
export interface ReplyQuoteBarProps {
  /** 当前待引用消息摘要（为空时不渲染横幅）。 */
  readonly quote: types.QuotedMessageRef | null;
  /** 取消引用回调。 */
  readonly onClear: () => void;
}

/** 单行原提问引用条属性。 */
export interface ReplyOriginQuoteLineProps {
  /** 对应的原消息或提问摘要文本。 */
  readonly text: string | undefined;
  /** 是否支持点击直接跳回并高亮原消息。 */
  readonly jumpable?: boolean;
  /** 点击定位跳转原消息回调。 */
  readonly onJumpOrigin?: () => void;
}

/**
 * 将多行文本清洗并截断为单行紧凑引用预览。
 * 调用方：MobileBotsView.tsx、MobileMessageBubble.tsx。
 * @param input 原始文本与可选字符数上限对象。
 * @returns 单行截断后的引用预览。
 */
export function extractQuotePreview(input: {
  /** 待清洗截断的原始文本。 */
  readonly rawText: string;
  /** 可选最大允许字符数（默认 120）。 */
  readonly maxChars?: number;
}): string {
  const withoutNested = input.rawText.trim().replace(LEADING_QUOTE_PREFIX_RE, '');
  const singleLine = withoutNested.replace(/\s+/gu, ' ').trim();
  if (singleLine.length === 0) return '';

  let maxLimit = DEFAULT_QUOTE_PREVIEW_MAX_CHARS;
  if (input.maxChars !== undefined) {
    maxLimit = input.maxChars;
  }
  const safeLimit = Math.max(8, Math.floor(maxLimit));
  const codePoints = Array.from(singleLine);
  if (codePoints.length <= safeLimit) return singleLine;

  return `${codePoints.slice(0, safeLimit).join('')}…`;
}

/**
 * 拆分用户消息可选前导引用头与提问正文。
 * 调用方：MobileMessageBubble.tsx、本模块 buildReplyJumpMaps。
 * @param input 包含原始用户文本的对象。
 * @returns 分离后的引用预览与正文。
 */
export function splitUserQuoteHeader(input: {
  /** 原始用户消息文本。 */
  readonly text: string;
}): {
  /** 提取到的前置引用预览文本。 */
  readonly quoteText: string | undefined;
  /** 剥离引用头后的提问正文。 */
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
 * 构造发送给后端的引用回复标准前缀：`【回复的消息：<单行预览>】\n`。
 * 调用方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param input 包含待引用消息引用的对象。
 * @returns 规范化前缀字符串（预览为空时返回空串）。
 */
export function buildQuotedMessagePrefix(input: {
  /** 待引用发送的消息摘要对象。 */
  readonly quote: types.QuotedMessageRef;
}): string {
  const preview = extractQuotePreview({ rawText: input.quote.preview });
  if (preview.length === 0) return '';

  return `【回复的消息：${preview}】\n`;
}

/**
 * 从历史流中反向匹配指定会话下最近一条用户提问作为助手回复的原消息（内部辅助）。
 * @param input 流条目数组、当前回复下标、归属会话 ID 与可选原提问文本。
 * @returns 匹配到的原用户消息主键，未找到返回空串。
 */
function findSessionUserOriginId(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly beforeIdx: number;
  readonly sessionId: string;
  readonly replyToText: string | undefined;
}): string {
  let rawReply = '';
  if (input.replyToText !== undefined) {
    rawReply = input.replyToText;
  }
  const cleanReply = extractQuotePreview({ rawText: rawReply });
  for (let j = input.beforeIdx - 1; j >= 0; j -= 1) {
    const cand = input.entries[j];
    if (cand === undefined || cand.role !== 'user') {
      continue;
    }
    if (input.sessionId.length > 0 && cand.sessionId === input.sessionId) return cand.id;

    if (input.sessionId.length === 0 && cleanReply.length > 0) {
      const candPreview = extractQuotePreview({ rawText: cand.text });
      if (candPreview === cleanReply) return cand.id;
    }
  }
  return '';
}

/**
 * 从历史流中反向匹配用户主动引用的原消息（内部辅助）。
 * @param input 流条目数组、当前引用消息下标与引用预览文本。
 * @returns 匹配到的原消息主键，未找到返回空串。
 */
function findQuotedMessageOriginId(input: {
  readonly entries: readonly types.ChatStreamEntry[];
  readonly beforeIdx: number;
  readonly quoteText: string;
}): string {
  const cleanQuote = extractQuotePreview({ rawText: input.quoteText });
  if (cleanQuote.length === 0) return '';

  for (let j = input.beforeIdx - 1; j >= 0; j -= 1) {
    const cand = input.entries[j];
    if (cand === undefined || cand.role === 'running-turn' || cand.role === 'toolResult') {
      continue;
    }
    const candPreview = extractQuotePreview({ rawText: cand.text });
    if (candPreview === cleanQuote) return cand.id;
  }

  const quoteCore = cleanQuote.replace(/…$/u, '');
  if (quoteCore.length < MIN_PREFIX_MATCH_CHARS) return '';

  for (let j = input.beforeIdx - 1; j >= 0; j -= 1) {
    const cand = input.entries[j];
    if (cand === undefined || cand.role === 'running-turn' || cand.role === 'toolResult') {
      continue;
    }
    const candCore = extractQuotePreview({ rawText: cand.text }).replace(/…$/u, '');
    if (candCore.length > 0 && (candCore.startsWith(quoteCore) || quoteCore.startsWith(candCore))) {
      return cand.id;
    }
  }
  return '';
}

/**
 * 预先扫描虚拟流建立「原消息 ↔ 对应回复/引用」双向跳转映射表。
 * 调用方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param input 流条目数组与可选本地引用目标提示映射。
 * @returns 双向索引映射集合。
 */
export function buildReplyJumpMaps(input: {
  /** 当前 Virtuoso 渲染流条目数组。 */
  readonly entries: readonly types.ChatStreamEntry[];
  /** 可选本地单页期间记忆的「引用摘要 -> 被引用条目 ID」精确提示表。 */
  readonly quoteOriginHintByPreview?: ReadonlyMap<string, string>;
}): ReplyJumpMaps {
  const indexByEntryId = new Map<string, number>();
  for (let i = 0; i < input.entries.length; i += 1) {
    const item = input.entries[i];
    if (item !== undefined) {
      indexByEntryId.set(item.id, i);
    }
  }

  const originIdByReplyId = new Map<string, string>();
  const replyIdsByTargetId = new Map<string, string[]>();

  const registerLink = (originId: string, replyId: string): void => {
    if (originId.length === 0 || originId === replyId) return;

    originIdByReplyId.set(replyId, originId);
    let list = replyIdsByTargetId.get(originId);
    if (list === undefined) {
      list = [];
      replyIdsByTargetId.set(originId, list);
    }
    list.push(replyId);
  };

  for (let i = 0; i < input.entries.length; i += 1) {
    const entry = input.entries[i];
    if (entry === undefined) {
      continue;
    }
    if (entry.role === 'user') {
      const parsed = splitUserQuoteHeader({ text: entry.text });
      if (parsed.quoteText === undefined || parsed.quoteText.length === 0) {
        continue;
      }
      const cleanPreview = extractQuotePreview({ rawText: parsed.quoteText });
      let hintedId = '';
      if (input.quoteOriginHintByPreview !== undefined) {
        const candidateHint = input.quoteOriginHintByPreview.get(cleanPreview);
        if (candidateHint !== undefined) {
          const hintIdx = indexByEntryId.get(candidateHint);
          if (hintIdx !== undefined && hintIdx < i) {
            hintedId = candidateHint;
          }
        }
      }
      if (hintedId.length > 0) {
        registerLink(hintedId, entry.id);
        continue;
      }
      const matchedId = findQuotedMessageOriginId({
        entries: input.entries,
        beforeIdx: i,
        quoteText: parsed.quoteText,
      });
      registerLink(matchedId, entry.id);
      continue;
    }

    if (entry.role === 'assistant' || entry.role === 'running-turn') {
      const matchedOrigin = findSessionUserOriginId({
        entries: input.entries,
        beforeIdx: i,
        sessionId: entry.sessionId,
        replyToText: entry.replyToText,
      });
      registerLink(matchedOrigin, entry.id);
    }
  }

  return { indexByEntryId, originIdByReplyId, replyIdsByTargetId };
}

/**
 * 输入框上方紧凑可关闭的「引用回复」提示横幅。
 * 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param props 引用数据与关闭回调。
 * @returns 引用横幅 JSX 元素或 null。
 */
export function ReplyQuoteBar(props: ReplyQuoteBarProps): react.JSX.Element | null {
  if (props.quote === null) return null;

  let sender = props.quote.senderLabel.trim();
  if (sender.length === 0) {
    sender = '消息';
  }
  let preview = extractQuotePreview({ rawText: props.quote.preview });
  if (preview.length === 0) {
    preview = '(空消息)';
  }

  return (
    <div className="jb-reply-quote-bar" role="status" aria-label={`正在引用 ${sender} 的消息`}>
      <span className="jb-reply-quote-bar__accent" aria-hidden="true" />
      <span className="jb-reply-quote-bar__text" title={`回复 ${sender}：${preview}`}>
        <strong>回复 {sender}：</strong>
        <span>{preview}</span>
      </span>
      <button
        type="button"
        className="jb-reply-quote-bar__close"
        aria-label="取消引用回复"
        onClick={props.onClear}
      >
        <antdIcons.CloseOutlined />
      </button>
    </div>
  );
}

/**
 * 单行原消息引用条（展示 `| 回复：<原消息摘要>`，存在对应原消息时支持点击滚跳定位）。
 * 挂载方：web-mobile/views/bots/MobileMessageBubble.tsx。
 * @param props 原消息摘要、可跳转标记与跳转回调属性。
 * @returns 单行引用条或交互按钮 JSX 元素，或 null。
 */
export function ReplyOriginQuoteLine(props: ReplyOriginQuoteLineProps): react.JSX.Element | null {
  if (props.text === undefined) return null;

  const preview = extractQuotePreview({ rawText: props.text });
  if (preview.length === 0) return null;

  if (props.jumpable === true && props.onJumpOrigin !== undefined) {
    const jumpFn = props.onJumpOrigin;
    return (
      <button
        type="button"
        className="jb-reply-origin-quote jb-reply-origin-quote--btn"
        title={`点击定位原消息：${preview}`}
        onClick={(ev) => {
          ev.stopPropagation();
          jumpFn();
        }}
      >
        <span className="jb-reply-origin-quote__bar" aria-hidden="true" />
        <span className="jb-reply-origin-quote__text">回复：{preview}</span>
      </button>
    );
  }

  return (
    <div className="jb-reply-origin-quote" title={`回复：${preview}`}>
      <span className="jb-reply-origin-quote__bar" aria-hidden="true" />
      <span className="jb-reply-origin-quote__text">回复：{preview}</span>
    </div>
  );
}
