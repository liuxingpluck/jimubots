/**
 * JimuBots（积木Bot）原生 P0 安全守卫库（对应 rules/SECURITY_INVARIANTS.md 的 SEC-01 ~ SEC-05）。
 * 从 Stage 1 起焊死在底座，所有路由、审批、文件检索、命令执行与外联拉取统一走本模块。
 */
import * as crypto from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

/** 脱敏字段名集合（SEC-02：明确包含 password_scrypt 与 password_sha256 及常见凭证键）。 */
export const SENSITIVE_KEY_NAMES = new Set([
  'password_scrypt',       /** SEC-02 要求的 scrypt 密码哈希字段 */
  'password_sha256',       /** SEC-02 要求的 sha256 密码哈希字段 */
  'password',              /** 明文或配置密码字段 */
  'passwd',                /** 简写密码字段 */
  'passphrase',            /** 私钥解锁口令 */
  'token',                 /** 通用鉴权令牌 */
  'api_key',               /** 供应商 API 访问密钥 */
  'apikey',                /** 无下划线 API 密钥字段 */
  'api_keys',              /** 复数形式 API 密钥集合 */
  'app_secret',            /** 第三方应用密钥 */
  'access_token',          /** OAuth 或接口访问令牌 */
  'refresh_token',         /** OAuth 刷新令牌 */
  'verification_token',    /** 回调事件核验令牌 */
  'worker_token',          /** 外部协同专用鉴权令牌（worker_relay） */
  'encrypt_key',           /** 消息体加密密钥 */
  'client_secret',         /** OAuth 客户端密钥 */
  'private_key',           /** 非对称私钥内容 */
  'secret',                /** 通用密钥字段 */
  'authorization',         /** HTTP Authorization 凭证字段 */
]);

/** 匹配以 password 开头的密码派生字段名（忽略大小写）。 */
const PASSWORD_KEY_PREFIX = /^password/iu;

/** 匹配蛇形或短横线命名的敏感后缀（*_token / *_secret / *_key / *_authorization / *_password / *_passwd / *_passphrase）。 */
const SENSITIVE_SNAKE_SUFFIX = /(?:^|[_-])(?:token|secret|key|authorization|password|passwd|passphrase)s?$/iu;

/** 匹配驼峰命名的敏感后缀（*Token / *Secret / *Key / *Authorization / *Password / *Passwd / *Passphrase）。 */
const SENSITIVE_CAMEL_SUFFIX = /(?<=[a-z0-9])(?:Token|Secret|Key|Authorization|Password|Passwd|Passphrase)s?$/u;

/** 匹配紧凑写法的 apiKey / apiKeys 字段名（忽略大小写）。 */
const API_KEY_COMPACT = /^apikeys?$/iu;

/**
 * 判断配置/响应字段名是否属于敏感密钥字段（支持显式词表、password* 前缀与蛇形/驼峰后缀）。
 * @param key 字段键名。
 * @returns 需要脱敏返回 true。
 */
export function isSensitiveKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_KEY_NAMES.has(lower)) return true;
  if (PASSWORD_KEY_PREFIX.test(key) || API_KEY_COMPACT.test(key)) return true;
  if (SENSITIVE_SNAKE_SUFFIX.test(key)) return true;

  return SENSITIVE_CAMEL_SUFFIX.test(key);
}

/** 项目自检免审白名单（SEC-04：只允许固定只读/自检命令，严禁拼参或链路执行）。 */
export const ALLOWED_PROJECT_COMMANDS = new Set([
  'npm run lint',              /** ESLint 10 编码规则检查 */
  'npm run check:rules',       /** 全量编码规则与骨架行数校验 */
  'npm run check:skeleton',    /** 四件套纯代码体量红线校验 */
  'npm run typecheck',         /** TypeScript 严格类型检查 */
  'npm test',                  /** 全量单元测试入口 */
  'bun test',                  /** Bun 测试运行器直调 */
]);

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

