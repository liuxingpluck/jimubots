// @ts-check
/**
 * 积木 AI bots 插件运行时自检探针（供 Check_App.ts 调用）：
 * 实测分段系统提示词注入、1 秒连发合并、跨秒独立并发会话、运行中会话感知与 stopSession 真实停止。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import * as mainEntry from '../src/Main.js';
import * as harnessPrompt from '../src/plugins/bots/HarnessPrompt.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 源码根目录（src/）绝对路径。 */
const SRC_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'src');

/** 探针共用 config.yaml：demo-bot 带自定义提示词，bare-bot 不带。 */
const PROBE_YAML = [
  'providers:\n  demo:\n    api: openai-completions\n    base_url: http://127.0.0.1:9/v1\n    api_key: k',
  '    models: [m1]\nbots:\n  - id: demo-bot\n    name: 自检助手\n    model: demo/m1',
  '    system_prompt: 你是积木自检助手\n    workspace: default\n  - id: bare-bot\n    name: 素机器人',
  '    model: demo/m1\n    workspace: default',
].join('\n');

/** @typedef {{ readonly app: import('../src/Bus.ts').JimuApp, readonly tempDir: string }} ProbeApp */
/** @typedef {{ firstId: string, sawRunningSection: boolean }} MergeProbeState */

/**
 * 创建探针应用（建议英文：createProbeApp）。
 * @param {{ readonly prefix: string, readonly withWeb: boolean }} input 目录前缀与是否挂 HTTP 渠道。
 * @returns {Promise<ProbeApp>} 探针应用句柄。
 */
export async function 创建探针应用(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), input.prefix));
  /** @type {import('../src/types/Types.ts').WebApiMountConfig | undefined} */
  let webApi;
  if (input.withWeb) webApi = { enabled: true, port: 0, autoListen: false };
  const opts = { dataDir: tempDir, configYaml: PROBE_YAML, logDir: '', consoleLog: false, webApi };
  return { app: await mainEntry.createApp(opts), tempDir };
}

/**
 * 释放探针应用并删除临时目录（建议英文：closeProbeApp）。
 * @param {ProbeApp} input 探针应用句柄。
 * @returns {Promise<void>} 释放完成承诺。
 */
export async function 释放探针应用(input) {
  await input.app.close();
  fs.rmSync(input.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/**
 * 轮询等待条件成立（建议英文：waitUntil）。
 * @param {{ readonly timeoutMs: number, readonly check: () => boolean }} input 超时毫秒与检查回调。
 * @returns {Promise<boolean>} 条件是否成立。
 */
export async function 等待条件(input) {
  const deadline = Date.now() + input.timeoutMs;
  while (Date.now() < deadline) {
    if (input.check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return input.check();
}

/**
 * 创建探针会话（建议英文：createProbeSession）。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly botId: string,
 *   readonly channel: string,
 * }} input 参数。
 * @returns {import('../src/types/Types.ts').SessionInstance} 会话实例。
 */
export function 创建会话(input) {
  return input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{ model: 'demo/m1', meta: { botId: input.botId, channel: input.channel } }], reason: '自检：创建探针会话',
  });
}

/**
 * 读取内存会话实例（建议英文：getProbeSession）。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly sessionId: string }} input 应用与会话 ID。
 * @returns {import('../src/types/Types.ts').SessionInstance | undefined} 会话实例。
 */
export function 读取会话(input) {
  return input.app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'get', args: [input.sessionId], reason: '自检：读取内存会话',
  });
}

