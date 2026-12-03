/**
 * 积木 AI 通用 GFM Markdown 渲染与安全剪贴板模块：
 * 提供支持代码块一键复制、外链新窗安全打开与横向防溢出表格包装的 Markdown 渲染组件。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import type { Components as MarkdownComponents } from 'react-markdown';
import * as remarkGfm from 'remark-gfm';

/**
 * 安全写入系统剪贴板。
 * @param input 包含待复制文本的包装对象。
 * @returns 复制成功返回 true。
 */
export async function copyTextSafe(input: { readonly text: string }): Promise<boolean> {
  if (input.text.length === 0) return false;

  try {
    await navigator.clipboard.writeText(input.text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 递归提取 React 子节点中的纯文本内容。
 * @param input 包含 ReactNode 子节点的包装对象。
 * @returns 拼接后的纯文本字符串。
 */
function extractNodeText(input: { readonly node: react.ReactNode }): string {
  const node = input.node;
  if (typeof node === 'string' || typeof node === 'number') return String(node);

  if (Array.isArray(node)) {
    const items = node as readonly react.ReactNode[];
    return items.map((child) => extractNodeText({ node: child })).join('');
  }
  if (react.isValidElement<{ readonly children?: react.ReactNode }>(node)) {
    return extractNodeText({ node: node.props.children });
  }
  return '';
}

/**
 * 带右上角复制按钮的 Markdown 代码块容器。
 * @param props 包含代码子节点的属性对象。
 * @returns 带一键复制按钮的 pre 元素。
 */
function CodeBlockPre(props: { readonly children?: react.ReactNode }): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState<boolean>(false);

  const handleCopy = async (): Promise<void> => {
    const rawCode = extractNodeText({ node: props.children }).replace(/\n$/u, '');
    const ok = await copyTextSafe({ text: rawCode });
    if (!ok) return;

    setCopied(true);
    void antdMsg.success('代码已复制到剪贴板');
    window.setTimeout(() => setCopied(false), 1500);
  };

  let iconNode = <antdIcons.CopyOutlined />;
  if (copied) {
    iconNode = <antdIcons.CheckOutlined />;
  }

  return (
    <div className="jb-pre-wrap" onClick={(ev) => ev.stopPropagation()}>
      <antd.Button
        size="small"
        type="text"
        className="jb-pre-copy"
        icon={iconNode}
        aria-label="复制代码块"
        onClick={(ev) => {
          ev.stopPropagation();
          void handleCopy();
        }}
      />
      <pre>{props.children}</pre>
    </div>
  );
}

/** react-markdown 自定义渲染映射表。 */
const MARKDOWN_COMPONENTS: MarkdownComponents = {
  /** 外链统一新标签页安全打开。 */
  a: (anchorProps) => (
    <a
      href={anchorProps.href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(ev) => ev.stopPropagation()}
    >
      {anchorProps.children}
    </a>
  ),
  /** 外链图片禁止自动加载（防止提示注入外泄上下文），改为用户主动点击打开链接提示。 */
  img: (imgProps) => {
    let altText = '图片';
    if (typeof imgProps.alt === 'string' && imgProps.alt.trim().length > 0) {
      altText = imgProps.alt.trim();
    }
    let srcText = '';
    if (typeof imgProps.src === 'string') {
      srcText = imgProps.src.trim();
    }
    if (srcText.length === 0) return <span className="jb-md-img-blocked">[外部图片：{altText}]</span>;

    return (
      <a
        href={srcText}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(ev) => ev.stopPropagation()}
      >
        [外部图片：{altText}]
      </a>
    );
  },
  /** GFM 表格套横向滚动容器防止撑破视口。 */
  table: (tableProps) => (
    <div className="jb-table-wrap">
      <table>{tableProps.children}</table>
    </div>
  ),
  /** 围栏代码块附加右上角复制按钮。 */
  pre: (preProps) => <CodeBlockPre>{preProps.children}</CodeBlockPre>,
};

/**
 * 渲染支持 GFM 与代码复制的聊天 Markdown 正文块。
 * @param props 包含 markdownText 的属性对象。
 * @returns Markdown 渲染容器 JSX 元素。
 */
export function MarkdownBody(props: { readonly markdownText: string }): react.JSX.Element {
  return (
    <div className="jb-markdown">
      <reactMarkdown.default
        remarkPlugins={[remarkGfm.default]}
        components={MARKDOWN_COMPONENTS}
      >
        {props.markdownText}
      </reactMarkdown.default>
    </div>
  );
}
