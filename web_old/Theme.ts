/**
 * JimuBots 多主题、毛玻璃开关与自定义主题插件化管理核心模块：
 * - 内置 4 套高质感主题：`dark`（默认暗黑科技风）、`claude-warm`（暖纸色）、`eyecare-green`（绿豆沙护眼）、`pure-white`（极简纯白）；
 * - 兼容历史 `'light'` 键自动映射为 `'pure-white'`；
 * - 支持独立毛玻璃质感开关与桌面壳 Windows DWM 材质协同（护眼与暖纸强制实色）；
 * - 暴露 `window.jimubotsTheme` 扩展 API 供插件注册 CSS Token，并用 `localStorage` + `BroadcastChannel('jb-theme')` + `storage` 同步。
 */
import * as nativeShell from './NativeShell.ts';
import type * as types from './Types.ts';

/** localStorage 持久化主主题键名。 */
export const THEME_STORAGE_KEY = 'jb.theme';

/** 向后兼容旧版存储主题键名。 */
export const LEGACY_THEME_STORAGE_KEY = 'jimubots.web.theme';

/** localStorage 持久化毛玻璃质感开关的键名。 */
export const GLASS_STORAGE_KEY = 'jb.glass';

/** localStorage 持久化桌面壳材质偏好的键名。 */
export const BACKDROP_STORAGE_KEY = 'jb.backdrop';

/** 跨标签页/同源多窗实时主题同步通道名称。 */
export const THEME_BROADCAST_CHANNEL = 'jb-theme';

/** 注入自定义插件主题 CSS 变量的 `<style>` 元素 ID。 */
const CUSTOM_THEME_STYLE_ELEMENT_ID = 'jb-custom-theme-tokens-style';

/** 合法桌面壳 DWM 材质值集合。 */
const VALID_BACKDROP_MODES = new Set<string>(['none', 'mica', 'acrylic', 'tabbed']);

/** 不允许开启桌面原生透明材质的主题集合（保证纸张/护眼高对比阅读体验）。 */
const OPAQUE_ONLY_THEME_IDS = new Set<string>(['claude-warm', 'eyecare-green']);

/** 主题标识格式守卫（防止注入非法 CSS 选择器）。 */
const SAFE_THEME_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

/** CSS 属性名格式守卫。 */
const SAFE_CSS_VAR_NAME_RE = /^--jb-[a-z0-9-]+$/u;

/** CSS 值安全守卫（禁止分号、大括号与换行防止规则注入）。 */
const UNSAFE_CSS_VAR_VALUE_RE = /[{};\n\r]/u;

/** 深色科技风 AntD 主题 Token 配置（对齐 Chat.css dark 变量）。 */
export const DARK_ANTD_THEME_TOKEN = {
  colorPrimary: '#4c8dff',               /** 主品牌蓝 */
  colorBgBase: '#0a0c10',                /** 应用底层背景 */
  colorBgContainer: '#12161d',           /** 控件与输入框背景 */
  colorBgElevated: '#161b24',            /** 浮层与弹窗背景 */
  colorBgLayout: '#0a0c10',              /** 布局画布背景 */
  colorBorder: '#262e3d',                /** 常规边框 */
  colorBorderSecondary: '#1d2432',       /** 次级分割线 */
  colorText: '#e6ebf2',                  /** 主文字高对比 */
  colorTextSecondary: '#b2bdd0',         /** 次级说明文字 */
  colorTextTertiary: '#7e8ba3',          /** 弱提示文字 */
  colorTextPlaceholder: '#66738c',       /** 输入占位符文字 */
  borderRadius: 8,                       /** 常规控件圆角 */
  borderRadiusLG: 12,                    /** 卡片与弹窗大圆角 */
};

