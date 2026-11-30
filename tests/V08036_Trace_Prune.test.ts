/**
 * v0.8.036 Track B 全链路验收测试：
 * 1. GET /api/trace/events 与 GET /api/sessions/:id/trace 的 beforeSeq 倒序无跳帧翻页、hasMore/oldestSeq 及参数校验；
 * 2. GET /api/trace/stats 与 POST /api/trace/prune 的严格 boss_admin 鉴权边界（匿名 401，member/guest/worker_relay 一律 403）；
 * 3. olderThanDays 按毫秒时间戳精准清理旧事件、精准保留仍被引用（含共享去重）的 context_blobs 并回收全部孤儿快照；
 * 4. clearAll: true + compactWal: true 全量清空、WAL checkpoint 整理与 statsAfter 一致性复核。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import type { TraceEventItem, TraceStorageStats } from '../src/plugins/trace/index.ts';
import * as testTmp from './TestTmp.ts';

/** 构造 v0.8.036 Track B 隔离测试 YAML 配置。 */
function buildTracePruneConfigYaml(options?: {
  readonly token?: string;          /** 管理员主访问令牌 */
  readonly workerToken?: string;    /** 外部协同专用令牌 */
  readonly recordMode?: 'on_demand' | 'all'; /** 轨迹录制模式 */
}): string {
  const token = options?.token ?? '';
  const workerToken = options?.workerToken ?? '';
  const recordMode = options?.recordMode ?? 'on_demand';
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
    '    api_key: sk-v0836-prune-test-key',
    '    models:',
    '      - v0836-model',
    'bots:',
    '  - id: partner',
    '    name: 轨迹验证助手',
    '    model: mock-llm/v0836-model',
    '    system_prompt: 你是严谨的轨迹测试助手。',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - auth',
    '  - security-gate',
    '  - name: trace',
    '    config:',
    `      recordMode: ${recordMode}`,
    '  - agent-core',
    '  - web-api',
  ].join('\n');
}

