/**
 * 积木 AI 独立手机端全局界面与公网 Bearer 鉴权状态切片（Zustand 5）：
 * 1. 管理暗黑科技风/浅色双主题切换、底部三栏主导航（机器人 / 工作区 / 清单）、登录门禁与 401 退回；
 * 2. 登录门禁通过 `/api/auth/me` 验证令牌，失败时展示简洁明确中文提示并在输入变更或登出时清空；
 * 3. 调用方：web-mobile/App.tsx、MobileAuthGate.tsx、MobileTopBar.tsx、MobileBottomNav.tsx、JumpHelper.ts。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as prefsHelper from './UiPrefsHelper.ts';

/** 手机端全局界面状态字段与动作契约。 */
export interface UiStoreState {
  /** 当前激活界面主题（默认暗黑科技风 dark-tech）。 */
  readonly theme: types.ThemeMode;
  /** 当前底部三栏激活的主导航页签（机器人 / 工作区 / 清单）。 */
  readonly activeNav: types.MobileNavId;
  /** 当前访问鉴权状态（检测中 / 已通过 / 待输入令牌）。 */
  readonly authState: 'checking' | 'authenticated' | 'unauthorized';
  /** 是否正在提交令牌校验请求。 */
  readonly authSubmitting: boolean;
  /** 鉴权门禁错误提示文案。 */
  readonly authError: string;
  /** 当前登录用户与鉴权摘要信息快照。 */
  readonly authMe: types.AuthMeResponse | undefined;
  /** 从本地 localStorage 缓存恢复首帧主题防止白闪。 */
  readonly initThemeFromCache: () => void;
  /** 在「机器人」「工作区」「清单」底部主导航页签之间切换并清理残留弹层。 */
  readonly setActiveNav: (input: {
    /** 目标主导航页签标识。 */
    readonly nav: types.MobileNavId;
  }) => void;
  /** 切换并持久化界面主题。 */
  readonly setTheme: (input: {
    /** 目标界面主题模式。 */
    readonly theme: types.ThemeMode;
  }) => void;
  /** 在暗黑科技风与极简浅色模式间一键切换。 */
  readonly toggleTheme: () => void;
  /** 清空鉴权错误提示文案。 */
  readonly clearAuthError: () => void;
  /** 校验当前访问鉴权状态并在通过后加载服务端持久化偏好。 */
  readonly checkAuthAndLoadPrefs: () => Promise<boolean>;
  /** 使用用户输入的远端访问 Bearer 令牌尝试登录校验。 */
  readonly loginWithToken: (input: {
    /** 待校验的 Bearer 访问令牌原文。 */
    readonly token: string;
    /** 是否持久化记住登录。 */
    readonly remember: boolean;
  }) => Promise<boolean>;
  /** 清除本地保存的令牌并退出返回登录门禁。 */
  readonly logout: () => void;
  /** 收到 HTTP 401 响应时自动退回登录门禁并清空过期状态。 */
  readonly setUnauthorized: () => void;
}

/**
 * 手机端全局界面状态 Zustand 5 Store 实例。
 * 调用方：App.tsx、MobileAuthGate.tsx、MobileTopBar.tsx、MobileBottomNav.tsx、JumpHelper.ts。
 */
export const useUiStore = zustand.create<UiStoreState>((set, get) => ({
  theme: 'dark-tech',
  activeNav: 'bots',
  authState: 'checking',
  authSubmitting: false,
  authError: '',
  authMe: undefined,

  /** 从浏览器 localStorage 快速恢复首帧主题，避免刷新白闪。 */
  initThemeFromCache(): void {
    const resolved = prefsHelper.readCachedThemeMode();
    prefsHelper.applyThemeToDom({ theme: resolved });
    set({ theme: resolved });
  },

  /** 在底部三栏主导航之间切换，切离工作区时自动收起轨迹弹层。 */
  setActiveNav(input): void {
    if (get().activeNav === input.nav) return;

    set({ activeNav: input.nav });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileUiStore',
      target: 'setActiveNav',
      reason: '用户在手机端切换底部主导航',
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
      from: 'MobileUiStore',
      target: 'setTheme',
      reason: '用户在手机端切换外观主题',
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

  /** 清空登录门禁提示文本。 */
  clearAuthError(): void {
    if (get().authError.length === 0) return;

    set({ authError: '' });
  },

  /** 探测当前访问鉴权状态（本机回环直通或已缓存有效 Bearer 令牌）。 */
  async checkAuthAndLoadPrefs(): Promise<boolean> {
    try {
      const authMe = await apiClient.fetchAuthMe({ silent: true });
      const passed = authMe.authenticated === true || authMe.verified === true;
      if (!passed) {
        set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false });
        return false;
      }
      set({ authState: 'authenticated', authMe, authError: '', authSubmitting: false });
    } catch {
      set({ authState: 'unauthorized', authMe: undefined, authSubmitting: false });
      return false;
    }

    const loaded = await prefsHelper.loadNormalizedTheme({ fallbackTheme: get().theme });
    if (loaded !== undefined) {
      set(loaded);
    }
    return true;
  },

  /** 保存令牌并调用 /api/auth/me 验证，通过后拉取主题偏好。 */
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
      const passed = authMe.authenticated === true || authMe.verified === true;
      if (!passed) {
        apiClient.saveAuthToken({ token: '' });
        set({
          authState: 'unauthorized',
          authMe: undefined,
          authSubmitting: false,
          authError: '令牌未通过校验，请核对后重试',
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
        from: 'MobileUiStore',
        target: 'loginWithToken',
        reason: '公网手机端令牌鉴权登录成功',
        detail: authMe.role,
      });
      const loaded = await prefsHelper.loadNormalizedTheme({ fallbackTheme: get().theme });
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

  /** 主动退出登录，清除保存的令牌并重新核验是否需进入登录门禁。 */
  logout(): void {
    apiClient.saveAuthToken({ token: '' });
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileUiStore',
      target: 'logout',
      reason: '用户主动退出远端手机端登录',
      detail: 'clear token',
    });
    set({
      authState: 'unauthorized',
      authMe: undefined,
      authError: '',
      authSubmitting: false,
    });
  },

  /** 收到任意 HTTP 401 响应时立即退回登录门禁并清理过期令牌。 */
  setUnauthorized(): void {
    if (get().authState === 'unauthorized') return;

    apiClient.saveAuthToken({ token: '' });
    sessionLogStoreMod.useSessionLogStore.getState().closeSessionLog();
    set({
      authState: 'unauthorized',
      authMe: undefined,
      authSubmitting: false,
      authError: '访问令牌已失效或已变更，请重新验证',
    });
  },
}));
