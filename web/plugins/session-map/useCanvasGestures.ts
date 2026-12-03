/**
 * 积木 AI 二维会话地图手势与视口交互自定义 Hook：
 * 封装画布容器尺寸监听、鼠标指针中心非被动滚轮缩放、空白处拖拽平移及卡片顶栏拖拽微调。
 */
import * as react from 'react';
import * as mapStoreMod from './MapStore.ts';
import type * as mapTypes from './MapTypes.ts';

/** 手势 Hook 返回的引用、状态与事件处理回调集合。 */
export interface CanvasGesturesResult {
  readonly viewportRef: react.RefObject<HTMLDivElement | null>;          /** 画布视口容器引用 */
  readonly boxSize: { readonly width: number; readonly height: number }; /** 容器像素宽高 */
  readonly isPanning: boolean;                                           /** 当前是否正在平移画布 */
  readonly dragOverride: {
    readonly sessionId: string;
    readonly position: mapTypes.MapPosition;
  } | null;                                                              /** 拖拽中的节点临时坐标 */
  readonly handleViewportPointerDown: (ev: React.PointerEvent<HTMLDivElement>) => void; /** 按下开始平移 */
  readonly handleViewportPointerMove: (ev: React.PointerEvent<HTMLDivElement>) => void; /** 移动更新平移 */
  readonly handleViewportPointerUp: () => void;                          /** 抬起结束平移 */
  readonly handleCardDragStart: (input: {
    readonly sessionId: string;
    readonly clientX: number;
    readonly clientY: number;
    readonly startPos: mapTypes.MapPosition;
  }) => void;                                                            /** 开始拖拽卡片 */
}

/**
 * 提供真二维画布的平移、指针中心缩放与卡片拖拽手势状态管理。
 * @param input 当前机器人 ID、选中节点 ID 与 Store 更新动作。
 * @returns 画布手势引用与处理器集合。
 */
export function useCanvasGestures(input: {
  readonly selectedBotId: string;
  readonly selectedNodeId: string;
  readonly viewport: mapTypes.MapViewport;
  readonly getCurrentScale?: () => number;
  readonly setViewport: (args: { readonly viewport: mapTypes.MapViewport }) => void;
  readonly zoomAtPoint: (args: {
    readonly nextScale: number;
    readonly anchorX: number;
    readonly anchorY: number;
  }) => void;
  readonly selectNode: (args: { readonly sessionId: string }) => void;
  readonly setNodeManualPosition: (args: {
    readonly botId: string;
    readonly sessionId: string;
    readonly position: mapTypes.MapPosition;
  }) => void;
}): CanvasGesturesResult {
  const viewportRef = react.useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = react.useState<{ readonly width: number; readonly height: number }>({
    width: 960,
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
  } | null>(null);

  const {
    selectedBotId,
    selectedNodeId,
    viewport,
    getCurrentScale,
    setViewport,
    zoomAtPoint,
    selectNode,
    setNodeManualPosition,
  } = input;

  const readLatestScale = react.useCallback((): number => {
    if (getCurrentScale !== undefined) return getCurrentScale();

    return mapStoreMod.useMapStore.getState().viewport.scale;
  }, [getCurrentScale]);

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
      const curScale = readLatestScale();
      zoomAtPoint({
        nextScale: curScale * factor,
        anchorX: ev.clientX - rect.left,
        anchorY: ev.clientY - rect.top,
      });
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [zoomAtPoint, readLatestScale]);

  react.useEffect(() => {
    const handleWinMove = (ev: PointerEvent): void => {
      const drag = cardDragRef.current;
      if (drag === null) return;

      const curScale = readLatestScale();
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
      const moved = drag.currentPos.x !== drag.startPos.x || drag.currentPos.y !== drag.startPos.y;
      if (moved && selectedBotId.length > 0) {
        setNodeManualPosition({ botId: selectedBotId, sessionId: drag.sessionId, position: drag.currentPos });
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
  }, [selectedBotId, setNodeManualPosition, readLatestScale]);

  const handleViewportPointerDown = (ev: React.PointerEvent<HTMLDivElement>): void => {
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

  const handleViewportPointerMove = (ev: React.PointerEvent<HTMLDivElement>): void => {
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
    if (!pan.moved && selectedNodeId.length > 0) {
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
    };
  }, []);

  return {
    viewportRef,
    boxSize,
    isPanning,
    dragOverride,
    handleViewportPointerDown,
    handleViewportPointerMove,
    handleViewportPointerUp,
    handleCardDragStart,
  };
}
