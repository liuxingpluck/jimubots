/**
 * 飞书传输层与消息工具模块：
 * 1. 定义可注入的 `FeishuTransport` 抽象接口（供生产环境长连接与测试离线桩无缝切换）；
 * 2. 提供默认基于 `@larksuiteoapi/node-sdk`（`Client` + `WSClient` + `EventDispatcher`）的真实传输实现；
 * 3. 内置 `SEC-02` 密钥脱敏日志与报错清洗、`text`/`post` 富文本正文提取，以及 UTF-8 4000 字节安全分段器。
 */
import type * as lark from '@larksuiteoapi/node-sdk';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';

/** 飞书单条文本消息安全字节分段默认值（预留 JSON 包装余量，严格低于 4000 字节限制）。 */
export const FEISHU_DEFAULT_MAX_CHUNK_BYTES = 3800;

/** 飞书单条文本消息字节上限（4000 字节）。 */
export const FEISHU_HARD_MAX_BYTES = 4000;

/** 飞书 WebSocket 握手超时时间（毫秒）。 */
const WS_HANDSHAKE_TIMEOUT_MS = 20_000;

/** 匹配行内 Bearer 鉴权凭证文本的正则（SEC-02 脱敏用）。 */
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配裸露 `sk-*` API 密钥文本的正则（SEC-02 脱敏用）。 */
const SK_KEY_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 匹配行内敏感键值赋值文本的正则（SEC-02 脱敏用）。 */
const INLINE_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app_secret|appSecret|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|'
    + 'verification_token|verificationToken|encrypt_key|encryptKey|client_secret|clientSecret|'
    + 'password_scrypt|password_sha256|password|token|secret|authorization)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/** 飞书消息内单个 @ 提及条目结构。 */
export interface FeishuMentionItem {
  readonly key: string;    /** 消息正文中的占位符（如 `@_user_1`） */
  readonly id?: {
    readonly open_id?: string;     /** 被提及对象的 open_id */
    readonly user_id?: string;     /** 被提及对象的 user_id */
    readonly union_id?: string;    /** 被提及对象的 union_id */
  };                        /** 被提及对象标识集合 */
  readonly name: string;    /** 被提及对象的展示名称 */
}

/** 飞书 `im.message.receive_v1` 入站事件载荷结构。 */
export interface FeishuReceiveMessageEvent {
  readonly event_id?: string;    /** 飞书事件唯一 ID */
  readonly app_id?: string;      /** 飞书应用 ID */
  readonly sender: {
    readonly sender_id?: {
      readonly open_id?: string;     /** 发送者 open_id */
      readonly user_id?: string;     /** 发送者 user_id */
      readonly union_id?: string;    /** 发送者 union_id */
    };                                /** 发送者标识集合 */
    readonly sender_type?: string;    /** 发送者类型（`user` / `app` / `bot`） */
  };                             /** 消息发送者信息 */
  readonly message: {
    readonly message_id: string;                         /** 飞书消息唯一 ID */
    readonly root_id?: string;                           /** 话题根消息 ID */
    readonly parent_id?: string;                         /** 被引用父消息 ID */
    readonly chat_id: string;                            /** 聊天 ID（私聊或群聊） */
    readonly chat_type: string;                          /** 聊天类型（`p2p` / `group`） */
    readonly message_type: string;                       /** 飞书消息类型（`text` / `post` 等） */
    readonly content: string;                            /** 飞书消息正文 JSON 字符串 */
    readonly create_time?: string;                       /** 消息创建毫秒时间戳字符串 */
    readonly mentions?: readonly FeishuMentionItem[];    /** 可选群聊 @ 提及列表 */
  };                             /** 飞书消息主体对象 */
}

/** 飞书 `im.message.recalled_v1` 消息撤回事件载荷结构。 */
export interface FeishuMessageRecalledEvent {
  readonly event_id?: string;       /** 飞书事件唯一 ID */
  readonly app_id?: string;         /** 飞书应用 ID */
  readonly message_id?: string;     /** 被撤回的飞书消息 ID */
  readonly chat_id?: string;        /** 所属飞书聊天 ID */
  readonly recall_time?: string;    /** 撤回时间戳字符串 */
  readonly recall_type?: string;    /** 撤回类型（message_owner / group_owner 等） */
}

/** 飞书传输层连接状态变更通知结构。 */
export interface FeishuTransportStatus {
  readonly connected: boolean;    /** 当前长连接是否已就绪连通 */
  readonly error?: string;        /** 可选脱敏后的连接异常摘要 */
  readonly botOpenId?: string;    /** 可选探测到的机器人自身 open_id */
}

/** 飞书消息撤回事件处理回调函数签名。 */
export type FeishuRecalledCallback = (event: FeishuMessageRecalledEvent) => Promise<void> | void;

/** 飞书传输层启动入参（单对象入参 `#783`）。 */
export interface FeishuTransportStartInput {
  readonly appId: string;                                                       /** 飞书应用 ID */
  readonly appSecret: string;                                                   /** 飞书应用密钥（仅内存建连使用） */
  readonly domain?: string;                                                     /** 飞书平台域名（feishu / lark） */
  readonly onMessage: (event: FeishuReceiveMessageEvent) => Promise<void>;      /** 收到入站消息事件回调 */
  readonly onMessageRecalled?: FeishuRecalledCallback;                          /** 可选收到消息撤回事件回调 */
  readonly onStatusChange?: (status: FeishuTransportStatus) => void;            /** 可选连接状态变更回调 */
}

/** 飞书传输层上传并发送本地文件入参（单对象入参 `#783`）。 */
export interface FeishuTransportSendFileInput {
  readonly chatId: string;               /** 目标飞书聊天 ID */
  readonly filePath: string;             /** 已过安全校验的本地文件绝对路径 */
  readonly fileName: string;             /** 展示用安全文件名 */
  readonly buffer: Buffer;               /** 已读取的文件二进制内容（严格 <= 32MB） */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
  readonly uuid?: string;                /** 可选飞书请求幂等去重 UUID */
}

/** 飞书传输层发送文件回执结果。 */
export interface FeishuTransportSendFileResult {
  readonly messageId?: string;             /** 飞书开放平台返回的新消息 ID */
  readonly fileKey?: string;               /** 飞书开放平台返回的文件 file_key */
  readonly msgType: 'file' | 'image';      /** 实际发出的飞书消息类型 */
}

/** 飞书传输层发送文本消息入参（单对象入参 `#783`）。 */
export interface FeishuTransportSendInput {
  readonly chatId: string;               /** 目标飞书聊天 ID */
  readonly text: string;                 /** 单段待发送纯文本正文 */
  readonly replyToMessageId?: string;    /** 可选引用回复的原消息 ID */
  readonly uuid?: string;                /** 可选飞书请求幂等去重 UUID */
}

/** 飞书传输层发送消息回执结果。 */
export interface FeishuTransportSendResult {
  readonly messageId?: string;    /** 飞书开放平台返回的新消息 ID */
}

/** 飞书传输层添加表情回应入参（单对象入参 `#783`）。 */
export interface FeishuTransportAddReactionInput {
  readonly messageId: string;     /** 目标飞书消息 ID */
  readonly emojiType?: string;    /** 飞书表情类型（默认 `Typing`） */
}

/** 飞书传输层添加表情回应结果。 */
export interface FeishuTransportAddReactionResult {
  readonly reactionId?: string;    /** 飞书返回的表情回应唯一 ID */
}

/** 飞书传输层撤回表情回应入参（单对象入参 `#783`）。 */
export interface FeishuTransportDeleteReactionInput {
  readonly messageId: string;     /** 目标飞书消息 ID */
  readonly reactionId: string;    /** 待撤回的表情回应唯一 ID */
}

