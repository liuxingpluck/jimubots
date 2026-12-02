// @ts-check
/**
 * 积木 AI 总线竖线时间轴与事件追踪格式化工具：
 * 负责解析调用栈文件名与行号、安全提炼参数/返回值/事件摘要、格式化竖线日志行及每日日志文件名。
 */
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from './RecordUtils.js';

/** 预览文本最大保留字符数，避免单行日志刷屏。 */
const MAX_PREVIEW_CHARS = 48;

/** 事件名列固定对齐宽度。 */
const EVENT_COLUMN_WIDTH = 24;

/** 抓取调用栈时需要跳过的总线自身相对路径集合。 */
const BUS_INTERNAL_PATHS = new Set([
  'Bus.ts',                  /** 总线门面自身 */
  'utils/TraceFormat.js',    /** 格式化与栈解析辅助文件 */
]);

/**
 * 将两位或三位整数左补零为固定长度字符串。
 * 建议英文：padDigits
 * @param {number} value 待补零的非负整数。
 * @param {number} width 目标最小宽度。
 * @returns {string} 补零后的数字字符串。
 */
function 数字左补零(value, width) {
  return String(value).padStart(width, '0');
}

/**
 * 格式化本地时分秒毫秒时间戳（HH:mm:ss.SSS）。
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 固定 12 位时钟字符串。
 */
