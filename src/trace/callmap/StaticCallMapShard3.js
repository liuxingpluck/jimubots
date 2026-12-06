// @ts-check
/**
 * 积木 AI Bus 静态源码定位数据分片 #3（由 srcTools/Gen_Ast_CallMap.ts 自动生成）。
 * 1. 本文件仅含静态定位与预计算定宽列纯数据，零 AST 解析与运行期算宽开销；
 * 2. 请勿手工修改行号；每次重构源码后运行 `npm run ast:gen` 自动校准。
 */

/** 静态调用键 -> [loc] 或 [loc, 预计算定宽列] 元组数组 */
/** @type {readonly (readonly [string, string] | readonly [string, string, string])[]} */
export const STATIC_CALL_SHARD_3 = [
  ["ENTRY|POST /api/workspaces/:workspaceId/sessions", "plugins/ch_web_api/WorkspaceRoutes.js:300"],
  ["MOUNT_FB|aobb", "plugins/Index.js:43"],
  ["MOUNT_FB|bots", "plugins/Index.js:74"],
  ["MOUNT_FB|builtin-tools", "plugins/Index.js:37"],
  ["MOUNT_FB|ch_feishu", "plugins/Index.js:165"],
  ["MOUNT_FB|ch_web_api", "plugins/Index.js:123"],
  ["MOUNT_FB|checklist", "plugins/Index.js:92"],
  ["MOUNT_FB|decision", "plugins/Index.js:98"],
  ["MOUNT_FB|model-runner", "plugins/Index.js:67"],
  ["MOUNT_FB|resources", "Main.js:73"],
  ["MOUNT_FB|scheduler", "plugins/Index.js:113"],
  ["MOUNT_FB|session-store", "plugins/Index.js:58"],
  ["MOUNT_FB|sessions", "Main.js:87"],
  ["MOUNT_FB|store", "plugins/Index.js:52"],
  ["MOUNT_FB|tools", "Main.js:80"],
  ["MOUNT_FB|workspaces", "plugins/Index.js:86"],
  ["MOUNT|aobb|初始化：挂载 AOBB 多开浏览器控制插件及 6 个自动化工具", "plugins/Index.js:43",
    "plugins/Index.js:43                        aobb                                     | "
      + "初始化： 挂载 AOBB 多开浏览器控制插件及 6 个自动化工具"],
  ["MOUNT|bots|初始化：挂载机器人提示词注入、运行中会话感知与连发合并插件", "plugins/Index.js:74",
    "plugins/Index.js:74                        bots                                     | "
      + "初始化： 挂载机器人提示词注入、运行中会话感知与连发合并插件"],
  ["MOUNT|builtin-tools|初始化：挂载内建工作区文件与工作子会话工具插件", "plugins/Index.js:37",
    "plugins/Index.js:37                        builtin-tools                            | "
      + "初始化： 挂载内建工作区文件与工作子会话工具插件"],
  ["MOUNT|ch_feishu|初始化：按配置条件挂载纯 Bun 飞书 WS 长连接渠道插件", "plugins/Index.js:165",
    "plugins/Index.js:165                       ch_feishu                                | "
      + "初始化： 按配置条件挂载纯 Bun 飞书 WS 长连接渠道插件"],
  ["MOUNT|ch_web_api|初始化：挂载纯净 HTTP 对话与前端托管渠道插件", "plugins/Index.js:123",
    "plugins/Index.js:123                       ch_web_api                               | "
      + "初始化： 挂载纯净 HTTP 对话与前端托管渠道插件"],
  ["MOUNT|checklist|初始化：挂载极简工作清单任务与进展记录块持久化插件", "plugins/Index.js:92",
    "plugins/Index.js:92                        checklist                                | "
      + "初始化： 挂载极简工作清单任务与进展记录块持久化插件"],
  ["MOUNT|decision|初始化：挂载实时语音与会话地图智能决策插件", "plugins/Index.js:98",
    "plugins/Index.js:98                        decision                                 | "
      + "初始化： 挂载实时语音与会话地图智能决策插件"],
  ["MOUNT|model-runner|初始化：挂载事件驱动模型运行插件（响应 session/call-model）", "plugins/Index.js:67",
    "plugins/Index.js:67                        model-runner                             | "
      + "初始化： 挂载事件驱动模型运行插件（响应 session/call-model）"],
  ["MOUNT|resources|初始化：挂载资源骨架插件并无损加载 config.yaml", "Main.js:73",
    "Main.js:73                                 resources                                | "
      + "初始化： 挂载资源骨架插件并无损加载 config.yaml"],
  ["MOUNT|scheduler|初始化：挂载极简后台定时扫描与自动任务触发插件", "plugins/Index.js:113",
    "plugins/Index.js:113                       scheduler                                | "
      + "初始化： 挂载极简后台定时扫描与自动任务触发插件"],
  ["MOUNT|session-store|初始化：挂载默认会话与消息自动持久化插件", "plugins/Index.js:58",
    "plugins/Index.js:58                        session-store                            | "
      + "初始化： 挂载默认会话与消息自动持久化插件"],
  ["MOUNT|sessions|初始化：挂载会话状态机与主循环骨架插件", "Main.js:87",
    "Main.js:87                                 sessions                                 | "
      + "初始化： 挂载会话状态机与主循环骨架插件 "],
  ["MOUNT|store|初始化：挂载 bun:sqlite + Drizzle 存储底座服务", "plugins/Index.js:52",
    "plugins/Index.js:52                        store                                    | "
      + "初始化： 挂载 bun:sqlite + Drizzle 存储底座服务"],
  ["MOUNT|tools|初始化：挂载工具登记与前置关口骨架插件", "Main.js:80",
    "Main.js:80                                 tools                                    | "
      + "初始化： 挂载工具登记与前置关口骨架插件 "],
  ["MOUNT|workspaces|初始化：挂载多工作区登记、安全文件清单与树形会话分支插件", "plugins/Index.js:86",
    "plugins/Index.js:86                        workspaces                               | "
      + "初始化： 挂载多工作区登记、安全文件清单与树形会话分支插件"],
  ["ON_FB|bots|session/before-model#injectBotPrompt", "plugins/bots/Index.js:143"],
  ["ON_FB|bots|session/change#scheduleSessionTitle", "plugins/bots/Index.js:150"],
  ["ON_FB|ch_feishu|app/ready#onAppReady", "plugins/ch_feishu/Index.js:123"],
  ["ON_FB|ch_web_api|relay/inbox-created#wakeRelayWaiters", "plugins/ch_web_api/RelayRoutes.js:89"],
  ["ON_FB|model-runner|session/call-model#handleCallModel", "plugins/model-runner/Index.js:376"],
  ["ON_FB|session-store|session/change#onSessionChange", "plugins/session-store/Index.js:231"],
  ["ON_FB|session-store|session/new-message#onNewMessage", "plugins/session-store/Index.js:208"],
  ["ON|bots|session/before-model#injectBotPrompt|模型调用前注入分段系统提示词与同机器人运行中会话段", "plugins/bots/Index.js:143",
    "plugins/bots/Index.js:143                  bots.injectBotPrompt                     | "
      + "说明： 模型调用前注入分段系统提示词与同机器人运行中会话段"],
  ["ON|bots|session/change#scheduleSessionTitle|每轮对话正常结束时静默异步提炼会话目的标题", "plugins/bots/Index.js:150",
    "plugins/bots/Index.js:150                  bots.scheduleSessionTitle                | "
      + "说明： 每轮对话正常结束时静默异步提炼会话目的标题"],
  ["ON|ch_feishu|app/ready#onAppReady|应用就绪后启动已启用飞书应用长连接", "plugins/ch_feishu/Index.js:123",
    "plugins/ch_feishu/Index.js:123             ch_feishu.onAppReady                     | "
      + "说明： 应用就绪后启动已启用飞书应用长连接"],
  [
    "ON|ch_web_api|relay/inbox-created#wakeRelayWaiters|收到中继新消息入库事件后立即唤醒对应长轮询等待器",
    "plugins/ch_web_api/RelayRoutes.js:89",
    "plugins/ch_web_api/RelayRoutes.js:89       ch_web_api.wakeRelayWaiters              | "
      + "说明： 收到中继新消息入库事件后立即唤醒对应长轮询等待器",
  ],
  [
    "ON|model-runner|session/call-model#handleCallModel|监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer",
    "plugins/model-runner/Index.js:376",
    "plugins/model-runner/Index.js:376          model-runner.handleCallModel             | "
      + "说明： 监听模型调用事件并请求上游 OpenAI 兼容接口回写 answer",
  ],
  [
    "ON|session-store|session/change#onSessionChange|会话状态切换时自动同步最新状态、步数与回复到 SQLite",
    "plugins/session-store/Index.js:231",
    "plugins/session-store/Index.js:231         session-store.onSessionChange            | "
      + "说明： 会话状态切换时自动同步最新状态、步数与回复到 SQLite",
  ],
  [
    "ON|session-store|session/new-message#onNewMessage|会话追加消息时自动通过 Drizzle 持久化到 SQLite",
    "plugins/session-store/Index.js:208",
    "plugins/session-store/Index.js:208         session-store.onNewMessage               | "
      + "说明： 会话追加消息时自动通过 Drizzle 持久化到 SQLite",
  ],
  ["READ_FB|*|resources.config", "plugins/builtin-tools/ShellAttentionHelper.js:41"],
  ["READ_FB|aobb|resources.config", "plugins/aobb/AobbClient.js:22"],
  ["READ_FB|app|resources.config", "plugins/Index.js:143"],
  ["READ_FB|bots|resources.config", "plugins/bots/ChannelInbox.js:409"],
  ["READ_FB|builtin-tools|resources.config", "plugins/builtin-tools/ToolSpecs.js:95"],
  ["READ_FB|ch_feishu|resources.config", "plugins/ch_feishu/Index.js:81"],
  ["READ_FB|ch_web_api|resources.config", "plugins/ch_web_api/HttpAuth.js:113"],
  ["READ_FB|ch_web_api|resources.root", "plugins/ch_web_api/ApiRoutes.js:167"],
  ["READ_FB|ch_web_api|store.dbPath", "plugins/ch_web_api/ApiRoutes.js:173"],
  ["READ_FB|checklist|store.db", "plugins/checklist/Index.js:89"],
  ["READ_FB|cli|resources.config", "Cli.js:141"],
  ["READ_FB|cli|resources.configPath", "Cli.js:135"],
  ["READ_FB|decision|resources.config", "plugins/decision/VoiceDecisionActions.js:56"],
  ["READ_FB|scheduler|store.db", "plugins/scheduler/Index.js:80"],
  ["READ_FB|serve|webApi.baseUrl", "Serve.js:139"],
  ["READ_FB|session-store|store.db", "plugins/session-store/Index.js:180"],
  ["READ_FB|store|resources.root", "plugins/store/Index.js:71"],
  ["READ_FB|workspaces|resources.config", "plugins/workspaces/WorkspaceOps.js:58"],
  ["READ_FB|workspaces|store.db", "plugins/workspaces/Index.js:93"],
  ["READ|*|resources.config|读取桌面壳 ports.shell 控制口以触发任务栏闪烁提醒", "plugins/builtin-tools/ShellAttentionHelper.js:41"],
  ["READ|aobb|resources.config|读取配置快照解析 AOBB 控制台 HTTP 基础地址", "plugins/aobb/AobbClient.js:22",
    "plugins/aobb/AobbClient.js:22              aobb -> resources.config                 | "
      + "说明： 读取配置快照解析 AOBB 控制台 HTTP 基础地址"],
  ["READ|app|resources.config|初始化：读取 config.yaml 判断是否按配置挂载 ch_feishu 渠道", "plugins/Index.js:143",
    "plugins/Index.js:143                       app -> resources.config                  | "
      + "初始化： 读取 config.yaml 判断是否按配置挂载 ch_feishu 渠道"],
  ["READ|bots|resources.config|读取配置快照按目标模型解析默认次高思考强度档位", "plugins/bots/ChannelInbox.js:409",
    "plugins/bots/ChannelInbox.js:409           bots -> resources.config                 | "
      + "说明： 读取配置快照按目标模型解析默认次高思考强度档位"],
  ["READ|bots|resources.config|读取配置快照解析飞书好友私聊、群聊与前缀多路外置中继路由", "plugins/bots/ChannelInbox.js:473",
    "plugins/bots/ChannelInbox.js:473           bots -> resources.config                 | "
      + "说明： 读取配置快照解析飞书好友私聊、群聊与前缀多路外置中继路由"],
  ["READ|bots|resources.config|外置中继会话自动提炼标题时查找默认可用轻量模型", "plugins/bots/SessionTitleHelper.js:102",
    "plugins/bots/SessionTitleHelper.js:102     bots -> resources.config                 | "
      + "说明： 外置中继会话自动提炼标题时查找默认可用轻量模型"],
  ["READ|builtin-tools|resources.config|读取配置快照按目标模型解析后台 work 子会话次高思考强度", "plugins/builtin-tools/ToolSpecs.js:95",
    "plugins/builtin-tools/ToolSpecs.js:95      builtin-tools -> resources.config        | "
      + "说明： 读取配置快照按目标模型解析后台 work 子会话次高思考强度"],
  ["READ|ch_feishu|resources.config|初始化：读取 config.yaml 中的 channels.feishu 配置", "plugins/ch_feishu/Index.js:81",
    "plugins/ch_feishu/Index.js:81              ch_feishu -> resources.config            | "
      + "初始化： 读取 config.yaml 中的 channels.feishu 配置"],
  ["READ|ch_web_api|resources.config|读取 config.yaml 机器人配置清单", "plugins/ch_web_api/ApiRoutes.js:320",
    "plugins/ch_web_api/ApiRoutes.js:320        ch_web_api -> resources.config           | "
      + "说明： 读取 config.yaml 机器人配置清单  "],
  ["READ|ch_web_api|resources.config|读取编辑器", "plugins/ch_web_api/DevRoutes.js:155",
    "plugins/ch_web_api/DevRoutes.js:155        ch_web_api -> resources.config           | "
      + "说明： 读取编辑器                       "],
  ["READ|ch_web_api|resources.config|读取更新后的配置快照以返还脱敏设置与源码可用状态", "plugins/ch_web_api/ApiRoutes.js:453",
    "plugins/ch_web_api/ApiRoutes.js:453        ch_web_api -> resources.config           | "
      + "说明： 读取更新后的配置快照以返还脱敏设置与源码可用状态"],
  ["READ|ch_web_api|resources.config|读取供应商模型列表供顶部选择器使用", "plugins/ch_web_api/CatalogRoutes.js:91",
    "plugins/ch_web_api/CatalogRoutes.js:91     ch_web_api -> resources.config           | "
      + "说明： 读取供应商模型列表供顶部选择器使用"],
  ["READ|ch_web_api|resources.config|读取配置快照并脱敏返还给设置面板", "plugins/ch_web_api/ApiRoutes.js:394",
    "plugins/ch_web_api/ApiRoutes.js:394        ch_web_api -> resources.config           | "
      + "说明： 读取配置快照并脱敏返还给设置面板 "],
  ["READ|ch_web_api|resources.config|读取配置快照核验附件访问鉴权边界", "plugins/ch_web_api/AttachmentRoutes.js:391",
    "plugins/ch_web_api/AttachmentRoutes.js:391 ch_web_api -> resources.config           | "
      + "说明： 读取配置快照核验附件访问鉴权边界 "],
  ["READ|ch_web_api|resources.config|读取配置快照解析 VGR 数据目录位置", "plugins/ch_web_api/VgrDbReader.js:24",
    "plugins/ch_web_api/VgrDbReader.js:24       ch_web_api -> resources.config           | "
      + "说明： 读取配置快照解析 VGR 数据目录位置"],
  ["READ|ch_web_api|resources.config|读取配置快照解析 VGR 网关参数", "plugins/ch_web_api/VgrRoutes.js:51",
    "plugins/ch_web_api/VgrRoutes.js:51         ch_web_api -> resources.config           | "
      + "说明： 读取配置快照解析 VGR 网关参数    "],
  ["READ|ch_web_api|resources.config|读取配置快照解析续聊目标模型次高思考强度档位", "plugins/ch_web_api/SessionRouteHelpers.js:537",
    "plugins/ch_web_api/SessionRouteHelpers.js:537 ch_web_api -> resources.config           | "
      + "说明： 读取配置快照解析续聊目标模型次高思考强度档位"],
  ["READ|ch_web_api|resources.config|读取配置快照解析异步入站目标模型次高思考强度", "plugins/ch_web_api/SessionRoutes.js:438",
    "plugins/ch_web_api/SessionRoutes.js:438    ch_web_api -> resources.config           | "
      + "说明： 读取配置快照解析异步入站目标模型次高思考强度"],
  ["READ|ch_web_api|resources.config|读取配置快照校验请求鉴权边界", "plugins/ch_web_api/HttpAuth.js:113",
    "plugins/ch_web_api/HttpAuth.js:113         ch_web_api -> resources.config           | "
      + "说明： 读取配置快照校验请求鉴权边界     "],
  ["READ|ch_web_api|resources.config|读取热重载后的配置快照以组装最新机器人详情", "plugins/ch_web_api/ApiRoutes.js:372",
    "plugins/ch_web_api/ApiRoutes.js:372        ch_web_api -> resources.config           | "
      + "说明： 读取热重载后的配置快照以组装最新机器人详情"],
  ["READ|ch_web_api|resources.config|解析本地开发源码根目录以判定源码跳转可用性", "plugins/ch_web_api/DevRoutes.js:36",
    "plugins/ch_web_api/DevRoutes.js:36         ch_web_api -> resources.config           | "
      + "说明： 解析本地开发源码根目录以判定源码跳转可用性"],
  ["READ|ch_web_api|resources.config|探测当前请求登录态与身份", "plugins/ch_web_api/ApiRoutes.js:237",
    "plugins/ch_web_api/ApiRoutes.js:237        ch_web_api -> resources.config           | "
      + "说明： 探测当前请求登录态与身份         "],
  ["READ|ch_web_api|resources.config|校验 VGR 开放网关访问密钥或管理员令牌", "plugins/ch_web_api/VgrRoutes.js:120",
    "plugins/ch_web_api/VgrRoutes.js:120        ch_web_api -> resources.config           | "
      + "说明： 校验 VGR 开放网关访问密钥或管理员令牌"],
  ["READ|ch_web_api|resources.root|读取数据根目录名称返回健康摘要", "plugins/ch_web_api/ApiRoutes.js:167",
    "plugins/ch_web_api/ApiRoutes.js:167        ch_web_api -> resources.root             | "
      + "说明： 读取数据根目录名称返回健康摘要   "],
  ["READ|ch_web_api|resources.root|获取当前运行数据根目录用于动态定位本地语音模型", "plugins/ch_web_api/VoiceDecisionRoutes.js:101",
    "plugins/ch_web_api/VoiceDecisionRoutes.js:101 ch_web_api -> resources.root             | "
      + "说明： 获取当前运行数据根目录用于动态定位本地语音模型"],
  ["READ|ch_web_api|resources.root|解析相对 VGR 数据目录路径", "plugins/ch_web_api/VgrDbReader.js:36",
    "plugins/ch_web_api/VgrDbReader.js:36       ch_web_api -> resources.root             | "
      + "说明： 解析相对 VGR 数据目录路径        "],
  ["READ|ch_web_api|store.dbPath|返回 SQLite 数据库文件路径", "plugins/ch_web_api/ApiRoutes.js:173",
    "plugins/ch_web_api/ApiRoutes.js:173        ch_web_api -> store.dbPath               | "
      + "说明： 返回 SQLite 数据库文件路径       "],
  ["READ|checklist|store.db|初始化：获取共享 Drizzle ORM 实例操作工作清单数据表", "plugins/checklist/Index.js:89",
    "plugins/checklist/Index.js:89              checklist -> store.db                    | "
      + "初始化： 获取共享 Drizzle ORM 实例操作工作清单数据表"],
  ["READ|cli|resources.config|读取当前生效的配置快照统计已加载供应商数量", "Cli.js:141",
    "Cli.js:141                                 cli -> resources.config                  | "
      + "说明： 读取当前生效的配置快照统计已加载供应商数量"],
  ["READ|cli|resources.configPath|读取当前生效的 config.yaml 磁盘路径用于启动摘要输出", "Cli.js:135",
    "Cli.js:135                                 cli -> resources.configPath              | "
      + "说明： 读取当前生效的 config.yaml 磁盘路径用于启动摘要输出"],
  ["READ|decision|resources.config|读取全局配置快照回退寻找便宜快速模型用于语音决策", "plugins/decision/VoiceDecisionActions.js:56",
    "plugins/decision/VoiceDecisionActions.js:56 decision -> resources.config             | "
      + "说明： 读取全局配置快照回退寻找便宜快速模型用于语音决策"],
  ["READ|scheduler|store.db|初始化：获取共享 Drizzle ORM 实例操作 scheduled_jobs 数据表", "plugins/scheduler/Index.js:80",
    "plugins/scheduler/Index.js:80              scheduler -> store.db                    | "
      + "初始化： 获取共享 Drizzle ORM 实例操作 scheduled_jobs 数据表"],
  ["READ|serve|webApi.baseUrl|读取 HTTP 服务实际监听地址并打印启动横幅", "Serve.js:139",
    "Serve.js:139                               serve -> webApi.baseUrl                  | "
      + "说明： 读取 HTTP 服务实际监听地址并打印启动横幅"],
  ["READ|session-store|store.db|初始化：获取共享 Drizzle ORM 实例进行强类型会话落盘与查询", "plugins/session-store/Index.js:180",
    "plugins/session-store/Index.js:180         session-store -> store.db                | "
      + "初始化： 获取共享 Drizzle ORM 实例进行强类型会话落盘与查询"],
  ["READ|store|resources.root|初始化：读取数据根目录以确定默认 jimu.db 存储路径", "plugins/store/Index.js:71",
    "plugins/store/Index.js:71                  store -> resources.root                  | "
      + "初始化： 读取数据根目录以确定默认 jimu.db 存储路径"],
  ["READ|workspaces|resources.config|读取 config.yaml 同步配置声明的工作区列表", "plugins/workspaces/WorkspaceOps.js:58",
    "plugins/workspaces/WorkspaceOps.js:58      workspaces -> resources.config           | "
      + "说明： 读取 config.yaml 同步配置声明的工作区列表"],
  ["READ|workspaces|resources.config|读取配置快照按目标模型解析工作区会话默认次高思考强度", "plugins/workspaces/WorkspaceSessionOps.js:89",
    "plugins/workspaces/WorkspaceSessionOps.js:89 workspaces -> resources.config           | "
      + "说明： 读取配置快照按目标模型解析工作区会话默认次高思考强度"],
  ["READ|workspaces|store.db|初始化：获取共享 Drizzle ORM 实例操作 workspaces 表", "plugins/workspaces/Index.js:93",
    "plugins/workspaces/Index.js:93             workspaces -> store.db                   | "
      + "初始化： 获取共享 Drizzle ORM 实例操作 workspaces 表"],
];
