/**
 * JimuBots v0.8 飞书渠道单入口插件（Cordis Service: feishu）：
 * 1. 支持单应用与多应用并发长连接（兼容对象单应用、对象 `apps[]` 与顶层数组三种 `channels.feishu` 形态）；
 * 2. 严格遵守 V2 蓝图 `channel/after-receive` 单入口直通路由设计：按 `appId` 精准归属 `botId` 与 `isOwner`，
 *    不绕任何 `channel/before-receive` 复杂劫持；
 * 3. 默认 `enabled: false`（仅 `enabled === true` 且 `appId`/`appSecret` 均非空的应用才拉起独立 `WSClient` 长连接，
 *    绝对不与现役 v0.7 30086 抢占连接）；
 * 4. 内置 `(appId, message_id)` 复合键 TTL LRU 幂等去重、自身/机器人消息防自回环、可选 `allowedOpenIds` 白名单拦截、
 *    `ownerOpenIds` + 一次性配对认主标定、`text`/`post` 富文本正文提取、按 `${appId}::${chatId}` 持久化会话映射
 *    （向后兼容旧单应用裸 `chatId` 落盘键）与 4000 字节自动分段异步回发；
 * 5. 监听 `channel/send`（`payload.channel === 'feishu'`）与 `POST /api/feishu/send`，按
 *    `显式 appId -> sessionToApp -> chatToApp -> 主/唯一应用` 优先级防串号原路回发，并挂载受 `SEC-01` 保护的 HTTP 路由。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { FastifyReply } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type { Session } from '../../Sessions.ts';
import type { Tools, ToolSpec } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as paramDiff from '../../utils/ParamDiff.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import * as spanContext from '../../utils/SpanContext.ts';
import type { ChatAttachment, ReceiveMessageResult, TurnPolicy } from '../../types/AgentCore.ts';
import type { QueueSettled } from '../agent-core/SessionQueue.ts';
import type { PluginContract } from '../Contract.ts';
import * as transportMod from './Transport.ts';
import type {
  FeishuFetchedMessageItem,
  FeishuMentionItem,
  FeishuMessageRecalledEvent,
  FeishuParsedMediaRef,
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportSendFileInput,
  FeishuTransportSendFileResult,
  ParsedFeishuMessageBody,
} from './Transport.ts';

export {
  extractFeishuMessageText,
  FEISHU_DEFAULT_MAX_CHUNK_BYTES,
  FEISHU_HARD_MAX_BYTES,
  LarkSdkTransport,
  parseFeishuMessageBody,
  sanitizeFeishuOutboundText,
  sanitizeSecretText,
  splitTextByUtf8Bytes,
} from './Transport.ts';
export type {
  ExtractMessageTextInput,
  FeishuFetchedMessageItem,
  FeishuMentionItem,
  FeishuMessageRecalledEvent,
  FeishuParsedMediaRef,
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportAddReactionInput,
  FeishuTransportAddReactionResult,
  FeishuTransportDeleteReactionInput,
  FeishuTransportDownloadResourceInput,
  FeishuTransportDownloadResourceResult,
  FeishuTransportGetMessageInput,
  FeishuTransportGetMessageResult,
  FeishuTransportRecallMessageInput,
  FeishuTransportSendFileInput,
  FeishuTransportSendFileResult,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
  FeishuTransportStatus,
  ParsedFeishuMessageBody,
  SplitTextByBytesInput,
} from './Transport.ts';

/** 插件唯一标识名称。 */
export const name = 'feishu';

/** 插件语义化版本号。 */
export const version = '0.8.0';

/** Cordis 前置依赖注入声明（依赖资源配置服务与机器人会话分派服务）。 */
export const inject = ['resources', 'bots'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L4',
    summary: '飞书单/多应用长连接渠道单入口路由、配对认主、分段回发与文件/撤回工具插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['sessionQueue', 'subsessions', 'swarm', 'workspaces'],
    coreServices: ['resources', 'sessions', 'tools'],
  },
  reads: {
    configKeys: ['config.channels.feishu', 'config.raw.relay', 'plugins[feishu].*'],
    envVars: [],
    tables: [],
    events: ['http/register', 'ready', 'config/reloaded', 'channel/send', 'session-queue/settled'],
  },
  writes: {
    tables: [],
    sessionMetaKeys: ['relayPending'],
    spawnsSessions: [],
    events: ['channel/after-receive'],
    services: ['feishu'],
  },
  exits: {
    routes: [
      'GET /api/feishu/status',
      'POST /api/feishu/send',
      'POST /api/feishu/send-file',
      'POST /api/feishu/pairing-code',
    ],
    tools: ['feishu_recall', 'feishu_send_file'],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 feishu.dispose() 清理去重定时器、断开全部 WSClient 长连接并清空内存表；工具由 Tools.ts 自动注销，HTTP 路由与 ready 需重启生效。',
} as const satisfies PluginContract;

/** 入站消息 `message_id` 幂等去重默认 TTL（10 分钟毫秒数）。 */
export const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000;

/** 入站消息 `message_id` 幂等去重 LRU 缓存默认容量上限。 */
export const DEFAULT_DEDUP_MAX_ENTRIES = 2000;

/** `/new` 指令成功重开会话时的默认提示回复。 */
const NEW_SESSION_CONFIRM_TEXT = '已开启新会话，请发送您的消息。';

/** 持久化 `chatId -> sessionId` 映射文件名（存于数据目录 `channels/feishu/` 下）。 */
const CHAT_SESSIONS_FILE_NAME = 'chat-sessions.json';

/** 持久化 `(appId, chatId) -> 归档桶线索` 映射文件名（跨冷重启保持 Friend_* 与群聊归档一致性）。 */
const CHAT_BUCKETS_FILE_NAME = 'chat-buckets.json';

/** 持久化飞书聊天归档桶映射最大保留条目上限。 */
const MAX_PERSISTED_CHAT_BUCKETS = 2000;

/** 持久化配对认主老板 `open_id` 文件名（存于数据目录 `channels/feishu/` 下）。 */
const PAIRED_OWNERS_FILE_NAME = 'paired-owners.json';

/** 一次性配对认主码默认有效期（5 分钟毫秒数）。 */
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;

/** 匹配飞书私聊一次性配对认主指令 `/pair <配对码>` 的正则。 */
const PAIRING_COMMAND_RE = /^\/pair(?:@\S+)?\s+([A-Za-z0-9_-]{4,64})$/iu;

/** 配对认主成功后的飞书即时回复确认语。 */
const PAIR_SUCCESS_CONFIRM_TEXT =
  '配对认主成功！已自动绑定您在本飞书应用下的身份为主人并持久化，现在直接发消息即可与 JimuBots v0.8 对话。';

/** 匹配飞书入站打断生成指令 `/stop` 或 `/停`（兼容群聊 `@机器人 /stop`）的正则。 */
const STOP_COMMAND_RE = /^\/(?:stop|停)(?:@\S+)?(?:\s+([\s\S]*))?$/iu;

/** 飞书文件发送工具允许在 `<dataDir>` 沙箱内读取的安全运行时子目录白名单（绝不放行 config.yaml 与数据库目录）。 */
const SAFE_FEISHU_SEND_DATA_SUBDIRS = new Set([
  'sessions-md',
  'channels',
  'exports',
  'tmp',
  'output',
  'media',
  'workspace',
  'workspaces',
]);

/** 飞书工具默认可见会话类型列表。 */
const FEISHU_TOOL_SESSION_KINDS: readonly string[] = ['front', 'work', 'background'];
const APP_KEY_SEPARATOR = '::';

/** 内存记录的最近入站飞书发送者有界上限条目数。 */
const MAX_RECENT_FEISHU_SENDERS = 100;

/** 最近入站发送者预览正文最大保留字符数。 */
const MAX_RECENT_SENDER_PREVIEW_CHARS = 40;

/** 定时清理过期去重记录的最小与最大扫描周期（毫秒）。 */
const MIN_DEDUP_SWEEP_MS = 1_000;
const MAX_DEDUP_SWEEP_MS = 60_000;

declare module 'cordis' {
  interface Context {
    feishu: FeishuService;  /** 飞书渠道单入口收发与连接管理服务 */
  }
  interface Events {
    'channel/after-receive'(payload: FeishuAfterReceiveEvent): void | Promise<void>;  /** 飞书单入口标准化入站路由事件 */
  }
}

/** 单个飞书应用配置项（用于 `channels.feishu.apps[]` 或数组配置形态，兼容 camelCase 与 snake_case）。 */
export interface FeishuAppConfigInput {
  readonly enabled?: boolean;                       /** 是否启用该飞书应用长连接（缺省继承顶层或 false） */
  readonly appId?: string;                          /** 飞书应用 ID（camelCase） */
  readonly app_id?: string;                         /** 飞书应用 ID（snake_case） */
  readonly appSecret?: string;                      /** 飞书应用密钥（camelCase） */
  readonly app_secret?: string;                     /** 飞书应用密钥（snake_case） */
  readonly botId?: string;                          /** 该应用绑定的前台机器人 ID（camelCase） */
  readonly bot_id?: string;                         /** 该应用绑定的前台机器人 ID（snake_case） */
  readonly bot?: string;                            /** 兼容别名：该应用绑定的前台机器人 ID */
  readonly defaultBot?: string;                     /** 兼容别名：默认前台机器人 ID */
  readonly default_bot?: string;                    /** 兼容别名：默认前台机器人 ID（snake_case） */
  readonly botOpenId?: string;                      /** 可选机器人自身 open_id（辅助防自回环） */
  readonly bot_open_id?: string;                    /** 可选机器人自身 open_id（snake_case） */
  readonly allowedOpenIds?: readonly string[];      /** 可选该应用允许的发送者 open_id 白名单 */
  readonly allowed_open_ids?: readonly string[];    /** 可选该应用白名单（snake_case） */
  readonly ownerOpenIds?: readonly string[];        /** 可选该应用额外老板身份 open_id 列表 */
  readonly owner_open_ids?: readonly string[];      /** 可选该应用老板身份 open_id 列表（snake_case） */
  readonly domain?: string;                         /** 飞书开放平台域名（默认继承顶层或 feishu） */
  readonly maxReplyBytes?: number;                  /** 可选单条回发消息分段字节上限（<= 4000） */
  readonly max_reply_bytes?: number;                /** 可选单条回发消息分段字节上限（snake_case） */
}

/** 飞书插件配置入参（支持单对象、`apps[]` 多应用或从 `config.yaml` `channels.feishu` 读取）。 */
export interface FeishuPluginConfig extends FeishuAppConfigInput {
  readonly dedupTtlMs?: number;                         /** 消息 ID 幂等去重 TTL 毫秒数 */
  readonly dedup_ttl_ms?: number;                       /** 消息 ID 幂等去重 TTL 毫秒数（snake_case） */
  readonly dedupMaxEntries?: number;                    /** 去重 LRU 集合最大容量 */
  readonly dedup_max_entries?: number;                  /** 去重 LRU 集合最大容量（snake_case） */
  readonly apps?: readonly FeishuAppConfigInput[];      /** 可选多应用并发配置列表 */
  readonly transport?: FeishuTransport;                 /** 可选初始化阶段直接注入的默认传输层实例 */
}

/** 归一化后的单个飞书应用运行时配置（敏感字段仅内部持有，绝不透传给状态视图或日志）。 */
export interface NormalizedFeishuAppConfig {
  readonly enabled: boolean;                     /** 是否允许自动建连 */
  readonly appId: string;                        /** 飞书应用 ID */
  readonly appSecret: string;                    /** 飞书应用密钥（SEC-02 严禁外泄） */
  readonly botId: string;                        /** 配置的目标前台机器人标识（空串时默认首位） */
  readonly botOpenId: string;                    /** 配置的机器人自身 open_id */
  readonly allowedOpenIds: readonly string[];    /** 白名单发送者 open_id 列表（空数组表示放行全部） */
  readonly ownerOpenIds: readonly string[];      /** 老板身份 open_id 列表 */
  readonly domain: string;                       /** 飞书平台域名 */
  readonly maxReplyBytes: number;                /** 单段最大回发 UTF-8 字节数 */
}

/** 归一化后的飞书运行时配置（顶层字段兼容单应用，并携带全部应用明细）。 */
export interface NormalizedFeishuConfig {
  readonly enabled: boolean;                              /** 是否至少启用 1 个应用 */
  readonly appId: string;                                 /** 主/首个飞书应用 ID */
  readonly appSecret: string;                             /** 主/首个飞书应用密钥（SEC-02 严禁外泄） */
  readonly botId: string;                                 /** 主/首个目标前台机器人标识 */
  readonly botOpenId: string;                             /** 主/首个机器人自身 open_id */
  readonly allowedOpenIds: readonly string[];             /** 主/首个应用白名单 open_id 列表 */
  readonly ownerOpenIds: readonly string[];               /** 主/首个应用老板 open_id 列表 */
  readonly domain: string;                                /** 默认飞书平台域名 */
  readonly dedupTtlMs: number;                            /** 去重记录过期时间（毫秒） */
  readonly dedupMaxEntries: number;                       /** 去重 LRU 最大保留条目数 */
  readonly maxReplyBytes: number;                         /** 默认单段最大回发 UTF-8 字节数 */
  readonly apps: readonly NormalizedFeishuAppConfig[];    /** 归一化后的全量应用配置列表 */
}

/** 飞书入站消息落盘后透传给 Bot 与 Relay 的结构化媒体附件定义。 */
export interface FeishuInboundAttachment {
  readonly id: string;                                    /** 附件唯一标识 */
  readonly kind: 'image' | 'file' | 'audio' | 'video';    /** 飞书媒体类别 */
  readonly fileKey: string;                               /** 飞书图片 image_key 或文件 file_key */
  readonly name: string;                                  /** 经 SEC-03 清洗的安全文件名 */
  readonly mimeType: string;                              /** 推断或响应的 MIME 类型 */
  readonly sizeBytes: number;                             /** 实际字节数（未下载为 0） */
  readonly sha256?: string;                               /** 可选文件内容 SHA-256 十六进制摘要 */
  readonly savedPath?: string;                            /** 落盘至 chats/<person>/files/YYYY-MM-DD/ 的物理路径 */
  readonly relPath?: string;                              /** 相对数据目录的 POSIX 安全路径 */
  readonly dataUrl?: string;                              /** 可选安全位图 Base64 Data URL（<= 4MB） */
  readonly textPreview?: string;                          /** 可选文本预览或落盘路径提示 */
}

/** 飞书单入口 `channel/after-receive` 标准事件载荷。 */
export interface FeishuAfterReceiveEvent {
  readonly channel: 'feishu';                                        /** 固定渠道标识 */
  readonly appId: string;                                            /** 接收消息的飞书应用 ID */
  readonly chatId: string;                                           /** 飞书聊天 ID */
  readonly chatType: string;                                         /** 聊天类型（p2p / group） */
  readonly messageId: string;                                        /** 飞书消息 ID */
  readonly senderOpenId: string;                                     /** 发送者 open_id */
  readonly isOwner: boolean;                                         /** 是否命中 ownerOpenIds 或 pairedOwners 老板身份 */
  readonly botId: string;                                            /** 路由目标前台机器人 ID */
  readonly botName?: string;                                         /** 可选路由目标机器人展示名 */
  readonly sessionId: string;                                        /** 映射到的稳定持久化前台会话 ID */
  readonly text: string;                                             /** 提取并纯化后的消息文本 */
  readonly rawMessageType: string;                                   /** 原始飞书消息类型 */
  readonly receivedAt: number;                                       /** 入站接收毫秒时间戳 */
  readonly mentions?: readonly FeishuMentionItem[];                  /** 可选原始群聊 @ 提及清单 */
  readonly attachments?: readonly FeishuInboundAttachment[];         /** 可选结构化入站附件清单 */
  handled?: boolean;                                                 /** 可选下游接管标记（为 true 时跳过默认直投） */
}

/** 经 `channel/send` 事件桥接向飞书回发消息的载荷格式。 */
export interface FeishuChannelSendPayload {
  readonly channel: 'feishu';             /** 目标渠道标识（必须为 `feishu`） */
  readonly appId?: string;                /** 可选目标飞书应用 ID（多应用防串号回发） */
  readonly chatId?: string;               /** 目标飞书聊天 ID（省略时尝试按 sessionId 反查） */
  readonly sessionId?: string | null;     /** 可选关联会话 ID（供 relay 等消费端反查聊天与归属应用） */
  readonly replyToMessageId?: string;     /** 可选引用回复的原飞书消息 ID */
  readonly text: string;                  /** 待异步回传的文本内容 */
}

/** `sendReply` 单对象入参（遵循 `#783` 规范）。 */
export interface SendReplyInput {
  readonly appId?: string;               /** 可选目标飞书应用 ID（优先按显式 appId 锁定传输层） */
  readonly chatId: string;               /** 目标飞书聊天 ID */
  readonly sessionId?: string;           /** 可选关联会话 ID（无 appId 时用于反查归属应用） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID（仅首段引用） */
  readonly text: string;                 /** 待发送的回复文本正文 */
}

/** `sendReply` 异步回发执行结果。 */
export interface SendReplyResult {
  readonly appId?: string;                   /** 实际执行发送的飞书应用 ID */
  readonly chatId: string;                   /** 目标聊天 ID */
  readonly chunks: readonly string[];        /** 按 4000 字节上限切分后的实际发送分段 */
  readonly messageIds: readonly string[];    /** 飞书返回的消息 ID 列表 */
}

/** 单个飞书应用的脱敏状态快照（SEC-02 绝不含 appSecret）。 */
export interface FeishuAppStatusSnapshot {
  readonly appId: string;              /** 飞书应用 ID */
  readonly botId: string;              /** 该应用默认路由的前台机器人 ID */
  readonly enabled: boolean;           /** 该应用是否启用长连接 */
  readonly connected: boolean;         /** 该应用当前长连接是否已连通 */
  readonly hasCredentials: boolean;    /** 该应用是否已同时配置非空 appId 与 appSecret */
  readonly processedCount: number;     /** 该应用累计受理并处理的非重复入站消息数 */
}

/** 最近入站飞书发送者脱敏摘要记录（供 `GET /api/feishu/status` 快速发现发送者 `open_id` 与 `chatId`）。 */
export interface FeishuRecentSenderRecord {
  readonly appId: string;           /** 接收消息的飞书应用 ID */
  readonly botId: string;           /** 归属前台机器人 ID */
  readonly senderOpenId: string;    /** 发送者飞书 open_id */
  readonly chatId: string;          /** 所属飞书聊天 ID */
  readonly chatType: string;        /** 聊天场景类型（p2p / group） */
  readonly isOwner: boolean;        /** 是否命中老板身份 */
  readonly lastSeenAt: number;      /** 最近一次入站毫秒时间戳 */
  readonly previewText: string;     /** 经 SEC-02 脱敏并截断至 40 字符的消息预览 */
}

/** `GET /api/feishu/status` 与 `getStatus()` 返回的脱敏状态快照（SEC-02 绝不含 appSecret）。 */
export interface FeishuStatusSnapshot {
  readonly enabled: boolean;                                       /** 飞书渠道是否至少启用 1 个应用 */
  readonly connected: boolean;                                     /** 当前是否至少有 1 个长连接已连通 */
  readonly botId: string;                                          /** 主入口默认路由的机器人 ID */
  readonly hasCredentials: boolean;                                /** 是否至少有 1 个应用已配置非空凭证 */
  readonly activeChatCount: number;                                /** 已映射持久化会话的活跃聊天计数 */
  readonly processedCount: number;                                 /** 全部应用累计受理并处理的非重复入站消息总数 */
  readonly pairedOwnerCount?: number;                              /** 已通过一次性配对码自动认主绑定的主人数量 */
  readonly apps?: readonly FeishuAppStatusSnapshot[];              /** 多应用并发状态明细列表 */
  readonly recentSenders?: readonly FeishuRecentSenderRecord[];    /** 最近入站飞书发送者脱敏摘要列表（最多 100 条） */
}

/** 一次性飞书配对认主码签发结果（单次有效、超时自动作废）。 */
export interface FeishuPairingCodeResult {
  readonly code: string;           /** 一次性配对码（格式 PAIR-XXXXXXXX） */
  readonly expiresAt: number;      /** 过期毫秒时间戳 */
  readonly commandHint: string;    /** 在飞书聊天窗发送的完整配对指令 */
}

/** 飞书 `sendFile` 单对象入参（遵循 `#783` 规范）。 */
export interface SendFeishuFileInput {
  readonly appId?: string;               /** 可选显式目标飞书应用 ID */
  readonly chatId: string;               /** 目标飞书聊天 ID */
  readonly sessionId?: string;           /** 可选关联会话 ID */
  readonly filePath: string;             /** 已过安全校验的本地文件绝对路径 */
  readonly fileName: string;             /** 展示用安全文件名 */
  readonly buffer: Buffer;               /** 文件字节缓冲（严格 <= 32MB） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
}

/** 飞书 `sendFile` 发送回执结果。 */
export interface SendFeishuFileResult {
  readonly appId?: string;                 /** 实际执行上传发信的飞书应用 ID */
  readonly chatId: string;                 /** 目标飞书聊天 ID */
  readonly messageId?: string;             /** 飞书返回的新消息 ID */
  readonly fileKey?: string;               /** 飞书返回的文件 file_key */
  readonly msgType: 'file' | 'image';      /** 实际发出的飞书消息类型 */
}

/** `handleMessageRecalledEvent` 消息撤回事件处理结果摘要。 */
export interface FeishuMessageRecalledResult {
  readonly handled: boolean;      /** 是否命中并中止了对应活跃会话或挂起转发 */
  readonly aborted: boolean;      /** 是否真实执行了中止操作 */
  readonly appId?: string;        /** 归属飞书应用 ID */
  readonly chatId?: string;       /** 所属飞书聊天 ID */
  readonly sessionId?: string;    /** 关联会话 ID */
  readonly messageId?: string;    /** 被撤回的消息 ID */
  readonly reason?: string;       /** 未命中时的说明编码 */
}

/** `handleInboundEvent` 单条入站处理结果摘要。 */
export interface FeishuInboundResult {
  readonly handled: boolean;                                                 /** 是否完成实际路由或指令处理 */
  readonly reason?: string;                                                  /** 忽略或失败原因编码 */
  readonly action?: 'routed' | 'new_session' | 'paired' | 'stop_session';    /** 处理动作类型 */
  readonly appId?: string;                                                   /** 接收并处理该消息的飞书应用 ID */
  readonly chatId?: string;                                                  /** 所属飞书聊天 ID */
  readonly sessionId?: string;                                               /** 映射后的持久化会话 ID */
  readonly messageId?: string;                                               /** 入站消息 ID */
  readonly botId?: string;                                                   /** 实际分派的机器人 ID */
  readonly botResult?: ReceiveMessageResult;                                 /** 机器人执行循环返回结果 */
  readonly replySent?: boolean;                                              /** 机器人答复是否成功回传飞书 */
  readonly replyError?: string;                                              /** 回发失败时的脱敏错误摘要 */
  readonly error?: string;                                                   /** 机器人处理失败时的脱敏错误摘要 */
}

/** 正在运行中的单场飞书入站对话句柄（供 `/stop` 插队中止与消息撤回联动）。 */
interface FeishuActiveRunEntry {
  readonly appId: string;           /** 所属飞书应用 ID */
  readonly chatId: string;          /** 所属飞书聊天 ID */
  readonly messageId: string;       /** 触发本轮处理的入站飞书消息 ID */
  readonly sessionId: string;       /** 关联前端会话 ID */
  readonly botId: string;           /** 目标机器人 ID */
  typingReactionId?: string;        /** 当前入站消息上的 Typing 表情回应 ID */
  reactionDeleted: boolean;         /** Typing 表情是否已撤回 */
  aborted: boolean;                 /** 是否已被 `/stop` 或撤回打断 */
  abortReason?: string;             /** 打断原因说明 */
}

/** 顶层共享默认值（供多应用条目未显式声明时继承）。 */
interface TopLevelFeishuDefaults {
  readonly enabled: boolean;                     /** 默认是否启用长连接 */
  readonly botId: string;                        /** 默认路由机器人 ID */
  readonly allowedOpenIds: readonly string[];    /** 共享默认白名单 open_id 列表 */
  readonly ownerOpenIds: readonly string[];      /** 共享默认老板 open_id 列表 */
  readonly domain: string;                       /** 默认飞书平台域名 */
  readonly dedupTtlMs: number;                   /** 去重记录 TTL 毫秒数 */
  readonly dedupMaxEntries: number;              /** 去重 LRU 最大条目数 */
  readonly maxReplyBytes: number;                /** 默认分段回发字节上限 */
}

/** 单个飞书应用的运行时连接与统计状态。 */
interface FeishuAppRuntime {
  readonly slotKey: string;                  /** 内部稳定槽位键（优先 appId，空串时用序号槽位） */
  config: NormalizedFeishuAppConfig;         /** 当前应用已校验的归一化配置 */
  injectedTransport?: FeishuTransport;       /** 外部注入的离线或自定义传输层 */
  activeTransport?: FeishuTransport;         /** 当前已启动的传输层句柄 */
  connected: boolean;                        /** 当前应用长连接是否处于就绪状态 */
  discoveredBotOpenId: string;               /** 探测到的该应用机器人自身 open_id */
  processedCount: number;                    /** 该应用累计处理非重复入站消息计数器 */
  allowedOpenIdSet: Set<string>;             /** 该应用生效的白名单 open_id 集合 */
  ownerOpenIdSet: Set<string>;               /** 该应用生效的老板 open_id 集合 */
}

/**
 * 兼容从 `ctx.resources.getConfig()`（如存在）或 `ctx.resources.config` 读取当前已校验的配置快照。
 * @param resourcesService Resources 服务实例或兼容桩。
 * @returns 配置快照或 undefined。
 */
function readResourcesSnapshot(resourcesService: unknown): checks.JimuConfig | undefined {
  if (!checks.isRecord(resourcesService)) return undefined;

  const maybeGetConfig = resourcesService.getConfig;
  if (typeof maybeGetConfig === 'function') {
    const snapshot = (maybeGetConfig as () => unknown).call(resourcesService);
    if (checks.isRecord(snapshot)) return snapshot as unknown as checks.JimuConfig;
  }
  if (checks.isRecord(resourcesService.config)) {
    return resourcesService.config as unknown as checks.JimuConfig;
  }
  return undefined;
}

/**
 * 复制普通记录对象中的安全键值（自动剔除原型污染保留键）。
 * @param source 原始记录对象。
 * @param ignoredKeys 需要跳过的字段名集合。
 * @returns 清理后的浅拷贝记录对象。
 */
function copySafeRecordFields(
  source: Record<string, unknown>,
  ignoredKeys: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (checks.RESERVED_PROTO_KEYS.has(key) || ignoredKeys.has(key)) {
      continue;
    }
    result[key] = entry;
  }
  return result;
}

/**
 * 从多个别名键中按优先级提取裁剪后的非空字符串值。
 * @param source 原始配置对象。
 * @param keys 候选键名数组（优先靠前）。
 * @returns 裁剪后的字符串，缺失时返回空串。
 */
function pickStringField(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const rawVal = source[key];
    if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return '';
}

