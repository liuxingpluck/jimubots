/**
 * 多账号认证与会话隔离插件（Cordis Service: auth）：
 * 提供 Node 原生 scrypt 密码哈希、滑动窗口防暴力破解登录限流、高熵随机会话令牌（仅落 SHA-256 摘要）、
 * 可插拔 JimuHttpServer 同步会话解析器注入及 7 组标准 REST 账号管理接口。
 */
import * as crypto from 'node:crypto';
import * as util from 'node:util';
import * as cordis from 'cordis';
import type { FastifyReply } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { DbSession } from '../../types/Db.ts';
import type { PluginContract } from '../Contract.ts';
import * as schema from './Schema.ts';
import type { AuthSessionRow, UserRole, UserRow, UserStatus } from './Schema.ts';

export {
  AUTH_LATEST_DDL,
  AUTH_SCHEMA_COMPONENT,
  AUTH_SCHEMA_VERSION,
  USER_ROLES,
  USER_STATUSES,
  authSessions,
  authSessionsMysql,
  authSessionsTable,
  users,
  usersMysql,
  usersTable,
} from './Schema.ts';
export type { AuthSessionRow, UserRole, UserRow, UserStatus } from './Schema.ts';

/** 插件唯一标识名称。 */
export const name = 'auth';

/** 插件语义化版本号。 */
export const version = '0.8.4';

/** Cordis 前置依赖注入声明（依赖 db 持久化底座）。 */
export const inject = ['db'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L1',
    summary: '多账号 scrypt 认证、令牌会话隔离、防暴破限流与用户管理 REST 插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: [],
    coreServices: [],
  },
  reads: {
    configKeys: [],
    envVars: [],
    tables: ['users', 'auth_sessions', 'schema_version'],
    events: ['http/register'],
  },
  writes: {
    tables: ['users', 'auth_sessions'],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: ['auth'],
  },
  exits: {
    routes: [
      'POST /api/auth/login',
      'POST /api/auth/logout',
      'GET /api/auth/me',
      'POST /api/auth/change-password',
      'GET /api/auth/preferences',
      'PATCH /api/auth/preferences',
      'GET /api/users',
      'POST /api/users',
      'PATCH /api/users/:id',
      'DELETE /api/users/:id',
    ],
    tools: [],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 auth.dispose() 撤销会话令牌解析器并清空内存缓存与限流表；Fastify 路由需重启生效。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    auth: AuthService;  /** 多账号认证、会话解析与用户管理服务 */
  }
}

/** scrypt 密钥派生参数 N（CPU/内存开销系数）。 */
const SCRYPT_N = 16384;

/** scrypt 密钥派生参数 r（块大小）。 */
const SCRYPT_R = 8;

/** scrypt 密钥派生参数 p（并行度）。 */
const SCRYPT_P = 1;

/** scrypt 派生密钥字节长度。 */
const SCRYPT_KEYLEN = 64;

/** scrypt 随机盐字节长度。 */
const SCRYPT_SALT_BYTES = 16;

/** 允许解析校验的最大 scrypt N 参数（防止篡改哈希导致拒绝服务）。 */
const MAX_VERIFY_SCRYPT_N = 131072;

/** 密码最小长度（允许 9 位短密码，下限 6 位）。 */
const MIN_PASSWORD_LENGTH = 6;

/** 密码最大长度上限。 */
const MAX_PASSWORD_LENGTH = 128;

/** 登录与密码核验场景允许的最大明文密码长度上限（防 MB 级超长口令触发 scrypt CPU DoS）。 */
export const MAX_VERIFY_PASSWORD_LENGTH = 1024;

/** 展示名称最大长度上限。 */
const MAX_DISPLAY_NAME_LENGTH = 128;

/** 授权工作区数组最大条数上限。 */
const MAX_ALLOWED_WORKSPACES = 200;

/** 单账号 CTList 授权可见根任务 ID 数组最大条数上限。 */
const MAX_CTLIST_ALLOWED_ROOT_IDS = 100;

/** 单条 CTList 根任务 ID 最大字符长度上限。 */
const MAX_CTLIST_ROOT_ID_LENGTH = 64;

/** User-Agent 落库截断长度上限。 */
const MAX_USER_AGENT_LENGTH = 512;

/** 单用户偏好序列化后的最大字节上限（256KB，防滥用撑爆 meta_json）。 */
const MAX_PREFERENCES_BYTES = 256 * 1024;

/** 用户偏好对象递归清洗最大层级深度上限。 */
const MAX_PREFERENCES_DEPTH = 32;

/** 合法用户名格式正则（2~32 位字母/数字/点/下划线/短横线）。 */
const VALID_USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/u;

/** 十六进制偶数长度文本正则。 */
const HEX_EVEN_RE = /^(?:[0-9a-f]{2})+$/iu;

/** 账号会话令牌固定前缀。 */
const SESSION_TOKEN_PREFIX = 'jbs_';

/** 会话随机熵字节数（32 字节 = 256 bit）。 */
const SESSION_TOKEN_RANDOM_BYTES = 32;

/** 账号会话默认有效期（30 天毫秒数）。 */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 登录失败计数滑动窗口（15 分钟毫秒数）。 */
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/** 窗口内连续失败锁定阈值（达到 5 次后锁定）。 */
const LOGIN_MAX_FAILURES = 5;

/** 触发防暴力破解后的锁定时长（5 分钟毫秒数）。 */
const LOGIN_LOCK_MS = 5 * 60 * 1000;

/** 内存限流表触发清理的最大键数上限。 */
const MAX_RATE_LIMIT_KEYS = 10_000;

/** 会话 last_used_at 异步落库节流间隔（60 秒）。 */
const LAST_USED_TOUCH_INTERVAL_MS = 60 * 1000;

/** 允许的账号角色集合。 */
const VALID_USER_ROLE_SET = new Set<string>(schema.USER_ROLES);

/** 允许的账号状态集合。 */
const VALID_USER_STATUS_SET = new Set<string>(schema.USER_STATUSES);

/** 业务鉴权与账号管理标准异常（携带精确 HTTP 状态码、错误码与可选扩展载荷）。 */
export class AuthError extends Error {
  readonly statusCode: number;                           /** 映射的 HTTP 响应状态码 */
  readonly code: string;                                 /** 机器可读业务错误码 */
  readonly extra?: Readonly<Record<string, unknown>>;    /** 可选响应扩展字段（如 retryAfterSec） */

