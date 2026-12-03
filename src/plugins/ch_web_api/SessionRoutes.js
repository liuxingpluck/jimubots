// @ts-check
/**
 * 积木 AI HTTP 渠道会话与对话路由注册模块（归属 ch_web_api 插件目录）：
 * 提供机器人统一连续聊天流（/api/bots/:botId/messages）、会话列表、详情、消息流、SSE 推流、停止及对话提交接口。
 */
import * as fs from 'node:fs/promises';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as chatHelpers from './ChatHelpers.js';
import * as chatSubmit from './ChatSubmit.js';

/** 会话编号合法性校验正则（与总线双轨日志过滤规则对齐）。 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/u;

/** 单会话日志接口最大读取尾部字节数（512KB，防止超大日志导致 OOM）。 */
const MAX_SESSION_LOG_BYTES = 512 * 1024;

/** 分叉来源 20 位会话编号严格校验正则。 */
const FORK_SESSION_ID_RE = /^\d{20}$/u;

/** 默认返回机器人连续聊天消息条数上限。 */
const DEFAULT_BOT_MESSAGES_LIMIT = 200;

/**
 * 仅读取日志文件尾部指定字节窗口并按行切分，防止超大日志文件占满内存。
 * 建议英文：readLogFileTailLines
 * @param {{ readonly filePath: string, readonly maxBytes: number }} input 文件路径与最大字节上限。
 * @returns {Promise<string[]>} 尾部完整日志行数组。
 */
async function 读取日志文件尾部(input) {
  const handle = await fs.open(input.filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size <= 0) return [];

    const readBytes = Math.min(stat.size, input.maxBytes);
    const offset = stat.size - readBytes;
    const buffer = Buffer.allocUnsafe(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes) {
      const chunk = await handle.read(buffer, totalRead, readBytes - totalRead, offset + totalRead);
      if (chunk.bytesRead <= 0) {
        break;
      }
      totalRead += chunk.bytesRead;
    }
    let rawText = buffer.subarray(0, totalRead).toString('utf8');
    // 从文件中间截断时丢弃首段残缺行，避免半个多字节字符或残行污染解析结果。
    if (offset > 0) {
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) {
        rawText = rawText.slice(firstNewline + 1);
      }
    }
    const splitLines = rawText.split(/\r?\n/u);
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === '') {
      splitLines.pop();
    }
    return splitLines;
  } finally {
    await handle.close();
  }
}

/**
 * 从未知请求体安全读取字符串字段（非字符串或空白返回 undefined）。
 * @param {{ readonly body: Record<string, unknown>, readonly key: string }} input 请求体对象与字段键名。
 * @returns {string | undefined} 非空字符串或 undefined。
 */
function readOptionalString(input) {
  const value = input.body[input.key];
  if (typeof value === 'string' && value.trim().length > 0) return value;

  return undefined;
}

/**
 * 从请求体兼容读取机器人标识（优先 botId，回落 bot 字段）。
 * @param {Record<string, unknown>} body 请求体字典。
 * @returns {string | undefined} 机器人 ID 或 undefined。
 */
function readOptionalBotId(body) {
  const direct = readOptionalString({ body, key: 'botId' });
  if (direct !== undefined) return direct;

  return readOptionalString({ body, key: 'bot' });
}

/**
 * 构建内存会话兜底快照响应对象（用于刚创建尚未完成首次落库时的瞬间读取）。
 * @param {import('../../Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {Record<string, unknown>} 兼容前端 StoredSessionRecord 的字典。
 */
