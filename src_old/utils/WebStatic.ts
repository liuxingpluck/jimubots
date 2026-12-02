/**
 * 主聊天页、新版工作台与双形态学习系统（v0.8）同源静态托管工具：
 * 1. 按 SEC-03 沙箱规则提供 dist/web/ 主界面静态资源（/、/index.html、/assets/*）；
 * 2. 同源收编 /workbench、/workbench/、/workbench/index.html 与 /workbench/assets/* 至主进程单口托管，
 *    采用 RFC 3986 相对跳转消除子路径反代（如 /v8/workbench）逃逸 404 与双账本分裂；
 * 3. 同源托管 /playground、/playground/、/playground/index.html 与 /playground/assets/* 双形态学习系统。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as security from './Security.ts';

/** 独立知识库进程（apps/knowledge）默认本机回环地址（可选松耦合转发，零强依赖）。 */
const DEFAULT_KNOWLEDGE_UPSTREAM = 'http://127.0.0.1:30187';

/** 独立知识库回环转发超时毫秒数。 */
const KNOWLEDGE_PROXY_TIMEOUT_MS = 15_000;

/** 独立知识库转发默认允许的最大响应体字节数（16 MiB，防止大包缓冲 OOM）。 */
export const MAX_KNOWLEDGE_PROXY_RESPONSE_BYTES = 16 * 1024 * 1024;

/** 知识库代理转发路径严格安全分类枚举。 */
export type KnowledgeProxyRouteCategory = 'health' | 'static' | 'api';

/** 归一化并校验后的知识库代理不可变目标描述（鉴权与实际转发强制共用同一对象）。 */
export interface NormalizedKnowledgeProxyTarget {
  readonly subPath: string;                           /** 归一化且校验安全的子路径（不含查询串） */
  readonly targetPathWithQuery: string;               /** 最终拼接上游的完整路径与查询串 */
  readonly category: KnowledgeProxyRouteCategory;     /** 路由安全分类（health / static / api） */
}

/** 知识库转发可注入 fetch 函数签名（兼容全局 fetch 与无静态属性测试桩）。 */
export type KnowledgeProxyFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** 独立知识库转发可选覆盖配置（用于限制响应体积、共享签名令牌与测试注入上游）。 */
export interface KnowledgeProxyOptions {
  readonly upstreamOrigin?: string;              /** 可选覆盖上游知识库基地址（默认 127.0.0.1:30187） */
  readonly maxResponseBytes?: number;            /** 可选最大允许响应体字节数（默认 16MB） */
  readonly fetchImpl?: KnowledgeProxyFetchFn;    /** 可选自定义 fetch 实现（隔离测试用） */
  readonly serverToken?: string;                 /** 可选固定共享服务端令牌（用于网关断言 HMAC 签名） */
  readonly getServerToken?: () => string;        /** 可选动态读取当前服务端共享令牌回调（兼容热重载） */
}

/** 常见静态文件扩展名到 MIME 类型映射表。 */
const STATIC_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',                 /** HTML 页面文档 */
  '.js': 'application/javascript; charset=utf-8',      /** JavaScript 脚本 */
  '.mjs': 'application/javascript; charset=utf-8',     /** ESM 模块脚本 */
  '.css': 'text/css; charset=utf-8',                   /** 样式表文件 */
  '.json': 'application/json; charset=utf-8',          /** JSON 数据文件 */
  '.svg': 'image/svg+xml',                             /** SVG 矢量图标 */
  '.png': 'image/png',                                 /** PNG 图片 */
  '.jpg': 'image/jpeg',                                /** JPEG 图片 */
  '.jpeg': 'image/jpeg',                               /** JPEG 图片 */
  '.ico': 'image/x-icon',                              /** 网站图标 */
  '.woff': 'font/woff',                                /** WOFF 字体 */
  '.woff2': 'font/woff2',                              /** WOFF2 字体 */
  '.md': 'text/markdown; charset=utf-8',               /** Markdown 文档与 SKILL 说明 */
  '.txt': 'text/plain; charset=utf-8',                 /** 纯文本文件 */
};

