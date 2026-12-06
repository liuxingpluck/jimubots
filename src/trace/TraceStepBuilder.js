// @ts-check
/**
 * 积木 AI 结构化 N 层执行轨迹步骤与精简模板构造器（归属 src/trace/）：
 * 1. 核心职责：将 BusTraceRecord 转换为带 seq / spanId / parentSpanId / depth 的 StructuredTraceStep，
 *    并在 7 类关键节点自动填充极简预设 template 字段，写入 <sessionId>.trace.jsonl 并支持尾部读取；
 * 2. 代码精简：直接复用 RecordUtils.isPlainObject / readNonEmptyText 与 TraceSummary.sanitizeTraceText。
 */
import * as fs from 'node:fs/promises';
import * as recordUtils from '../utils/RecordUtils.js';
import * as traceSummary from './TraceSummary.js';

/** 从格式化总线日志行提取 JSON 快照相对路径的匹配正则。 */
const JSON_REF_RE = /JSON:\s*((?:\.\.\/)?payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json))/u;

/**
 * 从格式化竖线日志文本中提取可点击 JSON 载荷快照引用。
 * @param {string} line 已格式化的竖线日志原文。
 * @returns {import('../types/BusTypes.ts').TracePayloadRef | undefined} 快照引用或 undefined。
 */
function parsePayloadRefFromLine(line) {
  const match = JSON_REF_RE.exec(line);
  if (match === null) return undefined;

  const relPath = match[1];
  const datePart = match[2];
  const filePart = match[3];
  if (relPath === undefined || datePart === undefined || filePart === undefined) return undefined;

  return { date: datePart, file: filePart, relPath };
}

/**
 * 尝试从总线调用结果或事件载荷中的 SessionInstance 补充 botId / model / workspaceId。
 * @param {import('../types/BusTypes.ts').BusTraceRecord} record 触发首次会话写入的总线记录。
 * @returns {{ readonly botId: string, readonly model: string, readonly workspaceId: string }} 补充元数据。
 */
export function extractEntryFallbackMeta(record) {
  let directRes;
  if (recordUtils.isPlainObject(record.result)) directRes = record.result;
  let sessionObj = directRes;
  if (sessionObj === undefined || !recordUtils.isPlainObject(sessionObj.row)) {
    if (recordUtils.isPlainObject(record.payload) && recordUtils.isPlainObject(record.payload.session)) {
      sessionObj = record.payload.session;
    }
  }
  let rowObj = directRes;
  if (sessionObj !== undefined && recordUtils.isPlainObject(sessionObj.row)) {
    rowObj = sessionObj.row;
  }
  if (rowObj === undefined) return { botId: '', model: '', workspaceId: '' };

  const metaObj = recordUtils.toPlainObject(rowObj.meta);
  const botId =
    recordUtils.readStringField({ record: rowObj, keys: ['currentBotId', 'originBotId', 'botId'] })
    || recordUtils.readStringField({ record: metaObj, keys: ['botId'] });
  const model = recordUtils.readStringField({ record: rowObj, keys: ['model'] });
  const workspaceId =
    recordUtils.readStringField({ record: rowObj, keys: ['workspaceId', 'workspace'] })
    || recordUtils.readStringField({ record: metaObj, keys: ['workspaceId', 'workspace'] });
  return { botId, model, workspaceId };
}

/**
 * 构造 depth=0 的根 ENTRY 结构化轨迹步骤（附带精简 entry 模板）。
 * @param {{
 *   readonly seq: number,
 *   readonly rootEntry: import('../types/BusTypes.ts').BusRootEntryHolder,
 *   readonly fallbackMeta: { readonly botId: string, readonly model: string, readonly workspaceId: string },
 * }} input 步骤序号、根 ENTRY 载体与会话补充元数据。
 * @returns {import('../types/BusTypes.ts').StructuredTraceStep} 根入口结构化步骤。
 */
