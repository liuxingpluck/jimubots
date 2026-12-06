/**
 * 积木 AI TipTap 3 富文本扩展集与 Markdown 双向往返适配器（RichTextExtensions）：
 * 1. 定义自定义 ImageNode（支持内联预览、点击放大灯箱与 `![alt](src)` 双向无损往返）；
 * 2. 定义自定义 AttachmentNode（支持附件卡片渲染与 `[📎 name (size)](url)` 双向无损往返）；
 * 3. 兼容 @tiptap/markdown v3.32.3 真实导出与优先级路由（通过 ParagraphMarkdownBridge 修复单图段落）；
 * 4. 调用方：web/shared/RichTextEditor.tsx。
 */
import * as tiptapCore from '@tiptap/core';
import * as tiptapExtensions from '@tiptap/extensions';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapReact from '@tiptap/react';
import * as starterKit from '@tiptap/starter-kit';
import type * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as markdownBody from './MarkdownBody.tsx';
import * as nodeViews from './RichTextNodeViews.tsx';

/** 匹配站内附件接口链接语法 `[文本](./api/attachments/...)` 的正则。 */
const ATTACHMENT_API_MD_RE = /^\[([^\]]+)\]\(((?:\.\/|\/)api\/attachments\/[^)\s]+)\)/u;

/** 匹配带曲别针前缀附件链接 `[📎 文件名](url)` 的正则。 */
const ATTACHMENT_ICON_MD_RE = /^\[(📎\s+[^\]]+)\]\(([^)\s]+)\)/u;

/**
 * 清洗 Markdown 方括号与圆括号中的特殊换行与空白。
 * @param input 原始属性文本参数。
 * @returns 单行安全字符串。
 */
function readAttrString(input: {
  /** 节点 attrs 对象。 */
  readonly attrs: Record<string, unknown> | undefined;
  /** 目标键名。 */
  readonly key: string;
}): string {
  if (input.attrs === undefined) return '';

  const raw = input.attrs[input.key];
  if (typeof raw === 'string') return raw;

  return '';
}

/**
 * 自定义内联图片原子节点（ImageNode）：
 * 1. 支持在编辑区显示带 Bearer 鉴权的响应式缩略预览与点击灯箱放大；
 * 2. 与 @tiptap/markdown v3.32.3 `![alt](src)` 语法完全无损往返。
 */
export const ImageNode = tiptapCore.Node.create<nodeViews.ImageNodeExtensionOptions>({
  name: 'image',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  draggable: true,

  /** 声明默认可配置灯箱回调项。 */
  addOptions() {
    return {
      onOpenImage: undefined,
    };
  },

  /** 声明图片节点属性契约。 */
  addAttributes() {
    return {
      src: { default: '' },
      alt: { default: '' },
      title: { default: null },
    };
  },

  /** 解析粘贴或剪贴板中的 HTML img 标签。 */
  parseHTML() {
    return [{ tag: 'img[src]' }];
  },

  /** 序列化为标准 HTML img 元素。 */
  renderHTML({ HTMLAttributes }) {
    return ['img', tiptapCore.mergeAttributes(HTMLAttributes)];
  },

  /** 挂载 React NodeView 在编辑器中呈现缩略预览与放大/删除按钮。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(nodeViews.ImageNodeView);
  },

  markdownTokenName: 'image',

  /** 将 Marked image token 转换为 TipTap ImageNode JSON。 */
  parseMarkdown(token, helpers) {
    const tokenRec = token as Record<string, unknown>;
    let src = '';
    if (typeof tokenRec.href === 'string') {
      src = tokenRec.href.trim();
    }
    let alt = '';
    if (typeof tokenRec.text === 'string') {
      alt = tokenRec.text;
    }
    let title: string | null = null;
    if (typeof tokenRec.title === 'string' && tokenRec.title.length > 0) {
      title = tokenRec.title;
    }
    return helpers.createNode('image', { src, alt, title });
  },

  /** 将 ImageNode 序列化回标准 Markdown 图片语法。 */
  renderMarkdown(node) {
    const attrs = node.attrs as Record<string, unknown> | undefined;
    const alt = readAttrString({ attrs, key: 'alt' });
    const src = readAttrString({ attrs, key: 'src' });
    const title = readAttrString({ attrs, key: 'title' });
    if (title.length > 0) return `![${alt}](${src} "${title}")`;

    return `![${alt}](${src})`;
  },
});

/**
 * 自定义内联通用文件附件节点（AttachmentNode）：
 * 1. 编辑区以精致可下载/可移除附件胶囊卡片展示；
 * 2. 通过自定义 Marked inline tokenizer 精确捕获 `[📎 文件名 (大小)](url)` 及站内附件链接，
 *    并绝不抢占 `![alt](url)` 图片语法。
 */
