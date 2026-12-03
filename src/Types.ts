/**
 * 积木 AI 核心公共类型与跨模块契约定义（唯一类型真源）：
 * 供 Bus.ts、骨架服务（Resources / Tools / Sessions）、插件与工具集经 JSDoc 共享。
 */
import type * as cordis from 'cordis';
import type * as bunDrizzle from 'drizzle-orm/bun-sqlite';
import type {
  MergeMessageInput,
  MergeOutcome,
  ReceiveMessageInput,
  RunningSessionQuery,
  SessionInstance,
  SessionMessage,
  SessionMeta,
  SessionRow,
  SessionState,
  ToolCall,
  ToolOutcome,
  CreateSessionOptions,
} from './SessionTypes.ts';
import type { WorkspacesApi } from './WorkspaceTypes.ts';

export * from './SessionTypes.ts';
export * from './WorkspaceTypes.ts';

/** 暴露给模型声明的工具元数据摘要与入参结构。 */
export interface ToolSummary {
  readonly name: string;                            /** 工具唯一名称 */
  readonly description: string;                     /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;    /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];      /** 必填参数名列表 */
}

/** 对外展示的已注册工具目录元数据摘要（不含执行回调）。 */
export interface ToolCatalogItem {
  readonly name: string;                         /** 工具唯一名称 */
  readonly description: string;                  /** 工具功能说明 */
  readonly sessionKinds: readonly string[];      /** 允许调用该工具的会话类型列表 */
  readonly owner: string;                        /** 归属注册模块名称（如 tools / bots） */
}

/** 单步模型推理产出的文本回复与待执行工具调用清单。 */
export interface ModelAnswer {
  text: string;             /** 模型本步产出的自然语言回复 */
  toolCalls: ToolCall[];    /** 模型请求继续执行的工具调用列表 */
}

/** 单个上游模型供应商配置项（完整兼容现有 config.yaml）。 */
export interface ProviderConfig {
  readonly id: string;                   /** 供应商唯一 ID */
  readonly api: string;                  /** 协议类型（如 openai-completions / anthropic-messages） */
  readonly baseUrl: string;              /** 上游 API 根地址 */
  readonly apiKey: string;               /** 上游访问密钥 */
  readonly models: readonly string[];    /** 预声明模型 ID 清单 */
  readonly proxy?: string;               /** 可选出站代理策略 */
  readonly timeout_ms?: number;          /** 可选单次上游请求超时毫秒数 */
}

/** 单个机器人配置项（完整兼容现有 config.yaml）。 */
export interface BotConfig {
  readonly id: string;                            /** 机器人配置唯一 ID */
  readonly name: string;                          /** 机器人显示名称 */
  readonly model: string;                         /** 默认模型标识（provider/model） */
  readonly fallbackModels?: readonly string[];    /** 可选备用模型链 */
  readonly systemPrompt: string;                  /** 机器人专属系统提示词 */
  readonly workspace: string;                     /** 默认绑定的工作区名称 */
}

/** config.yaml 中单个插件挂载项。 */
export interface PluginMountConfig {
  readonly name: string;                       /** 插件唯一名称 */
  readonly config: Record<string, unknown>;    /** 传递给插件的配置对象 */
}

/** 本地开发与编辑器跳转配置项。 */
export interface DevConfig {
  readonly editorPath: string;    /** 可选本地编辑器可执行文件路径（空串使用系统 PATH 的 code） */
}

/** 积木 AI 无损解析后的 config.yaml 配置快照（保留原始 raw 以防丢字段）。 */
export interface ConfigSnapshot {
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** 上游模型供应商映射表 */
  readonly bots: readonly BotConfig[];                             /** 机器人配置清单 */
  readonly plugins: readonly PluginMountConfig[];                  /** 配置中声明的插件清单 */
  readonly channels?: Readonly<Record<string, unknown>>;           /** 各入站渠道原始配置映射 */
  readonly dev?: DevConfig;                                        /** 可选本地开发与编辑器配置 */
  readonly raw: Readonly<Record<string, unknown>>;                 /** 原始 config.yaml 完整键值（未用字段原样保留） */
}

