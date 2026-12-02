# src8 开发铁律与工作记忆索引（所有主/子会话必读）

> 本文件是老板拍板锁定的 `src8/` 唯一真相源。任何开始修改 `src8/` 的会话或子会话，**动手前必须先完整通读本文件**。

## 一、核心架构哲学（ERP 式 Cordis 事件驱动）
1. **模块即 Service 类**：每个模块是一个继承 `cordis.Service` 的 `class`（如 `Resources`、`Tools`、`Sessions`、`ModelHttp`、`Store`），在自身内部管理状态，不写模块间硬编码直接互调。
2. **明确分离「前置 / 执行 / 后置」三段式生命周期**（绝不混用）：
   - 模型调用三段式：
     1. `session/before-model`（只做改写、注入提示词、裁剪上下文或 `stop` 拦停，**绝不在这里调模型**）
     2. `session/call-model`（由模型 Service 响应，调用上游大模型并把答案回写进事件载荷 `request.answer`）
     3. `session/after-model`（模型返回后的审查、改写或 `stop`）
   - 工具执行三段式：
     1. `session/before-tool`（前置关口，如可剥离的 `security-gate`；不加载 = 完全放行）
     2. 工具本体 `run()`
     3. `session/after-tool`（结果审查与改写）
   - 不可拦截通知：`session/new-message`、`session/change`、`config/reloaded`、`ready`。
3. **事件响应可观测**：通过 `Resources.watchEvent()` / 登记表随时能查清「某事件当前有哪些模块、用哪个函数在响应」。
4. **渠道命名规范**：所有外部渠道插件统一 `ch_` 前缀（如 `ch_web_api`、`ch_feishu`、`ch_peer_node`）。
5. **配置无损兼容**：`Resources` 直接只读加载现有 `config.yaml`，绝不删改未使用的字段（原样保留在 `config.raw`）。
6. **并发与存储原则**：
   - `store` 插件只管按 20 位时间递增 ID 落盘 + 提供查最近 100 条历史的 Tool；
   - 1 秒内连发防抖合并，跨秒新消息并发直跑不互相排队阻塞；
   - 不建独立 `SessionQueue` 与独立 `SubSessions` 子系统。

## 二、铁律禁区（违反即返工）
1. **禁止任何 `mock` 代码**：`src8/` 内不允许出现 `mock/echo` 或假回复兜底代码；缺配置或无模型插件直接明确报错。
2. **禁止过度思考与多余功能**：老板没要求的功能（如交互式 REPL、多套重复调试配置）一律不加。
3. **代码风格机械约束（ESLint `JM001~JM012` + `src8/tsconfig.json`）**：
   - 每个 TS 类型/接口字段必须带对齐的中文注释；
   - 每个函数/方法必须带完整中文 JSDoc 注释；
   - 禁止三元运算符（JM001）、禁止 `else`（JM002）、单文件严控 ≤ 400 行（硬上限 600 行）。
4. **交活后必跑注释巡检子会话**：每次 `src8/` 里程碑完成交付后，必须同步启动一个只读子会话扫描 `src8/` 全部注释完整性（不阻塞交活，发现缺漏下轮顺手补齐）。

## 三、关联参考文档索引
- `src8/tsconfig.json`：独立 TS 工程配置（`node` + `bun` 类型，不污染线上 `src/`）
- `.vscode/launch.json`：单套 F5 断点调试入口（已 `.gitignore`）
- `docs/协作/claude_opus_132_src8_erp_event_blueprint_20261202.md`：Opus 5.5 对 `src8/` 的 6 处 P0 审查与演进参考
