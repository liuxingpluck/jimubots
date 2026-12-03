// @ts-check
/**
 * 积木 AI 飞书渠道运行时可靠性离线探针（严禁联网）：
 * 1. 验证真实 @larksuiteoapi/node-sdk WSClient 构造契约与 getConnectionStatus；
 * 2. 验证并发 startEntry / stopAll 代际锁防僵尸连接与入站 .catch() 兜底；
 * 3. 验证保活看门狗观测假在线状态并触发重连恢复；
 * 4. 验证空名单启动告警、前置异常释放去重键与单插件 8 路并发入站限流闸门。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainMod from '../Main.js';
import * as feishuRuntime from '../plugins/ch_feishu/ClientRuntime.js';
import * as feishuEntry from '../plugins/ch_feishu/Index.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as feishuSecurityProbes from './CheckFeishuSecurityProbes.js';
import * as recordUtils from './RecordUtils.js';

const OWNER_OID = 'ou_boss_sec';
const GUEST_OID = 'ou_guest_sec';
const SECRET_VAL = 'sec_feishu_runtime_probe_888';
const VALID_FORMAT_APP_ID = 'cli_a1234567890abcdef';
const CONCURRENT_BURST_TOTAL = 12;

/**
 * 构造可控制的离线运行时 SDK 桩状态（用于代际锁与看门狗探针）。
 * @returns {{
 *   readonly state: {
 *     holdWsCreate: boolean, releaseWsCreate: () => void, sdkConnState: string,
 *     recoverOnWs: boolean, inboundCalls: number, shouldThrowInbound: boolean, pollCount: number,
 *     wsRecords: Array<{ closed: boolean, readyCb: unknown, inboundCb: unknown }>,
 *   },
 *   readonly sdkFactory: import('../plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory,
 * }} 状态与工厂。
 */
function createRuntimeWatchdogStub() {
  const state = {
    holdWsCreate: false,
    releaseWsCreate: /** @type {() => void} */ (() => {}),
    sdkConnState: 'connected',
    recoverOnWs: false,
    inboundCalls: 0,
    shouldThrowInbound: false,
    pollCount: 0,
    wsRecords: /** @type {Array<{ closed: boolean, readyCb: unknown, inboundCb: unknown }>} */ ([]),
  };
  /** @type {import('../plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory} */
  const sdkFactory = {
    async createClient() {
      return /** @type {import('@larksuiteoapi/node-sdk').Client} */ (/** @type {unknown} */ ({
        request: async () => ({ bot: { open_id: 'ou_bot_probed' } }),
      }));
    },
    async createDispatcher() {
      return {
        register(h) {
          const latest = state.wsRecords[state.wsRecords.length - 1];
          if (latest !== undefined) latest.inboundCb = h['im.message.receive_v1'];
        },
      };
    },
    async createWsClient(opts) {
      state.pollCount += 1;
      if (state.recoverOnWs) state.sdkConnState = 'connected';
      const rec = { closed: false, readyCb: opts.onReady, inboundCb: /** @type {unknown} */ (undefined) };
      state.wsRecords.push(rec);
      if (state.holdWsCreate) {
        await new Promise((resolve) => { state.releaseWsCreate = () => { resolve(undefined); }; });
      }
      return {
        async start() { /* 模拟异步就绪，测试直接 probeBotOpenId 与 getConnectionStatus */ },
        close() { rec.closed = true; },
        getConnectionStatus() { return { state: state.sdkConnState }; },
      };
    },
  };
  return { state, sdkFactory };
}

/**
 * 构造可控制附件并发门闩的离线端到端 SDK 桩。
 * @returns {{
 *   readonly hook: {
 *     inboundFn: ((d: unknown) => unknown) | undefined, holdMedia: boolean,
 *     activeMedia: number, maxMedia: number, mediaWaiters: Array<() => void>, deletedRx: string[],
 *   },
 *   readonly sdkFactory: import('../plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory,
 * }} 桩状态与工厂。
 */
