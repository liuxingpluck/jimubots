/**
 * 积木 AI 前端主应用外壳与最左侧竖排图标导航栏装配入口：
 * 1. 桌面端取消顶部冗余横栏，主壳最左侧装配 56px 竖排图标栏：
 *    顶部展示「积」品牌徽标与在线绿/红指示灯，中部承载机器人/工作区/清单/知识库导航，
 *    底部收口统一「刷新」(重读配置 + 探活 + 整页重载)、主题切换、交互引导与「设置」全屏工作台；
 * 2. 仅在窄屏移动端（<= 768px）展示极简顶部栏提供侧边栏抽屉触发器，竖排导航自动降级到底部；
 * 3. 全局挂载唯一应用内内容弹窗 InAppContentModal（拦截外链与 ./prompts/ 文档）与交互式新手引导；
 * 4. 挂载方：web/Main.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from './core/ApiClient.ts';
import * as logger from './core/Logger.ts';
import * as botsChatView from './plugins/bots-chat/BotsChatView.tsx';
import * as checklistView from './plugins/checklist/ChecklistView.tsx';
import * as guideModal from './plugins/guide/InteractiveGuideModal.tsx';
import * as knowledgeView from './plugins/knowledge/KnowledgeView.tsx';
import * as settingsView from './plugins/settings/SettingsView.tsx';
import * as workspacesView from './plugins/workspaces/WorkspacesView.tsx';
import * as inAppModal from './shared/InAppContentModal.tsx';
import * as markdownBody from './shared/MarkdownBody.tsx';
import * as pcAuthGate from './shared/PcAuthGate.tsx';
import * as botStoreMod from './stores/BotStore.ts';
import * as chatStoreMod from './stores/ChatStore.ts';
import * as checklistStoreMod from './stores/ChecklistStore.ts';
import * as uiPrefsHelper from './stores/UiPrefsHelper.ts';
import * as uiStoreMod from './stores/UiStore.ts';
import * as workspaceStoreMod from './stores/WorkspaceStore.ts';
import type * as types from './types/Types.ts';
import * as deepLinkUtils from './utils/DeepLinkUtils.ts';

/** 后端健康态静默轮询周期（15 秒）。 */
const HEALTH_POLL_MS = 15_000;

/** 左侧竖排图标导航栏单条入口配置结构。 */
interface IconRailNavItem {
  readonly value: types.ActiveNavTab; /** 导航页签唯一标识 */
  readonly label: string;             /** 无障碍朗读完整中文名称 */
  readonly shortLabel: string;        /** 图标下方展示的 2~3 字短标签 */
  readonly tooltip: string;           /** 鼠标悬停右侧弹出的详细中文提示 */
  readonly icon: react.JSX.Element;   /** Ant Design 图标元素 */
}

/**
 * 鉴权通过后并行拉取服务健康摘要、模型/工具目录、机器人连续流、工作区列表与工作清单。
 * 调用方：AppShell 启动引导与远端鉴权提交回调。
 * @returns 初始化完成承诺。
 */
async function loadInitialAppData(): Promise<void> {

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
  //  2. 按后端能力开关并发加载工作区、工作清单与机器人列表
  //==========================================================
  const latestHealth = botStoreMod.useBotStore.getState().health;
  const workspaceEnabled =
    latestHealth !== undefined
    && (latestHealth.enabledNavs.includes('workspace') || latestHealth.capabilities.workspace);
  const checklistEnabled =
    latestHealth !== undefined
    && (latestHealth.enabledNavs.includes('checklist') || latestHealth.capabilities.checklist === true);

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
  //  3. 为默认锁定的激活机器人加载完整连续聊天流
  //==========================================================
  if (activeBotId.length > 0) {
    await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId, silent: true });
  }
}

/**
 * 渲染全站应用内弹窗委托的 Markdown 正文内容（避免组件循环导入）。
 * @param input 待渲染的 Markdown 正文与可选 20 位会话编号。
 * @returns MarkdownBody 组件元素。
 */
function renderModalMarkdown(input: {
  readonly markdownText: string;  /** Markdown 文本 */
  readonly sessionId?: string;    /** 可选 20 位会话编号 */
}): react.JSX.Element {
  return <markdownBody.MarkdownBody markdownText={input.markdownText} sessionId={input.sessionId} />;
}

