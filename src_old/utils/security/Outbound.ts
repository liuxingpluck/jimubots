/**
 * SEC-05 外联拉取防 SSRF、IP/主机黑名单、运维端口封禁、安全外联 Fetch 与媒体体积/MIME 校验模块。
 */
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import * as authMod from './Auth.ts';
import * as errors from './Errors.ts';

/** 媒体外联拉取大小硬上限：32MB（SEC-05）。 */
export const MAX_REMOTE_MEDIA_BYTES = 32 * 1024 * 1024;

/** 媒体外联拉取允许的 MIME 白名单（SEC-05）。 */
export const ALLOWED_MEDIA_MIMES = new Set([
  'image/png',          /** PNG 位图图片 */
  'image/jpeg',         /** JPEG 图片 */
  'image/webp',         /** WebP 图片 */
  'image/gif',          /** GIF 动图 */
  'audio/mpeg',         /** MP3 音频 */
  'audio/wav',          /** WAV 无损音频 */
  'application/pdf',    /** PDF 文档 */
]);

/** 运维保留端口段（30085~30089 与 30185~30189，SEC-05）。 */
const BLOCKED_OPS_PORT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [30085, 30089],    /** 历史代际本机运维保留端口段 */
  [30185, 30189],    /** JimuBots 当前专属本机运维端口段 */
];

/** 受信任的本机 VGR 伴生检索服务默认端口（仅限本机回环或显式配置的受信任端点放行，不豁免其他运维端口）。 */
export const TRUSTED_VGR_PORT = 30188;

/** DNS 解析回调签名（默认使用 node:dns/promises，测试可注入离线桩）。 */
export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>;

/** 外链 URL 校验可选配置（遵循 `#783` 单对象入参）。 */
export interface OutboundUrlValidationOptions {
  readonly allowQuery?: boolean;                        /** 是否显式放行 URL 查询串 `?`（默认拒绝） */
  readonly allowTrustedVgr?: boolean;                   /** 是否精准放行本机回环配置的 VGR 服务端口（:30188） */
  readonly allowLanForTrustedVgr?: boolean;             /** 配合 allowTrustedVgr 是否放行显式允许的 RFC1918 局域网 VGR 端点 */
  readonly trustedLocalServices?: readonly string[];    /** 显式配置允许的本机/局域网受信任服务端点白名单 */
}

/** 本机或显式授权局域网受信任服务（如 VGR :30188）校验选项（遵循 `#783`）。 */
export interface TrustedLocalServiceOptions {
  readonly allowQuery?: boolean;                        /** 是否显式放行 URL 查询串 `?` */
  readonly allowLan?: boolean;                          /** 是否允许显式配置的 RFC1918 局域网受信任端点 */
  readonly trustedLocalServices?: readonly string[];    /** 显式配置允许的本机/局域网受信任服务端点白名单 */
}

/** 探活 HTTP 目标 URL 校验选项（遵循 `#783`）。 */
export interface ProbeTargetOptions {
  readonly allowLan?: boolean;                          /** 是否允许 RFC1918 局域网目标 */
  readonly allowQuery?: boolean;                        /** 是否放行 URL 查询串 `?` */
  readonly allowTrustedVgr?: boolean;                   /** 是否放行本机受信任 VGR 服务端口（:30188，默认 true） */
  readonly trustedLocalServices?: readonly string[];    /** 显式配置允许的本机/局域网受信任服务端点白名单 */
}

/**
 * 剥离 IPv6 方括号、区域后缀 `%zone` 与主机名末尾点号，得到标准主机/IP 文本。
 * @param rawHost 原始主机名或 URL.hostname。
 * @returns 清理后的小写主机字符串。
 */
export function normalizeHostText(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

/**
 * 解析点分十进制 IPv4 地址为四段字节数组；非合法 IPv4 返回 undefined。
 * @param ip 待解析 IPv4 字符串。
 * @returns 四段字节元组或 undefined。
 */
export function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;

  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return undefined;

    const val = Number(part);
    if (val < 0 || val > 255) return undefined;

    nums.push(val);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/**
 * 判断 IPv4 四段字节是否命中未指定、链路本地云元数据或保留地址段（放行本机回环与私网模型网关）。
 * @param octets IPv4 四字节元组。
 * @returns 命中黑名单返回 true。
 */
export function isBlockedIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  //G 封禁 0.0.0.0/8（未指定）、169.254.0.0/16（云元数据/链路本地）、100.64.0.0/10（CGNAT）及 >=224 组播保留段。
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;

  return a >= 224;
}