export function buildEntryStep(input) {
  const entry = input.rootEntry.entry;
  const fromChannel = recordUtils.readNonEmptyText({ value: entry.channel, fallback: 'ch_web_api' });
  const sourceLoc = recordUtils.readNonEmptyText({
    value: entry.location,
    fallback: 'plugins/ch_web_api/HttpTrace.js:0',
  });
  let message = '';
  if (typeof entry.message === 'string') {
    message = traceSummary.sanitizeTraceText({ text: entry.message, maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS });
  }
  const botId = recordUtils.readNonEmptyText({ value: entry.botId, fallback: input.fallbackMeta.botId });
  const model = recordUtils.readNonEmptyText({ value: entry.model, fallback: input.fallbackMeta.model });
  const workspaceId = recordUtils.readNonEmptyText({
    value: entry.workspaceId,
    fallback: input.fallbackMeta.workspaceId,
  });

  return {
    seq: input.seq,
    spanId: input.rootEntry.spanId,
    parentSpanId: '',
    depth: 0,
    time: input.rootEntry.time,
    kind: 'ENTRY',
    from: fromChannel,
    target: entry.api,
    source: sourceLoc,
    reason: `入口受理：${entry.api}`,
    summary: message,
    template: {
      type: 'entry',
      api: entry.api,
      message,
      botId,
      model,
      workspaceId,
    },
  };
}

/**
 * 提取 session/change 事件的精简 state_change 模板。
 * @param {unknown} payload 事件载荷对象。
 * @returns {import('../types/BusTypes.ts').TraceStateChangeTemplate | undefined} 状态迁移模板或 undefined。
 */
function buildStateChangeTemplate(payload) {
  if (!recordUtils.isPlainObject(payload)) return undefined;
  if (!recordUtils.isPlainObject(payload.session)) return undefined;
  if (!recordUtils.isPlainObject(payload.session.row)) return undefined;

  const rowObj = payload.session.row;
  let steps = 0;
  if (typeof rowObj.steps === 'number' && Number.isFinite(rowObj.steps)) steps = rowObj.steps;
  return {
    type: 'state_change',
    fromState: recordUtils.readStringField({ record: payload, keys: ['prevState'] }),
    toState: recordUtils.readStringField({ record: rowObj, keys: ['state'] }),
    steps,
    model: recordUtils.readStringField({ record: rowObj, keys: ['model'] }),
  };
}

/**
 * 提取 session/new-message 事件的精简 message 模板。
 * @param {unknown} payload 事件载荷对象。
 * @returns {import('../types/BusTypes.ts').TraceMessageTemplate | undefined} 消息摘要模板或 undefined。
 */
function buildMessageTemplate(payload) {
  if (!recordUtils.isPlainObject(payload) || !recordUtils.isPlainObject(payload.message)) return undefined;

  const msgObj = payload.message;
  const role = recordUtils.readStringField({ record: msgObj, keys: ['role'] });
  const rawText = recordUtils.readStringField({ record: msgObj, keys: ['text'] });
  let preview = traceSummary.sanitizeTraceText({ text: rawText, maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS });
  if (preview.length === 0 && Array.isArray(msgObj.toolCalls) && msgObj.toolCalls.length > 0) {
    /** 助手发起调用的工具名称列表 @type {string[]} */
    const callNames = [];
    for (const tc of msgObj.toolCalls) {
      if (recordUtils.isPlainObject(tc) && typeof tc.name === 'string') callNames.push(tc.name);
    }
    if (callNames.length > 0) preview = `调用工具：${callNames.join(', ')}`;
  }
  return { type: 'message', role, preview };
}

/**
 * 提取 tools.execute 调用的精简 tool_exec 模板。
 * @param {import('../types/BusTypes.ts').BusTraceRecord} record 工具执行总线记录。
 * @returns {import('../types/BusTypes.ts').TraceToolExecTemplate | undefined} 工具执行模板或 undefined。
 */
