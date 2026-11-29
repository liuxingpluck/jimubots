# JimuBots（积木Bot）工程宪法（CLAUDE.md）

## 1. 最高工程原则：先跑 `npm run lint` 再谈交付
- 本仓库奉行 **「规则优先于提示词（Rules as Executable Code）」**。
- 所有 12 条编码与架构硬规则均已落盘为标准 **ESLint 10 + typescript-eslint 8** 插件（`ztools/eslint-plugin-jimubots/` + `eslint.config.mjs`），VSCode 开箱即冒红波浪线，详见 [`rules/RULES_MANIFEST.md`](./rules/RULES_MANIFEST.md)。
- **强制动作**：每次新增或修改代码后，必须运行 `npm run check:rules`（执行 `npm run lint && npm run check:skeleton`）、`npm run typecheck` 以及 `bun test`，**全部 0 errors 且单测全绿**，方可提交验收。

## 2. 老板 #709 拍板铁律（架构、独立性与开源库）
1. **必用 `Cordis 4` 插件容器**：顺着 `src7` 的成熟骨架模式白盒演进，核心服务与插件生命周期一律基于 `cordis@4.0.0-rc.12`（`Service`、`ctx.provide`、`ctx.inject`、`ctx.serial` 拦门关口、`ctx.emit` 通知事件）。
2. **彻底独立，严禁跨仓 `import src7`**：`jimubots` 是完全独立的新仓库，源码严禁任何 `import '../jmbots/src7/...'`；仅可将 `src7` 作为需求与设计参考，按 JimuBots 规则与安全底线在 `src/` 干净白盒重写。
3. **开源库铁律（重中之重）**：
   - **优先用成熟开源库，不要重复造轮子**（HTTP 一律用 `fastify`，YAML 一律用 `yaml`，规则一律接入 `eslint` + `typescript-eslint`）。
   - **仅允许直接使用 `src7` 已获预批的开源库清单**：`cordis@4.0.0-rc.12`、`fastify@5.12.7`、`yaml@2.9.1`、`@earendil-works/pi-ai@1.4.0`、`drizzle-orm@0.45.3`、`typescript@5.9.3`、`eslint@10.13.0`、`@eslint/js@10.0.1`、`typescript-eslint@8.71.2`、`eslint-config-prettier@10.1.8`、`prettier@3.9.10`、`globals@17.13.0`、`@types/node@24.10.1`、`@types/bun@1.3.14`（以及 `src7/package.json` 已列明的其它依赖）。
   - **严禁擅自引入清单之外的任何新开源库**；如确有高价值新库需求，先向老板报备，**若老板 10 分钟未回复，允许用隔离轻量试跑脚本实测对比选型**（效果不好当场抛弃，不死等卡住进度）。
   - **数据库铁律（Stage 2 起严格执行）**：全部数据库操作一律使用 `drizzle-orm`（严禁业务插件散写方言绑定裸 SQL）；默认落于 `jimubotsData/data/` 的 SQLite，但必须在 `src/plugins/db/` 层做好驱动与 Schema 边界隔离，面向将来平滑扩展 MySQL 等多数据库。
   - **`#762` 数据库版本守卫与离线迁移铁律（严禁运行期在线升级）**：
     - 业务启动代码**只保留最新版表结构**，严禁在业务启动路径内保留 V1→V2 在线 `ALTER TABLE`、旧版列探测或 `ensureMetaColumn` 自动升级逻辑；
     - 数据库极简版本表 `schema_version`（`component` 主键、`version` 整数、`updated_at` 毫秒时间戳）作为唯一结构版本真相源：
       1. **全新空库**：直接建最新版表结构，并向 `schema_version` 写入当前期望版本号；
       2. **同版本老库**：`schema_version` 版本号一致则正常启动；
       3. **旧库缺失 `schema_version` 或版本号不匹配**：**立刻 Fail-Fast 报错退出且绝不修改旧库**，明确引导用户运行独立离线迁移命令 `bun scripts/Db_Migrate.ts --data <数据目录>` 或 `jimubots db-migrate --data <数据目录>`（支持 `--dry-run` 预检与幂等重跑）；
     - **物理数据安全红线**：任何迁移测试与命令严禁触碰受保护旧版目录 `jmbotsData` / `jmbotsDataS4`。

