// @ts-check
/**
 * 积木 AI 稳定性与脱敏运行时自检探针（供 Check_App.ts 调用）：
 * 实测同毫秒 20 位编号单调递增、配置脱敏补全、超长会话恢复最新 500 条与 MAX(seq) 连续性、
 * 停机排干持久化队列、上游模型超时重试及步数上限与停机零挂死。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as botsProbes from './CheckBotsProbes.js';

/**
 * 构造探针用的最小 OpenAI 兼容回复或工具循环 JSON。
 * 建议英文：buildProbeModelPayload
 * @param {{ readonly content?: string, readonly withToolCall?: boolean }} input 回复正文或工具调用开关。
 * @returns {string} 序列化后的 OpenAI 兼容 JSON 响应。
 */
function 构造模型响应载荷(input) {
  if (input.withToolCall === true) {
    const call = { id: 'tc_loop', type: 'function', function: { name: 'noTool', arguments: '{}' } };
    return JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [call] } }] });
  }
  let text = '';
  if (input.content !== undefined) {
    text = input.content;
  }
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] });
}

/**
 * 写入指定条数消息并立即关停应用，验证停机卸载排干已入队持久化写入。
 * 建议英文：seedLongSessionAndClose
 * @param {{ readonly dataDir: string, readonly count: number }} input 数据目录与消息总条数。
 * @returns {Promise<string>} 创建并持久化的 20 位会话编号。
 */
async function 写入长会话并停机(input) {
  const app = await mainEntry.createApp({
    dataDir: input.dataDir, configYaml: '', logDir: '', consoleLog: false, enableLog: false,
  });
  try {
    const session = app.bus.CallFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ model: 'demo/m1', meta: { botId: 'demo-bot', channel: 'cli' } }],
      reason: '自检：批量写入 510 条消息并验证停机排干',
    });
    for (let idx = 1; idx <= input.count; idx += 1) {
      session.send(`长会话消息-${String(idx)}`);
    }
    return session.row.id;
  } finally {
    await app.close();
  }
}

/**
 * 在探针应用内创建会话、设置可选最大步数并运行一轮模型交互。
 * 建议英文：runProbeModelTurn
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly text: string,
 *   readonly maxSteps?: number,
 * }} input 应用句柄、用户消息与可选步数上限。
 * @returns {Promise<import('../src/types/Types.ts').SessionRow>} 运行完成后的会话状态行。
 */
async function 运行探针模型回合(input) {
  const session = botsProbes.创建会话({ app: input.app, botId: 'demo-bot', channel: 'cli' });
  session.row.model = 'fast/m1';
  if (input.maxSteps !== undefined) {
    session.写入扩展数据({ key: 'maxSteps', value: input.maxSteps });
  }
  session.send(input.text);
  return session.run();
}

