/**
 * src8 通用对象、字符串、数组与错误摘要底层工具集。
 */

/** 防止原型链污染的保留键名集合。 */
export const RESERVED_PROTO_KEYS = new Set<string>([
  '__proto__',      /** 阻止写入原型链指针 */
  'constructor',    /** 阻止覆盖构造函数引用 */
  'prototype',      /** 阻止污染对象原型属性 */
]);

/**
 * 判断未知值是否为普通键值对象（排除 null 与数组）。
 * @param value 待检测的未知值。
 * @returns 为普通对象时返回 true。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 安全将未知值规整为普通键值对象（非对象返回空对象）。
 * @param value 待规整的未知值。
 * @returns 普通键值对象。
 */
export function asRecord(value: unknown): Record<string, unknown> {
  if (isPlainRecord(value)) return value;

  return {};
}

/**
 * 安全读取字符串字段（支持多别名兼容蛇形与驼峰，未命中返回空串）。
 * @param record 原始键值对象。
 * @param keys 按优先级排列的候选字段名列表。
 * @returns 去除首尾空白后的字符串。
 */
export function readStringField(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const rawValue = record[key];
    if (typeof rawValue === 'string' && rawValue.trim().length > 0) return rawValue.trim();
  }
  return '';
}

/**
 * 从未知数组字段中提取非空字符串列表（忽略非字符串或空白项）。
 * @param rawList 原始字段值。
 * @returns 规整后的非空字符串数组。
 */
export function readStringList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];

  const items: string[] = [];  //M 过滤后的有效字符串集合
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim().length > 0) {
      items.push(item.trim());
    }
  }
  return items;
}

/**
 * 从未知异常对象中提取可读错误描述文本。
 * @param error 捕获到的未知异常值。
 * @returns 人类可读的错误摘要字符串。
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;

  return String(error);
}
