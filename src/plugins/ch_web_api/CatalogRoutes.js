// @ts-check
/**
 * 积木 AI 模型与工具目录及外部 HTTP 工具执行路由（归属 ch_web_api 插件目录）：
 * 1. GET /api/models（脱敏供应商模型清单）；
 * 2. GET /api/tools（全部已注册工具目录清单，含参数 Schema）；
 * 3. POST /api/tools/execute（供外部 AI 按机器人/会话鉴权上下文安全调用已注册工具）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';
import * as modelCapabilities from './ModelCapabilitiesHelper.js';

/**
 * 解析并校验外部工具调用绑定会话（传入合法 20 位 ID 则复用，否则新建临时隔离会话）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly sessionId: string,
 * }} input 总线、机器人 ID 与可选会话 ID。
 * @returns {{
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly created: boolean,
 *   readonly prevState: import('../../types/Types.ts').SessionState,
 * }} 解析后的会话实例及初始状态。
 */
function 解析工具执行会话(input) {
  if (recordUtils.ID20_RE.test(input.sessionId)) {
    const existing = input.bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'get',
      args: [input.sessionId],
      reason: '外部 HTTP 工具调用复用指定 20 位会话上下文',
    });
    if (existing !== undefined) {
      return { session: existing, created: false, prevState: existing.row.state };
    }
  }

  let workspaceId = 'default';
  let resolvedBotId = 'default';
  if (input.botId.length > 0) {
    resolvedBotId = input.botId;
    const picked = input.bus.CallFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'pickBot',
      args: [input.botId],
      reason: '为外部 HTTP 工具调用匹配所属机器人与工作区范围',
    });
    if (picked !== undefined && picked.workspace.trim().length > 0) {
      workspaceId = picked.workspace.trim();
    }
  }

  const createdSession = input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'sessions',
    fn: 'create',
    args: [
      {
        kind: 'front',
        originBotId: resolvedBotId,
        currentBotId: resolvedBotId,
        meta: {
          botId: resolvedBotId,
          workspace: workspaceId,
          workspaceId,
          channel: 'http_tool',
        },
      },
    ],
    reason: '为外部 HTTP 工具调用创建受控会话容器',
  });
  return { session: createdSession, created: true, prevState: createdSession.row.state };
}

/**
 * 注册模型目录、工具目录及外部 HTTP 工具执行路由。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 调用。
 * 建议英文：registerCatalogRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册目录查询路由(deps) {
  const bus = deps.bus;

  deps.app.get('/api/models', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const config = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取供应商模型列表供顶部选择器使用',
    });
    const models = await modelCapabilities.buildSanitizedModelCatalog({ config });
    return { ok: true, count: models.length, models };
  });

  deps.app.get('/api/tools', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const tools = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'tools',
      fn: 'listAll',
      args: [],
      reason: '读取全部已注册工具清单与参数 Schema 供内外 AI 发现调用',
    });
    return { ok: true, count: tools.length, tools };
  });

  deps.app.post('/api/tools/execute', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    const toolName = recordUtils.readStringField({ record: body, keys: ['name', 'tool'] });
    if (toolName.length === 0) {
      await reply.code(400).send({ ok: false, error: 'name 不能为空' });
      return;
    }

    const botId = recordUtils.readStringField({ record: body, keys: ['botId'] });
    const sessionId = recordUtils.readStringField({ record: body, keys: ['sessionId'] });
    let rawArgs = body.arguments;
    if (rawArgs === undefined) {
      rawArgs = body.args;
    }
    const argsObj = recordUtils.toPlainObject(rawArgs);
    const ctx = 解析工具执行会话({ bus, botId, sessionId });

    // tools.execute 要求目标会话处于 running 态，临时拉起并在完成后收口恢复。
    if (ctx.prevState !== 'running') {
      ctx.session.标记运行中();
    }
    const outcome = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: { id: recordUtils.generateId20(), name: toolName, arguments: argsObj },
          session: ctx.session,
          signal: new AbortController().signal,
        },
      ],
      reason: '外部 HTTP 接口按机器人与会话边界安全执行已注册工具',
    });
    if (ctx.prevState !== 'running') {
      ctx.session.applyExternalMessage({
        role: 'assistant',
        text: '',
        timestamp: Date.now(),
        state: 'done',
      });
    }

    await reply.code(200).send({
      ok: !outcome.isError,
      name: toolName,
      isError: outcome.isError,
      text: outcome.text,
      sessionId: ctx.session.row.id,
    });
  });
}