/** 禁止的 Shell 元字符（SEC-04）。 */
const FORBIDDEN_CMD_CHARS = /[\r\n$`%;|&]/u;

/** 禁止的 cd 前缀切换（SEC-04）。 */
const FORBIDDEN_CD_PREFIX = /(?:^|\s)cd(?:\s|$)/iu;

/** 运维保留端口段（30085~30089 与 30185~30189，SEC-05）。 */
const BLOCKED_OPS_PORT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [30085, 30089],    /** 历史代际本机运维保留端口段 */
  [30185, 30189],    /** JimuBots 当前专属本机运维端口段 */
];

/** 受信任的本机 VGR 伴生检索服务默认端口（仅限本机回环或显式配置的受信任端点放行，不豁免其他运维端口）。 */
export const TRUSTED_VGR_PORT = 30188;

/** 安全策略拒绝异常，附带对应安全铁律编号与建议 HTTP 状态码。 */
export class SecurityError extends Error {
  readonly code: 'SEC-01' | 'SEC-02' | 'SEC-03' | 'SEC-04' | 'SEC-05';    /** 触发拦截的安全铁律编号 */
  readonly statusCode: number;                                            /** 建议映射的 HTTP 响应状态码 */

  /**
   * 构造带安全铁律编号与 HTTP 状态码的 SecurityError 实例。
   * @param code 命中的 P0 安全铁律编号。
   * @param statusCode 建议返回的 HTTP 状态码。
   * @param message 中文安全拦截说明。
   */
  constructor(code: 'SEC-01' | 'SEC-02' | 'SEC-03' | 'SEC-04' | 'SEC-05', statusCode: number, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SecurityError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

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

/** 上游模型供应商配置记录（用于 SEC-02 密钥防劫持校验）。 */
export interface ProviderSecretRecord {
  readonly base_url: string;    /** 供应商接口根地址 */
  readonly api_key: string;     /** 供应商访问密钥明文或掩码 */
  readonly proxy?: string;      /** 可选出站代理配置（inherit / direct / http://127.0.0.1:<port>） */
}

/** 回环高危审批防子进程自批自定义前端请求头名称（由 web/Api.ts 随浏览器同源 Origin 一并携带）。 */
export const JIMU_UI_REQUEST_HEADER = 'x-jimubots-ui';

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
function constantTimeEqual(actual: string, expected: string): boolean {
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

/** 显式校验请求令牌是否命中外部协同 worker_relay 专用令牌的入参（遵循 `#783` 单对象入参）。 */
export interface MatchExplicitWorkerTokenInput {
  readonly authHeader: string | undefined;       /** Authorization 请求头原文 */
  readonly tokenHeader: string | undefined;      /** x-jimu-token 请求头原文 */
  readonly configuredToken: string;              /** 服务端配置的主鉴权固定令牌 */
  readonly configuredWorkerToken: string;        /** 服务端配置的外部协同专用令牌 */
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

//======================================================================
//M SEC-01：防自审批 RCE —— 统一强核验与审批总闸门
//======================================================================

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
    throw new SecurityError('SEC-01', 401, `未通过身份核验，拒绝访问（${auth.reason}）`);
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
    throw new SecurityError('SEC-01', 403, '仅老板管理令牌（boss_admin）或本机回环可执行该高危管理/审批操作');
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
    throw new SecurityError('SEC-02', 403, '修改 server 监听地址、端口或令牌段仅限本机回环来源');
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

/** 校验 worker_relay 访问白名单单对象入参（遵循 `#783` 规范）。 */
export interface WorkerRelayRouteInput {
  readonly rawUrl: string;    /** HTTP 原始请求 URL（含可选查询串） */
}

/**
 * 统一强制收缩 `worker_relay` 角色路由权限（SEC-01）：仅放行 `/api/relay/*`、`/api/ctlist/*`、
 * `/api/checklist/*` 与 `/api/decisions*`（`resolve` 由路由自身强制 `requireBossAdmin` 拦截），
 * 严禁越权触碰 `/api/settings`、`/api/programs`、`/api/feishu/*`、`/api/peer/*`、令牌管理口或路径穿越变种。
 * @param input 含原始请求 URL 的单对象入参。
 */
export function assertWorkerRelayRouteAllowed(input: WorkerRelayRouteInput): void {
  if (!isWorkerRelayAllowedPath(input.rawUrl)) {
    throw new SecurityError(
      'SEC-01',
      403,
      '角色隔离拦截：worker_relay 令牌仅允许访问 /api/relay/*、/api/ctlist/*、/api/checklist/* 与 '
        + `/api/decisions*，禁止访问 ${input.rawUrl}`,
    );
  }
}

//======================================================================
//M SEC-02：配置写 / 重启鉴权、敏感字段脱敏与 base_url 密钥防劫持
//======================================================================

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

/**
 * 将已命中敏感键的值就地脱敏为 '***'（覆盖非空字符串、有限数字以及数组/嵌套对象成员）。
 * @param value 敏感键对应的原始值。
 * @returns 脱敏后的值。
 */
function maskSensitiveEntry(value: unknown): unknown {
  //M 空串保持空串（便于前端区分“未配置”与“已配置掩码 ***”），非空值统一掩码为 '***'。
  if (typeof value === 'string') {
    if (value.length > 0) return '***';

    return value;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return '***';

    return value;
  }
  if (Array.isArray(value)) return value.map((item) => maskSensitiveEntry(item));
  if (value === null || typeof value !== 'object') return value;

  //M 敏感键对应值为嵌套对象时，整枝递归脱敏其内部所有叶子成员。
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = maskSensitiveEntry(v);
  }
  return out;
}

/**
 * 递归脱敏配置或响应对象中的敏感字段（含 password_scrypt / password_sha256 / api_key / token 等）。
 * @param value 任意 JSON 兼容值。
 * @returns 脱敏后的深拷贝值。
 */
export function maskSecretKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => maskSecretKeys(item));
  if (value === null || typeof value !== 'object') return value;

  const source = value as Record<string, unknown>;
  const masked: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    //M 命中敏感字段名整枝替换；非敏感键继续递归检查下层子对象。
    if (isSensitiveKeyName(key)) {
      masked[key] = maskSensitiveEntry(entry);
      continue;
    }
    masked[key] = maskSecretKeys(entry);
  }
  return masked;
}

/** 行内 Bearer 鉴权凭证正则（SEC-02）。 */
const INLINE_BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu;

/** 裸露 sk-* 密钥串正则（SEC-02）。 */
const INLINE_SK_RE = /\bsk-[A-Za-z0-9._-]{8,}\b/gu;

/** 裸露 jbp_* 友机令牌正则（SEC-02）。 */
const INLINE_JBP_RE = /\bjbp_[A-Za-z0-9_-]{8,}\b/gu;

/** PEM 私钥块正则（SEC-02）。 */
const INLINE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;

/** 匹配明文文本或 ENV/KV/JSON（含嵌套转义引号 \"）片段中常见敏感键值赋值的正则（保留键名，掩码值）。 */
export const INLINE_KV_SECRET_RE = new RegExp(
  '((?:\\\\"|["\'])?(?:password_scrypt|password_sha256|password|passwd|passphrase|'
    + 'api_key|apiKey|apikey|api_keys|apiKeys|app_secret|appSecret|access_token|accessToken|'
    + 'refresh_token|refreshToken|verification_token|verificationToken|worker_token|workerToken|'
    + 'encrypt_key|encryptKey|client_secret|clientSecret|private_key|privateKey|'
    + 'secret|token|authorization)(?:\\\\"|["\'])?\\s*[:=]\\s*)'
    + '(?:\\\\"((?:(?!\\\\")[^\\r\\n])*)\\\\"|"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|'
    + '((?:(?!\\\\["\'])[^\\s,;}\\]"\'\\r\\n])+))',
  'giu',
);

/**
 * 清洗明文文本中的 PEM 私钥块、Bearer 凭证、sk-* 密钥及行内 KV/ENV 凭据赋值（SEC-02）。
 * @param rawText 原始字符串。
 * @returns 脱敏后的安全文本。
 */
