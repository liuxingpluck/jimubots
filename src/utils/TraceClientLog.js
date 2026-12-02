// @ts-check
/**
 * 积木 AI 前端竖线日志格式化工具（供 ch_web_api /api/client-logs 调用）：
 * 负责生成每日 web-YYYYMMDD.log 文件名并按定宽对齐格式落盘前端操作记录。
 */
import * as traceFormat from './TraceFormat.js';

/** 前端日志目标列对齐宽度。 */
const HEAD_COLUMN_WIDTH = 40;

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
    return traceFormat.formatClockMs(new Date(rawTs));
  }
  if (typeof rawTs === 'string') {
    const clean = rawTs.trim();
    if (/^\d{2}:\d{2}:\d{2}\.\d{3}$/u.test(clean)) return clean;

    const parsedMs = Date.parse(clean);
    if (Number.isFinite(parsedMs)) {
      return traceFormat.formatClockMs(new Date(parsedMs));
    }
  }
  return traceFormat.formatClockMs(new Date());
}

/**
 * 按本地自然日生成前端日志文件名（web-YYYYMMDD.log）。
 * 建议英文：getWebDailyLogFileName
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 按天切分的前端日志文件名。
 */
export function 生成前端日志名称(now = new Date()) {
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `web-${String(now.getFullYear())}${mm}${dd}.log`;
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

  const head = traceFormat.按显示宽度对齐({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
  let cleanReason = 清洗日志片段(entry.reason);
  if (cleanReason.length === 0) {
    cleanReason = '前端操作记录';
  }
  const reasonCol = traceFormat.格式化理由列(cleanReason);
  const detailText = 清洗日志片段(entry.detail);
  let detailSuffix = '';
  if (detailText.length > 0) {
    detailSuffix = ` | ${detailText}`;
  }

  const line = `│ ${clock} ${tagCol}${head} | ${reasonCol}${detailSuffix}`;
  if (line.length > maxLen) {
    return `${line.slice(0, maxLen - 3)}...`;
  }
  return line;
}
