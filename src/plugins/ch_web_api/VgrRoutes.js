// @ts-check
/**
 * 积木 AI VGR 本地记忆库公网开放网关路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：挂载 /vgr、/vgr/、/vgr/index.html 独立界面与 9 条 /vgr/api/* 开放接口及 CORS 支持；
 * 2. 安全隔离：内建独立 assertVgrAuthorized（严禁污染 HttpAuth.js），仅放行安全业务接口，
 *    彻底剥离上游 runtime / pid / rssMb 与任何宿主机绝对路径，绝不日志泄露明文密钥。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';
import * as routeUtils from './RouteUtils.js';
import * as vgrDbReader from './VgrDbReader.js';
import * as vgrUiTemplate from './VgrUiTemplate.js';

/** 默认上游 Rust VGR 服务根地址与超时（30 秒，兼顾图谱抽取与重排耗时）。 */
const DEFAULT_UPSTREAM_URL = 'http://127.0.0.1:30188';
const DEFAULT_TIMEOUT_MS = 30_000;

/** 嵌入/写入/查询条数与文本长度安全上限常量。 */
const MAX_EMBED_TEXTS = 32;
const MAX_INGEST_DOCS = 200;
const MAX_TEXT_LENGTH = 500_000;
const AUTO_TITLE_MAX_CHARS = 40;
const MAX_DOCS_LIMIT = 200;
const MAX_GRAPH_LIMIT = 300;

/** 合法枚举集合与正整数参数校验正则。 */
const VALID_SEARCH_MODES = new Set(['fast', 'hybrid', 'graph']);
const VALID_SEARCH_SCOPES = new Set(['all', 'knowledge', 'history']);
const VALID_INGEST_SCOPES = new Set(['knowledge', 'history']);
const POSITIVE_INT_RE = /^[1-9]\d{0,15}$/u;

/** 匹配 Windows 盘符、UNC 与 POSIX 系统绝对路径的脱敏正则。 */
const ABS_PATH_SANITIZE_RE = new RegExp(
  [
    '(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^\\s\'",;)}\\]]+',
    '\\\\\\\\[^\\s\'",;)}\\]]+',
    '\\/(?:Users|home|var|tmp|etc|opt|srv|root|mnt|private)[\\\\/][^\\s\'",;)}\\]]*',
  ].join('|'),
  'gu',
);

/**
 * 读取并校验 VGR 网关配置（enabled、upstreamUrl、timeoutMs 与待擦除密钥）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 强类型总线门面。
 * @returns {{
 *   readonly enabled: boolean, readonly upstreamUrl: string,
 *   readonly timeoutMs: number, readonly secrets: readonly string[],
 * }} 规整后的 VGR 网关配置快照。
 */
function readVgrGatewayConfig(input) {
  const config = input.bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取配置快照解析 VGR 网关参数',
  });
  const vgrObj = recordUtils.toPlainObject(config.raw.vgr);
  const serverObj = recordUtils.toPlainObject(config.raw.server);
  let upstreamUrl = recordUtils.readStringField({ record: vgrObj, keys: ['upstream_url', 'upstreamUrl'] });
  if (upstreamUrl.length === 0) upstreamUrl = DEFAULT_UPSTREAM_URL;
  upstreamUrl = upstreamUrl.replace(/\/+$/u, '');
  let parsedUrl;
  try {
    parsedUrl = new URL(upstreamUrl);
  } catch {
    throw routeUtils.createRouteError({ statusCode: 500, message: 'VGR 上游地址配置非法' });
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw routeUtils.createRouteError({ statusCode: 500, message: 'VGR 上游协议仅支持 http 或 https' });
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let rawTimeout = vgrObj.timeout_ms;
  if (rawTimeout === undefined) rawTimeout = vgrObj.timeoutMs;
  if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1000) {
    timeoutMs = Math.min(120_000, Math.floor(rawTimeout));
  }
  /** @type {string[]} */
  const secrets = [];
  const vgrKey = recordUtils.readStringField({ record: vgrObj, keys: ['api_key', 'apiKey'] });
  const srvToken = recordUtils.readStringField({ record: serverObj, keys: ['token'] });
  if (vgrKey.length > 0) secrets.push(vgrKey);
  if (srvToken.length > 0) secrets.push(srvToken);
  return { enabled: vgrObj.enabled !== false, upstreamUrl, timeoutMs, secrets };
}

