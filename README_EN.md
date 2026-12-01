<div align="center">

# 🧱 JimuBots (积木 AI)

**A rules-first, local-first, modular AI Agent platform with a minimal core skeleton and built-in P0 security guardrails.**

[![Release](https://img.shields.io/github/v/release/liuxingpluck/jimubots?color=2563eb&label=Release)](https://github.com/liuxingpluck/jimubots/releases)
[![Build All Platforms](https://img.shields.io/github/actions/workflow/status/liuxingpluck/jimubots/release.yml?label=CI%20Build)](https://github.com/liuxingpluck/jimubots/actions/workflows/release.yml)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%201.3%2B%20%7C%20Tauri%20v2-10b981)](#architecture--repository-layout)
[![Core Skeleton](https://img.shields.io/badge/Core%20Skeleton-480%2F600%20LOC-7c3aed)](#what-is-jimubots)
[![Security](https://img.shields.io/badge/Security-SEC--01%20~%20SEC--05-ef4444)](#security-guardrails)

[简体中文](./README.md) | **English**

</div>

---

## ✨ What is JimuBots?

**JimuBots** is a desktop and headless-server AI Agent collaboration platform designed like building blocks (**"minimal immutable core + hot-pluggable capability modules"**):

- **🪶 Minimal 4-File Core Skeleton (480 / 600 LOC hard budget)**: Powered by `Cordis 4` dependency injection and `Fastify 5`. The core consists strictly of `Main`, `Resources`, `Sessions`, and `Tools`, continuously enforced by custom ESLint rules (`JM001–JM012`) and an automated skeleton line-budget gate.
- **🧩 12+ Modular Plugins**: SQLite/Drizzle persistence, multi-provider LLM routing (`@earendil-works/pi-ai` with per-provider HTTP proxy & automatic fallback), multi-app Feishu/Lark integration, unified message relay, swarm sub-sessions, persistent memory (`JimuMem`), collaborative task lists (`CTList`), bi-directional knowledge graph (`KB`), and a System-1/System-2 fast-decision browser loop (`jev-decision`).
- **🗺️ Two-Level Interactive Architecture Canvas (`ArchCanvas`)**: Zoom seamlessly from a panoramic 8-zone system overview into function-level plugin blueprints, complete with live telemetry snapshots and an animated step-by-step causal walkthrough player (`Before → After` live state diffs).
- **🖥️ Lightweight Tauri v2 Shell + Bun Sidecar**: Uses the OS native WebView for a tiny memory footprint with zero-downtime backend hot-swapping. Ships across **macOS (Apple Silicon & Intel)**, **Windows (zero-C-drive portable ZIP)**, and **Linux (Desktop & Headless Server)**.
- **🛡️ Native P0 Security Guardrails (`SEC-01` – `SEC-05`)**: Strict socket-IP authentication (immune to `X-Forwarded-For` spoofing), workspace path sandboxing, SSRF blocking, human-in-the-loop approval gates, and automated zero-leak CI scanning.

---

## 📸 Architecture Overview

<p align="center">
  <img src="./docs/arch-01-four-domains.png" alt="JimuBots Four Domains Architecture" width="90%" />
</p>

<details>
<summary>Expand additional blueprints (Plugin Catalog & P0 Security Boundaries)</summary>

<p align="center">
  <img src="./docs/arch-06-plugins-catalog.png" alt="JimuBots Plugins Catalog" width="90%" />
  <br />
  <img src="./docs/arch-07-security-sec01-sec05.png" alt="JimuBots Security SEC-01 to SEC-05" width="90%" />
</p>

</details>

---

## 📦 Download & Quick Start

Download pre-built, zero-secret releases from the **[GitHub Releases page](https://github.com/liuxingpluck/jimubots/releases)** (built automatically via GitHub Actions with `SHA256SUMS.txt` verification):

| Platform | Recommended Package | How to Run |
| --- | --- | --- |
| **macOS Apple Silicon (M1–M4)** | `JimuBots-v*-macos-arm64.dmg` | Open `.dmg` and drag the app into `Applications` |
| **macOS Intel (x86_64)** | `JimuBots-v*-macos-x64.dmg` | Open `.dmg` and drag the app into `Applications` |
| **Windows (x64)** | `JimuBots-v*-windows-x64-portable.zip` | Extract anywhere on a non-system drive and launch `jimubots.exe` |
| **Linux Desktop (x64)** | `JimuBots-v*-linux-x64-desktop.tar.gz` | Extract and run `./jimubots` |
| **Linux Headless Server (x64)** | `JimuBots-v*-linux-x64-server.tar.gz` | Extract and run `./runtime/jimubots-server serve --data ./jimubotsData` |

> **macOS Gatekeeper Note (unsigned preview builds)**:  
> If macOS warns about an unidentified developer or damaged app on first launch, clear the quarantine attribute in Terminal:
> ```bash
> xattr -cr "/Applications/积木AI.app"
> ```

### First-Time Configuration

Public builds ship with **zero embedded secrets**. To connect your own AI providers:
1. Open the app and configure your provider API keys in **Settings → Providers**; or
2. Copy `jimubotsData/config.example.yaml` to `jimubotsData/config.yaml` and add your provider credentials (per-provider `proxy` is natively supported).

---

## 🛠️ Developer Guide

### Prerequisites
- **Bun** `>= 1.3.14`
- **Node.js** `>= 22.19.0` (for ESLint 10 & TypeScript type-checking)
- **Rust** `>= 1.77.2` + Tauri v2 CLI (only required when compiling the desktop shell)

### Local Setup & Verification

```bash
# 1. Install dependencies
bun install

# 2. Create a local config from the template (ignored by git)
mkdir -p jimubotsData
cp config.example.yaml jimubotsData/config.yaml

# 3. Build all frontend bundles
bun web/Build_Web.ts
bun apps/checklist/Build_Checklist.ts
bun apps/knowledge/web/Build_Kb.ts
bun apps/playground/Build_Playground.ts
bun apps/workbench/Build_Web.ts

# 4. Run full quality & security gates (ESLint + Skeleton Audit + Typecheck + 340+ tests)
npm run check:rules
npm run typecheck
bun test

# 5. Start the local server (bound to 127.0.0.1:30186 by default)
bun run dev
```

### Compile Single-File Backend Binary

```bash
# Compile for the current platform
bun scripts/Build.ts

# Or cross-compile for specific targets
bun scripts/Build.ts --target bun-darwin-arm64 --skip-checks
bun scripts/Build.ts --target bun-windows-x64 --skip-checks
bun scripts/Build.ts --target bun-linux-x64 --skip-checks
```

---

## 🧩 Architecture & Repository Layout

```text
jimubots/
├── src/
│   ├── Main.ts                 # Core #1: Cordis 4 container & app lifecycle
│   ├── core/
│   │   ├── Resources.ts        # Core #2: Scoped resource & path access
│   │   ├── Sessions.ts         # Core #3: Unified session & tree message model
│   │   └── Tools.ts            # Core #4: Role-scoped tool registry
│   ├── plugins/                # 12+ plugins (db, auth, agent-core, feishu, relay, jev-decision, etc.)
│   └── utils/                  # Per-provider NetProxy, redaction & SSRF protection
├── web/                        # Main Web Chat UI + Interactive Two-Level ArchCanvas
├── apps/
│   ├── shell/                  # Zero-business-logic Tauri v2 Rust shell (tray, supervisor, hot-swap)
│   ├── checklist/              # CTList collaborative task board UI
│   ├── knowledge/              # Bi-directional Markdown knowledge base & graph server
│   ├── playground/             # Context X-Ray topology & payload diff inspector
│   └── workbench/              # Same-origin developer workbench
├── scripts/                    # Cross-platform build, macOS packaging & zero-leak CI scanner
├── ztools/                     # Custom ESLint rules (JM001–JM012) & skeleton line-budget auditor
└── tests/                      # 59 test suites, 340+ E2E & red-team security tests
```

---

## 🛡️ Security Guardrails

JimuBots enforces security at the architecture layer rather than relying solely on prompts (see [SECURITY.md](./SECURITY.md)):

- **SEC-01 Authentication & Role Isolation**: Binds strictly to `127.0.0.1` by default; non-loopback traffic requires verified `Bearer` tokens checked against the real socket IP (`X-Forwarded-For` ignored), with strict role scopes (`boss_admin`, `member`, `guest`, `worker_relay`).
- **SEC-02 Zero Secret Leakage**: Automatic redaction across logs, error payloads, and telemetry snapshots, plus a mandatory `Export_Clean_Release --check-only` zero-leak CI gate.
- **SEC-03 Workspace Sandboxing**: All file & tool operations are confined to bound workspace roots, blocking traversal and symlink escapes.
- **SEC-04 Approval & Human Gates**: High-risk tool invocations and sensitive browser states (login, CAPTCHA, checkout, destructive actions) pause deterministically for human confirmation.
- **SEC-05 SSRF Protection**: Blocks private networks, reserved loopback ops ports, and cloud metadata endpoints (`169.254.169.254`).

---

## 🤝 Contributing & Changelog

- Coding standards & custom rules (`JM001–JM012`): [CONTRIBUTING.md](./CONTRIBUTING.md)
- Release history: [CHANGELOG.md](./CHANGELOG.md)
- Vulnerability reporting: [SECURITY.md](./SECURITY.md)

---

<div align="center">
  Built with 🧱 by JimuBots Contributors
</div>
