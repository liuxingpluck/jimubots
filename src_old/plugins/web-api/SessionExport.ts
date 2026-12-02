/**
 * 会话一键导出服务模块（归属 web-api 插件）：
 * - 提供纯函数 `formatSessionAsMarkdown` 渲染 Obsidian 兼容 Markdown（含防注入 YAML Frontmatter、
 *   SEC-02 敏感凭据脱敏与超长工具输出 `<details>` 折叠摘要）及 `formatSessionAsJson` 结构化导出；
 * - 严格复用 SEC-01 角色与会话归属隔离边界（匿名 401、guest/worker_relay 403、member 禁导出 peer_*
 *   及未授权工作区/他人会话），并输出严格防头注入的下载响应头。
 */
import * as channelHelpers from '../../utils/ChannelHelpers.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { SessionMeta } from '../../utils/SessionHelpers.ts';
import type { BotSessionKind } from '../agent-core/index.ts';

/** 支持的会话导出格式枚举。 */
export type SessionExportFormat = 'md' | 'json';

/** 可导出的单次工具调用摘要结构。 */
export interface ExportableToolCall {
  readonly id: string;                            /** 工具调用唯一 ID */
  readonly name: string;                          /** 目标工具名称 */
  readonly arguments: Record<string, unknown>;    /** 工具调用结构化参数 */
}

/** 传入会话导出的可选附件输入结构（兼容 ChatAttachment，仅提取安全元信息）。 */
export interface ExportableAttachmentInput {
  readonly id?: string;          /** 可选附件唯一标识 */
  readonly name?: string;        /** 附件原始文件名 */
  readonly mimeType?: string;    /** 附件 MIME 类型 */
  readonly size?: number;        /** 附件原始字节大小 */
  readonly kind?: string;        /** 附件类型（image / file） */
}

/** 导出结果中的脱敏安全附件摘要结构（严禁导出 base64 dataUrl 或原始正文预览）。 */
export interface ExportableAttachmentSummary {
  readonly id?: string;         /** 可选附件唯一标识 */
  readonly name: string;        /** 已脱敏的附件原始文件名 */
  readonly mimeType: string;    /** 附件 MIME 类型 */
  readonly size: number;        /** 附件原始字节大小 */
  readonly kind?: string;       /** 可选附件类型（image / file） */
}

/** 可导出的单条会话轨迹消息结构（兼容 user / assistant / system / toolResult）。 */
export interface ExportableSessionMessage {
  readonly role: string;                                          /** 消息角色标识 */
  readonly text: string;                                          /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ExportableToolCall[];             /** 可选助手发起的工具调用列表 */
  readonly toolCallId?: string;                                   /** 可选工具结果关联的调用 ID */
  readonly isError?: boolean;                                     /** 可选工具执行是否报错标志 */
  readonly timestamp?: number;                                    /** 可选消息写入毫秒时间戳 */
  readonly attachments?: readonly ExportableAttachmentInput[];    /** 可选消息附件列表（仅导出安全元信息摘要） */
}

/** 用于导出渲染的会话快照输入结构。 */
export interface ExportableSessionSnapshot {
  readonly id: string;                                         /** 会话唯一 ID */
  readonly title?: string;                                     /** 可选会话标题 */
  readonly botId: string;                                      /** 机器人配置 ID */
  readonly botName: string;                                    /** 机器人显示名 */
  readonly workspace: string;                                  /** 绑定工作区名称 */
  readonly model?: string;                                     /** 可选使用模型标识 */
  readonly state?: string;                                     /** 可选会话运行状态 */
  readonly kind?: string;                                      /** 可选会话类型 */
  readonly channel?: string;                                   /** 可选会话来源渠道 */
  readonly steps?: number;                                     /** 可选累计推理步数 */
  readonly reply?: string;                                     /** 可选最近一轮回复摘要 */
  readonly transcript: readonly ExportableSessionMessage[];    /** 完整消息轨迹列表 */
  readonly meta?: SessionMeta;                                 /** 可选扩展元数据 */
  readonly createdAt?: number;                                 /** 可选创建毫秒时间戳 */
  readonly updatedAt?: number;                                 /** 可选最近更新毫秒时间戳 */
}

/** `formatSessionAsMarkdown` 单对象入参（遵循 `#783` 规范）。 */
export interface FormatSessionMarkdownInput {
  readonly session: ExportableSessionSnapshot;    /** 待导出的会话完整快照 */
  readonly exportedAt?: string | number;          /** 可选导出时间（ISO 字符串或毫秒时间戳） */
}

