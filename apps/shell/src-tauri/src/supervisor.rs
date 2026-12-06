//! JimuBots 极简系统监督器（壳子版本号由仓根 `version.json` 唯一真相源注入）：
//! 1. 解析命令行与同级 `jimubotsData/config.yaml`（`--data` / `--port` / `--tray`）；
//! 2. 锁定零 C 盘 WebView2 与临时缓存目录；
//! 3. 优先拉起同级 `jimubots-server.exe`（开发态回退 `bun src/Main.ts serve --data ...`），绑定 Windows Job Object；
//! 4. 仅通过 `127.0.0.1` 回环检查 `/api/health` 与 `/api/programs`，支持 `:30189` 安全试跑热换版与标题/界面同步。

use std::ffi::{OsStr, OsString};
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::job::{apply_no_window_flag, JobChild};

/// 未提供有效 `version.json` 时的默认壳子展示版本号。
pub const DEFAULT_SHELL_VERSION: &str = "0.8.001";

/// 当前 JimuBots 壳子对外展示版本号（编译期由 `build.rs` 从仓根 `version.json` 读取 `shellVersion` 注入）。
pub const SHELL_VERSION: &str = env!("JIMUBOTS_SHELL_VERSION");

/// 从仓根 `version.json` 文本中解析 `shellVersion`（缺失、空串或格式非法时回退 `DEFAULT_SHELL_VERSION`）。
pub fn parse_shell_version_from_json(raw_json: &str) -> String {
    let clean = raw_json.trim_start_matches('\u{feff}');
    let Ok(root) = serde_json::from_str::<Value>(clean) else {
        return DEFAULT_SHELL_VERSION.to_string();
    };
    let Some(raw_ver) = root.get("shellVersion").and_then(Value::as_str) else {
        return DEFAULT_SHELL_VERSION.to_string();
    };
    let normalized = raw_ver.trim().trim_start_matches(['v', 'V']).trim();
    if normalized.is_empty() || normalized.chars().any(char::is_control) {
        return DEFAULT_SHELL_VERSION.to_string();
    }
    normalized.to_string()
}

/// 按运行档案统一格式化桌面原生窗口与托盘标题文本（如 `积木AI v<version>` 或 `积木AI S8 v<version>`）。
pub fn format_window_title_for_profile(profile: &ShellProfile, version: &str) -> String {
    let normalized = version.trim().trim_start_matches(['v', 'V']).trim();
    let effective = if normalized.is_empty() {
        SHELL_VERSION
    } else {
        normalized
    };
    format!("{} v{effective}", profile.app_display_name)
}

/// 统一格式化桌面原生窗口与托盘标题文本（`积木AI v<version>`）。
pub fn format_window_title(version: &str) -> String {
    format_window_title_for_profile(&ShellProfile::legacy(), version)
}

/// JimuBots 桌面壳子本机回环控制 API 默认端口（独立端口段 30185~30189）。
pub const DEFAULT_SHELL_CONTROL_PORT: u16 = 30185;

/// JimuBots 主服务默认端口（独立端口段 30185~30189）。
pub const DEFAULT_SERVER_PORT: u16 = 30186;

/// JimuBots 热更新试跑专属端口（`shell_trial`，绝不碰撞 30186）。
pub const DEFAULT_TRIAL_PORT: u16 = 30189;

/// 默认同级数据目录名。
pub const DEFAULT_DATA_DIR_NAME: &str = "jimubotsData";

/// 独立隔离版本（S8 / 28 等）桌面壳子本机回环控制 API 默认端口（独立端口段 30085~30089）。
pub const ISOLATED_SHELL_CONTROL_PORT: u16 = 30085;

/// 独立隔离版本主服务默认端口（独立端口段 30085~30089）。
pub const ISOLATED_SERVER_PORT: u16 = 30086;

/// 独立隔离版本热更新试跑专属端口（绝不碰撞 30086 / 30186）。
pub const ISOLATED_TRIAL_PORT: u16 = 30089;

/// 独立隔离版本默认同级数据目录名。
pub const ISOLATED_DATA_DIR_NAME: &str = "jimubotsDataS8";

/// 唯一允许访问的本机回环地址，避免触发 Windows 防火墙弹窗。
pub const LOOPBACK_HOST: &str = "127.0.0.1";

const CONFIG_FILE_NAME: &str = "config.yaml";
const CONFIG_EXAMPLE_FILE_NAME: &str = "config.example.yaml";
const HEALTH_PATH: &str = "/api/health";
const PROGRAMS_PATH: &str = "/api/programs";
const BACKEND_EXE_STEM: &str = "jimubots-server";
const UPDATES_DIR_NAME: &str = "updates";
const PENDING_MANIFEST_FILE: &str = "pending.json";
const FAILED_MANIFEST_FILE: &str = "failed.json";
const LAST_ERROR_FILE: &str = "last-error.txt";
const HOT_UPDATE_SCAN_INTERVAL: Duration = Duration::from_millis(2500);
const HOT_UPDATE_TRIAL_TIMEOUT: Duration = Duration::from_secs(10);
const HOT_UPDATE_READY_TIMEOUT: Duration = Duration::from_secs(10);

/// 按当前可执行文件 stem 自动推导的桌面壳子运行档案（隔离线上 `:30186` 与独立 S8 / 28 `:30086`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellProfile {
    pub exe_stem: String,
    pub is_isolated: bool,
    pub instance_tag: Option<String>,
    pub app_display_name: String,
    pub backend_exe_stem: String,
    pub default_runtime_dir: String,
    pub default_data_dir: String,
    pub default_server_port: u16,
    pub default_control_port: u16,
    pub default_trial_port: u16,
    pub mutex_prefix: String,
}

impl ShellProfile {
    /// 返回传统线上默认档案（`jimubots.exe` / `:30186` / `jimubotsData`）。
    pub fn legacy() -> Self {
        Self {
            exe_stem: "jimubots".to_string(),
            is_isolated: false,
            instance_tag: None,
            app_display_name: "积木AI".to_string(),
            backend_exe_stem: BACKEND_EXE_STEM.to_string(),
            default_runtime_dir: "runtime".to_string(),
            default_data_dir: DEFAULT_DATA_DIR_NAME.to_string(),
            default_server_port: DEFAULT_SERVER_PORT,
            default_control_port: DEFAULT_SHELL_CONTROL_PORT,
            default_trial_port: DEFAULT_TRIAL_PORT,
            mutex_prefix: "Local\\JimuBotsShell_v08".to_string(),
        }
    }

    /// 返回当前平台对应的后端可执行文件名（如 `jimubots-server.exe` 或 `jimubotsS8-server.exe`）。
    pub fn backend_binary_name(&self) -> String {
        expected_backend_binary_name_for_stem(&self.backend_exe_stem)
    }
}

fn is_cargo_test_runner_stem(lower_stem: &str) -> bool {
    if lower_stem == "jimubots_shell_lib" || lower_stem.starts_with("jimubots_shell_lib-") {
        return true;
    }
    lower_stem
        .strip_prefix("jimubots-")
        .is_some_and(|rest| rest.len() == 16 && rest.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// 根据可执行文件 stem 推导运行档案：
/// - 裸 `jimubots` 或开发测试默认（含 Cargo test runner）：100% 保持线上 `:30186` / `jimubotsData` / `jimubots-server`；
/// - 带后缀 `jimubots*`（如 `jimubotsS8`、`jimubots28`）：自动切换 `<stem>-server`、`jimubotsDataS8`、`30086/30085/30089` 与独立互斥锁前缀。
pub fn resolve_shell_profile(exe_stem: &str) -> ShellProfile {
    let trimmed = exe_stem.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.is_empty()
        || lower == "jimubots"
        || is_cargo_test_runner_stem(&lower)
        || !lower.starts_with("jimubots")
    {
        return ShellProfile::legacy();
    }

    let raw_suffix = &trimmed["jimubots".len()..];
    let tag = raw_suffix.trim_matches(|c: char| matches!(c, '-' | '_' | '.' | ' '));
    if tag.is_empty() {
        return ShellProfile::legacy();
    }

    ShellProfile {
        exe_stem: trimmed.to_string(),
        is_isolated: true,
        instance_tag: Some(tag.to_string()),
        app_display_name: format!("积木AI {tag}"),
        backend_exe_stem: format!("{trimmed}-server"),
        default_runtime_dir: format!("runtime{tag}"),
        default_data_dir: ISOLATED_DATA_DIR_NAME.to_string(),
        default_server_port: ISOLATED_SERVER_PORT,
        default_control_port: ISOLATED_SHELL_CONTROL_PORT,
        default_trial_port: ISOLATED_TRIAL_PORT,
        mutex_prefix: format!("Local\\JimuBotsShell_{trimmed}"),
    }
}

/// 从当前进程 `std::env::current_exe()` 的文件名 stem 推导壳子运行档案。
pub fn resolve_current_shell_profile() -> ShellProfile {
    let stem = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().and_then(|s| s.to_str()).map(str::to_string))
        .unwrap_or_default();
    resolve_shell_profile(&stem)
}

/// 计算指定运行档案与数据目录对应的 Windows 单实例互斥锁全名。
pub fn build_single_instance_mutex_name(profile: &ShellProfile, data_dir: &Path) -> String {
    let norm = data_dir.to_string_lossy().to_ascii_lowercase();
    let mut hash: u32 = 0x811c_9dc5;
    for b in norm.as_bytes() {
        hash ^= u32::from(*b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{}_{hash:08x}", profile.mutex_prefix)
}

/// 解析后的命令行开关。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CliArgs {
    pub data_dir: Option<PathBuf>,
    pub port: Option<u16>,
    pub tray_only: bool,
    pub show_version: bool,
    pub show_help: bool,
}

/// 托管外部服务在壳子中的窗口展示模式（由 `/api/programs` 的 `window_mode` 配置驱动）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowMode {
    Detachable,
    Embedded,
    External,
}

/// 根据 `window_mode` 决定的打开动作分派结果（全面改用 Tauri 原生独立窗口，不再跳转系统默认浏览器）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProgramDispatchAction {
    OpenDetachedWindow,
    FocusMainEmbedded,
    OpenStandaloneWindow,
}

/// 来自 `GET /api/programs` 的单个受托管外部服务条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramItem {
    pub name: String,
    pub title: String,
    pub state: String,
    pub window_mode: WindowMode,
    pub mode: String,
    pub controllable: bool,
    pub url: Option<String>,
    pub port: Option<u16>,
    pub note: Option<String>,
}

/// 零 C 盘便携运行路径布局（所有缓存锁死在 `<dataDir>\cache\`）。
#[derive(Debug, Clone, Serialize)]
pub struct PortablePaths {
    pub exe_dir: String,
    pub data_dir: String,
    pub updates_dir: String,
    pub config_path: String,
    pub webview2_dir: String,
    pub tmp_dir: String,
    pub xdg_cache_dir: String,
    pub xdg_data_dir: String,
    pub xdg_config_dir: String,
    pub log_file: String,
    pub zero_c_drive_verified: bool,
    pub zero_c_drive_warnings: Vec<String>,
}

/// 热更新 `<dataDir>/updates/pending.json` 描述清单。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdateManifest {
    pub binary_name: String,
    pub sha256: String,
    pub version: String,
    pub build_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

/// 后端启动目标定位结果：优先同级编译产物，开发态自动回退 Bun 源码入口。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackendTarget {
    Binary(PathBuf),
    DevBun {
        bun_bin: String,
        repo_root: PathBuf,
        entry_ts: PathBuf,
    },
    Missing(String),
}

impl BackendTarget {
    /// 用于界面与状态 JSON 展示的启动方式标签。
    pub fn launch_mode(&self) -> &'static str {
        match self {
            Self::Binary(_) => "binary",
            Self::DevBun { .. } => "bun-dev",
            Self::Missing(_) => "missing",
        }
    }

    /// 返回可读的目标路径描述。
    pub fn display_path(&self) -> String {
        match self {
            Self::Binary(path) => clean_path_string(path),
            Self::DevBun { entry_ts, .. } => clean_path_string(entry_ts),
            Self::Missing(reason) => reason.clone(),
        }
    }
}

/// 完成入口校验与环境变量锁定后的壳子配置快照。
#[derive(Debug, Clone)]
pub struct ShellConfig {
    pub profile: ShellProfile,
    pub paths: PortablePaths,
    pub data_dir_path: PathBuf,
    pub runtime_dir_path: PathBuf,
    pub updates_dir_path: PathBuf,
    pub config_file_path: PathBuf,
    pub webview2_dir_path: PathBuf,
    pub log_file_path: PathBuf,
    pub cli_port: Option<u16>,
    pub port: u16,
    pub control_port: u16,
    pub trial_port: u16,
    pub tray_only: bool,
    pub backend_target: BackendTarget,
}

/// 返回给壳子前端展示的系统状态快照（零业务逻辑）。
#[derive(Debug, Clone, Serialize)]
pub struct SupervisorStatus {
    pub shell_version: String,
    pub state: String,
    pub port: u16,
    pub base_url: String,
    pub launch_mode: String,
    pub backend_path: String,
    pub backend_pid: Option<u32>,
    pub managed_by_shell: bool,
    pub health_ok: bool,
    pub backend_version: Option<String>,
    pub backend_engine: Option<String>,
    pub programs_available: bool,
    pub programs: Vec<ProgramItem>,
    pub hot_update_state: String,
    pub hot_update_message: Option<String>,
    pub hot_update_version: Option<String>,
    pub hot_update_build_id: Option<String>,
    pub hot_update_applied_seq: u64,
    pub last_error: Option<String>,
    pub paths: PortablePaths,
}

/// 去掉 Windows `\\?\` 前缀以便于显示与传递给常规 CLI。
pub fn clean_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        raw
    }
}

/// 判断路径是否落在系统 `C:` 盘（零 C 盘守卫）。
pub fn is_c_drive_path(path_str: &str) -> bool {
    let normalized = path_str.replace('\\', "/").to_ascii_lowercase();
    normalized == "c:" || normalized.starts_with("c:/")
}

/// 校验并解析 CLI 参数（支持 `--data`、`--port`、`--tray`、`--version`、`--help`）。
pub fn parse_cli_args(args: &[String]) -> Result<CliArgs, String> {
    let mut parsed = CliArgs::default();
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--tray" {
            parsed.tray_only = true;
            i += 1;
            continue;
        }
        if arg == "--version" || arg == "-v" {
            parsed.show_version = true;
            i += 1;
            continue;
        }
        if arg == "--help" || arg == "-h" {
            parsed.show_help = true;
            i += 1;
            continue;
        }
        if arg == "--data" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "参数 --data 缺少目录取值".to_string())?;
            parsed.data_dir = Some(validate_data_dir_arg(val)?);
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--data=") {
            parsed.data_dir = Some(validate_data_dir_arg(val)?);
            i += 1;
            continue;
        }
        if arg == "--port" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "参数 --port 缺少端口号取值".to_string())?;
            parsed.port = Some(parse_valid_port(val)?);
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--port=") {
            parsed.port = Some(parse_valid_port(val)?);
            i += 1;
            continue;
        }
        return Err(format!("不支持的命令行参数：{arg}"));
    }
    Ok(parsed)
}

fn validate_data_dir_arg(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("--data 不能为空字符串".to_string());
    }
    if has_parent_traversal(trimmed) {
        return Err(format!("--data 禁止包含目录穿越段 `..`：{trimmed}"));
    }
    Ok(PathBuf::from(trimmed))
}

fn has_parent_traversal(raw: &str) -> bool {
    raw.split(['/', '\\']).any(|seg| seg == "..")
        || Path::new(raw)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
}

fn parse_valid_port(raw: &str) -> Result<u16, String> {
    let trimmed = raw.trim();
    let port = trimmed
        .parse::<u16>()
        .map_err(|_| format!("无效端口号：{raw}"))?;
    if port == 0 {
        return Err("端口号必须在 1~65535 之间".to_string());
    }
    Ok(port)
}

/// 宿主操作系统类型（可注入纯函数，便于跨平台单测覆盖全部分支）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostOs {
    Windows,
    MacOs,
    Linux,
}

/// 数据目录来源标识。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DataDirSource {
    Cli,
    Env,
    PortableSibling,
    MacBesideApp,
    MacAppSupport,
    LinuxXdg,
    WindowsLocalAppData,
    DevProbe,
}

/// 跨平台数据目录解析入参（纯函数接口）。
pub struct DataDirProbe<'a> {
    pub cli_data: Option<&'a Path>,
    pub env_data: Option<&'a str>,
    pub exe_dir: &'a Path,
    pub cwd: &'a Path,
    pub os: HostOs,
    pub home: Option<&'a Path>,
    pub xdg_data_home: Option<&'a Path>,
    pub local_app_data: Option<&'a Path>,
    pub appimage: bool,
    pub dev_candidates: &'a [PathBuf],
    pub is_writable_dir: &'a dyn Fn(&Path) -> bool,
}

/// 跨平台数据目录与热更新 runtime 目录解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDataDir {
    pub data_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub source: DataDirSource,
}

fn absolutize_data_path(path: PathBuf, cwd: &Path) -> PathBuf {
    if path.is_absolute() {
        path
    } else {
        cwd.join(path)
    }
}

fn is_macos_translocated(exe_dir: &Path) -> bool {
    exe_dir
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
}

fn current_host_os() -> HostOs {
    if cfg!(target_os = "windows") {
        HostOs::Windows
    } else if cfg!(target_os = "macos") {
        HostOs::MacOs
    } else {
        HostOs::Linux
    }
}

/// 真实写权限探针：目录存在时创建临时探针文件并立即删除；目录不存在时探测最近现存祖先目录。
pub fn probe_dir_writable(dir: &Path) -> bool {
    let mut cursor = Some(dir);
    while let Some(d) = cursor {
        if d.is_dir() {
            let probe = d.join(format!(".jimubots-write-probe-{}", std::process::id()));
            let ok = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&probe)
                .is_ok();
            let _ = fs::remove_file(&probe);
            return ok;
        }
        cursor = d.parent();
    }
    false
}

#[cfg(debug_assertions)]
fn collect_debug_dev_data_candidates_for(exe_dir: &Path, default_data_dir_name: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(raw_env) = std::env::var_os("JIMUBOTS_DEV_DATA_CANDIDATES") {
        for candidate in std::env::split_paths(&raw_env) {
            if candidate.is_absolute() {
                candidates.push(candidate);
            }
        }
    }
    if let Some(parent) = exe_dir.parent() {
        candidates.push(parent.join(default_data_dir_name));
    }
    candidates
}

#[cfg(not(debug_assertions))]
fn collect_debug_dev_data_candidates_for(_exe_dir: &Path, _default_data_dir_name: &str) -> Vec<PathBuf> {
    Vec::new()
}

/// 按给定默认数据目录名跨平台解析数据目录与热更新 runtime 目录。
pub fn resolve_data_dir_for_profile(
    probe: &DataDirProbe<'_>,
    default_data_dir_name: &str,
) -> Result<ResolvedDataDir, String> {
    let bundle = macos_app_bundle_dirs(probe.exe_dir);
    let exe_writable = bundle.is_none() && !probe.appimage && (probe.is_writable_dir)(probe.exe_dir);
    let runtime_for = |data: &Path| {
        if exe_writable {
            probe.exe_dir.join("runtime")
        } else {
            data.join("runtime")
        }
    };
    let done = |data: PathBuf, source: DataDirSource| {
        Ok(ResolvedDataDir {
            runtime_dir: runtime_for(&data),
            data_dir: data,
            source,
        })
    };

    if let Some(path) = probe.cli_data {
        let text = path.to_string_lossy();
        if has_parent_traversal(&text) {
            return Err(format!("数据目录禁止包含 `..`：{text}"));
        }
        return done(absolutize_data_path(path.to_path_buf(), probe.cwd), DataDirSource::Cli);
    }

    if let Some(raw_env) = probe.env_data.map(str::trim).filter(|s| !s.is_empty()) {
        if has_parent_traversal(raw_env) {
            return Err(format!("JIMUBOTS_DATA_DIR 禁止包含 `..`：{raw_env}"));
        }
        return done(absolutize_data_path(PathBuf::from(raw_env), probe.cwd), DataDirSource::Env);
    }

    let sibling_default = probe.exe_dir.join(default_data_dir_name);
    if sibling_default.join(CONFIG_FILE_NAME).is_file() {
        return done(sibling_default, DataDirSource::PortableSibling);
    }

    // macOS `.app/Contents/MacOS/` 打包态：未触发 AppTranslocation 且同级存在可写数据目录时优先便携模式，
    // 否则在 macOS 上自动回退 `~/Library/Application Support/JimuBots/<default_data_dir_name>`（绝不写入签名包内部）。
    if let Some(bundle_dirs) = bundle.as_ref() {
        let beside_app_data = bundle_dirs.bundle_parent.join(default_data_dir_name);
        let beside_present =
            beside_app_data.join(CONFIG_FILE_NAME).is_file() || beside_app_data.is_dir();
        if !is_macos_translocated(probe.exe_dir)
            && beside_present
            && (probe.is_writable_dir)(&beside_app_data)
        {
            return done(beside_app_data, DataDirSource::MacBesideApp);
        }
        if probe.os == HostOs::MacOs {
            let home_dir = probe
                .home
                .ok_or_else(|| "无法解析 HOME，无法定位 ~/Library/Application Support".to_string())?;
            return done(
                home_dir
                    .join("Library")
                    .join("Application Support")
                    .join("JimuBots")
                    .join(default_data_dir_name),
                DataDirSource::MacAppSupport,
            );
        }
    }

    // 仅开发构建（debug_assertions）允许从 JIMUBOTS_DEV_DATA_CANDIDATES / 父目录发现已有 config.yaml，
    // release 构建零硬编码且不向上探测开发目录。
    #[cfg(debug_assertions)]
    for candidate in probe.dev_candidates.iter().filter(|c| c.is_absolute()) {
        if candidate.join(CONFIG_FILE_NAME).is_file() {
            return done(candidate.clone(), DataDirSource::DevProbe);
        }
    }

    match probe.os {
        HostOs::Windows => {
            if (probe.is_writable_dir)(probe.exe_dir) {
                return done(sibling_default, DataDirSource::PortableSibling);
            }
            if let Some(local_app_data) = probe.local_app_data {
                return done(
                    local_app_data.join("JimuBots").join(default_data_dir_name),
                    DataDirSource::WindowsLocalAppData,
                );
            }
            done(sibling_default, DataDirSource::PortableSibling)
        }
        HostOs::MacOs => {
            if exe_writable {
                return done(sibling_default, DataDirSource::PortableSibling);
            }
            let home_dir = probe
                .home
                .ok_or_else(|| "无法解析 HOME，无法定位 ~/Library/Application Support".to_string())?;
            done(
                home_dir
                    .join("Library")
                    .join("Application Support")
                    .join("JimuBots")
                    .join(default_data_dir_name),
                DataDirSource::MacAppSupport,
            )
        }
        HostOs::Linux => {
            if exe_writable {
                return done(sibling_default, DataDirSource::PortableSibling);
            }
            let xdg_base = probe
                .xdg_data_home
                .filter(|p| p.is_absolute())
                .map(Path::to_path_buf)
                .or_else(|| probe.home.map(|h| h.join(".local").join("share")))
                .ok_or_else(|| "无法解析 XDG_DATA_HOME 或 HOME，无法定位用户数据目录".to_string())?;
            let xdg_subdir = if default_data_dir_name == DEFAULT_DATA_DIR_NAME {
                "jimubots".to_string()
            } else {
                format!("jimubots-{}", default_data_dir_name.to_ascii_lowercase())
            };
            done(xdg_base.join(xdg_subdir), DataDirSource::LinuxXdg)
        }
    }
}

