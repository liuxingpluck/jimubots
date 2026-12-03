/**
 * 积木 AI 对话插件主视图组件：
 * 桌面端呈现左侧「机器人」列表与右侧统一连续聊天流双栏布局（无冗余左侧会话列表），
 * 挂载移动端机器人抽屉与点击消息展开的单会话完整执行轨迹日志抽屉。
 */
import * as antd from 'antd';
import * as react from 'react';
import * as botSidebar from './BotSidebar.tsx';
import * as chatPane from './ChatPane.tsx';
import * as sessionLogDrawer from './SessionLogDrawer.tsx';

/** 对话视图组件属性。 */
export interface BotsChatViewProps {
  readonly mobileSidebarOpen: boolean;          /** 窄屏模式下侧边栏抽屉开关 */
  readonly onCloseMobileSidebar: () => void;    /** 关闭窄屏侧边栏抽屉回调 */
}

/**
 * 组装 bots-chat 插件完整工作区界面。
 * @param props 对话视图组件属性。
 * @returns 双栏对话视图与轨迹日志抽屉 JSX 元素。
 */
export function BotsChatView(props: BotsChatViewProps): react.JSX.Element {
  return (
    <div className="jb-workspace">
      <aside className="jb-sidebar" aria-label="机器人侧边栏">
        <botSidebar.BotSidebar />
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

      <chatPane.ChatPane />
      <sessionLogDrawer.SessionLogDrawer />
    </div>
  );
}
