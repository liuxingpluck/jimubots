/**
 * Stage 3 Track 3 全量实测：
 * 1. trace 全量内外事件捕获（internal/dispatch + trace/record）、seq 单调递增（含跨重启续增）、changedKeys 变量差分与 onlyKeyVars 过滤；
 * 2. context_blobs 内容寻址 SHA-256 去重（同内容写 10 次库里仅存 1 份）与按 hash 懒加载；
 * 3. SEC-02 脱敏防密钥泄露（落库与返回双保险）、src7 v1.3.7 旁听写库异常不炸主循环、#762 schema_version 守卫；
 * 4. SEC-01 HTTP 只读路由鉴权（远端 401 / 远端持令牌 200 / 本机 200）；
 * 5. context-fit 第 1 轮建档冻结 vs 第 2 轮 MD5 命中跳过 vs 基因变更走尾部 Diff、图片按 1500 Token 计、压缩触发清空尾部指纹重锚；
 * 6. session/before-model 自动工具名排序、轻量裁剪护栏（不改原历史）及向 trace 上报 tokensBefore -> tokensAfter 与 md5Hit。
 */
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as dbDriver from '../src/plugins/db/drivers/DbDriver.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as contextFitPlugin from '../src/plugins/agent-core/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as mockEcho from '../src/plugins/mock-echo/index.ts';
import * as tracePlugin from '../src/plugins/trace/index.ts';
import * as serverMod from '../src/Server.ts';
import type { ToolSummary } from '../src/Tools.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 构建用于测试 trace + context-fit 的最小有效 YAML 配置（先挂基础插件）。 */
function buildStage3ConfigYaml(token: string = ''): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${token}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    'bots:',
    '  - id: alpha',
    '    name: 追踪测试机',
    '    model: mock/echo',
    '    system_prompt: 你是严谨的轨迹测试助手',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  ].join('\n');
}

/** 构造已装配好 trace 与 context-fit（可选带 HTTP 服务）的隔离测试环境。 */
async function createStage3App(options?: {
  readonly dataDir?: string;
  readonly token?: string;
  readonly startHttp?: boolean;
  readonly contextFitConfig?: Record<string, unknown>;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options?.dataDir,
    configYaml: buildStage3ConfigYaml(options?.token ?? ''),
    startHttp: false,
  });
  await jimu.ctx.plugin(tracePlugin, { recordMode: 'all' });
  let agentCoreConfig: Record<string, unknown> | undefined;
  if (options?.contextFitConfig !== undefined) {
    agentCoreConfig = { contextFit: options.contextFitConfig };
  }
  await jimu.ctx.plugin(pluginsIndex.getPlugin('agent-core')!, agentCoreConfig);

  let httpServer: serverMod.JimuHttpServer | undefined;
  if (options?.startHttp === true) {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    await httpServer.start();
  }

  return {
    jimu,
    httpServer,
    async close(): Promise<void> {
      if (httpServer !== undefined) {
        await httpServer.close();
      }
      await jimu.close();
    },
  };
}

