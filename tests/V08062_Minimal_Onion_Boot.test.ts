/**
 * v0.8.062 极简洋葱圈 5 插件最小启动回归验证（tests/V08062_Minimal_Onion_Boot.test.ts，#361）：
 * 1. 仅挂载 5 个极简核心插件（db、security-gate、runtime-tools、agent-core、web-api）+ 测试回声 mock-echo，
 *    完全省略 auth、trace、memory、ctlist、collab、feishu、peer-node、programs、playground；
 * 2. 验证 5 个核心插件全部达到 state === 'ok'，且被省略插件均未挂载；
 * 3. 验证 GET /api/health 返回 200 OK；
 * 4. 验证 POST /api/message 处理普通消息与 `@@literal` 前缀消息均经
 *    web-api -> agent-core -> sessions -> mock-echo 闭环返回 status === 'done' 且带完整回声回复；
 * 5. 验证未挂载 auth 时 GET /api/auth/me 干净返回 404（非 500）；
 * 6. 验证已彻底移除重型 `sessionQueue` 服务（`ctx.get('sessionQueue') === undefined`），极简洋葱圈经 `BotIngress` 闭环。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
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

        //M 4. 验证未挂载 auth 时 GET /api/auth/me 干净返回 404（绝非 500），且无 sessionQueue 服务。
        assert.equal(
          (jimuApp.ctx as unknown as { get: (k: string) => unknown }).get('sessionQueue'),
          undefined,
          '重型 sessionQueue 服务必须已彻底移除',
        );
        const authMeResponse = await fetch(`${baseUrl}/api/auth/me`);
        assert.equal(authMeResponse.status, 404, '未挂载 auth 插件时 GET /api/auth/me 必须返回 404');
      } finally {
        await jimuApp.close();
      }
    },
  );
});
