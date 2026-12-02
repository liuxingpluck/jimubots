/**
 * JimuBots Spoke 外部渠道 Bot 邀请链接与配置解析纯函数模块（零 React / AntD 依赖，便于 bun 单测）：
 * 1. 清洗零宽字符、全角标点与整段聊天转发文本，抽取合法的 `/jb-cfg/` 一次性邀请链接或 `peer_node:` YAML；
 * 2. 将邀请 URL 中的敏感邀请码脱敏为前 6 位加 `***`；
 * 3. 对导入失败异常做结构化分类与清晰中文提示；
 * 4. 比较当前本机 Spoke 连接与目标 Hub 是否为同一主机，防止静默覆盖或重复导入。
 */
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** 允许粘贴或上传的 YAML 配置最大字节数（256 KiB）。 */
export const MAX_SPOKE_YAML_BYTES = 256 * 1024;

/** 匹配并清除零宽字符与 BOM 头。 */
const ZERO_WIDTH_RE = /[\u200b-\u200d\ufeff]/gu;

/** 从整段聊天转发文本中抽取 `/jb-cfg/` 邀请链接（在空白与常见中文标点处截断）。 */
const INVITE_URL_CANDIDATE_RE = /https?:\/\/[^\s<>"'，。；、）】]+?\/jb-cfg\/[^\s<>"'，。；、）】]+/gu;

/** 剥离链接末尾可能黏连的英文标点与括号。 */
const TRAILING_PUNCT_RE = /[.,;:!?)}\]]+$/u;

/** 判断是否包含任意 URI 协议前缀（用于区分非法协议与普通纯文本）。 */
const ANY_SCHEME_RE = /\b([a-z][a-z0-9+.-]*):\/\//iu;

/** 邀请输入解析结果联合类型。 */
export type SpokeInviteParseResult =
  | {
      readonly kind: 'invite';         /** 唯一合法邀请链接 */
      readonly inviteUrl: string;      /** 清洗后的完整邀请链接 */
      readonly hubHost: string;        /** 目标 Hub 主机（host:port） */
      readonly maskedUrl: string;      /** 脱敏展示 URL */
    }
  | {
      readonly kind: 'yaml';           /** 合法的 peer_node YAML 文本 */
      readonly yamlText: string;       /** 清洗后的 YAML 文本 */
    }
  | {
      readonly kind: 'ambiguous';                        /** 检测到多个不同的候选邀请链接 */
      readonly maskedCandidates: readonly string[];      /** 脱敏后的候选列表（用于 UI 选择） */
      readonly rawCandidates: readonly string[];         /** 原始候选链接列表 */
    }
  | {
      readonly kind: 'invalid';                                                                        /** 无法导入的无效输入 */
      readonly reason: 'empty' | 'no_link' | 'bad_protocol' | 'has_credentials' | 'has_fragment' | 'too_large';
    };

/** Spoke 导入错误结构化分类枚举。 */
export type SpokeImportErrorCategory =
  | 'expired_or_missing'
  | 'exhausted'
  | 'malformed'
  | 'hub_unreachable'
  | 'timeout'
  | 'forbidden'
  | 'plugin_missing'
  | 'unknown';

/**
 * 将完整邀请 URL 中的一次性邀请码脱敏为前 6 位加 `***`，避免长期暴露在界面或截图中。
 * @param rawUrl 原始邀请 URL。
 * @returns 脱敏后的展示 URL。
 */
export function maskInviteUrlCode(rawUrl: string): string {
  const marker = '/jb-cfg/';
  const idx = rawUrl.indexOf(marker);
  if (idx < 0) return rawUrl;

  const prefix = rawUrl.slice(0, idx + marker.length);
  const code = rawUrl.slice(idx + marker.length);
  if (code.length <= 6) return `${prefix}***`;

  return `${prefix}${code.slice(0, 6)}***`;
}

/**
 * 判断主机名是否属于本机回环地址（仅本机开发调试允许明文 `http:`）。
 * @param hostname URL 解析出的 hostname。
 * @returns 属于本机回环地址返回 true。
 */
function isLoopbackHostname(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase();
  return lowered === 'localhost' || lowered === '127.0.0.1' || lowered === '::1' || lowered === '[::1]';
}

