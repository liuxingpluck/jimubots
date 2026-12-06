// @ts-check
/**
 * 积木 AI HTTP 渠道飞书管理端点路由（归属 ch_web_api 插件目录）：
 * 提供 GET /api/feishu/status 与 POST /api/feishu/reconnect，严格经既有鉴权与脱敏，绝不泄漏任何密钥。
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
}
