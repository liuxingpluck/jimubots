# src8 全局模块审核清单（老板专用审核台账）

> 本文档按模块列出 `src8/` 全部对外暴露接口、内部私有状态与函数（`🔒 内部自用，外部禁调`）、事件发出/监听契约、跨模块 `bus` 调用清单，以及**超纲中文函数名与建议英文**，供老板逐模块勾审拍板。

---

## 总览索引

| 序号 | 模块名       | 文件路径                       | 角色定位                       | 对外导出数 | 审核状态 |
| ---- | ------------ | ------------------------------ | ------------------------------ | ---------- | -------- |
| 1    | `Bus`        | `src8/Bus.ts`                  | 强类型总线显式门面与日志核心   | 6 门面原语 | `[ ]`    |
| 2    | `Main / app` | `src8/Main.js`                 | 容器总装入口与服务装配编排     | 3 入口符号 | `[ ]`    |
| 3    | `Cli`        | `src8/Cli.js`                  | 命令行对话入口与系统提示词注入 | 2 入口函数 | `[ ]`    |
| 4    | `Resources`  | `src8/Resources.js`            | 配置无损加载与清单/目录中心    | 16 项      | `[ ]`    |
| 5    | `Tools`      | `src8/Tools.js`                | 工具登记表与关口三拦截执行器   | 3 项       | `[ ]`    |
| 6    | `Sessions`   | `src8/Sessions.js`             | 会话生命周期与三段式主循环引擎 | 3 项+实例  | `[ ]`    |
| 7    | `ModelRunner`| `src8/plugins/ModelRunner.js`  | 上游 OpenAI 兼容模型运行插件   | 0 项       | `[ ]`    |
| 8    | `EventTrace` | `src8/plugins/EventTrace.js`   | 默认不挂载的可选独立 JSONL旁听 | 1 项       | `[ ]`    |
| 9    | `utils/*`    | `src8/utils/*.js`              | 分类底层纯函数与编解码工具集   | 工具函数集 | `[ ]`    |

---

## 1. Bus（强类型总线显式门面）

- **模块定位与文件路径**：`src8/Bus.ts`（统一收口跨模块挂载、调用、读取、发事件与监听，零 Proxy、零 AST、零反注入，默认落盘 `<dataDir>/logs/src8-YYYYMMDD.log`）
- **对外暴露接口（显式总线原语）**：

```text
成员名        类别       签名 / 用途说明
────────────  ─────────  ──────────────────────────────────────────────────────────────
logFilePath   readonly   按天切分总线日志绝对路径（禁用写盘时为空串）
mount()       method     合三为一挂载插件（ctx.plugin + recordModuleManifest + 状态）并打 [MOUNT]
callFn()      method     强类型跨模块调用目标导出方法，校验 manifest.exports 并打 [CALL]
readVal()     method     强类型跨模块读取目标只读属性，校验 manifest.exports 并打 [READ]
emit()        method     统一收口 emit / serial / first，校验 manifest.emits 并打 [EMIT]
on()          method     注册监听并同步写入 eventBindings，触发时输出缩进 [HANDLE]
```

- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
符号名                  类别      建议英文              用途说明
──────────────────────  ────────  ────────────────────  ───────────────────────────────────────────────
ctx                     private   -                     底层 Cordis 4 容器实例
consoleLog              private   -                     是否在终端打印竖线日志（默认 true）
enableLog               private   -                     日志记录总开关（默认 true）
onLog                   private   -                     可选测试观察回调
manifestsByName         private   -                     模块名 → ModuleManifest 本地索引表
dispatchFirst()         private   -                     以 first 语义派发 serial 并在首个非 false 返回时收口
getResourcesService()   private   -                     安全获取已挂载的 Resources 服务实例
getServiceObject()      private   -                     读取并校验目标服务实例已挂载到 Cordis 上下文
assertExportAllowed()   private   -                     运行时核验 manifest.exports 方法/只读白名单
assertEmitDeclared()    private   -                     运行时核验 manifest.emits 声明与投递语义一致性
findManifest()          private   -                     按服务键或模块名查找清单（本地优先，回落 Resources）
writeLog()              private   -                     统一输出日志行到控制台、按天日志盘文件与观察回调
```

- **发出事件（`emits`）**：无（仅代业务模块统一派发与校验）
- **监听事件（`listens`）**：无
- **跨模块调用清单**：直接封装 `ctx` 与 `Resources` 清单登记/状态记录接口（架构硬门禁唯一放行点之一）
- `- [ ] 审核通过 | 老板批注：`

---

## 2. Main / app（装配主入口）

- **模块定位与文件路径**：`src8/Main.js`（装配 Cordis 4 骨架服务与内置插件，初始化 `Bus` 并首行打印落盘路径，就绪后广播 `app/ready`）
- **对外暴露接口（入口模块导出，`exports: []`）**：

```text
成员名            类别      用途说明
────────────────  ────────  ──────────────────────────────────────────────────────────
APP_MANIFEST      const     应用入口模块自声明能力清单（声明发出 app/ready 事件）
DEFAULT_DATA_DIR  const     默认数据目录名 'jimubotsData'
createApp8()      function  创建上下文与 Bus、按序装配服务与插件，返回 { ctx, bus, close }
```

- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
符号名            类别      建议英文  用途说明
────────────────  ────────  ────────  ──────────────────────────────────────────────
dataDir           local     -         解析后的数据目录路径（用于配置加载与日志目录推导）
ctx               local     -         Cordis 4 上下文容器（仅用于启动装配与 close 释放）
bus               local     -         本应用唯一强类型总线门面实例
```

