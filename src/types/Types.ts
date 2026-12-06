/**
 * 积木 AI 核心公共类型与跨插件契约定义（唯一类型真源）：
 * 供 Bus.ts、骨架服务（Resources / Tools / Sessions）、插件与工具集经 JSDoc 共享。
 */
import type * as cordis from 'cordis';
import type * as bunDrizzle from 'drizzle-orm/bun-sqlite';
import type * as approvalTypes from './ApprovalTypes.ts';
export type * from './ApprovalTypes.ts';
import type {
  BotChatMessage,
  BotMessagesQuery,
  BuildSessionMapQuery,
  BuiltSessionMapResult,
  CreateSessionOptions,
  GetReadableSessionDocInput,
  MergeOutcome,
  ReceiveMessageInput,
  RecordExternalMessageInput,
  RecordExternalMessageResult,
  RunningSessionQuery,
  SessionDetailQuery,
  SessionInstance,
  SessionInstanceFilter,
  SessionListQuery,
  SessionMessage,
  SessionMessagesQuery,
  SessionRow,
  SessionState,
  SessionWorkspaceInfo,
  SetSessionArchivedInput,
  SetSessionArchivedResult,
  SetSessionTitleInput,
  SetSessionTitleResult,
  SessionReadableDocResult,
  StoredSessionDetail,
  StoredSessionSummary,
  ThinkingEffort,
  ToolCall,
  ToolOutcome,
  UpdateSessionArchiveStateInput,
  UpdateSessionMapMetaInput,
  UpdateSessionMapMetaResult,
  UpdateSessionTitleInput,
  WorkspaceSessionStat,
} from './SessionTypes.ts';
import type {
  FeishuApi,
  FeishuMountConfig,
  WebApiApi,
  WebApiMountConfig,
} from './ChannelTypes.ts';
import type { ChecklistApi } from './ChecklistTypes.ts';
import type { DecisionApi } from './KnowledgeTypes.ts';
import type { SchedulerApi, SchedulerMountConfig } from './SchedulerTypes.ts';
import type { WorkspacesApi } from './WorkspaceTypes.ts';

export * from './ChannelTypes.ts';
export * from './ChecklistTypes.ts';
export * from './KnowledgeTypes.ts';
export * from './SchedulerTypes.ts';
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
  readonly name: string;                                 /** 工具唯一名称 */
  readonly description: string;                          /** 工具功能说明 */
  readonly parameters?: Record<string, unknown>;         /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];           /** 必填参数名称列表 */
  readonly sessionKinds: readonly string[];              /** 允许调用该工具的会话类型列表 */
  readonly owner: string;                                /** 归属注册插件名称（如 tools / bots） */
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

/** 单个机器人 Webhook 回调配置项。 */
export interface BotWebhookConfig {
  readonly id: string;          /** Webhook 条目唯一 ID */
  readonly name: string;        /** Webhook 显示名称 */
  readonly url: string;         /** Webhook 回调地址（仅支持 http:// 或 https://） */
  readonly enabled: boolean;    /** 是否启用该 Webhook */
}

/** 单个机器人配置项（完整兼容现有 config.yaml）。 */
export interface BotConfig {
  readonly id: string;                                  /** 机器人配置唯一 ID */
  readonly name: string;                                /** 机器人显示名称 */
  readonly model: string;                               /** 默认模型标识（provider/model） */
  readonly fallbackModels?: readonly string[];          /** 可选备用模型链 */
  readonly systemPrompt: string;                        /** 机器人专属系统提示词 */
  readonly workspace: string;                           /** 默认绑定的工作区名称 */
  readonly relayWorker?: string;                        /** 可选绑定的外置中继工作节点标识 */
  readonly webhooks?: readonly BotWebhookConfig[];      /** 可选 Webhook 回调配置列表 */
}