/** 单个插件的挂载状态记录。 */
export interface PluginStatus {
  readonly name: string;     /** 插件名称 */
  state: 'ok' | 'failed';    /** 挂载状态（ok 成功 / failed 失败） */
  error: string;             /** 挂载失败时的错误摘要 */
}

/** 单条事件监听器登记记录（便于随时追踪“哪个模块用哪个函数响应了某事件”）。 */
export interface EventBinding {
  readonly event: string;      /** 监听的 Cordis 事件名称 */
  readonly module: string;     /** 注册监听的模块名称 */
  readonly handler: string;    /** 响应函数名称 */
}

/** 解析后的目标模型与供应商配对结果。 */
export interface ResolvedModelTarget {
  readonly provider: ProviderConfig;    /** 命中的上游模型供应商配置 */
  readonly modelId: string;             /** 发送给上游接口的纯模型名称 */
  readonly fullModel: string;           /** 原始完整模型标识（provider/model） */
}

/** 事件投递语义：serial 顺序等待全部监听者，first 首个有效回复即收口，emit 纯广播通知。 */
export type EventDispatchMode = 'serial' | 'first' | 'emit';

/** 模块发出事件的能力声明项。 */
export interface EventEmitSpec {
  readonly event: string;              /** 发出的 Cordis 事件名称 */
  readonly mode: EventDispatchMode;    /** 事件投递语义（serial / first / emit） */
  readonly description: string;        /** 事件触发时机与职责说明 */
}

/** 模块监听事件的能力声明项。 */
export interface EventListenSpec {
  readonly event: string;          /** 监听的 Cordis 事件名称 */
  readonly handler: string;        /** 负责响应该事件的方法或函数名称 */
  readonly description: string;    /** 监听响应逻辑说明 */
}

/** 模块对外暴露服务成员的白名单声明项（未声明一律视为内部私有，禁止外部访问）。 */
export interface ServiceExportSpec {
  readonly name: string;                   /** 允许外部访问的方法名或只读属性名 */
  readonly kind: 'method' | 'readonly';    /** 成员类别（method 可调用方法 / readonly 只读属性） */
  readonly description: string;            /** 成员用途与调用契约说明 */
}

/** 每个 积木 AI 模块必须自声明的能力清单（声明依赖、发出的事件、监听的事件与对外白名单）。 */
export interface ModuleManifest {
  readonly name: string;                             /** 模块唯一名称 */
  readonly serviceKey?: string;                      /** 挂载到 Cordis 上下文的服务键名 */
  readonly summary: string;                          /** 模块一句话核心职责说明 */
  readonly inject: readonly string[];                /** 依赖的前置服务键名列表 */
  readonly emits: readonly EventEmitSpec[];          /** 本模块会发出的事件及投递语义清单 */
  readonly listens: readonly EventListenSpec[];      /** 本模块监听的事件与响应方法清单 */
  readonly exports: readonly ServiceExportSpec[];    /** 允许外部模块调用的服务成员白名单 */
}

/** 模型调用三段式（before-model / call-model / after-model）流转的对话请求载荷。 */
export interface ChatRequest {
  readonly session: SessionInstance;       /** 当前关联的会话实例 */
  readonly model: string;                  /** 目标模型标识（如 provider/model） */
  readonly system: string[];               /** 注入的系统提示词列表 */
  readonly tools: ToolSummary[];           /** 本轮可用的工具 Schema 清单 */
  readonly messages: SessionMessage[];     /** 本轮发送给模型的消息历史 */
  readonly signal: AbortSignal;            /** 本轮运行的中止控制信号 */
  stop?: string;                           /** 非空时由关口拦停整轮会话的原因 */
  answer?: ModelAnswer;                    /** 模型 Service 在 session/call-model 阶段回写的结构化回复 */
}

/** 关口二（session/after-model）审查阶段的对话请求载荷（已保证填充 answer）。 */
export interface AnsweredRequest extends ChatRequest {
  answer: ModelAnswer;    /** 执行阶段（session/call-model）已回写确认的模型回复结果 */
}

/** 工具执行回调单对象入参。 */
export interface ToolRunInput {
  readonly args: Record<string, unknown>;    /** 结构化工具入参对象 */
  readonly session: SessionInstance;         /** 当前所属会话实例 */
  readonly signal: AbortSignal;              /** 本轮运行中止控制信号 */
}

