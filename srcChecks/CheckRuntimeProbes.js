// @ts-check
/**
 * 积木 AI 扩展运行时自检探针（供 Check_App.ts 调用）：
 * 实测两级日志文件与 AsyncLocalStorage 自动切片、bun:sqlite + Drizzle Store/SessionStore 落盘，
 * 以及 ch_web_api 全量 HTTP/鉴权/脱敏路由（Bun 1.3.14 运行时 0 假桩直跑）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import * as drizzle from 'drizzle-orm';
import * as mainEntry from '../src/Main.js';
import * as sessionSchema from '../src/plugins/session-store/Schema.js';
import * as entryTraceProbes from './CheckEntryTraceProbes.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/**
 * 统计字符串中精确子串出现的次数。
 * 建议英文：countSubstring
 * @param {{ readonly text: string, readonly needle: string }} input 原文本与待查找子串。
 * @returns {number} 命中次数。
 */
function 统计子串次数(input) {
  let count = 0;
  let offset = 0;
  while (offset < input.text.length) {
    const foundAt = input.text.indexOf(input.needle, offset);
    if (foundAt === -1) {
      break;
    }

    count += 1;
    offset = foundAt + input.needle.length;
  }
  return count;
}

/**
 * 实测 Bus 两级日志结构：总日志仅记 [SESSION] 指针行，单会话切片日志承接该会话全部轨迹。
 * 建议英文：checkTwoLevelSessionLogs
 * @param {string[]} errors 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查两级会话日志(errors) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-twolevel-'));
  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: '',
    consoleLog: false,
    enableStore: false,
  });

  try {
    if (!/jimu-\d{8}\.log$/u.test(app.bus.logFilePath) || !fs.existsSync(app.bus.logFilePath)) {
      errors.push(`[两级日志失效] 未创建按天总日志：${app.bus.logFilePath}`);
    }

    const session = app.bus.CallFn({
      from: 'check',
      plugin: 'sessions',
      fn: 'create',
      args: [{ model: 'xiaomi/mimo-v2.6-flash' }],
      reason: '自检验证两级切片日志与指针登记',
    });
    const sessionId = session.row.id;
    const expectedPath = app.bus.CallFn({
      from: 'check',
      plugin: 'sessions',
      fn: 'getLogPath',
      args: [sessionId],
      reason: '验证 sessions.getLogPath 返回有效切片路径',
    });
    const expectedSuffix = path.join('sessions', `${sessionId}.log`);
    if (expectedPath.length === 0 || !expectedPath.endsWith(expectedSuffix)) {
      errors.push(`[切片路径不一致] sessions.getLogPath=${expectedPath}`);
    }

    const asyncReason = '验证 ALS 异步上下文自动归属切片日志';
    await app.bus.RunWithScope({
      scopeId: sessionId,
      fn: async () => {
        await Promise.resolve();
        app.bus.CallFn({
          from: 'check',
          plugin: 'resources',
          fn: 'resolveModel',
          args: ['xiaomi/mimo-v2.6-flash'],
          reason: asyncReason,
        });
      },
    });

    session.send('两级日志切片测试消息');

    const masterText = fs.readFileSync(app.bus.logFilePath, 'utf8');
    const pointerTarget = `logs/sessions/${sessionId}.log`;
    // 验证总日志仅保留唯一一条 [SESSION] 指针，绝不混入单会话细节轨迹。
    if (!masterText.includes(`[SESSION] ${sessionId}`) || !masterText.includes(pointerTarget)) {
      errors.push('[总日志指针缺失] jimu-YYYYMMDD.log 未登记 [SESSION] 切片指针行');
    }
    if (统计子串次数({ text: masterText, needle: `[SESSION] ${sessionId}` }) !== 1) {
      errors.push('[总日志指针重复] 同一会话不应在总日志重复登记多条指针行');
    }
    if (masterText.includes(asyncReason) || masterText.includes('两级日志切片测试消息')) {
      errors.push('[总日志污染] 单会话细节调用或消息正文泄漏进每日总日志');
    }

    if (!fs.existsSync(expectedPath)) {
      errors.push(`[切片日志缺失] 未生成会话切片文件：${expectedPath}`);
    }
    if (fs.existsSync(expectedPath)) {
      const sliceText = fs.readFileSync(expectedPath, 'utf8');
      if (!sliceText.includes(asyncReason) || !sliceText.includes('session/new-message')) {
        errors.push('[切片内容缺失] 会话切片日志未完整记录 ALS 调用与 [EMIT] 事件');
      }
      if (!sliceText.includes('├─ 详情：') || !sliceText.includes('JSON: ../payloads/')) {
        errors.push('[格式化日志缺失] 会话切片日志未生成折行详情或可点击 JSON 快照路径');
      }
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 实测 Store + SessionStore（Drizzle + bun:sqlite）以及 ch_web_api 全量核心路由与脱敏鉴权。
 * 建议英文：checkStoreAndWebApi
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 测试实例回调。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查存储与HTTP渠道(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-store-http-'));
  const secretApiKey = 'demo-secret-key-should-mask';
  const secretToken = 'demo-server-token-should-mask';
  const sampleYaml = [
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    `    api_key: ${secretApiKey}`,
    '    models: [m1]',
    'bots:',
    '  - id: demo-bot',
    '    name: 自检助手',
    '    model: demo/m1',
    '    system_prompt: 你是积木自检助手',
    '    workspace: default',
    'server:',
    `  token: ${secretToken}`,
  ].join('\n');

  // 启动前在 jimu.db 预置一条仅存在于旧 sessions+messages 的历史消息，验证启动一次性回填至 bot_messages。
  const legacyTs = Date.now() - 60_000;
  const legacySid = '20250101000000000001';
  const legacyMid = '20250101000000000002';
  const seedDb = new Database(path.join(tempDir, 'jimu.db'));
  try {
    seedDb.exec(sessionSchema.SESSIONS_CREATE_SQL);
    seedDb.exec(sessionSchema.MESSAGES_CREATE_SQL);
    seedDb.exec(sessionSchema.BOT_MESSAGES_CREATE_SQL);
    const insSess = seedDb.prepare(
      'INSERT INTO sessions (id, bot_id, bot_name, workspace, workspace_id, kind, channel, model, state, steps,'
        + ' reply, meta_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    try {
      insSess.run(
        legacySid, 'demo-bot', '自检助手', 'default', 'default', 'front', 'http', 'demo/m1', 'done', 1, '旧回复',
        '{}', legacyTs, legacyTs + 1,
      );
    } finally {
      insSess.finalize();
    }
    const insMsg = seedDb.prepare(
      'INSERT INTO messages (id, session_id, seq, role, text, tool_calls_json, tool_call_id, is_error, timestamp)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    try {
      insMsg.run(legacyMid, legacySid, 1, 'user', '旧表历史消息-兼容回填', '', '', 0, legacyTs);
    } finally {
      insMsg.finalize();
    }
  } finally {
    seedDb.close(true);
  }

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: sampleYaml,
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });

  try {
    await 检查Store与会话落盘({ app, errors: input.errors });
    await 检查HTTP渠道接口({
      app,
      getFastify: input.getFastify,
      secretApiKey,
      secretToken,
      errors: input.errors,
    });
    await entryTraceProbes.检查入站入口轨迹({
      errors: input.errors,
      getFastify: input.getFastify,
    });
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 验证 Store 建表台账、Drizzle 强类型查询与 SessionStore 自动落盘链路。
 * 建议英文：checkStoreAndSessionPersistence
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误列表。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查Store与会话落盘(input) {
  const app = input.app;
  const errors = input.errors;
  const dbPath = app.bus.ReadVal({
    from: 'check',
    plugin: 'store',
    key: 'dbPath',
    reason: '校验默认 SQLite 数据库文件路径后缀',
  });
  if (!dbPath.endsWith('jimu.db')) {
    errors.push(`[Store 路径违例] 默认 dbPath 应以 jimu.db 结尾，实际：${dbPath}`);
  }

  const ledgerRows = app.bus.CallFn({
    from: 'check',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'SELECT table_name FROM _store_tables ORDER BY table_name' }],
    reason: '核验 _store_tables 登记账本',
  });
  /** @type {string[]} */
  const tableNames = [];
  for (const row of ledgerRows) {
    if (typeof row.table_name === 'string') {
      tableNames.push(row.table_name);
    }
  }
  for (const expectedTable of ['sessions', 'messages', 'bot_messages', 'web_preferences']) {
    if (!tableNames.includes(expectedTable)) {
      errors.push(`[Store 账本缺失] _store_tables 未登记数据表：${expectedTable}`);
    }
  }

  app.bus.CallFn({
    from: 'check',
    plugin: 'store',
    fn: 'registerTable',
    args: [
      {
        plugin: 'check',
        name: 'check_probe_items',
        createSql: `
CREATE TABLE IF NOT EXISTS check_probe_items (
  id          TEXT    PRIMARY KEY,                    -- 探针测试记录主键
  label       TEXT    NOT NULL,                       -- 探针测试标签文本
  ext_json    TEXT    NOT NULL DEFAULT '{}'           -- 预留扩展字段 JSON，未知新字段先落此列避免频繁改表
);`.trim(),
      },
    ],
    reason: '验证插件通过 Store 注册自定义业务表',
  });
  app.bus.CallFn({
    from: 'check',
    plugin: 'store',
    fn: 'runSql',
    args: [
      {
        sql: 'INSERT INTO check_probe_items (id, label) VALUES (?, ?)',
        params: ['k1', 'ok'],
      },
    ],
    reason: '验证参数化 SQL 写入',
  });
  const inserted = app.bus.CallFn({
    from: 'check',
    plugin: 'store',
    fn: 'queryOne',
    args: [{ sql: 'SELECT id, label FROM check_probe_items WHERE id = ?', params: ['k1'] }],
    reason: '验证参数化 SQL 读取',
  });
  if (inserted === undefined || inserted.label !== 'ok') {
    errors.push('[Store 读写失败] check_probe_items 插入后查询不一致');
  }

  const probeSession = app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'create',
    args: [{ model: 'demo/m1', meta: { botId: 'demo-bot', botName: '自检助手', workspace: 'default' } }],
    reason: '创建会话验证 SessionStore 自动持久化',
  });
  probeSession.send('持久化自检第一条消息');
  probeSession.stop('自检状态切换停止');

  const recentList = await app.bus.CallFn({
    from: 'check',
    plugin: 'sessionStore',
    fn: 'listRecentSessions',
    args: [{ botId: 'demo-bot', limit: 20 }],
    reason: '查询持久化会话列表核验落盘结果',
  });
  if (!recentList.some((item) => item.id === probeSession.row.id && item.state === 'stopped')) {
    errors.push('[SessionStore 列表缺失] 持久化会话摘要未正确更新为 stopped');
  }

  const detail = await app.bus.CallFn({
    from: 'check',
    plugin: 'sessionStore',
    fn: 'getSessionDetail',
    args: [{ sessionId: probeSession.row.id }],
    reason: '读取持久化会话详情与消息轨迹',
  });
  if (detail === undefined || detail.transcript.length !== 1 || detail.transcript[0].text !== '持久化自检第一条消息') {
    errors.push('[SessionStore 详情缺失] 会话消息未完整持久化');
  }
  const msgList = await app.bus.CallFn({
    from: 'check',
    plugin: 'sessionStore',
    fn: 'getSessionMessages',
    args: [{ sessionId: probeSession.row.id }],
    reason: '读取持久化会话消息列表',
  });
  if (msgList.length !== 1 || msgList[0].text !== '持久化自检第一条消息') {
    errors.push('[SessionStore 消息缺失] getSessionMessages 未返回完整消息');
  }

  const botMsgs = await app.bus.CallFn({
    from: 'check',
    plugin: 'sessionStore',
    fn: 'listBotMessages',
    args: [{ botId: 'demo-bot', limit: 20 }],
    reason: '验证 bot_messages 双写与旧表历史消息启动回填按时间升序返回',
  });
  if (
    botMsgs.length < 2
    || botMsgs[0].content !== '旧表历史消息-兼容回填'
    || botMsgs[botMsgs.length - 1].content !== '持久化自检第一条消息'
  ) {
    errors.push(`[bot_messages 兼容失败] listBotMessages 返回异常：${JSON.stringify(botMsgs)}`);
  }

  const sharedDb = app.bus.ReadVal({
    from: 'check',
    plugin: 'store',
    key: 'db',
    reason: '使用共享 Drizzle ORM 实例直接验证强类型查询',
  });
  const drizzleRows = sharedDb
    .select()
    .from(sessionSchema.sessionsTable)
    .where(drizzle.eq(sessionSchema.sessionsTable.id, probeSession.row.id))
    .all();
  if (drizzleRows.length !== 1) {
    errors.push('[Drizzle 直查失败] 通过 store.db 查询 sessions 表行数不等于 1');
  }
}

