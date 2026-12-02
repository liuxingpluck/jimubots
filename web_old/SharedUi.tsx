/**
 * JimuBots 前端共享纯工具函数与 Markdown 渲染组件：
 * 统一复用格式化时间、字节可读转换、安全剪贴板复制及带复制按钮的 GFM Markdown 渲染能力。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import type { Components as MarkdownComponents } from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as tiptapMarkdown from './TiptapMarkdown.ts';

/**
 * 提取未知异常的可读中文描述文本。
 * @param caughtError 捕获到的异常值。
 * @returns 可读错误文本。
 */
export function getReadableError(caughtError: unknown): string {
  if (caughtError instanceof Error) return caughtError.message;

  return String(caughtError);
}

/**
 * 判断未知值是否为非数组普通对象。
 * @param rawValue 待检查的值。
 * @returns 普通对象返回 true。
 */
export function isPlainRecord(rawValue: unknown): rawValue is Record<string, unknown> {
  if (typeof rawValue !== 'object' || rawValue === null) return false;

  return !Array.isArray(rawValue);
}

/**
 * 格式化时间戳为本地 `HH:mm:ss`。
 * @param timestampMs 毫秒时间戳。
 * @returns 时分秒文本。
 */
export function formatClockTime(timestampMs: number): string {
  const dateObj = new Date(timestampMs);
  const padTwo = (num: number): string => String(num).padStart(2, '0');
  const hh = padTwo(dateObj.getHours());
  const mm = padTwo(dateObj.getMinutes());
  const ss = padTwo(dateObj.getSeconds());
  return `${hh}:${mm}:${ss}`;
}

/**
 * 格式化列表中的相对或紧凑时间文本（当日显示 `HH:mm`，跨日显示 `MM-DD HH:mm`）。
 * @param timestampMs 毫秒时间戳。
 * @returns 紧凑时间标签。
 */
export function formatCompactTime(timestampMs: number): string {
  const nowDate = new Date();
  const targetDate = new Date(timestampMs);
  const padTwo = (num: number): string => String(num).padStart(2, '0');
  const sameDay =
    nowDate.getFullYear() === targetDate.getFullYear()
    && nowDate.getMonth() === targetDate.getMonth()
    && nowDate.getDate() === targetDate.getDate();

  if (sameDay) return `${padTwo(targetDate.getHours())}:${padTwo(targetDate.getMinutes())}`;

  const datePart = `${padTwo(targetDate.getMonth() + 1)}-${padTwo(targetDate.getDate())}`;
  const timePart = `${padTwo(targetDate.getHours())}:${padTwo(targetDate.getMinutes())}`;
  return `${datePart} ${timePart}`;
}

/**
 * 格式化毫秒时间戳为完整本地日期时间字符串 `YYYY-MM-DD HH:mm:ss`。
 * @param timestampMs 毫秒时间戳。
 * @returns 日期时间文本。
 */
export function formatFullDateTime(timestampMs: number): string {
  const dateObj = new Date(timestampMs);
  const padTwo = (num: number): string => String(num).padStart(2, '0');
  const year = String(dateObj.getFullYear());
  const month = padTwo(dateObj.getMonth() + 1);
  const day = padTwo(dateObj.getDate());
  const clock = formatClockTime(timestampMs);
  return `${year}-${month}-${day} ${clock}`;
}

/**
 * 格式化字节大小为紧凑人类可读单位（B / KB / MB）。
 * @param byteLen 文件字节数。
 * @returns 可读尺寸文本。
 */
