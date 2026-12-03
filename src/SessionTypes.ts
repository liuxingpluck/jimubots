/**
 * 积木 AI 会话生命周期、排队消息、连发合并与统一渠道收件类型定义：
 * 从 Types.ts 拆出以严控单文件行数上限，并由 Types.ts 统一重导出。
 */

/** 会话生命周期运行状态（空闲 / 运行中 / 已完成 / 已停止 / 异常失败 / 已归档）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed' | 'archived';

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

/** 待搬运进会话正式历史的用户或外部追加消息条目。 */
export interface QueuedAppendMessage {
  readonly role: 'user';         /** 消息发送角色（固定为用户/外部入站） */
  readonly content: string;      /** 消息正文内容 */
  readonly createdAt: number;    /** 入队毫秒时间戳 */
}

/** 向会话统一追加消息的入参结构。 */
export interface AppendMessageInput {
  readonly content: string;       /** 待追加的消息正文内容 */
  readonly createdAt?: number;    /** 可选写入毫秒时间戳（默认当前时间） */
}

/** 供各插件自由扩展会话元数据的键值容器。 */
export interface SessionMeta {
  [key: string]: unknown;    /** 插件自定义扩展键值对 */
}

/** 单场会话的核心状态行快照。 */
export interface SessionRow {
  readonly id: string;        /** 会话唯一 ID */
  readonly kind: string;      /** 会话类型（如 front / work） */
  model: string;              /** 当前绑定的模型标识 */
  state: SessionState;        /** 当前会话运行状态 */
  steps: number;              /** 已累计执行的模型推理步数 */
  reply: string;              /** 最近一轮最终回复或终止原因 */
  originBotId: string;        /** 来源机器人 ID（发起本会话的 Bot） */
  currentBotId: string;       /** 当前正在处理的机器人 ID */
  handledBotIds: string[];    /** 历史已处理过的机器人 ID 数组（去重保序） */
  meta: SessionMeta;          /** 插件自由扩展的键值数据 */
}

/** 从外部恢复会话状态的可选种子数据。 */
export interface SessionSeed {
  readonly state?: SessionState;                    /** 从历史恢复的初始状态 */
  readonly steps?: number;                          /** 已完成的累计步数 */
  readonly reply?: string;                          /** 历史最终回复文本 */
  readonly originBotId?: string;                    /** 历史来源机器人 ID */
  readonly currentBotId?: string;                   /** 历史当前处理机器人 ID */
  readonly handledBotIds?: readonly string[];       /** 历史已处理机器人 ID 列表 */
  readonly messages?: readonly SessionMessage[];    /** 历史消息轨迹切片 */
  readonly meta?: Record<string, unknown>;          /** 历史插件扩展元数据快照 */
}

/** 入站请求真实入口与函数调用链追踪快照（用于补全单会话切片日志第 0 步）。 */
export interface EntryTraceSnapshot {
  readonly channel: string;                 /** 入站渠道标识（如 web / workspace / feishu） */
  readonly endpoint: string;                /** 真实入口端点（如 POST /api/message/async） */
  readonly handler: string;                 /** 首跳路由或事件处理函数名称 */
  readonly sourceLocation: string;          /** 相对 src/ 的精确源码文件与行号 */
  readonly callChain: readonly string[];    /** 到达会话创建前经过的有序函数调用链 */
}

/** 创建新会话或从历史种子恢复会话的可选参数。 */
export interface CreateSessionOptions {
  readonly id?: string;                          /** 指定会话 ID（省略则生成 20 位时间有序 ID） */
  readonly kind?: string;                        /** 会话类型（默认 front） */
  readonly model?: string;                       /** 覆盖使用的模型标识 */
  readonly originBotId?: string;                 /** 显式指定来源机器人 ID */
  readonly currentBotId?: string;                /** 显式指定当前处理机器人 ID */
  readonly handledBotIds?: readonly string[];    /** 显式指定历史处理机器人 ID 列表 */
  readonly meta?: Record<string, unknown>;       /** 初始插件扩展元数据 */
  readonly seed?: SessionSeed;                   /** 从外部恢复会话状态的种子数据 */
  readonly entryTrace?: EntryTraceSnapshot;      /** 可选入站入口与调用链追踪快照 */
}