/**
 * 擦除任意文本中的宿主机绝对路径与配置密钥。
 * @param {{ readonly text: string, readonly secrets: readonly string[] }} input 原始文本与敏感词列表。
 * @returns {string} 脱敏后的安全文本。
 */
function sanitizeVgrText(input) {
  return recordUtils.scrubSecretText({ text: input.text, extraSecrets: input.secrets })
    .replace(ABS_PATH_SANITIZE_RE, '<path>');
}

/**
 * 核验 VGR 网关独立访问鉴权：本机回环且未传密钥头直接放行；否则严格比对 vgr.api_key 或 server.token。
 * 调用方：由本文件全部 `/vgr/api/*` 路由入口及离线安全隔离探针调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly req: import('fastify').FastifyRequest }} input 入参。
 * @returns {void} 无返回值，鉴权失败直接抛出 401 异常。
 */
export function assertVgrAuthorized(input) {

  //==========================================================
  //  1. 判定来源是否本机回环并提取请求头密钥（Bearer / x-api-key）
  //==========================================================
  const isLocal = httpAuth.是否本机回环地址(input.req.ip);                            // 请求来源是否本机回环地址
  let authHeader = '';                                                         // Authorization 请求头文本
  if (typeof input.req.headers.authorization === 'string') authHeader = input.req.headers.authorization.trim();
  let xApiKey = '';                                                            // x-api-key 请求头文本
  if (typeof input.req.headers['x-api-key'] === 'string') xApiKey = input.req.headers['x-api-key'].trim();
  if (isLocal && authHeader.length === 0 && xApiKey.length === 0) return;

  let suppliedKey = '';                                                        // 客户端实际提供的访问密钥
  if (authHeader.length > 0 && authHeader.toLowerCase().startsWith('bearer ')) {
    suppliedKey = authHeader.slice(7).trim();
  }
  if (authHeader.length === 0 && xApiKey.length > 0) suppliedKey = xApiKey;

  //==========================================================
  //  2. 读取 config.raw.vgr.api_key 与 server.token 并执行严格等值校验
  //==========================================================
  const config = input.bus.ReadVal({
    from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '校验 VGR 开放网关访问密钥或管理员令牌',
  });
  const vgrKey = recordUtils.readStringField({
    record: recordUtils.toPlainObject(config.raw.vgr), keys: ['api_key', 'apiKey'],
  });
  const serverToken = recordUtils.readStringField({
    record: recordUtils.toPlainObject(config.raw.server), keys: ['token'],
  });
  if (suppliedKey.length > 0 && ((vgrKey.length > 0 && suppliedKey === vgrKey)
    || (serverToken.length > 0 && suppliedKey === serverToken))) {
    return;
  }
  throw routeUtils.createRouteError({ statusCode: 401, message: '未授权的 VGR 访问请求' });
}

/**
 * 为 Fastify 响应统一附加 `/vgr/api/*` 跨域 CORS 头。
 * @param {import('fastify').FastifyReply} reply Fastify 响应对象。
 */
function applyVgrCorsHeaders(reply) {
  void reply.header('access-control-allow-origin', '*');
  void reply.header('access-control-allow-headers', 'authorization, content-type, x-api-key');
  void reply.header('access-control-allow-methods', 'GET, POST, OPTIONS');
}

/**
 * 向本地/受控 VGR 上游引擎发起超时受控 HTTP JSON 请求并脱敏上游异常。
 * @param {{
 *   readonly gateway: ReturnType<typeof readVgrGatewayConfig>,
 *   readonly method: 'GET' | 'POST', readonly routePath: string, readonly body?: Record<string, unknown>,
 * }} input 网关配置、请求方法、子路由路径与可选 JSON 体。
 * @returns {Promise<Record<string, unknown>>} 上游解析后的普通 JSON 对象。
 */
