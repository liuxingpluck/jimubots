/**
 * Bots 行内全链路调试追踪模块（归属 `agent-core/bots` L1 层）：
 * 负责调试鉴权校验、`#调试` / `#trace` 标签解析、敏感密钥脱敏以及纯文本调试追踪附录格式化。
 */
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as checks from '../../../utils/Checks.ts';
import * as security from '../../../utils/Security.ts';
import type { TurnPolicy } from '../TurnPolicy.ts';
import type { MessageChannel, ParsedTraceDebugTag, ToolExecutionRecord } from './Types.ts';

/** 行内全链路调试追踪附录最多列出的轨迹事件条数上限。 */
export const MAX_DEBUG_TRACE_EVENTS = 30;

/** 行内调试追踪单条入参或事件摘要的最大字符数上限。 */
const MAX_DEBUG_SUMMARY_LEN = 180;

/** 行内调试追踪标签前置边界（句首、空白、标点或紧接中文汉字，剔除 ASCII 括号/方括号以防误伤代码与 Markdown 链接）。 */
const INLINE_TRACE_DEBUG_BEFORE = '(?:^|(?<=[\\s,;:，；：。！？!?（）【】\\u4e00-\\u9fff]))';

/** 行内调试追踪标签后置边界（句尾、空白、标点或紧接中文汉字，剔除 ASCII 括号/方括号以防误伤代码与 Markdown 链接）。 */
const INLINE_TRACE_DEBUG_AFTER = '(?=$|[\\s,;:，；：。！？!?（）【】\\u4e00-\\u9fff])';

