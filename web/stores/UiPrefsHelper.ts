/**
 * 积木 AI 界面主题与偏好持久化辅助工具：
 * 1. 负责主题模式归一化、HTML 根元素属性同步、StorageUtils 本地缓存与服务端偏好拉取/保存；
 * 2. 提供暗黑科技风与极简浅色两套 Ant Design 6 主题令牌常量；
 * 3. 调用方：web/stores/UiStore.ts、web/App.tsx。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as storageUtils from '../utils/StorageUtils.ts';

/** localStorage 缓存界面主题的键名（防刷新首帧闪烁）。 */
const THEME_CACHE_KEY = 'jb.theme';

/** 暗黑科技风与极简浅色 Ant Design 6 令牌配置表（调用方：web/App.tsx）。 */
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
    colorPrimary: '#2d6a4f',
    colorBgBase: '#dde8df',
    colorBgContainer: '#e6efe8',
    colorBgElevated: '#e0ebe3',
    colorBgLayout: '#d3e0d6',
    colorBorder: '#b8ccb9',
    colorBorderSecondary: '#c7d8ca',
    colorText: '#1e2e24',
    colorTextSecondary: '#3e5647',
    borderRadius: 8,
    borderRadiusLG: 12,
  },
};

/**
 * 规整后端或本地读取的未知主题字符串为合法 ThemeMode。
 * 调用方：web/stores/UiStore.ts、本模块偏好解析函数。
 * @param raw 原始主题文本。
 * @returns 归一化后的 `'dark-tech'` 或 `'light'`。
 */
export function normalizeThemeMode(raw: unknown): types.ThemeMode {
  if (raw === 'light' || raw === 'pure-white') return 'light';

  return 'dark-tech';
}

/**
 * 从浏览器 localStorage 读取首帧主题偏好，避免页面初始白闪。
 * 调用方：web/stores/UiStore.ts（initThemeFromCache）。
 * @returns 归一化后的 ThemeMode。
 */
export function readCachedThemeMode(): types.ThemeMode {
  const saved = storageUtils.readStorageString({ key: THEME_CACHE_KEY });
  return normalizeThemeMode(saved);
}

/**
 * 将最新主题应用到 HTML 根元素与浏览器本地缓存，确保 AntD 与 Sass 变量零延迟同步。
 * 调用方：web/stores/UiStore.ts、本模块 loadNormalizedPreferences。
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
  storageUtils.writeStorageString({ key: THEME_CACHE_KEY, value: input.theme });
}

/**
 * 静默持久化前端偏好补丁至后端 SQLite（失败仅记录警告不阻断界面交互）。
 * 调用方：web/stores/UiStore.ts。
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
      from: 'UiStore',
      target: 'PATCH /api/auth/preferences',
      reason: '持久化前端偏好失败（已保持本地状态）',
      detail: errorUtils.extractErrorMessage({ err }),
    });
  }
}

/**
 * 拉取并规整后端持久化的界面主题与交互式引导进度。
 * 调用方：web/stores/UiStore.ts（checkAuthAndLoadPrefs）。
 * @param input 当前默认主题兜底值。
 * @returns 归一化后的偏好字段集合（失败返回 undefined）。
 */
export async function loadNormalizedPreferences(input: {
  /** 服务端未配置主题时的兜底主题模式。 */
  readonly fallbackTheme: types.ThemeMode;
}): Promise<
  | {
      /** 归一化后的生效界面主题。 */
      readonly theme: types.ThemeMode;
      /** 已完成的新手引导步骤 ID 列表。 */
      readonly guideCompleted: readonly string[];
      /** 上次停留的新手引导步下标。 */
      readonly guideStepIndex: number;
    }
  | undefined
> {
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
    };
  } catch {
    return undefined;
  }
}
