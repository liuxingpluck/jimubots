//! JimuBots 桌面壳子纯本机回环控制 API（严格仅绑定 `127.0.0.1:30185`，零新增外部 crate）。
//!
//! 职责边界（零业务逻辑）：
//! 1. 仅监听 `127.0.0.1:<ports.shell>`（默认 `30185`），绝不监听 `0.0.0.0`，绝不触发 Windows 防火墙弹窗；
//! 2. 对端校验强制要求 `peer_addr().ip().is_loopback()`，非回环一律拒绝 `403`；
//! 3. 提供极简控制端点：
//!    - `GET /shell/health` → `200 {"ok":true,"shellVersion":"0.8.001","serverPort":30186}`
//!    - `POST /shell/shutdown` → 立即回复 `200 {"ok":true,"shuttingDown":true}` 并刷新关闭 TCP，100ms 后优雅退出
//!    - `POST /shell/reload` → 触发主窗口刷新并回复 `200 {"ok":true,"reloaded":true}`
//!    - `POST /shell/notify` → 触发托盘原生右下角通知并立即回复 `200 {"ok":true,"delivered":true}`
//!    - `POST /shell/open-window` → 经 URL 分类隔离守卫唤起 Tauri 原生窗口（同源/程序/受控外链），绝不跳系统浏览器
//!    - `POST /shell/theme` → 按需同步主题配色与 Windows 11 DWM Mica/Acrylic/Tabbed 原生材质（优雅降级）
//!    - 其余路径返回 `404 {"ok":false,"error":"not_found"}`。

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub use crate::supervisor::DEFAULT_SHELL_CONTROL_PORT;

const LOOPBACK_BIND_HOST: &str = "127.0.0.1";
const MAX_REQUEST_HEAD_BYTES: usize = 16 * 1024;
const MAX_REQUEST_BODY_BYTES: usize = 16 * 1024;
const MAX_NOTIFY_TITLE_CHARS: usize = 120;
const MAX_NOTIFY_BODY_CHARS: usize = 500;
const MAX_NOTIFY_URL_CHARS: usize = 512;
const SHUTDOWN_DELAY: Duration = Duration::from_millis(100);

/// 托盘原子级原生桌面通知载荷（经严格长度截断与协议白名单清洗）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotifyPayload {
    pub title: String,
    pub body: String,
    pub url: Option<String>,
}

/// `POST /shell/open-window` 请求载荷（唤起 Tauri 原生窗口）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWindowPayload {
    pub url: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub kind_hint: Option<String>,
}

/// `POST /shell/open-window` 响应载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWindowOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 桌面壳原生 DWM 窗口材质枚举。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackdropKind {
    None,
    Mica,
    Acrylic,
    Tabbed,
}

impl BackdropKind {
    /// 返回材质规范小写字符串。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Mica => "mica",
            Self::Acrylic => "acrylic",
            Self::Tabbed => "tabbed",
        }
    }

    /// 严格解析材质字符串（未知值返回 `None`，拒绝猜值）。
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "none" => Some(Self::None),
            "mica" => Some(Self::Mica),
            "acrylic" => Some(Self::Acrylic),
            "tabbed" => Some(Self::Tabbed),
            _ => None,
        }
    }
}

/// `POST /shell/theme` 解析校验后的主题与材质请求载荷。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeRequestPayload {
    pub theme: String,
    pub backdrop: BackdropKind,
}

/// `POST /shell/theme` 响应载荷（包含真实生效值、是否降级或被不透明主题强制覆写）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeOutcome {
    pub ok: bool,
    pub theme: String,
    pub backdrop: BackdropKind,
    pub applied: String,
    pub degraded: bool,
    pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forced: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 壳子本机控制 API 的运行时回调与元信息。
pub struct ControlCallbacks {
    pub shell_version: String,
    pub server_port: Arc<dyn Fn() -> u16 + Send + Sync>,
    pub on_reload: Arc<dyn Fn() + Send + Sync>,
    pub on_shutdown: Arc<dyn Fn() + Send + Sync>,
    pub on_notify: Arc<dyn Fn(NotifyPayload) -> bool + Send + Sync>,
    pub on_open_window: Arc<dyn Fn(OpenWindowPayload) -> OpenWindowOutcome + Send + Sync>,
    pub on_theme: Arc<dyn Fn(ThemeRequestPayload) -> ThemeOutcome + Send + Sync>,
}

/// 控制服务共享上下文（用于监听线程与单元测试）。
pub struct ControlContext {
    callbacks: ControlCallbacks,
    shutdown_triggered: AtomicBool,
}

impl ControlContext {
    /// 构建控制 API 调度上下文。
    pub fn new(callbacks: ControlCallbacks) -> Self {
        Self {
            callbacks,
            shutdown_triggered: AtomicBool::new(false),
        }
    }
}

/// 正在运行的本机回环控制 HTTP 服务句柄；Drop 时唤醒并停止监听线程。
pub struct ControlApiHandle {
    port: u16,
    stop_flag: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl ControlApiHandle {
    /// 返回当前实际监听的本机回环端口。
    pub fn port(&self) -> u16 {
        self.port
    }

    /// 优雅停止控制 API 监听线程。
    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(handle) = self.thread.take() {
            if std::thread::current().id() != handle.thread().id() {
                let wake_addr = SocketAddr::from(([127, 0, 0, 1], self.port));
                let _ = TcpStream::connect_timeout(&wake_addr, Duration::from_millis(200));
                let _ = handle.join();
            }
        }
    }
}

impl Drop for ControlApiHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 解析后的极简 HTTP/1.1 控制请求。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlHttpRequest {
    pub method: String,
    pub path: String,
    pub host: Option<String>,
    pub origin: Option<String>,
    pub sec_fetch_site: Option<String>,
    pub body: String,
}

/// 控制 API 路由分派结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlRoute {
    Health,
    Shutdown,
    Reload,
    Notify,
    OpenWindow,
    Theme,
    MethodNotAllowed(&'static str),
    NotFound,
}

/// 极简 HTTP/1.1 JSON 响应。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlHttpResponse {
    pub status_code: u16,
    pub status_text: &'static str,
    pub allow_header: Option<&'static str>,
    pub cors_origin: Option<String>,
    pub body: String,
}

impl ControlHttpResponse {
    fn json(status_code: u16, status_text: &'static str, body: String) -> Self {
        Self {
            status_code,
            status_text,
            allow_header: None,
            cors_origin: None,
            body,
        }
    }

    fn with_cors(mut self, origin: Option<&str>) -> Self {
        self.cors_origin = origin.map(str::to_string);
        self
    }