/**
 * 判断 IPv4 四段字节是否命中 RFC1918 局域网网段（10/8、172.16/12、192.168/16）。
 * @param octets IPv4 四字节元组。
 * @returns 命中 RFC1918 私网段返回 true。
 */
export function isLanIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;

  return a === 192 && b === 168;
}

/**
 * 解析冒号段为 16 位整型数组，拒绝非法十六进制段。
 * @param side `::` 左或右半区文本。
 * @returns 16 位组数组或 undefined。
 */
function parseIpv6Side(side: string): number[] | undefined {
  if (side.length === 0) return [];

  const parts = side.split(':');
  const out: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/iu.test(part)) return undefined;

    out.push(Number.parseInt(part, 16));
  }
  return out;
}

/**
 * 将任意合法 IPv6 地址（含 `::` 压缩与末尾混合 IPv4）展开为 8 个 16 位组。
 * @param rawIp IPv6 地址文本（无方括号）。
 * @returns 8 元组或 undefined。
 */
export function parseIpv6Groups(rawIp: string): number[] | undefined {
  if (!rawIp.includes(':')) return undefined;

  let text = rawIp.toLowerCase();
  let trailingGroups: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (octets === undefined) return undefined;

    trailingGroups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    text = text.slice(0, lastColon);
    if (text.endsWith(':')) {
      text = `${text}:`;
    }
  }

  const dblIdx = text.indexOf('::');
  if (dblIdx >= 0) {
    if (text.indexOf('::', dblIdx + 2) >= 0) return undefined;

    const left = parseIpv6Side(text.slice(0, dblIdx));
    const right = parseIpv6Side(text.slice(dblIdx + 2));
    if (left === undefined || right === undefined) return undefined;

    const missing = 8 - (left.length + right.length + trailingGroups.length);
    if (missing < 1) return undefined;

    return [...left, ...new Array<number>(missing).fill(0), ...right, ...trailingGroups];
  }

  const full = parseIpv6Side(text);
  if (full === undefined) return undefined;

  const combined = [...full, ...trailingGroups];
  if (combined.length !== 8) return undefined;

  return combined;
}

/**
 * 判断 8 组 IPv6 地址是否命中未指定 `::`、链路本地、ULA/IMDS 元数据或内嵌受禁 IPv4（放行 `::1`）。
 * @param groups 展开后的 8 组 IPv6 整型数组。
 * @returns 命中禁区返回 true。
 */
export function isBlockedIpv6Groups(groups: readonly number[]): boolean {
  //G 拦截全零未指定地址 `::`（放行本机回环 `::1`）。
  const prefixZero5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  if (prefixZero5 && groups[5] === 0 && groups[6] === 0 && groups[7] === 0) return true;

  //G 解析 IPv4-mapped (::ffff:a.b.c.d)、IPv4-compatible (::a.b.c.d) 与 NAT64 (64:ff9b::a.b.c.d) 地址。
  const isIpv4Mapped = prefixZero5 && groups[5] === 0xffff;
  const isIpv4Compatible = prefixZero5 && groups[5] === 0 && (groups[6] !== 0 || groups[7] > 1);
  const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  if (isIpv4Mapped || isIpv4Compatible || (isNat64 && groups[5] === 0)) {
    const embedded: [number, number, number, number] = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    return isBlockedIpv4Octets(embedded);
  }

  //G 分别封禁 fe80::/10（链路本地）、fc00::/7（含 AWS fd00:ec2::254 元数据）及 ff00::/8（组播）。
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true;

  return (groups[0] & 0xff00) === 0xff00;
}

/**
 * 判断给定主机名或 IP 字面量是否命中云元数据、链路本地、未指定或保留地址黑名单（SEC-05）。
 * @param rawHost 原始主机名或 IP。
 * @returns 命中黑名单返回 true。
 */
export function isBlockedOutboundHost(rawHost: string): boolean {
  const host = normalizeHostText(rawHost);
  if (host.length === 0) return true;

  //G 拦截 GCP 等云平台内网元数据域名别名。
  if (host === 'metadata.google.internal' || host === 'metadata.goog') return true;

  const ipv4 = parseIpv4Octets(host);
  if (ipv4 !== undefined) return isBlockedIpv4Octets(ipv4);

  const ipv6 = parseIpv6Groups(host);
  if (ipv6 !== undefined) return isBlockedIpv6Groups(ipv6);

  return false;
}

