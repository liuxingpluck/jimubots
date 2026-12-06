/**
 * 积木 AI 独立手机端 TipTap v3 富文本编辑器扩展与自定义节点模块：
 * 1. 基于 @tiptap/core、@tiptap/react、@tiptap/starter-kit、@tiptap/markdown、@tiptap/extensions 组装；
 * 2. 定义 MobileImageNode 与 MobileAttachmentNode，完整实现 `![alt](src)` 与 `[📎 file (size)](url)` 双向往返；
 * 3. 调用方：web-mobile/shared/MobileRichTextEditor.tsx。
 */
import * as tiptapCore from '@tiptap/core';
import * as tiptapExtensions from '@tiptap/extensions';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapReact from '@tiptap/react';
import * as tiptapStarterKit from '@tiptap/starter-kit';
import * as attachmentApi from '../core/AttachmentApi.ts';
import * as nodeViews from './MobileRichTextNodeViews.tsx';

export type RichTextImagePreviewPayload = nodeViews.RichTextImagePreviewPayload;
export type MobileImageNodeOptions = nodeViews.MobileImageNodeOptions;

/** 匹配行内 Markdown 链接语法 `[label](href)` 的正则（用于识别附件节点）。 */
const INLINE_LINK_TOKEN_RE = /^\[([^\]]+)\]\(([^)\s]+)\)/u;

/**
 * 在源码串中查找下一个不带 `!` 前缀的 `[` 起始索引，避免误抢图片语法且兼容全部手机端浏览器。
 * @param src 待扫描的 Markdown 行内片段。
 * @returns 下一个候选 `[` 下标，未找到返回 -1。
 */
function findAttachmentTokenStart(src: string): number {
  let pos = 0;
  while (pos < src.length) {
    const idx = src.indexOf('[', pos);
    if (idx < 0) return -1;

    const prevIsBang = idx > 0 && src[idx - 1] === '!';
    if (!prevIsBang) return idx;

    pos = idx + 1;
  }
  return -1;
}

/**
 * 修正 TipTap 内置 Paragraph 对单图段落拆包导致行内图片顶层越界的问题，
 * 确保 `![alt](src)` 无论是独占一行还是与文字混排都能无损解析与往返序列化。
 */
const ImageParagraphCompat = tiptapCore.Extension.create({
  name: 'mobileImageParagraphCompat',
  priority: 1100,
  markdownTokenName: 'paragraph',
  /** 将包含单个 image 令牌的段落保留为 paragraph 容器包裹行内图片。 */
  parseMarkdown: (token, helpers) => {
    let tokens: tiptapCore.MarkdownToken[] = [];
    if (Array.isArray(token.tokens)) {
      tokens = token.tokens;
    }
    const firstToken = tokens[0];
    if (tokens.length === 1 && firstToken !== undefined && firstToken.type === 'image') {
      return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
    }
    return null as unknown as tiptapCore.MarkdownParseResult;
  },
  /** 对齐内置 Paragraph 序列化逻辑，避免空段落丢空行。 */
  renderMarkdown: (node, helpers, ctx) => {
    let content: tiptapCore.JSONContent[] = [];
    if (Array.isArray(node.content)) {
      content = node.content;
    }
    if (content.length === 0) {
      const prevNode = ctx.previousNode as tiptapCore.JSONContent | undefined;
      let prevLen = 0;
      if (prevNode !== undefined && Array.isArray(prevNode.content)) {
        prevLen = prevNode.content.length;
      }
      if (prevNode !== undefined && prevNode.type === 'paragraph' && prevLen === 0) return '&nbsp;';

      return '';
    }
    return helpers.renderChildren(content);
  },
});

/** 支持响应式图片缩略渲染与 `![alt](src)` Markdown 往返的自定义行内图片节点。 */
export const MobileImageNode = tiptapCore.Node.create<nodeViews.MobileImageNodeOptions>({
  name: 'image',
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,

  /** 注册图片预览回调选项。 */
  addOptions(): nodeViews.MobileImageNodeOptions {
    return {
      onPreviewImage: undefined,
    };
  },

  /** 声明图片节点携带的源地址、替代文案与标题属性。 */
  addAttributes() {
    return {
      src: { default: '' },
      alt: { default: '' },
      title: { default: null },
    };
  },

  /** 解析剪贴板或 HTML 中的 `<img src>` 标签。 */
  parseHTML() {
    return [{ tag: 'img[src]' }];
  },

  /** 序列化为标准 HTML `<img>` 元素。 */
  renderHTML({ HTMLAttributes }) {
    return ['img', tiptapCore.mergeAttributes(HTMLAttributes)];
  },

  /** 绑定触控友好图片节点视图。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(nodeViews.MobileImageNodeView);
  },

  markdownTokenName: 'image',

  /** 将 Marked `image` 令牌解析为图片节点。 */
  parseMarkdown: (token, helpers) => {
    let src = '';
    if (typeof token.href === 'string') {
      src = token.href;
    }
    let alt = '';
    if (typeof token.text === 'string') {
      alt = token.text;
    }
    let title: string | null = null;
    if (typeof token.title === 'string' && token.title.length > 0) {
      title = token.title;
    }
    return helpers.createNode('image', { src, alt, title });
  },

  /** 将图片节点无损序列化回 `![alt](src)` Markdown 文本。 */
  renderMarkdown: (node) => {
    const attrs = node.attrs as { readonly src?: unknown; readonly alt?: unknown } | undefined;
    let src = '';
    let alt = '';
    if (attrs !== undefined) {
      if (typeof attrs.src === 'string') {
        src = attrs.src;
      }
      if (typeof attrs.alt === 'string') {
        alt = attrs.alt;
      }
    }
    return `![${alt}](${src})`;
  },
});