/** 飞书传输层撤回消息入参（单对象入参 `#783`）。 */
export interface FeishuTransportRecallMessageInput {
  readonly messageId: string;    /** 待撤回的飞书消息 ID */
}

/** 飞书传输层下载消息资源入参（单对象入参 `#783`）。 */
export interface FeishuTransportDownloadResourceInput {
  readonly messageId: string;                  /** 所属飞书消息 ID */
  readonly fileKey: string;                    /** 飞书图片 image_key 或文件 file_key */
  readonly resourceType: 'image' | 'file';     /** 飞书资源类型（`image` 或 `file`） */
}

/** 飞书传输层下载消息资源返回结果。 */
export interface FeishuTransportDownloadResourceResult {
  readonly buffer: Buffer;          /** 已下载的资源二进制缓冲（严格 <= 32MB） */
  readonly contentType?: string;    /** 可选响应 Content-Type 媒体类型 */
  readonly fileName?: string;       /** 可选响应头解析出的文件名 */
}

/** 飞书传输层查询单条或合并转发消息入参（单对象入参 `#783`）。 */
export interface FeishuTransportGetMessageInput {
  readonly messageId: string;    /** 待查询的飞书消息 ID */
}

/** 飞书查询消息接口返回的单条消息结构（兼容引用父消息与合并转发子消息）。 */
export interface FeishuFetchedMessageItem {
  readonly messageId: string;                              /** 飞书消息 ID */
  readonly parentId?: string;                              /** 可选父消息 ID */
  readonly upperMessageId?: string;                        /** 可选合并转发上层容器消息 ID */
  readonly msgType: string;                                /** 飞书消息类型（text/post/image/file 等） */
  readonly content: string;                                /** 原始消息正文 JSON 字符串 */
  readonly senderId?: string;                              /** 可选发送者标识 */
  readonly senderType?: string;                            /** 可选发送者类型 */
  readonly senderName?: string;                            /** 可选发送者显示名 */
  readonly mentions?: readonly FeishuMentionItem[];        /** 可选群聊 @ 提及清单 */
  readonly deleted?: boolean;                              /** 消息是否已被撤回删除 */
}

/** 飞书传输层查询消息返回结果。 */
export interface FeishuTransportGetMessageResult {
  readonly items: readonly FeishuFetchedMessageItem[];    /** 消息与子消息条目列表 */
}

/** 可注入的飞书传输层抽象契约（默认实现为 `LarkSdkTransport`，测试可注入离线桩）。 */
export interface FeishuTransport {
  start(input: FeishuTransportStartInput): Promise<void>;                                    /** 建立长连接并开始接收飞书事件 */
  sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult>;          /** 发送或回复单条飞书文本消息 */
  stop(): Promise<void> | void;                                                              /** 关闭长连接并释放所有资源 */
  sendFile?(input: FeishuTransportSendFileInput): Promise<FeishuTransportSendFileResult>;    /** 可选上传本地文件并发送 */
  /** 可选为指定消息添加表情回应（如 `Typing`）。 */
  addReaction?(input: FeishuTransportAddReactionInput): Promise<FeishuTransportAddReactionResult>;
  deleteReaction?(input: FeishuTransportDeleteReactionInput): Promise<void>;         /** 可选撤回指定消息表情回应 */
  recallMessage?(input: FeishuTransportRecallMessageInput): Promise<void>;           /** 可选撤回机器人飞书消息 */
  /** 可选下载飞书消息内的图片/文件/音频/视频二进制资源。 */
  downloadResource?(input: FeishuTransportDownloadResourceInput): Promise<FeishuTransportDownloadResourceResult>;
  /** 可选按 messageId 拉取原消息或合并转发子消息详情。 */
  getMessage?(input: FeishuTransportGetMessageInput): Promise<FeishuTransportGetMessageResult | undefined>;
}

/** 提取飞书消息正文的单对象入参（`#783`）。 */
export interface ExtractMessageTextInput {
  readonly messageType: string;                        /** 飞书消息类型（`text` / `post` 等） */
  readonly content: string;                            /** 飞书原始消息 JSON 字符串 */
  readonly mentions?: readonly FeishuMentionItem[];    /** 可选群聊 @ 提及清单 */
  readonly botOpenId?: string;                         /** 可选机器人自身 open_id（用于剔除对机器人的 @ 占位符） */
  readonly botName?: string;                           /** 可选机器人展示名称（辅助剥离多 @ 提及） */
}

/** 从飞书入站消息解析出的单个有序媒体引用结构。 */
export interface FeishuParsedMediaRef {
  readonly kind: 'image' | 'file' | 'audio' | 'video';    /** 媒体类型 */
  readonly fileKey: string;                               /** 飞书资源 Key（image_key 或 file_key） */
  readonly resourceType: 'image' | 'file';                /** 飞书 messageResource.get 参数类型 */
  readonly fileName?: string;                             /** 可选原始文件名 */
  readonly durationMs?: number;                           /** 可选音视频时长毫秒数 */
  readonly token: string;                                 /** 正文中的占位标记文本 */
}

/** 飞书消息正文与媒体引用全类型解析结果。 */
export interface ParsedFeishuMessageBody {
  readonly text: string;                                  /** 提取并纯化后的文本正文 */
  readonly mediaRefs: readonly FeishuParsedMediaRef[];    /** 按出现顺序排列的媒体引用列表 */
  readonly isMergeForward: boolean;                       /** 是否为合并转发消息 */
}

/** 按 UTF-8 字节长度分段文本的单对象入参（`#783`）。 */
export interface SplitTextByBytesInput {
  readonly text: string;         /** 待分段发送的原始文本 */
  readonly maxBytes?: number;    /** 单段最大 UTF-8 字节数（默认 3800，硬上限 4000） */
}

/** 飞书富文本（post）行内元素结构。 */
interface PostInlineElement {
  readonly tag?: string;           /** 元素类型标签（`text` / `a` / `at` / `img` / `media` / `emotion`） */
  readonly text?: string;          /** 文本内容 */
  readonly href?: string;          /** 超链接地址 */
  readonly user_id?: string;       /** @ 对象的用户 ID */
  readonly user_name?: string;     /** @ 对象的展示名 */
  readonly image_key?: string;     /** 内嵌图片 image_key */
  readonly file_key?: string;      /** 内嵌视频/媒体 file_key */
  readonly file_name?: string;     /** 内嵌媒体文件名 */
  readonly emoji_type?: string;    /** 表情类型标识 */
}

/** 飞书富文本（post）单语言段落结构。 */
interface PostLocaleBody {
  readonly title?: string;                  /** 富文本标题 */
  readonly content?: readonly unknown[];    /** 富文本段落二维数组 */
  readonly files?: readonly unknown[];      /** 富文本混排附带的顶层文件附件清单 */
}

/** 飞书富文本（post）顶层 `files` 数组单文件附件元素结构。 */
interface PostFileAttachmentItem {
  readonly file_key?: string;      /** 附件文件唯一 file_key */
  readonly file_name?: string;     /** 附件原始展示文件名 */
  readonly is_folder?: boolean;    /** 是否为文件夹（非单文件附件，跳过下载） */
}

/**
 * 对任意文本或异常摘要执行 SEC-02 脱敏，彻底清除显式传入密钥、Bearer 凭证与行内敏感键值对。
 * @param rawText 原始文本或错误描述。
 * @param extraSecrets 需要额外精确替换的敏感密钥数组（如 `appSecret`）。
 * @returns 脱敏后的安全文本。
 */
