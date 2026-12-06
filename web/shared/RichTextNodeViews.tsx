/**
 * 积木 AI TipTap 富文本自定义节点 React NodeView 渲染组件（RichTextNodeViews）：
 * 1. ImageNodeView：在编辑区内直接渲染带鉴权解析的圆角缩略预览图，支持点击放大灯箱与一键删除节点；
 * 2. AttachmentNodeView：在编辑区内渲染紧凑高颜值附件卡片（文件图标 + 文件名 + 大小 + 下载/删除按钮）；
 * 3. 调用方：web/shared/RichTextExtensions.ts。
 */
import * as antdIcons from '@ant-design/icons';
import * as tiptapReact from '@tiptap/react';
import * as react from 'react';
import * as attachmentApi from '../core/AttachmentApi.ts';
import type * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as markdownBody from './MarkdownBody.tsx';

/** 图片节点扩展配置项契约（用于传递编辑器内点击图片触发灯箱的回调）。 */
export interface ImageNodeExtensionOptions {
  /** 点击编辑器内缩略图时打开高清大图灯箱的回调。 */
  readonly onOpenImage?: (target: attachmentLightbox.LightboxImageTarget) => void;
}

/**
 * 安全读取节点属性字符串字段。
 * @param input 节点属性字典、键名与可选默认值。
 * @returns 字符串属性值。
 */
function readNodeStringAttr(input: {
  /** ProseMirror 节点属性字典。 */
  readonly attrs: Record<string, unknown>;
  /** 目标属性键名。 */
  readonly key: string;
  /** 缺失或非字符串时的默认返回值。 */
  readonly fallback: string;
}): string {
  const val = input.attrs[input.key];
  if (typeof val === 'string') return val;

  return input.fallback;
}

/**
 * TipTap 编辑区内的内联图片节点 React NodeView 组件。
 * 调用方：web/shared/RichTextExtensions.ts。
 * @param props TipTap ReactNodeViewProps 注入属性。
 * @returns 可点击放大与移除的图片卡片 JSX 元素。
 */
export function ImageNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const [loadFailed, setLoadFailed] = react.useState<boolean>(false);
  const attrs = props.node.attrs as Record<string, unknown>;
  const rawSrc = readNodeStringAttr({ attrs, key: 'src', fallback: '' }).trim();
  const altText = readNodeStringAttr({ attrs, key: 'alt', fallback: '图片' }).trim();
  const resolvedSrc = attachmentApi.resolveAttachmentHref({ rawUrl: rawSrc, download: false });

  react.useEffect(() => {
    setLoadFailed(false);
  }, [resolvedSrc]);

  let displayAlt = '图片';
  if (altText.length > 0) {
    displayAlt = altText;
  }

  const extOpts = props.extension.options as ImageNodeExtensionOptions | undefined;

  const handleOpenZoom = (): void => {
    if (extOpts !== undefined && extOpts.onOpenImage !== undefined && rawSrc.length > 0) {
      extOpts.onOpenImage({ rawSrc, alt: displayAlt });
    }
  };

  return (
    <tiptapReact.NodeViewWrapper
      as="span"
      className="jb-rt-image-node"
      data-selected={props.selected}
      contentEditable={false}
    >
      {!loadFailed && resolvedSrc.length > 0 && (
        <img
          src={resolvedSrc}
          alt={displayAlt}
          className="jb-rt-image-node__img"
          referrerPolicy="no-referrer"
          onClick={handleOpenZoom}
          onError={() => setLoadFailed(true)}
        />
      )}

      {(loadFailed || resolvedSrc.length === 0) && (
        <span className="jb-rt-image-node__broken">
          <antdIcons.PictureOutlined />
          <span>{displayAlt}</span>
        </span>
      )}

      <span className="jb-rt-image-node__bar">
        <span className="jb-rt-image-node__name" title={displayAlt}>
          {displayAlt}
        </span>
        <span className="jb-rt-image-node__ops">
          {resolvedSrc.length > 0 && (
            <button
              type="button"
              className="jb-rt-node-btn"
              title="放大查看原图"
              aria-label="放大查看图片"
              onClick={handleOpenZoom}
            >
              <antdIcons.ZoomInOutlined />
            </button>
          )}
          <button
            type="button"
            className="jb-rt-node-btn jb-rt-node-btn--del"
            title="移除图片"
            aria-label="移除图片"
            onClick={() => props.deleteNode()}
          >
            <antdIcons.CloseOutlined />
          </button>
        </span>
      </span>
    </tiptapReact.NodeViewWrapper>
  );
}

/**
 * TipTap 编辑区内的通用文件附件胶囊/卡片节点 React NodeView 组件。
 * 调用方：web/shared/RichTextExtensions.ts。
 * @param props TipTap ReactNodeViewProps 注入属性。
 * @returns 可下载与移除的附件卡片 JSX 元素。
 */
export function AttachmentNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const attrs = props.node.attrs as Record<string, unknown>;
  const rawHref = readNodeStringAttr({ attrs, key: 'href', fallback: '' }).trim();
  const fileName = readNodeStringAttr({ attrs, key: 'fileName', fallback: '附件' }).trim();
  const sizeLabel = readNodeStringAttr({ attrs, key: 'sizeLabel', fallback: '' }).trim();

  let displayName = '附件';
  if (fileName.length > 0) {
    displayName = fileName;
  }
  const downloadHref = attachmentApi.resolveAttachmentHref({ rawUrl: rawHref, download: true });

  return (
    <tiptapReact.NodeViewWrapper
      as="span"
      className="jb-rt-attachment-node"
      data-selected={props.selected}
      contentEditable={false}
    >
      <span className="jb-rt-attachment-node__icon" aria-hidden="true">
        {markdownBody.renderFileTypeIcon({ fileName: displayName })}
      </span>

      <span className="jb-rt-attachment-node__name" title={displayName}>
        {displayName}
      </span>

      {sizeLabel.length > 0 && <span className="jb-rt-attachment-node__size">{sizeLabel}</span>}

      {downloadHref.length > 0 && (
        <a
          className="jb-rt-node-btn"
          href={downloadHref}
          download={displayName}
          title="下载附件"
          aria-label={`下载 ${displayName}`}
        >
          <antdIcons.DownloadOutlined />
        </a>
      )}

      <button
        type="button"
        className="jb-rt-node-btn jb-rt-node-btn--del"
        title="移除附件"
        aria-label={`移除 ${displayName}`}
        onClick={() => props.deleteNode()}
      >
        <antdIcons.CloseOutlined />
      </button>
    </tiptapReact.NodeViewWrapper>
  );
}
