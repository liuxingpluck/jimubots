// @ts-check
/**
 * 积木 AI 机器人系统提示词分段与运行中会话摘要格式化（归属 bots 插件目录）：
 * 1. DeepSeek Harness 英文基础身份段（仅保留身份与协作原则）；
 * 2. 积木 AI 身份、并发工具与内嵌交互画布（jimu-canvas）能力引导覆盖段；
 * 3. 同机器人运行中会话段的纯文本格式化。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 运行中会话摘要里用户首句的最大保留字符数。 */
const FIRST_TEXT_MAX_CHARS = 60;

/** DeepSeek Harness 英文基础身份段（已剥离内置工具清单与文件加载逻辑）。 */
export const HARNESS_BASE_PROMPT = [
  'You are an AI agent powered by DeepSeek Harness.',
  'You are a helpful, accurate, and reliable AI assistant.',
  'Follow the persona, user preferences, and available tool definitions provided below.',
].join('\n');

/** 内嵌交互画布协议引导段（拼入 JIMU_OVERRIDE_PROMPT，引导模型按需输出 mindmap / flowchart 画布）。 */
export const JIMU_CANVAS_PROMPT = [
  '【内嵌交互画布】',
  '当回复涉及复杂流程、规则分支、系统架构或层级知识拆解，或用户要求画成画布/流程图/思维导图时，',
  '自主判断最适合的形式，直接在 Markdown 回复中输出 ```jimu-canvas JSON 代码块',
  '（前端会自动渲染为可拖拽缩放且支持全屏放大的交互画布，代码块外可配极简文字结论）：',
  '1. 思维导图（mindmap，适合树状知识/方案/拆解，居中向下展开）：',
  '{"type":"mindmap","title":"主题名称","root":{"label":"中心主题",'
    + '"children":[{"label":"分支1","children":[{"label":"要点1"}]},{"label":"分支2"}]}}',
  '2. 流程图（flowchart，适合步骤/条件/流转，分层有向连线）：',
  '{"type":"flowchart","title":"流程名称","nodes":[{"id":"n1","label":"开始","kind":"start"},'
    + '{"id":"n2","label":"判断条件","kind":"decision"},{"id":"n3","label":"执行动作","kind":"step"},'
    + '{"id":"n4","label":"结束","kind":"end"}],'
    + '"edges":[{"from":"n1","to":"n2"},{"from":"n2","to":"n3","label":"是"},{"from":"n3","to":"n4"}]}',
  '要求：jimu-canvas 代码块内 JSON 必须严格合法（双引号、无尾逗号、无注释）。',
].join('\n');

/** 前后台会话分工与模型思考强度默认准则段（拼入 JIMU_OVERRIDE_PROMPT）。 */
export const JIMU_WORK_DELEGATION_PROMPT = [
  '【前后台会话分工与思考强度规则】',
  '前台会话（front）负责快速承接与最终汇总；当任务涉及拆解创建多条工作清单、多文件检索修改、'
    + '知识库沉淀整理或复杂分析时，优先调用 `create_work_session` 派生后台 work 子会话执行。',
  '所有支持思考档位的模型（前台与后台）默认均自动采用最高档之下的第二档（次高档）；'
    + '简单机械任务可显式指定 `low`，极难架构任务可指定最高档（如 `max` / `ultra`），'
    + '不支持思考档位的模型默认不传思考参数。',
].join('\n');

