/**
 * src8 核心公共类型定义：供骨架服务（Resources / Tools / Sessions）与事件插件共享。
 */

/** 会话生命周期运行状态（空闲 / 运行中 / 已完成 / 已停止 / 异常失败）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed';

/** 暴露给模型声明的工具元数据摘要与入参结构。 */
export interface ToolSummary {
  readonly name: string;                            /** 工具唯一名称 */
  readonly description: string;                     /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;    /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];      /** 必填参数名列表 */
}

/** 模型单步请求执行的一次工具调用载荷。 */
export interface ToolCall {
  readonly id: string;                            /** 模型生成的工具调用 ID */
  readonly name: string;                          /** 目标工具名称 */
  readonly arguments: Record<string, unknown>;    /** 结构化工具入参对象 */
}

/** 单个工具执行后的统一产出结构（错误收敛为 isError，不拖垮主循环）。 */
export interface ToolOutcome {
  text: string;        /** 工具执行输出或错误描述文本 */
  isError: boolean;    /** 工具执行是否失败 */
}

/** 会话内存与持久化共享的单条结构化消息记录。 */
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult';    /** 消息发送角色 */
  readonly text: string;                                 /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCall[];              /** 助手消息发起的工具调用列表 */
  readonly toolCallId?: string;                          /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                            /** 工具结果是否表示执行报错 */
  readonly timestamp: number;                            /** 消息写入毫秒时间戳 */
}

/** 单步模型推理产出的文本回复与待执行工具调用清单。 */
export interface ModelAnswer {
  text: string;             /** 模型本步产出的自然语言回复 */
  toolCalls: ToolCall[];    /** 模型请求继续执行的工具调用列表 */
}

/** 供各插件自由扩展会话元数据的键值容器。 */
export interface SessionMeta {
  [key: string]: unknown;  /** 插件自定义扩展键值对 */
}

/** 单场会话的核心状态行快照。 */
export interface SessionRow {
  readonly id: string;      /** 会话唯一 ID */
  readonly kind: string;    /** 会话类型（如 front / work） */
  model: string;            /** 当前绑定的模型标识 */
  state: SessionState;      /** 当前会话运行状态 */
  steps: number;            /** 已累计执行的模型推理步数 */
  reply: string;            /** 最近一轮最终回复或终止原因 */
  meta: SessionMeta;        /** 插件自由扩展的键值数据 */
}

/** 从外部恢复会话状态的可选种子数据。 */
export interface SessionSeed {
  readonly state?: SessionState;                    /** 从历史恢复的初始状态 */
  readonly steps?: number;                          /** 已完成的累计步数 */
  readonly reply?: string;                          /** 历史最终回复文本 */
  readonly messages?: readonly SessionMessage[];    /** 历史消息轨迹切片 */
  readonly meta?: Record<string, unknown>;          /** 历史插件扩展元数据快照 */
}

/** 创建新会话或从历史种子恢复会话的可选参数。 */
export interface CreateSessionOptions {
  readonly id?: string;                         /** 指定会话 ID（省略则随机生成） */
  readonly kind?: string;                       /** 会话类型（默认 front） */
  readonly model?: string;                      /** 覆盖使用的模型标识 */
  readonly meta?: Record<string, unknown>;      /** 初始插件扩展元数据 */
  readonly seed?: SessionSeed;                  /** 从外部恢复会话状态的种子数据 */
}

/** 单个上游模型供应商配置项（完整兼容现有 config.yaml）。 */
export interface ProviderConfig {
  readonly id: string;                   /** 供应商唯一 ID */
  readonly api: string;                  /** 协议类型（如 openai-completions / anthropic-messages） */
  readonly baseUrl: string;              /** 上游 API 根地址 */
  readonly apiKey: string;               /** 上游访问密钥 */
  readonly models: readonly string[];    /** 预声明模型 ID 清单 */
  readonly proxy?: string;               /** 可选出站代理策略 */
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

/** src8 无损解析后的 config.yaml 配置快照（保留原始 raw 以防丢字段）。 */
export interface ConfigSnapshot {
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** 上游模型供应商映射表 */
  readonly bots: readonly BotConfig[];                             /** 机器人配置清单 */
  readonly plugins: readonly PluginMountConfig[];                  /** 配置中声明的插件清单 */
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
  readonly event: string;             /** 发出的 Cordis 事件名称 */
  readonly mode: EventDispatchMode;   /** 事件投递语义（serial / first / emit） */
  readonly description: string;       /** 事件触发时机与职责说明 */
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

/** 每个 src8 模块必须自声明的能力清单（声明依赖、发出的事件、监听的事件与对外白名单）。 */
export interface ModuleManifest {
  readonly name: string;                           /** 模块唯一名称 */
  readonly serviceKey?: string;                    /** 挂载到 Cordis 上下文的服务键名 */
  readonly summary: string;                        /** 模块一句话核心职责说明 */
  readonly inject: readonly string[];              /** 依赖的前置服务键名列表 */
  readonly emits: readonly EventEmitSpec[];        /** 本模块会发出的事件及投递语义清单 */
  readonly listens: readonly EventListenSpec[];    /** 本模块监听的事件与响应方法清单 */
  readonly exports: readonly ServiceExportSpec[];  /** 允许外部模块调用的服务成员白名单 */
}
