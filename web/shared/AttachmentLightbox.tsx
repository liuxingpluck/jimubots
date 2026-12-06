/**
 * 积木 AI 全站通用高清图片灯箱预览组件（AttachmentLightbox）：
 * 1. 基于 React Portal 挂载至 document.body 顶层，彻底摆脱 Virtuoso/抽屉等溢出裁剪容器约束；
 * 2. 支持滚轮与按钮缩放（50% ~ 300%）、重置 100%、复制链接/应用内查看、带鉴权令牌原地下载与 ESC/遮罩点击关闭；
 * 3. 调用方：MarkdownBody.tsx、RichTextEditor.tsx、ChatComposerAttachments.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import * as reactDom from 'react-dom';
import * as attachmentApi from '../core/AttachmentApi.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';

/** 缩放倍率步进增量（每次 25%）。 */
const ZOOM_STEP = 0.25;

/** 最小允许缩放倍率（50%）。 */
const MIN_ZOOM = 0.5;

/** 最大允许缩放倍率（300%）。 */
const MAX_ZOOM = 3.0;

/** 灯箱待展示的单个图片目标结构。 */
export interface LightboxImageTarget {
  /** 原始图片地址（./api/attachments/... 或外部图床 URL）。 */
  readonly rawSrc: string;
  /** 图片替代描述或文件名。 */
  readonly alt: string;
}

/** 高清图片灯箱组件属性契约。 */
export interface AttachmentLightboxProps {
  /** 当前打开预览的图片目标（为 undefined 时不渲染）。 */
  readonly target: LightboxImageTarget | undefined;
  /** 关闭灯箱回调。 */
  readonly onClose: () => void;
}

/**
 * 渲染全屏高清图片灯箱预览浮层（支持缩放、下载、新窗口与 ESC 关闭）。
 * 调用方：MarkdownBody.tsx、RichTextEditor.tsx、ChatComposerAttachments.tsx。
 * @param props 当前图片目标与关闭回调。
 * @returns Portal 挂载的全屏灯箱元素或 null。
 */
export function AttachmentLightbox(props: AttachmentLightboxProps): react.ReactPortal | null {
  /** 当前图片缩放倍率（1 表示 100% 原始适配视口）。 */
  const [zoom, setZoom] = react.useState<number>(1);
  /** 图片地址是否已复制成功。 */
  const [copiedUrl, setCopiedUrl] = react.useState<boolean>(false);
  const target = props.target;
  const onClose = props.onClose;

  //==========================================================
  //  1. 切换目标图片时复位缩放比例并绑定 ESC 快捷键关闭
  //==========================================================
  react.useEffect(() => {
    setZoom(1);
    setCopiedUrl(false);
  }, [target]);

  react.useEffect(() => {
    if (target === undefined || typeof window === 'undefined') return undefined;

    const handleKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [target, onClose]);

  if (target === undefined || typeof document === 'undefined') return null;

  //==========================================================
  //  2. 解析直览与带下载标记的鉴权地址并计算缩放控制动作
  //==========================================================
  const viewHref = attachmentApi.resolveAttachmentHref({ rawUrl: target.rawSrc, download: false });
  const downloadHref = attachmentApi.resolveAttachmentHref({ rawUrl: target.rawSrc, download: true });
  let titleText = '图片预览';
  if (target.alt.trim().length > 0) {
    titleText = target.alt.trim();
  }

  const handleZoomIn = (): void => {
    setZoom((prev) => Math.min(MAX_ZOOM, Number((prev + ZOOM_STEP).toFixed(2))));
  };

  const handleZoomOut = (): void => {
    setZoom((prev) => Math.max(MIN_ZOOM, Number((prev - ZOOM_STEP).toFixed(2))));
  };

  const handleResetZoom = (): void => {
    setZoom(1);
  };

  const handleWheel = (ev: react.WheelEvent<HTMLDivElement>): void => {
    if (ev.deltaY < 0) {
      handleZoomIn();
      return;
    }
    if (ev.deltaY > 0) {
      handleZoomOut();
    }
  };

  const zoomPercent = `${String(Math.round(zoom * 100))}%`;

  let copyIcon = <antdIcons.CopyOutlined />;
  let copyTitle = '复制图片地址';
  if (copiedUrl) {
    copyIcon = <antdIcons.CheckOutlined />;
    copyTitle = '已复制图片地址';
  }

  const handleCopyUrl = (): void => {
    void clipboardUtils.copyTextSafe({ text: viewHref }).then((ok) => {
      if (!ok) return;

      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1500);
    });
  };

  //==========================================================
  //  3. 通过 Portal 在顶层渲染高对比度工具栏与可缩放高清大图画布
  //==========================================================
  return reactDom.createPortal(
    <div
      className="jb-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${titleText}`}
      onClick={(ev) => {
        ev.stopPropagation();
        onClose();
      }}
      onWheel={handleWheel}
    >
      <div className="jb-lightbox-bar" onClick={(ev) => ev.stopPropagation()}>
        <span className="jb-lightbox-bar__title" title={titleText}>
          {titleText}
        </span>

        <div className="jb-lightbox-bar__tools">
          <button
            type="button"
            className="jb-lightbox-btn"
            title="缩小 (滚轮向下)"
            aria-label="缩小图片"
            disabled={zoom <= MIN_ZOOM}
            onClick={handleZoomOut}
          >
            <antdIcons.ZoomOutOutlined />
          </button>

          <button
            type="button"
            className="jb-lightbox-btn jb-lightbox-btn--text"
            title="恢复 100%"
            aria-label="恢复原始缩放"
            onClick={handleResetZoom}
          >
            {zoomPercent}
          </button>

          <button
            type="button"
            className="jb-lightbox-btn"
            title="放大 (滚轮向上)"
            aria-label="放大图片"
            disabled={zoom >= MAX_ZOOM}
            onClick={handleZoomIn}
          >
            <antdIcons.ZoomInOutlined />
          </button>

          <button
            type="button"
            className="jb-lightbox-btn"
            title={copyTitle}
            aria-label="复制图片地址"
            onClick={handleCopyUrl}
          >
            {copyIcon}
          </button>

          <a
            className="jb-lightbox-btn"
            href={downloadHref}
            download={titleText}
            title="下载图片到本地"
            aria-label="下载图片"
          >
            <antdIcons.DownloadOutlined />
          </a>

          <button
            type="button"
            className="jb-lightbox-btn jb-lightbox-btn--close"
            title="关闭预览 (ESC)"
            aria-label="关闭预览"
            onClick={onClose}
          >
            <antdIcons.CloseOutlined />
          </button>
        </div>
      </div>

      <div className="jb-lightbox-stage" onClick={(ev) => ev.stopPropagation()}>
        <img
          src={viewHref}
          alt={titleText}
          className="jb-lightbox-stage__img"
          style={{ transform: `scale(${String(zoom)})` }}
          referrerPolicy="no-referrer"
        />
      </div>
    </div>,
    document.body,
  );
}