function createGateProbeStub() {
  const pngBuf = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const hook = {
    inboundFn: /** @type {((d: unknown) => unknown) | undefined} */ (undefined),
    holdMedia: false,
    activeMedia: 0,
    maxMedia: 0,
    mediaWaiters: /** @type {Array<() => void>} */ ([]),
    deletedRx: /** @type {string[]} */ ([]),
  };
  /** @type {import('../plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory} */
  const sdkFactory = {
    async createClient() {
      return /** @type {import('@larksuiteoapi/node-sdk').Client} */ (/** @type {unknown} */ ({
        request: async () => ({ bot: { open_id: 'ou_bot_g' } }),
        im: {
          v1: {
            message: {
              get: async () => ({ data: { items: [] } }),
              reply: async () => ({ code: 0, data: { message_id: 'om_r' } }),
              create: async () => ({ code: 0, data: { message_id: 'om_c' } }),
            },
            messageResource: {
              get: async () => {
                hook.activeMedia += 1;
                if (hook.activeMedia > hook.maxMedia) hook.maxMedia = hook.activeMedia;
                if (hook.holdMedia) {
                  await new Promise((resolve) => { hook.mediaWaiters.push(() => { resolve(undefined); }); });
                }
                hook.activeMedia -= 1;
                return { headers: { 'content-type': 'image/png' }, data: pngBuf };
              },
            },
            messageReaction: {
              create: async (/** @type {Record<string, unknown>} */ req) => {
                const p = recordUtils.toPlainObject(req.path);
                return { data: { reaction_id: `rx_${String(p.message_id)}` } };
              },
              delete: async (/** @type {Record<string, unknown>} */ req) => {
                hook.deletedRx.push(String(recordUtils.toPlainObject(req.path).reaction_id));
              },
            },
          },
        },
      }));
    },
    async createDispatcher() { return { register(h) { hook.inboundFn = h['im.message.receive_v1']; } }; },
    async createWsClient(opts) {
      return {
        async start() {
          const onReady = opts.onReady;
          if (typeof onReady === 'function') Reflect.apply(onReady, undefined, []);
        },
        close() { /* 离线释放 */ },
      };
    },
  };
  return { hook, sdkFactory };
}

/**
 * 校验代际锁防僵尸连接、入站异常 .catch 兜底、真实 SDK 契约与保活看门狗自动重连。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查代际锁与真实Sdk看门狗(input) {
  const errors = input.errors;
  const lark = await import('@larksuiteoapi/node-sdk');
  const appCfg = {
    enabled: true, appId: VALID_FORMAT_APP_ID, appSecret: SECRET_VAL,
    botId: 'demo-bot', allowedOpenIds: [GUEST_OID], allowAllUsers: false,
  };
  const wsOpts = feishuRuntime.buildWsClientOptions({
    app: appCfg, pingTimeoutSec: 15,
    logger: feishuRuntime.createSafeSdkLogger({ getSecrets: () => [SECRET_VAL] }),
    onReady: () => undefined, onReconnecting: () => undefined, onReconnected: () => undefined, onError: () => undefined,
  });
  const realWs = new lark.WSClient(
    /** @type {ConstructorParameters<typeof lark.WSClient>[0]} */ (/** @type {unknown} */ (wsOpts)),
  );
  try {
    const connStatus = realWs.getConnectionStatus();
    if (connStatus.state !== 'idle') errors.push(`[真实 SDK WSClient 状态异常] ${String(connStatus.state)}`);
  } finally {
    realWs.close({ force: true });
  }

  const stub = createRuntimeWatchdogStub();
  const state = stub.state;
  const cfg = {
    enabled: true, ownerOpenIds: [OWNER_OID], allowAllUsers: false,
    pingTimeoutSec: 10, livenessCheckSec: 30, staleEventSec: 5, apps: [appCfg],
  };
  const runtime = new feishuRuntime.FeishuClientRuntime({
    feishuConfig: cfg, sdkFactory: stub.sdkFactory,
    onInboundEvent: async () => {
      if (state.shouldThrowInbound) throw new Error(`inbound boom ${SECRET_VAL}`);
      state.inboundCalls += 1;
    },
  });

  const entry = runtime.resolveEntry({ appId: VALID_FORMAT_APP_ID });
  if (entry === undefined) {
    errors.push('[runtime.resolveEntry 未找到应用条目]');
    return;
  }

  state.holdWsCreate = true;
  const pStart1 = runtime.startEntry({ entry });
  await new Promise((r) => setTimeout(r, 15));
  const releaseFirst = state.releaseWsCreate;
  state.holdWsCreate = false;
  const pStart2 = runtime.startEntry({ entry });
  releaseFirst();
  await Promise.all([pStart1, pStart2]);

  if (state.wsRecords.length !== 2 || !state.wsRecords[0].closed || state.wsRecords[1].closed) {
    errors.push(`[并发 startEntry 未关闭旧 WSClient] total=${String(state.wsRecords.length)}`);
  }
  if (entry.botOpenId !== 'ou_bot_probed') {
    errors.push(`[startEntry 未直接探测 botOpenId] got=${entry.botOpenId}`);
  }
  const staleReady = state.wsRecords[0].readyCb;
  if (typeof staleReady === 'function') Reflect.apply(staleReady, undefined, []);
  const activeInbound = state.wsRecords[1].inboundCb;
  state.shouldThrowInbound = true;
  if (typeof activeInbound === 'function') Reflect.apply(activeInbound, undefined, [{}]);
  await new Promise((r) => setTimeout(r, 20));
  state.shouldThrowInbound = false;
  if (entry.lastError.includes(SECRET_VAL) || state.inboundCalls !== 0) {
    errors.push('[入站异常兜底或密钥脱敏失效]');
  }

  state.sdkConnState = 'failed';
  const snapFailed = runtime.getStatus();
  if (snapFailed.apps[0].connected !== false || snapFailed.apps[0].sdkState !== 'failed') {
    errors.push('[getStatus 未同步真实 SDK 断联状态]');
  }
  state.pollCount = 0;
  state.recoverOnWs = true;
  const recovered = await runtime.runLivenessCheck({ nowMs: Date.now() });
  if (recovered.length !== 1 || state.pollCount !== 1 || !runtime.getStatus().apps[0].connected) {
    errors.push('[保活看门狗未能在 failed 状态触发 reconnect 恢复]');
  }
  const staleRec = await runtime.runLivenessCheck({ nowMs: Date.now() + 10_000 });
  if (staleRec.length !== 1 || state.pollCount !== 2) {
    errors.push('[保活看门狗未在静默超时触发重连]');
  }

  state.recoverOnWs = false;
  state.holdWsCreate = true;
  const pSlowStop = runtime.startEntry({ entry });
  await new Promise((r) => setTimeout(r, 15));
  const releaseSlow = state.releaseWsCreate;
  const stopPromise = runtime.stopAll();
  releaseSlow();
  await Promise.all([pSlowStop, stopPromise]);
  if (entry.wsClient !== undefined || !state.wsRecords[state.wsRecords.length - 1].closed) {
    errors.push('[stopAll 未等待在途 startEntry 并关闭新连接]');
  }
}

