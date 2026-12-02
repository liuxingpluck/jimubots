/**
 * 积木 AI 消息引用回复辅助与快捷组件模块：
 * 1. extractQuotePreview / buildQuotedMessagePrefix：规整单行截断预览与标准 `【回复的消息：...】\n` 发送前缀；
 * 2. ReplyQuoteBar：输入框上方可一键关闭的引用提示横幅；
 * 3. MessageContextMenuWrapper：右键消息呼出「引用回复」与「复制全文」菜单；
 * 4. ReplyOriginQuoteLine：飞书风格 1 行原提问静默引用条（| 回复：<预览>）。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';

/** 单行引用预览默认最大字符上限。 */
export const DEFAULT_QUOTE_PREVIEW_MAX_CHARS = 160;

/** 匹配已有前导 `【回复的消息：...】` 引用头（防止多层叠加套娃）。 */
const LEADING_QUOTE_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;

/** 输入框上方引用提示横幅属性。 */
export interface ReplyQuoteBarProps {
  readonly quote: types.QuotedMessageRef | null;    /** 当前待引用消息摘要 */
  readonly onClear: () => void;                     /** 取消引用回调 */
}

/** 右键快捷菜单包装组件属性。 */
export interface MessageContextMenuWrapperProps {
  readonly canQuote: boolean;               /** 是否显示引用回复项 */
  readonly canCopy: boolean;                /** 是否显示复制全文项 */
  readonly onQuote: () => void;             /** 点击引用回复回调 */
  readonly onCopy: () => void;              /** 点击复制全文回调 */
  readonly children: react.ReactElement;    /** 被包裹的消息节点 */
}

/** 单行原提问引用条属性。 */
export interface ReplyOriginQuoteLineProps {
  readonly text: string | undefined;    /** 对应的用户原提问文本 */
}

/**
 * 将多行文本清洗并截断为单行紧凑引用预览（去除已有引用前缀并折叠空白）。
 * @param input 原始文本与可选字符数上限对象。
 * @returns 单行截断后的引用预览。
 */
export function extractQuotePreview(input: {
  readonly rawText: string;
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
 * 构造发送给后端的引用回复标准前缀：`【回复的消息：<单行预览>】\n`。
 * @param input 包含待引用消息引用的对象。
 * @returns 规范化前缀字符串（预览为空时返回空串）。
 */
export function buildQuotedMessagePrefix(input: { readonly quote: types.QuotedMessageRef }): string {
  const preview = extractQuotePreview({ rawText: input.quote.preview });
  if (preview.length === 0) return '';

  return `【回复的消息：${preview}】\n`;
}

/**
 * 输入框上方紧凑可关闭的「引用回复」提示横幅。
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
 * 为消息气泡或回复区块包裹右键菜单（支持「引用回复」与「复制全文」）。
 * @param props 菜单项开关、动作回调与子元素。
 * @returns 包裹 Ant Design 右键下拉菜单的元素。
 */
export function MessageContextMenuWrapper(props: MessageContextMenuWrapperProps): react.JSX.Element {
  const menuItems: NonNullable<antd.MenuProps['items']> = [];
  if (props.canQuote) {
    menuItems.push({
      key: 'quote',
      label: '引用回复',
      icon: <antdIcons.RollbackOutlined />,
    });
  }
  if (props.canCopy) {
    menuItems.push({
      key: 'copy',
      label: '复制全文',
      icon: <antdIcons.CopyOutlined />,
    });
  }
  if (menuItems.length === 0) return props.children;

  const handleMenuClick: antd.MenuProps['onClick'] = (info) => {
    if (info.key === 'quote') {
      props.onQuote();
      return;
    }
    if (info.key === 'copy') {
      props.onCopy();
    }
  };

  return (
    <antd.Dropdown trigger={['contextMenu']} menu={{ items: menuItems, onClick: handleMenuClick }}>
      {props.children}
    </antd.Dropdown>
  );
}

/**
 * 飞书风格单行原问题引用条（展示 `| 回复：<原提问摘要>`）。
 * @param props 原提问文本属性。
 * @returns 单行引用条 JSX 元素或 null。
 */
export function ReplyOriginQuoteLine(props: ReplyOriginQuoteLineProps): react.JSX.Element | null {
  if (props.text === undefined) return null;

  const preview = extractQuotePreview({ rawText: props.text });
  if (preview.length === 0) return null;

  return (
    <div className="jb-reply-origin-quote" title={`回复：${preview}`}>
      <span className="jb-reply-origin-quote__bar" aria-hidden="true" />
      <span className="jb-reply-origin-quote__text">回复：{preview}</span>
    </div>
  );
}
