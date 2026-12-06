/**
 * 积木 AI 前端核心强类型契约定义（与后端 src/types/ 目录严格对称）：
 * 1. 覆盖主导航枚举、主题模式、服务健康探针、伴生程序状态、鉴权用户、机器人/模型/工具目录、
 *    会话详情、已有会话多轮续聊、连续消息流、工具执行配对与前端日志契约；
 * 2. 本模块零外部依赖，供 web/types/ 其余类型模块及全站 core/utils/stores/shared/plugins 单向引用。
 */
import type * as botAdminTypes from './BotAdminTypes.ts';
import type * as traceTypes from './TraceTypes.ts';

export * from './BotAdminTypes.ts';
export * from './TraceTypes.ts';

/** 前端最左侧竖排图标栏主导航页签枚举（机器人 / 工作区 / 工作清单 / 知识库 / 系统设置）。 */
export type ActiveNavTab = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'settings';

/** 主导航页签兼容别名（保持既有引用稳定）。 */
export type WebNavId = ActiveNavTab;

/** 界面主题模式枚举（暗黑科技风为默认首选，支持极简浅色切换）。 */
export type ThemeMode = 'dark-tech' | 'light';

/** 会话生命周期运行状态（与后端 SessionState 严格对齐）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';

/** 执行轨迹抽屉展示视图模式（时间轨迹 / 链路矩阵 / 可读详情 / 原始日志）。 */
export type SessionLogViewMode = 'timeline' | 'matrix' | 'readable' | 'raw';

/** 模型思考强度枚举（与后端 ThinkingEffort 严格对齐）。 */
export type ThinkingEffort =
  | 'default'
  | 'none'
  | 'off'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';

/** 后端能力门控开关映射表。 */
export interface ConsoleCapabilities {
  readonly bots: boolean;        /** 是否启用机器人对话视图 */
  readonly workspace: boolean;   /** 是否启用工作区视图 */
  readonly checklist?: boolean;  /** 是否启用工作清单工作台 */
  readonly settings: boolean;    /** 是否启用系统设置中心 */
  readonly guide: boolean;       /** 是否启用交互式新手引导 */
  readonly theme: boolean;       /** 是否启用主题一键切换 */
}

/** GET ./api/health 返回的服务运行态与路径摘要。 */
export interface HealthInfo {
  readonly ok: boolean;                 /** 后端服务健康状态 */
  readonly project: string;             /** 项目标识名称 */
  readonly engine: string;              /** 底层 HTTP 服务引擎名称 */
  readonly sourceDir: string;           /** 后端源码根目录名称 */
  readonly dataDirName: string;         /** 当前运行时数据目录名称 */
  readonly port: number;                /** 当前实际监听端口号 */
  readonly version: string;             /** 内核语义化版本号 */
  readonly dbPath: string;              /** SQLite 主库相对或展示路径 */
  readonly logDir: string;              /** 日志根目录展示路径 */
  readonly busLogFile: string;          /** 当日总线总日志文件路径 */
  readonly webLogFile: string;          /** 当日前端竖线日志文件路径 */
  readonly plugins: readonly string[];  /** 当前在线后端插件名列表 */
  readonly enabledNavs: readonly string[];  /** 后端下发的可见导航菜单列表 */
  readonly capabilities: ConsoleCapabilities;  /** 功能门控布尔开关对象 */
  readonly sourceAvailable?: boolean;   /** 本地源码目录是否存在且允许 VSCode 跳转 */
}

/** GET ./api/health 响应契约别名。 */
export type HealthResponse = HealthInfo;

/** GET ./api/programs 返回的伴生程序运行态摘要条目。 */
export interface ProgramStatusItem {
  readonly id: string;       /** 伴生程序唯一标识（如 aobb / aobb-vision / magpie / vgr） */
  readonly name: string;     /** 伴生程序展示名称 */
  readonly port: number;     /** 监听端口号 */
  readonly online: boolean;  /** 当前是否在线可用 */
  readonly version?: string; /** 可选语义化版本号 */
  readonly summary?: string; /** 可选状态摘要或说明文本 */
}

/** PATCH ./api/settings/dev 更新本地开发与源码映射配置入参。 */
export interface UpdateDevSettingsInput {
  readonly sourceDir?: string;   /** 本地源码根目录路径 */
  readonly editorPath?: string;  /** 本地编辑器命令或路径 */
}

/** PATCH ./api/settings/dev 保存开发映射配置响应载荷。 */
export interface UpdateDevSettingsResult {
  readonly ok: boolean;                            /** 请求成功标记 */
  readonly sourceAvailable?: boolean;              /** 更新后源码映射是否可用 */
  readonly settings?: Record<string, unknown>;     /** 更新后的脱敏服务端配置快照 */
}

