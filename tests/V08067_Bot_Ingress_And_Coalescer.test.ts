/**
 * v0.8.067 BotIngress 统一入站门面、MessageCoalescer 防抖合并器与 SessionQueue 彻底删除回归验证（#426 / #429 / #430）：
 * 1. 验证 `MessageCoalescer` 在防抖窗口内将同 `(botId, sessionId)` 连发消息 `"查 A"` + `"查 B"` 合并为单轮并保序保留附件；
 * 2. 验证超过窗口的新消息直接非阻塞并发派发，不再卡在旧在途长轮次后等待（#430）；
 * 3. 验证 `cancel(sessionId)` 与 `dispose()` 立即清理定时器并干净收敛缓冲等待方，零未处理 Promise 拒绝；
 * 4. 验证 `BotsService` 轻量入站门面（无 `sessionQueue` 服务与 `session_queue` 表）完整闭环幂等去重、突发合并、取消与查询；
 * 5. 验证 `SessionQueue*.ts` 已彻底删除，`agent-core` / `web-api` / `feishu` 契约与源码零 `sessionQueue` 依赖。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import type * as cordis from 'cordis';
import * as mainMod from '../src/Main.ts';
import * as agentCoreMod from '../src/plugins/agent-core/index.ts';
import * as botIngressMod from '../src/plugins/agent-core/BotIngress.ts';
import * as coalescerMod from '../src/plugins/agent-core/MessageCoalescer.ts';
import type { ChatAttachment, ReceiveMessageInput, ReceiveMessageResult } from '../src/plugins/agent-core/Bots.ts';
import * as feishuMod from '../src/plugins/feishu/index.ts';
import * as webApiMod from '../src/plugins/web-api/index.ts';
import * as testTmp from './TestTmp.ts';

/**
 * 轻量异步延迟辅助。
 * @param ms 等待毫秒数。
 */
async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 构造极简 5 插件 + mock-echo 测试配置 YAML。
 * @returns 配置 YAML 字符串。
 */
function buildTestConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: default_files',
    'bots:',
    '  - id: ingress_bot',
    '    name: 入站验证助手',
    '    model: mock/echo',
    '    workspace: default',
    '    systemPrompt: 你是入站门面与突发合并验证助手。',
    'plugins:',
    '  - db',
    '  - security-gate',
    '  - runtime-tools',
    '  - agent-core',
    '  - web-api',
    '  - mock-echo',
  ].join('\n');
}

/**
 * 构造测试用虚拟文本附件。
 * @param id 附件唯一 ID。
 * @param name 文件名。
 * @returns ChatAttachment 测试样本。
 */
function buildTestAttachment(id: string, name: string): ChatAttachment {
  return {
    id,
    name,
    mimeType: 'text/plain',
    size: 16,
    kind: 'file',
    textPreview: `preview:${name}`,
  };
}

