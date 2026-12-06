/**
 * 积木 AI 独立手机端根应用组件（390×844 触控优先 + 暗黑科技/浅色双主题）：
 * 1. 管理首屏令牌鉴权门禁（MobileAuthGate）、全局 401 监听、15 秒服务健康探活与按页签精准刷新；
 * 2. 统一装配紧凑单行顶栏（MobileTopBar）、三主视图（机器人 / 工作区 / 清单）、底部安全区导航栏（MobileBottomNav）
 *    与全屏 5 层树形执行轨迹弹层（MobileTraceOverlay）；
 * 3. 挂载方：web-mobile/Main.tsx。
 */
import * as antd from 'antd';
import zhCN from 'antd/locale/zh_CN';
import * as react from 'react';
import * as mobileAuthGate from './components/MobileAuthGate.tsx';
import * as mobileBottomNav from './components/MobileBottomNav.tsx';
import * as mobileTopBar from './components/MobileTopBar.tsx';
import * as apiClient from './core/ApiClient.ts';
import * as logger from './core/Logger.ts';
import * as mobileTraceOverlay from './shared/MobileTraceOverlay.tsx';
import * as botStoreMod from './stores/BotStore.ts';
import * as chatStoreMod from './stores/ChatStore.ts';
import * as checklistStoreMod from './stores/ChecklistStore.ts';
import * as sessionLogStoreMod from './stores/SessionLogStore.ts';
import * as uiPrefsHelper from './stores/UiPrefsHelper.ts';
import * as uiStoreMod from './stores/UiStore.ts';
import * as workspaceStoreMod from './stores/WorkspaceStore.ts';
import * as mobileBotsView from './views/bots/MobileBotsView.tsx';
import * as mobileChecklistView from './views/checklist/MobileChecklistView.tsx';
import * as mobileWorkspacesView from './views/workspaces/MobileWorkspacesView.tsx';

/** 后端健康状态静默轮询周期（15 秒，页面切至后台时自动跳过）。 */
const HEALTH_POLL_MS = 15_000;

/**
 * 鉴权通过后并行拉取服务健康摘要、模型/工具目录、机器人连续聊天流、工作区与工作清单。
 * 调用方：MobileAppShell 启动引导与远端令牌登录成功回调。
 * @returns 初始化数据拉取完成承诺。
 */
async function loadInitialMobileData(): Promise<void> {

  //==========================================================
  //  1. 并行拉取后端健康摘要与全局模型/工具基础目录
  //==========================================================
  const botStore = botStoreMod.useBotStore.getState();
  await Promise.all([
    botStore.loadHealth({ silent: true }),
    botStore.loadModels({ silent: true }),
    botStore.loadTools({ silent: true }),
  ]);

  //==========================================================
  //  2. 按后端能力开关并发加载工作区、工作清单与机器人清单
  //==========================================================
  const health = botStoreMod.useBotStore.getState().health;
  const workspaceEnabled =
    health !== undefined
    && (health.enabledNavs.includes('workspace') || health.capabilities.workspace !== false);
  const checklistEnabled =
    health !== undefined
    && (health.enabledNavs.includes('checklist') || health.capabilities.checklist !== false);

  let wsPromise: Promise<string> = Promise.resolve('');
  if (workspaceEnabled) {
    wsPromise = workspaceStoreMod.useWorkspaceStore.getState().loadWorkspaces({ silent: true });
  }
  let checklistPromise: Promise<void> = Promise.resolve();
  if (checklistEnabled) {
    checklistPromise = checklistStoreMod.useChecklistStore.getState().loadItems({ silent: true });
  }

  const activeBotId = await botStore.loadBots({ silent: true });
  await Promise.all([wsPromise, checklistPromise]);

  //==========================================================
  //  3. 为默认锁定激活机器人加载完整连续聊天流
  //==========================================================
  if (activeBotId.length > 0) {
    await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId, silent: true });
  }
}

/**
 * 顶栏全局「刷新」按钮唯一收口：按当前激活底部页签精准刷新对应 Store，避免跨页签重复请求。
 * 调用方：MobileAppShell 传递给 MobileTopBar。
 * @returns 本轮激活视图刷新完成承诺。
 */
