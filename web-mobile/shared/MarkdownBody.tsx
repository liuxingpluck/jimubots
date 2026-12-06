/**
 * 积木 AI 独立手机端共用 GFM Markdown 渲染组件：
 * 1. 提供代码块右上角一键复制、外链安全打开、自动解析 `/m/` 与 `/s8/m/` 附件路径及横向防溢出表格；
 * 2. 图片渲染为圆角缩略预览，点击唤起全屏触控灯箱（MobileImagePreviewModal）支持缩放与下载；
 * 3. 附件链接（`./api/attachments/...` 或 `📎 ` 前缀）自动升级为触控友好的下载卡片；
 * 4. 自动拦截 jimu-canvas / mindmap / flowchart 围栏代码块，升级渲染为手机触控交互画布；
 * 5. 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx、
 *           MobileChecklistDetailPage.tsx、MobileChecklistBlockList.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import type { Components as MarkdownComponents } from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as attachmentApi from '../core/AttachmentApi.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';
import * as chatCanvasCard from './ChatCanvasCard.tsx';
import * as canvasParser from './ChatCanvasParser.ts';
import * as imagePreviewModal from './MobileImagePreviewModal.tsx';

/** 匹配 react-markdown 围栏代码块 className 中语言标识的正则。 */
const CODE_LANG_CLASS_RE = /\blanguage-([a-zA-Z0-9_-]+)/u;

/** Markdown 正文渲染组件属性。 */
export interface MarkdownBodyProps {
  /** 待渲染的 GFM Markdown 原文字符串。 */
  readonly markdownText: string;
}

/** 从围栏代码块中识别出的交互画布数据载体。 */
interface DetectedCanvasBlock {
  /** 围栏代码块语言标识（jimu-canvas / mindmap / flowchart）。 */
  readonly lang: string;
  /** 提取到的原始 JSON 源码文本。 */
  readonly rawCode: string;
}

/** 内部全屏大图预览载荷结构。 */
interface PreviewImageTarget {
  /** 已解析可直接加载的图片地址。 */
  readonly src: string;
  /** 附加下载参数的图片地址。 */
  readonly downloadHref: string;
  /** 图片名称或替代描述。 */
  readonly alt: string;
}

/** 将预览触发回调透传给静态 MARKDOWN_COMPONENTS 的上下文（避免组件频繁重挂）。 */
const ImagePreviewContext = react.createContext<(target: PreviewImageTarget) => void>(() => {});

/**
 * 递归提取 React 子节点中的纯文本内容。
 * @param input 包含 ReactNode 子节点的包装对象。
 * @returns 拼接后的纯文本字符串。
 */
function extractNodeText(input: {
  /** 待递归提取文本的 React 子节点。 */
  readonly node: react.ReactNode;
}): string {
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
 * 从 pre 节点子树中检测是否属于 jimu-canvas / mindmap / flowchart 围栏代码块。
 * @param input pre 元素的子节点包装对象。
 * @returns 命中画布语言时返回提取到的语言与源码，否则返回 undefined。
 */
function detectCanvasCodeBlock(input: {
  /** pre 容器传入的直接子节点。 */
  readonly children?: react.ReactNode;
}): DetectedCanvasBlock | undefined {
  const candidates: react.ReactNode[] = [];
  if (Array.isArray(input.children)) {
    for (const item of input.children as readonly react.ReactNode[]) {
      candidates.push(item);
    }
  }
  if (!Array.isArray(input.children) && input.children !== undefined) {
    candidates.push(input.children);
  }

  for (const child of candidates) {
    if (!react.isValidElement<{ readonly className?: unknown; readonly children?: react.ReactNode }>(child)) {
      continue;
    }
    const rawClass = child.props.className;
    if (typeof rawClass !== 'string') {
      continue;
    }
    const matched = CODE_LANG_CLASS_RE.exec(rawClass);
    if (matched === null) {
      continue;
    }
    const lang = matched[1];
    if (lang === undefined || !canvasParser.isChatCanvasLanguage({ lang })) {
      continue;
    }
    const rawCode = extractNodeText({ node: child.props.children }).replace(/\n$/u, '');
    return { lang, rawCode };
  }
  return undefined;
}

/**
 * 按文件名后缀挑选简洁语义图标用于附件下载卡片展示。
 * @param fileName 附件展示文件名。
 * @returns Ant Design 图标 JSX 元素。
 */
function pickAttachmentIcon(fileName: string): react.JSX.Element {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return <antdIcons.FilePdfOutlined />;

  if (lower.endsWith('.zip') || lower.endsWith('.tar') || lower.endsWith('.gz') || lower.endsWith('.7z')) {
    return <antdIcons.FileZipOutlined />;
  }
  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp')) {
    return <antdIcons.FileImageOutlined />;
  }
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.json')) {
    return <antdIcons.FileTextOutlined />;
  }
  return <antdIcons.PaperClipOutlined />;
}

