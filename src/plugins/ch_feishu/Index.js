// @ts-check
/**
 * 积木 AI 飞书渠道插件主入口（Cordis Service: feishu，插件名 ch_feishu）：
 * 1. 核心职责：收口鉴权与白名单过滤、SQLite 复合主键原子去重、Typing 表情管理、流式媒体落盘与 1 秒连发合并；
 * 2. 监听事件：监听 app/ready 按配置自动启动已启用的飞书多应用 WS 长连接；
 * 3. 核心导出：ChFeishu 服务类（对外通过 Bus 暴露 status / reconnect / sendText 三个方法）。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as tracer from '../../trace/Tracer.ts';
import * as clientRuntime from './ClientRuntime.js';
import * as feishuConfig from './Config.js';
import * as channelPathUtils from '../../utils/ChannelPathUtils.js';
import * as dedupeStore from './DedupeStore.js';
import * as feishuMedia from './Media.js';
import * as messageParser from './MessageParser.js';

/**
 * Cordis 飞书多应用渠道服务。
 * 调用方：由 src/plugins/Index.js 在开启 channels.feishu.enabled 时挂载，全仓经 Bus 访问。
 */
export class ChFeishu extends cordis.Service {
  static inject = ['resources', 'store', 'bots'];  /** 依赖资源配置、SQLite 存储与机器人收件服务 */