/**
 * 判断主机文本是否为本机回环字面量（127.0.0.1 / ::1 / ::ffff:127.0.0.1 / localhost）。
 * @param rawHost URL.hostname 或主机文本。
 * @returns 属于本机回环返回 true。
 */
export function isLoopbackHostLiteral(rawHost: string): boolean {
  const cleanHost = normalizeHostText(rawHost);
  if (cleanHost === 'localhost') return true;
  if (authMod.isLocalAddress(cleanHost)) return true;

  //M 兼容 WHATWG URL 对 `::ffff:127.0.0.1` 的十六进制归一化输出（`::ffff:7f00:1`）。
  const ipv6 = parseIpv6Groups(cleanHost);
  if (ipv6 === undefined) return false;

  const isAllZero7 =
    ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0
    && ipv6[4] === 0 && ipv6[5] === 0 && ipv6[6] === 0;
  if (isAllZero7 && ipv6[7] === 1) return true;

  const isV4Mapped127 =
    ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0
    && ipv6[4] === 0 && ipv6[5] === 0xffff && ipv6[6] === 0x7f00 && ipv6[7] === 0x0001;
  return isV4Mapped127;
}

/**
 * 校验端口是否命中受保护的本机运维端口段（30085~30089 / 30185~30189）。
 * @param portNum 目标端口。
 * @returns 命中禁区返回 true。
 */
export function isBlockedOpsPort(portNum: number): boolean {
  for (const [low, high] of BLOCKED_OPS_PORT_RANGES) {
    if (portNum >= low && portNum <= high) return true;
  }
  return false;
}

/**
 * 判断主机文本是否为合法的 RFC1918 局域网 IPv4 地址（10/8、172.16/12、192.168/16）。
 * @param rawHost 原始主机名或 IP 字面量。
 * @returns 属于局域网 IPv4 返回 true。
 */
export function isLanHostLiteral(rawHost: string): boolean {
  const cleanHost = normalizeHostText(rawHost);
  const ipv4 = parseIpv4Octets(cleanHost);
  if (ipv4 === undefined) return false;

  return isLanIpv4Octets(ipv4);
}

/**
 * 解析并归一化显式配置的受信任本机/局域网服务端点白名单为小写 origin 集合；
 * 绝不允许将云元数据、未指定地址或控制管理端口（30085~30089、30185~30187、30189）加入白名单。
 * @param rawEndpoints 显式配置的受信任服务基地址数组。
 * @returns 已通过安全预检的 origin 小写集合。
 */
export function buildTrustedLocalOriginSet(rawEndpoints: readonly string[] | undefined): Set<string> {
  const originSet = new Set<string>();
  if (rawEndpoints === undefined || rawEndpoints.length === 0) return originSet;

  for (const rawEntry of rawEndpoints) {
    if (typeof rawEntry !== 'string') {
      continue;
    }
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      continue;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      continue;
    }

    const cleanHost = normalizeHostText(parsed.hostname);
    if (isBlockedOutboundHost(cleanHost)) {
      continue;
    }

    const isLocalOrLan = isLoopbackHostLiteral(cleanHost) || isLanHostLiteral(cleanHost);
    if (!isLocalOrLan) {
      continue;
    }

    let portNum = 80;
    if (parsed.protocol === 'https:') {
      portNum = 443;
    }
    if (parsed.port.length > 0) {
      portNum = Number(parsed.port);
    }
    if (isBlockedOpsPort(portNum) && portNum !== TRUSTED_VGR_PORT) {
      continue;
    }
    originSet.add(parsed.origin.toLowerCase());
  }
  return originSet;
}

/**
 * 判断命中的运维段端口是否属于显式授权放行的本机/局域网 VGR 伴生服务（仅限 :30188）。
 * @param input 目标主机、目标端口、目标 origin 及放行选项。
 * @returns 明确命中受信任 VGR 放行条件返回 true。
 */
function isExemptedTrustedVgrTarget(input: {
  readonly cleanHost: string;                          /** 归一化后的主机文本 */
  readonly originLower: string;                        /** 小写 URL.origin */
  readonly portNum: number;                            /** 目标端口号 */
  readonly options?: OutboundUrlValidationOptions;     /** 校验配置项 */
}): boolean {
  if (input.portNum !== TRUSTED_VGR_PORT) return false;

  const isLoopback = isLoopbackHostLiteral(input.cleanHost);
  const isLan = isLanHostLiteral(input.cleanHost);
  if (input.options?.allowTrustedVgr === true) {
    if (isLoopback) return true;
    if (input.options.allowLanForTrustedVgr === true && isLan) return true;
  }

  const trustedOrigins = buildTrustedLocalOriginSet(input.options?.trustedLocalServices);
  if (trustedOrigins.has(input.originLower) && (isLoopback || isLan)) return true;

  return false;
}

