// @ts-check
/**
 * 积木 AI 工作区会话归档隐藏与异步目的标题完整端到端探针（供 CheckWorkspacesProbes.js 调用）：
 * 1. 验证 cleanSessionTitleText 对引号、书名号、序号、多行说明及 >24 字符超长文本的截断清洗；
 * 2. 借助本地 http 测试服务验证非 CLI 会话完成后的异步自动标题提炼（ModelRunner.completeSimple ->
 *    SessionTitleHelper -> sessions.setTitle -> SQLite ext_json），并校验 CLI 屏蔽与 manual 标题不被覆盖；
 * 3. 验证 PATCH /api/sessions/:id、includeArchived=1、archivedCount、工作区 sessionCount 扣减、
 *    已归档分叉/续聊 409 拦截、鉴权/参数负测与冷重启后状态完整保留。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as sessionTitleHelper from '../src/plugins/bots/SessionTitleHelper.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';

/** 归档与标题探针远端 Bearer 测试令牌。 */
const PROBE_TOKEN = 'archive-title-probe-token-2026';

/**
 * 构造连接本地测试 HTTP 服务的多工作区探针 YAML 配置文本。
 * @param {number} port 本地 HTTP 测试服务监听端口。
 * @returns {string} 完整的内联 config.yaml 文本。
 */
function buildProbeConfigYaml(port) {
  return [
    'server:',
    `  token: ${PROBE_TOKEN}`,
    'providers:',
    '  localtest:',
    '    api: openai-completions',
    `    base_url: http://127.0.0.1:${String(port)}/v1`,
    '    api_key: local-test-key',
    '    models: [fast]',
    'workspaces:',
    '  ws-title-test:',
    '    name: 归档与标题测试区',
    '    default_bot_id: title-bot',
    'bots:',
    '  - id: title-bot',
    '    name: 标题测试助手',
    '    model: localtest/fast',
    '    workspace: ws-title-test',
  ].join('\n');
}

/**
 * 校验单行标题纯文本清洗与 24 字符截断边界规则。
 * @param {string[]} errors 违例收集数组。
 */
function checkTitleCleanerUnit(errors) {
  const c1 = sessionTitleHelper.cleanSessionTitleText('《搭建工作区视图。》\n附注：这段解释不应保留');
  if (c1 !== '搭建工作区视图') {
    errors.push(`[标题清洗失败] 预期 搭建工作区视图，实际=${c1}`);
  }
  const c2 = sessionTitleHelper.cleanSessionTitleText('1. "重构会话归档与标题接口！"');
  if (c2 !== '重构会话归档与标题接口') {
    errors.push(`[标题序号引号清洗失败] 预期 重构会话归档与标题接口，实际=${c2}`);
  }
  const longText = sessionTitleHelper.cleanSessionTitleText('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十');
  if (longText.length !== 24) {
    errors.push(`[标题长度截断失败] 预期 24 字符，实际=${String(longText.length)}`);
  }
}

/**
 * 校验 PATCH /api/sessions/:id 鉴权与参数合法性边界负测（401 / 400 / 404）。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly sessionId: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、已有会话 ID 与违例数组。
 */
async function checkPatchNegativeCases(input) {
  const { fastify, sessionId, errors } = input;
  const unauthRes = await fastify.inject({
    method: 'PATCH', url: `/api/sessions/${sessionId}`,
    payload: { archived: true }, remoteAddress: '10.20.30.40',
  });
  if (unauthRes.statusCode !== 401) {
    errors.push(`[PATCH 鉴权漏洞] 远端无令牌预期 401，实际=${String(unauthRes.statusCode)}`);
  }
  const emptyRes = await fastify.inject({
    method: 'PATCH', url: `/api/sessions/${sessionId}`, payload: {},
  });
  if (emptyRes.statusCode !== 400) {
    errors.push(`[PATCH 空体未拦] 预期 400，实际=${String(emptyRes.statusCode)}`);
  }
  const badTypeRes = await fastify.inject({
    method: 'PATCH', url: `/api/sessions/${sessionId}`, payload: { archived: 'yes' },
  });
  if (badTypeRes.statusCode !== 400) {
    errors.push(`[PATCH 非布尔未拦] 预期 400，实际=${String(badTypeRes.statusCode)}`);
  }
  const badTitleRes = await fastify.inject({
    method: 'PATCH', url: `/api/sessions/${sessionId}`, payload: { title: 123 },
  });
  if (badTitleRes.statusCode !== 400) {
    errors.push(`[PATCH 非文本标题未拦] 预期 400，实际=${String(badTitleRes.statusCode)}`);
  }
  const badIdRes = await fastify.inject({
    method: 'PATCH', url: '/api/sessions/bad!id', payload: { archived: true },
  });
  if (badIdRes.statusCode !== 400) {
    errors.push(`[PATCH 非法ID未拦] 预期 400，实际=${String(badIdRes.statusCode)}`);
  }
  const missingRes = await fastify.inject({
    method: 'PATCH', url: '/api/sessions/20990101000000000099', payload: { archived: true },
  });
  if (missingRes.statusCode !== 404) {
    errors.push(`[PATCH 缺席会话未拦] 预期 404，实际=${String(missingRes.statusCode)}`);
  }
}