/**
 * 从配置对象中按候选键名读取布尔开关（未声明返回 fallback）。
 * @param source 原始配置对象。
 * @param keys 候选键名列表。
 * @param fallback 缺省值。
 * @returns 解析后的布尔值。
 */
function pickBooleanField(source: Record<string, unknown>, keys: readonly string[], fallback: boolean): boolean {
  for (const key of keys) {
    const rawVal = source[key];
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'boolean') {
      throw new Error(`channels.feishu.${key} 必须为布尔值`);
    }
    return rawVal;
  }
  return fallback;
}

/**
 * 从配置对象中读取可选的字符串数组字段（未声明返回 undefined，便于区分“省略继承”与“显式空数组”）。
 * @param source 原始配置对象。
 * @param keys 候选键名列表。
 * @returns 去重且非空的字符串数组，或未配置时返回 undefined。
 */
function pickOptionalStringListField(source: Record<string, unknown>, keys: readonly string[]): string[] | undefined {
  for (const key of keys) {
    const rawVal = source[key];
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (!Array.isArray(rawVal)) {
      throw new Error(`channels.feishu.${key} 必须为字符串数组`);
    }

    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of rawVal) {
      if (typeof entry !== 'string') {
        throw new Error(`channels.feishu.${key} 每项必须为字符串`);
      }

      const clean = entry.trim();
      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        list.push(clean);
      }
    }
    return list;
  }
  return undefined;
}

/**
 * 从配置对象中提取去重且非空的字符串数组（用于白名单与老板 open_id 配置）。
 * @param source 原始配置对象。
 * @param keys 候选键名列表。
 * @returns 归一化字符串数组。
 */
function pickStringListField(source: Record<string, unknown>, keys: readonly string[]): string[] {
  return pickOptionalStringListField(source, keys) ?? [];
}

/**
 * 合并两份字符串列表并按出现顺序去重。
 * @param baseList 基础默认列表。
 * @param extraList 补充追加列表。
 * @returns 合并去重后的新数组。
 */
function mergeUniqueStringLists(baseList: readonly string[], extraList: readonly string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...baseList, ...extraList]) {
    if (entry.length > 0 && !seen.has(entry)) {
      seen.add(entry);
      merged.push(entry);
    }
  }
  return merged;
}

/**
 * 从配置对象中读取正整数配置项（超出范围时回落或抛错）。
 * @param source 原始配置对象。
 * @param keys 候选键名列表。
 * @param fallback 缺省值。
 * @param minValue 允许最小值。
 * @param maxValue 允许最大值。
 * @returns 校验并钳制后的正整数。
 */
function pickPositiveIntField(
  source: Record<string, unknown>,
  keys: readonly string[],
  fallback: number,
  minValue: number,
  maxValue: number,
): number {
  for (const key of keys) {
    const rawVal = source[key];
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || !Number.isInteger(rawVal) || rawVal < minValue) {
      throw new Error(`channels.feishu.${key} 必须为不小于 ${String(minValue)} 的整数`);
    }
    return Math.min(rawVal, maxValue);
  }
  return fallback;
}

/**
 * 从插件挂载入参中解包飞书配置源（兼容直接传对象/数组、`{ feishu }` 或 `{ channels: { feishu } }`）。
 * @param rawPluginConfig 插件挂载原始参数。
 * @returns 解包后的飞书配置对象或数组。
 */
function extractPluginFeishuSource(rawPluginConfig: unknown): unknown {
  if (Array.isArray(rawPluginConfig)) return rawPluginConfig;
  if (!checks.isRecord(rawPluginConfig)) return undefined;

  let pluginSource: unknown = rawPluginConfig;
  if (
    checks.isRecord(rawPluginConfig.channels)
    && (checks.isRecord(rawPluginConfig.channels.feishu) || Array.isArray(rawPluginConfig.channels.feishu))
  ) {
    pluginSource = rawPluginConfig.channels.feishu;
  }
  if (checks.isRecord(rawPluginConfig.feishu) || Array.isArray(rawPluginConfig.feishu)) {
    pluginSource = rawPluginConfig.feishu;
  }
  return pluginSource;
}

/**
 * 将单个飞书应用配置记录与顶层共享默认值归一化为强类型应用配置。
 * @param input 单应用原始记录与顶层共享默认值（单对象入参 `#783`）。
 * @returns 归一化后的单个应用配置。
 */
function normalizeSingleAppConfig(input: {
  readonly appRecord: Record<string, unknown>;     /** 单应用原始配置记录 */
  readonly topDefaults: TopLevelFeishuDefaults;    /** 顶层共享默认值 */
}): NormalizedFeishuAppConfig {
  const { appRecord, topDefaults } = input;
  const enabled = pickBooleanField(appRecord, ['enabled'], topDefaults.enabled);
  const appId = pickStringField(appRecord, ['appId', 'app_id']);
  const appSecret = pickStringField(appRecord, ['appSecret', 'app_secret']);
  let botId = pickStringField(appRecord, ['botId', 'bot_id', 'bot', 'defaultBot', 'default_bot']);
  if (botId.length === 0) {
    botId = topDefaults.botId;
  }
  const botOpenId = pickStringField(appRecord, ['botOpenId', 'bot_open_id']);

  const explicitAllowed = pickOptionalStringListField(appRecord, ['allowedOpenIds', 'allowed_open_ids']);
  let allowedOpenIds = [...topDefaults.allowedOpenIds];
  if (explicitAllowed !== undefined) {
    allowedOpenIds = explicitAllowed;
  }

  const explicitOwners = pickOptionalStringListField(appRecord, ['ownerOpenIds', 'owner_open_ids']);
  let ownerOpenIds = [...topDefaults.ownerOpenIds];
  if (explicitOwners !== undefined) {
    ownerOpenIds = mergeUniqueStringLists(topDefaults.ownerOpenIds, explicitOwners);
  }

  let domain = pickStringField(appRecord, ['domain']);
  if (domain.length === 0) {
    domain = topDefaults.domain;
  }
  const maxReplyBytes = pickPositiveIntField(
    appRecord,
    ['maxReplyBytes', 'max_reply_bytes'],
    topDefaults.maxReplyBytes,
    64,
    transportMod.FEISHU_HARD_MAX_BYTES,
  );

  return {
    enabled,
    appId,
    appSecret,
    botId,
    botOpenId,
    allowedOpenIds,
    ownerOpenIds,
    domain,
    maxReplyBytes,
  };
}

/**
 * 合并 `config.yaml` 中的 `channels.feishu`（支持单对象、`apps[]` 与数组三形态）与插件挂载参数。
 * @param resourcesSnapshot `Resources` 配置快照。
 * @param rawPluginConfig 可选插件挂载参数。
 * @returns 归一化后的飞书总配置（含全量应用列表与顶层兼容字段）。
 */
function resolveFeishuConfig(
  resourcesSnapshot: checks.JimuConfig | undefined,
  rawPluginConfig: unknown,
): NormalizedFeishuConfig {
  const topRecord: Record<string, unknown> = {};
  let rawAppsList: unknown[] | undefined;

  const yamlChannels = resourcesSnapshot?.raw?.channels;
  let yamlFeishu: unknown;
  if (checks.isRecord(yamlChannels)) {
    yamlFeishu = yamlChannels.feishu;
  }
  if (yamlFeishu !== undefined && yamlFeishu !== null && !checks.isRecord(yamlFeishu) && !Array.isArray(yamlFeishu)) {
    throw new Error('channels.feishu 配置必须为对象或数组');
  }
  if (Array.isArray(yamlFeishu)) {
    rawAppsList = yamlFeishu;
  }
  if (checks.isRecord(yamlFeishu)) {
    Object.assign(topRecord, copySafeRecordFields(yamlFeishu));
    if (yamlFeishu.apps !== undefined && yamlFeishu.apps !== null) {
      if (!Array.isArray(yamlFeishu.apps)) {
        throw new Error('channels.feishu.apps 必须为数组');
      }
      rawAppsList = yamlFeishu.apps;
    }
  }

  const pluginSource = extractPluginFeishuSource(rawPluginConfig);
  if (Array.isArray(pluginSource)) {
    rawAppsList = pluginSource;
  }
  if (checks.isRecord(pluginSource)) {
    Object.assign(topRecord, copySafeRecordFields(pluginSource, new Set(['transport'])));
    if (pluginSource.apps !== undefined && pluginSource.apps !== null) {
      if (!Array.isArray(pluginSource.apps)) {
        throw new Error('channels.feishu.apps 必须为数组');
      }
      rawAppsList = pluginSource.apps;
    }
  }

  let topDomain = pickStringField(topRecord, ['domain']);
  if (topDomain.length === 0) {
    topDomain = 'feishu';
  }
  const topDefaults: TopLevelFeishuDefaults = {
    enabled: pickBooleanField(topRecord, ['enabled'], false),
    botId: pickStringField(topRecord, ['botId', 'bot_id', 'bot', 'defaultBot', 'default_bot']),
    allowedOpenIds: pickStringListField(topRecord, ['allowedOpenIds', 'allowed_open_ids']),
    ownerOpenIds: pickStringListField(topRecord, ['ownerOpenIds', 'owner_open_ids']),
    domain: topDomain,
    dedupTtlMs: pickPositiveIntField(topRecord, ['dedupTtlMs', 'dedup_ttl_ms'], DEFAULT_DEDUP_TTL_MS, 10, 86_400_000),
    dedupMaxEntries: pickPositiveIntField(
      topRecord,
      ['dedupMaxEntries', 'dedup_max_entries'],
      DEFAULT_DEDUP_MAX_ENTRIES,
      1,
      100_000,
    ),
    maxReplyBytes: pickPositiveIntField(
      topRecord,
      ['maxReplyBytes', 'max_reply_bytes'],
      transportMod.FEISHU_DEFAULT_MAX_CHUNK_BYTES,
      64,
      transportMod.FEISHU_HARD_MAX_BYTES,
    ),
  };

  const apps: NormalizedFeishuAppConfig[] = [];
  if (rawAppsList === undefined) {
    apps.push(normalizeSingleAppConfig({ appRecord: topRecord, topDefaults }));
  }
  if (rawAppsList !== undefined) {
    const appIndexById = new Map<string, number>();
    for (const rawEntry of rawAppsList) {
      if (!checks.isRecord(rawEntry)) {
        throw new Error('channels.feishu.apps[] 每项必须为对象');
      }
      const cleanRecord = copySafeRecordFields(rawEntry);
      const normalizedApp = normalizeSingleAppConfig({ appRecord: cleanRecord, topDefaults });
      if (normalizedApp.appId.length > 0) {
        const existingIdx = appIndexById.get(normalizedApp.appId);
        if (existingIdx !== undefined) {
          apps[existingIdx] = normalizedApp;
          continue;
        }
        appIndexById.set(normalizedApp.appId, apps.length);
      }
      apps.push(normalizedApp);
    }
  }

  const primaryApp = apps[0];
  return {
    enabled: apps.some((entry) => entry.enabled),
    appId: primaryApp?.appId ?? '',
    appSecret: primaryApp?.appSecret ?? '',
    botId: primaryApp?.botId ?? topDefaults.botId,
    botOpenId: primaryApp?.botOpenId ?? '',
    allowedOpenIds: primaryApp?.allowedOpenIds ?? topDefaults.allowedOpenIds,
    ownerOpenIds: primaryApp?.ownerOpenIds ?? topDefaults.ownerOpenIds,
    domain: primaryApp?.domain ?? topDefaults.domain,
    dedupTtlMs: topDefaults.dedupTtlMs,
    dedupMaxEntries: topDefaults.dedupMaxEntries,
    maxReplyBytes: topDefaults.maxReplyBytes,
    apps,
  };
}

/**
 * 判断单个飞书应用配置是否同时具备非空 `appId` 与 `appSecret` 凭证。
 * @param appConfig 归一化后的单个应用配置。
 * @returns 凭证完整返回 true。
 */
function hasValidAppCredentials(appConfig: NormalizedFeishuAppConfig): boolean {
  return appConfig.appId.length > 0 && appConfig.appSecret.length > 0;
}

/**
 * 构造 `(appId, messageId)` 复合去重键（防止多应用在同群收到同源消息时互相误判重复）。
 * @param appId 接收消息的飞书应用 ID。
 * @param messageId 飞书消息 ID。
 * @returns 复合去重键字符串。
 */
function buildMessageDedupKey(appId: string, messageId: string): string {
  const scope = appId || 'default';
  return `${scope}${APP_KEY_SEPARATOR}${messageId}`;
}

/**
 * 构造会话持久化存储键（多应用按 `${appId}::${chatId}` 隔离，空 `appId` 退化为裸 `chatId`）。
 * @param appId 飞书应用 ID。
 * @param chatId 飞书聊天 ID。
 * @returns 会话映射存储键。
 */
function buildAppChatKey(appId: string, chatId: string): string {
  if (appId.length === 0) return chatId;

  return `${appId}${APP_KEY_SEPARATOR}${chatId}`;
}

/**
 * 解析持久化会话映射键（兼容 `${appId}::${chatId}` 新格式与旧单应用裸 `chatId` 格式）。
 * @param rawKey 磁盘存储键名。
 * @returns 拆解后的 `appId`（旧格式为空串）与 `chatId`。
 */
function parsePersistedSessionKey(rawKey: string): { readonly appId: string; readonly chatId: string } {
  const sepIdx = rawKey.indexOf(APP_KEY_SEPARATOR);
  if (sepIdx > 0) {
    return {
      appId: rawKey.slice(0, sepIdx).trim(),
      chatId: rawKey.slice(sepIdx + APP_KEY_SEPARATOR.length).trim(),
    };
  }
  return { appId: '', chatId: rawKey.trim() };
}

/**
 * 解析并校验 `/stop` 或 `/停` 即时打断指令（兼容先导 `@BotName` 未被 mention 元数据剥离的场景）。
 * @param text 纯化后的消息正文。
 * @param botName 可选机器人显示名。
 * @returns 是否命中中止指令及可选附带原因文本。
 */
function parseStopCommand(
  text: string,
  botName?: string,
): { readonly isCommand: boolean; readonly reasonArg: string } {
  let candidate = text.trim();
  if (botName !== undefined && botName.trim().length > 0) {
    const cleanName = botName.trim();
    const botPrefix = `@${cleanName}`;
    if (candidate.toLowerCase().startsWith(botPrefix.toLowerCase())) {
      candidate = candidate.slice(botPrefix.length).trimStart();
    }
  }
  const matched = STOP_COMMAND_RE.exec(candidate);
  if (matched === null) return { isCommand: false, reasonArg: '' };

  return {
    isCommand: true,
    reasonArg: (matched[1] ?? '').trim(),
  };
}

/**
 * 幂等向 `Tools` 骨架服务注册单个飞书外发工具（已存在同名工具则静默跳过）。
 * @param input 工具骨架服务与待注册工具定义。
 */
function registerFeishuToolIfMissing(input: {
  readonly toolsSvc: Tools;       /** 工具骨架服务 */
  readonly toolSpec: ToolSpec;    /** 待注册工具定义 */
}): void {
  const existingTools = input.toolsSvc.listForKind('front');
  if (existingTools.some((entry) => entry.name === input.toolSpec.name)) return;

  input.toolsSvc.register(input.toolSpec);
}

/**
 * 清洗供飞书聊天气泡展示的单段安全文件名（剔除控制字符与斜杠）。
 * @param rawName 原始文件名字符串。
 * @param fallbackFilePath 兜底真实路径。
 * @returns 安全展示文件名。
 */
function buildSafeSendDisplayFileName(rawName: string | undefined, fallbackFilePath: string): string {
  const fallbackBase = path.basename(fallbackFilePath) || 'attachment.bin';
  let chosen = fallbackBase;
  if (rawName !== undefined && rawName.trim().length > 0) {
    chosen = rawName.trim();
  }
  const segments = chosen.split(/[\\/]/u);
  const tail = segments[segments.length - 1] ?? fallbackBase;
  const cleaned = tail
    .replace(/\.\./gu, '_')
    .replace(/[<>:"/\\|?*\r\n\t\0]/gu, '_')
    .replace(/^\.+/u, '')
    .trim();
  if (cleaned.length === 0) return fallbackBase;

  return cleaned.slice(0, 120);
}

/**
 * 解析并校验 `/new` 重开会话指令（支持单独 `/new` 或 `/new <后续问题>`）。
 * @param text 纯化后的消息文本。
 * @returns 命中指令时返回是否触发与可选后续提示正文。
 */
function parseNewSessionCommand(text: string): { readonly isCommand: boolean; readonly restText: string } {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '/new') return { isCommand: true, restText: '' };

  if (lower.startsWith('/new ') || lower.startsWith('/new\n') || lower.startsWith('/new\t')) {
    return { isCommand: true, restText: trimmed.slice(4).trim() };
  }
  return { isCommand: false, restText: trimmed };
}

/** 单张图片嵌入 Bot Base64 Data URL 允许的最大原始字节数（4MB）。 */
const MAX_BOT_IMAGE_DATA_URL_BYTES = 4 * 1024 * 1024;

/** 文本附件嵌入 `textPreview` 允许的最大字节数（32KB）。 */
const MAX_TEXT_ATTACHMENT_PREVIEW_BYTES = 32 * 1024;

/** 飞书媒体默认扩展名到 MIME 类型映射表。 */
const EXT_TO_MIME_MAP = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.pdf', 'application/pdf'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.opus', 'audio/opus'],
  ['.ogg', 'audio/ogg'],
  ['.mp4', 'video/mp4'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.json', 'application/json'],
  ['.yaml', 'text/yaml'],
  ['.yml', 'text/yaml'],
  ['.csv', 'text/csv'],
  ['.log', 'text/plain'],
  ['.ts', 'text/plain'],
  ['.js', 'text/plain'],
]);

/** MIME 类型到默认文件扩展名映射表。 */
const MIME_TO_EXT_MAP = new Map<string, string>([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['application/pdf', '.pdf'],
  ['audio/mpeg', '.mp3'],
  ['audio/wav', '.wav'],
  ['audio/opus', '.opus'],
  ['audio/ogg', '.ogg'],
  ['video/mp4', '.mp4'],
  ['text/plain', '.txt'],
  ['text/markdown', '.md'],
  ['application/json', '.json'],
]);

/** 适合读取文本预览的扩展名集合。 */
const TEXT_PREVIEW_EXT_SET = new Set([
  '.txt',
  '.md',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.log',
  '.ts',
  '.js',
  '.mjs',
  '.py',
  '.sql',
  '.xml',
  '.html',
]);

/**
 * 依据二进制魔数、响应 Content-Type 与文件名扩展名推断可靠 MIME 类型（确保常见图片/PDF 命中白名单）。
 * @param input 二进制缓冲、响应头 Content-Type 与可选原始文件名（单对象入参 `#783`）。
 * @returns 归一化小写 MIME 类型字符串。
 */
function detectFeishuMediaMime(input: {
  readonly buffer: Buffer;                                     /** 资源二进制数据 */
  readonly contentType?: string;                               /** 可选响应头 Content-Type */
  readonly fileName?: string;                                  /** 可选原始文件名 */
  readonly mediaKind: 'image' | 'file' | 'audio' | 'video';    /** 媒体类别 */
}): string {
  const buf = input.buffer;
  if (buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.byteLength >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
    return 'image/gif';
  }
  if (
    buf.byteLength >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.byteLength >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return 'application/pdf';
  }
  if (
    buf.byteLength >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }

  const headerMime = (input.contentType ?? '').split(';')[0].trim().toLowerCase();
  if (headerMime.length > 0 && headerMime !== 'application/octet-stream') return headerMime;

  if (input.fileName !== undefined) {
    const ext = path.extname(input.fileName.trim()).toLowerCase();
    const mapped = EXT_TO_MIME_MAP.get(ext);
    if (mapped !== undefined) return mapped;
  }

  if (input.mediaKind === 'image') return 'image/png';
  if (input.mediaKind === 'audio') return 'audio/opus';
  if (input.mediaKind === 'video') return 'video/mp4';

  return 'application/octet-stream';
}

/**
 * 清洗并构造严格遵守 SEC-03 的单段安全落盘文件名（剔除 `..`、盘符、斜杠与控制字符）。
 * @param input 媒体类型、Key、原始文件名、MIME 与消息 ID（单对象入参 `#783`）。
 * @returns 仅含安全 ASCII/中文字符与扩展名的单层文件名。
 */
