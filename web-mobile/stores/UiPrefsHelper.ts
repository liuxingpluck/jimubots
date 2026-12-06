/**
 * 积木 AI 独立手机端主题与偏好持久化辅助工具：
 * 1. 负责主题模式归一化、HTML 根元素属性同步、StorageUtils 本地缓存与服务端偏好拉取/保存；
 * 2. 提供暗黑科技风与极简浅色两套 Ant Design 6 主题令牌常量；
 * 3. 调用方：web-mobile/stores/UiStore.ts、web-mobile/App.tsx。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as storageUtils from '../utils/StorageUtils.ts';

/** localStorage 缓存手机端界面主题的键名（防刷新首帧白闪）。 */
const MOBILE_THEME_CACHE_KEY = 'jb.mobile.theme';

/** 暗黑科技风与极简浅色 Ant Design 6 令牌配置表（调用方：web-mobile/App.tsx）。 */
export const ANTD_TOKENS_BY_THEME: Readonly<Record<types.ThemeMode, Record<string, string | number>>> = {
  'dark-tech': {
    colorPrimary: '#4c8dff',
    colorBgBase: '#0a0c10',
    colorBgContainer: '#12161d',
    colorBgElevated: '#161c26',
    colorBgLayout: '#0a0c10',
    colorBorder: '#262e3d',
    colorBorderSecondary: '#1d2432',
    colorText: '#e6ebf2',
    colorTextSecondary: '#b2bdd0',
    borderRadius: 10,
    borderRadiusLG: 14,
  },
  light: {
    colorPrimary: '#2563eb',
    colorBgBase: '#ffffff',
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorBgLayout: '#f6f8fc',
    colorBorder: '#e2e8f0',
    colorBorderSecondary: '#edf2f7',
    colorText: '#12161d',
    colorTextSecondary: '#475467',
    borderRadius: 10,
    borderRadiusLG: 14,
  },
};

/**
 * 规整后端或本地读取的未知主题字符串为合法 ThemeMode。
 * 调用方：web-mobile/stores/UiStore.ts、本模块偏好解析函数。
 * @param raw 原始主题文本。
 * @returns 归一化后的 `'dark-tech'` 或 `'light'`。
 */
export function normalizeThemeMode(raw: unknown): types.ThemeMode {
  if (raw === 'light' || raw === 'pure-white') return 'light';

  return 'dark-tech';
}

/**
 * 从浏览器 localStorage 读取首帧主题偏好，避免页面初始白闪。
 * 调用方：web-mobile/stores/UiStore.ts（initThemeFromCache）。
 * @returns 归一化后的 ThemeMode。
 */
export function readCachedThemeMode(): types.ThemeMode {
  const saved = storageUtils.readStorageString({ key: MOBILE_THEME_CACHE_KEY });
  return normalizeThemeMode(saved);
}

/**
 * 将最新主题应用到 HTML 根元素与浏览器本地缓存，确保 AntD 与 Sass 变量零延迟同步。
 * 调用方：web-mobile/stores/UiStore.ts、本模块 loadNormalizedTheme。
 * @param input 目标主题模式包装对象。
 * @returns 无返回值。
 */
export function applyThemeToDom(input: {
  /** 待应用的界面主题模式。 */
  readonly theme: types.ThemeMode;
}): void {
  if (typeof document !== 'undefined' && document.documentElement !== null) {
    const root = document.documentElement;
    root.dataset.theme = input.theme;
    let colorScheme = 'dark';
    if (input.theme === 'light') {
      colorScheme = 'light';
    }
    root.style.colorScheme = colorScheme;
  }
  storageUtils.writeStorageString({ key: MOBILE_THEME_CACHE_KEY, value: input.theme });
}

/**
 * 静默持久化手机端偏好补丁至后端 SQLite（失败仅记录警告不阻断界面交互）。
 * 调用方：web-mobile/stores/UiStore.ts。
 * @param input 待合并保存的偏好补丁。
 * @returns 异步持久化承诺。
 */
export async function syncPrefsPatch(input: {
  /** 待写入后端的前端偏好增量字段。 */
  readonly patch: types.WebPreferences;
}): Promise<void> {
  try {
    await apiClient.patchPreferences({ preferences: input.patch });
  } catch (err: unknown) {
    logger.logLine({
      tag: 'WARN',
      from: 'MobileUiStore',
      target: 'PATCH /api/auth/preferences',
      reason: '持久化手机端主题偏好失败（已保持本地状态）',
      detail: errorUtils.extractErrorMessage({ err }),
    });
  }
}

/**
 * 拉取并规整后端持久化的界面主题偏好。
 * 调用方：web-mobile/stores/UiStore.ts（checkAuthAndLoadPrefs）。
 * @param input 当前默认主题兜底值。
 * @returns 归一化后的主题字段对象（失败返回 undefined）。
 */
export async function loadNormalizedTheme(input: {
  /** 服务端未配置主题时的兜底主题模式。 */
  readonly fallbackTheme: types.ThemeMode;
}): Promise<{ readonly theme: types.ThemeMode } | undefined> {
  try {
    const prefs = await apiClient.fetchPreferences({ silent: true });
    let nextTheme = input.fallbackTheme;
    if (prefs.theme !== undefined) {
      nextTheme = normalizeThemeMode(prefs.theme);
    }
    applyThemeToDom({ theme: nextTheme });
    return { theme: nextTheme };
  } catch {
    return undefined;
  }
}