export function formatByteSize(byteLen: number): string {
  if (!Number.isFinite(byteLen) || byteLen < 0) return '-';
  if (byteLen < 1024) return `${String(Math.round(byteLen))} B`;
  if (byteLen < 1024 * 1024) return `${(byteLen / 1024).toFixed(1)} KB`;

  return `${(byteLen / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 将文本复制到系统剪贴板（兼容非 HTTPS 上下文回退）。
 * @param rawText 待复制纯文本。
 * @returns 复制成功返回 true。
 */
export async function copyTextSafe(rawText: string): Promise<boolean> {
  if (rawText.length === 0) return false;

  try {
    await navigator.clipboard.writeText(rawText);
    return true;
  } catch {
    //G 非 HTTPS/localhost 上下文下 Clipboard API 不可用，降级为隐藏 textarea 选区复制。
    const helperArea = document.createElement('textarea');
    helperArea.value = rawText;
    helperArea.setAttribute('readonly', 'true');
    helperArea.style.position = 'fixed';
    helperArea.style.left = '-9999px';
    document.body.appendChild(helperArea);
    helperArea.select();
    const copySucceeded = document.execCommand('copy');
    document.body.removeChild(helperArea);
    return copySucceeded;
  }
}

/**
 * 递归提取 React 子节点中的纯文本（用于 Markdown 代码块一键复制）。
 * @param reactNode React 节点。
 * @returns 合并后的纯文本字符串。
 */
function extractReactText(reactNode: react.ReactNode): string {
  if (typeof reactNode === 'string' || typeof reactNode === 'number') return String(reactNode);

  if (Array.isArray(reactNode)) {
    const childList = reactNode as readonly react.ReactNode[];
    return childList.map((childNode) => extractReactText(childNode)).join('');
  }
  if (react.isValidElement<{ readonly children?: react.ReactNode }>(reactNode)) {
    return extractReactText(reactNode.props.children);
  }
  return '';
}

/** Markdown 代码块组件属性。 */
interface MarkdownCodePreProps {
  readonly children?: react.ReactNode;    /** pre 标签内部节点 */
}

/**
 * 带右上角一键复制按钮的 Markdown 代码块容器。
 * @param props 组件属性。
 * @returns 带复制按钮的代码块包装容器。
 */
function MarkdownCodePre(props: MarkdownCodePreProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const [copied, setCopied] = react.useState(false);

  /** 一键复制代码块纯文本并短暂展示勾选图标反馈。 */
  const handleCopyCode = async (): Promise<void> => {
    const rawCodeText = extractReactText(props.children).replace(/\n$/u, '');
    const ok = await copyTextSafe(rawCodeText);
    if (!ok) return;

    setCopied(true);
    void message.success('代码已复制');
    window.setTimeout(() => {
      setCopied(false);
    }, 1500);
  };

  let copyIcon = <antdIcons.CopyOutlined />;
  if (copied) {
    copyIcon = <antdIcons.CheckOutlined />;
  }

  return (
    <div className="jb-pre-wrap">
      <antd.Button
        size="small"
        type="text"
        className="jb-pre-copy"
        icon={copyIcon}
        aria-label="复制代码块"
        onClick={() => void handleCopyCode()}
      />
      <pre>{props.children}</pre>
    </div>
  );
}

/** Markdown 渲染组件属性。 */
export interface MarkdownContentProps {
  readonly markdownText: string;    /** 待渲染的 GFM Markdown 源码 */
}

/** 自定义 Markdown 标签映射（支持外链新窗口、宽表格防溢出与代码复制）。 */
const MARKDOWN_COMPONENTS: MarkdownComponents = {
  /** 外链统一新标签页打开并隔离 opener。 */
  a: (anchorProps) => (
    <a href={anchorProps.href} target="_blank" rel="noopener noreferrer">
      {anchorProps.children}
    </a>
  ),
  /** 宽表格套用横向滚动容器防止窄屏撑破布局。 */
  table: (tableProps) => (
    <div className="jb-table-wrap">
      <table>{tableProps.children}</table>
    </div>
  ),
  /** 代码块统一包装带右上角复制按钮的容器。 */
  pre: (preProps) => <MarkdownCodePre>{preProps.children}</MarkdownCodePre>,
};

/**
 * 基于 react-markdown + remark-gfm + remarkSoftBreaks 渲染支持表格、单换行、任务清单与代码块的消息/文档内容。
 * @param props 组件属性。
 * @returns Markdown 渲染视图。
 */
export function MarkdownContent(props: MarkdownContentProps): react.JSX.Element {
  return (
    <div className="jb-markdown">
      <reactMarkdown.default
        remarkPlugins={[remarkGfm.default, tiptapMarkdown.remarkSoftBreaks]}
        components={MARKDOWN_COMPONENTS}
      >
        {props.markdownText}
      </reactMarkdown.default>
    </div>
  );
}
