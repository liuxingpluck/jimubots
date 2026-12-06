/**
 * 积木 AI 独立手机端底层 HTTP 传输与公网 Bearer 令牌管理模块：
 * 1. 所有请求统一强制走根相对路径 /api/...，确保在 /m/、/m/index.html 与公网 FRPC 映射下 100% 命中；
 * 2. 管理 localStorage['jimubots.mobile.authToken']（记住登录）与 sessionStorage 临时令牌、
 *    请求头 Bearer 注入及全局 401 退回登录门禁监听；
 * 3. 调用方：ApiClient.ts、BotAdminApi.ts、WorkspaceApi.ts、ChecklistApi.ts。
 */
import * as storageUtils from '../utils/StorageUtils.ts';
import * as logger from './Logger.ts';

/** localStorage 存储手机端持久 Bearer 访问令牌的键名。 */
export const MOBILE_TOKEN_STORAGE_KEY = 'jimubots.mobile.authToken';

/** sessionStorage 存储未勾选记住登录时的临时会话令牌键名。 */
const MOBILE_SESSION_TOKEN_KEY = 'jimubots.mobile.sessionAuthToken';

/** 普通 JSON HTTP 请求超时上限（毫秒）。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 全局 401 未鉴权回调订阅列表。 */
const unauthorizedListeners = new Set<() => void>();

/** 手机端接口调用异常类（携带 HTTP 状态码）。 */
export class MobileApiError extends Error {
  /** HTTP 响应状态码。 */
  readonly statusCode: number;

  /**
   * 构造手机端接口异常实例。
   * @param input 状态码与可读错误消息。
   */
  constructor(input: {
    /** HTTP 状态码数值。 */
    readonly statusCode: number;
    /** 可读错误提示文案。 */
    readonly message: string;
  }) {
    super(input.message);
    this.name = 'MobileApiError';
    this.statusCode = input.statusCode;
  }
}

/**
 * 读取当前手机端缓存的远端访问 Bearer 令牌（支持 URL `?token=` 一次性安全导入）。
 * 调用方：ApiClient.ts、Logger.ts、MobileAuthGate.tsx。
 * @returns Bearer 令牌文本，未配置返回空串。
 */
export function getSavedAuthToken(): string {
  try {
    if (typeof window === 'undefined') return '';

    const queryToken = new URLSearchParams(window.location.search).get('token');
    if (queryToken !== null && queryToken.trim().length > 0) {
      const cleaned = queryToken.trim();
      storageUtils.writeStorageString({ key: MOBILE_TOKEN_STORAGE_KEY, value: cleaned });
      storageUtils.removeSessionStorageKey({ key: MOBILE_SESSION_TOKEN_KEY });
      try {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('token');
        if (window.history !== undefined && typeof window.history.replaceState === 'function') {
          window.history.replaceState(null, '', cleanUrl.toString());
        }
      } catch {
        return cleaned;
      }
      return cleaned;
    }

    const persisted = storageUtils.readStorageString({ key: MOBILE_TOKEN_STORAGE_KEY }).trim();
    if (persisted.length > 0) return persisted;

    return storageUtils.readSessionStorageString({ key: MOBILE_SESSION_TOKEN_KEY }).trim();
  } catch {
    return '';
  }
}

/**
 * 保存或清除手机端 Bearer 访问令牌（支持持久记住登录或仅本标签页临时记忆）。
 * 调用方：ApiClient.ts、UiStore.ts、MobileAuthGate.tsx。
 * @param input 待写入令牌文本（传空串全部清除）与是否持久记住标记。
 * @returns 无返回值。
 */
export function saveAuthToken(input: {
  /** 待保存的远端 Bearer 令牌（空串表示清除）。 */
  readonly token: string;
  /** 是否持久化到 localStorage（默认 true；false 时仅存于 sessionStorage）。 */
  readonly remember?: boolean;
}): void {
  const clean = input.token.trim();
  if (clean.length === 0) {
    storageUtils.removeStorageKey({ key: MOBILE_TOKEN_STORAGE_KEY });
    storageUtils.removeSessionStorageKey({ key: MOBILE_SESSION_TOKEN_KEY });
    return;
  }
  if (input.remember === false) {
    storageUtils.removeStorageKey({ key: MOBILE_TOKEN_STORAGE_KEY });
    storageUtils.writeSessionStorageString({ key: MOBILE_SESSION_TOKEN_KEY, value: clean });
    return;
  }
  storageUtils.removeSessionStorageKey({ key: MOBILE_SESSION_TOKEN_KEY });
  storageUtils.writeStorageString({ key: MOBILE_TOKEN_STORAGE_KEY, value: clean });
}

/**
 * 订阅 HTTP 401 未授权事件（遇到任何 401 自动退回手机登录门禁）。
 * 调用方：ApiClient.ts、App.tsx。
 * @param input 监听回调配置。
 * @returns 取消订阅函数。
 */
export function onUnauthorized(input: {
  /** 鉴权失效（401）时触发的回调。 */
  readonly listener: () => void;
}): () => void {
  unauthorizedListeners.add(input.listener);
  return () => {
    unauthorizedListeners.delete(input.listener);
  };
}

logger.configureLoggerAuth({ getToken: getSavedAuthToken });

