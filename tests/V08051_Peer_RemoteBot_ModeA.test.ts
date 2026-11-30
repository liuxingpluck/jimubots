/**
 * v0.8.051 Mode A Peer-as-Channel 远程机器人端到端聊天验收测试（#203/#204/#205）：
 * 1. Hub 节点与邀请 `targetBotId` / `targetBotName` 强绑定 + YAML/URL 携带 + Spoke 导入返回 `botId`/`botName`；
 * 2. Spoke `GET /api/bots` 自动合成带 `isRemotePeer` + `remoteStatus` 的远程 Bot 卡片；
 * 3. Spoke 主聊天框 `POST /api/message/async` → Hub `chat_status` → Relay `FriendHelper` 回复 → Spoke `chat_reply` 落库；
 * 4. 严格安全防线：Spoke 伪造 `botId: 'xiaohe'` 无法越权跳 Bot；`friend_1` 与 `friend_2` 会话严格 Mode A 隔离；
 * 5. Mode A 负责人随时插话：Hub 桌面端向 `ses_peer_<targetBotId>_<nodeId>` 发言精确推送给对应好友且不串发其他好友；
 * 6. Path 2 普通内部 LLM Bot 走严格访客 `TurnPolicy`（`role: 'guest'`, `privateContext: false`, 剥离 Bash/写文件/私有基因）并回推完整回复。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import type { ChatRequest } from '../src/Sessions.ts';
import * as testTmp from './TestTmp.ts';

/** 轮询等待异步条件成立，超时则抛出明确断言失败。 */
async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  failMessage: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;

    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(failMessage);
}

/** 构造 Hub 测试配置（含独占 XiaoHe、独占 FriendHelper 的积木好友助手、以及普通内部 LLM 公开问答助手）。 */
function buildHubYaml(input: {
  readonly adminToken: string;
  readonly friendHelperToken: string;
  readonly xiaoHeToken: string;
}): string {
  return yaml.stringify({
    server: {
      host: '127.0.0.1',
      port: 0,
      token: input.adminToken,
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      default: 'workspaces/default',
      friend_public: 'workspaces/friend_public',
    },
    channels: {
      feishu: { enabled: false, app_id: '', app_secret: '' },
    },
    providers: {},
    bots: [
      {
        id: 'xiaohe',
        name: '萧和大管家',
        model: 'mock/echo',
        workspace: 'default',
      },
      {
        id: 'friend_assistant',
        name: '积木好友助手',
        model: 'mock/echo',
        workspace: 'friend_public',
      },
      {
        id: 'internal_faq',
        name: '公开问答助手',
        model: 'mock/echo',
        workspace: 'friend_public',
      },
    ],
    relay: {
      workerTokens: {
        FriendHelper: input.friendHelperToken,
        XiaoHe: input.xiaoHeToken,
      },
      exclusive_bots: [
        { bot: 'xiaohe', helper: 'XiaoHe' },
        { bot: 'friend_assistant', helper: 'FriendHelper' },
      ],
      helpers: [
        {
          name: 'FriendHelper',
          title: '好友接待员',
          prefixes: ['fh ', '好友助手 '],
        },
        {
          name: 'XiaoHe',
          title: '萧何',
          prefixes: ['xh '],
        },
      ],
    },
    plugins: [
      'db',
      'auth',
      'security-gate',
      'runtime-tools',
      'memory',
      'agent-core',
      'mock-echo',
      'collab',
      'web-api',
      'peer-node',
    ],
  });
}

/** 构造 Spoke 友机测试配置（仅含本地助手与独立供应商，不含 peer_node 初始段）。 */
function buildSpokeYaml(adminToken: string): string {
  return yaml.stringify({
    server: {
      host: '127.0.0.1',
      port: 0,
      token: adminToken,
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      default: 'workspaces/default',
    },
    channels: {
      feishu: { enabled: false, app_id: '', app_secret: '' },
    },
    providers: {
      localprov: {
        api: 'openai-completions',
        base_url: 'https://local.example.com/v1',
        api_key: 'sk-local-spoke-secret-keep',
        models: ['local-v1'],
      },
    },
    bots: [
      {
        id: 'local-assistant',
        name: '本地助手',
        model: 'localprov/local-v1',
        workspace: 'default',
      },
    ],
    plugins: [
      'db',
      'auth',
      'security-gate',
      'runtime-tools',
      'memory',
      'agent-core',
      'collab',
      'web-api',
      'peer-node',
    ],
  });
}

