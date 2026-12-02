/**
 * JimuBots 四栏可拖宽通用控制器与 5px 无障碍拖拽手柄：
 * - 左固定图标轨（56px）严禁拖动；
 * - 中左栏（.jb-sidebar：220~440px，默认 288px）与最右栏（.jb-ctx-panel：260~640px，默认 296px）
 *   采用 rAF 合帧直写 CSS 变量 + `.jb-drag-shield` 遮罩防 iframe/Tiptap 丢帧 + 仅 pointerup 持久化；
 * - 当左 + 右 + 420px（中间保底）超出工作区宽度，或用户主动取消停靠时，右栏自动切换为覆盖中间区（overlay）浮层。
 */
import * as react from 'react';
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** 触屏防误触长按启动阈值（ms）与键盘单步调整步长（px）。 */
const TOUCH_HOLD_DELAY_MS = 150;
const KEYBOARD_RESIZE_STEP_PX = 16;

/** SplitHandle 分隔手柄组件属性。 */
export interface SplitHandleProps {
  readonly side: 'left' | 'right';                                        /** 所属列边（左栏 / 右栏） */
  readonly label: string;                                                 /** 无障碍读屏标签 */
  readonly valueNow: number;                                              /** 当前列宽（px） */
  readonly valueMin: number;                                              /** 最小列宽（px） */
  readonly valueMax: number;                                              /** 最大列宽（px） */
  readonly dragging: boolean;                                             /** 是否正处于拖拽中 */
  readonly overlayOffsetPx?: number;                                      /** 右栏覆盖态时手柄距右边缘偏移（px） */
  readonly onPointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void; /** 按下开始拖拽回调 */
  readonly onReset: () => void;                                           /** 双击复位默认宽度回调 */
  readonly onStepKey: (deltaPx: number, extreme?: 'min' | 'max') => void; /** 键盘方向键/Home/End 调节回调 */
}

/**
 * 5px 可视宽度居中 1px 细线的无障碍拖拽分隔手柄（支持双击复位、键盘调节与悬停高亮）。
 * @param props 组件属性。
 * @returns 分隔手柄 DOM。
 */
export function SplitHandle(props: SplitHandleProps): react.JSX.Element {
  let className = 'jb-split-handle';
  let inlineStyle: react.CSSProperties | undefined;
  if (props.overlayOffsetPx !== undefined) {
    className = 'jb-split-handle jb-split-handle--overlay-right';
    inlineStyle = { right: `${String(props.overlayOffsetPx)}px` };
  }

  /** 响应键盘方向键与 Home/End 微调列宽。 */
  const handleKeyDown = (ev: react.KeyboardEvent<HTMLDivElement>): void => {
    let sign = -1;
    if (props.side === 'left') {
      sign = 1;
    }
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      props.onStepKey(-KEYBOARD_RESIZE_STEP_PX * sign);
      return;
    }
    if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      props.onStepKey(KEYBOARD_RESIZE_STEP_PX * sign);
      return;
    }
    if (ev.key === 'Home') {
      ev.preventDefault();
      props.onStepKey(0, 'min');
      return;
    }
    if (ev.key === 'End') {
      ev.preventDefault();
      props.onStepKey(0, 'max');
    }
  };

  return (
    <div
      className={className}
      style={inlineStyle}
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuemin={props.valueMin}
      aria-valuemax={props.valueMax}
      aria-valuenow={props.valueNow}
      tabIndex={0}
      data-dragging={props.dragging}
      title={`${props.label}（双击复位默认宽度，Esc 取消本次拖拽）`}
      onPointerDown={props.onPointerDown}
      onDoubleClick={(ev) => {
        ev.preventDefault();
        props.onReset();
      }}
      onKeyDown={handleKeyDown}
    />
  );
}

/** 四栏拖拽控制器入参（#783 单对象入参）。 */
export interface UseFourColumnResizeInput {
  readonly workspaceRef: react.RefObject<HTMLDivElement | null>;    /** `.jb-workspace` 容器引用 */
  readonly rightPanelOpen: boolean;                                 /** 右侧关联面板是否打开 */
  readonly isCompactViewport: boolean;                              /** 是否手机端窄屏 */
}

