/**
 * JimuBots #266 参数脱敏快照与确定性差分纯函数库（src/utils/ParamDiff.ts）：
 * 1. 严守 SEC-02 先脱敏再比较铁律：原始敏感值绝不进入 diff 计算，也不暴露敏感字段是否发生变化；
 * 2. 支持深度/键数/字符串长度/数组元素数硬上限截断与循环引用阻断；
 * 3. 无 Node 专属依赖，供服务端 `trace` 与浏览器端 `apps/stack-doc` 共同复用。
 */
import type {
  ParamDiffEntry,
  ParamDiffSummary,
  RedactedJson,
} from '../types/StackDoc.ts';

/** 统一脱敏占位符（与 SEC-02 保持一致）。 */
export const STACK_DOC_REDACTED = '***REDACTED***';

/** 超出递归深度限制占位符。 */
export const STACK_DOC_DEPTH_LIMIT = '***DEPTH_LIMIT***';

/** 默认最大递归深度。 */
export const DEFAULT_MAX_DEPTH = 4;

/** 默认单对象最大键数上限。 */
export const DEFAULT_MAX_KEYS = 64;

/** 默认单字符串最大保留长度。 */
export const DEFAULT_MAX_STRING_LEN = 256;

/** 默认数组最大保留元素数。 */
export const DEFAULT_MAX_ARRAY_ITEMS = 20;

/** Stack-Doc 实时采集全量参数限额（保留完整路径/长工具清单/安全正文，严守 SEC-02 脱敏与防爆兜底）。 */
export const STACK_DOC_FULL_LIMITS: SnapshotRedactLimits = {
  maxDepth: 8,
  maxKeys: 128,
  maxStringLen: 8192,
  maxArrayItems: 128,
};

/** 显式敏感键名词表（SEC-02）。 */
const SENSITIVE_EXACT_KEYS = new Set<string>([
  'password_scrypt',
  'password_sha256',
  'password',
  'passwd',
  'passphrase',
  'token',
  'api_key',
  'apikey',
  'api_keys',
  'app_secret',
  'appsecret',
  'access_token',
  'refresh_token',
  'verification_token',
  'worker_token',
  'workertoken',
  'encrypt_key',
  'client_secret',
  'private_key',
  'secret',
  'authorization',
  'cookie',
  'cookies',
  'set-cookie',
  'set_cookie',
  'x-jimu-token',
  'x-api-key',
  'x_api_key',
  'x-auth-token',
  'x-access-token',
]);

/** 原型链保留危险键名集合。 */
const RESERVED_PROTO_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

/** 匹配以 password 开头的密码派生字段名。 */
const PASSWORD_PREFIX_RE = /^password/iu;

/** 匹配蛇形/短横线敏感后缀。 */
const SENSITIVE_SNAKE_SUFFIX_RE = /(?:^|[_-])(?:token|secret|key|authorization|password|passwd|passphrase|cookie)s?$/iu;

/** 匹配驼峰命名敏感后缀。 */
const SENSITIVE_CAMEL_SUFFIX_RE =
  /(?<=[a-z0-9])(?:Token|Secret|Key|Authorization|Password|Passwd|Passphrase|Cookie)s?$/u;

