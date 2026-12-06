// @ts-check
/**
 * 积木 AI 会话人类可读审计 Markdown 纯渲染工具（归属 bots 插件目录）：
 * 1. 核心职责：将单场会话元信息、分段系统提示词链接清单、本轮可见工具列表及完整对话与工具调用时间轴
 *    排版为直观易读的 Markdown 审计正文；
 * 2. 安全边界：所有文本先经 RecordUtils.scrubSecretText 脱敏，自适应反引号围栏包裹代码块，严禁泄露宿主机路径；
 * 3. 核心导出：resolveSessionDayText / sanitizeCallId / MAX_TOOL_RESULT_PREVIEW_CHARS /
 *    renderSessionAuditMarkdown（由同目录 SessionReadableDoc.js 独占调用）。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 主文档单条工具返回预览最大字符数（超出后截取前 3000 字并链接到外部 .txt 文件）。 */
export const MAX_TOOL_RESULT_PREVIEW_CHARS = 3000;

/** 机器人文件安全白名单正则（字母、数字、下划线与连字符，防止目录穿越）。 */
export const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/** 合法单段工具调用 ID 安全字符白名单正则。 */
const SAFE_CALL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;

/** 会话类型到中文标签的可读映射表。 */
const KIND_LABEL_MAP = {
  front: '前台 front',
  work: '后台 work',
};

/**
 * 归一化推导会话归属自然日目录名（YYYY-MM-DD）：优先取 20 位 ID 前 8 位保证跨午夜与多环节一致。
 * 调用方：由本文件、SessionReadableDoc.js 与 session-store/ChatArchive.js 统一使用。
 * @param {{ readonly sessionId: string, readonly fallbackTimestampMs?: number }} input 会话编号与可选兜底时间戳。
 * @returns {string} YYYY-MM-DD 本地自然日字符串。
 */
export function resolveSessionDayText(input) {
  if (recordUtils.ID20_RE.test(input.sessionId)) {
    const sid = input.sessionId;
    return `${sid.slice(0, 4)}-${sid.slice(4, 6)}-${sid.slice(6, 8)}`;
  }
  let targetMs = Date.now();
  if (typeof input.fallbackTimestampMs === 'number' && Number.isFinite(input.fallbackTimestampMs)) {
    targetMs = input.fallbackTimestampMs;
  }
  return tracer.FormatDateStamp({ date: new Date(targetMs), separator: '-' });
}

/**
 * 规整工具调用 ID 为安全单段文件名片段（防斜杠与路径穿越注入，并避免不同恶意 ID 碰撞）。
 * @param {{ readonly callId: string, readonly seq: number, readonly usedNames: Map<string, string> }} input 原始 ID 与序号。
 * @returns {string} 安全文件名片段。
 */
export function sanitizeToolCallIdForFile(input) {
  const existing = input.usedNames.get(input.callId);
  if (existing !== undefined) return existing;

  let candidate = input.callId;
  if (!SAFE_CALL_ID_RE.test(candidate)) {
    candidate = input.callId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 56);
    if (candidate.length === 0) {
      candidate = `call_${String(input.seq)}`;
    }
  }
  const taken = new Set(input.usedNames.values());
  if (taken.has(candidate)) {
    candidate = `${candidate.slice(0, 48)}_${String(input.seq)}`;
  }
  input.usedNames.set(input.callId, candidate);
  return candidate;
}

/**
 * 清洗 Markdown 表格单元格文本（转义竖线并折叠换行为空格）。
 * @param {string} rawText 原始文本。
 * @returns {string} 单行安全单元格文本。
 */
function escapeTableCell(rawText) {
  return recordUtils.scrubSecretText({ text: rawText })
    .replace(/[\r\n]+/gu, ' ')
    .replaceAll('|', '\\|')
    .trim();
}

/**
 * 选用比正文最长连续反引号多 1 个的动态围栏输出代码块，避免内嵌三反引号打断文档结构。
 * @param {{ readonly lang: string, readonly content: string }} input 代码语言标注与原始正文。
 * @returns {string} 完整 Markdown 围栏代码块。
 */
