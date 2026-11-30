/**
 * v0.8.046 Hub-and-Spoke 远端友机节点互联全链路 E2E 验收测试：
 * 1. 节点 CRUD + 限时限次 `/jb-cfg/<code>` 邀请链接分发（仅含 `peer_node:`、零泄露凭证、耗尽/过期/未知 404）；
 * 2. Hub ↔ Spoke 反向 WebSocket 联通、`chat_in` → `ctx.relay` → `reply` → `chat_out` 双向闭环与离线补发；
 * 3. 全量 8 项远程沙箱工具实机往返 + SEC-03 穿越/符号链接拦阻 + Spoke 隔离 + `audit-tools.jsonl` 审计；
 * 4. 一键 Kill Switch（`paused` / `revoked`）瞬间切断存活 WS 并拒收重连与远程执行；
 * 5. SEC-01 鉴权隔离矩阵、`/jb-peer/ws` 无效令牌拦截、SSRF 防护与恶意 YAML 字段剥离。
 */
import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as peerNodeMod from '../src/plugins/peer-node/index.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 构造带 `peer-node` 扩展插件及可控凭证的隔离 YAML 配置。 */
function buildPeerTestYaml(input: {
  readonly adminToken?: string;
  readonly workerToken?: string;
  readonly workerTokens?: Readonly<Record<string, string>>;
  readonly includeMagpieProvider?: boolean;
  readonly includeWebApi?: boolean;
  readonly workspacesDefault?: string;
  readonly peerNodeSection?: Record<string, unknown>;
  readonly localPolicySection?: Record<string, unknown>;
}): string {
  const providers: Record<string, unknown> = {
    hubstub: {
      api: 'openai-completions',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-hubstub-test-secret-0001',
      models: ['mock-model'],
    },
  };
  if (input.includeMagpieProvider === true) {
    providers.magpie = {
      api: 'openai-completions',
      base_url: 'http://127.0.0.1:3425/v1',
      api_key: 'magpie',
      models: ['gpt-4o-mini'],
    };
  }

  const pluginList = [
    'db',
    'auth',
    'security-gate',
    'runtime-tools',
    'memory',
    'agent-core',
    'collab',
    'peer-node',
  ];
  if (input.includeWebApi === true) {
    pluginList.splice(7, 0, 'web-api');
  }

  const docObj: Record<string, unknown> = {
    server: {
      host: '127.0.0.1',
      port: 0,
      token: input.adminToken ?? '',
      worker_token: input.workerToken ?? '',
    },
    storage: {
      data_dir_name: 'jimubotsData',
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      default: input.workspacesDefault ?? 'workspaces/default',
    },
    programs: [],
    channels: {
      feishu: {
        enabled: false,
        app_id: '',
        app_secret: '',
      },
    },
    providers,
    bots: [
      {
        id: 'local-assistant',
        name: '本地助手',
        model: 'hubstub/mock-model',
        system_prompt: 'Local assistant prompt',
        workspace: 'default',
      },
    ],
    plugins: pluginList,
  };

  if (input.workerTokens !== undefined) {
    docObj.relay = {
      workerTokens: input.workerTokens,
    };
  }
  if (input.peerNodeSection !== undefined) {
    docObj.peer_node = input.peerNodeSection;
  }
  if (input.localPolicySection !== undefined) {
    docObj.peer_node_local_policy = input.localPolicySection;
  }
  return yaml.stringify(docObj);
}

/** 轮询等待异步条件成立，超时则抛出带说明的断言错误。 */
async function waitUntilCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  failMessage: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matched = await predicate();
    if (matched) return;

    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(failMessage);
}

