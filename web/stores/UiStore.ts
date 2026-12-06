/**
 * 积木 AI 界面全局状态切片（Zustand 5）：
 * 1. 管理暗黑科技风/浅色双主题切换、主导航页签（机器人 / 工作区 / 工作清单 / 知识库 / 系统设置）、交互引导进度与鉴权态；
 * 2. 切离「工作区」视图时自动收起右侧执行轨迹抽屉，确保所有视图默认均无常驻右侧面板；
 * 3. 调用方：App.tsx、SettingsView.tsx、InteractiveGuideModal.tsx、ChatPollHelper.ts、WorkspacesView.tsx。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as prefsHelper from './UiPrefsHelper.ts';

/** 全局界面状态字段与动作契约。 */
export interface UiStoreState {
  /** 当前激活界面主题（默认暗黑科技风 dark-tech）。 */
  readonly theme: types.ThemeMode;
  /** 当前左侧竖排图标栏激活的主导航页签（机器人 / 工作区 / 工作清单 / 知识库 / 系统设置）。 */
  readonly activeNav: types.ActiveNavTab;
  /** 兼容引导弹窗的设置打开标志（与 activeNav === 'settings' 同步）。 */
  readonly settingsOpen: boolean;
  /** 交互式新手引导弹窗是否打开。 */
  readonly guideOpen: boolean;
  /** 当前交互式新手引导停留步骤下标。 */
  readonly guideStepIndex: number;
  /** 已掌握的新手引导步骤 ID 集合。 */
  readonly guideCompleted: readonly string[];
  /** 当前浏览器访问鉴权状态（检测中 / 已通过 / 待输入令牌）。 */
  readonly authState: 'checking' | 'authenticated' | 'unauthorized';
  /** 是否正在提交远端访问令牌校验请求。 */
  readonly authSubmitting: boolean;
  /** 鉴权门禁错误提示文案。 */
  readonly authError: string;
  /** 当前登录用户与鉴权摘要信息快照。 */
  readonly authMe: types.AuthMeResponse | undefined;
  /** 脱敏后的服务端配置快照缓存。 */
  readonly settingsSnapshot: Record<string, unknown> | undefined;
  /** 是否正在拉取脱敏设置快照。 */
  readonly loadingSettings: boolean;
  /** 是否正在请求服务端热重载 config.yaml。 */
  readonly reloadingSettings: boolean;
  /** 从本地 localStorage 缓存恢复首帧主题防止白闪。 */
  readonly initThemeFromCache: () => void;
  /** 在「机器人」「工作区」「工作清单」「知识库」「系统设置」主导航页签之间切换并联动执行轨迹抽屉显隐。 */
  readonly setActiveNav: (input: {
    /** 目标主导航页签标识。 */
    readonly nav: types.ActiveNavTab;
  }) => void;
  /** 切换并持久化界面主题。 */
  readonly setTheme: (input: {
    /** 目标界面主题模式。 */
    readonly theme: types.ThemeMode;
  }) => void;
  /** 在暗黑科技风与极简浅色模式间一键切换。 */
  readonly toggleTheme: () => void;
  /** 打开或关闭右侧系统设置抽屉。 */
  readonly setSettingsOpen: (input: {
    /** 抽屉目标开关态。 */
    readonly open: boolean;
  }) => void;
  /** 打开或关闭交互式新手引导弹窗。 */
  readonly setGuideOpen: (input: {
    /** 弹窗目标开关态。 */
    readonly open: boolean;
  }) => void;
  /** 切换当前新手引导停留步骤下标并持久化。 */
  readonly setGuideStep: (input: {
    /** 目标步骤 0 基下标。 */
    readonly stepIndex: number;
  }) => void;
  /** 将指定新手引导步骤标记为已完成并落盘。 */
  readonly completeGuideStep: (input: {
    /** 目标引导步骤唯一标识。 */
    readonly stepId: string;
  }) => void;
  /** 标记全部新手引导步骤完成并关闭弹窗。 */
  readonly finishGuide: (input: {
    /** 全部引导步骤 ID 列表。 */
    readonly allStepIds: readonly string[];
  }) => void;
  /** 重置全部新手引导学习进度并从第一步重新打开。 */
  readonly resetGuide: () => void;
  /** 校验当前访问鉴权状态并在通过后加载服务端持久化偏好。 */
  readonly checkAuthAndLoadPrefs: () => Promise<boolean>;
  /** 使用输入的远端 Bearer 令牌发起鉴权验证。 */
  readonly loginWithToken: (input: {
    /** 待校验的 Bearer 访问令牌原文。 */
    readonly token: string;
    /** 是否持久化记住登录（默认 true）。 */
    readonly remember?: boolean;
  }) => Promise<boolean>;
  /** 清空鉴权错误提示文案。 */
  readonly clearAuthError: () => void;
  /** 标记为未登录鉴权态以弹出令牌输入门禁卡片。 */
  readonly setUnauthorized: () => void;
  /** 拉取脱敏服务端配置快照供设置抽屉展示。 */
  readonly loadSettingsSnapshot: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 触发服务端热重读 config.yaml 并更新配置快照。 */
  readonly reloadServerConfig: () => Promise<void>;
}

