/**
 * 积木 AI 全新前端核心强类型定义：
 * 覆盖主题模式、服务健康探针、鉴权用户、机器人与会话消息流、三轨日志与 WebBus 插件总线契约。
 */
export * from './WorkspaceTypes.ts';

/** 界面主题模式枚举（暗黑科技风为默认首选，支持极简浅色切换）。 */
export type ThemeMode = 'dark-tech' | 'light';

/** 已挂载的前端业务插件标识联合类型。 */
export type PluginId = 'bots-chat' | 'settings' | 'guide' | 'session-map' | 'workspaces';

/** 会话生命周期运行状态（与后端 SessionState 严格对齐）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';

/** 执行轨迹抽屉展示视图模式（时间轨迹 / 链路矩阵 / 原始日志）。 */
export type SessionLogViewMode = 'timeline' | 'matrix' | 'raw';

/** 后端能力门控开关映射表。 */
export interface ConsoleCapabilities {
  readonly bots: boolean;         /** 是否启用 Bots 对话视图 */
  readonly workspace: boolean;    /** 是否启用工作区视图 */
  readonly settings: boolean;     /** 是否启用设置抽屉 */
  readonly guide: boolean;        /** 是否启用交互式引导 */
  readonly theme: boolean;        /** 是否启用主题一键切换 */
}

/** GET /api/health 返回的服务运行态与路径摘要。 */
export interface HealthInfo {
  readonly ok: boolean;                            /** 后端服务健康状态 */
  readonly project: string;                        /** 项目标识名称 */
  readonly engine: string;                         /** 底层 HTTP 服务引擎 */
  readonly sourceDir: string;                      /** 后端源码根目录名 */
  readonly dataDirName: string;                    /** 当前数据目录名 */
  readonly port: number;                           /** 当前实际监听端口 */
  readonly version: string;                        /** 内核语义化版本号 */
  readonly dbPath: string;                         /** SQLite 主库磁盘路径 */
  readonly logDir: string;                         /** 日志根目录磁盘路径 */
  readonly busLogFile: string;                     /** 当日总线总日志文件路径 */
  readonly webLogFile: string;                     /** 当日前端竖线日志文件路径 */
  readonly plugins: readonly string[];             /** 当前在线后端插件名列表 */
  readonly enabledNavs: readonly string[];         /** 后端下发的可见导航菜单 */
  readonly capabilities: ConsoleCapabilities;      /** 功能门控布尔开关对象 */
}

/** GET /api/auth/me 返回的当前登录用户摘要。 */
export interface AuthUserInfo {
  readonly id: string;             /** 用户唯一标识 */
  readonly username: string;       /** 登录用户名 */
  readonly displayName: string;    /** 界面展示昵称 */
  readonly role: string;           /** 权限角色标识 */
  readonly status: string;         /** 账号启用状态 */
}

/** GET /api/auth/me 完整认证响应。 */
export interface AuthMeResponse {
  readonly ok: boolean;                /** 请求成功标记 */
  readonly authenticated: boolean;     /** 是否已完成鉴权 */
  readonly role: string;               /** 生效角色标识 */
  readonly isLocal: boolean;           /** 是否为本机回环请求 */
  readonly user: AuthUserInfo;         /** 当前登录用户详情 */
}

/** GET /api/bots 返回的机器人配置摘要。 */
export interface BotProfile {
  readonly id: string;           /** 机器人配置唯一 ID */
  readonly name: string;         /** 机器人显示名称 */
  readonly model: string;        /** 默认绑定模型标识 */
  readonly workspace: string;    /** 默认绑定工作区名称 */
}

/** GET /api/models 返回的可用脱敏模型条目。 */
export interface ModelOptionItem {
  readonly id: string;          /** 完整模型标识（provider/model） */
  readonly provider: string;    /** 所属供应商唯一 ID */
  readonly model: string;       /** 上游纯模型名称 */
  readonly api: string;         /** 上游协议类型 */
}

