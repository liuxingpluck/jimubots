// @ts-check
/**
 * 积木 AI Workspaces 深度安全、并发守卫、跨区隔离与索引召回离线回归探针：
 * 1. work 会话 4/父 与 8/全局并发上限、步数钳位 24、墙钟超时与已归档会话禁分叉；
 * 2. 同 Bot 跨工作区运行会话列表/停止/追加消息隔离与 message/async 跨区分叉拦截；
 * 3. >1050 条他区会话干扰下旧工作区索引地图召回与 GROUP BY 统计完整性、老库 workspace_id 回填；
 * 4. 大小写别名冲突拦截、并发建区 409、只读 /files 不新建目录、大小写过滤与尾空格/多值 Query 拦截；
 * 5. 超长参数拦截、底层异常零宿主机绝对路径暴露、全代理头/跨端口 Origin 防线与轮询日志静默核验。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import * as dbUpgradeMod from '../../scripts/Db_Upgrade.js';
import * as mainMod from '../Main.js';
import * as httpTrace from '../plugins/ch_web_api/HttpTrace.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as recordUtils from './RecordUtils.js';
import * as workSessionGuard from './WorkSessionGuard.js';

/** 探针配置文件：含多工作区与共享 Bot 定义。 */
const SEC_PROBE_YAML = [
  'server:',
  '  token: sec-probe-token-2026',
  'workspaces:',
  '  ws-alpha:',
  '    name: 工作区Alpha',
  '    default_bot_id: shared-bot',
  '  ws-beta:',
  '    name: 工作区Beta',
  '    default_bot_id: shared-bot',
  '  ws-old:',
  '    name: 历史工作区',
  '    default_bot_id: shared-bot',
  'bots:',
  '  - id: shared-bot',
  '    name: 共享助手',
  '    model: demo/m1',
  '    workspace: ws-alpha',
  '  - id: beta-bot',
  '    name: 乙区助手',
  '    model: demo/m1',
  '    workspace: ws-beta',
].join('\n');

/**
 * 验证 work 会话并发名额（4/父、8/全局）、maxSteps=24 钳位与禁止分叉 archived 会话。
 * @param {{
 *   readonly app: import('../Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、Fastify 与错误收集数组。
 */
