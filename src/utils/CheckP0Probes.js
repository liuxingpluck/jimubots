// @ts-check
/**
 * 积木 AI 聊天归档与 P0 封口运行时自检探针（供 Check_App.ts 调用）：
 * 实测 Web 渠道按天归档（格式、并发不丢行、渠道过滤、防路径穿越）、孤儿工具结果补全、
 * serial 不短路而 first 仍短路，以及 ch_web_api 回环 Host 与写请求 Origin 校验。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as chatHelpers from '../plugins/ch_web_api/ChatHelpers.js';
import * as modelRunnerMod from '../plugins/model-runner/Index.js';
import * as botChatArchive from '../plugins/session-store/ChatArchive.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as recordUtils from './RecordUtils.js';

/**
 * 统计归档文件中用户段数量（文件不存在返回 0）。
 * 建议英文：countUserBlocks
 * @param {{ readonly filePath: string }} input 归档文件路径。
 * @returns {number} 用户段数量。
 */
function 统计用户段数(input) {
  if (!fs.existsSync(input.filePath)) return 0;

  const text = fs.readFileSync(input.filePath, 'utf8');
  return text.split('· 用户 ·').length - 1;
}

/**
 * 检查聊天归档：按天路径与标题格式、30 条并发写不丢且有序、全渠道统一归档至 bots/<botId>/chats/、恶意 botId 被拒绝。
 * 建议英文：checkChatArchive
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查聊天归档(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-chat-archive-', withWeb: true });
  try {
    const botsRoot = path.join(probe.tempDir, 'bots');
    const webSession = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'http' });
    const total = 30;
    for (let index = 0; index < total; index += 1) {
      webSession.send(`归档并发第${String(index)}条`);
    }
    const cliSession = botsProbes.创建会话({ app: probe.app, botId: 'cli-only-bot', channel: 'cli' });
    cliSession.send('CLI 消息统一归档到 Bot 目录');
    const evilSession = botsProbes.创建会话({ app: probe.app, botId: '../evil', channel: 'http' });
    evilSession.send('恶意路径不应落盘');

    const nowMs = Date.now();
    const archiveFile = botChatArchive.resolveArchivePath({
      rootDir: botsRoot,
      botId: 'demo-bot',
      timestamp: nowMs,
    });
    const cliArchiveFile = botChatArchive.resolveArchivePath({
      rootDir: botsRoot,
      botId: 'cli-only-bot',
      timestamp: nowMs,
    });
    if (!/[\\/]bots[\\/]demo-bot[\\/]chats[\\/]\d{4}-\d{2}-\d{2}\.md$/u.test(archiveFile)) {
      errors.push(`[归档路径违例] 应为 bots/demo-bot/chats/YYYY-MM-DD.md，实际：${archiveFile}`);
    }
    const allWritten = await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => 统计用户段数({ filePath: archiveFile }) === total
        && 统计用户段数({ filePath: cliArchiveFile }) === 1,
    });
    if (!allWritten) {
      errors.push(`[归档丢行] 3 秒内未写满 ${String(total)} 条 Web 消息及 1 条 CLI 消息`);
    }
    if (fs.existsSync(archiveFile)) {
      const text = fs.readFileSync(archiveFile, 'utf8');
      if (!text.startsWith('# demo-bot · ')) {
        errors.push('[归档格式违例] 首行应为「# <botId> · YYYY-MM-DD 聊天记录」');
      }
      let lastPos = -1;
      for (let index = 0; index < total; index += 1) {
        const pos = text.indexOf(`归档并发第${String(index)}条`);
        if (pos <= lastPos) {
          errors.push(`[归档乱序] 第 ${String(index)} 条缺失或顺序错乱`);
          break;
        }
        lastPos = pos;
      }
    }
    if (fs.existsSync(path.join(probe.tempDir, 'channels', 'web'))) {
      errors.push('[冗余目录残留] 不应再生成旧 channels/web/ 归档目录');
    }
    if (fs.existsSync(path.join(probe.tempDir, 'evil')) || fs.existsSync(path.join(botsRoot, 'evil'))) {
      errors.push('[路径穿越] 恶意 botId ../evil 逃出了 bots/ 根目录');
    }
    for (const botId of ['..', '../evil', 'a/b', 'a\\b', 'C:', 'x\u0000y', '']) {
      if (botChatArchive.resolveArchivePath({ rootDir: botsRoot, botId, timestamp: nowMs }).length > 0) {
        errors.push(`[路径穿越] 恶意 botId ${JSON.stringify(botId)} 未被拒绝`);
      }
    }
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 检查工具链补全与串行不短路：关口四首个工具后喊停时补齐全部 toolResult；
 * serial 前一监听返回非空值不影响后续监听；first 收口后后续监听不被触发。
 * 建议英文：checkOrphanToolsAndSerial
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查工具链补全与串行不短路(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-p0-tools-', withWeb: false });
  const bus = probe.app.bus;
  const counters = { gateLater: 0, firstLeak: 0 };
  let targetId = '';
  try {
    bus.on({
      module: 'check-probe', event: 'session/before-model', handlerName: 'answerThreeTools',
      reason: '自检：一次返回三个工具调用',
      handler: (request) => {
        if (request.session.row.id !== targetId) return;
        const calls = [
          { id: 'o1', name: 'noSuchTool', arguments: {} },
          { id: 'o2', name: 'noSuchTool', arguments: {} },
          { id: 'o3', name: 'noSuchTool', arguments: {} },
        ];
        request.answer = { text: '', toolCalls: calls };
      },
    });
    bus.on({
      module: 'check-probe', event: 'session/before-tool', handlerName: 'returnsNonEmpty',
      reason: '自检：serial 监听故意返回非空值',
      handler: () => /** @type {never} */ (1),
    });
    bus.on({
      module: 'check-probe', event: 'session/before-tool', handlerName: 'mustStillRun',
      reason: '自检：前一监听返回非空值后本监听仍须执行',
      handler: () => { counters.gateLater += 1; },
    });
    bus.on({
      module: 'check-probe', event: 'session/call-model', handlerName: 'mustNotRun',
      reason: '自检：model-runner 收口后本监听不应被触发',
      handler: () => { counters.firstLeak += 1; return true; },
    });
    bus.on({
      module: 'check-probe', event: 'session/after-tool', handlerName: 'stopAtFirstTool',
      reason: '自检：首个工具执行后由关口四喊停',
      handler: (done) => {
        if (done.call.id === 'o1') { done.stop = '自检：首个工具后喊停'; }
      },
    });

    const session = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    targetId = session.row.id;
    session.send('触发三个工具调用');
    await session.run();

    /** @type {string[]} */
    const resultIds = [];
    for (const msg of session.messages) {
      if (msg.role === 'toolResult' && msg.toolCallId !== undefined) { resultIds.push(msg.toolCallId); }
    }
    if (resultIds.join(',') !== 'o1,o2,o3') {
      errors.push(`[孤儿 tool_calls] 中途喊停后应补齐 o1,o2,o3 结果，实际：${resultIds.join(',')}`);
    }
    if (session.row.state !== 'stopped') {
      errors.push(`[孤儿 tool_calls] 关口四喊停后会话应为 stopped，实际：${session.row.state}`);
    }
    const serialized = modelRunnerMod.buildOpenAiMessages({ systemPrompts: [], messages: session.messages });
    const toolMessages = serialized.filter((item) => item.role === 'tool').length;
    if (toolMessages !== 3) {
      errors.push(`[孤儿 tool_calls] 序列化后 role=tool 消息应为 3 条，实际 ${String(toolMessages)}`);
    }
    if (counters.gateLater !== 1) {
      errors.push(`[serial 短路] 前一监听返回非空值后，后续 serial 监听应执行 1 次，实际 ${String(counters.gateLater)}`);
    }
    if (counters.firstLeak !== 0) {
      errors.push('[first 短路失效] model-runner 收口后后续 call-model 监听不应被触发');
    }
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 检查本机来源校验：非回环 Host 与跨站 / null Origin 写请求返回 403，回环请求与无 Origin 本机脚本放行。
 * 建议英文：checkLocalOriginGuard
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与取 Fastify 回调。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查本机来源校验(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-p0-origin-', withWeb: true });
  try {
    const fastify = input.getFastify(probe.app.ctx);
    /**
     * @type {Array<{
     *   label: string, method: 'GET' | 'POST', url: string, headers: Record<string, string>, expect403: boolean
     * }>}
     */
    const cases = [
      {
        label: '外部域名 Host', method: 'GET', url: '/api/health',
        headers: { host: 'evil.example:30086' }, expect403: true,
      },
      {
        label: 'userinfo Host', method: 'GET', url: '/api/health',
        headers: { host: '127.0.0.1@evil.example' }, expect403: true,
      },
      { label: 'IPv6 回环 Host', method: 'GET', url: '/api/health', headers: { host: '[::1]:30086' }, expect403: false },
      {
        label: '跨站 Origin 写请求', method: 'POST', url: '/api/client-logs',
        headers: { host: '127.0.0.1:30086', origin: 'http://evil.example' }, expect403: true,
      },
      {
        label: 'null Origin 写请求', method: 'POST', url: '/api/client-logs',
        headers: { host: '127.0.0.1:30086', origin: 'null' }, expect403: true,
      },
      {
        label: '本机 Origin 写请求', method: 'POST', url: '/api/client-logs',
        headers: { host: 'localhost:30086', origin: 'http://localhost:30086' }, expect403: false,
      },
      {
        label: '无 Origin 本机脚本写请求', method: 'POST', url: '/api/client-logs',
        headers: { host: '127.0.0.1:30086' }, expect403: false,
      },
    ];
    for (const item of cases) {
      let payload;
      if (item.method === 'POST') { payload = { entries: [] }; }
      const res = await fastify.inject({ method: item.method, url: item.url, headers: item.headers, payload });
      const blocked = res.statusCode === 403;
      if (blocked !== item.expect403) {
        errors.push(`[本机来源校验失败] ${item.label} 预期 403=${String(item.expect403)}，实际 ${String(res.statusCode)}`);
      }
    }

    if (chatHelpers.是否本机回环地址(undefined) || chatHelpers.是否本机回环地址('')) {
      errors.push('[回环判定漏洞] rawIp 为空或 undefined 时必须失败即拒绝');
    }
    const proxyCases = [
      { label: 'x-forwarded-for 代理头', url: '/api/auth/me', headers: { 'x-forwarded-for': '203.0.113.10' } },
      { label: 'forwarded 代理头', url: '/api/auth/me', headers: { forwarded: 'for=203.0.113.10' } },
      { label: 'x-forwarded-for 访问接口', url: '/api/bots', headers: { 'x-forwarded-for': '127.0.0.1' } },
    ];
    for (const item of proxyCases) {
      const res = await fastify.inject({
        method: 'GET',
        url: item.url,
        headers: { host: '127.0.0.1:30086', ...item.headers },
      });
      if (res.statusCode !== 401) {
        errors.push(`[代理头鉴权漏洞] ${item.label} 预期 401，实际 ${String(res.statusCode)}`);
      }
    }

    await 检查合并回执契约({ errors, fastify, app: probe.app });
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 检查 1 秒连发合并回执契约：非尾条必须返回 merged=true、accepted=true 与完整 botId/botName。
 * 建议英文：checkMergedReceiptContract
 * @param {{
 *   readonly errors: string[],
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly app: import('../Bus.ts').JimuApp,
 * }} input 错误收集数组、Fastify 实例与探针应用。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查合并回执契约(input) {
  const errors = input.errors;
  input.app.bus.on({
    module: 'check-probe',
    event: 'session/before-model',
    handlerName: 'answerMergedProbe',
    reason: '自检：确定性应答以核验 1 秒合并回执契约',
    handler: (request) => {
      request.answer = { text: '合并回执探针回复', toolCalls: [] };
    },
  });

  const responses = await Promise.all([
    input.fastify.inject({ method: 'POST', url: '/api/message/async', payload: { text: '片段甲', bot: 'demo-bot' } }),
    input.fastify.inject({ method: 'POST', url: '/api/message/async', payload: { text: '片段乙', bot: 'demo-bot' } }),
  ]);
  /** @type {Array<Record<string, unknown>>} */
  const bodies = [];
  for (const res of responses) {
    if (res.statusCode !== 202) {
      errors.push(`[合并回执异常] 预期 HTTP 202，实际 ${String(res.statusCode)}`);
    }
    bodies.push(recordUtils.toPlainObject(JSON.parse(res.body)));
  }

  const mergedBodies = bodies.filter((item) => item.merged === true);
  const tailBodies = bodies.filter((item) => item.merged === false);
  if (mergedBodies.length !== 1 || tailBodies.length !== 1) {
    errors.push(`[合并回执异常] 2 条连发预期 1 条 merged=true 与 1 条 merged=false，实际 ${JSON.stringify(bodies)}`);
    return;
  }

  const mergedBody = mergedBodies[0];
  const tailBody = tailBodies[0];
  const mergedSid = recordUtils.readStringField({ record: mergedBody, keys: ['sessionId'] });
  const tailSid = recordUtils.readStringField({ record: tailBody, keys: ['sessionId'] });
  if (
    mergedBody.accepted !== true
    || mergedSid !== tailSid
    || mergedBody.mergedInto !== tailSid
    || mergedBody.botId !== 'demo-bot'
    || mergedBody.botName !== '自检助手'
    || mergedBody.state !== 'merged'
    || mergedBody.status !== 'merged'
  ) {
    errors.push(`[合并回执字段缺失] 非尾条契约不完整：${JSON.stringify(mergedBody)}`);
  }

  await botsProbes.等待条件({
    timeoutMs: 2000,
    check: () => {
      const sess = botsProbes.读取会话({ app: input.app, sessionId: tailSid });
      return sess !== undefined && sess.row.state !== 'running';
    },
  });
}

/**
 * 检查 20 位单调编号同毫秒连续唯一递增与配置脱敏补全。
 * 建议英文：checkId20AndSecretMasking
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
export function 检查单调编号与配置脱敏(input) {
  const errors = input.errors;
  const fixedNow = new Date();
  /** @type {string[]} */
  const generatedIds = [];
  for (let idx = 0; idx < 20; idx += 1) {
    generatedIds.push(recordUtils.generateId20(fixedNow));
  }
  if (new Set(generatedIds).size !== 20) {
    errors.push('[ID20 碰撞] 同毫秒连续生成 20 次出现重复 ID');
  }
  for (let idx = 0; idx < generatedIds.length; idx += 1) {
    const id = generatedIds[idx];
    if (!/^\d{20}$/u.test(id)) {
      errors.push(`[ID20 格式违例] 第 ${String(idx)} 项非 20 位数字：${id}`);
    }
    if (idx > 0 && id <= generatedIds[idx - 1]) {
      errors.push(`[ID20 非递增] ${generatedIds[idx - 1]} >= ${id}`);
    }
  }

  const rawCfg = {
    api_keys: ['sk-arr-secret-1', 'sk-arr-secret-2'],
    tokens: ['tok-arr-secret'],
    channels: { feishu: { encrypt_key: 'feishu-enc-key', private_key: 'rsa-private-key' } },
    auth: { cookie: 'sid=abc', credential: 'cred-xyz' },
    providers: {
      demo: {
        proxy: 'http://alice:superpass@127.0.0.1:7890',
        models: ['m1', 'm2'],
        base_url: 'https://example.com/@user?email=a@b.com',
      },
    },
  };
  const maskedText = JSON.stringify(chatHelpers.脱敏配置对象({ value: rawCfg }));
  for (const leaked of ['sk-arr-secret-1', 'sk-arr-secret-2', 'tok-arr-secret', 'feishu-enc-key', 'superpass']) {
    if (maskedText.includes(leaked)) {
      errors.push(`[脱敏漏网] 脱敏结果仍包含明文敏感内容：${leaked}`);
    }
  }
  if (!maskedText.includes('http://***@127.0.0.1:7890')) {
    errors.push(`[URL 脱敏失败] proxy 未脱敏为 http://***@127.0.0.1:7890：${maskedText}`);
  }
  if (!maskedText.includes('https://example.com/@user?email=a@b.com')) {
    errors.push(`[URL 误伤] 非凭据 @ 路径被错误修改：${maskedText}`);
  }
}

/**
 * 检查会话地图快照接口、并发波次分组与 forkFromSessionId 分叉血缘持久化。
 * 建议英文：checkSessionMapAndForkLineage
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与取 Fastify 回调。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查会话地图与分叉血缘(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-p0-map-', withWeb: true });
  try {
    probe.app.bus.on({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'answerSessionMapProbe',
      reason: '自检：确定性应答以验证会话地图与分叉血缘图谱',
      handler: (request) => {
        const hasToolRes = request.messages.some((msg) => msg.role === 'toolResult');
        const userMsg = request.messages.find((msg) => msg.role === 'user');
        let userText = '';
        if (userMsg !== undefined) {
          userText = userMsg.text;
        }
        if (!hasToolRes && userText.startsWith('母会话')) {
          request.answer = {
            text: '',
            toolCalls: [{ id: 'tc_map_1', name: 'listRunningSessions', arguments: {} }],
          };
          return;
        }
        if (userText.startsWith('分叉')) {
          request.answer = { text: '分叉会话回复：已沿用方案B深化', toolCalls: [] };
          return;
        }
        request.answer = { text: '母会话回复：已分析方案A与方案B', toolCalls: [] };
      },
    });

    const fastify = input.getFastify(probe.app.ctx);
    const remoteReject = await fastify.inject({
      method: 'GET',
      url: '/api/sessions/map',
      remoteAddress: '10.20.30.40',
    });
    if (remoteReject.statusCode !== 401) {
      errors.push(`[地图鉴权漏洞] 远端无令牌访问 /api/sessions/map 预期 401，实际=${String(remoteReject.statusCode)}`);
    }

    const resA = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '母会话：请对比方案A与方案B', bot: 'demo-bot' },
    });
    const bodyA = recordUtils.toPlainObject(JSON.parse(resA.body));
    const rootId = recordUtils.readStringField({ record: bodyA, keys: ['sessionId'] });
    if (resA.statusCode !== 202 || !/^\d{20}$/u.test(rootId)) {
      errors.push(`[地图探针] 母会话提交失败：${resA.body}`);
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const resB = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '并发兄弟会话：同步检查性能指标', bot: 'demo-bot' },
    });
    const bodyB = recordUtils.toPlainObject(JSON.parse(resB.body));
    const siblingId = recordUtils.readStringField({ record: bodyB, keys: ['sessionId'] });

    const bothDone = await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => {
        const sa = botsProbes.读取会话({ app: probe.app, sessionId: rootId });
        const sb = botsProbes.读取会话({ app: probe.app, sessionId: siblingId });
        return sa !== undefined && sa.row.state === 'done' && sb !== undefined && sb.row.state === 'done';
      },
    });
    if (!bothDone) {
      errors.push('[地图探针] 并发会话未在 3 秒内完成');
      return;
    }

    const rootBeforeFork = botsProbes.读取会话({ app: probe.app, sessionId: rootId });
    let rootMsgCountBefore = 0;
    if (rootBeforeFork !== undefined) {
      rootMsgCountBefore = rootBeforeFork.messages.length;
    }

    const badForkRes = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '无效分叉测试', bot: 'demo-bot', forkFromSessionId: 'bad-id' },
    });
    if (badForkRes.statusCode !== 400) {
      errors.push(`[分叉校验失效] 非法 forkFromSessionId 预期 400，实际=${String(badForkRes.statusCode)}`);
    }

    const forkRes = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '分叉追问：展开方案B实施步骤', bot: 'demo-bot', forkFromSessionId: rootId },
    });
    const forkBody = recordUtils.toPlainObject(JSON.parse(forkRes.body));
    const forkId = recordUtils.readStringField({ record: forkBody, keys: ['sessionId'] });
    if (forkRes.statusCode !== 202 || !/^\d{20}$/u.test(forkId) || forkId === rootId) {
      errors.push(`[分叉提交失败] 预期生成全新 20 位会话，实际：${forkRes.body}`);
      return;
    }

    const forkDone = await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => {
        const sf = botsProbes.读取会话({ app: probe.app, sessionId: forkId });
        return sf !== undefined && sf.row.state === 'done';
      },
    });
    if (!forkDone) {
      errors.push('[分叉探针] 分叉会话未在 3 秒内完成');
      return;
    }

    if (rootBeforeFork !== undefined && rootBeforeFork.messages.length !== rootMsgCountBefore) {
      errors.push('[分叉隔离违例] 分叉操作不应修改原会话消息历史');
    }

    const mapRes = await fastify.inject({ method: 'GET', url: '/api/sessions/map?botId=demo-bot&limit=120' });
    if (mapRes.statusCode !== 200) {
      errors.push(`[地图接口失败] GET /api/sessions/map 状态码=${String(mapRes.statusCode)}`);
      return;
    }
    const mapJson = recordUtils.toPlainObject(JSON.parse(mapRes.body));
    const rawNodes = mapJson.nodes;
    const rawEdges = mapJson.edges;
    if (!Array.isArray(rawNodes) || !Array.isArray(rawEdges)) {
      errors.push(`[地图响应格式错误] nodes/edges 非数组：${mapRes.body}`);
      return;
    }

    const typedNodes = /** @type {readonly unknown[]} */ (rawNodes);
    const typedEdges = /** @type {readonly unknown[]} */ (rawEdges);
    const rootNode = typedNodes.find((item) => recordUtils.toPlainObject(item).id === rootId);
    const siblingNode = typedNodes.find((item) => recordUtils.toPlainObject(item).id === siblingId);
    const forkNode = typedNodes.find((item) => recordUtils.toPlainObject(item).id === forkId);
    if (rootNode === undefined || siblingNode === undefined || forkNode === undefined) {
      errors.push(`[地图节点缺失] 预期包含 ${rootId} / ${siblingId} / ${forkId}`);
      return;
    }

    const rootObj = recordUtils.toPlainObject(rootNode);
    const siblingObj = recordUtils.toPlainObject(siblingNode);
    const forkObj = recordUtils.toPlainObject(forkNode);
    if (rootObj.concurrentGroup !== siblingObj.concurrentGroup) {
      const pair = `${String(rootObj.concurrentGroup)} vs ${String(siblingObj.concurrentGroup)}`;
      errors.push(`[并发波次分组失效] 间隔 1.1s 的会话应同波次：${pair}`);
    }
    if (Number(rootObj.toolCallCount) < 1 || String(rootObj.promptPreview).length === 0) {
      errors.push(`[地图节点摘要缺失] rootNode=${JSON.stringify(rootObj)}`);
    }
    if (forkObj.forkFromSessionId !== rootId) {
      errors.push(`[分叉元数据缺失] forkFromSessionId 预期 ${rootId}，实际=${String(forkObj.forkFromSessionId)}`);
    }

    const hasForkEdge = typedEdges.some((item) => {
      const edge = recordUtils.toPlainObject(item);
      return edge.kind === 'fork' && edge.source === rootId && edge.target === forkId;
    });
    if (!hasForkEdge) {
      errors.push(`[分叉连线缺失] edges 未包含 ${rootId} -> ${forkId} 的 fork 边`);
    }
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}
