/**
 * 积木 AI 独立手机端核心强类型契约定义：
 * 1. 覆盖主导航枚举、主题模式、服务健康探针、鉴权响应、机器人/模型/工具目录、
 *    会话详情、已有会话多轮续聊、连续消息流与工具执行配对契约；
 * 2. 调用方：web-mobile/core/*、web-mobile/utils/*、web-mobile/stores/*、
 *           web-mobile/shared/*、web-mobile/views/*。
 */
import type * as botAdminTypes from './BotAdminTypes.ts';
import type * as traceTypes from './TraceTypes.ts';

export * from './BotAdminTypes.ts';
export * from './TraceTypes.ts';

/** 手机端底部三栏主导航页签枚举（机器人 / 工作区 / 清单）。 */
export type MobileNavId = 'bots' | 'workspace' | 'checklist';

/** 界面主题模式枚举（暗黑科技风为默认首选，支持极简浅色切换）。 */
export type ThemeMode = 'dark-tech' | 'light';

/** 会话生命周期运行状态（与后端 SessionState 严格对齐）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';

/** 手机端执行轨迹弹层视图模式（树形轨迹 / 原始日志）。 */
export type MobileTraceViewMode = 'timeline' | 'raw';

/** 后端能力门控开关映射表。 */
export interface ConsoleCapabilities {
  /** 是否启用机器人对话视图。 */
  readonly bots: boolean;
  /** 是否启用工作区视图。 */
  readonly workspace: boolean;
  /** 是否启用工作清单工作台。 */
  readonly checklist?: boolean;
  /** 是否启用系统设置。 */
  readonly settings: boolean;
  /** 是否启用主题切换。 */
  readonly theme: boolean;
}

/** GET /api/health 返回的服务运行态与路径摘要。 */
export interface HealthInfo {
  /** 后端服务健康状态。 */
  readonly ok: boolean;
  /** 项目标识名称。 */
  readonly project: string;
  /** 底层 HTTP 服务引擎名称。 */
  readonly engine: string;
  /** 后端源码根目录名称。 */
  readonly sourceDir: string;
  /** 当前运行时数据目录名称。 */
  readonly dataDirName: string;
  /** 当前实际监听端口号。 */
  readonly port: number;
  /** 内核语义化版本号。 */
  readonly version: string;
  /** SQLite 主库展示名称。 */
  readonly dbPath: string;
  /** 日志根目录展示路径。 */
  readonly logDir: string;
  /** 当日总线总日志文件路径。 */
  readonly busLogFile: string;
  /** 当日前端竖线日志文件路径。 */
  readonly webLogFile: string;
  /** 当前在线后端插件名列表。 */
  readonly plugins: readonly string[];
  /** 后端下发的可见导航菜单列表。 */
  readonly enabledNavs: readonly string[];
  /** 功能门控布尔开关对象。 */
  readonly capabilities: ConsoleCapabilities;
}

/** GET /api/auth/me 返回的当前登录用户摘要。 */
export interface AuthUserInfo {
  /** 用户唯一标识。 */
  readonly id: string;
  /** 登录用户名。 */
  readonly username: string;
  /** 界面展示昵称。 */
  readonly displayName: string;
  /** 权限角色标识。 */
  readonly role: string;
  /** 账号启用状态。 */
  readonly status: string;
}

/** GET /api/auth/me 完整认证响应。 */
export interface AuthMeResponse {
  /** 请求成功标记。 */
  readonly ok: boolean;
  /** 当前会话是否已完成鉴权。 */
  readonly authenticated: boolean;
  /** 兼容鉴权完成标记别名。 */
  readonly verified?: boolean;
  /** 当前生效角色标识。 */
  readonly role: string;
  /** 是否为本机回环请求。 */
  readonly isLocal: boolean;
  /** 当前登录用户详情。 */
  readonly user: AuthUserInfo;
}

/** GET /api/bots 返回的机器人配置摘要。 */
export interface BotProfile {
  /** 机器人配置唯一 ID。 */
  readonly id: string;
  /** 机器人中文显示名称。 */
  readonly name: string;
  /** 默认绑定模型标识（provider/model）。 */
  readonly model: string;
  /** 默认绑定工作区名称。 */
  readonly workspace: string;
  /** 机器人专属系统提示词文本。 */
  readonly systemPrompt?: string;
  /** 绑定的外置中继 Worker 名称。 */
  readonly relayWorker?: string;
  /** 绑定的出站 Webhook 配置清单。 */
  readonly webhooks?: readonly botAdminTypes.BotWebhookConfig[];
  /** 绑定的飞书应用脱敏状态摘要。 */
  readonly feishu?: botAdminTypes.BotFeishuBinding;
  /** 生效提示词存储相对目录（如 prompts/）。 */
  readonly promptDir?: string;
  /** 该机器人当前生效的提示词相对文件路径列表。 */
  readonly promptFiles?: readonly string[];
}

