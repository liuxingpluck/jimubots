/**
 * Bots 模块公共类型、常量与 Cordis / Sessions / SessionHelpers 模块扩展声明（归属 `agent-core/bots` L0 层）：
 * 供 `Bots.ts` 门面与 `bots/*` 子模块共享，严禁反向依赖上层实现模块。
 */
import type * as cordis from 'cordis';
import type { SessionMessage, SessionMeta, SessionState } from '../../../Sessions.ts';
import type { PeerOwnerInterjectEvent } from '../../../types/PeerNode.ts';
import type * as security from '../../../utils/Security.ts';
import type { TurnPolicy } from '../TurnPolicy.ts';
import type {} from '../../collab/Relay.ts';

declare module 'cordis' {
  interface Events {
    'peer-node/owner-interject'(payload: PeerOwnerInterjectEvent): void | Promise<void>;  /** 负责人向 Mode A 友机会话直接插话事件 */
  }
}

declare module '../../../Sessions.ts' {
  interface ChatRequest {
    botId?: string;                         /** 可选当前轮次归属机器人配置 ID */
    fallbackModels?: readonly string[];     /** 可选当前轮次机器人显式透传的备用模型链 */
  }
}

declare module '../../../utils/SessionHelpers.ts' {
  interface SessionMeta {
    maxThinkingEffort?: ThinkingEffort;            /** 会话思考强度上限（front 强制封顶 medium） */
    brief?: string;                                /** 分叉或后台子会话携带的前台任务简报 */
    tags?: readonly string[];                      /** 后台子会话标签列表 */
    channel?: MessageChannel;                      /** 可选会话来源渠道标记（feishu / http） */
    workspace?: string;                            /** 可选会话动态绑定的活跃工作区名称 */
    relayPending?: RelayPendingMeta;               /** 可选正在等待外部 Relay AI 回信的转发挂起态 */
    peerGuest?: PeerGuestMeta;                     /** PeerApi 独立访客客服会话隔离元数据 */
    fallbackModels?: readonly string[];            /** 可选当前机器人或会话生效的备用模型链 */
    traceEnabled?: boolean;                        /** 可选单会话按需全链路事件轨迹持续录制开关（#762） */
    ownerAllowedWorkspaces?: readonly string[];    /** 非管理员会话归属账号的授权工作区白名单边界（P0-1） */
    activeWindowMessages?: number;                 /** 可选会话级活跃消息窗口上限覆盖值（默认 100） */
  }
  interface SessionMessage {
    readonly channel?: MessageChannel | 'relay';          /** 可选消息来源渠道标记（feishu / http / relay） */
    readonly from?: string;                               /** 可选消息发送方来源标识（如 relay:<workerId>） */
    readonly attachments?: readonly ChatAttachment[];     /** 可选入站消息附带的图片或文本文件附件列表 */
    readonly messageId?: string;                          /** 可选关联 messages 表主键 ID */
    readonly clientMsgId?: string;                        /** 可选客户端幂等消息 ID（供前端乐观气泡去重对账） */
  }
}

/** 统一前/后台/访客客服会话类型（guest 为 PeerApi 受控访客会话）。 */
export type BotSessionKind = 'front' | 'background' | 'guest';

/** 入站消息与会话来源渠道标识。 */
export type MessageChannel = 'feishu' | 'http' | 'peer';

/** 支持的模型思考强度档位。 */
export type ThinkingEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** 前台会话默认及允许的最大思考强度上限（防止长思考卡死秒回）。 */
export const FRONT_MAX_THINKING_EFFORT: ThinkingEffort = 'medium';

/** 分叉、派生与单轮发往模型时默认最多携带的最近活跃消息条数（防超长会话爆仓）。 */
export const DEFAULT_RECENT_MESSAGES_LIMIT = 100;

/** 历史消息按游标翻查工具的单页默认返回条数。 */
export const DEFAULT_HISTORY_PAGE_LIMIT = 20;

