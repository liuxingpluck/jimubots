# Contributing to JimuBots / 贡献指南

Thank you for your interest in contributing to **JimuBots**! JimuBots is a rules-first, microkernel-based multi-agent bot platform built on Cordis 4, Fastify 5, React 19, and TypeScript.

欢迎参与 **JimuBots** 开源贡献！请先了解以下开发环境、架构红线、代码规范与 PR 验收清单。

---

## 1. Development Environment / 开发环境

### Prerequisites（运行环境要求）
- **Node.js**: `>= 22.19.0`
- **Bun**: `>= 1.3.14`
- **Git**: latest stable version

### Quick Setup（本地启动）
```bash
# 1. Install dependencies
bun install

# 2. Create a local config inside the default data directory (never commit real tokens/keys; override data dir via `--data <dir>`)
mkdir -p jimubotsData && cp config.example.yaml jimubotsData/config.yaml

# 3. Start the local server (defaults to 127.0.0.1:30186; pass `--data <dir>` to customize data directory)
bun run dev

# 4. Build the self-contained web console bundle (dist/web/, zero external CDN)
bun web/Build_Web.ts
```

> **Windows (PowerShell) Note**: On Windows PowerShell 5.1, invoke `npm.cmd`, `npx.cmd`, and `bun.cmd` (for example `npm.cmd run check:rules` and `bun.cmd test`), and chain commands with `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }` instead of `&&`.

---

## 2. Architecture Redlines / 架构红线

### Minimal Microkernel Budget (`480 / 600` Pure-Code Lines)
JimuBots enforces a strict microkernel boundary across its **4 core skeleton files**:
- `src/Main.ts`
- `src/Resources.ts`
- `src/Sessions.ts`
- `src/Tools.ts`

1. **Pure-code line cap**: The combined non-comment, non-blank line count of these 4 files must remain **≤ 600 lines** (current baseline: **480 / 600** lines).
2. **One-way dependency**: Core skeleton files must **never** import from `src/plugins/**`.
3. **Plugin-first extensibility**: New capabilities belong in modular Cordis plugins under `src/plugins/` ordered via `inject` / `optionalInject` DAG dependencies.

Verify anytime with:
```bash
npm run check:skeleton
```

### Zero Runtime Legacy Table Migration（零运行期旧表迁移原则）
- Never run `ALTER TABLE` or destructive schema migrations on existing SQLite tables during runtime startup.
- New persistence features must use additive, standalone tables (`CREATE TABLE IF NOT EXISTS ...`, such as `kb_links` in `src/plugins/knowledge/BacklinkIndex.ts`) or explicit offline migration tooling (`npm run db:migrate`).

### Open-Source Cleanliness（开源净度规范）
All source code, UI strings, comments, tests, and documentation must remain 100% generic open-source material:
- No personal names, internal project codenames, private domains, private LAN IP addresses, local workstation drive paths, or real API keys/tokens.

---

## 3. Coding Standards & ESLint Gate (`JM001`–`JM012`) / 代码规范与门禁

JimuBots runs ESLint 10 Flat Config (`eslint.config.mjs`) with 12 custom rules (`ztools/eslint-plugin-jimubots/`) set to **`error`** (0 errors required):

| Rule | Enforcement Summary |
| --- | --- |
| `JM001` | No ternary operator (`? :`); use explicit `if` guards or lookup maps. |
| `JM002` | No `else` / `else if`; prefer early returns and flat control flow. |
| `JM003` | No `switch` statements; use `Record` / `Map` lookup tables. |
| `JM004` | Single-line `if (...) return ...;` without braces; all other `if`/loops require braces. |
| `JM005` | Clean blank-line rhythm: blank line after guard-if groups, between top-level declarations, no 3+ blank lines. |
| `JM006` | Namespace imports (`import * as foo from '...'`), `import type` for types, explicit `.ts` extensions on relative imports. |
| `JM007` | No hardcoded machine-specific absolute paths in source literals. |
| `JM008` | Use `getXxx` naming instead of `xxxOf`. |
| `JM009` | Max line width **120 characters**; no nested `await` inside call arguments. |
| `JM010` | Enforce skeleton one-way dependency and 600-line pure-code budget. |
| `JM011` | Aligned trailing `/** ... */` comments on `src/` interface/type members. |
| `JM012` | JSDoc (`/** ... */`) required on all `src/` functions and class methods (including `private` and constructors). |

Additional conventions:
- Prefer **single-object input parameters** (`fn(input: MyInput)`) for functions with 2+ options or public APIs.
- Keep `web/` and `apps/` bundles **zero external CDN** (all styles/fonts/assets bundled locally).

---

## 4. Running Checks & Tests / 运行规则检查与单元测试

Run the full verification suite before opening a PR:

```bash
# 1. ESLint JM001–JM012 + 4-file skeleton budget check (must exit 0)
npm run check:rules

# 2. Backend & test TypeScript strict typecheck
npm run typecheck

# 3. Frontend TypeScript strict typecheck
npx tsc --noEmit -p web/tsconfig.web.json

# 4. Build frontend bundle (dist/web/)
bun web/Build_Web.ts

# 5. Run ESLint rule self-tests and unit/integration test suites
npm run test:rules
bun test
```

Targeted test examples:
```bash
bun test tests/Security_RedTeam.test.ts
bun test web/tests/CausalArch.test.ts web/tests/ChatWeb.test.ts
```

---

## 5. Pull Request Checklist / PR 提交清单

Before submitting a Pull Request, please verify every item:

- [ ] **Scope**: Changes are focused, minimal, and avoid unrelated refactors.
- [ ] **Rules Gate**: `npm run check:rules` passes with **0 errors** (including `JM001`–`JM012` and skeleton ≤ 600 pure-code lines).
- [ ] **Type Safety**: `npm run typecheck` and (if `web/` changed) `npx tsc --noEmit -p web/tsconfig.web.json` pass cleanly.
- [ ] **Frontend Build**: If UI or `web/` files changed, `bun web/Build_Web.ts` succeeds with zero external CDN references.
- [ ] **Database Safety**: Zero runtime `ALTER TABLE` migrations on legacy tables.
- [ ] **Security**: Auth checks, credential redaction, path sandboxing, and SSRF guards are preserved and covered by tests (see [SECURITY.md](./SECURITY.md)).
- [ ] **Tests**: New behavior or bug fixes include automated unit/regression tests and `bun test` passes.
- [ ] **Open-Source Hygiene**: Diff contains no personal info, private domains/IPs, local machine paths, secrets, or internal slang.
