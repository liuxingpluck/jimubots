/**
 * 积木 AI 新前端主应用外壳与顶栏装配入口：
 * 1. 挂载 WebBus 并注册 bots-chat、settings、guide 三大核心插件；
 * 2. 提供清爽顶栏（品牌、健康状态、主题一键切换、全局刷新、交互引导与设置）；
 * 3. 联动 Ant Design 6 ConfigProvider 亮暗算法与 Sass 主题令牌。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from './core/ApiClient.ts';
import * as webBusMod from './core/WebBus.ts';
import * as botsChatView from './plugins/bots-chat/BotsChatView.tsx';
import * as botsChatPlugin from './plugins/bots-chat/Index.ts';
import * as sessionLogDrawer from './plugins/bots-chat/SessionLogDrawer.tsx';
import * as guidePlugin from './plugins/guide/Index.ts';
import * as guideModal from './plugins/guide/InteractiveGuideModal.tsx';
import * as sessionMapPlugin from './plugins/session-map/Index.ts';
import * as settingsPlugin from './plugins/settings/Index.ts';
import * as settingsDrawer from './plugins/settings/SettingsDrawer.tsx';
import * as workspacesPlugin from './plugins/workspaces/Index.ts';
import * as workspacesView from './plugins/workspaces/WorkspacesView.tsx';
import * as botStoreMod from './stores/BotStore.ts';
import * as chatStoreMod from './stores/ChatStore.ts';
import * as uiPrefsHelper from './stores/UiPrefsHelper.ts';
import * as uiStoreMod from './stores/UiStore.ts';
import * as workspaceStoreMod from './stores/WorkspaceStore.ts';

/** 后端健康态静默轮询周期（15 秒）。 */
const HEALTH_POLL_MS = 15_000;

/**
 * 鉴权通过后并行拉取服务健康摘要、模型/工具目录、机器人连续流与工作区列表。
 * @returns 初始化完成承诺。
 */
async function loadInitialAppData(): Promise<void> {
  const botStore = botStoreMod.useBotStore.getState();
  await Promise.all([
    botStore.loadHealth({ silent: true }),
    botStore.loadModels({ silent: true }),
    botStore.loadTools({ silent: true }),
  ]);
  const latestHealth = botStoreMod.useBotStore.getState().health;
  const workspaceEnabled =
    latestHealth !== undefined
    && (latestHealth.enabledNavs.includes('workspace') || latestHealth.capabilities.workspace);
  let wsPromise: Promise<string> = Promise.resolve('');
  if (workspaceEnabled) {
    wsPromise = workspaceStoreMod.useWorkspaceStore.getState().loadWorkspaces({ silent: true });
  }
  const activeBotId = await botStore.loadBots({ silent: true });
  await wsPromise;
  if (activeBotId.length > 0) {
    await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId, silent: true });
  }
}

/**
 * 主界面顶栏与业务插件承载容器。
 * @returns 应用主体 JSX 元素。
 */
