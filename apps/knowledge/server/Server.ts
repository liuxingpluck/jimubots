/**
 * 积木AI独立知识库 Fastify 5 HTTP 服务（`:30187`）：
 * 默认监听 `127.0.0.1:30187`（`trustProxy: false`），提供完整 `/api/kb/*` REST 接口与 `dist/knowledge/` 同源托管；
 * 原生实施 SEC-01（本机回环放行 / 远端恒定时间令牌强校验）、SEC-02（零密钥泄露）与 SEC-03（静态目录防穿越与符号链接越界拦截）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as fastifyMod from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as securityMod from '../../../src/utils/Security.ts';
import * as kbMarkdownMod from './markdown/index.ts';
import * as storeMod from './Store.ts';

/** 知识库独立服务名称标识。 */
export const KNOWLEDGE_SERVICE_NAME = 'jimubots-knowledge';

/** 知识库独立服务版本号。 */
export const KNOWLEDGE_VERSION = '0.8.007';

/** 知识库默认监听地址（仅限本机回环，防止触发防火墙弹窗）。 */
export const DEFAULT_KNOWLEDGE_HOST = '127.0.0.1';

/** 知识库默认专属服务端口。 */
export const DEFAULT_KNOWLEDGE_PORT = 30187;

/** 静态文件扩展名到标准 MIME 响应头映射表。 */
const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',                  /** HTML 页面文档 */
  '.js': 'application/javascript; charset=utf-8',       /** ES 模块脚本 */
  '.mjs': 'application/javascript; charset=utf-8',      /** ESM 模块脚本 */
  '.css': 'text/css; charset=utf-8',                    /** 样式表文件 */
  '.json': 'application/json; charset=utf-8',           /** JSON 数据文件 */
  '.svg': 'image/svg+xml',                              /** SVG 矢量图形 */
  '.png': 'image/png',                                  /** PNG 位图图片 */
  '.jpg': 'image/jpeg',                                 /** JPEG 位图图片 */
  '.jpeg': 'image/jpeg',                                /** JPEG 位图图片 */
  '.webp': 'image/webp',                                /** WebP 图片 */
  '.ico': 'image/x-icon',                               /** 网站图标 */
  '.woff2': 'font/woff2',                               /** WOFF2 字体文件 */
  '.map': 'application/json; charset=utf-8',            /** 源码映射文件 */
};

/** 标准化 HTTP 安全与业务异常。 */
export class KnowledgeHttpError extends Error {
  readonly statusCode: number;    /** HTTP 状态码 */
  readonly code: string;          /** 结构化错误编码 */

