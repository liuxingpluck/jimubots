/**
 * JimuBots v0.8 Phase 2 专项端到端单测：
 * 1. 双令牌分权防自批（SEC-01/SEC-02）：boss_admin（主令牌/本机回环）vs worker_relay（外部协同令牌）；
 *    - worker_relay 严格收口至 /api/relay/*、/api/ctlist/*、/api/checklist/*、/api/decisions*，
 *      访问 /api/bots、/api/message、/api/settings、/api/admin/approval-decide、/api/approvals/:id/decide
 *      或 /api/settings/reload 均被拦截返回 403 SEC-01；
 *    - boss_admin 可正常读写对话、审批与重载配置 200，且 server.worker_token 经 maskSecretKeys 自动脱敏为 '***'；
 * 2. 异步 202 + SSE seq 实时流式推送与断线续传：
 *    - POST /api/message/async 校验入参后立刻返回 202 Accepted（不阻塞等待模型）；
 *    - GET /api/sessions/:id/events 真实 HTTP SSE 流收到 : ping 心跳、id:<seq> trace、session 与 done 并干净断开；
 *    - 支持 ?afterSeq=N 与 Last-Event-ID 断线续传，且客户端断开（close）与插件 dispose 时彻底清理资源。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';
import type { ModelPiTransport } from '../src/plugins/agent-core/index.ts';
import type { TraceEventItem } from '../src/plugins/trace/index.ts';

/** 单个解析后的 SSE 事件帧。 */
interface ParsedSseEvent {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
}

/** 一次完整 SSE 读取汇总结果。 */
interface ParsedSseStreamOutput {
  readonly comments: string[];
  readonly events: ParsedSseEvent[];
  readonly endedCleanly: boolean;
}

/** 构建双令牌（token + worker_token）测试 YAML 配置。 */
function buildDualTokenConfigYaml(options: {
  readonly bossToken: string;
  readonly workerToken: string;
  readonly withExtraBot?: boolean;
  readonly keepMaskedWorker?: boolean;
  readonly sseHeartbeatMs?: number;
}): string {
  let workerTokenLine = `  worker_token: "${options.workerToken}"`;
  if (options.keepMaskedWorker === true) {
    workerTokenLine = '  worker_token: "***"';
  }

  let webApiPluginBlock = '  - web-api';
  if (options.sseHeartbeatMs !== undefined) {
    webApiPluginBlock = [
      '  - name: web-api',
      '    config:',
      `      sseHeartbeatMs: ${String(options.sseHeartbeatMs)}`,
    ].join('\n');
  }

  const extraBots: string[] = [];
  if (options.withExtraBot === true) {
    extraBots.push(
      '  - id: beta',
      '    name: 二号协作机',
      '    model: mock/echo',
      '    workspace: proj',
    );
  }

  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${options.bossToken}"`,
    workerTokenLine,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-dual-token-test',
    '    models:',
    '      - test-v1',
    'bots:',
    '  - id: alpha',
    '    name: 流式测试机',
    '    model: offline-llm/test-v1',
    '    system_prompt: 你是严谨的流式测试助手',
    '    workspace: proj',
    ...extraBots,
    'plugins:',
    '  - db',
    '  - workspaces',
    '  - mock-echo',
    '  - model-pi',
    '  - approval',
    '  - name: trace',
    '    config:',
    '      recordMode: all',
    '  - context-fit',
    webApiPluginBlock,
    '  - bots',
  ].join('\n');
}

/** 创建可控门闩 Promise（用于精确控制异步模型响应时机）。 */
function createDeferredGate(): {
  readonly promise: Promise<void>;
  release(): void;
} {
  let resolveFn!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    release(): void {
      resolveFn();
    },
  };
}

/** 解析单个 SSE 文本块并追加到输出列表。 */
function pushSseBlock(
  rawBlock: string,
  comments: string[],
  events: ParsedSseEvent[],
  onEvent?: (ev: ParsedSseEvent) => void,
): void {
  const normalized = rawBlock.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  let id: string | undefined;
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    if (line.startsWith(':')) {
      comments.push(line.slice(1).trim());
      continue;
    }
    if (line.startsWith('id:')) {
      id = line.slice(3).trim();
      continue;
    }
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) return;

  const rawData = dataLines.join('\n');
  let parsedData: unknown = rawData;
  try {
    parsedData = JSON.parse(rawData);
  } catch {
    // 非 JSON 文本保留原始字符串
  }
  const eventItem: ParsedSseEvent = { id, event: eventName, data: parsedData };
  events.push(eventItem);
  onEvent?.(eventItem);
}

/** 增量读取真实 HTTP SSE 响应流，支持中途条件触发（如断线重连测试）。 */
async function readSseResponseStream(
  response: Response,
  options?: {
    readonly onEvent?: (ev: ParsedSseEvent, allEvents: readonly ParsedSseEvent[]) => void;
    readonly onComment?: (comment: string, allComments: readonly string[]) => void;
    readonly timeoutMs?: number;
  },
): Promise<ParsedSseStreamOutput> {
  assert.notEqual(response.body, null);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const comments: string[] = [];
  const events: ParsedSseEvent[] = [];
  let buffer = '';
  let endedCleanly = false;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const timeoutTimer = setTimeout(() => {
    void reader.cancel('sse_read_timeout');
  }, timeoutMs);
  timeoutTimer.unref();

  try {
    while (true) {
      const readStep = await reader.read();
      if (readStep.done) {
        endedCleanly = true;
        break;
      }
      buffer += decoder.decode(readStep.value, { stream: true });
      buffer = buffer.replaceAll('\r\n', '\n');

      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx >= 0) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        const prevCommentLen = comments.length;
        pushSseBlock(block, comments, events, (ev) => {
          options?.onEvent?.(ev, events);
        });
        for (let idx = prevCommentLen; idx < comments.length; idx += 1) {
          options?.onComment?.(comments[idx], comments);
        }
        sepIdx = buffer.indexOf('\n\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      pushSseBlock(buffer, comments, events, (ev) => {
        options?.onEvent?.(ev, events);
      });
    }
  } catch {
    // AbortController 主动中止时流读取会抛 AbortError，属于预期断线场景
  } finally {
    clearTimeout(timeoutTimer);
    try {
      reader.releaseLock();
    } catch {
      // 忽略释放锁时的状态异常
    }
  }

  return { comments, events, endedCleanly };
}

