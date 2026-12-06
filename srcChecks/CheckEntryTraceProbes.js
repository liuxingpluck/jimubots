// @ts-check
/**
 * 积木 AI 会话入站第 0 步入口轨迹探针（供 CheckRuntimeProbes.js 调用）：
 * 验证 POST /api/message/async 与 POST /api/workspaces/:id/sessions 产生的
 * logs/sessions/<sessionId>.log 首行必含 [ENTRY] 真实入口端点、相对源码位置与经过函数链，
 * 且绝不暴露任何宿主机绝对路径。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as feishuSecurityProbes from './CheckFeishuSecurityProbes.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 校验绝对路径泄密正则（匹配 Windows 盘符、UNC 与常见 POSIX 根目录绝对路径）。 */
const HOST_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|tmp|root|mnt|private)\/)/u;

/**
 * 断言会话切片日志首行与 HTTP 日志响应满足 [ENTRY] 格式契约且零宿主机路径泄漏。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly sessionId: string,
 *   readonly tempDir: string,
 *   readonly expectedEndpoint: string,
 *   readonly expectedLocPrefix: string,
 *   readonly expectedChainParts: readonly string[],
 *   readonly errors: string[],
 * }} input 校验目标参数与错误数组。
 */
async function 断言入口首行轨迹(input) {
  const { app, fastify, sessionId, tempDir, errors } = input;
  if (!/^\d{20}$/u.test(sessionId)) {
    errors.push(`[入口轨迹探针] 非法 sessionId=${sessionId} (${input.expectedEndpoint})`);
    return;
  }

  const slicePath = app.bus.RunSilent(() =>
    app.bus.CallFn({
      from: 'check',
      plugin: 'sessions',
      fn: 'getLogPath',
      args: [sessionId],
      reason: '自检：经 sessions.getLogPath 读取单会话切片日志路径',
    }),
  );
  if (slicePath.length === 0 || !fs.existsSync(slicePath)) {
    errors.push(`[入口轨迹探针] 缺失会话切片日志 (${input.expectedEndpoint}): ${sessionId}`);
    return;
  }

  const diskText = fs.readFileSync(slicePath, 'utf8');
  const diskLines = diskText.trim().split(/\r?\n/u);
  const firstLine = diskLines[0];
  if (firstLine === undefined) {
    errors.push(`[入口轨迹探针] 切片日志首行为空 (${input.expectedEndpoint})`);
    return;
  }

  const checks = [
    '[ENTRY]',
    input.expectedEndpoint,
    input.expectedLocPrefix,
    ...input.expectedChainParts,
  ];
  for (const token of checks) {
    if (!firstLine.includes(token)) {
      errors.push(`[入口轨迹首行缺失] ${input.expectedEndpoint} 首行未含 "${token}"，实际：${firstLine}`);
    }
  }
  if (diskText.includes(tempDir) || diskText.includes(process.cwd()) || HOST_ABS_PATH_RE.test(diskText)) {
    errors.push(`[入口轨迹宿主机路径泄漏] ${input.expectedEndpoint} 切片日志含绝对路径`);
  }

  const httpLogRes = await fastify.inject({ method: 'GET', url: `/api/sessions/${sessionId}/log` });
  const httpLogJson = recordUtils.toPlainObject(JSON.parse(httpLogRes.body));
  const httpLines = httpLogJson.lines;
  /** @type {unknown} */
  let httpFirst;
  if (Array.isArray(httpLines)) {
    httpFirst = httpLines[0];
  }
  if (
    httpLogRes.statusCode !== 200
    || typeof httpFirst !== 'string'
    || !httpFirst.includes('[ENTRY]')
    || !httpFirst.includes(input.expectedEndpoint)
  ) {
    errors.push(`[入口轨迹接口异常] GET /api/sessions/${sessionId}/log 首行未含 [ENTRY]：${httpLogRes.body}`);
  }
  if (
    httpLogRes.body.includes(tempDir)
    || httpLogRes.body.includes(process.cwd())
    || HOST_ABS_PATH_RE.test(httpLogRes.body)
  ) {
    errors.push(`[入口轨迹接口宿主机路径泄漏] GET /api/sessions/${sessionId}/log 含绝对路径`);
  }
}