  /**
   * 构造知识库 HTTP 异常。
   * @param statusCode HTTP 状态码。
   * @param code 结构化错误编码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'KnowledgeHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 知识库角色令牌配置项（支持为受限角色或协作者分配独立访问令牌与权限边界）。 */
export interface KnowledgeRoleTokenConfig {
  readonly token: string;                                                /** 独立访问令牌明文（服务端恒定时间校验） */
  readonly role: Exclude<securityMod.AuthRole, 'anonymous'>;             /** 令牌对应角色（boss_admin / member / guest / worker_relay） */
  readonly userId?: string;                                              /** 可选绑定用户 ID */
  readonly allowedWorkspaces?: readonly string[];                        /** 可选工作区白名单 */
  readonly allowedTags?: readonly string[];                              /** 可选标签白名单 */
}

/** 请求鉴权判定上下文。 */
export interface KnowledgeAuthContext {
  readonly verified: boolean;                        /** 是否已通过本机回环或远端令牌校验 */
  readonly isLocal: boolean;                         /** 是否源自本机回环地址 */
  readonly reason: string;                           /** 鉴权判定原因编码 */
  readonly role: securityMod.AuthRole;               /** 当前请求鉴权角色 */
  readonly userId?: string;                          /** 可选登录用户主键 ID */
  readonly allowedWorkspaces?: readonly string[];    /** 可选受限工作区白名单 */
  readonly allowedTags?: readonly string[];          /** 可选受限标签白名单 */
}

/** 鉴权校验入参。 */
export interface VerifyAuthInput {
  readonly remoteAddress: string | undefined;                /** 套接字真实远端地址 */
  readonly authHeader: string | undefined;                   /** Authorization 请求头原文 */
  readonly tokenHeader: string | undefined;                  /** x-jimu-token 请求头原文 */
  readonly configuredToken: string;                          /** 服务端配置的远端访问令牌 */
  readonly roleTokens?: readonly KnowledgeRoleTokenConfig[]; /** 可选多角色独立访问令牌列表 */
  readonly proxiedHeader?: string | undefined;               /** 可选主服务代理网关标记头（x-jimu-proxied） */
  readonly gatewayAuthHeader?: string | undefined;           /** 可选网关鉴权断言头（x-jimu-gateway-auth） */
  readonly gatewaySigHeader?: string | undefined;            /** 可选网关 HMAC-SHA256 签名头（x-jimu-gateway-sig） */
  readonly nowMs?: number;                                   /** 可选当前时间戳（测试时钟漂移校验用） */
}

/** 知识库 HTTP 服务构造配置项。 */
export interface KnowledgeServerOptions {
  readonly store: storeMod.KnowledgeStore;                                    /** 知识库独立存储引擎实例 */
  readonly host: string;                                                      /** HTTP 监听主机地址 */
  readonly port: number;                                                      /** HTTP 监听端口（支持 0 作为测试临时端口） */
  readonly token: string;                                                     /** 远端访问固定令牌 */
  readonly dataDirName: string;                                               /** 数据目录显示名 */
  readonly webDistDir?: string;                                               /** 可选静态前端目录覆盖路径 */
  readonly roleTokens?: readonly KnowledgeRoleTokenConfig[];                  /** 可选多角色访问令牌配置 */
  readonly resolveRequestAuth?: (httpRequest: FastifyRequest) => KnowledgeAuthContext; /** 可选自定义鉴权解析钩子 */
  readonly onShutdownRequested?: () => void;                                  /** 收到 /api/kb/admin/shutdown 后的外部通知钩子 */
}

/** GET /api/kb/docs 查询参数定义。 */
interface DocsQuerystring {
  q?: string;                     /** 空格分词模糊检索词 */
  tags?: string | string[];       /** 多标签过滤（逗号分隔或重复传参） */
  tag?: string;                   /** 单标签过滤兼容参数 */
  docType?: string;               /** 文档类型过滤（markdown / canvas / tutorial） */
  pinned?: string;                /** 置顶状态过滤（true / false / 1 / 0） */
  status?: string;                /** 状态过滤（active / archived / all） */
  limit?: string;                 /** 最大返回条数 */
}

/** GET /api/kb/graph 与 /api/knowledge/graph 查询参数定义。 */
interface GraphQuerystring {
  tag?: string;                   /** 可选子图标签过滤 */
  includeTagEdges?: string;       /** 是否包含稀疏同标签弱关联边（true / false） */
  limit?: string;                 /** 可选最大节点数上限别名 */
  maxNodes?: string;              /** 可选最大节点数上限 */
  maxEdges?: string;              /** 可选最大边数上限 */
}

/** DELETE /api/kb/links 与 /api/knowledge/links 查询参数兜底定义。 */
interface DeleteLinkQuerystring {
  id?: string;                    /** 可选边主键 ID */
  srcUrn?: string;                /** 可选来源 URN */
  dstUrn?: string;                /** 可选目标 URN */
  linkType?: string;              /** 可选边类型 */
}

/** 静态路径解析判定结果。 */
type StaticResolveOutcome =
  | { readonly status: 'ok'; readonly filePath: string }
  | { readonly status: 'not_built' }
  | { readonly status: 'traversal' }
  | { readonly status: 'not_found' };

/**
 * 判断套接字远端地址是否属于本机回环地址。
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
 * 恒定时间比对两个令牌字符串，杜绝时序侧信道泄露（SEC-01 / SEC-02）。
 * @param actualToken 客户端传入令牌。
 * @param expectedToken 服务端配置令牌。
 * @returns 字节完全相等返回 true。
 */
function constantTimeTokenEqual(actualToken: string, expectedToken: string): boolean {
  const actualBuf = Buffer.from(actualToken, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * 读取 HTTP 请求头单值文本。
 * @param rawHeader Fastify 原始请求头值。
 * @returns 单值文本或 undefined。
 */
function getSingleHeaderValue(rawHeader: string | string[] | undefined): string | undefined {
  if (typeof rawHeader === 'string') return rawHeader;
  if (Array.isArray(rawHeader)) return rawHeader[0];

  return undefined;
}

/**
 * 从请求头提取访问令牌（优先 `Authorization: Bearer <token>`，其次 `x-jimu-token`）。
 * @param authHeader Authorization 头原文。
 * @param tokenHeader x-jimu-token 头原文。
 * @returns 提取的令牌字符串或空串。
 */
function extractClientToken(
  authHeader: string | undefined,
  tokenHeader: string | undefined,
): string {
  if (authHeader !== undefined && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim();
  }
  if (tokenHeader !== undefined) return tokenHeader.trim();

  return '';
}

/**
 * 执行 SEC-01 鉴权核验：
 * - 一旦检测到主服务反向代理网关头（`x-jimu-proxied` / `x-jimu-gateway-auth` / `x-jimu-gateway-sig`），
 *   严禁回落到本机回环 `boss_admin` 分支！必须严格通过 HMAC-SHA256 签名与 60s 时钟偏移核验并精确还原真实角色；
 * - 若显式携带令牌且命中多角色 `roleTokens` 配置，优先按对应受限角色签发上下文；
 * - 本机回环免令牌默认按 `boss_admin` 放行；
 * - 远端请求必须携带恒定时间匹配的主令牌或角色令牌，未配置或错配一律 401 拒绝。
 * @param input 鉴权核验入参对象。
 * @returns 鉴权结果上下文。
 */
export function verifyRequestAuth(input: VerifyAuthInput): KnowledgeAuthContext {
  const localOrigin = isLocalAddress(input.remoteAddress);

  //G P0-1：一旦出现代理网关头，绝不允许回落到 localOrigin -> boss_admin，必须严格验签还原真实角色。
  const hasGatewayHeader =
    (input.proxiedHeader !== undefined && input.proxiedHeader.trim().length > 0)
    || (input.gatewayAuthHeader !== undefined && input.gatewayAuthHeader.trim().length > 0)
    || (input.gatewaySigHeader !== undefined && input.gatewaySigHeader.trim().length > 0);
  if (hasGatewayHeader) {
    const gatewayResult = securityMod.verifyKnowledgeGatewayAuth({
      proxiedHeader: input.proxiedHeader,
      gatewayAuthHeader: input.gatewayAuthHeader,
      gatewaySigHeader: input.gatewaySigHeader,
      serverToken: input.configuredToken,
      isLocalOrigin: localOrigin,
      nowMs: input.nowMs,
    });
    if (!gatewayResult.ok) {
      return {
        verified: false,
        isLocal: false,
        reason: gatewayResult.reason,
        role: 'anonymous',
      };
    }
    return {
      verified: true,
      isLocal: false,
      reason: `gateway_${gatewayResult.payload.role}`,
      role: gatewayResult.payload.role,
      userId: gatewayResult.payload.userId,
      allowedWorkspaces: gatewayResult.payload.allowedWorkspaces,
      allowedTags: gatewayResult.payload.allowedTags,
    };
  }

  const providedToken = extractClientToken(input.authHeader, input.tokenHeader);

  if (providedToken.length > 0 && input.roleTokens !== undefined && input.roleTokens.length > 0) {
    for (const roleCfg of input.roleTokens) {
      const candidateToken = roleCfg.token.trim();
      if (candidateToken.length > 0 && constantTimeTokenEqual(providedToken, candidateToken)) {
        return {
          verified: true,
          isLocal: localOrigin,
          reason: `role_token_${roleCfg.role}`,
          role: roleCfg.role,
          userId: roleCfg.userId,
          allowedWorkspaces: roleCfg.allowedWorkspaces,
          allowedTags: roleCfg.allowedTags,
        };
      }
    }
  }

  if (localOrigin) {
    return {
      verified: true,             /** 本机回环免令牌放行 */
      isLocal: true,              /** 来源为本机回环 */
      reason: 'local_loopback',   /** 放行原因 */
      role: 'boss_admin',         /** 本机回环默认管理员角色 */
    };
  }

  const expectedToken = input.configuredToken.trim();
  const hasRoleTokens = input.roleTokens !== undefined && input.roleTokens.length > 0;
  //G 远端请求时若主令牌与角色令牌均未配置，一律 401 拒绝以杜绝裸奔。
  if (expectedToken.length === 0 && !hasRoleTokens) {
    return {
      verified: false,                /** 未配置远端令牌 */
      isLocal: false,                 /** 来源为远端地址 */
      reason: 'remote_token_unset',   /** 拒绝原因 */
      role: 'anonymous',              /** 匿名未核验 */
    };
  }

  if (expectedToken.length > 0 && providedToken.length > 0 && constantTimeTokenEqual(providedToken, expectedToken)) {
    return {
      verified: true,             /** 远端令牌校验通过 */
      isLocal: false,             /** 来源为远端地址 */
      reason: 'token_verified',   /** 放行原因 */
      role: 'boss_admin',         /** 主令牌对应管理员角色 */
    };
  }

  return {
    verified: false,           /** 令牌缺失或不匹配 */
    isLocal: false,            /** 来源为远端地址 */
    reason: 'invalid_token',   /** 拒绝原因 */
    role: 'anonymous',         /** 匿名未核验 */
  };
}

/**
 * 强校验请求已通过 SEC-01 身份核验，失败抛出 401 异常且绝不泄露令牌内容。
 * @param authContext 鉴权结果上下文。
 */
export function requireVerified(authContext: KnowledgeAuthContext): void {
  if (!authContext.verified) {
    throw new KnowledgeHttpError(401, 'SEC-01', `未通过身份核验，拒绝访问（${authContext.reason}）`);
  }
}

/**
 * 强校验请求具备知识库写权限（仅 `boss_admin` 与 `member` 可写，匿名返 401，`guest`/`worker_relay` 返 403）。
 * @param authContext 鉴权结果上下文。
 */
export function requireWriteRole(authContext: KnowledgeAuthContext): void {
  requireVerified(authContext);
  if (authContext.role !== 'boss_admin' && authContext.role !== 'member') {
    throw new KnowledgeHttpError(403, 'FORBIDDEN_ROLE', `当前角色无写权限：${authContext.role}`);
  }
}

/**
 * 强校验请求具备管理员权限（仅 `boss_admin` 放行，匿名返 401，其他已核验角色返 403）。
 * @param authContext 鉴权结果上下文。
 */
export function requireBossAdminRole(authContext: KnowledgeAuthContext): void {
  requireVerified(authContext);
  if (authContext.role !== 'boss_admin') {
    throw new KnowledgeHttpError(403, 'FORBIDDEN_ROLE', `仅管理员角色允许此操作：${authContext.role}`);
  }
}

/**
 * 基于当前鉴权上下文构造单篇文档可读性裁剪函数（确保受限角色无法读取私密或越界文档）。
 * @param authContext 当前请求鉴权上下文。
 * @returns 文档可读性判定回调。
 */
function buildCanReadDocPredicate(
  authContext: KnowledgeAuthContext,
): (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean {
  return (doc) =>
    kbMarkdownMod.canAuthReadKnowledgeDoc({
      role: authContext.role,
      userId: authContext.userId,
      allowedWorkspaces: authContext.allowedWorkspaces,
      allowedTags: authContext.allowedTags,
      doc,
    });
}

/**
 * 校验并提取路径参数中的文档 ID（严格触发 SEC-03 非法路径/穿越 chars 拦截）。
 * @param rawParams Fastify 路径参数对象。
 * @returns 去空白后的合法文档 ID。
 */
function readRequiredDocId(rawParams: unknown): string {
  const paramRecord = rawParams as Record<string, unknown> | null;
  const rawDocId = paramRecord?.id;
  if (typeof rawDocId !== 'string' || rawDocId.trim().length === 0) {
    throw new KnowledgeHttpError(400, 'BAD_INPUT', '缺少有效的文档 ID');
  }
  const validated = kbMarkdownMod.validateSafeDocIdentifier({ docId: rawDocId.trim() });
  return validated.docId;
}

/**
 * 校验 JSON 请求体必须为非数组普通对象。
 * @param rawBody 请求体对象。
 * @param allowEmpty 是否允许 undefined/null 回退为空对象。
 * @returns 键值对象。
 */
function readObjectBody(rawBody: unknown, allowEmpty: boolean): Record<string, unknown> {
  if (rawBody === undefined || rawBody === null) {
    if (allowEmpty) return {};

    throw new KnowledgeHttpError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
  }
  if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new KnowledgeHttpError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
  }
  return rawBody as Record<string, unknown>;
}

/**
 * 解析查询参数中的可选布尔值（支持 `true/1` 与 `false/0`）。
 * @param rawValue 原始字符串值。
 * @param paramName 参数名称。
 * @returns 布尔值或 undefined。
 */
function parseOptionalBooleanQuery(rawValue: string | undefined, paramName: string): boolean | undefined {
  if (rawValue === undefined) return undefined;

  const lowerVal = rawValue.trim().toLowerCase();
  if (lowerVal.length === 0) return undefined;
  if (lowerVal === 'true' || lowerVal === '1') return true;
  if (lowerVal === 'false' || lowerVal === '0') return false;

  throw new KnowledgeHttpError(400, 'BAD_INPUT', `查询参数 ${paramName} 必须为 true 或 false`);
}

/**
 * 解析查询参数中的可选整数限额。
 * @param rawValue 原始字符串值。
 * @param paramName 参数名称。
 * @returns 正整数或 undefined。
 */
function parseOptionalLimitQuery(rawValue: string | undefined, paramName: string): number | undefined {
  if (rawValue === undefined || rawValue.trim().length === 0) return undefined;

  const parsedNum = Number(rawValue.trim());
  if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
    throw new KnowledgeHttpError(400, 'BAD_INPUT', `查询参数 ${paramName} 必须为正整数`);
  }
  return parsedNum;
}

/**
 * 解析查询参数中的多标签列表（兼容 `tags=a,b`、重复 `tags=a&tags=b` 及 `tag=a`）。
 * @param rawTags `tags` 查询参数。
 * @param rawSingleTag `tag` 兼容查询参数。
 * @returns 拆分后的原始标签数组或 undefined。
 */
function parseTagsQuery(
  rawTags: string | string[] | undefined,
  rawSingleTag: string | undefined,
): string[] | undefined {
  const collectedTags: string[] = [];
  if (typeof rawTags === 'string') {
    for (const tagPiece of rawTags.split(',')) {
      if (tagPiece.trim().length > 0) {
        collectedTags.push(tagPiece.trim());
      }
    }
  }
  if (Array.isArray(rawTags)) {
    for (const tagEntry of rawTags) {
      for (const tagPiece of tagEntry.split(',')) {
        if (tagPiece.trim().length > 0) {
          collectedTags.push(tagPiece.trim());
        }
      }
    }
  }
  if (typeof rawSingleTag === 'string' && rawSingleTag.trim().length > 0) {
    collectedTags.push(rawSingleTag.trim());
  }
  if (collectedTags.length === 0) return undefined;

  return collectedTags;
}

/**
 * 解析默认静态前端构建目录（兼容单二进制同级 `knowledge/` 与仓根 `dist/knowledge/`）。
 * @returns 静态前端目录绝对路径。
 */
export function resolveDefaultWebDistDir(): string {
  const execSiblingDir = path.join(path.dirname(process.execPath), 'knowledge');
  if (fs.existsSync(path.join(execSiblingDir, 'index.html'))) {
    return execSiblingDir;
  }
  return path.resolve(import.meta.dirname, '..', '..', '..', 'dist', 'knowledge');
}

/**
 * 检测原始 URL 路径是否包含路径穿越、空字节、反斜杠或盘符特征（SEC-03）。
 * @param rawUrlPath 原始 URL 路径部分（不含 query）。
 * @returns 命中恶意穿越特征返回 true。
 */
function hasRawTraversalPattern(rawUrlPath: string): boolean {
  if (rawUrlPath.includes('\0') || rawUrlPath.includes('\\')) return true;

  const lowerRaw = rawUrlPath.toLowerCase();
  if (
    lowerRaw.includes('%00')
    || lowerRaw.includes('%5c')
    || lowerRaw.includes('%2e%2e')
    || lowerRaw.includes('%2e.')
    || lowerRaw.includes('.%2e')
  ) {
    return true;
  }

  let decodedPath = rawUrlPath;
  try {
    decodedPath = decodeURIComponent(rawUrlPath);
  } catch {
    return true;
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) return true;
  if (/^[A-Za-z]:/u.test(decodedPath.replace(/^\/+/u, ''))) return true;

  const pathSegments = decodedPath.split('/');
  for (const segment of pathSegments) {
    if (segment === '..') return true;
  }
  return false;
}

/**
 * SEC-03 安全解析静态文件路径：拦截 `..`/编码穿越/反斜杠/盘符，并对命中文件执行 `realpath` 符号链接边界校验。
 * @param input 静态目录与请求相对路径。
 * @returns 静态资源解析状态（ok / not_built / traversal / not_found）。
 */
export function resolveSafeStaticAsset(input: {
  readonly staticRoot: string;     /** 静态前端产物根目录 */
  readonly requestPath: string;    /** 请求的相对文件路径 */
}): StaticResolveOutcome {
  if (hasRawTraversalPattern(input.requestPath)) {
    return { status: 'traversal' };
  }

  let decodedRelPath = input.requestPath;
  try {
    decodedRelPath = decodeURIComponent(input.requestPath);
  } catch {
    return { status: 'traversal' };
  }

  const cleanRelPath = decodedRelPath.replace(/^\/+/u, '');
  if (cleanRelPath.length === 0) return { status: 'not_found' };

  const resolvedRoot = path.resolve(input.staticRoot);
  if (!fs.existsSync(resolvedRoot) || !fs.existsSync(path.join(resolvedRoot, 'index.html'))) {
    return { status: 'not_built' };
  }

  const candidatePath = path.resolve(resolvedRoot, cleanRelPath);
  if (candidatePath === resolvedRoot || !candidatePath.startsWith(resolvedRoot + path.sep)) {
    return { status: 'traversal' };
  }
  if (!fs.existsSync(candidatePath)) return { status: 'not_found' };

  //G 校验真实路径（realpath），彻底拦截目录内指向外部的符号链接穿越。
  const realRootPath = fs.realpathSync(resolvedRoot);
  const realTargetPath = fs.realpathSync(candidatePath);
  if (realTargetPath === realRootPath || !realTargetPath.startsWith(realRootPath + path.sep)) {
    return { status: 'traversal' };
  }
  if (fs.statSync(realTargetPath).isDirectory()) return { status: 'not_found' };

  return { status: 'ok', filePath: realTargetPath };
}

/**
 * 根据文件扩展名返回标准 MIME 响应头。
 * @param filePath 磁盘文件路径。
 * @returns MIME 类型字符串。
 */
function getMimeTypeForPath(filePath: string): string {
  const fileExt = path.extname(filePath).toLowerCase();
  return STATIC_MIME_TYPES[fileExt] ?? 'application/octet-stream';
}

/**
 * 积木AI独立知识库 Fastify 5 服务类。
 */
export class KnowledgeServer {
  private readonly serverOptions: KnowledgeServerOptions;    /** 服务配置参数 */
  private readonly kbStore: storeMod.KnowledgeStore;         /** 独立知识库存储引擎 */
  private readonly fastifyApp: FastifyInstance;              /** 底层 Fastify 5 实例 */
  private readonly webDistDir: string;                       /** 前端静态产物根目录 */
  private boundPort: number;                                 /** 实际绑定的监听端口 */
  private isListening = false;                               /** 是否正在监听标记 */
  private isClosing = false;                                 /** 防止重入关闭标记 */

  /**
   * 构造知识库 HTTP 服务并挂载全部 REST API 与安全静态托管路由。
   * @param options 服务配置对象。
   */
  constructor(options: KnowledgeServerOptions) {
    this.serverOptions = options;
    this.kbStore = options.store;
    this.boundPort = options.port;
    this.webDistDir = options.webDistDir ?? resolveDefaultWebDistDir();
    //G 强制关闭 trustProxy，防止远端伪造 X-Forwarded-For 绕过本机回环判定；优雅关闭时立即断开空闲连接。
    this.fastifyApp = fastifyMod.fastify({
      logger: false,
      trustProxy: false,
      forceCloseConnections: 'idle',
    });
    this.registerRoutes();
  }

  /**
   * 获取当前绑定的端口号。
   * @returns 监听端口号。
   */
  getPort(): number {
    return this.boundPort;
  }

  /**
   * 获取底层 Fastify 实例（供无端口 inject 测试使用）。
   * @returns FastifyInstance 实例。
   */
  getFastify(): FastifyInstance {
    return this.fastifyApp;
  }

  /**
   * 从 HTTP 请求构建 SEC-01 鉴权上下文（支持自定义解析钩子与多角色令牌）。
   * @param httpRequest Fastify 请求对象。
   * @returns 鉴权判定结果。
   */
  getRequestAuth(httpRequest: FastifyRequest): KnowledgeAuthContext {
    if (this.serverOptions.resolveRequestAuth !== undefined) {
      return this.serverOptions.resolveRequestAuth(httpRequest);
    }
    return verifyRequestAuth({
      remoteAddress: httpRequest.ip,
      authHeader: getSingleHeaderValue(httpRequest.headers.authorization),
      tokenHeader: getSingleHeaderValue(httpRequest.headers['x-jimu-token']),
      configuredToken: this.serverOptions.token,
      roleTokens: this.serverOptions.roleTokens,
      proxiedHeader: getSingleHeaderValue(httpRequest.headers[securityMod.KNOWLEDGE_GATEWAY_PROXIED_HEADER]),
      gatewayAuthHeader: getSingleHeaderValue(httpRequest.headers[securityMod.KNOWLEDGE_GATEWAY_AUTH_HEADER]),
      gatewaySigHeader: getSingleHeaderValue(httpRequest.headers[securityMod.KNOWLEDGE_GATEWAY_SIG_HEADER]),
    });
  }

  /**
   * 校验当前请求对指定 URN 若指向知识库文档，则目标文档必须存在且调用者具备可读权限；
   * 非 `boss_admin` 时不存在与无权读取统一返回相同 403，彻底消除存在性 Oracle。
   * @param input 目标 URN 与当前鉴权上下文。
   */
  private assertCanBindUrn(input: {
    readonly urn: string;
    readonly auth: KnowledgeAuthContext;
  }): void {
    if (input.auth.role === 'boss_admin') return;

    const parsedUrn = kbMarkdownMod.parseTriadUrnSafe({ urn: input.urn });
    if (parsedUrn === undefined) {
      throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权操作目标受限知识文档的关联边');
    }
    if (parsedUrn.kind !== 'kb') return;

    const canRead = buildCanReadDocPredicate(input.auth);
    const targetDoc = this.kbStore.getDoc({ id: parsedUrn.entityId });
    if (targetDoc === undefined || !canRead(this.toBacklinkSnapshot(targetDoc))) {
      throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权操作目标受限知识文档的关联边');
    }
  }

  /**
   * 校验一对关联边两端 URN 的绑定/解绑权限：
   * 非 `boss_admin` 时至少一端必须为当前用户有权访问且存在的 `jimu://kb/<id>` 文档，
   * 严禁绑定/解绑双非知识库实体或探测/越权绑定私密/不存在文档。
   * @param input 来源 URN、目标 URN 与当前鉴权上下文。
   */
  private assertCanBindUrnPair(input: {
    readonly srcUrn: string;
    readonly dstUrn: string;
    readonly auth: KnowledgeAuthContext;
  }): void {
    if (input.auth.role === 'boss_admin') return;

    const parsedSrc = kbMarkdownMod.parseTriadUrnSafe({ urn: input.srcUrn });
    const parsedDst = kbMarkdownMod.parseTriadUrnSafe({ urn: input.dstUrn });
    if (parsedSrc === undefined || parsedDst === undefined) {
      throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权操作目标受限知识文档的关联边');
    }
    if (parsedSrc.kind !== 'kb' && parsedDst.kind !== 'kb') {
      throw new KnowledgeHttpError(403, 'FORBIDDEN_ROLE', '非管理员仅允许操作关联至自身可读知识文档的边');
    }
    this.assertCanBindUrn({ urn: input.srcUrn, auth: input.auth });
    this.assertCanBindUrn({ urn: input.dstUrn, auth: input.auth });
  }

  /**
   * 校验并归一化非管理员提交的文档 `meta` 与 `tags`：
   * 强制覆写 `meta.ownerId` 为当前用户 ID（防止冒名归属），并校验工作区与标签完全落在允许边界内，越界返回 403。
   * @param input 鉴权上下文、拟写入元数据、拟写入标签与可选既有元数据。
   * @returns 校验并收口后的安全元数据对象。
   */
  private enforceMemberDocScope(input: {
    readonly auth: KnowledgeAuthContext;
    readonly rawMeta: unknown;
    readonly tags: readonly string[] | undefined;
    readonly existingMeta?: Record<string, unknown>;
  }): Record<string, unknown> | undefined {
    let parsedMeta: Record<string, unknown> | undefined;
    if (input.rawMeta !== undefined) {
      if (typeof input.rawMeta !== 'object' || input.rawMeta === null || Array.isArray(input.rawMeta)) {
        throw new KnowledgeHttpError(400, 'BAD_INPUT', 'meta 必须为普通 JSON 对象');
      }
      parsedMeta = { ...(input.rawMeta as Record<string, unknown>) };
    }
    if (input.auth.role === 'boss_admin') return parsedMeta;

    const effectiveMeta: Record<string, unknown> = {
      ...(input.existingMeta ?? {}),
      ...(parsedMeta ?? {}),
    };
    const cleanUserId = (input.auth.userId ?? '').trim();
    if (cleanUserId.length > 0) {
      effectiveMeta.ownerId = cleanUserId;
    }
    if (cleanUserId.length === 0) {
      delete effectiveMeta.ownerId;
    }

    if (input.auth.allowedWorkspaces !== undefined) {
      let docWorkspace = '';
      if (typeof effectiveMeta.workspace === 'string') {
        docWorkspace = effectiveMeta.workspace.trim();
      }
      if (docWorkspace.length > 0 && !input.auth.allowedWorkspaces.includes(docWorkspace)) {
        throw new KnowledgeHttpError(403, 'FORBIDDEN_WORKSPACE', '无权在目标工作区写入知识文档');
      }
      if (effectiveMeta.visibility === 'workspace' && docWorkspace.length === 0) {
        throw new KnowledgeHttpError(403, 'FORBIDDEN_WORKSPACE', '受限成员缺少有效授权工作区标识');
      }
    }

    const canRead = buildCanReadDocPredicate(input.auth);
    const scopeCheckSnap: kbMarkdownMod.BacklinkDocSnapshot = {
      id: 'scope_check',
      title: 'scope_check',
      docType: 'markdown',
      status: 'active',
      content: '',
      tags: input.tags ?? [],
      meta: effectiveMeta,
    };
    if (!canRead(scopeCheckSnap)) {
      throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '文档工作区、可见性或标签超出当前角色授权范围');
    }
    return effectiveMeta;
  }

  /**
   * 对 409 乐观锁冲突附带的 `currentDoc.backlinks` 执行二次权限过滤兜底，绝不向受限角色泄露私密反链。
   * @param error 捕获的存储层异常。
   * @param canReadDoc 文档可读权限裁剪回调。
   * @returns 过滤后的安全异常对象。
   */
  private sanitizeConflictError(
    error: storeMod.KnowledgeStoreError,
    canReadDoc: ((doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean) | undefined,
  ): storeMod.KnowledgeStoreError {
    if (canReadDoc === undefined || error.statusCode !== 409 || error.currentDoc === undefined) {
      return error;
    }
    const safeBacklinks = error.currentDoc.backlinks.filter((blItem) => {
      const sourceDoc = this.kbStore.getDoc({ id: blItem.id, strictIntegrity: false });
      if (sourceDoc === undefined) return false;

      return canReadDoc(this.toBacklinkSnapshot(sourceDoc));
    });
    return new storeMod.KnowledgeStoreError(error.statusCode, error.code, error.message, {
      currentUpdatedAt: error.currentUpdatedAt,
      currentDoc: {
        ...error.currentDoc,
        backlinks: safeBacklinks,
      },
    });
  }

  /**
   * 将完整文档记录映射为权限判定快照。
   * @param doc 文档记录。
   * @returns 轻量文档快照。
   */
  private toBacklinkSnapshot(doc: storeMod.KbDocRecord): kbMarkdownMod.BacklinkDocSnapshot {
    return {
      id: doc.id,
      title: doc.title,
      docType: doc.docType,
      status: doc.status,
      content: doc.content,
      tags: doc.tags,
      meta: doc.meta,
    };
  }

  /**
   * 启动 HTTP 监听并返回实际绑定的 host 与 port。
   * @returns 实际监听地址与端口。
   */
  async start(): Promise<{ readonly host: string; readonly port: number }> {
    if (this.isListening) {
      return { host: this.serverOptions.host, port: this.boundPort };
    }

    await this.fastifyApp.listen({
      host: this.serverOptions.host,
      port: this.serverOptions.port,
    });
    const boundAddress = this.fastifyApp.server.address();
    if (boundAddress !== null && typeof boundAddress !== 'string') {
      this.boundPort = boundAddress.port;
    }
    this.isListening = true;
    return { host: this.serverOptions.host, port: this.boundPort };
  }

  /**
   * 优雅关闭 Fastify 监听套接字并释放 SQLite WAL 连接句柄。
   */
  async close(): Promise<void> {
    if (this.isClosing) return;

    this.isClosing = true;
    this.isListening = false;
    try {
      await this.fastifyApp.close();
    } finally {
      this.kbStore.close();
    }
  }

  /**
   * 统一将路由异常映射为结构化 JSON 响应（绝不回显令牌等敏感信息）。
   * @param thrownError 捕获的异常对象。
   * @param httpReply Fastify 响应句柄。
   */
  private handleRouteError(thrownError: unknown, httpReply: FastifyReply): void {
    if (thrownError instanceof KnowledgeHttpError) {
      void httpReply.code(thrownError.statusCode).send({
        ok: false,
        code: thrownError.code,
        error: thrownError.message,
      });
      return;
    }
    if (
      thrownError instanceof securityMod.SecurityError
      || thrownError instanceof kbMarkdownMod.KnowledgeMarkdownStorageError
      || thrownError instanceof kbMarkdownMod.BacklinkIndexError
    ) {
      void httpReply.code(thrownError.statusCode).send({
        ok: false,
        code: thrownError.code,
        error: thrownError.message,
      });
      return;
    }
    if (thrownError instanceof storeMod.KnowledgeStoreError) {
      void httpReply.code(thrownError.statusCode).send({
        ok: false,
        code: thrownError.code,
        error: thrownError.message,
        ...(thrownError.currentUpdatedAt !== undefined && {
          updatedAt: thrownError.currentUpdatedAt,
          currentUpdatedAt: thrownError.currentUpdatedAt,
        }),
        ...(thrownError.currentDoc !== undefined && { doc: thrownError.currentDoc }),
      });
      return;
    }

    let statusCode = 500;
    if (typeof thrownError === 'object' && thrownError !== null) {
      const errorMeta = thrownError as { statusCode?: unknown };
      if (typeof errorMeta.statusCode === 'number' && errorMeta.statusCode >= 400 && errorMeta.statusCode < 500) {
        statusCode = errorMeta.statusCode;
      }
    }

    let errorMessage = String(thrownError);
    if (thrownError instanceof Error) {
      errorMessage = thrownError.message;
    }
    void httpReply.code(statusCode).send({ ok: false, error: errorMessage });
  }

  /**
   * 安全托管静态资源文件（包含 403 SEC-03 穿越拦截、503 未构建提示与 404 缺失处理）。
   * @param relativePath 相对静态根目录的路径。
   * @param httpReply Fastify 响应句柄。
   * @returns FastifyReply 响应对象。
   */
  private sendStaticAsset(relativePath: string, httpReply: FastifyReply): FastifyReply {
    const resolveOutcome = resolveSafeStaticAsset({
      staticRoot: this.webDistDir,
      requestPath: relativePath,
    });
    if (resolveOutcome.status === 'traversal') {
      return httpReply.code(403).send({
        ok: false,
        code: 'SEC-03',
        error: '禁止越界访问静态资源目录之外的文件',
      });
    }
    if (resolveOutcome.status === 'not_built') {
      return httpReply.code(503).send({
        ok: false,
        code: 'WEB_NOT_BUILT',
        error: '知识库前端资源尚未构建，请先构建 dist/knowledge/ 后刷新访问',
      });
    }
    if (resolveOutcome.status === 'not_found') {
      return httpReply.code(404).send({
        ok: false,
        code: 'NOT_FOUND',
        error: '请求的静态资源不存在',
      });
    }

    const fileBytes = fs.readFileSync(resolveOutcome.filePath);
    const mimeType = getMimeTypeForPath(resolveOutcome.filePath);
    return httpReply.type(mimeType).send(fileBytes);
  }

  /**
   * 挂载全部知识库 REST API 与同源静态资源路由。
   */
  private registerRoutes(): void {
    this.fastifyApp.setErrorHandler((thrownError, _req, httpReply) => {
      this.handleRouteError(thrownError, httpReply);
    });

    //G 未命中常规路由时仍检查原始 URL 是否携带目录穿越特征，确保 SEC-03 统一返回 403。
    this.fastifyApp.setNotFoundHandler((httpRequest, httpReply) => {
      const rawPathname = (httpRequest.raw.url ?? httpRequest.url).split('?')[0] ?? '';
      if (!rawPathname.startsWith('/api/') && hasRawTraversalPattern(rawPathname)) {
        return httpReply.code(403).send({ ok: false, code: 'SEC-03', error: '禁止在静态资源路径中使用目录穿越片段' });
      }
      return httpReply.code(404).send({ ok: false, code: 'NOT_FOUND', error: '请求的接口或资源不存在' });
    });

    //G 入口级守卫：本机回环 Host/Origin/Sec-Fetch-Site 核验（V2/V3 阻断 DNS Rebinding 与 CSRF）+ 静态路径穿越拦截（SEC-03）。
    this.fastifyApp.addHook('onRequest', async (httpRequest) => {
      const rawSocket = httpRequest.raw.socket as { readonly localPort?: number } | undefined;
      securityMod.assertLoopbackRequestTrusted({
        auth: this.getRequestAuth(httpRequest),
        method: httpRequest.method,
        hostHeader: getSingleHeaderValue(httpRequest.headers.host),
        originHeader: getSingleHeaderValue(httpRequest.headers.origin),
        fetchSiteHeader: getSingleHeaderValue(httpRequest.headers['sec-fetch-site']),
        boundPort: this.boundPort,
        allowSyntheticInjectHost: rawSocket?.localPort === undefined,
      });
      const rawPathname = (httpRequest.raw.url ?? httpRequest.url).split('?')[0] ?? '';
      if (!rawPathname.startsWith('/api/') && hasRawTraversalPattern(rawPathname)) {
        throw new KnowledgeHttpError(403, 'SEC-03', '禁止在静态资源路径中使用目录穿越片段');
      }
    });

    const apiPrefixes = ['/api/kb', '/api/knowledge'] as const;

    //M 1. 健康探针（/api/kb/health 与 /api/knowledge/health 双前缀对齐，无需鉴权，不含任何密钥信息）。
    for (const apiPrefix of apiPrefixes) {
      this.fastifyApp.get(`${apiPrefix}/health`, async () => {
        const kbStats = this.kbStore.getStats();
        return {
          ok: true,                                      /** 健康状态标记 */
          service: KNOWLEDGE_SERVICE_NAME,               /** 知识库服务标识 */
          version: KNOWLEDGE_VERSION,                    /** 服务版本号 */
          port: this.boundPort,                          /** 当前绑定监听端口 */
          dataDirName: this.serverOptions.dataDirName,   /** 数据目录显示名 */
          storageMode: 'db_ssot_disk_md',                /** 双层存储架构标识 */
          docCount: kbStats.docCount,                    /** 活跃文档数量 */
          tagCount: kbStats.tagCount,                    /** 活跃标签数量 */
          diskDocCount: kbStats.diskDocCount,            /** 磁盘原子 .md 文档数量 */
          inlineDocCount: kbStats.inlineDocCount,        /** 行内兼容文档数量 */
        };
      });

      //M 2. 文档多维检索列表（q / tags / docType / pinned / status / limit；按当前角色可读边界裁剪）。
      this.fastifyApp.get<{ Querystring: DocsQuerystring }>(`${apiPrefix}/docs`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        const queryObj = httpRequest.query;

        let parsedDocType: storeMod.KbDocType | undefined;
        if (queryObj.docType !== undefined && queryObj.docType.trim().length > 0) {
          parsedDocType = storeMod.normalizeDocType(queryObj.docType.trim());
        }

        let parsedStatus: storeMod.KbDocStatus | 'all' = 'active';
        if (queryObj.status !== undefined && queryObj.status.trim().length > 0) {
          const trimmedStatus = queryObj.status.trim();
          if (trimmedStatus === 'all') {
            parsedStatus = 'all';
          }
          if (trimmedStatus !== 'all') {
            parsedStatus = storeMod.normalizeDocStatus(trimmedStatus);
          }
        }

        const parsedPinned = parseOptionalBooleanQuery(queryObj.pinned, 'pinned');
        const parsedLimit = parseOptionalLimitQuery(queryObj.limit, 'limit');
        const parsedTags = parseTagsQuery(queryObj.tags, queryObj.tag);

        let canReadDoc: ((doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean) | undefined;
        if (authContext.role !== 'boss_admin') {
          canReadDoc = buildCanReadDocPredicate(authContext);
        }

        const docs = this.kbStore.listDocs({
          q: queryObj.q,
          tags: parsedTags,
          docType: parsedDocType,
          pinned: parsedPinned,
          status: parsedStatus,
          limit: parsedLimit,
          canReadDoc,
        });
        return {
          ok: true,
          count: docs.length,
          total: docs.length,
          docs,
        };
      });

      //M 3. 新建文档（支持 markdown / canvas / tutorial；需具写权限角色）。
      this.fastifyApp.post(`${apiPrefix}/docs`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireWriteRole(authContext);
        const bodyObj = readObjectBody(httpRequest.body, false);

        let tagsInput: string[] | undefined;
        if (bodyObj.tags !== undefined) {
          if (!Array.isArray(bodyObj.tags)) {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'tags 必须为字符串数组');
          }
          tagsInput = bodyObj.tags.filter((tagVal): tagVal is string => typeof tagVal === 'string');
        }

        let contentInput: string | undefined;
        if (bodyObj.content !== undefined) {
          if (typeof bodyObj.content !== 'string') {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'content 必须为字符串');
          }
          contentInput = bodyObj.content;
        }

        let pinnedInput: boolean | undefined;
        if (bodyObj.pinned !== undefined) {
          if (typeof bodyObj.pinned !== 'boolean') {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'pinned 必须为布尔值');
          }
          pinnedInput = bodyObj.pinned;
        }

        let titleInput = '';
        if (typeof bodyObj.title === 'string') {
          titleInput = bodyObj.title;
        }

        const safeMeta = this.enforceMemberDocScope({
          auth: authContext,
          rawMeta: bodyObj.meta,
          tags: tagsInput,
        });

        const createdDoc = this.kbStore.createDoc({
          title: titleInput,
          docType: bodyObj.docType as storeMod.KbDocType | undefined,
          content: contentInput,
          canvas: bodyObj.canvas as storeMod.KbCanvasData | undefined,
          tags: tagsInput,
          pinned: pinnedInput,
          status: bodyObj.status as storeMod.KbDocStatus | undefined,
          meta: safeMeta,
        });
        return { ok: true, doc: createdDoc };
      });

