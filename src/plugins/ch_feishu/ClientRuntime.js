// @ts-check
/**
 * 飞书多应用 SDK 运行时模块（归属 ch_feishu）：保留 wsConfig.pingTimeout、Typing 表情及起停重连状态导出。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as configMod from './Config.js';
import * as sdkAdapter from './SdkAdapter.js';

export const createSafeSdkLogger = sdkAdapter.createSafeSdkLogger;
export const buildWsClientOptions = sdkAdapter.buildWsClientOptions;

/**
 * 飞书应用运行态条目与入站回调类型定义。
 * @typedef {import('./SdkAdapter.js').FeishuWsClientLike} FeishuWsClientLike
 * @typedef {import('./SdkAdapter.js').FeishuSdkFactory} FeishuSdkFactory
 * @typedef {{
 *   readonly app: import('./Config.js').FeishuAppConfig, readonly appIdPrefix: string, botOpenId: string,
 *   client: import('@larksuiteoapi/node-sdk').Client | undefined, wsClient: FeishuWsClientLike | undefined,
 *   connected: boolean, sdkState: string, lastEventAt: number, processedCount: number,
 *   reconnectCount: number, lastError: string,
 * }} FeishuAppRuntimeEntry
 * @typedef {(p: { readonly entry: FeishuAppRuntimeEntry, readonly event: unknown }) => Promise<void>} FeishuInboundFn
 */

/** 飞书多应用长连接与表情运行时管理器。 */
export class FeishuClientRuntime {
  /**
   * 构造运行时管理器。
   * @param {{
   *   readonly feishuConfig: import('./Config.js').FeishuConfig,
   *   readonly onInboundEvent: FeishuInboundFn,
   *   readonly sdkFactory?: FeishuSdkFactory,
   * }} deps
   */
  constructor(deps) {
    /** @private @readonly */ this.config = deps.feishuConfig;                 // 飞书渠道总配置
    /** @private @readonly */ this.onInboundEvent = deps.onInboundEvent;          // 入站事件业务处理回调
    /** @private @readonly */
    this.sdkFactory = deps.sdkFactory || sdkAdapter.createDefaultSdkFactory();    // 飞书 SDK 实例工厂
    /** @private @type {boolean} */ this.disposed = false;                        // 插件是否已停机释放
    /** @private @readonly @type {FeishuAppRuntimeEntry[]} */
    this.entries = this.config.apps.map((app) => ({
      app, appIdPrefix: configMod.maskAppId({ appId: app.appId }), botOpenId: '',
      client: undefined, wsClient: undefined, connected: false, sdkState: 'idle',
      lastEventAt: 0, processedCount: 0, reconnectCount: 0, lastError: '',
    }));
  }

  /** @private 收集应用密钥供脱敏。 @returns {string[]} */
  collectSecrets() { return this.entries.map((e) => e.app.appSecret).filter((s) => s.length > 0); }

  /** 启动全部已启用应用长连接。 @returns {Promise<void>} */
  async startAll() {
    if (this.disposed) return;
    await Promise.allSettled(this.entries.filter((e) => e.app.enabled).map((entry) => this.startEntry({ entry })));
  }