/** 注册 `/playground` 双形态学习系统同源静态托管路由的配置入参（遵循 `#783` 单对象入参）。 */
export interface RegisterPlaygroundRoutesInput {
  readonly fastifyApp: FastifyInstance;    /** Fastify HTTP 实例 */
  readonly playgroundDistDir?: string;     /** 可选显式覆盖的静态产物目录（隔离测试用） */
}

/**
 * 解析主界面静态产物目录（同时兼容编译单文件 dist/jimubots-server.exe 与源码开发态）。
 * @returns 存在 index.html 的静态目录绝对路径，未找到时返回 null。
 */
export function resolveWebDistDir(): string | null {
  //M 依次探测可执行文件旁路、当前工作目录与源码相对路径下的 dist/web 产物目录。
  const candidates = [
    path.resolve(path.dirname(process.execPath), 'web'),               /** 单文件二进制同级 web/ 目录 */
    path.resolve(process.cwd(), 'dist', 'web'),                        /** 当前工作目录下 dist/web/ */
    path.resolve(import.meta.dirname, '..', '..', 'dist', 'web'),      /** 源码目录回溯 dist/web/ */
  ];
  for (const candidateDir of candidates) {
    const indexPath = path.join(candidateDir, 'index.html');
    if (fsSync.existsSync(indexPath)) return candidateDir;
  }
  return null;
}

/**
 * 解析双形态学习系统（`/playground/`）静态产物目录，同时兼容编译单文件同级 `playground/` 与源码开发态。
 * @param customDistDir 可选显式覆盖目录（存在且含 index.html 时优先返回）。
 * @returns 存在 index.html 的静态目录绝对路径，未找到时返回 null。
 */
export function resolvePlaygroundDistDir(customDistDir?: string): string | null {
  if (customDistDir !== undefined && customDistDir.trim().length > 0) {
    const resolvedCustomDir = path.resolve(customDistDir);
    const customIndexPath = path.join(resolvedCustomDir, 'index.html');
    if (fsSync.existsSync(customIndexPath)) return resolvedCustomDir;

    return null;
  }

  //M 依次探测可执行文件同级 playground/、当前工作目录与源码相对路径下的 dist/playground/ 目录。
  const playgroundCandidates = [
    path.resolve(path.dirname(process.execPath), 'playground'),             /** 单文件二进制同级 playground/ 目录 */
    path.resolve(process.cwd(), 'dist', 'playground'),                      /** 当前工作目录下 dist/playground/ */
    path.resolve(import.meta.dirname, '..', '..', 'dist', 'playground'),    /** 源码目录回溯 dist/playground/ */
  ];
  for (const candidateDir of playgroundCandidates) {
    const indexPath = path.join(candidateDir, 'index.html');
    if (fsSync.existsSync(indexPath)) return candidateDir;
  }
  return null;
}

/**
 * 根据文件扩展名解析响应 Content-Type。
 * @param filePath 磁盘文件路径。
 * @returns MIME 类型字符串。
 */
function getStaticMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const matched = STATIC_MIME_MAP[ext];
  if (matched !== undefined) return matched;

  //M 未收录扩展名统一回退通用二进制流类型，避免浏览器错误嗅探。
  return 'application/octet-stream';
}

/**
 * 提取请求 URL 中的查询字符串片段（含前导 `?`；无查询串返回空串）。
 * @param rawUrl Fastify 原始请求 URL。
 * @returns 查询字符串后缀（如 `?tab=tasks`）或空串。
 */
function getQuerySuffix(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex < 0) return '';

  return rawUrl.slice(queryIndex);
}

/**
 * 向浏览器安全发送静态文件（经 SEC-03 根目录边界与真实路径双重核验）。
 * @param webDistDir 静态产物根目录。
 * @param relativePath 相对静态根目录的路径。
 * @param reply Fastify 响应对象。
 * @returns 是否成功发送。
 */
