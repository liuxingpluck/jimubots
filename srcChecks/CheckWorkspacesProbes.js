// @ts-check
/**
 * 积木 AI Workspaces（多工作区）插件完整离线自检探针：
 * 1. 配置自动同步与安全创建（含非法 ID 防路径穿越拦截、零宿主机绝对路径暴露）；
 * 2. 安全相对文件清单（敏感文件/目录过滤、符号链接与深度拦截）；
 * 3. 根会话 + 前台→后台派生 + 后台节点二次分叉（3 层树形血缘 + 多 Bot 归属）+ 跨工作区分叉拦截；
 * 4. AI 自建与列举工作区极简工具（create_workspace / list_workspaces，front 与 work 均可调用且零宿主机路径）；
 * 5. /api/workspaces 全部 5 条 HTTP 路由鉴权、代理头拦截、Bearer 放行及 /api/health 动态门控；
 * 6. 老库 sessions 表在线补 workspace_id 列、Db_Upgrade 升级及按 meta_json.workspace 兼容读取。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as archiveTitleProbes from './CheckSessionArchiveTitleProbes.js';
import * as legacyProbe from './CheckWorkspacesLegacyProbe.js';
import * as secProbes from './CheckWorkspacesSecurityProbes.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 探针远端鉴权共享令牌。 */
const WS_PROBE_TOKEN = 'ws-probe-secret-token-2026';

/** 探针共用 config.yaml（含 workspaces 声明、多 Bot 与远端鉴权 token）。 */
const WS_PROBE_YAML = [
  'server:',
  `  token: ${WS_PROBE_TOKEN}`,
  'workspaces:',
  '  proj-alpha:',
  '    name: 研发项目Alpha',
  '    description: 工作区探针项目',
  '    default_bot_id: coder-bot',
  'bots:',
  '  - id: demo-bot',
  '    name: 主助手',
  '    model: demo/m1',
  '    workspace: default',
  '  - id: coder-bot',
  '    name: 编码助手',
  '    model: demo/m1',
  '    workspace: proj-alpha',
  '  - id: review-bot',
  '    name: 评审助手',
  '    model: demo/m1',
  '    workspace: proj-alpha',
].join('\n');

/**
 * 断言指定文本绝不暴露宿主机临时目录绝对路径。
 * @param {{
 *   readonly label: string,
 *   readonly text: string,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input 标签、响应文本、临时根目录与错误收集数组。
 */
function assertNoHostPathLeak(input) {
  if (input.text.includes(input.tempDir)) {
    input.errors.push(`[宿主机路径泄漏] ${input.label} 响应包含绝对路径：${input.text.slice(0, 180)}`);
  }
}

/**
 * 验证工作区配置同步、安全创建拦截及安全文件列表过滤（含敏感目录与符号链接逃逸拦截）。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly tempDir: string,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、临时目录、Fastify 与错误集合。
 */