/**
 * 校验单条候选邀请链接的协议、凭证与锚点安全性。
 * @param candidateUrl 清洗后的单条邀请 URL。
 * @returns 解析成功返回 `invite`，不安全或非法返回 `invalid`。
 */
function validateSingleInviteCandidate(candidateUrl: string): SpokeInviteParseResult {
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return { kind: 'invalid', reason: 'no_link' };
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
  if (!isHttps && !isLocalHttp) return { kind: 'invalid', reason: 'bad_protocol' };

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { kind: 'invalid', reason: 'has_credentials' };
  }
  if (parsed.hash.length > 0) return { kind: 'invalid', reason: 'has_fragment' };

  return {
    kind: 'invite',
    inviteUrl: candidateUrl,
    hubHost: parsed.host,
    maskedUrl: maskInviteUrlCode(candidateUrl),
  };
}

/**
 * 解析用户粘贴的邀请链接、整段聊天转发文本或 `peer_node:` YAML 文本。
 * @param rawText 用户粘贴的原始文本。
 * @returns 结构化的解析结果。
 */
export function parseSpokeInviteInput(rawText: string): SpokeInviteParseResult {
  const cleaned = rawText.replace(ZERO_WIDTH_RE, '').trim();
  if (cleaned.length === 0) return { kind: 'invalid', reason: 'empty' };

  const byteSize = new TextEncoder().encode(cleaned).length;
  if (byteSize > MAX_SPOKE_YAML_BYTES) return { kind: 'invalid', reason: 'too_large' };

  const uniqueCandidates: string[] = [];
  const seen = new Set<string>();
  for (const matched of cleaned.matchAll(INVITE_URL_CANDIDATE_RE)) {
    const rawHit = matched[0];
    if (rawHit === undefined) {
      continue;
    }
    const stripped = rawHit.replace(TRAILING_PUNCT_RE, '');
    if (stripped.length > 0 && !seen.has(stripped)) {
      seen.add(stripped);
      uniqueCandidates.push(stripped);
    }
  }

  if (uniqueCandidates.length > 1) {
    return {
      kind: 'ambiguous',
      maskedCandidates: uniqueCandidates.map((item) => maskInviteUrlCode(item)),
      rawCandidates: uniqueCandidates,
    };
  }

  if (uniqueCandidates.length === 1 && uniqueCandidates[0] !== undefined) {
    return validateSingleInviteCandidate(uniqueCandidates[0]);
  }

  if (cleaned.includes('peer_node:')) {
    return {
      kind: 'yaml',
      yamlText: cleaned,
    };
  }

  const schemeMatch = ANY_SCHEME_RE.exec(cleaned);
  if (schemeMatch !== null && schemeMatch[1] !== undefined) {
    const schemeLower = schemeMatch[1].toLowerCase();
    if (schemeLower !== 'https' && schemeLower !== 'http') {
      return { kind: 'invalid', reason: 'bad_protocol' };
    }
  }

  return { kind: 'invalid', reason: 'no_link' };
}

/**
 * 将 Spoke 导入过程中的网络/HTTP/超时异常分类为清晰可读的中文提示（#783 单对象入参）。
 * @param input 包含未知异常对象 `error` 的单对象入参。
 * @returns 分类标识与用户可读提示文本。
 */