/** 更新单个机器人配置的局部补丁字段。 */
export interface BotConfigPatch {
  readonly name?: string;                             /** 可选新显示名称 */
  readonly model?: string;                            /** 可选新默认模型标识 */
  readonly workspace?: string;                        /** 可选新默认工作区名称 */
  readonly systemPrompt?: string;                     /** 可选新专属系统提示词 */
  readonly relayWorker?: string;                      /** 可选新外置中继工作节点标识（空串清空） */
  readonly webhooks?: readonly BotWebhookConfig[];    /** 可选新 Webhook 配置列表 */
}

/** Resources.updateBotConfig 局部更新机器人配置单对象入参。 */
export interface UpdateBotConfigInput {
  readonly botId: string;            /** 目标机器人配置唯一 ID */
  readonly patch: BotConfigPatch;    /** 待局部更新的配置补丁对象 */
}

/** 本地开发与编辑器跳转配置项。 */
export interface DevConfig {
  readonly editorPath: string;    /** 可选本地编辑器可执行文件路径（空串使用系统 PATH 的 code） */
  readonly sourceDir: string;     /** 可选本地开发源码仓库根目录路径（空串回退未编译 src/） */
}

/** Resources.updateDevConfig 局部更新本地开发配置单对象入参。 */
export interface UpdateDevConfigInput {
  readonly sourceDir?: string;     /** 可选源码仓库根目录路径 */
  readonly editorPath?: string;    /** 可选本地编辑器可执行文件路径 */
}

