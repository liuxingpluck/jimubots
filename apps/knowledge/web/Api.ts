/**
 * JimuBots v0.8 独立知识库前端 API 客户端与纯工具集：
 * - 全部接口严格使用相对路径 `./api/kb/...`，兼容独立端口访问与 `/kb/` 反代子路径；
 * - 自动从 localStorage 读写 Bearer 鉴权令牌；
 * - 提供统一搜索栏 `#标签` 胶囊解析、枚举下拉标签 `#属性.值` 读写、`[[双链]]` 解析与画布初始模板构造。
 */
import type * as types from './Types.ts';

/** 独立知识库专用 Bearer 令牌存储键名。 */
export const KB_TOKEN_STORAGE_KEY = 'jimubots_kb_token';

/** 主控制台与 CTList 同源共享令牌键名（与 web/Api.ts 和 apps/checklist/App.tsx 一致）。 */
export const SHARED_WEB_TOKEN_KEY = 'jimubots.web.token';

/** 历史下划线主站令牌兼容兜底键名。 */
export const LEGACY_WEB_TOKEN_KEY = 'jimubots_web_token';

/** 主控制台同源账号密码登录接口（相对路径，兼容独立端口与 `/kb/` 反代子路径）。 */
const SHARED_AUTH_LOGIN_URL = '../api/auth/login';

/** 独立知识库深浅主题持久化键名。 */
const KB_THEME_STORAGE_KEY = 'jimubots_kb_theme';

/** 全部相对接口路径前缀（严禁写死根绝对路径 `/api/...`）。 */
const KB_API_BASE = './api/kb';

/** 预置枚举下拉标签属性组清单（`#属性.值`）。 */
export const KB_ENUM_TAG_GROUPS: readonly types.KbEnumTagGroup[] = [
  {
    attrName: '类型',                               /** 文档内容分类 */
    color: 'blue',                                  /** 靛蓝色标 */
    options: ['教程', '架构', '笔记', '规范'],       /** 预设类型枚举项 */
  },
  {
    attrName: '状态',                               /** 文档生命周期状态 */
    color: 'green',                                 /** 翠绿色标 */
    options: ['草稿', '定稿', '归档'],               /** 预设状态枚举项 */
  },
  {
    attrName: '领域',                               /** 所属知识领域 */
    color: 'purple',                                /** 紫罗兰色标 */
    options: ['平台', '前端', '后端', 'AI'],         /** 预设领域枚举项 */
  },
];

/** 画布节点可选现代克制配色方案列表。 */
export const KB_CANVAS_NODE_COLORS: ReadonlyArray<{
  readonly hex: string;      /** 主题色十六进制值 */
  readonly label: string;    /** 中文色名 */
}> = [
  { hex: '#4c7ef3', label: '靛蓝' },
  { hex: '#10b981', label: '翠绿' },
  { hex: '#f59e0b', label: '琥珀' },
  { hex: '#8b5cf6', label: '紫罗兰' },
  { hex: '#ec4899', label: '玫红' },
  { hex: '#06b6d4', label: '青碧' },
];

/** 独立知识库 HTTP 接口请求异常对象。 */
export class KbApiError extends Error {
  public readonly statusCode: number;              /** HTTP 状态码（网络异常为 0） */
  public readonly code: string;                    /** 后端业务错误码 */
  public readonly isUnauthorized: boolean;         /** 是否因 401 鉴权失败引起 */
  public readonly isForbidden: boolean;            /** 是否因 403 权限不足引起 */
  public readonly isNotFound: boolean;             /** 是否因 404 资源不存在引起 */
  public readonly isConflict: boolean;             /** 是否因 409 版本冲突（乐观锁）引起 */
  public readonly isAborted: boolean;              /** 是否因请求被 AbortController 主动取消引起 */
  public readonly updatedAt?: number;              /** 可选冲突时的最新服务端 updatedAt 时间戳 */
  public readonly conflictDoc?: types.KbDocRecord; /** 可选冲突时的最新服务端文档快照 */

  /**
   * 构造知识库 API 异常实例。
   * @param message 可读中文错误说明。
   * @param statusCode HTTP 响应状态码。
   * @param code 错误类型码。
   * @param extra 可选冲突上下文（updatedAt 与最新文档快照）。
   */
  public constructor(
    message: string,
    statusCode: number,
    code: string,
    extra?: {
      readonly updatedAt?: number;
      readonly conflictDoc?: types.KbDocRecord;
    },
  ) {
    super(message);
    this.name = 'KbApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.isUnauthorized = statusCode === 401;
    this.isForbidden = statusCode === 403;
    this.isNotFound = statusCode === 404;
    this.isConflict = statusCode === 409;
    this.isAborted = code === 'ABORTED';
    this.updatedAt = extra?.updatedAt;
    this.conflictDoc = extra?.conflictDoc;
  }
}