/** 匹配裸密钥串（PEM/URL凭证/Bearer/Basic/sk/jbp/gh/xox/glpat/AKIA/JWT/Cookie/KV/中文标签）。 */
const INLINE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu;
const INLINE_URL_CRED_RE = new RegExp(
  '(\\b(?:https?|socks5h?|wss?|ftp|ftps|redis|rediss|postgres|postgresql|mysql|'
    + 'mongodb(?:\\+srv)?|amqp|amqps):\\/\\/)([^:@/\\s]+):([^@/\\s]+)@',
  'giu',
);
const INLINE_BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu;
const INLINE_SK_RE = new RegExp(
  '\\b(?:sk-[A-Za-z0-9._-]{6,}|jbp_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|'
    + 'github_pat_[A-Za-z0-9_]{10,}|xoxb-[A-Za-z0-9-]{8,}|xoxp-[A-Za-z0-9-]{10,}|'
    + 'glpat-[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16})\\b',
  'gu',
);
const INLINE_JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu;
const INLINE_COOKIE_RE = /\b(set-cookie|cookie)\s*[:=]\s*[^\r\n]+/giu;
const INLINE_KV_RE = new RegExp(
  '((?:\\\\"|["\'])?(?:password_scrypt|password_sha256|password|passwd|passphrase|'
    + 'x-api-key|x_api_key|x-jimu-token|x-auth-token|x-access-token|'
    + 'api_key|apiKey|apikey|api_keys|apiKeys|app_secret|appSecret|app-secret|'
    + 'access_token|accessToken|refresh_token|refreshToken|verification_token|verificationToken|'
    + 'worker_token|workerToken|encrypt_key|encryptKey|client_secret|clientSecret|'
    + 'private_key|privateKey|secret|token|authorization|set-cookie|set_cookie|cookie|cookies)'
    + '(?:\\\\"|["\'])?\\s*[:=]\\s*)'
    + '(?:\\\\"((?:(?!\\\\")[^\\r\\n])*)\\\\"|"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|'
    + '((?:(?!\\\\["\'])[^\\s,;}\\]"\'\\r\\n])+))',
  'giu',
);
const INLINE_FEISHU_SECRET_SPACE_RE = new RegExp(
  '(\\b(?:app_secret|appSecret|app-secret|feishu[_-]?secret)\\b\\s+)'
    + '(?:"([A-Za-z0-9_-]{24,64})"|\'([A-Za-z0-9_-]{24,64})\'|([A-Za-z0-9]{28,64}))\\b',
  'giu',
);
const INLINE_ZH_SECRET_RE = new RegExp(
  '((?:密码|密钥|秘钥|口令|令牌|私钥)\\s*[：:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|“([^”\\r\\n]*)”|([^\\s,;，；。！？!?}\\]\\r\\n]+))',
  'gu',
);

/** 参数快照脱敏配置选项。 */
export interface SnapshotRedactLimits {
  readonly maxDepth?: number;          /** 最大递归深度（默认 4） */
  readonly maxKeys?: number;           /** 单对象最大保留键数（默认 64） */
  readonly maxStringLen?: number;      /** 单字符串最大保留长度（默认 256） */
  readonly maxArrayItems?: number;     /** 数组最大保留元素数（默认 20） */
  readonly revealSecrets?: boolean;    /** 仅允许本机回环管理员显式置 true 跳过脱敏（默认 false） */
}

/** 内部规范化后的限额结构。 */
interface ResolvedLimits {
  readonly maxDepth: number;          /** 最大递归深度 */
  readonly maxKeys: number;           /** 单对象最大键数 */
  readonly maxStringLen: number;      /** 单字符串最大长度 */
  readonly maxArrayItems: number;     /** 数组最大元素数 */
  readonly revealSecrets: boolean;    /** 是否跳过敏感字段脱敏（仅本机回环管理员显式开启） */
}

/** 脱敏快照执行结果。 */
export interface RedactedSnapshotResult {
  readonly value: RedactedJson;       /** 脱敏且裁剪后的纯 JSON 值 */
  readonly truncated: boolean;        /** 是否发生任意维度截断 */
  readonly redactedCount: number;     /** 本次快照命中的敏感键计数 */
}

/** `computeParamDiff` 单对象入参（遵循 `#783`）。 */
export interface ComputeParamDiffInput {
  readonly before: unknown;                  /** 变化前原始或已脱敏对象 */
  readonly after: unknown;                   /** 变化后原始或已脱敏对象 */
  readonly alreadyRedacted?: boolean;        /** 若入参已由 redactParamSnapshot 处理可置 true */
  readonly limits?: SnapshotRedactLimits;    /** 可选覆盖截断限额 */
}

