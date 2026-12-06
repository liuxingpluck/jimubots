// @ts-check
/**
 * 积木 AI 独立提示词目录、Bot 配置无损写回与 N 层树形轨迹回归探针（供 Check_App.ts 调用）：
 * 1. 验证 <dataDir>/prompts/ 自动种入 01_dsh_base.md 与 02_jimu_override.md（已存在不覆盖），
 *    且每轮第 1 段强制注入 DSH 原始英文提示词并支持 prompts/bots/<botId>.md 优先加载；
 * 2. 验证 GET /api/bots 丰富元数据（零密钥/零绝对路径）与 PATCH /api/bots/:botId 经 yaml.parseDocument
 *    无损写回 config.yaml（保留全部注释与供应商/飞书段落）并热重载生效；
 * 3. 验证真实完整会话跑通后 <sessionId>.trace.jsonl 与 GET /api/sessions/:id/log 返回的 treeSteps
 *    包含 N 层父子嵌套树（depth 0 -> 1 -> 2 -> 3+）及全部 7 类精简预设模板，且保留 .log 100% 兼容。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as harnessPrompt from '../src/plugins/bots/HarnessPrompt.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';

/** 校验宿主机绝对路径泄密正则（盘符、UNC 与常见 POSIX 根目录）。 */
const HOST_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|tmp|root|mnt|private)\/)/u;

/**
 * 断言指定文本或 JSON 响应中绝不包含宿主机绝对路径与测试目录。
 * @param {{ readonly text: string, readonly tempDir: string, readonly label: string, readonly errors: string[] }} input
 *   待检查文本、临时测试目录、探针标签与错误收集列表。
 * @returns {void} 发现泄露时追加错误消息。
 */
function assertNoHostPathLeak(input) {
  if (
    input.text.includes(input.tempDir)
    || input.text.includes(process.cwd())
    || HOST_ABS_PATH_RE.test(input.text)
  ) {
    input.errors.push(`[宿主机路径泄漏] ${input.label} 包含绝对路径`);
  }
}