  /**
   * 构造业务鉴权异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 业务错误码。
   * @param message 中文错误说明。
   * @param extra 可选附加字段。
   */
  constructor(statusCode: number, code: string, message: string, extra?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'AuthError';
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

/** 对外公开的用户资料快照（严格剥离 passwordScrypt 哈希）。 */
export interface PublicUser {
  readonly id: string;                              /** 账号主键 ID */
  readonly username: string;                        /** 归一化登录用户名 */
  readonly displayName: string;                     /** 界面展示名称 */
  readonly role: UserRole;                          /** 账号角色（boss_admin / member / guest） */
  readonly status: UserStatus;                      /** 账号状态（active / disabled） */
  readonly allowedWorkspaces: readonly string[];    /** 授权工作区白名单 */
  readonly meta: Record<string, unknown>;           /** 扩展元数据对象 */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly updatedAt: number;                       /** 最近更新毫秒时间戳 */
}

/** 本机回环或固定令牌访问 /api/auth/me 时返回的合成身份视图。 */
export interface SyntheticAuthUser {
  readonly id: string;                              /** 合成账号空 ID */
  readonly username: string;                        /** 合成账号标识名（local-admin / token-admin） */
  readonly displayName: string;                     /** 合成账号中文显示名 */
  readonly role: security.AuthRole;                 /** 当前鉴权角色 */
  readonly status: UserStatus;                      /** 固定为 active */
  readonly allowedWorkspaces: readonly string[];    /** 默认空工作区限制列表 */
}

/** 创建账号单对象入参（遵循 `#783`）。 */
export interface CreateUserInput {
  readonly username: string;                            /** 必填登录用户名（2~32 位，归一化小写） */
  readonly password: string;                            /** 必填明文密码（6~128 位） */
  readonly displayName?: string;                        /** 可选界面展示名称（默认同用户名） */
  readonly role?: UserRole;                             /** 可选账号角色（默认 member） */
  readonly allowedWorkspaces?: readonly string[];       /** 可选授权工作区白名单 */
  readonly ctlistAllowedRootIds?: readonly string[];    /** 可选 CTList 授权可见根任务 ID 白名单 */
  readonly meta?: Record<string, unknown>;              /** 可选扩展元数据对象 */
}

/** 更新账号单对象入参（遵循 `#783`）。 */
export interface UpdateUserInput {
  readonly id: string;                                  /** 目标账号主键 ID */
  readonly displayName?: string;                        /** 可选新展示名称 */
  readonly role?: UserRole;                             /** 可选新账号角色 */
  readonly status?: UserStatus;                         /** 可选新账号状态（active / disabled） */
  readonly allowedWorkspaces?: readonly string[];       /** 可选新授权工作区白名单 */
  readonly ctlistAllowedRootIds?: readonly string[];    /** 可选新 CTList 授权可见根任务 ID 白名单 */
  readonly password?: string;                           /** 可选管理员重置的新明文密码 */
  readonly meta?: Record<string, unknown>;              /** 可选新扩展元数据对象 */
  readonly preserveTokenHash?: string;                  /** 重置密码时可选保留的当前会话哈希 */
}

/** 删除账号单对象入参（遵循 `#783`）。 */
export interface DeleteUserInput {
  readonly id: string;  /** 目标账号主键 ID */
}

/** 账号登录单对象入参（遵循 `#783`）。 */
export interface LoginInput {
  readonly username: string;      /** 登录用户名 */
  readonly password: string;      /** 明文密码 */
  readonly clientIp?: string;     /** 客户端 IP（用于防暴力破解限流） */
  readonly userAgent?: string;    /** 客户端 User-Agent 描述 */
}

/** 账号登录成功响应体。 */
export interface LoginResult {
  readonly token: string;        /** 新签发的高熵会话令牌（jbs_ 前缀） */
  readonly expiresAt: number;    /** 会话过期毫秒时间戳 */
  readonly user: PublicUser;     /** 剥离密码哈希后的公开用户信息 */
}

/** 账号退出登录单对象入参（遵循 `#783`）。 */
export interface LogoutInput {
  readonly rawToken: string;  /** 请求头携带的原始会话令牌 */
}

/** 修改当前账号密码单对象入参（遵循 `#783`）。 */
export interface ChangePasswordInput {
  readonly userId: string;              /** 当前已登录账号主键 ID */
  readonly oldPassword: string;         /** 当前原密码明文 */
  readonly newPassword: string;         /** 目标新密码明文（6~128 位） */
  readonly currentTokenHash: string;    /** 当前会话令牌 SHA-256 摘要（改密后保留） */
}

/** 读取用户偏好单对象入参（遵循 `#783`）。 */
export interface GetPreferencesInput {
  readonly auth: security.AuthContext;  /** 已核验请求鉴权上下文 */
}

/** 增量更新用户偏好单对象入参（遵循 `#783`）。 */
export interface PatchPreferencesInput {
  readonly auth: security.AuthContext;              /** 已核验请求鉴权上下文 */
  readonly preferences: Record<string, unknown>;    /** 待增量合并的用户偏好键值对象 */
}

/** 用户跨端偏好读取或更新响应快照。 */
export interface UserPreferencesResult {
  readonly persisted: boolean;                      /** 是否已持久化绑定真实账号 */
  readonly username: string;                        /** 偏好宿主账号用户名（空库未落库时为空字符串） */
  readonly preferences: Record<string, unknown>;    /** 过滤原型污染键后的用户偏好纯对象 */
}

/** 登录防暴力破解滑动窗口状态条目。 */
interface LoginRateLimitState {
  failTimestamps: number[];    /** 15 分钟窗口内登录失败毫秒时间戳队列 */
  lockedUntil: number;         /** 锁定截止毫秒时间戳（0 表示未锁定） */
}

//======================================================================
//M 密码哈希、令牌摘要与公开用户转换纯工具函数
//======================================================================

/** Node 原生异步 crypto.scrypt 派生函数（避免密码计算阻塞主事件循环）。 */
const scryptAsync = util.promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

/** 校验解析后的 scrypt 存储哈希结构。 */
interface ParsedScryptHash {
  readonly costN: number;            /** scrypt 参数 N */
  readonly blockSizeR: number;       /** scrypt 参数 r */
  readonly parallelP: number;        /** scrypt 参数 p */
  readonly saltBytes: Buffer;        /** 解码后的随机盐字节 */
  readonly expectedBytes: Buffer;    /** 解码后的目标派生密钥字节 */
}

/**
 * 解析并校验标准存储格式的 scrypt 哈希串（`scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>`）。
 * @param stored 数据库存储的 scrypt 哈希串。
 * @returns 解析成功返回参数与字节结构，非法返回 undefined。
 */
function parseStoredScryptHash(stored: string): ParsedScryptHash | undefined {
  const parts = stored.split('$');
  if (parts.length !== 6) return undefined;
  if (parts[0] !== 'scrypt') return undefined;

  const costN = Number(parts[1]);
  const blockSizeR = Number(parts[2]);
  const parallelP = Number(parts[3]);
  const saltHex = parts[4];
  const hashHex = parts[5];

  if (!Number.isInteger(costN) || costN < 1024 || costN > MAX_VERIFY_SCRYPT_N) return undefined;
  if (!Number.isInteger(blockSizeR) || blockSizeR < 1 || blockSizeR > 16) return undefined;
  if (!Number.isInteger(parallelP) || parallelP < 1 || parallelP > 4) return undefined;
  if (!HEX_EVEN_RE.test(saltHex) || !HEX_EVEN_RE.test(hashHex)) return undefined;

  const saltBytes = Buffer.from(saltHex, 'hex');
  const expectedBytes = Buffer.from(hashHex, 'hex');
  if (saltBytes.length === 0 || expectedBytes.length === 0) return undefined;

  return {
    costN,
    blockSizeR,
    parallelP,
    saltBytes,
    expectedBytes,
  };
}

/**
 * 使用 Node 原生异步 crypto.scrypt 生成带随机盐的密码哈希串（与既有同步格式 `scrypt$16384$8$1$<saltHex>$<hashHex>` 100% 互通）。
 * @param plain 明文密码。
 * @returns 标准格式 scrypt 哈希字符串。
 */
export async function hashPasswordAsync(plain: string): Promise<string> {
  const saltBytes = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const saltHex = saltBytes.toString('hex');
  const derivedBytes = await scryptAsync(plain, saltBytes, SCRYPT_KEYLEN, {
    N: SCRYPT_N,    /** CPU 与内存开销系数 */
    r: SCRYPT_R,    /** 块大小参数 */
    p: SCRYPT_P,    /** 并行度参数 */
  });
  const hashHex = derivedBytes.toString('hex');
  return `scrypt$${String(SCRYPT_N)}$${String(SCRYPT_R)}$${String(SCRYPT_P)}$${saltHex}$${hashHex}`;
}

/**
 * 使用 Node 原生异步 crypto.scrypt 与 crypto.timingSafeEqual 执行恒定时间密码核验（不阻塞主事件循环）。
 * @param plain 待核验明文密码。
 * @param stored 数据库存储的 scrypt 哈希串。
 * @returns 密码匹配返回 true，否则返回 false。
 */
export async function verifyPasswordAsync(plain: string, stored: string): Promise<boolean> {
  if (plain.length === 0 || plain.length > MAX_VERIFY_PASSWORD_LENGTH) return false;

  const parsed = parseStoredScryptHash(stored);
  if (parsed === undefined) return false;

  try {
    const derivedBytes = await scryptAsync(plain, parsed.saltBytes, parsed.expectedBytes.length, {
      N: parsed.costN,              /** 哈希串记录的 N 参数 */
      r: parsed.blockSizeR,         /** 哈希串记录的 r 参数 */
      p: parsed.parallelP,          /** 哈希串记录的 p 参数 */
      maxmem: 128 * 1024 * 1024,    /** 防止高 N 值内存上限误报 */
    });
    if (derivedBytes.length !== parsed.expectedBytes.length) return false;

    return crypto.timingSafeEqual(derivedBytes, parsed.expectedBytes);
  } catch {
    return false;
  }
}

/**
 * 使用 Node 原生 crypto.scryptSync 生成带随机盐的密码哈希串（格式：scrypt$16384$8$1$<saltHex>$<hashHex>，保留同步向后兼容入口）。
 * @param plain 明文密码。
 * @returns 标准格式 scrypt 哈希字符串。
 */
export function hashPassword(plain: string): string {
  const saltBytes = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const saltHex = saltBytes.toString('hex');
  const derivedBytes = crypto.scryptSync(plain, saltBytes, SCRYPT_KEYLEN, {
    N: SCRYPT_N,    /** CPU 与内存开销系数 */
    r: SCRYPT_R,    /** 块大小参数 */
    p: SCRYPT_P,    /** 并行度参数 */
  });
  const hashHex = derivedBytes.toString('hex');
  return `scrypt$${String(SCRYPT_N)}$${String(SCRYPT_R)}$${String(SCRYPT_P)}$${saltHex}$${hashHex}`;
}

/**
 * 解析 scrypt 哈希串并使用 crypto.timingSafeEqual 执行恒定时间密码核验（保留同步向后兼容入口）。
 * @param plain 待核验明文密码。
 * @param stored 数据库存储的 scrypt 哈希串。
 * @returns 密码匹配返回 true，否则返回 false。
 */
export function verifyPassword(plain: string, stored: string): boolean {
  if (plain.length === 0 || plain.length > MAX_VERIFY_PASSWORD_LENGTH) return false;

  const parsed = parseStoredScryptHash(stored);
  if (parsed === undefined) return false;

  try {
    const derivedBytes = crypto.scryptSync(plain, parsed.saltBytes, parsed.expectedBytes.length, {
      N: parsed.costN,              /** 哈希串记录的 N 参数 */
      r: parsed.blockSizeR,         /** 哈希串记录的 r 参数 */
      p: parsed.parallelP,          /** 哈希串记录的 p 参数 */
      maxmem: 128 * 1024 * 1024,    /** 防止高 N 值内存上限误报 */
    });
    if (derivedBytes.length !== parsed.expectedBytes.length) return false;

    return crypto.timingSafeEqual(derivedBytes, parsed.expectedBytes);
  } catch {
    return false;
  }
}

/**
 * 计算会话令牌的 SHA-256 十六进制摘要（数据库仅存储摘要，严禁落盘明文令牌）。
 * @param rawToken 原始会话令牌字符串。
 * @returns 64 位小写十六进制 SHA-256 摘要。
 */
export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * 读取 HTTP 请求头单值字符串。
 * @param headerValue Fastify 请求头原始值。
 * @returns 单字符串或 undefined。
 */
function getHeaderText(headerValue: string | string[] | undefined): string | undefined {
  if (typeof headerValue === 'string') return headerValue;
  if (Array.isArray(headerValue)) return headerValue[0];

  return undefined;
}

/**
 * 归一化校验用户名（2~32 位字母/数字/点/下划线/短横线，统一转小写防重名）。
 * @param rawUsername 原始用户名输入。
 * @returns 归一化后的小写用户名。
 */
function parseRequiredUsername(rawUsername: unknown): string {
  if (typeof rawUsername !== 'string') {
    throw new AuthError(400, 'INVALID_USERNAME', 'username 必须为字符串');
  }

  const trimmed = rawUsername.trim();
  if (!VALID_USERNAME_RE.test(trimmed)) {
    throw new AuthError(400, 'INVALID_USERNAME', '用户名须为 2~32 位字母、数字、点、下划线或短横线');
  }
  return trimmed.toLowerCase();
}

/**
 * 校验新密码长度范围（6 <= length <= 128，允许 9 位短密码）。
 * @param rawPassword 原始密码输入。
 * @param fieldName 字段名（用于错误提示）。
 * @returns 校验通过的明文密码字符串。
 */
function parseValidPassword(rawPassword: unknown, fieldName: string): string {
  if (typeof rawPassword !== 'string') {
    throw new AuthError(400, 'INVALID_PASSWORD', `${fieldName} 必须为字符串`);
  }
  if (rawPassword.length < MIN_PASSWORD_LENGTH || rawPassword.length > MAX_PASSWORD_LENGTH) {
    throw new AuthError(
      400,
      'INVALID_PASSWORD',
      `${fieldName} 长度须在 ${String(MIN_PASSWORD_LENGTH)}~${String(MAX_PASSWORD_LENGTH)} 字符之间`,
    );
  }
  return rawPassword;
}

/**
 * 校验登录或改密场景的非空明文密码输入。
 * @param rawPassword 原始密码输入。
 * @param fieldName 字段名。
 * @returns 非空密码字符串。
 */
function parseNonEmptyPassword(rawPassword: unknown, fieldName: string): string {
  if (typeof rawPassword !== 'string' || rawPassword.length === 0) {
    throw new AuthError(400, 'BAD_INPUT', `${fieldName} 不能为空`);
  }
  if (rawPassword.length > MAX_VERIFY_PASSWORD_LENGTH) {
    throw new AuthError(
      400,
      'PASSWORD_TOO_LONG',
      `${fieldName} 长度不能超过 ${String(MAX_VERIFY_PASSWORD_LENGTH)} 字符`,
    );
  }
  return rawPassword;
}

/**
 * 校验可选账号展示名称。
 * @param rawDisplayName 原始展示名称。
 * @param fallback 缺省回退值。
 * @returns 规范化展示名称。
 */
function parseDisplayName(rawDisplayName: unknown, fallback: string): string {
  if (rawDisplayName === undefined) return fallback;

  if (typeof rawDisplayName !== 'string') {
    throw new AuthError(400, 'BAD_INPUT', 'displayName 必须为字符串');
  }

  const trimmed = rawDisplayName.trim();
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    throw new AuthError(400, 'BAD_INPUT', `displayName 长度不能超过 ${String(MAX_DISPLAY_NAME_LENGTH)} 字符`);
  }
  if (trimmed.length === 0) return fallback;

  return trimmed;
}

/**
 * 校验账号角色枚举（boss_admin / member / guest）。
 * @param rawRole 原始角色值。
 * @param fallback 缺省角色。
 * @returns 合法 UserRole。
 */
function parseUserRole(rawRole: unknown, fallback: UserRole): UserRole {
  if (rawRole === undefined) return fallback;

  if (typeof rawRole === 'string' && VALID_USER_ROLE_SET.has(rawRole.trim())) {
    return rawRole.trim() as UserRole;
  }
  throw new AuthError(400, 'INVALID_ROLE', `role 必须为以下之一：${schema.USER_ROLES.join(' | ')}`);
}

/**
 * 校验账号状态枚举（active / disabled）。
 * @param rawStatus 原始状态值。
 * @returns 合法 UserStatus。
 */
function parseUserStatus(rawStatus: unknown): UserStatus {
  if (typeof rawStatus === 'string' && VALID_USER_STATUS_SET.has(rawStatus.trim())) {
    return rawStatus.trim() as UserStatus;
  }
  throw new AuthError(400, 'INVALID_STATUS', `status 必须为以下之一：${schema.USER_STATUSES.join(' | ')}`);
}

/**
 * 校验并去重授权工作区白名单数组。
 * @param rawWorkspaces 原始数组输入。
 * @returns 规范化字符串数组。
 */
function parseAllowedWorkspacesInput(rawWorkspaces: unknown): string[] {
  if (rawWorkspaces === undefined) return [];

  if (!Array.isArray(rawWorkspaces)) {
    throw new AuthError(400, 'BAD_INPUT', 'allowedWorkspaces 必须为字符串数组');
  }
  if (rawWorkspaces.length > MAX_ALLOWED_WORKSPACES) {
    throw new AuthError(400, 'BAD_INPUT', `allowedWorkspaces 条数不能超过 ${String(MAX_ALLOWED_WORKSPACES)}`);
  }

  const seen = new Set<string>();
  const normalizedList: string[] = [];
  for (const rawEntry of rawWorkspaces) {
    if (typeof rawEntry !== 'string') {
      throw new AuthError(400, 'BAD_INPUT', 'allowedWorkspaces 每项必须为非空字符串');
    }
    const cleanWorkspace = rawEntry.trim();
    if (cleanWorkspace.length === 0 || seen.has(cleanWorkspace)) {
      continue;
    }
    seen.add(cleanWorkspace);
    normalizedList.push(cleanWorkspace);
  }
  return normalizedList;
}

/**
 * 校验并去重 CTList 授权可见根任务 ID 数组（最多 100 项，每项经清洗非空且 ≤ 64 字符）。
 * @param rawRootIds 原始数组输入。
 * @returns 规范化字符串数组（空数组表示清空限制、恢复全局可见）；未传入返回 undefined。
 */
export function parseCtlistAllowedRootIdsInput(rawRootIds: unknown): string[] | undefined {
  if (rawRootIds === undefined) return undefined;

  if (!Array.isArray(rawRootIds)) {
    throw new AuthError(400, 'BAD_INPUT', 'ctlistAllowedRootIds 必须为字符串数组');
  }
  if (rawRootIds.length > MAX_CTLIST_ALLOWED_ROOT_IDS) {
    throw new AuthError(
      400,
      'BAD_INPUT',
      `ctlistAllowedRootIds 条数不能超过 ${String(MAX_CTLIST_ALLOWED_ROOT_IDS)}`,
    );
  }

  const seenIds = new Set<string>();
  const normalizedIds: string[] = [];
  for (const rawEntry of rawRootIds) {
    if (typeof rawEntry !== 'string') {
      throw new AuthError(400, 'BAD_INPUT', 'ctlistAllowedRootIds 每项必须为字符串');
    }
    const cleanRootId = rawEntry.trim();
    if (cleanRootId.length === 0) {
      continue;
    }
    if (cleanRootId.length > MAX_CTLIST_ROOT_ID_LENGTH) {
      throw new AuthError(
        400,
        'BAD_INPUT',
        `ctlistAllowedRootIds 每项长度不能超过 ${String(MAX_CTLIST_ROOT_ID_LENGTH)} 字符`,
      );
    }
    if (seenIds.has(cleanRootId)) {
      continue;
    }
    seenIds.add(cleanRootId);
    normalizedIds.push(cleanRootId);
  }
  return normalizedIds;
}

/** 合并 CTList 授权根目录列表至扩展元数据对象的入参。 */
interface MergeCtlistRootIdsInput {
  readonly baseMeta: Record<string, unknown>;                  /** 基础扩展元数据对象 */
  readonly explicitRootIds?: readonly string[] | undefined;    /** 顶层显式传入的授权根目录数组 */
}

/**
 * 清洗并合并 `ctlistAllowedRootIds` 至用户扩展元数据 `meta`（支持顶层字段或 `meta.ctlistAllowedRootIds`，空数组清空限制）。
 * @param mergeInput 包含基础元数据对象与可选顶层授权根目录数组的参数对象。
 * @returns 清洗合并后的新元数据对象。
 */
function mergeCtlistRootIdsIntoMeta(mergeInput: MergeCtlistRootIdsInput): Record<string, unknown> {
  const nextMeta: Record<string, unknown> = { ...mergeInput.baseMeta };
  let resolvedRootIds: string[] | undefined;
  if (Object.prototype.hasOwnProperty.call(nextMeta, 'ctlistAllowedRootIds')) {
    resolvedRootIds = parseCtlistAllowedRootIdsInput(nextMeta.ctlistAllowedRootIds);
  }
  if (mergeInput.explicitRootIds !== undefined) {
    resolvedRootIds = parseCtlistAllowedRootIdsInput(mergeInput.explicitRootIds);
  }
  if (resolvedRootIds !== undefined) {
    if (resolvedRootIds.length === 0) {
      delete nextMeta.ctlistAllowedRootIds;
    }
    if (resolvedRootIds.length > 0) {
      nextMeta.ctlistAllowedRootIds = resolvedRootIds;
    }
  }
  return nextMeta;
}

/**
 * 校验扩展元数据 JSON 对象。
 * @param rawMeta 原始 meta 字段。
 * @returns 干净的键值对记录对象。
 */
function parseMetaObject(rawMeta: unknown): Record<string, unknown> {
  if (rawMeta === undefined) return {};

  if (!checks.isRecord(rawMeta)) {
    throw new AuthError(400, 'BAD_INPUT', 'meta 必须为 JSON 对象');
  }
  return { ...rawMeta };
}

/**
 * 安全反序列化数据库中的 allowed_workspaces_json 列。
 * @param rawJson JSON 文本。
 * @returns 字符串数组。
 */
function parseStoredWorkspaces(rawJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  } catch {
    return [];
  }
}