/** 按 Markdown 围栏代码块、行内代码与 URL 分段切分的捕获正则（代码段与 URL 原样跳过，绝不误伤）。 */
const MARKDOWN_CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`]*`|\b(?:https?|ftp|wss?):\/\/[^\s<>()[\]"'`]+)/giu;

/** 检测用户输入是否携带行内调试追踪标签的正则（无全局状态污染，支持前后缀与大小写）。 */
const INLINE_TRACE_DEBUG_TEST_RE = new RegExp(
  `${INLINE_TRACE_DEBUG_BEFORE}#(?:调试追踪|调试|追踪|trace|debug)${INLINE_TRACE_DEBUG_AFTER}`,
  'iu',
);

/** 剥离用户输入中全部行内调试追踪标签的全局正则（保留换行结构与中文标点）。 */
const INLINE_TRACE_DEBUG_STRIP_RE = new RegExp(
  `[ \\t]*${INLINE_TRACE_DEBUG_BEFORE}#(?:调试追踪|调试|追踪|trace|debug)${INLINE_TRACE_DEBUG_AFTER}[ \\t]*`,
  'giu',
);

/** 调试追踪文本内联 Bearer 令牌脱敏正则。 */
export const DEBUG_BEARER_SECRET_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 调试追踪文本内联键值对敏感凭证脱敏正则。 */
export const DEBUG_KV_SECRET_RE = new RegExp(
  '(["\']?(?:password_scrypt|password_sha256|password|passwd|passphrase|api_key|apikey|api_keys|'
    + 'app_secret|access_token|refresh_token|verification_token|encrypt_key|client_secret|private_key|'
    + 'secret|token|authorization)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/** 调试纯文本脱敏统一占位符（不含 `*` 避免与裸 Markdown 粗体清理规则冲突）。 */
export const DEBUG_REDACTED_TOKEN = '[REDACTED]';

/** 从可选 trace 服务补充本轮关键四关口派发事件的白名单。 */
export const DEBUG_DISPATCH_EVENT_NAMES = new Set([
  'session/before-model',
  'session/after-model',
  'session/before-tool',
  'session/after-tool',
]);

/** 单条本轮调试追踪捕获到的实时事件记录。 */
export interface CapturedDebugTraceEvent {
  readonly timestamp: number;    /** 事件捕获毫秒时间戳 */
  readonly eventName: string;    /** 事件名称 */
  readonly summary: string;      /** 已脱敏的关键字段摘要 */
}

/** 调试模式下在关口一捕获的本轮真实运行配置快照。 */
export interface TurnDebugRuntimeSnapshot {
  readonly model: string;            /** 实际送往模型的标识 */
  readonly thinkingLabel: string;    /** 生效思考强度标签 */
  readonly workspace: string;        /** 当前活跃工作区名 */
  readonly systemMd5: string;        /** 系统提示词 12 位 MD5 指纹 */
}

/** 组装纯文本全链路调试追踪块的单对象入参（`#783`）。 */
export interface FormatDebugTraceBlockInput {
  readonly channel: MessageChannel;                              /** 入站消息渠道标识 */
  readonly sender: string;                                       /** 入站消息发送方标识 */
  readonly sessionId: string;                                    /** 当前会话 ID */
  readonly botName: string;                                      /** 当前机器人显示名称 */
  readonly botId: string;                                        /** 当前机器人配置 ID */
  readonly model: string;                                        /** 本轮实际模型标识 */
  readonly thinkingLabel: string;                                /** 本轮生效思考强度 */
  readonly workspace: string;                                    /** 本轮活跃工作区名 */
  readonly systemMd5: string;                                    /** 系统词 12 位 MD5 指纹 */
  readonly toolRecords: readonly ToolExecutionRecord[];          /** 本轮工具调用明细列表 */
  readonly traceEvents: readonly CapturedDebugTraceEvent[];      /** 本轮捕获的轨迹事件列表 */
  readonly omittedEventCount: number;                            /** 超出展示上限被省略的事件条数 */
  readonly status: string;                                       /** 本轮结束状态 */
  readonly turnSteps: number;                                    /** 本轮推理步数 */
  readonly elapsedMs: number;                                    /** 本轮总耗时毫秒数 */
}

/** 判断单轮入站消息是否具备触发 `#debug` / `#调试` 调试附录与深度采集权限的入参（`#783`）。 */
export interface TraceDebugAuthCheckInput {
  readonly messageChannel: MessageChannel;      /** 服务端核验后的真实渠道标识 */
  readonly sessionId?: string;                  /** 目标会话 ID（防 peer 会话绕过） */
  readonly turnPolicy?: TurnPolicy;             /** 可选单轮隔离策略（飞书主人 owner / 访客 guest / 友机 guest） */
  readonly actor?: security.AuthContext;        /** 可选 HTTP/CLI 鉴权上下文 */
}

/**
 * 校验当前消息调用方是否有权触发 `#debug` / `#调试` 调试附录与全链路深度采集（SEC-01）：
 * 仅允许 `boss_admin`、已核验飞书主人（`turnPolicy.role === 'owner'`）或本机进程直调（无外部 guest/member 限制且非 peer 渠道）。
 * @param input 渠道、会话 ID、单轮策略与鉴权上下文。
 * @returns 允许触发调试追踪返回 true，否则返回 false。
 */
export function isTraceDebugAuthorized(input: TraceDebugAuthCheckInput): boolean {
  if (input.messageChannel === 'peer') return false;

  if (input.sessionId !== undefined && channelHelpers.isPeerSessionId(input.sessionId)) {
    return false;
  }

  if (input.turnPolicy !== undefined) return input.turnPolicy.role === 'owner';

  if (input.actor !== undefined) {
    return input.actor.verified === true && input.actor.role === 'boss_admin';
  }
  return true;
}

/**
 * 检测用户输入是否包含行内调试追踪标签（`#调试` / `#追踪` / `#调试追踪` / `#trace` / `#debug`），
 * 按 Markdown 围栏代码块与行内代码分段后仅对非代码段执行识别与剥离，确保代码段、括号调用与 Markdown 链接零误伤。
 * @param rawText 校验后的非空用户输入文本。
 * @returns 是否开启调试追踪与发送给模型的纯净提示词。
 */
export function parseInlineTraceDebugTag(rawText: string): ParsedTraceDebugTag {
  const segments = rawText.split(MARKDOWN_CODE_SEGMENT_RE);
  let matched = false;
  let cursor = 0;
  const rebuiltParts: string[] = [];

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx] ?? '';
    const segStart = cursor;
    cursor += seg.length;
    const segEnd = cursor;

    //G 奇数下标对应围栏代码块或行内代码段，原样保留不做任何标签检测或空白改写。
    if (idx % 2 === 1 || seg.length === 0) {
      rebuiltParts.push(seg);
      continue;
    }

    let leftGuard = '';
    if (segStart > 0) {
      leftGuard = '`';
    }
    let rightGuard = '';
    if (segEnd < rawText.length) {
      rightGuard = '`';
    }
    const guarded = `${leftGuard}${seg}${rightGuard}`;
    if (!INLINE_TRACE_DEBUG_TEST_RE.test(guarded)) {
      rebuiltParts.push(seg);
      continue;
    }

    matched = true;
    const strippedGuarded = guarded.replace(INLINE_TRACE_DEBUG_STRIP_RE, ' ');
    const unguarded = strippedGuarded.slice(leftGuard.length, strippedGuarded.length - rightGuard.length);
    const normalizedSeg = unguarded
      .replace(/[ \t]+\n/gu, '\n')
      .replace(/\n[ \t]+/gu, '\n')
      .replace(/[ \t]{2,}/gu, ' ')
      .replace(/\n{3,}/gu, '\n\n');
    rebuiltParts.push(normalizedSeg);
  }

  if (!matched) {
    return {
      enabled: false,         /** 未命中行内调试标签 */
      promptText: rawText,    /** 保持原始用户输入不变 */
    };
  }

  const strippedPrompt = rebuiltParts.join('').trim();
  if (strippedPrompt.length === 0) {
    return {
      enabled: true,          /** 仅含调试标签时仍开启本轮追踪 */
      promptText: rawText,    /** 剥离后为空时保留原文本防空消息 */
    };
  }

  return {
    enabled: true,                 /** 开启本轮全链路调试追踪 */
    promptText: strippedPrompt,    /** 剥离调试标签后的纯净模型提示词 */
  };
}

