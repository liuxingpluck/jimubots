/**
 * SEC-05 出站代理 URL、经代理目标 URL 与 HTTP/TCP 探活目标安全校验模块。
 */
import * as errors from './Errors.ts';
import * as outbound from './Outbound.ts';
import type { OutboundUrlValidationOptions, ProbeTargetOptions } from './Outbound.ts';

/** 出站代理允许的协议集合（Bun fetch proxy 仅支持 HTTP/HTTPS 代理，SOCKS/PAC 一律拒绝）。 */
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 判断 IPv4 四段字节是否属于禁止经代理出站的本机回环或私网段。
 * @param octets IPv4 四字节元组。
 * @returns 命中非公网 IPv4 返回 true。
 */
function isPrivateOrLocalIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  if (outbound.isBlockedIpv4Octets(octets)) return true;
  if (octets[0] === 127) return true;

  return outbound.isLanIpv4Octets(octets);
}

/**
 * 判断目标主机是否属于内网、回环、本地域名或保留地址（禁止经第三方代理转发）。
 * @param rawHost 原始主机名或 IP 字面量。
 * @returns 属于内网或非公网主机返回 true。
 */
function isNonPublicProxiedHost(rawHost: string): boolean {
  const cleanHost = outbound.normalizeHostText(rawHost);
  if (outbound.isBlockedOutboundHost(cleanHost) || outbound.isLoopbackHostLiteral(cleanHost)) {
    return true;
  }

  if (
    cleanHost.endsWith('.localhost')
    || cleanHost.endsWith('.local')
    || cleanHost.endsWith('.internal')
    || cleanHost.endsWith('.lan')
    || cleanHost.endsWith('.home')
    || cleanHost.endsWith('.arpa')
  ) {
    return true;
  }

  const ipv4 = outbound.parseIpv4Octets(cleanHost);
  if (ipv4 !== undefined) return isPrivateOrLocalIpv4Octets(ipv4);

  const ipv6 = outbound.parseIpv6Groups(cleanHost);
  if (ipv6 !== undefined) {
    if (outbound.isBlockedIpv6Groups(ipv6)) return true;

    const prefixZero5 = ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0;
    const isIpv4Mapped = prefixZero5 && ipv6[5] === 0xffff;
    const isIpv4Compatible = prefixZero5 && ipv6[5] === 0 && (ipv6[6] !== 0 || ipv6[7] > 1);
    const isNat64 = ipv6[0] === 0x0064 && ipv6[1] === 0xff9b && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0;
    if (isIpv4Mapped || isIpv4Compatible || (isNat64 && ipv6[5] === 0)) {
      const embedded: [number, number, number, number] = [
        (ipv6[6] >> 8) & 0xff,
        ipv6[6] & 0xff,
        (ipv6[7] >> 8) & 0xff,
        ipv6[7] & 0xff,
      ];
      return isPrivateOrLocalIpv4Octets(embedded);
    }
    return false;
  }

  //G 无点号单标签主机名（如 intranet / redis / localhost）视为内网别名，禁止经代理访问。
  return !cleanHost.includes('.');
}

/**
 * 代理 URL 专用校验器（SEC-05 代理变体）：
 * 仅放行 http/https、仅回环主机、必须显式端口、禁路径/查询/片段/账密、禁 30085~30089 / 30185~30189 运维自环端口。
 * @param rawProxy 原始代理 URL 文本。
 * @returns 校验通过的代理 URL 对象。
 */
export function validateProxyUrl(rawProxy: string): URL {
  let parsedProxy: URL;
  try {
    parsedProxy = new URL(rawProxy);
  } catch {
    throw new errors.SecurityError('SEC-05', 400, '非法的代理 URL');
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsedProxy.protocol)) {
    throw new errors.SecurityError('SEC-05', 400, `代理仅允许 http/https，拒绝：${parsedProxy.protocol}`);
  }
  if (parsedProxy.username.length > 0 || parsedProxy.password.length > 0) {
    throw new errors.SecurityError('SEC-05', 400, '代理 URL 禁止内嵌账号密码');
  }

  const hasExtraParts = parsedProxy.pathname !== '/' || parsedProxy.search.length > 0 || parsedProxy.hash.length > 0;
  if (hasExtraParts || rawProxy.includes('?') || rawProxy.includes('#') || parsedProxy.port.length === 0) {
    throw new errors.SecurityError('SEC-05', 400, '代理 URL 只允许 scheme://host:port 且必须显式端口');
  }
  if (!outbound.isLoopbackHostLiteral(parsedProxy.hostname)) {
    throw new errors.SecurityError('SEC-05', 403, `代理主机仅允许本机回环：${parsedProxy.hostname}`);
  }

  const portNum = Number(parsedProxy.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new errors.SecurityError('SEC-05', 400, `非法的代理端口：${parsedProxy.port}`);
  }
  if (outbound.isBlockedOpsPort(portNum)) {
    throw new errors.SecurityError('SEC-05', 403, `代理端口命中本机运维保护段：${parsedProxy.port}`);
  }
  return parsedProxy;
}