/** `formatSessionAsJson` 单对象入参（遵循 `#783` 规范）。 */
export interface FormatSessionJsonInput {
  readonly session: ExportableSessionSnapshot;    /** 待导出的会话完整快照 */
  readonly exportedAt?: string | number;          /** 可选导出时间（ISO 字符串或毫秒时间戳） */
}

/** 构造导出响应头的单对象入参（遵循 `#783` 规范）。 */
export interface BuildExportHeadersInput {
  readonly sessionId: string;               /** 目标会话主键 ID */
  readonly format: SessionExportFormat;     /** 导出格式（md 或 json） */
}

/** 校验会话导出访问权限的单对象入参（遵循 `#783` 规范）。 */
export interface AssertSessionExportAccessInput {
  readonly auth: security.AuthContext;      /** 当前请求的 SEC-01 鉴权上下文 */
  readonly sessionId: string;               /** 目标会话主键 ID */
  readonly storedKind?: BotSessionKind;     /** 可选持久化记录会话类型 */
  readonly memKind?: string;                /** 可选内存会话类型 */
  readonly asyncKind?: BotSessionKind;      /** 可选异步受理记录会话类型 */
  readonly workspace?: string;              /** 可选目标会话所属工作区名称 */
  readonly sessionMeta?: SessionMeta;       /** 可选目标会话扩展元数据（用于归属校验） */
}

/** 解析 `?format=` 查询参数的结构化返回结果。 */
export type ParseExportFormatResult =
  | { readonly ok: true; readonly format: SessionExportFormat }
  | { readonly ok: false; readonly error: string };

/** 角色标识到中文 Markdown 二级标题名的映射表（遵循 JM003 禁 switch）。 */
const ROLE_HEADING_MAP: Readonly<Record<string, string>> = {
  user: '用户',          /** 用户输入轮次 */
  assistant: '助手',     /** 智能体助手回复轮次 */
  system: '系统',        /** 系统提示或系统消息轮次 */
};

/** 导出格式到响应 Content-Type 与文件扩展名的映射表（遵循 JM003 禁 switch）。 */
const EXPORT_FORMAT_META: Readonly<
  Record<SessionExportFormat, { readonly contentType: string; readonly ext: string }>
> = {
  md: {
    contentType: 'text/markdown; charset=utf-8',    /** Obsidian 兼容 Markdown 媒体类型 */
    ext: 'md',                                      /** Markdown 下载后缀 */
  },
  json: {
    contentType: 'application/json; charset=utf-8',    /** 结构化 JSON 媒体类型 */
    ext: 'json',                                       /** JSON 下载后缀 */
  },
};

/** 超长工具输出触发 `<details>` 折叠的字符数阈值。 */
const TOOL_OUTPUT_COLLAPSE_CHARS = 300;

/** 超长工具输出触发 `<details>` 折叠的行数阈值。 */
const TOOL_OUTPUT_COLLAPSE_LINES = 8;

/** 超长工具入参触发 `<details>` 折叠的字符数阈值。 */
const TOOL_ARGS_COLLAPSE_CHARS = 240;

/** 超长工具入参触发 `<details>` 折叠的行数阈值。 */
const TOOL_ARGS_COLLAPSE_LINES = 6;

/** 单次会话导出允许保留的最大消息条数（超出时保留最新 5000 条并注明截断）。 */
export const MAX_EXPORT_MESSAGES = 5000;

/** 递归脱敏允许的最大嵌套层级（防范畸形深嵌套结构导致栈溢出）。 */
const MAX_REDACT_DEPTH = 16;

/** 会话导出标题最大字符数。 */
const MAX_EXPORT_TITLE_CHARS = 80;

/** 导出文件名安全 ID 最大长度。 */
const MAX_EXPORT_FILENAME_ID_LEN = 64;

/** 匹配非安全 ASCII 文件名字符的正则（仅保留字母、数字、下划线与短横线）。 */
const UNSAFE_FILENAME_CHARS_RE = /[^A-Za-z0-9_-]+/gu;

/**
 * 校验并提取 `GET /api/sessions/:id/export` 的 `format` 查询参数（默认 `md`，仅支持 `md` / `json`）。
 * @param rawQuery Fastify 请求 query 对象。
 * @returns 解析成功的导出格式或可读 400 错误提示。
 */
export function parseSessionExportFormat(rawQuery: unknown): ParseExportFormatResult {
  if (!checks.isRecord(rawQuery)) return { ok: true, format: 'md' };

  const rawFormat = rawQuery.format;
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') {
    return { ok: true, format: 'md' };
  }
  if (typeof rawFormat !== 'string') return { ok: false, error: '非法的导出格式 format（仅支持 md 或 json）' };

  const normalized = rawFormat.trim().toLowerCase();
  if (normalized.length === 0 || normalized === 'md') return { ok: true, format: 'md' };
  if (normalized === 'json') return { ok: true, format: 'json' };

  return { ok: false, error: `不支持的导出格式 format：${rawFormat.trim()}（仅支持 md 或 json）` };
}

