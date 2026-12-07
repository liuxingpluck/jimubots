// @ts-check
/**
 * 积木 AI 内建工具、工作区安全守卫、派生工作子会话与目录/VSCode 接口运行时自检探针（供 Check_App.ts 调用）。
 */
import * as sessionPathGuard from '../src/plugins/builtin-tools/SessionPathGuard.js';
import * as httpTrace from '../src/plugins/ch_web_api/HttpTrace.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';

/**
 * 实测 builtin-tools 7 个内建工具 + bots 3 个 + workspaces 2 个 + checklist 4 个
 * + scheduler 3 个 + decision 3 个 + aobb 6 个 = 28 个，且 front/work 权限精确隔离。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误收集数组。
 */
async function 检查工具清单与隔离(input) {
  const errors = input.errors;
  const allTools = input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'listAll', args: [], reason: '自检：核验全部已注册工具清单',
  });
  if (allTools.length !== 34) {
    errors.push(`[工具总数异常] 预期 34 个已注册工具，实际=${String(allTools.length)}`);
  }
  const builtinNames = input.app.bus.CallFn({
    from: 'check', plugin: 'builtinTools', fn: 'listRegisteredToolNames', args: [],
    reason: '自检：核验 builtin-tools 插件独立注册的全部 8 个内建工具',
  });
  if (builtinNames.length !== 13 || !builtinNames.includes('run_command') || !builtinNames.includes('memory_read') || !builtinNames.includes('push_message')) {
    errors.push(`[builtin-tools 数量异常] 预期 13 个内建工具（含 run_command 与记忆陪伴工具），实际=${String(builtinNames.length)}`);
  }
  for (const builtinName of builtinNames) {
    const owned = allTools.find((item) => item.name === builtinName && item.owner === 'builtin-tools');
    if (owned === undefined) {
      errors.push(`[builtin-tools 归属异常] 工具 ${builtinName} 未归属 builtin-tools 插件`);
    }
  }
  const frontNames = input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'listForKind', args: ['front'], reason: '自检：核验 front 工具可见性',
  }).map((item) => item.name);
  const workNames = input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'listForKind', args: ['work'], reason: '自检：核验 work 工具可见性',
  }).map((item) => item.name);

  for (const name of [
    'list_dir', 'read_file', 'search_files', 'write_file', 'edit_file', 'create_work_session', 'append_to_session',
    'checklist_list', 'checklist_create', 'checklist_update', 'checklist_add_block',
    'scheduler_list', 'scheduler_create', 'scheduler_toggle',
    'aobb_status', 'aobb_list_pages', 'aobb_navigate', 'aobb_snapshot', 'aobb_act', 'aobb_close_pages',
  ]) {
    if (!frontNames.includes(name)) errors.push(`[front 权限缺失] 应包含 ${name}`);
  }
  if (frontNames.includes('delete_file')) {
    errors.push('[front 越权] 不应包含 delete_file');
  }
  for (const name of [
    'write_file', 'edit_file', 'delete_file',
    'checklist_list', 'checklist_create', 'checklist_update', 'checklist_add_block',
    'scheduler_list', 'scheduler_create', 'scheduler_toggle',
    'aobb_status', 'aobb_list_pages', 'aobb_navigate', 'aobb_snapshot', 'aobb_act', 'aobb_close_pages',
  ]) {
    if (!workNames.includes(name)) errors.push(`[work 权限缺失] 应包含 ${name}`);
  }
  for (const frontOnlyName of ['create_work_session', 'append_to_session']) {
    if (workNames.includes(frontOnlyName)) {
      errors.push(`[work 权限隔离失败] work 会话不应暴露 ${frontOnlyName}`);
    }
  }

  const frontSess = botsProbes.创建会话({ app: input.app, botId: 'demo-bot', channel: 'cli' });
  frontSess.写入扩展数据({ key: 'workspace', value: 'default' });
  frontSess.row.state = 'running';
  const signal = new AbortController().signal;
  const writeCall = { id: 'front_w', name: 'write_file', arguments: { path: 'front-ok.txt', content: 'v1' } };
  const allowWrite = await input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{ call: writeCall, session: frontSess, signal }],
    reason: '自检：验证 front 会话具备 write_file 能力',
  });
  const editCall = {
    id: 'front_e', name: 'edit_file', arguments: { path: 'front-ok.txt', oldText: 'v1', newText: 'v2' },
  };
  const allowEdit = await input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{ call: editCall, session: frontSess, signal }],
    reason: '自检：验证 front 会话具备 edit_file 能力',
  });
  if (allowWrite.isError || allowEdit.isError) {
    errors.push(`[front 写编辑权限失败] writeErr=${String(allowWrite.isError)} editErr=${String(allowEdit.isError)}`);
  }
  const denyCall = { id: 'deny_d', name: 'delete_file', arguments: { path: 'front-ok.txt' } };
  const denyDelete = await input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{ call: denyCall, session: frontSess, signal }],
    reason: '自检：验证 front 会话禁止执行 delete_file',
  });
  frontSess.row.state = 'done';
  if (!denyDelete.isError) errors.push('[工具权限未拦] front 会话执行 delete_file 必须返回 isError=true');
}

