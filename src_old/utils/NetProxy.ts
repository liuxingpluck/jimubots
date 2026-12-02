/**
 * 出站代理请求级分发与 Bun 回环直连工具（修 R2）：
 * 1. 基于 Bun 原生 fetch `proxy` 扩展（≥1.4）与零依赖直连 HTTP/1.1 套接字回退（1.3.x 绕过环境 HTTP_PROXY 缓存），
 *    实现供应商独立代理（inherit / direct / http://127.0.0.1:<port>）与回环直连；
 * 2. 绝不读写全局 process.env 代理变量，零新增第三方库（#709）。
 */
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as security from './Security.ts';

export { assertProxiedTargetAllowed, isLoopbackHostLiteral, validateProxyUrl } from './Security.ts';

/** 供应商出站代理策略模式（inherit 沿用进程环境代理 / direct 显式直连 / url 显式回环代理）。 */
export type ProviderProxyMode = 'inherit' | 'direct' | 'url';

/** 单个供应商经入口一次性校验后的出站代理策略。 */
export interface ProviderProxyPolicy {
  readonly mode: ProviderProxyMode;    /** 代理策略模式 */
  readonly url: string;                /** 规范化代理 origin（仅 mode=url 非空，已过 validateProxyUrl） */
}

/** 解析供应商代理策略入参（遵循 `#783` 单对象入参）。 */
export interface ResolveProviderProxyInput {
  readonly rawProxy: unknown;       /** 原始 proxy 字段值（来自 YAML 或运行期更新） */
  readonly providerId?: string;     /** 可选所属供应商 ID（用于错误定位） */
}

/** Bun 原生 fetch 扩展参数（官方类型仅声明 string | {url}；proxy: false 在 Bun 1.4+ 生效）。 */
interface BunProxyRequestInit extends RequestInit {
  proxy?: string | false;    /** 请求级代理：URL 走显式代理，false 绕过环境 HTTP_PROXY 直连 */
}

/** 请求级 fetch 函数签名（与 globalThis.fetch / pi-ai FetchFunction 对齐）。 */
export type ProxyAwareFetch = typeof globalThis.fetch;

/** 内部底层可透传 Bun proxy 参数的 fetch 调用签名。 */
type BunProxyFetchRunner = (resource: RequestInfo | URL, init?: BunProxyRequestInit) => Promise<Response>;

/** createProviderFetch 入参（遵循 `#783` 单对象入参）。 */
export interface CreateProviderFetchInput {
  readonly policy: ProviderProxyPolicy;    /** 已校验的出站代理策略 */
  readonly baseFetch?: ProxyAwareFetch;    /** 可注入底层 fetch（测试桩），缺省直连或 globalThis.fetch */
}

/** 直连套接字单跳 HTTP 请求解析后的头部元数据。 */
interface ParsedHttpHead {
  readonly status: number;         /** HTTP 响应状态码 */
  readonly statusText: string;     /** HTTP 响应状态文本 */
  readonly headers: Headers;       /** 解析后的 Web Headers 对象 */
  readonly remainder: Buffer;      /** 紧随头部之后已预读到的首包响应体切片 */
}

/** 为直连响应流注册数据帧、结束与错误监听器的回调签名。 */
type AttachDirectBodyListeners = (
  onData: (chunk: Buffer) => void,
  onEnd: () => void,
  onError: (err: Error) => void,
) => void;

/** `sendDirectHttpSocketRequest` 返回的直连响应头与后续字节流控制柄。 */
interface DirectHttpSocketConnection {
  readonly head: ParsedHttpHead;                              /** 已解析 HTTP 响应头与首包切片 */
  readonly socket: net.Socket;                                /** 底层直连 TCP 或 TLS 套接字 */
  readonly attachBodyListeners: AttachDirectBodyListeners;    /** 注册后续响应体监听器的挂载函数 */
}