export function formatClockMs(now = new Date()) {
  const hh = 数字左补零(now.getHours(), 2);
  const mm = 数字左补零(now.getMinutes(), 2);
  const ss = 数字左补零(now.getSeconds(), 2);
  const ms = 数字左补零(now.getMilliseconds(), 3);
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * 按本地自然日生成总线日志文件名（jimu-YYYYMMDD.log）。
 * 建议英文：getDailyLogFileName
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 按天切分的日志文件名。
 */
export function 生成日志文件名称(now = new Date()) {
  const mm = 数字左补零(now.getMonth() + 1, 2);
  const dd = 数字左补零(now.getDate(), 2);
  return `jimu-${String(now.getFullYear())}${mm}${dd}.log`;
}

/**
 * 格式化毫秒耗时文本（小于 10ms 保留 1 位小数，其余取整）。
 * @param {number} startMs performance.now() 起始时间。
 * @returns {string} 不带单位的耗时数字字符串。
 */
export function formatElapsedMs(startMs) {
  const delta = Math.max(0, performance.now() - startMs);
  if (delta < 10) return delta.toFixed(1);

  return String(Math.round(delta));
}

/**
 * 折叠换行并截断过长正文为单行可读预览。
 * 建议英文：clipPreview
 * @param {string} raw 原始文本内容。
 * @param {number} [maxChars] 最大保留字符数。
 * @returns {string} 截断后的单行预览文本。
 */
export function 截断预览文本(raw, maxChars = MAX_PREVIEW_CHARS) {
  const flat = raw.replace(/\s+/gu, ' ').trim();
  if (flat.length <= maxChars) return flat;

  return `${flat.slice(0, maxChars)}…`;
}

/**
 * 从单个 V8/Bun 堆栈文本行解析文件绝对路径与行号。
 * 建议英文：parseStackLine
 * @param {string} stackLine 堆栈单行文本。
 * @returns {{ filePath: string, lineNo: string } | undefined} 解析出的文件与行号，无法解析返回 undefined。
 */
function 解析单行堆栈(stackLine) {
  let target = stackLine.trim();
  if (!target.startsWith('at ')) return undefined;

  target = target.slice(3).trim();
  if (target.startsWith('async ')) { target = target.slice(6).trim(); }
  const openIdx = target.lastIndexOf('(');
  const closeIdx = target.lastIndexOf(')');
  if (openIdx >= 0 && closeIdx > openIdx) { target = target.slice(openIdx + 1, closeIdx).trim(); }
  const match = /^(.*):(\d+):(\d+)$/u.exec(target);
  if (match === null) return undefined;

  let rawFile = match[1] ?? '';
  const lineNo = match[2] ?? '0';
  if (rawFile.length === 0 || rawFile.startsWith('node:') || rawFile.startsWith('[')) {
    return undefined;
  }

  if (rawFile.startsWith('file://')) { rawFile = url.fileURLToPath(rawFile); }
  return { filePath: path.resolve(rawFile), lineNo };
}

/**
 * 从原生 new Error().stack 中自动抓取首个业务调用点（文件:行号），兼容 Node 与 Bun。
 * 建议英文：getCallerLocation
 * @param {string | undefined} stackText Error.stack 字符串。
 * @param {string} rootDir 源码根目录绝对路径。
 * @returns {string} 如 Cli.js:85 的精确定位串。
 */
export function 抓取调用位置(stackText, rootDir) {
  if (stackText === undefined || stackText.length === 0) return 'unknown:0';

  const lines = stackText.split(/\r?\n/u);
  for (let index = 1; index < lines.length; index += 1) {
    const parsed = 解析单行堆栈(lines[index] ?? '');
    if (parsed === undefined) { continue; }

    const relPath = path.relative(rootDir, parsed.filePath).split(path.sep).join('/');
    if (!relPath.startsWith('..')) {
      if (BUS_INTERNAL_PATHS.has(relPath)) { continue; }
      return `${relPath}:${parsed.lineNo}`;
    }

    const relCwd = path.relative(process.cwd(), parsed.filePath).split(path.sep).join('/');
    if (!relCwd.startsWith('..')) return `${relCwd}:${parsed.lineNo}`;

    return `${path.basename(parsed.filePath)}:${parsed.lineNo}`;
  }
  return 'unknown:0';
}

/**
 * 安全将任意对象实例（含类实例与普通对象）收窄为只读键值视图。
 * 建议英文：toObjectView
 * @param {unknown} value 待检查值。
 * @returns {Record<string, unknown> | undefined} 非空对象记录或 undefined。
 */
function 转为对象视图(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;

  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * 从会话或事件载荷首参中安全提取 20 位会话 ID。
 * 建议英文：getSessionId
 * @param {unknown} firstArg 事件首参或包裹对象。
 * @returns {string} 会话 ID（提取不到时返回空串）。
 */
function 提取会话编号(firstArg) {
  const rec = 转为对象视图(firstArg);
  if (rec === undefined) return '';

  const directRow = 转为对象视图(rec.row);
  if (directRow !== undefined) return recordUtils.readStringField(directRow, ['id']);

  const nestedSession = 转为对象视图(rec.session);
  const nestedRow = 转为对象视图(nestedSession?.row);
  if (nestedRow !== undefined) return recordUtils.readStringField(nestedRow, ['id']);

  return '';
}

/**
 * 将任意参数或返回值安全提炼为单行摘要（严禁泄漏 apiKey 等敏感配置字段）。
 * 建议英文：summarizeValue
 * @param {unknown} value 待提炼的未知值。
 * @returns {string} 安全可读的单行摘要文本。
 */
export function 提炼值摘要(value) {
  if (value === undefined) return 'void';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return `"${截断预览文本(value)}"`;
  if (Array.isArray(value)) return `Array(${String(value.length)})`;
  if (value instanceof AbortSignal) return `AbortSignal(aborted=${String(value.aborted)})`;

  const rec = 转为对象视图(value);
  if (rec === undefined) return String(typeof value);

  const row = 转为对象视图(rec.row);
  if (row !== undefined) {
    return `session(${recordUtils.readStringField(row, ['id'])},${recordUtils.readStringField(row, ['state'])})`;
  }
  const provider = 转为对象视图(rec.provider);
  if (provider !== undefined && typeof rec.modelId === 'string') {
    return `${recordUtils.readStringField(provider, ['id'])}/${rec.modelId}`;
  }
  if (转为对象视图(rec.providers) !== undefined && Array.isArray(rec.bots)) {
    const pCount = Object.keys(转为对象视图(rec.providers) ?? {}).length;
    return `Config(providers=${String(pCount)},bots=${String(rec.bots.length)})`;
  }
  if (typeof rec.systemPrompt === 'string' && typeof rec.model === 'string') {
    return `bot(${recordUtils.readStringField(rec, ['id', 'name'])},${rec.model})`;
  }
  if (typeof rec.text === 'string' && typeof rec.isError === 'boolean') {
    return `outcome(err=${String(rec.isError)},"${截断预览文本(rec.text, 28)}")`;
  }
  if (typeof rec.name === 'string' && 转为对象视图(rec.arguments) !== undefined) {
    return `toolCall(${rec.name})`;
  }
  if (typeof rec.name === 'string' && Array.isArray(rec.emits) && Array.isArray(rec.exports)) {
    return `manifest(${rec.name})`;
  }
  return `{${Object.keys(rec).slice(0, 4).join(',')}}`;
}

/**
 * 将参数数组提炼为逗号分隔的单行摘要。
 * 建议英文：summarizeArgs
 * @param {readonly unknown[]} args 实参列表。
 * @returns {string} 单行参数摘要。
 */
export function 提炼入参摘要(args) {
  return args.map((item) => 提炼值摘要(item)).join(', ');
}

/**
 * 将不同业务事件的参数列表提炼为一行简明键值对摘要（纯只读，绝不修改载荷）。
 * 建议英文：summarizeEventArgs
 * @param {string} eventName 标准 `<模块>/<事件>` 名称。
 * @param {readonly unknown[]} args 事件参数列表。
 * @returns {string} 空格分隔的摘要片段。
 */
export function 提炼事件摘要(eventName, args) {
  /** @type {string[]} */
  const parts = [];  //M 按固定顺序拼接单行摘要片段
  const firstArg = args[0];
  const secondArg = args[1];
  const firstRec = 转为对象视图(firstArg);

  if (eventName === 'app/ready') {
    if (Array.isArray(firstArg)) return `argv=${String(firstArg.length)}`;

    if (firstRec !== undefined && Array.isArray(firstRec.argv)) {
      return `argv=${String(firstRec.argv.length)}`;
    }
  }

  const sessionId = 提取会话编号(firstArg);
  if (sessionId.length > 0) { parts.push(`id=${sessionId}`); }
  if (firstRec === undefined) return parts.join(' ');

  if (eventName === 'resources/config-reloaded') {
    const providers = 转为对象视图(firstRec.providers);
    return `providers=${String(Object.keys(providers ?? {}).length)}`;
  }

  if (eventName === 'session/change') {
    const sessionView = 转为对象视图(firstRec.session) ?? firstRec;
    const row = 转为对象视图(sessionView.row);
    const nextState = recordUtils.readStringField(row ?? {}, ['state']);
    let prevState = recordUtils.readStringField(firstRec, ['prevState']);
    if (typeof secondArg === 'string') { prevState = secondArg; }
    parts.push(`state=${prevState}->${nextState}`);
    return parts.join(' ');
  }

  if (eventName === 'session/new-message') {
    const msg = 转为对象视图(firstRec.message) ?? 转为对象视图(secondArg);
    const role = recordUtils.readStringField(msg ?? {}, ['role']);
    const text = 截断预览文本(recordUtils.readStringField(msg ?? {}, ['text']));
    parts.push(`role=${role}`);
    if (text.length > 0) { parts.push(`text="${text}"`); }
    return parts.join(' ');
  }

  return 提炼模型与工具载荷摘要(firstRec, parts);
}

/**
 * 提取模型请求与工具载荷里的关键状态字段（拆分长函数，保持浅层嵌套）。
 * 建议英文：summarizeModelAndToolPayload
 * @param {Record<string, unknown>} firstRec 事件载荷首参视图。
 * @param {string[]} parts 已收集的摘要片段。
 * @returns {string} 空格分隔的完整摘要。
 */
function 提炼模型与工具载荷摘要(firstRec, parts) {
  const model = recordUtils.readStringField(firstRec, ['model']);
  if (model.length > 0) { parts.push(`model=${model}`); }
  if (Array.isArray(firstRec.messages)) { parts.push(`msgs=${String(firstRec.messages.length)}`); }

  const answerRec = 转为对象视图(firstRec.answer);
  if (answerRec !== undefined) {
    const reply = 截断预览文本(recordUtils.readStringField(answerRec, ['text']));
    let toolCount = 0;
    if (Array.isArray(answerRec.toolCalls)) { toolCount = answerRec.toolCalls.length; }
    if (reply.length > 0) { parts.push(`reply="${reply}"`); }
    if (toolCount > 0) { parts.push(`tools=${String(toolCount)}`); }
  }

  const callRec = 转为对象视图(firstRec.call);
  if (callRec !== undefined) {
    const toolName = recordUtils.readStringField(callRec, ['name']);
    if (toolName.length > 0) { parts.push(`tool=${toolName}`); }
  }
  const outcomeRec = 转为对象视图(firstRec.outcome);
  if (outcomeRec !== undefined && typeof outcomeRec.isError === 'boolean') {
    parts.push(`error=${String(outcomeRec.isError)}`);
  }
  const stopReason = recordUtils.readStringField(firstRec, ['stop']);
  if (stopReason.length > 0) { parts.push(`stop="${截断预览文本(stopReason, 24)}"`); }
  return parts.join(' ');
}

/**
 * 从总线日志对象安全读取文本字段。
 * 建议英文：readInfoText
 * @param {Record<string, unknown>} info 字段记录对象。
 * @param {string} key 字段键名。
 * @returns {string} 文本字段值。
 */
function 读取日志字段(info, key) {
  return recordUtils.readStringField(info, [key]);
}

/** 总线竖线日志条目格式表分派映射（零 switch 风格）。 */
const BUS_LINE_FORMATTERS = {
  /** 格式化挂载日志 */
  MOUNT: (/** @type {Record<string, unknown>} */ info) => {
    let tail = `耗时 ${读取日志字段(info, 'durationMs')}ms`;
    if (typeof info.error === 'string') { tail = `FAIL ${截断预览文本(info.error, 60)}`; }
    const loc = `${读取日志字段(info, 'reason')} | ${读取日志字段(info, 'location')}`;
    return `│ ${formatClockMs()}  [MOUNT]  ${读取日志字段(info, 'module')} | ${loc} | ${tail}`;
  },
  /** 格式化跨模块方法调用日志 */
  CALL: (/** @type {Record<string, unknown>} */ info) => {
    const argsText = 读取日志字段(info, 'argsSummary');
    const ms = 读取日志字段(info, 'durationMs');
    let tail = `(${argsText}) -> ${读取日志字段(info, 'outSummary')} | 耗时 ${ms}ms`;
    if (typeof info.error === 'string') { tail = `(${argsText}) -> FAIL ${截断预览文本(info.error, 60)} | 耗时 ${ms}ms`; }
    const head = `${读取日志字段(info, 'from')} -> ${读取日志字段(info, 'plugin')}.${读取日志字段(info, 'fn')}`;
    return `│ ${formatClockMs()}  [CALL]   ${head} | ${读取日志字段(info, 'reason')} | ${读取日志字段(info, 'location')} | ${tail}`;
  },
  /** 格式化跨模块只读属性读取日志 */
  READ: (/** @type {Record<string, unknown>} */ info) => {
    const head = `${读取日志字段(info, 'from')} -> ${读取日志字段(info, 'plugin')}.${读取日志字段(info, 'key')}`;
    const loc = `${读取日志字段(info, 'reason')} | ${读取日志字段(info, 'location')}`;
    return `│ ${formatClockMs()}  [READ]   ${head} | ${loc} -> ${读取日志字段(info, 'valSummary')}`;
  },
  /** 格式化事件派发日志 */
  EMIT: (/** @type {Record<string, unknown>} */ info) => {
    let suffix = '';
    const summary = 读取日志字段(info, 'payloadSummary');
    if (summary.length > 0) { suffix = ` | ${summary}`; }
    const head = `${读取日志字段(info, 'from')} -> ${读取日志字段(info, 'event')} [${读取日志字段(info, 'mode')}]`;
    return `│ ${formatClockMs()}  [EMIT]   ${head} | ${读取日志字段(info, 'reason')} | ${读取日志字段(info, 'location')}${suffix}`;
  },
  /** 格式化缩进事件处理日志 */
  HANDLE: (/** @type {Record<string, unknown>} */ info) => {
    let summary = 提炼值摘要(info.result);
    if (typeof info.error === 'string') { summary = `FAIL ${截断预览文本(info.error, 60)}`; }
    const head = `${读取日志字段(info, 'module')}.${读取日志字段(info, 'handlerName')}`;
    const tail = `${读取日志字段(info, 'location')} | 耗时 ${读取日志字段(info, 'durationMs')}ms -> ${summary}`;
    return `│   └─ [HANDLE] ${head} | ${读取日志字段(info, 'reason')} | ${tail}`;
  },
};

/** 统一格式化总线五类竖线时间轴日志行（MOUNT / CALL / READ / EMIT / HANDLE）。 */
export function formatBusLine(
  /** @type {'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'HANDLE'} */ kind,
  /** @type {Record<string, unknown>} */ info,
) {
  return BUS_LINE_FORMATTERS[kind](info);
}

/** 将单次事件格式化为 EventTrace 竖线时间轴输出行。 */
export function formatTraceLine(
  /** @type {string} */ eventName,
  /** @type {readonly unknown[]} */ args,
  /** @type {Date} */ now = new Date(),
) {
  const clock = formatClockMs(now);
  const summary = 提炼事件摘要(eventName, args);
  if (summary.length === 0) return `│ ${clock}  ${eventName}`;

  return `│ ${clock}  ${eventName.padEnd(EVENT_COLUMN_WIDTH, ' ')}  ${summary}`;
}

/** 将单次事件格式化为可落盘追加的单行 JSONL 记录。 */
export function formatTraceJsonl(
  /** @type {string} */ eventName,
  /** @type {readonly unknown[]} */ args,
  /** @type {Date} */ now = new Date(),
) {
  return JSON.stringify({
    ts: now.toISOString(),               /** ISO-8601 事件触发时间 */
    event: eventName,                    /** 标准模块事件名称 */
    summary: 提炼事件摘要(eventName, args),    /** 提炼后的单行摘要 */
  });
}
