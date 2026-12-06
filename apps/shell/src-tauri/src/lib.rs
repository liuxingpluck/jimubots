//! JimuBots 极简零业务逻辑桌面壳子核心模块：
//! 1. 零 C 盘 WebView2 双重锁定；
//! 2. 系统托盘（隐藏不退、刷新界面、动态外部程序菜单、重启后端、彻底退出）；
//! 3. `window_mode: detachable` 独立多窗口（已开聚焦不重复开，复用零 C 盘 WebView2 缓存）；
//! 4. `:30189` 热换版成功后自动同步原生窗口标题与刷新主窗口，退出时经 Windows Job Object 一次性清零整棵子进程树。

pub mod attention;
pub mod control_api;
pub mod crash_log;
pub mod job;
pub mod native_window;
pub mod supervisor;

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::WindowEffectsConfig;
use tauri::webview::{Color, NewWindowResponse, PageLoadEvent};
use tauri::window::{Effect, EffectsBuilder};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, Theme, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use crate::control_api::{
    BackdropKind, OpenWindowOutcome, OpenWindowPayload, ThemeOutcome, ThemeRequestPayload,
};
use crate::job::{apply_no_window_flag, ProcessJob};
use crate::native_window::{
    build_ext_window_label, build_jb_window_label, build_loopback_window_label,
    classify_native_target_with_ports, derive_window_title_with_brand, is_main_navigation_allowed,
    is_same_origin_url, is_trusted_ipc_label, resolve_ext_webview2_dir, NativeTarget,
    NativeWindowKind, MAX_EXT_WINDOWS,
};
use crate::supervisor::{
    build_single_instance_mutex_name, dispatch_window_mode, format_hot_update_tray_label,
    format_window_title_for_profile, resolve_current_shell_profile, validate_loopback_url,
    BackendSupervisor, ProgramDispatchAction, ProgramItem, ShellConfig, ShellProfile,
    SupervisorStatus, DEFAULT_SHELL_CONTROL_PORT, DEFAULT_SHELL_VERSION,
    DEFAULT_TRIAL_PORT, LOOPBACK_HOST, SHELL_VERSION,
};

const MAIN_WINDOW_LABEL: &str = "main";
const STARTUP_DARK_COLOR: Color = Color(10, 12, 16, 255);
const TRAY_ID: &str = "jimubots-tray";
const MENU_OPEN_MAIN: &str = "open_main";
const MENU_OPEN_CTLIST: &str = "open_ctlist";
const MENU_RELOAD_MAIN: &str = "reload_main";
const MENU_HOT_UPDATE_STATUS: &str = "hot_update_status";
const MENU_CHECK_HOT_UPDATE: &str = "check_hot_update";
const MENU_RESTART_BACKEND: &str = "restart_backend";
const MENU_QUIT_APP: &str = "quit_app";
const MENU_NO_PROGRAMS: &str = "no_programs";
const MENU_PROG_PREFIX: &str = "prog::";

#[cfg(target_os = "windows")]
const WINDOWS_NOTIFY_PS_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$title = [Environment]::GetEnvironmentVariable('JIMU_NOTIFY_TITLE')
$body = [Environment]::GetEnvironmentVariable('JIMU_NOTIFY_BODY')
if ([string]::IsNullOrWhiteSpace($title)) { $title = '积木AI' }
if ([string]::IsNullOrWhiteSpace($body)) { $body = $title }
$shown = $false
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $eTitle = [System.Security.SecurityElement]::Escape($title)
  $eBody = [System.Security.SecurityElement]::Escape($body)
  $xmlStr = "<toast><visual><binding template='ToastText02'><text id='1'>$eTitle</text><text id='2'>$eBody</text></binding></visual></toast>"
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($xmlStr)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
  $shown = $true
} catch {
  $shown = $false
}
if (-not $shown) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $ni = New-Object System.Windows.Forms.NotifyIcon
    $ni.Icon = [System.Drawing.SystemIcons]::Information
    $ni.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Info
    $ni.BalloonTipTitle = $title
    $ni.BalloonTipText = $body
    $ni.Visible = $true
    $ni.ShowBalloonTip(5000)
    Start-Sleep -Milliseconds 5500
    $ni.Dispose()
  } catch {
  }
}
"#;

/// 跨平台派发托盘原生右下角桌面通知（Windows 下后台线程无黑框拉起 PowerShell，严格经环境变量传参防注入）。
pub fn dispatch_desktop_notification(payload: control_api::NotifyPayload) -> bool {
    #[cfg(target_os = "windows")]
    {
        let spawn_result = std::thread::Builder::new()
            .name("jimubots-shell-notify".to_string())
            .spawn(move || {
                let mut cmd = Command::new("powershell.exe");
                cmd.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-STA",
                    "-Command",
                    WINDOWS_NOTIFY_PS_SCRIPT,
                ])
                .env("JIMU_NOTIFY_TITLE", &payload.title)
                .env("JIMU_NOTIFY_BODY", &payload.body)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
                if let Some(url) = payload.url.as_deref() {
                    cmd.env("JIMU_NOTIFY_URL", url);
                }
                apply_no_window_flag(&mut cmd);
                match cmd.status() {
                    Ok(_) => {}
                    Err(err) => {
                        eprintln!("[jimubots-shell] WARN: 弹出 Windows 原生通知失败：{err}");
                    }
                }
            });
        match spawn_result {
            Ok(_) => true,
            Err(err) => {
                eprintln!("[jimubots-shell] WARN: 启动桌面通知线程失败：{err}");
                false
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        eprintln!(
            "[jimubots-shell] notify: title={:?} body={:?} url={:?}",
            payload.title, payload.body, payload.url
        );
        true
    }
}

/// 按运行档案生成桌面壳子启动阶段主窗口默认标题（统一读取 `version.json` 注入的 `SHELL_VERSION`）。
pub fn initial_main_window_title_for_profile(profile: &ShellProfile) -> String {
    format_window_title_for_profile(profile, SHELL_VERSION)
}

/// 生成桌面壳子启动阶段主窗口默认标题（统一读取 `version.json` 注入的 `SHELL_VERSION`）。
pub fn initial_main_window_title() -> String {
    initial_main_window_title_for_profile(&ShellProfile::legacy())
}

/// 当后端健康探针就绪且返回有效 `version` 时，按运行档案计算需同步至原生标题栏的窗口标题。
pub fn resolve_synced_window_title_for_profile(
    profile: &ShellProfile,
    status: &SupervisorStatus,
) -> Option<String> {
    if !status.health_ok {
        return None;
    }
    let ver = status.backend_version.as_deref()?.trim();
    if ver.is_empty() {
        return None;
    }
    Some(format_window_title_for_profile(profile, ver))
}

/// 当后端健康探针就绪且返回有效 `version` 时，计算需同步至原生标题栏的窗口标题。
pub fn resolve_synced_window_title(status: &SupervisorStatus) -> Option<String> {
    resolve_synced_window_title_for_profile(&ShellProfile::legacy(), status)
}

/// 构建注入主 WebView 的初始化脚本（按运行档案注入后端地址、壳子版本号、控制 API 端口与实例显示名）。
pub fn build_init_script_with_profile(
    server_url: &str,
    shell_version: &str,
    control_port: u16,
    profile: &ShellProfile,
) -> String {
    let default_server = format!("http://{LOOPBACK_HOST}:{}", profile.default_server_port);
    let server_json = serde_json::to_string(server_url)
        .unwrap_or_else(|_| serde_json::to_string(&default_server).unwrap_or_default());
    let version_json = serde_json::to_string(shell_version)
        .unwrap_or_else(|_| format!("\"{DEFAULT_SHELL_VERSION}\""));
    let app_name_json = serde_json::to_string(&profile.app_display_name)
        .unwrap_or_else(|_| "\"积木AI\"".to_string());
    format!(
        "window.__JIMUBOTS_SERVER__ = {server_json};\nwindow.__JIMUBOTS_SHELL_VERSION__ = {version_json};\nwindow.__JIMUBOTS_SHELL_CONTROL_PORT__ = {control_port};\nwindow.__JIMUBOTS_APP_NAME__ = {app_name_json};"
    )
}

/// 构建注入主 WebView 的初始化脚本（在每次文档加载前注入后端地址、壳子版本号与控制 API 端口）。
pub fn build_init_script_with_control(
    server_url: &str,
    shell_version: &str,
    control_port: u16,
) -> String {
    build_init_script_with_profile(
        server_url,
        shell_version,
        control_port,
        &ShellProfile::legacy(),
    )
}

/// 构建注入主 WebView 的初始化脚本（在每次文档加载前注入后端地址与壳子版本号）。
pub fn build_init_script(server_url: &str, shell_version: &str) -> String {
    build_init_script_with_control(server_url, shell_version, DEFAULT_SHELL_CONTROL_PORT)
}