export const AttachmentNode = tiptapCore.Node.create({
  name: 'attachment',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  draggable: true,

  /** 声明附件链接、文件名与体积属性契约。 */
  addAttributes() {
    return {
      href: { default: '' },
      fileName: { default: '附件' },
      sizeLabel: { default: '' },
    };
  },

  /** 解析带 data-jb-attachment 标记的锚点 HTML。 */
  parseHTML() {
    return [{ tag: 'a[data-jb-attachment]' }];
  },

  /** 序列化为标准可点击附件锚点标签。 */
  renderHTML({ HTMLAttributes }) {
    const attrs = HTMLAttributes as Record<string, unknown>;
    const fileName = readAttrString({ attrs, key: 'fileName' });
    let labelText = '附件';
    if (fileName.length > 0) {
      labelText = fileName;
    }
    return ['a', tiptapCore.mergeAttributes(HTMLAttributes, { 'data-jb-attachment': '1' }), labelText];
  },

  /** 挂载 React NodeView 在编辑器中呈现文件类型图标、体积、下载与移除操作。 */
  addNodeView() {
    return tiptapReact.ReactNodeViewRenderer(nodeViews.AttachmentNodeView);
  },

  markdownTokenName: 'attachment',

  /** 注册自定义行内 Marked Tokenizer，精准识别站内附件与 `📎 ` 前缀链接并跳过 `![...]` 图片。 */
  markdownTokenizer: {
    name: 'attachment',
    level: 'inline',

    /** 查找首个非图片起头的附件链接起点索引。 */
    start(src: string): number {
      let pos = src.indexOf('[');
      while (pos >= 0) {
        const precededByBang = pos > 0 && src[pos - 1] === '!';
        if (!precededByBang) {
          const slice = src.slice(pos);
          if (ATTACHMENT_API_MD_RE.test(slice) || ATTACHMENT_ICON_MD_RE.test(slice)) return pos;
        }
        pos = src.indexOf('[', pos + 1);
      }
      return -1;
    },

    /** 从当前字符串头部抽取附件链接 token。 */
    tokenize(src: string) {
      let matched = ATTACHMENT_API_MD_RE.exec(src);
      if (matched === null) {
        matched = ATTACHMENT_ICON_MD_RE.exec(src);
      }
      if (matched === null) return undefined;

      const labelText = matched[1];
      const hrefText = matched[2];
      if (labelText === undefined || hrefText === undefined) return undefined;

      return {
        type: 'attachment',
        raw: matched[0],
        text: labelText,
        href: hrefText,
        tokens: [],
      };
    },
  },

  /** 将附件 Markdown token 解析为 TipTap AttachmentNode 节点。 */
  parseMarkdown(token, helpers) {
    const tokenRec = token as Record<string, unknown>;
    let rawLabel = '';
    if (typeof tokenRec.text === 'string') {
      rawLabel = tokenRec.text;
    }
    let href = '';
    if (typeof tokenRec.href === 'string') {
      href = tokenRec.href.trim();
    }
    const meta = markdownBody.parseAttachmentLinkMeta({ labelText: rawLabel, href });
    return helpers.createNode('attachment', {
      href,
      fileName: meta.fileName,
      sizeLabel: meta.sizeLabel,
    });
  },

  /** 将 AttachmentNode 序列化回 `[📎 文件名 (大小)](url)` 标准 Markdown 语法。 */
  renderMarkdown(node) {
    const attrs = node.attrs as Record<string, unknown> | undefined;
    const rawName = readAttrString({ attrs, key: 'fileName' }).trim();
    const sizeLabel = readAttrString({ attrs, key: 'sizeLabel' }).trim();
    const href = readAttrString({ attrs, key: 'href' }).trim();

    let fileName = '附件';
    if (rawName.length > 0) {
      fileName = rawName;
    }
    let label = `📎 ${fileName}`;
    if (sizeLabel.length > 0) {
      label = `📎 ${fileName} (${sizeLabel})`;
    }
    return `[${label}](${href})`;
  },
});

/**
 * 段落 Markdown 桥接扩展：
 * 保持单图段落 `![alt](src)` 仍包裹在 paragraph 内以匹配内联 ImageNode 的 Schema 约束，
 * 并完整保留空段落 `&nbsp;` 与普通段落子节点的 Markdown 序列化输出。
 */
const ParagraphMarkdownBridge = tiptapCore.Extension.create({
  name: 'paragraphImageMarkdown',
  priority: 1050,
  markdownTokenName: 'paragraph',

  /** 拦截仅包含单张图片的段落 token 并按行内节点包裹为 paragraph。 */
  parseMarkdown(token, helpers) {
    const tokens = token.tokens;
    if (tokens === undefined || tokens.length !== 1) return [];

    const first = tokens[0];
    if (first === undefined || first.type !== 'image') return [];

    return helpers.createNode('paragraph', undefined, helpers.parseInline(tokens));
  },

  /** 完整兼容 StarterKit Paragraph 的 Markdown 序列化规则。 */
  renderMarkdown(node, helpers, ctx) {
    const content = node.content;
    if (!Array.isArray(content) || content.length === 0) {
      const prev = ctx.previousNode;
      if (
        prev !== undefined
        && prev !== null
        && prev.type === 'paragraph'
        && (!Array.isArray(prev.content) || prev.content.length === 0)
      ) {
        return '&nbsp;';
      }
      return '';
    }
    return helpers.renderChildren(content);
  },
});

/**
 * 组装 TipTap 富文本编辑器完整扩展数组（StarterKit + Placeholder + Markdown + ImageNode + AttachmentNode）。
 * 调用方：web/shared/RichTextEditor.tsx。
 * @param input 占位符文本与点击图片灯箱预览回调配置。
 * @returns TipTap Extensions 数组。
 */
export function buildRichTextExtensions(input: {
  /** 空编辑器占位提示文本。 */
  readonly placeholder: string;
  /** 点击编辑器内图片触发灯箱大图的回调。 */
  readonly onOpenImage: (target: attachmentLightbox.LightboxImageTarget) => void;
}): tiptapCore.Extensions {
  return [
    starterKit.StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: { openOnClick: false, autolink: true },
    }),
    tiptapExtensions.Placeholder.configure({
      placeholder: input.placeholder,
    }),
    tiptapMarkdown.Markdown,
    ParagraphMarkdownBridge,
    ImageNode.configure({
      onOpenImage: input.onOpenImage,
    }),
    AttachmentNode,
  ];
}
