// @ts-check
/**
 * 积木 AI 总线与事件载荷摘要工具集：
 * 从 TraceFormat.js 拆分而出，负责安全提炼参数、返回值与事件载荷摘要（严禁泄漏密钥）。
 */
import * as recordUtils from './RecordUtils.js';

/** 预览文本最大保留字符数，避免单行日志刷屏。 */
const MAX_PREVIEW_CHARS = 48;

/** 合法会话 ID 格式正则（允许 20 位数字及常见安全字母数字短横线标识符，拦截路径穿越）。 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/u;

/** 合法入站入口源码位置白名单正则（严格限制相对 src/ 的文件与正整数行号）。 */
const SAFE_ENTRY_LOC_RE = /^[A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+$/u;

/**
 * 折叠换行并截断过长正文为单行可读预览。
 * 建议英文：clipPreview
 * @param {{ readonly raw: string, readonly maxChars?: number }} input 原始文本与可选最大字符数。
 * @returns {string} 截断后的单行预览文本。
 */
export function 截断预览文本(input) {
  let limit = MAX_PREVIEW_CHARS;
  if (input.maxChars !== undefined) {
    limit = input.maxChars;
  }
  const flat = input.raw.replace(/\s+/gu, ' ').trim();
  if (flat.length <= limit) return flat;

  return `${flat.slice(0, limit)}…`;
}

/**
 * 安全将任意对象实例（含类实例与普通对象）收窄为只读键值视图。
 * 建议英文：toObjectView
 * @param {unknown} value 待检查值。
 * @returns {Record<string, unknown> | undefined} 非空对象记录或 undefined。
 */
export function 转为对象视图(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;

  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * 从会话、事件载荷或查询参数对象中安全提取会话编号（拦截非法字符防目录穿越）。
 * 建议英文：getSessionId
 * @param {unknown} source 待提取的对象或字符串。
 * @returns {string} 合法会话 ID；提取不到或格式非法返回空串。
 */
export function 提取会话编号(source) {
  // 严格使用 SAFE_SESSION_ID_RE 白名单正则校验，防止非法路径字符混入切片文件名。
  if (typeof source === 'string') {
    const cleanText = source.trim();
    if (SAFE_SESSION_ID_RE.test(cleanText)) return cleanText;

    return '';
  }

  const rec = 转为对象视图(source);
  if (rec === undefined) return '';

  const directRow = 转为对象视图(rec.row);
  if (directRow !== undefined) {
    const rowId = recordUtils.readStringField({ record: directRow, keys: ['id'] });
    if (SAFE_SESSION_ID_RE.test(rowId)) return rowId;
  }

  const nestedSession = 转为对象视图(rec.session);
  if (nestedSession !== undefined) {
    const nestedRow = 转为对象视图(nestedSession.row);
    if (nestedRow !== undefined) {
      const nestedId = recordUtils.readStringField({ record: nestedRow, keys: ['id'] });
      if (SAFE_SESSION_ID_RE.test(nestedId)) return nestedId;
    }
  }

  const directSid = recordUtils.readStringField({ record: rec, keys: ['sessionId'] });
  if (SAFE_SESSION_ID_RE.test(directSid)) return directSid;

  return '';
}

/**
 * 将任意参数或返回值安全提炼为单行摘要（严禁泄漏 apiKey 等敏感配置字段）。
 * 建议英文：summarizeValue
 * @param {unknown} value 待提炼的未知值。
 * @returns {string} 安全可读的单行摘要文本。
 */
export function 提炼值摘要(value) {
  if (value === undefined) return 'void';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return `"${截断预览文本({ raw: value })}"`;
  if (Array.isArray(value)) return `Array(${String(value.length)})`;
  if (value instanceof AbortSignal) return `AbortSignal(aborted=${String(value.aborted)})`;

  const rec = 转为对象视图(value);
  if (rec === undefined) return String(typeof value);

  const row = 转为对象视图(rec.row);
  if (row !== undefined) {
    const sid = recordUtils.readStringField({ record: row, keys: ['id'] });
    const state = recordUtils.readStringField({ record: row, keys: ['state'] });
    return `session(${sid},${state})`;
  }
  const provider = 转为对象视图(rec.provider);
  if (provider !== undefined && typeof rec.modelId === 'string') {
    const providerId = recordUtils.readStringField({ record: provider, keys: ['id'] });
    return `${providerId}/${rec.modelId}`;
  }
  const providersMap = 转为对象视图(rec.providers);
  if (providersMap !== undefined && Array.isArray(rec.bots)) {
    const pCount = Object.keys(providersMap).length;
    return `Config(providers=${String(pCount)},bots=${String(rec.bots.length)})`;
  }
  if (typeof rec.systemPrompt === 'string' && typeof rec.model === 'string') {
    const botLabel = recordUtils.readStringField({ record: rec, keys: ['id', 'name'] });
    return `bot(${botLabel},${rec.model})`;
  }
  if (typeof rec.text === 'string' && typeof rec.isError === 'boolean') {
    const outcomePreview = 截断预览文本({ raw: rec.text, maxChars: 28 });
    return `outcome(err=${String(rec.isError)},"${outcomePreview}")`;
  }
  const callArgs = 转为对象视图(rec.arguments);
  if (typeof rec.name === 'string' && callArgs !== undefined) return `toolCall(${rec.name})`;

  if (typeof rec.name === 'string' && Array.isArray(rec.emits) && Array.isArray(rec.exports)) {
    return `manifest(${rec.name})`;
  }
  const headKeys = Object.keys(rec).slice(0, 4).join(',');
  return `{${headKeys}}`;
}

/**
 * 将参数数组提炼为逗号分隔的单行摘要。
 * 建议英文：summarizeArgs
 * @param {readonly unknown[]} args 实参列表。
 * @returns {string} 单行参数摘要。
 */
export function 提炼入参摘要(args) {
  /** @type {string[]} */
  const items = [];
  for (const item of args) {
    items.push(提炼值摘要(item));
  }
  return items.join(', ');
}

/**
 * 提取模型请求与工具载荷里的关键状态字段（拆分长函数，保持浅层嵌套）。
 * 建议英文：summarizeModelAndToolPayload
 * @param {{ readonly firstRec: Record<string, unknown>, readonly parts: string[] }} input 载荷首参视图与片段数组。
 * @returns {string} 空格分隔的完整摘要。
 */
function 提炼模型与工具载荷摘要(input) {
  const firstRec = input.firstRec;
  const parts = input.parts;
  const model = recordUtils.readStringField({ record: firstRec, keys: ['model'] });
  if (model.length > 0) {
    parts.push(`model=${model}`);
  }
  if (Array.isArray(firstRec.messages)) {
    parts.push(`msgs=${String(firstRec.messages.length)}`);
  }

  const answerRec = 转为对象视图(firstRec.answer);
  if (answerRec !== undefined) {
    const reply = 截断预览文本({ raw: recordUtils.readStringField({ record: answerRec, keys: ['text'] }) });
    let toolCount = 0;
    if (Array.isArray(answerRec.toolCalls)) {
      toolCount = answerRec.toolCalls.length;
    }
    if (reply.length > 0) {
      parts.push(`reply="${reply}"`);
    }
    if (toolCount > 0) {
      parts.push(`tools=${String(toolCount)}`);
    }
  }

  const callRec = 转为对象视图(firstRec.call);
  if (callRec !== undefined) {
    const toolName = recordUtils.readStringField({ record: callRec, keys: ['name'] });
    if (toolName.length > 0) {
      parts.push(`tool=${toolName}`);
    }
  }
  const outcomeRec = 转为对象视图(firstRec.outcome);
  if (outcomeRec !== undefined && typeof outcomeRec.isError === 'boolean') {
    parts.push(`error=${String(outcomeRec.isError)}`);
  }
  const stopReason = recordUtils.readStringField({ record: firstRec, keys: ['stop'] });
  if (stopReason.length > 0) {
    parts.push(`stop="${截断预览文本({ raw: stopReason, maxChars: 24 })}"`);
  }
  return parts.join(' ');
}

/**
 * 将不同业务事件的参数列表提炼为一行简明键值对摘要（纯只读，绝不修改载荷）。
 * 建议英文：summarizeEventArgs
 * @param {{ readonly eventName: string, readonly args: readonly unknown[] }} input 事件名称与参数列表。
 * @returns {string} 空格分隔的摘要片段。
 */
export function 提炼事件摘要(input) {
  const eventName = input.eventName;
  const args = input.args;
  /** @type {string[]} */
  const parts = [];
  const firstArg = args[0];
  const secondArg = args[1];
  const firstRec = 转为对象视图(firstArg);

  if (eventName === 'app/ready') {
    if (Array.isArray(firstArg)) return `argv=${String(firstArg.length)}`;

    if (firstRec !== undefined && Array.isArray(firstRec.argv)) {
      return `argv=${String(firstRec.argv.length)}`;
    }
  }

  const sessionId = 提取会话编号(firstArg);
  if (sessionId.length > 0) {
    parts.push(`id=${sessionId}`);
  }
  if (firstRec === undefined) return parts.join(' ');

  if (eventName === 'resources/config-reloaded') {
    let providerCount = 0;
    const providers = 转为对象视图(firstRec.providers);
    if (providers !== undefined) {
      providerCount = Object.keys(providers).length;
    }
    return `providers=${String(providerCount)}`;
  }

  if (eventName === 'session/change') {
    let sessionView = 转为对象视图(firstRec.session);
    if (sessionView === undefined) {
      sessionView = firstRec;
    }
    const row = 转为对象视图(sessionView.row);
    let nextState = '';
    if (row !== undefined) {
      nextState = recordUtils.readStringField({ record: row, keys: ['state'] });
    }
    let prevState = recordUtils.readStringField({ record: firstRec, keys: ['prevState'] });
    if (typeof secondArg === 'string') {
      prevState = secondArg;
    }
    parts.push(`state=${prevState}->${nextState}`);
    return parts.join(' ');
  }

  if (eventName === 'session/new-message') {
    let msg = 转为对象视图(firstRec.message);
    if (msg === undefined) {
      msg = 转为对象视图(secondArg);
    }
    let role = '';
    let text = '';
    if (msg !== undefined) {
      role = recordUtils.readStringField({ record: msg, keys: ['role'] });
      text = 截断预览文本({ raw: recordUtils.readStringField({ record: msg, keys: ['text'] }) });
    }
    parts.push(`role=${role}`);
    if (text.length > 0) {
      parts.push(`text="${text}"`);
    }
    return parts.join(' ');
  }

  return 提炼模型与工具载荷摘要({ firstRec, parts });
}

/**
 * 规整并安全校验入站入口追踪快照（擦除非法或含盘符路径，防止宿主机路径泄漏）。
 * 建议英文：normalizeEntryTrace
 * @param {{ readonly raw: unknown, readonly fallbackChannel: string }} input 原始入口对象与默认渠道名。
 * @returns {import('../Types.ts').EntryTraceSnapshot | undefined} 规整后的入口快照或 undefined。
 */
export function 规整入口追踪快照(input) {
  const rec = 转为对象视图(input.raw);
  if (rec === undefined) return undefined;

  const endpoint = recordUtils.readStringField({ record: rec, keys: ['endpoint'] });
  const rawLoc = recordUtils.readStringField({ record: rec, keys: ['sourceLocation'] });
  if (endpoint.length === 0 && rawLoc.length === 0) return undefined;

  let sourceLocation = 'unknown:0';
  if (SAFE_ENTRY_LOC_RE.test(rawLoc) && !rawLoc.includes('..')) {
    sourceLocation = rawLoc;
  }
  let channel = recordUtils.readStringField({ record: rec, keys: ['channel'] });
  if (channel.length === 0) {
    channel = input.fallbackChannel;
  }
  const handler = recordUtils.readStringField({ record: rec, keys: ['handler'] });
  const callChain = recordUtils.readStringList(rec.callChain);
  return { channel, endpoint, handler, sourceLocation, callChain };
}