/// 判定刷新主窗口时是否需要直接重新导航至 `http://127.0.0.1:{port}/`；
/// 已在目标回环地址时返回 `None`，由调用方执行 `window.location.reload()`。
pub fn should_navigate_instead_of_reload(
    current_url: &str,
    port: u16,
    health_ok: bool,
) -> Option<String> {
    if !health_ok {
        return None;
    }
    if let Ok(parsed) = tauri::Url::parse(current_url) {
        let same_host = matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"));
        let same_port = parsed.port_or_known_default() == Some(port);
        if parsed.scheme() == "http" && same_host && same_port {
            return None;
        }
    }
    Some(format!("http://{LOOPBACK_HOST}:{port}/"))
}

/// 已应用到原生窗口的主题与 DWM 材质状态缓存（用于幂等去重与降级追踪）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellThemeAppliedState {
    pub theme: String,
    pub requested_backdrop: BackdropKind,
    pub effective_backdrop: BackdropKind,
    pub applied_label: String,
    pub degraded: bool,
    pub forced: Option<String>,
    pub reason: Option<String>,
    pub applied_on_window: bool,
}

impl Default for ShellThemeAppliedState {
    fn default() -> Self {
        Self {
            theme: "dark".to_string(),
            requested_backdrop: BackdropKind::None,
            effective_backdrop: BackdropKind::None,
            applied_label: "none".to_string(),
            degraded: false,
            forced: None,
            reason: None,
            applied_on_window: false,
        }
    }
}

/// 主题与操作系统 DWM 能力匹配计算结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeBackdropPlan {
    pub effective_backdrop: BackdropKind,
    pub applied_label: String,
    pub degraded: bool,
    pub forced: Option<String>,
    pub reason: Option<String>,
}

/// 强制使用纯实色背景（禁用 DWM 透明材质）的主题标识集合。
pub fn is_opaque_only_theme(theme: &str) -> bool {
    matches!(
        theme.trim().to_ascii_lowercase().as_str(),
        "claude-warm" | "eyecare-green"
    )
}

/// 根据主题名称推导原生窗口明暗系与实色底色（与 `Chat.css` 颜色严格对齐）。
pub fn theme_window_chrome(theme: &str) -> (Theme, Color) {
    match theme.trim().to_ascii_lowercase().as_str() {
        "claude-warm" => (Theme::Light, Color(245, 240, 230, 255)),
        "eyecare-green" => (Theme::Light, Color(199, 237, 204, 255)),
        "pure-white" | "light" => (Theme::Light, Color(255, 255, 255, 255)),
        _ => (Theme::Dark, STARTUP_DARK_COLOR),
    }
}

/// 依据主题名称与当前 Windows Build 号计算最终 DWM 材质及优雅降级策略（纯函数可单测）。
pub fn resolve_theme_backdrop_plan(
    theme: &str,
    requested: BackdropKind,
    windows_build: Option<u32>,
) -> ThemeBackdropPlan {
    let norm_theme = theme.trim().to_ascii_lowercase();
    if is_opaque_only_theme(&norm_theme) {
        let forced_on = requested != BackdropKind::None;
        return ThemeBackdropPlan {
            effective_backdrop: BackdropKind::None,
            applied_label: "none".to_string(),
            degraded: forced_on,
            forced: if forced_on {
                Some("opaque_theme".to_string())
            } else {
                None
            },
            reason: if forced_on {
                Some(format!("theme_{norm_theme}_requires_opaque"))
            } else {
                None
            },
        };
    }

    if requested == BackdropKind::None {
        return ThemeBackdropPlan {
            effective_backdrop: BackdropKind::None,
            applied_label: "none".to_string(),
            degraded: false,
            forced: None,
            reason: None,
        };
    }

    match windows_build {
        Some(build) if build >= 22621 => ThemeBackdropPlan {
            effective_backdrop: requested,
            applied_label: requested.as_str().to_string(),
            degraded: false,
            forced: None,
            reason: None,
        },
        Some(build) if build >= 22000 => match requested {
            BackdropKind::Tabbed => ThemeBackdropPlan {
                effective_backdrop: BackdropKind::Mica,
                applied_label: "mica".to_string(),
                degraded: true,
                forced: None,
                reason: Some("win11_21h2_tabbed_fallback_mica".to_string()),
            },
            other => ThemeBackdropPlan {
                effective_backdrop: other,
                applied_label: other.as_str().to_string(),
                degraded: false,
                forced: None,
                reason: None,
            },
        },
        Some(build) if build >= 17763 => match requested {
            BackdropKind::Acrylic => ThemeBackdropPlan {
                effective_backdrop: BackdropKind::Acrylic,
                applied_label: "acrylic".to_string(),
                degraded: false,
                forced: None,
                reason: None,
            },
            BackdropKind::Mica | BackdropKind::Tabbed => ThemeBackdropPlan {
                effective_backdrop: BackdropKind::Acrylic,
                applied_label: "win10_fallback".to_string(),
                degraded: true,
                forced: None,
                reason: Some("win10_dwm_acrylic_fallback".to_string()),
            },
            BackdropKind::None => ThemeBackdropPlan {
                effective_backdrop: BackdropKind::None,
                applied_label: "none".to_string(),
                degraded: false,
                forced: None,
                reason: None,
            },
        },
        _ => ThemeBackdropPlan {
            effective_backdrop: BackdropKind::None,
            applied_label: "fallback".to_string(),
            degraded: true,
            forced: None,
            reason: Some("unsupported_os_dwm".to_string()),
        },
    }
}

#[cfg(windows)]
#[repr(C)]
struct OsVersionInfoW {
    dw_os_version_info_size: u32,
    dw_major_version: u32,
    dw_minor_version: u32,
    dw_build_number: u32,
    dw_platform_id: u32,
    sz_csd_version: [u16; 128],
}

#[cfg(windows)]
#[link(name = "ntdll")]
extern "system" {
    fn RtlGetVersion(lp_version_information: *mut OsVersionInfoW) -> i32;
}

