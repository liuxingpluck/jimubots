/**
 * 知识库反向代理网关鉴权断言（HMAC-SHA256 防伪造与回环提权闭环）。
 */
import * as crypto from 'node:crypto';
import * as authMod from './Auth.ts';
import type { AuthContext, AuthRole } from './Auth.ts';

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
  if (!authMod.constantTimeEqual(providedSig, expectedSig)) {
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
