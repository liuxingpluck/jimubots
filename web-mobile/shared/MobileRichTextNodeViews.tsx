/**
 * 积木 AI 独立手机端 TipTap 富文本内嵌节点视图组件（ImageNodeView & AttachmentNodeView）：
 * 1. MobileImageNodeView：解析 `/m/` 与 `/s8/m/` 路径及 Bearer 令牌，支持点击放大灯箱预览与一键移除；
 * 2. MobileAttachmentNodeView：展示文件图标、文件名与尺寸胶囊，支持下载与一键移除；
 * 3. 挂载方：web-mobile/shared/MobileRichTextExtensions.ts。
 */
import * as antdIcons from '@ant-design/icons';
import * as tiptapReact from '@tiptap/react';
import * as react from 'react';
import * as attachmentApi from '../core/AttachmentApi.ts';

/** 富文本编辑器内点击图片触发大图预览时的载荷结构。 */
export interface RichTextImagePreviewPayload {
  /** 已解析前缀与令牌的可显示图片地址。 */
  readonly src: string;
  /** 已附加 `?download=1` 的下载链接地址。 */
  readonly downloadHref: string;
  /** 图片标题或替代文件名。 */
  readonly alt: string;
}

/** 自定义图片节点配置选项接口。 */
export interface MobileImageNodeOptions {
  /** 用户在编辑器中点击图片缩略图时的预览回调。 */
  readonly onPreviewImage?: (payload: RichTextImagePreviewPayload) => void;
}

/**
 * TipTap 编辑器内嵌图片节点视图（兼容 `/m/`、`/s8/m/` 路径与 Bearer 令牌，带点触预览与删除）。
 * 挂载方：web-mobile/shared/MobileRichTextExtensions.ts。
 * @param props TipTap ReactNodeView 属性对象。
 * @returns 行内图片节点视图元素。
 */
export function MobileImageNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const [broken, setBroken] = react.useState<boolean>(false);

  const attrs = props.node.attrs as {
    readonly src?: unknown;
    readonly alt?: unknown;
  };
  let rawSrc = '';
  if (typeof attrs.src === 'string') {
    rawSrc = attrs.src.trim();
  }
  let altText = '图片';
  if (typeof attrs.alt === 'string' && attrs.alt.trim().length > 0) {
    altText = attrs.alt.trim();
  }

  const resolvedSrc = attachmentApi.resolveMobileAttachmentHref({ rawUrl: rawSrc });
  const downloadHref = attachmentApi.resolveMobileAttachmentHref({ rawUrl: rawSrc, download: true });

  react.useEffect(() => {
    setBroken(false);
  }, [resolvedSrc]);

  const extOptions = props.extension.options as MobileImageNodeOptions;
  let wrapperClass = 'jb-m-rte-node-img';
  if (props.selected) {
    wrapperClass += ' is-selected';
  }

  const handleOpenPreview = (ev: react.MouseEvent): void => {
    ev.preventDefault();
    ev.stopPropagation();
    if (resolvedSrc.length === 0 || extOptions.onPreviewImage === undefined) return;

    extOptions.onPreviewImage({
      src: resolvedSrc,
      downloadHref,
      alt: altText,
    });
  };

  return (
    <tiptapReact.NodeViewWrapper as="span" className={wrapperClass}>
      <span className="jb-m-rte-node-img__box" contentEditable={false}>
        {!broken && resolvedSrc.length > 0 && (
          <button
            type="button"
            className="jb-m-rte-node-img__preview"
            aria-label={`预览图片：${altText}`}
            onClick={handleOpenPreview}
          >
            <img src={resolvedSrc} alt={altText} onError={() => setBroken(true)} />
          </button>
        )}

        {(broken || resolvedSrc.length === 0) && (
          <span className="jb-m-rte-node-img__fallback">
            <antdIcons.PictureOutlined />
            <span>{altText}</span>
          </span>
        )}

        {props.editor.isEditable && (
          <button
            type="button"
            className="jb-m-rte-node-img__del"
            aria-label="移除图片"
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              props.deleteNode();
            }}
          >
            <antdIcons.CloseOutlined />
          </button>
        )}
      </span>
    </tiptapReact.NodeViewWrapper>
  );
}

/**
 * TipTap 编辑器内嵌附件下载胶囊节点视图（显示文件图标、文件名、大小及一键移除按钮）。
 * 挂载方：web-mobile/shared/MobileRichTextExtensions.ts。
 * @param props TipTap ReactNodeView 属性对象。
 * @returns 行内附件胶囊视图元素。
 */
export function MobileAttachmentNodeView(props: tiptapReact.ReactNodeViewProps): react.JSX.Element {
  const attrs = props.node.attrs as {
    readonly href?: unknown;
    readonly fileName?: unknown;
    readonly sizeLabel?: unknown;
  };
  let rawHref = '';
  if (typeof attrs.href === 'string') {
    rawHref = attrs.href.trim();
  }
  let fileName = '附件';
  if (typeof attrs.fileName === 'string' && attrs.fileName.trim().length > 0) {
    fileName = attrs.fileName.trim();
  }
  let sizeLabel = '';
  if (typeof attrs.sizeLabel === 'string') {
    sizeLabel = attrs.sizeLabel.trim();
  }

  const downloadHref = attachmentApi.resolveMobileAttachmentHref({
    rawUrl: rawHref,
    download: true,
  });

  let wrapperClass = 'jb-m-rte-node-attach';
  if (props.selected) {
    wrapperClass += ' is-selected';
  }

  return (
    <tiptapReact.NodeViewWrapper as="span" className={wrapperClass}>
      <span className="jb-m-rte-node-attach__pill" contentEditable={false}>
        <a
          className="jb-m-rte-node-attach__link"
          href={downloadHref}
          download={fileName}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(ev) => ev.stopPropagation()}
        >
          <antdIcons.PaperClipOutlined />
          <span className="jb-m-rte-node-attach__name">{fileName}</span>
          {sizeLabel.length > 0 && (
            <span className="jb-m-rte-node-attach__size">({sizeLabel})</span>
          )}
        </a>

        {props.editor.isEditable && (
          <button
            type="button"
            className="jb-m-rte-node-attach__del"
            aria-label="移除附件"
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              props.deleteNode();
            }}
          >
            <antdIcons.CloseOutlined />
          </button>
        )}
      </span>
    </tiptapReact.NodeViewWrapper>
  );
}