/** `computeParamDiff` 返回结果。 */
export interface ComputeParamDiffResult {
  readonly before: RedactedJson;                  /** 脱敏后的 before 快照 */
  readonly after: RedactedJson;                   /** 脱敏后的 after 快照 */
  readonly entries: readonly ParamDiffEntry[];    /** 差异条目（不含 unchanged） */
  readonly summary: ParamDiffSummary;             /** 各类差异计数摘要 */
}

/**
 * 判断键名是否属于 SEC-02 敏感凭证字段。
 * @param key 字段键名。
 * @returns 需要强制脱敏返回 true。
 */
export function isParamSensitiveKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (lower.length === 0) return false;
  if (SENSITIVE_EXACT_KEYS.has(lower)) return true;
  if (PASSWORD_PREFIX_RE.test(key)) return true;
  if (SENSITIVE_SNAKE_SUFFIX_RE.test(key)) return true;

  return SENSITIVE_CAMEL_SUFFIX_RE.test(key);
}

/**
 * 清洗明文字符串中可能夹带的内联凭证并按长度上限截断。
 * @param raw 原始文本。
 * @param maxLen 字符串最大保留长度。
 * @returns 脱敏文本及是否截断标记。
 */
export function redactParamString(raw: string, maxLen: number = DEFAULT_MAX_STRING_LEN): {
  readonly text: string;          /** 清洗截断后的字符串 */
  readonly truncated: boolean;    /** 是否发生长度截断 */
} {
  if (raw === STACK_DOC_REDACTED || raw === STACK_DOC_DEPTH_LIMIT) {
    return { text: raw, truncated: false };
  }

  let cleaned = raw.replace(INLINE_PEM_RE, STACK_DOC_REDACTED);
  cleaned = cleaned.replace(INLINE_URL_CRED_RE, '$1***:***@');
  cleaned = cleaned.replace(INLINE_BEARER_RE, `$1 ${STACK_DOC_REDACTED}`);
  cleaned = cleaned.replace(INLINE_JWT_RE, STACK_DOC_REDACTED);
  cleaned = cleaned.replace(INLINE_SK_RE, STACK_DOC_REDACTED);
  cleaned = cleaned.replace(INLINE_COOKIE_RE, `$1: ${STACK_DOC_REDACTED}`);
  cleaned = cleaned.replace(
    INLINE_KV_RE,
    (
      full: string,
      prefix: string,
      escapedDq: string | undefined,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
    ): string => {
      if (escapedDq !== undefined) {
        if (escapedDq.length === 0 || escapedDq === STACK_DOC_REDACTED) return full;

        return `${prefix}\\"${STACK_DOC_REDACTED}\\"`;
      }
      if (dq !== undefined) {
        if (dq.length === 0 || dq === STACK_DOC_REDACTED) return full;

        return `${prefix}"${STACK_DOC_REDACTED}"`;
      }
      if (sq !== undefined) {
        if (sq.length === 0 || sq === STACK_DOC_REDACTED) return full;

        return `${prefix}'${STACK_DOC_REDACTED}'`;
      }
      if (bare === undefined || bare.length === 0 || bare === STACK_DOC_REDACTED) return full;
      if (bare.startsWith('{') || bare.startsWith('[')) return full;

      const lowerBare = bare.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return full;

      return `${prefix}${STACK_DOC_REDACTED}`;
    },
  );
  cleaned = cleaned.replace(
    INLINE_FEISHU_SECRET_SPACE_RE,
    (
      full: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      bare: string | undefined,
    ): string => {
      if (dq !== undefined) {
        if (dq === STACK_DOC_REDACTED) return full;

        return `${prefix}"${STACK_DOC_REDACTED}"`;
      }
      if (sq !== undefined) {
        if (sq === STACK_DOC_REDACTED) return full;

        return `${prefix}'${STACK_DOC_REDACTED}'`;
      }
      if (bare === undefined || bare === STACK_DOC_REDACTED) return full;

      return `${prefix}${STACK_DOC_REDACTED}`;
    },
  );
  cleaned = cleaned.replace(
    INLINE_ZH_SECRET_RE,
    (
      full: string,
      prefix: string,
      dq: string | undefined,
      sq: string | undefined,
      cnq: string | undefined,
      bare: string | undefined,
    ): string => {
      if (dq !== undefined) {
        if (dq.length === 0 || dq === STACK_DOC_REDACTED) return full;

        return `${prefix}"${STACK_DOC_REDACTED}"`;
      }
      if (sq !== undefined) {
        if (sq.length === 0 || sq === STACK_DOC_REDACTED) return full;

        return `${prefix}'${STACK_DOC_REDACTED}'`;
      }
      if (cnq !== undefined) {
        if (cnq.length === 0 || cnq === STACK_DOC_REDACTED) return full;

        return `${prefix}“${STACK_DOC_REDACTED}”`;
      }
      if (bare === undefined || bare.length === 0 || bare === STACK_DOC_REDACTED) return full;

      return `${prefix}${STACK_DOC_REDACTED}`;
    },
  );

  if (cleaned.length > maxLen) {
    const omitted = cleaned.length - maxLen;
    return {
      text: `${cleaned.slice(0, maxLen)}***TRUNCATED(${String(omitted)})***`,
      truncated: true,
    };
  }
  return { text: cleaned, truncated: false };
}

