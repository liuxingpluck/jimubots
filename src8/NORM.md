# src8 开发铁律与工作记忆索引（所有主/子会话必读）

> 本文件是老板拍板锁定的 `src8/` 唯一真相源。任何开始修改 `src8/` 的会话或子会话，**动手前必须先完整通读本文件**。

## 一、核心架构哲学（ERP 式 Cordis 事件驱动 + 显式强类型总线）
1. **模块即 Service 类**：每个模块是一个继承 `cordis.Service` 的 `class`（如 `Resources`、`Tools`、`Sessions`、`ModelRunner`），在自身内部管理状态，不写模块间硬编码直接互调。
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
3. **模块全量自声明清单（`static manifest: ModuleManifest`）**：
   - 每个 `Service` 类必须在顶部声明 `static manifest`（含完整中文注释），列明 `name`、`serviceKey`、`summary`、`inject`、`emits`（含 `serial`/`first`/`emit`）、`listens` 与 `exports`。
   - 经 `bus.mount` 挂载时自动三合一完成 `ctx.plugin` + `recordModuleManifest` + `recordPluginStatus`，并将 `manifest.listens` 自动派生写入 `eventBindings`（零手工双份登记）。
   - 断点调试时可通过 `listModuleManifests()` 与 `listEventBindings(eventName?)` 一次性查清全部模块的发出/监听与对外接口清单。
4. **强类型显式总线门面（`src8/Bus.ts`，零 Proxy、零 AST、零反注入）**：
   - 所有跨模块调用、只读读取、插件挂载与事件收发统一收口到 `Bus` 的 5 个纯对象传参原语：
     1. `bus.mount({ plugin, config, manifest, reason })`：合三为一挂载插件并输出 `[MOUNT]` 竖线日志；
     2. `bus.callFn({ from, plugin, fn, args, reason })`：跨模块调用导出方法，TS 泛型锁死真实类型 + 运行时对照 `manifest.exports` 校验 + 输出 `[CALL]` 竖线日志（含 `reason`、`文件:行号`、入出参摘要、耗时 ms）；
     3. `bus.readVal({ from, plugin, key, reason })`：跨模块读取导出只读属性，对照 `manifest.exports` 校验 + 输出 `[READ]` 竖线日志；
     4. `bus.emit({ from, event, mode, payload, reason })`：统一收口 `'emit' | 'serial' | 'first'`，对照 `manifest.emits` 校验 + 输出 `[EMIT]` 竖线日志；
     5. `bus.on({ module, event, handlerName, reason, handler })`：注册监听并同步写入 `eventBindings`，触发时在 `[EMIT]` 下方缩进输出 `│   └─ [HANDLE]`（绝不篡改返回值，不干扰 `first` 短路）。
   - **竖线日志默认开启并按天落盘**：默认写盘至 `<dataDir>/logs/src8-YYYYMMDD.log`，通过 `bus.logFilePath` 暴露绝对路径并在入口首行打印 `[src8] 日志落盘：<绝对路径>`；测试场景可传 `logDir: ''` + `consoleLog: false` 静默。
   - **架构硬门禁**：除 `Bus.ts`、`Check_Src8.ts` 与可选旁听 `plugins/EventTrace.js` 外，严禁任何业务文件出现裸 `ctx.<service>.<member>` 与裸 `ctx.emit / serial / bail / parallel / on / once`。
   - 模块内部私有方法调用保持直调不绕弯（不经过 `bus`）。
5. **TS 定义类型 + JS + JSDoc 写业务代码（双运行时直跑）**：
   - `.ts` 仅保留类型真源与基础设施：`src8/Types.ts`、`src8/Bus.ts`、`src8/Check_Src8.ts`；
   - 业务入口、骨架服务、插件与工具函数统一采用 `.js` + 顶部 `// @ts-check` + 完整 JSDoc `@param {import('./Types.ts').Xxx}`（Node v24 与 Bun 原生直跑，VS Code 一键跳转类型定义，同享 `src8/tsconfig.json` 与 ESLint 类型感知检查）。
6. **渠道命名规范**：所有外部渠道插件统一 `ch_` 前缀（如 `ch_web_api`、`ch_feishu`、`ch_peer_node`）。
7. **配置无损兼容**：`Resources` 直接只读加载现有 `config.yaml`，绝不删改未使用的字段（原样保留在 `config.raw`）。
8. **并发与存储原则（含 20 位时间有序 ID 硬规矩）**：
   - **全部会话 ID / 消息 ID 强制 20 位时间有序格式**：`YYYYMMDDHHmmssSSS`（17 位本地年月日时分秒毫秒）+ 3 位随机数字 = 20 位（统一调用 `src8/utils/RecordUtils.js::generateId20()`，禁止 `ses_<hex>` 乱序前缀）；
   - `store` 插件只管按 20 位时间递增 ID 落盘 + 提供查最近 100 条历史的 Tool；
   - 1 秒内连发防抖合并，跨秒新消息并发直跑不互相排队阻塞；
   - 不建独立 `SessionQueue` 与独立 `SubSessions` 子系统。
