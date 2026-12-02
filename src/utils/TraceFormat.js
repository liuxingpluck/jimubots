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

/** 抓取调用栈时需要跳过的总线自身相对路径集合。 */
const BUS_INTERNAL_PATHS = new Set([
  'Bus.ts',                  /** 总线门面自身 */
  'utils/TraceFormat.js',    /** 格式化与栈解析辅助文件 */
  'utils/TraceSummary.js',   /** 载荷摘要辅助文件 */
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
 * 依据配置参数推导每日总日志与单会话切片日志路径（纯路径计算，不执行建目录 IO）。
 * 建议英文：resolveBusLogPaths
 * @param {{ readonly dataDir?: string, readonly logDir?: string, readonly enableLog?: boolean }} options 日志参数。
 * @param {string} defaultDataDir 默认数据目录名。
 * @returns {{
 *   readonly resolvedDir: string,
 *   readonly sessionsLogDirPath: string,
 *   readonly logFilePath: string,
 * }} 归一化后的总日志目录、会话切片目录与当日总日志路径（禁用写盘时均为空串）。
 */
export function 解析总线日志路径(options, defaultDataDir) {
  const enableLog = options.enableLog !== false;
  let dataDir = options.dataDir;
  if (dataDir === undefined) {
    dataDir = defaultDataDir;
  }
  let rawLogDir = options.logDir;
  if (rawLogDir === undefined) {
    rawLogDir = path.join(path.resolve(dataDir), 'logs');
  }
  //G 禁用日志总开关或显式传入空 logDir 时返回空串，关闭后续一切写盘动作。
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
  if (rawFile.length === 0 || rawFile.startsWith('node:') || rawFile.startsWith('[')) {
    return undefined;
  }

  //M 将 ESM 堆栈中的 file:// URL 还原为本地文件系统路径后再做相对化。
  if (rawFile.startsWith('file://')) {
    rawFile = url.fileURLToPath(rawFile);
  }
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
    let rawLine = '';
    if (lines[index] !== undefined) {
      rawLine = lines[index];
    }
    const parsed = 解析单行堆栈(rawLine);
    if (parsed === undefined) {
      continue;
    }

    const relPath = path.relative(rootDir, parsed.filePath).split(path.sep).join('/');
    //G 跳过 Bus 门面与格式化工具自身栈帧，精准命中真实发起跨模块调用的业务位置。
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
 * @param {Record<string, unknown>} info 字段记录对象。
 * @param {string} key 字段键名。
 * @returns {string} 文本字段值。
 */
function 读取日志字段(info, key) {
  return recordUtils.readStringField(info, [key]);
}

/** 总线竖线日志条目格式表分派映射（零 switch 风格）。 */
const BUS_LINE_FORMATTERS = {
  /**
   * 格式化挂载日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  MOUNT: (info) => {
    let tail = `耗时 ${读取日志字段(info, 'durationMs')}ms`;
    if (typeof info.error === 'string') {
      tail = `FAIL ${traceSummary.截断预览文本(info.error, 60)}`;
    }
    const loc = `${读取日志字段(info, 'reason')} | ${读取日志字段(info, 'location')}`;
    return `│ ${formatClockMs()}  [MOUNT]  ${读取日志字段(info, 'module')} | ${loc} | ${tail}`;
  },
  /**
   * 格式化跨模块方法调用日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  CALL: (info) => {
    const argsText = 读取日志字段(info, 'argsSummary');
    const ms = 读取日志字段(info, 'durationMs');
    let tail = `(${argsText}) -> ${读取日志字段(info, 'outSummary')} | 耗时 ${ms}ms`;
    if (typeof info.error === 'string') {
      tail = `(${argsText}) -> FAIL ${traceSummary.截断预览文本(info.error, 60)} | 耗时 ${ms}ms`;
    }
    const head = `${读取日志字段(info, 'from')} -> ${读取日志字段(info, 'plugin')}.${读取日志字段(info, 'fn')}`;
    const reasonText = 读取日志字段(info, 'reason');
    const locText = 读取日志字段(info, 'location');
    return `│ ${formatClockMs()}  [CALL]   ${head} | ${reasonText} | ${locText} | ${tail}`;
  },
  /**
   * 格式化跨模块只读属性读取日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  READ: (info) => {
    const head = `${读取日志字段(info, 'from')} -> ${读取日志字段(info, 'plugin')}.${读取日志字段(info, 'key')}`;
    const loc = `${读取日志字段(info, 'reason')} | ${读取日志字段(info, 'location')}`;
    return `│ ${formatClockMs()}  [READ]   ${head} | ${loc} -> ${读取日志字段(info, 'valSummary')}`;
  },
  /**
   * 格式化事件派发日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  EMIT: (info) => {
    let suffix = '';
    const summary = 读取日志字段(info, 'payloadSummary');
    if (summary.length > 0) {
      suffix = ` | ${summary}`;
    }
    const head = `${读取日志字段(info, 'from')} -> ${读取日志字段(info, 'event')} [${读取日志字段(info, 'mode')}]`;
    const reasonText = 读取日志字段(info, 'reason');
    const locText = 读取日志字段(info, 'location');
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
      summary = `FAIL ${traceSummary.截断预览文本(info.error, 60)}`;
    }
    const head = `${读取日志字段(info, 'module')}.${读取日志字段(info, 'handlerName')}`;
    const tail = `${读取日志字段(info, 'location')} | 耗时 ${读取日志字段(info, 'durationMs')}ms -> ${summary}`;
    return `│   └─ [HANDLE] ${head} | ${读取日志字段(info, 'reason')} | ${tail}`;
  },
  /**
   * 格式化 HTTP 渠道入口请求日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HTTP: (info) => {
    const method = 读取日志字段(info, 'method');
    const urlPath = 读取日志字段(info, 'url');
    const moduleName = 读取日志字段(info, 'module');
    const reasonText = 读取日志字段(info, 'reason');
    return `│ ${formatClockMs()}  [HTTP]   ${method} ${urlPath} -> ${moduleName} | ${reasonText}`;
  },
};

/**
 * 统一格式化总线六类竖线时间轴日志行（MOUNT / CALL / READ / EMIT / HANDLE / HTTP）。
 * @param {'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'HANDLE' | 'HTTP'} kind 日志类别。
 * @param {Record<string, unknown>} info 格式化字段集合。
 * @returns {string} 单行竖线日志。
 */
export function formatBusLine(kind, info) {
  return BUS_LINE_FORMATTERS[kind](info);
}

/**
 * 格式化总日志中首次出现某会话时的指针记录行。
 * 建议英文：formatSessionPointerLine
 * @param {string} sessionId 20 位会话编号。
 * @param {string} relativeLogPath 切片日志相对路径（如 logs/sessions/2026...log）。
 * @param {Date} [now] 可选基准时间对象。
 * @returns {string} 总日志指针行文本。
 */
export function 格式化会话指针行(sessionId, relativeLogPath, now = new Date()) {
  const clock = formatClockMs(now);
  return `│ ${clock}  [SESSION] ${sessionId} | 新对话已切片记录 -> 详看 ${relativeLogPath}`;
}

/**
 * 将单次事件格式化为 EventTrace 竖线时间轴输出行。
 * @param {string} eventName 标准 `<模块>/<事件>` 名称。
 * @param {readonly unknown[]} args 事件参数列表。
 * @param {Date} [now] 时间对象。
 * @returns {string} 单行事件时间轴文本。
 */
export function formatTraceLine(eventName, args, now = new Date()) {
  const clock = formatClockMs(now);
  const summary = traceSummary.提炼事件摘要(eventName, args);
  if (summary.length === 0) return `│ ${clock}  ${eventName}`;

  return `│ ${clock}  ${eventName.padEnd(EVENT_COLUMN_WIDTH, ' ')}  ${summary}`;
}

/**
 * 将单次事件格式化为可落盘追加的单行 JSONL 记录。
 * @param {string} eventName 标准 `<模块>/<事件>` 名称。
 * @param {readonly unknown[]} args 事件参数列表。
 * @param {Date} [now] 时间对象。
 * @returns {string} 单行 JSON 字符串。
 */
export function formatTraceJsonl(eventName, args, now = new Date()) {
  return JSON.stringify({
    ts: now.toISOString(),                             /** ISO-8601 事件触发时间 */
    event: eventName,                                  /** 标准模块事件名称 */
    summary: traceSummary.提炼事件摘要(eventName, args),    /** 提炼后的单行摘要 */
  });
}
