/**
 * JimuBots v0.8.047 紧急体验修复（#163 + #164）端到端回归测试：
 * 1. `GET /api/bots` 独占接管标识：配置在 `relay.exclusive_bots` 中的机器人自动下发
 *    `exclusiveHelper: { workerId, displayName }`（如 `xiaohe -> { workerId: 'XiaoHe', displayName: '萧何' }`、
 *    `hanxin_bot -> { workerId: 'HanXin', displayName: '韩信' }`），普通机器人不带 `exclusiveHelper`；
 * 2. 外部独占 Relay 机器人无限非阻塞连续发问：向同一 `sessionId` 并发连发 3 条 `POST /api/message/async`，
 *    3 条全部秒回 `202 Accepted`（零 409 / 零丢消息），全部 3 条不重复入队 `relay_messages` 且完整落盘桌面会话轨迹，
 *    外部 AI 携带 `alsoCloseIds` 一次性回信关单后会话状态干净切回 `done` 且清除 `relayPending`；
 * 3. 内部 API 机器人非阻塞排队连续发问：向同一 `sessionId` 连发 2 条 `POST /api/message/async`，
 *    2 条全部秒回 `202 Accepted`；第 1 条执行完毕而第 2 条仍在执行时，会话状态保持 `running` 绝不提前翻转 `done`/`idle`，
 *    2 条严格按序执行完毕后会话才落入 `done` 且完整保留全部 2 轮问答轨迹。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as testTmp from './TestTmp.ts';

/** 构建覆盖独占接管（XiaoHe / HanXin）与内部 API 机器人（offline-llm）的完整测试 YAML 配置。 */
function buildContinuousTakeoverConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_cont_tok_163"',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-offline-cont-test-only',
    '    models:',
    '      - demo-v1',
    'bots:',
    '  - id: xiaohe',
    '    name: "萧和大管家"',
    '    model: "offline-llm/demo-v1"',
    '    workspace: default',
    '  - id: hanxin_bot',
    '    name: "韩信总控"',
    '    model: "offline-llm/demo-v1"',
    '    workspace: default',
    '  - id: local_api_bot',
    '    name: "本地推理助手"',
    '    model: "offline-llm/demo-v1"',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - agent-core',
    '  - collab',
    '  - web-api',
    'relay:',
    '  worker_token: "worker_cont_tok_163"',
    '  feishu_placeholder: false',
    '  exclusive_bots:',
    '    - bot: "xiaohe"',
    '      helper: "XiaoHe"',
    '    - bot: "hanxin_bot"',
    '      helper: "HanXin"',
    '  helpers:',
    '    - name: "XiaoHe"',
    '      title: "萧何"',
    '      kind: "agr"',
    '      description: "萧何桌面直通助手"',
    '      prefixes:',
    '        - "agr"',
    '        - "萧何"',
    '    - name: "HanXin"',
    '      title: "韩信"',
    '      kind: "claude-code"',
    '      description: "韩信架构总控"',
    '      prefixes:',
    '        - "hx "',
    '        - "韩信 "',
  ].join('\n');
}

/** 可控异步栅栏，用于精确验证第 1 轮完成而第 2 轮仍在执行期间的运行态一致性。 */
interface DeferredGate {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

/** 创建一个可手动放行的 Promise 栅栏。 */
function createDeferredGate(): DeferredGate {
  let releaseFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    releaseFn = resolve;
  });
  return { promise, resolve: releaseFn };
}

/** 轮询等待异步条件达成（用于验证后台队列落盘与终态收敛）。 */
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