/** GET /api/tools 返回的已注册工具清单条目。 */
export interface ToolCatalogEntry {
  readonly name: string;                       /** 工具唯一名称 */
  readonly description: string;                /** 工具功能说明 */
  readonly sessionKinds: readonly string[];    /** 允许调用该工具的会话类型列表 */
  readonly owner: string;                      /** 工具归属注册模块 */
}

/** 模型请求执行的单次工具调用载荷。 */
export interface ToolCallItem {
  readonly id: string;                            /** 工具调用唯一标识 */
  readonly name: string;                          /** 目标工具名称 */
  readonly arguments: Record<string, unknown>;    /** 结构化工具入参字典 */
}

/** 会话内单条持久化消息记录。 */
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult';    /** 发送方角色 */
  readonly text: string;                                 /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCallItem[];          /** 助手发起的工具调用数组 */
  readonly toolCallId?: string;                          /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                            /** 工具执行是否失败 */
  readonly timestamp: number;                            /** 消息写入毫秒时间戳 */
}

/** GET /api/sessions 返回的会话列表条目摘要。 */
export interface SessionSummary {
  readonly id: string;                        /** 20 位时间有序会话主键 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly botName: string;                   /** 归属机器人名称 */
  readonly originBotId?: string;              /** 来源机器人 ID */
  readonly currentBotId?: string;             /** 当前正在处理的机器人 ID */
  readonly handledBotIds?: readonly string[]; /** 历史处理过的机器人 ID 列表 */
  readonly workspace: string;                 /** 绑定工作区名称 */
  readonly kind: string;                      /** 会话类型标识 */
  readonly channel: string;                   /** 入站渠道标识 */
  readonly model: string;                     /** 使用的模型标识 */
  readonly state: SessionState;               /** 当前会话状态 */
  readonly steps: number;                     /** 累计推理步数 */
  readonly reply: string;                     /** 最近一轮回复摘要文本 */
  readonly meta: Record<string, unknown>;     /** 会话扩展元数据字典 */
  readonly createdAt: number;                 /** 会话创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 会话最近更新毫秒时间戳 */
}

/** GET /api/bots/:botId/messages 返回的机器人连续聊天流单条消息记录。 */
export interface BotChatMessage {
  readonly id: string;                                              /** 20 位时间有序聊天消息 ID */
  readonly botId: string;                                           /** 所属机器人 ID */
  readonly sessionId: string;                                       /** 关联执行的 20 位并发会话 ID */
  readonly sender: string;                                          /** 发言人标识 */
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system';    /** 消息角色 */
  readonly channel: string;                                         /** 来源渠道（web / feishu / cli） */
  readonly content: string;                                         /** 消息正文内容 */
  readonly createdAt: number;                                       /** 毫秒时间戳 */
  readonly toolCalls?: readonly ToolCallItem[];                     /** 可选助手工具调用数组 */
  readonly toolCallId?: string;                                     /** 可选工具结果关联 ID */
  readonly isError?: boolean;                                       /** 可选工具执行是否报错 */
  readonly sessionState?: SessionState;                             /** 关联并发会话当前状态 */
  readonly sessionSteps?: number;                                   /** 关联并发会话累计推理步数 */
  readonly sessionModel?: string;                                   /** 关联并发会话实际模型标识 */
}

/** GET /api/sessions/:id 返回的会话完整详情。 */
export interface SessionDetail extends SessionSummary {
  readonly transcript: readonly SessionMessage[];    /** 按时间序排列的历史消息轨迹 */
}

/** POST /api/message/async 异步受理响应载荷。 */
export interface SendMessageAsyncResult {
  readonly ok: boolean;                      /** 异步受理是否成功 */
  readonly accepted: boolean;                /** 已进入后台执行标志 */
  readonly merged?: boolean;                 /** 是否已并入同批次尾条会话（非尾条回执） */
  readonly mergedInto?: string;              /** 合并目标 20 位会话编号 */
  readonly mergedCount?: number;             /** 同批次合并消息总数 */
  readonly mergedIndex?: number;             /** 当前消息在合并批次中的序号 */
  readonly sessionId: string;                /** 所属 20 位会话编号 */
  readonly botId: string;                    /** 实际受理机器人 ID */
  readonly botName: string;                  /** 实际受理机器人名称 */
  readonly model?: string;                   /** 实际绑定的模型标识 */
  readonly forkFromSessionId?: string;       /** 可选分叉来源会话编号 */
  readonly status: SessionState | 'merged';  /** 初始执行状态或已并入状态 */
  readonly messageId?: string;               /** 服务端分配的消息编号 */
}

