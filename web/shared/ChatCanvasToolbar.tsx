/**
 * 积木 AI 聊天内嵌交互画布顶栏工具条与优雅降级代码块组件（ChatCanvasToolbar，归属 web/shared/）：
 * 1. ChatCanvasToolbar：展示类型徽章（🧠 思维导图 / 🔀 流程图）、标题、节点统计、缩放控制、
 *    🎯 居中适应、{ } 源码/画布切换、源码复制与醒目的「⤢ 全屏放大 / 退出全屏」按钮；
 * 2. CanvasFallbackCodeBlock：当 JSON 解析失败或结构不合法时优雅降级为带温和提示与复制按钮的代码块；
 * 3. 挂载方：web/shared/ChatCanvasCard.tsx。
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
  /** 当前是否处于全网页放大模式。 */
  readonly isFullscreen: boolean;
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
  /** 点击全屏放大或退出全屏按钮回调。 */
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
 * 协议解析失败时的优雅降级代码块（附带一行温和提示与右上角复制按钮，绝不白屏）。
 * 挂载方：web/shared/ChatCanvasCard.tsx。
 * @param props 原始代码块内容与中文降级原因。
 * @returns 降级代码块 JSX 元素。
 */
export function CanvasFallbackCodeBlock(props: CanvasFallbackCodeBlockProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  /** 是否刚刚复制成功（短暂展示绿色对勾图标）。 */
  const [copied, setCopied] = react.useState<boolean>(false);

  /** 复制原始代码块文本到剪贴板。 */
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
 * 渲染聊天内嵌画布与全网页放大浮层共用的顶栏轻量工具条。
 * 挂载方：web/shared/ChatCanvasCard.tsx。
 * @param props 类型元信息、缩放数值与各项工具按钮回调。
 * @returns 画布顶栏 header JSX 元素。
 */
export function ChatCanvasToolbar(props: ChatCanvasToolbarProps): react.JSX.Element {

  //==========================================================
  //  1. 依据图形类型与视图状态计算徽章文案、统计文案与按钮标签
  //==========================================================
  /** 缩放百分比文案。 */
  const scalePercentText = `${String(Math.round(props.scale * 100))}%`;
  /** 左侧图形类型徽章文案。 */
  let kindBadgeText = '🧠 思维导图';
  /** 左侧图形类型徽章类名。 */
  let kindBadgeClass = 'jb-canvas-card__badge jb-canvas-card__badge--mindmap';
  /** 节点与连线数量统计文案。 */
  let statsText = `${String(props.nodeCount)} 节点`;
  if (props.kind === 'flowchart') {
    kindBadgeText = '🔀 流程图';
    kindBadgeClass = 'jb-canvas-card__badge jb-canvas-card__badge--flowchart';
    statsText = `${String(props.nodeCount)} 节点 · ${String(props.edgeCount)} 连线`;
  }

  /** 源码/画布切换按钮文案。 */
  let sourceBtnLabel = '源码';
  /** 源码/画布切换按钮图标。 */
  let sourceBtnIcon = <antdIcons.CodeOutlined />;
  if (props.viewMode === 'source') {
    sourceBtnLabel = '画布';
    sourceBtnIcon = <antdIcons.ApartmentOutlined />;
  }

  /** 源码复制按钮图标。 */
  let copyIcon = <antdIcons.CopyOutlined />;
  if (props.copiedSource) {
    copyIcon = <antdIcons.CheckOutlined />;
  }

  /** 全屏切换按钮文案。 */
  let fsBtnLabel = '全屏放大';
  /** 全屏切换按钮图标。 */
  let fsBtnIcon = <antdIcons.FullscreenOutlined />;
  /** 全屏切换按钮悬停说明。 */
  let fsTooltip = '一键全网页放大（100vw × 100vh）';
  if (props.isFullscreen) {
    fsBtnLabel = '退出全屏';
    fsBtnIcon = <antdIcons.FullscreenExitOutlined />;
    fsTooltip = '还原到聊天窗口（Esc）';
  }

  //==========================================================
  //  2. 渲染左侧元信息区与右侧缩放、居中、源码切换及全屏操作组
  //==========================================================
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
            <antd.Tooltip title="缩小">
              <antd.Button
                size="small"
                type="text"
                icon={<antdIcons.MinusOutlined />}
                aria-label="缩小画布"
                onClick={props.onZoomOut}
              />
            </antd.Tooltip>
            <span className="jb-canvas-card__zoom-val" title="当前缩放比例">
              {scalePercentText}
            </span>
            <antd.Tooltip title="放大">
              <antd.Button
                size="small"
                type="text"
                icon={<antdIcons.PlusOutlined />}
                aria-label="放大画布"
                onClick={props.onZoomIn}
              />
            </antd.Tooltip>
          </div>
        )}

        {props.viewMode === 'canvas' && (
          <antd.Tooltip title="自动居中适应全部图形">
            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.AimOutlined />}
              onClick={props.onFitView}
            >
              居中适应
            </antd.Button>
          </antd.Tooltip>
        )}

        {props.viewMode === 'source' && (
          <antd.Tooltip title="复制画布 JSON 源码">
            <antd.Button
              size="small"
              type="text"
              icon={copyIcon}
              onClick={props.onCopySource}
            >
              复制
            </antd.Button>
          </antd.Tooltip>
        )}

        <antd.Tooltip title="在交互画布与原始 JSON 源码之间切换">
          <antd.Button
            size="small"
            type="text"
            icon={sourceBtnIcon}
            onClick={props.onToggleViewMode}
          >
            {sourceBtnLabel}
          </antd.Button>
        </antd.Tooltip>

        <antd.Tooltip title={fsTooltip}>
          <antd.Button
            size="small"
            type="primary"
            ghost={!props.isFullscreen}
            className="jb-canvas-card__fs-btn"
            icon={fsBtnIcon}
            onClick={props.onToggleFullscreen}
          >
            {fsBtnLabel}
          </antd.Button>
        </antd.Tooltip>
      </div>
    </header>
  );
}
