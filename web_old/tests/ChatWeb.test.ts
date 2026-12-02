/**
 * JimuBots v0.8 主聊天与控制台前端自动化端到端测试：
 * 覆盖 Bun.build 静态产物生成、0 外部 CDN 校验、Fastify 5 静态资源托管、
 * 以及 /api/health、/api/bots、/api/message、/api/sessions/:id、/api/settings(/reload)、/api/programs 完整契约。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as test from 'node:test';
import * as fastifyMod from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as apiMod from '../Api.ts';
import * as buildMod from '../Build_Web.ts';
import * as consoleCaps from '../ConsoleCapabilities.ts';
import * as guideMod from '../GuideData.ts';
import * as nativeShellMod from '../NativeShell.ts';
import * as themeMod from '../Theme.ts';
import type * as types from '../Types.ts';
import * as deployPortableMod from '../../scripts/Deploy_Portable.ts';

/** 静态文件扩展名到 MIME 类型映射表。 */
const STATIC_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** 模拟本地会话存储记录（含持久化轨迹、分叉溯源字段与扩展 meta）。 */
interface MockSessionEntry {
  id: string;                              /** 会话主键 ID */
  botId: string;                           /** 机器人 ID */
  botName: string;                         /** 机器人名称 */
  workspace: string;                       /** 绑定工作区 */
  model: string;                           /** 使用模型标识 */
  state: types.SessionState;               /** 当前状态 */
  steps: number;                           /** 推理步数 */
  reply: string;                           /** 最新回复 */
  transcript: types.SessionMessage[];      /** 完整消息轨迹 */
  meta: Record<string, unknown>;           /** 插件扩展元数据 */
  kind: types.BotSessionKind;              /** 会话类型 */
  originSessionId: string;                 /** 最初源会话 ID */
  forkFromNodeId: string;                  /** 分叉来源节点 ID */
  taskId: string;                          /** 关联任务 ID */
  maxThinkingEffort: types.ThinkingEffort; /** 思考强度上限 */
  createdAt: number;                       /** 创建时间 */
  updatedAt: number;                       /** 更新时间 */
}

/** 模拟延迟异步轨迹事件条目（用于验证 SSE 实时增量推流与 ?afterSeq= 续传）。 */
interface MockAsyncTraceRecord {
  readonly seq: number;                       /** 全局单调递增事件序号 */
  readonly sessionId: string;                 /** 关联会话 ID */
  readonly eventName: string;                 /** 事件名称 */
  readonly kind: string;                      /** 事件分类 */
  readonly source: string;                    /** 来源标识 */
  readonly facts: Record<string, unknown>;    /** 脱敏运行变量 */
  readonly changedKeys: readonly string[];    /** 关键变化变量键 */
  readonly blobHash: string | null;           /** 关联快照哈希 */
  readonly createdAt: number;                 /** 创建时间 */
}

/**
 * 解析指定静态产物目录内的安全文件路径（禁止 .. 穿越）。
 * @param distRoot 隔离静态产物根目录。
 * @param rawRelPath 请求相对路径。
 * @returns 核验后的绝对磁盘路径或 undefined。
 */
function resolveSafeDistFile(distRoot: string, rawRelPath: string): string | undefined {
  const cleanPath = rawRelPath.replace(/^\/+/u, '');
  const segments = cleanPath.split(/[\\/]/u);
  if (segments.includes('..') || cleanPath.length === 0) return undefined;

  const candidatePath = path.resolve(distRoot, cleanPath);
  const rootPrefix = `${distRoot}${path.sep}`;
  if (candidatePath !== distRoot && !candidatePath.startsWith(rootPrefix)) return undefined;
  if (!fs.existsSync(candidatePath) || fs.statSync(candidatePath).isDirectory()) return undefined;

  return candidatePath;
}

/**
 * 读取并返回静态产物目录中的文件内容。
 * @param distRoot 隔离静态产物根目录。
 * @param relPath 相对路径。
 * @param reply Fastify 响应对象。
 * @returns Fastify 响应结果。
 */
function replyDistFile(distRoot: string, relPath: string, reply: FastifyReply): FastifyReply {
  const safePath = resolveSafeDistFile(distRoot, relPath);
  if (safePath === undefined) return reply.code(404).send({ ok: false, error: 'static_not_found' });

  const extName = path.extname(safePath).toLowerCase();
  const mimeType = STATIC_MIME_MAP[extName] ?? 'application/octet-stream';
  const fileBuffer = fs.readFileSync(safePath);
  return reply.type(mimeType).send(fileBuffer);
}

/**
 * 校验请求鉴权（模拟 SEC-01：若携带 x-mock-remote 头则强制核验 Bearer Token）。
 * @param request Fastify 请求对象。
 * @param expectedToken 服务端配置令牌。
 * @returns 是否通过鉴权。
 */
function isMockAuthorized(request: FastifyRequest, expectedToken: string): boolean {
  const simulatedRemote = request.headers['x-mock-remote'];
  if (simulatedRemote !== '1') return true;

  const authHeader = request.headers.authorization ?? '';
  return authHeader === `Bearer ${expectedToken}`;
}

/**
 * 构建用于前端联调测试的 Fastify 5 临时服务（托管隔离构建产物 + 全套 /api/* 接口）。
 * @param expectedToken 远端鉴权测试令牌。
 * @param distRoot 隔离静态产物根目录。
 * @returns 已监听在 127.0.0.1:0 的 Fastify 实例与实际地址。
 */
