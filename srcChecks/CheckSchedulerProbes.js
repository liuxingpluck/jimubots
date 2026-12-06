// @ts-check
/**
 * 积木 AI 内嵌交互画布提示词与后台定时扫描插件（Scheduler）完整离线自检探针：
 * 1. 核心职责：覆盖 HarnessPrompt 的 jimu-canvas（mindmap / flowchart）引导契约、
 *    定时任务 5 条 HTTP 路由与鉴权、启停切换、手动触发与到期扫描（全链路溯源 meta 校验）、
 *    删除边界以及 scheduler_list / scheduler_create / scheduler_toggle 三个 AI 工具；
 * 2. 运行方式：使用独立临时目录、autoStart=false 与 Fastify 无端口 inject 闭环验真；
 * 3. 核心导出：检查定时扫描插件闭环（由 src/Check_App.ts 在运行时自检阶段调用）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as harnessPrompt from '../src/plugins/bots/HarnessPrompt.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';

/** 定时扫描探针远端鉴权共享令牌。 */
const SCHEDULER_PROBE_TOKEN = 'sch-probe-secret-token-2026';

/** 定时扫描探针最小 config.yaml（声明离线占位供应商、机器人与远端鉴权令牌）。 */
const SCHEDULER_PROBE_YAML = [
  'providers:',
  '  demo:',
  '    api: openai-completions',
  '    base_url: http://127.0.0.1:9/v1',
  '    api_key: demo-key',
  '    models: [m1]',
  'bots:',
  '  - id: demo-bot',
  '    name: 定时自检助手',
  '    model: demo/m1',
  '    workspace: default',
  '  - id: ops-bot',
  '    name: 运维巡检助手',
  '    model: demo/m1',
  '    workspace: ops-room',
  'server:',
  `  token: ${SCHEDULER_PROBE_TOKEN}`,
].join('\n');

/**
 * 解析 Fastify inject 或工具返回的 JSON 字符串为普通对象。
 * @param {string} rawBody 原始 JSON 文本。
 * @returns {Record<string, unknown>} 解析后的普通键值对象。
 */
function parseJsonBody(rawBody) {
  /** 解析出的未知 JSON 值 @type {unknown} */
  const parsed = JSON.parse(rawBody);
  return recordUtils.toPlainObject(parsed);
}

/**
 * 校验 HarnessPrompt 内嵌交互画布引导段完整性与内置 JSON 样例合法性。
 * @param {string[]} errors 探针错误收集数组。
 * @returns {void} 无返回值。
 */
function checkCanvasPromptGuidance(errors) {
  const promptText = harnessPrompt.JIMU_OVERRIDE_PROMPT;                      // 完整积木覆盖系统提示词
  const canvasText = harnessPrompt.JIMU_CANVAS_PROMPT;                        // 内嵌交互画布能力引导段
  if (!promptText.includes(canvasText) || !promptText.includes('jimu-canvas')) {
    errors.push('[画布引导缺失] JIMU_OVERRIDE_PROMPT 未包含 jimu-canvas 能力引导段');
  }
  if (!canvasText.includes('mindmap') || !canvasText.includes('flowchart')) {
    errors.push('[画布引导缺失] JIMU_CANVAS_PROMPT 必须同时说明 mindmap 与 flowchart');
  }

  /** 从引导段提取出的合法画布类型集合 @type {Set<string>} */
  const parsedTypes = new Set();
  for (const line of canvasText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      continue;
    }
    try {
      const sampleObj = parseJsonBody(trimmed);
      const sampleType = recordUtils.readStringField({ record: sampleObj, keys: ['type'] });
      if (sampleType.length > 0) {
        parsedTypes.add(sampleType);
      }
    } catch (err) {
      errors.push(`[画布样例 JSON 非法] ${recordUtils.getErrorMessage(err)}`);
    }
  }
  if (!parsedTypes.has('mindmap') || !parsedTypes.has('flowchart')) {
    errors.push(`[画布样例不完整] 预期含 mindmap 与 flowchart 合法样例，实际=${[...parsedTypes].join(',')}`);
  }
}