function buildMemorySessionSnapshot(memSession) {
  let botId = 'default';
  const rawBotId = memSession.读取扩展数据('botId');
  if (typeof rawBotId === 'string' && rawBotId.length > 0) {
    botId = rawBotId;
  }
  let botName = '助手';
  const rawBotName = memSession.读取扩展数据('botName');
  if (typeof rawBotName === 'string' && rawBotName.length > 0) {
    botName = rawBotName;
  }
  let workspace = 'default';
  const rawWorkspace = memSession.读取扩展数据('workspace');
  if (typeof rawWorkspace === 'string' && rawWorkspace.length > 0) {
    workspace = rawWorkspace;
  }
  let channel = 'http';
  const rawChannel = memSession.读取扩展数据('channel');
  if (typeof rawChannel === 'string' && rawChannel.length > 0) {
    channel = rawChannel;
  }
  const nowMs = Date.now();
  return {
    id: memSession.row.id,
    botId,
    botName,
    originBotId: memSession.row.originBotId,
    currentBotId: memSession.row.currentBotId,
    handledBotIds: memSession.row.handledBotIds,
    workspace,
    kind: memSession.row.kind,
    channel,
    model: memSession.row.model,
    state: memSession.row.state,
    steps: memSession.row.steps,
    reply: memSession.row.reply,
    transcript: memSession.messages,
    meta: memSession.row.meta,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

/**
 * 把内存中活跃 running 会话的最新 state/steps/model 合并进机器人聊天消息列表。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly messages: readonly import('../../Types.ts').BotChatMessage[],
 * }} input 总线与持久化消息列表。
 * @returns {import('../../Types.ts').BotChatMessage[]} 合并运行态后的聊天消息列表。
 */
function mergeLiveSessionStateIntoBotMessages(input) {
  /** @type {Map<string, import('../../Types.ts').SessionInstance | undefined>} */
  const memById = new Map();
  /** @type {import('../../Types.ts').BotChatMessage[]} */
  const out = [];

  for (const msg of input.messages) {
    let sessionState = msg.sessionState;
    let sessionSteps = msg.sessionSteps;
    let sessionModel = msg.sessionModel;

    if (msg.sessionId.length > 0) {
      if (!memById.has(msg.sessionId)) {
        const memSession = input.bus.callFn({
          from: 'ch_web_api',
          plugin: 'sessions',
          fn: 'get',
          args: [msg.sessionId],
          reason: '合并内存中活跃并发会话状态至机器人连续聊天流',
        });
        memById.set(msg.sessionId, memSession);
      }
      const liveMem = memById.get(msg.sessionId);
      if (liveMem !== undefined && (liveMem.row.state === 'running' || sessionState === undefined)) {
        sessionState = liveMem.row.state;
        sessionSteps = liveMem.row.steps;
        sessionModel = liveMem.row.model;
      }
    }

    out.push({
      ...msg,
      sessionState,
      sessionSteps,
      sessionModel,
    });
  }
  return out;
}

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
    const before = readOptionalString({ body: queryObj, key: 'before' });

    const storedMessages = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'listBotMessages',
      args: [{ botId, limit, before }],
      reason: '按时间升序查询机器人统一连续聊天消息流',
    });
    const messages = mergeLiveSessionStateIntoBotMessages({ bus, messages: storedMessages });
    await reply.code(200).send({ ok: true, botId, count: messages.length, messages });
  });

  app.get('/api/sessions', async (req) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);
    const botId = readOptionalString({ body: queryObj, key: 'botId' });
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
      await reply.code(200).send({ ok: true, session: buildMemorySessionSnapshot(memSession) });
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
        lines = await 读取日志文件尾部({ filePath: logPath, maxBytes: MAX_SESSION_LOG_BYTES });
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

  app.post('/api/chat', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const messageText = recordUtils.readStringField({ record: body, keys: ['message', 'text'] });
    if (messageText.length === 0) {
      await reply.code(400).send({ ok: false, error: 'message 不能为空' });
      return;
    }

    const outcome = await chatSubmit.提交连发对话({
      bus,
      text: messageText,
      botId: readOptionalBotId(body),
      model: readOptionalString({ body, key: 'model' }),
    });
    // 批次内非尾条只回「已并入」回执，不等待模型，避免前端挂起或同一回复重复渲染。
    if (!chatSubmit.是否批次尾条({ outcome })) {
      await reply.code(200).send(chatSubmit.构造已并入回执({ outcome }));
      return;
    }
    const finalRow = await outcome.turn.runResult;
    await reply.code(200).send({
      ok: finalRow.state === 'done',
      sessionId: finalRow.id,
      state: finalRow.state,
      reply: finalRow.reply,
      logFile: `logs/sessions/${finalRow.id}.log`,
      merged: false,
      mergedCount: outcome.count,
    });
  });

  app.post('/api/message', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const outcome = await chatSubmit.提交连发对话({
      bus,
      text: messageText,
      botId: readOptionalBotId(body),
      model: readOptionalString({ body, key: 'model' }),
    });
    if (!chatSubmit.是否批次尾条({ outcome })) {
      await reply.code(200).send(chatSubmit.构造已并入回执({ outcome }));
      return;
    }
    const finalRow = await outcome.turn.runResult;
    let botLabel = '助手';
    const rawBotName = outcome.turn.session.读取扩展数据('botName');
    if (typeof rawBotName === 'string' && rawBotName.length > 0) {
      botLabel = rawBotName;
    }
    await reply.code(200).send({
      ok: finalRow.state === 'done',
      messageId: recordUtils.generateId20(),
      sessionId: finalRow.id,
      bot: botLabel,
      reply: finalRow.reply,
      status: finalRow.state,
      steps: finalRow.steps,
      toolRecords: [],
      logFile: `logs/sessions/${finalRow.id}.log`,
      merged: false,
      mergedCount: outcome.count,
    });
  });

  app.post('/api/message/async', async (req, reply) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const messageText = recordUtils.readStringField({ record: body, keys: ['text', 'message'] });
    if (messageText.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const rawForkId = readOptionalString({ body, key: 'forkFromSessionId' });
    /** @type {string | undefined} */
    let cleanForkId;
    if (rawForkId !== undefined) {
      const trimmedForkId = rawForkId.trim();
      if (!FORK_SESSION_ID_RE.test(trimmedForkId)) {
        await reply.code(400).send({ ok: false, error: '无效的 forkFromSessionId，必须为 20 位数字' });
        return;
      }
      cleanForkId = trimmedForkId;
    }

    /** @type {import('../../Types.ts').MergeOutcome} */
    let outcome;
    try {
      outcome = await chatSubmit.提交连发对话({
        bus,
        text: messageText,
        forkFromSessionId: cleanForkId,
        botId: readOptionalBotId(body),
        model: readOptionalString({ body, key: 'model' }),
      });
    } catch (err) {
      let errStatus = 400;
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
    if (!chatSubmit.是否批次尾条({ outcome })) {
      await reply.code(202).send(chatSubmit.构造已并入回执({ outcome }));
      return;
    }
    const session = outcome.turn.session;
    const rawStoredFork = session.读取扩展数据('forkFromSessionId');
    /** @type {string | undefined} */
    let forkFromSessionId;
    if (typeof rawStoredFork === 'string' && rawStoredFork.length > 0) {
      forkFromSessionId = rawStoredFork;
    }
    await reply.code(202).send({
      ok: true,
      accepted: true,
      sessionId: session.row.id,
      botId: session.读取扩展数据('botId'),
      botName: session.读取扩展数据('botName'),
      model: session.row.model,
      forkFromSessionId,
      status: 'running',
      messageId: recordUtils.generateId20(),
      merged: false,
      mergedCount: outcome.count,
    });
  });
}