## 3. 物理隔离与运行端口段
- **代码目录**：独立位于 `source/jimubots/`，源码根目录固定为 `src/`（严禁触碰 `source/jmbots/` 或 `source/jmbox/`）。
- **数据目录**：同级 `AIJMBots/jimubotsData/`，与现役 `jmbotsData/` 物理隔离。
- **专属端口段（`30185~30189`）**：`30185`（Shell）、`30186`（主服务默认）、`30187`（Memory）、`30188`（VGR）、`30189`（Shell 试用）。
- **本机优先防弹窗**：开发与自动化测试一律绑定 `127.0.0.1`（测试用临时端口 `0` 并即时 `close()`），严禁在源码或测试中硬编码机器绝对路径。

## 4. 架构骨架边界与清晰规范（`JM010` / `JM011` / `JM012` / `#737`）
- **四件套主线骨架**：`src/Main.ts`、`src/Resources.ts`、`src/Sessions.ts`、`src/Tools.ts`，四文件**去注释纯代码合计严控 ≤ 600 行**（注释与空行不计入红线，严禁为压行数而省略注释）。
- **单向依赖红线**：`src/` 下除 `src/plugins/` 外的骨架与工具模块严禁反向导入任何 `src/plugins/*`；仅允许 `src/Main.ts` 显式装配 `src/plugins/Index.ts`。
- **行尾内联成员注释与纵列对齐（`JM011`）**：`src/**/*.ts` 所有 `interface` 与类型成员必须在同行末尾附带 `/** 中文说明 */`；同一连续组内多行行尾注释须纵向列对齐且间隔 `≥4` 空格（超 120 字符回退 `≥2` 空格），支持 `npm run lint:fix` 一键自动对齐。
- **全函数与类方法 JSDoc（`JM012`）**：`src/**/*.ts` 全部函数声明、类方法（含 `public`/`protected`/`private` 与 `constructor`）及顶层导出函数必须紧邻上方附带有效 `/** ... */` JSDoc 块注释，确保鼠标悬停任意调用点皆有中文说明。
- **领域前缀清晰命名规范**：拒绝 `configMap`/`rawNames`/`names`/`item`/`res` 这类脱离上下文的模糊泛化命名，按来源与用途命名（如 `pluginConfigMap`、`rawPluginNames`、`orderedPluginNames`、`pluginMountStatus`），并在关键局部变量旁附简洁中文注释。
- **对象型入参规范（`#783` 老板编码偏好）**：所有**跨模块/对外服务方法、插件公开接口及 `≥ 2` 个参数的业务函数**一律采用**单对象入参**（如 `fn(input: XxxParams)`，`memory.put({ docId?, content, tags, scope, meta })`），未来扩展可选字段只需更新 TS 类型定义而不破坏任何调用点；单参数极简纯工具函数（如 `checkPort(port)`、`isSensitiveKeyName(key)`）保持直传单值、不强行套壳。
- **代码风格约定**：入口只校验一次、内部零重复防御；业务有状态服务用 `class`；关键分段用 `//===` 块注释，主线用 `//M`，守卫用 `//G`。

## 5. P0 安全铁律（从第 0 天起原生焊死）
所有阶段无条件遵守 [`rules/SECURITY_INVARIANTS.md`](./rules/SECURITY_INVARIANTS.md) 中的 5 项 P0 安全底线（核心守卫实现于 `src/utils/Security.ts`）：
- **SEC-01**：审批与执行统一 `requireVerified`，`decideApproval` 对全部审批类型强制拦截 `!verified`，杜绝自审批 RCE。
- **SEC-02**：配置写/机器人改/重启强制 `requireVerified`（改 `server` 段限本机 `isLocal`）；脱敏包含 `password_scrypt`/`password_sha256`；改 `provider.base_url` 严禁自动 `unmask` 复用旧 `api_key`。
- **SEC-03**：文件检索入口拒绝 `..`/绝对路径/盘符，命中结果逐条 `realpath` 核验工作区边界。
- **SEC-04**：命令白名单校验 `realpath(cwd) === 仓根`，禁剥离 `cd &&`，含 `\r`/`\n`/`$`/反引号/`%` 一律拒。
- **SEC-05**：上游模型列表与生图拉取强制 `requireVerified`，统一外链校验器禁非法协议/`#`/`?`/内嵌账密/`169.254.0.0/16`/运维端口段，媒体限 32MB + MIME 校验。
