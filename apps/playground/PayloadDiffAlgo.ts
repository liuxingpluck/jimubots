/**
 * Playground 前端纯客户端载荷结构化对比与敏感字段自动脱敏算法（PayloadDiffAlgo.ts）：
 * 逻辑与后端 src/plugins/playground/PayloadDiff.ts 保持完全一致，确保无后端或离线静态预览时同样秒级可用。
 */

/** 单个字段的差异变化类型。 */
export type ClientDiffChangeType = 'added' | 'removed' | 'changed' | 'type_changed' | 'unchanged';

/** 单条字段级差异明细。 */
export interface ClientPayloadDiffEntry {
  readonly path: string;
  readonly key: string;
  readonly changeType: ClientDiffChangeType;
  readonly beforeValue?: unknown;
  readonly afterValue?: unknown;
  readonly masked: boolean;
  readonly valueTypeBefore?: string;
  readonly valueTypeAfter?: string;
}

/** 载荷对比结果结构（与后端 POST /api/playground/payload-diff 对齐）。 */
export interface ClientPayloadDiffResult {
  readonly summary: {
    readonly totalFields: number;
    readonly added: number;
    readonly removed: number;
    readonly changed: number;
    readonly unchanged: number;
    readonly maskedCount: number;
  };
  readonly entries: readonly ClientPayloadDiffEntry[];
  readonly maskedLeft: unknown;
  readonly maskedRight: unknown;
}

/** 敏感字段显式集合。 */
const CLIENT_SENSITIVE_KEYS = new Set([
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
  'access_token',
  'refresh_token',
  'verification_token',
  'worker_token',
  'encrypt_key',
  'client_secret',
  'private_key',
  'secret',
  'authorization',
]);

/** 保留键名过滤（防原型链污染）。 */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 敏感前缀与后缀正则。 */
const PASSWORD_PREFIX_RE = /^password/iu;
const API_KEY_COMPACT_RE = /^apikeys?$/iu;
const SNAKE_SUFFIX_RE = /(?:^|[_-])(?:token|secret|key|authorization|password|passwd|passphrase)s?$/iu;
const CAMEL_SUFFIX_RE = /(?<=[a-z0-9])(?:Token|Secret|Key|Authorization|Password|Passwd|Passphrase)s?$/u;
const INLINE_BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;
const INLINE_SK_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;
const INLINE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const INLINE_KV_SECRET_RE = new RegExp(
  '(["\']?(?:password_scrypt|password_sha256|password|passwd|passphrase|api_key|apiKey|apikey|api_keys|apiKeys|'
    + 'app_secret|appSecret|access_token|accessToken|refresh_token|refreshToken|verification_token|verificationToken|'
    + 'worker_token|workerToken|encrypt_key|encryptKey|client_secret|clientSecret|private_key|privateKey|'
    + 'secret|token|authorization)["\']?\\s*[:=]\\s*)'
    + '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|([^\\s,;}\\]\\r\\n]+))',
  'giu',
);

/**
 * 判断字段名是否属于敏感凭据字段（排除 max_tokens 等模型参数）。
 * @param key 字段键名。
 * @returns 需要脱敏返回 true。
 */
export function isClientSensitiveKey(key: string): boolean {
  const clean = key.trim();
  if (clean.length === 0) return false;
  if (/^max[_-]?tokens?$/iu.test(clean)) return false;

  const lower = clean.toLowerCase();
  if (CLIENT_SENSITIVE_KEYS.has(lower)) return true;
  if (PASSWORD_PREFIX_RE.test(clean) || API_KEY_COMPACT_RE.test(clean)) return true;
  if (SNAKE_SUFFIX_RE.test(clean)) return true;

  return CAMEL_SUFFIX_RE.test(clean);
}

/**
 * 对文本中的行内令牌、私钥或 KV/ENV 凭据赋值执行自动脱敏。
 * @param text 原始字符串。
 * @returns 脱敏后文本。
 */
