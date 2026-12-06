/**
 * 积木 AI 通用二维会话地图手势与视口交互自定义 Hook（归位 web/shared/session-map/）：
 * 1. 封装画布容器尺寸监听、鼠标指针中心非被动滚轮缩放、空白处拖拽平移及卡片顶栏拖拽微调；
 * 2. 全面采用 scopeId 作用域标识，彻底告别把 workspaceId 伪装成 botId，且完全解耦任何具体业务 Store；
 * 3. 调用方：web/shared/session-map/SessionMapCanvas.tsx。
 */
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';

/** 手势 Hook 返回的引用、状态与事件处理回调集合。 */
export interface CanvasGesturesResult {
  /** 画布视口容器 DOM 引用。 */
  readonly viewportRef: react.RefObject<HTMLDivElement | null>;
  /** 容器实时像素宽高尺寸。 */
  readonly boxSize: {
    /** 容器像素宽度。 */
    readonly width: number;
    /** 容器像素高度。 */
    readonly height: number;
  };
  /** 当前是否正在拖拽平移画布。 */
  readonly isPanning: boolean;
  /** 正在拖拽中的卡片 ID（未拖拽为空串）。 */
  readonly draggingSessionId: string;
  /** 拖拽中的节点临时坐标覆盖（未拖拽时为 null）。 */
  readonly dragOverride: {
    /** 正在拖拽的会话编号。 */
    readonly sessionId: string;
    /** 拖拽中的实时世界坐标。 */
    readonly position: mapTypes.MapPosition;
  } | null;
  /** 判断刚完成拖拽后是否应抑制误触单击打开抽屉。 */
  readonly shouldSuppressCardClick: (input: { readonly sessionId: string }) => boolean;
  /** 按下画布空白处开始平移事件处理。 */
  readonly handleViewportPointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void;
  /** 移动指针更新画布平移偏移事件处理。 */
  readonly handleViewportPointerMove: (ev: react.PointerEvent<HTMLDivElement>) => void;
  /** 抬起或取消指针结束平移事件处理。 */
  readonly handleViewportPointerUp: () => void;
  /** 按住卡片顶部栏开始拖拽节点坐标回调。 */
  readonly handleCardDragStart: (input: {
    /** 被拖拽的 20 位会话编号。 */
    readonly sessionId: string;
    /** 按下瞬间指针水平视口坐标。 */
    readonly clientX: number;
    /** 按下瞬间指针垂直视口坐标。 */
    readonly clientY: number;
    /** 按下瞬间卡片起始世界坐标。 */
    readonly startPos: mapTypes.MapPosition;
  }) => void;
}

/**
 * 提供真二维画布的平移、指针中心缩放与卡片拖拽手势状态管理。
 * 调用方：web/shared/session-map/SessionMapCanvas.tsx。
 * @param input 当前作用域 ID、选中节点 ID、视口状态与更新回调。
 * @returns 画布手势引用与处理器集合。
 */