async function 检查同步创建与安全文件清单(input) {
  const { app, tempDir, fastify, errors } = input;
  const listRes = await fastify.inject({ method: 'GET', url: '/api/workspaces' });
  if (listRes.statusCode !== 200 || !listRes.body.includes('proj-alpha') || !listRes.body.includes('default')) {
    errors.push(`[工作区同步失败] GET /api/workspaces 异常：${listRes.body}`);
  }
  assertNoHostPathLeak({ label: 'GET /api/workspaces', text: listRes.body, tempDir, errors });

  const wsRoot = app.bus.CallFn({
    from: 'check', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '自检：确认目录落盘',
  });
  if (!fs.existsSync(path.join(wsRoot, 'ws_proj-alpha')) || !fs.existsSync(path.join(wsRoot, 'ws_default'))) {
    errors.push('[工作区目录缺失] 启动后未在 <dataDir>/channels 创建 ws_default 与 ws_proj-alpha 目录');
  }

  for (const evilId of ['../escape', 'a/b', 'a\\b', 'CON', '.git', 'bad ws', '']) {
    const badRes = await fastify.inject({ method: 'POST', url: '/api/workspaces', payload: { id: evilId } });
    if (badRes.statusCode !== 400) {
      errors.push(`[非法工作区未拦] id=${evilId} 预期 400，实际=${String(badRes.statusCode)}`);
    }
  }

  const createRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces',
    payload: { id: 'team-lab', name: '团队实验室', description: '隔离实验区', defaultBotId: 'demo-bot' },
  });
  if (createRes.statusCode !== 201 || !createRes.body.includes('团队实验室')) {
    errors.push(`[创建工作区失败] status=${String(createRes.statusCode)} body=${createRes.body}`);
  }
  assertNoHostPathLeak({ label: 'POST /api/workspaces', text: createRes.body, tempDir, errors });

  const dupRes = await fastify.inject({ method: 'POST', url: '/api/workspaces', payload: { id: 'team-lab' } });
  if (dupRes.statusCode !== 409) errors.push(`[重复创建未拦] 预期 409，实际=${String(dupRes.statusCode)}`);

  const alphaDir = path.join(wsRoot, 'ws_proj-alpha');
  fs.mkdirSync(path.join(alphaDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(alphaDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(alphaDir, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(alphaDir, 'README.md'), '# Alpha', 'utf8');
  fs.writeFileSync(path.join(alphaDir, 'src', 'app.ts'), 'export const x = 1;', 'utf8');
  fs.writeFileSync(path.join(alphaDir, '.env'), 'SECRET=1', 'utf8');
  fs.writeFileSync(path.join(alphaDir, '.git', 'config'), '[core]', 'utf8');
  fs.writeFileSync(path.join(alphaDir, '.ssh', 'id_rsa'), 'PRIVATE', 'utf8');
  fs.writeFileSync(path.join(alphaDir, 'package.json'), '{}', 'utf8');

  const outsideDir = path.join(tempDir, 'outside-secret');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'leak.txt'), 'secret', 'utf8');
  const badSubPaths = ['../default', '.git', '.env', 'a/b/c/d/e/f/g/h/i/j/k'];
  try {
    fs.symlinkSync(outsideDir, path.join(alphaDir, 'escape-link'), 'junction');
    badSubPaths.push('escape-link');
  } catch {
    // 非提权环境或不支持目录联接时跳过动态符号链接创建
  }

  const filesRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/proj-alpha/files' });
  const filesJson = recordUtils.toPlainObject(JSON.parse(filesRes.body));
  const entries = /** @type {Array<{ name: string, relPath: string }>} */ (filesJson.entries);
  const names = entries.map((e) => e.name);
  const listOk = filesRes.statusCode === 200
    && names.includes('src') && names.includes('README.md') && names.includes('package.json');
  if (!listOk) {
    errors.push(`[工作区文件列表失败] body=${filesRes.body}`);
  }
  for (const hidden of ['.git', '.ssh', '.env', 'escape-link']) {
    if (names.includes(hidden)) errors.push(`[敏感/越界条目泄漏] /files 未过滤 ${hidden}`);
  }
  assertNoHostPathLeak({ label: 'GET /files', text: filesRes.body, tempDir, errors });

  const subRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/proj-alpha/files?path=src' });
  if (subRes.statusCode !== 200 || !subRes.body.includes('src/app.ts')) {
    errors.push(`[子目录文件列表失败] body=${subRes.body}`);
  }
  for (const badSub of badSubPaths) {
    const blockedSub = await fastify.inject({
      method: 'GET', url: `/api/workspaces/proj-alpha/files?path=${encodeURIComponent(badSub)}`,
    });
    if (blockedSub.statusCode !== 400) {
      errors.push(`[非法子路径未拦] path=${badSub} 预期 400，实际=${String(blockedSub.statusCode)}`);
    }
  }
}

/**
 * 验证工作区根会话、前台→后台派生、后台节点二次分叉（3 层树形血缘）及跨工作区分叉拦截。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly tempDir: string,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、临时目录、Fastify 与错误集合。
 */
