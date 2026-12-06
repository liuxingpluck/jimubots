/**
 * 积木 AI 「思考网」可自由拖动、可调宽（240~560px）及可折叠胶囊浮标的悬浮对话树面板（FloatingSessionTree）：
 * 1. 默认定位左上 (x: 16, y: 58)，宽度 300px，状态持久化至 localStorage（jb:thinking-net:floating-tree.v1）；
 * 2. 顶部标题栏支持鼠标指针自由拖动并钳位在容器边界内；右侧边缘提供流畅拖拽调宽握把；
 * 3. 点击折叠按钮可收成轻巧胶囊浮标，随时一键展开；复用 WorkspaceSessionTree 渲染树形会话目录。
 * 挂载方：web/plugins/session-map/SessionMapPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as storageUtils from '../../utils/StorageUtils.ts';
import * as sessionTreeMod from '../workspaces/WorkspaceSessionTree.tsx';

export const FLOATING_TREE_STORAGE_KEY = 'jb:thinking-net:floating-tree.v1';
const DEFAULT_TREE_X = 16;
const DEFAULT_TREE_Y = 58;
const DEFAULT_TREE_WIDTH = 300;
const MIN_TREE_WIDTH = 240;
const MAX_TREE_WIDTH = 560;
const PANEL_MARGIN_PX = 12;
const MIN_EXPANDED_HEIGHT_PX = 196;
const COLLAPSED_PILL_EST_W = 220;
const COLLAPSED_PILL_EST_H = 40;

/** 悬浮对话树面板持久化几何与折叠态状态。 */
export interface FloatingTreeState {
  readonly x: number;          /** 相对画布左缘的横坐标（像素） */
  readonly y: number;          /** 相对画布顶缘的纵坐标（像素） */
  readonly width: number;      /** 展开态面板宽度（240~560 像素） */
  readonly collapsed: boolean; /** 是否折叠为胶囊浮标 */
}

const DEFAULT_FLOATING_TREE: FloatingTreeState = {
  x: DEFAULT_TREE_X,
  y: DEFAULT_TREE_Y,
  width: DEFAULT_TREE_WIDTH,
  collapsed: false,
};

/** 钳位数值到闭区间 [min, max]。 */
function clampNumber(input: { readonly val: number; readonly min: number; readonly max: number }): number {
  const safeMax = Math.max(input.min, input.max);
  return Math.max(input.min, Math.min(safeMax, Math.round(input.val)));
}

/** 从 localStorage 安全读取悬浮对话树持久化位置、宽度与折叠态。 */
export function loadFloatingTreeState(): FloatingTreeState {
  const raw = storageUtils.readStorageJsonObject({ key: FLOATING_TREE_STORAGE_KEY });
  if (raw === undefined) return DEFAULT_FLOATING_TREE;

  let x = DEFAULT_TREE_X;
  if (typeof raw.x === 'number' && Number.isFinite(raw.x)) { x = Math.round(raw.x); }
  let y = DEFAULT_TREE_Y;
  if (typeof raw.y === 'number' && Number.isFinite(raw.y)) { y = Math.round(raw.y); }
  let width = DEFAULT_TREE_WIDTH;
  if (typeof raw.width === 'number' && Number.isFinite(raw.width)) {
    width = clampNumber({ val: raw.width, min: MIN_TREE_WIDTH, max: MAX_TREE_WIDTH });
  }
  const collapsed = raw.collapsed === true;
  return { x, y, width, collapsed };
}

/** 结合容器尺寸将悬浮面板位置与宽度安全钳位，防止拖出可视边界丢失。 */
export function clampFloatingTree(input: {
  readonly state: FloatingTreeState;
  readonly containerW: number;
  readonly containerH: number;
}): FloatingTreeState {
  const { state, containerW, containerH } = input;
  let maxAllowedW = MAX_TREE_WIDTH;
  if (containerW > 0) {
    maxAllowedW = Math.max(MIN_TREE_WIDTH, Math.min(MAX_TREE_WIDTH, containerW - PANEL_MARGIN_PX * 2));
  }
  const width = clampNumber({ val: state.width, min: MIN_TREE_WIDTH, max: maxAllowedW });
  if (containerW <= 0 || containerH <= 0) return { ...state, width };

  let estW = width;
  let estH = MIN_EXPANDED_HEIGHT_PX;
  if (state.collapsed) {
    estW = COLLAPSED_PILL_EST_W;
    estH = COLLAPSED_PILL_EST_H;
  }
  const x = clampNumber({ val: state.x, min: PANEL_MARGIN_PX, max: containerW - estW - PANEL_MARGIN_PX });
  const y = clampNumber({ val: state.y, min: PANEL_MARGIN_PX, max: containerH - estH - PANEL_MARGIN_PX });
  return { x, y, width, collapsed: state.collapsed };
}

