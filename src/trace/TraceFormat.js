// @ts-check
/**
 * 积木 AI 总线竖线时间轴、时钟日期戳与事件追踪格式化工具（归属 src/trace/）：
 * 1. 已并入原 TraceStack.js 全部时钟/日期/补零/耗时工具，消除碎片文件；
 * 2. 核心优化：支持直接消费 StaticCallMap 预计算的 42+40+40 定宽前缀列（cols），
 *    让运行期 99% 静态 Bus 调用免去逐字计算 Unicode 列宽与理由正则拆解；
 * 3. 核心导出：padDigits / formatDateStamp / formatClockMs / getDailyLogFileName /
 *    formatElapsedMs / padDisplayWidth / formatReasonColumn / formatBusLine / formatOptionalEntryLine。
 */
import * as recordUtils from '../utils/RecordUtils.js';
import * as tracePayloadStore from './TracePayloadStore.js';
import * as traceSummary from './TraceSummary.js';

/** 相对 src/ 路径:行号列固定宽度（保证主行与 [HANDLE] 子行严格竖向对齐）。 */
const LOC_COLUMN_WIDTH = 42;

/** 调用方 -> 目标列固定对齐宽度。 */
const HEAD_COLUMN_WIDTH = 40;

/** 理由说明列固定对齐宽度。 */
const REASON_COLUMN_WIDTH = 40;

/** 折行详情预览最大字符数（避免长消息横向撑爆编辑器视口，同时完整展示工具清单）。 */
const DETAIL_PREVIEW_MAX_CHARS = 160;

/** [HANDLE] 返回字符串摘要最大保留字符数（确保落库与提示词注入摘要完整可读）。 */
const HANDLE_RESULT_MAX_CHARS = 120;

/** [HANDLE] 子行前缀对齐总宽（与 "HH:mm:ss.SSS [TAG]   " 精确对齐，共 22 列）。 */
const HANDLE_PREFIX_ALIGNED = '  └─ [HANDLE]         ';

/**
 * 将两位或三位整数左补零为固定长度字符串。
 * @param {{ readonly value: number, readonly width: number }} input 非负整数与目标最小宽度。
 * @returns {string} 补零后的数字字符串。
 */
export function padDigits(input) {
  return String(input.value).padStart(input.width, '0');
}

/**
 * 按本地自然日格式化日期串（YYYYMMDD 或带分隔符 YYYY-MM-DD）。
 * @param {{ readonly date?: Date, readonly separator?: string }} [input] 可选基准时间与年月日分隔符。
 * @returns {string} 格式化后的本地日期字符串。
 */
export function formatDateStamp(input = {}) {
  const targetDate = input.date ?? new Date();
  const sep = input.separator ?? '';
  const yyyy = String(targetDate.getFullYear());
  const mm = padDigits({ value: targetDate.getMonth() + 1, width: 2 });
  const dd = padDigits({ value: targetDate.getDate(), width: 2 });
  return `${yyyy}${sep}${mm}${sep}${dd}`;
}

/**
 * 格式化本地时分秒毫秒时间戳（HH:mm:ss.SSS）。
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 固定 12 位时钟字符串。
 */