//=== 本地令牌与主题持久化

/**
 * 读取当前已保存的 Bearer 访问令牌（优先独立键，缺失时优先读取主站同源共享键 `'jimubots.web.token'`，再兼容历史 `'jimubots_web_token'`）。
 * @returns 去除首尾空白的令牌字符串，未设置时返回空字符串。
 */
export function getAuthToken(): string {
  try {
    const directToken = window.localStorage.getItem(KB_TOKEN_STORAGE_KEY);
    if (directToken !== null && directToken.trim().length > 0) return directToken.trim();

    const sharedWebToken = window.localStorage.getItem(SHARED_WEB_TOKEN_KEY);
    if (sharedWebToken !== null && sharedWebToken.trim().length > 0) return sharedWebToken.trim();

    const legacyWebToken = window.localStorage.getItem(LEGACY_WEB_TOKEN_KEY);
    if (legacyWebToken !== null && legacyWebToken.trim().length > 0) return legacyWebToken.trim();
  } catch {
    return '';
  }
  return '';
}

/**
 * 将 Bearer 访问令牌保存到独立知识库专用 localStorage 键。
 * @param rawToken 用户输入的原始令牌字符串。
 */
export function setAuthToken(rawToken: string): void {
  const trimmedToken = rawToken.trim();
  try {
    if (trimmedToken.length === 0) {
      window.localStorage.removeItem(KB_TOKEN_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(KB_TOKEN_STORAGE_KEY, trimmedToken);
  } catch {
    return;
  }
}

/**
 * 将账号密码登录签发的会话令牌写入同源共享键 `'jimubots.web.token'`（同时清除旧的独立覆写键以免遮蔽新会话）。
 * @param rawToken 登录返回的会话令牌。
 */
export function setSharedWebToken(rawToken: string): void {
  const trimmedToken = rawToken.trim();
  try {
    window.localStorage.removeItem(KB_TOKEN_STORAGE_KEY);
    if (trimmedToken.length === 0) {
      window.localStorage.removeItem(SHARED_WEB_TOKEN_KEY);
      return;
    }
    window.localStorage.setItem(SHARED_WEB_TOKEN_KEY, trimmedToken);
  } catch {
    return;
  }
}

/**
 * 清除独立知识库及同源共享本地保存的访问令牌。
 */
export function clearAuthToken(): void {
  try {
    window.localStorage.removeItem(KB_TOKEN_STORAGE_KEY);
    window.localStorage.removeItem(SHARED_WEB_TOKEN_KEY);
    window.localStorage.removeItem(LEGACY_WEB_TOKEN_KEY);
  } catch {
    return;
  }
}

/** 账号密码登录请求入参。 */
export interface KbPasswordLoginInput {
  readonly username: string;   /** 登录账号 */
  readonly password: string;   /** 登录密码 */
}

/**
 * 通过同源 `../api/auth/login` 执行账号密码登录，成功后自动写入 `'jimubots.web.token'` 与主站/CTList 共享登录态。
 * @param input 含账号与密码的参数对象。
 * @returns 登录签发的会话令牌。
 */
export async function loginWithPassword(input: KbPasswordLoginInput): Promise<string> {
  const cleanUsername = input.username.trim();
  if (cleanUsername.length === 0 || input.password.length === 0) {
    throw new KbApiError('请输入账号和密码', 400, 'EMPTY_CREDENTIALS');
  }

  let response: Response;
  try {
    response = await fetch(SHARED_AUTH_LOGIN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        username: cleanUsername,
        password: input.password,
      }),
    });
  } catch (networkErr: unknown) {
    throw new KbApiError(`无法连接登录服务：${getReadableError(networkErr)}`, 0, 'NETWORK_ERROR');
  }

  let parsedPayload: Record<string, unknown> | null = null;
  try {
    const rawText = await response.text();
    if (rawText.trim().length > 0) {
      const jsonVal: unknown = JSON.parse(rawText);
      if (typeof jsonVal === 'object' && jsonVal !== null) {
        parsedPayload = jsonVal as Record<string, unknown>;
      }
    }
  } catch {
    parsedPayload = null;
  }

  if (!response.ok) {
    let message = '登录失败，请检查账号和密码';
    if (parsedPayload !== null) {
      const rawMsg = parsedPayload['message'] ?? parsedPayload['error'];
      if (typeof rawMsg === 'string' && rawMsg.trim().length > 0) {
        message = rawMsg.trim();
      }
    }
    throw new KbApiError(message, response.status, extractErrorCode(parsedPayload, response.status));
  }

  const rawToken = parsedPayload?.['token'];
  if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
    throw new KbApiError('登录响应缺少有效会话令牌', response.status, 'MISSING_LOGIN_TOKEN');
  }
  const cleanToken = rawToken.trim();
  setSharedWebToken(cleanToken);
  return cleanToken;
}

