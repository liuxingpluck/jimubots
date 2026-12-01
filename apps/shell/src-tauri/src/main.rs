// Release 构建禁止弹出黑色控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::ExitCode;

use jimubots_shell_lib::supervisor::{bootstrap_portable_env, parse_cli_args, SHELL_VERSION};

fn print_help() {
    println!(
        "JimuBots Shell v{SHELL_VERSION} — 极简零业务桌面壳子\n\n\
         用法:\n  jimubots.exe [--data <目录>] [--port <端口>] [--tray] [--version] [--help]"
    );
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
        println!("JimuBots Shell v{SHELL_VERSION}");
        return ExitCode::SUCCESS;
    }
    if cli.show_help {
        print_help();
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