/** 历史消息按游标翻查工具的单页最大允许返回条数。 */
export const MAX_HISTORY_PAGE_LIMIT = 100;

/** 单条聊天消息最多允许携带的附件数量上限。 */
export const MAX_CHAT_ATTACHMENTS = 8;

/** PeerApi 独立访客客服会话安全隔离元数据（持久化在 session.meta.peerGuest，零 DB 迁移 `#762`）。 */
export interface PeerGuestMeta {
  readonly botId: string;        /** 目标客服机器人配置 ID */
  readonly channel: string;      /** 外部渠道标识（如 yucang / pinduoduo / ins） */
  readonly accountId: string;    /** 外部渠道账号 ID（用于多账号隔离） */
  readonly peerId: string;       /** 外部访客唯一 ID（用于多客户隔离） */
}

/** PeerApi 独立访客客服消息单对象入参（遵循 `#783` 规范）。 */
export interface ReceivePeerMessageInput {
  readonly botId: string;        /** 目标客服机器人 ID 或名称 */
  readonly channel: string;      /** 外部渠道标识（如 yucang / pinduoduo / ins） */
  readonly accountId: string;    /** 外部渠道账号 ID（多账号物理隔离维度） */
  readonly peerId: string;       /** 外部客户访客 ID（多客户物理隔离维度） */
  readonly text: string;         /** 访客入站纯文本消息 */
  readonly model?: string;       /** 可选模型覆盖标识 */
}

/** PeerApi 独立访客客服接口返回结果（仅返回纯文本客服回复与隔离会话 ID，严禁泄露内部信息）。 */
export interface ReceivePeerMessageResult {
  readonly ok: boolean;           /** 本轮客服推理是否成功完成 */
  readonly sessionId: string;     /** 映射后的 guest 隔离会话 ID（peer_<hash>） */
  readonly reply: string;         /** 经防路径/提示词泄露与纯文本净化的客服回复 */
  readonly botId: string;         /** 实际响应的机器人 ID */
  readonly channel: string;       /** 归一化渠道标识 */
  readonly accountId: string;     /** 外部渠道账号 ID */
  readonly peerId: string;        /** 外部访客 ID */
}

/** 会话正在等待外部协同 AI 回信的挂起态元数据（写入 session.meta.relayPending，零 DB 迁移 `#762`）。 */
export interface RelayPendingMeta {
  readonly workerId: string;                    /** 目标外部协同节点 ID（如 WorkerA / WorkerB / agr） */
  readonly displayName: string;                 /** 外部 AI 展示名（优先 helper.title 或注册 displayName） */
  readonly helperName?: string;                 /** 配置中匹配的 helper.name（存在时携带） */
  readonly prefixes?: readonly string[];        /** 外部 AI 关联触发前缀列表（如 ["wa ", "助手A "]） */
  readonly matchedPrefix?: string;              /** 本次入站命中的前缀或路由规则标识 */
  readonly description?: string;                /** 可选外部 AI 角色描述（如 Antigravity / agr） */
  readonly kind?: string;                       /** 可选外部 AI 类别标识（如 Antigravity / agr） */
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
  readonly output: string;                        /** 工具执行返回文本（含关口四改写结果） */
  readonly isError: boolean;                      /** 工具执行是否以失败结束 */
}

/** 单条聊天消息附带的图片或文本文件附件载荷（持久化于 sessions.transcript_json，零表结构变更 `#762`）。 */
export interface ChatAttachment {
  readonly id: string;                /** 附件唯一标识 */
  readonly name: string;              /** 原始文件名（≤160 字符） */
  readonly mimeType: string;          /** MIME 类型（如 image/png、text/plain） */
  readonly size: number;              /** 原始字节大小（非负整数） */
  readonly kind: 'image' | 'file';    /** 附件类型 */
  readonly dataUrl?: string;          /** 图片 Base64 Data URL（单图 ≤ 4MB，仅 image 允许 data:image/*） */
  readonly textPreview?: string;      /** 文本文件截断预览（≤ 32KB） */
}