export function formatClockMs(now = new Date()) {
  const hh = padDigits({ value: now.getHours(), width: 2 });
  const mm = padDigits({ value: now.getMinutes(), width: 2 });
  const ss = padDigits({ value: now.getSeconds(), width: 2 });
  const ms = padDigits({ value: now.getMilliseconds(), width: 3 });
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * 按本地自然日生成总线日志文件名（jimu-YYYYMMDD.log）。
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 按天切分的日志文件名。
 */
export function getDailyLogFileName(now = new Date()) {
  return `jimu-${formatDateStamp({ date: now })}.log`;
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
 * 计算混合中英文文本的等宽终端显示宽度（ASCII 计 1，宽字符计 2）。
 * @param {string} text 待测文本。
 * @returns {number} 终端显示列宽。
 */
function getDisplayWidth(text) {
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
 * @param {{ readonly text: string, readonly minWidth: number }} input 原始文本与目标最小宽度。
 * @returns {string} 右补空格后的字符串。
 */
export function padDisplayWidth(input) {
  const current = getDisplayWidth(input.text);
  if (current >= input.minWidth) return input.text;

  return `${input.text}${' '.repeat(input.minWidth - current)}`;
}

/**
 * 为总线日志理由文本统一补齐标签+冒号空格前缀并做等宽列对齐。
 * @param {string} rawReason 原始业务理由文本。
 * @returns {string} 带清晰标签前缀并对齐后的理由列文本。
 */
export function formatReasonColumn(rawReason) {
  const trimmed = rawReason.trim();
  const prefixMatch = /^(初始化|说明|响应|监听|请求)：\s*(.*)$/u.exec(trimmed);
  let labeled = `说明： ${trimmed}`;
  if (prefixMatch !== null) {
    labeled = `${prefixMatch[1]}： ${prefixMatch[2]}`;
  }
  return padDisplayWidth({ text: labeled, minWidth: REASON_COLUMN_WIDTH });
}

/**
 * 按需拼装 42+40+40 定宽前缀列；若 StaticCallMap 已预计算则直接 O(1) 返回。
 * @param {{
 *   readonly info: Record<string, unknown>,
 *   readonly locKey?: string,
 *   readonly buildHead: () => string,
 * }} input 日志字段记录、可选位置键名及动态调用链构建器。
 * @returns {string} 定宽对齐后的「路径 调用链 | 理由」前缀列字符串。
 */
function resolvePrefixColumns(input) {
  const precomputed = recordUtils.readStringField({ record: input.info, keys: ['cols'] });
  if (precomputed.length > 0) return precomputed;

  const rawLoc = recordUtils.readStringField({ record: input.info, keys: [input.locKey ?? 'location'] });
  let cleanLoc = '-';
  if (rawLoc.length > 0) cleanLoc = rawLoc;
  const locCol = padDisplayWidth({ text: cleanLoc, minWidth: LOC_COLUMN_WIDTH });
  const headCol = padDisplayWidth({ text: input.buildHead(), minWidth: HEAD_COLUMN_WIDTH });
  const reasonCol = formatReasonColumn(recordUtils.readStringField({ record: input.info, keys: ['reason'] }));
  return `${locCol} ${headCol} | ${reasonCol}`;
}

/**
 * 拼装主行下方的缩进详情折行（含缩略正文与可选可点击 JSON 快照相对路径）。
 * @param {{
 *   readonly mainLine: string,
 *   readonly detailText: string,
 *   readonly jsonRelPath: string,
 * }} input 已格式化的主日志行、详情摘要文本与可选 JSON 相对路径。
 * @returns {string} 合并后的单行或双行日志。
 */
function appendDetailSubline(input) {
  const clipped = recordUtils.clipSingleLine({ text: input.detailText, maxChars: DETAIL_PREVIEW_MAX_CHARS });
  /** 详情折行中待按竖线拼接的片段数组 @type {string[]} */
  const subParts = [];
  if (clipped.length > 0) subParts.push(clipped);
  if (input.jsonRelPath.length > 0) subParts.push(`JSON: ${input.jsonRelPath}`);
  if (subParts.length === 0) return input.mainLine;

  return `${input.mainLine}\n│   ├─ 详情：${subParts.join('  |  ')}`;
}

/**
 * 尝试将非平凡载荷保存为可点击 JSON 快照文件（禁用落盘或空载荷时直接返回空串）。
 * @param {{
 *   readonly kind: string,
 *   readonly target: string,
 *   readonly location: string,
 *   readonly reason: string,
 *   readonly info: Record<string, unknown>,
 * }} input 当前日志类别、目标、位置、说明与原始 info 对象。
 * @returns {string} 相对当前日志文件的 JSON 路径或空串。
 */
function persistOptionalPayload(input) {
  const logDir = recordUtils.readStringField({ record: input.info, keys: ['logDir'] });
  if (logDir.length === 0) return '';

  const sessionId = recordUtils.readStringField({ record: input.info, keys: ['sessionId'] });
  let rawArgs;
  if (Array.isArray(input.info.rawArgs)) rawArgs = input.info.rawArgs;
  let errText;
  if (typeof input.info.error === 'string') errText = input.info.error;
  return tracePayloadStore.savePayloadSnapshot({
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

/**
 * 从日志参数对象读取字符串字段（快捷别名）。
 * @param {Record<string, unknown>} info 日志参数记录。
 * @param {string} key 字段键名。
 * @returns {string} 字符串值。
 */
function textOf(info, key) {
  return recordUtils.readStringField({ record: info, keys: [key] });
}

/** 总线竖线日志条目格式表分派映射（优先直出预计算定宽列，零算宽开销）。 */
const BUS_LINE_FORMATTERS = {
  /**
   * 格式化挂载日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  MOUNT: (info) => {
    let tail = `耗时 ${textOf(info, 'durationMs')}ms`;
    if (typeof info.error === 'string') {
      tail = `FAIL ${recordUtils.clipSingleLine({ text: info.error, maxChars: 60 })}`;
    }
    const prefix = resolvePrefixColumns({ info, buildHead: () => textOf(info, 'module') });
    return `│ ${formatClockMs()} [MOUNT]  ${prefix} | ${tail}`;
  },
  /**
   * 格式化跨插件方法调用日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  CALL: (info) => {
    const rawHead = `${textOf(info, 'from')} -> ${textOf(info, 'plugin')}.${textOf(info, 'fn')}`;
    const prefix = resolvePrefixColumns({ info, buildHead: () => rawHead });
    const ms = textOf(info, 'durationMs');
    const mainLine = `│ ${formatClockMs()} [CALL]   ${prefix} | 耗时 ${ms}ms`;

    const argsText = textOf(info, 'argsSummary');
    let detailText = `(${argsText}) -> ${textOf(info, 'outSummary')}`;
    if (typeof info.error === 'string') {
      detailText = `(${argsText}) -> FAIL ${recordUtils.clipSingleLine({ text: info.error, maxChars: 60 })}`;
    }
    const jsonRelPath = persistOptionalPayload({
      kind: 'CALL',
      target: rawHead,
      location: textOf(info, 'location'),
      reason: textOf(info, 'reason'),
      info,
    });
    return appendDetailSubline({ mainLine, detailText, jsonRelPath });
  },
  /**
   * 格式化跨插件只读属性读取日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  READ: (info) => {
    const prefix = resolvePrefixColumns({
      info,
      buildHead: () => `${textOf(info, 'from')} -> ${textOf(info, 'plugin')}.${textOf(info, 'key')}`,
    });
    const mainLine = `│ ${formatClockMs()} [READ]   ${prefix}`;
    return appendDetailSubline({ mainLine, detailText: `值 -> ${textOf(info, 'valSummary')}`, jsonRelPath: '' });
  },
  /**
   * 格式化事件派发日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  EMIT: (info) => {
    const rawHead = `${textOf(info, 'from')} -> ${textOf(info, 'event')} [${textOf(info, 'mode')}]`;
    const prefix = resolvePrefixColumns({ info, buildHead: () => rawHead });
    const mainLine = `│ ${formatClockMs()} [EMIT]   ${prefix}`;
    const jsonRelPath = persistOptionalPayload({
      kind: 'EMIT',
      target: rawHead,
      location: textOf(info, 'location'),
      reason: textOf(info, 'reason'),
      info,
    });
    return appendDetailSubline({ mainLine, detailText: textOf(info, 'payloadSummary'), jsonRelPath });
  },
  /**
   * 格式化缩进事件处理日志行。
   * @param {Record<string, unknown>} info 监听日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HANDLE: (info) => {
    let summary = traceSummary.summarizeValue(info.result);
    if (typeof info.result === 'string') {
      summary = `"${recordUtils.clipSingleLine({ text: info.result, maxChars: HANDLE_RESULT_MAX_CHARS })}"`;
    }
    if (typeof info.error === 'string') {
      summary = `FAIL ${recordUtils.clipSingleLine({ text: info.error, maxChars: 60 })}`;
    }
    const prefix = resolvePrefixColumns({
      info,
      buildHead: () => `${textOf(info, 'module')}.${textOf(info, 'handlerName')}`,
    });
    const eventName = textOf(info, 'event');
    let eventPart = '';
    if (eventName.length > 0) eventPart = ` | 响应=${eventName}`;
    const ms = textOf(info, 'durationMs');
    return `│ ${HANDLE_PREFIX_ALIGNED}${prefix}${eventPart} | 耗时 ${ms}ms -> ${summary}`;
  },
  /**
   * 格式化 HTTP 渠道入口请求日志行。
   * @param {Record<string, unknown>} info 日志参数记录。
   * @returns {string} 格式化后的竖线日志。
   */
  HTTP: (info) => {
    const prefix = resolvePrefixColumns({
      info,
      buildHead: () => `${textOf(info, 'method')} ${textOf(info, 'url')} -> ${textOf(info, 'module')}`,
    });
    return `│ ${formatClockMs()} [HTTP]   ${prefix}`;
  },
  /**
   * 格式化单会话入口受理第 0 步轨迹日志行。
   * @param {Record<string, unknown>} info 入口轨迹字段记录。
   * @returns {string} 格式化后的竖线日志。
   */
  ENTRY: (info) => {
    const prefix = resolvePrefixColumns({
      info,
      locKey: 'sourceLocation',
      buildHead: () => `${textOf(info, 'endpoint')} -> ${textOf(info, 'module')}`,
    });
    const chainText = textOf(info, 'callChainText');
    if (chainText.length > 0) {
      return `│ ${formatClockMs()} [ENTRY]  ${prefix} | 链路：${chainText}`;
    }
    return `│ ${formatClockMs()} [ENTRY]  ${prefix}`;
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
 * 从 sessions.create 入参提取真实入站入口快照并格式化为首行 [ENTRY] 竖线日志。
 * @param {{ readonly args: readonly unknown[] }} input sessions.create 调用参数列表。
 * @returns {string} 格式化后的 [ENTRY] 日志行（未携带入口快照返回空串）。
 */
export function formatOptionalEntryLine(input) {
  const firstOpt = input.args[0];
  if (!recordUtils.isPlainObject(firstOpt)) return '';

  let rawEntry = firstOpt.entryTrace;
  if (rawEntry === undefined && recordUtils.isPlainObject(firstOpt.meta)) {
    rawEntry = firstOpt.meta.entryTrace;
  }
  const entry = traceSummary.normalizeEntryTrace({ raw: rawEntry, fallbackChannel: 'inbound' });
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