/**
 * 检查分段提示词注入与旧逻辑清理（建议英文：checkBotPromptInjection）。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查三段式提示词注入(input) {
  const errors = input.errors;
  const probe = await 创建探针应用({ prefix: 'jimu-bots-prompt-', withWeb: true });
  /** @type {Map<string, string[]>} */
  const captured = new Map();
  try {
    probe.app.bus.On({
      module: 'check-probe', event: 'session/before-model', handlerName: 'captureSystem',
      reason: '自检：抓取注入后的系统提示词并给出探针回答',
      handler: (req) => {
        captured.set(req.session.row.id, [...req.system]);
        req.answer = { text: 'ok', toolCalls: [] };
      },
    });
    const cases = [
      { botId: 'demo-bot', expectLength: 3, expectCustom: '你是积木自检助手' },
      { botId: 'bare-bot', expectLength: 2, expectCustom: '' },
    ];
    for (const item of cases) {
      const session = 创建会话({ app: probe.app, botId: item.botId, channel: 'cli' });
      session.send('提示词探针');
      await session.run();
      const sys = captured.get(session.row.id);
      if (sys === undefined) { errors.push(`[提示词缺失] ${item.botId}`); continue; }
      if (sys[0] !== harnessPrompt.HARNESS_BASE_PROMPT || sys[1] !== harnessPrompt.JIMU_OVERRIDE_PROMPT) {
        errors.push(`[提示词段序错误] ${item.botId} 前两段必须是 Harness 基础段与积木 AI 覆盖段`);
      }
      if (sys.length !== item.expectLength) errors.push(`[提示词段数错误] ${item.botId}`);
      if (item.expectCustom.length > 0 && sys[2] !== item.expectCustom) errors.push(`[自定义段缺失] ${item.botId}`);
    }
    const bindings = probe.app.bus.CallFn({
      from: 'check', plugin: 'resources', fn: 'listEventBindings',
      args: ['session/before-model'], reason: '自检：核对提示词注入监听唯一归属 bots',
    });
    const mods = bindings.filter((item) => item.module !== 'check-probe').map((item) => item.module);
    if (mods.join(',') !== 'bots') errors.push(`[提示词重复注入] 实际：${mods.join(',')}`);
    for (const relPath of ['Cli.js', 'plugins/ch_web_api/HttpAuth.js', 'plugins/ch_web_api/Index.js']) {
      const text = fs.readFileSync(path.join(SRC_DIR, relPath), 'utf8');
      if (text.includes('request.system.push') || text.includes("'systemPrompt'")) errors.push(`[旧注入残留] ${relPath}`);
    }
  } finally {
    await 释放探针应用(probe);
  }
}

/**
 * 等待中止信号触发（建议英文：waitForAbort）。
 * @param {{ readonly signal: AbortSignal, readonly timeoutMs: number }} input 中止信号与超时毫秒数。
 * @returns {Promise<void>} 中止或超时后完成。
 */
