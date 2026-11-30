/**
 * 智能体核心插件（`agent-core`）跨插件纯类型契约（零运行时代码）：
 * 供 `web-api`、`feishu`、`collab`、`playground` 等下游插件以 `import type` 引用会话、附件与模型健康类型。
 */
import type { AuthRole } from '../utils/Security.ts';
import type { SessionMessage, SessionMeta } from '../utils/SessionHelpers.ts';

/** 统一前/后台/访客客服会话类型（guest 为 PeerApi 受控访客会话）。 */
export type BotSessionKind = 'front' | 'background' | 'guest';

/** 入站消息与会话来源渠道标识。 */
export type MessageChannel = 'feishu' | 'http' | 'peer';

/** 支持的模型思考强度档位。 */
export type ThinkingEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** 单条聊天消息附带的图片或文本文件附件载荷（持久化于 sessions.transcript_json）。 */
export interface ChatAttachment {
  readonly id: string;                /** 附件唯一标识 */
  readonly name: string;              /** 原始文件名（<=160 字符） */
  readonly mimeType: string;          /** MIME 类型（如 image/png、text/plain） */
  readonly size: number;              /** 原始字节大小（非负整数） */
  readonly kind: 'image' | 'file';    /** 附件类型 */
  readonly dataUrl?: string;          /** 图片 Base64 Data URL（单图 <= 4MB） */
  readonly textPreview?: string;      /** 文本文件截断预览（<= 32KB） */
}

/** 服务端由鉴权上下文强制生成的只读会话归属元信息（严禁由客户端请求体伪造）。 */
export interface SessionOwnerMeta {
  readonly ownerUserId?: string;      /** 会话归属账号主键 ID（仅已登录账号存在） */
  readonly ownerUsername?: string;    /** 会话归属账号用户名（仅已登录账号存在） */
  readonly ownerRole?: AuthRole;      /** 创建会话时的服务端核验角色 */
}

/** PeerApi 独立访客客服会话安全隔离元数据（持久化在 session.meta.peerGuest）。 */
export interface PeerGuestMeta {
  readonly botId: string;        /** 目标客服机器人配置 ID */
  readonly channel: string;      /** 外部渠道标识（如 yucang / pinduoduo / ins） */
  readonly accountId: string;    /** 外部渠道账号 ID（用于多账号隔离） */
  readonly peerId: string;       /** 外部访客唯一 ID（用于多客户隔离） */
}

/** 会话正在等待外部协同 AI 回信的挂起态元数据（写入 session.meta.relayPending）。 */
export interface RelayPendingMeta {
  readonly workerId: string;                    /** 目标外部协同节点 ID（如 XiaoHe / HanXin-130） */
  readonly displayName: string;                 /** 外部 AI 展示名 */
  readonly helperName?: string;                 /** 配置中匹配的 helper.name */
  readonly prefixes?: readonly string[];        /** 外部 AI 关联触发前缀列表 */
  readonly matchedPrefix?: string;              /** 本次入站命中的前缀或路由规则标识 */
  readonly description?: string;                /** 可选外部 AI 角色描述 */
  readonly kind?: string;                       /** 可选外部 AI 类别标识 */
  readonly capabilities?: readonly string[];    /** 可选已注册 worker 声明的能力标签列表 */
  readonly relayMessageId?: number;             /** 关联的 relay_messages 主键 ID */
  readonly forwardedAt: number;                 /** 转发入队毫秒时间戳 */
}

/** 机器人公开摘要。 */
export interface BotProfile {
  readonly id: string;           /** 机器人唯一配置 ID */
  readonly name: string;         /** 机器人显示名称 */
  readonly model: string;        /** 默认使用的模型标识 */
  readonly workspace: string;    /** 绑定工作区名称 */
}

/** 单条工具调用持久化摘要。 */
export interface ToolExecutionRecord {
  readonly callId: string;                        /** 模型生成的工具调用唯一 ID */
  readonly name: string;                          /** 被调用的工具名称 */
  readonly arguments: Record<string, unknown>;    /** 传入工具的参数对象 */
  readonly output: string;                        /** 工具执行返回文本 */
  readonly isError: boolean;                      /** 工具执行是否以失败结束 */
}

/** 单轮对话运行时隔离策略（用于飞书非主人访客或非受信群的工具白名单、私有基因与记忆作用域隔离）。 */
export interface TurnPolicy {
  readonly role: 'owner' | 'guest';              /** 本轮调用者角色档位（owner=主人 / guest=非主人访客） */
  readonly privateContext: boolean;              /** 是否允许加载主人私有基因（USER.md / 公共与个性 MEMORY.md） */
  readonly memoryScopes?: readonly string[];     /** 可选记忆检索强制允许的 scope 白名单 */
  readonly toolAllowlist?: readonly string[];    /** 可选 guest 允许调用的工具名白名单（缺省采用默认只读白名单） */
}

