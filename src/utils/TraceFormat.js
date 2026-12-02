// @ts-check
/**
 * 积木 AI 总线竖线时间轴与事件追踪格式化工具：
 * 负责解析调用栈文件名与行号、格式化竖线日志行、会话切片指针行及每日日志文件名。
 */
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from './RecordUtils.js';
import * as traceSummary from './TraceSummary.js';

/** 事件名列固定对齐宽度。 */
const EVENT_COLUMN_WIDTH = 24;

/** 总线日志目标列与理由列对齐宽度。 */
const HEAD_COLUMN_WIDTH = 38;
const REASON_COLUMN_WIDTH = 42;

/** 抓取调用栈时需要跳过的总线自身相对路径集合。 */
const BUS_INTERNAL_PATHS = new Set([
  'Bus.ts',                  /** 总线门面自身 */
  'utils/TraceFormat.js',    /** 格式化与栈解析辅助文件 */
  'utils/TraceSummary.js',   /** 载荷摘要辅助文件 */
]);

/**
 * 将两位或三位整数左补零为固定长度字符串。
 * 建议英文：padDigits
 * @param {{ readonly value: number, readonly width: number }} input 非负整数与目标最小宽度。
 * @returns {string} 补零后的数字字符串。
 */
function 数字左补零(input) {
  return String(input.value).padStart(input.width, '0');
}

/**
 * 格式化本地时分秒毫秒时间戳（HH:mm:ss.SSS）。
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 固定 12 位时钟字符串。
 */
export function formatClockMs(now = new Date()) {
  const hh = 数字左补零({ value: now.getHours(), width: 2 });
  const mm = 数字左补零({ value: now.getMinutes(), width: 2 });
  const ss = 数字左补零({ value: now.getSeconds(), width: 2 });
  const ms = 数字左补零({ value: now.getMilliseconds(), width: 3 });
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * 按本地自然日生成前端日志文件名（web-YYYYMMDD.log）。
 * 建议英文：getWebDailyLogFileName
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 按天切分的前端日志文件名。
 */
export function 生成前端日志名称(now = new Date()) {
  const mm = 数字左补零({ value: now.getMonth() + 1, width: 2 });
  const dd = 数字左补零({ value: now.getDate(), width: 2 });
  return `web-${String(now.getFullYear())}${mm}${dd}.log`;
}

/**
 * 清理单行日志文本片段中的换行符与多余空白。
 * 建议英文：sanitizeLogSegment
 * @param {unknown} rawValue 原始未知字段值。
 * @returns {string} 单行清洗后的字符串。
 */
function 清洗日志片段(rawValue) {
  if (typeof rawValue !== 'string') return '';

  return rawValue.replace(/[\r\n\t]+/gu, ' ').trim();
}

/**
 * 解析前端传来的时间戳文本或数字为 HH:mm:ss.SSS 本地时钟文本。
 * 建议英文：resolveClientClock
 * @param {unknown} rawTs 前端传入的时间戳。
 * @returns {string} 固定 12 位本地时钟字符串。
 */
function 解析前端时钟(rawTs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return formatClockMs(new Date(rawTs));
  }
  if (typeof rawTs === 'string') {
    const clean = rawTs.trim();
    if (/^\d{2}:\d{2}:\d{2}\.\d{3}$/u.test(clean)) return clean;

    const parsedMs = Date.parse(clean);
    if (Number.isFinite(parsedMs)) {
      return formatClockMs(new Date(parsedMs));
    }
  }
  return formatClockMs(new Date());
}

/**
 * 格式化前端回传的单条竖线日志行，并严格限制单行长度上限防止滥用刷爆磁盘。
 * 建议英文：formatClientLogLine
 * @param {{
 *   readonly entry: Record<string, unknown>,
 *   readonly maxLineLength?: number,
 * }} input 单条前端日志记录与可选单行最大字符数（默认 500）。
 * @returns {string} 单行格式化后的竖线日志。
 */