/** GET /api/models 返回的可用脱敏模型条目。 */
export interface ModelOptionItem {
  /** 完整模型标识（provider/model）。 */
  readonly id: string;
  /** 所属供应商唯一 ID。 */
  readonly provider: string;
  /** 上游纯模型名称。 */
  readonly model: string;
  /** 上游协议类型标识。 */
  readonly api: string;
}

/** GET /api/tools 返回的已注册工具清单条目。 */
export interface ToolCatalogEntry {
  /** 工具唯一名称。 */
  readonly name: string;
  /** 工具功能中文说明。 */
  readonly description: string;
  /** 允许调用该工具的会话类型列表（front / work）。 */
  readonly sessionKinds: readonly string[];
  /** 工具归属注册模块名。 */
  readonly owner: string;
}

/** 模型请求执行的单次工具调用载荷。 */
export interface ToolCallItem {
  /** 工具调用唯一标识。 */
  readonly id: string;
  /** 目标工具名称。 */
  readonly name: string;
  /** 结构化工具入参字典。 */
  readonly arguments: Record<string, unknown>;
}

/** 会话内单条持久化消息记录。 */
export interface SessionMessage {
  /** 发送方角色（用户 / 助手 / 工具返回）。 */
  readonly role: 'user' | 'assistant' | 'toolResult';
  /** 消息正文或工具输出文本。 */
  readonly text: string;
  /** 助手发起的工具调用数组。 */
  readonly toolCalls?: readonly ToolCallItem[];
  /** 工具结果关联的工具调用 ID。 */
  readonly toolCallId?: string;
  /** 工具执行是否失败。 */
  readonly isError?: boolean;
  /** 消息写入毫秒时间戳。 */
  readonly timestamp: number;
}

