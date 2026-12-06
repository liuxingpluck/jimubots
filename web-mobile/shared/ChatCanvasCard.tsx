/**
 * 积木 AI 独立手机端聊天内嵌触控交互画布组件：
 * 1. 内嵌聊天气泡时 100% 宽度、高度在 260px ~ 42vh 之间自适应，首帧自动居中 fitView；
 * 2. 支持单指拖拽平移（touch-action: none）、双指捏合缩放（Pinch-to-Zoom）、
 *    -/+ 按钮缩放、居中复位、源码/画布切换与一键复制 JSON；
 * 3. 支持全屏 Portal 浮层，内置竖屏/横屏 90° 旋转查看切换与顶部关闭 × 按钮（同步映射触控坐标）；
 * 4. 挂载方：web-mobile/shared/MarkdownBody.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactDom from 'react-dom';
import type * as canvasTypes from '../types/CanvasTypes.ts';
import * as clipboardUtils from '../utils/ClipboardUtils.ts';
import * as canvasLayout from './ChatCanvasLayout.ts';
import * as parser from './ChatCanvasParser.ts';
import * as canvasSvg from './ChatCanvasSvg.tsx';
import * as canvasToolbar from './ChatCanvasToolbar.tsx';

/** 按钮单步放大与缩小系数、滚轮缩放系数及默认卡片测量尺寸。 */
const ZOOM_IN_STEP_FACTOR = 1.2;
const ZOOM_OUT_STEP_FACTOR = 0.84;
const WHEEL_ZOOM_IN_FACTOR = 1.12;
const WHEEL_ZOOM_OUT_FACTOR = 0.89;
const DEFAULT_MOBILE_CARD_WIDTH = 330;
const DEFAULT_WINDOW_HEIGHT = 844;
const DRAG_CLICK_GUARD_THRESHOLD_PX = 4;

/** 聊天内嵌交互画布组件属性契约。 */
export interface ChatCanvasCardProps {
  /** Markdown 围栏代码块内提取到的原始 JSON 字符串。 */
  readonly rawCode: string;
  /** Markdown 围栏代码块语言标识（jimu-canvas / mindmap / flowchart）。 */
  readonly lang: string;
}

/** 二维局部坐标点。 */
interface LocalPoint {
  readonly x: number; /** 局部横坐标。 */
  readonly y: number; /** 局部纵坐标。 */
}

/**
 * 安全读取当前浏览器窗口像素高度。
 * @returns 窗口视口高度像素值。
 */
function readWindowHeight(): number {
  if (typeof window === 'undefined' || !Number.isFinite(window.innerHeight)) {
    return DEFAULT_WINDOW_HEIGHT;
  }
  return window.innerHeight;
}

/**
 * 尝试将原始 JSON 源码美化为 2 空格缩进文本供「源码」视图阅读与复制。
 * @param rawCode 原始代码块文本。
 * @returns 格式化后的 JSON 字符串或原文本。
 */
function formatCanvasSourceJson(rawCode: string): string {
  try {
    const parsed: unknown = JSON.parse(rawCode);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return rawCode;
  }
}

/**
 * 将屏幕 clientX/clientY 坐标映射为视口元素内部局部坐标（支持全屏横屏 90° 顺时针旋转）。
 * @param input 视口 DOM 元素、屏幕坐标及是否处于顺时针 90° 横屏态。
 * @returns 局部坐标系点坐标。
 */
function mapClientToViewportLocal(input: {
  /** 画布视口容器 DOM。 */
  readonly el: HTMLDivElement;
  /** 屏幕 clientX。 */
  readonly clientX: number;
  /** 屏幕 clientY。 */
  readonly clientY: number;
  /** 是否开启 90° 顺时针横屏旋转。 */
  readonly rotated: boolean;
}): LocalPoint {
  const rect = input.el.getBoundingClientRect();
  if (!input.rotated) {
    return {
      x: input.clientX - rect.left,
      y: input.clientY - rect.top,
    };
  }
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  return {
    x: input.el.clientWidth / 2 + (input.clientY - centerY),
    y: input.el.clientHeight / 2 - (input.clientX - centerX),
  };
}

/**
 * 渲染手机端聊天内嵌触控交互画布卡片（自动居中、单指平移、双指捏合、横竖全屏旋转）。
 * 挂载方：web-mobile/shared/MarkdownBody.tsx。
 * @param props 围栏代码块原文与语言标识。
 * @returns 交互画布卡片或优雅降级代码块 JSX 元素。
 */