/** 悬浮对话树组件属性契约。 */
export interface FloatingSessionTreeProps {
  readonly botName: string;                                                /** 当前机器人显示名称 */
  readonly activeSessionLabel: string;                                     /** 当前高亮会话短标题 */
  readonly nodes: readonly mapTypes.SessionMapNode[];                      /** 合并实时态会话节点列表 */
  readonly edges: readonly mapTypes.SessionMapEdge[];                      /** 会话派生与分叉边列表 */
  readonly archivedCount: number | undefined;                              /** 已归档会话计数 */
  readonly activeSessionId: string;                                      /** 当前选中的会话 ID */
  readonly searchKeyword: string;                                        /** 树搜索关键词 */
  readonly includeArchived: boolean;                                     /** 是否显示已归档会话 */
  readonly loadingMap: boolean;                                          /** 是否正在加载会话树 */
  readonly mapError: string;                                             /** 会话树加载错误提示 */
  readonly floating: FloatingTreeState;                                  /** 当前几何位置、宽度与折叠态 */
  readonly layoutSize: { readonly width: number; readonly height: number }; /** 外层画布容器宽高 */
  readonly onChangeFloating: (next: FloatingTreeState) => void;          /** 状态变更实时更新回调 */
  readonly onCommitFloating: (next: FloatingTreeState) => void;          /** 变更并持久化回调 */
  readonly onSelectNode: (input: { readonly sessionId: string }) => void; /** 选中会话回调 */
  readonly onForkNode: (input: { readonly sessionId: string }) => void;   /** 触发分叉弹窗回调 */
  readonly onSearchChange: (input: { readonly keyword: string }) => void;  /** 搜索输入变更回调 */
  readonly onToggleIncludeArchived: (input: { readonly includeArchived: boolean }) => void; /** 归档开关 */
  readonly onRenameSession: (input: { readonly sessionId: string; readonly title: string }) => Promise<void>;
  readonly onArchiveSession: (input: { readonly sessionId: string; readonly archived: boolean }) => Promise<void>;
}

/**
 * 渲染可自由拖动、可调宽与可折叠为胶囊的悬浮对话树面板。
 * 挂载方：web/plugins/session-map/SessionMapPane.tsx。
 * @param props 悬浮面板位置尺寸、会话树数据与交互回调。
 * @returns 悬浮面板或折叠胶囊 JSX 元素。
 */
