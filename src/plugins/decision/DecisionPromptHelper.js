// @ts-check
/**
 * 积木 AI 实时语音与会话地图智能决策提示词与 JSON 响应解析辅助模块（归属 decision 插件目录）：
 * 1. 维护标准决策动作清单与系统提示词，确保自然停顿（hold）与主题节点操作严格收敛为单行 JSON；
 * 2. 核心导出：REGISTERED_ACTIONS / DECISION_SYSTEM_PROMPT / 解析模型决策结果。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 系统支持的标准决策动作名称有序清单。 */
export const REGISTERED_ACTIONS = [
  'hold',
  'new_session',
  'fork_session',
  'append_session',
  'update_node',
  'strike_node',
  'stop_session',
];

/**
 * 决策模型系统提示词（严格要求输出单行 JSON 决策对象，且理解自然停顿思考）。
 */
export const DECISION_SYSTEM_PROMPT = [
  '你是积木 AI 实时语音与会话地图神经生长决策大脑。',
  '用户正在边说话边浏览/操作会话地图。请你结合「用户刚刚说的话」、「当前选中节点」与「近期会话地图节点清单」，'
  + '只输出一个严格 JSON 对象，绝不输出 Markdown 代码块或任何多余解释。',
  '',
  '允许的 action 仅限以下 7 种：',
  '1. "hold"：用户在自言自语思考、话没说完、或说了“让我先想一想/等一下/先别动/嗯…”等停顿信号，此时绝不执行任何动作！',
  '2. "new_session"：明确要开一个全新的独立主干问题或新话题。prompt 填整理后的清晰提问；可选填简短 title(<=20字)、note、aiPosition({x,y})。',
  '3. "fork_session"：要求从某个已有节点（或当前选中节点）分叉/延伸/开枝散叶探索子问题。targetSessionId 填父节点 20 位 ID，'
  + 'prompt 填分支问题，可选 title/aiPosition。',
  '4. "append_session"：继续在某个指定会话或当前会话里补充追问/修正要求。targetSessionId 填目标会话 ID，prompt 填补充消息。',
  '5. "update_node"：只修改已有节点的标题、备注或调整节点在地图上的位置，不触发模型聊天。targetSessionId 必填，可选 title/note/aiPosition。',
  '6. "strike_node"：用户说某个旧节点/旧方案作废、不要了、划掉它。targetSessionId 必填，struckReason 填简短原因（节点会保留在地图上并加上删除线）。',
  '7. "stop_session"：明确喊停正在运行中的某个旧任务/旧会话。targetSessionId 必填。',
  '',
  '严格 JSON 输出格式：',
  '{"action":"...","reason":"不超过25字原因","targetSessionId":"","title":"","prompt":"",'
  + '"note":"","struckReason":"","aiPosition":null}',
].join('\n');

/**
 * 从模型输出文本中提取首个 JSON 对象并规整成结构化决策字段。
 * 调用方：src/plugins/decision/Index.js（evaluateUtterance）。
 * 建议英文：parseDecisionOutput
 * @param {{ readonly rawText: string, readonly fallbackTranscript: string }} input 模型原始回复与原话兜底。
 * @returns {{
 *   readonly action: string,
 *   readonly reason: string,
 *   readonly targetSessionId: string,
 *   readonly title: string,
 *   readonly prompt: string,
 *   readonly note: string,
 *   readonly struckReason: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 * }} 规整后的结构化决策指令。
 */
export function 解析模型决策结果(input) {
  const cleaned = input.rawText.trim().replace(/^```json\s*/iu, '').replace(/^```\s*/iu, '').replace(/\s*```$/iu, '');
  let jsonCandidate = cleaned;
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    jsonCandidate = cleaned.slice(firstBrace, lastBrace + 1);
  }

  try {
    /** JSON.parse 解码后的原始对象 @type {unknown} */
    const decoded = JSON.parse(jsonCandidate);
    const obj = recordUtils.toPlainObject(decoded);
    let action = recordUtils.readStringField({ record: obj, keys: ['action'] }).toLowerCase();
    if (!REGISTERED_ACTIONS.includes(action)) {
      action = 'hold';
    }
    const reason = recordUtils.readStringField({ record: obj, keys: ['reason'] });
    const targetSessionId = recordUtils.readStringField({ record: obj, keys: ['targetSessionId', 'sessionId'] });
    const title = recordUtils.readStringField({ record: obj, keys: ['title'] });
    let prompt = recordUtils.readStringField({ record: obj, keys: ['prompt', 'text'] });
    if (prompt.length === 0 && (action === 'new_session' || action === 'fork_session' || action === 'append_session')) {
      prompt = input.fallbackTranscript;
    }
    const note = recordUtils.readStringField({ record: obj, keys: ['note'] });
    const struckReason = recordUtils.readStringField({ record: obj, keys: ['struckReason'] });

    /** @type {import('../../types/Types.ts').MapNodePosition | undefined} */
    let aiPosition;
    if (recordUtils.isPlainObject(obj.aiPosition)) {
      const pos = obj.aiPosition;
      if (
        typeof pos.x === 'number'
        && Number.isFinite(pos.x)
        && typeof pos.y === 'number'
        && Number.isFinite(pos.y)
      ) {
        aiPosition = { x: Math.round(pos.x), y: Math.round(pos.y) };
      }
    }

    return {
      action,
      reason,
      targetSessionId,
      title,
      prompt,
      note,
      struckReason,
      aiPosition,
    };
  } catch {
    return {
      action: 'hold',
      reason: '未能解析决策格式，保守保持等待',
      targetSessionId: '',
      title: '',
      prompt: input.fallbackTranscript,
      note: '',
      struckReason: '',
    };
  }
}