/** 服务端由鉴权上下文强制生成的只读会话归属元信息（严禁由客户端请求体伪造）。 */
export interface SessionOwnerMeta {
  readonly ownerUserId?: string;             /** 会话归属账号主键 ID（仅已登录账号存在） */
  readonly ownerUsername?: string;           /** 会话归属账号用户名（仅已登录账号存在） */
  readonly ownerRole?: security.AuthRole;    /** 创建会话时的服务端核验角色 */
}

/** 入站消息分派参数（单对象入参 `#783`）。 */
export interface ReceiveMessageInput {
  readonly bot?: string;                               /** 指定机器人 id 或名称（新建默认首位，续聊默认沿用会话原机器人） */
  readonly text: string;                               /** 用户输入消息文本（携带附件时允许为空串） */
  readonly from?: string;                              /** 消息发送者标识 */
  readonly channel?: MessageChannel;                   /** 可选服务端显式声明的真实传输渠道（防 R-01 伪造 from 绕过 A1） */
  readonly workspace?: string;                         /** 覆盖使用的工作区名称 */
  readonly sessionId?: string;                         /** 指定续聊会话 ID（省略则新建） */
  readonly kind?: BotSessionKind;                      /** 新建会话类型（front / background，默认 front） */
  readonly taskId?: string;                            /** 可选关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;            /** 可选思考强度要求（front 强制封顶 medium） */
  readonly model?: string;                             /** 可选单轮模型覆盖标识（如 provider/model） */
  readonly attachments?: readonly ChatAttachment[];    /** 可选图片或文本文件附件列表 */
  readonly debug?: boolean;                            /** 可选显式单轮开启全链路事件轨迹录制与调试追踪 */
  readonly traceEnabled?: boolean;                     /** 可选新建会话时直接持久化开启本会话调试录制 */
  readonly owner?: SessionOwnerMeta;                   /** 仅由服务端依据 requestAuth 注入的只读新建会话归属信息 */
  readonly actor?: security.AuthContext;               /** 可选服务端调用者鉴权上下文（P0-1 服务层归属与工作区白名单纵深防御） */
  readonly turnPolicy?: TurnPolicy;                    /** 可选单轮安全隔离策略（非主人访客/非受信群边界控制） */
  readonly messageId?: string;                         /** 可选队列层预分配消息主键 ID（格式 msg_<12位hex>） */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID（随用户消息写入轨迹） */
  readonly shouldAbort?: () => boolean;                /** 可选队列层轮次启动前中止检查回调（消除 B1 停止竞态） */
}

/** 更新单会话持久调试录制开关入参（单对象入参 `#783`）。 */
export interface SetSessionTraceEnabledInput {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly enabled: boolean;     /** 是否开启单会话事件轨迹持续录制 */
}

/** 更新单会话持久调试录制开关返回值。 */
export interface SetSessionTraceEnabledResult {
  readonly found: boolean;      /** 目标会话是否存在（存在则已完成持久化更新） */
  readonly enabled: boolean;    /** 当前生效的单会话调试录制开关状态 */
}

/** 消息处理返回结果。 */
export interface ReceiveMessageResult {
  readonly ok: boolean;                                    /** 本轮是否正常完成（state === done） */
  readonly messageId: string;                              /** 本轮持久化消息 ID */
  readonly sessionId: string;                              /** 所属会话 ID */
  readonly turnNodeId: string;                             /** 本轮完结可寻址节点 ID（未完结或失败为空串） */
  readonly bot: string;                                    /** 实际处理的机器人名称 */
  readonly reply: string;                                  /** 机器人最终回复或失败摘要 */
  readonly status: string;                                 /** 会话结束状态 */
  readonly steps: number;                                  /** 本会话累计推理步数 */
  readonly toolRecords: readonly ToolExecutionRecord[];    /** 本轮产生的工具调用明细 */
  readonly channel?: MessageChannel;                       /** 本轮入站消息来源渠道标识（feishu / http） */
  readonly routedTo?: string;                              /** 可选转发目标外部 AI 节点 ID（如命中 @@ 路由） */
  readonly relayMessageId?: number;                        /** 可选关联 Relay 协同消息主键 ID */
}