- **发出事件（`emits`）**：

```text
事件名     投递语义  发出理由
─────────  ────────  ────────────────────────────────────────
app/ready  emit      全部骨架服务与内置插件装配完毕，广播开工通知
```

- **监听事件（`listens`）**：无
- **跨模块调用清单（经 `bus`）**：

```text
调用方式    目标模块 -> 成员                 理由
──────────  ───────────────────────────────  ────────────────────────────────────────────────
bus.mount   resources (Resources)            挂载资源骨架服务并无损加载 config.yaml
bus.mount   tools (Tools)                    挂载工具登记与前置关口（before-tool）骨架服务
bus.mount   sessions (Sessions)              挂载会话状态机与模型/工具三段式循环骨架服务
bus.callFn  resources.recordModuleManifest   集中登记应用总装入口模块自声明能力清单
bus.mount   event-trace (EventTrace, 可选)   仅 traceEvents=true 时挂载可选独立 JSONL 观察器
bus.mount   model-runner (ModelRunner)       挂载事件驱动模型运行插件（响应 session/call-model）
bus.mount   extraPlugins (可选扩展插件)      按调用方参数挂载外部扩展插件
bus.emit    app/ready [emit]                 广播应用装配就绪开工通知
```

- `- [ ] 审核通过 | 老板批注：`

---

## 3. Cli（命令行入口）

- **模块定位与文件路径**：`src8/Cli.js`（基于 `node:util` `parseArgs` 解析参数，经 `Bus` 启动单轮真实模型对话并打印回复）
- **对外暴露接口（入口脚本导出）**：

```text
成员名          类别      用途说明
──────────────  ────────  ──────────────────────────────────────────
parseCliArgs()  function  解析 --data/--config/--bot/--model/--prompt
runCli()        function  执行单次命令行对话并返回进程退出码（0/1/2）
```

- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
符号名            类别   建议英文  用途说明
────────────────  ─────  ────────  ────────────────────────────────────────
options           local  -         解析后的 CliOptions 启动配置
selectedBot       local  -         命中的 config.yaml 机器人配置对象
activeModel       local  -         最终生效的模型标识（命令行覆盖或机器人默认）
systemPrompt      local  -         机器人系统提示词文本
session           local  -         本轮创建的 20 位编号会话实例
loadedConfigPath  local  -         读取到的生效 config.yaml 磁盘路径
loadedConfig      local  -         读取到的配置快照（用于输出供应商数量摘要）
```

- **发出事件（`emits`）**：无
- **监听事件（`listens`）**：

```text
事件名                处理函数            响应理由
────────────────────  ──────────────────  ──────────────────────────────────────────────
session/before-model  injectSystemPrompt  在模型调用前注入 config.yaml 对应机器人的系统提示词
```

- **跨模块调用清单（经 `bus`）**：

```text
调用方式     目标模块 -> 成员     理由
───────────  ───────────────────  ──────────────────────────────────────────
bus.callFn   resources.pickBot    按命令行参数或默认配置定位机器人
bus.on       session/before-model 注册系统提示词注入监听（injectSystemPrompt）
bus.callFn   sessions.create      创建带 20 位时间有序编号的内存会话实例
bus.readVal  resources.configPath 读取当前生效的 config.yaml 磁盘路径
bus.readVal  resources.config     读取配置快照统计已加载供应商数量
```

- `- [ ] 审核通过 | 老板批注：`

---

## 4. Resources（资源骨架服务）

- **模块定位与文件路径**：`src8/Resources.js`（Cordis Service `resources`：无损解析 `config.yaml`、供应商与机器人检索、插件状态/事件绑定/模块清单管理及安全运行目录推导）
- **对外暴露接口（`manifest.exports`：唯一允许 `bus.callFn / bus.readVal` 访问的清单）**：

```text
成员名                  类别      契约说明
──────────────────────  ────────  ────────────────────────────────────────
root                    readonly  数据根目录绝对路径
configPath              readonly  config.yaml 完整磁盘路径
config                  readonly  当前只读加载的配置快照（保留 raw 全量键值）
pluginStatus            readonly  已挂载插件在线/失败状态表
eventBindings           readonly  事件与响应函数实时登记表
moduleManifests         readonly  已挂载模块自声明清单表
reloadConfig()          method    重载磁盘 config.yaml 并广播更新通知
resolveModel()          method    按 provider/model 解析供应商配置与纯模型名
pickBot()               method    按 ID 或名称定位机器人配置
recordPluginStatus()    method    登记已挂载插件的在线或失败状态
recordModuleManifest()  method    登记模块能力清单并随 ctx.effect 自动注销
listModuleManifests()   method    查询全部已挂载模块的自声明清单
recordEventBinding()    method    幂等登记模块对指定事件的响应函数
listEventBindings()     method    查询指定事件或全部事件的响应绑定清单
listOnlinePlugins()     method    单函数查询全部在线（ok）插件列表
getRuntimeDir()         method    校验并按需创建运行时子目录（拦截 .. 穿越）
```

- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
符号名            类别     建议英文  用途说明
────────────────  ───────  ────────  ───────────────────────────────────────
CONFIG_FILE_NAME  const    -         默认配置文件名常量 'config.yaml'
bus               private  -         可选总线门面句柄（用于广播重载事件）
```

- **发出事件（`emits`）**：

```text
事件名                     投递语义  发出理由
─────────────────────────  ────────  ──────────────────────────────────────
resources/config-reloaded  emit      磁盘 config.yaml 重载完成，广播最新配置快照
```

- **监听事件（`listens`）**：无
- **跨模块调用清单（经 `bus`）**：

```text
调用方式  目标事件                   理由
────────  ─────────────────────────  ──────────────────────────────────────
bus.emit  resources/config-reloaded  重载配置文件后广播最新配置快照给订阅者
```

- `- [ ] 审核通过 | 老板批注：`

---

## 5. Tools（工具骨架服务）

- **模块定位与文件路径**：`src8/Tools.js`（Cordis Service `tools`：维护工具定义登记表、按会话类型导出摘要，执行前经关口三 `session/before-tool` 串行审查）
- **对外暴露接口（`manifest.exports`：唯一允许 `bus.callFn` 调用的清单）**：

```text
成员名         类别    契约说明
─────────────  ──────  ──────────────────────────────────────────
register()     method  登记工具定义并绑定到插件 effect 生命周期自动注销
listForKind()  method  按会话类型过滤并列出可见工具 Schema 摘要
execute()      method  经关口三审查后校验参数并安全执行单个工具调用
```

- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
符号名     类别     建议英文  用途说明
─────────  ───────  ────────  ───────────────────────────────────
bus        private  -         总线显式门面实例（用于派发关口三事件）
toolSpecs  private  -         工具名 → ToolSpec 注册映射表
```

- **发出事件（`emits`）**：

```text
事件名               投递语义  发出理由
───────────────────  ────────  ──────────────────────────────────────
session/before-tool  serial    关口三：执行工具前串行审查 deny 或 stop
```

- **监听事件（`listens`）**：无
- **跨模块调用清单（经 `bus`）**：

```text
调用方式  目标事件             理由
────────  ───────────────────  ──────────────────────────────────────
bus.emit  session/before-tool  执行工具前串行触发安全关口检查 deny / stop
```

- `- [ ] 审核通过 | 老板批注：`

---

## 6. Sessions（会话骨架服务与 Session 实例）

- **模块定位与文件路径**：`src8/Sessions.js`（Cordis Service `sessions`：管理内存会话缓存与 LRU 淘汰，驱动 `Session` 模型/工具三段式循环与 6 大事件语义）
- **对外暴露接口（`Sessions.manifest.exports` + `Session` 实例公开接口）**：

```text
所属类型  成员名          类别      建议英文      契约说明
────────  ──────────────  ────────  ────────────  ────────────────────────────────────────
Sessions  create()        method    -             创建（20 位有序 ID）或按 ID 复用会话实例
Sessions  get()           method    -             按会话 ID 查询缓存中的会话实例并刷新顺位
Sessions  list()          method    -             列出内存中全部会话的状态行快照
Session   row             readonly  -             当前会话状态行快照（id / kind / model / state / steps / reply / meta）
Session   messages        readonly  -             会话内存消息历史数组
Session   send()          method    -             追加一条用户消息并广播通知
Session   stop()          method    -             主动中止进行中请求并将状态切为 stopped
Session   读取扩展数据()  method    getExtraData  读取 session.row.meta 中的插件扩展字段
Session   写入扩展数据()  method    setExtraData  写入 session.row.meta（拦截原型污染键）
Session   run()           method    -             推进会话主循环直到产回复、喊停、达上限或失败
```

- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
所属类型  符号名               类别     建议英文                用途说明
────────  ───────────────────  ───────  ──────────────────────  ───────────────────────────────────────
常量      MAX_LOOP_STEPS       const    -                       单轮防死循环最大步数兜底上限（9999）
常量      DEFAULT_MAX_CACHED   const    -                       默认内存会话缓存上限（200）
Sessions  bus                  private  -                       总线显式门面实例
Sessions  sessionRecords       private  -                       sessionId → Session 内存缓存映射表
Sessions  maxCachedSessions    private  -                       内存保留会话数量上限
Sessions  清理多余空闲会话()   private  cleanExtraIdleSessions  缓存超限时从最旧条目清理非 running 会话
Session   bus                  private  -                       总线显式门面实例
Session   abortController      private  -                       本轮运行的中止控制器
Session   runOneStep()         private  -                       执行单步三段式循环并按需分派工具
Session   executeToolCalls()   private  -                       顺序执行工具调用并经关口四审查写入历史
Session   追加消息()           private  appendMessage           写入内存消息列表并广播 session/new-message
Session   切换状态()           private  changeState             变更会话状态并广播 session/change
```

- **发出事件（`emits`）**：

```text
事件名                投递语义  发出理由
────────────────────  ────────  ──────────────────────────────────────────
session/before-model  serial    关口一：模型调用前注入提示词、改写上下文或拦停
session/call-model    first     执行阶段：派发首个模型运行服务回写 answer 并收口
session/after-model   serial    关口二：模型返回后审查、改写回答或拦停
session/after-tool    serial    关口四：工具执行后审查或改写输出
session/new-message   emit      会话追加新消息，广播通知存储与旁听模块
session/change        emit      会话状态发生迁移，广播最新运行状态快照
```

- **监听事件（`listens`）**：无
- **跨模块调用清单（经 `bus`）**：

```text
调用方式    目标模块 / 事件               理由
──────────  ────────────────────────────  ──────────────────────────────────────────
bus.callFn  tools.listForKind             读取当前会话类型可见的工具定义清单
bus.emit    session/before-model [serial] 关口一：注入系统提示词或拦停
bus.emit    session/call-model [first]    派发模型服务执行推理并首个返回即收口
bus.emit    session/after-model [serial]  关口二：审查或改写模型回复
bus.callFn  tools.execute                 经关口三审查并执行单个工具调用
bus.emit    session/after-tool [serial]   关口四：审查或改写工具返回结果
bus.emit    session/new-message [emit]    广播新写入的消息记录
bus.emit    session/change [emit]         广播会话状态迁移结果
```

- `- [ ] 审核通过 | 老板批注：`

---

## 7. ModelRunner（模型运行服务插件）

- **模块定位与文件路径**：`src8/plugins/ModelRunner.js`（Cordis Service `model`：纯事件驱动，监听 `session/call-model` 并请求真实上游 OpenAI 兼容接口）
- **对外暴露接口（`manifest.exports`）**：`[]`（纯事件驱动，**禁止任何跨模块直接调用**；仅额外重导出无状态辅助函数 `buildOpenAiMessages` 供编解码复用）
- **内部私有状态与函数（`🔒 内部自用，外部禁调`）**：

```text
符号名              类别     建议英文              用途说明
──────────────────  ───────  ────────────────────  ─────────────────────────────────────────
bus                 private  -                     总线显式门面实例
handleCallModel()   private  -                     监听 session/call-model 并回写 answer 后收口
请求兼容模型接口()  private  callOpenAiCompatible  向 OpenAI 兼容接口发起真实 HTTP Chat Completions 请求
```

- **发出事件（`emits`）**：无
- **监听事件（`listens`）**：

```text
事件名              处理函数         响应理由
──────────────────  ───────────────  ──────────────────────────────────────────────────
session/call-model  handleCallModel  监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer
```