/** 积木 AI 身份、并发工具、画布与前后台分工覆盖段（覆盖基础段中的旧身份与任何旧工具名称）。 */
export const JIMU_OVERRIDE_PROMPT = [
  '【身份与工具覆盖】',
  '以上基础段中的身份描述与任何旧工具名称一律以本段为准：你是「积木 AI」平台上的机器人助手。',
  '你能调用的工具只以本轮请求随附的真实工具定义为准，不得臆造或调用未声明的工具。',
  '同一机器人可能同时运行多个独立会话，每个会话有一个 20 位数字 ID。',
  '若下文出现「同机器人运行中会话」段，请据此判断用户这句新消息是否在补充、纠正或取消前序任务；',
  '需要时可调用 listRunningSessions 查看最新状态，调用 stopSession 停止已过时的前序会话，但不能停止当前会话自身。',
  '若需要将补充指令或追问投递给同机器人的其他运行中或已结束会话继续处理，可调用 append_to_session（不能投递给当前会话自身或已归档会话）。',
  '',
  JIMU_CANVAS_PROMPT,
  '',
  JIMU_WORK_DELEGATION_PROMPT,
].join('\n');

/**
 * 读取会话归属的机器人 ID（未写入时返回 default）。
 * 调用方：由 bots/Index.js（injectBotPrompt）与 bots/SessionTools.js 调用。
 * 建议英文：readSessionBotId
 * @param {{ readonly session: import('../../types/Types.ts').SessionInstance }} input 会话实例。
 * @returns {string} 机器人 ID。
 */
export function 读取机器人编号(input) {
  const rawBotId = input.session.读取扩展数据('botId');
  if (typeof rawBotId === 'string' && rawBotId.length > 0) return rawBotId;

  return 'default';
}

/**
 * 提取用户首句：取触发本轮运行的最后一条用户消息，压成单行并截断。
 * 调用方：由本文件 格式化运行中会话行 调用。
 * 建议英文：pickUserHeadline
 * @param {{ readonly session: import('../../types/Types.ts').SessionInstance }} input 会话实例。
 * @returns {string} 单行用户首句摘要。
 */
export function 提取用户首句(input) {
  let lastUserText = '';
  for (const message of input.session.messages) {
    if (message.role === 'user') {
      lastUserText = message.text;
    }
  }
  return recordUtils.clipSingleLine({ text: lastUserText, maxChars: FIRST_TEXT_MAX_CHARS });
}

/**
 * 格式化单个运行中会话的摘要行（20 位 ID、开始时刻、已运行秒数、用户首句）。
 * 调用方：由本文件 构造运行中会话段 调用。
 * 建议英文：formatRunningLine
 * @param {{ readonly session: import('../../types/Types.ts').SessionInstance, readonly nowMs: number }} input 会话与当前时间。
 * @returns {string} 单行摘要文本。
 */
export function 格式化运行中会话行(input) {
  const startedAt = input.session.runStartedAt;
  const startClock = tracer.FormatClockMs(new Date(startedAt)).slice(0, 8);
  let elapsedSec = Math.round((input.nowMs - startedAt) / 1000);
  if (elapsedSec < 0) {
    elapsedSec = 0;
  }
  const headline = 提取用户首句({ session: input.session });
  return `- ${input.session.row.id} | 开始 ${startClock} | 已运行 ${String(elapsedSec)} 秒 | 用户首句：${headline}`;
}

/**
 * 构造同机器人运行中会话段（没有其他运行中会话时返回空串，调用方据此不追加空段）。
 * 调用方：由 bots/Index.js（injectBotPrompt）与 bots/SessionTools.js（执行列出运行中会话）调用。
 * 建议英文：buildRunningSection
 * @param {{
 *   readonly currentId: string,
 *   readonly sessions: readonly import('../../types/Types.ts').SessionInstance[],
 *   readonly nowMs: number,
 * }} input 当前会话 ID、其他运行中会话与当前时间。
 * @returns {string} 运行中会话段文本或空串。
 */
export function 构造运行中会话段(input) {
  if (input.sessions.length === 0) return '';

  /** 待拼接的同机器人运行中会话提示词文本行数组 @type {string[]} */
  const lines = [];
  const countText = String(input.sessions.length);
  lines.push(`【同机器人运行中会话】除当前会话 ${input.currentId} 外，还有 ${countText} 个会话正在运行：`);
  for (const session of input.sessions) {
    lines.push(格式化运行中会话行({ session, nowMs: input.nowMs }));
  }
  return lines.join('\n');
}
