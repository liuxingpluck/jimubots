/**
 * 远端机器人适配器与多中控协同插件（Cordis Service: relay）：
 * 1. 严守右侧消费者隔离铁律：绝不监听或拦截 `channel/before-receive`，回信仅通过 `channel/send` 原路回传；
 * 2. 支持远端协同中控（如 WorkerA / WorkerB）注册、心跳与 Lease TTL 过期自动转 stale 回收；
 * 3. 支持收件箱入队/拉取（`GET /api/relay/inbox`）、回执与 `alsoCloseIds` 一次性批量关单（`POST /api/relay/reply`）；
 * 4. 支持跨中控点对点直发（`relay.peerSend`），透传 `originSessionId` + `forkFromNodeId` 且硬锁 `maxHops = 1` 防乒乓死循环；
 * 5. 支持 32MB 附件安全校验（`SEC-05 validateMediaResponse` + `SEC-03` 防路径穿越）及 `SEC-02` 入出库全量脱敏；
 * 6. 强制 `SEC-01` `boss_admin` vs `worker_relay` 双令牌角色隔离：外部 `worker_relay` 严禁自审批或越权操作管理接口。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as paramDiff from '../../utils/ParamDiff.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import * as spanContext from '../../utils/SpanContext.ts';
import type { ChatAttachment, RelayPendingMeta, SessionOwnerMeta } from '../agent-core/Bots.ts';
import type { RelayExclusiveHelperInfo } from '../../types/Collab.ts';
import type {} from '../feishu/index.ts';
import * as relayAttachments from './RelayAttachments.ts';
import * as schema from './RelaySchema.ts';
import type {
  RelayMessageDirection,
  RelayMessageRow,
  RelayMessageState,
  RelayWorkerRow,
  RelayWorkerStatus,
} from './RelaySchema.ts';

export {
  RELAY_LATEST_DDL,
  RELAY_MESSAGE_DIRECTIONS,
  RELAY_MESSAGE_STATES,
  RELAY_SCHEMA_COMPONENT,
  RELAY_SCHEMA_VERSION,
  RELAY_WORKER_STATUSES,
  relayMessages,
  relayMessagesMysql,
  relayMessagesTable,
  relayWorkers,
  relayWorkersMysql,
  relayWorkersTable,
} from './RelaySchema.ts';
export type {
  RelayMessageDirection,
  RelayMessageRow,
  RelayMessageState,
  RelayWorkerRow,
  RelayWorkerStatus,
} from './RelaySchema.ts';
export type { RelayExclusiveHelperInfo } from '../../types/Collab.ts';

/** 跨中控点对点直发最大允许跳数硬上限（maxHops = 1，彻底防止乒乓死循环）。 */
export const RELAY_MAX_HOPS = 1;

/** 远端节点默认心跳租约有效期（毫秒）。 */
export const DEFAULT_LEASE_TTL_MS = 60_000;

/** 远端节点租约 TTL 最大允许上限（7 天毫秒数）。 */
export const MAX_LEASE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 收件箱单次拉取默认条数。 */
export const DEFAULT_INBOX_LIMIT = 50;

/** 收件箱单次拉取硬上限条数。 */
export const MAX_INBOX_LIMIT = 200;

/** 单条协同消息最大允许字符长度。 */
const MAX_RELAY_TEXT_CHARS = 64_000;

/** 单条协同消息最多允许附带的附件条数。 */
const MAX_ATTACHMENTS_PER_MSG = 32;

/** 节点能力标签数组最大条数。 */
const MAX_CAPABILITIES = 64;

/** 主键或短标识字段最大允许长度（兼容 MySQL VARCHAR(191)）。 */
const MAX_ID_LENGTH = 191;

/** 脱敏递归深度上限。 */
const MAX_SANITIZE_DEPTH = 12;

/** 飞书直通入站来源前缀（写入 fromWorker 供服务重启后无状态还原 chatId）。 */
const FEISHU_FROM_WORKER_PREFIX = 'feishu:';

/** 飞书直通回发上下文内存 LRU 缓存条目上限。 */
const MAX_FEISHU_REPLY_CONTEXT_ENTRIES = 1_000;

/** 校验正整数文本正则。 */
const POSITIVE_INT_TEXT_RE = /^[1-9]\d*$/u;

/** 校验非负整数文本正则。 */
const NON_NEGATIVE_INT_TEXT_RE = /^\d+$/u;

/** 校验 64 位 SHA-256 十六进制摘要正则。 */
const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;

/** 匹配行内 Bearer 凭证文本的正则（SEC-02 脱敏用）。 */
const BEARER_SECRET_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配裸露 sk-* 密钥文本的正则（SEC-02 脱敏用）。 */
const SK_SECRET_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 匹配明文文本或 KV 片段中敏感键值赋值的正则（保留键名，掩码值）。 */
const INLINE_KV_SECRET_RE = new RegExp(
  '(["\']?(?:password_scrypt|password_sha256|password|passwd|passphrase|api_key|apiKey|apikey|api_keys|apiKeys|'
    + 'app_secret|appSecret|access_token|accessToken|refresh_token|refreshToken|verification_token|verificationToken|'
    + 'encrypt_key|encryptKey|client_secret|clientSecret|private_key|privateKey|secret|token|authorization)'
    + '["\']?\\s*[:=]\\s*)(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

declare module 'cordis' {
  interface Context {
    relay: RelayService;  /** 远端机器人适配器与多中控协同服务 */
  }
  interface Events {
    'relay/worker-registered'(worker: RelayWorkerRecord): void;                /** 远端节点注册或刷新通知 */
    'relay/worker-stale'(worker: RelayWorkerRecord): void;                     /** 远端节点租约超时转 stale 通知 */
    'relay/message-enqueued'(message: RelayMessageRecord): void;               /** 入站协同消息入队通知 */
    'relay/message-replied'(message: RelayMessageRecord): void;                /** 协同消息回执完成通知 */
    'relay/message-closed'(message: RelayMessageRecord): void;                 /** 协同消息经 alsoCloseIds 或 stop 关单通知 */
    'relay/peer-sent'(message: RelayMessageRecord): void;                      /** 跨中控点对点直发通知 */
    'channel/send'(payload: RelayChannelSendPayload): void | Promise<void>;    /** 向右侧渠道回传消息事件 */
  }
}

/** 鉴权角色枚举（复用底座 SEC-01 角色体系：boss_admin / worker_relay / anonymous）。 */
export type RelayAuthRole = security.AuthRole;

/** relay 双令牌角色鉴权上下文（SEC-01）。 */
export interface RelayAuthContext extends security.AuthContext {
  readonly boundWorkerId?: string;    /** 若使用按节点绑定令牌，记录其绑定的 workerId */
}

/** 独占飞书前台机器人直通规则（第 1 级最高优先级）。 */
export interface RelayExclusiveBotRule {
  readonly bot: string;       /** 独占绑定的飞书前台机器人 ID */
  readonly helper: string;    /** 目标协同消费节点 workerId */
}

/** 按发送者 `open_id` 精确匹配指定机器人私聊免前缀直通规则（第 1.5 级优先级）。 */
export interface RelaySenderP2pDirectRule {
  readonly bot: string;       /** 目标飞书前台机器人 ID */
  readonly openId: string;    /** 目标发送者飞书 open_id */
  readonly helper: string;    /** 目标协同消费节点 workerId */
}

/** 配置输入形态的按发送者私聊直通规则（同时兼容 camelCase `openId` 与 YAML snake_case `open_id`）。 */
export interface RelaySenderP2pDirectRuleInput {
  readonly bot: string;         /** 目标飞书前台机器人 ID */
  readonly openId?: string;     /** 目标发送者飞书 open_id（camelCase） */
  readonly open_id?: string;    /** 目标发送者飞书 open_id（snake_case） */
  readonly helper: string;      /** 目标协同消费节点 workerId */
}

/** 外部助手前缀直通规则（第 2 级优先级，默认仅老板可用，可经配置开放给非老板）。 */
export interface RelayHelperRule {
  readonly name: string;                     /** 外部助手唯一名称（对应目标 workerId） */
  readonly title?: string;                   /** 可选展示名称 */
  readonly prefixes: readonly string[];      /** 触发直通的前缀列表（按长度降序匹配） */
  readonly caseInsensitive?: boolean;        /** 是否忽略英文前缀大小写（默认 true） */
  readonly description?: string;             /** 可选外部助手角色描述（如 Antigravity / agr） */
  readonly kind?: string;                    /** 可选外部助手类型标识（如 agr / claude） */
}

/** 仅老板私聊指定机器人免前缀直通规则（第 3 级优先级）。 */
export interface RelayOwnerP2pDirectRule {
  readonly bot: string;       /** 目标飞书前台机器人 ID */
  readonly helper: string;    /** 目标协同消费节点 workerId */
}

/** 仅老板在指定群聊发给指定机器人免前缀直通规则（第 4 级优先级）。 */
export interface RelayOwnerGroupDirectRule {
  readonly chatId?: string;     /** 目标飞书群聊 ID（camelCase） */
  readonly chat_id?: string;    /** 目标飞书群聊 ID（snake_case） */
  readonly bot: string;         /** 目标飞书前台机器人 ID */
  readonly helper: string;      /** 目标协同消费节点 workerId */
}

/** 飞书来源协同消息的附加只读上下文元数据（内存 LRU 持有并在重启后按 fromWorker 还原地址）。 */
export interface RelayFeishuMeta {
  readonly appId?: string;           /** 来源飞书应用 ID */
  readonly botId?: string;           /** 命中的飞书前台机器人 ID */
  readonly chatId: string;           /** 目标飞书聊天 ID */
  readonly chatType?: string;        /** 聊天场景类型（p2p / group） */
  readonly isOwner?: boolean;        /** 发送者是否命中老板身份（true=老板，false=外部成员） */
  readonly senderOpenId?: string;    /** 发送者飞书 open_id */
  readonly matchedRule?: string;     /** 本条消息命中的五级路由规则标识 */
}

/** relay 插件挂载配置参数（可通过 apply 参数或 config.yaml 的 relay 段配置）。 */
export interface RelayPluginConfig {
  readonly workerToken?: string;                                            /** 共享的外部 worker_relay Bearer 令牌 */
  readonly workerTokens?: Readonly<Record<string, string>>;                 /** 按 workerId 绑定的专用令牌映射表 */
  readonly defaultLeaseTtlMs?: number;                                      /** 默认节点心跳租约毫秒数（默认 60000） */
  readonly sweepIntervalMs?: number;                                        /** 可选后台定时扫尾间隔毫秒数（默认 0 关闭） */
  readonly exclusiveBots?: readonly RelayExclusiveBotRule[];                /** 独占机器人直通规则列表（camelCase） */
  readonly exclusive_bots?: readonly RelayExclusiveBotRule[];               /** 独占机器人直通规则列表（snake_case） */
  readonly senderP2pDirect?: readonly RelaySenderP2pDirectRuleInput[];      /** 按发送者 open_id 私聊直通（camelCase） */
  readonly sender_p2p_direct?: readonly RelaySenderP2pDirectRuleInput[];    /** 按发送者 open_id 私聊直通（snake_case） */
  readonly helpers?: readonly RelayHelperRule[];                            /** 外部助手前缀直通规则列表 */
  readonly nonOwnerPrefixRouting?: boolean;                                 /** 非老板可触发助手前缀（camelCase） */
  readonly non_owner_prefix_routing?: boolean;                              /** 非老板可触发助手前缀（snake_case） */
  readonly ownerP2pDirect?: readonly RelayOwnerP2pDirectRule[];             /** 老板私聊免前缀直通规则（camelCase） */
  readonly owner_p2p_direct?: readonly RelayOwnerP2pDirectRule[];           /** 老板私聊免前缀直通规则（snake_case） */
  readonly ownerGroupDirect?: readonly RelayOwnerGroupDirectRule[];         /** 老板群聊免前缀直通规则（camelCase） */
  readonly owner_group_direct?: readonly RelayOwnerGroupDirectRule[];       /** 老板群聊免前缀直通规则（snake_case） */
  readonly groupDirect?: readonly RelayOwnerGroupDirectRule[];              /** 指定群聊全员直通规则（camelCase） */
  readonly group_direct?: readonly RelayOwnerGroupDirectRule[];             /** 指定群聊全员直通规则（snake_case） */
  readonly feishuDirectWorker?: string;                                     /** 兜底飞书直通目标 workerId（camelCase） */
  readonly feishu_direct_worker?: string;                                   /** 兜底飞书直通目标 workerId（snake_case） */
  readonly feishuOwnerOnly?: boolean;                                       /** 兜底直通是否仅接管老板消息（camelCase） */
  readonly feishu_owner_only?: boolean;                                     /** 兜底直通是否仅接管老板消息（snake_case） */
  readonly feishuBotIds?: readonly string[];                                /** 兜底直通限定机器人 ID（camelCase） */
  readonly feishu_bot_ids?: readonly string[];                              /** 兜底直通限定机器人 ID（snake_case） */
  readonly feishuPlaceholder?: boolean | string;                            /** 是否在飞书直通转发时发送占位提示（自动撤回） */
  readonly feishu_placeholder?: boolean | string;                           /** 飞书直通占位提示配置（snake_case） */
}

/** 飞书聊天运行时 Relay 直通模式枚举（auto 走规则矩阵 / on 强制直通 / off 强制关闭仅走本地模型）。 */
export type FeishuRelayMode = 'auto' | 'on' | 'off';

/** `setFeishuRelayMode` 单对象入参（`#783`）。 */
export interface SetFeishuRelayModeInput {
  readonly appId?: string;           /** 可选飞书应用 ID */
  readonly chatId: string;           /** 飞书聊天 ID */
  readonly mode: FeishuRelayMode;    /** 目标切换模式（auto / on / off） */
  readonly directWorker?: string;    /** 可选在 mode='on' 时指定的默认直通目标 workerId */
}

/** `getFeishuRelayMode` 单对象入参（`#783`）。 */
export interface GetFeishuRelayModeInput {
  readonly appId?: string;     /** 可选飞书应用 ID */
  readonly chatId: string;     /** 飞书聊天 ID */
}

/** 飞书聊天运行时直通开关状态快照。 */
export interface FeishuRelayModeState {
  readonly mode: FeishuRelayMode;     /** 当前生效模式（auto / on / off） */
  readonly directWorker?: string;     /** 可选绑定的直通目标 workerId */
}

/** Web / HTTP 聊天入口 `@@` 外部 AI 直发单对象入参（`#783`）。 */
export interface DispatchWebMentionInput {
  readonly sessionId: string;                          /** 当前会话 ID */
  readonly text: string;                               /** 用户原始消息文本 */
  readonly bot?: string;                               /** 可选前台关联机器人 ID */
  readonly from?: string;                              /** 发送方标识 */
  readonly workspace?: string;                         /** 当前会话绑定工作区名称 */
  readonly model?: string;                             /** 可选模型覆盖标识 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选附件清单 */
  readonly owner?: SessionOwnerMeta;                   /** 可选服务端注入的新建会话只读归属信息 */
  readonly messageId?: string;                         /** 可选预分配 messages 表主键 ID */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID */
}

/** Web / HTTP 聊天入口 `relay.exclusive_bots` 独占机器人免前缀直发单对象入参（`#783`）。 */
export interface DispatchExclusiveWebBotInput {
  readonly sessionId: string;                          /** 当前桌面/Web 会话 ID */
  readonly text: string;                               /** 用户原始消息文本 */
  readonly bot: string;                                /** 目标前台机器人 ID（与 `exclusive_bots[].bot` 匹配） */
  readonly from?: string;                              /** 发送方标识 */
  readonly workspace?: string;                         /** 当前会话绑定工作区名称 */
  readonly model?: string;                             /** 可选模型覆盖标识 */
  readonly attachments?: readonly ChatAttachment[];    /** 可选附件清单 */
  readonly owner?: SessionOwnerMeta;                   /** 可选服务端注入的新建会话只读归属信息 */
  readonly messageId?: string;                         /** 可选预分配 messages 表主键 ID */
  readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID */
}

/** Web / HTTP 聊天入口 `@@` 外部 AI 直发回执摘要。 */
export interface DispatchWebMentionResult {
  readonly workerId: string;             /** 命中的目标外部 AI 节点 ID */
  readonly workerDisplayName: string;    /** 外部 AI 展示名 */
  readonly relayMessageId: number;       /** 写入 relay_messages 的主键 ID */
  readonly botMessageId: string;         /** 写入 bot_messages 的主键 ID */
  readonly ackText: string;              /** 即时回显提示文本 */
}

/** 经 SEC-03 与 SEC-05 校验后的附件元数据记录。 */
export interface RelayAttachmentRecord {
  readonly name: string;          /** 安全相对文件名（无 .. 与绝对路径） */
  readonly mimeType: string;      /** 归一化小写 MIME 类型 */
  readonly sizeBytes: number;     /** 字节大小（<= 32MB） */
  readonly sha256: string;        /** 64 位 SHA-256 十六进制摘要（未提供为空串） */
  readonly url?: string;          /** 可选经 SEC-05 校验的外部附件地址 */
  readonly localPath?: string;    /** 可选已落盘的本地附件绝对路径 */
}

/** 校验附件单对象入参（`#783`）。 */
export interface ValidateAttachmentInput {
  readonly name: string;              /** 附件文件名或相对路径（SEC-03 防目录穿越） */
  readonly mimeType: string;          /** 附件 MIME 类型（SEC-05 白名单校验） */
  readonly sizeBytes: number;         /** 附件字节长度（SEC-05 32MB 上限校验） */
  readonly sha256?: string;           /** 可选 SHA-256 十六进制摘要 */
  readonly contentBase64?: string;    /** 可选 Base64 附件正文（用于核对体积与落盘） */
  readonly dataBase64?: string;       /** 可选 Base64 附件正文别名（兼容桌面端载荷） */
  readonly url?: string;              /** 可选外部附件链接（SEC-05 外链校验） */
  readonly workspace?: string;        /** 可选授权工作区名（存在时额外校验 realpath 边界） */
}

/** 对外暴露的远端协同节点记录快照。 */
export interface RelayWorkerRecord {
  readonly workerId: string;                   /** 节点唯一 ID（如 WorkerA / WorkerB） */
  readonly displayName: string;                /** 节点展示名 */
  readonly endpoint: string;                   /** 节点回调端点地址（空串表示纯轮询） */
  readonly capabilities: readonly string[];    /** 节点声明的能力标签数组 */
  readonly status: RelayWorkerStatus;          /** 当前在线态（online | stale | offline） */
  readonly leaseTtlMs: number;                 /** 租约 TTL 毫秒数 */
  readonly lastHeartbeatAt: number;            /** 最近心跳毫秒时间戳 */
  readonly registeredAt: number;               /** 首次注册毫秒时间戳 */
  readonly updatedAt: number;                  /** 最近更新毫秒时间戳 */
}

/** 对外暴露的协同消息记录快照。 */
export interface RelayMessageRecord {
  readonly id: number;                                       /** 单调递增整数消息 ID */
  readonly direction: RelayMessageDirection;                 /** 消息流向（inbound | peer | outbound） */
  readonly fromWorker: string;                               /** 发送方节点或来源标识 */
  readonly toWorker: string;                                 /** 目标消费节点 ID */
  readonly sessionId: string | null;                         /** 关联会话 ID（可空） */
  readonly originSessionId: string | null;                   /** 跨机 Session Fork 源会话 ID（可空） */
  readonly forkFromNodeId: string | null;                    /** 跨机 Session Fork 锚点节点 ID（可空） */
  readonly taskId: string | null;                            /** 可选关联任务 ID（可空） */
  readonly hopCount: number;                                 /** 跨中控转发跳数（防乒乓计数） */
  readonly state: RelayMessageState;                         /** 状态（pending | replied | closed） */
  readonly text: string;                                     /** 经 SEC-02 脱敏的消息正文 */
  readonly replyText: string | null;                         /** 经 SEC-02 脱敏的回执正文（可空） */
  readonly attachments: readonly RelayAttachmentRecord[];    /** 校验通过的附件列表 */
  readonly createdAt: number;                                /** 入队毫秒时间戳 */
  readonly repliedAt: number | null;                         /** 回执或关闭毫秒时间戳（可空） */
  readonly feishuMeta?: RelayFeishuMeta;                     /** 可选飞书来源只读元数据（含机器人与老板身份） */
}

/** 向右侧渠道广播回传时的 `channel/send` 载荷。 */
export interface RelayChannelSendPayload {
  readonly source: 'relay';                                  /** 回传适配器来源标识 */
  readonly messageId: number;                                /** 关联协同消息 ID */
  readonly sessionId: string | null;                         /** 原会话 ID */
  readonly originSessionId: string | null;                   /** 源会话 ID */
  readonly forkFromNodeId: string | null;                    /** 分叉锚点 ID */
  readonly taskId: string | null;                            /** 关联任务 ID */
  readonly fromWorker: string;                               /** 交卷的远端节点 ID */
  readonly toWorker: string;                                 /** 原消息投递来源标识 */
  readonly text: string;                                     /** 经 SEC-02 脱敏的回执正文 */
  readonly attachments: readonly RelayAttachmentRecord[];    /** 回执附带的安全附件列表 */
  readonly channel?: string;                                 /** 可选目标回发渠道（如 feishu） */
  readonly appId?: string;                                   /** 可选目标飞书应用 ID（多应用防串号回发） */
  readonly chatId?: string;                                  /** 可选目标聊天 ID（供渠道原路回发） */
  readonly replyToMessageId?: string;                        /** 可选引用回复的原渠道消息 ID */
}

/** `registerWorker` 单对象入参（`#783`）。 */
export interface RegisterWorkerInput {
  readonly workerId: string;                    /** 节点唯一 ID（必填，如 WorkerA） */
  readonly displayName?: string;                /** 可选展示名（缺省等于 workerId） */
  readonly endpoint?: string;                   /** 可选回调地址（非空须过 SEC-05 校验） */
  readonly capabilities?: readonly string[];    /** 可选能力标签列表 */
  readonly leaseTtlMs?: number;                 /** 可选租约 TTL 毫秒数 */
  readonly status?: RelayWorkerStatus;          /** 可选初始状态（默认 online） */
  readonly nowMs?: number;                      /** 可选显式当前时间戳（测试确定性用） */
}

/** `heartbeat` 单对象入参（`#783`）。 */
export interface HeartbeatInput {
  readonly workerId: string;                    /** 待续租的节点唯一 ID（必填） */
  readonly status?: 'online' | 'offline';       /** 可选状态切换（默认续租回 online） */
  readonly leaseTtlMs?: number;                 /** 可选更新租约 TTL 毫秒数 */
  readonly capabilities?: readonly string[];    /** 可选更新能力标签列表 */
  readonly endpoint?: string;                   /** 可选更新回调地址（须过 SEC-05） */
  readonly nowMs?: number;                      /** 可选显式当前时间戳（测试确定性用） */
}

/** `listWorkers` 单对象入参（`#783`）。 */
export interface ListWorkersInput {
  readonly status?: RelayWorkerStatus;    /** 可选按在线态过滤 */
  readonly capability?: string;           /** 可选按能力标签过滤 */
  readonly nowMs?: number;                /** 可选判定过期的参照毫秒时间戳 */
  readonly autoSweep?: boolean;           /** 是否查询前自动执行过期租约扫尾（默认 true） */
}

/** `sweepExpiredLeases` 单对象入参（`#783`）。 */
export interface SweepLeasesInput {
  readonly nowMs?: number;  /** 可选判定过期的参照毫秒时间戳（默认 Date.now()） */
}

/** `sweepExpiredLeases` 扫尾结果快照。 */
export interface SweepLeasesResult {
  readonly sweptCount: number;                         /** 本次从 online 转为 stale 的节点数 */
  readonly staleWorkerIds: readonly string[];          /** 本次转 stale 的节点 ID 列表 */
  readonly workers: readonly RelayWorkerRecord[];      /** 转 stale 后的节点完整快照列表 */
}

/** `enqueueInbound` 单对象入参（`#783`）。 */
export interface EnqueueInboundInput {
  readonly toWorker: string;                                    /** 目标消费节点 ID（必填） */
  readonly fromWorker?: string;                                 /** 发送方来源标识（默认 system） */
  readonly text: string;                                        /** 消息正文（自动经 SEC-02 脱敏） */
  readonly direction?: 'inbound' | 'outbound';                  /** 消息流向（默认 inbound） */
  readonly sessionId?: string | null;                           /** 可选关联会话 ID */
  readonly originSessionId?: string | null;                     /** 可选源会话 ID */
  readonly forkFromNodeId?: string | null;                      /** 可选分叉锚点节点 ID */
  readonly taskId?: string | null;                              /** 可选关联任务 ID */
  readonly attachments?: readonly ValidateAttachmentInput[];    /** 可选附件清单（强制过 SEC-03/SEC-05） */
  readonly createdAt?: number;                                  /** 可选显式入队时间戳 */
}

/** `pollInbox` 单对象入参（`#783`）。 */
export interface PollInboxInput {
  readonly workerId?: string;                      /** 按目标消费节点 ID 过滤 */
  readonly state?: RelayMessageState | 'all';      /** 按状态过滤（默认 pending） */
  readonly direction?: RelayMessageDirection;      /** 可选按消息流向过滤 */
  readonly afterId?: number;                       /** 可选增量游标（仅返回 id > afterId 的消息） */
  readonly limit?: number;                         /** 最大返回条数（默认 50，上限 200） */
}

/** `pollInbox` 返回结果快照。 */
export interface PollInboxResult {
  readonly items: readonly RelayMessageRecord[];    /** 按 id 升序排列的协同消息列表 */
  readonly lastId: number;                          /** 本次结果或游标的最大消息 ID */
  readonly count: number;                           /** 返回消息条数 */
}

/** `replyMessage` 单对象入参（`#783`）。 */
export interface ReplyMessageInput {
  readonly id: number;                                          /** 目标回执消息主键 ID */
  readonly text: string;                                        /** 回执正文（自动经 SEC-02 脱敏） */
  readonly workerId?: string;                                   /** 可选回执者节点校验 ID */
  readonly alsoCloseIds?: readonly number[];                    /** 可选同批关闭的历史积压消息 ID 数组 */
  readonly attachments?: readonly ValidateAttachmentInput[];    /** 可选回执附件列表（SEC-03/SEC-05） */
  readonly closeNote?: string;                                  /** 可选连带关闭备注文本 */
  readonly followUp?: boolean;                                  /** 可选异步续发跟进标记（允许向已回执原消息追加跟进） */
}

/** `replyMessage` 回执结果快照。 */
export interface ReplyMessageResult {
  readonly message: RelayMessageRecord;                      /** 已更新为 replied 的主消息快照 */
  readonly closedIds: readonly number[];                     /** 本次经 alsoCloseIds 成功关单的消息 ID 列表 */
  readonly skippedIds: readonly number[];                    /** 已结单或不存在被幂等跳过的 ID 列表 */
  readonly attachments: readonly RelayAttachmentRecord[];    /** 本次校验通过的回执附件清单 */
}

/** `peerSend` 单对象入参（`#783`）。 */
export interface PeerSendInput {
  readonly fromWorker: string;                                  /** 发送方节点 ID（如 WorkerA） */
  readonly toWorker: string;                                    /** 接收方节点 ID（如 WorkerB） */
  readonly text: string;                                        /** 点对点消息正文（自动 SEC-02 脱敏） */
  readonly sessionId?: string | null;                           /** 可选当前会话 ID */
  readonly originSessionId?: string | null;                     /** 可选跨机 Session Fork 源会话 ID */
  readonly forkFromNodeId?: string | null;                      /** 可选跨机 Session Fork 锚点 turnNodeId */
  readonly taskId?: string | null;                              /** 可选关联任务 ID */
  readonly hopCount?: number;                                   /** 当前转发跳数（默认 0，>= 1 时硬拒防环） */
  readonly attachments?: readonly ValidateAttachmentInput[];    /** 可选附件列表（SEC-03/SEC-05） */
  readonly createdAt?: number;                                  /** 可选显式发送时间戳 */
}

/** 按主键查询单条协同消息入参（`#783`）。 */
export interface GetRelayMessageInput {
  readonly id: number;  /** 目标消息 ID */
}

/** 按主键查询单个协同节点入参（`#783`）。 */
export interface GetRelayWorkerInput {
  readonly workerId: string;  /** 目标节点 ID */
}

/** HTTP 请求角色鉴权入参（`#783`）。 */
export interface ResolveHttpAuthInput {
  readonly server: JimuHttpServer;     /** Fastify 服务实例 */
  readonly request: FastifyRequest;    /** 当前 HTTP 请求对象 */
}

/** 审批操作防越权校验入参（`#783`）。 */
export interface AssertCanApproveInput {
  readonly auth: RelayAuthContext | security.AuthContext;    /** 请求鉴权上下文 */
  readonly action?: string;                                  /** 可选动作描述（用于错误提示） */
}

/** 带 HTTP 状态码与结构化错误码的 relay 业务异常。 */
export class RelayError extends Error {
  readonly statusCode: number;    /** 建议返回的 HTTP 状态码 */
  readonly code: string;          /** 结构化业务错误码 */

  /**
   * 构造 relay 业务异常实例。
   * @param statusCode HTTP 响应状态码。
   * @param code 结构化业务错误码。
   * @param message 中文错误描述文本。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'RelayError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 合法节点状态集合。 */
const VALID_WORKER_STATUS_SET = new Set<string>(schema.RELAY_WORKER_STATUSES);

/** 合法消息流向集合。 */
const VALID_DIRECTION_SET = new Set<string>(schema.RELAY_MESSAGE_DIRECTIONS);

/** 合法消息状态集合。 */
const VALID_MESSAGE_STATE_SET = new Set<string>(schema.RELAY_MESSAGE_STATES);

/**
 * 恒定时间比对两个字符串，防止令牌校验时序侧信道泄露。
 * @param actual 请求携带令牌。
 * @param expected 预期配置令牌。
 * @returns 完全一致返回 true。
 */
function constantTimeEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * 读取 HTTP 请求头单值文本。
 * @param headerVal 原始请求头值。
 * @returns 单字符串或 undefined。
 */
function getSingleHeaderText(headerVal: string | string[] | undefined): string | undefined {
  if (typeof headerVal === 'string') return headerVal;
  if (Array.isArray(headerVal)) return headerVal[0];

  return undefined;
}

/**
 * 从 HTTP 请求头中提取承载令牌（兼容 Authorization Bearer、x-relay-worker-token 与 x-jimu-token）。
 * @param request Fastify 请求对象。
 * @returns 裁剪后的令牌字符串，不存在返回空串。
 */
function extractRequestToken(request: FastifyRequest): string {
  const authHeader = getSingleHeaderText(request.headers.authorization);
  if (authHeader !== undefined && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }

  const relayHeader = getSingleHeaderText(request.headers['x-relay-worker-token']);
  if (relayHeader !== undefined && relayHeader.trim().length > 0) return relayHeader.trim();

  const jimuHeader = getSingleHeaderText(request.headers['x-jimu-token']);
  if (jimuHeader !== undefined) return jimuHeader.trim();

  return '';
}

/**
 * 将任意运行时对象归一化为无环且不含原型污染键的纯 JSON 值（供 SEC-02 脱敏前处理）。
 * @param value 任意待序列化值。
 * @param seen 循环引用追踪集合。
 * @param depth 当前递归深度。
 * @returns 安全 JSON 兼容值。
 */
function normalizeSafeJsonValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;

  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;

    return String(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'symbol' || typeof value === 'function') return `[${typeof value}]`;
  if (depth >= MAX_SANITIZE_DEPTH) return '[MaxDepth]';
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return '[Unsupported]';
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => normalizeSafeJsonValue(entry, seen, depth + 1));
    }

    const sanitizedObj: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined || typeof entry === 'function') {
        continue;
      }
      sanitizedObj[key] = normalizeSafeJsonValue(entry, seen, depth + 1);
    }
    return sanitizedObj;
  } finally {
    seen.delete(value);
  }
}

