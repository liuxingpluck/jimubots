/**
 * web-api 路由共享类型、常量与依赖注入契约定义。
 */
import type * as cordis from 'cordis';
import type { JimuHttpServer } from '../../../Server.ts';
import type { SessionState } from '../../../Sessions.ts';
import type {
  BotSessionKind,
  ChatAttachment,
  MessageChannel,
  ReceiveMessageInput,
  ReceiveMessageResult,
  RelayPendingMeta,
  SessionOwnerMeta,
  ThinkingEffort,
} from '../../../types/AgentCore.ts';
import type * as security from '../../../utils/Security.ts';
import type { EnqueueResult } from '../../agent-core/BotIngressTypes.ts';
import type { TraceService } from '../../trace/index.ts';

/** 默认 SSE 心跳间隔（毫秒，防止 Nginx / frp 代理长连接空闲断开）。 */
export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

/** 挂载 ctx.trace 时兜底轮询新轨迹事件的间隔（毫秒，捕获直调 trace.recordEvent）。 */
export const TRACE_FALLBACK_POLL_MS = 200;

/** 单次拉取会话增量轨迹条数上限。 */
export const TRACE_BATCH_LIMIT = 200;

/** 内存中最多保留的已完成异步受理状态记录数（LRU 淘汰防止长跑泄漏）。 */
export const MAX_CACHED_ASYNC_RUNS = 1000;

/** GET /api/sessions 列表接口默认返回条数上限。 */
export const DEFAULT_SESSIONS_LIST_LIMIT = 100;

/** GET /api/sessions 列表接口最大允许返回条数上限。 */
export const MAX_SESSIONS_LIST_LIMIT = 500;

/** POST /api/message 与 POST /api/message/async 允许的单请求体上限（16MB，支持多张粘贴截图 Base64）。 */
export const MESSAGE_ROUTE_BODY_LIMIT = 16 * 1024 * 1024;

/** POST /api/peer/message 最大允许请求体字节数（64 KiB，拒收超长或附件注入载荷）。 */
export const PEER_ROUTE_BODY_LIMIT = 64 * 1024;

/** 校验非负整数字符串正则（用于 afterSeq 与 Last-Event-ID 解析）。 */
export const NON_NEGATIVE_INT_RE = /^\d+$/u;

/** 支持的模型思考强度合法集合（含别名 max）。 */
export const THINKING_EFFORT_MAP: Readonly<Record<string, ThinkingEffort>> = {
  minimal: 'minimal',    /** 极简思考 */
  low: 'low',            /** 低思考强度 */
  medium: 'medium',      /** 中等思考强度 */
  high: 'high',          /** 高思考强度 */
  xhigh: 'xhigh',        /** 极高思考强度 */
  max: 'xhigh',          /** max 别名映射为 xhigh */
};

/** 终端会话状态集合（达到任一状态后 SSE 发送 done 并干净关闭）。 */
export const TERMINAL_SESSION_STATES = new Set<string>(['done', 'stopped', 'failed']);

/** POST /api/peer/message 独立访客客服入站校验参数。 */
export interface ParsedPeerMessageBody {
  readonly botId: string;        /** 目标客服机器人配置 ID */
  readonly channel: string;      /** 外部渠道标识（如 yucang / pinduoduo / ins） */
  readonly accountId: string;    /** 外部渠道账号 ID */
  readonly peerId: string;       /** 外部客户访客 ID */
  readonly text: string;         /** 访客入站咨询纯文本 */
  readonly model?: string;       /** 可选模型覆盖标识 */
}

/** 解析后的消息入站载荷。 */
export interface ParsedMessageBody {
  readonly text: string;                               /** 原始消息正文（携带附件时允许为空串） */
  readonly bot?: string;                               /** 可选目标机器人 ID 或名称 */
  readonly from?: string;                              /** 可选发信来源标识 */
  readonly workspace?: string;                         /** 可选覆盖工作区名称 */
  readonly sessionId?: string;                         /** 可选指定续聊会话 ID */
  readonly kind?: BotSessionKind;                      /** 可选会话类型（front / background） */
  readonly taskId?: string;                            /** 可选关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;            /** 可选思考强度要求 */
  readonly model?: string;                             /** 可选单轮模型覆盖标识 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选图片或文本文件附件列表 */
  readonly debug?: boolean;                            /** 可选显式单轮开启全链路事件轨迹调试录制 */
  readonly traceEnabled?: boolean;                     /** 可选新建会话时直接持久化开启本会话调试录制 */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID（≤64 位 [A-Za-z0-9_-]） */
}