export function useCanvasGestures(input: {
  /** 当前作用域唯一标识（机器人 ID 或工作区 ID）。 */
  readonly scopeId: string;
  /** 当前选中的 20 位会话节点 ID。 */
  readonly selectedNodeId: string;
  /** 当前二维画布视口镜头状态。 */
  readonly viewport: mapTypes.MapViewport;
  /** 读取最新缩放倍率的实时回调（避免高频滚轮事件读取陈旧闭包）。 */
  readonly getCurrentScale: () => number;
  /** 单击画布空白处是否取消当前节点选中（默认 true）。 */
  readonly deselectOnBlankClick?: boolean;
  /** 更新视口位置与倍率回调。 */
  readonly setViewport: (args: {
    /** 目标视口镜头状态。 */
    readonly viewport: mapTypes.MapViewport;
  }) => void;
  /** 以锚点像素为中心执行缩放回调。 */
  readonly zoomAtPoint: (args: {
    /** 缩放后的目标倍率。 */
    readonly nextScale: number;
    /** 缩放锚点水平像素坐标。 */
    readonly anchorX: number;
    /** 缩放锚点垂直像素坐标。 */
    readonly anchorY: number;
  }) => void;
  /** 选中或清空当前节点回调。 */
  readonly selectNode: (args: {
    /** 目标 20 位会话 ID（空串表示取消选中）。 */
    readonly sessionId: string;
  }) => void;
  /** 持久化单节点手动拖拽坐标回调。 */
  readonly setNodeManualPosition: (args: {
    /** 归属作用域 ID。 */
    readonly scopeId: string;
    /** 目标 20 位会话 ID。 */
    readonly sessionId: string;
    /** 最终落点世界坐标。 */
    readonly position: mapTypes.MapPosition;
  }) => void;
}): CanvasGesturesResult {

  //==========================================================
  //  1. 初始化画布容器引用、平移状态与卡片拖拽临时覆盖层
  //==========================================================
  const viewportRef = react.useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = react.useState<{ readonly width: number; readonly height: number }>({
    width: 720,
    height: 600,
  });
  const [isPanning, setIsPanning] = react.useState<boolean>(false);
  const [dragOverride, setDragOverride] = react.useState<{
    readonly sessionId: string;
    readonly position: mapTypes.MapPosition;
  } | null>(null);

  const panStateRef = react.useRef<{
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startViewX: number;
    readonly startViewY: number;
    moved: boolean;
  } | null>(null);

  const cardDragRef = react.useRef<{
    readonly sessionId: string;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startPos: mapTypes.MapPosition;
    currentPos: mapTypes.MapPosition;
    moved: boolean;
  } | null>(null);

  const lastDragEndRef = react.useRef<{
    readonly sessionId: string;
    readonly atMs: number;
  } | null>(null);

  const {
    scopeId,
    selectedNodeId,
    viewport,
    getCurrentScale,
    deselectOnBlankClick,
    setViewport,
    zoomAtPoint,
    selectNode,
    setNodeManualPosition,
  } = input;

  const shouldDeselectBlank = deselectOnBlankClick !== false;

  //==========================================================
  //  2. 注册尺寸观测、指针中心滚轮缩放与卡片跨容器拖拽监听
  //==========================================================
  react.useEffect(() => {
    const el = viewportRef.current;
    if (el === null) return undefined;

    const updateSize = (): void => setBoxSize({ width: el.clientWidth, height: el.clientHeight });
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  react.useEffect(() => {
    const el = viewportRef.current;
    if (el === null) return undefined;

    const handleWheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      let factor = 0.89;
      if (ev.deltaY < 0) {
        factor = 1.12;
      }
      const curScale = getCurrentScale();
      zoomAtPoint({
        nextScale: curScale * factor,
        anchorX: ev.clientX - rect.left,
        anchorY: ev.clientY - rect.top,
      });
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [zoomAtPoint, getCurrentScale]);

  react.useEffect(() => {
    const handleWinMove = (ev: PointerEvent): void => {
      const drag = cardDragRef.current;
      if (drag === null) return;

      const screenDist = Math.hypot(ev.clientX - drag.startClientX, ev.clientY - drag.startClientY);
      if (screenDist > 4) {
        drag.moved = true;
      }
      if (!drag.moved) return;

      const curScale = getCurrentScale();
      const nextPos = {
        x: Math.round(drag.startPos.x + (ev.clientX - drag.startClientX) / curScale),
        y: Math.round(drag.startPos.y + (ev.clientY - drag.startClientY) / curScale),
      };
      drag.currentPos = nextPos;
      setDragOverride({ sessionId: drag.sessionId, position: nextPos });
    };
    const handleWinUp = (): void => {
      const drag = cardDragRef.current;
      if (drag === null) return;

      cardDragRef.current = null;
      if (drag.moved) {
        lastDragEndRef.current = { sessionId: drag.sessionId, atMs: Date.now() };
      }
      const posChanged = drag.currentPos.x !== drag.startPos.x || drag.currentPos.y !== drag.startPos.y;
      if (drag.moved && posChanged && scopeId.length > 0) {
        setNodeManualPosition({ scopeId, sessionId: drag.sessionId, position: drag.currentPos });
      }
      setDragOverride(null);
    };
    window.addEventListener('pointermove', handleWinMove);
    window.addEventListener('pointerup', handleWinUp);
    window.addEventListener('pointercancel', handleWinUp);
    return () => {
      window.removeEventListener('pointermove', handleWinMove);
      window.removeEventListener('pointerup', handleWinUp);
      window.removeEventListener('pointercancel', handleWinUp);
    };
  }, [scopeId, setNodeManualPosition, getCurrentScale]);

  //==========================================================
  //  3. 实现画布空白平移、点击空白取消选中与卡片拖拽回调
  //==========================================================
  const handleViewportPointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0) return;

    const rawTarget = ev.target;
    if (rawTarget instanceof HTMLElement) {
      if (rawTarget.closest('.jb-smap-card, .jb-smap-hud, .jb-smap-inspector') !== null) return;
    }

    ev.currentTarget.setPointerCapture(ev.pointerId);
    panStateRef.current = {
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      startViewX: viewport.x,
      startViewY: viewport.y,
      moved: false,
    };
    setIsPanning(true);
  };

  const handleViewportPointerMove = (ev: react.PointerEvent<HTMLDivElement>): void => {
    const pan = panStateRef.current;
    if (pan === null || cardDragRef.current !== null) return;

    const deltaX = ev.clientX - pan.startClientX;
    const deltaY = ev.clientY - pan.startClientY;
    if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) {
      pan.moved = true;
    }
    setViewport({
      viewport: {
        x: Math.round(pan.startViewX + deltaX),
        y: Math.round(pan.startViewY + deltaY),
        scale: viewport.scale,
      },
    });
  };

  const handleViewportPointerUp = (): void => {
    const pan = panStateRef.current;
    if (pan === null) return;

    panStateRef.current = null;
    setIsPanning(false);
    if (shouldDeselectBlank && !pan.moved && selectedNodeId.length > 0) {
      selectNode({ sessionId: '' });
    }
  };

  const handleCardDragStart = react.useCallback((args: {
    readonly sessionId: string;
    readonly clientX: number;
    readonly clientY: number;
    readonly startPos: mapTypes.MapPosition;
  }): void => {
    cardDragRef.current = {
      sessionId: args.sessionId,
      startClientX: args.clientX,
      startClientY: args.clientY,
      startPos: args.startPos,
      currentPos: args.startPos,
      moved: false,
    };
  }, []);

  const shouldSuppressCardClick = react.useCallback(
    (args: { readonly sessionId: string }): boolean => {
      const last = lastDragEndRef.current;
      if (last === null) return false;

      return last.sessionId === args.sessionId && Date.now() - last.atMs < 260;
    },
    [],
  );

  let draggingSessionId = '';
  if (dragOverride !== null) {
    draggingSessionId = dragOverride.sessionId;
  }

  return {
    viewportRef,
    boxSize,
    isPanning,
    draggingSessionId,
    dragOverride,
    shouldSuppressCardClick,
    handleViewportPointerDown,
    handleViewportPointerMove,
    handleViewportPointerUp,
    handleCardDragStart,
  };
}