- **跨模块调用清单（经 `bus`）**：

```text
调用方式    目标模块 -> 成员        理由
──────────  ──────────────────────  ──────────────────────────────────────────────
bus.callFn  resources.resolveModel  按 provider/model 解析上游供应商配置与纯模型名
```

- `- [ ] 审核通过 | 老板批注：`

---

## 8. EventTrace（可选独立 JSONL 旁听插件）与 `utils/*` 命名汇总

### 8.1 EventTrace（`src8/plugins/EventTrace.js`）
- **定位**：默认不挂载的可选独立旁听插件（原生竖线日志与按天落盘已由 `Bus.ts` 完整覆盖，仅作需要独立 JSONL 落盘或单测回调时按需保留）。
- **对外导出**：`events`（`readonly`：当前旁听的事件名列表）。
- **私有成员（`🔒`）**：`traceConfig`（配置项）、`onEvent()`（只读旁听回调，绝不返回值以免短路 `first`）。

### 8.2 `src8/utils/*` 中文函数名与建议英文对照审核表

| 所在文件          | 当前函数名                 | 建议英文                   | 职责说明                                   | 老板决定 |
| ----------------- | -------------------------- | -------------------------- | ------------------------------------------ | -------- |
| `RecordUtils.js`  | `是否普通对象`             | `isPlainObject`            | 判定未知值是否为非空非数组普通键值对象     | `[ ]`    |
| `RecordUtils.js`  | `转为普通对象`             | `toRecord`                 | 安全将未知值规整为普通键值对象             | `[ ]`    |
| `RecordUtils.js`  | `观察执行结果`             | `observeExecution`         | 统一观测同步/Promise 异步执行并原样透传    | `[ ]`    |
| `ConfigParser.js` | `加载初始配置`             | `loadInitialConfig`        | 按内联 YAML > 磁盘 > 空配置优先级加载快照  | `[ ]`    |
| `SessionUtils.js` | `构造初始会话行`           | `buildInitialSessionRow`   | 过滤原型污染键并归一初始会话状态           | `[ ]`    |
| `SessionUtils.js` | `刷新缓存顺序`             | `refreshCacheOrder`        | 删后重插刷新 Map 最近使用顺序              | `[ ]`    |
| `SessionUtils.js` | `安全执行工具`             | `runToolSafely`            | 校验必填参数并把工具异常收敛为 `isError`   | `[ ]`    |
| `TraceFormat.js`  | `数字左补零`               | `padDigits`                | 两位或三位整数左补零格式化                 | `[ ]`    |
| `TraceFormat.js`  | `生成日志文件名称`         | `getDailyLogFileName`      | 生成按本地自然日切分的文件名 `src8-YYYYMMDD.log` | `[ ]` |
| `TraceFormat.js`  | `截断预览文本`             | `clipPreview`              | 折叠空白并截断过长文本用于单行日志         | `[ ]`    |
| `TraceFormat.js`  | `解析单行堆栈`             | `parseStackLine`           | 解析单行 V8/Bun 堆栈的文件路径与行号       | `[ ]`    |
| `TraceFormat.js`  | `抓取调用位置`             | `getCallerLocation`        | 从 `new Error().stack` 定位首个业务调用点  | `[ ]`    |
| `TraceFormat.js`  | `转为对象视图`             | `toObjectView`             | 安全收窄对象实例为只读键值视图             | `[ ]`    |
| `TraceFormat.js`  | `提取会话编号`             | `getSessionId`             | 从事件载荷安全提取 20 位会话编号           | `[ ]`    |
| `TraceFormat.js`  | `提炼值摘要`               | `summarizeValue`           | 脱敏提炼参数与返回值单行摘要（不泄密钥）   | `[ ]`    |
| `TraceFormat.js`  | `提炼入参摘要`             | `summarizeArgs`            | 提炼函数实参数组摘要                       | `[ ]`    |
| `TraceFormat.js`  | `提炼事件摘要`             | `summarizeEventArgs`       | 按事件类型提炼简洁单行载荷摘要             | `[ ]`    |
| `TraceFormat.js`  | `提炼模型与工具载荷摘要`   | `summarizeModelAndToolPayload` | 提炼 ChatRequest/ToolGate/ToolDone 字段 | `[ ]` |
| `TraceFormat.js`  | `读取日志字段`             | `readInfoText`             | 从总线日志参数记录安全提取文本字段         | `[ ]`    |

- `- [ ] 审核通过 | 老板批注：`