/**
 * 使用 Fastify inject 验证 ch_web_api 核心接口、精简能力门控、配置脱敏与远端 401 鉴权边界。
 * 建议英文：checkWebApiRoutes
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 *   readonly secretApiKey: string,
 *   readonly secretToken: string,
 *   readonly errors: string[],
 * }} input 应用句柄、提取 Fastify 回调、测试密钥与错误数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查HTTP渠道接口(input) {
  const fastify = input.getFastify(input.app.ctx);
  const errors = input.errors;

  const healthRes = await fastify.inject({ method: 'GET', url: '/api/health' });
  if (healthRes.statusCode !== 200) {
    errors.push(`[HTTP 探针失败] /api/health 状态码=${String(healthRes.statusCode)}`);
  }
  /** @type {unknown} */
  const parsedHealth = JSON.parse(healthRes.body);
  const healthJson = recordUtils.toPlainObject(parsedHealth);
  const navs = healthJson.enabledNavs;
  const caps = recordUtils.toPlainObject(healthJson.capabilities);
  if (!Array.isArray(navs) || !navs.includes('bots') || !navs.includes('workspace')) {
    errors.push(`[能力门控失败] enabledNavs 预期包含 'bots' 与 'workspace'，实际：${JSON.stringify(navs)}`);
  }
  if (caps.tasks !== false || caps.workspace !== true || caps.arch !== false) {
    errors.push('[能力门控失败] tasks / arch 应为 false 且 workspace 应为 true');
  }
  if (caps.settings !== true || caps.guide !== true || caps.theme !== true) {
    errors.push('[能力门控失败] settings / guide / theme 应保持 true');
  }

  const authLocalRes = await fastify.inject({ method: 'GET', url: '/api/auth/me' });
  if (authLocalRes.statusCode !== 200) {
    errors.push(`[HTTP 鉴权失败] 本机 /api/auth/me 预期 200，实际=${String(authLocalRes.statusCode)}`);
  }
  const authRemoteReject = await fastify.inject({
    method: 'GET',
    url: '/api/auth/me',
    remoteAddress: '10.20.30.40',
  });
  if (authRemoteReject.statusCode !== 401) {
    errors.push(`[HTTP 鉴权漏洞] 远端无令牌访问预期 401，实际=${String(authRemoteReject.statusCode)}`);
  }
  const authRemotePass = await fastify.inject({
    method: 'GET',
    url: '/api/auth/me',
    remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${input.secretToken}` },
  });
  if (authRemotePass.statusCode !== 200) {
    errors.push(`[HTTP 令牌失效] 远端持有效令牌预期 200，实际=${String(authRemotePass.statusCode)}`);
  }

  const botsRes = await fastify.inject({ method: 'GET', url: '/api/bots' });
  if (botsRes.statusCode !== 200 || !botsRes.body.includes('demo-bot')) {
    errors.push('[HTTP Bots 失败] /api/bots 未返回配置机器人 demo-bot');
  }

  const botMsgsRemoteReject = await fastify.inject({
    method: 'GET',
    url: '/api/bots/demo-bot/messages',
    remoteAddress: '10.20.30.40',
  });
  if (botMsgsRemoteReject.statusCode !== 401) {
    errors.push(`[Bot 消息流鉴权漏洞] 远端无令牌预期 401，实际=${String(botMsgsRemoteReject.statusCode)}`);
  }
  const botMsgsRes = await fastify.inject({ method: 'GET', url: '/api/bots/demo-bot/messages?limit=50' });
  const botMsgsJson = recordUtils.toPlainObject(JSON.parse(botMsgsRes.body));
  if (
    botMsgsRes.statusCode !== 200
    || botMsgsJson.ok !== true
    || botMsgsJson.botId !== 'demo-bot'
    || !Array.isArray(botMsgsJson.messages)
    || botMsgsJson.messages.length < 2
  ) {
    errors.push(`[Bot 消息流接口失败] GET /api/bots/demo-bot/messages 返回异常：${botMsgsRes.body}`);
  }

  const settingsRes = await fastify.inject({ method: 'GET', url: '/api/settings' });
  if (settingsRes.statusCode !== 200 || !settingsRes.body.includes('***')) {
    errors.push('[HTTP 脱敏失败] /api/settings 未返回脱敏后的 *** 占位');
  }
  if (settingsRes.body.includes(input.secretApiKey) || settingsRes.body.includes(input.secretToken)) {
    errors.push('[HTTP 密钥泄漏] /api/settings 响应正文包含明文 api_key 或 token');
  }

  const prefPatch = await fastify.inject({
    method: 'PATCH',
    url: '/api/auth/preferences',
    payload: { preferences: { theme: 'dark-tech', guideCompleted: ['bots-first-chat'] } },
  });
  const prefGet = await fastify.inject({ method: 'GET', url: '/api/auth/preferences' });
  if (prefPatch.statusCode !== 200 || prefGet.statusCode !== 200 || !prefGet.body.includes('dark-tech')) {
    errors.push('[HTTP 偏好失败] /api/auth/preferences 读写往返未命中持久化结果');
  }

  const sessionsRes = await fastify.inject({ method: 'GET', url: '/api/sessions' });
  if (sessionsRes.statusCode !== 200 || !sessionsRes.body.includes('demo-bot')) {
    errors.push('[HTTP 会话失败] /api/sessions 未返回已持久化的自检会话');
  }
  let targetSid = '';
  const sessionsJson = recordUtils.toPlainObject(JSON.parse(sessionsRes.body));
  const rawSessionList = sessionsJson.sessions;
  if (Array.isArray(rawSessionList) && rawSessionList.length > 0) {
    const firstSessObj = recordUtils.toPlainObject(rawSessionList[0]);
    targetSid = recordUtils.readStringField({ record: firstSessObj, keys: ['id'] });
    const logRemoteReject = await fastify.inject({
      method: 'GET',
      url: `/api/sessions/${targetSid}/log`,
      remoteAddress: '10.20.30.40',
    });
    if (logRemoteReject.statusCode !== 401) {
      errors.push(`[会话日志鉴权漏洞] 远端无令牌访问预期 401，实际=${String(logRemoteReject.statusCode)}`);
    }
    const logLocalRes = await fastify.inject({ method: 'GET', url: `/api/sessions/${targetSid}/log` });
    const logJson = recordUtils.toPlainObject(JSON.parse(logLocalRes.body));
    const logLines = logJson.lines;
    if (
      logLocalRes.statusCode !== 200
      || logJson.ok !== true
      || logJson.sessionId !== targetSid
      || !Array.isArray(logLines)
      || logLines.length === 0
      || !logLines.some((line) => typeof line === 'string' && line.includes('session/new-message'))
    ) {
      errors.push(`[会话日志接口失败] GET /api/sessions/${targetSid}/log 返回异常：${logLocalRes.body}`);
    }
  }

  const clientLogsRemoteReject = await fastify.inject({
    method: 'POST',
    url: '/api/client-logs',
    remoteAddress: '10.20.30.40',
    payload: { entries: [{ tag: 'INFO', from: 'ui', target: 'probe', reason: '未鉴权远端拦截' }] },
  });
  if (clientLogsRemoteReject.statusCode !== 401) {
    errors.push(`[前端日志鉴权漏洞] 远端无令牌预期 401，实际=${String(clientLogsRemoteReject.statusCode)}`);
  }

  const oversizedDetail = 'x'.repeat(700);
  const clientLogsRes = await fastify.inject({
    method: 'POST',
    url: '/api/client-logs',
    payload: {
      entries: [
        {
          ts: '12:34:56.789',
          tag: 'ACTION',
          from: 'bots-chat',
          target: 'ChatStore.sendMessage',
          reason: '自检验证前端竖线日志落盘',
          detail: oversizedDetail,
        },
      ],
    },
  });
  const clientLogsJson = recordUtils.toPlainObject(JSON.parse(clientLogsRes.body));
  const webLogFile = recordUtils.readStringField({ record: clientLogsJson, keys: ['logFile'] });
  const absWebLogFile = path.resolve(path.dirname(input.app.bus.logFilePath), path.basename(webLogFile));
  if (
    clientLogsRes.statusCode !== 200
    || clientLogsJson.ok !== true
    || clientLogsJson.written !== 1
    || !/^logs\/web-\d{8}\.log$/u.test(webLogFile)
    || !fs.existsSync(absWebLogFile)
  ) {
    errors.push(`[前端日志落盘失败] POST /api/client-logs 响应或文件异常：${clientLogsRes.body}`);
  }
  if (fs.existsSync(absWebLogFile)) {
    const webLogLines = fs.readFileSync(absWebLogFile, 'utf8').trim().split(/\r?\n/u);
    const firstWebLine = webLogLines[0];
    if (
      firstWebLine === undefined
      || !firstWebLine.includes('[ACTION]')
      || !firstWebLine.includes('自检验证前端竖线日志落盘')
      || firstWebLine.length > 500
    ) {
      errors.push('[前端日志格式违例] web-YYYYMMDD.log 未包含竖线内容或超出 500 字符单行上限');
    }
  }
  const mapSilentRes = await fastify.inject({ method: 'GET', url: '/api/sessions/map?botId=demo-bot' });
  if (mapSilentRes.statusCode !== 200) {
    errors.push(`[地图静默探针] GET /api/sessions/map 预期 200，实际=${String(mapSilentRes.statusCode)}`);
  }
  if (fs.existsSync(input.app.bus.logFilePath)) {
    const busMasterText = fs.readFileSync(input.app.bus.logFilePath, 'utf8');
    if (busMasterText.includes('/api/client-logs') || busMasterText.includes('自检验证前端竖线日志落盘')) {
      errors.push('[前端日志静默失效] POST /api/client-logs 不应写入主日志 jimu-YYYYMMDD.log');
    }
    if (busMasterText.includes('/api/sessions/map')) {
      errors.push('[地图轮询静默失效] GET /api/sessions/map 不应写入主日志 jimu-YYYYMMDD.log');
    }
    if (busMasterText.includes('/api/bots/demo-bot/messages')) {
      errors.push('[聊天流轮询静默失效] GET /api/bots/:botId/messages 不应写入主日志 jimu-YYYYMMDD.log');
    }
    if (targetSid.length > 0 && busMasterText.includes(`/api/sessions/${targetSid}/log`)) {
      errors.push('[会话日志静默失效] GET /api/sessions/:id/log 不应写入主日志 jimu-YYYYMMDD.log');
    }
  }

  const distIndexPath = path.resolve(process.cwd(), 'dist', 'web', 'index.html');
  if (fs.existsSync(distIndexPath)) {
    const htmlRes = await fastify.inject({ method: 'GET', url: '/' });
    if (htmlRes.statusCode !== 200 || !htmlRes.body.includes('<div id="root">')) {
      errors.push(`[HTTP 静态托管失败] GET / 状态码=${String(htmlRes.statusCode)}`);
    }
  }
}
