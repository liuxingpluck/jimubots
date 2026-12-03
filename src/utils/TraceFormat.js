// @ts-check
/**
 * 积木 AI 总线竖线时间轴与事件追踪格式化工具：
 * 统一按「时间 + [标签] + 相对 src/ 文件:行号（定宽对齐）+ 调用方->目标（定宽对齐）+ 说明与耗时」排版，
 * 并将非平凡消息/参数摘要与可点击 JSON 快照路径单独折行缩进显示。
 */
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from './RecordUtils.js';
import * as tracePayloadStore from './TracePayloadStore.js';
import * as traceSummary from './TraceSummary.js';

/** 事件名列固定对齐宽度（EventTrace 兼容）。 */
const EVENT_COLUMN_WIDTH = 24;

/** 相对 src/ 路径:行号列固定宽度（保证主行与 [HANDLE] 子行严格竖向对齐）。 */
const LOC_COLUMN_WIDTH = 42;

/** 调用方 -> 目标列固定对齐宽度。 */
const HEAD_COLUMN_WIDTH = 40;

/** 理由说明列固定对齐宽度。 */
const REASON_COLUMN_WIDTH = 40;

/** 折行详情预览最大字符数（避免长消息横向撑爆编辑器视口）。 */
const DETAIL_PREVIEW_MAX_CHARS = 96;

/** [HANDLE] 子行前缀对齐总宽（与 "HH:mm:ss.SSS [TAG]   " 精确对齐，共 22 列）。 */
const HANDLE_PREFIX_ALIGNED = '  └─ [HANDLE]         ';

/** 源码根目录绝对路径（用于生成不含宿主机路径的相对入口源码位置）。 */
const SRC_ROOT_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