/** 最大跟随重定向跳数上限。 */
const MAX_DIRECT_REDIRECTS = 20;

/** 响应体空置状态码集合（Fetch 规范禁止对这些状态码传入非 null Body）。 */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** 需要随重定向跟随的状态码集合。 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** 直连请求禁止由调用方直接透传的逐跳或帧头名称集合。 */
const HOP_REQUEST_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding']);

/**
 * 判断当前 Bun 运行时版本是否原生支持 `fetch(url, { proxy: false })` 绕过环境代理（Bun 1.4+）。
 * @returns 支持原生 proxy: false 绕过返回 true；Bun 1.3.x 或非 Bun 环境返回 false。
 */
function supportsNativeProxyFalse(): boolean {
  if (typeof Bun === 'undefined') return false;

  const parts = Bun.version.split('.');
  const major = Number(parts[0] ?? '0');
  const minor = Number(parts[1] ?? '0');
  if (major > 1) return true;

  return major === 1 && minor >= 4;
}

/**
 * 剥离 IPv6 方括号，获得适合 `net.connect` / `tls.connect` 的纯主机名或 IP 文本。
 * @param hostname URL.hostname 原始文本。
 * @returns 去括号后的主机文本。
 */
function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.slice(1, -1);

  return hostname;
}

/**
 * 按协议直连目标回环/公网套接字（不读取进程 `HTTP_PROXY` 环境变量）。
 * @param protocol 目标协议（`http:` 或 `https:`）。
 * @param host 已剥离 IPv6 方括号的主机名或 IP。
 * @param port 目标端口号。
 * @returns 已发起连接的 TCP 或 TLS 套接字。
 */
function openDirectNetworkSocket(protocol: string, host: string, port: number): net.Socket {
  if (protocol === 'https:') {
    const tlsOptions: tls.ConnectionOptions = {};
    if (net.isIP(host) === 0) {
      tlsOptions.servername = host;
    }
    return tls.connect(port, host, tlsOptions);
  }
  return net.connect({ host, port });
}

/**
 * 创建并发送一次直连 HTTP/1.1（或 TLS over TCP）请求，仅解析响应头并暴露剩余字节读取回调。
 * @param urlObj 已解析的目标 URL。
 * @param method HTTP 请求方法。
 * @param headers 已规整的请求头集合。
 * @param bodyBytes 请求体字节缓冲。
 * @param signal 可选中止信号。
 * @returns 响应头元数据与后续字节消费控制柄。
 */