async function sendStaticFile(
  webDistDir: string,
  relativePath: string,
  reply: FastifyReply,
): Promise<boolean> {
  //G SEC-03：前置拦截空字节注入与 `..` 目录穿越路径（越界统一返回 403）。
  if (relativePath.includes('\0') || relativePath.includes('..')) {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }

  let resolvedPath: string;
  try {
    //G SEC-03：委托统一安全路径解析器校验根目录边界。
    resolvedPath = security.resolveSafeWorkspacePath(webDistDir, relativePath);
  } catch (resolveErr: unknown) {
    if (resolveErr instanceof security.SecurityError && resolveErr.statusCode === 404) return false;

    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }

  try {
    const fileStat = await fs.stat(resolvedPath);
    if (!fileStat.isFile()) return false;

    //G SEC-03：逐条核验 realpath 真实物理路径仍位于授权目录内，拦截符号链接逃逸。
    const realFilePath = await fs.realpath(resolvedPath);
    const realRootPath = await fs.realpath(webDistDir);
    const relFromRealRoot = path.relative(realRootPath, realFilePath);
    if (relFromRealRoot.startsWith('..') || path.isAbsolute(relFromRealRoot)) {
      await reply.code(403).send({ ok: false, error: 'symlink_escape_blocked' });
      return true;
    }

    const fileBuffer = await fs.readFile(realFilePath);
    const mimeType = getStaticMime(realFilePath);
    //M 带哈希的静态 chunk/asset 允许缓存 1 小时，HTML 入口禁用强缓存保证及时更新。
    let cacheControl = 'no-cache';
    if (relativePath.startsWith('assets/')) {
      cacheControl = 'public, max-age=3600';
    }
    void reply.header('content-type', mimeType);
    void reply.header('cache-control', cacheControl);
    await reply.code(200).send(fileBuffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析文档目录（用于展示互动架构图谱 /arch）。
 * @returns 存在 architecture-map.html 的 docs 目录绝对路径，未找到时返回 null。
 */
function resolveDocsDir(): string | null {
  //M 按单文件发行版同级/上级 docs、当前工作目录与源码仓库 docs 四级候选路径探测。
  const candidates = [
    path.resolve(path.dirname(process.execPath), 'docs'),          /** 单文件 runtime 同级 docs/ 目录 */
    path.resolve(path.dirname(process.execPath), '..', 'docs'),    /** 单文件发行版上级 docs/ 目录 */
    path.resolve(process.cwd(), 'docs'),                           /** 当前工作目录下 docs/ */
    path.resolve(import.meta.dirname, '..', '..', 'docs'),         /** 源码仓库根目录 docs/ */
  ];
  for (const candidateDir of candidates) {
    const mapPath = path.join(candidateDir, 'architecture-map.html');
    if (fsSync.existsSync(mapPath)) return candidateDir;
  }
  return null;
}

/**
 * 严格校验并一次性归一化 `/kb/*` 与 `/api/knowledge/*` 代理转发路径（拦截双斜杠、`..`、`%2e%2e`、空字节与反斜杠穿越），
 * 并输出供鉴权与实际转发强制共用的不可变目标描述。
 * @param rawUrl HTTP 原始请求 URL（优先取 `httpRequest.raw.url ?? httpRequest.url`）。
 * @returns 归一化目标描述，存在穿越、畸形编码或双斜杠绕过时返回 null。
 */
export function normalizeKnowledgeProxyPath(rawUrl: string): NormalizedKnowledgeProxyTarget | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;

  const queryPos = rawUrl.indexOf('?');
  let pathPart = rawUrl;
  let queryPart = '';
  if (queryPos >= 0) {
    pathPart = rawUrl.slice(0, queryPos);
    queryPart = rawUrl.slice(queryPos);
  }
  if (/[\0\r\n#]/u.test(queryPart)) return null;

  //G 前置拦截 `/kb` 与 `/api/knowledge` 之外的路径及双斜杠（如 `/kb//api/*`）、反斜杠与危险百分号编码。
  const isKbPrefix = pathPart === '/kb' || pathPart.startsWith('/kb/');
  const isKnowledgeApiPrefix = pathPart === '/api/knowledge' || pathPart.startsWith('/api/knowledge/');
  if (!isKbPrefix && !isKnowledgeApiPrefix) return null;
  if (pathPart.includes('//') || /[\0\r\n\\#;]/u.test(pathPart)) return null;
  if (/%(?:00|0a|0d|23|25|2e|2f|3f|5c)/iu.test(pathPart)) return null;

  let strippedSub = '/';
  if (isKbPrefix && pathPart.length > '/kb'.length) {
    strippedSub = pathPart.slice('/kb'.length);
  }
  if (isKnowledgeApiPrefix) {
    strippedSub = pathPart;
  }

  let decodedSub: string;
  try {
    decodedSub = decodeURIComponent(strippedSub);
  } catch {
    return null;
  }
  if (!decodedSub.startsWith('/') || decodedSub.includes('//') || /[\0\r\n\\#?;]/u.test(decodedSub)) {
    return null;
  }

  for (const segList of [strippedSub.split('/'), decodedSub.split('/')]) {
    for (let idx = 1; idx < segList.length; idx += 1) {
      const seg = segList[idx];
      if (seg === '.' || seg === '..') return null;
      if (seg === '' && idx < segList.length - 1) return null;
    }
  }

  const lowerSub = decodedSub.toLowerCase();
  let category: KnowledgeProxyRouteCategory = 'static';
  if (lowerSub === '/api/kb/health' || lowerSub === '/api/knowledge/health') {
    category = 'health';
  }
  if (category === 'static' && (lowerSub === '/api' || lowerSub.startsWith('/api/'))) {
    category = 'api';
  }

  return {
    subPath: decodedSub,                                  /** 严格归一化且不含查询串的安全子路径 */
    targetPathWithQuery: `${strippedSub}${queryPart}`,    /** 唯一合法且不可变的上游请求后缀 */
    category,                                             /** 路由安全分类 */
  };
}

/**
 * 解析用于签发知识库网关鉴权断言的共享服务端主令牌。
 * @param proxyOptions 可选代理配置。
 * @returns 共享主令牌（未配置时返回空串）。
 */
function resolveGatewaySigningToken(proxyOptions?: KnowledgeProxyOptions): string {
  if (proxyOptions?.getServerToken !== undefined) return proxyOptions.getServerToken().trim();
  if (proxyOptions?.serverToken !== undefined) return proxyOptions.serverToken.trim();

  return '';
}

/**
 * 将 `/kb/*` 与 `/api/knowledge/*` 请求松耦合转发至独立知识库进程（默认 127.0.0.1:30187），独立进程未运行时返回清晰 503。
 * 强制单次路径归一化（鉴权与上游共用）、缺省鉴权器 fail-closed、拒绝 `worker_relay`、写入防伪造网关签名断言头、
 * 禁止跟随重定向与响应体 OOM 上限拦截。
 * @param httpRequest Fastify 请求对象。
 * @param reply Fastify 响应对象。
 * @param getRequestAuth 可选鉴权上下文读取函数（用于知识库 API SEC-01 强拦与真实角色断言传递）。
 * @param proxyOptions 可选上游覆盖、体积上限、共享令牌与 fetch 注入配置。
 */
async function proxyKnowledgeRequest(
  httpRequest: FastifyRequest,
  reply: FastifyReply,
  getRequestAuth?: (req: FastifyRequest) => security.AuthContext,
  proxyOptions?: KnowledgeProxyOptions,
): Promise<void> {
  const rawTarget = httpRequest.raw.url ?? httpRequest.url;
  const normalized = normalizeKnowledgeProxyPath(rawTarget);
  if (normalized === null) {
    await reply.code(403).send({
      ok: false,
      code: 'SEC-03',
      error: 'knowledge_proxy_forbidden_path',
    });
    return;
  }

  //G 只读健康探针与静态页面仅允许 GET / HEAD，严禁通过写方法探测或穿透。
  const upperMethod = httpRequest.method.toUpperCase();
  const isReadOnlyTarget = normalized.category === 'health' || normalized.category === 'static';
  if (isReadOnlyTarget && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    await reply.code(405).send({
      ok: false,
      error: 'method_not_allowed',
    });
    return;
  }

  let verifiedRequestAuth: security.AuthContext | undefined;
  if (getRequestAuth !== undefined) {
    const candidateAuth = getRequestAuth(httpRequest);
    //G 严禁外部协同令牌（worker_relay）通过 /kb/* 或 /api/knowledge/* 代理访问知识库。
    if (candidateAuth.role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 角色禁止访问知识库代理路由');
    }
    if (normalized.category === 'api') {
      security.requireVerified(candidateAuth);
      verifiedRequestAuth = candidateAuth;
    }
  }
  //G SEC-01：所有受保护知识库 API 必须核验身份（缺失 getRequestAuth 时默认 fail-closed 拒绝）。
  if (normalized.category === 'api' && verifiedRequestAuth === undefined) {
    throw new security.SecurityError('SEC-01', 401, '知识库 API 缺少鉴权上下文提供器，拒绝转发');
  }

  let upstreamOrigin = DEFAULT_KNOWLEDGE_UPSTREAM;
  if (proxyOptions?.upstreamOrigin !== undefined && proxyOptions.upstreamOrigin.trim().length > 0) {
    upstreamOrigin = new URL(proxyOptions.upstreamOrigin.trim()).origin;
  }
  let maxResponseBytes = MAX_KNOWLEDGE_PROXY_RESPONSE_BYTES;
  if (
    proxyOptions?.maxResponseBytes !== undefined
    && Number.isFinite(proxyOptions.maxResponseBytes)
    && proxyOptions.maxResponseBytes > 0
  ) {
    maxResponseBytes = Math.floor(proxyOptions.maxResponseBytes);
  }
  const fetchFn = proxyOptions?.fetchImpl ?? fetch;

  const targetUrl = `${upstreamOrigin}${normalized.targetPathWithQuery}`;
  const forwardHeaders: Record<string, string> = {
    [security.KNOWLEDGE_GATEWAY_PROXIED_HEADER]: '1',
  };
  const acceptHeader = httpRequest.headers.accept;
  if (typeof acceptHeader === 'string' && acceptHeader.length > 0) {
    forwardHeaders.accept = acceptHeader;
  }
  const contentTypeHeader = httpRequest.headers['content-type'];
  if (typeof contentTypeHeader === 'string' && contentTypeHeader.length > 0) {
    forwardHeaders['content-type'] = contentTypeHeader;
  }

  //G 对所有受保护知识库 API 写入防伪造 HMAC-SHA256 网关鉴权断言头，彻底阻断回环提权为 boss_admin。
  if (verifiedRequestAuth !== undefined) {
    const signedGateway = security.signKnowledgeGatewayAuth({
      auth: verifiedRequestAuth,
      serverToken: resolveGatewaySigningToken(proxyOptions),
    });
    forwardHeaders[security.KNOWLEDGE_GATEWAY_PROXIED_HEADER] = signedGateway.proxied;
    forwardHeaders[security.KNOWLEDGE_GATEWAY_AUTH_HEADER] = signedGateway.gatewayAuth;
    forwardHeaders[security.KNOWLEDGE_GATEWAY_SIG_HEADER] = signedGateway.gatewaySig;
  }

  let bodyPayload: string | undefined;
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD' && httpRequest.body !== undefined) {
    if (typeof httpRequest.body === 'string') {
      bodyPayload = httpRequest.body;
    }
    if (typeof httpRequest.body !== 'string') {
      bodyPayload = JSON.stringify(httpRequest.body);
      if (forwardHeaders['content-type'] === undefined) {
        forwardHeaders['content-type'] = 'application/json; charset=utf-8';
      }
    }
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetchFn(targetUrl, {
      method: httpRequest.method,
      headers: forwardHeaders,
      body: bodyPayload,
      redirect: 'manual',
      signal: AbortSignal.timeout(KNOWLEDGE_PROXY_TIMEOUT_MS),
    });
  } catch {
    await reply.code(503).send({
      ok: false,
      error: 'knowledge_service_offline',
      hint: '独立知识库进程（:30187）当前未运行，不影响主服务。',
    });
    return;
  }

  //G 前置核验响应 Content-Length，直接拒绝超限响应体，避免 OOM 缓冲放大。
  const rawContentLen = upstreamRes.headers.get('content-length');
  if (rawContentLen !== null) {
    const declaredBytes = Number(rawContentLen);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
      if (upstreamRes.body !== null) {
        await upstreamRes.body.cancel().catch(() => undefined);
      }
      await reply.code(502).send({
        ok: false,
        code: 'KB_RESPONSE_TOO_LARGE',
        error: 'knowledge_response_too_large',
      });
      return;
    }
  }

  //G 逐块流式计数读取响应体，防 chunked 伪造或缺失 Content-Length 导致内存膨胀 OOM。
  const bufferedChunks: Buffer[] = [];
  let totalReadBytes = 0;
  if (upstreamRes.body !== null && upperMethod !== 'HEAD') {
    const streamReader = upstreamRes.body.getReader();
    while (true) {
      const readStep = await streamReader.read();
      if (readStep.done) {
        break;
      }
      const chunkBuf = Buffer.from(readStep.value);
      totalReadBytes += chunkBuf.byteLength;
      if (totalReadBytes > maxResponseBytes) {
        await streamReader.cancel().catch(() => undefined);
        await reply.code(502).send({
          ok: false,
          code: 'KB_RESPONSE_TOO_LARGE',
          error: 'knowledge_response_too_large',
        });
        return;
      }
      bufferedChunks.push(chunkBuf);
    }
  }

  const resContentType = upstreamRes.headers.get('content-type');
  if (resContentType !== null) {
    void reply.header('content-type', resContentType);
  }
  const resCacheControl = upstreamRes.headers.get('cache-control');
  if (resCacheControl !== null) {
    void reply.header('cache-control', resCacheControl);
  }
  const resBuffer = Buffer.concat(bufferedChunks, totalReadBytes);
  await reply.code(upstreamRes.status).send(resBuffer);
}

/**
 * 在 Fastify 实例上同源挂载双形态学习系统（`/playground`、`/playground/`、`/playground/index.html` 与 `/playground/assets/*`）。
 * 采用 RFC 3986 相对跳转确保本机与公网子路径反代（如 `/v8/playground`）无缝重定向并完整保留查询串。
 * @param input Fastify 实例与可选覆盖静态产物目录。
 */
export function registerPlaygroundRoutes(input: RegisterPlaygroundRoutesInput): void {
  const { fastifyApp, playgroundDistDir } = input;

  //M 双形态学习系统入口页：实时解析 dist/playground/（或显式覆盖目录），未构建时返回友好 503 提示。
  const servePlaygroundIndex = async (_httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const distDir = resolvePlaygroundDistDir(playgroundDistDir);
    if (distDir === null) {
      await reply.code(503).send({
        ok: false,                                           /** 学习系统产物未就绪标志 */
        error: 'playground_ui_not_built',                    /** 错误类型编码 */
        hint: '双形态学习系统 dist/playground/index.html 尚未构建。',    /** 排障提示 */
      });
      return;
    }
    const served = await sendStaticFile(distDir, 'index.html', reply);
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'playground_index_not_found' });
    }
  };

  //M 双形态学习系统静态资产目录（/playground/assets/*）：强制经 SEC-03 路径边界与 realpath 双重校验。
  const servePlaygroundAsset = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const distDir = resolvePlaygroundDistDir(playgroundDistDir);
    if (distDir === null) {
      await reply.code(404).send({ ok: false, error: 'playground_ui_not_built' });
      return;
    }
    const rawParams = httpRequest.params as { '*'?: string };
    const wildcardPath = rawParams['*'] ?? '';
    const served = await sendStaticFile(distDir, `assets/${wildcardPath}`, reply);
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'playground_asset_not_found' });
    }
  };

  //M RFC 3986 相对 302 跳转：/playground 跳 playground/（公网 /v8/playground 自动跳 /v8/playground/），保留查询串。
  fastifyApp.get('/playground', async (httpRequest, reply) => {
    const querySuffix = getQuerySuffix(httpRequest.url);
    await reply.redirect(`playground/${querySuffix}`, 302);
  });

  fastifyApp.get('/playground/', servePlaygroundIndex);
  fastifyApp.get('/playground/index.html', servePlaygroundIndex);
  fastifyApp.get('/playground/assets/*', servePlaygroundAsset);
}

