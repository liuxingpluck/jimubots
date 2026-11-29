/**
 * JimuBots 双形态学习系统顶层壳体（App.tsx）：
 * - 顶部紧凑导航栏：品牌标识、双形态一键切换胶囊（形态 A 架构画布 / 形态 B 代码 Playground）、
 *   返回 CTList 清单（../ctlist/）与主工作台（../）链接、深/浅色主题切换按钮；
 * - 主体区全高无缝承载形态 A 与形态 B，默认深色主题并持久化用户偏好。
 */
import * as React from 'react';
import * as archModeMod from './ArchCanvasMode.tsx';
import * as codeModeMod from './CodePlaygroundMode.tsx';
import * as diffModeMod from './PayloadDiffMode.tsx';
import * as xrayModeMod from './PluginsXrayMode.tsx';

/** 学习系统与联调工作台多形态枚举。 */
type PlaygroundMode = 'arch' | 'code' | 'xray' | 'diff';

/** 页面主题模式枚举。 */
type PlaygroundTheme = 'dark' | 'light';

/** 主题偏好 localStorage 键名。 */
const THEME_STORAGE_KEY = 'jimubots.playground.theme.v1';

/**
 * 读取初始主题偏好（默认深色）。
 * @returns 主题模式。
 */
function loadInitialTheme(): PlaygroundTheme {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light') return 'light';
  } catch {
    //G 忽略隐私模式下 localStorage 读取受限。
  }
  return 'dark';
}

/**
 * 根据 URL 参数或哈希决定初始学习形态（默认进入形态 A 互动架构点亮画布）。
 * @returns 初始形态枚举。
 */
function loadInitialMode(): PlaygroundMode {
  try {
    const searchParams = new URLSearchParams(window.location.search);
    const modeQuery = searchParams.get('mode');
    if (modeQuery === 'code' || window.location.hash === '#code') return 'code';
    if (modeQuery === 'xray' || window.location.hash === '#xray') return 'xray';
    if (modeQuery === 'diff' || window.location.hash === '#diff') return 'diff';
  } catch {
    //G 忽略异常 URL 解析。
  }
  return 'arch';
}

/**
 * 获取主题切换按钮文案。
 * @param currentTheme 当前主题模式。
 * @returns 按钮展示文案。
 */
function getThemeButtonLabel(currentTheme: PlaygroundTheme): string {
  if (currentTheme === 'dark') return '☀️ 浅色';

  return '🌙 深色';
}

/**
 * 获取形态切换胶囊按钮的 CSS 类名。
 * @param isActive 是否为当前选中形态。
 * @returns CSS 类名。
 */
function getModeTabClass(isActive: boolean): string {
  if (isActive) return 'pg-mode-pill is-active';

  return 'pg-mode-pill';
}

/**
 * 积木AI 双形态学习系统根组件。
 * @returns 应用完整视图。
 */
export function App(): React.JSX.Element {
  const [activeMode, setActiveMode] = React.useState<PlaygroundMode>(() => loadInitialMode());
  const [activeTheme, setActiveTheme] = React.useState<PlaygroundTheme>(() => loadInitialTheme());

  //M 同步主题属性到 <html data-theme> 与 meta theme-color，确保滚动条与原生控件一致。
  React.useEffect(() => {
    document.documentElement.dataset.theme = activeTheme;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme !== null) {
      let colorHex = '#0f1117';
      if (activeTheme === 'light') {
        colorHex = '#f8fafc';
      }
      metaTheme.setAttribute('content', colorHex);
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, activeTheme);
    } catch {
      //G 忽略存储异常。
    }
  }, [activeTheme]);

  const handleToggleTheme = (): void => {
    setActiveTheme((prevTheme) => {
      if (prevTheme === 'dark') return 'light';

      return 'dark';
    });
  };

  return (
    <div className="pg-app-shell">
      <header className="pg-topbar">
        <div className="pg-brand">
          <span className="pg-brand-icon" aria-hidden="true">
            🎮
          </span>
          <span className="pg-brand-name">积木AI 学习系统</span>
          <span className="pg-brand-ver">v0.8</span>
        </div>

        <nav className="pg-mode-switcher" role="tablist" aria-label="学习与联调形态切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'arch'}
            className={getModeTabClass(activeMode === 'arch')}
            onClick={() => setActiveMode('arch')}
          >
            🎨 架构画布
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'code'}
            className={getModeTabClass(activeMode === 'code')}
            onClick={() => setActiveMode('code')}
          >
            💻 代码实验
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'xray'}
            className={getModeTabClass(activeMode === 'xray')}
            onClick={() => setActiveMode('xray')}
          >
            🩻 插件 X 光
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'diff'}
            className={getModeTabClass(activeMode === 'diff')}
            onClick={() => setActiveMode('diff')}
          >
            ⚖️ 载荷对比
          </button>
        </nav>

        <div className="pg-topbar-actions">
          <a className="pg-nav-link" href="../ctlist/">
            📋 CTList 清单
          </a>
          <a className="pg-nav-link" href="../">
            💬 主工作台
          </a>
          <button
            type="button"
            className="pg-theme-btn"
            aria-label="切换深色或浅色主题"
            onClick={handleToggleTheme}
          >
            {getThemeButtonLabel(activeTheme)}
          </button>
        </div>
      </header>

      <main className="pg-main-stage">
        {activeMode === 'arch' && <archModeMod.ArchCanvasMode activeTheme={activeTheme} />}
        {activeMode === 'code' && <codeModeMod.CodePlaygroundMode activeTheme={activeTheme} />}
        {activeMode === 'xray' && <xrayModeMod.PluginsXrayMode activeTheme={activeTheme} />}
        {activeMode === 'diff' && <diffModeMod.PayloadDiffMode activeTheme={activeTheme} />}
      </main>
    </div>
  );
}
