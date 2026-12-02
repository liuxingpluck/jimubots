/**
 * SEC-02 敏感字段脱敏、行内凭据清洗与上游供应商 base_url/proxy 密钥防劫持模块。
 */
import * as errors from './Errors.ts';

/** 脱敏字段名集合（SEC-02：明确包含 password_scrypt 与 password_sha256 及常见凭证键）。 */
export const SENSITIVE_KEY_NAMES = new Set([
  'password_scrypt',       /** SEC-02 要求的 scrypt 密码哈希字段 */
  'password_sha256',       /** SEC-02 要求的 sha256 密码哈希字段 */
  'password',              /** 明文或配置密码字段 */
  'passwd',                /** 简写密码字段 */
  'passphrase',            /** 私钥解锁口令 */
  'token',                 /** 通用鉴权令牌 */
  'api_key',               /** 供应商 API 访问密钥 */
  'apikey',                /** 无下划线 API 密钥字段 */
  'api_keys',              /** 复数形式 API 密钥集合 */
  'app_secret',            /** 第三方应用密钥 */
  'access_token',          /** OAuth 或接口访问令牌 */
  'refresh_token',         /** OAuth 刷新令牌 */
  'verification_token',    /** 回调事件核验令牌 */
  'worker_token',          /** 外部协同专用鉴权令牌（worker_relay） */
  'encrypt_key',           /** 消息体加密密钥 */
  'client_secret',         /** OAuth 客户端密钥 */
  'private_key',           /** 非对称私钥内容 */
  'secret',                /** 通用密钥字段 */
  'authorization',         /** HTTP Authorization 凭证字段 */
]);

/** 匹配以 password 开头的密码派生字段名（忽略大小写）。 */
const PASSWORD_KEY_PREFIX = /^password/iu;

/** 匹配蛇形或短横线命名的敏感后缀（*_token / *_secret / *_key / *_authorization / *_password / *_passwd / *_passphrase）。 */
const SENSITIVE_SNAKE_SUFFIX = /(?:^|[_-])(?:token|secret|key|authorization|password|passwd|passphrase)s?$/iu;

/** 匹配驼峰命名的敏感后缀（*Token / *Secret / *Key / *Authorization / *Password / *Passwd / *Passphrase）。 */
const SENSITIVE_CAMEL_SUFFIX = /(?<=[a-z0-9])(?:Token|Secret|Key|Authorization|Password|Passwd|Passphrase)s?$/u;

/** 匹配紧凑写法的 apiKey / apiKeys 字段名（忽略大小写）。 */
const API_KEY_COMPACT = /^apikeys?$/iu;

/** 上游模型供应商配置记录（用于 SEC-02 密钥防劫持校验）。 */
export interface ProviderSecretRecord {
  readonly base_url: string;    /** 供应商接口根地址 */
  readonly api_key: string;     /** 供应商访问密钥明文或掩码 */
  readonly proxy?: string;      /** 可选出站代理配置（inherit / direct / http://127.0.0.1:<port>） */
}

/**
 * 判断配置/响应字段名是否属于敏感密钥字段（支持显式词表、password* 前缀与蛇形/驼峰后缀）。
 * @param key 字段键名。
 * @returns 需要脱敏返回 true。
 */
export function isSensitiveKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_KEY_NAMES.has(lower)) return true;
  if (PASSWORD_KEY_PREFIX.test(key) || API_KEY_COMPACT.test(key)) return true;
  if (SENSITIVE_SNAKE_SUFFIX.test(key)) return true;

  return SENSITIVE_CAMEL_SUFFIX.test(key);
}

/**
 * 将已命中敏感键的值就地脱敏为 '***'（覆盖非空字符串、有限数字以及数组/嵌套对象成员）。
 * @param value 敏感键对应的原始值。
 * @returns 脱敏后的值。
 */
function maskSensitiveEntry(value: unknown): unknown {
  //M 空串保持空串（便于前端区分“未配置”与“已配置掩码 ***”），非空值统一掩码为 '***'。
  if (typeof value === 'string') {
    if (value.length > 0) return '***';

    return value;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return '***';

    return value;
  }
  if (Array.isArray(value)) return value.map((item) => maskSensitiveEntry(item));
  if (value === null || typeof value !== 'object') return value;

  //M 敏感键对应值为嵌套对象时，整枝递归脱敏其内部所有叶子成员。
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = maskSensitiveEntry(v);
  }
  return out;
}

/**
 * 递归脱敏配置或响应对象中的敏感字段（含 password_scrypt / password_sha256 / api_key / token 等）。
 * @param value 任意 JSON 兼容值。
 * @returns 脱敏后的深拷贝值。
 */
export function maskSecretKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => maskSecretKeys(item));
  if (value === null || typeof value !== 'object') return value;

  const source = value as Record<string, unknown>;
  const masked: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    //M 命中敏感字段名整枝替换；非敏感键继续递归检查下层子对象。
    if (isSensitiveKeyName(key)) {
      masked[key] = maskSensitiveEntry(entry);
      continue;
    }
    masked[key] = maskSecretKeys(entry);
  }
  return masked;
}

/** 行内 Bearer 鉴权凭证正则（SEC-02）。 */
const INLINE_BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 裸露 sk-* 密钥串正则（SEC-02）。 */
const INLINE_SK_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 裸露 jbp_* 友机令牌正则（SEC-02）。 */
const INLINE_JBP_RE = /\bjbp_[A-Za-z0-9_-]{8,}\b/gu;

