/**
 * Web/桌面消息引用回复组件与辅助模块（`#414` + `#421`）：
 * 1. `extractQuotePreview` / `buildQuotedMessagePrefix`：按飞书同款格式 `【回复的消息：...】\n` 归一化单行截断引用前缀；
 * 2. `ReplyQuoteBar`：输入框上方可一键取消的紧凑引用提示横幅（`回复 <senderLabel>：<preview>  [×]`）；
 * 3. `MessageContextMenuWrapper`：支持右键点击任意用户/助手气泡呼出「引用回复」与「复制全文」菜单；
 * 4. `ReplyOriginQuoteLine`：飞书风格 1 行静默原问题引用条，展示每条助手/Relay 回复所对应的用户原提问。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as chatTurnHelpers from './ChatTurnHelpers.ts';

export const DEFAULT_QUOTE_PREVIEW_MAX_CHARS = chatTurnHelpers.DEFAULT_QUOTE_PREVIEW_MAX_CHARS;
export type QuotedMessageRef = chatTurnHelpers.QuotedMessageRef;
export const extractQuotePreview = chatTurnHelpers.extractQuotePreview;
export const buildQuotedMessagePrefix = chatTurnHelpers.buildQuotedMessagePrefix;

/** 输入框上方引用提示横幅组件属性。 */
export interface ReplyQuoteBarProps {
  readonly quote: QuotedMessageRef | null;    /** 当前待引用消息（null 时不渲染） */
  readonly onClear: () => void;               /** 点击关闭按钮清除引用态回调 */
}

/** 右键快捷菜单包装组件属性。 */
export interface MessageContextMenuWrapperProps {
  readonly canQuote: boolean;               /** 是否允许显示「引用回复」菜单项 */
  readonly canCopy: boolean;                /** 是否允许显示「复制全文」菜单项 */
  readonly onQuote: () => void;             /** 点击「引用回复」回调 */
  readonly onCopy: () => void;              /** 点击「复制全文」回调 */
  readonly children: react.ReactElement;    /** 被包裹的消息气泡或卡片元素 */
}

/** 助手/Relay 气泡顶部 1 行原提问引用条属性（`#421`）。 */
export interface ReplyOriginQuoteLineProps {
  readonly text: string | undefined;    /** 对应的用户原提问全文 */
}

/**
 * 输入框上方紧凑可取消的「引用回复」提示横幅。
 * @param props 当前引用消息与清除回调。
 * @returns 引用横幅元素，无引用时返回 null。
 */
export function ReplyQuoteBar(props: ReplyQuoteBarProps): react.JSX.Element | null {
  if (props.quote === null) return null;

  const sender = props.quote.senderLabel.trim() || '消息';
  const preview = extractQuotePreview(props.quote.preview, DEFAULT_QUOTE_PREVIEW_MAX_CHARS) || '(空消息)';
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
 * 为任意用户气泡或助手卡片挂载右键菜单（「引用回复」+「复制全文」）。
 * @param props 菜单项可用状态、回调与子元素。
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
 * 飞书风格单行静默原问题引用条：展示当前助手/Relay 回复所对应的用户原提问摘要（`#421`）。
 * @param props 原提问文本属性。
 * @returns 紧凑单行引用条，无有效原文时返回 null。
 */
export function ReplyOriginQuoteLine(props: ReplyOriginQuoteLineProps): react.JSX.Element | null {
  if (props.text === undefined) return null;

  const preview = extractQuotePreview(props.text, DEFAULT_QUOTE_PREVIEW_MAX_CHARS);
  if (preview.length === 0) return null;

  return (
    <div className="jb-reply-origin-quote" title={`回复：${preview}`}>
      <span className="jb-reply-origin-quote__bar" aria-hidden="true" />
      <span className="jb-reply-origin-quote__text">回复：{preview}</span>
    </div>
  );
}