/**
 * 安全反序列化数据库中的 meta_json 列。
 * @param rawJson JSON 文本。
 * @returns 元数据对象。
 */
function parseStoredMeta(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!checks.isRecord(parsed)) return {};

    return parsed;
  } catch {
    return {};
  }
}

/**
 * 递归清洗偏好载荷中的任意 JSON 值，剥离所有嵌套对象里的原型链保留键（`__proto__` / `constructor` / `prototype`）。
 * @param rawValue 待清洗的任意 JSON 兼容值。
 * @param depth 当前递归层级深度。
 * @returns 清洗后的安全 JSON 值。
 */
function sanitizePreferenceValue(rawValue: unknown, depth: number): unknown {
  if (depth > MAX_PREFERENCES_DEPTH) return null;

  if (Array.isArray(rawValue)) {
    return rawValue.map((item) => sanitizePreferenceValue(item, depth + 1));
  }
  if (!checks.isRecord(rawValue)) return rawValue;

  const cleanObject: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawValue)) {
    if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined) {
      continue;
    }
    cleanObject[key] = sanitizePreferenceValue(entry, depth + 1);
  }
  return cleanObject;
}

/**
 * 清洗用户偏好顶层纯对象，过滤原型链污染键与 undefined 成员。
 * @param rawRecord 原始偏好键值对象。
 * @returns 清洗后的安全纯对象。
 */