export function FloatingSessionTree(props: FloatingSessionTreeProps): react.JSX.Element {

  // ==================== 1. 维护指针拖动、边缘调宽状态与实时引用 ====================
  const [draggingTree, setDraggingTree] = react.useState<boolean>(false);
  const [resizingTree, setResizingTree] = react.useState<boolean>(false);
  const floatingRef = react.useRef<FloatingTreeState>(props.floating);
  floatingRef.current = props.floating;
  const layoutSizeRef = react.useRef(props.layoutSize);
  layoutSizeRef.current = props.layoutSize;
  const pillSuppressClickRef = react.useRef<boolean>(false);

  // ==================== 2. 绑定标题栏自由拖动与右缘调宽事件 ====================
  const handleStartDragPanel = (ev: react.PointerEvent<HTMLElement>, isCapsule: boolean): void => {
    if (ev.button !== 0) return;

    if (ev.target instanceof HTMLElement && ev.target.closest('button, input, a') !== null && !isCapsule) {
      return;
    }

    ev.preventDefault();
    ev.stopPropagation();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origin = floatingRef.current;
    let moved = false;
    let latest = origin;
    setDraggingTree(true);

    const onMove = (moveEv: PointerEvent): void => {
      const dx = moveEv.clientX - startX;
      const dy = moveEv.clientY - startY;
      if (Math.hypot(dx, dy) > 4) { moved = true; }
      latest = clampFloatingTree({
        state: { ...origin, x: origin.x + dx, y: origin.y + dy },
        containerW: layoutSizeRef.current.width,
        containerH: layoutSizeRef.current.height,
      });
      props.onChangeFloating(latest);
    };

    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setDraggingTree(false);
      if (moved) {
        pillSuppressClickRef.current = isCapsule;
        storageUtils.writeStorageJson({ key: FLOATING_TREE_STORAGE_KEY, value: latest });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleStartResizePanel = (ev: react.PointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0) return;

    ev.preventDefault();
    ev.stopPropagation();
    const startX = ev.clientX;
    const origin = floatingRef.current;
    let latest = origin;
    setResizingTree(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMove = (moveEv: PointerEvent): void => {
      const maxW = Math.min(
        MAX_TREE_WIDTH,
        Math.max(MIN_TREE_WIDTH, layoutSizeRef.current.width - origin.x - PANEL_MARGIN_PX),
      );
      const nextW = clampNumber({ val: origin.width + (moveEv.clientX - startX), min: MIN_TREE_WIDTH, max: maxW });
      latest = { ...origin, width: nextW };
      props.onChangeFloating(latest);
    };

    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setResizingTree(false);
      storageUtils.writeStorageJson({ key: FLOATING_TREE_STORAGE_KEY, value: latest });
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // ==================== 3. 按折叠态渲染轻巧胶囊浮标或完整可调宽树形面板 ====================
  if (props.floating.collapsed) {
    return (
      <div
        className="jb-kb-floating-pill"
        style={{ left: props.floating.x, top: props.floating.y }}
        title="拖动调整位置，点击右侧按钮展开对话树"
        onPointerDown={(ev) => handleStartDragPanel(ev, true)}
        onClick={() => {
          if (pillSuppressClickRef.current) {
            pillSuppressClickRef.current = false;
            return;
          }
          props.onCommitFloating({ ...props.floating, collapsed: false });
        }}
      >
        <antdIcons.BranchesOutlined className="jb-icon-cyan" />
        <span className="jb-kb-floating-pill__title">{props.botName} · 对话树</span>
        <span className="jb-kb-floating-pill__active">{props.activeSessionLabel}</span>
        <antd.Tooltip title="展开悬浮对话树">
          <button
            type="button"
            className="jb-kb-floating-pill__btn"
            aria-label="展开悬浮对话树"
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              props.onCommitFloating({ ...props.floating, collapsed: false });
            }}
          >
            <antdIcons.MenuUnfoldOutlined />
          </button>
        </antd.Tooltip>
      </div>
    );
  }

  let sidebarClass = 'jb-kb-sidebar';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--right';
  if (draggingTree) { sidebarClass += ' is-dragging'; }
  if (resizingTree) { sidebarClass += ' is-resizing'; resizerClass += ' is-active'; }

  let panelMaxHeight = 'calc(100% - 80px)';
  if (props.layoutSize.height > 0) {
    const boundH = Math.min(
      Math.max(MIN_EXPANDED_HEIGHT_PX, props.layoutSize.height - 80),
      Math.max(MIN_EXPANDED_HEIGHT_PX, props.layoutSize.height - props.floating.y - 16),
    );
    panelMaxHeight = `${String(boundH)}px`;
  }

  return (
    <aside
      className={sidebarClass}
      style={{
        left: props.floating.x,
        top: props.floating.y,
        width: props.floating.width,
        maxHeight: panelMaxHeight,
      }}
      aria-label="当前机器人悬浮对话视角目录"
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      <div
        className="jb-kb-sidebar__head"
        title="按住标题栏自由拖动位置"
        onPointerDown={(ev) => handleStartDragPanel(ev, false)}
      >
        <div className="jb-kb-sidebar__title-row">
          <span className="jb-kb-sidebar__title">
            <antdIcons.HolderOutlined className="jb-kb-sidebar__drag-grip" />
            <antdIcons.BranchesOutlined />
            <span>{props.botName} · 对话树</span>
          </span>
          <antd.Tooltip title="折叠对话树为胶囊浮标">
            <antd.Button
              type="text"
              size="small"
              className="jb-kb-sidebar__collapse-btn"
              icon={<antdIcons.MenuFoldOutlined />}
              aria-label="折叠悬浮对话树"
              onClick={() => props.onCommitFloating({ ...props.floating, collapsed: true })}
            />
          </antd.Tooltip>
        </div>
        <div className="jb-kb-sidebar__active-pill" title={props.activeSessionLabel}>
          <span>当前高亮：</span>
          <strong>{props.activeSessionLabel}</strong>
        </div>
      </div>

      <div className="jb-kb-sidebar__tree-wrap">
        <sessionTreeMod.WorkspaceSessionTree
          nodes={props.nodes}
          edges={props.edges}
          archivedCount={props.archivedCount}
          selectedNodeId={props.activeSessionId}
          searchKeyword={props.searchKeyword}
          includeArchived={props.includeArchived}
          loadingMap={props.loadingMap}
          mapError={props.mapError}
          onSelectNode={props.onSelectNode}
          onForkNode={props.onForkNode}
          onSearchChange={props.onSearchChange}
          onToggleIncludeArchived={props.onToggleIncludeArchived}
          onRenameSession={props.onRenameSession}
          onArchiveSession={props.onArchiveSession}
        />
      </div>

      <div
        className={resizerClass}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整悬浮对话树宽度（双击恢复默认）"
        title="拖动调整对话树宽度（240~560px），双击恢复默认"
        onPointerDown={handleStartResizePanel}
        onDoubleClick={() => props.onCommitFloating({ ...props.floating, width: DEFAULT_TREE_WIDTH })}
      />
    </aside>
  );
}