/**
 * 校验归档屏蔽、恢复可见性、防分叉防续聊及工作区统计同步闭环。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly s1: string,
 *   readonly s2: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、两条工作区会话 ID 与违例数组。
 */
async function checkArchiveHideAndRestore(input) {
  const { fastify, s1, s2, errors } = input;
  const archiveRes = await fastify.inject({
    method: 'PATCH', url: `/api/sessions/${s1}`, payload: { archived: true },
  });
  const archiveJson = recordUtils.toPlainObject(JSON.parse(archiveRes.body));
  if (archiveRes.statusCode !== 200 || archiveJson.archived !== true || Number(archiveJson.archivedAt) <= 0) {
    errors.push(`[归档接口失败] status=${String(archiveRes.statusCode)} body=${archiveRes.body}`);
  }

  const wsMapHiddenRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-title-test/sessions/map' });
  const wsMapHidden = recordUtils.toPlainObject(JSON.parse(wsMapHiddenRes.body));
  const hiddenNodes = /** @type {Array<Record<string, unknown>>} */ (wsMapHidden.nodes);
  if (hiddenNodes.some((n) => n.id === s1) || !hiddenNodes.some((n) => n.id === s2)
    || Number(wsMapHidden.archivedCount) !== 1) {
    errors.push(`[工作区地图归档过滤失败] body=${wsMapHiddenRes.body}`);
  }

  const globalMapRes = await fastify.inject({ method: 'GET', url: '/api/sessions/map' });
  const globalMap = recordUtils.toPlainObject(JSON.parse(globalMapRes.body));
  const globalNodes = /** @type {Array<Record<string, unknown>>} */ (globalMap.nodes);
  if (globalNodes.some((n) => n.id === s1) || Number(globalMap.archivedCount) < 1) {
    errors.push(`[全局地图归档过滤失败] body=${globalMapRes.body}`);
  }

  const listHiddenRes = await fastify.inject({ method: 'GET', url: '/api/sessions' });
  const listAllRes = await fastify.inject({ method: 'GET', url: '/api/sessions?includeArchived=1' });
  if (listHiddenRes.body.includes(s1) || !listAllRes.body.includes(s1)) {
    errors.push('[会话列表归档过滤失败] /api/sessions 与 includeArchived=1 表现不符预期');
  }

  const wsMapShowRes = await fastify.inject({
    method: 'GET', url: '/api/workspaces/ws-title-test/sessions/map?includeArchived=1',
  });
  const wsMapShow = recordUtils.toPlainObject(JSON.parse(wsMapShowRes.body));
  const showNodes = /** @type {Array<Record<string, unknown>>} */ (wsMapShow.nodes);
  const s1ShowNode = showNodes.find((n) => n.id === s1);
  if (s1ShowNode === undefined || s1ShowNode.archived !== true || Number(s1ShowNode.archivedAt) <= 0) {
    errors.push(`[包含归档地图节点缺失字段] node=${JSON.stringify(s1ShowNode)}`);
  }

  const wsStatsRes = await fastify.inject({ method: 'GET', url: '/api/workspaces' });
  const wsList = /** @type {Array<Record<string, unknown>>} */ (
    recordUtils.toPlainObject(JSON.parse(wsStatsRes.body)).workspaces
  );
  const wsStat = wsList.find((w) => w.id === 'ws-title-test');
  if (wsStat === undefined || Number(wsStat.sessionCount) !== 1) {
    errors.push(`[工作区统计扣减归档失败] ws=${JSON.stringify(wsStat)}`);
  }

  const forkBlockedRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces/ws-title-test/sessions',
    payload: { text: '试图分叉归档会话', forkFromSessionId: s1 },
  });
  const appendBlockedRes = await fastify.inject({
    method: 'POST', url: `/api/sessions/${s1}/messages`, payload: { text: '试图续聊归档会话' },
  });
  if (forkBlockedRes.statusCode !== 409 || appendBlockedRes.statusCode !== 409) {
    errors.push(
      `[已归档防护失败] fork=${String(forkBlockedRes.statusCode)} append=${String(appendBlockedRes.statusCode)}`,
    );
  }

  const restoreRes = await fastify.inject({
    method: 'PATCH', url: `/api/sessions/${s1}`, payload: { archived: false },
  });
  const wsMapRestoredRes = await fastify.inject({
    method: 'GET', url: '/api/workspaces/ws-title-test/sessions/map',
  });
  const wsMapRestored = recordUtils.toPlainObject(JSON.parse(wsMapRestoredRes.body));
  if (restoreRes.statusCode !== 200 || Number(wsMapRestored.archivedCount) !== 0
    || Number(wsMapRestored.count) !== 2) {
    errors.push(`[取消归档恢复失败] map=${JSON.stringify(wsMapRestored)}`);
  }

  await fastify.inject({ method: 'PATCH', url: `/api/sessions/${s1}`, payload: { archived: true } });
}