/** 暖纸阅读 AntD 主题 Token 配置（低饱和象牙暖白配克制陶土点睛）。 */
export const CLAUDE_WARM_ANTD_THEME_TOKEN = {
  colorPrimary: '#d97757',               /** 克制陶土橙点缀 */
  colorBgBase: '#faf9f5',                /** 通透象牙暖白画布 */
  colorBgContainer: '#faf9f5',           /** 控件容器主底 */
  colorBgElevated: '#f0eee6',            /** 浮层与暖石卡片背景 */
  colorBgLayout: '#f5f4ee',              /** 侧边栏与顶栏布局底 */
  colorBorder: '#d6d3c8',                /** 柔和暖石强边框 */
  colorBorderSecondary: '#e6e4dc',       /** 发丝级暖石分割线 */
  colorText: '#141413',                  /** 炭墨高对比主文字 */
  colorTextSecondary: '#5c5a54',         /** 次级文字 */
  colorTextTertiary: '#84817a',          /** 弱化提示文字 */
  colorTextPlaceholder: '#84817a',       /** 占位符文字 */
  borderRadius: 8,
  borderRadiusLG: 12,
};

/** 青瓷护眼 AntD 主题 Token 配置（现代低饱和青瓷护眼纸配深松绿）。 */
export const EYECARE_GREEN_ANTD_THEME_TOKEN = {
  colorPrimary: '#2f7d57',               /** 点睛深松绿品牌色 */
  colorBgBase: '#f2f7f3',                /** 现代低饱和青瓷护眼主画布 */
  colorBgContainer: '#f2f7f3',           /** 控件容器主底 */
  colorBgElevated: '#dfece2',            /** 浮层与柔和青灰气泡底 */
  colorBgLayout: '#e8f0ea',              /** 侧边栏与顶栏护眼底 */
  colorBorder: '#d4e2d7',                /** 发丝级青瓷边框 */
  colorBorderSecondary: '#d4e2d7',       /** 次级分割线 */
  colorText: '#1b2b20',                  /** 深松墨高对比主文字 */
  colorTextSecondary: '#465c4d',         /** 次级文字 */
  colorTextTertiary: '#667d6d',          /** 弱提示文字 */
  colorTextPlaceholder: '#667d6d',       /** 占位符文字 */
  borderRadius: 8,
  borderRadiusLG: 12,
};

/** 极简纯白 AntD 主题 Token 配置。 */
export const PURE_WHITE_ANTD_THEME_TOKEN = {
  colorPrimary: '#2563eb',               /** 极简科技蓝 */
  colorBgBase: '#ffffff',                /** 纯白底色 */
  colorBgContainer: '#ffffff',           /** 控件纯白底 */
  colorBgElevated: '#ffffff',            /** 浮层背景 */
  colorBgLayout: '#f7f8fa',              /** 布局画布 */
  colorBorder: '#e2e6ef',                /** 轻量细边框 */
  colorBorderSecondary: '#eef1f6',       /** 次级分割线 */
  colorText: '#12161d',                  /** 深墨黑主字 */
  colorTextSecondary: '#475467',         /** 次级文字 */
  colorTextTertiary: '#667085',          /** 弱提示文字 */
  colorTextPlaceholder: '#98a2b3',       /** 占位符文字 */
  borderRadius: 8,
  borderRadiusLG: 12,
};

/** 4 套内置高质感主题完整元信息表。 */
export const BUILTIN_THEMES: readonly types.ThemeDefinition[] = [
  {
    id: 'dark',
    label: '暗黑科技风',
    description: '纯黑极客深色融合，默认首选',
    scheme: 'dark',
    previewBg: '#0a0c10',
    previewSurface: '#12161d',
    previewAccent: '#4c8dff',
    previewText: '#e6ebf2',
    defaultBackdrop: 'mica',
    allowGlass: true,
    builtin: true,
  },
  {
    id: 'claude-warm',
    label: '暖纸阅读',
    description: '低饱和象牙暖白配克制陶土点睛，通透耐读',
    scheme: 'light',
    previewBg: '#faf9f5',
    previewSurface: '#f0eee6',
    previewAccent: '#d97757',
    previewText: '#141413',
    defaultBackdrop: 'none',
    allowGlass: true,
    builtin: true,
  },
  {
    id: 'eyecare-green',
    label: '青瓷护眼',
    description: '现代低饱和青瓷纸配深松绿，零模糊防疲劳',
    scheme: 'light',
    previewBg: '#f2f7f3',
    previewSurface: '#e8f0ea',
    previewAccent: '#2f7d57',
    previewText: '#1b2b20',
    defaultBackdrop: 'none',
    allowGlass: false,
    builtin: true,
  },
  {
    id: 'pure-white',
    label: '极简纯白',
    description: '高对比清爽纯白画布',
    scheme: 'light',
    previewBg: '#ffffff',
    previewSurface: '#f7f8fa',
    previewAccent: '#2563eb',
    previewText: '#12161d',
    defaultBackdrop: 'mica',
    allowGlass: true,
    builtin: true,
  },
];