/**
 * 实测 SessionPathGuard 拦截越界/盘符/敏感文件/可执行配置目录，并跑通工作区六大文件操作与并发写锁闭环。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误收集数组。
 */
async function 检查守卫与文件闭环(input) {
  const errors = input.errors;
  const workSess = input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default' } }],
    reason: '自检：创建 work 会话验证工作区守卫与文件读写',
  });
  workSess.row.state = 'running';
  const signal = new AbortController().signal;

  const driveSampleA = ['C:', 'Windows', 'win.ini'].join('\\');
  const driveSampleB = `${'D'}:/secret.txt`;
  const evilPaths = [
    '../secret.txt', 'sub/../../escape.txt', driveSampleA, driveSampleB,
    '.env', '.env.local', '.ssh/id_rsa', 'id_rsa', 'id_rsa.pub', 'sub/private.key', 'cert.pem',
  ];
  for (const evil of evilPaths) {
    let blocked = false;
    try {
      sessionPathGuard.解析工作区安全路径({ bus: input.app.bus, session: workSess, rawPath: evil });
    } catch { blocked = true; }
    if (!blocked) errors.push(`[工作区守卫漏放] 危险路径未被拦截：${evil}`);
  }

  /**
   * 辅助调用单个工具。
   * @param {{
   *   readonly name: string,
   *   readonly args: Record<string, unknown>,
   *   readonly callSignal?: AbortSignal,
   * }} callInput 工具名、入参与可选中止信号。
   * @returns {Promise<import('../src/types/Types.ts').ToolOutcome>} 工具执行结果。
   */
  const runTool = (callInput) => {
    const call = { id: `tc_${callInput.name}`, name: callInput.name, arguments: callInput.args };
    let runSignal = signal;
    if (callInput.callSignal !== undefined) {
      runSignal = callInput.callSignal;
    }
    return input.app.bus.CallFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{ call, session: workSess, signal: runSignal }],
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

  // 验证工具层对核心密钥路径写操作拦截。
  for (const blockedPath of ['.env', '.ssh/id_rsa', 'sub/secret.key', 'cert.pem']) {
    const blockedRes = await runTool({ name: 'write_file', args: { path: blockedPath, content: 'evil' } });
    if (!blockedRes.isError) errors.push(`[工具守卫漏放] write_file 未拦截 ${blockedPath}`);
  }

  // 验证同路径大小写混合并发 write_file 串行不损坏且不报文件占用错误。
  const payloadA = `${'A'.repeat(2048)}\nTAIL_A`;
  const payloadB = `${'B'.repeat(2048)}\nTAIL_B`;
  const concurrentWrites = await Promise.all([
    runTool({ name: 'write_file', args: { path: 'concurrent/race.txt', content: payloadA } }),
    runTool({ name: 'write_file', args: { path: 'CONCURRENT/RACE.TXT', content: payloadB } }),
    runTool({ name: 'write_file', args: { path: 'concurrent/race.txt', content: payloadA } }),
    runTool({ name: 'write_file', args: { path: 'concurrent/race.txt', content: payloadB } }),
  ]);
  const writeFailed = concurrentWrites.some((res) => res.isError);
  const raceRead = await runTool({ name: 'read_file', args: { path: 'concurrent/race.txt' } });
  const isCleanA = raceRead.text.includes('TAIL_A') && !raceRead.text.includes('TAIL_B');
  const isCleanB = raceRead.text.includes('TAIL_B') && !raceRead.text.includes('TAIL_A');
  if (writeFailed || raceRead.isError || (!isCleanA && !isCleanB)) {
    errors.push(`[并发写入损坏] writeFailed=${String(writeFailed)} isError=${String(raceRead.isError)}`);
  }

  // 验证同路径并发 edit_file 持路径锁串行化后两处修改均完整保留。
  await runTool({ name: 'write_file', args: { path: 'concurrent/edit.txt', content: 'PART_1\nPART_2\n' } });
  const concurrentEdits = await Promise.all([
    runTool({ name: 'edit_file', args: { path: 'concurrent/edit.txt', oldText: 'PART_1', newText: 'DONE_1' } }),
    runTool({ name: 'edit_file', args: { path: 'concurrent/edit.txt', oldText: 'PART_2', newText: 'DONE_2' } }),
  ]);
  const editRead = await runTool({ name: 'read_file', args: { path: 'concurrent/edit.txt' } });
  const editTooLong = concurrentEdits.some((res) => res.isError);
  if (editTooLong || !editRead.text.includes('DONE_1') || !editRead.text.includes('DONE_2')) {
    errors.push(`[并发编辑丢更新] editRead=${editRead.text}`);
  }

  // 验证已中止信号触发时 search_files 立即中止。
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  const abortedSearch = await runTool({
    name: 'search_files', args: { query: 'DONE' }, callSignal: abortedCtrl.signal,
  });
  if (!abortedSearch.isError) errors.push('[search_files 中止检查失效] 已中止信号未拦截');
}

