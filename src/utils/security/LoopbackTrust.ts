/**
 * SEC-01 本机回环 CSRF、DNS Rebinding 与防子进程自审批守卫模块。
 */
import * as authMod from './Auth.ts';
import type { AuthContext } from './Auth.ts';
import * as errors from './Errors.ts';
import * as outbound from './Outbound.ts';

/** 回环高危审批防子进程自批自定义前端请求头名称（由 web/Api.ts 随浏览器同源 Origin 一并携带）。 */
export const JIMU_UI_REQUEST_HEADER = 'x-jimubots-ui';

/** Tauri 壳子内置应用页允许携带的可信 Origin 集合。 */
const TRUSTED_TAURI_ORIGINS = new Set([
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
]);

/** 不触发状态变更的只读 HTTP 方法集合。 */
const SAFE_READONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** 回环高危审批防本机子进程自批守卫入参（遵循 `#783` 单对象入参）。 */
export interface ExplicitBossApprovalAuthInput {
  readonly auth: AuthContext;                       /** 当前请求鉴权上下文 */
  readonly hostHeader: string | undefined;          /** HTTP Host 请求头原文 */
  readonly originHeader: string | undefined;        /** HTTP Origin 请求头原文 */
  readonly refererHeader: string | undefined;       /** HTTP Referer 请求头原文 */
  readonly uiHeader: string | undefined;            /** 前端交互标识请求头（X-JimuBots-UI） */
  readonly fetchSiteHeader?: string | undefined;    /** 可选 Sec-Fetch-Site 请求头原文 */
  readonly boundPort: number;                       /** 服务实际监听端口（0 表示无监听套接字的 inject 测试） */
  readonly allowSyntheticInjectHost?: boolean;      /** 仅在测试注入 MockSocket 环境下放行默认 localhost:80 */
}

/** 回环 CSRF 与 DNS Rebinding 守卫入参（遵循 `#783` 单对象入参）。 */
export interface LoopbackTrustInput {
  readonly auth: AuthContext;                      /** 当前请求的鉴权上下文 */
  readonly method: string;                         /** HTTP 请求方法 */
  readonly hostHeader: string | undefined;         /** HTTP Host 请求头原文 */
  readonly originHeader: string | undefined;       /** HTTP Origin 请求头原文 */
  readonly fetchSiteHeader: string | undefined;    /** HTTP Sec-Fetch-Site 请求头原文 */
  readonly boundPort: number;                      /** 服务实际监听端口（0 表示未绑定真实监听套接字） */
  readonly allowSyntheticInjectHost?: boolean;     /** 仅当底层为无真实端口的测试注入 MockSocket 时放行默认 localhost:80 */
}

/**
 * 解析并核验 HTTP Host 请求头是否指向受信任的本机回环主机与监听端口（防 DNS Rebinding）。
 * @param rawHost Host 请求头原文。
 * @param boundPort 服务实际监听端口（0 表示测试未监听状态）。
 * @param allowSyntheticInjectHost 是否放行测试注入 MockSocket 默认生成的 localhost:80。
 * @returns 解析出的端口号。
 */
function assertLoopbackHostHeader(
  rawHost: string | undefined,
  boundPort: number,
  allowSyntheticInjectHost: boolean,
): number {
  if (rawHost === undefined || rawHost.trim().length === 0) {
    throw new errors.SecurityError('SEC-01', 403, '回环请求缺少合法 Host 请求头');
  }

  const trimmed = rawHost.trim();
  if (/[\s\0,@/?#]/u.test(trimmed)) {
    throw new errors.SecurityError('SEC-01', 403, `非法的 Host 请求头：${trimmed}`);
  }

  let hostName = '';
  let portText: string | undefined;
  if (trimmed.startsWith('[')) {
    const v6Match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(trimmed);
    if (v6Match === null) {
      throw new errors.SecurityError('SEC-01', 403, `非法的 IPv6 Host 请求头：${trimmed}`);
    }
    hostName = v6Match[1].toLowerCase();
    portText = v6Match[2];
  }
  if (!trimmed.startsWith('[')) {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== lastColon) {
      throw new errors.SecurityError('SEC-01', 403, `非法的 Host 请求头格式：${trimmed}`);
    }
    if (firstColon >= 0) {
      hostName = trimmed.slice(0, firstColon).toLowerCase();
      portText = trimmed.slice(firstColon + 1);
      if (!/^\d+$/u.test(portText)) {
        throw new errors.SecurityError('SEC-01', 403, `非法的 Host 端口：${trimmed}`);
      }
    }
    if (firstColon < 0) {
      hostName = trimmed.toLowerCase();
    }
  }

  if (!outbound.isLoopbackHostLiteral(hostName)) {
    throw new errors.SecurityError('SEC-01', 403, `拒绝非回环 Host 请求头（防 DNS Rebinding）：${trimmed}`);
  }

  let effectivePort = 80;
  if (portText !== undefined) {
    effectivePort = Number(portText);
  }
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    throw new errors.SecurityError('SEC-01', 403, `非法的 Host 端口范围：${trimmed}`);
  }

  const isInjectDefault = allowSyntheticInjectHost && trimmed.toLowerCase() === 'localhost:80';
  if (boundPort > 0 && !isInjectDefault && effectivePort !== boundPort) {
    throw new errors.SecurityError('SEC-01', 403, `Host 端口 ${String(effectivePort)} 与服务监听端口 ${String(boundPort)} 不匹配`);
  }

  return effectivePort;
}

