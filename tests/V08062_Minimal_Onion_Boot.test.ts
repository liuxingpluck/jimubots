/**
 * v0.8.062 极简洋葱圈 5 插件最小启动回归验证（tests/V08062_Minimal_Onion_Boot.test.ts，#361）：
 * 1. 仅挂载 5 个极简核心插件（db、security-gate、runtime-tools、agent-core、web-api）+ 测试回声 mock-echo，
 *    完全省略 auth、trace、memory、ctlist、collab、feishu、peer-node、programs、playground、jev-decision；
 * 2. 验证 5 个核心插件全部达到 state === 'ok'，且被省略插件均未挂载；
 * 3. 验证 GET /api/health 返回 200 OK；
 * 4. 验证 POST /api/message 处理普通消息与 `@@literal` 前缀消息均经
 *    web-api -> agent-core -> sessions -> mock-echo 闭环返回 status === 'done' 且带完整回声回复；
 * 5. 验证未挂载 auth 时 GET /api/auth/me 干净返回 404（非 500）；
 * 6. 验证无 collab/relay 时 SessionQueue 崩溃恢复不会将 `@@literal` 残留项误判为 uncertain_relay_dispatch。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as queueSchema from '../src/plugins/agent-core/SessionQueueSchema.ts';
import * as testTmp from './TestTmp.ts';

/** 极简洋葱圈 5 核心插件清单。 */
const MINIMAL_CORE_PLUGINS = [
  'db',
  'security-gate',
  'runtime-tools',
  'agent-core',
  'web-api',
] as const;

/** 最小启动测试加载的完整插件清单（5 核心 + 离线回声辅助插件）。 */
const MINIMAL_BOOT_PLUGINS = [...MINIMAL_CORE_PLUGINS, 'mock-echo'] as const;

/** 极简启动中被刻意省略的非核心/扩展插件清单。 */
const OMITTED_PLUGINS = [
  'auth',
  'trace',
  'memory',
  'ctlist',
  'collab',
  'feishu',
  'peer-node',
  'programs',
  'playground',
  'jev-decision',
] as const;

/** HTTP /api/health 响应体结构。 */
interface HealthResponseBody {
  readonly ok: boolean;
  readonly engine: string;
}

/** HTTP POST /api/message 响应体结构。 */
interface MessageResponseBody {
  readonly ok: boolean;
  readonly status: string;
  readonly reply: string;
  readonly sessionId: string;
  readonly messageId: string;
}

/**
 * 构造极简 5 插件 + mock-echo 启动配置 YAML（零外部依赖、零硬编码密钥）。
 * @returns 配置 YAML 字符串。
 */
function buildMinimalOnionConfigYaml(): string {
  const pluginLines = MINIMAL_BOOT_PLUGINS.map((pluginName) => `  - ${pluginName}`);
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
    '  - id: onion_bot',
    '    name: 洋葱圈极简助手',
    '    model: mock/echo',
    '    workspace: default',
    '    systemPrompt: 你是极简洋葱圈启动验证助手。',
    'plugins:',
    ...pluginLines,
  ].join('\n');
}

/**
 * 轻量异步轮询等待辅助（用于等待 SessionQueue 启动恢复收敛）。
 * @param waitInput 轮询标签、判定函数与可选超时毫秒数。
 */