function sanitizePreferencesRecord(rawRecord: Record<string, unknown>): Record<string, unknown> {
  const cleanRecord: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawRecord)) {
    if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined) {
      continue;
    }
    cleanRecord[key] = sanitizePreferenceValue(entry, 1);
  }
  return cleanRecord;
}

/**
 * 从用户扩展元数据 meta 中安全提取 preferences 纯对象并过滤原型污染键。
 * @param meta 已反序列化的用户 meta 对象。
 * @returns 干净的用户偏好纯对象。
 */
function extractStoredPreferences(meta: Record<string, unknown>): Record<string, unknown> {
  if (!checks.isRecord(meta.preferences)) return {};

  return sanitizePreferencesRecord(meta.preferences);
}

/**
 * 校验用户偏好对象序列化后的总字节数不超过 256KB 上限（防止超大载荷滥用）。
 * @param preferences 待校验的用户偏好纯对象。
 */
function assertPreferencesSizeLimit(preferences: Record<string, unknown>): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(preferences);
  } catch {
    throw new AuthError(400, 'BAD_INPUT', 'preferences 必须为可序列化的纯 JSON 对象');
  }
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > MAX_PREFERENCES_BYTES) {
    throw new AuthError(
      400,
      'PREFERENCES_TOO_LARGE',
      `用户偏好总大小不能超过 ${String(MAX_PREFERENCES_BYTES)} 字节`,
    );
  }
}

/**
 * 解析 PATCH /api/auth/preferences 请求体（支持 `{ preferences: {...} }` 包装或直接传顶层键值对象）。
 * @param rawBody Fastify 解析后的 HTTP 请求体。
 * @returns 已过滤原型污染键且满足 256KB 上限的增量偏好对象。
 */
function parsePreferencesPatchBody(rawBody: unknown): Record<string, unknown> {
  if (!checks.isRecord(rawBody)) {
    throw new AuthError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
  }

  let sourceRecord: Record<string, unknown> = rawBody;
  if (Object.prototype.hasOwnProperty.call(rawBody, 'preferences')) {
    if (!checks.isRecord(rawBody.preferences)) {
      throw new AuthError(400, 'BAD_INPUT', 'preferences 必须为 JSON 对象');
    }
    sourceRecord = rawBody.preferences;
  }

  const sanitizedPatch = sanitizePreferencesRecord(sourceRecord);
  assertPreferencesSizeLimit(sanitizedPatch);
  return sanitizedPatch;
}

/**
 * 将数据库存储的角色字符串规范为合法 UserRole。
 * @param storedRole 落库角色字符串。
 * @returns 合法 UserRole（异常脏数据回落 guest 最小权限）。
 */
function normalizeStoredUserRole(storedRole: string): UserRole {
  if (VALID_USER_ROLE_SET.has(storedRole)) return storedRole as UserRole;

  return 'guest';
}

/**
 * 将数据库存储的状态字符串规范为合法 UserStatus。
 * @param storedStatus 落库状态字符串。
 * @returns 合法 UserStatus（异常脏数据回落 disabled）。
 */
function normalizeStoredUserStatus(storedStatus: string): UserStatus {
  if (VALID_USER_STATUS_SET.has(storedStatus)) return storedStatus as UserStatus;

  return 'disabled';
}

/**
 * 将内部 UserRow 转换为对外公开用户对象（严格剥离 passwordScrypt 字段，严防哈希泄露）。
 * @param userRow 数据库原始用户行。
 * @returns 不含任何密码哈希的公开用户快照。
 */
export function toPublicUser(userRow: UserRow): PublicUser {
  return {
    id: userRow.id,                                                             /** 账号主键 ID */
    username: userRow.username,                                                 /** 归一化登录用户名 */
    displayName: userRow.displayName,                                           /** 界面展示名称 */
    role: normalizeStoredUserRole(userRow.role),                                /** 账号角色 */
    status: normalizeStoredUserStatus(userRow.status),                          /** 账号状态 */
    allowedWorkspaces: parseStoredWorkspaces(userRow.allowedWorkspacesJson),    /** 授权工作区白名单 */
    meta: parseStoredMeta(userRow.metaJson),                                    /** 扩展元数据对象 */
    createdAt: userRow.createdAt,                                               /** 创建毫秒时间戳 */
    updatedAt: userRow.updatedAt,                                               /** 最近更新毫秒时间戳 */
  };
}

/**
 * 提取路径参数中的必填用户 ID。
 * @param rawParams Fastify 路由参数对象。
 * @returns 非空用户 ID。
 */
function readRequiredUserIdParam(rawParams: unknown): string {
  if (!checks.isRecord(rawParams) || typeof rawParams.id !== 'string') {
    throw new AuthError(400, 'BAD_INPUT', '缺少有效的用户 ID');
  }

  const cleanUserId = rawParams.id.trim();
  if (cleanUserId.length === 0) {
    throw new AuthError(400, 'BAD_INPUT', '用户 ID 不能为空');
  }
  return cleanUserId;
}

/**
 * 统一将 AuthError 映射为结构化 HTTP JSON 响应；其余异常（含 SecurityError）向上抛出交由全局处理器。
 * @param thrownError 捕获的异常对象。
 * @param reply Fastify 响应对象。
 */
async function sendAuthRouteErrorOrRethrow(thrownError: unknown, reply: FastifyReply): Promise<void> {
  if (thrownError instanceof AuthError) {
    const errorPayload: Record<string, unknown> = {
      ok: false,                     /** 请求失败标志 */
      code: thrownError.code,        /** 机器可读业务错误码 */
      error: thrownError.message,    /** 中文错误说明 */
    };
    if (thrownError.extra !== undefined) {
      Object.assign(errorPayload, thrownError.extra);
    }
    await reply.code(thrownError.statusCode).send(errorPayload);
    return;
  }

  throw thrownError;
}

/**
 * 为本机回环或固定令牌构建 /api/auth/me 合成身份视图（无三元运算符）。
 * @param auth 已核验请求鉴权上下文。
 * @returns 合成用户视图。
 */
function buildSyntheticAuthUser(auth: security.AuthContext): SyntheticAuthUser {
  let syntheticUsername = 'token-admin';
  let syntheticDisplayName = '令牌管理员';
  if (auth.isLocal) {
    syntheticUsername = 'local-admin';
    syntheticDisplayName = '本机管理员';
  }
  if (auth.role === 'worker_relay') {
    syntheticUsername = 'worker-relay';
    syntheticDisplayName = '协同节点令牌';
  }
  return {
    id: '',                               /** 合成账号空主键 */
    username: syntheticUsername,          /** 合成账号标识名 */
    displayName: syntheticDisplayName,    /** 合成账号中文名称 */
    role: auth.role,                      /** 当前生效角色 */
    status: 'active',                     /** 合成身份固定为 active */
    allowedWorkspaces: [],                /** 不限工作区 */
  };
}

//======================================================================
//M AuthService：Cordis 核心认证与多账号管理服务
//======================================================================

/**
 * 多账号认证与会话管理服务（Cordis Service: auth）：
 * 维护 users 与 auth_sessions 持久化读写、内存同步令牌解析缓存及滑动窗口登录限流器。
 */
export class AuthService extends cordis.Service {
  private readonly userCache = new Map<string, UserRow>();                      /** userId → 用户行内存热缓存 */
  private readonly sessionCache = new Map<string, AuthSessionRow>();            /** tokenHash → 活跃会话内存热缓存 */
  private readonly loginFailureMap = new Map<string, LoginRateLimitState>();    /** ip:username → 失败计数与锁定状态 */
  private readonly boundServers = new Set<JimuHttpServer>();                    /** 已注入令牌解析器的 HTTP 服务集合 */
  private disposed = false;                                                     /** 服务卸载标志 */

  /**
   * 构造认证服务并订阅 http/register 钩子与卸载清理副作用。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'auth');
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerHttp(server);
    });
    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 初始化 auth 表结构版本（严守 `#762` schema_version 铁律）并将活跃用户与会话加载至同步解析缓存。
   */
  async init(): Promise<void> {
    await this.ctx.db.ensureSchemaVersion(
      schema.AUTH_SCHEMA_COMPONENT,
      schema.AUTH_SCHEMA_VERSION,
      async () => {
        await this.ctx.db.executeDdl(schema.AUTH_LATEST_DDL);
      },
      async () => {
        const hasUsers = await this.ctx.db.tableExists(schema.usersTable.tableName);
        if (hasUsers) return true;

        return this.ctx.db.tableExists(schema.authSessionsTable.tableName);
      },
    );

    await this.reloadCacheFromDb();
  }