/// 跨平台解析数据目录与热更新 runtime 目录：
/// 1. CLI `--data` 与 `JIMUBOTS_DATA_DIR` 永远最高优先；
/// 2. Windows 便携同级 `jimubotsData`（含 `config.yaml` 或 `exe_dir` 可写）100% 保持原行为；
/// 3. macOS `.app` 在同级便携目录不可写或处于 AppTranslocation 时自动回退 `~/Library/Application Support/JimuBots/jimubotsData`；
/// 4. Linux AppImage 或只读 `exe_dir` 自动回退 `$XDG_DATA_HOME/jimubots` 或 `~/.local/share/jimubots`；
/// 5. 当 `exe_dir` 不可写（macOS `.app` / Linux AppImage / 只读安装目录）时，热更新 `runtime_dir` 自动回退至 `<data_dir>/runtime`。
pub fn resolve_data_dir_for(probe: &DataDirProbe<'_>) -> Result<ResolvedDataDir, String> {
    resolve_data_dir_for_profile(probe, DEFAULT_DATA_DIR_NAME)
}

/// 按给定默认数据目录名解析数据目录绝对路径。
pub fn resolve_data_dir_with_profile(
    cli_data: Option<&Path>,
    env_data: Option<&str>,
    exe_dir: &Path,
    cwd: &Path,
    default_data_dir_name: &str,
) -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let xdg_data_home = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let appimage = std::env::var_os("APPIMAGE").is_some();
    let dev_candidates = collect_debug_dev_data_candidates_for(exe_dir, default_data_dir_name);
    let probe = DataDirProbe {
        cli_data,
        env_data,
        exe_dir,
        cwd,
        os: current_host_os(),
        home: home.as_deref(),
        xdg_data_home: xdg_data_home.as_deref(),
        local_app_data: local_app_data.as_deref(),
        appimage,
        dev_candidates: &dev_candidates,
        is_writable_dir: &probe_dir_writable,
    };
    resolve_data_dir_for_profile(&probe, default_data_dir_name).map(|resolved| resolved.data_dir)
}

/// 解析数据目录绝对路径：CLI `--data` > `JIMUBOTS_DATA_DIR` > 同级便携 `jimubotsData` > 平台用户目录回退。
pub fn resolve_data_dir(
    cli_data: Option<&Path>,
    env_data: Option<&str>,
    exe_dir: &Path,
    cwd: &Path,
) -> Result<PathBuf, String> {
    resolve_data_dir_with_profile(cli_data, env_data, exe_dir, cwd, DEFAULT_DATA_DIR_NAME)
}

/// 剥离 YAML 行内 `#` 注释（保留引号内字符）。
fn strip_yaml_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    for (idx, ch) in line.char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '#' if !in_single && !in_double => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn unquote_scalar(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 {
        if (trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
        {
            return &trimmed[1..trimmed.len() - 1];
        }
    }
    trimmed
}

/// 从 `config.yaml` 指定顶层段（如 `server.port` 或 `ports.shell`）读取非零端口号。
fn parse_section_port_from_config_yaml(
    yaml_text: &str,
    section_name: &str,
    key_name: &str,
) -> Option<u16> {
    let clean_text = yaml_text.trim_start_matches('\u{feff}');
    let section_prefix = format!("{section_name}:");
    let mut in_section = false;
    let mut section_indent: usize = 0;

    for raw_line in clean_text.lines() {
        let no_comment = strip_yaml_comment(raw_line);
        let trimmed_end = no_comment.trim_end();
        if trimmed_end.trim().is_empty() {
            continue;
        }
        let indent = trimmed_end.len() - trimmed_end.trim_start().len();
        let content = trimmed_end.trim();

        if in_section && indent <= section_indent {
            in_section = false;
        }

        if !in_section && indent == 0 {
            if let Some(rest) = content.strip_prefix(&section_prefix) {
                let inline = rest.trim();
                if inline.starts_with('{') && inline.ends_with('}') {
                    let inner = &inline[1..inline.len() - 1];
                    for pair in inner.split(',') {
                        if let Some((k, v)) = pair.split_once(':') {
                            if k.trim() == key_name {
                                if let Ok(port) = unquote_scalar(v).parse::<u16>() {
                                    if port > 0 {
                                        return Some(port);
                                    }
                                }
                            }
                        }
                    }
                    continue;
                }
                if inline.is_empty() {
                    in_section = true;
                    section_indent = indent;
                }
                continue;
            }
        }

        if in_section {
            if let Some((key, val)) = content.split_once(':') {
                if key.trim() == key_name {
                    if let Ok(port) = unquote_scalar(val).parse::<u16>() {
                        if port > 0 {
                            return Some(port);
                        }
                    }
                }
            }
        }
    }
    None
}

/// 从 `config.yaml` 文本中读取 `server.port`（轻量零依赖解析，兼容注释、引号、CRLF 与单行 `{ port: ... }`）。
pub fn parse_port_from_config_yaml(yaml_text: &str) -> Option<u16> {
    parse_section_port_from_config_yaml(yaml_text, "server", "port")
}

/// 从 `config.yaml` 文本中读取 `ports.shell`（轻量零依赖解析，兼容注释、引号、CRLF 与单行 `{ shell: ... }`）。
pub fn parse_shell_control_port_from_config_yaml(yaml_text: &str) -> Option<u16> {
    parse_section_port_from_config_yaml(yaml_text, "ports", "shell")
}

/// 解析最终生效端口（支持指定运行档案回退默认端口）：CLI `--port` > `<dataDir>/config.yaml` `server.port` > `default_port`。
pub fn resolve_effective_port_with_default(
    cli_port: Option<u16>,
    config_yaml_path: &Path,
    default_port: u16,
) -> u16 {
    if let Some(port) = cli_port {
        return port;
    }
    if let Ok(text) = fs::read_to_string(config_yaml_path) {
        if let Some(port) = parse_port_from_config_yaml(&text) {
            return port;
        }
    }
    default_port
}

/// 解析最终生效端口：CLI `--port` > `<dataDir>/config.yaml` `server.port` > 默认 `30186`。
pub fn resolve_effective_port(cli_port: Option<u16>, config_yaml_path: &Path) -> u16 {
    resolve_effective_port_with_default(cli_port, config_yaml_path, DEFAULT_SERVER_PORT)
}

/// 解析壳子本机回环控制 API 端口（支持指定运行档案回退默认端口）：`<dataDir>/config.yaml` `ports.shell` > `default_port`。
pub fn resolve_shell_control_port_with_default(config_yaml_path: &Path, default_port: u16) -> u16 {
    if let Ok(text) = fs::read_to_string(config_yaml_path) {
        if let Some(port) = parse_shell_control_port_from_config_yaml(&text) {
            return port;
        }
    }
    default_port
}

/// 解析壳子本机回环控制 API 端口：`<dataDir>/config.yaml` `ports.shell` > 默认 `30185`。
pub fn resolve_shell_control_port(config_yaml_path: &Path) -> u16 {
    resolve_shell_control_port_with_default(config_yaml_path, DEFAULT_SHELL_CONTROL_PORT)
}

/// 按给定后端基础名与目标平台标志返回主服务二进制文件名。
pub fn expected_backend_binary_name_for_stem_windows(
    backend_stem: &str,
    is_windows: bool,
) -> String {
    if is_windows {
        format!("{backend_stem}.exe")
    } else {
        backend_stem.to_string()
    }
}

/// 按给定后端基础名返回当前平台的主服务二进制文件名。
pub fn expected_backend_binary_name_for_stem(backend_stem: &str) -> String {
    expected_backend_binary_name_for_stem_windows(backend_stem, cfg!(windows))
}

/// 按目标平台标志返回主服务二进制文件名（Windows 为 `jimubots-server.exe`，非 Windows 为 `jimubots-server`）。
pub fn expected_backend_binary_name_for_windows(is_windows: bool) -> String {
    expected_backend_binary_name_for_stem_windows(BACKEND_EXE_STEM, is_windows)
}

/// 返回当前平台的主服务二进制文件名（`#[cfg(windows)]` 为 `jimubots-server.exe`，`#[cfg(not(windows))]` 为 `jimubots-server`）。
pub fn expected_backend_binary_name() -> String {
    expected_backend_binary_name_for_stem(BACKEND_EXE_STEM)
}

/// macOS `.app` 应用包目录布局解析结果（`*.app/Contents/MacOS/` -> `Contents/Resources/` 与 `.app` 上级目录）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacOsBundleDirs {
    pub contents_dir: PathBuf,
    pub resources_dir: PathBuf,
    pub bundle_parent: PathBuf,
}

/// 若 `exe_dir` 位于 macOS `*.app/Contents/MacOS` 内，返回其 `Contents/Resources` 与 `.app` 所在上级目录。
pub fn macos_app_bundle_dirs(exe_dir: &Path) -> Option<MacOsBundleDirs> {
    let macos_name = exe_dir.file_name()?.to_str()?;
    if macos_name != "MacOS" {
        return None;
    }
    let contents_dir = exe_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    let app_name = app_dir.file_name()?.to_str()?;
    if !app_name.to_ascii_lowercase().ends_with(".app") {
        return None;
    }
    let bundle_parent = app_dir.parent()?.to_path_buf();
    Some(MacOsBundleDirs {
        contents_dir: contents_dir.to_path_buf(),
        resources_dir: contents_dir.join("Resources"),
        bundle_parent,
    })
}

/// 按指定后端基础名定位启动目标（支持优先探测可写热更新 `runtime_dir`）：
/// 1. 若提供了独立热更新 `runtime_dir`（如 macOS `.app` / Linux AppImage 回退到 `<data_dir>/runtime`），优先其内二进制；
/// 2. 其次探测同级 `runtime/<backend_stem>(.exe)`；
/// 3. 其次兼容回退同级 `<backend_stem>(.exe)`（含 macOS `Contents/MacOS/<backend_stem>`）；
/// 4. macOS `.app` 应用包内依次探测 `Contents/Resources/runtime/`、`Contents/Resources/` 与 `.app` 同级 `runtime/`；
/// 5. 仅开发构建（`debug_assertions`）无编译产物时回退 `bun src/Serve.js`（兼容旧 `src/Main.ts`）。
pub fn discover_backend_target_with_profile(
    exe_dir: &Path,
    cwd: &Path,
    runtime_dir: Option<&Path>,
    backend_stem: &str,
) -> BackendTarget {
    let exe_name = expected_backend_binary_name_for_stem(backend_stem);
    let exe_runtime_dir = exe_dir.join("runtime");

    if let Some(custom_runtime) = runtime_dir {
        if custom_runtime != exe_runtime_dir {
            let custom_bin = custom_runtime.join(&exe_name);
            if custom_bin.is_file() {
                return BackendTarget::Binary(custom_bin);
            }
        }
    }

    let runtime_bin = exe_runtime_dir.join(&exe_name);
    if runtime_bin.is_file() {
        return BackendTarget::Binary(runtime_bin);
    }

    let sibling_bin = exe_dir.join(&exe_name);
    if sibling_bin.is_file() {
        eprintln!(
            "[jimubots-shell] WARN: legacy layout detected, server at root ({})",
            clean_path_string(&sibling_bin)
        );
        return BackendTarget::Binary(sibling_bin);
    }

    if let Some(bundle_dirs) = macos_app_bundle_dirs(exe_dir) {
        let mac_candidates = [
            bundle_dirs.resources_dir.join("runtime").join(&exe_name),
            bundle_dirs.resources_dir.join(&exe_name),
            bundle_dirs.bundle_parent.join("runtime").join(&exe_name),
            bundle_dirs.bundle_parent.join(&exe_name),
        ];
        for candidate in mac_candidates {
            if candidate.is_file() {
                return BackendTarget::Binary(candidate);
            }
        }
    }

    #[cfg(debug_assertions)]
    for start_dir in [cwd, exe_dir] {
        let mut cursor = Some(start_dir);
        for _ in 0..7 {
            let Some(dir) = cursor else { break };
            let serve_entry = dir.join("src").join("Serve.js");
            let legacy_entry = dir.join("src").join("Main.ts");
            let chosen_entry = if serve_entry.is_file() {
                Some(serve_entry)
            } else if legacy_entry.is_file() {
                Some(legacy_entry)
            } else {
                None
            };
            if let Some(entry) = chosen_entry {
                let extra_dirs = [dir.to_path_buf(), exe_dir.to_path_buf(), cwd.to_path_buf()];
                let bun_install = std::env::var_os("BUN_INSTALL").map(PathBuf::from);
                let bun_bin = discover_bun_executable_from_paths(
                    std::env::var_os("PATH").as_deref(),
                    &extra_dirs,
                    bun_install.as_deref(),
                );
                return BackendTarget::DevBun {
                    bun_bin,
                    repo_root: dir.to_path_buf(),
                    entry_ts: entry,
                };
            }
            cursor = dir.parent();
        }
    }

    #[cfg(not(debug_assertions))]
    let _ = cwd;

    BackendTarget::Missing(format!(
        "未找到 {exe_name}（已探测 {} 与 {}）",
        clean_path_string(&runtime_bin),
        clean_path_string(&sibling_bin)
    ))
}

/// 定位后端启动目标（默认使用 `jimubots-server` 基础名，委托 `discover_backend_target_with_profile`）。
pub fn discover_backend_target_with_runtime(
    exe_dir: &Path,
    cwd: &Path,
    runtime_dir: Option<&Path>,
) -> BackendTarget {
    discover_backend_target_with_profile(exe_dir, cwd, runtime_dir, BACKEND_EXE_STEM)
}

/// 定位后端启动目标（向后兼容旧签名，内部委托 `discover_backend_target_with_runtime`）。
pub fn discover_backend_target(exe_dir: &Path, cwd: &Path) -> BackendTarget {
    discover_backend_target_with_runtime(exe_dir, cwd, None)
}

/// 解析真实可直接执行的 Bun 二进制路径，绕开 Windows 下无法被 `shell:false` 拉起的 `bun.cmd`。
pub fn discover_bun_executable_from_paths(
    path_var: Option<&OsStr>,
    extra_dirs: &[PathBuf],
    bun_install_dir: Option<&Path>,
) -> String {
    let bin_name = format!("bun{}", std::env::consts::EXE_SUFFIX);

    if let Some(raw_path) = path_var {
        for dir in std::env::split_paths(raw_path) {
            let direct_exe = dir.join(&bin_name);
            if direct_exe.is_file() {
                return clean_path_string(&direct_exe);
            }
        }
        // Windows npm 全局安装仅暴露 bun.cmd，真实二进制位于同目录下的 node_modules/bun/bin/bun.exe。
        for dir in std::env::split_paths(raw_path) {
            let npm_shim_bin = dir
                .join("node_modules")
                .join("bun")
                .join("bin")
                .join(&bin_name);
            if npm_shim_bin.is_file() {
                return clean_path_string(&npm_shim_bin);
            }
        }
    }

    for dir in extra_dirs {
        let local_npm_bin = dir
            .join("node_modules")
            .join("bun")
            .join("bin")
            .join(&bin_name);
        if local_npm_bin.is_file() {
            return clean_path_string(&local_npm_bin);
        }
    }

    if let Some(install_root) = bun_install_dir {
        let install_bin = install_root.join("bin").join(&bin_name);
        if install_bin.is_file() {
            return clean_path_string(&install_bin);
        }
    }

    bin_name
}

#[allow(dead_code)]
fn discover_bun_executable() -> String {
    let bun_install = std::env::var_os("BUN_INSTALL").map(PathBuf::from);
    discover_bun_executable_from_paths(
        std::env::var_os("PATH").as_deref(),
        &[],
        bun_install.as_deref(),
    )
}

/// 按指定默认数据目录名探测随包分发的零密钥配置模板 `config.example.yaml`。
pub fn discover_config_example_template_for(
    exe_dir: &Path,
    data_dir: &Path,
    runtime_dir: &Path,
    default_data_dir_name: &str,
) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(bundle_dirs) = macos_app_bundle_dirs(exe_dir) {
        candidates.push(bundle_dirs.resources_dir.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME));
        candidates.push(bundle_dirs.resources_dir.join(CONFIG_EXAMPLE_FILE_NAME));
        candidates.push(
            bundle_dirs
                .bundle_parent
                .join(default_data_dir_name)
                .join(CONFIG_EXAMPLE_FILE_NAME),
        );
        candidates.push(bundle_dirs.bundle_parent.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME));
        candidates.push(bundle_dirs.bundle_parent.join(CONFIG_EXAMPLE_FILE_NAME));
    }
    if let Some(appdir) = std::env::var_os("APPDIR").map(PathBuf::from) {
        candidates.push(appdir.join("usr").join("share").join("jimubots").join(CONFIG_EXAMPLE_FILE_NAME));
        candidates.push(appdir.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME));
        candidates.push(appdir.join(CONFIG_EXAMPLE_FILE_NAME));
    }
    candidates.push(runtime_dir.join(CONFIG_EXAMPLE_FILE_NAME));
    candidates.push(exe_dir.join("runtime").join(CONFIG_EXAMPLE_FILE_NAME));
    candidates.push(exe_dir.join(CONFIG_EXAMPLE_FILE_NAME));
    candidates.push(exe_dir.join(default_data_dir_name).join(CONFIG_EXAMPLE_FILE_NAME));
    candidates.push(data_dir.join(CONFIG_EXAMPLE_FILE_NAME));

    candidates.into_iter().find(|path| path.is_file())
}

/// 按优先级定位随包分发的零密钥配置模板 `config.example.yaml`（支持 macOS `.app`、Linux AppImage/XDG 与便携目录）。
pub fn discover_config_example_template(
    exe_dir: &Path,
    data_dir: &Path,
    runtime_dir: &Path,
) -> Option<PathBuf> {
    discover_config_example_template_for(exe_dir, data_dir, runtime_dir, DEFAULT_DATA_DIR_NAME)
}

/// 首次启动安全预置 `<data_dir>/config.yaml`（支持自定义默认数据目录名）。
pub fn seed_config_yaml_if_missing_for(
    exe_dir: &Path,
    data_dir: &Path,
    runtime_dir: &Path,
    default_data_dir_name: &str,
) -> Result<Option<PathBuf>, String> {
    let config_path = data_dir.join(CONFIG_FILE_NAME);
    if fs::symlink_metadata(&config_path).is_ok() {
        return Ok(None);
    }

    let Some(template_path) =
        discover_config_example_template_for(exe_dir, data_dir, runtime_dir, default_data_dir_name)
    else {
        return Ok(None);
    };

    let template_bytes = fs::read(&template_path).map_err(|err| {
        format!(
            "读取随包配置模板失败：{} ({err})",
            clean_path_string(&template_path)
        )
    })?;

    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&config_path)
    {
        Ok(mut file) => {
            file.write_all(&template_bytes).map_err(|err| {
                format!(
                    "写入初始配置失败：{} ({err})",
                    clean_path_string(&config_path)
                )
            })?;
            let _ = file.flush();
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return Ok(None);
        }
        Err(err) => {
            return Err(format!(
                "创建初始配置失败：{} ({err})",
                clean_path_string(&config_path)
            ));
        }
    }

    // 若目标数据目录尚无 config.example.yaml，同步留存一份零密钥参考模板（已存在或失败时静默忽略）。
    let target_example = data_dir.join(CONFIG_EXAMPLE_FILE_NAME);
    if target_example != template_path && fs::symlink_metadata(&target_example).is_err() {
        if let Ok(mut example_file) = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target_example)
        {
            let _ = example_file.write_all(&template_bytes);
        }
    }

    Ok(Some(template_path))
}

/// 首次启动安全预置 `<data_dir>/config.yaml`：
/// 仅当 `<data_dir>/config.yaml` 尚未存在时，才从随包分发的 `config.example.yaml` 原子新建一份（绝不覆盖已有配置）；
/// 若未找到模板则安静返回 `Ok(None)`，兼容开发态与自定义配置目录。
pub fn seed_config_yaml_if_missing(
    exe_dir: &Path,
    data_dir: &Path,
    runtime_dir: &Path,
) -> Result<Option<PathBuf>, String> {
    seed_config_yaml_if_missing_for(exe_dir, data_dir, runtime_dir, DEFAULT_DATA_DIR_NAME)
}

