// @ts-check
/**
 * 积木 AI 内建工具、工作区安全守卫、派生工作子会话与目录/VSCode 接口运行时自检探针（供 Check_App.ts 调用）。
 */
import * as httpTrace from '../plugins/ch_web_api/HttpTrace.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as recordUtils from './RecordUtils.js';
import * as workspaceGuard from './WorkspaceGuard.js';

/**
 * 实测 Tools 初始化自带 7 个内建工具 + bots 2 个工具 = 9 个，且 front/work 权限精确隔离。
 * @param {{ readonly app: import('../Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误收集数组。
 */
async function 检查工具清单与隔离(input) {
  const errors = input.errors;
  const allTools = input.app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'listAll', args: [], reason: '自检：核验全部已注册工具清单',
  });
  if (allTools.length !== 9) {
    errors.push(`[工具总数异常] 预期 9 个已注册工具，实际=${String(allTools.length)}`);
  }
  const frontNames = input.app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'listForKind', args: ['front'], reason: '自检：核验 front 工具可见性',
  }).map((item) => item.name);
  const workNames = input.app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'listForKind', args: ['work'], reason: '自检：核验 work 工具可见性',
  }).map((item) => item.name);

  for (const name of ['list_dir', 'read_file', 'search_files', 'create_work_session']) {
    if (!frontNames.includes(name)) errors.push(`[front 权限缺失] 应包含 ${name}`);
  }
  for (const name of ['write_file', 'edit_file', 'delete_file']) {
    if (frontNames.includes(name)) errors.push(`[front 越权] 不应包含 ${name}`);
    if (!workNames.includes(name)) errors.push(`[work 权限缺失] 应包含 ${name}`);
  }
  if (workNames.includes('create_work_session')) {
    errors.push('[work 权限隔离失败] work 会话不应暴露 create_work_session');
  }

  const frontSess = botsProbes.创建会话({ app: input.app, botId: 'demo-bot', channel: 'cli' });
  frontSess.row.state = 'running';
  const denyCall = { id: 'deny_w', name: 'write_file', arguments: { path: 'x.txt', content: 'no' } };
  const denyWrite = await input.app.bus.callFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{ call: denyCall, session: frontSess, signal: new AbortController().signal }],
    reason: '自检：验证 front 会话禁止执行 write_file',
  });
  if (!denyWrite.isError) errors.push('[工具权限未拦] front 会话执行 write_file 必须返回 isError=true');
}

/**
 * 实测 WorkspaceGuard 拦截越界/盘符/敏感文件/NTFS ADS，并跑通工作区六大文件操作闭环。
 * @param {{ readonly app: import('../Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误收集数组。
 */
async function 检查守卫与文件闭环(input) {
  const errors = input.errors;
  const workSess = input.app.bus.callFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default' } }],
    reason: '自检：创建 work 会话验证工作区守卫与文件读写',
  });
  workSess.row.state = 'running';
  const signal = new AbortController().signal;

  const driveSampleA = ['C:', 'Windows', 'win.ini'].join('\\');
  const driveSampleB = `${'D'}:/secret.txt`;
  const evilPaths = [
    '../secret.txt', 'sub/../../escape.txt', driveSampleA, driveSampleB, '.env', '.env.local',
    'config.yaml', 'sub/private.key', 'cert.pem', 'note.txt::$DATA', 'trail.', 'CON.txt', 'CONFI~1.YAM',
  ];
  for (const evil of evilPaths) {
    let blocked = false;
    try {
      workspaceGuard.解析工作区安全路径({ bus: input.app.bus, session: workSess, rawPath: evil });
    } catch { blocked = true; }
    if (!blocked) errors.push(`[工作区守卫漏放] 危险路径未被拦截：${evil}`);
  }

  /**
   * 辅助调用单个工具。
   * @param {{ readonly name: string, readonly args: Record<string, unknown> }} callInput 工具名与入参。
   * @returns {Promise<import('../Types.ts').ToolOutcome>} 工具执行结果。
   */
  const runTool = (callInput) => {
    const call = { id: `tc_${callInput.name}`, name: callInput.name, arguments: callInput.args };
    return input.app.bus.callFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{ call, session: workSess, signal }],
      reason: `自检：执行 ${callInput.name} 工具闭环测试`,
    });
  };
  const wRes = await runTool({ name: 'write_file', args: { path: 'notes/demo.txt', content: 'alpha\nbeta\ngamma' } });
  const lRes = await runTool({ name: 'list_dir', args: { path: 'notes' } });
  const rRes = await runTool({ name: 'read_file', args: { path: 'notes/demo.txt', startLine: 2, endLine: 3 } });
  const eArgs = { path: 'notes/demo.txt', oldText: 'beta', newText: 'BETA_OK' };
  const eRes = await runTool({ name: 'edit_file', args: eArgs });
  const sRes = await runTool({ name: 'search_files', args: { query: 'BETA_OK' } });
  const dRes = await runTool({ name: 'delete_file', args: { path: 'notes/demo.txt' } });
  const rAfter = await runTool({ name: 'read_file', args: { path: 'notes/demo.txt' } });

  if (wRes.isError || !lRes.text.includes('demo.txt')) errors.push('[list_dir/write_file 失败]');
  if (rRes.isError || !rRes.text.includes('2: beta') || rRes.text.includes('alpha')) errors.push('[read_file 行切片失败]');
  if (eRes.isError || sRes.isError || !sRes.text.includes('BETA_OK')) errors.push('[edit_file/search_files 失败]');
  if (dRes.isError || !rAfter.isError) errors.push('[delete_file 闭环失败]');
}

