/**
 * JimuBots #266 / #351 调用栈页面数据加载与离线降级客户端（apps/stack-doc/StackDocApi.ts）：
 * 1. 首屏同步读取 `<script id="stack-doc-static" type="application/json">`，实现 `file://` 与离线秒开；
 * 2. 在 HTTP/HTTPS 环境下通过相对路径 `../api/playground/stack-doc*` 自动请求运行时合流数据、单轮消息列表与本机源码根路径；
 * 3. 对 401 / 403 / 404 / 离线等情况给出准确中文降级原因，绝不抛未捕获异常。
 */
import type {
  StackDocBootSummary,
  StackDocBundle,
  StackDocChainId,
  StackDocSessionSummary,
  StackDocTurnSummary,
} from '../../src/types/StackDoc.ts';

/** 实时合流接口拉取结果。 */
export interface FetchLiveStackDocResult {
  readonly ok: boolean;                      /** 是否成功拿到服务端响应 */
  readonly bundle?: StackDocBundle;          /** 服务端返回的完整数据包 */
  readonly offlineOrReason: string;          /** 失败或降级时的可读中文原因 */
  readonly statusCode: number;               /** HTTP 状态码（网络错误或 file:// 为 0） */
}

/** 会话与单轮列表拉取结果。 */
export interface FetchSessionsResult {
  readonly sessions: readonly StackDocSessionSummary[]; /** 最近活跃会话列表 */
  readonly turns: readonly StackDocTurnSummary[];       /** 最近捕获的单轮用户消息列表 */
  readonly bootSummary: StackDocBootSummary | null;     /** 当前进程启动摘要 */
  readonly traceEnabled: boolean;                       /** trace 插件是否响应 */
}

/** 清单与本机源码根路径拉取结果。 */
export interface FetchManifestResult {
  readonly ok: boolean;        /** 是否请求成功 */
  readonly sourceRoot: string; /** 仅本机回环管理员可见的源码根路径；否则为空串 */
}

/**
 * 判断当前页面是否运行于本地 `file://` 离线协议。
 * @returns `file:` 协议返回 true。
 */
export function isFileProtocol(): boolean {
  if (typeof window === 'undefined') return false;

  return window.location.protocol === 'file:';
}

/**
 * 判断当前页面是否运行于本机回环地址（`127.0.0.1` / `localhost` / `::1`）。
 * @returns 处于本机回环地址返回 true。
 */
export function isLoopbackHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/**
 * 从 HTML 内联 `<script type="application/json" id="stack-doc-static">` 中读取构建期静态 AST 快照。
 * @returns 解析成功的静态 `StackDocBundle`；缺失或损坏返回 null。
 */
export function readEmbeddedStaticBundle(): StackDocBundle | null {
  if (typeof document === 'undefined') return null;

  const el = document.getElementById('stack-doc-static');
  if (el === null) return null;

  const text = (el.textContent ?? '').trim();
  if (text.length === 0 || text === '<!--STACK_DOC_STATIC-->') return null;

  try {
    const parsed = JSON.parse(text) as StackDocBundle;
    if (parsed.meta?.schemaVersion !== 1 || !Array.isArray(parsed.chains)) return null;

    return parsed;
  } catch {
    return null;
  }
}

/**
 * 构造带可选 Bearer 鉴权头的请求头字典（与 apps/playground 保持一致）。
 * @param authToken 可选访问令牌。
 * @returns HTTP 请求头对象。
 */
function buildRequestHeaders(authToken: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const clean = authToken.trim();
  if (clean.length > 0) {
    headers.authorization = `Bearer ${clean}`;
  }
  return headers;
}

/**
 * 将服务端降级码映射为面向用户的中文说明。
 * @param reason 降级原因编码。
 * @returns 中文说明文本。
 */
export function formatDowngradeReason(reason: string): string {
  if (reason === 'insufficient_role') return '当前账号非管理员，仅展示静态视图';
  if (reason === 'trace_disabled') return 'trace 插件未启用';
  if (reason === 'imported_local') return '本地导入数据（仅本地渲染）';
  if (reason === 'file_offline') return '离线快照模式';
  if (reason === 'unauthenticated') return '需管理员令牌查看实时数据';
  if (reason === 'forbidden') return '当前角色无实时访问权限';
  if (reason === 'playground_disabled') return 'playground 插件未启用';
  if (reason === 'network_offline') return '服务端不可达';

  return reason;
}

/**
 * 向相对路径 `../api/playground/stack-doc` 请求实时合流调用栈数据包（支持按 `turnId` 严格过滤单句执行）。
 * @param input 链标识、可选会话 ID、可选单轮 ID 与可选 Bearer 令牌。
 * @returns 拉取结果与降级说明。
 */
