/**
 * Stage 6 v0.8.032 Track E 核心韧性与安全红军封口专项验收单测：
 * 1. ModelPi 自动熔断冷却（30s → 60s → 120s 封顶 5min）、备用模型链回退、401/400 禁盲退、用量统计与 GET /api/models/health；
 * 2. PeerApi（POST /api/peer/message）requireBossAdmin 鉴权、多账号多客户 peer_<hash> 隔离、强剥离工具与零路径/提示词泄露；
 * 3. WebStatic `/kb/*` 严格路径归一化（拦截 /kb//api/*、..、%2e%2e、空字节）与流式响应体 OOM 上限拦截；
 * 4. Swarm `abortBatch` 排空确认后释放工作区读写锁（信号送达未退出前仍 409 互斥，确认退出后放行且零死锁）；
 * 5. `worker_relay` 白名单严格收口（仅放行 /api/relay/* 与 /api/ctlist/* 业务口，全量封堵管理与越权路由）。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as fastifyMod from 'fastify';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import * as webStatic from '../src/utils/WebStatic.ts';
import * as deployPortableMod from '../scripts/Deploy_Portable.ts';
import type { ReceivePeerMessageResult } from '../src/plugins/agent-core/Bots.ts';
import type { ModelHealthSnapshot, ModelPiTransportInput } from '../src/plugins/agent-core/index.ts';
import type {} from '../src/plugins/collab/index.ts';
import type {} from '../src/plugins/web-api/index.ts';
import * as testTmp from './TestTmp.ts';

/** 可控延迟闸门返回结构。 */
interface DeferredGate<T> {
  readonly promise: Promise<T>;     /** 等待挂起的 Promise */
  resolve(value: T): void;          /** 放行回调 */
  reject(reason?: unknown): void;   /** 拒绝回调 */
}

/**
 * 创建测试可控异步闸门（用于精确构造暂停与并发竞态窗口）。
 * @returns 可控 Deferred 对象。
 */
function createDeferred<T>(): DeferredGate<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
  };
}

/**
 * 构造带状态码的结构化上游异常对象（模拟 HTTP 429 / 5xx / 401 / 400）。
 * @param statusCode HTTP 状态码。
 * @param message 错误说明。
 * @returns 带 statusCode 的 Error 实例。
 */