/** GET /api/sessions 返回的会话列表条目摘要。 */
export interface SessionSummary {
  /** 20 位时间有序会话主键。 */
  readonly id: string;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 归属机器人展示名称。 */
  readonly botName: string;
  /** 最初发起会话的来源机器人 ID。 */
  readonly originBotId?: string;
  /** 当前正在处理会话的机器人 ID。 */
  readonly currentBotId?: string;
  /** 历史参与处理过的机器人 ID 列表。 */
  readonly handledBotIds?: readonly string[];
  /** 绑定工作区名称。 */
  readonly workspace: string;
  /** 会话类型标识（front 前台 / work 后台）。 */
  readonly kind: string;
  /** 入站渠道标识（web / feishu / cli）。 */
  readonly channel: string;
  /** 当前或最近使用的模型标识。 */
  readonly model: string;
  /** 当前会话运行状态。 */
  readonly state: SessionState;
  /** 累计推理步数。 */
  readonly steps: number;
  /** 最近一轮回复摘要文本。 */
  readonly reply: string;
  /** 会话扩展元数据字典。 */
  readonly meta: Record<string, unknown>;
  /** 会话简短展示标题（后端自动提炼或用户手动重命名）。 */
  readonly title?: string;
  /** 会话标题来源（auto 自动提炼 / manual 用户手动修改）。 */
  readonly titleSource?: 'auto' | 'manual';
  /** 会话是否已归档隐藏。 */
  readonly archived?: boolean;
  /** 会话归档毫秒时间戳。 */
  readonly archivedAt?: number;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 会话最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** GET /api/bots/:botId/messages 返回的机器人连续聊天流单条消息记录。 */
export interface BotChatMessage {
  /** 20 位时间有序聊天消息 ID。 */
  readonly id: string;
  /** 所属机器人 ID。 */
  readonly botId: string;
  /** 关联执行的 20 位并发会话 ID。 */
  readonly sessionId: string;
  /** 发言人标识。 */
  readonly sender: string;
  /** 消息角色类别。 */
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system';
  /** 来源渠道（web / feishu / cli）。 */
  readonly channel: string;
  /** 消息正文内容。 */
  readonly content: string;
  /** 消息写入毫秒时间戳。 */
  readonly createdAt: number;
  /** 可选助手工具调用数组。 */
  readonly toolCalls?: readonly ToolCallItem[];
  /** 可选工具结果关联 ID。 */
  readonly toolCallId?: string;
  /** 可选工具执行是否报错。 */
  readonly isError?: boolean;
  /** 关联并发会话当前状态。 */
  readonly sessionState?: SessionState;
  /** 关联并发会话累计推理步数。 */
  readonly sessionSteps?: number;
  /** 关联并发会话实际模型标识。 */
  readonly sessionModel?: string;
}

/** GET /api/sessions/:id 返回的会话完整详情。 */
export interface SessionDetail extends SessionSummary {
  /** 按时间序排列的历史多轮消息轨迹。 */
  readonly transcript: readonly SessionMessage[];
}

/** POST /api/message/async 异步受理响应载荷。 */
export interface SendMessageAsyncResult {
  /** 异步受理是否成功。 */
  readonly ok: boolean;
  /** 已进入后台执行标志。 */
  readonly accepted: boolean;
  /** 是否已并入同批次尾条会话（非尾条回执）。 */
  readonly merged?: boolean;
  /** 合并目标 20 位会话编号。 */
  readonly mergedInto?: string;
  /** 同批次合并消息总数。 */
  readonly mergedCount?: number;
  /** 当前消息在合并批次中的序号。 */
  readonly mergedIndex?: number;
  /** 所属 20 位会话编号。 */
  readonly sessionId: string;
  /** 实际受理机器人 ID。 */
  readonly botId: string;
  /** 实际受理机器人展示名称。 */
  readonly botName: string;
  /** 实际绑定的模型标识。 */
  readonly model?: string;
  /** 可选分叉来源会话编号。 */
  readonly forkFromSessionId?: string;
  /** 初始执行状态或已并入状态。 */
  readonly status: SessionState | 'merged';
  /** 服务端分配的消息编号。 */
  readonly messageId?: string;
}

/** POST /api/sessions/:id/messages 对已有会话追加多轮消息入参契约。 */
export interface AppendSessionMessageInput {
  /** 目标已有 20 位会话编号。 */
  readonly sessionId: string;
  /** 本轮追加的用户消息正文（非空）。 */
  readonly text: string;
  /** 可选覆盖本轮推理使用的模型标识（provider/model）。 */
  readonly model?: string;
  /** 可选动态切换当前执行机器人 ID。 */
  readonly botId?: string;
}

/** POST /api/sessions/:id/messages 异步续聊受理响应载荷（HTTP 202）。 */
export interface AppendSessionMessageResult {
  /** 请求受理是否成功。 */
  readonly ok: boolean;
  /** 续聊的目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 触发异步运行后的当前会话状态（通常为 running）。 */
  readonly state: SessionState;
  /** 本轮实际生效的模型标识。 */
  readonly model: string;
  /** 本轮实际负责执行的机器人 ID。 */
  readonly botId: string;
}

/** POST /api/sessions/:id/stop 停止会话响应载荷。 */
export interface StopSessionResult {
  /** 请求是否成功。 */
  readonly ok: boolean;
  /** 目标会话编号。 */
  readonly sessionId: string;
  /** 是否实际触发中止。 */
  readonly stopped: boolean;
  /** 停止后的最新会话状态。 */
  readonly state: SessionState;
}

/** PATCH /api/sessions/:id 局部更新会话标题或归档状态入参契约。 */
export interface PatchSessionInput {
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 可选归档状态开关（true 归档隐藏，false 恢复展示）。 */
  readonly archived?: boolean;
  /** 可选更新后的简短标题文本。 */
  readonly title?: string;
}

/** PATCH /api/sessions/:id 局部更新会话结果载荷。 */
export interface PatchSessionResult {
  /** 请求是否成功。 */
  readonly ok: boolean;
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 最新归档隐藏标记。 */
  readonly archived: boolean;
  /** 最新归档毫秒时间戳。 */
  readonly archivedAt?: number;
  /** 最新会话简短标题。 */
  readonly title: string;
  /** 最新标题来源（auto / manual）。 */
  readonly titleSource: 'auto' | 'manual';
}

/** GET /api/sessions/:id/log 单会话执行轨迹日志响应载荷。 */
export interface SessionLogResponse {
  /** 请求成功标记。 */
  readonly ok: boolean;
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 服务端切片日志相对路径。 */
  readonly logPath: string;
  /** 按行切分的竖线日志条目列表。 */
  readonly lines: readonly string[];
  /** 可选 N 层结构化树形调用轨迹步骤列表。 */
  readonly treeSteps?: readonly traceTypes.StructuredTraceStep[];
}

/** 待引用回复消息的轻量摘要引用对象。 */
export interface QuotedMessageRef {
  /** 被引用消息条目唯一 ID。 */
  readonly id: string;
  /** 发送者展示标签（如「我」或机器人名称）。 */
  readonly senderLabel: string;
  /** 单行裁剪后的引用预览正文。 */
  readonly preview: string;
}

/** 消息流单行条目的角色与状态枚举。 */
export type ChatStreamRole = 'user' | 'assistant' | 'toolResult' | 'running-turn';

/** 已配对的单次工具调用与执行结果结构。 */
export interface PairedToolExecution {
  /** 工具调用唯一标识。 */
  readonly id: string;
  /** 目标工具名称。 */
  readonly name: string;
  /** 结构化工具入参字典。 */
  readonly arguments: Record<string, unknown>;
  /** 匹配到的工具返回文本。 */
  readonly resultText?: string;
  /** 是否已匹配到对应工具返回。 */
  readonly hasResult: boolean;
  /** 工具执行是否失败。 */
  readonly isError: boolean;
}

/** 手机聊天流渲染使用的统一消息条目模型。 */
export interface ChatStreamEntry {
  /** 稳定行主键。 */
  readonly id: string;
  /** 归属 20 位会话编号（用于查轨迹与停跑）。 */
  readonly sessionId: string;
  /** 消息条目角色类型。 */
  readonly role: ChatStreamRole;
  /** 正文或工具输出文本。 */
  readonly text: string;
  /** 写入毫秒时间戳。 */
  readonly timestamp: number;
  /** 助手发起的工具调用数组。 */
  readonly toolCalls?: readonly ToolCallItem[];
  /** 已与 toolResult 配对的工具执行清单。 */
  readonly pairedTools?: readonly PairedToolExecution[];
  /** 工具结果关联的工具调用 ID。 */
  readonly toolCallId?: string;
  /** 工具执行是否失败。 */
  readonly isError?: boolean;
  /** 关联的用户原提问摘要（1 行引用条展示）。 */
  readonly replyToText?: string;
  /** 归属回合实时运行状态。 */
  readonly turnState?: SessionState;
  /** 归属回合累计推理步数。 */
  readonly steps?: number;
  /** 归属并发会话实际模型标识。 */
  readonly sessionModel?: string;
  /** 来源渠道标识。 */
  readonly channel?: string;
  /** 发言人标识。 */
  readonly sender?: string;
}

/** 单条并发运行中会话的实时状态追踪元信息。 */
export interface RunningTurnMeta {
  /** 20 位会话编号。 */
  readonly sessionId: string;
  /** 所属机器人 ID。 */
  readonly botId: string;
  /** 所属机器人展示名称。 */
  readonly botName: string;
  /** 最初来源机器人 ID。 */
  readonly originBotId?: string;
  /** 当前正在处理的机器人 ID。 */
  readonly currentBotId?: string;
  /** 历史处理过的机器人 ID 列表。 */
  readonly handledBotIds?: readonly string[];
  /** 会话类型标识（front / work）。 */
  readonly kind?: string;
  /** 本轮实际运行的模型标识。 */
  readonly model?: string;
  /** 最新实时运行状态。 */
  readonly state: SessionState;
  /** 累计推理步数。 */
  readonly steps: number;
  /** 轮询获取的最新回复预览。 */
  readonly liveReplyPreview: string;
  /** 本轮触发提问的用户原文。 */
  readonly promptText: string;
  /** 对应正在跑状态的列表行主键。 */
  readonly entryId: string;
  /** 发送前既有会话消息条数起点。 */
  readonly baseTranscriptLen: number;
  /** 发起毫秒时间戳。 */
  readonly startedAt: number;
}

/** 前端偏好持久化载荷（对应 /api/auth/preferences）。 */
export interface WebPreferences {
  /** 持久化的界面主题偏好。 */
  readonly theme?: ThemeMode;
}

/** 前端竖线日志标签类别。 */
export type ClientLogTag = 'ACTION' | 'HTTP' | 'INFO' | 'WARN' | 'ERROR';

/** 回传给后端 POST /api/client-logs 的单条前端日志结构。 */
export interface ClientLogEntry {
  /** 本地 HH:mm:ss.SSS 时钟文本。 */
  readonly ts: string;
  /** 日志分类标签。 */
  readonly tag: ClientLogTag;
  /** 发起模块或组件名。 */
  readonly from: string;
  /** 目标动作、方法或接口。 */
  readonly target: string;
  /** 业务原因说明。 */
  readonly reason: string;
  /** 补充摘要细节。 */
  readonly detail: string;
}