/**
 * 实测从 front 会话通过 create_work_session 派生 20 位 work 子会话并生成分叉血缘边。
 * @param {{
 *   readonly app: import('../Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用句柄、Fastify 实例与错误数组。
 */
async function 检查派生工作会话(input) {
  const errors = input.errors;
  input.app.bus.on({
    module: 'check-probe',
    event: 'session/before-model',
    handlerName: 'answerWorkForkProbe',
    reason: '自检：模拟 front 调 create_work_session 并在 work 子会话写入文件',
    handler: (req) => {
      const hasToolRes = req.messages.some((m) => m.role === 'toolResult');
      if (req.session.row.kind === 'front') {
        if (!hasToolRes) {
          const call = { id: 'f_1', name: 'create_work_session', arguments: { task: '写入交付文件' } };
          req.answer = { text: '', toolCalls: [call] };
          return;
        }
        req.answer = { text: '前台已汇总 work 子会话结果', toolCalls: [] };
        return;
      }
      if (!hasToolRes) {
        const call = { id: 'w_1', name: 'write_file', arguments: { path: 'sub/work.txt', content: 'ok' } };
        req.answer = { text: '', toolCalls: [call] };
        return;
      }
      req.answer = { text: 'work 子会话已完成写入', toolCalls: [] };
    },
  });

  const frontSess = input.app.bus.callFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', botName: '自检助手', workspace: 'default', channel: 'http', scopeKey: 'scope-u1' },
    }],
    reason: '自检：创建 front 会话测试 create_work_session',
  });
  frontSess.send('请派发工作子会话');
  const finalFront = await frontSess.run();
  const toolRes = frontSess.messages.find((m) => m.role === 'toolResult');
  let childId = '';
  if (toolRes !== undefined) {
    const idMatch = /sessionId:\s*(\d{20})/u.exec(toolRes.text);
    if (idMatch !== null && idMatch[1] !== undefined) childId = idMatch[1];
  }
  if (finalFront.state !== 'done' || toolRes === undefined || toolRes.isError === true || !/^\d{20}$/u.test(childId)) {
    errors.push(`[create_work_session 失败] front=${finalFront.state} child=${childId}`);
    return;
  }
  const childSess = botsProbes.读取会话({ app: input.app, sessionId: childId });
  if (childSess === undefined || childSess.row.kind !== 'work') {
    errors.push(`[work 子会话缺失或类型错误] childId=${childId}`);
    return;
  }
  if (childSess.读取扩展数据('forkFromSessionId') !== frontSess.row.id || childSess.读取扩展数据('scopeKey') !== 'scope-u1') {
    errors.push('[work 子会话元数据继承或 forkFromSessionId 缺失]');
  }

  const mapRes = await input.fastify.inject({ method: 'GET', url: '/api/sessions/map?botId=demo-bot' });
  const mapJson = recordUtils.转为普通对象(JSON.parse(mapRes.body));
  const rawEdges = mapJson.edges;
  const hasEdge = Array.isArray(rawEdges) && rawEdges.some((item) => {
    const edge = recordUtils.转为普通对象(item);
    return edge.kind === 'fork' && edge.source === frontSess.row.id && edge.target === childId;
  });
  if (!hasEdge) errors.push('[create_work_session 分叉边缺失] 地图未返回 front -> work 的 fork 边');
}