export function 格式化前端日志行(input) {
  const entry = input.entry;
  let maxLen = 500;
  if (input.maxLineLength !== undefined && input.maxLineLength > 32) {
    maxLen = input.maxLineLength;
  }

  const clock = 解析前端时钟(entry.ts);
  let rawTag = 清洗日志片段(entry.tag).replace(/[[\]]/gu, '').toUpperCase();
  if (rawTag.length === 0) {
    rawTag = 'INFO';
  }
  if (rawTag.length > 10) {
    rawTag = rawTag.slice(0, 10);
  }
  const tagCol = `[${rawTag}]`.padEnd(10, ' ');

  const fromText = 清洗日志片段(entry.from);
  const targetText = 清洗日志片段(entry.target);
  let rawHead = 'web';
  if (fromText.length > 0 && targetText.length > 0) {
    rawHead = `${fromText} -> ${targetText}`;
  }
  if (fromText.length > 0 && targetText.length === 0) {
    rawHead = fromText;
  }
  if (fromText.length === 0 && targetText.length > 0) {
    rawHead = targetText;
  }

  const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
  let cleanReason = 清洗日志片段(entry.reason);
  if (cleanReason.length === 0) {
    cleanReason = '前端操作记录';
  }
  const reasonCol = 格式化理由列(cleanReason);
  const detailText = 清洗日志片段(entry.detail);
  let detailSuffix = '';
  if (detailText.length > 0) {
    detailSuffix = ` | ${detailText}`;
  }

  const line = `│ ${clock}  ${tagCol}${head} | ${reasonCol}${detailSuffix}`;
  if (line.length > maxLen) {
    return `${line.slice(0, maxLen - 3)}...`;
  }
  return line;
}

/**
 * 按本地自然日生成总线日志文件名（jimu-YYYYMMDD.log）。
 * 建议英文：getDailyLogFileName
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 按天切分的日志文件名。
 */
export function 生成日志文件名称(now = new Date()) {
  const mm = 数字左补零({ value: now.getMonth() + 1, width: 2 });
  const dd = 数字左补零({ value: now.getDate(), width: 2 });
  return `jimu-${String(now.getFullYear())}${mm}${dd}.log`;
}

/**
 * 依据配置参数推导每日总日志与单会话切片日志路径（纯路径计算，不执行建目录 IO）。
 * 建议英文：resolveBusLogPaths
 * @param {{
 *   readonly options: { readonly dataDir?: string, readonly logDir?: string, readonly enableLog?: boolean },
 *   readonly defaultDataDir: string,
 * }} input 日志配置选项与默认数据目录名。
 * @returns {{
 *   readonly resolvedDir: string,
 *   readonly sessionsLogDirPath: string,
 *   readonly logFilePath: string,
 * }} 归一化后的总日志目录、会话切片目录与当日总日志路径（禁用写盘时均为空串）。
 */