async function 检查三层分叉树与跨区拦截(input) {
  const { app, tempDir, fastify, errors } = input;
  app.bus.On({
    module: 'check-probe', event: 'session/before-model', handlerName: 'answerWorkspaceTreeProbe',
    reason: '自检：确定性回答工作区根会话与多级分叉会话',
    handler: (req) => {
      const firstUser = req.messages.find((m) => m.role === 'user');
      let prompt = '';
      if (firstUser !== undefined) prompt = firstUser.text;
      req.answer = { text: `工作区回复:${prompt}`, toolCalls: [] };
    },
  });

  const rootRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces/proj-alpha/sessions',
    payload: { text: '根指令：搭建基础框架', kind: 'front' },
  });
  const rootJson = recordUtils.toPlainObject(JSON.parse(rootRes.body));
  const rootId = recordUtils.readStringField({ record: rootJson, keys: ['sessionId'] });
  if (rootRes.statusCode !== 202 || !/^\d{20}$/u.test(rootId) || rootJson.botId !== 'coder-bot') {
    errors.push(`[工作区根会话失败] body=${rootRes.body}`);
    return;
  }

  const childRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces/proj-alpha/sessions',
    payload: { text: '二级后台：拆解模块', kind: 'work', botId: 'demo-bot', forkFromSessionId: rootId },
  });
  const childJson = recordUtils.toPlainObject(JSON.parse(childRes.body));
  const childId = recordUtils.readStringField({ record: childJson, keys: ['sessionId'] });
  if (childRes.statusCode !== 202 || childJson.forkFromSessionId !== rootId || childJson.kind !== 'work') {
    errors.push(`[工作区二级分叉失败] body=${childRes.body}`);
    return;
  }

  const grandRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces/proj-alpha/sessions',
    payload: { text: '三级分叉：审计接口', kind: 'work', botId: 'review-bot', forkFromSessionId: childId },
  });
  const grandJson = recordUtils.toPlainObject(JSON.parse(grandRes.body));
  const grandId = recordUtils.readStringField({ record: grandJson, keys: ['sessionId'] });
  if (grandRes.statusCode !== 202 || grandJson.forkFromSessionId !== childId) {
    errors.push(`[工作区三级分叉失败] body=${grandRes.body}`);
    return;
  }

  const allDone = await botsProbes.等待条件({
    timeoutMs: 3000,
    check: () => {
      const s1 = botsProbes.读取会话({ app, sessionId: rootId });
      const s2 = botsProbes.读取会话({ app, sessionId: childId });
      const s3 = botsProbes.读取会话({ app, sessionId: grandId });
      return (
        s1 !== undefined && s1.row.state === 'done'
        && s2 !== undefined && s2.row.state === 'done'
        && s3 !== undefined && s3.row.state === 'done'
      );
    },
  });
  if (!allDone) errors.push('[工作区树超时] 3 层分叉会话未在 3 秒内完成');

  const rootSess = botsProbes.读取会话({ app, sessionId: rootId });
  if (rootSess !== undefined) rootSess.switchCurrentBot({ botId: 'review-bot' });

  const mapRes = await fastify.inject({ method: 'GET', url: '/api/workspaces/proj-alpha/sessions/map?limit=200' });
  const mapJson = recordUtils.toPlainObject(JSON.parse(mapRes.body));
  const nodes = /** @type {Array<Record<string, unknown>>} */ (mapJson.nodes);
  const edges = /** @type {Array<Record<string, unknown>>} */ (mapJson.edges);
  assertNoHostPathLeak({ label: 'GET /sessions/map', text: mapRes.body, tempDir, errors });

  const nRoot = nodes.find((n) => n.id === rootId);
  const nChild = nodes.find((n) => n.id === childId);
  const nGrand = nodes.find((n) => n.id === grandId);
  const hasHop1 = edges.some((e) => e.kind === 'fork' && e.source === rootId && e.target === childId);
  const hasHop2 = edges.some((e) => e.kind === 'fork' && e.source === childId && e.target === grandId);
  if (
    nRoot === undefined || nChild === undefined || nGrand === undefined
    || !hasHop1 || !hasHop2
    || nRoot.originBotId !== 'coder-bot' || nRoot.currentBotId !== 'review-bot'
  ) {
    errors.push(`[工作区地图血缘异常] hop1=${String(hasHop1)} hop2=${String(hasHop2)} body=${mapRes.body}`);
  }

  const crossRes = await fastify.inject({
    method: 'POST', url: '/api/workspaces/default/sessions',
    payload: { text: '跨工作区分叉越权', forkFromSessionId: childId },
  });
  if (crossRes.statusCode !== 409) {
    errors.push(`[跨工作区分叉未拦] 预期 409，实际=${String(crossRes.statusCode)} body=${crossRes.body}`);
  }

  const wsAfterRes = await fastify.inject({ method: 'GET', url: '/api/workspaces' });
  const wsAfterJson = recordUtils.toPlainObject(JSON.parse(wsAfterRes.body));
  const wsList = /** @type {Array<Record<string, unknown>>} */ (wsAfterJson.workspaces);
  const alphaSummary = wsList.find((w) => w.id === 'proj-alpha');
  if (alphaSummary === undefined || Number(alphaSummary.sessionCount) < 3 || Number(alphaSummary.lastActiveAt) <= 0) {
    errors.push(`[工作区统计异常] proj-alpha=${JSON.stringify(alphaSummary)}`);
  }
}

