// Release 构建禁止弹出黑色控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::ExitCode;

use jimubots_shell_lib::supervisor::{
    bootstrap_portable_env, parse_cli_args, resolve_current_shell_profile, ShellProfile,
    SHELL_VERSION,
};

fn format_version_line(profile: &ShellProfile) -> String {
    if profile.is_isolated {
        format!("JimuBots Shell v{SHELL_VERSION} ({})", profile.exe_stem)
    } else {
        format!("JimuBots Shell v{SHELL_VERSION}")
    }
}

fn format_help_text(profile: &ShellProfile) -> String {
    let bin_name = if cfg!(windows) {
        format!("{}.exe", profile.exe_stem)
    } else {
        profile.exe_stem.clone()
    };
    format!(
        "{} — 极简零业务桌面壳子\n\n\
         用法:\n  {bin_name} [--data <目录>] [--port <端口>] [--tray] [--version] [--help]\n\n\
         默认档案:\n  数据目录: {}\n  主服务端口: {}\n  控制端口: {}\n  后端二进制: {}",
        format_version_line(profile),
        profile.default_data_dir,
        profile.default_server_port,
        profile.default_control_port,
        profile.backend_binary_name(),
    )
}

fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let cli = match parse_cli_args(&raw_args) {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("[jimubots-shell] 参数错误：{err}");
            return ExitCode::from(2);
        }
    };

    if cli.show_version {
        let profile = resolve_current_shell_profile();
        println!("{}", format_version_line(&profile));
        return ExitCode::SUCCESS;
    }
    if cli.show_help {
        let profile = resolve_current_shell_profile();
        println!("{}", format_help_text(&profile));
        return ExitCode::SUCCESS;
    }

    // 必须在 tauri::Builder 初始化 WebView2 之前锁定零 C 盘环境变量！
    let config = match bootstrap_portable_env(&cli) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[jimubots-shell] 初始化便携环境失败：{err}");
            return ExitCode::FAILURE;
        }
    };

    jimubots_shell_lib::run(config);
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use jimubots_shell_lib::supervisor::resolve_shell_profile;

    #[test]
    fn version_and_help_format_reflect_shell_profile() {
        let legacy = resolve_shell_profile("jimubots");
        assert_eq!(format_version_line(&legacy), format!("JimuBots Shell v{SHELL_VERSION}"));
        let legacy_help = format_help_text(&legacy);
        assert!(legacy_help.contains("jimubotsData"));
        assert!(legacy_help.contains("30186"));

        let s8 = resolve_shell_profile("jimubotsS8");
        assert_eq!(
            format_version_line(&s8),
            format!("JimuBots Shell v{SHELL_VERSION} (jimubotsS8)")
        );
        let s8_help = format_help_text(&s8);
        assert!(s8_help.contains("jimubotsS8"));
        assert!(s8_help.contains("jimubotsDataS8"));
        assert!(s8_help.contains("30086"));
        assert!(s8_help.contains("30085"));
    }
}