/** 切分围栏代码块、行内代码与 URL 的正则（跳过这些区段以防误触发 `#debug` / `#调试`）。 */
const STACK_DOC_DEBUG_SKIP_SEGMENT_RE =
  /(```[\s\S]*?```|`[^`]*`|\b(?:https?|ftp|wss?):\/\/[^\s<>()[\]"'`]+)/giu;

/** 匹配用户消息非代码、非 URL 区段中独立边界的 `#调试` / `#debug` / `#追踪` / `#trace` 触发标记。 */
const STACK_DOC_DEBUG_TAG_RE = new RegExp(
  '(?:^|(?<=[\\s,;:，；：。！？!?（）【】\\u4e00-\\u9fff]))'
    + '#(?:调试追踪|调试|追踪|trace|debug)'
    + '(?=$|[\\s,;:，；：。！？!?（）【】\\u4e00-\\u9fff])',
  'iu',
);

/**
 * 判断用户消息正文是否包含独立边界的 `#调试` 或 `#debug` 深度采集触发标记（自动跳过代码块与 URL）。
 * @param text 用户原始消息文本。
 * @returns 命中调试标记返回 true。
 */
export function isStackDocDebugText(text: string): boolean {
  if (text.trim().length === 0) return false;

  const segments = text.split(STACK_DOC_DEBUG_SKIP_SEGMENT_RE);
  let cursor = 0;
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx] ?? '';
    const segStart = cursor;
    cursor += seg.length;
    const segEnd = cursor;
    if (idx % 2 === 1 || seg.length === 0) {
      continue;
    }
    let leftGuard = '';
    if (segStart > 0) {
      leftGuard = '`';
    }
    let rightGuard = '';
    if (segEnd < text.length) {
      rightGuard = '`';
    }
    if (STACK_DOC_DEBUG_TAG_RE.test(`${leftGuard}${seg}${rightGuard}`)) return true;
  }
  return false;
}

/**
 * 为用户消息或回复生成经 SEC-02 强脱敏的单行安全预览（默认上限 80 字，绝不泄露明文密钥）。
 * @param rawText 原始文本。
 * @param maxLen 最大保留字符数（默认 80）。
 * @returns 脱敏且折叠空白后的短预览文本。
 */
export function buildRedactedTextPreview(rawText: string, maxLen = 80): string {
  const safeLimit = Math.max(8, Math.floor(maxLen));
  const scrubbed = redactParamString(rawText, Math.max(safeLimit * 3, 256)).text;
  const singleLine = scrubbed.replace(/\s+/gu, ' ').trim();
  if (singleLine.length <= safeLimit) return singleLine;

  return `${singleLine.slice(0, safeLimit)}…`;
}

/**
 * 规范化截断限额配置。
 * @param limits 可选外部覆盖限额。
 * @returns 完整合法的限额对象。
 */