export function sanitizeSecretText(rawText: string, extraSecrets: readonly string[] = []): string {
  if (rawText.length === 0) return '';

  let sanitized = rawText;
  for (const secretValue of extraSecrets) {
    if (secretValue.length > 0) {
      sanitized = sanitized.replaceAll(secretValue, '***');
    }
  }
  sanitized = sanitized.replace(BEARER_TOKEN_RE, '$1 ***');
  sanitized = sanitized.replace(SK_KEY_RE, '***');
  sanitized = sanitized.replace(
    INLINE_SECRET_KV_RE,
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
      return `${prefix}***`;
    },
  );
  return sanitized;
}

/**
 * 从飞书 SDK 日志回调参数中提取简短纯文本摘要，丢弃可能包含 `app_secret` 或鉴权头的请求对象。
 * @param parts SDK 传入的任意日志参数列表。
 * @returns 截断后的安全文本摘要。
 */
function formatSdkLogParts(parts: readonly unknown[]): string {
  const collected: string[] = [];
  for (const part of parts) {
    if (part instanceof Error) {
      collected.push(part.message);
      continue;
    }
    if (typeof part === 'string') {
      collected.push(part);
      continue;
    }
    if (Array.isArray(part)) {
      const nested = formatSdkLogParts(part);
      if (nested.length > 0) {
        collected.push(nested);
      }
      continue;
    }
    if (typeof part === 'object' && part !== null) {
      const shaped = part as { message?: unknown; code?: unknown };
      if (typeof shaped.message === 'string' && shaped.message.length > 0) {
        if (typeof shaped.code === 'string' && shaped.code.length > 0) {
          collected.push(`${shaped.message} (${shaped.code})`);
          continue;
        }
        collected.push(shaped.message);
      }
    }
  }
  return collected.join(' ').slice(0, 300);
}

/**
 * 构建符合 SEC-02 脱敏要求的安全 SDK 日志适配器（严禁打印 Axios 请求体或请求头）。
 * @param getSecrets 返回当前活跃密钥列表的只读回调。
 * @returns 兼容 `@larksuiteoapi/node-sdk` 的 Logger 实例。
 */
function createSafeSdkLogger(getSecrets: () => readonly string[]): lark.Logger {
  const formatSafeLine = (parts: readonly unknown[]): string => {
    const rawLine = formatSdkLogParts(parts);
    return sanitizeSecretText(rawLine, getSecrets());
  };

  return {
    /** 记录脱敏后的 SDK 错误日志。 */
    error: (...parts: unknown[]): void => {
      const line = formatSafeLine(parts);
      if (line.length > 0) {
        console.error(`[feishu-sdk] ${line}`);
      }
    },
    /** 记录脱敏后的 SDK 警告日志。 */
    warn: (...parts: unknown[]): void => {
      const line = formatSafeLine(parts);
      if (line.length > 0) {
        console.warn(`[feishu-sdk] ${line}`);
      }
    },
    /** 静默忽略 info 级 SDK 冗余输出。 */
    info: (): void => undefined,
    /** 静默忽略 debug 级 SDK 调试输出。 */
    debug: (): void => undefined,
    /** 静默忽略 trace 级 SDK 追踪输出。 */
    trace: (): void => undefined,
  };
}

/**
 * 判断富文本 `at` 或 `mentions` 条目是否指向当前机器人自身（支持按 `open_id` 与机器人显示名匹配）。
 * @param input 待判定标识与机器人信息（单对象入参 `#783`）。
 * @returns 命中当前机器人返回 true。
 */
function isBotMentionTarget(input: {
  readonly mentionOpenId?: string;    /** 提及对象 open_id */
  readonly mentionName?: string;      /** 提及对象展示名 */
  readonly botOpenId?: string;        /** 机器人自身 open_id */
  readonly botName?: string;          /** 机器人展示名称 */
}): boolean {
  const cleanOpenId = input.mentionOpenId?.trim() ?? '';
  const cleanBotOpenId = input.botOpenId?.trim() ?? '';
  if (cleanBotOpenId.length > 0 && cleanOpenId.length > 0 && cleanOpenId === cleanBotOpenId) {
    return true;
  }

  const cleanName = input.mentionName?.trim() ?? '';
  const cleanBotName = input.botName?.trim() ?? '';
  if (cleanBotName.length > 0 && cleanName.length > 0) {
    return cleanName.toLowerCase() === cleanBotName.toLowerCase();
  }
  return false;
}

/** 单条飞书 `post` 富文本消息允许提取的最大媒体/文件附件数量硬上限（防 DoS 资源耗尽）。 */
export const MAX_FEISHU_POST_MEDIA_REFS = 16;

/**
 * 清洗飞书入站附件文件名（剥离目录穿越段、控制字符与换行/Unicode 行分隔符，并截断至 200 字符）。
 * @param rawName 原始文件名字段。
 * @returns 安全单行基础文件名或 undefined。
 */
export function sanitizeInboundFileName(rawName: unknown): string | undefined {
  if (typeof rawName !== 'string') return undefined;

  let stripped = '';
  for (let idx = 0; idx < rawName.length; idx += 1) {
    const code = rawName.charCodeAt(idx);
    if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      stripped += ' ';
      continue;
    }
    stripped += rawName[idx];
  }
  const noControls = stripped.trim();
  if (noControls.length === 0) return undefined;

  const segments = noControls
    .split(/[/\\]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.' && part !== '..');
  if (segments.length === 0) return undefined;

  const baseName = segments[segments.length - 1]
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 200);
  if (baseName.length === 0 || baseName === '.' || baseName === '..') return undefined;

  return baseName;
}

/**
 * 清洗飞书 `post` 附件文件名（委托 `sanitizeInboundFileName` 统一防目录穿越与换行注入）。
 * @param rawName 原始文件名字段。
 * @returns 安全单行文件名或 undefined。
 */
function sanitizePostFileName(rawName: unknown): string | undefined {
  return sanitizeInboundFileName(rawName);
}

/**
 * 判断候选多语言字段对象是否为合法的飞书 `post` 语言体（支持仅含 `files` 或 `title` 而无 `content`）。
 * @param candidate 候选字段值。
 * @returns 是语言体对象返回 true。
 */
function isPostLocaleCandidate(candidate: unknown): candidate is PostLocaleBody {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false;

  const rec = candidate as PostLocaleBody;
  if (Array.isArray(rec.content) || Array.isArray(rec.files)) return true;

  return typeof rec.title === 'string' && rec.title.trim().length > 0;
}

/**
 * 将飞书 `post` 富文本（支持直出结构 `{ title, content, files }`、`{ post: { ... } }` 或多语言包装 `{ zh_cn: { ... } }`）
 * 纯化为文本与受数量上限保护的媒体清单。
 * @param parsedContent 已解析的 JSON 对象。
 * @param botOpenId 可选机器人自身 open_id。
 * @param botName 可选机器人展示名。
 * @returns 纯化后的可读文本与有序媒体引用列表。
 */