/**
 * 检查超长会话重启恢复最新 500 条、MAX(seq) 连续性以及停机卸载排干队列。
 * 建议英文：checkLongHistoryRecoveryAndFlush
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查超长会话恢复与停机刷盘(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-p1-store-'));
  try {
    const sessionId = await 写入长会话并停机({ dataDir: tempDir, count: 510 });
    const app2 = await mainEntry.createApp({
      dataDir: tempDir, configYaml: '', logDir: '', consoleLog: false, enableLog: false,
    });
    try {
      const detail = await app2.bus.CallFn({
        from: 'check', plugin: 'sessionStore', fn: 'getSessionDetail',
        args: [{ sessionId }], reason: '自检：重启后读取最新 500 条消息上下文',
      });
      /** @type {readonly import('../src/types/Types.ts').SessionMessage[]} */
      let seedMessages = [];
      if (detail !== undefined) {
        seedMessages = detail.transcript;
      }
      if (seedMessages.length !== 500) {
        errors.push(`[恢复条数异常] 预期返回最新 500 条消息，实际：${String(seedMessages.length)}`);
      }
      if (seedMessages.length === 500) {
        const firstText = seedMessages[0].text;
        const lastText = seedMessages[499].text;
        if (firstText !== '长会话消息-11' || lastText !== '长会话消息-510') {
          errors.push(`[截取顺序异常] 预期首条=长会话消息-11、末条=长会话消息-510，实际=${firstText}..${lastText}`);
        }
      }

      const resumed = app2.bus.CallFn({
        from: 'check', plugin: 'sessions', fn: 'create',
        args: [{ id: sessionId, model: 'demo/m1', seed: { messages: seedMessages } }],
        reason: '自检：模拟重启恢复截取上下文后继续追加消息',
      });
      resumed.send('重启后追加-511');
      resumed.send('重启后追加-512');

      const afterMsgs = await app2.bus.CallFn({
        from: 'check', plugin: 'sessionStore', fn: 'getSessionMessages',
        args: [{ sessionId }], reason: '自检：核对重启追加消息后仍可读取到最新消息',
      });
      if (afterMsgs.length !== 500 || afterMsgs[499].text !== '重启后追加-512') {
        errors.push('[重启续写异常] getSessionMessages 未返回重启后追加的最新消息');
      }

      const seqRows = app2.bus.CallFn({
        from: 'check', plugin: 'store', fn: 'queryAll',
        args: [{ sql: 'SELECT seq FROM messages WHERE session_id = ? ORDER BY seq ASC', params: [sessionId] }],
        reason: '自检：核对全库 512 条消息 seq 严格连续无碰撞',
      });
      if (seqRows.length !== 512) {
        errors.push(`[落盘丢失] 预期全库 512 条消息，实际 ${String(seqRows.length)} 条`);
      }
      for (let idx = 0; idx < seqRows.length; idx += 1) {
        if (seqRows[idx].seq !== idx + 1) {
          errors.push(`[seq 冲突] 第 ${String(idx)} 行预期 seq=${String(idx + 1)}，实际=${String(seqRows[idx].seq)}`);
          break;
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
 * 检查模型超时重试、非瞬态错误快败、步数上限覆盖以及停机零挂死。
 * 建议英文：checkModelRetryAndStopShutdown
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查模型重试与步数停机(input) {
  const errors = input.errors;
  let mode = 'retry-503';
  let requestCount = 0;

  const server = http.createServer((req, res) => {
    requestCount += 1;
    if (mode === 'retry-503') {
      if (requestCount === 1) {
        res.writeHead(503, { 'retry-after': '0' }).end('busy');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(构造模型响应载荷({ content: '重试成功' }));
      return;
    }
    if (mode === 'fail-400') {
      res.writeHead(400).end('bad request');
      return;
    }
    if (mode === 'empty-choices') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [] }));
      return;
    }
    if (mode === 'missing-message') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{}] }));
      return;
    }
    if (mode === 'hang') {
      req.on('close', () => {
        if (!res.writableEnded) {
          res.end();
        }
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(构造模型响应载荷({ withToolCall: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));

  const addr = server.address();
  let port = 0;
  if (addr !== null && typeof addr !== 'string') {
    port = addr.port;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-p1-model-'));
  const baseUrl = `http://127.0.0.1:${String(port)}/v1`;
  const yamlText = [
    'providers:',
    `  fast:\n    api: openai-completions\n    base_url: ${baseUrl}\n    api_key: k\n    timeout_ms: 150`,
    '    models: [m1]',
    `  slow:\n    api: openai-completions\n    base_url: ${baseUrl}\n    api_key: k\n    timeout_ms: 10000`,
    '    models: [m1]',
    'bots:\n  - id: demo-bot\n    name: 自检助手\n    model: fast/m1\n    workspace: default',
  ].join('\n');

  try {
    const app1 = await mainEntry.createApp({
      dataDir: tempDir, configYaml: yamlText, logDir: '', consoleLog: false, enableLog: false,
    });
    try {
      const rRetry = await 运行探针模型回合({ app: app1, text: '测试 503 重试' });
      if (rRetry.state !== 'done' || rRetry.reply !== '重试成功' || requestCount !== 2) {
        errors.push(`[503 重试失败] state=${rRetry.state} reply=${rRetry.reply} count=${String(requestCount)}`);
      }
      mode = 'fail-400';
      requestCount = 0;
      const r400 = await 运行探针模型回合({ app: app1, text: '测试 400 快败' });
      if (r400.state !== 'failed' || requestCount !== 1) {
        errors.push(`[400 快败失效] state=${r400.state} count=${String(requestCount)}`);
      }
      mode = 'empty-choices';
      const rEmptyChoices = await 运行探针模型回合({ app: app1, text: '测试 HTTP 200 空 choices' });
      if (rEmptyChoices.state !== 'failed' || !rEmptyChoices.reply.includes('choices')) {
        errors.push(`[200 空 choices 未失败] state=${rEmptyChoices.state} reply=${rEmptyChoices.reply}`);
      }
      mode = 'missing-message';
      const rMissingMessage = await 运行探针模型回合({ app: app1, text: '测试 HTTP 200 缺 message' });
      if (rMissingMessage.state !== 'failed' || !rMissingMessage.reply.includes('choice.message')) {
        errors.push(`[200 缺 message 未失败] state=${rMissingMessage.state} reply=${rMissingMessage.reply}`);
      }
      mode = 'hang';
      const rTimeout = await 运行探针模型回合({ app: app1, text: '测试超时' });
      if (rTimeout.state !== 'failed' || !rTimeout.reply.includes('超时')) {
        errors.push(`[请求超时失效] state=${rTimeout.state} reply=${rTimeout.reply}`);
      }
      mode = 'tool-loop';
      const rMax = await 运行探针模型回合({ app: app1, text: '测试最大步数', maxSteps: 2 });
      if (rMax.state !== 'stopped' || rMax.steps !== 2) {
        errors.push(`[步数上限失效] 预期 state=stopped steps=2，实际 ${rMax.state}/${String(rMax.steps)}`);
      }
    } finally {
      await app1.close();
    }

    mode = 'hang';
    const app2 = await mainEntry.createApp({
      dataDir: tempDir, configYaml: yamlText, logDir: '', consoleLog: false, enableLog: false,
      webApi: { enabled: true, port: 0, autoListen: false },
    });
    const sSlow = botsProbes.创建会话({ app: app2, botId: 'demo-bot', channel: 'cli' });
    sSlow.row.model = 'slow/m1';
    sSlow.send('测试停机零挂死');
    const runPromise = sSlow.run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const closeStart = Date.now();
    await app2.close();
    const closeElapsed = Date.now() - closeStart;
    await runPromise;
    if (closeElapsed > 2000 || sSlow.row.state !== 'stopped') {
      errors.push(`[停机挂死] closeElapsed=${String(closeElapsed)}ms state=${sSlow.row.state}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
