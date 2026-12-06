/**
 * 积木 AI 独立手机端触控大图全屏预览灯箱弹层组件：
 * 1. 通过 Portal 挂载到 document.body 顶层，避免被全屏抽屉或滚动容器裁切；
 * 2. 支持单指触控缩放切换（1× / 2×）、原文件下载与背景/关闭按钮/ESC 退出；
 * 3. 挂载方：web-mobile/shared/MarkdownBody.tsx、web-mobile/shared/MobileRichTextEditor.tsx、
 *           web-mobile/shared/MobileComposerAttachments.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import * as reactDom from 'react-dom';

/** 手机端触控大图全屏预览弹层属性契约。 */
export interface MobileImagePreviewModalProps {
  /** 灯箱当前是否打开。 */
  readonly open: boolean;
  /** 已解析前缀与可选令牌的图片展示地址。 */
  readonly imageUrl: string;
  /** 已附加 `?download=1` 的下载链接地址。 */
  readonly downloadUrl: string;
  /** 图片标题或文件名说明文本。 */
  readonly altText: string;
  /** 关闭灯箱弹层回调。 */
  readonly onClose: () => void;
}

/**
 * 渲染手机端触控全屏高清图片预览灯箱弹层。
 * 挂载方：MarkdownBody.tsx、MobileRichTextEditor.tsx、MobileComposerAttachments.tsx。
 * @param props 开关状态、图片地址、下载链接、替代文本与关闭回调。
 * @returns Portal 灯箱 JSX 元素或 null。
 */
export function MobileImagePreviewModal(props: MobileImagePreviewModalProps): react.JSX.Element | null {
  const [zoomed, setZoomed] = react.useState<boolean>(false);

  react.useEffect(() => {
    if (!props.open) {
      setZoomed(false);
      return undefined;
    }

    const handleKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        props.onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [props.open, props.onClose]);

  if (!props.open || props.imageUrl.trim().length === 0 || typeof document === 'undefined') {
    return null;
  }

  let titleText = props.altText.trim();
  if (titleText.length === 0) {
    titleText = '图片预览';
  }

  let downloadHref = props.downloadUrl.trim();
  if (downloadHref.length === 0) {
    downloadHref = props.imageUrl;
  }

  let stageClass = 'jb-m-img-lightbox__stage';
  let imgClass = 'jb-m-img-lightbox__img';
  let zoomLabel = '放大';
  let zoomIcon = <antdIcons.ZoomInOutlined />;
  if (zoomed) {
    stageClass += ' is-zoomed';
    imgClass += ' is-zoomed';
    zoomLabel = '还原';
    zoomIcon = <antdIcons.ZoomOutOutlined />;
  }

  const content = (
    <div
      className="jb-m-img-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${titleText}`}
      onClick={(ev) => {
        ev.stopPropagation();
        props.onClose();
      }}
    >
      <header
        className="jb-m-img-lightbox__head"
        onClick={(ev) => ev.stopPropagation()}
      >
        <span className="jb-m-img-lightbox__title" title={titleText}>
          {titleText}
        </span>

        <div className="jb-m-img-lightbox__actions">
          <button
            type="button"
            className="jb-m-img-lightbox__btn"
            aria-label={zoomLabel}
            onClick={() => setZoomed((prev) => !prev)}
          >
            {zoomIcon}
            <span>{zoomLabel}</span>
          </button>

          <a
            className="jb-m-img-lightbox__btn"
            href={downloadHref}
            download={titleText}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="下载原图"
          >
            <antdIcons.DownloadOutlined />
            <span>下载</span>
          </a>

          <button
            type="button"
            className="jb-m-img-lightbox__close"
            aria-label="关闭预览"
            onClick={props.onClose}
          >
            <antdIcons.CloseOutlined />
          </button>
        </div>
      </header>

      <div className={stageClass}>
        <img
          src={props.imageUrl}
          alt={titleText}
          className={imgClass}
          onClick={(ev) => {
            ev.stopPropagation();
            setZoomed((prev) => !prev);
          }}
        />
      </div>
    </div>
  );

  return reactDom.createPortal(content, document.body);
}