/** 抓取调用栈时需要跳过的总线自身相对路径集合。 */
const BUS_INTERNAL_PATHS = new Set([
  'Bus.ts',                       /** 总线门面自身 */
  'utils/TraceFormat.js',         /** 格式化与栈解析辅助文件 */
  'utils/TraceSummary.js',        /** 载荷摘要辅助文件 */
  'utils/TracePayloadStore.js',   /** 载荷 JSON 快照存储辅助文件 */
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

  if (rawFile.startsWith('file://')) {
    rawFile = url.fileURLToPath(rawFile);
  }
  return { filePath: path.resolve(rawFile), lineNo };
}

/**
 * 从原生 new Error().stack 中自动抓取首个业务调用点（相对 src/ 的正斜杠路径:行号）。
 * 建议英文：getCallerLocation
 * @param {{ readonly stackText: string | undefined, readonly rootDir: string }} input 堆栈文本与源码根目录。
 * @returns {string} 如 plugins/ch_web_api/ChatHelpers.js:218 的精确定位串。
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
export function 按显示宽度对齐(input) {
  const current = 计算显示宽度(input.text);
  if (current >= input.minWidth) return input.text;

  return `${input.text}${' '.repeat(input.minWidth - current)}`;
}

/**
 * 将相对 src/ 的文件:行号统一补齐到固定列宽（超长路径不截断以保留 VSCode 跳转链接）。
 * 建议英文：formatLocationColumn
 * @param {string} rawLoc 相对路径:行号。
 * @returns {string} 定宽对齐后的路径列。
 */
function 格式化路径列(rawLoc) {
  let cleanLoc = rawLoc.trim();
  if (cleanLoc.length === 0) {
    cleanLoc = '-';
  }
  return 按显示宽度对齐({ text: cleanLoc, minWidth: LOC_COLUMN_WIDTH });
}

/**
 * 为总线日志理由文本统一补齐标签+冒号空格前缀并做等宽列对齐。
 * 建议英文：formatReasonColumn
 * @param {string} rawReason 原始业务理由文本。
 * @returns {string} 带清晰标签前缀并对齐后的理由列文本。
 */
export function 格式化理由列(rawReason) {
  const trimmed = rawReason.trim();
  const prefixMatch = /^(初始化|说明|响应|监听|请求)：\s*(.*)$/u.exec(trimmed);
  let labeled = `说明： ${trimmed}`;
  if (prefixMatch !== null) {
    labeled = `${prefixMatch[1]}： ${prefixMatch[2]}`;
  }
  return 按显示宽度对齐({ text: labeled, minWidth: REASON_COLUMN_WIDTH });
}

/**
 * 拼装主行下方的缩进详情折行（含缩略正文与可选可点击 JSON 快照相对路径）。
 * 建议英文：appendDetailSubline
 * @param {{
 *   readonly mainLine: string,
 *   readonly detailText: string,
 *   readonly jsonRelPath: string,
 * }} input 已格式化的主日志行、详情摘要文本与可选 JSON 相对路径。
 * @returns {string} 合并后的单行或双行日志。
 */
function 拼接详情折行(input) {
  const clipped = traceSummary.截断预览文本({
    raw: input.detailText,
    maxChars: DETAIL_PREVIEW_MAX_CHARS,
  });
  /** @type {string[]} */
  const subParts = [];
  if (clipped.length > 0) {
    subParts.push(clipped);
  }
  if (input.jsonRelPath.length > 0) {
    subParts.push(`JSON: ${input.jsonRelPath}`);
  }
  if (subParts.length === 0) return input.mainLine;

  return `${input.mainLine}\n│   ├─ 详情：${subParts.join('  |  ')}`;
}

/**
 * 尝试将非平凡载荷保存为可点击 JSON 快照文件（禁用落盘或空载荷时直接返回空串）。
 * 建议英文：persistOptionalPayload
 * @param {{
 *   readonly kind: string,
 *   readonly target: string,
 *   readonly location: string,
 *   readonly reason: string,
 *   readonly info: Record<string, unknown>,
 * }} input 当前日志类别、目标、位置、说明与原始 info 对象。
 * @returns {string} 相对当前日志文件的 JSON 路径或空串。
 */
function 持久化可选载荷(input) {
  const logDir = 读取日志字段({ info: input.info, key: 'logDir' });
  if (logDir.length === 0) return '';

  const sessionId = 读取日志字段({ info: input.info, key: 'sessionId' });
  let rawArgs;
  if (Array.isArray(input.info.rawArgs)) {
    rawArgs = input.info.rawArgs;
  }
  let errText;
  if (typeof input.info.error === 'string') {
    errText = input.info.error;
  }
  return tracePayloadStore.保存载荷快照({
    logDir,
    sessionId,
    kind: input.kind,
    target: input.target,
    location: input.location,
    reason: input.reason,
    rawArgs,
    rawResult: input.info.rawResult,
    rawPayload: input.info.rawPayload,
    error: errText,
  });
}

/** 总线竖线日志条目格式表分派映射（统一：时间 + [标签] + 定宽相对路径:行号 + 定宽调用链 + 说明与耗时）。 */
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
    const loc = 格式化路径列(读取日志字段({ info, key: 'location' }));
    const head = 按显示宽度对齐({ text: 读取日志字段({ info, key: 'module' }), minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    return `│ ${formatClockMs()} [MOUNT]  ${loc} ${head} | ${reasonText} | ${tail}`;
  },
  /**
   * 格式化跨模块方法调用日志行（入参与返回值摘要及 JSON 链接自动单独折行缩进）。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  CALL: (info) => {
    const rawLoc = 读取日志字段({ info, key: 'location' });
    const loc = 格式化路径列(rawLoc);
    const rawHead = `${读取日志字段({ info, key: 'from' })} -> `
      + `${读取日志字段({ info, key: 'plugin' })}.${读取日志字段({ info, key: 'fn' })}`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const rawReason = 读取日志字段({ info, key: 'reason' });
    const reasonText = 格式化理由列(rawReason);
    const ms = 读取日志字段({ info, key: 'durationMs' });
    const mainLine = `│ ${formatClockMs()} [CALL]   ${loc} ${head} | ${reasonText} | 耗时 ${ms}ms`;

    const argsText = 读取日志字段({ info, key: 'argsSummary' });
    let detailText = `(${argsText}) -> ${读取日志字段({ info, key: 'outSummary' })}`;
    if (typeof info.error === 'string') {
      detailText = `(${argsText}) -> FAIL ${traceSummary.截断预览文本({ raw: info.error, maxChars: 60 })}`;
    }
    const jsonRelPath = 持久化可选载荷({ kind: 'CALL', target: rawHead, location: rawLoc, reason: rawReason, info });
    return 拼接详情折行({ mainLine, detailText, jsonRelPath });
  },
  /**
   * 格式化跨模块只读属性读取日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  READ: (info) => {
    const loc = 格式化路径列(读取日志字段({ info, key: 'location' }));
    const rawHead = `${读取日志字段({ info, key: 'from' })} -> `
      + `${读取日志字段({ info, key: 'plugin' })}.${读取日志字段({ info, key: 'key' })}`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const valText = 读取日志字段({ info, key: 'valSummary' });
    const mainLine = `│ ${formatClockMs()} [READ]   ${loc} ${head} | ${reasonText}`;
    return 拼接详情折行({ mainLine, detailText: `值 -> ${valText}`, jsonRelPath: '' });
  },
  /**
   * 格式化事件派发日志行（事件消息载荷摘要与 JSON 链接自动单独折行缩进）。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  EMIT: (info) => {
    const rawLoc = 读取日志字段({ info, key: 'location' });
    const loc = 格式化路径列(rawLoc);
    const rawHead = `${读取日志字段({ info, key: 'from' })} -> `
      + `${读取日志字段({ info, key: 'event' })} [${读取日志字段({ info, key: 'mode' })}]`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const rawReason = 读取日志字段({ info, key: 'reason' });
    const reasonText = 格式化理由列(rawReason);
    const mainLine = `│ ${formatClockMs()} [EMIT]   ${loc} ${head} | ${reasonText}`;

    const summary = 读取日志字段({ info, key: 'payloadSummary' });
    const jsonRelPath = 持久化可选载荷({ kind: 'EMIT', target: rawHead, location: rawLoc, reason: rawReason, info });
    return 拼接详情折行({ mainLine, detailText: summary, jsonRelPath });
  },
  /**
   * 格式化缩进事件处理日志行（与主行路径列、目标列、说明列严格纵向对齐）。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HANDLE: (info) => {
    let summary = traceSummary.提炼值摘要(info.result);
    if (typeof info.error === 'string') {
      summary = `FAIL ${traceSummary.截断预览文本({ raw: info.error, maxChars: 60 })}`;
    }
    const loc = 格式化路径列(读取日志字段({ info, key: 'location' }));
    const rawHead = `${读取日志字段({ info, key: 'module' })}.${读取日志字段({ info, key: 'handlerName' })}`;
    const head = 按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const ms = 读取日志字段({ info, key: 'durationMs' });
    return `│ ${HANDLE_PREFIX_ALIGNED}${loc} ${head} | ${reasonText} | 耗时 ${ms}ms -> ${summary}`;
  },
  /**
   * 格式化 HTTP 渠道入口请求日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HTTP: (info) => {
    const loc = 格式化路径列(读取日志字段({ info, key: 'location' }));
    const method = 读取日志字段({ info, key: 'method' });
    const urlPath = 读取日志字段({ info, key: 'url' });
    const moduleName = 读取日志字段({ info, key: 'module' });
    const head = 按显示宽度对齐({ text: `${method} ${urlPath} -> ${moduleName}`, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    return `│ ${formatClockMs()} [HTTP]   ${loc} ${head} | ${reasonText}`;
  },
  /**
   * 格式化单会话入口受理第 0 步轨迹日志行（真实入口 API、源码行号与经过函数链）。
   * @param {Record<string, unknown>} info 入口轨迹字段记录。
   * @returns {string} 格式化后的竖线日志。
   */
  ENTRY: (info) => {
    const loc = 格式化路径列(读取日志字段({ info, key: 'sourceLocation' }));
    const endpoint = 读取日志字段({ info, key: 'endpoint' });
    const moduleName = 读取日志字段({ info, key: 'module' });
    const head = 按显示宽度对齐({ text: `${endpoint} -> ${moduleName}`, minWidth: HEAD_COLUMN_WIDTH });
    const reasonText = 格式化理由列(读取日志字段({ info, key: 'reason' }));
    const chainText = 读取日志字段({ info, key: 'callChainText' });
    if (chainText.length > 0) {
      return `│ ${formatClockMs()} [ENTRY]  ${loc} ${head} | ${reasonText} | 链路：${chainText}`;
    }
    return `│ ${formatClockMs()} [ENTRY]  ${loc} ${head} | ${reasonText}`;
  },
};

/**
 * 统一格式化总线七类竖线时间轴日志行（MOUNT / CALL / READ / EMIT / HANDLE / HTTP / ENTRY）。
 * @param {{
 *   readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'HANDLE' | 'HTTP' | 'ENTRY',
 *   readonly info: Record<string, unknown>,
 * }} input 日志类别与格式化字段集合。
 * @returns {string} 单行或含缩进详情折行的竖线日志。
 */
export function formatBusLine(input) {
  return BUS_LINE_FORMATTERS[input.kind](input.info);
}

/**
 * 抓取当前调用点的相对 src/ 文件:行号（绝不返回宿主机绝对路径）。
 * 建议英文：captureEntrySourceLocation
 * @returns {string} 相对 src/ 的源码位置字符串。
 */
export function 捕捉入口源码位置() {
  return 抓取调用位置({ stackText: new Error().stack, rootDir: SRC_ROOT_DIR });
}

/**
 * 从 sessions.create 入参提取真实入站入口快照并格式化为首行 [ENTRY] 竖线日志。
 * 建议英文：formatOptionalEntryLine
 * @param {{ readonly args: readonly unknown[] }} input sessions.create 调用参数列表。
 * @returns {string} 格式化后的 [ENTRY] 日志行（未携带入口快照返回空串）。
 */
export function 格式化可选入口行(input) {
  const firstOpt = traceSummary.转为对象视图(input.args[0]);
  if (firstOpt === undefined) return '';

  let rawEntry = firstOpt.entryTrace;
  if (rawEntry === undefined) {
    const metaObj = traceSummary.转为对象视图(firstOpt.meta);
    if (metaObj !== undefined) rawEntry = metaObj.entryTrace;
  }
  const entry = traceSummary.规整入口追踪快照({ raw: rawEntry, fallbackChannel: 'inbound' });
  if (entry === undefined) return '';

  let moduleName = entry.channel;
  if (entry.sourceLocation.startsWith('plugins/')) {
    const afterPlugins = entry.sourceLocation.slice('plugins/'.length);
    const slashIdx = afterPlugins.indexOf('/');
    if (slashIdx > 0) moduleName = afterPlugins.slice(0, slashIdx);
  }
  return formatBusLine({
    kind: 'ENTRY',
    info: {
      sourceLocation: entry.sourceLocation,
      endpoint: entry.endpoint,
      module: moduleName,
      reason: `入口受理：${entry.endpoint}`,
      callChainText: entry.callChain.join(' -> '),
    },
  });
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
  return `│ ${clock} [SESSION] ${input.sessionId} | 新对话已切片记录 -> 详看 ${input.relativeLogPath}`;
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
  const clock = formatClockMs(clockDate);
  return JSON.stringify({
    ts: clockDate.toISOString(),
    clock,
    event: input.eventName,
    summary: traceSummary.提炼事件摘要({ eventName: input.eventName, args: input.args }),
  });
}