export function classifySpokeImportError(input: { readonly error: unknown }): {
  readonly category: SpokeImportErrorCategory;
  readonly userText: string;
} {
  const caught = input.error;
  if (
    (typeof DOMException !== 'undefined' && caught instanceof DOMException && caught.name === 'AbortError')
    || (caught instanceof Error && caught.name === 'AbortError')
  ) {
    return {
      category: 'timeout',
      userText: '连接远端 Hub 超时（20 秒未响应），请检查网络或核对域名后重试',
    };
  }

  if (caught instanceof api.JimuApiError) {
    const upperCode = caught.code.trim().toUpperCase();
    if (upperCode === 'PLUGIN_DISABLED' || upperCode === 'PEER_NODE_DISABLED') {
      return {
        category: 'plugin_missing',
        userText: '当前实例未启用 peer-node 扩展插件，请先在 config.yaml 中启用后重载服务',
      };
    }
    if (upperCode === 'INVITE_EXPIRED' || upperCode === 'INVITE_NOT_FOUND') {
      return {
        category: 'expired_or_missing',
        userText: '邀请链接已过期或不存在，请让好友重新生成',
      };
    }
    if (upperCode === 'INVITE_EXHAUSTED') {
      return {
        category: 'exhausted',
        userText: '该邀请已达使用次数上限，请让好友重新生成',
      };
    }
    if (upperCode === 'HUB_AUTH_FAILED' || upperCode === 'FORBIDDEN') {
      return {
        category: 'forbidden',
        userText: '权限不足或远端 Hub 鉴权未通过，请确认账号权限或让好友核对邀请链接',
      };
    }
    if (upperCode === 'HUB_UNREACHABLE') {
      return {
        category: 'hub_unreachable',
        userText: '远端 Hub 不可达，请核对域名或网络连通性后重试',
      };
    }
    if (upperCode === 'INVALID_INVITE' || upperCode === 'MALFORMED_CONFIG') {
      return {
        category: 'malformed',
        userText: '邀请链接或 YAML 配置格式不合法，请核对后重试',
      };
    }

    if (caught.statusCode === 404 || caught.statusCode === 410) {
      return {
        category: 'expired_or_missing',
        userText: '邀请链接已过期或不存在，请让好友重新生成',
      };
    }
    if (caught.statusCode === 409) {
      return {
        category: 'exhausted',
        userText: '该邀请已达使用次数上限，请让好友重新生成',
      };
    }
    if (caught.statusCode === 400 || caught.statusCode === 422) {
      return {
        category: 'malformed',
        userText: '邀请链接或 YAML 配置格式不合法，请核对后重试',
      };
    }
    if (caught.statusCode === 502 || caught.statusCode === 503 || caught.statusCode === 504) {
      return {
        category: 'hub_unreachable',
        userText: '远端 Hub 不可达，请核对域名或网络连通性后重试',
      };
    }
    if (caught.statusCode === 401 || caught.statusCode === 403) {
      return {
        category: 'forbidden',
        userText: '权限不足或远端 Hub 鉴权未通过，请确认登录态或让好友核对邀请权限',
      };
    }

    return {
      category: 'unknown',
      userText: caught.message || '导入失败，请稍后重试',
    };
  }

  if (caught instanceof Error && caught.message.trim().length > 0) {
    return {
      category: 'unknown',
      userText: caught.message.trim(),
    };
  }

  return {
    category: 'unknown',
    userText: '导入失败，请检查邀请链接与网络连接后重试',
  };
}

/**
 * 归一化主机字符串（兼容完整 URL 与纯 host:port），统一小写用于比对。
 * @param rawHostOrUrl 原始 URL 或 host 字符串。
 * @returns 归一化后的 host（含可选端口）。
 */
function normalizeComparableHost(rawHostOrUrl: string): string {
  const trimmed = rawHostOrUrl.trim();
  if (trimmed.length === 0) return '';

  if (trimmed.includes('://')) {
    try {
      return new URL(trimmed).host.toLowerCase();
    } catch {
      return trimmed.toLowerCase();
    }
  }
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx >= 0) return trimmed.slice(0, slashIdx).toLowerCase();

  return trimmed.toLowerCase();
}

/**
 * 比较当前本机已配置的 Spoke Hub 与待导入的目标 Hub 是否为同一主机。
 * @param input 本机 Spoke 状态快照与待导入 `hubHost`。
 * @returns `'none'`（尚未配置）、`'same_hub'`（同一 Hub）或 `'other_hub'`（不同 Hub）。
 */
export function compareSpokeTarget(input: {
  readonly status: types.SpokeStatusSnapshot | undefined;
  readonly hubHost: string;
}): 'none' | 'same_hub' | 'other_hub' {
  if (input.status === undefined || !input.status.configured) return 'none';

  const currentHost = normalizeComparableHost(input.status.hubUrl);
  const incomingHost = normalizeComparableHost(input.hubHost);
  if (currentHost.length === 0 || incomingHost.length === 0) return 'none';
  if (currentHost === incomingHost) return 'same_hub';

  return 'other_hub';
}
