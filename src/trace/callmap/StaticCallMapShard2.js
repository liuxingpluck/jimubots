// @ts-check
/**
 * 积木 AI Bus 静态源码定位数据分片 #2（由 srcTools/Gen_Ast_CallMap.ts 自动生成）。
 * 1. 本文件仅含静态定位与预计算定宽列纯数据，零 AST 解析与运行期算宽开销；
 * 2. 请勿手工修改行号；每次重构源码后运行 `npm run ast:gen` 自动校准。
 */

/** 静态调用键 -> [loc] 或 [loc, 预计算定宽列] 元组数组 */
/** @type {readonly (readonly [string, string] | readonly [string, string, string])[]} */
export const STATIC_CALL_SHARD_2 = [
  [
    "CALL|ch_web_api|sessionStore.buildSessionMap|委派 session-store 统一合并持久化与内存活跃会话并组装地图图谱",
    "plugins/ch_web_api/SessionMapRoute.js:55",
    "plugins/ch_web_api/SessionMapRoute.js:55   ch_web_api -> sessionStore.buildSessionMap | "
      + "说明： 委派 session-store 统一合并持久化与内存活跃会话并组装地图图谱",
  ],
  ["CALL|ch_web_api|sessionStore.getSessionDetail|读取单个会话详情及历史消息轨迹", "plugins/ch_web_api/SessionRoutes.js:101",
    "plugins/ch_web_api/SessionRoutes.js:101    ch_web_api -> sessionStore.getSessionDetail | "
      + "说明： 读取单个会话详情及历史消息轨迹   "],
  [
    "CALL|ch_web_api|sessionStore.getSessionDetail|读取会话持久化详情用于审计文档或历史动态渲染",
    "plugins/ch_web_api/SessionRouteHelpers.js:570",
    "plugins/ch_web_api/SessionRouteHelpers.js:570 ch_web_api -> sessionStore.getSessionDetail | "
      + "说明： 读取会话持久化详情用于审计文档或历史动态渲染",
  ],
  [
    "CALL|ch_web_api|sessionStore.getSessionDetail|汇总 PATCH /api/sessions/:id 更新后的归档与标题快照",
    "plugins/ch_web_api/SessionRoutes.js:192",
    "plugins/ch_web_api/SessionRoutes.js:192    ch_web_api -> sessionStore.getSessionDetail | "
      + "说明： 汇总 PATCH /api/sessions/:id 更新后的归档与标题快照",
  ],
  [
    "CALL|ch_web_api|sessionStore.getSessionDetail|内存未命中目标会话，从 session-store 读取完整历史轨迹执行冷恢复",
    "plugins/ch_web_api/SessionRouteHelpers.js:427",
    "plugins/ch_web_api/SessionRouteHelpers.js:427 ch_web_api -> sessionStore.getSessionDetail | "
      + "说明： 内存未命中目标会话，从 session-store 读取完整历史轨迹执行冷恢复",
  ],
  ["CALL|ch_web_api|sessionStore.getSessionMessages|按时间顺序列出指定会话全部持久化消息", "plugins/ch_web_api/SessionRoutes.js:313",
    "plugins/ch_web_api/SessionRoutes.js:313    ch_web_api -> sessionStore.getSessionMessages | "
      + "说明： 按时间顺序列出指定会话全部持久化消息"],
  ["CALL|ch_web_api|sessionStore.listBotMessages|按时间升序查询机器人统一连续聊天消息流", "plugins/ch_web_api/SessionRoutes.js:59",
    "plugins/ch_web_api/SessionRoutes.js:59     ch_web_api -> sessionStore.listBotMessages | "
      + "说明： 按时间升序查询机器人统一连续聊天消息流"],
  [
    "CALL|ch_web_api|sessionStore.listRecentSessions|从 SQLite 读取按 20 位时间 ID 倒序排列的最近会话列表",
    "plugins/ch_web_api/SessionRoutes.js:85",
    "plugins/ch_web_api/SessionRoutes.js:85     ch_web_api -> sessionStore.listRecentSessions | "
      + "说明： 从 SQLite 读取按 20 位时间 ID 倒序排列的最近会话列表",
  ],
  [
    "CALL|ch_web_api|sessionStore.recordExternalMessage|经 session-store 正式落盘外置中继消息并同步聊天流与归档",
    "plugins/ch_web_api/RelayHelpers.js:152",
    "plugins/ch_web_api/RelayHelpers.js:152     ch_web_api -> sessionStore.recordExternalMessage | "
      + "说明： 经 session-store 正式落盘外置中继消息并同步聊天流与归档",
  ],
  [
    "CALL|ch_web_api|sessionStore.updateSessionMapMeta|HTTP 接口更新会话地图节点编辑与划掉删除线状态",
    "plugins/ch_web_api/SessionRoutes.js:290",
    "plugins/ch_web_api/SessionRoutes.js:290    ch_web_api -> sessionStore.updateSessionMapMeta | "
      + "说明： HTTP 接口更新会话地图节点编辑与划掉删除线状态",
  ],
  ["CALL|ch_web_api|store.queryAll|外置程序拉取中继收件箱消息清单", "plugins/ch_web_api/RelayRoutes.js:155",
    "plugins/ch_web_api/RelayRoutes.js:155      ch_web_api -> store.queryAll             | "
      + "说明： 外置程序拉取中继收件箱消息清单   "],
  ["CALL|ch_web_api|store.queryOne|读取界面引导完成进度偏好", "plugins/ch_web_api/ApiRoutes.js:266",
    "plugins/ch_web_api/ApiRoutes.js:266        ch_web_api -> store.queryOne             | "
      + "说明： 读取界面引导完成进度偏好         "],
  ["CALL|ch_web_api|store.queryOne|回复前读取目标中继消息原始记录", "plugins/ch_web_api/RelayRoutes.js:297",
    "plugins/ch_web_api/RelayRoutes.js:297      ch_web_api -> store.queryOne             | "
      + "说明： 回复前读取目标中继消息原始记录   "],
  ["CALL|ch_web_api|store.queryOne|增量合并前端引导进度偏好前读取现有记录", "plugins/ch_web_api/ApiRoutes.js:288",
    "plugins/ch_web_api/ApiRoutes.js:288        ch_web_api -> store.queryOne             | "
      + "说明： 增量合并前端引导进度偏好前读取现有记录"],
  ["CALL|ch_web_api|store.registerTable|初始化：注册前端引导与界面偏好持久化表", "plugins/ch_web_api/Index.js:147",
    "plugins/ch_web_api/Index.js:147            ch_web_api -> store.registerTable        | "
      + "初始化： 注册前端引导与界面偏好持久化表 "],
  ["CALL|ch_web_api|store.runSql|持久化前端引导与界面偏好至 SQLite", "plugins/ch_web_api/ApiRoutes.js:308",
    "plugins/ch_web_api/ApiRoutes.js:308        ch_web_api -> store.runSql               | "
      + "说明： 持久化前端引导与界面偏好至 SQLite"],
  ["CALL|ch_web_api|tools.execute|外部 HTTP 接口按机器人与会话边界安全执行已注册工具", "plugins/ch_web_api/CatalogRoutes.js:140",
    "plugins/ch_web_api/CatalogRoutes.js:140    ch_web_api -> tools.execute              | "
      + "说明： 外部 HTTP 接口按机器人与会话边界安全执行已注册工具"],
  ["CALL|ch_web_api|tools.listAll|读取全部已注册工具清单与参数 Schema 供内外 AI 发现调用", "plugins/ch_web_api/CatalogRoutes.js:103",
    "plugins/ch_web_api/CatalogRoutes.js:103    ch_web_api -> tools.listAll              | "
      + "说明： 读取全部已注册工具清单与参数 Schema 供内外 AI 发现调用"],
  [
    "CALL|ch_web_api|workspaces.buildWorkspaceSessionMap|组装工作区内全部会话的树形分层地图快照",
    "plugins/ch_web_api/WorkspaceRoutes.js:247",
    "plugins/ch_web_api/WorkspaceRoutes.js:247  ch_web_api -> workspaces.buildWorkspaceSessionMap | "
      + "说明： 组装工作区内全部会话的树形分层地图快照",
  ],
  ["CALL|ch_web_api|workspaces.createWorkspace|HTTP 请求安全创建新工作区目录与记录", "plugins/ch_web_api/WorkspaceRoutes.js:174",
    "plugins/ch_web_api/WorkspaceRoutes.js:174  ch_web_api -> workspaces.createWorkspace | "
      + "说明： HTTP 请求安全创建新工作区目录与记录"],
  ["CALL|ch_web_api|workspaces.listWorkspaceFiles|安全读取工作区相对文件与目录清单", "plugins/ch_web_api/WorkspaceRoutes.js:205",
    "plugins/ch_web_api/WorkspaceRoutes.js:205  ch_web_api -> workspaces.listWorkspaceFiles | "
      + "说明： 安全读取工作区相对文件与目录清单 "],
  ["CALL|ch_web_api|workspaces.listWorkspaces|读取多工作区摘要列表与关联会话统计", "plugins/ch_web_api/WorkspaceRoutes.js:136",
    "plugins/ch_web_api/WorkspaceRoutes.js:136  ch_web_api -> workspaces.listWorkspaces  | "
      + "说明： 读取多工作区摘要列表与关联会话统计"],
  [
    "CALL|ch_web_api|workspaces.startOrForkSession|HTTP 请求在工作区内发起根会话或从任意节点分叉新并发会话",
    "plugins/ch_web_api/WorkspaceRoutes.js:301",
    "plugins/ch_web_api/WorkspaceRoutes.js:301  ch_web_api -> workspaces.startOrForkSession | "
      + "说明： HTTP 请求在工作区内发起根会话或从任意节点分叉新并发会话",
  ],
  ["CALL|checklist|store.registerTable|初始化：注册工作清单记录块表 checklist_blocks 及其索引", "plugins/checklist/Schema.js:108",
    "plugins/checklist/Schema.js:108            checklist -> store.registerTable         | "
      + "初始化： 注册工作清单记录块表 checklist_blocks 及其索引"],
  ["CALL|checklist|store.registerTable|初始化：注册工作清单主任务表 checklist_items 及其索引", "plugins/checklist/Schema.js:90",
    "plugins/checklist/Schema.js:90             checklist -> store.registerTable         | "
      + "初始化： 注册工作清单主任务表 checklist_items 及其索引"],
  [
    "CALL|checklist|tools.register|初始化：登记 checklist_add_block 工具供 AI 追加工作清单任务记录块",
    "plugins/checklist/ChecklistTools.js:207",
    "plugins/checklist/ChecklistTools.js:207    checklist -> tools.register              | "
      + "初始化： 登记 checklist_add_block 工具供 AI 追加工作清单任务记录块",
  ],
  ["CALL|checklist|tools.register|初始化：登记 checklist_create 工具供 AI 新建工作清单任务", "plugins/checklist/ChecklistTools.js:95",
    "plugins/checklist/ChecklistTools.js:95     checklist -> tools.register              | "
      + "初始化： 登记 checklist_create 工具供 AI 新建工作清单任务"],
  ["CALL|checklist|tools.register|初始化：登记 checklist_list 工具供 AI 检索工作清单任务", "plugins/checklist/ChecklistTools.js:60",
    "plugins/checklist/ChecklistTools.js:60     checklist -> tools.register              | "
      + "初始化： 登记 checklist_list 工具供 AI 检索工作清单任务"],
  ["CALL|checklist|tools.register|初始化：登记 checklist_update 工具供 AI 更新工作清单任务", "plugins/checklist/ChecklistTools.js:150",
    "plugins/checklist/ChecklistTools.js:150    checklist -> tools.register              | "
      + "初始化： 登记 checklist_update 工具供 AI 更新工作清单任务"],
  ["CALL|cli|resources.resolveBotAndModel|按命令行参数或默认配置统一解析机器人与生效模型", "Cli.js:95",
    "Cli.js:95                                  cli -> resources.resolveBotAndModel      | "
      + "说明： 按命令行参数或默认配置统一解析机器人与生效模型"],
  ["CALL|cli|sessions.create|创建带 20 位时间有序编号的内存会话实例", "Cli.js:113",
    "Cli.js:113                                 cli -> sessions.create                   | "
      + "说明： 创建带 20 位时间有序编号的内存会话实例"],
  ["CALL|cli|sessions.getLogPath|获取当前会话的切片日志路径", "Cli.js:147",
    "Cli.js:147                                 cli -> sessions.getLogPath               | "
      + "说明： 获取当前会话的切片日志路径       "],
  ["CALL|decision|bots.receiveMessage|语音决策触发：从指定节点分叉开枝散叶并发新会话", "plugins/decision/VoiceDecisionActions.js:185",
    "plugins/decision/VoiceDecisionActions.js:185 decision -> bots.receiveMessage          | "
      + "说明： 语音决策触发：从指定节点分叉开枝散叶并发新会话"],
  ["CALL|decision|bots.receiveMessage|语音决策触发：向已有节点续聊追加内容", "plugins/decision/VoiceDecisionActions.js:215",
    "plugins/decision/VoiceDecisionActions.js:215 decision -> bots.receiveMessage          | "
      + "说明： 语音决策触发：向已有节点续聊追加内容"],
  ["CALL|decision|bots.receiveMessage|语音决策触发：新建根对话会话", "plugins/decision/VoiceDecisionActions.js:169",
    "plugins/decision/VoiceDecisionActions.js:169 decision -> bots.receiveMessage          | "
      + "说明： 语音决策触发：新建根对话会话     "],
  ["CALL|decision|model.completeSimple|调用快速大模型分析语音转写文本应触发何种地图与会话动作", "plugins/decision/Index.js:234",
    "plugins/decision/Index.js:234              decision -> model.completeSimple         | "
      + "说明： 调用快速大模型分析语音转写文本应触发何种地图与会话动作"],
  [
    "CALL|decision|resources.getRuntimeDir|获取或创建 knowledge 原生 Obsidian 知识库根目录",
    "plugins/decision/KnowledgeVaultSync.js:88",
    "plugins/decision/KnowledgeVaultSync.js:88  decision -> resources.getRuntimeDir      | "
      + "说明： 获取或创建 knowledge 原生 Obsidian 知识库根目录",
  ],
  [
    "CALL|decision|resources.getRuntimeDir|清理已删除知识节点对应的 Obsidian Markdown 文件",
    "plugins/decision/KnowledgeVaultSync.js:201",
    "plugins/decision/KnowledgeVaultSync.js:201 decision -> resources.getRuntimeDir      | "
      + "说明： 清理已删除知识节点对应的 Obsidian Markdown 文件",
  ],
  [
    "CALL|decision|resources.getRuntimeDir|同步单个思考与知识节点至 Obsidian 原生 Markdown 仓库",
    "plugins/decision/KnowledgeVaultSync.js:155",
    "plugins/decision/KnowledgeVaultSync.js:155 decision -> resources.getRuntimeDir      | "
      + "说明： 同步单个思考与知识节点至 Obsidian 原生 Markdown 仓库",
  ],
  ["CALL|decision|resources.pickBot|读取当前机器人默认模型作为决策大脑优先候选", "plugins/decision/VoiceDecisionActions.js:45",
    "plugins/decision/VoiceDecisionActions.js:45 decision -> resources.pickBot            | "
      + "说明： 读取当前机器人默认模型作为决策大脑优先候选"],
  [
    "CALL|decision|resources.resolveModel|校验候选决策模型是否可直接推理（排除 external-relay）",
    "plugins/decision/VoiceDecisionActions.js:28",
    "plugins/decision/VoiceDecisionActions.js:28 decision -> resources.resolveModel       | "
      + "说明： 校验候选决策模型是否可直接推理（排除 external-relay）",
  ],
  ["CALL|decision|sessions.get|语音决策触发：立即喊停运行中会话", "plugins/decision/VoiceDecisionActions.js:259",
    "plugins/decision/VoiceDecisionActions.js:259 decision -> sessions.get                 | "
      + "说明： 语音决策触发：立即喊停运行中会话 "],
  ["CALL|decision|sessions.peek|划掉旧节点前先停掉可能仍在运行的并发任务", "plugins/decision/VoiceDecisionActions.js:235",
    "plugins/decision/VoiceDecisionActions.js:235 decision -> sessions.peek                | "
      + "说明： 划掉旧节点前先停掉可能仍在运行的并发任务"],
  ["CALL|decision|sessions.peek|检查待续聊目标会话是否正在运行中", "plugins/decision/VoiceDecisionActions.js:200",
    "plugins/decision/VoiceDecisionActions.js:200 decision -> sessions.peek                | "
      + "说明： 检查待续聊目标会话是否正在运行中 "],
  ["CALL|decision|sessionStore.buildSessionMap|读取近期会话地图节点供决策模型理解父子脉络", "plugins/decision/Index.js:207",
    "plugins/decision/Index.js:207              decision -> sessionStore.buildSessionMap | "
      + "说明： 读取近期会话地图节点供决策模型理解父子脉络"],
  [
    "CALL|decision|sessionStore.updateSessionMapMeta|语音决策触发：为旧节点打上作废删除线并保留地图可见",
    "plugins/decision/VoiceDecisionActions.js:247",
    "plugins/decision/VoiceDecisionActions.js:247 decision -> sessionStore.updateSessionMapMeta | "
      + "说明： 语音决策触发：为旧节点打上作废删除线并保留地图可见",
  ],
  [
    "CALL|decision|sessionStore.updateSessionMapMeta|语音决策同步写入会话地图节点标题、备注或指定坐标",
    "plugins/decision/VoiceDecisionActions.js:120",
    "plugins/decision/VoiceDecisionActions.js:120 decision -> sessionStore.updateSessionMapMeta | "
      + "说明： 语音决策同步写入会话地图节点标题、备注或指定坐标",
  ],
  ["CALL|decision|store.queryAll|按机器人读取知识库节点同步列表", "plugins/decision/KnowledgeVaultFsHelper.js:167",
    "plugins/decision/KnowledgeVaultFsHelper.js:167 decision -> store.queryAll               | "
      + "说明： 按机器人读取知识库节点同步列表   "],
  ["CALL|decision|store.queryAll|查询机器人思考图约束与知识工具引用检查登记记录", "plugins/decision/ThinkingGraphStore.js:284",
    "plugins/decision/ThinkingGraphStore.js:284 decision -> store.queryAll               | "
      + "说明： 查询机器人思考图约束与知识工具引用检查登记记录"],
  ["CALL|decision|store.queryAll|查询机器人思考图主题、知识卡片、工具节点、双链与演进历史", "plugins/decision/ThinkingGraphStore.js:276",
    "plugins/decision/ThinkingGraphStore.js:276 decision -> store.queryAll               | "
      + "说明： 查询机器人思考图主题、知识卡片、工具节点、双链与演进历史"],
  ["CALL|decision|store.queryAll|读取知识库文档的直属下级子文档列表", "plugins/decision/KnowledgeVaultFsHelper.js:323",
    "plugins/decision/KnowledgeVaultFsHelper.js:323 decision -> store.queryAll               | "
      + "说明： 读取知识库文档的直属下级子文档列表"],
  ["CALL|decision|store.queryAll|跨机器人读取全量知识库节点列表", "plugins/decision/KnowledgeVaultFsHelper.js:177",
    "plugins/decision/KnowledgeVaultFsHelper.js:177 decision -> store.queryAll               | "
      + "说明： 跨机器人读取全量知识库节点列表   "],
  ["CALL|decision|store.queryAll|删除节点后扫描存活节点清理悬空双向链接", "plugins/decision/ThinkingGraphExtHelper.js:497",
    "plugins/decision/ThinkingGraphExtHelper.js:497 decision -> store.queryAll               | "
      + "说明： 删除节点后扫描存活节点清理悬空双向链接"],
  ["CALL|decision|store.queryAll|收集同机器人思考节点父子关系以级联删除子分支", "plugins/decision/ThinkingGraphStore.js:453",
    "plugins/decision/ThinkingGraphStore.js:453 decision -> store.queryAll               | "
      + "说明： 收集同机器人思考节点父子关系以级联删除子分支"],
  ["CALL|decision|store.queryOne|读取单个知识库文档详情", "plugins/decision/KnowledgeVaultFsHelper.js:315",
    "plugins/decision/KnowledgeVaultFsHelper.js:315 decision -> store.queryOne               | "
      + "说明： 读取单个知识库文档详情           "],
  ["CALL|decision|store.queryOne|更新前检查既有思考节点快照", "plugins/decision/ThinkingGraphStore.js:326",
    "plugins/decision/ThinkingGraphStore.js:326 decision -> store.queryOne               | "
      + "说明： 更新前检查既有思考节点快照       "],
  ["CALL|decision|store.queryOne|核验目标思考节点是否存在并补齐归属机器人", "plugins/decision/ThinkingGraphStore.js:497",
    "plugins/decision/ThinkingGraphStore.js:497 decision -> store.queryOne               | "
      + "说明： 核验目标思考节点是否存在并补齐归属机器人"],
  ["CALL|decision|store.queryOne|核验双向双链目标节点是否存在", "plugins/decision/ThinkingGraphExtHelper.js:466",
    "plugins/decision/ThinkingGraphExtHelper.js:466 decision -> store.queryOne               | "
      + "说明： 核验双向双链目标节点是否存在     "],
  ["CALL|decision|store.queryOne|删除节点前读取归属机器人以同步清理磁盘知识库文件", "plugins/decision/Index.js:110",
    "plugins/decision/Index.js:110              decision -> store.queryOne               | "
      + "说明： 删除节点前读取归属机器人以同步清理磁盘知识库文件"],
  ["CALL|decision|store.queryOne|删除前查找思考节点归属机器人以便级联清理子树", "plugins/decision/ThinkingGraphStore.js:445",
    "plugins/decision/ThinkingGraphStore.js:445 decision -> store.queryOne               | "
      + "说明： 删除前查找思考节点归属机器人以便级联清理子树"],
  ["CALL|decision|store.queryOne|双向双链同步前读取目标思考节点扩展字段", "plugins/decision/ThinkingGraphExtHelper.js:398",
    "plugins/decision/ThinkingGraphExtHelper.js:398 decision -> store.queryOne               | "
      + "说明： 双向双链同步前读取目标思考节点扩展字段"],
  ["CALL|decision|store.registerTable|初始化：登记思考图节点与主题约束持久化表", "plugins/decision/ThinkingGraphStore.js:243",
    "plugins/decision/ThinkingGraphStore.js:243 decision -> store.registerTable          | "
      + "初始化： 登记思考图节点与主题约束持久化表"],
  ["CALL|decision|store.registerTable|初始化：登记思考图强制约束执行检查登记表", "plugins/decision/ThinkingGraphStore.js:251",
    "plugins/decision/ThinkingGraphStore.js:251 decision -> store.registerTable          | "
      + "初始化： 登记思考图强制约束执行检查登记表"],
  ["CALL|decision|store.runSql|持久化更新既有思考图节点、标签、双链与演进历史", "plugins/decision/ThinkingGraphStore.js:384",
    "plugins/decision/ThinkingGraphStore.js:384 decision -> store.runSql                 | "
      + "说明： 持久化更新既有思考图节点、标签、双链与演进历史"],
  ["CALL|decision|store.runSql|持久化新建思考图节点、扩展标签、双链与初始演进版本", "plugins/decision/ThinkingGraphStore.js:402",
    "plugins/decision/ThinkingGraphStore.js:402 decision -> store.runSql                 | "
      + "说明： 持久化新建思考图节点、扩展标签、双链与初始演进版本"],
  ["CALL|decision|store.runSql|级联清理被删思考节点关联的强制约束检查记录", "plugins/decision/ThinkingGraphStore.js:461",
    "plugins/decision/ThinkingGraphStore.js:461 decision -> store.runSql                 | "
      + "说明： 级联清理被删思考节点关联的强制约束检查记录"],
  ["CALL|decision|store.runSql|级联删除目标思考节点及全部子分支", "plugins/decision/ThinkingGraphStore.js:466",
    "plugins/decision/ThinkingGraphStore.js:466 decision -> store.runSql                 | "
      + "说明： 级联删除目标思考节点及全部子分支 "],
  ["CALL|decision|store.runSql|写入约束遵守、知识使用或工具引用登记台账", "plugins/decision/ThinkingGraphStore.js:538",
    "plugins/decision/ThinkingGraphStore.js:538 decision -> store.runSql                 | "
      + "说明： 写入约束遵守、知识使用或工具引用登记台账"],
  [
    "CALL|decision|tools.register|登记 thinking_graph_get 工具供内外 AI 读取中心主题与强行约束",
    "plugins/decision/ThinkingGraphTools.js:88",
    "plugins/decision/ThinkingGraphTools.js:88  decision -> tools.register               | "
      + "说明： 登记 thinking_graph_get 工具供内外 AI 读取中心主题与强行约束",
  ],
  [
    "CALL|decision|tools.register|登记 thinking_graph_register_check 工具强制 AI 登记规范与知识引用情况",
    "plugins/decision/ThinkingGraphTools.js:200",
    "plugins/decision/ThinkingGraphTools.js:200 decision -> tools.register               | "
      + "说明： 登记 thinking_graph_register_check 工具强制 AI 登记规范与知识引用情况",
  ],
  [
    "CALL|decision|tools.register|登记 thinking_graph_upsert_node 工具供内外 AI 维护主题与知识双链",
    "plugins/decision/ThinkingGraphTools.js:117",
    "plugins/decision/ThinkingGraphTools.js:117 decision -> tools.register               | "
      + "说明： 登记 thinking_graph_upsert_node 工具供内外 AI 维护主题与知识双链",
  ],
  ["CALL|model-runner|resources.resolveModel|按 provider/model 解析上游供应商配置与纯模型名", "plugins/model-runner/Index.js:392",
    "plugins/model-runner/Index.js:392          model-runner -> resources.resolveModel   | "
      + "说明： 按 provider/model 解析上游供应商配置与纯模型名"],
  ["CALL|scheduler|store.registerTable|初始化：注册后台定时扫描任务表 scheduled_jobs 及其索引", "plugins/scheduler/Schema.js:63",
    "plugins/scheduler/Schema.js:63             scheduler -> store.registerTable         | "
      + "初始化： 注册后台定时扫描任务表 scheduled_jobs 及其索引"],
  [
    "CALL|scheduler|tools.register|初始化：登记 scheduler_create 工具供 AI 新建后台定时扫描任务",
    "plugins/scheduler/SchedulerTools.js:88",
    "plugins/scheduler/SchedulerTools.js:88     scheduler -> tools.register              | "
      + "初始化： 登记 scheduler_create 工具供 AI 新建后台定时扫描任务",
  ],
  ["CALL|scheduler|tools.register|初始化：登记 scheduler_list 工具供 AI 查看后台定时扫描任务", "plugins/scheduler/SchedulerTools.js:50",
    "plugins/scheduler/SchedulerTools.js:50     scheduler -> tools.register              | "
      + "初始化： 登记 scheduler_list 工具供 AI 查看后台定时扫描任务"],
  [
    "CALL|scheduler|tools.register|初始化：登记 scheduler_toggle 工具供 AI 启停或删除后台定时扫描任务",
    "plugins/scheduler/SchedulerTools.js:147",
    "plugins/scheduler/SchedulerTools.js:147    scheduler -> tools.register              | "
      + "初始化： 登记 scheduler_toggle 工具供 AI 启停或删除后台定时扫描任务",
  ],
  ["CALL|session-store|resources.getRuntimeDir|初始化：确保机器人按天聊天归档根目录 bots 存在", "plugins/session-store/Index.js:159",
    "plugins/session-store/Index.js:159         session-store -> resources.getRuntimeDir | "
      + "初始化： 确保机器人按天聊天归档根目录 bots 存在"],
  ["CALL|session-store|resources.pickBot|外置消息落盘时解析关联机器人基础配置", "plugins/session-store/SessionQueryFacade.js:192",
    "plugins/session-store/SessionQueryFacade.js:192 session-store -> resources.pickBot       | "
      + "说明： 外置消息落盘时解析关联机器人基础配置"],
  [
    "CALL|session-store|sessions.listInstances|单次只读提取内存会话实例以叠加工作区实时运行统计",
    "plugins/session-store/WorkspaceStatsHelper.js:148",
    "plugins/session-store/WorkspaceStatsHelper.js:148 session-store -> sessions.listInstances  | "
      + "说明： 单次只读提取内存会话实例以叠加工作区实时运行统计",
  ],
  [
    "CALL|session-store|sessions.listInstances|单次只读提取匹配条件的内存活跃会话以合并会话地图",
    "plugins/session-store/MapQueryHelper.js:520",
    "plugins/session-store/MapQueryHelper.js:520 session-store -> sessions.listInstances  | "
      + "说明： 单次只读提取匹配条件的内存活跃会话以合并会话地图",
  ],
  ["CALL|session-store|sessions.peek|按需同步尚未首次落盘的内存会话主行后再更新扩展状态", "plugins/session-store/Index.js:399",
    "plugins/session-store/Index.js:399         session-store -> sessions.peek           | "
      + "说明： 按需同步尚未首次落盘的内存会话主行后再更新扩展状态"],
  ["CALL|session-store|sessions.peek|外置消息落盘后检查内存缓存并合法同步最新消息与状态", "plugins/session-store/SessionQueryFacade.js:250",
    "plugins/session-store/SessionQueryFacade.js:250 session-store -> sessions.peek           | "
      + "说明： 外置消息落盘后检查内存缓存并合法同步最新消息与状态"],
  ["CALL|session-store|sessions.peek|优先只读查询内存会话的工作区归属与运行状态", "plugins/session-store/WorkspaceStatsHelper.js:233",
    "plugins/session-store/WorkspaceStatsHelper.js:233 session-store -> sessions.peek           | "
      + "说明： 优先只读查询内存会话的工作区归属与运行状态"],
  [
    "CALL|session-store|store.queryAll|按 (bot_id, created_at DESC, id DESC) 复合索引分页读取机器人连续聊天流",
    "plugins/session-store/MessageQueryHelper.js:324",
    "plugins/session-store/MessageQueryHelper.js:324 session-store -> store.queryAll          | "
      + "说明： 按 (bot_id, created_at DESC, id DESC) 复合索引分页读取机器人连续聊天流",
  ],
  ["CALL|session-store|store.queryAll|按消息 ID 解析机器人聊天流向前翻页游标边界", "plugins/session-store/MessageQueryHelper.js:256",
    "plugins/session-store/MessageQueryHelper.js:256 session-store -> store.queryAll          | "
      + "说明： 按消息 ID 解析机器人聊天流向前翻页游标边界"],
  ["CALL|session-store|store.queryAll|按需读取各会话末条助手回复受控短预览", "plugins/session-store/MapQueryHelper.js:119",
    "plugins/session-store/MapQueryHelper.js:119 session-store -> store.queryAll          | "
      + "说明： 按需读取各会话末条助手回复受控短预览"],
  ["CALL|session-store|store.queryAll|按需读取各会话首条用户提问受控短预览", "plugins/session-store/MapQueryHelper.js:98",
    "plugins/session-store/MapQueryHelper.js:98 session-store -> store.queryAll          | "
      + "说明： 按需读取各会话首条用户提问受控短预览"],
  ["CALL|session-store|store.queryAll|汇总会话地图节点的消息与工具调用计数", "plugins/session-store/MapQueryHelper.js:55",
    "plugins/session-store/MapQueryHelper.js:55 session-store -> store.queryAll          | "
      + "说明： 汇总会话地图节点的消息与工具调用计数"],
  [
    "CALL|session-store|store.queryAll|检测 sessions 表是否包含 ext_json 列以安全联查思考强度字段",
    "plugins/session-store/MessageQueryHelper.js:38",
    "plugins/session-store/MessageQueryHelper.js:38 session-store -> store.queryAll          | "
      + "说明： 检测 sessions 表是否包含 ext_json 列以安全联查思考强度字段",
  ],
  [
    "CALL|session-store|store.queryAll|快速检查 sessions 表是否存在尚未回填 workspace_id 的历史老行",
    "plugins/session-store/MessageQueryHelper.js:55",
    "plugins/session-store/MessageQueryHelper.js:55 session-store -> store.queryAll          | "
      + "说明： 快速检查 sessions 表是否存在尚未回填 workspace_id 的历史老行",
  ],
  [
    "CALL|session-store|store.queryAll|启动时一次性回填仅存在于旧 messages 表的历史消息至 bot_messages",
    "plugins/session-store/MessageQueryHelper.js:181",
    "plugins/session-store/MessageQueryHelper.js:181 session-store -> store.queryAll          | "
      + "说明： 启动时一次性回填仅存在于旧 messages 表的历史消息至 bot_messages",
  ],
  [
    "CALL|session-store|store.queryAll|启动自检 sessions 表结构，单一入口兼容老库补齐多 Bot 与工作区列",
    "plugins/session-store/MessageQueryHelper.js:121",
    "plugins/session-store/MessageQueryHelper.js:121 session-store -> store.queryAll          | "
      + "说明： 启动自检 sessions 表结构，单一入口兼容老库补齐多 Bot 与工作区列",
  ],
  [
    "CALL|session-store|store.queryAll|一次性分批回填老库 sessions.workspace_id 工作区关联字段",
    "plugins/session-store/MessageQueryHelper.js:66",
    "plugins/session-store/MessageQueryHelper.js:66 session-store -> store.queryAll          | "
      + "说明： 一次性分批回填老库 sessions.workspace_id 工作区关联字段",
  ],
  ["CALL|session-store|store.registerTable|初始化：注册 bot_messages 机器人统一聊天消息表", "plugins/session-store/Index.js:138",
    "plugins/session-store/Index.js:138         session-store -> store.registerTable     | "
      + "初始化： 注册 bot_messages 机器人统一聊天消息表"],
  ["CALL|session-store|store.registerTable|初始化：注册 messages 消息流水表", "plugins/session-store/Index.js:124",
    "plugins/session-store/Index.js:124         session-store -> store.registerTable     | "
      + "初始化： 注册 messages 消息流水表       "],
  ["CALL|session-store|store.registerTable|初始化：注册 sessions 主数据表", "plugins/session-store/Index.js:110",
    "plugins/session-store/Index.js:110         session-store -> store.registerTable     | "
      + "初始化： 注册 sessions 主数据表         "],
  ["CALL|session-store|store.runSql|初始化：收敛历史遗留 running 会话为 stopped 防止前端永久挂起", "plugins/session-store/Index.js:188",
    "plugins/session-store/Index.js:188         session-store -> store.runSql            | "
      + "初始化： 收敛历史遗留 running 会话为 stopped 防止前端永久挂起"],
  [
    "CALL|session-store|store.runSql|回填历史会话的 workspace_id 列以走 idx_sessions_workspace_id 索引",
    "plugins/session-store/MessageQueryHelper.js:98",
    "plugins/session-store/MessageQueryHelper.js:98 session-store -> store.runSql            | "
      + "说明： 回填历史会话的 workspace_id 列以走 idx_sessions_workspace_id 索引",
  ],
  [
    "CALL|session-store|store.runSql|确保 sessions 表具备 (workspace_id, id DESC) 查询索引",
    "plugins/session-store/MessageQueryHelper.js:149",
    "plugins/session-store/MessageQueryHelper.js:149 session-store -> store.runSql            | "
      + "说明： 确保 sessions 表具备 (workspace_id, id DESC) 查询索引",
  ],
  ["CALL|sessions|resources.isPluginOnline|更新会话归档状态或标题前检查 session-store 插件是否在线", "sessions/StateHelper.js:323",
    "sessions/StateHelper.js:323                sessions -> resources.isPluginOnline     | "
      + "说明： 更新会话归档状态或标题前检查 session-store 插件是否在线"],
  ["CALL|sessions|resources.pickBot|切换当前处理机器人时同步解析最新机器人展示名称", "sessions/StateHelper.js:191",
    "sessions/StateHelper.js:191                sessions -> resources.pickBot            | "
      + "说明： 切换当前处理机器人时同步解析最新机器人展示名称"],
  [
    "CALL|sessions|sessionStore.updateSessionArchiveState|更新会话归档隐藏状态并持久化写入 sessions.ext_json",
    "sessions/StateHelper.js:434",
    "sessions/StateHelper.js:434                sessions -> sessionStore.updateSessionArchiveState | "
      + "说明： 更新会话归档隐藏状态并持久化写入 sessions.ext_json",
  ],
  ["CALL|sessions|sessionStore.updateSessionTitle|更新会话目的标题并持久化写入 sessions.ext_json", "sessions/StateHelper.js:522",
    "sessions/StateHelper.js:522                sessions -> sessionStore.updateSessionTitle | "
      + "说明： 更新会话目的标题并持久化写入 sessions.ext_json"],
  ["CALL|sessions|tools.execute|经关口三审查并执行单次工具调用", "sessions/LoopHelper.js:178",
    "sessions/LoopHelper.js:178                 sessions -> tools.execute                | "
      + "说明： 经关口三审查并执行单次工具调用   "],
  ["CALL|sessions|tools.listForKind|读取当前会话类型可见的工具定义清单", "sessions/LoopHelper.js:296",
    "sessions/LoopHelper.js:296                 sessions -> tools.listForKind            | "
      + "说明： 读取当前会话类型可见的工具定义清单"],
  ["CALL|workspaces|resources.getRuntimeDir|获取并确保工作区总根目录存在", "plugins/workspaces/WorkspaceHelpers.js:58",
    "plugins/workspaces/WorkspaceHelpers.js:58  workspaces -> resources.getRuntimeDir    | "
      + "说明： 获取并确保工作区总根目录存在     "],
  [
    "CALL|workspaces|resources.resolveBotAndModel|统一按优先级解析工作区会话的目标机器人与生效模型",
    "plugins/workspaces/WorkspaceSessionGuards.js:22",
    "plugins/workspaces/WorkspaceSessionGuards.js:22 workspaces -> resources.resolveBotAndModel | "
      + "说明： 统一按优先级解析工作区会话的目标机器人与生效模型",
  ],
  ["CALL|workspaces|sessions.create|在工作区创建 20 位并发会话并记录归属与分叉血缘", "plugins/workspaces/WorkspaceSessionOps.js:126",
    "plugins/workspaces/WorkspaceSessionOps.js:126 workspaces -> sessions.create            | "
      + "说明： 在工作区创建 20 位并发会话并记录归属与分叉血缘"],
  [
    "CALL|workspaces|sessionStore.buildSessionMap|委派 session-store 组装指定工作区的树形会话地图快照",
    "plugins/workspaces/WorkspaceSessionOps.js:199",
    "plugins/workspaces/WorkspaceSessionOps.js:199 workspaces -> sessionStore.buildSessionMap | "
      + "说明： 委派 session-store 组装指定工作区的树形会话地图快照",
  ],
  [
    "CALL|workspaces|sessionStore.getSessionWorkspaceInfo|经 session-store 查询分叉来源父会话状态及所属工作区",
    "plugins/workspaces/WorkspaceSessionGuards.js:63",
    "plugins/workspaces/WorkspaceSessionGuards.js:63 workspaces -> sessionStore.getSessionWorkspaceInfo | "
      + "说明： 经 session-store 查询分叉来源父会话状态及所属工作区",
  ],
  [
    "CALL|workspaces|sessionStore.queryWorkspaceStats|经 session-store 一次性聚合统计全部工作区的持久化与内存活跃会话状态",
    "plugins/workspaces/WorkspaceOps.js:136",
    "plugins/workspaces/WorkspaceOps.js:136     workspaces -> sessionStore.queryWorkspaceStats | "
      + "说明： 经 session-store 一次性聚合统计全部工作区的持久化与内存活跃会话状态",
  ],
  ["CALL|workspaces|store.queryAll|检查 workspaces 是否存在大小写重名再建唯一索引", "plugins/workspaces/Schema.js:69",
    "plugins/workspaces/Schema.js:69            workspaces -> store.queryAll             | "
      + "说明： 检查 workspaces 是否存在大小写重名再建唯一索引"],
  ["CALL|workspaces|store.registerTable|初始化：注册 workspaces 工作区登记表", "plugins/workspaces/Schema.js:51",
    "plugins/workspaces/Schema.js:51            workspaces -> store.registerTable        | "
      + "初始化： 注册 workspaces 工作区登记表   "],
  ["CALL|workspaces|store.runSql|确保工作区 ID 大小写不敏感唯一性以防 Windows 同目录别名冲突", "plugins/workspaces/Schema.js:77",
    "plugins/workspaces/Schema.js:77            workspaces -> store.runSql               | "
      + "说明： 确保工作区 ID 大小写不敏感唯一性以防 Windows 同目录别名冲突"],
  ["CALL|workspaces|tools.register|初始化：登记 create_workspace 工具供 AI 在受控目录自建工作区", "plugins/workspaces/Index.js:122",
    "plugins/workspaces/Index.js:122            workspaces -> tools.register             | "
      + "初始化： 登记 create_workspace 工具供 AI 在受控目录自建工作区"],
  ["CALL|workspaces|tools.register|初始化：登记 list_workspaces 工具供 AI 查询已有工作区清单", "plugins/workspaces/Index.js:167",
    "plugins/workspaces/Index.js:167            workspaces -> tools.register             | "
      + "初始化： 登记 list_workspaces 工具供 AI 查询已有工作区清单"],
  ["EMIT_FB|app|app/ready", "Main.js:121"],
  ["EMIT_FB|bots|relay/inbox-created", "plugins/bots/Index.js:191"],
  ["EMIT_FB|resources|resources/config-reloaded", "Resources.js:167"],
  ["EMIT_FB|sessions|session/after-model", "sessions/Sessions.js:286"],
  ["EMIT_FB|sessions|session/after-tool", "sessions/Sessions.js:294"],
  ["EMIT_FB|sessions|session/before-model", "sessions/Sessions.js:270"],
  ["EMIT_FB|sessions|session/call-model", "sessions/Sessions.js:278"],
  ["EMIT_FB|sessions|session/change", "sessions/Sessions.js:334"],
  ["EMIT_FB|sessions|session/new-message", "sessions/Sessions.js:315"],
  ["EMIT_FB|tools|session/before-tool", "Tools.js:154"],
  ["EMIT|app|app/ready|初始化：全部骨架插件与内置业务插件装配完毕，广播开工通知", "Main.js:121",
    "Main.js:121                                app -> app/ready [emit]                  | "
      + "初始化： 全部骨架插件与内置业务插件装配完毕，广播开工通知"],
  ["EMIT|bots|relay/inbox-created|外置中继新收件入库，唤醒长轮询监听", "plugins/bots/Index.js:191",
    "plugins/bots/Index.js:191                  bots -> relay/inbox-created [emit]       | "
      + "说明： 外置中继新收件入库，唤醒长轮询监听"],
  ["EMIT|resources|resources/config-reloaded|磁盘 config.yaml 重载完成，广播最新配置快照", "Resources.js:167",
    "Resources.js:167                           resources -> resources/config-reloaded [emit] | "
      + "说明： 磁盘 config.yaml 重载完成，广播最新配置快照"],
  ["EMIT|resources|resources/config-reloaded|内存模式下更新机器人配置并广播最新配置快照", "Resources.js:274",
    "Resources.js:274                           resources -> resources/config-reloaded [emit] | "
      + "说明： 内存模式下更新机器人配置并广播最新配置快照"],
  ["EMIT|resources|resources/config-reloaded|内存模式下更新开发配置并广播最新配置快照", "Resources.js:316",
    "Resources.js:316                           resources -> resources/config-reloaded [emit] | "
      + "说明： 内存模式下更新开发配置并广播最新配置快照"],
  ["EMIT|sessions|session/after-model|关口二：模型返回后审查、改写回答或拦停", "sessions/Sessions.js:286",
    "sessions/Sessions.js:286                   sessions -> session/after-model [serial] | "
      + "说明： 关口二：模型返回后审查、改写回答或拦停"],
  ["EMIT|sessions|session/after-tool|关口四：工具执行后审查或改写输出", "sessions/Sessions.js:294",
    "sessions/Sessions.js:294                   sessions -> session/after-tool [serial]  | "
      + "说明： 关口四：工具执行后审查或改写输出 "],
  ["EMIT|sessions|session/before-model|关口一：模型调用前注入提示词、改写上下文或拦停", "sessions/Sessions.js:270",
    "sessions/Sessions.js:270                   sessions -> session/before-model [serial] | "
      + "说明： 关口一：模型调用前注入提示词、改写上下文或拦停"],
  ["EMIT|sessions|session/call-model|执行阶段：派发首个模型运行服务回写 answer 并收口", "sessions/Sessions.js:278",
    "sessions/Sessions.js:278                   sessions -> session/call-model [first]   | "
      + "说明： 执行阶段：派发首个模型运行服务回写 answer 并收口"],
  ["EMIT|sessions|session/new-message|会话追加新消息，广播通知存储与旁听插件", "sessions/Sessions.js:315",
    "sessions/Sessions.js:315                   sessions -> session/new-message [emit]   | "
      + "说明： 会话追加新消息，广播通知存储与旁听插件"],
  ["EMIT|tools|session/before-tool|关口三：执行工具前串行审查 deny 或 stop", "Tools.js:154",
    "Tools.js:154                               tools -> session/before-tool [serial]    | "
      + "说明： 关口三：执行工具前串行审查 deny 或 stop"],
  ["ENTRY|FEISHU im.message.receive_v1", "plugins/ch_feishu/Index.js:340"],
  ["ENTRY|HTTP_TRACE", "plugins/ch_web_api/HttpTrace.js:248"],
  ["ENTRY|POST /api/message/async", "plugins/ch_web_api/SessionRoutes.js:455"],
];