export function maskInlineSecrets(rawText: string): string {
  if (rawText.length === 0 || rawText === '***') return rawText;

  let scrubbed = rawText.replace(INLINE_PEM_RE, '[REDACTED_PRIVATE_KEY]');
  scrubbed = scrubbed.replace(INLINE_BEARER_RE, '$1 ***');
  scrubbed = scrubbed.replace(INLINE_SK_RE, '***');
  scrubbed = scrubbed.replace(INLINE_JBP_RE, 'jbp_***');
  return scrubbed.replace(
    INLINE_KV_SECRET_RE,
    (
      fullMatch: string,
      prefix: string,
      escapedDoubleQuoted: string | undefined,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bareValue: string | undefined,
    ): string => {
      if (escapedDoubleQuoted !== undefined) {
        if (escapedDoubleQuoted.length === 0 || escapedDoubleQuoted === '***') return fullMatch;

        return `${prefix}\\"***\\"`;
      }
      if (doubleQuoted !== undefined) {
        if (doubleQuoted.length === 0 || doubleQuoted === '***') return fullMatch;

        return `${prefix}"***"`;
      }
      if (singleQuoted !== undefined) {
        if (singleQuoted.length === 0 || singleQuoted === '***') return fullMatch;

        return `${prefix}'***'`;
      }
      if (bareValue === undefined || bareValue.length === 0 || bareValue === '***') {
        return fullMatch;
      }
      if (bareValue.startsWith('{') || bareValue.startsWith('[')) return fullMatch;

      const lowerBare = bareValue.toLowerCase();
      if (lowerBare === 'bearer' || lowerBare === 'basic') return fullMatch;

      return `${prefix}***`;
    },
  );
}

/**
 * 将原始供应商 proxy 设置归一化为安全比较键与展示文本（仅规范化格式，不做 SEC-05 阻断）。
 * @param rawProxy 原始代理设置。
 * @returns 归一化键（inherit / direct / url:<origin>）与展示值。
 */
function normalizeProviderProxyKey(rawProxy: string | undefined): { key: string; value: string } {
  if (rawProxy === undefined) return { key: 'inherit', value: 'inherit' };

  const trimmed = rawProxy.trim();
  if (trimmed.length === 0 || trimmed === 'inherit') return { key: 'inherit', value: 'inherit' };
  if (trimmed === 'direct') return { key: 'direct', value: 'direct' };

  if (trimmed.startsWith('url:')) {
    const inner = trimmed.slice(4).trim();
    return { key: `url:${inner}`, value: inner };
  }

  try {
    const parsed = new URL(trimmed);
    return { key: `url:${parsed.origin}`, value: parsed.origin };
  } catch {
    return { key: `url:${trimmed}`, value: trimmed };
  }
}

/**
 * 合并上游供应商更新（SEC-02）：修改 base_url 或引入新代理 URL 时严禁自动 unmask 复用原有 api_key。
 * @param existing 原有供应商配置。
 * @param incoming 本次提交的变更配置。
 * @returns 校验通过后的新配置。
 */
export function mergeProviderUpdate(
  existing: ProviderSecretRecord,
  incoming: Partial<ProviderSecretRecord>,
): ProviderSecretRecord {
  const nextBaseUrl = (incoming.base_url ?? existing.base_url).trim();
  const baseUrlChanged = nextBaseUrl !== existing.base_url.trim();
  const prevProxy = normalizeProviderProxyKey(existing.proxy);
  let rawNextProxy = incoming.proxy;
  if (rawNextProxy === undefined) {
    rawNextProxy = existing.proxy;
  }
  const nextProxy = normalizeProviderProxyKey(rawNextProxy);
  const proxyHijackRisk = nextProxy.key.startsWith('url:') && nextProxy.key !== prevProxy.key;
  const shouldIncludeProxy = existing.proxy !== undefined || incoming.proxy !== undefined;
  const rawKey = incoming.api_key;

  if (baseUrlChanged || proxyHijackRisk) {
    //G 切换上游地址或引入新代理时必须重新显式提交真实新密钥，阻断改地址/改代理窃取原 api_key 攻击。
    if (rawKey === undefined || rawKey.trim().length === 0 || rawKey.trim() === '***') {
      throw new SecurityError('SEC-02', 400, '修改 provider.base_url 或 provider.proxy 时严禁复用原有 api_key');
    }
    if (shouldIncludeProxy) {
      return { base_url: nextBaseUrl, api_key: rawKey.trim(), proxy: nextProxy.value };
    }
    return { base_url: nextBaseUrl, api_key: rawKey.trim() };
  }

  //M base_url 与代理均未引入新劫持面，且新密钥省略或保留掩码 '***' 时，安全复用原 api_key。
  let finalApiKey = existing.api_key;
  if (rawKey !== undefined && rawKey.trim() !== '***') {
    finalApiKey = rawKey.trim();
  }
  if (shouldIncludeProxy) {
    return { base_url: nextBaseUrl, api_key: finalApiKey, proxy: nextProxy.value };
  }
  return { base_url: nextBaseUrl, api_key: finalApiKey };
}

//======================================================================
//M SEC-03：文件检索绝对防目录穿越与符号链接逃逸
//======================================================================

/**
 * 校验候选路径并经 realpath 核验其真实物理位置严格位于工作区根之内。
 * @param workspaceRoot 授权工作区根目录。
 * @param candidatePath 待检索的相对路径。
 * @returns 经 realpath 核验后的安全真实路径。
 */
