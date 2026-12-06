/**
 * 积木 AI 聊天内嵌交互式画布组件（ChatCanvasCard，归属 web/shared/）：
 * 1. 默认嵌在聊天气泡内（最大宽占聊天区 90%，高度在 300px ~ 50vh 之间随图形高宽比自适应），
 *    首帧自动居中 fitView；
 * 2. 支持鼠标左键拖拽平移、滚轮缩放（内嵌仅 Ctrl/Meta 缩放防抢页面滚动，全屏直接滚轮丝滑缩放）、
 *    双击居中、源码/画布切换与一键复制 JSON；
 * 3. 支持一键全网页放大（ReactDOM.createPortal 挂至 document.body 占满 100vw × 100vh，
 *    按 Esc 或点「退出全屏」瞬间还原）；
 * 4. JSON 解析失败或结构不合法时绝不抛错白屏，委托 CanvasFallbackCodeBlock 优雅降级为普通代码块；
 * 5. 挂载方：web/shared/MarkdownBody.tsx（全站机器人聊天、工作区多轮聊天与工作清单自动生效）。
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

/** 按钮单步放大系数。 */
const ZOOM_IN_STEP_FACTOR = 1.18;

/** 按钮单步缩小系数。 */
const ZOOM_OUT_STEP_FACTOR = 0.85;

/** 鼠标滚轮单格放大系数。 */
const WHEEL_ZOOM_IN_FACTOR = 1.12;

/** 鼠标滚轮单格缩小系数。 */
const WHEEL_ZOOM_OUT_FACTOR = 0.89;

/** 内嵌卡片首次测量前的默认宽度估算值（像素）。 */
const DEFAULT_INLINE_CARD_WIDTH = 680;

/** 服务端或窗口不可用时的默认视口高度估算值（像素）。 */
const DEFAULT_WINDOW_HEIGHT = 900;

/** 判定为有效拖拽平移并需要拦截伴生 click 的最小位移阈值（像素）。 */
const DRAG_CLICK_GUARD_THRESHOLD_PX = 3;

/** 拖拽松手后捕获阶段拦截伴生 click 的兜底超时清理毫秒数。 */
const DRAG_CLICK_GUARD_TTL_MS = 80;

/** 聊天内嵌交互画布组件属性契约。 */
export interface ChatCanvasCardProps {
  /** Markdown 围栏代码块内提取到的原始 JSON 字符串。 */
  readonly rawCode: string;
  /** Markdown 围栏代码块语言标识（jimu-canvas / mindmap / flowchart）。 */
  readonly lang: string;
}

/**
 * 安全读取当前浏览器窗口像素高度（防非浏览器环境报错）。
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
 * 渲染聊天内嵌交互画布卡片（自动居中、拖拽缩放、源码切换与全网页 Portal 放大）。
 * 挂载方：web/shared/MarkdownBody.tsx。
 * @param props 围栏代码块原文与语言标识。
 * @returns 交互画布卡片或优雅降级代码块 JSX 元素。
 */
export function ChatCanvasCard(props: ChatCanvasCardProps): react.JSX.Element {

  //==========================================================
  //  1. 解析画布 JSON 协议，失败时直接走优雅降级普通代码块
  //==========================================================
  const parseResult = react.useMemo(() => {
    return parser.parseChatCanvasSpec({ rawCode: props.rawCode, lang: props.lang });
  }, [props.rawCode, props.lang]);

  if (!parseResult.ok) {
    return <canvasToolbar.CanvasFallbackCodeBlock rawCode={props.rawCode} reason={parseResult.reason} />;
  }

  return <ChatCanvasInteractiveBody spec={parseResult.spec} rawCode={props.rawCode} />;
}

/**
 * 已校验画布协议的交互式主渲染体（内聚排版、手势、自适应尺寸与全网页 Portal 浮层）。
 * @param props 已校验协议对象与原始 JSON 源码文本。
 * @returns 聊天内嵌交互画布主体 JSX 元素。
 */