function 等待中止(input) {
  if (input.signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, input.timeoutMs);
    input.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/**
 * 并发探针应答：慢任务等中止后抛异常；新任务先查再试停自身再停前序（建议英文：answerConcurrencyProbe）。
 * @param {{
 *   readonly request: import('../src/types/Types.ts').ChatRequest,
 *   readonly state: MergeProbeState,
 * }} input 请求与状态。
 * @returns {Promise<void>} 应答完成承诺。
 */
async function 并发探针应答(input) {
  const req = input.request;
  const userMsg = req.messages.find((item) => item.role === 'user');
  if (userMsg === undefined) return;
  if (userMsg.text.startsWith('慢任务')) {
    await 等待中止({ signal: req.signal, timeoutMs: 8000 });
    throw new Error('探针：上游请求已被中止');
  }
  if (!userMsg.text.startsWith('新任务')) return;
  if (req.messages.some((item) => item.role === 'toolResult')) {
    req.answer = { text: '已停止前序慢任务', toolCalls: [] };
    return;
  }
  const lastSection = req.system[req.system.length - 1];
  if (lastSection !== undefined && lastSection.includes(input.state.firstId)) input.state.sawRunningSection = true;
  req.answer = { text: '', toolCalls: [
    { id: 'probe_list', name: 'listRunningSessions', arguments: {} },
    { id: 'probe_self', name: 'stopSession', arguments: { sessionId: req.session.row.id } },
    { id: 'probe_stop', name: 'stopSession', arguments: { sessionId: input.state.firstId } },
  ] };
}

/**
 * 检查连发合并与并发会话操控（建议英文：checkMergeAndConcurrentControl）。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与取 Fastify 回调。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查连发合并与并发会话操控(input) {
  const errors = input.errors;
  const probe = await 创建探针应用({ prefix: 'jimu-bots-merge-', withWeb: true });
  /** @type {MergeProbeState} */
  const state = { firstId: '', sawRunningSection: false };
  try {
    probe.app.bus.On({
      module: 'check-probe', event: 'session/before-model', handlerName: 'answerConcurrencyProbe',
      reason: '自检：确定性探针应答，验证连发合并与并发会话操控',
      handler: async (request) => { await 并发探针应答({ request, state }); },
    });
    const fastify = input.getFastify(probe.app.ctx);
    const fragments = ['慢任务：片段一', '片段二', '片段三'];
    const responses = await Promise.all(fragments.map((text) =>
      fastify.inject({ method: 'POST', url: '/api/message/async', payload: { text, bot: 'demo-bot' } }),
    ));
    /** @type {string[]} */
    const batchIds = [];
    let mergedFlags = 0;
    for (const res of responses) {
      const body = recordUtils.toPlainObject(JSON.parse(res.body));
      batchIds.push(recordUtils.readStringField({ record: body, keys: ['sessionId'] }));
      if (res.statusCode !== 202) errors.push(`[连发合并失败] 预期 202，实际 ${String(res.statusCode)}`);
      if (body.merged === true) mergedFlags += 1;
    }
    state.firstId = batchIds[0];
    const sameBatch = batchIds[1] === state.firstId && batchIds[2] === state.firstId;
    if (!/^\d{20}$/u.test(state.firstId) || !sameBatch || mergedFlags !== 2) {
      errors.push(`[连发合并失败] 三碎片应并入同一 20 位会话且 2 条 merged，实际 ${batchIds.join(',')}`);
    }
    const firstSess = 读取会话({ app: probe.app, sessionId: state.firstId });
    if (firstSess === undefined) { errors.push('[连发合并失败] 首会话缺失'); return; }
    const guestVisible = probe.app.bus.CallFn({
      from: 'check', plugin: 'sessions', fn: 'listRunning',
      args: [{ botId: 'demo-bot', excludeId: '00000000000000000000', scopeKey: 'feishu:guest_1' }],
      reason: '自检验证不同隔离域 scopeKey 无法窥见主人运行中会话',
    });
    if (guestVisible.length !== 0) {
      errors.push(`[隔离域漏洞] 访客 scopeKey 不应看见默认域运行中会话，实际=${String(guestVisible.length)}`);
    }
    const firstUser = firstSess.messages.find((item) => item.role === 'user');
    if (firstUser === undefined || firstUser.text !== fragments.join('\n')) errors.push('[连发合并失败] 正文不匹配');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const secondPayload = { text: '新任务：取消刚才的慢任务', bot: 'demo-bot' };
    const secondRes = await fastify.inject({ method: 'POST', url: '/api/message/async', payload: secondPayload });
    const secondBody = recordUtils.toPlainObject(JSON.parse(secondRes.body));
    const secondId = recordUtils.readStringField({ record: secondBody, keys: ['sessionId'] });
    if (!/^\d{20}$/u.test(secondId) || secondId === state.firstId) errors.push(`[跨秒并发失败] ${secondId}`);
    const checkDone = () => {
      const s = 读取会话({ app: probe.app, sessionId: secondId });
      return s !== undefined && s.row.state === 'done';
    };
    const secondDone = await 等待条件({ timeoutMs: 3000, check: checkDone });
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!secondDone) errors.push('[跨秒并发失败] 第二个会话未在 3 秒内完成');
    if (!state.sawRunningSection) errors.push('[运行中感知失败] 新会话提示词未含前序运行中会话 ID');
    if (firstSess.row.state !== 'stopped') errors.push('[stopSession 失败] 非 stopped');
    if (firstSess.row.reply !== '已被同机器人的新会话停止') errors.push(`[停止原因被覆盖] reply=${firstSess.row.reply}`);
    const second = 读取会话({ app: probe.app, sessionId: secondId });
    if (second === undefined) { errors.push('[跨秒并发失败] 找不到第二个会话'); return; }
    const listRes = second.messages.find((msg) => msg.toolCallId === 'probe_list');
    if (listRes === undefined || !listRes.text.includes(state.firstId)) errors.push('[listRunningSessions 失败]');
    const selfRes = second.messages.find((msg) => msg.toolCallId === 'probe_self');
    if (selfRes === undefined || selfRes.isError !== true) errors.push('[stopSession 越权] 停自身应返回 error');
    const stopRes = second.messages.find((msg) => msg.toolCallId === 'probe_stop');
    if (stopRes === undefined || !stopRes.text.includes('已停止')) errors.push('[stopSession 失败]');
  } finally {
    const leftover = 读取会话({ app: probe.app, sessionId: state.firstId });
    if (leftover !== undefined && leftover.row.state === 'running') leftover.stop('自检收尾');
    await 释放探针应用(probe);
  }
}
