/**
 * 积木 AI 通用侧栏、详情面板与执行轨迹抽屉拖拽改宽辅助模块（归位 web/shared/）：
 * 1. 统一提供 localStorage 宽度读写（经 StorageUtils）、指针拖拽、双击复位与视口缩放安全钳位；
 * 2. 扩展支持多 storageKey 动态切换（如执行轨迹的时间轨迹/链路矩阵独立记宽）与一键大屏放大模式，
 *    彻底接管原 SessionLogDrawer.tsx 95 行重复手写拖拽逻辑；
 * 3. 调用方：BotsChatView.tsx、WorkspacesView.tsx、
 *           ChecklistView.tsx、ChecklistDetailPane.tsx、MapInspector.tsx、SessionLogDrawer.tsx。
 */
import * as react from 'react';
import * as storageUtils from '../utils/StorageUtils.ts';

/** 左侧边栏默认宽度（像素）。 */
export const DEFAULT_SIDEBAR_WIDTH = 288;

/** 左侧边栏最小拖拽宽度（像素）。 */
export const MIN_SIDEBAR_WIDTH = 200;

/** 左侧边栏最大拖拽宽度（像素）。 */
export const MAX_SIDEBAR_WIDTH = 420;

/** 左侧边栏持久化存储键名。 */
export const SIDEBAR_WIDTH_STORAGE_KEY = 'jb:layout:sidebar-width';

/** 机器人会话地图节点详情面板默认宽度（像素）。 */
export const DEFAULT_INSPECTOR_WIDTH = 410;

/** 机器人会话地图节点详情面板最小拖拽宽度（像素）。 */
export const MIN_INSPECTOR_WIDTH = 320;

/** 机器人会话地图节点详情面板最大视口占比。 */
export const MAX_INSPECTOR_VIEWPORT_RATIO = 0.68;

/** 机器人会话地图节点详情面板持久化存储键名。 */
export const INSPECTOR_WIDTH_STORAGE_KEY = 'jb:layout:inspector-width';

/** 一键大屏放大模式默认视口宽度占比。 */
const DEFAULT_EXPANDED_VIEWPORT_RATIO = 0.85;

/** 面板拖拽 Hook 入参契约。 */
export interface UsePaneResizeInput {
  /** localStorage 持久化键名（支持随面板模式切换动态变化）。 */
  readonly storageKey: string;
  /** 默认与双击还原宽度（像素）。 */
  readonly defaultWidth: number;
  /** 允许拖拽的最小像素宽度。 */
  readonly minWidth: number;
  /** 动态计算允许拖拽的最大像素宽度回调。 */
  readonly getMaxWidth: () => number;
  /** 拖拽把手所在边缘（左侧栏为 right，右侧栏为 left）。 */
  readonly edge: 'left' | 'right';
  /** 可选是否禁用拖拽（如抽屉收起时传 true）。 */
  readonly disabled?: boolean;
  /** 可选是否处于一键大屏放大模式。 */
  readonly expanded?: boolean;
  /** 可选一键大屏放大模式占视口宽度比例（默认 0.85）。 */
  readonly expandedViewportRatio?: number;
  /** 拖拽或双击复位时自动退出放大模式的回调。 */
  readonly onExitExpanded?: () => void;
}

/** 面板拖拽 Hook 返回控制集合。 */
export interface UsePaneResizeResult {
  /** 当前实际渲染生效像素宽度（已自动叠加放大模式与视口安全钳位）。 */
  readonly width: number;
  /** 是否正处于指针拖动中。 */
  readonly isResizing: boolean;
  /** 拖拽把手按下事件处理器。 */
  readonly handlePointerDown: (ev: react.PointerEvent<HTMLDivElement>) => void;
  /** 双击还原默认宽度回调。 */
  readonly handleResetWidth: () => void;
}

/**
 * 将候选宽度安全钳位到 [min, max] 整数像素区间内。
 * 调用方：本模块及外部需要自定义宽度约束的组件。
 * @param input 原始宽度与上下限约束。
 * @returns 钳位后的整数像素宽度。
 */
export function clampPaneWidth(input: {
  /** 原始待钳位像素宽度。 */
  readonly rawWidth: number;
  /** 允许的最小像素宽度。 */
  readonly minWidth: number;
  /** 允许的最大像素宽度。 */
  readonly maxWidth: number;
}): number {
  const safeMax = Math.max(input.minWidth, Math.round(input.maxWidth));
  return Math.max(input.minWidth, Math.min(safeMax, Math.round(input.rawWidth)));
}