void test.describe('Phase 2 双令牌分权（boss_admin vs worker_relay）与 SEC-01/SEC-02 防自批', () => {
  void test.it('Security 与 Checks 双令牌核验、requireBossAdmin 拦截及 maskSecretKeys 脱敏', () => {
    const bossToken = 'boss-admin-secret-001';
    const workerToken = 'worker-relay-secret-002';

    // 1. 本机回环始终赋予 boss_admin
    const localAuth = security.verifyRequestAuth({
      remoteAddress: '127.0.0.1',
      authHeader: `Bearer ${workerToken}`,
      tokenHeader: undefined,
      configuredToken: bossToken,
      configuredWorkerToken: workerToken,
    });
    assert.equal(localAuth.verified, true);
    assert.equal(localAuth.isLocal, true);
    assert.equal(localAuth.role, 'boss_admin');
    assert.equal(localAuth.reason, 'local_loopback');

    // 2. 远端主令牌 -> boss_admin
    const remoteBoss = security.verifyRequestAuth({
      remoteAddress: '198.51.100.10',
      authHeader: `Bearer ${bossToken}`,
      tokenHeader: undefined,
      configuredToken: bossToken,
      configuredWorkerToken: workerToken,
    });
    assert.equal(remoteBoss.verified, true);
    assert.equal(remoteBoss.isLocal, false);
    assert.equal(remoteBoss.role, 'boss_admin');
    assert.equal(remoteBoss.reason, 'token_verified');

    // 3. 远端协同令牌 -> worker_relay（支持 Bearer 与 x-jimu-token）
    const remoteWorkerBearer = security.verifyRequestAuth({
      remoteAddress: '198.51.100.10',
      authHeader: `Bearer ${workerToken}`,
      tokenHeader: undefined,
      configuredToken: bossToken,
      configuredWorkerToken: workerToken,
    });
    assert.equal(remoteWorkerBearer.verified, true);
    assert.equal(remoteWorkerBearer.isLocal, false);
    assert.equal(remoteWorkerBearer.role, 'worker_relay');
    assert.equal(remoteWorkerBearer.reason, 'worker_token_verified');

    const remoteWorkerHeader = security.verifyRequestAuth({
      remoteAddress: '198.51.100.10',
      authHeader: undefined,
      tokenHeader: workerToken,
      configuredToken: bossToken,
      configuredWorkerToken: workerToken,
    });
    assert.equal(remoteWorkerHeader.verified, true);
    assert.equal(remoteWorkerHeader.role, 'worker_relay');

    // 4. 若主令牌与协同令牌误配为同值，主令牌优先（boss_admin），绝不误降级
    const sameTokenAuth = security.verifyRequestAuth({
      remoteAddress: '198.51.100.10',
      authHeader: `Bearer ${bossToken}`,
      tokenHeader: undefined,
      configuredToken: bossToken,
      configuredWorkerToken: bossToken,
    });
    assert.equal(sameTokenAuth.role, 'boss_admin');

    // 5. 未核验 / 错令牌 -> anonymous
    const badAuth = security.verifyRequestAuth({
      remoteAddress: '198.51.100.10',
      authHeader: 'Bearer invalid-xyz',
      tokenHeader: undefined,
      configuredToken: bossToken,
      configuredWorkerToken: workerToken,
    });
    assert.equal(badAuth.verified, false);
    assert.equal(badAuth.role, 'anonymous');
    assert.equal(badAuth.reason, 'invalid_token');

    const unsetAuth = security.verifyRequestAuth({
      remoteAddress: '198.51.100.10',
      authHeader: undefined,
      tokenHeader: undefined,
      configuredToken: '',
      configuredWorkerToken: '',
    });
    assert.equal(unsetAuth.verified, false);
    assert.equal(unsetAuth.role, 'anonymous');
    assert.equal(unsetAuth.reason, 'remote_token_unset');

    // 6. requireBossAdmin / decideApproval / assertConfigWriteAllowed 强制拦死 worker_relay（403 SEC-01）
    assert.doesNotThrow(() => security.requireVerified(remoteWorkerBearer));
    assert.throws(() => security.requireBossAdmin(remoteWorkerBearer), (err: unknown) => {
      return err instanceof security.SecurityError && err.code === 'SEC-01' && err.statusCode === 403;
    });
    assert.throws(
      () =>
        security.decideApproval(remoteWorkerBearer, {
          kind: 'command',
          requestId: 'apr_self_1',
          approve: true,
          trustedIp: true,
        }),
      (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-01' && err.statusCode === 403,
    );
    assert.throws(
      () => security.assertConfigWriteAllowed(remoteWorkerBearer, 'bots'),
      (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-01' && err.statusCode === 403,
    );
    assert.throws(
      () => security.assertConfigWriteAllowed(remoteWorkerBearer, 'settings'),
      (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-01' && err.statusCode === 403,
    );

    // 7. boss_admin 可正常审批与改写非 server 配置，但改 server 仍受 SEC-02 本机限制
    assert.doesNotThrow(() => security.requireBossAdmin(remoteBoss));
    const decided = security.decideApproval(remoteBoss, {
      kind: 'command',
      requestId: 'apr_boss_1',
      approve: true,
    });
    assert.equal(decided.approved, true);
    assert.doesNotThrow(() => security.assertConfigWriteAllowed(remoteBoss, 'bots'));
    assert.throws(
      () => security.assertConfigWriteAllowed(remoteBoss, 'server'),
      (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-02' && err.statusCode === 403,
    );

    // 8. Checks server.worker_token 映射与 maskSecretKeys 自动脱敏
    const parsedCfg = checks.checkYamlConfig({
      server: {
        host: '127.0.0.1',
        port: 0,
        token: bossToken,
        worker_token: workerToken,
      },
    });
    assert.equal(parsedCfg.server.token, bossToken);
    assert.equal(parsedCfg.server.workerToken, workerToken);
    const serveOpts = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, parsedCfg);
    assert.equal(serveOpts.workerToken, workerToken);

    const masked = security.maskSecretKeys({
      server: {
        host: '127.0.0.1',
        port: 30186,
        token: bossToken,
        worker_token: workerToken,
      },
    }) as { server: { token: string; worker_token: string } };
    assert.equal(masked.server.token, '***');
    assert.equal(masked.server.worker_token, '***');
  });

  void test.it(
    '全栈 HTTP 双令牌分权：worker_relay 访问非协同接口/审批/重载必拦 403 SEC-01，boss_admin 放行 200',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s4-dualtok-');
      const bossToken = 'boss-admin-http-888';
      const workerToken = 'worker-relay-http-777';
      const configPath = path.join(tmpDir, 'config.yaml');
      const initialYaml = buildDualTokenConfigYaml({ bossToken, workerToken });
      fs.writeFileSync(configPath, initialYaml, 'utf8');

      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          // 为 approval 路由挂接统一测试异常转换确保 ApprovalHttpError 兼容（Approval 通过 Server 统一映射 SecurityError）
          const fastify = jimu.server?.getFastify();
          assert.notEqual(fastify, undefined);
          if (fastify === undefined) return;

          // 确保 model-pi 离线执行不联网
          jimu.ctx.modelPi.setTransport(() => piAi.fauxAssistantMessage('dual-token-ok'));

          // 1. worker_relay 访问非协同接口（/api/bots、/api/admin/verify-check、/api/message、/api/settings）一律 403 SEC-01
          const workerBotsRes = await fastify.inject({
            method: 'GET',
            url: '/api/bots',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerBotsRes.statusCode, 403);
          assert.equal((JSON.parse(workerBotsRes.body) as { code: string }).code, 'SEC-01');

          const workerVerifyRes = await fastify.inject({
            method: 'POST',
            url: '/api/admin/verify-check',
            remoteAddress: '198.51.100.88',
            headers: { 'x-jimu-token': workerToken },
          });
          assert.equal(workerVerifyRes.statusCode, 403);
          assert.equal((JSON.parse(workerVerifyRes.body) as { code: string }).code, 'SEC-01');

          const workerMsgRes = await fastify.inject({
            method: 'POST',
            url: '/api/message',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: { bot: 'alpha', text: 'worker hello' },
          });
          assert.equal(workerMsgRes.statusCode, 403);
          assert.equal((JSON.parse(workerMsgRes.body) as { code: string }).code, 'SEC-01');

          const workerSettingsRes = await fastify.inject({
            method: 'GET',
            url: '/api/settings',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerSettingsRes.statusCode, 403);
          assert.equal((JSON.parse(workerSettingsRes.body) as { code: string }).code, 'SEC-01');

          // 1b. boss_admin 令牌覆盖原有业务成功路径（200）且脱敏掩码完整
          const botsRes = await fastify.inject({
            method: 'GET',
            url: '/api/bots',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(botsRes.statusCode, 200);

          const verifyCheckRes = await fastify.inject({
            method: 'POST',
            url: '/api/admin/verify-check',
            remoteAddress: '198.51.100.88',
            headers: { 'x-jimu-token': bossToken },
          });
          assert.equal(verifyCheckRes.statusCode, 200);
          const verifyJson = JSON.parse(verifyCheckRes.body) as { ok: boolean; role: string; reason: string };
          assert.equal(verifyJson.ok, true);
          assert.equal(verifyJson.role, 'boss_admin');
          assert.equal(verifyJson.reason, 'token_verified');

          const msgRes = await fastify.inject({
            method: 'POST',
            url: '/api/message',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: { bot: 'alpha', text: 'boss hello' },
          });
          assert.equal(msgRes.statusCode, 200);

          const settingsRes = await fastify.inject({
            method: 'GET',
            url: '/api/settings',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(settingsRes.statusCode, 200);
          assert.equal(settingsRes.body.includes(workerToken), false);
          assert.equal(settingsRes.body.includes(bossToken), false);
          const settingsJson = JSON.parse(settingsRes.body) as {
            settings: { server: { token: string; worker_token: string } };
          };
          assert.equal(settingsJson.settings.server.token, '***');
          assert.equal(settingsJson.settings.server.worker_token, '***');

          // 2. worker_relay 试图调用 POST /api/admin/approval-decide -> 必被拦死 403 SEC-01
          const workerAdminDecide = await fastify.inject({
            method: 'POST',
            url: '/api/admin/approval-decide',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: { kind: 'command', requestId: 'req_1', approve: true, trustedIp: true },
          });
          assert.equal(workerAdminDecide.statusCode, 403);
          const workerAdminJson = JSON.parse(workerAdminDecide.body) as { ok: boolean; code: string };
          assert.equal(workerAdminJson.ok, false);
          assert.equal(workerAdminJson.code, 'SEC-01');

          // 3. worker_relay 试图调用真实审批插件 POST /api/approvals/:id/decide -> 必被拦死 403 SEC-01 且工单保持 pending
          const approvalPromise = jimu.ctx.approval.requestApproval({
            kind: 'exec',
            summary: '执行危险命令',
            detail: 'npm test',
            sessionId: 'ses-dual-apr',
            botId: 'alpha',
            workspace: 'proj',
            timeoutMs: 10_000,
          });
          await new Promise((resolve) => setTimeout(resolve, 25));
          const pendingApprovals = jimu.ctx.approval.listApprovals({ status: 'pending' });
          assert.equal(pendingApprovals.length, 1);
          const pendingId = pendingApprovals[0].id;

          const workerPluginDecide = await fastify.inject({
            method: 'POST',
            url: `/api/approvals/${pendingId}/decide`,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: { approve: true, trustedIp: true, note: 'worker self-approve attempt' },
          });
          assert.equal(workerPluginDecide.statusCode, 403);
          const workerPluginJson = JSON.parse(workerPluginDecide.body) as { ok: boolean; code: string };
          assert.equal(workerPluginJson.ok, false);
          assert.equal(workerPluginJson.code, 'SEC-01');
          assert.equal(jimu.ctx.approval.getApproval({ requestId: pendingId })?.status, 'pending');

          // 4. worker_relay 试图调用 POST /api/settings/reload 改配置 -> 必被拦死 403 SEC-01
          const nextYaml = buildDualTokenConfigYaml({
            bossToken,
            workerToken,
            withExtraBot: true,
            keepMaskedWorker: true,
          });
          const workerReloadRes = await fastify.inject({
            method: 'POST',
            url: '/api/settings/reload',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: { yaml: nextYaml },
          });
          assert.equal(workerReloadRes.statusCode, 403);
          const workerReloadJson = JSON.parse(workerReloadRes.body) as { ok: boolean; code: string };
          assert.equal(workerReloadJson.ok, false);
          assert.equal(workerReloadJson.code, 'SEC-01');
          assert.equal(jimu.ctx.bots.listBots().length, 1);

          // 5. boss_admin 令牌可正常审批两个端点（200）并完成挂起审批
          const bossAdminDecide = await fastify.inject({
            method: 'POST',
            url: '/api/admin/approval-decide',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: { kind: 'command', requestId: 'req_boss', approve: true },
          });
          assert.equal(bossAdminDecide.statusCode, 200);

          const bossPluginDecide = await fastify.inject({
            method: 'POST',
            url: `/api/approvals/${pendingId}/decide`,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: { approve: true, note: '老板人工批准' },
          });
          assert.equal(bossPluginDecide.statusCode, 200);
          const settledApproval = await approvalPromise;
          assert.equal(settledApproval.approved, true);
          assert.equal(settledApproval.status, 'approved');

          // 6. boss_admin 可正常重载非 server 配置（200），且 worker_token: '***' 在磁盘被安全回填，重载后仍生效
          const bossReloadRes = await fastify.inject({
            method: 'POST',
            url: '/api/settings/reload',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: { yaml: nextYaml },
          });
          assert.equal(bossReloadRes.statusCode, 200);
          assert.equal(jimu.ctx.bots.listBots().length, 2);
          const diskAfterReload = fs.readFileSync(configPath, 'utf8');
          assert.equal(diskAfterReload.includes(workerToken), true);
          assert.equal(diskAfterReload.includes('worker_token: "***"'), false);

          // 重载后 worker_relay 令牌依然被识别（非 401）且仍被严格隔离在协同白名单外（/api/bots 与 /api/settings/reload 返回 403 SEC-01）
          const workerPostReloadBots = await fastify.inject({
            method: 'GET',
            url: '/api/bots',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerPostReloadBots.statusCode, 403);
          assert.equal((JSON.parse(workerPostReloadBots.body) as { code: string }).code, 'SEC-01');

          const bossPostReloadBots = await fastify.inject({
            method: 'GET',
            url: '/api/bots',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(bossPostReloadBots.statusCode, 200);

          // 远端 boss_admin 企图修改 server.worker_token 仍被 SEC-02 拦死 403
          const remoteChangeWorkerToken = await fastify.inject({
            method: 'POST',
            url: '/api/settings/reload',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: {
              yaml: buildDualTokenConfigYaml({ bossToken, workerToken: 'tampered-worker-token' }),
            },
          });
          assert.equal(remoteChangeWorkerToken.statusCode, 403);
          const tamperJson = JSON.parse(remoteChangeWorkerToken.body) as { code: string };
          assert.equal(tamperJson.code, 'SEC-02');
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});

void test.describe('Phase 2 异步 202 + SSE seq 实时流式推送与断线续传', () => {
  void test.it(
    'POST /api/message/async 秒回 202，真实 HTTP SSE 收到心跳/trace/session/done，支持 ?afterSeq= 与 Last-Event-ID 续传',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s4-sse-stream-');
      const bossToken = 'boss-sse-token-111';
      const workerToken = 'worker-sse-token-222';
      const yamlCfg = buildDualTokenConfigYaml({
        bossToken,
        workerToken,
        sseHeartbeatMs: 30,
      });

      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlCfg,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const port = jimu.server?.getPort() ?? 0;
          assert.equal(port > 0, true);
          const baseUrl = `http://127.0.0.1:${port}`;

          // 1. 构造可控延迟的两步工具调用 transport，验证 202 绝不阻塞等待模型完成
          const step1Gate = createDeferredGate();
          const step2Gate = createDeferredGate();
          const gatedTransport: ModelPiTransport = async (input) => {
            const lastMsg = input.context.messages[input.context.messages.length - 1];
            if (lastMsg !== undefined && lastMsg.role === 'toolResult') {
              await step2Gate.promise;
              const firstPart = lastMsg.content[0];
              let toolOut = '';
              if (firstPart !== undefined && firstPart.type === 'text') {
                toolOut = firstPart.text;
              }
              return piAi.fauxAssistantMessage(`async-final:${toolOut}`);
            }

            await step1Gate.promise;
            return piAi.fauxAssistantMessage(
              [
                piAi.fauxText('正在调用异步工具'),
                piAi.fauxToolCall('echo_upper', { text: 'sse stream' }, { id: 'async_call_1' }),
              ],
              { stopReason: 'toolUse' },
            );
          };
          jimu.ctx.modelPi.setTransport(gatedTransport);

          const tStart = Date.now();
          const asyncRes = await fetch(`${baseUrl}/api/message/async`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              connection: 'close',
            },
            body: JSON.stringify({
              bot: 'alpha',
              text: '请执行异步流式测试',
              from: 'mobile-client',
            }),
          });
          const asyncElapsedMs = Date.now() - tStart;
          assert.equal(asyncRes.status, 202);
          assert.equal(asyncElapsedMs < 500, true);
          const asyncJson = (await asyncRes.json()) as {
            ok: boolean;
            accepted: boolean;
            sessionId: string;
            botId: string;
            botName: string;
            status: string;
          };
          assert.equal(asyncJson.ok, true);
          assert.equal(asyncJson.accepted, true);
          assert.equal(asyncJson.sessionId.startsWith('ses_'), true);
          assert.equal(asyncJson.botId, 'alpha');
          assert.equal(asyncJson.botName, '流式测试机');
          assert.equal(asyncJson.status, 'running');

          const targetSessionId = asyncJson.sessionId;

          // 模型尚未放行前，GET /api/sessions/:id 即可查到 running 状态
          const midCheckRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, {
            headers: { connection: 'close' },
          });
          assert.equal(midCheckRes.status, 200);
          const midCheckJson = (await midCheckRes.json()) as {
            ok: boolean;
            session: { id: string; state: string };
          };
          assert.equal(midCheckJson.ok, true);
          assert.equal(midCheckJson.session.state, 'running');

          // 2. 在模型仍阻塞时建立真实 HTTP SSE 长连接，并先等待收到 : ping 心跳
          const sseRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}/events`, {
            headers: { connection: 'close' },
          });
          assert.equal(sseRes.status, 200);
          assert.match(sseRes.headers.get('content-type') ?? '', /^text\/event-stream/u);

          let releasedByPing = false;
          const streamPromise = readSseResponseStream(sseRes, {
            onComment(comment) {
              if (comment === 'ping' && !releasedByPing) {
                releasedByPing = true;
                step1Gate.release();
                setTimeout(() => {
                  step2Gate.release();
                }, 40);
              }
            },
          });

          // 兜底防超时：若心跳尚未触发则 300ms 后强制放行
          const fallbackTimer = setTimeout(() => {
            if (!releasedByPing) {
              releasedByPing = true;
              step1Gate.release();
              step2Gate.release();
            }
          }, 300);
          fallbackTimer.unref();

          const fullStream = await streamPromise;
          clearTimeout(fallbackTimer);

          assert.equal(fullStream.endedCleanly, true);
          assert.equal(fullStream.comments.includes('ping'), true);

          const traceEvents = fullStream.events.filter((ev) => ev.event === 'trace');
          const sessionEvents = fullStream.events.filter((ev) => ev.event === 'session');
          const doneEvents = fullStream.events.filter((ev) => ev.event === 'done');

          assert.equal(traceEvents.length >= 6, true);
          assert.equal(sessionEvents.length >= 1, true);
          assert.equal(doneEvents.length, 1);

          // 验证每条 trace 事件均带严格递增整数 id: <seq> 且内容归属当前会话
          const allSeqs: number[] = [];
          const traceNames: string[] = [];
          for (const ev of traceEvents) {
            assert.notEqual(ev.id, undefined);
            const numericId = Number(ev.id);
            assert.equal(Number.isInteger(numericId) && numericId > 0, true);
            const item = ev.data as TraceEventItem;
            assert.equal(item.seq, numericId);
            assert.equal(item.sessionId, targetSessionId);
            allSeqs.push(item.seq);
            traceNames.push(item.eventName);
          }
          for (let i = 1; i < allSeqs.length; i += 1) {
            assert.equal(allSeqs[i] > allSeqs[i - 1], true);
          }
          assert.equal(traceNames.includes('session/before-model'), true);
          assert.equal(traceNames.includes('session/before-tool'), true);
          assert.equal(traceNames.includes('session/after-tool'), true);
          assert.equal(traceNames.includes('session/change'), true);

          // 验证终态 session 与 done 载荷
          const lastSessionPayload = sessionEvents[sessionEvents.length - 1].data as {
            sessionId: string;
            state: string;
            reply: string;
          };
          assert.equal(lastSessionPayload.sessionId, targetSessionId);
          assert.equal(lastSessionPayload.state, 'done');

          const donePayload = doneEvents[0].data as {
            ok: boolean;
            sessionId: string;
            state: string;
            status: string;
            reply: string;
            messageId?: string;
            turnNodeId?: string;
          };
          assert.equal(donePayload.ok, true);
          assert.equal(donePayload.sessionId, targetSessionId);
          assert.equal(donePayload.state, 'done');
          assert.equal(donePayload.status, 'done');
          assert.equal(donePayload.reply, 'async-final:UPPER:SSE STREAM');
          assert.equal(typeof donePayload.messageId === 'string' && donePayload.messageId.length > 0, true);
          assert.equal(typeof donePayload.turnNodeId === 'string' && donePayload.turnNodeId.length > 0, true);

          // 3. 验证 ?afterSeq=N 与 Last-Event-ID 断线续传：只补推 seq > N 的增量事件，且干净关闭
          const midIdx = Math.floor(allSeqs.length / 2);
          const cursorSeq = allSeqs[midIdx];
          const expectedTailSeqs = allSeqs.slice(midIdx + 1);
          assert.equal(expectedTailSeqs.length >= 1, true);

          const resumeQueryRes = await fetch(
            `${baseUrl}/api/sessions/${targetSessionId}/events?afterSeq=${String(cursorSeq)}`,
            { headers: { connection: 'close' } },
          );
          assert.equal(resumeQueryRes.status, 200);
          const resumeQueryOut = await readSseResponseStream(resumeQueryRes);
          assert.equal(resumeQueryOut.endedCleanly, true);
          const resumedSeqs = resumeQueryOut.events
            .filter((ev) => ev.event === 'trace')
            .map((ev) => (ev.data as TraceEventItem).seq);
          assert.deepEqual(resumedSeqs, expectedTailSeqs);
          assert.equal(resumeQueryOut.events.some((ev) => ev.event === 'session'), true);
          assert.equal(resumeQueryOut.events.some((ev) => ev.event === 'done'), true);

          const resumeHeaderRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}/events`, {
            headers: {
              'last-event-id': String(cursorSeq),
              connection: 'close',
            },
          });
          assert.equal(resumeHeaderRes.status, 200);
          const resumeHeaderOut = await readSseResponseStream(resumeHeaderRes);
          assert.equal(resumeHeaderOut.endedCleanly, true);
          const headerResumedSeqs = resumeHeaderOut.events
            .filter((ev) => ev.event === 'trace')
            .map((ev) => (ev.data as TraceEventItem).seq);
          assert.deepEqual(headerResumedSeqs, expectedTailSeqs);
          assert.equal(resumeHeaderOut.events.some((ev) => ev.event === 'done'), true);

          // 4. 真实运行中途断线 -> 后台继续跑完 -> 带着断线前最后一个 seq 重连续传全部剩余事件
          const liveGate1 = createDeferredGate();
          const liveGate2 = createDeferredGate();
          jimu.ctx.modelPi.setTransport(async (input) => {
            const lastMsg = input.context.messages[input.context.messages.length - 1];
            if (lastMsg !== undefined && lastMsg.role === 'toolResult') {
              await liveGate2.promise;
              return piAi.fauxAssistantMessage('reconnected-final');
            }
            await liveGate1.promise;
            return piAi.fauxAssistantMessage(
              [piAi.fauxToolCall('echo_upper', { text: 'reconnect' }, { id: 'live_call_1' })],
              { stopReason: 'toolUse' },
            );
          });

          const liveAsyncRes = await fetch(`${baseUrl}/api/message/async`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', connection: 'close' },
            body: JSON.stringify({ bot: 'alpha', text: '测试运行中途断线重连' }),
          });
          assert.equal(liveAsyncRes.status, 202);
          const liveAsyncJson = (await liveAsyncRes.json()) as { sessionId: string };
          const liveSessionId = liveAsyncJson.sessionId;

          const abortFirstConn = new AbortController();
          const firstConnRes = await fetch(`${baseUrl}/api/sessions/${liveSessionId}/events`, {
            signal: abortFirstConn.signal,
            headers: { connection: 'close' },
          });
          assert.equal(firstConnRes.status, 200);

          let firstCutSeq = 0;
          let seenTraceCount = 0;
          liveGate1.release();
          const firstConnOut = await readSseResponseStream(firstConnRes, {
            onEvent(ev) {
              if (ev.event === 'trace') {
                seenTraceCount += 1;
                firstCutSeq = Number(ev.id);
                if (seenTraceCount >= 2) {
                  abortFirstConn.abort();
                }
              }
            },
          });
          assert.equal(firstConnOut.endedCleanly, false);
          assert.equal(firstCutSeq > 0, true);

          // 放行第二步，并用 ?afterSeq=firstCutSeq 重连收齐尾部所有事件与 done
          liveGate2.release();
          const secondConnRes = await fetch(
            `${baseUrl}/api/sessions/${liveSessionId}/events?afterSeq=${String(firstCutSeq)}`,
            { headers: { connection: 'close' } },
          );
          assert.equal(secondConnRes.status, 200);
          const secondConnOut = await readSseResponseStream(secondConnRes);
          assert.equal(secondConnOut.endedCleanly, true);
          const secondTraceSeqs = secondConnOut.events
            .filter((ev) => ev.event === 'trace')
            .map((ev) => Number(ev.id));
          assert.equal(secondTraceSeqs.length >= 1, true);
          for (const seq of secondTraceSeqs) {
            assert.equal(seq > firstCutSeq, true);
          }
          const reconnectDone = secondConnOut.events.find((ev) => ev.event === 'done');
          assert.notEqual(reconnectDone, undefined);
          const reconnectDoneData = reconnectDone?.data as { ok: boolean; reply: string };
          assert.equal(reconnectDoneData.ok, true);
          assert.equal(reconnectDoneData.reply, 'reconnected-final');
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    'SSE 鉴权、参数/404 守卫、模型失败终态推送及 dispose 零泄漏关闭',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s4-sse-guard-');
      const bossToken = 'boss-guard-token-333';
      const workerToken = 'worker-guard-token-444';
      const yamlCfg = buildDualTokenConfigYaml({
        bossToken,
        workerToken,
        sseHeartbeatMs: 40,
      });

      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlCfg,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        let shouldCloseNormally = true;
        try {
          const fastify = jimu.server?.getFastify();
          assert.notEqual(fastify, undefined);
          if (fastify === undefined) return;

          // 1. 远端无令牌访问 /api/message/async 与 /api/sessions/:id/events 一律 401 SEC-01
          const unauthAsync = await fastify.inject({
            method: 'POST',
            url: '/api/message/async',
            remoteAddress: '198.51.100.50',
            payload: { text: 'unauthorized' },
          });
          assert.equal(unauthAsync.statusCode, 401);

          const unauthEvents = await fastify.inject({
            method: 'GET',
            url: '/api/sessions/any/events',
            remoteAddress: '198.51.100.50',
          });
          assert.equal(unauthEvents.statusCode, 401);

          // 2. 坏参 / 不存在会话 / 非法工作区校验
          const emptyTextAsync = await fastify.inject({
            method: 'POST',
            url: '/api/message/async',
            remoteAddress: '127.0.0.1',
            payload: { text: '   ' },
          });
          assert.equal(emptyTextAsync.statusCode, 400);

          const badWsAsync = await fastify.inject({
            method: 'POST',
            url: '/api/message/async',
            remoteAddress: '127.0.0.1',
            payload: { text: 'hi', workspace: 'missing_ws' },
          });
          assert.equal(badWsAsync.statusCode, 404);

          const missingEvents = await fastify.inject({
            method: 'GET',
            url: '/api/sessions/nonexistent_ses/events',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(missingEvents.statusCode, 404);

          const badAfterSeq = await fastify.inject({
            method: 'GET',
            url: '/api/sessions/nonexistent_ses/events?afterSeq=not-a-num',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(badAfterSeq.statusCode, 400);

          // 3. worker_relay 调 /api/message/async 与 /events 拦 403 SEC-01；boss_admin 202+200 推 failed 终态
          jimu.ctx.modelPi.setTransport(() =>
            piAi.fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'mock upstream 503' }),
          );

          const port = jimu.server?.getPort() ?? 0;
          const baseUrl = `http://127.0.0.1:${port}`;
          const workerAsyncInject = await fastify.inject({
            method: 'POST',
            url: '/api/message/async',
            remoteAddress: '198.51.100.50',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: { bot: 'alpha', text: 'trigger upstream err' },
          });
          assert.equal(workerAsyncInject.statusCode, 403);
          assert.equal((JSON.parse(workerAsyncInject.body) as { code: string }).code, 'SEC-01');

          const bossAsyncInject = await fastify.inject({
            method: 'POST',
            url: '/api/message/async',
            remoteAddress: '198.51.100.50',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: { bot: 'alpha', text: 'trigger upstream err' },
          });
          assert.equal(bossAsyncInject.statusCode, 202);
          const bossAsyncJson = JSON.parse(bossAsyncInject.body) as { sessionId: string };

          // 等后台任务收敛后先验证 worker_relay 无法读 /events (403 SEC-01)，再由 boss_admin 令牌经 inject 访问 /events（推 failed 终态）
          await new Promise((resolve) => setTimeout(resolve, 120));
          const workerEventsInject = await fastify.inject({
            method: 'GET',
            url: `/api/sessions/${bossAsyncJson.sessionId}/events`,
            remoteAddress: '198.51.100.50',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerEventsInject.statusCode, 403);
          assert.equal((JSON.parse(workerEventsInject.body) as { code: string }).code, 'SEC-01');

          const bossEventsInject = await fastify.inject({
            method: 'GET',
            url: `/api/sessions/${bossAsyncJson.sessionId}/events`,
            remoteAddress: '198.51.100.50',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(bossEventsInject.statusCode, 200);
          assert.match(bossEventsInject.headers['content-type'] ?? '', /^text\/event-stream/u);
          assert.match(bossEventsInject.body, /event: session/u);
          assert.match(bossEventsInject.body, /event: done/u);
          assert.match(bossEventsInject.body, /"state":"failed"/u);

          // 4. 插件 dispose 时仍有挂起 SSE 连接：必须立即清理全部定时器与流并干净结束，绝不挂死 close()
          const hungGate = createDeferredGate();
          jimu.ctx.modelPi.setTransport(async () => {
            await hungGate.promise;
            return piAi.fauxAssistantMessage('after-dispose');
          });

          const hungAsyncRes = await fetch(`${baseUrl}/api/message/async`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', connection: 'close' },
            body: JSON.stringify({ bot: 'alpha', text: 'hold until dispose' }),
          });
          assert.equal(hungAsyncRes.status, 202);
          const hungAsyncJson = (await hungAsyncRes.json()) as { sessionId: string };

          const hungSseRes = await fetch(`${baseUrl}/api/sessions/${hungAsyncJson.sessionId}/events`, {
            headers: { connection: 'close' },
          });
          assert.equal(hungSseRes.status, 200);
          const hungStreamPromise = readSseResponseStream(hungSseRes);

          // 主动调用 jimu.close() 触发 WebApiService.dispose()，随后放行 hungGate 防后台悬空
          shouldCloseNormally = false;
          await jimu.close();
          hungGate.release();
          const hungStreamOut = await hungStreamPromise;
          assert.equal(hungStreamOut.endedCleanly, true);
        } finally {
          if (shouldCloseNormally) {
            await jimu.close();
          }
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});

void test.describe('SEC-01 优雅退出接口 POST /api/admin/shutdown', () => {
  void test.it(
    '远端无令牌 401 SEC-01、worker_relay 403 SEC-01，boss_admin 与本机 127.0.0.1/::1 放行 200 并异步触发 1 次停机回调',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s4-shutdown-');
      const bossToken = 'boss-shutdown-token-555';
      const workerToken = 'worker-shutdown-token-666';
      const yamlCfg = buildDualTokenConfigYaml({ bossToken, workerToken });

      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlCfg,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const fastify = jimu.server?.getFastify();
          assert.notEqual(fastify, undefined);
          if (fastify === undefined) return;

          // 1. 未挂载 shutdownHandler 时（纯路由场景）本机 127.0.0.1 返回 200 且 shuttingDown=false，不误杀进程
          const unmountedLocal = await fastify.inject({
            method: 'POST',
            url: '/api/admin/shutdown',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(unmountedLocal.statusCode, 200);
          assert.deepEqual(JSON.parse(unmountedLocal.body), {
            ok: true,
            shuttingDown: false,
            version: serverMod.APP_VERSION,
            role: 'boss_admin',
          });

          // 2. 挂载 shutdownHandler：远端无令牌 -> 401 SEC-01，不触发回调
          let remoteShutdownCalls = 0;
          const remoteGate = createDeferredGate();
          jimu.server?.setShutdownHandler(async () => {
            remoteShutdownCalls += 1;
            remoteGate.release();
          });

          const unauthRes = await fastify.inject({
            method: 'POST',
            url: '/api/admin/shutdown',
            remoteAddress: '198.51.100.88',
          });
          assert.equal(unauthRes.statusCode, 401);
          const unauthJson = JSON.parse(unauthRes.body) as { ok: boolean; code: string };
          assert.equal(unauthJson.ok, false);
          assert.equal(unauthJson.code, 'SEC-01');

          // 3. 远端带 worker_relay 令牌 -> 403 SEC-01，不触发回调
          const workerRes = await fastify.inject({
            method: 'POST',
            url: '/api/admin/shutdown',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerRes.statusCode, 403);
          const workerJson = JSON.parse(workerRes.body) as { ok: boolean; code: string };
          assert.equal(workerJson.ok, false);
          assert.equal(workerJson.code, 'SEC-01');
          await new Promise((resolve) => setTimeout(resolve, 140));
          assert.equal(remoteShutdownCalls, 0);

          // 4. 远端带 boss_admin 令牌 -> 200 且异步触发 shutdownHandler 回调 1 次
          const bossRes = await fastify.inject({
            method: 'POST',
            url: '/api/admin/shutdown',
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(bossRes.statusCode, 200);
          assert.deepEqual(JSON.parse(bossRes.body), {
            ok: true,
            shuttingDown: true,
            version: serverMod.APP_VERSION,
            role: 'boss_admin',
          });
          await remoteGate.promise;
          await new Promise((resolve) => setTimeout(resolve, 30));
          assert.equal(remoteShutdownCalls, 1);

          // 5. 本机 127.0.0.1 真实 HTTP 请求免令牌 -> 200 且异步触发 shutdownHandler 回调 1 次
          let localShutdownCalls = 0;
          const localGate = createDeferredGate();
          jimu.server?.setShutdownHandler(() => {
            localShutdownCalls += 1;
            localGate.release();
          });

          const port = jimu.server?.getPort() ?? 0;
          assert.equal(port > 0, true);
          const localHttpRes = await fetch(`http://127.0.0.1:${port}/api/admin/shutdown`, {
            method: 'POST',
            headers: { connection: 'close' },
          });
          assert.equal(localHttpRes.status, 200);
          const localHttpJson = (await localHttpRes.json()) as Record<string, unknown>;
          assert.deepEqual(localHttpJson, {
            ok: true,
            shuttingDown: true,
            version: serverMod.APP_VERSION,
            role: 'boss_admin',
          });
          await localGate.promise;
          await new Promise((resolve) => setTimeout(resolve, 30));
          assert.equal(localShutdownCalls, 1);

          // 6. 清除回调后本机 ::1 免令牌仍返回 200 且 shuttingDown=false
          jimu.server?.setShutdownHandler(undefined);
          const ipv6Local = await fastify.inject({
            method: 'POST',
            url: '/api/admin/shutdown',
            remoteAddress: '::1',
          });
          assert.equal(ipv6Local.statusCode, 200);
          assert.deepEqual(JSON.parse(ipv6Local.body), {
            ok: true,
            shuttingDown: false,
            version: serverMod.APP_VERSION,
            role: 'boss_admin',
          });
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