/** 四栏拖拽控制器返回值。 */
export interface UseFourColumnResizeResult {
  readonly prefs: types.ShellColumnPrefs;                  /** 已持久化的偏好配置 */
  readonly metrics: api.WorkspaceColumnMetrics;            /** 当前视口下的生效列宽与模式 */
  readonly draggingSide: 'left' | 'right' | undefined;     /** 当前正在拖拽的分栏侧 */
  readonly workspaceStyle: react.CSSProperties;            /** 注入 `.jb-workspace` 的 CSS 变量样式 */
  readonly startLeftDrag: (ev: react.PointerEvent<HTMLDivElement>) => void;  /** 启动左栏拖拽 */
  readonly startRightDrag: (ev: react.PointerEvent<HTMLDivElement>) => void; /** 启动右栏拖拽 */
  readonly resetLeftWidth: () => void;                     /** 复位左栏默认宽 */
  readonly resetRightWidth: () => void;                    /** 复位右栏默认宽并回到 dock */
  readonly stepColumnWidth: (side: 'left' | 'right', deltaPx: number, extreme?: 'min' | 'max') => void;
  readonly toggleManualRightMode: () => void;              /** 切换右栏手动停靠 / 浮层覆盖模式 */
}

/**
 * Bots 主工作区四栏拖宽与挤压/覆盖混合模型 Hook（rAF 合帧 + 拖拽遮罩 + localStorage 记忆）。
 * @param input 容器 Ref、右栏展开状态与紧凑模式标记。
 * @returns 生效指标、CSS 变量样式与交互回调。
 */