/** 内置主题快速查表（遵循 JM003 禁 switch）。 */
const BUILTIN_THEME_MAP: ReadonlyMap<string, types.ThemeDefinition> = new Map(
  BUILTIN_THEMES.map((item) => [item.id, item]),
);

/** 内置主题对应的 AntD Token 查表。 */
const BUILTIN_ANTD_TOKEN_MAP: Readonly<Record<string, Record<string, string | number>>> = {
  dark: DARK_ANTD_THEME_TOKEN,
  'claude-warm': CLAUDE_WARM_ANTD_THEME_TOKEN,
  'eyecare-green': EYECARE_GREEN_ANTD_THEME_TOKEN,
  'pure-white': PURE_WHITE_ANTD_THEME_TOKEN,
};

/** 跨窗广播消息载荷。 */
interface ThemeBroadcastMessage {
  readonly type: 'theme';
  readonly theme: string;
  readonly glass: boolean;
  readonly desiredBackdrop: types.ShellBackdropMode;
  readonly activeNativeBackdrop: types.ShellBackdropMode;
  readonly ts: number;
  readonly senderId: string;
}

/** 主题监听器类型。 */
export type ThemeChangeListener = (state: types.ThemePreferenceState) => void;

/** 对外挂在 window.jimubotsTheme 的扩展插件接口。 */
export interface JimubotsThemePluginApi {
  readonly version: number;
  readonly getState: () => types.ThemePreferenceState;
  readonly listThemes: () => readonly types.ThemeDefinition[];
  readonly setTheme: (themeId: string) => types.ThemePreferenceState;
  readonly setGlass: (enabled: boolean) => types.ThemePreferenceState;
  readonly setBackdrop: (backdrop: types.ShellBackdropMode) => types.ThemePreferenceState;
  readonly registerTheme: (registration: types.CustomThemeRegistration) => types.ThemeDefinition;
  readonly unregisterTheme: (themeId: string) => boolean;
  readonly subscribe: (listener: ThemeChangeListener) => () => void;
}

const INSTANCE_SENDER_ID = `jb_theme_${Math.random().toString(36).slice(2, 10)}`;
const customThemes = new Map<string, types.ThemeDefinition>();
const listeners = new Set<ThemeChangeListener>();
let initialized = false;
let broadcastChannelRef: BroadcastChannel | undefined;
let lastReceivedBroadcastTs = 0;
let nativeSyncSeq = 0;
let shellThemeReady = false;

let currentState: types.ThemePreferenceState = {
  theme: 'dark',
  glass: false,
  desiredBackdrop: 'mica',
  activeNativeBackdrop: 'none',
};

/**
 * 规整主题标识：将历史 `'light'` 自动转为 `'pure-white'`，缺失或非法则回退 `'dark'`。
 * @param rawTheme 原始主题字符串。
 * @returns 规范化后的主题 ID。
 */
export function normalizeThemeId(rawTheme: string | null | undefined): string {
  if (typeof rawTheme !== 'string') return 'dark';

  const clean = rawTheme.trim();
  if (clean.length === 0) return 'dark';
  if (clean === 'light') return 'pure-white';
  if (BUILTIN_THEME_MAP.has(clean) || customThemes.has(clean)) return clean;
  if (SAFE_THEME_ID_RE.test(clean)) return clean;

  return 'dark';
}