/**
 * 对调试追踪纯文本片段执行密钥脱敏、换行折叠与裸 Markdown 符号清理（适配飞书与桌面纯文本展示）。
 * @param rawText 原始摘要字符串。
 * @returns 脱敏且不含裸 Markdown 符号的单行纯文本。
 */
export function scrubDebugPlainText(rawText: string): string {
  if (rawText.length === 0) return '';

  let cleaned = rawText.replaceAll('***', DEBUG_REDACTED_TOKEN);
  cleaned = cleaned.replace(DEBUG_BEARER_SECRET_RE, `$1 ${DEBUG_REDACTED_TOKEN}`);
  cleaned = cleaned.replace(
    DEBUG_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === DEBUG_REDACTED_TOKEN) return fullMatch;

        return `${prefix}"${DEBUG_REDACTED_TOKEN}"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === DEBUG_REDACTED_TOKEN) return fullMatch;

        return `${prefix}'${DEBUG_REDACTED_TOKEN}'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === DEBUG_REDACTED_TOKEN) {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}${DEBUG_REDACTED_TOKEN}`;
    },
  );
  cleaned = cleaned.replaceAll('**', '').replaceAll('###', '').replaceAll('`', "'");
  return cleaned.replace(/[\r\n\t]+/gu, ' ').replace(/\s{2,}/gu, ' ').trim();
}

/**
 * 截断过长的调试摘要文本，保持单行紧凑可读。
 * @param text 已清洗文本。
 * @param maxLen 最大允许字符数。
 * @returns 截断后的文本。
 */
function truncateDebugText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;

  return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
}

/**
 * 安全拷贝并脱敏任意调试载荷值（处理循环引用、原型污染键，并经 `security.maskSecretKeys` 与文本二次清洗）。
 * @param value 原始对象或标量。
 * @param seen 循环引用追踪集合。
 * @param depth 当前递归深度。
 * @returns 可安全序列化的脱敏值。
 */