/** 单个已注册工具的元数据、入参 Schema 与执行回调契约。 */
export interface ToolSpec {
  readonly name: string;                                  /** 工具唯一名称 */
  readonly description: string;                           /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;          /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];            /** 必填参数名称列表 */
  readonly sessionKinds: readonly string[];               /** 允许调用该工具的会话类型列表 */
  readonly owner?: string;                                /** 工具归属注册模块名称（默认 unknown） */
  run(input: ToolRunInput): Promise<string> | string;     /** 工具执行回调函数 */
}

/** 关口三（session/before-tool）传递给插件的拦截审查载荷。 */
export interface ToolGate {
  readonly session: SessionInstance;    /** 发起工具调用的会话实例 */
  readonly call: ToolCall;              /** 待审查的工具调用载荷 */
  stop?: string;                        /** 写入非空原因以喊停整轮会话 */
  deny?: string;                        /** 写入非空原因以仅拦截本次工具调用 */
}

/** 关口四（session/after-tool）传递给插件的工具执行结果审查载荷。 */
export interface ToolDone {
  readonly session: SessionInstance;    /** 发起工具调用的会话实例 */
  readonly call: ToolCall;              /** 已执行的工具调用载荷 */
  stop?: string;                        /** 写入非空原因以喊停整轮会话 */
  outcome: ToolOutcome;                 /** 工具执行产出结果（允许关口四改写） */
}

/** EventTrace 可选独立旁听插件配置项。 */
export interface EventTraceConfig {
  readonly filePath?: string;                                        /** 可选 JSONL 落盘路径 */
  readonly silentConsole?: boolean;                                  /** 为 true 时静默终端输出 */
  readonly onRecord?: (line: string, eventName: string) => void;     /** 可选测试观察回调 */
}

/** 可选扩展插件挂载描述项。 */
export interface ExtraPluginSpec {
  readonly plugin: cordis.Plugin<unknown>;    /** Cordis 插件构造函数或应用函数 */
  readonly config?: unknown;                  /** 传递给插件的可选初始化配置 */
  readonly manifest: ModuleManifest;          /** 插件自声明能力清单 */
  readonly reason: string;                    /** 挂载该扩展插件的业务理由 */
}

/** 可选 HTTP 渠道插件（ch_web_api）挂载参数。 */
export interface WebApiMountConfig {
  readonly enabled?: boolean;       /** 是否启用 HTTP 服务（默认 false，由 Serve.js 开启） */
  readonly host?: string;           /** 监听主机地址（默认 127.0.0.1） */
  readonly port?: number;           /** 监听端口（默认 30086，严禁撞 30186） */
  readonly autoListen?: boolean;    /** 是否立即 listen（测试 inject 时可设为 false） */
}

/** 可选飞书渠道插件（ch_feishu）挂载参数。 */
export interface FeishuMountConfig {
  readonly enabled?: boolean;        /** 是否覆盖启用飞书渠道（未传时读取 channels.feishu.enabled） */
  readonly autoConnect?: boolean;    /** 是否立即启动长连接（默认 true，离线测试可传 false） */
  readonly sdkFactory?: unknown;     /** 可选离线 SDK 客户端工厂（仅用于离线探针，不连外网） */
}

/** 应用装配可选参数。 */
export interface CreateAppOptions {
  readonly dataDir?: string;                                             /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;                                          /** 显式指定 config.yaml 路径（可选） */
  readonly configYaml?: string;                                          /** 内联 YAML 文本（测试用，优先于磁盘） */
  readonly dbPath?: string;                                              /** 可选数据库文件覆盖（支持 :memory:） */
  readonly enableStore?: boolean;                                        /** 是否默认挂载 Store 与 SessionStore */
  readonly webApi?: WebApiMountConfig;                                   /** 可选 HTTP 渠道挂载配置 */
  readonly feishu?: FeishuMountConfig;                                   /** 可选飞书渠道挂载配置 */
  readonly argv?: readonly string[];                                     /** 透传给 app/ready 事件的命令行参数切片 */
  readonly logDir?: string;                                              /** 日志目录路径（传空串禁用写盘） */
  readonly consoleLog?: boolean;                                         /** 是否在控制台输出总线竖线日志 */
  readonly enableLog?: boolean;                                          /** 是否启用总线日志总开关 */
  readonly onLog?: (line: string) => void;                               /** 可选总线日志行观察回调（测试用） */
  readonly traceEvents?: boolean;                                        /** 为 true 时挂载可选 EventTrace 旁听插件 */
  readonly traceFile?: string;                                           /** 可选 EventTrace JSONL 落盘文件路径 */
  readonly traceSilent?: boolean;                                        /** 为 true 时 EventTrace 不打印终端 */
  readonly onTraceRecord?: (line: string, eventName: string) => void;    /** 可选 EventTrace 观察回调 */
  readonly extraPlugins?: readonly ExtraPluginSpec[];                    /** 额外挂载的事件插件列表（可选） */
}

