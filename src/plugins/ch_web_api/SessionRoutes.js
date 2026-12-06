// @ts-check
/**
 * 积木 AI HTTP 渠道会话与对话路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：提供机器人统一连续聊天流、会话列表、详情、消息流、切片日志、停止、
 *    异步新对话提交与已有会话多轮续聊（POST /api/sessions/:id/messages）接口；
 * 2. 安全防线：全部路由入口统一经过 httpAuth.assertSessionRequestAuthorized 本机/Bearer 鉴权；
 * 3. 核心导出：注册会话与对话路由（由 src/plugins/ch_web_api/Index.js 在构造期路由装配阶段调用）。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';
import * as modelCapabilities from './ModelCapabilitiesHelper.js';
import * as routeUtils from './RouteUtils.js';
import * as routeHelpers from './SessionRouteHelpers.js';

/** 单会话日志接口最大读取尾部字节数（512KB，防止超大日志导致 OOM）。 */
const MAX_SESSION_LOG_BYTES = 512 * 1024;

/** 单会话结构化调用树轨迹最多返回的尾部步骤条数上限。 */
const MAX_TRACE_TREE_STEPS = 400;

/** 默认返回机器人连续聊天消息条数上限。 */
const DEFAULT_BOT_MESSAGES_LIMIT = 200;

/**
 * 注册机器人统一聊天流、会话查询、详情、消息列表、切片日志、停止以及异步对话提交路由。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerSessionAndChatRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面。
 * @returns {void} 无返回值。
 */
