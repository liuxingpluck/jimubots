// @ts-check
/**
 * 积木 AI 590 持久化索引分页、可配置编辑器跳转与多 Bot 三列自检探针：
 * 1. 验证 bot_messages (bot_id, created_at DESC, id DESC) 复合索引与 before 游标无重复翻页；
 * 2. 验证 dev.editor_path 解析、/api/settings 零宿主机路径暴露与自定义编辑器启动命令构造；
 * 3. 验证 sessions 多 Bot 三列（origin_bot_id/current_bot_id/handled_bot_ids）落库、切换去重、
 *    老库在线 ALTER TABLE 自动迁移、Db_Upgrade 兼容升级与 /api/sessions/map 输出。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import * as dbUpgrade from '../scripts/Db_Upgrade.js';
import * as mainEntry from '../src/Main.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as configParser from '../src/utils/ConfigParser.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 不含新三列与复合索引的老版本 SQLite 建表脚本（用于迁移兼容实测）。 */
const LEGACY_SESSIONS_DDL = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  bot_name TEXT NOT NULL,
  workspace TEXT NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL,
  steps INTEGER NOT NULL,
  reply TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  tool_calls_json TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  is_error INTEGER NOT NULL,
  timestamp INTEGER NOT NULL
);
CREATE TABLE bot_messages (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  sender TEXT NOT NULL DEFAULT 'user',
  role TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'web',
  content TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  ext_json TEXT NOT NULL DEFAULT '{}'
);`.trim();

/**
 * 校验 bot_messages 复合索引、before 游标翻页、dev.editor_path 解析脱敏与多 Bot 三列落库及地图返回。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查索引分页与编辑器和多Bot归属(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-audit-web-'));
  const customEditorYaml = [
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: k',
    '    models: [m1]',
    'bots:',
    '  - id: demo-bot',
    '    name: 自检助手',
    '    model: demo/m1',
    '    workspace: default',
    '  - id: coder-bot',
    '    name: 研发助手',
    '    model: demo/m1',
    '    workspace: default',
    'dev:',
    `  editor_path: ${JSON.stringify(process.execPath)}`,
  ].join('\n');

  const parsedCfg = configParser.parseConfigYaml(customEditorYaml);
  if (parsedCfg.dev === undefined || parsedCfg.dev.editorPath !== process.execPath) {
    errors.push(`[editor_path 解析失败] dev=${JSON.stringify(parsedCfg.dev)}`);
  }

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: customEditorYaml,
    logDir: '',
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
      /** @type {unknown} */ (app.ctx.get('webApi'))
    ).getFastifyForTest();

    // 1. 验证复合索引 idx_bot_messages_bot_created 存在且 before 游标分页无重无漏。
    const idxRows = app.bus.CallFn({
      from: 'check', plugin: 'store', fn: 'queryAll',
      args: [{ sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_messages_bot_created';" }],
      reason: '自检：确认 bot_messages 复合索引已创建',
    });
    if (idxRows.length !== 1) {
      errors.push('[索引升级缺失] sqlite_master 未找到 idx_bot_messages_bot_created');
    }

    const baseTs = Date.now() - 10_000;
    const pageSess = botsProbes.创建会话({ app, botId: 'demo-bot', channel: 'web' });
    for (let i = 1; i <= 5; i += 1) {
      pageSess.appendMessage({ content: `分页消息-${String(i)}`, createdAt: baseTs + i * 100 });
    }
    pageSess.stop('完成写入用于分页验证');

    const p1 = await app.bus.CallFn({
      from: 'check', plugin: 'sessionStore', fn: 'listBotMessages',
      args: [{ botId: 'demo-bot', limit: 2 }],
      reason: '自检：查询最新一页 2 条聊天流',
    });
    if (p1.length !== 2 || p1[0].content !== '分页消息-4' || p1[1].content !== '分页消息-5') {
      errors.push(`[分页首页异常] p1=${JSON.stringify(p1.map((m) => m.content))}`);
    }
    const p2Res = await fastify.inject({
      method: 'GET',
      url: `/api/bots/demo-bot/messages?limit=2&before=${encodeURIComponent(p1[0].id)}`,
    });
    const p2Json = recordUtils.toPlainObject(JSON.parse(p2Res.body));
    const p2Msgs = /** @type {Array<{ content: string }>} */ (p2Json.messages);
    if (
      p2Res.statusCode !== 200
      || !Array.isArray(p2Msgs)
      || p2Msgs.length !== 2
      || p2Msgs[0].content !== '分页消息-2'
      || p2Msgs[1].content !== '分页消息-3'
    ) {
      errors.push(`[before 游标分页异常] body=${p2Res.body}`);
    }

    // 2. 验证 /api/settings 绝不暴露宿主机 editor_path，并验证自定义编辑器启动指令解析。
    const settingsRes = await fastify.inject({ method: 'GET', url: '/api/settings' });
    if (settingsRes.statusCode !== 200 || settingsRes.body.includes(process.execPath)) {
      errors.push(`[设置路径泄漏] /api/settings 不应返回宿主机 editor_path：${settingsRes.body}`);
    }
    const settingsJson = recordUtils.toPlainObject(JSON.parse(settingsRes.body));
    const settingsInner = recordUtils.toPlainObject(settingsJson.settings);
    const devSettings = recordUtils.toPlainObject(settingsInner.dev);
    if (devSettings.editorConfigured !== true) {
      errors.push(`[设置字段缺失] 预期 settings.dev.editorConfigured=true：${settingsRes.body}`);
    }

    const openRes = await fastify.inject({
      method: 'POST',
      url: '/api/dev/open-in-vscode',
      payload: { location: 'Tools.js:1' },
    });
    if (openRes.statusCode !== 200 || openRes.body.includes(process.execPath)) {
      errors.push(`[开发跳转路由异常] status=${String(openRes.statusCode)} body=${openRes.body}`);
    }

    // 3. 验证多 Bot 三列切换去重保序、持久化落库与会话地图节点输出（含 front -> work 树分支）。
    pageSess.switchCurrentBot({ botId: 'coder-bot' });
    pageSess.switchCurrentBot({ botId: 'review-bot' });
    pageSess.switchCurrentBot({ botId: 'coder-bot' });
    const expectedHandledJson = JSON.stringify(['demo-bot', 'coder-bot', 'review-bot']);
    if (
      pageSess.row.originBotId !== 'demo-bot'
      || pageSess.row.currentBotId !== 'coder-bot'
      || JSON.stringify(pageSess.row.handledBotIds) !== expectedHandledJson
    ) {
      const actualJson = JSON.stringify(pageSess.row.handledBotIds);
      errors.push(`[多Bot切换异常] origin=${pageSess.row.originBotId} handled=${actualJson}`);
    }

    const workBranch = app.bus.CallFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{
        kind: 'work', model: 'demo/m1',
        meta: { botId: 'demo-bot', forkFromSessionId: pageSess.row.id },
      }],
      reason: '自检：创建前台主干派生的后台 work 子节点用于验证地图返回',
    });
    workBranch.appendMessage({ content: '后台分支任务' });
    workBranch.stop('完成');

    const storedSummary = await app.bus.CallFn({
      from: 'check', plugin: 'sessionStore', fn: 'getSessionDetail',
      args: [{ sessionId: pageSess.row.id }],
      reason: '自检：确认多 Bot 三列已同步落盘至 SQLite sessions 表',
    });
    if (
      storedSummary === undefined
      || storedSummary.originBotId !== 'demo-bot'
      || storedSummary.currentBotId !== 'coder-bot'
      || storedSummary.handledBotIds.length !== 3
    ) {
      errors.push(`[多Bot持久化异常] summary=${JSON.stringify(storedSummary)}`);
    }

    const mapRes = await fastify.inject({ method: 'GET', url: '/api/sessions/map?limit=50' });
    const mapJson = recordUtils.toPlainObject(JSON.parse(mapRes.body));
    const mapNodes = /** @type {Array<Record<string, unknown>>} */ (mapJson.nodes);
    const parentNode = mapNodes.find((n) => n.id === pageSess.row.id);
    const childNode = mapNodes.find((n) => n.id === workBranch.row.id);
    if (
      parentNode === undefined
      || childNode === undefined
      || parentNode.kind !== 'front'
      || childNode.kind !== 'work'
      || parentNode.originBotId !== 'demo-bot'
      || parentNode.currentBotId !== 'coder-bot'
    ) {
      errors.push(`[地图多Bot节点异常] parent=${JSON.stringify(parentNode)} child=${JSON.stringify(childNode)}`);
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 校验老旧 SQLite 数据库在 SessionStore 在线启动与 Db_Upgrade 脚本下均可无损自动升级兼容。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查旧库在线迁移与升级脚本(input) {
  const errors = input.errors;
  const tempOnlineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-legacy-online-'));
  const tempScriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-legacy-script-'));
  try {
    const legacySid = '20240101000000000001';
    /**
     * 写入不含多 Bot 三列的老旧 SQLite 数据文件。
     * @param {string} dbPath SQLite 文件路径。
     */
    const seedOldDb = (dbPath) => {
      const db = new Database(dbPath);
      try {
        db.exec(LEGACY_SESSIONS_DDL);
        const insertCols = 'id, bot_id, bot_name, workspace, kind, channel, model, state, steps, reply, '
          + 'meta_json, created_at, updated_at';
        const stmt = db.prepare(`INSERT INTO sessions (${insertCols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        try {
          stmt.run(
            legacySid, 'demo-bot', '老机器人', 'default', 'front', 'http', 'demo/m1', 'done', 1, '老回复', '{}',
            1000, 1001,
          );
        } finally {
          stmt.finalize();
        }
      } finally {
        db.close(true);
      }
    };

    seedOldDb(path.join(tempOnlineDir, 'jimu.db'));
    seedOldDb(path.join(tempScriptDir, 'jimu.db'));

    const app = await mainEntry.createApp({
      dataDir: tempOnlineDir,
      configYaml: '',
      logDir: '',
      consoleLog: false,
      enableLog: false,
    });
    try {
      const legacyDetail = await app.bus.CallFn({
        from: 'check', plugin: 'sessionStore', fn: 'getSessionDetail',
        args: [{ sessionId: legacySid }],
        reason: '自检：验证无新三列的老库在线启动后可正确读取并补齐默认值',
      });
      if (
        legacyDetail === undefined
        || legacyDetail.originBotId !== 'demo-bot'
        || legacyDetail.handledBotIds[0] !== 'demo-bot'
      ) {
        errors.push(`[老库在线迁移失败] detail=${JSON.stringify(legacyDetail)}`);
      }
    } finally {
      await app.close();
    }

    const scriptDbPath = path.join(tempScriptDir, 'jimu.db');
    const dryReport = dbUpgrade.runDbUpgrade({ dbPath: scriptDbPath, dryRun: true });
    const applyReport = dbUpgrade.runDbUpgrade({ dbPath: scriptDbPath, dryRun: false });
    const rerunReport = dbUpgrade.runDbUpgrade({ dbPath: scriptDbPath, dryRun: false });
    if (dryReport.status !== 'planned' || applyReport.status !== 'upgraded' || rerunReport.status !== 'up-to-date') {
      const reportSummary = `dry=${dryReport.status} apply=${applyReport.status} rerun=${rerunReport.status}`;
      errors.push(`[Db_Upgrade 状态异常] ${reportSummary}`);
    }
  } finally {
    fs.rmSync(tempOnlineDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(tempScriptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 等待指定会话退出 running 状态（供异步路由 POST /api/sessions/:id/messages 自检轮询）。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly sessionId: string }} input 应用与会话 ID。
 * @returns {Promise<import('../src/types/Types.ts').SessionInstance | undefined>} 收工后的内存会话实例。
 */
async function waitSessionIdleForProbe(input) {
  for (let i = 0; i < 60; i += 1) {
    const sess = input.app.bus.CallFn({
      from: 'check',
      plugin: 'sessions',
      fn: 'peek',
      args: [input.sessionId],
      reason: '自检：只读轮询异步追加消息会话是否完成推理',
    });
    if (sess !== undefined && sess.row.state !== 'running') {
      return sess;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  return input.app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'peek',
    args: [input.sessionId],
    reason: '自检：超时读取异步追加消息会话最终状态',
  });
}

/**
 * 实测 POST /api/sessions/:id/messages：覆盖内存会话动态切模型/切机器人续聊、重启冷恢复历史续聊与 400/401/404/409 边界。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查已有会话追加多轮消息接口(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-append-route-'));
  const probeYaml = [
    'server:',
    '  token: append-probe-token',
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: k',
    '    models: [m1, m2]',
    'bots:',
    '  - id: demo-bot',
    '    name: 自检助手',
    '    model: demo/m1',
    '    workspace: default',
    '  - id: coder-bot',
    '    name: 研发助手',
    '    model: demo/m2',
    '    workspace: default',
  ].join('\n');

  /**
   * 为探针应用挂接确定性回声模型关口（回传模型、当前机器人、历史消息总数与最新用户输入）。
   * @param {import('../src/Bus.ts').JimuApp} app 目标应用实例。
   */
  const mountEchoProbe = (app) => {
    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'echoAppendMultiTurn',
      reason: '自检：拦截模型调用并回传生效模型、机器人与完整历史长度',
      handler: (req) => {
        const count = req.messages.length;
        const firstText = req.messages[0].text;
        const lastText = req.messages[count - 1].text;
        const summary = [
          `model=${req.model}`,
          `bot=${req.session.row.currentBotId}`,
          `n=${String(count)}`,
          `first=${firstText}`,
          `last=${lastText}`,
        ].join('|');
        req.answer = { text: summary, toolCalls: [] };
      },
    });
  };

  /** 跨重启冷恢复验证目标会话 ID @type {string} */
  let targetSessionId;
  try {

    //==========================================================
    //  1. 首次启动：创建首轮会话并用 POST /api/sessions/:id/messages 动态切模型+切机器人续聊
    //==========================================================
    const app1 = await mainEntry.createApp({
      dataDir: tempDir,
      configYaml: probeYaml,
      logDir: '',
      consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      mountEchoProbe(app1);
      const fastify1 = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
        /** @type {unknown} */ (app1.ctx.get('webApi'))
      ).getFastifyForTest();

      const firstSess = botsProbes.创建会话({ app: app1, botId: 'demo-bot', channel: 'web' });
      targetSessionId = firstSess.row.id;
      firstSess.send('首轮问题');
      await firstSess.run();

      const remoteReject = await fastify1.inject({
        method: 'POST',
        url: `/api/sessions/${targetSessionId}/messages`,
        remoteAddress: '10.20.30.40',
        payload: { text: '未授权远端追加' },
      });
      if (remoteReject.statusCode !== 401) {
        errors.push(`[续聊接口鉴权漏洞] 远端无令牌预期 401，实际=${String(remoteReject.statusCode)}`);
      }

      const emptyTextRes = await fastify1.inject({
        method: 'POST',
        url: `/api/sessions/${targetSessionId}/messages`,
        payload: { text: '   ' },
      });
      const notFoundRes = await fastify1.inject({
        method: 'POST',
        url: '/api/sessions/20260101000000009999/messages',
        payload: { text: '不存在会话测试' },
      });
      if (emptyTextRes.statusCode !== 400 || notFoundRes.statusCode !== 404) {
        errors.push(
          `[续聊接口参数或404边界异常] empty=${String(emptyTextRes.statusCode)} nf=${String(notFoundRes.statusCode)}`,
        );
      }

      const unknownBotRes = await fastify1.inject({
        method: 'POST',
        url: `/api/sessions/${targetSessionId}/messages`,
        payload: { text: '切到不存在机器人', botId: 'ghost-bot' },
      });
      if (unknownBotRes.statusCode !== 404) {
        errors.push(`[续聊未知机器人未拦截] 预期 404，实际=${String(unknownBotRes.statusCode)}`);
      }

      const appendLiveRes = await fastify1.inject({
        method: 'POST',
        url: `/api/sessions/${targetSessionId}/messages`,
        payload: { text: '第二轮动态切模型', model: 'demo/m2', botId: 'coder-bot' },
      });
      const appendLiveBody = recordUtils.toPlainObject(JSON.parse(appendLiveRes.body));
      if (
        appendLiveRes.statusCode !== 202
        || appendLiveBody.ok !== true
        || appendLiveBody.sessionId !== targetSessionId
        || appendLiveBody.state !== 'running'
        || appendLiveBody.model !== 'demo/m2'
      ) {
        errors.push(`[续聊接口 202 回执异常] status=${String(appendLiveRes.statusCode)} body=${appendLiveRes.body}`);
      }

      const liveDone = await waitSessionIdleForProbe({ app: app1, sessionId: targetSessionId });
      if (
        liveDone === undefined
        || liveDone.row.state !== 'done'
        || !liveDone.row.reply.includes('model=demo/m2|bot=coder-bot|n=3|first=首轮问题|last=第二轮动态切模型')
      ) {
        let actualReply = '';
        if (liveDone !== undefined) {
          actualReply = liveDone.row.reply;
        }
        errors.push(`[内存续聊切模型失败] reply=${actualReply}`);
      }
    } finally {
      await app1.close();
    }

    //==========================================================
    //  2. 重启清空内存缓存：验证从 session-store 冷恢复历史消息续聊与归档 409 拦截
    //==========================================================
    const app2 = await mainEntry.createApp({
      dataDir: tempDir,
      configYaml: probeYaml,
      logDir: '',
      consoleLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    try {
      mountEchoProbe(app2);
      const fastify2 = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
        /** @type {unknown} */ (app2.ctx.get('webApi'))
      ).getFastifyForTest();

      const coldRes = await fastify2.inject({
        method: 'POST',
        url: `/api/sessions/${targetSessionId}/messages`,
        payload: { text: '重启后第三轮追问', model: 'demo/m1' },
      });
      const coldBody = recordUtils.toPlainObject(JSON.parse(coldRes.body));
      if (coldRes.statusCode !== 202 || coldBody.model !== 'demo/m1') {
        errors.push(`[冷恢复续聊 202 异常] status=${String(coldRes.statusCode)} body=${coldRes.body}`);
      }

      const coldDone = await waitSessionIdleForProbe({ app: app2, sessionId: targetSessionId });
      if (
        coldDone === undefined
        || coldDone.row.state !== 'done'
        || !coldDone.row.reply.includes('model=demo/m1|bot=coder-bot|n=5|first=首轮问题|last=重启后第三轮追问')
      ) {
        let actualColdReply = '';
        if (coldDone !== undefined) {
          actualColdReply = coldDone.row.reply;
        }
        errors.push(`[冷恢复历史上下文丢失] reply=${actualColdReply}`);
      }

      const persistedMsgs = await app2.bus.CallFn({
        from: 'check',
        plugin: 'sessionStore',
        fn: 'getSessionMessages',
        args: [{ sessionId: targetSessionId }],
        reason: '自检：确认冷恢复多轮续聊后落库消息完整无重复',
      });
      if (persistedMsgs.length !== 6) {
        errors.push(`[冷恢复落库消息数异常] 预期 6 条（3轮问答），实际=${String(persistedMsgs.length)}`);
      }

      if (coldDone !== undefined) {
        coldDone.row.state = 'archived';
        const archivedRes = await fastify2.inject({
          method: 'POST',
          url: `/api/sessions/${targetSessionId}/messages`,
          payload: { text: '归档后尝试追加' },
        });
        if (archivedRes.statusCode !== 409) {
          errors.push(`[归档会话未拦截] 预期 409，实际=${String(archivedRes.statusCode)}`);
        }
      }
    } finally {
      await app2.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 串联执行持久化索引分页、可配置编辑器路径、多 Bot 三列、老库在线迁移与已有会话续聊自检探针。
 * 建议英文：runAuditDbAndWebProbes
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查590索引编辑器与多Bot迁移(input) {
  await 检查索引分页与编辑器和多Bot归属({ errors: input.errors });
  await 检查旧库在线迁移与升级脚本({ errors: input.errors });
  await 检查已有会话追加多轮消息接口({ errors: input.errors });
}
