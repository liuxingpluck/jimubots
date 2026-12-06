//! 原生窗口目标分类器与导航隔离辅助模块：
//! 将所有前端/WebView 跳转统一划分为同源站内（`jb-*`）、本机第三方回环（`prog-*`）、受控外链（`ext-*`）或拒绝（`Blocked`），
//! 彻底取代系统默认浏览器跳转并阻断不安全协议与 SSRF/运维端口自环访问。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};

/// 单个壳子实例同时允许打开的受控外链窗口上限（防止 `window.open` 风暴耗尽资源）。
pub const MAX_EXT_WINDOWS: usize = 8;

/// URL 最大允许长度。
const MAX_NATIVE_URL_CHARS: usize = 4096;

/// 原生窗口分类标识（供前端与控制 API 返回结构化类型）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeWindowKind {
    SameOrigin,
    Loopback,
    External,
}

impl NativeWindowKind {
    /// 返回给前端与 HTTP JSON 的稳定字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SameOrigin => "same_origin",
            Self::Loopback => "program",
            Self::External => "external",
        }
    }
}

/// 统一目标 URL 分类结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeTarget {
    SameOrigin { url: String },
    Loopback { url: String },
    External { url: String },
    Blocked { reason: String },
}

/// 判断端口是否命中 JimuBots 专属运维保护段（`30085~30089` / `30185~30189`）。
pub fn is_blocked_ops_port(port: u16) -> bool {
    (30085..=30089).contains(&port) || (30185..=30189).contains(&port)
}

fn normalize_host_literal(raw_host: &str) -> String {
    let trimmed = raw_host.trim().to_ascii_lowercase();
    trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&trimmed)
        .to_string()
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
    {
        return true;
    }
    let o = ip.octets();
    // 100.64.0.0/10 (CGNAT)
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        return true;
    }
    // 192.0.0.0/24 (IETF protocol assignments), 192.0.2.0/24 (TEST-NET-1)
    if o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2) {
        return true;
    }
    // 198.18.0.0/15 (benchmarking), 198.51.100.0/24 (TEST-NET-2), 203.0.113.0/24 (TEST-NET-3)
    if (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)
    {
        return true;
    }
    // 240.0.0.0/4 (reserved)
    o[0] >= 240
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    if let Some(mapped_v4) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(mapped_v4);
    }
    let segs = ip.segments();
    // fc00::/7 (Unique Local)
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // fe80::/10 (Link-Local)
    (segs[0] & 0xffc0) == 0xfe80
}

/// 判断主机名或 IP 字面量是否为本机回环地址。
pub fn is_loopback_host(raw_host: &str) -> bool {
    let clean = normalize_host_literal(raw_host);
    if clean == "localhost" || clean.ends_with(".localhost") {
        return true;
    }
    match clean.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .map(|mapped| mapped.is_loopback())
                    .unwrap_or(false)
        }
        Err(_) => false,
    }
}

/// 判断非回环目标主机是否命中私网、链路本地、元数据或内网保留域名。
pub fn is_blocked_non_public_host(raw_host: &str) -> bool {
    let clean = normalize_host_literal(raw_host);
    if clean.is_empty() {
        return true;
    }
    if clean == "localhost"
        || clean.ends_with(".localhost")
        || clean.ends_with(".local")
        || clean.ends_with(".internal")
        || clean.ends_with(".lan")
        || clean.ends_with(".home.arpa")
    {
        return true;
    }
    match clean.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => is_blocked_ipv4(v4),
        Ok(IpAddr::V6(v6)) => is_blocked_ipv6(v6),
        Err(_) => false,
    }
}