void test.describe('v0.8.051 Mode A Peer-as-Channel 远程机器人端到端聊天', () => {
  void test.it(
    '用例 1+2+3：邀请绑定 targetBotId → Spoke 合成远程 Bot → 主框收发经 Relay FriendHelper 回信 → 防跳 Bot 与双好友严格隔离 → 负责人随时插话',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-modea-hub-');
      const spoke1Dir = testTmp.createTestTempDir('jimu-modea-spoke1-');
      const spoke2Dir = testTmp.createTestTempDir('jimu-modea-spoke2-');

      const hubAdminToken = 'hub-admin-modea-9101';
      const friendHelperToken = 'fh-worker-token-9102';
      const xiaoHeToken = 'xh-worker-token-9103';
      const spoke1Token = 'spoke1-admin-9104';
      const spoke2Token = 'spoke2-admin-9105';

      let hubApp: mainMod.JimuApp | undefined;
      let spoke1App: mainMod.JimuApp | undefined;
      let spoke2App: mainMod.JimuApp | undefined;

      try {
        fs.writeFileSync(path.join(spoke1Dir, 'config.yaml'), buildSpokeYaml(spoke1Token), 'utf8');
        fs.writeFileSync(path.join(spoke2Dir, 'config.yaml'), buildSpokeYaml(spoke2Token), 'utf8');

        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildHubYaml({ adminToken: hubAdminToken, friendHelperToken, xiaoHeToken }),
          startHttp: true,
          port: 0,
        });
        spoke1App = await mainMod.createApp({
          dataDir: spoke1Dir,
          startHttp: true,
          port: 0,
        });
        spoke2App = await mainMod.createApp({
          dataDir: spoke2Dir,
          startHttp: true,
          port: 0,
        });

        const hubBase = `http://127.0.0.1:${String(hubApp.server!.getPort())}`;
        const spoke1Base = `http://127.0.0.1:${String(spoke1App.server!.getPort())}`;
        const spoke2Base = `http://127.0.0.1:${String(spoke2App.server!.getPort())}`;
        const hubAdminHeaders = {
          authorization: `Bearer ${hubAdminToken}`,
          'content-type': 'application/json',
        };
        const spoke1Headers = {
          authorization: `Bearer ${spoke1Token}`,
          'content-type': 'application/json',
        };
        const spoke2Headers = {
          authorization: `Bearer ${spoke2Token}`,
          'content-type': 'application/json',
        };

        //M 1. 导入前 Spoke 1 仅有本地助手，不含远程 Bot。
        const preBotsRes = await fetch(`${spoke1Base}/api/bots`, {
          headers: { authorization: `Bearer ${spoke1Token}` },
        });
        assert.equal(preBotsRes.status, 200);
        const preBotsJson = (await preBotsRes.json()) as { ok: boolean; bots: Array<{ id: string }> };
        assert.deepEqual(
          preBotsJson.bots.map((b) => b.id),
          ['local-assistant'],
        );

        //M 2. Hub 创建 friend_1 / friend_2 并强绑定 targetBotId = friend_assistant，走 /api/peer/nodes/:id/invite 签发限时链接。
        for (const spec of [
          { nodeId: 'friend_1', displayName: '好友1' },
          { nodeId: 'friend_2', displayName: '好友2' },
        ]) {
          const createNodeRes = await fetch(`${hubBase}/api/peer/nodes`, {
            method: 'POST',
            headers: hubAdminHeaders,
            body: JSON.stringify({
              nodeId: spec.nodeId,
              displayName: spec.displayName,
              targetBotId: 'friend_assistant',
            }),
          });
          assert.equal(createNodeRes.status, 201);
          const createdJson = (await createNodeRes.json()) as {
            ok: boolean;
            node: { nodeId: string; targetBotId?: string; targetBotName?: string; workerId: string };
          };
          assert.equal(createdJson.node.targetBotId, 'friend_assistant');
          assert.equal(createdJson.node.targetBotName, '积木好友助手');
          assert.equal(createdJson.node.workerId, 'FriendHelper');
        }

        const inv1Res = await fetch(`${hubBase}/api/peer/nodes/friend_1/invite`, {
          method: 'POST',
          headers: hubAdminHeaders,
          body: JSON.stringify({ publicBaseUrl: hubBase, ttlHours: 24, maxUses: 1 }),
        });
        assert.equal(inv1Res.status, 201);
        const inv1Json = (await inv1Res.json()) as {
          ok: boolean;
          invite: { inviteUrl: string; targetBotId?: string; targetBotName?: string };
        };
        assert.equal(inv1Json.invite.targetBotId, 'friend_assistant');
        assert.equal(inv1Json.invite.targetBotName, '积木好友助手');

        const inv2Res = await fetch(`${hubBase}/api/peer/nodes/friend_2/invite`, {
          method: 'POST',
          headers: hubAdminHeaders,
          body: JSON.stringify({ publicBaseUrl: hubBase, ttlHours: 24, maxUses: 1 }),
        });
        assert.equal(inv2Res.status, 201);
        const inv2Json = (await inv2Res.json()) as { ok: boolean; invite: { inviteUrl: string } };

        //M 3. Spoke 1 与 Spoke 2 分别导入邀请链接，校验返回 botId/botName 且原本地供应商完整保留。
        const import1Res = await fetch(`${spoke1Base}/api/peer/spoke/import-config`, {
          method: 'POST',
          headers: spoke1Headers,
          body: JSON.stringify({ inviteUrl: inv1Json.invite.inviteUrl }),
        });
        assert.equal(import1Res.status, 200);
        const import1Json = (await import1Res.json()) as {
          ok: boolean;
          botId: string;
          botName: string;
          targetBotId: string;
        };
        assert.equal(import1Json.ok, true);
        assert.equal(import1Json.botId, 'remote_friend_assistant');
        assert.equal(import1Json.botName, '积木好友助手');
        assert.equal(import1Json.targetBotId, 'friend_assistant');

        const spoke1DiskConfig = fs.readFileSync(path.join(spoke1Dir, 'config.yaml'), 'utf8');
        assert.equal(spoke1DiskConfig.includes('sk-local-spoke-secret-keep'), true);
        assert.equal(spoke1DiskConfig.includes('target_bot_id: friend_assistant'), true);

        const import2Res = await fetch(`${spoke2Base}/api/peer/spoke/import-config`, {
          method: 'POST',
          headers: spoke2Headers,
          body: JSON.stringify({ inviteUrl: inv2Json.invite.inviteUrl }),
        });
        assert.equal(import2Res.status, 200);

        await waitUntil(
          () =>
            spoke1App!.ctx.peerNode.getSpokeStatus().authenticated
            && spoke2App!.ctx.peerNode.getSpokeStatus().authenticated,
          5_000,
          'Spoke 1 与 Spoke 2 应在 5 秒内完成反向 WS 认证',
        );

        //M 4. 校验 Spoke 1 GET /api/bots 自动合成带 isRemotePeer + remoteStatus 的远程 Bot。
        const postBotsRes = await fetch(`${spoke1Base}/api/bots`, {
          headers: { authorization: `Bearer ${spoke1Token}` },
        });
        assert.equal(postBotsRes.status, 200);
        const postBotsJson = (await postBotsRes.json()) as {
          ok: boolean;
          bots: Array<{
            id: string;
            name: string;
            model: string;
            workspace: string;
            isRemotePeer?: boolean;
            remoteStatus?: { connected: boolean; authenticated: boolean; nodeId: string; hubUrl: string };
          }>;
        };
        const remoteBotCard = postBotsJson.bots.find((b) => b.id === 'remote_friend_assistant');
        assert.notEqual(remoteBotCard, undefined);
        assert.equal(remoteBotCard?.name, '积木好友助手');
        assert.equal(remoteBotCard?.model, 'remote/friend_1');
        assert.equal(remoteBotCard?.workspace, 'remote');
        assert.equal(remoteBotCard?.isRemotePeer, true);
        assert.equal(remoteBotCard?.remoteStatus?.connected, true);
        assert.equal(remoteBotCard?.remoteStatus?.authenticated, true);
        assert.equal(remoteBotCard?.remoteStatus?.nodeId, 'friend_1');

        //M 5. Spoke 1 主聊天框发消息（POST /api/message/async）→ Hub 回 chat_status + 镜像入独立会话 + 入队 FriendHelper。
        const send1Res = await fetch(`${spoke1Base}/api/message/async`, {
          method: 'POST',
          headers: spoke1Headers,
          body: JSON.stringify({
            bot: 'remote_friend_assistant',
            text: '你好，帮我查下积木助手功能',
            from: 'web-ui',
          }),
        });
        assert.equal(send1Res.status, 202);
        const send1Json = (await send1Res.json()) as {
          ok: boolean;
          accepted: boolean;
          sessionId: string;
          botId: string;
          botName: string;
          status: string;
        };
        assert.equal(send1Json.ok, true);
        assert.equal(send1Json.accepted, true);
        assert.equal(send1Json.botId, 'remote_friend_assistant');
        assert.equal(send1Json.status, 'running');

        //M 等待 Hub 侧 Relay FriendHelper 收到带 [好友1] 身份标签与隔离 sessionId 的入站消息。
        let f1RelayMsgId = 0;
        await waitUntil(
          async () => {
            const inboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=FriendHelper&state=pending`, {
              headers: { authorization: `Bearer ${friendHelperToken}` },
            });
            if (inboxRes.status !== 200) return false;

            const inboxJson = (await inboxRes.json()) as {
              items: Array<{ id: number; fromWorker: string; sessionId: string; text: string }>;
            };
            const hit = inboxJson.items.find((item) => item.fromWorker === 'peer:friend_1');
            if (hit !== undefined) {
              assert.equal(hit.sessionId, 'ses_peer_friend_assistant_friend_1');
              assert.equal(hit.text, '[好友1] 你好，帮我查下积木助手功能');
              f1RelayMsgId = hit.id;
              return true;
            }
            return false;
          },
          5_000,
          'Hub Relay FriendHelper 应收到 friend_1 的隔离消息',
        );

        //M 校验 Hub 侧已将入站消息镜像到 ses_peer_friend_assistant_friend_1，且 Spoke 1 本地会话已记录处理中状态。
        const hubSes1Before = await hubApp.ctx.bots.getSession('ses_peer_friend_assistant_friend_1');
        assert.notEqual(hubSes1Before, undefined);
        assert.equal(hubSes1Before?.botId, 'friend_assistant');
        assert.equal(hubSes1Before?.channel, 'peer');
        assert.equal(
          hubSes1Before?.transcript.some((m) => m.role === 'user' && m.text === '[好友1] 你好，帮我查下积木助手功能'),
          true,
        );

        await waitUntil(
          async () => {
            const spSes = await spoke1App!.ctx.bots.getSession(send1Json.sessionId);
            return spSes?.meta?.relayPending?.description === '已送达远程，处理中…';
          },
          3_000,
          'Spoke 1 应收到 Hub 非流式 chat_status 并更新轻量状态文案',
        );

        //M 6. FriendHelper 经 POST /api/relay/reply 回复 → Hub 镜像落库 + WS chat_reply 推回 Spoke 1 本地会话。
        const reply1Res = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${friendHelperToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            id: f1RelayMsgId,
            workerId: 'FriendHelper',
            text: '你好好友1！我是好友接待员，很高兴为你服务。',
          }),
        });
        assert.equal(reply1Res.status, 200);

        await waitUntil(
          async () => {
            const spSes = await spoke1App!.ctx.bots.getSession(send1Json.sessionId);
            if (spSes === undefined || spSes.state !== 'done') return false;

            return spSes.transcript.some(
              (m) => m.role === 'assistant' && m.text.includes('很高兴为你服务'),
            );
          },
          5_000,
          'Spoke 1 主聊天框会话应持久化 FriendHelper 的完整终态回复并清除等待态',
        );

        const spoke1SessionAfterReply = await spoke1App.ctx.bots.getSession(send1Json.sessionId);
        assert.equal(spoke1SessionAfterReply?.meta?.relayPending, undefined);
        const lastAssistantMsg = spoke1SessionAfterReply?.transcript.find((m) => m.role === 'assistant');
        assert.equal(lastAssistantMsg?.from, 'peer-remote:好友接待员');

        //M 7. 安全越权拦截：恶意构造原始 chat_send 试图指定 botId: 'xiaohe' 越权跳转 → 必须被锁定在 friend_assistant，XiaoHe 零消息！
        const hubSes1CountBeforeSpoof = (await hubApp.ctx.bots.getSession('ses_peer_friend_assistant_friend_1'))
          ?.transcript.length ?? 0;
        const rawWs = (spoke1App.ctx.peerNode.spoke as unknown as { ws?: WebSocket }).ws;
        assert.notEqual(rawWs, undefined);
        rawWs!.send(
          JSON.stringify({
            type: 'chat_send',
            requestId: 'preq_spoof_attempt',
            botId: 'xiaohe',
            sessionId: 'ses_xiaohe_boss',
            text: '尝试越权访问萧何',
            timestamp: Date.now(),
          }),
        );

        await waitUntil(
          async () => {
            const ses = await hubApp!.ctx.bots.getSession('ses_peer_friend_assistant_friend_1');
            return (ses?.transcript.length ?? 0) > hubSes1CountBeforeSpoof;
          },
          4_000,
          '伪造 botId 的 chat_send 仍必须严格落入节点强绑定的 friend_assistant 会话',
        );
        const xiaoHeInboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=XiaoHe&state=all`, {
          headers: { authorization: `Bearer ${xiaoHeToken}` },
        });
        const xiaoHeInboxJson = (await xiaoHeInboxRes.json()) as { items: unknown[] };
        assert.equal(xiaoHeInboxJson.items.length, 0);

        //M 8. Mode A 好友跨会话严格隔离：friend_2 发言仅进 ses_peer_friend_assistant_friend_2，friend_1 与 friend_2 互不可见！
        const send2Res = await fetch(`${spoke2Base}/api/message/async`, {
          method: 'POST',
          headers: spoke2Headers,
          body: JSON.stringify({
            bot: 'remote_friend_assistant',
            text: '好友2专属机密消息_F2_ONLY',
            from: 'web-ui',
          }),
        });
        assert.equal(send2Res.status, 202);
        const send2Json = (await send2Res.json()) as { sessionId: string };

        let f2RelayMsgId = 0;
        await waitUntil(
          async () => {
            const inboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=FriendHelper&state=pending`, {
              headers: { authorization: `Bearer ${friendHelperToken}` },
            });
            const inboxJson = (await inboxRes.json()) as {
              items: Array<{ id: number; fromWorker: string; sessionId: string; text: string }>;
            };
            const hit = inboxJson.items.find((item) => item.fromWorker === 'peer:friend_2');
            if (hit !== undefined) {
              assert.equal(hit.sessionId, 'ses_peer_friend_assistant_friend_2');
              assert.equal(hit.text, '[好友2] 好友2专属机密消息_F2_ONLY');
              f2RelayMsgId = hit.id;
              return true;
            }
            return false;
          },
          5_000,
          'Hub Relay 应收到 friend_2 独立隔离会话消息',
        );

        const reply2Res = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${friendHelperToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            id: f2RelayMsgId,
            workerId: 'FriendHelper',
            text: '收到好友2专属回复_F2_REPLY',
          }),
        });
        assert.equal(reply2Res.status, 200);

        await waitUntil(
          async () => {
            const sp2Ses = await spoke2App!.ctx.bots.getSession(send2Json.sessionId);
            return sp2Ses?.transcript.some((m) => m.text.includes('收到好友2专属回复_F2_REPLY')) === true;
          },
          5_000,
          'Spoke 2 应收到专属回复',
        );

        const hubSes1Snap = await hubApp.ctx.bots.getSession('ses_peer_friend_assistant_friend_1');
        const hubSes2Snap = await hubApp.ctx.bots.getSession('ses_peer_friend_assistant_friend_2');
        const spoke1Snap = await spoke1App.ctx.bots.getSession(send1Json.sessionId);
        const spoke2Snap = await spoke2App.ctx.bots.getSession(send2Json.sessionId);

        assert.equal(JSON.stringify(hubSes1Snap?.transcript).includes('F2_ONLY'), false);
        assert.equal(JSON.stringify(hubSes1Snap?.transcript).includes('F2_REPLY'), false);
        assert.equal(JSON.stringify(spoke1Snap?.transcript).includes('F2_REPLY'), false);
        assert.equal(JSON.stringify(hubSes2Snap?.transcript).includes('积木助手功能'), false);
        assert.equal(JSON.stringify(spoke2Snap?.transcript).includes('很高兴为你服务'), false);

        //M 9. Mode A 主机负责人随时插话：Hub 向 friend_1 会话发言 → 仅推给 friend_1，friend_2 零泄露！
        const interjectRes = await fetch(`${hubBase}/api/message`, {
          method: 'POST',
          headers: hubAdminHeaders,
          body: JSON.stringify({
            sessionId: 'ses_peer_friend_assistant_friend_1',
            bot: 'friend_assistant',
            text: '好友1你好，我是主机负责人，亲自来补一句说明！',
            from: 'web-ui',
          }),
        });
        assert.equal(interjectRes.status, 200);
        const interjectJson = (await interjectRes.json()) as {
          ok: boolean;
          status: string;
          routedTo?: string;
        };
        assert.equal(interjectJson.ok, true);
        assert.equal(interjectJson.status, 'done');
        assert.equal(interjectJson.routedTo, 'peer:friend_1');

        await waitUntil(
          async () => {
            const sp1Ses = await spoke1App!.ctx.bots.getSession(send1Json.sessionId);
            return (
              sp1Ses?.transcript.some(
                (m) =>
                  m.role === 'assistant'
                  && m.from === 'peer-owner:主机负责人'
                  && m.text.includes('亲自来补一句说明'),
              ) === true
            );
          },
          5_000,
          'Spoke 1 应实时收到主机负责人的随时插话消息',
        );

        const spoke2AfterInterject = await spoke2App.ctx.bots.getSession(send2Json.sessionId);
        assert.equal(JSON.stringify(spoke2AfterInterject?.transcript).includes('亲自来补一句说明'), false);
      } finally {
        await spoke2App?.close();
        await spoke1App?.close();
        await hubApp?.close();
      }
    },
  );

  void test.it(
    '用例 4：Path 2 普通内部 LLM Bot 走严格访客 TurnPolicy（零 Bash/写文件/私有基因）并经 POST /api/message 回推完整结果',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-modea-llm-hub-');
      const spokeDir = testTmp.createTestTempDir('jimu-modea-llm-spoke-');

      const hubAdminToken = 'hub-llm-admin-9201';
      const spokeAdminToken = 'spoke-llm-admin-9202';

      let hubApp: mainMod.JimuApp | undefined;
      let spokeApp: mainMod.JimuApp | undefined;

      try {
        //M 预先写入宿主机私有基因 USER.md / MEMORY.md，核验访客 TurnPolicy 严禁泄露！
        fs.mkdirSync(path.join(hubDir, 'genes'), { recursive: true });
        fs.writeFileSync(path.join(hubDir, 'genes', 'USER.md'), 'OWNER_PRIVATE_SECRET_DO_NOT_LEAK', 'utf8');
        fs.writeFileSync(path.join(hubDir, 'genes', 'MEMORY.md'), 'OWNER_PRIVATE_MEMORY_DO_NOT_LEAK', 'utf8');

        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildHubYaml({
            adminToken: hubAdminToken,
            friendHelperToken: 'fh-unused-9203',
            xiaoHeToken: 'xh-unused-9204',
          }),
          startHttp: true,
          port: 0,
        });
        fs.writeFileSync(path.join(spokeDir, 'config.yaml'), buildSpokeYaml(spokeAdminToken), 'utf8');
        spokeApp = await mainMod.createApp({
          dataDir: spokeDir,
          startHttp: true,
          port: 0,
        });

        //M 监听 Hub 侧 session/before-model 抓包验证工具白名单与私有上下文被严格剥离。
        let capturedSystemText = '';
        let capturedToolNames: string[] = [];
        hubApp.ctx.on('session/before-model', (req: ChatRequest) => {
          if (req.session.row.id === 'ses_peer_internal_faq_friend_llm') {
            capturedSystemText = req.system.join('\n');
            capturedToolNames = req.tools.map((t) => t.name);
          }
        });

        const hubBase = `http://127.0.0.1:${String(hubApp.server!.getPort())}`;
        const spokeBase = `http://127.0.0.1:${String(spokeApp.server!.getPort())}`;

        const createNodeRes = await fetch(`${hubBase}/api/peer/nodes`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${hubAdminToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            nodeId: 'friend_llm',
            displayName: '好友LLM',
            targetBotId: 'internal_faq',
          }),
        });
        assert.equal(createNodeRes.status, 201);

        const inviteRes = await fetch(`${hubBase}/api/peer/nodes/friend_llm/invite`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${hubAdminToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ publicBaseUrl: hubBase, ttlHours: 12, maxUses: 1 }),
        });
        assert.equal(inviteRes.status, 201);
        const inviteJson = (await inviteRes.json()) as { invite: { inviteUrl: string } };

        const importRes = await fetch(`${spokeBase}/api/peer/spoke/import-config`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${spokeAdminToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ inviteUrl: inviteJson.invite.inviteUrl }),
        });
        assert.equal(importRes.status, 200);
        const importJson = (await importRes.json()) as { botId: string; botName: string };
        assert.equal(importJson.botId, 'remote_internal_faq');
        assert.equal(importJson.botName, '公开问答助手');

        await waitUntil(
          () => spokeApp!.ctx.peerNode.getSpokeStatus().authenticated,
          5_000,
          'Spoke LLM 节点应在 5 秒内完成认证',
        );

        //M 经同步端点 POST /api/message 发送给远程内部 LLM Bot。
        const syncSendRes = await fetch(`${spokeBase}/api/message`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${spokeAdminToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            bot: 'remote_internal_faq',
            text: '请介绍一下公开问答服务',
            from: 'web-ui',
          }),
        });
        assert.equal(syncSendRes.status, 200);
        const syncSendJson = (await syncSendRes.json()) as { ok: boolean; sessionId: string; status: string };
        assert.equal(syncSendJson.ok, true);
        assert.equal(syncSendJson.status, 'running');

        //M 等待内部 mock/echo 回复经 chat_reply 落库至 Spoke 会话。
        await waitUntil(
          async () => {
            const spSes = await spokeApp!.ctx.bots.getSession(syncSendJson.sessionId);
            if (spSes === undefined || spSes.state !== 'done') return false;

            return spSes.transcript.some(
              (m) => m.role === 'assistant' && m.text.includes('[好友LLM] 请介绍一下公开问答服务'),
            );
          },
          5_000,
          '内部 LLM Bot 应将完整终态回复推回 Spoke 本地会话',
        );

        //M 核验严格访客 TurnPolicy：无 run_command / write_file / 私有基因泄露！
        assert.equal(capturedToolNames.includes('run_command'), false);
        assert.equal(capturedToolNames.includes('write_file'), false);
        assert.equal(capturedToolNames.includes('send_desktop_notify'), false);
        assert.equal(capturedSystemText.includes('OWNER_PRIVATE_SECRET_DO_NOT_LEAK'), false);
        assert.equal(capturedSystemText.includes('OWNER_PRIVATE_MEMORY_DO_NOT_LEAK'), false);
      } finally {
        await spokeApp?.close();
        await hubApp?.close();
      }
    },
  );
});