/** 解析后的 CLI 启动参数。 */
export interface CliOptions {
  readonly dataDir: string;        /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;    /** 可选显式 config.yaml 路径 */
  readonly botId?: string;         /** 指定使用的机器人 ID 或名称 */
  readonly model?: string;         /** 可选覆盖使用的模型标识（provider/model） */
  readonly message: string;        /** 待发送的对话文本 */
}

/** Store 注册业务数据表入参。 */
export interface StoreRegisterTableInput {
  readonly plugin: string;                 /** 所属业务插件名称 */
  readonly name: string;                   /** 物理数据表名称 */
  readonly createSql: string;              /** 幂等建表 DDL（CREATE TABLE IF NOT EXISTS ...） */
  readonly indexes?: readonly string[];    /** 可选索引 DDL 语句列表 */
}

/** Store 原生参数化 SQL 执行入参。 */
export interface StoreSqlInput {
  readonly sql: string;                    /** 参数化 SQL 语句 */
  readonly params?: readonly unknown[];    /** 绑定标量参数数组 */
}

/** Store 写语句执行结果摘要。 */
export interface StoreSqlRunResult {
  readonly changes: number;             /** 受影响行数 */
  readonly lastInsertRowid: number;     /** 最近插入行主键值 */
}

/** Store 登记业务数据表返回结果。 */
export interface StoreRegisterTableResult {
  readonly plugin: string;         /** 登记归属插件名 */
  readonly name: string;           /** 登记数据表名 */
  readonly registered: boolean;    /** 建表与登记是否成功 */
}

/** Store 对外暴露的 Drizzle + bun:sqlite 底座服务接口。 */
export interface StoreApi {
  readonly dbPath: string;                                                      /** 当前 SQLite 文件路径 */
  readonly db: bunDrizzle.BunSQLiteDatabase;                                    /** 共享 Drizzle ORM 实例 */
  registerTable(input: StoreRegisterTableInput): StoreRegisterTableResult;      /** 注册数据表：登记并幂等建表 */
  runSql(input: StoreSqlInput): StoreSqlRunResult;                              /** 执行语句：执行参数化 SQL 写语句 */
  queryAll(input: StoreSqlInput): Record<string, unknown>[];                    /** 查询多行：执行参数化 SQL 查询多行 */
  queryOne(input: StoreSqlInput): Record<string, unknown> | undefined;          /** 查询单行：执行参数化 SQL 查询单行 */
}

/** 会话摘要查询过滤条件。 */
export interface SessionListQuery {
  readonly botId?: string;    /** 可选按机器人 ID 筛选 */
  readonly limit?: number;    /** 可选返回条数上限 */
}

/** 持久化会话列表项摘要结构。 */
export interface StoredSessionSummary {
  readonly id: string;                          /** 20 位时间有序会话主键 */
  readonly botId: string;                       /** 关联机器人 ID */
  readonly botName: string;                     /** 关联机器人名称 */
  readonly originBotId: string;                 /** 来源机器人 ID */
  readonly currentBotId: string;                /** 当前正在处理的机器人 ID */
  readonly handledBotIds: readonly string[];    /** 历史已处理过的机器人 ID 列表 */
  readonly workspace: string;                   /** 绑定工作区名 */
  readonly workspaceId?: string;                /** 关联工作区编号（兼容老库回退读取） */
  readonly kind: string;                        /** 会话类型 */
  readonly channel: string;                     /** 来源渠道标识 */
  readonly model: string;                       /** 模型标识 */
  readonly state: SessionState;                 /** 当前会话状态 */
  readonly steps: number;                       /** 累计推理步数 */
  readonly reply: string;                       /** 最近一轮回复摘要 */
  readonly meta: SessionMeta;                   /** 扩展元数据对象 */
  readonly createdAt: number;                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                   /** 更新毫秒时间戳 */
}