/**
 * 核验存在时的 Origin 请求头是否属于同源回环或受信任 Tauri 壳应用源（拦截外域网页与跨端口 CSRF）。
 * @param originHeader Origin 请求头原文。
 * @param boundPort 服务实际监听端口。
 * @param hostPort Host 头解析出的端口。
 * @param allowSyntheticInjectHost 是否处于 MockSocket 注入测试环境。
 */
function assertTrustedOriginHeader(
  originHeader: string,
  boundPort: number,
  hostPort: number,
  allowSyntheticInjectHost: boolean,
): void {
  const trimmedOrigin = originHeader.trim();
  if (trimmedOrigin.length === 0 || trimmedOrigin.toLowerCase() === 'null') {
    throw new errors.SecurityError('SEC-01', 403, '拒绝空 Origin 或 null Origin 的回环写请求');
  }

  if (TRUSTED_TAURI_ORIGINS.has(trimmedOrigin.toLowerCase())) return;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(trimmedOrigin);
  } catch {
    throw new errors.SecurityError('SEC-01', 403, `非法的 Origin 请求头：${trimmedOrigin}`);
  }

  if (parsedOrigin.username.length > 0 || parsedOrigin.password.length > 0 || parsedOrigin.protocol !== 'http:') {
    throw new errors.SecurityError('SEC-01', 403, `拒绝跨协议或非受信任 Origin：${trimmedOrigin}`);
  }
  if (!outbound.isLoopbackHostLiteral(parsedOrigin.hostname)) {
    throw new errors.SecurityError('SEC-01', 403, `拒绝外域网页发起的回环请求（Origin=${trimmedOrigin}）`);
  }

  let originPort = 80;
  if (parsedOrigin.port.length > 0) {
    originPort = Number(parsedOrigin.port);
  }
  if (boundPort > 0 && originPort !== boundPort) {
    throw new errors.SecurityError('SEC-01', 403, `拒绝跨端口回环 CSRF（Origin=${trimmedOrigin}）`);
  }
  if (boundPort === 0 && !allowSyntheticInjectHost && originPort !== hostPort) {
    throw new errors.SecurityError('SEC-01', 403, `拒绝端口不匹配的回环 Origin（Origin=${trimmedOrigin}）`);
  }
}

/**
 * 回环 CSRF 与 DNS Rebinding 守卫（Opus 5.5 P0 R1）：
 * 仅对依赖本机回环免令牌信任（`reason === 'local_loopback'`）的请求生效：
 * 1. 所有方法核验 Host 必须为本机回环且端口匹配（阻断 DNS Rebinding 窃听）；
 * 2. 非只读写方法（POST/PUT/PATCH/DELETE）核验 Origin（若携带）与 Sec-Fetch-Site（若携带），
 *    放行无 Origin 的本机 CLI / curl / 测试 inject，拦截外域或跨端口网页 CSRF。
 * @param input 鉴权上下文、HTTP 方法、Host/Origin/Sec-Fetch-Site 头与监听端口信息。
 */