/**
 * 校验定时任务 5 条 HTTP 路由、远端 401/Bearer 鉴权、手动触发全链路溯源与到期扫描逻辑。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用控制句柄、Fastify 实例与错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function checkSchedulerHttpAndTraceability(input) {
  const app = input.app;                                                      // 探针应用控制句柄
  const fastify = input.fastify;                                              // 无端口 Fastify 实例
  const errors = input.errors;                                                // 错误收集数组

  //==========================================================
  //  1. 校验远端 401/Bearer 鉴权边界与初始空列表查询
  //==========================================================
  const remoteReject = await fastify.inject({
    method: 'GET',
    url: '/api/scheduler/jobs',
    remoteAddress: '10.20.30.40',
  });
  if (remoteReject.statusCode !== 401) {
    errors.push(`[定时任务鉴权漏洞] 远端无令牌预期 401，实际=${String(remoteReject.statusCode)}`);
  }
  const remotePass = await fastify.inject({
    method: 'GET',
    url: '/api/scheduler/jobs',
    remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${SCHEDULER_PROBE_TOKEN}` },
  });
  if (remotePass.statusCode !== 200 || parseJsonBody(remotePass.body).count !== 0) {
    errors.push(`[定时任务初始列表失败] status=${String(remotePass.statusCode)} body=${remotePass.body}`);
  }

  //==========================================================
  //  2. 创建来源会话与定时任务规则，核验列表筛选与启停切换
  //==========================================================
  const originSession = app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'create',
    args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', workspaceId: 'ops-watch' } }],
    reason: '自检：创建来源前台会话用于校验定时任务全链路溯源',
  });
  const createRes = await fastify.inject({
    method: 'POST',
    url: '/api/scheduler/jobs',
    payload: {
      name: '每 5 分钟巡检工作清单',
      intervalMinutes: 5,
      prompt: '读取工作清单 todo 任务并检查是否存在超时阻塞项',
      workspaceId: 'ops-watch',
      botId: 'demo-bot',
      createdFromSessionId: originSession.row.id,
    },
  });
  const createdJob = recordUtils.toPlainObject(parseJsonBody(createRes.body).job);
  const jobId = recordUtils.readStringField({ record: createdJob, keys: ['id'] });
  if (
    createRes.statusCode !== 201
    || !recordUtils.ID20_RE.test(jobId)
    || createdJob.workspaceId !== 'ops-watch'
    || createdJob.createdFromSessionId !== originSession.row.id
    || createdJob.enabled !== true
    || createdJob.lastRunAt !== null
  ) {
    errors.push(`[新建定时任务失败] status=${String(createRes.statusCode)} body=${createRes.body}`);
    return;
  }

  const pauseRes = await fastify.inject({
    method: 'PATCH',
    url: `/api/scheduler/jobs/${jobId}`,
    payload: { enabled: false, intervalMinutes: 10 },
  });
  const pausedJob = recordUtils.toPlainObject(parseJsonBody(pauseRes.body).job);
  if (pauseRes.statusCode !== 200 || pausedJob.enabled !== false || pausedJob.intervalMinutes !== 10) {
    errors.push(`[暂停定时任务失败] status=${String(pauseRes.statusCode)} body=${pauseRes.body}`);
  }

  // 暂停状态下调用 scanDueJobs 绝不应触发后台会话。
  const scanPaused = app.bus.CallFn({
    from: 'check',
    plugin: 'scheduler',
    fn: 'scanDueJobs',
    args: [Date.now()],
    reason: '自检：验证已暂停的定时任务不会被扫描触发',
  });
  if (scanPaused.scanned !== 0 || scanPaused.triggered.length !== 0) {
    errors.push(`[暂停任务误触发] scanned=${String(scanPaused.scanned)} triggered=${String(scanPaused.triggered.length)}`);
  }

  const resumeRes = await fastify.inject({
    method: 'PATCH',
    url: `/api/scheduler/jobs/${jobId}`,
    payload: { enabled: true },
  });
  if (resumeRes.statusCode !== 200 || recordUtils.toPlainObject(parseJsonBody(resumeRes.body).job).enabled !== true) {
    errors.push(`[恢复定时任务失败] status=${String(resumeRes.statusCode)} body=${resumeRes.body}`);
  }

  const listByWsRes = await fastify.inject({
    method: 'GET',
    url: '/api/scheduler/jobs?enabled=true&workspaceId=ops-watch',
  });
  if (listByWsRes.statusCode !== 200 || parseJsonBody(listByWsRes.body).count !== 1) {
    errors.push(`[定时任务筛选失败] status=${String(listByWsRes.statusCode)} body=${listByWsRes.body}`);
  }

  //==========================================================
  //  3. 手动立即试跑并核验后台 work 会话的完整全链路溯源 meta
  //==========================================================
  const runRes = await fastify.inject({
    method: 'POST',
    url: `/api/scheduler/jobs/${jobId}/run`,
  });
  const runBody = parseJsonBody(runRes.body);
  const triggeredSid = recordUtils.readStringField({ record: runBody, keys: ['sessionId'] });
  const triggeredAt = Number(runBody.triggeredAt);                            // 手动触发回写的毫秒时间戳
  if (runRes.statusCode !== 200 || runBody.ok !== true || !recordUtils.ID20_RE.test(triggeredSid)) {
    errors.push(`[手动试跑失败] status=${String(runRes.statusCode)} body=${runRes.body}`);
    return;
  }

  const doneOk = await botsProbes.等待条件({
    timeoutMs: 3000,
    check: () => {
      const sess = botsProbes.读取会话({ app, sessionId: triggeredSid });
      return sess !== undefined && sess.row.state === 'done';
    },
  });
  if (!doneOk) {
    errors.push(`[定时后台会话未完成] sessionId=${triggeredSid}`);
  }

  const triggeredSess = botsProbes.读取会话({ app, sessionId: triggeredSid });
  if (triggeredSess === undefined) {
    errors.push(`[定时后台会话缺失] sessionId=${triggeredSid}`);
    return;
  }
  const traceMetaOk = triggeredSess.row.kind === 'work'
    && triggeredSess.读取扩展数据('workspaceId') === 'ops-watch'
    && triggeredSess.读取扩展数据('workspace') === 'ops-watch'
    && triggeredSess.读取扩展数据('botId') === 'demo-bot'
    && triggeredSess.读取扩展数据('scheduledJobId') === jobId
    && triggeredSess.读取扩展数据('scheduledJobName') === '每 5 分钟巡检工作清单'
    && triggeredSess.读取扩展数据('createdFromSessionId') === originSession.row.id;
  if (!traceMetaOk) {
    errors.push(`[全链路溯源 meta 不完整] kind=${triggeredSess.row.kind} meta=${JSON.stringify(triggeredSess.row.meta)}`);
  }

  // 同步校验持久化详情已落盘相同溯源元数据与用户指令正文。
  const persistedDetail = await app.bus.CallFn({
    from: 'check',
    plugin: 'sessionStore',
    fn: 'getSessionDetail',
    args: [{ sessionId: triggeredSid }],
    reason: '自检：核验定时任务生成的后台会话已完整持久化至 SQLite',
  });
  if (
    persistedDetail === undefined
    || persistedDetail.meta.createdFromSessionId !== originSession.row.id
    || persistedDetail.meta.scheduledJobId !== jobId
    || persistedDetail.meta.workspaceId !== 'ops-watch'
  ) {
    errors.push(`[定时会话持久化溯源缺失] detail=${JSON.stringify(persistedDetail)}`);
  }

  //==========================================================
  //  4. 验证未到期不触发、到期自动触发及删除后 404 边界
  //==========================================================
  const scanTooEarly = app.bus.CallFn({
    from: 'check',
    plugin: 'scheduler',
    fn: 'scanDueJobs',
    args: [triggeredAt + 1000],
    reason: '自检：验证未满间隔分钟时到期扫描不会重复触发',
  });
  if (scanTooEarly.scanned !== 1 || scanTooEarly.triggered.length !== 0) {
    errors.push(`[未到期误触发] triggered=${String(scanTooEarly.triggered.length)}`);
  }

  const scanDue = app.bus.CallFn({
    from: 'check',
    plugin: 'scheduler',
    fn: 'scanDueJobs',
    args: [triggeredAt + 10 * 60_000 + 1],
    reason: '自检：验证满间隔分钟后到期扫描自动拉起新一轮后台 work 会话',
  });
  if (scanDue.scanned !== 1 || scanDue.triggered.length !== 1) {
    errors.push(`[到期扫描未触发] scanned=${String(scanDue.scanned)} triggered=${String(scanDue.triggered.length)}`);
  }
  if (scanDue.triggered.length === 1) {
    const autoSid = scanDue.triggered[0].sessionId;
    await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => {
        const sess = botsProbes.读取会话({ app, sessionId: autoSid });
        return sess !== undefined && sess.row.state === 'done';
      },
    });
  }

  const delRes = await fastify.inject({ method: 'DELETE', url: `/api/scheduler/jobs/${jobId}` });
  const delBody = parseJsonBody(delRes.body);
  if (delRes.statusCode !== 200 || delBody.deleted !== true || delBody.id !== jobId) {
    errors.push(`[删除定时任务失败] status=${String(delRes.statusCode)} body=${delRes.body}`);
  }
  const runDeletedRes = await fastify.inject({ method: 'POST', url: `/api/scheduler/jobs/${jobId}/run` });
  if (runDeletedRes.statusCode !== 404) {
    errors.push(`[已删任务试跑状态码异常] 预期 404，实际=${String(runDeletedRes.statusCode)}`);
  }

  // 回归断言：非法 workspaceId 必须映射 400；省略 workspaceId 但指定 botId 时留空落库并在触发期按 Bot 回退。
  const invalidWsRes = await fastify.inject({
    method: 'POST',
    url: '/api/scheduler/jobs',
    payload: { name: '非法工作区', intervalMinutes: 5, prompt: '校验非法工作区', workspaceId: '../escape' },
  });
  if (invalidWsRes.statusCode !== 400) {
    errors.push(`[非法工作区未拦截] 预期 400，实际=${String(invalidWsRes.statusCode)} body=${invalidWsRes.body}`);
  }
  const botWsJobRes = await fastify.inject({
    method: 'POST',
    url: '/api/scheduler/jobs',
    payload: { name: '按 Bot 回退工作区', intervalMinutes: 5, prompt: '巡检运维空间', botId: 'ops-bot' },
  });
  const botWsJob = recordUtils.toPlainObject(parseJsonBody(botWsJobRes.body).job);
  const botWsJobId = recordUtils.readStringField({ record: botWsJob, keys: ['id'] });
  if (botWsJobRes.statusCode !== 201 || botWsJob.workspaceId !== '') {
    errors.push(`[省略工作区落库异常] 预期空串待触发回退，实际=${botWsJobRes.body}`);
  }
  if (botWsJobId.length > 0) {
    const botWsRunRes = await fastify.inject({ method: 'POST', url: `/api/scheduler/jobs/${botWsJobId}/run` });
    const botWsRunBody = parseJsonBody(botWsRunRes.body);
    const botWsSid = recordUtils.readStringField({ record: botWsRunBody, keys: ['sessionId'] });
    if (botWsRunRes.statusCode !== 200 || botWsRunBody.workspaceId !== 'ops-room') {
      errors.push(`[按 Bot 回退工作区失败] status=${String(botWsRunRes.statusCode)} body=${botWsRunRes.body}`);
    }
    if (botWsSid.length > 0) {
      await botsProbes.等待条件({
        timeoutMs: 3000,
        check: () => {
          const sess = botsProbes.读取会话({ app, sessionId: botWsSid });
          return sess !== undefined && sess.row.state === 'done';
        },
      });
    }
    const seedPatchRes = await fastify.inject({
      method: 'PATCH',
      url: `/api/scheduler/jobs/${botWsJobId}`,
      payload: { workspaceId: 'ops-watch', botId: 'demo-bot', model: 'demo/m1' },
    });
    const seedPatched = recordUtils.toPlainObject(parseJsonBody(seedPatchRes.body).job);
    if (
      seedPatchRes.statusCode !== 200
      || seedPatched.workspaceId !== 'ops-watch'
      || seedPatched.botId !== 'demo-bot'
      || seedPatched.model !== 'demo/m1'
    ) {
      errors.push(`[PATCH 设置可选字段失败] status=${String(seedPatchRes.statusCode)} body=${seedPatchRes.body}`);
    }
    const clearNullRes = await fastify.inject({
      method: 'PATCH',
      url: `/api/scheduler/jobs/${botWsJobId}`,
      payload: { workspaceId: null, botId: null, model: null },
    });
    const clearedJob = recordUtils.toPlainObject(parseJsonBody(clearNullRes.body).job);
    if (
      clearNullRes.statusCode !== 200
      || clearedJob.botId !== ''
      || clearedJob.model !== ''
      || clearedJob.workspaceId !== 'default'
    ) {
      errors.push(`[PATCH null 清空失败] status=${String(clearNullRes.statusCode)} body=${clearNullRes.body}`);
    }
    await fastify.inject({ method: 'DELETE', url: `/api/scheduler/jobs/${botWsJobId}` });
  }
}

/**
 * 校验 scheduler_list / scheduler_create / scheduler_toggle 三个 AI 工具的注册归属与执行闭环。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function checkSchedulerAiTools(input) {
  const app = input.app;                                                      // 探针应用控制句柄
  const errors = input.errors;                                                // 错误收集数组

  //==========================================================
  //  1. 校验 3 个定时任务 AI 工具注册归属与 front/work 可见性
  //==========================================================
  const allTools = app.bus.CallFn({
    from: 'check',
    plugin: 'tools',
    fn: 'listAll',
    args: [],
    reason: '自检：核验 scheduler 插件注册的 3 个 AI 工具归属与会话权限',
  });
  for (const toolName of ['scheduler_list', 'scheduler_create', 'scheduler_toggle']) {
    const found = allTools.find((item) => item.name === toolName && item.owner === 'scheduler');
    if (
      found === undefined
      || !found.sessionKinds.includes('front')
      || !found.sessionKinds.includes('work')
    ) {
      errors.push(`[定时任务工具注册异常] 工具 ${toolName} 归属或会话可见性不符合要求`);
    }
  }

  //==========================================================
  //  2. 执行 scheduler_create / scheduler_list / scheduler_toggle 全闭环
  //==========================================================
  const frontSess = app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'create',
    args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', workspaceId: 'ws-auto' } }],
    reason: '自检：创建 front 会话验证 scheduler_create 自动继承工作区与来源会话 ID',
  });
  const workSess = app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'create',
    args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot', workspaceId: 'ws-auto' } }],
    reason: '自检：创建 work 会话验证 scheduler_list 与 scheduler_toggle 可调用',
  });
  frontSess.row.state = 'running';
  workSess.row.state = 'running';
  const signal = new AbortController().signal;                                // 工具执行透传中止信号

  try {
    const createOut = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: {
            id: 'sch_t1',
            name: 'scheduler_create',
            arguments: { name: 'AI 创建的巡检任务', intervalMinutes: 15, prompt: '巡检清单并汇报阻塞项' },
          },
          session: frontSess,
          signal,
        },
      ],
      reason: '自检：验证 front 会话执行 scheduler_create 自动回填溯源与工作区',
    });
    if (createOut.isError) {
      errors.push(`[scheduler_create 失败] text=${createOut.text}`);
      return;
    }
    const createdJob = recordUtils.toPlainObject(parseJsonBody(createOut.text).job);
    const createdId = recordUtils.readStringField({ record: createdJob, keys: ['id'] });
    if (
      !recordUtils.ID20_RE.test(createdId)
      || createdJob.createdFromSessionId !== frontSess.row.id
      || createdJob.workspaceId !== 'ws-auto'
    ) {
      errors.push(`[scheduler_create 自动溯源异常] text=${createOut.text}`);
      return;
    }

    const listOut = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: { id: 'sch_t2', name: 'scheduler_list', arguments: { workspaceId: 'ws-auto' } },
          session: workSess,
          signal,
        },
      ],
      reason: '自检：验证 work 会话可执行 scheduler_list 查询规则',
    });
    if (listOut.isError || parseJsonBody(listOut.text).count !== 1) {
      errors.push(`[scheduler_list 失败] isError=${String(listOut.isError)} text=${listOut.text}`);
    }

    const pauseOut = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: { id: 'sch_t3', name: 'scheduler_toggle', arguments: { id: createdId, enabled: false } },
          session: workSess,
          signal,
        },
      ],
      reason: '自检：验证 scheduler_toggle 暂停定时任务',
    });
    if (pauseOut.isError || recordUtils.toPlainObject(parseJsonBody(pauseOut.text).job).enabled !== false) {
      errors.push(`[scheduler_toggle 暂停失败] text=${pauseOut.text}`);
    }

    const deleteOut = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: { id: 'sch_t4', name: 'scheduler_toggle', arguments: { id: createdId, delete: true } },
          session: frontSess,
          signal,
        },
      ],
      reason: '自检：验证 scheduler_toggle 删除定时任务',
    });
    if (deleteOut.isError || parseJsonBody(deleteOut.text).deleted !== true) {
      errors.push(`[scheduler_toggle 删除失败] text=${deleteOut.text}`);
    }
  } finally {
    frontSess.row.state = 'done';
    workSess.row.state = 'done';
  }
}

/**
 * 执行内嵌交互画布提示词与后台定时扫描插件全量离线闭环探针。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 在运行门禁自检时调用。
 * 建议英文：runSchedulerPluginProbes
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 实例回调。
 * @returns {Promise<void>} 全部探针断言完成承诺。
 */
export async function 检查定时扫描插件闭环(input) {
  checkCanvasPromptGuidance(input.errors);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-check-scheduler-'));
  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: SCHEDULER_PROBE_YAML,
    consoleLog: false,
    scheduler: { autoStart: false },
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    // 注册确定性模型探针应答，确保定时任务拉起的后台 work 会话离线稳定完结。
    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'answerSchedulerProbe',
      reason: '自检：确定性应答定时任务拉起的后台 work 会话',
      handler: (req) => {
        req.answer = { text: '定时巡检已完成：暂无阻塞项', toolCalls: [] };
      },
    });
    const fastify = input.getFastify(app.ctx);                                // 无端口测试 Fastify 实例
    await checkSchedulerHttpAndTraceability({ app, fastify, errors: input.errors });
    await checkSchedulerAiTools({ app, errors: input.errors });
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