/**
 * 从 localStorage 安全读取持久化分栏宽度，缺省或非法时回落默认值。
 * 调用方：本模块 usePaneResize。
 * @param input 存储键名、默认宽度与有效上下限。
 * @returns 合法范围内的分栏像素宽度。
 */
export function readStoredPaneWidth(input: {
  /** localStorage 存储键名。 */
  readonly storageKey: string;
  /** 缺省或非法时的回落宽度（像素）。 */
  readonly fallback: number;
  /** 最小合法像素宽度。 */
  readonly minWidth: number;
  /** 最大合法像素宽度。 */
  readonly maxWidth: number;
}): number {
  const raw = storageUtils.readStorageString({ key: input.storageKey });
  if (raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampPaneWidth({ rawWidth: parsed, minWidth: input.minWidth, maxWidth: input.maxWidth });
    }
  }
  return clampPaneWidth({ rawWidth: input.fallback, minWidth: input.minWidth, maxWidth: input.maxWidth });
}

/**
 * 将用户拖拽后的分栏宽度静默持久化到 localStorage。
 * 调用方：本模块 usePaneResize。
 * @param input 存储键名与目标像素宽度。
 * @returns 无返回值。
 */
export function saveStoredPaneWidth(input: {
  /** localStorage 存储键名。 */
  readonly storageKey: string;
  /** 目标持久化像素宽度。 */
  readonly width: number;
}): void {
  storageUtils.writeStorageString({
    key: input.storageKey,
    value: String(Math.round(input.width)),
  });
}

/**
 * 为侧边栏、详情面板或右侧执行轨迹抽屉挂载统一指针拖拽改宽、双击复位、
 * 多 storageKey 独立记宽与一键大屏放大模式能力。
 * 调用方：BotsChatView.tsx、WorkspacesView.tsx、
 *        ChecklistView.tsx、ChecklistDetailPane.tsx、MapInspector.tsx、SessionLogDrawer.tsx。
 * @param input 存储键、默认宽度、约束回调、把手边缘与可选放大模式配置。
 * @returns 当前生效像素宽度、拖拽态及事件绑定句柄。
 */