async function waitUntilCondition(waitInput: {
  readonly label: string;
  readonly check: () => Promise<boolean>;
  readonly timeoutMs?: number;
}): Promise<void> {
  const deadlineMs = Date.now() + (waitInput.timeoutMs ?? 5000);
  while (Date.now() < deadlineMs) {
    const matched = await waitInput.check();
    if (matched) return;

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error(`等待超时：${waitInput.label}`);
}

void test.describe('极简洋葱圈 5 插件最小启动回归验证（v0.8.062 / #361）', () => {
  void test.it(
    '5 核心插件 + mock-echo 独立拉起：health 200、普通与 @@literal 消息闭环 done、/api/auth/me 404',
    { timeout: 30_000 },
    async () => {
      const dataDirPath = testTmp.createTestTempDir('jimu-v08062-onion-boot-');
      const configYaml = buildMinimalOnionConfigYaml();
      const jimuApp = await mainMod.createApp({
        dataDir: dataDirPath,
        configYaml,
        startHttp: true,
      });

      try {
        //M 1. 验证 5 个核心插件全部达到 state === 'ok'，且被省略插件均未挂载。
        const statusByPlugin = new Map(
          jimuApp.ctx.resources.pluginStatus.map((statusEntry) => [statusEntry.name, statusEntry]),
        );
        for (const corePluginName of MINIMAL_CORE_PLUGINS) {
          const coreStatus = statusByPlugin.get(corePluginName);
          assert.ok(coreStatus !== undefined, `核心插件未出现在 pluginStatus：${corePluginName}`);
          assert.equal(coreStatus.state, 'ok', `核心插件挂载状态异常：${corePluginName} (${coreStatus.error})`);
        }
        const mockEchoStatus = statusByPlugin.get('mock-echo');
        assert.equal(mockEchoStatus?.state, 'ok', '测试回声插件 mock-echo 必须挂载为 ok');

        for (const omittedPluginName of OMITTED_PLUGINS) {
          assert.equal(
            statusByPlugin.has(omittedPluginName),
            false,
            `极简启动不应挂载被省略插件：${omittedPluginName}`,
          );
        }
        assert.equal(jimuApp.ctx.get('relay'), undefined, '未挂载 collab 时 ctx.get("relay") 必须为 undefined');
        assert.equal(jimuApp.ctx.get('auth'), undefined, '未挂载 auth 时 ctx.get("auth") 必须为 undefined');

        const httpPort = jimuApp.server?.getPort();
        assert.ok(httpPort !== undefined && httpPort > 0, 'Fastify HTTP 服务必须成功绑定有效端口');
        const baseUrl = `http://127.0.0.1:${httpPort}`;

        //M 2. 验证 GET /api/health 返回 200 OK。
        const healthResponse = await fetch(`${baseUrl}/api/health`);
        assert.equal(healthResponse.status, 200, 'GET /api/health 必须返回 200');
        const healthPayload = (await healthResponse.json()) as HealthResponseBody;
        assert.equal(healthPayload.ok, true);
        assert.equal(healthPayload.engine, 'fastify');

        //M 3a. 验证 POST /api/message 发送普通基础消息端到端闭环返回 done 与回声回复。
        const basicMessageResponse = await fetch(`${baseUrl}/api/message`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            bot: 'onion_bot',
            text: 'hello minimal onion ring',
          }),
        });
        assert.equal(basicMessageResponse.status, 200, '普通消息 POST /api/message 必须返回 200');
        const basicMessageBody = (await basicMessageResponse.json()) as MessageResponseBody;
        assert.equal(basicMessageBody.ok, true);
        assert.equal(basicMessageBody.status, 'done');
        assert.equal(basicMessageBody.reply, 'echo:hello minimal onion ring');
        assert.ok(basicMessageBody.sessionId.length > 0);
        assert.ok(basicMessageBody.messageId.length > 0);

        //M 3b. 验证 POST /api/message 发送 @@literal 开头消息在无 relay 时按普通文本闭环返回 done。
        const literalAtResponse = await fetch(`${baseUrl}/api/message`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            bot: 'onion_bot',
            text: '@@literal should pass straight to mock-echo',
          }),
        });
        assert.equal(literalAtResponse.status, 200, '@@literal 消息 POST /api/message 必须返回 200');
        const literalAtBody = (await literalAtResponse.json()) as MessageResponseBody;
        assert.equal(literalAtBody.ok, true);
        assert.equal(literalAtBody.status, 'done');
        assert.equal(literalAtBody.reply, 'echo:@@literal should pass straight to mock-echo');

        //M 4. 验证未挂载 auth 时 GET /api/auth/me 干净返回 404（绝非 500）。
        const authMeResponse = await fetch(`${baseUrl}/api/auth/me`);
        assert.equal(authMeResponse.status, 404, '未挂载 auth 插件时 GET /api/auth/me 必须返回 404');
      } finally {
        await jimuApp.close();
      }
    },
  );

  void test.it(
    '无 collab/relay 极简重启崩溃恢复：processing 残留 @@literal 消息正常重放而非误判 uncertain_relay_dispatch',
    { timeout: 30_000 },
    async () => {
      const dataDirPath = testTmp.createTestTempDir('jimu-v08062-onion-recover-');
      const configYaml = buildMinimalOnionConfigYaml();
      const recoveryClaimKey = 'onion:recover:literal_at_01';
      const recoverySessionId = 'ses_onion_recover_literal_at';

      //M 阶段一：极简启动并注入一条模拟崩溃窗口的 processing 残留 @@literal 队列行（无 messages 行）。
      const seedApp = await mainMod.createApp({
        dataDir: dataDirPath,
        configYaml,
        startHttp: false,
      });
      try {
        const nowMs = Date.now();
        await seedApp.ctx.db.insert(queueSchema.sessionQueueTable, {
          id: 951,
          sessionId: recoverySessionId,
          claimKey: recoveryClaimKey,
          kind: 'user',
          status: 'processing',
          attempts: 1,
          messageId: 'msg_000000000951',
          payloadJson: JSON.stringify({
            text: '@@literal recover without relay',
            bot: 'onion_bot',
            workspace: 'default',
          }),
          originJson: JSON.stringify({ channel: 'http' }),
          outcomeJson: '{}',
          returnTo: '',
          observedAt: nowMs,
          createdAt: nowMs,
          updatedAt: nowMs,
        });
      } finally {
        await seedApp.close();
      }

      //M 阶段二：再次以极简 5 插件 + mock-echo 冷启动，验证 isRelayRoutable 返回 false 并重放至 done。
      const recoveredApp = await mainMod.createApp({
        dataDir: dataDirPath,
        configYaml,
        startHttp: false,
      });
      try {
        assert.equal(recoveredApp.ctx.get('relay'), undefined);
        await waitUntilCondition({
          label: '@@literal 崩溃残留项重放完成',
          check: async () => {
            const recoveredQueueItem = await recoveredApp.ctx.sessionQueue.findByClaim(recoveryClaimKey);
            return recoveredQueueItem?.status === 'done' || recoveredQueueItem?.status === 'dead';
          },
        });

        const settledQueueItem = await recoveredApp.ctx.sessionQueue.findByClaim(recoveryClaimKey);
        assert.equal(settledQueueItem?.status, 'done', '无 relay 时 @@literal 残留项必须重放为 done 而非 dead');
        assert.equal(settledQueueItem?.outcome?.deadReason, undefined);
        assert.equal(settledQueueItem?.outcome?.reply, 'echo:@@literal recover without relay');
      } finally {
        await recoveredApp.close();
      }
    },
  );
});
