// @ts-check
/**
 * 积木 AI HTTP 渠道会话与对话路由注册模块（归属 ch_web_api 插件目录）：
 * 提供机器人统一连续聊天流（/api/bots/:botId/messages）、会话列表、详情、消息流、SSE 推流、停止及对话提交接口。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as traceFormat from '../../utils/TraceFormat.js';
import * as chatHelpers from './ChatHelpers.js';
import * as chatSubmit from './ChatSubmit.js';
import * as routeHelpers from './SessionRouteHelpers.js';

/** 会话编号合法性校验正则（与总线双轨日志过滤规则对齐）。 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/u;

/** 单会话日志接口最大读取尾部字节数（512KB，防止超大日志导致 OOM）。 */
const MAX_SESSION_LOG_BYTES = 512 * 1024;

/** 分叉来源 20 位会话编号严格校验正则。 */
const FORK_SESSION_ID_RE = /^\d{20}$/u;

/** 默认返回机器人连续聊天消息条数上限。 */
const DEFAULT_BOT_MESSAGES_LIMIT = 200;

/**
 * 注册机器人统一聊天流、会话查询、详情、消息列表、SSE 推送、停止以及对话提交路由。
 * 建议英文：registerSessionAndChatRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sseHub: import('./SseHub.js').WebSseHub,
 * }} deps Fastify 实例、总线与 SSE 推送管理器。
 * @returns {void} 无返回值。
 */