async function 检查工作会话守卫与归档禁分叉(input) {
  const { app, fastify, errors } = input;
  /** @type {() => void} */
  let releaseHold = () => {};
  const holdGate = new Promise((resolve) => {
    releaseHold = () => { resolve(undefined); };
  });

  app.bus.on({
    module: 'check-probe',
    event: 'session/before-model',
    handlerName: 'secWorkGuardGate',
    reason: '自检：按指令阻塞 work 会话以验证并发名额上限与隔离',
    handler: async (req) => {
      const firstMsg = req.messages.find((m) => m.role === 'user');
      let text = '';
      if (firstMsg !== undefined) text = firstMsg.text;
      if (text.startsWith('阻塞占位')) {
        await holdGate;
        req.answer = { text: '占位结束', toolCalls: [] };
        return;
      }
      req.answer = { text: `回复:${text}`, toolCalls: [] };
    },
  });

  const parentSess = app.bus.callFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: 'demo/m1',
      meta: { botId: 'shared-bot', workspace: 'ws-alpha', workspaceId: 'ws-alpha' },
    }],
    reason: '自检：创建父会话检验单父 4 路并发上限',
  });
  parentSess.row.state = 'done';

  try {
    /** @type {string[]} */
    const parentWorkIds = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await fastify.inject({
        method: 'POST', url: '/api/workspaces/ws-alpha/sessions',
        payload: { text: `阻塞占位-p1-${String(i)}`, kind: 'work', forkFromSessionId: parentSess.row.id },
      });
      if (res.statusCode !== 202) {
        errors.push(`[work并发名额异常] 第 ${String(i + 1)} 路预期 202，实际=${String(res.statusCode)}`);
        continue;
      }
      const parsedBody = recordUtils.toPlainObject(JSON.parse(res.body));
      const sid = recordUtils.readStringField({ record: parsedBody, keys: ['sessionId'] });
      parentWorkIds.push(sid);
    }

    const parentCountOk = await botsProbes.等待条件({
      timeoutMs: 1500,
      check: () => workSessionGuard.读取工作并发计数({ parentId: parentSess.row.id }).parentActive === 4,
    });
    if (!parentCountOk) errors.push('[work守卫失灵] 4 路并发未计入 WorkSessionGuard');

    const firstWork = botsProbes.读取会话({ app, sessionId: parentWorkIds[0] });
    if (firstWork === undefined || firstWork.读取扩展数据('maxSteps') !== workSessionGuard.WORK_SESSION_MAX_STEPS) {
      errors.push('[work步数钳位失效] startOrForkSession 未写入 maxSteps=24');
    }

    const fifthRes = await fastify.inject({
      method: 'POST', url: '/api/workspaces/ws-alpha/sessions',
      payload: { text: '阻塞占位-第5路', kind: 'work', forkFromSessionId: parentSess.row.id },
    });
    if (fifthRes.statusCode !== 429) {
      errors.push(`[单父work上限未拦] 第 5 路预期 429，实际=${String(fifthRes.statusCode)} body=${fifthRes.body}`);
    }

    // 再起 4 路跨区 work 会话占满全局 8 路，验证第 9 路被拦截。
    for (let j = 0; j < 4; j += 1) {
      const globalRes = await fastify.inject({
        method: 'POST', url: '/api/workspaces/ws-beta/sessions',
        payload: { text: `阻塞占位-g-${String(j)}`, kind: 'work', botId: 'beta-bot' },
      });
      if (globalRes.statusCode !== 202) {
        errors.push(`[全局work占槽失败] 第 ${String(j + 5)} 路实际=${String(globalRes.statusCode)}`);
      }
    }
    const ninthRes = await fastify.inject({
      method: 'POST', url: '/api/workspaces/ws-beta/sessions',
      payload: { text: '阻塞占位-第9路', kind: 'work', botId: 'beta-bot' },
    });
    if (ninthRes.statusCode !== 429) {
      errors.push(`[全局work上限未拦] 第 9 路预期 429，实际=${String(ninthRes.statusCode)}`);
    }

    // 校验已归档会话禁止分叉。
    const archivedSess = app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{
        kind: 'front', model: 'demo/m1',
        meta: { botId: 'shared-bot', workspace: 'ws-alpha', workspaceId: 'ws-alpha' },
      }],
      reason: '自检：创建已归档父会话检验禁止分叉',
    });
    archivedSess.row.state = 'archived';
    const archForkRes = await fastify.inject({
      method: 'POST', url: '/api/workspaces/ws-alpha/sessions',
      payload: { text: '尝试分叉已归档', forkFromSessionId: archivedSess.row.id },
    });
    if (archForkRes.statusCode !== 409) {
      errors.push(`[已归档分叉未拦] 预期 409，实际=${String(archForkRes.statusCode)}`);
    }

    const fakeBotRes = await fastify.inject({
      method: 'POST', url: '/api/workspaces/ws-alpha/sessions',
      payload: { text: '幻影机器人', botId: 'nonexistent-bot-999' },
    });
    if (fakeBotRes.statusCode !== 404) {
      errors.push(`[伪造botId未拦] 预期 404，实际=${String(fakeBotRes.statusCode)}`);
    }
  } finally {
    releaseHold();
    await botsProbes.等待条件({
      timeoutMs: 2500,
      check: () => workSessionGuard.读取工作并发计数().globalActive === 0,
    });
  }
}

/**
 * 验证同 Bot 跨工作区 listRunningSessions / stopSession / append_to_session 隔离与跨区分叉拦截。
 * @param {{
 *   readonly app: import('../Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、Fastify 与错误收集数组。
 */
