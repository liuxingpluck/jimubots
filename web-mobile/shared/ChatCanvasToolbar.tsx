/**
 * 积木 AI 独立手机端交互画布顶栏工具条与优雅降级代码块组件：
 * 1. ChatCanvasToolbar：适应 390px 窄屏的双行/紧凑控件条，支持缩小、缩放比、放大、居中适应、
 *    画布/源码切换、复制源码、全屏查看与全屏态横屏旋转切换；
 * 2. CanvasFallbackCodeBlock：JSON 协议解析失败时温和降级为普通代码块；
 * 3. 挂载方：web-mobile/shared/ChatCanvasCard.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as canvasTypes from '../types/CanvasTypes.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';

/** 交互画布展示模式（交互图形视图或格式化 JSON 源码视图）。 */
export type CanvasViewMode = 'canvas' | 'source';

/** 画布顶栏工具条组件属性契约。 */
export interface ChatCanvasToolbarProps {
  /** 画布图形类型（mindmap / flowchart）。 */
  readonly kind: canvasTypes.ChatCanvasKind;
  /** 画布展示标题。 */
  readonly title: string;
  /** 节点总数。 */
  readonly nodeCount: number;
  /** 连线总数。 */
  readonly edgeCount: number;
  /** 当前缩放倍率。 */
  readonly scale: number;
  /** 当前视图模式（画布或源码）。 */
  readonly viewMode: CanvasViewMode;
  /** 当前是否处于全屏浮层模式。 */
  readonly isFullscreen: boolean;
  /** 全屏浮层中是否已开启 90° 横屏查看模式。 */
  readonly isRotatedLandscape: boolean;
  /** 源码刚刚复制成功的瞬态标记。 */
  readonly copiedSource: boolean;
  /** 点击缩小按钮回调。 */
  readonly onZoomOut: () => void;
  /** 点击放大按钮回调。 */
  readonly onZoomIn: () => void;
  /** 点击居中适应按钮回调。 */
  readonly onFitView: () => void;
  /** 点击源码复制按钮回调。 */
  readonly onCopySource: () => void;
  /** 点击源码/画布切换按钮回调。 */
  readonly onToggleViewMode: () => void;
  /** 全屏下点击横竖屏切换回调。 */
  readonly onToggleRotate: () => void;
  /** 点击全屏放大或关闭全屏按钮回调。 */
  readonly onToggleFullscreen: () => void;
}

/** 协议解析失败降级代码块组件属性契约。 */
export interface CanvasFallbackCodeBlockProps {
  /** 原始代码块文本。 */
  readonly rawCode: string;
  /** 温和中文降级说明。 */
  readonly reason: string;
}

/**
 * 协议解析失败时的优雅降级代码块（附带温和提示与一键复制按钮）。
 * 挂载方：web-mobile/shared/ChatCanvasCard.tsx。
 * @param props 原始代码块内容与中文降级原因。
 * @returns 降级代码块 JSX 元素。
 */
export function CanvasFallbackCodeBlock(props: CanvasFallbackCodeBlockProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [copied, setCopied] = react.useState<boolean>(false);

  const handleCopy = async (): Promise<void> => {
    const ok = await clipboardUtils.copyTextSafe({ text: props.rawCode });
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
    <div className="jb-canvas-fallback" onClick={(ev) => ev.stopPropagation()}>
      <div className="jb-canvas-fallback__notice">
        <antdIcons.InfoCircleOutlined />
        <span>画布数据未满足完整 JSON 协议（{props.reason}），已自动回退为代码视图。</span>
      </div>
      <div className="jb-pre-wrap">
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
        <pre>
          <code>{props.rawCode}</code>
        </pre>
      </div>
    </div>
  );
}

/**
 * 渲染手机端交互画布与全屏查看共用的轻量触控工具条。
 * 挂载方：web-mobile/shared/ChatCanvasCard.tsx。
 * @param props 类型元信息、缩放数值与各项工具按钮回调。
 * @returns 画布顶栏 header JSX 元素。
 */
export function ChatCanvasToolbar(props: ChatCanvasToolbarProps): react.JSX.Element {
  const scalePercentText = `${String(Math.round(props.scale * 100))}%`;
  let kindBadgeText = '导图';
  let kindBadgeClass = 'jb-canvas-card__badge jb-canvas-card__badge--mindmap';
  let statsText = `${String(props.nodeCount)} 节点`;
  if (props.kind === 'flowchart') {
    kindBadgeText = '流程';
    kindBadgeClass = 'jb-canvas-card__badge jb-canvas-card__badge--flowchart';
    statsText = `${String(props.nodeCount)} 节点·${String(props.edgeCount)} 线`;
  }

  let sourceBtnLabel = '源码';
  let sourceBtnIcon = <antdIcons.CodeOutlined />;
  if (props.viewMode === 'source') {
    sourceBtnLabel = '画布';
    sourceBtnIcon = <antdIcons.ApartmentOutlined />;
  }

  let copyIcon = <antdIcons.CopyOutlined />;
  if (props.copiedSource) {
    copyIcon = <antdIcons.CheckOutlined />;
  }

  let rotateLabel = '横屏';
  if (props.isRotatedLandscape) {
    rotateLabel = '竖屏';
  }

  return (
    <header className="jb-canvas-card__head">
      <div className="jb-canvas-card__meta">
        <span className={kindBadgeClass}>{kindBadgeText}</span>
        <span className="jb-canvas-card__title" title={props.title}>
          {props.title}
        </span>
        <span className="jb-canvas-card__stats">{statsText}</span>
      </div>

      <div className="jb-canvas-card__tools">
        {props.viewMode === 'canvas' && (
          <div className="jb-canvas-card__zoom-group">
            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.MinusOutlined />}
              aria-label="缩小画布"
              onClick={props.onZoomOut}
            />
            <span className="jb-canvas-card__zoom-val">{scalePercentText}</span>
            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.PlusOutlined />}
              aria-label="放大画布"
              onClick={props.onZoomIn}
            />
          </div>
        )}

        {props.viewMode === 'canvas' && (
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.AimOutlined />}
            aria-label="重置居中"
            onClick={props.onFitView}
          >
            居中
          </antd.Button>
        )}

        {props.viewMode === 'source' && (
          <antd.Button
            size="small"
            type="text"
            icon={copyIcon}
            onClick={props.onCopySource}
          >
            复制
          </antd.Button>
        )}

        <antd.Button
          size="small"
          type="text"
          icon={sourceBtnIcon}
          onClick={props.onToggleViewMode}
        >
          {sourceBtnLabel}
        </antd.Button>

        {props.isFullscreen && props.viewMode === 'canvas' && (
          <antd.Button
            size="small"
            type="text"
            icon={<antdIcons.RotateRightOutlined />}
            onClick={props.onToggleRotate}
          >
            {rotateLabel}
          </antd.Button>
        )}

        {!props.isFullscreen && (
          <antd.Button
            size="small"
            type="primary"
            ghost
            className="jb-canvas-card__fs-btn"
            icon={<antdIcons.FullscreenOutlined />}
            onClick={props.onToggleFullscreen}
          >
            全屏
          </antd.Button>
        )}

        {props.isFullscreen && (
          <antd.Button
            size="small"
            type="primary"
            className="jb-canvas-card__fs-btn"
            icon={<antdIcons.CloseOutlined />}
            aria-label="关闭全屏画布"
            onClick={props.onToggleFullscreen}
          >
            关闭
          </antd.Button>
        )}
      </div>
    </header>
  );
}