      //M 4. 获取单篇文档详情（含按权限裁剪的反向链接 backlinks；支持 ?verify=true 强制 SHA-256 校验）。
      this.fastifyApp.get<{
        Params: { id: string };
        Querystring: { verify?: string };
      }>(`${apiPrefix}/docs/:id`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        const docId = readRequiredDocId(httpRequest.params);
        const strictIntegrity = parseOptionalBooleanQuery(httpRequest.query?.verify, 'verify') === true;
        const canReadDoc = buildCanReadDocPredicate(authContext);
        const docDetail = this.kbStore.getDoc({ id: docId, strictIntegrity, canReadDoc });
        if (docDetail === undefined) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        if (!canReadDoc(this.toBacklinkSnapshot(docDetail))) {
          throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权查看该知识文档');
        }
        return { ok: true, doc: docDetail, backlinks: docDetail.backlinks };
      });

      //M 4a. 查询单篇文档双向链接与未解析双链目标（鉴权与 GET /docs/:id 严格对齐，绝不泄露私密文档标题）。
      this.fastifyApp.get<{ Params: { id: string } }>(`${apiPrefix}/docs/:id/links`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        const docId = readRequiredDocId(httpRequest.params);
        const canReadDoc = buildCanReadDocPredicate(authContext);
        const docDetail = this.kbStore.getDoc({ id: docId, strictIntegrity: false, canReadDoc });
        if (docDetail === undefined) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        if (!canReadDoc(this.toBacklinkSnapshot(docDetail))) {
          throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权查看该知识文档的关联链路');
        }
        const linksData = this.kbStore.getDocLinks({ id: docId, canReadDoc });
        if (linksData === undefined) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        return { ok: true, ...linksData };
      });

      //M 4b. 校验单篇文档磁盘正文 SHA-256 摘要完整性与路径边界对账结果。
      this.fastifyApp.get<{ Params: { id: string } }>(`${apiPrefix}/docs/:id/integrity`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        const docId = readRequiredDocId(httpRequest.params);
        const canReadDoc = buildCanReadDocPredicate(authContext);
        const existingDoc = this.kbStore.getDoc({ id: docId, strictIntegrity: false });
        if (existingDoc === undefined) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        if (!canReadDoc(this.toBacklinkSnapshot(existingDoc))) {
          throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权校验该知识文档');
        }
        const report = this.kbStore.verifyDocIntegrity({ id: docId });
        if (report === undefined) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        return { ok: true, report };
      });

      //M 5. 局部更新文档（刷新双链、kb_links 与 FTS5 索引）。
      this.fastifyApp.patch<{ Params: { id: string } }>(`${apiPrefix}/docs/:id`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireWriteRole(authContext);
        const docId = readRequiredDocId(httpRequest.params);
        const bodyObj = readObjectBody(httpRequest.body, false);

        let canReadDoc: ((doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean) | undefined;
        let existingDocForScope: storeMod.KbDocDetail | undefined;
        if (authContext.role !== 'boss_admin') {
          canReadDoc = buildCanReadDocPredicate(authContext);
          existingDocForScope = this.kbStore.getDoc({ id: docId, strictIntegrity: false, canReadDoc });
          if (existingDocForScope !== undefined && !canReadDoc(this.toBacklinkSnapshot(existingDocForScope))) {
            throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权修改该知识文档');
          }
        }

        let tagsInput: string[] | undefined;
        if (bodyObj.tags !== undefined) {
          if (!Array.isArray(bodyObj.tags)) {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'tags 必须为字符串数组');
          }
          tagsInput = bodyObj.tags.filter((tagVal): tagVal is string => typeof tagVal === 'string');
        }

        let titleInput: string | undefined;
        if (bodyObj.title !== undefined) {
          if (typeof bodyObj.title !== 'string') {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'title 必须为字符串');
          }
          titleInput = bodyObj.title;
        }

        let contentInput: string | undefined;
        if (bodyObj.content !== undefined) {
          if (typeof bodyObj.content !== 'string') {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'content 必须为字符串');
          }
          contentInput = bodyObj.content;
        }

        let pinnedInput: boolean | undefined;
        if (bodyObj.pinned !== undefined) {
          if (typeof bodyObj.pinned !== 'boolean') {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'pinned 必须为布尔值');
          }
          pinnedInput = bodyObj.pinned;
        }

        let expectedUpdatedAtInput: number | undefined;
        if (bodyObj.expectedUpdatedAt !== undefined) {
          if (
            typeof bodyObj.expectedUpdatedAt !== 'number'
            || !Number.isFinite(bodyObj.expectedUpdatedAt)
            || bodyObj.expectedUpdatedAt < 0
          ) {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'expectedUpdatedAt 必须为非负有限数字');
          }
          expectedUpdatedAtInput = bodyObj.expectedUpdatedAt;
        }

        let metaInput = bodyObj.meta as Record<string, unknown> | undefined;
        if (authContext.role !== 'boss_admin' && existingDocForScope !== undefined) {
          if (bodyObj.meta !== undefined || tagsInput !== undefined) {
            const checkedMeta = this.enforceMemberDocScope({
              auth: authContext,
              rawMeta: bodyObj.meta,
              tags: tagsInput ?? existingDocForScope.tags,
              existingMeta: existingDocForScope.meta,
            });
            if (bodyObj.meta !== undefined) {
              metaInput = checkedMeta;
            }
          }
        }

        let updatedDoc: storeMod.KbDocDetail | undefined;
        try {
          updatedDoc = this.kbStore.updateDoc({
            id: docId,
            title: titleInput,
            docType: bodyObj.docType as storeMod.KbDocType | undefined,
            content: contentInput,
            canvas: bodyObj.canvas as storeMod.KbCanvasData | undefined,
            tags: tagsInput,
            pinned: pinnedInput,
            status: bodyObj.status as storeMod.KbDocStatus | undefined,
            meta: metaInput,
            expectedUpdatedAt: expectedUpdatedAtInput,
            canReadDoc,
          });
        } catch (updateErr: unknown) {
          if (updateErr instanceof storeMod.KnowledgeStoreError) {
            throw this.sanitizeConflictError(updateErr, canReadDoc);
          }
          throw updateErr;
        }
        if (updatedDoc === undefined) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        return { ok: true, doc: updatedDoc };
      });

      //M 6. 永久删除文档并同步清理 FTS5 与 kb_links 脏边。
      this.fastifyApp.delete<{ Params: { id: string } }>(`${apiPrefix}/docs/:id`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireWriteRole(authContext);
        const docId = readRequiredDocId(httpRequest.params);

        if (authContext.role !== 'boss_admin') {
          const canReadDoc = buildCanReadDocPredicate(authContext);
          const existingDoc = this.kbStore.getDoc({ id: docId, strictIntegrity: false });
          if (existingDoc !== undefined && !canReadDoc(this.toBacklinkSnapshot(existingDoc))) {
            throw new KnowledgeHttpError(403, 'FORBIDDEN_DOC', '无权删除该知识文档');
          }
        }

        const deleteResult = this.kbStore.deleteDoc({ id: docId });
        if (!deleteResult.deleted) {
          throw new KnowledgeHttpError(404, 'NOT_FOUND', `文档不存在：${docId}`);
        }
        return { ok: true, ...deleteResult };
      });

      //M 6a. 显式绑定跨实体 URN 关联边（仅具写权限角色可调，强制校验 URN 白名单格式）。
      this.fastifyApp.post(`${apiPrefix}/links`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireWriteRole(authContext);
        const bodyObj = readObjectBody(httpRequest.body, false);

        if (typeof bodyObj.srcUrn !== 'string' || typeof bodyObj.dstUrn !== 'string') {
          throw new KnowledgeHttpError(400, 'BAD_URN', 'srcUrn 与 dstUrn 必须为非空 URN 字符串');
        }
        kbMarkdownMod.validateTriadUrn({ urn: bodyObj.srcUrn });
        kbMarkdownMod.validateTriadUrn({ urn: bodyObj.dstUrn });

        this.assertCanBindUrnPair({
          srcUrn: bodyObj.srcUrn,
          dstUrn: bodyObj.dstUrn,
          auth: authContext,
        });

        let linkTypeInput: string | undefined;
        if (bodyObj.linkType !== undefined) {
          if (typeof bodyObj.linkType !== 'string') {
            throw new KnowledgeHttpError(400, 'BAD_LINK_TYPE', 'linkType 必须为字符串');
          }
          linkTypeInput = bodyObj.linkType;
        }

        let rawTargetInput: string | undefined;
        if (typeof bodyObj.label === 'string' && bodyObj.label.trim().length > 0) {
          rawTargetInput = bodyObj.label.trim();
        }
        if (typeof bodyObj.rawTarget === 'string' && bodyObj.rawTarget.trim().length > 0) {
          rawTargetInput = bodyObj.rawTarget.trim();
        }

        let snippetInput: string | undefined;
        if (bodyObj.snippet !== undefined) {
          if (typeof bodyObj.snippet !== 'string') {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'snippet 必须为字符串');
          }
          snippetInput = bodyObj.snippet;
        }

        const createdLink = this.kbStore.createExplicitLink({
          srcUrn: bodyObj.srcUrn,
          dstUrn: bodyObj.dstUrn,
          linkType: linkTypeInput,
          rawTarget: rawTargetInput,
          snippet: snippetInput,
        });
        return { ok: true, link: createdLink };
      });

      //M 6b. 解除显式跨实体 URN 关联边（仅具写权限角色可调，支持 body 或 query 传参）。
      this.fastifyApp.delete<{ Querystring: DeleteLinkQuerystring }>(
        `${apiPrefix}/links`,
        async (httpRequest) => {
          const authContext = this.getRequestAuth(httpRequest);
          requireWriteRole(authContext);
          const bodyObj = readObjectBody(httpRequest.body, true);
          const queryObj = httpRequest.query;

          let idInput: number | undefined;
          if (bodyObj.id !== undefined) {
            if (typeof bodyObj.id !== 'number' || !Number.isInteger(bodyObj.id) || bodyObj.id <= 0) {
              throw new KnowledgeHttpError(400, 'BAD_LINK_ID', 'id 必须为正整数');
            }
            idInput = bodyObj.id;
          }
          if (idInput === undefined && queryObj.id !== undefined && queryObj.id.trim().length > 0) {
            idInput = parseOptionalLimitQuery(queryObj.id, 'id');
          }

          let srcUrnInput: string | undefined;
          if (typeof bodyObj.srcUrn === 'string') {
            srcUrnInput = bodyObj.srcUrn;
          }
          if (srcUrnInput === undefined && typeof queryObj.srcUrn === 'string') {
            srcUrnInput = queryObj.srcUrn;
          }

          let dstUrnInput: string | undefined;
          if (typeof bodyObj.dstUrn === 'string') {
            dstUrnInput = bodyObj.dstUrn;
          }
          if (dstUrnInput === undefined && typeof queryObj.dstUrn === 'string') {
            dstUrnInput = queryObj.dstUrn;
          }

          let linkTypeInput: string | undefined;
          if (typeof bodyObj.linkType === 'string') {
            linkTypeInput = bodyObj.linkType;
          }
          if (linkTypeInput === undefined && typeof queryObj.linkType === 'string') {
            linkTypeInput = queryObj.linkType;
          }

          //G P0-2：按 id 删除前必须先回查该行两端 URN 并执行双端权限校验，彻底封死 IDOR 任意删边。
          if (idInput !== undefined) {
            const existingEdge = this.kbStore.getExplicitLinkById({ id: idInput });
            if (existingEdge === undefined) {
              throw new KnowledgeHttpError(404, 'NOT_FOUND', `关联边不存在：${String(idInput)}`);
            }
            this.assertCanBindUrnPair({
              srcUrn: existingEdge.srcUrn,
              dstUrn: existingEdge.dstUrn,
              auth: authContext,
            });
          }
          if (idInput === undefined) {
            if (srcUrnInput !== undefined) {
              kbMarkdownMod.validateTriadUrn({ urn: srcUrnInput });
            }
            if (dstUrnInput !== undefined) {
              kbMarkdownMod.validateTriadUrn({ urn: dstUrnInput });
            }
            if (srcUrnInput !== undefined && dstUrnInput !== undefined) {
              this.assertCanBindUrnPair({
                srcUrn: srcUrnInput,
                dstUrn: dstUrnInput,
                auth: authContext,
              });
            }
          }

          const deleteRes = this.kbStore.deleteExplicitLink({
            id: idInput,
            srcUrn: srcUrnInput,
            dstUrn: dstUrnInput,
            linkType: linkTypeInput,
          });
          return { ok: true, ...deleteRes };
        },
      );

      //M 7. 获取活跃标签频次统计（按当前角色可读文档裁剪，按出现次数降序）。
      this.fastifyApp.get(`${apiPrefix}/tags`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        let canReadDoc: ((doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean) | undefined;
        if (authContext.role !== 'boss_admin') {
          canReadDoc = buildCanReadDocPredicate(authContext);
        }
        const tags = this.kbStore.listTags({ canReadDoc });
        return { ok: true, tags };
      });

      //M 8. 实时知识关系图谱接口（严格按当前登录用户可读文档过滤，且受节点/边上限保护）。
      this.fastifyApp.get<{ Querystring: GraphQuerystring }>(`${apiPrefix}/graph`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        const includeTagEdges = parseOptionalBooleanQuery(
          httpRequest.query.includeTagEdges,
          'includeTagEdges',
        );
        const maxNodes =
          parseOptionalLimitQuery(httpRequest.query.maxNodes, 'maxNodes')
          ?? parseOptionalLimitQuery(httpRequest.query.limit, 'limit');
        const maxEdges = parseOptionalLimitQuery(httpRequest.query.maxEdges, 'maxEdges');
        const canReadDoc = buildCanReadDocPredicate(authContext);

        const graphData = this.kbStore.getGraph({
          tag: httpRequest.query.tag,
          includeTagEdges,
          maxNodes,
          maxEdges,
          canReadDoc,
        });
        return { ok: true, ...graphData };
      });

      //M 9. 一键导出全量干净 JSON 备份快照（仅管理员 boss_admin 可调用）。
      this.fastifyApp.get(`${apiPrefix}/export`, async (httpRequest) => {
        requireBossAdminRole(this.getRequestAuth(httpRequest));
        const snapshot = this.kbStore.exportSnapshot();
        return { ok: true, count: snapshot.docCount, ...snapshot };
      });

      //M 10. 标准对外记忆检索接口（严格按当前角色可读文档裁剪，绝不泄露私密或越界文档）。
      this.fastifyApp.post(`${apiPrefix}/memory/search`, async (httpRequest) => {
        const authContext = this.getRequestAuth(httpRequest);
        requireVerified(authContext);
        const bodyObj = readObjectBody(httpRequest.body, true);

        let queryText = '';
        if (typeof bodyObj.query === 'string') {
          queryText = bodyObj.query;
        }

        let tagsInput: string[] | undefined;
        if (bodyObj.tags !== undefined) {
          if (!Array.isArray(bodyObj.tags)) {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'tags 必须为字符串数组');
          }
          tagsInput = bodyObj.tags.filter((tagVal): tagVal is string => typeof tagVal === 'string');
        }

        let limitInput: number | undefined;
        if (bodyObj.limit !== undefined) {
          if (typeof bodyObj.limit !== 'number' || !Number.isFinite(bodyObj.limit) || bodyObj.limit <= 0) {
            throw new KnowledgeHttpError(400, 'BAD_INPUT', 'limit 必须为正整数');
          }
          limitInput = bodyObj.limit;
        }

        let canReadDoc: ((doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean) | undefined;
        if (authContext.role !== 'boss_admin') {
          canReadDoc = buildCanReadDocPredicate(authContext);
        }

        const searchResult = this.kbStore.searchMemory({
          query: queryText,
          tags: tagsInput,
          limit: limitInput,
          canReadDoc,
        });
        return { ok: true, ...searchResult };
      });

      //M 11. 优雅关闭管理接口（仅管理员 boss_admin 可触发，异步释放端口与 SQLite WAL）。
      this.fastifyApp.post(`${apiPrefix}/admin/shutdown`, async (httpRequest) => {
        requireBossAdminRole(this.getRequestAuth(httpRequest));
        setTimeout(() => {
          if (this.serverOptions.onShutdownRequested !== undefined) {
            this.serverOptions.onShutdownRequested();
            return;
          }
          void this.close();
        }, 20);
        return { ok: true, shuttingDown: true };
      });
    }

    //M 12. 静态页面与构建产物同源托管（`/`、`/index.html`、`/assets/*`）。
    this.fastifyApp.get('/', async (_httpRequest, httpReply) => {
      return this.sendStaticAsset('index.html', httpReply);
    });
    this.fastifyApp.get('/index.html', async (_httpRequest, httpReply) => {
      return this.sendStaticAsset('index.html', httpReply);
    });
    this.fastifyApp.get('/assets/*', async (httpRequest, httpReply) => {
      const rawUrlPath = (httpRequest.raw.url ?? httpRequest.url).split('?')[0] ?? '';
      return this.sendStaticAsset(rawUrlPath, httpReply);
    });
    this.fastifyApp.get('/:assetFile', async (httpRequest, httpReply) => {
      const reqParams = httpRequest.params as { assetFile?: string };
      const assetFile = reqParams.assetFile ?? '';
      if (assetFile === 'api' || assetFile.startsWith('api/')) {
        return httpReply.code(404).send({ ok: false, code: 'NOT_FOUND', error: '接口不存在' });
      }
      return this.sendStaticAsset(assetFile, httpReply);
    });
  }
}
