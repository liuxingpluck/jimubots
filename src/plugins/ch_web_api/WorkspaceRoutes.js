// @ts-check
/**
 * 积木 AI HTTP 渠道多工作区接口模块（归属 ch_web_api 插件目录）：
 * 提供工作区列表、创建、安全文件清单、工作区会话树形地图与发起/任意节点分叉 5 条 REST 路由；
 * 全量校验本机/Bearer 鉴权且绝不向响应体泄露任何宿主机绝对路径。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as chatHelpers from './ChatHelpers.js';

/** 默认工作区会话地图返回节点上限。 */
const DEFAULT_WORKSPACE_MAP_LIMIT = 200;

/** 允许单次请求的最大地图节点上限。 */
const MAX_WORKSPACE_MAP_LIMIT = 400;

/**
 * 检查 workspaces 服务是否已挂载在线。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面依赖。
 * @returns {boolean} 已挂载且在线时返回 true。
 */
function 是否工作区服务在线(input) {
  const onlinePlugins = input.bus.callFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'listOnlinePlugins',
    args: [],
    reason: '查询在线插件清单判断 workspaces 是否已挂载',
  });
  return onlinePlugins.some((item) => item.name === 'workspaces' && item.state === 'ok');
}

/**
 * 将工作区业务错误文本映射为语义准确的 HTTP 状态码（绝不透传系统绝对路径）。
 * @param {unknown} err 捕获的错误对象。
 * @returns {{ readonly statusCode: number, readonly errorText: string }} 状态码与安全错误文本。
 */
function mapWorkspaceError(err) {
  const msg = recordUtils.getErrorMessage(err);
  if (msg.includes('已存在') || msg.includes('禁止跨工作区')) {
    return { statusCode: 409, errorText: msg };
  }
  if (msg.includes('不存在') || msg.includes('未找到')) {
    return { statusCode: 404, errorText: msg };
  }
  if (
    msg.includes('非法')
    || msg.includes('禁止')
    || msg.includes('不能为空')
    || msg.includes('无效')
    || msg.includes('必须为')
    || msg.includes('越界')
    || msg.includes('逃逸')
    || msg.includes('层级过深')
    || msg.includes('不是目录')
    || msg.includes('不是有效目录')
    || msg.includes('缺少 model')
  ) {
    return { statusCode: 400, errorText: msg };
  }
  return { statusCode: 500, errorText: msg };
}

/**
 * 从请求体安全读取可选非空字符串字段。
 * @param {{ readonly body: Record<string, unknown>, readonly keys: readonly string[] }} input 请求体与键名列表。
 * @returns {string | undefined} 非空文本或 undefined。
 */
function readOptionalString(input) {
  const val = recordUtils.readStringField({ record: input.body, keys: input.keys });
  if (val.length > 0) return val;

  return undefined;
}

/**
 * 注册全部 `/api/workspaces*` HTTP 路由（统一走 assertSessionRequestAuthorized 鉴权）。
 * 建议英文：registerWorkspaceRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册工作区路由(deps) {
  const app = deps.app;
  const bus = deps.bus;

  app.get('/api/workspaces', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否工作区服务在线({ bus })) {
      await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
      return;
    }

    const workspaces = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'workspaces',
      fn: 'listWorkspaces',
      args: [],
      reason: '读取多工作区摘要列表与关联会话统计',
    });
    await reply.code(200).send({ ok: true, workspaces });
  });

  app.post('/api/workspaces', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否工作区服务在线({ bus })) {
      await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    const id = recordUtils.readStringField({ record: body, keys: ['id'] });
    const name = readOptionalString({ body, keys: ['name', 'title'] });
    const description = readOptionalString({ body, keys: ['description'] });
    const defaultBotId = readOptionalString({ body, keys: ['defaultBotId', 'default_bot_id'] });

    try {
      const workspace = await bus.callFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'createWorkspace',
        args: [{ id, name, description, defaultBotId }],
        reason: 'HTTP 请求安全创建新工作区目录与记录',
      });
      await reply.code(201).send({ ok: true, workspace });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.get('/api/workspaces/:workspaceId/files', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否工作区服务在线({ bus })) {
      await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
      return;
    }

    const paramsObj = recordUtils.toPlainObject(req.params);
    const queryObj = recordUtils.toPlainObject(req.query);
    const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
    const subPath = readOptionalString({ body: queryObj, keys: ['path'] });

    try {
      const result = await bus.callFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'listWorkspaceFiles',
        args: [{ workspaceId, subPath }],
        reason: '安全读取工作区相对文件与目录清单',
      });
      await reply.code(200).send({ ok: true, ...result });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.get('/api/workspaces/:workspaceId/sessions/map', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否工作区服务在线({ bus })) {
      await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
      return;
    }

    const paramsObj = recordUtils.toPlainObject(req.params);
    const queryObj = recordUtils.toPlainObject(req.query);
    const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
    let limit = DEFAULT_WORKSPACE_MAP_LIMIT;
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, MAX_WORKSPACE_MAP_LIMIT);
    }

    try {
      const mapResult = await bus.callFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'buildWorkspaceSessionMap',
        args: [{ workspaceId, limit }],
        reason: '组装工作区内全部会话的树形分层地图快照',
      });
      await reply.code(200).send(mapResult);
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.post('/api/workspaces/:workspaceId/sessions', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    if (!是否工作区服务在线({ bus })) {
      await reply.code(503).send({ ok: false, error: 'workspaces_unavailable' });
      return;
    }

    const paramsObj = recordUtils.toPlainObject(req.params);
    const body = recordUtils.toPlainObject(req.body);
    const workspaceId = recordUtils.readStringField({ record: paramsObj, keys: ['workspaceId'] });
    const text = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    const botId = readOptionalString({ body, keys: ['botId', 'bot'] });
    const model = readOptionalString({ body, keys: ['model'] });
    const kind = readOptionalString({ body, keys: ['kind'] });
    const forkFromSessionId = readOptionalString({ body, keys: ['forkFromSessionId'] });
    const sender = readOptionalString({ body, keys: ['sender'] });

    try {
      const started = await bus.callFn({
        from: 'ch_web_api',
        plugin: 'workspaces',
        fn: 'startOrForkSession',
        args: [{ workspaceId, text, botId, model, kind, forkFromSessionId, sender }],
        reason: 'HTTP 请求在工作区内发起根会话或从任意节点分叉新并发会话',
      });
      await reply.code(202).send({ ok: true, accepted: true, ...started });
    } catch (err) {
      const mapped = mapWorkspaceError(err);
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });
}
