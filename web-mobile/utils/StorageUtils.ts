/**
 * 积木 AI 独立手机端安全本地存储（localStorage / sessionStorage）封装模块：
 * 1. 统一处理隐私模式异常捕获、JSON 校验与原型链保留键（__proto__/constructor/prototype）防护；
 * 2. 调用方：HttpBase.ts、BotStore.ts、UiPrefsHelper.ts、WorkspaceStore.ts。
 */

/** 防止反序列化本地存储 JSON 发生原型链污染的保留键名集合。 */
const RESERVED_PROTO_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

/**
 * 判断候选对象属性键是否属于原型链保留键名。
 * 调用方：BotStore.ts。
 * @param input 待检测键名参数对象。
 * @returns 命中保留键名返回 true。
 */
export function isReservedProtoKey(input: {
  /** 待校验的对象属性键名。 */
  readonly key: string;
}): boolean {
  return RESERVED_PROTO_KEYS.has(input.key);
}

/**
 * 判断当前运行环境是否具备可用的浏览器 localStorage。
 * @returns 可安全访问 localStorage 返回 true。
 */
function hasLocalStorage(): boolean {
  return typeof window !== 'undefined' && window.localStorage !== undefined;
}

/**
 * 判断当前运行环境是否具备可用的浏览器 sessionStorage。
 * @returns 可安全访问 sessionStorage 返回 true。
 */
function hasSessionStorage(): boolean {
  return typeof window !== 'undefined' && window.sessionStorage !== undefined;
}

/**
 * 从 localStorage 安全读取字符串值（缺省或异常时回落默认值）。
 * 调用方：HttpBase.ts、BotStore.ts、UiPrefsHelper.ts、WorkspaceStore.ts。
 * @param input 存储键名与可选回落文本。
 * @returns 读取到的原始字符串或回落值。
 */
export function readStorageString(input: {
  /** localStorage 存储键名。 */
  readonly key: string;
  /** 读取失败或不存在时的回落默认值（默认空串）。 */
  readonly fallback?: string;
}): string {
  /** 缺省时的最终回落字符串。 */
  let fallbackVal = '';
  if (input.fallback !== undefined) {
    fallbackVal = input.fallback;
  }
  try {
    if (!hasLocalStorage()) return fallbackVal;

    const raw = window.localStorage.getItem(input.key);
    if (raw !== null) return raw;

    return fallbackVal;
  } catch {
    return fallbackVal;
  }
}

/**
 * 安全写入字符串值至 localStorage（隐私模式或超额静默忽略）。
 * 调用方：HttpBase.ts、BotStore.ts、UiPrefsHelper.ts、WorkspaceStore.ts。
 * @param input 存储键名与目标字符串值。
 * @returns 无返回值。
 */
export function writeStorageString(input: {
  /** localStorage 存储键名。 */
  readonly key: string;
  /** 待持久化的字符串值。 */
  readonly value: string;
}): void {
  try {
    if (!hasLocalStorage()) return;

    window.localStorage.setItem(input.key, input.value);
  } catch {
    return;
  }
}

/**
 * 安全删除 localStorage 指定键名。
 * 调用方：HttpBase.ts。
 * @param input 待移除的存储键名对象。
 * @returns 无返回值。
 */
export function removeStorageKey(input: {
  /** 待移除的 localStorage 存储键名。 */
  readonly key: string;
}): void {
  try {
    if (!hasLocalStorage()) return;

    window.localStorage.removeItem(input.key);
  } catch {
    return;
  }
}

/**
 * 从 sessionStorage 安全读取字符串值（仅当前标签页会话有效）。
 * 调用方：HttpBase.ts。
 * @param input 存储键名对象。
 * @returns 读取到的原始字符串（缺省返回空串）。
 */
export function readSessionStorageString(input: {
  /** sessionStorage 存储键名。 */
  readonly key: string;
}): string {
  try {
    if (!hasSessionStorage()) return '';

    const raw = window.sessionStorage.getItem(input.key);
    if (raw !== null) return raw;

    return '';
  } catch {
    return '';
  }
}

/**
 * 安全写入字符串值至 sessionStorage（用于未勾选记住登录时的临时会话凭证）。
 * 调用方：HttpBase.ts。
 * @param input 存储键名与目标字符串值。
 * @returns 无返回值。
 */
export function writeSessionStorageString(input: {
  /** sessionStorage 存储键名。 */
  readonly key: string;
  /** 待写入的字符串值。 */
  readonly value: string;
}): void {
  try {
    if (!hasSessionStorage()) return;

    window.sessionStorage.setItem(input.key, input.value);
  } catch {
    return;
  }
}

/**
 * 安全移除 sessionStorage 指定键名。
 * 调用方：HttpBase.ts。
 * @param input 待移除的键名对象。
 * @returns 无返回值。
 */
export function removeSessionStorageKey(input: {
  /** 待移除的 sessionStorage 存储键名。 */
  readonly key: string;
}): void {
  try {
    if (!hasSessionStorage()) return;

    window.sessionStorage.removeItem(input.key);
  } catch {
    return;
  }
}

/**
 * 从 localStorage 安全读取并解析普通 JSON 对象（非对象、数组或解析异常返回 undefined）。
 * 调用方：BotStore.ts。
 * @param input 存储键名对象。
 * @returns 解析成功的普通键值对对象或 undefined。
 */
export function readStorageJsonObject(input: {
  /** localStorage 存储键名。 */
  readonly key: string;
}): Record<string, unknown> | undefined {
  try {
    const raw = readStorageString({ key: input.key });
    if (raw.trim().length === 0) return undefined;

    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;

    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * 安全序列化任意可 JSON 化数据并写入 localStorage。
 * 调用方：BotStore.ts。
 * @param input 存储键名与待序列化数据值。
 * @returns 无返回值。
 */
export function writeStorageJson(input: {
  /** localStorage 存储键名。 */
  readonly key: string;
  /** 待 JSON 序列化的值对象。 */
  readonly value: unknown;
}): void {
  try {
    const serialized: unknown = JSON.stringify(input.value);
    if (typeof serialized !== 'string') return;

    writeStorageString({ key: input.key, value: serialized });
  } catch {
    return;
  }
}
