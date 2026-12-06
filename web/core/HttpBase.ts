/**
 * 积木 AI 前端底层 HTTP 传输与鉴权令牌管理模块：
 * 1. 统一处理 Bearer 令牌本地缓存（复用 StorageUtils）、请求头注入、401 广播拦截与 [HTTP]/[ERROR] 竖线日志输出；
 * 2. 调用方：web/core/ApiClient.ts、web/core/WorkspaceApi.ts、web/core/ChecklistApi.ts。
 */
import * as storageUtils from '../utils/StorageUtils.ts';
import * as logger from './Logger.ts';

/** localStorage 存储远端 Bearer 访问令牌的键名。 */
const TOKEN_STORAGE_KEY = 'jimubots.web.token';

/** sessionStorage 存储未勾选记住登录时的临时会话令牌键名。 */
const SESSION_TOKEN_STORAGE_KEY = 'jimubots.web.sessionToken';

/** 普通 JSON HTTP 请求超时上限（毫秒），避免连接池排队或挂死拖垮整页。 */
const REQUEST_TIMEOUT_MS = 30_000;

/** 全局 401 未鉴权回调订阅列表。 */
const unauthorizedListeners = new Set<() => void>();

/** 前端接口调用异常类（携带 HTTP 状态码）。 */
export class WebApiError extends Error {
  /** HTTP 响应状态码。 */
  readonly statusCode: number;

  /**
   * 构造前端接口异常实例。
   * @param input 状态码与可读错误消息。
   */
  constructor(input: {
    /** HTTP 状态码数值。 */
    readonly statusCode: number;
    /** 可读错误提示文案。 */
    readonly message: string;
  }) {
    super(input.message);
    this.name = 'WebApiError';
    this.statusCode = input.statusCode;
  }
}

/**
 * 读取本地缓存的远端访问 Bearer 令牌（同时支持 URL `?token=` 一次性导入）。
 * 调用方：web/core/ApiClient.ts、web/core/Logger.ts、web/plugins/settings/SettingsDrawer.tsx。
 * @returns Bearer 令牌文本，未配置返回空串。
 */
export function getSavedAuthToken(): string {
  try {
    if (typeof window === 'undefined') return '';

    const queryToken = new URLSearchParams(window.location.search).get('token');
    if (queryToken !== null && queryToken.trim().length > 0) {
      const cleaned = queryToken.trim();
      storageUtils.writeStorageString({ key: TOKEN_STORAGE_KEY, value: cleaned });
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

    const persisted = storageUtils.readStorageString({ key: TOKEN_STORAGE_KEY }).trim();
    if (persisted.length > 0) return persisted;

    if (typeof window.sessionStorage !== 'undefined') {
      const sessionToken = window.sessionStorage.getItem(SESSION_TOKEN_STORAGE_KEY);
      if (sessionToken !== null && sessionToken.trim().length > 0) return sessionToken.trim();
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 保存或清除本地 Bearer 访问令牌（支持持久记住登录或仅当前标签页有效）。
 * 调用方：web/core/ApiClient.ts、web/App.tsx、web/stores/UiStore.ts、web/plugins/settings/SettingsDrawer.tsx。
 * @param input 待写入令牌文本（传空串清除）与可选记住登录开关。
 * @returns 无返回值。
 */
export function saveAuthToken(input: {
  /** 待保存的远端 Bearer 令牌（空串表示清除）。 */
  readonly token: string;
  /** 是否持久化至 localStorage（默认 true；false 仅存入 sessionStorage）。 */
  readonly remember?: boolean;
}): void {
  const clean = input.token.trim();
  if (clean.length === 0) {
    storageUtils.removeStorageKey({ key: TOKEN_STORAGE_KEY });
    try {
      if (typeof window !== 'undefined' && window.sessionStorage !== undefined) {
        window.sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
      }
    } catch {
      return;
    }
    return;
  }
  if (input.remember === false) {
    storageUtils.removeStorageKey({ key: TOKEN_STORAGE_KEY });
    try {
      if (typeof window !== 'undefined' && window.sessionStorage !== undefined) {
        window.sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, clean);
      }
    } catch {
      return;
    }
    return;
  }
  try {
    if (typeof window !== 'undefined' && window.sessionStorage !== undefined) {
      window.sessionStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
    }
  } catch {
    // 隐私模式下忽略 sessionStorage 清理异常
  }
  storageUtils.writeStorageString({ key: TOKEN_STORAGE_KEY, value: clean });
}

/**
 * 订阅 HTTP 401 未授权事件（供顶层登录对话框弹出使用）。
 * 调用方：web/core/ApiClient.ts、web/App.tsx。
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
 * 构造携带鉴权与 UI 标识的请求头对象（内部辅助，供 requestJson 调用）。
 * @param input 是否附带 JSON 请求体。
 * @returns 规范化 Headers 实例。
 */
function buildRequestHeaders(input: {
  /** 本次请求是否附带 JSON 请求体。 */
  readonly hasJsonBody: boolean;
}): Headers {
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
 * 调用方：web/core/ApiClient.ts、web/core/WorkspaceApi.ts、web/core/ChecklistApi.ts。
 * @template T
 * @param input 请求路径、HTTP 方法、请求体、业务理由与静默开关。
 * @returns 解析后的强类型 JSON 响应。
 */
export async function requestJson<T>(input: {
  /** 相对后端路由地址。 */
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
}): Promise<T> {

  //==========================================================
  //  1. 规范化请求方法、请求头与超时取消控制器
  //==========================================================
  /** 最终使用的 HTTP 方法名。 */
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

  //==========================================================
  //  2. 发送请求、拦截非 2xx 异常并输出竖线通信日志
  //==========================================================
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