  /**
   * 插件自声明能力清单：监听 app/ready 启动长连接，导出 status / reconnect / sendText。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'ch_feishu',                                                             /** 插件唯一名称 */
    serviceKey: 'feishu',                                                          /** 挂载到 Cordis 的服务键名 */
    summary: '飞书多应用 WS 长连接渠道插件（去重、媒体落盘、安全隔离与连发合并）', /** 插件核心职责 */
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
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段按配置挂载实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{
   *   readonly bus: import('../../Bus.ts').Bus,
   *   readonly autoConnect?: boolean,
   *   readonly sdkFactory?: import('./ClientRuntime.js').FeishuSdkFactory,
   * }} config 总线门面与可选自动建连开关。
   */
  constructor(ctx, config) {
    super(ctx, 'feishu');

    //==========================================================
    //  1. 绑定总线门面、启停状态标记并解析飞书多应用配置
    //==========================================================
    /**
     * 强类型总线显式门面实例（用于读配置、登记事件监听与投递 Bots 收件）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    /**
     * 应用就绪后是否自动启动飞书 WS 长连接开关（离线探针可显式传 false）。
     * @private
     * @readonly
     * @type {boolean}
     */
    this.autoConnect = config.autoConnect !== false;
    /**
     * 飞书渠道插件停机卸载标记（卸载后立即阻断入站处理与出站发信）。
     * @private
     * @type {boolean}
     */
    this.disposed = false;

    const appConfig = this.bus.ReadVal({
      from: 'ch_feishu',
      plugin: 'resources',
      key: 'config',
      reason: '初始化：读取 config.yaml 中的 channels.feishu 配置',
    });
    /**
     * 解析并规整后的飞书多应用配置快照（含主/白名单、重连心跳与各应用密钥）。
     * @private
     * @readonly
     * @type {import('./Config.js').FeishuConfig}
     */
    this.feishuConfig = feishuConfig.parseFeishuConfig({ config: appConfig });
    this.warnIfWhitelistEmpty();

    //==========================================================
    //  2. 初始化 SQLite 复合主键去重存储与长连接运行时管理器
    //==========================================================
    /**
     * SQLite 复合主键入站消息原子去重存储实例（防断线重连重复投递）。
     * @private
     * @readonly
     * @type {dedupeStore.FeishuDedupeStore}
     */
    this.dedupe = new dedupeStore.FeishuDedupeStore({ bus: this.bus });
    this.dedupe.startAutoCleanup();

    /**
     * 飞书多应用 WS 长连接运行时管理器（含代际锁防僵尸连接与定时保活看门狗）。
     * @private
     * @readonly
     * @type {clientRuntime.FeishuClientRuntime}
     */
    this.runtime = new clientRuntime.FeishuClientRuntime({
      feishuConfig: this.feishuConfig,
      sdkFactory: config.sdkFactory,
      onInboundEvent: (payload) => this.handleInboundEvent(payload),
    });

    //==========================================================
    //  3. 监听 app/ready 自动建连并登记 Cordis 卸载释放回调
    //==========================================================
    this.bus.On({
      module: 'ch_feishu',
      event: 'app/ready',
      handlerName: 'onAppReady',
      reason: '应用就绪后启动已启用飞书应用长连接',
      handler: () => {
        if (this.autoConnect && this.feishuConfig.enabled && !this.disposed) {
          void this.runtime.startAll().catch((err) => {
            // 对建连报错做密钥脱敏后再打印终端，严禁泄漏 appSecret。
            const secrets = this.feishuConfig.apps.map((item) => item.appSecret);
            const safeMsg = feishuConfig.sanitizeSecretText({
              text: recordUtils.getErrorMessage(err),
              secrets,
            });
            console.error(`[ch_feishu] 启动飞书长连接失败: ${safeMsg}`);
          });
        }
      },
    });
    this.ctx.effect(() => {
      return async () => {
        this.disposed = true;
        this.dedupe.stop();
        await this.runtime.stopAll();
      };
    });
  }

  /**
   * 启动阶段检查各启用应用的白名单配置，全空且未显式允许全员时输出明确安全警告。
   * 调用方：由本类 constructor 在加载完 feishuConfig 后立即调用。
   * @private
   */
  warnIfWhitelistEmpty() {
    if (!this.feishuConfig.enabled) return;

    for (const app of this.feishuConfig.apps) {
      const noWhitelist =
        app.enabled
        && this.feishuConfig.ownerOpenIds.length === 0
        && app.allowedOpenIds.length === 0
        && app.allowAllUsers !== true;
      if (noWhitelist) {
        const masked = feishuConfig.maskAppId({ appId: app.appId }); // 脱敏后的飞书应用 ID 前缀
        console.warn(
          `[ch_feishu] 安全警告：app=${masked} 的 owner_open_ids 与 allowed_open_ids 均为空`
          + '且未开启 allow_all_users，将拒绝全部入站消息',
        );
      }
    }
  }

  /**
   * 返回飞书渠道全部应用的脱敏状态快照（绝不含 appSecret）。
   * 调用方：由 src/plugins/ch_web_api/FeishuRoutes.js（GET /api/feishu/status）经 bus.callFn 调用。
   * @returns {import('../../types/Types.ts').FeishuStatusSnapshot} 脱敏状态快照。
   */
  status() {
    return this.runtime.getStatus();
  }

  /**
   * 触发指定或全部已启用飞书应用重建长连接。
   * 调用方：由 src/plugins/ch_web_api/FeishuRoutes.js（POST /api/feishu/reconnect）经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').FeishuReconnectInput} [input] 可选应用 ID 或前缀。
   * @returns {Promise<import('../../types/Types.ts').FeishuReconnectResult>} 重连结果。
   */
  reconnect(input = {}) {
    return this.runtime.reconnect(input);
  }

  /**
   * 主动向指定飞书聊天发送自动分片纯文本消息。
   * 调用方：由 src/plugins/ch_web_api/RelayRoutes.js（外置中继回复）及其他跨插件经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').FeishuSendTextInput} input 目标应用、聊天 ID、正文与可选引用消息 ID。
   * @returns {Promise<import('../../types/Types.ts').FeishuSendTextResult>} 发送回执。
   */
  async sendText(input) {

    //==========================================================
    //  1. 校验服务存活状态与发送参数必填项
    //==========================================================
    if (this.disposed) throw new Error('飞书渠道服务已停机');

    const cleanChatId = input.chatId.trim();                                   // 规范化目标飞书聊天 ID
    if (cleanChatId.length === 0) throw new Error('sendText 要求非空 chatId');
    if (input.text.trim().length === 0) throw new Error('sendText 要求非空 text');

    //==========================================================
    //  2. 解析目标飞书客户端实例并执行自动分片发送
    //==========================================================
    const entry = this.runtime.resolveEntry({ appId: input.appId });           // 目标飞书应用运行时条目
    if (entry === undefined || entry.client === undefined) {
      throw new Error('飞书应用客户端未就绪，无法发送消息');
    }

    const sendRes = await feishuMedia.sendReply({
      client: entry.client,
      chatId: cleanChatId,
      text: input.text,
      replyToMessageId: input.replyToMessageId,
    });
    return {
      ok: true,
      chunks: sendRes.chunks,
      messageIds: sendRes.messageIds,
    };
  }

  /**
   * 处理单条飞书入站消息：解析白名单、原子去重、下载媒体、经 bots.receiveMessage 合并开跑并尾条分片回复。
   * 调用方：由本类 constructor 绑定的 FeishuClientRuntime 入站事件回调触发。
   * @private
   * @param {{ readonly entry: import('./ClientRuntime.js').FeishuAppRuntimeEntry, readonly event: unknown }} input 参数。
   * @returns {Promise<void>} 处理完成承诺。
   */
  async handleInboundEvent(input) {
    if (this.disposed) return;

    const entry = input.entry;                                                 // 目标飞书应用运行时条目
    const secrets = this.feishuConfig.apps.map((item) => item.appSecret);      // 全量应用密钥列表（报错脱敏用）
    let claimed = false;                                                       // 是否已成功抢占去重主键
    let delivered = false;                                                     // 是否已交付给 Bots 统一收件
    let reactionId = '';                                                       // 处理中敲键盘表情回执 ID
    let msgId = '';                                                            // 当前入站飞书消息 ID

    try {

      //==========================================================
      //  1. 解析入站飞书消息正文、群聊 @ 过滤与白名单安全校验
      //==========================================================
      const botInfo = this.bus.CallFn({
        from: 'ch_feishu',
        plugin: 'resources',
        fn: 'pickBot',
        args: [entry.app.botId],
        reason: '读取目标机器人展示名称用于群聊 @ 过滤',
      });
      let botName = '';                                                        // 目标机器人展示名称（群聊剥离 @ 用）
      if (botInfo !== undefined) {
        botName = botInfo.name;
      }

      const parsed = messageParser.parseInboundEvent({
        event: input.event,
        appConfig: entry.app,
        ownerOpenIds: this.feishuConfig.ownerOpenIds,
        botOpenId: entry.botOpenId,
        botName,
      });
      msgId = parsed.messageId;
      if (!parsed.accepted) {
        if (parsed.reason === 'not_allowed') {
          const noListConfigured =
            this.feishuConfig.ownerOpenIds.length === 0
            && entry.app.allowedOpenIds.length === 0
            && entry.app.allowAllUsers !== true;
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

      //==========================================================
      //  2. SQLite 复合主键原子去重抢占并挂起敲键盘输入表情
      //==========================================================
      claimed = this.dedupe.tryClaim({
        messageId: parsed.messageId,
        appId: entry.app.appId,
        chatId: parsed.chatId,
      });
      if (!claimed) return;

      entry.processedCount += 1;
      reactionId = await this.runtime.addTypingReaction({
        entry,
        messageId: parsed.messageId,
      });

      //==========================================================
      //  3. 流式下载附件媒体并拼装最终入站对话正文
      //==========================================================
      const liveAppCfg = this.bus.ReadVal({
        from: 'ch_feishu',
        plugin: 'resources',
        key: 'config',
        reason: '解析飞书入站发送者人头归档标签（master / friend）',
      });
      const personTag = channelPathUtils.resolvePersonTag({
        config: liveAppCfg,
        sender: parsed.senderOpenId,
        chatId: parsed.chatId,
        isOwner: parsed.isOwner,
      });
      const resolved = await feishuMedia.resolveInboundContent({
        client: entry.client,
        bus: this.bus,
        botId: entry.app.botId,
        parsed,
        botOpenId: entry.botOpenId,
        botName,
        personTag,
        secrets,
      });
      if (resolved.text.length === 0) return;

      //==========================================================
      //  4. 构造入口追踪快照并投递 bots.receiveMessage 1 秒合帧
      //==========================================================
      let senderTag = parsed.chatId;                                           // 优先使用发送者 open_id 作发言人标识
      if (parsed.senderOpenId.length > 0) {
        senderTag = parsed.senderOpenId;
      }
      const metadata = {
        appId: entry.app.appId,
        appIdPrefix: entry.appIdPrefix,
        chatId: parsed.chatId,
        chatType: parsed.chatType,
        messageId: parsed.messageId,
        parentId: parsed.parentId,
        senderOpenId: parsed.senderOpenId,
        isOwner: parsed.isOwner,
        personTag,
        attachments: resolved.attachments,
      };
      const sourceLocation = tracer.ResolveEntryLocation('FEISHU im.message.receive_v1');
      const outcome = await this.bus.CallFn({
        from: 'ch_feishu',
        plugin: 'bots',
        fn: 'receiveMessage',
        args: [
          {
            channel: 'feishu',
            botId: entry.app.botId,
            sender: senderTag,
            text: resolved.text,
            scopeKey: parsed.scopeKey,
            mergeKey: parsed.mergeKey,
            metadata,
            entryTrace: {
              channel: 'feishu',
              endpoint: 'FEISHU im.message.receive_v1',
              handler: 'ChFeishu.handleInboundEvent',
              sourceLocation,
              callChain: ['ch_feishu.handleInboundEvent', 'bots.receiveMessage'],
            },
          },
        ],
        reason: '飞书入站消息经 bots.receiveMessage 1 秒合并后开跑会话',
      });
      delivered = true;

      //==========================================================
      //  5. 仅由合帧批次尾条等待模型收尾并向飞书分片发送回复
      //==========================================================
      if (outcome.index < outcome.count - 1) return;

      const finalRow = await outcome.turn.runResult;                           // 会话主循环结束后的终态行快照
      if (entry.client === undefined) return;

      let replyText = '';                                                      // 待发回飞书聊天的最终纯文本回复
      if (finalRow.state === 'done' && finalRow.reply.trim().length > 0) {
        replyText = finalRow.reply.trim();
      }
      if (finalRow.state === 'failed' && parsed.chatType === 'p2p') {
        replyText = '处理消息时遇到服务内部异常，请稍后重试。';
      }
      if (replyText.length === 0) return;

      await feishuMedia.sendReply({
        client: entry.client,
        chatId: parsed.chatId,
        text: replyText,
        replyToMessageId: parsed.messageId,
      });
    } catch (err) {
      const safeMsg = feishuConfig.sanitizeSecretText({
        text: recordUtils.getErrorMessage(err),
        secrets,
      });
      console.error(`[ch_feishu] 处理入站消息失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeMsg}`);

      // 若在交付 Bots 之前的前置阶段失败，释放去重主键以允许飞书重投恢复。
      if (claimed && !delivered && msgId.length > 0) {
        try {
          this.dedupe.releaseClaim({ appId: entry.app.appId, messageId: msgId });
        } catch (releaseErr) {
          const safeRelease = feishuConfig.sanitizeSecretText({
            text: recordUtils.getErrorMessage(releaseErr),
            secrets,
          });
          console.warn(`[ch_feishu] 释放去重键失败 app=${entry.appIdPrefix} msg=${msgId}: ${safeRelease}`);
        }
      }
    } finally {
      // 无论成功或失败，始终尽力撤回敲键盘表情，避免聊天界面残留处理中状态。
      if (reactionId.length > 0 && msgId.length > 0) {
        try {
          await this.runtime.deleteTypingReaction({
            entry,
            messageId: msgId,
            reactionId,
          });
        } catch {
          // 忽略撤回表情时的偶发网络异常，不影响主流程收尾。
        }
      }
    }
  }
}
