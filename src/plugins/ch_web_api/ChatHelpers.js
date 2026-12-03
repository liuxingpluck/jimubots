// @ts-check
/**
 * 积木 AI HTTP 渠道对话编排与配置脱敏辅助工具（归属 ch_web_api 插件目录）：
 * 负责配置敏感键脱敏、请求鉴权校验以及跨请求会话创建/从 SQLite 恢复（SSE 推流已拆分至 SseHub.js）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 敏感配置字段匹配正则（api_key / encrypt_key / private_key / token / secret / password / cookie / credential）。 */
const SECRET_KEY_RE = /(?:api[-_]?key|encrypt[-_]?key|private[-_]?key|token|secret|password|cookie|credential)/iu;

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
    const parsed = recordUtils.转为普通对象(JSON.parse(fs.readFileSync(pkgPath, 'utf8')));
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
  if (!recordUtils.是否普通对象(value)) return value;

  /** @type {Record<string, unknown>} */
  const cloned = {};
  for (const [key, itemVal] of Object.entries(value)) {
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

/** 本机回环主机名白名单（WHATWG URL 解析后的 hostname，IPv6 保留方括号）。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 需要校验 Origin 的写请求方法。 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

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
 * 判定请求是否来自本机可信来源：Host 必须是回环主机（防 DNS Rebinding），
 * 写请求若携带 Origin 其主机也必须是回环（防跨站写）；未带 Origin 的本机脚本写请求放行。
 * 建议英文：isTrustedLocalRequest
 * @param {{ readonly req: import('fastify').FastifyRequest }} input Fastify 请求对象。
 * @returns {boolean} 可信返回 true。
 */
export function 是否可信本机请求(input) {
  const hostText = String(input.req.headers.host);
  const hostUrl = 安全解析网址(`http://${hostText}`);
  if (hostUrl === null) return false;
  if (!LOOPBACK_HOSTNAMES.has(hostUrl.hostname)) return false;
  if (!WRITE_METHODS.has(input.req.method)) return true;

  const originText = input.req.headers.origin;
  if (originText === undefined) return true;

  const originUrl = 安全解析网址(originText);
  if (originUrl === null) return false;

  return LOOPBACK_HOSTNAMES.has(originUrl.hostname);
}

/**
 * 核验请求鉴权：本机回环访问默认放行，非本机需与 config.server.token 严格匹配。
 * @param {{
 *   readonly req: import('fastify').FastifyRequest,
 *   readonly config: import('../../Types.ts').ConfigSnapshot,
 * }} input Fastify 请求与当前配置快照。
 * @returns {{ readonly verified: boolean, readonly isLocal: boolean }} 鉴权核验结果。
 */
export function checkHttpAuth(input) {
  const headers = input.req.headers;
  const hasProxyHeader = headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined;
  const isLocal = !hasProxyHeader && 是否本机回环地址(input.req.ip);
  const serverObj = recordUtils.转为普通对象(input.config.raw.server);
  const expectedToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  const authHeader = input.req.headers.authorization;
  let suppliedToken = '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    suppliedToken = authHeader.slice(7).trim();
  }

  // 未配置 server.token 时仅允许本机回环访问；配置 token 后本机空头放行、远端强验一致。
  if (expectedToken.length === 0) return { verified: isLocal, isLocal };
  if (isLocal && suppliedToken.length === 0) return { verified: true, isLocal: true };

  return { verified: suppliedToken === expectedToken, isLocal };
}

/**
 * 解析目标机器人、模型并创建或从 SQLite 恢复内存 Session 实例。
 * 建议英文：prepareChatSession
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionId?: string,
 *   readonly botId?: string,
 *   readonly model?: string,
 * }} params 总线门面及可选会话/机器人/模型参数。
 * @returns {Promise<{
 *   readonly session: import('../../Types.ts').SessionInstance,
 *   readonly botId: string,
 *   readonly botName: string,
 *   readonly workspace: string,
 * }>} 准备就绪的会话及机器人摘要。
 */
export async function 准备对话会话(params) {
  const bus = params.bus;
  let cleanSessionId = '';
  if (params.sessionId !== undefined) {
    cleanSessionId = params.sessionId.trim();
  }

  /** @type {import('../../Types.ts').StoredSessionDetail | undefined} */
  let storedDetail;
  if (cleanSessionId.length > 0) {
    storedDetail = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId: cleanSessionId }],
      reason: '按会话 ID 从数据库恢复历史消息上下文',
    });
  }

  let lookupBotKey = params.botId;
  if (lookupBotKey === undefined && storedDetail !== undefined && storedDetail.botId.length > 0) {
    lookupBotKey = storedDetail.botId;
  }
  const selectedBot = bus.callFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'pickBot',
    args: [lookupBotKey],
    reason: '定位目标机器人配置与默认模型',
  });

  let botId = 'default';
  let botName = '默认助手';
  let workspace = 'default';
  let activeModel = '';
  if (selectedBot !== undefined) {
    botId = selectedBot.id;
    botName = selectedBot.name;
    workspace = selectedBot.workspace;
    activeModel = selectedBot.model;
  }
  if (storedDetail !== undefined) {
    if (params.botId === undefined && storedDetail.botId.length > 0) {
      botId = storedDetail.botId;
      botName = storedDetail.botName;
      workspace = storedDetail.workspace;
    }
    if (storedDetail.model.length > 0 && activeModel.length === 0) {
      activeModel = storedDetail.model;
    }
  }
  // 模型解析优先级：显式入参 model > 选中机器人默认 model > 历史会话残留 model > 全局 default_model。
  if (params.model !== undefined && params.model.trim().length > 0) {
    activeModel = params.model.trim();
  }
  if (activeModel.length === 0) {
    const config = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取全局 default_model 兜底模型配置',
    });
    activeModel = recordUtils.readStringField({ record: config.raw, keys: ['default_model', 'defaultModel'] });
  }
  if (activeModel.length === 0) {
    throw new Error('未指定模型且机器人配置缺少 model 字段');
  }

  /** @type {import('../../Types.ts').CreateSessionOptions} */
  let createOpts = {
    model: activeModel,
    meta: { botId, botName, workspace, channel: 'http' },
  };
  if (cleanSessionId.length > 0) {
    /** @type {import('../../Types.ts').SessionSeed | undefined} */
    let seedData;
    if (storedDetail !== undefined) {
      seedData = {
        state: storedDetail.state,
        steps: storedDetail.steps,
        reply: storedDetail.reply,
        messages: storedDetail.transcript,
        meta: storedDetail.meta,
      };
    }
    createOpts = {
      id: cleanSessionId,
      model: activeModel,
      meta: { botId, botName, workspace, channel: 'http' },
      seed: seedData,
    };
  }

  const session = bus.callFn({
    from: 'ch_web_api',
    plugin: 'sessions',
    fn: 'create',
    args: [createOpts],
    reason: '创建或恢复 20 位时间有序会话实例',
  });
  session.写入扩展数据({ key: 'botId', value: botId });
  session.写入扩展数据({ key: 'botName', value: botName });
  session.写入扩展数据({ key: 'workspace', value: workspace });
  session.写入扩展数据({ key: 'channel', value: 'http' });

  return { session, botId, botName, workspace };
}