/** GET ./api/auth/me 返回的当前登录用户摘要。 */
export interface AuthUserInfo {
  readonly id: string;           /** 用户唯一标识 */
  readonly username: string;     /** 登录用户名 */
  readonly displayName: string;  /** 界面展示昵称 */
  readonly role: string;         /** 权限角色标识 */
  readonly status: string;       /** 账号启用状态 */
}

/** GET ./api/auth/me 完整认证响应。 */
export interface AuthMeResponse {
  readonly ok: boolean;             /** 请求成功标记 */
  readonly authenticated: boolean;  /** 当前会话是否已完成鉴权 */
  readonly role: string;            /** 当前生效角色标识 */
  readonly isLocal: boolean;        /** 是否为本机回环请求 */
  readonly user: AuthUserInfo;      /** 当前登录用户详情 */
}

/** GET ./api/bots 返回的机器人配置摘要（含可选提示词、中继、Webhook 与飞书状态字段）。 */
export interface BotProfile {
  readonly id: string;                                        /** 机器人配置唯一 ID */
  readonly name: string;                                      /** 机器人中文显示名称 */
  readonly model: string;                                     /** 默认绑定模型标识（provider/model） */
  readonly workspace: string;                                 /** 默认绑定工作区名称 */
  readonly systemPrompt?: string;                             /** 机器人专属系统提示词文本 */
  readonly relayWorker?: string;                              /** 绑定的外置中继 Worker 名称 */
  readonly webhooks?: readonly botAdminTypes.BotWebhookConfig[];  /** 绑定的出站 Webhook 配置清单 */
  readonly feishu?: botAdminTypes.BotFeishuBinding;           /** 绑定的飞书应用脱敏状态摘要 */
  readonly promptDir?: string;                                /** 生效提示词存储相对目录（如 prompts/） */
  readonly promptFiles?: readonly string[];                   /** 该机器人当前生效的提示词相对文件路径列表 */
}

/** GET ./api/models 返回的可用脱敏模型条目。 */
export interface ModelOptionItem {
  readonly id: string;                          /** 完整模型标识（provider/model） */
  readonly provider: string;                    /** 所属供应商唯一 ID */
  readonly model: string;                       /** 上游纯模型名称 */
  readonly api: string;                         /** 上游协议类型标识 */
  readonly reasoningLevels?: readonly string[]; /** 该模型真实支持的思考强度档位列表 */
  readonly defaultReasoningLevel?: string;      /** 后端推荐的默认思考强度档位（通常为次高档） */
}

/** GET ./api/tools 返回的已注册工具清单条目。 */
export interface ToolCatalogEntry {
  readonly name: string;                    /** 工具唯一名称 */
  readonly description: string;             /** 工具功能中文说明 */
  readonly sessionKinds: readonly string[]; /** 允许调用该工具的会话类型列表（front / work） */
  readonly owner: string;                   /** 工具归属注册模块名 */
}

/** 模型请求执行的单次工具调用载荷。 */
export interface ToolCallItem {
  readonly id: string;                            /** 工具调用唯一标识 */
  readonly name: string;                          /** 目标工具名称 */
  readonly arguments: Record<string, unknown>;    /** 结构化工具入参字典 */
}

/** 会话内单条持久化消息记录。 */
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult'; /** 发送方角色 */
  readonly text: string;                              /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCallItem[];       /** 助手发起的工具调用数组 */
  readonly toolCallId?: string;                       /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                         /** 工具执行是否失败 */
  readonly thinkingEffort?: ThinkingEffort;           /** 本轮消息关联的思考强度档位 */
  readonly timestamp: number;                         /** 消息写入毫秒时间戳 */
}

/** GET ./api/sessions 返回的会话列表条目摘要。 */
export interface SessionSummary {
  readonly id: string;                        /** 20 位时间有序会话主键 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly botName: string;                   /** 归属机器人展示名称 */
  readonly originBotId?: string;              /** 最初发起会话的来源机器人 ID */
  readonly currentBotId?: string;             /** 当前正在处理会话的机器人 ID */
  readonly handledBotIds?: readonly string[]; /** 历史参与处理过的机器人 ID 列表 */
  readonly workspace: string;                 /** 绑定工作区名称 */
  readonly kind: string;                      /** 会话类型标识（front 前台 / work 后台） */
  readonly channel: string;                   /** 入站渠道标识（web / feishu / cli） */
  readonly model: string;                     /** 当前或最近使用的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;   /** 当前或最近使用的思考强度档位 */
  readonly state: SessionState;               /** 当前会话运行状态 */
  readonly steps: number;                     /** 累计推理步数 */
  readonly reply: string;                     /** 最近一轮回复摘要文本 */
  readonly meta: Record<string, unknown>;     /** 会话扩展元数据字典 */
  readonly title?: string;                    /** 会话简短展示标题 */
  readonly titleSource?: 'auto' | 'manual';   /** 会话标题来源 */
  readonly archived?: boolean;                /** 会话是否已归档隐藏 */
  readonly archivedAt?: number;               /** 会话归档毫秒时间戳 */
  readonly createdAt: number;                 /** 会话创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 会话最近更新毫秒时间戳 */
}