function formatCodeFence(input) {
  const scrubbed = recordUtils.scrubSecretText({ text: input.content });
  let maxTicks = 2;
  for (const match of scrubbed.matchAll(/`+/gu)) {
    if (match[0].length > maxTicks) {
      maxTicks = match[0].length;
    }
  }
  const fence = '`'.repeat(maxTicks + 1);
  return `${fence}${input.lang}\n${scrubbed}\n${fence}`;
}

/**
 * 渲染主 Markdown 文档第 1 节：顶部会话元信息表（完整保留 max 思考强度原文）。
 * @param {{
 *   readonly sessionId: string,
 *   readonly kind: string,
 *   readonly forkFromSessionId: string,
 *   readonly botId: string,
 *   readonly botName: string,
 *   readonly model: string,
 *   readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 *   readonly workspaceId: string,
 *   readonly channel: string,
 *   readonly state: string,
 *   readonly steps: number,
 * }} meta 会话元数据快照。
 * @returns {string[]} Markdown 表格文本行数组。
 */
function renderMetadataSection(meta) {
  let kindLabel = meta.kind;
  if (Object.hasOwn(KIND_LABEL_MAP, meta.kind)) {
    kindLabel = KIND_LABEL_MAP[/** @type {keyof typeof KIND_LABEL_MAP} */ (meta.kind)];
  }
  if (kindLabel.length === 0) {
    kindLabel = KIND_LABEL_MAP.front;
  }
  let parentText = '无';
  if (meta.forkFromSessionId.length > 0) {
    parentText = `\`${meta.forkFromSessionId}\``;
  }
  let botDisplay = meta.botId;
  if (meta.botName.length > 0 && meta.botName !== meta.botId) {
    botDisplay = `${meta.botName} (${meta.botId})`;
  }
  let modelText = '未指定';
  if (meta.model.length > 0) {
    modelText = meta.model;
  }
  let wsText = 'default';
  if (meta.workspaceId.length > 0) {
    wsText = meta.workspaceId;
  }
  let chanText = 'app';
  if (meta.channel.length > 0) {
    chanText = meta.channel;
  }
  return [
    `# 会话详细审计：${escapeTableCell(meta.botId)} / ${meta.sessionId}`,
    '',
    '## 1. 会话元信息',
    '',
    '| 字段 | 值 |',
    '| :--- | :--- |',
    `| 会话 ID | \`${meta.sessionId}\` |`,
    `| 会话类型（前台 front / 后台 work） | ${escapeTableCell(kindLabel)} |`,
    `| 父会话 ID | ${parentText} |`,
    `| 机器人 | ${escapeTableCell(botDisplay)} |`,
    `| 模型 | ${escapeTableCell(modelText)} |`,
    `| 思考强度（thinkingEffort） | \`${meta.thinkingEffort}\` |`,
    `| 工作区 | ${escapeTableCell(wsText)} |`,
    `| 渠道 | ${escapeTableCell(chanText)} |`,
    `| 当前状态 | ${escapeTableCell(meta.state)} |`,
    `| 步数 | ${String(meta.steps)} |`,
    '',
  ];
}

/**
 * 渲染主 Markdown 文档第 2 节（注入的系统提示词链接化清单）与第 3 节（本轮可见工具列表）。
 * @param {{
 *   readonly stepPrompts: readonly {
 *     readonly step: number,
 *     readonly promptRelPath: string,
 *     readonly totalChars: number,
 *     readonly reusedFromStep?: number,
 *     readonly segments: readonly import('../../types/Types.ts').PromptSegmentRecord[],
 *   }[],
 *   readonly visibleTools?: readonly string[],
 *   readonly isFallback: boolean,
 * }} input 各步提示词快照清单、本轮可见工具名称清单与是否历史回溯模式。
 * @returns {string[]} Markdown 文本行数组。
 */
function renderPromptsAndToolsSections(input) {
  /** 待拼装的系统提示词与工具节文本行数组 @type {string[]} */
  const lines = ['## 2. 注入的系统提示词清单', ''];
  if (input.stepPrompts.length === 0) {
    lines.push('- 未捕获实时 System Prompt 磁盘快照（历史会话动态回溯渲染）。', '');
  }
  for (const record of input.stepPrompts) {
    let reuseNote = '';
    if (record.reusedFromStep !== undefined) {
      reuseNote = `，与第 ${String(record.reusedFromStep)} 步一致，复用快照`;
    }
    lines.push(
      `### 第 ${String(record.step)} 步（总计 ${String(record.totalChars)} 字符${reuseNote}）`,
      `[查看本步完整合并 System Prompt](${record.promptRelPath})`,
      '',
    );
    if (record.segments.length > 0) {
      lines.push('| 顺序 | 分段名称 | 来源路径 | 字符数 |', '| :--- | :--- | :--- | :--- |');
      for (const seg of record.segments) {
        lines.push(
          `| ${String(seg.order)} | \`${escapeTableCell(seg.name)}\` | \`${escapeTableCell(seg.path)}\``
            + ` | ${String(seg.chars)} |`,
        );
      }
      lines.push('');
    }
  }

  lines.push('## 3. 本轮可见工具列表', '');
  if (input.visibleTools === undefined) {
    let fallbackHint = '暂未采集本轮工具声明列表。';
    if (input.isFallback) {
      fallbackHint = '历史会话未落盘实时工具声明清单，实际调用记录见下方对话时间轴。';
    }
    lines.push(`- 可见工具总数：未知（${fallbackHint}）`, '');
    return lines;
  }
  lines.push(`- 可见工具总数：${String(input.visibleTools.length)}`);
  if (input.visibleTools.length === 0) {
    lines.push('- 工具名称清单：无', '');
    return lines;
  }
  const formattedNames = input.visibleTools.map((name) => `\`${escapeTableCell(name)}\``).join('、');
  lines.push(`- 工具名称清单：${formattedNames}`, '');
  return lines;
}

/**
 * 渲染单次工具执行结果与超长外部文本链接（超出 3000 字符仅保留前 3000 字预览）。
 * @param {{
 *   readonly resultMsg: import('../../types/Types.ts').SessionMessage,
 *   readonly externalRelPath?: string,
 * }} input 工具结果消息与可选完整文件相对路径。
 * @returns {string[]} 结果状态与代码块行数组。
 */
function renderToolOutcomeLines(input) {
  let statusText = '成功';
  if (input.resultMsg.isError === true) {
    statusText = '失败';
  }
  const fullText = recordUtils.scrubSecretText({ text: input.resultMsg.text });
  const lines = [`- **执行状态**：${statusText}`, ''];
  if (fullText.length > MAX_TOOL_RESULT_PREVIEW_CHARS) {
    const preview = `${fullText.slice(0, MAX_TOOL_RESULT_PREVIEW_CHARS)}\n`
      + `...（主文档仅保留前 ${String(MAX_TOOL_RESULT_PREVIEW_CHARS)} 字预览，完整共 ${String(fullText.length)} 字符）`;
    lines.push(formatCodeFence({ lang: 'text', content: preview }), '');
    if (input.externalRelPath !== undefined && input.externalRelPath.length > 0) {
      lines.push(`[查看完整工具返回](${input.externalRelPath})`, '');
    }
    return lines;
  }
  lines.push(formatCodeFence({ lang: 'text', content: fullText }), '');
  return lines;
}

/**
 * 渲染主 Markdown 文档第 4 节：按真实时间顺序排版的用户输入、助手输出、工具调用及执行结果时间轴。
 * @param {{
 *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
 *   readonly externalToolFiles: ReadonlyMap<string, string>,
 * }} input 会话消息列表与超长工具结果相对路径映射。
 * @returns {string[]} Markdown 时间轴行数组。
 */
function renderTimelineSection(input) {
  const lines = ['## 4. 完整对话与工具调用时间轴', ''];
  if (input.messages.length === 0) {
    lines.push('（暂无对话消息记录）', '');
    return lines;
  }

  /** 按工具调用 ID 索引的匹配结果映射
   * @type {Map<string, { readonly msg: import('../../types/Types.ts').SessionMessage, readonly index: number }>} */
  const resultByCallId = new Map();
  for (let idx = 0; idx < input.messages.length; idx += 1) {
    const item = input.messages[idx];
    if (item !== undefined && item.role === 'toolResult' && typeof item.toolCallId === 'string') {
      if (!resultByCallId.has(item.toolCallId)) {
        resultByCallId.set(item.toolCallId, { msg: item, index: idx });
      }
    }
  }

  /** 已随助手调用块内联渲染的 toolResult 下标集合 @type {Set<number>} */
  const renderedResultIndices = new Set();
  let turnNo = 0;

  for (let idx = 0; idx < input.messages.length; idx += 1) {
    const msg = input.messages[idx];
    if (msg === undefined) {
      continue;
    }
    if (msg.role === 'toolResult' && renderedResultIndices.has(idx)) {
      continue;
    }
    turnNo += 1;
    const clock = tracer.FormatClockMs(new Date(msg.timestamp));

    if (msg.role === 'user') {
      lines.push(`### #${String(turnNo)} · ${clock} · 用户输入`, '');
      lines.push(recordUtils.scrubSecretText({ text: msg.text.trim() }), '');
      continue;
    }

    if (msg.role === 'toolResult') {
      let orphanCallId = '';
      if (typeof msg.toolCallId === 'string') {
        orphanCallId = msg.toolCallId;
      }
      lines.push(`### #${String(turnNo)} · ${clock} · 工具结果（Call ID: \`${escapeTableCell(orphanCallId)}\`）`, '');
      lines.push(...renderToolOutcomeLines({
        resultMsg: msg,
        externalRelPath: input.externalToolFiles.get(orphanCallId),
      }));
      continue;
    }

    lines.push(`### #${String(turnNo)} · ${clock} · 助手输出`, '');
    if (msg.text.trim().length > 0) {
      lines.push(recordUtils.scrubSecretText({ text: msg.text.trim() }), '');
    }
    if (msg.toolCalls !== undefined && msg.toolCalls.length > 0) {
      for (const call of msg.toolCalls) {
        lines.push(`#### 工具调用：\`${escapeTableCell(call.name)}\`（Call ID: \`${escapeTableCell(call.id)}\`）`, '');
        lines.push('**入参：**', '');
        lines.push(formatCodeFence({ lang: 'json', content: JSON.stringify(call.arguments, null, 2) }), '');
        const paired = resultByCallId.get(call.id);
        if (paired !== undefined) {
          renderedResultIndices.add(paired.index);
          lines.push(...renderToolOutcomeLines({
            resultMsg: paired.msg,
            externalRelPath: input.externalToolFiles.get(call.id),
          }));
        }
        if (paired === undefined) {
          lines.push('- **执行状态**：执行中 / 尚无返回结果', '');
        }
      }
    }
  }
  return lines;
}

/**
 * 组装完整人类可读会话审计 Markdown 文档全文。
 * 调用方：由 src/plugins/bots/SessionReadableDoc.js 调用（实时写盘与历史动态回溯统一共用）。
 * @param {{
 *   readonly meta: {
 *     readonly sessionId: string,
 *     readonly kind: string,
 *     readonly forkFromSessionId: string,
 *     readonly botId: string,
 *     readonly botName: string,
 *     readonly model: string,
 *     readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 *     readonly workspaceId: string,
 *     readonly channel: string,
 *     readonly state: string,
 *     readonly steps: number,
 *   },
 *   readonly stepPrompts: readonly {
 *     readonly step: number,
 *     readonly promptRelPath: string,
 *     readonly totalChars: number,
 *     readonly reusedFromStep?: number,
 *     readonly segments: readonly import('../../types/Types.ts').PromptSegmentRecord[],
 *   }[],
 *   readonly visibleTools?: readonly string[],
 *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
 *   readonly externalToolFiles: ReadonlyMap<string, string>,
 *   readonly isFallback: boolean,
 * }} input 会话元信息、系统提示词记录、工具名称清单、消息轨迹与外部工具大文件链接映射。
 * @returns {string} 人类可读审计 Markdown 全文。
 */
export function renderSessionAuditMarkdown(input) {
  return [
    ...renderMetadataSection(input.meta),
    ...renderPromptsAndToolsSections({
      stepPrompts: input.stepPrompts,
      visibleTools: input.visibleTools,
      isFallback: input.isFallback,
    }),
    ...renderTimelineSection({
      messages: input.messages,
      externalToolFiles: input.externalToolFiles,
    }),
  ].join('\n');
}
