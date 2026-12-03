// @ts-check
/**
 * 飞书多应用 SDK 运行时与长连接健康管理模块（归属 ch_feishu 插件目录）：
 * 1. 为每个应用条目维护单调递增 generation 代际编号与串行锁，杜绝并发重连或停机泄漏僵尸连接；
 * 2. 入站事件派发统一 .catch() 兜底防未捕获拒绝，并同步真实 SDK 状态与保活看门狗自动重连恢复；
 * 3. 管理敲键盘 Typing 表情创建与撤回、自身 open_id 探测及脱敏状态导出。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as configMod from './Config.js';
import * as sdkAdapter from './SdkAdapter.js';

export const createSafeSdkLogger = sdkAdapter.createSafeSdkLogger;
export const buildWsClientOptions = sdkAdapter.buildWsClientOptions;

const DEFAULT_DISCONNECT_RECOVER_MS = 30_000;
const PING_TO_RECOVER_MULTIPLIER = 3;
const MS_PER_SEC = 1000;

/**
 * 飞书应用运行态条目与入站回调类型定义。
 * @typedef {import('./SdkAdapter.js').FeishuWsClientLike} FeishuWsClientLike
 * @typedef {import('./SdkAdapter.js').FeishuSdkFactory} FeishuSdkFactory
 * @typedef {{
 *   readonly app: import('./Config.js').FeishuAppConfig, readonly appIdPrefix: string, botOpenId: string,
 *   client: import('@larksuiteoapi/node-sdk').Client | undefined, wsClient: FeishuWsClientLike | undefined,
 *   connected: boolean, sdkState: string, lastEventAt: number, lastAliveAt: number, lastCheckAt: number,
 *   startedAt: number, processedCount: number, reconnectCount: number, lastError: string,
 *   generation: number, opTail: Promise<void>,
 * }} FeishuAppRuntimeEntry
 * @typedef {(p: { readonly entry: FeishuAppRuntimeEntry, readonly event: unknown }) => Promise<void>} FeishuInboundFn
 */

