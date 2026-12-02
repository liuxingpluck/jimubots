/**
 * 积木 AI 界面主题与偏好持久化辅助工具：
 * 负责主题归一化、HTML 根元素属性同步、localStorage 缓存、鉴权探测与偏好解析。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';

/** localStorage 缓存界面主题的键名（防刷新首帧闪烁）。 */
const THEME_CACHE_KEY = 'jb.theme';

/** 暗黑科技风与极简浅色 Ant Design 6 令牌配置表。 */
export const ANTD_TOKENS_BY_THEME: Readonly<Record<types.ThemeMode, Record<string, string | number>>> = {
  'dark-tech': {
    colorPrimary: '#4c8dff',
    colorBgBase: '#0a0c10',
    colorBgContainer: '#12161d',
    colorBgElevated: '#151a24',
    colorBgLayout: '#0a0c10',
    colorBorder: '#262e3d',
    colorBorderSecondary: '#1d2432',
    colorText: '#e6ebf2',
    colorTextSecondary: '#b2bdd0',
    borderRadius: 8,
    borderRadiusLG: 12,
  },
  light: {
    colorPrimary: '#2563eb',
    colorBgBase: '#ffffff',
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorBgLayout: '#f8f9fc',
    colorBorder: '#e2e8f0',
    colorBorderSecondary: '#edf2f7',
    colorText: '#12161d',
    colorTextSecondary: '#475467',
    borderRadius: 8,
    borderRadiusLG: 12,
  },
};

/**
 * 规整后端或本地读取的未知主题字符串为合法 ThemeMode。
 * @param raw 原始主题文本。
 * @returns 归一化后的 `'dark-tech'` 或 `'light'`。
 */
export function normalizeThemeMode(raw: unknown): types.ThemeMode {
  if (raw === 'light' || raw === 'pure-white') return 'light';

  return 'dark-tech';
}

/**
 * 从浏览器 localStorage 读取首帧主题偏好。
 * @returns 归一化后的 ThemeMode。
 */
export function readCachedThemeMode(): types.ThemeMode {
  let saved: string | null = null;
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      saved = window.localStorage.getItem(THEME_CACHE_KEY);
    }
  } catch {
    saved = null;
  }
  return normalizeThemeMode(saved);
}

/**
 * 将最新主题应用到 HTML 根元素与浏览器本地缓存，确保 AntD 与 Sass 变量零延迟同步。
 * @param input 目标主题模式。
 * @returns 无返回值。
 */
export function applyThemeToDom(input: { readonly theme: types.ThemeMode }): void {
  if (typeof document !== 'undefined' && document.documentElement !== null) {
    const root = document.documentElement;
    root.dataset.theme = input.theme;
    let colorScheme = 'dark';
    if (input.theme === 'light') {
      colorScheme = 'light';
    }
    root.style.colorScheme = colorScheme;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.setItem(THEME_CACHE_KEY, input.theme);
    }
  } catch {
    return;
  }
}

/**
 * 静默持久化前端偏好补丁至后端 SQLite（失败仅记录警告不阻断界面）。
 * @param input 待合并保存的偏好补丁。
 * @returns 异步持久化承诺。
 */
export async function syncPrefsPatch(input: { readonly patch: types.WebPreferences }): Promise<void> {
  try {
    await apiClient.patchPreferences({ preferences: input.patch });
  } catch (err: unknown) {
    let errText = String(err);
    if (err instanceof Error) {
      errText = err.message;
    }
    logger.logLine({
      tag: 'WARN',
      from: 'UiStore',
      target: 'PATCH /api/auth/preferences',
      reason: '持久化前端偏好失败（已保持本地状态）',
      detail: errText,
    });
  }
}

/**
 * 统一执行需要写入日志元信息的同步状态更新辅助函数。
 * @param input Store 写入回调、动作名、原因及更新载荷。
 * @returns 无返回值。
 */
export function commitUiState(input: {
  readonly setFn: (patch: Record<string, unknown>) => void;
  readonly action: string;
  readonly reason: string;
  readonly patch: Record<string, unknown>;
}): void {
  storeMiddleware.runWithStateMeta({
    storeName: 'UiStore',
    action: input.action,
    reason: input.reason,
    fn: () => input.setFn(input.patch),
  });
}

/**
 * 拉取并规整后端持久化的界面主题与交互式引导进度。
 * @param input 当前默认主题。
 * @returns 归一化后的偏好字段集合（失败返回 undefined）。
 */
export async function loadNormalizedPreferences(input: {
  readonly fallbackTheme: types.ThemeMode;
}): Promise<{
  readonly theme: types.ThemeMode;
  readonly guideCompleted: readonly string[];
  readonly guideStepIndex: number;
  readonly guideDismissed: boolean;
} | undefined> {
  try {
    const prefs = await apiClient.fetchPreferences({ silent: true });
    let nextTheme = input.fallbackTheme;
    if (prefs.theme !== undefined) {
      nextTheme = normalizeThemeMode(prefs.theme);
    }
    applyThemeToDom({ theme: nextTheme });

    let nextCompleted: readonly string[] = [];
    if (Array.isArray(prefs.guideCompleted)) {
      nextCompleted = prefs.guideCompleted.filter((item) => typeof item === 'string');
    }
    let nextStep = 0;
    if (typeof prefs.guideStepIndex === 'number' && Number.isInteger(prefs.guideStepIndex)) {
      nextStep = Math.max(0, prefs.guideStepIndex);
    }
    return {
      theme: nextTheme,
      guideCompleted: nextCompleted,
      guideStepIndex: nextStep,
      guideDismissed: prefs.guideDismissed === true,
    };
  } catch {
    return undefined;
  }
}
