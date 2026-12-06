// @ts-check
/**
 * 飞书 SDK 工厂适配、脱敏日志器与 WSClient 构造参数工具（归属 ch_feishu 插件目录）：
 * 对齐 @larksuiteoapi/node-sdk 真实 WSClient 参数签名（wsConfig.pingTimeout、handshakeTimeoutMs 与生命周期钩子），
 * 透传 getConnectionStatus 供运行时状态同步与保活看门狗观测。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as feishuConfig from './Config.js';

export const WS_HANDSHAKE_TIMEOUT_MS = 20_000;
export const SDK_LOGGER_WARN_LEVEL = 2;
const MIN_PING_TIMEOUT_SEC = 1;
const SDK_LOG_MAX_CHARS = 260;

/**
 * 飞书 WSClient 最小运行契约与可注入 SDK 工厂类型。
 * @typedef {{
 *   start: (p: unknown) => Promise<void>,
 *   close: (p?: unknown) => void,
 *   getConnectionStatus?: () => { readonly state?: string } | undefined,
 * }} FeishuWsClientLike
 * @typedef {{
 *   readonly createClient: (opts: Record<string, unknown>) => Promise<import('@larksuiteoapi/node-sdk').Client>,
 *   readonly createDispatcher: (opts: Record<string, unknown>) =>
 *     Promise<{ register: (h: Record<string, (d: unknown) => unknown>) => unknown }>,
 *   readonly createWsClient: (opts: Record<string, unknown>) => Promise<FeishuWsClientLike>,
 * }} FeishuSdkFactory
 */

/**
 * 构造脱敏 SDK 日志适配器（静默 info/debug/trace，先全量擦除密钥再截断防半截残留）。
 * 调用方：由 ch_feishu/ClientRuntime.js 在构建客户端与 WSClient 时调用。
 * @param {{ readonly getSecrets: () => readonly string[] }} input 密钥列表读取器。
 * @returns {import('@larksuiteoapi/node-sdk').Logger} 安全日志适配器。
 */
export function createSafeSdkLogger(input) {
  /**
   * 拼接并脱敏 SDK 传入的多参数日志文本。
   * @param {readonly unknown[]} parts 原始日志参数片段数组。
   * @returns {string} 脱敏且限长后的单行日志文本。
   */
  const formatLine = (parts) => {
    /**
     * 待拼接的日志文本片段数组。
     * @type {string[]}
     */
    const out = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        out.push(part);
        continue;
      }
      if (part instanceof Error) {
        out.push(part.message);
        continue;
      }
      if (recordUtils.isPlainObject(part) && typeof part.message === 'string') {
        out.push(part.message);
      }
    }
    const clean = feishuConfig.sanitizeSecretText({ text: out.join(' '), secrets: input.getSecrets() });
    return clean.slice(0, SDK_LOG_MAX_CHARS);
  };
  return {
    /**
     * 记录脱敏后的 SDK 错误日志。
     * @param {...unknown} parts 原始错误参数。
     */
    error: (...parts) => {
      const s = formatLine(parts);
      if (s.length > 0) console.error(`[ch_feishu:sdk] ${s}`);
    },
    /**
     * 记录脱敏后的 SDK 警告日志。
     * @param {...unknown} parts 原始警告参数。
     */
    warn: (...parts) => {
      const s = formatLine(parts);
      if (s.length > 0) console.warn(`[ch_feishu:sdk] ${s}`);
    },
    /** 静默 SDK info 日志。 */
    info: () => undefined,
    /** 静默 SDK debug 日志。 */
    debug: () => undefined,
    /** 静默 SDK trace 日志。 */
    trace: () => undefined,
  };
}

/**
 * 构造基于真实 @larksuiteoapi/node-sdk WSClient 签名的初始化参数（强制 wsConfig.pingTimeout >= 1）。
 * 调用方：由 ch_feishu/ClientRuntime.js 的 startEntry 在建立 WS 长连接前调用。
 * @param {{
 *   readonly app: import('./Config.js').FeishuAppConfig,
 *   readonly pingTimeoutSec: number,
 *   readonly logger: import('@larksuiteoapi/node-sdk').Logger,
 *   readonly onReady: () => void,
 *   readonly onReconnecting: () => void,
 *   readonly onReconnected: () => void,
 *   readonly onError: (err: Error) => void,
 * }} input 应用配置、心跳秒数与连接状态回调参数。
 * @returns {Record<string, unknown> & { readonly wsConfig: { readonly pingTimeout: number } }} WSClient 参数。
 */
export function buildWsClientOptions(input) {
  let safePingTimeout = feishuConfig.DEFAULT_PING_TIMEOUT_SEC;
  if (typeof input.pingTimeoutSec === 'number' && Number.isFinite(input.pingTimeoutSec)) {
    safePingTimeout = Math.max(MIN_PING_TIMEOUT_SEC, Math.floor(input.pingTimeoutSec));
  }
  return {
    appId: input.app.appId, appSecret: input.app.appSecret, loggerLevel: SDK_LOGGER_WARN_LEVEL,
    logger: input.logger, autoReconnect: true, handshakeTimeoutMs: WS_HANDSHAKE_TIMEOUT_MS,
    wsConfig: { pingTimeout: safePingTimeout }, onReady: input.onReady, onReconnecting: input.onReconnecting,
    onReconnected: input.onReconnected, onError: input.onError,
  };
}

/**
 * 构造默认基于 @larksuiteoapi/node-sdk 的懒加载客户端工厂（透传 getConnectionStatus）。
 * 调用方：由 ch_feishu/ClientRuntime.js 在未注入测试工厂时作为默认 SDK 工厂调用。
 * @returns {FeishuSdkFactory} 默认 SDK 工厂。
 */
export function createDefaultSdkFactory() {
  return {
    /**
     * 创建飞书 OpenAPI 客户端。
     * @param {Record<string, unknown>} opts 客户端初始化参数。
     * @returns {Promise<import('@larksuiteoapi/node-sdk').Client>} 客户端实例。
     */
    async createClient(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const typed = /** @type {ConstructorParameters<typeof lark.Client>[0]} */ (/** @type {unknown} */ (opts));
      return new lark.Client(typed);
    },
    /**
     * 创建飞书长连接事件分发器。
     * @param {Record<string, unknown>} opts 分发器初始化参数。
     */
    async createDispatcher(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const typed = /** @type {ConstructorParameters<typeof lark.EventDispatcher>[0]} */ (
        /** @type {unknown} */ (opts)
      );
      return new lark.EventDispatcher(typed);
    },
    /**
     * 创建飞书 WebSocket 长连接客户端包装器。
     * @param {Record<string, unknown>} opts WSClient 初始化参数。
     * @returns {Promise<FeishuWsClientLike>} 包装后的 WS 客户端契约对象。
     */
    async createWsClient(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const typed = /** @type {ConstructorParameters<typeof lark.WSClient>[0]} */ (/** @type {unknown} */ (opts));
      const ws = new lark.WSClient(typed);
      return {
        start: (p) => ws.start(/** @type {Parameters<typeof ws.start>[0]} */ (p)),
        close: (p) => {
          ws.close(/** @type {Parameters<typeof ws.close>[0]} */ (p));
        },
        getConnectionStatus: () => ws.getConnectionStatus(),
      };
    },
  };
}