export function useFourColumnResize(input: UseFourColumnResizeInput): UseFourColumnResizeResult {
  const [prefs, setPrefs] = react.useState<types.ShellColumnPrefs>(() => api.loadShellColumnPrefs());
  const [workspaceWidth, setWorkspaceWidth] = react.useState<number>(() => {
    if (typeof window === 'undefined') return 1384;

    return Math.max(320, window.innerWidth - api.SHELL_RAIL_WIDTH_PX);
  });
  const [draggingSide, setDraggingSide] = react.useState<'left' | 'right' | undefined>(undefined);

  const prefsRef = react.useRef<types.ShellColumnPrefs>(prefs);
  const workspaceWidthRef = react.useRef<number>(workspaceWidth);
  const dragCleanupRef = react.useRef<(() => void) | undefined>(undefined);

  prefsRef.current = prefs;
  workspaceWidthRef.current = workspaceWidth;

  //M 监听 `.jb-workspace` 宽度与窗口 resize（100ms 节流），驱动断点和覆盖态自愈。
  react.useEffect(() => {
    const el = input.workspaceRef.current;
    let timerId: number | undefined;

    const syncWidth = (): void => {
      const targetEl = input.workspaceRef.current;
      let nextW = Math.max(320, window.innerWidth - api.SHELL_RAIL_WIDTH_PX);
      if (targetEl !== null && targetEl.clientWidth > 0) {
        nextW = targetEl.clientWidth;
      }
      setWorkspaceWidth((prevW) => {
        if (prevW === nextW) return prevW;

        return nextW;
      });
    };

    const scheduleSync = (): void => {
      if (timerId !== undefined) return;

      timerId = window.setTimeout(() => {
        timerId = undefined;
        syncWidth();
      }, 100);
    };

    syncWidth();
    window.addEventListener('resize', scheduleSync);

    let observer: ResizeObserver | undefined;
    if (el !== null && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        scheduleSync();
      });
      observer.observe(el);
    }

    return () => {
      window.removeEventListener('resize', scheduleSync);
      observer?.disconnect();
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    };
  }, [input.workspaceRef]);

  react.useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const metrics = react.useMemo(() => {
    return api.computeWorkspaceLayoutMetrics({
      workspaceWidth,
      leftWidth: prefs.leftWidth,
      rightWidth: prefs.rightWidth,
      rightPanelOpen: input.rightPanelOpen,
      manualRightMode: prefs.rightMode,
      isCompactViewport: input.isCompactViewport,
    });
  }, [
    workspaceWidth,
    prefs.leftWidth,
    prefs.rightWidth,
    prefs.rightMode,
    input.rightPanelOpen,
    input.isCompactViewport,
  ]);

  const metricsRef = react.useRef<api.WorkspaceColumnMetrics>(metrics);
  metricsRef.current = metrics;

  const beginDragSession = react.useCallback(
    (side: 'left' | 'right', ev: react.PointerEvent<HTMLDivElement>): void => {
      if (ev.button !== 0 && ev.pointerType !== 'touch') return;

      const handleEl = ev.currentTarget;
      const workspaceEl = input.workspaceRef.current;
      if (workspaceEl === null) return;

      ev.preventDefault();
      dragCleanupRef.current?.();

      const pointerId = ev.pointerId;
      const startClientX = ev.clientX;
      const startPrefs = prefsRef.current;
      const startMetrics = metricsRef.current;
      let liveWidth = startMetrics.rightWidth;
      if (side === 'left') {
        liveWidth = startMetrics.leftWidth;
      }
      let dragActive = ev.pointerType !== 'touch';
      let touchHoldTimer: number | undefined;
      let rafId: number | undefined;
      let latestClientX = startClientX;

      const applyDomVars = (nextVal: number): void => {
        let currentContainerWidth = workspaceWidthRef.current;
        if (workspaceEl.clientWidth > 0) {
          currentContainerWidth = workspaceEl.clientWidth;
        }
        let nextLeftInput = startPrefs.leftWidth;
        let nextRightInput = startPrefs.rightWidth;
        if (side === 'left') {
          nextLeftInput = nextVal;
        }
        if (side === 'right') {
          nextRightInput = nextVal;
        }
        const previewMetrics = api.computeWorkspaceLayoutMetrics({
          workspaceWidth: currentContainerWidth,
          leftWidth: nextLeftInput,
          rightWidth: nextRightInput,
          rightPanelOpen: input.rightPanelOpen,
          manualRightMode: startPrefs.rightMode,
          isCompactViewport: input.isCompactViewport,
        });
        workspaceEl.style.setProperty('--jb-left-w', `${String(previewMetrics.leftWidth)}px`);
        workspaceEl.style.setProperty('--jb-right-w', `${String(previewMetrics.rightWidth)}px`);
        if (side === 'left') {
          liveWidth = previewMetrics.leftWidth;
        }
        if (side === 'right') {
          liveWidth = previewMetrics.rightWidth;
        }
        const rightPanelEl = workspaceEl.querySelector<HTMLElement>('.jb-ctx-panel');
        const rightHandleEl = workspaceEl.querySelector<HTMLElement>('.jb-split-handle--overlay-right');
        if (rightPanelEl !== null) {
          rightPanelEl.classList.toggle('jb-ctx-panel--overlay', previewMetrics.rightMode === 'overlay');
        }
        if (rightHandleEl !== null) {
          rightHandleEl.style.right = `${String(previewMetrics.rightWidth)}px`;
        }
      };

      const activateDrag = (): void => {
        dragActive = true;
        try {
          handleEl.setPointerCapture(pointerId);
        } catch {
          //G 某些虚拟事件环境无真实 pointerId 捕获能力时静默忽略。
        }
        workspaceEl.setAttribute('data-col-dragging', 'true');
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'col-resize';
        setDraggingSide(side);
      };

      if (dragActive) {
        activateDrag();
      }
      if (!dragActive) {
        touchHoldTimer = window.setTimeout(() => {
          touchHoldTimer = undefined;
          activateDrag();
        }, TOUCH_HOLD_DELAY_MS);
      }

      const handlePointerMove = (moveEv: PointerEvent): void => {
        if (!dragActive) {
          if (Math.abs(moveEv.clientX - startClientX) > 8) {
            finishDrag(false);
          }
          return;
        }
        latestClientX = moveEv.clientX;
        if (rafId !== undefined) return;

        rafId = window.requestAnimationFrame(() => {
          rafId = undefined;
          const rect = workspaceEl.getBoundingClientRect();
          let candidateWidth = liveWidth;
          if (side === 'left') {
            candidateWidth = latestClientX - rect.left;
          }
          if (side === 'right') {
            candidateWidth = rect.right - latestClientX;
          }
          applyDomVars(candidateWidth);
        });
      };

      const handleKeyEsc = (keyEv: KeyboardEvent): void => {
        if (keyEv.key === 'Escape') {
          keyEv.preventDefault();
          finishDrag(true);
        }
      };

      const finishDrag = (cancelled: boolean): void => {
        if (touchHoldTimer !== undefined) {
          window.clearTimeout(touchHoldTimer);
          touchHoldTimer = undefined;
        }
        if (rafId !== undefined) {
          window.cancelAnimationFrame(rafId);
          rafId = undefined;
        }
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', handleKeyEsc, true);
        handleEl.removeEventListener('lostpointercapture', onLostCapture);
        try {
          if (handleEl.hasPointerCapture(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {
          //G 忽略已释放的 pointer capture。
        }
        workspaceEl.removeAttribute('data-col-dragging');
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        setDraggingSide(undefined);
        dragCleanupRef.current = undefined;

        if (!dragActive) return;

        if (cancelled) {
          workspaceEl.style.setProperty('--jb-left-w', `${String(startMetrics.leftWidth)}px`);
          workspaceEl.style.setProperty('--jb-right-w', `${String(startMetrics.rightWidth)}px`);
          setPrefs(startPrefs);
          return;
        }

        let committed: types.ShellColumnPrefs = { ...startPrefs, rightWidth: liveWidth };
        if (side === 'left') {
          committed = { ...startPrefs, leftWidth: liveWidth };
        }
        setPrefs(committed);
        api.saveShellColumnPrefs(committed);
      };

      const onPointerUp = (): void => {
        finishDrag(false);
      };
      const onPointerCancel = (): void => {
        finishDrag(true);
      };
      const onLostCapture = (): void => {
        finishDrag(false);
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('keydown', handleKeyEsc, true);
      handleEl.addEventListener('lostpointercapture', onLostCapture);
      dragCleanupRef.current = () => finishDrag(true);
    },
    [input.workspaceRef, input.rightPanelOpen, input.isCompactViewport],
  );

  const resetLeftWidth = react.useCallback((): void => {
    const nextPrefs: types.ShellColumnPrefs = {
      ...prefsRef.current,
      leftWidth: api.SHELL_LEFT_WIDTH_BOUNDS.defaultWidth,
    };
    setPrefs(nextPrefs);
    api.saveShellColumnPrefs(nextPrefs);
  }, []);

  const resetRightWidth = react.useCallback((): void => {
    const nextPrefs: types.ShellColumnPrefs = {
      ...prefsRef.current,
      rightWidth: api.SHELL_RIGHT_WIDTH_BOUNDS.defaultWidth,
      rightMode: 'dock',
    };
    setPrefs(nextPrefs);
    api.saveShellColumnPrefs(nextPrefs);
  }, []);

  const stepColumnWidth = react.useCallback(
    (side: 'left' | 'right', deltaPx: number, extreme?: 'min' | 'max'): void => {
      const currentMetrics = metricsRef.current;
      const currentPrefs = prefsRef.current;
      if (side === 'left') {
        let targetLeft = currentMetrics.leftWidth + deltaPx;
        if (extreme === 'min') {
          targetLeft = currentMetrics.leftMinWidth;
        }
        if (extreme === 'max') {
          targetLeft = currentMetrics.leftMaxWidth;
        }
        const clamped = api.clampInteger(targetLeft, currentMetrics.leftMinWidth, currentMetrics.leftMaxWidth);
        const nextPrefs: types.ShellColumnPrefs = { ...currentPrefs, leftWidth: clamped };
        setPrefs(nextPrefs);
        api.saveShellColumnPrefs(nextPrefs);
        return;
      }

      let targetRight = currentMetrics.rightWidth + deltaPx;
      if (extreme === 'min') {
        targetRight = currentMetrics.rightMinWidth;
      }
      if (extreme === 'max') {
        targetRight = currentMetrics.rightMaxWidth;
      }
      const clamped = api.clampInteger(targetRight, currentMetrics.rightMinWidth, currentMetrics.rightMaxWidth);
      const nextPrefs: types.ShellColumnPrefs = { ...currentPrefs, rightWidth: clamped };
      setPrefs(nextPrefs);
      api.saveShellColumnPrefs(nextPrefs);
    },
    [],
  );

  const toggleManualRightMode = react.useCallback((): void => {
    const currentPrefs = prefsRef.current;
    const currentMetrics = metricsRef.current;
    let nextMode: types.ShellColumnMode = 'overlay';
    if (currentMetrics.rightMode === 'overlay') {
      nextMode = 'dock';
    }
    const nextPrefs: types.ShellColumnPrefs = {
      ...currentPrefs,
      rightMode: nextMode,
    };
    setPrefs(nextPrefs);
    api.saveShellColumnPrefs(nextPrefs);
  }, []);

  const workspaceStyle = react.useMemo<react.CSSProperties>(() => {
    return {
      '--jb-left-w': `${String(metrics.leftWidth)}px`,
      '--jb-right-w': `${String(metrics.rightWidth)}px`,
    } as react.CSSProperties;
  }, [metrics.leftWidth, metrics.rightWidth]);

  return {
    prefs,
    metrics,
    draggingSide,
    workspaceStyle,
    startLeftDrag: (ev) => beginDragSession('left', ev),
    startRightDrag: (ev) => beginDragSession('right', ev),
    resetLeftWidth,
    resetRightWidth,
    stepColumnWidth,
    toggleManualRightMode,
  };
}