function ChatCanvasInteractiveBody(props: {
  /** 已通过校验的思维导图或流程图协议对象。 */
  readonly spec: canvasTypes.ChatCanvasSpec;
  /** 原始 JSON 字符串（供源码视图切换与一键复制）。 */
  readonly rawCode: string;
}): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 计算纯函数排版结果、格式化源码与核心交互状态
  //==========================================================
  /** 排版引擎输出的节点、连线与完整包围盒。 */
  const layout = react.useMemo(() => {
    return canvasLayout.computeChatCanvasLayout({ spec: props.spec });
  }, [props.spec]);

  /** 美化缩进后的 JSON 源码文本。 */
  const formattedSource = react.useMemo(() => {
    return formatCanvasSourceJson(props.rawCode);
  }, [props.rawCode]);

  /** 当前视图模式（canvas 画布视图 / source 源码视图）。 */
  const [viewMode, setViewMode] = react.useState<canvasToolbar.CanvasViewMode>('canvas');
  /** 是否已开启全网页放大浮层（100vw × 100vh）。 */
  const [isFullscreen, setIsFullscreen] = react.useState<boolean>(false);
  /** 源码复制成功瞬态提示标记。 */
  const [copiedSource, setCopiedSource] = react.useState<boolean>(false);
  /** 当前是否处于左键按住拖拽平移态。 */
  const [isPanning, setIsPanning] = react.useState<boolean>(false);
  /** 聊天内嵌卡片实时像素宽度（用于按图形高宽比计算 300px ~ 50vh 自适应高度）。 */
  const [inlineCardWidth, setInlineCardWidth] = react.useState<number>(DEFAULT_INLINE_CARD_WIDTH);
  /** 浏览器窗口实时像素高度（用于同步计算 50vh 上限）。 */
  const [windowHeight, setWindowHeight] = react.useState<number>(readWindowHeight);
  /** 当前活跃画布视口容器实时宽高。 */
  const [viewportBoxSize, setViewportBoxSize] = react.useState<{
    /** 视口容器像素宽度。 */
    readonly width: number;
    /** 视口容器像素高度。 */
    readonly height: number;
  }>({ width: 0, height: 0 });
  /** 当前视口平移偏移与缩放倍率状态。 */
  const [viewport, setViewport] = react.useState<canvasTypes.CanvasViewportState>({ x: 0, y: 0, scale: 1 });

  /** 内嵌卡片外框 DOM 引用（供测量可用宽度）。 */
  const inlineCardRef = react.useRef<HTMLDivElement | null>(null);
  /** 当前可见画布视口 DOM 引用（供测量尺寸与绑定非被动滚轮事件）。 */
  const viewportRef = react.useRef<HTMLDivElement | null>(null);
  /** 最新视口状态的无闭包滞后镜像引用。 */
  const viewportStateRef = react.useRef<canvasTypes.CanvasViewportState>(viewport);
  viewportStateRef.current = viewport;
  /** 用户是否已手动平移或缩放（未手动调整前随容器尺寸自动保持居中 fitView）。 */
  const userAdjustedRef = react.useRef<boolean>(false);
  /** 拖拽平移起始指针与视口基准信息。 */
  const panStartRef = react.useRef<{
    /** 按下瞬间指针水平视口坐标。 */
    readonly startClientX: number;
    /** 按下瞬间指针垂直视口坐标。 */
    readonly startClientY: number;
    /** 按下瞬间画布水平偏移。 */
    readonly startViewX: number;
    /** 按下瞬间画布垂直偏移。 */
    readonly startViewY: number;
    /** 本次拖拽累计位移是否已超过 3 像素点击防误触阈值。 */
    movedBeyondThreshold: boolean;
  } | null>(null);
  /** 拖拽出界松手后用于清理一次性捕获阶段 click 拦截器的回调函数引用。 */
  const clickGuardCleanupRef = react.useRef<(() => void) | null>(null);

  /** 组件卸载时主动释放尚未触发的捕获阶段 click 拦截器，避免内存或监听泄漏。 */
  react.useEffect(() => {
    return () => {
      if (clickGuardCleanupRef.current !== null) {
        clickGuardCleanupRef.current();
        clickGuardCleanupRef.current = null;
      }
    };
  }, []);

  //==========================================================
  //  2. 监听窗口高度、卡片宽度、活跃视口尺寸与自动居中 fitView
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
  }, [props.rawCode, isFullscreen, viewMode]);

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
  }, [isFullscreen, viewMode]);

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
  //  3. 绑定锚点缩放、非被动滚轮（内嵌 Ctrl/Meta 防抢滚，全屏直滚）与 Esc 退出全屏
  //==========================================================
  /** 以指定像素锚点为中心丝滑缩放画布视口。 */
  const zoomAtAnchor = react.useCallback(
    (input: {
      /** 目标缩放因子（相对当前倍率）。 */
      readonly factor: number;
      /** 缩放锚点相对视口左上角横坐标。 */
      readonly anchorX: number;
      /** 缩放锚点相对视口左上角纵坐标。 */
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
      const rect = el.getBoundingClientRect();
      let factor = WHEEL_ZOOM_OUT_FACTOR;
      if (ev.deltaY < 0) {
        factor = WHEEL_ZOOM_IN_FACTOR;
      }
      zoomAtAnchor({
        factor,
        anchorX: ev.clientX - rect.left,
        anchorY: ev.clientY - rect.top,
      });
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [isFullscreen, viewMode, zoomAtAnchor]);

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
  //  4. 封装拖拽平移、居中复位、缩放与源码复制回调
  //==========================================================
  /** 执行一键居中适应并重新开启自动居中跟随。 */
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

  /** 点击 +/- 按钮以当前视口正中心为锚点缩放。 */
  const handleZoomByStep = (factor: number): void => {
    const anchorX = Math.max(60, viewportBoxSize.width / 2);
    const anchorY = Math.max(60, viewportBoxSize.height / 2);
    zoomAtAnchor({ factor, anchorX, anchorY });
  };

  /** 在有效拖拽松手瞬间挂载一次性捕获阶段 window click 拦截器，防止拖出卡片外松手误弹轨迹抽屉。 */
  const armDragClickGuard = (): void => {
    if (clickGuardCleanupRef.current !== null) {
      clickGuardCleanupRef.current();
      clickGuardCleanupRef.current = null;
    }
    if (typeof window === 'undefined') return;

    let cleared = false;
    let timerId = 0;
    const suppressClick = (clickEv: MouseEvent): void => {
      clickEv.preventDefault();
      clickEv.stopPropagation();
      clickEv.stopImmediatePropagation();
      cleanup();
    };
    const cleanup = (): void => {
      if (cleared) return;

      cleared = true;
      window.removeEventListener('click', suppressClick, true);
      window.clearTimeout(timerId);
      if (clickGuardCleanupRef.current === cleanup) {
        clickGuardCleanupRef.current = null;
      }
    };
    timerId = window.setTimeout(cleanup, DRAG_CLICK_GUARD_TTL_MS);
    window.addEventListener('click', suppressClick, true);
    clickGuardCleanupRef.current = cleanup;
  };

  /** 鼠标左键按下开始拖拽平移画布。 */
  const handlePointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0) return;

    ev.stopPropagation();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    const cur = viewportStateRef.current;
    panStartRef.current = {
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      startViewX: cur.x,
      startViewY: cur.y,
      movedBeyondThreshold: false,
    };
    setIsPanning(true);
  };

  /** 鼠标移动时实时更新画布平移坐标。 */
  const handlePointerMove = (ev: react.PointerEvent<HTMLDivElement>): void => {
    const pan = panStartRef.current;
    if (pan === null) return;

    const moveDist = Math.hypot(ev.clientX - pan.startClientX, ev.clientY - pan.startClientY);
    if (moveDist > DRAG_CLICK_GUARD_THRESHOLD_PX) {
      pan.movedBeyondThreshold = true;
    }
    userAdjustedRef.current = true;
    const nextX = Math.round(pan.startViewX + (ev.clientX - pan.startClientX));
    const nextY = Math.round(pan.startViewY + (ev.clientY - pan.startClientY));
    setViewport((prev) => ({ x: nextX, y: nextY, scale: prev.scale }));
  };

  /** 鼠标松开或取消指针捕获时结束平移，若发生有效拖拽则拦截随后伴生的 click 事件。 */
  const handlePointerUp = (ev: react.PointerEvent<HTMLDivElement>): void => {
    const pan = panStartRef.current;
    if (pan === null) return;

    const releaseDist = Math.hypot(ev.clientX - pan.startClientX, ev.clientY - pan.startClientY);
    if (pan.movedBeyondThreshold || releaseDist > DRAG_CLICK_GUARD_THRESHOLD_PX) {
      armDragClickGuard();
    }
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    }
    panStartRef.current = null;
    setIsPanning(false);
  };

  /** 一键复制格式化 JSON 源码到剪贴板。 */
  const handleCopySource = async (): Promise<void> => {
    const ok = await clipboardUtils.copyTextSafe({ text: formattedSource });
    if (!ok) return;

    setCopiedSource(true);
    void antdMsg.success('画布 JSON 源码已复制');
    window.setTimeout(() => setCopiedSource(false), 1500);
  };

  //==========================================================
  //  5. 计算内嵌自适应高度（300px ~ 50vh）并渲染内嵌态与全网页 Portal 态
  //==========================================================
  /** 聊天内嵌卡片自适应像素高度（严格锁定在 300px ~ 50vh 区间）。 */
  const inlineCardHeightPx = canvasLayout.computeInlineCardHeightPx({
    bounds: layout.bounds,
    containerWidth: inlineCardWidth,
    viewportHeight: windowHeight,
  });

  /** 占位态图形类型徽章文案与样式类名。 */
  let kindBadgeText = '🧠 思维导图';
  let kindBadgeClass = 'jb-canvas-card__badge jb-canvas-card__badge--mindmap';
  if (layout.kind === 'flowchart') {
    kindBadgeText = '🔀 流程图';
    kindBadgeClass = 'jb-canvas-card__badge jb-canvas-card__badge--flowchart';
  }

  /** 点阵背景与视口平移缩放实时同步。 */
  const gridStep = Math.max(12, Math.round(24 * viewport.scale));
  const dotBgStyle: react.CSSProperties = {
    backgroundSize: `${String(gridStep)}px ${String(gridStep)}px`,
    backgroundPosition: `${String(viewport.x)}px ${String(viewport.y)}px`,
  };

  let viewportClass = 'jb-canvas-card__viewport';
  if (isPanning) {
    viewportClass += ' is-panning';
  }

  let hintText = '拖拽平移 · Ctrl+滚轮缩放 · 双击居中';
  if (isFullscreen) {
    hintText = '拖拽平移 · 滚轮缩放 · 双击居中 · Esc 退出全屏';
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
      copiedSource={copiedSource}
      onZoomOut={() => handleZoomByStep(ZOOM_OUT_STEP_FACTOR)}
      onZoomIn={() => handleZoomByStep(ZOOM_IN_STEP_FACTOR)}
      onFitView={handleFitView}
      onCopySource={() => {
        void handleCopySource();
      }}
      onToggleViewMode={() => {
        if (viewMode === 'canvas') {
          setViewMode('source');
          return;
        }
        setViewMode('canvas');
      }}
      onToggleFullscreen={() => setIsFullscreen((prev) => !prev)}
    />
  );

  /** 渲染画布交互视口或美化 JSON 源码区。 */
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
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleFitView}
      >
        <canvasSvg.ChatCanvasSvg layout={layout} viewport={viewport} />
        <div className="jb-canvas-card__hint">{hintText}</div>
      </div>
    );
  };

  /** 全网页放大浮层（经 createPortal 挂载至 document.body，隔离冒泡防误触聊天消息轨迹）。 */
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
        <section className="jb-canvas-card jb-canvas-card--fullscreen">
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
            <span className={kindBadgeClass}>{kindBadgeText}</span>
            <strong className="jb-canvas-card__placeholder-title">{layout.title}</strong>
            <span className="jb-canvas-card__placeholder-desc">当前画布正在全网页放大视图中展示</span>
            <antd.Button
              size="small"
              type="primary"
              icon={<antdIcons.FullscreenExitOutlined />}
              onClick={() => setIsFullscreen(false)}
            >
              还原到聊天窗口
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
