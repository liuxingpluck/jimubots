# JimuBots（积木Bot）可执行编码规则宪法（RULES MANIFEST）

> **最高原则：规则优先于提示词（Rules as Executable Code）。**
> 全部 12 条硬规则均以标准 **ESLint 10 + typescript-eslint 8** 插件实现（`ztools/eslint-plugin-jimubots/` + `eslint.config.mjs`），VSCode 编辑时即刻标红，CLI 一键跑 `npm run lint` / `npm run check:rules` 验证 **0 error**。

## 规则总表（`JM001`–`JM012`）

| 编号 | ESLint 规则名 | 检查器位置 | 一句话红线 |
| --- | --- | --- | --- |
| `JM001` | `jimubots/jm001-no-ternary` | `ztools/eslint-plugin-jimubots/rules/jm001-jm005.mjs` | 禁止一切三元运算符（`ConditionalExpression`），改写为清晰 `if` 早返回或显式变量 |
| `JM002` | `jimubots/jm002-no-else` | `ztools/eslint-plugin-jimubots/rules/jm001-jm005.mjs` | 禁止一切 `else` 与 `else if`，一律用卫语句早返回拍平控制流 |
| `JM003` | `jimubots/jm003-no-switch` | `ztools/eslint-plugin-jimubots/rules/jm001-jm005.mjs` | 禁止一切 `switch` 语句，一律用查表对象 / `Map` 或早返回分派 |
| `JM004` | `jimubots/jm004-single-line-guard-if` | `ztools/eslint-plugin-jimubots/rules/jm001-jm005.mjs` | 单句简单 `return`（单行 ≤ 100 字符）必须写单行无大括号；其余所有 `if` 体与全部循环体必须加 `{ ... }` |
| `JM005` | `jimubots/jm005-blank-line-rhythm` | `ztools/eslint-plugin-jimubots/rules/jm001-jm005.mjs` | 单行守卫 `if (...) return ...;` 组后接同级语句必须空一行；顶层函数/类间须有空行；禁连续 ≥ 3 空行 |
| `JM006` | `jimubots/jm006-namespace-import-and-ext` | `ztools/eslint-plugin-jimubots/rules/jm006-jm010.mjs` | 运行时导入必须用 `import * as x`，纯类型必须用 `import type`；相对导入必须带 `.ts`/`.mjs` 扩展名 |
| `JM007` | `jimubots/jm007-no-abs-path` | `ztools/eslint-plugin-jimubots/rules/jm006-jm010.mjs` | 源码字符串/模板字面量严禁硬编码盘符或机器绝对路径 |
| `JM008` | `jimubots/jm008-naming-get-prefix` | `ztools/eslint-plugin-jimubots/rules/jm006-jm010.mjs` | 禁止声明 `xxxOf` 风格取值函数（如 `roleOf`），统一使用 `getXxx` |
| `JM009` | `jimubots/jm009-line-width-and-readability` | `ztools/eslint-plugin-jimubots/rules/jm006-jm010.mjs` | 单行超过 120 字符报错；函数调用参数内禁止直接嵌套 `await` |
| `JM010` | `jimubots/jm010-skeleton-boundary` | `ztools/eslint-plugin-jimubots/rules/jm006-jm010.mjs` + `ztools/check-rules/Check_Skeleton.ts` | `src/` 非 `plugins/` 骨架严禁反向导入 `src/plugins/*`（仅允许 `src/Main.ts` 装配 `src/plugins/Index.ts`）；主线骨架 4 文件去注释纯代码合计 ≤ 600 行（注释与空行不计入） |
| `JM011` | `jimubots/member-trailing-comment` | `ztools/eslint-plugin-jimubots/rules/jm011.mjs` | `src/**/*.ts` 接口/类型成员必须在同行末尾加 `/** 中文说明 */`（≥95 字符签名允许占上一行）；连续行尾注释须纵列对齐（`+4` 呼吸空格，超 120 时 `+2`），支持 `npm run lint:fix` 自动对齐 |
| `JM012` | `jimubots/require-function-jsdoc` | `ztools/eslint-plugin-jimubots/rules/jm012.mjs` | `src/**/*.ts` 全部函数、类方法（含 `public`/`protected`/`private` 与 `constructor`）及顶层导出函数必须在紧邻上方附带有效 `/** ... */` JSDoc 注释 |

---

## 领域前缀清晰命名规范（老板 #737 拍板）
- 拒绝 `configMap`、`rawNames`、`names`、`item`、`res`、`val`、`opts`、`cfg` 等脱离上下文的模糊泛化或过度缩写命名；
- 变量名须体现来源与用途（如 `pluginConfigMap`、`rawPluginNames`、`orderedPluginNames`、`pluginMountStatus`、`serveOptions`），并在关键局部变量与逻辑段旁附简洁中文注释（`//M` 或行尾注释）。

---

## 一键校验命令
- `npm run lint`：运行 ESLint 10 全量检查（含 `JM001`–`JM012`、`@eslint/js`、`typescript-eslint` 类型感知规则）
- `npm run lint:fix`：运行 `npm run lint -- --fix`（自动将 `src/` 连续行尾注释纵列对齐）
- `npm run check:skeleton`：输出主线四件套逐文件纯代码行数与含注释总行数，并强制校验纯代码合计 ≤ 600 行
- `npm run check:rules`：依次执行 `npm run lint && npm run check:skeleton`
- `npm run typecheck`：运行 `tsc --noEmit -p tsconfig.json`（`strict: true`）
- `npm test`：运行规则单测 + Stage 0/1 Cordis 闭环 + `SEC-01`–`SEC-05` 红军对抗单测

## 安全底线同步约束
所有代码与接口同时受 [`rules/SECURITY_INVARIANTS.md`](./SECURITY_INVARIANTS.md)（`SEC-01`–`SEC-05`）刚性约束。
