/**
 * SEC-01 / SEC-02 身份核验、审批决议闸门与 worker_relay 路由隔离模块。
 */
import * as crypto from 'node:crypto';
import * as errors from './Errors.ts';

/** 请求鉴权角色（boss_admin：主令牌/本机/管理员账号；worker_relay：协同令牌；member/guest：登录账号；anonymous：未核验）。 */
export type AuthRole = 'boss_admin' | 'worker_relay' | 'member' | 'guest' | 'anonymous';

/** 请求鉴权上下文。 */
export interface AuthContext {
  readonly verified: boolean;                        /** 是否已通过本机回环、固定令牌或账号会话核验 */
  readonly isLocal: boolean;                         /** 请求是否源自本机回环地址 */
  readonly role: AuthRole;                           /** 鉴权角色（boss_admin/worker_relay/member/guest/anonymous） */
  readonly reason: string;                           /** 鉴权判定原因编码 */
  readonly userId?: string;                          /** 可选已登录账号主键 ID */
  readonly username?: string;                        /** 可选已登录账号用户名 */
  readonly displayName?: string;                     /** 可选已登录账号显示名称 */
  readonly allowedWorkspaces?: readonly string[];    /** 可选已登录账号授权工作区白名单 */
  readonly allowedTags?: readonly string[];          /** 可选已登录账号授权标签白名单 */
}

/** 鉴权入参。 */
export interface RequestAuthInput {
  readonly remoteAddress: string | undefined;      /** 请求套接字远端 IP 地址 */
  readonly authHeader: string | undefined;         /** Authorization 请求头原文 */
  readonly tokenHeader: string | undefined;        /** x-jimu-token 请求头原文 */
  readonly configuredToken: string;                /** 服务端配置的主鉴权固定令牌 */
  readonly configuredWorkerToken?: string;         /** 可选服务端配置的外部协同令牌（worker_relay） */
}

/** 审批决议请求。 */
export interface ApprovalDecisionInput {
  readonly kind: string;           /** 审批对象类型（如 command/config） */
  readonly requestId: string;      /** 待审批请求唯一 ID */
  readonly approve: boolean;       /** 是否批准执行 */
  readonly trustedIp?: boolean;    /** 伪造可信标记（SEC-01 严禁凭此绕过核验） */
}

/** 显式校验请求令牌是否命中外部协同 worker_relay 专用令牌的入参（遵循 `#783` 单对象入参）。 */
export interface MatchExplicitWorkerTokenInput {
  readonly authHeader: string | undefined;       /** Authorization 请求头原文 */
  readonly tokenHeader: string | undefined;      /** x-jimu-token 请求头原文 */
  readonly configuredToken: string;              /** 服务端配置的主鉴权固定令牌 */
  readonly configuredWorkerToken: string;        /** 服务端配置的外部协同专用令牌 */
}

/** 校验 worker_relay 访问白名单单对象入参（遵循 `#783` 规范）。 */
export interface WorkerRelayRouteInput {
  readonly rawUrl: string;    /** HTTP 原始请求 URL（含可选查询串） */
}

/**
 * 判断远端地址是否为本机回环地址。
 * @param remoteAddress 套接字远端 IP。
 * @returns 本机回环返回 true。
 */
export function isLocalAddress(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false;

  //G 仅将 IPv4/IPv6 显式回环地址视为本机来源，其余一律按远端来源严格校验令牌。
  const ip = remoteAddress.trim();
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;

  return false;
}

/**
 * 恒定时间比对两个字符串，防止令牌时序侧信道泄露。
 * @param actual 请求携带令牌。
 * @param expected 服务端配置令牌。
 * @returns 完全一致返回 true。
 */