function buildToolExecTemplate(record) {
  if (record.args === undefined) return undefined;
  const inputObj = record.args[0];
  if (!recordUtils.isPlainObject(inputObj) || !recordUtils.isPlainObject(inputObj.call)) return undefined;

  const callObj = inputObj.call;
  const toolName = recordUtils.readStringField({ record: callObj, keys: ['name'] });
  /** 序列化后的工具入参文本 @type {string} */
  let argsJson;
  try {
    argsJson = JSON.stringify(callObj.arguments);
  } catch {
    argsJson = '{}';
  }
  const argsPreview = traceSummary.sanitizeTraceText({
    text: argsJson,
    maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS,
  });

  let isError = typeof record.error === 'string' && record.error.length > 0;
  let resultRaw = '';
  if (typeof record.error === 'string') resultRaw = record.error;
  if (recordUtils.isPlainObject(record.result)) {
    if (record.result.isError === true) isError = true;
    if (typeof record.result.text === 'string') resultRaw = record.result.text;
  }
  const resultPreview = traceSummary.sanitizeTraceText({
    text: resultRaw,
    maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS,
  });
  return { type: 'tool_exec', toolName, argsPreview, resultPreview, isError };
}

/**
 * 提取 bots.injectBotPrompt 监听响应的精简 prompt_inject 模板。
 * @param {unknown} payload session/before-model 对话请求载荷。
 * @returns {import('../types/BusTypes.ts').TracePromptInjectTemplate | undefined} 提示词注入模板或 undefined。
 */
function buildPromptInjectTemplate(payload) {
  if (!recordUtils.isPlainObject(payload) || !recordUtils.isPlainObject(payload.promptTrace)) return undefined;

  const traceObj = payload.promptTrace;
  const promptDir = recordUtils.readNonEmptyText({ value: traceObj.promptDir, fallback: 'prompts/' });
  /** 规范化后的提示词注入分段清单 @type {import('../types/Types.ts').PromptSegmentRecord[]} */
  const segments = [];
  if (Array.isArray(traceObj.segments)) {
    for (const rawSeg of traceObj.segments) {
      if (!recordUtils.isPlainObject(rawSeg)) continue;

      if (
        typeof rawSeg.order === 'number'
        && typeof rawSeg.name === 'string'
        && typeof rawSeg.path === 'string'
        && typeof rawSeg.chars === 'number'
      ) {
        segments.push({
          order: rawSeg.order,
          name: rawSeg.name,
          path: traceSummary.sanitizeTraceText({
            text: rawSeg.path,
            maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS,
          }),
          chars: rawSeg.chars,
        });
      }
    }
  }
  return { type: 'prompt_inject', promptDir, segments };
}

/**
 * 按总线记录类别与目标匹配并构造对应的精简预设模板对象（不匹配的节点返回 undefined）。
 * @param {import('../types/BusTypes.ts').BusTraceRecord} record 单条总线记录。
 * @returns {import('../types/BusTypes.ts').TraceStepTemplate | undefined} 预定义模板对象或 undefined。
 */
function resolveStepTemplate(record) {
  if (record.kind === 'EMIT' && record.member === 'session/change') {
    return buildStateChangeTemplate(record.payload);
  }
  if (record.kind === 'EMIT' && record.member === 'session/new-message') {
    return buildMessageTemplate(record.payload);
  }
  if (
    record.kind === 'CALL'
    && record.plugin === 'tools'
    && record.member === 'listForKind'
    && record.error === undefined
    && Array.isArray(record.result)
  ) {
    /** 可用工具唯一名称列表 @type {string[]} */
    const toolNames = [];
    for (const item of record.result) {
      if (recordUtils.isPlainObject(item) && typeof item.name === 'string' && item.name.length > 0) {
        toolNames.push(item.name);
      }
    }
    return { type: 'tools_list', count: toolNames.length, tools: toolNames };
  }
  if (record.kind === 'CALL' && record.plugin === 'tools' && record.member === 'execute') {
    return buildToolExecTemplate(record);
  }
  if (
    record.kind === 'HANDLE'
    && record.event === 'session/before-model'
    && record.from === 'bots'
    && record.member === 'injectBotPrompt'
  ) {
    return buildPromptInjectTemplate(record.payload);
  }
  if (record.kind === 'EMIT' && record.member === 'session/call-model' && recordUtils.isPlainObject(record.payload)) {
    const model = recordUtils.readStringField({ record: record.payload, keys: ['model'] });
    let messageCount = 0;
    if (Array.isArray(record.payload.messages)) messageCount = record.payload.messages.length;
    return { type: 'model_call', model, messageCount };
  }
  return undefined;
}