/** 持久化完整会话详情（含消息轨迹）。 */
export interface StoredSessionDetail extends StoredSessionSummary {
  readonly transcript: readonly SessionMessage[];    /** 按时间序排列的完整消息列表 */
}

/** 读取单场会话详情查询入参。 */
export interface SessionDetailQuery {
  readonly sessionId: string;    /** 20 位会话唯一编号 */
}

/** 读取单场会话消息查询入参。 */
export interface SessionMessagesQuery {
  readonly sessionId: string;    /** 20 位会话唯一编号 */
  readonly limit?: number;       /** 可选返回条数上限 */
}

/** 机器人统一连续聊天流查询入参。 */
export interface BotMessagesQuery {
  readonly botId: string;      /** 目标机器人 ID */
  readonly limit?: number;     /** 可选返回条数上限（默认 200） */
  readonly before?: string;    /** 可选向前翻页游标（消息 ID 或 createdAt:id） */
}

/** 机器人统一连续聊天流单条消息记录（兼容历史会话回填与活跃态合并）。 */
export interface BotChatMessage {
  readonly id: string;                                              /** 20 位时间有序聊天消息 ID */
  readonly botId: string;                                           /** 所属机器人 ID */
  readonly sessionId: string;                                       /** 关联执行的 20 位并发会话 ID */
  readonly sender: string;                                          /** 发言人标识（如 user / assistant / 渠道发言人） */
  readonly role: 'user' | 'assistant' | 'toolResult' | 'system';    /** 消息角色 */
  readonly channel: string;                                         /** 来源渠道（web / feishu / cli） */
  readonly content: string;                                         /** 消息正文内容 */
  readonly createdAt: number;                                       /** 毫秒时间戳 */
  readonly toolCalls?: readonly ToolCall[];                         /** 可选助手工具调用列表 */
  readonly toolCallId?: string;                                     /** 可选工具结果关联 ID */
  readonly isError?: boolean;                                       /** 可选工具结果是否报错 */
  readonly sessionState?: SessionState;                             /** 关联并发会话当前状态 */
  readonly sessionSteps?: number;                                   /** 关联并发会话累计推理步数 */
  readonly sessionModel?: string;                                   /** 关联并发会话模型标识 */
}

/** SessionStore 会话持久化插件对外接口。 */
export interface SessionStoreApi {
  listRecentSessions(query?: SessionListQuery): Promise<StoredSessionSummary[]>;            /** 列出最近会话：查询最近摘要 */
  getSessionDetail(query: SessionDetailQuery): Promise<StoredSessionDetail | undefined>;    /** 读取会话详情：读取详情与轨迹 */
  getSessionMessages(query: SessionMessagesQuery): Promise<SessionMessage[]>;               /** 读取会话消息：按序读取消息 */
  listBotMessages(query: BotMessagesQuery): Promise<BotChatMessage[]>;                      /** 查询机器人聊天流：返回连续聊天记录 */
  flushSnapshot(): Promise<void>;                                                           /** 等待当前写入批次快照落盘完成 */
}

/** HTTP 渠道插件（ch_web_api）对外暴露的服务接口。 */
export interface WebApiApi {
  readonly host: string;              /** 实际绑定主机地址 */
  readonly port: number;              /** 实际绑定端口号 */
  readonly baseUrl: string;           /** 完整监听基址 */
  startListening(): Promise<void>;    /** 启动监听：绑定并启动端口监听 */
}