/**
 * 验证 AI 工作区极简工具（create_workspace / list_workspaces）在 front 与 work 会话的注册、落盘与零宿主机路径。
 * 建议英文：checkWorkspaceAiTools
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input 应用、临时目录与错误集合。
 */
async function 检查AI工作区工具(input) {
  const { app, tempDir, errors } = input;

  //==========================================================
  //  1. 校验工具登记表及 front / work 会话可见性
  //==========================================================
  const allTools = app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'listAll', args: [], reason: '自检：核验 workspaces 已登记工作区工具',
  });
  const frontTools = app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'listForKind', args: ['front'], reason: '自检：核验 front 可见工作区工具',
  }).map((item) => item.name);
  const workTools = app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'listForKind', args: ['work'], reason: '自检：核验 work 可见工作区工具',
  }).map((item) => item.name);
  for (const toolName of ['create_workspace', 'list_workspaces']) {
    const matched = allTools.find((item) => item.name === toolName && item.owner === 'workspaces');
    if (matched === undefined) errors.push(`[工作区工具未登记] listAll 缺少 workspaces.${toolName}`);
    if (!frontTools.includes(toolName)) errors.push(`[工作区工具权限缺失] front 不可见 ${toolName}`);
    if (!workTools.includes(toolName)) errors.push(`[工作区工具权限缺失] work 不可见 ${toolName}`);
  }

  //==========================================================
  //  2. 通过 tools.execute 实测建区（显式 ID / 自动生成 ID / 非法拦截）与落盘
  //==========================================================
  const wsRoot = app.bus.CallFn({
    from: 'check', plugin: 'resources', fn: 'getRuntimeDir', args: ['channels'], reason: '自检：定位 channels 统一根目录',
  });
  const frontSess = botsProbes.创建会话({ app, botId: 'demo-bot', channel: 'cli' });
  const workSess = app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default' } }],
    reason: '自检：创建 work 会话验证工作区工具执行',
  });
  frontSess.row.state = 'running';
  workSess.row.state = 'running';
  const signal = new AbortController().signal;

  try {
    const createExplicit = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: {
          id: 'ws_create_1',
          name: 'create_workspace',
          arguments: { id: 'ai-lab', name: 'AI实验区', description: 'AI自建工作区验证' },
        },
        session: frontSess,
        signal,
      }],
      reason: '自检：front 会话调用 create_workspace 显式建区',
    });
    assertNoHostPathLeak({ label: 'tool create_workspace(id)', text: createExplicit.text, tempDir, errors });
    const explicitJson = recordUtils.toPlainObject(JSON.parse(createExplicit.text));
    const explicitWs = recordUtils.toPlainObject(explicitJson.workspace);
    const explicitOk = !createExplicit.isError && explicitJson.ok === true
      && explicitWs.id === 'ai-lab' && explicitWs.name === 'AI实验区'
      && explicitWs.rootRelPath === 'ai-lab' && explicitWs.description === 'AI自建工作区验证';
    if (!explicitOk || !fs.existsSync(path.join(wsRoot, 'ws_ai-lab'))) {
      errors.push(`[create_workspace 显式建区失败] text=${createExplicit.text}`);
    }

    const createAuto = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'ws_create_2', name: 'create_workspace', arguments: { name: 'Auto Work Lab' } },
        session: workSess,
        signal,
      }],
      reason: '自检：work 会话仅传 name 调用 create_workspace 自动生成目录 ID',
    });
    assertNoHostPathLeak({ label: 'tool create_workspace(auto)', text: createAuto.text, tempDir, errors });
    const autoJson = recordUtils.toPlainObject(JSON.parse(createAuto.text));
    const autoWs = recordUtils.toPlainObject(autoJson.workspace);
    if (createAuto.isError || autoWs.id !== 'auto-work-lab' || !fs.existsSync(path.join(wsRoot, 'ws_auto-work-lab'))) {
      errors.push(`[create_workspace 自动生成ID失败] text=${createAuto.text}`);
    }

    const createCn = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'ws_create_3', name: 'create_workspace', arguments: { name: '纯中文实验区' } },
        session: workSess,
        signal,
      }],
      reason: '自检：仅传纯中文 name 时自动生成安全目录 ID',
    });
    assertNoHostPathLeak({ label: 'tool create_workspace(cn)', text: createCn.text, tempDir, errors });
    const cnJson = recordUtils.toPlainObject(JSON.parse(createCn.text));
    const cnWs = recordUtils.toPlainObject(cnJson.workspace);
    const cnId = recordUtils.readStringField({ record: cnWs, keys: ['id'] });
    if (createCn.isError || !cnId.startsWith('ws-') || !fs.existsSync(path.join(wsRoot, `ws_${cnId}`))) {
      errors.push(`[create_workspace 中文自动ID失败] text=${createCn.text}`);
    }

    const badCreate = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'ws_create_bad', name: 'create_workspace', arguments: { id: '../escape' } },
        session: frontSess,
        signal,
      }],
      reason: '自检：验证 create_workspace 拦截路径穿越 ID 且零路径泄露',
    });
    assertNoHostPathLeak({ label: 'tool create_workspace(bad)', text: badCreate.text, tempDir, errors });
    if (!badCreate.isError) errors.push('[create_workspace 安全拦截失败] ../escape 必须返回 isError=true');

    //==========================================================
    //  3. 实测 list_workspaces 查回新建工作区且零宿主机路径暴露
    //==========================================================
    const listOutcome = await app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{ call: { id: 'ws_list_1', name: 'list_workspaces', arguments: {} }, session: frontSess, signal }],
      reason: '自检：调用 list_workspaces 校验已登记工作区清单',
    });
    assertNoHostPathLeak({ label: 'tool list_workspaces', text: listOutcome.text, tempDir, errors });
    const listJson = recordUtils.toPlainObject(JSON.parse(listOutcome.text));
    const rawItems = listJson.workspaces;
    /** @type {string[]} */
    const listedIds = [];
    if (Array.isArray(rawItems)) {
      for (const item of rawItems) {
        listedIds.push(recordUtils.readStringField({ record: recordUtils.toPlainObject(item), keys: ['id'] }));
      }
    }
    const listReady = !listOutcome.isError && listJson.ok === true
      && listedIds.includes('default') && listedIds.includes('ai-lab')
      && listedIds.includes('auto-work-lab') && listedIds.includes(cnId);
    if (!listReady) {
      errors.push(`[list_workspaces 校验失败] text=${listOutcome.text}`);
    }
  } finally {
    frontSess.row.state = 'done';
    workSess.row.state = 'done';
  }
}

