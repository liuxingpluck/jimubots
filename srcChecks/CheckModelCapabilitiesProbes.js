// @ts-check
/**
 * 积木 AI 次高档默认思考强度、GET /api/models 实时/静态能力探测与前后台自动应用自检探针
 * （供 CheckThinkingAndReadableProbes.js 调用）。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';

/**
 * 启动本地兼容 Magpie /models 与 /chat/completions 的测试 HTTP 服务。
 * @param {(input: {
 *   readonly method: string,
 *   readonly url: string,
 *   readonly body: Record<string, unknown>,
 * }) => { readonly status: number, readonly json: Record<string, unknown> }} responder 请求处理器。
 */
async function startMockMagpieServer(responder) {
  /** 累计收到的 POST 请求体列表 @type {Array<Record<string, unknown>>} */
  const seenPosts = [];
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
      const rawBody = Buffer.concat(chunks).toString('utf8').trim();
      /** @type {Record<string, unknown>} */
      let body = {};
      if (rawBody.length > 0) {
        body = recordUtils.toPlainObject(JSON.parse(rawBody));
      }
      if (req.method === 'POST') {
        seenPosts.push(body);
      }
      let method = 'GET';
      if (typeof req.method === 'string') {
        method = req.method;
      }
      let reqUrl = '/';
      if (typeof req.url === 'string') {
        reqUrl = req.url;
      }
      const outcome = responder({ method, url: reqUrl, body });
      res.writeHead(outcome.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(outcome.json));
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { server, port: addr.port, seenPosts };
}

