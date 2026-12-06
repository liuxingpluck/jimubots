/**
 * 积木 AI 全站共用 GFM Markdown 渲染组件（归位 web/shared/）：
 * 1. 提供代码块右上角一键复制（复用 ClipboardUtils）、外链应用内弹窗拦截、提示词链接内嵌弹窗查看与横向防溢出表格；
 * 2. 自动将图片（含站内 ./api/attachments/... 与外链图）渲染为自适应圆角缩略预览，点击弹出高清大图灯箱；
 * 3. 自动识别站内附件与 `📎 ` 附件链接，升级渲染为带文件图标、大小标签与原地下载按钮的精致卡片；
 * 4. 自动拦截 jimu-canvas / mindmap / flowchart 围栏代码块为交互画布；
 * 5. 挂载方：MessageBubble.tsx、MapInspectorParts.tsx、WorkspaceSessionChatPane.tsx、
 *           ChecklistDetailPane.tsx、ChecklistBlockList.tsx、SessionReadableMdPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactMarkdown from 'react-markdown';
import type { Components as MarkdownComponents } from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as attachmentApi from '../core/AttachmentApi.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';
import * as deepLinkUtils from '../utils/DeepLinkUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as chatCanvasCard from './ChatCanvasCard.tsx';
import * as canvasParser from './ChatCanvasParser.ts';
import * as inAppModal from './InAppContentModal.tsx';

/** 匹配 react-markdown 围栏代码块 className 中语言标识的正则。 */
const CODE_LANG_CLASS_RE = /\blanguage-([a-zA-Z0-9_-]+)/u;

/** 匹配附件标签末尾 `(12.4 KB)` 尺寸后缀的正则表达式。 */
const ATTACHMENT_SIZE_SUFFIX_RE = /^(.*)\s+\((\d+(?:\.\d+)?\s*(?:B|KB|MB|GB))\)$/iu;

/** Markdown 正文渲染组件属性。 */
export interface MarkdownBodyProps {
  /** 待渲染的 GFM Markdown 原文字符串。 */
  readonly markdownText: string;
  /** 可选关联的 20 位会话编号（用于解析 ./prompts/... 提示词或工具大文件弹窗查看）。 */
  readonly sessionId?: string;
}

/** 匹配提示词或超长工具返回文件名前缀中的 20 位时间有序会话编号。 */
const ARTIFACT_SID_PREFIX_RE = /^(\d{20})_/u;

/**
 * 判断链接地址是否为会话提示词或超长工具输出相对路径（./prompts/... 或 prompts/...）。
 * @param input 包含原始链接地址的参数对象。
 * @returns 命中提示词/工具产物相对路径返回 true。
 */
function isPromptArtifactHref(input: { readonly href: string }): boolean {
  const clean = input.href.trim();
  return clean.startsWith('./prompts/') || clean.startsWith('prompts/');
}

/**
 * 从上下文会话编号或提示词/工具输出文件名 20 位前缀推导所属会话编号。
 * @param input 可选上下文 sessionId 与原始相对路径 href。
 * @returns 推导得到的 20 位会话编号或空串。
 */
function deriveArtifactSessionId(input: {
  readonly propSessionId?: string; /** 组件外层传入的 20 位会话编号 */
  readonly href: string;           /** 原始链接相对路径 */
}): string {
  if (input.propSessionId !== undefined && input.propSessionId.trim().length > 0) {
    return input.propSessionId.trim();
  }
  const pathOnly = input.href.split('?')[0];
  let fileName = '';
  if (pathOnly !== undefined) {
    const tail = pathOnly.split('/').pop();
    if (tail !== undefined) {
      fileName = tail.trim();
    }
  }
  const matched = ARTIFACT_SID_PREFIX_RE.exec(fileName);
  if (matched !== null && matched[1] !== undefined) return matched[1];

  return '';
}

/** 从围栏代码块中识别出的交互画布数据载体。 */
interface DetectedCanvasBlock {
  /** 围栏代码块语言标识（jimu-canvas / mindmap / flowchart）。 */
  readonly lang: string;
  /** 提取到的原始 JSON 源码文本。 */
  readonly rawCode: string;
}

