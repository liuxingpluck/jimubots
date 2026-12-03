// @ts-check
/**
 * 积木 AI 总线载荷 JSON 快照落盘工具：
 * 负责将非平凡的跨模块入参、返回值与事件载荷脱敏清洗后写入 logs/payloads/YYYYMMDD/*.json，
 * 并返回相对于当前日志文件的正斜杠相对路径，便于在 VSCode 中 Ctrl+点击直达或在前端抽屉展开预览。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 敏感字段键名匹配正则（落盘前统一脱敏，绝不写入明文密钥）。 */
const SECRET_KEY_RE = /(?:api|encrypt|private)[-_]?key|token|secret|password|authorization|cookie|credential/iu;

/** 单字符串最大保留长度（超出自动截断，防止单份快照撑爆磁盘）。 */
const MAX_STRING_LEN = 4000;

/** 递归脱敏最大深度、单对象最大键数与单数组最大元素数。 */
const MAX_CLONE_DEPTH = 6;
const MAX_OBJECT_KEYS = 80;
const MAX_ARRAY_ITEMS = 60;

/** 触发落盘的最小序列化 JSON 字节阈值（避免为简单原始值产生大量零碎文件）。 */
const MIN_PERSIST_JSON_LEN = 96;

/** 单日载荷快照最大文件配额与历史快照保留天数（防止长期运行撑爆磁盘）。 */
const MAX_DAILY_PAYLOAD_FILES = 2000;
const PAYLOAD_RETENTION_DAYS = 7;

/** 已创建的当日快照目录缓存，避免热路径反复触发 mkdirSync。 */
const ensuredDayDirs = new Set();

/** 按日记录的快照写入计数，超过配额自动停写新快照。 */
/** @type {Map<string, number>} */
const dailyWriteCount = new Map();

/** 进程内单调递增序号，防止同一毫秒多条日志文件名冲突。 */
let payloadSeq = 0;

/**
 * 清理超过保留天数的历史载荷快照目录（每日首次落盘时顺手执行一次，失败静默忽略）。
 * 建议英文：pruneExpiredPayloadDirs
 * @param {{ readonly payloadsRoot: string, readonly todayDay: string }} input 快照根目录与当日日期串。
 */
function 清理过期快照目录(input) {
  try {
    const entries = fs.readdirSync(input.payloadsRoot, { withFileTypes: true });
    const dayDirs = entries
      .filter((entry) => entry.isDirectory() && /^\d{8}$/u.test(entry.name) && entry.name <= input.todayDay)
      .map((entry) => entry.name)
      .sort();
    while (dayDirs.length > PAYLOAD_RETENTION_DAYS) {
      const oldest = dayDirs.shift();
      if (oldest === undefined) {
        break;
      }
      fs.rmSync(path.join(input.payloadsRoot, oldest), { recursive: true, force: true });
    }
  } catch {
    return;
  }
}

/**
 * 将正整数左补零为指定宽度字符串。
 * 建议英文：padInt
 * @param {{ readonly value: number, readonly width: number }} input 非负整数与目标宽度。
 * @returns {string} 左补零后的数字字符串。
 */
function 补零整数(input) {
  return String(input.value).padStart(input.width, '0');
}

/**
 * 格式化本地日期目录名（YYYYMMDD）与时分秒毫秒前缀（HHMMSSmmm）。
 * 建议英文：formatDateStamp
 * @param {Date} now 当前时间对象。
 * @returns {{ readonly day: string, readonly stamp: string }} 日期目录名与时间戳片段。
 */
function 生成日期戳(now) {
  const yyyy = String(now.getFullYear());
  const mm = 补零整数({ value: now.getMonth() + 1, width: 2 });
  const dd = 补零整数({ value: now.getDate(), width: 2 });
  const hh = 补零整数({ value: now.getHours(), width: 2 });
  const mi = 补零整数({ value: now.getMinutes(), width: 2 });
  const ss = 补零整数({ value: now.getSeconds(), width: 2 });
  const ms = 补零整数({ value: now.getMilliseconds(), width: 3 });
  return { day: `${yyyy}${mm}${dd}`, stamp: `${hh}${mi}${ss}${ms}` };
}

/**
 * 递归脱敏并裁剪任意运行时值，确保可安全 JSON 序列化且零敏感泄漏。
 * 建议英文：sanitizeForJson
 * @param {{ readonly value: unknown, readonly depth: number, readonly seen: WeakSet<object> }} input 待清洗值与递归状态。
 * @returns {unknown} 可安全序列化的脱敏副本。
 */