/**
 * 校验并归一化桌面壳 DWM 材质模式。
 * @param rawBackdrop 原始材质文本。
 * @returns 合法的 `ShellBackdropMode`（缺失回退 `'mica'`）。
 */
export function normalizeBackdropMode(rawBackdrop: string | null | undefined): types.ShellBackdropMode {
  if (typeof rawBackdrop !== 'string') return 'mica';

  const clean = rawBackdrop.trim().toLowerCase();
  if (VALID_BACKDROP_MODES.has(clean)) return clean as types.ShellBackdropMode;

  return 'mica';
}

/**
 * 根据当前主题 ID 查找主题定义（缺失时回退暗黑科技风）。
 * @param themeId 主题标识。
 * @returns 完整主题定义对象。
 */
export function getThemeDefinition(themeId: string): types.ThemeDefinition {
  const normalized = normalizeThemeId(themeId);
  const builtin = BUILTIN_THEME_MAP.get(normalized);
  if (builtin !== undefined) return builtin;

  const custom = customThemes.get(normalized);
  if (custom !== undefined) return custom;

  return BUILTIN_THEMES[0] as types.ThemeDefinition;
}

/**
 * 返回当前已注册的全部主题清单（内置 4 套 + 自定义插件注册主题）。
 * @returns 主题定义只读数组。
 */
export function listRegisteredThemes(): readonly types.ThemeDefinition[] {
  return [...BUILTIN_THEMES, ...customThemes.values()];
}

/**
 * 解析当前主题对应的 AntD 亮暗算法标识与覆盖 Token。
 * @param themeId 目标主题 ID。
 * @returns `{ isDark, token }`。
 */
export function resolveAntdThemeConfig(themeId: string): {
  readonly isDark: boolean;
  readonly token: Record<string, string | number>;
} {
  const def = getThemeDefinition(themeId);
  const builtinToken = BUILTIN_ANTD_TOKEN_MAP[def.id];
  if (builtinToken !== undefined) return { isDark: def.scheme === 'dark', token: builtinToken };

  let baseToken = PURE_WHITE_ANTD_THEME_TOKEN;
  if (def.scheme === 'dark') {
    baseToken = DARK_ANTD_THEME_TOKEN;
  }
  const vars = def.cssVars ?? {};
  const mergedToken: Record<string, string | number> = { ...baseToken };
  if (typeof vars['--jb-accent'] === 'string') {
    mergedToken.colorPrimary = vars['--jb-accent'];
  }
  if (typeof vars['--jb-bg-app'] === 'string') {
    mergedToken.colorBgBase = vars['--jb-bg-app'];
    mergedToken.colorBgLayout = vars['--jb-bg-app'];
  }
  if (typeof vars['--jb-bg-surface'] === 'string') {
    mergedToken.colorBgContainer = vars['--jb-bg-surface'];
    mergedToken.colorBgElevated = vars['--jb-bg-surface'];
  }
  if (typeof vars['--jb-text-primary'] === 'string') {
    mergedToken.colorText = vars['--jb-text-primary'];
  }
  if (typeof vars['--jb-text-secondary'] === 'string') {
    mergedToken.colorTextSecondary = vars['--jb-text-secondary'];
  }
  return { isDark: def.scheme === 'dark', token: mergedToken };
}

/**
 * 将所有已注册自定义主题的 CSS Token 序列化并写入 `<style id="jb-custom-theme-tokens-style">` 标签。
 */