/** 文件扩展名到 AntD 图标渲染函数的查表映射（避免条件分支链）。 */
const FILE_EXT_ICON_KIND = new Map<string, 'pdf' | 'image' | 'zip' | 'excel' | 'word' | 'text'>([
  ['pdf', 'pdf'],
  ['png', 'image'],
  ['jpg', 'image'],
  ['jpeg', 'image'],
  ['gif', 'image'],
  ['webp', 'image'],
  ['svg', 'image'],
  ['zip', 'zip'],
  ['rar', 'zip'],
  ['7z', 'zip'],
  ['tar', 'zip'],
  ['gz', 'zip'],
  ['csv', 'excel'],
  ['xls', 'excel'],
  ['xlsx', 'excel'],
  ['doc', 'word'],
  ['docx', 'word'],
  ['md', 'text'],
  ['txt', 'text'],
  ['log', 'text'],
  ['json', 'text'],
  ['ts', 'text'],
  ['tsx', 'text'],
  ['js', 'text'],
  ['py', 'text'],
]);

/**
 * 根据文件名扩展名返回对应的文件类型图标。
 * @param input 包含文件名的参数对象。
 * @returns Ant Design 文件图标元素。
 */
export function renderFileTypeIcon(input: {
  /** 文件名称字符串。 */
  readonly fileName: string;
}): react.JSX.Element {
  const clean = input.fileName.trim().toLowerCase();
  const dotIdx = clean.lastIndexOf('.');
  let ext = '';
  if (dotIdx >= 0 && dotIdx + 1 < clean.length) {
    ext = clean.slice(dotIdx + 1);
  }
  const kind = FILE_EXT_ICON_KIND.get(ext);
  if (kind === 'pdf') return <antdIcons.FilePdfOutlined />;
  if (kind === 'image') return <antdIcons.FileImageOutlined />;
  if (kind === 'zip') return <antdIcons.FileZipOutlined />;
  if (kind === 'excel') return <antdIcons.FileExcelOutlined />;
  if (kind === 'word') return <antdIcons.FileWordOutlined />;
  if (kind === 'text') return <antdIcons.FileTextOutlined />;

  return <antdIcons.FileOutlined />;
}

/**
 * 从链接文本和地址中解析展示文件名与可选尺寸标签。
 * @param input 链接纯文本与原始地址。
 * @returns 拆解后的文件名与可选体积标签。
 */
export function parseAttachmentLinkMeta(input: {
  /** 链接纯文本内容。 */
  readonly labelText: string;
  /** 原始链接目标地址。 */
  readonly href: string;
}): {
  /** 干净文件名。 */
  readonly fileName: string;
  /** 可选文件体积标签（如 12.4 KB）。 */
  readonly sizeLabel: string;
} {
  const stripped = input.labelText.replace(/^📎\s*/u, '').trim();
  const matched = ATTACHMENT_SIZE_SUFFIX_RE.exec(stripped);
  if (matched !== null) {
    const rawName = matched[1];
    const rawSize = matched[2];
    let fileName = '附件';
    if (rawName !== undefined && rawName.trim().length > 0) {
      fileName = rawName.trim();
    }
    let sizeLabel = '';
    if (rawSize !== undefined) {
      sizeLabel = rawSize.trim();
    }
    return { fileName, sizeLabel };
  }

  if (stripped.length > 0) return { fileName: stripped, sizeLabel: '' };

  const segs = input.href.split('?')[0];
  let fallbackName = '附件';
  if (segs !== undefined) {
    const last = segs.split('/').pop();
    if (last !== undefined && last.trim().length > 0) {
      fallbackName = last.trim();
    }
  }
  return { fileName: fallbackName, sizeLabel: '' };
}

/**
 * 递归提取 React 子节点中的纯文本内容（供代码块一键复制、画布与附件标签识别使用）。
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
 * 带右上角复制按钮的 Markdown 围栏代码块容器。
 * @param props 包含代码子节点的属性对象。
 * @returns 带一键复制按钮的 pre 容器元素。
 */