/**
 * 推导当前总线记录在结构化轨迹中的规范目标名称（target）。
 * @param {import('../types/BusTypes.ts').BusTraceRecord} record 单条总线记录。
 * @returns {string} 目标名称文本。
 */
function resolveStepTarget(record) {
  if (record.kind === 'CALL' || record.kind === 'READ') {
    return `${record.plugin ?? ''}.${record.member ?? ''}`;
  }
  if (record.kind === 'EMIT') return record.member ?? '';
  if (record.kind === 'HANDLE') return `${record.from ?? ''}.${record.member ?? ''}`;

  return record.member ?? record.plugin ?? record.kind;
}

/**
 * 将单条 BusTraceRecord 转换为支持 N 层树与精简模板的 StructuredTraceStep。
 * @param {{
 *   readonly seq: number,
 *   readonly record: import('../types/BusTypes.ts').BusTraceRecord,
 * }} input 单会话递增值序号与总线日志记录。
 * @returns {import('../types/BusTypes.ts').StructuredTraceStep} 结构化轨迹步骤对象。
 */
export function buildTraceStep(input) {
  const record = input.record;
  let spanId = `sp_seq_${String(input.seq)}`;
  if (record.spanId !== undefined && record.spanId.length > 0) spanId = record.spanId;
  let depth = 0;
  if (typeof record.depth === 'number' && Number.isFinite(record.depth) && record.depth >= 0) depth = record.depth;
  let reasonText = '';
  if (record.reason !== undefined) {
    reasonText = traceSummary.sanitizeTraceText({
      text: record.reason,
      maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS,
    });
  }
  let durationMs;
  if (record.durationMs !== undefined && record.durationMs.length > 0) durationMs = `${record.durationMs}ms`;
  let summary;
  if (record.summary !== undefined && record.summary.length > 0) {
    summary = traceSummary.sanitizeTraceText({ text: record.summary, maxChars: traceSummary.MAX_TRACE_PREVIEW_CHARS });
  }

  return {
    seq: input.seq,
    spanId,
    parentSpanId: record.parentSpanId ?? '',
    depth,
    time: record.time ?? '',
    kind: record.kind,
    from: record.from ?? '',
    target: resolveStepTarget(record),
    source: record.location ?? '',
    reason: reasonText,
    durationMs,
    summary,
    payloadRef: parsePayloadRefFromLine(record.line),
    template: resolveStepTemplate(record),
  };
}

/**
 * 异步读取指定会话 .trace.jsonl 文件尾部最多 maxSteps 条结构化步骤（文件缺失时平稳返回 []）。
 * @param {{ readonly filePath: string, readonly maxSteps: number }} input trace.jsonl 路径与尾部保留条数上限。
 * @returns {Promise<import('../types/BusTypes.ts').StructuredTraceStep[]>} 解析后的结构化步骤数组。
 */
export async function readTailSteps(input) {
  if (input.filePath.length === 0) return [];

  /** 磁盘 .trace.jsonl 原始文本正文 @type {string} */
  let rawText;
  try {
    rawText = await fs.readFile(input.filePath, 'utf8');
  } catch {
    return [];
  }

  /** 解析完成的结构化轨迹步骤数组 @type {import('../types/BusTypes.ts').StructuredTraceStep[]} */
  const steps = [];
  for (const line of rawText.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    try {
      /** 单行反序列化得到的未知 JSON 对象 @type {unknown} */
      const parsed = JSON.parse(trimmed);
      if (recordUtils.isPlainObject(parsed) && typeof parsed.spanId === 'string' && typeof parsed.seq === 'number') {
        steps.push(
          /** 收窄为结构化轨迹步骤 @type {import('../types/BusTypes.ts').StructuredTraceStep} */ (
            /** @type {unknown} */ (parsed)
          ),
        );
      }
    } catch {
      // 忽略并发追加或截断导致的残缺行，保证接口稳定返回已落盘步骤。
    }
  }
  if (steps.length <= input.maxSteps) return steps;

  return steps.slice(steps.length - input.maxSteps);
}
