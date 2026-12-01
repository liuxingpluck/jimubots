/**
 * v0.8.047 Mode A 显式 `node.workerId` 中继路由优先级与双向回信鉴权验收测试：
 * 1. 节点显式配置 `workerId: 'Friend_Demo'` 时，无论 `targetBotId` 为普通内部 Bot 还是挂载了其它 `exclusive_bots`
 *    助手的 Bot，Mode A `chat_send` 均优先直路由至 `Relay(Friend_Demo)`，绝不落入 Hub LLM 或被其它独占助手劫持；
 * 2. `Friend_Demo` 经 `POST /api/relay/reply`（触发 `channel/send`）回复时，`sendChatReplyToPeer` 放行并送达 Spoke，
 *    而无关第三方 Worker 伪造发信会被 `SEC-01` 403 严格拦截；
 * 3. 默认 `workerId: 'peer-<nodeId>'` 且 `targetBotId` 为非独占普通 Bot 时，保持既有 Path 2 访客 LLM 行为零回归。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import * as feishuTransport from '../src/plugins/feishu/Transport.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 轮询等待异步条件成立，超时则抛出明确断言失败。 */
async function waitUntil(input: {
  readonly predicate: () => Promise<boolean> | boolean;  /** 待轮询的断言条件 */
  readonly timeoutMs: number;                            /** 最大等待毫秒数 */
  readonly failMessage: string;                          /** 超时报错文案 */
}): Promise<void> {
  const deadline = Date.now() + input.timeoutMs;
  while (Date.now() < deadline) {
    if (await input.predicate()) return;

    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(input.failMessage);
}

/** 构造 Hub 测试配置（包含普通内部 LLM Bot 与配置了 `FriendHelper` 独占助手的 Bot，及 `Friend_Demo` 独立 Worker 令牌）。 */
function buildHubYaml(input: {
  readonly adminToken: string;         /** Hub 管理员令牌 */
  readonly friendHelperToken: string;  /** FriendHelper 协同令牌 */
  readonly friendDemoToken: string;    /** Friend_Demo 显式绑定协同令牌 */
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
        Friend_Demo: input.friendDemoToken,
      },
      exclusive_bots: [
        { bot: 'friend_assistant', helper: 'FriendHelper' },
      ],
      helpers: [
        {
          name: 'FriendHelper',
          title: '默认好友接待员',
          prefixes: ['fh '],
        },
        {
          name: 'Friend_Demo',
          title: '定制演示助手',
          prefixes: ['fd '],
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

/** 构造 Spoke 友机最小可用配置。 */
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
    providers: {},
    bots: [
      {
        id: 'local-assistant',
        name: '本地助手',
        model: 'mock/echo',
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
      'mock-echo',
      'collab',
      'web-api',
      'peer-node',
    ],
  });
}

/** 辅助封装：创建节点 → 签发邀请 → Spoke 导入并等待反连认证通过。 */
async function connectSpokeNode(input: {
  readonly hubBase: string;                                /** Hub HTTP 根地址 */
  readonly hubAdminHeaders: Readonly<Record<string, string>>; /** Hub 管理员请求头 */
  readonly spokeBase: string;                              /** Spoke HTTP 根地址 */
  readonly spokeHeaders: Readonly<Record<string, string>>; /** Spoke 管理员请求头 */
  readonly spokeApp: mainMod.JimuApp;                      /** Spoke 应用实例 */
  readonly nodeId: string;                                 /** 节点 ID */
  readonly displayName: string;                            /** 节点展示名 */
  readonly targetBotId: string;                            /** 强绑定目标 Bot ID */
  readonly workerId?: string;                              /** 可选显式绑定 Worker ID */
}): Promise<{ readonly remoteBotId: string }> {
  const createBody: Record<string, unknown> = {
    nodeId: input.nodeId,
    displayName: input.displayName,
    targetBotId: input.targetBotId,
  };
  if (input.workerId !== undefined) {
    createBody.workerId = input.workerId;
  }

  const createRes = await fetch(`${input.hubBase}/api/peer/nodes`, {
    method: 'POST',
    headers: input.hubAdminHeaders,
    body: JSON.stringify(createBody),
  });
  assert.equal(createRes.status, 201);

  const invRes = await fetch(`${input.hubBase}/api/peer/nodes/${input.nodeId}/invite`, {
    method: 'POST',
    headers: input.hubAdminHeaders,
    body: JSON.stringify({ publicBaseUrl: input.hubBase, ttlHours: 24, maxUses: 1 }),
  });
  assert.equal(invRes.status, 201);
  const invJson = (await invRes.json()) as { ok: boolean; invite: { inviteUrl: string } };

  const importRes = await fetch(`${input.spokeBase}/api/peer/spoke/import-config`, {
    method: 'POST',
    headers: input.spokeHeaders,
    body: JSON.stringify({ inviteUrl: invJson.invite.inviteUrl }),
  });
  assert.equal(importRes.status, 200);
  const importJson = (await importRes.json()) as { ok: boolean; botId: string };

  await waitUntil({
    predicate: () => input.spokeApp.ctx.peerNode.getSpokeStatus().authenticated,
    timeoutMs: 5_000,
    failMessage: `Spoke 节点 ${input.nodeId} 应在 5 秒内完成反向 WS 认证`,
  });

  return { remoteBotId: importJson.botId };
}

void test.describe('v0.8.047 Mode A 显式 node.workerId 中继优先级与回信鉴权', () => {
  void test.it(
    '1+2. 显式 workerId=Friend_Demo 优先入队 Relay(Friend_Demo)（覆盖普通 Bot 与 exclusive_bots）且支持 Friend_Demo 双向回信',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-expw-hub-');
      const spokeNormalDir = testTmp.createTestTempDir('jimu-expw-sp1-');
      const spokeExclDir = testTmp.createTestTempDir('jimu-expw-sp2-');

      const hubAdminToken = 'hub-admin-expw-8101';
      const friendHelperToken = 'fh-tok-expw-8102';
      const friendDemoToken = 'fd-tok-expw-8103';
      const sp1Token = 'sp1-tok-expw-8104';
      const sp2Token = 'sp2-tok-expw-8105';

      let hubApp: mainMod.JimuApp | undefined;
      let sp1App: mainMod.JimuApp | undefined;
      let sp2App: mainMod.JimuApp | undefined;

      try {
        fs.writeFileSync(path.join(spokeNormalDir, 'config.yaml'), buildSpokeYaml(sp1Token), 'utf8');
        fs.writeFileSync(path.join(spokeExclDir, 'config.yaml'), buildSpokeYaml(sp2Token), 'utf8');

        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildHubYaml({
            adminToken: hubAdminToken,
            friendHelperToken,
            friendDemoToken,
          }),
          startHttp: true,
          port: 0,
        });
        sp1App = await mainMod.createApp({ dataDir: spokeNormalDir, startHttp: true, port: 0 });
        sp2App = await mainMod.createApp({ dataDir: spokeExclDir, startHttp: true, port: 0 });

        const hubServer = hubApp.server;
        const sp1Server = sp1App.server;
        const sp2Server = sp2App.server;
        if (hubServer === undefined || sp1Server === undefined || sp2Server === undefined) {
          throw new Error('测试 HTTP 服务未启动');
        }

        const hubBase = `http://127.0.0.1:${String(hubServer.getPort())}`;
        const sp1Base = `http://127.0.0.1:${String(sp1Server.getPort())}`;
        const sp2Base = `http://127.0.0.1:${String(sp2Server.getPort())}`;
        const hubAdminHeaders = { authorization: `Bearer ${hubAdminToken}`, 'content-type': 'application/json' };
        const sp1Headers = { authorization: `Bearer ${sp1Token}`, 'content-type': 'application/json' };
        const sp2Headers = { authorization: `Bearer ${sp2Token}`, 'content-type': 'application/json' };

        //M 场景 1A：节点显式绑定 Friend_Demo，目标 Bot 为普通内部 Bot（internal_faq，未在 exclusive_bots 中）。
        const connNormal = await connectSpokeNode({
          hubBase,
          hubAdminHeaders,
          spokeBase: sp1Base,
          spokeHeaders: sp1Headers,
          spokeApp: sp1App,
          nodeId: 'friend_demo_normal',
          displayName: '普通目标演示友机',
          targetBotId: 'internal_faq',
          workerId: 'Friend_Demo',
        });

        //M 场景 1B：节点显式绑定 Friend_Demo，目标 Bot 为独占了 FriendHelper 的 friend_assistant。
        const connExcl = await connectSpokeNode({
          hubBase,
          hubAdminHeaders,
          spokeBase: sp2Base,
          spokeHeaders: sp2Headers,
          spokeApp: sp2App,
          nodeId: 'friend_demo_override',
          displayName: '独占覆写演示友机',
          targetBotId: 'friend_assistant',
          workerId: 'Friend_Demo',
        });

        const send1Res = await fetch(`${sp1Base}/api/message/async`, {
          method: 'POST',
          headers: sp1Headers,
          body: JSON.stringify({
            bot: connNormal.remoteBotId,
            text: '普通 Bot 应直通 Friend_Demo',
            from: 'web-ui',
          }),
        });
        assert.equal(send1Res.status, 202);
        const send1Json = (await send1Res.json()) as { sessionId: string };

        const send2Res = await fetch(`${sp2Base}/api/message/async`, {
          method: 'POST',
          headers: sp2Headers,
          body: JSON.stringify({
            bot: connExcl.remoteBotId,
            text: '独占 Bot 亦应被显式 workerId 覆写给 Friend_Demo',
            from: 'web-ui',
          }),
        });
        assert.equal(send2Res.status, 202);
        const send2Json = (await send2Res.json()) as { sessionId: string };

        //M 验证两条消息均进入 Friend_Demo 收件箱，且 FriendHelper 收件箱严格为 0。
        let msgIdNormal = 0;
        let msgIdExcl = 0;
        await waitUntil({
          predicate: async () => {
            const inboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=Friend_Demo&state=pending`, {
              headers: { authorization: `Bearer ${friendDemoToken}` },
            });
            if (inboxRes.status !== 200) return false;

            const inboxJson = (await inboxRes.json()) as {
              items: Array<{ id: number; fromWorker: string; sessionId: string; text: string }>;
            };
            const hit1 = inboxJson.items.find((i) => i.fromWorker === 'peer:friend_demo_normal');
            const hit2 = inboxJson.items.find((i) => i.fromWorker === 'peer:friend_demo_override');
            if (hit1 !== undefined && hit2 !== undefined) {
              assert.equal(hit1.sessionId, 'ses_peer_internal_faq_friend_demo_normal');
              assert.equal(hit2.sessionId, 'ses_peer_friend_assistant_friend_demo_override');
              msgIdNormal = hit1.id;
              msgIdExcl = hit2.id;
              return true;
            }
            return false;
          },
          timeoutMs: 5_000,
          failMessage: '两条显式 workerId 消息均应进入 Friend_Demo 收件箱',
        });

        const helperInboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=FriendHelper&state=all`, {
          headers: { authorization: `Bearer ${friendHelperToken}` },
        });
        const helperInboxJson = (await helperInboxRes.json()) as { items: unknown[] };
        assert.equal(helperInboxJson.items.length, 0, '显式绑定 Friend_Demo 时绝不能误入 FriendHelper');

        //M 场景 2：Friend_Demo 经 /api/relay/reply 分别回信给两条友机，验证 chat_reply 正常送达 Spoke。
        const reply1Res = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: { authorization: `Bearer ${friendDemoToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            id: msgIdNormal,
            workerId: 'Friend_Demo',
            text: '来自 Friend_Demo 的普通目标回信',
          }),
        });
        assert.equal(reply1Res.status, 200);

        const reply2Res = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: { authorization: `Bearer ${friendDemoToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            id: msgIdExcl,
            workerId: 'Friend_Demo',
            text: '来自 Friend_Demo 的独占覆写回信',
          }),
        });
        assert.equal(reply2Res.status, 200);

        await waitUntil({
          predicate: async () => {
            const s1 = await sp1App?.ctx.bots.getSession(send1Json.sessionId);
            const s2 = await sp2App?.ctx.bots.getSession(send2Json.sessionId);
            const ok1 = s1?.transcript.some((m) => m.role === 'assistant' && m.text.includes('普通目标回信')) === true;
            const ok2 = s2?.transcript.some((m) => m.role === 'assistant' && m.text.includes('独占覆写回信')) === true;
            return ok1 && ok2;
          },
          timeoutMs: 5_000,
          failMessage: 'Spoke 两侧均应收到 Friend_Demo 经 sendChatReplyToPeer 投递的 chat_reply',
        });

        //M 验证无关第三方 Worker 越权调用 sendChatReplyToPeer 仍被 SEC-01 403 阻断。
        assert.throws(
          () => {
            hubApp?.ctx.peerNode.hub.sendChatReplyToPeer({
              nodeId: 'friend_demo_override',
              botId: 'friend_assistant',
              text: '越权伪造回复',
              sender: 'assistant',
              senderName: 'Impostor',
              requireFromWorker: 'UnauthorizedWorker',
            });
          },
          (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-01' && err.statusCode === 403,
        );
      } finally {
        await sp2App?.close();
        await sp1App?.close();
        await hubApp?.close();
        testTmp.removeTestTempDir(spokeExclDir);
        testTmp.removeTestTempDir(spokeNormalDir);
        testTmp.removeTestTempDir(hubDir);
      }
    },
  );

  void test.it(
    '3. 默认 workerId=peer-<nodeId> 且非独占 targetBotId 保持既有 Path 2（Hub 访客 LLM）零回归',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-expw-p2-hub-');
      const spokeDir = testTmp.createTestTempDir('jimu-expw-p2-sp-');

      const hubAdminToken = 'hub-admin-p2-8201';
      const friendHelperToken = 'fh-tok-p2-8202';
      const friendDemoToken = 'fd-tok-p2-8203';
      const spokeToken = 'sp-tok-p2-8204';

      let hubApp: mainMod.JimuApp | undefined;
      let spokeApp: mainMod.JimuApp | undefined;

      try {
        fs.writeFileSync(path.join(spokeDir, 'config.yaml'), buildSpokeYaml(spokeToken), 'utf8');

        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildHubYaml({
            adminToken: hubAdminToken,
            friendHelperToken,
            friendDemoToken,
          }),
          startHttp: true,
          port: 0,
        });
        spokeApp = await mainMod.createApp({ dataDir: spokeDir, startHttp: true, port: 0 });

        const hubServer = hubApp.server;
        const spokeServer = spokeApp.server;
        if (hubServer === undefined || spokeServer === undefined) {
          throw new Error('测试 HTTP 服务未启动');
        }

        const hubBase = `http://127.0.0.1:${String(hubServer.getPort())}`;
        const spokeBase = `http://127.0.0.1:${String(spokeServer.getPort())}`;
        const hubAdminHeaders = { authorization: `Bearer ${hubAdminToken}`, 'content-type': 'application/json' };
        const spokeHeaders = { authorization: `Bearer ${spokeToken}`, 'content-type': 'application/json' };

        //M 不传 workerId，节点获得默认 workerId = 'peer-guest_faq_node'，目标为非独占 internal_faq。
        const conn = await connectSpokeNode({
          hubBase,
          hubAdminHeaders,
          spokeBase,
          spokeHeaders,
          spokeApp,
          nodeId: 'guest_faq_node',
          displayName: '默认访客友机',
          targetBotId: 'internal_faq',
        });

        const nodeSummary = hubApp.ctx.peerNode.hub.getNodeSummary('guest_faq_node');
        assert.equal(nodeSummary?.workerId, 'peer-guest_faq_node');

        const sendRes = await fetch(`${spokeBase}/api/message/async`, {
          method: 'POST',
          headers: spokeHeaders,
          body: JSON.stringify({
            bot: conn.remoteBotId,
            text: '请问这是 Path 2 本地回复吗',
            from: 'web-ui',
          }),
        });
        assert.equal(sendRes.status, 202);
        const sendJson = (await sendRes.json()) as { sessionId: string };

        await waitUntil({
          predicate: async () => {
            const ses = await spokeApp?.ctx.bots.getSession(sendJson.sessionId);
            return ses?.state === 'done'
              && ses.transcript.some((m) => m.role === 'assistant' && m.text.includes('Path 2 本地回复'));
          },
          timeoutMs: 5_000,
          failMessage: '默认 peer-<nodeId> + 非独占 Bot 必须走 Path 2 Hub LLM 并回传终态回复',
        });

        //M 确认未错误入队到 Relay。
        const demoInbox = await hubApp.ctx.relay.pollInbox({ workerId: 'Friend_Demo', state: 'all' });
        assert.equal(demoInbox.count, 0);
        const peerInbox = await hubApp.ctx.relay.pollInbox({ workerId: 'peer-guest_faq_node', state: 'all' });
        assert.equal(peerInbox.count, 0);
      } finally {
        await spokeApp?.close();
        await hubApp?.close();
        testTmp.removeTestTempDir(spokeDir);
        testTmp.removeTestTempDir(hubDir);
      }
    },
  );

  void test.it(
    '4. 飞书 post 文本+文件混排（files[]）同时提取正文与 file mediaRef，跳过文件夹并支持顶层回退',
    () => {
      const directPost = feishuTransport.parseFeishuMessageBody({
        messageType: 'post',
        content: JSON.stringify({
          title: '',
          content: [[{ tag: 'text', text: '请查收本月汇总表' }]],
          files: [
            { file_key: 'file_v3_demo_excel_001', file_name: 'demo.xlsx', is_folder: false },
            { file_key: 'file_v3_demo_excel_001', file_name: 'demo.xlsx', is_folder: false },
            { file_key: 'file_v3_skip_folder_002', file_name: 'folder_item', is_folder: true },
          ],
        }),
      });
      assert.equal(directPost.text, '请查收本月汇总表\n[文件] demo.xlsx');
      assert.deepEqual(directPost.mediaRefs, [
        {
          kind: 'file',
          fileKey: 'file_v3_demo_excel_001',
          resourceType: 'file',
          fileName: 'demo.xlsx',
          token: '[文件]',
        },
      ]);

      const localePost = feishuTransport.parseFeishuMessageBody({
        messageType: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '周报',
            content: [[{ tag: 'text', text: '附文档' }]],
          },
          files: [{ file_key: 'file_v3_locale_pdf_003', file_name: 'report.pdf', is_folder: false }],
        }),
      });
      assert.equal(localePost.text, '周报\n附文档\n[文件] report.pdf');
      assert.deepEqual(localePost.mediaRefs, [
        {
          kind: 'file',
          fileKey: 'file_v3_locale_pdf_003',
          resourceType: 'file',
          fileName: 'report.pdf',
          token: '[文件]',
        },
      ]);
    },
  );
});