/**
 * 校验 computeSecondHighestThinkingLevel、GET /api/models 能力探测与前后台自动锁定次高档默认思考强度。
 * 调用方：由 src/checks/CheckThinkingAndReadableProbes.js 调用。
 * @param {string[]} errors 错误收集数组。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function checkSecondHighestAndModelCatalogProbes(errors) {

  //==========================================================
  //  1. 校验 computeSecondHighestThinkingLevel 多档位边界计算
  //==========================================================
  const levelCases = [
    { levels: ['none', 'low', 'high', 'max'], expected: 'high' },
    { levels: ['low', 'medium', 'high', 'xhigh', 'max'], expected: 'xhigh' },
    { levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], expected: 'max' },
    { levels: ['off', 'high'], expected: 'high' },
    { levels: [], expected: '' },
  ];
  for (const c of levelCases) {
    const actual = recordUtils.computeSecondHighestThinkingLevel({ levels: c.levels });
    if (actual !== c.expected) {
      errors.push(`[次高档计算错误] levels=${JSON.stringify(c.levels)} expected=${c.expected} actual=${actual}`);
    }
  }

  //==========================================================
  //  2. 启动本地测试 Magpie 上游，核验 GET /api/models 与 60s 缓存
  //==========================================================
  let modelsProbeHits = 0;
  const srv = await startMockMagpieServer((ctx) => {
    if (ctx.method === 'GET' && ctx.url.endsWith('/models')) {
      modelsProbeHits += 1;
      return {
        status: 200,
        json: {
          object: 'list',
          data: [
            { id: 'workbuddy/deepseek-v4.1-flash', reasoning: true, reasoning_levels: ['none', 'low', 'high', 'max'] },
            {
              id: 'minimax-code/MiniMax-M3.1-Flash', reasoning: true,
              reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
            {
              id: 'codex/gpt-6.2-sol', reasoning: true,
              supported_reasoning_levels: [
                { effort: 'low' }, { effort: 'medium' }, { effort: 'high' },
                { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' },
              ],
            },
            { id: 'openrouter/flint', reasoning: false, reasoning_levels: [] },
          ],
        },
      };
    }
    return { status: 200, json: { choices: [{ message: { role: 'assistant', content: 'cap-ok', tool_calls: [] } }] } };
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-cap-models-'));
  const yaml = [
    'providers:',
    '  magpie:',
    '    api: openai-completions',
    `    base_url: http://127.0.0.1:${String(srv.port)}/v1`,
    '    api_key: k-cap',
    '    models:',
    '      - workbuddy/deepseek-v4.1-flash',
    '      - minimax-code/MiniMax-M3.1-Flash',
    '      - codex/gpt-6.2-sol',
    '      - openrouter/flint',
    '      - static/fallback-m',
    '    model_meta:',
    '      static/fallback-m:',
    '        thinking: [off, high]',
    '  external:',
    '    api: external-relay',
    '    models: [XiaoHe]',
    'workspaces:',
    '  ws-cap:',
    '    name: 能力探测工作区',
    '    default_bot_id: bot-sol',
    'bots:',
    '  - { id: bot-sol, name: 索尔, model: magpie/codex/gpt-6.2-sol, workspace: ws-cap }',
    '  - { id: bot-xiaohe, name: 萧何, model: external/XiaoHe, workspace: ws-cap }',
  ].join('\n');
  const app = await mainEntry.createApp({
    dataDir: tempDir, configYaml: yaml, logDir: '', consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
      /** @type {unknown} */ (app.ctx.get('webApi'))
    ).getFastifyForTest();

    const mRes1 = await fastify.inject({ method: 'GET', url: '/api/models' });
    const mRes2 = await fastify.inject({ method: 'GET', url: '/api/models' });
    const mJson = recordUtils.toPlainObject(JSON.parse(mRes1.body));
    /** @type {Array<Record<string, unknown>>} */
    let list = [];
    if (Array.isArray(mJson.models)) {
      list = mJson.models.map((item) => recordUtils.toPlainObject(item));
    }
    const byId = new Map(list.map((m) => [recordUtils.readStringField({ record: m, keys: ['id'] }), m]));
    const dsItem = byId.get('magpie/workbuddy/deepseek-v4.1-flash');
    const mmItem = byId.get('magpie/minimax-code/MiniMax-M3.1-Flash');
    const solItem = byId.get('magpie/codex/gpt-6.2-sol');
    const flintItem = byId.get('magpie/openrouter/flint');
    const staticItem = byId.get('magpie/static/fallback-m');
    const xhItem = byId.get('external/XiaoHe');
    if (
      mRes1.statusCode !== 200 || mRes2.statusCode !== 200 || modelsProbeHits !== 1
      || dsItem === undefined || dsItem.defaultReasoningLevel !== 'high'
      || !Array.isArray(dsItem.reasoningLevels) || dsItem.reasoningLevels.length !== 4
      || mmItem === undefined || mmItem.defaultReasoningLevel !== 'xhigh'
      || solItem === undefined || solItem.defaultReasoningLevel !== 'max'
      || !Array.isArray(solItem.reasoningLevels) || solItem.reasoningLevels.length !== 6
      || flintItem === undefined || flintItem.defaultReasoningLevel !== ''
      || !Array.isArray(flintItem.reasoningLevels) || flintItem.reasoningLevels.length !== 0
      || staticItem === undefined || staticItem.defaultReasoningLevel !== 'high'
      || xhItem === undefined || xhItem.defaultReasoningLevel !== ''
      || !Array.isArray(xhItem.reasoningLevels) || xhItem.reasoningLevels.length !== 0
    ) {
      errors.push(`[GET /api/models 能力字段异常] hits=${String(modelsProbeHits)} body=${mRes1.body}`);
    }

    //==========================================================
    //  3. 校验前后台接口与 create_work_session 自动锁定次高档
    //==========================================================
    const asyncSol = await fastify.inject({
      method: 'POST', url: '/api/message/async', payload: { text: '默认次高档测试', botId: 'bot-sol' },
    });
    const asyncXh = await fastify.inject({
      method: 'POST', url: '/api/message/async', payload: { text: '中继不传思考档位', botId: 'bot-xiaohe' },
    });
    const wsSol = await fastify.inject({
      method: 'POST', url: '/api/workspaces/ws-cap/sessions', payload: { text: '工作区次高档', botId: 'bot-sol' },
    });
    const asyncSolJson = recordUtils.toPlainObject(JSON.parse(asyncSol.body));
    const asyncXhJson = recordUtils.toPlainObject(JSON.parse(asyncXh.body));
    const wsSolJson = recordUtils.toPlainObject(JSON.parse(wsSol.body));
    if (
      asyncSolJson.thinkingEffort !== 'max'
      || asyncXhJson.thinkingEffort !== 'default'
      || wsSolJson.thinkingEffort !== 'max'
    ) {
      errors.push(
        `[默认次高档应用失败] sol=${String(asyncSolJson.thinkingEffort)}`
          + ` xh=${String(asyncXhJson.thinkingEffort)} ws=${String(wsSolJson.thinkingEffort)}`,
      );
    }

    const solSid = recordUtils.readStringField({ record: asyncSolJson, keys: ['sessionId'] });
    const wsSid = recordUtils.readStringField({ record: wsSolJson, keys: ['sessionId'] });
    await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => {
        const s1 = botsProbes.读取会话({ app, sessionId: solSid });
        const s2 = botsProbes.读取会话({ app, sessionId: wsSid });
        return s1 !== undefined && s1.row.state === 'done' && s2 !== undefined && s2.row.state === 'done';
      },
    });
    const solSent = srv.seenPosts.find((payload) => (
      Array.isArray(payload.messages)
      && payload.messages.some((m) => recordUtils.toPlainObject(m).content === '默认次高档测试')
    ));
    if (solSent === undefined || solSent.reasoning_effort !== 'max') {
      errors.push(`[model-runner 次高档透传失败] sent=${JSON.stringify(solSent)}`);
    }

    /** @type {unknown[]} */
    const childEfforts = [];
    app.bus.On({
      module: 'check-probe', event: 'session/before-model', handlerName: 'captureCapWorkEffort',
      reason: '自检：截获 create_work_session 派生的思考强度',
      handler: (req) => {
        if (req.session.row.kind === 'work') {
          childEfforts.push(req.session.读取扩展数据('thinkingEffort'));
          req.answer = { text: 'work-cap-ok', toolCalls: [] };
        }
      },
    });
    const mmFront = app.bus.CallFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'front', model: 'magpie/minimax-code/MiniMax-M3.1-Flash', meta: { botId: 'bot-sol' } }],
      reason: '自检：创建 minimax 前台会话测试 create_work_session 次高档',
    });
    const xhFront = app.bus.CallFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'front', model: 'external/XiaoHe', meta: { botId: 'bot-xiaohe' } }],
      reason: '自检：创建 external 前台会话测试 create_work_session 保持 default',
    });
    mmFront.row.state = 'running';
    xhFront.row.state = 'running';
    const sig = new AbortController().signal;
    await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'cw_mm', name: 'create_work_session', arguments: { task: 'mm任务' } },
        session: mmFront, signal: sig,
      }],
      reason: '自检：验证 minimax 派生 work 子会话自动用 xhigh',
    });
    await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'cw_xh', name: 'create_work_session', arguments: { task: 'xh任务' } },
        session: xhFront, signal: sig,
      }],
      reason: '自检：验证 external-relay 派生 work 子会话保持 default',
    });
    mmFront.row.state = 'done';
    xhFront.row.state = 'done';
    if (childEfforts[0] !== 'xhigh' || childEfforts[1] !== 'default') {
      errors.push(`[create_work_session 次高档异常] actual=${JSON.stringify(childEfforts)}`);
    }
  } finally {
    await app.close();
    await new Promise((resolve) => srv.server.close(() => resolve(undefined)));
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