/** GET ./api/bots/:botId/messages 返回的机器人连续聊天流单条消息记录。 */
export interface BotChatMessage {
  readonly id: string;                                          /** 20 位时间有序聊天消息 ID */
  readonly botId: string;                                       /** 所属机器人 ID */
  readonly sessionId: string;                                   /** 关联执行的 20 位并发会话 ID */
  readonly sender: string;                                      /** 发言人标识 */
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system';  /** 消息角色类别 */
  readonly channel: string;                                     /** 来源渠道（web / feishu / cli） */
  readonly content: string;                                     /** 消息正文内容 */
  readonly createdAt: number;                                   /** 消息写入毫秒时间戳 */
  readonly toolCalls?: readonly ToolCallItem[];                 /** 可选助手工具调用数组 */
  readonly toolCallId?: string;                                 /** 可选工具结果关联 ID */
  readonly isError?: boolean;                                   /** 可选工具执行是否报错 */
  readonly sessionState?: SessionState;                         /** 关联并发会话当前状态 */
  readonly sessionSteps?: number;                               /** 关联并发会话累计推理步数 */
  readonly sessionModel?: string;                               /** 关联并发会话实际模型标识 */
  readonly thinkingEffort?: ThinkingEffort;                     /** 关联会话实际生效的思考强度档位 */
}

/** GET ./api/sessions/:id 返回的会话完整详情。 */
export interface SessionDetail extends SessionSummary {
  /** 按时间序排列的历史多轮消息轨迹。 */
  readonly transcript: readonly SessionMessage[];
}

/** POST ./api/message/async 异步受理响应载荷。 */
export interface SendMessageAsyncResult {
  readonly ok: boolean;                      /** 异步受理是否成功 */
  readonly accepted: boolean;                /** 已进入后台执行标志 */
  readonly merged?: boolean;                 /** 是否已并入同批次尾条会话 */
  readonly mergedInto?: string;              /** 合并目标 20 位会话编号 */
  readonly mergedCount?: number;             /** 同批次合并消息总数 */
  readonly mergedIndex?: number;             /** 当前消息在合并批次中的序号 */
  readonly sessionId: string;                /** 所属 20 位会话编号 */
  readonly botId: string;                    /** 实际受理机器人 ID */
  readonly botName: string;                  /** 实际受理机器人展示名称 */
  readonly model?: string;                   /** 实际绑定的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;  /** 实际生效的思考强度档位 */
  readonly forkFromSessionId?: string;       /** 可选分叉来源会话编号 */
  readonly status: SessionState | 'merged';  /** 初始执行状态或已并入状态 */
  readonly messageId?: string;               /** 服务端分配的消息编号 */
}

/** POST ./api/sessions/:id/messages 对已有会话追加多轮消息入参契约。 */
export interface AppendSessionMessageInput {
  readonly sessionId: string;                /** 目标已有 20 位会话编号 */
  readonly text: string;                     /** 本轮追加的用户消息正文 */
  readonly model?: string;                   /** 可选覆盖本轮推理使用的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;  /** 可选覆盖本轮推理使用的思考强度档位 */
  readonly botId?: string;                   /** 可选动态切换当前执行机器人 ID */
}

/** POST ./api/sessions/:id/messages 异步续聊受理响应载荷（HTTP 202）。 */
export interface AppendSessionMessageResult {
  readonly ok: boolean;                      /** 请求受理是否成功 */
  readonly sessionId: string;                /** 续聊的目标 20 位会话编号 */
  readonly state: SessionState;              /** 触发异步运行后的当前会话状态 */
  readonly model: string;                    /** 本轮实际生效的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;  /** 本轮实际生效的思考强度档位 */
  readonly botId: string;                    /** 本轮实际负责执行的机器人 ID */
}