/// 读取当前 Windows 真实 Build 号（经由 `ntdll!RtlGetVersion` 绕开清单伪装）。
pub fn query_windows_build_number() -> Option<u32> {
    #[cfg(windows)]
    {
        let mut info = OsVersionInfoW {
            dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
            dw_major_version: 0,
            dw_minor_version: 0,
            dw_build_number: 0,
            dw_platform_id: 0,
            sz_csd_version: [0; 128],
        };
        let status = unsafe { RtlGetVersion(&mut info) };
        if status == 0 && info.dw_build_number > 0 {
            Some(info.dw_build_number)
        } else {
            None
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn apply_theme_to_webview_window(
    win: &WebviewWindow,
    theme: &str,
    backdrop: BackdropKind,
) -> bool {
    let (win_theme, solid_bg) = theme_window_chrome(theme);
    let _ = win.set_theme(Some(win_theme));

    if backdrop == BackdropKind::None {
        let _ = win.set_effects(None::<WindowEffectsConfig>);
        let _ = win.set_background_color(Some(solid_bg));
        let _ = win.as_ref().window().set_background_color(Some(solid_bg));
        return true;
    }

    let effect = match backdrop {
        BackdropKind::Mica => Effect::Mica,
        BackdropKind::Acrylic => Effect::Acrylic,
        BackdropKind::Tabbed => Effect::Tabbed,
        BackdropKind::None => return true,
    };

    // 先透明化 WebView2 表面并清除 tao 的纯色 GDI 背景画刷，避免 DWM 材质被底刷遮挡或反白。
    let _ = win.set_background_color(Some(Color(0, 0, 0, 0)));
    let _ = win.as_ref().window().set_background_color(None);

    let mut builder = EffectsBuilder::new().effect(effect);
    if matches!(effect, Effect::Acrylic) {
        let tint = match win_theme {
            Theme::Dark => Color(12, 16, 23, 185),
            _ => Color(248, 250, 252, 200),
        };
        builder = builder.color(tint);
    }

    if win.set_effects(Some(builder.build())).is_err() {
        let _ = win.set_effects(None::<WindowEffectsConfig>);
        let _ = win.set_background_color(Some(solid_bg));
        let _ = win.as_ref().window().set_background_color(Some(solid_bg));
        return false;
    }
    true
}

fn apply_plan_to_all_windows(
    app: &AppHandle,
    theme: &str,
    effective_backdrop: BackdropKind,
) -> bool {
    let mut main_ok = true;
    for (label, win) in app.webview_windows() {
        if label == MAIN_WINDOW_LABEL || label.starts_with("jb-") {
            let applied = apply_theme_to_webview_window(&win, theme, effective_backdrop);
            if label == MAIN_WINDOW_LABEL && !applied {
                main_ok = false;
            }
            continue;
        }
        // 小尺寸外部工具弹窗在开材质时优先使用 Acrylic 以保证内容可读性，单窗失败不中断整体切换。
        let child_backdrop = match effective_backdrop {
            BackdropKind::None => BackdropKind::None,
            _ => BackdropKind::Acrylic,
        };
        if !apply_theme_to_webview_window(&win, theme, child_backdrop) {
            eprintln!("[jimubots-shell] WARN: 子窗口 {label} 套用材质失败，已自动回退实色");
        }
    }
    main_ok
}

fn dispatch_theme_apply_sync(
    app: &AppHandle,
    theme: &str,
    effective_backdrop: BackdropKind,
) -> bool {
    let (tx, rx) = mpsc::channel::<bool>();
    let handle = app.clone();
    let owned_theme = theme.to_string();
    if app
        .run_on_main_thread(move || {
            let ok = apply_plan_to_all_windows(&handle, &owned_theme, effective_backdrop);
            let _ = tx.send(ok);
        })
        .is_err()
    {
        return false;
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
}

fn apply_shell_theme_sync(app: &AppHandle, payload: ThemeRequestPayload) -> ThemeOutcome {
    let clean_theme = {
        let t = payload.theme.trim().to_ascii_lowercase();
        if t.is_empty() {
            "dark".to_string()
        } else {
            t
        }
    };
    let build_num = query_windows_build_number();
    let plan = resolve_theme_backdrop_plan(&clean_theme, payload.backdrop, build_num);

    let Some(state) = app.try_state::<ShellState>() else {
        return ThemeOutcome {
            ok: true,
            theme: clean_theme,
            backdrop: BackdropKind::None,
            applied: "fallback".to_string(),
            degraded: true,
            changed: false,
            forced: plan.forced,
            reason: Some("state_uninitialized".to_string()),
        };
    };

    let is_ready = state.theme_ready.load(Ordering::SeqCst);

    if let Ok(prev) = state.current_theme_state.lock() {
        let same_target = prev.theme == clean_theme && prev.requested_backdrop == payload.backdrop;
        if same_target && (prev.applied_on_window || !is_ready) {
            return ThemeOutcome {
                ok: true,
                theme: prev.theme.clone(),
                backdrop: if prev.applied_on_window {
                    prev.effective_backdrop
                } else {
                    BackdropKind::None
                },
                applied: if prev.applied_on_window {
                    prev.applied_label.clone()
                } else {
                    "deferred".to_string()
                },
                degraded: prev.degraded,
                changed: false,
                forced: prev.forced.clone(),
                reason: prev.reason.clone(),
            };
        }
    }

    if !is_ready && plan.effective_backdrop != BackdropKind::None {
        // 首屏页面未完成加载前绝不提前开透明材质，仅更新标题栏与记录挂起状态防白闪。
        let _ = dispatch_theme_apply_sync(app, &clean_theme, BackdropKind::None);
        if let Ok(mut guard) = state.current_theme_state.lock() {
            *guard = ShellThemeAppliedState {
                theme: clean_theme.clone(),
                requested_backdrop: payload.backdrop,
                effective_backdrop: plan.effective_backdrop,
                applied_label: plan.applied_label.clone(),
                degraded: plan.degraded,
                forced: plan.forced.clone(),
                reason: plan.reason.clone(),
                applied_on_window: false,
            };
        }
        return ThemeOutcome {
            ok: true,
            theme: clean_theme,
            backdrop: BackdropKind::None,
            applied: "deferred".to_string(),
            degraded: plan.degraded,
            changed: true,
            forced: plan.forced,
            reason: Some("waiting_theme_ready".to_string()),
        };
    }

    let apply_ok = dispatch_theme_apply_sync(app, &clean_theme, plan.effective_backdrop);
    let (final_backdrop, final_label, final_degraded, final_reason) = if apply_ok {
        (
            plan.effective_backdrop,
            plan.applied_label,
            plan.degraded,
            plan.reason,
        )
    } else {
        (
            BackdropKind::None,
            "fallback".to_string(),
            true,
            Some("dwm_apply_failed".to_string()),
        )
    };

    if let Ok(mut guard) = state.current_theme_state.lock() {
        *guard = ShellThemeAppliedState {
            theme: clean_theme.clone(),
            requested_backdrop: payload.backdrop,
            effective_backdrop: final_backdrop,
            applied_label: final_label.clone(),
            degraded: final_degraded,
            forced: plan.forced.clone(),
            reason: final_reason.clone(),
            applied_on_window: true,
        };
    }

    ThemeOutcome {
        ok: true,
        theme: clean_theme,
        backdrop: final_backdrop,
        applied: final_label,
        degraded: final_degraded,
        changed: true,
        forced: plan.forced,
        reason: final_reason,
    }
}

/// 由 Tauri 托管的壳子全局运行时状态。
pub struct ShellState {
    pub config: ShellConfig,
    pub supervisor: Arc<BackendSupervisor>,
    pub port_cell: Arc<AtomicU16>,
    pub init_script: String,
    pub allow_exit: AtomicBool,
    pub shutdown_started: AtomicBool,
    pub theme_ready: AtomicBool,
    pub current_theme_state: Mutex<ShellThemeAppliedState>,
    pub tray_programs: Mutex<HashMap<String, ProgramItem>>,
    pub last_tray_signature: Mutex<String>,
    pub last_window_title: Mutex<Option<String>>,
    pub last_hot_update_applied_seq: AtomicU64,
    pub control_api: Mutex<Option<control_api::ControlApiHandle>>,
}

/// `open_program_window` IPC 返回结果。
#[derive(Debug, Clone, Serialize)]
pub struct OpenWindowResult {
    pub label: String,
    pub title: String,
    pub url: String,
    pub reused: bool,
}

#[tauri::command]
async fn get_shell_status(state: State<'_, ShellState>) -> Result<SupervisorStatus, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || sup.refresh_now())
        .await
        .map_err(|err| format!("读取主服务状态异常：{err}"))
}

#[tauri::command]
async fn restart_backend(state: State<'_, ShellState>) -> Result<SupervisorStatus, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || sup.restart_backend())
        .await
        .map_err(|err| format!("重启主服务任务异常：{err}"))?
}

#[tauri::command]
async fn check_hot_update(state: State<'_, ShellState>) -> Result<SupervisorStatus, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || {
        sup.check_hot_update_now()?;
        Ok(sup.snapshot())
    })
    .await
    .map_err(|err| format!("检查热更新任务异常：{err}"))?
}

#[tauri::command]
async fn restart_program(state: State<'_, ShellState>, name: String) -> Result<String, String> {
    let sup = Arc::clone(&state.supervisor);
    tauri::async_runtime::spawn_blocking(move || sup.restart_program(&name))
        .await
        .map_err(|err| format!("重启托管程序任务异常：{err}"))?
}

#[tauri::command]
fn open_program_window(
    webview: tauri::Webview,
    app: AppHandle,
    state: State<'_, ShellState>,
    name: String,
    title: String,
    url: String,
) -> Result<OpenWindowResult, String> {
    if !is_trusted_ipc_label(webview.label()) {
        return Err("当前窗口无权调用原生程序窗口命令".to_string());
    }
    open_program_window_internal(
        &app,
        &state.config.webview2_dir_path,
        &name,
        &title,
        &url,
    )
}

#[tauri::command]
async fn open_native_window(
    webview: tauri::Webview,
    app: AppHandle,
    url: String,
    title: Option<String>,
    name: Option<String>,
    kind_hint: Option<String>,
) -> Result<OpenWindowOutcome, String> {
    if !is_trusted_ipc_label(webview.label()) {
        return Err("当前窗口无权调用原生开窗命令".to_string());
    }
    let payload = OpenWindowPayload {
        url,
        title,
        name,
        kind_hint,
    };
    let outcome = tauri::async_runtime::spawn_blocking(move || dispatch_native_open_sync(&app, payload))
        .await
        .map_err(|err| format!("原生开窗任务异常：{err}"))?;
    Ok(outcome)
}

fn open_window_error(reason: impl Into<String>) -> OpenWindowOutcome {
    OpenWindowOutcome {
        ok: false,
        label: None,
        kind: None,
        url: None,
        reused: None,
        reason: Some(reason.into()),
    }
}

/// 在主线程安全创建或聚焦分类隔离后的 Tauri 原生窗口（支持传入运行档案的控制/试跑端口与品牌名）。
pub fn open_native_window_on_main_for_profile(
    app: &AppHandle,
    webview2_dir: &Path,
    server_port: u16,
    control_port: u16,
    trial_port: u16,
    brand_name: &str,
    port_cell: Option<&Arc<AtomicU16>>,
    init_script_opt: Option<&str>,
    payload: &OpenWindowPayload,
) -> OpenWindowOutcome {
    let target = classify_native_target_with_ports(
        &payload.url,
        server_port,
        control_port,
        trial_port,
    );
    let (kind, normalized_url) = match target {
        NativeTarget::SameOrigin { url } => (NativeWindowKind::SameOrigin, url),
        NativeTarget::Loopback { url } => (NativeWindowKind::Loopback, url),
        NativeTarget::External { url } => (NativeWindowKind::External, url),
        NativeTarget::Blocked { reason } => return open_window_error(reason),
    };

    let Ok(parsed_url) = tauri::Url::parse(&normalized_url) else {
        return open_window_error("解析标准化 URL 失败");
    };

    let label = match kind {
        NativeWindowKind::SameOrigin => {
            build_jb_window_label(&normalized_url, payload.title.as_deref())
        }
        NativeWindowKind::Loopback => {
            build_loopback_window_label(&normalized_url, payload.name.as_deref())
        }
        NativeWindowKind::External => build_ext_window_label(&normalized_url),
    };

    let display_title =
        derive_window_title_with_brand(kind, &parsed_url, payload.title.as_deref(), brand_name);

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return OpenWindowOutcome {
            ok: true,
            label: Some(label),
            kind: Some(kind.as_str().to_string()),
            url: Some(normalized_url),
            reused: Some(true),
            reason: None,
        };
    }

    if kind == NativeWindowKind::External {
        let active_ext_count = app
            .webview_windows()
            .keys()
            .filter(|win_label| win_label.starts_with("ext-"))
            .count();
        if active_ext_count >= MAX_EXT_WINDOWS {
            return open_window_error(format!(
                "已达到外链原生窗口数量上限（最多 {MAX_EXT_WINDOWS} 个），请先关闭部分外链窗口"
            ));
        }
    }

    let profile_dir = match kind {
        NativeWindowKind::SameOrigin => webview2_dir.to_path_buf(),
        NativeWindowKind::Loopback | NativeWindowKind::External => {
            let ext_dir = resolve_ext_webview2_dir(webview2_dir);
            let _ = std::fs::create_dir_all(&ext_dir);
            ext_dir
        }
    };

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(parsed_url.clone()))
        .title(&display_title)
        .decorations(true)
        .transparent(false)
        .background_color(STARTUP_DARK_COLOR)
        .inner_size(1280.0, 820.0)
        .min_inner_size(760.0, 520.0)
        .center()
        .disable_drag_drop_handler()
        .data_directory(profile_dir)
        .on_download(|_webview, _event| false);

    if kind == NativeWindowKind::SameOrigin {
        if let Some(script) = init_script_opt {
            builder = builder.initialization_script(script);
        }
    }

    let app_for_new_win = app.clone();
    builder = builder.on_new_window(move |next_url, _features| {
        dispatch_native_open_async(&app_for_new_win, next_url.to_string(), None, None);
        NewWindowResponse::Deny
    });

    match kind {
        NativeWindowKind::SameOrigin => {
            let app_for_nav = app.clone();
            let shared_port = port_cell.map(Arc::clone);
            builder = builder.on_navigation(move |next_url| {
                let live_port = shared_port
                    .as_ref()
                    .map(|p| p.load(Ordering::SeqCst))
                    .unwrap_or(server_port);
                if is_main_navigation_allowed(next_url, live_port) {
                    return true;
                }
                dispatch_native_open_async(&app_for_nav, next_url.to_string(), None, None);
                false
            });
        }
        NativeWindowKind::Loopback => {
            let initial_origin = parsed_url;
            let app_for_nav = app.clone();
            builder = builder.on_navigation(move |next_url| {
                if is_same_origin_url(&initial_origin, next_url) {
                    return true;
                }
                if matches!(
                    classify_native_target_with_ports(
                        next_url.as_str(),
                        server_port,
                        control_port,
                        trial_port,
                    ),
                    NativeTarget::External { .. }
                ) {
                    dispatch_native_open_async(&app_for_nav, next_url.to_string(), None, None);
                }
                false
            });
        }
        NativeWindowKind::External => {
            builder = builder.on_navigation(move |next_url| {
                matches!(
                    classify_native_target_with_ports(
                        next_url.as_str(),
                        server_port,
                        control_port,
                        trial_port,
                    ),
                    NativeTarget::External { .. }
                )
            });
        }
    }

    if let Err(err) = builder.build() {
        return open_window_error(format!("创建原生窗口失败：{err}"));
    }

    OpenWindowOutcome {
        ok: true,
        label: Some(label),
        kind: Some(kind.as_str().to_string()),
        url: Some(normalized_url),
        reused: Some(false),
        reason: None,
    }
}