/**
 * 清洗会话 ID 供 `Content-Disposition` 文件名使用，严格剔除非 ASCII、控制符与路径分隔符以防头注入。
 * @param rawSessionId 原始会话主键 ID。
 * @returns 仅包含 `[A-Za-z0-9_-]` 且长度不超过 64 的安全文件名片段。
 */
export function sanitizeExportFilenameId(rawSessionId: string): string {
  const cleaned = rawSessionId
    .replace(UNSAFE_FILENAME_CHARS_RE, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_EXPORT_FILENAME_ID_LEN);
  if (cleaned.length === 0) return 'export';

  return cleaned;
}

/**
 * 将任意字符串按 YAML 1.2 双引号标量规范安全转义，彻底阻断换行注入、引号逃逸与控制字符注入。
 * @param rawValue 原始字段字符串。
 * @returns 带双引号的安全单行 YAML 标量字符串。
 */
export function escapeYamlDoubleQuoted(rawValue: string): string {
  let out = '';
  for (const ch of rawValue) {
    if (ch === '\\') {
      out += '\\\\';
      continue;
    }
    if (ch === '"') {
      out += '\\"';
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    const isCtrl = code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029;
    if (isCtrl) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += ch;
  }
  return `"${out}"`;
}

/**
 * 对待导出文本执行 SEC-02 敏感凭据脱敏并剥离空字节。
 * @param rawText 原始消息或工具文本。
 * @returns 脱敏后的安全文本。
 */
export function redactExportText(rawText: string): string {
  if (rawText.length === 0) return '';

  const withoutNull = rawText.replaceAll('\0', '');
  return security.maskInlineSecrets(withoutNull);
}

/**
 * 判断文本是否形如嵌套 JSON 对象或数组字符串（用于二次解析脱敏嵌套 JSON 凭据）。
 * @param text 待检字符串。
 * @returns 符合 `{...}` 或 `[...]` 边界返回 true。
 */
function looksLikeJsonContainer(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) return false;

  const isObj = trimmed.startsWith('{') && trimmed.endsWith('}');
  const isArr = trimmed.startsWith('[') && trimmed.endsWith(']');
  return isObj || isArr;
}

/**
 * 内部递归脱敏实现：先经 `maskSecretKeys` 按敏感键名脱敏，再遍历所有字符串执行行内及嵌套 JSON 脱敏。
 * @param value 任意 JSON 兼容值。
 * @param depth 当前递归深度。
 * @returns 脱敏后的深拷贝值。
 */
function redactExportValueDeep(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    if (depth < MAX_REDACT_DEPTH && looksLikeJsonContainer(value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed !== null && typeof parsed === 'object') {
          const nestedRedacted = redactExportValueDeep(security.maskSecretKeys(parsed), depth + 1);
          return redactExportText(JSON.stringify(nestedRedacted));
        }
      } catch {
        //M 非合法 JSON 字符串直接回落行内文本脱敏。
      }
    }
    return redactExportText(value);
  }
  if (depth >= MAX_REDACT_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => redactExportValueDeep(item, depth + 1));
  if (value === null || typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = redactExportValueDeep(entry, depth + 1);
  }
  return out;
}

/**
 * 递归脱敏导出结构化值：先经 `security.maskSecretKeys` 按敏感键整枝脱敏，再对所有嵌套字符串与嵌套 JSON 字符串执行行内凭据脱敏。
 * @param value 任意待导出结构化对象、数组或原始值。
 * @returns 已完全脱敏的深拷贝值。
 */
export function redactExportValue(value: unknown): unknown {
  return redactExportValueDeep(security.maskSecretKeys(value), 0);
}

/**
 * 将单条消息的原始附件列表清洗为安全元信息摘要（仅保留文件名、MIME、字节数与类型，绝不导出 base64 dataUrl 或正文预览）。
 * @param rawAttachments 原始消息附件数组。
 * @returns 脱敏后的安全附件摘要数组。
 */
