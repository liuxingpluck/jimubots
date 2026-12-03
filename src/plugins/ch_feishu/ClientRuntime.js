// @ts-check
/**
 * 飞书多应用 SDK 运行时与长连接健康管理模块（归属 ch_feishu 插件目录）：
 * 1. 为每个启用应用创建独立 Client 与 WSClient，强制传入 wsConfig.pingTimeout >= 1 防 TCP 半开假在线；
 * 2. 管理敲键盘 Typing 表情创建与撤回、生命周期日志及自身 open_id 探测；
 * 3. 提供 startAll / stopAll / reconnect / getStatus（严格脱敏，绝不回显 appSecret）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as configMod from './Config.js';

const WS_HANDSHAKE_TIMEOUT_MS = 20_000;
const MIN_PING_TIMEOUT_SEC = 1;
const SDK_LOGGER_WARN_LEVEL = 2;

/**
 * 飞书运行态条目与可注入 SDK 工厂类型。
 * @typedef {{
 *   readonly app: import('./Config.js').FeishuAppConfig, readonly appIdPrefix: string, botOpenId: string,
 *   client: import('@larksuiteoapi/node-sdk').Client | undefined,
 *   wsClient: { start: (p: unknown) => Promise<void>, close: (p?: unknown) => void } | undefined,
 *   connected: boolean, lastEventAt: number, processedCount: number, reconnectCount: number, lastError: string,
 * }} FeishuAppRuntimeEntry
 * @typedef {{
 *   readonly createClient: (opts: Record<string, unknown>) => Promise<import('@larksuiteoapi/node-sdk').Client>,
 *   readonly createDispatcher: (opts: Record<string, unknown>) =>
 *     Promise<{ register: (h: Record<string, (d: unknown) => unknown>) => unknown }>,
 *   readonly createWsClient: (opts: Record<string, unknown>) =>
 *     Promise<{ start: (p: unknown) => Promise<void>, close: (p?: unknown) => void }>,
 * }} FeishuSdkFactory
 */

/**
 * 构造脱敏 SDK 日志适配器（静默 info/debug/trace）。
 * @param {{ readonly getSecrets: () => readonly string[] }} input 密钥列表读取器。
 * @returns {import('@larksuiteoapi/node-sdk').Logger} 安全日志适配器。
 */
export function createSafeSdkLogger(input) {
  /** @param {readonly unknown[]} parts @returns {string} */
  const formatLine = (parts) => {
    const out = /** @type {string[]} */ ([]);
    for (const part of parts) {
      if (typeof part === 'string') { out.push(part); continue; }
      if (part instanceof Error) { out.push(part.message); continue; }
      if (recordUtils.isPlainObject(part) && typeof part.message === 'string') out.push(part.message);
    }
    return configMod.sanitizeSecretText({ text: out.join(' ').slice(0, 260), secrets: input.getSecrets() });
  };
  return {
    /** 记录脱敏错误日志。 */
    error: (...parts) => { const s = formatLine(parts); if (s.length > 0) console.error(`[ch_feishu:sdk] ${s}`); },
    /** 记录脱敏警告日志。 */
    warn: (...parts) => { const s = formatLine(parts); if (s.length > 0) console.warn(`[ch_feishu:sdk] ${s}`); },
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
  };
}

/**
 * 构造强制带 wsConfig.pingTimeout >= 1 的 WSClient 初始化参数（根治 armLiveness 空返回假在线）。
 * @param {{
 *   readonly app: import('./Config.js').FeishuAppConfig, readonly pingTimeoutSec: number,
 *   readonly logger: import('@larksuiteoapi/node-sdk').Logger, readonly onReady: () => void,
 *   readonly onReconnecting: () => void, readonly onReconnected: () => void, readonly onError: (err: Error) => void,
 * }} input 参数。
 * @returns {Record<string, unknown> & { readonly wsConfig: { readonly pingTimeout: number } }} WSClient 参数。
 */
