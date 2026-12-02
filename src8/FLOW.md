# src8 调用堆栈文档（代码分析直出 · Bus 竖线追踪）

> 本文件根据 `src8/` 最新源码结构梳理生成，与 `Bus.ts` 竖线时间轴（`[MOUNT]` / `[CALL]` / `[READ]` / `[EMIT]` / `[HANDLE]`）及每日落盘日志 `<dataDir>/logs/src8-YYYYMMDD.log` 严格对齐。

```text
Cli.js::runCli(argv)
  ├─ util.parseArgs(argv)                                      解析 --data / --config / --bot / --model / --prompt / 对话正文
  ├─ Main.js::createApp8(options)                              装配 Cordis 4 容器与强类型总线 Bus
  │   ├─ new Bus(ctx, { dataDir, logDir, consoleLog })         初始化每日日志路径 src8-YYYYMMDD.log 并首行打印 [src8] 日志落盘：<绝对路径>
  │   ├─ bus.mount(Resources)                                  [MOUNT] 挂载资源服务，无损加载 config.yaml（ConfigParser.js::加载初始配置）
  │   ├─ bus.mount(Tools)                                      [MOUNT] 挂载工具登记与关口三（session/before-tool）骨架服务
  │   ├─ bus.mount(Sessions)                                   [MOUNT] 挂载会话状态机（20 位时间 ID：RecordUtils.js::generateId20）
  │   ├─ bus.callFn(app -> resources.recordModuleManifest)     [CALL]  登记 APP_MANIFEST 应用总装能力清单
  │   ├─ [可选 traceEvents=true] bus.mount(EventTrace)         [MOUNT] 默认不挂载；仅作可选独立 JSONL 旁听观察器保留
  │   ├─ bus.mount(ModelRunner)                                [MOUNT] 挂载模型运行服务
  │   │   └─ bus.on(model-runner -> session/call-model)        自动写入 eventBindings（handleCallModel）
  │   └─ bus.emit(app -> app/ready [emit])                     [EMIT]  全部装配完毕，广播开工通知
  ├─ bus.callFn(cli -> resources.pickBot)                      [CALL]  按配置定位目标机器人与默认模型
  ├─ [有 systemPrompt] bus.on(cli -> session/before-model)     注册前置注入系统提示词监听（injectSystemPrompt）
  ├─ bus.callFn(cli -> sessions.create)                        [CALL]  生成 20 位有序会话 ID 并刷新缓存顺序（SessionUtils.js）
  ├─ bus.readVal(cli -> resources.configPath / config)         [READ]  读取配置文件路径与供应商数量打印启动摘要
  ├─ session.send(message)                                     内部直调追加用户消息（追加消息）
  │   └─ bus.emit(sessions -> session/new-message [emit])      [EMIT]  广播新增用户消息
  ├─ session.run()                                             启动会话主循环
  │   ├─ bus.emit(sessions -> session/change [emit])           [EMIT]  广播状态迁移（idle -> running）
  │   └─ Session.runOneStep()                                  单步三段式主循环（循环直到无工具调用）
  │       ├─ bus.callFn(sessions -> tools.listForKind)         [CALL]  读取当前会话类型可见的工具 Schema 清单
  │       ├─ bus.emit(sessions -> session/before-model [serial]) [EMIT] 关口一：前置改写或拦停
  │       │   └─ [HANDLE] cli.injectSystemPrompt               在 [EMIT] 下方缩进输出注册位置与耗时
  │       ├─ bus.emit(sessions -> session/call-model [first])  [EMIT]  执行阶段：首个返回 true 的模型服务收口
  │       │   └─ [HANDLE] model-runner.handleCallModel         命中首个模型插件，绝不篡改返回值
  │       │       ├─ bus.callFn(model-runner -> resources.resolveModel) [CALL] 解析供应商配置与纯模型名
  │       │       ├─ OpenAiCodec.buildOpenAiMessages()         序列化系统提示词、历史与 assistant.tool_calls
  │       │       ├─ fetch(<baseUrl>/chat/completions)         请求上游真实模型（零 mock 兜底）
  │       │       └─ req.answer = parseOpenAiResponse()        回写回答并返回 true 收口
  │       ├─ bus.emit(sessions -> session/after-model [serial]) [EMIT] 关口二：模型返回后审查 / 改写 / stop
  │       ├─ session.追加消息(assistantMsg)                    内部直调写入助手回复
  │       │   └─ bus.emit(sessions -> session/new-message [emit]) [EMIT] 广播新增助手回复
  │       ├─ [无 toolCalls]
  │       │   └─ bus.emit(sessions -> session/change [emit])   [EMIT]  写入 row.reply，迁移 running -> done 收工
  │       └─ [有 toolCalls] Session.executeToolCalls()         顺序执行工具并进入下一轮推理
  │           ├─ bus.callFn(sessions -> tools.execute)         [CALL]  调度工具执行
  │           │   ├─ bus.emit(tools -> session/before-tool [serial]) [EMIT] 关口三：安全审查 deny / stop
  │           │   └─ SessionUtils.安全执行工具(run)            校验必填参数并安全执行工具本体
  │           ├─ bus.emit(sessions -> session/after-tool [serial]) [EMIT] 关口四：审查或改写工具输出
  │           └─ session.追加消息(toolRes)                     内部直调写入工具结果并广播
  └─ app.close()                                               优雅释放全部 Cordis 插件与事件监听
```