/**
 * 实测 GET /api/models、GET /api/tools 脱敏结构及 POST /api/dev/open-in-vscode 安全边界。
 * @param {{ readonly fastify: import('fastify').FastifyInstance, readonly errors: string[] }} input Fastify 与错误数组。
 */
async function 检查新增HTTP接口(input) {
  const errors = input.errors;
  const modelsRemote = await input.fastify.inject({ method: 'GET', url: '/api/models', remoteAddress: '10.20.30.40' });
  const toolsRemote = await input.fastify.inject({ method: 'GET', url: '/api/tools', remoteAddress: '10.20.30.40' });
  if (modelsRemote.statusCode !== 401 || toolsRemote.statusCode !== 401) {
    errors.push('[目录接口鉴权漏洞] 远端无令牌访问 /api/models 或 /api/tools 未返回 401');
  }

  const modelsRes = await input.fastify.inject({ method: 'GET', url: '/api/models' });
  if (modelsRes.statusCode !== 200 || modelsRes.body.includes('apiKey') || modelsRes.body.includes('proxy')) {
    errors.push(`[GET /api/models 异常或泄漏敏感字段] status=${String(modelsRes.statusCode)}`);
  }
  const modelsJson = recordUtils.转为普通对象(JSON.parse(modelsRes.body));
  if (!Array.isArray(modelsJson.models) || !modelsRes.body.includes('demo/m1')) {
    errors.push('[GET /api/models 缺少 demo/m1 模型选项]');
  }

  const toolsRes = await input.fastify.inject({ method: 'GET', url: '/api/tools' });
  const toolsJson = recordUtils.转为普通对象(JSON.parse(toolsRes.body));
  if (toolsRes.statusCode !== 200 || !Array.isArray(toolsJson.tools) || toolsJson.tools.length !== 9) {
    errors.push(`[GET /api/tools 异常] status=${String(toolsRes.statusCode)} body=${toolsRes.body}`);
  }
  if (!httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/models' })
    || !httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/tools' })) {
    errors.push('[HttpTrace] /api/models 与 /api/tools 未加入静默轮询白名单');
  }

  const vsCases = [
    { addr: '10.20.30.40', headers: {}, loc: 'Tools.js:1', code: 403 },
    { addr: '127.0.0.1', headers: { 'x-forwarded-for': '127.0.0.1' }, loc: 'Tools.js:1', code: 403 },
    { addr: '127.0.0.1', headers: {}, loc: '../package.json:1', code: 400 },
    { addr: '127.0.0.1', headers: {}, loc: 'utils/NoSuchProbeFile.js:1', code: 404 },
  ];
  for (const item of vsCases) {
    const res = await input.fastify.inject({
      method: 'POST', url: '/api/dev/open-in-vscode', remoteAddress: item.addr,
      headers: item.headers, payload: { location: item.loc },
    });
    if (res.statusCode !== item.code) {
      errors.push(`[open-in-vscode] ${item.loc} 预期 ${String(item.code)}，实际=${String(res.statusCode)}`);
    }
  }
}

/**
 * 串联执行全部工具骨架、工作区守卫、work 派生与 HTTP 目录/跳转接口探针。
 * 建议英文：checkBuiltinToolsAndDevRoutes
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集与回调。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查内建工具与开发路由(input) {
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-tools-probe-', withWeb: true });
  try {
    const fastify = input.getFastify(probe.app.ctx);
    await 检查工具清单与隔离({ app: probe.app, errors: input.errors });
    await 检查守卫与文件闭环({ app: probe.app, errors: input.errors });
    await 检查派生工作会话({ app: probe.app, fastify, errors: input.errors });
    await 检查新增HTTP接口({ fastify, errors: input.errors });
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}