/**
 * 读取本地持久化的深浅主题模式（默认深色）。
 * @returns 主题模式枚举值。
 */
export function loadThemeMode(): types.KbThemeMode {
  try {
    const storedMode = window.localStorage.getItem(KB_THEME_STORAGE_KEY);
    if (storedMode === 'light') return 'light';
  } catch {
    return 'dark';
  }
  return 'dark';
}

/**
 * 保存深浅主题模式至 localStorage。
 * @param mode 目标主题模式。
 */
export function saveThemeMode(mode: types.KbThemeMode): void {
  try {
    window.localStorage.setItem(KB_THEME_STORAGE_KEY, mode);
  } catch {
    return;
  }
}

//=== 统一 HTTP 请求层（严格相对路径 `./api/kb/...`）

/**
 * 发起带 Bearer 鉴权的知识库 JSON 请求。
 * @param relativeEndpoint 相对 `./api/kb` 的子路径（如 `/docs`）。
 * @param requestInit 原生 fetch 请求配置。
 * @returns 解析后的强类型 JSON 响应对象。
 */
async function kbFetchJson<TResponse>(
  relativeEndpoint: string,
  requestInit?: RequestInit,
): Promise<TResponse> {
  const headers = new Headers(requestInit?.headers);
  const authToken = getAuthToken();
  if (authToken.length > 0) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  if (requestInit?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(`${KB_API_BASE}${relativeEndpoint}`, {
      ...requestInit,
      headers,
    });
  } catch (networkErr: unknown) {
    if (networkErr instanceof DOMException && networkErr.name === 'AbortError') {
      throw new KbApiError('请求已取消', 0, 'ABORTED');
    }
    if (networkErr instanceof Error && networkErr.name === 'AbortError') {
      throw new KbApiError('请求已取消', 0, 'ABORTED');
    }
    const detail = getReadableError(networkErr);
    throw new KbApiError(`无法连接知识库服务：${detail}`, 0, 'NETWORK_ERROR');
  }

  let parsedPayload: Record<string, unknown> | null = null;
  try {
    const rawText = await response.text();
    if (rawText.trim().length > 0) {
      const jsonVal: unknown = JSON.parse(rawText);
      if (typeof jsonVal === 'object' && jsonVal !== null) {
        parsedPayload = jsonVal as Record<string, unknown>;
      }
    }
  } catch {
    parsedPayload = null;
  }

  if (!response.ok) {
    const serverMessage = extractErrorMessage(parsedPayload, response.status);
    const serverCode = extractErrorCode(parsedPayload, response.status);
    let conflictUpdatedAt: number | undefined;
    let conflictDoc: types.KbDocRecord | undefined;
    if (parsedPayload !== null) {
      const rawUpdatedAt = parsedPayload['updatedAt'] ?? parsedPayload['currentUpdatedAt'];
      if (typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt)) {
        conflictUpdatedAt = rawUpdatedAt;
      }
      const rawDoc = parsedPayload['doc'];
      if (typeof rawDoc === 'object' && rawDoc !== null && !Array.isArray(rawDoc)) {
        conflictDoc = rawDoc as types.KbDocRecord;
      }
    }
    throw new KbApiError(serverMessage, response.status, serverCode, {
      updatedAt: conflictUpdatedAt,
      conflictDoc,
    });
  }

  if (parsedPayload === null) {
    throw new KbApiError('知识库服务返回了空响应或非 JSON 数据', response.status, 'INVALID_JSON');
  }
  return parsedPayload as unknown as TResponse;
}

/**
 * 从后端错误 JSON 体提取可读提示消息。
 * @param payload 解析后的响应对象。
 * @param statusCode HTTP 状态码。
 * @returns 中文错误描述。
 */