function syncCustomThemeStyleTag(): void {
  if (typeof document === 'undefined' || !document.head) return;

  const existing = document.getElementById(CUSTOM_THEME_STYLE_ELEMENT_ID);
  if (customThemes.size === 0) {
    existing?.remove();
    return;
  }

  const ruleBlocks: string[] = [];
  for (const themeDef of customThemes.values()) {
    const vars = themeDef.cssVars;
    if (vars === undefined) {
      continue;
    }
    const declarations: string[] = [`  --jb-scheme: ${themeDef.scheme};`];
    for (const [varName, varVal] of Object.entries(vars)) {
      if (!SAFE_CSS_VAR_NAME_RE.test(varName)) {
        continue;
      }
      if (UNSAFE_CSS_VAR_VALUE_RE.test(varVal)) {
        continue;
      }
      declarations.push(`  ${varName}: ${varVal};`);
    }
    ruleBlocks.push(`[data-theme="${themeDef.id}"] {\n${declarations.join('\n')}\n}`);
  }

  let styleEl = existing as HTMLStyleElement | null;
  if (styleEl === null) {
    styleEl = document.createElement('style');
    styleEl.id = CUSTOM_THEME_STYLE_ELEMENT_ID;
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = ruleBlocks.join('\n\n');
}

/**
 * 读取浏览器 `localStorage` 中持久化的主题、毛玻璃与原生材质偏好。
 * @returns 归一化状态对象。
 */
export function loadStoredThemeState(): types.ThemePreferenceState {
  let rawTheme: string | null = null;
  let rawGlass: string | null = null;
  let rawBackdrop: string | null = null;

  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      rawTheme =
        window.localStorage.getItem(THEME_STORAGE_KEY)
        ?? window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY);
      rawGlass = window.localStorage.getItem(GLASS_STORAGE_KEY);
      rawBackdrop = window.localStorage.getItem(BACKDROP_STORAGE_KEY);
    }
  } catch {
    return {
      theme: 'dark',
      glass: false,
      desiredBackdrop: 'mica',
      activeNativeBackdrop: 'none',
    };
  }

  const theme = normalizeThemeId(rawTheme);
  const glass = rawGlass === 'true' || rawGlass === '1';
  const desiredBackdrop = normalizeBackdropMode(rawBackdrop);

  return {
    theme,
    glass,
    desiredBackdrop,
    activeNativeBackdrop: 'none',
  };
}

/**
 * 将主题与毛玻璃偏好持久化写入 `localStorage`（同时保持旧键同步兼容）。
 * @param state 待落盘状态。
 */
function persistThemeState(state: types.ThemePreferenceState): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;

    window.localStorage.setItem(THEME_STORAGE_KEY, state.theme);
    let legacyValue = state.theme;
    if (state.theme === 'pure-white') {
      legacyValue = 'light';
    }
    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, legacyValue);
    let serializedGlass = 'false';
    if (state.glass) {
      serializedGlass = 'true';
    }
    window.localStorage.setItem(GLASS_STORAGE_KEY, serializedGlass);
    window.localStorage.setItem(BACKDROP_STORAGE_KEY, state.desiredBackdrop);
  } catch {
    return;
  }
}

/**
 * 将状态实时写入 HTML 根元素属性（`data-theme` / `data-glass` / `data-native-backdrop` / `colorScheme`）。
 * @param state 最新主题状态。
 */
export function applyThemeToDocument(state: types.ThemePreferenceState): void {
  if (typeof document === 'undefined' || !document.documentElement) return;

  const def = getThemeDefinition(state.theme);
  const effectiveGlass = state.glass && def.allowGlass;
  const root = document.documentElement;
  let glassFlag = 'false';
  if (effectiveGlass) {
    glassFlag = 'true';
  }
  root.dataset.theme = state.theme;
  root.dataset.glass = glassFlag;
  root.dataset.nativeBackdrop = state.activeNativeBackdrop;
  root.style.colorScheme = def.scheme;
  root.style.setProperty('--jb-backdrop-mode', state.activeNativeBackdrop);
}

/** 通知所有前端组件订阅者刷新主题状态。 */
function notifyListeners(): void {
  for (const listener of listeners) {
    listener(currentState);
  }
}