export function resolveSafeWorkspacePath(workspaceRoot: string, candidatePath: string): string {
  //G 入口静态拦截：空路径、空字节、盘符、单/双反斜杠、UNC、绝对路径、.. 目录穿越段一律拒绝。
  if (candidatePath.length === 0 || candidatePath.includes('\0')) {
    throw new SecurityError('SEC-03', 400, '文件路径不能为空或包含非法空字节');
  }
  const hasDriveOrSlash =
    /^[A-Za-z]:/u.test(candidatePath) || candidatePath.startsWith('\\') || candidatePath.startsWith('/');
  if (hasDriveOrSlash || path.isAbsolute(candidatePath)) {
    throw new SecurityError('SEC-03', 403, `禁止传入绝对路径、反斜杠根路径或盘符：${candidatePath}`);
  }
  const segments = candidatePath.split(/[\\/]/u);
  if (segments.includes('..')) {
    throw new SecurityError('SEC-03', 403, `禁止路径穿越段 \`..\`：${candidatePath}`);
  }

  const realRoot = fs.realpathSync(workspaceRoot);
  const resolved = path.resolve(realRoot, candidatePath);
  if (!fs.existsSync(resolved)) {
    throw new SecurityError('SEC-03', 404, `目标路径不存在：${candidatePath}`);
  }

  //G 真实物理路径逐条 realpath 核验，防止工作区内符号链接指向仓外敏感文件（兼容根目录 `/` 前缀）。
  const realTarget = fs.realpathSync(resolved);
  let rootPrefix = realRoot + path.sep;
  if (realRoot.endsWith(path.sep)) {
    rootPrefix = realRoot;
  }
  const inside = realTarget === realRoot || realTarget.startsWith(rootPrefix);
  if (!inside) {
    throw new SecurityError('SEC-03', 403, `符号链接或真实路径越出工作区边界：${candidatePath}`);
  }
  return realTarget;
}

/**
 * 对只读文件检索命中结果逐条执行工作区边界核验，越界项静默跳过不报错泄露结构。
 * @param workspaceRoot 工作区根目录。
 * @param candidates 命中相对路径列表。
 * @returns 仅保留严格位于工作区内的安全真实路径。
 */
export function filterSafeSearchHits(workspaceRoot: string, candidates: readonly string[]): string[] {
  const safeHits: string[] = [];
  for (const item of candidates) {
    try {
      const verified = resolveSafeWorkspacePath(workspaceRoot, item);
      safeHits.push(verified);
    } catch {
      //G 越界或逃逸条目直接跳过，不向外暴露宿主机目录结构。
    }
  }
  return safeHits;
}

//======================================================================
//M SEC-04：命令白名单防注入与 CWD 锁死仓根
//======================================================================

/**
 * 校验项目自检免审命令：锁死 realpath(cwd) === realpath(repoRoot)，禁元字符与 cd 剥离。
 * @param repoRoot 源码仓根目录。
 * @param cwd 请求执行的工作目录。
 * @param rawCommand 原始命令字符串。
 * @returns 校验通过的白名单命令。
 */
export function validateProjectCheckCommand(repoRoot: string, cwd: string, rawCommand: string): string {
  //G 1. 整条原始命令含换行、$、反引号、%、分号、管道或与号一律入口硬拒。
  if (FORBIDDEN_CMD_CHARS.test(rawCommand)) {
    throw new SecurityError('SEC-04', 400, '命令包含禁止的换行或 Shell 元字符（\\r/\\n/$/`/%/;/|/&）');
  }
  if (FORBIDDEN_CD_PREFIX.test(rawCommand)) {
    throw new SecurityError('SEC-04', 400, '禁止包含 cd 切换目录前缀或链式剥离');
  }

  //G 2. 物理路径锁死：免审自检命令只允许在源码仓根目录本人内执行，防软链接置换 cwd。
  const realRepo = fs.realpathSync(repoRoot);
  const realCwd = fs.realpathSync(cwd);
  if (realCwd !== realRepo) {
    throw new SecurityError('SEC-04', 403, '免审自检命令的 realpath(cwd) 必须严格等于源码仓根目录');
  }

  //G 3. 严格全字符串命中白名单集合，禁止拼装任何追加参数。
  const trimmed = rawCommand.trim();
  if (!ALLOWED_PROJECT_COMMANDS.has(trimmed)) {
    throw new SecurityError('SEC-04', 403, `命令不在项目自检免审白名单内：${trimmed}`);
  }
  return trimmed;
}

//======================================================================
//M SEC-05：外联拉取防 SSRF、端口封禁与媒体体积/MIME 校验
//======================================================================

/** DNS 解析回调签名（默认使用 node:dns/promises，测试可注入离线桩）。 */
export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>;

/**
 * 剥离 IPv6 方括号、区域后缀 `%zone` 与主机名末尾点号，得到标准主机/IP 文本。
 * @param rawHost 原始主机名或 URL.hostname。
 * @returns 清理后的小写主机字符串。
 */