function extractErrorMessage(payload: Record<string, unknown> | null, statusCode: number): string {
  if (statusCode === 401) return '访问令牌未配置或已失效，请输入有效的 Bearer Token';

  if (payload !== null) {
    const rawMsg = payload['message'];
    if (typeof rawMsg === 'string' && rawMsg.trim().length > 0) return rawMsg.trim();

    const rawErr = payload['error'];
    if (typeof rawErr === 'string' && rawErr.trim().length > 0) return rawErr.trim();
  }
  return `知识库接口请求失败（HTTP ${String(statusCode)}）`;
}

/**
 * 从后端错误 JSON 体提取错误码。
 * @param payload 解析后的响应对象。
 * @param statusCode HTTP 状态码。
 * @returns 错误码字符串。
 */
function extractErrorCode(payload: Record<string, unknown> | null, statusCode: number): string {
  if (payload !== null) {
    const rawCode = payload['code'];
    if (typeof rawCode === 'string' && rawCode.trim().length > 0) return rawCode.trim();
  }
  return `HTTP_${String(statusCode)}`;
}

/**
 * 提取任意异常的可读中文文本。
 * @param err 捕获到的未知异常。
 * @returns 面向用户的错误消息。
 */
export function getReadableError(err: unknown): string {
  if (err instanceof KbApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

//=== 独立知识库后端 API 契约方法

/**
 * 查询独立知识库健康状态与全库概览统计。
 * @returns 健康检查响应对象。
 */
export async function fetchHealth(): Promise<types.KbHealthResponse> {
  return kbFetchJson<types.KbHealthResponse>('/health', { method: 'GET' });
}

/**
 * 查询知识库文档摘要列表（支持关键词、多标签 AND、类型与置顶过滤）。
 * @param query 可选筛选条件对象。
 * @returns 文档列表响应。
 */
export async function listDocs(query?: types.KbListDocsQuery): Promise<types.KbListDocsResponse> {
  const searchParams = new URLSearchParams();
  const limitCount = query?.limit ?? 200;
  searchParams.set('limit', String(limitCount));

  if (query?.q !== undefined && query.q.trim().length > 0) {
    searchParams.set('q', query.q.trim());
  }
  if (query?.tags !== undefined && query.tags.length > 0) {
    const normalizedTags = query.tags
      .map((tagItem) => normalizeTagLabel(tagItem))
      .filter((tagItem) => tagItem.length > 0);
    if (normalizedTags.length > 0) {
      searchParams.set('tags', normalizedTags.join(','));
    }
  }
  if (query?.docType !== undefined) {
    searchParams.set('docType', query.docType);
  }
  if (query?.pinned === true) {
    searchParams.set('pinned', 'true');
  }
  const queryString = searchParams.toString();
  return kbFetchJson<types.KbListDocsResponse>(`/docs?${queryString}`, { method: 'GET' });
}

/**
 * 新建一篇 Markdown 文档或交互画布教程。
 * @param input 新建文档参数。
 * @returns 创建成功后的完整文档记录响应。
 */
export async function createDoc(input: types.KbCreateDocInput): Promise<types.KbDocMutateResponse> {
  return kbFetchJson<types.KbDocMutateResponse>('/docs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/**
 * 获取指定文档的完整正文/画布数据及反向链接清单。
 * @param docId 目标文档 ID。
 * @returns 文档详情与反向链接响应。
 */
export async function fetchDocDetail(docId: string): Promise<types.KbDocDetailResponse> {
  const encodedId = encodeURIComponent(docId);
  return kbFetchJson<types.KbDocDetailResponse>(`/docs/${encodedId}`, { method: 'GET' });
}

/**
 * 获取指定文档的出链、反向链接与未解析 `[[双链]]` 目标列表。
 * @param docId 目标文档 ID。
 * @returns 双向链接结构化响应。
 */
export async function fetchDocLinks(docId: string): Promise<types.KbDocLinksResponse> {
  const encodedId = encodeURIComponent(docId);
  return kbFetchJson<types.KbDocLinksResponse>(`/docs/${encodedId}/links`, { method: 'GET' });
}

/**
 * 局部更新文档标题、类型、正文、画布、标签或置顶状态。
 * @param docId 目标文档 ID。
 * @param patch 需要变更的字段集合。
 * @returns 更新后的文档记录响应。
 */
export async function patchDoc(
  docId: string,
  patch: types.KbPatchDocInput,
): Promise<types.KbDocMutateResponse> {
  const encodedId = encodeURIComponent(docId);
  return kbFetchJson<types.KbDocMutateResponse>(`/docs/${encodedId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

/**
 * 删除指定知识库文档。
 * @param docId 待删除文档 ID。
 * @returns 删除结果响应。
 */
export async function deleteDoc(docId: string): Promise<types.KbDeleteResponse> {
  const encodedId = encodeURIComponent(docId);
  return kbFetchJson<types.KbDeleteResponse>(`/docs/${encodedId}`, { method: 'DELETE' });
}

/**
 * 获取全库标签云及其对应文档数量统计。
 * @returns 标签统计响应。
 */
export async function listTags(): Promise<types.KbTagsResponse> {
  return kbFetchJson<types.KbTagsResponse>('/tags', { method: 'GET' });
}

/**
 * 获取全库知识关系图谱节点与连线数据（支持 AbortSignal 防并发竞态）。
 * @param filterTag 可选标签过滤值（不含前导 #）。
 * @param options 可选请求控制项（如 AbortSignal）。
 * @returns 关系图谱响应。
 */
export async function fetchGraph(
  filterTag?: string,
  options?: {
    readonly signal?: AbortSignal;   /** 可选请求中止信号 */
  },
): Promise<types.KbGraphResponse> {
  const normalizedFilter = normalizeTagLabel(filterTag ?? '');
  const reqInit: RequestInit = { method: 'GET', signal: options?.signal };
  if (normalizedFilter.length === 0) {
    return kbFetchJson<types.KbGraphResponse>('/graph', reqInit);
  }
  const encodedTag = encodeURIComponent(normalizedFilter);
  return kbFetchJson<types.KbGraphResponse>(`/graph?tag=${encodedTag}`, reqInit);
}

/**
 * 导出全库完整文档与画布 JSON 备份快照。
 * @returns 全库导出数据响应。
 */
export async function exportAllDocs(): Promise<types.KbExportResponse> {
  return kbFetchJson<types.KbExportResponse>('/export', { method: 'GET' });
}

//=== 标签归一化、统一搜索栏解析与枚举属性读写

/**
 * 归一化单个标签文本：去除首尾空白及前导 `#` 号。
 * @param rawTag 原始标签字符串。
 * @returns 清洗后的纯净标签名。
 */
export function normalizeTagLabel(rawTag: string): string {
  return rawTag.trim().replace(/^#+/u, '').trim();
}

/**
 * 去重并归一化标签列表（按小写不敏感去重，保留首次出现的大小写）。
 * @param rawTags 原始标签数组。
 * @returns 清洗去重后的标签数组。
 */
export function dedupeTags(rawTags: readonly string[]): string[] {
  const seenLower = new Set<string>();
  const resultList: string[] = [];
  for (const rawItem of rawTags) {
    const cleanTag = normalizeTagLabel(rawItem);
    if (cleanTag.length === 0) continue;
    const lowerKey = cleanTag.toLowerCase();
    if (seenLower.has(lowerKey)) continue;
    seenLower.add(lowerKey);
    resultList.push(cleanTag);
  }
  return resultList;
}

/**
 * 解析统一搜索框文本：将 `#标签` 片段与空格分隔的普通关键词拆分（默认全部 AND）。
 * @param rawInput 搜索输入框原始文本。
 * @returns 拆分后的标签列表与关键词列表。
 */
export function parseSearchTokens(rawInput: string): types.KbParsedSearchQuery {
  const chunks = rawInput.trim().split(/\s+/u).filter((part) => part.length > 0);
  const parsedTags: string[] = [];
  const parsedKeywords: string[] = [];
  for (const chunk of chunks) {
    if (chunk.startsWith('#')) {
      const cleanTag = normalizeTagLabel(chunk);
      if (cleanTag.length > 0) {
        parsedTags.push(cleanTag);
      }
      continue;
    }
    parsedKeywords.push(chunk);
  }
  return {
    tags: dedupeTags(parsedTags),         /** 提取的去重标签 */
    keywords: parsedKeywords,             /** 空格拆分后的检索关键词 */
  };
}

/**
 * 解析中栏单行回车快建输入：支持在标题末尾或中间附带 `#标签` 一步创建。
 * @param rawInput 快建输入框内容。
 * @returns 分离后的纯净标题与附加标签数组。
 */
export function parseQuickCreateInput(rawInput: string): {
  readonly title: string;            /** 提取后的文档标题 */
  readonly tags: readonly string[];  /** 提取后的标签列表 */
} {
  const chunks = rawInput.trim().split(/\s+/u).filter((part) => part.length > 0);
  const titleParts: string[] = [];
  const extractedTags: string[] = [];
  for (const chunk of chunks) {
    if (chunk.startsWith('#') && chunk.length > 1) {
      const cleanTag = normalizeTagLabel(chunk);
      if (cleanTag.length > 0) {
        extractedTags.push(cleanTag);
      }
      continue;
    }
    titleParts.push(chunk);
  }
  return {
    title: titleParts.join(' ').trim(),   /** 合并后的文档标题 */
    tags: dedupeTags(extractedTags),      /** 提取并去重的标签数组 */
  };
}

/**
 * 判断一篇文档摘要是否命中左侧内置视角筛选条件。
 * @param docSummary 文档摘要记录。
 * @param scope 当前激活的内置视角。
 * @returns 命中返回 true。
 */
export function matchesNavScope(docSummary: types.KbDocSummary, scope: types.KbNavScope): boolean {
  if (scope === 'all') return true;
  if (scope === 'pinned') return docSummary.pinned === true;
  if (scope === 'markdown') return docSummary.docType === 'markdown';
  return docSummary.docType === 'canvas' || docSummary.docType === 'tutorial';
}

/**
 * 判断文档摘要是否同时满足全部选中 `#标签`（严格 AND）与空格分隔关键词（严格 AND）。
 * @param docSummary 文档摘要记录。
 * @param requiredTags 必须全部命中的标签数组。
 * @param keywords 必须全部命中的关键词数组。
 * @returns 全部命中返回 true。
 */
export function matchesDocSearch(
  docSummary: types.KbDocSummary,
  requiredTags: readonly string[],
  keywords: readonly string[],
): boolean {
  const docTagLowerSet = new Set(
    docSummary.tags.map((tagItem) => normalizeTagLabel(tagItem).toLowerCase()),
  );
  for (const reqTag of requiredTags) {
    const cleanReq = normalizeTagLabel(reqTag).toLowerCase();
    if (cleanReq.length > 0 && !docTagLowerSet.has(cleanReq)) return false;
  }

  if (keywords.length === 0) return true;

  const searchableText = [
    docSummary.title,
    docSummary.excerpt ?? '',
    docSummary.summary ?? '',
    docSummary.tags.join(' '),
  ]
    .join(' ')
    .toLowerCase();

  for (const word of keywords) {
    const lowerWord = word.trim().toLowerCase();
    if (lowerWord.length > 0 && !searchableText.includes(lowerWord)) return false;
  }
  return true;
}

/**
 * 从文档标签数组中读取指定枚举属性组（`#属性.值`）的当前取值。
 * @param docTags 文档标签数组。
 * @param attrName 属性名（如 `类型`、`状态`、`领域`）。
 * @returns 枚举值，未设置返回 undefined。
 */
export function getEnumTagValue(docTags: readonly string[], attrName: string): string | undefined {
  const prefix = `${attrName}.`;
  for (const rawTag of docTags) {
    const cleanTag = normalizeTagLabel(rawTag);
    if (cleanTag.startsWith(prefix)) {
      const valuePart = cleanTag.slice(prefix.length).trim();
      if (valuePart.length > 0) return valuePart;
    }
  }
  return undefined;
}

/**
 * 原子更新或清除文档标签数组中的指定枚举属性组（`#属性.值`）。
 * @param docTags 原文档标签数组。
 * @param attrName 目标属性名。
 * @param nextValue 新属性值（传空字符串或 undefined 表示清除该属性）。
 * @returns 更新后的新标签数组。
 */
export function setEnumTagValue(
  docTags: readonly string[],
  attrName: string,
  nextValue: string | undefined,
): string[] {
  const prefix = `${attrName}.`;
  const keptTags = docTags
    .map((tagItem) => normalizeTagLabel(tagItem))
    .filter((cleanTag) => cleanTag.length > 0 && !cleanTag.startsWith(prefix));

  const trimmedVal = (nextValue ?? '').trim();
  if (trimmedVal.length > 0) {
    keptTags.unshift(`${prefix}${trimmedVal}`);
  }
  return dedupeTags(keptTags);
}

/**
 * 分离出不属于预置枚举属性组的自由 `#标签`。
 * @param docTags 文档全部标签数组。
 * @param enumGroups 枚举属性组配置清单。
 * @returns 自由标签数组。
 */
export function extractFreeTags(
  docTags: readonly string[],
  enumGroups: readonly types.KbEnumTagGroup[] = KB_ENUM_TAG_GROUPS,
): string[] {
  const enumPrefixes = enumGroups.map((group) => `${group.attrName}.`);
  const freeList: string[] = [];
  for (const rawTag of docTags) {
    const cleanTag = normalizeTagLabel(rawTag);
    if (cleanTag.length === 0) continue;
    const isEnumTag = enumPrefixes.some((prefix) => cleanTag.startsWith(prefix));
    if (!isEnumTag) {
      freeList.push(cleanTag);
    }
  }
  return dedupeTags(freeList);
}

//=== 双链 [[WikiLink]] 解析与 Markdown 预处理

/** 双链点击拦截专用虚拟协议前缀。 */
export const KB_WIKILINK_PREFIX = 'kb-wikilink://';

/**
 * 将 Markdown 文本中的 `[[目标]]` 双链转换为可被 react-markdown 安全拦截的链接，自动跳过代码块与行内代码。
 * @param markdownText 原始 Markdown 文本。
 * @returns 转换后的 Markdown 文本。
 */
export function transformWikiLinksForMarkdown(markdownText: string): string {
  const lines = markdownText.split('\n');
  let insideFence = false;
  const outputLines: string[] = [];

  for (const line of lines) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      insideFence = !insideFence;
      outputLines.push(line);
      continue;
    }
    if (insideFence) {
      outputLines.push(line);
      continue;
    }
    outputLines.push(replaceWikiLinksInInlineLine(line));
  }
  return outputLines.join('\n');
}

/**
 * 替换单行普通文本中的 `[[双链]]`，保护反引号包裹的行内代码片段不被改写。
 * @param singleLine 单行 Markdown 文本。
 * @returns 替换后的单行文本。
 */
function replaceWikiLinksInInlineLine(singleLine: string): string {
  const segments = singleLine.split(/(`[^`]*`)/gu);
  const rewrittenSegments: string[] = [];
  for (const segment of segments) {
    if (segment.startsWith('`') && segment.endsWith('`')) {
      rewrittenSegments.push(segment);
      continue;
    }
    const replaced = segment.replace(/\[\[([^[\]\n]+)\]\]/gu, (_full, rawInner: string) => {
      const innerParts = rawInner.split('|');
      const targetWithAnchor = (innerParts[0] ?? '').trim();
      const hashIdx = targetWithAnchor.indexOf('#');
      let targetName = targetWithAnchor;
      if (hashIdx >= 0) {
        targetName = targetWithAnchor.slice(0, hashIdx).trim();
      }
      const displayLabel = (innerParts[1] ?? targetWithAnchor).trim();
      if (targetName.length === 0) return _full;
      const encodedTarget = encodeURIComponent(targetName);
      return `[${displayLabel}](${KB_WIKILINK_PREFIX}${encodedTarget})`;
    });
    rewrittenSegments.push(replaced);
  }
  return rewrittenSegments.join('');
}

/**
 * 在当前全库文档列表中解析 `[[双链]]` 目标对应的文档摘要（自动剥离 `#小节` 锚点）。
 * @param targetRef 双链指向的标题或文档 ID。
 * @param docs 全库文档摘要列表。
 * @returns 命中的文档摘要，未找到返回 undefined。
 */
export function resolveWikiLinkTarget(
  targetRef: string,
  docs: readonly types.KbDocSummary[],
): types.KbDocSummary | undefined {
  const trimmedRef = targetRef.trim();
  const hashIdx = trimmedRef.indexOf('#');
  let normalizedTarget = trimmedRef;
  if (hashIdx >= 0) {
    normalizedTarget = trimmedRef.slice(0, hashIdx).trim();
  }
  if (normalizedTarget.length === 0) return undefined;

  const exactIdMatch = docs.find((docItem) => docItem.id === normalizedTarget);
  if (exactIdMatch !== undefined) return exactIdMatch;

  const exactTitleMatch = docs.find((docItem) => docItem.title.trim() === normalizedTarget);
  if (exactTitleMatch !== undefined) return exactTitleMatch;

  const lowerTarget = normalizedTarget.toLowerCase();
  return docs.find((docItem) => docItem.title.trim().toLowerCase() === lowerTarget);
}

//=== 交互画布模板、日期格式化与导出辅助

/**
 * 生成新建画布教程时的清晰 3 步起手节点与连线模板，开箱即可拖拽与演练。
 * @param title 画布教程标题。
 * @returns 标准画布数据结构。
 */
export function createDefaultCanvasData(title: string): types.KbCanvasData {
  let safeTitle = '新画布教程';
  if (title.trim().length > 0) {
    safeTitle = title.trim();
  }
  const nodeOne: types.KbCanvasNode = {
    id: 'node-step-1',                                         /** 起始步骤节点 ID */
    x: 80,                                                     /** 起始横坐标 */
    y: 120,                                                    /** 起始纵坐标 */
    width: 240,                                                /** 默认卡片宽度 */
    height: 128,                                               /** 默认卡片高度 */
    title: `1. 背景与目标`,                                    /** 步骤一标题 */
    summary: `概述「${safeTitle}」要解决的核心问题、适用边界与前置条件。`, /** 步骤一讲解 */
    color: '#4c7ef3',                                          /** 靛蓝色标 */
    group: '起点',                                             /** 所属分组 */
    stepOrder: 1,                                              /** 演练顺序 1 */
  };
  const nodeTwo: types.KbCanvasNode = {
    id: 'node-step-2',                                         /** 核心流程节点 ID */
    x: 410,                                                    /** 中间横坐标 */
    y: 120,                                                    /** 中间纵坐标 */
    width: 240,                                                /** 默认卡片宽度 */
    height: 128,                                               /** 默认卡片高度 */
    title: '2. 核心流程拆解',                                  /** 步骤二标题 */
    summary: '点击选中本卡片，在右侧属性卡补充详细讲解、配色或关联已有文档。', /** 步骤二讲解 */
    color: '#10b981',                                          /** 翠绿色标 */
    group: '执行',                                             /** 所属分组 */
    stepOrder: 2,                                              /** 演练顺序 2 */
  };
  const nodeThree: types.KbCanvasNode = {
    id: 'node-step-3',                                         /** 验收沉淀节点 ID */
    x: 740,                                                    /** 右侧横坐标 */
    y: 120,                                                    /** 右侧纵坐标 */
    width: 240,                                                /** 默认卡片宽度 */
    height: 128,                                               /** 默认卡片高度 */
    title: '3. 验收与复盘',                                    /** 步骤三标题 */
    summary: '点击顶部「教程演练模式」可按步骤高亮回放整张知识画布。', /** 步骤三讲解 */
    color: '#8b5cf6',                                          /** 紫罗兰色标 */
    group: '收口',                                             /** 所属分组 */
    stepOrder: 3,                                              /** 演练顺序 3 */
  };
  const edges: readonly types.KbCanvasEdge[] = [
    { id: 'edge-1-2', source: nodeOne.id, target: nodeTwo.id, label: '进入实施' },
    { id: 'edge-2-3', source: nodeTwo.id, target: nodeThree.id, label: '完成验收' },
  ];
  return {
    nodes: [nodeOne, nodeTwo, nodeThree],                      /** 初始三步节点 */
    edges,                                                     /** 初始步骤连线 */
    viewport: { x: 24, y: 24, zoom: 1 },                       /** 默认视口参数 */
  };
}

/**
 * 判断文档是否为画布类文档（含 `canvas` 与 `tutorial`）。
 * @param docType 文档类型枚举。
 * @returns 属于画布编辑器承载类型返回 true。
 */
export function isCanvasDocType(docType: types.KbDocType): boolean {
  return docType === 'canvas' || docType === 'tutorial';
}

/**
 * 格式化文档更新时间为紧凑可读中文字符串。
 * @param rawTime 时间戳毫秒数或 ISO 字符串。
 * @returns 格式化后的简短日期时间文本。
 */
export function formatShortTime(rawTime: number | string | undefined): string {
  if (rawTime === undefined) return '';
  const dateObj = new Date(rawTime);
  if (Number.isNaN(dateObj.getTime())) return '';
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  const hour = String(dateObj.getHours()).padStart(2, '0');
  const minute = String(dateObj.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

/**
 * 格式化本地 JSON 备份文件名时间戳 `YYYYMMDD-HHmm`。
 * @param timestampMs 当前毫秒时间戳。
 * @returns 文件名时间戳片段。
 */
export function formatBackupFileStamp(timestampMs: number): string {
  const dateObj = new Date(timestampMs);
  const year = String(dateObj.getFullYear());
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  const hour = String(dateObj.getHours()).padStart(2, '0');
  const minute = String(dateObj.getMinutes()).padStart(2, '0');
  return `${year}${month}${day}-${hour}${minute}`;
}

/**
 * 触发浏览器下载本地 JSON 备份文件。
 * @param filename 目标下载文件名。
 * @param payload 待序列化的 JSON 数据对象。
 */
export function triggerJsonDownload(filename: string, payload: unknown): void {
  const jsonContent = JSON.stringify(payload, null, 2);
  const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(objectUrl);
}