/**
 * 校验经代理出站的目标 URL（SEC-05）：仅限公网 https:，严禁明文 http: 及回环/私网/内地域名跳转跳板。
 * @param rawUrl 待经代理访问的目标 URL。
 * @param options 可选 URL 校验配置（如显式允许 `?api-version=...` 查询串）。
 * @returns 校验通过的公网 HTTPS URL 对象。
 */
export function assertProxiedTargetAllowed(rawUrl: string, options?: OutboundUrlValidationOptions): URL {
  const parsedTarget = outbound.validateOutboundUrl(rawUrl, options);
  if (parsedTarget.protocol !== 'https:') {
    throw new errors.SecurityError('SEC-05', 403, '经代理访问的目标 URL 必须使用 https: 协议，严禁明文凭据经代理外传');
  }
  if (isNonPublicProxiedHost(parsedTarget.hostname)) {
    throw new errors.SecurityError('SEC-05', 403, `经代理出站禁止访问回环、私网或内地域名：${parsedTarget.hostname}`);
  }
  return parsedTarget;
}

/**
 * 判断 URL 权威段文本中是否显式写明了 `:port` 端口号。
 * @param rawUrl 原始 URL 文本。
 * @returns 显式携带端口号返回 true。
 */
function hasExplicitAuthorityPort(rawUrl: string): boolean {
  const schemeSep = rawUrl.indexOf('://');
  if (schemeSep < 0) return false;

  const rest = rawUrl.slice(schemeSep + 3);
  const slashIdx = rest.search(/[/?#]/u);
  let authority = rest;
  if (slashIdx >= 0) {
    authority = rest.slice(0, slashIdx);
  }
  return /:\d+$/u.test(authority);
}

/**
 * 校验程序探活 HTTP 目标 URL（SEC-05）：
 * 默认仅放行本机回环与显式端口（允许 :30098 AOBB 与本机 VGR :30188 等伴生服务端口，严封控制端口 30085~30089 / 30185~30187 / 30189）。
 * @param rawUrl 探活 URL 字符串。
 * @param options 可选局域网、查询串与受信任服务白名单开关。
 * @returns 校验通过的 URL 对象。
 */
export function validateProbeTarget(
  rawUrl: string,
  options?: ProbeTargetOptions,
): URL {
  const allowTrustedVgr = options?.allowTrustedVgr !== false;
  const parsed = outbound.validateOutboundUrl(rawUrl, {
    allowQuery: options?.allowQuery,
    allowTrustedVgr,
    allowLanForTrustedVgr: options?.allowLan,
    trustedLocalServices: options?.trustedLocalServices,
  });
  if (parsed.port.length === 0 && !hasExplicitAuthorityPort(rawUrl)) {
    throw new errors.SecurityError('SEC-05', 400, '探活 URL 必须显式指定端口号（1~65535）');
  }

  const cleanHost = outbound.normalizeHostText(parsed.hostname);
  if (outbound.isLoopbackHostLiteral(cleanHost)) return parsed;

  if (options?.allowLan === true && outbound.isLanHostLiteral(cleanHost)) return parsed;

  const trustedOrigins = outbound.buildTrustedLocalOriginSet(options?.trustedLocalServices);
  if (trustedOrigins.has(parsed.origin.toLowerCase()) && outbound.isLanHostLiteral(cleanHost)) {
    return parsed;
  }

  throw new errors.SecurityError('SEC-05', 403, `探活目标主机仅允许本机回环地址：${parsed.hostname}`);
}

/**
 * 校验 TCP 探活目标主机与端口（SEC-05）：默认仅本机回环，禁运维控制端口段与元数据/保留地址（放行受信任 VGR :30188）。
 * @param input 主机、端口与可选局域网放行开关。
 * @returns 归一化后的主机与端口。
 */
export function validateTcpProbeTarget(input: {
  readonly host: string;                 /** 目标主机地址 */
  readonly port: number;                 /** 目标端口号 */
  readonly allowLan?: boolean;           /** 是否允许 RFC1918 局域网地址 */
  readonly allowTrustedVgr?: boolean;    /** 是否放行本机受信任 VGR 端口（:30188，默认 true） */
}): { readonly host: string; readonly port: number } {
  const cleanHost = outbound.normalizeHostText(input.host);
  if (cleanHost.length === 0 || outbound.isBlockedOutboundHost(cleanHost)) {
    throw new errors.SecurityError('SEC-05', 403, `TCP 探活目标主机命中禁止地址：${input.host}`);
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new errors.SecurityError('SEC-05', 400, `TCP 探活端口必须在 1~65535 之间：${String(input.port)}`);
  }

  const isLoopback = outbound.isLoopbackHostLiteral(cleanHost);
  const isLan = input.allowLan === true && outbound.isLanHostLiteral(cleanHost);
  const isTrustedVgrPort =
    input.allowTrustedVgr !== false && input.port === outbound.TRUSTED_VGR_PORT && (isLoopback || isLan);
  if (outbound.isBlockedOpsPort(input.port) && !isTrustedVgrPort) {
    throw new errors.SecurityError('SEC-05', 403, `TCP 探活端口命中本机运维保护段：${String(input.port)}`);
  }
  if (isLoopback) return { host: cleanHost, port: input.port };
  if (isLan) return { host: cleanHost, port: input.port };

  throw new errors.SecurityError('SEC-05', 403, `TCP 探活主机仅允许本机回环地址：${input.host}`);
}
