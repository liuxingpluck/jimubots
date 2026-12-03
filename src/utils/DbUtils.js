// @ts-check
/**
 * 积木 AI 数据库通用底层纯辅助函数集（面向 Bun 原生 bun:sqlite）：
 * 提供绑定参数规整、数据库路径解析、合法表名校验、Statement 句柄追踪与 ext_json 扩展列安全读写。
 */
import * as path from 'node:path';
import * as recordUtils from './RecordUtils.js';

/** SQLite 默认数据库文件名。 */
export const DEFAULT_DB_FILE_NAME = 'jimu.db';

/** SQL 表名白名单正则（防 DDL 标识拼接注入）。 */
const SAFE_TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * 规整绑定参数：将 SQLite 原始绑定参数规整为 bun:sqlite 兼容的标量数组。
 * @param {readonly unknown[] | undefined} params 原始入参数组。
 * @returns {Array<import('bun:sqlite').SQLQueryBindings>} 规整后的标量数组。
 */
export function normalizeSqlParams(params) {
  if (params === undefined) return [];

  /** @type {Array<import('bun:sqlite').SQLQueryBindings>} */
  const normalized = [];
  for (const item of params) {
    if (item === undefined || item === null) {
      normalized.push(null);
      continue;
    }
    if (typeof item === 'boolean') {
      if (item) {
        normalized.push(1);
        continue;
      }
      normalized.push(0);
      continue;
    }
    if (
      typeof item === 'string'
      || typeof item === 'number'
      || typeof item === 'bigint'
      || item instanceof Uint8Array
    ) {
      normalized.push(item);
      continue;
    }
    throw new Error(`[Store] 不支持的 SQL 参数类型：${typeof item}`);
  }
  return normalized;
}

/**
 * 解析数据库路径：解析并校验最终 SQLite 数据库文件路径（支持 :memory: 或数据目录下文件）。
 * @param {{ readonly dataRoot: string, readonly customDbPath?: string }} input 数据根目录与可选覆盖路径。
 * @returns {string} 数据库路径（:memory: 或绝对文件路径）。
 */
export function resolveDbPath(input) {
  if (input.customDbPath !== undefined && input.customDbPath.trim().length > 0) {
    const trimmed = input.customDbPath.trim();
    if (trimmed === ':memory:') return ':memory:';

    return path.resolve(trimmed);
  }
  return path.join(input.dataRoot, DEFAULT_DB_FILE_NAME);
}

/**
 * 校验安全表名：校验物理数据表名符合白名单正则（防 DDL 标识拼接注入）并返回规范名称。
 * @param {string} tableName 待校验的物理数据表名。
 * @returns {string} 去除首尾空白后的合法物理表名。
 */
export function assertSafeTableName(tableName) {
  const cleanName = tableName.trim();
  if (!SAFE_TABLE_NAME_RE.test(cleanName)) {
    throw new Error(`[Store] 非法的数据表名称：${tableName}`);
  }
  return cleanName;
}

/**
 * 追踪预编译语句：记录 bun:sqlite 生成的 Statement 弱引用，确保关库前统一 finalize 释放 Windows 句柄锁。
 * @param {import('bun:sqlite').Database} rawDb bun:sqlite 原始数据库实例。
 * @returns {{ readonly finalizeAll: () => void }} 句柄回收控制对象。
 */
export function trackPreparedStatements(rawDb) {
  /** @type {Set<WeakRef<{ finalize: () => void }>>} */
  const statementRefs = new Set();
  const cleanupRegistry = new FinalizationRegistry((/** @type {WeakRef<{ finalize: () => void }>} */ ref) => {
    statementRefs.delete(ref);
  });
  const originPrepare = rawDb.prepare.bind(rawDb);

  /**
   * 包装 prepare 调用并登记生成语句的弱引用，防止 Drizzle 未显式 finalize 导致 Windows 目录删库报 EBUSY。
   * @param {string} sqlText SQL 语句文本。
   * @param {import('bun:sqlite').SQLQueryBindings | import('bun:sqlite').SQLQueryBindings[]} [params] 可选绑定参数。
   * @returns {import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>} 语句对象。
   */
  const trackedPrepare = function trackedPrepare(sqlText, params) {
    /** @type {unknown} */
    let rawStmt;
    if (params === undefined) {
      rawStmt = originPrepare(sqlText);
    }
    if (params !== undefined) {
      rawStmt = originPrepare(sqlText, /** @type {import('bun:sqlite').SQLQueryBindings} */ (params));
    }
    const safeStmt = /** @type {import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>} */ (
      rawStmt
    );
    const ref = new WeakRef(safeStmt);
    statementRefs.add(ref);
    cleanupRegistry.register(safeStmt, ref);
    return safeStmt;
  };
  Object.defineProperty(rawDb, 'prepare', { value: trackedPrepare, configurable: true, writable: true });

  return {
    /**
     * 释放当前全部尚未回收的预编译语句句柄并清空追踪集合。
     * @returns {void} 无返回值。
     */
    finalizeAll() {
      for (const ref of statementRefs) {
        const stmt = ref.deref();
        if (stmt !== undefined) {
          try {
            stmt.finalize();
          } catch {
            // 忽略已显式释放过的语句重复 finalize 异常。
          }
        }
      }
      statementRefs.clear();
      // 通知 Bun 同步回收待释放 Statement 包装对象，避免 Windows 下 close() 残留 WAL/SHM 句柄锁。
      const bunRuntime = recordUtils.toPlainObject(Reflect.get(globalThis, 'Bun'));
      if (typeof bunRuntime.gc === 'function') {
        Reflect.apply(bunRuntime.gc, bunRuntime, [true]);
      }
    },
  };
}

/**
 * 读取扩展列：安全解析数据库 ext_json 列文本为普通键值对象（损坏或空值回落空对象）。
 * @param {unknown} rawJson ext_json 原始字符串值。
 * @returns {Record<string, unknown>} 解析后的普通键值对象。
 */
export function readExtJson(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) return {};

  try {
    /** @type {unknown} */
    const decoded = JSON.parse(rawJson);
    return recordUtils.toPlainObject(decoded);
  } catch {
    return {};
  }
}

/**
 * 写入扩展列：将未知扩展字段安全合并并序列化为 ext_json 列文本。
 * @param {{ readonly baseJson: unknown, readonly patch: Record<string, unknown> }} input 现有扩展列值与待合并字段。
 * @returns {string} 序列化后的 JSON 字符串。
 */
export function writeExtJson(input) {
  let baseObj = recordUtils.toPlainObject(input.baseJson);
  if (typeof input.baseJson === 'string') {
    baseObj = readExtJson(input.baseJson);
  }
  const cleanPatch = recordUtils.toPlainObject(input.patch);
  /** @type {Record<string, unknown>} */
  const merged = { ...baseObj };
  for (const [key, val] of Object.entries(cleanPatch)) {
    if (recordUtils.RESERVED_PROTO_KEYS.has(key)) {
      continue;
    }
    merged[key] = val;
  }
  return JSON.stringify(merged);
}