async function sendDirectHttpSocketRequest(
  urlObj: URL,
  method: string,
  headers: Headers,
  bodyBytes: Buffer,
  signal?: AbortSignal,
): Promise<DirectHttpSocketConnection> {
  if (signal?.aborted === true) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  let defaultPort = 80;
  if (urlObj.protocol === 'https:') {
    defaultPort = 443;
  }
  let targetPort = defaultPort;
  if (urlObj.port.length > 0) {
    targetPort = Number(urlObj.port);
  }
  const connectHost = stripIpv6Brackets(urlObj.hostname);

  const rawLines: string[] = [
    `${method} ${urlObj.pathname}${urlObj.search} HTTP/1.1`,
    `Host: ${urlObj.host}`,
    'Connection: close',
  ];
  if (!headers.has('accept-encoding')) {
    rawLines.push('Accept-Encoding: identity');
  }
  headers.forEach((value, key) => {
    if (!HOP_REQUEST_HEADERS.has(key.toLowerCase())) {
      rawLines.push(`${key}: ${value}`);
    }
  });
  if (bodyBytes.length > 0 || (method !== 'GET' && method !== 'HEAD')) {
    rawLines.push(`Content-Length: ${String(bodyBytes.length)}`);
  }
  const headerBuffer = Buffer.from(`${rawLines.join('\r\n')}\r\n\r\n`, 'utf8');
  const socket = openDirectNetworkSocket(urlObj.protocol, connectHost, targetPort);

  return new Promise((resolve, reject) => {
    let headResolved = false;
    let headChunks: Buffer[] = [];
    let headByteLen = 0;

    const cleanupHeadListeners = (): void => {
      socket.off('data', onHeadData);
      socket.off('end', onHeadEnd);
      socket.off('error', onHeadError);
      signal?.removeEventListener('abort', onAbortDuringHead);
    };

    const onAbortDuringHead = (): void => {
      cleanupHeadListeners();
      socket.destroy();
      if (!headResolved) {
        headResolved = true;
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      }
    };

    const onHeadError = (err: Error): void => {
      cleanupHeadListeners();
      socket.destroy();
      if (!headResolved) {
        headResolved = true;
        reject(err);
      }
    };

    const onHeadEnd = (): void => {
      cleanupHeadListeners();
      if (!headResolved) {
        headResolved = true;
        reject(new Error('HTTP 连接在返回完整响应头前已关闭'));
      }
    };

    const onHeadData = (chunk: Buffer): void => {
      headChunks.push(chunk);
      headByteLen += chunk.length;
      if (headByteLen > 65_536) {
        cleanupHeadListeners();
        socket.destroy();
        headResolved = true;
        reject(new Error('HTTP 响应头超出 64KB 安全上限'));
        return;
      }

      const combined = Buffer.concat(headChunks);
      const sepIndex = combined.indexOf('\r\n\r\n');
      if (sepIndex < 0) return;

      cleanupHeadListeners();
      socket.pause();
      headChunks = [];
      const headerText = combined.subarray(0, sepIndex).toString('latin1');
      const remainder = combined.subarray(sepIndex + 4);
      const headerLines = headerText.split('\r\n');
      const statusLine = headerLines[0] ?? '';
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})(?:\s+(.*))?$/u.exec(statusLine);
      if (statusMatch === null) {
        socket.destroy();
        headResolved = true;
        reject(new Error(`非法 HTTP 响应状态行：${statusLine}`));
        return;
      }

      const status = Number(statusMatch[1]);
      const statusText = statusMatch[2] ?? '';
      const resHeaders = new Headers();
      for (let i = 1; i < headerLines.length; i += 1) {
        const line = headerLines[i];
        const colonIdx = line.indexOf(':');
        if (colonIdx <= 0) {
          continue;
        }
        const hName = line.slice(0, colonIdx).trim();
        const hVal = line.slice(colonIdx + 1).trim();
        resHeaders.append(hName, hVal);
      }

      headResolved = true;
      resolve({
        head: { status, statusText, headers: resHeaders, remainder },
        socket,
        attachBodyListeners(onData, onEnd, onError) {
          socket.on('data', onData);
          socket.once('end', onEnd);
          socket.once('error', onError);
          socket.resume();
        },
      });
    };

    signal?.addEventListener('abort', onAbortDuringHead, { once: true });
    socket.on('data', onHeadData);
    socket.once('end', onHeadEnd);
    socket.once('error', onHeadError);

    let connectEvent = 'connect';
    if (urlObj.protocol === 'https:') {
      connectEvent = 'secureConnect';
    }
    socket.once(connectEvent, () => {
      if (headResolved || socket.destroyed) return;

      socket.write(headerBuffer);
      if (bodyBytes.length > 0) {
        socket.write(bodyBytes);
      }
    });
  });
}

/**
 * 将直连套接字的原始响应体包装为支持 `chunked` / `Content-Length` / EOF 终止与取消清理的 Web `ReadableStream`。
 * @param head 已解析的 HTTP 响应头与首包切片。
 * @param socket 底层 TCP/TLS 套接字。
 * @param attachBodyListeners 注册后续数据帧/结束/错误监听器的函数。
 * @param signal 可选中止信号。
 * @returns Web ReadableStream 字节流。
 */