async function startMockChatServer(
  expectedToken: string,
  distRoot: string,
): Promise<{
  readonly fastifyApp: FastifyInstance;    /** 底层 Fastify 实例 */
  readonly baseUrl: string;                /** 实际监听根地址 */
}> {
  const fastifyApp = fastifyMod.fastify({ logger: false, trustProxy: false });
  const dynamicBots: types.BotProfile[] = [
    {
      id: 'architect',
      name: '智多星',
      model: 'magpie/workbuddy/deepseek-v4.1-flash',
      workspace: 'default',
    },
    {
      id: 'echo',
      name: '回声试验机',
      model: 'mock/echo',
      workspace: 'sandbox',
    },
  ];
  const sessionStore = new Map<string, MockSessionEntry>();
  const traceStore = new Map<string, MockAsyncTraceRecord[]>();
  const activeSseCleanupSet = new Set<() => void>();
  const taskStore = new Map<string, types.TaskRecord>();
  const nowSeed = Date.now();
  taskStore.set('task_pinned_hanxin', {
    id: 'task_pinned_hanxin',
    title: '🎯 韩信 · v0.8 研发总控',
    description: '老板常驻研发总控卡',
    status: 'doing',
    priority: 0,
    executor: 'bot',
    patrol: 'watch',
    owner: '韩信',
    workspace: 'default',
    sessionId: null,
    originSessionId: null,
    lockTags: [],
    tags: ['常驻入口', '韩信'],
    dueAt: null,
    remindAt: null,
    humanOnly: false,
    pinnedEntry: true,
    targetAgent: 'hanxin',
    links: [{ label: 'v0.8 架构图谱', url: './arch/', kind: 'arch' }],
    resultSummary: '',
    meta: { replies: [] },
    createdAt: nowSeed,
    updatedAt: nowSeed,
    completedAt: null,
  });
  let globalTraceSeq = 0;
  let reloadCount = 0;

  fastifyApp.addHook('preClose', () => {
    for (const cleanupFn of [...activeSseCleanupSet]) {
      cleanupFn();
    }
    activeSseCleanupSet.clear();
  });

  fastifyApp.get('/', async (_req, reply) => {
    return replyDistFile(distRoot, 'index.html', reply);
  });
  fastifyApp.get('/index.html', async (_req, reply) => {
    return replyDistFile(distRoot, 'index.html', reply);
  });
  fastifyApp.get('/assets/*', async (req, reply) => {
    const reqPath = req.url.split('?')[0] ?? '';
    return replyDistFile(distRoot, reqPath, reply);
  });
  fastifyApp.get('/workbench/', async (_req, reply) => {
    return replyDistFile(distRoot, 'index.html', reply);
  });
  fastifyApp.get('/workbench/assets/*', async (req, reply) => {
    const reqPath = (req.url.split('?')[0] ?? '').replace(/^\/workbench\//u, '');
    return replyDistFile(distRoot, reqPath, reply);
  });

  fastifyApp.get('/api/health', async () => {
    return {
      ok: true,
      project: 'jimubots',
      engine: 'fastify',
      sourceDir: 'src',
      dataDirName: 'jimubotsData',
      port: 30186,
      version: '0.8.001',
    };
  });

  fastifyApp.get('/api/bots', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    return { ok: true, bots: dynamicBots };
  });

  fastifyApp.post('/api/message', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const body = (req.body ?? {}) as Partial<types.SendMessagePayload>;
    const cleanText = (body.text ?? '').trim();
    if (cleanText.length === 0) {
      await reply.code(400).send({ ok: false, error: '缺少非空字段 text' });
      return;
    }

    const matchedBot =
      dynamicBots.find((botEntry) => botEntry.id === body.bot || botEntry.name === body.bot) ?? dynamicBots[0];
    if (matchedBot === undefined) {
      await reply.code(400).send({ ok: false, error: '未配置机器人' });
      return;
    }

    const sessionId = body.sessionId ?? `ses_${String(sessionStore.size + 1001)}`;
    const nowTs = Date.now();
    const callId = `call_${String(nowTs)}`;
    const toolRecords: types.ToolExecutionRecord[] = [
      {
        callId,
        name: 'echo_upper',
        arguments: { text: cleanText },
        output: `UPPER:${cleanText.toUpperCase()}`,
        isError: false,
      },
    ];
    const finalReply = [
      `已通过 **${matchedBot.model}** 完成处理：`,
      '',
      '| 字段 | 值 |',
      '| --- | --- |',
      `| 输入 | \`${cleanText}\` |`,
      '| 状态 | ✅ done |',
    ].join('\n');

    let sessionItem = sessionStore.get(sessionId);
    if (sessionItem === undefined) {
      sessionItem = {
        id: sessionId,
        botId: matchedBot.id,
        botName: matchedBot.name,
        workspace: matchedBot.workspace,
        model: matchedBot.model,
        state: 'done',
        steps: 0,
        reply: '',
        transcript: [],
        meta: { pluginTag: 'context-fit', traceVersion: 2 },
        kind: body.kind ?? 'front',
        originSessionId: '',
        forkFromNodeId: '',
        taskId: body.taskId ?? '',
        maxThinkingEffort: 'medium',
        createdAt: nowTs,
        updatedAt: nowTs,
      };
      sessionStore.set(sessionId, sessionItem);
    }

    sessionItem.steps += 2;
    sessionItem.reply = finalReply;
    sessionItem.updatedAt = nowTs;
    sessionItem.transcript.push(
      { role: 'user', text: cleanText, timestamp: nowTs },
      {
        role: 'assistant',
        text: '正在调用本地工具核验输入',
        toolCalls: [{ id: callId, name: 'echo_upper', arguments: { text: cleanText } }],
        timestamp: nowTs + 1,
      },
      {
        role: 'toolResult',
        text: `UPPER:${cleanText.toUpperCase()}`,
        toolCallId: callId,
        isError: false,
        timestamp: nowTs + 2,
      },
      { role: 'assistant', text: finalReply, toolCalls: [], timestamp: nowTs + 3 },
    );

    const responseBody: types.SendMessageResponse = {
      ok: true,
      messageId: `msg_${String(nowTs)}`,
      sessionId,
      turnNodeId: `node_${String(nowTs)}`,
      bot: matchedBot.name,
      reply: finalReply,
      status: 'done',
      steps: sessionItem.steps,
      toolRecords,
    };
    return responseBody;
  });

  fastifyApp.post('/api/message/async', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const body = (req.body ?? {}) as Partial<types.SendMessagePayload>;
    const cleanText = (body.text ?? '').trim();
    if (cleanText.length === 0) {
      await reply.code(400).send({ ok: false, error: '缺少非空字段 text' });
      return;
    }

    const matchedBot =
      dynamicBots.find((botEntry) => botEntry.id === body.bot || botEntry.name === body.bot) ?? dynamicBots[0];
    if (matchedBot === undefined) {
      await reply.code(400).send({ ok: false, error: '未配置机器人' });
      return;
    }

    const sessionId = body.sessionId ?? `ses_async_${String(sessionStore.size + 2001)}`;
    const nowTs = Date.now();
    let sessionItem = sessionStore.get(sessionId);
    if (sessionItem === undefined) {
      sessionItem = {
        id: sessionId,
        botId: matchedBot.id,
        botName: matchedBot.name,
        workspace: matchedBot.workspace,
        model: matchedBot.model,
        state: 'running',
        steps: 0,
        reply: '',
        transcript: [],
        meta: { pluginTag: 'context-fit', traceVersion: 2 },
        kind: body.kind ?? 'front',
        originSessionId: '',
        forkFromNodeId: '',
        taskId: body.taskId ?? '',
        maxThinkingEffort: 'medium',
        createdAt: nowTs,
        updatedAt: nowTs,
      };
      sessionStore.set(sessionId, sessionItem);
    }
    sessionItem.state = 'running';
    sessionItem.updatedAt = nowTs;

    const currentTraces = traceStore.get(sessionId) ?? [];
    traceStore.set(sessionId, currentTraces);

    const pushTrace = (eventName: string, facts: Record<string, unknown>, changedKeys: string[]): number => {
      globalTraceSeq += 1;
      const nextSeq = globalTraceSeq;
      currentTraces.push({
        seq: nextSeq,
        sessionId,
        eventName,
        kind: 'dispatch',
        source: 'mock-async-runner',
        facts,
        changedKeys,
        blobHash: null,
        createdAt: Date.now(),
      });
      return nextSeq;
    };

    //M 模拟真实后台两阶段执行：25ms 后产生 trace，65ms 后完成并落库。
    setTimeout(() => {
      pushTrace('session/before-model', { step: 1, model: matchedBot.model }, ['step']);
      pushTrace('session/before-tool', { toolName: 'echo_upper', step: 1 }, ['toolName']);
      sessionItem.steps += 1;
      sessionItem.updatedAt = Date.now();
    }, 25);

    setTimeout(() => {
      const doneAt = Date.now();
      const asyncReply = `SSE 异步完成：${cleanText.toUpperCase()}`;
      const callId = `async_call_${String(doneAt)}`;
      pushTrace('session/after-tool', { toolName: 'echo_upper', isError: false }, ['isError']);
      sessionItem.steps += 1;
      sessionItem.state = 'done';
      sessionItem.reply = asyncReply;
      sessionItem.updatedAt = doneAt;
      sessionItem.transcript.push(
        { role: 'user', text: cleanText, timestamp: nowTs },
        {
          role: 'assistant',
          text: '正在执行异步工具调用',
          toolCalls: [{ id: callId, name: 'echo_upper', arguments: { text: cleanText } }],
          timestamp: nowTs + 10,
        },
        {
          role: 'toolResult',
          text: `UPPER:${cleanText.toUpperCase()}`,
          toolCallId: callId,
          isError: false,
          timestamp: nowTs + 20,
        },
        { role: 'assistant', text: asyncReply, toolCalls: [], timestamp: doneAt },
      );
      pushTrace('session/change', { state: 'done', steps: sessionItem.steps }, ['state', 'steps']);
    }, 65);

    await reply.code(202).send({
      ok: true,
      accepted: true,
      sessionId,
      botId: matchedBot.id,
      botName: matchedBot.name,
      status: 'running',
    });
  });

  fastifyApp.get<{ Params: { id: string } }>('/api/sessions/:id/events', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }

    const sessionId = req.params.id;
    const found = sessionStore.get(sessionId);
    if (found === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }

    const queryObj = (req.query ?? {}) as { readonly afterSeq?: string };
    let afterSeq = 0;
    if (typeof queryObj.afterSeq === 'string' && /^\d+$/u.test(queryObj.afterSeq)) {
      afterSeq = Number(queryObj.afterSeq);
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(': stream-open\n\n');

    let lastSentSeq = afterSeq;
    let closed = false;
    const drainNewTraces = (): void => {
      if (closed) return;

      const list = traceStore.get(sessionId) ?? [];
      for (const item of list) {
        if (item.seq <= lastSentSeq) {
          continue;
        }
        lastSentSeq = item.seq;
        reply.raw.write(`id: ${String(item.seq)}\nevent: trace\ndata: ${JSON.stringify(item)}\n\n`);
      }
    };

    reply.raw.write(
      `event: session\ndata: ${JSON.stringify({
        sessionId,
        state: found.state,
        status: found.state,
        botId: found.botId,
        botName: found.botName,
        steps: found.steps,
        reply: found.reply,
        model: found.model,
        kind: found.kind,
        updatedAt: found.updatedAt,
      })}\n\n`,
    );
    drainNewTraces();

    const finishStream = (): void => {
      if (closed) return;

      drainNewTraces();
      reply.raw.write(
        `event: session\ndata: ${JSON.stringify({
          sessionId,
          state: found.state,
          status: found.state,
          botId: found.botId,
          botName: found.botName,
          steps: found.steps,
          reply: found.reply,
          model: found.model,
          kind: found.kind,
          updatedAt: found.updatedAt,
        })}\n\n`,
      );
      reply.raw.write(
        `event: done\ndata: ${JSON.stringify({
          ok: found.state === 'done',
          sessionId,
          state: found.state,
          status: found.state,
          botId: found.botId,
          botName: found.botName,
          steps: found.steps,
          reply: found.reply,
          updatedAt: found.updatedAt,
        })}\n\n`,
      );
      closed = true;
      reply.raw.end();
    };

    if (found.state !== 'running') {
      finishStream();
      return;
    }

    reply.raw.write(': ping\n\n');
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    /** 清理轮询定时器并干净关闭模拟 SSE 响应流。 */
    const cleanupSse = (): void => {
      if (closed) return;

      closed = true;
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      activeSseCleanupSet.delete(cleanupSse);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        try {
          reply.raw.end();
        } catch {
          //G 忽略断开套接字时的关闭异常。
        }
      }
    };

    activeSseCleanupSet.add(cleanupSse);
    pollTimer = setInterval(() => {
      if (closed) return;

      drainNewTraces();
      if (found.state !== 'running') {
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        activeSseCleanupSet.delete(cleanupSse);
        finishStream();
      }
    }, 15);
    req.raw.on('close', cleanupSse);
    reply.raw.on('close', cleanupSse);
  });

  //M 预置一条后台分叉会话用于验证 originSessionId / forkFromNodeId / kind 字段透传。
  sessionStore.set('ses_forked_demo', {
    id: 'ses_forked_demo',
    botId: 'architect',
    botName: '智多星',
    workspace: 'default',
    model: 'magpie/workbuddy/deepseek-v4.1-flash',
    state: 'done',
    steps: 1,
    reply: '分叉后台任务已完成分析',
    transcript: [
      { role: 'user', text: '继承的源会话问题', timestamp: Date.now() - 5000 },
      { role: 'assistant', text: '分叉后台任务已完成分析', toolCalls: [], timestamp: Date.now() - 1000 },
    ],
    meta: { brief: '聚焦排查 SSE 断线重连' },
    kind: 'background',
    originSessionId: 'ses_origin_root',
    forkFromNodeId: 'node_anchor_01',
    taskId: 'task_sse_08',
    maxThinkingEffort: 'high',
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 1000,
  });

  fastifyApp.get('/api/sessions', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const sessions = [...sessionStore.values()].map((entry) => ({
      id: entry.id,
      botId: entry.botId,
      botName: entry.botName,
      workspace: entry.workspace,
      kind: entry.kind,
      state: entry.state,
      steps: entry.steps,
      reply: entry.reply,
      updatedAt: entry.updatedAt,
      createdAt: entry.createdAt,
      taskId: entry.taskId,
    }));
    return { ok: true, sessions };
  });

  fastifyApp.post<{ Params: { id: string } }>('/api/sessions/:id/stop', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const found = sessionStore.get(req.params.id);
    if (found === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    const wasRunning = found.state === 'running';
    found.state = 'stopped';
    found.updatedAt = Date.now();
    return { ok: true, sessionId: found.id, stopped: wasRunning, state: found.state };
  });

  fastifyApp.get('/api/tasks/export', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const exportedTasks = [...taskStore.values()];
    return {
      ok: true,
      exportedAt: Date.now(),
      version: '0.8.002',
      count: exportedTasks.length,
      tasks: exportedTasks,
    };
  });

  fastifyApp.post<{ Params: { id: string } }>('/api/tasks/:id/replies', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const existingTask = taskStore.get(req.params.id);
    if (existingTask === undefined) {
      await reply.code(404).send({ ok: false, error: 'task_not_found' });
      return;
    }
    const reqBody = (req.body ?? {}) as {
      readonly author?: string;
      readonly role?: types.TaskReplyRole;
      readonly content?: string;
    };
    const nextReply: types.TaskReplyEntry = {
      id: `rep_${String(Date.now())}`,
      author: reqBody.author ?? '老板',
      role: reqBody.role ?? 'boss',
      content: reqBody.content ?? '',
      createdAt: Date.now(),
    };
    const prevReplies = apiMod.parseTaskReplies(existingTask.meta);
    const updatedTask: types.TaskRecord = {
      ...existingTask,
      meta: { ...existingTask.meta, replies: [...prevReplies, nextReply] },
      updatedAt: Date.now(),
    };
    taskStore.set(updatedTask.id, updatedTask);
    return { ok: true, task: updatedTask, reply: nextReply };
  });

  fastifyApp.get<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    if (!isMockAuthorized(req, expectedToken)) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未通过身份核验' });
      return;
    }
    const found = sessionStore.get(req.params.id);
    if (found === undefined) {
      await reply.code(404).send({ ok: false, error: 'session_not_found' });
      return;
    }
    return { ok: true, session: found };
  });

  fastifyApp.get('/api/settings', async () => {
    return {
      ok: true,
      settings: {
        server: { host: '127.0.0.1', port: 30186, token: '***' },
        workspaces: { default: 'workspace', sandbox: 'sandbox' },
        providers: {
          magpie: {
            api: 'openai-completions',
            base_url: 'https://api.example.com/v1',
            api_key: '***',
            models: ['workbuddy/deepseek-v4.1-flash'],
          },
        },
        bots: dynamicBots,
        reloadCount,
      },
    };
  });

  fastifyApp.post('/api/settings/reload', async () => {
    reloadCount += 1;
    if (!dynamicBots.some((botEntry) => botEntry.id === 'reloaded-bot')) {
      dynamicBots.push({
        id: 'reloaded-bot',
        name: '热重载新机',
        model: 'mock/echo',
        workspace: 'default',
      });
    }
    return {
      ok: true,
      reloaded: true,
      written: false,
      settings: {
        server: { host: '127.0.0.1', port: 30186, token: '***' },
        bots: dynamicBots,
        reloadCount,
      },
    };
  });

  fastifyApp.get('/api/programs', async () => {
    return {
      ok: true,
      programs: [
        {
          name: 'workbench',
          title: '积木AI工作台（清单版）',
          enabled: true,
          status: 'running',
          pid: 12345,
          url: 'http://127.0.0.1:30184/',
          healthUrl: 'http://127.0.0.1:30184/api/workbench/health',
          windowMode: 'detachable',
          autoStart: true,
          killOnExit: true,
          startedAt: Date.now(),
          lastError: '',
          restartCount: 0,
        },
      ],
    };
  });

  const mockUsersMap = new Map<
    string,
    {
      id: string;                            /** 用户 ID */
      username: string;                      /** 用户名 */
      displayName: string;                   /** 显示名 */
      role: types.AuthAccountRole;           /** 角色 */
      status: types.AuthAccountStatus;       /** 状态 */
      allowedWorkspaces: readonly string[];  /** 工作区白名单 */
      password: string;                      /** 模拟密码 */
      createdAt: number;                     /** 创建时间戳 */
      updatedAt: number;                     /** 更新时间戳 */
    }
  >();
  mockUsersMap.set('usr_admin_one', {
    id: 'usr_admin_one',
    username: 'admin_one',
    displayName: 'Admin One',
    role: 'boss_admin',
    status: 'active',
    allowedWorkspaces: [],
    password: 'secret-password-123',
    createdAt: nowSeed,
    updatedAt: nowSeed,
  });
  const issuedSessionTokens = new Map<string, string>();
  const mockPreferencesMap = new Map<string, Record<string, unknown>>();
  let failedLoginAttempts = 0;

  /** 将内部模拟用户脱敏为 AuthUserProfile。 */
  const toPublicUserProfile = (entry: {
    readonly id: string;
    readonly username: string;
    readonly displayName: string;
    readonly role: types.AuthAccountRole;
    readonly status: types.AuthAccountStatus;
    readonly allowedWorkspaces: readonly string[];
    readonly createdAt: number;
    readonly updatedAt: number;
  }): types.AuthUserProfile => ({
    id: entry.id,
    username: entry.username,
    displayName: entry.displayName,
    role: entry.role,
    status: entry.status,
    allowedWorkspaces: entry.allowedWorkspaces,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  });

  /** 从请求头解析当前认证用户（支持签发的会话令牌与静态 expectedToken）。 */
  const resolveMockAuthUser = (request: FastifyRequest): types.AuthUserProfile | undefined => {
    const authHeader = request.headers.authorization ?? '';
    if (!authHeader.startsWith('Bearer ')) return undefined;

    const bearerToken = authHeader.slice('Bearer '.length).trim();
    const mappedUserId = issuedSessionTokens.get(bearerToken);
    if (mappedUserId !== undefined) {
      const matched = mockUsersMap.get(mappedUserId);
      if (matched !== undefined && matched.status === 'active') return toPublicUserProfile(matched);
    }
    if (bearerToken === expectedToken) {
      const adminEntry = mockUsersMap.get('usr_admin_one');
      if (adminEntry !== undefined) return toPublicUserProfile(adminEntry);
    }
    return undefined;
  };

  fastifyApp.post('/api/auth/login', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<types.LoginWithPasswordParams>;
    const cleanUser = (body.username ?? '').trim();
    const cleanPwd = body.password ?? '';
    const matched = [...mockUsersMap.values()].find((entry) => entry.username === cleanUser);
    if (matched === undefined || matched.password !== cleanPwd || matched.status === 'disabled') {
      failedLoginAttempts += 1;
      if (failedLoginAttempts >= 5) {
        await reply.code(429).send({
          ok: false,
          code: 'RATE_LIMITED',
          error: '登录失败次数过多，请稍后再试',
          retryAfterSec: 60,
        });
        return;
      }
      await reply.code(401).send({ ok: false, code: 'INVALID_CREDENTIALS', error: '用户名或密码错误' });
      return;
    }

    failedLoginAttempts = 0;
    const issuedToken = `jb_sess_${matched.username}_${String(Date.now())}`;
    issuedSessionTokens.set(issuedToken, matched.id);
    return {
      ok: true,
      token: issuedToken,
      expiresAt: Date.now() + 86_400_000,
      user: toPublicUserProfile(matched),
    };
  });

  fastifyApp.post('/api/auth/logout', async (req) => {
    const authHeader = req.headers.authorization ?? '';
    if (authHeader.startsWith('Bearer ')) {
      issuedSessionTokens.delete(authHeader.slice('Bearer '.length).trim());
    }
    return { ok: true };
  });

  fastifyApp.get('/api/auth/me', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未登录或会话已失效' });
      return;
    }
    return {
      ok: true,
      authenticated: true,
      role: resolvedUser.role,
      isLocal: false,
      user: resolvedUser,
    };
  });

  fastifyApp.post('/api/auth/change-password', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未登录' });
      return;
    }
    const stored = mockUsersMap.get(resolvedUser.id);
    const body = (req.body ?? {}) as Partial<types.ChangePasswordParams>;
    if (stored === undefined || stored.password !== body.oldPassword) {
      await reply.code(400).send({ ok: false, code: 'INVALID_OLD_PASSWORD', error: '旧密码不正确' });
      return;
    }
    if (typeof body.newPassword !== 'string' || body.newPassword.length < 6) {
      await reply.code(400).send({ ok: false, code: 'WEAK_PASSWORD', error: '新密码至少 6 位' });
      return;
    }
    stored.password = body.newPassword;
    stored.updatedAt = Date.now();
    return { ok: true };
  });

  fastifyApp.get('/api/auth/preferences', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未登录' });
      return;
    }
    const existingPrefs = mockPreferencesMap.get(resolvedUser.username) ?? {};
    return {
      ok: true,
      persisted: true,
      username: resolvedUser.username,
      preferences: { ...existingPrefs },
    };
  });

  fastifyApp.patch('/api/auth/preferences', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined) {
      await reply.code(401).send({ ok: false, code: 'SEC-01', error: '未登录' });
      return;
    }
    const body = (req.body ?? {}) as { readonly preferences?: unknown };
    const existingPrefs = mockPreferencesMap.get(resolvedUser.username) ?? {};
    let incomingPatch: Record<string, unknown> = {};
    if (body.preferences !== null && typeof body.preferences === 'object' && !Array.isArray(body.preferences)) {
      incomingPatch = body.preferences as Record<string, unknown>;
    }
    const mergedPrefs: Record<string, unknown> = {
      ...existingPrefs,
      ...incomingPatch,
    };
    mockPreferencesMap.set(resolvedUser.username, mergedPrefs);
    return {
      ok: true,
      persisted: true,
      username: resolvedUser.username,
      preferences: { ...mergedPrefs },
    };
  });

  fastifyApp.get('/api/users', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined || resolvedUser.role !== 'boss_admin') {
      await reply.code(403).send({ ok: false, code: 'FORBIDDEN', error: '仅管理员可查看账号列表' });
      return;
    }
    return { ok: true, users: [...mockUsersMap.values()].map(toPublicUserProfile) };
  });

  fastifyApp.post('/api/users', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined || resolvedUser.role !== 'boss_admin') {
      await reply.code(403).send({ ok: false, code: 'FORBIDDEN', error: '仅管理员可新建账号' });
      return;
    }
    const body = (req.body ?? {}) as Partial<types.CreateManagedUserParams>;
    const cleanUser = (body.username ?? '').trim();
    const cleanPwd = body.password ?? '';
    if (cleanUser.length === 0 || cleanPwd.length < 6) {
      await reply.code(400).send({ ok: false, error: '用户名不能为空且密码至少 6 位' });
      return;
    }
    const newId = `usr_${String(mockUsersMap.size + 1)}`;
    const nowTs = Date.now();
    const createdEntry = {
      id: newId,
      username: cleanUser,
      displayName: body.displayName ?? cleanUser,
      role: body.role ?? 'member',
      status: 'active' as types.AuthAccountStatus,
      allowedWorkspaces: body.allowedWorkspaces ?? [],
      password: cleanPwd,
      createdAt: nowTs,
      updatedAt: nowTs,
    };
    mockUsersMap.set(newId, createdEntry);
    return { ok: true, user: toPublicUserProfile(createdEntry) };
  });

  fastifyApp.patch<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined || resolvedUser.role !== 'boss_admin') {
      await reply.code(403).send({ ok: false, code: 'FORBIDDEN', error: '仅管理员可修改账号' });
      return;
    }
    const target = mockUsersMap.get(req.params.id);
    if (target === undefined) {
      await reply.code(404).send({ ok: false, error: 'user_not_found' });
      return;
    }
    const body = (req.body ?? {}) as Partial<types.UpdateManagedUserParams>;
    if (typeof body.displayName === 'string') {
      target.displayName = body.displayName;
    }
    if (body.role === 'boss_admin' || body.role === 'member' || body.role === 'guest') {
      target.role = body.role;
    }
    if (body.status === 'active' || body.status === 'disabled') {
      target.status = body.status;
    }
    if (typeof body.password === 'string' && body.password.length >= 6) {
      target.password = body.password;
    }
    target.updatedAt = Date.now();
    return { ok: true, user: toPublicUserProfile(target) };
  });

  fastifyApp.delete<{ Params: { id: string } }>('/api/users/:id', async (req, reply) => {
    const resolvedUser = resolveMockAuthUser(req);
    if (resolvedUser === undefined || resolvedUser.role !== 'boss_admin') {
      await reply.code(403).send({ ok: false, code: 'FORBIDDEN', error: '仅管理员可删除账号' });
      return;
    }
    if (!mockUsersMap.has(req.params.id)) {
      await reply.code(404).send({ ok: false, error: 'user_not_found' });
      return;
    }
    mockUsersMap.delete(req.params.id);
    return { ok: true };
  });

  await fastifyApp.listen({ host: '127.0.0.1', port: 0 });
  const addr = fastifyApp.server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('无法获取测试服务监听端口');
  }

  return {
    fastifyApp,
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
  };
}