/// 按指定运行档案、可执行目录与当前工作目录完成便携环境解析（可选是否写入进程级环境变量）。
pub fn resolve_shell_config_for_profile(
    cli: &CliArgs,
    profile: &ShellProfile,
    exe_dir_in: &Path,
    cwd: &Path,
    apply_process_env: bool,
) -> Result<ShellConfig, String> {
    let exe_dir = exe_dir_in.to_path_buf();
    let env_data = std::env::var("JIMUBOTS_DATA_DIR").ok();
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let xdg_data_home = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let appimage = std::env::var_os("APPIMAGE").is_some();
    let dev_candidates = collect_debug_dev_data_candidates_for(&exe_dir, &profile.default_data_dir);

    let resolved = resolve_data_dir_for_profile(
        &DataDirProbe {
            cli_data: cli.data_dir.as_deref(),
            env_data: env_data.as_deref(),
            exe_dir: &exe_dir,
            cwd,
            os: current_host_os(),
            home: home.as_deref(),
            xdg_data_home: xdg_data_home.as_deref(),
            local_app_data: local_app_data.as_deref(),
            appimage,
            dev_candidates: &dev_candidates,
            is_writable_dir: &probe_dir_writable,
        },
        &profile.default_data_dir,
    )?;
    let data_dir = resolved.data_dir;
    let runtime_dir = if profile.is_isolated && resolved.runtime_dir == exe_dir.join("runtime") {
        let isolated_runtime = exe_dir.join(&profile.default_runtime_dir);
        let shared_runtime_bin = resolved.runtime_dir.join(profile.backend_binary_name());
        if isolated_runtime.is_dir() || !shared_runtime_bin.is_file() {
            isolated_runtime
        } else {
            resolved.runtime_dir
        }
    } else {
        resolved.runtime_dir
    };

    if let Err(err) = fs::create_dir_all(&data_dir) {
        return Err(format!(
            "数据目录无法创建：{} ({err})。请使用 --data 或 JIMUBOTS_DATA_DIR 指定可写目录",
            clean_path_string(&data_dir)
        ));
    }

    let seed_result = if profile.default_data_dir == DEFAULT_DATA_DIR_NAME {
        seed_config_yaml_if_missing(&exe_dir, &data_dir, &runtime_dir)
    } else {
        seed_config_yaml_if_missing_for(&exe_dir, &data_dir, &runtime_dir, &profile.default_data_dir)
    };
    match seed_result {
        Ok(Some(seeded_from)) => {
            eprintln!(
                "[jimubots-shell] 已从随包模板预置初始配置：{} -> {}",
                clean_path_string(&seeded_from),
                clean_path_string(&data_dir.join(CONFIG_FILE_NAME))
            );
        }
        Ok(None) => {}
        Err(err) => {
            eprintln!("[jimubots-shell] WARN: 首次预置 config.yaml 失败：{err}");
        }
    }

    let updates_dir = data_dir.join(UPDATES_DIR_NAME);
    let config_path = data_dir.join(CONFIG_FILE_NAME);
    let cache_dir = data_dir.join("cache");
    let webview2_dir = cache_dir.join("webview2");
    let tmp_dir = cache_dir.join("tmp");
    let xdg_base = cache_dir.join("xdg");
    let xdg_cache_dir = xdg_base.join("cache");
    let xdg_data_dir = xdg_base.join("data");
    let xdg_config_dir = xdg_base.join("config");
    let logs_dir = data_dir.join("logs");
    let log_file = logs_dir.join("shell-backend.log");

    for dir in [
        &updates_dir,
        &cache_dir,
        &webview2_dir,
        &tmp_dir,
        &xdg_cache_dir,
        &xdg_data_dir,
        &xdg_config_dir,
        &logs_dir,
    ] {
        let _ = fs::create_dir_all(dir);
    }

    let exe_dir_str = clean_path_string(&exe_dir);
    let data_dir_str = clean_path_string(&data_dir);
    let updates_dir_str = clean_path_string(&updates_dir);
    let config_path_str = clean_path_string(&config_path);
    let webview2_str = clean_path_string(&webview2_dir);
    let tmp_str = clean_path_string(&tmp_dir);
    let xdg_cache_str = clean_path_string(&xdg_cache_dir);
    let xdg_data_str = clean_path_string(&xdg_data_dir);
    let xdg_config_str = clean_path_string(&xdg_config_dir);
    let log_file_str = clean_path_string(&log_file);

    // 仅在 Windows 便携态重定向 WebView2 / TEMP / XDG 缓存到 data_dir；
    // Linux 保留系统 XDG 变量以免破坏 GTK 主题与桌面集成。
    #[cfg(windows)]
    if apply_process_env {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview2_str);
        std::env::set_var("TEMP", &tmp_str);
        std::env::set_var("TMP", &tmp_str);
        std::env::set_var("XDG_CACHE_HOME", &xdg_cache_str);
        std::env::set_var("XDG_DATA_HOME", &xdg_data_str);
        std::env::set_var("XDG_CONFIG_HOME", &xdg_config_str);
    }

    // Linux 虚拟机（VMware SVGA / VirtualBox / KVM）与部分 NVIDIA/Wayland 驱动下，
    // WebKitGTK 2.42+ 默认开启 DMABUF 硬件渲染会导致窗口纯黑屏；在初始化 GTK/WebKit 前默认禁用
    // DMABUF 渲染器（若用户显式设置了 WEBKIT_DISABLE_DMABUF_RENDERER 则尊重用户配置）。
    #[cfg(target_os = "linux")]
    if apply_process_env && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = apply_process_env;

    let mut warnings = Vec::new();
    for (label, val) in [
        ("dataDir", &data_dir_str),
        ("updatesDir", &updates_dir_str),
        ("WEBVIEW2_USER_DATA_FOLDER", &webview2_str),
        ("TEMP/TMP", &tmp_str),
    ] {
        if is_c_drive_path(val) {
            warnings.push(format!("{label} 位于 C 盘路径（{val}），建议移至非 C 盘目录"));
        }
    }

    let port = resolve_effective_port_with_default(
        cli.port,
        &config_path,
        profile.default_server_port,
    );
    let control_port =
        resolve_shell_control_port_with_default(&config_path, profile.default_control_port);
    let backend_target = discover_backend_target_with_profile(
        &exe_dir,
        cwd,
        Some(&runtime_dir),
        &profile.backend_exe_stem,
    );

    let paths = PortablePaths {
        exe_dir: exe_dir_str,
        data_dir: data_dir_str,
        updates_dir: updates_dir_str,
        config_path: config_path_str,
        webview2_dir: webview2_str,
        tmp_dir: tmp_str,
        xdg_cache_dir: xdg_cache_str,
        xdg_data_dir: xdg_data_str,
        xdg_config_dir: xdg_config_str,
        log_file: log_file_str,
        zero_c_drive_verified: warnings.is_empty(),
        zero_c_drive_warnings: warnings,
    };

    Ok(ShellConfig {
        profile: profile.clone(),
        paths,
        data_dir_path: data_dir,
        runtime_dir_path: runtime_dir,
        updates_dir_path: updates_dir,
        config_file_path: config_path,
        webview2_dir_path: webview2_dir,
        log_file_path: log_file,
        cli_port: cli.port,
        port,
        control_port,
        trial_port: profile.default_trial_port,
        tray_only: cli.tray_only,
        backend_target,
    })
}

/// 按指定运行档案、可执行目录与当前工作目录完成便携环境解析、目录创建与配置装载。
pub fn bootstrap_portable_env_with_profile(
    cli: &CliArgs,
    profile: &ShellProfile,
    exe_dir_in: &Path,
    cwd: &Path,
) -> Result<ShellConfig, String> {
    resolve_shell_config_for_profile(cli, profile, exe_dir_in, cwd, true)
}

/// 在 Tauri/WebView2 初始化之前完成便携目录创建与环境变量锁定，确保 Windows 便携态零写 `C:\` 且 macOS/Linux 只读包安全回退。
pub fn bootstrap_portable_env(cli: &CliArgs) -> Result<ShellConfig, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd = std::env::current_dir().unwrap_or_else(|_| exe_dir.clone());
    let profile = resolve_current_shell_profile();
    bootstrap_portable_env_with_profile(cli, &profile, &exe_dir, &cwd)
}

/// 解析 `/api/programs` 项目的 `window_mode` 配置字符串。
pub fn resolve_window_mode(raw: Option<&str>) -> WindowMode {
    let Some(text) = raw else {
        return WindowMode::Detachable;
    };
    match text.trim().to_ascii_lowercase().as_str() {
        "detachable" | "" => WindowMode::Detachable,
        "embedded" => WindowMode::Embedded,
        "external" | "browser" => WindowMode::External,
        _ => WindowMode::Detachable,
    }
}

/// 将 `WindowMode` 分派到具体壳子动作（可单测验证分派逻辑）。
pub fn dispatch_window_mode(mode: WindowMode) -> ProgramDispatchAction {
    match mode {
        WindowMode::Detachable => ProgramDispatchAction::OpenDetachedWindow,
        WindowMode::Embedded => ProgramDispatchAction::FocusMainEmbedded,
        WindowMode::External => ProgramDispatchAction::OpenStandaloneWindow,
    }
}

/// 为可拆出独立窗口生成唯一、合法且防碰撞的 Tauri 窗口标签（固定前缀 `prog-` + ASCII 别名 + FNV-1a 指纹）。
/// 保证同一 `name` 始终映射到同一标签（已开则聚焦前置，绝不重复乱开），且不同中文/符号名不会碰撞。
pub fn build_program_window_label(name: &str) -> String {
    let trimmed = name.trim();
    let mut hash: u32 = 0x811c_9dc5;
    for byte in trimmed.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }

    let mut slug = String::new();
    let mut last_dash = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 24 {
            break;
        }
    }
    let clean_slug = slug.trim_matches('-');
    if clean_slug.is_empty() {
        format!("prog-{hash:08x}")
    } else {
        format!("prog-{clean_slug}-{hash:08x}")
    }
}

/// 严格校验目标地址只能为本机回环 HTTP 地址（`127.0.0.1` / `localhost` / `[::1]`），拒绝外网与脚本协议。
pub fn validate_loopback_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("程序地址不能为空或包含空白/控制字符".to_string());
    }

    let lower = trimmed.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .ok_or_else(|| format!("仅允许本机 http:// 回环地址，已拒绝：{trimmed}"))?;

    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return Err(format!("非法回环地址权限段：{trimmed}"));
    }

    let host_valid = if let Some(after_bracket) = authority.strip_prefix("[::1]") {
        after_bracket.is_empty() || is_valid_port_suffix(after_bracket)
    } else if let Some((host, port_str)) = authority.split_once(':') {
        (host == "127.0.0.1" || host == "localhost")
            && port_str.parse::<u16>().map(|p| p > 0).unwrap_or(false)
    } else {
        authority == "127.0.0.1" || authority == "localhost"
    };

    if !host_valid {
        return Err(format!("仅允许访问 127.0.0.1 / localhost / [::1] 回环地址：{trimmed}"));
    }

    Ok(trimmed.to_string())
}

fn is_valid_port_suffix(suffix: &str) -> bool {
    suffix
        .strip_prefix(':')
        .and_then(|p| p.parse::<u16>().ok())
        .map(|p| p > 0)
        .unwrap_or(false)
}

/// 解析 `GET /api/programs` JSON，兼容 `{ "programs": [...] }` 与顶层数组 `[...]`。
pub fn parse_programs_json(body: &str, main_base_url: &str) -> Result<Vec<ProgramItem>, String> {
    let root: Value =
        serde_json::from_str(body).map_err(|err| format!("解析 /api/programs JSON 失败：{err}"))?;

    let items = if let Some(arr) = root.as_array() {
        arr
    } else if let Some(arr) = root.get("programs").and_then(Value::as_array) {
        arr
    } else {
        return Err("/api/programs 响应缺少 programs 数组".to_string());
    };

    let base_clean = main_base_url.trim_end_matches('/');
    let mut parsed = Vec::with_capacity(items.len());

    for entry in items {
        let Some(obj) = entry.as_object() else { continue };
        let name = obj
            .get("name")
            .or_else(|| obj.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(name) = name else { continue };

        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(name)
            .to_string();

        let state = obj
            .get("status")
            .or_else(|| obj.get("state"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown")
            .to_string();

        let mode = obj
            .get("mode")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("managed")
            .to_string();

        let controllable = obj
            .get("controllable")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| mode != "external_probe");

        let raw_mode = obj
            .get("window_mode")
            .or_else(|| obj.get("windowMode"))
            .and_then(Value::as_str);
        let window_mode = resolve_window_mode(raw_mode);

        let port = obj
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
            .filter(|p| *p > 0);

        let note = obj
            .get("note")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let candidate_url = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                obj.get("ui")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|ui| {
                        if ui.starts_with('/') {
                            format!("{base_clean}{ui}")
                        } else {
                            ui.to_string()
                        }
                    })
            })
            .or_else(|| port.map(|p| format!("http://{LOOPBACK_HOST}:{p}/")));

        let url = candidate_url.and_then(|cand| validate_loopback_url(&cand).ok());

        parsed.push(ProgramItem {
            name: name.to_string(),
            title,
            state,
            window_mode,
            mode,
            controllable,
            url,
            port,
            note,
        });
    }

    Ok(parsed)
}

/// 极简纯标准库 HTTP/1.1 回环客户端：直连 `127.0.0.1:<port>`，完全绕过系统/环境变量代理，零新 crate 依赖。
fn http_loopback_request(
    method: &str,
    port: u16,
    path: &str,
    timeout: Duration,
) -> Result<(u16, String), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|err| format!("连接 {addr} 失败：{err}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let extra_headers = if method == "POST" {
        "Content-Length: 0\r\n"
    } else {
        ""
    };
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {LOOPBACK_HOST}:{port}\r\nConnection: close\r\nAccept: application/json\r\n{extra_headers}\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|err| format!("发送回环请求失败：{err}"))?;

    let mut raw_bytes = Vec::new();
    stream
        .read_to_end(&mut raw_bytes)
        .map_err(|err| format!("读取回环响应失败：{err}"))?;

    parse_http_response(&raw_bytes)
}

fn parse_http_response(raw_bytes: &[u8]) -> Result<(u16, String), String> {
    let split_pos = raw_bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "无效 HTTP 响应头".to_string())?;

    let header_text = String::from_utf8_lossy(&raw_bytes[..split_pos]);
    let body_bytes = &raw_bytes[split_pos + 4..];

    let mut lines = header_text.lines();
    let status_line = lines.next().ok_or_else(|| "缺少 HTTP 状态行".to_string())?;
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("无效 HTTP 状态行：{status_line}"))?;

    let mut is_chunked = false;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
        }
    }

    let decoded = if is_chunked {
        decode_chunked_body(body_bytes)?
    } else {
        body_bytes.to_vec()
    };

    Ok((status_code, String::from_utf8_lossy(&decoded).to_string()))
}

fn decode_chunked_body(mut input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = String::from_utf8_lossy(&input[..crlf]);
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| format!("无效 chunked 长度：{hex_part}"))?;
        input = &input[crlf + 2..];
        if size == 0 {
            break;
        }
        if input.len() < size {
            out.extend_from_slice(input);
            break;
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size..];
        if input.starts_with(b"\r\n") {
            input = &input[2..];
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthSnapshot {
    pub status_code: u16,
    pub ok: bool,
    pub explicit_ok_true: bool,
    pub version: Option<String>,
    pub engine: Option<String>,
}

/// 解析 `/api/health` HTTP 响应，提取 `ok`、`version` 与 `engine` 字段。
pub fn parse_health_json(status_code: u16, body: &str) -> Result<HealthSnapshot, String> {
    if !(200..300).contains(&status_code) {
        return Err(format!("/api/health 返回状态码 {status_code}"));
    }
    let json: Value = serde_json::from_str(body)
        .map_err(|err| format!("/api/health JSON 解析失败：{err}"))?;
    let explicit_ok_true =
        status_code == 200 && json.get("ok").and_then(Value::as_bool) == Some(true);
    let ok = json.get("ok").and_then(Value::as_bool).unwrap_or(true);
    let version = json
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let engine = json
        .get("engine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Ok(HealthSnapshot {
        status_code,
        ok,
        explicit_ok_true,
        version,
        engine,
    })
}

fn probe_health(port: u16) -> Result<HealthSnapshot, String> {
    let (status, body) = http_loopback_request("GET", port, HEALTH_PATH, Duration::from_millis(1200))?;
    parse_health_json(status, &body)
}

fn probe_strict_health(port: u16) -> Result<HealthSnapshot, String> {
    let snapshot = probe_health(port)?;
    if snapshot.status_code != 200 || !snapshot.explicit_ok_true {
        return Err(format!(
            "/api/health 未满足 HTTP 200 且 ok=true（status={}）",
            snapshot.status_code
        ));
    }
    Ok(snapshot)
}

/// 计算指定文件的流式 SHA-256 十六进制摘要（小写 64 位）。
pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path)
        .map_err(|err| format!("打开待校验文件失败：{} ({err})", clean_path_string(path)))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let read_bytes = file
            .read(&mut buf)
            .map_err(|err| format!("读取待校验文件失败：{} ({err})", clean_path_string(path)))?;
        if read_bytes == 0 {
            break;
        }
        hasher.update(&buf[..read_bytes]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn ensure_not_symlink(path: &Path, label: &str) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|err| {
        format!(
            "{label} 不存在或无法读取元数据：{} ({err})",
            clean_path_string(path)
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "安全拦截：{label} 禁止为符号链接（symlink）：{}",
            clean_path_string(path)
        ));
    }
    Ok(meta)
}

fn validate_manifest_fields_for_stem(
    manifest: &PendingUpdateManifest,
    backend_stem: &str,
) -> Result<String, String> {
    let expected_bin = expected_backend_binary_name_for_stem(backend_stem);
    let clean_bin = manifest.binary_name.trim();
    if clean_bin.is_empty()
        || clean_bin.contains(['/', '\\', '\0'])
        || clean_bin == ".."
        || clean_bin != expected_bin
    {
        return Err(format!(
            "热更新清单 binaryName 非法或与当前平台不匹配：{}（期望 {expected_bin}）",
            manifest.binary_name
        ));
    }

    if manifest.version.trim().is_empty() {
        return Err("热更新清单缺少有效 version 字段".to_string());
    }
    if manifest.build_id.trim().is_empty() {
        return Err("热更新清单缺少有效 buildId 字段".to_string());
    }

    let expected_sha = manifest.sha256.trim().to_ascii_lowercase();
    if expected_sha.len() != 64 || !expected_sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("热更新清单 sha256 格式无效：{}", manifest.sha256));
    }
    Ok(expected_sha)
}

#[allow(dead_code)]
fn validate_manifest_fields(manifest: &PendingUpdateManifest) -> Result<String, String> {
    validate_manifest_fields_for_stem(manifest, BACKEND_EXE_STEM)
}

fn copy_candidate_to_private_staging(candidate_path: &Path, staging_path: &Path) -> Result<(), String> {
    let cand_meta = ensure_not_symlink(candidate_path, "待换版二进制")?;
    if !cand_meta.file_type().is_file() || cand_meta.len() == 0 {
        return Err(format!(
            "待换版二进制不是有效非空文件：{}",
            clean_path_string(candidate_path)
        ));
    }
    if let Some(parent) = staging_path.parent() {
        let parent_meta = ensure_not_symlink(parent, "runtime 目录")?;
        if !parent_meta.file_type().is_dir() {
            return Err(format!(
                "runtime 目标路径不是有效目录：{}",
                clean_path_string(parent)
            ));
        }
    }

    remove_file_with_retry(staging_path)?;

    let mut src = fs::File::open(candidate_path).map_err(|err| {
        format!(
            "打开待换版二进制失败：{} ({err})",
            clean_path_string(candidate_path)
        )
    })?;
    let mut dst = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(staging_path)
        .map_err(|err| {
            format!(
                "创建私有暂存文件失败：{} ({err})",
                clean_path_string(staging_path)
            )
        })?;
    if let Err(err) = std::io::copy(&mut src, &mut dst) {
        drop(dst);
        let _ = remove_file_with_retry(staging_path);
        return Err(format!(
            "复制待换版二进制到暂存区失败：{} -> {} ({err})",
            clean_path_string(candidate_path),
            clean_path_string(staging_path)
        ));
    }
    if let Err(err) = dst.sync_all() {
        drop(dst);
        let _ = remove_file_with_retry(staging_path);
        return Err(format!(
            "同步暂存文件到磁盘失败：{} ({err})",
            clean_path_string(staging_path)
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(staging_path, fs::Permissions::from_mode(0o755)) {
            let _ = remove_file_with_retry(staging_path);
            return Err(format!(
                "设置暂存二进制可执行权限失败：{} ({err})",
                clean_path_string(staging_path)
            ));
        }
    }
    Ok(())
}

fn verify_staged_binary_integrity(
    staging_path: &Path,
    manifest: &PendingUpdateManifest,
    expected_sha: &str,
) -> Result<(), String> {
    let meta = ensure_not_symlink(staging_path, "暂存换版二进制")?;
    if !meta.file_type().is_file() || meta.len() == 0 {
        return Err(format!(
            "暂存换版二进制不是有效非空文件：{}",
            clean_path_string(staging_path)
        ));
    }
    if let Some(expected_size) = manifest.size_bytes {
        if meta.len() != expected_size {
            return Err(format!(
                "暂存换版二进制二次复核文件大小不匹配：期望 {expected_size} bytes，实际 {} bytes",
                meta.len()
            ));
        }
    }
    let actual_sha = compute_file_sha256(staging_path)?;
    if actual_sha != expected_sha {
        return Err(format!(
            "暂存换版二进制二次 SHA-256 复核失败（疑似试跑期间被篡改）：期望 {expected_sha}，实际 {actual_sha}"
        ));
    }
    Ok(())
}

/// 按指定后端基础名校验热更新清单与目标二进制文件完整性（禁止符号链接与路径穿越、校验 SHA-256 与文件大小）。
pub fn validate_pending_manifest_for_stem(
    manifest: &PendingUpdateManifest,
    candidate_path: &Path,
    backend_stem: &str,
) -> Result<String, String> {
    let expected_sha = validate_manifest_fields_for_stem(manifest, backend_stem)?;

    let meta = ensure_not_symlink(candidate_path, "待换版二进制")?;
    if !meta.file_type().is_file() || meta.len() == 0 {
        return Err(format!(
            "待换版二进制不是有效非空文件：{}",
            clean_path_string(candidate_path)
        ));
    }
    if let Some(expected_size) = manifest.size_bytes {
        if meta.len() != expected_size {
            return Err(format!(
                "待换版二进制文件大小不匹配：期望 {expected_size} bytes，实际 {} bytes",
                meta.len()
            ));
        }
    }

    let actual_sha = compute_file_sha256(candidate_path)?;
    if actual_sha != expected_sha {
        return Err(format!(
            "待换版二进制 SHA-256 校验失败（可能已被篡改或写入未完成）：期望 {expected_sha}，实际 {actual_sha}"
        ));
    }

    Ok(actual_sha)
}

/// 校验热更新清单与目标二进制文件完整性（禁止符号链接与路径穿越、校验 SHA-256 与文件大小）。
pub fn validate_pending_manifest(
    manifest: &PendingUpdateManifest,
    candidate_path: &Path,
) -> Result<String, String> {
    validate_pending_manifest_for_stem(manifest, candidate_path, BACKEND_EXE_STEM)
}

fn append_file_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

fn is_retryable_fs_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        if matches!(err.raw_os_error(), Some(5 | 32 | 33)) {
            return true;
        }
    }
    false
}