/**
 * 检查 <dataDir>/prompts/ 自动种入、尊重既有磁盘内容及 session/before-model 四段结构化注入。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
async function 检查独立提示词目录与首段注入(input) {
  const errors = input.errors;

  //==========================================================
  //  1. 空白 dataDir 启动自动种入 01_dsh_base.md 与 02_jimu_override.md
  //==========================================================
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-prompts-seed-'));
  const sampleYaml = [
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: probe-k',
    '    models: [m1]',
    'bots:',
    '  - id: demo-bot',
    '    name: 提示词助手',
    '    model: demo/m1',
    '    system_prompt: 来自配置的内联提示词',
    '    workspace: default',
    '  - id: file-bot',
    '    name: 文件提示词助手',
    '    model: demo/m1',
    '    system_prompt: 应被磁盘文件覆盖的内联提示词',
    '    workspace: default',
  ].join('\n');

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: sampleYaml,
    logDir: '',
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const baseFile = path.join(tempDir, 'prompts', '01_dsh_base.md');
    const overrideFile = path.join(tempDir, 'prompts', '02_jimu_override.md');
    if (!fs.existsSync(baseFile) || !fs.existsSync(overrideFile)) {
      errors.push('[独立提示词目录失败] 启动未自动生成 01_dsh_base.md 或 02_jimu_override.md');
    }
    if (fs.existsSync(baseFile) && fs.readFileSync(baseFile, 'utf8') !== harnessPrompt.HARNESS_BASE_PROMPT) {
      errors.push('[DSH 基础提示词不匹配] 01_dsh_base.md 与 HARNESS_BASE_PROMPT 不一致');
    }
    if (fs.existsSync(overrideFile) && fs.readFileSync(overrideFile, 'utf8') !== harnessPrompt.JIMU_OVERRIDE_PROMPT) {
      errors.push('[覆盖提示词不匹配] 02_jimu_override.md 与 JIMU_OVERRIDE_PROMPT 不一致');
    }

    // 写入 file-bot 的专属磁盘提示词文件，验证其优先于 inline system_prompt 加载。
    const botPromptDir = path.join(tempDir, 'prompts', 'bots');
    fs.mkdirSync(botPromptDir, { recursive: true });
    fs.writeFileSync(path.join(botPromptDir, 'file-bot.md'), '来自磁盘文件的专属提示词', 'utf8');

    /** 捕获到的系统提示词列表与 promptTrace 清单映射表 @type {Map<string, { readonly sys: string[], readonly trace: unknown }>} */
    const captured = new Map();
    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'capturePromptTraceProbe',
      reason: '自检：抓取消息注入的系统提示词与 promptTrace 结构化清单',
      handler: (req) => {
        captured.set(req.session.row.id, { sys: [...req.system], trace: req.promptTrace });
        req.answer = { text: 'prompt-ok', toolCalls: [] };
      },
    });

    const s1 = botsProbes.创建会话({ app, botId: 'demo-bot', channel: 'cli' });
    s1.send('检验内联提示词');
    await s1.run();
    const cap1 = captured.get(s1.row.id);
    if (cap1 === undefined || cap1.sys[0] !== harnessPrompt.HARNESS_BASE_PROMPT) {
      errors.push('[首段注入失败] demo-bot 第一段必须固定为 DeepSeek Harness 原始英文提示词');
    }
    let rawTrace1;
    if (cap1 !== undefined) {
      rawTrace1 = cap1.trace;
    }
    const trace1 = recordUtils.toPlainObject(rawTrace1);
    if (
      trace1.promptDir !== 'prompts/'
      || !Array.isArray(trace1.segments)
      || trace1.segments.length !== 3
    ) {
      errors.push(`[提示词轨迹清单异常] demo-bot trace=${JSON.stringify(trace1)}`);
    }
    if (Array.isArray(trace1.segments)) {
      const seg0 = recordUtils.toPlainObject(trace1.segments[0]);
      const seg2 = recordUtils.toPlainObject(trace1.segments[2]);
      if (seg0.path !== 'prompts/01_dsh_base.md' || seg2.path !== 'inline:config.yaml') {
        errors.push(`[提示词路径错误] demo-bot segments=${JSON.stringify(trace1.segments)}`);
      }
    }

    const s2 = botsProbes.创建会话({ app, botId: 'file-bot', channel: 'cli' });
    s2.send('检验磁盘专属提示词');
    await s2.run();
    const cap2 = captured.get(s2.row.id);
    if (cap2 === undefined || cap2.sys[2] !== '来自磁盘文件的专属提示词') {
      errors.push('[机器人磁盘提示词失效] file-bot 第三段未命中磁盘专属提示词');
    }
    let rawTrace2;
    if (cap2 !== undefined) {
      rawTrace2 = cap2.trace;
    }
    const trace2 = recordUtils.toPlainObject(rawTrace2);
    if (Array.isArray(trace2.segments)) {
      const seg2 = recordUtils.toPlainObject(trace2.segments[2]);
      if (seg2.path !== 'prompts/bots/file-bot.md') {
        errors.push(`[机器人磁盘路径错误] file-bot seg2=${JSON.stringify(seg2)}`);
      }
    }

    // 验证 POST /api/dev/open-in-vscode 兼容 prompts/ 相对路径并拒绝越界。
    const fastify = input.getFastify(app.ctx);
    const badPromptOpen = await fastify.inject({
      method: 'POST',
      url: '/api/dev/open-in-vscode',
      payload: { location: 'prompts/../config.yaml:1' },
    });
    const missingPromptOpen = await fastify.inject({
      method: 'POST',
      url: '/api/dev/open-in-vscode',
      payload: { location: 'prompts/bots/not-exist.md' },
    });
    if (badPromptOpen.statusCode !== 400 || missingPromptOpen.statusCode !== 404) {
      errors.push(
        `[提示词跳转校验异常] bad=${String(badPromptOpen.statusCode)} missing=${String(missingPromptOpen.statusCode)}`,
      );
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  //==========================================================
  //  2. 验证磁盘已存在自定义 01_dsh_base.md 时启动绝不覆盖且按磁盘生效
  //==========================================================
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-prompts-keep-'));
  const customBase = 'You are a custom preserved DSH base prompt.';
  fs.mkdirSync(path.join(persistDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(persistDir, 'prompts', '01_dsh_base.md'), customBase, 'utf8');
  const appKeep = await mainEntry.createApp({
    dataDir: persistDir,
    configYaml: sampleYaml,
    logDir: '',
    consoleLog: false,
  });
  try {
    const diskAfter = fs.readFileSync(path.join(persistDir, 'prompts', '01_dsh_base.md'), 'utf8');
    if (diskAfter !== customBase) {
      errors.push('[提示词覆盖违例] 启动时覆盖了已存在的 prompts/01_dsh_base.md');
    }
    let seenFirst = '';
    appKeep.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'captureCustomBase',
      reason: '自检：确认尊重已存在的 01_dsh_base.md 内容',
      handler: (req) => {
        if (typeof req.system[0] === 'string') seenFirst = req.system[0];
        req.answer = { text: 'keep-ok', toolCalls: [] };
      },
    });
    const sessKeep = botsProbes.创建会话({ app: appKeep, botId: 'demo-bot', channel: 'cli' });
    sessKeep.send('检验尊重既有文件');
    await sessKeep.run();
    if (seenFirst !== customBase) {
      errors.push(`[未尊重磁盘提示词] 期望="${customBase}"，实际="${seenFirst}"`);
    }
  } finally {
    await appKeep.close();
    fs.rmSync(persistDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 检查 GET /api/bots 丰富元数据与 PATCH /api/bots/:botId 无损写回 config.yaml 及热重载生效。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
async function 检查Bot配置丰富查询与无损写回(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-bot-patch-'));
  const secretApiKey = 'sk-bot-patch-secret-999';
  const secretFeishu = 'sec_feishu_must_not_leak_888';
  const configPath = path.join(tempDir, 'config.yaml');
  const initialYaml = [
    '# 顶部系统配置注释（必须保留）',
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    `    api_key: ${secretApiKey} # 供应商密钥注释`,
    '    models: [m1, m2]',
    'bots:',
    '  - id: demo-bot',
    '    name: 自检助手',
    '    model: demo/m1 # 机器人默认模型注释',
    '    system_prompt: 原始内联提示词',
    '    workspace: default',
    'channels:',
    '  feishu:',
    '    enabled: true',
    '    apps:',
    '      - app_id: cli_a1234567890',
    `        app_secret: ${secretFeishu}`,
    '        bot_id: demo-bot',
  ].join('\n');
  fs.writeFileSync(configPath, `${initialYaml}\n`, 'utf8');

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    logDir: '',
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
    feishu: { enabled: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);

    // 1. 验证丰富化 GET /api/bots 返回全字段且零密钥/零绝对路径。
    const listRes = await fastify.inject({ method: 'GET', url: '/api/bots' });
    if (listRes.statusCode !== 200) {
      errors.push(`[GET /api/bots 失败] status=${String(listRes.statusCode)}`);
    }
    if (listRes.body.includes(secretApiKey) || listRes.body.includes(secretFeishu)) {
      errors.push('[GET /api/bots 密钥泄漏] 响应包含供应商或飞书明文密钥');
    }
    assertNoHostPathLeak({ text: listRes.body, tempDir, label: 'GET /api/bots', errors });
    const listJson = recordUtils.toPlainObject(JSON.parse(listRes.body));
    /** 解析出的机器人详情数组 @type {unknown[]} */
    let botList = [];
    if (Array.isArray(listJson.bots)) {
      botList = listJson.bots;
    }
    const firstBot = recordUtils.toPlainObject(botList[0]);
    const feishuMeta = recordUtils.toPlainObject(firstBot.feishu);
    if (
      firstBot.systemPrompt !== '原始内联提示词'
      || firstBot.relayWorker !== ''
      || !Array.isArray(firstBot.webhooks)
      || feishuMeta.enabled !== true
      || feishuMeta.appIdMasked !== 'cli_a1****'
      || firstBot.promptDir !== 'prompts/'
      || !Array.isArray(firstBot.promptFiles)
      || firstBot.promptFiles[0] !== 'prompts/01_dsh_base.md'
    ) {
      errors.push(`[GET /api/bots 元数据缺失] bot=${JSON.stringify(firstBot)}`);
    }

    // 2. 校验 404 与 400 非法参数拦截。
    const missingRes = await fastify.inject({
      method: 'PATCH',
      url: '/api/bots/not-exist-bot',
      payload: { model: 'demo/m2' },
    });
    if (missingRes.statusCode !== 404) {
      errors.push(`[PATCH /api/bots 404 失败] status=${String(missingRes.statusCode)}`);
    }
    const badWsRes = await fastify.inject({
      method: 'PATCH',
      url: '/api/bots/demo-bot',
      payload: { workspace: '../evil' },
    });
    const badHookUrlRes = await fastify.inject({
      method: 'PATCH',
      url: '/api/bots/demo-bot',
      payload: { webhooks: [{ id: 'w1', name: 'bad', url: 'ftp://bad.example/hook', enabled: true }] },
    });
    const emptyHookNameRes = await fastify.inject({
      method: 'PATCH',
      url: '/api/bots/demo-bot',
      payload: { webhooks: [{ id: 'w2', name: '  ', url: 'https://ok.example/hook', enabled: true }] },
    });
    if (badWsRes.statusCode !== 400 || badHookUrlRes.statusCode !== 400 || emptyHookNameRes.statusCode !== 400) {
      errors.push(
        `[PATCH /api/bots 校验拦截失败] ws=${String(badWsRes.statusCode)}`
          + ` url=${String(badHookUrlRes.statusCode)} name=${String(emptyHookNameRes.statusCode)}`,
      );
    }

    // 3. 合法更新并核验无损保留注释、密钥、原子写盘与热重载生效。
    const patchRes = await fastify.inject({
      method: 'PATCH',
      url: '/api/bots/demo-bot',
      payload: {
        model: 'demo/m2',
        workspace: 'ws-alpha',
        systemPrompt: '热重载后的新提示词',
        relayWorker: 'worker-alpha',
        webhooks: [{ id: 'wh_1', name: '结果推送', url: 'https://hook.example.com/notify', enabled: true }],
      },
    });
    if (patchRes.statusCode !== 200) {
      errors.push(`[PATCH /api/bots 失败] status=${String(patchRes.statusCode)} body=${patchRes.body}`);
    }
    if (patchRes.body.includes(secretApiKey) || patchRes.body.includes(secretFeishu)) {
      errors.push('[PATCH /api/bots 密钥泄漏] 响应包含明文密钥');
    }

    const diskAfter = fs.readFileSync(configPath, 'utf8');
    for (const preserved of [
      '# 顶部系统配置注释（必须保留）',
      '# 供应商密钥注释',
      '# 机器人默认模型注释',
      secretApiKey,
      secretFeishu,
      'https://hook.example.com/notify',
      'ws-alpha',
      'demo/m2',
      '热重载后的新提示词',
    ]) {
      if (!diskAfter.includes(preserved)) {
        errors.push(`[YAML 无损写回丢失内容] 缺少：${preserved}`);
      }
    }

    const reloadedBot = app.bus.CallFn({
      from: 'check',
      plugin: 'resources',
      fn: 'pickBot',
      args: ['demo-bot'],
      reason: '自检：验证 PATCH 后 reloadConfig 已立即热重载生效',
    });
    if (
      reloadedBot === undefined
      || reloadedBot.model !== 'demo/m2'
      || reloadedBot.workspace !== 'ws-alpha'
      || reloadedBot.systemPrompt !== '热重载后的新提示词'
      || reloadedBot.relayWorker !== 'worker-alpha'
      || reloadedBot.webhooks === undefined
      || reloadedBot.webhooks.length !== 1
    ) {
      errors.push(`[热重载未生效] bot=${JSON.stringify(reloadedBot)}`);
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 检查完整会话跑通后 .trace.jsonl 与 GET /api/sessions/:id/log 的 N 层调用树与 7 类精简模板。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
async function 检查N层树形轨迹与精简模板(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-tree-trace-'));
  const sampleYaml = [
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: tree-secret-key',
    '    models: [m1]',
    'bots:',
    '  - { id: demo-bot, name: 树形轨迹助手, model: demo/m1, system_prompt: 树形轨迹专属提示词, workspace: default }',
  ].join('\n');

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: sampleYaml,
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'driveToolAndReplyTrace',
      reason: '自检：首步触发 list_dir 工具调用，第二步输出最终回答以覆盖全部 7 类轨迹模板',
      handler: (req) => {
        const hasToolResult = req.messages.some((msg) => msg.role === 'toolResult');
        if (!hasToolResult) {
          req.answer = {
            text: '',
            toolCalls: [{ id: 'tc_tree_1', name: 'list_dir', arguments: { path: '' } }],
          };
          return;
        }
        req.answer = { text: '树形轨迹验证完成', toolCalls: [] };
      },
    });

    const fastify = input.getFastify(app.ctx);
    const submitRes = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '树形轨迹全模板验证', botId: 'demo-bot' },
    });
    if (submitRes.statusCode !== 202) {
      errors.push(`[树形轨迹提交失败] status=${String(submitRes.statusCode)}`);
      return;
    }
    const submitJson = recordUtils.toPlainObject(JSON.parse(submitRes.body));
    const sessionId = recordUtils.readStringField({ record: submitJson, keys: ['sessionId'] });
    const done = await botsProbes.等待条件({
      timeoutMs: 4000,
      check: () => {
        const sess = botsProbes.读取会话({ app, sessionId });
        return sess !== undefined && sess.row.state === 'done';
      },
    });
    if (!done) {
      errors.push('[树形轨迹探针超时] 会话未在 4 秒内收敛至 done');
      return;
    }

    const tracePath = path.join(tempDir, 'logs', 'sessions', `${sessionId}.trace.jsonl`);
    const logPath = path.join(tempDir, 'logs', 'sessions', `${sessionId}.log`);
    if (!fs.existsSync(logPath) || !fs.existsSync(tracePath)) {
      errors.push(`[轨迹文件缺失] log=${String(fs.existsSync(logPath))} trace=${String(fs.existsSync(tracePath))}`);
      return;
    }
    const traceDiskText = fs.readFileSync(tracePath, 'utf8');
    assertNoHostPathLeak({ text: traceDiskText, tempDir, label: '.trace.jsonl', errors });

    const httpLogRes = await fastify.inject({ method: 'GET', url: `/api/sessions/${sessionId}/log` });
    if (httpLogRes.statusCode !== 200) {
      errors.push(`[GET /api/sessions/:id/log 失败] status=${String(httpLogRes.statusCode)}`);
      return;
    }
    assertNoHostPathLeak({ text: httpLogRes.body, tempDir, label: 'GET /api/sessions/:id/log', errors });

    const httpLogJson = recordUtils.toPlainObject(JSON.parse(httpLogRes.body));
    if (!Array.isArray(httpLogJson.lines) || httpLogJson.lines.length === 0) {
      errors.push('[向后兼容失效] GET /api/sessions/:id/log 缺少原有 lines 数组');
    }
    const rawTreeSteps = httpLogJson.treeSteps;
    if (!Array.isArray(rawTreeSteps) || rawTreeSteps.length === 0) {
      errors.push('[树形轨迹缺失] GET /api/sessions/:id/log 未返回非空 treeSteps');
      return;
    }
    /** 经类型守卫收敛后的只读树形轨迹步骤数组 @type {readonly unknown[]} */
    const typedTreeSteps = rawTreeSteps;

    // 校验多层深度（0 -> 1 -> 2 -> 3）、父子 spanId 闭合以及全部 7 类精简模板字段。
    /** 已知出现的全部 spanId 集合 @type {Set<string>} */
    const knownSpans = new Set();
    /** 已覆盖的嵌套深度集合 @type {Set<number>} */
    const seenDepths = new Set();
    /** 已触发的精简模板 type 集合 @type {Set<string>} */
    const seenTemplateTypes = new Set();
    for (const rawStep of typedTreeSteps) {
      const step = recordUtils.toPlainObject(rawStep);
      if (typeof step.spanId === 'string' && step.spanId.length > 0) {
        knownSpans.add(step.spanId);
      }
      if (typeof step.depth === 'number') {
        seenDepths.add(step.depth);
      }
      const tpl = recordUtils.toPlainObject(step.template);
      const tplType = recordUtils.readStringField({ record: tpl, keys: ['type'] });
      if (tplType.length > 0) {
        seenTemplateTypes.add(tplType);
      }
    }
    for (const rawStep of typedTreeSteps) {
      const step = recordUtils.toPlainObject(rawStep);
      const parentSpanId = recordUtils.readStringField({ record: step, keys: ['parentSpanId'] });
      if (parentSpanId.length > 0 && !knownSpans.has(parentSpanId)) {
        errors.push(`[调用树断链] parentSpanId=${parentSpanId} 在 treeSteps 中找不到对应父节点`);
      }
    }
    for (const expectedDepth of [0, 1, 2, 3]) {
      if (!seenDepths.has(expectedDepth)) {
        errors.push(`[调用树深度缺失] 缺少 depth=${String(expectedDepth)}，实际=${JSON.stringify([...seenDepths])}`);
      }
    }
    for (const expectedTpl of [
      'entry', 'state_change', 'message', 'tools_list', 'tool_exec', 'prompt_inject', 'model_call',
    ]) {
      if (!seenTemplateTypes.has(expectedTpl)) {
        errors.push(`[精简模板缺失] 缺少 template.type=${expectedTpl}`);
      }
    }

    // 校验 prompt_inject 模板携带 prompts/ 与 segments 相对路径，绝不泄露绝对路径。
    const promptStepRaw = typedTreeSteps.find((item) => {
      const rec = recordUtils.toPlainObject(item);
      const tpl = recordUtils.toPlainObject(rec.template);
      return tpl.type === 'prompt_inject';
    });
    const promptTpl = recordUtils.toPlainObject(recordUtils.toPlainObject(promptStepRaw).template);
    /** 提示词注入模板中的分段明细列表 @type {readonly unknown[]} */
    let promptSegs = [];
    if (Array.isArray(promptTpl.segments)) {
      promptSegs = promptTpl.segments;
    }
    const seg0 = recordUtils.toPlainObject(promptSegs[0]);
    if (promptTpl.promptDir !== 'prompts/' || seg0.path !== 'prompts/01_dsh_base.md') {
      errors.push(`[prompt_inject 模板异常] ${JSON.stringify(promptTpl)}`);
    }

    // 校验续聊接口 POST /api/sessions/:id/messages 也会写入第二条 depth=0 ENTRY 根节点。
    const followRes = await fastify.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/messages`,
      payload: { text: '多轮续聊树形验证' },
    });
    if (followRes.statusCode !== 202) {
      errors.push(`[多轮续聊提交失败] status=${String(followRes.statusCode)}`);
    }
    await botsProbes.等待条件({
      timeoutMs: 3000,
      check: () => {
        const sess = botsProbes.读取会话({ app, sessionId });
        return sess !== undefined && !sess.loopRunning && sess.row.state === 'done';
      },
    });
    const followLogRes = await fastify.inject({ method: 'GET', url: `/api/sessions/${sessionId}/log` });
    const followJson = recordUtils.toPlainObject(JSON.parse(followLogRes.body));
    /** 续聊完成后接口返回的完整 treeSteps 步骤清单 @type {readonly unknown[]} */
    let followSteps = [];
    if (Array.isArray(followJson.treeSteps)) {
      followSteps = followJson.treeSteps;
    }
    const entrySteps = followSteps.filter((item) => {
      const tpl = recordUtils.toPlainObject(recordUtils.toPlainObject(item).template);
      return tpl.type === 'entry';
    });
    if (entrySteps.length < 2) {
      errors.push(`[续聊入口缺失] 预期至少 2 条 entry 根节点，实际=${String(entrySteps.length)}`);
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 串联执行独立提示词目录、Bot 配置无损写回热重载与 N 层树形轨迹模板全量回归探针。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 调用。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 实例回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function 检查提示词配置与树形轨迹(input) {
  await 检查独立提示词目录与首段注入(input);
  await 检查Bot配置丰富查询与无损写回(input);
  await 检查N层树形轨迹与精简模板(input);
}