function sanitizeExportAttachments(
  rawAttachments: readonly ExportableAttachmentInput[] | undefined,
): ExportableAttachmentSummary[] {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];

  const result: ExportableAttachmentSummary[] = [];
  for (const entry of rawAttachments) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    let cleanId: string | undefined;
    if (typeof entry.id === 'string' && entry.id.trim().length > 0) {
      cleanId = toSingleLineTitle(entry.id, 64);
    }
    let cleanName = '未命名附件';
    if (typeof entry.name === 'string' && entry.name.trim().length > 0) {
      cleanName = toSingleLineTitle(entry.name, 160) || '未命名附件';
    }
    let cleanMime = 'application/octet-stream';
    if (typeof entry.mimeType === 'string' && entry.mimeType.trim().length > 0) {
      cleanMime = toSingleLineTitle(entry.mimeType, 100) || 'application/octet-stream';
    }
    let cleanSize = 0;
    if (typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0) {
      cleanSize = Math.floor(entry.size);
    }
    let cleanKind: string | undefined;
    if (entry.kind === 'image' || entry.kind === 'file') {
      cleanKind = entry.kind;
    }
    result.push({
      ...(cleanId !== undefined && { id: cleanId }),
      name: cleanName,
      mimeType: cleanMime,
      size: cleanSize,
      ...(cleanKind !== undefined && { kind: cleanKind }),
    });
  }
  return result;
}

/**
 * 将可选时间戳规整为标准 UTC ISO-8601 字符串。
 * @param rawTime ISO 字符串或毫秒时间戳。
 * @param fallbackIso 缺省回退 ISO 字符串。
 * @returns 标准 ISO-8601 时间字符串。
 */
function normalizeIsoTimestamp(rawTime: string | number | undefined, fallbackIso: string): string {
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    const parsedDate = new Date(rawTime);
    if (!Number.isNaN(parsedDate.getTime())) return parsedDate.toISOString();
  }
  if (typeof rawTime === 'string' && rawTime.trim().length > 0) {
    const parsedDate = new Date(rawTime.trim());
    if (!Number.isNaN(parsedDate.getTime())) return parsedDate.toISOString();
  }
  return fallbackIso;
}

/**
 * 将文本规整为安全单行摘要并按 Unicode 码点截断。
 * @param rawText 原始文本。
 * @param maxChars 最大码点上限。
 * @returns 清洗脱敏后的单行文本。
 */
function toSingleLineTitle(rawText: string, maxChars: number): string {
  const redacted = redactExportText(rawText);
  const singleLine = redacted.replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const points = Array.from(singleLine);
  if (points.length <= maxChars) return singleLine;

  return `${points.slice(0, maxChars).join('')}…`;
}

/**
 * 为导出文档推导会话标题：优先显式 `title` / `meta.title`，其次首条用户消息，再次最新回复或会话 ID。
 * @param session 待导出的会话快照。
 * @returns 已脱敏的单行会话标题。
 */
export function deriveSessionExportTitle(session: ExportableSessionSnapshot): string {
  if (typeof session.title === 'string' && session.title.trim().length > 0) {
    const cleaned = toSingleLineTitle(session.title, MAX_EXPORT_TITLE_CHARS);
    if (cleaned.length > 0) return cleaned;
  }

  const metaTitle = session.meta?.title;
  if (typeof metaTitle === 'string' && metaTitle.trim().length > 0) {
    const cleaned = toSingleLineTitle(metaTitle, MAX_EXPORT_TITLE_CHARS);
    if (cleaned.length > 0) return cleaned;
  }

  for (const msg of session.transcript) {
    if (msg.role !== 'user') {
      continue;
    }
    const firstLine = msg.text.split(/\r?\n/u)[0] ?? '';
    const cleaned = toSingleLineTitle(firstLine, MAX_EXPORT_TITLE_CHARS);
    if (cleaned.length > 0) return cleaned;
  }

  if (typeof session.reply === 'string' && session.reply.trim().length > 0) {
    const firstReplyLine = session.reply.split(/\r?\n/u)[0] ?? '';
    const cleaned = toSingleLineTitle(firstReplyLine, MAX_EXPORT_TITLE_CHARS);
    if (cleaned.length > 0) return cleaned;
  }

  const fallbackId = toSingleLineTitle(session.id, MAX_EXPORT_TITLE_CHARS);
  if (fallbackId.length > 0) return fallbackId;

  return '未命名会话';
}

/**
 * 为任意正文构造不会被内容中反引号提前截断的安全 Markdown 围栏代码块。
 * @param content 代码块正文。
 * @param lang 围栏语言标记（如 `json` 或 `text`）。
 * @returns 完整 Markdown 代码块文本。
 */