export function normalizeSafeDebugValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return scrubDebugPlainText(value);
  if (typeof value === 'boolean') return value;

  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;

    return String(value);
  }
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (depth >= 6) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => normalizeSafeDebugValue(entry, seen, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined || typeof entry === 'function') {
        continue;
      }
      out[key] = normalizeSafeDebugValue(entry, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * 将工具入参对象脱敏并序列化为单行紧凑摘要（绝不泄露任何密钥/Token）。
 * @param rawArgs 工具原始入参对象。
 * @returns 脱敏截断后的单行入参摘要。
 */
function formatDebugToolArgs(rawArgs: Record<string, unknown>): string {
  const safeCopy = normalizeSafeDebugValue(rawArgs, new WeakSet<object>(), 0);
  const masked = security.maskSecretKeys(safeCopy);
  const serialized = JSON.stringify(masked) ?? '{}';
  return truncateDebugText(scrubDebugPlainText(serialized), MAX_DEBUG_SUMMARY_LEN);
}

/**
 * 将毫秒时间戳格式化为本地 `HH:mm:ss.SSS` 字符串。
 * @param epochMs 毫秒时间戳。
 * @returns `HH:mm:ss.SSS` 格式时间字符串。
 */
function formatDebugTimestamp(epochMs: number): string {
  const dateObj = new Date(epochMs);
  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  const seconds = String(dateObj.getSeconds()).padStart(2, '0');
  const millis = String(dateObj.getMilliseconds()).padStart(3, '0');
  return `${hours}:${minutes}:${seconds}.${millis}`;
}

/**
 * 将单个已脱敏变量值格式化为适合调试轨迹行展示的简洁片段。
 * @param value 已脱敏的任意字段值。
 * @returns 简洁纯文本表示。
 */
function formatDebugFactValue(value: unknown): string {
  if (typeof value === 'string') return truncateDebugText(scrubDebugPlainText(value), 60);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  if (Array.isArray(value)) {
    const previewItems = value.slice(0, 8).map((entry) => {
      if (typeof entry === 'string') return truncateDebugText(scrubDebugPlainText(entry), 32);
      if (typeof entry === 'number' || typeof entry === 'boolean') return String(entry);

      return truncateDebugText(scrubDebugPlainText(JSON.stringify(entry) ?? ''), 32);
    });
    if (value.length > 8) return `[${previewItems.join(',')},...+${String(value.length - 8)}]`;

    return `[${previewItems.join(',')}]`;
  }
  return truncateDebugText(scrubDebugPlainText(JSON.stringify(value) ?? ''), 60);
}

/**
 * 从 `trace/record` 载荷或 `TraceEventItem` 的 `facts` / `snapshot` 中提炼脱敏关键摘要
 * （优先覆盖 `sortedToolNames`、`md5`/`prefixMd5`/`md5Hit`、`toolName`、`step`、`tokensBefore`/`tokensAfter` 等）。
 * @param input 包含可选 facts 与可选 snapshot 的事件字段对象。
 * @returns 单行脱敏关键字段摘要。
 */
export function summarizeTraceFields(input: {
  readonly facts?: Record<string, unknown>;    /** 可选事件关键变量字典 */
  readonly snapshot?: unknown;                 /** 可选事件快照对象 */
}): string {
  const parts: string[] = [];
  const seenKeys = new Set<string>();

  if (input.facts !== undefined && checks.isRecord(input.facts)) {
    const safeFacts = security.maskSecretKeys(normalizeSafeDebugValue(input.facts, new WeakSet<object>(), 0));
    if (checks.isRecord(safeFacts)) {
      const priorityFactKeys = [
        'step',
        'model',
        'toolName',
        'toolError',
        'toolCalls',
        'md5',
        'prefixMd5',
        'md5Hit',
        'tokensBefore',
        'tokensAfter',
        'toolCount',
        'shouldCompact',
        'trimmedCount',
        'droppedCount',
      ];
      for (const key of priorityFactKeys) {
        if (!Object.hasOwn(safeFacts, key) || safeFacts[key] === undefined || safeFacts[key] === null) {
          continue;
        }
        seenKeys.add(key);
        parts.push(`${key}=${formatDebugFactValue(safeFacts[key])}`);
      }
      for (const [key, entry] of Object.entries(safeFacts)) {
        if (seenKeys.has(key) || entry === undefined || entry === null || parts.length >= 6) {
          continue;
        }
        seenKeys.add(key);
        parts.push(`${key}=${formatDebugFactValue(entry)}`);
      }
    }
  }

  if (input.snapshot !== undefined && checks.isRecord(input.snapshot)) {
    const safeSnap = security.maskSecretKeys(normalizeSafeDebugValue(input.snapshot, new WeakSet<object>(), 0));
    if (checks.isRecord(safeSnap)) {
      const snapKeys = ['sortedToolNames', 'md5', 'prefixMd5', 'toolName'];
      for (const key of snapKeys) {
        if (seenKeys.has(key) || !Object.hasOwn(safeSnap, key) || safeSnap[key] === undefined) {
          continue;
        }
        seenKeys.add(key);
        parts.push(`${key}=${formatDebugFactValue(safeSnap[key])}`);
      }
    }
  }

  return truncateDebugText(scrubDebugPlainText(parts.join(', ')), MAX_DEBUG_SUMMARY_LEN);
}

/**
 * 组装无裸 Markdown 符号的纯文本全链路调试追踪附录（飞书与桌面端聊天记录通用）。
 * @param input 本轮渠道、配置、工具调用、轨迹事件与耗时汇总对象（`#783`）。
 * @returns 可直接拼接至回复末尾的纯文本调试追踪块。
 */
export function formatDebugTraceBlock(input: FormatDebugTraceBlockInput): string {
  let channelLabel = 'HTTP';
  if (input.channel === 'feishu') {
    channelLabel = '飞书';
  }
  const cleanSender = scrubDebugPlainText(input.sender);
  let channelDetail = channelLabel;
  if (cleanSender.length > 0 && cleanSender !== 'anonymous') {
    channelDetail = `${channelLabel} (${cleanSender})`;
  }

  let md5Display = '未计算';
  if (input.systemMd5.length > 0) {
    md5Display = input.systemMd5;
  }

  const lines: string[] = [
    '---',
    '[本轮全链路调试追踪]',
    `1. 渠道与会话：${channelDetail} | ${input.sessionId} | ${input.botName} (${input.botId})`,
    `2. 运行配置：${input.model} | ${input.thinkingLabel} | ${input.workspace} | 系统词MD5: ${md5Display}`,
  ];

  if (input.toolRecords.length === 0) {
    lines.push('3. 工具调用明细：无');
  }
  if (input.toolRecords.length > 0) {
    lines.push('3. 工具调用明细：');
    for (let idx = 0; idx < input.toolRecords.length; idx += 1) {
      const rec = input.toolRecords[idx];
      let outcomeText = '成功';
      if (rec.isError) {
        outcomeText = '失败';
      }
      const safeArgs = formatDebugToolArgs(rec.arguments);
      lines.push(`   #${String(idx + 1)} ${rec.name}(${safeArgs}) -> ${outcomeText}`);
    }
  }

  if (input.traceEvents.length === 0) {
    lines.push('4. 全链路事件轨迹：无');
  }
  if (input.traceEvents.length > 0) {
    lines.push('4. 全链路事件轨迹：');
    for (let idx = 0; idx < input.traceEvents.length; idx += 1) {
      const evt = input.traceEvents[idx];
      const timeLabel = formatDebugTimestamp(evt.timestamp);
      const safeName = scrubDebugPlainText(evt.eventName);
      let detailLine = `   #${String(idx + 1)} [${timeLabel}] ${safeName}`;
      if (evt.summary.length > 0) {
        detailLine = `${detailLine} | ${evt.summary}`;
      }
      lines.push(detailLine);
    }
    if (input.omittedEventCount > 0) {
      lines.push(
        `   ... 已省略其余 ${String(input.omittedEventCount)} 条事件（上限 ${String(MAX_DEBUG_TRACE_EVENTS)} 条）`,
      );
    }
  }

  lines.push(
    `5. 结论摘要：${input.status} | 推理步数 ${String(input.turnSteps)} 步 | 本轮耗时 ${String(input.elapsedMs)}ms`,
  );
  return lines.join('\n');
}