export function 解析总线日志路径(input) {
  const enableLog = input.options.enableLog !== false;
  let dataDir = input.options.dataDir;
  if (dataDir === undefined) {
    dataDir = input.defaultDataDir;
  }
  let rawLogDir = input.options.logDir;
  if (rawLogDir === undefined) {
    rawLogDir = path.join(path.resolve(dataDir), 'logs');
  }
  // 禁用日志总开关或显式传入空 logDir 时返回空串，关闭后续一切写盘动作。
  if (!enableLog || rawLogDir.length === 0) {
    return { resolvedDir: '', sessionsLogDirPath: '', logFilePath: '' };
  }

  const resolvedDir = path.resolve(rawLogDir);
  return {
    resolvedDir,                                                       /** 总日志目录绝对路径 */
    sessionsLogDirPath: path.join(resolvedDir, 'sessions'),            /** 单会话切片日志子目录 */
    logFilePath: path.join(resolvedDir, 生成日志文件名称(new Date())),    /** 当日总日志绝对路径 */
  };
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
 * 从单个 V8/Bun 堆栈文本行解析文件绝对路径与行号。
 * 建议英文：parseStackLine
 * @param {string} stackLine 堆栈单行文本。
 * @returns {{ filePath: string, lineNo: string } | undefined} 解析出的文件与行号，无法解析返回 undefined。
 */
function 解析单行堆栈(stackLine) {
  let target = stackLine.trim();
  if (!target.startsWith('at ')) return undefined;

  target = target.slice(3).trim();
  if (target.startsWith('async ')) {
    target = target.slice(6).trim();
  }
  const openIdx = target.lastIndexOf('(');
  const closeIdx = target.lastIndexOf(')');
  if (openIdx >= 0 && closeIdx > openIdx) {
    target = target.slice(openIdx + 1, closeIdx).trim();
  }
  const match = /^(.*):(\d+):(\d+)$/u.exec(target);
  if (match === null) return undefined;

  let rawFile = '';
  if (match[1] !== undefined) {
    rawFile = match[1];
  }
  let lineNo = '0';
  if (match[2] !== undefined) {
    lineNo = match[2];
  }
  if (
    rawFile.length === 0
    || rawFile.startsWith('node:')
    || rawFile.startsWith('bun:')
    || rawFile.startsWith('[')
  ) {
    return undefined;
  }

  // 将 ESM 堆栈中的 file:// URL 还原为本地文件系统路径后再做相对化。
  if (rawFile.startsWith('file://')) {
    rawFile = url.fileURLToPath(rawFile);
  }
  return { filePath: path.resolve(rawFile), lineNo };
}

/**
 * 从原生 new Error().stack 中自动抓取首个业务调用点（文件:行号），兼容 Bun 与 V8 堆栈格式。
 * 建议英文：getCallerLocation
 * @param {{ readonly stackText: string | undefined, readonly rootDir: string }} input 堆栈文本与源码根目录。
 * @returns {string} 如 Cli.js:85 的精确定位串。
 */
export function 抓取调用位置(input) {
  if (input.stackText === undefined || input.stackText.length === 0) return 'unknown:0';

  const lines = input.stackText.split(/\r?\n/u);
  for (let index = 1; index < lines.length; index += 1) {
    let rawLine = '';
    if (lines[index] !== undefined) {
      rawLine = lines[index];
    }
    const parsed = 解析单行堆栈(rawLine);
    if (parsed === undefined) {
      continue;
    }

    const relPath = path.relative(input.rootDir, parsed.filePath).split(path.sep).join('/');
    // 跳过 Bus 门面与格式化工具自身栈帧，精准命中真实发起跨模块调用的业务位置。
    if (!relPath.startsWith('..')) {
      if (BUS_INTERNAL_PATHS.has(relPath)) {
        continue;
      }
      return `${relPath}:${parsed.lineNo}`;
    }

    const relCwd = path.relative(process.cwd(), parsed.filePath).split(path.sep).join('/');
    if (!relCwd.startsWith('..')) return `${relCwd}:${parsed.lineNo}`;

    return `${path.basename(parsed.filePath)}:${parsed.lineNo}`;
  }
  return 'unknown:0';
}

/**
 * 从总线日志对象安全读取文本字段。
 * 建议英文：readInfoText
 * @param {{ readonly info: Record<string, unknown>, readonly key: string }} input 字段记录与键名。
 * @returns {string} 文本字段值。
 */
function 读取日志字段(input) {
  return recordUtils.readStringField({ record: input.info, keys: [input.key] });
}

/**
 * 计算混合中英文文本的等宽终端显示宽度（ASCII 计 1，宽字符计 2）。
 * 建议英文：getDisplayWidth
 * @param {string} text 待测文本。
 * @returns {number} 终端显示列宽。
 */
function 计算显示宽度(text) {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code <= 0x7f) {
      width += 1;
      continue;
    }
    width += 2;
  }
  return width;
}

/**
 * 按等宽终端显示列宽右侧补齐空格，使中英文混排各列纵向齐整。
 * 建议英文：padDisplayWidth
 * @param {{ readonly text: string, readonly minWidth: number }} input 原始文本与目标最小宽度。
 * @returns {string} 右补空格后的字符串。
 */
