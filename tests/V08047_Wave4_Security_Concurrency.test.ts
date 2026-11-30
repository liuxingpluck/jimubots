/**
 * v0.8.047 Wave 4 红队安全、并发与架构守卫专项回归测试（全量覆盖 P0-1/P0-2/P0-3(R1)/R2/R6/T0/T1/C3-C6/H1/G1-G2）：
 * 1. P0-1 多租户会话与工作区 Fail-Closed 隔离（GET /api/sessions 列表过滤、单会话读写/SSE/stop 403、
 *    POST /api/message & /async 防劫持与工作区白名单拦截、Bots.bindSessionWorkspace 防越界切工作区）；
 * 2. P0-2 Relay HTTP 角色锁（member/guest 全部 403、worker_relay 回执强制匹配 workerId）；
 * 3. P0-3/R1 + R2 + R6（ReplyAck 跨工作区 Relay 零泄露、独立 relay_<id> 严控、设置写仅 boss_admin、SQLite 二级索引落地）；
 * 4. T0 + T1（SSE 严禁向 guest 推送 event: trace / blobHash；trace DELETE 仅限 boss_admin、跨工作区/管理员轨迹 403）；
 * 5. C3/C4/C5/C6（并发回复与 alsoCloseIds 不双重递减、跨会话 alsoCloseIds 不卡死、POST /stop 清卡死挂单）；
 * 6. H1（Bots.syncBotsFromConfig 原子替换：坏配置抛错绝不半截清空有效机器人名单）；
 * 7. G1/G2（Guard_Plugin_Contracts 精准捕获 export * from / export { x } from / 动态 import() 跨插件值导入）。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as piAi from '@earendil-works/pi-ai';
import * as guardMod from '../scripts/Guard_Plugin_Contracts.ts';
import * as mainMod from '../src/Main.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import type {} from '../src/plugins/agent-core/index.ts';
import type {} from '../src/plugins/auth/index.ts';
import type {} from '../src/plugins/collab/index.ts';
import type {} from '../src/plugins/trace/index.ts';
import type {} from '../src/plugins/web-api/index.ts';
import * as testTmp from './TestTmp.ts';

/** 隔离全栈测试环境句柄。 */
interface Wave4TestEnv {
  readonly jimu: mainMod.JimuApp;                   /** Cordis 主应用实例 */
  readonly httpServer: serverMod.JimuHttpServer;    /** Fastify HTTP 服务实例 */
  readonly baseUrl: string;                         /** 监听基础地址 */
  close(): Promise<void>;                           /** 优雅关闭与释放资源回调 */
}

/**
 * 构造覆盖多工作区、双令牌、auth、trace、collab(exclusive_bots) 与 web-api 的离线测试配置 YAML。
 * @param input 主令牌、协同令牌与可选额外机器人配置。
 * @returns YAML 文本。
 */
function buildWave4ConfigYaml(input: {
  readonly bossToken: string;               /** 老板主管理令牌 */
  readonly sharedWorkerToken: string;       /** 共享外部协同令牌 */
  readonly boundXiaoHeToken?: string;       /** 可选 XiaoHe 节点绑定令牌 */
  readonly traceRecordMode?: 'all' | 'on_demand'; /** 可选轨迹录制模式 */
}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${input.bossToken}"`,
    `  worker_token: "${input.sharedWorkerToken}"`,
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    '  ws-a: ws_a_dir',
    '  ws-b: ws_b_dir',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-wave4-offline-test-only',
    '    models:',
    '      - demo-v1',
    'bots:',
    '  - id: echo-a',
    '    name: 助手A',
    '    model: mock/echo',
    '    workspace: ws-a',
    '  - id: echo-b',
    '    name: 助手B',
    '    model: mock/echo',
    '    workspace: ws-b',
    '  - id: xiaohe',
    '    name: 萧和大管家',
    '    model: mock/echo',
    '    workspace: ws-b',
    '  - id: local-slow',
    '    name: 慢速本地助手',
    '    model: offline-llm/demo-v1',
    '    workspace: ws-a',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - auth',
    '  - mock-echo',
    `  - name: trace`,
    '    config:',
    `      recordMode: "${input.traceRecordMode ?? 'all'}"`,
    '  - agent-core',
    '  - collab',
    '  - web-api',
    'relay:',
    `  worker_token: "${input.sharedWorkerToken}"`,
    '  feishu_placeholder: false',
  ];
  if (input.boundXiaoHeToken !== undefined) {
    lines.push('  workerTokens:');
    lines.push(`    XiaoHe: "${input.boundXiaoHeToken}"`);
  }
  lines.push(
    '  exclusive_bots:',
    '    - bot: "xiaohe"',
    '      helper: "XiaoHe"',
    '  helpers:',
    '    - name: "XiaoHe"',
    '      title: "萧何"',
    '      kind: "agr"',
    '      prefixes:',
    '        - "萧何"',
  );
  return lines.join('\n');
}

/**
 * 启动带真实监听端口的 Wave 4 隔离测试环境。
 * @param input 临时数据目录与配置 YAML。
 * @returns 测试环境句柄。
 */
