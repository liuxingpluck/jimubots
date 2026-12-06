// @ts-check
/**
 * 积木 AI 飞书渠道全链路离线自检探针（严禁联网，归属 Check_App.ts 运行时门禁）：
 * 1. 验证 config.yaml channels.feishu 解析、旧字段丢弃与 app_secret 零泄漏脱敏；
 * 2. 验证 MessageParser 全类型解析、@剥离、白名单、scopeKey 隔离与 DedupeStore SQLite 原子去重；
 * 3. 验证 wsConfig.pingTimeout >= 1、ch_feishu -> bots.receiveMessage 合并尾条回复、Typing 加删、
 *    媒体落盘、引用消息拉取、3500 字分片回退与 GET /api/feishu/status + POST /api/feishu/reconnect。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as httpAuth from '../src/plugins/ch_web_api/HttpAuth.js';
import * as feishuConfig from '../src/plugins/ch_feishu/Config.js';
import * as feishuDedupe from '../src/plugins/ch_feishu/DedupeStore.js';
import * as feishuMedia from '../src/plugins/ch_feishu/Media.js';
import * as feishuParser from '../src/plugins/ch_feishu/MessageParser.js';
import * as feishuRuntime from '../src/plugins/ch_feishu/ClientRuntime.js';
import * as configParser from '../src/utils/ConfigParser.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as feishuRuntimeProbes from './CheckFeishuRuntimeProbes.js';
import * as feishuSecurityProbes from './CheckFeishuSecurityProbes.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

const PROBE_SECRET = 'sec_feishu_offline_probe_token_xyz';
const PROBE_APP_ID = 'cli_a99999probe';
const OWNER_OID = 'ou_boss_001';
const GUEST_OID = 'ou_guest_002';

/** @typedef {{
 *   pingTimeouts: number[], replies: Array<Record<string, unknown>>, creates: Array<Record<string, unknown>>,
 *   reactionsAdded: string[], reactionsDeleted: string[], inboundHandler: ((d: unknown) => unknown) | undefined,
 *   failNextReply: boolean, failNextMedia: boolean, oversizeMedia: boolean,
 * }} OfflineSdkState */

/**
 * 构造测试入站飞书事件载荷。
 * @param {{
 *   readonly messageId: string, readonly chatId: string, readonly chatType: string,
 *   readonly senderOpenId: string, readonly messageType: string, readonly content: string,
 *   readonly senderType?: string, readonly parentId?: string, readonly mentions?: unknown[],
 * }} input 参数。
 */
function makeMsgEvent(input) {
  let sType = 'user';
  if (typeof input.senderType === 'string') sType = input.senderType;
  return {
    sender: { sender_type: sType, sender_id: { open_id: input.senderOpenId } },
    message: {
      message_id: input.messageId, chat_id: input.chatId, chat_type: input.chatType,
      message_type: input.messageType, parent_id: input.parentId || '',
      content: input.content, mentions: input.mentions || [],
    },
  };
}

/** 构造包含 channels.feishu 的测试 YAML。 @returns {string} */
function buildProbeYaml() {
  return [
    'providers:\n  demo:\n    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1\n    api_key: k\n    models: [m1]',
    'bots:\n  - id: demo-bot\n    name: 飞书助手\n    model: demo/m1\n    workspace: default',
    'channels:\n  feishu:\n    enabled: true\n    ping_timeout_sec: 12\n    legacy_unused_param: drop_me',
    `    owner_open_ids: [${OWNER_OID}]\n    apps:\n      - app_id: ${PROBE_APP_ID}`,
    `        app_secret: ${PROBE_SECRET}\n        bot_id: demo-bot\n        allowed_open_ids: [${GUEST_OID}]`,
  ].join('\n');
}