void test.describe('Stage 3 Track 3：全量事件轨迹快照与上下文 MD5 压缩重锚', () => {
  void test.it('全量内外事件捕获、seq 单调递增、changedKeys 精准差分与 onlyKeyVars 增量查询', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-trace-seq-');
    mockEcho.resetTrace();
    const env = await createStage3App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const session = ctx.sessions.create({ id: 'ses_trace_1', kind: 'front', model: 'mock/echo' });
      session.send('use-tool: hello trace');
      const finalRow = await session.run();
      assert.equal(finalRow.state, 'done');
      assert.equal(finalRow.reply, 'final(UPPER:HELLO TRACE)');

      //M 验证内外部事件均已被全量捕获，且 seq 严格单调递增。
      const allSessionEvents = await ctx.trace.querySessionTrace({ sessionId: 'ses_trace_1' });
      assert.equal(allSessionEvents.length >= 10, true);
      for (let i = 1; i < allSessionEvents.length; i += 1) {
        assert.equal(allSessionEvents[i].seq > allSessionEvents[i - 1].seq, true);
      }

      const eventNames = allSessionEvents.map((item) => item.eventName);
      assert.equal(eventNames.includes('session/new-message'), true);
      assert.equal(eventNames.includes('session/before-model'), true);
      assert.equal(eventNames.includes('context-fit/before-model'), true);
      assert.equal(eventNames.includes('session/after-model'), true);
      assert.equal(eventNames.includes('session/before-tool'), true);
      assert.equal(eventNames.includes('session/after-tool'), true);
      assert.equal(eventNames.includes('session/change'), true);

      //M 验证显式 recordEvent 的变量差分检测 changedKeys 与 onlyKeyVars / afterSeq 精确过滤。
      const ev1 = await ctx.trace.recordEvent({
        sessionId: 'ses_vars_diff',
        eventName: 'custom/step',
        kind: 'snapshot',
        source: 'test.diff',
        facts: { step: 1, model: 'm1', status: 'init' },
      });
      const ev2 = await ctx.trace.recordEvent({
        sessionId: 'ses_vars_diff',
        eventName: 'custom/step',
        kind: 'snapshot',
        source: 'test.diff',
        facts: { step: 1, model: 'm1', status: 'init' },
      });
      const ev3 = await ctx.trace.recordEvent({
        sessionId: 'ses_vars_diff',
        eventName: 'custom/step',
        kind: 'snapshot',
        source: 'test.diff',
        facts: { step: 2, model: 'm1', status: 'done' },
      });

      assert.deepEqual(ev1.changedKeys, ['step', 'model', 'status']);
      assert.deepEqual(ev2.changedKeys, []);
      assert.deepEqual(ev3.changedKeys, ['step', 'status']);

      const allDiffEvents = await ctx.trace.querySessionTrace({ sessionId: 'ses_vars_diff' });
      assert.equal(allDiffEvents.length, 3);

      const onlyChanged = await ctx.trace.querySessionTrace({ sessionId: 'ses_vars_diff', onlyKeyVars: true });
      assert.deepEqual(
        onlyChanged.map((item) => item.seq),
        [ev1.seq, ev3.seq],
      );

      const afterFirst = await ctx.trace.querySessionTrace({ sessionId: 'ses_vars_diff', afterSeq: ev1.seq });
      assert.deepEqual(
        afterFirst.map((item) => item.seq),
        [ev2.seq, ev3.seq],
      );
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('context_blobs 同内容写入 10 次库里仅存 1 份（键序不同亦归一化去重）', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-blob-dedup-');
    const env = await createStage3App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const largePrompt = '稳定系统前缀内容。'.repeat(200);
      const hashes: string[] = [];
      for (let round = 0; round < 10; round += 1) {
        let snapshotPayload: Record<string, unknown> = {
          systemPrefix: largePrompt,
          tools: ['alpha', 'beta'],
          meta: { version: 1, region: 'cn' },
        };
        if (round % 2 === 1) {
          snapshotPayload = {
            meta: { region: 'cn', version: 1 },
            tools: ['alpha', 'beta'],
            systemPrefix: largePrompt,
          };
        }
        const recorded = await ctx.trace.recordEvent({
          sessionId: 'ses_dedup',
          eventName: 'context-fit/snapshot',
          kind: 'context-fit',
          source: 'test.dedup',
          facts: { round, samePrompt: true },
          snapshot: snapshotPayload,
        });
        assert.notEqual(recorded.blobHash, null);
        hashes.push(recorded.blobHash as string);
      }

      const uniqueHashes = new Set(hashes);
      assert.equal(uniqueHashes.size, 1);
      const onlyHash = hashes[0];

      const countRows = await ctx.db.query<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM `context_blobs` WHERE `hash` = ?',
        [onlyHash],
      );
      assert.equal(Number(countRows[0]?.cnt ?? 0), 1);

      const loadedBlob = await ctx.trace.getSnapshotBlob({ hash: onlyHash });
      assert.notEqual(loadedBlob, undefined);
      assert.equal(loadedBlob?.hash, onlyHash);
      assert.equal(loadedBlob?.content.includes('稳定系统前缀内容'), true);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('SEC-02 脱敏防密钥泄露（facts 与 context_blobs 落库及返回全掩码）', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-sec02-mask-');
    const env = await createStage3App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const secrets = [
        'sk-secret-key-alpha-999',
        'tok-secret-value-888',
        'plain-pass-777',
        'scrypt$secret-hash-666',
        'sha256-secret-hash-555',
        'client-secret-444',
        'jwt-bearer-secret-333',
        'inline-key-222',
      ];

      const recorded = await ctx.trace.recordEvent({
        sessionId: 'ses_sec02',
        eventName: 'config/audit',
        kind: 'snapshot',
        source: 'test.sec02',
        facts: {
          model: 'offline-llm/v1',
          api_key: secrets[0],
          token: secrets[1],
          password: secrets[2],
          password_scrypt: secrets[3],
          password_sha256: secrets[4],
        },
        snapshot: {
          provider: {
            base_url: 'https://api.example.com/v1',
            api_key: secrets[0],
          },
          oauth: {
            clientSecret: secrets[5],
            authorization: `Bearer ${secrets[6]}`,
          },
          rawLine: `api_key=${secrets[7]} Authorization: Bearer ${secrets[6]}`,
        },
      });

      assert.equal(recorded.facts.model, 'offline-llm/v1');
      assert.equal(recorded.facts.api_key, '***');
      assert.equal(recorded.facts.token, '***');
      assert.equal(recorded.facts.password, '***');
      assert.equal(recorded.facts.password_scrypt, '***');
      assert.equal(recorded.facts.password_sha256, '***');

      const events = await ctx.trace.querySessionTrace({ sessionId: 'ses_sec02' });
      assert.equal(events.length, 1);
      const blob = await ctx.trace.getSnapshotBlob({ hash: recorded.blobHash as string });
      assert.notEqual(blob, undefined);

      const rawDbEvents = await ctx.db.query<{ facts_json: string }>(
        'SELECT facts_json FROM `trace_events` WHERE `session_id` = ?',
        ['ses_sec02'],
      );
      const rawDbBlobs = await ctx.db.query<{ content: string }>(
        'SELECT content FROM `context_blobs` WHERE `hash` = ?',
        [recorded.blobHash],
      );

      const combinedSerialized = [
        JSON.stringify(events),
        blob?.content ?? '',
        rawDbEvents[0]?.facts_json ?? '',
        rawDbBlobs[0]?.content ?? '',
      ].join('\n');

      for (const secret of secrets) {
        assert.equal(combinedSerialized.includes(secret), false, `发现未脱敏密钥泄露：${secret}`);
      }
      assert.equal(blob?.content.includes('api_key=***'), true);
      assert.equal(blob?.content.includes('Bearer ***'), true);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('src7 v1.3.7 铁律：旁听写库异常只打告警日志，绝不阻断或炸毁主会话循环', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-resilient-');
    const env = await createStage3App({ dataDir: tmpDir });

    const originalTx = env.jimu.ctx.db.transaction.bind(env.jimu.ctx.db);
    const capturedWarnings: string[] = [];
    const originalWarn = console.warn;

    try {
      const { ctx } = env.jimu;
      console.warn = (...args: unknown[]): void => {
        capturedWarnings.push(args.map((item) => String(item)).join(' '));
      };

      //M 模拟数据库写事务故障，验证旁听者绝不拖垮主循环。
      ctx.db.transaction = async (): Promise<never> => {
        await Promise.resolve();
        throw new Error('模拟磁盘写故障 SQLITE_READONLY');
      };

      const session = ctx.sessions.create({ id: 'ses_resilient', kind: 'front', model: 'mock/echo' });
      session.send('use-tool: stay alive');
      const finalRow = await session.run();
      await ctx.trace.flush();

      assert.equal(finalRow.state, 'done');
      assert.equal(finalRow.reply, 'final(UPPER:STAY ALIVE)');
      assert.equal(capturedWarnings.some((line) => line.includes('旁听异常:trace')), true);

      //M 恢复数据库写入能力后，后续轨迹写入依然健康可用。
      ctx.db.transaction = originalTx;
      const recovered = await ctx.trace.recordEvent({
        sessionId: 'ses_resilient',
        eventName: 'custom/recovered',
        kind: 'snapshot',
        source: 'test.recover',
        facts: { ok: true },
      });
      assert.equal(recovered.seq > 0, true);
    } finally {
      console.warn = originalWarn;
      env.jimu.ctx.db.transaction = originalTx;
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('#762 schema_version 守卫、跨重启 seq 单调续增，及老库缺版本号 Fail-Fast', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-restart-');
    const tmpLegacy = testTmp.createTestTempDir('jimu-s3-legacy-');

    try {
      //M 1. 首次启动写库并记住最大 seq 与 schema_version 时间戳。
      let maxSeqRun1 = 0;
      let initialUpdatedAt = 0;
      const env1 = await createStage3App({ dataDir: tmpDir });
      try {
        const ver1 = await env1.jimu.ctx.db.getSchemaVersion('trace');
        assert.equal(ver1?.version, 1);
        initialUpdatedAt = ver1?.updatedAt ?? 0;

        const first = await env1.jimu.ctx.trace.recordEvent({
          sessionId: 'ses_restart',
          eventName: 'turn/start',
          kind: 'snapshot',
          source: 'test.restart',
          facts: { phase: 'run1', count: 1 },
        });
        maxSeqRun1 = first.seq;
      } finally {
        await env1.close();
      }

      //M 2. 同目录二次重启：不覆写 schema_version 时间戳，新事件 seq 严格大于首轮最大值，变量差分延续。
      const env2 = await createStage3App({ dataDir: tmpDir });
      try {
        const ver2 = await env2.jimu.ctx.db.getSchemaVersion('trace');
        assert.equal(ver2?.version, 1);
        assert.equal(ver2?.updatedAt, initialUpdatedAt);

        const second = await env2.jimu.ctx.trace.recordEvent({
          sessionId: 'ses_restart',
          eventName: 'turn/next',
          kind: 'snapshot',
          source: 'test.restart',
          facts: { phase: 'run1', count: 2 },
        });
        assert.equal(second.seq > maxSeqRun1, true);
        assert.deepEqual(second.changedKeys, ['count']);
      } finally {
        await env2.close();
      }

      //M 3. 构造存在 trace_events 旧表但缺 schema_version 记录的老库：必须 Fail-Fast 拒绝挂载且不改库。
      const legacyDbPath = path.join(tmpLegacy, 'data', 'jimubots.db');
      const legacyDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: legacyDbPath });
      try {
        const legacySqliteDdl = dbDriver.resolveDialectSql(tracePlugin.TRACE_LATEST_DDL, 'sqlite');
        await legacyDrv.executeDdl(legacySqliteDdl);
      } finally {
        await legacyDrv.close();
      }

      const appLegacy = await mainMod.createApp({
        dataDir: tmpLegacy,
        configYaml: buildStage3ConfigYaml(),
        startHttp: false,
      });
      try {
        let legacyErr = '';
        try {
          await appLegacy.ctx.plugin(tracePlugin);
        } catch (err: unknown) {
          if (err instanceof Error) {
            legacyErr = err.message;
          }
        }
        assert.match(legacyErr, /Fail-Fast|schema_version/iu);
      } finally {
        await appLegacy.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
      testTmp.removeTestTempDir(tmpLegacy);
    }
  });

  void test.it('SEC-01 只读 HTTP 轨迹接口鉴权：远端无令牌 401、持令牌 200、本机 200 与懒加载快照', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-http-sec01-');
    const token = 'stage3-trace-token-789';
    const env = await createStage3App({ dataDir: tmpDir, token, startHttp: true });

    try {
      const { ctx } = env.jimu;
      const server = env.httpServer;
      assert.notEqual(server, undefined);
      const fastifyApp = server!.getFastify();

      const rec1 = await ctx.trace.recordEvent({
        sessionId: 'ses_http_1',
        eventName: 'context-fit/assemble',
        kind: 'context-fit',
        source: 'test.http',
        facts: { step: 1, api_key: 'sk-http-secret', md5Hit: false },
        snapshot: { prefix: 'SOUL', token: 'tok-http-secret' },
      });
      const rec2 = await ctx.trace.recordEvent({
        sessionId: 'ses_http_1',
        eventName: 'context-fit/assemble',
        kind: 'context-fit',
        source: 'test.http',
        facts: { step: 1, api_key: 'sk-http-secret', md5Hit: false },
        snapshot: { prefix: 'SOUL', token: 'tok-http-secret' },
      });

      //M 1. 远端未带令牌访问轨迹与快照接口 -> 401 SEC-01。
      const remoteTraceDenied = await fastifyApp.inject({
        method: 'GET',
        url: '/api/sessions/ses_http_1/trace',
        remoteAddress: '203.0.113.55',
      });
      assert.equal(remoteTraceDenied.statusCode, 401);
      const deniedJson = remoteTraceDenied.json<{ ok: boolean; code: string }>();
      assert.equal(deniedJson.ok, false);
      assert.equal(deniedJson.code, 'SEC-01');

      const remoteBlobDenied = await fastifyApp.inject({
        method: 'GET',
        url: `/api/trace/blobs/${rec1.blobHash as string}`,
        remoteAddress: '203.0.113.55',
      });
      assert.equal(remoteBlobDenied.statusCode, 401);

      //M 2. 远端携带正确 Bearer 令牌 -> 200 放行。
      const remoteAuthed = await fastifyApp.inject({
        method: 'GET',
        url: '/api/sessions/ses_http_1/trace',
        remoteAddress: '203.0.113.55',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(remoteAuthed.statusCode, 200);
      const authedBody = remoteAuthed.json<{
        ok: boolean;
        count: number;
        events: tracePlugin.TraceEventItem[];
      }>();
      assert.equal(authedBody.ok, true);
      assert.equal(authedBody.count, 2);

      //M 3. 本机真实 TCP fetch 访问 /api/sessions/:id/trace（含 onlyKeyVars=true 与 afterSeq）及 /api/trace/blobs/:hash -> 200。
      const port = server!.getPort();
      const baseUrl = `http://127.0.0.1:${String(port)}`;
      const closeHeaders = { connection: 'close' };
      const localOnlyVarsRes = await fetch(`${baseUrl}/api/sessions/ses_http_1/trace?onlyKeyVars=true`, {
        headers: closeHeaders,
      });
      assert.equal(localOnlyVarsRes.status, 200);
      const localOnlyVarsJson = (await localOnlyVarsRes.json()) as {
        ok: boolean;
        events: tracePlugin.TraceEventItem[];
      };
      assert.equal(localOnlyVarsJson.ok, true);
      assert.deepEqual(
        localOnlyVarsJson.events.map((item) => item.seq),
        [rec1.seq],
      );
      assert.equal(localOnlyVarsJson.events[0].facts.api_key, '***');

      const localAfterRes = await fetch(`${baseUrl}/api/sessions/ses_http_1/trace?afterSeq=${String(rec1.seq)}`, {
        headers: closeHeaders,
      });
      assert.equal(localAfterRes.status, 200);
      const localAfterJson = (await localAfterRes.json()) as { events: tracePlugin.TraceEventItem[] };
      assert.deepEqual(
        localAfterJson.events.map((item) => item.seq),
        [rec2.seq],
      );

      const blobRes = await fetch(`${baseUrl}/api/trace/blobs/${rec1.blobHash as string}`, {
        headers: closeHeaders,
      });
      assert.equal(blobRes.status, 200);
      const blobJson = (await blobRes.json()) as { ok: boolean; blob: tracePlugin.TraceBlobRecord };
      assert.equal(blobJson.ok, true);
      assert.equal(blobJson.blob.content.includes('tok-http-secret'), false);
      assert.equal(blobJson.blob.content.includes('***'), true);

      //M 4. 非法查询参数返回 400，未知 blob 返回 404。
      const badQueryRes = await fetch(`${baseUrl}/api/sessions/ses_http_1/trace?afterSeq=not-a-num`, {
        headers: closeHeaders,
      });
      assert.equal(badQueryRes.status, 400);
      const missingBlobRes = await fetch(`${baseUrl}/api/trace/blobs/${'0'.repeat(64)}`, {
        headers: closeHeaders,
      });
      assert.equal(missingBlobRes.status, 404);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('context-fit：首轮冻结前缀+排序工具 vs 次轮 MD5 跳过 vs 基因修改走尾部 Diff', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-ctx-assemble-');
    const env = await createStage3App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const sessionMeta: Record<string, unknown> = {};
      const toolZ: ToolSummary = { name: 'zeta_search', description: '检索工具' };
      const toolA: ToolSummary = { name: 'alpha_read', description: '读取工具' };
      const taskTail: contextFitPlugin.DynamicTailBlock = {
        id: 'task-82',
        source: 'Task #82',
        content: '完成 Trace 插件联调',
        kind: 'task',
      };
      const recallTail: contextFitPlugin.DynamicTailBlock = {
        id: 'mem-1',
        source: 'memory.search',
        content: '历史规则：严禁裸改系统前缀',
        kind: 'recall',
      };

      //M 第 1 轮：冷启动建档冻结前缀，按名排序 tools，仅天级日期进前缀，动态任务与召回落尾部。
      const round1 = ctx.contextFit.assemblePrompt({
        sessionMeta,
        soulText: '你是严谨的 JimuBots 工程师 v1',
        userText: '老板偏好：先给结论再列细节',
        skillCatalog: ['skill-zeta', 'skill-alpha'],
        tools: [toolZ, toolA],
        dynamicTailBlocks: [taskTail, recallTail],
        dateDay: '2026-11-24',
        sessionId: 'ses_cf_assemble',
      });

      assert.deepEqual(
        round1.sortedTools.map((tool) => tool.name),
        ['alpha_read', 'zeta_search'],
      );
      assert.equal(round1.systemPrefix.includes('2026-11-24'), true);
      assert.equal(round1.systemPrefix.includes('完成 Trace 插件联调'), false);
      assert.equal(round1.systemPrefix.includes('历史规则'), false);
      assert.equal(round1.md5Hit, false);
      assert.equal(round1.tailBlocks.length, 2);
      assert.equal(
        round1.sectionTraces.filter((seg) => seg.zone === 'prefix').every((seg) => seg.status === 'first_inject'),
        true,
      );
      assert.equal(
        round1.sectionTraces.filter((seg) => seg.zone === 'tail').every((seg) => seg.status === 'recall_append'),
        true,
      );

      //M 第 2 轮：传入等价内容（即使 tools 输入顺序打乱），全部命中 md5_hit_skip，冻结前缀字节完全不变。
      const round2 = ctx.contextFit.assemblePrompt({
        sessionMeta,
        soulText: '你是严谨的 JimuBots 工程师 v1',
        userText: '老板偏好：先给结论再列细节',
        skillCatalog: ['skill-alpha', 'skill-zeta'],
        tools: [toolA, toolZ],
        dynamicTailBlocks: [taskTail, recallTail],
        dateDay: '2026-11-24',
        sessionId: 'ses_cf_assemble',
      });

      assert.equal(round2.systemPrefix, round1.systemPrefix);
      assert.equal(round2.md5Hit, true);
      assert.equal(round2.cacheHitRatio, 1);
      assert.equal(round2.tailBlocks.length, 0);
      assert.equal(
        round2.sectionTraces.every((seg) => seg.status === 'md5_hit_skip'),
        true,
      );

      //M 第 3 轮：修改 SOUL.md 并追加精确时间戳与新记忆召回 -> 头部前缀绝不改写，基因修改走尾部 <context-delta>。
      const timestampTail: contextFitPlugin.DynamicTailBlock = {
        id: 'now-ts',
        source: 'timestamp',
        content: '2026-11-24T13:45:12Z',
        kind: 'timestamp',
      };
      const round3 = ctx.contextFit.assemblePrompt({
        sessionMeta,
        soulText: '你是严谨的 JimuBots 工程师 v2（新增安全核查）',
        userText: '老板偏好：先给结论再列细节',
        skillCatalog: ['skill-alpha', 'skill-zeta'],
        tools: [toolA, toolZ],
        dynamicTailBlocks: [taskTail, recallTail, timestampTail],
        dateDay: '2026-11-24',
        sessionId: 'ses_cf_assemble',
      });

      assert.equal(round3.systemPrefix, round1.systemPrefix);
      assert.equal(round3.md5Hit, false);
      assert.equal(round3.tailBlocks.length, 2);
      assert.equal(round3.tailBlocks[0].status, 'content_changed_delta');
      assert.equal(round3.tailBlocks[0].content.includes('<context-delta'), true);
      assert.equal(round3.tailBlocks[0].content.includes('v2（新增安全核查）'), true);
      assert.equal(round3.tailBlocks[1].status, 'recall_append');
      assert.equal(round3.tailBlocks[1].content, '2026-11-24T13:45:12Z');

      const traceEvents = await ctx.trace.querySessionTrace({ sessionId: 'ses_cf_assemble' });
      assert.equal(traceEvents.filter((item) => item.eventName === 'context-fit/assemble').length, 3);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('context-fit：图片按固定 1500 Token 估算（600KB base64 不误裁历史）与压缩重锚', async () => {
    const hugeBase64 = 'A'.repeat(600_000);
    const messagesWithScreenshot: contextFitPlugin.ContextMessage[] = [
      { role: 'user', text: '第一轮关键上下文需求：保持向后兼容', timestamp: 1000 },
      { role: 'assistant', text: '明白，已锁定需求。', timestamp: 2000 },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请看这张 600KB 报错截图' },
          { type: 'image', data: hugeBase64, mimeType: 'image/png' },
        ],
        timestamp: 3000,
      },
    ];

    const breakdown = contextFitPlugin.estimateTokensBreakdown({ messages: messagesWithScreenshot });
    assert.equal(breakdown.imageCount, 1);
    assert.equal(breakdown.imageTokens, 1500);
    assert.equal(breakdown.totalTokens >= 1500 && breakdown.totalTokens < 2000, true);

    const fitted = contextFitPlugin.fitMessages({
      messages: messagesWithScreenshot,
      budget: 3000,
      keepRecent: 2,
    });
    assert.equal(fitted.droppedCount, 0);
    assert.equal(fitted.messages.length, 3);

    //M 测试达到 80% 阈值时生成安全截短压缩输入并强制清空 injectedTailDigests 标记重锚。
    const longMessages: contextFitPlugin.ContextMessage[] = [];
    for (let idx = 0; idx < 12; idx += 1) {
      longMessages.push({
        role: 'user',
        text: `第 ${String(idx)} 轮任务指令：${'长文本内容'.repeat(40)}`,
        timestamp: 1000 + idx,
      });
      longMessages.push({
        role: 'toolResult',
        toolCallId: `call_${String(idx)}`,
        text: `工具输出 ${String(idx)}：${'日志输出'.repeat(60)}`,
        timestamp: 2000 + idx,
      });
    }

    const sessionMeta: Record<string, unknown> = {};
    const toolX: ToolSummary = { name: 'read_file', description: '读文件' };
    const taskLock: contextFitPlugin.DynamicTailBlock = {
      id: 'task-lock-1',
      source: 'TaskLock',
      content: '当前锁定的主任务：修复缓存失忆',
      kind: 'task',
    };

    const preCompact1 = contextFitPlugin.assemblePrompt({
      sessionMeta,
      soulText: '基因 v1',
      tools: [toolX],
      dynamicTailBlocks: [taskLock],
      dateDay: '2026-11-24',
    });
    assert.equal(preCompact1.tailBlocks.length, 1);

    const preCompact2 = contextFitPlugin.assemblePrompt({
      sessionMeta,
      soulText: '基因 v2',
      tools: [toolX],
      dynamicTailBlocks: [taskLock],
      dateDay: '2026-11-24',
    });
    assert.equal(preCompact2.tailBlocks.length, 1);
    assert.equal((sessionMeta.injectedTailDigests as string[]).length > 0, true);

    const plan = contextFitPlugin.fitAndCompactionPlan({
      messages: longMessages,
      contextWindow: 2000,
      ratio: 0.8,
      keepRecent: 4,
      sessionMeta,
    });
    assert.equal(plan.shouldCompact, true);
    assert.equal(plan.reanchored, true);
    assert.equal(plan.compactionInput.length > 0, true);
    assert.deepEqual(sessionMeta.injectedTailDigests, []);
    assert.equal(sessionMeta.needsReanchor, true);

    //M 压缩后下一轮组装必须重新锚定最新基因 v2 与任务锁，绝不出现 MD5 假命中失忆。
    const postCompact = contextFitPlugin.assemblePrompt({
      sessionMeta,
      soulText: '基因 v2',
      tools: [toolX],
      dynamicTailBlocks: [taskLock],
      dateDay: '2026-11-24',
    });
    assert.equal(sessionMeta.needsReanchor, false);
    assert.equal(postCompact.systemPrefix.includes('基因 v2'), true);
    assert.equal(postCompact.tailBlocks.length, 1);
    assert.equal(postCompact.tailBlocks[0].status, 'recall_append');
    assert.equal(postCompact.tailBlocks[0].content.includes('当前锁定的主任务'), true);
  });

  void test.it('session/before-model 自动排序工具、轻量裁剪护栏（不改原历史）及向 trace 记指标', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-before-model-');
    mockEcho.resetTrace();
    const env = await createStage3App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      //M 故意逆序注册工具，验证 session/before-model 进入模型前已按名升序排好。
      ctx.tools.register({
        name: 'zebra_tool',
        description: '末尾工具',
        sessionKinds: ['front'],
        run: () => 'ok-z',
      });
      ctx.tools.register({
        name: 'alpha_tool',
        description: '首位工具',
        sessionKinds: ['front'],
        run: () => 'ok-a',
      });

      const observedToolOrders: string[][] = [];
      const observedReqLengths: number[] = [];
      ctx.on('session/before-model', (req) => {
        observedToolOrders.push(req.tools.map((tool) => tool.name));
        observedReqLengths.push(req.messages.length);
      });

      const session = ctx.sessions.create({ id: 'ses_guardrail', kind: 'front', model: 'mock/echo' });
      session.send('use-tool: guardrail check');
      const finalRow = await session.run();
      assert.equal(finalRow.state, 'done');

      //M 第 1 步与第 2 步拿到的工具列表均严格按字母升序排列（包含 runtime-tools 内置工具、agent-core 工具与自定义测试工具）。
      assert.equal(observedToolOrders.length, 2);
      const expectedAlphabeticalTools = [...observedToolOrders[0]].sort((left, right) => left.localeCompare(right));
      assert.deepEqual(observedToolOrders[0], expectedAlphabeticalTools);
      assert.deepEqual(observedToolOrders[1], observedToolOrders[0]);
      assert.equal(observedToolOrders[0][0], 'alpha_tool');
      assert.equal(observedToolOrders[0][observedToolOrders[0].length - 1], 'zebra_tool');
      const requiredSortedTools = [
        'alpha_tool',
        'create_workspace',
        'echo_upper',
        'list_workspaces',
        'use_workspace',
        'zebra_tool',
      ];
      for (const requiredTool of requiredSortedTools) {
        assert.equal(observedToolOrders[0].includes(requiredTool), true, `缺少预期工具 ${requiredTool}`);
      }

      const traceItems = await ctx.trace.querySessionTrace({ sessionId: 'ses_guardrail' });
      const cfEvents = traceItems.filter((item) => item.eventName === 'context-fit/before-model');
      assert.equal(cfEvents.length, 2);
      assert.equal(cfEvents[0].facts.md5Hit, false);
      assert.equal(cfEvents[1].facts.md5Hit, true);
      assert.equal(typeof cfEvents[0].facts.tokensBefore, 'number');
      assert.equal(typeof cfEvents[0].facts.tokensAfter, 'number');

      //M 再开一场超小窗口会话，验证超预算时只裁剪发给模型的 req.messages 副本，原 session.messages 完整保留。
      const tightSession = ctx.sessions.create({ id: 'ses_tight_fit', kind: 'front', model: 'mock/echo' });
      tightSession.setMeta('contextWindow', 450);
      for (let idx = 0; idx < 10; idx += 1) {
        tightSession.messages.push({
          role: 'user',
          text: `历史用户消息 ${String(idx)}：${'内容填充'.repeat(30)}`,
          timestamp: 1000 + idx,
        });
      }
      tightSession.send('最后一条关键用户提问');
      const originalMsgCount = tightSession.messages.length;
      const tightRow = await tightSession.run();
      assert.equal(tightRow.state, 'done');
      assert.equal(observedReqLengths[observedReqLengths.length - 1] < originalMsgCount, true);
      assert.equal(tightSession.messages.length, originalMsgCount + 1);

      const tightTraces = await ctx.trace.querySessionTrace({ sessionId: 'ses_tight_fit' });
      const tightCf = tightTraces.find((item) => item.eventName === 'context-fit/before-model');
      assert.notEqual(tightCf, undefined);
      assert.equal(Number(tightCf?.facts.tokensAfter) < Number(tightCf?.facts.tokensBefore), true);
      assert.equal(Number(tightCf?.facts.droppedCount) > 0, true);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
