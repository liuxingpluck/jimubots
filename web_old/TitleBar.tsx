/**
 * JimuBots 一体化极简原生标题栏与微信风去边框弹出胶囊：
 * - 38px 顶部标题栏仅保留左侧品牌/内核版本号/在线状态与纯拖拽区（4 大主导航全部归位左侧 IconRail）；
 * - 顶栏右侧在主题切换按钮左侧统一承接全局「外部程序」下拉浮层（启停/重探/独立窗口打开/空态提示）；
 * - 空白区与品牌区标注 `data-tauri-drag-region`，交互按钮保持可点击，非最大化态保留 4px 边缘缩放热区。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as nativeShell from './NativeShell.ts';
import * as themeMod from './Theme.ts';
import type * as types from './Types.ts';

/** 主题与毛玻璃切换弹出胶囊属性。 */
export interface ThemeSwitcherPopoverProps {
  readonly children: react.JSX.Element;                                   /** 触发弹出层的按钮元素 */
  readonly placement?: 'topRight' | 'bottomRight' | 'rightBottom' | 'left'; /** 弹出方位 */
}

/**
 * 微信风极简去边框多主题与毛玻璃开关弹出面板（可在桌面顶栏、侧栏月亮按钮、移动端顶栏与登录门户通用）。
 * @param props 组件属性。
 * @returns 带有主题面板 Popover 包装的触发节点。
 */
