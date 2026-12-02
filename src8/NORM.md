# src8 开发铁律与工作记忆索引（所有主/子会话必读）

> 本文件是老板拍板锁定的 `src8/` 唯一真相源。任何开始修改 `src8/` 的会话或子会话，**动手前必须先完整通读本文件**。

## 一、核心架构哲学（ERP 式 Cordis 事件驱动）
1. **模块即 Service 类**：每个模块是一个继承 `cordis.Service` 的 `class`（如 `Resources`、`Tools`、`Sessions`、`ModelRunner`、`Store`），在自身内部管理状态，不写模块间硬编码直接互调。
2. **明确分离「前置 / 执行 / 后置」三段式生命周期与三类投递语义**（绝不混用）：
   - 三类事件投递语义（`EventDispatchMode = 'serial' | 'first' | 'emit'`）：
     - `'serial'`：顺序等待全部监听者处理完毕（如 `session/before-model`、`session/after-model`、`session/before-tool`、`session/after-tool`）；
     - `'first'`：只要任意一个监听者给出有效回复并收口即立即结束，不再继续调用后续监听者（如 `session/call-model`，首个模型服务回写 `request.answer` 并返回 `true` 后即止）；
     - `'emit'`：纯广播通知，发出后不等待返回（如 `session/new-message`、`session/change`、`resources/config-reloaded`、`app/ready`）。
   - 模型调用三段式：
     1. `session/before-model`（`serial`：只做改写、注入提示词、裁剪上下文或 `stop` 拦停，**绝不在这里调模型**）
     2. `session/call-model`（`first`：由模型 Service `ModelRunner` 响应，调用上游大模型并把答案回写进事件载荷 `request.answer` 后返回 `true` 立即收口）
     3. `session/after-model`（`serial`：模型返回后的审查、改写或 `stop`）
   - 工具执行三段式：
     1. `session/before-tool`（`serial`：前置关口，如可剥离的 `security-gate`；不加载 = 完全放行）
     2. 工具本体 `run()`
     3. `session/after-tool`（`serial`：结果审查与改写）
   - 不可拦截通知（`emit`）：`session/new-message`、`session/change`、`resources/config-reloaded`、`app/ready`（所有事件统一遵循 `<模块名>/<事件名>` 命名，禁止裸事件名）。
3. **模块全量自声明清单（`static readonly manifest: ModuleManifest`）**：
   - 每个 `Service` 类必须在顶部声明 `static readonly manifest: ModuleManifest`，完整列明 `name`、`serviceKey`、`summary`、`inject`、`emits`（含 `serial`/`first`/`emit`）、`listens` 与 `exports`。
   - 构造或装配时直接调用 `ctx.resources.recordModuleManifest(Class.manifest)` 登记清单，并自动将 `manifest.listens` 派生写入 `ctx.resources.eventBindings`（零手工双份登记）。
   - 断点调试时可通过 `ctx.resources.listModuleManifests()` 与 `ctx.resources.listEventBindings(eventName?)` 一次性查清全部模块的发出/监听与对外接口清单。
4. **规范驱动 + 静态校验（零运行时 `Proxy` 包装）**：
   - 各服务实例保持 100% 原始类实例挂载到 Cordis 上下文（不在运行时额外套 `Proxy` 壳，调试清爽直观）；
   - 统一通过 `src8/Check_Src8.ts`（`node src8/Check_Src8.ts` / `bun src8/Check_Src8.ts`）做静态 + 轻量契约校验：零 `mock` 引用、全量 `manifest` 合法性、静态 `ctx.<serviceKey>.<member>` 白名单覆盖以及静态事件发出与 `manifest.emits` 对账。
5. **渠道命名规范**：所有外部渠道插件统一 `ch_` 前缀（如 `ch_web_api`、`ch_feishu`、`ch_peer_node`）。
6. **配置无损兼容**：`Resources` 直接只读加载现有 `config.yaml`，绝不删改未使用的字段（原样保留在 `config.raw`）。
7. **并发与存储原则（含 20 位时间有序 ID 硬规矩）**：
   - **全部会话 ID / 消息 ID 强制 20 位时间有序格式**：`YYYYMMDDHHmmssSSS`（17 位本地年月日时分秒毫秒）+ 3 位随机数字 = 20 位（统一调用 `src8/utils/RecordUtils.ts::generateId20()`，禁止 `ses_<hex>` 乱序前缀）；
   - `store` 插件只管按 20 位时间递增 ID 落盘 + 提供查最近 100 条历史的 Tool；
   - 1 秒内连发防抖合并，跨秒新消息并发直跑不互相排队阻塞；
   - 不建独立 `SessionQueue` 与独立 `SubSessions` 子系统。
8. **调用堆栈文档外置（零运行时侵入）**：
   - 调用堆栈追踪文档（`src8/FLOW.md`）由代码分析直接生成与同步维护，采用空格缩进与列对齐格式，**不侵入运行时框架**（不在 `Main.ts` 里强挂日志插件、不往日志里堆砌 `exports` / `manifests` 噪音）。

## 二、铁律禁区（违反即返工）
1. **禁止任何 `mock` 代码**：`src8/` 内不允许出现 `mock/echo` 或假回复兜底代码；缺配置或无模型插件直接明确报错。
2. **禁止过度思考与多余功能**：老板没要求的功能（如交互式 REPL、多套重复调试配置）一律不加。
3. **代码风格机械约束（ESLint `JM001~JM012` + `src8/tsconfig.json`）**：
   - 每个 TS 类型/接口字段必须带对齐的中文注释；
   - 每个函数/方法必须带完整中文 JSDoc 注释；
   - 禁止三元运算符（JM001）、禁止 `else`（JM002）、禁止 `switch`（JM003）、单行 ≤ 120 字符（JM009）、单文件严控 ≤ 400 行（硬上限 600 行）。
4. **交活后必跑注释巡检子会话**：每次 `src8/` 里程碑完成交付后，必须同步启动一个只读子会话扫描 `src8/` 全部注释完整性（不阻塞交活，发现缺漏下轮顺手补齐）。
5. **底层工具函数统一归口 `src8/utils/`**：`Resources` / `Sessions` / `Tools` / 插件类只保留核心业务状态与事件逻辑；所有纯底层辅助函数按职责分门别类放进 `src8/utils/`（`RecordUtils.ts`、`ConfigParser.ts`、`SessionUtils.ts`、`OpenAiCodec.ts` 等），保持每个服务类清爽可读。
6. **禁止重造轮子（优先使用内置标准库与现有成熟依赖）**：CLI 参数解析直接用 `node:util` 的 `parseArgs`，YAML 用 `yaml`，SQLite 用 `bun:sqlite`，项目 `package.json` 里已有的底层库（如 `cordis`、`fastify`、`@mariozechner/pi-ai` 等）均可按需直接复用，绝不手写重复解析逻辑。

## 三、关联参考文档索引
- `src8/tsconfig.json`：独立 TS 工程配置（`node` + `bun` 类型，不污染线上 `src/`）
- `src8/Check_Src8.ts`：静态规范与事件契约自检门禁（支持 `node` 与 `bun` 双运行时直跑）
- `src8/FLOW.md`：代码分析直出的空格缩进调用堆栈文档（零运行时侵入）
- `.vscode/launch.json`：单套 F5 断点调试入口（直进 `src8/Cli.ts`，已 `.gitignore`）
- `docs/协作/claude_opus_132_src8_erp_event_blueprint_20261202.md`：Opus 5.5 对 `src8/` 的 6 处 P0 审查与演进参考