function extractPostBodyAndMedia(
  parsedContent: Record<string, unknown>,
  botOpenId?: string,
  botName?: string,
): { readonly text: string; readonly mediaRefs: FeishuParsedMediaRef[] } {
  const mediaRefs: FeishuParsedMediaRef[] = [];
  let truncatedMedia = false;
  const pushMediaRef = (ref: FeishuParsedMediaRef): boolean => {
    if (mediaRefs.length >= MAX_FEISHU_POST_MEDIA_REFS) {
      truncatedMedia = true;
      return false;
    }
    mediaRefs.push(ref);
    return true;
  };

  let rootObj: Record<string, unknown> = parsedContent;
  if (
    !Array.isArray(parsedContent.content)
    && !Array.isArray(parsedContent.files)
    && typeof parsedContent.post === 'object'
    && parsedContent.post !== null
    && !Array.isArray(parsedContent.post)
  ) {
    rootObj = parsedContent.post as Record<string, unknown>;
  }

  let bodyObj: PostLocaleBody = rootObj;
  if (!Array.isArray(bodyObj.content)) {
    let pickedLocale: PostLocaleBody | undefined;
    if (isPostLocaleCandidate(rootObj.zh_cn)) {
      pickedLocale = rootObj.zh_cn;
    }
    if (pickedLocale === undefined && isPostLocaleCandidate(rootObj.en_us)) {
      pickedLocale = rootObj.en_us;
    }
    if (pickedLocale === undefined) {
      const fallbackLocale = Object.values(rootObj).find((entry) => isPostLocaleCandidate(entry));
      if (fallbackLocale !== undefined && isPostLocaleCandidate(fallbackLocale)) {
        pickedLocale = fallbackLocale;
      }
    }
    if (pickedLocale !== undefined) {
      bodyObj = pickedLocale;
    }
  }

  const lines: string[] = [];
  if (typeof bodyObj.title === 'string' && bodyObj.title.trim().length > 0) {
    lines.push(bodyObj.title.trim());
  }

  const paragraphs = bodyObj.content;
  if (Array.isArray(paragraphs)) {
    for (const paragraph of paragraphs) {
      if (!Array.isArray(paragraph)) {
        continue;
      }
      const chunks: string[] = [];
      for (const rawEl of paragraph) {
        if (typeof rawEl !== 'object' || rawEl === null) {
          continue;
        }
        const el = rawEl as PostInlineElement;
        if (el.tag === 'img') {
          let imageKey = '';
          if (typeof el.image_key === 'string') {
            imageKey = el.image_key.trim();
          }
          if (imageKey.length > 0) {
            pushMediaRef({
              kind: 'image',
              fileKey: imageKey,
              resourceType: 'image',
              token: '[图片]',
            });
          }
          chunks.push('[图片]');
          continue;
        }
        if (el.tag === 'media') {
          let fileKey = '';
          if (typeof el.file_key === 'string') {
            fileKey = el.file_key.trim();
          }
          let imageKey = '';
          if (typeof el.image_key === 'string') {
            imageKey = el.image_key.trim();
          }
          if (fileKey.length > 0) {
            const fileName = sanitizePostFileName(el.file_name);
            pushMediaRef({
              kind: 'video',
              fileKey,
              resourceType: 'file',
              fileName,
              token: '[视频]',
            });
            chunks.push('[视频]');
            continue;
          }
          if (imageKey.length > 0) {
            pushMediaRef({
              kind: 'image',
              fileKey: imageKey,
              resourceType: 'image',
              token: '[图片]',
            });
          }
          chunks.push('[图片]');
          continue;
        }
        if (el.tag === 'at') {
          const isBotAt = isBotMentionTarget({
            mentionOpenId: el.user_id,
            mentionName: el.user_name,
            botOpenId,
            botName,
          });
          if (isBotAt) {
            continue;
          }
          const mentionLabel = el.user_name || el.user_id || '';
          if (mentionLabel.length > 0) {
            if (mentionLabel.startsWith('@')) {
              chunks.push(mentionLabel);
              continue;
            }
            chunks.push(`@${mentionLabel}`);
          }
          continue;
        }
        if (el.tag === 'emotion') {
          if (typeof el.emoji_type === 'string' && el.emoji_type.length > 0) {
            chunks.push(`[${el.emoji_type}]`);
            continue;
          }
          chunks.push(el.text ?? '');
          continue;
        }
        chunks.push(el.text || el.href || '');
      }
      const lineText = chunks.join('').trim();
      if (lineText.length > 0) {
        lines.push(lineText);
      }
    }
  }
  if (!Array.isArray(paragraphs) && typeof parsedContent.text === 'string' && parsedContent.text.trim().length > 0) {
    lines.push(parsedContent.text.trim());
  }

  //M 兼容飞书文本+附件或纯附件混排（msg_type: "post"）：收集 bodyObj、顶层与所有语言体中的 files[]。
  const rawFileLists: Array<readonly unknown[]> = [];
  const seenListRefs = new Set<readonly unknown[]>();
  const addFileList = (candidate: unknown): void => {
    if (!Array.isArray(candidate) || seenListRefs.has(candidate)) return;

    seenListRefs.add(candidate);
    rawFileLists.push(candidate);
  };
  addFileList(bodyObj.files);
  addFileList(rootObj.files);
  addFileList(parsedContent.files);
  for (const val of Object.values(rootObj)) {
    if (isPostLocaleCandidate(val)) {
      addFileList(val.files);
    }
  }

  const seenFileKeys = new Set<string>(mediaRefs.map((ref) => ref.fileKey));
  for (const fileList of rawFileLists) {
    for (const rawFile of fileList) {
      if (typeof rawFile !== 'object' || rawFile === null) {
        continue;
      }
      const item = rawFile as PostFileAttachmentItem;
      if (item.is_folder === true || typeof item.file_key !== 'string') {
        continue;
      }
      const fileKey = item.file_key.trim();
      if (fileKey.length === 0 || seenFileKeys.has(fileKey)) {
        continue;
      }
      seenFileKeys.add(fileKey);
      const fileName = sanitizePostFileName(item.file_name);
      const accepted = pushMediaRef({
        kind: 'file',
        fileKey,
        resourceType: 'file',
        fileName,
        token: '[文件]',
      });
      if (!accepted) {
        continue;
      }
      if (fileName !== undefined) {
        lines.push(`[文件] ${fileName}`);
        continue;
      }
      lines.push('[文件]');
    }
  }
  if (truncatedMedia) {
    lines.push('[附件过多，已截断]');
  }
  return { text: lines.join('\n'), mediaRefs };
}

/**
 * 清理文本中的飞书群聊 `@_user_N` 与多 `@BotName` 占位符（若命中机器人则移除占位，其余保留可读昵称）。
 * 按占位符长度降序替换，防止 `@_user_1` 误切 `@_user_10`。
 * @param rawText 提取出的原始文本。
 * @param mentions 飞书消息附带的 `@` 提及列表。
 * @param botOpenId 机器人自身 open_id（可选）。
 * @param botName 机器人展示名称（可选）。
 * @returns 清理占位符后的文本。
 */
function stripFeishuMentionPlaceholders(
  rawText: string,
  mentions: readonly FeishuMentionItem[] | undefined,
  botOpenId: string | undefined,
  botName?: string,
): string {
  let cleaned = rawText;
  if (mentions !== undefined && mentions.length > 0) {
    const sortedMentions = [...mentions].sort((left, right) => {
      let leftLen = 0;
      if (typeof left.key === 'string') {
        leftLen = left.key.length;
      }
      let rightLen = 0;
      if (typeof right.key === 'string') {
        rightLen = right.key.length;
      }
      return rightLen - leftLen;
    });

    for (const mention of sortedMentions) {
      if (typeof mention.key !== 'string' || mention.key.length === 0) {
        continue;
      }
      const rawIdField: unknown = mention.id;
      let mentionOpenId = '';
      if (typeof rawIdField === 'string') {
        mentionOpenId = rawIdField.trim();
      }
      if (typeof rawIdField === 'object' && rawIdField !== null) {
        const openIdVal = (rawIdField as { open_id?: unknown }).open_id;
        if (typeof openIdVal === 'string') {
          mentionOpenId = openIdVal.trim();
        }
      }

      if (
        isBotMentionTarget({
          mentionOpenId,
          mentionName: mention.name,
          botOpenId,
          botName,
        })
      ) {
        cleaned = cleaned.replaceAll(mention.key, '');
        if (typeof mention.name === 'string' && mention.name.trim().length > 0) {
          cleaned = cleaned.replaceAll(`@${mention.name.trim()}`, '');
        }
        continue;
      }
      if (mention.key.startsWith('@_user_') && typeof mention.name === 'string' && mention.name.trim().length > 0) {
        cleaned = cleaned.replaceAll(mention.key, `@${mention.name.trim()}`);
      }
    }
  }

  const cleanBotName = botName?.trim() ?? '';
  if (cleanBotName.length > 0) {
    cleaned = cleaned.replaceAll(`@${cleanBotName}`, '');
  }
  return cleaned;
}