/**
 * 校验空名单告警与全拒绝、前置失败释放去重键及单插件 8 路并发入站限流闸门。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查前置释放并发闸门与空名单(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-feishu-gate-'));
  const yamlBase = [
    'bots:',
    '  - id: no-model-bot',
    '    name: 无模型助手',
    '    workspace: default',
    '  - id: demo-bot',
    '    name: 飞书助手',
    '    model: demo/m1',
    '    workspace: default',
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: k',
    '    models: [m1]',
    'channels:',
    '  feishu:',
    '    enabled: true',
    `    owner_open_ids: [${OWNER_OID}]`,
    '    apps:',
    `      - app_id: ${VALID_FORMAT_APP_ID}`,
    `        app_secret: ${SECRET_VAL}`,
    '        bot_id: no-model-bot',
  ].join('\n');

  const stubEmpty = createGateProbeStub();
  const hookEmpty = stubEmpty.hook;

  // 1. 测试空名单（owner_open_ids 与 allowed_open_ids 均为空）启动告警且入站全拒绝。
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-feishu-emptywl-'));
  const yamlEmptyWl = yamlBase
    .replace(`    owner_open_ids: [${OWNER_OID}]\n`, '    owner_open_ids: []\n')
    .replace('bot_id: no-model-bot', 'bot_id: demo-bot');
  const warnLines = /** @type {string[]} */ ([]);
  const origWarn = console.warn;
  console.warn = (...args) => { warnLines.push(args.map((a) => String(a)).join(' ')); };
  try {
    const appEmpty = await mainMod.createApp({
      dataDir: emptyDir, configYaml: yamlEmptyWl, logDir: '', consoleLog: false,
      feishu: { autoConnect: true, sdkFactory: stubEmpty.sdkFactory },
    });
    try {
      await botsProbes.等待条件({ timeoutMs: 2000, check: () => hookEmpty.inboundFn !== undefined });
      const emitEmpty = hookEmpty.inboundFn;
      if (emitEmpty !== undefined) {
        emitEmpty(feishuSecurityProbes.makeSecurityInboundEvent({
          messageId: 'om_empty_wl', chatId: 'oc_e1', chatType: 'p2p',
          senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"空名单试探"}',
        }));
      }
      await new Promise((r) => setTimeout(r, 40));
      const sessions = appEmpty.bus.callFn({
        from: 'check', plugin: 'sessions', fn: 'list', args: [], reason: '核验空名单未建会话',
      });
      const hasStartupWarn = warnLines.some((l) => l.includes('安全警告') && l.includes('allow_all_users'));
      const hasRejectWarn = warnLines.some((l) => l.includes('拒绝入站消息') && l.includes('allow_all_users'));
      if (!hasStartupWarn || !hasRejectWarn || sessions.length !== 0) {
        errors.push(`[空名单全拒或警告日志缺失] startup=${String(hasStartupWarn)} reject=${String(hasRejectWarn)}`);
      }
    } finally {
      await appEmpty.close();
    }
  } finally {
    console.warn = origWarn;
    fs.rmSync(emptyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  // 2. 测试前置失败释放去重键与 Typing 安全清理。
  const stubPreFail = createGateProbeStub();
  const hookPreFail = stubPreFail.hook;
  const appPreFail = await mainMod.createApp({
    dataDir: tempDir, configYaml: yamlBase, logDir: '', consoleLog: false,
    feishu: { autoConnect: true, sdkFactory: stubPreFail.sdkFactory },
  });
  try {
    const ready = await botsProbes.等待条件({ timeoutMs: 2000, check: () => hookPreFail.inboundFn !== undefined });
    const emitPreFail = hookPreFail.inboundFn;
    if (!ready || emitPreFail === undefined) throw new Error('inboundFn missing');
    emitPreFail(feishuSecurityProbes.makeSecurityInboundEvent({
      messageId: 'om_prefail_1', chatId: 'oc_p2p', chatType: 'p2p',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"触发前置异常"}',
    }));
    const rxCleaned = await botsProbes.等待条件({
      timeoutMs: 2000, check: () => hookPreFail.deletedRx.includes('rx_om_prefail_1'),
    });
    const leftRows = appPreFail.bus.callFn({
      from: 'check', plugin: 'store', fn: 'queryAll',
      args: [{ sql: 'SELECT message_id FROM feishu_dedupe WHERE message_id = ?;', params: ['om_prefail_1'] }],
      reason: '验证前置异常释放去重键',
    });
    if (!rxCleaned || leftRows.length !== 0) {
      errors.push(`[前置异常未释放去重键或未清 Typing] rows=${String(leftRows.length)} rx=${String(rxCleaned)}`);
    }
  } finally {
    await appPreFail.close();
  }

  // 3. 测试单插件 8 路并发入站限流闸门。
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-feishu-8gate-'));
  const stubGate = createGateProbeStub();
  const hookGate = stubGate.hook;
  hookGate.holdMedia = true;
  const yamlOk = yamlBase.replace('bot_id: no-model-bot', 'bot_id: demo-bot');
  const appGate = await mainMod.createApp({
    dataDir: gateDir, configYaml: yamlOk, logDir: '', consoleLog: false,
    feishu: { autoConnect: true, sdkFactory: stubGate.sdkFactory },
  });
  try {
    appGate.bus.on({
      module: 'check-probe', event: 'session/before-model', handlerName: 'answerGate',
      reason: '离线响应并发闸门消息',
      handler: (req) => { req.answer = { text: 'ok', toolCalls: [] }; },
    });
    const readyGate = await botsProbes.等待条件({ timeoutMs: 2000, check: () => hookGate.inboundFn !== undefined });
    const emitGate = hookGate.inboundFn;
    if (!readyGate || emitGate === undefined) throw new Error('gate inboundFn missing');
    for (let i = 1; i <= CONCURRENT_BURST_TOTAL; i += 1) {
      emitGate(feishuSecurityProbes.makeSecurityInboundEvent({
        messageId: `om_gate_${String(i)}`, chatId: `oc_g_${String(i)}`, chatType: 'p2p',
        senderOpenId: OWNER_OID, messageType: 'image', content: '{"image_key":"ik_gate"}',
      }));
    }
    const reachedLimit = await botsProbes.等待条件({
      timeoutMs: 2000, check: () => hookGate.mediaWaiters.length === feishuEntry.MAX_CONCURRENT_INBOUND,
    });
    await new Promise((r) => setTimeout(r, 40));
    if (!reachedLimit || hookGate.maxMedia !== feishuEntry.MAX_CONCURRENT_INBOUND) {
      errors.push(`[并发入站闸门未生效] maxMedia=${String(hookGate.maxMedia)}`);
    }
    while (hookGate.mediaWaiters.length > 0 || hookGate.deletedRx.length < CONCURRENT_BURST_TOTAL) {
      const w = hookGate.mediaWaiters.shift();
      if (w !== undefined) w();
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally {
    while (hookGate.mediaWaiters.length > 0) {
      const w = hookGate.mediaWaiters.shift();
      if (w !== undefined) w();
    }
    await appGate.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(gateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 执行全部飞书运行时可靠性加固离线探针断言。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
export async function 检查飞书运行时加固探针(input) {
  await 检查代际锁与真实Sdk看门狗({ errors: input.errors });
  await 检查前置释放并发闸门与空名单({ errors: input.errors });
}
