/**
 * HTTP 响应自动 Gzip 压缩钩子（归属 web-api 插件，零新增依赖，基于 `node:zlib`）：
 * - 在 Fastify 5 `onSend` 阶段对可压缩文本/JSON/脚本/样式/SVG 载荷（`>= 1024B`）自动异步 Gzip；
 * - 严格跳过 `text/event-stream`（SSE 流）、`Readable` 流式响应、`204/304`、已编码响应及小于 1024B 的短响应；
 * - 仅当压缩后字节体积确实更小时替换响应体，同时设置 `Content-Encoding: gzip`、追加 `Vary: Accept-Encoding` 并更新 `Content-Length`。
 */
import * as stream from 'node:stream';
import * as util from 'node:util';
import * as zlib from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';

/** 异步 `zlib.gzip` 压缩函数。 */
const gzipBufferAsync = util.promisify(zlib.gzip);

/** 触发 Gzip 压缩的最小未压缩字节阈值（小于该值不压缩，避免 CPU 与头开销倒挂）。 */
export const GZIP_MIN_PAYLOAD_BYTES = 1024;

/** 自动 Gzip 压缩允许处理的最大单次载荷字节上限（超过 16 MiB 直接跳过，避免大包占用过多 CPU 与内存）。 */
export const MAX_GZIP_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** 允许自动 Gzip 压缩的基础 MIME 类型白名单（严禁包含 text/event-stream 或二进制媒体）。 */
const COMPRESSIBLE_MIME_TYPES = new Set<string>([
  'application/json',          /** JSON 接口响应 */
  'text/javascript',           /** 标准 JavaScript 脚本 */
  'application/javascript',    /** 兼容 JavaScript 脚本 */
  'text/css',                  /** CSS 样式表 */
  'text/html',                 /** HTML 文档 */
  'image/svg+xml',             /** SVG 矢量图形 */
  'text/plain',                /** 纯文本与 Markdown 文档 */
]);

/** 已挂载过 Gzip `onSend` 钩子的 Fastify 实例集合（幂等防重复注册）。 */
const mountedGzipFastifyApps = new WeakSet<FastifyInstance>();

/** 挂载 HTTP Gzip 压缩钩子的单对象入参（遵循 `#783` 规范）。 */
export interface RegisterGzipCompressionInput {
  readonly server: JimuHttpServer;    /** Fastify 5 核心 HTTP 服务实例 */
}

/**
 * 读取 HTTP 头归一化字符串（数组头以逗号拼接）。
 * @param rawHeader Fastify 请求头或响应头原始值。
 * @returns 归一化字符串（缺失时返回空串）。
 */
function normalizeHeaderToString(rawHeader: string | string[] | number | undefined): string {
  if (typeof rawHeader === 'string') return rawHeader;
  if (typeof rawHeader === 'number') return String(rawHeader);
  if (Array.isArray(rawHeader)) return rawHeader.join(', ');

  return '';
}

/**
 * 解析单条 `Accept-Encoding` 项中的质量因子 `q=`（遵循 RFC 9110 §12.4.2，非法 `q=` 视为无效并返回 `0`）。
 * @param entryParts 按 `;` 切分后的单条编码项片段（首项为编码名，其余为参数）。
 * @returns 位于 `[0, 1]` 的合法质量权重，缺失 `q=` 默认为 `1`，非法 `q=` 返回 `0`。
 */
function parseAcceptEncodingQValue(entryParts: readonly string[]): number {
  let qValue = 1;
  for (let partIdx = 1; partIdx < entryParts.length; partIdx += 1) {
    const paramText = (entryParts[partIdx] ?? '').trim();
    if (!paramText.startsWith('q=')) {
      continue;
    }
    const rawQ = paramText.slice(2).trim();
    if (rawQ.length === 0 || !/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(rawQ)) return 0;

    const parsedQ = Number(rawQ);
    if (!Number.isFinite(parsedQ) || parsedQ < 0 || parsedQ > 1) return 0;

    qValue = parsedQ;
  }
  return qValue;
}