/** PEM 私钥块正则（SEC-02）。 */
const INLINE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;

/** 匹配明文文本或 ENV/KV/JSON（含嵌套转义引号 \"）片段中常见敏感键值赋值的正则（保留键名，掩码值）。 */
export const INLINE_KV_SECRET_RE = new RegExp(
  '((?:\\\\"|["\'])?(?:password_scrypt|password_sha256|password|passwd|passphrase|'
    + 'api_key|apiKey|apikey|api_keys|apiKeys|app_secret|appSecret|access_token|accessToken|'
    + 'refresh_token|refreshToken|verification_token|verificationToken|worker_token|workerToken|'
    + 'encrypt_key|encryptKey|client_secret|clientSecret|private_key|privateKey|'
    + 'secret|token|authorization)(?:\\\\"|["\'])?\\s*[:=]\\s*)'
    + '(?:\\\\"((?:(?!\\\\")[^\\r\\n])*)\\\\"|"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|'
    + '((?:(?!\\\\["\'])[^\\s,;}\\]"\'\\r\\n])+))',
  'giu',
);

/**
 * 清洗明文文本中的 PEM 私钥块、Bearer 凭证、sk-* 密钥及行内 KV/ENV 凭据赋值（SEC-02）。
 * @param rawText 原始字符串。
 * @returns 脱敏后的安全文本。
 */
export function maskInlineSecrets(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  let scrubbed = rawText.replace(INLINE_PEM_RE, '[REDACTED_PRIVATE_KEY]');
  scrubbed = scrubbed.replace(INLINE_BEARER_RE, '$1 ***');
  scrubbed = scrubbed.replace(INLINE_SK_RE, '***');
  scrubbed = scrubbed.replace(INLINE_JBP_RE, 'jbp_***');
  return scrubbed.replace(
    INLINE_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      escapedDoubleQuoted: string | undefined,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (escapedDoubleQuoted !== undefined) {
        if (escapedDoubleQuoted.length === 0 || escapedDoubleQuoted === '***') return fullMatch;

        return `${prefix}\\"***\\"`;
      }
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
 * 将原始供应商 proxy 设置归一化为安全比较键与展示文本（仅规范化格式，不做 SEC-05 阻断）。
 * @param rawProxy 原始代理设置。
 * @returns 归一化键（inherit / direct / url:<origin>）与展示值。
 */
function normalizeProviderProxyKey(rawProxy: string | undefined): { key: string; value: string } {
  if (rawProxy === undefined) return { key: 'inherit', value: 'inherit' };

  const trimmed = rawProxy.trim();
  if (trimmed.length === 0 || trimmed === 'inherit') return { key: 'inherit', value: 'inherit' };
  if (trimmed === 'direct') return { key: 'direct', value: 'direct' };

  if (trimmed.startsWith('url:')) {
    const inner = trimmed.slice(4).trim();
    return { key: `url:${inner}`, value: inner };
  }

  try {
    const parsed = new URL(trimmed);
    return { key: `url:${parsed.origin}`, value: parsed.origin };
  } catch {
    return { key: `url:${trimmed}`, value: trimmed };
  }
}

/**
 * 合并上游供应商更新（SEC-02）：修改 base_url 或引入新代理 URL 时严禁自动 unmask 复用原有 api_key。
 * @param existing 原有供应商配置。
 * @param incoming 本次提交的变更配置。
 * @returns 校验通过后的新配置。
 */
export function mergeProviderUpdate(
  existing: ProviderSecretRecord,
  incoming: Partial<ProviderSecretRecord>,
): ProviderSecretRecord {
  const nextBaseUrl = (incoming.base_url ?? existing.base_url).trim();
  const baseUrlChanged = nextBaseUrl !== existing.base_url.trim();
  const prevProxy = normalizeProviderProxyKey(existing.proxy);
  let rawNextProxy = incoming.proxy;
  if (rawNextProxy === undefined) {
    rawNextProxy = existing.proxy;
  }
  const nextProxy = normalizeProviderProxyKey(rawNextProxy);
  const proxyHijackRisk = nextProxy.key.startsWith('url:') && nextProxy.key !== prevProxy.key;
  const shouldIncludeProxy = existing.proxy !== undefined || incoming.proxy !== undefined;
  const rawKey = incoming.api_key;

  if (baseUrlChanged || proxyHijackRisk) {
    //G 切换上游地址或引入新代理时必须重新显式提交真实新密钥，阻断改地址/改代理窃取原 api_key 攻击。
    if (rawKey === undefined || rawKey.trim().length === 0 || rawKey.trim() === '***') {
      throw new errors.SecurityError('SEC-02', 400, '修改 provider.base_url 或 provider.proxy 时严禁复用原有 api_key');
    }
    if (shouldIncludeProxy) {
      return { base_url: nextBaseUrl, api_key: rawKey.trim(), proxy: nextProxy.value };
    }
    return { base_url: nextBaseUrl, api_key: rawKey.trim() };
  }

  //M base_url 与代理均未引入新劫持面，且新密钥省略或保留掩码 '***' 时，安全复用原 api_key。
  let finalApiKey = existing.api_key;
  if (rawKey !== undefined && rawKey.trim() !== '***') {
    finalApiKey = rawKey.trim();
  }
  if (shouldIncludeProxy) {
    return { base_url: nextBaseUrl, api_key: finalApiKey, proxy: nextProxy.value };
  }
  return { base_url: nextBaseUrl, api_key: finalApiKey };
}
