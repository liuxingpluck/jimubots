/**
 * 桌面端 / Web（`channel === 'http'`）统一每日 Markdown 对话日志记录器（`#394` / `#395`）：
 * 1. 将用户提问与助手 / Relay 协同回复追加至 `<dataDir>/channels/web/chats/<safeBotId>/<YYYY-MM-DD>.md`；
 * 2. 格式与飞书每日 Markdown 日志对齐，自动脱敏敏感凭证（SEC-02）并支持 `[图片] @<path>` 附件引用；
 * 3. 严格经 `security.resolveSafeWorkspacePath` 实施 SEC-03 目录越界防护，日志写入异常永不阻断主对话链路。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';

/** 单个机器人目录段最大字符长度上限。 */
const MAX_BOT_SEGMENT_LEN = 64;

/** 可选单条聊天附件日志摘要（兼容 `ChatAttachment` 与带落盘路径的 `RelayAttachmentRecord`）。 */
export interface WebChatLogAttachment {
  readonly kind?: string;          /** 附件类型（image / file 等） */
  readonly name?: string;          /** 原始或清洗后的文件名 */
  readonly localPath?: string;     /** 可选已落盘的物理路径 */
}

/** `appendWebChatLog` 单对象入参（`#783`）。 */
export interface AppendWebChatLogInput {
  readonly dataDir?: string;                                    /** 运行时数据根目录（`ctx.resources.root`） */
  readonly channel?: string;                                    /** 消息渠道标识（仅 `'http'` 落盘） */
  readonly botId: string;                                       /** 所属机器人 ID */
  readonly sessionId?: string;                                  /** 可选关联会话 ID */
  readonly role: 'user' | 'assistant' | 'relay';                /** 发言角色（用户 / 本地助手 / 外部协同） */
  readonly senderName?: string;                                 /** 可选发送方或助手展示名称 */
  readonly text: string;                                        /** 消息正文（自动执行 SEC-02 脱敏） */
  readonly attachments?: readonly WebChatLogAttachment[];       /** 可选附件列表（自动补记 `[图片] @<path>` 或文件名） */
  readonly timestampMs?: number;                                /** 可选毫秒时间戳（默认当前时间） */
}

/**
 * 从 Cordis 上下文中安全提取数据根目录 `ctx.resources.root`。
 * @param ctx Cordis 上下文或包含 `resources.root` 的对象。
 * @returns 非空绝对目录路径或 undefined。
 */
export function resolveWebChatDataDir(ctx: unknown): string | undefined {
  if (!checks.isRecord(ctx) || !checks.isRecord(ctx.resources)) return undefined;
  if (typeof ctx.resources.root !== 'string') return undefined;

  const trimmed = ctx.resources.root.trim();
  if (trimmed.length === 0) return undefined;

  return trimmed;
}

/**
 * 将机器人 ID 严格净化为单段安全目录名（禁止目录穿越、分隔符与保留原型键）。
 * @param rawBotId 原始机器人 ID。
 * @returns 安全非空单段目录名（兜底 `'default'`）。
 */
export function sanitizeWebChatBotSegment(rawBotId: string): string {
  const cleaned = rawBotId
    .trim()
    .replace(/\.{2,}/gu, '_')
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/gu, '_')
    .replace(/^[_.-]+/gu, '')
    .replace(/[_.-]+$/gu, '')
    .slice(0, MAX_BOT_SEGMENT_LEN);

  if (
    cleaned.length === 0
    || cleaned === '.'
    || cleaned === '..'
    || checks.RESERVED_PROTO_KEYS.has(cleaned)
  ) {
    return 'default';
  }
  return cleaned;
}

/**
 * 格式化本地日期与时间戳（与飞书每日 Markdown 日志格式完全对齐）。
 * @param nowMs 毫秒时间戳。
 * @returns `{ dateStr: 'YYYY-MM-DD', timeStr: 'HH:MM:SS' }`。
 */
