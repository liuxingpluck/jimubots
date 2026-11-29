/**
 * JimuBots v0.8 独立知识库 URL `?doc=<docId>` 深度直达与双向同步纯工具模块：
 * - 零 DOM 强耦合，便于服务端/单测与浏览器端共同复用；
 * - 校验安全文档 ID（阻断空串、路径穿越、非法空白与脚本字符）；
 * - 读写 `?doc=<docId>` 时严格保留其余查询参数与 hash 锚点。
 */

/** 合法知识库文档 ID 白名单正则（1~128 位安全标识符，禁止路径分隔与控制字符）。 */
const SAFE_KB_DOC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** 判断文档 ID 是否合法的参数对象。 */
export interface CheckSafeKbDocIdInput {
  readonly docId: string;    /** 待校验的原始文档 ID */
}

/** 解析 URL 查询串中 `?doc=` 的参数对象。 */
export interface ParseDeepLinkDocIdInput {
  readonly search: string;   /** 原始查询串（可含或不含前导 `?`） */
}

/** 构造更新 `?doc=` 后目标相对 URL 的参数对象。 */
export interface BuildDocDeepLinkUrlInput {
  readonly pathname: string;      /** 当前路径名（如 `/kb/` 或 `/`） */
  readonly search: string;        /** 当前查询串 */
  readonly hash?: string;         /** 可选当前 hash 片段 */
  readonly docId: string | null;  /** 目标文档 ID（传 null 表示移除 `doc` 参数） */
}

/**
 * 校验文档 ID 是否为安全的非空标识符，防止非法字符、首尾空白或目录穿越片段进入请求路径。
 * @param input 含待校验文档 ID 的参数对象。
 * @returns 合法返回 true，否则返回 false。
 */
export function isSafeKbDocId(input: CheckSafeKbDocIdInput): boolean {
  const rawId = input.docId;
  if (rawId.length === 0 || rawId.length > 128) return false;

  if (rawId !== rawId.trim()) return false;

  if (rawId.includes('..') || rawId.includes('/') || rawId.includes('\\')) return false;

  return SAFE_KB_DOC_ID_RE.test(rawId);
}

/**
 * 从 URL 查询串安全提取 `?doc=<docId>` 参数；缺失或非法（含首尾空白）时返回 null。
 * @param input 含 URL 查询串的参数对象。
 * @returns 校验通过的纯净文档 ID 或 null。
 */
export function parseDeepLinkDocId(input: ParseDeepLinkDocIdInput): string | null {
  const rawSearch = input.search.trim();
  if (rawSearch.length === 0) return null;

  const params = new URLSearchParams(rawSearch);
  const rawDoc = params.get('doc');
  if (rawDoc === null) return null;

  if (!isSafeKbDocId({ docId: rawDoc })) return null;

  return rawDoc;
}

/**
 * 在保留原有全部查询参数的前提下，安全更新或清除 `?doc=<docId>` 并返回目标相对 URL；
 * 当切换至不同文档（或清空 `doc` 参数）时自动清除旧的 `hash` 锚点，避免上一篇文档的 `#小节` 残留。
 * @param input 含路径、原查询串、hash 与目标文档 ID 的参数对象。
 * @returns 可直接传给 `window.history.replaceState` 的规范化相对 URL。
 */
export function buildDocDeepLinkUrl(input: BuildDocDeepLinkUrlInput): string {
  const params = new URLSearchParams(input.search);
  const previousDocId = params.get('doc');
  let resolvedNextDocId: string | null = null;

  if (input.docId !== null) {
    if (isSafeKbDocId({ docId: input.docId })) {
      resolvedNextDocId = input.docId;
      params.set('doc', resolvedNextDocId);
    }
    if (!isSafeKbDocId({ docId: input.docId })) {
      params.delete('doc');
    }
  }
  if (input.docId === null) {
    params.delete('doc');
  }

  let safePathname = '/';
  if (input.pathname.trim().length > 0) {
    safePathname = input.pathname;
  }

  const encodedQuery = params.toString();
  let querySuffix = '';
  if (encodedQuery.length > 0) {
    querySuffix = `?${encodedQuery}`;
  }

  const switchedDifferentDoc = previousDocId !== null && previousDocId !== resolvedNextDocId;
  let hashSuffix = '';
  if (!switchedDifferentDoc && input.hash !== undefined && input.hash.length > 0) {
    if (input.hash.startsWith('#')) {
      hashSuffix = input.hash;
    }
    if (!input.hash.startsWith('#')) {
      hashSuffix = `#${input.hash}`;
    }
  }

  return `${safePathname}${querySuffix}${hashSuffix}`;
}

/** 构造安全 CTList 任务直达链接的参数对象。 */
export interface BuildSafeCtlistItemHrefInput {
  readonly entityId: string;   /** 待校验的 CTList 任务 ID */
}

/** 从图谱节点字段安全提取 CTList 任务 ID 的参数对象。 */
export interface ExtractSafeCtlistEntityIdInput {
  readonly entityId?: string;  /** 可选节点直接携带的实体 ID */
  readonly urn?: string;       /** 可选标准三栏 URN（如 `jimu://ctlist/chk_xxx`） */
  readonly id?: string;        /** 可选节点 ID */
}

/**
 * 从图谱节点或链接元数据中安全提取 CTList 任务 ID（严格阻断目录穿越、首尾空白与非法字符）。
 * @param input 含可选 entityId、urn 与 id 的参数对象。
 * @returns 通过白名单校验的任务 ID；非法或非 ctlist 节点返回 null。
 */
export function extractSafeCtlistEntityId(input: ExtractSafeCtlistEntityIdInput): string | null {
  if (typeof input.entityId === 'string' && isSafeKbDocId({ docId: input.entityId })) {
    return input.entityId;
  }

  const candidates = [input.urn, input.id];
  const ctlistPrefix = 'jimu://ctlist/';
  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== 'string') continue;

    if (rawCandidate.startsWith(ctlistPrefix)) {
      const remainder = rawCandidate.slice(ctlistPrefix.length);
      const hashIdx = remainder.indexOf('#');
      let extracted = remainder;
      if (hashIdx >= 0) {
        extracted = remainder.slice(0, hashIdx);
      }
      if (isSafeKbDocId({ docId: extracted })) {
        return extracted;
      }
    }
  }
  return null;
}

/**
 * 校验 CTList 任务 ID 并生成相对直达链接 `../ctlist/?item=<id>`，供知识库反链与图谱一键跳回任务清单。
 * @param input 含待校验任务 ID 的参数对象。
 * @returns 安全相对链接；非法 ID 返回 null。
 */
export function buildSafeCtlistItemHref(input: BuildSafeCtlistItemHrefInput): string | null {
  if (!isSafeKbDocId({ docId: input.entityId })) return null;

  return `../ctlist/?item=${encodeURIComponent(input.entityId)}`;
}