async function callVgrUpstream(input) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, input.gateway.timeoutMs);
  timer.unref();
  const headers = /** @type {Record<string, string>} */ ({});
  if (input.method === 'POST') headers['content-type'] = 'application/json';
  const init = /** @type {RequestInit} */ ({
    method: input.method, headers, signal: controller.signal, redirect: 'manual',
  });
  if (input.body !== undefined) init.body = JSON.stringify(input.body);

  /** @type {Response} */
  let res;
  try {
    res = await fetch(`${input.gateway.upstreamUrl}${input.routePath}`, init);
  } catch {
    throw routeUtils.createRouteError({ statusCode: 502, message: '无法连接上游 VGR 记忆服务，请稍后重试' });
  } finally {
    clearTimeout(timer);
  }
  const rawText = await res.text();
  /** @type {Record<string, unknown>} */
  let parsed = {};
  if (rawText.trim().length > 0) {
    try {
      parsed = recordUtils.toPlainObject(JSON.parse(rawText));
    } catch {
      throw routeUtils.createRouteError({ statusCode: 502, message: '上游 VGR 服务返回了无效响应格式' });
    }
  }
  if (!res.ok || parsed.ok === false) {
    const rawUpstreamErr = recordUtils.readStringField({ record: parsed, keys: ['error'] });
    const safeErr = sanitizeVgrText({ text: rawUpstreamErr, secrets: input.gateway.secrets });
    if (input.routePath.startsWith('/passages/') && (res.status === 404 || rawUpstreamErr.includes('no rows'))) {
      throw routeUtils.createRouteError({ statusCode: 404, message: '记忆片段不存在' });
    }
    if (safeErr.includes('必须带 customer') || safeErr.includes('一次最多')) {
      throw routeUtils.createRouteError({ statusCode: 400, message: safeErr });
    }
    let msg = `上游 VGR 服务请求失败（HTTP ${String(res.status)}）`;
    if (safeErr.length > 0) msg = safeErr;
    throw routeUtils.createRouteError({ statusCode: 502, message: msg });
  }
  return parsed;
}

/**
 * 按白名单剥离上游 `/health` 中的宿主机敏感字段（彻底移除 runtime / pid / rssMb 等）。
 * @param {{ readonly raw: Record<string, unknown>, readonly secrets: readonly string[] }} input 原始健康体与密钥。
 * @returns {Record<string, unknown>} 脱敏后的安全健康响应对象。
 */
function sanitizeHealthPayload(input) {
  const raw = input.raw;
  /** @type {Record<string, number>} */
  const counts = {};
  for (const [k, v] of Object.entries(recordUtils.toPlainObject(raw.counts))) {
    if (typeof v === 'number' && Number.isFinite(v)) counts[k] = v;
  }
  const embIn = recordUtils.toPlainObject(raw.embedding);
  /** @type {Record<string, unknown>} */
  const embedding = {
    ready: embIn.ready === true,
    model: recordUtils.readStringField({ record: embIn, keys: ['model'] }),
    dim: 0,
  };
  if (typeof embIn.dim === 'number' && Number.isFinite(embIn.dim)) embedding.dim = embIn.dim;
  const embErr = recordUtils.readStringField({ record: embIn, keys: ['error'] });
  if (embErr.length > 0) embedding.error = sanitizeVgrText({ text: embErr, secrets: input.secrets });
  let service = recordUtils.readStringField({ record: raw, keys: ['service'] });
  if (service.length === 0) service = 'jmbots-memory';
  let defaultMode = recordUtils.readStringField({ record: raw, keys: ['defaultMode'] });
  if (defaultMode.length === 0) defaultMode = 'hybrid';
  return {
    ok: raw.ok !== false, service, version: recordUtils.readStringField({ record: raw, keys: ['version'] }),
    counts, embedding, graph: raw.graph !== false, rerank: raw.rerank === true, defaultMode,
    llm: recordUtils.readStringField({ record: raw, keys: ['llm'] }),
    extractModel: recordUtils.readStringField({ record: raw, keys: ['extractModel'] }),
  };
}

