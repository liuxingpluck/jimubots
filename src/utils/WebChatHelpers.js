// @ts-check
/**
 * 积木 AI HTTP 渠道对话编排与配置脱敏辅助工具：
 * 负责配置敏感键脱敏、请求鉴权校验以及跨请求会话创建/从 SQLite 恢复（SSE 推流已拆分至 WebSseHub.js）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from './RecordUtils.js';

/** 敏感配置字段匹配正则（api_key / apiKey / token / secret / password）。 */
const SECRET_KEY_RE = /(?:api[-_]?key|token|secret|password)/iu;

/** 当前工具文件所在目录绝对路径。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/**
 * 读取仓根 package.json 版本号（失败回退默认版本号）。
 * @returns {string} 语义化版本号字符串。
 */
export function readPackageVersion() {
  const pkgPath = path.resolve(MODULE_DIR, '..', '..', 'package.json');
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
 * @param {unknown} value 原始配置对象或值。
 * @param {string} [parentKey] 父级字段名称。
 * @returns {unknown} 脱敏后的只读结构副本。
 */
export function 脱敏配置对象(value, parentKey = '') {
  if (typeof value === 'string') {
    if (parentKey.length > 0 && SECRET_KEY_RE.test(parentKey) && value.length > 0) return '***';

    return value;
  }
  if (Array.isArray(value)) {
    /** @type {unknown[]} */
    const maskedList = [];
    for (const item of value) {
      maskedList.push(脱敏配置对象(item, ''));
    }
    return maskedList;
  }
  if (!recordUtils.是否普通对象(value)) return value;

  /** @type {Record<string, unknown>} */
  const cloned = {};
  for (const [key, itemVal] of Object.entries(value)) {
    cloned[key] = 脱敏配置对象(itemVal, key);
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
  if (rawIp === undefined || rawIp.length === 0) return true;

  const cleanIp = rawIp.trim();
  return cleanIp === '127.0.0.1' || cleanIp === '::1' || cleanIp === '::ffff:127.0.0.1';
}

/**
 * 核验 HTTP 请求鉴权：本机回环访问默认放行；非本机需与 config.server.token 严格匹配。
 * 建议英文：verifyHttpRequestAuth
 * @param {import('fastify').FastifyRequest} req Fastify 请求对象。
 * @param {import('../Types.ts').ConfigSnapshot} config 当前配置快照。
 * @returns {{ readonly verified: boolean, readonly isLocal: boolean }} 鉴权核验结果。
 */
export function 核验请求鉴权(req, config) {
  const isLocal = 是否本机回环地址(req.ip);
  const serverObj = recordUtils.转为普通对象(config.raw.server);
  const expectedToken = recordUtils.readStringField(serverObj, ['token']);
  const authHeader = req.headers.authorization;
  let suppliedToken = '';
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    suppliedToken = authHeader.slice(7).trim();
  }

  //G 未配置 server.token 时仅允许本机回环访问；配置 token 后本机空头放行、远端强验一致。
  if (expectedToken.length === 0) return { verified: isLocal, isLocal };
  if (isLocal && suppliedToken.length === 0) return { verified: true, isLocal: true };

  return { verified: suppliedToken === expectedToken, isLocal };
}

/**
 * 解析目标机器人、模型并创建或从 SQLite 恢复内存 Session 实例。
 * 建议英文：prepareChatSession
 * @param {import('../Bus.ts').Bus} bus 总线显式门面。
 * @param {{
 *   readonly sessionId?: string,
 *   readonly botId?: string,
 *   readonly model?: string,
 * }} input 对话启动参数。
 * @returns {Promise<{
 *   readonly session: import('../Types.ts').SessionInstance,
 *   readonly botId: string,
 *   readonly botName: string,
 *   readonly workspace: string,
 * }>} 准备就绪的会话及机器人摘要。
 */
export async function 准备对话会话(bus, input) {
  let cleanSessionId = '';
  if (input.sessionId !== undefined) {
    cleanSessionId = input.sessionId.trim();
  }

  /** @type {import('../Types.ts').StoredSessionDetail | undefined} */
  let storedDetail;
  if (cleanSessionId.length > 0) {
    storedDetail = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: '读取会话详情',
      args: [cleanSessionId],
      reason: '按会话 ID 从数据库恢复历史消息上下文',
    });
  }

  let lookupBotKey = input.botId;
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
  let systemPrompt = '';
  let activeModel = '';
  if (selectedBot !== undefined) {
    botId = selectedBot.id;
    botName = selectedBot.name;
    workspace = selectedBot.workspace;
    systemPrompt = selectedBot.systemPrompt;
    activeModel = selectedBot.model;
  }
  if (storedDetail !== undefined) {
    if (input.botId === undefined && storedDetail.botId.length > 0) {
      botId = storedDetail.botId;
      botName = storedDetail.botName;
      workspace = storedDetail.workspace;
    }
    if (storedDetail.model.length > 0 && activeModel.length === 0) {
      activeModel = storedDetail.model;
    }
  }
  //M 模型解析优先级：显式入参 model > 选中机器人默认 model > 历史会话残留 model > 全局 default_model。
  if (input.model !== undefined && input.model.trim().length > 0) {
    activeModel = input.model.trim();
  }
  if (activeModel.length === 0) {
    const config = bus.readVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取全局 default_model 兜底模型配置',
    });
    activeModel = recordUtils.readStringField(config.raw, ['default_model', 'defaultModel']);
  }
  if (activeModel.length === 0) {
    throw new Error('未指定模型且机器人配置缺少 model 字段');
  }

  /** @type {import('../Types.ts').CreateSessionOptions} */
  let createOpts = {
    model: activeModel,
    meta: { botId, botName, workspace, channel: 'http' },
  };
  if (cleanSessionId.length > 0) {
    /** @type {import('../Types.ts').SessionSeed | undefined} */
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
  session.写入扩展数据('botId', botId);
  session.写入扩展数据('botName', botName);
  session.写入扩展数据('workspace', workspace);
  session.写入扩展数据('channel', 'http');
  if (systemPrompt.length > 0) {
    session.写入扩展数据('systemPrompt', systemPrompt);
  }

  return { session, botId, botName, workspace };
}