/** 单个飞书应用脱敏运行状态快照。 */
export interface FeishuAppStatus {
  readonly appIdPrefix: string;       /** 脱敏后的应用 ID 前缀 */
  readonly botId: string;             /** 绑定的目标机器人 ID */
  readonly enabled: boolean;          /** 当前应用是否启用 */
  readonly connected: boolean;        /** 长连接是否在线 */
  readonly sdkState?: string;         /** SDK 长连接实时生命周期状态 */
  readonly lastEventAt: number;       /** 最近一次收到飞书事件的毫秒时间戳 */
  readonly lastCheckAt?: number;      /** 最近一次保活检查毫秒时间戳 */
  readonly processedCount: number;    /** 累计处理消息条数 */
  readonly reconnectCount: number;    /** 累计重连次数 */
  readonly lastError: string;         /** 最近一次脱敏后的连接错误摘要 */
}

/** 飞书渠道总运行状态快照（绝不含 appSecret）。 */
export interface FeishuStatusSnapshot {
  readonly enabled: boolean;                    /** 飞书渠道是否启用 */
  readonly pingTimeoutSec: number;              /** WS 心跳超时秒数 */
  readonly apps: readonly FeishuAppStatus[];    /** 各应用脱敏状态列表 */
}

/** 飞书手动触发重连入参。 */
export interface FeishuReconnectInput {
  readonly appId?: string;    /** 可选指定重连的应用 ID 或前缀（省略则重连全部启用应用） */
}

/** 飞书手动触发重连返回结果。 */
export interface FeishuReconnectResult {
  readonly ok: boolean;                       /** 重连动作是否执行完成 */
  readonly reconnected: readonly string[];    /** 已触发重连的应用脱敏前缀清单 */
  readonly status: FeishuStatusSnapshot;      /** 重连后的脱敏状态快照 */
}

/** 飞书出站发送文本消息入参。 */
export interface FeishuSendTextInput {
  readonly appId?: string;               /** 可选发送应用 ID */
  readonly chatId: string;               /** 目标飞书聊天 ID 或用户 open_id */
  readonly text: string;                 /** 待发送正文（自动分片） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
}

/** 飞书出站发送文本消息回执。 */
export interface FeishuSendTextResult {
  readonly ok: boolean;                      /** 是否发送成功 */
  readonly chunks: readonly string[];        /** 实际切分后的消息分片数组 */
  readonly messageIds: readonly string[];    /** 飞书返回的消息 ID 列表 */
}

/** 飞书渠道插件（ch_feishu）对外暴露的服务接口。 */
export interface FeishuApi {
  status(): FeishuStatusSnapshot;                                             /** 查询脱敏连接状态快照 */
  reconnect(input?: FeishuReconnectInput): Promise<FeishuReconnectResult>;    /** 触发指定或全部应用长连接重连 */
  sendText(input: FeishuSendTextInput): Promise<FeishuSendTextResult>;        /** 发送并自动分片纯文本消息 */
}

/** Resources 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ResourcesApi {
  readonly root: string;                                               /** 数据根目录绝对路径 */
  readonly configPath: string;                                         /** config.yaml 完整磁盘路径 */
  readonly config: ConfigSnapshot;                                     /** 当前只读加载的配置快照 */
  readonly pluginStatus: readonly PluginStatus[];                      /** 已挂载插件状态表 */
  readonly eventBindings: readonly EventBinding[];                     /** 事件与响应函数实时登记表 */
  readonly moduleManifests: readonly ModuleManifest[];                 /** 已挂载模块自声明清单表 */
  reloadConfig(): ConfigSnapshot;                                      /** 重载磁盘 config.yaml 并广播通知 */
  resolveModel(fullModel: string): ResolvedModelTarget | undefined;    /** 解析供应商与纯模型名 */
  pickBot(botId?: string): BotConfig | undefined;                      /** 按 ID 或名称定位机器人 */
  recordPluginStatus(status: PluginStatus): void;                      /** 登记插件在线或失败状态 */
  recordModuleManifest(manifest: ModuleManifest): boolean;             /** 登记模块自声明清单 */
  listModuleManifests(): readonly ModuleManifest[];                    /** 查询全部模块自声明清单 */
  recordEventBinding(binding: EventBinding): void;                     /** 登记事件响应绑定记录 */
  listEventBindings(eventName?: string): readonly EventBinding[];      /** 查询事件响应绑定清单 */
  listOnlinePlugins(): readonly PluginStatus[];                        /** 查询在线插件状态列表 */
  getRuntimeDir(subDir: string): string;                               /** 校验并创建运行时子目录 */
}