/**
 * 判断客户端 `Accept-Encoding` 请求头是否接受 `gzip`（遵循 RFC 9110：显式 `gzip`/`x-gzip` 优先，非法 `q=` 视为 0，未显式声明时支持通配符 `*`）。
 * @param acceptEncodingHeader 请求头 `accept-encoding` 原始值。
 * @returns 客户端允许接收 Gzip 编码返回 true。
 */
export function clientAcceptsGzip(acceptEncodingHeader: string | string[] | undefined): boolean {
  const normalizedHeader = normalizeHeaderToString(acceptEncodingHeader).trim();
  if (normalizedHeader.length === 0) return false;

  let explicitGzipQ: number | undefined;
  let wildcardQ: number | undefined;
  const encodingTokens = normalizedHeader.split(',');
  for (const rawEntry of encodingTokens) {
    const entryParts = rawEntry.trim().toLowerCase().split(';');
    const codingName = (entryParts[0] ?? '').trim();
    if (codingName === 'gzip' || codingName === 'x-gzip') {
      const parsedQ = parseAcceptEncodingQValue(entryParts);
      if (explicitGzipQ === undefined || parsedQ > explicitGzipQ) {
        explicitGzipQ = parsedQ;
      }
      continue;
    }
    if (codingName === '*') {
      const parsedQ = parseAcceptEncodingQValue(entryParts);
      if (wildcardQ === undefined || parsedQ > wildcardQ) {
        wildcardQ = parsedQ;
      }
    }
  }
  if (explicitGzipQ !== undefined) return explicitGzipQ > 0;
  if (wildcardQ !== undefined) return wildcardQ > 0;

  return false;
}

/**
 * 判断响应 `Content-Type` 是否属于可安全 Gzip 压缩的文本/脚本/JSON 类型（严格排除 SSE）。
 * @param contentTypeHeader 响应头 `content-type` 原始值。
 * @returns 允许 Gzip 压缩返回 true。
 */
export function isCompressibleContentType(contentTypeHeader: string | string[] | number | undefined): boolean {
  const normalizedType = normalizeHeaderToString(contentTypeHeader).trim();
  if (normalizedType.length === 0) return false;

  const baseMime = (normalizedType.split(';')[0] ?? '').trim().toLowerCase();
  if (baseMime === 'text/event-stream') return false;
  if (COMPRESSIBLE_MIME_TYPES.has(baseMime)) return true;

  return baseMime.endsWith('+json');
}

/**
 * 向响应头安全追加 `Vary: Accept-Encoding`（保留既有 Vary 字段且不重复追加）。
 * @param reply Fastify 响应句柄。
 */
function appendVaryAcceptEncoding(reply: FastifyReply): void {
  const existingVary = normalizeHeaderToString(reply.getHeader('vary')).trim();
  if (existingVary.length === 0) {
    reply.header('vary', 'Accept-Encoding');
    return;
  }
  const existingTokens = existingVary.split(',').map((token) => token.trim());
  for (const varyToken of existingTokens) {
    const lowerToken = varyToken.toLowerCase();
    if (lowerToken === 'accept-encoding' || lowerToken === '*') return;
  }
  reply.header('vary', `${existingVary}, Accept-Encoding`);
}

/**
 * 判断 `onSend` 载荷是否为流式对象（流式响应必须原样透传，严禁缓存或压缩）。
 * @param payload Fastify `onSend` 阶段载荷。
 * @returns 属于流式对象返回 true。
 */
function isStreamLikePayload(payload: unknown): boolean {
  if (payload instanceof stream.Readable) return true;
  if (typeof payload !== 'object' || payload === null) return false;

  const candidate = payload as { readonly pipe?: unknown };
  return typeof candidate.pipe === 'function';
}

/**
 * 若响应携带强 `ETag`（不以 `W/` 或 `w/` 开头），在替换为 Gzip 表示层前自动弱化为 `W/<etag>`（遵循 RFC 9110 §8.8.3）。
 * @param reply Fastify 响应句柄。
 */
function weakenStrongEtagIfPresent(reply: FastifyReply): void {
  const rawEtag = normalizeHeaderToString(reply.getHeader('etag')).trim();
  if (rawEtag.length === 0) return;
  if (rawEtag.startsWith('W/') || rawEtag.startsWith('w/')) return;

  reply.header('etag', `W/${rawEtag}`);
}