/// 统一分类待打开目标地址（支持传入当前运行档案的控制端口与试跑端口，所有原生窗口入口的唯一真相源）。
pub fn classify_native_target_with_ports(
    raw_url: &str,
    server_port: u16,
    control_port: u16,
    trial_port: u16,
) -> NativeTarget {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return NativeTarget::Blocked {
            reason: "目标地址不能为空".to_string(),
        };
    }
    if trimmed.chars().count() > MAX_NATIVE_URL_CHARS {
        return NativeTarget::Blocked {
            reason: "目标地址长度超出安全上限".to_string(),
        };
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return NativeTarget::Blocked {
            reason: "目标地址包含非法空白或控制字符".to_string(),
        };
    }

    let Ok(parsed) = tauri::Url::parse(trimmed) else {
        return NativeTarget::Blocked {
            reason: "无效的 URL 格式".to_string(),
        };
    };

    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return NativeTarget::Blocked {
            reason: format!("已拦截不安全协议：{scheme}:"),
        };
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return NativeTarget::Blocked {
            reason: "禁止在地址中内嵌账号或密码".to_string(),
        };
    }

    let Some(host) = parsed.host_str() else {
        return NativeTarget::Blocked {
            reason: "URL 缺少有效主机名".to_string(),
        };
    };

    if is_loopback_host(host) {
        let port = parsed.port_or_known_default().unwrap_or(80);
        if scheme == "http" && port == server_port {
            return NativeTarget::SameOrigin {
                url: parsed.to_string(),
            };
        }
        if is_blocked_ops_port(port) || port == control_port || port == trial_port {
            return NativeTarget::Blocked {
                reason: format!("已拦截本机运维保护端口：{port}"),
            };
        }
        return NativeTarget::Loopback {
            url: parsed.to_string(),
        };
    }

    if is_blocked_non_public_host(host) {
        return NativeTarget::Blocked {
            reason: format!("外链窗口禁止访问内网或受限主机：{host}"),
        };
    }

    NativeTarget::External {
        url: parsed.to_string(),
    }
}

/// 统一分类待打开目标地址（所有原生窗口入口与拦截钩子的唯一真相源）。
pub fn classify_native_target(raw_url: &str, server_port: u16) -> NativeTarget {
    classify_native_target_with_ports(
        raw_url,
        server_port,
        crate::supervisor::DEFAULT_SHELL_CONTROL_PORT,
        crate::supervisor::DEFAULT_TRIAL_PORT,
    )
}

/// 判断主窗口与 `jb-*` 同源站内窗口是否允许直接导航到目标 URL。
pub fn is_main_navigation_allowed(url: &tauri::Url, server_port: u16) -> bool {
    let scheme = url.scheme();
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower_host = normalize_host_literal(host);

    if scheme == "tauri" && lower_host == "localhost" {
        return true;
    }
    if (scheme == "http" || scheme == "https") && lower_host == "tauri.localhost" {
        return true;
    }
    if scheme == "http"
        && matches!(lower_host.as_str(), "127.0.0.1" | "localhost" | "::1")
        && url.port_or_known_default() == Some(server_port)
    {
        return true;
    }
    false
}

/// 判断两个 URL 是否保持完全相同的 `(scheme, normalized_host, port)`（供 `prog-*` 窗口锁域）。
pub fn is_same_origin_url(base: &tauri::Url, candidate: &tauri::Url) -> bool {
    let (Some(base_host), Some(cand_host)) = (base.host_str(), candidate.host_str()) else {
        return false;
    };
    base.scheme() == candidate.scheme()
        && normalize_host_literal(base_host) == normalize_host_literal(cand_host)
        && base.port_or_known_default() == candidate.port_or_known_default()
}

fn fnv1a_32(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in input.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn sanitize_label_slug(raw: &str, max_len: usize) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= max_len {
            break;
        }
    }
    slug.trim_matches('-').to_string()
}

/// 为 JimuBots 同源站内页生成确定性窗口标签（前缀 `jb-`）。
pub fn build_jb_window_label(normalized_url: &str, title_hint: Option<&str>) -> String {
    let hash = fnv1a_32(normalized_url);
    let fallback_path = tauri::Url::parse(normalized_url)
        .ok()
        .map(|u| u.path().to_string())
        .unwrap_or_default();
    let slug_source = title_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_path.as_str());
    let clean_slug = sanitize_label_slug(slug_source, 20);
    if clean_slug.is_empty() {
        format!("jb-{hash:08x}")
    } else {
        format!("jb-{clean_slug}-{hash:08x}")
    }
}