9. **文档外置审核（`FLOW.md` + `AUDIT.md`）**：
   - 调用堆栈追踪文档（`src8/FLOW.md`）由代码分析同步维护；
   - 全局模块接口与私有函数审核清单（`src8/AUDIT.md`）按模块列出对外 `exports`、内部 `🔒` 私有成员、发出/监听事件、跨模块 `bus` 调用及中文函数名建议英文，供老板集中勾审。

## 二、老板 #475 命名白名单与中文函数名规则
1. **老板熟悉的常用英文编程词汇（允许直接用英文命名）**：
   - 动作词：`create` / `get` / `list` / `set` / `delete` / `add` / `remove` / `send` / `stop` / `run` / `start` / `close` / `load` / `save` / `read` / `write` / `check` / `call` / `emit` / `on` / `listen` / `execute` / `mount` / `build` / `parse` / `format` / `log` / `clean` / `clear` / `update` / `find` / `pick` / `init`
   - 概念词：`service` / `plugin` / `module` / `name` / `key` / `id` / `row` / `ctx` / `bus` / `config` / `data` / `dir` / `path` / `file` / `url` / `text` / `message` / `messages` / `session` / `sessions` / `record` / `records` / `cache` / `cached` / `max` / `min` / `count` / `step` / `one` / `tool` / `tools` / `call` / `calls` / `model` / `bot` / `provider` / `state` / `status` / `error` / `reason` / `args` / `result` / `answer` / `reply` / `system` / `user` / `assistant` / `event` / `events` / `handler` / `exports` / `listens` / `emits` / `inject` / `summary`（摘要） / `readonly` / `static` / `constructor` / `abort` / `signal`（终止信号） / `options` / `mode` / `kind` / `type` / `value` / `info` / `item` / `index` / `time` / `date` / `now` / `ms` / `line` / `logs` / `trace`
2. **超纲生僻/拗口英文一律改用中文函数名**：
   - 凡超出上述词表的生僻/拗口英文（如 `evictExcessIdle`、`touchLru`、`coalesce`、`provenance`、`meta` 等），**直接用清晰中文命名**（如 `清理多余空闲会话`、`刷新缓存顺序`、`读取扩展数据`、`写入扩展数据`）；
   - 同时必须在对应函数/方法的 JSDoc 中附带一行 `建议英文：...`，并同步登记进 `src8/AUDIT.md` 供老板拍板决定保留中文或替换英文。

## 三、铁律禁区（违反即返工）
1. **禁止任何 `mock` 代码**：`src8/` 内不允许出现 `mock/echo` 或假回复兜底代码；缺配置或无模型插件直接明确报错。
2. **禁止过度思考与多余功能**：老板没要求的功能（如交互式 REPL、多套重复调试配置）一律不加。
3. **代码风格机械约束（ESLint `JM001~JM012` + `src8/tsconfig.json`）**：
   - 每个 TS 类型/接口字段必须带对齐的中文注释；
   - 每个函数/方法必须带完整中文 JSDoc 注释；
   - 禁止三元运算符（JM001）、禁止 `else`（JM002）、禁止 `switch`（JM003）、单行 ≤ 120 字符（JM009）、单文件严控 ≤ 400 行（硬上限 600 行）。
4. **交活后必跑注释巡检**：每次 `src8/` 里程碑完成交付后，检查全部新增/改动文件的中文 JSDoc、字段注释对齐与 `AUDIT.md` 同步。
5. **底层工具函数统一归口 `src8/utils/`**：`Resources` / `Sessions` / `Tools` / 插件类只保留核心业务状态与事件逻辑；纯底层辅助函数按职责放入 `src8/utils/`（`RecordUtils.js`、`ConfigParser.js`、`SessionUtils.js`、`OpenAiCodec.js`、`TraceFormat.js`）。
6. **禁止重造轮子（优先使用内置标准库与现有成熟依赖）**：CLI 参数解析用 `node:util` `parseArgs`，YAML 用 `yaml`，SQLite 用 `bun:sqlite`，现有 `cordis` / `fastify` 等直接复用。

## 四、关联参考文档索引
- `src8/tsconfig.json`：`allowJs` + `checkJs` + `node`/`bun` 类型检查配置（不污染线上 `src/`）
- `src8/Bus.ts`：TypeScript 强类型总线显式门面与按天竖线日志核心
- `src8/Check_Src8.ts`：静态硬门禁与运行时契约自检门禁（`node` / `bun` 双运行时直跑）
- `src8/FLOW.md`：空格缩进列对齐调用堆栈文档
- `src8/AUDIT.md`：老板全局模块审核清单（含对外接口、`🔒` 私有成员、中文函数名与建议英文、批注位）
- `.vscode/launch.json`：单套 F5 断点调试入口（直进 `src8/Cli.js`，已 `.gitignore`）