/** 绑定会话工作区单对象入参（遵循 `#783` 规范）。 */
export interface BindSessionWorkspaceInput {
  readonly sessionId: string;    /** 目标会话 ID */
  readonly workspace: string;    /** 已登记工作区名称 */
}

/** 镜像写入外部协同入站消息时的可选虚拟机器人覆盖配置（用于 Spoke 远程 Bot 合成落库）。 */
export interface MirrorBotOverride {
  readonly id: string;            /** 机器人唯一 ID（如 remote_friend_assistant） */
  readonly name: string;          /** 机器人展示名（如 积木好友助手） */
  readonly model?: string;        /** 可选模型标识（如 remote/friend_1） */
  readonly workspace?: string;    /** 可选工作区标识（如 remote） */
}

/** 镜像写入外部协同入站消息的单对象入参（遵循 `#783` 规范）。 */
export interface MirrorInboundMessageInput {
  readonly sessionId: string;                          /** 目标会话 ID */
  readonly bot?: string;                               /** 目标机器人 ID 或名称 */
  readonly botOverride?: MirrorBotOverride;            /** 可选虚拟/远程机器人覆盖元信息 */
  readonly text: string;                               /** 入站消息正文 */
  readonly from?: string;                              /** 入站发送方标识（飞书为 feishu:<openId>，友机为 peer:<nodeId>） */
  readonly channel?: MessageChannel;                   /** 可选来源渠道标记（feishu / http / peer） */
  readonly workspace?: string;                         /** 可选工作区名称 */
  readonly model?: string;                             /** 可选模型或外部 AI 标识 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选附件清单 */
  readonly createdAt?: number;                         /** 可选入站时间戳 */
  readonly initialState?: SessionState;                /** 可选初始状态（默认 running，负责人插话可写 done） */
  readonly relayPending?: RelayPendingMeta;            /** 可选写入 session.meta.relayPending 的转发状态信息 */
  readonly owner?: SessionOwnerMeta;                   /** 可选新建会话时由服务端注入的只读归属元信息 */
  readonly messageId?: string;                         /** 可选预分配 messages 表主键 ID（格式 msg_<12位hex>） */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID */
}

/** 镜像写入外部协同入站消息的回执摘要。 */
export interface MirrorInboundMessageResult {
  readonly sessionId: string;    /** 所属会话 ID */
  readonly messageId: string;    /** 写入的 messages 表主键 ID */
}

/** 镜像回写外部协同 AI 回复的单对象入参（遵循 `#783` 规范）。 */
export interface MirrorReplyMessageInput {
  readonly sessionId: string;                            /** 目标会话 ID */
  readonly botMessageId?: string;                        /** 可选精确关联的 messages 表主键 ID */
  readonly replyText: string;                            /** 外部 AI 回复正文 */
  readonly workerId?: string;                            /** 回信来源外部 AI 节点 ID */
  readonly from?: string;                                /** 可选助手消息来源标识（默认按 workerId 生成 relay:<workerId>） */
  readonly channel?: MessageChannel | 'relay';           /** 可选助手消息来源渠道标记（默认外部回信写为 relay） */
  readonly status?: 'done' | 'failed' | 'stopped';       /** 回写终态状态（默认 done） */
  readonly repliedAt?: number;                           /** 可选回执时间戳 */
  readonly createIfMissing?: MirrorBotOverride;          /** 可选目标会话不存在时自动建壳（供远程负责人主动插话） */
}

