// @ts-check
/**
 * 积木 AI HTTP 渠道飞书管理端点模块（归属 ch_web_api 插件目录）：
 * 提供 GET /api/feishu/status 与 POST /api/feishu/reconnect，严格经既有鉴权与脱敏，绝不泄漏任何密钥。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as chatHelpers from './ChatHelpers.js';

/**
 * 检查 ch_feishu 服务当前是否已挂载在线。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面依赖。
 * @returns {boolean} 已挂载且在线时返回 true。
 */
function 是否飞书渠道在线(input) {
  const onlinePlugins = input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'listOnlinePlugins',
    args: [],
    reason: '查询在线插件清单判断 ch_feishu 是否已挂载',
  });
  return onlinePlugins.some((item) => item.name === 'ch_feishu' && item.state === 'ok');
}

/**
 * 注册飞书只读状态查询与手动重连控制路由（GET /api/feishu/status 与 POST /api/feishu/reconnect）。
 * 建议英文：registerFeishuRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册飞书控制路由(deps) {
  const app = deps.app;
  const bus = deps.bus;

  app.get('/api/feishu/status', async (req) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否飞书渠道在线({ bus })) {
      return { ok: true, enabled: false, apps: [] };
    }
    const status = bus.callFn({
      from: 'ch_web_api',
      plugin: 'feishu',
      fn: 'status',
      args: [],
      reason: '读取飞书多应用脱敏连接状态快照',
    });
    const safeStatus = recordUtils.toPlainObject(chatHelpers.脱敏配置对象({ value: status }));
    return { ok: true, ...safeStatus };
  });

  app.post('/api/feishu/reconnect', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否飞书渠道在线({ bus })) {
      return { ok: true, enabled: false, reconnected: [], apps: [] };
    }
    const body = recordUtils.toPlainObject(req.body);
    const appId = recordUtils.readStringField({ record: body, keys: ['appId', 'app_id'] });
    /** @type {import('../../Types.ts').FeishuReconnectInput} */
    let reconnectInput = {};
    if (appId.length > 0) {
      reconnectInput = { appId };
    }
    try {
      const result = await bus.callFn({
        from: 'ch_web_api',
        plugin: 'feishu',
        fn: 'reconnect',
        args: [reconnectInput],
        reason: '触发指定或全部启用飞书应用重连',
      });
      const safeResult = recordUtils.toPlainObject(chatHelpers.脱敏配置对象({ value: result }));
      return { ok: true, reconnected: safeResult.reconnected, status: safeResult.status };
    } catch (err) {
      await reply.code(400).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return undefined;
    }
  });
}