/** 校验配置解析、wsConfig.pingTimeout 钳位与零密钥脱敏。 @param {{ readonly errors: string[] }} input */
function 检查配置解析与脱敏(input) {
  const errors = input.errors;
  const parsedSnap = configParser.parseConfigYaml(buildProbeYaml());
  const fCfg = feishuConfig.parseFeishuConfig({ config: parsedSnap });
  const badOwner = fCfg.ownerOpenIds[0] !== OWNER_OID;
  if (!fCfg.enabled || fCfg.pingTimeoutSec !== 12 || fCfg.apps.length !== 1 || badOwner) {
    errors.push(`[feishu 配置解析失败] ${JSON.stringify(fCfg)}`);
  }
  const app0 = fCfg.apps[0];
  if (app0 === undefined || !app0.enabled || app0.botId !== 'demo-bot' || 'legacy_unused_param' in fCfg) {
    errors.push('[feishu 应用字段或废参数清理失败]');
  }
  const maskedCfg = JSON.stringify(feishuConfig.maskFeishuConfig({ feishuConfig: fCfg }));
  const maskedRaw = JSON.stringify(httpAuth.脱敏配置对象({ value: parsedSnap.raw }));
  if (maskedCfg.includes(PROBE_SECRET) || maskedRaw.includes(PROBE_SECRET) || !maskedCfg.includes('cli_a9****')) {
    errors.push('[feishu 配置脱敏泄漏明文 secret 或未截断 appId]');
  }
  const fakeApp = {
    enabled: true, appId: PROBE_APP_ID, appSecret: PROBE_SECRET, botId: 'demo-bot', allowedOpenIds: [],
  };
  const safeLogger = feishuRuntime.createSafeSdkLogger({ getSecrets: () => [PROBE_SECRET] });
  const wsDef = feishuRuntime.buildWsClientOptions({
    app: fakeApp, pingTimeoutSec: 0, logger: safeLogger,
    onReady: () => undefined, onReconnecting: () => undefined, onReconnected: () => undefined, onError: () => undefined,
  });
  if (wsDef.wsConfig.pingTimeout < 1) errors.push(`[pingTimeout 钳位失败] got=${String(wsDef.wsConfig.pingTimeout)}`);
}

