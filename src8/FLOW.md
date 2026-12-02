# src8 调用堆栈文档（代码分析直出 · 零运行时侵入）

> 本文件根据 `src8/` 源码结构直接梳理生成，随代码演进同步维护，**不侵入运行时框架**。

```text
Cli.ts::runCli(argv)
  ├─ util.parseArgs(argv)                                  解析 --data / --config / --bot / --model / --trace / 对话正文
  ├─ Main.ts::createApp8(options)                          装配纯净 Cordis 4 容器
  │   ├─ ctx.plugin(Resources)                             无损读取 config.yaml（ConfigParser.ts）
  │   │   └─ resources.recordModuleManifest(Resources)     自登记清单（发出 resources/config-reloaded）
  │   ├─ ctx.plugin(Tools)                                 初始化工具登记表与关口三（session/before-tool）
  │   ├─ ctx.plugin(Sessions)                              初始化会话状态机（20 位时间 ID：YYYYMMDDHHmmssSSS + 3位随机）
  │   ├─ ctx.resources.recordModuleManifest(...)           集中登记 Tools / Sessions / App 清单
  │   ├─ [可选 --trace / TRACE_EVENTS=1] ctx.plugin(EventTrace)  纯旁听竖线时间轴（排在 ModelRunner 前，不短路 first）
  │   ├─ ctx.plugin(ModelRunner)                           挂载模型运行服务
  │   │   └─ ctx.on('session/call-model', handleCallModel) 监听模型调用事件（first 收口语义）
  │   └─ ctx.emit('app/ready', argv)                       [emit]   全部装配完毕，广播开工通知
  ├─ resources.pickBot(botId)                              按配置定位目标机器人与默认模型
  ├─ ctx.on('session/before-model', injectSystemPrompt)    按需挂载系统提示词注入（仅改请求，不调模型）
  ├─ sessions.create({ model })                            生成 20 位有序会话 ID（RecordUtils.ts::generateId20）
  ├─ session.send(message)                                 追加用户消息
  │   └─ ctx.emit('session/new-message', session, msg)     [emit]   广播新增用户消息（未来由 store 落盘）
  ├─ session.run()                                         启动会话主循环
  │   ├─ ctx.emit('session/change', idle -> running)       [emit]   广播状态切换为运行中
  │   └─ Session.runOneStep()                              单步三段式主循环（循环直到无工具调用）
  │       ├─ ctx.serial('session/before-model', req)       [serial] 关口一：注入提示词 / 改写上下文 / stop 拦停
  │       ├─ dispatchFirst('session/call-model', req)      [first]  执行阶段：首个返回 true 的模型服务收口
  │       │   └─ ModelRunner.handleCallModel(req)
  │       │       ├─ resources.resolveModel(req.model)     从 config.yaml 查找供应商与纯模型名
  │       │       ├─ OpenAiCodec.buildOpenAiMessages()     序列化系统提示词、历史与 assistant.tool_calls
  │       │       ├─ fetch(<baseUrl>/chat/completions)     请求上游真实模型（零 mock 兜底）
  │       │       └─ req.answer = parseOpenAiResponse()    将回答写回事件载荷并返回 true 收口
  │       ├─ ctx.serial('session/after-model', answered)   [serial] 关口二：模型返回后审查 / 改写 / stop
  │       ├─ session.append(assistantMsg)
  │       │   └─ ctx.emit('session/new-message', msg)      [emit]   广播新增助手回复
  │       ├─ [无 toolCalls]
  │       │   └─ ctx.emit('session/change', running->done) [emit]   写入 row.reply，切 done 收工
  │       └─ [有 toolCalls] Session.executeToolCalls()     顺序执行工具并进入下一轮推理
  │           ├─ Tools.execute(call, session, signal)
  │           │   ├─ ctx.serial('session/before-tool')     [serial] 关口三：安全审查 deny / stop（不挂插件=全放行）
  │           │   └─ SessionUtils.runToolSafely(run)       校验必填参数并安全执行工具本体
  │           ├─ ctx.serial('session/after-tool', done)    [serial] 关口四：审查或改写工具输出
  │           └─ ctx.emit('session/new-message', toolRes)  [emit]   广播工具结果入历史
  └─ app.close()                                           优雅释放全部 Cordis 插件与事件监听
```