/**
 * 从秒/毫秒时长值计算整秒数（不足 1 秒按 1 秒计，非法或 0 返回 undefined）。
 * @param rawDuration 飞书载荷中的 duration 字段值。
 * @returns 时长毫秒数与整秒数（或 undefined）。
 */
function parseMediaDuration(rawDuration: unknown): { readonly durationMs?: number; readonly seconds?: number } {
  if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration <= 0) {
    return {};
  }
  const durationMs = Math.floor(rawDuration);
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  return { durationMs, seconds };
}

/**
 * 清洗飞书出站消息正文中的裸 Markdown 符号（`**粗体**`、`### ` 标题、代码块反引号与多余双反斜杠），
 * 确保在飞书纯文本客户端内呈现整洁排版且不破坏正常路径或链接。
 * @param rawText 待发送到飞书的原始文本。
 * @returns 清洗后的纯文本。
 */
export function sanitizeFeishuOutboundText(rawText: string): string {
  if (rawText.length === 0) return '';

  let cleaned = rawText.replace(/\*\*([^*\r\n]+?)\*\*/gu, '$1');
  cleaned = cleaned.replaceAll('**', '');
  cleaned = cleaned.replace(/^[ \t]*#{1,6}[ \t]+/gmu, '');
  cleaned = cleaned.replaceAll('###', '');
  cleaned = cleaned.replace(/^[ \t]*```[A-Za-z0-9_.-]*[ \t]*$/gmu, '');
  cleaned = cleaned.replace(/`([^`\r\n]+)`/gu, '$1');
  cleaned = cleaned.replaceAll('`', '');
  cleaned = cleaned.replace(/\\\\/gu, '\\');
  cleaned = cleaned.replace(/\n{3,}/gu, '\n\n');
  return cleaned.trim();
}

/**
 * 全类型解析飞书入站消息正文与有序媒体引用（支持 `text`、`post`、`image`、`file`、`audio`、`media`、`sticker`、`merge_forward`）。
 * @param input 消息类型、原始 JSON 正文、提及清单及机器人身份（单对象入参 `#783`）。
 * @returns 纯化后的正文、媒体引用清单及是否合并转发标识。
 */
export function parseFeishuMessageBody(input: ExtractMessageTextInput): ParsedFeishuMessageBody {
  const msgType = input.messageType.trim().toLowerCase();
  const rawContent = input.content;

  if (msgType === 'merge_forward') {
    return {
      text: '[合并转发消息]',
      mediaRefs: [],
      isMergeForward: true,
    };
  }

  if (rawContent.trim().length === 0) return { text: '', mediaRefs: [], isMergeForward: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    if (msgType === 'text') {
      const strippedRaw = stripFeishuMentionPlaceholders(rawContent, input.mentions, input.botOpenId, input.botName);
      return {
        text: strippedRaw.replace(/[ \t]+\n/gu, '\n').trim(),
        mediaRefs: [],
        isMergeForward: false,
      };
    }
    return { text: '', mediaRefs: [], isMergeForward: false };
  }

  if (typeof parsed !== 'object' || parsed === null) {
    if (typeof parsed === 'string' && msgType === 'text') {
      const strippedStr = stripFeishuMentionPlaceholders(parsed, input.mentions, input.botOpenId, input.botName);
      return {
        text: strippedStr.replace(/[ \t]+\n/gu, '\n').trim(),
        mediaRefs: [],
        isMergeForward: false,
      };
    }
    return { text: '', mediaRefs: [], isMergeForward: false };
  }

  const record = parsed as Record<string, unknown>;
  if (msgType === 'image') {
    const mediaRefs: FeishuParsedMediaRef[] = [];
    if (typeof record.image_key === 'string' && record.image_key.trim().length > 0) {
      mediaRefs.push({
        kind: 'image',
        fileKey: record.image_key.trim(),
        resourceType: 'image',
        token: '[图片]',
      });
    }
    return { text: '[图片]', mediaRefs, isMergeForward: false };
  }

  if (msgType === 'file') {
    const mediaRefs: FeishuParsedMediaRef[] = [];
    const fileName = sanitizeInboundFileName(record.file_name);
    if (typeof record.file_key === 'string' && record.file_key.trim().length > 0) {
      mediaRefs.push({
        kind: 'file',
        fileKey: record.file_key.trim(),
        resourceType: 'file',
        fileName,
        token: '[文件]',
      });
    }
    let text = '[文件]';
    if (fileName !== undefined) {
      text = `[文件] ${fileName}`;
    }
    return { text, mediaRefs, isMergeForward: false };
  }

  if (msgType === 'audio') {
    const { durationMs, seconds } = parseMediaDuration(record.duration);
    let token = '[语音]';
    if (seconds !== undefined) {
      token = `[语音 ${String(seconds)}s]`;
    }
    const mediaRefs: FeishuParsedMediaRef[] = [];
    if (typeof record.file_key === 'string' && record.file_key.trim().length > 0) {
      mediaRefs.push({
        kind: 'audio',
        fileKey: record.file_key.trim(),
        resourceType: 'file',
        durationMs,
        token,
      });
    }
    return { text: token, mediaRefs, isMergeForward: false };
  }

  if (msgType === 'media') {
    const { durationMs, seconds } = parseMediaDuration(record.duration);
    let token = '[视频]';
    if (seconds !== undefined) {
      token = `[视频 ${String(seconds)}s]`;
    }
    const fileName = sanitizeInboundFileName(record.file_name);
    const mediaRefs: FeishuParsedMediaRef[] = [];
    if (typeof record.file_key === 'string' && record.file_key.trim().length > 0) {
      mediaRefs.push({
        kind: 'video',
        fileKey: record.file_key.trim(),
        resourceType: 'file',
        fileName,
        durationMs,
        token,
      });
    }
    return { text: token, mediaRefs, isMergeForward: false };
  }

  if (msgType === 'sticker') return { text: '[表情包]', mediaRefs: [], isMergeForward: false };

  let extracted = '';
  let mediaRefs: FeishuParsedMediaRef[] = [];
  if (msgType === 'text' && typeof record.text === 'string') {
    extracted = record.text;
  }
  if (msgType === 'post') {
    const postParsed = extractPostBodyAndMedia(record, input.botOpenId, input.botName);
    extracted = postParsed.text;
    mediaRefs = postParsed.mediaRefs;
  }
  if (extracted.length === 0) return { text: '', mediaRefs, isMergeForward: false };

  const stripped = stripFeishuMentionPlaceholders(extracted, input.mentions, input.botOpenId, input.botName);
  const normalizedText = stripped
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/^[ \t]+/gmu, (spaces: string, offset: number, whole: string): string => {
      if (offset === 0 || whole[offset - 1] === '\n') return '';

      return spaces;
    })
    .trim();
  return {
    text: normalizedText,
    mediaRefs,
    isMergeForward: false,
  };
}

/**
 * 提取并纯化飞书入站消息正文（支持全消息类型及 `@_user_N` / `@BotName` 多重提及剥离）。
 * @param input 消息类型、原始 JSON 正文、提及清单与可选机器人身份（单对象入参 `#783`）。
 * @returns 清理首尾空白后的纯文本（若为不可识别空消息则返回空串）。
 */
export function extractFeishuMessageText(input: ExtractMessageTextInput): string {
  return parseFeishuMessageBody(input).text;
}

/**
 * 查找单段文本末尾合适的换行切分点（仅在段尾后半区存在换行时采用，兼顾阅读体验与字节上限）。
 * @param chunk 当前超限前累计的片段文本。
 * @returns 推荐截断下标（不含换行符本身）；未命中返回 -1。
 */
function findPreferredNewlineSplit(chunk: string): number {
  const lastNewline = chunk.lastIndexOf('\n');
  if (lastNewline <= 0) return -1;

  //M 仅当换行位于后半段时按行切分，避免产出极短碎片分段。
  if (lastNewline >= Math.floor(chunk.length / 2)) return lastNewline;

  return -1;
}

/**
 * 按 UTF-8 字节长度安全切分超长回复文本（严格遵守飞书 4000 字节上限，绝不劈断多字节中文或 Emoji）。
 * @param input 待切分文本与可选单段字节上限（单对象入参 `#783`）。
 * @returns 切分后的非空分段数组，每段严格满足 `Buffer.byteLength(chunk, 'utf8') <= maxBytes`。
 */
export function splitTextByUtf8Bytes(input: SplitTextByBytesInput): string[] {
  const text = input.text;
  if (text.length === 0) return [];

  let maxBytes = input.maxBytes ?? FEISHU_DEFAULT_MAX_CHUNK_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes < 4) {
    maxBytes = FEISHU_DEFAULT_MAX_CHUNK_BYTES;
  }
  maxBytes = Math.min(Math.floor(maxBytes), FEISHU_HARD_MAX_BYTES);

  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];

  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  //M 逐 Unicode 码点累加 UTF-8 字节数，确保代理对 Emoji 与多字节中文字符绝对不被截断乱码。
  for (const codePointChar of text) {
    const charBytes = Buffer.byteLength(codePointChar, 'utf8');
    if (currentBytes + charBytes > maxBytes && current.length > 0) {
      const newlineSplit = findPreferredNewlineSplit(current);
      if (newlineSplit > 0) {
        const head = current.slice(0, newlineSplit);
        const tail = current.slice(newlineSplit + 1);
        chunks.push(head);
        current = tail + codePointChar;
        currentBytes = Buffer.byteLength(current, 'utf8');
        continue;
      }
      chunks.push(current);
      current = codePointChar;
      currentBytes = charBytes;
      continue;
    }
    current += codePointChar;
    currentBytes += charBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * 构造已脱敏的 Error 实例（确保原始 Axios 异常中的 app_secret 不会通过 `.cause` 泄露）。
 * @param message 脱敏后的错误提示文案。
 * @returns 纯净 Error 实例。
 */
function toSanitizedError(message: string): Error {
  return new Error(message);
}

/** 飞书 `im.v1.file.create` 文件扩展名与上传类型枚举映射表。 */
const FEISHU_UPLOAD_FILE_TYPE_MAP = new Map<
  string,
  'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream'
>([
  ['.opus', 'opus'],
  ['.ogg', 'opus'],
  ['.mp4', 'mp4'],
  ['.pdf', 'pdf'],
  ['.doc', 'doc'],
  ['.docx', 'doc'],
  ['.xls', 'xls'],
  ['.xlsx', 'xls'],
  ['.ppt', 'ppt'],
  ['.pptx', 'ppt'],
]);

/**
 * 依据安全文件名扩展名推导飞书文件上传 `file_type` 枚举值（未命中一律归为 `'stream'`）。
 * @param fileName 文件名字符串。
 * @returns 飞书 `im.v1.file.create` 支持的 `file_type`。
 */
function resolveFeishuUploadFileType(
  fileName: string,
): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx < 0) return 'stream';

  const ext = fileName.slice(dotIdx).toLowerCase();
  return FEISHU_UPLOAD_FILE_TYPE_MAP.get(ext) ?? 'stream';
}