fn remove_file_with_retry(path: &Path) -> Result<(), String> {
    if fs::symlink_metadata(path).is_err() {
        return Ok(());
    }
    for attempt in 0..12 {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) if is_retryable_fs_error(&err) && attempt < 11 => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(err) => {
                return Err(format!(
                    "删除文件失败：{} ({err})",
                    clean_path_string(path)
                ));
            }
        }
    }
    Ok(())
}

fn rename_file_with_retry(from: &Path, to: &Path) -> Result<(), String> {
    for attempt in 0..12 {
        if fs::symlink_metadata(to).is_ok() {
            let _ = remove_file_with_retry(to);
        }
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if is_retryable_fs_error(&err) && attempt < 11 => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(err) => {
                return Err(format!(
                    "原子重命名失败：{} -> {} ({err})",
                    clean_path_string(from),
                    clean_path_string(to)
                ));
            }
        }
    }
    Err(format!(
        "原子重命名重试耗尽：{} -> {}",
        clean_path_string(from),
        clean_path_string(to)
    ))
}

fn is_port_listening(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok()
}

fn ensure_port_free(port: u16) -> Result<(), String> {
    if is_port_listening(port) || TcpListener::bind((LOOPBACK_HOST, port)).is_err() {
        return Err(format!("端口 {LOOPBACK_HOST}:{port} 已被占用"));
    }
    Ok(())
}

