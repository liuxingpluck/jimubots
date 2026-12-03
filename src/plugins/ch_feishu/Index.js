// @ts-check
/**
 * 积木 AI 飞书渠道插件主入口（Cordis Service: feishu，模块名 ch_feishu）：
 * 收口鉴权与白名单过滤、SQLite 原子去重、Typing 表情加删、引用与媒体落盘、
 * bots.receiveMessage 1 秒连发合并（仅尾条分片回复飞书），并暴露 status / reconnect / sendText。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as runtimeMod from './ClientRuntime.js';
import * as configMod from './Config.js';
import * as dedupeMod from './DedupeStore.js';
import * as mediaMod from './Media.js';
import * as parserMod from './MessageParser.js';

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

    const appConfig = this.bus.readVal({
      from: 'ch_feishu', plugin: 'resources', key: 'config',
      reason: '初始化：读取 config.yaml 中的 channels.feishu 配置',
    });
    /** @private @readonly @type {import('./Config.js').FeishuConfig} */
    this.feishuConfig = configMod.parseFeishuConfig({ config: appConfig });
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
          void this.runtime.startAll();
        }
      },
    });
    this.ctx.effect(() => {
      return () => {
        this.disposed = true;
        this.dedupe.stop();
        this.runtime.stopAll();
      };
    });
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
   * 处理单条飞书入站消息：鉴权白名单 -> 原子去重 -> 加 Typing -> 解析与下载 -> bots.receiveMessage -> 尾条分片回复。
   * @private
   * @param {{ readonly entry: import('./ClientRuntime.js').FeishuAppRuntimeEntry, readonly event: unknown }} input 参数。
   * @returns {Promise<void>} 处理完成承诺。
   */
  async handleInboundEvent(input) {
    if (this.disposed) return;

    const entry = input.entry;
    const botInfo = this.bus.callFn({
      from: 'ch_feishu', plugin: 'resources', fn: 'pickBot',
      args: [entry.app.botId], reason: '读取目标机器人展示名称用于群聊 @ 过滤',
    });
    let botName = '';
    if (botInfo !== undefined) {
      botName = botInfo.name;
    }

    const parsed = parserMod.parseInboundEvent({
      event: input.event, appConfig: entry.app, ownerOpenIds: this.feishuConfig.ownerOpenIds,
      botOpenId: entry.botOpenId, botName,
    });
    if (!parsed.accepted) {
      if (parsed.reason === 'not_allowed') {
        console.warn(`[ch_feishu] 拒绝非白名单用户 app=${entry.appIdPrefix} chat=${parsed.chatId}`);
      }
      return;
    }

    const claimed = this.dedupe.tryClaim({
      messageId: parsed.messageId, appId: entry.app.appId, chatId: parsed.chatId,
    });
    if (!claimed) return;

    entry.processedCount += 1;
    const reactionId = await this.runtime.addTypingReaction({ entry, messageId: parsed.messageId });
    const secrets = this.feishuConfig.apps.map((a) => a.appSecret);

    try {
      const resolved = await mediaMod.resolveInboundContent({
        client: entry.client, bus: this.bus, botId: entry.app.botId,
        parsed, botOpenId: entry.botOpenId, botName, secrets,
      });
      if (resolved.text.length === 0) return;

      let senderTag = parsed.chatId;
      if (parsed.senderOpenId.length > 0) {
        senderTag = parsed.senderOpenId;
      }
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
      console.error(`[ch_feishu] 处理入站消息失败 app=${entry.appIdPrefix} msg=${parsed.messageId}: ${safeMsg}`);
    } finally {
      await this.runtime.deleteTypingReaction({ entry, messageId: parsed.messageId, reactionId });
    }
  }
}