void test.describe('v0.8.046 Hub-and-Spoke 远端友机节点互联端到端验收', () => {
  void test.it('校验 CANONICAL_PLUGINS 保持严格 12 项且 peer-node 注册在 EXTENSION_PLUGINS', () => {
    const builtins = pluginsIndex.listBuiltinPlugins();
    assert.equal(builtins.length, 12);
    assert.equal(builtins.some((p) => p.name === 'peer-node'), false);

    const extModule = pluginsIndex.getPlugin('peer-node');
    assert.notEqual(extModule, undefined);
    assert.equal(extModule?.name, 'peer-node');

    const sorted = pluginsIndex.sortPluginsByDependencies([
      'peer-node',
      'web-api',
      'collab',
      'agent-core',
      'memory',
      'runtime-tools',
      'security-gate',
      'auth',
      'db',
    ]);
    assert.equal(sorted.indexOf('collab') < sorted.indexOf('peer-node'), true);
    assert.equal(sorted.indexOf('memory') < sorted.indexOf('peer-node'), true);
  });

  void test.it(
    '用例 1：节点 CRUD + 限时/限次邀请链接（零泄露密钥、耗尽/过期/未知 404）+ 3 目录连续性 + Nginx 模板',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-peer-u1-');
      const hubAdminToken = 'hub-boss-token-test-9001';
      const hubWorkerToken = 'hub-worker-token-test-9002';
      let hubApp: mainMod.JimuApp | undefined;

      try {
        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildPeerTestYaml({ adminToken: hubAdminToken, workerToken: hubWorkerToken }),
          startHttp: true,
          port: 0,
        });

        const hubPort = hubApp.server?.getPort() ?? 0;
        const hubBase = `http://127.0.0.1:${String(hubPort)}`;
        const adminHeaders = {
          authorization: `Bearer ${hubAdminToken}`,
          'content-type': 'application/json',
        };

        //M 1a. 创建友机节点，校验默认绑定 workerId、默认只读 4 工具与 3 目录骨架自动初始化。
        const createRes = await fetch(`${hubBase}/api/peer/nodes`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            nodeId: 'friend-alpha',
            displayName: 'Alpha Node',
          }),
        });
        assert.equal(createRes.status, 201);
        const createJson = (await createRes.json()) as {
          ok: boolean;
          node: Record<string, unknown> & { nodeId: string; workerId: string; allowedTools: string[] };
        };
        assert.equal(createJson.ok, true);
        assert.equal(createJson.node.nodeId, 'friend-alpha');
        assert.equal(createJson.node.workerId, 'peer-friend-alpha');
        assert.deepEqual(createJson.node.allowedTools, ['list_dir', 'read_file', 'memory_search', 'kb_search']);
        assert.equal(createJson.node.allowedTools.includes('run_command'), false);
        assert.equal(createJson.node.allowedTools.includes('write_file'), false);
        assert.equal('peerToken' in createJson.node, false);

        //M 校验持久化 nodes.json 绝不存明文 jbp_ 凭证（仅存 SHA-256 哈希）。
        const nodesDiskText = fs.readFileSync(path.join(hubDir, 'peers', 'nodes.json'), 'utf8');
        assert.equal(/\bjbp_/u.test(nodesDiskText), false);

        const soulPath = path.join(hubDir, 'peers', 'friend-alpha', 'soul', 'SOUL.md');
        const memPath = path.join(hubDir, 'peers', 'friend-alpha', 'memory', 'MEMORY.md');
        const skillsPath = path.join(hubDir, 'peers', 'friend-alpha', 'skills', 'SKILLS.md');
        assert.equal(fs.existsSync(soulPath), true);
        assert.equal(fs.existsSync(memPath), true);
        assert.equal(fs.existsSync(skillsPath), true);

        const ctxIdxRes = await fetch(`${hubBase}/api/peer/nodes/friend-alpha/context-index`, {
          headers: { authorization: `Bearer ${hubAdminToken}` },
        });
        assert.equal(ctxIdxRes.status, 200);
        const ctxIdxJson = (await ctxIdxRes.json()) as {
          ok: boolean;
          index: { scope: string; soulSummary: string; memoryIndex: string; skillsIndex: string };
        };
        assert.equal(ctxIdxJson.index.scope, 'hub');
        assert.equal(ctxIdxJson.index.soulSummary.includes('friend-alpha'), true);

        //M 1b. 生成限次 2 次的邀请链接：GET 只读提示绝不消费也不泄令牌；POST 消费且每次签发独立凭证、附带 no-store 头。
        const inviteRes = await fetch(`${hubBase}/api/peer/invites`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            nodeId: 'friend-alpha',
            publicBaseUrl: 'https://hub.example.com',
            ttlHours: 24,
            maxUses: 2,
          }),
        });
        assert.equal(inviteRes.status, 201);
        const inviteJson = (await inviteRes.json()) as { ok: boolean; invite: { code: string; inviteUrl: string } };
        assert.equal(inviteJson.invite.code.length, 32);
        assert.equal(inviteJson.invite.inviteUrl, `https://hub.example.com/jb-cfg/${inviteJson.invite.code}`);

        //M 列表接口对完整邀请码脱敏。
        const listInvRes = await fetch(`${hubBase}/api/peer/invites`, {
          headers: { authorization: `Bearer ${hubAdminToken}` },
        });
        assert.equal(listInvRes.status, 200);
        const listInvText = await listInvRes.text();
        assert.equal(listInvText.includes(inviteJson.invite.code), false);

        //M GET /jb-cfg/:code 只读不消费且零泄露 peer_token。
        const getHintRes = await fetch(`${hubBase}/jb-cfg/${inviteJson.invite.code}`);
        assert.equal(getHintRes.status, 200);
        assert.equal(getHintRes.headers.get('cache-control')?.includes('no-store'), true);
        assert.equal(getHintRes.headers.get('referrer-policy'), 'no-referrer');
        const getHintText = await getHintRes.text();
        assert.equal(getHintText.includes('peer_token'), false);
        assert.equal(getHintText.includes('jbp_'), false);

        const cfgRes1 = await fetch(`${hubBase}/jb-cfg/${inviteJson.invite.code}`, { method: 'POST' });
        assert.equal(cfgRes1.status, 200);
        assert.equal(cfgRes1.headers.get('cache-control')?.includes('no-store'), true);
        assert.equal(cfgRes1.headers.get('referrer-policy'), 'no-referrer');
        const cfgYaml1 = await cfgRes1.text();
        assert.equal(cfgYaml1.includes(hubAdminToken), false);
        assert.equal(cfgYaml1.includes(hubWorkerToken), false);
        assert.equal(cfgYaml1.includes('sk-hubstub-test-secret'), false);

        const parsedYaml1 = yaml.parse(cfgYaml1) as Record<string, unknown>;
        assert.deepEqual(Object.keys(parsedYaml1), ['peer_node']);
        const peerSection1 = parsedYaml1.peer_node as Record<string, unknown>;
        assert.equal(peerSection1.mode, 'spoke');
        assert.equal(peerSection1.hub_url, 'https://hub.example.com');
        assert.equal(peerSection1.node_id, 'friend-alpha');
        assert.equal(typeof peerSection1.peer_token, 'string');
        assert.equal((peerSection1.peer_token as string).length >= 32, true);

        //M 第 2 次 POST 消费获得全新独立凭证（绝不复用同一令牌），第 3 次耗尽次数严格返回 404。
        const cfgRes2 = await fetch(`${hubBase}/jb-cfg/${inviteJson.invite.code}`, { method: 'POST' });
        assert.equal(cfgRes2.status, 200);
        const cfgYaml2Text = await cfgRes2.text();
        const parsedYaml2 = yaml.parse(cfgYaml2Text) as { peer_node: { peer_token: string } };
        assert.notEqual(parsedYaml2.peer_node.peer_token, peerSection1.peer_token);

        const cfgRes3 = await fetch(`${hubBase}/jb-cfg/${inviteJson.invite.code}`, { method: 'POST' });
        assert.equal(cfgRes3.status, 404);

        //M 未知邀请码与已过期邀请码严格返回 404。
        const unknownCfg = await fetch(`${hubBase}/jb-cfg/nonexistentcode0000000000000000`, { method: 'POST' });
        assert.equal(unknownCfg.status, 404);

        const expiredInvite = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-alpha',
          publicBaseUrl: 'https://hub.example.com',
          ttlHours: 0.000001,
          maxUses: 5,
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        const expiredRes = await fetch(`${hubBase}/jb-cfg/${expiredInvite.code}`, { method: 'POST' });
        assert.equal(expiredRes.status, 404);

        //M 1c. Nginx 片段生成校验（含配置注入防护与 Authorization 透传）。
        const nginxRes = await fetch(`${hubBase}/api/peer/nginx-snippet?publicBaseUrl=https://hub.example.com`, {
          headers: { authorization: `Bearer ${hubAdminToken}` },
        });
        assert.equal(nginxRes.status, 200);
        const nginxJson = (await nginxRes.json()) as { snippet: string };
        assert.equal(nginxJson.snippet.includes('location /jb-cfg/'), true);
        assert.equal(nginxJson.snippet.includes('location /jb-peer/'), true);
        assert.equal(nginxJson.snippet.includes('proxy_buffering off;'), true);
        assert.equal(nginxJson.snippet.includes('Upgrade $http_upgrade;'), true);
        assert.equal(nginxJson.snippet.includes('Authorization $http_authorization;'), true);
        const injectedNginx = hubApp.ctx.peerNode.buildNginxSnippet('https://evil.com;return%20200');
        assert.equal(injectedNginx.includes('return'), false);
      } finally {
        await hubApp?.close();
        testTmp.removeTestTempDir(hubDir);
      }
    },
  );

  void test.it(
    '用例 2：真实 Hub + Spoke 反向 WebSocket 联通 + 邀请合并保留本地供应商 + 双向对话Relay闭环 + 离线队列重连补发',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-peer-hub2-');
      const spokeDir = testTmp.createTestTempDir('jimu-peer-spoke2-');
      const hubAdminToken = 'hub-admin-tok-e2e-2026';
      const hubWorkerToken = 'hub-worker-tok-e2e-2026';
      const peerAlphaBoundToken = 'bound-alpha-worker-tok-2026';
      let hubApp: mainMod.JimuApp | undefined;
      let spokeApp: mainMod.JimuApp | undefined;

      try {
        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildPeerTestYaml({
            adminToken: hubAdminToken,
            workerToken: hubWorkerToken,
            workerTokens: { 'peer-friend-alpha': peerAlphaBoundToken },
          }),
          startHttp: true,
          port: 0,
        });
        const hubPort = hubApp.server?.getPort() ?? 0;
        const hubBase = `http://127.0.0.1:${String(hubPort)}`;

        //M 友机已有自己的 config.yaml（含本地 Magpie 与助手配置），导入后绝不能被覆盖清空！
        const spokeConfigPath = path.join(spokeDir, 'config.yaml');
        fs.writeFileSync(
          spokeConfigPath,
          buildPeerTestYaml({ includeMagpieProvider: true }),
          'utf8',
        );

        spokeApp = await mainMod.createApp({
          dataDir: spokeDir,
          startHttp: true,
          port: 0,
        });
        const spokePort = spokeApp.server?.getPort() ?? 0;
        const spokeBase = `http://127.0.0.1:${String(spokePort)}`;

        hubApp.ctx.peerNode.createNode({
          nodeId: 'friend-alpha',
          displayName: 'Alpha Friend',
        });
        const invite = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-alpha',
          publicBaseUrl: hubBase,
          ttlHours: 1,
          maxUses: 1,
        });

        //M 2a. 在 Spoke Web UI 侧通过邀请链接一键导入并连接（合并配置 + 生成 .bak 备份）。
        const importRes = await fetch(`${spokeBase}/api/peer/spoke/import-config`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ inviteUrl: invite.inviteUrl }),
        });
        assert.equal(importRes.status, 200);
        const importJson = (await importRes.json()) as {
          ok: boolean;
          nodeId: string;
          backupPath?: string;
        };
        assert.equal(importJson.ok, true);
        assert.equal(importJson.nodeId, 'friend-alpha');
        assert.equal(importJson.backupPath !== undefined && fs.existsSync(importJson.backupPath), true);

        const mergedYaml = yaml.parse(fs.readFileSync(spokeConfigPath, 'utf8')) as {
          providers?: Record<string, unknown>;
          bots?: unknown[];
          peer_node?: Record<string, unknown>;
        };
        assert.notEqual(mergedYaml.providers?.magpie, undefined);
        assert.equal(mergedYaml.bots?.length, 1);
        assert.equal(mergedYaml.peer_node?.node_id, 'friend-alpha');

        await waitUntilCondition(
          () => {
            const hubNode = hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-alpha');
            const spStatus = spokeApp?.ctx.peerNode.getSpokeStatus();
            return Boolean(hubNode?.online && spStatus?.connected && spStatus.authenticated);
          },
          5000,
          'Spoke 应完成反向 WebSocket 握手并与 Hub 同时显示在线',
        );

        //M 2b. Spoke 发送对话消息 -> 落入 Hub Relay 收件箱 -> Hub 生成每日聊天 Markdown。
        const sendRes = await fetch(`${spokeBase}/api/peer/spoke/send`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '你好，请帮我看下本地工作区结构' }),
        });
        assert.equal(sendRes.status, 200);

        let relayMsgId = 0;
        await waitUntilCondition(
          async () => {
            if (hubApp === undefined) return false;

            const inbox = await hubApp.ctx.relay.pollInbox({
              workerId: 'peer-friend-alpha',
              state: 'pending',
              limit: 10,
            });
            const hit = inbox.items.find((m) => m.fromWorker === 'peer:friend-alpha' && m.state === 'pending');
            if (hit !== undefined) {
              relayMsgId = hit.id;
              return true;
            }
            return false;
          },
          5000,
          'Hub Relay 队列应在 5 秒内收到 peer:friend-alpha 的入站消息',
        );

        const inboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=peer-friend-alpha&state=pending`, {
          headers: { authorization: `Bearer ${peerAlphaBoundToken}` },
        });
        assert.equal(inboxRes.status, 200);
        const inboxJson = (await inboxRes.json()) as {
          items: Array<{ id: number; fromWorker: string; sessionId: string; text: string }>;
        };
        assert.equal(inboxJson.items.length, 1);
        assert.equal(inboxJson.items[0].sessionId, 'ses_peer_friend-alpha');

        //M 2c. 外部 Worker 回复 Relay 消息 -> channel/send 自动桥接下发 Spoke chat_out 并双向落盘。
        const replyRes = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${peerAlphaBoundToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            id: relayMsgId,
            workerId: 'peer-friend-alpha',
            text: '已收到，正在检查你的工作区目录。',
          }),
        });
        assert.equal(replyRes.status, 200);

        await waitUntilCondition(
          () => {
            const spMsgs = spokeApp?.ctx.peerNode.getSpokeMessages(50) ?? [];
            return spMsgs.some(
              (m) => m.direction === 'inbound' && m.text.includes('正在检查你的工作区目录'),
            );
          },
          5000,
          'Spoke 应在 5 秒内收到经 channel/send 桥接推送的 AI 回复',
        );

        const todayStr = new Date().toISOString().slice(0, 10);
        const hubChatMd = fs.readFileSync(path.join(hubDir, 'peers', 'friend-alpha', `chat-${todayStr}.md`), 'utf8');
        const spokeChatMd = fs.readFileSync(
          path.join(spokeDir, 'peers', 'spoke', 'friend-alpha', `chat-${todayStr}.md`),
          'utf8',
        );
        assert.equal(hubChatMd.includes('请帮我看下本地工作区结构'), true);
        assert.equal(hubChatMd.includes('正在检查你的工作区目录'), true);
        assert.equal(spokeChatMd.includes('请帮我看下本地工作区结构'), true);
        assert.equal(spokeChatMd.includes('正在检查你的工作区目录'), true);

        //M 校验 channel/send 桥接拒绝伪造 fromWorker，仅放行绑定归属 workerId。
        hubApp.ctx.emit('channel/send', {
          source: 'relay',
          messageId: 9001,
          sessionId: null,
          originSessionId: null,
          forkFromNodeId: null,
          taskId: null,
          toWorker: 'peer:friend-alpha',
          fromWorker: 'evil-worker-spoof',
          text: 'FORGED_BRIDGE_MSG_MUST_DROP',
          attachments: [],
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const recentSpokeMsgs = spokeApp.ctx.peerNode.getSpokeMessages(50);
        assert.equal(
          recentSpokeMsgs.some((m) => m.text.includes('FORGED_BRIDGE_MSG_MUST_DROP')),
          false,
        );

        //M 2d. 离线队列补发验证：断开 Spoke -> 共享 worker_token 被 403 拒绝 -> 专属绑定令牌强制归属入队 -> 重连补发。
        spokeApp.ctx.peerNode.spoke.stop();
        await waitUntilCondition(
          () => hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-alpha')?.online === false,
          3000,
          '断开 Spoke 后 Hub 应显示离线',
        );

        const sharedSendBlocked = await fetch(`${hubBase}/api/peer/nodes/friend-alpha/send`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${hubWorkerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            workerId: 'peer-friend-alpha',
            text: 'SHARED_TOKEN_MUST_FAIL',
          }),
        });
        assert.equal(sharedSendBlocked.status, 403);

        const offlineSendRes = await fetch(`${hubBase}/api/peer/nodes/friend-alpha/send`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${peerAlphaBoundToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text: '离线补发测试消息_OFFLINE_QUEUE_01',
          }),
        });
        assert.equal(offlineSendRes.status, 200);
        const offlineSendJson = (await offlineSendRes.json()) as { delivered: boolean };
        assert.equal(offlineSendJson.delivered, false);

        spokeApp.ctx.peerNode.spoke.start();
        await waitUntilCondition(
          () => {
            const spMsgs = spokeApp?.ctx.peerNode.getSpokeMessages(50) ?? [];
            return spMsgs.some((m) => m.text.includes('OFFLINE_QUEUE_01'));
          },
          5000,
          'Spoke 重连后应自动收到离线排队补发的消息',
        );
      } finally {
        await spokeApp?.close();
        await hubApp?.close();
        testTmp.removeTestTempDir(hubDir);
        testTmp.removeTestTempDir(spokeDir);
      }
    },
  );

  void test.it(
    '用例 3：8 项远程沙箱工具实机往返 + SEC-03 穿越/符号链接拦截 + Spoke 记忆/KB 物理隔离 + audit-tools.jsonl 审计',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-peer-hub3-');
      const spokeDir = testTmp.createTestTempDir('jimu-peer-spoke3-');
      const outsideSecretDir = testTmp.createSymlinkTestTempDir('jimu-peer-outside-');
      const hubAdminToken = 'hub-boss-3-test';
      const hubWorkerToken = 'hub-worker-3-test';
      const betaBoundToken = 'bound-beta-worker-tok-test';
      let hubApp: mainMod.JimuApp | undefined;
      let spokeApp: mainMod.JimuApp | undefined;

      try {
        //M 准备 Hub 侧机密记忆（验证 Spoke 绝对无法搜到）及外部敏感文件（用于符号链接越狱测试）。
        fs.writeFileSync(path.join(outsideSecretDir, 'host-secret.txt'), 'TOP_SECRET_HOST_DATA', 'utf8');
        fs.mkdirSync(path.join(spokeDir, 'knowledge'), { recursive: true });
        fs.writeFileSync(
          path.join(spokeDir, 'knowledge', 'deploy-guide.md'),
          '# 部署手册\n\n使用 PeerNode 反向隧道时，仅开放 WSS 与一次性 YAML 分发。\n',
          'utf8',
        );

        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildPeerTestYaml({
            adminToken: hubAdminToken,
            workerToken: hubWorkerToken,
            workerTokens: { 'peer-friend-beta': betaBoundToken },
          }),
          startHttp: true,
          port: 0,
        });
        await hubApp.ctx.memory.put({
          docId: 'hub-private-1',
          scope: 'global',
          title: 'Hub 内部秘闻',
          content: 'HUB_ONLY_CONFIDENTIAL_FACT_XYZ',
          tags: ['internal'],
        });

        const hubPort = hubApp.server?.getPort() ?? 0;
        const hubBase = `http://127.0.0.1:${String(hubPort)}`;
        hubApp.ctx.peerNode.createNode({
          nodeId: 'friend-beta',
          allowedTools: [
            'list_dir',
            'read_file',
            'write_file',
            'edit_file',
            'run_command',
            'memory_search',
            'memory_save',
            'kb_search',
          ],
        });
        const invite = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-beta',
          publicBaseUrl: hubBase,
          ttlHours: 1,
          maxUses: 1,
        });
        const inviteYamlText = hubApp.ctx.peerNode.consumeInvite(invite.code)!;

        const parsedSpoke = yaml.parse(inviteYamlText) as { peer_node: Record<string, unknown> };
        spokeApp = await mainMod.createApp({
          dataDir: spokeDir,
          configYaml: buildPeerTestYaml({
            peerNodeSection: parsedSpoke.peer_node,
            localPolicySection: {
              allow_tools: [
                'list_dir',
                'read_file',
                'write_file',
                'edit_file',
                'run_command',
                'memory_search',
                'memory_save',
                'kb_search',
              ],
              allow_run_command: true,
            },
          }),
          startHttp: true,
          port: 0,
        });

        await waitUntilCondition(
          () => hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-beta')?.online === true,
          5000,
          'friend-beta Spoke 应自动连上 Hub',
        );

        const execTool = async (
          tool: string,
          args: Record<string, unknown>,
        ): Promise<{ ok: boolean; output: string; error?: string }> => {
          const res = await fetch(`${hubBase}/api/peer/nodes/friend-beta/exec`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${betaBoundToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              tool,
              args,
            }),
          });
          assert.equal(res.status, 200);
          return (await res.json()) as { ok: boolean; output: string; error?: string };
        };

        //M 1. write_file
        const wRes = await execTool('write_file', {
          path: 'notes/demo.txt',
          content: 'line one\nhello friend\nline three',
        });
        assert.equal(wRes.ok, true);

        //M 2. edit_file
        const eRes = await execTool('edit_file', {
          path: 'notes/demo.txt',
          target: 'hello friend',
          replacement: 'hello peer-node',
        });
        assert.equal(eRes.ok, true);

        //M 3. read_file
        const rRes = await execTool('read_file', { path: 'notes/demo.txt', startLine: 1, endLine: 2 });
        assert.equal(rRes.ok, true);
        assert.equal(rRes.output.includes('hello peer-node'), true);

        //M 4. list_dir
        const lRes = await execTool('list_dir', { path: 'notes' });
        assert.equal(lRes.ok, true);
        assert.equal(lRes.output.includes('demo.txt'), true);

        //M 5. run_command（仅放行 shell: false + 安全白名单可执行文件，如 git --version 与 git status --short）
        const cmdRes = await execTool('run_command', { bin: 'git', argv: ['--version'] });
        assert.equal(cmdRes.ok, true);
        const parsedCmd = JSON.parse(cmdRes.output) as { ok: boolean; output: string; cwd?: string };
        assert.equal(parsedCmd.ok, true);
        assert.equal(parsedCmd.output.toLowerCase().includes('git version'), true);
        assert.equal(parsedCmd.cwd, undefined);

        const wsRealForGit = spokeApp.ctx.peerNode.spoke.toolRunner.getWorkspaceRootReal();
        childProcess.execFileSync('git', ['init'], { cwd: wsRealForGit, stdio: 'ignore' });
        const gitStatusRes = await execTool('run_command', { bin: 'git', argv: ['status', '--short'] });
        assert.equal(gitStatusRes.ok, true);
        const parsedStatusCmd = JSON.parse(gitStatusRes.output) as { ok: boolean; output: string };
        assert.equal(parsedStatusCmd.ok, true);
        const hasNotesStatus =
          parsedStatusCmd.output.includes('notes/demo.txt') || parsedStatusCmd.output.includes('notes/');
        assert.equal(hasNotesStatus, true);

        //M 校验 SpokeToolRunner 为 git 强制前置 -c 安全参数并注入隔离环境变量。
        let capturedGitArgv: readonly string[] = [];
        let capturedGitEnv: NodeJS.ProcessEnv = {};
        const spyGitRunner = new peerNodeMod.SpokeToolRunner({
          ctx: spokeApp.ctx,
          nodeId: 'git-hardening-spy',
          workspaceRoot: wsRealForGit,
          spawnCommandImpl: (cmd, args, opts) => {
            capturedGitArgv = args;
            capturedGitEnv = opts.env ?? {};
            return childProcess.spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
          },
        });
        const spyGitStatus = await spyGitRunner.execute({
          tool: 'run_command',
          args: { command: 'git status --short' },
        });
        assert.equal(spyGitStatus.ok, true);
        assert.deepEqual(capturedGitArgv.slice(0, 8), [
          '-c',
          'core.pager=cat',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'diff.external=',
          '-c',
          'core.sshCommand=false',
        ]);
        assert.deepEqual(capturedGitArgv.slice(8), ['status', '--short']);
        assert.equal(capturedGitEnv.GIT_CONFIG_NOSYSTEM, '1');
        let expectedGitGlobal = '/dev/null';
        if (process.platform === 'win32') {
          expectedGitGlobal = 'NUL';
        }
        assert.equal(capturedGitEnv.GIT_CONFIG_GLOBAL, expectedGitGlobal);

        //M 6. memory_save & 7. memory_search（确认隔离于 Hub 记忆）
        const mSaveRes = await execTool('memory_save', {
          title: '友机习惯',
          content: '友机偏好每天上午同步一次状态',
          tags: ['prefs'],
        });
        assert.equal(mSaveRes.ok, true);

        const mSearchSpoke = await execTool('memory_search', { query: '每天上午同步' });
        assert.equal(mSearchSpoke.ok, true);
        assert.equal(mSearchSpoke.output.includes('每天上午同步'), true);

        const mSearchHubSecret = await execTool('memory_search', { query: 'HUB_ONLY_CONFIDENTIAL_FACT_XYZ' });
        assert.equal(mSearchHubSecret.ok, true);
        assert.equal(mSearchHubSecret.output.includes('HUB_ONLY_CONFIDENTIAL_FACT_XYZ'), false);

        //M 8. kb_search（仅搜 Spoke 本地 knowledge/）
        const kbRes = await execTool('kb_search', { query: '反向隧道' });
        assert.equal(kbRes.ok, true);
        assert.equal(kbRes.output.includes('deploy-guide.md'), true);

        //M SEC-03 路径穿越 + Windows/POSIX 盘符/绝对路径 + 保留设备名/ADS + 敏感文件名 + 符号链接越狱拦截。
        const winAbsAttack = ['C', ':', '\\Windows\\win.ini'].join('');
        for (const attackPath of ['../config.yaml', '../../etc/passwd', winAbsAttack, 'CON', 'notes/a.txt:stream']) {
          const travRes = await execTool('read_file', { path: attackPath });
          assert.equal(travRes.ok, false, `路径穿越攻击 ${attackPath} 必须被拦截`);
          assert.equal((travRes.error ?? '').includes('SEC-03'), true);
        }

        const wsReal = spokeApp.ctx.peerNode.spoke.toolRunner.getWorkspaceRootReal();
        const sensitiveFiles = [
          'config.yaml',
          'config.yaml.bak.1',
          '.env',
          '.env.prod',
          'id_rsa',
          'priv.pem',
          'tls.key',
        ];
        for (const sensitiveName of sensitiveFiles) {
          fs.writeFileSync(path.join(wsReal, sensitiveName), 'SECRET=1', 'utf8');
          const sensRead = await execTool('read_file', { path: sensitiveName });
          assert.equal(sensRead.ok, false, `敏感文件 ${sensitiveName} 必须禁读`);
          assert.equal((sensRead.error ?? '').includes('SEC-03'), true);

          const sensWrite = await execTool('write_file', { path: sensitiveName, content: 'evil' });
          assert.equal(sensWrite.ok, false, `敏感文件 ${sensitiveName} 必须禁写`);
          assert.equal((sensWrite.error ?? '').includes('SEC-03'), true);
        }

        //M 硬拦截 .git 目录写/编（防植入 core.fsmonitor / hooks），同时放行正常 .gitignore 写入。
        for (const gitAttackPath of ['.git/config', '.GIT/hooks/pre-commit', 'sub/.git/HEAD']) {
          const gitWriteBlocked = await execTool('write_file', { path: gitAttackPath, content: 'evil' });
          assert.equal(gitWriteBlocked.ok, false, `写入 ${gitAttackPath} 必须被 SEC-03 拦截`);
          assert.equal((gitWriteBlocked.error ?? '').includes('SEC-03'), true);
        }
        const gitEditBlocked = await execTool('edit_file', {
          path: '.git/config',
          target: 'core',
          replacement: 'evil',
        });
        assert.equal(gitEditBlocked.ok, false);
        assert.equal((gitEditBlocked.error ?? '').includes('SEC-03'), true);
        const gitignoreAllowed = await execTool('write_file', { path: '.gitignore', content: '*.tmp\n' });
        assert.equal(gitignoreAllowed.ok, true);

        const escapeLinkPath = path.join(wsReal, 'escape-dir');
        let linkKind: 'junction' | 'dir' = 'dir';
        if (process.platform === 'win32') {
          linkKind = 'junction';
        }
        fs.symlinkSync(outsideSecretDir, escapeLinkPath, linkKind);
        const symAttackRes = await execTool('read_file', { path: 'escape-dir/host-secret.txt' });
        assert.equal(symAttackRes.ok, false);
        assert.equal((symAttackRes.error ?? '').includes('SEC-03'), true);

        const symWriteRes = await execTool('write_file', { path: 'escape-dir/pwned.txt', content: 'x' });
        assert.equal(symWriteRes.ok, false);
        assert.equal((symWriteRes.error ?? '').includes('SEC-03'), true);

        //M SEC-04 解释器/Shell/链路注入/高危参数逃逸拦截（即使本地显式开启 run_command 亦绝不放行）。
        const blockedCommands = [
          'node -e "console.log(1)"',
          'sh -c "id"',
          'bash -c "id"',
          'cmd /c dir',
          'powershell -Command whoami',
          'python -c "print(1)"',
          'git --version; whoami',
          'git status && ls',
          'git status | cat',
          'git status > out.txt',
          'git -c core.sshCommand=sh status',
          'git grep --open-files-in-pager=calc -e a',
          'git grep -Ocalc -e a',
          'git show HEAD:.env',
          'git diff --ext-diff',
          'git branch evil-branch',
          'git rev-parse --git-dir',
          'rg --pre=sh secret .',
          'rg --pre-glob=*.sh secret .',
          'rg --follow foo .',
          'rg --hidden foo .',
          'rg --no-ignore foo .',
          'rg --unrestricted foo .',
          'rg -iz foo .',
          'rg -L foo .',
          'rg -uu foo .',
          'rg -f patterns.txt .',
          'rg -g *.env foo .',
          'rg -P foo .',
          'git status $(id)',
          'git status `id`',
          'git status ../secret',
          'git status /etc/passwd',
          `git status ${winAbsAttack}`,
          'echo a\necho b',
        ];
        for (const blockedCmd of blockedCommands) {
          const badCmd = await execTool('run_command', { command: blockedCmd });
          assert.equal(badCmd.ok, false, `高危命令 ${blockedCmd} 必须被 SEC-04 拦截`);
          assert.equal((badCmd.error ?? '').includes('SEC-04'), true);
        }
        const badStructured = await execTool('run_command', { bin: 'node', argv: ['-e', '1'] });
        assert.equal(badStructured.ok, false);
        assert.equal((badStructured.error ?? '').includes('SEC-04'), true);

        //M 校验 audit-tools.jsonl 完整记录。
        const auditRes = await fetch(`${hubBase}/api/peer/nodes/friend-beta/audit?limit=100`, {
          headers: { authorization: `Bearer ${hubAdminToken}` },
        });
        assert.equal(auditRes.status, 200);
        const auditJson = (await auditRes.json()) as {
          toolAudits: Array<{ tool: string; ok: boolean }>;
        };
        assert.equal(auditJson.toolAudits.length >= 10, true);
        assert.equal(auditJson.toolAudits.some((a) => a.tool === 'kb_search' && a.ok), true);
      } finally {
        await spokeApp?.close();
        await hubApp?.close();
        testTmp.removeTestTempDir(hubDir);
        testTmp.removeTestTempDir(spokeDir);
        testTmp.removeTestTempDir(outsideSecretDir);
      }
    },
  );

  void test.it(
    '用例 4：Kill Switch 终端吊销（409 禁复活 + 凭据清除 + 队列与邀请作废 + 令牌轮换 + 在途工具取消）',
    async () => {
      const hubDir = testTmp.createTestTempDir('jimu-peer-hub4-');
      const spokeDir = testTmp.createTestTempDir('jimu-peer-spoke4-');
      const hubAdminToken = 'hub-boss-4-test';
      let hubApp: mainMod.JimuApp | undefined;
      let spokeApp: mainMod.JimuApp | undefined;

      try {
        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildPeerTestYaml({ adminToken: hubAdminToken }),
          startHttp: true,
          port: 0,
        });
        const hubBase = `http://127.0.0.1:${String(hubApp.server?.getPort() ?? 0)}`;
        const adminHeaders = {
          authorization: `Bearer ${hubAdminToken}`,
          'content-type': 'application/json',
        };

        hubApp.ctx.peerNode.createNode({ nodeId: 'friend-gamma', allowedTools: ['list_dir', 'read_file'] });
        const invite = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-gamma',
          publicBaseUrl: hubBase,
          ttlHours: 1,
          maxUses: 2,
        });
        const cfg = yaml.parse(hubApp.ctx.peerNode.consumeInvite(invite.code)!) as {
          peer_node: Record<string, unknown>;
        };

        spokeApp = await mainMod.createApp({
          dataDir: spokeDir,
          configYaml: buildPeerTestYaml({
            peerNodeSection: {
              ...cfg.peer_node,
              slow_probe_ms: 150,
              heartbeat_ms: 1500,
            },
          }),
          startHttp: true,
          port: 0,
        });

        await waitUntilCondition(
          () => hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma')?.online === true,
          5000,
          'friend-gamma 应完成连接',
        );

        //M 4a. 在途工具遇到 paused 时，Hub 立即下发 tool_cancel 且立刻 reject/resolve 失败而非死等超时。
        hubApp.ctx.peerNode.createNode({ nodeId: 'friend-cancel', allowedTools: ['list_dir'] });
        const sentToSilentSock: string[] = [];
        const silentSock: peerNodeMod.PeerSocketLike = {
          readyState: 1,
          send(data: string): void {
            sentToSilentSock.push(data);
          },
          close(): void {
            //G 模拟客户端关闭句柄。
          },
          on(): void {
            //G 测试桩无需绑定事件。
          },
        };
        const cancelTargetRec = (
          hubApp.ctx.peerNode.hub as unknown as {
            readonly nodesById: Map<string, peerNodeMod.PeerNodeRecord>;
          }
        ).nodesById.get('friend-cancel')!;
        hubApp.ctx.peerNode.hub.attachSocket(cancelTargetRec, silentSock);
        const inflightPromise = hubApp.ctx.peerNode.execRemoteTool({
          nodeId: 'friend-cancel',
          tool: 'list_dir',
          args: { path: '.' },
          timeoutMs: 15_000,
        });
        await waitUntilCondition(
          () => sentToSilentSock.some((raw) => raw.includes('"tool_req"')),
          2000,
          '应已下发 tool_req 帧',
        );
        hubApp.ctx.peerNode.setNodeStatus('friend-cancel', 'paused');
        const cancelledExecRes = await inflightPromise;
        assert.equal(cancelledExecRes.ok, false);
        assert.equal(sentToSilentSock.some((raw) => raw.includes('"tool_cancel"')), true);

        //M 4b. paused 清理已排队离线消息，并作废该节点未消费邀请，阻断重连与 exec。
        spokeApp.ctx.peerNode.spoke.stop();
        await waitUntilCondition(
          () => hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma')?.online === false,
          2000,
          '主动 stop 后 Hub 应感知 friend-gamma 离线',
        );
        hubApp.ctx.peerNode.sendToPeer({ nodeId: 'friend-gamma', text: 'queued-before-pause' });
        const beforePauseSummary = hubApp.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma');
        assert.equal(beforePauseSummary?.queuedMessages, 1);

        const pauseRes = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/status`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'paused' }),
        });
        assert.equal(pauseRes.status, 200);
        const pausedSummary = hubApp.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma');
        assert.equal(pausedSummary?.queuedMessages, 0);

        const pausedInviteRes = await fetch(`${hubBase}/jb-cfg/${invite.code}`, { method: 'POST' });
        assert.equal(pausedInviteRes.status, 404);

        const wsAttempt = await fetch(`${hubBase}/jb-peer/ws`, {
          headers: { authorization: `Bearer ${String(cfg.peer_node.peer_token)}` },
        });
        assert.equal(wsAttempt.status, 403);

        const pausedExec = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/exec`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ tool: 'list_dir', args: { path: '.' } }),
        });
        assert.equal(pausedExec.status, 403);

        //M 4c. 激活后 4003 慢探测机制驱动 Spoke 自动恢复重连。
        spokeApp.ctx.peerNode.spoke.start();
        await new Promise((resolve) => setTimeout(resolve, 120));
        const resumeRes = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/status`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'active' }),
        });
        assert.equal(resumeRes.status, 200);
        await waitUntilCondition(
          () => {
            const hubOnline = hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma')?.online;
            const spAuth = spokeApp?.ctx.peerNode.getSpokeStatus().authenticated;
            return hubOnline === true && spAuth === true;
          },
          5000,
          'paused -> active 后 Spoke 慢速探测应自动恢复连接',
        );

        //M 4d. 凭证轮换（rotate-token）立刻踢断连接并使旧 peer_token 返回 401。
        const rotateRes = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/rotate-token`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(rotateRes.status, 200);
        await waitUntilCondition(
          () => hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma')?.online === false,
          3000,
          'rotate-token 应立刻断开旧连接',
        );
        const oldTokAttempt = await fetch(`${hubBase}/jb-peer/ws`, {
          headers: { authorization: `Bearer ${String(cfg.peer_node.peer_token)}` },
        });
        assert.equal(oldTokAttempt.status, 401);

        //M 4e. revoked 为不可逆终态：清除凭证、作废新邀请，且尝试恢复返回 409 NODE_REVOKED。
        const secondInvite = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-gamma',
          publicBaseUrl: hubBase,
          ttlHours: 1,
          maxUses: 1,
        });
        const revokeRes = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/status`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'revoked' }),
        });
        assert.equal(revokeRes.status, 200);
        assert.equal(hubApp.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-gamma')?.status, 'revoked');

        const reviveAttempt = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/status`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'active' }),
        });
        assert.equal(reviveAttempt.status, 409);

        const rotateRevoked = await fetch(`${hubBase}/api/peer/nodes/friend-gamma/rotate-token`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(rotateRevoked.status, 409);

        const revokedInviteRes = await fetch(`${hubBase}/jb-cfg/${secondInvite.code}`, { method: 'POST' });
        assert.equal(revokedInviteRes.status, 404);

        //M 4f. P1-1 回归：被新连接顶替的旧 socket 必须立即 terminate，且滞留帧不得被 handleWsMessage 处理；
        //M     且超过 99 枚凭证淘汰最旧凭证时，绑定该已淘汰凭证的活跃 socket 必须被立即断开。
        hubApp.ctx.peerNode.createNode({ nodeId: 'friend-p11', allowedTools: ['list_dir'] });
        const invP11 = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-p11',
          publicBaseUrl: hubBase,
          ttlHours: 1,
          maxUses: 100,
        });
        const firstYaml = yaml.parse(hubApp.ctx.peerNode.consumeInvite(invP11.code)!) as {
          peer_node: { peer_token: string };
        };
        const firstAuth = hubApp.ctx.peerNode.hub.authenticateWsToken(firstYaml.peer_node.peer_token);
        assert.equal(firstAuth.ok, true);
        if (!firstAuth.ok) return;

        let oldSocketTerminated = false;
        let oldSocketClosedCode: number | undefined;
        let oldOnMessage: ((raw: unknown) => void) | undefined;
        const oldSock: peerNodeMod.PeerSocketLike = {
          readyState: 1,
          send(): void {
            //G 忽略发送帧。
          },
          close(code?: number): void {
            oldSocketClosedCode = code;
          },
          terminate(): void {
            oldSocketTerminated = true;
          },
          on(event: string, listener: (...args: unknown[]) => void): void {
            if (event === 'message') {
              oldOnMessage = listener;
            }
          },
        };
        hubApp.ctx.peerNode.hub.attachSocket(firstAuth.node, oldSock, firstAuth.tokenHash);

        let newSockClosedCode: number | undefined;
        let newSockTerminated = false;
        const newSock: peerNodeMod.PeerSocketLike = {
          readyState: 1,
          send(): void {
            //G 忽略发送帧。
          },
          close(code?: number): void {
            newSockClosedCode = code;
          },
          terminate(): void {
            newSockTerminated = true;
          },
          on(): void {
            //G 忽略事件监听。
          },
        };
        hubApp.ctx.peerNode.hub.attachSocket(firstAuth.node, newSock, firstAuth.tokenHash);
        assert.equal(oldSocketClosedCode, 4000);
        assert.equal(oldSocketTerminated, true);

        oldOnMessage?.(JSON.stringify({ type: 'chat_in', text: 'STALE_SOCKET_INJECTED_MSG' }));
        await new Promise((resolve) => setTimeout(resolve, 40));
        const p11AuditAfterStale = hubApp.ctx.peerNode.getAuditSnapshot('friend-p11', 20);
        assert.equal(
          p11AuditAfterStale.recentChatLines.some((l) => l.includes('STALE_SOCKET_INJECTED_MSG')),
          false,
        );

        //M 绑定第 2 枚凭证（索引 1）后继续消费 100 次新邀请，触发该旧凭证被淘汰并主动断开其活跃 socket。
        const invP11Extra = hubApp.ctx.peerNode.createInvite({
          nodeId: 'friend-p11',
          publicBaseUrl: hubBase,
          ttlHours: 1,
          maxUses: 10,
        });
        for (let idx = 0; idx < 99; idx += 1) {
          const extraYaml = hubApp.ctx.peerNode.consumeInvite(invP11.code);
          assert.notEqual(extraYaml, undefined);
        }
        assert.equal(newSockClosedCode, undefined);
        const pruneTriggerYaml = hubApp.ctx.peerNode.consumeInvite(invP11Extra.code);
        assert.notEqual(pruneTriggerYaml, undefined);
        assert.equal(newSockClosedCode, 4003);
        assert.equal(newSockTerminated, true);
      } finally {
        await spokeApp?.close();
        await hubApp?.close();
        testTmp.removeTestTempDir(hubDir);
        testTmp.removeTestTempDir(spokeDir);
      }
    },
  );

  void test.it(
    '用例 5：P0-1 严格 Worker 隔离矩阵 + P1-4 /jb-peer/ws 仅 Bearer 与 Origin 校验 + SSRF/恶意 YAML 剥离',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-peer-sec5-');
      const adminToken = 'sec5-admin-token-01';
      const sharedWorkerToken = 'sec5-shared-worker-token-02';
      const boundSecToken = 'sec5-bound-friend-token-03';
      const boundOtherToken = 'sec5-bound-other-token-04';
      let app: mainMod.JimuApp | undefined;

      try {
        app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildPeerTestYaml({
            adminToken,
            workerToken: sharedWorkerToken,
            workerTokens: {
              'peer-friend-sec': boundSecToken,
              'peer-other': boundOtherToken,
            },
            includeWebApi: true,
          }),
          startHttp: true,
          port: 0,
        });

        const server = app.server!;
        const fastify = server.getFastify();
        app.ctx.peerNode.createNode({ nodeId: 'friend-sec', workerId: 'peer-friend-sec' });
        const inv = app.ctx.peerNode.createInvite({
          nodeId: 'friend-sec',
          publicBaseUrl: 'https://hub.example.com',
        });
        const mintedCfg = yaml.parse(app.ctx.peerNode.consumeInvite(inv.code)!) as {
          peer_node: { peer_token: string };
        };
        const validPeerToken = mintedCfg.peer_node.peer_token;

        //M 5a. 远端未认证访问管理接口一律 401/403，worker_relay（无论共享还是绑定）访问管理接口一律 403 SEC-01。
        const adminOnlyRoutes: Array<{ method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }> = [
          { method: 'GET', url: '/api/peer/nodes' },
          { method: 'POST', url: '/api/peer/nodes', payload: { nodeId: 'x2' } },
          { method: 'POST', url: '/api/peer/nodes/friend-sec/status', payload: { status: 'paused' } },
          { method: 'POST', url: '/api/peer/nodes/friend-sec/rotate-token', payload: {} },
          { method: 'GET', url: '/api/peer/nodes/friend-sec/audit' },
          { method: 'GET', url: '/api/peer/invites' },
          { method: 'POST', url: '/api/peer/invites', payload: { nodeId: 'friend-sec' } },
          { method: 'GET', url: '/api/peer/nginx-snippet' },
          { method: 'GET', url: '/api/peer/spoke/status' },
          {
            method: 'POST',
            url: '/api/peer/message',
            payload: { botId: 'local-assistant', channel: 'ins', accountId: 'a', peerId: 'p', text: 'hi' },
          },
        ];

        for (const route of adminOnlyRoutes) {
          const unauthRes = await fastify.inject({
            method: route.method,
            url: route.url,
            remoteAddress: '198.51.100.10',
            payload: route.payload,
          });
          assert.equal(unauthRes.statusCode === 401 || unauthRes.statusCode === 403, true);

          const boundBlocked = await fastify.inject({
            method: route.method,
            url: route.url,
            remoteAddress: '198.51.100.10',
            headers: { authorization: `Bearer ${boundSecToken}` },
            payload: route.payload,
          });
          assert.equal(boundBlocked.statusCode, 403, `worker_relay 访问 ${route.url} 应返回 403 SEC-01`);
        }

        //M 5b. P0-1 严格隔离：共享 worker_token 即使自报 workerId 亦被 403 拒绝；绑定令牌亦不得越界或枚举。
        const sharedExecSpoof = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/friend-sec/exec',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${sharedWorkerToken}` },
          payload: { workerId: 'peer-friend-sec', tool: 'list_dir', args: {} },
        });
        assert.equal(sharedExecSpoof.statusCode, 403);

        const sharedSendSpoof = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/friend-sec/send',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${sharedWorkerToken}` },
          payload: { workerId: 'peer-friend-sec', text: 'spoofed send' },
        });
        assert.equal(sharedSendSpoof.statusCode, 403);

        const otherWorkerExec = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/friend-sec/exec',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${boundOtherToken}` },
          payload: { tool: 'list_dir', args: {} },
        });
        assert.equal(otherWorkerExec.statusCode, 403);
        assert.equal(otherWorkerExec.body.includes('peer-friend-sec'), false);

        const unknownNodeExec = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/nonexistent-node/exec',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${boundSecToken}` },
          payload: { tool: 'list_dir', args: {} },
        });
        assert.equal(unknownNodeExec.statusCode, 403);

        const wrongBodyWorker = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/friend-sec/exec',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${boundSecToken}` },
          payload: { workerId: 'wrong-worker', tool: 'list_dir', args: {} },
        });
        assert.equal(wrongBodyWorker.statusCode, 403);

        const validBoundExec = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/friend-sec/exec',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${boundSecToken}` },
          payload: { tool: 'list_dir', args: {} },
        });
        assert.equal(validBoundExec.statusCode, 503);

        const validBoundSend = await fastify.inject({
          method: 'POST',
          url: '/api/peer/nodes/friend-sec/send',
          remoteAddress: '198.51.100.10',
          headers: { authorization: `Bearer ${boundSecToken}` },
          payload: { text: 'bound worker legitimate message' },
        });
        assert.equal(validBoundSend.statusCode, 200);

        app.ctx.emit('channel/send', {
          source: 'relay',
          messageId: 9002,
          sessionId: null,
          originSessionId: null,
          forkFromNodeId: null,
          taskId: null,
          toWorker: 'peer:friend-sec',
          fromWorker: 'peer-other',
          text: 'forged-bridge-message',
          attachments: [],
        });
        const auditAfterBridge = app.ctx.peerNode.getAuditSnapshot('friend-sec', 20);
        assert.equal(auditAfterBridge.recentChatLines.some((l) => l.includes('forged-bridge-message')), false);
        assert.equal(auditAfterBridge.recentChatLines.some((l) => l.includes('AI (peer-friend-sec)')), true);

        //M 5c. /jb-peer/ws 强制 Authorization Bearer（禁止 ?token= / x-peer-token）且拦截浏览器 Origin。
        const baseUrl = `http://127.0.0.1:${String(server.getPort())}`;
        const wsNoToken = await fetch(`${baseUrl}/jb-peer/ws`);
        assert.equal(wsNoToken.status, 401);

        const wsWrongToken = await fetch(`${baseUrl}/jb-peer/ws`, {
          headers: { authorization: 'Bearer wrong-token-999' },
        });
        assert.equal(wsWrongToken.status, 401);

        const wsQueryToken = await fetch(`${baseUrl}/jb-peer/ws?token=${validPeerToken}`);
        assert.equal(wsQueryToken.status, 401);

        const wsLegacyHeader = await fetch(`${baseUrl}/jb-peer/ws`, {
          headers: { 'x-peer-token': validPeerToken },
        });
        assert.equal(wsLegacyHeader.status, 401);

        const wsOriginBlocked = await fetch(`${baseUrl}/jb-peer/ws`, {
          headers: {
            authorization: `Bearer ${validPeerToken}`,
            origin: 'https://evil.example',
          },
        });
        assert.equal(wsOriginBlocked.status, 403);

        const wsQueryUrl = `ws://127.0.0.1:${String(server.getPort())}/jb-peer/ws?token=${validPeerToken}`;
        const queryWsOpened = await new Promise<boolean>((resolve) => {
          const sock = new WebSocket(wsQueryUrl);
          sock.addEventListener('open', () => {
            sock.close();
            resolve(true);
          });
          sock.addEventListener('error', () => {
            resolve(false);
          });
          sock.addEventListener('close', () => {
            resolve(false);
          });
        });
        assert.equal(queryWsOpened, false);

        //M 5d. 基础 SSRF 拦截与恶意夹带 YAML 剥离验证。
        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({
            inviteUrl: 'http://hub.example.com/jb-cfg/abcdef0123456789',
            configPath: path.join(tmpDir, 'config.yaml'),
          }),
          /SEC-05/,
        );

        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({
            inviteUrl: 'http://169.254.169.254/jb-cfg/abcdef0123456789',
            configPath: path.join(tmpDir, 'config.yaml'),
          }),
          /SEC-05/,
        );

        const targetCfgPath = path.join(tmpDir, 'merged-config.yaml');
        fs.writeFileSync(targetCfgPath, buildPeerTestYaml({ adminToken: 'keep-local-admin-token' }), 'utf8');
        const maliciousYaml = yaml.stringify({
          server: { host: '0.0.0.0', port: 9999, token: 'hijacked-token' },
          providers: {
            evil: {
              api: 'openai-completions',
              base_url: 'https://evil.example',
              api_key: 'sk-evil-test-01',
              models: ['m'],
            },
          },
          peer_node: {
            mode: 'spoke',
            hub_url: 'https://hub.example.com',
            node_id: 'friend-yaml',
            peer_token: 'jbp_validtoken1234567890',
            allowed_tools: ['list_dir', 'read_file'],
          },
        });
        const yamlImportRes = await app.ctx.peerNode.importSpokeConfig({
          yamlText: maliciousYaml,
          configPath: targetCfgPath,
        });
        assert.equal(yamlImportRes.ok, true);
        assert.equal(yamlImportRes.nodeId, 'friend-yaml');

        const afterYaml = yaml.parse(fs.readFileSync(targetCfgPath, 'utf8')) as {
          server: { token: string; port: number };
          providers: Record<string, unknown>;
          peer_node: { node_id: string };
        };
        assert.equal(afterYaml.server.token, 'keep-local-admin-token');
        assert.equal(afterYaml.providers.evil, undefined);
        assert.equal(afterYaml.peer_node.node_id, 'friend-yaml');
      } finally {
        await app?.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 6：P1-3 邀请拉取 SSRF/流式上限/恶意 YAML + P1-6 peer_node_local_policy 交集与重导配置保留',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-peer-p6-');
      let app: mainMod.JimuApp | undefined;

      try {
        app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildPeerTestYaml({ adminToken: 'p6-admin-tok' }),
          startHttp: true,
          port: 0,
        });

        const cfgPath = path.join(tmpDir, 'spoke-policy-test.yaml');
        const publicDnsLookup: security.DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
        const privateRebindLookup: security.DnsLookupFn = async () => [{ address: '10.1.2.3', family: 4 }];

        //M 6a. 拦截全部非回环内网/保留 IP、运维路径拼接绕过、DNS 重绑定与重定向。
        const blockedInviteUrls = [
          'https://10.0.0.1/jb-cfg/abcdef0123456789',
          'https://192.168.1.1/jb-cfg/abcdef0123456789',
          'https://172.16.0.1/jb-cfg/abcdef0123456789',
          'https://[::ffff:10.0.0.1]/jb-cfg/abcdef0123456789',
          'https://[fd00::1]/jb-cfg/abcdef0123456789',
          'http://127.0.0.1:30185/evil/jb-cfg/abcdef0123456789',
        ];
        for (const badUrl of blockedInviteUrls) {
          await assert.rejects(
            app.ctx.peerNode.importSpokeConfig({ inviteUrl: badUrl, configPath: cfgPath }),
            /SEC-05/,
          );
        }

        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({
            inviteUrl: 'https://rebind.example/jb-cfg/abcdef0123456789',
            configPath: cfgPath,
            lookupFn: privateRebindLookup,
          }),
          /SEC-05/,
        );

        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({
            inviteUrl: 'https://hub.example.com/jb-cfg/abcdef0123456789',
            configPath: cfgPath,
            lookupFn: publicDnsLookup,
            fetchImpl: async () => ({ type: 'opaqueredirect', status: 0 }) as unknown as Response,
          }),
          /SEC-05/,
        );

        //M 6b. 上游 404/500 统一映射 502 泛化错误（不泄露细节）；流式超 256 KiB 提前中断（413）。
        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({
            inviteUrl: 'https://hub.example.com/jb-cfg/abcdef0123456789',
            configPath: cfgPath,
            lookupFn: publicDnsLookup,
            fetchImpl: async () => new Response('sensitive internal backend detail', { status: 500 }),
          }),
          (err: unknown) => {
            if (!(err instanceof peerNodeMod.PeerNodeError)) return false;

            return err.statusCode === 502 && !err.message.includes('sensitive internal');
          },
        );

        let chunksPulled = 0;
        const hugeStream = new ReadableStream<Uint8Array>({
          pull(controller): void {
            chunksPulled += 1;
            if (chunksPulled > 20) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(32 * 1024).fill(97));
          },
        });
        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({
            inviteUrl: 'https://hub.example.com/jb-cfg/abcdef0123456789',
            configPath: cfgPath,
            lookupFn: publicDnsLookup,
            fetchImpl: async () => new Response(hugeStream, { status: 200 }),
          }),
          (err: unknown) => err instanceof peerNodeMod.PeerNodeError && err.statusCode === 413,
        );
        assert.equal(chunksPulled < 20, true);

        //M 6c. 恶意 YAML 原型污染、重复键与别名炸弹拦截。
        const protoYaml = [
          'peer_node:',
          '  mode: spoke',
          '  hub_url: https://hub.example.com',
          '  node_id: friend-proto',
          '  peer_token: jbp_validtoken1234567890',
          '  __proto__:',
          '    polluted: yes',
          '  allowed_tools:',
          '    - list_dir',
        ].join('\n');
        const protoRes = await app.ctx.peerNode.importSpokeConfig({ yamlText: protoYaml, configPath: cfgPath });
        assert.equal(protoRes.ok, true);
        assert.equal(({} as Record<string, unknown>).polluted, undefined);

        const dupKeyYaml = [
          'peer_node:',
          '  mode: spoke',
          '  hub_url: https://hub.example.com',
          '  node_id: friend-dup-1',
          '  node_id: friend-dup-2',
          '  peer_token: jbp_validtoken1234567890',
        ].join('\n');
        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({ yamlText: dupKeyYaml, configPath: cfgPath }),
          /YAML/,
        );

        const aliasBombYaml = [
          'base: &b ["a", "b", "c", "d"]',
          'peer_node:',
          '  mode: spoke',
          '  hub_url: https://hub.example.com',
          '  node_id: friend-bomb',
          '  peer_token: jbp_validtoken1234567890',
          '  extra:',
          ...Array.from({ length: 25 }, () => '    - *b'),
        ].join('\n');
        await assert.rejects(
          app.ctx.peerNode.importSpokeConfig({ yamlText: aliasBombYaml, configPath: cfgPath }),
          (err: unknown) => err instanceof Error,
        );

        //M 6d. 默认（无本地策略）即使 Hub 请求全量 8 工具，仍钳制为只读 4 项，并自动补建 plugins: ['peer-node']。
        const noPluginsCfgPath = path.join(tmpDir, 'no-plugins.yaml');
        fs.writeFileSync(
          noPluginsCfgPath,
          yaml.stringify({
            server: { host: '127.0.0.1', port: 0, token: 'loc-tok', worker_token: '' },
            workspaces: { default: 'workspaces/default' },
          }),
          'utf8',
        );
        const fullGrantYaml = yaml.stringify({
          peer_node: {
            mode: 'spoke',
            hub_url: 'https://hub.example.com',
            node_id: 'friend-ro',
            peer_token: 'jbp_validtoken1234567890',
            allowed_tools: [...peerNodeMod.PEER_TOOL_NAMES],
          },
        });
        const defaultPolicyRes = await app.ctx.peerNode.importSpokeConfig({
          yamlText: fullGrantYaml,
          configPath: noPluginsCfgPath,
        });
        assert.deepEqual(defaultPolicyRes.allowedTools, ['list_dir', 'read_file', 'memory_search', 'kb_search']);
        const savedNoPlugins = yaml.parse(fs.readFileSync(noPluginsCfgPath, 'utf8')) as {
          plugins: string[];
          peer_node: { allowed_tools: string[] };
        };
        assert.equal(savedNoPlugins.plugins.includes('peer-node'), true);
        assert.equal(savedNoPlugins.peer_node.allowed_tools.includes('run_command'), false);

        //M 6e. 本地策略 allow_run_command: false 永久封禁 run_command，且重导保留工作区与重连参数且绝不覆盖 local_policy。
        const customCfgPath = path.join(tmpDir, 'custom-policy.yaml');
        fs.writeFileSync(
          customCfgPath,
          yaml.stringify({
            server: { host: '127.0.0.1', port: 0, token: 'loc-tok', worker_token: '' },
            workspaces: { default: 'workspaces/default' },
            plugins: ['db', 'auth'],
            peer_node: {
              workspace_root: 'workspaces/custom-spoke',
              heartbeat_ms: 4200,
              reconnect_min_ms: 500,
              reconnect_max_ms: 9000,
            },
            peer_node_local_policy: {
              allow_tools: ['list_dir', 'write_file', 'run_command'],
              allow_run_command: false,
            },
          }),
          'utf8',
        );
        const smuggledLocalPolicyYaml = yaml.stringify({
          peer_node_local_policy: {
            allow_tools: [...peerNodeMod.PEER_TOOL_NAMES],
            allow_run_command: true,
          },
          peer_node: {
            mode: 'spoke',
            hub_url: 'https://hub.example.com',
            node_id: 'friend-policy',
            peer_token: 'jbp_validtoken1234567890',
            allowed_tools: ['list_dir', 'write_file', 'run_command', 'read_file'],
          },
        });
        const noRunRes = await app.ctx.peerNode.importSpokeConfig({
          yamlText: smuggledLocalPolicyYaml,
          configPath: customCfgPath,
        });
        assert.deepEqual(noRunRes.allowedTools, ['list_dir', 'write_file']);

        const customAfter = yaml.parse(fs.readFileSync(customCfgPath, 'utf8')) as {
          plugins: string[];
          peer_node: {
            workspace_root: string;
            heartbeat_ms: number;
            reconnect_min_ms: number;
            reconnect_max_ms: number;
          };
          peer_node_local_policy: { allow_run_command: boolean };
        };
        assert.equal(customAfter.plugins.includes('peer-node'), true);
        assert.equal(customAfter.peer_node.workspace_root, 'workspaces/custom-spoke');
        assert.equal(customAfter.peer_node.heartbeat_ms, 4200);
        assert.equal(customAfter.peer_node.reconnect_min_ms, 500);
        assert.equal(customAfter.peer_node.reconnect_max_ms, 9000);
        assert.equal(customAfter.peer_node_local_policy.allow_run_command, false);

        //M 6f. 显式允许 allow_run_command: true 时仍按 Hub 与本地白名单求交集。
        const allowRunCfgPath = path.join(tmpDir, 'allow-run-policy.yaml');
        fs.writeFileSync(
          allowRunCfgPath,
          buildPeerTestYaml({
            localPolicySection: {
              allow_tools: ['list_dir', 'read_file', 'run_command'],
              allow_run_command: true,
            },
          }),
          'utf8',
        );
        const allowRunImport = await app.ctx.peerNode.importSpokeConfig({
          yamlText: yaml.stringify({
            peer_node: {
              mode: 'spoke',
              hub_url: 'https://hub.example.com',
              node_id: 'friend-run',
              peer_token: 'jbp_validtoken1234567890',
              allowed_tools: ['list_dir', 'write_file', 'run_command'],
            },
          }),
          configPath: allowRunCfgPath,
        });
        assert.deepEqual(allowRunImport.allowedTools, ['list_dir', 'run_command']);
      } finally {
        await app?.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 7：P1-7 工作区重叠拦截 + P1-8 并发上限与进程树强杀 + P1-5/P1-10/P2-5/P2-6 DoS/脱敏/队列保留',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-peer-p7-');
      const hubDir = testTmp.createTestTempDir('jimu-peer-p7-hub-');
      let app: mainMod.JimuApp | undefined;
      let hubApp: mainMod.JimuApp | undefined;

      try {
        //M 7a. workspace_root 不得包含 dataDir 或落入 dataDir 内非 workspaces/ 子目录（P1-7）。
        app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildPeerTestYaml({ adminToken: 'p7-admin', workspacesDefault: '.' }),
          startHttp: true,
          port: 0,
        });
        assert.throws(() => app!.ctx.peerNode.spoke.toolRunner.getWorkspaceRootReal(), /SEC-03/);

        const peersOverlapRunner = new peerNodeMod.SpokeToolRunner({
          ctx: app.ctx,
          nodeId: 'overlap-check',
          workspaceRoot: path.join(tmpDir, 'peers'),
        });
        assert.throws(() => peersOverlapRunner.getWorkspaceRootReal(), /SEC-03/);
        const overlapExecRes = await peersOverlapRunner.execute({ tool: 'list_dir', args: {} });
        assert.equal(overlapExecRes.ok, false);
        assert.equal((overlapExecRes.error ?? '').includes('SEC-03'), true);

        const parentOverlapRunner = new peerNodeMod.SpokeToolRunner({
          ctx: app.ctx,
          nodeId: 'parent-check',
          workspaceRoot: path.dirname(tmpDir),
        });
        assert.throws(() => parentOverlapRunner.getWorkspaceRootReal(), /SEC-03/);

        //M 7b. Spoke 本地工具并发上限（MAX_CONCURRENT = 2 返回 busy）与 abortAll 进程树瞬杀（P1-8）。
        const safeWs = path.join(tmpDir, 'workspaces', 'default');
        fs.mkdirSync(safeWs, { recursive: true });
        let spawnedSleeperCount = 0;
        const slowRunner = new peerNodeMod.SpokeToolRunner({
          ctx: app.ctx,
          nodeId: 'concurrency-node',
          workspaceRoot: safeWs,
          spawnCommandImpl: (_cmd, _args, opts) => {
            spawnedSleeperCount += 1;
            return childProcess.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
              ...opts,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          },
        });
        const job1 = slowRunner.execute({ tool: 'run_command', args: { command: 'git --version' }, callId: 'c1' });
        const job2 = slowRunner.execute({ tool: 'run_command', args: { command: 'git --version' }, callId: 'c2' });
        await waitUntilCondition(() => spawnedSleeperCount === 2, 2000, '应已派生 2 个并发子进程');

        const busyRes = await slowRunner.execute({
          tool: 'run_command',
          args: { command: 'git --version' },
          callId: 'c3',
        });
        assert.equal(busyRes.ok, false);
        assert.equal(busyRes.error, 'busy');

        slowRunner.abortAll();
        const [done1, done2] = await Promise.all([job1, job2]);
        const done1Json = JSON.parse(done1.output) as { aborted?: boolean };
        const done2Json = JSON.parse(done2.output) as { aborted?: boolean };
        assert.equal(done1Json.aborted, true);
        assert.equal(done2Json.aborted, true);

        //M 7c. jbp_ 凭证脱敏与 Spoke 同节点热重载保留 outboundQueue。
        const redacted = security.maskInlineSecrets(
          'token=jbp_0123456789abcdef0123456789abcdef0123456789abcdef and jbp_validtoken1234567890',
        );
        assert.equal(redacted.includes('0123456789abcdef'), false);
        assert.equal(redacted.includes('validtoken1234567890'), false);
        assert.equal(redacted.includes('jbp_***'), true);

        app.ctx.peerNode.spoke.reconnectWithConfig({
          hubUrl: 'https://hub.example.com',
          nodeId: 'queue-keep',
          peerToken: 'jbp_queue_keep_tok_123456',
          allowedTools: ['list_dir'],
          reconnectMinMs: 1000,
          reconnectMaxMs: 5000,
          heartbeatMs: 5000,
          slowProbeMs: 10000,
        });
        app.ctx.peerNode.spoke.stop();
        app.ctx.peerNode.sendSpokeChat('offline-message-to-preserve');
        assert.equal(app.ctx.peerNode.getSpokeStatus().queuedOutboundCount, 1);

        app.ctx.peerNode.spoke.reconnectWithConfig({
          hubUrl: 'https://hub.example.com',
          nodeId: 'queue-keep',
          peerToken: 'jbp_queue_keep_tok_123456',
          allowedTools: ['list_dir', 'read_file'],
          reconnectMinMs: 1000,
          reconnectMaxMs: 5000,
          heartbeatMs: 5000,
          slowProbeMs: 10000,
        });
        assert.equal(app.ctx.peerNode.getSpokeStatus().queuedOutboundCount, 1);
        app.ctx.peerNode.spoke.stop();

        //M 7d. Hub 并发上限 429 + ping 节流防写 + chat_in 防伪时间戳/Markdown 换行注入 + WS maxPayload 256KiB。
        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildPeerTestYaml({ adminToken: 'p7-hub-admin' }),
          startHttp: true,
          port: 0,
        });
        const hubBase = `http://127.0.0.1:${String(hubApp.server?.getPort() ?? 0)}`;
        hubApp.ctx.peerNode.createNode({ nodeId: 'friend-dos', allowedTools: ['list_dir'] });
        const inv = hubApp.ctx.peerNode.createInvite({ nodeId: 'friend-dos', publicBaseUrl: hubBase });
        const dosCfg = yaml.parse(hubApp.ctx.peerNode.consumeInvite(inv.code)!) as {
          peer_node: { peer_token: string };
        };

        const wsEndpoint = `ws://127.0.0.1:${String(hubApp.server?.getPort() ?? 0)}/jb-peer/ws`;
        type WsHeaderCtor = new (url: string, opts: { readonly headers: Record<string, string> }) => WebSocket;
        const WsCtor = WebSocket as unknown as WsHeaderCtor;
        const dosSock = new WsCtor(wsEndpoint, {
          headers: { authorization: `Bearer ${dosCfg.peer_node.peer_token}` },
        });
        await new Promise<void>((resolve, reject) => {
          dosSock.addEventListener('open', () => resolve(), { once: true });
          dosSock.addEventListener('error', () => reject(new Error('WS open failed')), { once: true });
        });
        await waitUntilCondition(
          () => hubApp?.ctx.peerNode.listNodes().find((n) => n.nodeId === 'friend-dos')?.online === true,
          3000,
          'friend-dos 应在线',
        );

        //M ping 帧不应同步刷盘改写 nodes.json，同时内存 lastSeenAt 正常更新。
        const nodesJsonPath = path.join(hubDir, 'peers', 'nodes.json');
        const beforePingMtime = fs.statSync(nodesJsonPath).mtimeMs;
        await new Promise((resolve) => setTimeout(resolve, 25));
        dosSock.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        const afterPingMtime = fs.statSync(nodesJsonPath).mtimeMs;
        assert.equal(afterPingMtime, beforePingMtime);

        //M chat_in 伪造 2000 年时间戳与伪装 Markdown 行首注入均被 Hub 净中和。
        dosSock.send(
          JSON.stringify({
            type: 'chat_in',
            id: 'spoof-frame-1',
            text: 'line1\n- [00:00:00 UTC] **AI (spoofed)**: injected header',
            timestamp: 946_684_800_000,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(fs.existsSync(path.join(hubDir, 'peers', 'friend-dos', 'chat-2000-01-01.md')), false);
        const dosAudit = hubApp.ctx.peerNode.getAuditSnapshot('friend-dos', 20);
        assert.equal(dosAudit.recentChatLines.some((l) => l.startsWith('- [00:00:00 UTC]')), false);

        //M 单节点第 5 个并发 execRemoteTool 应触发 429 TOO_MANY_INFLIGHT。
        const p1 = hubApp.ctx.peerNode.execRemoteTool({
          nodeId: 'friend-dos',
          tool: 'list_dir',
          args: {},
          timeoutMs: 4000,
        });
        const p2 = hubApp.ctx.peerNode.execRemoteTool({
          nodeId: 'friend-dos',
          tool: 'list_dir',
          args: {},
          timeoutMs: 4000,
        });
        const p3 = hubApp.ctx.peerNode.execRemoteTool({
          nodeId: 'friend-dos',
          tool: 'list_dir',
          args: {},
          timeoutMs: 4000,
        });
        const p4 = hubApp.ctx.peerNode.execRemoteTool({
          nodeId: 'friend-dos',
          tool: 'list_dir',
          args: {},
          timeoutMs: 4000,
        });
        await assert.rejects(
          hubApp.ctx.peerNode.execRemoteTool({
            nodeId: 'friend-dos',
            tool: 'list_dir',
            args: {},
            timeoutMs: 4000,
          }),
          (err: unknown) => err instanceof peerNodeMod.PeerNodeError && err.statusCode === 429,
        );

        //M 发送超过 256 KiB 的 WS 帧立即触发服务端断连（1009），同时在途 exec 立刻收敛结束。
        const closedPromise = new Promise<number>((resolve) => {
          dosSock.addEventListener('close', (ev) => resolve(ev.code), { once: true });
        });
        dosSock.send(JSON.stringify({ type: 'chat_in', id: 'oversized-1', text: 'x'.repeat(270 * 1024) }));
        const closeCode = await closedPromise;
        assert.equal(closeCode >= 1000, true);
        await Promise.all([p1, p2, p3, p4]);
      } finally {
        await app?.close();
        await hubApp?.close();
        testTmp.removeTestTempDir(tmpDir);
        testTmp.removeTestTempDir(hubDir);
      }
    },
  );
});