/** Tools.execute 安全执行工具单对象入参。 */
export interface ToolExecuteInput {
  readonly call: ToolCall;              /** 待执行的工具调用载荷 */
  readonly session: SessionInstance;    /** 发起工具调用的会话实例 */
  readonly signal: AbortSignal;         /** 本轮运行的中止控制信号 */
}

/** Tools 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ToolsApi {
  register(toolSpec: ToolSpec): void;                        /** 登记工具定义 */
  listForKind(sessionKind: string): ToolSummary[];           /** 按会话类型列出工具摘要 */
  listAll(): ToolCatalogItem[];                              /** 列出全部已注册工具目录元数据 */
  execute(input: ToolExecuteInput): Promise<ToolOutcome>;    /** 经关口三审查后安全执行工具调用 */
}

/** Sessions 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface SessionsApi {
  create(options?: CreateSessionOptions): SessionInstance;       /** 创建或复用内存会话实例 */
  get(sessionId: string): SessionInstance | undefined;           /** 按会话 ID 获取会话实例 */
  peek(sessionId: string): SessionInstance | undefined;          /** 只读查看会话实例（不刷新 LRU 缓存顺序） */
  list(): SessionRow[];                                          /** 列出全部会话状态行快照 */
  listRunning(query: RunningSessionQuery): SessionInstance[];    /** 列出同机器人运行中会话 */
  getLogPath(sessionId: string): string;                         /** 查询指定会话的切片日志绝对路径 */
}

/** Bots 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface BotsApi {
  合并连发消息(input: MergeMessageInput): Promise<MergeOutcome>;              /** 合并连发消息（建议英文：mergeMessage） */
  receiveMessage(input: ReceiveMessageInput): Promise<MergeOutcome>;    /** 统一渠道收件入口 */
}

/** ModelRunner 对外暴露的服务接口（纯事件驱动，无外部可调成员）。 */
export type ModelRunnerApi = Record<never, never>;

/** EventTrace 对外暴露的服务接口（仅暴露已订阅事件只读列表）。 */
export interface EventTraceApi {
  readonly events: readonly string[];    /** 当前已挂载旁听的全部事件名列表 */
}

/** 总线强类型服务键名到服务接口的映射表。 */
export interface BusServiceMap {
  readonly resources: ResourcesApi;          /** 资源骨架服务 */
  readonly tools: ToolsApi;                  /** 工具骨架服务 */
  readonly sessions: SessionsApi;            /** 会话骨架服务 */
  readonly store: StoreApi;                  /** Drizzle + bun:sqlite 存储底座服务 */
  readonly sessionStore: SessionStoreApi;    /** 会话消息自动落盘服务 */
  readonly model: ModelRunnerApi;            /** 模型运行服务 */
  readonly trace: EventTraceApi;             /** 可选事件追踪服务 */
  readonly bots: BotsApi;                    /** 机器人提示词与连发合并服务 */
  readonly workspaces: WorkspacesApi;        /** 多工作区登记、文件清单与树形会话服务 */
  readonly webApi: WebApiApi;                /** HTTP 渠道与前端托管服务 */
  readonly feishu: FeishuApi;                /** 飞书多应用长连接渠道服务 */
}

/** 总线强类型服务键名联合类型。 */
export type ServiceKey = keyof BusServiceMap;

/** app/ready 事件载荷。 */
export interface AppReadyPayload {
  readonly argv: readonly string[];    /** 透传的命令行参数切片 */
}

/** session/new-message 事件载荷。 */
export interface SessionNewMessagePayload {
  readonly session: SessionInstance;    /** 所属会话实例 */
  readonly message: SessionMessage;     /** 新增的结构化消息 */
}

/** session/change 事件载荷。 */
export interface SessionChangePayload {
  readonly session: SessionInstance;      /** 所属会话实例 */
  readonly prevState: SessionState;       /** 迁移前的会话状态 */
}

/** 单条事件契约定义辅助类型。 */
export type BusEventDef<M extends EventDispatchMode, P, R> = {
  readonly mode: M;       /** 事件投递语义 */
  readonly payload: P;    /** 事件载荷类型 */
  readonly result: R;     /** 监听函数返回值类型 */
};