/// 为第三方回环服务页生成确定性窗口标签（前缀 `prog-`）。
pub fn build_loopback_window_label(normalized_url: &str, name_hint: Option<&str>) -> String {
    if let Some(clean_name) = name_hint.map(str::trim).filter(|s| !s.is_empty()) {
        return crate::supervisor::build_program_window_label(clean_name);
    }
    let hash = fnv1a_32(normalized_url);
    let host_port = tauri::Url::parse(normalized_url)
        .ok()
        .map(|u| {
            let h = u.host_str().unwrap_or("local");
            let p = u.port_or_known_default().unwrap_or(80);
            format!("{h}-{p}")
        })
        .unwrap_or_else(|| "local".to_string());
    let clean_slug = sanitize_label_slug(&host_port, 20);
    if clean_slug.is_empty() {
        format!("prog-{hash:08x}")
    } else {
        format!("prog-{clean_slug}-{hash:08x}")
    }
}

/// 为受控外部网站生成确定性窗口标签（前缀 `ext-`）。
pub fn build_ext_window_label(normalized_url: &str) -> String {
    let hash = fnv1a_32(normalized_url);
    format!("ext-{hash:08x}")
}

/// 按给定品牌显示名称推导原生窗口标题：外链窗口强制附带真实域名以防钓鱼伪装。
pub fn derive_window_title_with_brand(
    kind: NativeWindowKind,
    parsed_url: &tauri::Url,
    title_hint: Option<&str>,
    brand_name: &str,
) -> String {
    let host = parsed_url.host_str().unwrap_or("unknown");
    let clean_hint = title_hint.map(str::trim).filter(|s| !s.is_empty());
    let clean_brand = {
        let trimmed = brand_name.trim();
        if trimmed.is_empty() {
            "积木AI"
        } else {
            trimmed
        }
    };
    match kind {
        NativeWindowKind::External => match clean_hint {
            Some(hint) if !hint.eq_ignore_ascii_case(host) => {
                let short_hint: String = hint.chars().take(40).collect();
                format!("外链 · {host} · {short_hint}")
            }
            _ => format!("外链 · {host}"),
        },
        NativeWindowKind::Loopback => match clean_hint {
            Some(hint) => hint.to_string(),
            None => format!("本地服务 · {host}:{}", parsed_url.port_or_known_default().unwrap_or(80)),
        },
        NativeWindowKind::SameOrigin => match clean_hint {
            Some(hint) => hint.to_string(),
            None => clean_brand.to_string(),
        },
    }
}

/// 推导原生窗口标题：外链窗口强制附带真实域名以防钓鱼伪装。
pub fn derive_window_title(
    kind: NativeWindowKind,
    parsed_url: &tauri::Url,
    title_hint: Option<&str>,
) -> String {
    derive_window_title_with_brand(kind, parsed_url, title_hint, "积木AI")
}

/// 跨平台主窗口默认外观策略（Windows 保持无边框自绘零改动，macOS 启用原生交通灯标题栏与阴影）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeWindowChromeConfig {
    pub main_decorations: bool,
    pub main_shadow: bool,
    pub macos_overlay_titlebar: bool,
}