/** 飞书多应用长连接、代际并发锁与保活看门狗运行时管理器。 */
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
    /** @private @readonly */ this.sdkFactory = deps.sdkFactory || sdkAdapter.createDefaultSdkFactory();
    /** @private @type {boolean} */ this.disposed = false;
    /** @private @type {ReturnType<typeof setInterval> | undefined} */ this.livenessTimer = undefined;
    /** @private @type {boolean} */ this.livenessRunning = false;
    /** @private @readonly @type {FeishuAppRuntimeEntry[]} */
    this.entries = this.config.apps.map((app) => ({
      app, appIdPrefix: configMod.maskAppId({ appId: app.appId }), botOpenId: '',
      client: undefined, wsClient: undefined, connected: false, sdkState: 'idle',
      lastEventAt: 0, lastAliveAt: 0, lastCheckAt: 0, startedAt: 0,
      processedCount: 0, reconnectCount: 0, lastError: '',
      generation: 0, opTail: Promise.resolve(),
    }));
  }

  /** @private 收集当前已配置的全部应用密钥。 @returns {string[]} */
  collectSecrets() {
    return this.entries.map((e) => e.app.appSecret).filter((s) => s.length > 0);
  }

  /** @private 安全关闭指定 WSClient（吞掉未就绪关闭异常）。 @param {FeishuWsClientLike | undefined} wsClient */
  closeWsSafely(wsClient) {
    if (wsClient === undefined) return;

    try { wsClient.close({ force: true }); } catch { /* 忽略关闭未就绪 WS 异常 */ }
  }

  /** 启动全部已启用应用长连接与定时保活看门狗。 @returns {Promise<void>} */
  async startAll() {
    if (this.disposed) return;

    this.startLivenessWatchdog();
    await Promise.allSettled(this.entries.filter((e) => e.app.enabled).map((entry) => this.startEntry({ entry })));
  }

  /**
   * 按条目串行锁与代际编号启动或重建单个应用的长连接（彻底拦截并发僵尸连接）。
   * @param {{ readonly entry: FeishuAppRuntimeEntry }} input 运行条目。
   * @returns {Promise<void>} 排队及启动完成承诺。
   */
  startEntry(input) {
    const entry = input.entry;
    this.stopEntry({ entry });
    if (this.disposed || !entry.app.enabled) return entry.opTail;

    const targetGen = entry.generation;
    const runStart = async () => {
      if (this.disposed || entry.generation !== targetGen || !entry.app.enabled) return;

      const secrets = this.collectSecrets();
      const safeLogger = sdkAdapter.createSafeSdkLogger({ getSecrets: () => secrets });
      /** @type {FeishuWsClientLike | undefined} */
      let createdWs;
      try {
        const client = await this.sdkFactory.createClient({
          appId: entry.app.appId, appSecret: entry.app.appSecret,
          loggerLevel: sdkAdapter.SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
        });
        if (this.disposed || entry.generation !== targetGen) return;

        entry.client = client;
        entry.startedAt = Date.now();
        entry.lastAliveAt = entry.startedAt;
        void this.probeBotOpenId({ entry, generation: targetGen });

        const dispatcher = await this.sdkFactory.createDispatcher({
          loggerLevel: sdkAdapter.SDK_LOGGER_WARN_LEVEL, logger: safeLogger,
        });
        if (this.disposed || entry.generation !== targetGen) return;

        this.registerInboundHandlers({ dispatcher, entry, targetGen, secrets });
        const wsOptions = this.buildEntryWsOptions({ entry, targetGen, safeLogger, secrets });
        createdWs = await this.sdkFactory.createWsClient(wsOptions);
        if (this.disposed || entry.generation !== targetGen) {
          this.closeWsSafely(createdWs);
          return;
        }
        entry.wsClient = createdWs;
        entry.sdkState = 'connecting';
        const pingSec = String(wsOptions.wsConfig.pingTimeout);
        console.log(`[ch_feishu] 启动 WSClient app=${entry.appIdPrefix} bot=${entry.app.botId} ping=${pingSec}s`);
        await createdWs.start({ eventDispatcher: dispatcher });
        if (this.disposed || entry.generation !== targetGen) {
          this.closeWsSafely(createdWs);
          if (entry.wsClient === createdWs) entry.wsClient = undefined;
          entry.connected = false;
          entry.sdkState = 'idle';
          return;
        }
        this.syncEntryConnectionState({ entry });
      } catch (err) {
        if (createdWs !== undefined) {
          this.closeWsSafely(createdWs);
          if (entry.wsClient === createdWs) entry.wsClient = undefined;
        }
        if (entry.generation === targetGen && !this.disposed) {
          entry.connected = false;
          entry.sdkState = 'failed';
          entry.lastError = configMod.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
          console.error(`[ch_feishu] 启动应用失败 app=${entry.appIdPrefix}: ${entry.lastError}`);
        }
      }
    };
    const nextTail = entry.opTail.then(runStart, runStart);
    entry.opTail = nextTail;
    return nextTail;
  }

  /**
   * 绑定带代际守卫与未捕获异常兜底 .catch() 的入站事件分发器。
   * @private
   * @param {{
   *   readonly dispatcher: { register: (h: Record<string, (d: unknown) => unknown>) => unknown },
   *   readonly entry: FeishuAppRuntimeEntry, readonly targetGen: number, readonly secrets: readonly string[],
   * }} input 参数。
   */
  registerInboundHandlers(input) {
    const entry = input.entry;
    input.dispatcher.register({
      'im.message.receive_v1': (data) => {
        if (this.disposed || entry.generation !== input.targetGen) return;

        entry.lastEventAt = Date.now();
        entry.lastAliveAt = entry.lastEventAt;
        void Promise.resolve()
          .then(() => this.onInboundEvent({ entry, event: data }))
          .catch((err) => {
            const safeErr = configMod.sanitizeSecretText({
              text: recordUtils.getErrorMessage(err), secrets: input.secrets,
            });
            entry.lastError = safeErr;
            console.error(`[ch_feishu] 入站事件派发异常 app=${entry.appIdPrefix}: ${safeErr}`);
          });
      },
      'im.message.message_read_v1': () => undefined,
      'im.message.reaction.created_v1': () => undefined,
      'im.message.reaction.deleted_v1': () => undefined,
      'im.chat.access_event.bot_p2p_chat_entered_v1': () => undefined,
    });
  }

  /**
   * 构造绑定代际校验的 WSClient 生命周期回调与配置参数。
   * @private
   * @param {{
   *   readonly entry: FeishuAppRuntimeEntry, readonly targetGen: number,
   *   readonly safeLogger: import('@larksuiteoapi/node-sdk').Logger, readonly secrets: readonly string[],
   * }} input 参数。
   */
  buildEntryWsOptions(input) {
    const entry = input.entry;
    const isStale = () => this.disposed || entry.generation !== input.targetGen;
    return sdkAdapter.buildWsClientOptions({
      app: entry.app, pingTimeoutSec: this.config.pingTimeoutSec, logger: input.safeLogger,
      onReady: () => {
        if (isStale()) return;

        entry.connected = true;
        entry.sdkState = 'connected';
        entry.lastAliveAt = Date.now();
        entry.lastError = '';
        console.log(`[ch_feishu] WS 已就绪 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
        if (entry.botOpenId.length === 0) void this.probeBotOpenId({ entry, generation: input.targetGen });
      },
      onReconnecting: () => {
        if (isStale()) return;

        entry.connected = false;
        entry.sdkState = 'reconnecting';
        entry.reconnectCount += 1;
        console.warn(`[ch_feishu] WS 重连中 app=${entry.appIdPrefix} count=${String(entry.reconnectCount)}`);
      },
      onReconnected: () => {
        if (isStale()) return;

        entry.connected = true;
        entry.sdkState = 'connected';
        entry.lastAliveAt = Date.now();
        entry.lastError = '';
        console.log(`[ch_feishu] WS 重连成功 app=${entry.appIdPrefix} bot=${entry.app.botId}`);
        if (entry.botOpenId.length === 0) void this.probeBotOpenId({ entry, generation: input.targetGen });
      },
      onError: (err) => {
        if (isStale()) return;

        entry.connected = false;
        entry.sdkState = 'failed';
        entry.lastError = configMod.sanitizeSecretText({ text: err.message, secrets: input.secrets });
        console.error(`[ch_feishu] WS 连接错误 app=${entry.appIdPrefix}: ${entry.lastError}`);
      },
    });
  }

  /**
   * 同步 SDK 真实生命周期状态至 entry.connected（SDK 提供 getConnectionStatus 时以其为准）。
   * @private
   * @param {{ readonly entry: FeishuAppRuntimeEntry }} input 运行条目。
   */
  syncEntryConnectionState(input) {
    const entry = input.entry;
    if (entry.wsClient === undefined) {
      entry.connected = false;
      entry.sdkState = 'idle';
      return;
    }
    if (typeof entry.wsClient.getConnectionStatus !== 'function') return;

    const status = entry.wsClient.getConnectionStatus();
    if (status === undefined || typeof status.state !== 'string') return;

    entry.sdkState = status.state;
    entry.connected = status.state === 'connected';
    if (entry.connected) entry.lastAliveAt = Date.now();
  }

  /** 启动定时轻量保活看门狗（自动 unref 防阻塞退出）。 @private */
  startLivenessWatchdog() {
    this.stopLivenessWatchdog();
    let checkSec = configMod.DEFAULT_LIVENESS_CHECK_SEC;
    if (typeof this.config.livenessCheckSec === 'number' && Number.isFinite(this.config.livenessCheckSec)) {
      checkSec = Math.max(1, Math.floor(this.config.livenessCheckSec));
    }
    const timer = setInterval(() => {
      void this.runLivenessCheck().catch((err) => {
        console.warn(`[ch_feishu] 保活看门狗巡检异常: ${recordUtils.getErrorMessage(err)}`);
      });
    }, checkSec * MS_PER_SEC);
    timer.unref();
    this.livenessTimer = timer;
  }

  /** 停止保活看门狗定时器。 @private */
  stopLivenessWatchdog() {
    if (this.livenessTimer !== undefined) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = undefined;
    }
  }

  /**
   * 执行单轮保活巡检：同步真实 SDK 状态，观测假在线或超时断联并自动触发重连恢复。
   * @param {{ readonly nowMs?: number }} [input] 可选当前毫秒时间戳（供离线探针确定性驱动）。
   * @returns {Promise<string[]>} 本轮触发重连恢复的应用脱敏前缀清单。
   */
  async runLivenessCheck(input = {}) {
    if (this.disposed || this.livenessRunning) return [];

    this.livenessRunning = true;
    const reconnected = /** @type {string[]} */ ([]);
    try {
      let nowMs = Date.now();
      if (typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)) nowMs = Math.floor(input.nowMs);
      const recoverMs = Math.max(
        this.config.pingTimeoutSec * PING_TO_RECOVER_MULTIPLIER * MS_PER_SEC,
        DEFAULT_DISCONNECT_RECOVER_MS,
      );
      let staleEventMs = 0;
      if (typeof this.config.staleEventSec === 'number' && this.config.staleEventSec > 0) {
        staleEventMs = this.config.staleEventSec * MS_PER_SEC;
      }
      const tasks = /** @type {Promise<void>[]} */ ([]);
      for (const entry of this.entries) {
        if (!entry.app.enabled) continue;
        entry.lastCheckAt = nowMs;
        this.syncEntryConnectionState({ entry });
        const aliveAnchor = Math.max(entry.lastAliveAt, entry.startedAt);
        const eventAnchor = Math.max(entry.lastEventAt, entry.startedAt);
        const isTerminal = entry.sdkState === 'failed';
        const isDisconnected = entry.wsClient !== undefined && !entry.connected
          && entry.startedAt > 0 && (nowMs - aliveAnchor) >= recoverMs;
        const isStale = staleEventMs > 0 && entry.startedAt > 0 && (nowMs - eventAnchor) >= staleEventMs;
        if (isTerminal || isDisconnected || isStale) {
          entry.reconnectCount += 1;
          console.warn(`[ch_feishu] 保活看门狗触发重连 app=${entry.appIdPrefix} state=${entry.sdkState}`);
          reconnected.push(entry.appIdPrefix);
          tasks.push(this.startEntry({ entry }));
        }
      }
      if (tasks.length > 0) await Promise.allSettled(tasks);
      return reconnected;
    } finally {
      this.livenessRunning = false;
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

  /** 递增代际编号并停止单个应用的 WS 连接。 @param {{ readonly entry: FeishuAppRuntimeEntry }} input */
  stopEntry(input) {
    const entry = input.entry;
    entry.generation += 1;
    const prevWs = entry.wsClient;
    entry.wsClient = undefined;
    entry.connected = false;
    entry.sdkState = 'idle';
    this.closeWsSafely(prevWs);
  }

  /** 停机或卸载时标记 disposed、等待在途启动收口并关闭全部应用长连接。 @returns {Promise<void>} */
  async stopAll() {
    this.disposed = true;
    this.stopLivenessWatchdog();
    for (const entry of this.entries) {
      this.stopEntry({ entry });
    }
    await Promise.allSettled(this.entries.map((entry) => entry.opTail));
    for (const entry of this.entries) {
      this.stopEntry({ entry });
      entry.client = undefined;
    }
  }

  /** 为入站消息添加 Typing 敲键盘表情。 @param {{ readonly entry: FeishuAppRuntimeEntry, readonly messageId: string }} input */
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

  /** 导出脱敏连接状态快照（先同步真实 SDK 状态，绝不含 appSecret 明文）。 @returns {import('../../Types.ts').FeishuStatusSnapshot} */
  getStatus() {
    for (const entry of this.entries) {
      this.syncEntryConnectionState({ entry });
    }
    return {
      enabled: this.config.enabled, pingTimeoutSec: this.config.pingTimeoutSec,
      apps: this.entries.map((entry) => ({
        appIdPrefix: entry.appIdPrefix, botId: entry.app.botId, enabled: entry.app.enabled,
        connected: entry.connected, sdkState: entry.sdkState, lastEventAt: entry.lastEventAt,
        lastCheckAt: entry.lastCheckAt, processedCount: entry.processedCount,
        reconnectCount: entry.reconnectCount, lastError: entry.lastError,
      })),
    };
  }

  /**
   * 异步探测机器人自身 open_id（附带代际校验防止旧代覆盖新代）。
   * @private
   * @param {{ readonly entry: FeishuAppRuntimeEntry, readonly generation: number }} input 参数。
   */
  async probeBotOpenId(input) {
    const entry = input.entry;
    if (this.disposed || entry.client === undefined || entry.generation !== input.generation) return;

    try {
      /** @type {unknown} */
      const res = await entry.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      if (this.disposed || entry.generation !== input.generation) return;

      const botObj = recordUtils.toPlainObject(recordUtils.toPlainObject(res).bot);
      const openId = recordUtils.readStringField({ record: botObj, keys: ['open_id'] });
      if (openId.length > 0) entry.botOpenId = openId;
    } catch (err) {
      const safeErr = configMod.sanitizeSecretText({
        text: recordUtils.getErrorMessage(err), secrets: this.collectSecrets(),
      });
      console.warn(`[ch_feishu] 探测 bot open_id 失败 app=${entry.appIdPrefix}: ${safeErr}`);
    }
  }
}