function formatLocalDateStamp(nowMs: number): { readonly dateStr: string; readonly timeStr: string } {
  const dt = new Date(nowMs);
  const pad2 = (num: number): string => String(num).padStart(2, '0');
  const dateStr = `${String(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const timeStr = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
  return { dateStr, timeStr };
}

/**
 * 将附件物理路径格式化为 `@<path>`（含空白字符时加双引号）。
 * @param localPath 物理文件路径。
 * @returns `@<path>` 或 `@"<path>"`。
 */
function formatAttachmentPathMention(localPath: string): string {
  if (/\s/u.test(localPath)) return `@"${localPath}"`;

  return `@${localPath}`;
}

/**
 * 汇总并拼接尚未出现在正文中的附件引用行（支持 `[图片] @<path>` 与 `[文件] @<path>`）。
 * @param bodyText 已脱敏正文。
 * @param attachments 可选附件数组。
 * @returns 补充附件引用后的最终正文。
 */
function appendAttachmentLines(bodyText: string, attachments?: readonly WebChatLogAttachment[]): string {
  if (attachments === undefined || attachments.length === 0) return bodyText;

  const extraLines: string[] = [];
  for (const att of attachments) {
    let tag = '[文件]';
    if (att.kind === 'image') {
      tag = '[图片]';
    }
    const cleanPath = att.localPath?.trim() ?? '';
    if (cleanPath.length > 0) {
      if (!bodyText.includes(cleanPath)) {
        extraLines.push(`${tag} ${formatAttachmentPathMention(cleanPath)}`);
      }
      continue;
    }
    const cleanName = (att.name ?? '').replace(/[\r\n]+/gu, ' ').trim();
    if (cleanName.length > 0 && !bodyText.includes(cleanName)) {
      extraLines.push(`${tag} ${cleanName}`);
    }
  }
  if (extraLines.length === 0) return bodyText;
  if (bodyText.length === 0) return extraLines.join('\n');

  return `${bodyText}\n${extraLines.join('\n')}`;
}

/**
 * 根据角色与展示名生成统一 Markdown 标题栏发送者标签。
 * @param role 角色枚举。
 * @param senderName 可选展示名。
 * @param sessionId 可选会话 ID。
 * @returns 单行安全标题后缀。
 */
function buildSenderHeading(
  role: 'user' | 'assistant' | 'relay',
  senderName?: string,
  sessionId?: string,
): string {
  const cleanName = (senderName ?? '').replace(/[\r\n]+/gu, ' ').trim();
  let roleLabel = '用户';
  if (role === 'assistant') {
    roleLabel = '助手';
  }
  if (role === 'relay') {
    roleLabel = '协同回复';
  }
  let heading = roleLabel;
  if (cleanName.length > 0 && cleanName !== 'web-ui') {
    heading = `${roleLabel}（${cleanName}）`;
  }
  const cleanSid = (sessionId ?? '').replace(/[\r\n]+/gu, ' ').trim();
  if (cleanSid.length > 0) {
    heading = `${heading} · ${cleanSid}`;
  }
  return heading;
}

/**
 * 尽力将一条桌面端 / Web（`channel === 'http'`）对话消息追加至
 * `<dataDir>/channels/web/chats/<safeBotId>/<YYYY-MM-DD>.md`。
 * @param input 数据目录、渠道、机器人 ID、角色、正文、附件及时间戳入参。
 * @returns 实际写入的 Markdown 绝对路径；跳过或失败时返回 undefined。
 */
export function appendWebChatLog(input: AppendWebChatLogInput): string | undefined {
  if (input.channel !== undefined && input.channel !== 'http') return undefined;

  const dataDir = input.dataDir?.trim() ?? '';
  if (dataDir.length === 0) return undefined;

  const scrubbedText = security.maskInlineSecrets(input.text).replaceAll('\r\n', '\n').trim();
  const finalBody = appendAttachmentLines(scrubbedText, input.attachments).trim();
  if (finalBody.length === 0) return undefined;

  let ts = Date.now();
  if (typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs) && input.timestampMs > 0) {
    ts = input.timestampMs;
  }

  try {
    const chatsRoot = path.join(dataDir, 'channels', 'web', 'chats');
    const safeBotId = sanitizeWebChatBotSegment(input.botId);
    const botDirRaw = path.join(chatsRoot, safeBotId);
    fs.mkdirSync(botDirRaw, { recursive: true });

    //G SEC-03：经 resolveSafeWorkspacePath 核验目标机器人目录严格落在 channels/web/chats 沙箱内。
    const safeBotDir = security.resolveSafeWorkspacePath(chatsRoot, safeBotId);
    const { dateStr, timeStr } = formatLocalDateStamp(ts);
    const fileName = `${dateStr}.md`;
    const filePath = path.join(safeBotDir, fileName);
    if (path.dirname(filePath) !== safeBotDir) return undefined;

    if (fs.existsSync(filePath)) {
      security.resolveSafeWorkspacePath(chatsRoot, path.join(safeBotId, fileName));
    }

    const heading = buildSenderHeading(input.role, input.senderName, input.sessionId);
    const entry = `### [${timeStr}] ${heading}\n${finalBody}\n\n---\n\n`;
    fs.appendFileSync(filePath, entry, { encoding: 'utf8', mode: 0o600 });
    return filePath;
  } catch {
    return undefined;
  }
}