/// 返回当前编译目标平台的原生窗口默认外观策略（纯函数，Windows 行为 100% 保持原样）。
pub fn platform_window_chrome_config() -> NativeWindowChromeConfig {
    #[cfg(windows)]
    {
        NativeWindowChromeConfig {
            main_decorations: false,
            main_shadow: false,
            macos_overlay_titlebar: false,
        }
    }
    #[cfg(target_os = "macos")]
    {
        NativeWindowChromeConfig {
            main_decorations: true,
            main_shadow: true,
            macos_overlay_titlebar: true,
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        NativeWindowChromeConfig {
            main_decorations: true,
            main_shadow: true,
            macos_overlay_titlebar: false,
        }
    }
}

/// 计算受控外链与第三方回环页使用的独立零 C 盘 WebView2 数据目录（`<dataDir>/cache/webview2-ext`）。
pub fn resolve_ext_webview2_dir(main_webview2_dir: &Path) -> PathBuf {
    main_webview2_dir
        .parent()
        .unwrap_or(main_webview2_dir)
        .join("webview2-ext")
}

/// 跨平台别名：解析外链与第三方回环页使用的独立 WebView 数据目录。
pub fn resolve_ext_webview_data_dir(main_webview_dir: &Path) -> PathBuf {
    resolve_ext_webview2_dir(main_webview_dir)
}

/// 校验允许通过 Tauri IPC 调用窗口控制与原生开窗命令的窗口标签（仅限 `main` 与 `jb-*`）。
pub fn is_trusted_ipc_label(label: &str) -> bool {
    label == "main" || label.starts_with("jb-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_native_target_covers_all_security_branches() {
        // 1. 同源 JimuBots 页面 -> SameOrigin (jb-*)
        assert_eq!(
            classify_native_target("http://127.0.0.1:30186/ctlist/?item=1", 30186),
            NativeTarget::SameOrigin {
                url: "http://127.0.0.1:30186/ctlist/?item=1".to_string()
            }
        );
        assert_eq!(
            classify_native_target("http://localhost:30186/arch/", 30186),
            NativeTarget::SameOrigin {
                url: "http://localhost:30186/arch/".to_string()
            }
        );

        // 2. 本机第三方回环（AOBB :30098、FRPC :7400）-> Loopback (prog-*)
        assert_eq!(
            classify_native_target("http://127.0.0.1:30098/", 30186),
            NativeTarget::Loopback {
                url: "http://127.0.0.1:30098/".to_string()
            }
        );
        assert_eq!(
            classify_native_target("http://127.0.0.1:7400/static/", 30186),
            NativeTarget::Loopback {
                url: "http://127.0.0.1:7400/static/".to_string()
            }
        );

        // 3. 本机运维保护端口 -> Blocked
        for port in [30185u16, 30187, 30188, 30189, 30085, 30089] {
            let url = format!("http://127.0.0.1:{port}/");
            assert!(
                matches!(classify_native_target(&url, 30186), NativeTarget::Blocked { .. }),
                "运维端口 {port} 必须被拦截"
            );
        }

        // 4. 危险协议 / 协议处理器 -> Blocked
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "file:///C:/Windows/win.ini",
            "data:text/html,<h1>x</h1>",
            "vbscript:msgbox(1)",
            "cmd://calc",
            "ms-settings:windowsupdate",
            "mailto:boss@example.com",
            "xmpp:user@example.com",
            "ircs://irc.example.com/room",
            "tel:+8613800138000",
            "http://user:pass@example.com/",
        ] {
            assert!(
                matches!(classify_native_target(bad, 30186), NativeTarget::Blocked { .. }),
                "非法目标 {bad} 必须被拦截"
            );
        }

        // 5. 私网 / 元数据 / CGNAT / IPv4-mapped IPv6 -> Blocked
        for ssrf in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/",
            "http://10.0.0.1/",
            "http://192.168.1.1/",
            "http://172.16.0.5/",
            "http://100.64.0.1/",
            "http://0.0.0.0:8080/",
            "http://[fe80::1]/",
            "http://[fc00::1]/",
            "http://nas.local/",
            "http://service.internal/",
            "http://router.lan/",
        ] {
            assert!(
                matches!(classify_native_target(ssrf, 30186), NativeTarget::Blocked { .. }),
                "私网/受限地址 {ssrf} 必须被拦截"
            );
        }

        // 6. 公网 http/https -> External (ext-*)
        assert_eq!(
            classify_native_target("https://docs.rs/tauri/latest/tauri/", 30186),
            NativeTarget::External {
                url: "https://docs.rs/tauri/latest/tauri/".to_string()
            }
        );
    }

    #[test]
    fn main_navigation_guard_pins_to_app_and_current_server_port() {
        let app_url = tauri::Url::parse("tauri://localhost/index.html").unwrap();
        let win_app_url = tauri::Url::parse("http://tauri.localhost/index.html").unwrap();
        let main_url = tauri::Url::parse("http://127.0.0.1:30186/#/chat").unwrap();
        let local_host_url = tauri::Url::parse("http://localhost:30186/").unwrap();
        let other_port_url = tauri::Url::parse("http://127.0.0.1:30098/").unwrap();
        let ext_url = tauri::Url::parse("https://example.com/").unwrap();

        assert!(is_main_navigation_allowed(&app_url, 30186));
        assert!(is_main_navigation_allowed(&win_app_url, 30186));
        assert!(is_main_navigation_allowed(&main_url, 30186));
        assert!(is_main_navigation_allowed(&local_host_url, 30186));
        assert!(!is_main_navigation_allowed(&other_port_url, 30186));
        assert!(!is_main_navigation_allowed(&ext_url, 30186));
        assert!(is_main_navigation_allowed(
            &tauri::Url::parse("http://127.0.0.1:30189/").unwrap(),
            30189
        ));
    }

    #[test]
    fn window_labels_and_ipc_trust_are_isolated() {
        let jb = build_jb_window_label("http://127.0.0.1:30186/ctlist/", Some("ctlist"));
        let prog = build_loopback_window_label("http://127.0.0.1:30098/", Some("aobb-console"));
        let ext = build_ext_window_label("https://example.com/");

        assert!(jb.starts_with("jb-"));
        assert!(prog.starts_with("prog-"));
        assert!(ext.starts_with("ext-"));
        assert!(is_trusted_ipc_label("main"));
        assert!(is_trusted_ipc_label(&jb));
        assert!(!is_trusted_ipc_label(&prog));
        assert!(!is_trusted_ipc_label(&ext));
    }

    #[test]
    fn ext_webview2_dir_stays_beside_main_cache() {
        let main_dir = PathBuf::from("./jimubotsData/cache/webview2");
        let ext_dir = resolve_ext_webview2_dir(&main_dir);
        assert_eq!(ext_dir, PathBuf::from("./jimubotsData/cache/webview2-ext"));
        assert_eq!(resolve_ext_webview_data_dir(&main_dir), ext_dir);
    }

    #[test]
    fn platform_window_chrome_config_matches_host_os() {
        let cfg = platform_window_chrome_config();
        #[cfg(windows)]
        {
            assert!(!cfg.main_decorations);
            assert!(!cfg.main_shadow);
            assert!(!cfg.macos_overlay_titlebar);
        }
        #[cfg(target_os = "macos")]
        {
            assert!(cfg.main_decorations);
            assert!(cfg.main_shadow);
            assert!(cfg.macos_overlay_titlebar);
        }
    }

    #[test]
    fn classify_native_target_with_ports_allows_s8_30086_and_blocks_ops_ports() {
        assert_eq!(
            classify_native_target_with_ports("http://127.0.0.1:30086/ctlist/", 30086, 30085, 30089),
            NativeTarget::SameOrigin {
                url: "http://127.0.0.1:30086/ctlist/".to_string()
            }
        );
        for blocked in [30085u16, 30089, 30185, 30186, 30189] {
            let url = format!("http://127.0.0.1:{blocked}/");
            assert!(
                matches!(
                    classify_native_target_with_ports(&url, 30086, 30085, 30089),
                    NativeTarget::Blocked { .. }
                ),
                "port {blocked} must be blocked"
            );
        }
        let parsed = tauri::Url::parse("http://127.0.0.1:30086/").unwrap();
        assert_eq!(
            derive_window_title_with_brand(NativeWindowKind::SameOrigin, &parsed, None, "积木AI S8"),
            "积木AI S8"
        );
    }
}