function resolveLimits(limits?: SnapshotRedactLimits): ResolvedLimits {
  let maxDepth = DEFAULT_MAX_DEPTH;
  if (limits?.maxDepth !== undefined && Number.isFinite(limits.maxDepth) && limits.maxDepth >= 1) {
    maxDepth = Math.floor(limits.maxDepth);
  }
  let maxKeys = DEFAULT_MAX_KEYS;
  if (limits?.maxKeys !== undefined && Number.isFinite(limits.maxKeys) && limits.maxKeys >= 1) {
    maxKeys = Math.floor(limits.maxKeys);
  }
  let maxStringLen = DEFAULT_MAX_STRING_LEN;
  if (limits?.maxStringLen !== undefined && Number.isFinite(limits.maxStringLen) && limits.maxStringLen >= 8) {
    maxStringLen = Math.floor(limits.maxStringLen);
  }
  let maxArrayItems = DEFAULT_MAX_ARRAY_ITEMS;
  if (limits?.maxArrayItems !== undefined && Number.isFinite(limits.maxArrayItems) && limits.maxArrayItems >= 1) {
    maxArrayItems = Math.floor(limits.maxArrayItems);
  }
  const revealSecrets = limits?.revealSecrets === true;
  return { maxDepth, maxKeys, maxStringLen, maxArrayItems, revealSecrets };
}

/**
 * 内部递归快照脱敏器：阻断循环引用、过滤原型污染键、对敏感键整枝替换为 ***REDACTED*** 并施加限额。
 * @param value 任意输入值。
 * @param depth 当前深度。
 * @param seen 循环引用集合。
 * @param limits 截断限额。
 * @param stats 统计累加器。
 * @returns 脱敏纯 JSON 值。
 */
function redactInner(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  limits: ResolvedLimits,
  stats: { truncated: boolean; redactedCount: number },
): RedactedJson {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;

  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;

    return String(value);
  }
  if (typeof value === 'bigint') return String(value);

  if (typeof value === 'string') {
    if (limits.revealSecrets) {
      if (value.length > limits.maxStringLen) {
        stats.truncated = true;
        return `${value.slice(0, limits.maxStringLen)}***TRUNCATED(${String(value.length - limits.maxStringLen)})***`;
      }
      return value;
    }
    const res = redactParamString(value, limits.maxStringLen);
    if (res.truncated) {
      stats.truncated = true;
    }
    return res.text;
  }
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;

  if (depth >= limits.maxDepth) {
    stats.truncated = true;
    return STACK_DOC_DEPTH_LIMIT;
  }
  if (value instanceof Date) return value.toISOString();

  if (value instanceof Error) {
    const msgRes = redactParamString(value.message, limits.maxStringLen);
    if (msgRes.truncated) {
      stats.truncated = true;
    }
    return { name: value.name, message: msgRes.text };
  }
  if (typeof value !== 'object') return '[Unsupported]';

  if (seen.has(value)) {
    stats.truncated = true;
    return '[Circular]';
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const outArr: RedactedJson[] = [];
      const takeCount = Math.min(value.length, limits.maxArrayItems);
      for (let idx = 0; idx < takeCount; idx += 1) {
        outArr.push(redactInner(value[idx], depth + 1, seen, limits, stats));
      }
      if (value.length > limits.maxArrayItems) {
        stats.truncated = true;
        outArr.push(`***TRUNCATED(${String(value.length - limits.maxArrayItems)})***`);
      }
      return outArr;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const outObj: { [key: string]: RedactedJson } = {};
    let keptKeys = 0;
    for (const key of keys) {
      if (RESERVED_PROTO_KEYS.has(key)) {
        continue;
      }
      const rawEntry = record[key];
      if (rawEntry === undefined || typeof rawEntry === 'function') {
        continue;
      }
      if (keptKeys >= limits.maxKeys) {
        stats.truncated = true;
        outObj._truncatedKeys = `***TRUNCATED(${String(keys.length - keptKeys)})***`;
        break;
      }
      keptKeys += 1;
      if (!limits.revealSecrets && isParamSensitiveKey(key)) {
        stats.redactedCount += 1;
        outObj[key] = STACK_DOC_REDACTED;
        continue;
      }
      outObj[key] = redactInner(rawEntry, depth + 1, seen, limits, stats);
    }
    return outObj;
  } finally {
    seen.delete(value);
  }
}