/**
 * 解析飞书开放平台域名枚举或自定义 HTTPS 域名字符串。
 * @param larkMod `@larksuiteoapi/node-sdk` 模块命名空间。
 * @param rawDomain 配置的域名标识。
 * @returns `@larksuiteoapi/node-sdk` 兼容的 Domain 值。
 */
function resolveLarkDomain(larkMod: typeof lark, rawDomain: string | undefined): lark.Domain | string {
  const clean = rawDomain?.trim().toLowerCase() ?? 'feishu';
  if (clean === 'lark') return larkMod.Domain.Lark;
  if (clean.length === 0 || clean === 'feishu') return larkMod.Domain.Feishu;

  return rawDomain?.trim() ?? larkMod.Domain.Feishu;
}

/**
 * 基于 `@larksuiteoapi/node-sdk` 的默认飞书长连接与消息收发传输层实现。
 * 强制使用 `SEC-02` 脱敏日志适配器，并在 `stop()` 时干净释放 `WSClient`。
 */
export class LarkSdkTransport implements FeishuTransport {
  private client: lark.Client | undefined;        /** 飞书 OpenAPI 客户端实例 */
  private wsClient: lark.WSClient | undefined;    /** 飞书 WebSocket 长连接客户端 */
  private activeSecret = '';                      /** 当前会话持有的应用密钥（仅内存脱敏过滤用） */

  /**
   * 构造默认飞书 SDK 传输层实例。
   */
  constructor() {
    //M 按需在 start() 时懒建 Client 与 WSClient，保证 enabled=false 时零网络与零对象分配。
  }

  /**
   * 初始化飞书 SDK 客户端、事件分发器并开启 `WSClient` 长连接。
   * @param input 飞书应用凭证、域名及事件回调参数（单对象入参 `#783`）。
   */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.stop();
    this.activeSecret = input.appSecret;
    //M 仅在真实启用建连时才懒加载 @larksuiteoapi/node-sdk，确保默认 enabled=false 零开销与秒级冷启动。
    const larkMod = await import('@larksuiteoapi/node-sdk');
    const safeLogger = createSafeSdkLogger(() => [this.activeSecret]);
    const domain = resolveLarkDomain(larkMod, input.domain);

    const client = new larkMod.Client({
      appId: input.appId,
      appSecret: input.appSecret,
      domain,
      loggerLevel: larkMod.LoggerLevel.warn,
      logger: safeLogger,
    });
    this.client = client;

    //M 订阅入站消息与撤回事件；其余已读/表情事件静默忽略避免刷屏警告。
    const dispatcher = new larkMod.EventDispatcher({
      loggerLevel: larkMod.LoggerLevel.warn,
      logger: safeLogger,
    }).register({
      /** 异步接收入站消息并立即向飞书返回 ACK，防止业务耗时触发飞书重推。 */
      'im.message.receive_v1': (data) => {
        void input.onMessage(data);
      },
      /** 异步响应会话内消息撤回事件，通知上层自动中止对应活跃生成与表情。 */
      'im.message.recalled_v1': (data) => {
        if (input.onMessageRecalled !== undefined) {
          void input.onMessageRecalled(data);
        }
      },
      /** 静默忽略消息已读事件。 */
      'im.message.message_read_v1': () => undefined,
      /** 静默忽略消息表情新增事件。 */
      'im.message.reaction.created_v1': () => undefined,
      /** 静默忽略消息表情移除事件。 */
      'im.message.reaction.deleted_v1': () => undefined,
      /** 静默忽略进入私聊事件。 */
      'im.chat.access_event.bot_p2p_chat_entered_v1': () => undefined,
    });

