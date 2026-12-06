// @ts-check
/**
 * 积木 AI 全链路 thinkingEffort、model-runner HTTP 400 降级、create_work_session 默认 high
 * 及人类可读会话审计 Markdown 文档自检总入口（供 Check_App.ts 调用）。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as harnessPrompt from '../src/plugins/bots/HarnessPrompt.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as modelCapProbes from './CheckModelCapabilitiesProbes.js';
import * as readableDocProbes from './CheckReadableDocProbes.js';

/**
 * 启动本地 OpenAI 兼容测试 HTTP 服务：记录每次请求的 reasoning_effort，并在指定场景返回 400 验证剥离降级。
 * @param {(input: {
 *   readonly reqIndex: number,
 *   readonly body: Record<string, unknown>,
 * }) => { readonly status: number, readonly json: Record<string, unknown> }} responder 请求处理器。
 */
async function startLocalOpenAiServer(responder) {
  /** 累计收到的模型请求体列表 @type {Array<Record<string, unknown>>} */
  const seenPayloads = [];
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (/** @type {unknown} */ chunk) => {
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk);
        return;
      }
      if (typeof chunk === 'string') {
        chunks.push(Buffer.from(chunk, 'utf8'));
      }
    });
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsed = recordUtils.toPlainObject(JSON.parse(rawBody));
      seenPayloads.push(parsed);
      const outcome = responder({ reqIndex: seenPayloads.length, body: parsed });
      res.writeHead(outcome.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(outcome.json));
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { server, port: addr.port, seenPayloads };
}

/**
 * 筛选出非标题提炼器的正式对话上游请求（避免前序异步标题请求干扰请求数组索引）。
 * @param {{ readonly payloads: readonly Record<string, unknown>[], readonly marker: string }} input 请求列表与用户标识词。
 * @returns {Array<Record<string, unknown>>} 匹配该用户轮次的上游请求数组。
 */
function pickTurnPayloads(input) {
  return input.payloads.filter((payload) => {
    if (!Array.isArray(payload.messages)) return false;

    return payload.messages.some((rawMsg) => {
      const msg = recordUtils.toPlainObject(rawMsg);
      return msg.role === 'user' && msg.content === input.marker;
    });
  });
}

/**
 * 构造探针用 config.yaml（指向本地测试端口，配置默认工作区与演示机器人）。
 * @param {number} port 本地 HTTP 服务端口。
 * @returns {string} 完整的配置 YAML 文本。
 */
function buildTestYaml(port) {
  return [
    'server:',
    '  token: probe-secret-token-thinking',
    'providers:',
    '  local:',
    '    api: openai-completions',
    `    base_url: http://127.0.0.1:${String(port)}/v1`,
    '    api_key: local-k',
    '    models: [m1]',
    'workspaces:',
    '  ws-think:',
    '    name: 思考强度测试区',
    '    default_bot_id: demo-bot',
    'bots:',
    '  - id: demo-bot',
    '    name: 测试助手',
    '    model: local/m1',
    '    workspace: ws-think',
  ].join('\n');
}

//==========================================================
//  1. 验证 model-runner 思考档位映射与 HTTP 400 自动剥离重试
//==========================================================

/**
 * 验证全档位 reasoning_effort 透传（off->none、xhigh/max/ultra 原样透传、default 省略）与 HTTP 400 自动剥离降级。
 * @param {string[]} errors 错误收集数组。
 */