/** POST /api/sessions/:id/stop 停止会话响应载荷。 */
export interface StopSessionResult {
  readonly ok: boolean;            /** 请求是否成功 */
  readonly sessionId: string;      /** 目标会话编号 */
  readonly stopped: boolean;       /** 是否实际触发中止 */
  readonly state: SessionState;    /** 停止后的最新状态 */
}

/** GET /api/sessions/:id/log 单会话执行轨迹日志响应载荷。 */
export interface SessionLogResponse {
  readonly ok: boolean;                 /** 请求成功标记 */
  readonly sessionId: string;           /** 目标 20 位会话编号 */
  readonly logPath: string;             /** 服务端切片日志磁盘路径 */
  readonly lines: readonly string[];    /** 按行切分的竖线日志条目列表 */
}

/** 待引用回复消息的轻量摘要引用对象。 */
export interface QuotedMessageRef {
  readonly id: string;             /** 被引用消息条目唯一 ID */
  readonly senderLabel: string;    /** 发送者展示标签（如「我」或机器人名称） */
  readonly preview: string;        /** 单行裁剪后的引用预览正文 */
}

/** 虚拟消息流单行条目的角色与状态枚举。 */
export type ChatStreamRole = 'user' | 'assistant' | 'toolResult' | 'running-turn';

/** Virtuoso 主聊天流渲染使用的统一消息条目模型（支持多会话并发运行）。 */
export interface ChatStreamEntry {
  readonly id: string;                            /** Virtuoso 稳定行主键 */
  readonly sessionId: string;                     /** 归属 20 位会话编号（用于查日志与停跑） */
  readonly role: ChatStreamRole;                  /** 消息条目角色类型 */
  readonly text: string;                          /** 正文或工具输出文本 */
  readonly timestamp: number;                     /** 写入毫秒时间戳 */
  readonly toolCalls?: readonly ToolCallItem[];   /** 助手发起的工具调用数组 */
  readonly toolCallId?: string;                   /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                     /** 工具执行是否失败 */
  readonly replyToText?: string;                  /** 关联的用户原提问摘要（1 行引用条展示） */
  readonly turnState?: SessionState;              /** 归属回合实时运行状态 */
  readonly steps?: number;                        /** 归属回合累计推理步数 */
  readonly sessionModel?: string;                 /** 归属并发会话实际模型标识 */
  readonly channel?: string;                      /** 来源渠道标识 */
  readonly sender?: string;                       /** 发言人标识 */
}

/** 单条并发运行中会话的实时状态追踪元信息。 */
export interface RunningTurnMeta {
  readonly sessionId: string;                 /** 20 位会话编号 */
  readonly botId: string;                     /** 所属机器人 ID */
  readonly botName: string;                   /** 所属机器人名称 */
  readonly originBotId?: string;              /** 来源机器人 ID */
  readonly currentBotId?: string;             /** 当前正在处理的机器人 ID */
  readonly handledBotIds?: readonly string[]; /** 历史处理过的机器人 ID 列表 */
  readonly kind?: string;                     /** 会话类型标识（front / work） */
  readonly model?: string;                    /** 本轮实际运行的模型标识 */
  readonly state: SessionState;       /** 最新实时运行状态 */
  readonly steps: number;             /** 累计推理步数 */
  readonly liveReplyPreview: string;  /** SSE 流最新回复预览 */
  readonly promptText: string;        /** 本轮触发提问的用户原文 */
  readonly entryId: string;           /** 对应正在跑状态的 Virtuoso 行主键 */
  readonly baseTranscriptLen: number; /** 发送前既有会话消息条数起点 */
  readonly startedAt: number;         /** 发起毫秒时间戳 */
}