function 脱敏清洗值(input) {
  const value = input.value;
  if (value === undefined) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const scrubbed = value
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/giu, 'Bearer ***')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, 'sk-***')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/giu, '$1***@');
    if (scrubbed.length <= MAX_STRING_LEN) return scrubbed;

    return `${scrubbed.slice(0, MAX_STRING_LEN)}...(已截断，共 ${String(scrubbed.length)} 字符)`;
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function') return '[Function]';
  if (value instanceof AbortSignal) return { aborted: value.aborted };
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return `[${typeof value}]`;

  if (input.depth >= MAX_CLONE_DEPTH) return '[MaxDepth]';
  if (input.seen.has(value)) return '[Circular]';

  input.seen.add(value);
  if (Array.isArray(value)) {
    /** @type {unknown[]} */
    const arrOut = [];
    const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
    for (let idx = 0; idx < limit; idx += 1) {
      arrOut.push(脱敏清洗值({ value: value[idx], depth: input.depth + 1, seen: input.seen }));
    }
    if (value.length > MAX_ARRAY_ITEMS) {
      arrOut.push(`...(其余 ${String(value.length - MAX_ARRAY_ITEMS)} 项已省略)`);
    }
    return arrOut;
  }

  /** @type {Record<string, unknown>} */
  const objOut = {};
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value));
  const keyLimit = Math.min(entries.length, MAX_OBJECT_KEYS);
  for (let idx = 0; idx < keyLimit; idx += 1) {
    const pair = entries[idx];
    if (pair === undefined) {
      continue;
    }
    const key = pair[0];
    if (SECRET_KEY_RE.test(key)) {
      objOut[key] = '[REDACTED]';
      continue;
    }
    objOut[key] = 脱敏清洗值({ value: pair[1], depth: input.depth + 1, seen: input.seen });
  }
  if (entries.length > MAX_OBJECT_KEYS) {
    objOut._truncatedKeys = entries.length - MAX_OBJECT_KEYS;
  }
  return objOut;
}

/**
 * 将一次总线调用或事件的详细载荷脱敏写入 JSON 快照文件，返回相对日志文件的正斜杠路径。
 * 建议英文：savePayloadSnapshot
 * @param {{
 *   readonly logDir: string,
 *   readonly sessionId: string,
 *   readonly kind: string,
 *   readonly target: string,
 *   readonly location: string,
 *   readonly reason: string,
 *   readonly rawArgs?: readonly unknown[],
 *   readonly rawResult?: unknown,
 *   readonly rawPayload?: unknown,
 *   readonly error?: string,
 * }} input 日志目录、归属会话与待存档载荷字段。
 * @returns {string} 相对当前日志文件的 JSON 路径（未达落盘门槛或禁用写盘时返回空串）。
 */
export function 保存载荷快照(input) {
  if (input.logDir.length === 0) return '';

  const seen = new WeakSet();
  /** @type {Record<string, unknown>} */
  const dataBody = {};
  if (input.rawArgs !== undefined && input.rawArgs.length > 0) {
    dataBody.args = 脱敏清洗值({ value: input.rawArgs, depth: 0, seen });
  }
  if (input.rawResult !== undefined) {
    dataBody.result = 脱敏清洗值({ value: input.rawResult, depth: 0, seen });
  }
  if (input.rawPayload !== undefined) {
    dataBody.payload = 脱敏清洗值({ value: input.rawPayload, depth: 0, seen });
  }
  if (typeof input.error === 'string' && input.error.length > 0) {
    dataBody.error = input.error;
  }

  const bodyKeys = Object.keys(dataBody);
  if (bodyKeys.length === 0) return '';

  const probeLen = JSON.stringify(dataBody).length;
  if (probeLen < MIN_PERSIST_JSON_LEN && typeof input.error !== 'string') return '';

  const now = new Date();
  const { day, stamp } = 生成日期戳(now);
  const payloadsRoot = path.join(input.logDir, 'payloads');
  const dayDir = path.join(payloadsRoot, day);
  let writtenToday = dailyWriteCount.get(dayDir);
  if (writtenToday === undefined) {
    writtenToday = 0;
  }
  if (writtenToday >= MAX_DAILY_PAYLOAD_FILES) return '';

  if (!ensuredDayDirs.has(dayDir)) {
    fs.mkdirSync(dayDir, { recursive: true });
    ensuredDayDirs.add(dayDir);
    清理过期快照目录({ payloadsRoot, todayDay: day });
  }
  dailyWriteCount.set(dayDir, writtenToday + 1);

  payloadSeq = (payloadSeq + 1) % 10000;
  const seqText = 补零整数({ value: payloadSeq, width: 4 });
  let scopePrefix = 'jimu';
  if (input.sessionId.length > 0) {
    scopePrefix = input.sessionId;
  }
  const fileName = `${scopePrefix}_${stamp}_${seqText}.json`;
  const fullPath = path.join(dayDir, fileName);

  const snapshot = {
    time: now.toISOString(),
    kind: input.kind,
    target: input.target,
    location: input.location,
    reason: input.reason,
    ...dataBody,
  };
  try {
    fs.writeFileSync(fullPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  } catch {
    return '';
  }

  if (input.sessionId.length > 0) {
    return `../payloads/${day}/${fileName}`;
  }
  return `payloads/${day}/${fileName}`;
}