export function usePaneResize(input: UsePaneResizeInput): UsePaneResizeResult {

  //==========================================================
  //  1. 维护按 storageKey 隔离的持久化宽度缓存与窗口宽度监听
  //==========================================================
  /** 按 storageKey 缓存的各模式当前像素宽度字典（支持多键无缝切换不串宽）。 */
  const [widthsByKey, setWidthsByKey] = react.useState<Readonly<Record<string, number>>>(() => ({
    [input.storageKey]: readStoredPaneWidth({
      storageKey: input.storageKey,
      fallback: input.defaultWidth,
      minWidth: input.minWidth,
      maxWidth: input.getMaxWidth(),
    }),
  }));
  /** 当前浏览器窗口可视宽度（窗口改变尺寸时触发重新钳位与大屏比例更新）。 */
  const [viewportWidth, setViewportWidth] = react.useState<number>(() => {
    if (typeof window !== 'undefined') return window.innerWidth;

    return 1440;
  });
  /** 指针是否正在拖动当前分隔把手（拖动中禁用 CSS 宽度过渡动画防滞后）。 */
  const [isResizing, setIsResizing] = react.useState<boolean>(false);
  /** 正在运行的全局 pointer 事件清理函数引用（用于卸载兜底回收）。 */
  const cleanupRef = react.useRef<(() => void) | undefined>(undefined);

  /** 当动态切换到新 storageKey 时，懒初始化该键对应的持久化宽度。 */
  react.useEffect(() => {
    setWidthsByKey((prev) => {
      if (prev[input.storageKey] !== undefined) return prev;

      const loaded = readStoredPaneWidth({
        storageKey: input.storageKey,
        fallback: input.defaultWidth,
        minWidth: input.minWidth,
        maxWidth: input.getMaxWidth(),
      });
      return { ...prev, [input.storageKey]: loaded };
    });
  }, [input.storageKey, input.defaultWidth, input.minWidth]);

  /** 监听窗口尺寸变更并确保组件卸载时释放拖拽事件监听。 */
  react.useEffect(() => {
    const handleWindowResize = (): void => {
      setViewportWidth(window.innerWidth);
    };
    window.addEventListener('resize', handleWindowResize);
    return () => {
      window.removeEventListener('resize', handleWindowResize);
      if (cleanupRef.current !== undefined) {
        cleanupRef.current();
      }
    };
  }, []);

  //==========================================================
  //  2. 计算当前实际生效宽度（自动叠加一键放大模式与视口安全钳位）
  //==========================================================
  const maxAllowed = input.getMaxWidth();
  let storedWidth = widthsByKey[input.storageKey];
  if (storedWidth === undefined) {
    storedWidth = readStoredPaneWidth({
      storageKey: input.storageKey,
      fallback: input.defaultWidth,
      minWidth: input.minWidth,
      maxWidth: maxAllowed,
    });
  }

  /** 最终渲染生效像素宽度（放大态采用视口比例并钳位，普通态取持久化宽度并钳位）。 */
  let activeWidth = clampPaneWidth({
    rawWidth: storedWidth,
    minWidth: input.minWidth,
    maxWidth: maxAllowed,
  });
  if (input.expanded === true) {
    let ratio = DEFAULT_EXPANDED_VIEWPORT_RATIO;
    if (input.expandedViewportRatio !== undefined && input.expandedViewportRatio > 0) {
      ratio = input.expandedViewportRatio;
    }
    activeWidth = clampPaneWidth({
      rawWidth: Math.floor(viewportWidth * ratio),
      minWidth: input.minWidth,
      maxWidth: maxAllowed,
    });
  }

  //==========================================================
  //  3. 绑定指针按下拖拽与双击默认复位事件处理器
  //==========================================================
  /** 按下拖拽把手后监听全局指针移动并实时更新宽度，松手后持久化写入对应 storageKey。 */
  const handlePointerDown = (ev: react.PointerEvent<HTMLDivElement>): void => {

    //==========================================================
    //  1. 校验左键按下条件并锁定页面选择防止拖拽闪烁
    //==========================================================
    if (input.disabled === true || ev.button !== 0) return;

    ev.preventDefault();
    ev.stopPropagation();
    if (cleanupRef.current !== undefined) {
      cleanupRef.current();
    }
    /** 按下瞬间指针水平坐标。 */
    const startX = ev.clientX;
    /** 按下瞬间面板实际生效宽度。 */
    const startWidth = activeWidth;
    /** 本次拖拽绑定的持久化存储键。 */
    const targetStorageKey = input.storageKey;
    /** 拖拽过程中最新合法宽度（供松手落盘）。 */
    let latestWidth = startWidth;

    if (input.expanded === true && input.onExitExpanded !== undefined) {
      input.onExitExpanded();
    }
    setIsResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    //==========================================================
    //  2. 注册全局指针移动与松手持久化落盘清理监听器
    //==========================================================
    const handleMove = (moveEv: PointerEvent): void => {
      let delta = startX - moveEv.clientX;
      if (input.edge === 'right') {
        delta = moveEv.clientX - startX;
      }
      latestWidth = clampPaneWidth({
        rawWidth: startWidth + delta,
        minWidth: input.minWidth,
        maxWidth: input.getMaxWidth(),
      });
      setWidthsByKey((prev) => ({ ...prev, [targetStorageKey]: latestWidth }));
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setIsResizing(false);
      saveStoredPaneWidth({ storageKey: targetStorageKey, width: latestWidth });
      cleanupRef.current = undefined;
    };

    cleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  /** 双击分隔把手立即恢复默认宽度、退出大屏放大态并写入持久化存储。 */
  const handleResetWidth = (): void => {
    if (input.onExitExpanded !== undefined) {
      input.onExitExpanded();
    }
    const resetVal = clampPaneWidth({
      rawWidth: input.defaultWidth,
      minWidth: input.minWidth,
      maxWidth: input.getMaxWidth(),
    });
    const targetStorageKey = input.storageKey;
    setWidthsByKey((prev) => ({ ...prev, [targetStorageKey]: resetVal }));
    saveStoredPaneWidth({ storageKey: targetStorageKey, width: resetVal });
  };

  return { width: activeWidth, isResizing, handlePointerDown, handleResetWidth };
}