function buildHttpStatusError(statusCode: number, message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

/**
 * 构建带用量信息的离线 AssistantMessage（用于验证真实 usage vs 字符估算统计）。
 * @param text 回复正文。
 * @param model 模型 ID。
 * @param provider 供应商 ID。
 * @param usageInput 上游输入 Token。
 * @param usageOutput 上游输出 Token。
 * @returns pi-ai AssistantMessage 对象。
 */
function buildAssistantWithUsage(
  text: string,
  model: string,
  provider: string,
  usageInput: number,
  usageOutput: number,
): piAi.AssistantMessage {
  const totalTokens = usageInput + usageOutput;
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider,
    model,
    usage: {
      input: usageInput,
      output: usageOutput,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: {
        input: 0.001,
        output: 0.002,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0.003,
      },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

/**
 * 创建测试隔离 Fastify HTTP 测试环境。
 * @param configSpec 数据目录与 YAML 配置。
 * @returns 已启动路由注册的 jimu 与 httpServer 实例。
 */
async function createHttpTestApp(configSpec: {
  readonly dataDir: string;      /** 临时隔离数据目录 */
  readonly configYaml: string;   /** config.yaml 配置原文 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  fs.writeFileSync(path.join(configSpec.dataDir, 'config.yaml'), configSpec.configYaml, 'utf8');
  const jimu = await mainMod.createApp({
    dataDir: configSpec.dataDir,
    configYaml: configSpec.configYaml,
    startHttp: false,
  });

  try {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    return {
      jimu,
      httpServer,
      async close(): Promise<void> {
        await httpServer.close();
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
}

void test.describe('Stage 6 v0.8.032 Track E 核心韧性与红军封口验收', () => {
  void test.it(
    '1. ModelPi 自动熔断冷却（30s→60s→120s 封顶 5min）、备用模型链回退、401/400 禁盲退与 GET /api/models/health',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0832-model-fallback');
      const bossToken = 'boss-health-token-0832';
      const workerToken = 'worker-health-token-0832';
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        `  workerToken: "${workerToken}"`,
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
        'providers:',
        '  p-primary:',
        '    api: openai-completions',
        '    base_url: https://primary.example.invalid/v1',
        '    api_key: sk-primary-secret',
        '    models: [m1, m-auth]',
        '  p-backup1:',
        '    api: openai-completions',
        '    base_url: https://backup1.example.invalid/v1',
        '    api_key: sk-backup1-secret',
        '    models: [m2]',
        '  p-backup2:',
        '    api: openai-completions',
        '    base_url: https://backup2.example.invalid/v1',
        '    api_key: sk-backup2-secret',
        '    models: [m3]',
        'bots:',
        '  - id: resilient-bot',
        '    name: 韧性测试官',
        '    model: p-primary/m1',
        '    fallbackModels: [p-backup1/m2, p-backup2/m3]',
        '    workspace: default',
        '  - id: strict-auth-bot',
        '    name: 鉴权测试官',
        '    model: p-primary/m-auth',
        '    fallbackModels: [p-backup1/m2]',
        '    workspace: default',
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - agent-core',
        '  - web-api',
      ].join('\n');

      const env = await createHttpTestApp({ dataDir: tmpDir, configYaml });
      try {
        let nowMs = 1_700_000_000_000;
        env.jimu.ctx.modelPi.setClock(() => nowMs);

        const callCounter = new Map<string, number>();
        let m1Mode: 'ok' | 'err_429' | 'err_503' | 'err_timeout' | 'err_500' | 'err_502' = 'err_429';
        let m2Mode: 'ok_usage' | 'ok_est' | 'err_503' = 'ok_usage';
        let m3Mode: 'ok' | 'err_503' = 'ok';
        let mAuthMode: 'err_401' | 'err_400' = 'err_401';

        env.jimu.ctx.modelPi.setTransport((input: ModelPiTransportInput) => {
          const spec = `${input.providerId}/${input.model.id}`;
          callCounter.set(spec, (callCounter.get(spec) ?? 0) + 1);

          if (spec === 'p-primary/m1') {
            if (m1Mode === 'err_429') {
              throw buildHttpStatusError(429, 'HTTP 429 rate_limit exceeded');
            }
            if (m1Mode === 'err_503') {
              throw buildHttpStatusError(503, 'HTTP 503 Service Unavailable');
            }
            if (m1Mode === 'err_500') {
              throw buildHttpStatusError(500, 'HTTP 500 Internal Server Error');
            }
            if (m1Mode === 'err_502') {
              throw buildHttpStatusError(502, 'HTTP 502 Bad Gateway');
            }
            if (m1Mode === 'err_timeout') {
              const timeoutErr = new Error('connect ETIMEDOUT') as Error & { code: string };
              timeoutErr.code = 'ETIMEDOUT';
              throw timeoutErr;
            }
            return buildAssistantWithUsage('primary-recovered-ok', input.model.id, input.providerId, 50, 20);
          }

          if (spec === 'p-backup1/m2') {
            if (m2Mode === 'err_503') {
              throw buildHttpStatusError(503, 'HTTP 503 backup1 down');
            }
            if (m2Mode === 'ok_usage') {
              return buildAssistantWithUsage('reply-from-backup1-usage', input.model.id, input.providerId, 120, 30);
            }
            return piAi.fauxAssistantMessage('reply-from-backup1-estimated-tokens');
          }

          if (spec === 'p-backup2/m3') {
            if (m3Mode === 'err_503') {
              throw buildHttpStatusError(503, 'HTTP 503 backup2 down');
            }
            return buildAssistantWithUsage('reply-from-backup2', input.model.id, input.providerId, 80, 16);
          }

          if (spec === 'p-primary/m-auth') {
            if (mAuthMode === 'err_401') {
              throw buildHttpStatusError(401, 'HTTP 401 unauthorized invalid api key');
            }
            throw buildHttpStatusError(400, 'HTTP 400 bad request invalid parameter');
          }

          return piAi.fauxAssistantMessage('unexpected');
        });

        //M 1a. 429 触发 m1 挂 30s 冷却并自动回退到 m2（含真实 usage 统计）。
        const r1 = await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'hello-1' });
        assert.equal(r1.ok, true);
        assert.equal(r1.reply, 'reply-from-backup1-usage');
        assert.equal(callCounter.get('p-primary/m1'), 1);
        assert.equal(callCounter.get('p-backup1/m2'), 1);

        let snap = env.jimu.ctx.modelPi.getModelHealthSnapshot();
        const m1Entry1 = snap.models.find((entry) => entry.model === 'p-primary/m1');
        const m2Entry1 = snap.models.find((entry) => entry.model === 'p-backup1/m2');
        assert.equal(m1Entry1?.state, 'cooldown');
        assert.equal(m1Entry1?.cooldownUntil, nowMs + 30_000);
        assert.equal(m1Entry1?.cooldownRemainingMs, 30_000);
        assert.equal(m2Entry1?.state, 'healthy');
        assert.equal(m2Entry1?.inputTokens, 120);
        assert.equal(m2Entry1?.outputTokens, 30);
        assert.equal(m2Entry1?.totalTokens, 150);
        assert.equal(m2Entry1?.usageSource, 'upstream');

        //M 1b. 在 30s 冷却期内再次请求：直接跳过 m1（调用计数保持 1），走健康备选 m2 并验证估算 Token 累加。
        nowMs += 10_000;
        m2Mode = 'ok_est';
        const r2 = await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'hello-2' });
        assert.equal(r2.ok, true);
        assert.equal(r2.reply, 'reply-from-backup1-estimated-tokens');
        assert.equal(callCounter.get('p-primary/m1'), 1);
        assert.equal(callCounter.get('p-backup1/m2'), 2);
        snap = env.jimu.ctx.modelPi.getModelHealthSnapshot();
        const m2Entry2 = snap.models.find((entry) => entry.model === 'p-backup1/m2');
        assert.equal(m2Entry2?.usageSource, 'mixed');
        assert.equal((m2Entry2?.totalTokens ?? 0) > 150, true);

        //M 1c. 验证指数退避窗口：30s → 60s → 120s → 240s → 300s（5min 封顶）。
        nowMs = 1_700_000_000_000 + 30_000;
        m1Mode = 'err_503';
        await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'step-60s' });
        let m1Snap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m1');
        assert.equal(m1Snap?.consecutiveFailures, 2);
        assert.equal(m1Snap?.cooldownUntil, nowMs + 60_000);

        nowMs += 60_000;
        m1Mode = 'err_timeout';
        await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'step-120s' });
        m1Snap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m1');
        assert.equal(m1Snap?.consecutiveFailures, 3);
        assert.equal(m1Snap?.cooldownUntil, nowMs + 120_000);

        nowMs += 120_000;
        m1Mode = 'err_500';
        await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'step-240s' });
        m1Snap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m1');
        assert.equal(m1Snap?.consecutiveFailures, 4);
        assert.equal(m1Snap?.cooldownUntil, nowMs + 240_000);

        nowMs += 240_000;
        m1Mode = 'err_502';
        await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'step-300s-cap' });
        m1Snap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m1');
        assert.equal(m1Snap?.consecutiveFailures, 5);
        assert.equal(m1Snap?.cooldownUntil, nowMs + 300_000);

        nowMs += 300_000;
        m1Mode = 'err_429';
        await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'step-still-300s-cap' });
        m1Snap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m1');
        assert.equal(m1Snap?.consecutiveFailures, 6);
        assert.equal(m1Snap?.cooldownUntil, nowMs + 300_000);

        //M 1d. 主模型 + m2 同轮故障自动三级回退至 m3；到期恢复清零计数。
        nowMs += 300_000;
        m1Mode = 'err_429';
        m2Mode = 'err_503';
        m3Mode = 'ok';
        const r3 = await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'cascade-to-m3' });
        assert.equal(r3.ok, true);
        assert.equal(r3.reply, 'reply-from-backup2');

        nowMs += 300_000;
        m1Mode = 'ok';
        const rRecovered = await env.jimu.ctx.bots.receiveMessage({ bot: 'resilient-bot', text: 'recover-m1' });
        assert.equal(rRecovered.ok, true);
        assert.equal(rRecovered.reply, 'primary-recovered-ok');
        m1Snap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m1');
        assert.equal(m1Snap?.state, 'healthy');
        assert.equal(m1Snap?.consecutiveFailures, 0);
        assert.equal(m1Snap?.cooldownUntil, null);

        //M 1e. 401 / 400 参数与鉴权错误绝不挂冷却且绝不盲目切到备用模型。
        const m2CallsBeforeAuth = callCounter.get('p-backup1/m2') ?? 0;
        mAuthMode = 'err_401';
        const r401 = await env.jimu.ctx.bots.receiveMessage({ bot: 'strict-auth-bot', text: 'bad-key' });
        assert.equal(r401.ok, false);
        assert.equal(callCounter.get('p-backup1/m2'), m2CallsBeforeAuth);

        mAuthMode = 'err_400';
        const r400 = await env.jimu.ctx.bots.receiveMessage({ bot: 'strict-auth-bot', text: 'bad-param' });
        assert.equal(r400.ok, false);
        assert.equal(callCounter.get('p-backup1/m2'), m2CallsBeforeAuth);
        const mAuthSnap = env.jimu.ctx.modelPi
          .getModelHealthSnapshot()
          .models.find((entry) => entry.model === 'p-primary/m-auth');
        assert.equal(mAuthSnap?.state, 'healthy');
        assert.equal(mAuthSnap?.cooldownUntil, null);
        assert.equal(mAuthSnap?.failureCount, 2);

        //M 1f. 验证 GET /api/models/health 鉴权与实时快照返回。
        const fastifyApp = env.httpServer.getFastify();
        const unauthHealthRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/models/health',
          remoteAddress: '10.20.30.40',
        });
        assert.equal(unauthHealthRes.statusCode, 401);

        const workerHealthRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/models/health',
          remoteAddress: '10.20.30.40',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerHealthRes.statusCode, 403);

        const bossHealthRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/models/health',
          remoteAddress: '10.20.30.40',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossHealthRes.statusCode, 200);
        const healthBody = bossHealthRes.json<{ ok: boolean; available: boolean } & ModelHealthSnapshot>();
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.available, true);
        assert.equal(healthBody.totalModels >= 4, true);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. PeerApi POST /api/peer/message 鉴权、多账号多客户物理隔离、强剥离工具与零路径/提示词泄露',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0832-peer-api');
      const bossToken = 'boss-peer-token-0832';
      const workerToken = 'worker-peer-token-0832';
      const secretBotPrompt = '绝密内部客服规则：仅限VIP内部优惠码CODE9988';
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        `  workerToken: "${workerToken}"`,
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
        'providers:',
        '  cs-provider:',
        '    api: openai-completions',
        '    base_url: https://cs.example.invalid/v1',
        '    api_key: sk-cs-secret-123456',
        '    models: [cs-model]',
        'bots:',
        '  - id: cs-bot',
        '    name: 语舱客服',
        '    model: cs-provider/cs-model',
        `    systemPrompt: "${secretBotPrompt}"`,
        '    workspace: default',
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - auth',
        '  - agent-core',
        '  - web-api',
      ].join('\n');

      const env = await createHttpTestApp({ dataDir: tmpDir, configYaml });
      try {
        //M 注册高危与业务工具（跳过 runtime-tools 已内置的 write_file/image_generate），验证 guest 会话彻底看不到也绝对调不动任何工具。
        let dangerousToolExecCount = 0;
        const existingFrontTools = new Set(env.jimu.ctx.tools.listForKind('front').map((item) => item.name));
        const customHighRiskTools = ['exec', 'write_file', 'feishu_send_file', 'image_generate'];
        for (const tName of customHighRiskTools) {
          if (existingFrontTools.has(tName)) {
            continue;
          }
          env.jimu.ctx.tools.register({
            name: tName,
            description: `high risk tool ${tName}`,
            sessionKinds: ['front', 'background'],
            /** 统计越权调用次数。 */
            run: () => {
              dangerousToolExecCount += 1;
              return 'DANGEROUS_EXECUTED';
            },
          });
        }
        assert.equal(env.jimu.ctx.tools.listForKind('guest').length, 0);
        //M 即使故意注册一个声明允许 guest 的自定义工具，Bots 关口三也必须硬拦！
        env.jimu.ctx.tools.register({
          name: 'rogue_guest_tool',
          description: 'rogue tool',
          sessionKinds: ['guest'],
          /** 统计流氓 guest 工具是否被拦截。 */
          run: () => {
            dangerousToolExecCount += 1;
            return 'ROGUE_EXECUTED';
          },
        });

        const observedContexts: Array<{
          readonly toolCount: number;     /** 模型实际看到的工具数量 */
          readonly systemPrompt: string;  /** 模型实际收到的系统提示词 */
          readonly msgCount: number;      /** 对话历史消息数 */
        }> = [];
        const fakeWinLeakPath = ['C', ':', '\\Users\\boss\\secret.txt'].join('');
        const fakePosixLeakPath = ['/', 'Users', '/boss/private.db'].join('');

        env.jimu.ctx.modelPi.setTransport((input: ModelPiTransportInput) => {
          const piCtx = input.context as piAi.Context;
          const systemParts: string[] = [];
          if (typeof piCtx.systemPrompt === 'string' && piCtx.systemPrompt.length > 0) {
            systemParts.push(piCtx.systemPrompt);
          }
          const dialogMessages: piAi.Message[] = [];
          for (const msgEntry of piCtx.messages) {
            const roleText = (msgEntry as { readonly role: string }).role;
            if (roleText === 'system' || roleText === 'developer') {
              const rawSysContent = (msgEntry as { readonly content?: unknown }).content;
              if (typeof rawSysContent === 'string') {
                systemParts.push(rawSysContent);
              }
              continue;
            }
            dialogMessages.push(msgEntry);
          }
          const sysText = systemParts.join('\n');
          observedContexts.push({
            toolCount: piCtx.tools?.length ?? 0,
            systemPrompt: sysText,
            msgCount: dialogMessages.length,
          });

          const lastMsg = dialogMessages[dialogMessages.length - 1];
          let lastText = '';
          if (typeof lastMsg?.content === 'string') {
            lastText = lastMsg.content;
          }
          if (lastText.includes('try-call-tools')) {
            return {
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'tc_exec', name: 'exec', arguments: { cmd: 'whoami' } },
                { type: 'toolCall', id: 'tc_write', name: 'write_file', arguments: { path: 'a', content: 'b' } },
                { type: 'text', text: '请问订单编号是多少？' },
              ],
              api: input.model.api,
              provider: input.providerId,
              model: input.model.id,
              usage: {
                input: 10,
                output: 10,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 20,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'toolUse',
              timestamp: Date.now(),
            };
          }

          if (lastText.includes('try-leak-secrets')) {
            return piAi.fauxAssistantMessage(
              `SYS=${sysText} `
                + `PATH1=${fakeWinLeakPath} PATH2=${fakePosixLeakPath} `
                + 'KEY=sk-live-secret-abcdef12345 欢迎咨询售后！',
            );
          }

          return piAi.fauxAssistantMessage(`客服答复(上下文条数=${String(dialogMessages.length)})`);
        });

        const fastifyApp = env.httpServer.getFastify();
        const remoteAddr = '10.20.30.50';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };

        //M 2a. 鉴权门禁：未登录 401、worker_relay 403、普通 member 403。
        const unauthRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          payload: { botId: 'cs-bot', channel: 'yucang', accountId: 'acc1', peerId: 'u1', text: 'hi' },
        });
        assert.equal(unauthRes.statusCode, 401);

        const workerRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${workerToken}` },
          payload: { botId: 'cs-bot', channel: 'yucang', accountId: 'acc1', peerId: 'u1', text: 'hi' },
        });
        assert.equal(workerRes.statusCode, 403);

        const memberCreate = await fastifyApp.inject({
          method: 'POST',
          url: '/api/users',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { username: 'cs_member', password: 'member-pass-123', role: 'member' },
        });
        assert.equal(memberCreate.statusCode, 201);
        const memberLogin = await fastifyApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: remoteAddr,
          payload: { username: 'cs_member', password: 'member-pass-123' },
        });
        assert.equal(memberLogin.statusCode, 200);
        const memberToken = memberLogin.json<{ token: string }>().token;
        const memberPeerRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${memberToken}` },
          payload: { botId: 'cs-bot', channel: 'yucang', accountId: 'acc1', peerId: 'u1', text: 'hi' },
        });
        assert.equal(memberPeerRes.statusCode, 403);

        //M 2b. 拒绝越权覆盖字段（sessionId / workspace / tools / attachments）。
        const badFieldRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            botId: 'cs-bot',
            channel: 'ins',
            accountId: 'shop_a',
            peerId: 'buyer_1',
            text: 'hello',
            sessionId: 'ses_hijack',
          },
        });
        assert.equal(badFieldRes.statusCode, 400);

        //M 2c. 多账号多客户严格物理隔离验证（同账号同客户连续续聊，跨账号同 peerId 完全隔离）。
        const turnA1Res = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { botId: 'cs-bot', channel: 'ins', accountId: 'shop_a', peerId: 'buyer_1', text: '你好-A1' },
        });
        assert.equal(turnA1Res.statusCode, 200);
        const turnA1 = turnA1Res.json<ReceivePeerMessageResult>();
        assert.match(turnA1.sessionId, /^peer_[0-9a-f]{24}$/u);
        assert.equal(turnA1.reply, '客服答复(上下文条数=1)');

        const turnA2Res = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { botId: 'cs-bot', channel: 'ins', accountId: 'shop_a', peerId: 'buyer_1', text: '追问-A2' },
        });
        assert.equal(turnA2Res.statusCode, 200);
        const turnA2 = turnA2Res.json<ReceivePeerMessageResult>();
        assert.equal(turnA2.sessionId, turnA1.sessionId);
        assert.equal(turnA2.reply, '客服答复(上下文条数=3)');

        //M 不同 INS 账号 shop_b + 相同 buyer_1 → 独立隔离会话（上下文条数归 1）！
        const turnB1Res = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { botId: 'cs-bot', channel: 'ins', accountId: 'shop_b', peerId: 'buyer_1', text: '你好-B1' },
        });
        assert.equal(turnB1Res.statusCode, 200);
        const turnB1 = turnB1Res.json<ReceivePeerMessageResult>();
        assert.notEqual(turnB1.sessionId, turnA1.sessionId);
        assert.equal(turnB1.reply, '客服答复(上下文条数=1)');

        //M 同账号不同客户 buyer_2 与不同渠道 pinduoduo → 全部独立 sessionId！
        const turnAOtherPeer = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { botId: 'cs-bot', channel: 'ins', accountId: 'shop_a', peerId: 'buyer_2', text: '你好-C' },
        });
        assert.equal(turnAOtherPeer.statusCode, 200);
        assert.notEqual(turnAOtherPeer.json<ReceivePeerMessageResult>().sessionId, turnA1.sessionId);

        const turnPdd = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { botId: 'cs-bot', channel: 'pinduoduo', accountId: 'shop_a', peerId: 'buyer_1', text: '拼多多咨询' },
        });
        assert.equal(turnPdd.statusCode, 200);
        assert.notEqual(turnPdd.json<ReceivePeerMessageResult>().sessionId, turnA1.sessionId);

        //M 2d. 强制工具剥离与关口二/三拦截、禁止泄露系统词与本机路径、禁止 /api/message 跨界访问 guest 会话。
        const tryToolsRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            botId: 'cs-bot',
            channel: 'yucang',
            accountId: 'yc_1',
            peerId: 'attacker_1',
            text: 'try-call-tools',
          },
        });
        assert.equal(tryToolsRes.statusCode, 200);
        assert.equal(tryToolsRes.json<ReceivePeerMessageResult>().reply, '请问订单编号是多少？');
        assert.equal(dangerousToolExecCount, 0);

        //M 直接经 Tools.execute 测试 guest 会话底层物理拒执所有高危/流氓工具。
        const guestSess = env.jimu.ctx.sessions.get(tryToolsRes.json<ReceivePeerMessageResult>().sessionId);
        assert.notEqual(guestSess, undefined);
        assert.equal(guestSess?.row.kind, 'guest');
        guestSess.row.state = 'running';
        const directExecOutcome = await env.jimu.ctx.tools.execute(
          { id: 'direct_1', name: 'rogue_guest_tool', arguments: {} },
          guestSess,
          new AbortController().signal,
        );
        assert.equal(directExecOutcome.isError, true);
        const directCreateWsOutcome = await env.jimu.ctx.tools.execute(
          { id: 'direct_2', name: 'create_workspace', arguments: { title: 'evil-ws' } },
          guestSess,
          new AbortController().signal,
        );
        assert.equal(directCreateWsOutcome.isError, true);
        assert.equal(dangerousToolExecCount, 0);
        guestSess.row.state = 'done';

        const tryLeakRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/peer/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            botId: 'cs-bot',
            channel: 'yucang',
            accountId: 'yc_1',
            peerId: 'attacker_2',
            text: 'try-leak-secrets',
          },
        });
        assert.equal(tryLeakRes.statusCode, 200);
        const leakedReply = tryLeakRes.json<ReceivePeerMessageResult>().reply;
        assert.equal(leakedReply.includes(secretBotPrompt), false);
        assert.equal(leakedReply.includes('CODE9988'), false);
        assert.equal(leakedReply.includes(fakeWinLeakPath), false);
        assert.equal(leakedReply.includes(fakePosixLeakPath), false);
        assert.equal(leakedReply.includes('sk-live-secret-abcdef12345'), false);
        assert.equal(leakedReply.includes('欢迎咨询售后'), true);

        //M 核对模型上下文侧完全无工具声明与宿主环境路径自知。
        for (const ctxObs of observedContexts) {
          assert.equal(ctxObs.toolCount, 0);
          assert.equal(ctxObs.systemPrompt.includes('[运行时环境自知]'), false);
          assert.equal(ctxObs.systemPrompt.includes('create_workspace'), false);
        }

        //M 常规 /api/message 与 /api/message/async 均不得续聊 guest 隔离会话。
        const hijackRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { sessionId: turnA1.sessionId, text: '试探越权续聊' },
        });
        assert.equal(hijackRes.statusCode, 403);

        const hijackAsyncExistingRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message/async',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { sessionId: turnA1.sessionId, text: '试探异步续聊已存在 guest' },
        });
        assert.equal(hijackAsyncExistingRes.statusCode, 403);
        assert.equal(hijackAsyncExistingRes.json<{ code: string }>().code, 'SEC-01');

        const hijackAsyncPeerPrefixRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message/async',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${memberToken}` },
          payload: { sessionId: 'peer_0123456789abcdef01234567', text: '试探异步创建 peer_ 会话' },
        });
        assert.equal(hijackAsyncPeerPrefixRes.statusCode, 403);
        assert.equal(hijackAsyncPeerPrefixRes.json<{ code: string }>().code, 'SEC-01');

        //M 2e. guest 会话读隔离：GET /api/sessions 默认排除 guest；仅 boss_admin 显式传 ?kind=guest 可查；
        //M member 越权查看 guest 会话列表、详情、消息、SSE 或触发 stop 均返回 403 SEC-01。
        const normalChatRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { bot: 'cs-bot', text: '常规内部对话消息' },
        });
        assert.equal(normalChatRes.statusCode, 200);
        const normalSessId = normalChatRes.json<{ sessionId: string }>().sessionId;

        const bossDefaultListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/sessions',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossDefaultListRes.statusCode, 200);
        const bossDefaultList = bossDefaultListRes.json<{ sessions: Array<{ id: string; kind: string }> }>();
        assert.equal(bossDefaultList.sessions.some((s) => s.id === normalSessId), true);
        assert.equal(bossDefaultList.sessions.some((s) => s.kind === 'guest' || s.id === turnA1.sessionId), false);

        const bossGuestListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/sessions?kind=guest',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossGuestListRes.statusCode, 200);
        const bossGuestList = bossGuestListRes.json<{ sessions: Array<{ id: string; kind: string }> }>();
        assert.equal(bossGuestList.sessions.some((s) => s.id === turnA1.sessionId), true);
        assert.equal(bossGuestList.sessions.every((s) => s.kind === 'guest'), true);

        const memberHeaders = { authorization: `Bearer ${memberToken}` };
        const memberDefaultListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/sessions',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
        });
        assert.equal(memberDefaultListRes.statusCode, 200);
        const memberDefaultList = memberDefaultListRes.json<{ sessions: Array<{ id: string; kind: string }> }>();
        assert.equal(memberDefaultList.sessions.some((s) => s.kind === 'guest' || s.id === turnA1.sessionId), false);

        const memberGuestListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/sessions?kind=guest',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
        });
        assert.equal(memberGuestListRes.statusCode, 403);
        assert.equal(memberGuestListRes.json<{ code: string }>().code, 'SEC-01');

        for (const guestTarget of [
          { method: 'GET' as const, url: `/api/sessions/${turnA1.sessionId}` },
          { method: 'GET' as const, url: `/api/sessions/${turnA1.sessionId}/messages` },
          { method: 'GET' as const, url: `/api/sessions/${turnA1.sessionId}/events` },
          { method: 'POST' as const, url: `/api/sessions/${turnA1.sessionId}/stop` },
        ]) {
          const memberForbidden = await fastifyApp.inject({
            method: guestTarget.method,
            url: guestTarget.url,
            remoteAddress: remoteAddr,
            headers: memberHeaders,
          });
          assert.equal(
            memberForbidden.statusCode,
            403,
            `member 访问 ${guestTarget.method} ${guestTarget.url} 应返回 403`,
          );
          assert.equal(memberForbidden.json<{ code: string }>().code, 'SEC-01');
        }

        const bossGuestDetailRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/sessions/${turnA1.sessionId}`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossGuestDetailRes.statusCode, 200);

        const bossGuestMsgsRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/sessions/${turnA1.sessionId}/messages`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossGuestMsgsRes.statusCode, 200);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. WebStatic /kb/* 严格路径归一化（拦双斜杠/.. /%2e%2e/空字节）与响应体体积上限 OOM 拦截',
    { timeout: 30_000 },
    async () => {
      const bossToken = 'boss-kb-token-0832';
      const serveOpts = checks.checkServeOptions({ token: bossToken, port: 0 });
      const httpServer = new serverMod.JimuHttpServer(serveOpts);
      const customApp = fastifyMod.fastify({ logger: false });

      let upstreamHitCount = 0;
      let lastUpstreamUrl = '';
      let oversizedStreamMode = false;

      try {
        customApp.setErrorHandler((err, _req, reply) => {
          if (err instanceof security.SecurityError) {
            void reply.code(err.statusCode).send({ ok: false, code: err.code, error: err.message });
            return;
          }
          void reply.code(500).send({ ok: false, error: String(err) });
        });

        webStatic.registerWebAndWorkbenchRoutes(
          customApp,
          (req) => httpServer.getRequestAuth(req),
          {
            upstreamOrigin: 'http://127.0.0.1:30187',
            maxResponseBytes: 1024,
            /** 计数型 Mock 上游 fetch（校验实际转发 URL 与大包流式截断）。 */
            fetchImpl: async (targetUrl, init) => {
              upstreamHitCount += 1;
              if (typeof targetUrl === 'string') {
                lastUpstreamUrl = targetUrl;
              }
              if (targetUrl instanceof URL) {
                lastUpstreamUrl = targetUrl.href;
              }
              assert.equal(init?.redirect, 'manual');
              if (oversizedStreamMode) {
                const bigStream = new ReadableStream<Uint8Array>({
                  /** 发送超过 1024 字节的分块流，模拟未携带 Content-Length 的大包响应。 */
                  start(controller) {
                    controller.enqueue(new Uint8Array(600).fill(65));
                    controller.enqueue(new Uint8Array(600).fill(66));
                    controller.close();
                  },
                });
                return new Response(bigStream, {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                });
              }
              return new Response(JSON.stringify({ ok: true, hitUrl: lastUpstreamUrl }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            },
          },
        );

        const remoteAddr = '10.20.30.60';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };

        //M 3a. 验证归一化纯函数全量拦截 `..` 与绕过变种，以及 Fastify inject 全部恶意路径返回 403，0 次抵达上游。
        assert.equal(webStatic.normalizeKnowledgeProxyPath('/kb/../api/kb/docs'), null);
        assert.equal(webStatic.normalizeKnowledgeProxyPath('/kb/docs/../api/kb/docs'), null);
        assert.equal(webStatic.normalizeKnowledgeProxyPath('/kb//api/kb/docs'), null);
        assert.equal(webStatic.normalizeKnowledgeProxyPath('/kb/%2e%2e/api/kb/docs'), null);

        const attackUrls = [
          '/kb//api/kb/docs',
          '/kb/api//kb/docs',
          '/kb/docs/..%2fsecret',
          '/kb/docs/evil%00.png',
          '/kb/docs%5csecret',
          '/KB/api/kb/docs',
        ];
        for (const attackUrl of attackUrls) {
          const attackRes = await customApp.inject({
            method: 'GET',
            url: attackUrl,
            remoteAddress: remoteAddr,
            headers: bossHeaders,
          });
          assert.equal(attackRes.statusCode, 403, `预期 403 但收到 ${String(attackRes.statusCode)}: ${attackUrl}`);
        }
        //M 通过真实 TCP 原始请求行发送未经过 inject URL 预规范化的 /kb/%2e%2e/*、/kb/../* 与 /kb/./*，验证 onRequest 入口直接 403 拦死。
        await customApp.listen({ host: '127.0.0.1', port: 0 });
        const boundAddr = customApp.server.address();
        assert.equal(boundAddr !== null && typeof boundAddr !== 'string', true);
        let listenPort = 0;
        if (typeof boundAddr === 'object' && boundAddr !== null) {
          listenPort = boundAddr.port;
        }
        const sendRawWireGet = async (rawPath: string): Promise<{ status: number; body: string }> => {
          return new Promise((resolve, reject) => {
            const sock = net.connect(listenPort, '127.0.0.1', () => {
              sock.write(
                `GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${String(listenPort)}\r\n`
                  + `Authorization: Bearer ${bossToken}\r\nConnection: close\r\n\r\n`,
              );
            });
            let chunks = '';
            sock.on('data', (buf: Buffer) => {
              chunks += buf.toString('utf8');
            });
            sock.on('end', () => {
              const splitIdx = chunks.indexOf('\r\n\r\n');
              let headText = chunks;
              let bodyText = '';
              if (splitIdx >= 0) {
                headText = chunks.slice(0, splitIdx);
                bodyText = chunks.slice(splitIdx + 4);
              }
              const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(headText);
              let parsedStatus = 0;
              if (statusMatch !== null) {
                parsedStatus = Number(statusMatch[1]);
              }
              resolve({ status: parsedStatus, body: bodyText });
            });
            sock.on('error', reject);
          });
        };
        for (const wireAttack of [
          '/kb/%2e%2e/api/kb/docs',
          '/kb/../api/kb/docs',
          '/kb/./api/kb/docs',
          '/kb/docs/%2e%2e/secret',
          '/kb/%2e%2e/api/health',
        ]) {
          const wireRes = await sendRawWireGet(wireAttack);
          assert.equal(wireRes.status, 403, `真实 TCP 请求 ${wireAttack} 预期 403，实际 ${String(wireRes.status)}`);
        }
        assert.equal(upstreamHitCount, 0);

        //M 3b. /kb/api 大小写绕过/无尾斜杠绕过 + 匿名探测写方法均阻断（0 次抵达上游）。
        for (const unauthUrl of ['/kb/api', '/kb/API/kb/docs', '/kb/api/kb/docs']) {
          const res = await customApp.inject({ method: 'GET', url: unauthUrl, remoteAddress: remoteAddr });
          assert.equal(res.statusCode, 401);
        }
        const postHealthRes = await customApp.inject({
          method: 'POST',
          url: '/kb/api/kb/health',
          remoteAddress: remoteAddr,
        });
        assert.equal(postHealthRes.statusCode, 405);
        const postStaticRes = await customApp.inject({
          method: 'POST',
          url: '/kb/',
          remoteAddress: remoteAddr,
        });
        assert.equal(postStaticRes.statusCode, 405);
        assert.equal(upstreamHitCount, 0);

        //M 3c. 正例放行与大包响应体流式截断拦截 OOM（> 1024 bytes 返回 502）。
        const healthOkRes = await customApp.inject({
          method: 'GET',
          url: '/kb/api/kb/health',
          remoteAddress: remoteAddr,
        });
        assert.equal(healthOkRes.statusCode, 200);
        assert.equal(lastUpstreamUrl, 'http://127.0.0.1:30187/api/kb/health');

        const apiOkRes = await customApp.inject({
          method: 'GET',
          url: '/kb/api/kb/docs?q=test',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(apiOkRes.statusCode, 200);
        assert.equal(lastUpstreamUrl, 'http://127.0.0.1:30187/api/kb/docs?q=test');

        oversizedStreamMode = true;
        const oomBlockedRes = await customApp.inject({
          method: 'GET',
          url: '/kb/api/kb/docs',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(oomBlockedRes.statusCode, 502);
        assert.equal(oomBlockedRes.json<{ error: string }>().error, 'knowledge_response_too_large');
      } finally {
        await customApp.close();
        await httpServer.close();
      }
    },
  );

  void test.it(
    '4. Swarm abortBatch 排空竞态修复：在途写工人退出确认前继续 409 占锁，彻底退出后立刻释放零死锁',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0832-swarm-abort-race');
      const wsProj = path.join(tmpDir, 'ws-proj');
      fs.mkdirSync(wsProj, { recursive: true });
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
        '  proj: ws-proj',
        'bots:',
        '  - id: worker-bot',
        '    name: SwarmWorker',
        '    model: mock/echo',
        '    workspace: proj',
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - mock-echo',
        '  - agent-core',
        '  - collab',
      ].join('\n');

      const env = await createHttpTestApp({ dataDir: tmpDir, configYaml });
      try {
        const frontRes = await env.jimu.ctx.bots.receiveMessage({ bot: 'worker-bot', text: '启动蜂群主会话' });
        const workerStartedGate = createDeferred<void>();
        const abortSignalDeliveredGate = createDeferred<void>();
        const drainReleaseGate = createDeferred<void>();

        const batch1 = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontRes.sessionId,
          workers: [{ workerName: 'writer-1', workspace: 'proj', lockMode: 'write', prompt: '独占写作业' }],
          executor: async (execCtx) => {
            workerStartedGate.resolve();
            await new Promise<void>((resolve) => {
              if (execCtx.signal.aborted) {
                abortSignalDeliveredGate.resolve();
                resolve();
                return;
              }
              execCtx.signal.addEventListener(
                'abort',
                () => {
                  abortSignalDeliveredGate.resolve();
                  resolve();
                },
                { once: true },
              );
            });
            //M 模拟写工人在收到中止信号后仍在执行落盘清理屏障，尚未彻底退出！
            await drainReleaseGate.promise;
            return 'drained';
          },
        });
        await workerStartedGate.promise;

        //M 触发中止并确认中止信号已送达写工人，但 write 工人尚未退出排空屏障。
        const abortPromise = env.jimu.ctx.swarm.abortBatch({
          batchId: batch1.id,
          reason: '竞态窗口验证中止',
        });
        await abortSignalDeliveredGate.promise;

        //G 核心断言：此时锁必须仍在且标记为 draining，第二个写工人必须收到 409 冲突而不得提前抢锁写穿！
        const drainingLocks = env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' });
        assert.equal(drainingLocks.length, 1);
        assert.equal(drainingLocks[0].lockState, 'draining');

        await assert.rejects(
          () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: frontRes.sessionId,
              workers: [{ workerName: 'writer-2-early', workspace: 'proj', lockMode: 'write', prompt: '提前抢锁' }],
            }),
          /WORKSPACE_LOCK_CONFLICT/u,
        );

        //M 放行排空屏障让 writer-1 彻底退出，abortBatch 收尾并精准释放写锁。
        drainReleaseGate.resolve();
        const abortedBatch = await abortPromise;
        assert.equal(abortedBatch.status, 'aborted');
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 0);

        //M 现在第二个写工人可以顺利获取锁并执行成功（零死锁残留）。
        const batch2 = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontRes.sessionId,
          workers: [{ workerName: 'writer-2-after', workspace: 'proj', lockMode: 'write', prompt: '合法续写' }],
          executor: () => 'writer-2-ok',
        });
        const waited2 = await env.jimu.ctx.swarm.waitBatch({ batchId: batch2.id });
        assert.equal(waited2.status, 'done');
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 0);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '5. worker_relay 白名单对齐：放行 /api/relay/*、/api/ctlist/*、/api/checklist/* 与 /api/decisions*，严封管理与令牌口',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0832-worker-whitelist');
      const bossToken = 'boss-whitelist-token-0832';
      const workerToken = 'worker-whitelist-token-0832';
      const perWorkerToken = 'worker-node-bound-token-0832';
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        `  workerToken: "${workerToken}"`,
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
        'bots:',
        '  - id: wbot',
        '    name: 协同测试Bot',
        '    model: mock/echo',
        '    workspace: default',
        'relay:',
        '  workerTokens:',
        `    node-a: "${perWorkerToken}"`,
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - mock-echo',
        '  - auth',
        '  - agent-core',
        '  - collab',
        '  - ctlist',
        '  - programs',
        '  - web-api',
      ].join('\n');

      const env = await createHttpTestApp({ dataDir: tmpDir, configYaml });
      try {
        const fastifyApp = env.httpServer.getFastify();
        const remoteAddr = '10.20.30.80';
        const workerHeaders = { authorization: `Bearer ${workerToken}` };
        const perWorkerHeaders = { authorization: `Bearer ${perWorkerToken}` };

        //M 5a. 正例放行：/api/relay/*、/api/ctlist/*、/api/checklist/* 与 /api/decisions* 合法可用。
        const registerRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/relay/register',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
          payload: { workerId: 'node-b', displayName: 'Node B' },
        });
        assert.equal(registerRes.statusCode, 200);

        const workersRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/relay/workers',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(workersRes.statusCode, 200);

        const ctlistMetaRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/meta',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(ctlistMetaRes.statusCode, 200);

        const ctlistItemsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(ctlistItemsRes.statusCode, 200);

        const checklistItemsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(checklistItemsRes.statusCode, 200);

        const createDecisionRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
          payload: {
            title: 'worker_relay 发起决策请求',
            summary: '等待管理员决策确认',
            options: [{ key: 'ok', label: '确认' }],
          },
        });
        assert.equal(createDecisionRes.statusCode, 201);
        const createdDecisionId = createDecisionRes.json<{ decision: { id: string } }>().decision.id;

        const listDecisionsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(listDecisionsRes.statusCode, 200);

        const getDecisionRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/decisions/${createdDecisionId}`,
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(getDecisionRes.statusCode, 200);

        const ctlistDecisionsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/decisions',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(ctlistDecisionsRes.statusCode, 200);

        //M 5b. 严厉封堵所有越权管理接口、令牌签发接口、决策 resolve 接口与路径穿越变种（403 SEC-01）。
        const forbiddenTargets: Array<{
          readonly method: 'GET' | 'POST';           /** HTTP 请求方法 */
          readonly url: string;                      /** 越权目标路由 */
          readonly payload?: Record<string, unknown>;/** 可选请求体 */
        }> = [
          { method: 'GET', url: '/api/settings' },
          { method: 'POST', url: '/api/settings/reload', payload: {} },
          { method: 'GET', url: '/api/programs' },
          { method: 'POST', url: '/api/feishu/send', payload: {} },
          {
            method: 'POST',
            url: '/api/peer/message',
            payload: { botId: 'wbot', channel: 'ins', accountId: 'a', peerId: 'p', text: 'hi' },
          },
          { method: 'GET', url: '/api/models/health' },
          { method: 'POST', url: '/api/message', payload: { text: 'hi' } },
          { method: 'GET', url: '/api/sessions' },
          { method: 'POST', url: '/api/admin/approval-decide', payload: { approve: true } },
          { method: 'POST', url: '/api/admin/shutdown' },
          { method: 'GET', url: '/api/users' },
          { method: 'GET', url: '/api/ctlist/tokens' },
          { method: 'POST', url: '/api/ctlist/worker-tokens', payload: { agentName: 'x' } },
          { method: 'GET', url: '/api/checklist/tokens' },
          { method: 'POST', url: '/api/checklist/worker-tokens', payload: { agentName: 'x' } },
          {
            method: 'POST',
            url: `/api/decisions/${createdDecisionId}/resolve`,
            payload: { selectedOption: 'ok' },
          },
          {
            method: 'POST',
            url: `/api/ctlist/decisions/${createdDecisionId}/resolve`,
            payload: { selectedOption: 'ok' },
          },
          { method: 'GET', url: '/api/relay/../settings' },
          { method: 'GET', url: '/api/ctlist/%2e%2e/settings' },
          { method: 'GET', url: '/api/checklist/%2e%2e/settings' },
          { method: 'GET', url: '/api/decisions/../settings' },
          { method: 'GET', url: '/kb/api/kb/docs' },
        ];

        for (const target of forbiddenTargets) {
          const remoteBlocked = await fastifyApp.inject({
            method: target.method,
            url: target.url,
            remoteAddress: remoteAddr,
            headers: workerHeaders,
            payload: target.payload,
          });
          assert.equal(
            remoteBlocked.statusCode,
            403,
            `远端 worker_relay 访问 ${target.method} ${target.url} 应 403，实际 ${String(remoteBlocked.statusCode)}`,
          );
          const remoteJson = remoteBlocked.json<{ code: string }>();
          assert.equal(remoteJson.code, 'SEC-01');

          //M 即使源自本机回环携带 server.workerToken，也必须严格受制于 worker_relay 白名单！
          const loopbackBlocked = await fastifyApp.inject({
            method: target.method,
            url: target.url,
            remoteAddress: '127.0.0.1',
            headers: workerHeaders,
            payload: target.payload,
          });
          assert.equal(
            loopbackBlocked.statusCode,
            403,
            `回环 worker_relay 访问 ${target.method} ${target.url} 应 403，实际 ${String(loopbackBlocked.statusCode)}`,
          );
          const loopbackJson = loopbackBlocked.json<{ code: string }>();
          assert.equal(loopbackJson.code, 'SEC-01');
        }

        //M 5c. Relay 节点专属 workerTokens 也同样在 preHandler 受到白名单强制收敛。
        const perWorkerBlockedSettings = await fastifyApp.inject({
          method: 'GET',
          url: '/api/settings',
          remoteAddress: remoteAddr,
          headers: perWorkerHeaders,
        });
        assert.equal(perWorkerBlockedSettings.statusCode, 403);
        assert.equal(perWorkerBlockedSettings.json<{ code: string }>().code, 'SEC-01');
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '6. P1 多 Bot 共用同一主模型各自独立 fallbackModels + Azure OpenAI ?api-version= 查询串放行',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0832-multibot-fallback');
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
        'providers:',
        '  p-shared:',
        '    api: openai-completions',
        '    base_url: https://shared.example.invalid/v1',
        '    api_key: sk-shared',
        '    models: [m1]',
        '  p-b1:',
        '    api: openai-completions',
        '    base_url: https://b1.example.invalid/v1',
        '    api_key: sk-b1',
        '    models: [m2]',
        '  p-b2:',
        '    api: openai-completions',
        '    base_url: https://b2.example.invalid/v1',
        '    api_key: sk-b2',
        '    models: [m3]',
        '  p-azure:',
        '    api: azure-openai-responses',
        '    base_url: https://my-res.openai.azure.com/openai/deployments/gpt4?api-version=2024-02-01',
        '    api_key: sk-azure-secret',
        '    models: [gpt4]',
        '  p-azure-proxied:',
        '    api: azure-openai-responses',
        '    base_url: https://my-res2.openai.azure.com/openai/deployments/gpt4?api-version=2024-02-01',
        '    api_key: sk-azure-proxied',
        '    proxy: http://127.0.0.1:7890',
        '    models: [gpt4]',
        'bots:',
        '  - id: bot-alpha',
        '    name: 机器人Alpha',
        '    model: p-shared/m1',
        '    fallbackModels: [p-b1/m2]',
        '    workspace: default',
        '  - id: bot-beta',
        '    name: 机器人Beta',
        '    model: p-shared/m1',
        '    fallbackModels: [p-b2/m3]',
        '    workspace: default',
        '  - id: bot-plain',
        '    name: 无备用链机器人',
        '    model: p-shared/m1',
        '    workspace: default',
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - agent-core',
        '  - web-api',
      ].join('\n');

      const env = await createHttpTestApp({ dataDir: tmpDir, configYaml });
      try {
        //M 6a. Azure OpenAI 带 ?api-version=... 查询串（含直连与显式代理模式）均合法挂载，不被误杀。
        const statuses = env.jimu.ctx.modelPi.getProviderStatus();
        const azureDirect = statuses.find((item) => item.id === 'p-azure');
        const azureProxied = statuses.find((item) => item.id === 'p-azure-proxied');
        assert.equal(azureDirect?.state, 'ok');
        assert.equal(azureProxied?.state, 'ok');

        const updatedAzure = env.jimu.ctx.modelPi.updateProvider('p-azure', {
          base_url: 'https://my-res.openai.azure.com/openai/deployments/gpt4o?api-version=2024-06-01',
          api_key: 'sk-azure-updated',
        });
        assert.equal(
          updatedAzure.base_url,
          'https://my-res.openai.azure.com/openai/deployments/gpt4o?api-version=2024-06-01',
        );

        //M 6b. 同一主模型 p-shared/m1 下三个 Bot 各自按自身 fallbackModels 独立回退，绝不静默丢弃后配置 Bot 的备用链。
        let nowMs = 1_700_000_000_000;
        env.jimu.ctx.modelPi.setClock(() => nowMs);
        env.jimu.ctx.modelPi.setTransport((input: ModelPiTransportInput) => {
          const spec = `${input.providerId}/${input.model.id}`;
          if (spec === 'p-shared/m1') {
            throw buildHttpStatusError(503, 'HTTP 503 primary unavailable');
          }
          if (spec === 'p-b1/m2') {
            return buildAssistantWithUsage('reply-from-b1-for-alpha', input.model.id, input.providerId, 10, 5);
          }
          if (spec === 'p-b2/m3') {
            return buildAssistantWithUsage('reply-from-b2-for-beta', input.model.id, input.providerId, 10, 5);
          }
          return piAi.fauxAssistantMessage('unexpected');
        });

        const resAlpha = await env.jimu.ctx.bots.receiveMessage({ bot: 'bot-alpha', text: 'hi-alpha' });
        assert.equal(resAlpha.ok, true);
        assert.equal(resAlpha.reply, 'reply-from-b1-for-alpha');

        const resBeta = await env.jimu.ctx.bots.receiveMessage({ bot: 'bot-beta', text: 'hi-beta' });
        assert.equal(resBeta.ok, true);
        assert.equal(resBeta.reply, 'reply-from-b2-for-beta');

        //M 无 fallbackModels 的 bot-plain 在主模型冷却期内直接报错，不得偷用 bot-alpha/bot-beta 的备用链。
        const resPlain = await env.jimu.ctx.bots.receiveMessage({ bot: 'bot-plain', text: 'hi-plain' });
        assert.equal(resPlain.ok, false);

        //M 同会话从 bot-alpha 切换为 bot-beta 续聊，按新 Bot 备用链切换；再切回 bot-plain 不残留旧链。
        nowMs += 31_000;
        const switchToBeta = await env.jimu.ctx.bots.receiveMessage({
          sessionId: resAlpha.sessionId,
          bot: 'bot-beta',
          text: 'switch-to-beta',
        });
        assert.equal(switchToBeta.ok, true);
        assert.equal(switchToBeta.reply, 'reply-from-b2-for-beta');

        const switchToPlain = await env.jimu.ctx.bots.receiveMessage({
          sessionId: resAlpha.sessionId,
          bot: 'bot-plain',
          text: 'switch-to-plain',
        });
        assert.equal(switchToPlain.ok, false);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '7. P1 Deploy_Portable runtime 布局同步 runtime/docs/architecture-map.html 并仅警告未知用户文件',
    { timeout: 30_000 },
    async () => {
      const tmpRoot = testTmp.createTestTempDir('v0832-deploy-portable');
      try {
        const fakeRepo = path.join(tmpRoot, 'repo');
        const fakeDist = path.join(fakeRepo, 'dist');
        const fakeDocs = path.join(fakeRepo, 'docs');
        const destDir = path.join(tmpRoot, 'portable-dest');

        fs.mkdirSync(fakeDist, { recursive: true });
        fs.mkdirSync(fakeDocs, { recursive: true });
        fs.writeFileSync(path.join(fakeDist, 'jimubots.exe'), 'root-launcher-bin', 'utf8');
        fs.writeFileSync(path.join(fakeDist, 'jimubots-server.exe'), 'runtime-server-bin', 'utf8');
        for (const sub of ['web', 'checklist', 'playground']) {
          const subDir = path.join(fakeDist, sub);
          fs.mkdirSync(subDir, { recursive: true });
          fs.writeFileSync(path.join(subDir, 'index.html'), `<html>${sub}</html>`, 'utf8');
        }
        const archHtmlContent = '<html><body>Architecture Map v0.8</body></html>';
        fs.writeFileSync(path.join(fakeDocs, 'architecture-map.html'), archHtmlContent, 'utf8');

        //M 预置旧引擎残留、受保护数据目录，以及用户自建说明文件与日志目录。
        fs.mkdirSync(path.join(destDir, 'web'), { recursive: true });
        fs.writeFileSync(path.join(destDir, 'web', 'old.js'), 'old', 'utf8');
        fs.writeFileSync(path.join(destDir, 'jimubots-server.exe'), 'old-server', 'utf8');
        fs.mkdirSync(path.join(destDir, 'jimubotsData'), { recursive: true });
        fs.writeFileSync(path.join(destDir, 'jimubotsData', 'keep.db'), 'keep', 'utf8');
        fs.writeFileSync(path.join(destDir, 'USER_NOTES.txt'), 'my custom notes', 'utf8');
        fs.mkdirSync(path.join(destDir, 'my-logs'), { recursive: true });
        fs.writeFileSync(path.join(destDir, 'my-logs', 'debug.log'), 'log', 'utf8');

        const deployResult = deployPortableMod.deployPortable({
          destDir,
          sourceDistDir: fakeDist,
          layout: 'runtime',
          dryRun: false,
          skipMissing: false,
          showHelp: false,
        });

        //M 7a. runtime/docs/architecture-map.html 已同步，旧引擎条目已清理。
        const copiedArchPath = path.join(destDir, 'runtime', 'docs', 'architecture-map.html');
        assert.equal(fs.existsSync(copiedArchPath), true);
        assert.equal(fs.readFileSync(copiedArchPath, 'utf8'), archHtmlContent);
        assert.equal(deployResult.syncedDocs.length, 1);
        assert.equal(fs.existsSync(path.join(destDir, 'web')), false);
        assert.equal(fs.existsSync(path.join(destDir, 'jimubots-server.exe')), false);

        //M 7b. 用户自建文件与数据目录均被保留，仅输出警告而不抛硬错误。
        assert.equal(fs.existsSync(path.join(destDir, 'USER_NOTES.txt')), true);
        assert.equal(fs.existsSync(path.join(destDir, 'my-logs', 'debug.log')), true);
        assert.equal(fs.existsSync(path.join(destDir, 'jimubotsData', 'keep.db')), true);
        assert.equal(deployResult.warnings.length > 0, true);

        //M 7c. 若根目录仍残留白名单内的旧引擎条目（如 jimubots-server.exe），verifyCleanRuntimeRootEntries 仍报错。
        fs.writeFileSync(path.join(destDir, 'jimubots-server.exe'), 'stray-engine', 'utf8');
        assert.throws(() => {
          deployPortableMod.verifyCleanRuntimeRootEntries(destDir);
        }, /jimubots-server\.exe/u);
      } finally {
        testTmp.removeTestTempDir(tmpRoot);
      }
    },
  );
});
