/**
 * 机器人统一入站门面纯类型契约与事件声明（归属 `agent-core` 插件，零运行时代码）：
 * 供 `Bots`、`BotIngress`、`web-api` 与 `feishu` 共享入站句柄、终态载荷与 SSE 状态变更类型。
 */
import type * as security from '../../utils/Security.ts';
import type {
  BotSessionKind,
  ChatAttachment,
  ReceiveMessageInput,
  ReceiveMessageResult,
  ThinkingEffort,
} from './Bots.ts';
import type { TurnPolicy } from './TurnPolicy.ts';

declare module 'cordis' {
  interface Events {
    'session-queue/changed'(change: QueueChange): void;      /** 通知：入站任务状态变化（供 SSE 同步） */
    'session-queue/settled'(settled: QueueSettled): void;    /** 通知：入站任务到达终态 */
  }
}

/** 入站条目类型（user 入站消息 / result 后台结果 / stop 停止标记）。 */
export type QueueItemKind = 'user' | 'result' | 'stop';

/** 入站条目状态（pending 待处理 / processing 处理中 / done 完成 / dead 放弃 / cancelled 已取消）。 */
export type QueueItemStatus = 'pending' | 'processing' | 'done' | 'dead' | 'cancelled';

/** 异常放弃原因枚举。 */
export type QueueDeadReason = 'error' | 'poison' | 'interrupted' | 'uncertain_relay_dispatch';

/** 回话来源快照（入站时固定，渠道插件据此回投结果或对账）。 */
export interface QueueOrigin {
  readonly channel: 'http' | 'feishu' | 'subsession' | 'internal';    /** 来源渠道 */
  readonly clientMsgId?: string;                                      /** Web 乐观气泡 ID */
  readonly appId?: string;                                            /** 飞书应用 ID */
  readonly chatId?: string;                                           /** 飞书 chat ID */
  readonly replyToMessageId?: string;                                 /** 飞书原消息 ID */
  readonly childSessionId?: string;                                   /** 关联子会话 ID */
}

/** 轻量鉴权投影（仅保留权限校验字段，绝不包含任何令牌）。 */
export interface PersistedActor {
  readonly verified: true;                           /** 已核验标志 */
  readonly isLocal: boolean;                         /** 是否本机来源 */
  readonly role: security.AuthRole;                  /** 鉴权角色 */
  readonly userId?: string;                          /** 账号 ID */
  readonly username?: string;                        /** 用户名 */
  readonly allowedWorkspaces?: readonly string[];    /** 工作区白名单 */
}

/** 可序列化的 receiveMessage 入参子集。 */
export interface QueuedReceiveInput {
  readonly text: string;                                /** 消息正文 */
  readonly bot?: string;                                /** 机器人 ID 或名称 */
  readonly from?: string;                               /** 发送方标识 */
  readonly channel?: ReceiveMessageInput['channel'];    /** 可选服务端真实传输渠道 */
  readonly workspace?: string;                          /** 工作区名称 */
  readonly kind?: BotSessionKind;                       /** 会话类型 */
  readonly taskId?: string;                             /** 关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;             /** 思考强度 */
  readonly model?: string;                              /** 单轮模型覆盖 */
  readonly attachments?: readonly ChatAttachment[];     /** 附件列表 */
  readonly debug?: boolean;                             /** 单轮调试开关 */
  readonly traceEnabled?: boolean;                      /** 录制开关 */
  readonly owner?: ReceiveMessageInput['owner'];        /** 服务端归属元信息 */
  readonly actor?: PersistedActor;                      /** 最小鉴权投影 */
  readonly turnPolicy?: TurnPolicy;                     /** 可选单轮安全隔离策略 */
}

/** 统一消息入站单对象入参（`#783`）。 */
export interface EnqueueInput {
  readonly sessionId: string;            /** 目标会话 ID */
  readonly claimKey: string;             /** 全局幂等键（≤191 字符） */
  readonly kind: 'user' | 'result';      /** 条目类型 */
  readonly input: QueuedReceiveInput;    /** 执行入参 */
  readonly origin: QueueOrigin;          /** 来源快照 */
  readonly observedAt?: number;          /** 系统首次观测时间戳 */
  readonly returnTo?: string;            /** 可选关联父会话 ID */
  readonly awaitResult?: boolean;        /** 是否由调用方直接等待终态 */
}