/**
 * 带右上角复制按钮的 Markdown 围栏代码块容器。
 * @param props 包含代码子节点的属性对象。
 * @returns 带一键复制按钮的 pre 容器元素。
 */
function CodeBlockPre(props: {
  /** 围栏代码块子节点内容。 */
  readonly children?: react.ReactNode;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState<boolean>(false);

  const handleCopy = async (): Promise<void> => {
    const rawCode = extractNodeText({ node: props.children }).replace(/\n$/u, '');
    const ok = await clipboardUtils.copyTextSafe({ text: rawCode });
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

/**
 * 渲染支持前缀解析、加载失败降级及点击全屏预览的 Markdown 图片缩略图。
 * @param props 图片原始地址与替代文案。
 * @returns 缩略图按钮或降级卡片元素。
 */
function MarkdownImageThumb(props: {
  /** 原始 Markdown 图片 src 属性。 */
  readonly rawSrc: string;
  /** 原始 Markdown 图片 alt 属性。 */
  readonly altText: string;
}): react.JSX.Element {
  const openPreview = react.useContext(ImagePreviewContext);
  const [broken, setBroken] = react.useState<boolean>(false);

  const resolvedSrc = attachmentApi.resolveMobileAttachmentHref({ rawUrl: props.rawSrc });
  const downloadHref = attachmentApi.resolveMobileAttachmentHref({ rawUrl: props.rawSrc, download: true });

  react.useEffect(() => {
    setBroken(false);
  }, [resolvedSrc]);

  if (resolvedSrc.length === 0) {
    return <span className="jb-md-img-blocked">[无效图片：{props.altText}]</span>;
  }

  if (broken) {
    return (
      <a
        className="jb-md-attach-card jb-md-attach-card--fallback"
        href={downloadHref}
        download={props.altText}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(ev) => ev.stopPropagation()}
      >
        <span className="jb-md-attach-card__icon">
          <antdIcons.PictureOutlined />
        </span>
        <span className="jb-md-attach-card__meta">
          <span className="jb-md-attach-card__name">{props.altText}</span>
          <span className="jb-md-attach-card__size">图片预览不可用，点击下载查看</span>
        </span>
        <span className="jb-md-attach-card__dl">
          <antdIcons.DownloadOutlined />
        </span>
      </a>
    );
  }

  return (
    <button
      type="button"
      className="jb-md-img-btn"
      aria-label={`查看大图：${props.altText}`}
      onClick={(ev) => {
        ev.stopPropagation();
        openPreview({ src: resolvedSrc, downloadHref, alt: props.altText });
      }}
    >
      <img
        className="jb-md-img"
        src={resolvedSrc}
        alt={props.altText}
        loading="lazy"
        onError={() => setBroken(true)}
      />
    </button>
  );
}

/** react-markdown 自定义安全渲染组件映射表。 */
const MARKDOWN_COMPONENTS: MarkdownComponents = {
  /** 自动识别附件链接渲染为触控下载卡片，普通外链安全打开。 */
  a: (anchorProps) => {
    let rawHref = '';
    if (typeof anchorProps.href === 'string') {
      rawHref = anchorProps.href.trim();
    }
    const labelText = extractNodeText({ node: anchorProps.children });
    const parsedAtt = attachmentApi.parseAttachmentLink({ rawHref, labelText });
    if (parsedAtt.isAttachment) {
      const downloadHref = attachmentApi.resolveMobileAttachmentHref({
        rawUrl: rawHref,
        download: true,
      });
      if (downloadHref.length === 0) {
        return <span className="jb-md-img-blocked">[无效附件：{parsedAtt.fileName}]</span>;
      }
      return (
        <a
          className="jb-md-attach-card"
          href={downloadHref}
          download={parsedAtt.fileName}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(ev) => ev.stopPropagation()}
        >
          <span className="jb-md-attach-card__icon">{pickAttachmentIcon(parsedAtt.fileName)}</span>
          <span className="jb-md-attach-card__meta">
            <span className="jb-md-attach-card__name">{parsedAtt.fileName}</span>
            {parsedAtt.sizeLabel.length > 0 && (
              <span className="jb-md-attach-card__size">{parsedAtt.sizeLabel}</span>
            )}
          </span>
          <span className="jb-md-attach-card__dl" aria-hidden="true">
            <antdIcons.DownloadOutlined />
          </span>
        </a>
      );
    }

    const safeHref = attachmentApi.resolveMobileAttachmentHref({ rawUrl: rawHref });
    if (safeHref.length === 0) return <span>{anchorProps.children}</span>;

    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(ev) => ev.stopPropagation()}
      >
        {anchorProps.children}
      </a>
    );
  },
  /** 图片自动走前缀与令牌解析，渲染为点击可放大的圆角缩略预览图。 */
  img: (imgProps) => {
    let altText = '图片';
    if (typeof imgProps.alt === 'string' && imgProps.alt.trim().length > 0) {
      altText = imgProps.alt.trim();
    }
    let srcText = '';
    if (typeof imgProps.src === 'string') {
      srcText = imgProps.src.trim();
    }
    return <MarkdownImageThumb rawSrc={srcText} altText={altText} />;
  },
  /** GFM 表格套横向滚动容器防止撑破手机窄屏。 */
  table: (tableProps) => (
    <div className="jb-table-wrap">
      <table>{tableProps.children}</table>
    </div>
  ),
  /** 围栏代码块自动识别画布协议升级为触控交互画布。 */
  pre: (preProps) => {
    const canvasBlock = detectCanvasCodeBlock({ children: preProps.children });
    if (canvasBlock !== undefined) {
      return <chatCanvasCard.ChatCanvasCard rawCode={canvasBlock.rawCode} lang={canvasBlock.lang} />;
    }
    return <CodeBlockPre>{preProps.children}</CodeBlockPre>;
  },
};