/**
 * 实测通过 HTTP 对话接口与工作区会话接口生成的切片日志首行必含真实 [ENTRY] 入口轨迹且零宿主机路径泄漏。
 * 建议英文：checkInboundEntryTrace
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 实例回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function 检查入站入口轨迹(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-entry-trace-'));
  const sampleYaml = [
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: probe-key',
    '    models: [m1]',
    'bots:',
    '  - id: demo-bot',
    '    name: 入口探针助手',
    '    model: demo/m1',
    '    workspace: default',
    '  - id: chat-bot',
    '    name: 同步探针助手',
    '    model: demo/m1',
    '    workspace: default',
  ].join('\n');

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: sampleYaml,
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });

  try {
    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'answerEntryTraceProbe',
      reason: '自检：确定性回答入口轨迹探针消息',
      handler: (req) => {
        req.answer = { text: 'entry-probe-ok', toolCalls: [] };
      },
    });
    const fastify = input.getFastify(app.ctx);

    const asyncRes = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '入口追踪异步测试', botId: 'demo-bot' },
    });
    const asyncJson = recordUtils.toPlainObject(JSON.parse(asyncRes.body));
    const asyncSid = recordUtils.readStringField({ record: asyncJson, keys: ['sessionId'] });
    await 断言入口首行轨迹({
      app,
      fastify,
      sessionId: asyncSid,
      tempDir,
      expectedEndpoint: 'POST /api/message/async',
      expectedLocPrefix: 'plugins/ch_web_api/SessionRoutes.js:',
      expectedChainParts: ['SessionRoutes.postMessageAsync', 'bots.receiveMessage'],
      errors: input.errors,
    });

    const chatRes = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '入口追踪异步二号测试', botId: 'chat-bot' },
    });
    const chatJson = recordUtils.toPlainObject(JSON.parse(chatRes.body));
    const chatSid = recordUtils.readStringField({ record: chatJson, keys: ['sessionId'] });
    await 断言入口首行轨迹({
      app,
      fastify,
      sessionId: chatSid,
      tempDir,
      expectedEndpoint: 'POST /api/message/async',
      expectedLocPrefix: 'plugins/ch_web_api/SessionRoutes.js:',
      expectedChainParts: ['SessionRoutes.postMessageAsync', 'bots.receiveMessage'],
      errors: input.errors,
    });

    const wsRes = await fastify.inject({
      method: 'POST',
      url: '/api/workspaces/default/sessions',
      payload: { text: '入口追踪工作区测试', kind: 'front', botId: 'demo-bot' },
    });
    const wsJson = recordUtils.toPlainObject(JSON.parse(wsRes.body));
    const wsSid = recordUtils.readStringField({ record: wsJson, keys: ['sessionId'] });
    await 断言入口首行轨迹({
      app,
      fastify,
      sessionId: wsSid,
      tempDir,
      expectedEndpoint: 'POST /api/workspaces/:workspaceId/sessions',
      expectedLocPrefix: 'plugins/ch_web_api/WorkspaceRoutes.js:',
      expectedChainParts: ['WorkspaceRoutes.postWorkspaceSession', 'workspaces.startOrForkSession'],
      errors: input.errors,
    });
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  await 检查飞书入站入口轨迹({ errors: input.errors, getFastify: input.getFastify });
}

/**
 * 验证飞书渠道入站（FEISHU im.message.receive_v1）产生的切片日志首行同样含 [ENTRY] 真实入口与函数链。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 */