/** 持久化的消息查询结果。 */
export interface StoredMessageRecord {
  readonly id: string;                                     /** 消息主键 ID */
  readonly sessionId: string;                              /** 所属会话 ID */
  readonly botId: string;                                  /** 机器人 ID */
  readonly botName: string;                                /** 机器人名称 */
  readonly sender: string;                                 /** 发送者标识 */
  readonly from: string;                                   /** 入站来源标识（与 sender 对齐供前端消费） */
  readonly channel: MessageChannel;                        /** 入站来源渠道标识（feishu / http） */
  readonly workspace: string;                              /** 生效工作区名称 */
  readonly text: string;                                   /** 用户输入文本 */
  readonly reply: string;                                  /** 最终回复文本 */
  readonly status: string;                                 /** 处理状态 */
  readonly toolRecords: readonly ToolExecutionRecord[];    /** 工具调用摘要列表 */
  readonly turnNodeId: string;                             /** 本轮完结可寻址节点 ID */
  readonly createdAt: number;                              /** 创建毫秒时间戳 */
  readonly updatedAt: number;                              /** 最近更新毫秒时间戳 */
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
  readonly kind: BotSessionKind;                     /** 会话类型（front / background） */
  readonly channel: MessageChannel;                  /** 会话来源渠道标识（feishu / http） */
  readonly originSessionId: string;                  /** 最初源会话 ID（非分叉为空串） */
  readonly forkFromNodeId: string;                   /** 从源会话分叉时的锚点节点 ID */
  readonly taskId: string;                           /** 可选关联任务 ID */
  readonly maxThinkingEffort: ThinkingEffort;        /** 当前会话生效的思考强度上限 */
  readonly createdAt: number;                        /** 创建毫秒时间戳 */
  readonly updatedAt: number;                        /** 最近更新毫秒时间戳 */
}

/** 列出持久化会话列表的可选筛选参数（单对象入参 `#783`）。 */
export interface ListSessionsInput {
  readonly botId?: string;            /** 可选按机器人 ID 过滤 */
  readonly workspace?: string;        /** 可选按工作区名称过滤 */
  readonly kind?: BotSessionKind;     /** 可选按会话类型（front / background / guest）过滤 */
  readonly excludeGuest?: boolean;    /** 可选是否排除 guest 访客隔离会话（默认 false） */
  readonly limit?: number;            /** 可选最大返回条数上限 */
}

/** 会话任意节点分叉参数（单对象入参 `#783`）。 */
export interface ForkSessionInput {
  readonly sourceSessionId: string;            /** 待分叉的源会话 ID */
  readonly forkFromNodeId?: string;            /** 分叉锚点节点 ID（省略则取源会话最新节点） */
  readonly targetBotId?: string;               /** 目标机器人 ID 或名称（省略则沿用源会话机器人） */
  readonly kind?: BotSessionKind;              /** 目标会话类型（默认继承源会话类型） */
  readonly taskId?: string;                    /** 可选关联任务 ID */
  readonly workspace?: string;                 /** 可选覆盖的工作区名称 */
  readonly brief?: string;                     /** 可选前台建议简报（供子会话聚焦任务） */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选思考强度要求（front 强制封顶 medium） */
  readonly tags?: readonly string[];           /** 可选标签数组 */
  readonly maxMessages?: number;               /** 最多携带截止分叉点最近消息条数（默认 100） */
}

/** 会话分叉创建结果快照。 */
export interface ForkSessionResult {
  readonly sessionId: string;                        /** 新创建的分叉会话唯一 ID */
  readonly sourceSessionId: string;                  /** 直接分叉来源会话 ID */
  readonly originSessionId: string;                  /** 最初源会话 ID（二次分叉保持不变） */
  readonly forkFromNodeId: string;                   /** 本次分叉所锚定的源节点 ID */
  readonly kind: BotSessionKind;                     /** 分叉会话类型（front / background） */
  readonly taskId: string;                           /** 关联任务 ID（未传为空串） */
  readonly botId: string;                            /** 分叉会话使用的机器人 ID */
  readonly botName: string;                          /** 分叉会话使用的机器人显示名 */
  readonly workspace: string;                        /** 分叉会话生效工作区名称 */
  readonly model: string;                            /** 分叉会话模型标识 */
  readonly brief: string;                            /** 附带的前台建议简报（未传为空串） */
  readonly maxThinkingEffort: ThinkingEffort;        /** 生效的思考强度上限 */
  readonly totalSourceMessages: number;              /** 截止分叉点源会话原有消息总条数 */
  readonly truncatedMessagesCount: number;           /** 超出最近消息上限被截断的早期消息数 */
  readonly transcript: readonly SessionMessage[];    /** 截止目标节点的最近消息快照副本 */
  readonly meta: SessionMeta;                        /** 分叉会话初始化元数据 */
  readonly createdAt: number;                        /** 创建毫秒时间戳 */
}