async function checkModelRunnerReasoningAndFallback(errors) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-think-model-'));
  let rejectUnsupportedReasoning = false;
  const srv = await startLocalOpenAiServer((ctx) => {
    if (rejectUnsupportedReasoning && Object.hasOwn(ctx.body, 'reasoning_effort')) {
      return {
        status: 400,
        json: { error: { message: 'unknown field: reasoning_effort is not supported on this model' } },
      };
    }
    return {
      status: 200,
      json: { choices: [{ message: { role: 'assistant', content: '上游已收到请求', tool_calls: [] } }] },
    };
  });
  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: buildTestYaml(srv.port),
    logDir: '',
    consoleLog: false,
  });
  try {
    /**
     * 各思考档位测试用例清单。
     * @type {readonly {
     *   readonly effort: import('../src/types/Types.ts').ThinkingEffort,
     *   readonly expected?: string,
     * }[]}
     */
    const cases = [
      { effort: 'default', expected: undefined },
      { effort: 'none', expected: 'none' },
      { effort: 'off', expected: 'none' },
      { effort: 'low', expected: 'low' },
      { effort: 'medium', expected: 'medium' },
      { effort: 'high', expected: 'high' },
      { effort: 'xhigh', expected: 'xhigh' },
      { effort: 'max', expected: 'max' },
      { effort: 'ultra', expected: 'ultra' },
    ];
    for (const item of cases) {
      const marker = `档位-${item.effort}`;
      const sess = app.bus.CallFn({
        from: 'check',
        plugin: 'sessions',
        fn: 'create',
        args: [{ model: 'local/m1', thinkingEffort: item.effort, meta: { botId: 'demo-bot' } }],
        reason: '自检：验证 thinkingEffort 各档位透传上游参数',
      });
      sess.send(marker);
      const row = await sess.run();
      if (row.state !== 'done') {
        errors.push(`[model-runner 档位运行失败] effort=${item.effort} reply=${row.reply}`);
      }
      const matched = pickTurnPayloads({ payloads: srv.seenPayloads, marker });
      const sent = matched[0];
      if (sent === undefined || sent.reasoning_effort !== item.expected) {
        errors.push(
          `[reasoning_effort 映射错误] effort=${item.effort}`
            + ` expected=${String(item.expected)} actual=${String(sent && sent.reasoning_effort)}`,
        );
      }
    }

    rejectUnsupportedReasoning = true;
    const fallbackSess = app.bus.CallFn({
      from: 'check',
      plugin: 'sessions',
      fn: 'create',
      args: [{ model: 'local/m1', thinkingEffort: 'high', meta: { botId: 'demo-bot' } }],
      reason: '自检：验证上游 400 不支持 reasoning_effort 时自动剥离重试 1 次',
    });
    fallbackSess.send('测试 400 降级');
    const fallbackRow = await fallbackSess.run();
    const sentPair = pickTurnPayloads({ payloads: srv.seenPayloads, marker: '测试 400 降级' });
    if (
      fallbackRow.state !== 'done'
      || sentPair.length !== 2
      || sentPair[0].reasoning_effort !== 'high'
      || Object.hasOwn(sentPair[1], 'reasoning_effort')
    ) {
      errors.push(`[400 自动降级失败] state=${fallbackRow.state} reqs=${JSON.stringify(sentPair)}`);
    }
  } finally {
    await app.close();
    await new Promise((resolve) => srv.server.close(() => resolve(undefined)));
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

//==========================================================
//  2. 验证 HTTP/Workspaces/Channel/create_work_session 与跨重启持久化
//==========================================================

/**
 * 校验 create_work_session 默认 high、合法档位透传与非法回退，以及提示词规则覆盖段同步状态。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly errors: string[] }} input 应用与错误收集。
 */
async function checkWorkDelegationAndPromptRule(input) {
  const { app, errors } = input;
  if (!harnessPrompt.JIMU_OVERRIDE_PROMPT.includes('【前后台会话分工与思考强度规则】')) {
    errors.push('[系统提示词规则缺失] JIMU_OVERRIDE_PROMPT 未包含前后台分工与思考强度规则');
  }

  /** @type {Array<{ readonly childId: string, readonly effort: unknown }>} */
  const workCreations = [];
  app.bus.On({
    module: 'check-probe',
    event: 'session/before-model',
    handlerName: 'driveWorkEffortProbe',
    reason: '自检：模拟 front 多次调用 create_work_session 验证默认 high 与显式档位',
    handler: (req) => {
      if (req.session.row.kind === 'work') {
        workCreations.push({
          childId: req.session.row.id,
          effort: req.session.读取扩展数据('thinkingEffort'),
        });
        req.answer = { text: '子会话完成', toolCalls: [] };
        return;
      }
      if (!req.messages.some((m) => m.role === 'toolResult')) {
        req.answer = {
          text: '',
          toolCalls: [
            { id: 'cw_def', name: 'create_work_session', arguments: { task: '默认档任务' } },
            { id: 'cw_max', name: 'create_work_session', arguments: { task: '极难任务', thinkingEffort: 'max' } },
            { id: 'cw_bad', name: 'create_work_session', arguments: { task: '非法回退', thinkingEffort: 'default' } },
          ],
        };
        return;
      }
      req.answer = { text: '全部子会话已汇总', toolCalls: [] };
    },
  });

  const frontSess = botsProbes.创建会话({ app, botId: 'demo-bot', channel: 'web' });
  frontSess.写入扩展数据({ key: 'workspace', value: 'ws-think' });
  frontSess.send('测试后台派生思考强度');
  const finalRow = await frontSess.run();
  if (finalRow.state !== 'done' || workCreations.length !== 3) {
    errors.push(`[create_work_session 派生失败] state=${finalRow.state} count=${String(workCreations.length)}`);
    return;
  }

  const defResult = frontSess.messages.find((m) => m.toolCallId === 'cw_def');
  const maxResult = frontSess.messages.find((m) => m.toolCallId === 'cw_max');
  const badResult = frontSess.messages.find((m) => m.toolCallId === 'cw_bad');
  if (
    workCreations[0].effort !== 'high'
    || workCreations[1].effort !== 'max'
    || workCreations[2].effort !== 'high'
    || defResult === undefined
    || !defResult.text.includes('思考强度：high')
    || maxResult === undefined
    || !maxResult.text.includes('思考强度：max')
    || badResult === undefined
    || !badResult.text.includes('思考强度：high')
  ) {
    errors.push(`[create_work_session 思考强度异常] created=${JSON.stringify(workCreations)}`);
  }
}

/**
 * 校验 HTTP/工作区/Channel 入参透传、全部 5 个 GET 端点透出及跨重启持久保留。
 * @param {string[]} errors 错误收集数组。
 */
async function checkHttpPersistenceAndAllGets(errors) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-think-http-'));
  const srv = await startLocalOpenAiServer(() => ({
    status: 200,
    json: { choices: [{ message: { role: 'assistant', content: '收到并处理完成', tool_calls: [] } }] },
  }));
  const cfgYaml = buildTestYaml(srv.port);

  /** @type {string} */
  let asyncMaxSid = '';
  /** @type {string} */
  let wsMedSid = '';
  try {
    const app1 = await mainEntry.createApp({
      dataDir: tempDir,
      configYaml: cfgYaml,
      logDir: '',
      consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      const fastify1 = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
        /** @type {unknown} */ (app1.ctx.get('webApi'))
      ).getFastifyForTest();

      const asyncMaxRes = await fastify1.inject({
        method: 'POST',
        url: '/api/message/async',
        payload: { text: '测试 max 思考强度', botId: 'demo-bot', thinkingEffort: 'max' },
      });
      const asyncMaxJson = recordUtils.toPlainObject(JSON.parse(asyncMaxRes.body));
      asyncMaxSid = recordUtils.readStringField({ record: asyncMaxJson, keys: ['sessionId'] });
      if (asyncMaxRes.statusCode !== 202 || asyncMaxJson.thinkingEffort !== 'max') {
        errors.push(`[async max 失败] status=${String(asyncMaxRes.statusCode)} body=${asyncMaxRes.body}`);
      }

      const asyncInvalidRes = await fastify1.inject({
        method: 'POST',
        url: '/api/message/async',
        payload: { text: '测试非法强度回退', botId: 'demo-bot', thinkingEffort: 'super-x' },
      });
      const asyncInvalidJson = recordUtils.toPlainObject(JSON.parse(asyncInvalidRes.body));
      if (asyncInvalidRes.statusCode !== 202 || asyncInvalidJson.thinkingEffort !== 'default') {
        errors.push(`[async 非法档位回退失败] body=${asyncInvalidRes.body}`);
      }

      const wsMedRes = await fastify1.inject({
        method: 'POST',
        url: '/api/workspaces/ws-think/sessions',
        payload: { text: '工作区 medium 强度测试', botId: 'demo-bot', thinkingEffort: 'medium' },
      });
      const wsMedJson = recordUtils.toPlainObject(JSON.parse(wsMedRes.body));
      wsMedSid = recordUtils.readStringField({ record: wsMedJson, keys: ['sessionId'] });
      if (wsMedRes.statusCode !== 202 || wsMedJson.thinkingEffort !== 'medium') {
        errors.push(`[工作区创建 thinkingEffort 失败] body=${wsMedRes.body}`);
      }

      const [tamperA, diffEffortB] = await Promise.all([
        app1.bus.CallFn({
          from: 'check',
          plugin: 'bots',
          fn: 'receiveMessage',
          args: [{
            channel: 'feishu', botId: 'demo-bot', sender: 'u1', model: 'local/m1',
            mergeKey: 'k1', thinkingEffort: 'low', metadata: { thinkingEffort: 'off' }, text: 'A',
          }],
          reason: '自检：校验 metadata 禁止篡改 thinkingEffort',
        }),
        app1.bus.CallFn({
          from: 'check',
          plugin: 'bots',
          fn: 'receiveMessage',
          args: [{
            channel: 'feishu', botId: 'demo-bot', sender: 'u1', model: 'local/m1',
            mergeKey: 'k1', thinkingEffort: 'high', text: 'B',
          }],
          reason: '自检：校验不同 thinkingEffort 不合帧',
        }),
      ]);
      await Promise.all([tamperA.turn.runResult, diffEffortB.turn.runResult]);
      if (
        tamperA.turn.session.读取扩展数据('thinkingEffort') !== 'low'
        || tamperA.turn.session.row.id === diffEffortB.turn.session.row.id
      ) {
        errors.push('[ChannelInbox thinkingEffort 防篡改或合帧隔离失效]');
      }

      const settled = await botsProbes.等待条件({
        timeoutMs: 4000,
        check: () => {
          const s1 = botsProbes.读取会话({ app: app1, sessionId: asyncMaxSid });
          const s2 = botsProbes.读取会话({ app: app1, sessionId: wsMedSid });
          return s1 !== undefined && s1.row.state === 'done' && s2 !== undefined && s2.row.state === 'done';
        },
      });
      if (!settled) {
        errors.push('[HTTP 思考强度会话未收敛]');
      }

      await checkWorkDelegationAndPromptRule({ app: app1, errors });
    } finally {
      await app1.close();
    }

    const app2 = await mainEntry.createApp({
      dataDir: tempDir,
      configYaml: cfgYaml,
      logDir: '',
      consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      const fastify2 = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
        /** @type {unknown} */ (app2.ctx.get('webApi'))
      ).getFastifyForTest();

      const botMsgsRes = await fastify2.inject({ method: 'GET', url: '/api/bots/demo-bot/messages?limit=50' });
      const sessionsRes = await fastify2.inject({ method: 'GET', url: '/api/sessions?limit=50' });
      const detailRes = await fastify2.inject({ method: 'GET', url: `/api/sessions/${asyncMaxSid}` });
      const globalMapRes = await fastify2.inject({ method: 'GET', url: '/api/sessions/map?limit=50' });
      const wsMapRes = await fastify2.inject({ method: 'GET', url: '/api/workspaces/ws-think/sessions/map?limit=50' });

      const botMsgs = /** @type {Array<Record<string, unknown>>} */ (
        recordUtils.toPlainObject(JSON.parse(botMsgsRes.body)).messages
      );
      const sessList = /** @type {Array<Record<string, unknown>>} */ (
        recordUtils.toPlainObject(JSON.parse(sessionsRes.body)).sessions
      );
      const detailSess = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(detailRes.body)).session);
      const gNodes = /** @type {Array<Record<string, unknown>>} */ (
        recordUtils.toPlainObject(JSON.parse(globalMapRes.body)).nodes
      );
      const wNodes = /** @type {Array<Record<string, unknown>>} */ (
        recordUtils.toPlainObject(JSON.parse(wsMapRes.body)).nodes
      );

      const hitBotMsg = botMsgs.find((m) => m.sessionId === asyncMaxSid);
      const hitSessItem = sessList.find((s) => s.id === asyncMaxSid);
      const hitGNode = gNodes.find((n) => n.id === asyncMaxSid);
      const hitWNode = wNodes.find((n) => n.id === wsMedSid);
      if (
        hitBotMsg === undefined || hitBotMsg.thinkingEffort !== 'max'
        || hitSessItem === undefined || hitSessItem.thinkingEffort !== 'max'
        || detailSess.thinkingEffort !== 'max'
        || hitGNode === undefined || hitGNode.thinkingEffort !== 'max'
        || hitWNode === undefined || hitWNode.thinkingEffort !== 'medium'
      ) {
        errors.push('[5 个 GET 接口 thinkingEffort 透出或冷重启持久化不一致]');
      }

      const followRes = await fastify2.inject({
        method: 'POST',
        url: `/api/sessions/${asyncMaxSid}/messages`,
        payload: { text: '第二轮切换思考强度为 low', thinkingEffort: 'low' },
      });
      const followJson = recordUtils.toPlainObject(JSON.parse(followRes.body));
      if (followRes.statusCode !== 202 || followJson.thinkingEffort !== 'low') {
        errors.push(`[续聊切换 thinkingEffort 失败] body=${followRes.body}`);
      }
      await botsProbes.等待条件({
        timeoutMs: 3000,
        check: () => {
          const s = botsProbes.读取会话({ app: app2, sessionId: asyncMaxSid });
          return s !== undefined && !s.loopRunning && s.row.state === 'done';
        },
      });
      const afterDetail = await fastify2.inject({ method: 'GET', url: `/api/sessions/${asyncMaxSid}` });
      const afterObj = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(afterDetail.body)).session);
      if (afterObj.thinkingEffort !== 'low') {
        errors.push(`[续聊落盘思考强度未更新] actual=${String(afterObj.thinkingEffort)}`);
      }
    } finally {
      await app2.close();
    }
  } finally {
    await new Promise((resolve) => srv.server.close(() => resolve(undefined)));
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 串联执行全链路 thinkingEffort、HTTP 400 自动降级与人类可读审计 Markdown 自检探针。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 调用。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function 检查思考强度与可读审计文档(input) {
  await checkModelRunnerReasoningAndFallback(input.errors);
  await checkHttpPersistenceAndAllGets(input.errors);
  await modelCapProbes.checkSecondHighestAndModelCatalogProbes(input.errors);
  await readableDocProbes.checkReadableMarkdownAndArchiveLink({ errors: input.errors });
}