/** 解析当前状态下桌面壳应申请的原生 DWM 材质目标。 */
export function resolveRequestedShellBackdrop(state: types.ThemePreferenceState): types.ShellBackdropMode {
  const def = getThemeDefinition(state.theme);
  if (!state.glass || !def.allowGlass || OPAQUE_ONLY_THEME_IDS.has(state.theme)) return 'none';
  if (state.desiredBackdrop === 'none') return 'mica';

  return state.desiredBackdrop;
}

/**
 * 向 Tauri 桌面壳 `:30185` 发送 `POST /shell/theme`，并依据真实返回的降级结果修正 `activeNativeBackdrop`。
 * @param state 当前主题偏好状态。
 */
export async function syncThemeWithNativeShell(
  state: types.ThemePreferenceState = currentState,
): Promise<nativeShell.ApplyNativeShellThemeResult> {
  const reqSeq = nativeSyncSeq + 1;
  nativeSyncSeq = reqSeq;

  const targetBackdrop = resolveRequestedShellBackdrop(state);
  const result = await nativeShell.applyNativeShellTheme({
    theme: state.theme,
    backdrop: targetBackdrop,
  });

  if (reqSeq !== nativeSyncSeq) return result;

  const appliedBackdrop = result.backdrop ?? 'none';
  if (currentState.activeNativeBackdrop !== appliedBackdrop) {
    currentState = {
      ...currentState,
      activeNativeBackdrop: appliedBackdrop,
    };
    applyThemeToDocument(currentState);
    notifyListeners();
  }
  return result;
}

/** 通过 `BroadcastChannel('jb-theme')` 向同源其它窗口/标签页同步主题变化。 */
function broadcastThemeState(state: types.ThemePreferenceState): void {
  if (broadcastChannelRef === undefined) return;

  const nowTs = Date.now();
  if (nowTs > lastReceivedBroadcastTs) {
    lastReceivedBroadcastTs = nowTs;
  }
  const msg: ThemeBroadcastMessage = {
    type: 'theme',
    theme: state.theme,
    glass: state.glass,
    desiredBackdrop: state.desiredBackdrop,
    activeNativeBackdrop: state.activeNativeBackdrop,
    ts: lastReceivedBroadcastTs,
    senderId: INSTANCE_SENDER_ID,
  };
  try {
    broadcastChannelRef.postMessage(msg);
  } catch {
    return;
  }
}

/** 处理来自其它标签页或独立窗口的主题同步消息（含时间戳去重防回环）。 */
function handleIncomingSyncState(input: {
  readonly theme: string;
  readonly glass: boolean;
  readonly desiredBackdrop: types.ShellBackdropMode;
  readonly activeNativeBackdrop?: types.ShellBackdropMode;
}): void {
  const normalizedTheme = normalizeThemeId(input.theme);
  const nextState: types.ThemePreferenceState = {
    theme: normalizedTheme,
    glass: input.glass,
    desiredBackdrop: normalizeBackdropMode(input.desiredBackdrop),
    activeNativeBackdrop: input.activeNativeBackdrop ?? currentState.activeNativeBackdrop,
  };
  if (
    nextState.theme === currentState.theme
    && nextState.glass === currentState.glass
    && nextState.desiredBackdrop === currentState.desiredBackdrop
    && nextState.activeNativeBackdrop === currentState.activeNativeBackdrop
  ) {
    return;
  }
  currentState = nextState;
  applyThemeToDocument(currentState);
  notifyListeners();
  if (shellThemeReady) {
    void syncThemeWithNativeShell(currentState);
  }
}

/** 内部状态提交：落盘、应用 DOM、广播其它窗口、并触发原生壳材质同步。 */
function commitThemeState(nextState: types.ThemePreferenceState): types.ThemePreferenceState {
  currentState = nextState;
  persistThemeState(currentState);
  applyThemeToDocument(currentState);
  broadcastThemeState(currentState);
  notifyListeners();
  void syncThemeWithNativeShell(currentState);
  return currentState;
}

/**
 * 读取当前激活的主题与毛玻璃状态快照（首次调用时自动初始化）。
 * @returns 当前状态。
 */