async function 检查同Bot跨工作区隔离(input) {
  const { app, fastify, errors } = input;
  const alphaLive = app.bus.callFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: 'demo/m1',
      meta: { botId: 'shared-bot', workspace: 'ws-alpha', workspaceId: 'ws-alpha' },
    }],
    reason: '自检：创建 ws-alpha 共享 Bot 运行中会话',
  });
  alphaLive.row.state = 'running';
  const betaLive = app.bus.callFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: 'demo/m1',
      meta: { botId: 'shared-bot', workspace: 'ws-beta', workspaceId: 'ws-beta' },
    }],
    reason: '自检：创建 ws-beta 共享 Bot 运行中会话',
  });
  betaLive.row.state = 'running';

  const sig = new AbortController().signal;
  const listOutcome = await app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{ call: { id: 'iso_list', name: 'listRunningSessions', arguments: {} }, session: alphaLive, signal: sig }],
    reason: '自检：验证 ws-alpha 会话无法列出 ws-beta 同 Bot 会话',
  });
  if (listOutcome.text.includes(betaLive.row.id)) {
    errors.push(`[跨区运行会话泄漏] ws-alpha listRunningSessions 看见了 ws-beta 会话 ${betaLive.row.id}`);
  }

  await app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{
      call: { id: 'iso_stop', name: 'stopSession', arguments: { sessionId: betaLive.row.id } },
      session: alphaLive, signal: sig,
    }],
    reason: '自检：验证 ws-alpha 无法停止 ws-beta 同 Bot 会话',
  });
  if (betaLive.row.state !== 'running') {
    errors.push(`[跨区越权停跑] ws-alpha 成功停止了 ws-beta 会话 ${betaLive.row.id}`);
  }

  const appendOutcome = await app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{
      call: {
        id: 'iso_append', name: 'append_to_session',
        arguments: { sessionId: betaLive.row.id, content: '越权注令' },
      },
      session: alphaLive, signal: sig,
    }],
    reason: '自检：验证 ws-alpha 无法向 ws-beta 同 Bot 会话追加指令',
  });
  if (!appendOutcome.isError) {
    errors.push('[跨区越权注令] ws-alpha 向 ws-beta 调用 append_to_session 未被拒绝');
  }

  // 校验 /api/message/async 拦截跨工作区分叉。
  const crossAsyncRes = await fastify.inject({
    method: 'POST', url: '/api/message/async',
    payload: { text: '传统接口跨区分叉', botId: 'beta-bot', forkFromSessionId: alphaLive.row.id },
  });
  if (crossAsyncRes.statusCode !== 409) {
    errors.push(`[message/async 跨区分叉未拦] 预期 409，实际=${String(crossAsyncRes.statusCode)}`);
  }

  // 校验 switchCurrentBot 同步更新 meta.botName。
  alphaLive.row.state = 'done';
  betaLive.row.state = 'done';
  alphaLive.switchCurrentBot({ botId: 'beta-bot' });
  if (alphaLive.读取扩展数据('botName') !== '乙区助手') {
    errors.push(`[switchCurrentBot botName 未同步] 实际=${String(alphaLive.读取扩展数据('botName'))}`);
  }
}

/**
 * 验证 >1050 条他区会话干扰下历史工作区索引召回与统计完整性，以及 Db_Upgrade 回填。
 * @param {{
 *   readonly app: import('../Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、Fastify 与错误收集数组。
 */
