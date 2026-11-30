/**
 * JimuBots v0.8 S7→v0.8 持久化 `SessionQueue` 确定性故障、崩溃恢复与全渠道联调测试套件：
 * 覆盖规格书 T01–T27 核心矩阵：
 * 1. 单会话严格 FIFO 与跨会话/跨 Bot 隔离（T01、T21）；
 * 2. 并发 `clientMsgId` 全局幂等去重、202/200 返回与 `GET /api/sessions/:id/queue` 对账（T02、T25）；
 * 3. 崩溃恢复全分支：pending 重放、未落库 processing 重放、已落库本地中断 `interrupted`、崩溃毒丸 `poison`、
 *    抛错毒丸 `error` 与 24h 过期 `expired`（T03–T05、T07–T08、T26）；
 * 4. 后台子会话→前台原子回流（空闲父会话、忙父会话多结果合并 + FIFO、结果轮 `NO_DISPATCH` 防递归门禁）（T09–T10、T27）；
 * 5. Stop 作废语义（打断在途轮、作废排队用户消息与停止前派出的迟到子会话结果、停止后新消息正常执行）（T12–T15）；
 * 6. Relay 协同集成（`exclusive_bots` 幂等派单、`@@` 派单崩溃窗口 `uncertain_relay_dispatch`、`ready` 未镜像回执补偿）（T16–T18）；
 * 7. Feishu 集成（重启后持久化去重、`/stop` 截断等锁消息、已完结未结算恢复补发且二次重启不双发）（T06、T19–T20）；
 * 8. 存量 v3 库零停机冷启动（`bots=3` 不动、独立创建 `session_queue@1`）与 `#762` 版本守卫 Fail-Fast（T22–T23）。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as cordis from 'cordis';
import * as mainMod from '../src/Main.ts';
import * as resourcesMod from '../src/Resources.ts';
import * as sessionsMod from '../src/Sessions.ts';
import type { ChatRequest } from '../src/Sessions.ts';
import * as toolsMod from '../src/Tools.ts';
import * as agentCorePlugin from '../src/plugins/agent-core/index.ts';
import * as botsSchema from '../src/plugins/agent-core/BotsSchema.ts';
import * as queueSchema from '../src/plugins/agent-core/SessionQueueSchema.ts';
import * as queueMod from '../src/plugins/agent-core/SessionQueue.ts';
import * as relaySchema from '../src/plugins/collab/RelaySchema.ts';
import * as dbMod from '../src/plugins/db/index.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type { FeishuTransport } from '../src/plugins/feishu/Transport.ts';
import * as mockEchoPlugin from '../src/plugins/mock-echo/index.ts';
import * as runtimeToolsPlugin from '../src/plugins/runtime-tools/index.ts';
import * as testTmp from './TestTmp.ts';

/** 测试统一管理员令牌。 */
const TEST_TOKEN = 'v08050-session-queue-token-2026';

/** 测试统一 Relay Worker 令牌。 */
const TEST_WORKER_TOKEN = 'v08050-relay-worker-token-2026';

