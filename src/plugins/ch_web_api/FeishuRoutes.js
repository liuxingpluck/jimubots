// @ts-check
/**
 * 积木 AI HTTP 渠道飞书管理端点路由（归属 ch_web_api 插件目录）：
 * 提供 GET /api/feishu/status、POST /api/feishu/reconnect 与 POST /api/feishu/send，严格经既有鉴权与脱敏，绝不泄漏任何密钥。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';
import * as routeUtils from './RouteUtils.js';

/**
 * 注册飞书只读状态查询与手动重连控制路由（GET /api/feishu/status 与 POST /api/feishu/reconnect）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerFeishuRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册飞书控制路由(deps) {
  const app = deps.app;                                                        // Fastify HTTP 实例引用
  const bus = deps.bus;                                                        // 强类型总线门面引用

  //==========================================================
  //  1. 查询飞书多应用已脱敏运行状态快照（GET /api/feishu/status）
  //==========================================================
  app.get('/api/feishu/status', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const online = routeUtils.isPluginOnline({
      bus,
      pluginName: 'ch_feishu',
      reason: '判断 ch_feishu 插件当前是否已挂载在线',
    });
    if (!online) {
      return { ok: true, enabled: false, apps: [] };
    }
    const status = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'feishu',
      fn: 'status',
      args: [],
      reason: '读取飞书多应用脱敏连接状态快照',
    });
    return { ok: true, ...status };
  });

  //==========================================================
  //  2. 手动触发指定或全部启用飞书应用重连（POST /api/feishu/reconnect）
  //==========================================================
  app.post('/api/feishu/reconnect', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const online = routeUtils.isPluginOnline({
      bus,
      pluginName: 'ch_feishu',
      reason: '判断 ch_feishu 插件当前是否已挂载在线',
    });
    if (!online) {
      return { ok: true, enabled: false, reconnected: [], apps: [] };
    }
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const appId = recordUtils.readStringField({ record: body, keys: ['appId', 'app_id'] });
    /** 传给 feishu.reconnect 的可选应用过滤入参 @type {import('../../types/Types.ts').FeishuReconnectInput} */
    let reconnectInput = {};
    if (appId.length > 0) {
      reconnectInput = { appId };
    }
    try {
      const result = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'feishu',
        fn: 'reconnect',
        args: [reconnectInput],
        reason: '触发指定或全部启用飞书应用重连',
      });
      return { ok: true, reconnected: result.reconnected, status: result.status };
    } catch (err) {
      await reply.code(400).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  });

  //==========================================================
  //  3. 经指定或默认飞书应用主动发送纯文本消息（POST /api/feishu/send）
  //==========================================================
  app.post('/api/feishu/send', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const online = routeUtils.isPluginOnline({
      bus,
      pluginName: 'ch_feishu',
      reason: '判断 ch_feishu 插件当前是否已挂载在线',
    });
    if (!online) {
      await reply.code(503).send({ ok: false, error: '飞书渠道插件未启用或不在线' });
      return undefined;
    }
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const appId = recordUtils.readStringField({ record: body, keys: ['appId', 'app_id'] });
    const chatId = recordUtils.readStringField({ record: body, keys: ['chatId', 'chat_id'] });
    const text = recordUtils.readStringField({ record: body, keys: ['text', 'content', 'message'] });
    const replyToMessageId = recordUtils.readStringField({
      record: body,
      keys: ['replyToMessageId', 'reply_to_message_id'],
    });
    if (chatId.length === 0 || text.length === 0) {
      await reply.code(400).send({ ok: false, error: 'POST /api/feishu/send 要求非空 chatId 与 text' });
      return undefined;
    }
    /** 可选显式指定的飞书应用 ID @type {string | undefined} */
    let resolvedAppId;
    if (appId.length > 0) {
      resolvedAppId = appId;
    }
    /** 可选引用回复的飞书消息 ID @type {string | undefined} */
    let resolvedReplyId;
    if (replyToMessageId.length > 0) {
      resolvedReplyId = replyToMessageId;
    }
    /** 传给 feishu.sendText 的发送入参 @type {import('../../types/Types.ts').FeishuSendTextInput} */
    const sendInput = {
      chatId,
      text,
      appId: resolvedAppId,
      replyToMessageId: resolvedReplyId,
    };
    try {
      const result = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'feishu',
        fn: 'sendText',
        args: [sendInput],
        reason: '经 HTTP 控制接口主动向飞书聊天发送分片纯文本消息',
      });
      return { ok: true, chunks: result.chunks, messageIds: result.messageIds };
    } catch (err) {
      await reply.code(400).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  });
}