/** 积木 AI 无损解析后的 config.yaml 配置快照（保留原始 raw 以防丢字段）。 */
export interface ConfigSnapshot {
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** 上游模型供应商映射表 */
  readonly bots: readonly BotConfig[];                             /** 机器人配置清单 */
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

/** 单条事件监听器登记记录（便于随时追踪“哪个插件用哪个函数响应了某事件”）。 */
export interface EventBinding {
  readonly event: string;      /** 监听的 Cordis 事件名称 */
  readonly module: string;     /** 注册监听的插件名称 */
  readonly handler: string;    /** 响应函数名称 */
}

/** 解析后的目标模型与供应商配对结果。 */
export interface ResolvedModelTarget {
  readonly provider: ProviderConfig;    /** 命中的上游模型供应商配置 */
  readonly modelId: string;             /** 发送给上游接口的纯模型名称 */
  readonly fullModel: string;           /** 原始完整模型标识（provider/model） */
}

/** 统一解析目标机器人与生效模型的单对象入参。 */
export interface ResolveBotAndModelInput {
  readonly botId?: string;               /** 可选显式指定的机器人 ID 或显示名 */
  readonly fallbackBotId?: string;       /** 可选兜底机器人 ID（如工作区 defaultBotId） */
  readonly model?: string;               /** 可选显式覆盖使用的模型标识 */
  readonly strictBot?: boolean;          /** 显式传入 botId 未命中时是否抛 404 错误（默认 false） */
  readonly allowEmptyModel?: boolean;    /** 模型解析为空时是否返回空串而不抛错（默认 false） */
}

/** 统一解析后的机器人身份、工作区、模型与外置工作节点摘要。 */
export interface ResolvedBotAndModel {
  readonly botId: string;          /** 生效机器人唯一 ID（缺省回退 default） */
  readonly botName: string;        /** 生效机器人展示名称（缺省回退 默认助手） */
  readonly workspace: string;      /** 生效默认工作区名称（缺省回退 default） */
  readonly model: string;          /** 生效模型标识（显式 > 机器人 > 全局 default_model > 外置占位） */
  readonly relayWorker: string;    /** 绑定的外置中继工作节点标识（未配置为空串） */
  readonly matched: boolean;       /** 是否在 config.bots 中命中具体机器人配置 */
}

/** 事件投递语义：serial 顺序等待全部监听者，first 首个有效回复即收口，emit 纯广播通知。 */
export type EventDispatchMode = 'serial' | 'first' | 'emit';

/** 插件发出事件的能力声明项。 */
export interface EventEmitSpec {
  readonly event: string;              /** 发出的 Cordis 事件名称 */
  readonly mode: EventDispatchMode;    /** 事件投递语义（serial / first / emit） */
  readonly description: string;        /** 事件触发时机与职责说明 */
}

/** 插件监听事件的能力声明项。 */
export interface EventListenSpec {
  readonly event: string;          /** 监听的 Cordis 事件名称 */
  readonly handler: string;        /** 负责响应该事件的方法或函数名称 */
  readonly description: string;    /** 监听响应逻辑说明 */
}

/** 插件对外暴露服务成员的白名单声明项（未声明一律视为内部私有，禁止外部访问）。 */
export interface ServiceExportSpec {
  readonly name: string;                   /** 允许外部访问的方法名或只读属性名 */
  readonly kind: 'method' | 'readonly';    /** 成员类别（method 可调用方法 / readonly 只读属性） */
  readonly description: string;            /** 成员用途与调用契约说明 */
}

/** 每个 积木 AI 插件必须自声明的能力清单（声明依赖、发出的事件、监听的事件与对外白名单）。 */
export interface ModuleManifest {
  readonly name: string;                             /** 插件唯一名称 */
  readonly serviceKey?: string;                      /** 挂载到 Cordis 上下文的服务键名 */
  readonly summary: string;                          /** 插件一句话核心职责说明 */
  readonly inject: readonly string[];                /** 依赖的前置服务键名列表 */
  readonly emits: readonly EventEmitSpec[];          /** 本插件会发出的事件及投递语义清单 */
  readonly listens: readonly EventListenSpec[];      /** 本插件监听的事件与响应方法清单 */
  readonly exports: readonly ServiceExportSpec[];    /** 允许外部插件调用的服务成员白名单 */
}

/** 单段注入系统提示词清单项。 */
export interface PromptSegmentRecord {
  readonly order: number;    /** 提示词段顺序编号（1 起） */
  readonly name: string;     /** 提示词段逻辑标识名称 */
  readonly path: string;     /** 提示词相对文件路径或来源标识 */
  readonly chars: number;    /** 该段提示词文本字符数 */
}

/** 单步模型调用时系统提示词注入结构化轨迹记录。 */
export interface PromptInjectTrace {
  readonly promptDir: string;                           /** 提示词存储相对根目录（prompts/） */
  readonly segments: readonly PromptSegmentRecord[];    /** 本轮按序注入的各段提示词明细 */
}

/** 模型调用三段式（before-model / call-model / after-model）流转的对话请求载荷。 */
export interface ChatRequest {
  readonly session: SessionInstance;           /** 当前关联的会话实例 */
  readonly model: string;                      /** 目标模型标识（如 provider/model） */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选模型思考强度档位 */
  readonly system: string[];                   /** 注入的系统提示词列表 */
  readonly tools: ToolSummary[];               /** 本轮可用的工具 Schema 清单 */
  readonly messages: SessionMessage[];         /** 本轮发送给模型的消息历史 */
  readonly signal: AbortSignal;                /** 本轮运行的中止控制信号 */
  stop?: string;                               /** 非空时由关口拦停整轮会话的原因 */
  answer?: ModelAnswer;                        /** 模型 Service 在 session/call-model 阶段回写的结构化回复 */
  promptTrace?: PromptInjectTrace;             /** 本轮提示词分段注入结构化清单（供轨迹模板输出） */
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
  readonly owner?: string;                                /** 工具归属注册插件名称（默认 unknown） */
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

/** 可选扩展插件挂载描述项。 */
export interface ExtraPluginSpec {
  readonly plugin: cordis.Plugin<unknown>;    /** Cordis 插件构造函数或应用函数 */
  readonly config?: unknown;                  /** 传递给插件的可选初始化配置 */
  readonly manifest: ModuleManifest;          /** 插件自声明能力清单 */
  readonly reason: string;                    /** 挂载该扩展插件的业务理由 */
}

/** 应用装配可选参数。 */
export interface CreateAppOptions {
  readonly dataDir?: string;                             /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;                          /** 显式指定 config.yaml 路径（可选） */
  readonly configYaml?: string;                          /** 内联 YAML 文本（测试用，优先于磁盘） */
  readonly dbPath?: string;                              /** 可选数据库文件覆盖（支持 :memory:） */
  readonly enableStore?: boolean;                        /** 是否默认挂载 Store 与 SessionStore */
  readonly scheduler?: SchedulerMountConfig;             /** 可选后台定时扫描插件挂载配置 */
  readonly webApi?: WebApiMountConfig;                   /** 可选 HTTP 渠道挂载配置 */
  readonly feishu?: FeishuMountConfig;                   /** 可选飞书渠道挂载配置 */
  readonly argv?: readonly string[];                     /** 透传给 app/ready 事件的命令行参数切片 */
  readonly logDir?: string;                              /** 日志目录路径（传空串禁用写盘） */
  readonly consoleLog?: boolean;                         /** 是否在控制台输出总线竖线日志 */
  readonly enableLog?: boolean;                          /** 是否启用总线日志总开关 */
  readonly onLog?: (line: string) => void;               /** 可选总线日志行观察回调（测试用） */
  readonly extraPlugins?: readonly ExtraPluginSpec[];    /** 额外挂载的事件插件列表（可选） */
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

/** SessionStore 会话持久化插件对外接口（独占 sessions / messages / bot_messages 三表读写）。 */
export interface SessionStoreApi {
  listRecentSessions(query?: SessionListQuery): Promise<StoredSessionSummary[]>;                          /** 查询最近会话 */
  getSessionDetail(query: SessionDetailQuery): Promise<StoredSessionDetail | undefined>;                  /** 读取会话详情 */
  getSessionMessages(query: SessionMessagesQuery): Promise<SessionMessage[]>;                             /** 读取会话消息 */
  listBotMessages(query: BotMessagesQuery): Promise<BotChatMessage[]>;                                    /** 查询聊天流 */
  flushSnapshot(): Promise<void>;                                                                         /** 等待批次落盘 */
  recordExternalMessage(input: RecordExternalMessageInput): Promise<RecordExternalMessageResult>;         /** 写入外置消息 */
  buildSessionMap(query?: BuildSessionMapQuery): Promise<BuiltSessionMapResult>;                          /** 组装会话地图 */
  queryWorkspaceStats(): Promise<Record<string, WorkspaceSessionStat>>;                                   /** 统计工作区 */
  getSessionWorkspaceInfo(sessionId: string): Promise<SessionWorkspaceInfo | undefined>;                  /** 查询归属状态 */
  updateSessionArchiveState(input: UpdateSessionArchiveStateInput): Promise<SetSessionArchivedResult>;    /** 更新归档 */
  updateSessionTitle(input: UpdateSessionTitleInput): Promise<SetSessionTitleResult>;                     /** 更新标题 */
  updateSessionMapMeta(input: UpdateSessionMapMetaInput): Promise<UpdateSessionMapMetaResult>;            /** 地图元信息 */
}

/** Resources 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ResourcesApi {
  readonly root: string;                                                       /** 数据根目录绝对路径 */
  readonly configPath: string;                                                 /** config.yaml 完整磁盘路径 */
  readonly config: ConfigSnapshot;                                             /** 当前只读加载的配置快照 */
  reloadConfig(): ConfigSnapshot;                                              /** 重载磁盘 config.yaml 并广播通知 */
  resolveModel(fullModel: string): ResolvedModelTarget | undefined;            /** 解析供应商与纯模型名 */
  pickBot(botId?: string): BotConfig | undefined;                              /** 按 ID 或名称定位机器人 */
  resolveBotAndModel(input?: ResolveBotAndModelInput): ResolvedBotAndModel;    /** 统一解析目标机器人、模型与外置节点 */
  updateBotConfig(input: UpdateBotConfigInput): BotConfig;                     /** 局部更新机器人配置并写回重载 */
  updateDevConfig(input: UpdateDevConfigInput): DevConfig;                     /** 局部更新开发源码目录与编辑器路径 */
  recordPluginStatus(status: PluginStatus): void;                              /** 登记插件在线或失败状态 */
  recordModuleManifest(manifest: ModuleManifest): boolean;                     /** 登记插件自声明清单 */
  listModuleManifests(): readonly ModuleManifest[];                            /** 查询全部插件自声明清单 */
  recordEventBinding(binding: EventBinding): void;                             /** 登记事件响应绑定记录 */
  listEventBindings(eventName?: string): readonly EventBinding[];              /** 查询事件响应绑定清单 */
  listOnlinePlugins(): readonly PluginStatus[];                                /** 查询在线插件状态列表 */
  isPluginOnline(pluginName: string): boolean;                                 /** 判断指定插件当前是否在线 */
  getRuntimeDir(subDir: string): string;                                       /** 校验并创建运行时子目录 */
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
  create(options?: CreateSessionOptions): SessionInstance;                           /** 创建或复用内存会话实例 */
  get(sessionId: string): SessionInstance | undefined;                               /** 按会话 ID 获取会话实例 */
  peek(sessionId: string): SessionInstance | undefined;                              /** 只读查看会话实例（不刷新 LRU 缓存顺序） */
  list(): SessionRow[];                                                              /** 列出全部会话状态行快照 */
  listInstances(filter?: SessionInstanceFilter): SessionInstance[];                  /** 按条件只读筛选内存会话实例列表 */
  listRunning(query: RunningSessionQuery): SessionInstance[];                        /** 列出同机器人运行中会话 */
  stopAllRunning(reason?: string): number;                                           /** 批量停止当前全部运行中内存会话 */
  getLogPath(sessionId: string): string;                                             /** 查询指定会话的切片日志绝对路径 */
  setArchived(input: SetSessionArchivedInput): Promise<SetSessionArchivedResult>;    /** 设置会话归档隐藏或恢复状态 */
  setTitle(input: SetSessionTitleInput): Promise<SetSessionTitleResult>;             /** 设置会话简短标题并校验优先级 */
}

/** BuiltinTools 内建工具插件对外暴露的服务接口。 */
export interface BuiltinToolsApi {
  listRegisteredToolNames(): readonly string[];
  listPendingApprovals(query?: approvalTypes.ListPendingApprovalsInput): approvalTypes.ToolApprovalItem[];
  decideApproval(input: approvalTypes.DecideApprovalInput): approvalTypes.DecideApprovalResponse;
}

/** Bots 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface BotsApi {
  receiveMessage(input: ReceiveMessageInput): Promise<MergeOutcome>;    /** 统一渠道收件入口 */
  getPromptFiles(botId: string): string[];                              /** 查询机器人提示词清单 */
  /** 读取或动态渲染单场会话人类可读审计文档 */
  getReadableSessionDoc(input: GetReadableSessionDocInput): Promise<SessionReadableDocResult | undefined>;
}

/** ModelRunner 轻量单轮文本补全单对象入参。 */
export interface CompleteSimpleInput {
  readonly model: string;           /** 模型标识（provider/model） */
  readonly systemPrompt: string;    /** 系统提示词正文 */
  readonly userPrompt: string;      /** 用户提问正文 */
  readonly maxTokens?: number;      /** 可选最大输出 Token 上限 */
  readonly signal?: AbortSignal;    /** 可选外部中止信号 */
}

/** ModelRunner 对外暴露的服务接口（与 manifest.exports 严格一致）。 */
export interface ModelRunnerApi {
  completeSimple(input: CompleteSimpleInput): Promise<string>;    /** 轻量单轮文本补全（15 秒超时、不重试） */
}

/** AOBB 多开浏览器控制插件对外暴露的服务接口。 */
export interface AobbApi {
  readonly baseUrl: string;                        /** 当前解析生效的 AOBB 控制台基础地址 */
  listRegisteredToolNames(): readonly string[];    /** 列出本插件注册的全部 AOBB 工具名称 */
}

/** 总线强类型服务键名到服务接口的映射表。 */
export interface BusServiceMap {
  readonly resources: ResourcesApi;          /** 资源骨架服务 */
  readonly tools: ToolsApi;                  /** 工具骨架服务 */
  readonly sessions: SessionsApi;            /** 会话骨架服务 */
  readonly builtinTools: BuiltinToolsApi;    /** 内建文件与工作子会话工具插件服务 */
  readonly aobb: AobbApi;                    /** AOBB 多开浏览器自动化控制插件服务 */
  readonly store: StoreApi;                  /** Drizzle + bun:sqlite 存储底座服务 */
  readonly sessionStore: SessionStoreApi;    /** 会话消息自动落盘服务 */
  readonly model: ModelRunnerApi;            /** 模型运行服务 */
  readonly bots: BotsApi;                    /** 机器人提示词与连发合并服务 */
  readonly decision: DecisionApi;            /** 实时语音与地图神经生长决策服务 */
  readonly workspaces: WorkspacesApi;        /** 多工作区登记、文件清单与树形会话服务 */
  readonly checklist: ChecklistApi;          /** 极简工作清单任务与记录块持久化服务 */
  readonly scheduler: SchedulerApi;          /** 极简后台定时扫描与自动任务触发服务 */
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

/** relay/inbox-created 事件载荷（外置中继新收件入库后唤醒长轮询）。 */
export interface RelayInboxCreatedPayload {
  readonly workerId: string;     /** 目标外置工作节点标识 */
  readonly botId: string;        /** 关联机器人编号 */
  readonly sessionId: string;    /** 关联 20 位会话编号 */
}

/** 单条事件契约定义辅助类型。 */
export type BusEventDef<M extends EventDispatchMode, P, R> = {
  readonly mode: M;       /** 事件投递语义 */
  readonly payload: P;    /** 事件载荷类型 */
  readonly result: R;     /** 监听函数返回值类型 */
};

/** 总线强类型事件契约表（锁死事件名、投递语义、载荷类型与返回值类型）。 */
export interface BusEventMap {
  'app/ready': BusEventDef<'emit', AppReadyPayload, void>;                                               /** 开工通知 */
  'resources/config-reloaded': BusEventDef<'emit', ConfigSnapshot, void>;                                /** 配置重载 */
  'session/before-model': BusEventDef<'serial', ChatRequest, string | void | Promise<string | void>>;    /** 关口一 */
  'session/call-model': BusEventDef<'first', ChatRequest, boolean | void | Promise<boolean | void>>;     /** 模型调用 */
  'session/after-model': BusEventDef<'serial', AnsweredRequest, void | Promise<void>>;                   /** 关口二 */
  'session/before-tool': BusEventDef<'serial', ToolGate, void | Promise<void>>;                          /** 关口三 */
  'session/after-tool': BusEventDef<'serial', ToolDone, void | Promise<void>>;                           /** 关口四 */
  'session/new-message': BusEventDef<'emit', SessionNewMessagePayload, string | void>;                   /** 新增消息 */
  'session/change': BusEventDef<'emit', SessionChangePayload, string | void>;                            /** 状态迁移 */
  'relay/inbox-created': BusEventDef<'emit', RelayInboxCreatedPayload, void>;                            /** 外置中继新收件 */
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
    builtinTools: BuiltinToolsApi;    /** 内建工具插件服务实例 */
    aobb: AobbApi;                    /** AOBB 多开浏览器控制插件服务实例 */
    store: StoreApi;                  /** 存储底座服务实例 */
    sessionStore: SessionStoreApi;    /** 会话持久化服务实例 */
    model: ModelRunnerApi;            /** 模型运行服务实例 */
    bots: BotsApi;                    /** 机器人服务实例 */
    decision: DecisionApi;            /** 智能决策服务实例 */
    workspaces: WorkspacesApi;        /** 多工作区服务实例 */
    checklist: ChecklistApi;          /** 工作清单服务实例 */
    scheduler: SchedulerApi;          /** 后台定时扫描服务实例 */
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
    'relay/inbox-created'(payload: RelayInboxCreatedPayload): void;                           /** 外置中继新收件唤醒 */
  }
}