    const wsClient = new larkMod.WSClient({
      appId: input.appId,
      appSecret: input.appSecret,
      domain,
      loggerLevel: larkMod.LoggerLevel.warn,
      logger: safeLogger,
      handshakeTimeoutMs: WS_HANDSHAKE_TIMEOUT_MS,
      /** 长连接首次握手成功后上报已连通状态并异步探测自身 botOpenId。 */
      onReady: () => {
        input.onStatusChange?.({ connected: true });
        void this.probeBotOpenId(client, input.onStatusChange);
      },
      /** 长连接进入重连阶段时同步上报断线状态。 */
      onReconnecting: () => {
        input.onStatusChange?.({ connected: false });
      },
      /** 长连接重连成功后恢复已连通状态。 */
      onReconnected: () => {
        input.onStatusChange?.({ connected: true });
      },
      /** 长连接报错时脱敏后上报连接失败状态。 */
      onError: (err: Error) => {
        const safeErr = sanitizeSecretText(err.message, [this.activeSecret]);
        input.onStatusChange?.({ connected: false, error: safeErr });
      },
    });
    this.wsClient = wsClient;

    try {
      await wsClient.start({ eventDispatcher: dispatcher });
    } catch (error: unknown) {
      const errMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      input.onStatusChange?.({ connected: false, error: errMsg });
      throw toSanitizedError(`飞书长连接启动失败：${errMsg}`);
    }
  }

  /**
   * 通过飞书 OpenAPI 发送单段纯文本消息（自动清洗裸 Markdown，携带 `replyToMessageId` 时优先引用回复）。
   * @param input 聊天 ID、文本正文与可选引用消息 ID（单对象入参 `#783`）。
   * @returns 飞书返回的消息 ID 摘要。
   */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }

    let outboundText = sanitizeFeishuOutboundText(input.text);
    if (outboundText.length === 0) {
      outboundText = input.text.trim();
    }
    const bodyContent = JSON.stringify({ text: outboundText });
    const replyTarget = input.replyToMessageId?.trim() ?? '';
    if (replyTarget.length > 0) {
      try {
        const replyRes = await this.client.im.v1.message.reply({
          path: { message_id: replyTarget },
          data: {
            msg_type: 'text',
            content: bodyContent,
            uuid: input.uuid,
          },
        });
        if (typeof replyRes.code === 'number' && replyRes.code !== 0) {
          throw new Error(`code=${String(replyRes.code)} ${replyRes.msg ?? ''}`);
        }
        return { messageId: replyRes.data?.message_id };
      } catch (error: unknown) {
        const status = (error as { response?: { status?: number } } | null)?.response?.status ?? 0;
        const hasBusinessCode = error instanceof Error && error.message.startsWith('code=');
        //G 仅当服务端明确拒收回复（4xx 或业务错误码）时才回退群/私聊直发；网络超时不重发防双发。
        if (!hasBusinessCode && (status < 400 || status >= 500)) {
          const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
          throw toSanitizedError(`飞书回复消息失败：${safeMsg}`);
        }
      }
    }

    try {
      let receiveIdType: 'chat_id' | 'open_id' = 'chat_id';
      if (input.chatId.startsWith('ou_')) {
        receiveIdType = 'open_id';
      }
      const createRes = await this.client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: input.chatId,
          msg_type: 'text',
          content: bodyContent,
          uuid: input.uuid,
        },
      });
      if (typeof createRes.code === 'number' && createRes.code !== 0) {
        throw new Error(`飞书发送消息失败：code=${String(createRes.code)} ${createRes.msg ?? ''}`);
      }
      return { messageId: createRes.data?.message_id };
    } catch (error: unknown) {
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(safeMsg);
    }
  }

  /**
   * 上传本地文件（严格遵守 SEC-05 32MB 与非空检查）并通过飞书 `im.v1.file.create` + 消息接口发送到指定聊天。
   * @param input 聊天 ID、本地安全路径、文件名、二进制缓冲与可选引用 ID（单对象入参 `#783`）。
   * @returns 飞书返回的新消息 ID 与文件 file_key。
   */
  async sendFile(input: FeishuTransportSendFileInput): Promise<FeishuTransportSendFileResult> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }
    if (input.buffer.byteLength === 0) {
      throw new Error('飞书不允许上传 0 字节空文件');
    }
    if (input.buffer.byteLength > security.MAX_REMOTE_MEDIA_BYTES) {
      throw new security.SecurityError(
        'SEC-05',
        413,
        `飞书上传文件超出 32MB 体积上限：${String(input.buffer.byteLength)} bytes`,
      );
    }

    const fileType = resolveFeishuUploadFileType(input.fileName);
    try {
      const uploadRes = await this.client.im.v1.file.create({
        data: {
          file_type: fileType,
          file_name: input.fileName,
          file: input.buffer,
        },
      });
      const fileKey = uploadRes?.file_key?.trim() ?? '';
      if (fileKey.length === 0) {
        throw new Error('飞书文件上传未返回有效 file_key');
      }

      const contentJson = JSON.stringify({ file_key: fileKey });
      const replyTarget = input.replyToMessageId?.trim() ?? '';
      if (replyTarget.length > 0) {
        const replyRes = await this.client.im.v1.message.reply({
          path: { message_id: replyTarget },
          data: {
            msg_type: 'file',
            content: contentJson,
            uuid: input.uuid,
          },
        });
        if (typeof replyRes.code === 'number' && replyRes.code !== 0) {
          throw new Error(`code=${String(replyRes.code)} ${replyRes.msg ?? ''}`);
        }
        return {
          messageId: replyRes.data?.message_id,
          fileKey,
          msgType: 'file',
        };
      }

      let receiveIdType: 'chat_id' | 'open_id' = 'chat_id';
      if (input.chatId.startsWith('ou_')) {
        receiveIdType = 'open_id';
      }
      const createRes = await this.client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: input.chatId,
          msg_type: 'file',
          content: contentJson,
          uuid: input.uuid,
        },
      });
      if (typeof createRes.code === 'number' && createRes.code !== 0) {
        throw new Error(`code=${String(createRes.code)} ${createRes.msg ?? ''}`);
      }
      return {
        messageId: createRes.data?.message_id,
        fileKey,
        msgType: 'file',
      };
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(`飞书上传并发送文件失败：${safeMsg}`);
    }
  }

  /**
   * 为指定飞书消息添加表情回应（默认 `Typing` 敲键盘，供实时感知正在处理中）。
   * @param input 目标消息 ID 与可选表情类型（单对象入参 `#783`）。
   * @returns 飞书返回的表情回应 ID。
   */
  async addReaction(input: FeishuTransportAddReactionInput): Promise<FeishuTransportAddReactionResult> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }

    const emojiType = input.emojiType?.trim() || 'Typing';
    try {
      const res = await this.client.im.v1.messageReaction.create({
        path: { message_id: input.messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      if (typeof res.code === 'number' && res.code !== 0) {
        throw new Error(`code=${String(res.code)} ${res.msg ?? ''}`);
      }
      return { reactionId: res.data?.reaction_id };
    } catch (error: unknown) {
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(`飞书添加表情回应失败：${safeMsg}`);
    }
  }

  /**
   * 撤回指定飞书消息上已添加的表情回应。
   * @param input 目标消息 ID 与表情回应 ID（单对象入参 `#783`）。
   */
  async deleteReaction(input: FeishuTransportDeleteReactionInput): Promise<void> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }

    try {
      const res = await this.client.im.v1.messageReaction.delete({
        path: {
          message_id: input.messageId,
          reaction_id: input.reactionId,
        },
      });
      if (typeof res.code === 'number' && res.code !== 0) {
        throw new Error(`code=${String(res.code)} ${res.msg ?? ''}`);
      }
    } catch (error: unknown) {
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(`飞书撤回表情回应失败：${safeMsg}`);
    }
  }

  /**
   * 撤回机器人此前发出的指定飞书消息（常用于撤回 Relay 占位消息）。
   * @param input 待撤回消息 ID（单对象入参 `#783`）。
   */
  async recallMessage(input: FeishuTransportRecallMessageInput): Promise<void> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }

    try {
      const res = await this.client.im.v1.message.delete({
        path: { message_id: input.messageId },
      });
      if (typeof res.code === 'number' && res.code !== 0) {
        throw new Error(`code=${String(res.code)} ${res.msg ?? ''}`);
      }
    } catch (error: unknown) {
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(`飞书撤回消息失败：${safeMsg}`);
    }
  }

  /**
   * 按 `messageId` 拉取飞书消息详情（供 `parent_id` 引用回复上下文与 `merge_forward` 子消息展开）。
   * @param input 目标消息 ID（单对象入参 `#783`）。
   * @returns 归一化后的消息条目数组；未查得返回 undefined。
   */
  async getMessage(input: FeishuTransportGetMessageInput): Promise<FeishuTransportGetMessageResult | undefined> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }

    try {
      const res = await this.client.im.v1.message.get({
        path: { message_id: input.messageId },
        params: { user_id_type: 'open_id', with_sender_name: true },
      });
      if (typeof res.code === 'number' && res.code !== 0) {
        throw new Error(`code=${String(res.code)} ${res.msg ?? ''}`);
      }
      const rawItems = res.data?.items;
      if (!Array.isArray(rawItems) || rawItems.length === 0) return undefined;

      const items: FeishuFetchedMessageItem[] = [];
      for (const rawItem of rawItems) {
        const msgId = rawItem.message_id?.trim() ?? '';
        if (msgId.length === 0) {
          continue;
        }
        const mentions: FeishuMentionItem[] = [];
        if (Array.isArray(rawItem.mentions)) {
          for (const m of rawItem.mentions) {
            mentions.push({
              key: m.key,
              id: { open_id: m.id },
              name: m.name,
            });
          }
        }
        items.push({
          messageId: msgId,
          parentId: rawItem.parent_id,
          upperMessageId: rawItem.upper_message_id,
          msgType: rawItem.msg_type ?? 'text',
          content: rawItem.body?.content ?? '',
          senderId: rawItem.sender?.id,
          senderType: rawItem.sender?.sender_type,
          senderName: rawItem.sender?.sender_name,
          mentions,
          deleted: rawItem.deleted,
        });
      }
      return { items };
    } catch (error: unknown) {
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(`飞书拉取消息详情失败：${safeMsg}`);
    }
  }

  /**
   * 通过飞书 `im.v1.messageResource.get` 下载图片、文件、音频或视频二进制流（强制 32MB SEC-05 体积守卫）。
   * @param input 消息 ID、资源 Key 与资源类型（单对象入参 `#783`）。
   * @returns 完整二进制缓冲及可选 MIME/文件名头信息。
   */
  async downloadResource(input: FeishuTransportDownloadResourceInput): Promise<FeishuTransportDownloadResourceResult> {
    if (this.client === undefined) {
      throw new Error('飞书 SDK 客户端尚未初始化或已断开连接');
    }

    try {
      const res = await this.client.im.v1.messageResource.get({
        path: {
          message_id: input.messageId,
          file_key: input.fileKey,
        },
        params: { type: input.resourceType },
      });
      const headers = (res.headers ?? {}) as Record<string, unknown>;
      const rawContentLength = headers['content-length'];
      if (typeof rawContentLength === 'string' && /^\d+$/u.test(rawContentLength.trim())) {
        const declaredSize = Number(rawContentLength.trim());
        if (declaredSize > security.MAX_REMOTE_MEDIA_BYTES) {
          throw new security.SecurityError(
            'SEC-05',
            413,
            `飞书媒体资源超出 32MB 体积上限：${String(declaredSize)} bytes`,
          );
        }
      }

      const stream = res.getReadableStream();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const rawChunk of stream) {
        let bufChunk: Buffer = Buffer.alloc(0);
        if (Buffer.isBuffer(rawChunk)) {
          bufChunk = rawChunk;
        }
        if (!Buffer.isBuffer(rawChunk)) {
          bufChunk = Buffer.from(rawChunk as Uint8Array);
        }
        totalBytes += bufChunk.byteLength;
        if (totalBytes > security.MAX_REMOTE_MEDIA_BYTES) {
          stream.destroy();
          throw new security.SecurityError(
            'SEC-05',
            413,
            `飞书媒体资源流超出 32MB 体积上限（已读 ${String(totalBytes)} bytes）`,
          );
        }
        chunks.push(bufChunk);
      }

      let contentType: string | undefined;
      if (typeof headers['content-type'] === 'string' && headers['content-type'].trim().length > 0) {
        contentType = headers['content-type'].trim();
      }
      let fileName: string | undefined;
      const disposition = headers['content-disposition'];
      if (typeof disposition === 'string') {
        const utf8Match = /filename\*=UTF-8''([^;\r\n]+)/iu.exec(disposition);
        if (utf8Match?.[1] !== undefined) {
          try {
            fileName = decodeURIComponent(utf8Match[1].trim());
          } catch {
            fileName = utf8Match[1].trim();
          }
        }
        if (fileName === undefined) {
          const plainMatch = /filename=["']?([^"';\r\n]+)["']?/iu.exec(disposition);
          if (plainMatch?.[1] !== undefined) {
            fileName = plainMatch[1].trim();
          }
        }
      }

      return {
        buffer: Buffer.concat(chunks, totalBytes),
        contentType,
        fileName,
      };
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      const safeMsg = sanitizeSecretText(sessionHelpers.getErrorSummary(error), [this.activeSecret]);
      throw toSanitizedError(`飞书下载媒体资源失败：${safeMsg}`);
    }
  }

  /**
   * 优雅强关底层飞书 `WSClient` 并释放内存引用，确保插件卸载零句柄与定时器泄漏。
   */
  stop(): void {
    const currentWs = this.wsClient;
    this.wsClient = undefined;
    this.client = undefined;
    this.activeSecret = '';
    if (currentWs !== undefined) {
      try {
        currentWs.close({ force: true });
      } catch {
        //G 忽略重复关闭或尚未握手完成时的底层套接字清理异常。
      }
    }
  }

  /**
   * 异步探测机器人自身 `open_id`，用于在群聊场景下辅助拦截自身消息回环与清理 `@` 占位。
   * @param client 已初始化的飞书 OpenAPI 客户端。
   * @param onStatusChange 状态上报回调。
   */
  private async probeBotOpenId(
    client: lark.Client,
    onStatusChange: ((status: FeishuTransportStatus) => void) | undefined,
  ): Promise<void> {
    try {
      const botInfo = await client.request<{ code?: number; bot?: { open_id?: string } }>({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
      });
      const openId = botInfo?.bot?.open_id?.trim() ?? '';
      if (openId.length > 0) {
        onStatusChange?.({ connected: true, botOpenId: openId });
      }
    } catch {
      //G 探测自身 open_id 失败不影响正常消息收发（仍有 sender_type='app' 硬拦截自回环）。
    }
  }
}