/** POST ./api/sessions/:id/stop 停止会话响应载荷。 */
export interface StopSessionResult {
  readonly ok: boolean;         /** 请求是否成功 */
  readonly sessionId: string;   /** 目标会话编号 */
  readonly stopped: boolean;    /** 是否实际触发中止 */
  readonly state: SessionState; /** 停止后的最新会话状态 */
}

/** PATCH ./api/sessions/:id 局部更新会话标题或归档状态入参契约。 */
export interface PatchSessionInput {
  readonly sessionId: string;   /** 目标 20 位会话编号 */
  readonly archived?: boolean;  /** 可选归档状态开关 */
  readonly title?: string;      /** 可选更新后的简短标题文本 */
}

/** PATCH ./api/sessions/:id 局部更新会话结果载荷。 */
export interface PatchSessionResult {
  readonly ok: boolean;                         /** 请求是否成功 */
  readonly sessionId: string;                   /** 目标 20 位会话编号 */
  readonly archived: boolean;                   /** 最新归档隐藏标记 */
  readonly archivedAt?: number;                 /** 最新归档毫秒时间戳 */
  readonly title: string;                       /** 最新会话简短标题 */
  readonly titleSource: 'auto' | 'manual';      /** 最新标题来源 */
}

/** GET ./api/sessions/:id/log 单会话执行轨迹日志响应载荷。 */
export interface SessionLogResponse {
  readonly ok: boolean;                                          /** 请求成功标记 */
  readonly sessionId: string;                                    /** 目标 20 位会话编号 */
  readonly logPath: string;                                      /** 服务端切片日志相对路径 */
  readonly lines: readonly string[];                             /** 按行切分的竖线日志条目列表 */
  readonly treeSteps?: readonly traceTypes.StructuredTraceStep[]; /** 可选 N 层结构化树形调用轨迹步骤 */
}

/** 会话单步注入的系统提示词快照条目（GET ./api/sessions/:id/readable-md）。 */
export interface SessionPromptSnapshotItem {
  readonly step: number;      /** 所属推理步骤序号（从 1 开始） */
  readonly relPath: string;   /** 提示词快照文件相对数据根路径 */
  readonly charCount: number; /** 系统提示词正文字符数量 */
  readonly content: string;   /** 完整注入的系统提示词正文文本 */
}

/** GET ./api/sessions/:id/readable-md 返回的可读会话审计 Markdown 响应契约。 */
export interface SessionReadableMdResponse {
  readonly ok: boolean;                                            /** 请求成功标记 */
  readonly sessionId: string;                                      /** 目标 20 位会话编号 */
  readonly relPath: string;                                        /** 审计 Markdown 文件相对数据根路径 */
  readonly markdown: string;                                       /** 人类可读的会话审计 Markdown 全文 */
  readonly promptSnapshots: readonly SessionPromptSnapshotItem[];  /** 本轮注入的系统提示词快照按步清单 */
}

/** GET ./api/sessions/:id/prompt-artifact 返回的提示词或工具大文件全文响应。 */
export interface SessionPromptArtifactResponse {
  readonly ok: boolean;       /** 请求成功标记 */
  readonly sessionId: string; /** 目标 20 位会话编号 */
  readonly file: string;      /** 目标相对文件路径 */
  readonly content: string;   /** 完整纯文本或 Markdown 正文 */
  readonly charCount: number; /** 正文字符数 */
}

/** 待引用回复消息的轻量摘要引用对象。 */
export interface QuotedMessageRef {
  readonly id: string;          /** 被引用消息条目唯一 ID */
  readonly senderLabel: string; /** 发送者展示标签 */
  readonly preview: string;     /** 单行裁剪后的引用预览正文 */
}

/** 虚拟消息流单行条目的角色与状态枚举。 */
export type ChatStreamRole = 'user' | 'assistant' | 'toolResult' | 'running-turn';

/** 已配对的单次工具调用与执行结果结构（供聊天流、工作区多轮聊天与节点详情面板复用）。 */
export interface PairedToolExecution {
  readonly id: string;                         /** 工具调用唯一标识 */
  readonly name: string;                       /** 目标工具名称 */
  readonly arguments: Record<string, unknown>; /** 结构化工具入参字典 */
  readonly resultText?: string;                /** 匹配到的工具返回文本 */
  readonly hasResult: boolean;                 /** 是否已匹配到对应工具返回 */
  readonly isError: boolean;                   /** 工具执行是否失败 */
}

