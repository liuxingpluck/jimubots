/**
 * V0.8.064 Spoke 多分支会话隔离、远程 Bot 自动切换、统一 `channels/{web,remote}` 日志与壳子崩溃日志测试（#394 #395）：
 * 1. 多分支 Spoke → Hub 会话隔离（同好友两分支独立映射 `ses_peer_<bot>_<node>_b<8hex>`，`resolveNodeForPeerSession` 双向识别，
 *    Relay 回信与负责人插话精准回投原分支，旧版未传 `branchSessionId` 仍沿用 `ses_peer_<bot>_<node>`）；
 * 2. Spoke 远程机器人自动切换辅助函数（`web/BotSelectionHelpers.ts`：导入后立即定位、冷启动无本地模型自动切远程）；
 * 3. 统一每日 Markdown 日志（`channels/web/chats/<bot>/<YYYY-MM-DD>.md`
 *    与 `channels/remote/<nodeId>/chats/<YYYY-MM-DD>.md`）；
 * 4. Rust 桌面壳子崩溃日志模块（`apps/shell/src-tauri/src/crash_log.rs`）与 `lib.rs` panic hook 挂载静态契约校验。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import * as scaffoldMod from '../src/plugins/peer-node/ContextScaffold.ts';
import * as branchMod from '../src/plugins/peer-node/PeerBranchSession.ts';
import * as webChatLoggerMod from '../src/plugins/web-api/WebChatLogger.ts';
import type { PeerOwnerInterjectEvent } from '../src/types/PeerNode.ts';
import * as botSelectionHelpers from '../web/BotSelectionHelpers.ts';
import type * as webTypes from '../web/Types.ts';
import * as testTmp from './TestTmp.ts';

/**
 * 轮询等待异步条件达成（用于 WS 握手与 Relay 入站/回信异步链路断言）。
 * @param predicate 条件断言函数。
 * @param timeoutMs 超时毫秒数。
 * @param failMessage 超时报错说明。
 */
async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
  failMessage: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;

    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`等待超时（${String(timeoutMs)}ms）：${failMessage}`);
}

/**
 * 构造 Hub 测试节点 YAML（含 `exclusive_bots: friend_assistant -> FriendHelper`）。
 * @param input 管理员令牌与协同节点令牌。
 * @returns YAML 配置字符串。
 */