function buildSafeInboxFileName(input: {
  readonly kind: 'image' | 'file' | 'audio' | 'video';    /** 媒体类别 */
  readonly fileKey: string;                               /** 飞书文件或图片 Key */
  readonly rawName?: string;                              /** 可选原始文件名 */
  readonly mimeType: string;                              /** 推断出的 MIME 类型 */
  readonly messageId: string;                             /** 所属消息 ID */
}): string {
  const hashTag = crypto
    .createHash('sha1')
    .update(`${input.messageId}:${input.fileKey}`)
    .digest('hex')
    .slice(0, 8);

  let rawBase = '';
  if (input.rawName !== undefined && input.rawName.trim().length > 0) {
    const segments = input.rawName.trim().split(/[\\/]/u);
    const tail = segments[segments.length - 1] ?? '';
    rawBase = tail
      .replace(/\.\./gu, '_')
      .replace(/[<>:"/\\|?*\0]/gu, '_')
      .replace(/^\.+/u, '')
      .trim();
  }

  if (rawBase.length > 0) {
    const ext = path.extname(rawBase).slice(0, 16);
    const stem = path.basename(rawBase, ext).slice(0, 80) || input.kind;
    let finalExt = ext;
    if (finalExt.length === 0) {
      finalExt = MIME_TO_EXT_MAP.get(input.mimeType) ?? '';
    }
    return `${input.kind}_${hashTag}_${stem}${finalExt}`;
  }

  const fallbackExt = MIME_TO_EXT_MAP.get(input.mimeType) ?? '.bin';
  return `${input.kind}_${hashTag}${fallbackExt}`;
}

/**
 * 将本地落盘路径格式化为飞书 `@<路径>` 标记（含空白符时自动加双引号以便 Relay 精确剥离）。
 * @param savedPath 本地文件物理路径。
 * @returns `@<路径>` 或 `@"<路径>"` 文本。
 */
function formatAtMentionPath(savedPath: string): string {
  if (/\s/u.test(savedPath)) return `@"${savedPath}"`;

  return `@${savedPath}`;
}

/**
 * 返回本地日期目录名 `YYYY-MM-DD`（用于按天分片落盘 `channels/feishu/chats/<person>/files/YYYY-MM-DD/`）。
 * @param nowMs 毫秒时间戳。
 * @returns `YYYY-MM-DD` 字符串。
 */
function formatInboxDateFolder(nowMs: number): string {
  return formatLocalDateStamp(nowMs).dateStr;
}

/**
 * 格式化本地日期与时间字符串（与 Relay per-person Markdown 日记格式完全对齐）。
 * @param nowMs 毫秒时间戳。
 * @returns 包含 `YYYY-MM-DD` 与 `HH:MM:SS` 的对象。
 */
function formatLocalDateStamp(nowMs: number): { readonly dateStr: string; readonly timeStr: string } {
  const dt = new Date(nowMs);
  const pad2 = (num: number): string => String(num).padStart(2, '0');
  const dateStr = `${String(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const timeStr = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
  return { dateStr, timeStr };
}

/** 禁止通过飞书文件发送接口或工具外发的受保护系统敏感文件名集合（小写归一化）。 */
const FORBIDDEN_FEISHU_SEND_BASENAMES = new Set([
  'config.yaml',
  'config.yml',
  '.env',
  'jimubots.db',
  'paired-owners.json',
  'chat-sessions.json',
  'chat-buckets.json',
]);

/** 禁止通过飞书文件发送接口或工具外发的受保护数据库文件扩展名列表。 */
const FORBIDDEN_FEISHU_SEND_EXTS: readonly string[] = [
  '.db',
  '.db-wal',
  '.db-shm',
  '.sqlite',
  '.sqlite3',
];

/**
 * 校验待发送文件路径是否命中受保护的系统配置、环境变量或数据库敏感文件（`SEC-03` 强阻断）。
 * @param candidatePath 待校验相对路径或文件名。
 */
function assertNotSensitiveSendPath(candidatePath: string): void {
  const segments = candidatePath.split(/[\\/]/u).filter((seg) => seg.length > 0);
  const tail = (segments[segments.length - 1] ?? '').trim().toLowerCase();
  if (tail.length === 0) return;

  const isForbiddenName =
    FORBIDDEN_FEISHU_SEND_BASENAMES.has(tail)
    || tail.startsWith('.env.')
    || FORBIDDEN_FEISHU_SEND_EXTS.some((ext) => tail.endsWith(ext));
  if (isForbiddenName) {
    throw new security.SecurityError('SEC-03', 403, `禁止外发受保护系统敏感文件：${candidatePath}`);
  }
}

/**
 * 校验并提取 HTTP JSON 请求体中的可选字符串字段（非字符串立即返回 400 错误文案）。
 * @param input 请求体对象与目标字段名（单对象入参 `#783`）。
 * @returns 校验通过时返回裁剪后的可选非空串；非法类型返回错误信息。
 */
function parseOptionalRouteStringField(input: {
  readonly body: Record<string, unknown>;    /** HTTP JSON 请求体对象 */
  readonly key: string;                      /** 待校验的可选字段名 */
}): { readonly ok: true; readonly value?: string } | { readonly ok: false; readonly error: string } {
  const rawVal = input.body[input.key];
  if (rawVal === undefined || rawVal === null) return { ok: true };
  if (typeof rawVal !== 'string') return { ok: false, error: `${input.key} 必须为字符串` };

  const trimmed = rawVal.trim();
  if (trimmed.length === 0) return { ok: true };

  return { ok: true, value: trimmed };
}

/**
 * 将飞书成员目录名严格净化为 `[A-Za-z0-9_-]` 安全单段目录名（满足 SEC-03 防路径穿越红线）。
 * @param rawSegment 原始成员或助手目录名。
 * @returns 仅含安全字符的非空目录段名。
 */
function sanitizeFeishuPersonFolderSegment(rawSegment: string): string {
  const replaced = rawSegment.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
  if (replaced.length > 0) return replaced.slice(0, 64);

  return 'guest_unknown';
}

/**
 * 为未匹配 `sender_p2p_direct` 的飞书外部访客构造 SEC-03 安全单段目录名 `guest_<safeOpenId>`。
 * @param senderOpenId 发送者飞书 open_id。
 * @returns 安全访客目录段名。
 */
function formatFeishuGuestFolderSegment(senderOpenId: string): string {
  const cleaned = senderOpenId.replace(/[^A-Za-z0-9_-]+/gu, '_').replace(/^_+|_+$/gu, '');
  if (cleaned.length > 0) return `guest_${cleaned.slice(0, 48)}`;

  return 'guest_unknown';
}

/**
 * 从单份 relay 配置对象中查找匹配 `(botId, senderOpenId)` 的 `sender_p2p_direct` 目标助手名称。
 * @param input relay 配置对象、目标机器人 ID 与发送者 open_id（单对象入参 `#783`）。
 * @returns 命中的助手名称；未命中返回 undefined。
 */
function matchSenderDirectInRelayRecord(input: {
  readonly relayRecord: Record<string, unknown>;    /** relay 配置段对象 */
  readonly botId: string;                           /** 目标前台机器人 ID */
  readonly senderOpenId: string;                    /** 发送者飞书 open_id */
}): string | undefined {
  const rawList = input.relayRecord.senderP2pDirect ?? input.relayRecord.sender_p2p_direct;
  if (!Array.isArray(rawList)) return undefined;

  for (const entry of rawList) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    const ruleBot = pickStringField(entry, ['bot']);
    const ruleOpenId = pickStringField(entry, ['openId', 'open_id']);
    const ruleHelper = pickStringField(entry, ['helper']);
    if (ruleBot === input.botId && ruleOpenId === input.senderOpenId && ruleHelper.length > 0) {
      return ruleHelper;
    }
  }
  return undefined;
}

/**
 * 从已加载的 `Resources` 配置快照（`config.raw.relay` 与 `plugins[collab|relay]`）解析 `(botId, senderOpenId)` 的专属好友目录名。
 * @param input 配置快照、目标机器人 ID 与发送者 open_id（单对象入参 `#783`）。
 * @returns 命中的助手名称；未命中返回 undefined。
 */
function findSenderDirectHelperInConfig(input: {
  readonly resourcesSnapshot: checks.JimuConfig | undefined;    /** Resources 配置快照 */
  readonly botId: string;                                       /** 目标前台机器人 ID */
  readonly senderOpenId: string;                                /** 发送者飞书 open_id */
}): string | undefined {
  const rawRelay = input.resourcesSnapshot?.raw?.relay;
  if (checks.isRecord(rawRelay)) {
    const fromTop = matchSenderDirectInRelayRecord({
      relayRecord: rawRelay,
      botId: input.botId,
      senderOpenId: input.senderOpenId,
    });
    if (fromTop !== undefined) return fromTop;
  }

  const pluginEntries = input.resourcesSnapshot?.plugins;
  if (pluginEntries === undefined) return undefined;

  for (const entry of pluginEntries) {
    if (entry.name !== 'collab' && entry.name !== 'relay') {
      continue;
    }
    let relayObj: Record<string, unknown> = entry.config;
    if (entry.name === 'collab' && checks.isRecord(entry.config.relay)) {
      relayObj = entry.config.relay;
    }
    const fromPlugin = matchSenderDirectInRelayRecord({
      relayRecord: relayObj,
      botId: input.botId,
      senderOpenId: input.senderOpenId,
    });
    if (fromPlugin !== undefined) return fromPlugin;
  }
  return undefined;
}

/**
 * 按顺序将文本中的媒体占位标记（如 `[图片]`）逐一替换为带落盘路径的标记（如 `[图片] @<path>`）。
 * @param rawText 原始提取文本。
 * @param replacements 按出现顺序排列的 `{ token, replacement }` 列表。
 * @returns 替换后的完整文本。
 */
function replaceSequentialMediaTokens(
  rawText: string,
  replacements: ReadonlyArray<{ readonly token: string; readonly replacement: string }>,
): string {
  if (replacements.length === 0) return rawText;

  let result = rawText;
  let searchCursor = 0;
  for (const item of replacements) {
    const foundIdx = result.indexOf(item.token, searchCursor);
    if (foundIdx < 0) {
      if (result.length > 0) {
        result = `${result}\n${item.replacement}`;
      }
      if (result.length === 0) {
        result = item.replacement;
      }
      searchCursor = result.length;
      continue;
    }
    const before = result.slice(0, foundIdx);
    const after = result.slice(foundIdx + item.token.length);
    result = `${before}${item.replacement}${after}`;
    searchCursor = before.length + item.replacement.length;
  }
  return result;
}

/**
 * 将飞书入站媒体附件清单转换为 `BotsService.receiveMessage` 可消费的安全 `ChatAttachment[]`。
 * @param attachments 飞书入站媒体附件清单。
 * @returns 适配后的 Bot 聊天附件数组（最多保留 8 项）。
 */
function toBotChatAttachments(attachments: readonly FeishuInboundAttachment[]): ChatAttachment[] {
  const converted: ChatAttachment[] = [];
  for (const att of attachments.slice(0, 8)) {
    let kind: 'image' | 'file' = 'file';
    if (att.kind === 'image') {
      kind = 'image';
    }
    const item: { -readonly [K in keyof ChatAttachment]: ChatAttachment[K] } = {
      id: att.id,
      name: att.name,
      mimeType: att.mimeType,
      size: att.sizeBytes,
      kind,
    };
    if (kind === 'image' && att.dataUrl !== undefined) {
      item.dataUrl = att.dataUrl;
    }
    if (att.textPreview !== undefined && att.textPreview.length > 0) {
      item.textPreview = att.textPreview;
    }
    converted.push(item);
  }
  return converted;
}

/** 匹配 Windows 盘符绝对路径。 */
const WINDOWS_ABS_PATH_RE = /\b[A-Za-z]:(?:[\\/][^\\/\s"'<>()|*?`]+)+/gu;

/** 匹配常见 POSIX 宿主机绝对路径（保留前导分隔符且绝不误伤 HTTP/HTTPS URL）。 */
const POSIX_ABS_PATH_ROOTS = [
  'Users', 'home', 'tmp', 'var', 'etc', 'opt', 'mnt', 'root', 'srv',
  'Volumes', 'private', 'data', 'workspace', 'workspaces', 'app', 'usr', 'Library', 'System',
].join('|');
const POSIX_ABS_PATH_RE = new RegExp(
  `(^|[\\s"'([：:，,@])(\\/(?:${POSIX_ABS_PATH_ROOTS})(?:\\/[^\\s"'<>()|*?` + '`]+)+)',
  'gu',
);

/**
 * 脱敏文本中的宿主机绝对路径（仅保留最后一段文件名，防止群聊或非主人回复泄露本机用户名与目录结构，同时完整保留 URL）。
 * @param text 原始出站文本。
 * @returns 已隐藏宿主机绝对路径前缀的文本。
 */
export function hideLocalPaths(text: string): string {
  if (text.length === 0) return text;

  const extractBasename = (rawPath: string): string => {
    const trimmed = rawPath.replace(/[\\/]+$/u, '');
    const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    if (lastSep >= 0 && lastSep + 1 < trimmed.length) return trimmed.slice(lastSep + 1);

    return rawPath;
  };

  let sanitized = text.replace(WINDOWS_ABS_PATH_RE, (matched) => extractBasename(matched));
  sanitized = sanitized.replace(POSIX_ABS_PATH_RE, (_full, prefix: string, matchedPath: string) => {
    return `${prefix}${extractBasename(matchedPath)}`;
  });
  return sanitized;
}

/**
 * 生成安全的飞书前台持久会话 ID（保留 `ses_feishu_` 前缀供渠道识别）。
 * @param sessionSeed 用于生成短哈希摘要的会话键（`chatId` 或 `${appId}::${chatId}`）。
 * @returns 新生成的唯一会话 ID。
 */
function createChatSessionId(sessionSeed: string): string {
  const chatHash = crypto.createHash('sha1').update(sessionSeed).digest('hex').slice(0, 6);
  const nonce = crypto.randomBytes(4).toString('hex');
  return `ses_feishu_${chatHash}_${nonce}`;
}

/** 飞书单聊遭遇底层英文运行时异常时的友好中文兜底回复。 */
export const FEISHU_P2P_INTERNAL_ERROR_REPLY = '处理消息时遇到服务内部异常，已记录日志，请稍后重试。';

/** 识别未脱敏英文 JS/运行时异常或堆栈帧的匹配规则列表。 */
const RAW_ENGLISH_RUNTIME_ERROR_PATTERNS: readonly RegExp[] = [
  /undefined is not an object/iu,
  /null is not an object/iu,
  /cannot read propert/iu,
  /is not a function/iu,
  /is not defined/iu,
  /is not iterable/iu,
  /is not a constructor/iu,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)\b/u,
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ERR_[A-Z0-9_]+)\b/u,
  /(?:^|\n)\s*at\s+\S+\s*\(/u,
  /\bat\s+[A-Za-z_$][\w$.]*\s*\(/u,
];

/** `resolveSafeFeishuBotReplyText` 单对象入参（遵循 `#783` 规范）。 */
export interface ResolveSafeFeishuBotReplyInput {
  readonly status: string;      /** 机器人轮次执行状态（done / failed / stopped 等） */
  readonly reply: string;       /** 机器人原始回复文本 */
  readonly chatType: string;    /** 聊天场景类型（group / p2p / 空串） */
  readonly isOwner: boolean;    /** 发送者是否命中老板身份 */
}

/**
 * 判断失败回复文本是否包含原始英文 JS/运行时崩溃或堆栈特征。
 * @param text 待检测的失败文本。
 * @returns 命中底层英文异常特征返回 true。
 */
function isRawEnglishRuntimeErrorText(text: string): boolean {
  for (const pattern of RAW_ENGLISH_RUNTIME_ERROR_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * 飞书出站机器人回复错误隔离守卫：
 * 1. 非 `failed` 状态原样透传；
 * 2. `failed` 且位于群聊（`chatType === 'group'`）时返回空串，彻底阻断内部异常外泄至群聊；
 * 3. `failed` 且位于单聊时，若包含原始英文 JS/运行时异常或堆栈，替换为简洁中文兜底提示；
 *    若已是面向用户的友好中文提示则保留返回。
 * @param input 轮次状态、原始回复文本、聊天类型与老板标识（单对象入参 `#783`）。
 * @returns 可安全回传飞书的正文；空串表示应静默抑制发送并仅记录本地日志。
 */
export function resolveSafeFeishuBotReplyText(input: ResolveSafeFeishuBotReplyInput): string {
  if (input.status !== 'failed') return input.reply;

  const normalizedChatType = input.chatType.trim().toLowerCase();
  //G 群聊中绝不广播内部执行失败详情，静默抑制发送并由调用方记本地脱敏日志。
  if (normalizedChatType === 'group') return '';

  const trimmed = input.reply.trim();
  if (trimmed.length === 0) return '';

  if (isRawEnglishRuntimeErrorText(trimmed)) return FEISHU_P2P_INTERNAL_ERROR_REPLY;

  return input.reply;
}

/**
 * 统一向 HTTP 调用方回写非 SecurityError 的路由错误（自动脱敏任何密钥文本并透传 SecurityError）。
 * @param error 捕获的异常对象。
 * @param reply Fastify 响应对象。
 * @param extraSecrets 需要脱敏的额外密钥数组。
 */
async function sendFeishuRouteError(
  error: unknown,
  reply: FastifyReply,
  extraSecrets: readonly string[],
): Promise<void> {
  if (error instanceof security.SecurityError) {
    throw error;
  }

  let rawMessage = String(error);
  if (error instanceof Error) {
    rawMessage = error.message;
  }
  const safeMessage = transportMod.sanitizeSecretText(rawMessage, extraSecrets);
  await reply.code(502).send({
    ok: false,
    error: safeMessage,
  });
}

/**
 * 飞书渠道多应用并发收发服务（Cordis Service: `feishu`）：
 * 负责维护多应用独立长连接生命周期、`(appId, messageId)` 复合去重、防自回环、白名单校验、
 * 多应用隔离会话映射、`channel/after-receive` 单入口直通分派、`channel/send` 按 `appId` 防串号回发以及受控路由。
 */
export class FeishuService extends cordis.Service {
  private readonly rawPluginConfig: unknown;                        /** 插件挂载时传入的原始配置 */
  private runtimeConfig: NormalizedFeishuConfig;                    /** 当前已校验生效的汇总配置快照 */
  private appRuntimes: FeishuAppRuntime[] = [];                     /** 有序活跃应用运行时状态列表 */
  private appRuntimeById = new Map<string, FeishuAppRuntime>();     /** appId -> 运行时状态快速索引 */
  private defaultInjectedTransport: FeishuTransport | undefined;    /** 未指定 appId 时注入的默认传输层 */
  /** 按 appId 缓存的自定义传输层。 */
  private readonly injectedTransportByApp = new Map<string, FeishuTransport>();

  private readonly seenMessageIds = new Map<string, number>();         /** `${appId}::${messageId}` -> 接收时间戳 */
  private readonly inFlightMessageIds = new Set<string>();             /** 处理中并发 `${appId}::${messageId}` 锁 */
  private readonly chatSessions = new Map<string, string>();           /** `${appId}::${chatId}` -> sessionId */
  private readonly sessionToChat = new Map<string, string>();          /** sessionId -> chatId 反向索引 */
  private readonly sessionToApp = new Map<string, string>();           /** sessionId -> appId 反向索引 */
  private readonly chatToApp = new Map<string, string>();              /** chatId -> 最近活跃 appId 兜底索引 */
  private readonly chatQueue = new sessionHelpers.SerialKeyQueue();    /** 同应用同 chatId 串行队列锁 */
  private readonly sessionStorePath: string;                           /** 持久化会话映射文件绝对路径 */
  private readonly chatBucketsStorePath: string;                       /** 持久化聊天归档桶元数据文件路径 */
  private readonly pairedOwnersStorePath: string;                      /** 持久化自动配对主人 open_id 文件路径 */
  private readonly pairedOwnerOpenIds = new Set<string>();             /** 经一次性配对码自动绑定的主人 open_id 集合 */
  /** `${appId}::${chatId}` -> 持久化归档桶线索（跨冷重启保持 Friend_* / 群聊归档桶一致）。 */
  private readonly persistedChatBuckets = new Map<
    string,
    {
      readonly senderOpenId: string;    /** 最近入站发送者飞书 open_id */
      readonly botId: string;           /** 所属前台机器人 ID */
      readonly chatType: string;        /** 聊天场景类型（p2p / group） */
      readonly isOwner: boolean;        /** 是否命中老板身份 */
      readonly updatedAt: number;       /** 最近更新毫秒时间戳 */
    }
  >();
  /** `${appId}::${chatId}` -> 正在运行中的活跃聊天句柄映射。 */
  private readonly activeChatRuns = new Map<string, FeishuActiveRunEntry>();
  /** `${appId}::${messageId}` -> 正在运行中的入站消息句柄映射。 */
  private readonly activeRunsByMessageId = new Map<string, FeishuActiveRunEntry>();
  private readonly sessionOwnerMap = new Map<string, boolean>();       /** sessionId -> 最新入站发送者是否为老板 */
  private readonly chatTypeByChat = new Map<string, string>();         /** chatId -> 最近观察到的聊天类型（p2p / group） */
  private feishuToolsRegistered = false;                               /** 是否已向 ctx.tools 注册飞书外发工具 */
  /** 移交下游 Relay 处理中的 Typing 表情回应句柄缓存（供回复送达时撤回）。 */
  private readonly pendingTypingReactions = new Map<
    string,
    {
      readonly appId: string;         /** 所属飞书应用 ID */
      readonly messageId: string;     /** 原飞书入站消息 ID */
      readonly reactionId: string;    /** 飞书表情回应 ID */
      readonly sessionId: string;     /** 关联会话 ID */
    }
  >();

  /** 最近入站飞书发送者有界 LRU 映射（上限 100 条，键为 `${appId}::${senderOpenId}::${chatId}`）。 */
  private readonly recentSenders = new Map<string, FeishuRecentSenderRecord>();

  /** 当前有效的一次性配对码。 */
  private activePairingCode: { readonly code: string; readonly expiresAt: number } | undefined;
  private disposed = false;                                               /** 服务是否已进入停机清理状态 */
  private dedupSweepTimer: ReturnType<typeof setInterval> | undefined;    /** 定期清理过期去重键的定时器 */

  /**
   * 构造飞书渠道服务：解析配置、初始化多应用运行时、恢复持久化会话映射并挂接 Cordis 事件。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置参数。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'feishu');
    this.rawPluginConfig = rawConfig;
    this.runtimeConfig = resolveFeishuConfig(readResourcesSnapshot(ctx.resources), rawConfig);

    if (checks.isRecord(rawConfig) && rawConfig.transport !== undefined) {
      this.defaultInjectedTransport = rawConfig.transport as FeishuTransport;
    }

    this.initializeAppRuntimes();

    const runtimeDir = ctx.resources.getRuntimeDir('channels/feishu');
    this.sessionStorePath = path.join(runtimeDir, CHAT_SESSIONS_FILE_NAME);
    this.chatBucketsStorePath = path.join(runtimeDir, CHAT_BUCKETS_FILE_NAME);
    this.pairedOwnersStorePath = path.join(runtimeDir, PAIRED_OWNERS_FILE_NAME);
    this.loadPersistedPairedOwners();
    this.syncAllOpenIdSets();
    this.loadPersistedChatSessions();
    this.loadPersistedChatBuckets();
    this.startDedupSweepTimer();
    this.registerFeishuTools();

    //M 注册受 SEC-01 保护的状态查询与主动推送 HTTP 路由。
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });

    //M 仅当全部内置插件挂载就绪且对应应用 enabled=true + 凭证完整时，才启动飞书长连接。
    ctx.on('ready', () => {
      this.registerFeishuTools();
      void this.connect().catch((err: unknown) => {
        this.logSafeError('飞书渠道就绪连接失败', err);
      });
    });

    //M 配置重载后热刷新多应用列表、白名单、老板名单并按需重连或断开长连接。
    ctx.on('config/reloaded', () => {
      void this.reloadFromConfig().catch((err: unknown) => {
        this.logSafeError('飞书渠道配置热重载失败', err);
      });
    });

    //M 监听 channel/send 事件（仅响应 channel === 'feishu'），衔接 relay 等异步消费端原路回信。
    ctx.on('channel/send', (payload: unknown) => this.handleChannelSendEvent(payload));

    //M 监听 session-queue/settled：补发重启恢复完成或后台子会话回流至飞书父会话且无本进程等待者的回复。
    ctx.on('session-queue/settled', (settled: QueueSettled) => {
      if (this.disposed || settled.delivered) return;
      if (settled.item.origin.channel !== 'feishu') return;
      if (settled.item.status !== 'done' || settled.outcome.status === 'stopped') return;

      const replyText = settled.outcome.reply.trim();
      const chatId = settled.item.origin.chatId?.trim() ?? '';
      if (replyText.length === 0 || chatId.length === 0) return;

      let chatType = this.chatTypeByChat.get(chatId) ?? '';
      const memoryScopes = settled.item.input.turnPolicy?.memoryScopes ?? [];
      if (chatType.length === 0 && memoryScopes.some((scope) => scope.startsWith('feishu:group:'))) {
        chatType = 'group';
      }
      const isOwner = settled.item.input.turnPolicy?.role === 'owner'
        || this.sessionOwnerMap.get(settled.item.sessionId) === true;
      const safeReplyText = resolveSafeFeishuBotReplyText({
        status: settled.outcome.status,
        reply: settled.outcome.reply,
        chatType,
        isOwner,
      });
      if (safeReplyText.trim().length === 0) {
        this.logSafeError(
          `飞书异步回补失败回复已静默隔离（chatId=${chatId}, status=${settled.outcome.status}）`,
          settled.outcome.reply,
        );
        return;
      }

      void this.trySendReply({
        appId: settled.item.origin.appId,
        chatId,
        sessionId: settled.item.sessionId,
        replyToMessageId: settled.item.origin.replyToMessageId,
        text: safeReplyText,
      });
    });

    //M 插件卸载或容器关闭时干净停掉全部 WSClient 与定时清理器，确保零泄漏。
    ctx.effect(() => {
      return async () => {
        await this.dispose();
      };
    });
  }

  /**
   * 注入或清除可替换的传输层实现（省略 `appId` 时绑定默认/主应用，传入 `appId` 时绑定到指定应用）。
   * @param transport 自定义传输层实例；传 `undefined` 恢复默认 `@larksuiteoapi/node-sdk` 传输层。
   * @param appId 可选目标飞书应用 ID（多应用测试注入独立传输桩专用）。
   */
  setTransport(transport: FeishuTransport | undefined, appId?: string): void {
    const cleanAppId = appId?.trim() ?? '';
    if (cleanAppId.length > 0) {
      if (transport === undefined) {
        this.injectedTransportByApp.delete(cleanAppId);
      }
      if (transport !== undefined) {
        this.injectedTransportByApp.set(cleanAppId, transport);
      }
      const targetRuntime = this.appRuntimeById.get(cleanAppId);
      if (targetRuntime !== undefined) {
        this.applyInjectedTransportToRuntime(targetRuntime, transport);
      }
      return;
    }

    this.defaultInjectedTransport = transport;
    const primaryRuntime = this.getPrimaryAppRuntime();
    if (primaryRuntime !== undefined) {
      this.applyInjectedTransportToRuntime(primaryRuntime, transport);
    }
  }

  /**
   * 返回脱敏后的飞书渠道运行状态快照（含顶层向后兼容字段与 `apps[]` 多应用明细，SEC-02 严禁暴露 `appSecret`）。
   * @returns 不含任何敏感密钥的状态摘要对象。
   */
  getStatus(): FeishuStatusSnapshot {
    const appSnapshots: FeishuAppStatusSnapshot[] = this.appRuntimes.map((appRuntime) => ({
      appId: appRuntime.config.appId,
      botId: this.resolveTargetBotId(appRuntime),
      enabled: appRuntime.config.enabled,
      connected: appRuntime.connected,
      hasCredentials: hasValidAppCredentials(appRuntime.config),
      processedCount: appRuntime.processedCount,
    }));

    const enabled = appSnapshots.some((item) => item.enabled);
    const connected = appSnapshots.some((item) => item.connected);
    const hasCredentials = appSnapshots.some((item) => item.hasCredentials);
    let processedCount = 0;
    for (const item of appSnapshots) {
      processedCount += item.processedCount;
    }

    return {
      enabled,
      connected,
      botId: this.resolveTargetBotId(this.getPrimaryAppRuntime()),
      hasCredentials,
      activeChatCount: this.chatSessions.size,
      processedCount,
      pairedOwnerCount: this.pairedOwnerOpenIds.size,
      apps: appSnapshots,
      recentSenders: Array.from(this.recentSenders.values()).reverse(),
    };
  }

  /**
   * 签发一个单次有效、默认 5 分钟过期的一次性飞书认主配对码（严禁匿名调用）。
   * @param ttlMs 可选有效期毫秒数（默认 5 分钟，上限 30 分钟）。
   * @returns 一次性配对码、过期时间戳与完整飞书指令提示。
   */
  createPairingCode(ttlMs?: number): FeishuPairingCodeResult {
    let effectiveTtlMs = DEFAULT_PAIRING_TTL_MS;
    if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs >= 5_000) {
      effectiveTtlMs = Math.min(Math.floor(ttlMs), 30 * 60 * 1000);
    }
    const randomPart = crypto.randomBytes(4).toString('hex').toUpperCase();
    const code = `PAIR-${randomPart}`;
    const expiresAt = Date.now() + effectiveTtlMs;
    this.activePairingCode = { code, expiresAt };
    return {
      code,
      expiresAt,
      commandHint: `/pair ${code}`,
    };
  }

  /**
   * 依据当前配置为全部 `enabled === true` 且凭证完整的应用拉起独立飞书长连接。
   */
  async connect(): Promise<void> {
    if (this.disposed) return;

    const outcomes = await Promise.allSettled(
      this.appRuntimes.map(async (appRuntime) => {
        await this.connectApp(appRuntime);
      }),
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        throw outcome.reason;
      }
    }
  }

  /**
   * 主动断开全部活跃飞书长连接并重置连通状态。
   */
  async disconnect(): Promise<void> {
    await Promise.all(
      this.appRuntimes.map(async (appRuntime) => {
        await this.disconnectApp(appRuntime);
      }),
    );
  }

  /**
   * 响应配置热重载：刷新多应用配置、开关、凭证、白名单及路由映射，并平滑增删或重连长连接。
   */
  async reloadFromConfig(): Promise<void> {
    if (this.disposed) return;

    const prevRuntimes = this.appRuntimes;
    const prevBySlot = new Map<string, FeishuAppRuntime>();
    for (const prevRuntime of prevRuntimes) {
      prevBySlot.set(prevRuntime.slotKey, prevRuntime);
    }

    const nextConfig = resolveFeishuConfig(readResourcesSnapshot(this.ctx.resources), this.rawPluginConfig);
    this.runtimeConfig = nextConfig;
    this.restartDedupSweepTimer();

    const nextRuntimes: FeishuAppRuntime[] = [];
    const nextById = new Map<string, FeishuAppRuntime>();
    const prevSnapshotBySlot = new Map<string, NormalizedFeishuAppConfig>();
    const retainedSlots = new Set<string>();

    for (let idx = 0; idx < nextConfig.apps.length; idx += 1) {
      const nextAppCfg = nextConfig.apps[idx];
      const slotKey = this.resolveAppSlotKey(nextAppCfg.appId, idx);
      let matchedPrev = prevBySlot.get(slotKey);
      if (
        matchedPrev === undefined
        && nextConfig.apps.length === 1
        && prevRuntimes.length === 1
        && prevRuntimes[0].config.appId.length === 0
      ) {
        matchedPrev = prevRuntimes[0];
      }

      if (matchedPrev !== undefined) {
        prevSnapshotBySlot.set(slotKey, matchedPrev.config);
        retainedSlots.add(matchedPrev.slotKey);
        const updatedRuntime: FeishuAppRuntime = {
          slotKey,
          config: nextAppCfg,
          injectedTransport: this.resolveConfiguredTransportForApp({
            appId: nextAppCfg.appId,
            index: idx,
            previousInjected: matchedPrev.injectedTransport,
            allowDefaultFallback: nextConfig.apps.length === 1,
          }),
          activeTransport: matchedPrev.activeTransport,
          connected: matchedPrev.connected,
          discoveredBotOpenId: matchedPrev.discoveredBotOpenId,
          processedCount: matchedPrev.processedCount,
          allowedOpenIdSet: matchedPrev.allowedOpenIdSet,
          ownerOpenIdSet: matchedPrev.ownerOpenIdSet,
        };
        nextRuntimes.push(updatedRuntime);
        if (nextAppCfg.appId.length > 0) {
          nextById.set(nextAppCfg.appId, updatedRuntime);
        }
        continue;
      }

      const freshRuntime: FeishuAppRuntime = {
        slotKey,
        config: nextAppCfg,
        injectedTransport: this.resolveConfiguredTransportForApp({
          appId: nextAppCfg.appId,
          index: idx,
          previousInjected: undefined,
          allowDefaultFallback: nextConfig.apps.length === 1,
        }),
        activeTransport: undefined,
        connected: false,
        discoveredBotOpenId: '',
        processedCount: 0,
        allowedOpenIdSet: new Set<string>(),
        ownerOpenIdSet: new Set<string>(),
      };
      nextRuntimes.push(freshRuntime);
      if (nextAppCfg.appId.length > 0) {
        nextById.set(nextAppCfg.appId, freshRuntime);
      }
    }

    //M 断开已从配置中移除的旧应用长连接。
    for (const prevRuntime of prevRuntimes) {
      if (!retainedSlots.has(prevRuntime.slotKey)) {
        await this.disconnectApp(prevRuntime);
      }
    }

    this.appRuntimes = nextRuntimes;
    this.appRuntimeById = nextById;
    this.syncAllOpenIdSets();

    //M 逐一检查保留或新增应用的凭证变化与连接状态。
    for (const runtime of this.appRuntimes) {
      const nextApp = runtime.config;
      if (!nextApp.enabled || !hasValidAppCredentials(nextApp)) {
        await this.disconnectApp(runtime);
        continue;
      }

      const prevApp = prevSnapshotBySlot.get(runtime.slotKey);
      const credentialsChanged =
        prevApp === undefined
        || prevApp.appId !== nextApp.appId
        || prevApp.appSecret !== nextApp.appSecret
        || prevApp.domain !== nextApp.domain;
      if (!prevApp?.enabled || credentialsChanged || runtime.activeTransport === undefined) {
        await this.connectApp(runtime);
      }
    }
  }

  /**
   * 向指定飞书聊天异步回发纯文本消息（自动清洗裸 Markdown，按 `appId -> sessionToApp -> chatToApp -> 主应用` 分段发送）。
   * @param input 目标应用 ID、聊天 ID、可选引用消息 ID 与文本正文（遵循 `#783` 单对象入参）。
   * @returns 实际发送的应用 ID、分段文本数组及飞书消息 ID 列表。
   */
  async sendReply(input: SendReplyInput): Promise<SendReplyResult> {
    if (this.disposed) {
      throw new Error('飞书渠道服务已停止');
    }

    const cleanChatId = input.chatId.trim();
    if (cleanChatId.length === 0) {
      throw new Error('sendReply 要求非空 chatId');
    }

    const rawText = input.text;
    if (rawText.trim().length === 0) {
      throw new Error('sendReply 要求非空消息正文 text');
    }

    let cleanedText = transportMod.sanitizeFeishuOutboundText(rawText);
    if (cleanedText.length === 0) {
      cleanedText = rawText.trim();
    }
    //G Spec #2 (F-15)：对群聊出站回复自动剥离宿主机绝对路径前缀，私聊保持与 S7 一致不受影响。
    const knownChatType = this.chatTypeByChat.get(cleanChatId) ?? '';
    if (knownChatType === 'group') {
      cleanedText = hideLocalPaths(cleanedText);
    }

    const targetApp = this.resolveSendTargetApp({
      explicitAppId: input.appId,
      sessionId: input.sessionId,
      chatId: cleanChatId,
    });
    const senderTransport = targetApp.activeTransport ?? targetApp.injectedTransport;
    if (senderTransport === undefined) {
      throw new Error('飞书传输层未启用或未连接，无法发送消息');
    }

    const chunks = transportMod.splitTextByUtf8Bytes({
      text: cleanedText,
      maxBytes: targetApp.config.maxReplyBytes,
    });
    const cleanReplyId = input.replyToMessageId?.trim() ?? '';
    const messageIds: string[] = [];

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunkText = chunks[idx];
      let chunkReplyTo: string | undefined;
      if (idx === 0 && cleanReplyId.length > 0) {
        chunkReplyTo = cleanReplyId;
      }
      try {
        const res = await senderTransport.sendMessage({
          chatId: cleanChatId,
          text: chunkText,
          replyToMessageId: chunkReplyTo,
        });
        if (typeof res.messageId === 'string' && res.messageId.length > 0) {
          messageIds.push(res.messageId);
        }
      } catch (error: unknown) {
        throw this.toSafeError(error);
      }
    }

    return {
      appId: targetApp.config.appId || undefined,
      chatId: cleanChatId,
      chunks,
      messageIds,
    };
  }

  /**
   * 撤回机器人此前向飞书发送的消息（如 Relay 占位回执）；传输层不支持或失败时安全返回 false 不崩主流程。
   * @param input 待撤回消息 ID 及可选应用/会话/聊天定位线索（单对象入参 `#783`）。
   * @returns 成功撤回返回 true，失败或不支持返回 false。
   */
  async recallMessage(input: {
    readonly appId?: string;        /** 可选目标飞书应用 ID */
    readonly chatId?: string;       /** 可选目标聊天 ID */
    readonly sessionId?: string;    /** 可选关联会话 ID */
    readonly messageId: string;     /** 待撤回的飞书消息 ID */
  }): Promise<boolean> {
    if (this.disposed) return false;

    const cleanMessageId = input.messageId.trim();
    if (cleanMessageId.length === 0) return false;

    try {
      const targetApp = this.resolveSendTargetApp({
        explicitAppId: input.appId,
        sessionId: input.sessionId,
        chatId: input.chatId?.trim() ?? '',
      });
      const transport = targetApp.activeTransport ?? targetApp.injectedTransport;
      if (transport?.recallMessage === undefined) return false;

      await transport.recallMessage({ messageId: cleanMessageId });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 通过指定飞书应用的传输层上传并发送本地文件到目标飞书聊天（受 32MB SEC-05 与 SEC-02 脱敏保护）。
   * @param input 目标应用/聊天/会话线索、安全路径、展示文件名与二进制缓冲（`#783` 单对象入参）。
   * @returns 发送完成的消息 ID、文件 file_key 与消息类型。
   */
  async sendFile(input: SendFeishuFileInput): Promise<SendFeishuFileResult> {
    if (this.disposed) {
      throw new Error('飞书渠道服务已停止');
    }

    const cleanChatId = input.chatId.trim();
    if (cleanChatId.length === 0) {
      throw new Error('sendFile 要求非空 chatId');
    }
    if (input.buffer.byteLength === 0) {
      throw new Error('飞书不允许上传发送 0 字节空文件');
    }
    if (input.buffer.byteLength > security.MAX_REMOTE_MEDIA_BYTES) {
      throw new security.SecurityError(
        'SEC-05',
        413,
        `飞书发送文件超出 32MB 体积上限：${String(input.buffer.byteLength)} bytes`,
      );
    }

    const targetApp = this.resolveSendTargetApp({
      explicitAppId: input.appId,
      sessionId: input.sessionId,
      chatId: cleanChatId,
    });
    const senderTransport = targetApp.activeTransport ?? targetApp.injectedTransport;
    if (senderTransport === undefined || senderTransport.sendFile === undefined) {
      throw new Error('当前飞书传输层未启用或不支持 sendFile 上传发送文件能力');
    }

    try {
      const payload: FeishuTransportSendFileInput = {
        chatId: cleanChatId,
        filePath: input.filePath,
        fileName: input.fileName,
        buffer: input.buffer,
        replyToMessageId: input.replyToMessageId,
      };
      const sent: FeishuTransportSendFileResult = await senderTransport.sendFile(payload);
      return {
        appId: targetApp.config.appId || undefined,
        chatId: cleanChatId,
        messageId: sent.messageId,
        fileKey: sent.fileKey,
        msgType: sent.msgType,
      };
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      throw this.toSafeError(error);
    }
  }

  /**
   * 核心单入口入站消息处理管线：
   * 按 `appId` 锁定所属应用 -> 复合去重 -> 拦截机器人自回环 -> 白名单校验 -> 提取正文 ->
   * 拦截即时 `/stop`（免排队立即中止） -> 按 `${appId}::${chatId}` 映射稳定会话（含 `/new`）->
   * `channel/after-receive` -> 直投机器人 -> 异步原路回发。
   * @param event 飞书 `im.message.receive_v1` 原始事件对象。
   * @returns 结构化处理结果摘要（单条失败只记脱敏日志，不崩主循环）。
   */
  async handleInboundEvent(event: FeishuReceiveMessageEvent): Promise<FeishuInboundResult> {
    let rawPreviewText = '';
    if (typeof event.message?.content === 'string' && event.message.content.trim().length > 0) {
      try {
        const parsedContent = JSON.parse(event.message.content) as Record<string, unknown>;
        if (typeof parsedContent.text === 'string') {
          rawPreviewText = parsedContent.text;
        }
        if (rawPreviewText.length === 0 && typeof parsedContent.title === 'string') {
          rawPreviewText = parsedContent.title;
        }
      } catch {
        rawPreviewText = event.message.content;
      }
    }
    //G 入口阶段尚未核验发送者是否为主人，禁止访客借 `#debug` 提前翻开 Stack-Doc 深度采集标记（由 processChatMessageLocked 验权后按需补全）。
    const traceParams: Record<string, unknown> = {
      channel: 'feishu',
      chatType: event.message?.chat_type ?? '',
      rawMessageType: event.message?.message_type ?? '',
      userText: paramDiff.redactParamString(rawPreviewText, 2000).text,
      userTextPreview: paramDiff.buildRedactedTextPreview(rawPreviewText, 120),
      isDebug: false,
      status: 'received',
    };
    return await spanContext.traceFn({
      anchorKey: 'turn/src/plugins/feishu/index.ts#FeishuService.handleInboundEvent',
      sessionId: '',
      params: traceParams,
      run: async (): Promise<FeishuInboundResult> => {
        const res = await this.processInboundEvent({ event });
        traceParams.handled = res.handled;
        traceParams.action = res.action ?? '';
        traceParams.reason = res.reason ?? '';
        traceParams.botId = res.botId ?? '';
        traceParams.sessionId = res.sessionId ?? '';
        traceParams.replySent = res.replySent ?? false;
        if (res.botResult !== undefined) {
          traceParams.replyLength = res.botResult.reply.length;
          traceParams.replyText = paramDiff.redactParamString(res.botResult.reply, 4000).text;
          traceParams.replyPreview = paramDiff.buildRedactedTextPreview(res.botResult.reply, 120);
          let routeDecision = `local:${res.botId ?? ''}`;
          if (res.botResult.routedTo !== undefined && res.botResult.routedTo.length > 0) {
            routeDecision = `route:${res.botResult.routedTo}`;
          }
          traceParams.routeDecision = routeDecision;
          if (res.botResult.routedTo !== undefined && res.botResult.routedTo.length > 0) {
            traceParams.routeTarget = res.botResult.routedTo;
          }
        }
        let finalStatus = 'ignored';
        if (res.handled) {
          finalStatus = 'ok';
        }
        if (res.error !== undefined && res.error.length > 0) {
          finalStatus = 'error';
        }
        traceParams.status = finalStatus;
        return res;
      },
    });
  }

  /**
   * 响应飞书 `im.message.recalled_v1` 消息撤回事件：
   * 若被撤回消息正对应当前运行中的本地会话或挂起 Relay 会话，立即自动触发中止并撤回 Typing 表情回应。
   * @param event 飞书消息撤回事件载荷。
   * @returns 撤回联动中止结果摘要。
   */
  async handleMessageRecalledEvent(event: FeishuMessageRecalledEvent): Promise<FeishuMessageRecalledResult> {
    return await this.processMessageRecalledEvent({ event });
  }

  /**
   * 向 Fastify 服务挂接飞书状态查询与老板管理发信路由（强制遵守 `SEC-01` 与 `SEC-02`）。
   * @param server `JimuHttpServer` 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/feishu/status：受 SEC-01 requireVerified 保护，返回脱敏后的运行状态与多应用明细。
    app.get('/api/feishu/status', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      return {
        ok: true,
        ...this.getStatus(),
      };
    });

    //M 2. POST /api/feishu/send：受 SEC-01 requireBossAdmin 保护（支持可选 appId/sessionId 防串号）。
    app.post('/api/feishu/send', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      if (!checks.isRecord(req.body)) {
        await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
        return;
      }

      const rawChatId = req.body.chatId;
      if (typeof rawChatId !== 'string' || rawChatId.trim().length === 0) {
        await reply.code(400).send({ ok: false, error: '缺少非空字段 chatId' });
        return;
      }

      const rawText = req.body.text;
      if (typeof rawText !== 'string' || rawText.trim().length === 0) {
        await reply.code(400).send({ ok: false, error: '缺少非空字段 text' });
        return;
      }

      let targetAppId: string | undefined;
      if (req.body.appId !== undefined && req.body.appId !== null) {
        if (typeof req.body.appId !== 'string') {
          await reply.code(400).send({ ok: false, error: 'appId 必须为字符串' });
          return;
        }
        const trimmedAppId = req.body.appId.trim();
        if (trimmedAppId.length > 0) {
          targetAppId = trimmedAppId;
        }
      }

      let targetSessionId: string | undefined;
      if (req.body.sessionId !== undefined && req.body.sessionId !== null) {
        if (typeof req.body.sessionId !== 'string') {
          await reply.code(400).send({ ok: false, error: 'sessionId 必须为字符串' });
          return;
        }
        const trimmedSessionId = req.body.sessionId.trim();
        if (trimmedSessionId.length > 0) {
          targetSessionId = trimmedSessionId;
        }
      }

      let replyToMessageId: string | undefined;
      if (req.body.replyToMessageId !== undefined && req.body.replyToMessageId !== null) {
        if (typeof req.body.replyToMessageId !== 'string') {
          await reply.code(400).send({ ok: false, error: 'replyToMessageId 必须为字符串' });
          return;
        }
        const trimmedReplyId = req.body.replyToMessageId.trim();
        if (trimmedReplyId.length > 0) {
          replyToMessageId = trimmedReplyId;
        }
      }

      try {
        const result = await this.sendReply({
          appId: targetAppId,
          chatId: rawChatId.trim(),
          sessionId: targetSessionId,
          replyToMessageId,
          text: rawText,
        });
        this.appendProactiveChatTranscript({
          kind: 'send',
          appId: result.appId ?? targetAppId,
          chatId: result.chatId,
          sessionId: targetSessionId,
          text: rawText,
        });
        await reply.code(200).send({
          ok: true,
          ...result,
        });
      } catch (error: unknown) {
        await sendFeishuRouteError(error, reply, this.getAllAppSecrets());
      }
    });

    //M 2.5 POST /api/feishu/send-file：受 SEC-01 requireBossAdmin、SEC-03 路径沙箱与 SEC-05 32MB 保护的文件外发路由。
    app.post('/api/feishu/send-file', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      if (!checks.isRecord(req.body)) {
        await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
        return;
      }

      const rawChatId = req.body.chatId;
      if (typeof rawChatId !== 'string' || rawChatId.trim().length === 0) {
        await reply.code(400).send({ ok: false, error: '缺少非空字段 chatId' });
        return;
      }

      const rawFilePath = req.body.filePath;
      if (typeof rawFilePath !== 'string' || rawFilePath.trim().length === 0) {
        await reply.code(400).send({ ok: false, error: '缺少非空字段 filePath' });
        return;
      }

      const appIdCheck = parseOptionalRouteStringField({ body: req.body, key: 'appId' });
      if (!appIdCheck.ok) {
        await reply.code(400).send({ ok: false, error: appIdCheck.error });
        return;
      }
      const sessionIdCheck = parseOptionalRouteStringField({ body: req.body, key: 'sessionId' });
      if (!sessionIdCheck.ok) {
        await reply.code(400).send({ ok: false, error: sessionIdCheck.error });
        return;
      }
      const replyIdCheck = parseOptionalRouteStringField({ body: req.body, key: 'replyToMessageId' });
      if (!replyIdCheck.ok) {
        await reply.code(400).send({ ok: false, error: replyIdCheck.error });
        return;
      }
      const fileNameCheck = parseOptionalRouteStringField({ body: req.body, key: 'fileName' });
      if (!fileNameCheck.ok) {
        await reply.code(400).send({ ok: false, error: fileNameCheck.error });
        return;
      }
      const workspaceCheck = parseOptionalRouteStringField({ body: req.body, key: 'workspace' });
      if (!workspaceCheck.ok) {
        await reply.code(400).send({ ok: false, error: workspaceCheck.error });
        return;
      }

      try {
        const resolvedFile = await this.resolveSafeSendFilePath({
          sessionId: sessionIdCheck.value,
          rawPath: rawFilePath,
          rawWorkspace: workspaceCheck.value,
          isBossAdmin: true,
        });
        const safeFileName = buildSafeSendDisplayFileName(fileNameCheck.value, resolvedFile.realPath);
        const fileBuffer = fs.readFileSync(resolvedFile.realPath);
        if (fileBuffer.byteLength > security.MAX_REMOTE_MEDIA_BYTES) {
          throw new security.SecurityError(
            'SEC-05',
            413,
            `待发送文件超出 32MB 体积上限：${String(fileBuffer.byteLength)} bytes`,
          );
        }

        const sendResult = await this.sendFile({
          appId: appIdCheck.value,
          chatId: rawChatId.trim(),
          sessionId: sessionIdCheck.value,
          replyToMessageId: replyIdCheck.value,
          filePath: resolvedFile.realPath,
          fileName: safeFileName,
          buffer: fileBuffer,
        });
        this.appendProactiveChatTranscript({
          kind: 'send-file',
          appId: sendResult.appId ?? appIdCheck.value,
          chatId: sendResult.chatId,
          sessionId: sessionIdCheck.value,
          fileName: safeFileName,
        });
        await reply.code(200).send({
          ok: true,
          appId: sendResult.appId,
          chatId: sendResult.chatId,
          messageId: sendResult.messageId,
          fileKey: sendResult.fileKey,
          msgType: sendResult.msgType,
          fileName: safeFileName,
          sizeBytes: fileBuffer.byteLength,
        });
      } catch (error: unknown) {
        await sendFeishuRouteError(error, reply, this.getAllAppSecrets());
      }
    });

    //M 3. POST /api/feishu/pairing-code：受 SEC-01 requireBossAdmin 保护，签发一次性飞书认主配对码。
    app.post('/api/feishu/pairing-code', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      let ttlMs: number | undefined;
      if (checks.isRecord(req.body) && typeof req.body.ttlMs === 'number') {
        ttlMs = req.body.ttlMs;
      }
      const issued = this.createPairingCode(ttlMs);
      await reply.code(200).send({
        ok: true,
        ...issued,
      });
    });
  }

  /**
   * 卸载或关闭插件时彻底停掉全部 `WSClient` 与定时清理器，确保零定时器与句柄泄漏。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;

    this.disposed = true;
    if (this.dedupSweepTimer !== undefined) {
      clearInterval(this.dedupSweepTimer);
      this.dedupSweepTimer = undefined;
    }
    this.pendingTypingReactions.clear();
    this.activeChatRuns.clear();
    this.activeRunsByMessageId.clear();
    this.sessionOwnerMap.clear();
    this.recentSenders.clear();
    this.persistedChatBuckets.clear();
    await this.disconnect();
    this.inFlightMessageIds.clear();
  }

  /**
   * 记录最近入站飞书发送者脱敏摘要到有界 LRU 映射（最多 100 条，预览正文经 SEC-02 脱敏并截断至 40 字符）。
   * @param input 飞书入站发送者与消息预览上下文（单对象入参 `#783`）。
   */
  private recordRecentSender(input: {
    readonly appId: string;             /** 接收消息的飞书应用 ID */
    readonly botId: string;             /** 归属前台机器人 ID */
    readonly senderOpenId: string;      /** 发送者飞书 open_id */
    readonly chatId: string;            /** 所属飞书聊天 ID */
    readonly chatType: string;          /** 聊天场景类型（p2p / group） */
    readonly isOwner: boolean;          /** 是否命中老板身份 */
    readonly lastSeenAt: number;        /** 最近一次入站毫秒时间戳 */
    readonly rawText: string;           /** 原始提取正文 */
    readonly rawMessageType: string;    /** 原始飞书消息类型 */
  }): void {
    if (input.senderOpenId.length === 0) return;

    let previewSource = input.rawText.replace(/\s+/gu, ' ').trim();
    if (previewSource.length === 0 && input.rawMessageType.trim().length > 0) {
      previewSource = `[${input.rawMessageType.trim()}]`;
    }
    const redacted = transportMod.sanitizeSecretText(previewSource, this.getAllAppSecrets());
    const chars = Array.from(redacted);
    let previewText = redacted;
    if (chars.length > MAX_RECENT_SENDER_PREVIEW_CHARS) {
      previewText = chars.slice(0, MAX_RECENT_SENDER_PREVIEW_CHARS).join('');
    }

    const senderKey = `${input.appId}${APP_KEY_SEPARATOR}${input.senderOpenId}${APP_KEY_SEPARATOR}${input.chatId}`;
    if (this.recentSenders.has(senderKey)) {
      this.recentSenders.delete(senderKey);
    }
    this.recentSenders.set(senderKey, {
      appId: input.appId,
      botId: input.botId,
      senderOpenId: input.senderOpenId,
      chatId: input.chatId,
      chatType: input.chatType,
      isOwner: input.isOwner,
      lastSeenAt: input.lastSeenAt,
      previewText,
    });
    while (this.recentSenders.size > MAX_RECENT_FEISHU_SENDERS) {
      const oldestKey = this.recentSenders.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.recentSenders.delete(oldestKey);
    }

    this.recordPersistedChatBucket({
      appId: input.appId,
      chatId: input.chatId,
      botId: input.botId,
      senderOpenId: input.senderOpenId,
      chatType: input.chatType,
      isOwner: input.isOwner,
      updatedAt: input.lastSeenAt,
    });
  }

  /**
   * 内部入站处理入口（支持由长连接回调绑定确切的 `boundAppId`）。
   * @param input 入站事件与可选接收连接绑定的应用 ID。
   * @returns 处理结果摘要。
   */
  private async processInboundEvent(input: {
    readonly event: FeishuReceiveMessageEvent;    /** 原始飞书事件 */
    readonly boundAppId?: string;                 /** 接收长连接绑定的应用 ID */
  }): Promise<FeishuInboundResult> {
    if (this.disposed) return { handled: false, reason: 'disposed' };

    const { event, boundAppId } = input;
    const messageId = event?.message?.message_id?.trim() ?? '';
    const chatId = event?.message?.chat_id?.trim() ?? '';
    if (messageId.length === 0 || chatId.length === 0) {
      return { handled: false, reason: 'invalid_event' };
    }

    const eventAppId = event.app_id?.trim() ?? '';
    const appRuntime = this.resolveInboundAppRuntime({ boundAppId, eventAppId });
    if (appRuntime === undefined) {
      return { handled: false, reason: 'unknown_app', appId: eventAppId, chatId, messageId };
    }

    let effectiveAppId = appRuntime.config.appId;
    if (effectiveAppId.length === 0) {
      effectiveAppId = eventAppId;
    }

    //G 1. 基于 (appId, messageId) 复合键做幂等去重（内存 LRU + session_queue 持久化双保险，跨重启仍去重）。
    const dedupKey = buildMessageDedupKey(effectiveAppId, messageId);
    const nowMs = Date.now();
    this.pruneExpiredSeenMessages(nowMs);
    if (this.inFlightMessageIds.has(dedupKey) || this.isMessageSeen(dedupKey, nowMs)) {
      return { handled: false, reason: 'duplicate', appId: effectiveAppId, chatId, messageId };
    }
    const queueClaimKey = `feishu:${effectiveAppId}:${messageId}`;
    const sessionQueueSvc = this.ctx.get('sessionQueue');
    if (sessionQueueSvc !== undefined) {
      const existingClaim = await sessionQueueSvc.findByClaim(queueClaimKey);
      if (existingClaim !== undefined) {
        this.recordSeenMessage(dedupKey, nowMs);
        return { handled: false, reason: 'duplicate', appId: effectiveAppId, chatId, messageId };
      }
    }

    this.inFlightMessageIds.add(dedupKey);
    try {
      //G 2. 忽略机器人自身或应用发出的消息，彻底阻断自回环与群聊互 @ 死循环。
      const senderType = event.sender?.sender_type?.trim().toLowerCase() ?? '';
      const senderOpenId = event.sender?.sender_id?.open_id?.trim() ?? '';
      const selfOpenId = this.getEffectiveBotOpenId(appRuntime);
      const isSelfSender = selfOpenId.length > 0 && senderOpenId === selfOpenId;
      if (senderType === 'app' || senderType === 'bot' || isSelfSender) {
        return { handled: false, reason: 'self_or_bot_message', appId: effectiveAppId, chatId, messageId };
      }

      const targetBotId = this.resolveTargetBotId(appRuntime);
      const targetBotName = this.ctx.bots.getBot(targetBotId)?.name;
      //M 全类型提取正文与有序媒体引用（含 text/post/image/file/audio/media/merge_forward 及多 @ 提及剥离）。
      const parsedBody = transportMod.parseFeishuMessageBody({
        messageType: event.message.message_type ?? '',
        content: event.message.content ?? '',
        mentions: event.message.mentions,
        botOpenId: selfOpenId,
        botName: targetBotName,
      });

      const pairedResult = await this.tryHandlePairingCommand({
        appRuntime,
        effectiveAppId,
        dedupKey,
        cleanText: parsedBody.text,
        senderOpenId,
        chatId,
        messageId,
        nowMs,
      });
      if (pairedResult !== undefined) return pairedResult;

      const observedChatType = (event.message.chat_type ?? '').trim().toLowerCase();
      const observedIsOwner = senderOpenId.length > 0 && appRuntime.ownerOpenIdSet.has(senderOpenId);
      this.recordRecentSender({
        appId: effectiveAppId,
        botId: targetBotId,
        senderOpenId,
        chatId,
        chatType: observedChatType,
        isOwner: observedIsOwner,
        lastSeenAt: nowMs,
        rawText: parsedBody.text,
        rawMessageType: event.message.message_type ?? '',
      });

      //G 3. 仅当显式配置了非空 allowedOpenIds 时才白名单拦截；未配置（为空）则放行外部群与外部人发话。
      if (
        appRuntime.config.allowedOpenIds.length > 0
        && (senderOpenId.length === 0 || !appRuntime.allowedOpenIdSet.has(senderOpenId))
      ) {
        return { handled: false, reason: 'sender_not_allowed', appId: effectiveAppId, chatId, messageId };
      }

      if (parsedBody.text.length === 0 && parsedBody.mediaRefs.length === 0 && !parsedBody.isMergeForward) {
        return { handled: false, reason: 'empty_text', appId: effectiveAppId, chatId, messageId };
      }

      this.recordSeenMessage(dedupKey, nowMs);

      //M 3.5 `/stop` 与 `/停` 必须抢在 chatQueue 队列锁前立刻插队执行，避免排在长生成任务后死等。
      const stopCmd = parseStopCommand(parsedBody.text, targetBotName);
      if (stopCmd.isCommand) {
        return await this.handleImmediateStopCommand({
          appRuntime,
          effectiveAppId,
          chatId,
          messageId,
          targetBotId,
          reasonArg: stopCmd.reasonArg,
        });
      }

      //M 4. 同应用同 chatId 严格串行排队：保障 `/new` 换新会话与连续问答顺序一致性。
      const queueKey = buildAppChatKey(effectiveAppId, chatId);
      return await this.chatQueue.run(queueKey, async () => {
        return this.processChatMessageLocked({
          appRuntime,
          effectiveAppId,
          event,
          chatId,
          messageId,
          senderOpenId,
          parsedBody,
          selfOpenId,
          targetBotId,
          targetBotName,
          observedAt: nowMs,
        });
      });
    } finally {
      this.inFlightMessageIds.delete(dedupKey);
    }
  }

  /**
   * 在同 `(appId, chatId)` 串行队列内执行 `Typing` 表情回应、媒体落盘、引用消息拼接、`/new` 重开、
   * `channel/after-receive`、直投机器人与异步回发（终态或异常出口自动撤回 `Typing`）。
   * @param params 已通过复合去重、防自回环与白名单核验的入站消息上下文。
   * @returns 本条消息的处理结果摘要。
   */
  private async processChatMessageLocked(params: {
    readonly appRuntime: FeishuAppRuntime;           /** 触发消息的飞书应用运行时 */
    readonly effectiveAppId: string;                 /** 归属飞书应用 ID */
    readonly event: FeishuReceiveMessageEvent;       /** 原始飞书事件 */
    readonly chatId: string;                         /** 飞书聊天 ID */
    readonly messageId: string;                      /** 飞书消息 ID */
    readonly senderOpenId: string;                   /** 发送者 open_id */
    readonly parsedBody: ParsedFeishuMessageBody;    /** 全类型解析后的正文与媒体引用 */
    readonly selfOpenId: string;                     /** 机器人自身 open_id */
    readonly targetBotId: string;                    /** 目标前台机器人 ID */
    readonly targetBotName?: string;                 /** 可选目标前台机器人名称 */
    readonly observedAt: number;                     /** 入站首次观测毫秒时间戳（用于 /stop 截断） */
  }): Promise<FeishuInboundResult> {
    const commandCheck = parseNewSessionCommand(params.parsedBody.text);
    const effectiveText = commandCheck.restText;
    let sessionId = '';

    //M 收到合法入站消息立刻加 `Typing` 敲键盘表情回应，失败静默降级不崩主流程。
    const typingReactionId = await this.tryAddTypingReaction({
      appRuntime: params.appRuntime,
      messageId: params.messageId,
    });
    let handedOffToRelay = false;
    let activeRun: FeishuActiveRunEntry | undefined;
    const queueKey = buildAppChatKey(params.effectiveAppId, params.chatId);
    const msgRunKey = buildMessageDedupKey(params.effectiveAppId, params.messageId);

    try {
      if (commandCheck.isCommand) {
        sessionId = this.rotateChatSession(params.effectiveAppId, params.chatId);
        if (effectiveText.length === 0) {
          params.appRuntime.processedCount += 1;
          const confirmOutcome = await this.trySendReply({
            appId: params.effectiveAppId,
            chatId: params.chatId,
            sessionId,
            replyToMessageId: params.messageId,
            text: NEW_SESSION_CONFIRM_TEXT,
          });
          return {
            handled: true,
            action: 'new_session',
            appId: params.effectiveAppId,
            chatId: params.chatId,
            sessionId,
            messageId: params.messageId,
            replySent: confirmOutcome.sent,
            replyError: confirmOutcome.error,
          };
        }
      }
      if (!commandCheck.isCommand) {
        sessionId = this.getOrCreateChatSession(params.effectiveAppId, params.chatId);
      }

      const normalizedChatType = (params.event.message.chat_type ?? '').trim().toLowerCase();
      if (normalizedChatType.length > 0) {
        this.chatTypeByChat.set(params.chatId, normalizedChatType);
      }
      const isOwner = params.senderOpenId.length > 0 && params.appRuntime.ownerOpenIdSet.has(params.senderOpenId);
      this.sessionOwnerMap.set(sessionId, isOwner);

      const isDebug = isOwner && paramDiff.isStackDocDebugText(effectiveText);
      const parsedCmdMatch = /^(?:\/\S+|#\S+)/u.exec(effectiveText.trim());
      const traceParams: Record<string, unknown> = {
        channel: 'feishu',
        botId: params.targetBotId,
        sessionId,
        chatType: normalizedChatType,
        isOwner,
        userText: paramDiff.redactParamString(effectiveText, 2000).text,
        userTextPreview: paramDiff.buildRedactedTextPreview(effectiveText, 120),
        isDebug,
        attachmentCount: params.parsedBody.mediaRefs.length,
        textLength: effectiveText.length,
        status: 'running',
        ...(isDebug && parsedCmdMatch !== null && { parsedCommand: parsedCmdMatch[0] }),
      };
      return await spanContext.traceFn({
        anchorKey: 'turn/src/plugins/feishu/index.ts#FeishuService.processChatMessageLocked',
        sessionId,
        params: traceParams,
        run: async (): Promise<FeishuInboundResult> => {
          const outcome = await this.executeChatMessageTurn({
            ...params,
            sessionId,
            effectiveText,
            normalizedChatType,
            isOwner,
            typingReactionId,
            queueKey,
            msgRunKey,
            onActiveRun: (runEntry) => {
              activeRun = runEntry;
            },
            onHandedOffToRelay: () => {
              handedOffToRelay = true;
            },
          });
          traceParams.handled = outcome.handled;
          traceParams.action = outcome.action ?? '';
          traceParams.replySent = outcome.replySent ?? false;
          if (outcome.botResult !== undefined) {
            traceParams.replyLength = outcome.botResult.reply.length;
            traceParams.replyText = paramDiff.redactParamString(outcome.botResult.reply, 4000).text;
            traceParams.replyPreview = paramDiff.buildRedactedTextPreview(outcome.botResult.reply, 120);
            traceParams.steps = outcome.botResult.steps;
            traceParams.toolNames = outcome.botResult.toolRecords.map((item) => item.name);
            let routeDecision = `local:${params.targetBotId}`;
            if (outcome.botResult.routedTo !== undefined && outcome.botResult.routedTo.length > 0) {
              routeDecision = `route:${outcome.botResult.routedTo}`;
            }
            traceParams.routeDecision = routeDecision;
            if (outcome.botResult.routedTo !== undefined && outcome.botResult.routedTo.length > 0) {
              traceParams.routeTarget = outcome.botResult.routedTo;
            }
            if (isDebug) {
              traceParams.answerPreview = paramDiff.buildRedactedTextPreview(outcome.botResult.reply, 160);
            }
          }
          let turnStatus = 'ok';
          if (outcome.error !== undefined && outcome.error.length > 0) {
            turnStatus = 'error';
          }
          traceParams.status = turnStatus;
          return outcome;
        },
      });
    } finally {
      if (activeRun !== undefined) {
        if (this.activeChatRuns.get(queueKey) === activeRun) {
          this.activeChatRuns.delete(queueKey);
        }
        if (this.activeRunsByMessageId.get(msgRunKey) === activeRun) {
          this.activeRunsByMessageId.delete(msgRunKey);
        }
      }
      const alreadyDeleted = activeRun?.reactionDeleted === true;
      if (!handedOffToRelay && !alreadyDeleted && typingReactionId !== undefined) {
        await this.tryDeleteTypingReaction({
          appRuntime: params.appRuntime,
          messageId: params.messageId,
          reactionId: typingReactionId,
        });
      }
    }
  }

  /**
   * 在会话锁与 `traceFn` 因果跨度内执行单条飞书消息的媒体下载、事件分发、机器人调度与分段回传。
   * @param params 已解析 sessionId 与身份归属的消息执行上下文。
   * @returns 飞书入站处理结果摘要。
   */
  private async executeChatMessageTurn(params: {
    readonly appRuntime: FeishuAppRuntime;                          /** 触发消息的飞书应用运行时 */
    readonly effectiveAppId: string;                                /** 归属飞书应用 ID */
    readonly event: FeishuReceiveMessageEvent;                      /** 原始飞书事件 */
    readonly chatId: string;                                        /** 飞书聊天 ID */
    readonly messageId: string;                                     /** 飞书消息 ID */
    readonly senderOpenId: string;                                  /** 发送者 open_id */
    readonly parsedBody: ParsedFeishuMessageBody;                   /** 全类型解析后的正文与媒体引用 */
    readonly selfOpenId: string;                                    /** 机器人自身 open_id */
    readonly targetBotId: string;                                   /** 目标前台机器人 ID */
    readonly targetBotName?: string;                                /** 可选目标前台机器人名称 */
    readonly observedAt: number;                                    /** 入站首次观测毫秒时间戳 */
    readonly sessionId: string;                                     /** 已映射持久化会话 ID */
    readonly effectiveText: string;                                 /** 剥离指令后的入站文本 */
    readonly normalizedChatType: string;                            /** 归一化聊天类型 */
    readonly isOwner: boolean;                                      /** 是否为主人身份 */
    readonly typingReactionId?: string;                             /** Typing 表情回应 ID */
    readonly queueKey: string;                                      /** 应用+会话队列键 */
    readonly msgRunKey: string;                                     /** 消息去重运行键 */
    readonly onActiveRun: (entry: FeishuActiveRunEntry) => void;    /** 回写活跃运行句柄回调 */
    readonly onHandedOffToRelay: () => void;                        /** 标记移交 Relay 保留 Typing 回调 */
  }): Promise<FeishuInboundResult> {
    const { sessionId, normalizedChatType, isOwner, typingReactionId, queueKey, msgRunKey } = params;
    let effectiveText = params.effectiveText;

    //M 登记正在进行的活跃会话运行句柄，确保 `/stop` 或 `im.message.recalled_v1` 可随时立即打断。
    const activeRun: FeishuActiveRunEntry = {
      appId: params.effectiveAppId,
      chatId: params.chatId,
      messageId: params.messageId,
      sessionId,
      botId: params.targetBotId,
      typingReactionId,
      reactionDeleted: false,
      aborted: false,
    };
    params.onActiveRun(activeRun);
    this.activeChatRuns.set(queueKey, activeRun);
    this.activeRunsByMessageId.set(msgRunKey, activeRun);

      const transport = params.appRuntime.activeTransport ?? params.appRuntime.injectedTransport;
      const attachments: FeishuInboundAttachment[] = [];

      //M 若为 merge_forward 合并转发消息且传输层支持拉取详情，展开其子消息摘要。
      if (params.parsedBody.isMergeForward && transport?.getMessage !== undefined) {
        const expanded = await this.expandMergeForwardText({
          transport,
          messageId: params.messageId,
          botOpenId: params.selfOpenId,
          botName: params.targetBotName,
        });
        if (expanded.length > 0) {
          effectiveText = expanded;
        }
      }

      const personFolder = this.resolveFeishuPersonFolder({
        isOwner,
        botId: params.targetBotId,
        senderOpenId: params.senderOpenId,
      });

      //M 按图文顺序下载当前消息内嵌的图片/文件/语音/视频并安全落盘至 chats/<person>/files/YYYY-MM-DD/。
      if (params.parsedBody.mediaRefs.length > 0 && transport?.downloadResource !== undefined) {
        const mediaResult = await this.downloadAndSaveMediaRefs({
          transport,
          sourceMessageId: params.messageId,
          mediaRefs: params.parsedBody.mediaRefs,
          rawMessageType: params.event.message.message_type ?? '',
          baseText: effectiveText,
          personFolder,
        });
        effectiveText = mediaResult.text;
        attachments.push(...mediaResult.attachments);
      }

      //M 若存在 parent_id 引用回复，通过 getMessage 拉取原消息内容并拼接 `【回复的消息：...】` 前缀。
      const parentId = params.event.message.parent_id?.trim() ?? '';
      if (parentId.length > 0 && transport?.getMessage !== undefined) {
        const quoteResult = await this.fetchQuotedParentContext({
          transport,
          parentId,
          botOpenId: params.selfOpenId,
          botName: params.targetBotName,
          personFolder,
        });
        attachments.push(...quoteResult.attachments);
        if (effectiveText.length > 0) {
          effectiveText = `${quoteResult.prefix}\n${effectiveText}`;
        }
        if (effectiveText.length === 0) {
          effectiveText = quoteResult.prefix;
        }
      }

      params.appRuntime.processedCount += 1;

      if (activeRun.aborted) {
        return {
          handled: true,
          action: 'routed',
          reason: 'aborted_before_dispatch',
          appId: params.effectiveAppId,
          chatId: params.chatId,
          sessionId,
          messageId: params.messageId,
          botId: params.targetBotId,
        };
      }

      //M 发出 Cordis 标准单入口通知事件 channel/after-receive（精确归属 appId / botId / isOwner / attachments）。
      let eventAttachments: readonly FeishuInboundAttachment[] | undefined;
      if (attachments.length > 0) {
        eventAttachments = attachments;
      }
      const afterReceiveEvent: FeishuAfterReceiveEvent = {
        channel: 'feishu',
        appId: params.effectiveAppId,
        chatId: params.chatId,
        chatType: params.event.message.chat_type ?? '',
        messageId: params.messageId,
        senderOpenId: params.senderOpenId,
        isOwner,
        botId: params.targetBotId,
        botName: params.targetBotName,
        sessionId,
        text: effectiveText,
        rawMessageType: params.event.message.message_type ?? '',
        receivedAt: Date.now(),
        mentions: params.event.message.mentions,
        attachments: eventAttachments,
      };
      try {
        await this.ctx.serial('channel/after-receive', afterReceiveEvent);
      } catch (hookError: unknown) {
        this.logSafeError('channel/after-receive 监听异常', hookError);
      }

      if (afterReceiveEvent.handled === true) {
        if (typingReactionId !== undefined) {
          this.rememberPendingTypingReaction({
            appId: params.effectiveAppId,
            messageId: params.messageId,
            reactionId: typingReactionId,
            sessionId,
          });
          params.onHandedOffToRelay();
        }
        return {
          handled: true,
          action: 'routed',
          appId: params.effectiveAppId,
          chatId: params.chatId,
          sessionId,
          messageId: params.messageId,
          botId: params.targetBotId,
        };
      }

      //M 默认直投该应用配置的前台机器人会话，并按原 appId 异步分段回传飞书。
      let senderTag = 'feishu:unknown';
      if (params.senderOpenId.length > 0) {
        senderTag = `feishu:${params.senderOpenId}`;
      }

      let botResult: ReceiveMessageResult;
      try {
        const botAttachments = toBotChatAttachments(attachments);
        let normalizedBotAttachments: readonly ChatAttachment[] | undefined;
        if (botAttachments.length > 0) {
          normalizedBotAttachments = botAttachments;
        }
        let guestScope = `feishu:p2p:${params.senderOpenId || params.chatId}`;
        if (normalizedChatType === 'group') {
          guestScope = `feishu:group:${params.chatId}`;
        }
        let turnPolicy: TurnPolicy = {
          role: 'guest',
          privateContext: false,
          memoryScopes: [guestScope],
        };
        if (isOwner && normalizedChatType !== 'group') {
          turnPolicy = {
            role: 'owner',
            privateContext: true,
          };
        }
        if (isOwner && normalizedChatType === 'group') {
          turnPolicy = {
            role: 'owner',
            privateContext: false,
            memoryScopes: [`feishu:group:${params.chatId}`],
          };
        }
        const sessionQueueSvc = this.ctx.get('sessionQueue');
        let queuedBotResult: ReceiveMessageResult | undefined;
        if (sessionQueueSvc !== undefined) {
          const handle = await sessionQueueSvc.enqueue({
            sessionId,
            claimKey: `feishu:${params.effectiveAppId}:${params.messageId}`,
            kind: 'user',
            observedAt: params.observedAt,
            awaitResult: true,
            origin: {
              channel: 'feishu',
              appId: params.effectiveAppId,
              chatId: params.chatId,
              replyToMessageId: params.messageId,
            },
            input: {
              bot: params.targetBotId,
              text: effectiveText,
              from: senderTag,
              kind: 'front',
              attachments: normalizedBotAttachments,
              turnPolicy,
            },
          });
          if (handle.duplicate) {
            return {
              handled: false,
              reason: 'duplicate',
              appId: params.effectiveAppId,
              chatId: params.chatId,
              sessionId,
              messageId: params.messageId,
              botId: params.targetBotId,
            };
          }
          const settled = await handle.settled;
          if (settled.item.status === 'cancelled') {
            return {
              handled: true,
              action: 'routed',
              reason: 'cancelled_by_stop',
              appId: params.effectiveAppId,
              chatId: params.chatId,
              sessionId,
              messageId: params.messageId,
              botId: params.targetBotId,
            };
          }
          if (settled.error !== undefined) {
            if (settled.error instanceof Error) {
              throw settled.error;
            }
            throw new Error(sessionHelpers.getErrorSummary(settled.error));
          }
          queuedBotResult = settled.receiveResult ?? {
            ok: settled.outcome.ok,
            messageId: settled.outcome.messageId,
            sessionId,
            turnNodeId: settled.outcome.turnNodeId ?? '',
            bot: params.targetBotName ?? params.targetBotId,
            reply: settled.outcome.reply,
            status: settled.outcome.status,
            steps: 0,
            toolRecords: [],
            channel: 'feishu',
          };
        }
        if (queuedBotResult === undefined) {
          queuedBotResult = await this.ctx.bots.receiveMessage({
            bot: params.targetBotId,
            sessionId,
            text: effectiveText,
            from: senderTag,
            kind: 'front',
            attachments: normalizedBotAttachments,
            turnPolicy,
          });
        }
        botResult = queuedBotResult;
      } catch (botError: unknown) {
        const safeErr = this.sanitizeErrorMessage(botError);
        this.logSafeError('飞书入站分派机器人失败', botError);
        return {
          handled: false,
          reason: 'bot_error',
          appId: params.effectiveAppId,
          chatId: params.chatId,
          sessionId,
          messageId: params.messageId,
          botId: params.targetBotId,
          error: safeErr,
        };
      }

      //M 5. 若运行期间已被 `/stop` 或撤回打断则静默收尾，否则经失败隔离守卫过滤后异步分段回传飞书。
      let replySent = false;
      let replyError: string | undefined;
      if (!activeRun.aborted && botResult.reply.trim().length > 0) {
        const safeReplyText = resolveSafeFeishuBotReplyText({
          status: botResult.status,
          reply: botResult.reply,
          chatType: normalizedChatType,
          isOwner,
        });
        if (safeReplyText.trim().length === 0) {
          this.logSafeError(
            `飞书群聊异常回复已静默隔离（chatId=${params.chatId}, status=${botResult.status}）`,
            botResult.reply,
          );
        }
        if (safeReplyText.trim().length > 0) {
          const sendOutcome = await this.trySendReply({
            appId: params.effectiveAppId,
            chatId: params.chatId,
            sessionId,
            replyToMessageId: params.messageId,
            text: safeReplyText,
          });
          replySent = sendOutcome.sent;
          replyError = sendOutcome.error;
        }
      }

      return {
        handled: true,
        action: 'routed',
        appId: params.effectiveAppId,
        chatId: params.chatId,
        sessionId,
        messageId: params.messageId,
        botId: params.targetBotId,
        botResult,
        replySent,
        replyError,
      };
  }

  /**
   * 免排队立即响应 `/stop`（或 `/停`）入站指令：中止运行中的本机会话/子会话/蜂群/Relay，清表情并秒回确认。
   * @param input 应用运行时、聊天 ID、消息 ID、默认机器人与可选附带停止原因。
   * @returns 停止处理结果摘要。
   */
  private async handleImmediateStopCommand(input: {
    readonly appRuntime: FeishuAppRuntime;    /** 归属飞书应用运行时 */
    readonly effectiveAppId: string;          /** 归属飞书应用 ID */
    readonly chatId: string;                  /** 目标聊天 ID */
    readonly messageId: string;               /** `/stop` 指令消息 ID */
    readonly targetBotId: string;             /** 目标机器人 ID */
    readonly reasonArg: string;               /** 用户可选附带的原因说明 */
  }): Promise<FeishuInboundResult> {
    const queueKey = buildAppChatKey(input.effectiveAppId, input.chatId);
    const activeRun = this.activeChatRuns.get(queueKey);
    const mappedSessionId = activeRun?.sessionId ?? this.findExistingChatSessionId(input.effectiveAppId, input.chatId);

    let stopReason = '用户通过飞书 /stop 指令中止';
    if (input.reasonArg.length > 0) {
      stopReason = `用户通过飞书 /stop 中止：${input.reasonArg}`;
    }

    const abortSummary = await this.abortActiveChatExecution({
      appRuntime: input.appRuntime,
      sessionId: mappedSessionId,
      activeRun,
      messageId: activeRun?.messageId,
      reason: stopReason,
    });

    input.appRuntime.processedCount += 1;
    let confirmText = '当前没有正在进行的生成任务需要中止。';
    if (abortSummary.stoppedAny) {
      confirmText = '已立即中止当前正在运行的生成任务与关联子任务。';
    }
    const sendOutcome = await this.trySendReply({
      appId: input.effectiveAppId,
      chatId: input.chatId,
      sessionId: mappedSessionId,
      replyToMessageId: input.messageId,
      text: confirmText,
    });

    return {
      handled: true,
      action: 'stop_session',
      appId: input.effectiveAppId,
      chatId: input.chatId,
      sessionId: mappedSessionId,
      messageId: input.messageId,
      botId: input.targetBotId,
      replySent: sendOutcome.sent,
      replyError: sendOutcome.error,
    };
  }

  /**
   * 查找 `(appId, chatId)` 当前已映射的前台会话 ID（不自动创建新会话，供 `/stop` 只读查询）。
   * @param appId 飞书应用 ID。
   * @param chatId 飞书聊天 ID。
   * @returns 已存在的会话 ID 或 undefined。
   */
  private findExistingChatSessionId(appId: string, chatId: string): string | undefined {
    const storageKey = buildAppChatKey(appId, chatId);
    const mapped = this.chatSessions.get(storageKey);
    if (mapped !== undefined && mapped.length > 0) return mapped;

    if (appId.length > 0 && this.canAdoptLegacyBareKey(appId)) {
      const legacy = this.chatSessions.get(chatId);
      if (legacy !== undefined && legacy.length > 0) return legacy;
    }
    return undefined;
  }

  /**
   * 统一中止正在运行中的飞书聊天会话（触发 `Session.stop`、`subsessions` 级联中止、`swarm` 批次中止、Relay 挂起清理与 `Typing` 撤回）。
   * @param input 应用运行时、目标会话 ID、活跃句柄与中止原因（单对象入参 `#783`）。
   * @returns 是否确实中止了至少一项活跃任务或挂起状态。
   */
  private async abortActiveChatExecution(input: {
    readonly appRuntime?: FeishuAppRuntime;       /** 可选所属飞书应用运行时 */
    readonly sessionId?: string;                  /** 目标会话 ID */
    readonly activeRun?: FeishuActiveRunEntry;    /** 可选运行中本地聊天句柄 */
    readonly messageId?: string;                  /** 可选关联入站消息 ID */
    readonly reason: string;                      /** 停止原因说明 */
  }): Promise<{ readonly stoppedAny: boolean }> {
    let stoppedAny = false;

    if (input.activeRun !== undefined) {
      input.activeRun.aborted = true;
      input.activeRun.abortReason = input.reason;
      stoppedAny = true;

      if (
        !input.activeRun.reactionDeleted
        && input.activeRun.typingReactionId !== undefined
        && input.appRuntime !== undefined
      ) {
        input.activeRun.reactionDeleted = true;
        await this.tryDeleteTypingReaction({
          appRuntime: input.appRuntime,
          messageId: input.activeRun.messageId,
          reactionId: input.activeRun.typingReactionId,
        });
      }
    }

    const hadPendingTyping = await this.withdrawPendingTypingForReply({
      replyToMessageId: input.messageId ?? input.activeRun?.messageId,
      sessionId: input.sessionId,
    });
    if (hadPendingTyping) {
      stoppedAny = true;
    }

    const cleanSessionId = input.sessionId?.trim() ?? '';
    if (cleanSessionId.length === 0) return { stoppedAny };

    //M 0. 先于 Session.stop 持久化作废全部 pending 队列项并写入 stop 时间锚点，阻断等锁消息与迟到后台结果。
    const sessionQueueSvc = this.ctx.get('sessionQueue');
    if (sessionQueueSvc !== undefined) {
      try {
        const cancelRes = await sessionQueueSvc.cancelPending({
          sessionId: cleanSessionId,
          reason: input.reason,
        });
        if (cancelRes.cancelledIds.length > 0) {
          stoppedAny = true;
        }
      } catch {
        //G 队列作废异常绝不阻断主会话停止与子会话清理。
      }
    }

    //M 1. 中止主会话内存状态机与底层 AbortController 信号。
    const sessionsSvc = this.ctx.get('sessions');
    const memSession = sessionsSvc?.get(cleanSessionId);
    if (memSession !== undefined) {
      const hasRelayPending = Object.hasOwn(memSession.row.meta, 'relayPending');
      if (memSession.row.state === 'running' || hasRelayPending || input.activeRun !== undefined) {
        if (hasRelayPending) {
          delete memSession.row.meta.relayPending;
        }
        memSession.stop(input.reason);
        stoppedAny = true;
      }
    }

    //M 2. 若挂载了 subsessions 服务，级联中止全部运行中的子会话。
    const subSessionsSvc = this.ctx.get('subsessions');
    if (subSessionsSvc !== undefined) {
      try {
        const subRecords = await subSessionsSvc.listSubSessions({ parentSessionId: cleanSessionId });
        for (const subRecord of subRecords) {
          if (subRecord.status !== 'running') {
            continue;
          }
          const subMem = sessionsSvc?.get(subRecord.subSessionId);
          if (subMem !== undefined) {
            subMem.stop(input.reason);
            stoppedAny = true;
          }
        }
      } catch {
        //G 级联查询子会话异常时继续执行其余清理，绝不阻断主停止响应。
      }
    }

    //M 3. 若挂载了 swarm 蜂群服务，级联中止关联运行中蜂群批次并释放工作区读写锁。
    const swarmSvc = this.ctx.get('swarm');
    if (swarmSvc !== undefined) {
      try {
        const runningBatches = await swarmSvc.listBatches({
          parentSessionId: cleanSessionId,
          status: 'running',
        });
        for (const batchItem of runningBatches) {
          await swarmSvc.abortBatch({
            batchId: batchItem.id,
            reason: input.reason,
          });
          stoppedAny = true;
        }
      } catch {
        //G 蜂群级联中止失败静默降级。
      }
    }

    return { stoppedAny };
  }

  /**
   * 内部处理飞书 `im.message.recalled_v1` 撤回事件：精准匹配正在运行或 Relay 等待的入站消息并自动中止。
   * @param input 撤回事件载荷与可选接收连接绑定的应用 ID。
   * @returns 撤回联动中止结果摘要。
   */
  private async processMessageRecalledEvent(input: {
    readonly event: FeishuMessageRecalledEvent;    /** 飞书撤回事件原始载荷 */
    readonly boundAppId?: string;                  /** 接收连接绑定的应用 ID */
  }): Promise<FeishuMessageRecalledResult> {
    if (this.disposed) return { handled: false, aborted: false, reason: 'disposed' };

    const messageId = input.event?.message_id?.trim() ?? '';
    if (messageId.length === 0) {
      return { handled: false, aborted: false, reason: 'missing_message_id' };
    }

    const eventAppId = input.event.app_id?.trim() ?? '';
    const appRuntime = this.resolveInboundAppRuntime({ boundAppId: input.boundAppId, eventAppId });
    let effectiveAppId = appRuntime?.config.appId ?? '';
    if (effectiveAppId.length === 0) {
      effectiveAppId = eventAppId;
    }

    //M 1. 优先精准匹配当前正运行中的本地入站消息句柄。
    const lookupKey = buildMessageDedupKey(effectiveAppId, messageId);
    let matchedRun = this.activeRunsByMessageId.get(lookupKey);
    if (matchedRun === undefined) {
      for (const candidate of this.activeRunsByMessageId.values()) {
        if (candidate.messageId === messageId) {
          matchedRun = candidate;
          break;
        }
      }
    }

    //M 2. 若未在本地主循环中运行，核验是否正处于移交 Relay 的 pendingTypingReactions 等待态。
    const pendingTyping = this.pendingTypingReactions.get(messageId);
    if (matchedRun === undefined && pendingTyping === undefined) {
      return {
        handled: false,
        aborted: false,
        appId: effectiveAppId || undefined,
        chatId: input.event.chat_id?.trim() || undefined,
        messageId,
        reason: 'no_matching_active_run',
      };
    }

    const targetSessionId = matchedRun?.sessionId ?? pendingTyping?.sessionId;
    let resolvedRuntime = appRuntime;
    if (resolvedRuntime === undefined && pendingTyping !== undefined) {
      resolvedRuntime = this.appRuntimeById.get(pendingTyping.appId) ?? this.getPrimaryAppRuntime();
    }

    const abortOutcome = await this.abortActiveChatExecution({
      appRuntime: resolvedRuntime,
      sessionId: targetSessionId,
      activeRun: matchedRun,
      messageId,
      reason: '原飞书消息已被发送者撤回，自动中止生成',
    });

    return {
      handled: abortOutcome.stoppedAny,
      aborted: abortOutcome.stoppedAny,
      appId: matchedRun?.appId ?? pendingTyping?.appId ?? (effectiveAppId || undefined),
      chatId: matchedRun?.chatId ?? input.event.chat_id?.trim() ?? this.sessionToChat.get(targetSessionId ?? ''),
      sessionId: targetSessionId,
      messageId,
    };
  }

  /**
   * 安全包装消息撤回事件处理回调，防止传输层收到未捕获异常拒绝。
   * @param input 撤回事件与绑定应用 ID。
   */
  private async handleRecalledSafely(input: {
    readonly event: FeishuMessageRecalledEvent;    /** 飞书撤回事件 */
    readonly boundAppId: string;                   /** 传输连接绑定的应用 ID */
  }): Promise<void> {
    try {
      await this.processMessageRecalledEvent({ event: input.event, boundAppId: input.boundAppId });
    } catch (error: unknown) {
      this.logSafeError('飞书消息撤回事件处理异常', error);
    }
  }

  /**
   * 安全包装入站事件处理入口，防止传输层收到异步未捕获拒绝导致进程崩溃。
   * @param input 飞书入站事件与绑定应用 ID。
   */
  private async handleInboundSafely(input: {
    readonly event: FeishuReceiveMessageEvent;    /** 飞书入站事件 */
    readonly boundAppId: string;                  /** 传输连接绑定的应用 ID */
  }): Promise<void> {
    try {
      await this.processInboundEvent({ event: input.event, boundAppId: input.boundAppId });
    } catch (error: unknown) {
      this.logSafeError('飞书入站主循环处理异常', error);
    }
  }

  /**
   * 安全调用 `sendReply`，捕获网络/传输层发送异常并记录脱敏日志，绝不拖垮主循环。
   * @param input 发送回复单对象参数。
   * @returns 发送是否成功与可选脱敏错误信息。
   */
  private async trySendReply(input: SendReplyInput): Promise<{ readonly sent: boolean; readonly error?: string }> {
    try {
      await this.sendReply(input);
      return { sent: true };
    } catch (error: unknown) {
      const safeErr = this.sanitizeErrorMessage(error);
      this.logSafeError('飞书异步回发消息失败', error);
      return { sent: false, error: safeErr };
    }
  }

  /**
   * 响应 Cordis `channel/send` 事件：仅当 `payload.channel === 'feishu'` 时按防串号优先级经 `sendReply` 回传飞书，
   * 并自动撤回挂起中的 `Typing` 敲键盘表情回应。
   * @param rawPayload 事件总线传递的载荷对象。
   */
  private async handleChannelSendEvent(rawPayload: unknown): Promise<void> {
    if (this.disposed || !checks.isRecord(rawPayload)) return;
    if (rawPayload.channel !== 'feishu') return;

    let explicitAppId: string | undefined;
    if (typeof rawPayload.appId === 'string' && rawPayload.appId.trim().length > 0) {
      explicitAppId = rawPayload.appId.trim();
    }

    let sessionId: string | undefined;
    if (typeof rawPayload.sessionId === 'string' && rawPayload.sessionId.trim().length > 0) {
      sessionId = rawPayload.sessionId.trim();
    }

    let chatId = '';
    if (typeof rawPayload.chatId === 'string') {
      chatId = rawPayload.chatId.trim();
    }
    if (chatId.length === 0 && sessionId !== undefined) {
      chatId = this.sessionToChat.get(sessionId) ?? '';
    }
    if (chatId.length === 0) {
      this.logSafeError('channel/send 缺少有效 chatId，跳过飞书回发', 'missing_chat_id');
      return;
    }

    let text = '';
    if (typeof rawPayload.text === 'string') {
      text = rawPayload.text;
    }
    if (text.trim().length === 0) return;

    let replyToMessageId: string | undefined;
    if (typeof rawPayload.replyToMessageId === 'string' && rawPayload.replyToMessageId.trim().length > 0) {
      replyToMessageId = rawPayload.replyToMessageId.trim();
    }

    await this.trySendReply({
      appId: explicitAppId,
      chatId,
      sessionId,
      replyToMessageId,
      text,
    });
    await this.withdrawPendingTypingForReply({ replyToMessageId, sessionId });
  }

  /**
   * 为入站飞书消息添加 `Typing` 敲键盘表情回应（不支持或调用异常时静默降级）。
   * @param input 目标应用运行时与消息 ID（单对象入参 `#783`）。
   * @returns 表情回应 ID（失败或不支持返回 undefined）。
   */
  private async tryAddTypingReaction(input: {
    readonly appRuntime: FeishuAppRuntime;    /** 所属飞书应用运行时 */
    readonly messageId: string;               /** 目标消息 ID */
  }): Promise<string | undefined> {
    const transport = input.appRuntime.activeTransport ?? input.appRuntime.injectedTransport;
    if (transport?.addReaction === undefined) return undefined;

    try {
      const res = await transport.addReaction({
        messageId: input.messageId,
        emojiType: 'Typing',
      });
      const reactionId = res.reactionId?.trim() ?? '';
      if (reactionId.length > 0) return reactionId;

      return '__typing__';
    } catch {
      return undefined;
    }
  }

  /**
   * 安全撤回指定飞书消息的 `Typing` 表情回应（失败静默降级）。
   * @param input 应用运行时、消息 ID 与表情回应 ID（单对象入参 `#783`）。
   */
  private async tryDeleteTypingReaction(input: {
    readonly appRuntime: FeishuAppRuntime;    /** 所属飞书应用运行时 */
    readonly messageId: string;               /** 目标消息 ID */
    readonly reactionId: string;              /** 待撤回的表情回应 ID */
  }): Promise<void> {
    const transport = input.appRuntime.activeTransport ?? input.appRuntime.injectedTransport;
    if (transport?.deleteReaction === undefined) return;

    try {
      await transport.deleteReaction({
        messageId: input.messageId,
        reactionId: input.reactionId,
      });
    } catch {
      //G 表情撤回失败不影响正常主回复链路。
    }
  }

  /**
   * 登记已移交 Relay 异步处理的 `Typing` 表情回应句柄（有界 LRU 上限 500 条）。
   * @param entry 包含 appId、messageId、reactionId 与 sessionId 的单对象入参。
   */
  private rememberPendingTypingReaction(entry: {
    readonly appId: string;         /** 飞书应用 ID */
    readonly messageId: string;     /** 飞书消息 ID */
    readonly reactionId: string;    /** 表情回应 ID */
    readonly sessionId: string;     /** 关联会话 ID */
  }): void {
    this.pendingTypingReactions.delete(entry.messageId);
    this.pendingTypingReactions.set(entry.messageId, entry);
    while (this.pendingTypingReactions.size > 500) {
      const oldest = this.pendingTypingReactions.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.pendingTypingReactions.delete(oldest);
    }
  }

  /**
   * 当 Relay 回信通过 `channel/send` 送达飞书时，自动查找并撤回对应入站消息的 `Typing` 表情回应。
   * @param input 可选原飞书消息 ID 与关联会话 ID（单对象入参 `#783`）。
   */
  private async withdrawPendingTypingForReply(input: {
    readonly replyToMessageId?: string;    /** 原入站飞书消息 ID */
    readonly sessionId?: string;           /** 关联会话 ID */
  }): Promise<boolean> {
    if (this.pendingTypingReactions.size === 0) return false;

    let matchedEntry:
      | {
          readonly appId: string;         /** 飞书应用 ID */
          readonly messageId: string;     /** 飞书消息 ID */
          readonly reactionId: string;    /** 表情回应 ID */
          readonly sessionId: string;     /** 关联会话 ID */
        }
      | undefined;

    if (input.replyToMessageId !== undefined) {
      matchedEntry = this.pendingTypingReactions.get(input.replyToMessageId);
      if (matchedEntry !== undefined) {
        this.pendingTypingReactions.delete(input.replyToMessageId);
      }
    }
    if (matchedEntry === undefined && input.sessionId !== undefined) {
      for (const [key, entry] of this.pendingTypingReactions.entries()) {
        if (entry.sessionId === input.sessionId) {
          matchedEntry = entry;
          this.pendingTypingReactions.delete(key);
          break;
        }
      }
    }
    if (matchedEntry === undefined) return false;

    const appRuntime = this.appRuntimeById.get(matchedEntry.appId) ?? this.getPrimaryAppRuntime();
    if (appRuntime === undefined) return true;

    await this.tryDeleteTypingReaction({
      appRuntime,
      messageId: matchedEntry.messageId,
      reactionId: matchedEntry.reactionId,
    });
    return true;
  }

  /**
   * 按统一三档身份规则解析飞书入站媒体归属的 per-person 单段目录名（零硬编码）：
   * 1. `isOwner === true` -> `master`；
   * 2. 配置 `relay.sender_p2p_direct` 匹配 `(botId, senderOpenId)` -> `<safeHelperName>`；
   * 3. 其余外部访客 -> `guest_<safeOpenId>`。
   * @param input 老板标识、目标机器人 ID 与发送者 open_id（单对象入参 `#783`）。
   * @returns SEC-03 安全单段目录名。
   */
  private resolveFeishuPersonFolder(input: {
    readonly isOwner: boolean;        /** 是否命中老板身份 */
    readonly botId: string;           /** 当前前台机器人 ID */
    readonly senderOpenId: string;    /** 发送者飞书 open_id */
  }): string {
    if (input.isOwner) return 'master';

    const cleanBotId = input.botId.trim();
    const cleanSenderOpenId = input.senderOpenId.trim();
    if (cleanBotId.length > 0 && cleanSenderOpenId.length > 0) {
      const matchedHelper = findSenderDirectHelperInConfig({
        resourcesSnapshot: readResourcesSnapshot(this.ctx.resources),
        botId: cleanBotId,
        senderOpenId: cleanSenderOpenId,
      });
      if (matchedHelper !== undefined) return sanitizeFeishuPersonFolderSegment(matchedHelper);
    }
    return formatFeishuGuestFolderSegment(cleanSenderOpenId);
  }

  /**
   * 为主动发送（`POST /api/feishu/send` 与 `POST /api/feishu/send-file`）解析目标飞书聊天的
   * per-person 日记归档目录名，优先复用与入站消息完全一致的 `<master | helper | guest_*>` 目录，
   * 冷启动未知会话降级为稳定的 `chat_<shortHash>`。
   * @param input 目标应用 ID、聊天 ID 与可选会话 ID（单对象入参 `#783`）。
   * @returns SEC-03 安全单段归档目录名。
   */
  private resolveProactiveChatBucket(input: {
    readonly appId?: string;        /** 目标飞书应用 ID */
    readonly chatId: string;        /** 目标飞书聊天 ID */
    readonly sessionId?: string;    /** 可选关联会话 ID */
  }): string {
    const cleanChatId = input.chatId.trim();
    const cleanAppId = input.appId?.trim() ?? '';
    let appRuntime: FeishuAppRuntime | undefined;
    if (cleanAppId.length > 0) {
      appRuntime = this.appRuntimeById.get(cleanAppId);
    }
    if (appRuntime === undefined) {
      appRuntime = this.getPrimaryAppRuntime();
    }
    const fallbackBotId = this.resolveTargetBotId(appRuntime);
    const shortHash = crypto.createHash('sha1').update(cleanChatId).digest('hex').slice(0, 8);

    //M 0. 先查找最近发送者 LRU 与持久化 chat-buckets 映射，并优先识别群聊（群聊独立归档至 group_<hash>，绝不污染单人私聊目录）。
    const recentList = Array.from(this.recentSenders.values()).reverse();
    let matchedSender: FeishuRecentSenderRecord | undefined;
    if (cleanAppId.length > 0) {
      matchedSender = recentList.find((item) => item.appId === cleanAppId && item.chatId === cleanChatId);
    }
    if (matchedSender === undefined) {
      matchedSender = recentList.find((item) => item.chatId === cleanChatId);
    }

    let persistedBucket = this.persistedChatBuckets.get(buildAppChatKey(cleanAppId, cleanChatId));
    if (persistedBucket === undefined) {
      persistedBucket = this.persistedChatBuckets.get(cleanChatId);
    }
    if (persistedBucket === undefined) {
      const suffix = `${APP_KEY_SEPARATOR}${cleanChatId}`;
      for (const [bucketKey, bucketVal] of this.persistedChatBuckets.entries()) {
        if (bucketKey.endsWith(suffix)) {
          persistedBucket = bucketVal;
          break;
        }
      }
    }

    const knownChatType = (
      this.chatTypeByChat.get(cleanChatId)
      || persistedBucket?.chatType
      || matchedSender?.chatType
      || ''
    )
      .trim()
      .toLowerCase();
    if (knownChatType === 'group') return `group_${shortHash}`;

    //M 1. 优先从最近入站发送者 LRU 反查同 (appId, chatId) 或同 chatId 记录，确保与入站日记同桶落盘。
    if (matchedSender !== undefined) {
      const isOwner =
        matchedSender.isOwner
        || this.isKnownOwnerOpenId(matchedSender.senderOpenId)
        || (appRuntime?.ownerOpenIdSet.has(matchedSender.senderOpenId) ?? false);
      return this.resolveFeishuPersonFolder({
        isOwner,
        botId: matchedSender.botId || fallbackBotId,
        senderOpenId: matchedSender.senderOpenId,
      });
    }

    //M 1.5 冷重启后从持久化 chat-buckets.json 还原 `(appId, chatId) -> (senderOpenId, botId)`，确保 Friend_* 不断档。
    if (persistedBucket !== undefined && persistedBucket.senderOpenId.length > 0) {
      const isOwner =
        persistedBucket.isOwner
        || this.isKnownOwnerOpenId(persistedBucket.senderOpenId)
        || (appRuntime?.ownerOpenIdSet.has(persistedBucket.senderOpenId) ?? false);
      return this.resolveFeishuPersonFolder({
        isOwner,
        botId: persistedBucket.botId || fallbackBotId,
        senderOpenId: persistedBucket.senderOpenId,
      });
    }

    //M 2. 若调用方直接以 open_id（ou_ 前缀）作为目标 chatId，直接走三档成员目录规则解析。
    if (cleanChatId.startsWith('ou_')) {
      const isOwner =
        this.isKnownOwnerOpenId(cleanChatId)
        || (appRuntime?.ownerOpenIdSet.has(cleanChatId) ?? false);
      return this.resolveFeishuPersonFolder({
        isOwner,
        botId: fallbackBotId,
        senderOpenId: cleanChatId,
      });
    }

    //M 3. 反查显式 sessionId 或持久化 chat-sessions 映射中的主人标记或最近飞书发送者身份。
    let resolvedSessionId = input.sessionId?.trim() ?? '';
    if (resolvedSessionId.length === 0) {
      resolvedSessionId =
        this.chatSessions.get(buildAppChatKey(cleanAppId, cleanChatId))
        ?? this.chatSessions.get(cleanChatId)
        ?? '';
    }
    if (resolvedSessionId.length > 0) {
      if (this.sessionOwnerMap.get(resolvedSessionId) === true) return 'master';

      const liveSession = this.ctx.get('sessions')?.get(resolvedSessionId);
      if (liveSession !== undefined) {
        const liveBotId = liveSession.getMeta<string>('botId');
        let effectiveBotId = fallbackBotId;
        if (typeof liveBotId === 'string' && liveBotId.trim().length > 0) {
          effectiveBotId = liveBotId.trim();
        }
        for (let idx = liveSession.messages.length - 1; idx >= 0; idx -= 1) {
          const msg = liveSession.messages[idx];
          if (msg.role !== 'user') {
            continue;
          }
          if (typeof msg.from === 'string' && msg.from.trim().toLowerCase().startsWith('feishu:')) {
            const openId = msg.from.slice('feishu:'.length).trim();
            if (openId.length > 0) {
              const isOwner =
                this.isKnownOwnerOpenId(openId)
                || (appRuntime?.ownerOpenIdSet.has(openId) ?? false);
              return this.resolveFeishuPersonFolder({
                isOwner,
                botId: effectiveBotId,
                senderOpenId: openId,
              });
            }
          }
          break;
        }
      }
    }

    //M 3.5 若目标应用本身仅白名单放行主人（如专属管家机器人），重启冷态下可直接归入 master 桶。
    if (
      appRuntime !== undefined
      && appRuntime.config.allowedOpenIds.length > 0
      && appRuntime.config.allowedOpenIds.every(
        (oid) => this.isKnownOwnerOpenId(oid) || appRuntime.ownerOpenIdSet.has(oid),
      )
    ) {
      return 'master';
    }

    //M 4. 无历史入站记录的全新 chatId：使用稳定短哈希兜底分桶。
    return `chat_${shortHash}`;
  }

  /**
   * 尽力将主动文本或文件外发记录追加写入 `<dataDir>/channels/feishu/chats/<bucket>/YYYY-MM-DD.md`
   * （受 `SEC-02` 脱敏与 `SEC-03` 真实目录边界保护，日志落盘异常绝不影响 HTTP 发送主响应）。
   * @param input 发送类型、目标聊天线索与脱敏前正文或文件名（单对象入参 `#783`）。
   */
  private appendProactiveChatTranscript(input: {
    readonly kind: 'send' | 'send-file';    /** 主动发送接口类别 */
    readonly appId?: string;                /** 实际发送的飞书应用 ID */
    readonly chatId: string;                /** 目标飞书聊天 ID */
    readonly sessionId?: string;            /** 可选关联会话 ID */
    readonly text?: string;                 /** 主动发送文本正文（kind=send 时使用） */
    readonly fileName?: string;             /** 主动发送安全展示文件名（kind=send-file 时使用） */
  }): void {
    try {
      const bucket = this.resolveProactiveChatBucket({
        appId: input.appId,
        chatId: input.chatId,
        sessionId: input.sessionId,
      });
      const safeFolder = sanitizeFeishuPersonFolderSegment(bucket);
      const personDir = this.ctx.resources.getRuntimeDir(`channels/feishu/chats/${safeFolder}`);
      const personDirReal = fs.realpathSync(personDir);
      const { dateStr, timeStr } = formatLocalDateStamp(Date.now());
      const filePath = path.resolve(personDirReal, `${dateStr}.md`);
      if (path.dirname(filePath) !== personDirReal) return;

      const secrets = this.getAllAppSecrets();
      let entryText = '';
      if (input.kind === 'send') {
        const safeBody = transportMod.sanitizeSecretText(input.text ?? '', secrets).trim();
        if (safeBody.length === 0) return;

        entryText = `### [${timeStr}] 主动发送（/api/feishu/send）\n${safeBody}\n\n---\n\n`;
      }
      if (input.kind === 'send-file') {
        const cleanName = (input.fileName ?? 'attachment').replace(/[\r\n]+/gu, ' ').trim() || 'attachment';
        const safeName = transportMod.sanitizeSecretText(cleanName, secrets);
        entryText = `### [${timeStr}] 主动发送文件（/api/feishu/send-file）\n[文件] ${safeName}\n\n---\n\n`;
      }
      if (entryText.length === 0) return;

      fs.appendFileSync(filePath, entryText, 'utf8');
    } catch (error: unknown) {
      this.logSafeError('写入飞书主动发送 Markdown 记录失败', error);
    }
  }

  /**
   * 批量下载入站媒体资源并安全落盘至 `<dataDir>/channels/feishu/chats/<personFolder>/files/YYYY-MM-DD/`
   * （32MB 上限 + SEC-03 安全文件名），同时替换文本占位为 `[类型] @<落盘路径>` 并生成结构化 `FeishuInboundAttachment[]`。
   * @param input 传输层、源消息 ID、媒体引用列表、原始消息类型、基础文本与成员目录（单对象入参 `#783`）。
   * @returns 替换路径后的文本与结构化附件清单。
   */
  private async downloadAndSaveMediaRefs(input: {
    readonly transport: FeishuTransport;                    /** 目标应用传输层 */
    readonly sourceMessageId: string;                       /** 所属飞书消息 ID */
    readonly mediaRefs: readonly FeishuParsedMediaRef[];    /** 待下载媒体引用列表 */
    readonly rawMessageType: string;                        /** 原始消息类型 */
    readonly baseText: string;                              /** 替换前的正文文本 */
    readonly personFolder: string;                          /** 已解析的成员单段目录名 */
  }): Promise<{ readonly text: string; readonly attachments: readonly FeishuInboundAttachment[] }> {
    const attachments: FeishuInboundAttachment[] = [];
    const tokenReplacements: Array<{ readonly token: string; readonly replacement: string }> = [];
    const safePersonFolder = sanitizeFeishuPersonFolderSegment(input.personFolder);
    const dateFolder = formatInboxDateFolder(Date.now());
    const relFilesDir = `channels/feishu/chats/${safePersonFolder}/files/${dateFolder}`;
    const filesDirAbs = this.ctx.resources.getRuntimeDir(relFilesDir);
    const filesDirReal = fs.realpathSync(filesDirAbs);

    for (let idx = 0; idx < input.mediaRefs.length; idx += 1) {
      const mediaRef = input.mediaRefs[idx];
      if (input.transport.downloadResource === undefined) {
        continue;
      }
      try {
        const downloaded = await input.transport.downloadResource({
          messageId: input.sourceMessageId,
          fileKey: mediaRef.fileKey,
          resourceType: mediaRef.resourceType,
        });
        if (downloaded.buffer.byteLength > security.MAX_REMOTE_MEDIA_BYTES) {
          this.logSafeError('飞书媒体资源超出 32MB 体积上限，已跳过落盘', mediaRef.fileKey);
          continue;
        }

        const effectiveFileName = mediaRef.fileName ?? downloaded.fileName;
        const mimeType = detectFeishuMediaMime({
          buffer: downloaded.buffer,
          contentType: downloaded.contentType,
          fileName: effectiveFileName,
          mediaKind: mediaRef.kind,
        });
        const safeName = buildSafeInboxFileName({
          kind: mediaRef.kind,
          fileKey: mediaRef.fileKey,
          rawName: effectiveFileName,
          mimeType,
          messageId: input.sourceMessageId,
        });
        const targetAbsPath = path.resolve(filesDirReal, safeName);
        //G SEC-03：落盘前复验目标文件绝对路径严格位于目标成员当日 files 真实目录内。
        if (path.dirname(targetAbsPath) !== filesDirReal) {
          continue;
        }

        fs.writeFileSync(targetAbsPath, downloaded.buffer, { mode: 0o600 });
        const sha256 = crypto.createHash('sha256').update(downloaded.buffer).digest('hex');
        const relPath = `${relFilesDir}/${safeName}`;

        let dataUrl: string | undefined;
        if (
          mediaRef.kind === 'image'
          && downloaded.buffer.byteLength > 0
          && downloaded.buffer.byteLength <= MAX_BOT_IMAGE_DATA_URL_BYTES
          && (mimeType === 'image/png'
            || mimeType === 'image/jpeg'
            || mimeType === 'image/webp'
            || mimeType === 'image/gif')
        ) {
          dataUrl = `data:${mimeType};base64,${downloaded.buffer.toString('base64')}`;
        }

        let textPreview: string | undefined;
        if (mediaRef.kind !== 'image') {
          const ext = path.extname(safeName).toLowerCase();
          const isMimeText = mimeType.startsWith('text/') || mimeType === 'application/json';
          const isTextLike = isMimeText || TEXT_PREVIEW_EXT_SET.has(ext);
          if (isTextLike && downloaded.buffer.byteLength > 0) {
            const slice = downloaded.buffer.subarray(0, MAX_TEXT_ATTACHMENT_PREVIEW_BYTES);
            if (!slice.includes(0)) {
              textPreview = `[已落盘：${targetAbsPath}]\n${slice.toString('utf8')}`;
            }
          }
          if (textPreview === undefined) {
            textPreview = `[已落盘：${targetAbsPath}]`;
          }
        }

        attachments.push({
          id: `fs_att_${String(idx + 1)}_${sha256.slice(0, 8)}`,
          kind: mediaRef.kind,
          fileKey: mediaRef.fileKey,
          name: safeName,
          mimeType,
          sizeBytes: downloaded.buffer.byteLength,
          sha256,
          savedPath: targetAbsPath,
          relPath,
          dataUrl,
          textPreview,
        });

        let tokenToReplace = mediaRef.token;
        if (input.rawMessageType.trim().toLowerCase() === 'file' && mediaRef.fileName !== undefined) {
          const fullFileToken = `[文件] ${mediaRef.fileName}`;
          if (input.baseText.includes(fullFileToken)) {
            tokenToReplace = fullFileToken;
          }
        }
        tokenReplacements.push({
          token: tokenToReplace,
          replacement: `${mediaRef.token} ${formatAtMentionPath(targetAbsPath)}`,
        });
      } catch (downloadErr: unknown) {
        this.logSafeError('飞书媒体资源下载落盘失败，保留占位标记继续处理', downloadErr);
      }
    }

    const updatedText = replaceSequentialMediaTokens(input.baseText, tokenReplacements);
    return { text: updatedText, attachments };
  }

  /**
   * 展开飞书 `merge_forward` 合并转发消息中的子消息内容列表。
   * @param input 传输层、合并转发消息 ID 与可选机器人身份（单对象入参 `#783`）。
   * @returns 展开后的多行纯文本摘要；拉取失败时返回 `[合并转发消息]`。
   */
  private async expandMergeForwardText(input: {
    readonly transport: FeishuTransport;    /** 目标应用传输层 */
    readonly messageId: string;             /** 合并转发容器消息 ID */
    readonly botOpenId?: string;            /** 机器人自身 open_id */
    readonly botName?: string;              /** 机器人展示名称 */
  }): Promise<string> {
    if (input.transport.getMessage === undefined) return '[合并转发消息]';

    try {
      const fetched = await input.transport.getMessage({ messageId: input.messageId });
      if (fetched === undefined || fetched.items.length === 0) return '[合并转发消息]';

      const lines: string[] = ['[合并转发消息]'];
      for (const item of fetched.items) {
        if (item.messageId === input.messageId || item.deleted === true) {
          continue;
        }
        const parsedChild = transportMod.parseFeishuMessageBody({
          messageType: item.msgType,
          content: item.content,
          mentions: item.mentions,
          botOpenId: input.botOpenId,
          botName: input.botName,
        });
        const bodyText = parsedChild.text.trim();
        if (bodyText.length === 0) {
          continue;
        }
        const senderLabel = item.senderName?.trim() || item.senderId?.trim() || '成员';
        lines.push(`- ${senderLabel}: ${bodyText}`);
      }
      return lines.join('\n');
    } catch {
      return '[合并转发消息]';
    }
  }

  /**
   * 根据 `parent_id` 拉取被引用原消息，并生成 `【回复的消息：...】` 前缀与可选媒体附件。
   * @param input 传输层、父消息 ID 与可选机器人身份（单对象入参 `#783`）。
   * @returns 引用前缀字符串与可选附带媒体列表。
   */
  private async fetchQuotedParentContext(input: {
    readonly transport: FeishuTransport;    /** 目标应用传输层 */
    readonly parentId: string;              /** 被引用父消息 ID */
    readonly botOpenId?: string;            /** 机器人自身 open_id */
    readonly botName?: string;              /** 机器人展示名称 */
    readonly personFolder: string;          /** 已解析的成员单段目录名 */
  }): Promise<{ readonly prefix: string; readonly attachments: readonly FeishuInboundAttachment[] }> {
    if (input.transport.getMessage === undefined) return { prefix: '【回复的消息未取到】', attachments: [] };

    try {
      const fetched = await input.transport.getMessage({ messageId: input.parentId });
      const items = fetched?.items ?? [];
      if (items.length === 0) return { prefix: '【回复的消息未取到】', attachments: [] };

      const targetItem: FeishuFetchedMessageItem =
        items.find((entry) => entry.messageId === input.parentId) ?? items[0];
      if (targetItem.deleted === true) return { prefix: '【回复的消息已撤回】', attachments: [] };

      const parsedParent = transportMod.parseFeishuMessageBody({
        messageType: targetItem.msgType,
        content: targetItem.content,
        mentions: targetItem.mentions,
        botOpenId: input.botOpenId,
        botName: input.botName,
      });

      let quoteText = parsedParent.text;
      const quotedAttachments: FeishuInboundAttachment[] = [];
      if (parsedParent.mediaRefs.length > 0 && input.transport.downloadResource !== undefined) {
        const downloaded = await this.downloadAndSaveMediaRefs({
          transport: input.transport,
          sourceMessageId: targetItem.messageId,
          mediaRefs: parsedParent.mediaRefs,
          rawMessageType: targetItem.msgType,
          baseText: quoteText,
          personFolder: input.personFolder,
        });
        quoteText = downloaded.text;
        quotedAttachments.push(...downloaded.attachments);
      }

      const cleanSummary = quoteText.replaceAll('【', '[').replaceAll('】', ']').trim();
      if (cleanSummary.length === 0) {
        return { prefix: '【回复的消息未取到】', attachments: quotedAttachments };
      }
      return {
        prefix: `【回复的消息：${cleanSummary}】`,
        attachments: quotedAttachments,
      };
    } catch {
      return { prefix: '【回复的消息未取到】', attachments: [] };
    }
  }

  /**
   * 尝试处理一次性配对认主指令 `/pair <配对码>`（恒定时间比对、单次消费、按触发应用准确回发确认）。
   * @param input 入站应用运行时、复合去重键、纯文本、发送者 open_id、聊天 ID、消息 ID 与当前时间戳。
   * @returns 命中有效配对码时返回处理结果；未命中或校验失败返回 undefined 交由常规流程继续判断。
   */
  private async tryHandlePairingCommand(input: {
    readonly appRuntime: FeishuAppRuntime;    /** 触发配对的应用运行时 */
    readonly effectiveAppId: string;          /** 触发配对的应用 ID */
    readonly dedupKey: string;                /** 复合去重键 */
    readonly cleanText: string;               /** 提取后的消息纯文本 */
    readonly senderOpenId: string;            /** 发送者在本飞书应用下的 open_id */
    readonly chatId: string;                  /** 飞书聊天 ID */
    readonly messageId: string;               /** 飞书消息 ID */
    readonly nowMs: number;                   /** 当前毫秒时间戳 */
  }): Promise<FeishuInboundResult | undefined> {
    if (input.senderOpenId.length === 0 || this.activePairingCode === undefined) return undefined;

    if (input.nowMs > this.activePairingCode.expiresAt) {
      this.activePairingCode = undefined;
      return undefined;
    }

    const pairMatch = PAIRING_COMMAND_RE.exec(input.cleanText.trim());
    if (pairMatch === null) return undefined;

    const candidateText = (pairMatch[1] ?? '').trim().toUpperCase();
    const expectedText = this.activePairingCode.code.toUpperCase();
    const candidateBuf = Buffer.from(candidateText, 'utf8');
    const expectedBuf = Buffer.from(expectedText, 'utf8');
    if (candidateBuf.length !== expectedBuf.length) return undefined;
    if (!crypto.timingSafeEqual(candidateBuf, expectedBuf)) return undefined;

    //G 校验通过立刻作废一次性配对码，永久绑定 senderOpenId 为主人并按原应用回复确认。
    this.activePairingCode = undefined;
    this.pairedOwnerOpenIds.add(input.senderOpenId);
    this.persistPairedOwners();
    this.syncAllOpenIdSets();
    const sessionId = this.getOrCreateChatSession(input.effectiveAppId, input.chatId);
    this.recordSeenMessage(input.dedupKey, input.nowMs);
    input.appRuntime.processedCount += 1;

    const { sent: replySent, error: replyError } = await this.trySendReply({
      appId: input.effectiveAppId,
      chatId: input.chatId,
      sessionId,
      replyToMessageId: input.messageId,
      text: PAIR_SUCCESS_CONFIRM_TEXT,
    });
    return {
      handled: true,
      action: 'paired',
      appId: input.effectiveAppId,
      chatId: input.chatId,
      sessionId,
      messageId: input.messageId,
      botId: this.resolveTargetBotId(input.appRuntime),
      replySent,
      replyError,
    };
  }

  /**
   * 依据当前归一化配置初始化全量多应用运行时实例列表及索引映射。
   */
  private initializeAppRuntimes(): void {
    this.appRuntimes = [];
    this.appRuntimeById.clear();

    for (let idx = 0; idx < this.runtimeConfig.apps.length; idx += 1) {
      const appConfig = this.runtimeConfig.apps[idx];
      const slotKey = this.resolveAppSlotKey(appConfig.appId, idx);
      const runtime: FeishuAppRuntime = {
        slotKey,
        config: appConfig,
        injectedTransport: this.resolveConfiguredTransportForApp({
          appId: appConfig.appId,
          index: idx,
          previousInjected: undefined,
          allowDefaultFallback: true,
        }),
        activeTransport: undefined,
        connected: false,
        discoveredBotOpenId: '',
        processedCount: 0,
        allowedOpenIdSet: new Set<string>(),
        ownerOpenIdSet: new Set<string>(),
      };
      this.appRuntimes.push(runtime);
      if (appConfig.appId.length > 0) {
        this.appRuntimeById.set(appConfig.appId, runtime);
      }
    }
  }

  /**
   * 为应用条目生成稳定的内部槽位键（非空 `appId` 优先，缺省回退序号槽位）。
   * @param appId 飞书应用 ID。
   * @param index 配置数组下标。
   * @returns 唯一槽位键。
   */
  private resolveAppSlotKey(appId: string, index: number): string {
    if (appId.length > 0) return appId;

    return `__slot_${String(index)}`;
  }

  /**
   * 解析应用初始化或重载时应当绑定的外部注入传输层。
   * @param input 包含应用 ID、列表索引、历史传输层与是否允许回退默认传输层的单对象入参（`#783`）。
   * @returns 匹配的传输层或 undefined。
   */
  private resolveConfiguredTransportForApp(input: {
    readonly appId: string;                                    /** 飞书应用 ID */
    readonly index: number;                                    /** 应用在配置列表中的下标 */
    readonly previousInjected: FeishuTransport | undefined;    /** 先前已持有的注入传输层 */
    readonly allowDefaultFallback: boolean;                    /** 是否允许在首槽位回退默认传输层 */
  }): FeishuTransport | undefined {
    if (input.appId.length > 0) {
      const byId = this.injectedTransportByApp.get(input.appId);
      if (byId !== undefined) return byId;
    }
    if (input.previousInjected !== undefined) return input.previousInjected;

    if (input.allowDefaultFallback && input.index === 0 && this.defaultInjectedTransport !== undefined) {
      return this.defaultInjectedTransport;
    }

    return undefined;
  }

  /**
   * 为指定运行时替换注入传输层，并安全停掉旧的活跃传输句柄。
   * @param targetRuntime 目标应用运行时。
   * @param transport 新传输层实例或 undefined。
   */
  private applyInjectedTransportToRuntime(
    targetRuntime: FeishuAppRuntime,
    transport: FeishuTransport | undefined,
  ): void {
    if (targetRuntime.activeTransport !== undefined && targetRuntime.activeTransport !== transport) {
      try {
        void Promise.resolve(targetRuntime.activeTransport.stop()).catch(() => undefined);
      } catch {
        //G 忽略切换传输层时旧句柄的停止异常。
      }
      targetRuntime.activeTransport = undefined;
      targetRuntime.connected = false;
    }
    targetRuntime.injectedTransport = transport;
  }

  /**
   * 为单个应用启动独立 `FeishuTransport` 长连接（未启用或缺少凭证时自动断开并跳过）。
   * @param appRuntime 目标应用运行时对象。
   */
  private async connectApp(appRuntime: FeishuAppRuntime): Promise<void> {
    if (this.disposed) return;

    if (!appRuntime.config.enabled || !hasValidAppCredentials(appRuntime.config)) {
      await this.disconnectApp(appRuntime);
      return;
    }

    await this.disconnectApp(appRuntime);
    if (this.disposed) return;

    const targetTransport = appRuntime.injectedTransport ?? new transportMod.LarkSdkTransport();
    appRuntime.activeTransport = targetTransport;
    const boundAppId = appRuntime.config.appId;
    let sawExplicitDisconnect = false;

    try {
      await targetTransport.start({
        appId: appRuntime.config.appId,
        appSecret: appRuntime.config.appSecret,
        domain: appRuntime.config.domain,
        /** 将 SDK/测试传输层推来的入站事件附带绑定 appId 送入单入口管线。 */
        onMessage: async (event: FeishuReceiveMessageEvent) => {
          await this.handleInboundSafely({ event, boundAppId });
        },
        /** 响应消息撤回事件，联动中止运行中生成并撤回 Typing 表情。 */
        onMessageRecalled: async (event: FeishuMessageRecalledEvent) => {
          await this.handleRecalledSafely({ event, boundAppId });
        },
        /** 同步该应用独立的长连接连通状态与机器人自身 open_id。 */
        onStatusChange: (status) => {
          if (this.disposed || appRuntime.activeTransport !== targetTransport) return;

          appRuntime.connected = status.connected;
          if (!status.connected) {
            sawExplicitDisconnect = true;
          }
          if (status.botOpenId !== undefined && status.botOpenId.length > 0) {
            appRuntime.discoveredBotOpenId = status.botOpenId;
          }
          if (status.error !== undefined && status.error.length > 0) {
            this.logSafeError(`飞书连接状态异常(${boundAppId})`, status.error);
          }
        },
      });
      if (!this.disposed && appRuntime.activeTransport === targetTransport && !sawExplicitDisconnect) {
        appRuntime.connected = true;
      }
    } catch (error: unknown) {
      if (appRuntime.activeTransport === targetTransport) {
        appRuntime.connected = false;
      }
      this.logSafeError(`启动飞书传输层失败(${boundAppId})`, error);
      throw this.toSafeError(error);
    }
  }

  /**
   * 主动断开单个应用的活跃长连接并重置其连通状态。
   * @param appRuntime 目标应用运行时对象。
   */
  private async disconnectApp(appRuntime: FeishuAppRuntime): Promise<void> {
    const running = appRuntime.activeTransport;
    appRuntime.activeTransport = undefined;
    appRuntime.connected = false;
    if (running === undefined) return;

    try {
      await running.stop();
    } catch (error: unknown) {
      this.logSafeError(`停止飞书传输层异常(${appRuntime.config.appId})`, error);
    }
  }

  /**
   * 根据入站长连接绑定的 `boundAppId` 与事件自带 `eventAppId` 定位归属应用运行时。
   * @param input 绑定 appId 与事件报文中的 app_id。
   * @returns 匹配的应用运行时；多应用模式下传入未知显式 app_id 时返回 undefined。
   */
  private resolveInboundAppRuntime(input: {
    readonly boundAppId?: string;    /** 传输连接绑定的应用 ID */
    readonly eventAppId: string;     /** 事件报文中的 app_id */
  }): FeishuAppRuntime | undefined {
    const cleanBound = input.boundAppId?.trim() ?? '';
    if (cleanBound.length > 0) {
      const boundRuntime = this.appRuntimeById.get(cleanBound);
      if (boundRuntime !== undefined) return boundRuntime;
    }

    if (input.eventAppId.length > 0) {
      const matchedByEvent = this.appRuntimeById.get(input.eventAppId);
      if (matchedByEvent !== undefined) return matchedByEvent;
    }

    if (this.appRuntimes.length === 1) return this.appRuntimes[0];

    if (input.eventAppId.length === 0 && cleanBound.length === 0) {
      return this.getPrimaryAppRuntime();
    }

    return undefined;
  }

  /**
   * 按严格防串号优先级选择回发应用运行时：
   * `显式 appId` -> `sessionToApp.get(sessionId)` -> `chatToApp.get(chatId)` -> 主/唯一应用。
   * @param input 显式应用 ID、可选会话 ID 与聊天 ID。
   * @returns 选定的目标应用运行时（若显式或反查命中无效 appId 则立即抛错，绝不跨应用串号）。
   */
  private resolveSendTargetApp(input: {
    readonly explicitAppId?: string;    /** 显式传入的目标应用 ID */
    readonly sessionId?: string;        /** 关联会话 ID */
    readonly chatId: string;            /** 目标聊天 ID */
  }): FeishuAppRuntime {
    const cleanExplicit = input.explicitAppId?.trim() ?? '';
    if (cleanExplicit.length > 0) {
      const explicitRuntime = this.appRuntimeById.get(cleanExplicit);
      if (explicitRuntime === undefined) {
        throw new Error(`未找到指定的飞书应用配置：${cleanExplicit}`);
      }
      return explicitRuntime;
    }

    const cleanSessionId = input.sessionId?.trim() ?? '';
    if (cleanSessionId.length > 0) {
      const mappedAppId = this.sessionToApp.get(cleanSessionId);
      if (mappedAppId !== undefined && mappedAppId.length > 0) {
        const sessionRuntime = this.appRuntimeById.get(mappedAppId);
        if (sessionRuntime === undefined) {
          throw new Error(`会话所属飞书应用未配置或已下线：${mappedAppId}`);
        }
        return sessionRuntime;
      }
    }

    const mappedChatAppId = this.chatToApp.get(input.chatId);
    if (mappedChatAppId !== undefined && mappedChatAppId.length > 0) {
      const chatRuntime = this.appRuntimeById.get(mappedChatAppId);
      if (chatRuntime === undefined) {
        throw new Error(`聊天所属飞书应用未配置或已下线：${mappedChatAppId}`);
      }
      return chatRuntime;
    }

    const primaryRuntime = this.getPrimaryAppRuntime();
    if (primaryRuntime === undefined) {
      throw new Error('飞书渠道未配置可用应用，无法发送消息');
    }
    return primaryRuntime;
  }

  /**
   * 获取主/唯一飞书应用运行时实例（缺省返回首位配置）。
   * @returns 首位应用运行时或 undefined。
   */
  private getPrimaryAppRuntime(): FeishuAppRuntime | undefined {
    return this.appRuntimes[0];
  }

  /**
   * 获取主/唯一飞书应用 ID。
   * @returns 首位应用 ID 或空串。
   */
  private getPrimaryAppId(): string {
    return this.getPrimaryAppRuntime()?.config.appId ?? '';
  }

  /**
   * 同步全部应用的白名单与老板身份 `Set` 查找表（合并静态配置与持久化自动配对主人名单）。
   */
  private syncAllOpenIdSets(): void {
    for (const appRuntime of this.appRuntimes) {
      appRuntime.allowedOpenIdSet = new Set([
        ...appRuntime.config.allowedOpenIds,
        ...this.pairedOwnerOpenIds,
      ]);
      appRuntime.ownerOpenIdSet = new Set([
        ...appRuntime.config.ownerOpenIds,
        ...this.pairedOwnerOpenIds,
      ]);
    }
  }

  /**
   * 从磁盘恢复已配对认主的主人 `open_id` 列表（异常文件安全降级为空集合）。
   */
  private loadPersistedPairedOwners(): void {
    if (!fs.existsSync(this.pairedOwnersStorePath)) return;

    try {
      const rawText = fs.readFileSync(this.pairedOwnersStorePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      if (!Array.isArray(parsed)) return;

      for (const entry of parsed) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          this.pairedOwnerOpenIds.add(entry.trim());
        }
      }
    } catch (error: unknown) {
      this.logSafeError('读取飞书自动配对主人名单失败，降级为空集合', error);
    }
  }

  /**
   * 原子落盘已配对认主的主人 `open_id` 列表（临时文件 + rename，权限 0o600）。
   */
  private persistPairedOwners(): void {
    const dir = path.dirname(this.pairedOwnersStorePath);
    fs.mkdirSync(dir, { recursive: true });
    const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = `${this.pairedOwnersStorePath}.tmp.${suffix}`;
    const payload = JSON.stringify(Array.from(this.pairedOwnerOpenIds), null, 2);

    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.pairedOwnersStorePath);
    } catch (error: unknown) {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
      this.logSafeError('保存飞书自动配对主人名单失败', error);
    }
  }

  /**
   * 获取指定应用当前生效的机器人自身 `open_id`（优先配置项，其次在线探测值）。
   * @param appRuntime 目标应用运行时。
   * @returns 机器人自身 open_id 或空串。
   */
  private getEffectiveBotOpenId(appRuntime: FeishuAppRuntime): string {
    if (appRuntime.config.botOpenId.length > 0) return appRuntime.config.botOpenId;

    return appRuntime.discoveredBotOpenId;
  }

  /**
   * 解析指定应用路由的目标前台机器人 ID（优先应用配置的 `botId`，缺省取系统默认机器人）。
   * @param appRuntime 可选应用运行时实例。
   * @returns 目标机器人 ID。
   */
  private resolveTargetBotId(appRuntime: FeishuAppRuntime | undefined): string {
    const configuredId = appRuntime?.config.botId ?? '';
    if (configuredId.length > 0) {
      const configuredBot = this.ctx.bots.getBot(configuredId);
      if (configuredBot !== undefined) return configuredBot.id;

      return configuredId;
    }

    const defaultBot = this.ctx.bots.getBot();
    if (defaultBot !== undefined) return defaultBot.id;

    return this.ctx.bots.listBots()[0]?.id ?? 'default';
  }

  /**
   * 从磁盘加载持久化的会话映射表（兼容 `${appId}::${chatId}` 多应用键与旧版裸 `chatId` 键）。
   */
  private loadPersistedChatSessions(): void {
    if (!fs.existsSync(this.sessionStorePath)) return;

    try {
      const rawText = fs.readFileSync(this.sessionStorePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      if (!checks.isRecord(parsed)) return;

      const primaryAppId = this.getPrimaryAppId();
      for (const [rawKey, sessionVal] of Object.entries(parsed)) {
        if (checks.RESERVED_PROTO_KEYS.has(rawKey) || rawKey.trim().length === 0) {
          continue;
        }
        if (typeof sessionVal === 'string' && sessionVal.trim().length > 0) {
          const cleanKey = rawKey.trim();
          const cleanSessionId = sessionVal.trim();
          const parsedKey = parsePersistedSessionKey(cleanKey);
          if (parsedKey.chatId.length === 0) {
            continue;
          }

          this.chatSessions.set(cleanKey, cleanSessionId);
          this.sessionToChat.set(cleanSessionId, parsedKey.chatId);

          let resolvedAppId = parsedKey.appId;
          if (resolvedAppId.length === 0) {
            resolvedAppId = primaryAppId;
          }
          if (resolvedAppId.length > 0) {
            this.sessionToApp.set(cleanSessionId, resolvedAppId);
            this.chatToApp.set(parsedKey.chatId, resolvedAppId);
          }
        }
      }
    } catch (error: unknown) {
      this.logSafeError('读取飞书持久化会话映射失败，降级为空映射', error);
    }
  }

  /**
   * 原子落盘会话映射表（临时文件 + rename，防止断电或并发写残）。
   */
  private persistChatSessions(): void {
    const serializedObj: Record<string, string> = {};
    for (const [storageKey, sessionId] of this.chatSessions.entries()) {
      serializedObj[storageKey] = sessionId;
    }

    const dir = path.dirname(this.sessionStorePath);
    fs.mkdirSync(dir, { recursive: true });
    const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = `${this.sessionStorePath}.tmp.${suffix}`;

    try {
      fs.writeFileSync(tmpPath, JSON.stringify(serializedObj, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.sessionStorePath);
    } catch (error: unknown) {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
      this.logSafeError('保存飞书会话映射文件失败', error);
    }
  }

  /**
   * 从磁盘加载持久化的聊天归档桶元数据（`<dataDir>/channels/feishu/chat-buckets.json`），
   * 确保冷重启后对已知好友或群聊的主动发送仍落盘到正确归档目录。
   */
  private loadPersistedChatBuckets(): void {
    if (!fs.existsSync(this.chatBucketsStorePath)) return;

    try {
      const rawText = fs.readFileSync(this.chatBucketsStorePath, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      if (!checks.isRecord(parsed)) return;

      for (const [rawKey, rawVal] of Object.entries(parsed)) {
        if (checks.RESERVED_PROTO_KEYS.has(rawKey) || rawKey.trim().length === 0 || !checks.isRecord(rawVal)) {
          continue;
        }
        let senderOpenId = '';
        if (typeof rawVal.senderOpenId === 'string') {
          senderOpenId = rawVal.senderOpenId.trim();
        }
        let botId = '';
        if (typeof rawVal.botId === 'string') {
          botId = rawVal.botId.trim();
        }
        let chatType = '';
        if (typeof rawVal.chatType === 'string') {
          chatType = rawVal.chatType.trim().toLowerCase();
        }
        const isOwner = rawVal.isOwner === true;
        let updatedAt = 0;
        if (typeof rawVal.updatedAt === 'number' && Number.isFinite(rawVal.updatedAt)) {
          updatedAt = rawVal.updatedAt;
        }
        if (senderOpenId.length === 0 && chatType !== 'group') {
          continue;
        }
        const cleanKey = rawKey.trim();
        this.persistedChatBuckets.set(cleanKey, {
          senderOpenId,
          botId,
          chatType,
          isOwner,
          updatedAt,
        });
        const parsedKey = parsePersistedSessionKey(cleanKey);
        if (parsedKey.chatId.length > 0 && chatType.length > 0) {
          this.chatTypeByChat.set(parsedKey.chatId, chatType);
        }
      }
    } catch (error: unknown) {
      this.logSafeError('读取飞书持久化聊天归档桶映射失败，降级为空映射', error);
    }
  }

  /**
   * 记录并按需原子落盘 `(appId, chatId) -> (senderOpenId, botId, chatType, isOwner)` 元数据。
   * 仅当元数据较上次持久化记录发生变化时写盘，避免热路径额外磁盘 I/O。
   * @param input 聊天归档归属线索单对象入参（`#783`）。
   */
  private recordPersistedChatBucket(input: {
    readonly appId: string;           /** 所属飞书应用 ID */
    readonly chatId: string;          /** 目标飞书聊天 ID */
    readonly botId: string;           /** 绑定的目标前台机器人 ID */
    readonly senderOpenId: string;    /** 最近入站发送者飞书 open_id */
    readonly chatType: string;        /** 聊天场景类型（p2p / group） */
    readonly isOwner: boolean;        /** 是否命中老板身份 */
    readonly updatedAt: number;       /** 最近更新毫秒时间戳 */
  }): void {
    const cleanChatId = input.chatId.trim();
    if (cleanChatId.length === 0) return;

    const cleanChatType = input.chatType.trim().toLowerCase();
    const cleanSenderOpenId = input.senderOpenId.trim();
    if (cleanSenderOpenId.length === 0 && cleanChatType !== 'group') return;

    const bucketKey = buildAppChatKey(input.appId.trim(), cleanChatId);
    const prev = this.persistedChatBuckets.get(bucketKey);
    let storedSenderOpenId = cleanSenderOpenId;
    let storedIsOwner = input.isOwner;
    if (cleanChatType === 'group') {
      storedSenderOpenId = '';
      storedIsOwner = false;
    }
    const nextEntry = {
      senderOpenId: storedSenderOpenId,
      botId: input.botId.trim(),
      chatType: cleanChatType,
      isOwner: storedIsOwner,
      updatedAt: input.updatedAt,
    };
    if (
      prev !== undefined
      && prev.senderOpenId === nextEntry.senderOpenId
      && prev.botId === nextEntry.botId
      && prev.chatType === nextEntry.chatType
      && prev.isOwner === nextEntry.isOwner
    ) {
      return;
    }
    if (this.persistedChatBuckets.has(bucketKey)) {
      this.persistedChatBuckets.delete(bucketKey);
    }
    this.persistedChatBuckets.set(bucketKey, nextEntry);
    while (this.persistedChatBuckets.size > MAX_PERSISTED_CHAT_BUCKETS) {
      const oldestKey = this.persistedChatBuckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.persistedChatBuckets.delete(oldestKey);
    }
    this.persistChatBuckets();
  }

  /**
   * 原子落盘聊天归档桶映射表（临时文件 + rename，0o600 权限）。
   */
  private persistChatBuckets(): void {
    const serializedObj: Record<string, unknown> = {};
    for (const [storageKey, entry] of this.persistedChatBuckets.entries()) {
      serializedObj[storageKey] = entry;
    }

    const dir = path.dirname(this.chatBucketsStorePath);
    fs.mkdirSync(dir, { recursive: true });
    const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = `${this.chatBucketsStorePath}.tmp.${suffix}`;

    try {
      fs.writeFileSync(tmpPath, JSON.stringify(serializedObj, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.chatBucketsStorePath);
    } catch (error: unknown) {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
      this.logSafeError('保存飞书聊天归档桶映射文件失败', error);
    }
  }

  /**
   * 判断当前应用是否有权承接旧单应用遗留的裸 `chatId` 持久化映射（仅单应用或主应用可承接）。
   * @param appId 飞书应用 ID。
   * @returns 允许承接旧裸键返回 true。
   */
  private canAdoptLegacyBareKey(appId: string): boolean {
    if (this.appRuntimes.length <= 1) return true;

    return appId.length > 0 && appId === this.getPrimaryAppId();
  }

  /**
   * 获取指定 `(appId, chatId)` 对应的稳定前台会话 ID；支持承接旧单应用裸 `chatId` 键并自动升级落盘。
   * @param appId 飞书应用 ID。
   * @param chatId 飞书聊天 ID。
   * @returns 稳定前台 `sessionId`。
   */
  private getOrCreateChatSession(appId: string, chatId: string): string {
    const storageKey = buildAppChatKey(appId, chatId);
    const existing = this.chatSessions.get(storageKey);
    if (existing !== undefined && existing.length > 0) {
      this.sessionToChat.set(existing, chatId);
      if (appId.length > 0) {
        this.sessionToApp.set(existing, appId);
        this.chatToApp.set(chatId, appId);
      }
      return existing;
    }

    //M 兼容旧单应用已落盘的裸 chatId 键：首次命中时由主/唯一应用无缝迁移为 `${appId}::${chatId}`。
    if (appId.length > 0 && this.canAdoptLegacyBareKey(appId)) {
      const legacySessionId = this.chatSessions.get(chatId);
      if (legacySessionId !== undefined && legacySessionId.length > 0) {
        this.chatSessions.delete(chatId);
        this.chatSessions.set(storageKey, legacySessionId);
        this.sessionToChat.set(legacySessionId, chatId);
        this.sessionToApp.set(legacySessionId, appId);
        this.chatToApp.set(chatId, appId);
        this.persistChatSessions();
        return legacySessionId;
      }
    }

    const nextSessionId = createChatSessionId(storageKey);
    this.chatSessions.set(storageKey, nextSessionId);
    this.sessionToChat.set(nextSessionId, chatId);
    if (appId.length > 0) {
      this.sessionToApp.set(nextSessionId, appId);
      this.chatToApp.set(chatId, appId);
    }
    this.persistChatSessions();
    return nextSessionId;
  }

  /**
   * 为指定 `(appId, chatId)` 重开全新前台会话 ID（`/new` 指令专用），并立即持久化更新。
   * @param appId 飞书应用 ID。
   * @param chatId 飞书聊天 ID。
   * @returns 新创建的 `sessionId`。
   */
  private rotateChatSession(appId: string, chatId: string): string {
    const storageKey = buildAppChatKey(appId, chatId);
    const previousSessionId = this.chatSessions.get(storageKey);
    if (previousSessionId !== undefined && this.sessionToChat.get(previousSessionId) === chatId) {
      this.sessionToChat.delete(previousSessionId);
      this.sessionToApp.delete(previousSessionId);
    }

    if (appId.length > 0 && this.canAdoptLegacyBareKey(appId)) {
      const legacySessionId = this.chatSessions.get(chatId);
      if (legacySessionId !== undefined) {
        this.chatSessions.delete(chatId);
        if (this.sessionToChat.get(legacySessionId) === chatId) {
          this.sessionToChat.delete(legacySessionId);
          this.sessionToApp.delete(legacySessionId);
        }
      }
    }

    const freshSessionId = createChatSessionId(storageKey);
    this.chatSessions.set(storageKey, freshSessionId);
    this.sessionToChat.set(freshSessionId, chatId);
    if (appId.length > 0) {
      this.sessionToApp.set(freshSessionId, appId);
      this.chatToApp.set(chatId, appId);
    }
    this.persistChatSessions();
    return freshSessionId;
  }

  /**
   * 判断复合去重键是否在 TTL 有效期内已被处理过；若已过期则自动清理。
   * @param dedupKey 复合去重键（`${appId}::${messageId}`）。
   * @param nowMs 当前毫秒时间戳。
   * @returns 仍在去重窗口内返回 true。
   */
  private isMessageSeen(dedupKey: string, nowMs: number): boolean {
    const seenAt = this.seenMessageIds.get(dedupKey);
    if (seenAt === undefined) return false;

    if (nowMs - seenAt >= this.runtimeConfig.dedupTtlMs) {
      this.seenMessageIds.delete(dedupKey);
      return false;
    }
    sessionHelpers.touchLruEntry(this.seenMessageIds, dedupKey, seenAt);
    return true;
  }

  /**
   * 将复合去重键写入 TTL LRU 去重集合，并在超出容量上限时按最久未访问顺序淘汰。
   * @param dedupKey 复合去重键（`${appId}::${messageId}`）。
   * @param nowMs 写入毫秒时间戳。
   */
  private recordSeenMessage(dedupKey: string, nowMs: number): void {
    sessionHelpers.touchLruEntry(this.seenMessageIds, dedupKey, nowMs);
    while (this.seenMessageIds.size > this.runtimeConfig.dedupMaxEntries) {
      const oldestKey = this.seenMessageIds.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.seenMessageIds.delete(oldestKey);
    }
  }

  /**
   * 按 FIFO 插入顺序扫描并清理已超过 `dedupTtlMs` 的过期消息去重条目。
   * @param nowMs 当前毫秒时间戳。
   */
  private pruneExpiredSeenMessages(nowMs: number): void {
    const ttlMs = this.runtimeConfig.dedupTtlMs;
    for (const [dedupKey, seenAt] of this.seenMessageIds.entries()) {
      if (nowMs - seenAt < ttlMs) {
        continue;
      }
      this.seenMessageIds.delete(dedupKey);
    }
  }

  /**
   * 启动非阻塞周期性去重缓存清理定时器（调用 `.unref()` 确保不阻拦进程退出）。
   */
  private startDedupSweepTimer(): void {
    if (this.dedupSweepTimer !== undefined || this.disposed) return;

    const intervalMs = Math.min(Math.max(this.runtimeConfig.dedupTtlMs, MIN_DEDUP_SWEEP_MS), MAX_DEDUP_SWEEP_MS);
    this.dedupSweepTimer = setInterval(() => {
      if (this.disposed) return;

      this.pruneExpiredSeenMessages(Date.now());
    }, intervalMs);
    this.dedupSweepTimer.unref();
  }

  /**
   * 配置重载时按最新 `dedupTtlMs` 重建周期清理定时器。
   */
  private restartDedupSweepTimer(): void {
    if (this.dedupSweepTimer !== undefined) {
      clearInterval(this.dedupSweepTimer);
      this.dedupSweepTimer = undefined;
    }
    this.startDedupSweepTimer();
  }

  /**
   * 收集全部已配置应用的非空密钥（仅限内部脱敏替换器使用，严禁透传至外部响应或日志）。
   * @returns 去重后的应用密钥数组。
   */
  private getAllAppSecrets(): string[] {
    const secrets = new Set<string>();
    if (this.runtimeConfig.appSecret.length > 0) {
      secrets.add(this.runtimeConfig.appSecret);
    }
    for (const appRuntime of this.appRuntimes) {
      if (appRuntime.config.appSecret.length > 0) {
        secrets.add(appRuntime.config.appSecret);
      }
    }
    return Array.from(secrets);
  }

  /**
   * 构造经过 SEC-02 脱敏的安全异常实例（避免透传原始 Axios 请求体中的任何 appSecret）。
   * @param error 捕获的异常或文本。
   * @returns 脱敏后的 Error 实例。
   */
  private toSafeError(error: unknown): Error {
    return new Error(this.sanitizeErrorMessage(error));
  }

  /**
   * 对异常对象提取并脱敏可读错误信息（保证全部应用的 `appSecret` 绝不出现在返回值中）。
   * @param error 捕获的异常或文本。
   * @returns 脱敏后的错误字符串。
   */
  private sanitizeErrorMessage(error: unknown): string {
    let raw = String(error);
    if (error instanceof Error) {
      raw = error.message;
    }
    return transportMod.sanitizeSecretText(raw, this.getAllAppSecrets());
  }

  /**
   * 幂等向 `ctx.tools` 注册 `feishu_recall` 与 `feishu_send_file` 两个飞书出站工具。
   */
  private registerFeishuTools(): void {
    if (this.feishuToolsRegistered) return;

    const toolsSvc: Tools | undefined = this.ctx.get('tools');
    if (toolsSvc === undefined) return;

    this.feishuToolsRegistered = true;

    //M 1. feishu_recall：按 messageId 撤回机器人发出的飞书消息（仅受控安全/老板会话可用）。
    registerFeishuToolIfMissing({
      toolsSvc,
      toolSpec: {
        name: 'feishu_recall',
        description: '按飞书 messageId 撤回机器人此前发出的消息（仅受控主人或本机受控会话可用）。',
        parameters: {
          type: 'object',
          properties: {
            messageId: { type: 'string', description: '必填，待撤回的飞书消息 ID（如 om_xxx）' },
            chatId: { type: 'string', description: '可选目标飞书聊天 ID（省略时从当前会话自动反查）' },
          },
          required: ['messageId'],
          additionalProperties: false,
        },
        requiredParams: ['messageId'],
        sessionKinds: FEISHU_TOOL_SESSION_KINDS,
        /** 校验调用者安全权限并执行飞书消息撤回。 */
        run: async (args, session) => {
          const toolAuth = await this.assertSessionAuthorizedForFeishuTool(session);
          if (typeof args.messageId !== 'string' || args.messageId.trim().length === 0) {
            throw new Error('feishu_recall 要求非空字符串参数 messageId');
          }
          const target = await this.resolveTargetChatForSessionTool({
            session,
            explicitChatId: args.chatId,
            allowCrossChat: toolAuth.isBossAdmin,
          });
          const recalled = await this.recallMessage({
            appId: target.appId,
            chatId: target.chatId,
            sessionId: target.sessionId,
            messageId: args.messageId.trim(),
          });
          if (!recalled) {
            throw new Error(`撤回飞书消息失败或当前传输层不支持撤回：${args.messageId.trim()}`);
          }
          return JSON.stringify({
            ok: true,
            messageId: args.messageId.trim(),
            chatId: target.chatId,
          });
        },
      },
    });

    //M 2. feishu_send_file：严格经 SEC-01 老板/受控授权 + SEC-03 工作区/安全 dataDir 沙箱 + SEC-05 32MB 校验发送文件。
    registerFeishuToolIfMissing({
      toolsSvc,
      toolSpec: {
        name: 'feishu_send_file',
        description:
          '将当前授权工作区或安全数据目录内的本地文件上传并发送到飞书会话'
          + '（受 SEC-03 路径沙箱、SEC-05 32MB 上限与受控主人鉴权保护）。',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: '待发送文件的安全相对路径（相对于工作区根目录或允许的数据输出子目录，严禁 .. 与绝对路径）',
            },
            workspace: {
              type: 'string',
              description: '可选目标工作区名称（省略时优先使用当前会话绑定工作区，或传 dataDir 指定允许子目录）',
            },
            fileName: {
              type: 'string',
              description: '可选飞书聊天内展示文件名（默认使用安全基础文件名）',
            },
            chatId: {
              type: 'string',
              description: '可选目标飞书聊天 ID（省略时自动反查当前飞书会话绑定聊天）',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
        requiredParams: ['path'],
        sessionKinds: FEISHU_TOOL_SESSION_KINDS,
        /** 执行 SEC-01 + SEC-03 + SEC-05 三重安全校验后上传并发送文件至飞书会话。 */
        run: async (args, session) => {
          const toolAuth = await this.assertSessionAuthorizedForFeishuTool(session);
          const resolvedFile = await this.resolveSafeSendFilePath({
            session,
            rawPath: args.path,
            rawWorkspace: args.workspace,
            isBossAdmin: toolAuth.isBossAdmin,
          });
          const target = await this.resolveTargetChatForSessionTool({
            session,
            explicitChatId: args.chatId,
            allowCrossChat: toolAuth.isBossAdmin,
          });
          if (target.chatId.length === 0) {
            throw new Error('feishu_send_file 无法定位目标飞书聊天 chatId');
          }

          let rawDisplayName: string | undefined;
          if (typeof args.fileName === 'string' && args.fileName.trim().length > 0) {
            rawDisplayName = args.fileName.trim();
          }
          const safeFileName = buildSafeSendDisplayFileName(rawDisplayName, resolvedFile.realPath);
          const fileBuffer = fs.readFileSync(resolvedFile.realPath);
          if (fileBuffer.byteLength > security.MAX_REMOTE_MEDIA_BYTES) {
            throw new security.SecurityError(
              'SEC-05',
              413,
              `待发送文件超出 32MB 体积上限：${String(fileBuffer.byteLength)} bytes`,
            );
          }

          const sendResult = await this.sendFile({
            appId: target.appId,
            chatId: target.chatId,
            sessionId: target.sessionId,
            filePath: resolvedFile.realPath,
            fileName: safeFileName,
            buffer: fileBuffer,
          });
          this.appendProactiveChatTranscript({
            kind: 'send-file',
            appId: sendResult.appId ?? target.appId,
            chatId: sendResult.chatId,
            sessionId: target.sessionId,
            fileName: safeFileName,
          });
          return JSON.stringify({
            ok: true,
            appId: sendResult.appId,
            chatId: sendResult.chatId,
            messageId: sendResult.messageId,
            fileKey: sendResult.fileKey,
            msgType: sendResult.msgType,
            fileName: safeFileName,
            sizeBytes: fileBuffer.byteLength,
          });
        },
      },
    });
  }

  /**
   * 校验当前会话是否有权调用飞书出站敏感工具（`SEC-01` fail-closed：必须持有 `boss_admin` 或已认主飞书主人的正向身份证明，
   * 严禁未认证会话、Web `member` 成员会话、远端友机 `ses_peer_*` 会话或非主人飞书访客越权外发文件/撤回消息）。
   * @param session 当前运行中的会话实例。
   * @returns 核验通过后的权限标志（区分 `boss_admin` 与飞书主人会话）。
   */
  private async assertSessionAuthorizedForFeishuTool(
    session: Session,
  ): Promise<{ readonly isBossAdmin: boolean; readonly isFeishuOwner: boolean }> {
    const sid = session.row.id;
    if (sid.startsWith('ses_peer_')) {
      throw new security.SecurityError('SEC-01', 403, '远端友机隔离会话禁止调用飞书外发工具');
    }

    const turnPolicy = session.getMeta<unknown>('turnPolicy');
    if (checks.isRecord(turnPolicy) && turnPolicy.role === 'guest') {
      throw new security.SecurityError('SEC-01', 403, '访客策略会话禁止调用飞书外发工具');
    }

    const trackedOwner = this.sessionOwnerMap.get(sid);
    if (trackedOwner === false) {
      throw new security.SecurityError('SEC-01', 403, '仅受控主人（owner）身份会话允许调用飞书外发工具');
    }

    let isFeishuOwner = trackedOwner === true;

    //M 检查最近入站 user 消息的发送方标识：若源自 `feishu:<openId>` 必须核验是否命中老板身份名单。
    for (let idx = session.messages.length - 1; idx >= 0; idx -= 1) {
      const msg = session.messages[idx];
      if (msg.role !== 'user') {
        continue;
      }
      if (typeof msg.from === 'string' && msg.from.trim().toLowerCase().startsWith('feishu:')) {
        const openId = msg.from.slice('feishu:'.length).trim();
        if (!this.isKnownOwnerOpenId(openId)) {
          throw new security.SecurityError('SEC-01', 403, '非主人身份的飞书访客禁止调用飞书文件发送或撤回工具');
        }
        isFeishuOwner = true;
      }
      break;
    }

    let isBossAdmin = session.getMeta<string>('ownerRole') === 'boss_admin';
    if (!isBossAdmin && !isFeishuOwner) {
      const stored = await this.ctx.bots.getSession(sid);
      if (stored?.meta?.ownerRole === 'boss_admin') {
        isBossAdmin = true;
      }
      const originId = stored?.originSessionId ?? '';
      if (!isFeishuOwner && originId.length > 0 && this.sessionOwnerMap.get(originId) === true) {
        isFeishuOwner = true;
      }
    }

    if (!isBossAdmin && !isFeishuOwner) {
      throw new security.SecurityError('SEC-01', 403, '仅管理员（boss_admin）或已认主飞书主人会话允许调用飞书外发工具');
    }

    return { isBossAdmin, isFeishuOwner };
  }

  /**
   * 判断指定飞书 `open_id` 是否属于任一已配置应用的老板或已配对主人集合。
   * @param openId 飞书发送者 open_id。
   * @returns 属于老板或已认主主人返回 true。
   */
  private isKnownOwnerOpenId(openId: string): boolean {
    const cleanOpenId = openId.trim();
    if (cleanOpenId.length === 0) return false;
    if (this.pairedOwnerOpenIds.has(cleanOpenId)) return true;

    for (const runtime of this.appRuntimes) {
      if (runtime.ownerOpenIdSet.has(cleanOpenId)) return true;
    }
    return false;
  }

  /**
   * 解析工具执行关联的飞书会话 ID、应用 ID 与聊天 chatId（支持分叉会话回溯 originSessionId）。
   * @param input 会话实例与可选显式 chatId 参数。
   * @returns 归一化后的 `{ sessionId, chatId, appId }`。
   */
  private async resolveTargetChatForSessionTool(input: {
    readonly session: Session;            /** 当前会话实例 */
    readonly explicitChatId?: unknown;    /** 可选工具传入的显式 chatId */
    readonly allowCrossChat?: boolean;    /** 是否允许 boss_admin 跨当前会话指定目标 chatId */
  }): Promise<{ readonly sessionId: string; readonly chatId: string; readonly appId?: string }> {
    let resolvedSessionId = input.session.row.id;
    let chatId = this.sessionToChat.get(resolvedSessionId) ?? '';
    let appId = this.sessionToApp.get(resolvedSessionId);

    if (chatId.length === 0) {
      const stored = await this.ctx.bots.getSession(resolvedSessionId);
      const originId = stored?.originSessionId ?? '';
      if (originId.length > 0) {
        const originChat = this.sessionToChat.get(originId) ?? '';
        if (originChat.length > 0) {
          resolvedSessionId = originId;
          chatId = originChat;
          appId = this.sessionToApp.get(originId) ?? appId;
        }
      }
    }

    const boundChatId = chatId;
    if (input.explicitChatId !== undefined && input.explicitChatId !== null) {
      if (typeof input.explicitChatId !== 'string') {
        throw new Error('参数 chatId 必须为字符串');
      }
      const trimmedChat = input.explicitChatId.trim();
      if (trimmedChat.length > 0) {
        if (input.allowCrossChat !== true && (boundChatId.length === 0 || trimmedChat !== boundChatId)) {
          throw new security.SecurityError('SEC-01', 403, '非管理员会话禁止跨聊天指定目标 chatId');
        }
        chatId = trimmedChat;
      }
    }

    return {
      sessionId: resolvedSessionId,
      chatId,
      appId,
    };
  }

  /**
   * 依据 `SEC-03` 工作区/受控 `dataDir` 安全子目录沙箱与 `SEC-05` 32MB 体积上限解析待发送本地文件路径。
   * 严禁任何 `..`、绝对路径、盘符、符号链接逃逸，以及越权读取 `config.yaml` / `data/*.db` 等系统敏感文件；
   * 非 `boss_admin` 会话严格受 `ownerAllowedWorkspaces` 与当前会话绑定工作区约束，禁止访问 `dataDir` 分支。
   * @param input 当前会话、相对路径入参与可选工作区覆盖参数。
   * @returns 经 `realpathSync` 与 `SEC-05` 校验通过的真实文件绝对路径及字节大小。
   */
  private async resolveSafeSendFilePath(input: {
    readonly session?: Session;          /** 可选当前会话实例（工具调用时传入） */
    readonly sessionId?: string;         /** 可选会话 ID（HTTP 路由调用时用于反查绑定工作区） */
    readonly rawPath: unknown;           /** 待校验路径参数 */
    readonly rawWorkspace?: unknown;     /** 可选显式工作区名 */
    readonly isBossAdmin?: boolean;      /** 是否已核验为 boss_admin（仅管理员允许 dataDir 与跨工作区） */
  }): Promise<{ readonly realPath: string; readonly sizeBytes: number }> {
    if (typeof input.rawPath !== 'string') {
      throw new security.SecurityError('SEC-03', 400, '参数 path 必须为字符串');
    }
    const candidatePath = input.rawPath.trim();
    if (candidatePath.length === 0 || candidatePath.includes('\0')) {
      throw new security.SecurityError('SEC-03', 400, '文件路径不能为空或包含非法空字节');
    }
    if (checks.isAbsoluteOrDrivePath(candidatePath)) {
      throw new security.SecurityError('SEC-03', 403, `禁止传入绝对路径、反斜杠根路径或盘符：${candidatePath}`);
    }
    const segments = candidatePath.split(/[\\/]/u);
    if (segments.includes('..')) {
      throw new security.SecurityError('SEC-03', 403, `禁止路径穿越段 \`..\`：${candidatePath}`);
    }
    assertNotSensitiveSendPath(candidatePath);

    let explicitWorkspace: string | undefined;
    if (input.rawWorkspace !== undefined && input.rawWorkspace !== null) {
      if (typeof input.rawWorkspace !== 'string') {
        throw new security.SecurityError('SEC-03', 400, '参数 workspace 必须为字符串');
      }
      if (input.rawWorkspace.trim().length > 0) {
        explicitWorkspace = input.rawWorkspace.trim();
      }
    }

    const allowDataDir = input.isBossAdmin === true;
    let allowedWorkspaces: readonly string[] | undefined;
    if (input.session !== undefined) {
      allowedWorkspaces = this.ctx.bots.getSessionAllowedWorkspaces(input.session.row.id);
    }

    let sessionBoundWorkspace = 'default';
    const liveWs = input.session?.getMeta('workspace');
    if (typeof liveWs === 'string' && liveWs.trim().length > 0) {
      sessionBoundWorkspace = liveWs.trim();
    }
    const lookupSessionId = input.session?.row.id ?? input.sessionId?.trim() ?? '';
    if (sessionBoundWorkspace === 'default' && lookupSessionId.length > 0) {
      const storedSession = await this.ctx.bots.getSession(lookupSessionId);
      if (storedSession !== undefined && storedSession.workspace.trim().length > 0) {
        sessionBoundWorkspace = storedSession.workspace.trim();
      }
    }

    const assertWorkspaceAllowedForSession = (targetWorkspace: string): void => {
      if (allowDataDir || input.session === undefined) return;

      if (allowedWorkspaces !== undefined && allowedWorkspaces.length > 0) {
        if (!allowedWorkspaces.includes(targetWorkspace)) {
          throw new security.SecurityError('SEC-01', 403, `当前会话无权访问未授权工作区：${targetWorkspace}`);
        }
        return;
      }
      if (targetWorkspace !== sessionBoundWorkspace) {
        throw new security.SecurityError(
          'SEC-01',
          403,
          `非管理员会话仅允许访问当前绑定工作区（${sessionBoundWorkspace}），禁止跨区读取：${targetWorkspace}`,
        );
      }
    };

    const workspacesSvc = this.ctx.get('workspaces');
    let realTargetPath: string | undefined;

    //M 分支 1：显式请求 `dataDir` 沙箱仅允许 boss_admin 调用，且仍限安全输出/媒体子目录（严防 config.yaml 与 db 外泄）。
    if (explicitWorkspace === 'dataDir' || explicitWorkspace === '__dataDir__') {
      if (!allowDataDir) {
        throw new security.SecurityError('SEC-01', 403, '非管理员会话禁止通过 dataDir 外发系统数据目录文件');
      }
      realTargetPath = this.resolveSafeDataSubdirFilePath(candidatePath);
    }

    //M 分支 2：显式指定了已登记工作区，必须通过会话工作区边界校验后再执行 `SEC-03` 路径解析。
    if (realTargetPath === undefined && explicitWorkspace !== undefined && workspacesSvc !== undefined) {
      assertWorkspaceAllowedForSession(explicitWorkspace);
      const wsInfo = workspacesSvc.getWorkspace(explicitWorkspace);
      if (wsInfo === undefined) {
        throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${explicitWorkspace}`);
      }
      realTargetPath = security.resolveSafeWorkspacePath(wsInfo.root, candidatePath);
    }

    if (realTargetPath === undefined && explicitWorkspace === undefined) {
      const wsName = sessionBoundWorkspace;
      assertWorkspaceAllowedForSession(wsName);

      if (workspacesSvc !== undefined) {
        const wsInfo = workspacesSvc.getWorkspace(wsName) ?? workspacesSvc.getWorkspace('default');
        if (wsInfo !== undefined) {
          try {
            realTargetPath = security.resolveSafeWorkspacePath(wsInfo.root, candidatePath);
          } catch (wsErr: unknown) {
            //G 仅 boss_admin 允许在工作区未命中且前缀属于白名单运行目录时回落至安全 dataDir 子目录。
            if (allowDataDir && wsErr instanceof security.SecurityError && wsErr.statusCode === 404) {
              const firstSeg = segments[0]?.toLowerCase() ?? '';
              if (SAFE_FEISHU_SEND_DATA_SUBDIRS.has(firstSeg)) {
                realTargetPath = this.resolveSafeDataSubdirFilePath(candidatePath);
              }
            }
            if (realTargetPath === undefined) {
              throw wsErr;
            }
          }
        }
      }

      if (realTargetPath === undefined && allowDataDir) {
        realTargetPath = this.resolveSafeDataSubdirFilePath(candidatePath);
      }
    }

    if (realTargetPath === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未找到允许发送的沙箱内文件：${candidatePath}`);
    }
    assertNotSensitiveSendPath(path.basename(realTargetPath));

    const stat = fs.statSync(realTargetPath);
    if (!stat.isFile()) {
      throw new security.SecurityError('SEC-03', 403, `目标路径不是可发送的普通文件：${candidatePath}`);
    }
    if (stat.size === 0) {
      throw new Error(`待发送文件为空（0 字节）：${candidatePath}`);
    }
    if (stat.size > security.MAX_REMOTE_MEDIA_BYTES) {
      throw new security.SecurityError(
        'SEC-05',
        413,
        `待发送文件超出 32MB 体积上限：${String(stat.size)} bytes`,
      );
    }

    return {
      realPath: realTargetPath,
      sizeBytes: stat.size,
    };
  }

  /**
   * 仅限白名单运行时子目录（`sessions-md` / `channels` / `exports` / `tmp` / `output` / `media` / `workspace`）
   * 在 `<dataDir>` 内安全解析本地文件，彻底封死对 `config.yaml` 与 `data/*.db` 的读取外传（`SEC-03`）。
   * @param candidatePath 已通过基础防穿越检查的相对路径。
   * @returns 校验通过的真实文件绝对路径。
   */
  private resolveSafeDataSubdirFilePath(candidatePath: string): string {
    const segments = candidatePath.split(/[\\/]/u);
    const topSubdir = segments[0]?.trim() ?? '';
    if (!SAFE_FEISHU_SEND_DATA_SUBDIRS.has(topSubdir.toLowerCase())) {
      throw new security.SecurityError(
        'SEC-03',
        403,
        `禁止从受保护数据根目录路径外发文件：${candidatePath}`,
      );
    }
    const subRelPath = segments.slice(1).join('/');
    if (subRelPath.length === 0) {
      throw new security.SecurityError('SEC-03', 400, `请指定 ${topSubdir}/ 内的具体文件路径`);
    }

    const subRootAbs = this.ctx.resources.getRuntimeDir(topSubdir);
    return security.resolveSafeWorkspacePath(subRootAbs, subRelPath);
  }

  /**
   * 输出严格经 `SEC-02` 脱敏后的后台运行错误日志。
   * @param label 日志场景说明前缀。
   * @param error 捕获的异常或文本。
   */
  private logSafeError(label: string, error: unknown): void {
    const safeDetail = this.sanitizeErrorMessage(error);
    console.error(`[feishu] ${label}: ${safeDetail}`);
  }
}

/**
 * 挂载 JimuBots 飞书渠道单入口插件并提供 `ctx.feishu` 服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  new FeishuService(ctx, rawConfig);
}