function normalizeHostText(rawHost: string): string {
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
function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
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
function isBlockedIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  //G 封禁 0.0.0.0/8（未指定）、169.254.0.0/16（云元数据/链路本地）、100.64.0.0/10（CGNAT）及 >=224 组播保留段。
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;

  return a >= 224;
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
function parseIpv6Groups(rawIp: string): number[] | undefined {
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
function isBlockedIpv6Groups(groups: readonly number[]): boolean {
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
 * 校验端口是否命中受保护的本机运维端口段（30085~30089 / 30185~30189）。
 * @param portNum 目标端口。
 * @returns 命中禁区返回 true。
 */
function isBlockedOpsPort(portNum: number): boolean {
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
function isLanHostLiteral(rawHost: string): boolean {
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
function buildTrustedLocalOriginSet(rawEndpoints: readonly string[] | undefined): Set<string> {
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
    throw new SecurityError('SEC-05', 400, `非法的外部 URL：${rawUrl}`);
  }

  //G 2. 协议与 URL 结构校验：仅放行 http/https，严禁内嵌账密、片段符 # 及未授权查询串 ?。
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SecurityError('SEC-05', 400, `外联仅允许 http/https 协议，拒绝：${parsed.protocol}`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new SecurityError('SEC-05', 400, '外联 URL 禁止内嵌账号密码（user:pass@）');
  }
  if (rawUrl.includes('#') || parsed.hash.length > 0) {
    throw new SecurityError('SEC-05', 400, '外联 URL 禁止携带片段符 `#`');
  }
  if (options?.allowQuery !== true && (rawUrl.includes('?') || parsed.search.length > 0)) {
    throw new SecurityError('SEC-05', 400, '外联 URL 禁止携带未授权查询串 `?`');
  }

  //G 3. 主机/IP 黑名单校验：封禁云元数据、链路本地、未指定及保留段。
  const host = normalizeHostText(parsed.hostname);
  if (isBlockedOutboundHost(host)) {
    throw new SecurityError('SEC-05', 403, `外联地址命中云元数据、链路本地或未指定地址黑名单：${parsed.hostname}`);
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
    throw new SecurityError('SEC-05', 403, `外联端口命中本机运维保护段（30085~30089 / 30185~30189）：${portNum}`);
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
    throw new SecurityError('SEC-05', 403, `外联目标命中禁止地址：${hostname}`);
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
    throw new SecurityError('SEC-05', 403, `外联域名未能解析到有效 IP：${hostname}`);
  }

  for (const record of records) {
    if (isBlockedOutboundHost(record.address)) {
      throw new SecurityError('SEC-05', 403, `外联域名解析结果命中内网/保留地址黑名单：${hostname} -> ${record.address}`);
    }
  }
}

/**
 * 拦截 3xx 重定向响应，防止外联请求通过 302 跳转访问内网或云元数据地址（SEC-05）。
 * @param response 仅含 status 的 HTTP 响应对象。
 */
export function assertNoOutboundRedirect(response: { readonly status: number }): void {
  if (response.status >= 300 && response.status < 400) {
    throw new SecurityError('SEC-05', 403, `外联请求禁止跟随 3xx 重定向（status=${String(response.status)}）`);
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
    throw new SecurityError('SEC-05', 413, `远端媒体体积超出 32MB 上限：${String(byteLength)} bytes`);
  }

  //G 剥离 `; charset=...` 等参数后再做 MIME 白名单精确匹配，防止夹带可执行类型。
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_MEDIA_MIMES.has(mime)) {
    throw new SecurityError('SEC-05', 415, `远端媒体 MIME 类型不在允许白名单内：${mime}`);
  }
}

//======================================================================
//M SEC-01 / SEC-05 扩展：回环 CSRF 守卫、代理与探活目标校验
//======================================================================

/** 出站代理允许的协议集合（Bun fetch proxy 仅支持 HTTP/HTTPS 代理，SOCKS/PAC 一律拒绝）。 */
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:']);

/** Tauri 壳子内置应用页允许携带的可信 Origin 集合。 */
const TRUSTED_TAURI_ORIGINS = new Set([
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
]);

/** 不触发状态变更的只读 HTTP 方法集合。 */
const SAFE_READONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 判断 IPv4 四段字节是否命中 RFC1918 局域网网段（10/8、172.16/12、192.168/16）。
 * @param octets IPv4 四字节元组。
 * @returns 命中 RFC1918 私网段返回 true。
 */
function isLanIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;

  return a === 192 && b === 168;
}

/**
 * 判断 IPv4 四段字节是否属于禁止经代理出站的本机回环或私网段。
 * @param octets IPv4 四字节元组。
 * @returns 命中非公网 IPv4 返回 true。
 */
function isPrivateOrLocalIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  if (isBlockedIpv4Octets(octets)) return true;
  if (octets[0] === 127) return true;

  return isLanIpv4Octets(octets);
}

/**
 * 判断主机文本是否为本机回环字面量（127.0.0.1 / ::1 / ::ffff:127.0.0.1 / localhost）。
 * @param rawHost URL.hostname 或主机文本。
 * @returns 属于本机回环返回 true。
 */
export function isLoopbackHostLiteral(rawHost: string): boolean {
  const cleanHost = normalizeHostText(rawHost);
  if (cleanHost === 'localhost') return true;
  if (isLocalAddress(cleanHost)) return true;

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
 * 判断目标主机是否属于内网、回环、本地域名或保留地址（禁止经第三方代理转发）。
 * @param rawHost 原始主机名或 IP 字面量。
 * @returns 属于内网或非公网主机返回 true。
 */
function isNonPublicProxiedHost(rawHost: string): boolean {
  const cleanHost = normalizeHostText(rawHost);
  if (isBlockedOutboundHost(cleanHost) || isLoopbackHostLiteral(cleanHost)) return true;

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

  const ipv4 = parseIpv4Octets(cleanHost);
  if (ipv4 !== undefined) return isPrivateOrLocalIpv4Octets(ipv4);

  const ipv6 = parseIpv6Groups(cleanHost);
  if (ipv6 !== undefined) {
    if (isBlockedIpv6Groups(ipv6)) return true;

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
    throw new SecurityError('SEC-05', 400, '非法的代理 URL');
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsedProxy.protocol)) {
    throw new SecurityError('SEC-05', 400, `代理仅允许 http/https，拒绝：${parsedProxy.protocol}`);
  }
  if (parsedProxy.username.length > 0 || parsedProxy.password.length > 0) {
    throw new SecurityError('SEC-05', 400, '代理 URL 禁止内嵌账号密码');
  }

  const hasExtraParts = parsedProxy.pathname !== '/' || parsedProxy.search.length > 0 || parsedProxy.hash.length > 0;
  if (hasExtraParts || rawProxy.includes('?') || rawProxy.includes('#') || parsedProxy.port.length === 0) {
    throw new SecurityError('SEC-05', 400, '代理 URL 只允许 scheme://host:port 且必须显式端口');
  }
  if (!isLoopbackHostLiteral(parsedProxy.hostname)) {
    throw new SecurityError('SEC-05', 403, `代理主机仅允许本机回环：${parsedProxy.hostname}`);
  }

  const portNum = Number(parsedProxy.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new SecurityError('SEC-05', 400, `非法的代理端口：${parsedProxy.port}`);
  }
  if (isBlockedOpsPort(portNum)) {
    throw new SecurityError('SEC-05', 403, `代理端口命中本机运维保护段：${parsedProxy.port}`);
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
  const parsedTarget = validateOutboundUrl(rawUrl, options);
  if (parsedTarget.protocol !== 'https:') {
    throw new SecurityError('SEC-05', 403, '经代理访问的目标 URL 必须使用 https: 协议，严禁明文凭据经代理外传');
  }
  if (isNonPublicProxiedHost(parsedTarget.hostname)) {
    throw new SecurityError('SEC-05', 403, `经代理出站禁止访问回环、私网或内地域名：${parsedTarget.hostname}`);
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
  const parsed = validateOutboundUrl(rawUrl, {
    allowQuery: options?.allowQuery,
    allowTrustedVgr,
    allowLanForTrustedVgr: options?.allowLan,
    trustedLocalServices: options?.trustedLocalServices,
  });
  if (parsed.port.length === 0 && !hasExplicitAuthorityPort(rawUrl)) {
    throw new SecurityError('SEC-05', 400, '探活 URL 必须显式指定端口号（1~65535）');
  }

  const cleanHost = normalizeHostText(parsed.hostname);
  if (isLoopbackHostLiteral(cleanHost)) return parsed;

  if (options?.allowLan === true && isLanHostLiteral(cleanHost)) return parsed;

  const trustedOrigins = buildTrustedLocalOriginSet(options?.trustedLocalServices);
  if (trustedOrigins.has(parsed.origin.toLowerCase()) && isLanHostLiteral(cleanHost)) return parsed;

  throw new SecurityError('SEC-05', 403, `探活目标主机仅允许本机回环地址：${parsed.hostname}`);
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
  const cleanHost = normalizeHostText(input.host);
  if (cleanHost.length === 0 || isBlockedOutboundHost(cleanHost)) {
    throw new SecurityError('SEC-05', 403, `TCP 探活目标主机命中禁止地址：${input.host}`);
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new SecurityError('SEC-05', 400, `TCP 探活端口必须在 1~65535 之间：${String(input.port)}`);
  }

  const isLoopback = isLoopbackHostLiteral(cleanHost);
  const isLan = input.allowLan === true && isLanHostLiteral(cleanHost);
  const isTrustedVgrPort =
    input.allowTrustedVgr !== false && input.port === TRUSTED_VGR_PORT && (isLoopback || isLan);
  if (isBlockedOpsPort(input.port) && !isTrustedVgrPort) {
    throw new SecurityError('SEC-05', 403, `TCP 探活端口命中本机运维保护段：${String(input.port)}`);
  }
  if (isLoopback) return { host: cleanHost, port: input.port };
  if (isLan) return { host: cleanHost, port: input.port };

  throw new SecurityError('SEC-05', 403, `TCP 探活主机仅允许本机回环地址：${input.host}`);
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
    throw new SecurityError('SEC-01', 403, '回环请求缺少合法 Host 请求头');
  }

  const trimmed = rawHost.trim();
  if (/[\s\0,@/?#]/u.test(trimmed)) {
    throw new SecurityError('SEC-01', 403, `非法的 Host 请求头：${trimmed}`);
  }

  let hostName = '';
  let portText: string | undefined;
  if (trimmed.startsWith('[')) {
    const v6Match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(trimmed);
    if (v6Match === null) {
      throw new SecurityError('SEC-01', 403, `非法的 IPv6 Host 请求头：${trimmed}`);
    }
    hostName = v6Match[1].toLowerCase();
    portText = v6Match[2];
  }
  if (!trimmed.startsWith('[')) {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon !== lastColon) {
      throw new SecurityError('SEC-01', 403, `非法的 Host 请求头格式：${trimmed}`);
    }
    if (firstColon >= 0) {
      hostName = trimmed.slice(0, firstColon).toLowerCase();
      portText = trimmed.slice(firstColon + 1);
      if (!/^\d+$/u.test(portText)) {
        throw new SecurityError('SEC-01', 403, `非法的 Host 端口：${trimmed}`);
      }
    }
    if (firstColon < 0) {
      hostName = trimmed.toLowerCase();
    }
  }

  if (!isLoopbackHostLiteral(hostName)) {
    throw new SecurityError('SEC-01', 403, `拒绝非回环 Host 请求头（防 DNS Rebinding）：${trimmed}`);
  }

  let effectivePort = 80;
  if (portText !== undefined) {
    effectivePort = Number(portText);
  }
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    throw new SecurityError('SEC-01', 403, `非法的 Host 端口范围：${trimmed}`);
  }

  const isInjectDefault = allowSyntheticInjectHost && trimmed.toLowerCase() === 'localhost:80';
  if (boundPort > 0 && !isInjectDefault && effectivePort !== boundPort) {
    throw new SecurityError('SEC-01', 403, `Host 端口 ${String(effectivePort)} 与服务监听端口 ${String(boundPort)} 不匹配`);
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
    throw new SecurityError('SEC-01', 403, '拒绝空 Origin 或 null Origin 的回环写请求');
  }

  if (TRUSTED_TAURI_ORIGINS.has(trimmedOrigin.toLowerCase())) return;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(trimmedOrigin);
  } catch {
    throw new SecurityError('SEC-01', 403, `非法的 Origin 请求头：${trimmedOrigin}`);
  }

  if (parsedOrigin.username.length > 0 || parsedOrigin.password.length > 0 || parsedOrigin.protocol !== 'http:') {
    throw new SecurityError('SEC-01', 403, `拒绝跨协议或非受信任 Origin：${trimmedOrigin}`);
  }
  if (!isLoopbackHostLiteral(parsedOrigin.hostname)) {
    throw new SecurityError('SEC-01', 403, `拒绝外域网页发起的回环请求（Origin=${trimmedOrigin}）`);
  }

  let originPort = 80;
  if (parsedOrigin.port.length > 0) {
    originPort = Number(parsedOrigin.port);
  }
  if (boundPort > 0 && originPort !== boundPort) {
    throw new SecurityError('SEC-01', 403, `拒绝跨端口回环 CSRF（Origin=${trimmedOrigin}）`);
  }
  if (boundPort === 0 && !allowSyntheticInjectHost && originPort !== hostPort) {
    throw new SecurityError('SEC-01', 403, `拒绝端口不匹配的回环 Origin（Origin=${trimmedOrigin}）`);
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
      throw new SecurityError('SEC-01', 403, `拒绝跨站回环写请求（Sec-Fetch-Site=${cleanFetchSite}）`);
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
  requireBossAdmin(input.auth);
  if (input.auth.reason !== 'local_loopback') return;

  const cleanUiHeader = (input.uiHeader ?? '').trim();
  if (cleanUiHeader !== '1') {
    throw new SecurityError(
      'SEC-01',
      403,
      '拒绝未携带显式管理员令牌且缺少桌面 UI 交互头（X-JimuBots-UI）的本机回环审批请求（防子进程自审批）',
    );
  }

  if (input.fetchSiteHeader !== undefined) {
    const cleanFetchSite = input.fetchSiteHeader.trim().toLowerCase();
    if (cleanFetchSite.length > 0 && cleanFetchSite !== 'same-origin' && cleanFetchSite !== 'none') {
      throw new SecurityError('SEC-01', 403, `拒绝跨站审批决议请求（Sec-Fetch-Site=${cleanFetchSite}）`);
    }
  }

  let effectiveOrigin = input.originHeader;
  if (effectiveOrigin === undefined || effectiveOrigin.trim().length === 0) {
    effectiveOrigin = extractOriginFromReferer(input.refererHeader);
  }
  if (effectiveOrigin === undefined || effectiveOrigin.trim().length === 0) {
    throw new SecurityError(
      'SEC-01',
      403,
      '拒绝无显式管理员令牌且无同源 Origin/Referer 的本机回环审批请求（防子进程自审批）',
    );
  }

  const allowInjectHost = input.allowSyntheticInjectHost === true;
  const hostPort = assertLoopbackHostHeader(input.hostHeader, input.boundPort, allowInjectHost);
  assertTrustedOriginHeader(effectiveOrigin, input.boundPort, hostPort, allowInjectHost);
}

//======================================================================
//M 知识库反向代理网关鉴权断言（HMAC-SHA256 防伪造与回环提权闭环）
//======================================================================

/** 标记请求经由主服务知识库代理网关转发的防伪造头名称。 */
export const KNOWLEDGE_GATEWAY_PROXIED_HEADER = 'x-jimu-proxied';

/** 承载 base64url 编码 JSON 鉴权断言载荷的网关头名称。 */
export const KNOWLEDGE_GATEWAY_AUTH_HEADER = 'x-jimu-gateway-auth';

/** 承载 HMAC-SHA256 十六进制签名的网关头名称。 */
export const KNOWLEDGE_GATEWAY_SIG_HEADER = 'x-jimu-gateway-sig';

/** 知识库网关鉴权断言允许的最大时钟偏移窗口（60 秒）。 */
export const KNOWLEDGE_GATEWAY_MAX_SKEW_MS = 60_000;

/** 仅限本机回环且服务端未配置主令牌时使用的固定域隔离签名密钥前缀。 */
const KNOWLEDGE_GATEWAY_HMAC_DOMAIN = 'jimu-kb-gateway-v1:';

/** 本机回环空令牌兜底域标签（绝不允许用于非回环远端来源）。 */
const KNOWLEDGE_GATEWAY_LOCAL_EMPTY_KEY = 'jimu-kb-gateway-v1:loopback-empty-token';

/** 网关鉴权断言允许还原的非匿名角色集合。 */
const GATEWAY_ALLOWED_ROLES = new Set<AuthRole>(['boss_admin', 'member', 'guest', 'worker_relay']);

/** 主服务向知识库上游传递的签名鉴权断言载荷结构。 */
export interface KnowledgeGatewayAuthPayload {
  readonly role: Exclude<AuthRole, 'anonymous'>;     /** 真实鉴权角色 */
  readonly userId?: string;                          /** 可选登录账号 ID */
  readonly allowedWorkspaces?: readonly string[];    /** 可选工作区白名单 */
  readonly allowedTags?: readonly string[];          /** 可选标签白名单 */
  readonly ts: number;                               /** 签发毫秒时间戳 */
}

/** 签发知识库网关鉴权断言头入参（遵循 `#783`）。 */
export interface SignKnowledgeGatewayAuthInput {
  readonly auth: AuthContext;        /** 主服务已核验的请求鉴权上下文 */
  readonly serverToken: string;      /** 服务端共享主令牌（未配置时为空串） */
  readonly nowMs?: number;           /** 可选签发时间戳（默认 Date.now()） */
}

/** 签发后的知识库网关请求头集合。 */
export interface SignedKnowledgeGatewayHeaders {
  readonly proxied: '1';           /** 固定代理网关标记 */
  readonly gatewayAuth: string;    /** base64url JSON 断言载荷 */
  readonly gatewaySig: string;     /** HMAC-SHA256 十六进制签名 */
}

/** 验签知识库网关鉴权断言入参（遵循 `#783`）。 */
export interface VerifyKnowledgeGatewayAuthInput {
  readonly proxiedHeader: string | undefined;        /** x-jimu-proxied 请求头 */
  readonly gatewayAuthHeader: string | undefined;    /** x-jimu-gateway-auth 请求头 */
  readonly gatewaySigHeader: string | undefined;     /** x-jimu-gateway-sig 请求头 */
  readonly serverToken: string;                      /** 知识库服务端配置的主令牌 */
  readonly isLocalOrigin: boolean;                   /** 上游套接字是否源自本机回环 */
  readonly nowMs?: number;                           /** 可选当前时间戳（默认 Date.now()） */
}

/** 验签知识库网关断言判定结果。 */
export type VerifyKnowledgeGatewayOutcome =
  | {
    readonly ok: true;                                 /** 验签通过标志 */
    readonly payload: KnowledgeGatewayAuthPayload;     /** 还原后的不可篡改鉴权载荷 */
  }
  | {
    readonly ok: false;                                /** 验签失败标志 */
    readonly reason: string;                           /** 结构化失败原因编码 */
  };

/**
 * 计算知识库网关断言载荷的 HMAC-SHA256 十六进制签名。
 * @param encodedPayload base64url 编码的 JSON 断言文本。
 * @param serverToken 共享服务端主令牌（空串时使用本机回环专用域密钥）。
 * @returns 64 位小写十六进制 HMAC-SHA256 摘要。
 */
function computeKnowledgeGatewayHmac(encodedPayload: string, serverToken: string): string {
  const cleanToken = serverToken.trim();
  let hmacKey = KNOWLEDGE_GATEWAY_LOCAL_EMPTY_KEY;
  if (cleanToken.length > 0) {
    hmacKey = `${KNOWLEDGE_GATEWAY_HMAC_DOMAIN}${cleanToken}`;
  }
  return crypto.createHmac('sha256', hmacKey).update(encodedPayload, 'utf8').digest('hex');
}

/**
 * 归一化可选字符串数组字段（剔除非字符串元素，非数组返回 undefined）。
 * @param rawList 未知输入值。
 * @returns 规范化字符串数组或 undefined。
 */
function parseOptionalGatewayStringList(rawList: unknown): readonly string[] | undefined {
  if (rawList === undefined) return undefined;
  if (!Array.isArray(rawList)) return undefined;

  const cleaned: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') return undefined;

    cleaned.push(entry);
  }
  return cleaned;
}