async function refreshActiveMobileView(): Promise<void> {

  //==========================================================
  //  1. 记录显式刷新动作并刷新健康状态与基础目录
  //==========================================================
  const uiState = uiStoreMod.useUiStore.getState();
  const currentNav = uiState.activeNav;
  logger.logLine({
    tag: 'ACTION',
    from: 'MobileApp',
    target: 'refreshActiveMobileView',
    reason: '用户在手机端点击顶栏刷新当前视图',
    detail: `nav=${currentNav}`,
  });

  const botStore = botStoreMod.useBotStore.getState();
  const tasks: Array<Promise<unknown>> = [
    botStore.loadHealth(),
    botStore.loadModels({ silent: true }),
    botStore.loadTools({ silent: true }),
  ];

  //==========================================================
  //  2. 按当前激活主导航精准分发对应业务刷新任务
  //==========================================================
  if (currentNav === 'bots') {
    const refreshBotsTask = async (): Promise<void> => {
      const activeBotId = await botStore.loadBots();
      if (activeBotId.length === 0) return;

      await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId });
    };
    tasks.push(refreshBotsTask());
  }

  if (currentNav === 'workspace') {
    const refreshWorkspaceTask = async (): Promise<void> => {
      const wsStore = workspaceStoreMod.useWorkspaceStore.getState();
      const activeWsId = await wsStore.loadWorkspaces({ silent: false });
      if (activeWsId.length === 0) return;

      const wsTasks: Array<Promise<unknown>> = [
        wsStore.loadWorkspaceMap({ workspaceId: activeWsId, silent: false }),
      ];
      if (wsStore.filesDrawerOpen) {
        wsTasks.push(
          wsStore.loadWorkspaceFiles({
            workspaceId: activeWsId,
            subPath: wsStore.filesPath,
            silent: true,
          }),
        );
      }
      await Promise.all(wsTasks);
    };
    tasks.push(refreshWorkspaceTask());
  }

  if (currentNav === 'checklist') {
    tasks.push(checklistStoreMod.useChecklistStore.getState().loadItems({ silent: false }));
  }

  const logState = sessionLogStoreMod.useSessionLogStore.getState();
  if (logState.open) {
    tasks.push(logState.refreshSessionLog({ silent: true }));
  }

  await Promise.all(tasks);
}

/**
 * 手机端应用主壳体：处理鉴权门禁、15 秒探活与三栏业务视图装配。
 * 挂载方：本文件导出根组件 App。
 * @returns 登录门禁或完整手机端工作台 JSX 元素。
 */
function MobileAppShell(): react.JSX.Element {
  const activeNav = uiStoreMod.useUiStore((state) => state.activeNav);
  const authState = uiStoreMod.useUiStore((state) => state.authState);
  const health = botStoreMod.useBotStore((state) => state.health);

  //==========================================================
  //  1. 挂载全局 401 退回监听、启动鉴权探测与 15 秒探活定时器
  //==========================================================
  react.useEffect(() => {
    const unsubUnauth = apiClient.onUnauthorized({
      listener: () => {
        chatStoreMod.useChatStore.getState().disposePolls();
        uiStoreMod.useUiStore.getState().setUnauthorized();
      },
    });

    const bootstrap = async (): Promise<void> => {
      const verified = await uiStoreMod.useUiStore.getState().checkAuthAndLoadPrefs();
      if (!verified) return;

      await loadInitialMobileData();
    };
    void bootstrap();

    const timerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (uiStoreMod.useUiStore.getState().authState !== 'authenticated') return;

      void botStoreMod.useBotStore.getState().loadHealth({ silent: true });
    }, HEALTH_POLL_MS);

    return () => {
      window.clearInterval(timerId);
      chatStoreMod.useChatStore.getState().disposePolls();
      unsubUnauth();
    };
  }, []);

  if (authState !== 'authenticated') {
    return (
      <mobileAuthGate.MobileAuthGate
        onAuthenticated={() => void loadInitialMobileData()}
      />
    );
  }

  //==========================================================
  //  2. 依据服务端能力门控解析生效导航并渲染顶栏、内容区、底栏与轨迹弹层
  //==========================================================
  const workspaceEnabled = health === undefined || health.capabilities.workspace !== false;
  const checklistEnabled = health === undefined || health.capabilities.checklist !== false;

  let currentNav = activeNav;
  if (!workspaceEnabled && currentNav === 'workspace') {
    currentNav = 'bots';
  }
  if (!checklistEnabled && currentNav === 'checklist') {
    currentNav = 'bots';
  }

  return (
    <div className="jb-m-app-shell">
      <mobileTopBar.MobileTopBar onRefreshActiveView={refreshActiveMobileView} />

      <main className="jb-m-main">
        {currentNav === 'bots' && <mobileBotsView.MobileBotsView />}
        {currentNav === 'workspace' && <mobileWorkspacesView.MobileWorkspacesView />}
        {currentNav === 'checklist' && <mobileChecklistView.MobileChecklistView />}
      </main>

      <mobileBottomNav.MobileBottomNav />
      <mobileTraceOverlay.MobileTraceOverlay />
    </div>
  );
}

/**
 * 独立手机端顶层根组件：同步绑定 Ant Design 6 中文语言包、双主题算法与消息上下文。
 * 挂载方：web-mobile/Main.tsx。
 * @returns 手机端根应用 JSX 元素。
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
    <antd.ConfigProvider locale={zhCN} theme={{ algorithm, token }}>
      <antd.App>
        <MobileAppShell />
      </antd.App>
    </antd.ConfigProvider>
  );
}
