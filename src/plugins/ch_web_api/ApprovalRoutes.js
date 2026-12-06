// @ts-check
/**
 * 积木 AI HTTP 渠道命令审核卡片与桌面壳闪烁控制路由（归属 ch_web_api 插件目录）：
 * 1. GET /api/approvals：查询当前等待用户拍板的内置 CLI 命令审核卡片清单；
 * 2. POST /api/approvals/:id/decide：提交用户裁决（approve / approve_all / deny）唤醒挂起命令；
 * 3. POST /api/shell/attention：由前端在新消息到达或待审核时触发桌面壳 Windows 任务栏闪烁提醒。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as shellAttention from '../builtin-tools/ShellAttentionHelper.js';
import * as httpAuth from './HttpAuth.js';
import * as routeUtils from './RouteUtils.js';

/**
 * 解析并校验命令审核裁决枚举值（仅允许 approve / approve_all / deny）。
 * @param {unknown} rawDecision 请求体原始 decision 字段。
 * @returns {'approve' | 'approve_all' | 'deny' | undefined} 合法枚举或 undefined。
 */
function 解析审核裁决枚举(rawDecision) {
  if (rawDecision === 'approve') return 'approve';
  if (rawDecision === 'approve_all') return 'approve_all';
  if (rawDecision === 'deny') return 'deny';

  return undefined;
}

/**
 * 注册内置 CLI 命令审核卡片查询/拍板路由与桌面任务栏闪烁控制路由。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerApprovalAndAttentionRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify HTTP 实例与总线门面依赖。
 */
export function 注册命令审核与闪烁路由(deps) {
  const app = deps.app;                                                        // Fastify HTTP 实例引用
  const bus = deps.bus;                                                        // 强类型总线门面引用

  //==========================================================
  //  1. 查询当前等待用户确认的 CLI 命令审核卡片列表（GET /api/approvals）
  //==========================================================
  app.get('/api/approvals', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const online = routeUtils.isPluginOnline({
      bus,
      pluginName: 'builtin-tools',
      reason: '查询待审核命令卡片前确认 builtin-tools 插件在线',
    });
    if (!online) {
      return { ok: true, count: 0, items: [] };
    }
    const queryObj = recordUtils.toPlainObject(req.query);                     // 规范化查询参数字典
    const botId = recordUtils.readOptionalText({ record: queryObj, key: 'botId' });
    const sessionId = recordUtils.readOptionalText({ record: queryObj, key: 'sessionId' });
    const items = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'builtinTools',
      fn: 'listPendingApprovals',
      args: [{ botId, sessionId }],
      reason: '读取等待用户确认的 CLI 命令审核卡片列表',
    });
    return { ok: true, count: items.length, items };
  });

  //==========================================================
  //  2. 提交用户对单条 CLI 命令审核卡片的允许或拒绝裁决（POST /api/approvals/:id/decide）
  //==========================================================
  app.post('/api/approvals/:id/decide', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);                   // 路径参数对象
    const id = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
    const body = recordUtils.toPlainObject(req.body);                          // 请求体字典
    const decision = 解析审核裁决枚举(body.decision);                          // 校验后的裁决枚举
    if (id.length === 0 || decision === undefined) {
      await reply.code(400).send({ ok: false, error: '需要合法的审核卡片 id 与 decision（approve / approve_all / deny）' });
      return;
    }
    const online = routeUtils.isPluginOnline({
      bus,
      pluginName: 'builtin-tools',
      reason: '处理命令审核裁决前确认 builtin-tools 插件在线',
    });
    if (!online) {
      await reply.code(503).send({ ok: false, error: 'builtin-tools 插件未在线' });
      return;
    }
    const note = recordUtils.readOptionalText({ record: body, key: 'note' });
    const result = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'builtinTools',
      fn: 'decideApproval',
      args: [{ id, decision, note }],
      reason: '提交用户对 CLI 命令审核卡片的允许或拒绝裁决',
    });
    if (!result.found) {
      await reply.code(404).send({ ok: false, error: 'approval_not_found', id });
      return;
    }
    await reply.code(200).send(result);
  });

  //==========================================================
  //  3. 触发桌面壳任务栏窗口闪烁提醒（POST /api/shell/attention）
  //==========================================================
  app.post('/api/shell/attention', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const flashed = await shellAttention.触发桌面任务栏闪烁({
      bus,
      fromModule: 'ch_web_api',
    });
    return { ok: true, flashed };
  });
}