  /**
   * 同步解析账号会话令牌为 AuthContext（注入 JimuHttpServer.setSessionTokenResolver）。
   * @param rawToken 请求头提取的原始令牌文本。
   * @returns 有效活跃会话对应的已核验 AuthContext；无效或过期返回 undefined。
   */
  resolveSessionToken(rawToken: string): security.AuthContext | undefined {
    const trimmedToken = rawToken.trim();
    if (trimmedToken.length === 0) return undefined;

    const tokenHash = hashSessionToken(trimmedToken);
    const sessionRow = this.sessionCache.get(tokenHash);
    if (sessionRow === undefined) return undefined;

    const nowMs = Date.now();
    //G 会话已过期时立即从内存淘汰并异步清理数据库记录。
    if (sessionRow.expiresAt <= nowMs) {
      this.sessionCache.delete(tokenHash);
      this.scheduleDeleteSessionRow(tokenHash);
      return undefined;
    }

    const userRow = this.userCache.get(sessionRow.userId);
    //G 账号已禁用或已删除时立即失效，防止残留会话越权访问。
    if (userRow === undefined || normalizeStoredUserStatus(userRow.status) !== 'active') {
      this.sessionCache.delete(tokenHash);
      return undefined;
    }

    //M 节流刷新会话最近活跃时间，避免每次请求产生高频写盘开销。
    if (nowMs - sessionRow.lastUsedAt >= LAST_USED_TOUCH_INTERVAL_MS) {
      const touchedSession: AuthSessionRow = {
        ...sessionRow,
        lastUsedAt: nowMs,    /** 刷新最近活跃时间戳 */
      };
      this.sessionCache.set(tokenHash, touchedSession);
      this.scheduleTouchSession(tokenHash, nowMs);
    }

    return {
      verified: true,                                                             /** 账号会话核验通过 */
      isLocal: false,                                                             /** 由 Server.ts 覆写套接字回环标记 */
      role: normalizeStoredUserRole(userRow.role),                                /** 实时生效的账号角色 */
      reason: 'session_token_verified',                                           /** 会话令牌核验通过编码 */
      userId: userRow.id,                                                         /** 已登录账号主键 ID */
      username: userRow.username,                                                 /** 已登录归一化用户名 */
      displayName: userRow.displayName,                                           /** 已登录展示名称 */
      allowedWorkspaces: parseStoredWorkspaces(userRow.allowedWorkspacesJson),    /** 授权工作区白名单 */
    };
  }

  /**
   * 校验账号凭证并签发高熵会话令牌（内置 15 分钟 5 次失败锁定 5 分钟防暴力破解限流）。
   * @param input 登录用户名、密码与客户端上下文。
   * @returns 签发令牌、过期时间与脱敏公开用户信息。
   */
  async login(input: LoginInput): Promise<LoginResult> {
    const normalizedUsername = parseRequiredUsername(input.username);
    const plainPassword = parseNonEmptyPassword(input.password, 'password');
    const clientIp = (input.clientIp ?? 'unknown').trim() || 'unknown';
    const rateLimitKey = `${clientIp}:${normalizedUsername}`;

    //G 1. 滑动窗口防暴力破解前置检查（锁定中直接返回 429 RATE_LIMITED）。
    this.assertNotRateLimited(rateLimitKey);

    //M 2. 查库校验账号存在性、启用状态与 scrypt 恒定时间密码比对。
    const userRow = await this.ctx.db.findOne(schema.usersTable, { username: normalizedUsername });
    if (userRow === undefined) {
      this.recordLoginFailure(rateLimitKey);
      throw new AuthError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }

    if (normalizeStoredUserStatus(userRow.status) !== 'active') {
      this.recordLoginFailure(rateLimitKey);
      throw new AuthError(401, 'ACCOUNT_DISABLED', '该账号已被禁用，请联系管理员');
    }

    if (!(await verifyPasswordAsync(plainPassword, userRow.passwordScrypt))) {
      this.recordLoginFailure(rateLimitKey);
      throw new AuthError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }

    //M 3. 登录成功：立刻清空限流失败记录并签发 32 字节高熵随机令牌（库内仅存 SHA-256 摘要）。
    this.loginFailureMap.delete(rateLimitKey);
    const rawToken = `${SESSION_TOKEN_PREFIX}${crypto.randomBytes(SESSION_TOKEN_RANDOM_BYTES).toString('hex')}`;
    const tokenHash = hashSessionToken(rawToken);
    const nowMs = Date.now();
    const expiresAt = nowMs + SESSION_TTL_MS;
    const cleanUserAgent = (input.userAgent ?? '').trim().slice(0, MAX_USER_AGENT_LENGTH);

    const sessionRow: AuthSessionRow = {
      tokenHash,                       /** 会话令牌 SHA-256 摘要 */
      userId: userRow.id,              /** 所属账号主键 ID */
      role: userRow.role,              /** 会话签发时的角色快照 */
      expiresAt,                       /** 30 天有效期截止毫秒时间戳 */
      createdAt: nowMs,                /** 创建毫秒时间戳 */
      lastUsedAt: nowMs,               /** 最近使用毫秒时间戳 */
      userAgent: cleanUserAgent,       /** 客户端 User-Agent 摘要 */
    };

    await this.ctx.db.insert(schema.authSessionsTable, sessionRow);
    this.userCache.set(userRow.id, userRow);
    this.sessionCache.set(tokenHash, sessionRow);

    return {
      token: rawToken,                 /** 仅在登录响应一次性返回的明文高熵令牌 */
      expiresAt,                       /** 会话过期毫秒时间戳 */
      user: toPublicUser(userRow),     /** 严格剥离密码哈希的公开用户信息 */
    };
  }

  /**
   * 幂等注销指定会话令牌（清除数据库记录与内存解析缓存）。
   * @param input 包含原始请求令牌的对象。
   */
  async logout(input: LogoutInput): Promise<void> {
    const trimmedToken = input.rawToken.trim();
    if (trimmedToken.length === 0) return;

    const tokenHash = hashSessionToken(trimmedToken);
    this.sessionCache.delete(tokenHash);
    await this.ctx.db.execute('DELETE FROM auth_sessions WHERE token_hash = ?', [tokenHash]);
  }

  /**
   * 修改当前已登录账号的密码并吊销该账号其余全部历史会话（保留当前会话不断线）。
   * @param input 当前用户 ID、原密码、新密码与当前会话令牌摘要。
   */
  async changePassword(input: ChangePasswordInput): Promise<void> {
    const oldPassword = parseNonEmptyPassword(input.oldPassword, 'oldPassword');
    const newPassword = parseValidPassword(input.newPassword, 'newPassword');
    const userRow = await this.ctx.db.findOne(schema.usersTable, { id: input.userId });
    if (userRow === undefined || normalizeStoredUserStatus(userRow.status) !== 'active') {
      throw new AuthError(401, 'ACCOUNT_NOT_ACTIVE', '当前账号不存在或已被禁用');
    }

    if (!(await verifyPasswordAsync(oldPassword, userRow.passwordScrypt))) {
      throw new AuthError(401, 'INVALID_PASSWORD', '原密码校验失败');
    }

    const nextPasswordScrypt = await hashPasswordAsync(newPassword);
    const nowMs = Date.now();
    await this.ctx.db.transaction(async (tx) => {
      await tx.updateWhere(
        schema.usersTable,
        {
          passwordScrypt: nextPasswordScrypt,    /** 新 scrypt 密码哈希 */
          updatedAt: nowMs,                      /** 刷新更新时间 */
        },
        { id: userRow.id },
      );
      await tx.execute('DELETE FROM auth_sessions WHERE user_id = ? AND token_hash <> ?', [
        userRow.id,
        input.currentTokenHash,
      ]);
    });

    const updatedUserRow: UserRow = {
      ...userRow,
      passwordScrypt: nextPasswordScrypt,
      updatedAt: nowMs,
    };
    this.userCache.set(userRow.id, updatedUserRow);
    this.evictCachedSessionsByUser(userRow.id, input.currentTokenHash);
  }

  /**
   * 列出全部账号公开信息（按创建时间升序，严格不含 passwordScrypt）。
   * @returns 公开用户数组。
   */
  async listUsers(): Promise<PublicUser[]> {
    const userRows = await this.ctx.db.findMany(schema.usersTable, {
      orderBy: 'createdAt',    /** 按账号创建时间排序 */
      orderDir: 'asc',         /** 升序排列 */
    });
    return userRows.map((userRow) => toPublicUser(userRow));
  }

  /**
   * 按主键 ID 查询单个公开用户资料。
   * @param userId 账号主键 ID。
   * @returns 公开用户信息或 undefined。
   */
  async getPublicUserById(userId: string): Promise<PublicUser | undefined> {
    const cachedRow = this.userCache.get(userId);
    if (cachedRow !== undefined) return toPublicUser(cachedRow);

    const storedRow = await this.ctx.db.findOne(schema.usersTable, { id: userId });
    if (storedRow === undefined) return undefined;

    this.userCache.set(storedRow.id, storedRow);
    return toPublicUser(storedRow);
  }

  /**
   * 按主键 ID 查询单个公开用户资料（供同进程其他插件安全读取用户资料与 `meta.ctlistAllowedRootIds`）。
   * @param userId 账号主键 ID。
   * @returns 公开用户信息（严禁含密码哈希）或 undefined。
   */
  async getUserById(userId: string): Promise<PublicUser | undefined> {
    return this.getPublicUserById(userId);
  }

  /**
   * 同步从内存热缓存按主键 ID 读取公开用户资料（供同进程实时事件过滤使用，零 DB I/O）。
   * @param userId 账号主键 ID。
   * @returns 公开用户信息或 undefined。
   */
  getCachedUserById(userId: string): PublicUser | undefined {
    const cachedRow = this.userCache.get(userId);
    if (cachedRow === undefined) return undefined;

    return toPublicUser(cachedRow);
  }

  /**
   * 创建新账号（大小写不敏感查重，重名抛出 409）。
   * @param input 创建账号入参对象。
   * @returns 新创建的公开用户资料。
   */
  async createUser(input: CreateUserInput): Promise<PublicUser> {
    const normalizedUsername = parseRequiredUsername(input.username);
    const validPassword = parseValidPassword(input.password, 'password');
    const displayName = parseDisplayName(input.displayName, normalizedUsername);
    const role = parseUserRole(input.role, 'member');
    const allowedWorkspaces = parseAllowedWorkspacesInput(input.allowedWorkspaces);
    const baseMeta = parseMetaObject(input.meta);
    const meta = mergeCtlistRootIdsIntoMeta({
      baseMeta,
      explicitRootIds: input.ctlistAllowedRootIds,
    });
    const passwordScrypt = await hashPasswordAsync(validPassword);
    const nowMs = Date.now();
    const userId = `usr_${crypto.randomBytes(6).toString('hex')}`;

    const newUserRow: UserRow = {
      id: userId,                                                  /** 账号主键 ID */
      username: normalizedUsername,                                /** 归一化小写登录用户名 */
      displayName,                                                 /** 展示名称 */
      role,                                                        /** 账号角色 */
      passwordScrypt,                                              /** scrypt 密码哈希 */
      status: 'active',                                            /** 初始状态为启用 */
      allowedWorkspacesJson: JSON.stringify(allowedWorkspaces),    /** 授权工作区 JSON */
      metaJson: JSON.stringify(meta),                              /** 扩展元数据 JSON */
      createdAt: nowMs,                                            /** 创建毫秒时间戳 */
      updatedAt: nowMs,                                            /** 更新毫秒时间戳 */
    };

    await this.ctx.db.transaction(async (tx) => {
      const existingByName = await tx.findOne(schema.usersTable, { username: normalizedUsername });
      if (existingByName !== undefined) {
        throw new AuthError(409, 'USERNAME_EXISTS', `用户名已存在：${normalizedUsername}`);
      }
      await tx.insert(schema.usersTable, newUserRow);
    });

    this.userCache.set(newUserRow.id, newUserRow);
    return toPublicUser(newUserRow);
  }