/** 入站消息分派参数（单对象入参 `#783`）。 */
export interface ReceiveMessageInput {
  readonly bot?: string;                               /** 指定机器人 id 或名称 */
  readonly text: string;                               /** 用户输入消息文本（携带附件时允许为空串） */
  readonly from?: string;                              /** 消息发送者标识 */
  readonly channel?: MessageChannel;                   /** 可选服务端显式声明的真实传输渠道（严禁由 HTTP 请求体伪造） */
  readonly workspace?: string;                         /** 覆盖使用的工作区名称 */
  readonly sessionId?: string;                         /** 指定续聊会话 ID（省略则新建） */
  readonly kind?: BotSessionKind;                      /** 新建会话类型（front / background） */
  readonly taskId?: string;                            /** 可选关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;            /** 可选思考强度要求 */
  readonly model?: string;                             /** 可选单轮模型覆盖标识 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选图片或文本文件附件列表 */
  readonly debug?: boolean;                            /** 可选显式单轮开启调试追踪 */
  readonly traceEnabled?: boolean;                     /** 可选新建会话时直接开启本会话调试录制 */
  readonly owner?: SessionOwnerMeta;                   /** 仅由服务端注入的只读会话归属信息 */
  readonly turnPolicy?: TurnPolicy;                    /** 可选单轮隔离策略（非主人/非受信群安全隔离） */
  readonly messageId?: string;                         /** 可选队列层预分配消息主键 ID */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID */
}

/** 消息处理返回结果。 */
export interface ReceiveMessageResult {
  readonly ok: boolean;                                    /** 本轮是否正常完成 */
  readonly messageId: string;                              /** 本轮持久化消息 ID */
  readonly sessionId: string;                              /** 所属会话 ID */
  readonly turnNodeId: string;                             /** 本轮完结可寻址节点 ID */
  readonly bot: string;                                    /** 实际处理的机器人名称 */
  readonly reply: string;                                  /** 机器人最终回复或失败摘要 */
  readonly status: string;                                 /** 会话结束状态 */
  readonly steps: number;                                  /** 本会话累计推理步数 */
  readonly toolRecords: readonly ToolExecutionRecord[];    /** 本轮产生的工具调用明细 */
  readonly channel?: MessageChannel;                       /** 本轮入站消息来源渠道标识 */
  readonly routedTo?: string;                              /** 可选转发目标外部 AI 节点 ID */
  readonly relayMessageId?: number;                        /** 可选关联 Relay 协同消息主键 ID */
}

/** 持久化的会话查询结果。 */
export interface StoredSessionRecord {
  readonly id: string;                               /** 会话主键 ID */
  readonly botId: string;                            /** 机器人 ID */
  readonly botName: string;                          /** 机器人名称 */
  readonly workspace: string;                        /** 绑定工作区名称 */
  readonly model: string;                            /** 使用模型标识 */
  readonly state: string;                            /** 会话当前状态 */
  readonly steps: number;                            /** 累计推理步数 */
  readonly reply: string;                            /** 最近一轮最终回复 */
  readonly transcript: readonly SessionMessage[];    /** 反序列化后的完整消息轨迹 */
  readonly meta: SessionMeta;                        /** 反序列化后的插件扩展元数据对象 */
  readonly kind: BotSessionKind;                     /** 会话类型（front / background / guest） */
  readonly channel: MessageChannel;                  /** 会话来源渠道标识 */
  readonly originSessionId: string;                  /** 最初源会话 ID（非分叉为空串） */
  readonly forkFromNodeId: string;                   /** 从源会话分叉时的锚点节点 ID */
  readonly taskId: string;                           /** 可选关联任务 ID */
  readonly maxThinkingEffort: ThinkingEffort;        /** 当前会话生效的思考强度上限 */
  readonly createdAt: number;                        /** 创建毫秒时间戳 */
  readonly updatedAt: number;                        /** 最近更新毫秒时间戳 */
}

/** 单个模型熔断健康状态。 */
export type ModelHealthState = 'healthy' | 'cooldown';

/** Token 用量统计来源。 */
export type ModelUsageSource = 'none' | 'upstream' | 'estimated' | 'mixed';

/** 单个模型的健康度、冷却状态与内存用量统计快照条目。 */
export interface ModelHealthEntry {
  readonly model: string;                      /** 完整模型标识（provider/modelId） */
  readonly providerId: string;                 /** 所属供应商 ID */
  readonly modelId: string;                    /** 模型 ID */
  readonly state: ModelHealthState;            /** 当前健康状态（healthy / cooldown） */
  readonly totalCalls: number;                 /** 累计调用尝试次数 */
  readonly successCount: number;               /** 累计成功次数 */
  readonly failureCount: number;               /** 累计失败次数 */
  readonly consecutiveFailures: number;        /** 当前连续可熔断失败次数 */
  readonly cooldownUntil: number | null;       /** 冷却截止毫秒时间戳（健康时为 null） */
  readonly cooldownRemainingMs: number;        /** 距离冷却结束的剩余毫秒数 */
  readonly lastError: string;                  /** 最近一次失败原因摘要 */
  readonly lastStatusCode: number | null;      /** 最近一次 HTTP 状态码（如有） */
  readonly lastUsedAt: number | null;          /** 最近一次调用毫秒时间戳 */
  readonly inputTokens: number;                /** 累计输入 Token */
  readonly outputTokens: number;               /** 累计输出 Token */
  readonly totalTokens: number;                /** 累计总 Token 数 */
  readonly usageSource: ModelUsageSource;      /** 用量统计来源标识 */
  readonly estimatedCost: number;              /** 累计估算或实测费用 */
}

/** 全局模型健康度、熔断冷却与 Token 用量汇总快照。 */
export interface ModelHealthSnapshot {
  readonly generatedAt: number;                    /** 快照生成毫秒时间戳 */
  readonly totalModels: number;                    /** 已登记或已统计的模型数量 */
  readonly activeCooldownCount: number;            /** 当前处于冷却熔断状态的模型数 */
  readonly models: readonly ModelHealthEntry[];    /** 按模型标识排序的健康度列表 */
}