/**
 * 清洗明文文本中的内联密钥赋值、Bearer 凭证与裸露 sk-* 密钥串（SEC-02）。
 * @param rawText 原始文本。
 * @returns 脱敏后文本。
 */
function maskPlainSecretText(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  let scrubbed = rawText.replace(BEARER_SECRET_RE, '$1 ***');
  scrubbed = scrubbed.replace(SK_SECRET_RE, '***');
  scrubbed = scrubbed.replace(
    INLINE_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === '***') return fullMatch;

        return `${prefix}"***"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === '***') return fullMatch;

        return `${prefix}'***'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === '***') {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}***`;
    },
  );
  return scrubbed;
}

/**
 * 递归清洗已经过 maskSecretKeys 处理的对象叶子字符串。
 * @param value 已结构化脱敏的对象。
 * @returns 双重脱敏后的安全值。
 */
function scrubMaskedStrings(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeRelayText(value);
  if (Array.isArray(value)) return value.map((entry) => scrubMaskedStrings(entry));
  if (value === null || typeof value !== 'object') return value;

  const cleanedRecord: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    cleanedRecord[key] = scrubMaskedStrings(entry);
  }
  return cleanedRecord;
}

/**
 * 对任意结构化值执行完整 SEC-02 脱敏（去环 + maskSecretKeys + 内联文本密钥清洗）。
 * @param value 原始对象值。
 * @returns 脱敏后的深拷贝值。
 */
export function sanitizeRelayValue(value: unknown): unknown {
  const safeNormalized = normalizeSafeJsonValue(value, new WeakSet<object>(), 0);
  const keyMasked = security.maskSecretKeys(safeNormalized);
  return scrubMaskedStrings(keyMasked);
}

/**
 * 对协同消息正文或回执文本执行 SEC-02 脱敏（JSON 文本先按结构化字段脱敏，再做行内密钥清洗）。
 * @param rawText 原始文本。
 * @returns 脱敏后的文本。
 */
export function sanitizeRelayText(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const masked = sanitizeRelayValue(parsed);
      return JSON.stringify(masked);
    } catch {
      //G 非合法 JSON 时退回常规文本模式脱敏。
    }
  }
  return maskPlainSecretText(rawText);
}

/**
 * 校验并规整必填节点或发送方标识字符串（禁控制字符、禁空串、限长 191）。
 * @param rawId 原始标识字符串。
 * @param fieldName 字段名（用于错误提示）。
 * @returns 裁剪后的合法标识。
 */
function parseRequiredIdentifier(rawId: unknown, fieldName: string): string {
  if (typeof rawId !== 'string') {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 必须为非空字符串`);
  }

  const trimmed = rawId.trim();
  if (trimmed.length === 0) {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 不能为空`);
  }
  if (trimmed.length > MAX_ID_LENGTH || /[\0\r\n]/u.test(trimmed)) {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 长度超出限制或包含非法控制字符`);
  }
  return trimmed;
}

/**
 * 校验必填消息正文（禁非字符串与纯空白）。
 * @param rawText 原始正文。
 * @param fieldName 字段名。
 * @returns 非空正文字符串。
 */
function parseRequiredRelayText(rawText: unknown, fieldName: string): string {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 必须为非空字符串`);
  }
  if (rawText.length > MAX_RELAY_TEXT_CHARS) {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 长度不能超过 ${String(MAX_RELAY_TEXT_CHARS)} 字符`);
  }
  return rawText;
}

/**
 * 校验并规整可选可空关联 ID（如 sessionId / originSessionId / forkFromNodeId / taskId）。
 * @param rawValue 外部入参。
 * @param fieldName 字段名。
 * @returns 非空裁剪字符串或 null。
 */
function parseOptionalNullableId(rawValue: unknown, fieldName: string): string | null {
  if (rawValue === undefined || rawValue === null) return null;

  if (typeof rawValue !== 'string') {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 必须为字符串或 null`);
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.length > MAX_ID_LENGTH || /[\0\r\n]/u.test(trimmed)) {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 长度超出限制或包含非法控制字符`);
  }
  return trimmed;
}

/**
 * 校验并去重节点能力标签数组。
 * @param rawCaps 原始能力列表。
 * @returns 归一化字符串数组。
 */
function normalizeCapabilities(rawCaps: unknown): string[] {
  if (rawCaps === undefined) return [];

  if (!Array.isArray(rawCaps)) {
    throw new RelayError(400, 'BAD_INPUT', 'capabilities 必须为字符串数组');
  }
  if (rawCaps.length > MAX_CAPABILITIES) {
    throw new RelayError(400, 'BAD_INPUT', `capabilities 最多允许 ${String(MAX_CAPABILITIES)} 项`);
  }

  const seenCaps = new Set<string>();
  const cleanCaps: string[] = [];
  for (const entry of rawCaps) {
    if (typeof entry !== 'string') {
      throw new RelayError(400, 'BAD_INPUT', 'capabilities 每项必须为字符串');
    }

    const trimmed = entry.trim();
    if (trimmed.length === 0 || seenCaps.has(trimmed)) {
      continue;
    }
    if (trimmed.length > 64) {
      throw new RelayError(400, 'BAD_INPUT', '单个 capability 长度不能超过 64 字符');
    }

    seenCaps.add(trimmed);
    cleanCaps.push(trimmed);
  }
  return cleanCaps;
}

/**
 * 校验并规整节点租约 TTL（正整数毫秒）。
 * @param rawTtl 原始 TTL。
 * @param fallback 默认 TTL。
 * @returns 合法正整数毫秒。
 */
function parseLeaseTtlMs(rawTtl: unknown, fallback: number): number {
  if (rawTtl === undefined) return fallback;

  if (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || !Number.isInteger(rawTtl) || rawTtl < 1) {
    throw new RelayError(400, 'BAD_INPUT', 'leaseTtlMs 必须为大于 0 的整数毫秒');
  }
  if (rawTtl > MAX_LEASE_TTL_MS) {
    throw new RelayError(400, 'BAD_INPUT', `leaseTtlMs 不能超过 ${String(MAX_LEASE_TTL_MS)} 毫秒`);
  }
  return rawTtl;
}

/**
 * 校验可选显式时间戳（测试确定性用，省略则取 Date.now()）。
 * @param rawMs 外部时间戳。
 * @param fieldName 字段名。
 * @returns 非负整数毫秒时间戳。
 */
function resolveTimestampMs(rawMs: unknown, fieldName: string): number {
  if (rawMs === undefined) return Date.now();

  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs) || rawMs < 0) {
    throw new RelayError(400, 'BAD_INPUT', `${fieldName} 必须为有效非负毫秒时间戳`);
  }
  return Math.floor(rawMs);
}

/**
 * 校验并规整节点回调端点 URL（允许空串表示纯轮询，非空强制走 SEC-05 外链校验）。
 * @param rawEndpoint 原始端点地址。
 * @returns 规范化 URL 或空串。
 */
function parseWorkerEndpoint(rawEndpoint: unknown): string {
  if (rawEndpoint === undefined || rawEndpoint === null) return '';

  if (typeof rawEndpoint !== 'string') {
    throw new RelayError(400, 'BAD_INPUT', 'endpoint 必须为字符串');
  }

  const trimmed = rawEndpoint.trim();
  if (trimmed.length === 0) return '';

  const validatedUrl = security.validateOutboundUrl(trimmed);
  return validatedUrl.toString();
}

/**
 * 校验节点状态枚举值。
 * @param rawStatus 原始状态字符串。
 * @param fallback 缺省值。
 * @returns 合法 RelayWorkerStatus。
 */
function parseWorkerStatus(rawStatus: unknown, fallback: RelayWorkerStatus): RelayWorkerStatus {
  if (rawStatus === undefined) return fallback;

  if (typeof rawStatus === 'string') {
    const clean = rawStatus.trim();
    if (VALID_WORKER_STATUS_SET.has(clean)) return clean as RelayWorkerStatus;
  }
  throw new RelayError(400, 'BAD_INPUT', `status 必须为以下之一：${schema.RELAY_WORKER_STATUSES.join(' | ')}`);
}

/**
 * 校验正整数消息 ID。
 * @param rawId 原始消息 ID。
 * @param fieldName 字段名。
 * @returns 正整数 ID。
 */
function parsePositiveMessageId(rawId: unknown, fieldName: string): number {
  if (typeof rawId === 'number') {
    if (!Number.isSafeInteger(rawId) || rawId < 1) {
      throw new RelayError(400, 'BAD_INPUT', `${fieldName} 必须为正整数`);
    }
    return rawId;
  }
  throw new RelayError(400, 'BAD_INPUT', `${fieldName} 必须为正整数`);
}

/**
 * 校验并去重 `alsoCloseIds` 批量关单 ID 数组。
 * @param rawIds 原始 ID 数组。
 * @param primaryId 主回执消息 ID（自动剔除，避免自关）。
 * @returns 去重后的正整数 ID 数组。
 */
function parseAlsoCloseIds(rawIds: unknown, primaryId: number): number[] {
  if (rawIds === undefined) return [];

  if (!Array.isArray(rawIds)) {
    throw new RelayError(400, 'BAD_INPUT', 'alsoCloseIds 必须为正整数数组');
  }
  if (rawIds.length > MAX_INBOX_LIMIT) {
    throw new RelayError(400, 'BAD_INPUT', `alsoCloseIds 单次最多允许关闭 ${String(MAX_INBOX_LIMIT)} 条`);
  }

  const seenIds = new Set<number>();
  const cleanIds: number[] = [];
  for (const rawEntry of rawIds) {
    const parsedId = parsePositiveMessageId(rawEntry, 'alsoCloseIds[]');
    if (parsedId === primaryId || seenIds.has(parsedId)) {
      continue;
    }
    seenIds.add(parsedId);
    cleanIds.push(parsedId);
  }
  return cleanIds;
}

/**
 * 校验附件安全相对文件名（SEC-03：拒绝 ..、空字节、盘符、反斜杠根与绝对路径）。
 * @param rawName 原始附件路径名。
 * @returns 归一化正斜杠安全相对路径。
 */
function parseSafeAttachmentName(rawName: unknown): string {
  if (typeof rawName !== 'string') {
    throw new security.SecurityError('SEC-03', 400, '附件名称必须为字符串');
  }

  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '附件名称不能为空或包含非法空字节');
  }
  if (checks.isAbsoluteOrDrivePath(trimmed) || path.isAbsolute(trimmed)) {
    throw new security.SecurityError('SEC-03', 403, `附件路径禁止使用绝对路径、反斜杠根或盘符：${trimmed}`);
  }

  const segments = trimmed.split(/[\\/]/u);
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new security.SecurityError('SEC-03', 403, `附件路径包含非法穿越段或空段：${trimmed}`);
    }
  }
  return segments.join('/');
}

/**
 * 安全反序列化数据库中的字符串数组 JSON 列。
 * @param rawJson JSON 文本。
 * @returns 字符串数组。
 */