export function getThemeState(): types.ThemePreferenceState {
  if (!initialized) {
    initThemeSystem();
  }
  return currentState;
}

/**
 * 切换当前主题 ID（持久化 + DOM 应用 + 跨窗广播 + 壳子 DWM 材质联动）。
 * @param themeId 目标主题 ID（兼容 `'light'`）。
 * @returns 更新后的状态快照。
 */
export function setThemeMode(themeId: string): types.ThemePreferenceState {
  if (!initialized) {
    initThemeSystem();
  }
  const normalized = normalizeThemeId(themeId);
  return commitThemeState({
    ...currentState,
    theme: normalized,
  });
}

/**
 * 独立切换毛玻璃质感开关。
 * @param enabled 是否开启毛玻璃。
 * @returns 更新后的状态快照。
 */
export function setGlassEnabled(enabled: boolean): types.ThemePreferenceState {
  if (!initialized) {
    initThemeSystem();
  }
  return commitThemeState({
    ...currentState,
    glass: enabled,
  });
}

/**
 * 切换桌面壳原生材质偏好（`mica` / `acrylic` / `tabbed` / `none`）。
 * @param backdrop 目标材质类型。
 * @returns 更新后的状态快照。
 */
export function setShellBackdropMode(backdrop: types.ShellBackdropMode): types.ThemePreferenceState {
  if (!initialized) {
    initThemeSystem();
  }
  const normalized = normalizeBackdropMode(backdrop);
  let nextGlass = currentState.glass;
  if (normalized !== 'none') {
    nextGlass = true;
  }
  return commitThemeState({
    ...currentState,
    glass: nextGlass,
    desiredBackdrop: normalized,
  });
}

/**
 * 允许外部主题插件注册自定义 CSS 变量主题并立即生效。
 * @param registration 插件主题定义（包含 ID、名称、亮暗与 CSS Token 键值对）。
 * @returns 归一化注册后的主题定义。
 */
export function registerCustomTheme(registration: types.CustomThemeRegistration): types.ThemeDefinition {
  if (!initialized) {
    initThemeSystem();
  }
  const cleanId = registration.id.trim();
  if (!SAFE_THEME_ID_RE.test(cleanId)) {
    throw new Error(`自定义主题 ID 格式无效：${registration.id}`);
  }
  if (BUILTIN_THEME_MAP.has(cleanId)) {
    throw new Error(`不允许覆盖内置主题 ID：${cleanId}`);
  }

  const vars = registration.cssVars;
  const themeDef: types.ThemeDefinition = {
    id: cleanId,
    label: registration.label.trim() || cleanId,
    description: registration.description?.trim() ?? '自定义主题插件',
    scheme: registration.scheme,
    previewBg: registration.previewBg ?? vars['--jb-bg-app'] ?? '#12161d',
    previewSurface: registration.previewSurface ?? vars['--jb-bg-surface'] ?? '#181e28',
    previewAccent: registration.previewAccent ?? vars['--jb-accent'] ?? '#4c8dff',
    previewText: registration.previewText ?? vars['--jb-text-primary'] ?? '#e6ebf2',
    defaultBackdrop: registration.defaultBackdrop ?? 'none',
    allowGlass: registration.allowGlass !== false,
    builtin: false,
    cssVars: { ...vars },
  };
  customThemes.set(cleanId, themeDef);
  syncCustomThemeStyleTag();
  applyThemeToDocument(currentState);
  notifyListeners();
  return themeDef;
}

/**
 * 注销已注册的自定义插件主题（若当前正在使用该主题则自动回退至 `'dark'`）。
 * @param themeId 目标主题 ID。
 * @returns 成功移除返回 true。
 */
export function unregisterCustomTheme(themeId: string): boolean {
  const removed = customThemes.delete(themeId.trim());
  if (!removed) return false;

  syncCustomThemeStyleTag();
  if (currentState.theme === themeId.trim()) {
    setThemeMode('dark');
    return true;
  }
  notifyListeners();
  return true;
}