export function 注册会话与对话路由(deps) {
  const app = deps.app;
  const bus = deps.bus;

  app.get('/api/bots/:botId/messages', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const botId = recordUtils.readStringField({ record: paramsObj, keys: ['botId'] });
    if (botId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'botId 不能为空' });
      return;
    }

    const queryObj = recordUtils.toPlainObject(req.query);
    let limit = DEFAULT_BOT_MESSAGES_LIMIT;
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, 500);
    }
    const before = routeHelpers.readOptionalString({ body: queryObj, key: 'before' });

    const storedMessages = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'listBotMessages',
      args: [{ botId, limit, before }],
      reason: '按时间升序查询机器人统一连续聊天消息流',
    });
    const messages = routeHelpers.mergeLiveSessionStateIntoBotMessages({ bus, messages: storedMessages });
    await reply.code(200).send({ ok: true, botId, count: messages.length, messages });
  });

  app.get('/api/sessions', async (req) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);
    const botId = routeHelpers.readOptionalString({ body: queryObj, key: 'botId' });
    let limit = 100;
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, 500);
    }

    const storedList = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'listRecentSessions',
      args: [{ botId, limit }],
      reason: '从 SQLite 读取按 20 位时间 ID 倒序排列的最近会话列表',
    });
    return { ok: true, count: storedList.length, sessions: storedList };
  });

  app.get('/api/sessions/:id', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const sessionId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'sessionId 不能为空' });
      return;
    }

    const detail = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId }],
      reason: '读取单个会话详情及历史消息轨迹',
    });
    const memSession = bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'get',
      args: [sessionId],
      reason: '同步合并内存中活跃会话最新运行状态',
    });
    if (detail === undefined && memSession === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    if (detail !== undefined) {
      let state = detail.state;
      let steps = detail.steps;
      let replyText = detail.reply;
      if (memSession !== undefined && memSession.row.state === 'running') {
        state = memSession.row.state;
        steps = memSession.row.steps;
        replyText = memSession.row.reply;
      }
      await reply.code(200).send({ ok: true, session: { ...detail, state, steps, reply: replyText } });
      return;
    }

    if (memSession !== undefined) {
      await reply.code(200).send({ ok: true, session: routeHelpers.buildMemorySessionSnapshot(memSession) });
    }
  });

  app.get('/api/sessions/:id/messages', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const sessionId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'sessionId 不能为空' });
      return;
    }

    const messages = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionMessages',
      args: [{ sessionId }],
      reason: '按时间顺序列出指定会话全部持久化消息',
    });
    await reply.code(200).send({ ok: true, sessionId, messages });
  });

  app.get('/api/sessions/:id/log', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const sessionId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      await reply.code(400).send({ ok: false, error: '无效的 sessionId' });
      return;
    }

    const logPath = bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'getLogPath',
      args: [sessionId],
      reason: '读取指定会话对应的切片日志文件路径',
    });
    /** @type {string[]} */
    let lines = [];
    if (logPath.length > 0) {
      try {
        lines = await routeHelpers.读取日志文件尾部({ filePath: logPath, maxBytes: MAX_SESSION_LOG_BYTES });
      } catch {
        lines = [];
      }
    }
    await reply.code(200).send({
      ok: true,
      sessionId,
      logPath: `logs/sessions/${sessionId}.log`,
      lines,
    });
  });

  app.get('/api/sessions/:id/events', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const sessionId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
    if (sessionId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'sessionId 不能为空' });
      return;
    }

    const memSession = bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'get',
      args: [sessionId],
      reason: '订阅 SSE 流前读取内存会话实时状态',
    });
    const stored = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId }],
      reason: '订阅 SSE 流前兜底读取持久化会话状态',
    });
    if (memSession === undefined && stored === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    let state = 'idle';
    let steps = 0;
    let replyText = '';
    let botId = 'default';
    let botName = '助手';
    let model = '';
    let kind = 'front';
    if (stored !== undefined) {
      state = stored.state;
      steps = stored.steps;
      replyText = stored.reply;
      botId = stored.botId;
      botName = stored.botName;
      model = stored.model;
      kind = stored.kind;
    }
    if (memSession !== undefined) {
      state = memSession.row.state;
      steps = memSession.row.steps;
      replyText = memSession.row.reply;
      model = memSession.row.model;
      kind = memSession.row.kind;
      const memBotId = memSession.读取扩展数据('botId');
      const memBotName = memSession.读取扩展数据('botName');
      if (typeof memBotId === 'string') {
        botId = memBotId;
      }
      if (typeof memBotName === 'string') {
        botName = memBotName;
      }
    }

    deps.sseHub.attachStream({
      sessionId,
      req,
      reply,
      snapshot: {
        state,
        steps,
        reply: replyText,
        botId,
        botName,
        model,
        kind,
      },
    });
  });

  app.post('/api/sessions/:id/stop', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);
    const sessionId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
    const memSession = bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'get',
      args: [sessionId],
      reason: '查找活跃会话执行主动停止',
    });
    if (memSession === undefined) {
      await reply.code(200).send({ ok: true, sessionId, stopped: false, state: 'idle' });
      return;
    }

    const wasRunning = memSession.row.state === 'running';
    if (wasRunning) {
      memSession.stop('用户手动停止');
    }
    await reply.code(200).send({ ok: true, sessionId, stopped: wasRunning, state: memSession.row.state });
  });

  app.post('/api/message/async', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    // ==================== 1. 解析并校验消息正文与可选分叉编号 ====================
    const body = recordUtils.toPlainObject(req.body);                                  // 规范化请求体对象
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const rawForkId = routeHelpers.readOptionalString({ body, key: 'forkFromSessionId' });
    /** @type {string | undefined} */
    let cleanForkId;                                                                   // 校验后的 20 位分叉来源 ID
    if (rawForkId !== undefined) {
      const trimmedForkId = rawForkId.trim();
      if (!FORK_SESSION_ID_RE.test(trimmedForkId)) {
        await reply.code(400).send({ ok: false, error: '无效的 forkFromSessionId，必须为 20 位数字' });
        return;
      }
      cleanForkId = trimmedForkId;
    }

    // ==================== 2. 透传 bots.receiveMessage 合并开跑 ====================
    const sourceLocation = traceFormat.捕捉入口源码位置();                             // HTTP 入口源码定位
    /** @type {import('../../Types.ts').MergeOutcome} */
    let outcome;                                                                       // 1 秒合并派发结果
    try {
      outcome = await chatSubmit.提交连发对话({
        bus,
        text: messageText,
        forkFromSessionId: cleanForkId,
        botId: routeHelpers.readOptionalBotId(body),
        model: routeHelpers.readOptionalString({ body, key: 'model' }),
        entryTrace: {
          channel: 'web',
          endpoint: 'POST /api/message/async',
          handler: 'SessionRoutes.postMessageAsync',
          sourceLocation,
          callChain: ['SessionRoutes.postMessageAsync', 'ChatSubmit.提交连发对话', 'bots.receiveMessage'],
        },
      });
    } catch (err) {
      let errStatus = 400;                                                             // 业务校验异常状态码
      if (typeof err === 'object' && err !== null) {
        /** @type {unknown} */
        const rawStatus = Reflect.get(err, 'statusCode');
        if (typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600) {
          errStatus = rawStatus;
        }
      }
      await reply.code(errStatus).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return;
    }

    // ==================== 3. 构造异步受理或并入回执 ====================
    const session = outcome.turn.session;                                              // 批次关联的 20 位会话实例
    const botId = session.读取扩展数据('botId');                                       // 实际受理机器人 ID
    const botName = session.读取扩展数据('botName');                                   // 实际受理机器人名称
    if (outcome.index < outcome.count - 1) {
      await reply.code(202).send({
        ok: true,
        accepted: true,
        merged: true,
        mergedInto: session.row.id,
        mergedCount: outcome.count,
        mergedIndex: outcome.index,
        sessionId: session.row.id,
        botId,
        botName,
        state: 'merged',
        status: 'merged',
      });
      return;
    }
    const rawStoredFork = session.读取扩展数据('forkFromSessionId');
    /** @type {string | undefined} */
    let forkFromSessionId;                                                             // 已落盘的分叉来源 ID
    if (typeof rawStoredFork === 'string' && rawStoredFork.length > 0) {
      forkFromSessionId = rawStoredFork;
    }
    await reply.code(202).send({
      ok: true,
      accepted: true,
      sessionId: session.row.id,
      botId,
      botName,
      model: session.row.model,
      forkFromSessionId,
      status: 'running',
      messageId: recordUtils.generateId20(),
      merged: false,
      mergedCount: outcome.count,
    });
  });
}