/**
 * 渲染支持 GFM、附件下载卡片、触控大图预览、内嵌画布与代码复制的通用 Markdown 正文块。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx、MobileChecklistDetailPage.tsx 等。
 * @param props 包含 markdownText 的属性对象。
 * @returns Markdown 渲染容器与大图预览弹层 JSX 元素。
 */
export function MarkdownBody(props: MarkdownBodyProps): react.JSX.Element {
  const [previewTarget, setPreviewTarget] = react.useState<PreviewImageTarget | null>(null);

  const openPreview = react.useCallback((target: PreviewImageTarget): void => {
    setPreviewTarget(target);
  }, []);

  let modalImageUrl = '';
  let modalDownloadUrl = '';
  let modalAlt = '';
  if (previewTarget !== null) {
    modalImageUrl = previewTarget.src;
    modalDownloadUrl = previewTarget.downloadHref;
    modalAlt = previewTarget.alt;
  }

  return (
    <ImagePreviewContext.Provider value={openPreview}>
      <div className="jb-markdown">
        <reactMarkdown.default
          remarkPlugins={[remarkGfm.default]}
          components={MARKDOWN_COMPONENTS}
        >
          {props.markdownText}
        </reactMarkdown.default>
      </div>

      <imagePreviewModal.MobileImagePreviewModal
        open={previewTarget !== null}
        imageUrl={modalImageUrl}
        downloadUrl={modalDownloadUrl}
        altText={modalAlt}
        onClose={() => setPreviewTarget(null)}
      />
    </ImagePreviewContext.Provider>
  );
}
