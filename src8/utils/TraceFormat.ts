/**
 * src8 事件追踪格式化工具：
 * 将各事件载荷提炼为单行竖线时间轴（│ HH:mm:ss.SSS  <event>  <summary>）或 JSONL 文本。
 */
import * as recordUtils from './RecordUtils.ts';

/** 预览文本最大保留字符数，避免单行日志刷屏。 */
const MAX_PREVIEW_CHARS = 48;

/** 事件名列固定对齐宽度。 */
const EVENT_COLUMN_WIDTH = 24;

/**
 * 将两位或三位整数左补零为固定长度字符串。
 * @param value 待补零的非负整数。
 * @param width 目标最小宽度。
 * @returns 补零后的数字字符串。
 */
function padDigits(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * 格式化本地时分秒毫秒时间戳（HH:mm:ss.SSS）。
 * @param now 时间对象（默认当前时刻）。
 * @returns 固定 12 位时钟字符串。
 */
export function formatClockMs(now: Date = new Date()): string {
  const hh = padDigits(now.getHours(), 2);
  const mm = padDigits(now.getMinutes(), 2);
  const ss = padDigits(now.getSeconds(), 2);
  const ms = padDigits(now.getMilliseconds(), 3);
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * 折叠换行并截断过长正文为单行可读预览。
 * @param raw 原始文本内容。
 * @param maxChars 最大保留字符数。
 * @returns 截断后的单行预览文本。
 */
export function clipPreview(raw: string, maxChars: number = MAX_PREVIEW_CHARS): string {
  const flat = raw.replace(/\s+/gu, ' ').trim();
  if (flat.length <= maxChars) return flat;

  return `${flat.slice(0, maxChars)}…`;
}

/**
 * 安全将任意对象实例（含类实例与普通对象）收窄为只读键值视图。
 * @param value 待检查值。
 * @returns 非空对象记录或 undefined。
 */
function asObjectView(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;

  return value as Record<string, unknown>;
}

/**
 * 从会话或事件载荷首参中安全提取 20 位会话 ID。
 * @param firstArg 事件首参（可能是 Session、ChatRequest、ToolGate 或 ToolDone）。
 * @returns 会话 ID（提取不到时返回空串）。
 */
function extractSessionId(firstArg: unknown): string {
  const rec = asObjectView(firstArg);
  if (rec === undefined) return '';

  const directRow = asObjectView(rec.row);
  if (directRow !== undefined) return recordUtils.readStringField(directRow, ['id']);

  const nestedSession = asObjectView(rec.session);
  const nestedRow = asObjectView(nestedSession?.row);
  if (nestedRow !== undefined) return recordUtils.readStringField(nestedRow, ['id']);

  return '';
}

/**
 * 将不同业务事件的参数列表提炼为一行简明键值对摘要（纯只读，绝不修改载荷）。
 * @param eventName 标准 `<模块>/<事件>` 名称。
 * @param args 事件回调收到的原始参数列表。
 * @returns 空格分隔的摘要片段。
 */
export function summarizeEventArgs(eventName: string, args: readonly unknown[]): string {
  const parts: string[] = [];  //M 按固定顺序拼接单行摘要片段
  const firstArg = args[0];
  const secondArg = args[1];

  if (eventName === 'app/ready' && Array.isArray(firstArg)) {
    return `argv=${String(firstArg.length)}`;
  }

  const sessionId = extractSessionId(firstArg);
  if (sessionId.length > 0) { parts.push(`id=${sessionId}`); }

  const firstRec = asObjectView(firstArg);
  if (firstRec === undefined) return parts.join(' ');

  if (eventName === 'resources/config-reloaded') {
    const providers = asObjectView(firstRec.providers);
    const count = Object.keys(providers ?? {}).length;
    return `providers=${String(count)}`;
  }

  if (eventName === 'session/change') {
    const row = asObjectView(firstRec.row);
    const nextState = recordUtils.readStringField(row ?? {}, ['state']);
    let prevState = '';
    if (typeof secondArg === 'string') { prevState = secondArg; }
    parts.push(`state=${prevState}->${nextState}`);
    return parts.join(' ');
  }

  if (eventName === 'session/new-message') {
    const msg = asObjectView(secondArg);
    const role = recordUtils.readStringField(msg ?? {}, ['role']);
    const text = clipPreview(recordUtils.readStringField(msg ?? {}, ['text']));
    parts.push(`role=${role}`);
    if (text.length > 0) { parts.push(`text="${text}"`); }
    return parts.join(' ');
  }

  const model = recordUtils.readStringField(firstRec, ['model']);
  if (model.length > 0) { parts.push(`model=${model}`); }

  if (Array.isArray(firstRec.messages)) {
    parts.push(`msgs=${String(firstRec.messages.length)}`);
  }

  const answerRec = asObjectView(firstRec.answer);
  if (answerRec !== undefined) {
    const reply = clipPreview(recordUtils.readStringField(answerRec, ['text']));
    let toolCount = 0;
    if (Array.isArray(answerRec.toolCalls)) { toolCount = answerRec.toolCalls.length; }
    if (reply.length > 0) { parts.push(`reply="${reply}"`); }
    if (toolCount > 0) { parts.push(`tools=${String(toolCount)}`); }
  }

  const callRec = asObjectView(firstRec.call);
  if (callRec !== undefined) {
    const toolName = recordUtils.readStringField(callRec, ['name']);
    if (toolName.length > 0) { parts.push(`tool=${toolName}`); }
  }

  const outcomeRec = asObjectView(firstRec.outcome);
  if (outcomeRec !== undefined && typeof outcomeRec.isError === 'boolean') {
    parts.push(`error=${String(outcomeRec.isError)}`);
  }

  const stopReason = recordUtils.readStringField(firstRec, ['stop']);
  if (stopReason.length > 0) { parts.push(`stop="${clipPreview(stopReason, 24)}"`); }

  return parts.join(' ');
}

/**
 * 将单次事件格式化为竖线时间轴输出行。
 * @param eventName 标准 `<模块>/<事件>` 名称。
 * @param args 事件回调参数切片。
 * @param now 可选时间戳（默认当前时刻）。
 * @returns 带竖线前缀的对齐单行文本。
 */
export function formatTraceLine(
  eventName: string,
  args: readonly unknown[],
  now: Date = new Date(),
): string {
  const clock = formatClockMs(now);
  const paddedEvent = eventName.padEnd(EVENT_COLUMN_WIDTH, ' ');
  const summary = summarizeEventArgs(eventName, args);
  if (summary.length === 0) return `│ ${clock}  ${eventName}`;

  return `│ ${clock}  ${paddedEvent}  ${summary}`;
}

/**
 * 将单次事件格式化为可落盘追加的单行 JSONL 记录。
 * @param eventName 标准 `<模块>/<事件>` 名称。
 * @param args 事件回调参数切片。
 * @param now 可选时间戳（默认当前时刻）。
 * @returns 不含尾部换行的 JSON 字符串。
 */
export function formatTraceJsonl(
  eventName: string,
  args: readonly unknown[],
  now: Date = new Date(),
): string {
  return JSON.stringify({
    ts: now.toISOString(),                       /** ISO-8601 事件触发时间 */
    event: eventName,                            /** 标准模块事件名称 */
    summary: summarizeEventArgs(eventName, args), /** 提炼后的单行摘要 */
  });
}
