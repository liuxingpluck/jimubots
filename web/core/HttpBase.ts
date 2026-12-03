/**
 * 积木 AI 前端底层 HTTP 传输与鉴权令牌管理模块：
 * 统一处理 Bearer 令牌本地缓存、请求头注入、401 广播拦截与 [HTTP]/[ERROR] 竖线日志输出。
 */
import * as logger from './Logger.ts';

/** localStorage 存储远端 Bearer 访问令牌的键名。 */
const TOKEN_STORAGE_KEY = 'jimubots.web.token';

/** 普通 JSON HTTP 请求超时上限（毫秒），避免连接池排队或挂死拖垮整页。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 全局 401 未鉴权回调订阅列表。 */
const unauthorizedListeners = new Set<() => void>();

/** 前端接口调用异常类（携带 HTTP 状态码）。 */
export class WebApiError extends Error {
  readonly statusCode: number;    /** HTTP 响应状态码 */

  /**
   * 构造前端接口异常实例。
   * @param input 状态码与可读错误消息。
   */
  constructor(input: { readonly statusCode: number; readonly message: string }) {
    super(input.message);
    this.name = 'WebApiError';
    this.statusCode = input.statusCode;
  }
}

/**
 * 读取本地缓存的远端访问 Bearer 令牌（同时支持 URL `?token=` 一次性导入）。
 * @returns Bearer 令牌文本，未配置返回空串。
 */
export function getSavedAuthToken(): string {
  try {
    if (typeof window === 'undefined') return '';

    const queryToken = new URLSearchParams(window.location.search).get('token');
    if (queryToken !== null && queryToken.trim().length > 0) {
      const cleaned = queryToken.trim();
      window.localStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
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

    const stored = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored !== null) return stored.trim();

    return '';
  } catch {
    return '';
  }
}

/**
 * 保存或清除本地 Bearer 访问令牌。
 * @param input 待写入令牌文本（传空串清除）。
 * @returns 无返回值。
 */
export function saveAuthToken(input: { readonly token: string }): void {
  try {
    if (typeof window === 'undefined') return;

    const clean = input.token.trim();
    if (clean.length === 0) {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(TOKEN_STORAGE_KEY, clean);
  } catch {
    return;
  }
}

/**
 * 订阅 HTTP 401 未授权事件（供顶层登录对话框弹出使用）。
 * @param input 监听回调配置。
 * @returns 取消订阅函数。
 */
export function onUnauthorized(input: { readonly listener: () => void }): () => void {
  unauthorizedListeners.add(input.listener);
  return () => {
    unauthorizedListeners.delete(input.listener);
  };
}

logger.configureLoggerAuth({ getToken: getSavedAuthToken });

/**
 * 构造携带鉴权与 UI 标识的请求头对象。
 * @param input 是否附带 JSON 请求体。
 * @returns 规范化 Headers 实例。
 */
export function buildRequestHeaders(input: { readonly hasJsonBody: boolean }): Headers {
  const headers = new Headers();
  headers.set('x-jimubots-ui', '1');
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
 * 统一执行 JSON HTTP 请求并记录 [HTTP] 竖线日志。
 * @template T
 * @param input 请求路径、HTTP 方法、请求体、业务理由与静默开关。
 * @returns 解析后的强类型 JSON 响应。
 */
export async function requestJson<T>(input: {
  readonly path: string;                  /** 相对后端路由地址 */
  readonly method?: string;               /** HTTP 方法（默认 GET） */
  readonly body?: unknown;                /** 可选 JSON 请求体 */
  readonly reason: string;                /** 业务调用原因说明 */
  readonly silent?: boolean;              /** 是否静默本次 HTTP 日志 */
  readonly suppressAuthEvent?: boolean;   /** 是否抑制 401 全局通知 */
}): Promise<T> {
  let method = 'GET';
  if (input.method !== undefined) {
    method = input.method;
  }
  const hasJsonBody = input.body !== undefined;
  const headers = buildRequestHeaders({ hasJsonBody });
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const init: RequestInit = { method, headers, signal: controller.signal };
  if (hasJsonBody) {
    init.body = JSON.stringify(input.body);
  }

  const startedAt = performance.now();
  try {
    const response = await fetch(input.path, init);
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
        from: 'ApiClient',
        target: `${method} ${input.path}`,
        reason: input.reason,
        detail: `status=${String(response.status)} ${errText}`,
      });
      throw new WebApiError({ statusCode: response.status, message: errText });
    }

    if (input.silent !== true) {
      logger.logLine({
        tag: 'HTTP',
        from: 'ApiClient',
        target: `${method} ${input.path}`,
        reason: input.reason,
        detail: `${String(response.status)} (${String(elapsedMs)}ms)`,
      });
    }
    return (await response.json()) as T;
  } catch (err: unknown) {
    if (err instanceof WebApiError) {
      throw err;
    }
    if (controller.signal.aborted) {
      const timeoutMsg = `请求超时（>${String(Math.round(REQUEST_TIMEOUT_MS / 1000))}s）`;
      logger.logLine({
        tag: 'ERROR',
        from: 'ApiClient',
        target: `${method} ${input.path}`,
        reason: input.reason,
        detail: timeoutMsg,
      });
      throw new WebApiError({ statusCode: 408, message: timeoutMsg });
    }
    throw err;
  } finally {
    window.clearTimeout(timeoutId);
  }
}
