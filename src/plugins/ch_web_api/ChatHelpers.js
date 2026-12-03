// @ts-check
/**
 * 积木 AI HTTP 渠道配置脱敏与请求鉴权辅助工具（归属 ch_web_api 插件目录）：
 * 负责配置敏感键脱敏、回环 Host / Origin 校验与 HTTP Bearer 鉴权核验。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 敏感配置字段匹配正则（api_key / encrypt_key / private_key / token / secret / password / cookie / credential）。 */
const SECRET_KEY_RE = /(?:api[-_]?key|encrypt[-_]?key|private[-_]?key|token|secret|password|cookie|credential)/iu;

/** 禁止通过配置接口外泄宿主机绝对路径的键名正则（如 dev.editor_path）。 */
const HOST_PATH_KEY_RE = /^editor[-_]?path$/iu;

/** 匹配 URL 中 scheme://userinfo@ 的凭据片段（不跨越路径/查询/锚点分隔符）。 */
const URL_USERINFO_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\s,"']+)@/gu;

/** 当前工具文件所在目录绝对路径。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 本机回环主机名白名单（WHATWG URL 解析后的 hostname，IPv6 保留方括号）。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 需要校验 Origin 的写请求方法。 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** 反向代理转发头清单（命中任一即判定非本机直连，必须验 Bearer 令牌）。 */
const PROXY_HEADER_NAMES = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
  'cf-connecting-ip',
  'true-client-ip',
  'via',
];

/**
 * 读取仓根 package.json 版本号（失败回退默认版本号）。
 * @returns {string} 语义化版本号字符串。
 */
export function readPackageVersion() {
  const pkgPath = path.resolve(MODULE_DIR, '..', '..', '..', 'package.json');
  try {
    const parsed = recordUtils.toPlainObject(JSON.parse(fs.readFileSync(pkgPath, 'utf8')));
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    return '0.8.047';
  }
  return '0.8.047';
}

/**
 * 递归脱敏配置快照对象中的所有密钥与令牌字段（绝不外泄明文凭证）。
 * 建议英文：maskSecretConfig
 * @param {{ readonly value: unknown, readonly parentKey?: string }} input 原始配置对象与可选父级键名。
 * @returns {unknown} 脱敏后的只读结构副本。
 */
export function 脱敏配置对象(input) {
  let parentKey = '';
  if (input.parentKey !== undefined) {
    parentKey = input.parentKey;
  }
  const value = input.value;
  if (typeof value === 'string') {
    if (parentKey.length > 0 && SECRET_KEY_RE.test(parentKey) && value.length > 0) return '***';

    return value.replace(URL_USERINFO_RE, '$1***@');
  }
  if (Array.isArray(value)) {
    /** @type {unknown[]} */
    const maskedList = [];
    for (const item of value) {
      maskedList.push(脱敏配置对象({ value: item, parentKey }));
    }
    return maskedList;
  }
  if (!recordUtils.isPlainObject(value)) return value;

  /** @type {Record<string, unknown>} */
  const cloned = {};
  for (const [key, itemVal] of Object.entries(value)) {
    // 禁止将宿主机可执行文件绝对路径暴露给浏览器，仅回传布尔配置标记。
    if (HOST_PATH_KEY_RE.test(key)) {
      cloned.editorConfigured = typeof itemVal === 'string' && itemVal.trim().length > 0;
      continue;
    }
    cloned[key] = 脱敏配置对象({ value: itemVal, parentKey: key });
  }
  return cloned;
}

/**
 * 判定请求源 IP 是否属于本机回环地址。
 * 建议英文：isLoopbackAddress
 * @param {string | undefined} rawIp 请求来源地址。
 * @returns {boolean} 本机回环返回 true。
 */
export function 是否本机回环地址(rawIp) {
  if (rawIp === undefined) return false;

  const cleanIp = rawIp.trim();
  if (cleanIp.length === 0) return false;

  return cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp === '::ffff:127.0.0.1';
}

/**
 * 安全解析 URL 字符串（无效格式返回 null，不抛异常）。
 * 建议英文：parseUrlSafe
 * @param {string} rawUrl 原始 URL 字符串。
 * @returns {URL | null} 解析后的 URL 对象或 null。
 */