/**
 * 全局界面状态 Zustand 5 Store 实例。
 * 调用方：App.tsx、SettingsView.tsx、InteractiveGuideModal.tsx、ChatPollHelper.ts、WorkspacesView.tsx。
 */
export const useUiStore = zustand.create<UiStoreState>((set, get) => ({
  theme: 'dark-tech',
  activeNav: 'bots',
  settingsOpen: false,
  guideOpen: false,
  guideStepIndex: 0,
  guideCompleted: [],
  authState: 'checking',
  authSubmitting: false,
  authError: '',
  authMe: undefined,
  settingsSnapshot: undefined,
  loadingSettings: false,
  reloadingSettings: false,

  /** 从浏览器 localStorage 快速恢复首帧主题，避免刷新白闪。 */
  initThemeFromCache(): void {
    const resolved = prefsHelper.readCachedThemeMode();
    prefsHelper.applyThemeToDom({ theme: resolved });
    set({ theme: resolved });
  },

  /** 在「机器人」「工作区」「工作清单」「知识库」「系统设置」主导航之间切换，离开工作区时自动收起右侧执行轨迹抽屉。 */
  setActiveNav(input): void {
    const nextSettingsOpen = input.nav === 'settings';
    if (get().activeNav === input.nav && get().settingsOpen === nextSettingsOpen) return;

    set({ activeNav: input.nav, settingsOpen: nextSettingsOpen });
    logger.logLine({
      tag: 'ACTION',
      from: 'UiStore',
      target: 'setActiveNav',
      reason: '用户切换左侧主导航栏',
      detail: input.nav,
    });

    if (input.nav !== 'workspace') {
      sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    }
  },

  /** 切换当前界面主题，同步 DOM 属性、显式动作日志与后端偏好库。 */
  setTheme(input): void {
    const nextTheme = prefsHelper.normalizeThemeMode(input.theme);
    prefsHelper.applyThemeToDom({ theme: nextTheme });
    set({ theme: nextTheme });
    logger.logLine({
      tag: 'ACTION',
      from: 'UiStore',
      target: 'setTheme',
      reason: '用户切换界面外观主题',
      detail: nextTheme,
    });
    void prefsHelper.syncPrefsPatch({ patch: { theme: nextTheme } });
  },

  /** 在暗黑科技风与极简浅色模式间一键切换。 */
  toggleTheme(): void {
    let nextTheme: types.ThemeMode = 'light';
    if (get().theme === 'light') {
      nextTheme = 'dark-tech';
    }
    get().setTheme({ theme: nextTheme });
  },

  /** 兼容调用：打开时跳转至独立「系统设置」全屏工作区页签，关闭时回到机器人主视图。 */
  setSettingsOpen(input): void {
    if (input.open) {
      get().setActiveNav({ nav: 'settings' });
      return;
    }
    if (get().activeNav === 'settings') {
      get().setActiveNav({ nav: 'bots' });
      return;
    }
    if (get().settingsOpen) {
      set({ settingsOpen: false });
    }
  },

  /** 打开或关闭交互式新手引导弹窗。 */
  setGuideOpen(input): void {
    if (get().guideOpen === input.open) return;

    set({ guideOpen: input.open });
  },

  /** 切换当前引导步骤下标并同步持久化至后端偏好库。 */
  setGuideStep(input): void {
    const bounded = Math.max(0, input.stepIndex);
    set({ guideStepIndex: bounded });
    void prefsHelper.syncPrefsPatch({ patch: { guideStepIndex: bounded } });
  },

  /** 将指定引导步骤标记为已完成并同步落盘。 */
  completeGuideStep(input): void {
    const current = get().guideCompleted;
    if (current.includes(input.stepId)) return;

    const nextList = [...current, input.stepId];
    set({ guideCompleted: nextList });
    void prefsHelper.syncPrefsPatch({ patch: { guideCompleted: nextList } });
  },

  /** 标记全部引导步骤完成并关闭引导弹窗。 */
  finishGuide(input): void {
    const mergedSet = new Set<string>(get().guideCompleted);
    for (const stepId of input.allStepIds) {
      mergedSet.add(stepId);
    }
    const nextCompleted = [...mergedSet];
    set({ guideCompleted: nextCompleted, guideOpen: false });
    void prefsHelper.syncPrefsPatch({
      patch: { guideCompleted: nextCompleted, guideStepIndex: 0 },
    });
  },

  /** 重置全部新手引导进度并从第一步重新打开弹窗。 */
  resetGuide(): void {
    set({ guideCompleted: [], guideStepIndex: 0, guideOpen: true });
    void prefsHelper.syncPrefsPatch({
      patch: { guideCompleted: [], guideStepIndex: 0 },
    });
  },

  /** 清空登录门禁错误提示文本。 */
  clearAuthError(): void {
    if (get().authError.length === 0) return;

    set({ authError: '' });
  },

  /** 探测当前浏览器鉴权身份，鉴权通过后同步拉取持久化界面偏好。 */
  async checkAuthAndLoadPrefs(): Promise<boolean> {
    try {
      const authMe = await apiClient.fetchAuthMe({ silent: true });
      if (authMe.authenticated !== true) {
        apiClient.saveAuthToken({ token: '' });
        set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false });
        return false;
      }
      set({ authState: 'authenticated', authMe, authError: '', authSubmitting: false });
    } catch {
      set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false });
      return false;
    }

    const loaded = await prefsHelper.loadNormalizedPreferences({ fallbackTheme: get().theme });
    if (loaded !== undefined) {
      set(loaded);
    }
    return true;
  },

  /** 提交远端访问 Bearer 令牌并探测 ./api/auth/me 验证身份，通过后加载偏好并解锁主界面。 */
  async loginWithToken(input): Promise<boolean> {
    const cleanToken = input.token.trim();
    if (cleanToken.length === 0) {
      set({ authError: '请输入访问令牌' });
      return false;
    }

    set({ authSubmitting: true, authError: '' });
    apiClient.saveAuthToken({ token: cleanToken, remember: input.remember });

    try {
      const authMe = await apiClient.fetchAuthMe({ silent: false });
      if (authMe.authenticated !== true) {
        apiClient.saveAuthToken({ token: '' });
        set({
          authState: 'unauthorized',
          authMe: undefined,
          authSubmitting: false,
          authError: '令牌未通过校验，请核对 server.token 后重试',
        });
        return false;
      }

      set({
        authState: 'authenticated',
        authMe,
        authSubmitting: false,
        authError: '',
      });
      logger.logLine({
        tag: 'ACTION',
        from: 'UiStore',
        target: 'loginWithToken',
        reason: '公网 PC 端令牌鉴权登录成功',
        detail: authMe.role,
      });
      const loaded = await prefsHelper.loadNormalizedPreferences({ fallbackTheme: get().theme });
      if (loaded !== undefined) {
        set(loaded);
      }
      return true;
    } catch (err: unknown) {
      apiClient.saveAuthToken({ token: '' });
      set({
        authState: 'unauthorized',
        authMe: undefined,
        authSubmitting: false,
        authError: errorUtils.extractErrorMessage({
          err,
          fallback: '令牌校验失败，请确认访问令牌正确且服务在线',
        }),
      });
      return false;
    }
  },

  /** 收到 HTTP 401 响应时清理失效令牌并切换为未鉴权态以弹出登录门禁卡片。 */
  setUnauthorized(): void {
    if (get().authState === 'unauthorized') return;

    apiClient.saveAuthToken({ token: '' });
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({
      authState: 'unauthorized',
      authMe: undefined,
      authSubmitting: false,
      authError: '访问令牌未配置或已失效，请重新验证',
    });
  },

  /** 拉取脱敏服务端配置快照供系统设置抽屉展示。 */
  async loadSettingsSnapshot(input): Promise<void> {
    set({ loadingSettings: true });
    try {
      const silent = input !== undefined && input.silent === true;
      const settings = await apiClient.fetchSettings({ silent });
      set({ settingsSnapshot: settings, loadingSettings: false });
    } catch {
      set({ loadingSettings: false });
    }
  },

  /** 触发服务端热重读 config.yaml 并刷新脱敏配置快照。 */
  async reloadServerConfig(): Promise<void> {
    set({ reloadingSettings: true });
    try {
      const settings = await apiClient.reloadSettings();
      set({ settingsSnapshot: settings, reloadingSettings: false });
    } catch {
      set({ reloadingSettings: false });
    }
  },
}));
