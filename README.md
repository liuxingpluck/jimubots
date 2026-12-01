<div align="center">

# 🧱 积木 AI · JimuBots

**规则优先、极简骨架、模块化可插拔、原生安全焊死的新一代本地优先 AI Agent 协同平台**

[![Release](https://img.shields.io/github/v/release/liuxingpluck/jimubots?color=2563eb&label=Release)](https://github.com/liuxingpluck/jimubots/releases)
[![Build All Platforms](https://img.shields.io/github/actions/workflow/status/liuxingpluck/jimubots/release.yml?label=CI%20Build)](https://github.com/liuxingpluck/jimubots/actions/workflows/release.yml)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%201.3%2B%20%7C%20Tauri%20v2-10b981)](#技术架构)
[![Core Skeleton](https://img.shields.io/badge/Core%20Skeleton-480%2F600%20LOC-7c3aed)](#核心设计理念)
[![Security](https://img.shields.io/badge/Security-SEC--01%20~%20SEC--05-ef4444)](#安全底线)

**简体中文** | [English](./README_EN.md)

</div>

---

## ✨ 什么是 JimuBots（积木 AI）？

**JimuBots（积木 AI）** 是一套以**「极简核心骨架 + 万物皆可搭积木插拔」**为核心哲学的桌面与服务端一体化 AI Agent 平台：

- **🪶 极简四件套内核（480 / 600 行纯代码硬红线）**：基于 `Cordis 4` 依赖注入与 `Fastify 5` 构建，核心骨架严格仅保留 `Main` / `Resources` / `Sessions` / `Tools` 四个文件，由自动化 ESLint 与骨架审计门禁实时守护，永不膨胀成难以维护的巨石。
- **🧩 12+ 独立可插拔积木插件**：存储（SQLite/Drizzle）、多模型路由（`@earendil-works/pi-ai` + 多供应商独立代理与故障自动回退）、飞书多应用协同、统一消息中继（Relay）、蜂群子会话（Swarm）、记忆系统（JimuMem）、任务清单（CTList）、双链知识库（KB）、系统 1/2 双环快决策引擎（JEV）全部按需装配。
- **🗺️ 交互式两级无限架构画布（ArchCanvas）**：内置全景 8 大功能区 ⇄ 插件内部函数级深层画布，支持**实时因果链路快照**、**分步动画导览（Before → After 变量实测对比）**与在线插件需求编排。
- **🖥️ Tauri v2 轻壳 + Bun 单文件 Sidecar**：复用系统原生 WebView，内存占用极低；支持 **macOS（Apple Silicon & Intel）**、**Windows（零 C 盘写入绿色便携版）**、**Linux（桌面端 + 无头服务端）** 全平台分发，并具备后端无感热更新能力。
- **🛡️ 原生焊死的 P0 安全底线（SEC-01 ~ SEC-05）**：远端鉴权强制令牌、防 `X-Forwarded-For` 伪造、工作区路径防穿越、SSRF 私网与云元数据阻断、日志与上下文全链路密钥自动脱敏。

---

## 📸 架构总览

<p align="center">
  <img src="./docs/arch-01-four-domains.png" alt="JimuBots Four Domains Architecture" width="90%" />
</p>

<details>
<summary>点击展开更多架构蓝图（插件全集 & P0 安全护城河）</summary>

<p align="center">
  <img src="./docs/arch-06-plugins-catalog.png" alt="JimuBots Plugins Catalog" width="90%" />
  <br />
  <img src="./docs/arch-07-security-sec01-sec05.png" alt="JimuBots Security SEC-01 to SEC-05" width="90%" />
</p>

</details>

---

## 📦 下载与快速使用（普通用户）

前往 **[GitHub Releases 页面](https://github.com/liuxingpluck/jimubots/releases)** 下载对应平台的预编译干净发行版（所有发行版均由 GitHub Actions 自动零泄露构建，附带 `SHA256SUMS.txt` 校验码）：

| 平台 | 推荐下载包 | 启动方式 |
| --- | --- | --- |
| **macOS Apple Silicon (M1/M2/M3/M4)** | `JimuBots-v*-macos-arm64.dmg` | 打开 `.dmg`，将「积木AI.app」拖入 `Applications` |
| **macOS Intel (x86_64)** | `JimuBots-v*-macos-x64.dmg` | 打开 `.dmg`，将「积木AI.app」拖入 `Applications` |
| **Windows (x64)** | `JimuBots-v*-windows-x64-portable.zip` | 解压到任意非系统盘目录，双击 `jimubots.exe`（零 C 盘写入） |
| **Linux Desktop (x64)** | `JimuBots-v*-linux-x64-desktop.tar.gz` | 解压后运行 `./jimubots` |
| **Linux Server (x64 无头服务端)** | `JimuBots-v*-linux-x64-server.tar.gz` | 解压后运行 `./runtime/jimubots-server serve --data ./jimubotsData` |

> **macOS 首次运行提示（未公证预览包）**：  
> 如系统提示「无法验证开发者」或「已损坏，无法打开」，在终端执行一行命令解除隔离属性即可：
> ```bash
> xattr -cr "/Applications/积木AI.app"
> ```

### 首次配置

所有公开安装包均**零内置密钥**，首次使用只需任选其一：
1. 启动后在界面「设置 → 模型供应商」中填入你自己的 API Key；
2. 或复制 `jimubotsData/config.example.yaml` 为 `jimubotsData/config.yaml`，按注释配置模型供应商（支持按供应商独立设置 `proxy` 代理地址）。

---

## 🛠️ 开发者快速上手

### 环境要求
- **Bun** `>= 1.3.14`
- **Node.js** `>= 22.19.0`（用于 ESLint 10 与 TypeScript 类型检查）
- **Rust** `>= 1.77.2` + Tauri v2 CLI（仅构建桌面壳子时需要）

### 本地开发与测试

```bash
# 1. 安装依赖
bun install

# 2. 复制示例配置（仅本地使用，已被 .gitignore 忽略）
mkdir -p jimubotsData
cp config.example.yaml jimubotsData/config.yaml

# 3. 构建全部前端静态资源
bun web/Build_Web.ts
bun apps/checklist/Build_Checklist.ts
bun apps/knowledge/web/Build_Kb.ts
bun apps/playground/Build_Playground.ts
bun apps/workbench/Build_Web.ts

# 4. 运行全套质量与安全门禁（ESLint 规则 + 480/600 骨架审计 + TS 类型检查 + 340+ 自动化测试）
npm run check:rules
npm run typecheck
bun test

# 5. 启动本地服务（默认仅监听 127.0.0.1:30186）
bun run dev
```

### 编译后端单文件二进制

```bash
# 按当前操作系统编译单文件 jimubots-server
bun scripts/Build.ts

# 或指定目标平台交叉编译
bun scripts/Build.ts --target bun-darwin-arm64 --skip-checks
bun scripts/Build.ts --target bun-windows-x64 --skip-checks
bun scripts/Build.ts --target bun-linux-x64 --skip-checks
```

---

## 🧩 技术架构与核心目录

```text
jimubots/
├── src/
│   ├── Main.ts                 # 核心四件套 ①：Cordis 4 根容器与生命周期
│   ├── core/
│   │   ├── Resources.ts        # 核心四件套 ②：受控资源与安全路径封装
│   │   ├── Sessions.ts         # 核心四件套 ③：统一会话与树形消息模型
│   │   └── Tools.ts            # 核心四件套 ④：工具注册表与角色隔离
│   ├── plugins/                # 12+ 独立积木插件（db / auth / agent-core / feishu / relay / jev-decision 等）
│   └── utils/                  # NetProxy 独立代理、Security 脱敏与 SSRF 防护
├── web/                        # 主 Web 聊天台 + 交互式两级架构画布（ArchCanvas + 分步导览）
├── apps/
│   ├── shell/                  # Tauri v2 + Rust 零业务极简桌面壳子（托盘、监督器、热换版）
│   ├── checklist/              # CTList 协同任务清单前端
│   ├── knowledge/              # 双链知识库与关系图谱独立服务
│   ├── playground/             # X 光上下文透视与 Payload Diff 调试台
│   └── workbench/              # 同源开发工作台
├── scripts/                    # 跨平台编译（Build.ts）、macOS 打包（Package_Mac.ts）、零泄露扫描（Export_Clean_Release.ts）
├── ztools/                     # 自定义 ESLint 规则插件（JM001~JM012）与核心骨架审计器
└── tests/                      # 59 个测试文件、340+ 端到端与红队安全单测
```

---

## 🛡️ 安全底线

JimuBots 在架构层而非提示词层强制执行以下 P0 安全规则（详见 [SECURITY.md](./SECURITY.md)）：

- **SEC-01 鉴权隔离**：默认仅绑定 `127.0.0.1`；所有远端请求严格校验真实 Socket IP 与 `Bearer` 令牌，强制防御 `X-Forwarded-For` 伪造，区分 `boss_admin` / `member` / `guest` / `worker_relay` 权限边界。
- **SEC-02 零密钥泄露**：全链路日志、错误响应、上下文快照与开源导出脚本内置正则脱敏与 `Export_Clean_Release --check-only` 零泄露 CI 门禁。
- **SEC-03 工作区沙箱**：文件与工具操作严格锁定在已绑定的工作区目录内，阻断路径穿越与符号链接逃逸。
- **SEC-04 审批与人工门禁**：高危工具与浏览器自动化（登录 / 验证码 / 支付 / 不可逆操作）硬触发人工确认拦截。
- **SEC-05 SSRF 防护**：内置私网 IP、环回运维端口段及云元数据地址（`169.254.169.254` 等）确定性拦截。

---

## 🤝 参与贡献与变更记录

- 贡献规范与工程约束（JM001~JM012）：请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)
- 版本演进历史：请查看 [CHANGELOG.md](./CHANGELOG.md)
- 安全漏洞披露流程：请查看 [SECURITY.md](./SECURITY.md)

---

<div align="center">
  Built with 🧱 by JimuBots Contributors
</div>