fn wait_port_released(port: u16, timeout: Duration, had_owned_child: bool) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let not_listening = !is_port_listening(port);
        let bind_ok = TcpListener::bind((LOOPBACK_HOST, port)).is_ok();
        if not_listening && (bind_ok || had_owned_child) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "旧版主服务端口 {LOOPBACK_HOST}:{port} 在 {} 秒内未释放",
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn read_log_tail(log_path: &Path, max_chars: usize) -> String {
    let Ok(text) = fs::read_to_string(log_path) else {
        return String::new();
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let char_count = trimmed.chars().count();
    if char_count <= max_chars {
        return trimmed.to_string();
    }
    trimmed
        .chars()
        .skip(char_count.saturating_sub(max_chars))
        .collect()
}

fn terminate_and_drain_child(mut child: JobChild) {
    let _ = child.terminate();
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if child.is_drained().unwrap_or(true) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

struct UpdatingFlagGuard<'a>(&'a AtomicBool);

impl Drop for UpdatingFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn fetch_programs(port: u16, base_url: &str) -> Result<(bool, Vec<ProgramItem>), String> {
    let (status, body) =
        http_loopback_request("GET", port, PROGRAMS_PATH, Duration::from_millis(1500))?;
    if status == 404 {
        return Ok((false, Vec::new()));
    }
    if !(200..300).contains(&status) {
        return Err(format!("/api/programs 返回状态码 {status}"));
    }
    let items = parse_programs_json(&body, base_url)?;
    Ok((true, items))
}

fn url_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
type TestCommandHook = Arc<dyn Fn(&Path, u16, bool) -> Command + Send + Sync>;
#[cfg(test)]
type TestTerminateHook = Arc<dyn Fn(u16) + Send + Sync>;

/// 根据状态快照生成托盘只读热更新状态文案（零业务逻辑）。
pub fn format_hot_update_tray_label(st: &SupervisorStatus) -> String {
    match st.hot_update_state.as_str() {
        "checking" => "热更新状态：检查更新包中…".to_string(),
        "trial" => match st.hot_update_version.as_deref() {
            Some(ver) => format!("热更新状态：安全试跑 v{ver}…"),
            None => "热更新状态：安全试跑验证中…".to_string(),
        },
        "swapping" => "热更新状态：原子换版重启中…".to_string(),
        "applied" => match (st.hot_update_version.as_deref(), st.hot_update_build_id.as_deref()) {
            (Some(ver), Some(bid)) => format!("热更新状态：已切至 v{ver} ({bid})"),
            (Some(ver), None) => format!("热更新状态：已切至 v{ver}"),
            _ => "热更新状态：换版成功".to_string(),
        },
        "failed" => "热更新状态：换版失败（已回滚，详见 last-error.txt）".to_string(),
        _ => "热更新状态：待命（监听 updates/）".to_string(),
    }
}

/// 构造开发态 Bun 后端启动命令：`src/Serve.js` 传 `--data <dir> --port <port>`，旧版 `src/Main.ts` 传 `serve --data <dir> --port <port>`。
pub fn build_dev_bun_command(
    bun_bin: &str,
    repo_root: &Path,
    entry_path: &Path,
    data_dir: &str,
    port: u16,
    is_serve_js: bool,
) -> Command {
    let mut cmd = Command::new(bun_bin);
    let entry_str = clean_path_string(entry_path);
    let port_str = port.to_string();
    if is_serve_js {
        cmd.args([&entry_str, "--data", data_dir, "--port", &port_str]);
    } else {
        cmd.args([&entry_str, "serve", "--data", data_dir, "--port", &port_str]);
    }
    cmd.current_dir(repo_root);
    cmd
}

/// 构造编译态后端二进制启动命令：`*-server(.exe) serve --data <dir> --port <port>`。
pub fn build_binary_backend_command(
    bin_path: &Path,
    exe_dir: &str,
    data_dir: &str,
    port: u16,
) -> Command {
    let mut cmd = Command::new(bin_path);
    cmd.args(["serve", "--data", data_dir, "--port", &port.to_string()]);
    cmd.current_dir(exe_dir);
    cmd
}

/// 主服务进程监督器：拉起并守护 `jimubots-server.exe` / `jimubotsS8-server.exe` / 开发态 `bun src/Serve.js`，
/// 并执行基于 `<dataDir>/updates/` 的安全试跑、原子换版、自动回滚与托盘/界面状态同步。
pub struct BackendSupervisor {
    config: ShellConfig,
    backend_target: Mutex<BackendTarget>,
    child: Mutex<Option<JobChild>>,
    status: Mutex<SupervisorStatus>,
    stopping: AtomicBool,
    updating: AtomicBool,
    hot_update_lock: Mutex<()>,
    on_programs_changed: Box<dyn Fn(Vec<ProgramItem>) + Send + Sync>,
    on_status_changed: Box<dyn Fn(SupervisorStatus) + Send + Sync>,
    #[cfg(test)]
    test_command_hook: Option<TestCommandHook>,
    #[cfg(test)]
    test_terminate_hook: Option<TestTerminateHook>,
}

impl BackendSupervisor {
    /// 创建并启动后台监督线程（立即返回，不阻塞桌面主窗口弹出）。
    pub fn start(
        config: ShellConfig,
        on_programs_changed: Box<dyn Fn(Vec<ProgramItem>) + Send + Sync>,
        on_status_changed: Box<dyn Fn(SupervisorStatus) + Send + Sync>,
    ) -> Arc<Self> {
        let sup = Self::new_without_thread(config, on_programs_changed, on_status_changed);
        let bg = Arc::clone(&sup);
        std::thread::Builder::new()
            .name("jimubots-supervisor".to_string())
            .spawn(move || bg.watch_loop())
            .expect("spawn jimubots supervisor thread");
        sup
    }

    fn new_without_thread(
        config: ShellConfig,
        on_programs_changed: Box<dyn Fn(Vec<ProgramItem>) + Send + Sync>,
        on_status_changed: Box<dyn Fn(SupervisorStatus) + Send + Sync>,
    ) -> Arc<Self> {
        let base_url = format!("http://{LOOPBACK_HOST}:{}", config.port);
        let initial_target = config.backend_target.clone();
        let initial_status = SupervisorStatus {
            shell_version: SHELL_VERSION.to_string(),
            state: "starting".to_string(),
            port: config.port,
            base_url,
            launch_mode: initial_target.launch_mode().to_string(),
            backend_path: initial_target.display_path(),
            backend_pid: None,
            managed_by_shell: false,
            health_ok: false,
            backend_version: None,
            backend_engine: None,
            programs_available: false,
            programs: Vec::new(),
            hot_update_state: "idle".to_string(),
            hot_update_message: None,
            hot_update_version: None,
            hot_update_build_id: None,
            hot_update_applied_seq: 0,
            last_error: None,
            paths: config.paths.clone(),
        };

        Arc::new(Self {
            config,
            backend_target: Mutex::new(initial_target),
            child: Mutex::new(None),
            status: Mutex::new(initial_status),
            stopping: AtomicBool::new(false),
            updating: AtomicBool::new(false),
            hot_update_lock: Mutex::new(()),
            on_programs_changed,
            on_status_changed,
            #[cfg(test)]
            test_command_hook: None,
            #[cfg(test)]
            test_terminate_hook: None,
        })
    }

    /// 返回当前线程安全的状态快照。
    pub fn snapshot(&self) -> SupervisorStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .expect("supervisor status mutex poisoned")
    }

    /// 生成供系统托盘只读菜单项展示的简短热更新状态文本（零业务逻辑）。
    pub fn hot_update_tray_label(&self) -> String {
        let st = self.snapshot();
        format_hot_update_tray_label(&st)
    }

    /// 立即探测一次健康与 `/api/programs` 并返回最新快照。
    pub fn refresh_now(&self) -> SupervisorStatus {
        let port = self.effective_port();
        self.poll_once(port);
        self.snapshot()
    }

    /// 检查 `<dataDir>/updates/pending.json`，若存在则先复制至私有暂存区、校验 SHA-256、
    /// 对已校验暂存文件执行 30189 端口试跑、换版前二次复核 SHA-256、原子换版及失败回滚（全程拒绝符号链接）。
    /// 返回 `Ok(true)` 表示本次成功完成热更新换版，`Ok(false)` 表示当前无待处理更新。
    pub fn check_hot_update_now(&self) -> Result<bool, String> {
        if self.stopping.load(Ordering::SeqCst) {
            return Err("壳子正在退出中".to_string());
        }

        let updates_dir = &self.config.updates_dir_path;
        match fs::symlink_metadata(updates_dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    let msg = format!(
                        "安全拦截：热更新目录 updates/ 禁止为符号链接（symlink）：{}",
                        clean_path_string(updates_dir)
                    );
                    self.set_hot_update_status(
                        "failed",
                        Some(msg.clone()),
                        None,
                        None,
                        Some(msg.clone()),
                    );
                    return Err(msg);
                }
                if !meta.file_type().is_dir() {
                    return Ok(false);
                }
            }
            Err(_) => return Ok(false),
        }

        let pending_path = updates_dir.join(PENDING_MANIFEST_FILE);
        let pending_meta = match fs::symlink_metadata(&pending_path) {
            Ok(meta) => meta,
            Err(_) => return Ok(false),
        };

        let _lock = self
            .hot_update_lock
            .lock()
            .map_err(|_| "热更新锁异常".to_string())?;

        if self.stopping.load(Ordering::SeqCst) {
            return Err("壳子正在退出中".to_string());
        }

        let updates_meta_locked = ensure_not_symlink(updates_dir, "热更新目录 updates/")?;
        if !updates_meta_locked.file_type().is_dir() {
            return Ok(false);
        }

        let pending_meta_locked = match fs::symlink_metadata(&pending_path) {
            Ok(meta) => meta,
            Err(_) => return Ok(false),
        };
        let failed_path = updates_dir.join(FAILED_MANIFEST_FILE);
        let last_error_path = updates_dir.join(LAST_ERROR_FILE);
        if pending_meta_locked.file_type().is_symlink() {
            let msg = format!(
                "安全拦截：pending.json 禁止为符号链接（symlink）：{}",
                clean_path_string(&pending_path)
            );
            self.record_hot_update_failure(
                &pending_path,
                &failed_path,
                &last_error_path,
                &msg,
                None,
                None,
            );
            return Err(msg);
        }
        if !pending_meta_locked.file_type().is_file() {
            return Ok(false);
        }
        let _ = pending_meta;

        self.updating.store(true, Ordering::SeqCst);
        let _flag_guard = UpdatingFlagGuard(&self.updating);
        self.execute_pending_hot_update(&pending_path, &failed_path, &last_error_path)
    }

    /// 重启主后端服务：经 Job Object 干净终止整棵子进程树后重新拉起并等待 `/api/health` 就绪。
    pub fn restart_backend(&self) -> Result<SupervisorStatus, String> {
        if self.stopping.load(Ordering::SeqCst) {
            return Err("壳子正在退出中".to_string());
        }
        if self.updating.load(Ordering::SeqCst) {
            return Err("正在执行热更新换版，请稍候".to_string());
        }

        let port = resolve_effective_port_with_default(
            self.config.cli_port,
            &self.config.config_file_path,
            self.config.profile.default_server_port,
        );
        let had_owned = self.terminate_owned_child_and_wait(port);
        let _ = wait_port_released(port, Duration::from_secs(4), had_owned);

        if let Err(err) = self.spawn_backend(port) {
            self.set_error_state(port, err.clone());
            return Err(err);
        }

        let ready_deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < ready_deadline {
            if self.stopping.load(Ordering::SeqCst) {
                break;
            }
            if probe_health(port).map(|h| h.ok).unwrap_or(false) {
                self.poll_once(port);
                return Ok(self.snapshot());
            }
            std::thread::sleep(Duration::from_millis(200));
        }

        self.poll_once(port);
        Ok(self.snapshot())
    }

    /// 向主服务转发重启指定托管外部程序的请求（`POST /api/programs/<name>/restart`）。
    pub fn restart_program(&self, name: &str) -> Result<String, String> {
        let clean_name = name.trim();
        if clean_name.is_empty() {
            return Err("程序名称不能为空".to_string());
        }
        let port = self.effective_port();
        let path = format!("/api/programs/{}/restart", url_encode_segment(clean_name));
        let (status, body) = http_loopback_request("POST", port, &path, Duration::from_secs(4))?;
        self.poll_once(port);
        if !(200..300).contains(&status) {
            return Err(format!("重启 {clean_name} 失败（HTTP {status}）：{body}"));
        }
        Ok(body)
    }

    /// 彻底停机：先尽力触发托管子进程优雅刷盘退出，再经 Job Object 一次性清零全部子进程树。
    pub fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let port = self.effective_port();
        self.request_graceful_backend_exit(port);
        self.terminate_owned_child_and_wait(port);
        if let Ok(mut guard) = self.status.lock() {
            guard.state = "stopped".to_string();
            guard.backend_pid = None;
            guard.health_ok = false;
        }
    }

    fn request_graceful_backend_exit(&self, port: u16) {
        let has_alive_child = self
            .child
            .lock()
            .ok()
            .and_then(|mut guard| {
                guard
                    .as_mut()
                    .map(|child| matches!(child.try_wait(), Ok(None)))
            })
            .unwrap_or(false);
        if !has_alive_child {
            return;
        }
        let _ = http_loopback_request(
            "POST",
            port,
            "/api/admin/shutdown",
            Duration::from_millis(400),
        );
        let deadline = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < deadline {
            if self.has_owned_child_exited() {
                break;
            }
            std::thread::sleep(Duration::from_millis(60));
        }
    }

    fn effective_port(&self) -> u16 {
        self.status
            .lock()
            .map(|s| s.port)
            .unwrap_or(self.config.port)
    }

    fn current_backend_target(&self) -> BackendTarget {
        self.backend_target
            .lock()
            .map(|t| t.clone())
            .unwrap_or_else(|_| self.config.backend_target.clone())
    }

    fn set_backend_target(&self, next: BackendTarget) {
        if let Ok(mut guard) = self.backend_target.lock() {
            *guard = next.clone();
        }
        if let Ok(mut st) = self.status.lock() {
            st.launch_mode = next.launch_mode().to_string();
            st.backend_path = next.display_path();
        }
    }

    fn legacy_root_binary_path(&self) -> Option<PathBuf> {
        let exe_dir = PathBuf::from(&self.config.paths.exe_dir);
        if self.config.runtime_dir_path == exe_dir.join("runtime") {
            Some(exe_dir.join(self.config.profile.backend_binary_name()))
        } else {
            None
        }
    }

    fn target_binary_path(&self) -> PathBuf {
        self.config
            .runtime_dir_path
            .join(self.config.profile.backend_binary_name())
    }

    fn set_hot_update_status(
        &self,
        state: &str,
        message: Option<String>,
        version: Option<String>,
        build_id: Option<String>,
        last_error: Option<String>,
    ) {
        let updated = {
            let Ok(mut st) = self.status.lock() else {
                return;
            };
            st.hot_update_state = state.to_string();
            st.hot_update_message = message;
            if state == "applied" {
                st.hot_update_applied_seq = st.hot_update_applied_seq.saturating_add(1);
            }
            if version.is_some() {
                st.hot_update_version = version;
            }
            if build_id.is_some() {
                st.hot_update_build_id = build_id;
            }
            if last_error.is_some() {
                st.last_error = last_error;
            }
            st.clone()
        };
        (self.on_status_changed)(updated);
    }

    fn record_hot_update_failure(
        &self,
        pending_path: &Path,
        failed_path: &Path,
        last_error_path: &Path,
        reason: &str,
        version: Option<String>,
        build_id: Option<String>,
    ) {
        let updates_is_symlink = fs::symlink_metadata(&self.config.updates_dir_path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        if !updates_is_symlink {
            let _ = fs::create_dir_all(&self.config.updates_dir_path);
            let stamp_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let ver_label = version.as_deref().unwrap_or("unknown");
            let build_label = build_id.as_deref().unwrap_or("unknown");
            let report = format!(
                "time_unix={stamp_secs}\nversion={ver_label}\nbuild_id={build_label}\nerror={reason}\n"
            );
            if fs::symlink_metadata(last_error_path)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                let _ = remove_file_with_retry(last_error_path);
            }
            let _ = fs::write(last_error_path, report);
            if let Ok(meta) = fs::symlink_metadata(pending_path) {
                if meta.file_type().is_symlink() {
                    let _ = remove_file_with_retry(pending_path);
                } else if meta.file_type().is_file() {
                    let _ = rename_file_with_retry(pending_path, failed_path);
                }
            }
        }
        self.set_hot_update_status(
            "failed",
            Some(reason.to_string()),
            version,
            build_id,
            Some(reason.to_string()),
        );
    }

    fn execute_pending_hot_update(
        &self,
        pending_path: &Path,
        failed_path: &Path,
        last_error_path: &Path,
    ) -> Result<bool, String> {
        self.set_hot_update_status(
            "checking",
            Some("检测到热更新清单，正在复制至私有暂存区并校验 SHA-256…".to_string()),
            None,
            None,
            None,
        );

        if let Err(err) = ensure_not_symlink(&self.config.updates_dir_path, "热更新目录 updates/") {
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, None, None);
            return Err(err);
        }
        let pending_meta = match ensure_not_symlink(pending_path, "pending.json") {
            Ok(meta) if meta.file_type().is_file() => meta,
            Ok(_) => {
                let msg = format!(
                    "pending.json 不是有效常规文件：{}",
                    clean_path_string(pending_path)
                );
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, None, None);
                return Err(msg);
            }
            Err(err) => {
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, None, None);
                return Err(err);
            }
        };
        let _ = pending_meta;

        let raw_json = match fs::read_to_string(pending_path) {
            Ok(text) => text,
            Err(err) => {
                let msg = format!("读取 pending.json 失败：{err}");
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, None, None);
                return Err(msg);
            }
        };

        let manifest: PendingUpdateManifest = match serde_json::from_str(&raw_json) {
            Ok(parsed) => parsed,
            Err(err) => {
                let msg = format!("解析 pending.json 失败：{err}");
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, None, None);
                return Err(msg);
            }
        };

        let ver = Some(manifest.version.clone());
        let bid = Some(manifest.build_id.clone());
        if let Err(err) =
            validate_manifest_fields_for_stem(&manifest, &self.config.profile.backend_exe_stem)
        {
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
            return Err(err);
        }

        let candidate_path = self.config.updates_dir_path.join(manifest.binary_name.trim());
        if let Err(err) = ensure_not_symlink(&candidate_path, "待换版二进制") {
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
            return Err(err);
        }

        let target_path = self.target_binary_path();
        let legacy_root_path = self.legacy_root_binary_path();
        let prev_path = append_file_suffix(&target_path, ".prev");
        let staging_path = append_file_suffix(&target_path, ".staging");

        if let Some(parent) = target_path.parent() {
            if let Err(err) = fs::create_dir_all(parent) {
                let msg = format!("创建目标目录失败：{} ({err})", clean_path_string(parent));
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
                return Err(msg);
            }
        }

        // 1. 消除 ~10s TOCTOU 窗口：先将候选二进制复制到壳子私有 .staging，再基于 .staging 校验 SHA-256。
        if let Err(err) = copy_candidate_to_private_staging(&candidate_path, &staging_path) {
            let _ = remove_file_with_retry(&staging_path);
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
            return Err(err);
        }

        let verified_sha = match validate_pending_manifest_for_stem(
            &manifest,
            &staging_path,
            &self.config.profile.backend_exe_stem,
        ) {
            Ok(sha) => sha,
            Err(err) => {
                let _ = remove_file_with_retry(&staging_path);
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
                return Err(err);
            }
        };

        let effective_port = resolve_effective_port_with_default(
            self.config.cli_port,
            &self.config.config_file_path,
            self.config.profile.default_server_port,
        );
        let trial_port = self.config.trial_port;
        if trial_port == effective_port {
            let _ = remove_file_with_retry(&staging_path);
            let msg = format!("试跑端口 {trial_port} 与主服务端口冲突，拒绝执行热更新");
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
            return Err(msg);
        }

        if let Err(err) = ensure_port_free(trial_port) {
            let _ = remove_file_with_retry(&staging_path);
            let msg = format!("试跑端口不可用：{err}");
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
            return Err(msg);
        }

        self.set_hot_update_status(
            "trial",
            Some(format!(
                "正在 {LOOPBACK_HOST}:{trial_port} 对已校验暂存文件安全试跑 v{} ({})…",
                manifest.version, manifest.build_id
            )),
            ver.clone(),
            bid.clone(),
            None,
        );

        let trial_log_path = self.config.data_dir_path.join("logs").join("shell-trial.log");
        // 2. 严格针对已校验的私有 .staging 文件执行试跑，绝不再次触碰 updates/ 候选文件。
        let trial_result = self.run_trial_verification(&staging_path, trial_port, &trial_log_path);
        if let Err(err) = trial_result {
            let _ = remove_file_with_retry(&staging_path);
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
            return Err(err);
        }

        // 3. 试跑通过后先对 .staging 执行一次 SHA-256 复核（若试跑期间被篡改则无需停服即中止）。
        if let Err(err) = verify_staged_binary_integrity(&staging_path, &manifest, &verified_sha) {
            let _ = remove_file_with_retry(&staging_path);
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
            return Err(err);
        }

        self.set_hot_update_status(
            "swapping",
            Some(format!(
                "试跑通过，正在原子替换并重启主服务至 v{}…",
                manifest.version
            )),
            ver.clone(),
            bid.clone(),
            None,
        );

        // 先停止旧版托管主服务并等待其进程树与端口释放，再做原子备份与替换。
        let had_owned = self.terminate_owned_child_and_wait(effective_port);
        let release_wait = if had_owned {
            Duration::from_secs(5)
        } else {
            Duration::from_millis(300)
        };
        if let Err(err) = wait_port_released(effective_port, release_wait, had_owned) {
            let _ = remove_file_with_retry(&staging_path);
            if had_owned {
                let _ = self.spawn_backend(effective_port);
            }
            let msg = format!("停止旧版主服务失败，已中止换版：{err}");
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
            return Err(msg);
        }

        // 4. 紧邻最终换版 rename 前再次复核 .staging SHA-256，彻底闭合停服窗口。
        if let Err(err) = verify_staged_binary_integrity(&staging_path, &manifest, &verified_sha) {
            let _ = remove_file_with_retry(&staging_path);
            if had_owned {
                let _ = self.spawn_backend(effective_port);
            }
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &err, ver, bid);
            return Err(err);
        }

        let prev_target = self.current_backend_target();
        let mut had_prev = target_path.is_file();
        let mut migrated_from_legacy_root = false;
        if had_prev {
            if let Err(err) = rename_file_with_retry(&target_path, &prev_path) {
                let _ = remove_file_with_retry(&staging_path);
                let _ = self.spawn_backend(effective_port);
                let msg = format!("备份旧版主服务为 .prev 失败（可能仍被占用），已恢复：{err}");
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
                return Err(msg);
            }
        } else if let Some(ref legacy_path) = legacy_root_path.as_ref().filter(|p| p.is_file()) {
            // 老平铺布局首次热更新迁移到 runtime/：先将根目录旧 exe 备份到 runtime/*.prev 以保障可回滚。
            if let Err(err) = rename_file_with_retry(legacy_path, &prev_path) {
                let _ = remove_file_with_retry(&staging_path);
                let _ = self.spawn_backend(effective_port);
                let msg = format!("迁移根目录旧版主服务为 runtime/.prev 失败：{err}");
                self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
                return Err(msg);
            }
            had_prev = true;
            migrated_from_legacy_root = true;
        }

        if let Err(err) = rename_file_with_retry(&staging_path, &target_path) {
            let _ = remove_file_with_retry(&staging_path);
            if had_prev {
                let restore_dest = if migrated_from_legacy_root {
                    legacy_root_path.as_deref().unwrap_or(&target_path)
                } else {
                    &target_path
                };
                let _ = rename_file_with_retry(&prev_path, restore_dest);
            }
            self.set_backend_target(prev_target);
            let _ = self.spawn_backend(effective_port);
            let msg = format!("原子替换主服务文件失败，已回滚旧版：{err}");
            self.record_hot_update_failure(pending_path, failed_path, last_error_path, &msg, ver, bid);
            return Err(msg);
        }

        self.set_backend_target(BackendTarget::Binary(target_path.clone()));
        let launch_res = self.spawn_backend(effective_port).and_then(|()| {
            self.wait_backend_ready_strict(effective_port, HOT_UPDATE_READY_TIMEOUT)
        });

        match launch_res {
            Ok(()) => {
                if let Some(ref legacy_path) = legacy_root_path {
                    if legacy_path.is_file() {
                        let _ = remove_file_with_retry(legacy_path);
                    }
                }
                let _ = remove_file_with_retry(pending_path);
                let _ = remove_file_with_retry(&candidate_path);
                let _ = remove_file_with_retry(last_error_path);
                self.poll_once(effective_port);
                self.set_hot_update_status(
                    "applied",
                    Some(format!(
                        "热更新成功：v{} ({})",
                        manifest.version, manifest.build_id
                    )),
                    ver,
                    bid,
                    None,
                );
                Ok(true)
            }
            Err(err) => {
                // 新主服务启动或 10 秒就绪探活失败：立即终止、删坏包、从 .prev 自动回滚并重启旧版。
                let new_owned = self.terminate_owned_child_and_wait(effective_port);
                let _ = wait_port_released(effective_port, Duration::from_secs(4), new_owned);
                let _ = remove_file_with_retry(&target_path);
                let rollback_note = if had_prev {
                    let restore_dest = if migrated_from_legacy_root {
                        legacy_root_path.as_deref().unwrap_or(&target_path)
                    } else {
                        target_path.as_path()
                    };
                    match rename_file_with_retry(&prev_path, restore_dest) {
                        Ok(()) => {
                            self.set_backend_target(BackendTarget::Binary(restore_dest.to_path_buf()));
                            "已自动从 .prev 回滚并恢复旧版"
                        }
                        Err(rb_err) => {
                            self.set_backend_target(prev_target);
                            let msg = format!("新主服务启动失败（{err}），且回滚 .prev 失败：{rb_err}");
                            self.record_hot_update_failure(
                                pending_path,
                                failed_path,
                                last_error_path,
                                &msg,
                                ver,
                                bid,
                            );
                            return Err(msg);
                        }
                    }
                } else {
                    self.set_backend_target(prev_target);
                    "已移除异常新包并恢复原启动模式"
                };

                let respawn_note = match self.spawn_backend(effective_port) {
                    Ok(()) => {
                        let _ = self.wait_backend_ready_strict(effective_port, Duration::from_secs(6));
                        self.poll_once(effective_port);
                        "旧版已重新上线"
                    }
                    Err(respawn_err) => {
                        let msg = format!(
                            "新主服务启动失败（{err}），{rollback_note}，但拉起旧版失败：{respawn_err}"
                        );
                        self.record_hot_update_failure(
                            pending_path,
                            failed_path,
                            last_error_path,
                            &msg,
                            ver,
                            bid,
                        );
                        return Err(msg);
                    }
                };

                let full_err = format!("新版主服务 10 秒内未能就绪（{err}）；{rollback_note}，{respawn_note}");
                self.record_hot_update_failure(
                    pending_path,
                    failed_path,
                    last_error_path,
                    &full_err,
                    ver,
                    bid,
                );
                Err(full_err)
            }
        }
    }

    fn run_trial_verification(
        &self,
        candidate_path: &Path,
        trial_port: u16,
        trial_log_path: &Path,
    ) -> Result<(), String> {
        // 防生成双份 jimubotsData：试跑前先确保显式 --data 目标目录存在，CWD 固定在 exe_dir。
        let _ = fs::create_dir_all(&self.config.data_dir_path);
        let mut command = self.build_trial_command(candidate_path, trial_port);
        eprintln!(
            "[jimubots-shell] trial cmd={} cwd={} --data {} --port {}",
            clean_path_string(candidate_path),
            self.config.paths.exe_dir,
            self.config.paths.data_dir,
            trial_port
        );
        if let Some(logs_dir) = trial_log_path.parent() {
            let _ = fs::create_dir_all(logs_dir);
        }
        let log_file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(trial_log_path)
            .map_err(|err| format!("无法打开试跑日志文件：{} ({err})", clean_path_string(trial_log_path)))?;
        let stderr_file = log_file
            .try_clone()
            .map_err(|err| format!("无法复用试跑日志句柄：{err}"))?;

        apply_no_window_flag(&mut command);
        command
            .env("JIMUBOTS_SUPERVISED", "1")
            .env("JIMUBOTS_TRIAL", "1")
            .env("TEMP", &self.config.paths.tmp_dir)
            .env("TMP", &self.config.paths.tmp_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(stderr_file));

        let mut trial_child = JobChild::spawn(&mut command)
            .map_err(|err| format!("安全试跑拉起失败：{err}"))?;

        let deadline = Instant::now() + HOT_UPDATE_TRIAL_TIMEOUT;
        let mut passed = false;
        let mut last_probe_err = String::from("试跑尚未返回健康响应");
        let mut early_exit_msg: Option<String> = None;

        while Instant::now() < deadline {
            if self.stopping.load(Ordering::SeqCst) {
                early_exit_msg = Some("壳子正在退出，中止安全试跑".to_string());
                break;
            }
            match probe_strict_health(trial_port) {
                Ok(_) => {
                    passed = true;
                    break;
                }
                Err(err) => {
                    last_probe_err = err;
                }
            }
            match trial_child.try_wait() {
                Ok(Some(status)) => {
                    early_exit_msg = Some(format!("试跑进程提前退出（{status}）"));
                    break;
                }
                Ok(None) => {}
                Err(err) => {
                    early_exit_msg = Some(format!("查询试跑进程状态失败：{err}"));
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }

        terminate_and_drain_child(trial_child);
        #[cfg(test)]
        if let Some(ref hook) = self.test_terminate_hook {
            hook(trial_port);
        }
        let _ = wait_port_released(trial_port, Duration::from_secs(3), true);

        if passed {
            return Ok(());
        }

        let tail = read_log_tail(trial_log_path, 400);
        let tail_suffix = if tail.is_empty() {
            String::new()
        } else {
            format!("；试跑日志尾部：{tail}")
        };
        if let Some(exited) = early_exit_msg {
            return Err(format!("安全试跑失败：{exited}{tail_suffix}"));
        }
        Err(format!(
            "安全试跑在 {} 秒内未通过 /api/health（{last_probe_err}）{tail_suffix}",
            HOT_UPDATE_TRIAL_TIMEOUT.as_secs()
        ))
    }

    fn build_trial_command(&self, candidate_path: &Path, trial_port: u16) -> Command {
        #[cfg(test)]
        if let Some(ref hook) = self.test_command_hook {
            return hook(candidate_path, trial_port, true);
        }
        let mut cmd = Command::new(candidate_path);
        cmd.args([
            "serve",
            "--data",
            &self.config.paths.data_dir,
            "--host",
            LOOPBACK_HOST,
            "--port",
            &trial_port.to_string(),
        ]);
        cmd.current_dir(&self.config.paths.exe_dir);
        cmd
    }

    fn wait_backend_ready_strict(&self, port: u16, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut last_err = String::from("主服务尚未响应 /api/health");
        while Instant::now() < deadline {
            if self.stopping.load(Ordering::SeqCst) {
                return Err("壳子正在退出".to_string());
            }
            match probe_strict_health(port) {
                Ok(_) => return Ok(()),
                Err(err) => last_err = err,
            }
            if self.has_owned_child_exited() {
                return Err("新版主服务进程在就绪前提前退出".to_string());
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        Err(last_err)
    }

    fn watch_loop(self: Arc<Self>) {
        let port = self.config.port;
        let mut backoff = Duration::from_millis(800);
        let mut last_programs_sig = String::new();
        let mut last_update_check = Instant::now();

        // 若启动前 updates/ 已有待应用热更新，优先安全试跑并换版后再正式拉起主服务。
        let _ = self.check_hot_update_now();

        // 若启动时本机回环尚未运行主服务，立即静默拉起。
        if probe_health(port).is_err() {
            if let Err(err) = self.spawn_backend(port) {
                self.set_error_state(port, err);
            }
        }

        // 启动初期高频轮询 `/api/health` 等待就绪（最长约 12 秒），之后进入平稳守护周期。
        let startup_deadline = Instant::now() + Duration::from_secs(12);
        while !self.stopping.load(Ordering::SeqCst) {
            if self.updating.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(200));
                continue;
            }

            if last_update_check.elapsed() >= HOT_UPDATE_SCAN_INTERVAL {
                last_update_check = Instant::now();
                let _ = self.check_hot_update_now();
            }

            let current_port = resolve_effective_port_with_default(
                self.config.cli_port,
                &self.config.config_file_path,
                self.config.profile.default_server_port,
            );
            let snapshot = self.poll_once(current_port);
            let prog_sig = serde_json::to_string(&snapshot.programs).unwrap_or_default();
            if prog_sig != last_programs_sig {
                last_programs_sig = prog_sig;
                (self.on_programs_changed)(snapshot.programs.clone());
            }

            if snapshot.health_ok {
                backoff = Duration::from_millis(800);
                std::thread::sleep(Duration::from_millis(2200));
                continue;
            }

            // 检查自有子进程是否意外退出；若已退出且未停机则按退避策略自动拉起。
            let child_exited = self.has_owned_child_exited();
            if child_exited && Instant::now() >= startup_deadline && !self.updating.load(Ordering::SeqCst) {
                if let Err(err) = self.spawn_backend(current_port) {
                    self.set_error_state(current_port, err);
                }
                std::thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_secs(8));
                continue;
            }

            let wait_step = if Instant::now() < startup_deadline {
                Duration::from_millis(300)
            } else {
                Duration::from_millis(1800)
            };
            std::thread::sleep(wait_step);
        }
    }

    fn has_owned_child_exited(&self) -> bool {
        let Ok(mut guard) = self.child.lock() else {
            return false;
        };
        let Some(ref mut child) = *guard else {
            return true;
        };
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => {
                *guard = None;
                true
            }
            Ok(None) => false,
        }
    }

    fn terminate_owned_child_and_wait(&self, port: u16) -> bool {
        let taken = self.child.lock().ok().and_then(|mut g| g.take());
        let Some(child) = taken else {
            return false;
        };
        terminate_and_drain_child(child);
        #[cfg(test)]
        if let Some(ref hook) = self.test_terminate_hook {
            hook(port);
        }
        #[cfg(not(test))]
        let _ = port;
        true
    }

    fn spawn_backend(&self, port: u16) -> Result<(), String> {
        // 防产生双份 jimubotsData：拉起后端前先建好唯一 data_dir，显式传绝对 --data 且锁定 CWD=exe_dir。
        fs::create_dir_all(&self.config.data_dir_path).map_err(|err| {
            format!(
                "创建唯一数据目录失败：{} ({err})",
                self.config.paths.data_dir
            )
        })?;

        let target = self.current_backend_target();
        let mut command = match &target {
            BackendTarget::Binary(bin_path) => {
                eprintln!(
                    "[jimubots-shell] spawn backend binary={} cwd={} --data {} --port {}",
                    clean_path_string(bin_path),
                    self.config.paths.exe_dir,
                    self.config.paths.data_dir,
                    port
                );
                #[cfg(test)]
                if let Some(ref hook) = self.test_command_hook {
                    hook(bin_path, port, false)
                } else {
                    build_binary_backend_command(
                        bin_path,
                        &self.config.paths.exe_dir,
                        &self.config.paths.data_dir,
                        port,
                    )
                }
                #[cfg(not(test))]
                {
                    build_binary_backend_command(
                        bin_path,
                        &self.config.paths.exe_dir,
                        &self.config.paths.data_dir,
                        port,
                    )
                }
            }
            BackendTarget::DevBun {
                bun_bin,
                repo_root,
                entry_ts,
            } => {
                let is_serve_js = entry_ts
                    .file_name()
                    .is_some_and(|name| name == OsStr::new("Serve.js"));
                eprintln!(
                    "[jimubots-shell] spawn backend dev-bun={} entry={} cwd={} --data {} --port {}",
                    bun_bin,
                    clean_path_string(entry_ts),
                    clean_path_string(repo_root),
                    self.config.paths.data_dir,
                    port
                );
                #[cfg(test)]
                if let Some(ref hook) = self.test_command_hook {
                    hook(entry_ts, port, false)
                } else {
                    build_dev_bun_command(
                        bun_bin,
                        repo_root,
                        entry_ts,
                        &self.config.paths.data_dir,
                        port,
                        is_serve_js,
                    )
                }
                #[cfg(not(test))]
                {
                    build_dev_bun_command(
                        bun_bin,
                        repo_root,
                        entry_ts,
                        &self.config.paths.data_dir,
                        port,
                        is_serve_js,
                    )
                }
            }
            BackendTarget::Missing(reason) => return Err(reason.clone()),
        };

        if let Some(logs_dir) = self.config.log_file_path.parent() {
            let _ = fs::create_dir_all(logs_dir);
        }
        let mut log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.config.log_file_path)
            .map_err(|err| format!("无法打开后端日志文件：{} ({err})", self.config.paths.log_file))?;
        let args_summary = match &target {
            BackendTarget::DevBun { entry_ts, .. }
                if entry_ts
                    .file_name()
                    .is_some_and(|name| name == OsStr::new("Serve.js")) =>
            {
                format!(
                    "[--data {} --port {}]",
                    self.config.paths.data_dir, port
                )
            }
            _ => format!(
                "[serve --data {} --port {}]",
                self.config.paths.data_dir, port
            ),
        };
        let _ = writeln!(
            log_file,
            "[jimubots-shell] spawn mode={} target={} cwd={} args={args_summary}",
            target.launch_mode(),
            target.display_path(),
            self.config.paths.exe_dir,
        );
        let stderr_file = log_file
            .try_clone()
            .map_err(|err| format!("无法复用日志文件句柄：{err}"))?;

        apply_no_window_flag(&mut command);
        command
            .env("JIMUBOTS_SUPERVISED", "1")
            .env("TEMP", &self.config.paths.tmp_dir)
            .env("TMP", &self.config.paths.tmp_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(stderr_file));

        let spawned = JobChild::spawn(&mut command)?;
        let pid = spawned.pid();
        if let Ok(mut guard) = self.child.lock() {
            *guard = Some(spawned);
        }
        if let Ok(mut st) = self.status.lock() {
            st.state = "starting".to_string();
            st.port = port;
            st.base_url = format!("http://{LOOPBACK_HOST}:{port}");
            st.launch_mode = target.launch_mode().to_string();
            st.backend_path = target.display_path();
            st.backend_pid = Some(pid);
            st.managed_by_shell = true;
            st.last_error = None;
        }
        Ok(())
    }

    fn set_error_state(&self, port: u16, err: String) {
        let updated = {
            let Ok(mut st) = self.status.lock() else {
                return;
            };
            st.state = "error".to_string();
            st.port = port;
            st.base_url = format!("http://{LOOPBACK_HOST}:{port}");
            st.health_ok = false;
            st.last_error = Some(err);
            st.clone()
        };
        (self.on_status_changed)(updated);
    }

    fn poll_once(&self, port: u16) -> SupervisorStatus {
        let base_url = format!("http://{LOOPBACK_HOST}:{port}");
        let health_res = probe_health(port);
        let active_target = self.current_backend_target();
        let (owned_pid, managed_by_shell) = self
            .child
            .lock()
            .ok()
            .and_then(|mut g| {
                if let Some(ref mut c) = *g {
                    if matches!(c.try_wait(), Ok(None)) {
                        return Some((Some(c.pid()), true));
                    }
                }
                None
            })
            .unwrap_or((None, false));

        let (health_ok, backend_version, backend_engine, programs_available, programs, state, last_error) =
            match health_res {
                Ok(h) => {
                    let (prog_ok, progs) = match fetch_programs(port, &base_url) {
                        Ok(res) => res,
                        Err(_) => (false, Vec::new()),
                    };
                    let state_str = if h.ok { "ready" } else { "degraded" }.to_string();
                    (h.ok, h.version, h.engine, prog_ok, progs, state_str, None)
                }
                Err(err) => {
                    let state_str = if owned_pid.is_some() {
                        "starting".to_string()
                    } else if matches!(active_target, BackendTarget::Missing(_)) {
                        "missing".to_string()
                    } else {
                        "offline".to_string()
                    };
                    let err_msg = if owned_pid.is_some() { None } else { Some(err) };
                    (false, None, None, false, Vec::new(), state_str, err_msg)
                }
            };

        let snapshot = {
            let mut st = self.status.lock().expect("supervisor status mutex");
            st.port = port;
            st.base_url = base_url;
            st.launch_mode = active_target.launch_mode().to_string();
            st.backend_path = active_target.display_path();
            st.backend_pid = owned_pid;
            st.managed_by_shell = managed_by_shell;
            st.health_ok = health_ok;
            st.backend_version = backend_version;
            st.backend_engine = backend_engine;
            st.programs_available = programs_available;
            st.programs = programs;
            st.state = state;
            if st.last_error.is_none() || health_ok {
                st.last_error = last_error;
            }
            st.clone()
        };

        (self.on_status_changed)(snapshot.clone());
        snapshot
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "jimubots-shell-test-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("create temp test dir");
        base
    }

    #[test]
    fn parse_cli_args_handles_data_port_tray_and_rejects_traversal() {
        let args = vec![
            "--data".to_string(),
            "customData".to_string(),
            "--port=30188".to_string(),
            "--tray".to_string(),
        ];
        let parsed = parse_cli_args(&args).expect("valid args");
        assert_eq!(parsed.data_dir, Some(PathBuf::from("customData")));
        assert_eq!(parsed.port, Some(30188));
        assert!(parsed.tray_only);

        let bad_traversal = vec!["--data".to_string(), "../escape".to_string()];
        assert!(parse_cli_args(&bad_traversal).is_err());

        let bad_port = vec!["--port".to_string(), "0".to_string()];
        assert!(parse_cli_args(&bad_port).is_err());
    }

    #[test]
    fn resolve_data_dir_respects_priority_and_rejects_parent_dir() {
        let tmp_root = temp_test_dir("resolve-data-cross-platform");
        let exe_dir = tmp_root.join("portable-win");
        let cwd = tmp_root.join("cwd");
        fs::create_dir_all(&exe_dir).expect("create exe dir");
        fs::create_dir_all(&cwd).expect("create cwd");

        // 1. CLI --data 优先
        let d1 = resolve_data_dir(Some(Path::new("myData")), Some("envData"), &exe_dir, &cwd)
            .expect("cli data");
        assert_eq!(d1, cwd.join("myData"));

        // 2. 其次环境变量
        let d2 = resolve_data_dir(None, Some("envData"), &exe_dir, &cwd).expect("env data");
        assert_eq!(d2, cwd.join("envData"));

        // 3. Windows 可写 exe_dir 默认同级 jimubotsData，且 runtime 保持 exe_dir/runtime（100% 向后兼容）
        let win_resolved = resolve_data_dir_for(&DataDirProbe {
            cli_data: None,
            env_data: None,
            exe_dir: &exe_dir,
            cwd: &cwd,
            os: HostOs::Windows,
            home: Some(Path::new("C:/Users/example")),
            xdg_data_home: None,
            local_app_data: Some(Path::new("C:/Users/example/AppData/Local")),
            appimage: false,
            dev_candidates: &[],
            is_writable_dir: &|_| true,
        })
        .expect("windows portable sibling");
        assert_eq!(win_resolved.data_dir, exe_dir.join("jimubotsData"));
        assert_eq!(win_resolved.runtime_dir, exe_dir.join("runtime"));
        assert_eq!(win_resolved.source, DataDirSource::PortableSibling);

        // 4. 拦截目录穿越
        assert!(resolve_data_dir(Some(Path::new("a/../b")), None, &exe_dir, &cwd).is_err());

        // 5. macOS `.app` 只读/AppTranslocation 回退 ~/Library/Application Support/JimuBots/jimubotsData，
        //    热更新 runtime_dir 自动回退至 <data_dir>/runtime（绝不写签名包内部）
        let mac_home = tmp_root.join("mac-home");
        let translocated_exe = tmp_root
            .join("AppTranslocation")
            .join("ABCD")
            .join("d")
            .join("JimuBots.app")
            .join("Contents")
            .join("MacOS");
        let mac_resolved = resolve_data_dir_for(&DataDirProbe {
            cli_data: None,
            env_data: None,
            exe_dir: &translocated_exe,
            cwd: &cwd,
            os: HostOs::MacOs,
            home: Some(&mac_home),
            xdg_data_home: None,
            local_app_data: None,
            appimage: false,
            dev_candidates: &[],
            is_writable_dir: &|_| false,
        })
        .expect("macos app support fallback");
        let expected_mac_data = mac_home
            .join("Library")
            .join("Application Support")
            .join("JimuBots")
            .join("jimubotsData");
        assert_eq!(mac_resolved.data_dir, expected_mac_data);
        assert_eq!(mac_resolved.runtime_dir, expected_mac_data.join("runtime"));
        assert_eq!(mac_resolved.source, DataDirSource::MacAppSupport);

        // 6. Linux AppImage / 只读 exe_dir 优先回退 $XDG_DATA_HOME/jimubots，否则 ~/.local/share/jimubots，
        //    且热更新 runtime_dir 自动回退至 <data_dir>/runtime
        let linux_home = tmp_root.join("linux-home");
        let linux_xdg = tmp_root.join("linux-xdg-data");
        let appimage_exe = tmp_root.join("mount-appimage").join("usr").join("bin");
        let linux_xdg_resolved = resolve_data_dir_for(&DataDirProbe {
            cli_data: None,
            env_data: None,
            exe_dir: &appimage_exe,
            cwd: &cwd,
            os: HostOs::Linux,
            home: Some(&linux_home),
            xdg_data_home: Some(&linux_xdg),
            local_app_data: None,
            appimage: true,
            dev_candidates: &[],
            is_writable_dir: &|_| true,
        })
        .expect("linux xdg fallback");
        assert_eq!(linux_xdg_resolved.data_dir, linux_xdg.join("jimubots"));
        assert_eq!(
            linux_xdg_resolved.runtime_dir,
            linux_xdg.join("jimubots").join("runtime")
        );
        assert_eq!(linux_xdg_resolved.source, DataDirSource::LinuxXdg);

        let linux_home_resolved = resolve_data_dir_for(&DataDirProbe {
            cli_data: None,
            env_data: None,
            exe_dir: &appimage_exe,
            cwd: &cwd,
            os: HostOs::Linux,
            home: Some(&linux_home),
            xdg_data_home: None,
            local_app_data: None,
            appimage: false,
            dev_candidates: &[],
            is_writable_dir: &|_| false,
        })
        .expect("linux home share fallback");
        let expected_linux_share = linux_home.join(".local").join("share").join("jimubots");
        assert_eq!(linux_home_resolved.data_dir, expected_linux_share);
        assert_eq!(
            linux_home_resolved.runtime_dir,
            expected_linux_share.join("runtime")
        );

        // 7. 仅 debug 构建通过显式 dev_candidates 探测开发数据目录（零硬编码目录名）
        #[cfg(debug_assertions)]
        {
            let dev_data = tmp_root.join("custom-dev-data");
            fs::create_dir_all(&dev_data).expect("create dev data");
            fs::write(dev_data.join("config.yaml"), "server:\n  port: 30186\n")
                .expect("write dev cfg");
            let dev_resolved = resolve_data_dir_for(&DataDirProbe {
                cli_data: None,
                env_data: None,
                exe_dir: &exe_dir,
                cwd: &cwd,
                os: HostOs::Windows,
                home: None,
                xdg_data_home: None,
                local_app_data: None,
                appimage: false,
                dev_candidates: std::slice::from_ref(&dev_data),
                is_writable_dir: &|_| true,
            })
            .expect("debug dev candidate probe");
            assert_eq!(dev_resolved.data_dir, dev_data);
            assert_eq!(dev_resolved.source, DataDirSource::DevProbe);
        }

        // 8. discover_backend_target_with_runtime 优先热更新 <data_dir>/runtime 内的后端二进制
        let custom_rt = tmp_root.join("user-data").join("runtime");
        fs::create_dir_all(&custom_rt).expect("create custom runtime");
        let custom_bin = custom_rt.join(expected_backend_binary_name());
        fs::write(&custom_bin, b"updated-backend").expect("write custom backend");
        assert_eq!(
            discover_backend_target_with_runtime(&appimage_exe, &cwd, Some(&custom_rt)),
            BackendTarget::Binary(custom_bin)
        );

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn parse_port_from_config_yaml_handles_comments_quotes_and_overrides() {
        let yaml = "\u{feff}# 注释\r\nserver:\r\n  host: 127.0.0.1\r\n  port: \"30189\" # 行尾注释\r\nports:\r\n  memory: 30187\r\n";
        assert_eq!(parse_port_from_config_yaml(yaml), Some(30189));

        let inline_yaml = "server: { host: 127.0.0.1, port: 30187 }\n";
        assert_eq!(parse_port_from_config_yaml(inline_yaml), Some(30187));

        let temp_dir = temp_test_dir("cfg-port");
        let cfg_path = temp_dir.join("config.yaml");
        fs::write(&cfg_path, "server:\n  port: 30188\n").expect("write config.yaml");

        assert_eq!(resolve_effective_port(None, &cfg_path), 30188);
        assert_eq!(resolve_effective_port(Some(30185), &cfg_path), 30185);
        assert_eq!(
            resolve_effective_port(None, &temp_dir.join("missing.yaml")),
            DEFAULT_SERVER_PORT
        );
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn parse_shell_control_port_from_config_yaml_supports_override_and_fallbacks() {
        assert_eq!(DEFAULT_SHELL_CONTROL_PORT, 30185);

        let yaml = "\u{feff}server:\r\n  port: 30186\r\nports:\r\n  shell: \"30195\" # 控制端口\r\n  server: 30186\r\n";
        assert_eq!(parse_shell_control_port_from_config_yaml(yaml), Some(30195));

        let inline_yaml = "ports: { shell: 30199, memory: 30187 }\n";
        assert_eq!(parse_shell_control_port_from_config_yaml(inline_yaml), Some(30199));

        // 嵌套在其他段内的 ports 不得污染顶层 ports.shell 解析
        let nested_yaml = "providers:\n  magpie:\n    ports:\n      shell: 9999\nserver:\n  port: 30186\n";
        assert_eq!(parse_shell_control_port_from_config_yaml(nested_yaml), None);

        // 非法或 0 端口返回 None
        assert_eq!(
            parse_shell_control_port_from_config_yaml("ports:\n  shell: 0\n"),
            None
        );
        assert_eq!(
            parse_shell_control_port_from_config_yaml("ports:\n  shell: invalid\n"),
            None
        );

        let temp_dir = temp_test_dir("cfg-shell-port");
        let cfg_path = temp_dir.join("config.yaml");
        fs::write(&cfg_path, "ports:\n  shell: 30191\n").expect("write config.yaml");
        assert_eq!(resolve_shell_control_port(&cfg_path), 30191);
        assert_eq!(
            resolve_shell_control_port(&temp_dir.join("missing.yaml")),
            DEFAULT_SHELL_CONTROL_PORT
        );
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn window_mode_dispatch_covers_detachable_embedded_and_external() {
        assert_eq!(resolve_window_mode(Some("detachable")), WindowMode::Detachable);
        assert_eq!(resolve_window_mode(Some("DETACHABLE")), WindowMode::Detachable);
        assert_eq!(resolve_window_mode(Some("embedded")), WindowMode::Embedded);
        assert_eq!(resolve_window_mode(Some("browser")), WindowMode::External);
        assert_eq!(resolve_window_mode(Some("external")), WindowMode::External);
        assert_eq!(resolve_window_mode(None), WindowMode::Detachable);

        assert_eq!(
            dispatch_window_mode(WindowMode::Detachable),
            ProgramDispatchAction::OpenDetachedWindow
        );
        assert_eq!(
            dispatch_window_mode(WindowMode::Embedded),
            ProgramDispatchAction::FocusMainEmbedded
        );
        assert_eq!(
            dispatch_window_mode(WindowMode::External),
            ProgramDispatchAction::OpenStandaloneWindow
        );
    }

    #[test]
    fn program_window_label_is_deterministic_valid_and_collision_free() {
        let l1 = build_program_window_label("workbench");
        let l2 = build_program_window_label("workbench");
        let l3 = build_program_window_label("积木AI工作台");
        let l4 = build_program_window_label("积木记忆服务");

        assert_eq!(l1, l2);
        assert_ne!(l1, "main");
        assert_ne!(l3, l4);
        for label in [&l1, &l3, &l4] {
            assert!(label.starts_with("prog-"));
            assert!(label
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'));
        }
    }

    #[test]
    fn validate_loopback_url_enforces_local_only() {
        assert!(validate_loopback_url("http://127.0.0.1:30184/").is_ok());
        assert!(validate_loopback_url("http://localhost:30186/#/tasks").is_ok());
        assert!(validate_loopback_url("http://[::1]:30184/").is_ok());

        assert!(validate_loopback_url("https://example.com/").is_err());
        assert!(validate_loopback_url("http://192.168.1.10:30184/").is_err());
        assert!(validate_loopback_url("javascript:alert(1)").is_err());
        assert!(validate_loopback_url("http://user@127.0.0.1:30184/").is_err());
    }

    #[test]
    fn parse_programs_json_supports_detachable_workbench_and_relative_ui() {
        let json = r#"{
            "programs": [
                {
                    "name": "workbench",
                    "title": "积木AI工作台（清单版）",
                    "state": "ready",
                    "window_mode": "detachable",
                    "url": "http://127.0.0.1:30184/",
                    "port": 30184
                },
                {
                    "name": "memory",
                    "title": "记忆服务",
                    "state": "ready",
                    "windowMode": "embedded",
                    "ui": "/programs/memory/"
                }
            ]
        }"#;
        let list = parse_programs_json(json, "http://127.0.0.1:30186").expect("parse programs");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].state, "ready");
        assert_eq!(list[0].window_mode, WindowMode::Detachable);
        assert_eq!(list[0].url.as_deref(), Some("http://127.0.0.1:30184/"));
        assert_eq!(list[1].window_mode, WindowMode::Embedded);
        assert_eq!(
            list[1].url.as_deref(),
            Some("http://127.0.0.1:30186/programs/memory/")
        );
    }

    #[test]
    fn parse_programs_json_reads_status_and_state_and_dual_mode_fields() {
        let json = r#"{
            "programs": [
                {
                    "name": "frpc",
                    "title": "FRPC 内网穿透",
                    "status": "running",
                    "mode": "managed",
                    "controllable": true,
                    "windowMode": "detachable",
                    "url": "http://127.0.0.1:7400/"
                },
                {
                    "name": "aobb-console",
                    "title": "AOBB 控制台",
                    "status": "unhealthy",
                    "mode": "external_probe",
                    "windowMode": "external",
                    "url": "http://127.0.0.1:30098/"
                },
                {
                    "name": "legacy",
                    "title": "兼容旧字段",
                    "state": "stopped",
                    "url": "http://127.0.0.1:30184/"
                }
            ]
        }"#;
        let list = parse_programs_json(json, "http://127.0.0.1:30186").expect("parse programs");
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].state, "running");
        assert_eq!(list[0].mode, "managed");
        assert!(list[0].controllable);

        assert_eq!(list[1].state, "unhealthy");
        assert_eq!(list[1].mode, "external_probe");
        assert!(!list[1].controllable);
        assert_eq!(list[1].window_mode, WindowMode::External);

        assert_eq!(list[2].state, "stopped");
        assert_eq!(list[2].mode, "managed");
        assert!(list[2].controllable);
    }

    #[test]
    fn discover_backend_target_prefers_runtime_over_root_and_reports_both_missing() {
        let temp_dir = temp_test_dir("backend-discovery");
        // TEMP 位于仓内 cache/tmp 时，构建 >7 层隔离深度以确保缺失态测试不会向上穿透命中仓库自身的 src/Main.ts
        let isolated_root = temp_dir
            .join("l1")
            .join("l2")
            .join("l3")
            .join("l4")
            .join("l5")
            .join("l6")
            .join("l7")
            .join("l8");
        let exe_dir = isolated_root.join("dist");
        let runtime_dir = exe_dir.join("runtime");
        let isolated_cwd = isolated_root.join("isolated");
        let src_dir = isolated_root.join("src");
        fs::create_dir_all(&exe_dir).expect("mkdir dist");
        fs::create_dir_all(&isolated_cwd).expect("mkdir isolated");

        // 1. 既无 runtime 也无根目录二进制且无 src/Main.ts 时，Missing 错误必须同时列出两处探测路径
        let exe_name = expected_backend_binary_name();
        let expected_runtime_bin = runtime_dir.join(&exe_name);
        let expected_root_bin = exe_dir.join(&exe_name);
        match discover_backend_target(&exe_dir, &isolated_cwd) {
            BackendTarget::Missing(reason) => {
                assert!(reason.contains("runtime"), "Missing must mention runtime path: {reason}");
                assert!(
                    reason.contains(&clean_path_string(&expected_runtime_bin)),
                    "Missing must list runtime probed path: {reason}"
                );
                assert!(
                    reason.contains(&clean_path_string(&expected_root_bin)),
                    "Missing must list root probed path: {reason}"
                );
            }
            other => panic!("expected Missing target, got {other:?}"),
        }

        // 2. 存在开发态 src/Main.ts 但无二进制时回退 DevBun
        fs::create_dir_all(&src_dir).expect("mkdir src");
        fs::write(src_dir.join("Main.ts"), "// dev").expect("write Main.ts");
        let dev = discover_backend_target(&exe_dir, &isolated_root);
        assert!(matches!(dev, BackendTarget::DevBun { .. }));

        // 3. 兼容回退：根目录存在 jimubots-server(.exe) 时优先于 DevBun
        fs::write(&expected_root_bin, b"legacy-root-stub").expect("write root binary stub");
        let legacy = discover_backend_target(&exe_dir, &isolated_root);
        assert_eq!(legacy, BackendTarget::Binary(expected_root_bin.clone()));

        // 4. 新布局优先：runtime/jimubots-server(.exe) 存在时优先级最高，覆盖根目录旧版与 DevBun
        fs::create_dir_all(&runtime_dir).expect("mkdir runtime");
        fs::write(&expected_runtime_bin, b"runtime-stub").expect("write runtime binary stub");
        let runtime = discover_backend_target(&exe_dir, &isolated_root);
        assert_eq!(runtime, BackendTarget::Binary(expected_runtime_bin));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn discover_bun_executable_falls_back_to_node_modules_bun_bin() {
        let temp_dir = temp_test_dir("bun-discovery");
        let npm_global_dir = temp_dir.join("npm-global");
        let bun_bin_dir = npm_global_dir.join("node_modules").join("bun").join("bin");
        fs::create_dir_all(&bun_bin_dir).expect("mkdir bun bin");

        // 模拟 Windows npm 全局目录仅提供 bun.cmd，真实可执行位于 node_modules/bun/bin/bun(.exe)
        fs::write(npm_global_dir.join("bun.cmd"), "@echo off\r\n").expect("write bun.cmd");
        let real_bun = bun_bin_dir.join(format!("bun{}", std::env::consts::EXE_SUFFIX));
        fs::write(&real_bun, b"bun-binary").expect("write real bun");

        let joined_path = std::env::join_paths([&npm_global_dir]).expect("join PATH");
        let found = discover_bun_executable_from_paths(Some(joined_path.as_os_str()), &[], None);
        assert_eq!(found, clean_path_string(&real_bun));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    struct MockPortEntry {
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    struct MockPortRegistry {
        ports: Mutex<std::collections::HashMap<u16, MockPortEntry>>,
    }

    impl MockPortRegistry {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                ports: Mutex::new(std::collections::HashMap::new()),
            })
        }

        fn reserve_free_port() -> u16 {
            let listener = TcpListener::bind((LOOPBACK_HOST, 0)).expect("bind ephemeral port");
            listener.local_addr().expect("local addr").port()
        }

        fn start_http(&self, port: u16, status_line: &'static str, body: String) {
            self.stop_http(port);
            let listener = TcpListener::bind((LOOPBACK_HOST, port)).expect("bind mock http port");
            listener.set_nonblocking(true).expect("set nonblocking");
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let handle = std::thread::spawn(move || {
                while !stop_flag.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                            let mut buf = [0u8; 1024];
                            let _ = stream.read(&mut buf);
                            let response = format!(
                                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = stream.write_all(response.as_bytes());
                            let _ = stream.flush();
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            });
            if let Ok(mut map) = self.ports.lock() {
                map.insert(
                    port,
                    MockPortEntry {
                        stop,
                        handle: Some(handle),
                    },
                );
            }
        }

        fn stop_http(&self, port: u16) {
            let entry = self.ports.lock().ok().and_then(|mut map| map.remove(&port));
            if let Some(mut item) = entry {
                item.stop.store(true, Ordering::Release);
                if let Some(handle) = item.handle.take() {
                    let _ = handle.join();
                }
            }
        }

        fn stop_all(&self) {
            let keys: Vec<u16> = self
                .ports
                .lock()
                .map(|m| m.keys().copied().collect())
                .unwrap_or_default();
            for port in keys {
                self.stop_http(port);
            }
        }
    }

    impl Drop for MockPortRegistry {
        fn drop(&mut self) {
            self.stop_all();
        }
    }

    fn dummy_child_command(should_crash: bool) -> Command {
        #[cfg(windows)]
        {
            let mut cmd = Command::new("cmd.exe");
            if should_crash {
                cmd.args(["/d", "/c", "exit 1"]);
            } else {
                cmd.args(["/d", "/c", "ping -n 15 127.0.0.1 >nul"]);
            }
            cmd
        }
        #[cfg(not(windows))]
        {
            let mut cmd = Command::new("/bin/sh");
            if should_crash {
                cmd.args(["-c", "exit 1"]);
            } else {
                cmd.args(["-c", "sleep 15"]);
            }
            cmd
        }
    }

    fn make_test_supervisor(
        root: &Path,
        main_port: u16,
        trial_port: u16,
        cmd_hook: Option<TestCommandHook>,
        term_hook: Option<TestTerminateHook>,
    ) -> Arc<BackendSupervisor> {
        let exe_dir = root.join("dist");
        let runtime_dir = exe_dir.join("runtime");
        let data_dir = root.join("jimubotsData");
        let updates_dir = data_dir.join(UPDATES_DIR_NAME);
        let cache_dir = data_dir.join("cache");
        let webview2_dir = cache_dir.join("webview2");
        let tmp_dir = cache_dir.join("tmp");
        let xdg_dir = cache_dir.join("xdg");
        let logs_dir = data_dir.join("logs");
        for dir in [
            &exe_dir,
            &runtime_dir,
            &data_dir,
            &updates_dir,
            &webview2_dir,
            &tmp_dir,
            &xdg_dir,
            &logs_dir,
        ] {
            fs::create_dir_all(dir).expect("mkdir test layout");
        }
        let target_bin = runtime_dir.join(expected_backend_binary_name());
        let config_path = data_dir.join(CONFIG_FILE_NAME);
        fs::write(&config_path, format!("server:\n  host: 127.0.0.1\n  port: {main_port}\n"))
            .expect("write test config.yaml");

        let paths = PortablePaths {
            exe_dir: clean_path_string(&exe_dir),
            data_dir: clean_path_string(&data_dir),
            updates_dir: clean_path_string(&updates_dir),
            config_path: clean_path_string(&config_path),
            webview2_dir: clean_path_string(&webview2_dir),
            tmp_dir: clean_path_string(&tmp_dir),
            xdg_cache_dir: clean_path_string(&xdg_dir),
            xdg_data_dir: clean_path_string(&xdg_dir),
            xdg_config_dir: clean_path_string(&xdg_dir),
            log_file: clean_path_string(&logs_dir.join("shell-backend.log")),
            zero_c_drive_verified: true,
            zero_c_drive_warnings: Vec::new(),
        };
        let cfg = ShellConfig {
            profile: ShellProfile::legacy(),
            paths,
            data_dir_path: data_dir,
            runtime_dir_path: runtime_dir,
            updates_dir_path: updates_dir,
            config_file_path: config_path,
            webview2_dir_path: webview2_dir,
            log_file_path: logs_dir.join("shell-backend.log"),
            cli_port: Some(main_port),
            port: main_port,
            control_port: DEFAULT_SHELL_CONTROL_PORT,
            trial_port,
            tray_only: true,
            backend_target: BackendTarget::Binary(target_bin),
        };

        let sup = BackendSupervisor::new_without_thread(cfg, Box::new(|_| {}), Box::new(|_| {}));
        // 通过内部可变场注入测试子进程与端口清理钩子
        let mut sup = sup;
        let inner = Arc::get_mut(&mut sup).expect("unique supervisor arc");
        inner.test_command_hook = cmd_hook;
        inner.test_terminate_hook = term_hook;
        sup
    }

    fn write_pending_update(updates_dir: &Path, payload: &[u8], override_sha: Option<&str>, build_id: &str) {
        let bin_name = expected_backend_binary_name();
        let bin_path = updates_dir.join(&bin_name);
        fs::write(&bin_path, payload).expect("write candidate binary");
        let sha = match override_sha {
            Some(s) => s.to_string(),
            None => compute_file_sha256(&bin_path).expect("sha256"),
        };
        let manifest = PendingUpdateManifest {
            binary_name: bin_name,
            sha256: sha,
            version: "0.8.1".to_string(),
            build_id: build_id.to_string(),
            size_bytes: Some(payload.len() as u64),
            created_at: Some("2026-11-24T13:30:00Z".to_string()),
        };
        let json = serde_json::to_string_pretty(&manifest).expect("serialize manifest");
        fs::write(updates_dir.join(PENDING_MANIFEST_FILE), json).expect("write pending.json");
    }

    #[test]
    fn probe_strict_health_requires_http_200_and_ok_true() {
        let registry = MockPortRegistry::new();

        let p_ok = MockPortRegistry::reserve_free_port();
        registry.start_http(p_ok, "200 OK", r#"{"ok":true,"version":"0.8.1"}"#.to_string());
        assert!(probe_strict_health(p_ok).is_ok());

        let p_false = MockPortRegistry::reserve_free_port();
        registry.start_http(p_false, "200 OK", r#"{"ok":false}"#.to_string());
        assert!(probe_strict_health(p_false).is_err());

        let p_missing_ok = MockPortRegistry::reserve_free_port();
        registry.start_http(p_missing_ok, "200 OK", r#"{"version":"0.8.1"}"#.to_string());
        assert!(probe_strict_health(p_missing_ok).is_err());

        let p_500 = MockPortRegistry::reserve_free_port();
        registry.start_http(p_500, "500 Internal Server Error", r#"{"ok":true}"#.to_string());
        assert!(probe_strict_health(p_500).is_err());

        registry.stop_all();
    }

    #[test]
    fn hot_update_sha256_passes_and_blocks_tampered_or_traversal_manifest() {
        let root = temp_test_dir("hot-sha256");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let sup = make_test_supervisor(&root, main_port, trial_port, None, None);
        let updates_dir = &sup.config.updates_dir_path;

        // 1. 合法二进制与 SHA-256 校验通过
        let payload = b"JIMUBOTS_SERVER_V081_CLEAN_PAYLOAD";
        let bin_path = updates_dir.join(expected_backend_binary_name());
        fs::write(&bin_path, payload).expect("write clean payload");
        let sha = compute_file_sha256(&bin_path).expect("compute sha");
        let valid_manifest = PendingUpdateManifest {
            binary_name: expected_backend_binary_name(),
            sha256: sha.clone(),
            version: "0.8.1".to_string(),
            build_id: "build-ok-1".to_string(),
            size_bytes: Some(payload.len() as u64),
            created_at: None,
        };
        assert_eq!(validate_pending_manifest(&valid_manifest, &bin_path).expect("valid"), sha);

        // 2. 目录穿越 binaryName 必须拦截
        let mut traversal_manifest = valid_manifest.clone();
        traversal_manifest.binary_name = "../evil.exe".to_string();
        assert!(validate_pending_manifest(&traversal_manifest, &bin_path).is_err());

        // 3. 篡改文件字节后，check_hot_update_now 必须拦截并落盘 last-error.txt + 重命名 failed.json 防死循环
        write_pending_update(updates_dir, b"ORIGINAL_BYTES", None, "build-tamper-1");
        fs::write(&bin_path, b"TAMPERED_BYTES").expect("tamper binary");

        let err = sup.check_hot_update_now().expect_err("tamper must be rejected");
        assert!(err.contains("SHA-256") || err.contains("大小"), "unexpected err: {err}");
        assert!(!updates_dir.join(PENDING_MANIFEST_FILE).exists(), "pending.json 必须被移走");
        assert!(updates_dir.join(FAILED_MANIFEST_FILE).is_file(), "必须生成 failed.json 标记防死循环");
        let last_err = fs::read_to_string(updates_dir.join(LAST_ERROR_FILE)).expect("read last-error.txt");
        assert!(last_err.contains("build-tamper-1"));

        // 二次检查直接无动作返回 Ok(false)，绝不死循环重试
        assert_eq!(sup.check_hot_update_now().expect("no retry loop"), false);

        sup.shutdown();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hot_update_trial_failure_keeps_old_running_and_marks_failed() {
        let root = temp_test_dir("hot-trial-fail");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let registry = MockPortRegistry::new();

        let reg_cmd = Arc::clone(&registry);
        let cmd_hook: TestCommandHook = Arc::new(move |_path, port, is_trial| {
            if is_trial {
                // 试跑进程立刻崩溃退出，不启动 30189 健康接口
                dummy_child_command(true)
            } else {
                reg_cmd.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.0"}"#.to_string());
                dummy_child_command(false)
            }
        });
        let reg_term = Arc::clone(&registry);
        let term_hook: TestTerminateHook = Arc::new(move |port| {
            reg_term.stop_http(port);
        });

        let sup = make_test_supervisor(&root, main_port, trial_port, Some(cmd_hook), Some(term_hook));
        let target_path = sup.target_binary_path();
        fs::write(&target_path, b"OLD_SERVER_V080").expect("write old server");
        sup.spawn_backend(main_port).expect("start old backend");
        let old_pid = sup.snapshot().backend_pid.expect("old pid");
        assert!(probe_strict_health(main_port).is_ok());

        write_pending_update(&sup.config.updates_dir_path, b"BROKEN_TRIAL_V081", None, "build-trial-fail");

        let err = sup.check_hot_update_now().expect_err("trial failure must abort swap");
        assert!(err.contains("安全试跑失败"), "unexpected err: {err}");
        // 旧版主服务进程完全不受影响且磁盘二进制未被替换
        assert_eq!(sup.snapshot().backend_pid, Some(old_pid));
        assert!(probe_strict_health(main_port).is_ok());
        assert_eq!(fs::read(&target_path).expect("old binary intact"), b"OLD_SERVER_V080");
        assert!(!append_file_suffix(&target_path, ".prev").exists());
        assert!(!sup.config.updates_dir_path.join(PENDING_MANIFEST_FILE).exists());
        assert!(sup.config.updates_dir_path.join(FAILED_MANIFEST_FILE).is_file());
        assert!(sup.config.updates_dir_path.join(LAST_ERROR_FILE).is_file());
        assert_eq!(sup.snapshot().hot_update_state, "failed");
        assert_eq!(sup.snapshot().hot_update_applied_seq, 0);

        // 防死循环：再次调用直接返回 Ok(false)
        assert_eq!(sup.check_hot_update_now().expect("no retry"), false);

        sup.shutdown();
        registry.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hot_update_trial_success_swaps_atomically_and_updates_status() {
        let root = temp_test_dir("hot-swap-ok");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let registry = MockPortRegistry::new();

        let reg_cmd = Arc::clone(&registry);
        let cmd_hook: TestCommandHook = Arc::new(move |bin_path, port, is_trial| {
            let content = fs::read(bin_path).unwrap_or_default();
            let ver = if content == b"NEW_SERVER_V081" { "0.8.1" } else { "0.8.0" };
            let body = format!(r#"{{"ok":true,"version":"{ver}","engine":"fastify"}}"#);
            let _ = is_trial;
            reg_cmd.start_http(port, "200 OK", body);
            dummy_child_command(false)
        });
        let reg_term = Arc::clone(&registry);
        let term_hook: TestTerminateHook = Arc::new(move |port| {
            reg_term.stop_http(port);
        });

        let sup = make_test_supervisor(&root, main_port, trial_port, Some(cmd_hook), Some(term_hook));
        let target_path = sup.target_binary_path();
        fs::write(&target_path, b"OLD_SERVER_V080").expect("write old server");
        sup.spawn_backend(main_port).expect("spawn old backend");
        assert_eq!(
            probe_strict_health(main_port).expect("old healthy").version.as_deref(),
            Some("0.8.0")
        );

        write_pending_update(&sup.config.updates_dir_path, b"NEW_SERVER_V081", None, "build-ok-081");

        let swapped = sup.check_hot_update_now().expect("hot update succeeds");
        assert!(swapped, "必须返回 Ok(true)");

        // 校验旧版原子备份为 .prev，新版已原子落位且已拉起提供 v0.8.1 健康响应
        assert_eq!(fs::read(&target_path).expect("new server file"), b"NEW_SERVER_V081");
        assert_eq!(
            fs::read(append_file_suffix(&target_path, ".prev")).expect(".prev backup"),
            b"OLD_SERVER_V080"
        );
        assert!(!sup.config.updates_dir_path.join(PENDING_MANIFEST_FILE).exists());
        assert!(!sup.config.updates_dir_path.join(expected_backend_binary_name()).exists());
        assert!(!sup.config.updates_dir_path.join(FAILED_MANIFEST_FILE).exists());

        let snap = sup.snapshot();
        assert!(snap.health_ok);
        assert_eq!(snap.backend_version.as_deref(), Some("0.8.1"));
        assert_eq!(snap.hot_update_state, "applied");
        assert_eq!(snap.hot_update_version.as_deref(), Some("0.8.1"));
        assert_eq!(snap.hot_update_build_id.as_deref(), Some("build-ok-081"));
        assert_eq!(snap.hot_update_applied_seq, 1);
        assert_eq!(
            probe_strict_health(main_port).expect("new healthy").version.as_deref(),
            Some("0.8.1")
        );

        sup.shutdown();
        registry.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hot_update_main_start_failure_rolls_back_prev_and_prevents_loop() {
        let root = temp_test_dir("hot-rollback");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let registry = MockPortRegistry::new();

        let reg_cmd = Arc::clone(&registry);
        let cmd_hook: TestCommandHook = Arc::new(move |bin_path, port, is_trial| {
            let content = fs::read(bin_path).unwrap_or_default();
            if is_trial {
                // 试跑阶段通过，模拟主端口启动时才触发配置/端口异常崩溃
                reg_cmd.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.2"}"#.to_string());
                return dummy_child_command(false);
            }
            if content == b"BAD_ON_MAIN_V082" {
                return dummy_child_command(true);
            }
            reg_cmd.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.0"}"#.to_string());
            dummy_child_command(false)
        });
        let reg_term = Arc::clone(&registry);
        let term_hook: TestTerminateHook = Arc::new(move |port| {
            reg_term.stop_http(port);
        });

        let sup = make_test_supervisor(&root, main_port, trial_port, Some(cmd_hook), Some(term_hook));
        let target_path = sup.target_binary_path();
        fs::write(&target_path, b"OLD_SERVER_V080").expect("write old server");
        sup.spawn_backend(main_port).expect("spawn old backend");

        write_pending_update(&sup.config.updates_dir_path, b"BAD_ON_MAIN_V082", None, "build-rb-082");

        let err = sup.check_hot_update_now().expect_err("main start failure must rollback");
        assert!(err.contains("回滚"), "unexpected err: {err}");

        // 校验已自动从 .prev 恢复旧版上线，且写明 last-error.txt 与 failed.json
        assert_eq!(fs::read(&target_path).expect("restored old binary"), b"OLD_SERVER_V080");
        assert_eq!(
            probe_strict_health(main_port).expect("old restored online").version.as_deref(),
            Some("0.8.0")
        );
        assert!(!sup.config.updates_dir_path.join(PENDING_MANIFEST_FILE).exists());
        assert!(sup.config.updates_dir_path.join(FAILED_MANIFEST_FILE).is_file());
        let err_txt = fs::read_to_string(sup.config.updates_dir_path.join(LAST_ERROR_FILE))
            .expect("last-error.txt exists");
        assert!(err_txt.contains("build-rb-082"));
        assert_eq!(sup.snapshot().hot_update_state, "failed");
        assert_eq!(sup.snapshot().hot_update_applied_seq, 0);

        // 防死循环：再次扫描直接跳过
        assert_eq!(sup.check_hot_update_now().expect("no retry loop"), false);

        sup.shutdown();
        registry.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn version_json_parsing_and_shell_version_follow_truth_source() {
        assert_eq!(
            parse_shell_version_from_json(r#"{"appVersion":"0.8.001","shellVersion":"0.8.001"}"#),
            "0.8.001"
        );
        assert_eq!(
            parse_shell_version_from_json("\u{feff}{\n  \"appVersion\": \"0.8.002\",\n  \"shellVersion\": \"v0.8.003\"\n}"),
            "0.8.003"
        );
        assert_eq!(
            parse_shell_version_from_json(r#"{"meta":{"shellVersion":"9.9.9"},"appVersion":"0.8.001"}"#),
            DEFAULT_SHELL_VERSION
        );
        assert_eq!(parse_shell_version_from_json(r#"{"shellVersion":"   "}"#), DEFAULT_SHELL_VERSION);
        assert_eq!(parse_shell_version_from_json("not-json"), DEFAULT_SHELL_VERSION);

        let snapshot_json = include_str!(concat!(env!("OUT_DIR"), "/version_snapshot.json"));
        assert_eq!(SHELL_VERSION, parse_shell_version_from_json(snapshot_json));

        let repo_version_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("version.json");
        if repo_version_path.is_file() {
            let raw = fs::read_to_string(&repo_version_path).expect("read repo version.json");
            assert_eq!(SHELL_VERSION, parse_shell_version_from_json(&raw));
        }
    }

    #[test]
    fn format_window_title_and_parse_health_json_work_consistently() {
        assert_eq!(format_window_title("0.8.001"), "积木AI v0.8.001");
        assert_eq!(format_window_title(" v0.8.002 "), "积木AI v0.8.002");
        assert_eq!(format_window_title(""), format!("积木AI v{SHELL_VERSION}"));

        let parsed = parse_health_json(
            200,
            r#"{"ok":true,"version":"0.8.002","engine":"fastify"}"#,
        )
        .expect("valid health json");
        assert!(parsed.ok);
        assert!(parsed.explicit_ok_true);
        assert_eq!(parsed.version.as_deref(), Some("0.8.002"));
        assert_eq!(parsed.engine.as_deref(), Some("fastify"));

        let empty_ver = parse_health_json(200, r#"{"ok":true,"version":"  "}"#).expect("empty ver");
        assert_eq!(empty_ver.version, None);

        assert!(parse_health_json(503, r#"{"ok":false}"#).is_err());
    }

    #[test]
    fn hot_update_migrates_legacy_root_binary_into_runtime_and_cleans_root() {
        let root = temp_test_dir("hot-migrate-runtime");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let registry = MockPortRegistry::new();

        let reg_cmd = Arc::clone(&registry);
        let cmd_hook: TestCommandHook = Arc::new(move |bin_path, port, _is_trial| {
            let content = fs::read(bin_path).unwrap_or_default();
            let ver = if content == b"NEW_RUNTIME_V082" {
                "0.8.2"
            } else {
                "0.8.0"
            };
            let body = format!(r#"{{"ok":true,"version":"{ver}","engine":"fastify"}}"#);
            reg_cmd.start_http(port, "200 OK", body);
            dummy_child_command(false)
        });
        let reg_term = Arc::clone(&registry);
        let term_hook: TestTerminateHook = Arc::new(move |port| {
            reg_term.stop_http(port);
        });

        let sup = make_test_supervisor(&root, main_port, trial_port, Some(cmd_hook), Some(term_hook));
        let exe_dir = PathBuf::from(&sup.config.paths.exe_dir);
        let runtime_dir = exe_dir.join("runtime");
        let _ = fs::remove_dir_all(&runtime_dir);
        let legacy_root_bin = exe_dir.join(expected_backend_binary_name());
        fs::write(&legacy_root_bin, b"LEGACY_ROOT_V080").expect("write legacy root server");
        sup.set_backend_target(BackendTarget::Binary(legacy_root_bin.clone()));
        sup.spawn_backend(main_port).expect("spawn legacy root backend");

        write_pending_update(
            &sup.config.updates_dir_path,
            b"NEW_RUNTIME_V082",
            None,
            "build-migrate-082",
        );

        let swapped = sup.check_hot_update_now().expect("hot update migration succeeds");
        assert!(swapped);

        let migrated_runtime_bin = runtime_dir.join(expected_backend_binary_name());
        assert_eq!(
            fs::read(&migrated_runtime_bin).expect("runtime server written"),
            b"NEW_RUNTIME_V082"
        );
        assert!(
            !legacy_root_bin.exists(),
            "迁移成功后根目录旧版 server 必须自动清理"
        );
        assert_eq!(
            fs::read(append_file_suffix(&migrated_runtime_bin, ".prev")).expect(".prev preserved in runtime"),
            b"LEGACY_ROOT_V080"
        );
        assert!(!exe_dir.join("runtime").join("jimubotsData").exists());

        sup.shutdown();
        registry.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn macos_app_bundle_discovery_resolves_resources_and_sibling_runtime() {
        assert_eq!(expected_backend_binary_name_for_windows(true), "jimubots-server.exe");
        assert_eq!(expected_backend_binary_name_for_windows(false), "jimubots-server");

        let root = temp_test_dir("macos-bundle-discovery");
        let isolated_root = root.join("l1").join("l2").join("l3").join("l4").join("l5").join("l6").join("l7").join("l8");
        let app_dir = isolated_root.join("JimuBots.app");
        let macos_dir = app_dir.join("Contents").join("MacOS");
        let resources_runtime = app_dir.join("Contents").join("Resources").join("runtime");
        let portable_runtime = isolated_root.join("runtime");
        let portable_data = isolated_root.join("jimubotsData");
        let isolated_cwd = isolated_root.join("cwd");
        for dir in [&macos_dir, &resources_runtime, &portable_runtime, &portable_data, &isolated_cwd] {
            fs::create_dir_all(dir).expect("mkdir macos bundle layout");
        }

        let bundle_dirs = macos_app_bundle_dirs(&macos_dir).expect("detect .app/Contents/MacOS");
        assert_eq!(bundle_dirs.resources_dir, app_dir.join("Contents").join("Resources"));
        assert_eq!(bundle_dirs.bundle_parent, isolated_root);
        assert!(macos_app_bundle_dirs(&isolated_root).is_none());

        // 1. 解析便携 .app 同级 jimubotsData
        let resolved_data = resolve_data_dir(None, None, &macos_dir, &isolated_cwd).expect("resolve bundle data dir");
        assert_eq!(resolved_data, portable_data);

        // 2. 仅 .app 同级 runtime/ 存在后端二进制时自动发现
        let exe_name = expected_backend_binary_name();
        let portable_bin = portable_runtime.join(&exe_name);
        fs::write(&portable_bin, b"portable-server").expect("write portable server");
        assert_eq!(
            discover_backend_target(&macos_dir, &isolated_cwd),
            BackendTarget::Binary(portable_bin)
        );

        // 3. Contents/Resources/runtime/ 存在时优先于 .app 同级 runtime/
        let res_bin = resources_runtime.join(&exe_name);
        fs::write(&res_bin, b"resources-server").expect("write resources server");
        assert_eq!(
            discover_backend_target(&macos_dir, &isolated_cwd),
            BackendTarget::Binary(res_bin)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn seed_config_yaml_from_macos_bundle_resources_and_never_overwrites_existing() {
        let root = temp_test_dir("macos-config-seed");
        let app_dir = root.join("JimuBots.app");
        let macos_dir = app_dir.join("Contents").join("MacOS");
        let resources_runtime = app_dir.join("Contents").join("Resources").join("runtime");
        let app_support_data = root.join("ApplicationSupport").join("JimuBots").join("jimubotsData");
        let app_support_runtime = app_support_data.join("runtime");
        for dir in [&macos_dir, &resources_runtime, &app_support_data, &app_support_runtime] {
            fs::create_dir_all(dir).expect("mkdir macos seed layout");
        }

        let template_path = resources_runtime.join(CONFIG_EXAMPLE_FILE_NAME);
        let template_yaml = "server:\n  host: 127.0.0.1\n  port: 30186\nplugins:\n  - peer-node\n";
        fs::write(&template_path, template_yaml).expect("write bundled config.example.yaml");

        // 1. 首次启动：自动从 Contents/Resources/runtime/config.example.yaml 预置到 dataDir/config.yaml
        let seeded = seed_config_yaml_if_missing(&macos_dir, &app_support_data, &app_support_runtime)
            .expect("seed should succeed");
        assert_eq!(seeded.as_deref(), Some(template_path.as_path()));
        let config_path = app_support_data.join(CONFIG_FILE_NAME);
        assert_eq!(
            fs::read_to_string(&config_path).expect("read seeded config.yaml"),
            template_yaml
        );
        assert_eq!(
            fs::read_to_string(app_support_data.join(CONFIG_EXAMPLE_FILE_NAME)).expect("read seeded example"),
            template_yaml
        );

        // 2. 二次启动：已有用户自定义 config.yaml 时绝不覆盖
        let custom_yaml = "server:\n  port: 30999\nplugins:\n  - custom-plugin\n";
        fs::write(&config_path, custom_yaml).expect("write custom config.yaml");
        let second = seed_config_yaml_if_missing(&macos_dir, &app_support_data, &app_support_runtime)
            .expect("second seed should be no-op");
        assert!(second.is_none(), "existing config.yaml must never be overwritten");
        assert_eq!(
            fs::read_to_string(&config_path).expect("custom config intact"),
            custom_yaml
        );

        // 3. 无模板目录时静默返回 None，不阻断启动
        let empty_exe = root.join("empty_exe");
        let empty_data = root.join("empty_data");
        let empty_runtime = empty_data.join("runtime");
        for dir in [&empty_exe, &empty_data, &empty_runtime] {
            fs::create_dir_all(dir).expect("mkdir empty layout");
        }
        let missing = seed_config_yaml_if_missing(&empty_exe, &empty_data, &empty_runtime)
            .expect("missing template must not fail");
        assert!(missing.is_none());
        assert!(!empty_data.join(CONFIG_FILE_NAME).exists());

        let _ = fs::remove_dir_all(&root);
    }

    fn create_test_dir_symlink_or_junction(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(target, link).is_ok() {
                return true;
            }
            Command::new("cmd.exe")
                .args([
                    "/d",
                    "/c",
                    "mklink",
                    "/J",
                    &clean_path_string(link),
                    &clean_path_string(target),
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        }
    }

    fn create_test_file_symlink_if_permitted(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link).is_ok()
        }
    }

    #[test]
    fn hot_update_rejects_symlinks_for_updates_pending_and_candidate() {
        let root = temp_test_dir("hot-symlink-reject");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let sup = make_test_supervisor(&root, main_port, trial_port, None, None);

        // 1. updates/ 本身为符号链接 / Junction -> check_hot_update_now 必须拦截且绝不跟随写入
        let real_outside_dir = root.join("outside_updates");
        fs::create_dir_all(&real_outside_dir).expect("mkdir outside");
        write_pending_update(&real_outside_dir, b"OUTSIDE_PAYLOAD", None, "build-sym-dir");
        fs::remove_dir_all(&sup.config.updates_dir_path).expect("remove original updates dir");
        assert!(
            create_test_dir_symlink_or_junction(&real_outside_dir, &sup.config.updates_dir_path),
            "create updates dir symlink or NTFS junction"
        );
        assert!(
            fs::symlink_metadata(&sup.config.updates_dir_path)
                .expect("updates lstat")
                .file_type()
                .is_symlink(),
            "updates/ must be detected as symlink/reparse point"
        );
        let dir_err = sup
            .check_hot_update_now()
            .expect_err("symlinked updates/ must be rejected");
        assert!(dir_err.contains("符号链接") || dir_err.contains("symlink"), "unexpected err: {dir_err}");
        assert!(
            !real_outside_dir.join(FAILED_MANIFEST_FILE).exists(),
            "绝不能向符号链接指向的外部目录写入 failed.json"
        );

        // 恢复真实 updates/ 目录以测试 pending.json 与候选二进制文件符号链接
        #[cfg(windows)]
        let _ = fs::remove_dir(&sup.config.updates_dir_path);
        #[cfg(not(windows))]
        let _ = fs::remove_file(&sup.config.updates_dir_path);
        fs::create_dir_all(&sup.config.updates_dir_path).expect("recreate real updates dir");

        let outside_bin = root.join("outside_bin.bin");
        fs::write(&outside_bin, b"OUTSIDE_CLEAN_BIN").expect("write outside bin");
        let outside_sha = compute_file_sha256(&outside_bin).expect("sha");
        let manifest = PendingUpdateManifest {
            binary_name: expected_backend_binary_name(),
            sha256: outside_sha,
            version: "0.8.3".to_string(),
            build_id: "build-sym-file".to_string(),
            size_bytes: Some(b"OUTSIDE_CLEAN_BIN".len() as u64),
            created_at: None,
        };
        let manifest_json = serde_json::to_string_pretty(&manifest).expect("json");
        let outside_manifest = root.join("outside_pending.json");
        fs::write(&outside_manifest, &manifest_json).expect("write outside manifest");

        // 2. pending.json 为符号链接时必须拦截（若当前 OS 账号允许创建文件符号链接）
        let pending_path = sup.config.updates_dir_path.join(PENDING_MANIFEST_FILE);
        if create_test_file_symlink_if_permitted(&outside_manifest, &pending_path) {
            let pending_err = sup
                .check_hot_update_now()
                .expect_err("symlink pending.json must be rejected");
            assert!(pending_err.contains("pending.json") && pending_err.contains("符号链接"));
        }

        // 3. candidate binary 为符号链接时，validate_pending_manifest 与 check_hot_update_now 均必须拦截
        let cand_path = sup.config.updates_dir_path.join(expected_backend_binary_name());
        if create_test_file_symlink_if_permitted(&outside_bin, &cand_path) {
            assert!(
                validate_pending_manifest(&manifest, &cand_path).is_err(),
                "validate_pending_manifest must reject symlinked candidate binary"
            );
            fs::write(&pending_path, &manifest_json).expect("write normal pending.json");
            let cand_err = sup
                .check_hot_update_now()
                .expect_err("symlinked candidate binary must be rejected");
            assert!(cand_err.contains("符号链接") || cand_err.contains("symlink"));
        }

        sup.shutdown();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hot_update_reverify_staging_sha256_before_swap_blocks_tampering_during_trial() {
        let root = temp_test_dir("hot-staging-reverify");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let registry = MockPortRegistry::new();

        let saw_staging_in_trial = Arc::new(AtomicBool::new(false));
        let saw_staging_flag = Arc::clone(&saw_staging_in_trial);
        let reg_cmd = Arc::clone(&registry);
        let cmd_hook: TestCommandHook = Arc::new(move |bin_path, port, is_trial| {
            if is_trial {
                if bin_path.to_string_lossy().ends_with(".staging") {
                    saw_staging_flag.store(true, Ordering::SeqCst);
                }
                // 模拟试跑返回 200 OK 的同时，攻击者在换版前篡改了 .staging 暂存二进制
                fs::write(bin_path, b"TAMPERED_DURING_TRIAL_BYTES").expect("tamper staging file");
                reg_cmd.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.3"}"#.to_string());
                return dummy_child_command(false);
            }
            reg_cmd.start_http(port, "200 OK", r#"{"ok":true,"version":"0.8.0"}"#.to_string());
            dummy_child_command(false)
        });
        let reg_term = Arc::clone(&registry);
        let term_hook: TestTerminateHook = Arc::new(move |port| {
            reg_term.stop_http(port);
        });

        let sup = make_test_supervisor(&root, main_port, trial_port, Some(cmd_hook), Some(term_hook));
        let target_path = sup.target_binary_path();
        fs::write(&target_path, b"OLD_SERVER_V080").expect("write old server");
        sup.spawn_backend(main_port).expect("start old backend");
        assert!(probe_strict_health(main_port).is_ok());

        write_pending_update(
            &sup.config.updates_dir_path,
            b"CLEAN_TRIAL_V083_PAYLOAD",
            None,
            "build-reverify-083",
        );

        let err = sup
            .check_hot_update_now()
            .expect_err("post-trial staging tamper must be caught by SHA-256 re-verification");
        assert!(saw_staging_in_trial.load(Ordering::SeqCst), "trial must execute private .staging file");
        assert!(err.contains("SHA-256") || err.contains("大小"), "unexpected err: {err}");
        // 旧版服务和磁盘二进制必须 100% 完好无损，绝不允许写入篡改后的二进制
        assert_eq!(fs::read(&target_path).expect("old binary intact"), b"OLD_SERVER_V080");
        assert!(!append_file_suffix(&target_path, ".staging").exists(), ".staging must be cleaned up");
        assert!(sup.config.updates_dir_path.join(FAILED_MANIFEST_FILE).is_file());
        assert!(sup.config.updates_dir_path.join(LAST_ERROR_FILE).is_file());

        sup.shutdown();
        registry.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn hot_update_ignores_candidate_tampering_after_private_staging() {
        let root = temp_test_dir("hot-toctou-closed");
        let main_port = MockPortRegistry::reserve_free_port();
        let trial_port = MockPortRegistry::reserve_free_port();
        let registry = MockPortRegistry::new();

        let updates_cand_for_hook = root
            .join("jimubotsData")
            .join(UPDATES_DIR_NAME)
            .join(expected_backend_binary_name());
        let reg_cmd = Arc::clone(&registry);
        let cmd_hook: TestCommandHook = Arc::new(move |bin_path, port, is_trial| {
            let content = fs::read(bin_path).unwrap_or_default();
            if is_trial {
                // 模拟 ~10s 试跑窗口期内攻击者篡改 updates/ 原始候选二进制，但 .staging 已私密隔离且校验完毕
                fs::write(&updates_cand_for_hook, b"EVIL_TOCTOU_SWAP_IN_UPDATES").expect("overwrite candidate");
            }
            let ver = if content == b"VERIFIED_STAGED_V084" { "0.8.4" } else { "0.8.0" };
            let body = format!(r#"{{"ok":true,"version":"{ver}","engine":"fastify"}}"#);
            reg_cmd.start_http(port, "200 OK", body);
            dummy_child_command(false)
        });
        let reg_term = Arc::clone(&registry);
        let term_hook: TestTerminateHook = Arc::new(move |port| {
            reg_term.stop_http(port);
        });

        let sup = make_test_supervisor(&root, main_port, trial_port, Some(cmd_hook), Some(term_hook));
        let target_path = sup.target_binary_path();
        fs::write(&target_path, b"OLD_SERVER_V080").expect("write old server");
        sup.spawn_backend(main_port).expect("start old backend");

        write_pending_update(
            &sup.config.updates_dir_path,
            b"VERIFIED_STAGED_V084",
            None,
            "build-toctou-084",
        );

        let swapped = sup
            .check_hot_update_now()
            .expect("swap must use verified private .staging and ignore updates/ TOCTOU tamper");
        assert!(swapped);
        assert_eq!(
            fs::read(&target_path).expect("swapped target must equal verified staged bytes"),
            b"VERIFIED_STAGED_V084"
        );
        assert_eq!(
            probe_strict_health(main_port).expect("new healthy").version.as_deref(),
            Some("0.8.4")
        );

        sup.shutdown();
        registry.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_shell_profile_isolates_s8_and_28_while_preserving_legacy() {
        // 1. 传统线上名与 Cargo 测试宿主默认：100% 保持 30186 / jimubotsData / jimubots-server 不变
        for legacy_stem in [
            "jimubots",
            "JimuBots",
            "",
            "jimubots_shell_lib-0123456789abcdef",
            "jimubots-0123456789abcdef",
        ] {
            let p = resolve_shell_profile(legacy_stem);
            assert!(!p.is_isolated, "stem={legacy_stem}");
            assert_eq!(p.backend_exe_stem, "jimubots-server");
            assert_eq!(p.default_data_dir, "jimubotsData");
            assert_eq!(p.default_server_port, 30186);
            assert_eq!(p.default_control_port, 30185);
            assert_eq!(p.default_trial_port, 30189);
            assert_eq!(p.app_display_name, "积木AI");
            assert_eq!(p.mutex_prefix, "Local\\JimuBotsShell_v08");
            assert_eq!(
                format_window_title_for_profile(&p, "0.8.047"),
                "积木AI v0.8.047"
            );
        }

        // 2. jimubotsS8：自动切换 jimubotsS8-server / jimubotsDataS8 / 30086,30085,30089 / 独立互斥锁
        let s8 = resolve_shell_profile("jimubotsS8");
        assert!(s8.is_isolated);
        assert_eq!(s8.exe_stem, "jimubotsS8");
        assert_eq!(s8.instance_tag.as_deref(), Some("S8"));
        assert_eq!(s8.backend_exe_stem, "jimubotsS8-server");
        assert_eq!(
            expected_backend_binary_name_for_stem_windows(&s8.backend_exe_stem, true),
            "jimubotsS8-server.exe"
        );
        assert_eq!(s8.default_data_dir, "jimubotsDataS8");
        assert_eq!(s8.default_server_port, 30086);
        assert_eq!(s8.default_control_port, 30085);
        assert_eq!(s8.default_trial_port, 30089);
        assert_eq!(s8.app_display_name, "积木AI S8");
        assert_eq!(s8.mutex_prefix, "Local\\JimuBotsShell_jimubotsS8");
        assert_eq!(
            format_window_title_for_profile(&s8, "0.8.047"),
            "积木AI S8 v0.8.047"
        );

        // 3. jimubots28：自动切换 jimubots28-server / jimubotsDataS8 / 30086,30085,30089 / 独立互斥锁
        let p28 = resolve_shell_profile("jimubots28");
        assert!(p28.is_isolated);
        assert_eq!(p28.exe_stem, "jimubots28");
        assert_eq!(p28.instance_tag.as_deref(), Some("28"));
        assert_eq!(p28.backend_exe_stem, "jimubots28-server");
        assert_eq!(
            expected_backend_binary_name_for_stem_windows(&p28.backend_exe_stem, true),
            "jimubots28-server.exe"
        );
        assert_eq!(p28.default_data_dir, "jimubotsDataS8");
        assert_eq!(p28.default_server_port, 30086);
        assert_eq!(p28.default_control_port, 30085);
        assert_eq!(p28.default_trial_port, 30089);
        assert_eq!(p28.app_display_name, "积木AI 28");
        assert_eq!(p28.mutex_prefix, "Local\\JimuBotsShell_jimubots28");
        assert_eq!(
            format_window_title_for_profile(&p28, "0.8.047"),
            "积木AI 28 v0.8.047"
        );

        // 4. 单实例互斥锁在相同或不同数据目录均完全隔离
        let legacy = resolve_shell_profile("jimubots");
        let shared_dir = Path::new("portable/jimubotsDataS8");
        let m_legacy = build_single_instance_mutex_name(&legacy, Path::new("portable/jimubotsData"));
        let m_legacy_same = build_single_instance_mutex_name(&legacy, shared_dir);
        let m_s8 = build_single_instance_mutex_name(&s8, shared_dir);
        let m_28 = build_single_instance_mutex_name(&p28, shared_dir);
        assert!(m_legacy.starts_with("Local\\JimuBotsShell_v08_"));
        assert!(m_s8.starts_with("Local\\JimuBotsShell_jimubotsS8_"));
        assert!(m_28.starts_with("Local\\JimuBotsShell_jimubots28_"));
        assert_ne!(m_legacy, m_s8);
        assert_ne!(m_legacy_same, m_s8);
        assert_ne!(m_legacy_same, m_28);
        assert_ne!(m_s8, m_28);
    }

    #[test]
    fn resolve_shell_config_and_dev_serve_command_respect_profile_isolation() {
        let root = temp_test_dir("profile-bootstrap-s8");
        let exe_dir = root.join("stage");
        let runtime_dir = exe_dir.join("runtime");
        let isolated_cwd = root
            .join("l1")
            .join("l2")
            .join("l3")
            .join("l4")
            .join("l5")
            .join("l6")
            .join("l7")
            .join("l8");
        fs::create_dir_all(&runtime_dir).expect("mkdir runtime");
        fs::create_dir_all(&isolated_cwd).expect("mkdir isolated cwd");

        // 1. S8 档案默认使用 jimubotsDataS8、30086/30085/30089 与 runtime/jimubotsS8-server(.exe)
        let s8 = resolve_shell_profile("jimubotsS8");
        let s8_bin = runtime_dir.join(s8.backend_binary_name());
        fs::write(&s8_bin, b"s8-server-stub").expect("write s8 server");

        let cfg = resolve_shell_config_for_profile(
            &CliArgs::default(),
            &s8,
            &exe_dir,
            &isolated_cwd,
            false,
        )
        .expect("resolve s8 config");
        assert_eq!(cfg.data_dir_path, exe_dir.join("jimubotsDataS8"));
        assert_eq!(cfg.port, 30086);
        assert_eq!(cfg.control_port, 30085);
        assert_eq!(cfg.trial_port, 30089);
        assert_eq!(cfg.backend_target, BackendTarget::Binary(s8_bin.clone()));

        // 2. config.yaml 自定义端口与 --data 命令行覆盖优先于默认 S8 值
        let custom_data = root.join("custom-s8-data");
        fs::create_dir_all(&custom_data).expect("mkdir custom data");
        fs::write(
            custom_data.join("config.yaml"),
            "server:\n  port: 30096\nports:\n  shell: 30095\n",
        )
        .expect("write custom config");
        let custom_cli = CliArgs {
            data_dir: Some(custom_data.clone()),
            ..CliArgs::default()
        };
        let custom_cfg = resolve_shell_config_for_profile(
            &custom_cli,
            &s8,
            &exe_dir,
            &isolated_cwd,
            false,
        )
        .expect("resolve custom s8 config");
        assert_eq!(custom_cfg.data_dir_path, custom_data);
        assert_eq!(custom_cfg.port, 30096);
        assert_eq!(custom_cfg.control_port, 30095);

        // 3. 热更新 manifest 严格校验对应后缀二进制名
        let s8_sha = compute_file_sha256(&s8_bin).expect("s8 sha");
        let s8_manifest = PendingUpdateManifest {
            binary_name: s8.backend_binary_name(),
            sha256: s8_sha,
            version: "0.8.047".to_string(),
            build_id: "b-s8-1".to_string(),
            size_bytes: Some(b"s8-server-stub".len() as u64),
            created_at: None,
        };
        assert!(
            validate_pending_manifest_for_stem(&s8_manifest, &s8_bin, &s8.backend_exe_stem).is_ok()
        );
        assert!(
            validate_pending_manifest_for_stem(&s8_manifest, &s8_bin, "jimubots-server").is_err()
        );

        // 4. 开发态回退优先识别 src/Serve.js 且传参兼容 `--data <dir> --port <port>`（不硬插 `serve`）
        let dev_repo = isolated_cwd.join("repo");
        let dev_exe = dev_repo.join("empty-dist");
        fs::create_dir_all(dev_repo.join("src")).expect("mkdir dev src");
        fs::create_dir_all(&dev_exe).expect("mkdir dev exe");
        let serve_js = dev_repo.join("src").join("Serve.js");
        fs::write(&serve_js, "// serve entry").expect("write Serve.js");

        let discovered =
            discover_backend_target_with_profile(&dev_exe, &dev_repo, None, &s8.backend_exe_stem);
        assert_eq!(
            discovered,
            BackendTarget::DevBun {
                bun_bin: match &discovered {
                    BackendTarget::DevBun { bun_bin, .. } => bun_bin.clone(),
                    _ => String::new(),
                },
                repo_root: dev_repo.clone(),
                entry_ts: serve_js.clone(),
            }
        );

        let serve_cmd = build_dev_bun_command("bun", &dev_repo, &serve_js, "jimubotsDataS8", 30086, true);
        let serve_args: Vec<String> = serve_cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert_eq!(
            serve_args,
            vec![
                clean_path_string(&serve_js),
                "--data".to_string(),
                "jimubotsDataS8".to_string(),
                "--port".to_string(),
                "30086".to_string(),
            ]
        );

        let bin_cmd = build_binary_backend_command(&s8_bin, &clean_path_string(&exe_dir), "jimubotsDataS8", 30086);
        let bin_args: Vec<String> = bin_cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert_eq!(
            bin_args,
            vec![
                "serve".to_string(),
                "--data".to_string(),
                "jimubotsDataS8".to_string(),
                "--port".to_string(),
                "30086".to_string(),
            ]
        );

        let _ = fs::remove_dir_all(&root);
    }
}