function CodeBlockPre(props: {
  /** 围栏代码块子节点内容。 */
  readonly children?: react.ReactNode;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  /** 是否刚刚复制成功（短暂展示绿色对勾图标）。 */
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
 * 带加载失败优雅降级提示的圆角缩略图组件（点击触发高清灯箱预览）。
 * @param props 原始图片地址、描述文案与点击放大回调。
 * @returns 自适应缩略预览图 JSX 元素。
 */
function MarkdownImagePreview(props: {
  /** Markdown 原始图片地址。 */
  readonly rawSrc: string;
  /** 图片替代文字或名称。 */
  readonly altText: string;
  /** 点击缩略图触发高清灯箱回调。 */
  readonly onOpenLightbox: (target: attachmentLightbox.LightboxImageTarget) => void;
}): react.JSX.Element {
  const [loadFailed, setLoadFailed] = react.useState<boolean>(false);
  const resolvedSrc = attachmentApi.resolveAttachmentHref({ rawUrl: props.rawSrc, download: false });

  react.useEffect(() => {
    setLoadFailed(false);
  }, [resolvedSrc]);

  if (loadFailed) {
    if (attachmentApi.isAttachmentApiUrl({ rawUrl: props.rawSrc })) {
      const dlHref = attachmentApi.resolveAttachmentHref({ rawUrl: props.rawSrc, download: true });
      return (
        <a
          className="jb-md-img-fallback"
          href={dlHref}
          download={props.altText}
          onClick={(ev) => ev.stopPropagation()}
        >
          <antdIcons.PictureOutlined />
          <span>图片加载失败（点击下载）：{props.altText}</span>
        </a>
      );
    }
    return (
      <button
        type="button"
        className="jb-md-img-fallback"
        onClick={(ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          inAppModal.useInAppModalStore.getState().openExternalLink({
            url: resolvedSrc,
            label: props.altText,
          });
        }}
      >
        <antdIcons.PictureOutlined />
        <span>图片加载失败：{props.altText}</span>
      </button>
    );
  }

  const triggerOpen = (): void => {
    props.onOpenLightbox({ rawSrc: props.rawSrc, alt: props.altText });
  };

  return (
    <span
      role="button"
      tabIndex={0}
      className="jb-md-img-wrap"
      title="点击放大查看高清大图"
      aria-label={`放大查看图片：${props.altText}`}
      onClick={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        triggerOpen();
      }}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          ev.stopPropagation();
          triggerOpen();
        }
      }}
    >
      <img
        className="jb-md-img-thumb"
        src={resolvedSrc}
        alt={props.altText}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setLoadFailed(true)}
      />
      <span className="jb-md-img-wrap__badge" aria-hidden="true">
        <antdIcons.ZoomInOutlined />
      </span>
    </span>
  );
}

/**
 * 构建绑定了高清大图灯箱触发器的 react-markdown 自定义组件映射表。
 * @param input 触发图片灯箱回调参数对象。
 * @returns react-markdown Components 映射表。
 */