void test.describe('JimuBots v0.8 主聊天与控制台前端构建与联调测试', () => {
  void test.it('Build_Web.ts 支持隔离输出目录构建（0 外部 CDN、0 根路径泄露、含教程模块）', { timeout: 120_000 }, async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimubots-web-build-'));
    try {
      const buildSummary = await buildMod.buildChatWeb({ outDir: tmpOutDir });
      assert.equal(buildSummary.outDir, path.resolve(tmpOutDir));
      assert.equal(buildSummary.fileCount >= 3, true);

      const htmlPath = path.join(tmpOutDir, 'index.html');
      const assetsDir = path.join(tmpOutDir, 'assets');
      assert.equal(fs.existsSync(htmlPath), true);
      assert.equal(fs.existsSync(assetsDir), true);

      const htmlText = fs.readFileSync(htmlPath, 'utf8');
      assert.equal(htmlText.includes('<div id="root"></div>'), true);
      assert.equal(htmlText.includes('data-theme="dark"'), true);
      assert.equal(htmlText.includes('JimuBots · 智能工作台'), true);
      assert.equal(htmlText.includes('apple-mobile-web-app-capable'), true);
      assert.equal(htmlText.includes('apple-mobile-web-app-status-bar-style'), true);
      assert.equal(htmlText.includes('mobile-web-app-capable'), true);
      assert.equal(htmlText.includes('theme-color'), true);
      assert.equal(/<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//iu.test(htmlText), false);

      const assetFiles = fs.readdirSync(assetsDir);
      const hasJs = assetFiles.some((fileName) => fileName.endsWith('.js'));
      const hasCss = assetFiles.some((fileName) => fileName.endsWith('.css'));
      assert.equal(hasJs, true);
      assert.equal(hasCss, true);

      //G 严格核验全产物无任何 "/api/、"/assets/、"/workbench/ 根路径泄露，零原生 EventSource，且包含教程视图与手机版规则。
      const distFilesToScan = [htmlPath, ...assetFiles.map((fileName) => path.join(assetsDir, fileName))];
      const forbiddenRootRe = /["'`]\/(?:api|assets|workbench)\//u;
      let foundTutorialMarker = false;
      let foundMobileTabBarJs = false;
      let foundMobileCssContract = false;
      for (const artifactPath of distFilesToScan) {
        const content = fs.readFileSync(artifactPath, 'utf8');
        assert.equal(forbiddenRootRe.test(content), false, `检测到根路径泄露：${artifactPath}`);
        if (artifactPath.endsWith('.js')) {
          assert.equal(/\bEventSource\b/u.test(content), false, '严禁使用浏览器原生 EventSource');
          if (content.includes('全景 5 组块') && content.includes('context-delta')) {
            foundTutorialMarker = true;
          }
          if (content.includes('jb-mobile-tabbar') && content.includes('jb-mobile-header')) {
            foundMobileTabBarJs = true;
          }
        }
        if (artifactPath.endsWith('.css')) {
          const hasDvh = content.includes('100dvh');
          const hasTabBar = content.includes('jb-mobile-tabbar') && content.includes('safe-area-inset-bottom');
          const hasIos16px = content.includes('.ProseMirror') && /font-size:\s*16px/u.test(content);
          if (hasDvh && hasTabBar && hasIos16px) {
            foundMobileCssContract = true;
          }
        }
      }
      assert.equal(foundTutorialMarker, true, '构建产物中缺少内置 TutorialView 教程模块');
      assert.equal(foundMobileTabBarJs, true, '构建产物中缺少手机版底部 App TabBar 与极简顶栏');
      assert.equal(foundMobileCssContract, true, '构建 CSS 缺少 100dvh、jb-mobile-tabbar 或 iOS 16px 防缩放规则');
    } finally {
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });

  void test.it('Api.ts 独立工作台路径深度自适应与节点网址兼容解析', () => {
    const wbSlash = ['/', 'workbench', '/'].join('');
    const wbIndex = ['/', 'workbench', '/index.html'].join('');
    const proxyWbSlash = ['/v8', '/workbench', '/'].join('');
    const proxyWbIndex = ['/v8', '/workbench', '/index.html'].join('');

    assert.equal(apiMod.isStandaloneWorkbenchPath(wbSlash), true);
    assert.equal(apiMod.isStandaloneWorkbenchPath(wbIndex), true);
    assert.equal(apiMod.isStandaloneWorkbenchPath(proxyWbSlash), true);
    assert.equal(apiMod.isStandaloneWorkbenchPath(proxyWbIndex), true);
    assert.equal(apiMod.isStandaloneWorkbenchPath('/'), false);
    assert.equal(apiMod.isStandaloneWorkbenchPath('/v8/'), false);

    assert.equal(apiMod.resolveRelativeRoutePath('./api/tasks', wbSlash), '../api/tasks');
    assert.equal(apiMod.resolveRelativeRoutePath('./api/tasks', proxyWbSlash), '../api/tasks');
    assert.equal(apiMod.resolveRelativeRoutePath('./api/tasks', '/v8/'), './api/tasks');
    assert.equal(apiMod.resolveAppRelativeHref('./arch/', wbSlash), '../arch/');
    assert.equal(apiMod.resolveAppRelativeHref('./arch/', '/'), './arch/');
    assert.equal(apiMod.resolveAppRelativeHref('https://example.com', wbSlash), 'https://example.com');

    const parsedFirstClass = apiMod.parseTaskLinks({
      links: [{ label: '架构图', url: './arch/', kind: 'arch' }],
      meta: { links: [{ label: '旧链接', url: 'https://old.example.com' }] },
    });
    assert.equal(parsedFirstClass.length, 1);
    assert.equal(parsedFirstClass[0]?.label, '架构图');

    const parsedLegacy = apiMod.parseTaskLinks({
      links: undefined,
      meta: { links: [{ label: '历史链接', url: 'https://legacy.example.com' }] },
    });
    assert.equal(parsedLegacy.length, 1);
    assert.equal(parsedLegacy[0]?.url, 'https://legacy.example.com');
  });

  void test.it('Fastify 静态托管 + /api/* 全接口契约 + 401 鉴权防护闭环', { timeout: 120_000 }, async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimubots-web-srv-'));
    await buildMod.buildChatWeb({ outDir: tmpOutDir });
    const remoteToken = 'chat-web-test-token';
    const { fastifyApp, baseUrl } = await startMockChatServer(remoteToken, tmpOutDir);

    try {
      const homeRes = await fetch(`${baseUrl}/`);
      assert.equal(homeRes.status, 200);
      assert.match(homeRes.headers.get('content-type') ?? '', /text\/html/u);
      const homeHtml = await homeRes.text();

      const jsMatch = /src="\.\/(assets\/[^"]+\.js)"/u.exec(homeHtml);
      const cssMatch = /href="\.\/(assets\/[^"]+\.css)"/u.exec(homeHtml);
      assert.notEqual(jsMatch?.[1], undefined);
      assert.notEqual(cssMatch?.[1], undefined);

      const jsRes = await fetch(`${baseUrl}/${jsMatch?.[1] ?? ''}`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') ?? '', /javascript/u);

      const cssRes = await fetch(`${baseUrl}/${cssMatch?.[1] ?? ''}`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/u);

      //M 验证同源独立工作台 /workbench/ 与其相对静态资源托管。
      const wbHtmlRes = await fetch(`${baseUrl}/workbench/`);
      assert.equal(wbHtmlRes.status, 200);
      const wbJsRes = await fetch(`${baseUrl}/workbench/${jsMatch?.[1] ?? ''}`);
      assert.equal(wbJsRes.status, 200);

      //G 模拟远端未携带令牌请求 /api/bots 必须返回 401 SEC-01。
      const unauthRes = await fetch(`${baseUrl}/api/bots`, {
        headers: { 'x-mock-remote': '1' },
      });
      assert.equal(unauthRes.status, 401);

      const authedBotsRes = await fetch(`${baseUrl}/api/bots`, {
        headers: { 'x-mock-remote': '1', authorization: `Bearer ${remoteToken}` },
      });
      assert.equal(authedBotsRes.status, 200);

      //M 验证消息发送 + 工具轨迹 + 会话持久查询 + 配置脱敏重载 + 工作台联动清单。
      const msgRes = await fetch(`${baseUrl}/api/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bot: 'architect', text: 'hello jimubots' }),
      });
      assert.equal(msgRes.status, 200);
      const msgJson = (await msgRes.json()) as types.SendMessageResponse;
      assert.equal(msgJson.ok, true);
      assert.equal(msgJson.toolRecords.length, 1);

      const sessRes = await fetch(`${baseUrl}/api/sessions/${msgJson.sessionId}`);
      assert.equal(sessRes.status, 200);
      const sessJson = (await sessRes.json()) as { ok: boolean; session: types.StoredSessionRecord };
      assert.equal(sessJson.session.steps, 2);
      assert.equal(sessJson.session.meta.pluginTag, 'context-fit');

      const settingsRes = await fetch(`${baseUrl}/api/settings`);
      const settingsText = await settingsRes.text();
      assert.equal(settingsText.includes('***'), true);

      const reloadRes = await fetch(`${baseUrl}/api/settings/reload`, { method: 'POST' });
      assert.equal(reloadRes.status, 200);
      const botsAfterReload = await fetch(`${baseUrl}/api/bots`);
      const botsJson = (await botsAfterReload.json()) as { bots: types.BotProfile[] };
      assert.equal(botsJson.bots.some((botEntry) => botEntry.id === 'reloaded-bot'), true);

      const progsRes = await fetch(`${baseUrl}/api/programs`);
      const progsJson = (await progsRes.json()) as { programs: types.ProgramSnapshot[] };
      assert.equal(progsJson.programs[0]?.title, '积木AI工作台（清单版）');

      //M 验证分叉与后台会话溯源字段（kind / originSessionId / forkFromNodeId / taskId）完整透传。
      const forkedRes = await fetch(`${baseUrl}/api/sessions/ses_forked_demo`);
      assert.equal(forkedRes.status, 200);
      const forkedJson = (await forkedRes.json()) as { ok: boolean; session: types.StoredSessionRecord };
      assert.equal(forkedJson.session.kind, 'background');
      assert.equal(forkedJson.session.originSessionId, 'ses_origin_root');
      assert.equal(forkedJson.session.forkFromNodeId, 'node_anchor_01');
      assert.equal(forkedJson.session.taskId, 'task_sse_08');

      //G 模拟远端无令牌访问 /api/message/async 与 /api/sessions/:id/events 均被 401 拦截。
      const unauthAsyncRes = await fetch(`${baseUrl}/api/message/async`, {
        method: 'POST',
        headers: { 'x-mock-remote': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ bot: 'architect', text: 'unauth async' }),
      });
      assert.equal(unauthAsyncRes.status, 401);

      const unauthSseRes = await fetch(`${baseUrl}/api/sessions/ses_forked_demo/events`, {
        headers: { 'x-mock-remote': '1' },
      });
      assert.equal(unauthSseRes.status, 401);
    } finally {
      await fastifyApp.close();
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });

  void test.it('Api.ts async 202 + SSE + 原子跟帖 + 导出备份 + 会话列表与停止全闭环', async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimubots-web-api-'));
    const remoteToken = 'chat-web-sse-bearer-999';
    const { fastifyApp, baseUrl } = await startMockChatServer(remoteToken, tmpOutDir);

    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    const storageMap = new Map<string, string>();
    const dispatchedEvents: string[] = [];

    const mockWindow = {
      location: { search: '' },
      localStorage: {
        getItem(key: string): string | null {
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string): void {
          storageMap.set(key, value);
        },
        removeItem(key: string): void {
          storageMap.delete(key);
        },
      },
      dispatchEvent(ev: Event): boolean {
        dispatchedEvents.push(ev.type);
        return true;
      },
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        value: mockWindow,
        configurable: true,
        writable: true,
      });

      /** 将前端相对路径 ./api/... 映射到本地随机端口测试服务器，并注入 x-mock-remote 模拟公网鉴权。 */
      const fetchAdapter = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        const headers = new Headers(init?.headers);
        headers.set('x-mock-remote', '1');
        let resolvedInput = input;
        if (typeof input === 'string' && input.startsWith('./')) {
          resolvedInput = `${baseUrl}/${input.slice(2)}`;
        }
        return originalFetch(resolvedInput, { ...init, headers });
      };
      const wrappedFetch: typeof fetch = Object.assign(fetchAdapter, {
        preconnect: originalFetch.preconnect,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: wrappedFetch,
        configurable: true,
        writable: true,
      });

      //M 1. 未设令牌时触发 401 并广播 jimubots:unauthorized 事件。
      await assert.rejects(
        () => apiMod.sendMessageAsync({ bot: 'architect', text: 'no token yet' }),
        (err: unknown) => err instanceof apiMod.JimuApiError && err.statusCode === 401,
      );
      assert.equal(dispatchedEvents.includes('jimubots:unauthorized'), true);

      //M 2. 保存 Bearer 令牌后发起 POST ./api/message/async -> 202，并用 fetch SSE 消费 trace/session/done。
      apiMod.saveAuthToken(remoteToken);
      const asyncAccepted = await apiMod.sendMessageAsync({
        bot: 'architect',
        text: 'hello sse async',
        from: 'web-ui',
      });
      assert.equal(asyncAccepted.ok, true);
      assert.equal(asyncAccepted.accepted, true);
      assert.equal(asyncAccepted.status, 'running');

      const seenTraceEvents: types.TraceEventItem[] = [];
      const seenSessionStates: types.SessionState[] = [];
      const seenComments: string[] = [];
      let receivedDonePayload: types.SseDoneEventPayload | undefined;

      const sseResult = await apiMod.subscribeSessionEvents({
        sessionId: asyncAccepted.sessionId,
        afterSeq: 0,
        onComment: (commentText) => seenComments.push(commentText),
        onTrace: (traceItem) => seenTraceEvents.push(traceItem),
        onSession: (sessionItem) => seenSessionStates.push(sessionItem.state),
        onDone: (doneItem) => {
          receivedDonePayload = doneItem;
        },
      });

      assert.equal(sseResult.receivedDone, true);
      assert.equal(seenComments.includes('ping'), true);
      assert.equal(seenTraceEvents.length >= 4, true);
      assert.equal(seenSessionStates.includes('running'), true);
      assert.equal(seenSessionStates.includes('done'), true);
      assert.equal(receivedDonePayload?.ok, true);
      assert.equal(receivedDonePayload?.reply, 'SSE 异步完成：HELLO SSE ASYNC');

      //M 3. 验证 ?afterSeq= 断点续传：只收到 seq > cursorSeq 的尾部增量事件。
      const midSeq = seenTraceEvents[1]?.seq ?? 0;
      assert.equal(midSeq > 0, true);
      const resumedTraces: types.TraceEventItem[] = [];
      const resumeResult = await apiMod.subscribeSessionEvents({
        sessionId: asyncAccepted.sessionId,
        afterSeq: midSeq,
        onTrace: (traceItem) => resumedTraces.push(traceItem),
      });
      assert.equal(resumeResult.receivedDone, true);
      assert.equal(resumedTraces.length >= 1, true);
      for (const resumedItem of resumedTraces) {
        assert.equal(resumedItem.seq > midSeq, true);
      }

      //M 4. 验证 AbortController 在切走会话/卸载时可中途干净中止 SSE 读取（零报错、零泄漏）。
      const secondAccepted = await apiMod.sendMessageAsync({
        bot: 'architect',
        text: 'abort mid stream',
      });
      const abortController = new AbortController();
      const midAbortedTraces: types.TraceEventItem[] = [];
      const abortedResult = await apiMod.subscribeSessionEvents({
        sessionId: secondAccepted.sessionId,
        signal: abortController.signal,
        onTrace: (traceItem) => {
          midAbortedTraces.push(traceItem);
          abortController.abort();
        },
      });
      assert.equal(midAbortedTraces.length >= 1, true);
      assert.equal(abortedResult.receivedDone, false);

      //M 5. 验证新增服务端会话列表、停止运行会话、原子追加跟帖与本地快照导出契约。
      const sessionsRes = await apiMod.fetchServerSessions({ limit: 50 });
      assert.equal(sessionsRes.available, true);
      assert.equal(sessionsRes.sessions.some((s) => s.id === 'ses_forked_demo'), true);

      const stopRes = await apiMod.stopSession(secondAccepted.sessionId);
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.state, 'stopped');

      const replyRes = await apiMod.appendTaskReply({
        taskId: 'task_pinned_hanxin',
        author: '老板',
        role: 'boss',
        content: 'v0.8.002 前端门禁与教程验收通过',
      });
      assert.equal(replyRes.ok, true);
      assert.equal(apiMod.parseTaskReplies(replyRes.task.meta).length, 1);

      const exportRes = await apiMod.exportTasksSnapshot();
      assert.equal(exportRes.ok, true);
      assert.equal(exportRes.count, 1);
      assert.equal(exportRes.tasks[0]?.pinnedEntry, true);
      assert.equal(exportRes.tasks[0]?.targetAgent, 'hanxin');
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
      await fastifyApp.close();
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });

  void test.it('Api.ts 本地草稿持久化与后台升级智能自动刷新状态机纯函数单测', () => {
    //M 1. 验证智能自动刷新状态机：未升级/版本未就绪/已调度均返回 idle；有未落盘态返回 wait_save；空闲返回 reload_now。
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: undefined,
        latestVersion: '0.8.003',
        sending: false,
        tasksDirty: false,
      }),
      'idle',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: '0.8.003',
        latestVersion: undefined,
        sending: false,
        tasksDirty: false,
      }),
      'idle',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: 'v0.8.003',
        latestVersion: '0.8.003',
        sending: false,
        tasksDirty: false,
      }),
      'idle',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: '0.8.003',
        latestVersion: '0.8.004',
        sending: false,
        tasksDirty: false,
        reloadScheduled: false,
      }),
      'reload_now',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: '0.8.003',
        latestVersion: '0.8.004',
        sending: true,
        tasksDirty: false,
      }),
      'wait_save',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: '0.8.003',
        latestVersion: '0.8.004',
        sending: false,
        tasksDirty: true,
      }),
      'wait_save',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: '0.8.003',
        latestVersion: '0.8.004',
        sending: true,
        tasksDirty: true,
      }),
      'wait_save',
    );
    assert.equal(
      apiMod.evaluateAutoReloadDecision({
        loadedVersion: '0.8.003',
        latestVersion: '0.8.004',
        sending: false,
        tasksDirty: false,
        reloadScheduled: true,
      }),
      'idle',
    );

    //M 2. 验证编辑器本地草稿读写清理（含前缀 jimubots.web.draft. 与异常静默降级）。
    const originalWindow = globalThis.window;
    const storageMap = new Map<string, string>();
    const mockStorageWindow = {
      localStorage: {
        getItem(key: string): string | null {
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string): void {
          storageMap.set(key, value);
        },
        removeItem(key: string): void {
          storageMap.delete(key);
        },
      },
    };
    const throwingWindow = {
      localStorage: {
        getItem(): string | null {
          throw new Error('storage blocked');
        },
        setItem(): void {
          throw new Error('storage quota exceeded');
        },
        removeItem(): void {
          throw new Error('storage blocked');
        },
      },
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        value: mockStorageWindow,
        configurable: true,
        writable: true,
      });

      assert.equal(apiMod.loadComposerDraft('task-reply:task_01'), '');
      apiMod.saveComposerDraft('task-reply:task_01', '跟帖草稿内容 **粗体**');
      assert.equal(storageMap.get('jimubots.web.draft.task-reply:task_01'), '跟帖草稿内容 **粗体**');
      assert.equal(apiMod.loadComposerDraft('task-reply:task_01'), '跟帖草稿内容 **粗体**');

      apiMod.saveComposerDraft('task-reply:task_01', '   ');
      assert.equal(storageMap.has('jimubots.web.draft.task-reply:task_01'), false);
      assert.equal(apiMod.loadComposerDraft('task-reply:task_01'), '');

      apiMod.saveComposerDraft('chat:session:ses_01', '待发送主聊天草稿');
      assert.equal(apiMod.loadComposerDraft('chat:session:ses_01'), '待发送主聊天草稿');
      apiMod.clearComposerDraft('chat:session:ses_01');
      assert.equal(apiMod.loadComposerDraft('chat:session:ses_01'), '');

      //G 空键名与 localStorage 异常均静默降级不抛出。
      apiMod.saveComposerDraft('   ', 'ignored');
      assert.equal(apiMod.loadComposerDraft('   '), '');
      Object.defineProperty(globalThis, 'window', {
        value: throwingWindow,
        configurable: true,
        writable: true,
      });
      assert.equal(apiMod.loadComposerDraft('chat:new:architect'), '');
      assert.doesNotThrow(() => apiMod.saveComposerDraft('chat:new:architect', 'draft'));
      assert.doesNotThrow(() => apiMod.clearComposerDraft('chat:new:architect'));
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  void test.it('账号密码登录、/api/auth/me、/api/users 管理与搜索框 autoComplete="off" 契约校验', async () => {
    const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimubots-web-auth-'));
    const remoteToken = 'chat-web-static-admin-token';
    const { fastifyApp, baseUrl } = await startMockChatServer(remoteToken, tmpOutDir);

    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    const storageMap = new Map<string, string>();
    const dispatchedEvents: string[] = [];

    const mockWindow = {
      location: { search: '', pathname: '/' },
      localStorage: {
        getItem(key: string): string | null {
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string): void {
          storageMap.set(key, value);
        },
        removeItem(key: string): void {
          storageMap.delete(key);
        },
      },
      dispatchEvent(ev: Event): boolean {
        dispatchedEvents.push(ev.type);
        return true;
      },
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        value: mockWindow,
        configurable: true,
        writable: true,
      });

      const fetchAdapter = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        const headers = new Headers(init?.headers);
        headers.set('x-mock-remote', '1');
        let resolvedInput = input;
        if (typeof input === 'string' && input.startsWith('./')) {
          resolvedInput = `${baseUrl}/${input.slice(2)}`;
        }
        return originalFetch(resolvedInput, { ...init, headers });
      };
      const wrappedFetch: typeof fetch = Object.assign(fetchAdapter, {
        preconnect: originalFetch.preconnect,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: wrappedFetch,
        configurable: true,
        writable: true,
      });

      //M 1. 未登录时 fetchCurrentUser 与 fetchUserPreferences 对 401 安全降级为 undefined，且不误播弹窗事件。
      const initialProbe = await apiMod.probeAuthStatus();
      assert.equal(initialProbe.status, 'unauthenticated');
      const initialMe = await apiMod.fetchCurrentUser();
      assert.equal(initialMe, undefined);
      const unauthedPrefs = await apiMod.fetchUserPreferences();
      assert.equal(unauthedPrefs, undefined);
      const unauthedPatch = await apiMod.patchUserPreferences({ completedGuides: ['overview'] });
      assert.equal(unauthedPatch, undefined);
      assert.equal(dispatchedEvents.includes('jimubots:unauthorized'), false);

      //M 2. 连续 4 次密码错误返回 401，第 5 次触发 429 RATE_LIMITED 并携带 retryAfterSec。
      for (let attemptIdx = 0; attemptIdx < 4; attemptIdx += 1) {
        await assert.rejects(
          () => apiMod.loginWithPassword({ username: 'admin_one', password: 'wrong-password' }),
          (err: unknown) => err instanceof apiMod.JimuApiError && err.statusCode === 401,
        );
      }
      await assert.rejects(
        () => apiMod.loginWithPassword({ username: 'admin_one', password: 'wrong-password' }),
        (err: unknown) =>
          err instanceof apiMod.JimuApiError
          && err.statusCode === 429
          && err.code === 'RATE_LIMITED'
          && err.retryAfterSec === 60,
      );
      assert.equal(dispatchedEvents.includes('jimubots:unauthorized'), false);

      //M 3. 正确账号密码登录成功并自动持久化 Bearer Token，随后 /api/auth/me 返回管理员身份。
      const loginRes = await apiMod.loginWithPassword({
        username: 'admin_one',
        password: 'secret-password-123',
      });
      assert.equal(loginRes.ok, true);
      assert.equal(loginRes.user.username, 'admin_one');
      assert.equal(loginRes.user.role, 'boss_admin');
      assert.equal(apiMod.getSavedAuthToken(), loginRes.token);

      const authedProbe = await apiMod.probeAuthStatus();
      assert.equal(authedProbe.status, 'authenticated');
      assert.equal(authedProbe.me?.role, 'boss_admin');

      const authedMe = await apiMod.fetchCurrentUser();
      assert.notEqual(authedMe, undefined);
      assert.equal(authedMe?.authenticated, true);
      assert.equal(authedMe?.role, 'boss_admin');
      assert.equal(authedMe?.user.displayName, 'Admin One');

      //M 3.5 跨设备用户偏好契约：首次空字典保留本地兜底，后续增量 PATCH 合并写回三项核心配置且不覆盖未传键。
      const initialPrefs = await apiMod.fetchUserPreferences();
      assert.notEqual(initialPrefs, undefined);
      assert.equal(initialPrefs?.ok, true);
      assert.equal(initialPrefs?.persisted, true);
      assert.equal(initialPrefs?.username, 'admin_one');
      assert.equal(apiMod.normalizeTaskFilterViewsArray(initialPrefs?.preferences.taskFilterViews), undefined);
      assert.equal(apiMod.normalizeEnumTagGroupsArray(initialPrefs?.preferences.enumTagGroups), undefined);
      assert.equal(guideMod.normalizeCompletedGuideIds(initialPrefs?.preferences.completedGuides), undefined);

      const customViews: types.SavedTaskFilterView[] = [
        {
          id: 'flt_boss_p0',
          name: '管理员高优',
          includeTags: ['优先级.P0', '中控.AgentA'],
          excludeTags: ['状态.已完成'],
          matchMode: 'and',
        },
      ];
      const afterViewsPatch = await apiMod.patchUserPreferences({ taskFilterViews: customViews });
      assert.equal(afterViewsPatch?.persisted, true);

      const customEnumGroups: types.EnumTagGroupDef[] = [
        ...apiMod.cloneDefaultEnumTagGroups(),
        { id: 'enum_project', name: '项目', options: ['v0.8', '知识库'], color: 'green' },
      ];
      const afterEnumPatch = await apiMod.patchUserPreferences({ enumTagGroups: customEnumGroups });
      assert.equal(afterEnumPatch?.persisted, true);

      const afterGuidePatch = await apiMod.patchUserPreferences({
        completedGuides: ['overview', 'tasks-flow'],
      });
      assert.equal(afterGuidePatch?.persisted, true);

      const mergedPrefs = await apiMod.fetchUserPreferences();
      const hydratedViews = apiMod.normalizeTaskFilterViewsArray(mergedPrefs?.preferences.taskFilterViews);
      const hydratedGroups = apiMod.normalizeEnumTagGroupsArray(mergedPrefs?.preferences.enumTagGroups);
      const hydratedGuides = guideMod.normalizeCompletedGuideIds(mergedPrefs?.preferences.completedGuides);
      assert.equal(hydratedViews?.length, 1);
      assert.equal(hydratedViews?.[0]?.id, 'flt_boss_p0');
      assert.equal(hydratedGroups?.length, 5);
      assert.equal(hydratedGroups?.[4]?.name, '项目');
      assert.deepEqual(hydratedGuides, ['overview', 'tasks-flow']);

      //M 核验 TasksView.tsx 与 Main.tsx 已接通三项偏好的拉取水合与增量回写。
      const tasksPrefSource = fs.readFileSync(
        path.resolve(import.meta.dirname, '..', 'TasksView.tsx'),
        'utf8',
      );
      const mainPrefSource = fs.readFileSync(
        path.resolve(import.meta.dirname, '..', 'Main.tsx'),
        'utf8',
      );
      assert.equal(tasksPrefSource.includes('fetchUserPreferences'), true);
      assert.equal(tasksPrefSource.includes('patchUserPreferences({ taskFilterViews:'), true);
      assert.equal(tasksPrefSource.includes('patchUserPreferences({ enumTagGroups:'), true);
      assert.equal(mainPrefSource.includes('fetchUserPreferences'), true);
      assert.equal(mainPrefSource.includes('patchUserPreferences({ completedGuides:'), true);

      //M 4. 管理员新建朋友账号、拉取列表、停用/重置密码与删除闭环。
      const createdFriend = await apiMod.createManagedUser({
        username: 'alice',
        password: 'friend-password-1',
        displayName: '朋友 Alice',
        role: 'member',
      });
      assert.equal(createdFriend.username, 'alice');
      assert.equal(createdFriend.role, 'member');
      assert.equal(createdFriend.status, 'active');

      const usersAfterCreate = await apiMod.fetchUsersList();
      assert.equal(usersAfterCreate.length, 2);
      assert.equal(usersAfterCreate.some((u) => u.username === 'alice'), true);

      const disabledFriend = await apiMod.updateManagedUser(createdFriend.id, {
        status: 'disabled',
        password: 'friend-password-2',
      });
      assert.equal(disabledFriend.status, 'disabled');

      await apiMod.deleteManagedUser(createdFriend.id);
      const usersAfterDelete = await apiMod.fetchUsersList();
      assert.equal(usersAfterDelete.some((u) => u.username === 'alice'), false);

      //M 5. 修改自身密码并退出登录（吊销会话且必定清空本地令牌）。
      await apiMod.changeOwnPassword({
        oldPassword: 'secret-password-123',
        newPassword: 'new-admin-password-456',
      });
      await apiMod.logoutCurrentSession();
      assert.equal(apiMod.getSavedAuthToken(), '');
      const meAfterLogout = await apiMod.fetchCurrentUser();
      assert.equal(meAfterLogout, undefined);

      //M 6. 核验 web/TasksView.tsx 统一搜索框与快速新建框均显式配置 autoComplete="off"。
      const tasksViewSourcePath = path.resolve(import.meta.dirname, '..', 'TasksView.tsx');
      const tasksViewSource = fs.readFileSync(tasksViewSourcePath, 'utf8');
      const searchNameMatches = tasksViewSource.match(/name="jb-task-search-query"/gu) ?? [];
      const searchAutoOffMatches =
        tasksViewSource.match(/autoComplete="off"\s+name="jb-task-search-query"/gu) ?? [];
      assert.equal(searchNameMatches.length >= 1, true, 'TasksView 统一搜索框须设置 name="jb-task-search-query"');
      assert.equal(
        searchAutoOffMatches.length >= 1,
        true,
        'TasksView 统一搜索框须设置 autoComplete="off" 防止浏览器自动填入用户名',
      );
      assert.equal(
        /autoComplete="off"\s+name="jb-task-quick-add"/u.test(tasksViewSource),
        true,
        'TasksView 单行快速新建输入框须设置 autoComplete="off"',
      );

      //M 7. 回归核验 v0.8.005 视觉精修：Chat.css 含 :-webkit-autofill 暗色覆写与 .jb-auth-gate 全屏登录门户样式。
      const chatCssPath = path.resolve(import.meta.dirname, '..', 'Chat.css');
      const chatCssSource = fs.readFileSync(chatCssPath, 'utf8');
      assert.equal(chatCssSource.includes(':-webkit-autofill'), true, 'Chat.css 必须包含 :-webkit-autofill 覆写规则');
      assert.equal(
        chatCssSource.includes('-webkit-box-shadow: 0 0 0 1000px var(--jb-surface-2) inset !important'),
        true,
        'Chat.css 必须使用 --jb-surface-2 覆写 autofill 背景色',
      );
      assert.equal(
        chatCssSource.includes('-webkit-text-fill-color: var(--jb-text) !important'),
        true,
        'Chat.css 必须使用 --jb-text 覆写 autofill 文字色',
      );
      assert.equal(chatCssSource.includes('.jb-auth-gate'), true, 'Chat.css 必须包含 .jb-auth-gate 登录门户类名');
      assert.equal(
        chatCssSource.includes('.jb-filter-view-card__actions'),
        true,
        'Chat.css 必须包含左侧筛选器操作图标降噪样式',
      );

      const mainTsxPath = path.resolve(import.meta.dirname, '..', 'Main.tsx');
      const mainTsxSource = fs.readFileSync(mainTsxPath, 'utf8');
      assert.equal(mainTsxSource.includes('jb-auth-gate'), true, 'Main.tsx 必须渲染 .jb-auth-gate 干净登录门户');
      assert.equal(
        mainTsxSource.includes('DARK_ANTD_THEME_TOKEN'),
        true,
        'Main.tsx 必须配置对齐 Chat.css 的深色 AntD Token',
      );
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
      await fastifyApp.close();
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    }
  });

  void test.it('v0.8.005 任务清单统一搜索 AND 解析、#属性.值 枚举标签与三栏拖拽结构单测', () => {
    const sampleTaskA: types.TaskRecord = {
      id: 'task_ui_1',
      title: '精修登录门户与暗色输入框',
      description: '修复 autofill 白条并支持 #优先级.P1 筛选',
      status: 'doing',
      priority: 1,
      executor: 'bot',
      patrol: 'none',
      owner: '主控',
      workspace: 'default',
      sessionId: null,
      originSessionId: null,
      lockTags: [],
      tags: ['前端', '状态.进行中', '优先级.P1'],
      dueAt: null,
      remindAt: null,
      humanOnly: false,
      pinnedEntry: true,
      targetAgent: 'coordinator',
      resultSummary: '',
      meta: {},
      createdAt: 1000,
      updatedAt: 2000,
      completedAt: null,
    };
    const sampleTaskB: types.TaskRecord = {
      ...sampleTaskA,
      id: 'task_ui_2',
      title: '数据库离线迁移脚本验证',
      description: '覆盖 dry-run 与回滚逻辑',
      status: 'done',
      priority: 0,
      executor: 'human',
      humanOnly: true,
      pinnedEntry: false,
      targetAgent: '',
      tags: ['后端'],
    };

    //M 1. 统一搜索框解析（关键词 + #标签 Token 提取，全部严格 AND 模糊匹配标题与正文）。
    const parsedQuery = apiMod.parseTaskSearchInput('登录  autofill #前端', ['优先级.P1']);
    assert.deepEqual(parsedQuery.tags, ['优先级.P1', '前端']);
    assert.deepEqual(parsedQuery.keywords, ['登录', 'autofill']);
    assert.equal(apiMod.matchesTaskSearchQuery(sampleTaskA, parsedQuery), true);
    assert.equal(apiMod.matchesTaskSearchQuery(sampleTaskB, parsedQuery), false);

    //M 1.1 多关键词严格 AND：缺任一词不命中；旧任务按底层字段兼容虚拟枚举标签检索。
    const missKeywordQuery = apiMod.parseTaskSearchInput('登录 不存在关键词');
    assert.equal(apiMod.matchesTaskSearchQuery(sampleTaskA, missKeywordQuery), false);

    const legacyEnumQuery = apiMod.parseTaskSearchInput('#状态.已完成 #优先级.P0 迁移');
    assert.equal(apiMod.matchesTaskSearchQuery(sampleTaskB, legacyEnumQuery), true);
    assert.equal(apiMod.matchesTaskSearchQuery(sampleTaskA, legacyEnumQuery), false);

    //M 2. 枚举下拉标签 #属性.值 读写替换纯函数与底层字段双向联动映射。
    assert.equal(apiMod.getEnumTagValue(sampleTaskA, '状态'), '进行中');
    assert.equal(apiMod.getEnumTagValue(sampleTaskA, '中控'), '主控');
    assert.equal(apiMod.getEnumTagValue(sampleTaskB, '状态'), '已完成');
    assert.equal(apiMod.getEnumTagValue(sampleTaskB, '优先级'), 'P0');
    assert.equal(apiMod.getEnumTagValue(sampleTaskB, '类型'), '仅人工');

    const replacedTags = apiMod.replaceEnumTagInList(sampleTaskA.tags, '状态', '已完成');
    assert.deepEqual(replacedTags, ['前端', '优先级.P1', '状态.已完成']);

    const clearedTags = apiMod.replaceEnumTagInList(sampleTaskA.tags, '状态', undefined);
    assert.deepEqual(clearedTags, ['前端', '优先级.P1']);

    const donePatch = apiMod.buildEnumTagPatch({
      task: sampleTaskA,
      groupName: '状态',
      nextValue: '已完成',
    });
    assert.equal(donePatch.status, 'done');
    assert.equal(donePatch.tags?.includes('状态.已完成'), true);
    assert.equal(donePatch.tags?.includes('状态.进行中'), false);
    assert.equal(donePatch.tags?.includes('前端'), true);

    const prioPatch = apiMod.buildEnumTagPatch({
      task: sampleTaskA,
      groupName: '优先级',
      nextValue: 'P0',
    });
    assert.equal(prioPatch.priority, 0);
    assert.equal(prioPatch.tags?.includes('优先级.P0'), true);
    assert.equal(prioPatch.tags?.includes('优先级.P1'), false);

    const typePatch = apiMod.buildEnumTagPatch({
      task: sampleTaskA,
      groupName: '类型',
      nextValue: '仅人工',
    });
    assert.equal(typePatch.executor, 'human');
    assert.equal(typePatch.humanOnly, true);
    assert.equal(typePatch.patrol, 'none');

    const agentPatch = apiMod.buildEnumTagPatch({
      task: sampleTaskB,
      groupName: '中控',
      nextValue: '协作节点',
    });
    assert.equal(agentPatch.targetAgent, 'worker');
    assert.equal(agentPatch.tags?.includes('中控.协作节点'), true);

    //M 2.1 单行回车快建自动提取 #标签 与属性映射。
    const quickAdd = apiMod.buildQuickAddTaskPayload('修登录样式 #优先级.P1 #前端 #中控.主控');
    assert.equal(quickAdd.title, '修登录样式');
    assert.equal(quickAdd.priority, 1);
    assert.equal(quickAdd.targetAgent, 'coordinator');
    assert.deepEqual(quickAdd.tags, ['优先级.P1', '前端', '中控.主控']);

    //M 2.2 枚举标签组与三栏宽度 localStorage 持久化读写。
    const originalWindow = globalThis.window;
    const storageMap = new Map<string, string>();
    const mockStorageWindow = {
      localStorage: {
        getItem(key: string): string | null {
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string): void {
          storageMap.set(key, value);
        },
        removeItem(key: string): void {
          storageMap.delete(key);
        },
      },
    };
    try {
      Object.defineProperty(globalThis, 'window', {
        value: mockStorageWindow,
        configurable: true,
        writable: true,
      });

      const defaultGroups = apiMod.loadEnumTagGroups();
      assert.equal(defaultGroups.length, 4);
      assert.deepEqual(
        defaultGroups.map((g) => g.name),
        ['状态', '优先级', '类型', '中控'],
      );
      apiMod.saveEnumTagGroups([
        ...defaultGroups,
        { id: 'enum-proj', name: '项目', options: ['v0.8', '知识库'], color: 'green' },
      ]);
      const reloadedGroups = apiMod.loadEnumTagGroups();
      assert.equal(reloadedGroups.length, 5);
      assert.equal(reloadedGroups[4]?.name, '项目');

      apiMod.saveTasksPaneWidths({ leftWidth: 999, middleWidth: 100 });
      const clampedWidths = apiMod.loadTasksPaneWidths();
      assert.equal(clampedWidths.leftWidth, 280);
      assert.equal(clampedWidths.middleWidth, 240);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }

    //M 3. 确认已移除笨重节点网址表单，且支持三栏拖拽分隔线 .jb-split-handle 与单行快建/紧凑行。
    const tasksViewSourcePath = path.resolve(import.meta.dirname, '..', 'TasksView.tsx');
    const tasksViewSource = fs.readFileSync(tasksViewSourcePath, 'utf8');
    const chatCssPath = path.resolve(import.meta.dirname, '..', 'Chat.css');
    const chatCssSource = fs.readFileSync(chatCssPath, 'utf8');

    assert.equal(tasksViewSource.includes('节点网址与直达链接'), false, '必须彻底移除笨重节点网址表单');
    assert.equal(tasksViewSource.includes('jb-split-handle'), true, 'TasksView 必须包含三栏拖拽分隔线 .jb-split-handle');
    assert.equal(chatCssSource.includes('.jb-split-handle'), true, 'Chat.css 必须包含 .jb-split-handle 样式');
    assert.equal(tasksViewSource.includes('jb-quick-add-bar'), true, 'TasksView 必须包含顶部单行回车快建栏');
    assert.equal(tasksViewSource.includes('jb-task-row'), true, 'TasksView 必须渲染极简单行任务列表');
  });

  void test.it('v0.8.006 交互式引导中心专题完备性、检索置顶、进度持久化与全站锚点防死链单测', () => {
    //M 1. 校验 7 大专题、总步骤数 >= 32、全部专题与步骤 ID 唯一且必填说明非空。
    assert.equal(guideMod.GUIDE_TOPICS.length, 7, '交互引导必须包含 7 大专题');

    const expectedTopicIds = [
      'overview',
      'tasks-flow',
      'tasks-enum-tags',
      'bots-chat',
      'workspace-ops',
      'auth-friends',
      'arch-tutorial',
    ];
    assert.deepEqual(
      guideMod.GUIDE_TOPICS.map((topicItem) => topicItem.id),
      expectedTopicIds,
    );

    const seenTopicIds = new Set<string>();
    const seenStepIds = new Set<string>();
    const declaredAnchorIds = new Set<string>();
    let totalStepsCount = 0;

    for (const topicItem of guideMod.GUIDE_TOPICS) {
      assert.equal(seenTopicIds.has(topicItem.id), false, `专题 ID 重复: ${topicItem.id}`);
      seenTopicIds.add(topicItem.id);
      assert.equal(topicItem.title.trim().length > 0, true);
      assert.equal(topicItem.subtitle.trim().length > 0, true);
      assert.equal(topicItem.category.trim().length > 0, true);
      assert.equal(topicItem.badge.trim().length > 0, true);
      assert.equal(topicItem.estimatedSec > 0, true);
      assert.equal(topicItem.steps.length >= 4, true, `专题 ${topicItem.id} 步骤数不足 4 步`);

      for (const stepItem of topicItem.steps) {
        totalStepsCount += 1;
        assert.equal(seenStepIds.has(stepItem.id), false, `步骤 ID 重复: ${stepItem.id}`);
        seenStepIds.add(stepItem.id);
        assert.equal(stepItem.title.trim().length > 0, true);
        assert.equal(stepItem.summary.trim().length > 0, true);
        assert.equal(stepItem.tip.trim().length > 0, true);
        assert.equal(stepItem.actions.length >= 2, true, `步骤 ${stepItem.id} 至少需提供 2 条实操要点`);
        for (const actionLine of stepItem.actions) {
          assert.equal(actionLine.trim().length > 0, true);
        }
        if (stepItem.anchorId !== undefined) {
          declaredAnchorIds.add(stepItem.anchorId);
        }
      }
    }

    assert.equal(totalStepsCount >= 32, true, `总引导步骤数须 >= 32，实际为 ${String(totalStepsCount)}`);
    assert.equal(totalStepsCount, 34, '应精确覆盖 7 大专题 × 34 个引导步骤');
    assert.equal(declaredAnchorIds.size >= 30, true, '应至少具备 30 个真实 DOM data-tour 锚点');

    //M 2. 校验 filterGuideTopics 的 preferredMode 置顶推荐排序与关键词精准命中步骤。
    const tasksModeOrdered = guideMod.filterGuideTopics('', 'tasks');
    assert.equal(tasksModeOrdered.length, 7);
    assert.equal(tasksModeOrdered[0]?.topic.id, 'tasks-flow');
    assert.equal(tasksModeOrdered[0]?.isRecommendedForMode, true);
    assert.equal(tasksModeOrdered[1]?.topic.id, 'tasks-enum-tags');
    assert.equal(tasksModeOrdered[1]?.isRecommendedForMode, true);
    assert.equal(tasksModeOrdered[2]?.isRecommendedForMode, false);

    const tutorialModeOrdered = guideMod.filterGuideTopics('', 'tutorial');
    assert.equal(tutorialModeOrdered[0]?.topic.id, 'arch-tutorial');
    assert.equal(tutorialModeOrdered[0]?.isRecommendedForMode, true);

    const autoSaveHits = guideMod.filterGuideTopics('自动保存', 'bots');
    assert.equal(
      autoSaveHits.some((hit) => hit.matchedStepIds.includes('tasks-autosave-body')),
      true,
      '搜索“自动保存”应命中 tasks-autosave-body 步骤',
    );

    const userMgmtHits = guideMod.filterGuideTopics('用户管理', 'tasks');
    assert.equal(
      userMgmtHits.some((hit) => hit.topic.id === 'auth-friends' && hit.matchedStepIds.includes('auth-users-mgmt')),
      true,
      '搜索“用户管理”应命中 auth-users-mgmt 步骤',
    );

    const stopHits = guideMod.filterGuideTopics('停止', 'tasks');
    assert.equal(
      stopHits.some((hit) => hit.matchedStepIds.includes('bots-composer-stop')),
      true,
      '搜索“停止”应命中 bots-composer-stop 步骤',
    );

    const dragHits = guideMod.filterGuideTopics('拖拽', 'bots');
    assert.equal(
      dragHits.some((hit) => hit.matchedStepIds.includes('tasks-split-resize')),
      true,
      '搜索“拖拽”应命中 tasks-split-resize 步骤',
    );

    const multiWordAndHits = guideMod.filterGuideTopics('蜂群 写锁', 'workspace');
    assert.equal(multiWordAndHits.length >= 1, true);
    assert.equal(multiWordAndHits[0]?.topic.id, 'workspace-ops');
    assert.equal(multiWordAndHits[0]?.matchedStepIds.includes('ws-swarm-locks'), true);

    assert.equal(guideMod.filterGuideTopics('完全不存在的随机火星词xyz999', 'bots').length, 0);

    //M 3. 校验已完成专题持久化读写、去重、非法专题过滤、损坏 JSON 异常降级与重置清零。
    const originalWindow = globalThis.window;
    const storageMap = new Map<string, string>();
    const mockGuideWindow = {
      localStorage: {
        getItem(key: string): string | null {
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string): void {
          storageMap.set(key, value);
        },
        removeItem(key: string): void {
          storageMap.delete(key);
        },
      },
    };
    try {
      Object.defineProperty(globalThis, 'window', {
        value: mockGuideWindow,
        configurable: true,
        writable: true,
      });

      assert.deepEqual(guideMod.loadCompletedGuideIds(), []);

      const afterFirst = guideMod.markGuideCompleted('overview');
      assert.deepEqual(afterFirst, ['overview']);
      assert.deepEqual(guideMod.markGuideCompleted('overview'), ['overview']);
      assert.deepEqual(guideMod.markGuideCompleted('unknown-topic-id'), ['overview']);

      const afterSecond = guideMod.markGuideCompleted('tasks-flow');
      assert.deepEqual(afterSecond, ['overview', 'tasks-flow']);
      assert.deepEqual(guideMod.loadCompletedGuideIds(), ['overview', 'tasks-flow']);
      assert.equal(storageMap.has(guideMod.COMPLETED_GUIDES_STORAGE_KEY), true);

      //M 模拟 localStorage 损坏或被写入非数组 JSON 时的安全降级。
      storageMap.set(guideMod.COMPLETED_GUIDES_STORAGE_KEY, '{broken-json');
      assert.deepEqual(guideMod.loadCompletedGuideIds(), []);
      storageMap.set(guideMod.COMPLETED_GUIDES_STORAGE_KEY, JSON.stringify({ invalid: true }));
      assert.deepEqual(guideMod.loadCompletedGuideIds(), []);
      storageMap.set(
        guideMod.COMPLETED_GUIDES_STORAGE_KEY,
        JSON.stringify(['tasks-enum-tags', 'ghost-id', 123, 'tasks-enum-tags']),
      );
      assert.deepEqual(guideMod.loadCompletedGuideIds(), ['tasks-enum-tags']);

      assert.deepEqual(guideMod.resetCompletedGuides(), []);
      assert.deepEqual(guideMod.loadCompletedGuideIds(), []);
      assert.equal(storageMap.has(guideMod.COMPLETED_GUIDES_STORAGE_KEY), false);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }

    //M 4. 静态扫描所有 web/*.tsx 源码，确认 GuideData.ts 中每一个 anchorId 都存在真实 data-tour 埋点（零死锚点）。
    const webDir = path.resolve(import.meta.dirname, '..');
    const tsxFiles = fs
      .readdirSync(webDir)
      .filter((entryName) => entryName.endsWith('.tsx'))
      .map((entryName) => path.join(webDir, entryName));

    const discoveredAnchors = new Set<string>();
    const dataTourRe = /data-tour="([a-z0-9-]+)"/gu;
    for (const tsxFilePath of tsxFiles) {
      const tsxText = fs.readFileSync(tsxFilePath, 'utf8');
      for (const hitMatch of tsxText.matchAll(dataTourRe)) {
        const anchorName = hitMatch[1];
        if (anchorName !== undefined) {
          discoveredAnchors.add(anchorName);
        }
      }
    }

    const missingAnchors: string[] = [];
    for (const requiredAnchor of declaredAnchorIds) {
      if (!discoveredAnchors.has(requiredAnchor)) {
        missingAnchors.push(requiredAnchor);
      }
    }
    assert.deepEqual(missingAnchors, [], `以下引导锚点在 web/*.tsx 中缺失 data-tour 属性: ${missingAnchors.join(', ')}`);

    //M 5. 核验 InteractiveGuide.tsx 使用原生 antd.Tour 且 Chat.css 包含双主题聚光灯样式。
    const interactiveGuideSource = fs.readFileSync(path.join(webDir, 'InteractiveGuide.tsx'), 'utf8');
    const chatCssSource = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');
    assert.equal(interactiveGuideSource.includes('antd.Tour'), true, 'InteractiveGuide.tsx 必须基于原生 antd.Tour');
    assert.equal(chatCssSource.includes('.jb-tour-root'), true, 'Chat.css 必须包含 .jb-tour-root 聚光灯样式');
    assert.equal(chatCssSource.includes('.jb-guide-hub'), true, 'Chat.css 必须包含 .jb-guide-hub 目录中心样式');
  });

  void test.it('T-L-01~T-L-02 & NativeShell：四栏拖宽持久化、挤压/覆盖计算与安全链接过滤', () => {
    const originalWindow = globalThis.window;
    const storageMap = new Map<string, string>();
    const mockWindow = {
      location: { href: 'http://127.0.0.1:30186/', pathname: '/' },
      localStorage: {
        getItem(key: string): string | null {
          return storageMap.get(key) ?? null;
        },
        setItem(key: string, value: string): void {
          storageMap.set(key, value);
        },
        removeItem(key: string): void {
          storageMap.delete(key);
        },
      },
    };
    try {
      Object.defineProperty(globalThis, 'window', {
        value: mockWindow,
        configurable: true,
        writable: true,
      });

      // 1. 缺失、损坏与越界配置均安全钳制回合法区间
      assert.deepEqual(apiMod.loadShellColumnPrefs(), {
        leftWidth: 288,
        rightWidth: 296,
        rightMode: 'dock',
      });
      storageMap.set(apiMod.SHELL_COLUMNS_STORAGE_KEY, '{broken');
      assert.deepEqual(apiMod.loadShellColumnPrefs(), {
        leftWidth: 288,
        rightWidth: 296,
        rightMode: 'dock',
      });
      storageMap.set(
        apiMod.SHELL_COLUMNS_STORAGE_KEY,
        JSON.stringify({ leftWidth: 9999, rightWidth: 10, rightMode: 'overlay' }),
      );
      assert.deepEqual(apiMod.loadShellColumnPrefs(), {
        leftWidth: 440,
        rightWidth: 260,
        rightMode: 'overlay',
      });
      apiMod.saveShellColumnPrefs({ leftWidth: 100, rightWidth: 900, rightMode: 'dock' });
      assert.deepEqual(apiMod.loadShellColumnPrefs(), {
        leftWidth: 220,
        rightWidth: 640,
        rightMode: 'dock',
      });

      // 2. 宽屏 1440px 下左右均可 dock 挤压；右栏继续拉宽挤破中间 420px 保底时自动切换 overlay
      const wideDock = apiMod.computeWorkspaceLayoutMetrics({
        workspaceWidth: 1384,
        leftWidth: 288,
        rightWidth: 296,
        rightPanelOpen: true,
        manualRightMode: 'dock',
        isCompactViewport: false,
      });
      assert.equal(wideDock.rightMode, 'dock');
      assert.equal(wideDock.autoOverlay, false);
      assert.equal(wideDock.showLeftHandle, true);
      assert.equal(wideDock.showRightHandle, true);

      const autoOverlay = apiMod.computeWorkspaceLayoutMetrics({
        workspaceWidth: 1120,
        leftWidth: 288,
        rightWidth: 500,
        rightPanelOpen: true,
        manualRightMode: 'dock',
        isCompactViewport: false,
      });
      assert.equal(autoOverlay.rightMode, 'overlay');
      assert.equal(autoOverlay.autoOverlay, true);

      const compactMobile = apiMod.computeWorkspaceLayoutMetrics({
        workspaceWidth: 340,
        leftWidth: 288,
        rightWidth: 296,
        rightPanelOpen: true,
        manualRightMode: 'dock',
        isCompactViewport: true,
      });
      assert.equal(compactMobile.showLeftHandle, false);
      assert.equal(compactMobile.showRightHandle, false);

      // 3. NativeShell 协议安全校验（拦截 javascript/file/mailto/xmpp/ircs，放行 http/https）
      assert.equal(nativeShellMod.resolveSafeHttpTarget('http://127.0.0.1:30098/').ok, true);
      assert.equal(nativeShellMod.resolveSafeHttpTarget('./ctlist/?item=1').ok, true);
      for (const badHref of [
        'javascript:alert(1)',
        ['file', '//localhost/sample.txt'].join(':'),
        'mailto:test@example.com',
        'xmpp:u@example.com',
        'ircs://irc.example.com/room',
      ]) {
        assert.equal(
          nativeShellMod.resolveSafeHttpTarget(badHref).ok,
          false,
          `协议 ${badHref} 必须被拦截`,
        );
      }
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  void test.it('v0.8.030 外部 AI 转发元数据解析、富媒体内联识别、路径沙箱映射与无边框样式回归核验', () => {
    //M 1. 验证 parseRelayPendingMeta 与 formatRelayPendingLabel 身份格式化与字段校验。
    assert.equal(apiMod.parseRelayPendingMeta(undefined), undefined);
    assert.equal(apiMod.parseRelayPendingMeta({ displayName: '缺失 workerId' }), undefined);

    const xiaohePending = apiMod.parseRelayPendingMeta({
      workerId: 'XiaoHe',
      displayName: '萧何',
      helperName: 'XiaoHe',
      kind: 'agr',
      prefixes: ['agr', '萧何'],
      matchedPrefix: 'agr',
      description: 'Antigravity 协同引擎',
      relayMessageId: 42,
      forwardedAt: 1_764_000_000_000,
    });
    assert.notEqual(xiaohePending, undefined);
    assert.equal(apiMod.formatRelayPendingLabel(xiaohePending!), '萧何 (agr · XiaoHe)');

    const hanxinPending = apiMod.parseRelayPendingMeta({
      workerId: 'HanXin-130',
      displayName: '韩信',
      prefixes: ['cc', '韩信'],
      relayMessageId: 7,
      forwardedAt: 1_764_000_001_000,
    });
    assert.notEqual(hanxinPending, undefined);
    assert.equal(apiMod.formatRelayPendingLabel(hanxinPending!), '韩信 (cc · HanXin-130)');

    //M 2. 验证 resolveInboxMediaRequestUrl 对 channels/、已登记工作区、相对路径放行及越界绝对路径拦截。
    const winDefaultWsRoot = ['D:', 'mock-data', 'workspace'].join('\\');
    const nixMediaWsRoot = ['', 'srv', 'jimubots', 'workspaces', 'mediaws'].join('/');
    const winChannelMedia = ['D:', 'mock-data', 'channels', 'feishu', 'inbox', '2026-11-28', 'pic_1.png'].join('\\');
    const winForbiddenPath = ['C:', 'Windows', 'System32', 'secret.png'].join('\\');
    const workspaces: readonly types.WorkspaceProfile[] = [
      { name: 'default', root: winDefaultWsRoot },
      { name: 'mediaws', root: nixMediaWsRoot },
    ];
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: winChannelMedia,
        workspaces,
      }),
      './api/media/inbox?path=channels%2Ffeishu%2Finbox%2F2026-11-28%2Fpic_1.png',
    );
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: `${nixMediaWsRoot}/clips/demo video.mp4`,
        workspaces,
      }),
      './api/media/inbox?path=clips%2Fdemo+video.mp4&workspace=mediaws',
    );
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: 'exports/result.mp3',
        activeWorkspace: 'mediaws',
      }),
      './api/media/inbox?path=exports%2Fresult.mp3&workspace=mediaws',
    );
    const winMediaGenMp3 = ['D:', 'mock-data', 'media-gen', '2026-11-28', 'demo.mp3'].join('\\');
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: 'media-gen/2026-11-28/demo.png',
        workspaces,
        activeWorkspace: 'mediaws',
      }),
      './api/media/inbox?path=media-gen%2F2026-11-28%2Fdemo.png',
    );
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: winMediaGenMp3,
        workspaces,
      }),
      './api/media/inbox?path=media-gen%2F2026-11-28%2Fdemo.mp3',
    );
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: winForbiddenPath,
        workspaces,
      }),
      undefined,
    );
    assert.equal(
      apiMod.resolveInboxMediaRequestUrl({
        rawPath: '../config.yaml',
        workspaces,
      }),
      undefined,
    );

    //M 3. 验证 parseMessageInlineMedia 支持图片/视频/音频/语音标签解析、空格引号路径、附件去重与越界退化。
    const blockedUnixImg = ['', 'etc', 'blocked.png'].join('/');
    const mockVoiceSaved = ['', 'data', 'channels', 'feishu', 'inbox', '2026-11-28', 'voice.opus'].join('/');
    const parsedMixed = apiMod.parseMessageInlineMedia({
      text: [
        '请看截图：[图片] @channels/feishu/inbox/2026-11-28/shot.png',
        '还有视频：[视频 12s] @"workspaces/mediaws/clips/my demo.mp4"',
        '语音：[语音 4s] @channels/feishu/inbox/2026-11-28/voice.opus',
        `越界文件：[图片] @${blockedUnixImg}`,
      ].join('\n'),
      attachments: [
        {
          id: 'att_img_1',
          name: 'shot.png',
          mimeType: 'image/png',
          size: 1024,
          kind: 'image',
          dataUrl: 'data:image/png;base64,AAAA',
        },
        {
          id: 'att_aud_1',
          name: 'voice.opus',
          mimeType: 'audio/opus',
          size: 4096,
          kind: 'file',
          textPreview: `[已落盘：${mockVoiceSaved}]`,
        },
        {
          id: 'att_doc_1',
          name: 'report.pdf',
          mimeType: 'application/pdf',
          size: 8192,
          kind: 'file',
        },
      ],
      workspaces,
    });
    assert.equal(parsedMixed.cleanedText.includes('[图片]'), false);
    assert.equal(parsedMixed.cleanedText.includes('[视频 12s]'), false);
    assert.equal(parsedMixed.cleanedText.includes('[语音 4s]'), false);
    assert.equal(parsedMixed.cleanedText.includes('请看截图：'), true);
    assert.equal(parsedMixed.mediaItems.length, 4);
    assert.equal(parsedMixed.mediaItems[0]?.kind, 'image');
    assert.equal(parsedMixed.mediaItems[0]?.mediaUrl, 'data:image/png;base64,AAAA');
    assert.equal(parsedMixed.mediaItems[1]?.kind, 'video');
    assert.equal(parsedMixed.mediaItems[1]?.durationLabel, '12s');
    assert.equal(
      parsedMixed.mediaItems[1]?.mediaUrl,
      './api/media/inbox?path=workspaces%2Fmediaws%2Fclips%2Fmy+demo.mp4',
    );
    assert.equal(parsedMixed.mediaItems[2]?.kind, 'audio');
    assert.equal(parsedMixed.mediaItems[2]?.durationLabel, '4s');
    assert.equal(parsedMixed.mediaItems[3]?.kind, 'image');
    assert.equal(parsedMixed.mediaItems[3]?.mediaUrl, undefined);
    assert.equal(parsedMixed.fallbackFiles.length, 1);
    assert.equal(parsedMixed.fallbackFiles[0]?.name, 'report.pdf');

    //M 4. 静态核验 Boss #170 重构：消除阻塞式吸底等待条、采用消息级派发胶囊、统一运行态派生与右栏按 Bot 会话页签。
    const webDir = path.resolve(import.meta.dirname, '..');
    const readWebSources = (names: readonly string[]): string =>
      names.map((name) => fs.readFileSync(path.join(webDir, name), 'utf8')).join('\n');
    const mainTsxSource = fs.readFileSync(path.join(webDir, 'Main.tsx'), 'utf8');
    const contextPanelSource = fs.readFileSync(path.join(webDir, 'ContextPanel.tsx'), 'utf8');
    const splitMainBundleSource = readWebSources([
      'Main.tsx',
      'SessionModel.ts',
      'SpokeInvite.ts',
      'BotsSidebar.tsx',
      'BotSessionsTab.tsx',
    ]);
    const chatCssSource = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');
    assert.equal(mainTsxSource.includes('jb-relay-pending-bar'), false, 'Main.tsx 不得再渲染吸底阻塞式外部 AI 等待条');
    assert.equal(mainTsxSource.includes('jb-relay-dispatch-chip'), true, 'Main.tsx 必须渲染消息级派发状态胶囊');
    assert.equal(mainTsxSource.includes('deriveSessionRunState'), true, 'Main.tsx 必须使用统一运行态派生');
    assert.equal(mainTsxSource.includes('jb-session-switcher'), true, 'Main.tsx 必须包含聊天头一键会话切换器');
    assert.equal(mainTsxSource.includes('aria-label="最近会话"'), false, '左栏不得再保留跨 Bot 全局「最近会话」');
    assert.equal(
      mainTsxSource.includes('handleContextSummaryCounts'),
      true,
      'Main.tsx 必须用具名稳定回调接入 onSummaryCountsChange',
    );
    assert.equal(contextPanelSource.includes("'sessions'"), true, 'ContextPanel 必须包含右侧「会话」页签');
    assert.equal(
      splitMainBundleSource.includes('SpokeQuickImportModal'),
      true,
      '前端必须挂载 SpokeQuickImportModal 直接导入弹窗',
    );
    assert.equal(mainTsxSource.includes('TurnMessageMediaBlock'), true, 'Main.tsx 必须包含富媒体内联渲染组件');
    assert.equal(chatCssSource.includes('.jb-relay-dispatch-chip'), true, 'Chat.css 必须包含 .jb-relay-dispatch-chip 样式');
    assert.equal(chatCssSource.includes('.jb-relay-pending-dot'), false, 'Chat.css 不得保留阻塞式脉冲等待动画');
    assert.equal(chatCssSource.includes('.jb-inline-media-audio'), true, 'Chat.css 必须包含音频播放器样式');
    assert.equal(chatCssSource.includes('.jb-inline-media-video'), true, 'Chat.css 必须包含视频播放器样式');
    assert.equal(chatCssSource.includes('.jb-media-fallback-badge'), true, 'Chat.css 必须包含加载失败路径徽章样式');
    assert.equal(chatCssSource.includes('.jb-titlebar'), true, 'Chat.css 必须保留 38px 顶部自绘栏样式');
  });

  void test.it(
    'v0.8.032 四主题体系、毛玻璃开关、插件扩展、多窗广播与 NativeShell /shell/theme 协同',
    async () => {
      const originalWindow = globalThis.window;
      const originalDocument = globalThis.document;
      const originalBroadcastChannel = globalThis.BroadcastChannel;
      const originalFetch = globalThis.fetch;

      const storageMap = new Map<string, string>();
      const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
      const styleProperties = new Map<string, string>();
      const headChildren = new Map<string, { id: string; textContent: string; remove: () => void }>();

      const mockDocElement = {
        dataset: {} as Record<string, string>,
        style: {
          colorScheme: '',
          setProperty(name: string, val: string): void {
            styleProperties.set(name, val);
          },
          getPropertyValue(name: string): string {
            return styleProperties.get(name) ?? '';
          },
        },
      };

      const mockDocument = {
        documentElement: mockDocElement,
        head: {
          appendChild(node: { id: string; textContent: string; remove: () => void }): void {
            headChildren.set(node.id, node);
          },
        },
        getElementById(id: string): { id: string; textContent: string; remove: () => void } | null {
          return headChildren.get(id) ?? null;
        },
        createElement(): { id: string; textContent: string; remove: () => void } {
          const el = {
            id: '',
            textContent: '',
            remove(): void {
              if (el.id.length > 0) {
                headChildren.delete(el.id);
              }
            },
          };
          return el;
        },
      };

      const channelInstances: MockBroadcastChannel[] = [];
      class MockBroadcastChannel {
        readonly name: string;
        onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
        closed = false;

        constructor(name: string) {
          this.name = name;
          channelInstances.push(this);
        }

        postMessage(data: unknown): void {
          for (const peer of channelInstances) {
            if (peer !== this && !peer.closed && peer.name === this.name && peer.onmessage !== null) {
              peer.onmessage({ data } as MessageEvent<unknown>);
            }
          }
        }

        close(): void {
          this.closed = true;
        }
      }

      const fetchRequests: Array<{ readonly url: string; readonly body: string }> = [];
      const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        let url = '';
        if (typeof input === 'string') {
          url = input;
        }
        if (input instanceof URL) {
          url = input.toString();
        }
        if (typeof Request === 'function' && input instanceof Request) {
          url = input.url;
        }
        let bodyText = '';
        if (typeof init?.body === 'string') {
          bodyText = init.body;
        }
        fetchRequests.push({ url, body: bodyText });
        return new Response(
          JSON.stringify({
            ok: true,
            theme: 'dark',
            backdrop: 'acrylic',
            applied: 'win10_fallback',
            degraded: true,
            changed: true,
            reason: 'win10_dwm_acrylic_fallback',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const mockWindow: Record<string, unknown> = {
        __TAURI__: { window: {}, event: {} },
        __JIMUBOTS_SHELL_VERSION__: '0.8.032',
        __JIMUBOTS_SHELL_CONTROL_PORT__: 30185,
        location: { href: 'http://127.0.0.1:30186/', pathname: '/' },
        localStorage: {
          getItem(key: string): string | null {
            return storageMap.get(key) ?? null;
          },
          setItem(key: string, value: string): void {
            storageMap.set(key, value);
          },
          removeItem(key: string): void {
            storageMap.delete(key);
          },
        },
        addEventListener(eventName: string, handler: (ev: unknown) => void): void {
          const list = windowListeners.get(eventName) ?? [];
          list.push(handler);
          windowListeners.set(eventName, list);
        },
      };

      try {
        Object.defineProperty(globalThis, 'window', {
          value: mockWindow,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, 'document', {
          value: mockDocument,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, 'BroadcastChannel', {
          value: MockBroadcastChannel,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, 'fetch', {
          value: mockFetch,
          configurable: true,
          writable: true,
        });

        themeMod.resetThemeSystemForTest();

        // 1. 历史 'light' 键兼容映射到 'pure-white'
        storageMap.set(themeMod.LEGACY_THEME_STORAGE_KEY, 'light');
        assert.equal(themeMod.loadStoredThemeState().theme, 'pure-white');
        storageMap.clear();

        // 2. 默认初始化：dark 实色，挂载 window.jimubotsTheme
        const initial = themeMod.initThemeSystem();
        assert.equal(initial.theme, 'dark');
        assert.equal(initial.glass, false);
        assert.equal(mockDocElement.dataset.theme, 'dark');
        assert.equal(mockDocElement.dataset.glass, 'false');
        assert.equal(mockDocElement.style.colorScheme, 'dark');
        assert.equal(typeof mockWindow.jimubotsTheme, 'object');

        // 3. 四主题切换、AntD Token 与护眼/暖纸阅读主题强制禁用毛玻璃
        themeMod.setThemeMode('claude-warm');
        assert.equal(storageMap.get(themeMod.THEME_STORAGE_KEY), 'claude-warm');
        assert.equal(mockDocElement.style.colorScheme, 'light');
        assert.equal(themeMod.resolveAntdThemeConfig('claude-warm').token.colorPrimary, '#d97757');
        assert.equal(themeMod.resolveAntdThemeConfig('claude-warm').token.colorBgBase, '#faf9f5');

        themeMod.setGlassEnabled(true);
        themeMod.setThemeMode('eyecare-green');
        assert.equal(themeMod.resolveAntdThemeConfig('eyecare-green').token.colorPrimary, '#2f7d57');
        assert.equal(themeMod.resolveAntdThemeConfig('eyecare-green').token.colorBgBase, '#f2f7f3');
        assert.equal(mockDocElement.dataset.theme, 'eyecare-green');
        assert.equal(mockDocElement.dataset.glass, 'false', '护眼主题必须强制关闭毛玻璃半透明');
        assert.equal(
          themeMod.resolveRequestedShellBackdrop(themeMod.getThemeState()),
          'none',
          '护眼主题必须禁止向桌面壳申请透明材质',
        );

        themeMod.setThemeMode('pure-white');
        assert.equal(storageMap.get(themeMod.LEGACY_THEME_STORAGE_KEY), 'light');
        assert.equal(mockDocElement.dataset.glass, 'true');

        // 4. 原生壳子 :30185 /shell/theme 协同与 Win10 降级回传对齐
        themeMod.setThemeMode('dark');
        const syncRes = await themeMod.syncThemeWithNativeShell(themeMod.getThemeState());
        assert.equal(syncRes.ok, true);
        assert.equal(syncRes.backdrop, 'acrylic');
        assert.equal(mockDocElement.dataset.nativeBackdrop, 'acrylic');
        assert.equal(styleProperties.get('--jb-backdrop-mode'), 'acrylic');
        assert.equal(
          fetchRequests.some((r) => r.url === 'http://127.0.0.1:30185/shell/theme'),
          true,
        );

        // 5. BroadcastChannel 跨窗口实时同步
        const peerChannel = new MockBroadcastChannel(themeMod.THEME_BROADCAST_CHANNEL);
        peerChannel.postMessage({
          type: 'theme',
          theme: 'claude-warm',
          glass: false,
          desiredBackdrop: 'none',
          ts: Date.now() + 1000,
          senderId: 'other-window-tester',
        });
        assert.equal(themeMod.getThemeState().theme, 'claude-warm');
        assert.equal(mockDocElement.dataset.theme, 'claude-warm');

        // 6. 主题插件 API：动态注册自定义 CSS Token 并在注销后自动安全回退
        const pluginApi = mockWindow.jimubotsTheme as themeMod.JimubotsThemePluginApi;
        const customDef = pluginApi.registerTheme({
          id: 'ocean-mist',
          label: '海雾深蓝',
          scheme: 'dark',
          cssVars: {
            '--jb-bg-app': '#07131e',
            '--jb-accent': '#38bdf8',
          },
        });
        assert.equal(customDef.id, 'ocean-mist');
        const injectedStyle = mockDocument.getElementById('jb-custom-theme-tokens-style');
        assert.notEqual(injectedStyle, null);
        assert.equal(injectedStyle?.textContent.includes('[data-theme="ocean-mist"]'), true);

        pluginApi.setTheme('ocean-mist');
        assert.equal(mockDocElement.dataset.theme, 'ocean-mist');
        assert.equal(pluginApi.unregisterTheme('ocean-mist'), true);
        assert.equal(themeMod.getThemeState().theme, 'dark');

        themeMod.resetThemeSystemForTest();
      } finally {
        Object.defineProperty(globalThis, 'window', {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, 'document', {
          value: originalDocument,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, 'BroadcastChannel', {
          value: originalBroadcastChannel,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(globalThis, 'fetch', {
          value: originalFetch,
          configurable: true,
          writable: true,
        });
      }
    },
  );

  void test.it('v0.8.032 机器人自定义图标、UI 去黑话极简化检查与 Deploy_Portable 双布局单测', () => {
    //M 1. 机器人自定义图标本地持久化与默认哈希兜底测试
    const originalWindow = globalThis.window;
    const storageMap = new Map<string, string>();
    try {
      Object.defineProperty(globalThis, 'window', {
        value: {
          localStorage: {
            getItem(key: string): string | null {
              return storageMap.get(key) ?? null;
            },
            setItem(key: string, value: string): void {
              storageMap.set(key, value);
            },
            removeItem(key: string): void {
              storageMap.delete(key);
            },
          },
        },
        configurable: true,
        writable: true,
      });

      assert.deepEqual(apiMod.loadBotAvatarMap(), {});
      const fallbackIcon = apiMod.resolveBotAvatarEmoji({ botId: 'bot-alpha', botName: 'Alpha' });
      assert.equal(fallbackIcon.length > 0, true);

      const updatedMap = apiMod.saveBotAvatar({ botId: 'bot-alpha', emoji: '🦊' });
      assert.equal(updatedMap['bot-alpha'], '🦊');
      assert.equal(
        apiMod.resolveBotAvatarEmoji({
          botId: 'bot-alpha',
          botName: 'Alpha',
          customMap: apiMod.loadBotAvatarMap(),
        }),
        '🦊',
      );
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }

    //M 2. Web UI 静态回归检查：标题栏去外部程序胶囊/去 CTList、四主题 CSS、透明回复与开源去黑话
    const webDir = path.resolve(import.meta.dirname, '..');
    const titleBarSource = fs.readFileSync(path.join(webDir, 'TitleBar.tsx'), 'utf8');
    const chatCssSource = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');
    const mainTsxSource = fs.readFileSync(path.join(webDir, 'Main.tsx'), 'utf8');
    const contextPanelSource = fs.readFileSync(path.join(webDir, 'ContextPanel.tsx'), 'utf8');

    assert.equal(titleBarSource.includes('ThemeSwitcherPopover'), true);
    assert.equal(titleBarSource.includes('ExternalProgramsPopover'), true);
    assert.equal(titleBarSource.includes('外部程序'), true);
    assert.equal(titleBarSource.includes('可在设置中配置伴随外部程序'), true);
    assert.equal(titleBarSource.includes('prog.hasProbe === true'), true);
    assert.equal(titleBarSource.includes('外部已运行'), true);
    assert.equal(mainTsxSource.includes('progItem.hasProbe === true'), true);
    assert.equal(mainTsxSource.includes('外部已运行'), true);
    assert.equal(titleBarSource.includes('TITLEBAR_MODE_TABS'), false, '顶栏不得再重复渲染主导航');
    assert.equal(titleBarSource.includes('任务清单'), false, '顶栏主导航已归位左侧 IconRail');
    assert.equal(titleBarSource.includes('外部插件'), false, '顶栏与全局统一表述为外部程序');
    assert.equal(titleBarSource.includes('CTList'), false, '顶栏不得重复出现 CTList 胶囊');

    for (const selector of [
      '[data-theme="dark"]',
      '[data-theme="claude-warm"]',
      '[data-theme="eyecare-green"]',
      '[data-theme="light"],',
      '[data-theme="pure-white"]',
      '[data-glass="true"]',
      'prefers-reduced-transparency',
    ]) {
      assert.equal(chatCssSource.includes(selector), true, `Chat.css 必须包含 ${selector}`);
    }

    assert.equal(apiMod.SHELL_LEFT_WIDTH_BOUNDS.defaultWidth, 288);
    assert.equal(mainTsxSource.includes('用户与访客管理'), true);
    assert.equal(mainTsxSource.includes('+ 新建用户'), true);
    assert.equal(mainTsxSource.includes('jb-rail__modes'), true);
    assert.equal(contextPanelSource.includes('外部插件'), false, '右侧 Bot 工作台已彻底移除外部插件页签');
    assert.equal(contextPanelSource.includes('关联任务'), true);
    assert.equal(contextPanelSource.includes('事件轨迹'), true);
    assert.equal(contextPanelSource.includes('审批'), true);
    assert.equal(contextPanelSource.includes('状态与设置'), true);
    assert.equal(contextPanelSource.includes('模型健康与冷却'), true);

    //M 2.1 全站开源文案防回退守卫：扫描 web/*.ts(x) 与 apps/checklist/*.ts(x)（剔除注释）零内部黑话。
    const checklistDir = path.resolve(webDir, '..', 'apps', 'checklist');
    const sourceTargets: string[] = [];
    for (const dirPath of [webDir, checklistDir]) {
      for (const entryName of fs.readdirSync(dirPath)) {
        if (entryName.endsWith('.ts') || entryName.endsWith('.tsx')) {
          sourceTargets.push(path.join(dirPath, entryName));
        }
      }
    }
    const forbiddenTerms: readonly string[] = [
      '朋友账号',
      '新建朋友',
      '发给朋友',
      '朋友',
      '老板',
      '萧何',
      '韩信',
      '周小灵',
      '安全红军',
      '红军',
      'SEC-01',
      'SEC-02',
      'SEC-03',
      'SEC-04',
      'SEC-05',
      'sec-01',
      'sec-02',
      'sec-03',
      '四件套',
      '\u4f8b\u5982\uff1a\u006c\u0065\u006f\u006e',
      '\u004c\u0065\u006f\u006e',
      "FALLBACK_AUTHOR_NAME = '\u004c\u0065\u006f\u006e'",
      'Claude 暖色',
      'AOBB',
    ];
    for (const filePath of sourceTargets) {
      const rawSource = fs.readFileSync(filePath, 'utf8');
      const stripped = rawSource
        .replace(/\/\*[\s\S]*?\*\//gu, ' ')
        .replace(/(?<![:/])\/\/[^\n]*/gu, ' ');
      const relLabel = path.relative(path.resolve(webDir, '..'), filePath);
      for (const term of forbiddenTerms) {
        assert.equal(
          stripped.includes(term),
          false,
          `${relLabel} 剔除注释后不得再包含内部黑话或私有信息: ${term}`,
        );
      }
      // 校验后端权限角色值 boss_admin 仅允许出现在类型/字段协议判断中，禁止泄露至用户可见文案。
      const protocolSanitized = stripped
        .replace(/rawRole === 'boss_admin'/gu, 'ROLE_CHECK')
        .replace(/role === 'boss_admin'/gu, 'ROLE_CHECK')
        .replace(/role\?\s*:\s*'boss_admin'/gu, 'ROLE_UNION')
        .replace(/AuthAccountRole\s*=\s*'boss_admin'/gu, 'ROLE_UNION')
        .replace(/useState<'boss_admin'/gu, 'ROLE_UNION')
        .replace(/value:\s*'boss_admin'/gu, 'ROLE_OPTION')
        .replace(/boss_admin:\s*\{/gu, 'ROLE_META:');
      assert.equal(
        protocolSanitized.includes('boss_admin'),
        false,
        `${relLabel} 剔除协议角色判定后不得在用户可见文案中暴露 boss_admin`,
      );
    }

    //M 2.2 校验 P0-2 guest/background/peer_ 会话过滤、P0-4 桌面端去重、P1 类型与动态派单节点。
    assert.equal(
      apiMod.isPrimarySelectableSession({ id: 'ses_front_1', kind: 'front' }),
      true,
    );
    assert.equal(
      apiMod.isPrimarySelectableSession({ id: 'ses_guest_1', kind: 'guest' }),
      false,
    );
    assert.equal(
      apiMod.isPrimarySelectableSession({ id: 'ses_bg_1', kind: 'background' }),
      false,
    );
    assert.equal(
      apiMod.isPrimarySelectableSession({ id: 'peer_0011223344', kind: 'front' }),
      false,
    );
    assert.equal(mainTsxSource.includes('api.isPrimarySelectableSession'), true);
    assert.equal(mainTsxSource.includes('nativeShell.isMainNativeWindow()'), true);

    const nativeShellSource = fs.readFileSync(path.join(webDir, 'NativeShell.ts'), 'utf8');
    for (const appliedVal of ["'mica'", "'acrylic'", "'tabbed'", "'none'", "'deferred'", "'fallback'", "'native'"]) {
      assert.equal(nativeShellSource.includes(appliedVal), true, `NativeShell.ts 必须支持 ${appliedVal}`);
    }

    const warmThemeDef = themeMod.getThemeDefinition('claude-warm');
    assert.equal(warmThemeDef.id, 'claude-warm');
    assert.equal(warmThemeDef.label, '暖纸阅读');

    const checklistAppSource = fs.readFileSync(path.join(checklistDir, 'App.tsx'), 'utf8');
    assert.equal(checklistAppSource.includes('QUICK_DISPATCH_TARGETS'), false);
    assert.equal(checklistAppSource.includes('../api/relay/workers'), true);
    assert.equal(checklistAppSource.includes('输入目标节点（例如 @worker-id）'), true);

    //M 3. Deploy_Portable.ts --layout flat（默认向后兼容）与 --layout runtime（清爽目录）真实落盘验证
    const repoRoot = path.resolve(webDir, '..');
    const testScratchRoot = path.join(repoRoot, 'cache', 'tmp', `deploy-test-${String(process.pid)}`);
    fs.rmSync(testScratchRoot, { recursive: true, force: true });
    try {
      const mockRepo = path.join(testScratchRoot, 'mock-repo');
      const mockDist = path.join(mockRepo, 'dist');
      for (const subdir of ['web', 'checklist', 'playground']) {
        const subPath = path.join(mockDist, subdir);
        fs.mkdirSync(subPath, { recursive: true });
        fs.writeFileSync(path.join(subPath, 'index.html'), `<h1>${subdir}</h1>`);
      }
      fs.writeFileSync(path.join(mockDist, 'jimubots.exe'), 'SHELL_STUB');
      fs.writeFileSync(path.join(mockDist, 'jimubots-server.exe'), 'SERVER_STUB');

      const defaultDest = path.join(testScratchRoot, 'out-flat');
      const flatOpts = deployPortableMod.parseDeployArgs({
        args: ['--dest', defaultDest],
        repoRoot: mockRepo,
      });
      assert.equal(flatOpts.layout, 'flat', '默认 layout 必须保持 flat 向后兼容');
      const flatRes = deployPortableMod.deployPortable(flatOpts);
      assert.equal(flatRes.layout, 'flat');
      assert.equal(fs.existsSync(path.join(defaultDest, 'jimubots.exe')), true);
      assert.equal(fs.existsSync(path.join(defaultDest, 'jimubots-server.exe')), true);
      assert.equal(fs.existsSync(path.join(defaultDest, 'web', 'index.html')), true);
      assert.equal(fs.existsSync(path.join(defaultDest, 'dist', 'web', 'index.html')), true);

      // 测试 runtime 布局 + 旧平铺历史残留安全清理 + 受保护 jimubotsData/ 原封不动
      const runtimeDest = path.join(testScratchRoot, 'out-runtime');
      const protectedDataDir = path.join(runtimeDest, 'jimubotsData');
      fs.mkdirSync(protectedDataDir, { recursive: true });
      fs.writeFileSync(path.join(protectedDataDir, 'keep.txt'), 'IMPORTANT_DB');
      fs.writeFileSync(path.join(runtimeDest, 'jimubots-server.exe'), 'OLD_ROOT_SERVER');
      fs.mkdirSync(path.join(runtimeDest, 'web'), { recursive: true });
      fs.mkdirSync(path.join(runtimeDest, 'dist'), { recursive: true });

      const runtimeOpts = deployPortableMod.parseDeployArgs({
        args: ['--dest', runtimeDest, '--layout', 'runtime'],
        repoRoot: mockRepo,
      });
      assert.equal(runtimeOpts.layout, 'runtime');
      const runtimeRes = deployPortableMod.deployPortable(runtimeOpts);
      assert.equal(runtimeRes.layout, 'runtime');
      assert.deepEqual(
        [...runtimeRes.cleanedLegacyEntries].sort(),
        ['dist', 'jimubots-server.exe', 'web'],
      );
      assert.deepEqual(
        fs.readdirSync(runtimeDest).sort(),
        ['jimubots.exe', 'jimubotsData', 'runtime'],
      );
      assert.equal(fs.readFileSync(path.join(protectedDataDir, 'keep.txt'), 'utf8'), 'IMPORTANT_DB');
      assert.equal(fs.existsSync(path.join(runtimeDest, 'runtime', 'jimubots-server.exe')), true);
      assert.equal(fs.existsSync(path.join(runtimeDest, 'runtime', 'web', 'index.html')), true);
      assert.equal(fs.existsSync(path.join(runtimeDest, 'runtime', 'checklist', 'index.html')), true);
      assert.equal(fs.existsSync(path.join(runtimeDest, 'runtime', 'playground', 'index.html')), true);

      assert.throws(() => {
        deployPortableMod.parseDeployArgs({
          args: ['--dest', runtimeDest, '--layout', 'unknown'],
          repoRoot: mockRepo,
        });
      });
    } finally {
      fs.rmSync(testScratchRoot, { recursive: true, force: true });
    }
  });

  void test.it('P1 fetchModelsHealth 正常解析与不可用静默降级单测', async () => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    let mode: 'ok' | '404' | 'throw' = 'ok';

    const mockFetch = async (): Promise<Response> => {
      if (mode === 'throw') {
        throw new Error('network_unreachable');
      }
      if (mode === '404') {
        return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          available: true,
          generatedAt: 1700000000000,
          totalModels: 2,
          activeCooldownCount: 1,
          models: [
            {
              model: 'openai/gpt-5',
              providerId: 'openai',
              modelId: 'gpt-5',
              state: 'healthy',
              totalCalls: 5,
              successCount: 5,
              failureCount: 0,
              consecutiveFailures: 0,
              cooldownUntil: null,
              cooldownRemainingMs: 0,
              lastError: '',
              lastStatusCode: null,
              lastUsedAt: 1700000000000,
              inputTokens: 1200,
              outputTokens: 800,
              totalTokens: 2000,
              usageSource: 'upstream',
              estimatedCost: 0.02,
            },
            {
              model: 'anthropic/sonnet',
              providerId: 'anthropic',
              modelId: 'sonnet',
              state: 'cooldown',
              totalCalls: 3,
              successCount: 1,
              failureCount: 2,
              consecutiveFailures: 2,
              cooldownUntil: 1700000045000,
              cooldownRemainingMs: 45000,
              lastError: 'HTTP 429 rate limited',
              lastStatusCode: 429,
              lastUsedAt: 1700000000000,
              inputTokens: 300,
              outputTokens: 0,
              totalTokens: 300,
              usageSource: 'estimated',
              estimatedCost: 0,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        value: {
          location: { href: 'http://127.0.0.1:30186/', pathname: '/' },
          localStorage: {
            getItem(): string | null {
              return null;
            },
          },
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: mockFetch,
        configurable: true,
        writable: true,
      });

      const okRes = await apiMod.fetchModelsHealth();
      assert.equal(okRes.available, true);
      assert.equal(okRes.totalModels, 2);
      assert.equal(okRes.activeCooldownCount, 1);
      assert.equal(okRes.models.length, 2);
      assert.equal(okRes.models[1]?.state, 'cooldown');

      mode = '404';
      const fallback404 = await apiMod.fetchModelsHealth();
      assert.equal(fallback404.available, false);
      assert.equal(fallback404.models.length, 0);

      mode = 'throw';
      const fallbackThrow = await apiMod.fetchModelsHealth();
      assert.equal(fallbackThrow.available, false);
      assert.equal(fallbackThrow.models.length, 0);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
    }
  });

  void test.it('v0.8.033 Track I + #28：移动端微信风四Tab/全屏聊天、语音转文字与因果架构挂载', async () => {
    //M 1. 纯工具函数测试：语音文本拼接、MediaRecorder MIME 优先挑选与录音计时格式化
    assert.equal(
      apiMod.mergeVoiceTranscriptText({ baseText: '', spokenText: '你好世界' }),
      '你好世界',
    );
    assert.equal(
      apiMod.mergeVoiceTranscriptText({ baseText: '今天天气', spokenText: '真不错' }),
      '今天天气真不错',
    );
    assert.equal(
      apiMod.mergeVoiceTranscriptText({ baseText: 'Hello', spokenText: 'world' }),
      'Hello world',
    );
    assert.equal(
      apiMod.pickSupportedAudioRecorderMimeType((m) => m === 'audio/mp4'),
      'audio/mp4',
    );
    assert.equal(
      apiMod.pickSupportedAudioRecorderMimeType(() => false),
      undefined,
    );
    assert.equal(apiMod.formatAudioRecordingClock(65), '01:05');

    //M 2. apiMod.transcribeAudio 请求契约与 501 STT_NOT_CONFIGURED / 413 结构化错误处理测试
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    let mockMode: 'ok' | '501' | '413' = 'ok';
    let lastReqBody = '';
    let lastReqUrl = '';

    const mockFetch = async (inputUrl: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (typeof inputUrl === 'string') {
        lastReqUrl = inputUrl;
      }
      if (typeof init?.body === 'string') {
        lastReqBody = init.body;
      }
      if (mockMode === '501') {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'STT_NOT_CONFIGURED',
            error: '当前未配置支持语音转文字的供应商，请先在设置中配置语音转写服务',
          }),
          { status: 501, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (mockMode === '413') {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'AUDIO_TOO_LARGE',
            error: '音频大小不能超过 10 MiB',
          }),
          { status: 413, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          text: '请帮我分析今天的代码提交',
          providerId: 'openai',
          model: 'gpt-4o-mini-transcribe',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        value: {
          location: { href: 'http://127.0.0.1:30186/', pathname: '/' },
          localStorage: {
            getItem(): string | null {
              return null;
            },
          },
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: mockFetch,
        configurable: true,
        writable: true,
      });

      const okRes = await apiMod.transcribeAudio({
        audioBase64: 'data:audio/webm;base64,QUJDRA==',
        mimeType: 'audio/webm',
        language: 'zh',
      });
      assert.equal(lastReqUrl, './api/audio/transcribe');
      assert.equal(lastReqBody.includes('"audioBase64"'), true);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.text, '请帮我分析今天的代码提交');
      assert.equal(okRes.providerId, 'openai');

      mockMode = '501';
      await assert.rejects(
        () => apiMod.transcribeAudio({ audioBase64: 'QUJDRA==' }),
        (err: unknown) => err instanceof apiMod.JimuApiError && err.code === 'STT_NOT_CONFIGURED',
      );

      mockMode = '413';
      await assert.rejects(
        () => apiMod.transcribeAudio({ audioBase64: 'QUJDRA==' }),
        (err: unknown) => err instanceof apiMod.JimuApiError && err.statusCode === 413,
      );
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
    }

    //M 3. 主题配色精调与移动端 4 Tab + 语音/拍照 + 因果架构挂载静态合约校验
    const warmThemeDef = themeMod.getThemeDefinition('claude-warm');
    assert.equal(warmThemeDef.previewBg, '#faf9f5');
    assert.equal(warmThemeDef.previewSurface, '#f0eee6');
    assert.equal(warmThemeDef.previewAccent, '#d97757');

    const greenThemeDef = themeMod.getThemeDefinition('eyecare-green');
    assert.equal(greenThemeDef.previewBg, '#f2f7f3');
    assert.equal(greenThemeDef.previewSurface, '#e8f0ea');
    assert.equal(greenThemeDef.previewAccent, '#2f7d57');

    const webDir = path.resolve(import.meta.dirname, '..');
    const composerSrc = fs.readFileSync(path.join(webDir, 'TiptapComposer.tsx'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(webDir, 'Main.tsx'), 'utf8');
    const chatCssSrc = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');

    for (const marker of ['SpeechRecognition', 'webkitSpeechRecognition', 'MediaRecorder', 'transcribeAudio']) {
      assert.equal(composerSrc.includes(marker), true, `TiptapComposer.tsx 必须包含 ${marker}`);
    }
    assert.equal(composerSrc.includes('accept="image/*"'), true);
    assert.equal(composerSrc.includes('PictureOutlined'), true);

    for (const marker of [
      'MobileConversationsPage',
      'MobileSettingsView',
      'mobileChatOpen',
      'CausalArchView',
      '返回会话列表',
    ]) {
      assert.equal(mainSrc.includes(marker), true, `Main.tsx 必须包含 ${marker}`);
    }

    for (const cssMarker of [
      "@import './CausalArch.css';",
      '(max-width: 768px)',
      '.jb-mobile-chats-page',
      '.jb-mobile-settings',
      '.jb-composer__voice-btn',
      '#faf9f5',
      '#f2f7f3',
    ]) {
      assert.equal(chatCssSrc.includes(cssMarker), true, `Chat.css 必须包含 ${cssMarker}`);
    }
  });

  void test.it('v0.8.034 Track L：任务清单默认直达 CTList、三子视角切换与 Checklist 四主题同步', () => {
    //M 1. 验证主路径与独立工作台子路径下 CTList 地址自适应解析
    assert.equal(apiMod.resolveAppRelativeHref('./ctlist/', '/'), './ctlist/');
    assert.equal(apiMod.resolveAppRelativeHref('./ctlist/', '/workbench/'), '../ctlist/');
    assert.equal(
      apiMod.resolveAppRelativeHref('./ctlist/?view=decisions', '/v8/workbench/'),
      '../ctlist/?view=decisions',
    );

    //M 2. 校验 web/Main.tsx 与 web/Chat.css 的任务清单入口统一与子视角切换契约
    const webDir = path.resolve(import.meta.dirname, '..');
    const mainSrc = fs.readFileSync(path.join(webDir, 'Main.tsx'), 'utf8');
    const chatCssSrc = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');

    for (const mainMarker of [
      'resolveCtlistEmbedHref',
      "useState<'ctlist' | 'decisions' | 'pool'>('ctlist')",
      'jb-tasks-unified',
      'jb-tasks-subbar',
      'jb-tasks-iframe',
      '工作清单',
      '待拍板',
      '自动化任务池',
      '新窗口打开',
      "setTasksSubTab('pool')",
      "activeMode === 'tasks' && tasksSubTab === 'pool' && !showMobileSettingsView",
      'handleOpenCtlistWindow(activeCtlistFrameSrc, activeCtlistWindowTitle)',
    ]) {
      assert.equal(mainSrc.includes(mainMarker), true, `Main.tsx 必须包含 ${mainMarker}`);
    }

    for (const cssMarker of [
      '.jb-tasks-unified',
      '.jb-tasks-subbar',
      'height: 36px;',
      '.jb-tasks-subbar__btn',
      '.jb-tasks-host',
      '.jb-tasks-iframe',
    ]) {
      assert.equal(chatCssSrc.includes(cssMarker), true, `Chat.css 必须包含 ${cssMarker}`);
    }

    //M 3. 校验 apps/checklist/App.tsx 与 Checklist.css 的 4 主题同步与变量映射
    const checklistDir = path.resolve(webDir, '..', 'apps', 'checklist');
    const checklistAppSrc = fs.readFileSync(path.join(checklistDir, 'App.tsx'), 'utf8');
    const checklistCssSrc = fs.readFileSync(path.join(checklistDir, 'Checklist.css'), 'utf8');

    for (const appMarker of [
      "type ThemeMode = 'dark' | 'claude-warm' | 'eyecare-green' | 'pure-white'",
      "MAIN_THEME_STORAGE_KEY = 'jb.theme'",
      "LEGACY_MAIN_THEME_STORAGE_KEY = 'jimubots.web.theme'",
      "THEME_BROADCAST_CHANNEL = 'jb-theme'",
      "clean === 'light' || clean === 'pure-white'",
      'document.documentElement.dataset.theme = themeMode',
      "window.addEventListener('storage', handleStorageSync)",
      'new BroadcastChannel(THEME_BROADCAST_CHANNEL)',
      'toBlockThemeMode(themeMode)',
    ]) {
      assert.equal(checklistAppSrc.includes(appMarker), true, `apps/checklist/App.tsx 必须包含 ${appMarker}`);
    }

    for (const cssMarker of [
      '[data-theme="claude-warm"]',
      '#FAF9F5',
      '#F5F4EE',
      '#F0EEE6',
      '#141413',
      '#C25C3A',
      '[data-theme="eyecare-green"]',
      '#F2F7F3',
      '#E8F0EA',
      '#DFECE2',
      '#1B2B20',
      '#2F7D57',
      '[data-theme="pure-white"]',
    ]) {
      assert.equal(checklistCssSrc.includes(cssMarker), true, `apps/checklist/Checklist.css 必须包含 ${cssMarker}`);
    }
  });

  void test.it('v0.8.035：输入框一键 #调试 胶囊、按需倒序轨迹接口与右栏控制条开源去黑话契约', async () => {
    const webDir = path.resolve(import.meta.dirname, '..');
    const composerSrc = fs.readFileSync(path.join(webDir, 'TiptapComposer.tsx'), 'utf8');
    const contextPanelSrc = fs.readFileSync(path.join(webDir, 'ContextPanel.tsx'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(webDir, 'Main.tsx'), 'utf8');
    const chatCssSrc = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');

    //M 1. 验证前端静态 UI 组件、并发竞态护栏与文案契约（含空白态预设录制、窄屏折行与切草稿重置）。
    for (const marker of [
      'enableDebugToggle',
      'jb-composer__debug-pill',
      'data-debug-active',
      '#调试',
      'setDebugTurnEnabled(false)',
    ]) {
      assert.equal(composerSrc.includes(marker), true, `TiptapComposer.tsx 必须包含 ${marker}`);
    }
    for (const marker of [
      '本会话调试录制',
      '清空轨迹',
      'onToggleDebugMode',
      'onClearTrace',
      '已预先开启「本会话调试录制」',
      '日常对话默认不录制详细轨迹以节省存储。点亮输入栏 #调试 或开启上方「本会话调试录制」即可按需追踪。',
    ]) {
      assert.equal(contextPanelSrc.includes(marker), true, `ContextPanel.tsx 必须包含 ${marker}`);
    }
    assert.equal(
      contextPanelSrc.includes('disabled={!sessionReady || !traceProps.pluginAvailable'),
      false,
      'ContextPanel.tsx 空白新会话不应再禁用「本会话调试录制」开关',
    );
    for (const marker of [
      'handleToggleTraceDebugMode',
      'handleClearSessionTrace',
      'fetchSessionTraceMode',
      'pendingNewSessionTraceEnabled',
      'traceFetchAbortRef',
      'traceFetchSeqRef',
      'traceModeEpochRef',
      'rightItem.seq - leftItem.seq',
      'enableDebugToggle={consoleCapabilities.trace}',
    ]) {
      assert.equal(mainSrc.includes(marker), true, `Main.tsx 必须包含 ${marker}`);
    }
    assert.equal(chatCssSrc.includes('.jb-composer__debug-pill[data-debug-active="true"]'), true);
    assert.equal(chatCssSrc.includes('.jb-ops-trace-controls'), true);
    assert.equal(chatCssSrc.includes('flex-wrap: wrap;'), true);

    //M 2. 验证 web/Api.ts 轨迹按需接口与 `debug: true` 透传契约（相对路径 `./api/...`）。
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    const capturedCalls: Array<{ readonly url: string; readonly method: string; readonly body?: string }> = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      let reqUrl = '';
      if (typeof input === 'string') {
        reqUrl = input;
      }
      if (input instanceof URL) {
        reqUrl = input.toString();
      }
      if (typeof Request !== 'undefined' && input instanceof Request) {
        reqUrl = input.url;
      }
      const reqMethod = (init?.method ?? 'GET').toUpperCase();
      let reqBody: string | undefined;
      if (typeof init?.body === 'string') {
        reqBody = init.body;
      }
      capturedCalls.push({ url: reqUrl, method: reqMethod, body: reqBody });

      if (reqUrl.startsWith('./api/trace/events')) {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'ses_v0835_web',
            order: 'desc',
            count: 2,
            latestSeq: 22,
            events: [
              {
                seq: 22,
                sessionId: 'ses_v0835_web',
                eventName: 'session/change',
                kind: 'dispatch',
                source: 'test',
                facts: { state: 'done' },
                changedKeys: ['state'],
                blobHash: null,
                createdAt: 2000,
              },
              {
                seq: 21,
                sessionId: 'ses_v0835_web',
                eventName: 'session/before-model',
                kind: 'dispatch',
                source: 'test',
                facts: { step: 1 },
                changedKeys: ['step'],
                blobHash: null,
                createdAt: 1000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (reqUrl.endsWith('/trace-mode') && reqMethod === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'ses_v0835_web',
            enabled: false,
            recordMode: 'on_demand',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (reqUrl.endsWith('/trace-mode') && reqMethod === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            sessionId: 'ses_v0835_web',
            enabled: true,
            recordMode: 'on_demand',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (reqUrl.endsWith('/trace') && reqMethod === 'DELETE') {
        return new Response(
          JSON.stringify({ ok: true, sessionId: 'ses_v0835_web', deletedCount: 2 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (reqUrl === './api/message/async') {
        return new Response(
          JSON.stringify({
            ok: true,
            accepted: true,
            sessionId: 'ses_v0835_web',
            botId: 'architect',
            botName: '系统架构助手',
            status: 'running',
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    try {
      Object.defineProperty(globalThis, 'window', {
        value: {
          location: { href: 'http://127.0.0.1:30186/', pathname: '/' },
          localStorage: { getItem: (): string | null => null },
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: mockFetch,
        configurable: true,
        writable: true,
      });

      const traceRes = await apiMod.fetchSessionTrace({
        sessionId: 'ses_v0835_web',
        onlyKeyVars: false,
      });
      assert.equal(traceRes.available, true);
      assert.equal(traceRes.latestSeq, 22);
      assert.equal(traceRes.events[0]?.seq, 22);
      assert.equal(
        capturedCalls[0]?.url,
        './api/trace/events?sessionId=ses_v0835_web&order=desc&onlyKeyVars=0&limit=100',
      );

      const modeGet = await apiMod.fetchSessionTraceMode({ sessionId: 'ses_v0835_web' });
      assert.equal(modeGet.available, true);
      assert.equal(modeGet.enabled, false);
      assert.equal(modeGet.recordMode, 'on_demand');

      const modePost = await apiMod.updateSessionTraceMode({ sessionId: 'ses_v0835_web', enabled: true });
      assert.equal(modePost.enabled, true);
      assert.equal(capturedCalls[2]?.body, '{"enabled":true}');

      const clearRes = await apiMod.clearSessionTrace({ sessionId: 'ses_v0835_web' });
      assert.equal(clearRes.ok, true);
      assert.equal(clearRes.deletedCount, 2);
      assert.equal(capturedCalls[3]?.method, 'DELETE');
      assert.equal(capturedCalls[3]?.url, './api/sessions/ses_v0835_web/trace');

      await apiMod.sendMessageAsync({
        bot: 'architect',
        text: '测试开关调试',
        sessionId: 'ses_v0835_web',
        debug: true,
        traceEnabled: true,
      });
      assert.equal(capturedCalls[4]?.url, './api/message/async');
      assert.equal(capturedCalls[4]?.body?.includes('"debug":true'), true);
      assert.equal(capturedCalls[4]?.body?.includes('"traceEnabled":true'), true);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'fetch', {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
    }
  });

  void test.it('ConsoleCapabilities 按 enabledNavs 与 capabilities 门控导航与 20 位有序会话 ID', () => {
    const defaultCaps = consoleCaps.parseConsoleCapabilities(undefined);
    assert.deepEqual(defaultCaps.enabledNavs, ['bots', 'tasks', 'workspace', 'tutorial']);
    assert.equal(defaultCaps.tasks, true);
    assert.equal(defaultCaps.trace, true);

    const botsOnlyCaps = consoleCaps.parseConsoleCapabilities({
      ok: true,
      enabledNavs: ['bots'],
      capabilities: {
        bots: true,
        tasks: false,
        workspace: false,
        arch: false,
        settings: true,
        guide: true,
        theme: true,
        trace: false,
        approvals: false,
        userMgmt: false,
      },
    } as unknown as types.HealthResponse);
    assert.deepEqual(botsOnlyCaps.enabledNavs, ['bots']);
    assert.equal(botsOnlyCaps.tasks, false);
    assert.equal(botsOnlyCaps.workspace, false);
    assert.equal(botsOnlyCaps.arch, false);
    assert.equal(botsOnlyCaps.settings, true);
    assert.equal(botsOnlyCaps.guide, true);
    assert.equal(botsOnlyCaps.theme, true);
    assert.equal(botsOnlyCaps.trace, false);

    const visibleTopics = consoleCaps.filterGuideTopicsByCapabilities(guideMod.GUIDE_TOPICS, botsOnlyCaps);
    assert.equal(visibleTopics.length > 0, true);
    assert.equal(visibleTopics.every((item) => item.mode === 'bots'), true);

    const sid = consoleCaps.createTimeOrderedSessionId();
    assert.match(sid, /^\d{20}$/u);
  });
});