/** 入站条目的处理结果摘要。 */
export interface QueueOutcome {
  readonly ok: boolean;                     /** 是否正常完成 */
  readonly status: string;                  /** 终态状态：done / failed / stopped / running */
  readonly reply: string;                   /** 回复或失败摘要 */
  readonly messageId: string;               /** 对应 messages 行 ID */
  readonly turnNodeId?: string;             /** 本轮完结节点 ID */
  readonly relayMessageId?: number;         /** 移交外部 AI 时的 relay ID */
  readonly routedTo?: string;               /** 外部 AI workerId */
  readonly deadReason?: QueueDeadReason;    /** 放弃原因 */
  readonly reason?: string;                 /** 错误或取消说明 */
  readonly mergedInto?: number;             /** 被合并进的头项 ID */
}

/** 对外暴露的入站任务项快照。 */
export interface QueueItem {
  readonly id: number;                   /** 进程内单调递增序号 */
  readonly sessionId: string;            /** 所属会话 ID */
  readonly claimKey: string;             /** 全局幂等键 */
  readonly kind: QueueItemKind;          /** 条目类型 */
  readonly status: QueueItemStatus;      /** 当前状态 */
  readonly attempts: number;             /** 执行尝试次数 */
  readonly messageId: string;            /** 预分配 msg_ ID */
  readonly input: QueuedReceiveInput;    /** 执行入参 */
  readonly origin: QueueOrigin;          /** 来源快照 */
  readonly outcome?: QueueOutcome;       /** 终态结果（未终结为 undefined） */
  readonly returnTo: string;             /** 关联父会话 ID（无为空串） */
  readonly observedAt: number;           /** 首次观测毫秒时间戳 */
  readonly createdAt: number;            /** 创建毫秒时间戳 */
}

/** 入站受理回执。 */
export interface EnqueueResult {
  readonly item: QueueItem;                   /** 新建或命中的入站项 */
  readonly duplicate: boolean;                /** 是否命中已有 claimKey 幂等去重 */
  readonly position: number;                  /** 排位序号（无持久化排队恒为 0） */
  readonly settled: Promise<QueueSettled>;    /** 终态 Promise */
}

/** 终态通知载荷。 */
export interface QueueSettled {
  readonly item: QueueItem;                         /** 终态条目快照 */
  readonly outcome: QueueOutcome;                   /** 终态结果摘要 */
  readonly delivered: boolean;                      /** 是否已被本进程调用方直接消费 */
  readonly recovered: boolean;                      /** 兼容字段（轻量入站恒为 false） */
  readonly receiveResult?: ReceiveMessageResult;    /** 完整 Bots 返回结果 */
  readonly error?: unknown;                         /** 原始异常引用（供同步路由透传） */
}

/** 状态变化通知载荷（推给 SSE，不含 claimKey 以防泄露账号标识）。 */
export interface QueueChange {
  readonly sessionId: string;          /** 目标会话 ID */
  readonly itemId: number;             /** 条目 ID */
  readonly clientMsgId?: string;       /** 可选 Web 乐观气泡 ID */
  readonly messageId: string;          /** 预分配消息 ID */
  readonly kind: QueueItemKind;        /** 条目类型 */
  readonly status: QueueItemStatus;    /** 最新状态 */
  readonly pending: number;            /** 同会话剩余缓冲条数 */
  readonly updatedAt: number;          /** 状态更新毫秒时间戳 */
}

/** 停止作废单对象入参（`#783`）。 */
export interface CancelPendingInput {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly reason: string;       /** 停止原因说明 */
}

/** 停止作废回执。 */
export interface CancelPendingResult {
  readonly stopMarkerId: number;               /** 进程内单调停止代次 */
  readonly cancelledIds: readonly number[];    /** 被取消的缓冲条目 ID 列表 */
  readonly abortedInFlight?: boolean;          /** 是否同时中止了缓冲或在途轮次 */
}

/** 查询会话最近入站条目单对象入参（`#783`）。 */
export interface ListQueueItemsInput {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly limit?: number;       /** 可选返回条数上限（默认 50，最大 200） */
}