function parseJsonStringArray(rawJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

/**
 * 安全反序列化数据库中的附件 JSON 数组列。
 * @param rawJson JSON 文本。
 * @returns 附件记录数组。
 */
function parseJsonAttachments(rawJson: string): RelayAttachmentRecord[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    const out: RelayAttachmentRecord[] = [];
    for (const entry of parsed) {
      if (!checks.isRecord(entry)) {
        continue;
      }
      if (typeof entry.name !== 'string' || typeof entry.mimeType !== 'string' || typeof entry.sizeBytes !== 'number') {
        continue;
      }

      let sha256 = '';
      if (typeof entry.sha256 === 'string') {
        sha256 = entry.sha256;
      }
      let url: string | undefined;
      if (typeof entry.url === 'string' && entry.url.length > 0) {
        url = entry.url;
      }
      let localPath: string | undefined;
      if (typeof entry.localPath === 'string' && entry.localPath.length > 0) {
        localPath = entry.localPath;
      }
      out.push({
        name: entry.name,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        sha256,
        ...(url !== undefined && { url }),
        ...(localPath !== undefined && { localPath }),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 将数据库 `RelayWorkerRow` 转换为对外强类型快照 `RelayWorkerRecord`。
 * @param row 数据库行记录。
 * @returns 协同节点快照。
 */
function toRelayWorkerRecord(row: RelayWorkerRow): RelayWorkerRecord {
  let status: RelayWorkerStatus = 'online';
  if (VALID_WORKER_STATUS_SET.has(row.status)) {
    status = row.status as RelayWorkerStatus;
  }

  return {
    workerId: row.workerId,
    displayName: row.displayName,
    endpoint: row.endpoint,
    capabilities: parseJsonStringArray(row.capabilities),
    status,
    leaseTtlMs: row.leaseTtlMs,
    lastHeartbeatAt: row.lastHeartbeatAt,
    registeredAt: row.registeredAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * 将数据库 `RelayMessageRow` 转换为对外强类型与二次脱敏快照 `RelayMessageRecord`。
 * @param row 数据库行记录。
 * @returns 脱敏协同消息快照。
 */
function toRelayMessageRecord(row: RelayMessageRow): RelayMessageRecord {
  let direction: RelayMessageDirection = 'inbound';
  if (VALID_DIRECTION_SET.has(row.direction)) {
    direction = row.direction as RelayMessageDirection;
  }

  let state: RelayMessageState = 'pending';
  if (VALID_MESSAGE_STATE_SET.has(row.state)) {
    state = row.state as RelayMessageState;
  }

  let safeReplyText: string | null = null;
  if (row.replyText !== null && row.replyText !== undefined) {
    safeReplyText = sanitizeRelayText(row.replyText);
  }

  return {
    id: row.id,
    direction,
    fromWorker: row.fromWorker,
    toWorker: row.toWorker,
    sessionId: row.sessionId ?? null,
    originSessionId: row.originSessionId ?? null,
    forkFromNodeId: row.forkFromNodeId ?? null,
    taskId: row.taskId ?? null,
    hopCount: row.hopCount,
    state,
    text: sanitizeRelayText(row.text),
    replyText: safeReplyText,
    attachments: parseJsonAttachments(row.attachments),
    createdAt: row.createdAt,
    repliedAt: row.repliedAt ?? null,
  };
}

/**
 * 判断异常是否可直接向 HTTP 客户端映射 4xx 响应，否则重抛由 Server.ts 处理。
 * @param error 捕获的异常对象。
 * @param reply Fastify 响应句柄。
 */
async function sendRouteErrorOrRethrow(error: unknown, reply: FastifyReply): Promise<void> {
  if (error instanceof security.SecurityError) {
    throw error;
  }
  if (error instanceof RelayError) {
    await reply.code(error.statusCode).send({
      ok: false,
      code: error.code,
      error: error.message,
    });
    return;
  }
  throw error;
}

/** 飞书直通消息内存回发上下文（供原路引用回复、占位撤回、会话镜像与防串号，重启后自动降级从 fromWorker 还原）。 */
interface FeishuReplyContext {
  readonly appId: string;                     /** 来源飞书应用 ID（可能为空串） */
  readonly botId: string;                     /** 命中的飞书前台机器人 ID */
  readonly chatId: string;                    /** 飞书聊天 ID */
  readonly chatType: string;                  /** 聊天类型（p2p / group） */
  readonly isOwner: boolean;                  /** 是否为老板本人发送 */
  readonly senderOpenId: string;              /** 发送者 open_id */
  readonly matchedRule: string;               /** 命中的路由规则标识 */
  readonly replyToMessageId?: string;         /** 可选引用回复的原飞书消息 ID */
  readonly sessionId?: string;                /** 可选关联 bot_sessions 会话 ID */
  readonly botMessageId?: string;             /** 可选镜像写入的 bot_messages 主键 ID */
  readonly placeholderMessageId?: string;     /** 可选等待撤回的飞书占位消息 ID */
}

/** 配置中外部助手的元信息描述符（供 `@@` 点名与名称解析使用）。 */
interface RelayHelperDescriptor {
  readonly name: string;                   /** 目标外部 AI workerId */
  readonly title: string;                  /** 可选展示名（如 主控节点 / 协作节点 A / 协作节点 B） */
  readonly prefixes: readonly string[];    /** 关联前缀列表 */
  readonly description?: string;           /** 可选外部助手角色描述 */
  readonly kind?: string;                  /** 可选外部助手类型标识 */
}

/** 归一化后的外部助手已编译前缀匹配条目（按前缀长度降序排列）。 */
interface CompiledHelperPrefix {
  readonly helperName: string;          /** 外部助手标识（目标 workerId） */
  readonly trimmedPrefix: string;       /** 去除首尾空白后的前缀文本 */
  readonly rawLength: number;           /** 原始配置前缀字符长度（次级排序用） */
  readonly caseInsensitive: boolean;    /** 是否忽略英文大小写 */
}

/** 归一化后的老板群聊免前缀直通规则。 */
interface NormalizedOwnerGroupRule {
  readonly chatId: string;    /** 目标群聊 ID */
  readonly bot: string;       /** 目标机器人 ID */
  readonly helper: string;    /** 目标协同节点 workerId */
}

/** 飞书直通五级路由命中结果。 */
interface FeishuRouteResolution {
  readonly targetWorker: string;        /** 命中的目标协同节点 workerId */
  readonly matchedRule: string;         /** 命中的路由级别名称 */
  readonly matchedPrefix?: string;      /** 若由前缀直通命中，记录触发前缀文本 */
  readonly isLegacyDirect: boolean;     /** 是否为第 5 级旧版 feishuDirectWorker 兜底 */
}

/** 归一化后的内部运行时配置结构。 */
interface NormalizedRelayConfig {
  readonly sharedWorkerToken: string;                                  /** 共享 worker_relay Bearer 令牌 */
  readonly workerTokenMap: ReadonlyMap<string, string>;                /** workerId → 专属令牌映射 */
  readonly defaultLeaseTtlMs: number;                                  /** 默认租约有效期毫秒数 */
  readonly sweepIntervalMs: number;                                    /** 后台定时扫尾间隔毫秒数 */
  readonly exclusiveBots: readonly RelayExclusiveBotRule[];            /** 第 1 级独占机器人直通规则 */
  readonly senderP2pDirect: readonly RelaySenderP2pDirectRule[];       /** 第 1.5 级按发送者 open_id 私聊直通规则 */
  readonly helpersMeta: readonly RelayHelperDescriptor[];              /** 外部助手元信息清单 */
  readonly compiledPrefixes: readonly CompiledHelperPrefix[];          /** 第 2 级按长度降序的助手前缀 */
  readonly nonOwnerPrefixRouting: boolean;                             /** 是否允许非老板触发第 2 级助手前缀（默认 false） */
  readonly ownerP2pDirect: readonly RelayOwnerP2pDirectRule[];         /** 第 3 级老板私聊直通规则 */
  readonly ownerGroupDirect: readonly NormalizedOwnerGroupRule[];      /** 第 4 级老板群聊直通规则 */
  readonly groupDirect: readonly NormalizedOwnerGroupRule[];           /** 第 4 级指定群聊全员直通规则 */
  readonly feishuDirectWorker: string;                                 /** 第 5 级兜底飞书直通 workerId */
  readonly feishuOwnerOnly: boolean;                                   /** 第 5 级是否仅接管老板消息 */
  readonly feishuBotIds: ReadonlySet<string>;                          /** 第 5 级限定机器人 ID 集合 */
  readonly feishuPlaceholder: boolean | string;                        /** 飞书直通占位提示配置 */
}

/** 匹配飞书正文前导附件标记、@提及与空白的正则（跳过群聊前置 @ 与图片/文件标记后匹配助手前缀）。 */
const LEADING_NOISE_RE = new RegExp(
  '^(?:\\s|\\[(?:图片[^\\]]*|表情包[^\\]]*|文件[^\\]]*|语音[^\\]]*|视频[^\\]]*'
    + '|合并转发消息|回复的消息已撤回|回复的消息未取到|引用的消息没取到[^\\]]*)\\]'
    + '|@"[^"]*"|@(?:[A-Za-z]:[\\\\/]|\\/)\\S*|@\\S+\\s+)*',
  'u',
);

/** 匹配飞书 `/relay on|off|auto|status [worker]` 控制指令正则。 */
const FEISHU_RELAY_CMD_RE = /^\/relay(?:\s+(on|off|auto|status)(?:\s+(\S+))?)?$/iu;

/** Web 聊天 `@@` 默认外援别名兜底映射（当 helpers 与已注册 workers 均未显式覆盖时启用）。 */
const DEFAULT_WEB_MENTION_ALIASES: ReadonlyArray<{
  readonly alias: string;          /** 点名别名 */
  readonly workerId: string;       /** 目标外部 AI workerId */
  readonly displayName: string;    /** 展示名称 */
}> = [
  { alias: 'agr', workerId: 'agr', displayName: 'AGR' },
  { alias: 'worker-a', workerId: 'WorkerA', displayName: 'WorkerA' },
  { alias: 'worker_a', workerId: 'WorkerA', displayName: 'WorkerA' },
  { alias: 'worker-b', workerId: 'WorkerB', displayName: 'WorkerB' },
  { alias: 'worker_b', workerId: 'WorkerB', displayName: 'WorkerB' },
  { alias: 'assistant', workerId: 'Assistant', displayName: 'Assistant' },
  { alias: 'helper', workerId: 'Helper', displayName: 'Helper' },
  { alias: 'claude', workerId: 'Claude', displayName: 'Claude' },
  { alias: 'codex', workerId: 'Codex', displayName: 'Codex' },
];

/** 常见外部助手核心别名词根映射（用于在已注册 workerId/displayName 中智能匹配通用协同节点）。 */
const WORKER_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['worker-a', 'worker_a', 'workera'],
  ['worker-b', 'worker_b', 'workerb'],
  ['assistant', 'helper'],
  ['claude'],
  ['codex'],
  ['agr'],
];

/**
 * 剥离入站正文开头的机器人 `@BotName` 提及（兼容无空格连写，如 `@BotName你好`）。
 * @param text 待处理消息正文。
 * @param extraBotLabels 可选当前应用的机器人名称或 `@` 标签列表。
 * @returns 剥离机器人前导提及后的文本。
 */
function stripLeadingBotLabels(text: string, extraBotLabels?: readonly string[]): string {
  let result = text.trimStart();
  if (extraBotLabels === undefined || extraBotLabels.length === 0) return result;

  let changed = true;
  while (changed) {
    changed = false;
    const lowerResult = result.toLowerCase();
    for (const label of extraBotLabels) {
      const cleanLabel = label.trim();
      if (cleanLabel.length === 0) {
        continue;
      }
      let prefixed = cleanLabel;
      if (!cleanLabel.startsWith('@')) {
        prefixed = `@${cleanLabel}`;
      }
      if (lowerResult.startsWith(prefixed.toLowerCase())) {
        result = result.slice(prefixed.length).trimStart();
        changed = true;
        break;
      }
    }
  }
  return result;
}

/**
 * 跳过前导附件标记、@提及、机器人名提及和配对【回复的消息：…】引用块，返回用于次级前缀匹配的纯正文副本。
 * @param text 原始消息文本。
 * @param extraBotLabels 可选需要无条件剥离的前导 `@机器人名` 标签。
 * @returns 剥离前导噪声后的文本。
 */
function stripLeadingFeishuNoise(text: string, extraBotLabels?: readonly string[]): string {
  const afterBot = stripLeadingBotLabels(text, extraBotLabels);
  const withoutMarks = stripLeadingBotLabels(afterBot.replace(LEADING_NOISE_RE, ''), extraBotLabels);
  if (!withoutMarks.startsWith('【回复的消息：') && !withoutMarks.startsWith('【回复的消息未取到】')) {
    return withoutMarks;
  }

  let depth = 0;
  for (let index = 0; index < withoutMarks.length; index += 1) {
    const ch = withoutMarks[index];
    if (ch === '【') {
      depth += 1;
    }
    if (ch === '】') {
      depth -= 1;
    }
    if (depth !== 0) {
      continue;
    }

    const tail = withoutMarks.slice(index + 1).replace(LEADING_NOISE_RE, '');
    return stripLeadingBotLabels(tail, extraBotLabels);
  }
  return withoutMarks;
}

/**
 * 判断正文开头是否命中单个已编译前缀（中文结尾前缀免空格分词，英文前缀要求非单词字符或汉字边界）。
 * @param params 包含待匹配正文与已编译前缀规则的单对象入参。
 * @returns 命中返回 true。
 */
function matchesCompiledPrefix(params: {
  readonly said: string;                  /** 待匹配正文文本 */
  readonly rule: CompiledHelperPrefix;    /** 单个已编译前缀规则 */
}): boolean {
  const { said, rule } = params;
  if (said.length < rule.trimmedPrefix.length) return false;

  const headSlice = said.slice(0, rule.trimmedPrefix.length);
  if (rule.caseInsensitive && headSlice.toLowerCase() !== rule.trimmedPrefix.toLowerCase()) {
    return false;
  }
  if (!rule.caseInsensitive && headSlice !== rule.trimmedPrefix) return false;
  if (/\p{Script=Han}$/u.test(rule.trimmedPrefix)) return true;

  const nextChar = said.charAt(rule.trimmedPrefix.length);
  if (nextChar === '' || /\p{Script=Han}/u.test(nextChar)) return true;

  return !/[\p{L}\p{N}_]/u.test(nextChar);
}

/** 前缀规则命中结果（包含命中的外部助手 ID 与触发前缀文本）。 */
interface MatchedHelperPrefixResult {
  readonly helperName: string;       /** 命中的外部助手 workerId */
  readonly matchedPrefix: string;    /** 实际触发匹配的前缀文本 */
}

/**
 * 按前缀长度降序匹配助手前缀列表（优先直匹配原文开头，未命中时再剥离前导 @提及/引用/机器人名噪声复核）。
 * @param params 包含已排序前缀表、消息正文与可选机器人 `@` 标签的单对象入参。
 * @returns 命中的 `{ helperName, matchedPrefix }`，未命中返回 undefined。
 */
function matchHelperPrefixRule(params: {
  readonly compiledPrefixes: readonly CompiledHelperPrefix[];    /** 按长度降序排列的前缀表 */
  readonly text: string;                                         /** 入站文本正文 */
  readonly extraBotLabels?: readonly string[];                   /** 可选需要剥离的前导机器人提及标签 */
}): MatchedHelperPrefixResult | undefined {
  if (params.compiledPrefixes.length === 0) return undefined;

  const trimmedStart = params.text.trimStart();
  for (const rule of params.compiledPrefixes) {
    if (matchesCompiledPrefix({ said: trimmedStart, rule })) {
      return {
        helperName: rule.helperName,
        matchedPrefix: rule.trimmedPrefix,
      };
    }
  }

  const stripped = stripLeadingFeishuNoise(params.text, params.extraBotLabels).trimStart();
  if (stripped.length === 0 || stripped === trimmedStart) return undefined;

  for (const rule of params.compiledPrefixes) {
    if (matchesCompiledPrefix({ said: stripped, rule })) {
      return {
        helperName: rule.helperName,
        matchedPrefix: rule.trimmedPrefix,
      };
    }
  }
  return undefined;
}

/**
 * 从 `feishu:<appId>:<chatId>` 或 `feishu:<chatId>` 格式的 `fromWorker` 中还原飞书寻址信息。
 * @param fromWorker 持久化记录的 `fromWorker` 字段。
 * @returns 还原出的 `{ appId?, chatId }`；非飞书来源返回 undefined。
 */
function parseFeishuFromWorker(
  fromWorker: string,
): { readonly appId?: string; readonly chatId: string } | undefined {
  if (!fromWorker.startsWith(FEISHU_FROM_WORKER_PREFIX)) return undefined;

  const rest = fromWorker.slice(FEISHU_FROM_WORKER_PREFIX.length).trim();
  if (rest.length === 0) return undefined;

  const colonIdx = rest.indexOf(':');
  if (colonIdx > 0) {
    const appId = rest.slice(0, colonIdx).trim();
    const chatId = rest.slice(colonIdx + 1).trim();
    if (chatId.length === 0) return undefined;
    if (appId.length > 0) return { appId, chatId };

    return { chatId };
  }
  if (colonIdx === 0) {
    const chatId = rest.slice(1).trim();
    if (chatId.length === 0) return undefined;

    return { chatId };
  }
  return { chatId: rest };
}

/**
 * 解析 `{ bot, helper }` 规则列表（供 `exclusive_bots` 与 `owner_p2p_direct` 复用）。
 * @param rawRules 原始配置数组。
 * @returns 归一化规则数组。
 */
function parseBotHelperRuleList(rawRules: unknown): Array<{ readonly bot: string; readonly helper: string }> {
  if (!Array.isArray(rawRules)) return [];

  const parsed: Array<{ readonly bot: string; readonly helper: string }> = [];
  for (const entry of rawRules) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    let bot = '';
    if (typeof entry.bot === 'string') {
      bot = entry.bot.trim();
    }
    let helper = '';
    if (typeof entry.helper === 'string') {
      helper = entry.helper.trim();
    }
    if (bot.length > 0 && helper.length > 0) {
      parsed.push({ bot, helper });
    }
  }
  return parsed;
}

/**
 * 解析 `sender_p2p_direct` 规则列表（支持 `openId` 与 `open_id` 双命名）。
 * @param rawRules 原始配置数组。
 * @returns 归一化按发送者私聊直通规则数组。
 */
function parseSenderP2pDirectList(rawRules: unknown): RelaySenderP2pDirectRule[] {
  if (!Array.isArray(rawRules)) return [];

  const parsed: RelaySenderP2pDirectRule[] = [];
  for (const entry of rawRules) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    const rawOpenId = entry.openId ?? entry.open_id;
    let openId = '';
    if (typeof rawOpenId === 'string') {
      openId = rawOpenId.trim();
    }
    let bot = '';
    if (typeof entry.bot === 'string') {
      bot = entry.bot.trim();
    }
    let helper = '';
    if (typeof entry.helper === 'string') {
      helper = entry.helper.trim();
    }
    if (openId.length > 0 && bot.length > 0 && helper.length > 0) {
      parsed.push({ bot, openId, helper });
    }
  }
  return parsed;
}

/**
 * 解析 `owner_group_direct` 规则列表（支持 `chatId` 与 `chat_id` 双命名）。
 * @param rawRules 原始配置数组。
 * @returns 归一化群聊直通规则数组。
 */
function parseOwnerGroupDirectList(rawRules: unknown): NormalizedOwnerGroupRule[] {
  if (!Array.isArray(rawRules)) return [];

  const parsed: NormalizedOwnerGroupRule[] = [];
  for (const entry of rawRules) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    const rawChatId = entry.chatId ?? entry.chat_id;
    let chatId = '';
    if (typeof rawChatId === 'string') {
      chatId = rawChatId.trim();
    }
    let bot = '';
    if (typeof entry.bot === 'string') {
      bot = entry.bot.trim();
    }
    let helper = '';
    if (typeof entry.helper === 'string') {
      helper = entry.helper.trim();
    }
    if (chatId.length > 0 && bot.length > 0 && helper.length > 0) {
      parsed.push({ chatId, bot, helper });
    }
  }
  return parsed;
}

/**
 * 解析配置中外部助手的基础元信息清单（含 name / title / trimmed prefixes，供 `@@` 点名路由复用）。
 * @param rawHelpers 原始 `helpers` 配置数组。
 * @returns 助手元信息描述符数组。
 */
function parseHelperDescriptors(rawHelpers: unknown): RelayHelperDescriptor[] {
  if (!Array.isArray(rawHelpers)) return [];

  const descriptors: RelayHelperDescriptor[] = [];
  for (const entry of rawHelpers) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    let name = '';
    if (typeof entry.name === 'string') {
      name = entry.name.trim();
    }
    if (name.length === 0) {
      continue;
    }
    let title = name;
    if (typeof entry.title === 'string' && entry.title.trim().length > 0) {
      title = entry.title.trim();
    }
    const prefixes: string[] = [];
    if (Array.isArray(entry.prefixes)) {
      for (const rawPrefix of entry.prefixes) {
        if (typeof rawPrefix === 'string' && rawPrefix.trim().length > 0) {
          prefixes.push(rawPrefix.trim());
        }
      }
    }
    let description: string | undefined;
    if (typeof entry.description === 'string' && entry.description.trim().length > 0) {
      description = entry.description.trim();
    }
    let kind: string | undefined;
    if (typeof entry.kind === 'string' && entry.kind.trim().length > 0) {
      kind = entry.kind.trim();
    }
    descriptors.push({ name, title, prefixes, description, kind });
  }
  return descriptors;
}

/**
 * 解析 `helpers` 前缀路由列表并按前缀长度降序编译为扁平匹配表。
 * @param rawHelpers 原始 `helpers` 配置数组。
 * @returns 排序后的已编译前缀列表。
 */
function parseCompiledHelperPrefixes(rawHelpers: unknown): CompiledHelperPrefix[] {
  if (!Array.isArray(rawHelpers)) return [];

  const compiled: CompiledHelperPrefix[] = [];
  for (const entry of rawHelpers) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    let helperName = '';
    if (typeof entry.name === 'string') {
      helperName = entry.name.trim();
    }
    if (helperName.length === 0 || !Array.isArray(entry.prefixes)) {
      continue;
    }

    let caseInsensitive = true;
    const rawCase = entry.caseInsensitive ?? entry.case_insensitive;
    if (typeof rawCase === 'boolean') {
      caseInsensitive = rawCase;
    }

    for (const rawPrefix of entry.prefixes) {
      if (typeof rawPrefix !== 'string') {
        continue;
      }
      const trimmedPrefix = rawPrefix.trim();
      if (trimmedPrefix.length === 0) {
        continue;
      }
      compiled.push({
        helperName,
        trimmedPrefix,
        rawLength: rawPrefix.length,
        caseInsensitive,
      });
    }
  }

  //M 严格按有效前缀长度降序排列（同长度保留原始长度更长者及配置先后顺序），防止短前缀截胡长前缀。
  compiled.sort((left, right) => {
    if (right.trimmedPrefix.length !== left.trimmedPrefix.length) {
      return right.trimmedPrefix.length - left.trimmedPrefix.length;
    }
    return right.rawLength - left.rawLength;
  });
  return compiled;
}

/**
 * 解析并校验 relay 插件配置（含双令牌隔离检查：严禁 workerToken 与 boss_admin server.token 相同）。
 * @param rawConfig 合并后的插件配置对象。
 * @param adminServerToken 主服务配置的 boss_admin 固定令牌。
 * @returns 归一化配置对象。
 */
function parseRelayRuntimeConfig(rawConfig: Record<string, unknown>, adminServerToken: string): NormalizedRelayConfig {
  let sharedWorkerToken = '';
  const rawShared = rawConfig.workerToken ?? rawConfig.worker_token;
  if (typeof rawShared === 'string') {
    sharedWorkerToken = rawShared.trim();
  }

  const workerTokenMap = new Map<string, string>();
  const rawTokenMap = rawConfig.workerTokens ?? rawConfig.worker_tokens;
  if (checks.isRecord(rawTokenMap)) {
    for (const [workerKey, tokenVal] of Object.entries(rawTokenMap)) {
      const cleanWorkerId = workerKey.trim();
      if (cleanWorkerId.length === 0 || checks.RESERVED_PROTO_KEYS.has(cleanWorkerId)) {
        continue;
      }
      if (typeof tokenVal === 'string' && tokenVal.trim().length > 0) {
        workerTokenMap.set(cleanWorkerId, tokenVal.trim());
      }
    }
  }

  //G SEC-01 双令牌硬隔离：worker_relay 令牌绝不允许与主服务 boss_admin 令牌重合。
  const cleanAdminToken = adminServerToken.trim();
  if (cleanAdminToken.length > 0) {
    if (sharedWorkerToken.length > 0 && constantTimeEqual(sharedWorkerToken, cleanAdminToken)) {
      throw new security.SecurityError(
        'SEC-01',
        400,
        'worker_relay 令牌严禁与 boss_admin 主服务 server.token 相同，必须独立配置双令牌',
      );
    }
    for (const [workerKey, workerTok] of workerTokenMap.entries()) {
      if (constantTimeEqual(workerTok, cleanAdminToken)) {
        throw new security.SecurityError(
          'SEC-01',
          400,
          `节点 ${workerKey} 的 worker_relay 令牌严禁与 boss_admin 主服务 server.token 相同`,
        );
      }
    }
  }

  const rawDefaultTtl = rawConfig.defaultLeaseTtlMs ?? rawConfig.default_lease_ttl_ms;
  const defaultLeaseTtlMs = parseLeaseTtlMs(rawDefaultTtl, DEFAULT_LEASE_TTL_MS);

  let sweepIntervalMs = 0;
  const rawSweep = rawConfig.sweepIntervalMs ?? rawConfig.sweep_interval_ms;
  if (typeof rawSweep === 'number' && Number.isFinite(rawSweep) && rawSweep > 0) {
    sweepIntervalMs = Math.floor(rawSweep);
  }

  const exclusiveBots = parseBotHelperRuleList(rawConfig.exclusiveBots ?? rawConfig.exclusive_bots);
  const senderP2pDirect = parseSenderP2pDirectList(rawConfig.senderP2pDirect ?? rawConfig.sender_p2p_direct);
  const helpersMeta = parseHelperDescriptors(rawConfig.helpers);
  const compiledPrefixes = parseCompiledHelperPrefixes(rawConfig.helpers);
  let nonOwnerPrefixRouting = false;
  const rawNonOwnerPrefix = rawConfig.nonOwnerPrefixRouting ?? rawConfig.non_owner_prefix_routing;
  if (typeof rawNonOwnerPrefix === 'boolean') {
    nonOwnerPrefixRouting = rawNonOwnerPrefix;
  }
  const ownerP2pDirect = parseBotHelperRuleList(rawConfig.ownerP2pDirect ?? rawConfig.owner_p2p_direct);
  const ownerGroupDirect = parseOwnerGroupDirectList(rawConfig.ownerGroupDirect ?? rawConfig.owner_group_direct);
  const groupDirect = parseOwnerGroupDirectList(rawConfig.groupDirect ?? rawConfig.group_direct);

  let feishuDirectWorker = '';
  const rawFeishuDirect = rawConfig.feishuDirectWorker ?? rawConfig.feishu_direct_worker;
  if (typeof rawFeishuDirect === 'string') {
    feishuDirectWorker = rawFeishuDirect.trim();
  }

  let feishuOwnerOnly = true;
  const rawFeishuOwnerOnly = rawConfig.feishuOwnerOnly ?? rawConfig.feishu_owner_only;
  if (typeof rawFeishuOwnerOnly === 'boolean') {
    feishuOwnerOnly = rawFeishuOwnerOnly;
  }

  const feishuBotIds = new Set<string>();
  const rawFeishuBotIds = rawConfig.feishuBotIds ?? rawConfig.feishu_bot_ids;
  if (Array.isArray(rawFeishuBotIds)) {
    for (const rawBotId of rawFeishuBotIds) {
      if (typeof rawBotId === 'string' && rawBotId.trim().length > 0) {
        feishuBotIds.add(rawBotId.trim());
      }
    }
  }

  let feishuPlaceholder: boolean | string = false;
  const rawPlaceholder = rawConfig.feishuPlaceholder ?? rawConfig.feishu_placeholder;
  if (typeof rawPlaceholder === 'boolean') {
    feishuPlaceholder = rawPlaceholder;
  }
  if (typeof rawPlaceholder === 'string' && rawPlaceholder.trim().length > 0) {
    feishuPlaceholder = rawPlaceholder.trim();
  }

  return {
    sharedWorkerToken,
    workerTokenMap,
    defaultLeaseTtlMs,
    sweepIntervalMs,
    exclusiveBots,
    senderP2pDirect,
    helpersMeta,
    compiledPrefixes,
    nonOwnerPrefixRouting,
    ownerP2pDirect,
    ownerGroupDirect,
    groupDirect,
    feishuDirectWorker,
    feishuOwnerOnly,
    feishuBotIds,
    feishuPlaceholder,
  };
}

/**
 * 安全读取 `ctx.resources` 的强类型配置快照，避免未引入骨架类时产生不安全的 `any` 访问。
 * @param resourcesService Cordis 上下文挂载的 resources 服务对象。
 * @returns 已校验的 `JimuConfig` 快照或 undefined。
 */
function readResourcesConfigSnapshot(resourcesService: unknown): checks.JimuConfig | undefined {
  if (!checks.isRecord(resourcesService)) return undefined;
  if (!checks.isRecord(resourcesService.config)) return undefined;

  return resourcesService.config as unknown as checks.JimuConfig;
}

/**
 * 安全调用 `ctx.resources.getRuntimeDir(subDir)`，获取并按需创建数据目录下的安全运行时子目录。
 * @param resourcesService Cordis 上下文挂载的 resources 服务对象。
 * @param subDir 相对数据根目录的安全子目录路径。
 * @returns 已创建的绝对路径；不可用时返回 undefined。
 */
function resolveResourcesRuntimeDir(resourcesService: unknown, subDir: string): string | undefined {
  if (!checks.isRecord(resourcesService)) return undefined;

  const getRuntimeDir = resourcesService.getRuntimeDir;
  if (typeof getRuntimeDir !== 'function') return undefined;

  const result: unknown = (getRuntimeDir as (dir: string) => unknown).call(resourcesService, subDir);
  if (typeof result === 'string' && result.trim().length > 0) return result;

  return undefined;
}

/**
 * 将飞书成员目录名严格净化为 `[A-Za-z0-9_-]` 安全单段目录名（满足 SEC-03 防路径穿越红线）。
 * @param rawSegment 原始节点或成员目录名。
 * @returns 仅含安全字符的非空目录段名。
 */
function sanitizeFeishuPersonFolderSegment(rawSegment: string): string {
  const replaced = rawSegment.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
  if (replaced.length > 0) return replaced.slice(0, 64);

  return 'worker';
}

/**
 * 为未配置 `sender_p2p_direct` 的飞书外部访客构造 SEC-03 安全单段目录名 `guest_<safeOpenId>`。
 * @param senderOpenId 发送者飞书 open_id。
 * @returns 安全访客目录段名。
 */
function formatFeishuGuestFolderSegment(senderOpenId: string): string {
  const cleaned = senderOpenId.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
  if (cleaned.length > 0) return `guest_${cleaned.slice(0, 48)}`;

  return 'guest_unknown';
}

/**
 * 将毫秒时间戳格式化为本地日期（`YYYY-MM-DD`）与时分秒（`HH:mm:ss`）。
 * @param timestampMs 毫秒时间戳。
 * @returns 格式化后的本地日期与时间字符串。
 */
function formatLocalDateStamp(timestampMs: number): { readonly dateStr: string; readonly timeStr: string } {
  const dt = new Date(timestampMs);
  const pad2 = (num: number): string => String(num).padStart(2, '0');
  const dateStr = `${String(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const timeStr = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
  return { dateStr, timeStr };
}

/**
 * 判断插件构造入参是否源自 `config.yaml` 的 `plugins[].config`，以便在 `config/reloaded` 时同步刷新配置。
 * @param ctx Cordis 上下文句柄。
 * @param rawConfig 插件构造时传入的配置对象。
 * @returns 源自 resources.config.plugins 时返回 true。
 */
function isConfigFromResourcesPlugins(ctx: cordis.Context, rawConfig: unknown): boolean {
  if (rawConfig === undefined) return true;

  const configSnapshot = readResourcesConfigSnapshot(ctx.resources);
  const pluginEntries = configSnapshot?.plugins;
  if (pluginEntries === undefined) return false;

  for (const entry of pluginEntries) {
    if (entry.name !== 'relay' && entry.name !== 'collab') {
      continue;
    }
    if (entry.config === rawConfig) return true;
    if (checks.isRecord(entry.config.relay) && entry.config.relay === rawConfig) return true;
  }
  return false;
}

/** 协同消息回写 bots 会话表时的定位句柄。 */
interface RelayBotSessionLink {
  readonly sessionId: string;       /** 所属会话 ID */
  readonly botMessageId: string;    /** 镜像 bot_messages 主键 ID */
}

/**
 * 远端机器人适配器与多中控协同服务（Cordis Service: relay）。
 * 严格遵循右侧消费者定位，不触碰 `channel/before-receive`。
 */
export class RelayService extends cordis.Service {
  private readonly rawPluginConfig: unknown;                                       /** 插件配置对象 */
  private readonly configFromYamlPlugins: boolean;                                 /** 是否源自 resources */
  private runtimeConfig: NormalizedRelayConfig;                                    /** 当前生效配置 */
  private nextMessageId = 1;                                                       /** 单调递增消息主键 */
  private readonly writeQueue = new sessionHelpers.SerialKeyQueue();               /** 写入串行队列锁 */
  private readonly feishuReplyMap = new Map<number, FeishuReplyContext>();         /** 飞书回发 LRU */
  private readonly feishuModeByChat = new Map<string, FeishuRelayModeState>();     /** 飞书直通开关 */
  private readonly relayBotMessageMap = new Map<number, RelayBotSessionLink>();    /** 会话回写索引 */
  private readonly workerDisplayNameCache = new Map<string, string>();             /** 已注册节点展示名缓存 */
  private sweepTimer: ReturnType<typeof setInterval> | undefined;                  /** 租约巡检定时器 */
  private initialized = false;                                                     /** 初始化完成标志 */
  private toolsRegistered = false;                                                 /** 工具注册标志 */
  private disposed = false;                                                        /** 服务卸载标志 */

  /**
   * 构造 Relay 服务实例：挂载 http/register 路由、channel/after-receive 飞书直通与 config/reloaded 热刷新钩子。
   * 严禁在此注册任何 `channel/before-receive` 监听。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'relay');
    this.rawPluginConfig = rawConfig;
    this.configFromYamlPlugins = isConfigFromResourcesPlugins(ctx, rawConfig);
    this.runtimeConfig = this.buildRuntimeConfig();

    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    //M 严守右侧消费者铁律：仅监听 channel/after-receive，绝不触碰 channel/before-receive。
    ctx.on('channel/after-receive', (rawEvent: unknown) => this.handleFeishuAfterReceive(rawEvent));
    ctx.on('ready', (argv?: unknown) => {
      if (!Array.isArray(argv)) return;

      void this.compensateUnmirroredReplies();
    });
    ctx.on('config/reloaded', () => {
      this.runtimeConfig = this.buildRuntimeConfig();
    });
    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 初始化 relay 数据库表结构版本（严守 `#762`）、恢复消息自增序列起点、注册工具并按需启动租约扫描。
   */
  async init(): Promise<void> {
    if (this.initialized) return;

    await this.ctx.db.ensureSchemaVersion(
      schema.RELAY_SCHEMA_COMPONENT,
      schema.RELAY_SCHEMA_VERSION,
      async () => {
        await this.ctx.db.executeDdl(schema.RELAY_LATEST_DDL);
      },
      async () => {
        const hasWorkers = await this.ctx.db.tableExists(schema.relayWorkersTable.tableName);
        if (hasWorkers) return true;

        return this.ctx.db.tableExists(schema.relayMessagesTable.tableName);
      },
    );

    //M 重启恢复：从 relay_messages 读取当前最大 id，确保重启后序列号单调递增不冲突。
    const latestMessages = await this.ctx.db.findMany(schema.relayMessagesTable, {
      orderBy: 'id',
      orderDir: 'desc',
      limit: 1,
    });
    const maxStoredId = latestMessages[0]?.id ?? 0;
    if (Number.isSafeInteger(maxStoredId) && maxStoredId >= this.nextMessageId) {
      this.nextMessageId = maxStoredId + 1;
    }

    //M 预热已注册外部节点展示名缓存，供 GET /api/bots 同步返回 exclusiveHelper 接管信息。
    const existingWorkers = await this.ctx.db.findMany(schema.relayWorkersTable, {
      limit: 200,
    });
    for (const workerRow of existingWorkers) {
      const cleanId = workerRow.workerId.trim();
      const cleanName = workerRow.displayName.trim();
      if (cleanId.length > 0 && cleanName.length > 0) {
        this.workerDisplayNameCache.set(cleanId, cleanName);
      }
    }

    this.registerTools();
    this.startSweepTimerIfConfigured();
    this.initialized = true;
  }

  /**
   * 启动 `ready` 补偿：按会话去重扫描最近 200 条已 `replied` 但因崩溃尚未镜像回写到 bots 会话的协同回执并幂等补写。
   */
  private async compensateUnmirroredReplies(): Promise<void> {
    if (this.disposed || !this.initialized) return;

    const botsSvc = this.ctx.get('bots');
    if (botsSvc === undefined) return;

    try {
      const repliedRows = await this.ctx.db.findMany(schema.relayMessagesTable, {
        where: { state: 'replied' },
        orderBy: 'id',
        orderDir: 'desc',
        limit: 200,
      });
      const checkedSessions = new Set<string>();
      for (const row of repliedRows) {
        if (this.disposed) return;

        const sessionId = (row.sessionId ?? '').trim();
        if (sessionId.length === 0 || checkedSessions.has(sessionId)) {
          continue;
        }
        checkedSessions.add(sessionId);

        const sessionMeta = await botsSvc.getSessionMeta(sessionId);
        const pendingMeta = sessionMeta?.relayPending;
        if (pendingMeta === undefined || pendingMeta.relayMessageId !== row.id) {
          continue;
        }

        const sessionMsgs = await botsSvc.listSessionMessages(sessionId);
        const matchedPendingMsg = sessionMsgs.find(
          (entry) => entry.status === 'pending' && entry.createdAt === pendingMeta.forwardedAt,
        );
        await botsSvc.mirrorReplyMessage({
          sessionId,
          botMessageId: matchedPendingMsg?.id,
          replyText: row.replyText ?? '',
          workerId: row.toWorker,
          from: `relay:${row.toWorker}`,
          channel: 'relay',
          status: 'done',
          repliedAt: row.repliedAt ?? Date.now(),
        });
      }
    } catch (error: unknown) {
      console.warn(`[relay] 启动补偿未镜像回执失败：${sessionHelpers.getErrorSummary(error)}`);
    }
  }

  /**
   * 注册或更新远端协同节点（如 WorkerA / WorkerB），写入在线态与租约截止基准（`#783` 单对象入参）。
   * @param input 节点注册入参对象。
   * @returns 持久化后的节点记录快照。
   */
  async registerWorker(input: RegisterWorkerInput): Promise<RelayWorkerRecord> {
    const workerId = parseRequiredIdentifier(input.workerId, 'workerId');
    let displayName = workerId;
    if (input.displayName !== undefined) {
      const trimmedName = input.displayName.trim();
      if (trimmedName.length > 0) {
        if (trimmedName.length > 255 || /[\0\r\n]/u.test(trimmedName)) {
          throw new RelayError(400, 'BAD_INPUT', 'displayName 长度超出限制或包含控制字符');
        }
        displayName = trimmedName;
      }
    }

    const endpoint = parseWorkerEndpoint(input.endpoint);
    const capabilities = normalizeCapabilities(input.capabilities);
    const leaseTtlMs = parseLeaseTtlMs(input.leaseTtlMs, this.runtimeConfig.defaultLeaseTtlMs);
    const status = parseWorkerStatus(input.status, 'online');
    const nowMs = resolveTimestampMs(input.nowMs, 'nowMs');

    const savedRow = await this.ctx.db.transaction(async (tx) => {
      const existing = await tx.findOne(schema.relayWorkersTable, { workerId });
      let registeredAt = nowMs;
      if (existing !== undefined) {
        registeredAt = existing.registeredAt;
      }

      const nextRow: RelayWorkerRow = {
        workerId,
        displayName,
        endpoint,
        capabilities: JSON.stringify(capabilities),
        status,
        leaseTtlMs,
        lastHeartbeatAt: nowMs,
        registeredAt,
        updatedAt: nowMs,
      };
      await tx.upsert(schema.relayWorkersTable, nextRow, 'workerId', [
        'displayName',
        'endpoint',
        'capabilities',
        'status',
        'leaseTtlMs',
        'lastHeartbeatAt',
        'updatedAt',
      ]);
      return nextRow;
    });

    const workerRecord = toRelayWorkerRecord(savedRow);
    this.workerDisplayNameCache.set(workerRecord.workerId, workerRecord.displayName);
    if (!this.disposed) {
      this.ctx.emit('relay/worker-registered', workerRecord);
    }
    return workerRecord;
  }

  /**
   * 远端节点心跳续租（`#783` 单对象入参）：刷新 `lastHeartbeatAt` 并将 `stale` 恢复为 `online`（或主动下线 `offline`）。
   * @param input 心跳续租入参对象。
   * @returns 更新后的节点记录快照。
   */
  async heartbeat(input: HeartbeatInput): Promise<RelayWorkerRecord> {
    const workerId = parseRequiredIdentifier(input.workerId, 'workerId');
    let nextStatus: 'online' | 'offline' = 'online';
    if (input.status !== undefined) {
      if (input.status !== 'online' && input.status !== 'offline') {
        throw new RelayError(400, 'BAD_INPUT', 'heartbeat 的 status 仅允许 online 或 offline');
      }
      nextStatus = input.status;
    }

    const nowMs = resolveTimestampMs(input.nowMs, 'nowMs');
    const hasEndpoint = input.endpoint !== undefined;
    let parsedEndpoint = '';
    if (hasEndpoint) {
      parsedEndpoint = parseWorkerEndpoint(input.endpoint);
    }

    const hasCaps = input.capabilities !== undefined;
    let parsedCaps: string[] = [];
    if (hasCaps) {
      parsedCaps = normalizeCapabilities(input.capabilities);
    }

    const updatedRow = await this.ctx.db.transaction(async (tx) => {
      const existing = await tx.findOne(schema.relayWorkersTable, { workerId });
      if (existing === undefined) {
        throw new RelayError(404, 'WORKER_NOT_FOUND', `未找到已注册的协同节点：${workerId}`);
      }

      const nextLeaseTtlMs = parseLeaseTtlMs(input.leaseTtlMs, existing.leaseTtlMs);
      let nextEndpoint = existing.endpoint;
      if (hasEndpoint) {
        nextEndpoint = parsedEndpoint;
      }

      let nextCapsJson = existing.capabilities;
      if (hasCaps) {
        nextCapsJson = JSON.stringify(parsedCaps);
      }

      const nextRow: RelayWorkerRow = {
        workerId: existing.workerId,
        displayName: existing.displayName,
        endpoint: nextEndpoint,
        capabilities: nextCapsJson,
        status: nextStatus,
        leaseTtlMs: nextLeaseTtlMs,
        lastHeartbeatAt: nowMs,
        registeredAt: existing.registeredAt,
        updatedAt: nowMs,
      };
      await tx.updateWhere(
        schema.relayWorkersTable,
        {
          endpoint: nextRow.endpoint,
          capabilities: nextRow.capabilities,
          status: nextRow.status,
          leaseTtlMs: nextRow.leaseTtlMs,
          lastHeartbeatAt: nextRow.lastHeartbeatAt,
          updatedAt: nextRow.updatedAt,
        },
        { workerId },
      );
      return nextRow;
    });

    return toRelayWorkerRecord(updatedRow);
  }

  /**
   * 扫描并回收全部 Lease TTL 过期节点（`nowMs - lastHeartbeatAt > leaseTtlMs` 判定为 `stale`）。
   * @param input 可选参照当前时间入参对象。
   * @returns 本次被标记为 stale 的节点数量与快照列表。
   */
  async sweepExpiredLeases(input: SweepLeasesInput = {}): Promise<SweepLeasesResult> {
    const nowMs = resolveTimestampMs(input.nowMs, 'nowMs');
    const sweptRows = await this.ctx.db.transaction(async (tx) => {
      const onlineRows = await tx.findMany(schema.relayWorkersTable, {
        where: { status: 'online' },
        orderBy: 'workerId',
        orderDir: 'asc',
      });

      const expiredRows: RelayWorkerRow[] = [];
      for (const workerRow of onlineRows) {
        if (nowMs - workerRow.lastHeartbeatAt <= workerRow.leaseTtlMs) {
          continue;
        }
        await tx.updateWhere(
          schema.relayWorkersTable,
          { status: 'stale', updatedAt: nowMs },
          { workerId: workerRow.workerId },
        );
        expiredRows.push({
          ...workerRow,
          status: 'stale',
          updatedAt: nowMs,
        });
      }
      return expiredRows;
    });

    const staleWorkers = sweptRows.map((row) => toRelayWorkerRecord(row));
    if (!this.disposed) {
      for (const staleWorker of staleWorkers) {
        this.ctx.emit('relay/worker-stale', staleWorker);
      }
    }

    return {
      sweptCount: staleWorkers.length,
      staleWorkerIds: staleWorkers.map((worker) => worker.workerId),
      workers: staleWorkers,
    };
  }

  /**
   * 列出已注册远端协同节点（默认先自动判定并回收 Lease TTL 过期节点为 `stale`）。
   * @param input 可选筛选条件对象。
   * @returns 协同节点快照数组。
   */
  async listWorkers(input: ListWorkersInput = {}): Promise<RelayWorkerRecord[]> {
    let statusFilter: RelayWorkerStatus | undefined;
    if (input.status !== undefined) {
      statusFilter = parseWorkerStatus(input.status, 'online');
    }

    let capabilityFilter = '';
    if (input.capability !== undefined) {
      capabilityFilter = input.capability.trim();
    }

    if (input.autoSweep !== false) {
      await this.sweepExpiredLeases({ nowMs: input.nowMs });
    }

    const whereFilter: { status?: string } = {};
    if (statusFilter !== undefined) {
      whereFilter.status = statusFilter;
    }

    const rows = await this.ctx.db.findMany(schema.relayWorkersTable, {
      where: whereFilter,
      orderBy: 'workerId',
      orderDir: 'asc',
    });

    const records: RelayWorkerRecord[] = [];
    for (const row of rows) {
      const record = toRelayWorkerRecord(row);
      if (capabilityFilter.length > 0 && !record.capabilities.includes(capabilityFilter)) {
        continue;
      }
      records.push(record);
    }
    return records;
  }

  /**
   * 按 `workerId` 查询单个远端节点快照（查询前不强制修改状态，若需刷新过期请调 listWorkers/sweepExpiredLeases）。
   * @param input 节点查询对象。
   * @returns 节点快照或 undefined。
   */
  async getWorker(input: GetRelayWorkerInput): Promise<RelayWorkerRecord | undefined> {
    const workerId = parseRequiredIdentifier(input.workerId, 'workerId');
    const row = await this.ctx.db.findOne(schema.relayWorkersTable, { workerId });
    if (row === undefined) return undefined;

    return toRelayWorkerRecord(row);
  }

  /**
   * 校验单个附件或产物的路径安全与媒体规格（强制经 SEC-03 防穿越 + SEC-05 32MB/MIME 白名单校验）。
   * @param input 附件元数据或载荷入参。
   * @returns 校验并归一化后的安全附件元数据记录。
   */
  validateAttachment(input: ValidateAttachmentInput): RelayAttachmentRecord {
    const safeName = parseSafeAttachmentName(input.name);
    if (typeof input.mimeType !== 'string' || input.mimeType.trim().length === 0) {
      throw new security.SecurityError('SEC-05', 415, '附件 mimeType 不能为空');
    }
    if (
      typeof input.sizeBytes !== 'number'
      || !Number.isFinite(input.sizeBytes)
      || !Number.isInteger(input.sizeBytes)
    ) {
      throw new security.SecurityError('SEC-05', 413, '附件 sizeBytes 必须为非负整数');
    }

    let effectiveBytes = input.sizeBytes;
    let computedSha256 = '';
    const rawBase64 = input.contentBase64 ?? input.dataBase64;
    if (rawBase64 !== undefined) {
      if (typeof rawBase64 !== 'string') {
        throw new RelayError(400, 'BAD_INPUT', 'attachment.contentBase64 必须为字符串');
      }
      const decodedBuf = Buffer.from(rawBase64.trim(), 'base64');
      security.validateMediaResponse(decodedBuf.byteLength, input.mimeType);
      if (decodedBuf.byteLength !== input.sizeBytes) {
        throw new RelayError(
          400,
          'ATTACHMENT_SIZE_MISMATCH',
          `附件声明体积 (${String(input.sizeBytes)}) 与 Base64 实际解码字节数 (${String(decodedBuf.byteLength)}) 不一致`,
        );
      }
      effectiveBytes = decodedBuf.byteLength;
      computedSha256 = crypto.createHash('sha256').update(decodedBuf).digest('hex');
    }

    //G SEC-05 硬守卫：强制校验体积 <= 32MB 与合法 MIME 白名单，阻断超限内存 DoS 与危险可执行类型。
    security.validateMediaResponse(effectiveBytes, input.mimeType);

    let normalizedSha256 = computedSha256;
    if (input.sha256 !== undefined && input.sha256.trim().length > 0) {
      const cleanSha = input.sha256.trim().toLowerCase();
      if (!SHA256_HEX_RE.test(cleanSha)) {
        throw new RelayError(400, 'BAD_INPUT', 'attachment.sha256 必须为 64 位十六进制 SHA-256 摘要');
      }
      if (computedSha256.length > 0 && cleanSha !== computedSha256) {
        throw new RelayError(400, 'ATTACHMENT_HASH_MISMATCH', '附件 sha256 与实际内容摘要不匹配');
      }
      normalizedSha256 = cleanSha;
    }

    let validatedUrl: string | undefined;
    if (input.url !== undefined && input.url.trim().length > 0) {
      const parsedUrl = security.validateOutboundUrl(input.url.trim());
      validatedUrl = parsedUrl.toString();
    }

    //G 若附件绑定了授权工作区名且 workspaces 服务可用，额外经 realpath 核验真实文件不越界（SEC-03）。
    if (input.workspace !== undefined && input.workspace.trim().length > 0) {
      const wsService = this.ctx.get('workspaces');
      if (wsService === undefined) {
        throw new RelayError(400, 'WORKSPACE_UNAVAILABLE', 'workspaces 服务未挂载，无法校验工作区附件边界');
      }
      wsService.resolvePath(input.workspace.trim(), safeName);
    }

    const normalizedMime = input.mimeType.split(';')[0].trim().toLowerCase();
    const record: RelayAttachmentRecord = {
      name: safeName,
      mimeType: normalizedMime,
      sizeBytes: effectiveBytes,
      sha256: normalizedSha256,
    };
    if (validatedUrl !== undefined) return { ...record, url: validatedUrl };

    return record;
  }

  /**
   * 由上层业务或人工/渠道路由后投递消息给远端 worker 消费（`#783` 单对象入参，自动 SEC-02 脱敏与附件核验）。
   * @param input 入站投递入参对象。
   * @returns 落库并脱敏后的协同消息快照。
   */
  async enqueueInbound(input: EnqueueInboundInput): Promise<RelayMessageRecord> {
    const toWorker = parseRequiredIdentifier(input.toWorker, 'toWorker');
    let fromWorker = 'system';
    if (input.fromWorker !== undefined && input.fromWorker.trim().length > 0) {
      fromWorker = parseRequiredIdentifier(input.fromWorker, 'fromWorker');
    }

    const cleanText = parseRequiredRelayText(input.text, 'text');
    let direction: 'inbound' | 'outbound' = 'inbound';
    if (input.direction !== undefined) {
      if (input.direction !== 'inbound' && input.direction !== 'outbound') {
        throw new RelayError(400, 'BAD_INPUT', 'enqueueInbound 的 direction 仅允许 inbound 或 outbound');
      }
      direction = input.direction;
    }

    const sessionId = parseOptionalNullableId(input.sessionId, 'sessionId');
    const originSessionId = parseOptionalNullableId(input.originSessionId, 'originSessionId');
    const forkFromNodeId = parseOptionalNullableId(input.forkFromNodeId, 'forkFromNodeId');
    const taskId = parseOptionalNullableId(input.taskId, 'taskId');
    const validatedRawAttachments = this.validateAttachmentList(input.attachments);
    const createdAt = resolveTimestampMs(input.createdAt, 'createdAt');
    const persisted = relayAttachments.persistRelayAttachments({
      dataDir: relayAttachments.getResourcesDataDir(this.ctx.resources),
      inputs: input.attachments,
      validated: validatedRawAttachments,
      text: sanitizeRelayText(cleanText),
      timestampMs: createdAt,
    });
    const validatedAttachments = persisted.attachments;
    const sanitizedText = persisted.text;
    const traceSessionId = sessionId ?? '';
    const isDebug = !/^(?:peer|feishu):/iu.test(fromWorker) && paramDiff.isStackDocDebugText(sanitizedText);
    const parsedCmdMatch = /^(?:\/\S+|#\S+)/u.exec(sanitizedText.trim());
    const traceParams: Record<string, unknown> = {
      channel: 'relay',
      direction,
      toWorker,
      routeTarget: toWorker,
      routeDecision: `relay:${toWorker}`,
      sessionId: traceSessionId,
      userText: paramDiff.redactParamString(sanitizedText, 2000).text,
      userTextPreview: paramDiff.buildRedactedTextPreview(sanitizedText, 120),
      isDebug,
      textLength: sanitizedText.length,
      attachmentCount: validatedAttachments.length,
      status: 'enqueueing',
      ...(isDebug && {
        matchedRouteRule: `relay:${toWorker}`,
        ...(parsedCmdMatch !== null && { parsedCommand: parsedCmdMatch[0] }),
      }),
    };

    return spanContext.traceFn({
      anchorKey: 'turn/src/plugins/collab/Relay.ts#RelayService.enqueueInbound',
      sessionId: traceSessionId,
      params: traceParams,
      run: async (): Promise<RelayMessageRecord> => {
        const record = await this.insertRelayMessage({
          direction,
          fromWorker,
          toWorker,
          sessionId,
          originSessionId,
          forkFromNodeId,
          taskId,
          hopCount: 0,
          text: sanitizedText,
          attachments: validatedAttachments,
          createdAt,
        });

        if (!this.disposed) {
          this.ctx.emit('relay/message-enqueued', record);
        }
        traceParams.relayMessageId = record.id;
        traceParams.state = record.state;
        traceParams.status = 'enqueued';
        return record;
      },
    });
  }

  /**
   * 按 `workerId` 与 `state` 拉取远端协同收件箱队列（默认拉取 pending，按 id 升序）。
   * @param input 收件箱筛选入参对象。
   * @returns 匹配的协同消息数组、最大 ID 游标与条数。
   */
  async pollInbox(input: PollInboxInput = {}): Promise<PollInboxResult> {
    let workerId: string | undefined;
    if (input.workerId !== undefined && input.workerId.trim().length > 0) {
      workerId = parseRequiredIdentifier(input.workerId, 'workerId');
    }

    let stateFilter: RelayMessageState | undefined = 'pending';
    if (input.state !== undefined) {
      if (input.state === 'all') {
        stateFilter = undefined;
      }
      if (input.state !== 'all') {
        if (!VALID_MESSAGE_STATE_SET.has(input.state)) {
          throw new RelayError(400, 'BAD_INPUT', `state 必须为以下之一：${schema.RELAY_MESSAGE_STATES.join(' | ')} | all`);
        }
        stateFilter = input.state;
      }
    }

    let directionFilter: RelayMessageDirection | undefined;
    if (input.direction !== undefined) {
      if (!VALID_DIRECTION_SET.has(input.direction)) {
        throw new RelayError(
          400,
          'BAD_INPUT',
          `direction 必须为以下之一：${schema.RELAY_MESSAGE_DIRECTIONS.join(' | ')}`,
        );
      }
      directionFilter = input.direction;
    }

    let afterId = 0;
    if (input.afterId !== undefined) {
      if (!Number.isSafeInteger(input.afterId) || input.afterId < 0) {
        throw new RelayError(400, 'BAD_INPUT', 'afterId 必须为非负整数');
      }
      afterId = input.afterId;
    }

    let limit = DEFAULT_INBOX_LIMIT;
    if (input.limit !== undefined) {
      if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
        throw new RelayError(400, 'BAD_INPUT', 'limit 必须为正整数');
      }
      limit = Math.min(input.limit, MAX_INBOX_LIMIT);
    }

    const whereClause: { toWorker?: string; state?: string; direction?: string } = {};
    if (workerId !== undefined) {
      whereClause.toWorker = workerId;
    }
    if (stateFilter !== undefined) {
      whereClause.state = stateFilter;
    }
    if (directionFilter !== undefined) {
      whereClause.direction = directionFilter;
    }

    const allRows = await this.ctx.db.findMany(schema.relayMessagesTable, {
      where: whereClause,
      orderBy: 'id',
      orderDir: 'asc',
    });

    const items: RelayMessageRecord[] = [];
    let lastId = afterId;
    for (const row of allRows) {
      if (row.id <= afterId) {
        continue;
      }
      const record = this.attachFeishuMeta(toRelayMessageRecord(row));
      items.push(record);
      if (record.id > lastId) {
        lastId = record.id;
      }
      if (items.length >= limit) {
        break;
      }
    }

    return {
      items,
      lastId,
      count: items.length,
    };
  }

  /**
   * 按主键查询单条协同消息记录（自动过 SEC-02 脱敏，飞书来源附带 feishuMeta）。
   * @param input 消息查询对象。
   * @returns 消息快照或 undefined。
   */
  async getMessage(input: GetRelayMessageInput): Promise<RelayMessageRecord | undefined> {
    const cleanId = parsePositiveMessageId(input.id, 'id');
    const row = await this.ctx.db.findOne(schema.relayMessagesTable, { id: cleanId });
    if (row === undefined) return undefined;

    return this.attachFeishuMeta(toRelayMessageRecord(row));
  }

  /**
   * 回执指定协同消息并支持 `alsoCloseIds` 在同一事务中批量关单，根治历史连发消息积压（`#783` 单对象入参）。
   * 回执完成后通知 `relay/message-replied` 并异步经 `channel/send` 原路回传（绝不触碰 `channel/before-receive`）。
   * @param input 回执与批量关单入参对象。
   * @returns 更新后的主消息快照、本次关单 ID 与幂等跳过 ID。
   */
  async replyMessage(input: ReplyMessageInput): Promise<ReplyMessageResult> {
    const primaryId = parsePositiveMessageId(input.id, 'id');
    const rawReplyText = parseRequiredRelayText(input.text, 'text');
    const safeReplyText = sanitizeRelayText(rawReplyText);
    const isFollowUp = input.followUp === true;

    let expectedWorkerId: string | undefined;
    if (input.workerId !== undefined && input.workerId.trim().length > 0) {
      expectedWorkerId = parseRequiredIdentifier(input.workerId, 'workerId');
    }
    if (isFollowUp && expectedWorkerId === undefined) {
      throw new RelayError(400, 'BAD_INPUT', 'followUp 续发必须显式提供与目标消息 toWorker 一致的 workerId');
    }

    const alsoCloseIds = parseAlsoCloseIds(input.alsoCloseIds, primaryId);
    const validatedReplyAttachments = this.validateAttachmentList(input.attachments);
    let closeNote: string | null = null;
    if (input.closeNote !== undefined && input.closeNote.trim().length > 0) {
      closeNote = sanitizeRelayText(input.closeNote.trim());
    }

    const repliedAt = Date.now();
    const preCachedBotSid = this.relayBotMessageMap.get(primaryId)?.sessionId ?? '';
    const preCachedFeishuSid = this.feishuReplyMap.get(primaryId)?.sessionId ?? '';
    const traceParams: Record<string, unknown> = {
      channel: 'relay',
      relayMessageId: primaryId,
      workerId: expectedWorkerId ?? '',
      replyLength: safeReplyText.length,
      replyText: paramDiff.redactParamString(safeReplyText, 4000).text,
      replyPreview: paramDiff.buildRedactedTextPreview(safeReplyText, 120),
      alsoCloseCount: alsoCloseIds.length,
      followUp: isFollowUp,
      status: 'replying',
    };
    return spanContext.traceFn({
      anchorKey: 'turn/src/plugins/collab/Relay.ts#RelayService.replyMessage',
      sessionId: (preCachedFeishuSid || preCachedBotSid).trim(),
      params: traceParams,
      run: async (): Promise<ReplyMessageResult> => {
        const res = await this.executeReplyMessage({
          primaryId,
          safeReplyText,
          isFollowUp,
          expectedWorkerId,
          alsoCloseIds,
          validatedReplyAttachments,
          closeNote,
          repliedAt,
        });
        const cachedForTrace = this.feishuReplyMap.get(res.message.id);
        const resolvedSid = (
          cachedForTrace?.sessionId
          ?? preCachedFeishuSid
          ?? preCachedBotSid
          ?? res.message.sessionId
          ?? ''
        ).trim();
        traceParams.sessionId = resolvedSid;
        traceParams.workerId = res.message.toWorker;
        traceParams.closedCount = res.closedIds.length;
        traceParams.status = 'replied';
        return res;
      },
    });
  }

  /**
   * 执行 `replyMessage` 的事务更新、镜像回写与 `channel/send` 原路回传（供 `traceFn` 零开销包装复用）。
   * @param params 已完成参数校验与脱敏的回执上下文对象。
   * @returns 回执主消息、关单列表与附件清单。
   */
  private async executeReplyMessage(params: {
    readonly primaryId: number;                                              /** 主消息主键 ID */
    readonly safeReplyText: string;                                          /** 脱敏后的回执正文 */
    readonly isFollowUp: boolean;                                            /** 是否续发跟进 */
    readonly expectedWorkerId?: string;                                      /** 可选归属节点校验 ID */
    readonly alsoCloseIds: readonly number[];                                /** 同批关单消息 ID */
    readonly validatedReplyAttachments: readonly RelayAttachmentRecord[];    /** 已校验回执附件 */
    readonly closeNote: string | null;                                       /** 关单备注 */
    readonly repliedAt: number;                                              /** 回执时间戳 */
  }): Promise<ReplyMessageResult> {
    const {
      primaryId,
      safeReplyText,
      isFollowUp,
      expectedWorkerId,
      alsoCloseIds,
      validatedReplyAttachments,
      closeNote,
      repliedAt,
    } = params;
    const txOutcome = await this.ctx.db.transaction(async (tx) => {
      const primaryRow = await tx.findOne(schema.relayMessagesTable, { id: primaryId });
      if (primaryRow === undefined) {
        throw new RelayError(404, 'MESSAGE_NOT_FOUND', `未找到协同消息 #${String(primaryId)}`);
      }
      if (expectedWorkerId !== undefined && primaryRow.toWorker !== expectedWorkerId) {
        throw new RelayError(
          403,
          'FORBIDDEN_WORKER_MISMATCH',
          `节点 ${expectedWorkerId} 无权回执投递给 ${primaryRow.toWorker} 的消息 #${String(primaryId)}`,
        );
      }

      const isFollowUpOnReplied = isFollowUp && primaryRow.state === 'replied';
      if (!isFollowUpOnReplied && primaryRow.state !== 'pending') {
        throw new RelayError(
          409,
          'MESSAGE_ALREADY_SETTLED',
          `消息 #${String(primaryId)} 状态为 ${primaryRow.state}，禁止重复回执`,
        );
      }

      if (!isFollowUpOnReplied) {
        await tx.updateWhere(
          schema.relayMessagesTable,
          {
            state: 'replied',
            replyText: safeReplyText,
            repliedAt,
          },
          { id: primaryId },
        );
      }

      const updatedPrimaryRow: RelayMessageRow = {
        ...primaryRow,
        state: 'replied',
        replyText: safeReplyText,
        repliedAt,
      };

      const closedIds: number[] = [];
      const closedRows: RelayMessageRow[] = [];
      const skippedIds: number[] = [];
      for (const extraId of alsoCloseIds) {
        const extraRow = await tx.findOne(schema.relayMessagesTable, { id: extraId });
        if (extraRow === undefined) {
          skippedIds.push(extraId);
          continue;
        }
        if (extraRow.toWorker !== primaryRow.toWorker) {
          throw new RelayError(
            403,
            'FORBIDDEN_WORKER_MISMATCH',
            `alsoCloseIds 包含其他节点 (${extraRow.toWorker}) 的消息 #${String(extraId)}，拒绝跨节点关单`,
          );
        }
        if (extraRow.state !== 'pending') {
          skippedIds.push(extraId);
          continue;
        }

        await tx.updateWhere(
          schema.relayMessagesTable,
          {
            state: 'closed',
            replyText: closeNote,
            repliedAt,
          },
          { id: extraId },
        );
        closedIds.push(extraId);
        closedRows.push({
          ...extraRow,
          state: 'closed',
          replyText: closeNote,
          repliedAt,
        });
      }

      return {
        primaryRow: updatedPrimaryRow,
        isFollowUpOnReplied,
        closedIds,
        closedRows,
        skippedIds,
      };
    });

    const repliedMessage = toRelayMessageRecord(txOutcome.primaryRow);
    if (!this.disposed) {
      const cachedCtx = this.feishuReplyMap.get(repliedMessage.id);
      const relayBotLink = this.relayBotMessageMap.get(repliedMessage.id);
      this.relayBotMessageMap.delete(repliedMessage.id);
      const feishuTarget = this.resolveFeishuSendTarget(repliedMessage);

      //M 0. 飞书来源回信（含老板 master、sender_p2p_direct 好友与外部访客，含 followUp）同步写入 per-person Markdown 日志。
      const replyPersonFolder = this.resolveFeishuReplyPersonFolder({
        repliedMessage,
        cachedCtx,
      });
      if (replyPersonFolder !== undefined) {
        this.appendFeishuChatTranscript({
          kind: 'outbound',
          personFolder: replyPersonFolder,
          targetWorker: repliedMessage.toWorker,
          messageId: repliedMessage.id,
          timestampMs: repliedMessage.repliedAt ?? repliedAt,
          text: safeReplyText,
          isFollowUp: txOutcome.isFollowUpOnReplied,
        });
      }

      //M 1. 若飞书入站曾发送过占位提示消息，在真实回信前安全撤回占位。
      if (cachedCtx?.placeholderMessageId !== undefined) {
        const feishuSvc = this.ctx.get('feishu');
        if (feishuSvc !== undefined) {
          await feishuSvc.recallMessage({
            appId: feishuTarget?.appId,
            chatId: feishuTarget?.chatId ?? cachedCtx.chatId,
            sessionId: cachedCtx.sessionId ?? repliedMessage.sessionId ?? undefined,
            messageId: cachedCtx.placeholderMessageId,
          });
        }
      }

      //M 2. 将外部 AI 回复同步回写至 bot_sessions / bot_messages，确保 Web 聊天页与 SSE 完整可见。
      const targetMirrorSessionId =
        cachedCtx?.sessionId ?? relayBotLink?.sessionId ?? repliedMessage.sessionId ?? undefined;
      if (targetMirrorSessionId !== undefined && targetMirrorSessionId.trim().length > 0) {
        const botsSvc = this.ctx.get('bots');
        if (botsSvc !== undefined) {
          try {
            let mirrorBotMessageId: string | undefined;
            if (!txOutcome.isFollowUpOnReplied) {
              mirrorBotMessageId = cachedCtx?.botMessageId ?? relayBotLink?.botMessageId;
            }
            await botsSvc.mirrorReplyMessage({
              sessionId: targetMirrorSessionId,
              botMessageId: mirrorBotMessageId,
              replyText: safeReplyText,
              workerId: repliedMessage.toWorker,
              from: `relay:${repliedMessage.toWorker}`,
              channel: 'relay',
              status: 'done',
              repliedAt: repliedMessage.repliedAt ?? repliedAt,
            });
          } catch (mirrorErr: unknown) {
            console.warn(`[relay] 外部回信镜像回写 bots 会话失败：${sessionHelpers.getErrorSummary(mirrorErr)}`);
          }
        }
      }

      this.ctx.emit('relay/message-replied', repliedMessage);

      //M 3. C5 修复：逐条广播 alsoCloseIds 关闭的消息事件（含跨会话关单场景），并同步清理跨会话 DB/内存中的 running 与 relayPending。
      const botsSvcForClose = this.ctx.get('bots');
      for (const closedRow of txOutcome.closedRows) {
        const closedRecord = toRelayMessageRecord(closedRow);
        this.relayBotMessageMap.delete(closedRecord.id);
        this.feishuReplyMap.delete(closedRecord.id);
        if (
          botsSvcForClose !== undefined
          && typeof closedRecord.sessionId === 'string'
          && closedRecord.sessionId.trim().length > 0
          && closedRecord.sessionId.trim() !== (targetMirrorSessionId ?? '').trim()
        ) {
          try {
            await botsSvcForClose.clearSessionRelayPending({
              sessionId: closedRecord.sessionId.trim(),
              nextState: 'done',
              relayMessageId: closedRecord.id,
            });
          } catch (clearErr: unknown) {
            console.warn(`[relay] 跨会话关单清理 relayPending 失败：${sessionHelpers.getErrorSummary(clearErr)}`);
          }
        }
        this.ctx.emit('relay/message-closed', closedRecord);
      }
      const sendPayload: RelayChannelSendPayload = {
        source: 'relay',
        messageId: repliedMessage.id,
        sessionId: repliedMessage.sessionId,
        originSessionId: repliedMessage.originSessionId,
        forkFromNodeId: repliedMessage.forkFromNodeId,
        taskId: repliedMessage.taskId,
        fromWorker: repliedMessage.toWorker,
        toWorker: repliedMessage.fromWorker,
        text: repliedMessage.replyText ?? '',
        attachments: validatedReplyAttachments,
        channel: feishuTarget?.channel,
        appId: feishuTarget?.appId,
        chatId: feishuTarget?.chatId,
        replyToMessageId: feishuTarget?.replyToMessageId,
      };
      await this.ctx.serial('channel/send', sendPayload);
    }

    return {
      message: repliedMessage,
      closedIds: txOutcome.closedIds,
      skippedIds: txOutcome.skippedIds,
      attachments: validatedReplyAttachments,
    };
  }

  /**
   * 跨中控点对点直发（`#783` 单对象入参）：
   * 支持透传 `originSessionId` + `forkFromNodeId` 跨机 Session Fork 上下文，并强制执行 `maxHops = 1` 硬防乒乓死循环。
   * 当 `hopCount >= 1` 时立刻抛出防环错误，绝不再次转推入队。
   * @param input 点对点直发入参对象。
   * @returns 投递进对方收件箱并携带递增 `hopCount` 的协同消息快照。
   */
  async peerSend(input: PeerSendInput): Promise<RelayMessageRecord> {
    const fromWorker = parseRequiredIdentifier(input.fromWorker, 'fromWorker');
    const toWorker = parseRequiredIdentifier(input.toWorker, 'toWorker');
    if (fromWorker === toWorker) {
      throw new RelayError(400, 'SELF_PEER_SEND_FORBIDDEN', `禁止向自身节点发起 peerSend（${fromWorker}）`);
    }

    let incomingHops = 0;
    if (input.hopCount !== undefined) {
      if (
        typeof input.hopCount !== 'number'
        || !Number.isFinite(input.hopCount)
        || !Number.isInteger(input.hopCount)
        || input.hopCount < 0
      ) {
        throw new RelayError(400, 'BAD_INPUT', 'hopCount 必须为非负整数');
      }
      incomingHops = input.hopCount;
    }

    //G 硬防乒乓死循环（maxHops = 1）：凡 hopCount >= 1 一律拒绝再次转推 peerSend！
    if (incomingHops >= RELAY_MAX_HOPS) {
      throw new RelayError(
        409,
        'MAX_HOPS_EXCEEDED',
        `拒绝再次转推 peerSend：hopCount=${String(incomingHops)} 已达到 maxHops=${String(RELAY_MAX_HOPS)} 防乒乓死循环上限`,
      );
    }

    const cleanText = parseRequiredRelayText(input.text, 'text');
    const sessionId = parseOptionalNullableId(input.sessionId, 'sessionId');
    const originSessionId = parseOptionalNullableId(input.originSessionId, 'originSessionId');
    const forkFromNodeId = parseOptionalNullableId(input.forkFromNodeId, 'forkFromNodeId');
    const taskId = parseOptionalNullableId(input.taskId, 'taskId');
    const validatedRawAttachments = this.validateAttachmentList(input.attachments);
    const createdAt = resolveTimestampMs(input.createdAt, 'createdAt');
    const persisted = relayAttachments.persistRelayAttachments({
      dataDir: relayAttachments.getResourcesDataDir(this.ctx.resources),
      inputs: input.attachments,
      validated: validatedRawAttachments,
      text: sanitizeRelayText(cleanText),
      timestampMs: createdAt,
    });
    const validatedAttachments = persisted.attachments;
    const sanitizedText = persisted.text;

    const record = await this.insertRelayMessage({
      direction: 'peer',
      fromWorker,
      toWorker,
      sessionId,
      originSessionId,
      forkFromNodeId,
      taskId,
      hopCount: incomingHops + 1,
      text: sanitizedText,
      attachments: validatedAttachments,
      createdAt,
    });

    if (!this.disposed) {
      this.ctx.emit('relay/peer-sent', record);
    }
    return record;
  }

  /**
   * 依据主服务配置与 relay 双令牌策略解析当前 HTTP 请求的鉴权上下文与角色（SEC-01）。
   * @param input 包含 server 与 request 的单对象入参。
   * @returns 带角色判定（boss_admin | worker_relay）的鉴权上下文。
   */
  resolveHttpAuth(input: ResolveHttpAuthInput): RelayAuthContext {
    const rawToken = extractRequestToken(input.request);
    const matchedWorker = this.matchWorkerToken(rawToken);
    if (matchedWorker.matched) {
      return {
        verified: true,
        isLocal: security.isLocalAddress(input.request.ip),
        role: 'worker_relay',
        boundWorkerId: matchedWorker.workerId,
        reason: 'worker_token_verified',
      };
    }

    const baseAuth = input.server.getRequestAuth(input.request);
    return {
      verified: baseAuth.verified,
      isLocal: baseAuth.isLocal,
      role: baseAuth.role,
      reason: baseAuth.reason,
    };
  }

  /**
   * 强制校验当前上下文允许执行高危审批决议（SEC-01：严禁 worker_relay 令牌或未核验请求自批）。
   * @param input 含鉴权上下文与动作说明的单对象入参。
   */
  assertCanApprove(input: AssertCanApproveInput): void {
    security.requireVerified(input.auth);
    if (input.auth.role !== 'boss_admin') {
      const actionDesc = input.action ?? '审批操作';
      throw new security.SecurityError(
        'SEC-01',
        403,
        `角色隔离拦截：外部 ${input.auth.role} 令牌严禁执行 ${actionDesc}（仅限 boss_admin）`,
      );
    }
    security.requireBossAdmin(input.auth);
  }

  /**
   * 挂载受 SEC-01 `requireVerified` 保护的 7 条 relay REST 路由及 `worker_relay` 防自审批路由守卫。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //G SEC-01 双令牌角色隔离开关：worker_relay 仅允许 /api/relay/* 与 /api/ctlist/* 业务接口，严禁越权触碰管理口。
    app.addHook('preHandler', async (req) => {
      const authCtx = this.resolveHttpAuth({ server, request: req });
      if (!authCtx.verified || authCtx.role !== 'worker_relay') return;

      security.assertWorkerRelayRouteAllowed({ rawUrl: req.raw.url ?? req.url });
    });

    //M 1. POST /api/relay/register：远端协同节点上线登记（受 SEC-01 requireVerified 保护）。
    app.post('/api/relay/register', async (req, reply) => {
      const authCtx = this.requireHttpRelayAuth(server, req);
      try {
        const body = this.requireJsonBody(req.body);
        const workerId = parseRequiredIdentifier(body.workerId, 'workerId');
        this.assertWorkerIdentityMatchesToken(authCtx, workerId);
        const worker = await this.registerWorker({
          workerId,
          displayName: body.displayName as string | undefined,
          endpoint: body.endpoint as string | undefined,
          capabilities: body.capabilities as readonly string[] | undefined,
          leaseTtlMs: body.leaseTtlMs as number | undefined,
          status: body.status as RelayWorkerStatus | undefined,
        });
        await reply.code(200).send({ ok: true, worker });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2. POST /api/relay/heartbeat：远端协同节点心跳续租（受 SEC-01 requireVerified 保护）。
    app.post('/api/relay/heartbeat', async (req, reply) => {
      const authCtx = this.requireHttpRelayAuth(server, req);
      try {
        const body = this.requireJsonBody(req.body);
        const workerId = parseRequiredIdentifier(body.workerId, 'workerId');
        this.assertWorkerIdentityMatchesToken(authCtx, workerId);
        const worker = await this.heartbeat({
          workerId,
          status: body.status as 'online' | 'offline' | undefined,
          leaseTtlMs: body.leaseTtlMs as number | undefined,
          capabilities: body.capabilities as readonly string[] | undefined,
          endpoint: body.endpoint as string | undefined,
        });
        await reply.code(200).send({ ok: true, worker });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 3. GET /api/relay/workers：查询协同节点列表与自动租约过期状态（受 SEC-01 保护）。
    app.get('/api/relay/workers', async (req, reply) => {
      this.requireHttpRelayAuth(server, req);
      try {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        let status: RelayWorkerStatus | undefined;
        if (typeof rawQuery.status === 'string' && rawQuery.status.trim().length > 0) {
          status = parseWorkerStatus(rawQuery.status, 'online');
        }
        let capability: string | undefined;
        if (typeof rawQuery.capability === 'string' && rawQuery.capability.trim().length > 0) {
          capability = rawQuery.capability.trim();
        }
        let autoSweep = true;
        if (rawQuery.autoSweep === 'false' || rawQuery.autoSweep === '0') {
          autoSweep = false;
        }
        const workers = await this.listWorkers({ status, capability, autoSweep });
        await reply.code(200).send({
          ok: true,
          count: workers.length,
          workers,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 4. GET /api/relay/inbox：拉取指定节点待处理收件箱（受 SEC-01 保护）。
    app.get('/api/relay/inbox', async (req, reply) => {
      const authCtx = this.requireHttpRelayAuth(server, req);
      try {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        const pollInput = this.parseHttpInboxQuery(rawQuery, authCtx);
        const inboxResult = await this.pollInbox(pollInput);
        await reply.code(200).send({
          ok: true,
          count: inboxResult.count,
          lastId: inboxResult.lastId,
          items: inboxResult.items,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 5. POST /api/relay/enqueue：投递上层业务入站消息进远端收件箱（受 SEC-01 保护）。
    app.post('/api/relay/enqueue', async (req, reply) => {
      const authCtx = this.requireHttpRelayAuth(server, req);
      try {
        const body = this.requireJsonBody(req.body);
        let fromWorker = body.fromWorker as string | undefined;
        if (authCtx.boundWorkerId !== undefined) {
          if (typeof fromWorker === 'string' && fromWorker.trim().length > 0) {
            this.assertWorkerIdentityMatchesToken(authCtx, fromWorker.trim());
          }
          fromWorker = authCtx.boundWorkerId;
        }
        if (
          authCtx.boundWorkerId === undefined
          && authCtx.role === 'worker_relay'
          && typeof fromWorker === 'string'
          && fromWorker.trim().length > 0
        ) {
          this.assertWorkerIdentityMatchesToken(authCtx, fromWorker.trim());
        }
        this.assertNotReservedChannelFromWorker(authCtx, fromWorker);
        const enqueued = await this.enqueueInbound({
          toWorker: body.toWorker as string,
          fromWorker,
          text: body.text as string,
          direction: body.direction as 'inbound' | 'outbound' | undefined,
          sessionId: body.sessionId as string | null | undefined,
          originSessionId: body.originSessionId as string | null | undefined,
          forkFromNodeId: body.forkFromNodeId as string | null | undefined,
          taskId: body.taskId as string | null | undefined,
          attachments: body.attachments as readonly ValidateAttachmentInput[] | undefined,
        });
        await reply.code(200).send({ ok: true, message: enqueued });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 6. POST /api/relay/reply：回执消息并支持 alsoCloseIds 批量关单（受 SEC-01 保护；worker_relay 必须绑定/声明匹配 workerId）。
    app.post('/api/relay/reply', async (req, reply) => {
      const authCtx = this.requireHttpRelayAuth(server, req);
      try {
        const body = this.requireJsonBody(req.body);
        let workerId: string | undefined;
        if (typeof body.workerId === 'string' && body.workerId.trim().length > 0) {
          workerId = parseRequiredIdentifier(body.workerId, 'workerId');
        }
        if (authCtx.boundWorkerId !== undefined) {
          if (workerId !== undefined) {
            this.assertWorkerIdentityMatchesToken(authCtx, workerId);
          }
          workerId = authCtx.boundWorkerId;
        }
        if (authCtx.role === 'worker_relay' && workerId === undefined) {
          throw new security.SecurityError(
            'SEC-01',
            403,
            'worker_relay 回执必须显式提供与目标消息 toWorker 一致的 workerId',
          );
        }
        if (workerId !== undefined) {
          this.assertWorkerIdentityMatchesToken(authCtx, workerId);
        }
        let followUp = false;
        if (body.followUp !== undefined && body.followUp !== null) {
          if (typeof body.followUp !== 'boolean') {
            throw new RelayError(400, 'BAD_INPUT', 'followUp 必须为布尔值');
          }
          followUp = body.followUp;
        }
        const replyResult = await this.replyMessage({
          id: body.id as number,
          text: body.text as string,
          workerId,
          alsoCloseIds: body.alsoCloseIds as readonly number[] | undefined,
          attachments: body.attachments as readonly ValidateAttachmentInput[] | undefined,
          closeNote: body.closeNote as string | undefined,
          followUp,
        });
        await reply.code(200).send({
          ok: true,
          message: replyResult.message,
          closedIds: replyResult.closedIds,
          skippedIds: replyResult.skippedIds,
          attachments: replyResult.attachments,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 7. POST /api/relay/peer-send：跨中控点对点直发（受 SEC-01 保护，maxHops=1 硬防环）。
    app.post('/api/relay/peer-send', async (req, reply) => {
      const authCtx = this.requireHttpRelayAuth(server, req);
      try {
        const body = this.requireJsonBody(req.body);
        const fromWorker = parseRequiredIdentifier(body.fromWorker, 'fromWorker');
        this.assertWorkerIdentityMatchesToken(authCtx, fromWorker);
        this.assertNotReservedChannelFromWorker(authCtx, fromWorker);
        const peerMsg = await this.peerSend({
          fromWorker,
          toWorker: body.toWorker as string,
          text: body.text as string,
          sessionId: body.sessionId as string | null | undefined,
          originSessionId: body.originSessionId as string | null | undefined,
          forkFromNodeId: body.forkFromNodeId as string | null | undefined,
          taskId: body.taskId as string | null | undefined,
          hopCount: body.hopCount as number | undefined,
          attachments: body.attachments as readonly ValidateAttachmentInput[] | undefined,
        });
        await reply.code(200).send({ ok: true, message: peerMsg });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });
  }

  /**
   * 清空飞书直通回发上下文内存缓存（供停机清理或测试模拟服务重启后降级还原路径）。
   */
  clearFeishuReplyContextCache(): void {
    this.feishuReplyMap.clear();
  }

  /**
   * 停机或插件卸载时清理后台租约扫描定时器、直通开关与飞书回发上下文缓存。
   */
  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    this.feishuReplyMap.clear();
    this.feishuModeByChat.clear();
    this.relayBotMessageMap.clear();
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  /**
   * 动态切换指定飞书聊天的 Relay 直通开关模式（`auto` | `on` | `off`，单对象入参 `#783`）。
   * @param input 目标聊天与模式设置入参对象。
   * @returns 更新后的运行时模式状态。
   */
  setFeishuRelayMode(input: SetFeishuRelayModeInput): FeishuRelayModeState {
    const cleanChatId = input.chatId.trim();
    if (cleanChatId.length === 0) {
      throw new RelayError(400, 'BAD_INPUT', 'chatId 不能为空');
    }

    const cleanAppId = input.appId?.trim() ?? '';
    let mapKey = cleanChatId;
    if (cleanAppId.length > 0) {
      mapKey = `${cleanAppId}::${cleanChatId}`;
    }
    if (input.mode === 'auto') {
      this.feishuModeByChat.delete(mapKey);
      return { mode: 'auto' };
    }

    let directWorker: string | undefined;
    if (typeof input.directWorker === 'string' && input.directWorker.trim().length > 0) {
      directWorker = input.directWorker.trim();
    }
    const nextState: FeishuRelayModeState = {
      mode: input.mode,
      directWorker,
    };
    this.feishuModeByChat.set(mapKey, nextState);
    return nextState;
  }

  /**
   * 查询指定飞书聊天的运行时 Relay 直通模式（优先精确匹配 `appId::chatId`，回退裸 `chatId`）。
   * @param input 目标应用与聊天 ID 单对象入参。
   * @returns 当前生效的模式与可选直通目标。
   */
  getFeishuRelayMode(input: GetFeishuRelayModeInput): FeishuRelayModeState {
    const cleanChatId = input.chatId.trim();
    const cleanAppId = input.appId?.trim() ?? '';
    if (cleanAppId.length > 0) {
      const appSpecific = this.feishuModeByChat.get(`${cleanAppId}::${cleanChatId}`);
      if (appSpecific !== undefined) return appSpecific;
    }

    const bareEntry = this.feishuModeByChat.get(cleanChatId);
    if (bareEntry !== undefined) return bareEntry;

    return { mode: 'auto' };
  }

  /**
   * 汇总配置 `helpers` 元信息与数据库已注册 `relay_workers` 快照，构建存入 `session.meta.relayPending` 的外部 AI 身份对象。
   * @param input 目标节点 ID、展示名兜底、触发前缀、协同消息 ID 与转发时间戳单对象入参（`#783`）。
   * @returns 归一化后的 RelayPendingMeta 元数据。
   */
  private async buildRelayPendingMeta(input: {
    readonly workerId: string;                /** 目标外部 AI workerId */
    readonly fallbackDisplayName?: string;    /** 可选别名解析得到的展示名兜底 */
    readonly matchedPrefix?: string;          /** 可选命中前缀或路由标签 */
    readonly relayMessageId?: number;         /** 可选协同消息 ID */
    readonly forwardedAt?: number;            /** 可选转发入队毫秒时间戳 */
  }): Promise<RelayPendingMeta> {
    const cleanWorkerId = input.workerId.trim();
    const lowerTarget = cleanWorkerId.toLowerCase();
    const helperRule = this.runtimeConfig.helpersMeta.find(
      (entry) => entry.name === cleanWorkerId || entry.name.toLowerCase() === lowerTarget,
    );
    let registeredWorker: RelayWorkerRecord | undefined;
    try {
      registeredWorker = await this.getWorker({ workerId: cleanWorkerId });
    } catch {
      //G 非法 workerId 字符等情况静默退回配置元数据。
    }

    let displayName = cleanWorkerId;
    if (input.fallbackDisplayName !== undefined && input.fallbackDisplayName.trim().length > 0) {
      displayName = input.fallbackDisplayName.trim();
    }
    if (helperRule !== undefined && helperRule.title.trim().length > 0 && helperRule.title.trim() !== helperRule.name) {
      displayName = helperRule.title.trim();
    }
    if (registeredWorker !== undefined && registeredWorker.displayName.trim().length > 0) {
      const regName = registeredWorker.displayName.trim();
      const hasRicherHelperTitle =
        regName === registeredWorker.workerId
        && helperRule !== undefined
        && helperRule.title.trim().length > 0
        && helperRule.title.trim() !== helperRule.name;
      if (!hasRicherHelperTitle) {
        displayName = regName;
      }
    }

    let prefixes: readonly string[] | undefined;
    if (helperRule !== undefined && helperRule.prefixes.length > 0) {
      prefixes = [...helperRule.prefixes];
    }

    let matchedPrefix: string | undefined;
    if (input.matchedPrefix !== undefined && input.matchedPrefix.trim().length > 0) {
      matchedPrefix = input.matchedPrefix.trim();
    }

    let capabilities: readonly string[] | undefined;
    if (registeredWorker !== undefined && registeredWorker.capabilities.length > 0) {
      capabilities = [...registeredWorker.capabilities];
    }

    return {
      workerId: cleanWorkerId,
      displayName,
      helperName: helperRule?.name,
      prefixes,
      matchedPrefix,
      description: helperRule?.description,
      kind: helperRule?.kind,
      capabilities,
      relayMessageId: input.relayMessageId,
      forwardedAt: input.forwardedAt ?? Date.now(),
    };
  }

  /**
   * 查询指定前台机器人是否配置在 `relay.exclusive_bots` 独占直通清单中。
   * @param botId 前台机器人配置 ID。
   * @returns 命中时返回绑定的外部协同助手 workerId；未命中返回 undefined。
   */
  findExclusiveHelperForBot(botId: string): string | undefined {
    const cleanBotId = botId.trim();
    if (cleanBotId.length === 0) return undefined;

    const exclusiveRule = this.runtimeConfig.exclusiveBots.find((rule) => rule.bot === cleanBotId);
    if (exclusiveRule === undefined) return undefined;

    return exclusiveRule.helper;
  }

  /**
   * 按当前配置的 `relay.helpers`（名称、展示名与触发前缀）解析外部助手别名。
   * @param rawAlias 待匹配的外部助手名称、展示名或前缀。
   * @returns 命中的 `{ workerId, displayName }`，未命中返回 undefined。
   */
  resolveConfiguredHelper(
    rawAlias: string,
  ): { readonly workerId: string; readonly displayName: string } | undefined {
    const clean = rawAlias.trim().replace(/^@+/u, '').trim().toLowerCase();
    if (clean.length === 0) return undefined;

    for (const helper of this.runtimeConfig.helpersMeta) {
      const matchesHelper = helper.name.toLowerCase() === clean
        || helper.title.toLowerCase() === clean
        || helper.prefixes.some((prefix) => prefix.toLowerCase() === clean);
      if (matchesHelper) return { workerId: helper.name, displayName: helper.title };
    }
    return undefined;
  }

  /**
   * 查询指定前台机器人在 `relay.exclusive_bots` 中绑定的外部 AI 接管身份摘要（含 workerId 与友好中文展示名）。
   * 展示名优先级：已注册 worker 展示名（若非裸 ID） → `relay.helpers[].title` → 内置常用别名 → 原始 workerId。
   * @param botId 前台机器人配置 ID。
   * @returns 命中独占接管时返回 `{ workerId, displayName }`；普通机器人返回 undefined。
   */
  getExclusiveHelperInfo(botId: string): RelayExclusiveHelperInfo | undefined {
    const helperWorkerId = this.findExclusiveHelperForBot(botId);
    if (helperWorkerId === undefined) return undefined;

    const lowerTarget = helperWorkerId.toLowerCase();
    const helperRule = this.runtimeConfig.helpersMeta.find(
      (entry) => entry.name === helperWorkerId || entry.name.toLowerCase() === lowerTarget,
    );

    let displayName = helperWorkerId;
    const defaultAlias = DEFAULT_WEB_MENTION_ALIASES.find(
      (entry) =>
        entry.workerId.toLowerCase() === lowerTarget
        || entry.alias.toLowerCase() === lowerTarget,
    );
    if (defaultAlias !== undefined && defaultAlias.displayName.trim().length > 0) {
      displayName = defaultAlias.displayName.trim();
    }
    if (helperRule !== undefined && helperRule.title.trim().length > 0 && helperRule.title.trim() !== helperRule.name) {
      displayName = helperRule.title.trim();
    }

    const cachedDisplayName = this.workerDisplayNameCache.get(helperWorkerId)?.trim() ?? '';
    if (cachedDisplayName.length > 0) {
      const hasRicherHelperTitle =
        cachedDisplayName === helperWorkerId
        && helperRule !== undefined
        && helperRule.title.trim().length > 0
        && helperRule.title.trim() !== helperRule.name;
      if (!hasRicherHelperTitle && (cachedDisplayName !== helperWorkerId || displayName === helperWorkerId)) {
        displayName = cachedDisplayName;
      }
    }

    return {
      workerId: helperWorkerId,
      displayName,
    };
  }

  /**
   * 识别 Web / Desktop / HTTP 聊天入口发往 `relay.exclusive_bots` 独占机器人的消息（无需 `@@` 前缀），
   * 自动镜像写入当前桌面会话、入队目标外部助手并在 `/api/relay/reply` 到达后直接回写该桌面会话（单对象入参 `#783`）。
   * @param input 会话 ID、原始文本、独占机器人 ID 与可选附件入参。
   * @returns 命中独占机器人时返回派单回执；未命中返回 undefined 交由本地模型回答。
   */
  async tryDispatchExclusiveWebBot(
    input: DispatchExclusiveWebBotInput,
  ): Promise<DispatchWebMentionResult | undefined> {
    if (this.disposed || !this.initialized) return undefined;

    const helperWorkerId = this.findExclusiveHelperForBot(input.bot);
    if (helperWorkerId === undefined) return undefined;

    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return undefined;

    return this.dispatchWebToWorker({
      sessionId: cleanSessionId,
      workerId: helperWorkerId,
      rawText: input.text,
      forwardText: input.text.trim(),
      matchedPrefix: 'exclusive_bots',
      bot: input.bot,
      from: input.from,
      workspace: input.workspace,
      attachments: input.attachments,
      owner: input.owner,
      messageId: input.messageId,
      clientMsgId: input.clientMsgId,
    });
  }

  /**
   * 识别 Web / HTTP 聊天入口的 `@@agr` / `@@worker-a` / `@@worker-b` / `@@claude` 等点名消息，
   * 自动镜像写入当前会话、入队目标外部 AI 并在回信到达后回写当前会话（单对象入参 `#783`）。
   * @param input 会话 ID、原始文本、关联机器人与可选附件入参。
   * @returns 命中外部 AI 时返回派单回执；未命中有效 `@@` 点名返回 undefined 交由本地模型回答。
   */
  async tryDispatchWebMention(input: DispatchWebMentionInput): Promise<DispatchWebMentionResult | undefined> {
    if (this.disposed || !this.initialized) return undefined;

    const trimmedStart = input.text.trimStart();
    if (!trimmedStart.startsWith('@@')) return undefined;

    const resolved = await this.resolveAtMentionTarget(trimmedStart);
    if (resolved === undefined) return undefined;

    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0) return undefined;

    let forwardText = resolved.forwardedText.trim();
    if (forwardText.length === 0) {
      forwardText = input.text.trim();
    }
    let matchedPrefixText = resolved.matchedAlias;
    if (matchedPrefixText !== undefined && !matchedPrefixText.startsWith('@@')) {
      matchedPrefixText = `@@${matchedPrefixText}`;
    }

    return this.dispatchWebToWorker({
      sessionId: cleanSessionId,
      workerId: resolved.workerId,
      fallbackDisplayName: resolved.displayName,
      rawText: input.text,
      forwardText,
      matchedPrefix: matchedPrefixText,
      bot: input.bot,
      from: input.from,
      workspace: input.workspace,
      attachments: input.attachments,
      owner: input.owner,
      messageId: input.messageId,
      clientMsgId: input.clientMsgId,
    });
  }

  /**
   * 关闭指定会话名下所有仍处于 `pending` 状态的协同消息（供 `POST /api/sessions/:id/stop` 清理卡死挂单，C6 修复）。
   * @param input 目标会话 ID 与可选关单备注（`#783` 单对象入参）。
   * @returns 本次实际关闭的协同消息 ID 列表。
   */
  async closePendingMessagesForSession(input: {
    readonly sessionId: string;     /** 目标会话唯一 ID */
    readonly closeNote?: string;    /** 可选关单备注文本 */
  }): Promise<number[]> {
    const cleanSessionId = input.sessionId.trim();
    if (cleanSessionId.length === 0 || !this.initialized) return [];

    const nowMs = Date.now();
    let note = 'stopped_by_user';
    if (input.closeNote !== undefined && input.closeNote.trim().length > 0) {
      note = sanitizeRelayText(input.closeNote.trim());
    }
    const closedRows = await this.ctx.db.transaction(async (tx) => {
      const pendingRows = await tx.findMany(schema.relayMessagesTable, {
        where: { sessionId: cleanSessionId, state: 'pending' },
      });
      const updated: RelayMessageRow[] = [];
      for (const row of pendingRows) {
        await tx.updateWhere(
          schema.relayMessagesTable,
          { state: 'closed', replyText: note, repliedAt: nowMs },
          { id: row.id },
        );
        updated.push({
          ...row,
          state: 'closed',
          replyText: note,
          repliedAt: nowMs,
        });
      }
      return updated;
    });

    const closedIds: number[] = [];
    for (const closedRow of closedRows) {
      const record = toRelayMessageRecord(closedRow);
      closedIds.push(record.id);
      this.relayBotMessageMap.delete(record.id);
      this.feishuReplyMap.delete(record.id);
      if (!this.disposed) {
        this.ctx.emit('relay/message-closed', record);
      }
    }
    if (closedIds.length > 0) {
      const botsSvc = this.ctx.get('bots');
      if (botsSvc !== undefined) {
        try {
          await botsSvc.clearSessionRelayPending({
            sessionId: cleanSessionId,
            nextState: 'stopped',
          });
        } catch {
          //G 忽略单个会话状态清理异常，调用方 stop 路由会继续兜底。
        }
      }
    }
    return closedIds;
  }

  /**
   * Web / Desktop / HTTP 消息统一投递至目标外部协同节点：入队 `relay_messages`、写入 `session.meta.relayPending`、
   * 镜像记录用户消息至当前桌面会话并登记 `relayMessageId -> (sessionId, botMessageId)` 回写映射。
   * @param params 包含会话 ID、目标节点、正文、前缀标记与可选附件的内部参数对象。
   * @returns 外部 AI 派单即时回执摘要。
   */
  private async dispatchWebToWorker(params: {
    readonly sessionId: string;                          /** 当前桌面/Web 会话 ID */
    readonly workerId: string;                           /** 目标外部协同节点 ID */
    readonly fallbackDisplayName?: string;               /** 可选回退展示名 */
    readonly rawText: string;                            /** 用户输入的原始文本（镜像写入桌面会话） */
    readonly forwardText: string;                        /** 送入 relay_messages 的转发正文 */
    readonly matchedPrefix?: string;                     /** 命中的路由前缀或规则标识 */
    readonly bot?: string;                               /** 关联前台机器人 ID */
    readonly from?: string;                              /** 发送方标识 */
    readonly workspace?: string;                         /** 绑定工作区名 */
    readonly attachments?: readonly ChatAttachment[];    /** 可选聊天附件清单 */
    readonly owner?: SessionOwnerMeta;                   /** 可选服务端注入的新建会话只读归属信息 */
    readonly messageId?: string;                         /** 可选预分配 messages 表主键 ID */
    readonly clientMsgId?: string;                       /** 可选客户端幂等消息 ID */
  }): Promise<DispatchWebMentionResult> {
    const nowMs = Date.now();
    const senderTag = params.from?.trim() || `web:${params.sessionId}`;
    const safeRelayAttachments = relayAttachments.extractSafeRelayAttachmentsFromChat(
      params.attachments,
      MAX_ATTACHMENTS_PER_MSG,
    );
    let forwardText = params.forwardText.trim();
    if (forwardText.length === 0) {
      forwardText = params.rawText.trim();
    }

    let relayAttachmentsArg: readonly ValidateAttachmentInput[] | undefined;
    if (safeRelayAttachments.length > 0) {
      relayAttachmentsArg = safeRelayAttachments;
    }
    const enqueued = await this.enqueueInbound({
      toWorker: params.workerId,
      fromWorker: `web:${params.sessionId}`,
      sessionId: params.sessionId,
      text: forwardText,
      direction: 'inbound',
      attachments: relayAttachmentsArg,
      createdAt: nowMs,
    });

    const relayPending = await this.buildRelayPendingMeta({
      workerId: params.workerId,
      fallbackDisplayName: params.fallbackDisplayName,
      matchedPrefix: params.matchedPrefix,
      relayMessageId: enqueued.id,
      forwardedAt: nowMs,
    });

    let botMessageId = '';
    const botsSvc = this.ctx.get('bots');
    if (botsSvc !== undefined) {
      const mirrored = await botsSvc.mirrorInboundMessage({
        sessionId: params.sessionId,
        bot: params.bot,
        text: params.rawText.trim(),
        from: senderTag,
        channel: 'http',
        workspace: params.workspace,
        attachments: params.attachments,
        relayPending,
        createdAt: nowMs,
        owner: params.owner,
        messageId: params.messageId,
        clientMsgId: params.clientMsgId,
      });
      botMessageId = mirrored.messageId;
    }

    this.rememberRelayBotMessageLink({
      relayMessageId: enqueued.id,
      sessionId: params.sessionId,
      botMessageId,
    });

    return {
      workerId: params.workerId,
      workerDisplayName: relayPending.displayName,
      relayMessageId: enqueued.id,
      botMessageId,
      ackText: `已转发给外部 AI「${relayPending.displayName}」，正在等待回复...`,
    };
  }

  /**
   * 写入或刷新协同消息 ID 到 `(sessionId, botMessageId)` 的有界 LRU 映射。
   * @param entry 包含协同消息 ID、会话 ID 与消息行主键的单对象入参。
   */
  private rememberRelayBotMessageLink(entry: {
    readonly relayMessageId: number;    /** 协同消息整数 ID */
    readonly sessionId: string;         /** 所属会话 ID */
    readonly botMessageId: string;      /** 镜像写入的 bot_messages 主键 ID */
  }): void {
    this.relayBotMessageMap.delete(entry.relayMessageId);
    this.relayBotMessageMap.set(entry.relayMessageId, {
      sessionId: entry.sessionId,
      botMessageId: entry.botMessageId,
    });
    while (this.relayBotMessageMap.size > MAX_FEISHU_REPLY_CONTEXT_ENTRIES) {
      const oldest = this.relayBotMessageMap.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.relayBotMessageMap.delete(oldest);
    }
  }

  /**
   * 解析 `@@<别名>` 点名字符串或 `relay_send` 目标别名对应的外部协同节点。
   * 优先级：配置 helpers → 数据库已注册 relay_workers → 内置语义别名映射（agr/worker-a/worker-b/claude/codex）。
   * @param rawMentionOrText 以 `@@` 开头或裸目标别名字符串。
   * @returns 命中的 `{ workerId, displayName, matchedAlias, forwardedText }`；未命中返回 undefined。
   */
  private async resolveAtMentionTarget(rawMentionOrText: string): Promise<
    | {
        readonly workerId: string;         /** 命中协同节点 ID */
        readonly displayName: string;      /** 展示名称 */
        readonly matchedAlias?: string;    /** 命中点名别名 */
        readonly forwardedText: string;    /** 剥离点名后的消息正文 */
      }
    | undefined
  > {
    const trimmed = rawMentionOrText.trimStart();
    if (!trimmed.startsWith('@@')) return undefined;

    const afterAt = trimmed.slice(2);
    if (afterAt.length === 0) return undefined;

    const registeredWorkers = await this.listWorkers({ autoSweep: false });
    const candidates: Array<{
      readonly alias: string;          /** 点名匹配词 */
      readonly workerId: string;       /** 目标节点 ID */
      readonly displayName: string;    /** 节点展示名 */
    }> = [];

    //M 1. 优先采集配置 helpers 与其语义同义词。
    for (const helper of this.runtimeConfig.helpersMeta) {
      candidates.push({ alias: helper.name, workerId: helper.name, displayName: helper.title });
      if (helper.title.length > 0 && helper.title !== helper.name) {
        candidates.push({ alias: helper.title, workerId: helper.name, displayName: helper.title });
      }
      for (const prefix of helper.prefixes) {
        candidates.push({ alias: prefix, workerId: helper.name, displayName: helper.title });
      }
      for (const group of WORKER_SYNONYM_GROUPS) {
        const lowerName = helper.name.toLowerCase();
        const lowerTitle = helper.title.toLowerCase();
        const hitGroup = group.some((token) => lowerName.includes(token) || lowerTitle.includes(token));
        if (hitGroup) {
          for (const syn of group) {
            candidates.push({ alias: syn, workerId: helper.name, displayName: helper.title });
          }
        }
      }
    }

    //M 2. 补充数据库中已注册的外部协同节点及其显示名/同义词。
    for (const worker of registeredWorkers) {
      candidates.push({ alias: worker.workerId, workerId: worker.workerId, displayName: worker.displayName });
      if (worker.displayName.length > 0 && worker.displayName !== worker.workerId) {
        candidates.push({ alias: worker.displayName, workerId: worker.workerId, displayName: worker.displayName });
      }
      for (const group of WORKER_SYNONYM_GROUPS) {
        const lowerId = worker.workerId.toLowerCase();
        const lowerDisp = worker.displayName.toLowerCase();
        const hitGroup = group.some((token) => lowerId.includes(token) || lowerDisp.includes(token));
        if (hitGroup) {
          for (const syn of group) {
            candidates.push({ alias: syn, workerId: worker.workerId, displayName: worker.displayName });
          }
        }
      }
    }

    //M 3. 补齐默认兜底别名（@@agr / @@worker-a / @@worker-b / @@assistant / @@claude / @@codex）。
    for (const defEntry of DEFAULT_WEB_MENTION_ALIASES) {
      candidates.push(defEntry);
    }

    candidates.sort((left, right) => right.alias.length - left.alias.length);
    for (const candidate of candidates) {
      const aliasLen = candidate.alias.length;
      if (aliasLen === 0 || afterAt.length < aliasLen) {
        continue;
      }
      const headSlice = afterAt.slice(0, aliasLen);
      if (headSlice.toLowerCase() !== candidate.alias.toLowerCase()) {
        continue;
      }
      if (!/\p{Script=Han}$/u.test(candidate.alias)) {
        const nextChar = afterAt.charAt(aliasLen);
        if (nextChar !== '' && !/\p{Script=Han}/u.test(nextChar) && /[\p{L}\p{N}_-]/u.test(nextChar)) {
          continue;
        }
      }
      return {
        workerId: candidate.workerId,
        displayName: candidate.displayName,
        matchedAlias: candidate.alias,
        forwardedText: afterAt.slice(aliasLen).trimStart(),
      };
    }

    const tokenMatch = /^([A-Za-z0-9._-]{2,64})(?=$|\s|\p{Script=Han}|[^\p{L}\p{N}_-])/u.exec(afterAt);
    if (tokenMatch !== null) {
      const token = tokenMatch[1];
      return {
        workerId: token,
        displayName: token,
        matchedAlias: token,
        forwardedText: afterAt.slice(token.length).trimStart(),
      };
    }
    return undefined;
  }

  /**
   * 将飞书入站事件携带的附件清单划分为符合 SEC-05 的 Relay 附件与全量 Bot ChatAttachment 附件。
   * @param rawAttachments 事件总线透传的原始附件数组。
   * @returns 安全分组后的两组附件列表。
   */
  private extractFeishuEventAttachments(rawAttachments: unknown): {
    readonly relayAttachments: ValidateAttachmentInput[];    /** 符合 SEC-05 白名单的 Relay 附件列表 */
    readonly botAttachments: ChatAttachment[];               /** 适配 Bot 会话的附件列表 */
  } {
    const relayAttachments: ValidateAttachmentInput[] = [];
    const botAttachments: ChatAttachment[] = [];
    if (!Array.isArray(rawAttachments)) return { relayAttachments, botAttachments };

    for (let idx = 0; idx < rawAttachments.length; idx += 1) {
      const entry: unknown = rawAttachments[idx];
      if (!checks.isRecord(entry)) {
        continue;
      }

      let rawMime = '';
      if (typeof entry.mimeType === 'string') {
        rawMime = entry.mimeType;
      }
      const normalizedMime = rawMime.split(';')[0].trim().toLowerCase();
      let sizeBytes = 0;
      if (typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes)) {
        sizeBytes = Math.floor(entry.sizeBytes);
      }
      let rawName = `att_${String(idx + 1)}`;
      if (typeof entry.name === 'string' && entry.name.trim().length > 0) {
        rawName = entry.name.trim();
      }
      let candidateRelPath = rawName;
      if (typeof entry.relPath === 'string' && entry.relPath.trim().length > 0) {
        candidateRelPath = entry.relPath.trim();
      }

      if (
        sizeBytes > 0
        && sizeBytes <= security.MAX_REMOTE_MEDIA_BYTES
        && security.ALLOWED_MEDIA_MIMES.has(normalizedMime)
        && !checks.isAbsoluteOrDrivePath(candidateRelPath)
        && !candidateRelPath.includes('..')
      ) {
        let sha256: string | undefined;
        if (typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256.trim())) {
          sha256 = entry.sha256.trim().toLowerCase();
        }
        if (relayAttachments.length < MAX_ATTACHMENTS_PER_MSG) {
          relayAttachments.push({
            name: candidateRelPath,
            mimeType: normalizedMime,
            sizeBytes,
            sha256,
          });
        }
      }

      if (botAttachments.length < 8) {
        let attKind: 'image' | 'file' = 'file';
        if (entry.kind === 'image') {
          attKind = 'image';
        }
        let attId = `fs_att_${String(idx + 1)}`;
        if (typeof entry.id === 'string' && entry.id.trim().length > 0) {
          attId = entry.id.trim();
        }
        const botItem: { -readonly [K in keyof ChatAttachment]: ChatAttachment[K] } = {
          id: attId,
          name: rawName,
          mimeType: normalizedMime || 'application/octet-stream',
          size: Math.max(0, sizeBytes),
          kind: attKind,
        };
        if (attKind === 'image' && typeof entry.dataUrl === 'string' && entry.dataUrl.trim().length > 0) {
          botItem.dataUrl = entry.dataUrl.trim();
        }
        if (typeof entry.textPreview === 'string' && entry.textPreview.trim().length > 0) {
          botItem.textPreview = entry.textPreview;
        }
        botAttachments.push(botItem);
      }
    }
    return { relayAttachments, botAttachments };
  }

  /**
   * 处理飞书 `/relay on|off|auto|status [worker]` 运行时开关控制指令（仅 `isOwner === true` 可变更模式）。
   * @param input 指令原文、聊天、应用、发送者权限及关联消息元数据。
   * @returns 命中并处理 `/relay` 指令返回 true；非指令返回 false。
   */
  private async tryHandleFeishuRelayCommand(input: {
    readonly appId: string;                /** 来源飞书应用 ID */
    readonly botId: string;                /** 目标前台机器人 ID */
    readonly chatId: string;               /** 飞书聊天 ID */
    readonly isOwner: boolean;             /** 发送者是否为老板 */
    readonly sessionId?: string;           /** 可选关联会话 ID */
    readonly replyToMessageId?: string;    /** 可选原飞书消息 ID */
    readonly strippedText: string;         /** 剥离前导噪声后的指令候选文本 */
  }): Promise<boolean> {
    const match = FEISHU_RELAY_CMD_RE.exec(input.strippedText.trim());
    if (match === null) return false;

    const action = (match[1] ?? 'status').trim().toLowerCase();
    const explicitWorker = match[2]?.trim();
    const currentState = this.getFeishuRelayMode({ appId: input.appId, chatId: input.chatId });
    let replyText = '';

    if (action === 'status') {
      let targetSuffix = '';
      if (currentState.directWorker !== undefined) {
        targetSuffix = `（直通目标：${currentState.directWorker}）`;
      }
      replyText = `当前会话 Relay 直通模式：${currentState.mode}${targetSuffix}`;
    }

    if (action !== 'status' && !input.isOwner) {
      replyText = '权限不足：仅老板/管理员身份允许执行 /relay 模式切换。';
    }

    if (action !== 'status' && input.isOwner) {
      if (action === 'off') {
        this.setFeishuRelayMode({ appId: input.appId, chatId: input.chatId, mode: 'off' });
        replyText = '已关闭当前会话 Relay 直通（后续消息仅由本地机器人处理）。';
      }
      if (action === 'auto') {
        this.setFeishuRelayMode({ appId: input.appId, chatId: input.chatId, mode: 'auto' });
        replyText = '已恢复当前会话 Relay 自动路由模式（auto，按规则与前缀路由）。';
      }
      if (action === 'on') {
        let resolvedWorker: string | undefined = explicitWorker;
        if (resolvedWorker === undefined || resolvedWorker.length === 0) {
          resolvedWorker = this.resolveDefaultDirectWorkerForBot(input.botId, input.chatId);
        }
        const nextMode = this.setFeishuRelayMode({
          appId: input.appId,
          chatId: input.chatId,
          mode: 'on',
          directWorker: resolvedWorker,
        });
        let targetNote = '默认外部节点';
        if (nextMode.directWorker !== undefined) {
          targetNote = nextMode.directWorker;
        }
        replyText = `已开启当前会话 Relay 强制直通模式（on -> ${targetNote}）。`;
      }
    }

    await this.ctx.serial('channel/send', {
      source: 'relay',
      messageId: 0,
      sessionId: input.sessionId ?? null,
      originSessionId: null,
      forkFromNodeId: null,
      taskId: null,
      fromWorker: 'relay',
      toWorker: `feishu:${input.chatId}`,
      text: replyText,
      attachments: [],
      channel: 'feishu',
      appId: input.appId || undefined,
      chatId: input.chatId,
      replyToMessageId: input.replyToMessageId,
    });
    return true;
  }

  /**
   * 在 `/relay on` 未显式指定节点时，按配置为当前机器人/群聊推导最匹配的直通外部 AI。
   * @param botId 前台机器人 ID。
   * @param chatId 飞书聊天 ID。
   * @returns 匹配到的默认外部 workerId；无匹配返回 undefined。
   */
  private resolveDefaultDirectWorkerForBot(botId: string, chatId: string): string | undefined {
    const cfg = this.runtimeConfig;
    const exclusiveRule = cfg.exclusiveBots.find((rule) => rule.bot === botId);
    if (exclusiveRule !== undefined) return exclusiveRule.helper;

    const p2pRule = cfg.ownerP2pDirect.find((rule) => rule.bot === botId);
    if (p2pRule !== undefined) return p2pRule.helper;

    const groupRule = cfg.ownerGroupDirect.find((rule) => rule.chatId === chatId && rule.bot === botId);
    if (groupRule !== undefined) return groupRule.helper;

    if (cfg.feishuDirectWorker.length > 0) return cfg.feishuDirectWorker;
    if (cfg.helpersMeta.length > 0) return cfg.helpersMeta[0].name;

    return undefined;
  }

  /**
   * 将飞书直通消息的回发与身份上下文写入有界 LRU 内存映射（上限 1000 条，超限淘汰最旧条目）。
   * @param entry 包含协同消息 ID、飞书应用 ID、机器人、聊天与发送者身份的单对象入参。
   */
  private rememberFeishuReplyContext(entry: {
    readonly messageId: number;                /** 协同消息整数 ID */
    readonly appId: string;                    /** 来源飞书应用 ID */
    readonly botId: string;                    /** 命中的飞书前台机器人 ID */
    readonly chatId: string;                   /** 飞书聊天 ID */
    readonly chatType: string;                 /** 聊天类型（p2p / group） */
    readonly isOwner: boolean;                 /** 是否为老板本人发送 */
    readonly senderOpenId: string;             /** 发送者 open_id */
    readonly matchedRule: string;              /** 命中的路由规则标识 */
    readonly replyToMessageId?: string;        /** 可选原飞书消息 ID */
    readonly sessionId?: string;               /** 可选关联会话 ID */
    readonly botMessageId?: string;            /** 可选镜像 bot_messages 主键 ID */
    readonly placeholderMessageId?: string;    /** 可选占位回执消息 ID */
  }): void {
    if (this.feishuReplyMap.has(entry.messageId)) {
      this.feishuReplyMap.delete(entry.messageId);
    }
    this.feishuReplyMap.set(entry.messageId, {
      appId: entry.appId,
      botId: entry.botId,
      chatId: entry.chatId,
      chatType: entry.chatType,
      isOwner: entry.isOwner,
      senderOpenId: entry.senderOpenId,
      matchedRule: entry.matchedRule,
      replyToMessageId: entry.replyToMessageId,
      sessionId: entry.sessionId,
      botMessageId: entry.botMessageId,
      placeholderMessageId: entry.placeholderMessageId,
    });
    while (this.feishuReplyMap.size > MAX_FEISHU_REPLY_CONTEXT_ENTRIES) {
      const oldestKey = this.feishuReplyMap.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }

      this.feishuReplyMap.delete(oldestKey);
    }
  }

  /**
   * 为飞书来源的协同消息快照补充只读 `feishuMeta`（优先读内存 LRU，重启丢失缓存后从 `fromWorker` 还原）。
   * @param record 脱敏后的协同消息快照。
   * @returns 附带 `feishuMeta` 的协同消息快照；非飞书来源原样返回。
   */
  private attachFeishuMeta(record: RelayMessageRecord): RelayMessageRecord {
    if (!record.fromWorker.startsWith(FEISHU_FROM_WORKER_PREFIX)) return record;

    const cached = this.feishuReplyMap.get(record.id);
    if (cached !== undefined) {
      let appId: string | undefined;
      if (cached.appId.length > 0) {
        appId = cached.appId;
      }
      let botId: string | undefined;
      if (cached.botId.length > 0) {
        botId = cached.botId;
      }
      let chatType: string | undefined;
      if (cached.chatType.length > 0) {
        chatType = cached.chatType;
      }
      let senderOpenId: string | undefined;
      if (cached.senderOpenId.length > 0) {
        senderOpenId = cached.senderOpenId;
      }
      let matchedRule: string | undefined;
      if (cached.matchedRule.length > 0) {
        matchedRule = cached.matchedRule;
      }
      return {
        ...record,
        feishuMeta: {
          appId,
          botId,
          chatId: cached.chatId,
          chatType,
          isOwner: cached.isOwner,
          senderOpenId,
          matchedRule,
        },
      };
    }

    const parsed = parseFeishuFromWorker(record.fromWorker);
    if (parsed === undefined) return record;

    return {
      ...record,
      feishuMeta: {
        appId: parsed.appId,
        chatId: parsed.chatId,
      },
    };
  }

  /**
   * 按运行时模式开关（on/off/auto）与多级严格优先级解析飞书入站消息的目标协同节点：
   * `exclusive_bots` > `sender_p2p_direct` > `helpers[].prefixes`（默认仅老板） >
   * `owner_p2p_direct` > `owner_group_direct` > `feishuDirectWorker`。
   * @param params 包含应用 ID、机器人 ID、机器人名、聊天 ID、聊天类型、发送者 open_id、是否老板与正文文本的单对象入参。
   * @returns 命中的路由结果；未命中任何规则或被 `/relay off` 关闭时返回 undefined。
   */
  private resolveFeishuRoute(params: {
    readonly appId?: string;          /** 入站飞书应用 ID */
    readonly botId: string;           /** 入站飞书前台机器人 ID */
    readonly botName?: string;        /** 可选入站机器人展示名 */
    readonly chatId: string;          /** 入站飞书聊天 ID */
    readonly chatType: string;        /** 聊天类型（p2p / group） */
    readonly senderOpenId: string;    /** 发送者飞书 open_id */
    readonly isOwner: boolean;        /** 发送者是否为老板 */
    readonly text: string;            /** 提取纯化后的正文 */
  }): FeishuRouteResolution | undefined {
    const modeState = this.getFeishuRelayMode({ appId: params.appId, chatId: params.chatId });
    if (modeState.mode === 'off') return undefined;

    const cfg = this.runtimeConfig;
    const extraBotLabels: string[] = [];
    if (params.botName !== undefined && params.botName.trim().length > 0) {
      extraBotLabels.push(params.botName.trim());
    }

    //M 第 1 级：独占机器人直通（命中 botId 即锁定，不受 isOwner 或其他前缀干扰）。
    if (params.botId.length > 0) {
      const exclusiveRule = cfg.exclusiveBots.find((rule) => rule.bot === params.botId);
      if (exclusiveRule !== undefined) {
        return { targetWorker: exclusiveRule.helper, matchedRule: 'exclusive_bots', isLegacyDirect: false };
      }
    }

    //M 第 1.5 级：按发送者 open_id 精确匹配指定机器人私聊免前缀直通（高于前缀与老板私聊直通）。
    if (params.chatType === 'p2p' && params.botId.length > 0 && params.senderOpenId.length > 0) {
      const senderRule = cfg.senderP2pDirect.find(
        (rule) => rule.bot === params.botId && rule.openId === params.senderOpenId,
      );
      if (senderRule !== undefined) {
        return { targetWorker: senderRule.helper, matchedRule: 'sender_p2p_direct', isLegacyDirect: false };
      }
    }

    //M 第 2 级：外部助手前缀路由（安全护盾：默认仅老板可触发，需显式开启 non_owner_prefix_routing 才放行非老板）。
    if (params.isOwner || cfg.nonOwnerPrefixRouting) {
      const prefixHit = matchHelperPrefixRule({
        compiledPrefixes: cfg.compiledPrefixes,
        text: params.text,
        extraBotLabels,
      });
      if (prefixHit !== undefined) {
        return {
          targetWorker: prefixHit.helperName,
          matchedRule: 'helpers.prefixes',
          matchedPrefix: prefixHit.matchedPrefix,
          isLegacyDirect: false,
        };
      }
    }

    //M 第 3 级：仅老板私聊指定机器人免前缀直通。
    if (params.isOwner && params.chatType === 'p2p' && params.botId.length > 0) {
      const p2pRule = cfg.ownerP2pDirect.find((rule) => rule.bot === params.botId);
      if (p2pRule !== undefined) {
        return { targetWorker: p2pRule.helper, matchedRule: 'owner_p2p_direct', isLegacyDirect: false };
      }
    }

    //M 第 4 级：指定群聊直通（group_direct 全员免前缀直通；owner_group_direct 仅老板生效）。
    if (params.chatId.length > 0 && params.botId.length > 0) {
      const anyGroupRule = cfg.groupDirect.find((r) => r.chatId === params.chatId && r.bot === params.botId);
      if (anyGroupRule !== undefined) {
        return { targetWorker: anyGroupRule.helper, matchedRule: 'group_direct', isLegacyDirect: false };
      }
      if (params.isOwner) {
        const groupRule = cfg.ownerGroupDirect.find((r) => r.chatId === params.chatId && r.bot === params.botId);
        if (groupRule !== undefined) {
          return { targetWorker: groupRule.helper, matchedRule: 'owner_group_direct', isLegacyDirect: false };
        }
      }
    }

    //M 第 5 级：向后兼容旧版 feishuDirectWorker（受 feishuOwnerOnly 与 feishuBotIds 约束）。
    if (cfg.feishuDirectWorker.length > 0) {
      const ownerMatched = !cfg.feishuOwnerOnly || params.isOwner;
      const botMatched = cfg.feishuBotIds.size === 0 || cfg.feishuBotIds.has(params.botId);
      if (ownerMatched && botMatched) {
        return { targetWorker: cfg.feishuDirectWorker, matchedRule: 'feishu_direct_worker', isLegacyDirect: true };
      }
    }

    //M 若当前聊天被显式设为 `/relay on` 且尚未命中以上 5 级，则强制直通到绑定的默认外部节点。
    if (modeState.mode === 'on') {
      const defaultWorker = this.resolveDefaultDirectWorkerForBot(params.botId, params.chatId);
      const fallbackWorker = modeState.directWorker ?? defaultWorker;
      if (fallbackWorker !== undefined && fallbackWorker.length > 0) {
        return { targetWorker: fallbackWorker, matchedRule: 'relay_mode_on', isLegacyDirect: false };
      }
    }
    return undefined;
  }

  /**
   * 响应右侧 `channel/after-receive` 事件：先处理 `/relay on|off|auto|status` 运行时开关指令，
   * 再按五级直通与前缀路由矩阵分派飞书入站消息，镜像写入 `bot_sessions`/`bot_messages` 后置 `event.handled = true`。
   * @param rawEvent 渠道广播的入站标准化事件对象。
   */
  private async handleFeishuAfterReceive(rawEvent: unknown): Promise<void> {
    if (this.disposed || !this.initialized) return;
    if (!checks.isRecord(rawEvent) || rawEvent.channel !== 'feishu') return;
    if (rawEvent.handled === true || rawEvent.listenOnly === true) return;

    let chatId = '';
    if (typeof rawEvent.chatId === 'string') {
      chatId = rawEvent.chatId.trim();
    }
    let text = '';
    if (typeof rawEvent.text === 'string') {
      text = rawEvent.text.trim();
    }
    if (chatId.length === 0 || text.length === 0) return;

    let appId = '';
    if (typeof rawEvent.appId === 'string') {
      appId = rawEvent.appId.trim();
    }
    let botId = '';
    if (typeof rawEvent.botId === 'string') {
      botId = rawEvent.botId.trim();
    }
    let botName: string | undefined;
    if (typeof rawEvent.botName === 'string' && rawEvent.botName.trim().length > 0) {
      botName = rawEvent.botName.trim();
    }
    let chatType = '';
    if (typeof rawEvent.chatType === 'string') {
      chatType = rawEvent.chatType.trim().toLowerCase();
    }
    let senderOpenId = '';
    if (typeof rawEvent.senderOpenId === 'string') {
      senderOpenId = rawEvent.senderOpenId.trim();
    }
    const isOwner = rawEvent.isOwner === true;

    let sessionId: string | undefined;
    if (typeof rawEvent.sessionId === 'string' && rawEvent.sessionId.trim().length > 0) {
      sessionId = rawEvent.sessionId.trim();
    }
    let replyToMessageId: string | undefined;
    if (typeof rawEvent.messageId === 'string' && rawEvent.messageId.trim().length > 0) {
      replyToMessageId = rawEvent.messageId.trim();
    }

    const botLabels: string[] = [];
    if (botName !== undefined) {
      botLabels.push(botName);
    }
    const cleanCommandCandidate = stripLeadingFeishuNoise(text, botLabels);
    const handledRelayCmd = await this.tryHandleFeishuRelayCommand({
      appId,
      botId,
      chatId,
      isOwner,
      sessionId,
      replyToMessageId,
      strippedText: cleanCommandCandidate,
    });
    if (handledRelayCmd) {
      rawEvent.handled = true;
      return;
    }

    const routeResolution = this.resolveFeishuRoute({
      appId,
      botId,
      botName,
      chatId,
      chatType,
      senderOpenId,
      isOwner,
      text,
    });
    if (routeResolution === undefined) return;

    //M 新五级规则在 appId 非空时写入 feishu:<appId>:<chatId>，旧第 5 级保持 feishu:<chatId> 零回归。
    let fromWorker = `${FEISHU_FROM_WORKER_PREFIX}${chatId}`;
    if (!routeResolution.isLegacyDirect && appId.length > 0) {
      fromWorker = `${FEISHU_FROM_WORKER_PREFIX}${appId}:${chatId}`;
    }

    const extractedAttachments = this.extractFeishuEventAttachments(rawEvent.attachments);
    let relayAttachmentsArg: readonly ValidateAttachmentInput[] | undefined;
    if (extractedAttachments.relayAttachments.length > 0) {
      relayAttachmentsArg = extractedAttachments.relayAttachments;
    }

    let botAttachmentsArg: readonly ChatAttachment[] | undefined;
    if (extractedAttachments.botAttachments.length > 0) {
      botAttachmentsArg = extractedAttachments.botAttachments;
    }

    const nowMs = Date.now();
    const enqueued = await this.enqueueInbound({
      toWorker: routeResolution.targetWorker,
      fromWorker,
      sessionId,
      text,
      direction: 'inbound',
      attachments: relayAttachmentsArg,
      createdAt: nowMs,
    });

    const inboundPersonFolder = this.resolveFeishuInboundPersonFolder({
      isOwner,
      botId,
      senderOpenId,
      matchedRule: routeResolution.matchedRule,
      targetWorker: routeResolution.targetWorker,
    });
    this.appendFeishuChatTranscript({
      kind: 'inbound',
      personFolder: inboundPersonFolder,
      targetWorker: routeResolution.targetWorker,
      messageId: enqueued.id,
      timestampMs: nowMs,
      text: enqueued.text,
      senderOpenId,
      isOwner,
    });

    const relayPending = await this.buildRelayPendingMeta({
      workerId: routeResolution.targetWorker,
      matchedPrefix: routeResolution.matchedPrefix,
      relayMessageId: enqueued.id,
      forwardedAt: nowMs,
    });

    let mirroredBotMessageId: string | undefined;
    const botsSvc = this.ctx.get('bots');
    if (botsSvc !== undefined && sessionId !== undefined) {
      try {
        let senderTag = 'feishu:unknown';
        if (senderOpenId.length > 0) {
          senderTag = `feishu:${senderOpenId}`;
        }
        const mirrored = await botsSvc.mirrorInboundMessage({
          sessionId,
          bot: botId || undefined,
          text,
          from: senderTag,
          channel: 'feishu',
          attachments: botAttachmentsArg,
          relayPending,
          createdAt: nowMs,
        });
        mirroredBotMessageId = mirrored.messageId;
      } catch (mirrorErr: unknown) {
        console.warn(`[relay] 飞书 Relay 入站镜像写入 bots 会话失败：${sessionHelpers.getErrorSummary(mirrorErr)}`);
      }
    }

    if (sessionId !== undefined && mirroredBotMessageId !== undefined) {
      this.rememberRelayBotMessageLink({
        relayMessageId: enqueued.id,
        sessionId,
        botMessageId: mirroredBotMessageId,
      });
    }

    let placeholderMessageId: string | undefined;
    if (this.runtimeConfig.feishuPlaceholder !== false) {
      const feishuSvc = this.ctx.get('feishu');
      if (feishuSvc !== undefined) {
        try {
          let placeholderText = `⏳ 已转发给外部 AI「${routeResolution.targetWorker}」，请稍候...`;
          if (typeof this.runtimeConfig.feishuPlaceholder === 'string') {
            placeholderText = this.runtimeConfig.feishuPlaceholder;
          }
          const sentPlaceholder = await feishuSvc.sendReply({
            appId: appId || undefined,
            chatId,
            sessionId,
            replyToMessageId,
            text: placeholderText,
          });
          if (sentPlaceholder.messageIds.length > 0) {
            placeholderMessageId = sentPlaceholder.messageIds[0];
          }
        } catch {
          //G 占位提示发送失败静默降级，绝不阻断 Relay 主流程。
        }
      }
    }

    this.rememberFeishuReplyContext({
      messageId: enqueued.id,
      appId,
      botId,
      chatId,
      chatType,
      isOwner,
      senderOpenId,
      matchedRule: routeResolution.matchedRule,
      replyToMessageId,
      sessionId,
      botMessageId: mirroredBotMessageId,
      placeholderMessageId,
    });
    rawEvent.handled = true;
  }

  /**
   * 按统一三档身份规则解析飞书入站消息的 per-person 归档目录名（零硬编码）：
   * 1. `isOwner === true` -> `master`；
   * 2. 命中 `sender_p2p_direct` 或配置表匹配 `(botId, senderOpenId)` -> `<safeHelperName>`；
   * 3. 其余外部访客 -> `guest_<safeOpenId>`。
   * @param input 老板标识、机器人 ID、发送者 open_id、命中规则与目标节点（单对象入参 `#783`）。
   * @returns SEC-03 安全单段目录名。
   */
  private resolveFeishuInboundPersonFolder(input: {
    readonly isOwner: boolean;        /** 是否老板本人发送 */
    readonly botId: string;           /** 命中的飞书前台机器人 ID */
    readonly senderOpenId: string;    /** 发送者飞书 open_id */
    readonly matchedRule: string;     /** 本条消息命中的路由规则 */
    readonly targetWorker: string;    /** 命中的目标协同节点 ID */
  }): string {
    if (input.isOwner) return 'master';

    if (input.matchedRule === 'sender_p2p_direct') {
      return sanitizeFeishuPersonFolderSegment(input.targetWorker);
    }

    if (input.botId.length > 0 && input.senderOpenId.length > 0) {
      const matchedRule = this.runtimeConfig.senderP2pDirect.find(
        (rule) => rule.bot === input.botId && rule.openId === input.senderOpenId,
      );
      if (matchedRule !== undefined) return sanitizeFeishuPersonFolderSegment(matchedRule.helper);
    }
    return formatFeishuGuestFolderSegment(input.senderOpenId);
  }

  /**
   * 为飞书来源的协同回执解析 per-person 归档目录名（优先复用内存 LRU 上下文，重启冷缓存后按规则兜底还原）。
   * @param input 已回执消息记录与可选内存飞书上下文（单对象入参 `#783`）。
   * @returns SEC-03 安全单段目录名；非飞书来源返回 undefined。
   */
  private resolveFeishuReplyPersonFolder(input: {
    readonly repliedMessage: RelayMessageRecord;              /** 已回执的协同消息记录 */
    readonly cachedCtx: FeishuReplyContext | undefined;       /** 可选内存飞书回发上下文 */
  }): string | undefined {
    const isFeishuSource =
      input.cachedCtx !== undefined
      || input.repliedMessage.fromWorker.startsWith(FEISHU_FROM_WORKER_PREFIX);
    if (!isFeishuSource) return undefined;

    if (input.cachedCtx !== undefined) {
      return this.resolveFeishuInboundPersonFolder({
        isOwner: input.cachedCtx.isOwner,
        botId: input.cachedCtx.botId,
        senderOpenId: input.cachedCtx.senderOpenId,
        matchedRule: input.cachedCtx.matchedRule,
        targetWorker: input.repliedMessage.toWorker,
      });
    }

    const targetWorker = input.repliedMessage.toWorker;
    if (this.runtimeConfig.senderP2pDirect.some((rule) => rule.helper === targetWorker)) {
      return sanitizeFeishuPersonFolderSegment(targetWorker);
    }

    const isOwnerConfiguredWorker =
      this.runtimeConfig.ownerP2pDirect.some((rule) => rule.helper === targetWorker)
      || this.runtimeConfig.ownerGroupDirect.some((rule) => rule.helper === targetWorker)
      || (this.runtimeConfig.feishuOwnerOnly && this.runtimeConfig.feishuDirectWorker === targetWorker)
      || (
        !this.runtimeConfig.nonOwnerPrefixRouting
        && this.runtimeConfig.helpersMeta.some((helper) => helper.name === targetWorker)
      );
    if (isOwnerConfiguredWorker) return 'master';

    return 'guest_unknown';
  }

  /**
   * 为飞书直通入站与回信追加人类可读本地 Markdown 对话记录：
   * `<dataDir>/channels/feishu/chats/<personFolder>/<YYYY-MM-DD>.md`（SEC-02 脱敏 + SEC-03 路径约束）。
   * @param input 包含方向、成员目录、目标节点、消息 ID、时间戳、正文与身份信息的单对象入参。
   */
  private appendFeishuChatTranscript(input: {
    readonly kind: 'inbound' | 'outbound';    /** 记录方向（入站消息或节点回信） */
    readonly personFolder: string;            /** 已解析的成员单段目录名（master / helper / guest_*） */
    readonly targetWorker: string;            /** 目标协同节点 ID */
    readonly messageId: number;               /** 协同消息整数 ID */
    readonly timestampMs: number;             /** 毫秒时间戳 */
    readonly text: string;                    /** 待落盘正文（自动经 SEC-02 脱敏） */
    readonly senderOpenId?: string;           /** 可选入站用户飞书 open_id */
    readonly isOwner?: boolean;               /** 可选入站是否为老板本人 */
    readonly isFollowUp?: boolean;            /** 可选是否为异步续发跟进回复 */
  }): void {
    try {
      const safeFolder = sanitizeFeishuPersonFolderSegment(input.personFolder);
      const safeWorker = sanitizeFeishuPersonFolderSegment(input.targetWorker);
      const personDir = resolveResourcesRuntimeDir(this.ctx.resources, `channels/feishu/chats/${safeFolder}`);
      if (personDir === undefined) return;

      const personDirReal = fs.realpathSync(personDir);
      const { dateStr, timeStr } = formatLocalDateStamp(input.timestampMs);
      const filePath = path.resolve(personDirReal, `${dateStr}.md`);
      if (path.dirname(filePath) !== personDirReal) return;

      const safeText = sanitizeRelayText(input.text).trim();
      let entryText = '';
      if (input.kind === 'inbound') {
        let senderLabel = 'unknown';
        if (input.senderOpenId !== undefined) {
          const cleanSender = input.senderOpenId.replace(/[\r\n`]+/gu, '').trim();
          if (cleanSender.length > 0) {
            senderLabel = cleanSender;
          }
        }
        let senderRole = '用户';
        if (input.isOwner === true) {
          senderRole = '老板';
        }
        const inboundHeader = `### [${timeStr}] ${senderRole}（\`${senderLabel}\` · msg #${String(input.messageId)}）`;
        entryText = `${inboundHeader}\n${safeText}\n\n`;
      }
      if (input.kind === 'outbound') {
        let replyLabel = '回复';
        if (input.isFollowUp === true) {
          replyLabel = '跟进';
        }
        entryText = `### [${timeStr}] ${safeWorker}（${replyLabel} #${String(input.messageId)}）\n${safeText}\n\n---\n\n`;
      }
      if (entryText.length === 0) return;

      fs.appendFileSync(filePath, entryText, 'utf8');
    } catch (transcriptErr: unknown) {
      const summary = sessionHelpers.getErrorSummary(transcriptErr);
      console.warn(`[relay] 写入飞书 per-person Markdown 记录失败：${summary}`);
    }
  }

  /**
   * 为源自飞书直通的协同回执解析 `channel/send` 目标参数：
   * 优先命中内存 LRU（携带 `appId`、`chatId` 与原飞书 `replyToMessageId`），
   * 首次回执后保留成员归属元数据以支持 `followUp` 续发精准落盘，重启丢失缓存后从 `fromWorker` 无状态还原。
   * @param repliedMessage 已回执的协同消息快照。
   * @returns 飞书回发目标对象；非飞书来源返回 undefined。
   */
  private resolveFeishuSendTarget(repliedMessage: RelayMessageRecord): {
    readonly channel: 'feishu';            /** 目标飞书渠道标识 */
    readonly appId?: string;               /** 目标飞书应用 ID */
    readonly chatId: string;               /** 目标飞书聊天 ID */
    readonly replyToMessageId?: string;    /** 可选原飞书引用消息 ID */
  } | undefined {
    const parsedFromWorker = parseFeishuFromWorker(repliedMessage.fromWorker);
    const cached = this.feishuReplyMap.get(repliedMessage.id);
    if (cached !== undefined) {
      this.feishuReplyMap.set(repliedMessage.id, {
        ...cached,
        replyToMessageId: undefined,
        placeholderMessageId: undefined,
      });
    }

    if (parsedFromWorker === undefined && cached === undefined) return undefined;

    const resolvedChatId = cached?.chatId ?? parsedFromWorker?.chatId ?? '';
    if (resolvedChatId.length === 0) return undefined;

    let resolvedAppId: string | undefined = parsedFromWorker?.appId;
    if (cached !== undefined && cached.appId.length > 0) {
      resolvedAppId = cached.appId;
    }

    return {
      channel: 'feishu',
      appId: resolvedAppId,
      chatId: resolvedChatId,
      replyToMessageId: cached?.replyToMessageId,
    };
  }

  /**
   * 合并 config.yaml 顶层 `relay:` 段、`plugins[].config` 与显式挂载参数并构建归一化配置。
   * @returns 校验后的运行时配置。
   */
  private buildRuntimeConfig(): NormalizedRelayConfig {
    const merged: Record<string, unknown> = {};
    const configSnapshot = readResourcesConfigSnapshot(this.ctx.resources);
    const yamlRelaySection = configSnapshot?.raw?.relay;
    if (checks.isRecord(yamlRelaySection)) {
      for (const [key, entry] of Object.entries(yamlRelaySection)) {
        if (entry !== undefined) {
          merged[key] = entry;
        }
      }
    }

    const pluginEntries = configSnapshot?.plugins;
    if (pluginEntries !== undefined) {
      for (const pluginEntry of pluginEntries) {
        if (pluginEntry.name !== 'collab' && pluginEntry.name !== 'relay') {
          continue;
        }
        const entryCfg = pluginEntry.config;
        let sourceObj: Record<string, unknown> = entryCfg;
        if (pluginEntry.name === 'collab' && checks.isRecord(entryCfg.relay)) {
          sourceObj = entryCfg.relay;
        }
        for (const [key, entry] of Object.entries(sourceObj)) {
          if (entry !== undefined) {
            merged[key] = entry;
          }
        }
      }
    }

    if (!this.configFromYamlPlugins && checks.isRecord(this.rawPluginConfig)) {
      for (const [key, entry] of Object.entries(this.rawPluginConfig)) {
        if (entry !== undefined) {
          merged[key] = entry;
        }
      }
    }
    const adminToken = configSnapshot?.server?.token ?? '';
    return parseRelayRuntimeConfig(merged, adminToken);
  }

  /**
   * 若配置了正数 sweepIntervalMs，则启动不阻塞进程退出的后台租约过期清理定时器。
   */
  private startSweepTimerIfConfigured(): void {
    const intervalMs = this.runtimeConfig.sweepIntervalMs;
    if (intervalMs <= 0) return;

    this.sweepTimer = setInterval(() => {
      if (this.disposed) return;

      void this.sweepExpiredLeases().catch((err: unknown) => {
        console.warn(`[relay] 后台租约过期巡检异常：${sessionHelpers.getErrorSummary(err)}`);
      });
    }, intervalMs);
    this.sweepTimer.unref();
  }

  /**
   * 恒定时间匹配当前请求令牌是否命中已配置的 worker_relay 共享或节点专属令牌。
   * @param providedToken 请求携带令牌文本。
   * @returns 匹配结果与可选绑定的节点 ID。
   */
  private matchWorkerToken(providedToken: string): { readonly matched: boolean; readonly workerId?: string } {
    if (providedToken.length === 0) return { matched: false };

    let matchedWorkerId: string | undefined;
    for (const [workerKey, expectedTok] of this.runtimeConfig.workerTokenMap.entries()) {
      if (constantTimeEqual(providedToken, expectedTok)) {
        matchedWorkerId = workerKey;
      }
    }
    if (matchedWorkerId !== undefined) return { matched: true, workerId: matchedWorkerId };

    const sharedTok = this.runtimeConfig.sharedWorkerToken;
    if (sharedTok.length > 0 && constantTimeEqual(providedToken, sharedTok)) {
      return { matched: true };
    }
    return { matched: false };
  }

  /**
   * 执行 HTTP 入口统一 `SEC-01` 角色核验并返回解析后的双令牌角色上下文（P0-2：严禁 member / guest 访问 `/api/relay/*`）。
   * @param server JimuHttpServer 实例。
   * @param request Fastify 请求对象。
   * @returns 已核验通过的 RelayAuthContext（仅限 `boss_admin` 或 `worker_relay`）。
   */
  private requireHttpRelayAuth(server: JimuHttpServer, request: FastifyRequest): RelayAuthContext {
    const authCtx = this.resolveHttpAuth({ server, request });
    security.requireVerified(authCtx);
    if (authCtx.role !== 'boss_admin' && authCtx.role !== 'worker_relay') {
      throw new security.SecurityError(
        'SEC-01',
        403,
        `角色隔离拦截：${authCtx.role} 账号无权访问 /api/relay/* 协同接口（仅限 boss_admin 或 worker_relay）`,
      );
    }
    return authCtx;
  }

  /**
   * 校验已绑定特定节点的 worker_relay 令牌不得越权冒名操作其他节点；
   * 当目标节点已配置专属绑定令牌时，严禁共享 worker_token 冒充该节点操作（P0-2）。
   * @param authCtx 已核验的鉴权上下文。
   * @param targetWorkerId 请求声明操作的节点 ID。
   */
  private assertWorkerIdentityMatchesToken(authCtx: RelayAuthContext, targetWorkerId: string): void {
    if (authCtx.role === 'boss_admin') return;

    if (authCtx.boundWorkerId !== undefined) {
      if (authCtx.boundWorkerId === targetWorkerId) return;

      throw new security.SecurityError(
        'SEC-01',
        403,
        `令牌越权拦截：该 worker_relay 令牌仅限 ${authCtx.boundWorkerId} 使用，禁止冒充 ${targetWorkerId}`,
      );
    }

    if (authCtx.role === 'worker_relay' && this.runtimeConfig.workerTokenMap.has(targetWorkerId)) {
      throw new security.SecurityError(
        'SEC-01',
        403,
        `令牌越权拦截：节点 ${targetWorkerId} 已配置专属绑定令牌，禁止使用共享 worker_token 冒充操作`,
      );
    }
  }

  /**
   * 禁止非 `boss_admin` 调用方伪造内部渠道保留前缀 `peer:` 或 `feishu:` 作为 `fromWorker`（SEC-01）。
   * @param authCtx 已核验的鉴权上下文。
   * @param fromWorker 拟写入的来源发送方标识。
   */
  private assertNotReservedChannelFromWorker(authCtx: RelayAuthContext, fromWorker: string | undefined): void {
    if (authCtx.role === 'boss_admin') return;
    if (typeof fromWorker !== 'string') return;

    const trimmed = fromWorker.trim();
    if (/^(?:peer|feishu):/iu.test(trimmed)) {
      throw new security.SecurityError(
        'SEC-01',
        403,
        'fromWorker 前缀 peer:/feishu: 为内部渠道保留，禁止非管理员伪造投递',
      );
    }
  }

  /**
   * 校验并提取 HTTP 请求 JSON 对象体。
   * @param rawBody Fastify 解析后的请求体。
   * @returns 纯键值对象。
   */
  private requireJsonBody(rawBody: unknown): Record<string, unknown> {
    if (!checks.isRecord(rawBody)) {
      throw new RelayError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
    }
    return rawBody;
  }

  /**
   * 解析 `GET /api/relay/inbox` 查询参数并按节点令牌边界绑定过滤条件。
   * @param rawQuery Fastify 请求 query 对象。
   * @param authCtx 已核验的角色上下文。
   * @returns 校验后的 PollInboxInput。
   */
  private parseHttpInboxQuery(rawQuery: Record<string, unknown>, authCtx: RelayAuthContext): PollInboxInput {
    let workerId: string | undefined;
    const rawWorker = rawQuery.workerId ?? rawQuery.toWorker ?? rawQuery.helper;
    if (typeof rawWorker === 'string' && rawWorker.trim().length > 0) {
      workerId = parseRequiredIdentifier(rawWorker, 'workerId');
    }

    if (authCtx.boundWorkerId !== undefined) {
      if (workerId !== undefined) {
        this.assertWorkerIdentityMatchesToken(authCtx, workerId);
      }
      workerId = authCtx.boundWorkerId;
    }
    if (authCtx.boundWorkerId === undefined && authCtx.role === 'worker_relay') {
      if (workerId !== undefined) {
        this.assertWorkerIdentityMatchesToken(authCtx, workerId);
      }
      if (workerId === undefined && this.runtimeConfig.workerTokenMap.size > 0) {
        throw new security.SecurityError(
          'SEC-01',
          403,
          '已配置节点专属绑定令牌，共享 worker_token 禁止无过滤拉取全部节点收件箱',
        );
      }
    }

    let state: RelayMessageState | 'all' | undefined;
    if (typeof rawQuery.state === 'string' && rawQuery.state.trim().length > 0) {
      const cleanState = rawQuery.state.trim();
      if (cleanState !== 'all' && !VALID_MESSAGE_STATE_SET.has(cleanState)) {
        throw new RelayError(400, 'BAD_INPUT', `state 必须为 ${schema.RELAY_MESSAGE_STATES.join(' | ')} | all`);
      }
      state = cleanState as RelayMessageState | 'all';
    }

    let direction: RelayMessageDirection | undefined;
    if (typeof rawQuery.direction === 'string' && rawQuery.direction.trim().length > 0) {
      const cleanDir = rawQuery.direction.trim();
      if (!VALID_DIRECTION_SET.has(cleanDir)) {
        throw new RelayError(400, 'BAD_INPUT', `direction 必须为 ${schema.RELAY_MESSAGE_DIRECTIONS.join(' | ')}`);
      }
      direction = cleanDir as RelayMessageDirection;
    }

    let afterId: number | undefined;
    const rawAfter = rawQuery.afterId ?? rawQuery.since;
    if (typeof rawAfter === 'string' && rawAfter.trim().length > 0) {
      const cleanAfter = rawAfter.trim();
      if (!NON_NEGATIVE_INT_TEXT_RE.test(cleanAfter)) {
        throw new RelayError(400, 'BAD_INPUT', 'afterId 必须为非负整数');
      }
      afterId = Number(cleanAfter);
    }

    let limit: number | undefined;
    if (typeof rawQuery.limit === 'string' && rawQuery.limit.trim().length > 0) {
      const cleanLimit = rawQuery.limit.trim();
      if (!POSITIVE_INT_TEXT_RE.test(cleanLimit)) {
        throw new RelayError(400, 'BAD_INPUT', 'limit 必须为正整数');
      }
      limit = Number(cleanLimit);
    }

    return {
      workerId,
      state,
      direction,
      afterId,
      limit,
    };
  }

  /**
   * 批量校验入参附件列表（禁止超数，每条强制过 SEC-03 与 SEC-05）。
   * @param rawAttachments 原始附件数组。
   * @returns 校验通过的附件元数据数组。
   */
  private validateAttachmentList(rawAttachments: unknown): RelayAttachmentRecord[] {
    if (rawAttachments === undefined) return [];

    if (!Array.isArray(rawAttachments)) {
      throw new RelayError(400, 'BAD_INPUT', 'attachments 必须为数组');
    }
    if (rawAttachments.length > MAX_ATTACHMENTS_PER_MSG) {
      throw new RelayError(400, 'BAD_INPUT', `单条消息最多允许附带 ${String(MAX_ATTACHMENTS_PER_MSG)} 个附件`);
    }

    const validatedList: RelayAttachmentRecord[] = [];
    for (const rawEntry of rawAttachments) {
      if (!checks.isRecord(rawEntry)) {
        throw new RelayError(400, 'BAD_INPUT', 'attachments 每项必须为对象');
      }
      validatedList.push(
        this.validateAttachment({
          name: rawEntry.name as string,
          mimeType: rawEntry.mimeType as string,
          sizeBytes: rawEntry.sizeBytes as number,
          sha256: rawEntry.sha256 as string | undefined,
          contentBase64: rawEntry.contentBase64 as string | undefined,
          dataBase64: rawEntry.dataBase64 as string | undefined,
          url: rawEntry.url as string | undefined,
          workspace: rawEntry.workspace as string | undefined,
        }),
      );
    }
    return validatedList;
  }

  /**
   * 在串行写入锁与数据库事务中分配单调递增消息主键并落库 `relay_messages`。
   * @param params 已脱敏与校验后的消息字段集合。
   * @returns 持久化后的协同消息快照。
   */
  private async insertRelayMessage(params: {
    readonly direction: RelayMessageDirection;                 /** 消息流向 */
    readonly fromWorker: string;                               /** 发送方标识 */
    readonly toWorker: string;                                 /** 目标消费节点 */
    readonly sessionId: string | null;                         /** 关联会话 ID */
    readonly originSessionId: string | null;                   /** Fork 源会话 ID */
    readonly forkFromNodeId: string | null;                    /** Fork 锚点 ID */
    readonly taskId: string | null;                            /** 关联任务 ID */
    readonly hopCount: number;                                 /** 当前转发跳数 */
    readonly text: string;                                     /** 已脱敏正文 */
    readonly attachments: readonly RelayAttachmentRecord[];    /** 已核验附件 */
    readonly createdAt: number;                                /** 入队时间戳 */
  }): Promise<RelayMessageRecord> {
    return this.writeQueue.run('relay_messages_write', async () => {
      const row = await this.ctx.db.transaction(async (tx) => {
        const messageId = this.nextMessageId;
        this.nextMessageId += 1;
        const insertRow: RelayMessageRow = {
          id: messageId,
          direction: params.direction,
          fromWorker: params.fromWorker,
          toWorker: params.toWorker,
          sessionId: params.sessionId,
          originSessionId: params.originSessionId,
          forkFromNodeId: params.forkFromNodeId,
          taskId: params.taskId,
          hopCount: params.hopCount,
          state: 'pending',
          text: params.text,
          replyText: null,
          attachments: JSON.stringify(params.attachments),
          createdAt: params.createdAt,
          repliedAt: null,
        };
        await tx.insert(schema.relayMessagesTable, insertRow);
        return insertRow;
      });
      return toRelayMessageRecord(row);
    });
  }

  /**
   * 向 `ctx.tools` 注册受控协同工具 `relay_peer_send` 与 `relay_list_workers`（同样强制 `maxHops = 1`）。
   */
  private registerTools(): void {
    if (this.toolsRegistered) return;

    const toolsService: Tools | undefined = this.ctx.get('tools');
    if (toolsService === undefined) return;

    this.toolsRegistered = true;

    //M 1. 受控跨中控点对点直发工具：强制 maxHops = 1 硬防乒乓死循环。
    toolsService.register({
      name: 'relay_peer_send',
      description: '向远端协同中控（如 WorkerA / WorkerB）点对点直发消息并透传 Fork 上下文（强制 maxHops=1 防循环）。',
      parameters: {
        type: 'object',
        properties: {
          fromWorker: { type: 'string', description: '发送方协同节点 ID（必填）' },
          toWorker: { type: 'string', description: '接收方协同节点 ID（必填）' },
          text: { type: 'string', description: '发送消息正文（自动执行 SEC-02 脱敏）' },
          originSessionId: { type: 'string', description: '可选源会话 ID（供跨机 Session Fork）' },
          forkFromNodeId: { type: 'string', description: '可选分叉锚点 turnNodeId' },
          taskId: { type: 'string', description: '可选关联任务 ID' },
          hopCount: { type: 'integer', minimum: 0, description: '转发跳数（默认 0，>=1 触发防环硬拒）' },
        },
        required: ['fromWorker', 'toWorker', 'text'],
        additionalProperties: false,
      },
      requiredParams: ['fromWorker', 'toWorker', 'text'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行受控 relay_peer_send 工具调用。 */
      run: async (args, session) => {
        //G SEC-01：模型工具严禁伪造内部渠道保留前缀 peer:/feishu: 冒充友机或飞书消息投递至协同收件箱。
        const toolAuthCtx: RelayAuthContext = {
          verified: true,
          isLocal: true,
          role: 'worker_relay',
          reason: 'relay_peer_send_tool',
        };
        let rawFromWorker: string | undefined;
        if (typeof args.fromWorker === 'string') {
          rawFromWorker = args.fromWorker;
        }
        this.assertNotReservedChannelFromWorker(toolAuthCtx, rawFromWorker);

        let originSessionId: string | undefined;
        if (typeof args.originSessionId === 'string' && args.originSessionId.trim().length > 0) {
          originSessionId = args.originSessionId;
        }
        let forkFromNodeId: string | undefined;
        if (typeof args.forkFromNodeId === 'string' && args.forkFromNodeId.trim().length > 0) {
          forkFromNodeId = args.forkFromNodeId;
        }
        let taskId: string | undefined;
        if (typeof args.taskId === 'string' && args.taskId.trim().length > 0) {
          taskId = args.taskId;
        }
        let hopCount: number | undefined;
        if (args.hopCount !== undefined) {
          if (typeof args.hopCount !== 'number') {
            throw new RelayError(400, 'BAD_INPUT', '参数 hopCount 必须为整数');
          }
          hopCount = args.hopCount;
        }

        const sentMessage = await this.peerSend({
          fromWorker: args.fromWorker as string,
          toWorker: args.toWorker as string,
          text: args.text as string,
          sessionId: session.row.id,
          originSessionId,
          forkFromNodeId,
          taskId,
          hopCount,
        });
        return JSON.stringify({ ok: true, message: sentMessage }, null, 2);
      },
    });

    //M 2. 只读协同节点查询工具：自动检测并标记 Lease TTL 过期节点。
    toolsService.register({
      name: 'relay_list_workers',
      description: '列出已注册远端协同机器人列表及租约在线状态（自动检测 Lease TTL 过期并标记 stale）。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: [...schema.RELAY_WORKER_STATUSES], description: '可选按在线态筛选' },
          capability: { type: 'string', description: '可选按能力标签筛选' },
        },
        additionalProperties: false,
      },
      requiredParams: [],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行只读 relay_list_workers 工具调用。 */
      run: async (args) => {
        let status: RelayWorkerStatus | undefined;
        if (args.status !== undefined) {
          status = parseWorkerStatus(args.status, 'online');
        }
        let capability: string | undefined;
        if (typeof args.capability === 'string' && args.capability.trim().length > 0) {
          capability = args.capability.trim();
        }
        const workers = await this.listWorkers({ status, capability });
        return JSON.stringify({ ok: true, count: workers.length, workers }, null, 2);
      },
    });

    //M 3. 本地机器人向外部协同 AI（如 WorkerA / WorkerB / Claude / agr）派发协同任务工具。
    toolsService.register({
      name: 'relay_send',
      description: '将当前会话中的任务或问题转发给外部协同 AI 节点（如 WorkerA、WorkerB、Claude、agr）异步处理。',
      parameters: {
        type: 'object',
        properties: {
          toWorker: { type: 'string', description: '目标外部 AI 节点 ID 或名称（如 WorkerA、WorkerB、Claude、agr）' },
          text: { type: 'string', description: '发送给外部 AI 的完整任务描述与上下文（自动 SEC-02 脱敏）' },
          taskId: { type: 'string', description: '可选关联任务 ID' },
        },
        required: ['toWorker', 'text'],
        additionalProperties: false,
      },
      requiredParams: ['toWorker', 'text'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行本地 AI 向外部协同节点转发任务的工具调用。 */
      run: async (args, session) => {
        let rawToWorker = '';
        if (typeof args.toWorker === 'string') {
          rawToWorker = args.toWorker.trim();
        }
        if (rawToWorker.length === 0) {
          throw new RelayError(400, 'BAD_INPUT', 'toWorker 不能为空');
        }
        const resolved = await this.resolveAtMentionTarget(`@@${rawToWorker}`);
        const targetWorker = resolved?.workerId ?? rawToWorker;
        let taskId: string | undefined;
        if (typeof args.taskId === 'string' && args.taskId.trim().length > 0) {
          taskId = args.taskId.trim();
        }
        let sendText = '';
        if (typeof args.text === 'string') {
          sendText = args.text;
        }
        const sent = await this.enqueueInbound({
          toWorker: targetWorker,
          fromWorker: `web:${session.row.id}`,
          sessionId: session.row.id,
          taskId,
          text: sendText,
          direction: 'inbound',
        });
        const relayPending = await this.buildRelayPendingMeta({
          workerId: targetWorker,
          fallbackDisplayName: resolved?.displayName,
          matchedPrefix: resolved?.matchedAlias,
          relayMessageId: sent.id,
          forwardedAt: sent.createdAt,
        });
        const prevState = session.row.state;
        session.setMeta('relayPending', relayPending);
        if (!this.disposed) {
          this.ctx.emit('session/change', session, prevState);
        }
        this.rememberRelayBotMessageLink({
          relayMessageId: sent.id,
          sessionId: session.row.id,
          botMessageId: '',
        });
        return JSON.stringify(
          {
            ok: true,
            workerId: targetWorker,
            relayMessageId: sent.id,
            sessionId: session.row.id,
            hint: `已转发给外部 AI「${relayPending.displayName}」（#msg=${String(sent.id)}），对方回信将自动同步到当前会话。`,
          },
          null,
          2,
        );
      },
    });
  }
}

/** mountRelay 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountRelayInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/**
 * 幂等挂载 relay 远端机器人协同服务，并异步执行 `#762` schema_version 校验、工具注册与路由挂载。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export async function mountRelay(input: MountRelayInput): Promise<void> {
  if (input.ctx.get('relay') !== undefined) return;

  const service = new RelayService(input.ctx, input.rawConfig);
  await service.init();
}