/** 写入会话扩展数据入参。 */
export interface SessionExtraDataInput {
  readonly key: string;       /** 扩展数据键名 */
  readonly value: unknown;    /** 可序列化的扩展数据 */
}

/** 切换会话当前处理机器人入参。 */
export interface SwitchCurrentBotInput {
  readonly botId: string;       /** 目标当前处理机器人 ID */
  readonly botName?: string;    /** 可选目标机器人展示名称 */
}

/** 单场会话对外暴露的运行接口契约。 */
export interface SessionInstance {
  readonly row: SessionRow;                                /** 当前会话状态行快照 */
  readonly messages: SessionMessage[];                     /** 会话内存消息历史 */
  readonly appendMessages: QueuedAppendMessage[];          /** 待搬运进正式历史的追加消息队列 */
  readonly runStartedAt: number;                           /** 最近一次进入 running 的毫秒时间戳（从未运行为 0） */
  readonly loopRunning: boolean;                           /** 内部主循环是否仍在执行中（仅在 finally 释放） */
  appendMessage(input: AppendMessageInput): void;          /** 将消息压入待搬运队列（已归档会话报错） */
  send(text: string): void;                                /** 追加用户消息并按运行态队列/立即广播 */
  stop(reason: string): void;                              /** 主动喊停本轮会话 */
  switchCurrentBot(input: SwitchCurrentBotInput): void;    /** 切换当前处理 Bot 并去重追加进 handledBotIds */
  读取扩展数据<T = unknown>(key: string): T | undefined;         /** 读取扩展数据（建议英文：getExtraData） */
  写入扩展数据(input: SessionExtraDataInput): void;              /** 写入扩展数据（建议英文：setExtraData） */
  run(): Promise<SessionRow>;                              /** 推进会话主循环直到收工或终止 */
}

/** 同机器人运行中会话查询条件。 */
export interface RunningSessionQuery {
  readonly botId: string;           /** 机器人 ID */
  readonly excludeId: string;       /** 需排除的会话 ID（通常为当前会话） */
  readonly scopeKey?: string;       /** 可选隔离域键（如渠道+发言人，防多租户/群访客串看或停他人会话） */
  readonly workspaceId?: string;    /** 可选工作区 ID（非空时仅返回同工作区运行中会话） */
}

/** 连发合并派发后真正开跑的单轮会话句柄。 */
export interface MergedTurn {
  readonly session: SessionInstance;          /** 合并后开跑的会话实例 */
  readonly runResult: Promise<SessionRow>;    /** 会话主循环收工承诺 */
}

/** 单条碎片消息在窗口收口后得到的结果。 */
export interface MergeOutcome {
  readonly turn: MergedTurn;    /** 同批共享的会话句柄 */
  readonly index: number;       /** 本条在批次内的到达序号（0 起） */
  readonly count: number;       /** 本批合并的碎片总条数 */
}

/** 提交一条待合并碎片消息的入参。 */
export interface MergeMessageInput {
  readonly key: string;                                        /** 合并分组键 */
  readonly text: string;                                       /** 本条消息正文 */
  readonly dispatch: (text: string) => Promise<MergedTurn>;    /** 窗口收口后用合并文本开跑会话 */
}

/** Bots 统一渠道收件入口入参（供 web / feishu / cli 等所有入站渠道调用）。 */
export interface ReceiveMessageInput {
  readonly channel: string;                       /** 来源渠道标识（如 web / feishu / cli） */
  readonly text: string;                          /** 入站消息正文 */
  readonly botId?: string;                        /** 可选目标机器人 ID 或名称 */
  readonly sender?: string;                       /** 可选发送者标识（默认 user） */
  readonly model?: string;                        /** 可选覆盖使用的模型标识 */
  readonly forkFromSessionId?: string;            /** 可选分叉来源 20 位会话编号 */
  readonly sessionKind?: string;                  /** 可选会话类型（默认 front） */
  readonly scopeKey?: string;                     /** 可选多租户/访客隔离域键 */
  readonly metadata?: Record<string, unknown>;    /** 可选渠道附加扩展元数据 */
  readonly mergeKey?: string;                     /** 可选自定义合并分组键 */
  readonly entryTrace?: EntryTraceSnapshot;       /** 可选入站入口与调用链追踪快照 */
}