void test.describe('V08067 BotIngress 轻量入站门面与 MessageCoalescer 防抖合并器（#426 / #429 / #430）', () => {
  void test.it('MessageCoalescer：窗口内连发 "查 A" 与 "查 B" 合并为单轮并保序保留附件，双方共同收敛', async () => {
    const coalescer = new coalescerMod.MessageCoalescer({ windowMs: 60 });
    const dispatchedBatches: coalescerMod.CoalescedBatch[] = [];
    const attA = buildTestAttachment('att_a', 'a.txt');
    const attB = buildTestAttachment('att_b', 'b.txt');

    try {
      const p1 = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_burst', text: '查 A', attachments: [attA] },
        dispatch: async (batch) => {
          dispatchedBatches.push(batch);
          return `reply:${batch.text}`;
        },
      });
      await sleepMs(15);
      const p2 = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_burst', text: '查 B', attachments: [attB] },
        dispatch: async (batch) => {
          dispatchedBatches.push(batch);
          return `reply:${batch.text}`;
        },
      });

      assert.equal(coalescer.hasPending('ses_burst'), true);
      assert.equal(coalescer.getPendingCount('ses_burst'), 2);

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(dispatchedBatches.length, 1, '窗口内两条连发消息必须合并为单次 dispatch');
      assert.equal(dispatchedBatches[0].text, '查 A\n查 B');
      assert.equal(dispatchedBatches[0].count, 2);
      assert.deepEqual(
        dispatchedBatches[0].attachments?.map((att) => att.id),
        ['att_a', 'att_b'],
        '附件必须按到达顺序合并保留',
      );

      assert.equal(r1.cancelled, false);
      assert.equal(r2.cancelled, false);
      if (!r1.cancelled && !r2.cancelled) {
        assert.equal(r1.mergedCount, 2);
        assert.equal(r2.mergedCount, 2);
        assert.equal(r1.result, 'reply:查 A\n查 B');
        assert.equal(r2.result, 'reply:查 A\n查 B');
      }
      assert.equal(coalescer.hasPending('ses_burst'), false);
    } finally {
      coalescer.dispose();
    }
  });

  void test.it('MessageCoalescer（#430）：超过窗口的新消息直接并发派发，绝不阻塞在旧在途长轮次之后', async () => {
    const coalescer = new coalescerMod.MessageCoalescer({ windowMs: 25 });
    const events: string[] = [];

    try {
      const pSlow = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_concurrent', text: '长任务' },
        dispatch: async (batch) => {
          events.push(`start:${batch.text}`);
          await sleepMs(140);
          events.push(`end:${batch.text}`);
          return batch.text;
        },
      });

      //M 等待第一批窗口到期并已进入在途慢执行，再发第二批，验证第二批直接并发启动并抢先完成。
      await sleepMs(45);

      const pFast = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_concurrent', text: '快追问' },
        dispatch: async (batch) => {
          events.push(`start:${batch.text}`);
          await sleepMs(10);
          events.push(`end:${batch.text}`);
          return batch.text;
        },
      });

      const [rSlow, rFast] = await Promise.all([pSlow, pFast]);
      assert.equal(rSlow.cancelled, false);
      assert.equal(rFast.cancelled, false);
      assert.equal(events[0], 'start:长任务');
      assert.ok(
        events.indexOf('start:快追问') < events.indexOf('end:长任务'),
        '超窗口新消息必须直接并发启动，绝不可阻塞在旧在途长轮次完成后',
      );
      assert.ok(
        events.indexOf('end:快追问') < events.indexOf('end:长任务'),
        '快速追问应独立完成而不受慢轮次阻塞',
      );
    } finally {
      coalescer.dispose();
    }
  });

  void test.it('MessageCoalescer：cancel(sessionId) 与 dispose() 干净中止缓冲消息且零未处理拒绝', async () => {
    const coalescer = new coalescerMod.MessageCoalescer({ windowMs: 500 });
    let dispatchedCount = 0;

    try {
      const pA = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_cancel', text: '待取消 1' },
        dispatch: async () => {
          dispatchedCount += 1;
          return 'never';
        },
      });
      const pB = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_cancel', text: '待取消 2' },
        dispatch: async () => {
          dispatchedCount += 1;
          return 'never';
        },
      });
      const pOther = coalescer.submit({
        entry: { botId: 'bot1', sessionId: 'ses_keep', text: '另一会话待销毁' },
        dispatch: async () => {
          dispatchedCount += 1;
          return 'never';
        },
      });

      const cancelledCount = coalescer.cancel('ses_cancel', 'user_stop');
      assert.equal(cancelledCount, 2);
      assert.equal(coalescer.hasPending('ses_cancel'), false);
      assert.equal(coalescer.hasPending('ses_keep'), true);

      const [resA, resB] = await Promise.all([pA, pB]);
      assert.equal(resA.cancelled, true);
      assert.equal(resB.cancelled, true);
      if (resA.cancelled && resB.cancelled) {
        assert.equal(resA.reason, 'user_stop');
        assert.equal(resB.reason, 'user_stop');
        assert.equal(resA.mergedCount, 2);
      }

      coalescer.dispose();
      const resOther = await pOther;
      assert.equal(resOther.cancelled, true);
      if (resOther.cancelled) {
        assert.equal(resOther.reason, 'disposed');
      }
      assert.equal(coalescer.getPendingCount(), 0);
      assert.equal(dispatchedCount, 0, '被取消和销毁的缓冲批次绝不可触发下游 dispatch');
    } finally {
      coalescer.dispose();
    }
  });

  void test.it('BotIngress 集成：彻底无 sessionQueue 服务，默认 0ms 直通、支持防抖合并、幂等去重与取消', async () => {
    const dataDir = testTmp.createTestTempDir('jimu-v08067-ingress-');
    const app = await mainMod.createApp({
      dataDir,
      configYaml: buildTestConfigYaml(),
      startHttp: false,
    });

    try {
      const legacyQueueSvc = (app.ctx as unknown as { get: (k: string) => unknown }).get('sessionQueue');
      assert.equal(legacyQueueSvc, undefined, '重型 sessionQueue 服务必须已彻底删除');
      assert.equal(app.ctx.bots.getCoalesceWindowMs(), 0, '未配置时默认 coalesceWindowMs 必须为 0 零延迟');

      //M 1. 开启 80ms 防抖窗口，验证两条快速连发合并为单轮执行并落库单条会话消息。
      app.ctx.bots.setCoalesceWindowMs(80);
      assert.equal(app.ctx.bots.getCoalesceWindowMs(), 80);

      const sid = 'ses_v08067_coalesce';
      const h1 = await app.ctx.bots.enqueueMessage({
        sessionId: sid,
        claimKey: 'web:test:burst_1',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http', clientMsgId: 'c_burst_1' },
        input: { bot: 'ingress_bot', text: '查 A', channel: 'http', workspace: 'default' },
      });
      await sleepMs(15);
      const h2 = await app.ctx.bots.enqueueMessage({
        sessionId: sid,
        claimKey: 'web:test:burst_2',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http', clientMsgId: 'c_burst_2' },
        input: { bot: 'ingress_bot', text: '查 B', channel: 'http', workspace: 'default' },
      });

      const activeBeforeSettle = await app.ctx.bots.hasSessionActiveQueue(sid);
      assert.equal(activeBeforeSettle, true);
      const [s1, s2] = await Promise.all([h1.settled, h2.settled]);
      assert.equal(s1.outcome.ok, true);
      assert.equal(s2.outcome.ok, true);
      assert.equal(s1.outcome.reply, 'echo:查 A\n查 B');
      assert.equal(s2.outcome.reply, 'echo:查 A\n查 B');

      const dupHandle = await app.ctx.bots.enqueueMessage({
        sessionId: sid,
        claimKey: 'web:test:burst_1',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http', clientMsgId: 'c_burst_1' },
        input: { bot: 'ingress_bot', text: '重复投递', channel: 'http', workspace: 'default' },
      });
      assert.equal(dupHandle.duplicate, true, '相同 claimKey 必须触发内存幂等去重');

      const queuedItems = await app.ctx.bots.listSessionQueue({ sessionId: sid, limit: 10 });
      assert.equal(queuedItems.length, 1, '合并后的突发消息应仅记录 1 条合并轮次');
      const byClaim = await app.ctx.bots.findQueuedByClaim('web:test:burst_1');
      assert.ok(byClaim !== undefined);
      assert.equal(byClaim.status, 'done');

      //M 2. 验证 cancelSessionPending 在防抖窗口内直接中止缓冲消息，不进入模型执行。
      const cancelSid = 'ses_v08067_cancel_burst';
      const ch1 = await app.ctx.bots.enqueueMessage({
        sessionId: cancelSid,
        claimKey: 'web:test:cancel_burst_1',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { bot: 'ingress_bot', text: '会被取消的消息', channel: 'http', workspace: 'default' },
      });
      const cancelRes = await app.ctx.bots.cancelSessionPending({
        sessionId: cancelSid,
        reason: 'user_cancelled_burst',
      });
      assert.equal(cancelRes.abortedInFlight, true);
      const settledCancelled = await ch1.settled;
      assert.equal(settledCancelled.item.status, 'cancelled');
      assert.equal(settledCancelled.outcome.status, 'stopped');
      const activeAfterCancel = await app.ctx.bots.hasSessionActiveQueue(cancelSid);
      assert.equal(activeAfterCancel, false);
    } finally {
      await app.close();
    }
  });

  void test.it('BotIngress 独立配置解析：正确读取 config.raw.session.coalesceWindowMs 并完成合并闭环', async () => {
    const receivedTexts: string[] = [];
    const fakeCtx = {
      get: () => undefined,
      resources: {
        config: {
          raw: {
            session: {
              coalesceWindowMs: 45,
            },
          },
        },
      },
    } as unknown as cordis.Context;

    const ingress = new botIngressMod.BotIngress({
      ctx: fakeCtx,
      receiveMessage: async (input: ReceiveMessageInput): Promise<ReceiveMessageResult> => {
        receivedTexts.push(input.text);
        return {
          ok: true,
          messageId: input.messageId ?? 'msg_ingress_01',
          sessionId: input.sessionId ?? 'ses_cfg',
          turnNodeId: 'node_cfg',
          bot: input.bot ?? 'default',
          reply: `merged:${input.text}`,
          status: 'done',
          steps: 1,
          toolRecords: [],
          channel: input.channel,
        };
      },
    });

    try {
      assert.equal(ingress.getCoalesceWindowMs(), 45, '应正确解析 config.raw.session.coalesceWindowMs');
      const emptyQueue = await ingress.listSessionQueue({ sessionId: 'ses_cfg' });
      assert.deepEqual(emptyQueue, []);
      const missingClaim = await ingress.findQueuedByClaim('missing:claim');
      assert.equal(missingClaim, undefined);

      const p1 = await ingress.enqueueMessage({
        sessionId: 'ses_cfg',
        claimKey: 'cfg:1',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { bot: 'b1', text: '消息A', channel: 'http' },
      });
      const p2 = await ingress.enqueueMessage({
        sessionId: 'ses_cfg',
        claimKey: 'cfg:2',
        kind: 'user',
        awaitResult: true,
        origin: { channel: 'http' },
        input: { bot: 'b1', text: '消息B', channel: 'http' },
      });
      const [s1, s2] = await Promise.all([p1.settled, p2.settled]);
      assert.equal(s1.outcome.ok, true);
      assert.equal(s2.outcome.ok, true);
      assert.equal(s1.outcome.reply, 'merged:消息A\n消息B');
      assert.deepEqual(receivedTexts, ['消息A\n消息B']);
      const activeAfter = await ingress.hasSessionActiveQueue('ses_cfg');
      assert.equal(activeAfter, false);
    } finally {
      ingress.dispose();
    }
  });

  void test.it('架构边界守卫：SessionQueue 文件已彻底删除，契约与渠道源码零 sessionQueue 残留', () => {
    const agentCoreServices: readonly string[] = agentCoreMod.contract.writes.services;
    const agentCoreTables: readonly string[] = agentCoreMod.contract.writes.tables;
    const webApiOptional: readonly string[] = webApiMod.contract.entry.optionalInject;
    const feishuOptional: readonly string[] = feishuMod.contract.entry.optionalInject;

    assert.equal(agentCoreServices.includes('sessionQueue'), false, 'agent-core 不得再导出 sessionQueue 服务');
    assert.equal(agentCoreTables.includes('session_queue'), false, 'agent-core 不得再维护 session_queue 表');
    assert.equal(webApiOptional.includes('sessionQueue'), false, 'web-api 契约不得再依赖 sessionQueue');
    assert.equal(feishuOptional.includes('sessionQueue'), false, 'feishu 契约不得再依赖 sessionQueue');

    const repoRoot = path.resolve(import.meta.dirname, '..');
    const deletedFiles = [
      'src/plugins/agent-core/SessionQueue.ts',
      'src/plugins/agent-core/SessionQueueSchema.ts',
    ];
    for (const relPath of deletedFiles) {
      assert.equal(fs.existsSync(path.resolve(repoRoot, relPath)), false, `${relPath} 必须已彻底删除`);
    }

    const checkedFiles = [
      'src/plugins/web-api/routes/MessageAsync.ts',
      'src/plugins/web-api/routes/MessageRoutes.ts',
      'src/plugins/web-api/routes/SessionActionRoutes.ts',
      'src/plugins/web-api/routes/SessionStream.ts',
      'src/plugins/feishu/index.ts',
    ];
    for (const relPath of checkedFiles) {
      const content = fs.readFileSync(path.resolve(repoRoot, relPath), 'utf8');
      assert.equal(
        content.includes("get('sessionQueue')") || content.includes('get("sessionQueue")'),
        false,
        `${relPath} 必须全部经由 ctx.bots 门面访问，严禁直接 ctx.get('sessionQueue')`,
      );
    }
  });
});