async function createWave4Env(input: {
  readonly dataDir: string;       /** 隔离数据目录 */
  readonly configYaml: string;    /** 配置文件原文 */
}): Promise<Wave4TestEnv> {
  fs.mkdirSync(path.join(input.dataDir, 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(input.dataDir, 'ws_a_dir'), { recursive: true });
  fs.mkdirSync(path.join(input.dataDir, 'ws_b_dir'), { recursive: true });
  fs.writeFileSync(path.join(input.dataDir, 'config.yaml'), input.configYaml, 'utf8');

  const jimu = await mainMod.createApp({
    dataDir: input.dataDir,
    configYaml: input.configYaml,
    startHttp: false,
  });

  try {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    await httpServer.start();
    const baseUrl = `http://${httpServer.getHost()}:${String(httpServer.getPort())}`;
    return {
      jimu,
      httpServer,
      baseUrl,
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

/**
 * 轮询等待异步条件达成。
 * @param predicate 条件检测函数。
 * @param timeoutMs 超时毫秒数。
 * @param label 超时提示标签。
 */
async function waitUntil(predicate: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`等待条件超时 (${String(timeoutMs)}ms): ${label}`);
}

/**
 * 在临时夹具目录写入源码文件。
 * @param baseDir 根目录。
 * @param relPath 相对路径。
 * @param content 文件内容。
 */
function writeFixtureFile(baseDir: string, relPath: string, content: string): void {
  const fullPath = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

void test.describe('V08047 Wave 4：红队安全、并发与守卫全量回归验收', () => {
  void test.it(
    '1. P0-1 + T0 + T1：多租户会话/工作区隔离、guest SSE 禁推 trace、trace DELETE 严限 boss_admin',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-w4-p01-t0-');
      const bossToken = 'w4-boss-token-001';
      const sharedWorkerToken = 'w4-worker-shared-002';
      const env = await createWave4Env({
        dataDir: tmpDir,
        configYaml: buildWave4ConfigYaml({ bossToken, sharedWorkerToken, traceRecordMode: 'all' }),
      });

      try {
        const app = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.71';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };

        //M 准备 3 类低权限账号：memberA(仅 ws-a)、memberB(仅 ws-b)、guestU(仅 ws-a)。
        await env.jimu.ctx.auth.createUser({
          username: 'w4_member_a',
          password: 'MemberA9Pass!',
          role: 'member',
          allowedWorkspaces: ['ws-a'],
        });
        await env.jimu.ctx.auth.createUser({
          username: 'w4_member_b',
          password: 'MemberB9Pass!',
          role: 'member',
          allowedWorkspaces: ['ws-b'],
        });
        await env.jimu.ctx.auth.createUser({
          username: 'w4_guest_a',
          password: 'GuestA9Pass!',
          role: 'guest',
          allowedWorkspaces: ['ws-a'],
        });

        const memberALogin = await env.jimu.ctx.auth.login({ username: 'w4_member_a', password: 'MemberA9Pass!' });
        const memberBLogin = await env.jimu.ctx.auth.login({ username: 'w4_member_b', password: 'MemberB9Pass!' });
        const guestLogin = await env.jimu.ctx.auth.login({ username: 'w4_guest_a', password: 'GuestA9Pass!' });
        const memberAHeaders = { authorization: `Bearer ${memberALogin.token}` };
        const memberBHeaders = { authorization: `Bearer ${memberBLogin.token}` };
        const guestHeaders = { authorization: `Bearer ${guestLogin.token}` };

        //M 1a. 创建各自归属会话：boss(ws-a, ws-b)、memberA(ws-a)、guestU(ws-a)。
        const bossARes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { sessionId: 'ses_w4_boss_a', bot: 'echo-a', workspace: 'ws-a', text: '老板机密A' },
        });
        assert.equal(bossARes.statusCode, 200);

        const bossBRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { sessionId: 'ses_w4_boss_b', bot: 'echo-b', workspace: 'ws-b', text: '老板机密B' },
        });
        assert.equal(bossBRes.statusCode, 200);

        const memARes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: memberAHeaders,
          payload: { sessionId: 'ses_w4_mem_a', bot: 'echo-a', workspace: 'ws-a', text: '成员A自己的对话' },
        });
        assert.equal(memARes.statusCode, 200);

        const guestOwnRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: guestHeaders,
          payload: { sessionId: 'ses_w4_guest_own', bot: 'echo-a', workspace: 'ws-a', text: '访客自己的对话' },
        });
        assert.equal(guestOwnRes.statusCode, 200);

        //M 1b. 验证 GET /api/sessions 列表严格按角色与归属隔离。
        const bossListRes = await app.inject({
          method: 'GET',
          url: '/api/sessions',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossListRes.statusCode, 200);
        const bossIds = bossListRes.json<{ sessions: ReadonlyArray<{ id: string }> }>().sessions.map((s) => s.id);
        assert.equal(bossIds.includes('ses_w4_boss_a'), true);
        assert.equal(bossIds.includes('ses_w4_boss_b'), true);
        assert.equal(bossIds.includes('ses_w4_mem_a'), true);
        assert.equal(bossIds.includes('ses_w4_guest_own'), true);

        const memberAListRes = await app.inject({
          method: 'GET',
          url: '/api/sessions',
          remoteAddress: remoteAddr,
          headers: memberAHeaders,
        });
        assert.equal(memberAListRes.statusCode, 200);
        const memberAIds = memberAListRes.json<{ sessions: ReadonlyArray<{ id: string }> }>().sessions.map((s) => s.id);
        assert.deepEqual(memberAIds, ['ses_w4_mem_a']);

        const guestListRes = await app.inject({
          method: 'GET',
          url: '/api/sessions',
          remoteAddress: remoteAddr,
          headers: guestHeaders,
        });
        assert.equal(guestListRes.statusCode, 200);
        const guestIds = guestListRes.json<{ sessions: ReadonlyArray<{ id: string }> }>().sessions.map((s) => s.id);
        assert.deepEqual(guestIds, ['ses_w4_guest_own']);

        //M 1c. 验证单会话读写、消息明细、SSE 与 stop 跨租户全部 403 SEC-01。
        const memberForbiddenRoutes = [
          { method: 'GET' as const, url: '/api/sessions/ses_w4_boss_a' },
          { method: 'GET' as const, url: '/api/sessions/ses_w4_boss_b' },
          { method: 'GET' as const, url: '/api/sessions/ses_w4_guest_own' },
          { method: 'GET' as const, url: '/api/sessions/ses_w4_boss_a/messages' },
          { method: 'GET' as const, url: '/api/sessions/ses_w4_boss_a/events' },
          { method: 'POST' as const, url: '/api/sessions/ses_w4_boss_a/stop' },
        ];
        for (const route of memberForbiddenRoutes) {
          const res = await app.inject({
            method: route.method,
            url: route.url,
            remoteAddress: remoteAddr,
            headers: memberAHeaders,
          });
          assert.equal(res.statusCode, 403, `memberA 访问 ${route.method} ${route.url} 应返回 403`);
        }

        const guestForbiddenRoutes = [
          { method: 'GET' as const, url: '/api/sessions/ses_w4_boss_a' },
          { method: 'GET' as const, url: '/api/sessions/ses_w4_mem_a' },
          { method: 'GET' as const, url: '/api/sessions/ses_w4_boss_a/events' },
          { method: 'POST' as const, url: '/api/sessions/ses_w4_mem_a/stop' },
        ];
        for (const route of guestForbiddenRoutes) {
          const res = await app.inject({
            method: route.method,
            url: route.url,
            remoteAddress: remoteAddr,
            headers: guestHeaders,
          });
          assert.equal(res.statusCode, 403, `guest 访问 ${route.method} ${route.url} 应返回 403`);
        }

        //M 1d. POST /api/message 与 /api/message/async 拦截跨租户会话劫持与越界工作区。
        for (const endpoint of ['/api/message', '/api/message/async'] as const) {
          const hijackBoss = await app.inject({
            method: 'POST',
            url: endpoint,
            remoteAddress: remoteAddr,
            headers: memberAHeaders,
            payload: { sessionId: 'ses_w4_boss_a', bot: 'echo-a', workspace: 'ws-a', text: '劫持老板会话' },
          });
          assert.equal(hijackBoss.statusCode, 403, `memberA 经 ${endpoint} 劫持老板会话应 403`);

          const escapeWorkspace = await app.inject({
            method: 'POST',
            url: endpoint,
            remoteAddress: remoteAddr,
            headers: memberAHeaders,
            payload: { bot: 'echo-b', workspace: 'ws-b', text: '逃逸至未授权工作区 ws-b' },
          });
          assert.equal(escapeWorkspace.statusCode, 403, `memberA 经 ${endpoint} 越界访问 ws-b 应 403`);

          const guestHijack = await app.inject({
            method: 'POST',
            url: endpoint,
            remoteAddress: remoteAddr,
            headers: guestHeaders,
            payload: { sessionId: 'ses_w4_mem_a', bot: 'echo-a', workspace: 'ws-a', text: '访客劫持成员会话' },
          });
          assert.equal(guestHijack.statusCode, 403, `guest 经 ${endpoint} 劫持成员会话应 403`);
        }

        //M 1e. Bots.bindSessionWorkspace 拒绝将受限会话切出 allowedWorkspaces。
        await assert.rejects(
          () => env.jimu.ctx.bots.bindSessionWorkspace({ sessionId: 'ses_w4_mem_a', workspace: 'ws-b' }),
          /SEC-01/u,
        );

        //M 1f. T0 验收：guest 订阅本人会话 SSE 时绝不推送 event: trace 与 blobHash；boss_admin 正常收到 trace。
        const guestTraceRec = await env.jimu.ctx.trace.recordEvent({
          sessionId: 'ses_w4_guest_own',
          eventName: 'w4/secret-trace-step',
          kind: 'snapshot',
          source: 'test.t0',
          facts: { secretHint: 'internal-only' },
          snapshot: { promptInternal: 'must-not-leak-to-guest-sse' },
        });
        await env.jimu.ctx.trace.flush();
        assert.ok(typeof guestTraceRec.blobHash === 'string' && guestTraceRec.blobHash.length > 0);

        const guestSseRes = await fetch(`${env.baseUrl}/api/sessions/ses_w4_guest_own/events`, {
          headers: guestHeaders,
        });
        assert.equal(guestSseRes.status, 200);
        const guestSseText = await guestSseRes.text();
        assert.equal(guestSseText.includes('event: session'), true);
        assert.equal(guestSseText.includes('event: done'), true);
        assert.equal(guestSseText.includes('event: trace'), false, 'T0: guest SSE 绝不可推送 event: trace');
        assert.equal(
          guestSseText.includes(guestTraceRec.blobHash),
          false,
          'T0: guest SSE 绝不可泄露 trace blobHash',
        );

        const bossSseRes = await fetch(`${env.baseUrl}/api/sessions/ses_w4_guest_own/events`, {
          headers: bossHeaders,
        });
        assert.equal(bossSseRes.status, 200);
        const bossSseText = await bossSseRes.text();
        assert.equal(bossSseText.includes('event: trace'), true);
        assert.equal(bossSseText.includes(guestTraceRec.blobHash), true);

        //M 1g. T1 验收：member 不可 DELETE 轨迹（403），且不可读管理员或其他工作区轨迹/blob（403）。
        const memberDelTrace = await app.inject({
          method: 'DELETE',
          url: '/api/sessions/ses_w4_mem_a/trace',
          remoteAddress: remoteAddr,
          headers: memberAHeaders,
        });
        assert.equal(memberDelTrace.statusCode, 403);

        const memberReadBossTrace = await app.inject({
          method: 'GET',
          url: '/api/sessions/ses_w4_boss_b/trace',
          remoteAddress: remoteAddr,
          headers: memberAHeaders,
        });
        assert.equal(memberReadBossTrace.statusCode, 403);

        const memberBReadMemATrace = await app.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_w4_mem_a',
          remoteAddress: remoteAddr,
          headers: memberBHeaders,
        });
        assert.equal(memberBReadMemATrace.statusCode, 403);

        const bossBTrace = await env.jimu.ctx.trace.recordEvent({
          sessionId: 'ses_w4_boss_b',
          eventName: 'w4/boss-b-snap',
          kind: 'snapshot',
          source: 'test.t1',
          facts: { owner: 'boss' },
          snapshot: { secret: 'boss-b-only-blob' },
        });
        await env.jimu.ctx.trace.flush();
        const memberReadBossBlob = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${bossBTrace.blobHash!}?sessionId=ses_w4_boss_b`,
          remoteAddress: remoteAddr,
          headers: memberAHeaders,
        });
        assert.equal(memberReadBossBlob.statusCode, 403);

        const bossDelTrace = await app.inject({
          method: 'DELETE',
          url: '/api/sessions/ses_w4_mem_a/trace',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossDelTrace.statusCode, 200);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    30_000,
  );

  void test.it(
    '2. P0-2 + P0-3/R1 + R2 + R6：Relay 角色锁、ReplyAck 跨工作区零泄露、设置写锁与 SQLite 索引',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-w4-p02-r1-');
      const bossToken = 'w4-boss-p02-001';
      const sharedWorkerToken = 'w4-worker-shared-p02';
      const boundXiaoHeToken = 'w4-worker-xiaohe-bound';
      const env = await createWave4Env({
        dataDir: tmpDir,
        configYaml: buildWave4ConfigYaml({ bossToken, sharedWorkerToken, boundXiaoHeToken }),
      });

      try {
        const app = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.72';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };
        const sharedWorkerHeaders = { authorization: `Bearer ${sharedWorkerToken}` };
        const boundXiaoHeHeaders = { authorization: `Bearer ${boundXiaoHeToken}` };

        await env.jimu.ctx.auth.createUser({
          username: 'w4_relay_mem',
          password: 'RelayMem9Pass!',
          role: 'member',
          allowedWorkspaces: ['ws-a'],
        });
        await env.jimu.ctx.auth.createUser({
          username: 'w4_relay_guest',
          password: 'RelayGst9Pass!',
          role: 'guest',
          allowedWorkspaces: ['ws-a'],
        });
        const memLogin = await env.jimu.ctx.auth.login({ username: 'w4_relay_mem', password: 'RelayMem9Pass!' });
        const gstLogin = await env.jimu.ctx.auth.login({ username: 'w4_relay_guest', password: 'RelayGst9Pass!' });
        const memberHeaders = { authorization: `Bearer ${memLogin.token}` };
        const guestHeaders = { authorization: `Bearer ${gstLogin.token}` };

        //M 2a. P0-2：member 与 guest 访问全部 /api/relay/* 路由一律 403 SEC-01。
        const relayEndpoints: ReadonlyArray<{
          readonly method: 'GET' | 'POST';               /** 请求方法 */
          readonly url: string;                          /** 路由路径 */
          readonly payload?: Record<string, unknown>;    /** 可选请求体 */
        }> = [
          { method: 'GET', url: '/api/relay/inbox?workerId=XiaoHe&state=all' },
          { method: 'GET', url: '/api/relay/workers' },
          { method: 'POST', url: '/api/relay/register', payload: { workerId: 'XiaoHe', displayName: '假冒' } },
          { method: 'POST', url: '/api/relay/enqueue', payload: { toWorker: 'XiaoHe', text: '伪造指令' } },
          { method: 'POST', url: '/api/relay/reply', payload: { id: 1, text: '伪造回信', workerId: 'XiaoHe' } },
          {
            method: 'POST',
            url: '/api/relay/peer-send',
            payload: { fromWorker: 'XiaoHe', toWorker: 'HanXin', text: '伪造转发' },
          },
        ];
        for (const ep of relayEndpoints) {
          for (const badHeaders of [memberHeaders, guestHeaders]) {
            const res = await app.inject({
              method: ep.method,
              url: ep.url,
              remoteAddress: remoteAddr,
              headers: badHeaders,
              payload: ep.payload,
            });
            assert.equal(res.statusCode, 403, `低权账号访问 ${ep.method} ${ep.url} 必须返回 403`);
          }
        }

        //M 2b. P0-2：worker_relay 回执必须携带匹配 workerId（共享令牌漏传或错传均 403）。
        const bossSendRelay = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            sessionId: 'ses_w4_boss_wsb_relay',
            bot: 'xiaohe',
            workspace: 'ws-b',
            text: '老板在 ws-b 问萧何的机密问题',
          },
        });
        assert.equal(bossSendRelay.statusCode, 200);
        const bossRelayId = bossSendRelay.json<{ relayMessageId?: number }>().relayMessageId;
        assert.ok(typeof bossRelayId === 'number' && bossRelayId > 0);

        const missingWorkerIdReply = await app.inject({
          method: 'POST',
          url: '/api/relay/reply',
          remoteAddress: remoteAddr,
          headers: sharedWorkerHeaders,
          payload: { id: bossRelayId, text: '未传 workerId 不应成功' },
        });
        assert.equal(missingWorkerIdReply.statusCode, 403);

        const wrongWorkerIdReply = await app.inject({
          method: 'POST',
          url: '/api/relay/reply',
          remoteAddress: remoteAddr,
          headers: sharedWorkerHeaders,
          payload: { id: bossRelayId, workerId: 'OtherWorker', text: '错传 workerId 不应成功' },
        });
        assert.equal(wrongWorkerIdReply.statusCode, 403);

        const validBoundReply = await app.inject({
          method: 'POST',
          url: '/api/relay/reply',
          remoteAddress: remoteAddr,
          headers: boundXiaoHeHeaders,
          payload: { id: bossRelayId, text: '老板 ws-b 机密回复正文-SECRET-B' },
        });
        assert.equal(validBoundReply.statusCode, 200);

        //M 2c. P0-3 / R1：再造一条无 sessionId 的 boss 独立 Relay 回信，验证 member 两条都看不到！
        const standaloneBossRelay = await env.jimu.ctx.relay.enqueueInbound({
          fromWorker: 'boss',
          toWorker: 'XiaoHe',
          text: '老板独立夜间巡检机密提问',
        });
        await env.jimu.ctx.relay.replyMessage({
          id: standaloneBossRelay.id,
          workerId: 'XiaoHe',
          text: '老板独立夜间巡检机密答案-STANDALONE',
        });

        const bossUnacked = await app.inject({
          method: 'GET',
          url: '/api/replies/unacked?includeAll=1',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(bossUnacked.statusCode, 200);
        const bossUnackedBody = bossUnacked.json<{
          readonly items: ReadonlyArray<{ readonly messageId: string; readonly replyText: string }>;
        }>();
        assert.equal(
          bossUnackedBody.items.some((item) => item.replyText.includes('SECRET-B')),
          true,
          'boss 应能看到自己在 ws-b 的外部回信',
        );
        assert.equal(
          bossUnackedBody.items.some((item) => item.messageId === `relay_${String(standaloneBossRelay.id)}`),
          true,
          'boss 应能看到独立 relay_<id> 回信',
        );

        const memberUnacked = await app.inject({
          method: 'GET',
          url: '/api/replies/unacked?includeAll=1',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
        });
        assert.equal(memberUnacked.statusCode, 200);
        const memberUnackedBody = memberUnacked.json<{
          readonly items: ReadonlyArray<{ readonly messageId: string; readonly replyText: string }>;
        }>();
        assert.equal(
          memberUnackedBody.items.some((item) => item.replyText.includes('SECRET-B')),
          false,
          'P0-3/R1: member 绝不可经 relay_<id> 补齐循环窃取 ws-b 镜像回信',
        );
        assert.equal(
          memberUnackedBody.items.some((item) => item.replyText.includes('STANDALONE')),
          false,
          'P0-3/R1: member 绝不可看到老板独立无会话 relay_<id> 回信',
        );
        assert.equal(memberUnackedBody.items.length, 0);

        //M 2d. R2：PUT /api/ui/reply-ack/settings 严格仅限 boss_admin（member 返回 403）。
        const memberPutAckSetting = await app.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { enabled: false },
        });
        assert.equal(memberPutAckSetting.statusCode, 403);

        const bossPutAckSetting = await app.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: true },
        });
        assert.equal(bossPutAckSetting.statusCode, 200);

        //M 2e. R6：校验 SQLite messages 表具备 idx_messages_session_id_updated_at 与 idx_messages_updated_at 索引。
        const indexRows = await env.jimu.ctx.db.query<{ name?: string }>("PRAGMA index_list('messages')");
        const indexNames = new Set(indexRows.map((row) => row.name ?? ''));
        assert.equal(indexNames.has('idx_messages_session_id_updated_at'), true);
        assert.equal(indexNames.has('idx_messages_updated_at'), true);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    30_000,
  );

  void test.it(
    '3. C3/C4/C5/C6：并发计数不双重递减、跨会话 alsoCloseIds 不卡死、POST /stop 回收卡死挂单',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-w4-c3-c6-');
      const bossToken = 'w4-boss-c36-001';
      const sharedWorkerToken = 'w4-worker-c36-002';
      const env = await createWave4Env({
        dataDir: tmpDir,
        configYaml: buildWave4ConfigYaml({ bossToken, sharedWorkerToken, traceRecordMode: 'on_demand' }),
      });

      try {
        const bossHeaders = {
          authorization: `Bearer ${bossToken}`,
          'content-type': 'application/json',
        };
        const workerHeaders = {
          authorization: `Bearer ${sharedWorkerToken}`,
          'content-type': 'application/json',
        };

        //M 3a. C3 + C4：同一会话内先发 @@萧何（在 await getMessage 期间挂起），再发慢速本地模型请求（activeCount=2）；
        //M     在 getMessage 尚未返回时外部回执到达触发 handleRelayMessageReplied（2->1），随后放行 getMessage；
        //M     验证 activeCount 绝不双重递减（1->0）导致慢速本地请求还在跑时会话提前变 done！
        let releaseSlowLocal: () => void = () => undefined;
        let markSlowStarted: () => void = () => undefined;
        let markGetMessageEntered: () => void = () => undefined;
        let releaseGetMessage: () => void = () => undefined;
        let capturedRaceRelayId = 0;
        const slowStartedPromise = new Promise<void>((resolve) => {
          markSlowStarted = resolve;
        });
        const slowGatePromise = new Promise<void>((resolve) => {
          releaseSlowLocal = resolve;
        });
        const getMessageEnteredPromise = new Promise<void>((resolve) => {
          markGetMessageEntered = resolve;
        });
        const getMessageReleasePromise = new Promise<void>((resolve) => {
          releaseGetMessage = resolve;
        });
        env.jimu.ctx.modelPi.setTransport(async () => {
          markSlowStarted();
          await slowGatePromise;
          return piAi.fauxAssistantMessage('慢速本地回答完成');
        });

        const origGetMessage = env.jimu.ctx.relay.getMessage.bind(env.jimu.ctx.relay);
        let injectedRace = false;
        env.jimu.ctx.relay.getMessage = async (input) => {
          if (!injectedRace) {
            injectedRace = true;
            capturedRaceRelayId = input.id;
            markGetMessageEntered();
            await getMessageReleasePromise;
          }
          return origGetMessage(input);
        };

        const c3SessionId = 'ses_w4_c3_race';
        const relayRaceRes = await fetch(`${env.baseUrl}/api/message/async`, {
          method: 'POST',
          headers: bossHeaders,
          body: JSON.stringify({
            sessionId: c3SessionId,
            bot: 'local-slow',
            workspace: 'ws-a',
            text: '@@XiaoHe 竞态窗口测试',
          }),
        });
        assert.equal(relayRaceRes.status, 202);
        await getMessageEnteredPromise;
        assert.ok(capturedRaceRelayId > 0);

        //M 精确复现 C3：先让外部回执在 executeAsyncMessage 卡在 await getMessage 期间触发 handleRelayMessageReplied，
        //M 再发起同会话慢速本地请求（activeCount: 1->0->1），随后放行 getMessage；
        //M 若存在 C3 双重递减漏洞，finally 会误把 activeCount 从 1 扣成 0 并把运行中会话提前翻转为 done！
        await env.jimu.ctx.relay.replyMessage({
          id: capturedRaceRelayId,
          workerId: 'XiaoHe',
          text: '竞态窗口内秒回',
        });

        const slowRes = await fetch(`${env.baseUrl}/api/message/async`, {
          method: 'POST',
          headers: bossHeaders,
          body: JSON.stringify({
            sessionId: c3SessionId,
            bot: 'local-slow',
            workspace: 'ws-a',
            text: '并发慢速本地问题',
          }),
        });
        assert.equal(slowRes.status, 202);
        await slowStartedPromise;

        releaseGetMessage();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 60);
        });

        //G 核心断言（C3）：尽管 Relay 已在 await 期间回执，慢速本地请求仍在运行，会话必须仍为 running！
        const c3MidRes = await fetch(`${env.baseUrl}/api/sessions/${c3SessionId}`, { headers: bossHeaders });
        assert.equal(c3MidRes.status, 200);
        const c3MidJson = (await c3MidRes.json()) as { readonly session: { readonly state: string } };
        assert.equal(
          c3MidJson.session.state,
          'running',
          'C3: 事件与 getMessage 并发时严禁双重递减 activeCount 导致运行中会话提前变 done',
        );

        //M 放行慢速本地请求，最终干净收敛为 done。
        env.jimu.ctx.relay.getMessage = origGetMessage;
        releaseSlowLocal();
        await waitUntil(
          async () => {
            const checkRes = await fetch(`${env.baseUrl}/api/sessions/${c3SessionId}`, { headers: bossHeaders });
            const checkJson = (await checkRes.json()) as { readonly session: { readonly state: string } };
            return checkJson.session.state === 'done';
          },
          3000,
          'C3 会话最终收敛为 done',
        );

        //M 3b. C5：跨会话 alsoCloseIds（A 会话回执携带 B 会话的消息 ID）-> B 会话必须干净脱离 running！
        const c5A = 'ses_w4_c5_a';
        const c5B = 'ses_w4_c5_b';
        const sendC5A = await fetch(`${env.baseUrl}/api/message/async`, {
          method: 'POST',
          headers: bossHeaders,
          body: JSON.stringify({ sessionId: c5A, bot: 'xiaohe', workspace: 'ws-b', text: 'C5 会话A提问' }),
        });
        const sendC5B = await fetch(`${env.baseUrl}/api/message/async`, {
          method: 'POST',
          headers: bossHeaders,
          body: JSON.stringify({ sessionId: c5B, bot: 'xiaohe', workspace: 'ws-b', text: 'C5 会话B提问' }),
        });
        assert.equal(sendC5A.status, 202);
        assert.equal(sendC5B.status, 202);

        await waitUntil(
          async () => {
            const inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
            return (
              inbox.items.some((item) => item.sessionId === c5A)
              && inbox.items.some((item) => item.sessionId === c5B)
            );
          },
          3000,
          'C5 两个会话消息均已入队',
        );

        const c5Inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
        const msgA = c5Inbox.items.find((item) => item.sessionId === c5A);
        const msgB = c5Inbox.items.find((item) => item.sessionId === c5B);
        assert.ok(msgA !== undefined && msgB !== undefined);

        const crossReplyRes = await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: workerHeaders,
          body: JSON.stringify({
            id: msgA.id,
            workerId: 'XiaoHe',
            alsoCloseIds: [msgB.id],
            text: '已合并处理会话 A 与 B',
          }),
        });
        assert.equal(crossReplyRes.status, 200);

        await waitUntil(
          async () => {
            const bRes = await fetch(`${env.baseUrl}/api/sessions/${c5B}`, { headers: bossHeaders });
            const bJson = (await bRes.json()) as { readonly session: { readonly state: string } };
            return bJson.session.state === 'done';
          },
          3000,
          'C5: 被跨会话 alsoCloseIds 关闭的会话 B 必须自动收敛不再卡死在 running',
        );

        //M 3c. C6：向独占外部 AI 发送消息后立即 POST /api/sessions/:id/stop -> 回收计数、关单且不再显示 running。
        const c6Sid = 'ses_w4_c6_stop';
        const sendC6 = await fetch(`${env.baseUrl}/api/message/async`, {
          method: 'POST',
          headers: bossHeaders,
          body: JSON.stringify({ sessionId: c6Sid, bot: 'xiaohe', workspace: 'ws-b', text: '发给离线节点测试停止' }),
        });
        assert.equal(sendC6.status, 202);

        await waitUntil(
          async () => {
            const inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
            return inbox.items.some((item) => item.sessionId === c6Sid);
          },
          3000,
          'C6 挂起消息入队',
        );

        const stopRes = await fetch(`${env.baseUrl}/api/sessions/${c6Sid}/stop`, {
          method: 'POST',
          headers: bossHeaders,
          body: JSON.stringify({ reason: 'user_cancelled_c6' }),
        });
        assert.equal(stopRes.status, 200);
        const stopJson = (await stopRes.json()) as { readonly stopped: boolean; readonly state: string };
        assert.equal(stopJson.stopped, true);
        assert.equal(stopJson.state, 'stopped');

        const afterStopSessionRes = await fetch(`${env.baseUrl}/api/sessions/${c6Sid}`, { headers: bossHeaders });
        const afterStopJson = (await afterStopSessionRes.json()) as {
          readonly session: { readonly state: string; readonly meta: Record<string, unknown> };
        };
        assert.notEqual(afterStopJson.session.state, 'running', 'C6: stop 后会话绝不可永久停留在 running');
        assert.equal(afterStopJson.session.meta.relayPending, undefined);

        const inboxAfterStop = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
        assert.equal(
          inboxAfterStop.items.some((item) => item.sessionId === c6Sid),
          false,
          'C6: stop 后数据库内该会话的 pending relay 消息应已关单',
        );
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    30_000,
  );

  void test.it('4. H1（Bots.syncBotsFromConfig 原子替换）与 G1/G2（Guard_Plugin_Contracts 重导出与动态导入）', async () => {
    const tmpDir = testTmp.createTestTempDir('v08047-w4-h1-');
    const fixtureRoot = testTmp.createTestTempDir('v08047-w4-g1g2-');
    try {
      //M 4a. H1：先正常启动加载 4 个有效机器人，随后热重载一个含非法路径穿越 system_prompt_file 的配置；
      //M     断言 syncBotsFromConfig 抛错且原有 4 个有效机器人名单 100% 保留不被半截清空！
      const env = await createWave4Env({
        dataDir: tmpDir,
        configYaml: buildWave4ConfigYaml({ bossToken: 'w4-h1-boss', sharedWorkerToken: 'w4-h1-worker' }),
      });
      try {
        const validBotsBefore = env.jimu.ctx.bots.listBots().map((b) => b.id);
        assert.equal(validBotsBefore.length, 4);

        const badReloadYaml = [
          'server:',
          '  host: 127.0.0.1',
          '  port: 0',
          '  token: "w4-h1-boss"',
          'db:',
          '  dialect: sqlite',
          '  file: data/jimubots.db',
          'workspaces:',
          '  default: workspace',
          '  ws-a: ws_a_dir',
          '  ws-b: ws_b_dir',
          'bots:',
          '  - id: good-first',
          '    name: 好机器人',
          '    model: mock/echo',
          '    workspace: ws-a',
          '  - id: bad-second',
          '    name: 越界机器人',
          '    model: mock/echo',
          '    workspace: ws-a',
          '    system_prompt_file: "../../etc/passwd.md"',
          'plugins:',
          '  - db',
          '  - runtime-tools',
          '  - mock-echo',
          '  - agent-core',
        ].join('\n');
        fs.writeFileSync(path.join(tmpDir, 'config.yaml'), badReloadYaml, 'utf8');
        env.jimu.ctx.resources.reloadConfig();

        assert.throws(() => env.jimu.ctx.bots.syncBotsFromConfig(), /SEC-03/u);
        const botsAfterFailedSync = env.jimu.ctx.bots.listBots().map((b) => b.id);
        assert.deepEqual(
          botsAfterFailedSync,
          validBotsBefore,
          'H1: 中途校验失败时必须原子保留原有有效机器人列表，严禁半截清空',
        );
      } finally {
        await env.close();
      }

      //M 4b. G1 + G2：临时夹具测试 export * from / export { x } from / 动态 import() / require() 跨插件绕过全部被拦截！
      writeFixtureFile(
        fixtureRoot,
        'src/plugins/target-plug/index.ts',
        [
          "export const name = 'target-plug';",
          "export const version = '1.0.0';",
          'export const inject = [] as const;',
          'export const secretValue = 42;',
          'export function apply(): void {}',
        ].join('\n'),
      );
      writeFixtureFile(
        fixtureRoot,
        'src/plugins/sneaky-plug/index.ts',
        [
          "export * from '../target-plug/index.ts';",
          "export { secretValue } from '../target-plug/index.ts';",
          "export const name = 'sneaky-plug';",
          "export const version = '1.0.0';",
          'export const inject = [] as const;',
          'export async function loadLazy(): Promise<unknown> {',
          "  return import('../target-plug/index.ts');",
          '}',
          'export function apply(): void {}',
        ].join('\n'),
      );

      const report = guardMod.analyzePluginContracts(fixtureRoot);
      assert.equal(report.ok, false);
      const sneakyErrors = report.errors.filter(
        (item) => item.pluginDir === 'sneaky-plug' && item.rule === 'no-cross-plugin-value-import',
      );
      assert.equal(
        sneakyErrors.length,
        3,
        `G1/G2 应精准拦截全部 3 处跨插件重导出与动态导入，实际拦截：${JSON.stringify(sneakyErrors)}`,
      );
    } finally {
      testTmp.removeTestTempDir(tmpDir);
      testTmp.removeTestTempDir(fixtureRoot);
    }
  });

  void test.it(
    '5. Wave 4C 残留加固：子会话/分叉白名单、read_session_history、ReplyAck、trace 403、mirrorReplyMessage 与存量 v3 索引',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-w4c-residual-');
      const bossToken = 'w4c-boss-token-001';
      const sharedWorkerToken = 'w4c-shared-worker-002';
      const boundXiaoHeToken = 'w4c-bound-xiaohe-003';
      const cfgYaml = buildWave4ConfigYaml({ bossToken, sharedWorkerToken, boundXiaoHeToken });
      const env = await createWave4Env({ dataDir: tmpDir, configYaml: cfgYaml });

      try {
        const app = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.99';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };
        const sharedWorkerHeaders = { authorization: `Bearer ${sharedWorkerToken}` };
        const boundXiaoHeHeaders = { authorization: `Bearer ${boundXiaoHeToken}` };

        await env.jimu.ctx.auth.createUser({
          username: 'w4c_mem_a',
          password: 'Wave4CMemPass!9',
          role: 'member',
          allowedWorkspaces: ['ws-a'],
        });
        const memLogin = await env.jimu.ctx.auth.login({ username: 'w4c_mem_a', password: 'Wave4CMemPass!9' });
        const memberHeaders = { authorization: `Bearer ${memLogin.token}` };

        //M 5a. 建立 member(ws-a) 会话与 boss(ws-b) 会话。
        const memSendRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { sessionId: 'ses_w4c_mem_a', bot: 'echo-a', workspace: 'ws-a', text: '成员会话第一轮' },
        });
        assert.equal(memSendRes.statusCode, 200);

        const bossSendRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            sessionId: 'ses_w4c_boss_b',
            bot: 'echo-b',
            workspace: 'ws-b',
            text: 'BOSS_SECRET_HISTORY_4C',
          },
        });
        assert.equal(bossSendRes.statusCode, 200);
        const bossMsgId = bossSendRes.json<{ readonly messageId: string }>().messageId;
        assert.ok(bossMsgId.length > 0);

        //M 5b. P0-1：forkSession 与 spawnSubSession 强制校验父会话 ownerAllowedWorkspaces（越界 403 SEC-03）。
        await assert.rejects(
          () => env.jimu.ctx.bots.forkSession({ sourceSessionId: 'ses_w4c_mem_a', workspace: 'ws-b' }),
          (err: unknown) =>
            err instanceof Error
            && 'code' in err
            && err.code === 'SEC-03'
            && 'statusCode' in err
            && err.statusCode === 403,
          'forkSession 越界切换至未授权工作区 ws-b 必须返回 SEC-03 403',
        );
        const forkedOk = await env.jimu.ctx.bots.forkSession({ sourceSessionId: 'ses_w4c_mem_a', workspace: 'ws-a' });
        assert.equal(forkedOk.workspace, 'ws-a');
        assert.deepEqual(forkedOk.meta.ownerAllowedWorkspaces, ['ws-a']);

        await assert.rejects(
          () =>
            env.jimu.ctx.subsessions.spawnSubSession({
              parentSessionId: 'ses_w4c_mem_a',
              task: '尝试越权访问 ws-b',
              workspace: 'ws-b',
            }),
          (err: unknown) =>
            err instanceof Error
            && 'code' in err
            && err.code === 'SEC-03'
            && 'statusCode' in err
            && err.statusCode === 403,
          'spawnSubSession 越界指定 ws-b 必须返回 SEC-03 403',
        );
        const subOk = await env.jimu.ctx.subsessions.spawnSubSession({
          parentSessionId: 'ses_w4c_mem_a',
          task: '合法后台子任务',
          workspace: 'ws-a',
          notifyOnComplete: false,
        });
        assert.equal(subOk.ok, true);
        await waitUntil(
          async () => {
            const subStored = await env.jimu.ctx.bots.getSession(subOk.subSessionId);
            return subStored !== undefined && subStored.state === 'done';
          },
          3000,
          '后台子会话在 ws-a 内完成并持久化',
        );
        const persistedSub = await env.jimu.ctx.bots.getSession(subOk.subSessionId);
        assert.equal(persistedSub?.meta.ownerUsername, 'w4c_mem_a');
        assert.deepEqual(persistedSub?.meta.ownerAllowedWorkspaces, ['ws-a']);

        //M 5c. P0-1：read_session_history 工具仅允许读当前会话或 originSessionId，严禁跨会话读取管理员历史！
        const forkedMemSession = env.jimu.ctx.sessions.get(forkedOk.sessionId);
        assert.ok(forkedMemSession !== undefined);
        forkedMemSession.row.state = 'running';
        const abortCtrl = new AbortController();
        const crossHistOutcome = await env.jimu.ctx.tools.execute(
          {
            id: 'call_hist_cross',
            name: 'read_session_history',
            arguments: { sessionId: 'ses_w4c_boss_b' },
          },
          forkedMemSession,
          abortCtrl.signal,
        );
        assert.equal(crossHistOutcome.isError, true, 'read_session_history 跨会话读取其他 sessionId 必须被拒');
        assert.equal(crossHistOutcome.text.includes('SEC-01'), true);
        assert.equal(crossHistOutcome.text.includes('BOSS_SECRET_HISTORY_4C'), false);

        const ownHistOutcome = await env.jimu.ctx.tools.execute(
          {
            id: 'call_hist_own',
            name: 'read_session_history',
            arguments: { sessionId: 'ses_w4c_mem_a' },
          },
          forkedMemSession,
          abortCtrl.signal,
        );
        forkedMemSession.row.state = 'idle';
        assert.equal(ownHistOutcome.isError, false);
        assert.equal(ownHistOutcome.text.includes('成员会话第一轮'), true);

        //M 5d. P0-2：已配置 XiaoHe 专属绑定令牌时，共享 workerToken 即使显式传 workerId=XiaoHe 也必须 403！
        const relayReqRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { sessionId: 'ses_w4c_relay_mirror', bot: 'xiaohe', workspace: 'ws-b', text: '测试外部镜像回复字段' },
        });
        assert.equal(relayReqRes.statusCode, 200);
        const relayMsgId = relayReqRes.json<{ readonly relayMessageId?: number }>().relayMessageId;
        assert.ok(typeof relayMsgId === 'number' && relayMsgId > 0);

        const spoofedSharedReply = await app.inject({
          method: 'POST',
          url: '/api/relay/reply',
          remoteAddress: remoteAddr,
          headers: sharedWorkerHeaders,
          payload: { id: relayMsgId, workerId: 'XiaoHe', text: '共享令牌冒充萧何应被拦截' },
        });
        assert.equal(spoofedSharedReply.statusCode, 403, '配置节点专属绑定令牌后，共享令牌冒充 XiaoHe 必须 403');

        const boundReplyOk = await app.inject({
          method: 'POST',
          url: '/api/relay/reply',
          remoteAddress: remoteAddr,
          headers: boundXiaoHeHeaders,
          payload: { id: relayMsgId, text: '萧何通过绑定令牌合法回信' },
        });
        assert.equal(boundReplyOk.statusCode, 200);

        //M 5e. UI-4：验证 mirrorReplyMessage 将 from='relay:XiaoHe' 与 channel='relay' 持久化到 transcript_json。
        const mirroredSession = await env.jimu.ctx.bots.getSession('ses_w4c_relay_mirror');
        assert.ok(mirroredSession !== undefined);
        const assistantMirrorEntry = [...mirroredSession.transcript].reverse().find((m) => m.role === 'assistant');
        assert.ok(assistantMirrorEntry !== undefined);
        assert.equal(assistantMirrorEntry.from, 'relay:XiaoHe');
        assert.equal(assistantMirrorEntry.channel, 'relay');

        //M 5f. P0-3/R1：ReplyAck ackedMessageIds 仅返回可见交集 + 跨租户单条/批量 ack 403/404 且绝不泄露 sessionId。
        const bossAckRes = await app.inject({
          method: 'POST',
          url: `/api/replies/${encodeURIComponent(bossMsgId)}/ack`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { acked: true },
        });
        assert.equal(bossAckRes.statusCode, 200);

        const memberUnackedAfterBossAck = await app.inject({
          method: 'GET',
          url: '/api/replies/unacked?includeAll=1',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
        });
        assert.equal(memberUnackedAfterBossAck.statusCode, 200);
        const memAckedIds = memberUnackedAfterBossAck.json<{ readonly ackedMessageIds: readonly string[] }>()
          .ackedMessageIds;
        assert.equal(memAckedIds.includes(bossMsgId), false, 'P0-3: member 严禁在 ackedMessageIds 中看到管理员已读 ID');

        const memCrossAckRes = await app.inject({
          method: 'POST',
          url: `/api/replies/${encodeURIComponent(bossMsgId)}/ack`,
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { acked: false },
        });
        assert.equal(memCrossAckRes.statusCode, 403, 'P0-3: member 撤销管理员消息已读必须 403');
        assert.equal(memCrossAckRes.body.includes('ses_w4c_boss_b'), false, 'P0-3: 错误响应绝不可回显未授权 sessionId');

        const memUnknownAckRes = await app.inject({
          method: 'POST',
          url: '/api/replies/msg_does_not_exist_4c/ack',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { acked: true },
        });
        assert.equal(memUnknownAckRes.statusCode, 404);

        const memBatchCrossAck = await app.inject({
          method: 'POST',
          url: '/api/replies/ack-all',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { messageIds: [bossMsgId] },
        });
        assert.equal(memBatchCrossAck.statusCode, 403);

        const memBatchCrossSession = await app.inject({
          method: 'POST',
          url: '/api/replies/ack-all',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { sessionId: 'ses_w4c_boss_b' },
        });
        assert.equal(memBatchCrossSession.statusCode, 403);

        //M 5g. T1：member 访问不存在或未知会话的 trace 路由必须 Fail-Closed 返回 403。
        const unknownTraceSessionRes = await app.inject({
          method: 'GET',
          url: '/api/sessions/ses_unknown_missing_4c/trace',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
        });
        assert.equal(unknownTraceSessionRes.statusCode, 403);

        const unknownTraceEventsRes = await app.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_unknown_missing_4c',
          remoteAddress: remoteAddr,
          headers: memberHeaders,
        });
        assert.equal(unknownTraceEventsRes.statusCode, 403);

        //M 5h. C5：clearSessionRelayPending 传入 relayMessageId 时，若会话当前无 relayPending 绝不可误伤运行中的本地轮次。
        const memLocalSess = env.jimu.ctx.sessions.get('ses_w4c_mem_a');
        assert.ok(memLocalSess !== undefined);
        memLocalSess.row.state = 'running';
        await env.jimu.ctx.bots.clearSessionRelayPending({
          sessionId: 'ses_w4c_mem_a',
          nextState: 'done',
          relayMessageId: 999_999,
        });
        assert.equal(memLocalSess.row.state, 'running', 'C5: 无匹配 relayPending 时严禁误把本地运行中会话改为 done');
        memLocalSess.row.state = 'done';
      } finally {
        await env.close();
      }

      //M 5i. R6 零停机验证：模拟存量 v3 SQLite 库（删除 3 个 idx_messages_* 索引、保留 schema_version=3），
      //M     重启应用后必须零报错启动、schema_version 保持 3，且 3 个索引自动幂等补建到位！
      const dbPath = path.join(tmpDir, 'data', 'jimubots.db');
      const rawDriver = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: dbPath });
      try {
        await rawDriver.execute('DROP INDEX IF EXISTS `idx_messages_session_id_updated_at`;');
        await rawDriver.execute('DROP INDEX IF EXISTS `idx_messages_updated_at`;');
        await rawDriver.execute('DROP INDEX IF EXISTS `idx_messages_turn_node_id`;');
        const beforeRows = await rawDriver.query<{ name?: string }>("PRAGMA index_list('messages')");
        const beforeSet = new Set(beforeRows.map((row) => row.name ?? ''));
        assert.equal(beforeSet.has('idx_messages_session_id_updated_at'), false);
        assert.equal(beforeSet.has('idx_messages_updated_at'), false);
        assert.equal(beforeSet.has('idx_messages_turn_node_id'), false);
      } finally {
        await rawDriver.close();
      }

      const envReopened = await createWave4Env({ dataDir: tmpDir, configYaml: cfgYaml });
      try {
        const botsVer = await envReopened.jimu.ctx.db.getSchemaVersion('bots');
        assert.equal(botsVer?.version, 3, 'R6: 严禁变更 BOTS_SCHEMA_VERSION，必须保持 3');

        const afterRows = await envReopened.jimu.ctx.db.query<{ name?: string }>("PRAGMA index_list('messages')");
        const afterSet = new Set(afterRows.map((row) => row.name ?? ''));
        assert.equal(afterSet.has('idx_messages_session_id_updated_at'), true);
        assert.equal(afterSet.has('idx_messages_updated_at'), true);
        assert.equal(afterSet.has('idx_messages_turn_node_id'), true);
      } finally {
        await envReopened.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    30_000,
  );
});