/// 在主线程安全创建或聚焦分类隔离后的 Tauri 原生窗口（`jb-*` / `prog-*` / `ext-*`）。
pub fn open_native_window_on_main(
    app: &AppHandle,
    webview2_dir: &Path,
    server_port: u16,
    port_cell: Option<&Arc<AtomicU16>>,
    init_script_opt: Option<&str>,
    payload: &OpenWindowPayload,
) -> OpenWindowOutcome {
    open_native_window_on_main_for_profile(
        app,
        webview2_dir,
        server_port,
        DEFAULT_SHELL_CONTROL_PORT,
        DEFAULT_TRIAL_PORT,
        "积木AI",
        port_cell,
        init_script_opt,
        payload,
    )
}

fn dispatch_native_open_from_app(app: &AppHandle, payload: &OpenWindowPayload) -> OpenWindowOutcome {
    let Some(state) = app.try_state::<ShellState>() else {
        return open_window_error("壳子运行时状态尚未初始化");
    };
    let server_port = state.port_cell.load(Ordering::SeqCst);
    open_native_window_on_main_for_profile(
        app,
        &state.config.webview2_dir_path,
        server_port,
        state.config.control_port,
        state.config.trial_port,
        &state.config.profile.app_display_name,
        Some(&state.port_cell),
        Some(&state.init_script),
        payload,
    )
}

fn dispatch_native_open_async(
    app: &AppHandle,
    url: String,
    title: Option<String>,
    name: Option<String>,
) {
    let handle = app.clone();
    let payload = OpenWindowPayload {
        url,
        title,
        name,
        kind_hint: None,
    };
    let _ = app.run_on_main_thread(move || {
        let _ = dispatch_native_open_from_app(&handle, &payload);
    });
}

fn dispatch_native_open_sync(app: &AppHandle, payload: OpenWindowPayload) -> OpenWindowOutcome {
    let (tx, rx) = mpsc::channel::<OpenWindowOutcome>();
    let handle = app.clone();
    if let Err(err) = app.run_on_main_thread(move || {
        let outcome = dispatch_native_open_from_app(&handle, &payload);
        let _ = tx.send(outcome);
    }) {
        return open_window_error(format!("投递主线程开窗失败：{err}"));
    }
    rx.recv_timeout(Duration::from_secs(4))
        .unwrap_or_else(|_| open_window_error("等待主线程创建原生窗口超时"))
}

/// 统一打开或聚焦独立程序窗口（共用零 C 盘隔离目录，带导航与新窗安全拦截）。
pub fn open_program_window_internal(
    app: &AppHandle,
    webview2_dir: &Path,
    name: &str,
    title: &str,
    url: &str,
) -> Result<OpenWindowResult, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("程序名称不能为空".to_string());
    }
    let validated_url = validate_loopback_url(url)?;
    let display_title = if title.trim().is_empty() {
        clean_name.to_string()
    } else {
        title.trim().to_string()
    };

    let fallback_profile = resolve_current_shell_profile();
    let (server_port, control_port, trial_port, brand_name, port_cell, init_script) = app
        .try_state::<ShellState>()
        .map(|s| {
            (
                s.port_cell.load(Ordering::SeqCst),
                s.config.control_port,
                s.config.trial_port,
                s.config.profile.app_display_name.clone(),
                Some(Arc::clone(&s.port_cell)),
                Some(s.init_script.clone()),
            )
        })
        .unwrap_or((
            fallback_profile.default_server_port,
            fallback_profile.default_control_port,
            fallback_profile.default_trial_port,
            fallback_profile.app_display_name,
            None,
            None,
        ));

    let payload = OpenWindowPayload {
        url: validated_url.clone(),
        title: Some(display_title.clone()),
        name: Some(clean_name.to_string()),
        kind_hint: Some("program".to_string()),
    };
    let outcome = open_native_window_on_main_for_profile(
        app,
        webview2_dir,
        server_port,
        control_port,
        trial_port,
        &brand_name,
        port_cell.as_ref(),
        init_script.as_deref(),
        &payload,
    );
    if !outcome.ok {
        return Err(outcome
            .reason
            .unwrap_or_else(|| "创建独立窗口失败".to_string()));
    }
    Ok(OpenWindowResult {
        label: outcome.label.unwrap_or_default(),
        title: display_title,
        url: outcome.url.unwrap_or(validated_url),
        reused: outcome.reused.unwrap_or(false),
    })
}

fn show_and_focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn reload_main_window(app: &AppHandle, port: u16, health_ok: bool) {
    if let Some(state) = app.try_state::<ShellState>() {
        state.port_cell.store(port, Ordering::SeqCst);
    }
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let current_url = window.url().map(|u| u.to_string()).unwrap_or_default();
    if let Some(target_url) = should_navigate_instead_of_reload(&current_url, port, health_ok) {
        if let Ok(parsed) = tauri::Url::parse(&target_url) {
            if window.navigate(parsed).is_ok() {
                return;
            }
        }
    }
    if window.eval("window.location.reload()").is_err() {
        let _ = window.reload();
    }
}

