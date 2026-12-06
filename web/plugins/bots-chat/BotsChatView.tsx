/**
 * 积木 AI 对话插件主视图组件：
 * 桌面端呈现左侧「机器人」列表与右侧统一连续聊天流双栏全宽屏布局（默认无常驻右侧面板），
 * 点击顶部机器人头像/名称时按需滑出右侧专属管理面板 BotConfigDrawer。
 * 挂载方：web/App.tsx。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as paneResize from '../../shared/PaneResizeHook.ts';
import * as botConfigDrawer from './BotConfigDrawer.tsx';
import * as botSidebar from './BotSidebar.tsx';
import * as chatPane from './ChatPane.tsx';

/** 对话视图组件属性。 */
export interface BotsChatViewProps {
  /** 窄屏模式下侧边栏抽屉开关。 */
  readonly mobileSidebarOpen: boolean;
  /** 关闭窄屏侧边栏抽屉回调。 */
  readonly onCloseMobileSidebar: () => void;
}

/**
 * 组装 bots-chat 插件完整工作区界面。
 * 挂载方：web/App.tsx。
 * @param props 对话视图组件属性。
 * @returns 双栏对话视图与轨迹日志抽屉 JSX 元素。
 */
export function BotsChatView(props: BotsChatViewProps): react.JSX.Element {

  //==========================================================
  //  1. 绑定左侧机器人侧栏可拖宽控制句柄、管理抽屉开关态与动态类名
  //==========================================================
  /** 右侧机器人专属管理面板按需开关态（默认收起，保持聊天区全宽屏）。 */
  const [configOpen, setConfigOpen] = react.useState<boolean>(false);

  const sidebarResize = paneResize.usePaneResize({
    storageKey: paneResize.SIDEBAR_WIDTH_STORAGE_KEY,
    defaultWidth: paneResize.DEFAULT_SIDEBAR_WIDTH,
    minWidth: paneResize.MIN_SIDEBAR_WIDTH,
    getMaxWidth: () => paneResize.MAX_SIDEBAR_WIDTH,
    edge: 'right',
  });

  let sidebarClass = 'jb-sidebar';
  let resizerClass = 'jb-pane-resizer jb-pane-resizer--right';
  if (sidebarResize.isResizing) {
    sidebarClass += ' is-resizing';
    resizerClass += ' is-active';
  }

  //==========================================================
  //  2. 渲染左侧机器人栏、移动端 Drawer 与右侧主对话流区
  //==========================================================
  return (
    <div className="jb-workspace">
      <aside
        className={sidebarClass}
        style={{ width: sidebarResize.width, flexBasis: sidebarResize.width }}
        aria-label="机器人侧边栏"
      >
        <botSidebar.BotSidebar />
        <div
          className={resizerClass}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整左侧栏宽度（双击恢复默认）"
          title="拖动调整左侧栏宽度，双击恢复默认"
          onPointerDown={sidebarResize.handlePointerDown}
          onDoubleClick={sidebarResize.handleResetWidth}
        />
      </aside>

      <antd.Drawer
        title="机器人列表"
        placement="left"
        size={288}
        open={props.mobileSidebarOpen}
        onClose={props.onCloseMobileSidebar}
        styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', height: '100%' } }}
      >
        <botSidebar.BotSidebar onAfterSelect={props.onCloseMobileSidebar} />
      </antd.Drawer>

      <chatPane.ChatPane
        configOpen={configOpen}
        onToggleConfig={() => setConfigOpen((prev) => !prev)}
      />

      <botConfigDrawer.BotConfigDrawer open={configOpen} onClose={() => setConfigOpen(false)} />
    </div>
  );
}