    fn error(status_code: u16, status_text: &'static str, error_code: &'static str) -> Self {
        let body = serde_json::to_string(&ErrorBody {
            ok: false,
            error: error_code,
        })
        .unwrap_or_else(|_| format!(r#"{{"ok":false,"error":"{error_code}"}}"#));
        Self::json(status_code, status_text, body)
    }

    fn method_not_allowed(allow: &'static str) -> Self {
        let mut resp = Self::error(405, "Method Not Allowed", "method_not_allowed");
        resp.allow_header = Some(allow);
        resp
    }

    /// 序列化为完整 HTTP/1.1 响应字节流。
    pub fn to_http_bytes(&self) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
            self.status_code,
            self.status_text,
            self.body.len(),
        );
        if let Some(allow) = self.allow_header {
            out.push_str(&format!("Allow: {allow}\r\n"));
        }
        if let Some(ref origin) = self.cors_origin {
            out.push_str(&format!(
                "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nVary: Origin\r\n"
            ));
        }
        out.push_str("\r\n");
        out.push_str(&self.body);
        out.into_bytes()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthBody<'a> {
    ok: bool,
    shell_version: &'a str,
    server_port: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShutdownBody {
    ok: bool,
    shutting_down: bool,
}

#[derive(Serialize)]
struct ReloadBody {
    ok: bool,
    reloaded: bool,
}

#[derive(Serialize)]
struct NotifyResponseBody {
    ok: bool,
    delivered: bool,
}

#[derive(Deserialize)]
struct RawNotifyRequestBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Deserialize)]
struct RawThemeRequestBody {
    #[serde(default)]
    theme: Option<String>,
    #[serde(default)]
    backdrop: Option<String>,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    ok: bool,
    error: &'a str,
}

fn sanitize_notify_text(raw: &str, max_chars: usize, single_line: bool) -> String {
    let stripped = raw.replace('\0', "");
    let normalized = if single_line {
        stripped.replace(['\r', '\n'], " ")
    } else {
        stripped
    };
    normalized.trim().chars().take(max_chars).collect()
}

/// 严格校验并清洗 `POST /shell/notify` JSON 请求体（含长度截断与 `http://`/`https://` 白名单）。
pub fn parse_notify_payload(raw_body: &str) -> Result<NotifyPayload, &'static str> {
    let trimmed_body = raw_body.trim();
    if trimmed_body.is_empty() {
        return Err("invalid_payload");
    }
    let parsed: RawNotifyRequestBody =
        serde_json::from_str(trimmed_body).map_err(|_| "invalid_payload")?;

    let title = parsed
        .title
        .as_deref()
        .map(|s| sanitize_notify_text(s, MAX_NOTIFY_TITLE_CHARS, true))
        .unwrap_or_default();
    let body = parsed
        .body
        .as_deref()
        .map(|s| sanitize_notify_text(s, MAX_NOTIFY_BODY_CHARS, false))
        .unwrap_or_default();
    if title.is_empty() && body.is_empty() {
        return Err("invalid_payload");
    }

    let url = match parsed.url {
        Some(raw_url) => {
            let trimmed_url = raw_url.trim();
            if trimmed_url.is_empty() {
                None
            } else {
                if trimmed_url.contains(['\r', '\n', '\0']) {
                    return Err("invalid_payload");
                }
                let lower_prefix_ok = matches!(
                    trimmed_url.get(..7),
                    Some(prefix) if prefix.eq_ignore_ascii_case("http://")
                ) || matches!(
                    trimmed_url.get(..8),
                    Some(prefix) if prefix.eq_ignore_ascii_case("https://")
                );
                if !lower_prefix_ok {
                    return Err("invalid_payload");
                }
                let truncated: String = trimmed_url.chars().take(MAX_NOTIFY_URL_CHARS).collect();
                Some(truncated)
            }
        }
        None => None,
    };

    Ok(NotifyPayload { title, body, url })
}

/// 严格校验并清洗 `POST /shell/open-window` JSON 请求体。
pub fn parse_open_window_payload(raw_body: &str) -> Result<OpenWindowPayload, &'static str> {
    let trimmed_body = raw_body.trim();
    if trimmed_body.is_empty() {
        return Err("invalid_payload");
    }
    let mut parsed: OpenWindowPayload =
        serde_json::from_str(trimmed_body).map_err(|_| "invalid_payload")?;
    parsed.url = parsed.url.trim().to_string();
    if parsed.url.is_empty() {
        return Err("invalid_payload");
    }
    parsed.title = parsed
        .title
        .map(|s| sanitize_notify_text(&s, MAX_NOTIFY_TITLE_CHARS, true))
        .filter(|s| !s.is_empty());
    parsed.name = parsed
        .name
        .map(|s| sanitize_notify_text(&s, 64, true))
        .filter(|s| !s.is_empty());
    parsed.kind_hint = parsed
        .kind_hint
        .map(|s| sanitize_notify_text(&s, 32, true))
        .filter(|s| !s.is_empty());
    Ok(parsed)
}

/// 严格校验并清洗 `POST /shell/theme` JSON 请求体（非法 `backdrop` 返回 400）。
pub fn parse_theme_payload(raw_body: &str) -> Result<ThemeRequestPayload, &'static str> {
    let trimmed_body = raw_body.trim();
    if trimmed_body.is_empty() {
        return Err("invalid_payload");
    }
    let parsed: RawThemeRequestBody =
        serde_json::from_str(trimmed_body).map_err(|_| "invalid_payload")?;

    let backdrop = match parsed.backdrop.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            BackdropKind::parse(raw).ok_or("invalid_backdrop")?
        }
        _ => BackdropKind::None,
    };

    let theme = parsed
        .theme
        .as_deref()
        .map(|s| sanitize_notify_text(s, 64, true))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "dark".to_string());

    Ok(ThemeRequestPayload { theme, backdrop })
}

/// 严格校验对端 IP 必须为本机回环地址（`127.0.0.1` / `::1`）。
pub fn is_loopback_peer(addr: &SocketAddr) -> bool {
    addr.ip().is_loopback()
}

fn is_valid_host_port_suffix(suffix: &str) -> bool {
    let Some(port_str) = suffix.strip_prefix(':') else {
        return false;
    };
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    port_str.parse::<u16>().map(|p| p > 0).unwrap_or(false)
}

/// 严格校验 `Host` 请求头白名单（仅放行 `127.0.0.1`、`localhost`、`[::1]` 及可选有效 `:port`），阻断 DNS rebinding。
pub fn is_allowed_loopback_host(raw_host: &str) -> bool {
    let trimmed = raw_host.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '@' | '/' | '\\' | '?' | '#'))
    {
        return false;
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(after_bracket) = lower.strip_prefix("[::1]") {
        return after_bracket.is_empty() || is_valid_host_port_suffix(after_bracket);
    }
    if let Some((host, port_str)) = lower.split_once(':') {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        let port_ok = port_str.parse::<u16>().map(|p| p > 0).unwrap_or(false);
        return port_ok && (host == "127.0.0.1" || host == "localhost");
    }
    lower == "127.0.0.1" || lower == "localhost"
}

/// 判断 `Sec-Fetch-Site` 请求头是否标明来自跨站请求（`cross-site`）。
pub fn is_cross_site_fetch(raw_sec_fetch_site: &str) -> bool {
    raw_sec_fetch_site
        .split(',')
        .any(|part| part.trim().eq_ignore_ascii_case("cross-site"))
}