/** Virtuoso 主聊天流渲染使用的统一消息条目模型（支持多会话并发运行）。 */
export interface ChatStreamEntry {
  readonly id: string;                                     /** Virtuoso 稳定行主键 */
  readonly sessionId: string;                              /** 归属 20 位会话编号 */
  readonly role: ChatStreamRole;                           /** 消息条目角色类型 */
  readonly text: string;                                   /** 正文或工具输出文本 */
  readonly timestamp: number;                              /** 写入毫秒时间戳 */
  readonly toolCalls?: readonly ToolCallItem[];            /** 助手发起的工具调用数组 */
  readonly pairedTools?: readonly PairedToolExecution[];   /** 已与 toolResult 配对的工具执行清单 */
  readonly toolCallId?: string;                            /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                              /** 工具执行是否失败 */
  readonly replyToText?: string;                           /** 关联的用户原提问摘要 */
  readonly turnState?: SessionState;                       /** 归属回合实时运行状态 */
  readonly steps?: number;                                 /** 归属回合累计推理步数 */
  readonly sessionModel?: string;                          /** 归属并发会话实际模型标识 */
  readonly thinkingEffort?: ThinkingEffort;                /** 归属会话实际思考强度档位 */
  readonly channel?: string;                               /** 来源渠道标识 */
  readonly sender?: string;                                /** 发言人标识 */
}

/** 单条并发运行中会话的实时状态追踪元信息。 */
export interface RunningTurnMeta {
  readonly sessionId: string;                  /** 20 位会话编号 */
  readonly botId: string;                      /** 所属机器人 ID */
  readonly botName: string;                    /** 所属机器人展示名称 */
  readonly originBotId?: string;               /** 最初来源机器人 ID */
  readonly currentBotId?: string;              /** 当前正在处理的机器人 ID */
  readonly handledBotIds?: readonly string[];  /** 历史处理过的机器人 ID 列表 */
  readonly kind?: string;                      /** 会话类型标识（front / work） */
  readonly model?: string;                     /** 本轮实际运行的模型标识 */
  readonly thinkingEffort?: ThinkingEffort;    /** 本轮实际运行的思考强度档位 */
  readonly state: SessionState;                /** 最新实时运行状态 */
  readonly steps: number;                      /** 累计推理步数 */
  readonly liveReplyPreview: string;           /** 轮询获取的最新回复预览 */
  readonly promptText: string;                 /** 本轮触发提问的用户原文 */
  readonly entryId: string;                    /** 对应正在跑状态的 Virtuoso 行主键 */
  readonly baseTranscriptLen: number;          /** 发送前既有会话消息条数起点 */
  readonly startedAt: number;                  /** 发起毫秒时间戳 */
}

/** 前端偏好持久化载荷（对应 ./api/auth/preferences）。 */
export interface WebPreferences {
  readonly theme?: ThemeMode;                  /** 持久化的界面主题偏好 */
  readonly guideCompleted?: readonly string[]; /** 已完成的引导步骤 ID 列表 */
  readonly guideStepIndex?: number;            /** 最近停留的新手引导步下标 */
}

/** 前端竖线日志标签类别（仅保留关键业务动作、HTTP 通信与常规告警/错误）。 */
export type ClientLogTag = 'ACTION' | 'HTTP' | 'INFO' | 'WARN' | 'ERROR';

/** 回传给后端 POST ./api/client-logs 的单条前端日志结构。 */
export interface ClientLogEntry {
  readonly ts: string;     /** 本地 HH:mm:ss.SSS 时钟文本 */
  readonly tag: ClientLogTag; /** 日志分类标签 */
  readonly from: string;   /** 发起模块或组件名 */
  readonly target: string; /** 目标动作、方法或接口 */
  readonly reason: string; /** 业务原因说明 */
  readonly detail: string; /** 补充摘要细节 */
}

/** 交互式新手引导单步定义结构。 */
export interface GuideStepItem {
  readonly id: string;          /** 步骤唯一标识 */
  readonly title: string;       /** 步骤中文标题 */
  readonly summary: string;     /** 本步核心概念说明 */
  readonly actionHint: string;  /** 推荐操作指引 */
  readonly targetLabel: string; /** 关联操作按钮文案 */
}

/** POST ./api/attachments 上传成功返回的附件元数据契约。 */
export interface UploadedAttachment {
  readonly id: string;        /** 附件唯一标识 */
  readonly fileName: string;  /** 原始文件名称 */
  readonly mimeType: string;  /** 文件 MIME 类型 */
  readonly size: number;      /** 文件字节大小 */
  readonly isImage: boolean;  /** 是否属于可预览图片附件 */
  readonly url: string;       /** 相对访问路由（如 ./api/attachments/<id>） */
  readonly apiPath: string;   /** 服务端标准化接口路径 */
  readonly createdAt: number; /** 创建毫秒时间戳 */
}