/**
 * 从未知值读取非负整数（非法或缺省时返回 fallback）。
 * @param {{ readonly val: unknown, readonly fallback: number }} input 原始数值与默认值。
 * @returns {number} 整数结果。
 */
function readNonNegInt(input) {
  if (typeof input.val === 'number' && Number.isFinite(input.val) && input.val >= 0) {
    return Math.floor(input.val);
  }
  return input.fallback;
}

/**
 * 归一化单条入库文档对象，自动补齐默认 scope / source / at / start / end / title 等字段。
 * @param {{
 *   readonly rawDoc: Record<string, unknown>, readonly now: number, readonly index: number, readonly total: number,
 * }} input 单条原始文档及批次信息。
 * @returns {Record<string, unknown>} 符合上游 MemoryDoc 契约的对象。
 */
function normalizeSingleIngestDoc(input) {
  const rawText = input.rawDoc.text;
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 text 必须为非空字符串' });
  }
  if (rawText.length > MAX_TEXT_LENGTH) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 text 长度超出上限' });
  }
  let scope = recordUtils.readStringField({ record: input.rawDoc, keys: ['scope'] });
  if (scope.length === 0) scope = 'knowledge';
  if (!VALID_INGEST_SCOPES.has(scope)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 scope 仅支持 knowledge 或 history' });
  }
  let source = recordUtils.readStringField({ record: input.rawDoc, keys: ['source'] });
  if (source.length === 0) {
    source = `api:${String(input.now)}`;
    if (input.total > 1) source = `api:${String(input.now)}-${String(input.index + 1)}`;
  }
  let title = recordUtils.readStringField({ record: input.rawDoc, keys: ['title'] });
  if (title.length === 0) title = rawText.trim().replace(/\s+/gu, ' ').slice(0, AUTO_TITLE_MAX_CHARS);
  /** @type {Record<string, unknown>} */
  const doc = {
    source, scope, bot: recordUtils.readStringField({ record: input.rawDoc, keys: ['bot'] }),
    customer: recordUtils.readStringField({ record: input.rawDoc, keys: ['customer'] }),
    session: recordUtils.readStringField({ record: input.rawDoc, keys: ['session'] }),
    title, text: rawText,
    at: readNonNegInt({ val: input.rawDoc.at, fallback: input.now }),
    start: readNonNegInt({ val: input.rawDoc.start, fallback: 0 }),
    end: readNonNegInt({ val: input.rawDoc.end, fallback: rawText.length }),
  };
  if (typeof input.rawDoc.graph === 'boolean') doc.graph = input.rawDoc.graph;
  return doc;
}

/**
 * 解析并归一化 `/vgr/api/ingest` 入参（同时兼容标准 `{ docs: [] }` 与简写单对象 `{ text, ... }`）。
 * @param {unknown} rawBody 请求体对象。
 * @returns {Array<Record<string, unknown>>} 规范化后的文档数组。
 */
function normalizeIngestDocs(rawBody) {
  if (!recordUtils.isPlainObject(rawBody)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
  }
  const now = Date.now();
  if (rawBody.docs === undefined) return [normalizeSingleIngestDoc({ rawDoc: rawBody, now, index: 0, total: 1 })];

  const rawDocs = rawBody.docs;
  if (!Array.isArray(rawDocs) || rawDocs.length === 0 || rawDocs.length > MAX_INGEST_DOCS) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 docs 必须为 1~200 条非空数组' });
  }
  return rawDocs.map((item, idx) => {
    if (!recordUtils.isPlainObject(item)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '参数 docs 元素必须为对象' });
    }
    return normalizeSingleIngestDoc({ rawDoc: item, now, index: idx, total: rawDocs.length });
  });
}

/**
 * 解析受控正整数参数（缺省返回 defaultVal，非法返回 400，超出上限自动钳位）。
 * @param {{
 *   readonly raw: unknown, readonly label: string, readonly defaultVal: number, readonly maxVal: number,
 * }} input 原始值、字段标签、默认值与上限。
 * @returns {number} 校验并钳位后的正整数。
 */