/// 校验控制 API 请求携带的 `Origin` 是否属于受信任的 JimuBots 壳子或主服务源（防止外链页 CSRF）。
pub fn is_trusted_shell_origin(raw_origin: &str, server_port: u16) -> bool {
    let norm = raw_origin.trim().trim_end_matches('/').to_ascii_lowercase();
    if norm.is_empty() {
        return false;
    }
    norm == "tauri://localhost"
        || norm == "http://tauri.localhost"
        || norm == "https://tauri.localhost"
        || norm == format!("http://127.0.0.1:{server_port}")
        || norm == format!("http://localhost:{server_port}")
        || norm == format!("http://[::1]:{server_port}")
}

fn normalize_request_path(target: &str) -> String {
    let without_query = target.split(['?', '#']).next().unwrap_or(target);
    let raw_path = if without_query.len() >= 7 && without_query[..7].eq_ignore_ascii_case("http://") {
        let rest = &without_query[7..];
        rest.find('/').map(|idx| &rest[idx..]).unwrap_or("/")
    } else if without_query.len() >= 8 && without_query[..8].eq_ignore_ascii_case("https://") {
        let rest = &without_query[8..];
        rest.find('/').map(|idx| &rest[idx..]).unwrap_or("/")
    } else {
        without_query
    };
    if raw_path.is_empty() {
        "/".to_string()
    } else {
        raw_path.to_string()
    }
}

/// 解析 HTTP/1.1 请求头，提取规范化后的请求方法、路径、`Host`、`Origin` 与 `Sec-Fetch-Site` 头。
pub fn parse_http_request(raw_head: &[u8]) -> Result<ControlHttpRequest, &'static str> {
    let text = String::from_utf8_lossy(raw_head);
    let mut lines = text.lines();
    let first_line = lines
        .next()
        .map(str::trim_end)
        .filter(|line| !line.is_empty())
        .ok_or("empty_request")?;

    let mut parts = first_line.split_ascii_whitespace();
    let method = parts.next().ok_or("missing_method")?;
    let target = parts.next().ok_or("missing_target")?;
    let version = parts.next().ok_or("missing_version")?;
    if parts.next().is_some() || !version.starts_with("HTTP/") {
        return Err("invalid_request_line");
    }

    let mut host: Option<String> = None;
    let mut origin: Option<String> = None;
    let mut sec_fetch_site: Option<String> = None;
    for header_line in lines {
        if let Some((name, val)) = header_line.split_once(':') {
            let cleaned_name = name.trim();
            let cleaned_val = val.trim();
            if cleaned_val.contains(['\r', '\n', '\0']) {
                continue;
            }
            if cleaned_name.eq_ignore_ascii_case("host") {
                if host.is_some() {
                    return Err("duplicate_host");
                }
                if !cleaned_val.is_empty() {
                    host = Some(cleaned_val.to_string());
                }
            } else if cleaned_name.eq_ignore_ascii_case("origin") {
                if origin.is_some() {
                    return Err("duplicate_origin");
                }
                if !cleaned_val.is_empty() {
                    origin = Some(cleaned_val.to_string());
                }
            } else if cleaned_name.eq_ignore_ascii_case("sec-fetch-site") && !cleaned_val.is_empty() {
                match sec_fetch_site {
                    Some(ref mut prev) => {
                        prev.push(',');
                        prev.push_str(cleaned_val);
                    }
                    None => {
                        sec_fetch_site = Some(cleaned_val.to_string());
                    }
                }
            }
        }
    }

    Ok(ControlHttpRequest {
        method: method.to_ascii_uppercase(),
        path: normalize_request_path(target),
        host,
        origin,
        sec_fetch_site,
        body: String::new(),
    })
}

/// 根据 HTTP 方法与路径匹配壳子控制路由。
pub fn route_request(method: &str, path: &str) -> ControlRoute {
    let clean_method = method.trim();
    match path.trim() {
        "/shell/health" => {
            if clean_method.eq_ignore_ascii_case("GET") {
                ControlRoute::Health
            } else {
                ControlRoute::MethodNotAllowed("GET")
            }
        }
        "/shell/shutdown" => {
            if clean_method.eq_ignore_ascii_case("POST") {
                ControlRoute::Shutdown
            } else {
                ControlRoute::MethodNotAllowed("POST")
            }
        }
        "/shell/reload" => {
            if clean_method.eq_ignore_ascii_case("POST") {
                ControlRoute::Reload
            } else {
                ControlRoute::MethodNotAllowed("POST")
            }
        }
        "/shell/notify" => {
            if clean_method.eq_ignore_ascii_case("POST") {
                ControlRoute::Notify
            } else {
                ControlRoute::MethodNotAllowed("POST")
            }
        }
        "/shell/open-window" => {
            if clean_method.eq_ignore_ascii_case("POST") {
                ControlRoute::OpenWindow
            } else {
                ControlRoute::MethodNotAllowed("POST, OPTIONS")
            }
        }
        "/shell/theme" => {
            if clean_method.eq_ignore_ascii_case("POST") {
                ControlRoute::Theme
            } else {
                ControlRoute::MethodNotAllowed("POST, OPTIONS")
            }
        }
        _ => ControlRoute::NotFound,
    }
}

