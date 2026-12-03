// @ts-check
/**
 * 积木 AI 飞书渠道插件主入口（Cordis Service: feishu，模块名 ch_feishu）：
 * 收口并发入站限流闸门、鉴权与白名单过滤、SQLite 复合主键原子去重与前置异常释放、
 * Typing 表情安全加删、流式媒体落盘、bots.receiveMessage 1 秒连发合并（仅尾条回复），并暴露 status / reconnect / sendText。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as runtimeMod from './ClientRuntime.js';
import * as configMod from './Config.js';
import * as dedupeMod from './DedupeStore.js';
import * as mediaMod from './Media.js';
import * as parserMod from './MessageParser.js';

/** 单插件最大并发入站处理管线数量上限（防高并发附件风暴）。 */
export const MAX_CONCURRENT_INBOUND = 8;

/** Cordis 飞书多应用渠道服务。 */
export class ChFeishu extends cordis.Service {
  static inject = ['resources', 'store', 'bots'];  /** 依赖资源配置、SQLite 存储与机器人收件服务 */

  /**
   * 模块自声明能力清单：监听 app/ready 启动长连接，导出 status / reconnect / sendText。
   * @type {import('../../Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'ch_feishu',                                                             /** 模块唯一名称 */
    serviceKey: 'feishu',                                                          /** 挂载到 Cordis 的服务键名 */
    summary: '飞书多应用 WS 长连接渠道插件（去重、媒体落盘、安全隔离与连发合并）', /** 模块核心职责 */
    inject: ['resources', 'store', 'bots'],                                        /** 前置依赖服务键名 */
    emits: [],                                                                     /** 不主动发出新事件 */
    listens: [
      { event: 'app/ready', handler: 'onAppReady', description: '应用就绪后按配置启动飞书 WS 长连接' },
    ],                                                                             /** 监听事件清单 */
    exports: [
      { name: 'status', kind: 'method', description: '查询飞书多应用脱敏运行状态快照' },
      { name: 'reconnect', kind: 'method', description: '触发指定或全部启用飞书应用重连' },
      { name: 'sendText', kind: 'method', description: '向飞书聊天分片发送纯文本消息' },
    ],                                                                             /** 对外服务成员白名单 */
  };

  /**
   * 构造飞书渠道插件：解析配置、初始化去重表与运行时并在卸载时干净释放全部长连接。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{
   *   readonly bus: import('../../Bus.ts').Bus,
   *   readonly autoConnect?: boolean,
   *   readonly sdkFactory?: import('./ClientRuntime.js').FeishuSdkFactory,
   * }} config 总线门面与可选自动建连开关。
   */
  constructor(ctx, config) {
    super(ctx, 'feishu');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;
    /** @private @readonly @type {boolean} */
    this.autoConnect = config.autoConnect !== false;
    /** @private @type {boolean} */
    this.disposed = false;
    /** @private @type {number} */
    this.activeInboundCount = 0;
    /** @private @readonly @type {Array<(ok: boolean) => void>} */
    this.inboundWaiters = [];

    const appConfig = this.bus.readVal({
      from: 'ch_feishu', plugin: 'resources', key: 'config',
      reason: '初始化：读取 config.yaml 中的 channels.feishu 配置',
    });
    /** @private @readonly @type {import('./Config.js').FeishuConfig} */
    this.feishuConfig = configMod.parseFeishuConfig({ config: appConfig });
    this.warnIfWhitelistEmpty();
    /** @private @readonly @type {dedupeMod.FeishuDedupeStore} */
    this.dedupe = new dedupeMod.FeishuDedupeStore({ bus: this.bus });
    this.dedupe.startAutoCleanup();

    /** @private @readonly @type {runtimeMod.FeishuClientRuntime} */
    this.runtime = new runtimeMod.FeishuClientRuntime({
      feishuConfig: this.feishuConfig, sdkFactory: config.sdkFactory,
      onInboundEvent: (payload) => this.handleInboundEvent(payload),
    });

    this.bus.on({
      module: 'ch_feishu', event: 'app/ready', handlerName: 'onAppReady',
      reason: '应用就绪后启动已启用飞书应用长连接',
      handler: () => {
        if (this.autoConnect && this.feishuConfig.enabled && !this.disposed) {
          void this.runtime.startAll().catch((err) => {
            const secrets = this.feishuConfig.apps.map((a) => a.appSecret);
            const safe = configMod.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
            console.error(`[ch_feishu] 启动飞书长连接失败: ${safe}`);
          });
        }
      },
    });
    this.ctx.effect(() => {
      return async () => {
        this.disposed = true;
        this.drainInboundWaiters();
        this.dedupe.stop();
        await this.runtime.stopAll();
      };
    });
  }

  /** @private 启动阶段检查各应用白名单配置，全空且未显式允许全员时输出明确警告。 */
  warnIfWhitelistEmpty() {
    if (!this.feishuConfig.enabled) return;

    for (const app of this.feishuConfig.apps) {
      if (
        app.enabled
        && this.feishuConfig.ownerOpenIds.length === 0
        && app.allowedOpenIds.length === 0
        && app.allowAllUsers !== true
      ) {
        const masked = configMod.maskAppId({ appId: app.appId });
        console.warn(
          `[ch_feishu] 安全警告：app=${masked} 的 owner_open_ids 与 allowed_open_ids 均为空`
          + '且未开启 allow_all_users，将拒绝全部入站消息',
        );
      }
    }
  }

  /** @private 获取并发入站处理槽位（受 MAX_CONCURRENT_INBOUND 限流）。 @returns {Promise<boolean>} */
  acquireInboundSlot() {
    if (this.disposed) return Promise.resolve(false);
    if (this.activeInboundCount < MAX_CONCURRENT_INBOUND) {
      this.activeInboundCount += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      this.inboundWaiters.push(resolve);
    });
  }

  /** @private 释放并发入站槽位并唤醒队列头部等待者。 */
  releaseInboundSlot() {
    if (this.activeInboundCount > 0) this.activeInboundCount -= 1;
    while (this.inboundWaiters.length > 0 && this.activeInboundCount < MAX_CONCURRENT_INBOUND) {
      const next = this.inboundWaiters.shift();
      if (next === undefined) continue;
      if (this.disposed) {
        next(false);
        continue;
      }
      this.activeInboundCount += 1;
      next(true);
    }
  }

  /** @private 停机时清空等待队列，防止入站协程挂死。 */
  drainInboundWaiters() {
    while (this.inboundWaiters.length > 0) {
      const waiter = this.inboundWaiters.shift();
      if (waiter !== undefined) waiter(false);
    }
  }

  /**
   * 返回飞书渠道全部应用的脱敏状态快照（绝不含 appSecret）。
   * @returns {import('../../Types.ts').FeishuStatusSnapshot} 脱敏状态快照。
   */
  status() {
    return this.runtime.getStatus();
  }

  /**
   * 触发指定或全部已启用飞书应用重建长连接。
   * @param {import('../../Types.ts').FeishuReconnectInput} [input] 可选应用 ID 或前缀。
   * @returns {Promise<import('../../Types.ts').FeishuReconnectResult>} 重连结果。
   */
  reconnect(input = {}) {
    return this.runtime.reconnect(input);
  }

  /**
   * 主动向指定飞书聊天发送自动分片纯文本消息。
   * @param {import('../../Types.ts').FeishuSendTextInput} input 目标应用、聊天 ID、正文与可选引用消息 ID。
   * @returns {Promise<import('../../Types.ts').FeishuSendTextResult>} 发送回执。
   */
  async sendText(input) {
    if (this.disposed) throw new Error('飞书渠道服务已停机');

    const cleanChatId = input.chatId.trim();
    if (cleanChatId.length === 0) throw new Error('sendText 要求非空 chatId');
    if (input.text.trim().length === 0) throw new Error('sendText 要求非空 text');

    const entry = this.runtime.resolveEntry({ appId: input.appId });
    if (entry === undefined || entry.client === undefined) throw new Error('飞书应用客户端未就绪，无法发送消息');

    const res = await mediaMod.sendReply({
      client: entry.client, chatId: cleanChatId, text: input.text, replyToMessageId: input.replyToMessageId,
    });
    return { ok: true, chunks: res.chunks, messageIds: res.messageIds };
  }

  /**
   * 处理单条飞书入站消息：全链路 try/catch 兜底、并发闸门限流、复合主键去重与失败释放、Typing 安全清理。
   * @private
   * @param {{ readonly entry: import('./ClientRuntime.js').FeishuAppRuntimeEntry, readonly event: unknown }} input 参数。
   * @returns {Promise<void>} 处理完成承诺。
   */
  async handleInboundEvent(input) {
    if (this.disposed) return;

    const entry = input.entry;
    const secrets = this.feishuConfig.apps.map((a) => a.appSecret);
    let claimed = false;
    let delivered = false;
    let slotAcquired = false;
    let reactionId = '';
    let msgId = '';

    try {
      const botInfo = this.bus.callFn({
        from: 'ch_feishu', plugin: 'resources', fn: 'pickBot',
        args: [entry.app.botId], reason: '读取目标机器人展示名称用于群聊 @ 过滤',
      });
      let botName = '';
      if (botInfo !== undefined) botName = botInfo.name;

      const parsed = parserMod.parseInboundEvent({
        event: input.event, appConfig: entry.app, ownerOpenIds: this.feishuConfig.ownerOpenIds,
        botOpenId: entry.botOpenId, botName,
      });
      msgId = parsed.messageId;
      if (!parsed.accepted) {
        if (parsed.reason === 'not_allowed') {
          const noListConfigured = this.feishuConfig.ownerOpenIds.length === 0
            && entry.app.allowedOpenIds.length === 0 && entry.app.allowAllUsers !== true;
          if (noListConfigured) {
            console.warn(
              `[ch_feishu] 拒绝入站消息：owner_open_ids 与 allowed_open_ids 均为空且未开启 allow_all_users `
              + `app=${entry.appIdPrefix} chat=${parsed.chatId}`,
            );
            return;
          }
          console.warn(`[ch_feishu] 拒绝非白名单用户 app=${entry.appIdPrefix} chat=${parsed.chatId}`);
        }
        return;
      }

      const gotSlot = await this.acquireInboundSlot();
      if (!gotSlot || this.disposed) return;

      slotAcquired = true;
      claimed = this.dedupe.tryClaim({
        messageId: parsed.messageId, appId: entry.app.appId, chatId: parsed.chatId,
      });
      if (!claimed) return;

      entry.processedCount += 1;
      reactionId = await this.runtime.addTypingReaction({ entry, messageId: parsed.messageId });
      const resolved = await mediaMod.resolveInboundContent({
        client: entry.client, bus: this.bus, botId: entry.app.botId,
        parsed, botOpenId: entry.botOpenId, botName, secrets,
      });
      if (resolved.text.length === 0) return;

      let senderTag = parsed.chatId;
      if (parsed.senderOpenId.length > 0) senderTag = parsed.senderOpenId;
      const metadata = {
        appIdPrefix: entry.appIdPrefix, chatId: parsed.chatId, chatType: parsed.chatType,
        messageId: parsed.messageId, parentId: parsed.parentId, senderOpenId: parsed.senderOpenId,
        isOwner: parsed.isOwner, attachments: resolved.attachments,
      };
      const outcome = await this.bus.callFn({
        from: 'ch_feishu', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: entry.app.botId, sender: senderTag, text: resolved.text,
          scopeKey: parsed.scopeKey, mergeKey: parsed.mergeKey, metadata,
        }],
        reason: '飞书入站消息经 bots.receiveMessage 1 秒合并后开跑会话',
      });
      delivered = true;
      if (outcome.index < outcome.count - 1) return;

      const finalRow = await outcome.turn.runResult;
      if (entry.client === undefined) return;

      let replyText = '';
      if (finalRow.state === 'done' && finalRow.reply.trim().length > 0) replyText = finalRow.reply.trim();
      if (finalRow.state === 'failed' && parsed.chatType === 'p2p') {
        replyText = '处理消息时遇到服务内部异常，请稍后重试。';
      }
      if (replyText.length === 0) return;

      await mediaMod.sendReply({
        client: entry.client, chatId: parsed.chatId, text: replyText, replyToMessageId: parsed.messageId,
      });
    } catch (err) {
      const safeMsg = configMod.sanitizeSecretText({ text: recordUtils.getErrorMessage(err), secrets });
      console.error(`[ch_feishu] 处理入站消息失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeMsg}`);
      if (claimed && !delivered && msgId.length > 0) {
        try {
          this.dedupe.releaseClaim({ appId: entry.app.appId, messageId: msgId });
        } catch (releaseErr) {
          const safeRelease = configMod.sanitizeSecretText({
            text: recordUtils.getErrorMessage(releaseErr), secrets,
          });
          console.warn(`[ch_feishu] 释放去重键失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeRelease}`);
        }
      }
    } finally {
      if (reactionId.length > 0 && msgId.length > 0) {
        try {
          await this.runtime.deleteTypingReaction({ entry, messageId: msgId, reactionId });
        } catch {
          /* 忽略清理表情异常 */
        }
      }
      if (slotAcquired) this.releaseInboundSlot();
    }
  }
}