function buildHubYaml(input: { readonly adminToken: string; readonly helperToken: string }): string {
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
    },
    channels: {
      feishu: { enabled: false, app_id: '', app_secret: '' },
    },
    bots: [
      {
        id: 'friend_assistant',
        name: '远程协作助手',
        model: 'mock/echo',
        workspace: 'default',
      },
    ],
    relay: {
      worker_tokens: {
        FriendHelper: input.helperToken,
      },
      exclusive_bots: [
        {
          bot: 'friend_assistant',
          helper: 'FriendHelper',
        },
      ],
      helpers: [
        {
          worker_id: 'FriendHelper',
          name: '好友协作AI',
          title: '好友协作AI',
          prefixes: ['fh '],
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

/**
 * 构造 Spoke 测试节点 YAML（不含 `peer_node` 初始段，等待导入 Hub 邀请）。
 * @param adminToken Spoke 管理员令牌。
 * @returns YAML 配置字符串。
 */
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

/**
 * 构造用于测试统一 Web 每日 Markdown 日志的最小隔离配置 YAML。
 * @param workerToken 外部协同节点令牌。
 * @returns YAML 配置字符串。
 */
function buildWebLogYaml(workerToken: string): string {
  return yaml.stringify({
    server: {
      host: '127.0.0.1',
      port: 0,
      token: '',
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      proj: 'proj_files',
    },
    channels: {
      feishu: { enabled: false, app_id: '', app_secret: '' },
    },
    bots: [
      {
        id: 'studio_bot',
        name: '工作室助手',
        model: 'mock/echo',
        workspace: 'proj',
      },
    ],
    relay: {
      worker_tokens: {
        WorkerAlpha: workerToken,
      },
      exclusive_bots: [
        {
          bot: 'studio_bot',
          helper: 'WorkerAlpha',
        },
      ],
      helpers: [
        {
          worker_id: 'WorkerAlpha',
          name: '协同助手',
          title: '协同助手',
          prefixes: ['wa '],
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
      'collab',
      'web-api',
    ],
  });
}

/**
 * 格式化本地日期字符串 `YYYY-MM-DD`。
 * @param tsMs 毫秒时间戳。
 * @returns `YYYY-MM-DD`。
 */
function formatLocalDate(tsMs: number): string {
  const dt = new Date(tsMs);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  return `${String(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

void test.describe('V0.8.064 Spoke 多分支会话隔离 + 自动切远程 Bot + 统一 channels 日志 + 壳子崩溃日志', () => {
  void test.it('1. PeerBranchSession 单元：确定性分支隔离、双向匹配与 branches.json 持久化恢复', () => {
    const tmpDir = testTmp.createTestTempDir('v08064-branch-unit-');
    try {
      const legacySid = branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_alpha');
      assert.equal(legacySid, 'ses_peer_friend_assistant_friend_alpha');

      const branch1Sid = branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_alpha', 'ses_branch_subtitles');
      const branch2Sid = branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_alpha', 'ses_branch_comic');
      assert.notEqual(branch1Sid, legacySid);
      assert.notEqual(branch2Sid, legacySid);
      assert.notEqual(branch1Sid, branch2Sid);
      assert.match(branch1Sid, /^ses_peer_friend_assistant_friend_alpha_b[0-9a-f]{8}$/u);
      assert.match(branch2Sid, /^ses_peer_friend_assistant_friend_alpha_b[0-9a-f]{8}$/u);

      //M 非法含穿越字符的 branchSessionId 自动降级忽略，绝不污染会话 ID。
      assert.equal(branchMod.normalizeBranchSessionId('../evil'), undefined);
      assert.equal(branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_alpha', '../evil'), legacySid);

      //M matchesPeerNodeSession 同时识别旧版基础会话与 _b<8hex> 分支会话，拒收伪造后缀。
      const matchLegacy = branchMod.matchesPeerNodeSession({
        sessionId: legacySid,
        targetBotId: 'friend_assistant',
        nodeId: 'friend_alpha',
      });
      const matchBranch1 = branchMod.matchesPeerNodeSession({
        sessionId: branch1Sid,
        targetBotId: 'friend_assistant',
        nodeId: 'friend_alpha',
      });
      const matchBranch2 = branchMod.matchesPeerNodeSession({
        sessionId: branch2Sid,
        targetBotId: 'friend_assistant',
        nodeId: 'friend_alpha',
      });
      assert.equal(matchLegacy, true);
      assert.equal(matchBranch1, true);
      assert.equal(matchBranch2, true);
      assert.equal(
        branchMod.matchesPeerNodeSession({
          sessionId: `${legacySid}_bZZZZZZZZ`,
          targetBotId: 'friend_assistant',
          nodeId: 'friend_alpha',
        }),
        false,
      );

      //M 持久化 branches.json 并由全新实例冷启动恢复。
      const nodeDir = path.join(tmpDir, 'peers', 'friend_alpha');
      const store1 = new branchMod.PeerBranchStore();
      store1.recordBranch({
        nodeDir,
        nodeId: 'friend_alpha',
        hubSessionId: branch1Sid,
        branchSessionId: 'ses_branch_subtitles',
      });
      store1.recordBranch({
        nodeDir,
        nodeId: 'friend_alpha',
        hubSessionId: branch2Sid,
        branchSessionId: 'ses_branch_comic',
      });
      assert.equal(fs.existsSync(path.join(nodeDir, 'branches.json')), true);

      const store2 = new branchMod.PeerBranchStore();
      assert.equal(
        store2.lookupBranchByHubSession({ nodeDir, nodeId: 'friend_alpha', hubSessionId: branch1Sid }),
        'ses_branch_subtitles',
      );
      assert.equal(
        store2.lookupBranchByHubSession({ nodeDir, nodeId: 'friend_alpha', hubSessionId: branch2Sid }),
        'ses_branch_comic',
      );

      //M Spoke 入站解析优先级：帧内合法 branchSessionId > pendingSessionId > lastRemoteSessionId > default。
      assert.equal(
        branchMod.resolveSpokeInboundSessionId({
          frameBranchSessionId: 'ses_branch_comic',
          pendingSessionId: 'ses_branch_subtitles',
          lastRemoteSessionId: 'ses_last',
          defaultRemoteSessionId: 'ses_remote_friend_assistant',
        }),
        'ses_branch_comic',
      );
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '2. 端到端 Hub⇄Spoke 多分支隔离：同好友双分支互不串话，Relay 回信与负责人插话精准路由，兼容旧版无分支',
    { timeout: 30_000 },
    async () => {
      const hubDir = testTmp.createTestTempDir('v08064-branch-hub-');
      const spokeDir = testTmp.createTestTempDir('v08064-branch-spoke-');

      const hubAdminToken = 'hub-admin-v08064-9201';
      const helperToken = 'fh-worker-v08064-9202';
      const spokeAdminToken = 'spoke-admin-v08064-9203';

      let hubApp: mainMod.JimuApp | undefined;
      let spokeApp: mainMod.JimuApp | undefined;
      try {
        fs.writeFileSync(path.join(spokeDir, 'config.yaml'), buildSpokeYaml(spokeAdminToken), 'utf8');

        hubApp = await mainMod.createApp({
          dataDir: hubDir,
          configYaml: buildHubYaml({ adminToken: hubAdminToken, helperToken }),
          startHttp: true,
          port: 0,
        });
        spokeApp = await mainMod.createApp({
          dataDir: spokeDir,
          startHttp: true,
          port: 0,
        });

        const hubBase = `http://127.0.0.1:${String(hubApp.server!.getPort())}`;
        const spokeBase = `http://127.0.0.1:${String(spokeApp.server!.getPort())}`;
        const hubAdminHeaders = {
          authorization: `Bearer ${hubAdminToken}`,
          'content-type': 'application/json',
        };
        const spokeHeaders = {
          authorization: `Bearer ${spokeAdminToken}`,
          'content-type': 'application/json',
        };

        //M 注册外部协同 Worker FriendHelper。
        const regRes = await fetch(`${hubBase}/api/relay/register`, {
          method: 'POST',
          headers: { authorization: `Bearer ${helperToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ workerId: 'FriendHelper', displayName: '好友协作AI' }),
        });
        assert.equal(regRes.status, 200);

        //M 创建友机节点并生成邀请链接。
        const nodeRes = await fetch(`${hubBase}/api/peer/nodes`, {
          method: 'POST',
          headers: hubAdminHeaders,
          body: JSON.stringify({
            nodeId: 'friend_multi',
            displayName: '好友测试端',
            targetBotId: 'friend_assistant',
            targetBotName: '远程协作助手',
            allowedTools: ['list_dir', 'read_file'],
          }),
        });
        assert.equal(nodeRes.status, 201);

        const invRes = await fetch(`${hubBase}/api/peer/nodes/friend_multi/invite`, {
          method: 'POST',
          headers: hubAdminHeaders,
          body: JSON.stringify({
            publicBaseUrl: hubBase,
            ttlHours: 24,
            maxUses: 1,
          }),
        });
        assert.equal(invRes.status, 201);
        const invJson = (await invRes.json()) as { invite: { inviteUrl: string } };

        const importRes = await fetch(`${spokeBase}/api/peer/spoke/import-config`, {
          method: 'POST',
          headers: spokeHeaders,
          body: JSON.stringify({ inviteUrl: invJson.invite.inviteUrl }),
        });
        assert.equal(importRes.status, 200);

        await waitUntil(
          () => spokeApp!.ctx.get('peerNode')?.getSpokeStatus().authenticated === true,
          5_000,
          'Spoke 应完成反向 WS 认证',
        );

        //M 同一好友在 Spoke 打开两个独立分支（branchA vs branchB）与默认无分支会话，分别发消息。
        const branchA = 'ses_branch_subtitles';
        const branchB = 'ses_branch_comic';
        const sendBranchA = await fetch(`${spokeBase}/api/message/async`, {
          method: 'POST',
          headers: spokeHeaders,
          body: JSON.stringify({
            bot: 'remote_friend_assistant',
            sessionId: branchA,
            text: '字幕分支第一条需求',
            from: 'web-ui',
          }),
        });
        assert.equal(sendBranchA.status, 202);

        const sendBranchB = await fetch(`${spokeBase}/api/message/async`, {
          method: 'POST',
          headers: spokeHeaders,
          body: JSON.stringify({
            bot: 'remote_friend_assistant',
            sessionId: branchB,
            text: '漫剧分支第一条需求',
            from: 'web-ui',
          }),
        });
        assert.equal(sendBranchB.status, 202);

        const sendLegacy = await fetch(`${spokeBase}/api/message/async`, {
          method: 'POST',
          headers: spokeHeaders,
          body: JSON.stringify({
            bot: 'remote_friend_assistant',
            text: '兼容旧版默认会话消息',
            from: 'web-ui',
          }),
        });
        assert.equal(sendLegacy.status, 202);

        const expectedHubA = branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_multi', branchA);
        const expectedHubB = branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_multi', branchB);
        const expectedHubLegacy = branchMod.buildModeAPeerSessionId('friend_assistant', 'friend_multi');
        assert.notEqual(expectedHubA, expectedHubB);
        assert.equal(expectedHubLegacy, 'ses_peer_friend_assistant_friend_multi');

        let msgIdA = 0;
        let msgIdB = 0;
        await waitUntil(
          async () => {
            const inboxRes = await fetch(`${hubBase}/api/relay/inbox?workerId=FriendHelper&state=pending`, {
              headers: { authorization: `Bearer ${helperToken}` },
            });
            if (inboxRes.status !== 200) return false;

            const json = (await inboxRes.json()) as {
              items: Array<{ id: number; sessionId: string; text: string }>;
            };
            const hitA = json.items.find((it) => it.sessionId === expectedHubA);
            const hitB = json.items.find((it) => it.sessionId === expectedHubB);
            const hitL = json.items.find((it) => it.sessionId === expectedHubLegacy);
            if (hitA !== undefined && hitB !== undefined && hitL !== undefined) {
              msgIdA = hitA.id;
              msgIdB = hitB.id;
              return true;
            }
            return false;
          },
          5_000,
          'Hub Relay 应收到 3 条严格隔离的会话消息（分支A、分支B与默认兼容会话）',
        );

        //M resolveNodeForPeerSession 必须同时识别分支会话与旧版基础会话。
        const hubPeerSvc = hubApp.ctx.get('peerNode')!.hub;
        assert.equal(hubPeerSvc.resolveNodeForPeerSession(expectedHubA)?.nodeId, 'friend_multi');
        assert.equal(hubPeerSvc.resolveNodeForPeerSession(expectedHubB)?.nodeId, 'friend_multi');
        assert.equal(hubPeerSvc.resolveNodeForPeerSession(expectedHubLegacy)?.nodeId, 'friend_multi');

        //M Relay 分别回复分支 B 和分支 A（故意反序回复以验证不靠 lastRemoteSessionId 猜测！）。
        const replyBRes = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: { authorization: `Bearer ${helperToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ id: msgIdB, workerId: 'FriendHelper', text: '漫剧分支专属回复内容' }),
        });
        assert.equal(replyBRes.status, 200);

        const replyARes = await fetch(`${hubBase}/api/relay/reply`, {
          method: 'POST',
          headers: { authorization: `Bearer ${helperToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ id: msgIdA, workerId: 'FriendHelper', text: '字幕分支专属回复内容' }),
        });
        assert.equal(replyARes.status, 200);

        await waitUntil(
          async () => {
            const sesA = await spokeApp!.ctx.bots.getSession(branchA);
            const sesB = await spokeApp!.ctx.bots.getSession(branchB);
            const hasReplyA = sesA?.transcript.some(
              (m) => m.role === 'assistant' && m.text.includes('字幕分支专属回复内容'),
            ) === true;
            const hasReplyB = sesB?.transcript.some(
              (m) => m.role === 'assistant' && m.text.includes('漫剧分支专属回复内容'),
            ) === true;
            return hasReplyA && hasReplyB;
          },
          5_000,
          'Spoke 应将回复精准投递至各自原分支会话',
        );

        //M 确认零串话：分支 A 不含分支 B 回复，分支 B 不含分支 A 回复。
        const sesAAfterRelay = await spokeApp.ctx.bots.getSession(branchA);
        const sesBAfterRelay = await spokeApp.ctx.bots.getSession(branchB);
        assert.equal(sesAAfterRelay?.transcript.some((m) => m.text.includes('漫剧分支专属回复内容')), false);
        assert.equal(sesBAfterRelay?.transcript.some((m) => m.text.includes('字幕分支专属回复内容')), false);

        //M 负责人直接在 Hub 分支 A 插话：应凭借 branches.json 映射精准回推到 Spoke 分支 A（而非刚活跃的分支 B）。
        const interjectEvent: PeerOwnerInterjectEvent = {
          sessionId: expectedHubA,
          botId: 'friend_assistant',
          text: '负责人针对字幕分支的补充说明',
          senderName: '主机负责人',
          handled: false,
        };
        hubApp.ctx.emit('peer-node/owner-interject', interjectEvent);
        assert.equal(interjectEvent.handled, true);
        assert.equal(interjectEvent.targetNodeId, 'friend_multi');

        await waitUntil(
          async () => {
            const sesA = await spokeApp!.ctx.bots.getSession(branchA);
            return sesA?.transcript.some((m) => m.text.includes('负责人针对字幕分支的补充说明')) === true;
          },
          5_000,
          'Spoke 分支 A 应收到负责人插话',
        );
        const sesBAfterInterject = await spokeApp.ctx.bots.getSession(branchB);
        assert.equal(sesBAfterInterject?.transcript.some((m) => m.text.includes('负责人针对字幕分支的补充说明')), false);

        //M 顺带验证 Hub 侧每日日志同步镜像到了 <hubDir>/channels/remote/friend_multi/chats/<YYYY-MM-DD>.md！
        const utcDate = new Date().toISOString().slice(0, 10);
        const remoteMirrorPath = path.join(hubDir, 'channels', 'remote', 'friend_multi', 'chats', `${utcDate}.md`);
        assert.equal(fs.existsSync(remoteMirrorPath), true);
        const mirrorContent = fs.readFileSync(remoteMirrorPath, 'utf8');
        assert.equal(mirrorContent.includes('字幕分支第一条需求'), true);
        assert.equal(mirrorContent.includes('负责人针对字幕分支的补充说明'), true);
      } finally {
        if (spokeApp !== undefined) {
          await spokeApp.close();
        }
        if (hubApp !== undefined) {
          await hubApp.close();
        }
        testTmp.removeTestTempDir(spokeDir);
        testTmp.removeTestTempDir(hubDir);
      }
    },
  );

  void test.it('3. BotSelectionHelpers：Spoke 导入后立即切远程 Bot，冷启动无本地模型自动切远程 Bot', () => {
    const unconfiguredLocal: webTypes.BotProfile = {
      id: 'default',
      name: '默认助手',
      model: 'mock/echo',
      workspace: 'default',
    };
    const configuredLocal: webTypes.BotProfile = {
      id: 'local_pro',
      name: '本地助手',
      model: 'deepseek/deepseek-chat',
      workspace: 'default',
    };
    const remoteBot: webTypes.BotProfile = {
      id: 'remote_friend_assistant',
      name: '远程协作助手',
      model: 'remote/friend_alpha',
      workspace: 'remote',
      isRemotePeer: true,
      remoteStatus: {
        connected: true,
        authenticated: true,
        nodeId: 'friend_alpha',
        hubUrl: 'https://hub.example.com',
      },
    };

    assert.equal(botSelectionHelpers.isUnconfiguredLocalDefaultBot(unconfiguredLocal), true);
    assert.equal(botSelectionHelpers.isUnconfiguredLocalDefaultBot({ ...unconfiguredLocal, model: '' }), true);
    assert.equal(botSelectionHelpers.isUnconfiguredLocalDefaultBot(configuredLocal), false);
    assert.equal(botSelectionHelpers.isUnconfiguredLocalDefaultBot(remoteBot), false);

    //M 初始冷启动：缓存选中 default（未配置）且存在远程 Bot → 自动切到 remote_friend_assistant。
    assert.equal(
      botSelectionHelpers.resolvePreferredBotId({
        currentBotId: 'default',
        bots: [unconfiguredLocal, remoteBot],
      }),
      'remote_friend_assistant',
    );
    //M 初始冷启动：缓存为空且首项未配置、存在远程 Bot → 自动切到 remote_friend_assistant。
    assert.equal(
      botSelectionHelpers.resolvePreferredBotId({
        currentBotId: '',
        bots: [unconfiguredLocal, remoteBot],
      }),
      'remote_friend_assistant',
    );
    //M 已配置真实本地模型的机器人不被覆盖。
    assert.equal(
      botSelectionHelpers.resolvePreferredBotId({
        currentBotId: 'local_pro',
        bots: [configuredLocal, remoteBot],
      }),
      'local_pro',
    );
    //M 用户显式手动切回本地默认 Bot 后（allowAutoSwitchToRemote: false）不再被自动切走。
    assert.equal(
      botSelectionHelpers.resolvePreferredBotId({
        currentBotId: 'default',
        bots: [unconfiguredLocal, remoteBot],
        allowAutoSwitchToRemote: false,
      }),
      'default',
    );

    //M 导入回调解析：支持 botId、status.remoteBotId、targetBotId 与新增 diff。
    const pickedExplicit = botSelectionHelpers.pickImportedRemoteBot({
      bots: [unconfiguredLocal, remoteBot],
      beforeIds: new Set(['default']),
      importedResult: {
        ok: true,
        nodeId: 'friend_alpha',
        hubUrl: 'https://hub.example.com',
        botId: 'remote_friend_assistant',
        allowedTools: ['list_dir'],
        configPath: 'config.yaml',
      },
    });
    assert.equal(pickedExplicit?.id, 'remote_friend_assistant');

    const pickedByTarget = botSelectionHelpers.pickImportedRemoteBot({
      bots: [unconfiguredLocal, remoteBot],
      beforeIds: new Set(['default', 'remote_friend_assistant']),
      importedResult: {
        ok: true,
        nodeId: 'friend_alpha',
        hubUrl: 'https://hub.example.com',
        targetBotId: 'friend_assistant',
        allowedTools: ['list_dir'],
        configPath: 'config.yaml',
      },
    });
    assert.equal(pickedByTarget?.id, 'remote_friend_assistant');
  });

  void test.it(
    '4. 统一 channels/{web,remote}/ 每日 Markdown 日志（含附件引用、SEC-02 脱敏、SEC-03 路径防穿越与端到端 HTTP/Relay）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08064-channels-log-');
      try {
        const fixedTs = Date.now();
        const localDate = formatLocalDate(fixedTs);

        //M 4a. WebChatLogger 单元：写 channels/web/chats/<safeBotId>/<YYYY-MM-DD>.md + 图片引用 + 脱敏 + 防穿越。
        const writtenPath = webChatLoggerMod.appendWebChatLog({
          dataDir: tmpDir,
          channel: 'http',
          botId: '../../studio_bot',
          sessionId: 'ses_unit_01',
          role: 'user',
          senderName: 'web-ui',
          text: '看下这张截图，别泄露 sk-secret1234567890abcd',
          attachments: [{ kind: 'image', name: 'shot.png', localPath: '/data/channels/web/files/shot.png' }],
          timestampMs: fixedTs,
        });
        assert.notEqual(writtenPath, undefined);
        const expectedWebFile = path.join(tmpDir, 'channels', 'web', 'chats', 'studio_bot', `${localDate}.md`);
        assert.equal(fs.realpathSync(writtenPath!), fs.realpathSync(expectedWebFile));
        const webMd = fs.readFileSync(expectedWebFile, 'utf8');
        assert.equal(webMd.includes('看下这张截图'), true);
        assert.equal(webMd.includes('sk-secret1234567890abcd'), false);
        assert.equal(webMd.includes('[图片] @/data/channels/web/files/shot.png'), true);

        //M 非 http 渠道跳过写入。
        const skippedFeishu = webChatLoggerMod.appendWebChatLog({
          dataDir: tmpDir,
          channel: 'feishu',
          botId: 'studio_bot',
          role: 'user',
          text: '飞书渠道不应进入 web 日志',
          timestampMs: fixedTs,
        });
        assert.equal(skippedFeishu, undefined);

        //M 4b. ContextScaffold 单元：同时写 peers/<nodeId>/chat-*.md 与 channels/remote/<nodeId>/chats/*.md。
        const peerNodeDir = path.join(tmpDir, 'peers', 'friend_beta');
        const primaryPeerFile = scaffoldMod.appendDailyChatMarkdown({
          baseDir: peerNodeDir,
          senderLabel: 'Friend (Beta)',
          text: '请同步日志 sk-peer998877665544',
          timestamp: fixedTs,
        });
        const utcDate = new Date(fixedTs).toISOString().slice(0, 10);
        assert.equal(primaryPeerFile, path.join(peerNodeDir, `chat-${utcDate}.md`));
        const mirroredRemoteFile = path.join(tmpDir, 'channels', 'remote', 'friend_beta', 'chats', `${utcDate}.md`);
        assert.equal(fs.existsSync(primaryPeerFile), true);
        assert.equal(fs.existsSync(mirroredRemoteFile), true);
        const mirroredContent = fs.readFileSync(mirroredRemoteFile, 'utf8');
        assert.equal(mirroredContent.includes('Friend (Beta)'), true);
        assert.equal(mirroredContent.includes('sk-peer998877665544'), false);

        //M 4c. 端到端 web-api：POST /api/message/async + Relay 回信自动落盘至 channels/web/chats/studio_bot/<YYYY-MM-DD>.md。
        const appDataDir = path.join(tmpDir, 'web_app_data');
        const workerToken = 'wa-worker-token-v08064-9301';
        let app: mainMod.JimuApp | undefined;
        try {
          app = await mainMod.createApp({
            dataDir: appDataDir,
            configYaml: buildWebLogYaml(workerToken),
            startHttp: true,
            port: 0,
          });
          const baseUrl = `http://127.0.0.1:${String(app.server!.getPort())}`;
          const regRes = await fetch(`${baseUrl}/api/relay/register`, {
            method: 'POST',
            headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ workerId: 'WorkerAlpha', displayName: '协同助手' }),
          });
          assert.equal(regRes.status, 200);

          const asyncRes = await fetch(`${baseUrl}/api/message/async`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              bot: 'studio_bot',
              text: '桌面端统一日志测试提问',
              from: 'web-ui',
            }),
          });
          assert.equal(asyncRes.status, 202);

          let relayMsgId = 0;
          await waitUntil(
            async () => {
              const inbox = await fetch(`${baseUrl}/api/relay/inbox?workerId=WorkerAlpha&state=pending`, {
                headers: { authorization: `Bearer ${workerToken}` },
              });
              if (inbox.status !== 200) return false;

              const body = (await inbox.json()) as { items: Array<{ id: number; text: string }> };
              const hit = body.items.find((it) => it.text.includes('桌面端统一日志测试提问'));
              if (hit !== undefined) {
                relayMsgId = hit.id;
                return true;
              }
              return false;
            },
            5_000,
            'WorkerAlpha 应收到桌面端提问',
          );

          const repRes = await fetch(`${baseUrl}/api/relay/reply`, {
            method: 'POST',
            headers: { authorization: `Bearer ${workerToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ id: relayMsgId, workerId: 'WorkerAlpha', text: '桌面端统一日志协同回复' }),
          });
          assert.equal(repRes.status, 200);

          const todayFile = path.join(
            appDataDir,
            'channels',
            'web',
            'chats',
            'studio_bot',
            `${formatLocalDate(Date.now())}.md`,
          );
          await waitUntil(
            () => {
              if (!fs.existsSync(todayFile)) return false;

              const text = fs.readFileSync(todayFile, 'utf8');
              return text.includes('桌面端统一日志测试提问') && text.includes('桌面端统一日志协同回复');
            },
            5_000,
            'channels/web/chats/studio_bot/<YYYY-MM-DD>.md 应同时记录用户提问与协同回复',
          );
        } finally {
          if (app !== undefined) {
            await app.close();
          }
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it('5. Rust 桌面壳子崩溃日志模块与 lib.rs panic hook 注册静态契约校验', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const crashLogPath = path.join(repoRoot, 'apps', 'shell', 'src-tauri', 'src', 'crash_log.rs');
    const libRsPath = path.join(repoRoot, 'apps', 'shell', 'src-tauri', 'src', 'lib.rs');

    assert.equal(fs.existsSync(crashLogPath), true, 'crash_log.rs 必须存在');
    const crashSrc = fs.readFileSync(crashLogPath, 'utf8');
    const crashLines = crashSrc.split('\n').length;
    assert.equal(crashLines <= 120, true, `crash_log.rs 应 ≤ 120 行，当前 ${String(crashLines)} 行`);
    assert.equal(crashSrc.includes('pub fn install_panic_hook(log_dir: PathBuf)'), true);
    assert.equal(crashSrc.includes('panic::take_hook()'), true);
    assert.equal(crashSrc.includes('panic::set_hook('), true);
    assert.equal(crashSrc.includes('Backtrace::force_capture()'), true);
    assert.equal(crashSrc.includes('shell-crash.log'), true);
    //G hook 内部非注释代码严禁 .unwrap() / .expect() 防止二次 panic。
    const nonTestCode = (crashSrc.split('#[cfg(test)]')[0] ?? crashSrc)
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
    assert.equal(nonTestCode.includes('.unwrap('), false);
    assert.equal(nonTestCode.includes('.expect('), false);

    const libSrc = fs.readFileSync(libRsPath, 'utf8');
    assert.equal(libSrc.includes('pub mod crash_log;'), true);
    assert.equal(libSrc.includes('crash_log::install_panic_hook('), true);
  });
});