function 按显示宽度对齐(input) {
  const current = 计算显示宽度(input.text);
  if (current >= input.minWidth) return input.text;

  return `${input.text}${' '.repeat(input.minWidth - current)}`;
}

/**
 * 为总线日志理由文本统一补齐标签+冒号空格前缀并做等宽列对齐。
 * 建议英文：formatReasonColumn
 * @param {string} rawReason 原始业务理由文本。
 * @returns {string} 带清晰标签前缀并对齐后的理由列文本。
 */
function 格式化理由列(rawReason) {
  const trimmed = rawReason.trim();
  const prefixMatch = /^(初始化|说明|响应|监听|请求)：\s*(.*)$/u.exec(trimmed);
  let labeled = `说明： ${trimmed}`;
  if (prefixMatch !== null) {
    labeled = `${prefixMatch[1]}： ${prefixMatch[2]}`;
  }
  return 按显示宽度对齐({ text: labeled, minWidth: REASON_COLUMN_WIDTH });
}

/** 总线竖线日志条目格式表分派映射。 */
const BUS_LINE_FORMATTERS = {
  /**
   * 格式化挂载日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  MOUNT: (info) => {
    let tail = `耗时 ${读取日志字段({ info, key: 'durationMs' })}ms`;
    if (typeof info.error === 'string') {
      tail = `FAIL ${traceSummary.截断预览文本({ raw: info.error, maxChars: 60 })}`;
    }
    const head = 按显示宽度对齐({ text: 读取日志字段({ info, key: 'module' }), minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const location = 读取日志字段({ info, key: 'location' });
    return `│ ${formatClockMs()}  [MOUNT]  ${head} | ${reasonText} | ${location} | ${tail}`;
  },
  /**
   * 格式化跨模块方法调用日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  CALL: (info) => {
    const argsText = 读取日志字段({ info, key: 'argsSummary' });
    const ms = 读取日志字段({ info, key: 'durationMs' });
    let tail = `(${argsText}) -> ${读取日志字段({ info, key: 'outSummary' })} | 耗时 ${ms}ms`;
    if (typeof info.error === 'string') {
      const errClip = traceSummary.截断预览文本({ raw: info.error, maxChars: 60 });
      tail = `(${argsText}) -> FAIL ${errClip} | 耗时 ${ms}ms`;
    }
    const rawHead = `${读取日志字段({ info, key: 'from' })} -> `
      + `${读取日志字段({ info, key: 'plugin' })}.${读取日志字段({ info, key: 'fn' })}`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const locText = 读取日志字段({ info, key: 'location' });
    return `│ ${formatClockMs()}  [CALL]   ${head} | ${reasonText} | ${locText} | ${tail}`;
  },
  /**
   * 格式化跨模块只读属性读取日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  READ: (info) => {
    const rawHead = `${读取日志字段({ info, key: 'from' })} -> `
      + `${读取日志字段({ info, key: 'plugin' })}.${读取日志字段({ info, key: 'key' })}`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const locText = 读取日志字段({ info, key: 'location' });
    const valText = 读取日志字段({ info, key: 'valSummary' });
    return `│ ${formatClockMs()}  [READ]   ${head} | ${reasonText} | ${locText} -> ${valText}`;
  },
  /**
   * 格式化事件派发日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  EMIT: (info) => {
    let suffix = '';
    const summary = 读取日志字段({ info, key: 'payloadSummary' });
    if (summary.length > 0) {
      suffix = ` | ${summary}`;
    }
    const rawHead = `${读取日志字段({ info, key: 'from' })} -> `
      + `${读取日志字段({ info, key: 'event' })} [${读取日志字段({ info, key: 'mode' })}]`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const locText = 读取日志字段({ info, key: 'location' });
    return `│ ${formatClockMs()}  [EMIT]   ${head} | ${reasonText} | ${locText}${suffix}`;
  },
  /**
   * 格式化缩进事件处理日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HANDLE: (info) => {
    let summary = traceSummary.提炼值摘要(info.result);
    if (typeof info.error === 'string') {
      summary = `FAIL ${traceSummary.截断预览文本({ raw: info.error, maxChars: 60 })}`;
    }
    const head = `${读取日志字段({ info, key: 'module' })}.${读取日志字段({ info, key: 'handlerName' })}`;
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const loc = 读取日志字段({ info, key: 'location' });
    const ms = 读取日志字段({ info, key: 'durationMs' });
    return `│   └─ [HANDLE] ${head} | ${reasonText} | ${loc} | 耗时 ${ms}ms -> ${summary}`;
  },
  /**
   * 格式化 HTTP 渠道入口请求日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HTTP: (info) => {
    const method = 读取日志字段({ info, key: 'method' });
    const urlPath = 读取日志字段({ info, key: 'url' });
    const moduleName = 读取日志字段({ info, key: 'module' });
    const head = 按显示宽度对齐({ text: `${method} ${urlPath} -> ${moduleName}`, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    return `│ ${formatClockMs()}  [HTTP]   ${head} | ${reasonText}`;
  },
};

/**
 * 统一格式化总线六类竖线时间轴日志行（MOUNT / CALL / READ / EMIT / HANDLE / HTTP）。
 * @param {{
 *   readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'HANDLE' | 'HTTP',
 *   readonly info: Record<string, unknown>,
 * }} input 日志类别与格式化字段集合。
 * @returns {string} 单行竖线日志。
 */
export function formatBusLine(input) {
  return BUS_LINE_FORMATTERS[input.kind](input.info);
}

/**
 * 格式化总日志中首次出现某会话时的指针记录行。
 * 建议英文：formatSessionPointerLine
 * @param {{
 *   readonly sessionId: string,
 *   readonly relativeLogPath: string,
 *   readonly now?: Date,
 * }} input 会话编号、切片日志相对路径与可选基准时间。
 * @returns {string} 总日志指针行文本。
 */
export function 格式化会话指针行(input) {
  let clockDate = new Date();
  if (input.now !== undefined) {
    clockDate = input.now;
  }
  const clock = formatClockMs(clockDate);
  return `│ ${clock}  [SESSION] ${input.sessionId} | 新对话已切片记录 -> 详看 ${input.relativeLogPath}`;
}

/**
 * 将单次事件格式化为 EventTrace 竖线时间轴输出行。
 * @param {{
 *   readonly eventName: string,
 *   readonly args: readonly unknown[],
 *   readonly now?: Date,
 * }} input 事件名称、参数列表与可选时间对象。
 * @returns {string} 单行事件时间轴文本。
 */
export function formatTraceLine(input) {
  let clockDate = new Date();
  if (input.now !== undefined) {
    clockDate = input.now;
  }
  const clock = formatClockMs(clockDate);
  const summary = traceSummary.提炼事件摘要({ eventName: input.eventName, args: input.args });
  if (summary.length === 0) return `│ ${clock}  ${input.eventName}`;

  return `│ ${clock}  ${input.eventName.padEnd(EVENT_COLUMN_WIDTH, ' ')}  ${summary}`;
}

/**
 * 将单次事件格式化为可落盘追加的单行 JSONL 记录。
 * @param {{
 *   readonly eventName: string,
 *   readonly args: readonly unknown[],
 *   readonly now?: Date,
 * }} input 事件名称、参数列表与可选时间对象。
 * @returns {string} 单行 JSON 字符串。
 */
export function formatTraceJsonl(input) {
  let clockDate = new Date();
  if (input.now !== undefined) {
    clockDate = input.now;
  }
  return JSON.stringify({
    ts: clockDate.toISOString(),                                                              /** ISO-8601 时间 */
    event: input.eventName,                                                                   /** 标准模块事件名称 */
    summary: traceSummary.提炼事件摘要({ eventName: input.eventName, args: input.args }),     /** 提炼后的单行摘要 */
  });
}