/** 校验 MessageParser 正文解析、@剥离、白名单、scopeKey 隔离与去重。 @param {{ readonly errors: string[] }} input */
async function 检查解析与去重(input) {
  const errors = input.errors;
  const appCfg = {
    enabled: true, appId: PROBE_APP_ID, appSecret: PROBE_SECRET, botId: 'demo-bot', allowedOpenIds: [GUEST_OID],
  };
  const postPayload = JSON.stringify({
    zh_cn: {
      title: '标题',
      content: [[
        { tag: 'at', user_id: 'ou_bot', user_name: '飞书助手' },
        { tag: 'text', text: ' 你好' },
        { tag: 'img', image_key: 'img_1' },
      ]],
      files: [{ file_key: 'fk_1', file_name: '报表.pdf' }],
    },
  });
  const postRes = feishuParser.parseInboundEvent({
    appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot', botName: '飞书助手',
    event: makeMsgEvent({
      messageId: 'm1', chatId: 'oc_g1', chatType: 'group',
      senderOpenId: OWNER_OID, messageType: 'post', content: postPayload,
    }),
  });
  const badOwnerGroup = postRes.scopeKey !== 'feishu:group:oc_g1';
  if (!postRes.accepted || !postRes.isOwner || badOwnerGroup || postRes.mediaRefs.length !== 2) {
    errors.push(`[feishu post/owner 解析失败] ${JSON.stringify(postRes)}`);
  }
  const guestText = feishuParser.parseInboundEvent({
    appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot', botName: '飞书助手',
    event: makeMsgEvent({
      messageId: 'm2', chatId: 'oc_g1', chatType: 'group', senderOpenId: GUEST_OID, messageType: 'text',
      content: JSON.stringify({ text: '<at user_id="ou_bot">@飞书助手</at> @_user_1 请帮忙' }),
      mentions: [{ key: '@_user_1', name: '张三', id: { open_id: 'ou_other' } }],
    }),
  });
  if (!guestText.accepted || guestText.scopeKey !== 'feishu:group:oc_g1' || !guestText.text.includes('@张三')) {
    errors.push(`[feishu 群聊@/访客隔离失败] ${JSON.stringify(guestText)}`);
  }
  const denied = feishuParser.parseInboundEvent({
    appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeMsgEvent({
      messageId: 'm3', chatId: 'oc_1', chatType: 'p2p',
      senderOpenId: 'ou_stranger', messageType: 'text', content: '{"text":"hi"}',
    }),
  });
  const selfLoop = feishuParser.parseInboundEvent({
    appConfig: appCfg, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeMsgEvent({
      messageId: 'm4', chatId: 'oc_1', chatType: 'p2p', senderType: 'app',
      senderOpenId: 'ou_bot', messageType: 'text', content: '{"text":"hi"}',
    }),
  });
  if (denied.accepted || denied.reason !== 'not_allowed' || selfLoop.accepted || selfLoop.reason !== 'self_or_bot') {
    errors.push('[feishu 白名单拒绝或自回环过滤失败]');
  }
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-feishu-dedupe-', withWeb: false });
  try {
    const dedupe = new feishuDedupe.FeishuDedupeStore({ bus: probe.app.bus });
    const cols = probe.app.bus.CallFn({
      from: 'check', plugin: 'store', fn: 'queryAll',
      args: [{ sql: 'PRAGMA table_info(feishu_dedupe);' }], reason: '校验 feishu_dedupe 表结构',
    });
    if (!cols.some((c) => c.name === 'ext_json')) errors.push('[feishu_dedupe 缺少 ext_json 列]');
    const now = Date.now();
    const first = dedupe.tryClaim({ messageId: 'om_dup_1', appId: PROBE_APP_ID, chatId: 'oc_1', nowMs: now });
    const second = dedupe.tryClaim({ messageId: 'om_dup_1', appId: PROBE_APP_ID, chatId: 'oc_1', nowMs: now });
    const staleAt = now - 10 * 24 * 60 * 60 * 1000;
    dedupe.tryClaim({ messageId: 'om_old_1', appId: PROBE_APP_ID, chatId: 'oc_1', nowMs: staleAt });
    const cleaned = dedupe.cleanupExpired({ nowMs: now });
    if (!first || second || cleaned !== 1) errors.push('[feishu 去重或清理失败]');
    dedupe.stop();
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 创建离线内存 SDK 工厂记录入出站与表情回调。
 * @returns {{
 *   readonly state: OfflineSdkState,
 *   readonly sdkFactory: import('../src/plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory,
 * }} 工厂与状态对象。
 */
function createOfflineSdkState() {
  /** @type {OfflineSdkState} */
  const state = {
    pingTimeouts: [], replies: [], creates: [], reactionsAdded: [], reactionsDeleted: [],
    inboundHandler: undefined, failNextReply: false, failNextMedia: false, oversizeMedia: false,
  };
  const pngBuf = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  /** @param {unknown} obj @param {string} key @returns {string} */
  const pathField = (obj, key) => recordUtils.readStringField({ record: recordUtils.toPlainObject(obj), keys: [key] });
  const clientStub = {
    request: async () => ({ bot: { open_id: 'ou_bot' } }),
    im: {
      v1: {
        message: {
          get: async (/** @type {Record<string, unknown>} */ req) => {
            if (pathField(req.path, 'message_id') === 'om_parent_ok') {
              return {
                data: { items: [{ chat_id: 'oc_p2p', msg_type: 'text', body: { content: '{"text":"引用原话"}' } }] },
              };
            }
            throw new Error('parent not found');
          },
          reply: async (/** @type {Record<string, unknown>} */ req) => {
            if (state.failNextReply) { state.failNextReply = false; throw new Error('reply api fallback'); }
            state.replies.push(req);
            return { code: 0, data: { message_id: `om_rep_${String(state.replies.length)}` } };
          },
          create: async (/** @type {Record<string, unknown>} */ req) => {
            state.creates.push(req);
            return { code: 0, data: { message_id: `om_cre_${String(state.creates.length)}` } };
          },
        },
        messageResource: {
          get: async () => {
            if (state.failNextMedia) {
              state.failNextMedia = false;
              throw new Error(`download failed ${PROBE_SECRET}`);
            }
            if (state.oversizeMedia) {
              state.oversizeMedia = false;
              return { headers: { 'content-length': String(feishuMedia.MAX_MEDIA_BYTES + 100) }, data: pngBuf };
            }
            return { headers: { 'content-type': 'image/png' }, data: pngBuf };
          },
        },
        messageReaction: {
          create: async (/** @type {Record<string, unknown>} */ req) => {
            const rid = `rx_${pathField(req.path, 'message_id')}`;
            state.reactionsAdded.push(rid);
            return { data: { reaction_id: rid } };
          },
          delete: async (/** @type {Record<string, unknown>} */ req) => {
            state.reactionsDeleted.push(pathField(req.path, 'reaction_id'));
          },
        },
      },
    },
  };
  /** @type {import('../src/plugins/ch_feishu/ClientRuntime.js').FeishuSdkFactory} */
  const sdkFactory = {
    async createClient() {
      return /** @type {import('@larksuiteoapi/node-sdk').Client} */ (/** @type {unknown} */ (clientStub));
    },
    async createDispatcher() { return { register(h) { state.inboundHandler = h['im.message.receive_v1']; } }; },
    async createWsClient(opts) {
      const wsCfg = recordUtils.toPlainObject(opts.wsConfig);
      if (typeof wsCfg.pingTimeout === 'number') state.pingTimeouts.push(wsCfg.pingTimeout);
      return {
        async start() {
          const onReady = opts.onReady;
          if (typeof onReady === 'function') {
            Reflect.apply(onReady, undefined, []);
          }
        },
        close() { /* 离线释放 */ },
      };
    },
  };
  return { state, sdkFactory };
}

/**
 * 校验未挂载退化接口、全链路收发合并、Typing、媒体落盘、分片回退与零密钥泄漏。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集与 Fastify 解析器。
 */
async function 检查端到端与Web路由(input) {
  const errors = input.errors;
  const unmounted = await botsProbes.创建探针应用({ prefix: 'jimu-feishu-off-', withWeb: true });
  try {
    const fastify = input.getFastify(unmounted.app.ctx);
    const res = await fastify.inject({
      method: 'GET', url: '/api/feishu/status', headers: { host: '127.0.0.1:30086' },
    });
    const body = recordUtils.toPlainObject(JSON.parse(res.body));
    if (res.statusCode !== 200 || body.enabled !== false || !Array.isArray(body.apps) || body.apps.length !== 0) {
      errors.push(`[未挂载 GET /api/feishu/status 异常] ${res.body}`);
    }
  } finally {
    await botsProbes.释放探针应用(unmounted);
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-feishu-e2e-'));
  const offline = createOfflineSdkState();
  const state = offline.state;
  const app = await mainEntry.createApp({
    dataDir: tempDir, configYaml: buildProbeYaml(), logDir: '', consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
    feishu: { autoConnect: true, sdkFactory: offline.sdkFactory },
  });
  const capturedPrompts = /** @type {string[]} */ ([]);
  try {
    const ready = await botsProbes.等待条件({ timeoutMs: 2000, check: () => state.inboundHandler !== undefined });
    if (!ready || state.pingTimeouts[0] !== 12) errors.push('[ch_feishu 启动或 pingTimeout 异常]');
    app.bus.On({
      module: 'check-probe', event: 'session/before-model', handlerName: 'answerFeishuE2E',
      reason: '离线回答飞书端到端测试消息',
      handler: (req) => {
        const last = req.messages[req.messages.length - 1];
        let prompt = '';
        if (last !== undefined) prompt = last.text;
        capturedPrompts.push(prompt);
        if (prompt.includes('长文本触发')) { req.answer = { text: `${'长'.repeat(3550)}\n尾段`, toolCalls: [] }; return; }
        req.answer = { text: `已收到:${prompt}`, toolCalls: [] };
      },
    });
    const emit = state.inboundHandler;
    if (emit === undefined) throw new Error('inboundHandler missing');
    emit(makeMsgEvent({
      messageId: 'om_b1', chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: OWNER_OID,
      messageType: 'image', parentId: 'om_parent_ok', content: '{"image_key":"ik_1"}',
    }));
    emit(makeMsgEvent({
      messageId: 'om_b1', chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: OWNER_OID,
      messageType: 'image', content: '{"image_key":"ik_1"}',
    }));
    emit(makeMsgEvent({
      messageId: 'om_b2', chatId: 'oc_p2p', chatType: 'p2p', senderOpenId: OWNER_OID,
      messageType: 'text', content: '{"text":"看图"}',
    }));
    const mergedDone = await botsProbes.等待条件({
      timeoutMs: 3500, check: () => state.replies.length >= 1 && state.reactionsDeleted.length >= 2,
    });
    if (!mergedDone || state.replies.length !== 1 || capturedPrompts.length !== 1) {
      errors.push(`[连发合并或尾条回复失败] replies=${String(state.replies.length)}`);
    }
    const p0 = capturedPrompts[0] || '';
    const badMedia = !p0.includes('[附件已保存: media/') || p0.includes(tempDir) || !p0.includes('看图');
    if (!p0.includes('【回复的消息：引用原话】') || badMedia) errors.push(`[引用/路径异常] ${p0}`);
    const savedMatch = /\[附件已保存: (media\/[^\]]+)\]/u.exec(p0);
    if (savedMatch === null || !fs.existsSync(path.join(tempDir, 'bots', 'demo-bot', savedMatch[1]))) {
      errors.push(`[飞书媒体文件未真实落盘] prompt=${p0}`);
    }
    state.failNextReply = true;
    state.failNextMedia = true;
    const postBig = JSON.stringify({
      zh_cn: { content: [[{ tag: 'text', text: '长文本触发' }, { tag: 'img', image_key: 'ik_fail' }]] },
    });
    emit(makeMsgEvent({
      messageId: 'om_long', chatId: 'oc_p2p2', chatType: 'p2p',
      senderOpenId: GUEST_OID, messageType: 'post', content: postBig,
    }));
    const chunkedDone = await botsProbes.等待条件({
      timeoutMs: 3500, check: () => state.creates.length >= 2 && state.reactionsDeleted.length >= 3,
    });
    if (!chunkedDone || state.creates.length < 2) errors.push(`[分片回退失败] creates=${String(state.creates.length)}`);
    const longPrompt = capturedPrompts[1] || '';
    if (!longPrompt.includes('[附件下载失败(image):') || longPrompt.includes(PROBE_SECRET)) {
      errors.push('[下载异常降级或密钥擦除失败]');
    }
    const fastify = input.getFastify(app.ctx);
    const sRes = await fastify.inject({
      method: 'GET', url: '/api/feishu/status', headers: { host: '127.0.0.1:30086' },
    });
    const rRes = await fastify.inject({
      method: 'POST', url: '/api/feishu/reconnect', headers: { host: '127.0.0.1:30086' }, payload: {},
    });
    const cRes = await fastify.inject({ method: 'GET', url: '/api/settings', headers: { host: '127.0.0.1:30086' } });
    const leaked = sRes.body.includes(PROBE_SECRET) || rRes.body.includes(PROBE_SECRET)
      || cRes.body.includes(PROBE_SECRET);
    const sBody = recordUtils.toPlainObject(JSON.parse(sRes.body));
    let app0 = {};
    if (Array.isArray(sBody.apps)) app0 = recordUtils.toPlainObject(sBody.apps[0]);
    const app0Rec = recordUtils.toPlainObject(app0);
    const badStatus = app0Rec.appIdPrefix !== 'cli_a9****' || app0Rec.connected !== true;
    if (sRes.statusCode !== 200 || rRes.statusCode !== 200 || cRes.statusCode !== 200 || leaked || badStatus) {
      errors.push('[飞书 HTTP 控制端点状态码异常、状态缺失或泄漏密钥]');
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 飞书渠道全量离线探针入口（供 Check_App.ts 调用）。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集与 Fastify 解析器。
 */
export async function 检查飞书渠道探针(input) {
  检查配置解析与脱敏({ errors: input.errors });
  await 检查解析与去重({ errors: input.errors });
  await 检查端到端与Web路由(input);
  await feishuSecurityProbes.检查飞书安全加固探针({ errors: input.errors });
  await feishuRuntimeProbes.检查飞书运行时加固探针({ errors: input.errors });
}