/**
 * 将符合条件的字符串/二进制载荷归一化为待压缩 `Buffer`（若体积不足 1024B、超过 16 MiB 或类型不支持则返回 undefined）。
 * @param payload Fastify `onSend` 阶段载荷。
 * @returns 处于安全压缩体积区间内的 Buffer 或 undefined。
 */
function toCompressibleBuffer(payload: unknown): Buffer | undefined {
  if (payload === null || payload === undefined) return undefined;
  if (isStreamLikePayload(payload)) return undefined;

  if (typeof payload === 'string') {
    const byteLength = Buffer.byteLength(payload, 'utf8');
    if (byteLength < GZIP_MIN_PAYLOAD_BYTES || byteLength > MAX_GZIP_PAYLOAD_BYTES) {
      return undefined;
    }

    return Buffer.from(payload, 'utf8');
  }
  if (Buffer.isBuffer(payload)) {
    if (payload.byteLength < GZIP_MIN_PAYLOAD_BYTES || payload.byteLength > MAX_GZIP_PAYLOAD_BYTES) {
      return undefined;
    }

    return payload;
  }
  if (payload instanceof Uint8Array) {
    if (payload.byteLength < GZIP_MIN_PAYLOAD_BYTES || payload.byteLength > MAX_GZIP_PAYLOAD_BYTES) {
      return undefined;
    }

    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  return undefined;
}

/**
 * 处理单次 Fastify `onSend` 响应载荷自动 Gzip 压缩判定与替换。
 * @param request Fastify 请求对象。
 * @param reply Fastify 响应对象。
 * @param payload 当前序列化后的响应载荷。
 * @returns 压缩后的 Buffer 或原样透传的 payload。
 */
async function handleGzipOnSend(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): Promise<unknown> {
  //G 跳过 HEAD 请求、无实体/未变更/分段状态码（1xx / 204 / 206 / 304）以及带 Content-Range 的分段响应。
  if (
    request.method === 'HEAD'
    || reply.statusCode < 200
    || reply.statusCode === 204
    || reply.statusCode === 206
    || reply.statusCode === 304
    || reply.hasHeader('content-range')
  ) {
    return payload;
  }

  //G 若路由层已自行设置非 identity 编码，绝不二次压缩。
  const existingEncoding = normalizeHeaderToString(reply.getHeader('content-encoding')).trim().toLowerCase();
  if (existingEncoding.length > 0 && existingEncoding !== 'identity') return payload;

  //G 仅对明确可压缩文本/JSON/脚本/样式/SVG 响应协商压缩，绝不触碰 text/event-stream。
  if (!isCompressibleContentType(reply.getHeader('content-type'))) return payload;

  //G 凡可压缩白名单响应（含未压缩分支）统一追加 Vary: Accept-Encoding，防止中间代理错误复用缓存表示。
  appendVaryAcceptEncoding(reply);

  if (!clientAcceptsGzip(request.headers['accept-encoding'])) return payload;

  const rawBuffer = toCompressibleBuffer(payload);
  if (rawBuffer === undefined) return payload;

  const compressedBuffer = await gzipBufferAsync(rawBuffer);
  //G 仅当压缩后确实更小时替换载荷，避免高熵小体量内容反而膨胀。
  if (compressedBuffer.byteLength >= rawBuffer.byteLength) return payload;

  weakenStrongEtagIfPresent(reply);
  reply.header('content-encoding', 'gzip');
  reply.removeHeader('content-length');
  reply.header('content-length', compressedBuffer.byteLength);
  return compressedBuffer;
}

/**
 * 幂等向 Fastify 5 实例注册全站 HTTP 自动 Gzip 压缩 `onSend` 钩子。
 * @param input 包含 `JimuHttpServer` 实例的单对象入参（遵循 `#783` 规范）。
 */
export function registerGzipCompressionHook(input: RegisterGzipCompressionInput): void {
  const fastifyApp = input.server.getFastify();
  if (mountedGzipFastifyApps.has(fastifyApp)) return;

  mountedGzipFastifyApps.add(fastifyApp);
  fastifyApp.addHook('onSend', async (request, reply, payload) => {
    return handleGzipOnSend(request, reply, payload);
  });
}