function buildMarkdownComponents(input: {
  /** 点击任意 Markdown 图片时打开高清灯箱回调。 */
  readonly onOpenImage: (target: attachmentLightbox.LightboxImageTarget) => void;
  /** 可选关联 20 位会话编号。 */
  readonly sessionId?: string;
}): MarkdownComponents {
  return {
    /** 拦截提示词产物与外部链接在应用内弹窗展示，附件链接执行原地下载，彻底消除子窗口。 */
    a: (anchorProps) => {
      let hrefText = '';
      if (typeof anchorProps.href === 'string') {
        hrefText = anchorProps.href.trim();
      }
      const labelText = extractNodeText({ node: anchorProps.children }).trim();
      let linkTitle = hrefText;
      if (labelText.length > 0) {
        linkTitle = labelText;
      }

      if (isPromptArtifactHref({ href: hrefText })) {
        return (
          <a
            href={hrefText}
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const sid = deriveArtifactSessionId({ propSessionId: input.sessionId, href: hrefText });
              inAppModal.useInAppModalStore.getState().openArtifact({
                sessionId: sid,
                file: hrefText,
                title: linkTitle,
              });
            }}
          >
            {anchorProps.children}
          </a>
        );
      }

      const isAttachmentLink =
        attachmentApi.isAttachmentApiUrl({ rawUrl: hrefText }) || labelText.startsWith('📎');

      if (isAttachmentLink && hrefText.length > 0) {
        const meta = parseAttachmentLinkMeta({ labelText, href: hrefText });
        const downloadHref = attachmentApi.resolveAttachmentHref({ rawUrl: hrefText, download: true });
        return (
          <a
            className="jb-md-attachment-card"
            href={downloadHref}
            download={meta.fileName}
            title={`下载附件：${meta.fileName}`}
            onClick={(ev) => ev.stopPropagation()}
          >
            <span className="jb-md-attachment-card__icon" aria-hidden="true">
              {renderFileTypeIcon({ fileName: meta.fileName })}
            </span>
            <span className="jb-md-attachment-card__name">{meta.fileName}</span>
            {meta.sizeLabel.length > 0 && (
              <span className="jb-md-attachment-card__size">{meta.sizeLabel}</span>
            )}
            <span className="jb-md-attachment-card__dl">
              <antdIcons.DownloadOutlined />
              <span>下载</span>
            </span>
          </a>
        );
      }

      if (hrefText.startsWith('#')) {
        return (
          <a href={hrefText} onClick={(ev) => ev.stopPropagation()}>
            {anchorProps.children}
          </a>
        );
      }

      return (
        <a
          href={hrefText}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (hrefText.length === 0) return;
            if (deepLinkUtils.tryNavigateInternalDeepLink(hrefText)) return;

            inAppModal.useInAppModalStore.getState().openExternalLink({
              url: hrefText,
              label: linkTitle,
            });
          }}
        >
          {anchorProps.children}
        </a>
      );
    },
    /** 全部 Markdown 图片统一渲染为自适应圆角缩略预览，点击打开高清灯箱。 */
    img: (imgProps) => {
      let altText = '图片';
      if (typeof imgProps.alt === 'string' && imgProps.alt.trim().length > 0) {
        altText = imgProps.alt.trim();
      }
      let srcText = '';
      if (typeof imgProps.src === 'string') {
        srcText = imgProps.src.trim();
      }
      if (srcText.length === 0) return <span className="jb-md-img-blocked">[无效图片：{altText}]</span>;

      return (
        <MarkdownImagePreview
          rawSrc={srcText}
          altText={altText}
          onOpenLightbox={input.onOpenImage}
        />
      );
    },
    /** GFM 表格套横向滚动容器防止撑破视口。 */
    table: (tableProps) => (
      <div className="jb-table-wrap">
        <table>{tableProps.children}</table>
      </div>
    ),
    /** 围栏代码块自动识别画布协议升级为交互画布，普通代码块附加右上角复制按钮。 */
    pre: (preProps) => {
      const canvasBlock = detectCanvasCodeBlock({ children: preProps.children });
      if (canvasBlock !== undefined) {
        return <chatCanvasCard.ChatCanvasCard rawCode={canvasBlock.rawCode} lang={canvasBlock.lang} />;
      }
      return <CodeBlockPre>{preProps.children}</CodeBlockPre>;
    },
  };
}

/**
 * 渲染支持 GFM、交互式画布、代码复制、缩略图灯箱与下载附件卡片的通用 Markdown 正文块。
 * 挂载方：MessageBubble.tsx、MapInspectorParts.tsx、WorkspaceSessionChatPane.tsx、
 *        ChecklistDetailPane.tsx、ChecklistBlockList.tsx。
 * @param props 包含 markdownText 的属性对象。
 * @returns Markdown 渲染容器 JSX 元素。
 */
export function MarkdownBody(props: MarkdownBodyProps): react.JSX.Element {
  /** 当前点击放大的灯箱预览图片目标。 */
  const [lightboxTarget, setLightboxTarget] = react.useState<
    attachmentLightbox.LightboxImageTarget | undefined
  >(undefined);

  const components = react.useMemo(() => {
    return buildMarkdownComponents({
      onOpenImage: (target) => setLightboxTarget(target),
      sessionId: props.sessionId,
    });
  }, [props.sessionId]);

  return (
    <div className="jb-markdown">
      <reactMarkdown.default
        remarkPlugins={[remarkGfm.default]}
        components={components}
      >
        {props.markdownText}
      </reactMarkdown.default>

      <attachmentLightbox.AttachmentLightbox
        target={lightboxTarget}
        onClose={() => setLightboxTarget(undefined)}
      />
    </div>
  );
}