export function constantTimeEqual(actual: string, expected: string): boolean {
  //M 先比字节长度再调用 timingSafeEqual，消除逐字符提前返回带来的时序侧信道。
  const bufA = Buffer.from(actual, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;

  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 从请求头提取令牌（优先 Authorization Bearer，其次 x-jimu-token）。
 * @param authHeader Authorization 请求头。
 * @param tokenHeader x-jimu-token 请求头。
 * @returns 原始令牌文本，无则返回空串。
 */
export function extractRequestToken(authHeader: string | undefined, tokenHeader: string | undefined): string {
  //M 优先解析标准 Bearer 鉴权头，缺省回落兼容自定义 x-jimu-token 请求头。
  if (authHeader !== undefined && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  if (tokenHeader !== undefined) return tokenHeader.trim();

  return '';
}

/**
 * 恒定时间校验请求是否显式携带了合法且独立于主令牌的外部协同 `worker_relay` 令牌。
 * @param input 请求头与双令牌配置入参。
 * @returns 命中独立外部协同令牌返回 true。
 */
export function matchExplicitWorkerToken(input: MatchExplicitWorkerTokenInput): boolean {
  const expected = input.configuredToken.trim();
  const expectedWorker = input.configuredWorkerToken.trim();
  if (expectedWorker.length === 0) return false;
  if (expected.length > 0 && constantTimeEqual(expectedWorker, expected)) return false;

  const provided = extractRequestToken(input.authHeader, input.tokenHeader);
  if (provided.length === 0) return false;

  return constantTimeEqual(provided, expectedWorker);
}

/**
 * 核验 HTTP 请求鉴权状态：本机回环直放（boss_admin），远端优先匹配主令牌（boss_admin），
 * 其次匹配独立配置的外部协同令牌（worker_relay，且不可与主令牌相同），其余一律拒绝（anonymous）。
 * @param input 远端 IP、请求头与双令牌配置。
 * @returns 鉴权结果上下文。
 */
export function verifyRequestAuth(input: RequestAuthInput): AuthContext {
  const expected = input.configuredToken.trim();
  const expectedWorker = (input.configuredWorkerToken ?? '').trim();
  const provided = extractRequestToken(input.authHeader, input.tokenHeader);

  //M 本机回环来源：若显式携带合法主令牌则标为 token_verified，否则以 local_loopback 兼容桌面壳子与本地交互。
  if (isLocalAddress(input.remoteAddress)) {
    if (expected.length > 0 && provided.length > 0 && constantTimeEqual(provided, expected)) {
      return { verified: true, isLocal: true, role: 'boss_admin', reason: 'token_verified' };
    }
    return { verified: true, isLocal: true, role: 'boss_admin', reason: 'local_loopback' };
  }

  //G 远端请求时若服务端主令牌与外部协同令牌均未配置，默认一律拒绝，防止裸奔。
  if (expected.length === 0 && expectedWorker.length === 0) {
    return { verified: false, isLocal: false, role: 'anonymous', reason: 'remote_token_unset' };
  }

  //G 远端访问优先恒定时间比对主令牌（boss_admin）。
  if (provided.length === 0) {
    return { verified: false, isLocal: false, role: 'anonymous', reason: 'invalid_token' };
  }
  if (expected.length > 0 && constantTimeEqual(provided, expected)) {
    return { verified: true, isLocal: false, role: 'boss_admin', reason: 'token_verified' };
  }

  //G 其次恒定时间比对外部协同专用令牌（worker_relay），且严禁与主令牌相同时发生降级混用。
  if (
    expectedWorker.length > 0
    && !constantTimeEqual(expectedWorker, expected)
    && constantTimeEqual(provided, expectedWorker)
  ) {
    return { verified: true, isLocal: false, role: 'worker_relay', reason: 'worker_token_verified' };
  }

  return { verified: false, isLocal: false, role: 'anonymous', reason: 'invalid_token' };
}

/**
 * 强制要求请求已通过核验（SEC-01 / SEC-02 / SEC-05 通用守卫）。
 * @param auth 鉴权上下文。
 */
export function requireVerified(auth: AuthContext): void {
  //G 未核验请求统一抛出 401 SEC-01 阻断。
  if (!auth.verified) {
    throw new errors.SecurityError('SEC-01', 401, `未通过身份核验，拒绝访问（${auth.reason}）`);
  }
}

/**
 * 强制要求请求具备老板管理权限（boss_admin：主令牌或本机回环），严禁 worker_relay 越权审批或改配置。
 * @param auth 鉴权上下文。
 */
export function requireBossAdmin(auth: AuthContext): void {
  requireVerified(auth);
  //G 外部协同专用令牌（worker_relay）不可执行高危审批或配置写入操作。
  if (auth.role !== 'boss_admin') {
    throw new errors.SecurityError('SEC-01', 403, '仅老板管理令牌（boss_admin）或本机回环可执行该高危管理/审批操作');
  }
}

/**
 * 强制要求请求同时满足已核验且来自本机回环（SEC-02 修改 server 监听/令牌段专用）。
 * @param auth 鉴权上下文。
 */
export function requireLocalVerified(auth: AuthContext): void {
  requireVerified(auth);
  //G 修改服务监听或令牌段时，远端即使带正确令牌也拒绝（仅限本机操作）。
  if (!auth.isLocal) {
    throw new errors.SecurityError('SEC-02', 403, '修改 server 监听地址、端口或令牌段仅限本机回环来源');
  }
}

/**
 * 统一审批决议闸门（SEC-01）：强制要求 boss_admin（本机回环或主令牌），绝不信任 trustedIp 或放行 worker_relay 自批。
 * @param auth 鉴权上下文。
 * @param decision 审批请求。
 * @returns 已核验的审批决议结果。
 */
export function decideApproval(
  auth: AuthContext,
  decision: ApprovalDecisionInput,
): { requestId: string; kind: string; approved: boolean } {
  //G 无论审批类型为何、是否带 trustedIp 标记，一律先走 requireBossAdmin（彻底杜绝 worker_relay 自提自批）。
  requireBossAdmin(auth);
  return {
    requestId: decision.requestId,    /** 已核验的审批请求唯一 ID */
    kind: decision.kind,              /** 审批对象类型 */
    approved: decision.approve,       /** 最终批准或拒绝结论 */
  };
}

/** worker_relay 外部协同令牌允许访问的路由前缀白名单（/api/relay/*、/api/ctlist/*、/api/checklist/*、/api/decisions/*）。 */
export const WORKER_RELAY_ALLOWED_ROUTE_PREFIXES = [
  '/api/relay/',
  '/api/ctlist/',
  '/api/checklist/',
  '/api/decisions/',
] as const;

/** worker_relay 外部协同令牌允许精确匹配的路由集合路径。 */
const WORKER_RELAY_ALLOWED_EXACT_PATHS = new Set<string>(['/api/decisions']);

/** worker_relay 令牌在 /api/ctlist/* 与 /api/checklist/* 下严格禁触的高危令牌管理子路径。 */
const WORKER_RELAY_DENIED_SUBPATHS = [
  '/api/ctlist/tokens',
  '/api/ctlist/worker-tokens',
  '/api/checklist/tokens',
  '/api/checklist/worker-tokens',
] as const;

/** 路由级路径归一化预检禁止的编码序列与危险字符（拦截双斜杠、穿越与编码逃逸）。 */
const FORBIDDEN_ROUTE_ENCODINGS_RE = /%(?:00|0a|0d|23|25|2e|2f|3f|5c)/iu;

/**
 * 严格校验并归一化 HTTP 路由路径（剥离查询串前先拦截编码穿越、双斜杠、空字节及反斜杠）。
 * @param rawUrl 原始请求 URL。
 * @returns 校验通过的规范路径；含畸形编码或穿越特征返回 null。
 */
export function normalizeStrictRoutePath(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;

  const queryPos = rawUrl.indexOf('?');
  let rawPath = rawUrl;
  if (queryPos >= 0) {
    rawPath = rawUrl.slice(0, queryPos);
  }
  if (!rawPath.startsWith('/')) return null;
  if (/[\0\r\n\\#;]/u.test(rawPath) || rawPath.includes('//')) return null;
  if (FORBIDDEN_ROUTE_ENCODINGS_RE.test(rawPath)) return null;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!decodedPath.startsWith('/') || /[\0\r\n\\#?;]/u.test(decodedPath) || decodedPath.includes('//')) {
    return null;
  }

  for (const segGroup of [rawPath.split('/'), decodedPath.split('/')]) {
    for (let idx = 1; idx < segGroup.length; idx += 1) {
      const segment = segGroup[idx];
      if (segment === '.' || segment === '..') return null;
      if (segment === '' && idx < segGroup.length - 1) return null;
    }
  }
  return decodedPath;
}

/** worker_relay 令牌允许额外访问的同节点远端友机收发与远程工具执行子路径（路由自身强制核验 node.workerId 绑定一致）。 */
const WORKER_RELAY_PEER_NODE_SUBPATH_RE = /^\/api\/peer\/nodes\/[a-z0-9][a-z0-9_-]{0,63}\/(?:send|exec)$/u;

/**
 * 判断规范化后的请求路径是否落在 `worker_relay` 令牌授权白名单（`/api/relay/*`、`/api/ctlist/*`、
 * `/api/checklist/*`、`/api/decisions*` 及受 `node.workerId` 绑定的 `/api/peer/nodes/:nodeId/(send|exec)`）。
 * @param rawUrl 原始请求 URL。
 * @returns 允许外部协同令牌访问返回 true，其余一律拒绝返回 false。
 */
export function isWorkerRelayAllowedPath(rawUrl: string): boolean {
  const cleanPath = normalizeStrictRoutePath(rawUrl);
  if (cleanPath === null) return false;

  const lowerPath = cleanPath.toLowerCase();
  const matchesPeerNodeExecOrSend = WORKER_RELAY_PEER_NODE_SUBPATH_RE.test(lowerPath);
  const matchesAllowed =
    matchesPeerNodeExecOrSend
    || WORKER_RELAY_ALLOWED_EXACT_PATHS.has(lowerPath)
    || WORKER_RELAY_ALLOWED_ROUTE_PREFIXES.some((prefix) => lowerPath.startsWith(prefix));
  if (!matchesAllowed) return false;

  for (const deniedSubPath of WORKER_RELAY_DENIED_SUBPATHS) {
    if (lowerPath === deniedSubPath || lowerPath.startsWith(`${deniedSubPath}/`)) return false;
  }
  return true;
}

/**
 * 统一强制收缩 `worker_relay` 角色路由权限（SEC-01）：仅放行 `/api/relay/*`、`/api/ctlist/*`、
 * `/api/checklist/*` 与 `/api/decisions*`（`resolve` 由路由自身强制 `requireBossAdmin` 拦截），
 * 严禁越权触碰 `/api/settings`、`/api/programs`、`/api/feishu/*`、`/api/peer/*`、令牌管理口或路径穿越变种。
 * @param input 含原始请求 URL 的单对象入参。
 */
export function assertWorkerRelayRouteAllowed(input: WorkerRelayRouteInput): void {
  if (!isWorkerRelayAllowedPath(input.rawUrl)) {
    throw new errors.SecurityError(
      'SEC-01',
      403,
      '角色隔离拦截：worker_relay 令牌仅允许访问 /api/relay/*、/api/ctlist/*、/api/checklist/* 与 '
        + `/api/decisions*，禁止访问 ${input.rawUrl}`,
    );
  }
}

/**
 * 校验配置写入/重启操作权限（强制 boss_admin，修改 server 段额外限制本机 isLocal）。
 * @param auth 鉴权上下文。
 * @param section 待修改的配置段名。
 */
export function assertConfigWriteAllowed(auth: AuthContext, section: string): void {
  requireBossAdmin(auth);
  if (section === 'server') {
    requireLocalVerified(auth);
  }
}