export function buildWsClientOptions(input) {
  let safePingTimeout = configMod.DEFAULT_PING_TIMEOUT_SEC;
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

/** 构造默认基于 @larksuiteoapi/node-sdk 的懒加载客户端工厂。 @returns {FeishuSdkFactory} */
function createDefaultSdkFactory() {
  return {
    async createClient(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const typed = /** @type {ConstructorParameters<typeof lark.Client>[0]} */ (/** @type {unknown} */ (opts));
      return new lark.Client(typed);
    },
    async createDispatcher(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const typed = /** @type {ConstructorParameters<typeof lark.EventDispatcher>[0]} */ (
        /** @type {unknown} */ (opts)
      );
      return new lark.EventDispatcher(typed);
    },
    async createWsClient(opts) {
      const lark = await import('@larksuiteoapi/node-sdk');
      const typed = /** @type {ConstructorParameters<typeof lark.WSClient>[0]} */ (/** @type {unknown} */ (opts));
      const ws = new lark.WSClient(typed);
      return {
        start: (p) => ws.start(/** @type {Parameters<typeof ws.start>[0]} */ (p)),
        close: (p) => { ws.close(/** @type {Parameters<typeof ws.close>[0]} */ (p)); },
      };
    },
  };
}

/**
 * 入站消息处理回调类型。
 * @typedef {(p: { readonly entry: FeishuAppRuntimeEntry, readonly event: unknown }) => Promise<void>} FeishuInboundFn
 */

/** 飞书多应用长连接与表情反应运行时管理器。 */
export class FeishuClientRuntime {
  /**
   * 构造运行时管理器。
   * @param {{
   *   readonly feishuConfig: import('./Config.js').FeishuConfig,
   *   readonly onInboundEvent: FeishuInboundFn,
   *   readonly sdkFactory?: FeishuSdkFactory,
   * }} deps 参数。
   */
  constructor(deps) {
    /** @private @readonly */ this.config = deps.feishuConfig;
    /** @private @readonly */ this.onInboundEvent = deps.onInboundEvent;
    /** @private @readonly */ this.sdkFactory = deps.sdkFactory || createDefaultSdkFactory();
    /** @private @readonly @type {FeishuAppRuntimeEntry[]} */
    this.entries = this.config.apps.map((app) => ({
      app, appIdPrefix: configMod.maskAppId({ appId: app.appId }), botOpenId: '',
      client: undefined, wsClient: undefined, connected: false, lastEventAt: 0,
      processedCount: 0, reconnectCount: 0, lastError: '',
    }));
  }

  /** 并发启动全部 enabled=true 的飞书应用长连接。 @returns {Promise<void>} */
  async startAll() {
    await Promise.allSettled(this.entries.filter((e) => e.app.enabled).map((entry) => this.startEntry({ entry })));
  }

  /**
   * 启动或重建单个应用的 REST Client 与 WSClient 长连接。
   * @param {{ readonly entry: FeishuAppRuntimeEntry }} input 运行条目。
   * @returns {Promise<void>} 完成承诺。
   */
  async startEntry(input) {
    const entry = input.entry;
    this.stopEntry({ entry });
    if (!entry.app.enabled) return;
    const secrets = this.entries.map((e) => e.app.appSecret).filter((s) => s.length > 0);
    const safeLogger = createSafeSdkLogger({ getSecrets: () => secrets });
    try {
      entry.client = await this.sdkFactory.createClient({
        appId: entry.app.appId, appSecret: entry.app.appSecret,
        loggerLevel: SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      const dispatcher = await this.sdkFactory.createDispatcher({
        loggerLevel: SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      dispatcher.register({
        'im.message.receive_v1': (data) => {
          entry.lastEventAt = Date.now();
          void this.onInboundEvent({ entry, event: data });
        },
        'im.message.message_read_v1': () => undefined, 'im.message.reaction.created_v1': () => undefined,
        'im.message.reaction.deleted_v1': () => undefined,
        'im.chat.access_event.bot_p2p_chat_entered_v1': () => undefined,
      });
      const wsOptions = buildWsClientOptions({
        app: entry.app, pingTimeoutSec: this.config.pingTimeoutSec, logger: safeLogger,
        onReady: () => {
          entry.connected = true;
          entry.lastError = '';
          console.log(`[ch_feishu] WS 已就绪 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
          void this.probeBotOpenId({ entry });
        },
        onReconnecting: () => {
          entry.connected = false;
          entry.reconnectCount += 1;
          console.warn(`[ch_feishu] WS 重连中 app=${entry.appIdPrefix} count=${String(entry.reconnectCount)}`);
        },
        onReconnected: () => {
          entry.connected = true;
          entry.lastError = '';
          console.log(`[ch_feishu] WS 重连成功 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
        },
        onError: (err) => {
          entry.connected = false;
          entry.lastError = configMod.sanitizeSecretText({ text: err.message, secrets });
          console.error(`[ch_feishu] WS 连接错误 app=${entry.appIdPrefix}: ${entry.lastError}`);
        },
      });
      entry.wsClient = await this.sdkFactory.createWsClient(wsOptions);
      const pingSec = String(wsOptions.wsConfig.pingTimeout);
      console.log(`[ch_feishu] 启动 WSClient app=${entry.appIdPrefix} bot=${entry.app.botId} ping=${pingSec}s`);
      await entry.wsClient.start({ eventDispatcher: dispatcher });
    } catch (err) {
      entry.connected = false;
      entry.lastError = configMod.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
      console.error(`[ch_feishu] 启动应用失败 app=${entry.appIdPrefix}: ${entry.lastError}`);
    }
  }

  /**
   * 手动触发指定或全部已启用应用重连。
   * @param {{ readonly appId?: string }} [input] 可选应用 ID。
   * @returns {Promise<import('../../Types.ts').FeishuReconnectResult>} 重连结果。
   */
  async reconnect(input = {}) {
    let targetId = '';
    if (typeof input.appId === 'string') targetId = input.appId.trim();
    const targets = this.entries.filter((e) => {
      if (targetId.length > 0) return e.app.appId === targetId || e.appIdPrefix === targetId;

      return e.app.enabled;
    });
    if (targetId.length > 0 && targets.length === 0) throw new Error(`未找到匹配的飞书应用: ${targetId}`);
    const reconnected = /** @type {string[]} */ ([]);
    for (const entry of targets) {
      if (entry.app.enabled) { await this.startEntry({ entry }); reconnected.push(entry.appIdPrefix); }
    }
    return { ok: true, reconnected, status: this.getStatus() };
  }

  /** 停止单个应用的 WS 连接并清理句柄。 @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  stopEntry(input) {
    const prevWs = input.entry.wsClient;
    input.entry.wsClient = undefined;
    input.entry.connected = false;
    if (prevWs !== undefined) {
      try { prevWs.close({ force: true }); } catch { /* 忽略关闭未就绪 WS 异常 */ }
    }
  }

  /** 停机或卸载时关闭全部应用长连接。 */
  stopAll() {
    for (const entry of this.entries) { this.stopEntry({ entry }); entry.client = undefined; }
  }

  /**
   * 为入站消息添加 Typing 敲键盘表情。
   * @param {{ readonly entry: FeishuAppRuntimeEntry, readonly messageId: string }} input 参数。
   */
  async addTypingReaction(input) {
    if (input.entry.client === undefined || input.messageId.trim().length === 0) return '';
    try {
      const res = await input.entry.client.im.v1.messageReaction.create({
        path: { message_id: input.messageId }, data: { reaction_type: { emoji_type: 'Typing' } },
      });
      return recordUtils.readStringField({ record: recordUtils.toPlainObject(res.data), keys: ['reaction_id'] });
    } catch { return ''; }
  }

  /**
   * 删除消息上的 Typing 敲键盘表情回应。
   * @param {{ readonly entry: FeishuAppRuntimeEntry, readonly messageId: string, readonly reactionId: string }} input
   */
  async deleteTypingReaction(input) {
    if (input.entry.client === undefined || input.reactionId.trim().length === 0) return;
    try {
      await input.entry.client.im.v1.messageReaction.delete({
        path: { message_id: input.messageId, reaction_id: input.reactionId },
      });
    } catch { /* 忽略表情删除异常 */ }
  }

  /** 按 appId 定位运行条目。 @param {{ readonly appId?: string }} [input] @returns {FeishuAppRuntimeEntry | undefined} */
  resolveEntry(input = {}) {
    let targetId = '';
    if (typeof input.appId === 'string') targetId = input.appId.trim();
    if (targetId.length > 0) return this.entries.find((i) => i.app.appId === targetId || i.appIdPrefix === targetId);
    const connected = this.entries.find((item) => item.app.enabled && item.client !== undefined);
    if (connected !== undefined) return connected;

    return this.entries.find((item) => item.app.enabled);
  }

  /** 导出脱敏连接状态快照（绝不含 appSecret 明文）。 @returns {import('../../Types.ts').FeishuStatusSnapshot} */
  getStatus() {
    return {
      enabled: this.config.enabled, pingTimeoutSec: this.config.pingTimeoutSec,
      apps: this.entries.map((entry) => ({
        appIdPrefix: entry.appIdPrefix, botId: entry.app.botId, enabled: entry.app.enabled,
        connected: entry.connected, lastEventAt: entry.lastEventAt, processedCount: entry.processedCount,
        reconnectCount: entry.reconnectCount, lastError: entry.lastError,
      })),
    };
  }

  /** 异步探测机器人自身 open_id。 @private @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  async probeBotOpenId(input) {
    if (input.entry.client === undefined) return;
    try {
      /** @type {unknown} */
      const res = await input.entry.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      const botObj = recordUtils.toPlainObject(recordUtils.toPlainObject(res).bot);
      const openId = recordUtils.readStringField({ record: botObj, keys: ['open_id'] });
      if (openId.length > 0) input.entry.botOpenId = openId;
    } catch { /* 探测失败不影响收发 */ }
  }
}