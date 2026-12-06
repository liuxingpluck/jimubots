// @ts-check
/**
 * 积木 AI 通用对象、字符串、数组、20 位时间 ID、文本脱敏与错误摘要底层工具集（唯一共享原语真源）：
 * 1. 核心职责：集中维护 20 位时间单调 ID（generateId20 / ID20_RE）、合法会话编号正则（SAFE_SESSION_ID_RE）、
 *    单行截断（clipSingleLine）、文本密钥脱敏（scrubSecretText）、去重标识列表（规整去重标识列表）与基础对象/异常辅助；
 * 2. 零依赖边界：仅包含纯内存与正则原语，绝不依赖 Bus、文件系统或任何业务插件。
 */

/** 防止原型链污染的保留键名集合。 */
export const RESERVED_PROTO_KEYS = new Set([
  '__proto__',      /** 阻止写入原型链指针 */
  'constructor',    /** 阻止覆盖构造函数引用 */
  'prototype',      /** 阻止污染对象原型属性 */
]);

/** 20 位纯数字时间有序编号校验正则（全仓唯一真源）。 */
export const ID20_RE = /^\d{20}$/u;

/** 合法会话编号安全白名单正则（6-64 位字母/数字/下划线/短横线，统一拦截路径穿越与短词误匹配）。 */
export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/u;

