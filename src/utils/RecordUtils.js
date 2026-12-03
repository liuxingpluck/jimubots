// @ts-check
/**
 * 积木 AI 通用对象、字符串、数组、20 位时间 ID 与错误摘要底层工具集。
 */

/** 防止原型链污染的保留键名集合。 */
export const RESERVED_PROTO_KEYS = new Set([
  '__proto__',      /** 阻止写入原型链指针 */
  'constructor',    /** 阻止覆盖构造函数引用 */
  'prototype',      /** 阻止污染对象原型属性 */
]);

/** 进程内最近一次签发的 20 位数字编号（保证同毫秒连续生成严格递增且零碰撞）。 */
let lastIssuedId20 = 0n;

/**
 * 生成 20 位按时间有序的唯一编号：17 位本地年月日时分秒毫秒（YYYYMMDDHHmmssSSS）+ 3 位毫秒内单调自增尾号。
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
 * 判断未知值是否为普通键值对象（排除 null 与数组）。
 * @param {unknown} value 待检测的未知值。
 * @returns {value is Record<string, unknown>} 为普通对象时返回 true。
 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 安全将未知值规整为普通键值对象（非对象返回空对象）。
 * @param {unknown} value 待规整的未知值。
 * @returns {Record<string, unknown>} 普通键值对象。
 */
export function toPlainObject(value) {
  if (isPlainObject(value)) return value;

  return {};
}

/**
 * 安全读取字符串字段（支持多别名兼容蛇形与驼峰，未命中返回空串）。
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
 * 从未知数组字段中提取非空字符串列表（忽略非字符串或空白项）。
 * @param {unknown} rawList 原始字段值。
 * @returns {string[]} 规整后的非空字符串数组。
 */
export function readStringList(rawList) {
  if (!Array.isArray(rawList)) return [];

  /** @type {string[]} */
  const items = [];  // 过滤后的有效字符串集合
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      items.push(item.trim());
    }
  }
  return items;
}

/**
 * 从未知异常对象中提取可读错误描述文本。
 * @param {unknown} error 捕获到的未知异常值。
 * @returns {string} 人类可读的错误摘要字符串。
 */
export function getErrorMessage(error) {
  if (error instanceof Error) return error.message;

  return String(error);
}

/**
 * 识别同步返回或 PromiseLike 异步对象（鸭子类型检查 then 方法）。
 * @param {unknown} value 待检测的执行结果值。
 * @returns {value is PromiseLike<unknown>} 具有可调用 then 方法时返回 true。
 */
function isPromiseLike(value) {
  if (value === null) return false;
  if (typeof value !== 'object' && typeof value !== 'function') return false;

  return typeof Reflect.get(value, 'then') === 'function';
}

/**
 * 统一观察同步或 PromiseLike 异步执行结果并回调结束钩子，原样透传返回值与异常。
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
    if (!isPromiseLike(raw)) {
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
    /** @type {unknown} */
    const observed = raw.then(onFulfilled, onRejected);
    return /** @type {T} */ (observed);
  } catch (syncError) {
    input.onDone(undefined, getErrorMessage(syncError));
    throw syncError;
  }
}