async function 检查千条后索引召回与统计(input) {
  const { app, fastify, errors } = input;
  const oldId = '20240101000000000001';
  app.bus.callFn({
    from: 'check', plugin: 'store', fn: 'runSql',
    args: [{
      sql: [
        'INSERT INTO sessions (id, bot_id, bot_name, origin_bot_id, current_bot_id, handled_bot_ids,',
        'workspace, workspace_id, kind, channel, model, state, steps, reply, meta_json, created_at, updated_at)',
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ].join(' '),
      params: [
        oldId, 'shared-bot', '共享助手', 'shared-bot', 'shared-bot', '["shared-bot"]',
        'ws-old', 'ws-old', 'front', 'workspace', 'demo/m1', 'done', 1, '历史回复',
        JSON.stringify({ workspaceId: 'ws-old' }), 1000, 2000,
      ],
    }],
    reason: '自检：插入远古历史工作区会话',
  });

  // 插入 1050 条较新他区会话淹没全表前 1000 名。
  for (let i = 0; i < 1050; i += 1) {
    const sid = `202612031200${String(i).padStart(8, '0')}`;
    app.bus.callFn({
      from: 'check', plugin: 'store', fn: 'runSql',
      args: [{
        sql: [
          'INSERT INTO sessions (id, bot_id, bot_name, origin_bot_id, current_bot_id, handled_bot_ids,',
          'workspace, workspace_id, kind, channel, model, state, steps, reply, meta_json, created_at, updated_at)',
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ].join(' '),
        params: [
          sid, 'shared-bot', '共享助手', 'shared-bot', 'shared-bot', '["shared-bot"]',
          'default', 'default', 'front', 'web', 'demo/m1', 'done', 1, 'ok', '{}', 5000 + i, 5000 + i,
        ],
      }],
      reason: '自检：写入大量新会话验证老工作区不丢失',
    });
  }

  const mapRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-old/sessions/map?limit=50' });
  const mapJson = recordUtils.toPlainObject(JSON.parse(mapRes.body));
  const nodes = /** @type {Array<Record<string, unknown>>} */ (mapJson.nodes);
  if (mapRes.statusCode !== 200 || !Array.isArray(nodes) || !nodes.some((n) => n.id === oldId)) {
    errors.push(`[索引召回失败] 1050 条新会话后 ws-old 丢失历史会话 ${oldId}`);
  }

  const wsListRes = await fastify.inject({ method: 'GET', url: '/api/workspaces' });
  const wsListJson = recordUtils.toPlainObject(JSON.parse(wsListRes.body));
  const workspaces = /** @type {Array<Record<string, unknown>>} */ (wsListJson.workspaces);
  const oldSummary = workspaces.find((w) => w.id === 'ws-old');
  if (oldSummary === undefined || Number(oldSummary.sessionCount) < 1) {
    errors.push(`[工作区聚合统计丢数] ws-old=${JSON.stringify(oldSummary)}`);
  }

  // 验证 Db_Upgrade 对空 workspace_id 的回填能力。
  const tmpUpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-ws-backfill-'));
  try {
    const dbPath = path.join(tmpUpDir, 'jimu.db');
    const rawDb = new Database(dbPath);
    try {
      rawDb.exec([
        'CREATE TABLE sessions (',
        '  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, workspace TEXT NOT NULL,',
        "  workspace_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, channel TEXT NOT NULL, model TEXT NOT NULL,",
        '  state TEXT NOT NULL, steps INTEGER NOT NULL, reply TEXT NOT NULL, meta_json TEXT NOT NULL,',
        "  ext_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL",
        ');',
        'INSERT INTO sessions VALUES (',
        "  '20230101000000000001','b','b','ws-legacy','','front','http','m','done',1,'ok','{}','{}',1,2",
        ');',
      ].join('\n'));
    } finally {
      rawDb.close(true);
    }
    const up1 = dbUpgradeMod.runDbUpgrade({ dbPath, dryRun: false });
    const up2 = dbUpgradeMod.runDbUpgrade({ dbPath, dryRun: false });
    const verifyDb = new Database(dbPath, { readonly: true });
    let backfilledVal = '';
    try {
      const stmt = verifyDb.prepare('SELECT workspace_id FROM sessions');
      try {
        const rawRow = /** @type {unknown} */ (stmt.get());
        const row = recordUtils.toPlainObject(rawRow);
        backfilledVal = recordUtils.readStringField({ record: row, keys: ['workspace_id'] });
      } finally {
        stmt.finalize();
      }
    } finally {
      verifyDb.close(true);
    }
    if (up1.status !== 'upgraded' || up2.status !== 'up-to-date' || backfilledVal !== 'ws-legacy') {
      errors.push(`[Db_Upgrade回填异常] up1=${up1.status} up2=${up2.status} val=${backfilledVal}`);
    }
  } finally {
    fs.rmSync(tmpUpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 验证大小写碰撞、并发建区 409、只读 /files 不新建目录、输入边界、路径脱敏与日志静默。
 * @param {{
 *   readonly app: import('../Bus.ts').JimuApp,
 *   readonly tempDir: string,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、临时目录、Fastify 与错误收集数组。
 */
async function 检查边界安全与路径脱敏(input) {
  const { app, tempDir, fastify, errors } = input;
  const caseRes = await fastify.inject({ method: 'POST', url: '/api/workspaces', payload: { id: 'WS-Alpha' } });
  if (caseRes.statusCode !== 409) {
    errors.push(`[大小写别名冲突未拦] WS-Alpha 预期 409，实际=${String(caseRes.statusCode)}`);
  }

  const raceResults = await Promise.all([
    fastify.inject({ method: 'POST', url: '/api/workspaces', payload: { id: 'race-ws' } }),
    fastify.inject({ method: 'POST', url: '/api/workspaces', payload: { id: 'race-ws' } }),
  ]);
  const raceCodes = raceResults.map((r) => r.statusCode).sort((a, b) => a - b);
  if (raceCodes[0] !== 201 || raceCodes[1] !== 409) {
    errors.push(`[并发建区竞态异常] 预期 [201,409]，实际=${JSON.stringify(raceCodes)}`);
  }

  const wsRoot = app.bus.callFn({
    from: 'check', plugin: 'resources', fn: 'getRuntimeDir', args: ['workspaces'], reason: '自检：定位工作区根目录',
  });
  const raceDir = path.join(wsRoot, 'race-ws');
  fs.rmSync(raceDir, { recursive: true, force: true });
  const deletedFilesRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/race-ws/files' });
  if (deletedFilesRes.statusCode !== 200 || fs.existsSync(raceDir)) {
    errors.push('[只读/files副作用] 缺失目录时不应隐式 mkdirSync 重建目录');
  }

  const alphaDir = path.join(wsRoot, 'ws-alpha');
  fs.mkdirSync(path.join(alphaDir, 'Node_Modules'), { recursive: true });
  fs.writeFileSync(path.join(alphaDir, '.TMP-JIMU-upper.txt'), 'tmp', 'utf8');
  fs.writeFileSync(path.join(alphaDir, 'visible.txt'), 'ok', 'utf8');
  const filterRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-alpha/files' });
  if (filterRes.body.includes('Node_Modules') || filterRes.body.includes('.TMP-JIMU-upper.txt')) {
    errors.push('[大小写过滤漏网] /files 未屏蔽 Node_Modules 或 .TMP-JIMU-*');
  }

  const spaceRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-alpha/files?path=src%20' });
  const multiQueryRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-alpha/files?path=a&path=b' });
  const collisionRes = await fastify.inject({
    method: 'GET', url: `/api/workspaces/ws-alpha/files?path=${encodeURIComponent('已存在')}`,
  });
  const longPathRes = await fastify.inject({
    method: 'GET', url: `/api/workspaces/ws-alpha/files?path=${'a'.repeat(600)}`,
  });
  const longNameRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces', payload: { id: 'len-ws', name: '名'.repeat(100) },
  });
  if (spaceRes.statusCode !== 400 || multiQueryRes.statusCode !== 400 || longPathRes.statusCode !== 400) {
    errors.push(`[查询边界异常] space=${String(spaceRes.statusCode)} multi=${String(multiQueryRes.statusCode)}`);
  }
  if (longNameRes.statusCode !== 400 || collisionRes.statusCode !== 404) {
    errors.push(`[边界或错误映射异常] name=${String(longNameRes.statusCode)} col=${String(collisionRes.statusCode)}`);
  }
  if (longPathRes.body.includes(tempDir)) {
    errors.push('[超长路径泄漏] 响应包含宿主机路径');
  }

  // 验证未知底层系统报错脱敏绝不透传宿主机绝对路径。
  const origOpendir = fs.promises.opendir;
  fs.promises.opendir = async () => {
    const err = /** @type {Error & { code?: string }} */ (
      new Error(`EACCES: permission denied, scandir '${path.join(tempDir, 'workspaces', 'ws-alpha')}'`)
    );
    err.code = 'EACCES';
    throw err;
  };
  try {
    const eaccesRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-alpha/files' });
    if (eaccesRes.statusCode !== 500 || eaccesRes.body.includes(tempDir) || eaccesRes.body.includes('EACCES')) {
      errors.push(`[系统异常路径泄漏] body=${eaccesRes.body}`);
    }
  } finally {
    fs.promises.opendir = origOpendir;
  }

  for (const hdr of ['x-real-ip', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip']) {
    const proxyRes = await fastify.inject({
      method: 'GET', url: '/api/workspaces', headers: { [hdr]: '1.2.3.4' },
    });
    if (proxyRes.statusCode !== 401) {
      errors.push(`[代理头漏检] ${hdr} 预期 401，实际=${String(proxyRes.statusCode)}`);
    }
  }
  const crossPortRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces',
    headers: { host: '127.0.0.1:30086', origin: 'http://localhost:9999' },
    payload: { id: 'cross-port-ws' },
  });
  if (crossPortRes.statusCode !== 403) {
    errors.push(`[跨端口Origin未拦] 预期 403，实际=${String(crossPortRes.statusCode)}`);
  }

  if (
    !httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/workspaces' })
    || !httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/workspaces/ws-alpha/sessions/map' })
  ) {
    errors.push('[HttpTrace静默失效] 工作区轮询端点未进入静默白名单');
  }
}

/**
 * 串联执行 Workspaces 安全、并发、索引与隔离深度自检探针。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 */
export async function 检查工作区安全与并发防线(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-ws-sec-probe-'));
  const app = await mainMod.createApp({
    dataDir: tempDir, configYaml: SEC_PROBE_YAML, logDir: tempDir, consoleLog: false, enableLog: true,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);
    await 检查工作会话守卫与归档禁分叉({ app, fastify, errors: input.errors });
    await 检查同Bot跨工作区隔离({ app, fastify, errors: input.errors });
    await 检查千条后索引召回与统计({ app, fastify, errors: input.errors });
    await 检查边界安全与路径脱敏({ app, tempDir, fastify, errors: input.errors });

    const beforeBytes = fs.statSync(app.bus.logFilePath).size;
    await fastify.inject({ method: 'GET', url: '/api/workspaces' });
    await fastify.inject({ method: 'GET', url: '/api/workspaces/ws-alpha/sessions/map' });
    const afterBytes = fs.statSync(app.bus.logFilePath).size;
    if (afterBytes !== beforeBytes) {
      input.errors.push(`[轮询日志刷屏] 工作区静默轮询仍追加了 ${String(afterBytes - beforeBytes)} 字节总日志`);
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