void test.describe('v0.8.036 Track B：Trace beforeSeq 向前翻页与管理员存储统计/瘦身工具', () => {
  void test.it(
    '1. beforeSeq 倒序无跳帧分页、hasMore/oldestSeq 精确计算、onlyKeyVars 兼容与非法参数 400',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0836-beforeseq-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildTracePruneConfigYaml(),
        startHttp: true,
        port: 0,
      });

      try {
        const fastifyApp = jimu.server!.getFastify();
        const targetSessionId = 'ses_page_main';
        const otherSessionId = 'ses_page_other';
        const expectedSeqs: number[] = [];

        //M 写入 15 条目标会话事件并交错插入 3 条其他会话事件，验证严格会话隔离与无跳帧翻页。
        for (let idx = 1; idx <= 15; idx += 1) {
          const changedValue = Math.ceil(idx / 2);
          const recorded = await jimu.ctx.trace.recordEvent({
            sessionId: targetSessionId,
            eventName: 'step/tick',
            kind: 'snapshot',
            source: 'test.beforeSeq',
            facts: { bucket: changedValue },
          });
          expectedSeqs.push(recorded.seq);
          if (idx % 5 === 0) {
            await jimu.ctx.trace.recordEvent({
              sessionId: otherSessionId,
              eventName: 'other/noise',
              kind: 'snapshot',
              source: 'test.beforeSeq',
              facts: { noise: idx },
            });
          }
        }
        await jimu.ctx.trace.flush();

        const expectedDescSeqs = [...expectedSeqs].reverse();

        //M 第 1 页：最新 5 条，hasMore=true。
        const page1Res = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${targetSessionId}&order=desc&limit=5`,
        });
        assert.equal(page1Res.statusCode, 200);
        const page1 = page1Res.json<{
          ok: boolean;
          count: number;
          latestSeq: number;
          oldestSeq: number | null;
          hasMore: boolean;
          events: TraceEventItem[];
        }>();
        assert.equal(page1.ok, true);
        assert.equal(page1.count, 5);
        assert.equal(page1.hasMore, true);
        assert.deepEqual(
          page1.events.map((item) => item.seq),
          expectedDescSeqs.slice(0, 5),
        );
        assert.equal(page1.latestSeq, expectedDescSeqs[0]);
        assert.equal(page1.oldestSeq, expectedDescSeqs[4]);

        //M 第 2 页：beforeSeq = page1.oldestSeq，精准拿到第 6~10 条，零重叠零跳帧。
        const page2Res = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${targetSessionId}&order=desc&beforeSeq=${String(page1.oldestSeq)}&limit=5`,
        });
        assert.equal(page2Res.statusCode, 200);
        const page2 = page2Res.json<{
          count: number;
          oldestSeq: number | null;
          hasMore: boolean;
          events: TraceEventItem[];
        }>();
        assert.equal(page2.count, 5);
        assert.equal(page2.hasMore, true);
        assert.deepEqual(
          page2.events.map((item) => item.seq),
          expectedDescSeqs.slice(5, 10),
        );
        assert.equal(page2.oldestSeq, expectedDescSeqs[9]);

        //M 第 3 页（末页正好 5 条）：hasMore 必须精确为 false。
        const page3Res = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${targetSessionId}&order=desc&beforeSeq=${String(page2.oldestSeq)}&limit=5`,
        });
        assert.equal(page3Res.statusCode, 200);
        const page3 = page3Res.json<{
          count: number;
          oldestSeq: number | null;
          hasMore: boolean;
          events: TraceEventItem[];
        }>();
        assert.equal(page3.count, 5);
        assert.equal(page3.hasMore, false);
        assert.deepEqual(
          page3.events.map((item) => item.seq),
          expectedDescSeqs.slice(10, 15),
        );
        assert.equal(page3.oldestSeq, expectedDescSeqs[14]);

        //M 第 4 页（已到最老）：返回空列表、hasMore=false、oldestSeq=null。
        const page4Res = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${targetSessionId}&order=desc&beforeSeq=${String(page3.oldestSeq)}&limit=5`,
        });
        assert.equal(page4Res.statusCode, 200);
        const page4 = page4Res.json<{
          count: number;
          oldestSeq: number | null;
          hasMore: boolean;
          events: TraceEventItem[];
        }>();
        assert.equal(page4.count, 0);
        assert.equal(page4.hasMore, false);
        assert.equal(page4.oldestSeq, null);

        //M 校验 3 页拼接严格等于全量倒序列表，且全部属于目标会话。
        const combined = [...page1.events, ...page2.events, ...page3.events];
        assert.deepEqual(
          combined.map((item) => item.seq),
          expectedDescSeqs,
        );
        assert.equal(combined.every((item) => item.sessionId === targetSessionId), true);

        //M 校验单会话路由 GET /api/sessions/:id/trace 同样支持 beforeSeq、hasMore 与 oldestSeq。
        const sessionRouteRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/sessions/${targetSessionId}/trace?order=desc&beforeSeq=${String(page1.oldestSeq)}&limit=5`,
        });
        assert.equal(sessionRouteRes.statusCode, 200);
        const sessionRouteJson = sessionRouteRes.json<{
          hasMore: boolean;
          oldestSeq: number | null;
          events: TraceEventItem[];
        }>();
        assert.equal(sessionRouteJson.hasMore, true);
        assert.equal(sessionRouteJson.oldestSeq, expectedDescSeqs[9]);
        assert.deepEqual(
          sessionRouteJson.events.map((item) => item.seq),
          expectedDescSeqs.slice(5, 10),
        );

        //M 校验 onlyKeyVars=1 组合 beforeSeq 翻页精准（15 条中奇数索引 8 条发生了 bucket 变更）。
        const kvPage1Res = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/events?sessionId=${targetSessionId}&order=desc&onlyKeyVars=1&limit=4`,
        });
        assert.equal(kvPage1Res.statusCode, 200);
        const kvPage1 = kvPage1Res.json<{
          hasMore: boolean;
          oldestSeq: number | null;
          events: TraceEventItem[];
        }>();
        assert.equal(kvPage1.events.length, 4);
        assert.equal(kvPage1.hasMore, true);
        const kvPage2Res = await fastifyApp.inject({
          method: 'GET',
          url:
            `/api/trace/events?sessionId=${targetSessionId}&order=desc&onlyKeyVars=1`
            + `&beforeSeq=${String(kvPage1.oldestSeq)}&limit=4`,
        });
        assert.equal(kvPage2Res.statusCode, 200);
        const kvPage2 = kvPage2Res.json<{ hasMore: boolean; events: TraceEventItem[] }>();
        assert.equal(kvPage2.events.length, 4);
        assert.equal(kvPage2.hasMore, false);

        //M 校验大批量（260 条，跨越 batchSize=200 分批小窗扫描）下 onlyKeyVars=1 + beforeSeq 精准分页无漏条无重复。
        const batchSessionId = 'ses_kv_batch_scan';
        const expectedBatchKeySeqs: number[] = [];
        for (let batchIdx = 1; batchIdx <= 260; batchIdx += 1) {
          const phase = Math.floor((batchIdx - 1) / 35);
          const recorded = await jimu.ctx.trace.recordEvent({
            sessionId: batchSessionId,
            eventName: 'batch/tick',
            kind: 'snapshot',
            source: 'test.batchOnlyKeyVars',
            facts: { phase },
          });
          if (recorded.changedKeys.length > 0) {
            expectedBatchKeySeqs.push(recorded.seq);
          }
        }
        await jimu.ctx.trace.flush();
        assert.equal(expectedBatchKeySeqs.length, 8, '260 条跨批事件应产生 8 条关键变量变更事件');

        const expectedBatchDescSeqs = [...expectedBatchKeySeqs].reverse();
        const collectedBatchSeqs: number[] = [];
        let batchBeforeSeq: number | undefined;
        let batchPageLoops = 0;
        let keepPaging = true;
        while (keepPaging) {
          batchPageLoops += 1;
          assert.ok(batchPageLoops <= 10, '分批扫描分页循环次数异常');
          let queryUrl = `/api/trace/events?sessionId=${batchSessionId}&order=desc&onlyKeyVars=1&limit=3`;
          if (batchBeforeSeq !== undefined) {
            queryUrl += `&beforeSeq=${String(batchBeforeSeq)}`;
          }
          const batchPageRes = await fastifyApp.inject({ method: 'GET', url: queryUrl });
          assert.equal(batchPageRes.statusCode, 200);
          const batchPage = batchPageRes.json<{
            hasMore: boolean;
            oldestSeq: number | null;
            events: TraceEventItem[];
          }>();
          for (const ev of batchPage.events) {
            assert.ok(ev.changedKeys.length > 0, 'onlyKeyVars=1 返回事件必须含关键变量变更');
            collectedBatchSeqs.push(ev.seq);
          }
          keepPaging = batchPage.hasMore;
          if (keepPaging) {
            assert.notEqual(batchPage.oldestSeq, null);
            batchBeforeSeq = batchPage.oldestSeq!;
          }
        }
        assert.equal(batchPageLoops, 3, '8 条变更事件按 limit=3 应恰好分 3 页（3+3+2）');
        assert.deepEqual(collectedBatchSeqs, expectedBatchDescSeqs);

        //M 校验非法 beforeSeq 与互斥参数返回 400。
        const invalidUrls = [
          `/api/trace/events?sessionId=${targetSessionId}&beforeSeq=0`,
          `/api/trace/events?sessionId=${targetSessionId}&beforeSeq=-3`,
          `/api/trace/events?sessionId=${targetSessionId}&beforeSeq=abc`,
          `/api/trace/events?sessionId=${targetSessionId}&afterSeq=1&beforeSeq=10`,
        ];
        for (const badUrl of invalidUrls) {
          const badRes = await fastifyApp.inject({ method: 'GET', url: badUrl });
          assert.equal(badRes.statusCode, 400, `非法参数 ${badUrl} 应返回 400`);
        }
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. SEC-01 角色鉴权守卫：/api/trace/stats 与 /api/trace/prune 仅允许 boss_admin，member/guest/worker_relay 一律 403',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0836-rbac-');
      const bossToken = 'v0836-boss-secret-token';
      const workerToken = 'v0836-worker-secret-token';
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildTracePruneConfigYaml({ token: bossToken, workerToken }),
        startHttp: true,
        port: 0,
      });

      try {
        const fastifyApp = jimu.server!.getFastify();
        jimu.ctx.sessions.create({ id: 'ses_rbac_normal', model: 'mock/echo', kind: 'front' });
        await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_rbac_normal',
          eventName: 'rbac/check',
          kind: 'snapshot',
          source: 'test.rbac',
          facts: { step: 1 },
          snapshot: { payload: 'rbac-snap' },
        });
        await jimu.ctx.trace.flush();

        await jimu.ctx.auth.createUser({
          username: 'v0836_member',
          password: 'member_pass_99',
          role: 'member',
        });
        await jimu.ctx.auth.createUser({
          username: 'v0836_guest',
          password: 'guest_pass_99',
          role: 'guest',
        });

        const memberLogin = await fastifyApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.21',
          payload: { username: 'v0836_member', password: 'member_pass_99' },
        });
        const memberToken = memberLogin.json<{ token: string }>().token;

        const guestLogin = await fastifyApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.22',
          payload: { username: 'v0836_guest', password: 'guest_pass_99' },
        });
        const guestToken = guestLogin.json<{ token: string }>().token;

        const adminEndpoints: ReadonlyArray<{
          readonly method: 'GET' | 'POST';
          readonly url: string;
          readonly payload?: Record<string, unknown>;
        }> = [
          { method: 'GET', url: '/api/trace/stats' },
          { method: 'POST', url: '/api/trace/prune', payload: { olderThanDays: 7, compactWal: true } },
        ];

        for (const ep of adminEndpoints) {
          const anonRes = await fastifyApp.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.80',
            payload: ep.payload,
          });
          assert.equal(anonRes.statusCode, 401, `匿名访问 ${ep.url} 应返回 401`);

          const memberRes = await fastifyApp.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.80',
            headers: { authorization: `Bearer ${memberToken}` },
            payload: ep.payload,
          });
          assert.equal(memberRes.statusCode, 403, `member 访问 ${ep.url} 应返回 403`);

          const guestRes = await fastifyApp.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.80',
            headers: { authorization: `Bearer ${guestToken}` },
            payload: ep.payload,
          });
          assert.equal(guestRes.statusCode, 403, `guest 访问 ${ep.url} 应返回 403`);

          const workerRemoteRes = await fastifyApp.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '203.0.113.80',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: ep.payload,
          });
          assert.equal(workerRemoteRes.statusCode, 403, `远端 worker_relay 访问 ${ep.url} 应返回 403`);

          const workerLocalRes = await fastifyApp.inject({
            method: ep.method,
            url: ep.url,
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: ep.payload,
          });
          assert.equal(workerLocalRes.statusCode, 403, `回环 worker_relay 访问 ${ep.url} 应返回 403`);
        }

        //M 确认 member 仍可带 beforeSeq 访问普通会话，但禁止全局查库与 peer_ 访客会话。
        const memberNormalOk = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=ses_rbac_normal&order=desc&beforeSeq=9999&limit=10',
          remoteAddress: '203.0.113.80',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberNormalOk.statusCode, 200);

        const memberGlobalDenied = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?beforeSeq=9999&order=desc',
          remoteAddress: '203.0.113.80',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberGlobalDenied.statusCode, 403);

        const memberPeerDenied = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/events?sessionId=peer_guest_999&beforeSeq=9999',
          remoteAddress: '203.0.113.80',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberPeerDenied.statusCode, 403);

        //M 确认 boss_admin 远端持主令牌可访问 /api/trace/stats，且非法 prune 请求体返回 400。
        const bossStatsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/stats',
          remoteAddress: '203.0.113.80',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossStatsRes.statusCode, 200);
        assert.equal(bossStatsRes.json<{ ok: boolean; eventCount: number }>().eventCount, 1);

        const badBodies: readonly unknown[] = [
          {},
          { clearAll: false, compactWal: false },
          { olderThanDays: -1 },
          { olderThanDays: 36501 },
          { olderThanDays: 1e308 },
          { olderThanDays: '7' },
          { clearAll: 'true' },
          { compactWal: 'yes' },
        ];
        for (const badPayload of badBodies) {
          const badPruneRes = await fastifyApp.inject({
            method: 'POST',
            url: '/api/trace/prune',
            remoteAddress: '203.0.113.80',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: badPayload as Record<string, unknown>,
          });
          assert.equal(badPruneRes.statusCode, 400, `非法 prune 入参应返回 400: ${JSON.stringify(badPayload)}`);
        }
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. olderThanDays 按时间清理精准保留共享/在用 blob 并回收孤儿 blob，随后 clearAll + compactWal 全量清空复查',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0836-prune-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildTracePruneConfigYaml({ recordMode: 'on_demand' }),
        startHttp: true,
        port: 0,
      });

      try {
        const fastifyApp = jimu.server!.getFastify();
        const sharedSnapshot = { kind: 'shared-system-prefix', body: '共享去重提示词内容'.repeat(40) };
        const oldOnlySnapshot = { kind: 'old-only-snapshot', body: '仅旧事件引用的快照'.repeat(30) };
        const recentOnlySnapshot = { kind: 'recent-only-snapshot', body: '仅新事件引用的快照'.repeat(30) };
        const preOrphanSnapshot = { kind: 'pre-orphan-snapshot', body: '已删会话遗留的孤儿快照'.repeat(20) };

        //M 写入 2 条旧事件（分别引用 oldOnly 与 shared）、2 条新事件（分别引用 shared 与 recentOnly）及 1 条即将清空形成孤儿的事件。
        const oldOnlyEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_old',
          eventName: 'history/old-unique',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { tag: 'old-only' },
          snapshot: oldOnlySnapshot,
        });
        const oldSharedEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_old',
          eventName: 'history/old-shared',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { tag: 'old-shared' },
          snapshot: sharedSnapshot,
        });
        const recentSharedEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_recent',
          eventName: 'history/recent-shared',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { tag: 'recent-shared' },
          snapshot: sharedSnapshot,
        });
        const recentOnlyEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_recent',
          eventName: 'history/recent-unique',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { tag: 'recent-only' },
          snapshot: recentOnlySnapshot,
        });
        const orphanSeedEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_will_clear',
          eventName: 'history/will-clear',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { tag: 'orphan-seed' },
          snapshot: preOrphanSnapshot,
        });
        await jimu.ctx.trace.flush();

        //M 校验 sharedSnapshot 确实被内容寻址去重为同一哈希。
        assert.equal(oldSharedEv.blobHash, recentSharedEv.blobHash);
        assert.notEqual(oldOnlyEv.blobHash, null);
        assert.notEqual(recentOnlyEv.blobHash, null);
        assert.notEqual(orphanSeedEv.blobHash, null);

        //M 先清空 ses_will_clear，制造 1 个现成孤儿 blob；并将 ses_old 的 2 条事件时间戳回调到 10 天前（毫秒）。
        const clearSingleRes = await fastifyApp.inject({
          method: 'DELETE',
          url: '/api/sessions/ses_will_clear/trace',
        });
        assert.equal(clearSingleRes.statusCode, 200);

        const tenDaysAgoMs = Date.now() - 10 * 86_400_000;
        await jimu.ctx.db.execute(
          'UPDATE `trace_events` SET `created_at` = ? WHERE `session_id` = ?',
          [tenDaysAgoMs, 'ses_old'],
        );

        //M 清理前查询 GET /api/trace/stats：4 条事件、2 个会话、4 个 blob（其中 1 个现成孤儿）、主库字节数非空。
        const statsBeforeRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/stats',
        });
        assert.equal(statsBeforeRes.statusCode, 200);
        const statsBefore = statsBeforeRes.json<{ ok: boolean } & TraceStorageStats>();
        assert.equal(statsBefore.ok, true);
        assert.equal(statsBefore.eventCount, 4);
        assert.equal(statsBefore.sessionCount, 2);
        assert.equal(statsBefore.blobCount, 4);
        assert.equal(statsBefore.orphanBlobCount, 1);
        assert.equal(statsBefore.blobBytes > 0, true);
        assert.equal(statsBefore.recordMode, 'on_demand');
        assert.equal(typeof statsBefore.dbFileBytes, 'number');
        assert.equal((statsBefore.dbFileBytes ?? 0) > 0, true);

        //M 执行按时间瘦身：olderThanDays=7 + compactWal=true。
        const prune7dRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/trace/prune',
          payload: { olderThanDays: 7, compactWal: true },
        });
        assert.equal(prune7dRes.statusCode, 200);
        const prune7d = prune7dRes.json<{
          ok: boolean;
          deletedEvents: number;
          deletedOrphanBlobs: number;
          walCompacted: boolean;
          statsAfter: TraceStorageStats;
        }>();
        assert.equal(prune7d.ok, true);
        assert.equal(prune7d.deletedEvents, 2);
        assert.equal(prune7d.deletedOrphanBlobs, 2);
        assert.equal(prune7d.walCompacted, true);
        assert.equal(prune7d.statsAfter.eventCount, 2);
        assert.equal(prune7d.statsAfter.sessionCount, 1);
        assert.equal(prune7d.statsAfter.blobCount, 2);
        assert.equal(prune7d.statsAfter.orphanBlobCount, 0);

        //M 关键断言：仍被保留事件引用的共享 blob 与新事件 blob 必须完好可读，孤儿 blob 已彻底回收返回 404。
        const sharedBlobRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/blobs/${recentSharedEv.blobHash!}`,
        });
        assert.equal(sharedBlobRes.statusCode, 200);

        const recentBlobRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/blobs/${recentOnlyEv.blobHash!}`,
        });
        assert.equal(recentBlobRes.statusCode, 200);

        const oldOnlyBlobRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/blobs/${oldOnlyEv.blobHash!}`,
        });
        assert.equal(oldOnlyBlobRes.statusCode, 404);

        const preOrphanBlobRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/trace/blobs/${orphanSeedEv.blobHash!}`,
        });
        assert.equal(preOrphanBlobRes.statusCode, 404);

        //M 执行 clearAll: true + compactWal: true 全量清空并复查 /api/trace/stats。
        const pruneAllRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/trace/prune',
          payload: { clearAll: true, compactWal: true },
        });
        assert.equal(pruneAllRes.statusCode, 200);
        const pruneAll = pruneAllRes.json<{
          ok: boolean;
          deletedEvents: number;
          deletedOrphanBlobs: number;
          walCompacted: boolean;
          statsAfter: TraceStorageStats;
        }>();
        assert.equal(pruneAll.ok, true);
        assert.equal(pruneAll.deletedEvents, 2);
        assert.equal(pruneAll.deletedOrphanBlobs, 2);
        assert.equal(pruneAll.walCompacted, true);
        assert.equal(pruneAll.statsAfter.eventCount, 0);
        assert.equal(pruneAll.statsAfter.sessionCount, 0);
        assert.equal(pruneAll.statsAfter.blobCount, 0);
        assert.equal(pruneAll.statsAfter.orphanBlobCount, 0);
        assert.equal(pruneAll.statsAfter.blobBytes, 0);

        const statsAfterAllRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/trace/stats',
        });
        assert.equal(statsAfterAllRes.statusCode, 200);
        const statsAfterAll = statsAfterAllRes.json<TraceStorageStats>();
        assert.equal(statsAfterAll.eventCount, 0);
        assert.equal(statsAfterAll.sessionCount, 0);
        assert.equal(statsAfterAll.blobCount, 0);
        assert.equal(statsAfterAll.orphanBlobCount, 0);
        assert.equal(statsAfterAll.blobBytes, 0);

        //M 额外验证仅传 compactWal: true 可独立回收孤儿缓存并整理 WAL，而不误删现有事件。
        const keepEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_keep',
          eventName: 'keep/step',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { stay: true },
          snapshot: { keep: 'stay' },
        });
        const tempEv = await jimu.ctx.trace.recordEvent({
          sessionId: 'ses_temp',
          eventName: 'temp/step',
          kind: 'snapshot',
          source: 'test.prune',
          facts: { stay: false },
          snapshot: { temp: 'orphan-me' },
        });
        await jimu.ctx.trace.flush();
        await jimu.ctx.trace.clearSessionTrace({ sessionId: 'ses_temp' });

        const compactOnlyRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/trace/prune',
          payload: { compactWal: true },
        });
        assert.equal(compactOnlyRes.statusCode, 200);
        const compactOnly = compactOnlyRes.json<{
          deletedEvents: number;
          deletedOrphanBlobs: number;
          walCompacted: boolean;
          statsAfter: TraceStorageStats;
        }>();
        assert.equal(compactOnly.deletedEvents, 0);
        assert.equal(compactOnly.deletedOrphanBlobs, 1);
        assert.equal(compactOnly.walCompacted, true);
        assert.equal(compactOnly.statsAfter.eventCount, 1);
        assert.equal(compactOnly.statsAfter.blobCount, 1);
        assert.equal(compactOnly.statsAfter.orphanBlobCount, 0);
        const keepBlobRecord = await jimu.ctx.trace.getSnapshotBlob({ hash: keepEv.blobHash! });
        const tempBlobRecord = await jimu.ctx.trace.getSnapshotBlob({ hash: tempEv.blobHash! });
        assert.notEqual(keepBlobRecord, undefined);
        assert.equal(tempBlobRecord, undefined);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