/** 允许的模型思考强度档位有序常量列表（缺省为 default）。 */
export const THINKING_EFFORT_VALUES = /** @type {const} */ ([
  'default',
  'none',
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

/** 支持按序排列的非默认思考强度档位升序白名单（用于过滤去重与次高档推导）。 */
export const ORDERED_THINKING_LEVELS = /** @type {const} */ ([
  'none',
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

/** 非默认思考强度档位升序权重映射表（none 与 off 同属最低关闭档）。 */
const THINKING_LEVEL_RANK = new Map([
  ['none', 0],
  ['off', 0],
  ['low', 1],
  ['medium', 2],
  ['high', 3],
  ['xhigh', 4],
  ['max', 5],
  ['ultra', 6],
]);

/** 匹配行内 Bearer 令牌凭据正则。 */
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 匹配 OpenAI 等上游 sk-* 密钥正则。 */
const SK_KEY_RE = /\bsk-[A-Za-z0-9._-]{6,}\b/gu;

/** 匹配 URL 中 scheme://userinfo@ 的凭据片段（不跨越路径、查询或锚点分隔符，避免误伤路径段内 `@` 符号）。 */
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\s,"'@]+)@/gu;

/** 匹配文本中内联敏感键值赋值片段（如 app_secret=... / api_key="..." / token: xxx）。 */
const INLINE_SECRET_KV_RE = new RegExp(
  '(["\']?(?:app_secret|appSecret|encrypt_key|encryptKey|api_key|apiKey|token|secret)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/** 进程内最近一次签发的 20 位数字编号（保证同毫秒连续生成严格递增且零碰撞）。 */
let lastIssuedId20 = 0n;

//==========================================================
//  1. 20 位单调编号与文本脱敏/截断原语
//==========================================================

/**
 * 生成 20 位按时间有序的唯一编号：17 位本地年月日时分秒毫秒（YYYYMMDDHHmmssSSS）+ 3 位毫秒内单调自增尾号。
 * 调用方：由 Sessions.js、session-store、checklist、FileToolOps 等全仓实体创建路径调用。
 * @param {Date} [now] 可选基准时间对象（默认当前时间）。
 * @returns {string} 20 位纯数字唯一 ID（如 20261203005812345000）。
 */
export function generateId20(now = new Date()) {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  let candidate = BigInt(`${yyyy}${mm}${dd}${hh}${mi}${ss}${ms}000`);
  if (candidate <= lastIssuedId20) {
    candidate = lastIssuedId20 + 1n;
  }
  lastIssuedId20 = candidate;
  return candidate.toString().padStart(20, '0');
}

/**
 * 折叠连续空白与换行为单行文本，超出最大字符数时截断并追加中文省略号（…）。
 * 调用方：由 TraceSummary.js、bots/HarnessPrompt.js、session-store/SessionMapCore.js 与 Schema.js 调用。
 * @param {{ readonly text: string, readonly maxChars: number }} input 原始文本与最大保留字符数。
 * @returns {string} 受控长度的单行文本。
 */
export function clipSingleLine(input) {
  const flat = input.text.replace(/\s+/gu, ' ').trim();                         // 折叠连续空白后的单行文本
  if (flat.length <= input.maxChars) return flat;

  return `${flat.slice(0, input.maxChars)}…`;
}

/**
 * 统一擦除文本中的显式密钥、Bearer 令牌、sk-* 密钥、URL 凭据与行内敏感键值赋值（全仓唯一脱敏原语）。
 * 调用方：由 model-runner、session-store/Schema.js、ch_feishu、TracePayloadStore.js 与 ch_web_api/HttpAuth.js 调用。
 * @param {{
 *   readonly text: string,
 *   readonly extraSecrets?: readonly string[],
 * }} input 待脱敏原始文本与可选显式已知密钥列表。
 * @returns {string} 脱敏后的安全文本。
 */
export function scrubSecretText(input) {
  if (input.text.length === 0) return '';

  let sanitized = input.text;                                                  // 逐步擦除敏感片段后的文本
  if (input.extraSecrets !== undefined) {
    for (const secret of input.extraSecrets) {
      if (secret.length > 0) {
        sanitized = sanitized.replaceAll(secret, '***');
      }
    }
  }
  return sanitized
    .replace(BEARER_TOKEN_RE, '$1 ***')
    .replace(SK_KEY_RE, 'sk-***')
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(INLINE_SECRET_KV_RE, '$1***');
}

//==========================================================
//  2. 对象字段、字符串列表与去重标识规整工具
//==========================================================

/**
 * 判断未知值是否为普通键值对象（排除 null 与数组）。
 * 调用方：全仓配置解析、路由入参校验与脱敏遍历逻辑。
 * @param {unknown} value 待检测的未知值。
 * @returns {value is Record<string, unknown>} 为普通对象时返回 true。
 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 安全将未知值规整为普通键值对象（非对象返回空对象）。
 * 调用方：全仓路由处理、配置读取与 SQL/JSON 反序列化场景。
 * @param {unknown} value 待规整的未知值。
 * @returns {Record<string, unknown>} 普通键值对象。
 */
export function toPlainObject(value) {
  if (isPlainObject(value)) return value;

  return {};
}

/**
 * 安全读取字符串字段（支持多别名兼容蛇形与驼峰，未命中返回空串）。
 * 调用方：全仓配置解析、HTTP 请求参数读取与行数据映射。
 * @param {{ readonly record: Record<string, unknown>, readonly keys: readonly string[] }} input 目标对象与候选键名列表。
 * @returns {string} 去除首尾空白后的字符串。
 */
export function readStringField(input) {
  for (const key of input.keys) {
    const rawValue = input.record[key];
    if (typeof rawValue === 'string' && rawValue.trim().length > 0) return rawValue.trim();
  }
  return '';
}

/**
 * 读取非空裁剪字符串（非字符串或全空白时返回可选兜底串，默认空串）。
 * 调用方：由 bots/ChannelInbox.js、bots/SessionTools.js、builtin-tools/ToolSpecs.js、ch_feishu 与 scheduler 调用。
 * @param {{ readonly value: unknown, readonly fallback?: string }} input 待提取原始值与可选兜底字符串。
 * @returns {string} 裁剪后的非空字符串或兜底值。
 */
export function readNonEmptyText(input) {
  if (typeof input.value === 'string' && input.value.trim().length > 0) return input.value.trim();
  if (input.fallback !== undefined) return input.fallback;

  return '';
}

/**
 * 按候选键名从记录对象读取非空字符串，未命中或为空串时返回可选兜底文本。
 * 调用方：由 ch_web_api/RelayHelpers.js、RelayRoutes.js 与 ch_feishu/Media.js 调用。
 * @param {{
 *   readonly record: Record<string, unknown>,
 *   readonly keys: readonly string[],
 *   readonly fallback?: string,
 * }} input 目标记录对象、候选键名列表与可选兜底文本。
 * @returns {string} 提取到的非空字符串或兜底文本。
 */
export function readTextWithFallback(input) {
  const val = readStringField({ record: input.record, keys: input.keys });
  if (val.length > 0) return val;
  if (input.fallback !== undefined) return input.fallback;

  return '';
}

/**
 * 从对象记录安全读取可选字符串字段（默认裁剪空白并过滤空串，可选保留原始空串或未裁剪文本）。
 * 调用方：由 checklist/ChecklistTools.js、scheduler/SchedulerTools.js 与 ch_web_api 会话路由调用。
 * @param {{
 *   readonly record: Record<string, unknown>,
 *   readonly key: string,
 *   readonly allowEmpty?: boolean,
 *   readonly trim?: boolean,
 * }} input 记录对象、字段键名、是否保留空串及是否裁剪首尾空白。
 * @returns {string | undefined} 校验后的字符串值或 undefined。
 */
export function readOptionalText(input) {
  const raw = input.record[input.key];
  if (typeof raw !== 'string') return undefined;

  if (input.allowEmpty === true) {
    if (input.trim === true) return raw.trim();
    return raw;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (input.trim === false) return raw;

  return trimmed;
}

/**
 * 从未知数组字段中提取非空字符串列表（忽略非字符串或空白项）。
 * 调用方：由 ConfigParser.js、ch_feishu/Config.js 等配置解析文件调用。
 * @param {unknown} rawList 原始字段值。
 * @returns {string[]} 规整后的非空字符串数组。
 */
export function readStringList(rawList) {
  if (!Array.isArray(rawList)) return [];

  /** 过滤后的有效字符串集合 @type {string[]} */
  const items = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      items.push(item.trim());
    }
  }
  return items;
}

/**
 * 将未知列表规整为去重保序的非空字符串数组，并可追加必含标识项。
 * 调用方：由 SessionStateHelper.js、session-store/Schema.js 与 session-store/SessionMapCore.js 调用。
 * 建议英文：normalizeUniqueIdList
 * @param {{ readonly rawList: unknown, readonly ensureIds?: readonly string[] }} input 原始列表与可选必含 ID 列表。
 * @returns {string[]} 去重保序的非空标识数组。
 */
export function 规整去重标识列表(input) {
  /** 去重保序后的最终标识列表 @type {string[]} */
  const result = [];
  const seen = new Set();                                                      // 已收录标识集合
  if (Array.isArray(input.rawList)) {
    for (const item of input.rawList) {
      if (typeof item !== 'string') {
        continue;
      }
      const clean = item.trim();
      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        result.push(clean);
      }
    }
  }
  if (input.ensureIds !== undefined) {
    for (const id of input.ensureIds) {
      const clean = id.trim();
      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        result.push(clean);
      }
    }
  }
  return result;
}

/**
 * 规整模型思考强度白名单（支持 `'default'` 与 `'none' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'`）。
 * 调用方：由 ch_web_api、workspaces、bots、builtin-tools、session-store 与 model-runner 共同调用。
 * @param {{
 *   readonly value: unknown,
 *   readonly fallback?: import('../types/SessionTypes.ts').ThinkingEffort,
 *   readonly allowDefault?: boolean,
 * }} input 待校验原始值、非法或为空时的兜底档位（默认 'default'）及是否允许 'default'。
 * @returns {import('../types/SessionTypes.ts').ThinkingEffort} 合法思考强度档位。
 */
export function normalizeThinkingEffort(input) {
  /** 归一化后的兜底思考强度档位 @type {import('../types/SessionTypes.ts').ThinkingEffort} */
  let fallback = 'default';
  if (input.fallback !== undefined) {
    fallback = input.fallback;
  }
  if (typeof input.value !== 'string') return fallback;

  const clean = input.value.trim().toLowerCase();
  if (clean.length === 0) return fallback;
  if (clean === 'default' && input.allowDefault === false) return fallback;

  for (const candidate of THINKING_EFFORT_VALUES) {
    if (clean === candidate) return candidate;
  }
  return fallback;
}

/**
 * 将未知思考档位列表按白名单过滤、去重并按强弱升序排列（忽略 default 与非法取值）。
 * 调用方：由 ModelCapabilitiesHelper.js 与本文件 computeSecondHighestThinkingLevel 调用。
 * @param {unknown} rawLevels 原始思考档位列表。
 * @returns {Array<Exclude<import('../types/SessionTypes.ts').ThinkingEffort, 'default'>>} 升序排列的合法档位列表。
 */
export function normalizeThinkingLevelList(rawLevels) {
  if (!Array.isArray(rawLevels)) return [];

  /** @type {Set<Exclude<import('../types/SessionTypes.ts').ThinkingEffort, 'default'>>} */
  const seen = new Set();
  for (const item of rawLevels) {
    if (typeof item !== 'string') {
      continue;
    }
    const clean = item.trim().toLowerCase();
    for (const candidate of ORDERED_THINKING_LEVELS) {
      if (clean === candidate) {
        seen.add(candidate);
        break;
      }
    }
  }
  const sorted = [...seen];
  sorted.sort((left, right) => {
    const leftRank = THINKING_LEVEL_RANK.get(left);
    const rightRank = THINKING_LEVEL_RANK.get(right);
    let leftVal = 0;                                                           // 左侧档位排序权重
    let rightVal = 0;                                                          // 右侧档位排序权重
    if (leftRank !== undefined) {
      leftVal = leftRank;
    }
    if (rightRank !== undefined) {
      rightVal = rightRank;
    }
    return leftVal - rightVal;
  });
  return sorted;
}

/**
 * 计算支持档位清单的默认思考强度（锁定最高档之下的第二档 / 次高档）。
 * 规则：空数组返回 ''；1 档返回该档；2 档且首档为 none/off 时返回第 2 档；其余返回 levels[levels.length - 2]。
 * 调用方：由 ModelCapabilitiesHelper.js 与自检探针调用。
 * @param {{ readonly levels: readonly string[] }} input 经白名单过滤去重后的升序档位数组。
 * @returns {Exclude<import('../types/SessionTypes.ts').ThinkingEffort, 'default'> | ''} 默认次高档位（空清单返回空串）。
 */
export function computeSecondHighestThinkingLevel(input) {
  if (!isPlainObject(input)) return '';

  const levels = normalizeThinkingLevelList(input.levels);                   // 规整并升序排序后的合法思考档位
  if (levels.length === 0) return '';
  if (levels.length === 1) return levels[0];
  if (levels.length === 2 && (levels[0] === 'none' || levels[0] === 'off')) return levels[1];

  return levels[levels.length - 2];
}

//==========================================================
//  3. 异常摘要提取与同步/异步执行观察包装
//==========================================================

/**
 * 从未知异常对象中提取可读错误描述文本。
 * 调用方：全仓异常处理、日志记录与工具结果收敛路径。
 * @param {unknown} error 捕获到的未知异常值。
 * @returns {string} 人类可读的错误摘要字符串。
 */
export function getErrorMessage(error) {
  if (error instanceof Error) return error.message;

  return String(error);
}

/**
 * 统一观察同步或 PromiseLike 异步执行结果并回调结束钩子，原样透传返回值与异常。
 * 调用方：由 src/Bus.ts 的 CallFn / On 方法观察同步/异步跨插件调用耗时与结果。
 * @template T
 * @param {{
 *   readonly runner: () => T,
 *   readonly onDone: (result?: unknown, error?: string) => void,
 * }} input 待执行动作回调与结束钩子。
 * @returns {T} 原样返回值或 Promise。
 */
export function observeExecution(input) {
  try {
    const raw = input.runner();
    // 内联鸭子类型判定：仅当返回值为带可执行 then 方法的对象/函数时走异步分支。
    const isAsyncResult =
      raw !== null
      && (typeof raw === 'object' || typeof raw === 'function')
      && typeof Reflect.get(raw, 'then') === 'function';
    if (!isAsyncResult) {
      input.onDone(raw);
      return raw;
    }

    /**
     * 处理异步承诺正常兑现并转发原值。
     * @param {unknown} resolved 异步兑现结果。
     * @returns {unknown} 原样返回兑现值。
     */
    const onFulfilled = (resolved) => {
      input.onDone(resolved);
      return resolved;
    };
    /**
     * 处理异步承诺拒绝并原样重抛异常。
     * @param {unknown} err 异步拒绝原因。
     * @returns {never} 始终重抛原异常。
     */
    const onRejected = (err) => {
      input.onDone(undefined, getErrorMessage(err));
      throw err;
    };
    const promiseLike = /** @type {PromiseLike<unknown>} */ (/** @type {unknown} */ (raw));
    /**
     * 包装观测后的原始承诺返回值。
     * @type {unknown}
     */
    const observed = promiseLike.then(onFulfilled, onRejected);
    return /** @type {T} */ (observed);
  } catch (syncError) {
    input.onDone(undefined, getErrorMessage(syncError));
    throw syncError;
  }
}