export function assertLoopbackRequestTrusted(input: LoopbackTrustInput): void {
  //M 令牌或会话显式鉴权并非环境隐式凭据，不受回环 CSRF 影响。
  if (input.auth.reason !== 'local_loopback') return;

  const allowInjectHost = input.allowSyntheticInjectHost === true;
  const hostPort = assertLoopbackHostHeader(input.hostHeader, input.boundPort, allowInjectHost);
  const cleanMethod = input.method.trim().toUpperCase();
  const isReadOnlyMethod = SAFE_READONLY_HTTP_METHODS.has(cleanMethod);

  //G 即使只读 GET 若浏览器显式带出了非可信 Origin（如跨源 fetch 读取敏感设置），一并阻断。
  if (isReadOnlyMethod) {
    if (input.originHeader !== undefined) {
      assertTrustedOriginHeader(input.originHeader, input.boundPort, hostPort, allowInjectHost);
    }
    return;
  }

  //G 非只读/敏感写方法（POST/PUT/PATCH/DELETE）：核验 Sec-Fetch-Site 与 Origin（无 Origin 的 CLI/curl 放行）。
  if (input.fetchSiteHeader !== undefined) {
    const cleanFetchSite = input.fetchSiteHeader.trim().toLowerCase();
    if (cleanFetchSite.length > 0 && cleanFetchSite !== 'same-origin' && cleanFetchSite !== 'none') {
      throw new errors.SecurityError('SEC-01', 403, `拒绝跨站回环写请求（Sec-Fetch-Site=${cleanFetchSite}）`);
    }
  }
  if (input.originHeader !== undefined) {
    assertTrustedOriginHeader(input.originHeader, input.boundPort, hostPort, allowInjectHost);
  }
}

/**
 * 从 Referer URL 提取规范源（origin），非法 URL 时返回 undefined。
 * @param refererHeader Referer 请求头原文。
 * @returns 规范源字符串或 undefined。
 */
function extractOriginFromReferer(refererHeader: string | undefined): string | undefined {
  if (refererHeader === undefined) return undefined;

  const trimmed = refererHeader.trim();
  if (trimmed.length === 0) return undefined;

  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null') return undefined;

    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * P0-a′ 高危审批防本机子进程自批守卫（SEC-01）：
 * 1. 先强制 `requireBossAdmin(auth)`（阻断 anonymous 401 及 worker_relay/member/guest 403）；
 * 2. 若已通过显式主令牌或老板账号会话核验（`auth.reason !== 'local_loopback'`），直接放行；
 * 3. 若仅依赖本机回环免令牌环境信任（`auth.reason === 'local_loopback'`），严禁无 Origin 的本机 CLI/curl/子进程自批：
 *    必须同时具备受信任同源 `Origin`（或同源 `Referer`）+ `X-JimuBots-UI: 1` 交互标识头且非跨站 `Sec-Fetch-Site`。
 * @param input 审批决议鉴权上下文与浏览器/回环来源头信息。
 */
export function requireExplicitBossApprovalAuth(input: ExplicitBossApprovalAuthInput): void {
  authMod.requireBossAdmin(input.auth);
  if (input.auth.reason !== 'local_loopback') return;

  const cleanUiHeader = (input.uiHeader ?? '').trim();
  if (cleanUiHeader !== '1') {
    throw new errors.SecurityError(
      'SEC-01',
      403,
      '拒绝未携带显式管理员令牌且缺少桌面 UI 交互头（X-JimuBots-UI）的本机回环审批请求（防子进程自审批）',
    );
  }

  if (input.fetchSiteHeader !== undefined) {
    const cleanFetchSite = input.fetchSiteHeader.trim().toLowerCase();
    if (cleanFetchSite.length > 0 && cleanFetchSite !== 'same-origin' && cleanFetchSite !== 'none') {
      throw new errors.SecurityError('SEC-01', 403, `拒绝跨站审批决议请求（Sec-Fetch-Site=${cleanFetchSite}）`);
    }
  }

  let effectiveOrigin = input.originHeader;
  if (effectiveOrigin === undefined || effectiveOrigin.trim().length === 0) {
    effectiveOrigin = extractOriginFromReferer(input.refererHeader);
  }
  if (effectiveOrigin === undefined || effectiveOrigin.trim().length === 0) {
    throw new errors.SecurityError(
      'SEC-01',
      403,
      '拒绝无显式管理员令牌且无同源 Origin/Referer 的本机回环审批请求（防子进程自审批）',
    );
  }

  const allowInjectHost = input.allowSyntheticInjectHost === true;
  const hostPort = assertLoopbackHostHeader(input.hostHeader, input.boundPort, allowInjectHost);
  assertTrustedOriginHeader(effectiveOrigin, input.boundPort, hostPort, allowInjectHost);
}
