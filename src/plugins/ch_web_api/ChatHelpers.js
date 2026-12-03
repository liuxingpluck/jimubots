// @ts-check
/**
 * 积木 AI HTTP 渠道配置脱敏与请求鉴权辅助工具（归属 ch_web_api 插件目录）：
 * 负责配置敏感键脱敏、本机回环判定与 HTTP Bearer 令牌鉴权。
 */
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
 * 递归脱敏配置快照对象中的所有密钥与令牌字段（绝不外泄明文凭证或宿主机编辑器路径）。
 * 建议英文：maskSecretConfig
 * @param {{ readonly value: unknown, readonly parentKey?: string }} input 原始配置对象与可选父级键名。
 * @returns {unknown} 脱敏后的只读结构副本。
 */
export function 脱敏配置对象(input) {
  let parentKey = '';                                                           // 当前递归层级父级字段键名
  if (input.parentKey !== undefined) {
    parentKey = input.parentKey;
  }
  const value = input.value;                                                    // 待脱敏的当前配置节点值
  if (typeof value === 'string') {
    if (parentKey.length > 0 && SECRET_KEY_RE.test(parentKey) && value.length > 0) return '***';

    return value.replace(URL_USERINFO_RE, '$1***@');
  }
  if (Array.isArray(value)) {
    /** @type {unknown[]} */
    const maskedList = [];                                                      // 脱敏后的数组元素列表
    for (const item of value) {
      maskedList.push(脱敏配置对象({ value: item, parentKey }));
    }
    return maskedList;
  }
  if (!recordUtils.isPlainObject(value)) return value;

  /** @type {Record<string, unknown>} */
  const cloned = {};                                                            // 脱敏后的配置对象副本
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

  const cleanIp = rawIp.trim();                                                 // 裁剪空白后的来源 IP 文本
  if (cleanIp.length === 0) return false;

  return cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp === '::ffff:127.0.0.1';
}

/**
 * 核验请求鉴权：未配 server.token 时仅放行本机回环 IP；配置后本机空头放行，远端比对 Bearer 令牌。
 * @param {{
 *   readonly req: import('fastify').FastifyRequest,
 *   readonly config: import('../../Types.ts').ConfigSnapshot,
 * }} input Fastify 请求与当前配置快照。
 * @returns {{ readonly verified: boolean, readonly isLocal: boolean }} 鉴权核验结果。
 */
export function checkHttpAuth(input) {
  // ==================== 1. 识别本机 IP 并提取 Bearer 令牌 ====================
  const isLocal = 是否本机回环地址(input.req.ip);                             // 是否本机回环直连请求
  const serverObj = recordUtils.toPlainObject(input.config.raw.server);         // config.server 原始对象
  const expectedToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  const authHeader = input.req.headers.authorization;                           // HTTP Authorization 请求头
  let suppliedToken = '';                                                       // 客户端携带的 Bearer 令牌文本
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    suppliedToken = authHeader.slice(7).trim();
  }

  // ==================== 2. 执行令牌与本机回环判定 ====================
  if (expectedToken.length === 0) return { verified: isLocal, isLocal };
  if (isLocal && suppliedToken.length === 0) return { verified: true, isLocal: true };

  return { verified: suppliedToken === expectedToken, isLocal };
}

/**
 * 核验请求鉴权状态，未授权时抛带 401 状态码的错误。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly req: import('fastify').FastifyRequest }} input 总线与请求。
 * @returns {void} 无返回值，鉴权失败时直接抛出 401 异常。
 */
export function assertSessionRequestAuthorized(input) {
  const config = input.bus.readVal({
    from: 'ch_web_api',
    plugin: 'resources',
    key: 'config',
    reason: '读取配置快照校验请求鉴权边界',
  });
  const auth = checkHttpAuth({ req: input.req, config });                       // 当前请求鉴权核验结果
  if (!auth.verified) {
    const err = /** @type {Error & { statusCode?: number }} */ (new Error('未授权的远端请求'));
    err.statusCode = 401;
    throw err;
  }
}