function AppShell(): react.JSX.Element {
  const [mobileSidebarOpen, setMobileSidebarOpen] = react.useState<boolean>(false);
  const [authTokenDraft, setAuthTokenDraft] = react.useState<string>('');
  const [authSubmitting, setAuthSubmitting] = react.useState<boolean>(false);

  const theme = uiStoreMod.useUiStore((state) => state.theme);
  const activeNav = uiStoreMod.useUiStore((state) => state.activeNav);
  const authState = uiStoreMod.useUiStore((state) => state.authState);
  const guideCompleted = uiStoreMod.useUiStore((state) => state.guideCompleted);
  const setActiveNav = uiStoreMod.useUiStore((state) => state.setActiveNav);
  const toggleTheme = uiStoreMod.useUiStore((state) => state.toggleTheme);
  const triggerGlobalRefresh = uiStoreMod.useUiStore((state) => state.triggerGlobalRefresh);

  const health = botStoreMod.useBotStore((state) => state.health);
  const online = botStoreMod.useBotStore((state) => state.online);

  react.useEffect(() => {
    const cleanups: Array<() => void> = [];
    cleanups.push(botsChatPlugin.registerBotsChatPlugin({ bus: webBusMod.webBus }));
    cleanups.push(sessionMapPlugin.registerSessionMapPlugin({ bus: webBusMod.webBus }));
    cleanups.push(workspacesPlugin.registerWorkspacesPlugin({ bus: webBusMod.webBus }));
    cleanups.push(settingsPlugin.registerSettingsPlugin({ bus: webBusMod.webBus }));
    cleanups.push(guidePlugin.registerGuidePlugin({ bus: webBusMod.webBus }));

    const unsubUnauth = apiClient.onUnauthorized({
      listener: () => {
        uiStoreMod.useUiStore.getState().setUnauthorized();
      },
    });
    cleanups.push(unsubUnauth);

    const bootstrap = async (): Promise<void> => {
      const uiStore = uiStoreMod.useUiStore.getState();
      const verified = await uiStore.checkAuthAndLoadPrefs();
      if (!verified) return;

      await loadInitialAppData();
    };
    void bootstrap();

    const timerId = window.setInterval(() => {
      if (uiStoreMod.useUiStore.getState().authState === 'authenticated') {
        void botStoreMod.useBotStore.getState().loadHealth({ silent: true });
      }
    }, HEALTH_POLL_MS);

    return () => {
      window.clearInterval(timerId);
      chatStoreMod.useChatStore.getState().disposeStream();
      for (const cleanupFn of cleanups) {
        cleanupFn();
      }
    };
  }, []);

  let versionLabel = '';
  let healthText = '离线';
  let healthDotClass = 'jb-status-dot jb-status-dot--err';
  if (health !== undefined && health.version.length > 0) {
    versionLabel = `v${health.version}`;
  }
  if (online) {
    healthDotClass = 'jb-status-dot jb-status-dot--ok';
    healthText = '在线';
    if (health !== undefined && health.port > 0) {
      healthText = `在线 :${String(health.port)}`;
    }
  }

  const workspaceNavEnabled =
    health !== undefined && (health.enabledNavs.includes('workspace') || health.capabilities.workspace);
  let currentNav = activeNav;
  if (!workspaceNavEnabled && currentNav === 'workspace') {
    currentNav = 'bots';
  }

  let themeBtnLabel = '浅色模式';
  let themeBtnIcon = <antdIcons.SunOutlined />;
  if (theme === 'light') {
    themeBtnLabel = '暗黑科技';
    themeBtnIcon = <antdIcons.MoonOutlined />;
  }

  const totalGuideCount = guideModal.GUIDE_STEPS.length;
  const doneGuideCount = guideCompleted.length;

  /** 提交远端访问 Bearer 令牌并重新初始化界面数据。 */
  const handleSubmitToken = async (): Promise<void> => {
    const clean = authTokenDraft.trim();
    if (clean.length === 0 || authSubmitting) return;

    setAuthSubmitting(true);
    try {
      apiClient.saveAuthToken({ token: clean });
      const ok = await uiStoreMod.useUiStore.getState().checkAuthAndLoadPrefs();
      if (ok) {
        await loadInitialAppData();
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  return (
    <div className="jb-app-frame">
      <header className="jb-topbar">
        <div className="jb-topbar__left">
          <antd.Button
            type="text"
            size="small"
            className="jb-topbar__mobile-trigger"
            icon={<antdIcons.MenuOutlined />}
            aria-label="打开导航抽屉"
            onClick={() => setMobileSidebarOpen(true)}
          />
          <div className="jb-topbar__brand">
            <span className="jb-topbar__logo" aria-hidden="true">
              积
            </span>
            <h1 className="jb-topbar__title">积木AI</h1>
          </div>
          {versionLabel.length > 0 && <span className="jb-topbar__version">{versionLabel}</span>}
          <span className="jb-topbar__health" aria-label="后端服务状态">
            <span className={healthDotClass} aria-hidden="true" />
            <span>{healthText}</span>
          </span>
          {workspaceNavEnabled && (
            <nav className="jb-topbar__nav" aria-label="主功能导航">
              <antd.Segmented
                size="small"
                value={currentNav}
                options={[
                  { label: '机器人', value: 'bots', icon: <antdIcons.RobotOutlined /> },
                  { label: '工作区', value: 'workspace', icon: <antdIcons.FolderOpenOutlined /> },
                ]}
                onChange={(val) => {
                  if (val === 'bots' || val === 'workspace') {
                    setActiveNav({ nav: val });
                    setMobileSidebarOpen(false);
                  }
                }}
              />
            </nav>
          )}
        </div>

        <div className="jb-topbar__actions">
          <antd.Tooltip title="切换暗黑科技风与极简浅色主题">
            <antd.Button
              size="small"
              icon={themeBtnIcon}
              aria-label="切换界面主题"
              onClick={toggleTheme}
            >
              {themeBtnLabel}
            </antd.Button>
          </antd.Tooltip>

          <antd.Tooltip title="刷新服务状态、机器人与连续对话流">
            <antd.Button
              size="small"
              icon={<antdIcons.ReloadOutlined />}
              aria-label="全局刷新"
              onClick={triggerGlobalRefresh}
            >
              刷新
            </antd.Button>
          </antd.Tooltip>

          <antd.Tooltip title="打开 4 步交互式新手引导">
            <antd.Button
              size="small"
              icon={<antdIcons.CompassOutlined />}
              aria-label="交互式引导"
              onClick={() => {
                void webBusMod.webBus.callAction({
                  from: 'Topbar',
                  plugin: 'guide',
                  action: 'openGuide',
                  reason: '用户点击顶栏打开交互式引导',
                });
              }}
            >
              引导 {String(doneGuideCount)}/{String(totalGuideCount)}
            </antd.Button>
          </antd.Tooltip>

          <antd.Tooltip title="查看服务插件、三轨日志路径与脱敏配置">
            <antd.Button
              size="small"
              icon={<antdIcons.SettingOutlined />}
              aria-label="打开系统设置"
              onClick={() => {
                void webBusMod.webBus.callAction({
                  from: 'Topbar',
                  plugin: 'settings',
                  action: 'openDrawer',
                  reason: '用户点击顶栏打开设置抽屉',
                });
              }}
            >
              设置
            </antd.Button>
          </antd.Tooltip>
        </div>
      </header>

      <div className="jb-main-shell">
        <div className="jb-main-content">
          {currentNav === 'bots' && (
            <botsChatView.BotsChatView
              mobileSidebarOpen={mobileSidebarOpen}
              onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
            />
          )}

          {currentNav === 'workspace' && (
            <workspacesView.WorkspacesView
              mobileSidebarOpen={mobileSidebarOpen}
              onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
            />
          )}
        </div>

        <sessionLogDrawer.SessionLogDrawer />
      </div>

      <settingsDrawer.SettingsDrawer />
      <guideModal.InteractiveGuideModal />

      <antd.Modal
        open={authState === 'unauthorized'}
        title="远端访问鉴权"
        closable={false}
        maskClosable={false}
        onOk={() => void handleSubmitToken()}
        confirmLoading={authSubmitting}
        okText="验证并进入"
        cancelButtonProps={{ style: { display: 'none' } }}
      >
        <p>当前访问来源非本机回环地址，请输入 config.yaml 中配置的 server.token。</p>
        <antd.Input.Password
          value={authTokenDraft}
          placeholder="输入 Bearer 访问令牌…"
          onChange={(ev) => setAuthTokenDraft(ev.target.value)}
          onPressEnter={() => void handleSubmitToken()}
        />
      </antd.Modal>
    </div>
  );
}

/**
 * 顶层根组件：同步绑定 Ant Design 6 主题算法与消息上下文。
 * @returns 根应用 JSX 元素。
 */
export function App(): react.JSX.Element {
  const theme = uiStoreMod.useUiStore((state) => state.theme);
  const initThemeFromCache = uiStoreMod.useUiStore((state) => state.initThemeFromCache);

  react.useEffect(() => {
    initThemeFromCache();
  }, [initThemeFromCache]);

  let algorithm = antd.theme.darkAlgorithm;
  if (theme === 'light') {
    algorithm = antd.theme.defaultAlgorithm;
  }
  const token = uiPrefsHelper.ANTD_TOKENS_BY_THEME[theme];

  return (
    <antd.ConfigProvider theme={{ algorithm, token }}>
      <antd.App>
        <AppShell />
      </antd.App>
    </antd.ConfigProvider>
  );
}
