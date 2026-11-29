/**
 * 工作台服务端 P0 安全防线：
 * 复现 JimuBots SEC-01（本机免令牌 / 远端 Bearer 恒定时间强校验）与 SEC-03（目录防穿越）。
 */
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import type * as types from './Types.ts';

/** 标准化 HTTP 业务与安全异常。 */
export class WorkbenchHttpError extends Error {
  readonly statusCode: number;    /** 对应的 HTTP 响应状态码 */
  readonly code: string;          /** 结构化错误编码 */

  /**
   * 构造带 HTTP 状态码和错误编码的工作台异常。
   * @param statusCode HTTP 状态码。
   * @param code 结构化错误编码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'WorkbenchHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 占坑防撞锁冲突异常（HTTP 409）。 */
export class LockConflictError extends WorkbenchHttpError {
  readonly conflicts: types.LockConflictDetail[];    /** 冲突标签与持有者明细列表 */

  /**
   * 构造带冲突明细的 409 占坑互斥锁异常。
   * @param message 给调用方展示的冲突摘要。
   * @param conflicts 冲突锁明细列表。
   */
  constructor(message: string, conflicts: types.LockConflictDetail[]) {
    super(409, 'LOCK_CONFLICT', message);
    this.name = 'LockConflictError';
    this.conflicts = conflicts;
  }
}

/** 请求鉴权上下文。 */
export interface AuthContext {
  readonly verified: boolean;    /** 是否已通过本机回环或远端令牌校验 */
  readonly isLocal: boolean;     /** 请求是否源自本机回环地址 */
  readonly reason: string;       /** 鉴权判定原因编码 */
}

/** 请求鉴权输入参数。 */
export interface RequestAuthInput {
  readonly remoteAddress: string | undefined;    /** 套接字真实远端 IP */
  readonly authHeader: string | undefined;       /** Authorization 请求头原文 */
  readonly tokenHeader: string | undefined;      /** 自定义令牌请求头原文 */
  readonly configuredToken: string;              /** 服务端配置的固定鉴权令牌 */
}

/**
 * 判断远端套接字地址是否为本机回环地址。
 * @param remoteAddress 套接字远端 IP。
 * @returns 本机回环返回 true。
 */
export function isLocalAddress(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false;

  const trimmedIp = remoteAddress.trim();
  if (trimmedIp === '127.0.0.1' || trimmedIp === '::1' || trimmedIp === '::ffff:127.0.0.1') {
    return true;
  }

  return false;
}

/**
 * 恒定时间比对两个令牌字符串，防止时序侧信道泄露。
 * @param actualToken 客户端传入令牌。
 * @param expectedToken 服务端配置令牌。
 * @returns 字节完全一致返回 true。
 */
function constantTimeEqual(actualToken: string, expectedToken: string): boolean {
  const actualBuf = Buffer.from(actualToken, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * 从请求头提取令牌（优先 Authorization Bearer，其次 x-workbench-token / x-jimu-token）。
 * @param authHeader Authorization 请求头。
 * @param tokenHeader 自定义令牌请求头。
 * @returns 提取出的令牌文本，缺失则返回空字符串。
 */
function extractBearerToken(authHeader: string | undefined, tokenHeader: string | undefined): string {
  if (authHeader !== undefined && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  if (tokenHeader !== undefined) return tokenHeader.trim();

  return '';
}

/**
 * 核验请求鉴权状态：本机回环免令牌，远端请求必须携带匹配的固定令牌。
 * @param authInput 套接字远端地址、请求头与服务端令牌。
 * @returns 鉴权判定结果。
 */
export function verifyRequestAuth(authInput: RequestAuthInput): AuthContext {
  if (isLocalAddress(authInput.remoteAddress)) {
    return {
      verified: true,             /** 本机回环免令牌通过核验 */
      isLocal: true,              /** 来源属于本机回环地址 */
      reason: 'local_loopback',   /** 本机回环放行原因 */
    };
  }

  const expectedToken = authInput.configuredToken.trim();
  //G 远端请求时若服务端未配置固定令牌，默认拒绝访问以防裸奔。
  if (expectedToken.length === 0) {
    return {
      verified: false,                /** 未配置远端令牌，拒绝核验 */
      isLocal: false,                 /** 来源属于非本机远端地址 */
      reason: 'remote_token_unset',   /** 拒绝原因：服务端未配置令牌 */
    };
  }

  const providedToken = extractBearerToken(authInput.authHeader, authInput.tokenHeader);
  if (providedToken.length === 0 || !constantTimeEqual(providedToken, expectedToken)) {
    return {
      verified: false,           /** 令牌缺失或恒定时间比对失败 */
      isLocal: false,            /** 来源属于非本机远端地址 */
      reason: 'invalid_token',   /** 拒绝原因：令牌无效 */
    };
  }

  return {
    verified: true,             /** 远端固定令牌校验通过 */
    isLocal: false,             /** 来源属于非本机远端地址 */
    reason: 'token_verified',   /** 放行原因：远端令牌匹配 */
  };
}

/**
 * 强制要求请求已通过身份核验（SEC-01）。
 * @param authContext 鉴权上下文。
 */
export function requireVerified(authContext: AuthContext): void {
  if (!authContext.verified) {
    throw new WorkbenchHttpError(401, 'SEC-01', `未通过身份核验，拒绝访问（${authContext.reason}）`);
  }
}

/**
 * 强制要求请求来自本机回环并已核验（用于读盘路径等本机专用能力）。
 * @param authContext 鉴权上下文。
 */
export function requireLocalVerified(authContext: AuthContext): void {
  requireVerified(authContext);
  if (!authContext.isLocal) {
    throw new WorkbenchHttpError(403, 'SEC-03', '该本地文件导入接口仅限本机回环调用');
  }
}

/**
 * 校验数据目录输入，拒绝空串及目录穿越段 `..`（SEC-03）。
 * @param rawDataDir 原始 `--data` 参数。
 * @returns 去空白后的安全目录字符串。
 */
export function checkSafeDataDir(rawDataDir: string): string {
  const trimmedDir = rawDataDir.trim();
  if (trimmedDir.length === 0) {
    throw new WorkbenchHttpError(400, 'SEC-03', '数据目录 --data 不能为空');
  }

  const pathSegments = trimmedDir.split(/[\\/]+/u);
  if (pathSegments.includes('..')) {
    throw new WorkbenchHttpError(400, 'SEC-03', `数据目录禁止包含穿越段 \`..\`：${trimmedDir}`);
  }

  return trimmedDir;
}

/**
 * 安全解析静态资源文件路径，确保解析结果严格落在目标静态根目录下（SEC-03）。
 * @param staticRoot 静态产物根目录绝对路径。
 * @param requestPath 请求相对路径。
 * @returns 合法绝对路径，越界则返回 undefined。
 */
export function resolveSafeStaticPath(staticRoot: string, requestPath: string): string | undefined {
  const cleanRel = requestPath.replace(/^\/+/u, '');
  if (cleanRel.length === 0 || cleanRel.includes('\0')) return undefined;

  const resolvedRoot = path.resolve(staticRoot);
  const resolvedTarget = path.resolve(resolvedRoot, cleanRel);
  if (resolvedTarget === resolvedRoot) return undefined;
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) return undefined;

  return resolvedTarget;
}

/** 识别任务操作者的主体类型（human 人类用户 / bot AI 执行器）。 */
export type WorkbenchTaskActor = 'human' | 'bot';

/** 判定为 AI / bot 执行器的标识关键字集合。 */
const BOT_ACTOR_MARKERS = new Set(['bot', 'ai', 'agent', 'patrol']);

/** 识别执行器身份的 HTTP 请求头候选列表（全小写）。 */
const EXECUTOR_HEADER_NAMES: readonly string[] = [
  'x-executor',
  'x-task-executor',
  'x-actor',
  'x-task-actor',
  'x-jimu-executor',
  'x-jimu-actor',
  'x-workbench-executor',
  'x-workbench-actor',
];

/**
 * 读取 HTTP 头单值字符串并转小写去空白。
 * @param rawHeader 请求头原始值。
 * @returns 归一化字符串或空串。
 */
function normalizeHeaderMarker(rawHeader: string | string[] | undefined): string {
  if (typeof rawHeader === 'string') return rawHeader.trim().toLowerCase();

  if (Array.isArray(rawHeader) && typeof rawHeader[0] === 'string') {
    return rawHeader[0].trim().toLowerCase();
  }

  return '';
}

/**
 * 从 HTTP 请求头或请求体识别调用主体是否为 AI / bot 执行器（用于 humanOnly 403 硬守卫）。
 * 只要任一执行器请求头或请求体 actor 声明为 bot/ai/agent/patrol，即判定为 bot。
 * @param input 请求头集合与可选请求体 actor 字段。
 * @returns 调用主体类型（human 或 bot）。
 */
export function resolveRequestActor(input: {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;    /** HTTP 请求头映射 */
  readonly bodyActor?: unknown;                                               /** 可选请求体 actor/executor 字段 */
}): WorkbenchTaskActor {
  for (const headerName of EXECUTOR_HEADER_NAMES) {
    const marker = normalizeHeaderMarker(input.headers[headerName]);
    if (marker.length > 0 && BOT_ACTOR_MARKERS.has(marker)) return 'bot';
  }

  if (typeof input.bodyActor === 'string') {
    const bodyMarker = input.bodyActor.trim().toLowerCase();
    if (BOT_ACTOR_MARKERS.has(bodyMarker)) return 'bot';
  }

  return 'human';
}

/**
 * 判断主机名是否属于本机回环地址。
 * @param rawHost URL hostname。
 * @returns 本机回环地址返回 true。
 */
export function isLoopbackHostname(rawHost: string): boolean {
  const cleanHost = rawHost.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (cleanHost === '127.0.0.1' || cleanHost === 'localhost' || cleanHost === '::1') return true;

  return cleanHost === '::ffff:127.0.0.1';
}

/**
 * 判断主库地址是否命中云元数据、链路本地或未指定危险地址段（SEC-05）。
 * @param rawHost URL hostname。
 * @returns 命中黑名单返回 true。
 */
function isBlockedMainApiHost(rawHost: string): boolean {
  const cleanHost = rawHost.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (cleanHost.length === 0) return true;
  if (cleanHost === 'metadata.google.internal' || cleanHost === 'metadata.goog') return true;
  if (cleanHost === '0.0.0.0' || cleanHost === '::') return true;
  if (cleanHost.startsWith('169.254.')) return true;

  if (cleanHost.startsWith('fe80:') || cleanHost.startsWith('fc00:') || cleanHost.startsWith('fd00:')) {
    return true;
  }

  return false;
}

/**
 * 校验并规范化 JimuBots 主服务 `/api/tasks` 接口地址（放行本机 127.0.0.1:30186 与测试回环端口，拦截 SEC-05 禁区）。
 * @param rawUrl 环境变量 `JIMUBOTS_MAIN_API` 或默认主服务地址。
 * @returns 规范化后的 `.../api/tasks` 完整 URL。
 */
export function resolveSafeMainApiTasksUrl(rawUrl: string): string {
  const trimmedUrl = rawUrl.trim();
  if (trimmedUrl.length === 0) {
    throw new WorkbenchHttpError(400, 'SEC-05', 'JIMUBOTS_MAIN_API 不能为空');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    throw new WorkbenchHttpError(400, 'SEC-05', `非法的主服务地址：${trimmedUrl}`);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new WorkbenchHttpError(400, 'SEC-05', `主服务地址仅允许 http/https 协议：${parsedUrl.protocol}`);
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw new WorkbenchHttpError(400, 'SEC-05', '主服务地址禁止内嵌账号密码');
  }
  if (parsedUrl.hash.length > 0 || parsedUrl.search.length > 0) {
    throw new WorkbenchHttpError(400, 'SEC-05', '主服务基础地址禁止包含 # 或 ? 参数');
  }
  if (isBlockedMainApiHost(parsedUrl.hostname)) {
    throw new WorkbenchHttpError(403, 'SEC-05', `主服务地址命中禁止访问的元数据或保留地址段：${parsedUrl.hostname}`);
  }

  let cleanPath = parsedUrl.pathname.replace(/\/+$/u, '');
  if (cleanPath === '') {
    cleanPath = '/api/tasks';
  }
  if (!cleanPath.endsWith('/api/tasks')) {
    cleanPath = `${cleanPath}/api/tasks`;
  }

  return `${parsedUrl.protocol}//${parsedUrl.host}${cleanPath}`;
}