/**
 * 执行工作区单会话归档隐藏与自动标题提炼完整端到端自检。
 * 调用方：由 src/checks/CheckWorkspacesProbes.js 的 检查工作区插件闭环 末尾串联调用。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与 Fastify 提取回调。
 */
export async function 检查会话归档与自动标题闭环(input) {
  const errors = input.errors;
  checkTitleCleanerUnit(errors);

  let titleRequestCount = 0;
  let nextAutoTitle = '《重构后端会话接口》';
  let hangTitleRequest = false;
  let hangingTitleEntered = false;
  let hangingTitleAborted = false;
  const server = http.createServer((req, res) => {
    const chunks = /** @type {Buffer[]} */ ([]);
    req.on('data', (/** @type {Buffer | string} */ chunk) => {
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk);
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let replyText = '主对话已完成结构整理与测试验证。';
      if (bodyStr.includes('对话标题提炼器')) {
        titleRequestCount += 1;
        if (hangTitleRequest) {
          hangingTitleEntered = true;
          req.on('close', () => {
            hangingTitleAborted = true;
            if (!res.writableEnded) res.end();
          });
          return;
        }
        replyText = nextAutoTitle;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: replyText } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));

  const addr = server.address();
  let port = 0;
  if (addr !== null && typeof addr !== 'string') port = addr.port;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-archive-title-'));
  const configYaml = buildProbeConfigYaml(port);

  try {
    let s1Id = '';
    const app1 = await mainEntry.createApp({
      dataDir: tempDir, configYaml, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      const fastify1 = input.getFastify(app1.ctx);
      const start1 = await fastify1.inject({
        method: 'POST', url: '/api/workspaces/ws-title-test/sessions',
        payload: { text: '帮我梳理后端接口归档设计', kind: 'front' },
      });
      const start1Json = recordUtils.toPlainObject(JSON.parse(start1.body));
      s1Id = recordUtils.readStringField({ record: start1Json, keys: ['sessionId'] });
      const titleReady = await botsProbes.等待条件({
        timeoutMs: 4000,
        check: () => {
          const mem = botsProbes.读取会话({ app: app1, sessionId: s1Id });
          return mem !== undefined && mem.row.state === 'done'
            && mem.读取扩展数据('title') === '重构后端会话接口';
        },
      });
      if (!titleReady || titleRequestCount !== 1) {
        errors.push(`[首轮自动标题提炼失败] ready=${String(titleReady)} count=${String(titleRequestCount)}`);
      }

      const cliSess = app1.bus.CallFn({
        from: 'check', plugin: 'sessions', fn: 'create',
        args: [{ model: 'localtest/fast', meta: { botId: 'title-bot', channel: 'cli' } }],
        reason: '自检：验证 CLI 渠道不会额外触发自动标题',
      });
      cliSess.appendMessage({ content: 'cli 测试' });
      await cliSess.run();
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (titleRequestCount !== 1) {
        errors.push(`[CLI 渠道误触自动标题] count=${String(titleRequestCount)}`);
      }

      const patchManualRes = await fastify1.inject({
        method: 'PATCH', url: `/api/sessions/${s1Id}`, payload: { title: '  手动锁定标题  ' },
      });
      const patchManualJson = recordUtils.toPlainObject(JSON.parse(patchManualRes.body));
      if (patchManualRes.statusCode !== 200
        || patchManualJson.title !== '手动锁定标题' || patchManualJson.titleSource !== 'manual') {
        errors.push(`[手动改标题接口异常] body=${patchManualRes.body}`);
      }

      await app1.bus.CallFn({
        from: 'check', plugin: 'sessions', fn: 'setTitle',
        args: [{ sessionId: s1Id, title: '不应覆盖的自动标题', source: 'auto' }],
        reason: '自检：验证 sessions.setTitle(auto) 绝不覆盖 manual 标题',
      });
      nextAutoTitle = '《补齐归档测试验证》';
      await fastify1.inject({ method: 'POST', url: `/api/sessions/${s1Id}/messages`, payload: { text: '继续二轮' } });
      await botsProbes.等待条件({
        timeoutMs: 4000,
        check: () => {
          const mem = botsProbes.读取会话({ app: app1, sessionId: s1Id });
          return mem !== undefined && mem.row.state === 'done' && mem.messages.length >= 4;
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      const detailAfterManualRes = await fastify1.inject({ method: 'GET', url: `/api/sessions/${s1Id}` });
      const detailAfterManual = recordUtils.toPlainObject(JSON.parse(detailAfterManualRes.body));
      const sessAfterManual = recordUtils.toPlainObject(detailAfterManual.session);
      if (titleRequestCount !== 1 || sessAfterManual.title !== '手动锁定标题'
        || sessAfterManual.titleSource !== 'manual') {
        errors.push(`[手动标题被覆盖] count=${String(titleRequestCount)} sess=${JSON.stringify(sessAfterManual)}`);
      }

      await fastify1.inject({ method: 'PATCH', url: `/api/sessions/${s1Id}`, payload: { title: '   ' } });
      await fastify1.inject({ method: 'POST', url: `/api/sessions/${s1Id}/messages`, payload: { text: '清空后再跑' } });
      const reAutoReady = await botsProbes.等待条件({
        timeoutMs: 4000,
        check: () => {
          const mem = botsProbes.读取会话({ app: app1, sessionId: s1Id });
          return mem !== undefined && mem.row.state === 'done'
            && mem.读取扩展数据('title') === '补齐归档测试验证';
        },
      });
      if (!reAutoReady) {
        errors.push('[清空手动标题后未恢复自动提炼] s1 未更新为 补齐归档测试验证');
      }

      const start2 = await fastify1.inject({
        method: 'POST', url: '/api/workspaces/ws-title-test/sessions',
        payload: { text: '第二条未归档对照会话', kind: 'front' },
      });
      const start2Json = recordUtils.toPlainObject(JSON.parse(start2.body));
      const s2Id = recordUtils.readStringField({ record: start2Json, keys: ['sessionId'] });
      await botsProbes.等待条件({
        timeoutMs: 4000,
        check: () => {
          const mem = botsProbes.读取会话({ app: app1, sessionId: s2Id });
          return mem !== undefined && mem.row.state === 'done';
        },
      });

      await checkPatchNegativeCases({ fastify: fastify1, sessionId: s1Id, errors });
      await checkArchiveHideAndRestore({ fastify: fastify1, s1: s1Id, s2: s2Id, errors });
    } finally {
      await app1.close();
    }

    const app2 = await mainEntry.createApp({
      dataDir: tempDir, configYaml, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      const fastify2 = input.getFastify(app2.ctx);
      const coldDetailRes = await fastify2.inject({ method: 'GET', url: `/api/sessions/${s1Id}` });
      const coldDetail = recordUtils.toPlainObject(JSON.parse(coldDetailRes.body));
      const coldSess = recordUtils.toPlainObject(coldDetail.session);
      const coldMapRes = await fastify2.inject({
        method: 'GET', url: '/api/workspaces/ws-title-test/sessions/map?includeArchived=1',
      });
      const coldMap = recordUtils.toPlainObject(JSON.parse(coldMapRes.body));
      const coldDefaultMapRes = await fastify2.inject({
        method: 'GET', url: '/api/workspaces/ws-title-test/sessions/map',
      });
      const coldDefaultMap = recordUtils.toPlainObject(JSON.parse(coldDefaultMapRes.body));
      if (coldSess.archived !== true || Number(coldSess.archivedAt) <= 0
        || coldSess.title !== '补齐归档测试验证'
        || Number(coldMap.archivedCount) !== 1 || Number(coldMap.count) !== 2
        || Number(coldDefaultMap.count) !== 1 || Number(coldDefaultMap.archivedCount) !== 1) {
        errors.push(`[重启持久化校验失败] sess=${JSON.stringify(coldSess)} map=${JSON.stringify(coldMap)}`);
      }
    } finally {
      await app2.close();
    }

    hangTitleRequest = true;
    const app3 = await mainEntry.createApp({
      dataDir: tempDir, configYaml, logDir: '', consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    const fastify3 = input.getFastify(app3.ctx);
    await fastify3.inject({
      method: 'POST', url: '/api/workspaces/ws-title-test/sessions',
      payload: { text: '验证停机取消在途标题请求', kind: 'front' },
    });
    await botsProbes.等待条件({ timeoutMs: 4000, check: () => hangingTitleEntered });
    const closeStartMs = Date.now();
    await app3.close();
    const closeElapsedMs = Date.now() - closeStartMs;
    await botsProbes.等待条件({ timeoutMs: 2000, check: () => hangingTitleAborted });
    if (!hangingTitleEntered || closeElapsedMs >= 2000 || !hangingTitleAborted) {
      errors.push(
        `[停机中止在途标题失败] entered=${String(hangingTitleEntered)} `
        + `aborted=${String(hangingTitleAborted)} elapsed=${String(closeElapsedMs)}ms`,
      );
    }
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