  /**
   * 局部更新账号资料、角色、启用状态、工作区白名单或重置密码；保护最后一个活跃 boss_admin 不可禁用/降权。
   * @param input 账号更新入参对象。
   * @returns 更新后的公开用户资料。
   */
  async updateUser(input: UpdateUserInput): Promise<PublicUser> {
    const nextDisplayName = input.displayName;
    const nextRoleInput = input.role;
    const nextStatusInput = input.status;
    const nextWorkspacesInput = input.allowedWorkspaces;
    const nextCtlistRootIdsInput = input.ctlistAllowedRootIds;
    const nextPasswordInput = input.password;
    const nextMetaInput = input.meta;

    let validatedRole: UserRole | undefined;
    if (nextRoleInput !== undefined) {
      validatedRole = parseUserRole(nextRoleInput, 'member');
    }

    let validatedStatus: UserStatus | undefined;
    if (nextStatusInput !== undefined) {
      validatedStatus = parseUserStatus(nextStatusInput);
    }

    let validatedWorkspaces: string[] | undefined;
    if (nextWorkspacesInput !== undefined) {
      validatedWorkspaces = parseAllowedWorkspacesInput(nextWorkspacesInput);
    }

    let validatedCtlistRootIds: string[] | undefined;
    if (nextCtlistRootIdsInput !== undefined) {
      validatedCtlistRootIds = parseCtlistAllowedRootIdsInput(nextCtlistRootIdsInput);
    }

    let validatedMeta: Record<string, unknown> | undefined;
    if (nextMetaInput !== undefined) {
      validatedMeta = mergeCtlistRootIdsIntoMeta({
        baseMeta: parseMetaObject(nextMetaInput),
        explicitRootIds: validatedCtlistRootIds,
      });
    }

    let nextPasswordScrypt: string | undefined;
    if (nextPasswordInput !== undefined) {
      const validPassword = parseValidPassword(nextPasswordInput, 'password');
      nextPasswordScrypt = await hashPasswordAsync(validPassword);
    }

    let updatedRow!: UserRow;
    let shouldRevokeAllSessions = false;
    let shouldRevokeOtherSessions = false;
    let shouldSyncSessionRole = false;

    await this.ctx.db.transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.usersTable, { id: input.id });
      if (existingRow === undefined) {
        throw new AuthError(404, 'USER_NOT_FOUND', `账号不存在：${input.id}`);
      }

      const currentRole = normalizeStoredUserRole(existingRow.role);
      const currentStatus = normalizeStoredUserStatus(existingRow.status);
      const finalRole = validatedRole ?? currentRole;
      const finalStatus = validatedStatus ?? currentStatus;
      const finalDisplayName = parseDisplayName(nextDisplayName, existingRow.displayName);

      //G 禁止禁用或降权最后一个活跃的 boss_admin，防止系统锁死无人可管。
      if (currentRole === 'boss_admin' && currentStatus === 'active') {
        if (finalRole !== 'boss_admin' || finalStatus !== 'active') {
          const activeAdminCount = await this.countActiveBossAdmins(tx);
          if (activeAdminCount <= 1) {
            throw new AuthError(400, 'LAST_BOSS_ADMIN', '禁止禁用或降权最后一个活跃的 boss_admin 管理员账号');
          }
        }
      }

      const nowMs = Date.now();
      let finalWorkspacesJson = existingRow.allowedWorkspacesJson;
      if (validatedWorkspaces !== undefined) {
        finalWorkspacesJson = JSON.stringify(validatedWorkspaces);
      }

      let finalMetaJson = existingRow.metaJson;
      if (validatedMeta !== undefined) {
        finalMetaJson = JSON.stringify(validatedMeta);
      }
      if (validatedMeta === undefined && validatedCtlistRootIds !== undefined) {
        const mergedExistingMeta = mergeCtlistRootIdsIntoMeta({
          baseMeta: parseStoredMeta(existingRow.metaJson),
          explicitRootIds: validatedCtlistRootIds,
        });
        finalMetaJson = JSON.stringify(mergedExistingMeta);
      }

      const finalPasswordScrypt = nextPasswordScrypt ?? existingRow.passwordScrypt;
      updatedRow = {
        id: existingRow.id,                            /** 账号主键 ID */
        username: existingRow.username,                /** 登录用户名（不可修改） */
        displayName: finalDisplayName,                 /** 更新后的展示名称 */
        role: finalRole,                               /** 更新后的账号角色 */
        passwordScrypt: finalPasswordScrypt,           /** 更新后的密码哈希 */
        status: finalStatus,                           /** 更新后的启用状态 */
        allowedWorkspacesJson: finalWorkspacesJson,    /** 更新后的授权工作区 JSON */
        metaJson: finalMetaJson,                       /** 更新后的扩展元数据 JSON */
        createdAt: existingRow.createdAt,              /** 原创建毫秒时间戳 */
        updatedAt: nowMs,                              /** 最新更新毫秒时间戳 */
      };

      await tx.updateWhere(
        schema.usersTable,
        {
          displayName: updatedRow.displayName,
          role: updatedRow.role,
          passwordScrypt: updatedRow.passwordScrypt,
          status: updatedRow.status,
          allowedWorkspacesJson: updatedRow.allowedWorkspacesJson,
          metaJson: updatedRow.metaJson,
          updatedAt: updatedRow.updatedAt,
        },
        { id: existingRow.id },
      );

      //G 账号被禁用时立即吊销其全部会话令牌，杜绝残留令牌继续访问。
      if (finalStatus === 'disabled') {
        shouldRevokeAllSessions = true;
        await tx.execute('DELETE FROM auth_sessions WHERE user_id = ?', [existingRow.id]);
        return;
      }

      //G 管理员重置密码时吊销该账号既有会话（若为本人自改则可选保留当前会话）。
      if (nextPasswordScrypt !== undefined) {
        shouldRevokeOtherSessions = true;
        if (input.preserveTokenHash !== undefined && input.preserveTokenHash.length > 0) {
          await tx.execute('DELETE FROM auth_sessions WHERE user_id = ? AND token_hash <> ?', [
            existingRow.id,
            input.preserveTokenHash,
          ]);
        }
        if (input.preserveTokenHash === undefined || input.preserveTokenHash.length === 0) {
          shouldRevokeAllSessions = true;
          await tx.execute('DELETE FROM auth_sessions WHERE user_id = ?', [existingRow.id]);
        }
      }