export function ThemeSwitcherPopover(props: ThemeSwitcherPopoverProps): react.JSX.Element {
  const [open, setOpen] = react.useState<boolean>(false);
  const [themeState, setThemeState] = react.useState<types.ThemePreferenceState>(() =>
    themeMod.getThemeState(),
  );
  const [themeList, setThemeList] = react.useState<readonly types.ThemeDefinition[]>(() =>
    themeMod.listRegisteredThemes(),
  );

  react.useEffect(() => {
    setThemeState(themeMod.getThemeState());
    setThemeList(themeMod.listRegisteredThemes());
    return themeMod.subscribeThemeChange((nextState) => {
      setThemeState(nextState);
      setThemeList(themeMod.listRegisteredThemes());
    });
  }, []);

  const currentThemeDef = themeMod.getThemeDefinition(themeState.theme);
  const inNativeShell = nativeShell.isNativeShell();
  const backdropSupportedByTheme = currentThemeDef.allowGlass && currentThemeDef.defaultBackdrop !== 'none';

  const popoverContent = (
    <div className="jb-theme-popover-card" role="dialog" aria-label="外观主题与毛玻璃设置">
      <div className="jb-theme-popover__head">
        <span className="jb-theme-popover__title">界面外观</span>
        <span className="jb-theme-popover__badge">{currentThemeDef.label}</span>
      </div>

      <div className="jb-theme-grid" role="radiogroup" aria-label="选择颜色主题">
        {themeList.map((entry) => {
          const isSelected = entry.id === themeState.theme;
          return (
            <button
              key={entry.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className="jb-theme-option"
              data-active={isSelected}
              title={entry.description}
              onClick={() => {
                themeMod.setThemeMode(entry.id);
              }}
            >
              <span
                className="jb-theme-swatch"
                style={{
                  background: entry.previewBg,
                  borderColor: entry.previewAccent,
                }}
                aria-hidden="true"
              >
                <span
                  className="jb-theme-swatch__inner"
                  style={{ background: entry.previewSurface }}
                />
                <span
                  className="jb-theme-swatch__dot"
                  style={{ background: entry.previewAccent }}
                />
              </span>
              <span className="jb-theme-option__meta">
                <span className="jb-theme-option__name">{entry.label}</span>
                <span className="jb-theme-option__desc">{entry.description}</span>
              </span>
              {isSelected && (
                <antdIcons.CheckOutlined className="jb-theme-option__check" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      <div className="jb-theme-popover__divider" />

      <div className="jb-theme-glass-row">
        <div className="jb-theme-glass-row__info">
          <span className="jb-theme-glass-row__label">毛玻璃质感</span>
          <span className="jb-theme-glass-row__hint">
            {currentThemeDef.allowGlass && '半透明层次叠加（受护眼与低性能自动兜底）'}
            {!currentThemeDef.allowGlass && '当前护眼主题保持纯色零模糊'}
          </span>
        </div>
        <antd.Switch
          size="small"
          checked={themeState.glass && currentThemeDef.allowGlass}
          disabled={!currentThemeDef.allowGlass}
          aria-label="切换毛玻璃质感"
          onChange={(checked) => {
            themeMod.setGlassEnabled(checked);
          }}
        />
      </div>

      {inNativeShell && themeState.glass && backdropSupportedByTheme && (
        <div className="jb-theme-backdrop-row">
          <span className="jb-theme-backdrop-row__label">窗口透底材质</span>
          <antd.Segmented
            size="small"
            value={themeState.desiredBackdrop}
            options={[
              { label: 'Mica', value: 'mica' },
              { label: 'Acrylic', value: 'acrylic' },
              { label: 'Tabbed', value: 'tabbed' },
            ]}
            onChange={(val) => {
              if (val === 'mica' || val === 'acrylic' || val === 'tabbed') {
                themeMod.setShellBackdropMode(val);
              }
            }}
          />
        </div>
      )}
    </div>
  );

  return (
    <antd.Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement={props.placement ?? 'bottomRight'}
      arrow={false}
      styles={{ container: { padding: 0 } }}
      content={popoverContent}
    >
      {props.children}
    </antd.Popover>
  );
}

/** 外部程序状态展示元信息查表（遵循 JM003 禁 switch）。 */
const TITLEBAR_PROGRAM_STATUS_META: Readonly<
  Record<types.ProgramRuntimeStatus, { readonly label: string; readonly badgeClass: string }>
> = {
  running: { label: '运行中', badgeClass: 'jb-ctx-badge--done' },
  starting: { label: '启动中', badgeClass: 'jb-ctx-badge--running' },
  unhealthy: { label: '异常', badgeClass: 'jb-ctx-badge--error' },
  failed: { label: '失败', badgeClass: 'jb-ctx-badge--error' },
  stopped: { label: '已停止', badgeClass: 'jb-ctx-badge--muted' },
  unknown: { label: '探测中', badgeClass: 'jb-ctx-badge--muted' },
};

/** 顶栏全局「外部程序」下拉浮层组件属性。 */
export interface ExternalProgramsPopoverProps {
  readonly programs: readonly types.ProgramSnapshot[];                  /** 已登记外部程序运行态列表 */
  readonly controllingProgramKey?: string;                               /** 正在执行启停或探活的程序键 */
  readonly onRefreshPrograms?: () => Promise<void>;                      /** 刷新外部程序状态列表回调 */
  readonly onControlProgram?: (
    name: string,
    action: 'start' | 'stop' | 'restart' | 'probe',
  ) => Promise<void>;                                                    /** 控制或重新探活外部程序回调 */
  /** 打开外部程序窗口回调 */
  readonly onLaunchProgramWindow?: (prog: types.ProgramSnapshot) => Promise<void>;
}

/**
 * 顶栏全局「外部程序」下拉浮层（位于主题切换按钮左侧）：
 * 集中管理跨会话伴随运行的外部程序（启停 / 探活 / 独立窗口打开），空态展示配置提示。
 * @param props 外部程序数据与控制回调。
 * @returns 带 Popover 下拉浮层的胶囊按钮。
 */
export function ExternalProgramsPopover(props: ExternalProgramsPopoverProps): react.JSX.Element {
  const [open, setOpen] = react.useState<boolean>(false);
  const [refreshing, setRefreshing] = react.useState<boolean>(false);

  const runningCount = props.programs.filter((item) => item.status === 'running').length;
  const totalCount = props.programs.length;

  let dotClass = 'jb-titlebar-dot jb-titlebar-dot--muted';
  if (runningCount > 0) {
    dotClass = 'jb-titlebar-dot jb-titlebar-dot--ok';
  }

  const popoverContent = (
    <div className="jb-prog-popover-card" role="dialog" aria-label="全局外部程序管理">
      <div className="jb-theme-popover__head">
        <span className="jb-theme-popover__title">
          <antdIcons.AppstoreOutlined style={{ marginRight: 6 }} />
          外部程序
        </span>
        <span className="jb-prog-popover__head-right">
          {totalCount > 0 && (
            <span className="jb-theme-popover__badge">
              {String(runningCount)}/{String(totalCount)}
            </span>
          )}
          {props.onRefreshPrograms !== undefined && (
            <button
              type="button"
              className="jb-ctx-mini-action"
              disabled={refreshing}
              aria-label="刷新外部程序列表"
              onClick={() => {
                setRefreshing(true);
                void props.onRefreshPrograms?.().finally(() => setRefreshing(false));
              }}
            >
              <antdIcons.ReloadOutlined spin={refreshing} />
              <span>刷新</span>
            </button>
          )}
        </span>
      </div>

      {totalCount === 0 && (
        <div className="jb-prog-popover__empty">可在设置中配置伴随外部程序</div>
      )}

      {totalCount > 0 && (
        <div className="jb-prog-popover__list">
          {props.programs.map((prog) => {
            const statusMeta = TITLEBAR_PROGRAM_STATUS_META[prog.status] ?? TITLEBAR_PROGRAM_STATUS_META.stopped;
            const isExternalProbe = prog.mode === 'external_probe' || prog.controllable === false;
            const canProbe =
              prog.hasProbe === true || prog.mode === 'external_probe' || prog.controllable === false;
            let modeLabel = '托管';
            if (isExternalProbe) {
              modeLabel = '外部探活';
            }
            if (prog.mode === 'managed' && prog.detectedExternal === true) {
              modeLabel = '托管 (外部接入)';
            }
            let statusLabel = statusMeta.label;
            if (prog.detectedExternal === true) {
              statusLabel = '外部已运行';
              if (prog.lastProbeLatencyMs !== undefined && prog.lastProbeLatencyMs !== null) {
                statusLabel = `外部已运行 (${String(prog.lastProbeLatencyMs)}ms)`;
              }
            }
            const isRunningLike =
              prog.status === 'running' || prog.status === 'starting' || prog.status === 'unhealthy';
            const hasUrl = prog.url !== null && prog.url.trim().length > 0;
            const busyStart = props.controllingProgramKey === `${prog.name}:start`;
            const busyStop = props.controllingProgramKey === `${prog.name}:stop`;
            const busyRestart = props.controllingProgramKey === `${prog.name}:restart`;
            const busyProbe = props.controllingProgramKey === `${prog.name}:probe`;
            const anyBusy = busyStart || busyStop || busyRestart || busyProbe;

            return (
              <div key={prog.name} className="jb-ctx-prog-card">
                <div className="jb-ctx-prog-card__top">
                  <span className="jb-ctx-prog-card__title" title={prog.name}>
                    {prog.title}
                  </span>
                  <span className="jb-ctx-prog-card__badges">
                    <span className="jb-ctx-mode-pill">{modeLabel}</span>
                    <span className={`jb-ctx-badge ${statusMeta.badgeClass}`}>
                      {prog.status === 'running' && <span className="jb-ctx-badge__dot" aria-hidden="true" />}
                      <span>{statusLabel}</span>
                    </span>
                  </span>
                </div>

                <div className="jb-ctx-prog-card__meta">
                  <span>{prog.name}</span>
                  {prog.pid !== null && <span>· PID {String(prog.pid)}</span>}
                  {prog.lastProbeLatencyMs !== undefined && prog.lastProbeLatencyMs !== null && (
                    <span>· {String(prog.lastProbeLatencyMs)}ms</span>
                  )}
                </div>

                {hasUrl && (
                  <div className="jb-ctx-ws-root" title={prog.url ?? ''}>
                    {prog.url}
                  </div>
                )}

                {prog.lastError.trim().length > 0 && (
                  <div className="jb-ctx-prog-card__err" title={prog.lastError}>
                    {prog.lastError}
                  </div>
                )}

                <div className="jb-ctx-prog-card__actions">
                  {!isExternalProbe && props.onControlProgram !== undefined && !isRunningLike && (
                    <button
                      type="button"
                      className="jb-ctx-primary-btn"
                      disabled={!prog.enabled || anyBusy}
                      onClick={() => void props.onControlProgram?.(prog.name, 'start')}
                    >
                      <antdIcons.PlayCircleOutlined />
                      <span>
                        {busyStart && '启动中…'}
                        {!busyStart && '启动'}
                      </span>
                    </button>
                  )}
                  {!isExternalProbe && props.onControlProgram !== undefined && isRunningLike && (
                    <>
                      <button
                        type="button"
                        className="jb-ctx-ghost-btn"
                        disabled={anyBusy}
                        onClick={() => void props.onControlProgram?.(prog.name, 'stop')}
                      >
                        <antdIcons.PauseCircleOutlined />
                        <span>
                          {busyStop && '停止中…'}
                          {!busyStop && '停止'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="jb-ctx-ghost-btn"
                        disabled={!prog.enabled || anyBusy}
                        onClick={() => void props.onControlProgram?.(prog.name, 'restart')}
                      >
                        <antdIcons.RedoOutlined />
                        <span>
                          {busyRestart && '重启中…'}
                          {!busyRestart && '重启'}
                        </span>
                      </button>
                    </>
                  )}
                  {canProbe && props.onControlProgram !== undefined && (
                    <button
                      type="button"
                      className="jb-ctx-ghost-btn"
                      disabled={anyBusy}
                      onClick={() => void props.onControlProgram?.(prog.name, 'probe')}
                    >
                      <antdIcons.ApiOutlined />
                      <span>
                        {busyProbe && '探测中…'}
                        {!busyProbe && '重新探测'}
                      </span>
                    </button>
                  )}
                  {hasUrl && props.onLaunchProgramWindow !== undefined && (
                    <button
                      type="button"
                      className="jb-ctx-mini-action"
                      onClick={() => {
                        setOpen(false);
                        void props.onLaunchProgramWindow?.(prog);
                      }}
                    >
                      <antdIcons.ExportOutlined />
                      <span>打开窗口</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <antd.Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      arrow={false}
      styles={{ container: { padding: 0 } }}
      content={popoverContent}
    >
      <button
        type="button"
        className="jb-titlebar__prog-btn"
        aria-label="管理外部程序"
        title="查看或控制全局伴随外部程序"
      >
        <span className={dotClass} aria-hidden="true" />
        <antdIcons.AppstoreOutlined />
        <span>外部程序</span>
        {totalCount > 0 && (
          <span className="jb-titlebar__prog-count">
            {String(runningCount)}/{String(totalCount)}
          </span>
        )}
        <antdIcons.DownOutlined style={{ fontSize: 9, opacity: 0.7 }} />
      </button>
    </antd.Popover>
  );
}

/** 原生无边框一体化标题栏组件属性。 */
export interface TitleBarProps {
  readonly authenticated: boolean;                        /** 是否已完成身份认证 */
  readonly kernelVersion: string;                         /** 后端内核版本号 */
  readonly shellVersion: string;                          /** 桌面壳版本号 */
  readonly healthOnline: boolean;                         /** 后端健康探针是否在线 */
  readonly healthTooltip: string;                         /** 健康状态悬浮详情 */
  readonly programs?: readonly types.ProgramSnapshot[];   /** 已登记外部程序运行态列表 */
  readonly controllingProgramKey?: string;                /** 正在执行启停或探活的程序键 */
  readonly onRefreshPrograms?: () => Promise<void>;       /** 刷新外部程序状态列表回调 */
  readonly onControlProgram?: (
    name: string,
    action: 'start' | 'stop' | 'restart' | 'probe',
  ) => Promise<void>;                                     /** 控制外部程序回调 */
  /** 打开外部程序窗口回调 */
  readonly onLaunchProgramWindow?: (prog: types.ProgramSnapshot) => Promise<void>;
  readonly replyAckEnabled?: boolean;                     /** 是否开启待阅回复人工确认模式 */
  readonly unackedReplyCount?: number;                    /** 当前未读 AI 回复条数 */
  readonly onOpenReplyAckDrawer?: () => void;             /** 点击打开「待阅回复」侧滑抽屉回调 */
  readonly showProgramsPopover?: boolean;                 /** 是否展示顶栏外部程序下拉浮层 */
}

/**
 * 38px 极简一体化原生标题栏组件（普通浏览器或非主窗口自动返回 null）。
 * @param props 顶栏属性。
 * @returns 原生标题栏与边缘缩放热区，或 null。
 */
export function TitleBar(props: TitleBarProps): react.JSX.Element | null {
  const isMainNative = nativeShell.isMainNativeWindow();
  const [maximized, setMaximized] = react.useState<boolean>(true);
  const [themeState, setThemeState] = react.useState<types.ThemePreferenceState>(() =>
    themeMod.getThemeState(),
  );

  react.useEffect(() => {
    setThemeState(themeMod.getThemeState());
    return themeMod.subscribeThemeChange(setThemeState);
  }, []);

  react.useEffect(() => {
    if (!isMainNative) return;

    //M 标记宿主正运行无边框原生顶栏，供全局 CSS 将 AntD Drawer/Modal 锚定在 38px 顶栏下方，确保任意缩放下标题栏永不被遮挡且始终可拖拽。
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.nativeTitlebar = 'true';
    }

    let cancelled = false;
    let cleanupResize: (() => void) | undefined;

    const refreshMaxState = async (): Promise<void> => {
      const nextMaximized = await nativeShell.isWindowMaximized();
      if (!cancelled) {
        setMaximized(nextMaximized);
      }
    };

    void refreshMaxState();
    void nativeShell
      .subscribeWindowResized(() => {
        void refreshMaxState();
      })
      .then((unlisten) => {
        if (cancelled) {
          unlisten();
          return;
        }
        cleanupResize = unlisten;
      });

    return () => {
      cancelled = true;
      cleanupResize?.();
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.nativeTitlebar;
      }
    };
  }, [isMainNative]);

  if (!isMainNative) return null;

  const displayVersion = props.kernelVersion || props.shellVersion;
  const activeThemeDef = themeMod.getThemeDefinition(themeState.theme);
  let onlineDotClass = 'jb-titlebar-dot jb-titlebar-dot--err';
  let onlineText = '离线';
  if (props.healthOnline) {
    onlineDotClass = 'jb-titlebar-dot jb-titlebar-dot--ok';
    onlineText = '在线';
  }

  const handleToggleMaximize = async (): Promise<void> => {
    await nativeShell.toggleMaximizeWindow();
    const nextState = await nativeShell.isWindowMaximized();
    setMaximized(nextState);
  };

  let maxAriaLabel = '最大化窗口';
  if (maximized) {
    maxAriaLabel = '还原窗口';
  }

  return (
    <>
      <header className="jb-titlebar" data-tauri-drag-region="">
        <div className="jb-titlebar__left" data-tauri-drag-region="deep">
          <span className="jb-titlebar__brand" data-tauri-drag-region="deep">
            <span className="jb-titlebar__logo" aria-hidden="true">积</span>
            <span className="jb-titlebar__name">积木AI</span>
            {displayVersion.length > 0 && <span className="jb-titlebar__ver">v{displayVersion}</span>}
          </span>

          <antd.Tooltip title={props.healthTooltip} placement="bottom">
            <span className="jb-titlebar__health" data-tour="health-autoreload" data-tauri-drag-region="deep">
              <span className={onlineDotClass} aria-hidden="true" />
              <span>{onlineText}</span>
            </span>
          </antd.Tooltip>
        </div>

        <div className="jb-titlebar__spacer" data-tauri-drag-region="" />

        {props.authenticated && props.replyAckEnabled === true && props.onOpenReplyAckDrawer !== undefined && (
          <div className="jb-titlebar__programs-slot">
            <button
              type="button"
              className="jb-titlebar__ack-btn"
              data-has-unread={(props.unackedReplyCount ?? 0) > 0}
              aria-label="打开待阅回复收件箱"
              title="查看尚未确认已读的内部 Bot 与外部 AI 回复"
              onClick={props.onOpenReplyAckDrawer}
            >
              <antdIcons.InboxOutlined />
              <span>待阅回复</span>
              <span
                className="jb-titlebar__ack-count"
                data-has-unread={(props.unackedReplyCount ?? 0) > 0}
              >
                {String(props.unackedReplyCount ?? 0)}
              </span>
            </button>
          </div>
        )}

        {props.authenticated && props.showProgramsPopover !== false && (
          <div className="jb-titlebar__programs-slot">
            <ExternalProgramsPopover
              programs={props.programs ?? []}
              controllingProgramKey={props.controllingProgramKey}
              onRefreshPrograms={props.onRefreshPrograms}
              onControlProgram={props.onControlProgram}
              onLaunchProgramWindow={props.onLaunchProgramWindow}
            />
          </div>
        )}

        <div className="jb-titlebar__theme-slot">
          <ThemeSwitcherPopover placement="bottomRight">
            <button
              type="button"
              className="jb-titlebar__theme-btn"
              aria-label="切换主题与毛玻璃"
              title={`当前外观：${activeThemeDef.label}`}
            >
              <span
                className="jb-titlebar__theme-dot"
                style={{
                  background: activeThemeDef.previewBg,
                  borderColor: activeThemeDef.previewAccent,
                }}
                aria-hidden="true"
              />
              <span>{activeThemeDef.label}</span>
              <antdIcons.DownOutlined style={{ fontSize: 9, opacity: 0.7 }} />
            </button>
          </ThemeSwitcherPopover>
        </div>

        <div className="jb-titlebar__controls" aria-label="原生窗口控制按钮">
          <button
            type="button"
            className="jb-titlebar__btn"
            aria-label="最小化"
            title="最小化"
            onClick={() => void nativeShell.minimizeWindow()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <line x1="1" y1="5" x2="9" y2="5" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>

          <button
            type="button"
            className="jb-titlebar__btn"
            aria-label={maxAriaLabel}
            title={maxAriaLabel}
            onClick={() => void handleToggleMaximize()}
          >
            {maximized && (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="3" y="1.5" width="5.5" height="5.5" stroke="currentColor" strokeWidth="1.1" />
                <rect
                  x="1.5"
                  y="3"
                  width="5.5"
                  height="5.5"
                  fill="var(--jb-bg-topbar)"
                  stroke="currentColor"
                  strokeWidth="1.1"
                />
              </svg>
            )}
            {!maximized && (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1.1" />
              </svg>
            )}
          </button>

          <button
            type="button"
            className="jb-titlebar__btn jb-titlebar__btn--close"
            aria-label="关闭到托盘"
            title="关闭到托盘"
            onClick={() => void nativeShell.closeWindow()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <line x1="1.5" y1="1.5" x2="8.5" y2="8.5" stroke="currentColor" strokeWidth="1.2" />
              <line x1="8.5" y1="1.5" x2="1.5" y2="8.5" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
        </div>
      </header>

      {/* 非最大化态下保留 4px 边缘拖拽缩放热区，防止无边框窗口在部分 DPI 下无法拉边 */}
      {!maximized && (
        <>
          <div
            className="jb-win-resize-edge jb-win-resize-edge--left"
            aria-hidden="true"
            onPointerDown={() => void nativeShell.startWindowResizeDragging('West')}
          />
          <div
            className="jb-win-resize-edge jb-win-resize-edge--right"
            aria-hidden="true"
            onPointerDown={() => void nativeShell.startWindowResizeDragging('East')}
          />
          <div
            className="jb-win-resize-edge jb-win-resize-edge--bottom"
            aria-hidden="true"
            onPointerDown={() => void nativeShell.startWindowResizeDragging('South')}
          />
          <div
            className="jb-win-resize-edge jb-win-resize-edge--se"
            aria-hidden="true"
            onPointerDown={() => void nativeShell.startWindowResizeDragging('SouthEast')}
          />
        </>
      )}
    </>
  );
}