/**
 * 主应用外壳：最左侧竖排图标栏、移动端极简顶栏、主业务工作区与全局公共弹窗。
 * 挂载方：本文件导出根组件 App。
 * @returns 应用主体 JSX 元素。
 */
function AppShell(): react.JSX.Element {
  /** 窄屏移动端下业务子侧栏抽屉开关态。 */
  const [mobileSidebarOpen, setMobileSidebarOpen] = react.useState<boolean>(false);
  /** 统一刷新按钮当前是否正在执行刷新与页面重载。 */
  const [refreshing, setRefreshing] = react.useState<boolean>(false);

  const theme = uiStoreMod.useUiStore((state) => state.theme);
  const activeNav = uiStoreMod.useUiStore((state) => state.activeNav);
  const authState = uiStoreMod.useUiStore((state) => state.authState);
  const guideCompleted = uiStoreMod.useUiStore((state) => state.guideCompleted);
  const setActiveNav = uiStoreMod.useUiStore((state) => state.setActiveNav);
  const toggleTheme = uiStoreMod.useUiStore((state) => state.toggleTheme);
  const setGuideOpen = uiStoreMod.useUiStore((state) => state.setGuideOpen);

  const health = botStoreMod.useBotStore((state) => state.health);
  const online = botStoreMod.useBotStore((state) => state.online);

  //==========================================================
  //  1. 挂载全局 401 鉴权监听、首屏数据引导与 15 秒健康探活
  //==========================================================
  react.useEffect(() => {
    const applyDeepLinkNav = (): void => {
      const link = deepLinkUtils.readDeepLinkFromSearch();
      if (link.nav !== undefined) {
        uiStoreMod.useUiStore.getState().setActiveNav({ nav: link.nav });
      }
    };
    applyDeepLinkNav();

    const unsubUnauth = apiClient.onUnauthorized({
      listener: () => {
        uiStoreMod.useUiStore.getState().setUnauthorized();
      },
    });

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

    window.addEventListener('popstate', applyDeepLinkNav);
    window.addEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLinkNav);

    return () => {
      window.clearInterval(timerId);
      window.removeEventListener('popstate', applyDeepLinkNav);
      window.removeEventListener(deepLinkUtils.DEEP_LINK_EVENT, applyDeepLinkNav);
      chatStoreMod.useChatStore.getState().disposePolls();
      unsubUnauth();
    };
  }, []);

  //==========================================================
  //  2. 解析品牌原生提示文案、在线指示灯类名与左侧主导航条目
  //==========================================================
  let versionLabel = '';
  if (health !== undefined && health.version.length > 0) {
    versionLabel = ` v${health.version}`;
  }
  let healthText = '离线';
  let healthDotClass = 'jb-status-dot jb-status-dot--err';
  if (online) {
    healthDotClass = 'jb-status-dot jb-status-dot--ok';
    healthText = '在线';
    if (health !== undefined && health.port > 0) {
      healthText = `在线 :${String(health.port)}`;
    }
  }
  const brandTitle = `积木AI${versionLabel} · ${healthText}`;

  const workspaceNavEnabled =
    health !== undefined && (health.enabledNavs.includes('workspace') || health.capabilities.workspace);
  let checklistNavEnabled = false;
  if (health !== undefined) {
    const explicitChecklist =
      health.enabledNavs.includes('checklist') || health.capabilities.checklist === true;
    const omittedChecklistCap = health.capabilities.checklist === undefined;
    checklistNavEnabled = explicitChecklist || omittedChecklistCap;
  }

  let currentNav = activeNav;
  if (health !== undefined) {
    if (!workspaceNavEnabled && currentNav === 'workspace') {
      currentNav = 'bots';
    }
    if (!checklistNavEnabled && currentNav === 'checklist') {
      currentNav = 'bots';
    }
  }

  const navItems: IconRailNavItem[] = [
    {
      value: 'bots',
      label: '机器人',
      shortLabel: '机器人',
      tooltip: '机器人对话流与思考网',
      icon: <antdIcons.RobotOutlined />,
    },
  ];
  if (workspaceNavEnabled) {
    navItems.push({
      value: 'workspace',
      label: '工作区',
      shortLabel: '工作区',
      tooltip: '多工作区文件与树形对话工作台',
      icon: <antdIcons.FolderOpenOutlined />,
    });
  }
  if (checklistNavEnabled) {
    navItems.push({
      value: 'checklist',
      label: '工作清单',
      shortLabel: '清单',
      tooltip: '工作清单任务与人机进展工作台',
      icon: <antdIcons.CheckSquareOutlined />,
    });
  }
  navItems.push({
    value: 'knowledge',
    label: '知识库',
    shortLabel: '知识库',
    tooltip: '知识库正文沉淀与双链管理',
    icon: <antdIcons.ReadOutlined />,
  });

  let themeShortLabel = '护眼绿';
  let themeTooltip = '切换至低眩光护眼柔绿浅色模式';
  let themeBtnIcon = <antdIcons.SunOutlined />;
  if (theme === 'light') {
    themeShortLabel = '深色';
    themeTooltip = '切换至暗黑科技风';
    themeBtnIcon = <antdIcons.MoonOutlined />;
  }

  const totalGuideCount = guideModal.GUIDE_STEPS.length;
  const doneGuideCount = guideCompleted.length;
  const settingsActive = currentNav === 'settings';
  let settingsAriaCurrent: 'page' | undefined;
  if (settingsActive) {
    settingsAriaCurrent = 'page';
  }

  /**
   * 合并后的唯一刷新动作：
   * 1. 调用 POST ./api/settings/reload（离线时安全忽略错误）；
   * 2. 静默刷新服务端健康态；
   * 3. 触发整页重载（加载最新服务配置、业务数据与热更新前端代码）。
   */
  const handleUnifiedRefresh = async (): Promise<void> => {
    if (refreshing) return;

    setRefreshing(true);
    logger.logLine({
      tag: 'ACTION',
      from: 'App',
      target: 'handleUnifiedRefresh',
      reason: '用户点击左下角统一刷新，重读配置并重载页面',
      detail: `nav=${currentNav}`,
    });
    try {
      await apiClient.reloadSettings();
    } catch {
      // 后端离线或未就绪时忽略配置重载异常，继续健康探测与页面重载
    }
    try {
      await botStoreMod.useBotStore.getState().loadHealth({ silent: true });
    } catch {
      // 忽略健康探针异常并继续整页重载
    }
    setRefreshing(false);
    window.location.reload();
  };

  if (authState !== 'authenticated') {
    return (
      <pcAuthGate.PcAuthGate
        onAuthenticated={() => void loadInitialAppData()}
      />
    );
  }

  //==========================================================
  //  3. 渲染移动端极简顶栏、最左侧竖排图标栏、主业务内容区与全局弹窗
  //==========================================================
  return (
    <div className="jb-app-frame">
      <header className="jb-mobile-topbar" aria-label="移动端顶部导航栏">
        <div className="jb-mobile-topbar__left">
          {currentNav !== 'settings' && (
            <antd.Button
              type="text"
              size="small"
              className="jb-mobile-topbar__trigger"
              icon={<antdIcons.MenuOutlined />}
              aria-label="打开导航抽屉"
              onClick={() => setMobileSidebarOpen(true)}
            />
          )}
          <span className="jb-mobile-topbar__logo" aria-hidden="true">
            积
          </span>
          <span className="jb-mobile-topbar__title">积木AI</span>
        </div>
        <span className="jb-mobile-topbar__health" aria-label="后端服务状态">
          <span className={healthDotClass} aria-hidden="true" />
          <span>{healthText}</span>
        </span>
      </header>

      <div className="jb-main-shell">
        <nav className="jb-icon-rail" aria-label="主功能导航栏">
          <div className="jb-icon-rail__brand" title={brandTitle} aria-label={brandTitle}>
            <span className="jb-icon-rail__logo" aria-hidden="true">
              积
            </span>
            <span className={`jb-icon-rail__status ${healthDotClass}`} aria-hidden="true" />
          </div>

          <div className="jb-icon-rail__list">
            {navItems.map((item) => {
              const isActive = currentNav === item.value;
              let ariaCurrent: 'page' | undefined;
              if (isActive) {
                ariaCurrent = 'page';
              }
              return (
                <antd.Tooltip key={item.value} title={item.tooltip} placement="right">
                  <button
                    type="button"
                    className="jb-icon-rail__item"
                    data-active={isActive}
                    aria-current={ariaCurrent}
                    aria-label={item.label}
                    onClick={() => {
                      if (item.value === 'checklist' && currentNav !== 'checklist') {
                        const selItemId = checklistStoreMod.useChecklistStore.getState().selectedItemId;
                        deepLinkUtils.syncDeepLinkToUrl({ nav: 'checklist', item: selItemId });
                      }
                      if (item.value === 'knowledge' && currentNav !== 'knowledge') {
                        deepLinkUtils.syncDeepLinkToUrl({ nav: 'knowledge' });
                      }
                      if (item.value !== 'checklist' && item.value !== 'knowledge') {
                        deepLinkUtils.syncDeepLinkToUrl({ nav: item.value });
                      }
                      setActiveNav({ nav: item.value });
                      setMobileSidebarOpen(false);
                    }}
                  >
                    <span className="jb-icon-rail__icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    <span className="jb-icon-rail__label">{item.shortLabel}</span>
                  </button>
                </antd.Tooltip>
              );
            })}
          </div>

          <div className="jb-icon-rail__footer">
            <antd.Tooltip title="刷新服务端配置、运行状态并重载页面" placement="right">
              <button
                type="button"
                className="jb-icon-rail__item jb-icon-rail__item--action"
                disabled={refreshing}
                aria-label="刷新并重载"
                onClick={() => void handleUnifiedRefresh()}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true">
                  <antdIcons.ReloadOutlined spin={refreshing} />
                </span>
                <span className="jb-icon-rail__label">刷新</span>
              </button>
            </antd.Tooltip>

            <antd.Tooltip title={themeTooltip} placement="right">
              <button
                type="button"
                className="jb-icon-rail__item jb-icon-rail__item--action"
                aria-label={themeTooltip}
                onClick={toggleTheme}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true">
                  {themeBtnIcon}
                </span>
                <span className="jb-icon-rail__label">{themeShortLabel}</span>
              </button>
            </antd.Tooltip>

            <antd.Tooltip
              title={`打开交互式新手引导 (${String(doneGuideCount)}/${String(totalGuideCount)})`}
              placement="right"
            >
              <button
                type="button"
                className="jb-icon-rail__item jb-icon-rail__item--action"
                aria-label="交互式引导"
                onClick={() => setGuideOpen({ open: true })}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true">
                  <antdIcons.CompassOutlined />
                </span>
                <span className="jb-icon-rail__label">引导</span>
                {doneGuideCount < totalGuideCount && (
                  <span className="jb-icon-rail__badge">
                    {String(doneGuideCount)}/{String(totalGuideCount)}
                  </span>
                )}
              </button>
            </antd.Tooltip>

            <antd.Tooltip title="系统状态、伴生程序、模型思考档位与源码映射设置" placement="right">
              <button
                type="button"
                className="jb-icon-rail__item"
                data-active={settingsActive}
                aria-current={settingsAriaCurrent}
                aria-label="系统设置"
                onClick={() => {
                  deepLinkUtils.syncDeepLinkToUrl({ nav: 'settings' });
                  setActiveNav({ nav: 'settings' });
                  setMobileSidebarOpen(false);
                }}
              >
                <span className="jb-icon-rail__icon" aria-hidden="true">
                  <antdIcons.SettingOutlined />
                </span>
                <span className="jb-icon-rail__label">设置</span>
              </button>
            </antd.Tooltip>
          </div>
        </nav>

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

          {currentNav === 'checklist' && (
            <checklistView.ChecklistView
              mobileSidebarOpen={mobileSidebarOpen}
              onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
            />
          )}

          {currentNav === 'knowledge' && (
            <knowledgeView.KnowledgeView
              mobileSidebarOpen={mobileSidebarOpen}
              onCloseMobileSidebar={() => setMobileSidebarOpen(false)}
            />
          )}

          {currentNav === 'settings' && <settingsView.SettingsView />}
        </div>
      </div>

      <guideModal.InteractiveGuideModal />
      <inAppModal.InAppContentModal renderMarkdown={renderModalMarkdown} />
    </div>
  );
}

/**
 * 顶层根组件：同步绑定 Ant Design 6 主题算法与消息上下文。
 * 挂载方：web/Main.tsx。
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