export async function fetchLiveStackDoc(input: {
  readonly chainId: StackDocChainId;     /** 目标调用链 */
  readonly sessionId: string;            /** 可选会话 ID */
  readonly turnId?: string;              /** 可选单轮消息 ID */
  readonly authToken: string;            /** 可选 Bearer 令牌 */
  readonly revealSecrets?: boolean;      /** 仅本机回环可请求返回明文以支持前端一键灰化开关 */
}): Promise<FetchLiveStackDocResult> {
  if (isFileProtocol()) {
    return { ok: false, offlineOrReason: 'file_offline', statusCode: 0 };
  }

  const params = new URLSearchParams();
  params.set('chain', input.chainId);
  const cleanTurnId = (input.turnId ?? '').trim();
  if (cleanTurnId.length > 0) {
    params.set('turnId', cleanTurnId);
  } else if (input.sessionId.trim().length > 0) {
    params.set('sessionId', input.sessionId.trim());
  }
  if (input.revealSecrets === true) {
    params.set('revealSecrets', '1');
  }

  try {
    const res = await fetch(`../api/playground/stack-doc?${params.toString()}`, {
      headers: buildRequestHeaders(input.authToken),
      cache: 'no-store',
    });
    if (res.status === 401) {
      return { ok: false, offlineOrReason: 'unauthenticated', statusCode: 401 };
    }
    if (res.status === 403) {
      return { ok: false, offlineOrReason: 'forbidden', statusCode: 403 };
    }
    if (res.status === 404) {
      return { ok: false, offlineOrReason: 'playground_disabled', statusCode: 404 };
    }
    if (!res.ok) {
      return { ok: false, offlineOrReason: `HTTP ${String(res.status)}`, statusCode: res.status };
    }

    const payload = (await res.json()) as { readonly ok?: boolean; readonly bundle?: StackDocBundle };
    if (payload.ok === true && payload.bundle !== undefined) {
      return {
        ok: true,
        bundle: payload.bundle,
        offlineOrReason: payload.bundle.downgradeReason,
        statusCode: 200,
      };
    }
    return { ok: false, offlineOrReason: 'invalid_response', statusCode: res.status };
  } catch {
    return { ok: false, offlineOrReason: 'network_offline', statusCode: 0 };
  }
}

/**
 * 向相对路径 `../api/playground/stack-doc/sessions` 请求最近活跃会话、单轮消息列表与启动摘要。
 * @param authToken 可选 Bearer 令牌。
 * @returns 会话列表、单轮列表、启动摘要与 trace 状态。
 */
export async function fetchLiveSessions(authToken: string): Promise<FetchSessionsResult> {
  if (isFileProtocol()) {
    return { sessions: [], turns: [], bootSummary: null, traceEnabled: false };
  }

  try {
    const res = await fetch('../api/playground/stack-doc/sessions?limit=30', {
      headers: buildRequestHeaders(authToken),
      cache: 'no-store',
    });
    if (!res.ok) {
      return { sessions: [], turns: [], bootSummary: null, traceEnabled: false };
    }

    const payload = (await res.json()) as {
      readonly ok?: boolean;
      readonly traceEnabled?: boolean;
      readonly sessions?: StackDocSessionSummary[];
      readonly turns?: StackDocTurnSummary[];
      readonly bootSummary?: StackDocBootSummary | null;
    };
    if (payload.ok !== true || !Array.isArray(payload.sessions)) {
      return { sessions: [], turns: [], bootSummary: null, traceEnabled: false };
    }
    return {
      sessions: payload.sessions,
      turns: Array.isArray(payload.turns) ? payload.turns : [],
      bootSummary: payload.bootSummary ?? null,
      traceEnabled: payload.traceEnabled === true,
    };
  } catch {
    return { sessions: [], turns: [], bootSummary: null, traceEnabled: false };
  }
}

/**
 * 向 `../api/playground/stack-doc/manifest` 查询本机源码根路径（仅本机回环管理员可用）。
 * @param authToken 可选 Bearer 令牌。
 * @returns 清单与源码根路径结果。
 */
export async function fetchManifestSourceRoot(authToken: string): Promise<FetchManifestResult> {
  if (isFileProtocol()) return { ok: false, sourceRoot: '' };

  try {
    const res = await fetch('../api/playground/stack-doc/manifest', {
      headers: buildRequestHeaders(authToken),
      cache: 'no-store',
    });
    if (!res.ok) return { ok: false, sourceRoot: '' };

    const payload = (await res.json()) as {
      readonly ok?: boolean;
      readonly sourceRoot?: unknown;
    };
    if (payload.ok !== true) return { ok: false, sourceRoot: '' };

    const rootVal = typeof payload.sourceRoot === 'string' ? payload.sourceRoot.trim() : '';
    return { ok: true, sourceRoot: rootVal };
  } catch {
    return { ok: false, sourceRoot: '' };
  }
}