  /** 启动或重启单个应用的长连接（保留 wsConfig.pingTimeout）。 @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  async startEntry(input) {
    const entry = input.entry;                                                  // 目标飞书应用运行条目
    this.stopEntry({ entry });
    if (this.disposed || !entry.app.enabled) return;

    // ==================== 1. 初始化 SDK 客户端与入站事件分发 ====================
    const secrets = this.collectSecrets();                                      // 脱敏用的应用密钥列表
    const safeLogger = sdkAdapter.createSafeSdkLogger({ getSecrets: () => secrets });
    /** @type {FeishuWsClientLike | undefined} */
    let createdWs;                                                              // 本次新建的 WS 客户端
    try {
      const client = await this.sdkFactory.createClient({
        appId: entry.app.appId, appSecret: entry.app.appSecret,
        loggerLevel: sdkAdapter.SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      if (this.disposed) return;
      entry.client = client;
      void this.probeBotOpenId({ entry });

      const dispatcher = await this.sdkFactory.createDispatcher({
        loggerLevel: sdkAdapter.SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
      });
      dispatcher.register({
        'im.message.receive_v1': (data) => {
          if (this.disposed) return;
          entry.lastEventAt = Date.now();
          void Promise.resolve().then(() => this.onInboundEvent({ entry, event: data })).catch((err) => {
            const safeErr = configMod.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
            entry.lastError = safeErr;
            console.error(`[ch_feishu] 入站派发异常 app=${entry.appIdPrefix}: ${safeErr}`);
          });
        },
        'im.message.message_read_v1': () => undefined,
        'im.message.reaction.created_v1': () => undefined,
        'im.message.reaction.deleted_v1': () => undefined,
        'im.chat.access_event.bot_p2p_chat_entered_v1': () => undefined,
      });

      // ==================== 2. 构建 WS 参数并建立长连接 ====================
      const wsOptions = sdkAdapter.buildWsClientOptions({
        app: entry.app, pingTimeoutSec: this.config.pingTimeoutSec, logger: safeLogger,
        onReady: () => {
          entry.connected = true; entry.sdkState = 'connected'; entry.lastError = '';
          console.log(`[ch_feishu] WS 已就绪 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
          if (entry.botOpenId.length === 0) void this.probeBotOpenId({ entry });
        },
        onReconnecting: () => { entry.connected = false; entry.sdkState = 'reconnecting'; entry.reconnectCount += 1; },
        onReconnected: () => {
          entry.connected = true; entry.sdkState = 'connected'; entry.lastError = '';
          if (entry.botOpenId.length === 0) void this.probeBotOpenId({ entry });
        },
        onError: (err) => {
          entry.connected = false; entry.sdkState = 'failed';
          entry.lastError = configMod.sanitizeSecretText({ text: err.message, secrets });
          console.error(`[ch_feishu] WS 连接错误 app=${entry.appIdPrefix}: ${entry.lastError}`);
        },
      });
      createdWs = await this.sdkFactory.createWsClient(wsOptions);
      if (this.disposed) { try { createdWs.close({ force: true }); } catch { /* 忽略 */ } return; }
      entry.wsClient = createdWs;
      entry.sdkState = 'connecting';
      console.log(`[ch_feishu] 启动 WSClient app=${entry.appIdPrefix} ping=${String(wsOptions.wsConfig.pingTimeout)}s`);
      await createdWs.start({ eventDispatcher: dispatcher });
      this.syncEntryConnectionState({ entry });
    } catch (err) {
      if (createdWs !== undefined) {
        try { createdWs.close({ force: true }); } catch { /* 忽略 */ }
        if (entry.wsClient === createdWs) entry.wsClient = undefined;
      }
      entry.connected = false; entry.sdkState = 'failed';
      entry.lastError = configMod.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
      console.error(`[ch_feishu] 启动应用失败 app=${entry.appIdPrefix}: ${entry.lastError}`);
    }
  }

  /** 同步 SDK 连接状态至运行条目。 @private @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  syncEntryConnectionState(input) {
    const entry = input.entry;
    if (entry.wsClient === undefined) { entry.connected = false; entry.sdkState = 'idle'; return; }
    if (typeof entry.wsClient.getConnectionStatus !== 'function') return;
    const status = entry.wsClient.getConnectionStatus();
    if (status === undefined || typeof status.state !== 'string') return;
    entry.sdkState = status.state;
    entry.connected = status.state === 'connected';
  }

  /** 手动触发指定或全部已启用应用重连。 @param {{ readonly appId?: string }} [input] */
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

  /** 停止单个应用的 WS 连接。 @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  stopEntry(input) {
    const entry = input.entry;
    const prevWs = entry.wsClient;
    entry.wsClient = undefined; entry.connected = false; entry.sdkState = 'idle';
    if (prevWs !== undefined) { try { prevWs.close({ force: true }); } catch { /* 忽略 */ } }
  }

  /** 停机关闭全部应用长连接。 @returns {Promise<void>} */
  async stopAll() {
    this.disposed = true;
    for (const entry of this.entries) { this.stopEntry({ entry }); entry.client = undefined; }
  }

  /** 添加 Typing 敲键盘表情。 @param {{ readonly entry: FeishuAppRuntimeEntry, readonly messageId: string }} input */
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
   * 删除 Typing 敲键盘表情。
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

  /** 导出脱敏连接状态快照。 @returns {import('../../Types.ts').FeishuStatusSnapshot} */
  getStatus() {
    for (const entry of this.entries) this.syncEntryConnectionState({ entry });
    return {
      enabled: this.config.enabled, pingTimeoutSec: this.config.pingTimeoutSec,
      apps: this.entries.map((entry) => ({
        appIdPrefix: entry.appIdPrefix, botId: entry.app.botId, enabled: entry.app.enabled,
        connected: entry.connected, sdkState: entry.sdkState, lastEventAt: entry.lastEventAt,
        processedCount: entry.processedCount, reconnectCount: entry.reconnectCount, lastError: entry.lastError,
      })),
    };
  }

  /** 异步探测机器人自身 open_id。 @private @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  async probeBotOpenId(input) {
    const entry = input.entry;
    if (this.disposed || entry.client === undefined) return;
    try {
      /** @type {unknown} */ const res = await entry.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      const openId = recordUtils.readStringField({
        record: recordUtils.toPlainObject(recordUtils.toPlainObject(res).bot), keys: ['open_id'],
      });
      if (openId.length > 0) entry.botOpenId = openId;
    } catch (err) {
      const safeErr = configMod.sanitizeSecretText({
        text: recordUtils.getErrorMessage(err), secrets: this.collectSecrets(),
      });
      console.warn(`[ch_feishu] 探测 bot open_id 失败 app=${entry.appIdPrefix}: ${safeErr}`);
    }
  }
}