void test.describe('V08047：非阻塞无限连续发问 (#163) + 独占机器人接管标识 (#164)', () => {
  void test.it('1. GET /api/bots 为 exclusive_bots 返回 exclusiveHelper，普通机器人省略该字段', async () => {
    const tmpDir = testTmp.createTestTempDir('v08047-takeover-bots-');
    try {
      fs.mkdirSync(path.join(tmpDir, 'workspace'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'config.yaml'), buildContinuousTakeoverConfigYaml(), 'utf8');

      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        startHttp: true,
      });

      try {
        const srv = jimu.server;
        if (srv === undefined) {
          throw new Error('HTTP server 未启动');
        }
        const baseUrl = `http://${srv.getHost()}:${String(srv.getPort())}`;
        const bossHeaders = {
          authorization: 'Bearer boss_cont_tok_163',
          'content-type': 'application/json',
        };

        const botsRes = await fetch(`${baseUrl}/api/bots`, { headers: bossHeaders });
        assert.equal(botsRes.status, 200);
        const botsJson = (await botsRes.json()) as {
          readonly ok: boolean;
          readonly bots: ReadonlyArray<{
            readonly id: string;
            readonly name: string;
            readonly exclusiveHelper?: { readonly workerId: string; readonly displayName: string };
          }>;
        };
        assert.equal(botsJson.ok, true);

        const xiaoheBot = botsJson.bots.find((item) => item.id === 'xiaohe');
        assert.deepEqual(xiaoheBot?.exclusiveHelper, { workerId: 'XiaoHe', displayName: '萧何' });

        const hanxinBot = botsJson.bots.find((item) => item.id === 'hanxin_bot');
        assert.deepEqual(hanxinBot?.exclusiveHelper, { workerId: 'HanXin', displayName: '韩信' });

        const localBot = botsJson.bots.find((item) => item.id === 'local_api_bot');
        assert.notEqual(localBot, undefined);
        assert.equal(localBot?.exclusiveHelper, undefined);
        assert.equal(Object.hasOwn(localBot ?? {}, 'exclusiveHelper'), false);
      } finally {
        await jimu.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '2. exclusive_bots 同会话连发 3 条 POST /api/message/async 全部秒回 202 并完整入队 relay_messages，批关单后干净收尾',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-excl-burst-');
      try {
        fs.mkdirSync(path.join(tmpDir, 'workspace'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'config.yaml'), buildContinuousTakeoverConfigYaml(), 'utf8');

        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          startHttp: true,
        });

        try {
          const srv = jimu.server;
          if (srv === undefined) {
            throw new Error('HTTP server 未启动');
          }
          const baseUrl = `http://${srv.getHost()}:${String(srv.getPort())}`;
          const bossHeaders = {
            authorization: 'Bearer boss_cont_tok_163',
            'content-type': 'application/json',
          };
          const workerHeaders = {
            authorization: 'Bearer worker_cont_tok_163',
            'content-type': 'application/json',
          };

          const targetSessionId = 'ses_burst_xiaohe_163';
          const burstTexts = [
            '第一条连续消息：请先看下今日待办',
            '第二条连续消息：顺便核对下发布版本号',
            '第三条连续消息：还有昨天遗留的测试日志',
          ];

          //M 并发快速连发 3 条 POST /api/message/async 到同一 sessionId，绝不出现 409 或丢消息。
          const responses = await Promise.all(
            burstTexts.map((msgText) =>
              fetch(`${baseUrl}/api/message/async`, {
                method: 'POST',
                headers: bossHeaders,
                body: JSON.stringify({
                  bot: 'xiaohe',
                  sessionId: targetSessionId,
                  text: msgText,
                  from: 'web-ui',
                }),
              }),
            ),
          );

          for (const res of responses) {
            assert.equal(res.status, 202, '连发独占 Relay 消息必须全部秒回 202 Accepted');
            const payload = (await res.json()) as {
              readonly ok: boolean;
              readonly accepted: boolean;
              readonly sessionId: string;
            };
            assert.equal(payload.ok, true);
            assert.equal(payload.accepted, true);
            assert.equal(payload.sessionId, targetSessionId);
          }

          //M 等待后台异步入队完成：relay_messages 中必须完整收到全部 3 条独立消息。
          await waitUntil(
            async () => {
              const inbox = await jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
              return inbox.count === 3;
            },
            3000,
            '3 条连续消息全部入队 relay_messages',
          );

          const inboxAfterBurst = await jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
          assert.equal(inboxAfterBurst.count, 3);
          const enqueuedTexts = inboxAfterBurst.items.map((item) => item.text).sort();
          assert.deepEqual(enqueuedTexts, [...burstTexts].sort());
          for (const relayItem of inboxAfterBurst.items) {
            assert.equal(relayItem.sessionId, targetSessionId);
          }

          //M 校验桌面会话轨迹同样完整保存了全部 3 条用户消息，且挂有 relayPending。
          const sessionPendingRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, {
            headers: bossHeaders,
          });
          assert.equal(sessionPendingRes.status, 200);
          const sessionPendingJson = (await sessionPendingRes.json()) as {
            readonly session: {
              readonly state: string;
              readonly meta: { readonly relayPending?: { readonly workerId?: string } };
              readonly transcript: ReadonlyArray<{ readonly role: string; readonly text: string }>;
            };
          };
          assert.equal(sessionPendingJson.session.state, 'running');
          assert.equal(sessionPendingJson.session.meta.relayPending?.workerId, 'XiaoHe');
          const persistedUserTexts = sessionPendingJson.session.transcript
            .filter((entry) => entry.role === 'user')
            .map((entry) => entry.text)
            .sort();
          assert.deepEqual(persistedUserTexts, [...burstTexts].sort());

          //M 外部 AI 一次性回复第 3 条并携带 alsoCloseIds 关闭前 2 条 -> 会话必须干净收敛为 done。
          const [msg1, msg2, msg3] = inboxAfterBurst.items;
          if (msg1 === undefined || msg2 === undefined || msg3 === undefined) {
            throw new Error('预期 relay_messages 至少包含 3 条待回信消息');
          }
          const replyRes = await fetch(`${baseUrl}/api/relay/reply`, {
            method: 'POST',
            headers: workerHeaders,
            body: JSON.stringify({
              id: msg3.id,
              workerId: 'XiaoHe',
              alsoCloseIds: [msg1.id, msg2.id],
              text: '已合并处理全部 3 条连续提问并全部核查完毕。',
            }),
          });
          assert.equal(replyRes.status, 200);

          await waitUntil(
            async () => {
              const checkRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, { headers: bossHeaders });
              const checkJson = (await checkRes.json()) as {
                readonly session: { readonly state: string; readonly meta: Record<string, unknown> };
              };
              return checkJson.session.state === 'done' && checkJson.session.meta.relayPending === undefined;
            },
            3000,
            '批关单回信后会话干净切回 done 且清除 relayPending',
          );

          const sessionDoneRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, {
            headers: bossHeaders,
          });
          const sessionDoneJson = (await sessionDoneRes.json()) as {
            readonly session: {
              readonly state: string;
              readonly reply: string;
              readonly transcript: ReadonlyArray<{ readonly role: string; readonly text: string }>;
            };
          };
          assert.equal(sessionDoneJson.session.state, 'done');
          assert.equal(sessionDoneJson.session.reply, '已合并处理全部 3 条连续提问并全部核查完毕。');
          assert.equal(
            sessionDoneJson.session.transcript.some(
              (entry) => entry.role === 'assistant' && entry.text === '已合并处理全部 3 条连续提问并全部核查完毕。',
            ),
            true,
          );
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. 内部 API 机器人同会话连发 2 条 POST /api/message/async 均秒回 202，按序排队执行且第 1 条完成时不提前清 running',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-internal-queue-');
      try {
        fs.mkdirSync(path.join(tmpDir, 'workspace'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'config.yaml'), buildContinuousTakeoverConfigYaml(), 'utf8');

        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          startHttp: true,
        });

        try {
          const srv = jimu.server;
          if (srv === undefined) {
            throw new Error('HTTP server 未启动');
          }
          const baseUrl = `http://${srv.getHost()}:${String(srv.getPort())}`;
          const bossHeaders = {
            authorization: 'Bearer boss_cont_tok_163',
            'content-type': 'application/json',
          };

          const turn1Started = createDeferredGate();
          const releaseTurn1 = createDeferredGate();
          const turn2Started = createDeferredGate();
          const releaseTurn2 = createDeferredGate();
          const observedOrder: string[] = [];
          let callIndex = 0;

          jimu.ctx.modelPi.setTransport(async () => {
            callIndex += 1;
            const currentTurn = callIndex;
            observedOrder.push(`start-${String(currentTurn)}`);
            if (currentTurn === 1) {
              turn1Started.resolve();
              await releaseTurn1.promise;
              observedOrder.push('end-1');
              return piAi.fauxAssistantMessage('第一条内部回复完成');
            }
            turn2Started.resolve();
            await releaseTurn2.promise;
            observedOrder.push('end-2');
            return piAi.fauxAssistantMessage('第二条内部回复完成');
          });

          const targetSessionId = 'ses_internal_queue_163';

          //M 先发第 1 条，等它确实进入模型执行态，再立即发送第 2 条排队消息。
          const res1 = await fetch(`${baseUrl}/api/message/async`, {
            method: 'POST',
            headers: bossHeaders,
            body: JSON.stringify({
              bot: 'local_api_bot',
              sessionId: targetSessionId,
              text: '内部连续提问 1',
              from: 'web-ui',
            }),
          });
          assert.equal(res1.status, 202);
          await turn1Started.promise;

          const res2 = await fetch(`${baseUrl}/api/message/async`, {
            method: 'POST',
            headers: bossHeaders,
            body: JSON.stringify({
              bot: 'local_api_bot',
              sessionId: targetSessionId,
              text: '内部连续提问 2',
              from: 'web-ui',
            }),
          });
          assert.equal(res2.status, 202);

          //M 放行第 1 条，等待第 2 条开始执行（此时第 1 条已完成而第 2 条仍在模型调用中）。
          releaseTurn1.resolve();
          await turn2Started.promise;

          //M 关键断言：第 1 条完成后，因第 2 条仍在运行，GET /api/sessions/:id 必须仍保持 state === 'running'！
          const midRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, { headers: bossHeaders });
          assert.equal(midRes.status, 200);
          const midJson = (await midRes.json()) as {
            readonly session: { readonly state: string };
          };
          assert.equal(
            midJson.session.state,
            'running',
            '第 1 条完成但第 2 条仍在排队执行时，会话状态绝不可提前翻转为 done/idle',
          );

          //M 放行第 2 条并等待会话完整收口。
          releaseTurn2.resolve();
          await waitUntil(
            async () => {
              const checkRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, { headers: bossHeaders });
              const checkJson = (await checkRes.json()) as {
                readonly session: { readonly state: string };
              };
              return checkJson.session.state === 'done';
            },
            3000,
            '2 条排队内部消息全部完成并收敛为 done',
          );

          //M 校验严格串行顺序与双轮完整对话轨迹。
          assert.deepEqual(observedOrder, ['start-1', 'end-1', 'start-2', 'end-2']);
          const finalRes = await fetch(`${baseUrl}/api/sessions/${targetSessionId}`, { headers: bossHeaders });
          const finalJson = (await finalRes.json()) as {
            readonly session: {
              readonly state: string;
              readonly reply: string;
              readonly transcript: ReadonlyArray<{ readonly role: string; readonly text: string }>;
            };
          };
          assert.equal(finalJson.session.state, 'done');
          assert.equal(finalJson.session.reply, '第二条内部回复完成');

          const orderedRolesAndTexts = finalJson.session.transcript
            .filter((entry) => entry.role === 'user' || entry.role === 'assistant')
            .map((entry) => `${entry.role}:${entry.text}`);
          assert.deepEqual(orderedRolesAndTexts, [
            'user:内部连续提问 1',
            'assistant:第一条内部回复完成',
            'user:内部连续提问 2',
            'assistant:第二条内部回复完成',
          ]);
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