/** 跨端会话列表条目摘要（供 GET /api/sessions 返回，避免携带巨量 transcript）。 */
export interface SessionListSummaryItem {
  readonly id: string;                              /** 会话主键 ID */
  readonly botId: string;                           /** 机器人配置 ID */
  readonly botName: string;                         /** 机器人显示名 */
  readonly workspace: string;                       /** 绑定工作区名称 */
  readonly model: string;                           /** 使用模型标识 */
  readonly kind: BotSessionKind;                    /** 会话类型（front / background） */
  readonly channel: MessageChannel;                 /** 会话来源渠道标识（feishu / http） */
  readonly state: string;                           /** 当前运行或终态状态 */
  readonly steps: number;                           /** 累计推理步数 */
  readonly reply: string;                           /** 最近一轮回复或摘要文本 */
  readonly taskId: string;                          /** 关联任务 ID（未关联为空串） */
  readonly originSessionId: string;                 /** 最初源会话 ID（非分叉为空串） */
  readonly forkFromNodeId: string;                  /** 分叉锚点节点 ID */
  readonly maxThinkingEffort: ThinkingEffort;       /** 生效思考强度上限 */
  readonly relayPending?: RelayPendingMeta;         /** 可选正在等待外部 Relay AI 回信的转发挂起态 */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly updatedAt: number;                       /** 最近更新毫秒时间戳 */
}

/** GET /api/sessions 解析后的筛选参数。 */
export interface ParsedSessionsListQuery {
  readonly botId?: string;           /** 可选按机器人 ID 筛选 */
  readonly workspace?: string;       /** 可选按工作区名称筛选 */
  readonly kind?: BotSessionKind;    /** 可选按会话类型筛选 */
  readonly limit: number;            /** 返回条数上限 */
}

/** 后台异步会话运行状态追踪条目。 */
export interface AsyncRunState {
  readonly sessionId: string;           /** 所属会话 ID */
  botId: string;                        /** 受理机器人 ID */
  botName: string;                      /** 受理机器人显示名 */
  workspace: string;                    /** 生效工作区名称 */
  readonly kind: BotSessionKind;        /** 会话类型（front / background） */
  channel: MessageChannel;              /** 来源渠道标识（feishu / http） */
  readonly owner?: SessionOwnerMeta;    /** 首次受理时由服务端鉴权上下文锁定的只读归属元信息 */
  activeCount: number;                  /** 当前排队或执行中的异步轮次计数 */
  stopEpoch: number;                    /** 单调递增停止代次（C3/C6：防止旧轮次收尾扣减新轮次计数或复活已停止会话） */
  status: SessionState;                 /** 追踪状态（running / done / stopped / failed） */
  lastResult?: ReceiveMessageResult;    /** 最近一轮完成返回结果 */
  lastError?: string;                   /** 最近一轮异常失败摘要 */
  readonly createdAt: number;           /** 首次受理毫秒时间戳 */
  updatedAt: number;                    /** 最近状态变更毫秒时间戳 */
}

/** SSE `event: session` 推送载荷。 */
export interface SseSessionEventPayload {
  readonly sessionId: string;                         /** 会话唯一 ID */
  readonly state: string;                             /** 会话当前运行状态 */
  readonly status: string;                            /** 状态兼容字段 */
  readonly prevState?: string;                        /** 变更前旧状态（状态变更事件附带） */
  readonly botId?: string;                            /** 所属机器人 ID */
  readonly botName?: string;                          /** 所属机器人显示名 */
  readonly steps: number;                             /** 累计模型推理步数 */
  readonly reply: string;                             /** 当前回复或摘要文本 */
  readonly model?: string;                            /** 当前绑定模型标识 */
  readonly kind?: string;                             /** 会话类型 */
  readonly relayMessageId?: number;                   /** 可选本次实时到达的外部 Relay 回执 ID */
  readonly relayPending?: RelayPendingMeta | null;    /** 外部 Relay AI 挂起态（null 表示已清除） */
  readonly updatedAt: number;                         /** 事件生成毫秒时间戳 */
}