function createDirectBodyStream(
  head: ParsedHttpHead,
  socket: net.Socket,
  attachBodyListeners: (
    onData: (chunk: Buffer) => void,
    onEnd: () => void,
    onError: (err: Error) => void,
  ) => void,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const transferEncoding = (head.headers.get('transfer-encoding') ?? '').toLowerCase();
  const isChunked = transferEncoding.includes('chunked');
  const rawContentLen = head.headers.get('content-length');
  let expectedLength: number | undefined;
  if (!isChunked && rawContentLen !== null && /^\d+$/u.test(rawContentLen.trim())) {
    expectedLength = Number(rawContentLen.trim());
  }

  let streamClosed = false;
  let remainingFixedBytes = expectedLength ?? -1;
  let chunkedPending = Buffer.alloc(0);
  let chunkPhase: 'size' | 'data' | 'crlf' = 'size';
  let currentChunkRemain = 0;
  let detachSignal = (): void => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const closeStream = (): void => {
        if (streamClosed) return;

        streamClosed = true;
        detachSignal();
        socket.destroy();
        controller.close();
      };

      const failStream = (err: unknown): void => {
        if (streamClosed) return;

        streamClosed = true;
        detachSignal();
        socket.destroy();
        controller.error(err);
      };

      const onAbort = (): void => {
        failStream(new DOMException('The operation was aborted.', 'AbortError'));
      };
      detachSignal = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      const feedChunkedBytes = (incoming: Buffer): void => {
        if (incoming.length > 0) {
          chunkedPending = Buffer.concat([chunkedPending, incoming]);
        }
        while (!streamClosed) {
          if (chunkPhase === 'size') {
            const lineEnd = chunkedPending.indexOf('\r\n');
            if (lineEnd < 0) return;

            const sizeLine = chunkedPending.subarray(0, lineEnd).toString('ascii').split(';')[0].trim();
            chunkedPending = chunkedPending.subarray(lineEnd + 2);
            const parsedSize = Number.parseInt(sizeLine, 16);
            if (!Number.isFinite(parsedSize) || parsedSize < 0) {
              failStream(new Error(`非法 chunked 分块长度：${sizeLine}`));
              return;
            }
            if (parsedSize === 0) {
              closeStream();
              return;
            }
            currentChunkRemain = parsedSize;
            chunkPhase = 'data';
            continue;
          }

          if (chunkPhase === 'data') {
            if (chunkedPending.length === 0) return;

            const takeLen = Math.min(currentChunkRemain, chunkedPending.length);
            const outSlice = chunkedPending.subarray(0, takeLen);
            controller.enqueue(new Uint8Array(outSlice));
            chunkedPending = chunkedPending.subarray(takeLen);
            currentChunkRemain -= takeLen;
            if (currentChunkRemain === 0) {
              chunkPhase = 'crlf';
            }
            continue;
          }

          if (chunkedPending.length < 2) return;

          chunkedPending = chunkedPending.subarray(2);
          chunkPhase = 'size';
        }
      };

      const feedPlainBytes = (incoming: Buffer): void => {
        if (streamClosed || incoming.length === 0) return;

        if (expectedLength !== undefined) {
          const toPush = incoming.subarray(0, Math.min(incoming.length, remainingFixedBytes));
          if (toPush.length > 0) {
            controller.enqueue(new Uint8Array(toPush));
            remainingFixedBytes -= toPush.length;
          }
          if (remainingFixedBytes <= 0) {
            closeStream();
          }
          return;
        }
        controller.enqueue(new Uint8Array(incoming));
      };

      const handleBytes = (chunk: Buffer): void => {
        if (isChunked) {
          feedChunkedBytes(chunk);
          return;
        }
        feedPlainBytes(chunk);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted === true) {
        onAbort();
        return;
      }

      attachBodyListeners(
        (chunk) => handleBytes(chunk),
        () => closeStream(),
        (err) => failStream(err),
      );

      if (expectedLength === 0) {
        closeStream();
        return;
      }
      if (head.remainder.length > 0) {
        handleBytes(head.remainder);
      }
    },
    cancel() {
      streamClosed = true;
      detachSignal();
      socket.destroy();
    },
  });
}

