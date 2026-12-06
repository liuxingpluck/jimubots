// @ts-check
/**
 * 积木 AI 前端竖线日志格式化工具（归属 ch_web_api 插件目录）：
 * 1. 核心职责：按本地自然日生成 web-YYYYMMDD.log 文件名，并按定宽对齐格式落盘前端操作记录；
 * 2. 核心导出：生成前端日志名称 / 格式化前端日志行（由 ch_web_api/ApiRoutes.js 调用）。
 */
import * as tracer from '../../trace/Tracer.ts';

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
    return tracer.FormatClockMs(new Date(rawTs));
  }
  if (typeof rawTs === 'string') {
    const clean = rawTs.trim();
    if (/^\d{2}:\d{2}:\d{2}\.\d{3}$/u.test(clean)) return clean;

    const parsedMs = Date.parse(clean);
    if (Number.isFinite(parsedMs)) {
      return tracer.FormatClockMs(new Date(parsedMs));
    }
  }
  return tracer.FormatClockMs(new Date());
}

/**
 * 按本地自然日生成前端日志文件名（web-YYYYMMDD.log）。
 * 调用方：由 src/plugins/ch_web_api/ApiRoutes.js（/api/health 与 POST /api/client-logs）调用。
 * 建议英文：getWebDailyLogFileName
 * @param {Date} [now] 时间对象（默认当前时刻）。
 * @returns {string} 按天切分的前端日志文件名。
 */
export function 生成前端日志名称(now = new Date()) {
  return `web-${tracer.FormatDateStamp({ date: now })}.log`;
}

/**
 * 格式化前端回传的单条竖线日志行，并严格限制单行长度上限防止滥用刷爆磁盘。
 * 调用方：由 src/plugins/ch_web_api/ApiRoutes.js（POST /api/client-logs）调用。
 * 建议英文：formatClientLogLine
 * @param {{
 *   readonly entry: Record<string, unknown>,
 *   readonly maxLineLength?: number,
 * }} input 单条前端日志记录与可选单行最大字符数（默认 500）。
 * @returns {string} 单行格式化后的竖线日志。
 */
export function 格式化前端日志行(input) {
  const entry = input.entry;
  let maxLen = 500;                                                            // 单行日志最大字符长度上限
  if (input.maxLineLength !== undefined && input.maxLineLength > 32) {
    maxLen = input.maxLineLength;
  }

  //==========================================================
  //  1. 清洗时钟、标签与来源/目标展示列
  //==========================================================
  const clock = 解析前端时钟(entry.ts);                                        // 固定 12 位本地毫秒时钟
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
  let rawHead = 'web';                                                         // 动作来源与目标拼接文本
  if (fromText.length > 0 && targetText.length > 0) {
    rawHead = `${fromText} -> ${targetText}`;
  }
  if (fromText.length > 0 && targetText.length === 0) {
    rawHead = fromText;
  }
  if (fromText.length === 0 && targetText.length > 0) {
    rawHead = targetText;
  }

  //==========================================================
  //  2. 定宽对齐拼装竖线行并执行最大长度安全截断
  //==========================================================
  const head = tracer.PadDisplayWidth({ text: rawHead, minWidth: HEAD_COLUMN_WIDTH });
  let cleanReason = 清洗日志片段(entry.reason);
  if (cleanReason.length === 0) {
    cleanReason = '前端操作记录';
  }
  const reasonCol = tracer.FormatReasonColumn(cleanReason);
  const detailText = 清洗日志片段(entry.detail);
  let detailSuffix = '';                                                       // 可选附加详情列
  if (detailText.length > 0) {
    detailSuffix = ` | ${detailText}`;
  }

  const line = `│ ${clock} ${tagCol}${head} | ${reasonCol}${detailSuffix}`;
  if (line.length > maxLen) {
    return `${line.slice(0, maxLen - 3)}...`;
  }
  return line;
}