/// 统一执行对端回环校验、Host 白名单校验、Sec-Fetch-Site 跨站拦截、受信任 Origin 校验、路由分派与响应生成；
/// 返回 `(响应, 是否触发延迟优雅退出)`。
pub fn dispatch_for_peer(
    peer_addr: &SocketAddr,
    req: &ControlHttpRequest,
    ctx: &ControlContext,
) -> (ControlHttpResponse, bool) {
    if !is_loopback_peer(peer_addr) {
        return (
            ControlHttpResponse::error(403, "Forbidden", "forbidden"),
            false,
        );
    }

    let host_ok = req
        .host
        .as_deref()
        .map(is_allowed_loopback_host)
        .unwrap_or(false);
    if !host_ok {
        return (
            ControlHttpResponse::error(403, "Forbidden", "forbidden_host"),
            false,
        );
    }

    if let Some(ref fetch_site) = req.sec_fetch_site {
        if is_cross_site_fetch(fetch_site) {
            return (
                ControlHttpResponse::error(403, "Forbidden", "forbidden_cross_site"),
                false,
            );
        }
    }

    let server_port = (ctx.callbacks.server_port)();
    if let Some(ref origin) = req.origin {
        if !is_trusted_shell_origin(origin, server_port) {
            return (
                ControlHttpResponse::error(403, "Forbidden", "forbidden_origin"),
                false,
            );
        }
    }
    let cors_origin = req.origin.as_deref();

    if req.method.eq_ignore_ascii_case("OPTIONS") {
        let resp = ControlHttpResponse::json(204, "No Content", String::new()).with_cors(cors_origin);
        return (resp, false);
    }

    let (resp, should_shutdown) = match route_request(&req.method, &req.path) {
        ControlRoute::Health => {
            let body = serde_json::to_string(&HealthBody {
                ok: true,
                shell_version: &ctx.callbacks.shell_version,
                server_port,
            })
            .unwrap_or_else(|_| {
                format!(
                    r#"{{"ok":true,"shellVersion":"{}","serverPort":{server_port}}}"#,
                    ctx.callbacks.shell_version
                )
            });
            (ControlHttpResponse::json(200, "OK", body), false)
        }
        ControlRoute::Shutdown => {
            let body = serde_json::to_string(&ShutdownBody {
                ok: true,
                shutting_down: true,
            })
            .unwrap_or_else(|_| r#"{"ok":true,"shuttingDown":true}"#.to_string());
            (ControlHttpResponse::json(200, "OK", body), true)
        }
        ControlRoute::Reload => {
            (ctx.callbacks.on_reload)();
            let body = serde_json::to_string(&ReloadBody {
                ok: true,
                reloaded: true,
            })
            .unwrap_or_else(|_| r#"{"ok":true,"reloaded":true}"#.to_string());
            (ControlHttpResponse::json(200, "OK", body), false)
        }
        ControlRoute::Notify => match parse_notify_payload(&req.body) {
            Ok(payload) => {
                let delivered = (ctx.callbacks.on_notify)(payload);
                let body = serde_json::to_string(&NotifyResponseBody { ok: true, delivered })
                    .unwrap_or_else(|_| format!(r#"{{"ok":true,"delivered":{delivered}}}"#));
                (ControlHttpResponse::json(200, "OK", body), false)
            }
            Err(_) => (
                ControlHttpResponse::error(400, "Bad Request", "invalid_payload"),
                false,
            ),
        },
        ControlRoute::OpenWindow => match parse_open_window_payload(&req.body) {
            Ok(payload) => {
                let outcome = (ctx.callbacks.on_open_window)(payload);
                let body = serde_json::to_string(&outcome)
                    .unwrap_or_else(|_| r#"{"ok":false,"reason":"serialize_failed"}"#.to_string());
                if outcome.ok {
                    (ControlHttpResponse::json(200, "OK", body), false)
                } else {
                    (ControlHttpResponse::json(400, "Bad Request", body), false)
                }
            }
            Err(_) => (
                ControlHttpResponse::error(400, "Bad Request", "invalid_payload"),
                false,
            ),
        },
        ControlRoute::Theme => match parse_theme_payload(&req.body) {
            Ok(payload) => {
                let outcome = (ctx.callbacks.on_theme)(payload);
                let body = serde_json::to_string(&outcome)
                    .unwrap_or_else(|_| r#"{"ok":false,"reason":"serialize_failed"}"#.to_string());
                if outcome.ok {
                    (ControlHttpResponse::json(200, "OK", body), false)
                } else {
                    (ControlHttpResponse::json(400, "Bad Request", body), false)
                }
            }
            Err(code) => (ControlHttpResponse::error(400, "Bad Request", code), false),
        },
        ControlRoute::MethodNotAllowed(allow) => {
            (ControlHttpResponse::method_not_allowed(allow), false)
        }
        ControlRoute::NotFound => (
            ControlHttpResponse::error(404, "Not Found", "not_found"),
            false,
        ),
    };

    (resp.with_cors(cors_origin), should_shutdown)
}

enum ReadRequestOutcome {
    EmptyEof,
    BadRequest,
    Parsed(ControlHttpRequest),
}

fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    let crlf = buf.windows(4).position(|w| w == b"\r\n\r\n");
    let lf = buf.windows(2).position(|w| w == b"\n\n");
    match (crlf, lf) {
        (Some(a), Some(b)) => {
            if a <= b {
                Some((a, 4))
            } else {
                Some((b, 2))
            }
        }
        (Some(a), None) => Some((a, 4)),
        (None, Some(b)) => Some((b, 2)),
        (None, None) => None,
    }
}

fn parse_content_length(header_bytes: &[u8]) -> usize {
    let text = String::from_utf8_lossy(header_bytes);
    for line in text.lines().skip(1) {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                if let Ok(len) = val.trim().parse::<usize>() {
                    return len;
                }
            }
        }
    }
    0
}

fn read_http_request(stream: &mut TcpStream) -> ReadRequestOutcome {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    let (head_end, sep_len) = loop {
        match stream.read(&mut chunk) {
            Ok(0) => {
                return if buf.is_empty() {
                    ReadRequestOutcome::EmptyEof
                } else {
                    ReadRequestOutcome::BadRequest
                };
            }
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                return if buf.is_empty() {
                    ReadRequestOutcome::EmptyEof
                } else {
                    ReadRequestOutcome::BadRequest
                };
            }
        }
        if let Some(found) = find_header_end(&buf) {
            break found;
        }
        if buf.len() >= MAX_REQUEST_HEAD_BYTES {
            return ReadRequestOutcome::BadRequest;
        }
    };

    let content_length = parse_content_length(&buf[..head_end]);
    if content_length > MAX_REQUEST_BODY_BYTES {
        return ReadRequestOutcome::BadRequest;
    }
    let body_start = head_end + sep_len;
    if content_length > 0 {
        let target_len = body_start + content_length;
        if buf.len() < target_len {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            while buf.len() < target_len {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        }
    }

    let body_bytes = if content_length > 0 && body_start <= buf.len() {
        let body_end = (body_start + content_length).min(buf.len());
        &buf[body_start..body_end]
    } else if body_start < buf.len() {
        let body_end = (body_start + MAX_REQUEST_BODY_BYTES).min(buf.len());
        &buf[body_start..body_end]
    } else {
        &[]
    };

    match parse_http_request(&buf[..head_end]) {
        Ok(mut req) => {
            req.body = String::from_utf8_lossy(body_bytes).into_owned();
            ReadRequestOutcome::Parsed(req)
        }
        Err(_) => ReadRequestOutcome::BadRequest,
    }
}

fn write_and_close_response(stream: &mut TcpStream, resp: &ControlHttpResponse) {
    let bytes = resp.to_http_bytes();
    let _ = stream.write_all(&bytes);
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Write);
}

fn handle_connection(mut stream: TcpStream, peer_addr: SocketAddr, ctx: &ControlContext) {
    let effective_peer = stream.peer_addr().unwrap_or(peer_addr);
    if !is_loopback_peer(&effective_peer) {
        let resp = ControlHttpResponse::error(403, "Forbidden", "forbidden");
        write_and_close_response(&mut stream, &resp);
        return;
    }

    let req = match read_http_request(&mut stream) {
        ReadRequestOutcome::EmptyEof => return,
        ReadRequestOutcome::BadRequest => {
            let resp = ControlHttpResponse::error(400, "Bad Request", "bad_request");
            write_and_close_response(&mut stream, &resp);
            return;
        }
        ReadRequestOutcome::Parsed(req) => req,
    };

    let (resp, schedule_shutdown) = dispatch_for_peer(&effective_peer, &req, ctx);
    write_and_close_response(&mut stream, &resp);
    drop(stream);

    if schedule_shutdown && !ctx.shutdown_triggered.swap(true, Ordering::SeqCst) {
        let on_shutdown = Arc::clone(&ctx.callbacks.on_shutdown);
        let on_shutdown_fallback = Arc::clone(&on_shutdown);
        if let Err(err) = std::thread::Builder::new()
            .name("jimubots-shell-shutdown".to_string())
            .spawn(move || {
                std::thread::sleep(SHUTDOWN_DELAY);
                on_shutdown();
            })
        {
            eprintln!("[jimubots-shell] WARN: 启动延迟退出线程失败：{err}");
            on_shutdown_fallback();
        }
    }
}

/// 绑定 `127.0.0.1:<control_port>` 并在独立后台线程启动极简 HTTP/1.1 控制服务。
/// 传入端口 `0` 时由操作系统分配本机临时空闲端口（适用于单元测试）。
pub fn try_start_control_api(
    control_port: u16,
    callbacks: ControlCallbacks,
) -> Result<ControlApiHandle, String> {
    let listener = TcpListener::bind((LOOPBACK_BIND_HOST, control_port))
        .map_err(|err| format!("绑定 {LOOPBACK_BIND_HOST}:{control_port} 失败：{err}"))?;
    let bound_port = listener
        .local_addr()
        .map(|addr| addr.port())
        .unwrap_or(control_port);

    let ctx = Arc::new(ControlContext::new(callbacks));
    let stop_flag = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop_flag);
    let thread_ctx = Arc::clone(&ctx);

    let thread = std::thread::Builder::new()
        .name("jimubots-control-api".to_string())
        .spawn(move || {
            loop {
                if thread_stop.load(Ordering::SeqCst) {
                    break;
                }
                match listener.accept() {
                    Ok((stream, peer_addr)) => {
                        if thread_stop.load(Ordering::SeqCst) {
                            break;
                        }
                        handle_connection(stream, peer_addr, &thread_ctx);
                    }
                    Err(err)
                        if matches!(
                            err.kind(),
                            std::io::ErrorKind::Interrupted
                                | std::io::ErrorKind::WouldBlock
                                | std::io::ErrorKind::ConnectionAborted
                                | std::io::ErrorKind::ConnectionReset
                        ) =>
                    {
                        continue;
                    }
                    Err(err) => {
                        if !thread_stop.load(Ordering::SeqCst) {
                            eprintln!("[jimubots-shell] WARN: 控制 API 监听异常退出：{err}");
                        }
                        break;
                    }
                }
            }
        })
        .map_err(|err| format!("启动控制 API 后台线程失败：{err}"))?;

    Ok(ControlApiHandle {
        port: bound_port,
        stop_flag,
        thread: Some(thread),
    })
}

fn append_control_log(log_path: &Path, line: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "{line}");
    }
}