/**
 * 构造携带鉴权与手机端标识的请求头对象。
 * @param input 是否附带 JSON 请求体。
 * @returns 规范化 Headers 实例。
 */
function buildRequestHeaders(input: {
  /** 本次请求是否附带 JSON 请求体。 */
  readonly hasJsonBody: boolean;
}): Headers {
  const headers = new Headers();
  headers.set('x-jimubots-ui', '1');
  headers.set('x-jimubots-mobile', '1');
  if (input.hasJsonBody) {
    headers.set('content-type', 'application/json');
  }
  const token = getSavedAuthToken();
  if (token.length > 0) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return headers;
}

/**
 * 将入参接口路径规范为带反代前缀的 `/api/...` 地址（直连 `/m/` 走 `/api/...`，反代 `/s8/m/` 走 `/s8/api/...`）。
 * @param rawPath 原始接口路径。
 * @returns 规范化后的最终请求路径。
 */
function normalizeApiPath(rawPath: string): string {
  let cleanPath = rawPath.trim();
  if (cleanPath.startsWith('./api/')) {
    cleanPath = cleanPath.slice(1);
  }
  if (cleanPath.startsWith('api/')) {
    cleanPath = `/${cleanPath}`;
  }
  const basePrefix = logger.resolveMobileBasePrefix();
  if (basePrefix.length > 0 && cleanPath.startsWith('/api/')) return `${basePrefix}${cleanPath}`;

  return cleanPath;
}

/**
 * 统一执行 JSON HTTP 请求并记录 [HTTP] 竖线日志。
 * 调用方：ApiClient.ts、BotAdminApi.ts、WorkspaceApi.ts、ChecklistApi.ts。
 * @template T
 * @param input 请求路径、HTTP 方法、请求体、业务理由与静默开关。
 * @returns 解析后的强类型 JSON 响应。
 */
export async function requestJson<T>(input: {
  /** 根相对后端路由地址（必须以 `/api/` 开头）。 */
  readonly path: string;
  /** HTTP 方法（默认 GET）。 */
  readonly method?: string;
  /** 可选 JSON 请求体对象。 */
  readonly body?: unknown;
  /** 业务调用原因中文说明。 */
  readonly reason: string;
  /** 是否静默本次 HTTP 日志输出。 */
  readonly silent?: boolean;
  /** 是否抑制 401 全局未鉴权通知。 */
  readonly suppressAuthEvent?: boolean;
  /** 可选请求超时毫秒数（默认 30 秒，大附件上传可适当放大）。 */
  readonly timeoutMs?: number;
}): Promise<T> {

  //==========================================================
  //  1. 规范化根相对路径、请求方法、请求头与超时控制器
  //==========================================================
  const apiPath = normalizeApiPath(input.path);
  let method = 'GET';
  if (input.method !== undefined) {
    method = input.method;
  }
  let timeoutLimit = REQUEST_TIMEOUT_MS;
  if (input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutLimit = input.timeoutMs;
  }
  const hasJsonBody = input.body !== undefined;
  const headers = buildRequestHeaders({ hasJsonBody });
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => {
    controller.abort();
  }, timeoutLimit);
  const init: RequestInit = { method, headers, signal: controller.signal };
  if (hasJsonBody) {
    init.body = JSON.stringify(input.body);
  }

  //==========================================================
  //  2. 发送请求、拦截非 2xx 与 401 鉴权失效并记录日志
  //==========================================================
  const startedAt = performance.now();
  try {
    const response = await fetch(apiPath, init);
    const elapsedMs = Math.round(performance.now() - startedAt);

    if (!response.ok) {
      let errText = `请求失败（HTTP ${String(response.status)}）`;
      const parsedErr = (await response.json().catch(() => ({}))) as { readonly error?: string };
      if (typeof parsedErr.error === 'string' && parsedErr.error.trim().length > 0) {
        errText = parsedErr.error.trim();
      }
      if (response.status === 401 && input.suppressAuthEvent !== true) {
        for (const listener of unauthorizedListeners) {
          listener();
        }
      }
      logger.logLine({
        tag: 'ERROR',
        from: 'MobileApi',
        target: `${method} ${apiPath}`,
        reason: input.reason,
        detail: `status=${String(response.status)} ${errText}`,
      });
      throw new MobileApiError({ statusCode: response.status, message: errText });
    }

    if (input.silent !== true) {
      logger.logLine({
        tag: 'HTTP',
        from: 'MobileApi',
        target: `${method} ${apiPath}`,
        reason: input.reason,
        detail: `${String(response.status)} (${String(elapsedMs)}ms)`,
      });
    }
    return (await response.json()) as T;
  } catch (err: unknown) {
    if (err instanceof MobileApiError) {
      throw err;
    }
    if (controller.signal.aborted) {
      const timeoutMsg = `请求超时（>${String(Math.round(timeoutLimit / 1000))}s）`;
      logger.logLine({
        tag: 'ERROR',
        from: 'MobileApi',
        target: `${method} ${apiPath}`,
        reason: input.reason,
        detail: timeoutMsg,
      });
      throw new MobileApiError({ statusCode: 408, message: timeoutMsg });
    }
    throw err;
  } finally {
    window.clearTimeout(timeoutId);
  }
}