      if (finalRole !== currentRole) {
        shouldSyncSessionRole = true;
        await tx.updateWhere(schema.authSessionsTable, { role: finalRole }, { userId: existingRow.id });
      }
    });

    this.userCache.set(updatedRow.id, updatedRow);
    if (shouldRevokeAllSessions) {
      this.evictCachedSessionsByUser(updatedRow.id);
    }
    if (!shouldRevokeAllSessions && shouldRevokeOtherSessions) {
      this.evictCachedSessionsByUser(updatedRow.id, input.preserveTokenHash);
    }
    if (shouldSyncSessionRole) {
      this.syncCachedSessionRole(updatedRow.id, updatedRow.role);
    }
    return toPublicUser(updatedRow);
  }

  /**
   * 永久删除指定账号并立即吊销其全部会话；禁止删除最后一个活跃的 boss_admin。
   * @param input 包含目标账号 ID 的对象。
   */
  async deleteUser(input: DeleteUserInput): Promise<void> {
    await this.ctx.db.transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.usersTable, { id: input.id });
      if (existingRow === undefined) {
        throw new AuthError(404, 'USER_NOT_FOUND', `账号不存在：${input.id}`);
      }

      const currentRole = normalizeStoredUserRole(existingRow.role);
      const currentStatus = normalizeStoredUserStatus(existingRow.status);
      //G 保护最后一个活跃 boss_admin 不可删除，避免失去所有管理入口。
      if (currentRole === 'boss_admin' && currentStatus === 'active') {
        const activeAdminCount = await this.countActiveBossAdmins(tx);
        if (activeAdminCount <= 1) {
          throw new AuthError(400, 'LAST_BOSS_ADMIN', '禁止删除最后一个活跃的 boss_admin 管理员账号');
        }
      }

      await tx.execute('DELETE FROM auth_sessions WHERE user_id = ?', [existingRow.id]);
      await tx.execute('DELETE FROM users WHERE id = ?', [existingRow.id]);
    });

    this.userCache.delete(input.id);
    this.evictCachedSessionsByUser(input.id);
  }

  /**
   * 读取当前鉴权上下文所属账号的跨端偏好对象（复用 users.meta_json.preferences，严禁新建表）。
   * 空库无账号时返回 persisted: false 与空对象，绝不报错阻塞前端。
   * @param input 包含已核验鉴权上下文的单对象入参。
   * @returns 偏好快照与宿主落库元信息。
   */
  async getPreferences(input: GetPreferencesInput): Promise<UserPreferencesResult> {
    const targetUser = await this.resolvePreferenceTargetUser(this.ctx.db, input.auth);
    if (targetUser === undefined) {
      return {
        persisted: false,    /** 空库尚无匹配宿主账号 */
        username: '',        /** 空用户名 */
        preferences: {},     /** 缺省空偏好对象 */
      };
    }

    const storedMeta = parseStoredMeta(targetUser.metaJson);
    return {
      persisted: true,                                      /** 已从数据库账号加载 */
      username: targetUser.username,                        /** 宿主账号用户名 */
      preferences: extractStoredPreferences(storedMeta),    /** 过滤原型污染键后的偏好对象 */
    };
  }

  /**
   * 在单个数据库事务内将传入偏好增量合并进目标用户的 users.meta_json.preferences（完整保留 meta 其余扩展字段）。
   * 空库无账号时返回 persisted: false 与已清洗载荷，不报错阻塞前端。
   * @param input 包含已核验鉴权上下文与增量偏好对象的单对象入参。
   * @returns 合并后的最新偏好快照与宿主落库元信息。
   */
  async patchPreferences(input: PatchPreferencesInput): Promise<UserPreferencesResult> {
    if (!checks.isRecord(input.preferences)) {
      throw new AuthError(400, 'BAD_INPUT', 'preferences 必须为 JSON 对象');
    }
    const sanitizedPatch = sanitizePreferencesRecord(input.preferences);
    assertPreferencesSizeLimit(sanitizedPatch);

    let updatedRow: UserRow | undefined;
    let mergedPreferences: Record<string, unknown> = sanitizedPatch;

    await this.ctx.db.transaction(async (tx) => {
      const targetUser = await this.resolvePreferenceTargetUser(tx, input.auth);
      if (targetUser === undefined) return;

      const existingMeta = parseStoredMeta(targetUser.metaJson);
      const existingPreferences = extractStoredPreferences(existingMeta);
      mergedPreferences = {
        ...existingPreferences,
        ...sanitizedPatch,
      };
      assertPreferencesSizeLimit(mergedPreferences);

      const nextMeta: Record<string, unknown> = {
        ...existingMeta,
        preferences: mergedPreferences,    /** 增量合并后的用户跨端偏好对象 */
      };
      const nextMetaJson = JSON.stringify(nextMeta);
      const nowMs = Date.now();

      await tx.updateWhere(
        schema.usersTable,
        {
          metaJson: nextMetaJson,    /** 更新后的扩展元数据 JSON */
          updatedAt: nowMs,          /** 刷新更新毫秒时间戳 */
        },
        { id: targetUser.id },
      );

      updatedRow = {
        ...targetUser,
        metaJson: nextMetaJson,
        updatedAt: nowMs,
      };
    });

    if (updatedRow === undefined) {
      return {
        persisted: false,               /** 空库尚无匹配宿主账号，未落盘 */
        username: '',                   /** 空用户名 */
        preferences: sanitizedPatch,    /** 回显已清洗的偏好载荷 */
      };
    }

    this.userCache.set(updatedRow.id, updatedRow);
    return {
      persisted: true,                   /** 已事务提交至目标账号 */
      username: updatedRow.username,     /** 宿主账号用户名 */
      preferences: mergedPreferences,    /** 增量合并后的完整偏好对象 */
    };
  }

  /**
   * 向 JimuHttpServer 注入同步会话令牌解析器并挂载全部 7 组认证与账号管理 REST 路由。
   * @param server JimuHttpServer 实例。
   */
  private registerHttp(server: JimuHttpServer): void {
    this.boundServers.add(server);
    server.setSessionTokenResolver((rawToken: string) => this.resolveSessionToken(rawToken));

    const app = server.getFastify();

    //M 1. POST /api/auth/login：开放登录接口，内置滑动窗口防暴力破解，签发 jbs_ 高熵会话令牌。
    app.post('/api/auth/login', async (req, reply) => {
      try {
        if (!checks.isRecord(req.body)) {
          throw new AuthError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const loginOutcome = await this.login({
          username: req.body.username as string,                        /** 登录用户名 */
          password: req.body.password as string,                        /** 登录密码 */
          clientIp: req.ip,                                             /** 客户端 IP 地址 */
          userAgent: getHeaderText(req.headers['user-agent']) ?? '',    /** 客户端 User-Agent */
        });
        await reply.code(200).send({
          ok: true,                             /** 登录成功标志 */
          token: loginOutcome.token,            /** 签发的高熵会话令牌 */
          expiresAt: loginOutcome.expiresAt,    /** 过期毫秒时间戳 */
          user: loginOutcome.user,              /** 公开用户信息（无密码哈希） */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2. POST /api/auth/logout：提取当前请求令牌并幂等删除对应会话记录。
    app.post('/api/auth/logout', async (req, reply) => {
      try {
        const providedToken = security.extractRequestToken(
          getHeaderText(req.headers.authorization),
          getHeaderText(req.headers['x-jimu-token']),
        );
        await this.logout({ rawToken: providedToken });
        await reply.code(200).send({ ok: true });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 3. GET /api/auth/me：受 requireVerified 保护，返回当前会话账号或本机/固定令牌合成身份。
    app.get('/api/auth/me', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      try {
        if (requestAuth.userId !== undefined && requestAuth.userId.length > 0) {
          const publicUser = await this.getPublicUserById(requestAuth.userId);
          if (publicUser !== undefined) {
            await reply.code(200).send({
              ok: true,                        /** 查询成功标志 */
              authenticated: true,             /** 已通过身份核验标志 */
              role: requestAuth.role,          /** 当前鉴权角色 */
              isLocal: requestAuth.isLocal,    /** 是否源自本机回环 */
              user: publicUser,                /** 完整公开账号信息 */
            });
            return;
          }
        }

        await reply.code(200).send({
          ok: true,                                      /** 查询成功标志 */
          authenticated: true,                           /** 已通过身份核验标志 */
          role: requestAuth.role,                        /** 当前鉴权角色 */
          isLocal: requestAuth.isLocal,                  /** 是否源自本机回环 */
          user: buildSyntheticAuthUser(requestAuth),     /** 本机/固定令牌合成身份视图 */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 4. POST /api/auth/change-password：修改当前登录账号密码并吊销其余历史会话。
    app.post('/api/auth/change-password', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      try {
        if (requestAuth.userId === undefined || requestAuth.userId.length === 0) {
          throw new AuthError(401, 'SESSION_REQUIRED', '修改密码需要有效的账号登录会话令牌');
        }
        const providedToken = security.extractRequestToken(
          getHeaderText(req.headers.authorization),
          getHeaderText(req.headers['x-jimu-token']),
        );
        if (providedToken.length === 0) {
          throw new AuthError(401, 'SESSION_REQUIRED', '缺少当前会话令牌');
        }
        if (!checks.isRecord(req.body)) {
          throw new AuthError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        await this.changePassword({
          userId: requestAuth.userId,                             /** 当前账号主键 ID */
          oldPassword: req.body.oldPassword as string,            /** 原密码明文 */
          newPassword: req.body.newPassword as string,            /** 新密码明文 */
          currentTokenHash: hashSessionToken(providedToken),      /** 保留当前会话哈希 */
        });
        await reply.code(200).send({ ok: true });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 4a. GET /api/auth/preferences：受 requireVerified 保护，读取当前用户（或首位 boss_admin 宿主）的跨端偏好。
    app.get('/api/auth/preferences', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      try {
        const prefResult = await this.getPreferences({ auth: requestAuth });
        await reply.code(200).send({
          ok: true,                               /** 查询成功标志 */
          persisted: prefResult.persisted,        /** 是否已持久化绑定真实账号 */
          username: prefResult.username,          /** 宿主账号用户名 */
          preferences: prefResult.preferences,    /** 过滤原型污染键后的用户偏好纯对象 */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 4b. PATCH /api/auth/preferences：受 requireVerified 保护，在事务内增量合并用户偏好至 users.meta_json。
    app.patch('/api/auth/preferences', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      try {
        const incomingPatch = parsePreferencesPatchBody(req.body);
        const prefResult = await this.patchPreferences({
          auth: requestAuth,             /** 已核验请求鉴权上下文 */
          preferences: incomingPatch,    /** 已清洗的增量偏好对象 */
        });
        await reply.code(200).send({
          ok: true,                               /** 更新成功标志 */
          persisted: prefResult.persisted,        /** 是否已持久化绑定真实账号 */
          username: prefResult.username,          /** 宿主账号用户名 */
          preferences: prefResult.preferences,    /** 增量合并后的最新偏好对象 */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 5. GET /api/users：受 requireBossAdmin 保护，列出全部账号（不含密码哈希）。
    app.get('/api/users', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      try {
        const publicUsers = await this.listUsers();
        await reply.code(200).send({
          ok: true,              /** 查询成功标志 */
          users: publicUsers,    /** 按创建时间升序的公开账号列表 */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 6. POST /api/users：受 requireBossAdmin 保护，创建新账号（重名返回 409）。
    app.post('/api/users', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      try {
        if (!checks.isRecord(req.body)) {
          throw new AuthError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const createdUser = await this.createUser({
          username: req.body.username as string,                                           /** 登录用户名 */
          password: req.body.password as string,                                           /** 初始密码 */
          displayName: req.body.displayName as string | undefined,                         /** 可选展示名 */
          role: req.body.role as UserRole | undefined,                                     /** 可选角色 */
          allowedWorkspaces: req.body.allowedWorkspaces as string[] | undefined,           /** 可选工作区白名单 */
          ctlistAllowedRootIds: req.body.ctlistAllowedRootIds as string[] | undefined,     /** 可选 CTList 授权根目录 */
          meta: req.body.meta as Record<string, unknown> | undefined,                      /** 可选扩展元数据 */
        });
        await reply.code(201).send({
          ok: true,              /** 创建成功标志 */
          user: createdUser,     /** 新创建的公开账号资料 */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 7a. PATCH /api/users/:id：受 requireBossAdmin 保护，修改账号信息/状态/角色或重置密码。
    app.patch('/api/users/:id', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);
      try {
        const targetUserId = readRequiredUserIdParam(req.params);
        if (!checks.isRecord(req.body)) {
          throw new AuthError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        let preserveTokenHash: string | undefined;
        if (requestAuth.userId === targetUserId) {
          const providedToken = security.extractRequestToken(
            getHeaderText(req.headers.authorization),
            getHeaderText(req.headers['x-jimu-token']),
          );
          if (providedToken.length > 0) {
            preserveTokenHash = hashSessionToken(providedToken);
          }
        }
        const updatedUser = await this.updateUser({
          id: targetUserId,                                                                /** 目标账号主键 ID */
          displayName: req.body.displayName as string | undefined,                         /** 可选新展示名 */
          role: req.body.role as UserRole | undefined,                                     /** 可选新角色 */
          status: req.body.status as UserStatus | undefined,                               /** 可选新启用状态 */
          allowedWorkspaces: req.body.allowedWorkspaces as string[] | undefined,           /** 可选新工作区白名单 */
          ctlistAllowedRootIds: req.body.ctlistAllowedRootIds as string[] | undefined,     /** 可选新 CTList 授权根目录 */
          password: req.body.password as string | undefined,                               /** 可选重置密码 */
          meta: req.body.meta as Record<string, unknown> | undefined,                      /** 可选新扩展元数据 */
          preserveTokenHash,                                                               /** 本人改密时保留当前会话 */
        });
        await reply.code(200).send({
          ok: true,              /** 更新成功标志 */
          user: updatedUser,     /** 更新后的公开账号资料 */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 7b. DELETE /api/users/:id：受 requireBossAdmin 保护，永久删除账号并立即清除全部会话。
    app.delete('/api/users/:id', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      try {
        const targetUserId = readRequiredUserIdParam(req.params);
        await this.deleteUser({ id: targetUserId });
        await reply.code(200).send({
          ok: true,              /** 删除成功标志 */
          deleted: true,         /** 已永久删除标记 */
          id: targetUserId,      /** 被删除的账号主键 ID */
        });
      } catch (thrownError: unknown) {
        await sendAuthRouteErrorOrRethrow(thrownError, reply);
      }
    });
  }

  /**
   * 启动阶段从数据库全量加载用户与未过期会话至同步解析缓存，并清理已过期会话行。
   */
  private async reloadCacheFromDb(): Promise<void> {
    const nowMs = Date.now();
    await this.ctx.db.execute('DELETE FROM auth_sessions WHERE expires_at <= ?', [nowMs]);

    const userRows = await this.ctx.db.findMany(schema.usersTable);
    this.userCache.clear();
    for (const userRow of userRows) {
      this.userCache.set(userRow.id, userRow);
    }

    const sessionRows = await this.ctx.db.findMany(schema.authSessionsTable);
    this.sessionCache.clear();
    for (const sessionRow of sessionRows) {
      if (sessionRow.expiresAt <= nowMs) {
        continue;
      }
      const ownerRow = this.userCache.get(sessionRow.userId);
      if (ownerRow === undefined || normalizeStoredUserStatus(ownerRow.status) !== 'active') {
        continue;
      }
      this.sessionCache.set(sessionRow.tokenHash, sessionRow);
    }
  }

  /**
   * 在事务内统计当前处于活跃状态的 boss_admin 账号数量。
   * @param tx 当前数据库事务会话。
   * @returns 活跃 boss_admin 账号数。
   */
  private async countActiveBossAdmins(tx: DbSession): Promise<number> {
    const adminRows = await tx.findMany(schema.usersTable, {
      where: { role: 'boss_admin', status: 'active' },
    });
    return adminRows.length;
  }

  /**
   * 解析当前鉴权上下文对应的用户偏好存储宿主行：
   * 若存在已登录账号 userId 则直取该活跃用户；若为本机回环或 boss_admin 令牌访问，
   * 按 created_at ASC 查找首位活跃 boss_admin 账号作为宿主载体；空库或无匹配时返回 undefined。
   * @param dbSession 数据库会话或事务句柄。
   * @param auth 已核验请求鉴权上下文。
   * @returns 目标用户行或 undefined。
   */
  private async resolvePreferenceTargetUser(
    dbSession: DbSession,
    auth: security.AuthContext,
  ): Promise<UserRow | undefined> {
    if (auth.userId !== undefined && auth.userId.length > 0) {
      const matchedUser = await dbSession.findOne(schema.usersTable, { id: auth.userId });
      if (matchedUser === undefined) return undefined;
      if (normalizeStoredUserStatus(matchedUser.status) !== 'active') return undefined;

      return matchedUser;
    }

    if (auth.isLocal || auth.role === 'boss_admin') {
      const adminRows = await dbSession.findMany(schema.usersTable, {
        where: { role: 'boss_admin', status: 'active' },    /** 仅匹配活跃 boss_admin 宿主 */
        orderBy: 'createdAt',                               /** 按创建时间排序 */
        orderDir: 'asc',                                    /** 升序取首位管理员 */
        limit: 1,                                           /** 仅需首位宿主账号 */
      });
      return adminRows[0];
    }

    return undefined;
  }

  /**
   * 校验指定 `${ip}:${username}` 键是否处于暴力破解锁定期（锁定中抛出 429 RATE_LIMITED）。
   * @param rateLimitKey 限流键。
   */
  private assertNotRateLimited(rateLimitKey: string): void {
    const state = this.loginFailureMap.get(rateLimitKey);
    if (state === undefined) return;

    const nowMs = Date.now();
    if (state.lockedUntil > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((state.lockedUntil - nowMs) / 1000));
      throw new AuthError(
        429,
        'RATE_LIMITED',
        `登录失败次数过多，请 ${String(retryAfterSec)} 秒后重试`,
        { retryAfterSec },
      );
    }
    if (state.lockedUntil > 0 && state.lockedUntil <= nowMs) {
      state.lockedUntil = 0;
    }
  }

  /**
   * 记录一次登录失败并在 15 分钟滑动窗口内累计达 5 次时触发 5 分钟锁定。
   * @param rateLimitKey 限流键。
   */
  private recordLoginFailure(rateLimitKey: string): void {
    const nowMs = Date.now();
    this.pruneRateLimitMapIfNeeded(nowMs);

    let state = this.loginFailureMap.get(rateLimitKey);
    if (state === undefined) {
      state = { failTimestamps: [], lockedUntil: 0 };
      this.loginFailureMap.set(rateLimitKey, state);
    }

    const windowStart = nowMs - LOGIN_WINDOW_MS;
    state.failTimestamps = state.failTimestamps.filter((ts) => ts >= windowStart);
    state.failTimestamps.push(nowMs);

    if (state.failTimestamps.length >= LOGIN_MAX_FAILURES) {
      state.lockedUntil = nowMs + LOGIN_LOCK_MS;
      state.failTimestamps = [];
    }
  }

  /**
   * 当内存限流表膨胀超过阈值时清理已过窗口且未锁定的陈旧键，防止内存无限增长。
   * @param nowMs 当前毫秒时间戳。
   */
  private pruneRateLimitMapIfNeeded(nowMs: number): void {
    if (this.loginFailureMap.size < MAX_RATE_LIMIT_KEYS) return;

    const windowStart = nowMs - LOGIN_WINDOW_MS;
    for (const [key, state] of this.loginFailureMap.entries()) {
      const activeFails = state.failTimestamps.filter((ts) => ts >= windowStart);
      if (state.lockedUntil <= nowMs && activeFails.length === 0) {
        this.loginFailureMap.delete(key);
      }
    }
  }

  /**
   * 从内存会话缓存中移除指定用户的全部会话（可选排除一个保留会话哈希）。
   * @param userId 目标用户主键 ID。
   * @param keepTokenHash 可选保留不清除的会话令牌摘要。
   */
  private evictCachedSessionsByUser(userId: string, keepTokenHash?: string): void {
    for (const [tokenHash, sessionRow] of this.sessionCache.entries()) {
      if (sessionRow.userId !== userId) {
        continue;
      }
      if (keepTokenHash !== undefined && tokenHash === keepTokenHash) {
        continue;
      }
      this.sessionCache.delete(tokenHash);
    }
  }

  /**
   * 同步更新内存会话缓存中指定用户的角色字段。
   * @param userId 目标用户主键 ID。
   * @param nextRole 新角色字符串。
   */
  private syncCachedSessionRole(userId: string, nextRole: string): void {
    for (const [tokenHash, sessionRow] of this.sessionCache.entries()) {
      if (sessionRow.userId !== userId) {
        continue;
      }
      this.sessionCache.set(tokenHash, { ...sessionRow, role: nextRole });
    }
  }

  /**
   * 异步后台删除单条已过期会话行（静默吞掉关库竞态异常）。
   * @param tokenHash 会话令牌摘要。
   */
  private scheduleDeleteSessionRow(tokenHash: string): void {
    if (this.disposed) return;

    void this.ctx.db.execute('DELETE FROM auth_sessions WHERE token_hash = ?', [tokenHash]).catch(() => undefined);
  }

  /**
   * 异步后台刷新单条会话的 last_used_at 时间戳（静默吞掉关库竞态异常）。
   * @param tokenHash 会话令牌摘要。
   * @param lastUsedAt 最新活跃毫秒时间戳。
   */
  private scheduleTouchSession(tokenHash: string, lastUsedAt: number): void {
    if (this.disposed) return;

    void this.ctx.db
      .updateWhere(schema.authSessionsTable, { lastUsedAt }, { tokenHash })
      .catch(() => undefined);
  }

  /**
   * 服务卸载时撤销已注入的 HTTP 会话解析器并清空全部内存缓存。
   */
  private dispose(): void {
    this.disposed = true;
    for (const server of this.boundServers) {
      server.setSessionTokenResolver(undefined);
    }
    this.boundServers.clear();
    this.userCache.clear();
    this.sessionCache.clear();
    this.loginFailureMap.clear();
  }
}

/**
 * 挂载 auth 插件并异步执行 `#762` schema_version 校验与缓存预热。
 * @param ctx Cordis 插件上下文。
 */
export async function apply(ctx: cordis.Context): Promise<void> {
  const service = new AuthService(ctx);
  await service.init();
}