function resolveBoundedPositiveInt(input) {
  if (input.raw === undefined || input.raw === null) return input.defaultVal;

  let numVal = NaN;
  if (typeof input.raw === 'number') numVal = input.raw;
  if (typeof input.raw === 'string') {
    const trimmed = input.raw.trim();
    if (trimmed.length === 0) return input.defaultVal;

    numVal = Number(trimmed);
  }
  if (!Number.isInteger(numVal) || numVal <= 0) {
    throw routeUtils.createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为正整数` });
  }
  return Math.min(numVal, input.maxVal);
}

/**
 * 校验并构造 `/vgr/api/search` 请求体（无 customer 时默认 scope='knowledge'，带 customer 时默认 'all'）。
 * @param {unknown} rawBody 请求体对象。
 * @returns {Record<string, unknown>} 转发上游的规范化搜索参数。
 */
function buildSearchRequestBody(rawBody) {
  if (!recordUtils.isPlainObject(rawBody)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
  }
  const query = routeUtils.readOptionalBodyString({
    body: rawBody, keys: ['query'], label: 'query', trimNonEmpty: true, maxLength: 4000,
  });
  if (query === undefined) throw routeUtils.createRouteError({ statusCode: 400, message: '参数 query 不能为空' });

  const customer = routeUtils.readOptionalBodyString({
    body: rawBody, keys: ['customer'], label: 'customer', trimNonEmpty: true, maxLength: 256,
  });
  let scope = routeUtils.readOptionalBodyString({
    body: rawBody, keys: ['scope'], label: 'scope', trimNonEmpty: true, maxLength: 32,
  });
  if (scope === undefined && customer !== undefined) scope = 'all';
  if (scope === undefined) scope = 'knowledge';
  if (!VALID_SEARCH_SCOPES.has(scope)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 scope 仅支持 all / knowledge / history' });
  }
  let mode = routeUtils.readOptionalBodyString({
    body: rawBody, keys: ['mode'], label: 'mode', trimNonEmpty: true, maxLength: 32,
  });
  if (mode === undefined) mode = 'hybrid';
  if (!VALID_SEARCH_MODES.has(mode)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 mode 仅支持 fast / hybrid / graph' });
  }
  const limit = resolveBoundedPositiveInt({ raw: rawBody.limit, label: 'limit', defaultVal: 8, maxVal: 50 });
  const rerank = routeUtils.readOptionalBoolean({ body: rawBody, key: 'rerank' });
  const bot = routeUtils.readOptionalBodyString({
    body: rawBody, keys: ['bot'], label: 'bot', trimNonEmpty: true, maxLength: 128,
  });
  /** @type {Record<string, unknown>} */
  const searchBody = { query, scope, mode, limit };
  if (customer !== undefined) searchBody.customer = customer;
  if (bot !== undefined) searchBody.bot = bot;
  if (rerank !== undefined) searchBody.rerank = rerank;
  return searchBody;
}

/**
 * 统一封装 VGR 受保护接口的鉴权、启用检查与零敏感泄露异常收口。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly handler: (
 *     req: import('fastify').FastifyRequest, gateway: ReturnType<typeof readVgrGatewayConfig>,
 *   ) => Promise<Record<string, unknown>>,
 * }} input 总线与异步业务处理回调。
 * @returns {(req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => Promise<void>} 路由函数。
 */
function createGuardedVgrHandler(input) {
  return async (req, reply) => {
    let secrets = /** @type {readonly string[]} */ ([]);
    try {
      assertVgrAuthorized({ bus: input.bus, req });
      const gateway = readVgrGatewayConfig({ bus: input.bus });
      secrets = gateway.secrets;
      if (!gateway.enabled) {
        await reply.code(503).send({ ok: false, error: 'VGR 记忆库网关已禁用' });
        return;
      }
      const data = await input.handler(req, gateway);
      await reply.code(200).send(data);
    } catch (err) {
      const status = routeUtils.readErrorStatusCode(err);
      if (status === 401) {
        await reply.code(401).send({ ok: false, error: '未授权的 VGR 访问请求' });
        return;
      }
      const safeMsg = sanitizeVgrText({ text: recordUtils.getErrorMessage(err), secrets });
      let code = 500;
      let errorText = 'VGR 网关内部处理失败，请稍后重试';
      if (status === 400 || status === 404 || status === 502 || status === 503) {
        code = status;
        errorText = safeMsg;
      }
      await reply.code(code).send({ ok: false, error: errorText });
    }
  };
}

/**
 * 注册 VGR 本地记忆库公网网关全套界面路由、CORS 支持与 9 条受鉴权开放 API。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerVgrRoutes
 * @param {{ readonly app: import('fastify').FastifyInstance, readonly bus: import('../../Bus.ts').Bus }} deps 依赖。
 * @returns {void} 无返回值。
 */
export function 注册Vgr记忆库路由(deps) {
  const { app, bus } = deps;
  /**
   * 快捷包装受 VGR 鉴权保护的异步业务路由处理函数。
   * @param {(
   *   req: import('fastify').FastifyRequest, gateway: ReturnType<typeof readVgrGatewayConfig>,
   * ) => Promise<Record<string, unknown>>} handler 业务处理回调。
   * @returns {(req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => Promise<void>} 路由处理。
   */
  const guard = (handler) => createGuardedVgrHandler({ bus, handler });

  //==========================================================
  //  1. 挂载独立网页入口（/vgr、/vgr/、/vgr/index.html）与 CORS 预检钩子
  //==========================================================
  app.addHook('onSend', async (req, reply, payload) => {
    const pathname = req.url.split('?')[0];
    if (pathname === '/vgr/api' || pathname.startsWith('/vgr/api/')) applyVgrCorsHeaders(reply);
    return payload;
  });
  app.options('/vgr/api/*', async (_req, reply) => {
    applyVgrCorsHeaders(reply);
    await reply.code(204).send();
  });
  app.get('/vgr', async (_req, reply) => {
    await reply.redirect('/vgr/', 302);
  });
  const serveHtml = async (/** @type {import('fastify').FastifyReply} */ reply) => {
    void reply.header('content-type', 'text/html; charset=utf-8');
    void reply.header('cache-control', 'no-cache');
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(vgrUiTemplate.renderVgrPageHtml());
  };
  app.get('/vgr/', async (_req, reply) => serveHtml(reply));
  app.get('/vgr/index.html', async (_req, reply) => serveHtml(reply));

  //==========================================================
  //  2. 挂载上游透传与脱敏代理 API（health / ingest / search / remove / embed / passages / retry）
  //==========================================================
  app.get('/vgr/api/health', guard(async (_req, gateway) => {
    const raw = await callVgrUpstream({ gateway, method: 'GET', routePath: '/health' });
    return sanitizeHealthPayload({ raw, secrets: gateway.secrets });
  }));

  app.post('/vgr/api/ingest', guard(async (req, gateway) => {
    const docs = normalizeIngestDocs(req.body);
    const upstream = await callVgrUpstream({ gateway, method: 'POST', routePath: '/ingest', body: { docs } });
    let count = docs.length;
    if (typeof upstream.count === 'number' && Number.isFinite(upstream.count)) count = upstream.count;
    return { ok: true, count, source: docs[0].source };
  }));

  app.post('/vgr/api/search', guard(async (req, gateway) => {
    const searchBody = buildSearchRequestBody(req.body);
    const upstream = await callVgrUpstream({ gateway, method: 'POST', routePath: '/search', body: searchBody });
    return { ...upstream, ok: true };
  }));

  app.post('/vgr/api/remove', guard(async (req, gateway) => {
    if (!recordUtils.isPlainObject(req.body)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '请求体必须为 JSON 对象' });
    }
    const source = routeUtils.readOptionalBodyString({
      body: req.body, keys: ['source'], label: 'source', trimNonEmpty: true, maxLength: 512,
    });
    if (source === undefined) throw routeUtils.createRouteError({ statusCode: 400, message: '参数 source 不能为空' });
    const upstream = await callVgrUpstream({ gateway, method: 'POST', routePath: '/remove', body: { source } });
    return { ...upstream, ok: true };
  }));

  app.post('/vgr/api/embed', guard(async (req, gateway) => {
    if (!recordUtils.isPlainObject(req.body) || !Array.isArray(req.body.texts)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '参数 texts 必须为字符串数组' });
    }
    const rawTexts = req.body.texts;
    if (rawTexts.length === 0 || rawTexts.length > MAX_EMBED_TEXTS) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '参数 texts 数量需在 1 到 32 条之间' });
    }
    /** @type {string[]} */
    const texts = [];
    for (const item of rawTexts) {
      if (typeof item !== 'string') {
        throw routeUtils.createRouteError({ statusCode: 400, message: '参数 texts 元素必须为字符串' });
      }
      texts.push(item);
    }
    const upstream = await callVgrUpstream({ gateway, method: 'POST', routePath: '/embed', body: { texts } });
    return { ...upstream, ok: true };
  }));

  app.get('/vgr/api/passages/:id', guard(async (req, gateway) => {
    const rawId = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.params), keys: ['id'] });
    if (!POSITIVE_INT_RE.test(rawId)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '参数 id 必须为正整数' });
    }
    const upstream = await callVgrUpstream({ gateway, method: 'GET', routePath: `/passages/${rawId}` });
    return { ...upstream, ok: true };
  }));

  app.post('/vgr/api/graph/retry', guard(async (_req, gateway) => {
    const upstream = await callVgrUpstream({ gateway, method: 'POST', routePath: '/graph/retry', body: {} });
    return { ...upstream, ok: true };
  }));

  //==========================================================
  //  3. 挂载只读 SQLite 文档清单与图谱读取接口（/vgr/api/docs 与 /vgr/api/graph）
  //==========================================================
  app.get('/vgr/api/docs', guard(async (req) => {
    const queryObj = recordUtils.toPlainObject(req.query);
    const limit = resolveBoundedPositiveInt({
      raw: routeUtils.readScalarQueryString({ query: queryObj, key: 'limit', maxLength: 16 }),
      label: 'limit', defaultVal: 50, maxVal: MAX_DOCS_LIMIT,
    });
    const rawCust = routeUtils.readScalarQueryString({ query: queryObj, key: 'customer', maxLength: 256 });
    let customer = '';
    if (rawCust !== undefined) customer = rawCust.trim();
    const rawScope = routeUtils.readScalarQueryString({ query: queryObj, key: 'scope', maxLength: 32 });
    let scope = '';
    if (rawScope !== undefined) scope = rawScope.trim();
    if (scope.length > 0 && !VALID_SEARCH_SCOPES.has(scope)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '查询参数 scope 仅支持 all / knowledge / history' });
    }
    const result = vgrDbReader.queryVgrDocs({
      dbPath: vgrDbReader.resolveVgrDbPath({ bus }), limit, customer, scope,
    });
    return { ok: true, items: result.items };
  }));

  app.get('/vgr/api/graph', guard(async (req) => {
    const queryObj = recordUtils.toPlainObject(req.query);
    const limit = resolveBoundedPositiveInt({
      raw: routeUtils.readScalarQueryString({ query: queryObj, key: 'limit', maxLength: 16 }),
      label: 'limit', defaultVal: 120, maxVal: MAX_GRAPH_LIMIT,
    });
    const rawSpace = routeUtils.readScalarQueryString({ query: queryObj, key: 'space', maxLength: 256 });
    let space = '';
    if (rawSpace !== undefined) space = rawSpace.trim();
    const result = vgrDbReader.queryVgrGraph({
      dbPath: vgrDbReader.resolveVgrDbPath({ bus }), space, limit,
    });
    return { ok: true, spaces: result.spaces, nodes: result.nodes, edges: result.edges };
  }));
}
