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

/**
 * 折叠换行并截断过长正文为单行可读预览。
 * 建议英文：clipPreview
 * @param {string} raw 原始文本内容。
 * @param {number} [maxChars] 最大保留字符数。
 * @returns {string} 截断后的单行预览文本。
 */
export function 截断预览文本(raw, maxChars = MAX_PREVIEW_CHARS) {
  const flat = raw.replace(/\s+/gu, ' ').trim();
  if (flat.length <= maxChars) return flat;

  return `${flat.slice(0, maxChars)}…`;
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
  //G 严格使用 SAFE_SESSION_ID_RE 白名单正则校验，防止非法路径字符混入切片文件名。
  if (typeof source === 'string') {
    const cleanText = source.trim();
    if (SAFE_SESSION_ID_RE.test(cleanText)) return cleanText;

    return '';
  }

  const rec = 转为对象视图(source);
  if (rec === undefined) return '';

  const directRow = 转为对象视图(rec.row);
  if (directRow !== undefined) {
    const rowId = recordUtils.readStringField(directRow, ['id']);
    if (SAFE_SESSION_ID_RE.test(rowId)) return rowId;
  }

  const nestedSession = 转为对象视图(rec.session);
  if (nestedSession !== undefined) {
    const nestedRow = 转为对象视图(nestedSession.row);
    if (nestedRow !== undefined) {
      const nestedId = recordUtils.readStringField(nestedRow, ['id']);
      if (SAFE_SESSION_ID_RE.test(nestedId)) return nestedId;
    }
  }

  const directSid = recordUtils.readStringField(rec, ['sessionId']);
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
  if (typeof value === 'string') return `"${截断预览文本(value)}"`;
  if (Array.isArray(value)) return `Array(${String(value.length)})`;
  if (value instanceof AbortSignal) return `AbortSignal(aborted=${String(value.aborted)})`;

  const rec = 转为对象视图(value);
  if (rec === undefined) return String(typeof value);

  const row = 转为对象视图(rec.row);
  if (row !== undefined) {
    const sid = recordUtils.readStringField(row, ['id']);
    const state = recordUtils.readStringField(row, ['state']);
    return `session(${sid},${state})`;
  }
  const provider = 转为对象视图(rec.provider);
  if (provider !== undefined && typeof rec.modelId === 'string') {
    const providerId = recordUtils.readStringField(provider, ['id']);
    return `${providerId}/${rec.modelId}`;
  }
  const providersMap = 转为对象视图(rec.providers);
  if (providersMap !== undefined && Array.isArray(rec.bots)) {
    const pCount = Object.keys(providersMap).length;
    return `Config(providers=${String(pCount)},bots=${String(rec.bots.length)})`;
  }
  if (typeof rec.systemPrompt === 'string' && typeof rec.model === 'string') {
    const botLabel = recordUtils.readStringField(rec, ['id', 'name']);
    return `bot(${botLabel},${rec.model})`;
  }
  if (typeof rec.text === 'string' && typeof rec.isError === 'boolean') {
    const outcomePreview = 截断预览文本(rec.text, 28);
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
 * @param {Record<string, unknown>} firstRec 事件载荷首参视图。
 * @param {string[]} parts 已收集的摘要片段。
 * @returns {string} 空格分隔的完整摘要。
 */
function 提炼模型与工具载荷摘要(firstRec, parts) {
  const model = recordUtils.readStringField(firstRec, ['model']);
  if (model.length > 0) {
    parts.push(`model=${model}`);
  }
  if (Array.isArray(firstRec.messages)) {
    parts.push(`msgs=${String(firstRec.messages.length)}`);
  }

  const answerRec = 转为对象视图(firstRec.answer);
  if (answerRec !== undefined) {
    const reply = 截断预览文本(recordUtils.readStringField(answerRec, ['text']));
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
    const toolName = recordUtils.readStringField(callRec, ['name']);
    if (toolName.length > 0) {
      parts.push(`tool=${toolName}`);
    }
  }
  const outcomeRec = 转为对象视图(firstRec.outcome);
  if (outcomeRec !== undefined && typeof outcomeRec.isError === 'boolean') {
    parts.push(`error=${String(outcomeRec.isError)}`);
  }
  const stopReason = recordUtils.readStringField(firstRec, ['stop']);
  if (stopReason.length > 0) {
    parts.push(`stop="${截断预览文本(stopReason, 24)}"`);
  }
  return parts.join(' ');
}

/**
 * 将不同业务事件的参数列表提炼为一行简明键值对摘要（纯只读，绝不修改载荷）。
 * 建议英文：summarizeEventArgs
 * @param {string} eventName 标准 `<模块>/<事件>` 名称。
 * @param {readonly unknown[]} args 事件参数列表。
 * @returns {string} 空格分隔的摘要片段。
 */
export function 提炼事件摘要(eventName, args) {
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
      nextState = recordUtils.readStringField(row, ['state']);
    }
    let prevState = recordUtils.readStringField(firstRec, ['prevState']);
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
      role = recordUtils.readStringField(msg, ['role']);
      text = 截断预览文本(recordUtils.readStringField(msg, ['text']));
    }
    parts.push(`role=${role}`);
    if (text.length > 0) {
      parts.push(`text="${text}"`);
    }
    return parts.join(' ');
  }

  return 提炼模型与工具载荷摘要(firstRec, parts);
}