/**
 * 实测 front 派生 20 位 work 子会话与子杀父保护。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用句柄、Fastify 实例与错误数组。
 */
async function 检查派生工作会话(input) {
  const errors = input.errors;

  /** 等待级联停止测试中的 work 子会话进入模型执行点的解锁回调 @type {(() => void) | undefined} */
  let notifyCascadeWorkEntered;
  /** 级联停止测试中捕获到的后台 work 子会话实例 @type {import('../src/types/Types.ts').SessionInstance | undefined} */
  let cascadeChildSess;

  input.app.bus.On({
    module: 'check-probe',
    event: 'session/before-model',
    handlerName: 'answerWorkForkProbe',
    reason: '自检：模拟 front 调 create_work_session 并在 work 子会话写入文件及响应级联停止',
    handler: async (req) => {
      const hasToolRes = req.messages.some((m) => m.role === 'toolResult');
      const firstUser = req.messages.find((m) => m.role === 'user');
      let firstText = '';
      if (firstUser !== undefined) {
        firstText = firstUser.text;
      }
      if (req.session.row.kind === 'front') {
        if (!hasToolRes) {
          let taskPrompt = '写入交付文件';
          if (firstText === '请验证级联停止') {
            taskPrompt = '级联停止等待任务';
          }
          const call = { id: 'f_1', name: 'create_work_session', arguments: { task: taskPrompt } };
          req.answer = { text: '', toolCalls: [call] };
          return;
        }
        req.answer = { text: '前台已汇总 work 子会话结果', toolCalls: [] };
        return;
      }
      if (firstText === '级联停止等待任务') {
        cascadeChildSess = req.session;
        if (notifyCascadeWorkEntered !== undefined) {
          notifyCascadeWorkEntered();
        }
        await new Promise((resolve) => {
          if (req.signal.aborted) {
            resolve(undefined);
            return;
          }
          req.signal.addEventListener('abort', () => resolve(undefined), { once: true });
          setTimeout(() => resolve(undefined), 1500);
        });
        req.answer = { text: '级联停止测试不应完成', toolCalls: [] };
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

  // 1. front 正常派生 work 子会话并生成分叉血缘边。
  const frontSess = input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', botName: '自检助手', workspace: 'default', channel: 'http' },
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
  if (childSess.读取扩展数据('forkFromSessionId') !== frontSess.row.id) {
    errors.push('[work 子会话 forkFromSessionId 血缘缺失]');
  }

  const mapRes = await input.fastify.inject({ method: 'GET', url: '/api/sessions/map?botId=demo-bot' });
  const mapJson = recordUtils.toPlainObject(JSON.parse(mapRes.body));
  const rawEdges = mapJson.edges;
  const hasEdge = Array.isArray(rawEdges) && rawEdges.some((item) => {
    const edge = recordUtils.toPlainObject(item);
    return edge.kind === 'fork' && edge.source === frontSess.row.id && edge.target === childId;
  });
  if (!hasEdge) errors.push('[create_work_session 分叉边缺失] 地图未返回 front -> work 的 fork 边');

  // 2. work 子会话禁止通过 stopSession 反杀派生它的父会话。
  const parentLive = input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default', channel: 'http' } }],
    reason: '自检：创建运行中父会话验证子会话 stopSession 禁止反杀父会话',
  });
  const childLive = input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'work', model: 'demo/m1',
      meta: { botId: 'demo-bot', workspace: 'default', forkFromSessionId: parentLive.row.id },
    }],
    reason: '自检：创建带 forkFromSessionId 的运行中 work 子会话',
  });
  parentLive.row.state = 'running';
  childLive.row.state = 'running';
  const stopParentOutcome = await input.app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{
      call: { id: 'stop_parent', name: 'stopSession', arguments: { sessionId: parentLive.row.id } },
      session: childLive,
      signal: new AbortController().signal,
    }],
    reason: '自检：验证 work 子会话调用 stopSession 停止父会话必须被拒绝',
  });
  const parentStillRunning = parentLive.row.state === 'running';
  parentLive.row.state = 'done';
  childLive.row.state = 'done';
  if (!stopParentOutcome.isError || !parentStillRunning) {
    errors.push(`[子杀父拦截失效] isError=${String(stopParentOutcome.isError)} text=${stopParentOutcome.text}`);
  }

  // 3. front 父会话主动停止时，必须级联停止正在运行中的后台 work 子会话。
  const cascadeFront = input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{
      kind: 'front', model: 'demo/m1',
      meta: { botId: 'demo-bot', botName: '自检助手', workspace: 'default', channel: 'http' },
    }],
    reason: '自检：创建 front 会话验证父停子级联停止',
  });
  const enteredPromise = new Promise((resolve) => {
    notifyCascadeWorkEntered = () => resolve(undefined);
  });
  cascadeFront.send('请验证级联停止');
  const cascadeRunPromise = cascadeFront.run();
  await Promise.race([
    enteredPromise,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
  cascadeFront.stop('用户手动停止');
  await cascadeRunPromise;
  if (
    cascadeChildSess === undefined
    || cascadeChildSess.row.state !== 'stopped'
    || cascadeChildSess.row.reply !== '父会话已停止'
  ) {
    let actualState = 'missing';
    let actualReply = '';
    if (cascadeChildSess !== undefined) {
      actualState = cascadeChildSess.row.state;
      actualReply = cascadeChildSess.row.reply;
    }
    errors.push(`[父停子级联停止失效] state=${actualState} reply=${actualReply}`);
  }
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
  const modelsJson = recordUtils.toPlainObject(JSON.parse(modelsRes.body));
  if (!Array.isArray(modelsJson.models) || !modelsRes.body.includes('demo/m1')) {
    errors.push('[GET /api/models 缺少 demo/m1 模型选项]');
  }

  const toolsRes = await input.fastify.inject({ method: 'GET', url: '/api/tools' });
  const toolsJson = recordUtils.toPlainObject(JSON.parse(toolsRes.body));
  if (toolsRes.statusCode !== 200 || !Array.isArray(toolsJson.tools) || toolsJson.tools.length !== 34) {
    errors.push(`[GET /api/tools 异常] status=${String(toolsRes.statusCode)} body=${toolsRes.body}`);
  }
  const apprRes = await input.fastify.inject({ method: 'GET', url: '/api/approvals' });
  const apprJson = recordUtils.toPlainObject(JSON.parse(apprRes.body));
  if (apprRes.statusCode !== 200 || apprJson.ok !== true || !Array.isArray(apprJson.items)) {
    errors.push(`[GET /api/approvals 异常] status=${String(apprRes.statusCode)} body=${apprRes.body}`);
  }
  if (!httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/models' })
    || !httpTrace.是否静默轮询请求({ method: 'GET', pathname: '/api/tools' })) {
    errors.push('[HttpTrace] /api/models 与 /api/tools 未加入静默轮询白名单');
  }

  const vsCases = [
    { addr: '10.20.30.40', headers: {}, loc: 'Tools.js:1', code: 403 },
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