/** 支持文件下载胶囊渲染与 `[📎 name (size)](url)` Markdown 往返的自定义附件节点。 */
export const MobileAttachmentNode = tiptapCore.Node.create({
  name: 'attachment',
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,

  /** 声明附件地址、文件名与大小标签属性。 */
  addAttributes() {
    return {
      href: { default: '' },
      fileName: { default: '附件' },
      sizeLabel: { default: '' },
    };
  },

  /** 解析 HTML 中的附件标记链接。 */
  parseHTML() {
    return [{ tag: 'a[data-mobile-attachment]' }];
  },

  /** 序列化为带附件标记的 HTML 超链接。 */
  renderHTML({ HTMLAttributes }) {
    const attrs = HTMLAttributes as { readonly fileName?: unknown };
    let textLabel = '附件';
    if (typeof attrs.fileName === 'string' && attrs.fileName.trim().length > 0) {
      textLabel = attrs.fileName.trim();
    }
    return [
      'a',
      tiptapCore.mergeAttributes(HTMLAttributes, { 'data-mobile-attachment': '1' }),
      `📎 ${textLabel}`,
    ];
  },

  /** 绑定触控友好附件胶囊节点视图。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(nodeViews.MobileAttachmentNodeView);
  },

  /** 自定义 Marked 行内分词器，优先截获附件链接而不影响普通外部超链接。 */
  markdownTokenizer: {
    name: 'attachment',
    level: 'inline',
    /** 定位下一个不带 `!` 前缀的方括号候选位置。 */
    start(src: string): number {
      return findAttachmentTokenStart(src);
    },
    /** 匹配并拆分附件链接的文件名、尺寸与地址。 */
    tokenize(src: string) {
      const matched = INLINE_LINK_TOKEN_RE.exec(src);
      if (matched === null) return undefined;

      const rawLabel = matched[1];
      const rawHref = matched[2];
      if (rawLabel === undefined || rawHref === undefined) return undefined;

      const parsed = attachmentApi.parseAttachmentLink({
        rawHref,
        labelText: rawLabel,
      });
      if (!parsed.isAttachment) return undefined;

      return {
        type: 'attachment',
        raw: matched[0],
        href: rawHref.trim(),
        fileName: parsed.fileName,
        sizeLabel: parsed.sizeLabel,
      };
    },
  },

  /** 将识别到的附件令牌转换为 TipTap 节点。 */
  parseMarkdown: (token, helpers) => {
    const rec = token as unknown as {
      readonly href?: unknown;
      readonly fileName?: unknown;
      readonly sizeLabel?: unknown;
    };
    let href = '';
    if (typeof rec.href === 'string') {
      href = rec.href;
    }
    let fileName = '附件';
    if (typeof rec.fileName === 'string' && rec.fileName.trim().length > 0) {
      fileName = rec.fileName.trim();
    }
    let sizeLabel = '';
    if (typeof rec.sizeLabel === 'string') {
      sizeLabel = rec.sizeLabel.trim();
    }
    return helpers.createNode('attachment', { href, fileName, sizeLabel });
  },

  /** 将附件节点无损序列化回 `[📎 name (size)](url)` Markdown 文本。 */
  renderMarkdown: (node) => {
    const attrs = node.attrs as {
      readonly href?: unknown;
      readonly fileName?: unknown;
      readonly sizeLabel?: unknown;
    } | undefined;
    let href = '';
    let fileName = '附件';
    let sizeLabel = '';
    if (attrs !== undefined) {
      if (typeof attrs.href === 'string') {
        href = attrs.href.trim();
      }
      if (typeof attrs.fileName === 'string' && attrs.fileName.trim().length > 0) {
        fileName = attrs.fileName.trim();
      }
      if (typeof attrs.sizeLabel === 'string') {
        sizeLabel = attrs.sizeLabel.trim();
      }
    }
    let sizeSuffix = '';
    if (sizeLabel.length > 0) {
      sizeSuffix = ` (${sizeLabel})`;
    }
    return `[📎 ${fileName}${sizeSuffix}](${href})`;
  },
});

/**
 * 组装手机端 TipTap 富文本编辑器完整扩展套件（含 Markdown 双向引擎、图文节点与占位提示）。
 * 调用方：web-mobile/shared/MobileRichTextEditor.tsx。
 * @param input 占位文本与图片预览回调配置。
 * @returns 已配置的 TipTap 扩展数组。
 */
export function buildMobileRichTextExtensions(input: {
  /** 空编辑区中文占位提示文本。 */
  readonly placeholder: string;
  /** 点击编辑器内图片时的预览触发函数。 */
  readonly onPreviewImage: (payload: nodeViews.RichTextImagePreviewPayload) => void;
}): tiptapCore.AnyExtension[] {
  return [
    tiptapStarterKit.StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: { openOnClick: false, autolink: true },
    }),
    ImageParagraphCompat,
    MobileImageNode.configure({
      onPreviewImage: input.onPreviewImage,
    }),
    MobileAttachmentNode,
    tiptapMarkdown.Markdown,
    tiptapExtensions.Placeholder.configure({
      placeholder: input.placeholder,
    }),
  ];
}