/**
 * 验证 5 条工作区路由鉴权及 workspaces 离线时的 `/api/health` 能力门控与 503 降级保护。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用、Fastify 与错误集合。
 */
async function 检查路由鉴权与能力门控(input) {
  const { app, fastify, errors } = input;
  const routes = [
    { method: /** @type {const} */ ('GET'), url: '/api/workspaces' },
    { method: /** @type {const} */ ('POST'), url: '/api/workspaces', payload: { id: 'remote-ws' } },
    { method: /** @type {const} */ ('GET'), url: '/api/workspaces/proj-alpha/files' },
    { method: /** @type {const} */ ('GET'), url: '/api/workspaces/proj-alpha/sessions/map' },
    { method: /** @type {const} */ ('POST'), url: '/api/workspaces/proj-alpha/sessions', payload: { text: 'hi' } },
  ];
  for (const r of routes) {
    const reject = await fastify.inject({
      method: r.method, url: r.url, payload: r.payload, remoteAddress: '10.20.30.40',
    });
    if (reject.statusCode !== 401) {
      errors.push(`[工作区鉴权漏洞] 远端无令牌 ${r.method} ${r.url} 预期 401，实际=${String(reject.statusCode)}`);
    }
  }
  const bearerPass = await fastify.inject({
    method: 'GET', url: '/api/workspaces', remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${WS_PROBE_TOKEN}` },
  });
  if (bearerPass.statusCode !== 200) {
    errors.push(`[远端令牌失效] 持有效 Bearer 访问预期 200，实际=${String(bearerPass.statusCode)}`);
  }

  const healthRes = await fastify.inject({ method: 'GET', url: '/api/health' });
  const healthJson = recordUtils.toPlainObject(JSON.parse(healthRes.body));
  const navs = healthJson.enabledNavs;
  const caps = recordUtils.toPlainObject(healthJson.capabilities);
  if (!Array.isArray(navs) || !navs.includes('workspace') || caps.workspace !== true) {
    errors.push(`[工作区健康门控失败] body=${healthRes.body}`);
  }

  app.bus.CallFn({
    from: 'check', plugin: 'resources', fn: 'recordPluginStatus',
    args: [{ name: 'workspaces', state: 'failed', error: 'probe-off' }],
    reason: '自检：模拟工作区未就绪验证 /api/health 与 503 降级门控',
  });
  const offHealthRes = await fastify.inject({ method: 'GET', url: '/api/health' });
  const offHealth = recordUtils.toPlainObject(JSON.parse(offHealthRes.body));
  const offCaps = recordUtils.toPlainObject(offHealth.capabilities);
  const offNavs = offHealth.enabledNavs;
  if (!Array.isArray(offNavs) || offNavs.includes('workspace') || offCaps.workspace !== false) {
    errors.push(`[未挂载工作区健康门控失败] health=${offHealthRes.body}`);
  }
  const offWsRes = await fastify.inject({ method: 'GET', url: '/api/workspaces' });
  if (offWsRes.statusCode !== 503) {
    errors.push(`[未挂载工作区路由未降级] 预期 503，实际=${String(offWsRes.statusCode)}`);
  }
}

/**
 * 串联执行 Workspaces 插件与前端接口全量自检探针。
 * 建议英文：runWorkspacesProbes
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 */
export async function 检查工作区插件闭环(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-workspaces-probe-'));
  const app = await mainEntry.createApp({
    dataDir: tempDir, configYaml: WS_PROBE_YAML, logDir: '', consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);
    await 检查同步创建与安全文件清单({ app, tempDir, fastify, errors: input.errors });
    await 检查三层分叉树与跨区拦截({ app, tempDir, fastify, errors: input.errors });
    await 检查AI工作区工具({ app, tempDir, errors: input.errors });
    await 检查路由鉴权与能力门控({ app, fastify, errors: input.errors });
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  await legacyProbe.检查老库工作区兼容迁移({ errors: input.errors });
  await secProbes.检查工作区安全与并发防线({ errors: input.errors, getFastify: input.getFastify });
  await archiveTitleProbes.检查会话归档与自动标题闭环({ errors: input.errors, getFastify: input.getFastify });
}