fn trigger_reload_main_window(app: &AppHandle) {
    let (port, health_ok) = app
        .try_state::<ShellState>()
        .map(|s| {
            let st = s.supervisor.snapshot();
            (st.port, st.health_ok)
        })
        .unwrap_or_else(|| (resolve_current_shell_profile().default_server_port, false));
    reload_main_window(app, port, health_ok);
}

fn perform_backend_and_api_shutdown(app: &AppHandle) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    state.allow_exit.store(true, Ordering::SeqCst);
    if state.shutdown_started.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Ok(mut guard) = state.control_api.lock() {
        if let Some(mut api) = guard.take() {
            api.stop();
        }
    }
    state.supervisor.shutdown();
}

fn graceful_exit_app(app: &AppHandle) {
    let handle = app.clone();
    let spawn_res = std::thread::Builder::new()
        .name("jimubots-graceful-exit".to_string())
        .spawn(move || {
            perform_backend_and_api_shutdown(&handle);
            let main_handle = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                for (_, win) in main_handle.webview_windows() {
                    let _ = win.destroy();
                }
                main_handle.exit(0);
            });
        });

    if spawn_res.is_err() {
        perform_backend_and_api_shutdown(app);
        for (_, win) in app.webview_windows() {
            let _ = win.destroy();
        }
        app.exit(0);
    }
}

fn tray_id_for_profile(profile: &ShellProfile) -> String {
    if profile.is_isolated {
        format!("{TRAY_ID}-{}", profile.exe_stem)
    } else {
        TRAY_ID.to_string()
    }
}

/// 为隔离开发档（如 S8）在托盘图标右下角绘制高对比度翠绿圆点角标，方便一眼区分 `:30186` 与 `:30086`。
pub fn paint_isolated_tray_badge(rgba: &mut [u8], width: u32, height: u32) {
    let required_len = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    if width == 0 || height == 0 || rgba.len() < required_len {
        return;
    }
    let min_dim = width.min(height) as f32;
    let cx = width as f32 * 0.74;
    let cy = height as f32 * 0.74;
    let r_in = (min_dim * 0.19).max(2.0);
    let r_out = r_in + (min_dim * 0.06).max(1.0);
    let r_in_sq = r_in * r_in;
    let r_out_sq = r_out * r_out;

    for y in 0..height {
        let dy = y as f32 + 0.5 - cy;
        for x in 0..width {
            let dx = x as f32 + 0.5 - cx;
            let dist_sq = dx * dx + dy * dy;
            if dist_sq <= r_out_sq {
                let idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
                if dist_sq <= r_in_sq {
                    rgba[idx] = 16;
                    rgba[idx + 1] = 185;
                    rgba[idx + 2] = 129;
                    rgba[idx + 3] = 255;
                } else {
                    rgba[idx] = 255;
                    rgba[idx + 1] = 255;
                    rgba[idx + 2] = 255;
                    rgba[idx + 3] = 255;
                }
            }
        }
    }
}

fn build_tray_icon_for_profile(
    app: &AppHandle,
    profile: &ShellProfile,
) -> Option<tauri::image::Image<'static>> {
    let base = app.default_window_icon()?;
    let mut rgba = base.rgba().to_vec();
    if profile.is_isolated {
        paint_isolated_tray_badge(&mut rgba, base.width(), base.height());
    }
    Some(tauri::image::Image::new_owned(
        rgba,
        base.width(),
        base.height(),
    ))
}