/** SSE `event: done` 终态推送载荷。 */
export interface SseDoneEventPayload {
  readonly ok: boolean;                               /** 是否以 done 正常完成 */
  readonly sessionId: string;                         /** 会话唯一 ID */
  readonly state: string;                             /** 终态状态（done / stopped / failed） */
  readonly status: string;                            /** 状态兼容字段 */
  readonly botId?: string;                            /** 处理机器人 ID */
  readonly botName?: string;                          /** 处理机器人显示名 */
  readonly steps: number;                             /** 累计推理步数 */
  readonly reply: string;                             /** 最终回复或失败摘要 */
  readonly messageId?: string;                        /** 持久化消息 ID（如有） */
  readonly turnNodeId?: string;                       /** 完结轮次可寻址节点 ID（如有） */
  readonly relayPending?: RelayPendingMeta | null;    /** 外部 Relay AI 挂起态（null 表示已清除） */
  readonly error?: string;                            /** 失败错误摘要（如有） */
  readonly updatedAt: number;                         /** 完结毫秒时间戳 */
}

/** 最近建立 SSE 流的单条脱敏统计记录。 */
export interface RecentSseSessionEntry {
  readonly sessionId: string;      /** 最近建立 SSE 流的会话 ID */
  readonly connectedAt: number;    /** 建立连接毫秒时间戳 */
  readonly lastSeq: number;        /** 最近推送到的事件序号 */
}

/** 当前 SSE 实时推流运行态脱敏统计快照。 */
export interface SseRuntimeStats {
  readonly activeClients: number;                               /** 当前在线 SSE 客户端连接数 */
  readonly activeSessions: readonly string[];                   /** 当前活跃 SSE 会话 ID 列表 */
  readonly totalConnections: number;                            /** 累计建立的 SSE 连接总数 */
  readonly totalFramesSent: number;                             /** 累计推送的 SSE 帧计数 */
  readonly recentSessions: readonly RecentSseSessionEntry[];    /** 最近 SSE 推送会话摘要清单 */
}

/** 登记异步受理运行状态入参。 */
export interface MarkAsyncRunStartedParams {
  readonly sessionId: string;           /** 会话 ID */
  readonly botId: string;               /** 受理机器人 ID */
  readonly botName: string;             /** 受理机器人名 */
  readonly workspace: string;           /** 工作区名 */
  readonly kind: BotSessionKind;        /** 会话类型 */
  readonly channel: MessageChannel;     /** 来源渠道标识 */
  readonly owner?: SessionOwnerMeta;    /** 首次新建会话时的服务端只读归属元信息 */
}

/** 各路由模块共享的只读依赖注入契约。 */
export interface WebApiRouteDeps {
  readonly ctx: cordis.Context;                                                              /** Cordis 插件上下文 */
  readonly server: JimuHttpServer;                                                           /** Fastify 5 HTTP 服务包装器 */
  readonly isDisposed: () => boolean;                                                        /** 查询插件是否已卸载 */
  readonly getSseHeartbeatMs: () => number;                                                  /** 获取 SSE 心跳周期 */
  readonly getTraceService: () => TraceService | undefined;                                  /** 获取可选 trace 服务 */
  readonly asyncRuns: Map<string, AsyncRunState>;                                            /** sessionId -> 异步受理状态表 */
  readonly pendingRelayRuns: Map<number, AsyncRunState>;                                     /** relayId -> 挂起状态表 */
  readonly markRelayRunSettled: (relayMessageId: number) => void;                            /** 标记 Relay 协同消息已结清 */
  readonly trySettlePendingRelayRun: (relayMessageId: number) => AsyncRunState | undefined;  /** 原子认领并结清挂起 Relay */
  readonly markAsyncRunStarted: (params: MarkAsyncRunStartedParams) => AsyncRunState;        /** 登记异步受理状态 */
  readonly executeAsyncMessage: (
    runState: AsyncRunState,
    input: ReceiveMessageInput & { readonly actor?: security.AuthContext },
    queueHandle?: EnqueueResult,
  ) => Promise<void>;                                                                     /** 异步执行单轮对话 */
  readonly finalizeStreamsForSession: (sessionId: string) => Promise<void>;               /** 排空并收尾指定会话全部 SSE 流 */
}