/** 前台一键派生后台子会话参数（单对象入参 `#783`）。 */
export interface SpawnBackgroundSessionInput {
  readonly parentSessionId: string;            /** 前台父会话 ID */
  readonly forkFromNodeId?: string;            /** 可选分叉锚点节点 ID（省略则取父会话最新节点） */
  readonly targetBotId?: string;               /** 可选执行后台任务的机器人 ID 或名称 */
  readonly workspace?: string;                 /** 可选覆盖工作区名称 */
  readonly taskId?: string;                    /** 可选关联任务 ID */
  readonly brief: string;                      /** 前台建议简报（必填非空，供后台子会话聚焦任务） */
  readonly tags?: readonly string[];           /** 可选任务分类标签 */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选后台思考强度（默认 high，不受 medium 封顶） */
  readonly maxMessages?: number;               /** 最多携带截止分叉点最近消息条数（默认 100） */
}

/** 前台派生后台子会话返回结果。 */
export interface SpawnBackgroundSessionResult extends ForkSessionResult {
  readonly tags: readonly string[];    /** 归一化后的后台任务标签列表 */
}

/** 翻查会话更早历史消息请求参数（单对象入参 `#783`）。 */
export interface ReadSessionHistoryInput {
  readonly sessionId: string;       /** 待查阅的目标会话 ID */
  readonly query?: string;          /** 可选关键词过滤（大小写不敏感子串匹配） */
  readonly beforeIndex?: number;    /** 可选向前翻页游标（仅返回下标小于该值的消息） */
  readonly limit?: number;          /** 最大返回条数（默认 20，最大 100） */
}

/** 翻查历史消息返回的单个条目。 */
export interface SessionHistoryEntry {
  readonly index: number;        /** 在目标会话完整轨迹中的 0-based 下标 */
  readonly role: string;         /** 消息角色（user / assistant / toolResult） */
  readonly text: string;         /** 消息正文或工具输出文本 */
  readonly timestamp: number;    /** 消息写入毫秒时间戳 */
}

/** 翻查会话历史消息返回结构。 */
export interface ReadSessionHistoryResult {
  readonly sessionId: string;                        /** 实际查阅的目标会话 ID */
  readonly totalMessages: number;                    /** 目标会话持久化总消息条数 */
  readonly nextBeforeIndex: number | null;           /** 继续向前翻页的游标（无更早匹配为 null） */
  readonly hasMore: boolean;                         /** 是否还有更早的消息记录 */
  readonly items: readonly SessionHistoryEntry[];    /** 按时间升序排列的命中消息列表 */
}

/** 推导会话渠道来源的输入参数（单对象入参 `#783`）。 */
export interface ResolveSessionChannelInput {
  readonly sessionId: string;                         /** 目标会话唯一 ID */
  readonly meta?: SessionMeta;                        /** 可选会话扩展元数据对象 */
  readonly transcript?: readonly SessionMessage[];    /** 可选会话历史消息轨迹 */
}

/** 行内 `#调试` / `#追踪` / `#trace` / `#debug` 标签解析结果。 */
export interface ParsedTraceDebugTag {
  readonly enabled: boolean;       /** 是否命中行内全链路调试追踪标签 */
  readonly promptText: string;     /** 剥离调试标签后送往大模型的纯净提示词 */
}

/** mountBots 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountBotsInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}