/**
 * 统一外链校验器（SEC-05）：仅放行 http/https、拒 #/?/内嵌账密、拦云元数据/链路本地与运维端口段。
 * @param rawUrl 待请求的外部 URL。
 * @param options 可选配置（allowQuery 显式放行查询串，或为受信任本机 VGR :30188 传递精准白名单）。
 * @returns 校验通过的标准 URL 对象。
 */
export function validateOutboundUrl(rawUrl: string, options?: OutboundUrlValidationOptions): URL {
  //G 1. 语法解析：非合法 URL 格式立即拒绝。
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new errors.SecurityError('SEC-05', 400, `非法的外部 URL：${rawUrl}`);
  }

  //G 2. 协议与 URL 结构校验：仅放行 http/https，严禁内嵌账密、片段符 # 及未授权查询串 ?。
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new errors.SecurityError('SEC-05', 400, `外联仅允许 http/https 协议，拒绝：${parsed.protocol}`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new errors.SecurityError('SEC-05', 400, '外联 URL 禁止内嵌账号密码（user:pass@）');
  }
  if (rawUrl.includes('#') || parsed.hash.length > 0) {
    throw new errors.SecurityError('SEC-05', 400, '外联 URL 禁止携带片段符 `#`');
  }
  if (options?.allowQuery !== true && (rawUrl.includes('?') || parsed.search.length > 0)) {
    throw new errors.SecurityError('SEC-05', 400, '外联 URL 禁止携带未授权查询串 `?`');
  }

  //G 3. 主机/IP 黑名单校验：封禁云元数据、链路本地、未指定及保留段。
  const host = normalizeHostText(parsed.hostname);
  if (isBlockedOutboundHost(host)) {
    throw new errors.SecurityError('SEC-05', 403, `外联地址命中云元数据、链路本地或未指定地址黑名单：${parsed.hostname}`);
  }

  //G 4. 端口黑名单校验：封禁自身运维控制端口段，仅对显式授权的本机/局域网 VGR :30188 精准放行。
  let portNum = 80;
  if (parsed.protocol === 'https:') {
    portNum = 443;
  }
  if (parsed.port.length > 0) {
    portNum = Number(parsed.port);
  }
  if (
    isBlockedOpsPort(portNum)
    && !isExemptedTrustedVgrTarget({
      cleanHost: host,
      originLower: parsed.origin.toLowerCase(),
      portNum,
      options,
    })
  ) {
    throw new errors.SecurityError('SEC-05', 403, `外联端口命中本机运维保护段（30085~30089 / 30185~30189）：${portNum}`);
  }

  return parsed;
}

/**
 * 校验受信任的本机或显式配置局域网伴生服务 URL（专用于 VGR :30188 等内部受信任协作者连接）：
 * 保留协议、防账密/#/?、云元数据及控制端口（30085~30089、30185~30187、30189）完整防护，
 * 仅放行本机回环 VGR（:30188）与显式声明的局域网受信任服务端点。
 * @param rawUrl 待校验的服务端 URL。
 * @param options 可选局域网与显式白名单配置。
 * @returns 校验通过的标准 URL 对象。
 */
export function validateTrustedLocalServiceUrl(
  rawUrl: string,
  options?: TrustedLocalServiceOptions,
): URL {
  return validateOutboundUrl(rawUrl, {
    allowQuery: options?.allowQuery,
    allowTrustedVgr: true,
    allowLanForTrustedVgr: options?.allowLan,
    trustedLocalServices: options?.trustedLocalServices,
  });
}

/**
 * DNS 解析后复验目标主机全部解析 IP（防 DNS Rebinding 绕过外联黑名单）。
 * @param hostname URL 主机名。
 * @param lookupFn 可选自定义解析器（测试离线注入用）。
 */