/** SSE /api/sessions/:id/events 下发的 session / done 帧载荷。 */
export interface SseSessionFrame {
  readonly ok?: boolean;             /** 终态完成标记 */
  readonly sessionId: string;        /** 会话编号 */
  readonly state: SessionState;      /** 最新运行状态 */
  readonly status: SessionState;     /** 兼容状态字段 */
  readonly prevState?: string;       /** 迁移前会话状态 */
  readonly botId: string;            /** 归属机器人 ID */
  readonly botName: string;          /** 归属机器人名称 */
  readonly steps: number;            /** 当前累计步数 */
  readonly reply: string;            /** 当前最新回复文本 */
  readonly model?: string;           /** 模型标识 */
  readonly kind?: string;            /** 会话类型 */
  readonly updatedAt: number;        /** 帧更新毫秒时间戳 */
}

/** 前端偏好持久化载荷（对应 /api/auth/preferences）。 */
export interface WebPreferences {
  readonly theme?: ThemeMode;                   /** 持久化的界面主题偏好 */
  readonly guideCompleted?: readonly string[];  /** 已完成的引导步骤 ID 列表 */
  readonly guideDismissed?: boolean;            /** 是否已完成全部引导 */
  readonly guideStepIndex?: number;             /** 最近停留的新手引导步下标 */
}

/** 前端竖线日志标签类别。 */
export type ClientLogTag =
  | 'MOUNT'
  | 'ACTION'
  | 'EMIT'
  | 'HANDLE'
  | 'STATE'
  | 'HTTP'
  | 'INFO'
  | 'WARN'
  | 'ERROR';

/** 回传给后端 POST /api/client-logs 的单条前端日志结构。 */
export interface ClientLogEntry {
  readonly ts: string;        /** 本地 HH:mm:ss.SSS 时钟文本 */
  readonly tag: ClientLogTag; /** 日志分类标签 */
  readonly from: string;      /** 发起模块或组件名 */
  readonly target: string;    /** 目标插件、方法或接口 */
  readonly reason: string;    /** 业务原因说明 */
  readonly detail: string;    /** 补充摘要细节 */
}

/** WebBus 全量强类型事件名到载荷类型映射表。 */
export interface WebBusEventMap {
  readonly 'ui/theme-changed': { readonly theme: ThemeMode };        /** 界面主题切换通知 */
  readonly 'ui/refresh-requested': { readonly tick: number };        /** 顶栏全局刷新触发通知 */
  readonly 'bot/selected': { readonly botId: string };               /** 选中机器人切换通知 */
  readonly 'workspace/selected': { readonly workspaceId: string };   /** 选中工作区切换通知 */
  readonly 'session/completed': { readonly sessionId: string };      /** 对话回合结束通知 */
  readonly 'guide/completed': { readonly stepId: string };           /** 引导步骤完成通知 */
}

/** WebBus 事件名联合类型。 */
export type WebBusEventName = keyof WebBusEventMap;

/** WebBus 动作处理器签名。 */
export type WebPluginActionHandler = (payload: Record<string, unknown>) => unknown;

/** 前端业务插件自声明清单结构。 */
export interface WebPluginManifest {
  readonly id: PluginId;                                                      /** 插件唯一标识 */
  readonly name: string;                                                      /** 插件中文展示名称 */
  readonly summary: string;                                                   /** 插件职责一句话摘要 */
  readonly emits: readonly WebBusEventName[];                                 /** 插件可广播的事件列表 */
  readonly listens: readonly WebBusEventName[];                               /** 插件订阅的事件列表 */
  readonly actions: Readonly<Record<string, WebPluginActionHandler>>;         /** 对外暴露的动作映射表 */
}

/** 交互式新手引导单步定义结构。 */
export interface GuideStepItem {
  readonly id: string;            /** 步骤唯一标识 */
  readonly title: string;         /** 步骤中文标题 */
  readonly summary: string;       /** 本步核心概念说明 */
  readonly actionHint: string;    /** 推荐操作指引 */
  readonly targetLabel: string;   /** 关联操作按钮文案 */
}