fn sync_main_window_on_status(app: &AppHandle, status: &SupervisorStatus) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    state.port_cell.store(status.port, Ordering::SeqCst);

    if let Some(next_title) = resolve_synced_window_title_for_profile(&state.config.profile, status) {
        let title_changed = state
            .last_window_title
            .lock()
            .map(|mut prev| {
                if prev.as_deref() != Some(next_title.as_str()) {
                    *prev = Some(next_title.clone());
                    true
                } else {
                    false
                }
            })
            .unwrap_or(false);

        if title_changed {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = window.set_title(&next_title);
            }
            let tray_id = tray_id_for_profile(&state.config.profile);
            if let Some(tray) = app.tray_by_id(&tray_id) {
                let _ = tray.set_tooltip(Some(next_title.clone()));
            }
        }
    }

    let seq = status.hot_update_applied_seq;
    if seq > 0 {
        let prev_seq = state.last_hot_update_applied_seq.load(Ordering::SeqCst);
        if seq > prev_seq
            && state
                .last_hot_update_applied_seq
                .compare_exchange(prev_seq, seq, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            reload_main_window(app, status.port, status.health_ok);
        }
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = window.hide();
        } else {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn build_tray_menu(
    app: &AppHandle,
    app_display_name: &str,
    programs: &[ProgramItem],
    hot_update_label: &str,
    map_out: &mut HashMap<String, ProgramItem>,
) -> tauri::Result<Menu<tauri::Wry>> {
    map_out.clear();

    let open_main = MenuItem::with_id(
        app,
        MENU_OPEN_MAIN,
        format!("打开 {app_display_name} 主窗口"),
        true,
        None::<&str>,
    )?;
    let open_ctlist = MenuItem::with_id(
        app,
        MENU_OPEN_CTLIST,
        format!("打开 {app_display_name} 内容任务清单 (CTList)"),
        true,
        None::<&str>,
    )?;
    let reload_main = MenuItem::with_id(app, MENU_RELOAD_MAIN, "刷新界面", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let hot_status_item = MenuItem::with_id(
        app,
        MENU_HOT_UPDATE_STATUS,
        hot_update_label,
        false,
        None::<&str>,
    )?;
    let check_update_btn = MenuItem::with_id(
        app,
        MENU_CHECK_HOT_UPDATE,
        "检查热更新",
        true,
        None::<&str>,
    )?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let restart_btn =
        MenuItem::with_id(app, MENU_RESTART_BACKEND, "重启后端服务", true, None::<&str>)?;
    let quit_btn = MenuItem::with_id(
        app,
        MENU_QUIT_APP,
        format!("彻底退出 {app_display_name}"),
        true,
        None::<&str>,
    )?;

    let mut owned_items: Vec<MenuItem<tauri::Wry>> = Vec::new();
    for prog in programs {
        let id = format!("{MENU_PROG_PREFIX}{}", prog.name);
        let mode_tag = match dispatch_window_mode(prog.window_mode) {
            ProgramDispatchAction::OpenDetachedWindow => "独立窗口",
            ProgramDispatchAction::FocusMainEmbedded => "主窗口",
            ProgramDispatchAction::OpenStandaloneWindow => "原生窗口",
        };
        let label = format!("{} [{} · {}]", prog.title, prog.state, mode_tag);
        let enabled = prog.url.is_some()
            || dispatch_window_mode(prog.window_mode) == ProgramDispatchAction::FocusMainEmbedded;
        let item = MenuItem::with_id(app, &id, label, enabled, None::<&str>)?;
        map_out.insert(id, prog.clone());
        owned_items.push(item);
    }

    let empty_item = if owned_items.is_empty() {
        Some(MenuItem::with_id(
            app,
            MENU_NO_PROGRAMS,
            "暂无托管外部服务",
            false,
            None::<&str>,
        )?)
    } else {
        None
    };

    let mut refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = Vec::new();
    refs.push(&open_main);
    refs.push(&open_ctlist);
    refs.push(&reload_main);
    refs.push(&sep1);
    if let Some(ref empty) = empty_item {
        refs.push(empty);
    } else {
        for item in &owned_items {
            refs.push(item);
        }
    }
    refs.push(&sep2);
    refs.push(&hot_status_item);
    refs.push(&check_update_btn);
    refs.push(&sep3);
    refs.push(&restart_btn);
    refs.push(&quit_btn);

    Menu::with_items(app, &refs)
}

fn update_tray_menu_if_changed(app: &AppHandle, programs: &[ProgramItem], hot_update_label: &str) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    let prog_sig = serde_json::to_string(programs).unwrap_or_default();
    let next_sig = format!("{hot_update_label}\n{prog_sig}");
    let changed = state
        .last_tray_signature
        .lock()
        .map(|prev| *prev != next_sig)
        .unwrap_or(true);
    if !changed {
        return;
    }

    let mut new_map = HashMap::new();
    let app_display_name = state.config.profile.app_display_name.clone();
    if let Ok(menu) = build_tray_menu(app, &app_display_name, programs, hot_update_label, &mut new_map) {
        if let Ok(mut guard) = state.tray_programs.lock() {
            *guard = new_map;
        }
        if let Ok(mut sig_guard) = state.last_tray_signature.lock() {
            *sig_guard = next_sig;
        }
        let tray_id = tray_id_for_profile(&state.config.profile);
        if let Some(tray) = app.tray_by_id(&tray_id) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn handle_tray_program_click(app: &AppHandle, menu_id: &str) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    let prog_opt = state
        .tray_programs
        .lock()
        .ok()
        .and_then(|map| map.get(menu_id).cloned());
    let Some(prog) = prog_opt else {
        return;
    };

    match dispatch_window_mode(prog.window_mode) {
        ProgramDispatchAction::OpenDetachedWindow | ProgramDispatchAction::OpenStandaloneWindow => {
            if let Some(url) = prog.url.as_deref() {
                let _ = open_program_window_internal(
                    app,
                    &state.config.webview2_dir_path,
                    &prog.name,
                    &prog.title,
                    url,
                );
            }
        }
        ProgramDispatchAction::FocusMainEmbedded => {
            show_and_focus_main(app);
            let _ = app.emit("shell://focus-program", &prog.name);
        }
    }
}

fn setup_tray(
    app: &tauri::App,
    profile: &ShellProfile,
    log_path: Option<&Path>,
) -> tauri::Result<()> {
    let mut initial_map = HashMap::new();
    let menu = build_tray_menu(
        app.handle(),
        &profile.app_display_name,
        &[],
        "热更新状态：待命（监听 updates/）",
        &mut initial_map,
    )?;

    let tray_id = tray_id_for_profile(profile);
    let mut builder = TrayIconBuilder::with_id(tray_id.clone())
        .tooltip(initial_main_window_title_for_profile(profile))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == MENU_OPEN_MAIN {
                show_and_focus_main(app);
                return;
            }
            if id == MENU_OPEN_CTLIST {
                if let Some(state) = app.try_state::<ShellState>() {
                    let port = state.port_cell.load(Ordering::SeqCst);
                    let url = format!("http://{LOOPBACK_HOST}:{port}/ctlist/");
                    let payload = OpenWindowPayload {
                        url,
                        title: Some(format!(
                            "{} 内容任务清单 (CTList)",
                            state.config.profile.app_display_name
                        )),
                        name: Some("ctlist".to_string()),
                        kind_hint: Some("same_origin".to_string()),
                    };
                    let _ = open_native_window_on_main_for_profile(
                        app,
                        &state.config.webview2_dir_path,
                        port,
                        state.config.control_port,
                        state.config.trial_port,
                        &state.config.profile.app_display_name,
                        Some(&state.port_cell),
                        Some(&state.init_script),
                        &payload,
                    );
                }
                return;
            }
            if id == MENU_RELOAD_MAIN {
                show_and_focus_main(app);
                trigger_reload_main_window(app);
                return;
            }
            if id == MENU_CHECK_HOT_UPDATE {
                if let Some(state) = app.try_state::<ShellState>() {
                    let sup = Arc::clone(&state.supervisor);
                    std::thread::spawn(move || {
                        let _ = sup.check_hot_update_now();
                    });
                }
                return;
            }
            if id == MENU_RESTART_BACKEND {
                if let Some(state) = app.try_state::<ShellState>() {
                    let sup = Arc::clone(&state.supervisor);
                    std::thread::spawn(move || {
                        let _ = sup.restart_backend();
                    });
                }
                return;
            }
            if id == MENU_QUIT_APP {
                graceful_exit_app(app);
                return;
            }
            if id.starts_with(MENU_PROG_PREFIX) {
                handle_tray_program_click(app, id);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = build_tray_icon_for_profile(app.handle(), profile) {
        builder = builder.icon(icon);
    }
    let tray = builder.build(app)?;
    let initial_rect = tray.rect().ok().flatten();
    if let Some(path) = log_path {
        control_api::append_control_log(
            path,
            &format!("[jimubots-shell] 托盘初始化完成 id={tray_id} rect={initial_rect:?}"),
        );
    }

    let verify_handle = app.handle().clone();
    let verify_tray_id = tray_id;
    let verify_profile = profile.clone();
    let verify_log_path = log_path.map(Path::to_path_buf);
    let _ = std::thread::Builder::new()
        .name("jimubots-tray-verify".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            let main_handle = verify_handle.clone();
            let _ = verify_handle.run_on_main_thread(move || {
                let Some(tray) = main_handle.tray_by_id(&verify_tray_id) else {
                    if let Some(ref path) = verify_log_path {
                        control_api::append_control_log(
                            path,
                            &format!("[jimubots-shell] 托盘复核 id={verify_tray_id} rect=None (missing tray handle)"),
                        );
                    }
                    return;
                };
                let mut verified_rect = tray.rect().ok().flatten();
                if verified_rect.is_none() {
                    let _ = tray.set_visible(true);
                    if let Some(icon) = build_tray_icon_for_profile(&main_handle, &verify_profile) {
                        let _ = tray.set_icon(Some(icon));
                    }
                    verified_rect = tray.rect().ok().flatten();
                }
                if let Some(ref path) = verify_log_path {
                    control_api::append_control_log(
                        path,
                        &format!("[jimubots-shell] 托盘复核 id={verify_tray_id} rect={verified_rect:?}"),
                    );
                }
            });
        });
    Ok(())
}

/// Windows 单实例互斥锁：同一份 `data_dir` 只允许运行一个壳子实例，重复双击直接唤起现有主窗口。
#[cfg(windows)]
#[allow(dead_code)]
struct SingleInstanceGuard(Option<std::os::windows::io::OwnedHandle>);

#[cfg(not(windows))]
struct SingleInstanceGuard;

#[cfg(windows)]
fn encode_wide_z(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
struct EnumMainHwndSearch<'a> {
    prefix: String,
    legacy_prefix: Option<&'a str>,
    found: windows_sys::Win32::Foundation::HWND,
}

#[cfg(windows)]
fn find_existing_main_hwnd(
    initial_title: &str,
    profile: &ShellProfile,
) -> windows_sys::Win32::Foundation::HWND {
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, FindWindowW, GetWindowTextW,
    };

    let title_w = encode_wide_z(initial_title);
    let exact = unsafe { FindWindowW(std::ptr::null(), title_w.as_ptr()) };
    if !exact.is_null() {
        return exact;
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let search_ptr = lparam as *mut EnumMainHwndSearch<'_>;
        if search_ptr.is_null() {
            return 0;
        }
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len > 0 {
            let text = String::from_utf16_lossy(&buf[..len as usize]);
            let search = unsafe { &mut *search_ptr };
            let matched = text.starts_with(&search.prefix)
                || search.legacy_prefix.is_some_and(|p| text.starts_with(p));
            if matched {
                search.found = hwnd;
                return 0;
            }
        }
        1
    }

    let mut search = EnumMainHwndSearch {
        prefix: format!("{} v", profile.app_display_name),
        legacy_prefix: if profile.is_isolated {
            None
        } else {
            Some("JimuBots v")
        },
        found: std::ptr::null_mut(),
    };
    unsafe {
        EnumWindows(
            Some(enum_proc),
            (&mut search as *mut EnumMainHwndSearch<'_>) as LPARAM,
        );
    }
    search.found
}

fn acquire_single_instance_lock(
    profile: &ShellProfile,
    data_dir: &Path,
) -> Option<SingleInstanceGuard> {
    #[cfg(windows)]
    {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
        };

        let mutex_name = encode_wide_z(&build_single_instance_mutex_name(profile, data_dir));
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr()) };
        if handle.is_null() {
            return Some(SingleInstanceGuard(None));
        }
        let already_exists = unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
        let owned = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle) };
        if already_exists {
            let initial_title = initial_main_window_title_for_profile(profile);
            let hwnd = find_existing_main_hwnd(&initial_title, profile);
            if !hwnd.is_null() {
                unsafe {
                    ShowWindow(hwnd, SW_SHOW);
                    ShowWindow(hwnd, SW_RESTORE);
                    SetForegroundWindow(hwnd);
                }
            }
            return None;
        }
        Some(SingleInstanceGuard(Some(owned)))
    }
    #[cfg(not(windows))]
    {
        let _ = (profile, data_dir);
        Some(SingleInstanceGuard)
    }
}