export function 注册会话与对话路由(deps) {
  const app = deps.app;                                                        // Fastify HTTP 实例引用
  const bus = deps.bus;                                                        // 强类型总线门面引用

  //==========================================================
  //  1. 机器人统一连续聊天流查询（GET /api/bots/:botId/messages）
  //==========================================================
  app.get('/api/bots/:botId/messages', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const paramsObj = recordUtils.toPlainObject(req.params);                   // 路径参数对象
    const botId = recordUtils.readStringField({ record: paramsObj, keys: ['botId'] });
    if (botId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'botId 不能为空' });
      return;
    }

    const queryObj = recordUtils.toPlainObject(req.query);                     // 查询参数对象
    let limit = DEFAULT_BOT_MESSAGES_LIMIT;                                    // 本次查询消息条数上限
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, 500);
    }
    const before = recordUtils.readOptionalText({ record: queryObj, key: 'before', trim: false });

    const storedMessages = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'listBotMessages',
      args: [{ botId, limit, before }],
      reason: '按时间升序查询机器人统一连续聊天消息流',
    });
    // 将内存中仍在运行会话的最新状态叠加到持久化消息上，保证前端轮询即时准确。
    const messages = routeHelpers.mergeLiveSessionStateIntoBotMessages({ bus, messages: storedMessages });
    await reply.code(200).send({ ok: true, botId, count: messages.length, messages });
  });

  //==========================================================
  //  2. 会话列表与单会话详情/消息查询（GET /api/sessions*）
  //==========================================================
  app.get('/api/sessions', async (req) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);                     // 查询参数对象
    const botId = recordUtils.readOptionalText({ record: queryObj, key: 'botId', trim: false });
    let limit = 100;                                                           // 最近会话返回条数上限
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, 500);
    }
    const includeArchived = routeHelpers.parseIncludeArchivedValue(queryObj.includeArchived);

    const storedList = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'listRecentSessions',
      args: [{ botId, limit, includeArchived }],
      reason: '从 SQLite 读取按 20 位时间 ID 倒序排列的最近会话列表',
    });
    const sessions = routeHelpers.mergeLiveEffortIntoSessionSummaries({ bus, summaries: storedList });
    return { ok: true, count: sessions.length, sessions };
  });

  app.get('/api/sessions/:id', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    const detail = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId }],
      reason: '读取单个会话详情及历史消息轨迹',
    });
    const memSession = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'peek',
      args: [sessionId],
      reason: '只读合并内存中活跃会话最新运行状态',
    });
    if (detail === undefined && memSession === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    // 数据库已落盘时叠加内存运行态、标题、归档与思考强度扩展字段，否则返回内存快照。
    if (detail !== undefined) {
      await reply.code(200).send({
        ok: true,
        session: routeHelpers.buildMergedSessionDetail({ detail, memSession }),
      });
      return;
    }

    if (memSession !== undefined) {
      await reply.code(200).send({ ok: true, session: routeHelpers.buildMemorySessionSnapshot(memSession) });
    }
  });

  app.patch('/api/sessions/:id', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体字典
    const hasArchived = Object.prototype.hasOwnProperty.call(body, 'archived') && body.archived !== undefined;
    const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title') && body.title !== undefined;
    if (!hasArchived && !hasTitle) {
      await reply.code(400).send({ ok: false, error: '至少需要提供 archived 或 title 参数' });
      return;
    }
    if (hasArchived && typeof body.archived !== 'boolean') {
      await reply.code(400).send({ ok: false, error: '参数 archived 必须为布尔值' });
      return;
    }
    if (hasTitle && typeof body.title !== 'string') {
      await reply.code(400).send({ ok: false, error: '参数 title 必须为字符串' });
      return;
    }

    /** 归档操作返回快照 @type {import('../../types/Types.ts').SetSessionArchivedResult | undefined} */
    let archiveResult;
    /** 标题操作返回快照 @type {import('../../types/Types.ts').SetSessionTitleResult | undefined} */
    let titleResult;
    try {
      if (hasArchived) {
        archiveResult = await bus.CallFn({
          from: 'ch_web_api',
          plugin: 'sessions',
          fn: 'setArchived',
          args: [{ sessionId, archived: /** @type {boolean} */ (body.archived) }],
          reason: 'HTTP 接口更新会话归档隐藏或恢复状态',
        });
      }
      if (hasTitle) {
        titleResult = await bus.CallFn({
          from: 'ch_web_api',
          plugin: 'sessions',
          fn: 'setTitle',
          args: [{ sessionId, title: /** @type {string} */ (body.title), source: 'manual' }],
          reason: 'HTTP 接口手动设置或清空会话标题',
        });
      }
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({
        err,
        fallbackMessage: recordUtils.getErrorMessage(err),
        extraBadRequestHints: ['无效'],
      });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
      return;
    }

    const detail = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId }],
      reason: '汇总 PATCH /api/sessions/:id 更新后的归档与标题快照',
    });
    let finalArchived = false;
    let finalArchivedAt = 0;
    let finalTitle = '';
    /** 最终标题来源标记 @type {import('../../types/Types.ts').SessionTitleSource} */
    let finalTitleSource = '';
    if (detail !== undefined) {
      finalArchived = detail.archived === true;
      if (typeof detail.archivedAt === 'number' && detail.archivedAt > 0) {
        finalArchivedAt = detail.archivedAt;
      }
      if (typeof detail.title === 'string' && detail.title.length > 0) {
        finalTitle = detail.title;
      }
      if (detail.titleSource === 'auto' || detail.titleSource === 'manual') {
        finalTitleSource = detail.titleSource;
      }
    }
    if (archiveResult !== undefined) {
      finalArchived = archiveResult.archived;
      finalArchivedAt = archiveResult.archivedAt;
    }
    if (titleResult !== undefined) {
      finalTitle = titleResult.title;
      finalTitleSource = titleResult.titleSource;
    }
    await reply.code(200).send({
      ok: true,
      sessionId,
      archived: finalArchived,
      archivedAt: finalArchivedAt,
      title: finalTitle,
      titleSource: finalTitleSource,
    });
  });

  app.patch('/api/sessions/:id/map-meta', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    /** @type {string | undefined} */
    let title;
    if (typeof body.title === 'string') {
      title = body.title;
    }
    /** @type {string | undefined} */
    let note;
    if (typeof body.note === 'string') {
      note = body.note;
    }
    /** @type {boolean | undefined} */
    let struck;
    if (typeof body.struck === 'boolean') {
      struck = body.struck;
    }
    /** @type {string | undefined} */
    let struckReason;
    if (typeof body.struckReason === 'string') {
      struckReason = body.struckReason;
    }
    /** @type {import('../../types/Types.ts').MapNodePosition | undefined} */
    let aiPosition;
    if (recordUtils.isPlainObject(body.aiPosition)) {
      const rawPos = body.aiPosition;
      if (
        typeof rawPos.x === 'number'
        && Number.isFinite(rawPos.x)
        && typeof rawPos.y === 'number'
        && Number.isFinite(rawPos.y)
      ) {
        aiPosition = { x: rawPos.x, y: rawPos.y };
      }
    }

    if (
      title === undefined
      && note === undefined
      && struck === undefined
      && struckReason === undefined
      && aiPosition === undefined
    ) {
      await reply.code(400).send({ ok: false, error: '至少需要提供一个可更新的地图节点字段' });
      return;
    }

    try {
      const updated = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'sessionStore',
        fn: 'updateSessionMapMeta',
        args: [{ sessionId, title, note, struck, struckReason, aiPosition }],
        reason: 'HTTP 接口更新会话地图节点编辑与划掉删除线状态',
      });
      await reply.code(200).send({ ok: true, ...updated });
    } catch (err) {
      const errMsg = recordUtils.getErrorMessage(err);
      let statusCode = 500;
      if (errMsg.includes('不存在') || errMsg.includes('未找到')) {
        statusCode = 404;
      }
      await reply.code(statusCode).send({ ok: false, error: errMsg });
    }
  });

  app.get('/api/sessions/:id/messages', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    const messages = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionMessages',
      args: [{ sessionId }],
      reason: '按时间顺序列出指定会话全部持久化消息',
    });
    await reply.code(200).send({ ok: true, sessionId, messages });
  });

  //==========================================================
  //  3. 单会话切片日志读取与主动停止（GET /log & POST /stop）
  //==========================================================
  app.get('/api/sessions/:id/log', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    const logPath = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'getLogPath',
      args: [sessionId],
      reason: '读取指定会话对应的切片日志文件路径',
    });
    /** 截断读取到的单会话切片日志尾部行数组 @type {string[]} */
    let lines = [];
    /** 解析自 <sessionId>.trace.jsonl 尾部的 N 层结构化调用树步骤数组 @type {import('../../types/BusTypes.ts').StructuredTraceStep[]} */
    let treeSteps = [];
    if (logPath.length > 0) {
      try {
        lines = await routeHelpers.读取日志文件尾部({ filePath: logPath, maxBytes: MAX_SESSION_LOG_BYTES });
      } catch {
        lines = [];
      }
      const tracePath = logPath.replace(/\.log$/u, '.trace.jsonl');
      treeSteps = await tracer.ReadTailSteps({
        filePath: tracePath,
        maxSteps: MAX_TRACE_TREE_STEPS,
      });
    }
    // 响应仅返回相对日志路径，严禁泄露宿主机绝对路径。
    await reply.code(200).send({
      ok: true,
      sessionId,
      logPath: `logs/sessions/${sessionId}.log`,
      lines,
      treeSteps,
    });
  });

  app.get('/api/sessions/:id/readable-md', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    const result = await routeHelpers.loadSessionReadableMd({ bus, sessionId });
    if (result === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    await reply.code(200).send(result);
  });

  app.post('/api/sessions/:id/stop', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;
    const memSession = bus.CallFn({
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

    const wasRunning = memSession.row.state === 'running';                     // 喊停前会话是否处于运行中
    if (wasRunning) {
      memSession.stop('用户手动停止');
    }
    await reply.code(200).send({ ok: true, sessionId, stopped: wasRunning, state: memSession.row.state });
  });

  //==========================================================
  //  4. 异步对话提交与 1 秒连发合帧入口（POST /api/message/async）
  //==========================================================
  app.post('/api/message/async', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });

    //==========================================================
    //  4.1 解析并校验消息正文与可选 20 位分叉来源编号
    //==========================================================
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const rawForkId = recordUtils.readOptionalText({ record: body, key: 'forkFromSessionId', trim: false });
    /** 校验通过后的 20 位分叉来源会话编号（未传时为 undefined） @type {string | undefined} */
    let cleanForkId;
    if (rawForkId !== undefined) {
      const trimmedForkId = rawForkId.trim();
      if (!recordUtils.ID20_RE.test(trimmedForkId)) {
        await reply.code(400).send({ ok: false, error: '无效的 forkFromSessionId，必须为 20 位数字' });
        return;
      }
      cleanForkId = trimmedForkId;
    }

    //==========================================================
    //  4.2 解析目标模型次高思考强度并透传 bots.receiveMessage 1 秒合帧
    //==========================================================
    const requestedBotId = routeHelpers.readOptionalBotId(body);
    const requestedModel = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
    /** 前端透传的工具执行模式（默认审核确认 approve） @type {'auto' | 'approve'} */
    let executionMode = 'approve';
    if (body.executionMode === 'auto') { executionMode = 'auto'; }
    let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
    if (thinkingEffort === 'default') {
      const config = bus.ReadVal({
        from: 'ch_web_api', plugin: 'resources', key: 'config',
        reason: '读取配置快照解析异步入站目标模型次高思考强度',
      });
      const resolvedTarget = bus.CallFn({
        from: 'ch_web_api', plugin: 'resources', fn: 'resolveBotAndModel',
        args: [{ botId: requestedBotId, model: requestedModel, allowEmptyModel: true }],
        reason: '解析入站消息目标模型以计算默认次高档思考强度',
      });
      const defaultLevel = modelCapabilities.resolveCachedDefaultThinkingLevel({
        config,
        fullModel: resolvedTarget.model,
      });
      if (defaultLevel !== '') {
        thinkingEffort = defaultLevel;
      }
    }
    const sourceLocation = tracer.ResolveEntryLocation('POST /api/message/async');
    /** 1 秒固定窗口合帧与会话派发回执 @type {import('../../types/Types.ts').MergeOutcome} */
    let outcome;
    try {
      outcome = await bus.CallFn({
        from: 'ch_web_api',
        plugin: 'bots',
        fn: 'receiveMessage',
        args: [{
          channel: 'web',
          botId: requestedBotId,
          text: messageText,
          model: requestedModel,
          thinkingEffort,
          executionMode,
          forkFromSessionId: cleanForkId,
          entryTrace: {
            channel: 'web',
            endpoint: 'POST /api/message/async',
            handler: 'SessionRoutes.postMessageAsync',
            sourceLocation,
            callChain: ['SessionRoutes.postMessageAsync', 'bots.receiveMessage'],
          },
        }],
        reason: '委托 bots.receiveMessage 统一收件、1 秒合并并开跑 20 位并发会话',
      });
    } catch (err) {
      let errStatus = routeUtils.readErrorStatusCode(err);                       // 业务校验异常状态码（默认 400）
      if (errStatus < 400 || errStatus >= 600) {
        errStatus = 400;
      }
      await reply.code(errStatus).send({ ok: false, error: recordUtils.getErrorMessage(err) });
      return;
    }

    //==========================================================
    //  4.3 构造异步受理或已并入（merged）回执并返回 202
    //==========================================================
    const session = outcome.turn.session;                                      // 批次关联的 20 位会话实例
    const botId = session.读取扩展数据('botId');                               // 实际受理机器人 ID
    const botName = session.读取扩展数据('botName');                           // 实际受理机器人名称
    const sessionEffort = recordUtils.normalizeThinkingEffort({
      value: session.读取扩展数据('thinkingEffort'),
    });
    if (outcome.index < outcome.count - 1) {
      await reply.code(202).send({
        ok: true, accepted: true, merged: true, mergedInto: session.row.id,
        mergedCount: outcome.count, mergedIndex: outcome.index, sessionId: session.row.id,
        botId, botName, thinkingEffort: sessionEffort, state: 'merged', status: 'merged',
      });
      return;
    }

    const rawStoredFork = session.读取扩展数据('forkFromSessionId');
    /** 已落盘的 20 位分叉来源会话编号（无分叉时为 undefined） @type {string | undefined} */
    let forkFromSessionId;
    if (typeof rawStoredFork === 'string' && rawStoredFork.length > 0) { forkFromSessionId = rawStoredFork; }
    await reply.code(202).send({
      ok: true, accepted: true, sessionId: session.row.id, botId, botName,
      model: session.row.model, thinkingEffort: sessionEffort, forkFromSessionId,
      status: session.row.state, messageId: recordUtils.generateId20(), merged: false, mergedCount: outcome.count,
    });
  });

  //==========================================================
  //  5. 对已有会话追加多轮消息并动态切模型异步运行（POST /api/sessions/:id/messages）
  //==========================================================
  app.post('/api/sessions/:id/messages', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });

    //==========================================================
    //  5.1 校验路径 sessionId 与消息正文，提取可选 model / botId
    //==========================================================
    const sessionId = await routeHelpers.readValidSessionId({ params: req.params, reply });
    if (sessionId.length === 0) return;

    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const requestedModel = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
    const requestedBotId = routeHelpers.readOptionalBotId(body);
    /** 请求体显式携带时校验规整后的思考强度（未传则为 undefined 沿用原会话设定） @type {import('../../types/Types.ts').ThinkingEffort | undefined} */
    let requestedThinkingEffort;
    if (Object.hasOwn(body, 'thinkingEffort') && body.thinkingEffort !== undefined) {
      requestedThinkingEffort = recordUtils.normalizeThinkingEffort({ value: body.thinkingEffort });
    }

    //==========================================================
    //  5.2 获取或冷恢复会话、动态切换模型与机器人并异步触发运行
    //==========================================================
    const resolved = await routeHelpers.resolveSessionForAppend({
      bus,
      sessionId,
      requestedModel,
      requestedBotId,
      requestedThinkingEffort,
    });
    if (!resolved.ok) {
      await reply.code(resolved.statusCode).send({ ok: false, error: resolved.error });
      return;
    }

    const session = resolved.session;                                          // 已就绪的目标会话实例
    if (body.executionMode === 'auto' || body.executionMode === 'approve') {
      session.写入扩展数据({ key: 'executionMode', value: body.executionMode });
    }
    session.appendMessage({ content: messageText });
    // 异步触发多轮推理主循环（异常由 Session.run 收敛至 failed，兜底 catch 防未处理拒绝）。
    void session.run().catch((/** 异步推进会话异常对象 @type {unknown} */ runErr) => {
      const errMsg = recordUtils.getErrorMessage(runErr);
      console.error(`[ch_web_api] 追加会话消息运行异常（${session.row.id}）：${errMsg}`);
    });

    await reply.code(202).send({
      ok: true,
      sessionId: session.row.id,
      state: 'running',
      model: session.row.model,
      botId: session.row.currentBotId,
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') }),
    });
  });
}