function maskInlineText(text: string): string {
  if (text.length === 0 || text === '***') return text;

  let scrubbed = text.replace(INLINE_PEM_RE, '[REDACTED_PRIVATE_KEY]');
  scrubbed = scrubbed.replace(INLINE_BEARER_RE, '$1 ***');
  scrubbed = scrubbed.replace(INLINE_SK_RE, '***');
  return scrubbed.replace(
    INLINE_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === '***') return fullMatch;

        return `${prefix}"***"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === '***') return fullMatch;

        return `${prefix}'***'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === '***') {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}***`;
    },
  );
}

/**
 * 判断是否为纯 JSON 对象。
 * @param val 待判断值。
 * @returns 非 null、非数组对象返回 true。
 */
function isPlainObj(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * 递归拷贝并脱敏载荷对象。
 * @param value 任意值。
 * @param forceMask 当前分支是否处于敏感键子树下。
 * @param depth 递归深度。
 * @param maxDepth 最大深度。
 * @returns 脱敏副本。
 */
function sanitizeValue(value: unknown, forceMask: boolean, depth: number, maxDepth: number): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (forceMask) {
    if (typeof value === 'string' && value.length === 0) return '';
    if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, true, depth + 1, maxDepth));
    if (typeof value === 'object') {
      const maskedObj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!RESERVED_KEYS.has(k)) {
          maskedObj[k] = sanitizeValue(v, true, depth + 1, maxDepth);
        }
      }
      return maskedObj;
    }
    return '***';
  }
  if (typeof value === 'string') return maskInlineText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= maxDepth) return '[MaxDepth]';
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, false, depth + 1, maxDepth));
  if (isPlainObj(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (RESERVED_KEYS.has(k) || v === undefined) continue;
      out[k] = sanitizeValue(v, isClientSensitiveKey(k), depth + 1, maxDepth);
    }
    return out;
  }
  return String(value);
}

/**
 * 获取值的细粒度类型标签。
 * @param value 目标值。
 * @returns 类型字符串。
 */
function getValueTypeLabel(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * 判断两个值是否深度相等。
 * @param leftVal 左侧值。
 * @param rightVal 右侧值。
 * @param depth 递归深度。
 * @returns 相等返回 true。
 */
function deepEqual(leftVal: unknown, rightVal: unknown, depth: number = 0): boolean {
  if (Object.is(leftVal, rightVal)) return true;
  if (depth >= 16) return false;
  if (leftVal === null || rightVal === null || typeof leftVal !== 'object' || typeof rightVal !== 'object') {
    return false;
  }
  if (Array.isArray(leftVal) || Array.isArray(rightVal)) {
    if (!Array.isArray(leftVal) || !Array.isArray(rightVal)) return false;
    if (leftVal.length !== rightVal.length) return false;
    for (let idx = 0; idx < leftVal.length; idx += 1) {
      if (!deepEqual(leftVal[idx], rightVal[idx], depth + 1)) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(leftVal as Record<string, unknown>).filter((k) => !RESERVED_KEYS.has(k));
  const rightKeys = Object.keys(rightVal as Record<string, unknown>).filter((k) => !RESERVED_KEYS.has(k));
  if (leftKeys.length !== rightKeys.length) return false;
  const leftObj = leftVal as Record<string, unknown>;
  const rightObj = rightVal as Record<string, unknown>;
  for (const k of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightObj, k)) return false;
    if (!deepEqual(leftObj[k], rightObj[k], depth + 1)) return false;
  }
  return true;
}

/**
 * 拼接路径表达式。
 * @param parent 父路径。
 * @param segment 键名或下标。
 * @param isArrayIndex 是否数组下标。
 * @returns 完整路径。
 */
function joinPath(parent: string, segment: string, isArrayIndex: boolean): string {
  if (isArrayIndex) return `${parent}[${segment}]`;
  if (parent.length === 0) return segment;
  return `${parent}.${segment}`;
}

interface WalkCtx {
  readonly entries: ClientPayloadDiffEntry[];
  readonly maxDepth: number;
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  maskedCount: number;
}

function walkDiff(params: {
  readonly path: string;
  readonly key: string;
  readonly leftRaw: unknown;
  readonly rightRaw: unknown;
  readonly hasLeft: boolean;
  readonly hasRight: boolean;
  readonly inheritedSensitive: boolean;
  readonly depth: number;
  readonly ctx: WalkCtx;
}): void {
  const isSensitive = params.inheritedSensitive || isClientSensitiveKey(params.key);
  let safeBefore: unknown;
  if (params.hasLeft) {
    safeBefore = sanitizeValue(params.leftRaw, isSensitive, 0, params.ctx.maxDepth);
  }
  let safeAfter: unknown;
  if (params.hasRight) {
    safeAfter = sanitizeValue(params.rightRaw, isSensitive, 0, params.ctx.maxDepth);
  }

  if (!params.hasLeft && params.hasRight) {
    params.ctx.added += 1;
    if (isSensitive) params.ctx.maskedCount += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'added',
      afterValue: safeAfter,
      masked: isSensitive,
      valueTypeAfter: getValueTypeLabel(params.rightRaw),
    });
    return;
  }

  if (params.hasLeft && !params.hasRight) {
    params.ctx.removed += 1;
    if (isSensitive) params.ctx.maskedCount += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'removed',
      beforeValue: safeBefore,
      masked: isSensitive,
      valueTypeBefore: getValueTypeLabel(params.leftRaw),
    });
    return;
  }

  if (isSensitive) {
    params.ctx.maskedCount += 1;
    const isSame = deepEqual(params.leftRaw, params.rightRaw);
    if (isSame) {
      params.ctx.unchanged += 1;
      params.ctx.entries.push({
        path: params.path || '(root)',
        key: params.key || '(root)',
        changeType: 'unchanged',
        beforeValue: safeBefore,
        afterValue: safeAfter,
        masked: true,
        valueTypeBefore: getValueTypeLabel(params.leftRaw),
        valueTypeAfter: getValueTypeLabel(params.rightRaw),
      });
      return;
    }
    params.ctx.changed += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'changed',
      beforeValue: safeBefore,
      afterValue: safeAfter,
      masked: true,
      valueTypeBefore: getValueTypeLabel(params.leftRaw),
      valueTypeAfter: getValueTypeLabel(params.rightRaw),
    });
    return;
  }

  const leftType = getValueTypeLabel(params.leftRaw);
  const rightType = getValueTypeLabel(params.rightRaw);
  if (leftType !== rightType) {
    params.ctx.changed += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'type_changed',
      beforeValue: safeBefore,
      afterValue: safeAfter,
      masked: false,
      valueTypeBefore: leftType,
      valueTypeAfter: rightType,
    });
    return;
  }

  if (params.depth < params.ctx.maxDepth && Array.isArray(params.leftRaw) && Array.isArray(params.rightRaw)) {
    const maxLen = Math.max(params.leftRaw.length, params.rightRaw.length);
    if (maxLen === 0) {
      params.ctx.unchanged += 1;
      params.ctx.entries.push({
        path: params.path || '(root)',
        key: params.key || '(root)',
        changeType: 'unchanged',
        beforeValue: [],
        afterValue: [],
        masked: false,
        valueTypeBefore: 'array',
        valueTypeAfter: 'array',
      });
      return;
    }
    for (let idx = 0; idx < maxLen; idx += 1) {
      const idxText = String(idx);
      walkDiff({
        path: joinPath(params.path, idxText, true),
        key: idxText,
        leftRaw: params.leftRaw[idx],
        rightRaw: params.rightRaw[idx],
        hasLeft: idx < params.leftRaw.length,
        hasRight: idx < params.rightRaw.length,
        inheritedSensitive: false,
        depth: params.depth + 1,
        ctx: params.ctx,
      });
    }
    return;
  }

  if (params.depth < params.ctx.maxDepth && isPlainObj(params.leftRaw) && isPlainObj(params.rightRaw)) {
    const allKeys = new Set<string>();
    for (const k of Object.keys(params.leftRaw)) {
      if (!RESERVED_KEYS.has(k) && params.leftRaw[k] !== undefined) allKeys.add(k);
    }
    for (const k of Object.keys(params.rightRaw)) {
      if (!RESERVED_KEYS.has(k) && params.rightRaw[k] !== undefined) allKeys.add(k);
    }
    if (allKeys.size === 0) {
      params.ctx.unchanged += 1;
      params.ctx.entries.push({
        path: params.path || '(root)',
        key: params.key || '(root)',
        changeType: 'unchanged',
        beforeValue: {},
        afterValue: {},
        masked: false,
        valueTypeBefore: 'object',
        valueTypeAfter: 'object',
      });
      return;
    }
    for (const childKey of [...allKeys].sort((a, b) => a.localeCompare(b))) {
      const hasL = Object.prototype.hasOwnProperty.call(params.leftRaw, childKey) && params.leftRaw[childKey] !== undefined;
      const hasR = Object.prototype.hasOwnProperty.call(params.rightRaw, childKey) && params.rightRaw[childKey] !== undefined;
      walkDiff({
        path: joinPath(params.path, childKey, false),
        key: childKey,
        leftRaw: params.leftRaw[childKey],
        rightRaw: params.rightRaw[childKey],
        hasLeft: hasL,
        hasRight: hasR,
        inheritedSensitive: false,
        depth: params.depth + 1,
        ctx: params.ctx,
      });
    }
    return;
  }

  if (deepEqual(safeBefore, safeAfter)) {
    params.ctx.unchanged += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'unchanged',
      beforeValue: safeBefore,
      afterValue: safeAfter,
      masked: false,
      valueTypeBefore: leftType,
      valueTypeAfter: rightType,
    });
    return;
  }

  params.ctx.changed += 1;
  params.ctx.entries.push({
    path: params.path || '(root)',
    key: params.key || '(root)',
    changeType: 'changed',
    beforeValue: safeBefore,
    afterValue: safeAfter,
    masked: false,
    valueTypeBefore: leftType,
    valueTypeAfter: rightType,
  });
}

/**
 * 纯客户端执行两次模型请求/响应载荷的结构化对比与敏感字段脱敏。
 * @param left 左侧基线载荷。
 * @param right 右侧对比载荷。
 * @returns 结构化差异结果。
 */
export function computeClientPayloadDiff(left: unknown, right: unknown): ClientPayloadDiffResult {
  const walkCtx: WalkCtx = {
    entries: [],
    maxDepth: 16,
    added: 0,
    removed: 0,
    changed: 0,
    unchanged: 0,
    maskedCount: 0,
  };
  walkDiff({
    path: '',
    key: '',
    leftRaw: left,
    rightRaw: right,
    hasLeft: left !== undefined,
    hasRight: right !== undefined,
    inheritedSensitive: false,
    depth: 0,
    ctx: walkCtx,
  });
  const totalFields = walkCtx.added + walkCtx.removed + walkCtx.changed + walkCtx.unchanged;
  return {
    summary: {
      totalFields,
      added: walkCtx.added,
      removed: walkCtx.removed,
      changed: walkCtx.changed,
      unchanged: walkCtx.unchanged,
      maskedCount: walkCtx.maskedCount,
    },
    entries: walkCtx.entries,
    maskedLeft: sanitizeValue(left, false, 0, 16),
    maskedRight: sanitizeValue(right, false, 0, 16),
  };
}

/** 预置的载荷对比示例集合（通用开源工程示例）。 */
export interface PayloadDiffPreset {
  readonly id: string;
  readonly label: string;
  readonly left: unknown;
  readonly right: unknown;
}

export const PAYLOAD_DIFF_PRESETS: readonly PayloadDiffPreset[] = [
  {
    id: 'model-call',
    label: '模型推理载荷对比',
    left: {
      model: 'openai/gpt-4o-mini',
      thinkingEffort: 'medium',
      max_tokens: 2048,
      api_key: 'sk-sample-left-credential-001',
      headers: {
        authorization: 'Bearer sample-left-token-111',
      },
      tools: ['list_workspaces', 'read_file'],
      messages: [
        { role: 'user', text: '请帮我核查服务配置并总结关键差异' },
      ],
    },
    right: {
      model: 'anthropic/claude-3-7-sonnet',
      thinkingEffort: 'high',
      max_tokens: 4096,
      api_key: 'sk-sample-right-credential-002',
      headers: {
        authorization: 'Bearer sample-left-token-111',
      },
      tools: ['list_workspaces', 'read_file', 'search_files'],
      messages: [
        { role: 'user', text: '请帮我核查服务配置并总结关键差异（补充边界检查）' },
        { role: 'assistant', text: '已完成只读核查，发现 1 项配置告警。' },
      ],
      metadata: {
        stateless: true,
      },
    },
  },
  {
    id: 'provider-config',
    label: '供应商配置变更脱敏示例',
    left: {
      providerId: 'primary-gateway',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-old-key-99887766',
      password: 'demo-password-a',
      timeoutMs: 15000,
      proxy: 'inherit',
    },
    right: {
      providerId: 'primary-gateway',
      base_url: 'https://api.example.com/v2',
      api_key: 'sk-new-key-11223344',
      password: 'demo-password-a',
      timeoutMs: 30000,
      fallbackModels: ['backup-gateway/fast'],
    },
  },
];