/// 启动 JimuBots Tauri v2 极简桌面壳子。
pub fn run(config: ShellConfig) {
    let crash_log_dir = config.log_file_path.parent().map_or_else(|| config.data_dir_path.join("logs"), Path::to_path_buf);
    crash_log::install_panic_hook(crash_log_dir);
    let Some(_instance_guard) = acquire_single_instance_lock(&config.profile, &config.data_dir_path) else { return; };
    let _outer_job = ProcessJob::attach_current_process().ok();

    let webview2_dir = config.webview2_dir_path.clone();
    let tray_only = config.tray_only;
    let initial_title = initial_main_window_title_for_profile(&config.profile);
    let initial_server_url = format!("http://{LOOPBACK_HOST}:{}", config.port);
    let init_script = build_init_script_with_profile(
        &initial_server_url,
        SHELL_VERSION,
        config.control_port,
        &config.profile,
    );
    let port_cell = Arc::new(AtomicU16::new(config.port));
    let profile_for_tray = config.profile.clone();

    let app = tauri::Builder::default()
        .setup(move |app| {
            // 双锁 WebView2 数据目录至 `<dataDir>\cache\webview2\`，绝不写入 `C:\`。
            // 保留系统原生标题栏与最小化/最大化/关闭按钮 + 合理居中尺寸 + 隐身加载首帧完成再显窗，彻底杜绝冷启动白闪。
            let port_for_nav = Arc::clone(&port_cell);
            let app_for_nav = app.handle().clone();
            let app_for_new_win = app.handle().clone();
            let first_shown = Arc::new(AtomicBool::new(tray_only));
            let first_shown_load = Arc::clone(&first_shown);
            let first_shown_timer = Arc::clone(&first_shown);

            let main_window = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title(&initial_title)
            .decorations(true)
            .transparent(false)
            .inner_size(1360.0, 860.0)
            .center()
            .shadow(true)
            .background_color(STARTUP_DARK_COLOR)
            .visible(false)
            .min_inner_size(720.0, 480.0)
            .initialization_script(&init_script)
            .disable_drag_drop_handler()
            .data_directory(webview2_dir)
            .on_navigation(move |url| {
                let current_port = port_for_nav.load(Ordering::SeqCst);
                if is_main_navigation_allowed(url, current_port) {
                    return true;
                }
                dispatch_native_open_async(&app_for_nav, url.to_string(), None, None);
                false
            })
            .on_new_window(move |url, _features| {
                dispatch_native_open_async(&app_for_new_win, url.to_string(), None, None);
                NewWindowResponse::Deny
            })
            .on_download(|_webview, _event| false)
            .on_page_load(move |window, payload| {
                if matches!(payload.event(), PageLoadEvent::Finished) {
                    if !tray_only && !first_shown_load.swap(true, Ordering::SeqCst) {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }

                    let handle = window.app_handle();
                    let mut pending_apply: Option<(String, BackdropKind)> = None;
                    if let Some(state) = handle.try_state::<ShellState>() {
                        state.theme_ready.store(true, Ordering::SeqCst);
                        if let Ok(mut guard) = state.current_theme_state.lock() {
                            if !guard.applied_on_window && guard.effective_backdrop != BackdropKind::None {
                                guard.applied_on_window = true;
                                pending_apply = Some((guard.theme.clone(), guard.effective_backdrop));
                            }
                        }
                    }
                    if let Some((pending_theme, pending_backdrop)) = pending_apply {
                        apply_plan_to_all_windows(handle, &pending_theme, pending_backdrop);
                    }
                    let _ = handle.emit("shell://theme-ready", true);
                }
            })
            .build()?;

            if !tray_only {
                let app_for_fallback_show = app.handle().clone();
                let _ = std::thread::Builder::new()
                    .name("jimubots-first-show".to_string())
                    .spawn(move || {
                        std::thread::sleep(Duration::from_millis(1500));
                        if !first_shown_timer.swap(true, Ordering::SeqCst) {
                            let handle = app_for_fallback_show.clone();
                            let _ = app_for_fallback_show.run_on_main_thread(move || {
                                if let Some(win) = handle.get_webview_window(MAIN_WINDOW_LABEL) {
                                    let _ = win.show();
                                    let _ = win.set_focus();
                                }
                            });
                        }
                    });
            }

            let app_for_close = app.handle().clone();
            main_window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let allow_exit = app_for_close
                        .try_state::<ShellState>()
                        .map(|s| s.allow_exit.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    if !allow_exit {
                        api.prevent_close();
                        if let Some(win) = app_for_close.get_webview_window(MAIN_WINDOW_LABEL) {
                            let _ = win.hide();
                        }
                    }
                }
            });

            let control_log_path = config
                .log_file_path
                .parent()
                .map(|dir| dir.join("shell-control.log"));
            setup_tray(app, &profile_for_tray, control_log_path.as_deref())?;

            let app_for_progs = app.handle().clone();
            let app_for_status = app.handle().clone();
            let supervisor = BackendSupervisor::start(
                config.clone(),
                Box::new(move |programs| {
                    let handle = app_for_progs.clone();
                    let _ = app_for_progs.run_on_main_thread(move || {
                        let label = handle
                            .try_state::<ShellState>()
                            .map(|s| s.supervisor.hot_update_tray_label())
                            .unwrap_or_else(|| "热更新状态：待命（监听 updates/）".to_string());
                        update_tray_menu_if_changed(&handle, &programs, &label);
                    });
                }),
                Box::new(move |status| {
                    let _ = app_for_status.emit("shell://status-updated", &status);
                    let handle = app_for_status.clone();
                    let label = format_hot_update_tray_label(&status);
                    let _ = app_for_status.run_on_main_thread(move || {
                        update_tray_menu_if_changed(&handle, &status.programs, &label);
                        sync_main_window_on_status(&handle, &status);
                    });
                }),
            );

            let control_port = config.control_port;
            let sup_for_health = Arc::clone(&supervisor);
            let app_for_reload = app.handle().clone();
            let app_for_shutdown = app.handle().clone();
            let app_for_open_window = app.handle().clone();
            let app_for_theme = app.handle().clone();
            let app_for_attention = app.handle().clone();

            app.manage(ShellState {
                config,
                supervisor,
                port_cell,
                init_script,
                allow_exit: AtomicBool::new(false),
                shutdown_started: AtomicBool::new(false),
                theme_ready: AtomicBool::new(false),
                current_theme_state: Mutex::new(ShellThemeAppliedState::default()),
                tray_programs: Mutex::new(HashMap::new()),
                last_tray_signature: Mutex::new(String::new()),
                last_window_title: Mutex::new(None),
                last_hot_update_applied_seq: AtomicU64::new(0),
                control_api: Mutex::new(None),
            });

            let control_handle = control_api::start_control_api(
                control_port,
                control_api::ControlCallbacks {
                    shell_version: SHELL_VERSION.to_string(),
                    server_port: Arc::new(move || sup_for_health.snapshot().port),
                    on_reload: Arc::new(move || {
                        let handle = app_for_reload.clone();
                        let _ = app_for_reload.run_on_main_thread(move || {
                            trigger_reload_main_window(&handle);
                        });
                    }),
                    on_shutdown: Arc::new(move || {
                        graceful_exit_app(&app_for_shutdown);
                    }),
                    on_notify: Arc::new(dispatch_desktop_notification),
                    on_attention: Arc::new(move || attention::request_main_window_attention(&app_for_attention).flashed),
                    on_open_window: Arc::new(move |payload| {
                        dispatch_native_open_sync(&app_for_open_window, payload)
                    }),
                    on_theme: Arc::new(move |payload| {
                        apply_shell_theme_sync(&app_for_theme, payload)
                    }),
                },
                control_log_path.as_deref(),
            );
            if let Some(state) = app.try_state::<ShellState>() {
                if let Ok(mut guard) = state.control_api.lock() {
                    *guard = control_handle;
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_shell_status,
            restart_backend,
            check_hot_update,
            restart_program,
            open_program_window,
            open_native_window,
        ])
        .build(tauri::generate_context!())
        .expect("构建 JimuBots Tauri 应用失败");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            let allow_exit = app.try_state::<ShellState>().map(|s| s.allow_exit.load(Ordering::SeqCst)).unwrap_or(false);
            if !allow_exit && code.is_none() { api.prevent_exit(); }
        }
        RunEvent::Exit => perform_backend_and_api_shutdown(app),
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { has_visible_windows, .. } => {
            if !has_visible_windows { show_and_focus_main(app); }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::{parse_shell_version_from_json, PortablePaths};

    fn sample_status(health_ok: bool, backend_version: Option<&str>) -> SupervisorStatus {
        SupervisorStatus {
            shell_version: SHELL_VERSION.to_string(),
            state: if health_ok { "ready" } else { "starting" }.to_string(),
            port: 30186,
            base_url: "http://127.0.0.1:30186".to_string(),
            launch_mode: "binary".to_string(),
            backend_path: "jimubots-server.exe".to_string(),
            backend_pid: Some(1234),
            managed_by_shell: true,
            health_ok,
            backend_version: backend_version.map(str::to_string),
            backend_engine: Some("fastify".to_string()),
            programs_available: false,
            programs: Vec::new(),
            hot_update_state: "idle".to_string(),
            hot_update_message: None,
            hot_update_version: None,
            hot_update_build_id: None,
            hot_update_applied_seq: 0,
            last_error: None,
            paths: PortablePaths {
                exe_dir: ".".to_string(),
                data_dir: "./jimubotsData".to_string(),
                updates_dir: "./jimubotsData/updates".to_string(),
                config_path: "./jimubotsData/config.yaml".to_string(),
                webview2_dir: "./jimubotsData/cache/webview2".to_string(),
                tmp_dir: "./jimubotsData/cache/tmp".to_string(),
                xdg_cache_dir: "./jimubotsData/cache/xdg/cache".to_string(),
                xdg_data_dir: "./jimubotsData/cache/xdg/data".to_string(),
                xdg_config_dir: "./jimubotsData/cache/xdg/config".to_string(),
                log_file: "./jimubotsData/logs/shell-backend.log".to_string(),
                zero_c_drive_verified: true,
                zero_c_drive_warnings: Vec::new(),
            },
        }
    }

    #[test]
    fn shell_version_and_window_title_follow_version_json() {
        let snapshot = include_str!(concat!(env!("OUT_DIR"), "/version_snapshot.json"));
        let expected = parse_shell_version_from_json(snapshot);
        assert_eq!(SHELL_VERSION, expected);
        assert_eq!(initial_main_window_title(), format!("积木AI v{expected}"));
        assert_eq!(MAIN_WINDOW_LABEL, "main");
        assert_eq!(MENU_RELOAD_MAIN, "reload_main");
    }

    #[test]
    fn init_script_injects_server_and_shell_version() {
        let script = build_init_script("http://127.0.0.1:30186", "0.8.001");
        assert!(script.contains(r#"window.__JIMUBOTS_SERVER__ = "http://127.0.0.1:30186";"#));
        assert!(script.contains(r#"window.__JIMUBOTS_SHELL_VERSION__ = "0.8.001";"#));
        assert!(script.contains("window.__JIMUBOTS_SHELL_CONTROL_PORT__ = 30185;"));
    }

    #[test]
    fn resolve_synced_window_title_updates_only_when_healthy_with_version() {
        assert_eq!(resolve_synced_window_title(&sample_status(false, Some("0.8.001"))), None);
        assert_eq!(resolve_synced_window_title(&sample_status(true, None)), None);
        assert_eq!(resolve_synced_window_title(&sample_status(true, Some("  "))), None);
        assert_eq!(
            resolve_synced_window_title(&sample_status(true, Some("0.8.001"))),
            Some("积木AI v0.8.001".to_string())
        );
        assert_eq!(
            resolve_synced_window_title(&sample_status(true, Some("v0.8.002"))),
            Some("积木AI v0.8.002".to_string())
        );
    }

    #[test]
    fn reload_decision_reloads_in_place_or_navigates_to_backend() {
        assert_eq!(
            should_navigate_instead_of_reload("http://127.0.0.1:30186/#/chat", 30186, true),
            None
        );
        assert_eq!(
            should_navigate_instead_of_reload("http://localhost:30186/", 30186, true),
            None
        );
        assert_eq!(
            should_navigate_instead_of_reload("http://tauri.localhost/index.html", 30186, true),
            Some("http://127.0.0.1:30186/".to_string())
        );
        assert_eq!(
            should_navigate_instead_of_reload("http://127.0.0.1:30186/", 30188, true),
            Some("http://127.0.0.1:30188/".to_string())
        );
        assert_eq!(
            should_navigate_instead_of_reload("http://tauri.localhost/index.html", 30186, false),
            None
        );
    }

    #[test]
    fn resolve_theme_backdrop_plan_handles_win11_win10_fallback_and_opaque_themes() {
        // 1. Win11 22H2+ (build >= 22621): 原生支持 Mica / Acrylic / Tabbed
        let mica = resolve_theme_backdrop_plan("dark", BackdropKind::Mica, Some(22621));
        assert_eq!(mica.effective_backdrop, BackdropKind::Mica);
        assert_eq!(mica.applied_label, "mica");
        assert!(!mica.degraded);
        assert_eq!(mica.forced, None);

        let tabbed = resolve_theme_backdrop_plan("pure-white", BackdropKind::Tabbed, Some(26100));
        assert_eq!(tabbed.effective_backdrop, BackdropKind::Tabbed);
        assert_eq!(tabbed.applied_label, "tabbed");
        assert!(!tabbed.degraded);

        // 2. Win11 21H2 (22000~22620): Tabbed 自动降级为 Mica
        let w11_21h2 = resolve_theme_backdrop_plan("dark", BackdropKind::Tabbed, Some(22000));
        assert_eq!(w11_21h2.effective_backdrop, BackdropKind::Mica);
        assert_eq!(w11_21h2.applied_label, "mica");
        assert!(w11_21h2.degraded);

        // 3. Win10 1809+ (17763~21999): Mica / Tabbed 降级为 Acrylic (win10_fallback)
        let w10_mica = resolve_theme_backdrop_plan("dark", BackdropKind::Mica, Some(19045));
        assert_eq!(w10_mica.effective_backdrop, BackdropKind::Acrylic);
        assert_eq!(w10_mica.applied_label, "win10_fallback");
        assert!(w10_mica.degraded);

        let w10_acrylic = resolve_theme_backdrop_plan("dark", BackdropKind::Acrylic, Some(19045));
        assert_eq!(w10_acrylic.effective_backdrop, BackdropKind::Acrylic);
        assert_eq!(w10_acrylic.applied_label, "acrylic");
        assert!(!w10_acrylic.degraded);

        // 4. 更老版本或非 Windows：优雅降级为实色 none + fallback
        let old_os = resolve_theme_backdrop_plan("dark", BackdropKind::Mica, Some(10240));
        assert_eq!(old_os.effective_backdrop, BackdropKind::None);
        assert_eq!(old_os.applied_label, "fallback");
        assert!(old_os.degraded);

        let non_win = resolve_theme_backdrop_plan("dark", BackdropKind::Acrylic, None);
        assert_eq!(non_win.effective_backdrop, BackdropKind::None);
        assert_eq!(non_win.applied_label, "fallback");
        assert!(non_win.degraded);

        // 5. Claude 暖纸色与绿豆沙护眼强制覆盖为不透明实色 none + forced="opaque_theme"
        let warm = resolve_theme_backdrop_plan("claude-warm", BackdropKind::Mica, Some(22631));
        assert_eq!(warm.effective_backdrop, BackdropKind::None);
        assert_eq!(warm.applied_label, "none");
        assert!(warm.degraded);
        assert_eq!(warm.forced.as_deref(), Some("opaque_theme"));

        let green = resolve_theme_backdrop_plan("eyecare-green", BackdropKind::Acrylic, Some(22631));
        assert_eq!(green.effective_backdrop, BackdropKind::None);
        assert_eq!(green.forced.as_deref(), Some("opaque_theme"));

        let green_none = resolve_theme_backdrop_plan("eyecare-green", BackdropKind::None, Some(22631));
        assert_eq!(green_none.effective_backdrop, BackdropKind::None);
        assert!(!green_none.degraded);
        assert_eq!(green_none.forced, None);
    }

    #[test]
    fn theme_window_chrome_aligns_with_css_tokens_and_zero_white_flash() {
        assert_eq!(STARTUP_DARK_COLOR, Color(10, 12, 16, 255));
        assert_eq!(theme_window_chrome("dark"), (Theme::Dark, Color(10, 12, 16, 255)));
        assert_eq!(
            theme_window_chrome("claude-warm"),
            (Theme::Light, Color(245, 240, 230, 255))
        );
        assert_eq!(
            theme_window_chrome("eyecare-green"),
            (Theme::Light, Color(199, 237, 204, 255))
        );
        assert_eq!(
            theme_window_chrome("pure-white"),
            (Theme::Light, Color(255, 255, 255, 255))
        );
        assert_eq!(
            theme_window_chrome("light"),
            (Theme::Light, Color(255, 255, 255, 255))
        );
    }

    #[test]
    fn profile_titles_and_init_script_isolate_s8_and_28() {
        let legacy = crate::supervisor::resolve_shell_profile("jimubots");
        let s8 = crate::supervisor::resolve_shell_profile("jimubotsS8");
        let p28 = crate::supervisor::resolve_shell_profile("jimubots28");

        assert_eq!(
            initial_main_window_title_for_profile(&s8),
            format!("积木AI S8 v{SHELL_VERSION}")
        );
        assert_eq!(
            initial_main_window_title_for_profile(&p28),
            format!("积木AI 28 v{SHELL_VERSION}")
        );
        assert_eq!(
            resolve_synced_window_title_for_profile(&s8, &sample_status(true, Some("0.8.047"))),
            Some("积木AI S8 v0.8.047".to_string())
        );
        assert_eq!(
            resolve_synced_window_title_for_profile(&legacy, &sample_status(true, Some("0.8.047"))),
            Some("积木AI v0.8.047".to_string())
        );

        let s8_script = build_init_script_with_profile("http://127.0.0.1:30086", "0.8.003", 30085, &s8);
        assert!(s8_script.contains(r#"window.__JIMUBOTS_SERVER__ = "http://127.0.0.1:30086";"#));
        assert!(s8_script.contains("window.__JIMUBOTS_SHELL_CONTROL_PORT__ = 30085;"));
        assert!(s8_script.contains(r#"window.__JIMUBOTS_APP_NAME__ = "积木AI S8";"#));
    }

    #[test]
    fn tray_id_and_s8_badge_distinguish_isolated_profile() {
        let legacy = crate::supervisor::resolve_shell_profile("jimubots");
        let s8 = crate::supervisor::resolve_shell_profile("jimubotsS8");
        assert_eq!(tray_id_for_profile(&legacy), "jimubots-tray");
        assert_eq!(tray_id_for_profile(&s8), "jimubots-tray-jimubotsS8");

        let mut rgba = vec![0u8; 32 * 32 * 4];
        paint_isolated_tray_badge(&mut rgba, 32, 32);
        let corner = ((24 * 32) + 24) * 4;
        assert_eq!(&rgba[corner..corner + 4], &[16, 185, 129, 255]);
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);
    }
}