/**
 * 将 `fetch` 多种入参形式统一封装为可重复读取头部/方法的 `Request` 实例（避免三元运算符并满足严格赋值分析）。
 * @param resource 目标 URL 字符串、URL 对象或 Request 对象。
 * @param init 可选 RequestInit 参数。
 * @returns 规范化 Request 实例。
 */
function createBaseFetchRequest(resource: RequestInfo | URL, init?: RequestInit): Request {
  if (resource instanceof Request) return new Request(resource, init);
  if (typeof resource === 'string') return new Request(resource, init);

  return new Request(resource.toString(), init);
}

/**
 * 零环境代理干扰的直连 HTTP/HTTPS fetch（基于 node:net / node:tls 直建套接字）：
 * 在 Bun 1.3.x 绕过全局缓存 HTTP_PROXY 劫持，完整支持 method/headers/body/signal/redirect/chunked 流式响应。
 * @param resource 目标 URL 或 Request 对象。
 * @param init 请求初始化参数。
 * @returns 标准 Web Response 对象。
 */
async function directSocketFetch(resource: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const baseReq = createBaseFetchRequest(resource, init);

  let currentUrl = new URL(baseReq.url);
  let currentMethod = baseReq.method.toUpperCase();
  const redirectMode = baseReq.redirect;
  let bodyBuffer: Buffer = Buffer.alloc(0);
  if (currentMethod !== 'GET' && currentMethod !== 'HEAD' && baseReq.body !== null) {
    const arrBuf = await baseReq.arrayBuffer();
    bodyBuffer = Buffer.from(arrBuf);
  }

  for (let hop = 0; hop <= MAX_DIRECT_REDIRECTS; hop += 1) {
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new Error(`directSocketFetch 仅支持 http/https 协议：${currentUrl.protocol}`);
    }

    const conn = await sendDirectHttpSocketRequest(
      currentUrl,
      currentMethod,
      baseReq.headers,
      bodyBuffer,
      baseReq.signal,
    );
    const { head, socket, attachBodyListeners } = conn;
    const location = head.headers.get('location');

    if (REDIRECT_STATUSES.has(head.status) && location !== null) {
      if (redirectMode === 'error') {
        socket.destroy();
        throw new TypeError(`直连请求收到重定向响应且 redirect=error（status=${String(head.status)}）`);
      }
      if (redirectMode === 'follow') {
        socket.destroy();
        currentUrl = new URL(location, currentUrl);
        if (head.status === 303 || ((head.status === 301 || head.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          bodyBuffer = Buffer.alloc(0);
        }
        continue;
      }
    }

    const hasEmptyBody =
      currentMethod === 'HEAD' || NULL_BODY_STATUSES.has(head.status) || (head.status >= 100 && head.status < 200);
    if (hasEmptyBody) {
      socket.destroy();
      return new Response(null, {
        status: head.status,
        statusText: head.statusText,
        headers: head.headers,
      });
    }

    const bodyStream = createDirectBodyStream(head, socket, attachBodyListeners, baseReq.signal);
    return new Response(bodyStream, {
      status: head.status,
      statusText: head.statusText,
      headers: head.headers,
    });
  }

  throw new TypeError(`直连请求重定向超过 ${String(MAX_DIRECT_REDIRECTS)} 次上限`);
}

/**
 * 解析并校验供应商代理配置三态：
 * 缺省 / null / 空串 / `'inherit'` → `inherit`；`'direct'` → `direct`；其余经 `validateProxyUrl` 校验为回环代理 URL。
 * @param input 原始 proxy 字段与可选供应商 ID。
 * @returns 规范化代理策略对象。
 */
export function resolveProviderProxyPolicy(input: ResolveProviderProxyInput): ProviderProxyPolicy {
  if (input.rawProxy === undefined || input.rawProxy === null) return { mode: 'inherit', url: '' };

  let scopeLabel = 'provider';
  if (input.providerId !== undefined && input.providerId.trim().length > 0) {
    scopeLabel = `providers.${input.providerId.trim()}`;
  }
  if (typeof input.rawProxy !== 'string') {
    throw new Error(`${scopeLabel}.proxy 必须为字符串（inherit | direct | http://127.0.0.1:<port>）。`);
  }

  const trimmedProxy = input.rawProxy.trim();
  if (trimmedProxy.length === 0 || trimmedProxy === 'inherit') return { mode: 'inherit', url: '' };
  if (trimmedProxy === 'direct') return { mode: 'direct', url: '' };

  //G SEC-05 代理变体：仅允许回环主机、显式端口、禁账密/路径/查询/片段与运维自环端口段。
  const proxyUrl = security.validateProxyUrl(trimmedProxy);
  return { mode: 'url', url: proxyUrl.origin };
}

/**
 * 将规范化代理策略格式化为配置/快照展示字符串（`inherit` / `direct` / 代理 origin）。
 * @param policy 已校验的出站代理策略。
 * @returns 展示字符串。
 */
export function formatProxyPolicyDisplay(policy: ProviderProxyPolicy): string {
  if (policy.mode === 'url') return policy.url;

  return policy.mode;
}

/**
 * 按代理策略构造请求级 fetch；`inherit` 返回 `undefined`，让 pi-ai 保持默认 `globalThis.fetch`（零回归）。
 * @param input 代理策略与可选底层 fetch。
 * @returns 绑定请求级代理的 fetch 函数，`inherit` 模式返回 `undefined`。
 */
export function createProviderFetch(input: CreateProviderFetchInput): ProxyAwareFetch | undefined {
  if (input.policy.mode === 'inherit') return undefined;

  let proxyValue: string | false = false;
  if (input.policy.mode === 'url') {
    proxyValue = input.policy.url;
  }

  const customBaseFetch = input.baseFetch;
  const runBunFetch = (customBaseFetch ?? globalThis.fetch) as unknown as BunProxyFetchRunner;

  /** 按当前供应商代理策略转发请求：Bun ≥1.4 或测试桩走 proxy 字段，Bun 1.3.x direct 走直连套接字。 */
  const wrappedFetch = async (resource: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (customBaseFetch === undefined && proxyValue === false && !supportsNativeProxyFalse()) {
      return directSocketFetch(resource, init);
    }
    const proxiedInit: BunProxyRequestInit = { ...init, proxy: proxyValue };
    return runBunFetch(resource, proxiedInit);
  };

  const rawPreconnectSource = customBaseFetch ?? globalThis.fetch;
  const preconnectFn = (rawPreconnectSource as { readonly preconnect?: typeof globalThis.fetch.preconnect }).preconnect;
  if (typeof preconnectFn === 'function') {
    const withPreconnect: ProxyAwareFetch = Object.assign(wrappedFetch, { preconnect: preconnectFn });
    return withPreconnect;
  }
  return wrappedFetch as unknown as ProxyAwareFetch;
}

/**
 * 本机回环直连 fetch（修 R2）：
 * Bun ≥1.4 显式传 `{ proxy: false }`，Bun 1.3.x 走直连套接字绕过进程 `HTTP_PROXY` / `HTTPS_PROXY` 劫持回环。
 * @param resource 目标回环资源。
 * @param init 原始请求初始化参数。
 * @returns HTTP 响应对象。
 */
export async function fetchLoopbackDirect(resource: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (supportsNativeProxyFalse()) {
    const directInit: BunProxyRequestInit = { ...init, proxy: false };
    const runBunFetch = globalThis.fetch as unknown as BunProxyFetchRunner;
    return runBunFetch(resource, directInit);
  }
  return directSocketFetch(resource, init);
}