/**
 * 在 Fastify 实例上同源挂载主聊天页、工作台与双形态学习系统静态资源（/、/assets/*、/workbench/*、/playground/*）、
 * 互动架构图谱（/arch）及独立知识库可选松耦合转发（/kb/*）。
 * @param fastifyApp Fastify 实例。
 * @param getRequestAuth 可选请求鉴权上下文读取函数（用于 /kb/api/* SEC-01 入口守卫）。
 * @param knowledgeProxyOptions 可选知识库转发配置（用于限制响应体积与注入测试上游）。
 */
export function registerWebAndWorkbenchRoutes(
  fastifyApp: FastifyInstance,
  getRequestAuth?: (httpRequest: FastifyRequest) => security.AuthContext,
  knowledgeProxyOptions?: KnowledgeProxyOptions,
): void {
  //M 首页与工作台入口页：实时解析 dist/web/ 目录，避免编译前后路径漂移。
  const serveIndexPage = async (_httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const webDistDir = resolveWebDistDir();
    if (webDistDir === null) {
      await reply.code(503).send({
        ok: false,                                /** 前端产物未就绪标志 */
        error: 'web_ui_not_built',                /** 错误类型编码 */
        hint: '主界面 dist/web/index.html 尚未构建。',    /** 排障提示 */
      });
      return;
    }
    const served = await sendStaticFile(webDistDir, 'index.html', reply);
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'index_not_found' });
    }
  };

  //M 静态打包资源目录（/assets/* 与 /workbench/assets/* 复用）：强制经 SEC-03 双重核验。
  const serveAssetFile = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const webDistDir = resolveWebDistDir();
    if (webDistDir === null) {
      await reply.code(404).send({ ok: false, error: 'web_ui_not_built' });
      return;
    }
    const rawParams = httpRequest.params as { '*'?: string };
    const wildcardPath = rawParams['*'] ?? '';
    const served = await sendStaticFile(webDistDir, `assets/${wildcardPath}`, reply);
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'asset_not_found' });
    }
  };

  fastifyApp.get('/', serveIndexPage);
  fastifyApp.get('/index.html', serveIndexPage);
  fastifyApp.get('/assets/*', serveAssetFile);

  //M 本机外部 AI 操控技能说明（/SKILL.md）：优先读 dist/web/SKILL.md，源码直跑时回退 web/public/SKILL.md。
  const serveSkillDoc = async (_httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const webDistDir = resolveWebDistDir();
    if (webDistDir !== null) {
      const servedFromDist = await sendStaticFile(webDistDir, 'SKILL.md', reply);
      if (servedFromDist) return;
    }
    const sourcePublicDir = path.resolve(process.cwd(), 'web', 'public');
    if (fsSync.existsSync(path.join(sourcePublicDir, 'SKILL.md'))) {
      const servedFromPublic = await sendStaticFile(sourcePublicDir, 'SKILL.md', reply);
      if (servedFromPublic) return;
    }
    await reply.code(404).send({ ok: false, error: 'skill_doc_not_found' });
  };
  fastifyApp.get('/SKILL.md', serveSkillDoc);

  //M 架构可视化图谱页（/arch 与 /arch/）：实时读取 docs/architecture-map.html 供浏览器与手机点击探索。
  const serveArchMap = async (_httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const docsDir = resolveDocsDir();
    if (docsDir === null) {
      await reply.code(404).send({ ok: false, error: 'arch_map_not_ready' });
      return;
    }
    const served = await sendStaticFile(docsDir, 'architecture-map.html', reply);
    if (!served) {
      await reply.code(404).send({ ok: false, error: 'arch_map_not_found' });
    }
  };

  fastifyApp.get('/arch', serveArchMap);
  fastifyApp.get('/arch/', serveArchMap);

  //M RFC 3986 相对 302 跳转：/workbench 跳 workbench/（公网 /v8/workbench 自动跳 /v8/workbench/），完整保留查询串。
  fastifyApp.get('/workbench', async (httpRequest, reply) => {
    const querySuffix = getQuerySuffix(httpRequest.url);
    await reply.redirect(`workbench/${querySuffix}`, 302);
  });

  //M 同源收编新版工作台入口页与静态资源，彻底消除独立 30184 进程反代导致的 404 与双账本分裂。
  fastifyApp.get('/workbench/', serveIndexPage);
  fastifyApp.get('/workbench/index.html', serveIndexPage);
  fastifyApp.get('/workbench/assets/*', serveAssetFile);

  //M 同源挂载双形态学习系统入口页与静态资产（/playground、/playground/、/playground/index.html、/playground/assets/*）。
  registerPlaygroundRoutes({ fastifyApp });

  //M 独立知识库进程（:30187）松耦合转发入口：先在路由匹配前阻断所有 `/kb/*` 与 `/api/knowledge/*` 路径穿越与双斜杠，再相对跳转或转发。
  fastifyApp.addHook('onRequest', async (httpRequest) => {
    const rawTarget = httpRequest.raw.url ?? httpRequest.url;
    const queryPos = rawTarget.indexOf('?');
    let pathOnly = rawTarget;
    if (queryPos >= 0) {
      pathOnly = rawTarget.slice(0, queryPos);
    }
    const lowerPath = pathOnly.toLowerCase();
    const isKbPath = lowerPath === '/kb' || lowerPath.startsWith('/kb/');
    const isKnowledgeApiPath = lowerPath === '/api/knowledge' || lowerPath.startsWith('/api/knowledge/');
    if (!isKbPath && !isKnowledgeApiPath) return;
    if (pathOnly === '/kb') return;

    if (normalizeKnowledgeProxyPath(rawTarget) === null) {
      throw new security.SecurityError('SEC-03', 403, 'knowledge_proxy_forbidden_path');
    }
  });

  fastifyApp.get('/kb', async (httpRequest, reply) => {
    if (getRequestAuth !== undefined && getRequestAuth(httpRequest).role === 'worker_relay') {
      throw new security.SecurityError('SEC-01', 403, 'worker_relay 角色禁止访问知识库代理路由');
    }
    const querySuffix = getQuerySuffix(httpRequest.url);
    if (/[\r\n\0]/u.test(querySuffix)) {
      await reply.code(400).send({ ok: false, error: 'invalid_kb_query' });
      return;
    }
    await reply.redirect(`kb/${querySuffix}`, 302);
  });
  fastifyApp.all('/kb/*', async (httpRequest, reply) => {
    await proxyKnowledgeRequest(httpRequest, reply, getRequestAuth, knowledgeProxyOptions);
  });
  fastifyApp.all('/api/knowledge', async (httpRequest, reply) => {
    await proxyKnowledgeRequest(httpRequest, reply, getRequestAuth, knowledgeProxyOptions);
  });
  fastifyApp.all('/api/knowledge/*', async (httpRequest, reply) => {
    await proxyKnowledgeRequest(httpRequest, reply, getRequestAuth, knowledgeProxyOptions);
  });
}