export async function assertSafeResolvedAddress(hostname: string, lookupFn?: DnsLookupFn): Promise<void> {
  const cleanHost = normalizeHostText(hostname);
  if (isBlockedOutboundHost(cleanHost)) {
    throw new errors.SecurityError('SEC-05', 403, `外联目标命中禁止地址：${hostname}`);
  }
  //G 已是纯 IP 字面量且通过前一步静态黑名单校验，无需再发 DNS 查询。
  if (net.isIP(cleanHost) !== 0) return;

  //M 解析域名的全部 A/AAAA 记录并逐条核验，防范 DNS Rebinding 指向内网/云元数据 IP。
  let records: ReadonlyArray<{ readonly address: string }> = [];
  if (lookupFn !== undefined) {
    records = await lookupFn(cleanHost);
  }
  if (lookupFn === undefined) {
    records = await dns.lookup(cleanHost, { all: true });
  }
  if (records.length === 0) {
    throw new errors.SecurityError('SEC-05', 403, `外联域名未能解析到有效 IP：${hostname}`);
  }

  for (const record of records) {
    if (isBlockedOutboundHost(record.address)) {
      throw new errors.SecurityError('SEC-05', 403, `外联域名解析结果命中内网/保留地址黑名单：${hostname} -> ${record.address}`);
    }
  }
}

/**
 * 拦截 3xx 重定向响应，防止外联请求通过 302 跳转访问内网或云元数据地址（SEC-05）。
 * @param response 仅含 status 的 HTTP 响应对象。
 */
export function assertNoOutboundRedirect(response: { readonly status: number }): void {
  if (response.status >= 300 && response.status < 400) {
    throw new errors.SecurityError('SEC-05', 403, `外联请求禁止跟随 3xx 重定向（status=${String(response.status)}）`);
  }
}

/**
 * 安全外联请求守卫：依次执行 URL 校验、DNS 解析 IP 复验、禁用自动重定向（redirect: manual）并拒 3xx。
 * @param rawUrl 待请求的外部 URL。
 * @param options 可选查询串放行、请求头、AbortSignal 及测试桩。
 * @returns 已通过校验的 Fetch Response。
 */
export async function safeOutboundFetch(
  rawUrl: string,
  options?: {
    readonly allowQuery?: boolean;                                                    /** 是否放行 URL 查询串 ? */
    readonly headers?: Record<string, string>;                                        /** 自定义请求头映射 */
    readonly signal?: AbortSignal;                                                    /** 外部中止控制信号 */
    readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;    /** 可注入测试 fetch 桩 */
    readonly lookupFn?: DnsLookupFn;                                                  /** 可注入测试 DNS 解析桩 */
  },
): Promise<Response> {
  //M 1. 静态 URL 结构、主机黑名单与运维端口校验。
  const url = validateOutboundUrl(rawUrl, { allowQuery: options?.allowQuery });
  //M 2. DNS 解析全部记录并复验每个 IP 均不在黑名单中。
  await assertSafeResolvedAddress(url.hostname, options?.lookupFn);
  //M 3. 以 redirect: manual 发起真实请求（或测试桩），禁止自动跟随跳转。
  const doFetch = options?.fetchImpl ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const response = await doFetch(url.toString(), {
    method: 'GET',                 /** 统一只读 GET 外联请求 */
    headers: options?.headers,     /** 透传请求头映射 */
    signal: options?.signal,       /** 透传外部中止信号 */
    redirect: 'manual',            /** 严禁自动跟随 3xx 重定向（防跳转 SSRF） */
  });
  //G 4. 收到 3xx 状态码直接拒收并抛 SEC-05 异常。
  assertNoOutboundRedirect(response);
  return response;
}

/**
 * 校验远端媒体响应体积与 MIME 类型（SEC-05：上限 32MB + 严格 MIME 白名单）。
 * @param byteLength 响应字节数。
 * @param contentType HTTP Content-Type 响应头。
 */
export function validateMediaResponse(byteLength: number, contentType: string): void {
  //G 体积越界或超过 32MB 上限时返回 413 拒绝，防内存耗尽 DoS。
  if (!Number.isFinite(byteLength) || byteLength < 0 || byteLength > MAX_REMOTE_MEDIA_BYTES) {
    throw new errors.SecurityError('SEC-05', 413, `远端媒体体积超出 32MB 上限：${String(byteLength)} bytes`);
  }

  //G 剥离 `; charset=...` 等参数后再做 MIME 白名单精确匹配，防止夹带可执行类型。
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_MEDIA_MIMES.has(mime)) {
    throw new errors.SecurityError('SEC-05', 415, `远端媒体 MIME 类型不在允许白名单内：${mime}`);
  }
}