/**
 * 由主服务在代理转发知识库请求前签发防伪造网关鉴权断言头。
 * @param input 主服务鉴权上下文、共享令牌与可选时间戳。
 * @returns 待写入转发请求头的网关断言与 HMAC 签名。
 */
export function signKnowledgeGatewayAuth(input: SignKnowledgeGatewayAuthInput): SignedKnowledgeGatewayHeaders {
  let payloadRole: Exclude<AuthRole, 'anonymous'> = 'guest';
  if (input.auth.role !== 'anonymous') {
    payloadRole = input.auth.role;
  }
  const payload: KnowledgeGatewayAuthPayload = {
    role: payloadRole,                                   /** 代理侧已核验的真实角色 */
    ...(input.auth.userId !== undefined && { userId: input.auth.userId }),
    ...(input.auth.allowedWorkspaces !== undefined && { allowedWorkspaces: [...input.auth.allowedWorkspaces] }),
    ...(input.auth.allowedTags !== undefined && { allowedTags: [...input.auth.allowedTags] }),
    ts: input.nowMs ?? Date.now(),                       /** 签发时间戳 */
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signatureHex = computeKnowledgeGatewayHmac(encodedPayload, input.serverToken);
  return {
    proxied: '1',                   /** 代理转发标记 */
    gatewayAuth: encodedPayload,    /** 编码后的断言载荷 */
    gatewaySig: signatureHex,       /** HMAC-SHA256 十六进制签名 */
  };
}

/**
 * 在知识库服务端严格校验主服务代理网关鉴权断言（恒定时间 HMAC 比对 + 60s 时钟偏移窗口）。
 * @param input 网关请求头、共享令牌、回环标记与可选当前时间戳。
 * @returns 验签通过返回还原载荷，否则返回明确失败原因。
 */
export function verifyKnowledgeGatewayAuth(input: VerifyKnowledgeGatewayAuthInput): VerifyKnowledgeGatewayOutcome {
  if ((input.proxiedHeader ?? '').trim() !== '1') {
    return { ok: false, reason: 'invalid_gateway_marker' };
  }

  const encodedPayload = (input.gatewayAuthHeader ?? '').trim();
  const providedSig = (input.gatewaySigHeader ?? '').trim();
  if (encodedPayload.length === 0 || providedSig.length === 0) {
    return { ok: false, reason: 'missing_gateway_signature' };
  }

  const cleanToken = input.serverToken.trim();
  //G 非本机回环来源且未配置共享令牌时，绝不接受空令牌兜底密钥签名。
  if (cleanToken.length === 0 && !input.isLocalOrigin) {
    return { ok: false, reason: 'gateway_token_unset' };
  }

  const expectedSig = computeKnowledgeGatewayHmac(encodedPayload, cleanToken);
  if (!constantTimeEqual(providedSig, expectedSig)) {
    return { ok: false, reason: 'invalid_gateway_signature' };
  }

  let parsedRaw: unknown;
  try {
    const decodedJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    parsedRaw = JSON.parse(decodedJson);
  } catch {
    return { ok: false, reason: 'malformed_gateway_payload' };
  }

  if (typeof parsedRaw !== 'object' || parsedRaw === null || Array.isArray(parsedRaw)) {
    return { ok: false, reason: 'malformed_gateway_payload' };
  }

  const rawRec = parsedRaw as Record<string, unknown>;
  const rawRole = rawRec.role;
  if (typeof rawRole !== 'string' || !GATEWAY_ALLOWED_ROLES.has(rawRole as AuthRole)) {
    return { ok: false, reason: 'invalid_gateway_role' };
  }

  const rawTs = rawRec.ts;
  if (typeof rawTs !== 'number' || !Number.isFinite(rawTs)) {
    return { ok: false, reason: 'invalid_gateway_timestamp' };
  }

  const nowTs = input.nowMs ?? Date.now();
  if (Math.abs(nowTs - rawTs) > KNOWLEDGE_GATEWAY_MAX_SKEW_MS) {
    return { ok: false, reason: 'expired_gateway_auth' };
  }

  let userId: string | undefined;
  if (rawRec.userId !== undefined) {
    if (typeof rawRec.userId !== 'string') return { ok: false, reason: 'invalid_gateway_userid' };

    userId = rawRec.userId;
  }

  let allowedWorkspaces: readonly string[] | undefined;
  if (rawRec.allowedWorkspaces !== undefined) {
    allowedWorkspaces = parseOptionalGatewayStringList(rawRec.allowedWorkspaces);
    if (allowedWorkspaces === undefined) return { ok: false, reason: 'invalid_gateway_workspaces' };
  }

  let allowedTags: readonly string[] | undefined;
  if (rawRec.allowedTags !== undefined) {
    allowedTags = parseOptionalGatewayStringList(rawRec.allowedTags);
    if (allowedTags === undefined) return { ok: false, reason: 'invalid_gateway_tags' };
  }

  return {
    ok: true,
    payload: {
      role: rawRole as Exclude<AuthRole, 'anonymous'>,
      ...(userId !== undefined && { userId }),
      ...(allowedWorkspaces !== undefined && { allowedWorkspaces }),
      ...(allowedTags !== undefined && { allowedTags }),
      ts: rawTs,
    },
  };
}