/** 总线强类型事件契约表（锁死事件名、投递语义、载荷类型与返回值类型）。 */
export interface BusEventMap {
  'app/ready': BusEventDef<'emit', AppReadyPayload, void>;                                              /** 开工通知 */
  'resources/config-reloaded': BusEventDef<'emit', ConfigSnapshot, void>;                               /** 配置重载 */
  'session/before-model': BusEventDef<'serial', ChatRequest, void | Promise<void>>;                     /** 关口一 */
  'session/call-model': BusEventDef<'first', ChatRequest, boolean | void | Promise<boolean | void>>;    /** 模型调用 */
  'session/after-model': BusEventDef<'serial', AnsweredRequest, void | Promise<void>>;                  /** 关口二 */
  'session/before-tool': BusEventDef<'serial', ToolGate, void | Promise<void>>;                         /** 关口三 */
  'session/after-tool': BusEventDef<'serial', ToolDone, void | Promise<void>>;                          /** 关口四 */
  'session/new-message': BusEventDef<'emit', SessionNewMessagePayload, void>;                           /** 新增消息 */
  'session/change': BusEventDef<'emit', SessionChangePayload, void>;                                    /** 状态迁移 */
}

/** 总线强类型事件名称联合类型。 */
export type BusEventName = keyof BusEventMap;

/** 从指定服务接口提取所有可调用方法键名（排除只读属性）。 */
export type ServiceFnKey<P extends ServiceKey> = {
  [K in keyof BusServiceMap[P]]: BusServiceMap[P][K] extends (...args: never[]) => unknown ? K : never;
}[keyof BusServiceMap[P]] & string;

/** 从指定服务接口提取所有只读属性键名（排除可调用方法）。 */
export type ServiceValKey<P extends ServiceKey> = {
  [K in keyof BusServiceMap[P]]: BusServiceMap[P][K] extends (...args: never[]) => unknown ? never : K;
}[keyof BusServiceMap[P]] & string;

/** 提取指定服务方法的真实函数签名。 */
export type ServiceMethod<P extends ServiceKey, K extends ServiceFnKey<P>> =
  BusServiceMap[P][K] extends (...args: infer A) => infer R ? (...args: A) => R : never;

/** 按事件投递语义筛选对应的强类型事件名称联合类型。 */
export type EventNamesByMode<M extends EventDispatchMode> = {
  [E in BusEventName]: BusEventMap[E]['mode'] extends M ? E : never;
}[BusEventName];

declare module 'cordis' {
  interface Context {
    resources: ResourcesApi;          /** 资源骨架服务实例 */
    tools: ToolsApi;                  /** 工具骨架服务实例 */
    sessions: SessionsApi;            /** 会话骨架服务实例 */
    store: StoreApi;                  /** 存储底座服务实例 */
    sessionStore: SessionStoreApi;    /** 会话持久化服务实例 */
    model: ModelRunnerApi;            /** 模型运行服务实例 */
    trace: EventTraceApi;             /** 可选事件追踪旁听服务实例 */
    bots: BotsApi;                    /** 机器人服务实例 */
    workspaces: WorkspacesApi;        /** 多工作区服务实例 */
    webApi: WebApiApi;                /** HTTP 渠道服务实例 */
    feishu: FeishuApi;                /** 飞书渠道服务实例 */
  }
  interface Events {
    'app/ready'(payload: AppReadyPayload): void;                                              /** 开工通知 */
    'resources/config-reloaded'(payload: ConfigSnapshot): void;                               /** 配置重载通知 */
    'session/before-model'(payload: ChatRequest): void | Promise<void>;                       /** 关口一 */
    'session/call-model'(payload: ChatRequest): boolean | void | Promise<boolean | void>;     /** 模型执行 */
    'session/after-model'(payload: AnsweredRequest): void | Promise<void>;                    /** 关口二 */
    'session/before-tool'(payload: ToolGate): void | Promise<void>;                           /** 关口三 */
    'session/after-tool'(payload: ToolDone): void | Promise<void>;                            /** 关口四 */
    'session/new-message'(payload: SessionNewMessagePayload): void;                           /** 新增消息通知 */
    'session/change'(payload: SessionChangePayload): void;                                    /** 状态变更通知 */
  }
}
