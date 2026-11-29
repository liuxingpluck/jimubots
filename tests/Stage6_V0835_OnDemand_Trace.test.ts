/**
 * Stage 6 v0.8.035 按需 `#调试` 事件轨迹录制 + 单会话倒序面板与权限边界全链路单测：
 * 1. 默认 `recordMode: 'on_demand'` 生产基线：普通日常对话向 `trace_events` 与 `context_blobs` 零写入；
 * 2. 单轮 `#调试` / `debug: true`（同步 `/api/message` 与异步 `/api/message/async` + SSE）精确录制本轮轨迹，下一轮普通消息自动停止写入；
 * 3. 单会话持续录制开关 `GET / POST /api/sessions/:id/trace-mode` 持久化至 `session.meta.traceEnabled`（重启后依然生效），支持前/后台会话独立控制与关闭；
 * 4. `GET /api/trace/events` 严格按 `sessionId` 隔离过滤并支持 `order=desc | asc` 倒序返回（最新在顶）；
 * 5. `DELETE /api/sessions/:id/trace` 仅清空目标会话轨迹记录，绝不误删其他会话；
 * 6. `SEC-01` 权限拦截：匿名 401、`guest` 与 `worker_relay` 403、`member` 访问普通会话 200 但访问 `peer_` 访客会话 403；
 * 7. 显式配置 `recordMode: 'all'` 时保持全量录制向后兼容。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import type { TraceEventItem } from '../src/plugins/trace/index.ts';
import * as testTmp from './TestTmp.ts';

/** 构造 v0.8.035 按需轨迹录制测试隔离配置 YAML。 */
function buildOnDemandTraceConfigYaml(options?: {
  readonly token?: string;
  readonly workerToken?: string;
  readonly recordMode?: 'on_demand' | 'all';
}): string {
  const token = options?.token ?? '';
  const workerToken = options?.workerToken ?? '';
  let tracePluginBlock = '  - trace';
  if (options?.recordMode !== undefined) {
    tracePluginBlock = [
      '  - name: trace',
      '    config:',
      `      recordMode: ${options.recordMode}`,
    ].join('\n');
  }

  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${token}"`,
    `  worker_token: "${workerToken}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'providers:',
    '  mock-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-v0835-trace-test-key',
    '    models:',
    '      - v0835-model',
    'bots:',
    '  - id: partner',
    '    name: 测试搭档',
    '    model: mock-llm/v0835-model',
    '    system_prompt: 你是精简可信的测试助手。',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - auth',
    '  - security-gate',
    '  - runtime-tools',
    tracePluginBlock,
    '  - agent-core',
    '  - web-api',
  ].join('\n');
}

/** 构造带有真实可预测响应的离线模型传输桩。 */
function installEchoModelTransport(jimu: mainMod.JimuApp): void {
  jimu.ctx.modelPi.setTransport(async (input) => {
    const lastMsg = input.context.messages[input.context.messages.length - 1];
    let lastText = '';
    if (lastMsg !== undefined && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
      lastText = lastMsg.content;
    }
    return piAi.fauxAssistantMessage(`echo:${lastText}`);
  });
}

void test.describe('Stage 6 v0.8.035：按需 #调试 轨迹录制与单会话倒序面板全链路验收', () => {
  void test.it(
    '1. 生产默认 on_demand：普通聊天零写入 -> #调试/debug:true 单轮精确录制且下轮自动恢复零写入 -> SSE 正常透传',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0835-ondemand-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildOnDemandTraceConfigYaml(),
        startHttp: true,
        port: 0,
      });

      try {
        installEchoModelTransport(jimu);
        assert.equal(jimu.ctx.trace.getRecordMode(), 'on_demand');
        const app = jimu.server?.getFastify();
        assert.notEqual(app, undefined);
        const fastifyApp = app!;
        const baseUrl = `http://${jimu.server!.getHost()}:${String(jimu.server!.getPort())}`;

        //M 1a. 普通日常对话不带 #调试 且未开启单会话开关 -> trace_events 与 context_blobs 必须为 0 条。
        const normalRes1 = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          payload: {
            bot: 'partner',
            sessionId: 'ses_daily_zero',
            text: '日常普通问候，不应该落轨迹表',
          },
        });
        assert.equal(normalRes1.statusCode, 200);
        const normalBody1 = normalRes1.json<{ ok: boolean; reply: string; sessionId: string }>();
        assert.equal(normalBody1.ok, true);
        assert.equal(normalBody1.reply.includes('[本轮全链路调试追踪]'), false);

        await jimu.ctx.trace.flush();
        const zeroEventsRows = await jimu.ctx.db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM `trace_events`');
        const zeroBlobsRows = await jimu.ctx.db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM `context_blobs`');
        assert.equal(zeroEventsRows[0]?.cnt, 0);
        assert.equal(zeroBlobsRows[0]?.cnt, 0);

        const emptyQueryRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_daily_zero&order=desc&limit=100',
        });
        assert.equal(emptyQueryRes.statusCode, 200);
        const emptyQueryJson = emptyQueryRes.json<{ count: number; events: TraceEventItem[] }>();
        assert.equal(emptyQueryJson.count, 0);
        assert.equal(emptyQueryJson.events.length, 0);

        //M 1b. 同会话发送带 `#调试` 的消息 -> 仅在本轮执行期间录制该会话轨迹（绝不写入 null 全局事件）。
        const debugRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          payload: {
            bot: 'partner',
            sessionId: 'ses_daily_zero',
            text: '帮我诊断这条请求 #调试',
          },
        });
        assert.equal(debugRes.statusCode, 200);
        const debugBody = debugRes.json<{ ok: boolean; reply: string }>();
        assert.equal(debugBody.ok, true);
        assert.equal(debugBody.reply.includes('[本轮全链路调试追踪]'), true);

        await jimu.ctx.trace.flush();
        const nullSessionRows = await jimu.ctx.db.query<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM `trace_events` WHERE `session_id` IS NULL',
        );
        assert.equal(nullSessionRows[0]?.cnt, 0);

        const descRes1 = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_daily_zero&order=desc&limit=100',
        });
        assert.equal(descRes1.statusCode, 200);
        const descJson1 = descRes1.json<{
          ok: boolean;
          sessionId: string | null;
          order: string;
          count: number;
          latestSeq: number;
          events: TraceEventItem[];
        }>();
        assert.equal(descJson1.ok, true);
        assert.equal(descJson1.sessionId, 'ses_daily_zero');
        assert.equal(descJson1.order, 'desc');
        assert.equal(descJson1.count >= 4, true);
        assert.equal(descJson1.latestSeq, descJson1.events[0]?.seq);
        assert.equal(descJson1.events.every((item) => item.sessionId === 'ses_daily_zero'), true);
        for (let idx = 1; idx < descJson1.events.length; idx += 1) {
          assert.equal(descJson1.events[idx].seq < descJson1.events[idx - 1].seq, true);
        }

        //M 1c. 下一轮普通消息（不带 #调试）不得继续写入任何新事件。
        const countAfterDebug = descJson1.count;
        const normalRes2 = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          payload: {
            bot: 'partner',
            sessionId: 'ses_daily_zero',
            text: '后续普通消息应恢复零录制',
          },
        });
        assert.equal(normalRes2.statusCode, 200);
        assert.equal(normalRes2.json<{ reply: string }>().reply.includes('[本轮全链路调试追踪]'), false);

        const descRes2 = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_daily_zero&order=desc&limit=100',
        });
        assert.equal(descRes2.json<{ count: number }>().count, countAfterDebug);

        //M 1d. 异步接口传入 `debug: true` 触发单轮录制并通过真实 HTTP SSE 推送，再发普通异步消息不新增写入。
        const asyncDebugRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message/async',
          payload: {
            bot: 'partner',
            sessionId: 'ses_async_debug_btn',
            text: '通过界面一键开关触发调试',
            debug: true,
          },
        });
        assert.equal(asyncDebugRes.statusCode, 202);

        const sseResponse = await fetch(`${baseUrl}/api/sessions/ses_async_debug_btn/events`);
        assert.equal(sseResponse.status, 200);
        const sseText = await sseResponse.text();
        assert.equal(sseText.includes('event: trace'), true);
        assert.equal(sseText.includes('event: done'), true);

        const afterAsyncDebug = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_async_debug_btn&order=asc&limit=100',
        });
        const asyncDebugCount = afterAsyncDebug.json<{ count: number }>().count;
        assert.equal(asyncDebugCount >= 4, true);

        const asyncNormalRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message/async',
          payload: {
            bot: 'partner',
            sessionId: 'ses_async_debug_btn',
            text: '关闭按钮后的普通异步提问',
          },
        });
        assert.equal(asyncNormalRes.statusCode, 202);
        const sseNormal = await fetch(`${baseUrl}/api/sessions/ses_async_debug_btn/events`);
        await sseNormal.text();

        const afterAsyncNormal = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_async_debug_btn&order=asc&limit=100',
        });
        assert.equal(afterAsyncNormal.json<{ count: number }>().count, asyncDebugCount);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 单会话 trace-mode 持久开关（前台+后台+重启恢复）、严格 sessionId 隔离与 DELETE 精准清空',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0835-session-mode-');
      const frontSessionId = 'ses_persist_front';
      const untouchedSessionId = 'ses_untouched_front';
      const bgSessionId = 'ses_persist_bg';

      const jimu1 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildOnDemandTraceConfigYaml(),
        startHttp: true,
        port: 0,
      });

      try {
        installEchoModelTransport(jimu1);
        const app1 = jimu1.server!.getFastify();

        //M 2a. 先创建两个前台会话与一个后台会话（普通消息均 0 写入）。
        await app1.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: frontSessionId, text: '初始化前台会话' },
        });
        await app1.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: untouchedSessionId, text: '无关对照会话' },
        });
        await app1.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: bgSessionId, kind: 'background', text: '初始化后台会话' },
        });

        const initialModeRes = await app1.inject({
          method: 'GET',
          url: `/api/sessions/${frontSessionId}/trace-mode`,
        });
        assert.equal(initialModeRes.statusCode, 200);
        assert.deepEqual(initialModeRes.json(), {
          ok: true,
          sessionId: frontSessionId,
          enabled: false,
          recordMode: 'on_demand',
        });

        //M 2b. 开启前台与后台会话的单会话调试录制并校验写入 session.meta.traceEnabled。
        const enableFrontRes = await app1.inject({
          method: 'POST',
          url: `/api/sessions/${frontSessionId}/trace-mode`,
          payload: { enabled: true },
        });
        assert.equal(enableFrontRes.statusCode, 200);
        assert.equal(enableFrontRes.json<{ enabled: boolean }>().enabled, true);

        const enableBgRes = await app1.inject({
          method: 'POST',
          url: `/api/sessions/${bgSessionId}/trace-mode`,
          payload: { enabled: true },
        });
        assert.equal(enableBgRes.statusCode, 200);
        assert.equal(enableBgRes.json<{ enabled: boolean }>().enabled, true);

        const storedFront = await jimu1.ctx.bots.getSession(frontSessionId);
        assert.equal(storedFront?.meta.traceEnabled, true);
      } finally {
        await jimu1.close();
      }

      //M 2c. 重启应用：从 SQLite meta_json 恢复 traceEnabled，普通聊天持续录制且对照组保持零写入。
      const jimu2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildOnDemandTraceConfigYaml(),
        startHttp: true,
        port: 0,
      });

      try {
        installEchoModelTransport(jimu2);
        const app2 = jimu2.server!.getFastify();

        const restartedModeRes = await app2.inject({
          method: 'GET',
          url: `/api/sessions/${frontSessionId}/trace-mode`,
        });
        assert.equal(restartedModeRes.statusCode, 200);
        assert.equal(restartedModeRes.json<{ enabled: boolean }>().enabled, true);

        const frontTurnRes = await app2.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: frontSessionId, text: '开启录制后的普通对话' },
        });
        assert.equal(frontTurnRes.statusCode, 200);
        assert.equal(frontTurnRes.json<{ reply: string }>().reply.includes('[本轮全链路调试追踪]'), false);

        await app2.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: bgSessionId, kind: 'background', text: '后台会话持续录制回合' },
        });
        await app2.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: untouchedSessionId, text: '未开启会话依旧静默' },
        });

        const frontEventsRes = await app2.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${frontSessionId}&order=desc&limit=100`,
        });
        const frontEventsJson = frontEventsRes.json<{ count: number; events: TraceEventItem[] }>();
        assert.equal(frontEventsJson.count >= 4, true);
        assert.equal(frontEventsJson.events.every((item) => item.sessionId === frontSessionId), true);

        const bgEventsRes = await app2.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${bgSessionId}&order=desc&limit=100`,
        });
        const bgEventsJson = bgEventsRes.json<{ count: number; events: TraceEventItem[] }>();
        assert.equal(bgEventsJson.count >= 4, true);
        assert.equal(bgEventsJson.events.every((item) => item.sessionId === bgSessionId), true);

        const untouchedEventsRes = await app2.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${untouchedSessionId}&order=desc&limit=100`,
        });
        assert.equal(untouchedEventsRes.json<{ count: number }>().count, 0);

        //M 2d. 关闭前台会话调试开关后不再继续追加事件；执行 DELETE 仅清空前台会话，绝不伤害后台会话轨迹。
        const disableFrontRes = await app2.inject({
          method: 'POST',
          url: `/api/sessions/${frontSessionId}/trace-mode`,
          payload: { enabled: false },
        });
        assert.equal(disableFrontRes.statusCode, 200);
        assert.equal(disableFrontRes.json<{ enabled: boolean }>().enabled, false);

        await app2.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: frontSessionId, text: '关闭录制后不应新增轨迹' },
        });
        const frontAfterDisableRes = await app2.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${frontSessionId}&order=asc&limit=100`,
        });
        assert.equal(frontAfterDisableRes.json<{ count: number }>().count, frontEventsJson.count);

        const deleteRes = await app2.inject({
          method: 'DELETE',
          url: `/api/sessions/${frontSessionId}/trace`,
        });
        assert.equal(deleteRes.statusCode, 200);
        const deleteJson = deleteRes.json<{ ok: boolean; sessionId: string; deletedCount: number }>();
        assert.equal(deleteJson.ok, true);
        assert.equal(deleteJson.sessionId, frontSessionId);
        assert.equal(deleteJson.deletedCount, frontEventsJson.count);

        const frontClearedRes = await app2.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${frontSessionId}&order=desc&limit=100`,
        });
        assert.equal(frontClearedRes.json<{ count: number }>().count, 0);

        const bgSurvivesRes = await app2.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${bgSessionId}&order=desc&limit=100`,
        });
        assert.equal(bgSurvivesRes.json<{ count: number }>().count, bgEventsJson.count);
      } finally {
        await jimu2.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. SEC-01 鉴权守卫（匿名 401、guest 与 worker_relay 403、member 放行普通会话但拒 peer_）及显式 recordMode=all 兼容',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0835-sec-');
      const bossToken = 'v0835-boss-token-001';
      const workerToken = 'v0835-worker-token-002';
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildOnDemandTraceConfigYaml({
          token: bossToken,
          workerToken,
          recordMode: 'all',
        }),
        startHttp: true,
        port: 0,
      });

      try {
        installEchoModelTransport(jimu);
        assert.equal(jimu.ctx.trace.getRecordMode(), 'all');
        const app = jimu.server!.getFastify();

        //M 3a. all 模式下普通消息全量写入（与旧版行为 100% 一致）。
        await app.inject({
          method: 'POST',
          url: '/api/message',
          payload: { bot: 'partner', sessionId: 'ses_sec_target', text: '全量模式下创建测试会话' },
        });
        await jimu.ctx.trace.flush();
        const seededEvents = await jimu.ctx.trace.querySessionTrace({ sessionId: 'ses_sec_target' });
        assert.equal(seededEvents.length >= 4, true);

        //M 3b. 创建 guest 与 member 登录用户并获取会话令牌。
        await jimu.ctx.auth.createUser({
          username: 'trace_guest_u',
          password: 'guest9_pass',
          role: 'guest',
        });
        await jimu.ctx.auth.createUser({
          username: 'trace_member_u',
          password: 'member9_pass',
          role: 'member',
        });

        const guestLoginRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.12',
          payload: { username: 'trace_guest_u', password: 'guest9_pass' },
        });
        const guestToken = guestLoginRes.json<{ token: string }>().token;

        const memberLoginRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.13',
          payload: { username: 'trace_member_u', password: 'member9_pass' },
        });
        const memberToken = memberLoginRes.json<{ token: string }>().token;

        const protectedRoutes: ReadonlyArray<{
          readonly method: 'GET' | 'POST' | 'DELETE';
          readonly url: string;
          readonly payload?: Record<string, unknown>;
        }> = [
          { method: 'GET', url: '/api/trace/events?sessionId=ses_sec_target&order=desc' },
          { method: 'GET', url: '/api/sessions/ses_sec_target/trace-mode' },
          { method: 'POST', url: '/api/sessions/ses_sec_target/trace-mode', payload: { enabled: true } },
          { method: 'GET', url: '/api/sessions/ses_sec_target/trace' },
          { method: 'DELETE', url: '/api/sessions/ses_sec_target/trace' },
        ];

        for (const ep of protectedRoutes) {
          const anonRes = await app.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.55',
            payload: ep.payload,
          });
          assert.equal(anonRes.statusCode, 401, `匿名访问 ${ep.method} ${ep.url} 应返回 401`);

          const guestRes = await app.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.55',
            headers: { authorization: `Bearer ${guestToken}` },
            payload: ep.payload,
          });
          assert.equal(guestRes.statusCode, 403, `guest 访问 ${ep.method} ${ep.url} 应返回 403`);

          const workerRemoteRes = await app.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.55',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: ep.payload,
          });
          assert.equal(workerRemoteRes.statusCode, 403, `远端 worker_relay 访问 ${ep.method} ${ep.url} 应返回 403`);

          const workerLocalRes = await app.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: ep.payload,
          });
          assert.equal(workerLocalRes.statusCode, 403, `回环 worker_relay 访问 ${ep.method} ${ep.url} 应返回 403`);
        }

        //M 3c. member 可读写普通会话轨迹，但禁止越权查看/操作 peer_ 访客隔离会话轨迹；boss_admin 全部放行。
        const memberReadOk = await app.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_sec_target&order=desc',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberReadOk.statusCode, 200);

        const memberPeerBlocked = await app.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=peer_001122334455',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberPeerBlocked.statusCode, 403);

        const invalidOrderRes = await app.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_sec_target&order=sideways',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(invalidOrderRes.statusCode, 400);

        const invalidModeBodyRes = await app.inject({
          method: 'POST',
          url: '/api/sessions/ses_sec_target/trace-mode',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${bossToken}` },
          payload: { enabled: 'yes' },
        });
        assert.equal(invalidModeBodyRes.statusCode, 400);

        //M 3d. P0-1 回归：缺省 sessionId 查全库对 member 拒返 403；淘汰出内存的 guest 会话及其快照对 member 同样 403。
        const memberAllTraceDenied = await app.inject({
          method: 'GET',
          url: '/api/trace/events',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberAllTraceDenied.statusCode, 403);

        const bossAllTraceOk = await app.inject({
          method: 'GET',
          url: '/api/trace/events',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossAllTraceOk.statusCode, 200);

        const evictedGuestSid = 'ses_guest_evicted_01';
        const evictedNow = Date.now();
        await jimu.ctx.db.upsert(
          {
            tableName: 'sessions',
            columns: {
              id: 'id',
              botId: 'bot_id',
              botName: 'bot_name',
              workspace: 'workspace',
              model: 'model',
              state: 'state',
              steps: 'steps',
              reply: 'reply',
              transcriptJson: 'transcript_json',
              metaJson: 'meta_json',
              kind: 'kind',
              originSessionId: 'origin_session_id',
              forkFromNodeId: 'fork_from_node_id',
              taskId: 'task_id',
              createdAt: 'created_at',
              updatedAt: 'updated_at',
            },
          },
          {
            id: evictedGuestSid,
            botId: 'partner',
            botName: '测试搭档',
            workspace: 'default',
            model: 'mock-llm/v0835-model',
            state: 'done',
            steps: 1,
            reply: 'guest reply',
            transcriptJson: '[]',
            metaJson: '{}',
            kind: 'guest',
            originSessionId: '',
            forkFromNodeId: '',
            taskId: '',
            createdAt: evictedNow,
            updatedAt: evictedNow,
          },
          'id',
          ['kind', 'updatedAt'],
        );
        const guestBlobRec = await jimu.ctx.trace.recordEvent({
          sessionId: evictedGuestSid,
          eventName: 'guest/isolated-step',
          kind: 'snapshot',
          source: 'test.sec',
          facts: { step: 1 },
          snapshot: { guestSecretPayload: 'guest-only-snap' },
        });
        const normalBlobRec = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_sec_target',
          eventName: 'front/normal-step',
          kind: 'snapshot',
          source: 'test.sec',
          facts: { step: 1 },
          snapshot: { frontPayload: 'front-ok-snap' },
        });
        await jimu.ctx.trace.flush();

        const memberEvictedGuestTrace = await app.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${evictedGuestSid}`,
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberEvictedGuestTrace.statusCode, 403);

        const memberEvictedGuestByPath = await app.inject({
          method: 'GET',
          url: `/api/sessions/${evictedGuestSid}/trace`,
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberEvictedGuestByPath.statusCode, 403);

        const memberEvictedGuestDel = await app.inject({
          method: 'DELETE',
          url: `/api/sessions/${evictedGuestSid}/trace`,
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberEvictedGuestDel.statusCode, 403);

        const memberGuestBlobDenied = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${guestBlobRec.blobHash!}`,
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberGuestBlobDenied.statusCode, 403);

        const memberFrontBlobOk = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${normalBlobRec.blobHash!}`,
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberFrontBlobOk.statusCode, 200);

        const bossGuestBlobOk = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${guestBlobRec.blobHash!}`,
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossGuestBlobOk.statusCode, 200);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '4. P0-2/P0-3/P0-5 回归：order=desc+afterSeq+limit 零跳号、空白新会话预设 traceEnabled 与并发 meta_json 零覆写',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0835-p0-reg-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildOnDemandTraceConfigYaml(),
        startHttp: true,
        port: 0,
      });

      try {
        const fastifyApp = jimu.server!.getFastify();
        const baseUrl = `http://${jimu.server!.getHost()}:${String(jimu.server!.getPort())}`;

        //M 4a. P0-2 回归：写入 20 条连续事件，order=desc&afterSeq=5&limit=5 精确拿到 [10, 9, 8, 7, 6] 且 latestSeq=10。
        const cursorSessionId = 'ses_p02_cursor';
        for (let idx = 1; idx <= 20; idx += 1) {
          await jimu.ctx.trace.recordEvent({
            sessionId: cursorSessionId,
            eventName: 'test/tick',
            kind: 'snapshot',
            source: 'test.cursor',
            facts: { index: idx },
          });
        }
        await jimu.ctx.trace.flush();

        const descWindowRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${cursorSessionId}&order=desc&afterSeq=5&limit=5`,
        });
        assert.equal(descWindowRes.statusCode, 200);
        const descWindowJson = descWindowRes.json<{
          latestSeq: number;
          events: TraceEventItem[];
        }>();
        assert.deepEqual(
          descWindowJson.events.map((item) => item.seq),
          [10, 9, 8, 7, 6],
        );
        assert.equal(descWindowJson.latestSeq, 10);

        const descLatestRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${cursorSessionId}&order=desc&limit=5`,
        });
        assert.equal(descLatestRes.statusCode, 200);
        const descLatestJson = descLatestRes.json<{
          latestSeq: number;
          events: TraceEventItem[];
        }>();
        assert.deepEqual(
          descLatestJson.events.map((item) => item.seq),
          [20, 19, 18, 17, 16],
        );
        assert.equal(descLatestJson.latestSeq, 20);

        //M 4b. P0-3 回归：新建空白会话首条消息直接携带 traceEnabled: true（同步与异步）均立即可录制并持久化。
        installEchoModelTransport(jimu);
        const syncBlankRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          payload: {
            bot: 'partner',
            text: '空白新建同步首轮开启录制',
            traceEnabled: true,
          },
        });
        assert.equal(syncBlankRes.statusCode, 200);
        const syncBlankJson = syncBlankRes.json<{ ok: boolean; sessionId: string }>();
        assert.equal(syncBlankJson.ok, true);

        const syncStored = await jimu.ctx.bots.getSession(syncBlankJson.sessionId);
        assert.equal(syncStored?.meta.traceEnabled, true);
        const syncEventsRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${syncBlankJson.sessionId}&order=desc&limit=100`,
        });
        assert.equal(syncEventsRes.json<{ count: number }>().count >= 4, true);

        const asyncBlankRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/message/async',
          payload: {
            bot: 'partner',
            text: '空白新建异步首轮开启录制',
            traceEnabled: true,
          },
        });
        assert.equal(asyncBlankRes.statusCode, 202);
        const asyncBlankJson = asyncBlankRes.json<{ ok: boolean; sessionId: string }>();
        const immediateModeRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/sessions/${asyncBlankJson.sessionId}/trace-mode`,
        });
        assert.equal(immediateModeRes.statusCode, 200);
        assert.equal(immediateModeRes.json<{ enabled: boolean }>().enabled, true);

        const asyncSseRes = await fetch(`${baseUrl}/api/sessions/${asyncBlankJson.sessionId}/events`);
        const asyncSseText = await asyncSseRes.text();
        assert.equal(asyncSseText.includes('event: trace'), true);
        assert.equal(asyncSseText.includes('event: done'), true);

        const asyncStored = await jimu.ctx.bots.getSession(asyncBlankJson.sessionId);
        assert.equal(asyncStored?.meta.traceEnabled, true);

        //M 4c. P0-3 竞态回归：轮次执行途中并发调用 POST /trace-mode，事务落盘绝不覆写已更新的 traceEnabled。
        let releaseSlowTurn: (() => void) | undefined;
        let markModelEntered: (() => void) | undefined;
        const modelEnteredPromise = new Promise<void>((resolve) => {
          markModelEntered = resolve;
        });
        const slowTurnGate = new Promise<void>((resolve) => {
          releaseSlowTurn = resolve;
        });
        jimu.ctx.modelPi.setTransport(async () => {
          markModelEntered?.();
          await slowTurnGate;
          return piAi.fauxAssistantMessage('echo:slow-turn-done');
        });

        const raceSessionId = 'ses_meta_race_guard';
        const slowTurnPromise = fastifyApp.inject({
          method: 'POST',
          url: '/api/message',
          payload: {
            bot: 'partner',
            sessionId: raceSessionId,
            text: '并发写 meta_json 竞态测试',
          },
        });
        await modelEnteredPromise;

        const midToggleRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/sessions/${raceSessionId}/trace-mode`,
          payload: { enabled: true },
        });
        assert.equal(midToggleRes.statusCode, 200);
        assert.equal(midToggleRes.json<{ enabled: boolean }>().enabled, true);

        releaseSlowTurn?.();
        const raceTurnRes = await slowTurnPromise;
        assert.equal(raceTurnRes.statusCode, 200);

        const afterRaceStored = await jimu.ctx.bots.getSession(raceSessionId);
        assert.equal(afterRaceStored?.meta.traceEnabled, true);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