function wrapSafeCodeFence(content: string, lang: string): string {
  let maxRun = 0;
  for (const hit of content.matchAll(/`+/gu)) {
    const runLen = hit[0].length;
    if (runLen > maxRun) {
      maxRun = runLen;
    }
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
}

/**
 * 清洗 `<summary>` 标题与行内代码标签文本，防止尖括号、换行或反引号破坏 HTML/Markdown 结构。
 * @param rawSummary 原始摘要文本。
 * @returns 安全的单行摘要文本。
 */
function sanitizeSummaryText(rawSummary: string): string {
  return redactExportText(rawSummary)
    .replace(/[\r\n]+/gu, ' ')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('`', "'")
    .trim();
}

/**
 * 统计字符串行数（按换行符切分）。
 * @param text 待统计文本。
 * @returns 行数。
 */
function countTextLines(text: string): number {
  if (text.length === 0) return 0;

  return text.split(/\r?\n/u).length;
}

/**
 * 将单次工具调用渲染为脱敏 Markdown 片段（先递归脱敏 arguments 再序列化，超长入参自动以 `<details>` 折叠）。
 * @param toolCall 工具调用对象。
 * @returns Markdown 片段文本。
 */
function renderToolCallMarkdown(toolCall: ExportableToolCall): string {
  const safeName = sanitizeSummaryText(toolCall.name || 'tool');
  const redactedArgs = redactExportValue(toolCall.arguments);
  const rawJson = JSON.stringify(redactedArgs, null, 2) ?? '{}';
  const redactedJson = redactExportText(rawJson);
  const lineCount = countTextLines(redactedJson);
  const fenced = wrapSafeCodeFence(redactedJson, 'json');

  if (redactedJson.length > TOOL_ARGS_COLLAPSE_CHARS || lineCount > TOOL_ARGS_COLLAPSE_LINES) {
    return [
      '<details>',
      `<summary>工具调用：${safeName}（入参共 ${String(redactedJson.length)} 字符，点击展开）</summary>`,
      '',
      fenced,
      '',
      '</details>',
    ].join('\n');
  }

  return `> **工具调用**：\`${safeName}\`\n\n${fenced}`;
}

/**
 * 将单条 `toolResult` 消息渲染为脱敏 Markdown 片段（超长输出以 `<details>` 折叠摘要）。
 * @param msg 工具结果消息条目。
 * @param toolNameByCallId 工具调用 ID 到名称的映射表。
 * @returns Markdown 片段文本。
 */
function renderToolResultMarkdown(
  msg: ExportableSessionMessage,
  toolNameByCallId: ReadonlyMap<string, string>,
): string {
  let toolLabel = '工具执行';
  if (msg.toolCallId !== undefined && msg.toolCallId.trim().length > 0) {
    const mappedName = toolNameByCallId.get(msg.toolCallId.trim());
    if (mappedName !== undefined && mappedName.trim().length > 0) {
      toolLabel = mappedName.trim();
    }
    if (mappedName === undefined) {
      toolLabel = msg.toolCallId.trim();
    }
  }
  const safeLabel = sanitizeSummaryText(toolLabel);
  let statusText = '成功';
  if (msg.isError === true) {
    statusText = '报错';
  }

  const redactedOutput = redactExportText(msg.text).trim();
  const displayOutput = redactedOutput || '（空输出）';
  const lineCount = countTextLines(displayOutput);
  const fenced = wrapSafeCodeFence(displayOutput, 'text');

  if (displayOutput.length > TOOL_OUTPUT_COLLAPSE_CHARS || lineCount > TOOL_OUTPUT_COLLAPSE_LINES) {
    return [
      '<details>',
      `<summary>工具输出：${safeLabel}（${statusText}，共 ${String(displayOutput.length)} 字符，点击展开）</summary>`,
      '',
      fenced,
      '',
      '</details>',
    ].join('\n');
  }

  return `> **工具输出**：\`${safeLabel}\`（${statusText}）\n\n${fenced}`;
}

/**
 * 将会话快照渲染为 Obsidian 兼容的规范 Markdown（纯函数，含安全 YAML Frontmatter、凭据脱敏与超长工具折叠）。
 * @param input 待导出会话快照与可选导出时间（`#783` 单对象入参）。
 * @returns 完整 UTF-8 Markdown 文档字符串。
 */
export function formatSessionAsMarkdown(input: FormatSessionMarkdownInput): string {
  const { session } = input;
  const fallbackIso = new Date().toISOString();
  const exportedAtIso = normalizeIsoTimestamp(input.exportedAt, fallbackIso);
  const safeSessionId = redactExportText(session.id.trim() || 'unknown');
  const safeTitle = deriveSessionExportTitle(session);
  const rawBotLabel = session.botName.trim() || session.botId.trim() || '助手';
  const safeBot = toSingleLineTitle(rawBotLabel, MAX_EXPORT_TITLE_CHARS);
  const safeWorkspace = toSingleLineTitle(session.workspace.trim() || 'default', MAX_EXPORT_TITLE_CHARS);

  const totalMessageCount = session.transcript.length;
  const isTruncated = totalMessageCount > MAX_EXPORT_MESSAGES;
  let effectiveTranscript = session.transcript;
  let omittedCount = 0;
  if (isTruncated) {
    effectiveTranscript = session.transcript.slice(-MAX_EXPORT_MESSAGES);
    omittedCount = totalMessageCount - MAX_EXPORT_MESSAGES;
  }
  const messageCount = effectiveTranscript.length;

  const frontmatterLines: string[] = [
    '---',
    `session_id: ${escapeYamlDoubleQuoted(safeSessionId)}`,
    `title: ${escapeYamlDoubleQuoted(safeTitle)}`,
    `bot: ${escapeYamlDoubleQuoted(safeBot)}`,
    `workspace: ${escapeYamlDoubleQuoted(safeWorkspace)}`,
    `exported_at: ${escapeYamlDoubleQuoted(exportedAtIso)}`,
    `message_count: ${String(messageCount)}`,
  ];
  if (isTruncated) {
    frontmatterLines.push('truncated: true');
    frontmatterLines.push(`total_message_count: ${String(totalMessageCount)}`);
    frontmatterLines.push(`omitted_messages: ${String(omittedCount)}`);
  }
  if (typeof session.model === 'string' && session.model.trim().length > 0) {
    const safeModel = toSingleLineTitle(session.model, MAX_EXPORT_TITLE_CHARS);
    frontmatterLines.push(`model: ${escapeYamlDoubleQuoted(safeModel)}`);
  }
  frontmatterLines.push('---');

  const sections: string[] = [
    frontmatterLines.join('\n'),
    `# ${safeTitle}`,
  ];

  if (isTruncated) {
    const truncateNotice =
      `> **提示**：该会话共 ${String(totalMessageCount)} 条消息，`
      + `超出单次导出上限（${String(MAX_EXPORT_MESSAGES)} 条），`
      + `已截断最早 ${String(omittedCount)} 条，仅保留最新 ${String(MAX_EXPORT_MESSAGES)} 条消息。`;
    sections.push(truncateNotice);
  }

  if (effectiveTranscript.length === 0) {
    sections.push('_该会话暂无对话消息记录。_');
    return `${sections.join('\n\n')}\n`;
  }

  const toolNameByCallId = new Map<string, string>();
  for (const entry of effectiveTranscript) {
    if (entry.toolCalls === undefined) {
      continue;
    }
    for (const callItem of entry.toolCalls) {
      if (callItem.id.trim().length > 0 && callItem.name.trim().length > 0) {
        toolNameByCallId.set(callItem.id.trim(), callItem.name.trim());
      }
    }
  }

  for (const entry of effectiveTranscript) {
    if (entry.role === 'toolResult') {
      sections.push(renderToolResultMarkdown(entry, toolNameByCallId));
      continue;
    }

    const roleHeading = ROLE_HEADING_MAP[entry.role] ?? '系统';
    const msgIso = normalizeIsoTimestamp(entry.timestamp, exportedAtIso);
    const turnBlocks: string[] = [`## ${roleHeading} · ${msgIso}`];

    const redactedBody = redactExportText(entry.text).trim();
    if (redactedBody.length > 0) {
      turnBlocks.push(redactedBody);
    }

    const safeAttachments = sanitizeExportAttachments(entry.attachments);
    if (safeAttachments.length > 0) {
      const attachmentLines = safeAttachments.map((att) => {
        const safeAttName = sanitizeSummaryText(att.name);
        const safeMime = sanitizeSummaryText(att.mimeType);
        return `- 附件：\`${safeAttName}\`（${safeMime}，${String(att.size)} 字节）`;
      });
      turnBlocks.push(attachmentLines.join('\n'));
    }

    if (entry.toolCalls !== undefined && entry.toolCalls.length > 0) {
      for (const callItem of entry.toolCalls) {
        turnBlocks.push(renderToolCallMarkdown(callItem));
      }
    }

    if (turnBlocks.length === 1) {
      turnBlocks.push('_（无正文内容）_');
    }
    sections.push(turnBlocks.join('\n\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

/**
 * 将会话快照脱敏并序列化为结构化 JSON 导出对象（供 `?format=json` 使用）。
 * @param input 待导出会话快照与可选导出时间（`#783` 单对象入参）。
 * @returns 已通过 SEC-02 递归与行内脱敏的 JSON 导出载荷。
 */
export function formatSessionAsJson(input: FormatSessionJsonInput): Record<string, unknown> {
  const { session } = input;
  const fallbackIso = new Date().toISOString();
  const exportedAtIso = normalizeIsoTimestamp(input.exportedAt, fallbackIso);
  const safeTitle = deriveSessionExportTitle(session);

  const totalMessageCount = session.transcript.length;
  const isTruncated = totalMessageCount > MAX_EXPORT_MESSAGES;
  let effectiveTranscript = session.transcript;
  let omittedCount = 0;
  if (isTruncated) {
    effectiveTranscript = session.transcript.slice(-MAX_EXPORT_MESSAGES);
    omittedCount = totalMessageCount - MAX_EXPORT_MESSAGES;
  }

  const sanitizedTranscript = effectiveTranscript.map((entry) => {
    const sanitizedCalls = entry.toolCalls?.map((callItem) => ({
      id: redactExportText(callItem.id),
      name: redactExportText(callItem.name),
      arguments: redactExportValue(callItem.arguments),
    }));
    const safeAttachments = sanitizeExportAttachments(entry.attachments);
    return {
      role: redactExportText(entry.role),
      text: redactExportText(entry.text),
      ...(safeAttachments.length > 0 && { attachments: safeAttachments }),
      ...(sanitizedCalls !== undefined && { toolCalls: sanitizedCalls }),
      ...(entry.toolCallId !== undefined && { toolCallId: redactExportText(entry.toolCallId) }),
      ...(entry.isError !== undefined && { isError: entry.isError }),
      ...(entry.timestamp !== undefined && { timestamp: entry.timestamp }),
    };
  });

  return {
    ok: true,
    exportedAt: exportedAtIso,
    session: {
      id: redactExportText(session.id),
      title: safeTitle,
      botId: redactExportText(session.botId),
      botName: redactExportText(session.botName),
      workspace: redactExportText(session.workspace),
      model: redactExportText(session.model ?? ''),
      state: redactExportText(session.state ?? 'idle'),
      kind: redactExportText(session.kind ?? 'front'),
      channel: redactExportText(session.channel ?? 'http'),
      steps: session.steps ?? 0,
      reply: redactExportText(session.reply ?? ''),
      messageCount: sanitizedTranscript.length,
      ...(isTruncated && {
        truncated: true,
        totalMessageCount,
        omittedMessageCount: omittedCount,
      }),
      transcript: sanitizedTranscript,
      meta: redactExportValue(session.meta ?? {}),
      createdAt: session.createdAt ?? 0,
      updatedAt: session.updatedAt ?? 0,
    },
  };
}

/**
 * 构造 `GET /api/sessions/:id/export` 的安全下载响应头（防头注入 + 私有禁缓存）。
 * @param input 会话 ID 与导出格式（`#783` 单对象入参）。
 * @returns 标准 HTTP 响应头字典。
 */
export function buildSessionExportHeaders(input: BuildExportHeadersInput): Readonly<Record<string, string>> {
  const safeId = sanitizeExportFilenameId(input.sessionId);
  const meta = EXPORT_FORMAT_META[input.format];
  return {
    'content-type': meta.contentType,
    'content-disposition': `attachment; filename="session-${safeId}.${meta.ext}"`,
    'cache-control': 'private, no-store',
    vary: 'Authorization, X-Jimu-Token',
    'x-content-type-options': 'nosniff',
  };
}

/**
 * 从会话扩展元数据中读取可选的非空字符串归属字段。
 * @param meta 会话元数据对象。
 * @param keys 候选字段名列表。
 * @returns 第一个非空字符串值或 undefined。
 */
function readMetaOwnerString(meta: SessionMeta | undefined, keys: readonly string[]): string | undefined {
  if (meta === undefined) return undefined;

  for (const key of keys) {
    if (!Object.hasOwn(meta, key)) {
      continue;
    }
    const val = meta[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

/** 校验会话通用访问权限的单对象入参（遵循 `#783` 规范，供全部会话族路由复用）。 */
export interface AssertSessionAccessInput extends AssertSessionExportAccessInput {
  readonly requireExplicitOwner?: boolean;    /** 为 true 时要求 member 必须具备显式匹配的 ownerUserId（如导出接口） */
}

/** 校验工作区白名单访问权限的单对象入参（遵循 `#783` 规范）。 */
export interface AssertWorkspaceAccessInput {
  readonly auth: security.AuthContext;    /** 当前请求的 SEC-01 鉴权上下文 */
  readonly workspace: string;             /** 目标工作区名称 */
}

/**
 * 校验当前鉴权上下文是否有权访问指定工作区（SEC-01 Fail-Closed）：
 * - `boss_admin` 全权放行；`worker_relay` 一律拒绝（403）；
 * - `member` / `guest` 若配置了非空 `allowedWorkspaces`，目标工作区必须非空且严格命中白名单。
 * @param input 鉴权上下文与目标工作区名称（`#783` 单对象入参）。
 */
export function assertWorkspaceAllowedForAuth(input: AssertWorkspaceAccessInput): void {
  security.requireVerified(input.auth);
  if (input.auth.role === 'boss_admin') return;

  if (input.auth.role !== 'member' && input.auth.role !== 'guest') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问工作区资源');
  }

  const allowedWs = input.auth.allowedWorkspaces;
  if (allowedWs !== undefined && allowedWs.length > 0) {
    const targetWs = input.workspace.trim();
    if (targetWs.length === 0 || !allowedWs.includes(targetWs)) {
      throw new security.SecurityError('SEC-01', 403, `当前账号无权访问未授权工作区：${targetWs || '(未指定)'}`);
    }
  }
}

/**
 * 统一校验当前请求对目标会话的读写与操作权限（P0-1 Fail-Closed 多租户隔离）：
 * - `boss_admin` 全权放行；`worker_relay` 一律拒绝（403）；
 * - `guest` / `peer_*` 访客隔离会话仅允许 `boss_admin` 访问；
 * - `guest` 登录角色仅允许访问 `ownerUserId === auth.userId` 且工作区受权之本人会话；
 * - `member` 角色禁止访问 `ownerRole === 'boss_admin'`、他人归属会话及未授权工作区会话。
 * @param input 鉴权上下文、会话 ID、会话类型、工作区与元数据（`#783` 单对象入参）。
 */
export function assertSessionAccessAllowed(input: AssertSessionAccessInput): void {
  security.requireVerified(input.auth);

  if (input.auth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问会话资源');
  }

  const trimmedId = input.sessionId.trim();
  const isGuestOrPeer =
    input.storedKind === 'guest'
    || input.memKind === 'guest'
    || input.asyncKind === 'guest'
    || trimmedId.startsWith('peer_')
    || channelHelpers.isPeerSessionId(trimmedId);
  if (isGuestOrPeer) {
    security.requireBossAdmin(input.auth);
    return;
  }

  if (input.auth.role === 'boss_admin') return;

  if (input.auth.role !== 'member' && input.auth.role !== 'guest') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问会话资源');
  }

  const ownerRole = readMetaOwnerString(input.sessionMeta, ['ownerRole']);
  if (ownerRole === 'boss_admin') {
    throw new security.SecurityError('SEC-01', 403, '当前账号无权访问管理员会话');
  }

  let authUserId = '';
  if (typeof input.auth.userId === 'string') {
    authUserId = input.auth.userId.trim();
  }
  const ownerUserId = readMetaOwnerString(input.sessionMeta, ['ownerUserId']);
  const mustMatchExplicitOwner = input.auth.role === 'guest' || input.requireExplicitOwner === true;
  if (mustMatchExplicitOwner) {
    if (authUserId.length === 0 || ownerUserId === undefined || ownerUserId !== authUserId) {
      throw new security.SecurityError('SEC-01', 403, '当前账号仅可访问本人归属的会话');
    }
  }
  if (!mustMatchExplicitOwner && ownerUserId !== undefined) {
    if (authUserId.length === 0 || ownerUserId !== authUserId) {
      throw new security.SecurityError('SEC-01', 403, '当前成员无权访问其他用户的会话');
    }
  }

  const ownerUsername = readMetaOwnerString(input.sessionMeta, ['ownerUsername']);
  let authUsername = '';
  if (typeof input.auth.username === 'string') {
    authUsername = input.auth.username.trim();
  }
  if (ownerUsername !== undefined && authUsername.length > 0 && ownerUsername !== authUsername) {
    throw new security.SecurityError('SEC-01', 403, '当前账号无权访问其他用户的会话');
  }

  assertWorkspaceAllowedForAuth({
    auth: input.auth,
    workspace: input.workspace ?? '',
  });
}

/**
 * 以布尔形式判断当前请求是否有权查看目标会话（供 `GET /api/sessions` 列表过滤复用，严格 Fail-Closed）。
 * @param input 鉴权上下文、会话 ID、会话类型、工作区与元数据（`#783` 单对象入参）。
 * @returns 可见返回 true，不可见返回 false。
 */
export function isSessionVisibleToAuth(input: AssertSessionAccessInput): boolean {
  try {
    assertSessionAccessAllowed(input);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验当前请求对目标会话的导出权限（严格复用 SEC-01 角色、guest/peer_* 及 member Fail-Closed 归属与工作区边界）。
 * @param input 鉴权上下文、会话 ID、会话类型、所属工作区与元数据（`#783` 单对象入参）。
 */
export function assertSessionExportAllowed(input: AssertSessionExportAccessInput): void {
  security.requireVerified(input.auth);

  if (input.auth.role === 'guest' || input.auth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权导出会话记录');
  }

  assertSessionAccessAllowed({
    ...input,
    requireExplicitOwner: true,
  });
}