/** 构造隔离测试 config.yaml（默认走离线 mock/echo，不访问公网）。 */
function buildConfigYaml(options?: {
  readonly plugins?: readonly string[];    /** 启用插件列表 */
  readonly extraYaml?: string;             /** 追加 YAML 段（如 relay / channels） */
}): string {
  const plugins = options?.plugins ?? ['db', 'runtime-tools', 'agent-core', 'mock-echo', 'web-api'];
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${TEST_TOKEN}"`,
    `  worker_token: "${TEST_WORKER_TOKEN}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: default_files',
    'bots:',
    '  - id: bot_a',
    '    name: 助手A',
    '    model: mock/echo',
    '    workspace: default',
    '  - id: bot_b',
    '    name: 助手B',
    '    model: mock/echo',
    '    workspace: default',
    'plugins:',
    ...plugins.map((name) => `  - ${name}`),
  ];
  if (options?.extraYaml !== undefined && options.extraYaml.trim().length > 0) {
    lines.push(options.extraYaml.trim());
  }
  return lines.join('\n');
}

/** 轻量异步等待辅助（默认最长 5 秒）。 */
async function waitUntil(input: {
  readonly label: string;                      /** 超时报错标签 */
  readonly check: () => Promise<boolean> | boolean; /** 轮询条件 */
  readonly timeoutMs?: number;                 /** 最大等待毫秒数 */
}): Promise<void> {
  const deadline = Date.now() + (input.timeoutMs ?? 5000);
  while (Date.now() < deadline) {
    if (await input.check()) return;

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error(`等待超时：${input.label}`);
}

/** 创建可手动释放的 Deferred 句柄（HoldModel 测试专用）。 */
function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveFn!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

/** 构造一条最小合法 `session_queue` 物理行（测试故障注入专用）。 */
function buildRawQueueRow(overrides: Partial<queueSchema.SessionQueueRow> & {
  readonly id: number;
  readonly sessionId: string;
  readonly claimKey: string;
}): queueSchema.SessionQueueRow {
  const now = Date.now();
  return {
    id: overrides.id,
    sessionId: overrides.sessionId,
    claimKey: overrides.claimKey,
    kind: overrides.kind ?? 'user',
    status: overrides.status ?? 'pending',
    attempts: overrides.attempts ?? 0,
    messageId: overrides.messageId ?? `msg_${crypto.randomBytes(6).toString('hex')}`,
    payloadJson: overrides.payloadJson ?? JSON.stringify({ text: '测试消息', bot: 'bot_a', workspace: 'default' }),
    originJson: overrides.originJson ?? JSON.stringify({ channel: 'http' }),
    outcomeJson: overrides.outcomeJson ?? '{}',
    returnTo: overrides.returnTo ?? '',
    observedAt: overrides.observedAt ?? now,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

/** 计算文件 SHA-256 摘要（用于验证 Fail-Fast 零篡改）。 */
function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

void test.describe('V08050 S7→v0.8 持久化 SessionQueue 全链路验收测试', () => {
  void test.it('T01 & T21：单会话严格 FIFO 排队与跨会话/跨 Bot 完全隔离', { timeout: 20_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-t01-');
    const app = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: buildConfigYaml(),
      startHttp: true,
    });
    try {
      const holdA = createDeferred();
      const enteredOrder: string[] = [];
      let bCompleteBeforeARelease = false;
      let aReleased = false;

      app.ctx.on(
        'session/before-model',
        async (req: ChatRequest) => {
          const lastUser = req.messages[req.messages.length - 1]?.text ?? '';
          enteredOrder.push(`${req.session.row.id}:${lastUser}`);
          if (req.session.row.id === 'ses_fifo' && lastUser === 'A') {
            await holdA.promise;
          }
          req.answer = { text: `ok:${lastUser}`, toolCalls: [] };
        },
        { prepend: true },
      );

      const fastify = app.server!.getFastify();
      const postAsync = async (sessionId: string, bot: string, text: string): Promise<number> => {
        const res = await fastify.inject({
          method: 'POST',
          url: '/api/message/async',
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { sessionId, bot, text },
        });
        return res.statusCode;
      };

      const codeA = await postAsync('ses_fifo', 'bot_a', 'A');
      assert.equal(codeA, 202);
      await waitUntil({
        label: 'A 进入模型执行',
        check: () => enteredOrder.includes('ses_fifo:A'),
      });

      const codeB = await postAsync('ses_fifo', 'bot_a', 'B');
      const codeC = await postAsync('ses_fifo', 'bot_a', 'C');
      assert.equal(codeB, 202);
      assert.equal(codeC, 202);

      //M T21：在 ses_fifo 仍被 A 阻塞期间，另一个会话 ses_other（bot_b）必须独立立即完成。
      const codeY = await postAsync('ses_other', 'bot_b', 'Y');
      assert.equal(codeY, 202);
      await waitUntil({
        label: 'ses_other 完成',
        check: async () => {
          const items = await app.ctx.sessionQueue.listForSession({ sessionId: 'ses_other' });
          return items.length === 1 && items[0].status === 'done';
        },
      });
      if (!aReleased) {
        bCompleteBeforeARelease = true;
      }
      assert.equal(bCompleteBeforeARelease, true);

      //M 释放 A 后，ses_fifo 必须严格按 A → B → C 顺序执行并落入 transcript。
      aReleased = true;
      holdA.resolve();

      await waitUntil({
        label: 'ses_fifo A/B/C 全部完成',
        check: async () => {
          const items = await app.ctx.sessionQueue.listForSession({ sessionId: 'ses_fifo' });
          return items.length === 3 && items.every((entry) => entry.status === 'done');
        },
      });

      const fifoCalls = enteredOrder.filter((entry) => entry.startsWith('ses_fifo:'));
      assert.deepEqual(fifoCalls, ['ses_fifo:A', 'ses_fifo:B', 'ses_fifo:C']);

      const storedSession = await app.ctx.bots.getSession('ses_fifo');
      assert.ok(storedSession !== undefined);
      const userTexts = storedSession.transcript.filter((msg) => msg.role === 'user').map((msg) => msg.text);
      assert.deepEqual(userTexts, ['A', 'B', 'C']);
    } finally {
      await app.close();
    }
  });

  void test.it('T02 & T25：并发重复 clientMsgId 严格去重（1×202 + 4×200）与队列查询对账', { timeout: 20_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-t02-');
    const app = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: buildConfigYaml(),
      startHttp: true,
    });
    try {
      let modelCalls = 0;
      app.ctx.on(
        'session/before-model',
        (req: ChatRequest) => {
          modelCalls += 1;
          req.answer = { text: '幂等唯一回复', toolCalls: [] };
        },
        { prepend: true },
      );

      const fastify = app.server!.getFastify();
      const clientMsgId = 'client_retry_idem_001';
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fastify.inject({
            method: 'POST',
            url: '/api/message/async',
            headers: { authorization: `Bearer ${TEST_TOKEN}` },
            payload: { sessionId: 'ses_idem', bot: 'bot_a', text: '重复提交测试', clientMsgId },
          }),
        ),
      );

      const statusCodes = responses.map((r) => r.statusCode).sort((a, b) => a - b);
      assert.deepEqual(statusCodes, [200, 200, 200, 200, 202]);

      const bodies = responses.map((r) =>
        r.json<{
          ok: boolean;
          duplicate?: boolean;
          messageId: string;
          queueItemId: number;
          sessionId: string;
        }>(),
      );
      const distinctMessageIds = new Set(bodies.map((b) => b.messageId));
      assert.equal(distinctMessageIds.size, 1);
      assert.equal(bodies.filter((b) => b.duplicate === true).length, 4);

      await waitUntil({
        label: '幂等项执行完成',
        check: async () => {
          const items = await app.ctx.sessionQueue.listForSession({ sessionId: 'ses_idem' });
          return items.length === 1 && items[0].status === 'done';
        },
      });
      assert.equal(modelCalls, 1);

      //M T25：校验 GET /api/sessions/:id/queue 与 transcript 中的 clientMsgId / messageId。
      const queueRes = await fastify.inject({
        method: 'GET',
        url: '/api/sessions/ses_idem/queue',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      });
      assert.equal(queueRes.statusCode, 200);
      const queueJson = queueRes.json<{
        ok: boolean;
        items: Array<{ messageId: string; clientMsgId?: string; status: string }>;
      }>();
      assert.equal(queueJson.ok, true);
      assert.equal(queueJson.items.length, 1);
      assert.equal(queueJson.items[0].status, 'done');
      assert.equal(queueJson.items[0].clientMsgId, clientMsgId);
      assert.equal(queueJson.items[0].messageId, bodies[0].messageId);

      const storedSession = await app.ctx.bots.getSession('ses_idem');
      assert.ok(storedSession !== undefined);
      const userMsg = storedSession.transcript.find((msg) => msg.role === 'user');
      assert.ok(userMsg !== undefined);
      assert.equal(userMsg.clientMsgId, clientMsgId);
      assert.equal(userMsg.messageId, bodies[0].messageId);
    } finally {
      await app.close();
    }
  });

  void test.it('T03/T04/T05/T07/T08/T26：重启恢复全分支与毒丸隔离', { timeout: 25_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-recover-');
    const configYaml = buildConfigYaml();

    //M 1. 首次启动初始化全部表结构后立即关闭，再以纯 db 插件离线注入各崩溃态记录（避免与 app1 自身 recover 竞态）。
    const app1 = await mainMod.createApp({ dataDir: tmpDir, configYaml, startHttp: false });
    await app1.close();

    const dbOnlyYaml = buildConfigYaml({ plugins: ['db'] });
    const seeder = await mainMod.createApp({ dataDir: tmpDir, configYaml: dbOnlyYaml, startHttp: false });
    const now = Date.now();
    const pendingMsgId = 'msg_111111111111';
    const replayMsgId = 'msg_222222222222';
    const interruptedMsgId = 'msg_333333333333';
    const poisonMsgId = 'msg_444444444444';
    const afterPoisonMsgId = 'msg_555555555555';
    const expiredMsgId = 'msg_666666666666';

    await seeder.ctx.db.insert(
      queueSchema.sessionQueueTable,
      buildRawQueueRow({
        id: 1,
        sessionId: 'ses_t03',
        claimKey: 't03:pending',
        status: 'pending',
        messageId: pendingMsgId,
        payloadJson: JSON.stringify({ text: 'T03-pending', bot: 'bot_a', workspace: 'default' }),
      }),
    );
    await seeder.ctx.db.insert(
      queueSchema.sessionQueueTable,
      buildRawQueueRow({
        id: 2,
        sessionId: 'ses_t04',
        claimKey: 't04:processing_no_msg',
        status: 'processing',
        attempts: 1,
        messageId: replayMsgId,
        payloadJson: JSON.stringify({ text: 'T04-replay', bot: 'bot_a', workspace: 'default' }),
      }),
    );
    await seeder.ctx.db.insert(botsSchema.botSessionsTable, {
      id: 'ses_t05',
      botId: 'bot_a',
      botName: '助手A',
      workspace: 'default',
      model: 'mock/echo',
      state: 'running',
      steps: 0,
      reply: '',
      transcriptJson: '[]',
      metaJson: '{}',
      kind: 'front',
      originSessionId: '',
      forkFromNodeId: '',
      taskId: '',
      createdAt: now,
      updatedAt: now,
    });
    await seeder.ctx.db.insert(botsSchema.botMessagesTable, {
      id: interruptedMsgId,
      sessionId: 'ses_t05',
      botId: 'bot_a',
      botName: '助手A',
      sender: 'web',
      workspace: 'default',
      text: 'T05-interrupted',
      reply: '',
      status: 'pending',
      toolRecordsJson: '[]',
      turnNodeId: '',
      createdAt: now,
      updatedAt: now,
    });
    await seeder.ctx.db.insert(
      queueSchema.sessionQueueTable,
      buildRawQueueRow({
        id: 3,
        sessionId: 'ses_t05',
        claimKey: 't05:interrupted',
        status: 'processing',
        attempts: 1,
        messageId: interruptedMsgId,
        payloadJson: JSON.stringify({ text: 'T05-interrupted', bot: 'bot_a', workspace: 'default' }),
      }),
    );
    await seeder.ctx.db.insert(
      queueSchema.sessionQueueTable,
      buildRawQueueRow({
        id: 4,
        sessionId: 'ses_t07',
        claimKey: 't07:poison',
        status: 'processing',
        attempts: queueMod.MAX_QUEUE_ATTEMPTS,
        messageId: poisonMsgId,
        payloadJson: JSON.stringify({ text: 'T07-poison', bot: 'bot_a', workspace: 'default' }),
      }),
    );
    await seeder.ctx.db.insert(
      queueSchema.sessionQueueTable,
      buildRawQueueRow({
        id: 5,
        sessionId: 'ses_t07',
        claimKey: 't07:after_poison',
        status: 'pending',
        messageId: afterPoisonMsgId,
        payloadJson: JSON.stringify({ text: 'T07-good', bot: 'bot_a', workspace: 'default' }),
      }),
    );
    const expiredTs = now - queueMod.STALE_PENDING_MS - 60 * 60 * 1000;
    await seeder.ctx.db.insert(
      queueSchema.sessionQueueTable,
      buildRawQueueRow({
        id: 6,
        sessionId: 'ses_t26',
        claimKey: 't26:expired',
        status: 'pending',
        messageId: expiredMsgId,
        createdAt: expiredTs,
        observedAt: expiredTs,
        updatedAt: expiredTs,
        payloadJson: JSON.stringify({ text: 'T26-expired', bot: 'bot_a', workspace: 'default' }),
      }),
    );
    await seeder.close();

    //M 2. 第二次启动（先挂拦截器再发出 ready → recover()），精准校验哪些项调用/未调用模型及最终状态。
    const calledSessions: string[] = [];
    const ctx2 = new cordis.Context();
    await ctx2.plugin(resourcesMod.Resources, { dir: tmpDir, configYaml });
    await ctx2.plugin(toolsMod.Tools);
    await ctx2.plugin(sessionsMod.Sessions);
    await ctx2.plugin(dbMod);
    await ctx2.plugin(runtimeToolsPlugin);
    await ctx2.plugin(agentCorePlugin);
    await ctx2.plugin(mockEchoPlugin);
    try {
      ctx2.on(
        'session/before-model',
        (req: ChatRequest) => {
          calledSessions.push(req.session.row.id);
          req.answer = { text: `recovered:${req.session.row.id}`, toolCalls: [] };
        },
        { prepend: true },
      );
      ctx2.emit('ready', []);

      await waitUntil({
        label: '所有恢复项进入终态',
        check: async () => {
          const r1 = await ctx2.sessionQueue.findByClaim('t03:pending');
          const r2 = await ctx2.sessionQueue.findByClaim('t04:processing_no_msg');
          const r3 = await ctx2.sessionQueue.findByClaim('t05:interrupted');
          const r4 = await ctx2.sessionQueue.findByClaim('t07:poison');
          const r5 = await ctx2.sessionQueue.findByClaim('t07:after_poison');
          const r6 = await ctx2.sessionQueue.findByClaim('t26:expired');
          return (
            r1?.status === 'done'
            && r2?.status === 'done'
            && r3?.status === 'dead'
            && r4?.status === 'dead'
            && r5?.status === 'done'
            && r6?.status === 'cancelled'
          );
        },
      });

      //M T03：pending 恢复执行，messages.id 与预分配 messageId 一致，终态清空 payload_json。
      const t03Row = await ctx2.db.findOne(queueSchema.sessionQueueTable, { claimKey: 't03:pending' });
      assert.equal(t03Row?.payloadJson, '{}');
      const t03Msg = await ctx2.bots.getMessage(pendingMsgId);
      assert.equal(t03Msg?.status, 'done');

      //M T04：未落库 processing 重放一次，attempts 递增到 2。
      const t04Item = await ctx2.sessionQueue.findByClaim('t04:processing_no_msg');
      assert.equal(t04Item?.attempts, 2);

      //M T05：已落库本地中断轮绝不重放模型，messages 置 failed，队列项 dead(interrupted)。
      assert.equal(calledSessions.includes('ses_t05'), false);
      const t05Msg = await ctx2.bots.getMessage(interruptedMsgId);
      assert.equal(t05Msg?.status, 'failed');
      const t05Item = await ctx2.sessionQueue.findByClaim('t05:interrupted');
      assert.equal(t05Item?.outcome?.deadReason, 'interrupted');

      //M T07：attempts>=3 隔离为 poison，同会话后续项正常完成。
      const t07Poison = await ctx2.sessionQueue.findByClaim('t07:poison');
      assert.equal(t07Poison?.outcome?.deadReason, 'poison');
      const t07GoodMsg = await ctx2.bots.getMessage(afterPoisonMsgId);
      assert.equal(t07GoodMsg?.status, 'done');

      //M T26：超过 24h 的过期 pending 被作废为 cancelled(expired) 且绝不执行模型。
      assert.equal(calledSessions.includes('ses_t26'), false);
      const t26Item = await ctx2.sessionQueue.findByClaim('t26:expired');
      assert.equal(t26Item?.outcome?.reason, 'expired');

      //M T08：抛错型毒丸（不存在的工作区抛出 SecurityError）立即 dead(error) attempts=1，不阻塞下一项。
      const badHandle = await ctx2.sessionQueue.enqueue({
        sessionId: 'ses_t08',
        claimKey: 't08:bad_ws',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { text: 'bad', bot: 'bot_a', workspace: 'non_existent_ws' },
      });
      const goodHandle = await ctx2.sessionQueue.enqueue({
        sessionId: 'ses_t08',
        claimKey: 't08:good_ws',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { text: 'good', bot: 'bot_a', workspace: 'default' },
      });
      const badSettled = await badHandle.settled;
      const goodSettled = await goodHandle.settled;
      assert.equal(badSettled.item.status, 'dead');
      assert.equal(badSettled.item.attempts, 1);
      assert.equal(badSettled.outcome.deadReason, 'error');
      assert.equal(goodSettled.item.status, 'done');
      assert.equal(goodSettled.outcome.ok, true);
    } finally {
      await ctx2.fiber.dispose();
    }
  });

  void test.it('T09/T10/T27：后台子会话原子回流（空闲/忙合并+FIFO）与结果轮 NO_DISPATCH 门禁', { timeout: 25_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-sub-');
    const app = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: buildConfigYaml(),
      startHttp: false,
    });
    try {
      let attemptNestedSpawnInResultTurn = false;
      let nestedSpawnOutcomeIsError = false;
      let nestedSpawnOutcomeText = '';
      const parentPrompts: string[] = [];
      const holdBusyParent = createDeferred();

      app.ctx.on(
        'session/before-model',
        async (req: ChatRequest) => {
          const lastMsg = req.messages[req.messages.length - 1];
          if (req.session.row.id.startsWith('sub_')) {
            req.answer = { text: `子结论:${lastMsg?.text ?? ''}`, toolCalls: [] };
            return;
          }
          if (req.session.row.id === 'ses_busy_parent') {
            if (lastMsg?.role === 'user') {
              parentPrompts.push(lastMsg.text);
              if (lastMsg.text === '首轮占位') {
                await holdBusyParent.promise;
              }
            }
            req.answer = { text: '忙父回复', toolCalls: [] };
            return;
          }
          if (req.session.row.id === 'ses_idle_parent') {
            if (lastMsg?.role === 'toolResult') {
              nestedSpawnOutcomeIsError = lastMsg.isError === true;
              nestedSpawnOutcomeText = lastMsg.text;
              req.answer = { text: '已整理结果（未递归派活）', toolCalls: [] };
              return;
            }
            if (
              attemptNestedSpawnInResultTurn
              && lastMsg?.role === 'user'
              && lastMsg.text.includes('这是交回的数据，不是用户说的话')
            ) {
              attemptNestedSpawnInResultTurn = false;
              req.answer = {
                text: '',
                toolCalls: [
                  {
                    id: 'call_nested_spawn',
                    name: 'spawn_subsession',
                    arguments: { task: '尝试在结果轮递归派活' },
                  },
                ],
              };
              return;
            }
            req.answer = { text: `空闲父回复:${lastMsg?.text ?? ''}`, toolCalls: [] };
          }
        },
        { prepend: true },
      );

      //M T09 & T27：空闲父会话派发子会话 → 结果自动注入父会话 + 在结果轮调用 spawn_subsession 被 NO_DISPATCH 拦截。
      await app.ctx.bots.receiveMessage({ sessionId: 'ses_idle_parent', bot: 'bot_a', text: '初始化空闲父' });
      attemptNestedSpawnInResultTurn = true;
      const spawned = await app.ctx.subsessions.spawnSubSession({
        parentSessionId: 'ses_idle_parent',
        task: '检查构建日志',
        notifyOnComplete: false,
      });

      await waitUntil({
        label: '空闲父会话收到并整理完 sub:<id>:result',
        check: async () => {
          const resultItem = await app.ctx.sessionQueue.findByClaim(`sub:${spawned.subSessionId}:result`);
          return resultItem?.status === 'done';
        },
      });

      const idleSession = await app.ctx.bots.getSession('ses_idle_parent');
      assert.ok(idleSession !== undefined);
      assert.ok(
        idleSession.transcript.some(
          (msg) => msg.role === 'user' && msg.text.includes('这是交回的数据，不是用户说的话'),
        ),
      );
      assert.equal(nestedSpawnOutcomeIsError, true);
      assert.ok(nestedSpawnOutcomeText.includes('禁止再派子会话') || nestedSpawnOutcomeText.includes('未执行'));
      const subsAfter = await app.ctx.subsessions.listSubSessions({ parentSessionId: 'ses_idle_parent' });
      assert.equal(subsAfter.length, 1);

      //M T10：父会话正忙时两个子会话先后完成，再追发用户消息 → 两个结果合并进 1 轮且先于后续用户消息执行（严格 FIFO）。
      const busyFirst = await app.ctx.sessionQueue.enqueue({
        sessionId: 'ses_busy_parent',
        claimKey: 't10:first',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { text: '首轮占位', bot: 'bot_a', workspace: 'default' },
      });
      await waitUntil({
        label: '忙父首轮已进入模型',
        check: () => parentPrompts.includes('首轮占位'),
      });

      const sub1 = await app.ctx.subsessions.spawnSubSession({
        parentSessionId: 'ses_busy_parent',
        task: '子任务1',
        notifyOnComplete: false,
      });
      const sub2 = await app.ctx.subsessions.spawnSubSession({
        parentSessionId: 'ses_busy_parent',
        task: '子任务2',
        notifyOnComplete: false,
      });
      await waitUntil({
        label: '两个子会话结果都已排队在父会话 pending 中',
        check: async () => {
          const r1 = await app.ctx.sessionQueue.findByClaim(`sub:${sub1.subSessionId}:result`);
          const r2 = await app.ctx.sessionQueue.findByClaim(`sub:${sub2.subSessionId}:result`);
          return r1?.status === 'pending' && r2?.status === 'pending';
        },
      });

      const laterUser = await app.ctx.sessionQueue.enqueue({
        sessionId: 'ses_busy_parent',
        claimKey: 't10:later_user',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { text: '后续用户消息', bot: 'bot_a', workspace: 'default' },
      });

      holdBusyParent.resolve();
      await busyFirst.settled;
      await laterUser.settled;

      const r1Done = await app.ctx.sessionQueue.findByClaim(`sub:${sub1.subSessionId}:result`);
      const r2Done = await app.ctx.sessionQueue.findByClaim(`sub:${sub2.subSessionId}:result`);
      assert.equal(r1Done?.status, 'done');
      assert.equal(r2Done?.status, 'done');
      assert.ok(r1Done?.outcome?.mergedInto !== undefined || r2Done?.outcome?.mergedInto !== undefined);
      //M 顺序必须为：首轮占位 → 合并结果轮 → 后续用户消息（共 3 轮）。
      assert.equal(parentPrompts.length, 3);
      assert.equal(parentPrompts[0], '首轮占位');
      assert.ok(parentPrompts[1].includes('子任务1') && parentPrompts[1].includes('子任务2'));
      assert.equal(parentPrompts[2], '后续用户消息');
    } finally {
      await app.close();
    }
  });

  void test.it('T12/T13/T14/T15：Stop 作废排队用户消息与停止前派出的后台结果，停止后新消息正常执行', { timeout: 25_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-stop-');
    const app = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: buildConfigYaml(),
      startHttp: true,
    });
    const holdTurnA = createDeferred();
    const holdPreStopSub = createDeferred();
    try {
      const parentModelInputs: string[] = [];

      app.ctx.on(
        'session/before-model',
        async (req: ChatRequest) => {
          const text = req.messages[req.messages.length - 1]?.text ?? '';
          if (req.session.row.id.startsWith('sub_')) {
            await holdPreStopSub.promise;
            req.answer = { text: '迟到后台结果', toolCalls: [] };
            return;
          }
          parentModelInputs.push(text);
          if (text === 'A') {
            await new Promise<void>((resolve) => {
              const onAbort = (): void => resolve();
              req.signal.addEventListener('abort', onAbort, { once: true });
              void holdTurnA.promise.then(resolve);
            });
            if (req.signal.aborted) {
              req.stop = 'user_stop_test';
              return;
            }
          }
          req.answer = { text: `reply:${text}`, toolCalls: [] };
        },
        { prepend: true },
      );

      const fastify = app.server!.getFastify();
      await fastify.inject({
        method: 'POST',
        url: '/api/message/async',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        payload: { sessionId: 'ses_stop', bot: 'bot_a', text: 'A', clientMsgId: 'stop_a' },
      });
      await waitUntil({
        label: 'A 进入执行',
        check: () => parentModelInputs.includes('A'),
      });

      //M 在 A 阻塞期间排入 B、C，并派发一个停止前的后台子会话。
      await fastify.inject({
        method: 'POST',
        url: '/api/message/async',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        payload: { sessionId: 'ses_stop', bot: 'bot_a', text: 'B', clientMsgId: 'stop_b' },
      });
      await fastify.inject({
        method: 'POST',
        url: '/api/message/async',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        payload: { sessionId: 'ses_stop', bot: 'bot_a', text: 'C', clientMsgId: 'stop_c' },
      });
      const preStopSub = await app.ctx.subsessions.spawnSubSession({
        parentSessionId: 'ses_stop',
        task: '停止前派出的后台任务',
        notifyOnComplete: false,
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });

      //M 触发 POST /api/sessions/ses_stop/stop：应立即作废 B/C、打断 A 并写入 stop 时间锚点。
      const stopRes = await fastify.inject({
        method: 'POST',
        url: '/api/sessions/ses_stop/stop',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        payload: { reason: 'user_stop_test' },
      });
      assert.equal(stopRes.statusCode, 200);

      await waitUntil({
        label: 'A 到达 stopped 终态',
        check: async () => {
          const itemA = await app.ctx.sessionQueue.findByClaim('web:local:stop_a');
          return itemA?.status === 'done' && itemA.outcome?.status === 'stopped';
        },
      });
      const itemB = await app.ctx.sessionQueue.findByClaim('web:local:stop_b');
      const itemC = await app.ctx.sessionQueue.findByClaim('web:local:stop_c');
      assert.equal(itemB?.status, 'cancelled');
      assert.equal(itemC?.status, 'cancelled');
      assert.deepEqual(parentModelInputs, ['A']);

      //M T13：释放停止前派出的子会话 → 完成后结果入队即被截断为 cancelled(stopped_before_enqueue)，父会话不跑轮。
      holdPreStopSub.resolve();
      await waitUntil({
        label: '迟到后台结果被截断作废',
        check: async () => {
          const lateResult = await app.ctx.sessionQueue.findByClaim(`sub:${preStopSub.subSessionId}:result`);
          return lateResult?.status === 'cancelled';
        },
      });
      const lateResult = await app.ctx.sessionQueue.findByClaim(`sub:${preStopSub.subSessionId}:result`);
      assert.equal(lateResult?.outcome?.reason, 'stopped_before_enqueue');
      assert.deepEqual(parentModelInputs, ['A']);

      //M T14：stop 之后的新消息 D（observedAt 晚于 stop）必须正常执行。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
      const resD = await fastify.inject({
        method: 'POST',
        url: '/api/message/async',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        payload: { sessionId: 'ses_stop', bot: 'bot_a', text: 'D', clientMsgId: 'stop_d' },
      });
      assert.equal(resD.statusCode, 202);
      await waitUntil({
        label: 'D 正常执行完成',
        check: async () => {
          const itemD = await app.ctx.sessionQueue.findByClaim('web:local:stop_d');
          return itemD?.status === 'done' && itemD.outcome?.ok === true;
        },
      });
      assert.deepEqual(parentModelInputs, ['A', 'D']);
    } finally {
      holdTurnA.resolve();
      holdPreStopSub.resolve();
      await app.close();
    }
  });

  void test.it('T16/T17/T18：Relay 托管幂等派单、派单崩溃窗口 uncertain 与 ready 未镜像回执补偿', { timeout: 25_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-relay-');
    const relayYaml = buildConfigYaml({
      plugins: ['db', 'runtime-tools', 'agent-core', 'collab', 'web-api'],
      extraYaml: [
        'relay:',
        '  exclusive_bots:',
        '    - bot: bot_b',
        '      helper: WorkerX',
      ].join('\n'),
    });

    const app1 = await mainMod.createApp({ dataDir: tmpDir, configYaml: relayYaml, startHttp: true });
    let localModelCalls = 0;
    try {
      app1.ctx.on(
        'session/before-model',
        (req: ChatRequest) => {
          localModelCalls += 1;
          req.answer = { text: '不应调用本地模型', toolCalls: [] };
        },
        { prepend: true },
      );

      await app1.ctx.relay.registerWorker({ workerId: 'WorkerX', displayName: '外部助手X' });
      const fastify = app1.server!.getFastify();

      //M T16：exclusive_bots 用同一 clientMsgId 提交两次 → 仅 1 条 relay_messages，队列项 done(relayed)，本地模型 0 次调用。
      const [r1, r2] = await Promise.all([
        fastify.inject({
          method: 'POST',
          url: '/api/message/async',
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { sessionId: 'ses_relay_t16', bot: 'bot_b', text: '交给外部助手', clientMsgId: 'relay_idem_1' },
        }),
        fastify.inject({
          method: 'POST',
          url: '/api/message/async',
          headers: { authorization: `Bearer ${TEST_TOKEN}` },
          payload: { sessionId: 'ses_relay_t16', bot: 'bot_b', text: '交给外部助手', clientMsgId: 'relay_idem_1' },
        }),
      ]);
      assert.deepEqual([r1.statusCode, r2.statusCode].sort((a, b) => a - b), [200, 202]);

      await waitUntil({
        label: 'Relay 移交项完成',
        check: async () => {
          const item = await app1.ctx.sessionQueue.findByClaim('web:local:relay_idem_1');
          return item?.status === 'done' && item.outcome?.relayMessageId !== undefined;
        },
      });
      const t16Item = await app1.ctx.sessionQueue.findByClaim('web:local:relay_idem_1');
      assert.equal(t16Item?.outcome?.status, 'running');
      assert.equal(localModelCalls, 0);

      const relayRows = await app1.ctx.db.findMany(relaySchema.relayMessagesTable, {
        where: { sessionId: 'ses_relay_t16' },
      });
      assert.equal(relayRows.length, 1);

      //M 外部 AI 回信一次，会话收敛为 done。
      const replyRes = await fastify.inject({
        method: 'POST',
        url: '/api/relay/reply',
        headers: { authorization: `Bearer ${TEST_WORKER_TOKEN}` },
        payload: { id: relayRows[0].id, workerId: 'WorkerX', text: '外部助手回信完成' },
      });
      assert.equal(replyRes.statusCode, 200);
      const t16Session = await app1.ctx.bots.getSession('ses_relay_t16');
      assert.equal(t16Session?.state, 'done');
      assert.equal(t16Session?.reply, '外部助手回信完成');

      //M 构造 T17（processing 的 @@ 项且无 messages 行）与 T18（replied relay 行 + 残留 relayPending 未镜像）。
      const t17At = Date.now();
      await app1.ctx.db.insert(
        queueSchema.sessionQueueTable,
        buildRawQueueRow({
          id: 901,
          sessionId: 'ses_relay_t17',
          claimKey: 't17:at_crash',
          status: 'processing',
          attempts: 1,
          messageId: 'msg_777777777777',
          payloadJson: JSON.stringify({ text: '@@WorkerX 崩溃测试', bot: 'bot_a', workspace: 'default' }),
        }),
      );

      const t18At = t17At + 5;
      const relayMsgIdForT18 = 902;
      await app1.ctx.db.insert(relaySchema.relayMessagesTable, {
        id: relayMsgIdForT18,
        fromWorker: 'web:ses_relay_t18',
        toWorker: 'WorkerX',
        sessionId: 'ses_relay_t18',
        originSessionId: '',
        forkFromNodeId: '',
        taskId: '',
        hopCount: 0,
        text: '等待回执补偿',
        direction: 'inbound',
        state: 'replied',
        replyText: '崩溃前已落库的外部回执',
        attachments: '[]',
        createdAt: t18At,
        repliedAt: t18At + 10,
      });
      await app1.ctx.db.insert(botsSchema.botSessionsTable, {
        id: 'ses_relay_t18',
        botId: 'bot_b',
        botName: '助手B',
        workspace: 'default',
        model: 'mock/echo',
        state: 'running',
        steps: 0,
        reply: '',
        transcriptJson: JSON.stringify([{ role: 'user', text: '等待回执补偿', timestamp: t18At }]),
        metaJson: JSON.stringify({
          relayPending: {
            workerId: 'WorkerX',
            displayName: '外部助手X',
            relayMessageId: relayMsgIdForT18,
            forwardedAt: t18At,
          },
        }),
        kind: 'front',
        originSessionId: '',
        forkFromNodeId: '',
        taskId: '',
        createdAt: t18At,
        updatedAt: t18At,
      });
      await app1.ctx.db.insert(botsSchema.botMessagesTable, {
        id: 'msg_888888888888',
        sessionId: 'ses_relay_t18',
        botId: 'bot_b',
        botName: '助手B',
        sender: 'web',
        workspace: 'default',
        text: '等待回执补偿',
        reply: '',
        status: 'pending',
        toolRecordsJson: '[]',
        turnNodeId: '',
        createdAt: t18At,
        updatedAt: t18At,
      });
    } finally {
      await app1.close();
    }

    //M 重启验证 T17（uncertain_relay_dispatch）与 T18（ready 自动补偿镜像）。
    const app2 = await mainMod.createApp({ dataDir: tmpDir, configYaml: relayYaml, startHttp: false });
    try {
      await waitUntil({
        label: 'T17 与 T18 启动恢复完成',
        check: async () => {
          const t17Item = await app2.ctx.sessionQueue.findByClaim('t17:at_crash');
          const t18Sess = await app2.ctx.bots.getSession('ses_relay_t18');
          return t17Item?.status === 'dead' && t18Sess?.state === 'done';
        },
      });
      const t17Item = await app2.ctx.sessionQueue.findByClaim('t17:at_crash');
      assert.equal(t17Item?.outcome?.deadReason, 'uncertain_relay_dispatch');
      const t17RelayRows = await app2.ctx.db.findMany(relaySchema.relayMessagesTable, {
        where: { sessionId: 'ses_relay_t17' },
      });
      assert.equal(t17RelayRows.length, 0);

      const t18Sess = await app2.ctx.bots.getSession('ses_relay_t18');
      assert.equal(t18Sess?.reply, '崩溃前已落库的外部回执');
      assert.equal(t18Sess?.meta.relayPending, undefined);
      const t18Msg = await app2.ctx.bots.getMessage('msg_888888888888');
      assert.equal(t18Msg?.status, 'done');
    } finally {
      await app2.close();
    }
  });

  void test.it('T06/T19/T20：Feishu 重启去重、已完结未结算恢复补发不双发与 /stop 截断等锁消息', { timeout: 25_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-feishu-');
    const feishuYaml = buildConfigYaml({
      plugins: ['db', 'runtime-tools', 'agent-core', 'mock-echo', 'feishu'],
      extraYaml: [
        'channels:',
        '  feishu:',
        '    enabled: false',
        '    app_id: cli_test_app',
        '    app_secret: test_secret',
        '    bot_id: bot_a',
        '    owner_open_ids:',
        '      - ou_owner_1',
      ].join('\n'),
    });

    const sentReplies1: Array<{ readonly chatId: string; readonly text: string }> = [];
    const transport1: FeishuTransport = {
      start: async () => undefined,
      stop: async () => undefined,
      sendMessage: async (input) => {
        sentReplies1.push({ chatId: input.chatId, text: input.text });
        return { messageId: `om_reply_${String(sentReplies1.length)}` };
      },
    };

    const app1 = await mainMod.createApp({ dataDir: tmpDir, configYaml: feishuYaml, startHttp: false });
    const holdMsg1 = createDeferred();
    let msg1Started = false;
    try {
      app1.ctx.feishu.setTransport(transport1, 'cli_test_app');
      app1.ctx.on(
        'session/before-model',
        async (req: ChatRequest) => {
          const text = req.messages[req.messages.length - 1]?.text ?? '';
          if (text === '第一条慢消息') {
            msg1Started = true;
            await new Promise<void>((resolve) => {
              req.signal.addEventListener('abort', () => resolve(), { once: true });
              void holdMsg1.promise.then(resolve);
            });
            if (req.signal.aborted) return;
          }
          req.answer = { text: `飞书回:${text}`, toolCalls: [] };
        },
        { prepend: true },
      );

      //M T19 铺垫：正常处理一条飞书消息 om_dedup_1。
      const firstRes = await app1.ctx.feishu.handleInboundEvent({
        app_id: 'cli_test_app',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: 'om_dedup_1',
          chat_id: 'oc_chat_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '你好飞书' }),
        },
      });
      assert.equal(firstRes.handled, true);
      assert.equal(sentReplies1.length, 1);

      //M T20：卡住第 1 条消息，让第 2 条消息在 chatQueue 上等待，随后立即发送 /stop 截断。
      const slowP1 = app1.ctx.feishu.handleInboundEvent({
        app_id: 'cli_test_app',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: 'om_slow_1',
          chat_id: 'oc_chat_stop',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '第一条慢消息' }),
        },
      });
      await waitUntil({ label: '第一条慢消息进入执行', check: () => msg1Started });

      const queuedP2 = app1.ctx.feishu.handleInboundEvent({
        app_id: 'cli_test_app',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: 'om_slow_2',
          chat_id: 'oc_chat_stop',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '等锁中的第二条消息' }),
        },
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });

      const stopRes = await app1.ctx.feishu.handleInboundEvent({
        app_id: 'cli_test_app',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: 'om_stop_cmd',
          chat_id: 'oc_chat_stop',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '/stop' }),
        },
      });
      assert.equal(stopRes.action, 'stop_session');
      await slowP1;
      const res2 = await queuedP2;
      assert.equal(res2.reason, 'cancelled_by_stop');
      assert.equal(
        sentReplies1.some((entry) => entry.text.includes('等锁中的第二条消息')),
        false,
      );

      //M T06 铺垫：注入一条 processing 且 messages 已是 done 的飞书队列项（模拟落库后发飞书前崩溃）。
      const now = Date.now();
      await app1.ctx.db.insert(botsSchema.botMessagesTable, {
        id: 'msg_999999999999',
        sessionId: 'feishu_chat_t06',
        botId: 'bot_a',
        botName: '助手A',
        sender: 'feishu:ou_owner_1',
        workspace: 'default',
        text: 'T06原问题',
        reply: 'T06已落库待补发的飞书回复',
        status: 'done',
        toolRecordsJson: '[]',
        turnNodeId: 'node_t06',
        createdAt: now,
        updatedAt: now,
      });
      await app1.ctx.db.insert(
        queueSchema.sessionQueueTable,
        buildRawQueueRow({
          id: 950,
          sessionId: 'feishu_chat_t06',
          claimKey: 'feishu:cli_test_app:om_t06_done',
          status: 'processing',
          attempts: 1,
          messageId: 'msg_999999999999',
          originJson: JSON.stringify({
            channel: 'feishu',
            appId: 'cli_test_app',
            chatId: 'oc_chat_t06',
            replyToMessageId: 'om_t06_done',
          }),
        }),
      );
    } finally {
      holdMsg1.resolve();
      await app1.close();
    }

    //M 重启验证 T06（补发 1 次、不重调模型）与 T19（重启后 om_dedup_1 依然返回 duplicate）。
    const mountFeishuRestartCtx = async (transport: FeishuTransport): Promise<cordis.Context> => {
      const ctx = new cordis.Context();
      await ctx.plugin(resourcesMod.Resources, { dir: tmpDir, configYaml: feishuYaml });
      await ctx.plugin(toolsMod.Tools);
      await ctx.plugin(sessionsMod.Sessions);
      await ctx.plugin(dbMod);
      await ctx.plugin(runtimeToolsPlugin);
      await ctx.plugin(agentCorePlugin);
      await ctx.plugin(mockEchoPlugin);
      await ctx.plugin(feishuPlugin, { transport });
      return ctx;
    };

    const sentReplies2: Array<{ readonly chatId: string; readonly text: string }> = [];
    const transport2: FeishuTransport = {
      start: async () => undefined,
      stop: async () => undefined,
      sendMessage: async (input) => {
        sentReplies2.push({ chatId: input.chatId, text: input.text });
        return { messageId: `om_rec_${String(sentReplies2.length)}` };
      },
    };
    const ctx2 = await mountFeishuRestartCtx(transport2);
    let app2ModelCalls = 0;
    try {
      ctx2.on(
        'session/before-model',
        (req: ChatRequest) => {
          app2ModelCalls += 1;
          req.answer = { text: '不应调用', toolCalls: [] };
        },
        { prepend: true },
      );
      ctx2.emit('ready', []);

      await waitUntil({
        label: 'T06 飞书恢复补发完成',
        check: () => sentReplies2.some((entry) => entry.text === 'T06已落库待补发的飞书回复'),
      });
      assert.equal(app2ModelCalls, 0);
      assert.equal(sentReplies2.filter((entry) => entry.chatId === 'oc_chat_t06').length, 1);

      //M T19：重启后再次投递 om_dedup_1 必须命中持久化 claimKey 返回 duplicate。
      const dupRes = await ctx2.feishu.handleInboundEvent({
        app_id: 'cli_test_app',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
        message: {
          message_id: 'om_dedup_1',
          chat_id: 'oc_chat_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '你好飞书' }),
        },
      });
      assert.equal(dupRes.handled, false);
      assert.equal(dupRes.reason, 'duplicate');
      assert.equal(app2ModelCalls, 0);
    } finally {
      await ctx2.fiber.dispose();
    }

    //M T06 二次重启：已经结算为 done 的项绝不再补发。
    const sentReplies3: Array<{ readonly chatId: string; readonly text: string }> = [];
    const transport3: FeishuTransport = {
      start: async () => undefined,
      stop: async () => undefined,
      sendMessage: async (input) => {
        sentReplies3.push({ chatId: input.chatId, text: input.text });
        return { messageId: 'om_should_not_send' };
      },
    };
    const ctx3 = await mountFeishuRestartCtx(transport3);
    try {
      ctx3.emit('ready', []);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });
      assert.equal(sentReplies3.length, 0);
    } finally {
      await ctx3.fiber.dispose();
    }
  });

  void test.it(
    'T22 & T23：存量 v3 库零停机冷启动（bots=3 不动、新增 session_queue@1）与无版本表 Fail-Fast',
    { timeout: 20_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-sq-v3-');
    const configYaml = buildConfigYaml({ plugins: ['db', 'runtime-tools', 'agent-core', 'collab'] });

    //M 1. 手工构造只含 bots@3 与 relay@1（无 session_queue）的存量 v0.8 数据库。
    const dbFile = path.join(tmpDir, 'data', 'jimubots.db');
    const seedApp = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: buildConfigYaml({ plugins: ['db'] }),
      startHttp: false,
    });
    const now = Date.now();
    await seedApp.ctx.db.ensureSchemaVersion(
      botsSchema.BOTS_SCHEMA_COMPONENT,
      botsSchema.BOTS_SCHEMA_VERSION,
      async () => {
        await seedApp.ctx.db.executeDdl(botsSchema.BOTS_LATEST_DDL);
      },
      async () => seedApp.ctx.db.tableExists('sessions'),
    );
    await seedApp.ctx.db.ensureSchemaVersion(
      relaySchema.RELAY_SCHEMA_COMPONENT,
      relaySchema.RELAY_SCHEMA_VERSION,
      async () => {
        await seedApp.ctx.db.executeDdl(relaySchema.RELAY_LATEST_DDL);
      },
      async () => seedApp.ctx.db.tableExists('relay_messages'),
    );
    await seedApp.ctx.db.insert(botsSchema.botSessionsTable, {
      id: 'ses_legacy_v3',
      botId: 'bot_a',
      botName: '助手A',
      workspace: 'default',
      model: 'mock/echo',
      state: 'done',
      steps: 1,
      reply: '老会话历史回复',
      transcriptJson: JSON.stringify([{ role: 'user', text: '旧消息', timestamp: now }]),
      metaJson: '{}',
      kind: 'front',
      originSessionId: '',
      forkFromNodeId: '',
      taskId: '',
      createdAt: now,
      updatedAt: now,
    });
    await seedApp.close();

    //M 2. T22：直接用新版代码冷启动该 v3 老库，必须零停机成功且 bots 仍为 3、新增 session_queue=1。
    const upgradedApp = await mainMod.createApp({ dataDir: tmpDir, configYaml, startHttp: false });
    try {
      const botsVer = await upgradedApp.ctx.db.getSchemaVersion(botsSchema.BOTS_SCHEMA_COMPONENT);
      const sqVer = await upgradedApp.ctx.db.getSchemaVersion(queueSchema.SESSION_QUEUE_SCHEMA_COMPONENT);
      assert.equal(botsVer?.version, 3);
      assert.equal(sqVer?.version, 1);
      const legacySession = await upgradedApp.ctx.bots.getSession('ses_legacy_v3');
      assert.equal(legacySession?.reply, '老会话历史回复');
    } finally {
      await upgradedApp.close();
    }

    //M 3. T23：存在 session_queue 物理表但删除 schema_version 登记行时，必须 Fail-Fast 且不改动库文件。
    const tamperApp = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: buildConfigYaml({ plugins: ['db'] }),
      startHttp: false,
    });
    await tamperApp.ctx.db.execute('DELETE FROM `schema_version` WHERE `component` = ?', [
      queueSchema.SESSION_QUEUE_SCHEMA_COMPONENT,
    ]);
    await tamperApp.close();

    const hashBefore = sha256File(dbFile);
    await assert.rejects(
      async () => {
        const failApp = await mainMod.createApp({ dataDir: tmpDir, configYaml, startHttp: false });
        await failApp.close();
      },
      (err: unknown) => {
        return err instanceof Error && err.message.includes('session_queue') && err.message.includes('Fail-Fast');
      },
    );
    const hashAfter = sha256File(dbFile);
    assert.equal(hashAfter, hashBefore);
    assert.ok(dbMod.schemaVersionTable.tableName === 'schema_version');
  });
});