/**
 * 订阅主题、毛玻璃或桌面壳材质变更。
 * @param listener 状态回调函数。
 * @returns 取消订阅函数。
 */
export function subscribeThemeChange(listener: ThemeChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 构造对外暴露的全局扩展 API 对象。 */
export function getThemePluginApi(): JimubotsThemePluginApi {
  return {
    version: 1,
    getState: getThemeState,
    listThemes: listRegisteredThemes,
    setTheme: setThemeMode,
    setGlass: setGlassEnabled,
    setBackdrop: setShellBackdropMode,
    registerTheme: registerCustomTheme,
    unregisterTheme: unregisterCustomTheme,
    subscribe: subscribeThemeChange,
  };
}

/**
 * 初始化全局主题与多窗同步控制器，挂载 `window.jimubotsTheme` 并在壳内就绪时对齐原生材质。
 */
export function initThemeSystem(): types.ThemePreferenceState {
  if (initialized) return currentState;

  initialized = true;
  currentState = loadStoredThemeState();
  applyThemeToDocument(currentState);

  if (typeof window !== 'undefined') {
    const winObj = window as unknown as { jimubotsTheme?: JimubotsThemePluginApi };
    winObj.jimubotsTheme = getThemePluginApi();

    if (typeof BroadcastChannel === 'function') {
      try {
        broadcastChannelRef = new BroadcastChannel(THEME_BROADCAST_CHANNEL);
        broadcastChannelRef.onmessage = (ev: MessageEvent<unknown>) => {
          const payload = ev.data as Partial<ThemeBroadcastMessage> | null;
          if (payload === null || typeof payload !== 'object' || payload.type !== 'theme') return;
          if (payload.senderId === INSTANCE_SENDER_ID) return;
          if (typeof payload.ts === 'number' && payload.ts <= lastReceivedBroadcastTs) return;

          if (typeof payload.ts === 'number') {
            lastReceivedBroadcastTs = payload.ts;
          }
          if (typeof payload.theme === 'string') {
            handleIncomingSyncState({
              theme: payload.theme,
              glass: payload.glass === true,
              desiredBackdrop: normalizeBackdropMode(payload.desiredBackdrop),
              activeNativeBackdrop: payload.activeNativeBackdrop,
            });
          }
        };
      } catch {
        broadcastChannelRef = undefined;
      }
    }

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('storage', (ev: StorageEvent) => {
        if (
          ev.key !== THEME_STORAGE_KEY
          && ev.key !== LEGACY_THEME_STORAGE_KEY
          && ev.key !== GLASS_STORAGE_KEY
          && ev.key !== BACKDROP_STORAGE_KEY
        ) {
          return;
        }
        const refreshed = loadStoredThemeState();
        handleIncomingSyncState({
          theme: refreshed.theme,
          glass: refreshed.glass,
          desiredBackdrop: refreshed.desiredBackdrop,
        });
      });
    }

    if (nativeShell.isNativeShell()) {
      void nativeShell.subscribeShellThemeReady(() => {
        shellThemeReady = true;
        void syncThemeWithNativeShell(currentState);
      });
      //G 页面若在监听建立前已完成 PageLoadEvent::Finished，主动同步一次（服务端内部已保证零白闪与幂等）。
      void syncThemeWithNativeShell(currentState);
    }
  }

  return currentState;
}

/** 仅供单元测试重置模块单例状态的清理钩子。 */
export function resetThemeSystemForTest(): void {
  if (broadcastChannelRef !== undefined) {
    try {
      broadcastChannelRef.close();
    } catch {
      // ignore
    }
  }
  broadcastChannelRef = undefined;
  customThemes.clear();
  listeners.clear();
  initialized = false;
  lastReceivedBroadcastTs = 0;
  nativeSyncSeq = 0;
  shellThemeReady = false;
  syncCustomThemeStyleTag();
  currentState = {
    theme: 'dark',
    glass: false,
    desiredBackdrop: 'mica',
    activeNativeBackdrop: 'none',
  };
}
