// @ts-check
/**
 * 积木 AI Bus 静态源码定位数据分片 #1（由 srcTools/Gen_Ast_CallMap.ts 自动生成）。
 * 1. 本文件仅含静态定位与预计算定宽列纯数据，零 AST 解析与运行期算宽开销；
 * 2. 请勿手工修改行号；每次重构源码后运行 `npm run ast:gen` 自动校准。
 */

/** 静态调用键 -> [loc] 或 [loc, 预计算定宽列] 元组数组 */
/** @type {readonly (readonly [string, string] | readonly [string, string, string])[]} */
export const STATIC_CALL_SHARD_1 = [
  ["CALL_FB|aobb|tools.register", "plugins/aobb/AobbTools.js:35"],
  ["CALL_FB|app|resources.recordModuleManifest", "Main.js:96"],
  ["CALL_FB|app|sessions.stopAllRunning", "Main.js:148"],
  ["CALL_FB|app|webApi.startListening", "plugins/Index.js:130"],
  ["CALL_FB|bots|model.completeSimple", "plugins/bots/SessionTitleHelper.js:175"],
  ["CALL_FB|bots|resources.getRuntimeDir", "plugins/bots/PromptFilesHelper.js:112"],
  ["CALL_FB|bots|resources.isPluginOnline", "plugins/bots/ChannelInbox.js:68"],
  ["CALL_FB|bots|resources.pickBot", "plugins/bots/Index.js:209"],
  ["CALL_FB|bots|resources.resolveBotAndModel", "plugins/bots/ChannelInbox.js:198"],
  ["CALL_FB|bots|resources.resolveModel", "plugins/bots/SessionTitleHelper.js:93"],
  ["CALL_FB|bots|sessions.create", "plugins/bots/ChannelInbox.js:491"],
  ["CALL_FB|bots|sessions.get", "plugins/bots/SessionTools.js:196"],
  ["CALL_FB|bots|sessions.listRunning", "plugins/bots/SessionTools.js:31"],
  ["CALL_FB|bots|sessions.peek", "plugins/bots/ChannelInbox.js:294"],
  ["CALL_FB|bots|sessions.setTitle", "plugins/bots/SessionTitleHelper.js:197"],
  ["CALL_FB|bots|sessionStore.getSessionDetail", "plugins/bots/Index.js:257"],
  ["CALL_FB|bots|sessionStore.getSessionWorkspaceInfo", "plugins/bots/ChannelInbox.js:280"],
  ["CALL_FB|bots|store.registerTable", "plugins/bots/ChannelInbox.js:77"],
  ["CALL_FB|bots|store.runSql", "plugins/bots/ChannelInbox.js:154"],
  ["CALL_FB|bots|tools.register", "plugins/bots/Index.js:118"],
  ["CALL_FB|builtin-tools|resources.getRuntimeDir", "plugins/builtin-tools/SessionPathGuard.js:40"],
  ["CALL_FB|builtin-tools|sessions.create", "plugins/builtin-tools/ToolSpecs.js:128"],
  ["CALL_FB|builtin-tools|tools.register", "plugins/builtin-tools/Index.js:85"],
  ["CALL_FB|ch_feishu|bots.receiveMessage", "plugins/ch_feishu/Index.js:341"],
  ["CALL_FB|ch_feishu|resources.getRuntimeDir", "plugins/ch_feishu/Media.js:160"],
  ["CALL_FB|ch_feishu|resources.pickBot", "plugins/ch_feishu/Index.js:254"],
  ["CALL_FB|ch_feishu|store.registerTable", "plugins/ch_feishu/DedupeStore.js:49"],
  ["CALL_FB|ch_feishu|store.runSql", "plugins/ch_feishu/DedupeStore.js:80"],
  ["CALL_FB|ch_web_api|bots.getPromptFiles", "plugins/ch_web_api/ApiRoutes.js:106"],
  ["CALL_FB|ch_web_api|bots.getReadableSessionDoc", "plugins/ch_web_api/SessionRouteHelpers.js:585"],
  ["CALL_FB|ch_web_api|bots.receiveMessage", "plugins/ch_web_api/SessionRoutes.js:459"],
  ["CALL_FB|ch_web_api|builtinTools.decideApproval", "plugins/ch_web_api/ApprovalRoutes.js:88"],
  ["CALL_FB|ch_web_api|builtinTools.listPendingApprovals", "plugins/ch_web_api/ApprovalRoutes.js:55"],
  ["CALL_FB|ch_web_api|checklist.addBlock", "plugins/ch_web_api/ChecklistRoutes.js:296"],
  ["CALL_FB|ch_web_api|checklist.createItem", "plugins/ch_web_api/ChecklistRoutes.js:203"],
  ["CALL_FB|ch_web_api|checklist.deleteBlock", "plugins/ch_web_api/ChecklistRoutes.js:345"],
  ["CALL_FB|ch_web_api|checklist.deleteItem", "plugins/ch_web_api/ChecklistRoutes.js:258"],
  ["CALL_FB|ch_web_api|checklist.getItem", "plugins/ch_web_api/ChecklistRoutes.js:165"],
  ["CALL_FB|ch_web_api|checklist.getMeta", "plugins/ch_web_api/ChecklistRoutes.js:118"],
  ["CALL_FB|ch_web_api|checklist.listItems", "plugins/ch_web_api/ChecklistRoutes.js:144"],
  ["CALL_FB|ch_web_api|checklist.updateBlock", "plugins/ch_web_api/ChecklistRoutes.js:323"],
  ["CALL_FB|ch_web_api|checklist.updateItem", "plugins/ch_web_api/ChecklistRoutes.js:237"],
  ["CALL_FB|ch_web_api|decision.batchImportKnowledge", "plugins/ch_web_api/KnowledgeApiRoutes.js:174"],
  ["CALL_FB|ch_web_api|decision.deleteThinkingNode", "plugins/ch_web_api/KnowledgeApiRoutes.js:216"],
  ["CALL_FB|ch_web_api|decision.evaluateUtterance", "plugins/ch_web_api/VoiceDecisionRoutes.js:72"],
  ["CALL_FB|ch_web_api|decision.getKnowledgeDoc", "plugins/ch_web_api/KnowledgeApiRoutes.js:100"],
  ["CALL_FB|ch_web_api|decision.getThinkingGraph", "plugins/ch_web_api/ThinkingGraphRoutes.js:100"],
  ["CALL_FB|ch_web_api|decision.listKnowledgeDocs", "plugins/ch_web_api/KnowledgeApiRoutes.js:75"],
  ["CALL_FB|ch_web_api|decision.registerThinkingCheck", "plugins/ch_web_api/ThinkingGraphRoutes.js:206"],
  ["CALL_FB|ch_web_api|decision.syncKnowledgeDiskVault", "plugins/ch_web_api/KnowledgeApiRoutes.js:197"],
  ["CALL_FB|ch_web_api|decision.upsertKnowledgeDoc", "plugins/ch_web_api/KnowledgeApiRoutes.js:135"],
  ["CALL_FB|ch_web_api|decision.upsertThinkingNode", "plugins/ch_web_api/ThinkingGraphRoutes.js:137"],
  ["CALL_FB|ch_web_api|feishu.reconnect", "plugins/ch_web_api/FeishuRoutes.js:67"],
  ["CALL_FB|ch_web_api|feishu.sendText", "plugins/ch_web_api/FeishuRoutes.js:125"],
  ["CALL_FB|ch_web_api|feishu.status", "plugins/ch_web_api/FeishuRoutes.js:36"],
  ["CALL_FB|ch_web_api|resources.getRuntimeDir", "plugins/ch_web_api/DevRoutes.js:91"],
  ["CALL_FB|ch_web_api|resources.isPluginOnline", "plugins/ch_web_api/RouteUtils.js:93"],
  ["CALL_FB|ch_web_api|resources.listOnlinePlugins", "plugins/ch_web_api/ApiRoutes.js:179"],
  ["CALL_FB|ch_web_api|resources.pickBot", "plugins/ch_web_api/CatalogRoutes.js:43"],
  ["CALL_FB|ch_web_api|resources.reloadConfig", "plugins/ch_web_api/ApiRoutes.js:405"],
  ["CALL_FB|ch_web_api|resources.resolveBotAndModel", "plugins/ch_web_api/SessionRouteHelpers.js:507"],
  ["CALL_FB|ch_web_api|resources.updateBotConfig", "plugins/ch_web_api/ApiRoutes.js:365"],
  ["CALL_FB|ch_web_api|resources.updateDevConfig", "plugins/ch_web_api/ApiRoutes.js:446"],
  ["CALL_FB|ch_web_api|scheduler.createJob", "plugins/ch_web_api/SchedulerRoutes.js:147"],
  ["CALL_FB|ch_web_api|scheduler.deleteJob", "plugins/ch_web_api/SchedulerRoutes.js:223"],
  ["CALL_FB|ch_web_api|scheduler.listJobs", "plugins/ch_web_api/SchedulerRoutes.js:83"],
  ["CALL_FB|ch_web_api|scheduler.triggerJobNow", "plugins/ch_web_api/SchedulerRoutes.js:247"],
  ["CALL_FB|ch_web_api|scheduler.updateJob", "plugins/ch_web_api/SchedulerRoutes.js:199"],
  ["CALL_FB|ch_web_api|sessions.create", "plugins/ch_web_api/CatalogRoutes.js:55"],
  ["CALL_FB|ch_web_api|sessions.get", "plugins/ch_web_api/CatalogRoutes.js:27"],
  ["CALL_FB|ch_web_api|sessions.getLogPath", "plugins/ch_web_api/SessionRoutes.js:331"],
  ["CALL_FB|ch_web_api|sessions.peek", "plugins/ch_web_api/SessionRouteHelpers.js:282"],
  ["CALL_FB|ch_web_api|sessions.setArchived", "plugins/ch_web_api/SessionRoutes.js:165"],
  ["CALL_FB|ch_web_api|sessions.setTitle", "plugins/ch_web_api/SessionRoutes.js:174"],
  ["CALL_FB|ch_web_api|sessionStore.buildSessionMap", "plugins/ch_web_api/SessionMapRoute.js:55"],
  ["CALL_FB|ch_web_api|sessionStore.getSessionDetail", "plugins/ch_web_api/SessionRouteHelpers.js:427"],
  ["CALL_FB|ch_web_api|sessionStore.getSessionMessages", "plugins/ch_web_api/SessionRoutes.js:313"],
  ["CALL_FB|ch_web_api|sessionStore.listBotMessages", "plugins/ch_web_api/SessionRoutes.js:59"],
  ["CALL_FB|ch_web_api|sessionStore.listRecentSessions", "plugins/ch_web_api/SessionRoutes.js:85"],
  ["CALL_FB|ch_web_api|sessionStore.recordExternalMessage", "plugins/ch_web_api/RelayHelpers.js:152"],
  ["CALL_FB|ch_web_api|sessionStore.updateSessionMapMeta", "plugins/ch_web_api/SessionRoutes.js:290"],
  ["CALL_FB|ch_web_api|store.queryAll", "plugins/ch_web_api/RelayRoutes.js:155"],
  ["CALL_FB|ch_web_api|store.queryOne", "plugins/ch_web_api/ApiRoutes.js:266"],
  ["CALL_FB|ch_web_api|store.registerTable", "plugins/ch_web_api/Index.js:147"],
  ["CALL_FB|ch_web_api|store.runSql", "plugins/ch_web_api/ApiRoutes.js:308"],
  ["CALL_FB|ch_web_api|tools.execute", "plugins/ch_web_api/CatalogRoutes.js:140"],
  ["CALL_FB|ch_web_api|tools.listAll", "plugins/ch_web_api/CatalogRoutes.js:103"],
  ["CALL_FB|ch_web_api|workspaces.buildWorkspaceSessionMap", "plugins/ch_web_api/WorkspaceRoutes.js:247"],
  ["CALL_FB|ch_web_api|workspaces.createWorkspace", "plugins/ch_web_api/WorkspaceRoutes.js:174"],
  ["CALL_FB|ch_web_api|workspaces.listWorkspaceFiles", "plugins/ch_web_api/WorkspaceRoutes.js:205"],
  ["CALL_FB|ch_web_api|workspaces.listWorkspaces", "plugins/ch_web_api/WorkspaceRoutes.js:136"],
  ["CALL_FB|ch_web_api|workspaces.startOrForkSession", "plugins/ch_web_api/WorkspaceRoutes.js:301"],
  ["CALL_FB|checklist|store.registerTable", "plugins/checklist/Schema.js:90"],
  ["CALL_FB|checklist|tools.register", "plugins/checklist/ChecklistTools.js:60"],
  ["CALL_FB|cli|resources.resolveBotAndModel", "Cli.js:95"],
  ["CALL_FB|cli|sessions.create", "Cli.js:113"],
  ["CALL_FB|cli|sessions.getLogPath", "Cli.js:147"],
  ["CALL_FB|decision|bots.receiveMessage", "plugins/decision/VoiceDecisionActions.js:169"],
  ["CALL_FB|decision|model.completeSimple", "plugins/decision/Index.js:234"],
  ["CALL_FB|decision|resources.getRuntimeDir", "plugins/decision/KnowledgeVaultSync.js:88"],
  ["CALL_FB|decision|resources.pickBot", "plugins/decision/VoiceDecisionActions.js:45"],
  ["CALL_FB|decision|resources.resolveModel", "plugins/decision/VoiceDecisionActions.js:28"],
  ["CALL_FB|decision|sessions.get", "plugins/decision/VoiceDecisionActions.js:259"],
  ["CALL_FB|decision|sessions.peek", "plugins/decision/VoiceDecisionActions.js:200"],
  ["CALL_FB|decision|sessionStore.buildSessionMap", "plugins/decision/Index.js:207"],
  ["CALL_FB|decision|sessionStore.updateSessionMapMeta", "plugins/decision/VoiceDecisionActions.js:120"],
  ["CALL_FB|decision|store.queryAll", "plugins/decision/ThinkingGraphExtHelper.js:497"],
  ["CALL_FB|decision|store.queryOne", "plugins/decision/ThinkingGraphExtHelper.js:398"],
  ["CALL_FB|decision|store.registerTable", "plugins/decision/ThinkingGraphStore.js:243"],
  ["CALL_FB|decision|store.runSql", "plugins/decision/ThinkingGraphExtHelper.js:378"],
  ["CALL_FB|decision|tools.register", "plugins/decision/ThinkingGraphTools.js:88"],
  ["CALL_FB|model-runner|resources.resolveModel", "plugins/model-runner/Index.js:392"],
  ["CALL_FB|scheduler|resources.resolveBotAndModel", "plugins/scheduler/SchedulerOps.js:365"],
  ["CALL_FB|scheduler|sessions.create", "plugins/scheduler/SchedulerOps.js:407"],
  ["CALL_FB|scheduler|store.registerTable", "plugins/scheduler/Schema.js:63"],
  ["CALL_FB|scheduler|tools.register", "plugins/scheduler/SchedulerTools.js:50"],
  ["CALL_FB|session-store|resources.getRuntimeDir", "plugins/session-store/Index.js:159"],
  ["CALL_FB|session-store|resources.pickBot", "plugins/session-store/SessionQueryFacade.js:192"],
  ["CALL_FB|session-store|sessions.listInstances", "plugins/session-store/WorkspaceStatsHelper.js:148"],
  ["CALL_FB|session-store|sessions.peek", "plugins/session-store/WorkspaceStatsHelper.js:233"],
  ["CALL_FB|session-store|store.queryAll", "plugins/session-store/MapQueryHelper.js:55"],
  ["CALL_FB|session-store|store.registerTable", "plugins/session-store/Index.js:110"],
  ["CALL_FB|session-store|store.runSql", "plugins/session-store/MessageQueryHelper.js:98"],
  ["CALL_FB|sessions|resources.isPluginOnline", "sessions/StateHelper.js:323"],
  ["CALL_FB|sessions|resources.pickBot", "sessions/StateHelper.js:191"],
  ["CALL_FB|sessions|sessionStore.updateSessionArchiveState", "sessions/StateHelper.js:434"],
  ["CALL_FB|sessions|sessionStore.updateSessionTitle", "sessions/StateHelper.js:522"],
  ["CALL_FB|sessions|tools.execute", "sessions/LoopHelper.js:178"],
  ["CALL_FB|sessions|tools.listForKind", "sessions/LoopHelper.js:296"],
  ["CALL_FB|workspaces|resources.getRuntimeDir", "plugins/workspaces/WorkspaceHelpers.js:58"],
  ["CALL_FB|workspaces|resources.resolveBotAndModel", "plugins/workspaces/WorkspaceSessionGuards.js:22"],
  ["CALL_FB|workspaces|sessions.create", "plugins/workspaces/WorkspaceSessionOps.js:126"],
  ["CALL_FB|workspaces|sessionStore.buildSessionMap", "plugins/workspaces/WorkspaceSessionOps.js:199"],
  ["CALL_FB|workspaces|sessionStore.getSessionWorkspaceInfo", "plugins/workspaces/WorkspaceSessionGuards.js:63"],
  ["CALL_FB|workspaces|sessionStore.queryWorkspaceStats", "plugins/workspaces/WorkspaceOps.js:136"],
  ["CALL_FB|workspaces|store.queryAll", "plugins/workspaces/Schema.js:69"],
  ["CALL_FB|workspaces|store.registerTable", "plugins/workspaces/Schema.js:51"],
  ["CALL_FB|workspaces|store.runSql", "plugins/workspaces/Schema.js:77"],
  ["CALL_FB|workspaces|tools.register", "plugins/workspaces/Index.js:122"],
  ["CALL|app|resources.recordModuleManifest|初始化：集中登记应用总装入口插件能力声明", "Main.js:96",
    "Main.js:96                                 app -> resources.recordModuleManifest    | "
      + "初始化： 集中登记应用总装入口插件能力声明"],
  ["CALL|app|sessions.stopAllRunning|停机卸载前一键停止全部运行中会话防止挂死", "Main.js:148",
    "Main.js:148                                app -> sessions.stopAllRunning           | "
      + "说明： 停机卸载前一键停止全部运行中会话防止挂死"],
  ["CALL|app|webApi.startListening|初始化：启动 ch_web_api Fastify HTTP 服务端口监听", "plugins/Index.js:130",
    "plugins/Index.js:130                       app -> webApi.startListening             | "
      + "初始化： 启动 ch_web_api Fastify HTTP 服务端口监听"],
  ["CALL|bots|model.completeSimple|对话完成后调用轻量模型单轮提炼会话目的标题", "plugins/bots/SessionTitleHelper.js:175",
    "plugins/bots/SessionTitleHelper.js:175     bots -> model.completeSimple             | "
      + "说明： 对话完成后调用轻量模型单轮提炼会话目的标题"],
  ["CALL|bots|resources.getRuntimeDir|初始化：确保独立系统提示词目录 <dataDir>/prompts/ 存在", "plugins/bots/PromptFilesHelper.js:112",
    "plugins/bots/PromptFilesHelper.js:112      bots -> resources.getRuntimeDir          | "
      + "初始化： 确保独立系统提示词目录 <dataDir>/prompts/ 存在"],
  ["CALL|bots|resources.getRuntimeDir|初始化：确保可读会话审计文档根目录 <dataDir>/logs 存在", "plugins/bots/Index.js:99",
    "plugins/bots/Index.js:99                   bots -> resources.getRuntimeDir          | "
      + "初始化： 确保可读会话审计文档根目录 <dataDir>/logs 存在"],
  ["CALL|bots|resources.isPluginOnline|读取审计文档前检测 session-store 是否在线", "plugins/bots/Index.js:249",
    "plugins/bots/Index.js:249                  bots -> resources.isPluginOnline         | "
      + "说明： 读取审计文档前检测 session-store 是否在线"],
  ["CALL|bots|resources.isPluginOnline|启动单点注册 relay_messages 表前检测 store 插件是否在线", "plugins/bots/ChannelInbox.js:68",
    "plugins/bots/ChannelInbox.js:68            bots -> resources.isPluginOnline         | "
      + "说明： 启动单点注册 relay_messages 表前检测 store 插件是否在线"],
  ["CALL|bots|resources.isPluginOnline|外置模式入站分流前检测 store 插件是否在线", "plugins/bots/ChannelInbox.js:129",
    "plugins/bots/ChannelInbox.js:129           bots -> resources.isPluginOnline         | "
      + "说明： 外置模式入站分流前检测 store 插件是否在线"],
  ["CALL|bots|resources.isPluginOnline|校验分叉父会话前检测 session-store 是否在线", "plugins/bots/ChannelInbox.js:272",
    "plugins/bots/ChannelInbox.js:272           bots -> resources.isPluginOnline         | "
      + "说明： 校验分叉父会话前检测 session-store 是否在线"],
  ["CALL|bots|resources.isPluginOnline|自动提炼会话标题前检查 model-runner 是否在线", "plugins/bots/SessionTitleHelper.js:152",
    "plugins/bots/SessionTitleHelper.js:152     bots -> resources.isPluginOnline         | "
      + "说明： 自动提炼会话标题前检查 model-runner 是否在线"],
  ["CALL|bots|resources.pickBot|读取当前会话所属机器人的自定义 systemPrompt", "plugins/bots/Index.js:290",
    "plugins/bots/Index.js:290                  bots -> resources.pickBot                | "
      + "说明： 读取当前会话所属机器人的自定义 systemPrompt"],
  ["CALL|bots|resources.pickBot|读取机器人内联 systemPrompt 用于解析生效提示词列表", "plugins/bots/Index.js:209",
    "plugins/bots/Index.js:209                  bots -> resources.pickBot                | "
      + "说明： 读取机器人内联 systemPrompt 用于解析生效提示词列表"],
  ["CALL|bots|resources.resolveBotAndModel|统一收件：按优先级解析目标机器人、默认工作区、模型与外置工作节点", "plugins/bots/ChannelInbox.js:198",
    "plugins/bots/ChannelInbox.js:198           bots -> resources.resolveBotAndModel     | "
      + "说明： 统一收件：按优先级解析目标机器人、默认工作区、模型与外置工作节点"],
  ["CALL|bots|resources.resolveModel|自动提炼会话标题前确认模型已在 providers 中配置", "plugins/bots/SessionTitleHelper.js:93",
    "plugins/bots/SessionTitleHelper.js:93      bots -> resources.resolveModel           | "
      + "说明： 自动提炼会话标题前确认模型已在 providers 中配置"],
  ["CALL|bots|sessions.create|统一渠道收件：窗口收口后新建 20 位并发会话并开跑", "plugins/bots/ChannelInbox.js:491",
    "plugins/bots/ChannelInbox.js:491           bots -> sessions.create                  | "
      + "说明： 统一渠道收件：窗口收口后新建 20 位并发会话并开跑"],
  ["CALL|bots|sessions.get|查找同机器人同工作区目标会话以追加消息", "plugins/bots/SessionTools.js:196",
    "plugins/bots/SessionTools.js:196           bots -> sessions.get                     | "
      + "说明： 查找同机器人同工作区目标会话以追加消息"],
  ["CALL|bots|sessions.listRunning|查询同机器人且同工作区下除当前会话外仍在运行的会话", "plugins/bots/SessionTools.js:31",
    "plugins/bots/SessionTools.js:31            bots -> sessions.listRunning             | "
      + "说明： 查询同机器人且同工作区下除当前会话外仍在运行的会话"],
  ["CALL|bots|sessions.peek|纯内存模式下只读核验分叉来源父会话的工作区归属", "plugins/bots/ChannelInbox.js:294",
    "plugins/bots/ChannelInbox.js:294           bots -> sessions.peek                    | "
      + "说明： 纯内存模式下只读核验分叉来源父会话的工作区归属"],
  ["CALL|bots|sessions.peek|只读查看内存中活跃会话快照以补全审计文档", "plugins/bots/Index.js:239",
    "plugins/bots/Index.js:239                  bots -> sessions.peek                    | "
      + "说明： 只读查看内存中活跃会话快照以补全审计文档"],
  ["CALL|bots|sessions.setTitle|持久化并缓存每轮异步提炼的简短会话目的标题", "plugins/bots/SessionTitleHelper.js:197",
    "plugins/bots/SessionTitleHelper.js:197     bots -> sessions.setTitle                | "
      + "说明： 持久化并缓存每轮异步提炼的简短会话目的标题"],
  ["CALL|bots|sessionStore.getSessionDetail|按会话编号读取持久化详情以动态渲染可读审计文档", "plugins/bots/Index.js:257",
    "plugins/bots/Index.js:257                  bots -> sessionStore.getSessionDetail    | "
      + "说明： 按会话编号读取持久化详情以动态渲染可读审计文档"],
  ["CALL|bots|sessionStore.getSessionWorkspaceInfo|查询分叉来源父会话的工作区归属与状态，拦截跨工作区分叉", "plugins/bots/ChannelInbox.js:280",
    "plugins/bots/ChannelInbox.js:280           bots -> sessionStore.getSessionWorkspaceInfo | "
      + "说明： 查询分叉来源父会话的工作区归属与状态，拦截跨工作区分叉"],
  ["CALL|bots|store.registerTable|初始化：单点注册外置中继收件箱 relay_messages 表与联合索引", "plugins/bots/ChannelInbox.js:77",
    "plugins/bots/ChannelInbox.js:77            bots -> store.registerTable              | "
      + "初始化： 单点注册外置中继收件箱 relay_messages 表与联合索引"],
  ["CALL|bots|store.runSql|外置模式入站分流：将消息写入 relay_messages 供外置程序拉取", "plugins/bots/ChannelInbox.js:154",
    "plugins/bots/ChannelInbox.js:154           bots -> store.runSql                     | "
      + "说明： 外置模式入站分流：将消息写入 relay_messages 供外置程序拉取"],
  ["CALL|bots|tools.register|初始化：登记 append_to_session 会话追加消息工具", "plugins/bots/Index.js:132",
    "plugins/bots/Index.js:132                  bots -> tools.register                   | "
      + "初始化： 登记 append_to_session 会话追加消息工具"],
  ["CALL|bots|tools.register|初始化：登记 listRunningSessions 会话查询工具", "plugins/bots/Index.js:118",
    "plugins/bots/Index.js:118                  bots -> tools.register                   | "
      + "初始化： 登记 listRunningSessions 会话查询工具"],
  ["CALL|bots|tools.register|初始化：登记 stopSession 会话停止工具", "plugins/bots/Index.js:125",
    "plugins/bots/Index.js:125                  bots -> tools.register                   | "
      + "初始化： 登记 stopSession 会话停止工具  "],
  ["CALL|builtin-tools|resources.getRuntimeDir|内建文件工具获取工作区总根目录路径", "plugins/builtin-tools/SessionPathGuard.js:40",
    "plugins/builtin-tools/SessionPathGuard.js:40 builtin-tools -> resources.getRuntimeDir | "
      + "说明： 内建文件工具获取工作区总根目录路径"],
  [
    "CALL|builtin-tools|sessions.create|前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘",
    "plugins/builtin-tools/ToolSpecs.js:128",
    "plugins/builtin-tools/ToolSpecs.js:128     builtin-tools -> sessions.create         | "
      + "说明： 前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘",
  ],
  ["CALL|ch_feishu|bots.receiveMessage|飞书入站消息经 bots.receiveMessage 1 秒合并后开跑会话", "plugins/ch_feishu/Index.js:341",
    "plugins/ch_feishu/Index.js:341             ch_feishu -> bots.receiveMessage         | "
      + "说明： 飞书入站消息经 bots.receiveMessage 1 秒合并后开跑会话"],
  ["CALL|ch_feishu|resources.getRuntimeDir|确保飞书入站媒体落盘目录存在", "plugins/ch_feishu/Media.js:160",
    "plugins/ch_feishu/Media.js:160             ch_feishu -> resources.getRuntimeDir     | "
      + "说明： 确保飞书入站媒体落盘目录存在     "],
  ["CALL|ch_feishu|resources.pickBot|读取目标机器人展示名称用于群聊 @ 过滤", "plugins/ch_feishu/Index.js:254",
    "plugins/ch_feishu/Index.js:254             ch_feishu -> resources.pickBot           | "
      + "说明： 读取目标机器人展示名称用于群聊 @ 过滤"],
  ["CALL|ch_feishu|store.registerTable|初始化：注册飞书入站消息原子去重表 feishu_dedupe", "plugins/ch_feishu/DedupeStore.js:49",
    "plugins/ch_feishu/DedupeStore.js:49        ch_feishu -> store.registerTable         | "
      + "初始化： 注册飞书入站消息原子去重表 feishu_dedupe"],
  ["CALL|ch_feishu|store.runSql|按应用与消息复合主键原子抢占飞书入站去重键", "plugins/ch_feishu/DedupeStore.js:80",
    "plugins/ch_feishu/DedupeStore.js:80        ch_feishu -> store.runSql                | "
      + "说明： 按应用与消息复合主键原子抢占飞书入站去重键"],
  ["CALL|ch_feishu|store.runSql|清理过期的飞书入站消息去重历史记录", "plugins/ch_feishu/DedupeStore.js:125",
    "plugins/ch_feishu/DedupeStore.js:125       ch_feishu -> store.runSql                | "
      + "说明： 清理过期的飞书入站消息去重历史记录"],
  ["CALL|ch_feishu|store.runSql|入站前置处理瞬时失败，释放飞书消息去重键", "plugins/ch_feishu/DedupeStore.js:99",
    "plugins/ch_feishu/DedupeStore.js:99        ch_feishu -> store.runSql                | "
      + "说明： 入站前置处理瞬时失败，释放飞书消息去重键"],
  ["CALL|ch_web_api|bots.getPromptFiles|查询机器人当前实际生效的独立提示词相对路径列表", "plugins/ch_web_api/ApiRoutes.js:106",
    "plugins/ch_web_api/ApiRoutes.js:106        ch_web_api -> bots.getPromptFiles        | "
      + "说明： 查询机器人当前实际生效的独立提示词相对路径列表"],
  [
    "CALL|ch_web_api|bots.getReadableSessionDoc|获取或动态渲染单场会话人类可读审计 Markdown 文档",
    "plugins/ch_web_api/SessionRouteHelpers.js:585",
    "plugins/ch_web_api/SessionRouteHelpers.js:585 ch_web_api -> bots.getReadableSessionDoc | "
      + "说明： 获取或动态渲染单场会话人类可读审计 Markdown 文档",
  ],
  [
    "CALL|ch_web_api|bots.receiveMessage|委托 bots.receiveMessage 统一收件、1 秒合并并开跑 20 位并发会话",
    "plugins/ch_web_api/SessionRoutes.js:459",
    "plugins/ch_web_api/SessionRoutes.js:459    ch_web_api -> bots.receiveMessage        | "
      + "说明： 委托 bots.receiveMessage 统一收件、1 秒合并并开跑 20 位并发会话",
  ],
  ["CALL|ch_web_api|builtinTools.decideApproval|提交用户对 CLI 命令审核卡片的允许或拒绝裁决", "plugins/ch_web_api/ApprovalRoutes.js:88",
    "plugins/ch_web_api/ApprovalRoutes.js:88    ch_web_api -> builtinTools.decideApproval | "
      + "说明： 提交用户对 CLI 命令审核卡片的允许或拒绝裁决"],
  [
    "CALL|ch_web_api|builtinTools.listPendingApprovals|读取等待用户确认的 CLI 命令审核卡片列表",
    "plugins/ch_web_api/ApprovalRoutes.js:55",
    "plugins/ch_web_api/ApprovalRoutes.js:55    ch_web_api -> builtinTools.listPendingApprovals | "
      + "说明： 读取等待用户确认的 CLI 命令审核卡片列表",
  ],
  ["CALL|ch_web_api|checklist.addBlock|HTTP 请求向指定工作清单任务追加记录块", "plugins/ch_web_api/ChecklistRoutes.js:296",
    "plugins/ch_web_api/ChecklistRoutes.js:296  ch_web_api -> checklist.addBlock         | "
      + "说明： HTTP 请求向指定工作清单任务追加记录块"],
  ["CALL|ch_web_api|checklist.createItem|HTTP 请求新建工作清单任务", "plugins/ch_web_api/ChecklistRoutes.js:203",
    "plugins/ch_web_api/ChecklistRoutes.js:203  ch_web_api -> checklist.createItem       | "
      + "说明： HTTP 请求新建工作清单任务        "],
  ["CALL|ch_web_api|checklist.deleteBlock|HTTP 请求删除任务记录块", "plugins/ch_web_api/ChecklistRoutes.js:345",
    "plugins/ch_web_api/ChecklistRoutes.js:345  ch_web_api -> checklist.deleteBlock      | "
      + "说明： HTTP 请求删除任务记录块          "],
  ["CALL|ch_web_api|checklist.deleteItem|HTTP 请求同事务删除工作清单任务并升子级", "plugins/ch_web_api/ChecklistRoutes.js:258",
    "plugins/ch_web_api/ChecklistRoutes.js:258  ch_web_api -> checklist.deleteItem       | "
      + "说明： HTTP 请求同事务删除工作清单任务并升子级"],
  ["CALL|ch_web_api|checklist.getItem|按编号读取单条完整工作清单任务详情", "plugins/ch_web_api/ChecklistRoutes.js:165",
    "plugins/ch_web_api/ChecklistRoutes.js:165  ch_web_api -> checklist.getItem          | "
      + "说明： 按编号读取单条完整工作清单任务详情"],
  ["CALL|ch_web_api|checklist.getMeta|读取工作清单轻量总数与单调递增修订号", "plugins/ch_web_api/ChecklistRoutes.js:118",
    "plugins/ch_web_api/ChecklistRoutes.js:118  ch_web_api -> checklist.getMeta          | "
      + "说明： 读取工作清单轻量总数与单调递增修订号"],
  ["CALL|ch_web_api|checklist.listItems|按状态、标签与关键词查询工作清单任务列表", "plugins/ch_web_api/ChecklistRoutes.js:144",
    "plugins/ch_web_api/ChecklistRoutes.js:144  ch_web_api -> checklist.listItems        | "
      + "说明： 按状态、标签与关键词查询工作清单任务列表"],
  ["CALL|ch_web_api|checklist.updateBlock|HTTP 请求局部编辑任务记录块", "plugins/ch_web_api/ChecklistRoutes.js:323",
    "plugins/ch_web_api/ChecklistRoutes.js:323  ch_web_api -> checklist.updateBlock      | "
      + "说明： HTTP 请求局部编辑任务记录块      "],
  ["CALL|ch_web_api|checklist.updateItem|HTTP 请求局部更新工作清单任务", "plugins/ch_web_api/ChecklistRoutes.js:237",
    "plugins/ch_web_api/ChecklistRoutes.js:237  ch_web_api -> checklist.updateItem       | "
      + "说明： HTTP 请求局部更新工作清单任务    "],
  [
    "CALL|ch_web_api|decision.batchImportKnowledge|HTTP 接口批量幂等导入树形知识库并同步磁盘 Vault",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:174",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:174 ch_web_api -> decision.batchImportKnowledge | "
      + "说明： HTTP 接口批量幂等导入树形知识库并同步磁盘 Vault",
  ],
  [
    "CALL|ch_web_api|decision.deleteThinkingNode|HTTP 接口级联删除知识库文档、子树与对应磁盘 Markdown 文件",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:216",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:216 ch_web_api -> decision.deleteThinkingNode | "
      + "说明： HTTP 接口级联删除知识库文档、子树与对应磁盘 Markdown 文件",
  ],
  [
    "CALL|ch_web_api|decision.deleteThinkingNode|HTTP 接口删除思考图节点及全部下级分支",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:180",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:180 ch_web_api -> decision.deleteThinkingNode | "
      + "说明： HTTP 接口删除思考图节点及全部下级分支",
  ],
  [
    "CALL|ch_web_api|decision.evaluateUtterance|语音流停顿后自动调用决策模型判定意图并编排会话节点",
    "plugins/ch_web_api/VoiceDecisionRoutes.js:146",
    "plugins/ch_web_api/VoiceDecisionRoutes.js:146 ch_web_api -> decision.evaluateUtterance | "
      + "说明： 语音流停顿后自动调用决策模型判定意图并编排会话节点",
  ],
  [
    "CALL|ch_web_api|decision.evaluateUtterance|HTTP 接口触发决策模型分析语音/文本指令",
    "plugins/ch_web_api/VoiceDecisionRoutes.js:72",
    "plugins/ch_web_api/VoiceDecisionRoutes.js:72 ch_web_api -> decision.evaluateUtterance | "
      + "说明： HTTP 接口触发决策模型分析语音/文本指令",
  ],
  ["CALL|ch_web_api|decision.getKnowledgeDoc|HTTP 接口读取单条知识库文档及下级子文档", "plugins/ch_web_api/KnowledgeApiRoutes.js:100",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:100 ch_web_api -> decision.getKnowledgeDoc   | "
      + "说明： HTTP 接口读取单条知识库文档及下级子文档"],
  [
    "CALL|ch_web_api|decision.getThinkingGraph|HTTP 接口读取机器人思考图主题、知识双链与检查台账",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:100",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:100 ch_web_api -> decision.getThinkingGraph  | "
      + "说明： HTTP 接口读取机器人思考图主题、知识双链与检查台账",
  ],
  ["CALL|ch_web_api|decision.listKnowledgeDocs|HTTP 接口多条件检索层次化知识库文档列表", "plugins/ch_web_api/KnowledgeApiRoutes.js:75",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:75 ch_web_api -> decision.listKnowledgeDocs | "
      + "说明： HTTP 接口多条件检索层次化知识库文档列表"],
  [
    "CALL|ch_web_api|decision.registerThinkingCheck|HTTP 接口登记约束遵守、知识使用或工具引用记录",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:206",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:206 ch_web_api -> decision.registerThinkingCheck | "
      + "说明： HTTP 接口登记约束遵守、知识使用或工具引用记录",
  ],
  [
    "CALL|ch_web_api|decision.syncKnowledgeDiskVault|HTTP 接口手动触发原生 Obsidian 文件夹全量磁盘同步",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:197",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:197 ch_web_api -> decision.syncKnowledgeDiskVault | "
      + "说明： HTTP 接口手动触发原生 Obsidian 文件夹全量磁盘同步",
  ],
  [
    "CALL|ch_web_api|decision.upsertKnowledgeDoc|HTTP 接口写入知识库文档并镜像同步 Obsidian Markdown 仓库",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:135",
    "plugins/ch_web_api/KnowledgeApiRoutes.js:135 ch_web_api -> decision.upsertKnowledgeDoc | "
      + "说明： HTTP 接口写入知识库文档并镜像同步 Obsidian Markdown 仓库",
  ],
  [
    "CALL|ch_web_api|decision.upsertThinkingNode|HTTP 接口创建或更新思考图节点、双链与演进版本",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:137",
    "plugins/ch_web_api/ThinkingGraphRoutes.js:137 ch_web_api -> decision.upsertThinkingNode | "
      + "说明： HTTP 接口创建或更新思考图节点、双链与演进版本",
  ],
  ["CALL|ch_web_api|feishu.reconnect|触发指定或全部启用飞书应用重连", "plugins/ch_web_api/FeishuRoutes.js:67",
    "plugins/ch_web_api/FeishuRoutes.js:67      ch_web_api -> feishu.reconnect           | "
      + "说明： 触发指定或全部启用飞书应用重连   "],
  ["CALL|ch_web_api|feishu.sendText|经 HTTP 控制接口主动向飞书聊天发送分片纯文本消息", "plugins/ch_web_api/FeishuRoutes.js:125",
    "plugins/ch_web_api/FeishuRoutes.js:125     ch_web_api -> feishu.sendText            | "
      + "说明： 经 HTTP 控制接口主动向飞书聊天发送分片纯文本消息"],
  ["CALL|ch_web_api|feishu.sendText|外置中继回复向飞书聊天发送文本消息", "plugins/ch_web_api/RelayHelpers.js:238",
    "plugins/ch_web_api/RelayHelpers.js:238     ch_web_api -> feishu.sendText            | "
      + "说明： 外置中继回复向飞书聊天发送文本消息"],
  ["CALL|ch_web_api|feishu.status|读取飞书多应用脱敏连接状态快照", "plugins/ch_web_api/FeishuRoutes.js:36",
    "plugins/ch_web_api/FeishuRoutes.js:36      ch_web_api -> feishu.status              | "
      + "说明： 读取飞书多应用脱敏连接状态快照   "],
  ["CALL|ch_web_api|resources.getRuntimeDir|定位会话提示词快照与工具输出产物根目录", "plugins/ch_web_api/SessionArtifactRoutes.js:88",
    "plugins/ch_web_api/SessionArtifactRoutes.js:88 ch_web_api -> resources.getRuntimeDir    | "
      + "说明： 定位会话提示词快照与工具输出产物根目录"],
  ["CALL|ch_web_api|resources.getRuntimeDir|定位托管附件存储根目录", "plugins/ch_web_api/AttachmentRoutes.js:267",
    "plugins/ch_web_api/AttachmentRoutes.js:267 ch_web_api -> resources.getRuntimeDir    | "
      + "说明： 定位托管附件存储根目录           "],
  ["CALL|ch_web_api|resources.getRuntimeDir|解析并确保前端日志落盘目录 logs 存在", "plugins/ch_web_api/ApiRoutes.js:496",
    "plugins/ch_web_api/ApiRoutes.js:496        ch_web_api -> resources.getRuntimeDir    | "
      + "说明： 解析并确保前端日志落盘目录 logs 存在"],
  ["CALL|ch_web_api|resources.getRuntimeDir|解析日志根目录读取脱敏载荷 JSON 快照", "plugins/ch_web_api/ApiRoutes.js:521",
    "plugins/ch_web_api/ApiRoutes.js:521        ch_web_api -> resources.getRuntimeDir    | "
      + "说明： 解析日志根目录读取脱敏载荷 JSON 快照"],
  ["CALL|ch_web_api|resources.getRuntimeDir|解析提示词根目录以在编辑器打开独立提示词文件", "plugins/ch_web_api/DevRoutes.js:91",
    "plugins/ch_web_api/DevRoutes.js:91         ch_web_api -> resources.getRuntimeDir    | "
      + "说明： 解析提示词根目录以在编辑器打开独立提示词文件"],
  ["CALL|ch_web_api|resources.listOnlinePlugins|返回当前在线插件清单", "plugins/ch_web_api/ApiRoutes.js:179",
    "plugins/ch_web_api/ApiRoutes.js:179        ch_web_api -> resources.listOnlinePlugins | "
      + "说明： 返回当前在线插件清单             "],
  ["CALL|ch_web_api|resources.pickBot|为外部 HTTP 工具调用匹配所属机器人与工作区范围", "plugins/ch_web_api/CatalogRoutes.js:43",
    "plugins/ch_web_api/CatalogRoutes.js:43     ch_web_api -> resources.pickBot          | "
      + "说明： 为外部 HTTP 工具调用匹配所属机器人与工作区范围"],
  ["CALL|ch_web_api|resources.pickBot|追加会话消息切换机器人前核验目标机器人已配置存在", "plugins/ch_web_api/SessionRouteHelpers.js:491",
    "plugins/ch_web_api/SessionRouteHelpers.js:491 ch_web_api -> resources.pickBot          | "
      + "说明： 追加会话消息切换机器人前核验目标机器人已配置存在"],
  ["CALL|ch_web_api|resources.reloadConfig|响应设置抽屉请求重读磁盘 config.yaml", "plugins/ch_web_api/ApiRoutes.js:405",
    "plugins/ch_web_api/ApiRoutes.js:405        ch_web_api -> resources.reloadConfig     | "
      + "说明： 响应设置抽屉请求重读磁盘 config.yaml"],
  ["CALL|ch_web_api|resources.resolveBotAndModel|解析入站消息目标模型以计算默认次高档思考强度", "plugins/ch_web_api/SessionRoutes.js:442",
    "plugins/ch_web_api/SessionRoutes.js:442    ch_web_api -> resources.resolveBotAndModel | "
      + "说明： 解析入站消息目标模型以计算默认次高档思考强度"],
  [
    "CALL|ch_web_api|resources.resolveBotAndModel|已有会话未绑定模型时按当前机器人与全局默认模型兜底解析",
    "plugins/ch_web_api/SessionRouteHelpers.js:507",
    "plugins/ch_web_api/SessionRouteHelpers.js:507 ch_web_api -> resources.resolveBotAndModel | "
      + "说明： 已有会话未绑定模型时按当前机器人与全局默认模型兜底解析",
  ],
  [
    "CALL|ch_web_api|resources.updateBotConfig|局部更新机器人配置并无损写回 config.yaml 后热重载生效",
    "plugins/ch_web_api/ApiRoutes.js:365",
    "plugins/ch_web_api/ApiRoutes.js:365        ch_web_api -> resources.updateBotConfig  | "
      + "说明： 局部更新机器人配置并无损写回 config.yaml 后热重载生效",
  ],
  ["CALL|ch_web_api|resources.updateDevConfig|更新开发源码目录与编辑器路径并热重载 config.yaml", "plugins/ch_web_api/ApiRoutes.js:446",
    "plugins/ch_web_api/ApiRoutes.js:446        ch_web_api -> resources.updateDevConfig  | "
      + "说明： 更新开发源码目录与编辑器路径并热重载 config.yaml"],
  ["CALL|ch_web_api|scheduler.createJob|HTTP 请求新建后台定时扫描任务", "plugins/ch_web_api/SchedulerRoutes.js:147",
    "plugins/ch_web_api/SchedulerRoutes.js:147  ch_web_api -> scheduler.createJob        | "
      + "说明： HTTP 请求新建后台定时扫描任务    "],
  ["CALL|ch_web_api|scheduler.deleteJob|HTTP 请求删除后台定时扫描任务", "plugins/ch_web_api/SchedulerRoutes.js:223",
    "plugins/ch_web_api/SchedulerRoutes.js:223  ch_web_api -> scheduler.deleteJob        | "
      + "说明： HTTP 请求删除后台定时扫描任务    "],
  ["CALL|ch_web_api|scheduler.listJobs|HTTP 请求列出后台定时扫描任务规则", "plugins/ch_web_api/SchedulerRoutes.js:83",
    "plugins/ch_web_api/SchedulerRoutes.js:83   ch_web_api -> scheduler.listJobs         | "
      + "说明： HTTP 请求列出后台定时扫描任务规则"],
  ["CALL|ch_web_api|scheduler.triggerJobNow|HTTP 请求手动立即试跑指定后台定时任务", "plugins/ch_web_api/SchedulerRoutes.js:247",
    "plugins/ch_web_api/SchedulerRoutes.js:247  ch_web_api -> scheduler.triggerJobNow    | "
      + "说明： HTTP 请求手动立即试跑指定后台定时任务"],
  ["CALL|ch_web_api|scheduler.updateJob|HTTP 请求局部更新后台定时扫描任务", "plugins/ch_web_api/SchedulerRoutes.js:199",
    "plugins/ch_web_api/SchedulerRoutes.js:199  ch_web_api -> scheduler.updateJob        | "
      + "说明： HTTP 请求局部更新后台定时扫描任务"],
  ["CALL|ch_web_api|sessions.create|为外部 HTTP 工具调用创建受控会话容器", "plugins/ch_web_api/CatalogRoutes.js:55",
    "plugins/ch_web_api/CatalogRoutes.js:55     ch_web_api -> sessions.create            | "
      + "说明： 为外部 HTTP 工具调用创建受控会话容器"],
  [
    "CALL|ch_web_api|sessions.create|依据 session-store 历史消息轨迹在内存中冷恢复已有会话实例",
    "plugins/ch_web_api/SessionRouteHelpers.js:446",
    "plugins/ch_web_api/SessionRouteHelpers.js:446 ch_web_api -> sessions.create            | "
      + "说明： 依据 session-store 历史消息轨迹在内存中冷恢复已有会话实例",
  ],
  ["CALL|ch_web_api|sessions.get|查找活跃会话执行主动停止", "plugins/ch_web_api/SessionRoutes.js:381",
    "plugins/ch_web_api/SessionRoutes.js:381    ch_web_api -> sessions.get               | "
      + "说明： 查找活跃会话执行主动停止         "],
  ["CALL|ch_web_api|sessions.get|外部 HTTP 工具调用复用指定 20 位会话上下文", "plugins/ch_web_api/CatalogRoutes.js:27",
    "plugins/ch_web_api/CatalogRoutes.js:27     ch_web_api -> sessions.get               | "
      + "说明： 外部 HTTP 工具调用复用指定 20 位会话上下文"],
  ["CALL|ch_web_api|sessions.get|追加多轮对话前优先查找内存中已缓存的会话实例", "plugins/ch_web_api/SessionRouteHelpers.js:419",
    "plugins/ch_web_api/SessionRouteHelpers.js:419 ch_web_api -> sessions.get               | "
      + "说明： 追加多轮对话前优先查找内存中已缓存的会话实例"],
  ["CALL|ch_web_api|sessions.getLogPath|读取指定会话对应的切片日志文件路径", "plugins/ch_web_api/SessionRoutes.js:331",
    "plugins/ch_web_api/SessionRoutes.js:331    ch_web_api -> sessions.getLogPath        | "
      + "说明： 读取指定会话对应的切片日志文件路径"],
  ["CALL|ch_web_api|sessions.peek|只读查看内存中活跃会话用于审计文档补全", "plugins/ch_web_api/SessionRouteHelpers.js:578",
    "plugins/ch_web_api/SessionRouteHelpers.js:578 ch_web_api -> sessions.peek              | "
      + "说明： 只读查看内存中活跃会话用于审计文档补全"],
  ["CALL|ch_web_api|sessions.peek|只读合并内存中活跃并发会话状态至机器人连续聊天流", "plugins/ch_web_api/SessionRouteHelpers.js:323",
    "plugins/ch_web_api/SessionRouteHelpers.js:323 ch_web_api -> sessions.peek              | "
      + "说明： 只读合并内存中活跃并发会话状态至机器人连续聊天流"],
  ["CALL|ch_web_api|sessions.peek|只读合并内存中活跃会话思考强度至会话列表", "plugins/ch_web_api/SessionRouteHelpers.js:282",
    "plugins/ch_web_api/SessionRouteHelpers.js:282 ch_web_api -> sessions.peek              | "
      + "说明： 只读合并内存中活跃会话思考强度至会话列表"],
  ["CALL|ch_web_api|sessions.peek|只读合并内存中活跃会话最新运行状态", "plugins/ch_web_api/SessionRoutes.js:108",
    "plugins/ch_web_api/SessionRoutes.js:108    ch_web_api -> sessions.peek              | "
      + "说明： 只读合并内存中活跃会话最新运行状态"],
  ["CALL|ch_web_api|sessions.setArchived|HTTP 接口更新会话归档隐藏或恢复状态", "plugins/ch_web_api/SessionRoutes.js:165",
    "plugins/ch_web_api/SessionRoutes.js:165    ch_web_api -> sessions.setArchived       | "
      + "说明： HTTP 接口更新会话归档隐藏或恢复状态"],
  ["CALL|ch_web_api|sessions.setTitle|HTTP 接口手动设置或清空会话标题", "plugins/ch_web_api/SessionRoutes.js:174",
    "plugins/ch_web_api/SessionRoutes.js:174    ch_web_api -> sessions.setTitle          | "
      + "说明： HTTP 接口手动设置或清空会话标题  "],
];
