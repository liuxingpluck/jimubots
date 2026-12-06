/**
 * 积木 AI 独立手机端紧凑单行全局顶栏（~48px + 安全区适配）：
 * 1. 左侧呈现当前主视图标题与服务端在线指示点；
 * 2. 右侧紧凑集成浅色/暗黑科技主题切换、主动刷新当前页数据与远端安全登出按钮；
 * 3. 挂载方：web-mobile/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../core/ApiClient.ts';
import * as botStoreMod from '../stores/BotStore.ts';
import * as uiStoreMod from '../stores/UiStore.ts';
import type * as types from '../types/Types.ts';

/** 全局顶栏组件属性契约。 */
export interface MobileTopBarProps {
  /** 点击刷新按钮时刷新当前激活视图数据回调。 */
  readonly onRefreshActiveView: () => Promise<void>;
}

/** 底部主导航到顶栏中文标题的映射表。 */
const NAV_TITLE_MAP: Readonly<Record<types.MobileNavId, string>> = {
  bots: '机器人',
  workspace: '工作区',
  checklist: '工作清单',
};

/**
 * 渲染手机端单行紧凑全局顶栏。
 * 挂载方：web-mobile/App.tsx。
 * @param props 主动刷新回调。
 * @returns 顶栏 header JSX 元素。
 */
export function MobileTopBar(props: MobileTopBarProps): react.JSX.Element {
  const [refreshing, setRefreshing] = react.useState<boolean>(false);

  const activeNav = uiStoreMod.useUiStore((state) => state.activeNav);
  const theme = uiStoreMod.useUiStore((state) => state.theme);
  const authMe = uiStoreMod.useUiStore((state) => state.authMe);
  const toggleTheme = uiStoreMod.useUiStore((state) => state.toggleTheme);
  const logout = uiStoreMod.useUiStore((state) => state.logout);
  const online = botStoreMod.useBotStore((state) => state.online);

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return;

    setRefreshing(true);
    try {
      await props.onRefreshActiveView();
    } finally {
      setRefreshing(false);
    }
  };

  let statusClass = 'jb-m-topbar__dot is-offline';
  let statusText = '离线';
  if (online) {
    statusClass = 'jb-m-topbar__dot is-online';
    statusText = '在线';
  }

  let themeIcon = <antdIcons.SunOutlined />;
  let themeLabel = '切换浅色主题';
  if (theme === 'light') {
    themeIcon = <antdIcons.MoonOutlined />;
    themeLabel = '切换暗黑科技主题';
  }

  const showLogout =
    (authMe !== undefined && !authMe.isLocal)
    || apiClient.getSavedAuthToken().length > 0;

  return (
    <header className="jb-m-topbar">
      <div className="jb-m-topbar__left">
        <span className="jb-m-topbar__brand" aria-hidden="true">
          <antdIcons.CodeSandboxOutlined />
        </span>
        <span className="jb-m-topbar__title">{NAV_TITLE_MAP[activeNav]}</span>
        <span className={statusClass} title={`服务状态：${statusText}`} aria-label={statusText} />
      </div>

      <div className="jb-m-topbar__actions">
        <button
          type="button"
          className="jb-m-icon-btn"
          aria-label={themeLabel}
          title={themeLabel}
          onClick={toggleTheme}
        >
          {themeIcon}
        </button>

        <button
          type="button"
          className="jb-m-icon-btn"
          aria-label="刷新当前视图"
          title="刷新当前视图"
          onClick={() => void handleRefresh()}
        >
          <antdIcons.ReloadOutlined spin={refreshing} />
        </button>

        {showLogout && (
          <antd.Popconfirm
            title="退出远端登录？"
            description="将清除本地保存的访问令牌并返回验证页。"
            okText="退出"
            cancelText="取消"
            onConfirm={logout}
          >
            <button
              type="button"
              className="jb-m-icon-btn jb-m-icon-btn--danger"
              aria-label="退出登录"
              title="退出登录"
            >
              <antdIcons.LogoutOutlined />
            </button>
          </antd.Popconfirm>
        )}
      </div>
    </header>
  );
}