function 安全解析网址(rawUrl) {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

/**
 * 解析 URL 生效端口字符串（显式端口优先，否则按 http/https 回退默认端口）。
 * @param {URL} parsedUrl 已解析的 URL 对象。
 * @returns {string} 端口字符串（未知协议返回空串）。
 */
function resolveUrlPort(parsedUrl) {
  if (parsedUrl.port.length > 0) return parsedUrl.port;
  if (parsedUrl.protocol === 'https:') return '443';
  if (parsedUrl.protocol === 'http:') return '80';

  return '';
}

/**
 * 使用 SHA-256 摘要 + timingSafeEqual 常量时间比对客户端与服务端 Bearer 令牌。
 * @param {{ readonly supplied: string, readonly expected: string }} input 客户端提供令牌与期望令牌。
 * @returns {boolean} 两令牌一致返回 true。
 */
function timingSafeTokenMatch(input) {
  if (input.supplied.length === 0 || input.expected.length === 0) return false;

  const leftDigest = crypto.createHash('sha256').update(input.supplied, 'utf8').digest();
  const rightDigest = crypto.createHash('sha256').update(input.expected, 'utf8').digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

/**
 * 判定请求是否来自本机可信来源：Host 必须是回环主机（防 DNS Rebinding），
 * 写请求若携带 Origin 其主机也必须是回环且核对当前服务端口（防跨端口跨站写）；未带 Origin 的本机脚本写请求放行。
 * 建议英文：isTrustedLocalRequest
 * @param {{ readonly req: import('fastify').FastifyRequest, readonly serverPort?: number }} input 请求与可选服务端口。
 * @returns {boolean} 可信返回 true。
 */
export function 是否可信本机请求(input) {
  const hostText = String(input.req.headers.host);
  const hostUrl = 安全解析网址(`http://${hostText}`);
  if (hostUrl === null || hostUrl.username.length > 0 || hostUrl.password.length > 0) return false;
  if (!LOOPBACK_HOSTNAMES.has(hostUrl.hostname)) return false;
  if (!WRITE_METHODS.has(input.req.method)) return true;

  const originText = input.req.headers.origin;
  if (originText === undefined) return true;

  const originUrl = 安全解析网址(originText);
  if (originUrl === null || originUrl.username.length > 0 || originUrl.password.length > 0) return false;
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  if (!LOOPBACK_HOSTNAMES.has(originUrl.hostname)) return false;

  const hostPort = resolveUrlPort(hostUrl);
  const originPort = resolveUrlPort(originUrl);
  if (originPort.length === 0 || originPort !== hostPort) return false;
  if (typeof input.serverPort === 'number' && input.serverPort > 0 && originPort !== String(input.serverPort)) {
    return false;
  }
  return true;
}

/**
 * 核验请求鉴权：本机回环直连默认放行，携带代理头或非本机需与 config.server.token 严格匹配。
 * @param {{
 *   readonly req: import('fastify').FastifyRequest,
 *   readonly config: import('../../Types.ts').ConfigSnapshot,
 * }} input Fastify 请求与当前配置快照。
 * @returns {{ readonly verified: boolean, readonly isLocal: boolean }} 鉴权核验结果。
 */
export function checkHttpAuth(input) {
  const headers = input.req.headers;
  const hasProxyHeader = PROXY_HEADER_NAMES.some((headerName) => headers[headerName] !== undefined);
  const isLocal = !hasProxyHeader && 是否本机回环地址(input.req.ip);
  const serverObj = recordUtils.toPlainObject(input.config.raw.server);
  const expectedToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  const authHeader = input.req.headers.authorization;
  let suppliedToken = '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    suppliedToken = authHeader.slice(7).trim();
  }

  // 未配置 server.token 时仅允许本机回环访问；配置 token 后本机空头放行、远端强验一致。
  if (expectedToken.length === 0) return { verified: isLocal, isLocal };
  if (isLocal && suppliedToken.length === 0) return { verified: true, isLocal: true };

  return { verified: timingSafeTokenMatch({ supplied: suppliedToken, expected: expectedToken }), isLocal };
}

/**
 * 核验请求鉴权状态，未授权时抛带 401 状态码的错误。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly req: import('fastify').FastifyRequest }} input 总线与请求对象。
 * @returns {void} 无返回值，鉴权失败时直接抛出 401 异常。
 */
export function assertSessionRequestAuthorized(input) {
  const config = input.bus.readVal({
    from: 'ch_web_api',
    plugin: 'resources',
    key: 'config',
    reason: '读取配置快照校验请求鉴权边界',
  });
  const auth = checkHttpAuth({ req: input.req, config });
  if (!auth.verified) {
    const err = /** @type {Error & { statusCode?: number }} */ (new Error('未授权的远端请求'));
    err.statusCode = 401;
    throw err;
  }
}