/// 启动本机回环控制 API；若端口被占用则仅记录告警并放行壳子正常启动（返回 `None`）。
pub fn start_control_api(
    control_port: u16,
    callbacks: ControlCallbacks,
    log_path: Option<&Path>,
) -> Option<ControlApiHandle> {
    match try_start_control_api(control_port, callbacks) {
        Ok(handle) => {
            if let Some(path) = log_path {
                append_control_log(
                    path,
                    &format!(
                        "[jimubots-shell] 控制 API 已监听 http://{LOOPBACK_BIND_HOST}:{}",
                        handle.port()
                    ),
                );
            }
            Some(handle)
        }
        Err(err) => {
            let warn = format!(
                "[jimubots-shell] WARN: 控制 API 未启用（{err}），壳子继续正常启动"
            );
            eprintln!("{warn}");
            if let Some(path) = log_path {
                append_control_log(path, &warn);
            }
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::sync::atomic::AtomicUsize;
    use std::time::Instant;

    fn send_loopback_http(port: u16, raw_request: &str) -> (u16, String) {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2))
            .expect("connect control api loopback");
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

        stream
            .write_all(raw_request.as_bytes())
            .expect("write raw http request");
        stream.flush().expect("flush raw http request");

        let mut raw_resp = Vec::new();
        stream
            .read_to_end(&mut raw_resp)
            .expect("read raw http response");

        let split = raw_resp
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("http response header separator");
        let head = String::from_utf8_lossy(&raw_resp[..split]);
        let body = String::from_utf8_lossy(&raw_resp[split + 4..]).to_string();
        let status_code = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .expect("http status code");
        (status_code, body)
    }

    #[test]
    fn parse_http_request_and_route_dispatch_cover_all_routes() {
        let req_health = parse_http_request(b"GET /shell/health?ts=123 HTTP/1.1\r\nHost: 127.0.0.1:30185")
            .expect("parse health");
        assert_eq!(req_health.method, "GET");
        assert_eq!(req_health.path, "/shell/health");
        assert_eq!(
            route_request(&req_health.method, &req_health.path),
            ControlRoute::Health
        );

        let req_shutdown = parse_http_request(b"post /shell/shutdown HTTP/1.1\r\nContent-Length: 0")
            .expect("parse shutdown");
        assert_eq!(req_shutdown.method, "POST");
        assert_eq!(
            route_request(&req_shutdown.method, &req_shutdown.path),
            ControlRoute::Shutdown
        );

        let req_reload = parse_http_request(b"POST /shell/reload HTTP/1.1")
            .expect("parse reload");
        assert_eq!(
            route_request(&req_reload.method, &req_reload.path),
            ControlRoute::Reload
        );

        let req_notify = parse_http_request(b"POST /shell/notify HTTP/1.1")
            .expect("parse notify");
        assert_eq!(
            route_request(&req_notify.method, &req_notify.path),
            ControlRoute::Notify
        );

        let req_open = parse_http_request(b"POST /shell/open-window HTTP/1.1\r\nOrigin: http://127.0.0.1:30186")
            .expect("parse open-window");
        assert_eq!(req_open.origin.as_deref(), Some("http://127.0.0.1:30186"));
        assert_eq!(
            route_request(&req_open.method, &req_open.path),
            ControlRoute::OpenWindow
        );

        let req_theme = parse_http_request(b"POST /shell/theme HTTP/1.1\r\nOrigin: http://127.0.0.1:30186")
            .expect("parse theme");
        assert_eq!(
            route_request(&req_theme.method, &req_theme.path),
            ControlRoute::Theme
        );

        let req_unknown = parse_http_request(b"GET /unknown/path HTTP/1.1")
            .expect("parse unknown");
        assert_eq!(
            route_request(&req_unknown.method, &req_unknown.path),
            ControlRoute::NotFound
        );

        // 非 POST 请求绝不能误触发 shutdown / reload / notify / open-window / theme
        assert_eq!(
            route_request("GET", "/shell/shutdown"),
            ControlRoute::MethodNotAllowed("POST")
        );
        assert_eq!(
            route_request("GET", "/shell/reload"),
            ControlRoute::MethodNotAllowed("POST")
        );
        assert_eq!(
            route_request("GET", "/shell/notify"),
            ControlRoute::MethodNotAllowed("POST")
        );
        assert_eq!(
            route_request("GET", "/shell/open-window"),
            ControlRoute::MethodNotAllowed("POST, OPTIONS")
        );
        assert_eq!(
            route_request("GET", "/shell/theme"),
            ControlRoute::MethodNotAllowed("POST, OPTIONS")
        );
        assert_eq!(
            route_request("POST", "/shell/health"),
            ControlRoute::MethodNotAllowed("GET")
        );

        assert!(parse_http_request(b"").is_err());
        assert!(parse_http_request(b"BROKEN_LINE").is_err());
        assert!(parse_http_request(b"GET /shell/health FTP/1.0").is_err());
    }

    #[test]
    fn loopback_peer_check_rejects_non_loopback_with_403() {
        let local_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51234);
        let local_v6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 51235);
        let lan_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 88)), 51236);
        let zero_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 51237);

        assert!(is_loopback_peer(&local_v4));
        assert!(is_loopback_peer(&local_v6));
        assert!(!is_loopback_peer(&lan_v4));
        assert!(!is_loopback_peer(&zero_v4));

        let reload_hits = Arc::new(AtomicUsize::new(0));
        let shutdown_hits = Arc::new(AtomicUsize::new(0));
        let ctx = ControlContext::new(ControlCallbacks {
            shell_version: "0.8.001".to_string(),
            server_port: Arc::new(|| 30186),
            on_reload: {
                let c = Arc::clone(&reload_hits);
                Arc::new(move || {
                    c.fetch_add(1, Ordering::SeqCst);
                })
            },
            on_shutdown: {
                let c = Arc::clone(&shutdown_hits);
                Arc::new(move || {
                    c.fetch_add(1, Ordering::SeqCst);
                })
            },
            on_notify: Arc::new(|_| true),
            on_open_window: Arc::new(|_| OpenWindowOutcome {
                ok: true,
                label: Some("ext-demo".to_string()),
                kind: Some("external".to_string()),
                url: Some("https://example.com/".to_string()),
                reused: Some(false),
                reason: None,
            }),
            on_theme: Arc::new(|p| ThemeOutcome {
                ok: true,
                theme: p.theme,
                backdrop: p.backdrop,
                applied: "fallback".to_string(),
                degraded: false,
                changed: false,
                forced: None,
                reason: None,
            }),
        });

        let req = ControlHttpRequest {
            method: "POST".to_string(),
            path: "/shell/shutdown".to_string(),
            host: Some("127.0.0.1:30185".to_string()),
            origin: None,
            sec_fetch_site: None,
            body: String::new(),
        };
        let (resp, should_shutdown) = dispatch_for_peer(&lan_v4, &req, &ctx);
        assert_eq!(resp.status_code, 403);
        assert_eq!(resp.body, r#"{"ok":false,"error":"forbidden"}"#);
        assert!(!should_shutdown);
        assert_eq!(reload_hits.load(Ordering::SeqCst), 0);
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn loopback_http_server_handles_health_reload_shutdown_and_404() {
        assert_eq!(DEFAULT_SHELL_CONTROL_PORT, 30185);

        let reload_hits = Arc::new(AtomicUsize::new(0));
        let shutdown_hits = Arc::new(AtomicUsize::new(0));
        let handle = try_start_control_api(
            0,
            ControlCallbacks {
                shell_version: "0.8.001".to_string(),
                server_port: Arc::new(|| 30186),
                on_reload: {
                    let c = Arc::clone(&reload_hits);
                    Arc::new(move || {
                        c.fetch_add(1, Ordering::SeqCst);
                    })
                },
                on_shutdown: {
                    let c = Arc::clone(&shutdown_hits);
                    Arc::new(move || {
                        c.fetch_add(1, Ordering::SeqCst);
                    })
                },
                on_notify: Arc::new(|_| true),
                on_open_window: Arc::new(|_| OpenWindowOutcome {
                    ok: true,
                    label: None,
                    kind: None,
                    url: None,
                    reused: None,
                    reason: None,
                }),
                on_theme: Arc::new(|p| ThemeOutcome {
                    ok: true,
                    theme: p.theme,
                    backdrop: p.backdrop,
                    applied: "fallback".to_string(),
                    degraded: false,
                    changed: false,
                    forced: None,
                    reason: None,
                }),
            },
        )
        .expect("start control api on ephemeral loopback port");

        let port = handle.port();
        assert!(port > 0);

        // 1. GET /shell/health -> 200
        let (status, body) = send_loopback_http(
            port,
            &format!("GET /shell/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: keep-alive\r\n\r\n"),
        );
        assert_eq!(status, 200);
        assert_eq!(
            body,
            r#"{"ok":true,"shellVersion":"0.8.001","serverPort":30186}"#
        );

        // 2. POST /shell/reload -> 200 且触发 reload 回调
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/reload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(status, 200);
        assert_eq!(body, r#"{"ok":true,"reloaded":true}"#);
        assert_eq!(reload_hits.load(Ordering::SeqCst), 1);

        // 3. 未知路径 -> 404
        let (status, body) = send_loopback_http(
            port,
            &format!("GET /shell/does-not-exist HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        );
        assert_eq!(status, 404);
        assert_eq!(body, r#"{"ok":false,"error":"not_found"}"#);

        // 4. GET /shell/shutdown -> 405 且不触发退出
        let (status, _) = send_loopback_http(
            port,
            &format!("GET /shell/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        );
        assert_eq!(status, 405);
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 0);

        // 5. POST /shell/shutdown -> 立即返 200，并在约 100ms 后触发退出回调
        let req_started = Instant::now();
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"
            ),
        );
        assert_eq!(status, 200);
        assert_eq!(body, r#"{"ok":true,"shuttingDown":true}"#);

        let deadline = Instant::now() + Duration::from_secs(2);
        while shutdown_hits.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 1);
        assert!(
            req_started.elapsed() >= Duration::from_millis(80),
            "shutdown 回调应在 100ms 延迟后触发"
        );

        drop(handle);
    }

    #[test]
    fn start_control_api_warns_and_does_not_fail_when_port_is_occupied() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).expect("bind occupied port");
        let port = occupied.local_addr().expect("local addr").port();

        let log_dir = std::env::temp_dir().join(format!(
            "jimubots-control-api-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&log_dir);
        let log_path = log_dir.join("shell-control.log");

        let handle = start_control_api(
            port,
            ControlCallbacks {
                shell_version: "0.8.001".to_string(),
                server_port: Arc::new(|| 30186),
                on_reload: Arc::new(|| {}),
                on_shutdown: Arc::new(|| {}),
                on_notify: Arc::new(|_| true),
                on_open_window: Arc::new(|_| OpenWindowOutcome {
                    ok: true,
                    label: None,
                    kind: None,
                    url: None,
                    reused: None,
                    reason: None,
                }),
                on_theme: Arc::new(|p| ThemeOutcome {
                    ok: true,
                    theme: p.theme,
                    backdrop: p.backdrop,
                    applied: "fallback".to_string(),
                    degraded: false,
                    changed: false,
                    forced: None,
                    reason: None,
                }),
            },
            Some(&log_path),
        );
        assert!(handle.is_none(), "端口已被占用时应告警跳过且返回 None");

        let logged = fs::read_to_string(&log_path).expect("read control log");
        assert!(logged.contains("WARN"));

        drop(occupied);
        let _ = fs::remove_dir_all(&log_dir);
    }

    #[test]
    fn shell_notify_endpoint_validates_payload_and_dispatches_callback() {
        let captured = Arc::new(std::sync::Mutex::new(Vec::<NotifyPayload>::new()));
        let captured_cb = Arc::clone(&captured);
        let handle = try_start_control_api(
            0,
            ControlCallbacks {
                shell_version: "0.8.001".to_string(),
                server_port: Arc::new(|| 30186),
                on_reload: Arc::new(|| {}),
                on_shutdown: Arc::new(|| {}),
                on_notify: Arc::new(move |payload| {
                    if let Ok(mut guard) = captured_cb.lock() {
                        guard.push(payload);
                    }
                    true
                }),
                on_open_window: Arc::new(|_| OpenWindowOutcome {
                    ok: true,
                    label: None,
                    kind: None,
                    url: None,
                    reused: None,
                    reason: None,
                }),
                on_theme: Arc::new(|p| ThemeOutcome {
                    ok: true,
                    theme: p.theme,
                    backdrop: p.backdrop,
                    applied: "fallback".to_string(),
                    degraded: false,
                    changed: false,
                    forced: None,
                    reason: None,
                }),
            },
        )
        .expect("start control api for notify test");

        let port = handle.port();

        // 1. 合法 POST /shell/notify 返回 200 并透传清洗后的标题/正文/URL（含超长截断检验）
        let long_title = "标".repeat(150);
        let long_body = "正".repeat(600);
        let valid_json = format!(
            r#"{{"title":"{long_title}","body":"{long_body}","url":"https://127.0.0.1:30186/ctlist/"}}"#
        );
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/notify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{valid_json}",
                valid_json.len()
            ),
        );
        assert_eq!(status, 200);
        assert_eq!(body, r#"{"ok":true,"delivered":true}"#);

        let received = captured.lock().expect("lock captured").clone();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].title.chars().count(), MAX_NOTIFY_TITLE_CHARS);
        assert_eq!(received[0].body.chars().count(), MAX_NOTIFY_BODY_CHARS);
        assert_eq!(
            received[0].url.as_deref(),
            Some("https://127.0.0.1:30186/ctlist/")
        );

        // 2. 非法 JSON -> 400 invalid_payload
        let bad_json = "{not-valid-json";
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/notify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\n\r\n{bad_json}",
                bad_json.len()
            ),
        );
        assert_eq!(status, 400);
        assert_eq!(body, r#"{"ok":false,"error":"invalid_payload"}"#);

        // 3. title 与 body 双空 -> 400 invalid_payload
        let empty_payload = r#"{"title":"   ","body":""}"#;
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/notify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\n\r\n{empty_payload}",
                empty_payload.len()
            ),
        );
        assert_eq!(status, 400);
        assert_eq!(body, r#"{"ok":false,"error":"invalid_payload"}"#);

        // 4. 非法 URL 协议（仅允许 http:// 或 https://）-> 400 invalid_payload
        let bad_url_payload = r#"{"title":"提醒","body":"正文","url":"javascript:alert(1)"}"#;
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/notify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\n\r\n{bad_url_payload}",
                bad_url_payload.len()
            ),
        );
        assert_eq!(status, 400);
        assert_eq!(body, r#"{"ok":false,"error":"invalid_payload"}"#);

        // 5. GET /shell/notify -> 405 Method Not Allowed
        let (status, body) = send_loopback_http(
            port,
            &format!("GET /shell/notify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        );
        assert_eq!(status, 405);
        assert_eq!(body, r#"{"ok":false,"error":"method_not_allowed"}"#);

        // 确认失败请求均未触发回调
        assert_eq!(captured.lock().expect("lock captured").len(), 1);
        drop(handle);
    }

    #[test]
    fn shell_open_window_endpoint_validates_origin_cors_and_payload() {
        let captured = Arc::new(std::sync::Mutex::new(Vec::<OpenWindowPayload>::new()));
        let captured_cb = Arc::clone(&captured);
        let handle = try_start_control_api(
            0,
            ControlCallbacks {
                shell_version: "0.8.029".to_string(),
                server_port: Arc::new(|| 30186),
                on_reload: Arc::new(|| {}),
                on_shutdown: Arc::new(|| {}),
                on_notify: Arc::new(|_| true),
                on_open_window: Arc::new(move |payload| {
                    if payload.url.starts_with("javascript:") {
                        return OpenWindowOutcome {
                            ok: false,
                            label: None,
                            kind: None,
                            url: None,
                            reused: None,
                            reason: Some("已拦截不安全协议：javascript:".to_string()),
                        };
                    }
                    if let Ok(mut guard) = captured_cb.lock() {
                        guard.push(payload.clone());
                    }
                    OpenWindowOutcome {
                        ok: true,
                        label: Some("prog-aobb-12345678".to_string()),
                        kind: Some("program".to_string()),
                        url: Some(payload.url),
                        reused: Some(false),
                        reason: None,
                    }
                }),
                on_theme: Arc::new(|p| ThemeOutcome {
                    ok: true,
                    theme: p.theme,
                    backdrop: p.backdrop,
                    applied: "fallback".to_string(),
                    degraded: false,
                    changed: false,
                    forced: None,
                    reason: None,
                }),
            },
        )
        .expect("start control api for open-window test");

        let port = handle.port();

        // 1. 合法来源 + 合法 payload -> 200
        let valid_json = r#"{"url":"http://127.0.0.1:30098/","title":"AOBB 控制台","name":"aobb-console"}"#;
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/open-window HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:30186\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{valid_json}",
                valid_json.len()
            ),
        );
        assert_eq!(status, 200);
        assert!(body.contains(r#""ok":true"#));
        assert!(body.contains(r#""label":"prog-aobb-12345678""#));

        // 2. OPTIONS 预检受信任来源 -> 204
        let (status, _) = send_loopback_http(
            port,
            &format!(
                "OPTIONS /shell/open-window HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:30186\r\n\r\n"
            ),
        );
        assert_eq!(status, 204);

        // 3. 外站 Origin -> 403 forbidden_origin（防外链窗 CSRF）
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/open-window HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nContent-Length: {}\r\n\r\n{valid_json}",
                valid_json.len()
            ),
        );
        assert_eq!(status, 403);
        assert_eq!(body, r#"{"ok":false,"error":"forbidden_origin"}"#);

        // 4. 回调拦截危险 URL -> 400
        let bad_url = r#"{"url":"javascript:alert(1)"}"#;
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/open-window HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\n\r\n{bad_url}",
                bad_url.len()
            ),
        );
        assert_eq!(status, 400);
        assert!(body.contains(r#""ok":false"#));

        assert_eq!(captured.lock().expect("lock captured").len(), 1);
        drop(handle);
    }

    #[test]
    fn shell_theme_endpoint_validates_origin_cors_backdrop_and_fallback() {
        let captured = Arc::new(std::sync::Mutex::new(Vec::<ThemeRequestPayload>::new()));
        let captured_cb = Arc::clone(&captured);
        let handle = try_start_control_api(
            0,
            ControlCallbacks {
                shell_version: "0.8.032".to_string(),
                server_port: Arc::new(|| 30186),
                on_reload: Arc::new(|| {}),
                on_shutdown: Arc::new(|| {}),
                on_notify: Arc::new(|_| true),
                on_open_window: Arc::new(|_| OpenWindowOutcome {
                    ok: true,
                    label: None,
                    kind: None,
                    url: None,
                    reused: None,
                    reason: None,
                }),
                on_theme: Arc::new(move |payload| {
                    if let Ok(mut guard) = captured_cb.lock() {
                        guard.push(payload.clone());
                    }
                    ThemeOutcome {
                        ok: true,
                        theme: payload.theme,
                        backdrop: payload.backdrop,
                        applied: "fallback".to_string(),
                        degraded: payload.backdrop != BackdropKind::None,
                        changed: true,
                        forced: None,
                        reason: Some("test_fallback".to_string()),
                    }
                }),
            },
        )
        .expect("start control api for theme test");

        let port = handle.port();

        // 1. 合法受信任 Origin + mica -> 200
        let valid_json = r#"{"theme":"dark","backdrop":"mica"}"#;
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/theme HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:30186\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{valid_json}",
                valid_json.len()
            ),
        );
        assert_eq!(status, 200);
        assert!(body.contains(r#""ok":true"#));
        assert!(body.contains(r#""applied":"fallback""#));
        assert!(body.contains(r#""backdrop":"mica""#));

        // 2. OPTIONS 预检受信任来源 -> 204
        let (status, _) = send_loopback_http(
            port,
            &format!(
                "OPTIONS /shell/theme HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://tauri.localhost\r\n\r\n"
            ),
        );
        assert_eq!(status, 204);

        // 3. 外站 Origin -> 403 forbidden_origin
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/theme HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nContent-Length: {}\r\n\r\n{valid_json}",
                valid_json.len()
            ),
        );
        assert_eq!(status, 403);
        assert_eq!(body, r#"{"ok":false,"error":"forbidden_origin"}"#);

        // 4. 非法 backdrop 值 -> 400 invalid_backdrop（不允许猜值）
        let bad_backdrop = r#"{"theme":"dark","backdrop":"frosted99"}"#;
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/theme HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:30186\r\nContent-Length: {}\r\n\r\n{bad_backdrop}",
                bad_backdrop.len()
            ),
        );
        assert_eq!(status, 400);
        assert_eq!(body, r#"{"ok":false,"error":"invalid_backdrop"}"#);

        // 5. GET /shell/theme -> 405
        let (status, _) = send_loopback_http(
            port,
            &format!("GET /shell/theme HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        );
        assert_eq!(status, 405);

        assert_eq!(captured.lock().expect("lock captured").len(), 1);
        drop(handle);
    }

    #[test]
    fn host_allowlist_and_sec_fetch_site_block_dns_rebinding_and_csrf() {
        assert!(is_allowed_loopback_host("127.0.0.1:30185"));
        assert!(is_allowed_loopback_host("127.0.0.1"));
        assert!(is_allowed_loopback_host("localhost:30185"));
        assert!(is_allowed_loopback_host("LOCALHOST"));
        assert!(is_allowed_loopback_host("[::1]:30185"));
        assert!(is_allowed_loopback_host("[::1]"));

        assert!(!is_allowed_loopback_host("evil.com:30185"));
        assert!(!is_allowed_loopback_host("127.0.0.1.evil.com:30185"));
        assert!(!is_allowed_loopback_host("127.0.0.1:0"));
        assert!(!is_allowed_loopback_host("127.0.0.1:abc"));
        assert!(!is_allowed_loopback_host(""));
        assert!(!is_allowed_loopback_host("192.168.1.10:30185"));

        let reload_hits = Arc::new(AtomicUsize::new(0));
        let handle = try_start_control_api(
            0,
            ControlCallbacks {
                shell_version: "0.8.046".to_string(),
                server_port: Arc::new(|| 30186),
                on_reload: {
                    let c = Arc::clone(&reload_hits);
                    Arc::new(move || {
                        c.fetch_add(1, Ordering::SeqCst);
                    })
                },
                on_shutdown: Arc::new(|| {}),
                on_notify: Arc::new(|_| true),
                on_open_window: Arc::new(|_| OpenWindowOutcome {
                    ok: true,
                    label: None,
                    kind: None,
                    url: None,
                    reused: None,
                    reason: None,
                }),
                on_theme: Arc::new(|p| ThemeOutcome {
                    ok: true,
                    theme: p.theme,
                    backdrop: p.backdrop,
                    applied: "fallback".to_string(),
                    degraded: false,
                    changed: false,
                    forced: None,
                    reason: None,
                }),
            },
        )
        .expect("start control api for host & sec-fetch-site test");

        let port = handle.port();

        // 1. 合法 Host: 127.0.0.1:30185 / localhost / [::1] + same-site 正常放行 200
        for valid_host in [
            "127.0.0.1:30185",
            &format!("127.0.0.1:{port}"),
            "localhost:30185",
            "[::1]:30185",
        ] {
            let (status, body) = send_loopback_http(
                port,
                &format!(
                    "GET /shell/health HTTP/1.1\r\nHost: {valid_host}\r\nSec-Fetch-Site: same-site\r\n\r\n"
                ),
            );
            assert_eq!(status, 200, "valid host must pass: {valid_host}");
            assert!(body.contains(r#""ok":true"#));
        }

        // 2. DNS Rebinding 伪造 Host: evil.com:30185 -> 403 forbidden_host，且绝不执行回调
        let (status, body) = send_loopback_http(
            port,
            "POST /shell/reload HTTP/1.1\r\nHost: evil.com:30185\r\nContent-Length: 0\r\n\r\n",
        );
        assert_eq!(status, 403);
        assert_eq!(body, r#"{"ok":false,"error":"forbidden_host"}"#);
        assert_eq!(reload_hits.load(Ordering::SeqCst), 0);

        // 3. 缺失 Host 头 -> 403 forbidden_host
        let (status, body) = send_loopback_http(port, "GET /shell/health HTTP/1.1\r\n\r\n");
        assert_eq!(status, 403);
        assert_eq!(body, r#"{"ok":false,"error":"forbidden_host"}"#);

        // 4. 跨站 CSRF Sec-Fetch-Site: cross-site（即使 Host 为合法回环）-> 403 forbidden_cross_site
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "POST /shell/reload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Site: cross-site\r\nContent-Length: 0\r\n\r\n"
            ),
        );
        assert_eq!(status, 403);
        assert_eq!(body, r#"{"ok":false,"error":"forbidden_cross_site"}"#);
        assert_eq!(reload_hits.load(Ordering::SeqCst), 0);

        // 5. GET 请求带 Sec-Fetch-Site: cross-site 同样拦截 -> 403
        let (status, body) = send_loopback_http(
            port,
            &format!(
                "GET /shell/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nSec-Fetch-Site: cross-site\r\n\r\n"
            ),
        );
        assert_eq!(status, 403);
        assert_eq!(body, r#"{"ok":false,"error":"forbidden_cross_site"}"#);

        drop(handle);
    }
}
