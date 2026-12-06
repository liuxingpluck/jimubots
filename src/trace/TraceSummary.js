// @ts-check
/**
 * 积木 AI 总线、事件载荷摘要与轨迹文本脱敏工具集（归属 src/trace/）：
 * 1. 负责安全提炼参数、返回值、事件载荷摘要及擦除敏感凭据与宿主机绝对路径；
 * 2. 直接复用 RecordUtils.isPlainObject / toPlainObject / clipSingleLine / scrubSecretText，消除重复判空与脱敏逻辑。
 */
import * as recordUtils from '../utils/RecordUtils.js';

/** 预览文本最大保留字符数，避免单行日志刷屏。 */
const MAX_PREVIEW_CHARS = 48;

/** 轨迹摘要与预览允许保留的最大字符数上限。 */
export const MAX_TRACE_PREVIEW_CHARS = 200;

/** 数组对象名称摘要最多展示的元素个数上限。 */
const MAX_ARRAY_NAME_PREVIEW = 8;

/** 数组对象名称清单文本最大字符数上限（避免单行日志过长）。 */
const MAX_ARRAY_NAMES_CHARS = 120;

/** 合法入站入口源码位置白名单正则（严格限制相对 src/ 的文件与正整数行号）。 */
const SAFE_ENTRY_LOC_RE = /^[A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+$/u;

/** 匹配 Windows 盘符、UNC 与常见 POSIX 根目录绝对路径的脱敏正则。 */
const ABS_PATH_SANITIZE_RE = new RegExp(
  [
    '[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);

/**
 * 擦除文本中的敏感凭据与宿主机绝对路径并折叠裁剪为单行预览。
 * 调用方：由 src/trace/TraceStepBuilder.js 与 Tracer 门面统一调用。
 * @param {{ readonly text: string, readonly maxChars?: number }} input 原始文本与可选最大字符数。
 * @returns {string} 脱敏且安全裁剪后的单行文本。
 */
export function sanitizeTraceText(input) {
  if (input.text.length === 0) return '';

  const limit = input.maxChars ?? MAX_TRACE_PREVIEW_CHARS;
  const scrubbed = recordUtils.scrubSecretText({ text: input.text });
  const withoutPaths = scrubbed.replace(ABS_PATH_SANITIZE_RE, '<path>');
  return recordUtils.clipSingleLine({ text: withoutPaths, maxChars: limit });
}

/**
 * 从候选记录中读取通过 SAFE_SESSION_ID_RE 校验的会话 id 字段。
 * @param {unknown} candidate 候选行对象。
 * @returns {string} 合法会话 ID 或空串。
 */
function readSafeRowId(candidate) {
  if (!recordUtils.isPlainObject(candidate)) return '';

  const rowId = recordUtils.readStringField({ record: candidate, keys: ['id'] });
  if (recordUtils.SAFE_SESSION_ID_RE.test(rowId)) return rowId;

  return '';
}

/**
 * 从会话、事件载荷或查询参数对象中安全提取会话编号（拦截非法字符防目录穿越）。
 * 调用方：由 src/sessions/SessionTraceSink.js 与本文件 summarizeEventArgs 调用。
 * @param {unknown} source 待提取的对象或字符串。
 * @returns {string} 合法会话 ID；提取不到或格式非法返回空串。
 */
export function extractSessionId(source) {
  if (typeof source === 'string') {
    const cleanText = source.trim();
    if (recordUtils.SAFE_SESSION_ID_RE.test(cleanText)) return cleanText;

    return '';
  }
  if (!recordUtils.isPlainObject(source)) return '';

  const sessionObj = recordUtils.toPlainObject(source.session);
  const turnSessionObj = recordUtils.toPlainObject(recordUtils.toPlainObject(source.turn).session);
  for (const rowCandidate of [source.row, sessionObj.row, turnSessionObj.row]) {
    const hitId = readSafeRowId(rowCandidate);
    if (hitId.length > 0) return hitId;
  }

  const directSid = recordUtils.readStringField({ record: source, keys: ['sessionId'] });
  if (recordUtils.SAFE_SESSION_ID_RE.test(directSid)) return directSid;

  return '';
}

/**
 * 提炼数组单行摘要：元素为含非空字符串 name 字段的对象时展示名称列表，其余保持 Array(N)。
 * @param {readonly unknown[]} list 待提炼的数组值。
 * @returns {string} 始终以 Array(N) 开头的单行摘要。
 */
function summarizeArrayValue(list) {
  const prefix = `Array(${String(list.length)})`;
  if (list.length === 0) return prefix;

  /** 收集到的对象名称预览列表 @type {string[]} */
  const names = [];
  let charCount = 0;
  let truncated = false;
  for (const item of list) {
    if (!recordUtils.isPlainObject(item) || typeof item.name !== 'string') return prefix;

    const cleanName = item.name.trim();
    if (cleanName.length === 0) return prefix;

    const nextLen = charCount + cleanName.length + 2;
    if (names.length >= MAX_ARRAY_NAME_PREVIEW || (names.length > 0 && nextLen > MAX_ARRAY_NAMES_CHARS)) {
      truncated = true;
      break;
    }
    names.push(cleanName);
    charCount = nextLen;
  }
  if (names.length === 0) return prefix;
  if (truncated) return `${prefix}[${names.join(', ')}, ...]`;

  return `${prefix}[${names.join(', ')}]`;
}

/**
 * 将任意参数或返回值安全提炼为单行摘要（严禁泄漏 apiKey 等敏感配置字段）。
 * 调用方：由 src/Bus.ts、src/trace/Tracer.ts 与 src/trace/TraceFormat.js 调用。
 * @param {unknown} value 待提炼的未知值。
 * @returns {string} 安全可读的单行摘要文本。
 */
export function summarizeValue(value) {
  if (value === undefined) return 'void';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return `"${recordUtils.clipSingleLine({ text: value, maxChars: MAX_PREVIEW_CHARS })}"`;
  if (Array.isArray(value)) return summarizeArrayValue(value);
  if (value instanceof AbortSignal) return `AbortSignal(aborted=${String(value.aborted)})`;
  if (!recordUtils.isPlainObject(value)) return String(typeof value);

  if (recordUtils.isPlainObject(value.row)) {
    const sid = recordUtils.readStringField({ record: value.row, keys: ['id'] });
    const state = recordUtils.readStringField({ record: value.row, keys: ['state'] });
    return `session(${sid},${state})`;
  }
  if (recordUtils.isPlainObject(value.provider) && typeof value.modelId === 'string') {
    const providerId = recordUtils.readStringField({ record: value.provider, keys: ['id'] });
    return `${providerId}/${value.modelId}`;
  }
  if (recordUtils.isPlainObject(value.providers) && Array.isArray(value.bots)) {
    const pCount = Object.keys(value.providers).length;
    return `Config(providers=${String(pCount)},bots=${String(value.bots.length)})`;
  }
  if (typeof value.systemPrompt === 'string' && typeof value.model === 'string') {
    const botLabel = recordUtils.readStringField({ record: value, keys: ['id', 'name'] });
    return `bot(${botLabel},${value.model})`;
  }
  if (typeof value.text === 'string' && typeof value.isError === 'boolean') {
    const preview = recordUtils.clipSingleLine({ text: value.text, maxChars: 28 });
    return `outcome(err=${String(value.isError)},"${preview}")`;
  }
  if (typeof value.name === 'string' && recordUtils.isPlainObject(value.arguments)) {
    return `toolCall(${value.name})`;
  }
  if (typeof value.name === 'string' && Array.isArray(value.emits) && Array.isArray(value.exports)) {
    return `manifest(${value.name})`;
  }
  return `{${Object.keys(value).slice(0, 4).join(',')}}`;
}

/**
 * 提取模型请求与工具载荷里的关键状态字段。
 * @param {{ readonly firstRec: Record<string, unknown>, readonly parts: string[] }} input 载荷首参视图与片段数组。
 * @returns {string} 空格分隔的完整摘要。
 */
function summarizeModelAndToolPayload(input) {
  const { firstRec, parts } = input;
  const model = recordUtils.readStringField({ record: firstRec, keys: ['model'] });
  if (model.length > 0) parts.push(`model=${model}`);
  if (Array.isArray(firstRec.messages)) parts.push(`msgs=${String(firstRec.messages.length)}`);

  if (recordUtils.isPlainObject(firstRec.answer)) {
    const replyText = recordUtils.readStringField({ record: firstRec.answer, keys: ['text'] });
    const reply = recordUtils.clipSingleLine({ text: replyText, maxChars: MAX_PREVIEW_CHARS });
    let toolCount = 0;
    if (Array.isArray(firstRec.answer.toolCalls)) toolCount = firstRec.answer.toolCalls.length;
    if (reply.length > 0) parts.push(`reply="${reply}"`);
    if (toolCount > 0) parts.push(`tools=${String(toolCount)}`);
  }
  if (recordUtils.isPlainObject(firstRec.call)) {
    const toolName = recordUtils.readStringField({ record: firstRec.call, keys: ['name'] });
    if (toolName.length > 0) parts.push(`tool=${toolName}`);
  }
  if (recordUtils.isPlainObject(firstRec.outcome) && typeof firstRec.outcome.isError === 'boolean') {
    parts.push(`error=${String(firstRec.outcome.isError)}`);
  }
  const stopReason = recordUtils.readStringField({ record: firstRec, keys: ['stop'] });
  if (stopReason.length > 0) {
    parts.push(`stop="${recordUtils.clipSingleLine({ text: stopReason, maxChars: 24 })}"`);
  }
  return parts.join(' ');
}

/**
 * 将不同业务事件的参数列表提炼为一行简明键值对摘要（纯只读，绝不修改载荷）。
 * 调用方：由 src/trace/Tracer.ts（RecordEmit）调用。
 * @param {{ readonly eventName: string, readonly args: readonly unknown[] }} input 事件名称与参数列表。
 * @returns {string} 空格分隔的摘要片段。
 */
export function summarizeEventArgs(input) {
  const eventName = input.eventName;
  /** 待拼装的事件摘要键值片段列表 @type {string[]} */
  const parts = [];
  const firstArg = input.args[0];

  if (eventName === 'app/ready' && recordUtils.isPlainObject(firstArg) && Array.isArray(firstArg.argv)) {
    return `argv=${String(firstArg.argv.length)}`;
  }

  const sessionId = extractSessionId(firstArg);
  if (sessionId.length > 0) parts.push(`id=${sessionId}`);
  if (!recordUtils.isPlainObject(firstArg)) return parts.join(' ');

  if (eventName === 'resources/config-reloaded') {
    let providerCount = 0;
    if (recordUtils.isPlainObject(firstArg.providers)) {
      providerCount = Object.keys(firstArg.providers).length;
    }
    return `providers=${String(providerCount)}`;
  }

  if (eventName === 'session/change') {
    const sessionRow = recordUtils.toPlainObject(recordUtils.toPlainObject(firstArg.session).row);
    const nextState = recordUtils.readStringField({ record: sessionRow, keys: ['state'] });
    const prevState = recordUtils.readStringField({ record: firstArg, keys: ['prevState'] });
    parts.push(`state=${prevState}->${nextState}`);
    return parts.join(' ');
  }

  if (eventName === 'session/new-message') {
    const msg = recordUtils.toPlainObject(firstArg.message);
    const role = recordUtils.readStringField({ record: msg, keys: ['role'] });
    const text = recordUtils.clipSingleLine({
      text: recordUtils.readStringField({ record: msg, keys: ['text'] }),
      maxChars: MAX_PREVIEW_CHARS,
    });
    parts.push(`role=${role}`);
    if (text.length > 0) parts.push(`text="${text}"`);
    return parts.join(' ');
  }

  return summarizeModelAndToolPayload({ firstRec: firstArg, parts });
}

/**
 * 规整并安全校验入站入口追踪快照（擦除非法或含盘符路径，防止宿主机路径泄漏）。
 * 调用方：由 bots/ChannelInbox.js、workspaces/WorkspaceSessionOps.js 与 TraceFormat.js 调用。
 * @param {{ readonly raw: unknown, readonly fallbackChannel: string }} input 原始入口对象与默认渠道名。
 * @returns {import('../types/Types.ts').EntryTraceSnapshot | undefined} 规整后的入口快照或 undefined。
 */
export function normalizeEntryTrace(input) {
  if (!recordUtils.isPlainObject(input.raw)) return undefined;

  const rec = input.raw;
  const endpoint = recordUtils.readStringField({ record: rec, keys: ['endpoint'] });
  const rawLoc = recordUtils.readStringField({ record: rec, keys: ['sourceLocation'] });
  if (endpoint.length === 0 && rawLoc.length === 0) return undefined;

  let sourceLocation = 'unknown:0';
  if (SAFE_ENTRY_LOC_RE.test(rawLoc) && !rawLoc.includes('..')) {
    sourceLocation = rawLoc;
  }
  const channel = recordUtils.readTextWithFallback({
    record: rec,
    keys: ['channel'],
    fallback: input.fallbackChannel,
  });
  const handler = recordUtils.readStringField({ record: rec, keys: ['handler'] });
  const callChain = recordUtils.readStringList(rec.callChain);
  return { channel, endpoint, handler, sourceLocation, callChain };
}