export function ChatCanvasCard(props: ChatCanvasCardProps): react.JSX.Element {
  const parseResult = react.useMemo(() => {
    return parser.parseChatCanvasSpec({ rawCode: props.rawCode, lang: props.lang });
  }, [props.rawCode, props.lang]);

  if (!parseResult.ok) {
    return <canvasToolbar.CanvasFallbackCodeBlock rawCode={props.rawCode} reason={parseResult.reason} />;
  }

  return <MobileCanvasInteractiveBody spec={parseResult.spec} rawCode={props.rawCode} />;
}

/**
 * 已校验画布协议的手机端触控交互主体（单指拖拽 + 双指捏合 + 全屏横竖屏旋转）。
 * @param props 已校验协议对象与原始 JSON 源码文本。
 * @returns 交互画布主体 JSX 元素。
 */
function MobileCanvasInteractiveBody(props: {
  /** 已通过校验的思维导图或流程图协议对象。 */
  readonly spec: canvasTypes.ChatCanvasSpec;
  /** 原始 JSON 字符串。 */
  readonly rawCode: string;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 计算纯函数排版结果、格式化源码与交互视口状态
  //==========================================================
  const layout = react.useMemo(() => {
    return canvasLayout.computeChatCanvasLayout({ spec: props.spec });
  }, [props.spec]);

  const formattedSource = react.useMemo(() => {
    return formatCanvasSourceJson(props.rawCode);
  }, [props.rawCode]);

  const [viewMode, setViewMode] = react.useState<canvasToolbar.CanvasViewMode>('canvas');
  const [isFullscreen, setIsFullscreen] = react.useState<boolean>(false);
  const [isRotatedLandscape, setIsRotatedLandscape] = react.useState<boolean>(false);
  const [copiedSource, setCopiedSource] = react.useState<boolean>(false);
  const [isPanning, setIsPanning] = react.useState<boolean>(false);
  const [inlineCardWidth, setInlineCardWidth] = react.useState<number>(DEFAULT_MOBILE_CARD_WIDTH);
  const [windowHeight, setWindowHeight] = react.useState<number>(readWindowHeight);
  const [viewportBoxSize, setViewportBoxSize] = react.useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [viewport, setViewport] = react.useState<canvasTypes.CanvasViewportState>({ x: 0, y: 0, scale: 1 });

  const inlineCardRef = react.useRef<HTMLDivElement | null>(null);
  const viewportRef = react.useRef<HTMLDivElement | null>(null);
  const viewportStateRef = react.useRef<canvasTypes.CanvasViewportState>(viewport);
  viewportStateRef.current = viewport;
  const userAdjustedRef = react.useRef<boolean>(false);

  /** 当前活跃触控/鼠标指针集合（键为 pointerId，值为屏幕坐标）。 */
  const activePointersRef = react.useRef<Map<number, LocalPoint>>(new Map());
  /** 最近一次单指平移坐标镜像。 */
  const lastSingleLocalRef = react.useRef<LocalPoint | null>(null);
  /** 最近一次双指捏合距离与中心坐标镜像。 */
  const lastPinchRef = react.useRef<{
    readonly dist: number;
    readonly mid: LocalPoint;
  } | null>(null);
  /** 当前是否发生了超出阈值的有效移动（避免误触外层菜单）。 */
  const movedRef = react.useRef<boolean>(false);

  //==========================================================
  //  2. 监听视口宽高、卡片尺寸与自动居中 fitView
  //==========================================================
  react.useEffect(() => {
    const handleWinResize = (): void => setWindowHeight(readWindowHeight());
    window.addEventListener('resize', handleWinResize);
    return () => window.removeEventListener('resize', handleWinResize);
  }, []);

  react.useEffect(() => {
    const cardEl = inlineCardRef.current;
    if (cardEl === null) return undefined;

    const measureCard = (): void => {
      if (cardEl.clientWidth > 0) {
        setInlineCardWidth(cardEl.clientWidth);
      }
    };
    measureCard();
    const observer = new ResizeObserver(measureCard);
    observer.observe(cardEl);
    return () => observer.disconnect();
  }, []);

  react.useEffect(() => {
    userAdjustedRef.current = false;
  }, [props.rawCode, isFullscreen, isRotatedLandscape, viewMode]);

  react.useEffect(() => {
    if (!isFullscreen) {
      setIsRotatedLandscape(false);
    }
  }, [isFullscreen]);

  react.useEffect(() => {
    if (viewMode !== 'canvas') return undefined;

    const el = viewportRef.current;
    if (el === null) return undefined;

    const measureViewport = (): void => {
      const nextW = el.clientWidth;
      const nextH = el.clientHeight;
      if (nextW > 0 && nextH > 0) {
        setViewportBoxSize({ width: nextW, height: nextH });
      }
    };
    measureViewport();
    const observer = new ResizeObserver(measureViewport);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isFullscreen, isRotatedLandscape, viewMode]);

  react.useEffect(() => {
    if (viewMode !== 'canvas') return;
    if (viewportBoxSize.width <= 0 || viewportBoxSize.height <= 0) return;
    if (userAdjustedRef.current) return;

    const fitted = canvasLayout.computeCanvasFitViewport({
      bounds: layout.bounds,
      containerWidth: viewportBoxSize.width,
      containerHeight: viewportBoxSize.height,
      isFullscreen,
    });
    setViewport(fitted);
  }, [layout.bounds, viewportBoxSize, isFullscreen, viewMode]);

  //==========================================================
  //  3. 锚点缩放、滚轮支持与 Esc 关闭全屏弹层
  //==========================================================
  const zoomAtAnchor = react.useCallback(
    (input: {
      readonly factor: number;
      readonly anchorX: number;
      readonly anchorY: number;
    }): void => {
      userAdjustedRef.current = true;
      const prev = viewportStateRef.current;
      const nextScale = canvasLayout.clampCanvasScale({ value: prev.scale * input.factor });
      if (nextScale === prev.scale) return;

      const ratio = nextScale / prev.scale;
      const nextX = Math.round(input.anchorX - (input.anchorX - prev.x) * ratio);
      const nextY = Math.round(input.anchorY - (input.anchorY - prev.y) * ratio);
      setViewport({ x: nextX, y: nextY, scale: nextScale });
    },
    [],
  );

  react.useEffect(() => {
    if (viewMode !== 'canvas') return undefined;

    const el = viewportRef.current;
    if (el === null) return undefined;

    const handleWheel = (ev: WheelEvent): void => {
      if (!isFullscreen && !ev.ctrlKey && !ev.metaKey) return;

      ev.preventDefault();
      ev.stopPropagation();
      let factor = WHEEL_ZOOM_OUT_FACTOR;
      if (ev.deltaY < 0) {
        factor = WHEEL_ZOOM_IN_FACTOR;
      }
      const local = mapClientToViewportLocal({
        el,
        clientX: ev.clientX,
        clientY: ev.clientY,
        rotated: isFullscreen && isRotatedLandscape,
      });
      zoomAtAnchor({ factor, anchorX: local.x, anchorY: local.y });
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [isFullscreen, isRotatedLandscape, viewMode, zoomAtAnchor]);

  react.useEffect(() => {
    if (!isFullscreen) return undefined;

    const handleKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape') return;

      ev.preventDefault();
      ev.stopPropagation();
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreen]);

  //==========================================================
  //  4. 单指拖拽平移与双指捏合缩放 Pointer 手势处理
  //==========================================================
  const resetGestureBaselines = (): void => {
    const el = viewportRef.current;
    const entries = [...activePointersRef.current.values()];
    if (el === null || entries.length === 0) {
      lastSingleLocalRef.current = null;
      lastPinchRef.current = null;
      return;
    }
    const rotated = isFullscreen && isRotatedLandscape;
    if (entries.length === 1 && entries[0] !== undefined) {
      lastSingleLocalRef.current = mapClientToViewportLocal({
        el,
        clientX: entries[0].x,
        clientY: entries[0].y,
        rotated,
      });
      lastPinchRef.current = null;
      return;
    }
    const p1 = entries[0];
    const p2 = entries[1];
    if (p1 === undefined || p2 === undefined) return;

    const l1 = mapClientToViewportLocal({ el, clientX: p1.x, clientY: p1.y, rotated });
    const l2 = mapClientToViewportLocal({ el, clientX: p2.x, clientY: p2.y, rotated });
    const dist = Math.max(12, Math.hypot(l2.x - l1.x, l2.y - l1.y));
    const mid: LocalPoint = { x: (l1.x + l2.x) / 2, y: (l1.y + l2.y) / 2 };
    lastPinchRef.current = { dist, mid };
    lastSingleLocalRef.current = null;
  };

  const handlePointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;

    ev.stopPropagation();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    activePointersRef.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    movedRef.current = false;
    resetGestureBaselines();
    setIsPanning(true);
  };

  const handlePointerMove = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (!activePointersRef.current.has(ev.pointerId)) return;

    const el = viewportRef.current;
    if (el === null) return;

    activePointersRef.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    const entries = [...activePointersRef.current.values()];
    const rotated = isFullscreen && isRotatedLandscape;

    if (entries.length === 1 && entries[0] !== undefined) {
      const curLocal = mapClientToViewportLocal({
        el,
        clientX: entries[0].x,
        clientY: entries[0].y,
        rotated,
      });
      const prevLocal = lastSingleLocalRef.current;
      if (prevLocal === null) {
        lastSingleLocalRef.current = curLocal;
        return;
      }
      const dx = curLocal.x - prevLocal.x;
      const dy = curLocal.y - prevLocal.y;
      if (Math.hypot(dx, dy) > DRAG_CLICK_GUARD_THRESHOLD_PX) {
        movedRef.current = true;
      }
      lastSingleLocalRef.current = curLocal;
      userAdjustedRef.current = true;
      setViewport((prev) => ({
        x: Math.round(prev.x + dx),
        y: Math.round(prev.y + dy),
        scale: prev.scale,
      }));
      return;
    }

    if (entries.length >= 2 && entries[0] !== undefined && entries[1] !== undefined) {
      const l1 = mapClientToViewportLocal({ el, clientX: entries[0].x, clientY: entries[0].y, rotated });
      const l2 = mapClientToViewportLocal({ el, clientX: entries[1].x, clientY: entries[1].y, rotated });
      const newDist = Math.max(12, Math.hypot(l2.x - l1.x, l2.y - l1.y));
      const newMid: LocalPoint = { x: (l1.x + l2.x) / 2, y: (l1.y + l2.y) / 2 };
      const prevPinch = lastPinchRef.current;
      if (prevPinch === null) {
        lastPinchRef.current = { dist: newDist, mid: newMid };
        return;
      }
      movedRef.current = true;
      userAdjustedRef.current = true;
      const curView = viewportStateRef.current;
      const factor = newDist / Math.max(12, prevPinch.dist);
      const nextScale = canvasLayout.clampCanvasScale({ value: curView.scale * factor });
      const scaleRatio = nextScale / curView.scale;
      const shiftedX = curView.x + (newMid.x - prevPinch.mid.x);
      const shiftedY = curView.y + (newMid.y - prevPinch.mid.y);
      const nextX = Math.round(newMid.x - (newMid.x - shiftedX) * scaleRatio);
      const nextY = Math.round(newMid.y - (newMid.y - shiftedY) * scaleRatio);
      lastPinchRef.current = { dist: newDist, mid: newMid };
      setViewport({ x: nextX, y: nextY, scale: nextScale });
    }
  };

  const handlePointerUpOrCancel = (ev: react.PointerEvent<HTMLDivElement>): void => {
    activePointersRef.current.delete(ev.pointerId);
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    }
    resetGestureBaselines();
    if (activePointersRef.current.size === 0) {
      setIsPanning(false);
    }
  };

  //==========================================================
  //  5. 居中复位、缩放按钮与内嵌/全屏 Portal 渲染组装
  //==========================================================
  const handleFitView = (): void => {
    userAdjustedRef.current = false;
    const el = viewportRef.current;
    let boxW = viewportBoxSize.width;
    let boxH = viewportBoxSize.height;
    if (el !== null && el.clientWidth > 0 && el.clientHeight > 0) {
      boxW = el.clientWidth;
      boxH = el.clientHeight;
    }
    if (boxW <= 0 || boxH <= 0) return;

    const fitted = canvasLayout.computeCanvasFitViewport({
      bounds: layout.bounds,
      containerWidth: boxW,
      containerHeight: boxH,
      isFullscreen,
    });
    setViewport(fitted);
  };

  const handleZoomByStep = (factor: number): void => {
    const anchorX = Math.max(60, viewportBoxSize.width / 2);
    const anchorY = Math.max(60, viewportBoxSize.height / 2);
    zoomAtAnchor({ factor, anchorX, anchorY });
  };

  const handleCopySource = async (): Promise<void> => {
    const ok = await clipboardUtils.copyTextSafe({ text: formattedSource });
    if (!ok) return;

    setCopiedSource(true);
    void antdMsg.success('画布 JSON 源码已复制');
    window.setTimeout(() => setCopiedSource(false), 1500);
  };

  const inlineCardHeightPx = canvasLayout.computeInlineCardHeightPx({
    bounds: layout.bounds,
    containerWidth: inlineCardWidth,
    viewportHeight: windowHeight,
  });

  const gridStep = Math.max(12, Math.round(24 * viewport.scale));
  const dotBgStyle: react.CSSProperties = {
    backgroundSize: `${String(gridStep)}px ${String(gridStep)}px`,
    backgroundPosition: `${String(viewport.x)}px ${String(viewport.y)}px`,
  };

  let viewportClass = 'jb-canvas-card__viewport';
  if (isPanning) {
    viewportClass += ' is-panning';
  }

  let hintText = '单指平移 · 双指捏合缩放 · 点「全屏」看大图';
  if (isFullscreen) {
    hintText = '单指拖拽 · 双指捏合 · 可切换横屏大图';
  }

  const toolbarElement = (
    <canvasToolbar.ChatCanvasToolbar
      kind={layout.kind}
      title={layout.title}
      nodeCount={layout.nodeCount}
      edgeCount={layout.edgeCount}
      scale={viewport.scale}
      viewMode={viewMode}
      isFullscreen={isFullscreen}
      isRotatedLandscape={isRotatedLandscape}
      copiedSource={copiedSource}
      onZoomOut={() => handleZoomByStep(ZOOM_OUT_STEP_FACTOR)}
      onZoomIn={() => handleZoomByStep(ZOOM_IN_STEP_FACTOR)}
      onFitView={handleFitView}
      onCopySource={() => void handleCopySource()}
      onToggleViewMode={() => {
        if (viewMode === 'canvas') {
          setViewMode('source');
          return;
        }
        setViewMode('canvas');
      }}
      onToggleRotate={() => setIsRotatedLandscape((prev) => !prev)}
      onToggleFullscreen={() => setIsFullscreen((prev) => !prev)}
    />
  );

  const renderStageBody = (): react.JSX.Element => {
    if (viewMode === 'source') {
      return (
        <div className="jb-canvas-card__source">
          <pre>
            <code>{formattedSource}</code>
          </pre>
        </div>
      );
    }

    return (
      <div
        ref={viewportRef}
        className={viewportClass}
        style={dotBgStyle}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
        onDoubleClick={handleFitView}
      >
        <canvasSvg.ChatCanvasSvg layout={layout} viewport={viewport} />
        <div className="jb-canvas-card__hint">{hintText}</div>
      </div>
    );
  };

  let fsCardClass = 'jb-canvas-card jb-canvas-card--fullscreen';
  if (isRotatedLandscape) {
    fsCardClass += ' is-rotated';
  }

  let fullscreenPortal: react.ReactPortal | null = null;
  if (isFullscreen && typeof document !== 'undefined') {
    fullscreenPortal = reactDom.createPortal(
      <div
        className="jb-canvas-portal"
        role="dialog"
        aria-modal="true"
        aria-label={`${layout.title} 全屏交互画布`}
        onClick={(ev) => ev.stopPropagation()}
      >
        <section className={fsCardClass}>
          {toolbarElement}
          {renderStageBody()}
        </section>
      </div>,
      document.body,
    );
  }

  return (
    <>
      <section
        ref={inlineCardRef}
        className="jb-canvas-card jb-canvas-card--inline"
        style={{ height: `${String(inlineCardHeightPx)}px` }}
        aria-label={`${layout.title} 聊天内嵌画布`}
        onClick={(ev) => ev.stopPropagation()}
      >
        {isFullscreen && (
          <div className="jb-canvas-card__placeholder">
            <antdIcons.FullscreenOutlined className="jb-icon-cyan" />
            <strong className="jb-canvas-card__placeholder-title">{layout.title}</strong>
            <span className="jb-canvas-card__placeholder-desc">当前画布正在全屏视图中查看</span>
            <antd.Button
              size="small"
              type="primary"
              onClick={() => setIsFullscreen(false)}
            >
              还原卡片视图
            </antd.Button>
          </div>
        )}
        {!isFullscreen && (
          <>
            {toolbarElement}
            {renderStageBody()}
          </>
        )}
      </section>

      {fullscreenPortal}
    </>
  );
}