/**
 * 对任意运行时参数对象同步深拷贝、脱敏并裁剪为安全纯 JSON 快照（SEC-02）。
 * @param value 原始参数值。
 * @param limits 可选限额覆盖。
 * @returns 脱敏纯 JSON 值与截断统计。
 */
export function redactParamSnapshot(value: unknown, limits?: SnapshotRedactLimits): RedactedSnapshotResult {
  const resolved = resolveLimits(limits);
  const stats = { truncated: false, redactedCount: 0 };
  const redacted = redactInner(value, 0, new WeakSet<object>(), resolved, stats);
  return {
    value: redacted,
    truncated: stats.truncated,
    redactedCount: stats.redactedCount,
  };
}

/**
 * 将 JSON Pointer 路径段转义（RFC 6901：`~` -> `~0`，`/` -> `~1`）。
 * @param segment 原始键名或数组下标。
 * @returns 转义后的路径段。
 */
function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

/**
 * 判定脱敏后的 JSON 值是否为普通键值对象（非 null、非数组）。
 * @param val 待判断值。
 * @returns 为字典对象返回 true。
 */
function isRedactedObject(val: RedactedJson): val is { [key: string]: RedactedJson } {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * 判定脱敏后的值是否包含截断标记串。
 * @param val 脱敏后的值。
 * @returns 含截断占位符返回 true。
 */
function hasTruncatedMarker(val: RedactedJson): boolean {
  if (typeof val === 'string') {
    return val.includes('***TRUNCATED(') || val === STACK_DOC_DEPTH_LIMIT || val === '[Circular]';
  }
  return false;
}

/**
 * 构造空的差异计数摘要。
 * @returns 全部为 0 的 ParamDiffSummary。
 */
export function createEmptyDiffSummary(): ParamDiffSummary {
  return {
    added: 0,
    changed: 0,
    removed: 0,
    redacted: 0,
    unchanged: 0,
  };
}

/** 可变计数累加器。 */
interface MutableDiffCounters {
  added: number;        /** 新增计数 */
  changed: number;      /** 变更计数 */
  removed: number;      /** 删除计数 */
  redacted: number;     /** 脱敏计数 */
  unchanged: number;    /** 未变计数 */
}

/**
 * 递归比较两份已脱敏快照并产出结构化差异条目（按字典序稳定遍历）。
 * @param pointer 当前 JSON Pointer 路径。
 * @param beforeVal 脱敏后的前值。
 * @param afterVal 脱敏后的后值。
 * @param depth 当前深度。
 * @param maxDepth 最大递归比较深度。
 * @param entries 差异条目输出数组。
 * @param counters 差异计数累加器。
 */
function diffRedactedValues(
  pointer: string,
  beforeVal: RedactedJson,
  afterVal: RedactedJson,
  depth: number,
  maxDepth: number,
  revealSecrets: boolean,
  entries: ParamDiffEntry[],
  counters: MutableDiffCounters,
): void {
  if (!revealSecrets && (beforeVal === STACK_DOC_REDACTED || afterVal === STACK_DOC_REDACTED)) {
    counters.redacted += 1;
    entries.push({
      path: pointer || '/',
      kind: 'redacted',
      before: STACK_DOC_REDACTED,
      after: STACK_DOC_REDACTED,
      truncated: false,
    });
    return;
  }

  if (beforeVal === afterVal) {
    counters.unchanged += 1;
    return;
  }

  if (depth < maxDepth && isRedactedObject(beforeVal) && isRedactedObject(afterVal)) {
    const keySet = new Set<string>([...Object.keys(beforeVal), ...Object.keys(afterVal)]);
    const sortedKeys = [...keySet].sort();
    for (const key of sortedKeys) {
      const childPath = `${pointer}/${escapePointerSegment(key)}`;
      const inBefore = Object.hasOwn(beforeVal, key);
      const inAfter = Object.hasOwn(afterVal, key);
      if (!revealSecrets && isParamSensitiveKey(key)) {
        counters.redacted += 1;
        entries.push({
          path: childPath,
          kind: 'redacted',
          before: STACK_DOC_REDACTED,
          after: STACK_DOC_REDACTED,
          truncated: false,
        });
        continue;
      }
      if (!inBefore && inAfter) {
        const nextVal: RedactedJson = afterVal[key] ?? null;
        counters.added += 1;
        entries.push({
          path: childPath,
          kind: 'added',
          before: null,
          after: nextVal,
          truncated: hasTruncatedMarker(nextVal),
        });
        continue;
      }
      if (inBefore && !inAfter) {
        const prevVal: RedactedJson = beforeVal[key] ?? null;
        counters.removed += 1;
        entries.push({
          path: childPath,
          kind: 'removed',
          before: prevVal,
          after: null,
          truncated: hasTruncatedMarker(prevVal),
        });
        continue;
      }
      const leftVal: RedactedJson = beforeVal[key] ?? null;
      const rightVal: RedactedJson = afterVal[key] ?? null;
      diffRedactedValues(childPath, leftVal, rightVal, depth + 1, maxDepth, revealSecrets, entries, counters);
    }
    return;
  }

  if (depth < maxDepth && Array.isArray(beforeVal) && Array.isArray(afterVal)) {
    const maxLen = Math.max(beforeVal.length, afterVal.length);
    for (let idx = 0; idx < maxLen; idx += 1) {
      const childPath = `${pointer}/${String(idx)}`;
      if (idx >= beforeVal.length) {
        const nextItem: RedactedJson = afterVal[idx] ?? null;
        counters.added += 1;
        entries.push({
          path: childPath,
          kind: 'added',
          before: null,
          after: nextItem,
          truncated: hasTruncatedMarker(nextItem),
        });
        continue;
      }
      if (idx >= afterVal.length) {
        const prevItem: RedactedJson = beforeVal[idx] ?? null;
        counters.removed += 1;
        entries.push({
          path: childPath,
          kind: 'removed',
          before: prevItem,
          after: null,
          truncated: hasTruncatedMarker(prevItem),
        });
        continue;
      }
      const leftItem: RedactedJson = beforeVal[idx] ?? null;
      const rightItem: RedactedJson = afterVal[idx] ?? null;
      diffRedactedValues(childPath, leftItem, rightItem, depth + 1, maxDepth, revealSecrets, entries, counters);
    }
    return;
  }

  counters.changed += 1;
  entries.push({
    path: pointer || '/',
    kind: 'changed',
    before: beforeVal,
    after: afterVal,
    truncated: hasTruncatedMarker(beforeVal) || hasTruncatedMarker(afterVal),
  });
}

/**
 * 计算两次参数快照的 SEC-02 脱敏差分：强制先脱敏再比较，绝不泄露敏感键是否发生变化。
 * @param input 包含 before、after 与可选限额的单对象入参。
 * @returns 脱敏快照、差异条目与计数摘要。
 */
export function computeParamDiff(input: ComputeParamDiffInput): ComputeParamDiffResult {
  const resolved = resolveLimits(input.limits);
  const beforeSafe = redactParamSnapshot(input.before, resolved).value;
  const afterSafe = redactParamSnapshot(input.after, resolved).value;

  const entries: ParamDiffEntry[] = [];
  const counters: MutableDiffCounters = {
    added: 0,
    changed: 0,
    removed: 0,
    redacted: 0,
    unchanged: 0,
  };

  if (beforeSafe === null && afterSafe === null) {
    return {
      before: null,
      after: null,
      entries,
      summary: { ...counters },
    };
  }

  diffRedactedValues('', beforeSafe, afterSafe, 0, resolved.maxDepth, resolved.revealSecrets, entries, counters);
  return {
    before: beforeSafe,
    after: afterSafe,
    entries,
    summary: { ...counters },
  };
}