async function 检查飞书入站入口轨迹(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-feishu-entry-'));
  /** @type {{ inboundFn?: (ev: unknown) => unknown }} */
  const hook = { inboundFn: undefined };
  const ownerOid = 'ou_entry_owner';
  const feishuYaml = [
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: probe-key',
    '    models: [m1]',
    'bots:',
    '  - id: demo-bot',
    '    name: 飞书入口探针助手',
    '    model: demo/m1',
    '    workspace: default',
    'channels:',
    '  feishu:',
    '    enabled: true',
    `    owner_open_ids: [${ownerOid}]`,
    '    apps:',
    '      - app_id: cli_a8888entryprobe',
    '        app_secret: sec_entry_probe',
    '        bot_id: demo-bot',
  ].join('\n');

  /** @type {import('../src/plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory} */
  const sdkFactory = {
    async createClient() {
      return /** @type {import('@larksuiteoapi/node-sdk').Client} */ (/** @type {unknown} */ ({
        request: async () => ({ bot: { open_id: 'ou_bot_entry' } }),
        im: {
          v1: {
            message: {
              reply: async () => ({ code: 0, data: { message_id: 'om_r_entry' } }),
              create: async () => ({ code: 0, data: { message_id: 'om_c_entry' } }),
            },
            messageReaction: {
              create: async () => ({ data: { reaction_id: 'rx_entry' } }),
              delete: async () => undefined,
            },
          },
        },
      }));
    },
    async createDispatcher() {
      return {
        register(handlers) {
          hook.inboundFn = handlers['im.message.receive_v1'];
        },
      };
    },
    async createWsClient(opts) {
      return {
        async start() {
          if (typeof opts.onReady === 'function') {
            Reflect.apply(opts.onReady, undefined, []);
          }
        },
        close() { /* 离线释放 */ },
      };
    },
  };

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: feishuYaml,
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
    feishu: { autoConnect: true, sdkFactory },
  });

  try {
    const ready = await botsProbes.等待条件({ timeoutMs: 2000, check: () => hook.inboundFn !== undefined });
    const emitInbound = hook.inboundFn;
    if (!ready || emitInbound === undefined) {
      input.errors.push('[飞书入口轨迹探针] WS 入站监听未就绪');
      return;
    }

    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'answerFeishuEntryProbe',
      reason: '自检：确定性回答飞书入口轨迹探针消息',
      handler: (req) => {
        req.answer = { text: 'feishu-entry-ok', toolCalls: [] };
      },
    });

    emitInbound(feishuSecurityProbes.makeSecurityInboundEvent({
      messageId: 'om_entry_trace_1',
      chatId: 'oc_entry_p2p',
      chatType: 'p2p',
      senderOpenId: ownerOid,
      messageType: 'text',
      content: '{"text":"飞书入口追踪验证"}',
    }));

    const hasSession = await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => {
        const list = app.bus.CallFn({
          from: 'check',
          plugin: 'sessions',
          fn: 'list',
          args: [],
          reason: '轮询飞书入口探针会话是否完成',
        });
        return list.some((s) => s.state === 'done');
      },
    });
    const sessions = app.bus.CallFn({
      from: 'check',
      plugin: 'sessions',
      fn: 'list',
      args: [],
      reason: '读取飞书入口探针创建的会话编号',
    });
    if (!hasSession || sessions.length === 0) {
      input.errors.push('[飞书入口轨迹探针] 飞书入站会话未在 3 秒内完成');
      return;
    }

    const fastify = input.getFastify(app.ctx);
    await 断言入口首行轨迹({
      app,
      fastify,
      sessionId: sessions[0].id,
      tempDir,
      expectedEndpoint: 'FEISHU im.message.receive_v1',
      expectedLocPrefix: 'plugins/ch_feishu/Index.js:',
      expectedChainParts: ['ch_feishu.handleInboundEvent', 'bots.receiveMessage'],
      errors: input.errors,
    });
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
