// @ts-check
/**
 * 积木 AI 机器人系统提示词分段与运行中会话摘要格式化（归属 bots 插件目录）：
 * 1. DeepSeek Harness 英文基础身份段（仅保留身份与协作原则）；
 * 2. 积木 AI 身份与并发工具覆盖段；
 * 3. 同机器人运行中会话段的纯文本格式化。
 */
import * as traceFormat from '../../utils/TraceFormat.js';

/** 运行中会话摘要里用户首句的最大保留字符数。 */
const FIRST_TEXT_MAX_CHARS = 60;

/** DeepSeek Harness 英文基础身份段（已剥离内置工具清单与文件加载逻辑）。 */
export const HARNESS_BASE_PROMPT = [
  'You are an AI agent powered by DeepSeek Harness.',
  'You are a helpful, accurate, and reliable AI assistant.',
  'Follow the persona, user preferences, and available tool definitions provided below.',
].join('\n');

/** 积木 AI 身份与工具覆盖段（覆盖基础段中的旧身份与任何旧工具名称）。 */
export const JIMU_OVERRIDE_PROMPT = [
  '【身份与工具覆盖】',
  '以上基础段中的身份描述与任何旧工具名称一律以本段为准：你是「积木 AI」平台上的机器人助手。',
  '你能调用的工具只以本轮请求随附的真实工具定义为准，不得臆造或调用未声明的工具。',
  '同一机器人可能同时运行多个独立会话，每个会话有一个 20 位数字 ID。',
  '若下文出现「同机器人运行中会话」段，请据此判断用户这句新消息是否在补充、纠正或取消前序任务；',
  '需要时可调用 listRunningSessions 查看最新状态，调用 stopSession 停止已过时的前序会话，但不能停止当前会话自身。',
  '若需要将补充指令或追问投递给同机器人的其他运行中或已结束会话继续处理，可调用 append_to_session（不能投递给当前会话自身或已归档会话）。',
].join('\n');

/**
 * 读取会话归属的机器人 ID（未写入时返回 default）。
 * 建议英文：readSessionBotId
 * @param {{ readonly session: import('../../Types.ts').SessionInstance }} input 会话实例。
 * @returns {string} 机器人 ID。
 */
export function 读取机器人编号(input) {
  const rawBotId = input.session.读取扩展数据('botId');
  if (typeof rawBotId === 'string' && rawBotId.length > 0) return rawBotId;

  return 'default';
}

/**
 * 提取用户首句：取触发本轮运行的最后一条用户消息，压成单行并截断。
 * 建议英文：pickUserHeadline
 * @param {{ readonly session: import('../../Types.ts').SessionInstance }} input 会话实例。
 * @returns {string} 单行用户首句摘要。
 */
export function 提取用户首句(input) {
  let lastUserText = '';
  for (const message of input.session.messages) {
    if (message.role === 'user') {
      lastUserText = message.text;
    }
  }
  const singleLine = lastUserText.replace(/\s+/gu, ' ').trim();
  if (singleLine.length <= FIRST_TEXT_MAX_CHARS) return singleLine;

  return `${singleLine.slice(0, FIRST_TEXT_MAX_CHARS)}…`;
}

/**
 * 格式化单个运行中会话的摘要行（20 位 ID、开始时刻、已运行秒数、用户首句）。
 * 建议英文：formatRunningLine
 * @param {{ readonly session: import('../../Types.ts').SessionInstance, readonly nowMs: number }} input 会话与当前时间。
 * @returns {string} 单行摘要文本。
 */
export function 格式化运行中会话行(input) {
  const startedAt = input.session.runStartedAt;
  const startClock = traceFormat.formatClockMs(new Date(startedAt)).slice(0, 8);
  let elapsedSec = Math.round((input.nowMs - startedAt) / 1000);
  if (elapsedSec < 0) {
    elapsedSec = 0;
  }
  const headline = 提取用户首句({ session: input.session });
  return `- ${input.session.row.id} | 开始 ${startClock} | 已运行 ${String(elapsedSec)} 秒 | 用户首句：${headline}`;
}

/**
 * 构造同机器人运行中会话段（没有其他运行中会话时返回空串，调用方据此不追加空段）。
 * 建议英文：buildRunningSection
 * @param {{
 *   readonly currentId: string,
 *   readonly sessions: readonly import('../../Types.ts').SessionInstance[],
 *   readonly nowMs: number,
 * }} input 当前会话 ID、其他运行中会话与当前时间。
 * @returns {string} 运行中会话段文本或空串。
 */
export function 构造运行中会话段(input) {
  if (input.sessions.length === 0) return '';

  /** @type {string[]} */
  const lines = [];
  const countText = String(input.sessions.length);
  lines.push(`【同机器人运行中会话】除当前会话 ${input.currentId} 外，还有 ${countText} 个会话正在运行：`);
  for (const session of input.sessions) {
    lines.push(格式化运行中会话行({ session, nowMs: input.nowMs }));
  }
  return lines.join('\n');
}
