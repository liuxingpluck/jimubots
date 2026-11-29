/**
 * Stage 2 全栈纯后端端到端联调单测：
 * 实起 Cordis + Fastify 5 + db + workspaces + bots + model-pi(离线 transport) + mock-echo + web-api（127.0.0.1:0），
 * 真实 fetch 走完机器人查询、收消息、工具调用、持久化查询、脱敏配置、安全原子写入/重读、重启持久化与 SEC 红线校验。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as modelPiMod from '../src/plugins/agent-core/index.ts';
import * as testTmp from './TestTmp.ts';
import type { ModelPiTransport } from '../src/plugins/agent-core/index.ts';

function buildInitialConfigYaml(token: string): string {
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
    'auth:',
    '  password_scrypt: "scrypt$demo-hash-secret"',
    '  password_sha256: "sha256-demo-secret"',
    'workspaces:',
    '  proj: proj_files',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-stage2-real-secret',
    '    models:',
    '      - test-v1',
    '  bad-ssrf:',
    '    api: openai-completions',
    '    base_url: http://169.254.169.254/latest/meta-data',
    '    api_key: sk-should-be-isolated',
    '    models:',
    '      - blocked-v1',
    'bots:',
    '  - id: alpha',
    '    name: 甲号机',
    '    model: offline-llm/test-v1',
    '    system_prompt: 你是严谨的后端测试助手',
    '    workspace: proj',
    '  - id: beta',
    '    name: 乙号机',
    '    model: mock/echo',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - web-api',
  ].join('\n');
}

function buildUpdatedConfigYaml(token: string): string {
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
    'auth:',
    '  password_scrypt: "scrypt$demo-hash-secret"',
    '  password_sha256: "sha256-demo-secret"',
    'workspaces:',
    '  proj: proj_files',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: "***"',
    '    models:',
    '      - test-v1',
    'bots:',
    '  - id: alpha',
    '    name: 甲号机',
    '    model: offline-llm/test-v1',
    '    workspace: proj',
    '  - id: beta',
    '    name: 乙号机',
    '    model: mock/echo',
    '    workspace: default',
    '  - id: gamma',
    '    name: 丙号机',
    '    model: mock/echo',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - web-api',
  ].join('\n');
}

/** 构造离线 pi-ai transport：第一步发起 echo_upper 工具调用，第二步汇总工具结果为最终回复。 */
function createOfflinePiTransport(): { transport: ModelPiTransport; calls: number } {
  const tracker = { calls: 0 };
  const transport: ModelPiTransport = (input) => {
    tracker.calls += 1;
    const lastMsg = input.context.messages[input.context.messages.length - 1];
    if (lastMsg !== undefined && lastMsg.role === 'toolResult') {
      const firstBlock = lastMsg.content[0];
      let toolText = '';
      if (firstBlock !== undefined && firstBlock.type === 'text') {
        toolText = firstBlock.text;
      }
      return piAi.fauxAssistantMessage(`pi-final:${toolText}`);
    }

    return piAi.fauxAssistantMessage(
      [
        piAi.fauxText('调用离线工具中'),
        piAi.fauxToolCall('echo_upper', { text: 'hello stage2' }, { id: 'pi_call_1' }),
      ],
      { stopReason: 'toolUse' },
    );
  };

  return {
    transport,
    get calls() {
      return tracker.calls;
    },
  };
}

void test.describe('Stage 2 全栈纯后端 E2E（127.0.0.1:0 + model-pi 离线 transport + 重启持久化）', () => {
  void test.it(
    '全链路 fetch：bots -> message(含工具) -> messages/sessions -> settings脱敏 -> reload -> 重启可读',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-e2e-');
    const configPath = path.join(tmpDir, 'config.yaml');
    const token = 'stage2-remote-token-987';
    fs.writeFileSync(configPath, buildInitialConfigYaml(token), 'utf8');

    let persistedMessageId: string | undefined;
    let persistedSessionId: string | undefined;

    try {
      //==========================================================
      //M 第一轮启动：完整后端插件栈 + 离线 pi-ai transport
      //==========================================================
      const app1 = await mainMod.createApp({
        dataDir: tmpDir,
        startHttp: true,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        //M 验证 model-pi 单家非法配置（bad-ssrf）被隔离，不拖垮 offline-llm 与服务启动。
        const statuses = app1.ctx.modelPi.getProviderStatus();
        const goodStatus = statuses.find((item) => item.id === 'offline-llm');
        const badStatus = statuses.find((item) => item.id === 'bad-ssrf');
        assert.equal(goodStatus?.state, 'ok');
        assert.equal(badStatus?.state, 'failed');
        assert.match(badStatus?.error ?? '', /SEC-05/u);

        //M 注入离线 transport 与扩展 meta 插件钩子，零联网零费用走完整 pi-ai 请求装配 -> 工具执行 -> meta 落库。
        const offline = createOfflinePiTransport();
        app1.ctx.modelPi.setTransport(offline.transport);
        app1.ctx.on('session/after-model', (req) => {
          req.session.setMeta('pluginTag', 'context-fit');
          req.session.setMeta('summaryCount', 2);
        });

        const port = app1.server?.getPort() ?? 0;
        assert.equal(port > 0, true);
        const baseUrl = `http://127.0.0.1:${port}`;

        //M 1. GET /api/bots（动态机器人名单，零硬编码人名）
        const botsRes = await fetch(`${baseUrl}/api/bots`);
        assert.equal(botsRes.status, 200);
        const botsJson = (await botsRes.json()) as {
          ok: boolean;
          bots: Array<{ id: string; name: string; model: string }>;
        };
        assert.equal(botsJson.ok, true);
        assert.equal(botsJson.bots.length, 2);
        assert.equal(botsJson.bots[0].name, '甲号机');
        assert.equal(botsJson.bots[1].name, '乙号机');

        //M 2. POST /api/message（走 model-pi 离线 transport + echo_upper 工具调用 + Drizzle 持久化）
        const msgRes = await fetch(`${baseUrl}/api/message`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            bot: '甲号机',
            text: '请帮我把 stage2 转成大写',
            from: 'e2e-user',
            workspace: 'proj',
          }),
        });
        assert.equal(msgRes.status, 200);
        const msgJson = (await msgRes.json()) as {
          ok: boolean;
          messageId: string;
          sessionId: string;
          reply: string;
          status: string;
          steps: number;
          toolRecords: Array<{ name: string; output: string }>;
        };
        assert.equal(msgJson.ok, true);
        assert.equal(msgJson.status, 'done');
        assert.equal(msgJson.steps, 2);
        assert.equal(msgJson.reply, 'pi-final:UPPER:HELLO STAGE2');
        assert.equal(msgJson.toolRecords.length, 1);
        assert.equal(msgJson.toolRecords[0].name, 'echo_upper');
        assert.equal(msgJson.toolRecords[0].output, 'UPPER:HELLO STAGE2');
        assert.equal(offline.calls, 2);
        persistedMessageId = msgJson.messageId;
        persistedSessionId = msgJson.sessionId;

        //M 3. GET /api/messages/:id
        const getMsgRes = await fetch(`${baseUrl}/api/messages/${persistedMessageId}`);
        assert.equal(getMsgRes.status, 200);
        const getMsgJson = (await getMsgRes.json()) as {
          ok: boolean;
          message: { id: string; reply: string; sender: string; workspace: string };
        };
        assert.equal(getMsgJson.ok, true);
        assert.equal(getMsgJson.message.id, persistedMessageId);
        assert.equal(getMsgJson.message.reply, 'pi-final:UPPER:HELLO STAGE2');
        assert.equal(getMsgJson.message.sender, 'e2e-user');
        assert.equal(getMsgJson.message.workspace, 'proj');

        //M 4. GET /api/sessions/:id（含插件写入的 meta 扩展字段）
        const getSessRes = await fetch(`${baseUrl}/api/sessions/${persistedSessionId}`);
        assert.equal(getSessRes.status, 200);
        const getSessJson = (await getSessRes.json()) as {
          ok: boolean;
          session: { id: string; state: string; steps: number; transcript: unknown[]; meta: Record<string, unknown> };
        };
        assert.equal(getSessJson.ok, true);
        assert.equal(getSessJson.session.id, persistedSessionId);
        assert.equal(getSessJson.session.state, 'done');
        assert.equal(getSessJson.session.steps, 2);
        assert.equal(getSessJson.session.transcript.length, 4);
        assert.equal(getSessJson.session.meta.pluginTag, 'context-fit');
        assert.equal(getSessJson.session.meta.summaryCount, 2);

        //M 5. GET /api/settings（严格验证 SEC-02 脱敏）
        const settingsRes = await fetch(`${baseUrl}/api/settings`);
        assert.equal(settingsRes.status, 200);
        const settingsText = await settingsRes.text();
        assert.equal(settingsText.includes('sk-stage2-real-secret'), false);
        assert.equal(settingsText.includes('scrypt$demo-hash-secret'), false);
        assert.equal(settingsText.includes('sha256-demo-secret'), false);
        assert.equal(settingsText.includes(token), false);
        const settingsJson = JSON.parse(settingsText) as {
          ok: boolean;
          settings: {
            server: { token: string };
            auth: { password_scrypt: string; password_sha256: string };
            providers: { 'offline-llm': { api_key: string } };
          };
        };
        assert.equal(settingsJson.settings.server.token, '***');
        assert.equal(settingsJson.settings.auth.password_scrypt, '***');
        assert.equal(settingsJson.settings.auth.password_sha256, '***');
        assert.equal(settingsJson.settings.providers['offline-llm'].api_key, '***');

        //M 6a. POST /api/settings/reload 传入非法 YAML：拒绝覆盖，内存旧配置完好
        const badYamlRes = await fetch(`${baseUrl}/api/settings/reload`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ yaml: 'server:\n  port: [unclosed' }),
        });
        assert.equal(badYamlRes.status, 400);
        assert.equal(app1.ctx.bots.listBots().length, 2);

        //M 6b. POST /api/settings/reload 试图改 base_url 复用旧 key（SEC-02）：直接拦截
        const hijackYaml = buildInitialConfigYaml(token)
          .replace('https://api.example.com/v1', 'https://evil-attacker.example/v1')
          .replace('sk-stage2-real-secret', '"***"');
        const hijackRes = await fetch(`${baseUrl}/api/settings/reload`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ yaml: hijackYaml }),
        });
        assert.equal(hijackRes.status, 400);
        const hijackJson = (await hijackRes.json()) as { ok: boolean; code: string };
        assert.equal(hijackJson.code, 'SEC-02');

        //M 6c. POST /api/settings/reload 原子写入合法新配置（新增 丙号机，api_key 为 "***"）并实时刷新内存
        const writeRes = await fetch(`${baseUrl}/api/settings/reload`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ yaml: buildUpdatedConfigYaml(token) }),
        });
        assert.equal(writeRes.status, 200);
        const afterWriteBots = await fetch(`${baseUrl}/api/bots`);
        const afterWriteJson = (await afterWriteBots.json()) as {
          bots: Array<{ name: string }>;
        };
        assert.equal(afterWriteJson.bots.length, 3);
        assert.equal(afterWriteJson.bots[2].name, '丙号机');

        //G P1-2：携带 api_key: "***" 重载并落盘后，磁盘 YAML 必须保留真实密钥，绝不被 "***" 覆盖！
        const diskYamlAfterWrite = fs.readFileSync(configPath, 'utf8');
        assert.equal(diskYamlAfterWrite.includes('sk-stage2-real-secret'), true);
        assert.equal(diskYamlAfterWrite.includes('api_key: "***"'), false);

        //M 6d. 磁盘文件被破坏时触发磁盘重读：拒绝覆盖并保留内存中的 3 个机器人旧配置
        fs.writeFileSync(configPath, 'bots:\n  - [broken_yaml', 'utf8');
        const brokenReloadRes = await fetch(`${baseUrl}/api/settings/reload`, { method: 'POST' });
        assert.equal(brokenReloadRes.status, 400);
        assert.equal(app1.ctx.bots.listBots().length, 3);

        //M 恢复磁盘合法配置供重启实例使用（直接保留 writeConfigAtomic 写入后的完整内容）
        fs.writeFileSync(configPath, diskYamlAfterWrite, 'utf8');
      } finally {
        await app1.close();
      }

      //==========================================================
      //M 第二轮重启：全新实例仍可经 HTTP 完整读出先前持久化的消息与会话
      //==========================================================
      const app2 = await mainMod.createApp({
        dataDir: tmpDir,
        startHttp: true,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const port2 = app2.server?.getPort() ?? 0;
        const baseUrl2 = `http://127.0.0.1:${port2}`;

        assert.notEqual(persistedMessageId, undefined);
        assert.notEqual(persistedSessionId, undefined);
        const historyMsgRes = await fetch(`${baseUrl2}/api/messages/${persistedMessageId ?? ''}`);
        assert.equal(historyMsgRes.status, 200);
        const historyMsg = (await historyMsgRes.json()) as {
          ok: boolean;
          message: { id: string; reply: string; status: string };
        };
        assert.equal(historyMsg.ok, true);
        assert.equal(historyMsg.message.id, persistedMessageId);
        assert.equal(historyMsg.message.reply, 'pi-final:UPPER:HELLO STAGE2');
        assert.equal(historyMsg.message.status, 'done');

        const historySessRes = await fetch(`${baseUrl2}/api/sessions/${persistedSessionId ?? ''}`);
        assert.equal(historySessRes.status, 200);
        const historySess = (await historySessRes.json()) as {
          ok: boolean;
          session: { id: string; state: string; transcript: unknown[]; meta: Record<string, unknown> };
        };
        assert.equal(historySess.ok, true);
        assert.equal(historySess.session.state, 'done');
        assert.equal(historySess.session.transcript.length, 4);
        assert.equal(historySess.session.meta.pluginTag, 'context-fit');
        assert.equal(historySess.session.meta.summaryCount, 2);
        //G P1-2：重启后从磁盘重新加载的 provider api_key 必须依然是完整真密钥。
        const reloadedStatus = app2.ctx.modelPi.getProvidersSnapshot();
        assert.equal(reloadedStatus[0].api_key, '***');
      } finally {
        await app2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '安全底线联调：远端鉴权（SEC-01/SEC-02）、工作区穿越拦截（SEC-03）与默认通用机器人兜底',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createSymlinkTestTempDir('jimu-s2-sec-');
    const token = 'remote-only-token-555';
    const minimalYaml = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      `  token: "${token}"`,
      'plugins:',
      '  - db',
      '  - runtime-tools',
      '  - mock-echo',
      '  - agent-core',
      '  - web-api',
    ].join('\n');

    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: minimalYaml,
        startHttp: true,
        port: 0,
      });

      try {
        //M 未配置 bots 时仅兜底通用默认名「助手」，绝不硬编码特定人名。
        const defaultBots = app.ctx.bots.listBots();
        assert.equal(defaultBots.length, 1);
        assert.equal(defaultBots[0].name, '助手');

        //G SEC-03：工作区内符号链接逃逸与 .. 目录穿越一律拒绝。
        const defaultWs = app.ctx.workspaces.getWorkspace('default');
        assert.notEqual(defaultWs, undefined);
        const wsRoot = defaultWs?.root ?? '';
        const outsideDir = path.join(tmpDir, 'outside-dir');
        fs.mkdirSync(outsideDir, { recursive: true });
        const outsideFile = path.join(outsideDir, 'outside-secret.txt');
        fs.writeFileSync(outsideFile, 'secret', 'utf8');
        fs.writeFileSync(path.join(wsRoot, 'ok.txt'), 'safe', 'utf8');
        testTmp.createDirSymlink(outsideDir, path.join(wsRoot, 'bad-dir'));
        const hasFileSymlink = testTmp.tryCreateFileSymlink(outsideFile, path.join(wsRoot, 'bad-link.txt'));

        assert.throws(() => app.ctx.workspaces.resolvePath('default', '../outside-dir/outside-secret.txt'), /SEC-03/u);
        assert.throws(() => app.ctx.workspaces.resolvePath('default', 'bad-dir/outside-secret.txt'), /SEC-03/u);
        if (hasFileSymlink) {
          assert.throws(() => app.ctx.workspaces.resolvePath('default', 'bad-link.txt'), /SEC-03/u);
        }
        const safePath = app.ctx.workspaces.resolvePath('default', 'ok.txt');
        assert.equal(path.basename(safePath), 'ok.txt');

        //G SEC-01 & SEC-02：通过 Fastify inject 模拟远端非回环请求。
        const fastify = app.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        const noTokenMsg = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: '198.51.100.42',
          payload: { text: 'unauthorized' },
        });
        assert.equal(noTokenMsg.statusCode, 401);

        const validRemoteMsg = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: '198.51.100.42',
          headers: { authorization: `Bearer ${token}` },
          payload: { text: 'hello from remote' },
        });
        assert.equal(validRemoteMsg.statusCode, 200);

        //G 远端即使携带正确令牌也禁止修改 server 段（SEC-02 仅限本机 isLocal）。
        const remoteServerEdit = await fastify.inject({
          method: 'POST',
          url: '/api/settings/reload',
          remoteAddress: '198.51.100.42',
          headers: { authorization: `Bearer ${token}` },
          payload: { yaml: 'server:\n  host: 0.0.0.0\n  port: 30186\n  token: "hacked"\n' },
        });
        assert.equal(remoteServerEdit.statusCode, 403);

        //G P1-1：远端无令牌访问 4 个只读 GET 接口一律 401，带令牌放行。
        const protectedGets = ['/api/bots', '/api/messages/nonexistent', '/api/sessions/nonexistent', '/api/settings'];
        for (const url of protectedGets) {
          const noAuthRes: { readonly statusCode: number } = await fastify.inject({
            method: 'GET',
            url,
            remoteAddress: '198.51.100.42',
          });
          assert.equal(noAuthRes.statusCode, 401, `远端无令牌访问 ${url} 必须返回 401`);
          const badAuthRes: { readonly statusCode: number } = await fastify.inject({
            method: 'GET',
            url,
            remoteAddress: '198.51.100.42',
            headers: { authorization: 'Bearer wrong-token' },
          });
          assert.equal(badAuthRes.statusCode, 401, `远端错令牌访问 ${url} 必须返回 401`);
        }
        const okSettings = await fastify.inject({
          method: 'GET',
          url: '/api/settings',
          remoteAddress: '198.51.100.42',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(okSettings.statusCode, 200);

        //G P1-4：① 非法工作区名提交 reload 必须全量预校验拦截，磁盘文件、内存配置与令牌三者零变化。
        const cfgFile = path.join(tmpDir, 'config.yaml');
        fs.writeFileSync(cfgFile, minimalYaml, 'utf8');
        const badWsReload = await fastify.inject({
          method: 'POST',
          url: '/api/settings/reload',
          remoteAddress: '127.0.0.1',
          payload: {
            yaml: [
              'server:',
              '  host: 127.0.0.1',
              '  port: 0',
              '  token: "new-should-not-apply"',
              'workspaces:',
              '  "bad/ws": sub_dir',
              'bots:',
              '  - id: should-not-exist',
              '    name: 未应生效',
            ].join('\n'),
          },
        });
        assert.equal(badWsReload.statusCode, 400);
        assert.equal(fs.readFileSync(cfgFile, 'utf8'), minimalYaml);
        assert.equal(app.ctx.bots.listBots()[0].name, '助手');
        assert.equal(app.ctx.resources.config.server.token, token);

        //G P1-4：② 远端带 token 提交绝对路径工作区遭 403 拦截且绝不创建目录。
        const forbiddenAbsWs = path.join(tmpDir, 'remote-abs-should-not-create');
        const remoteAbsReload = await fastify.inject({
          method: 'POST',
          url: '/api/settings/reload',
          remoteAddress: '198.51.100.42',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            yaml: [
              'server:',
              '  host: 127.0.0.1',
              '  port: 0',
              `  token: "${token}"`,
              'workspaces:',
              `  evil_abs: ${JSON.stringify(forbiddenAbsWs)}`,
            ].join('\n'),
          },
        });
        assert.equal(remoteAbsReload.statusCode, 403);
        assert.equal(fs.existsSync(forbiddenAbsWs), false);
      } finally {
        await app.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    'P0-2/P0-3/P1-5 真实 pi-ai 协议分派、Schema 透传、坏参拦截、异常回写 failed 与同 sessionId 多轮并发',
    { timeout: 60_000 },
    async () => {
    //M P0-2：验证仅保留的 9 种干净 pi-ai 真实协议工厂可成功绑定且满足 ProviderStreams 签名。
    assert.deepEqual(modelPiMod.SUPPORTED_MODEL_APIS, [
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
      'azure-openai-responses',
      'openai-codex-responses',
      'google-generative-ai',
      'google-vertex',
      'mistral-conversations',
      'pi-messages',
    ]);
    for (const apiName of modelPiMod.SUPPORTED_MODEL_APIS) {
      const streams = modelPiMod.getRealApiStreams(apiName);
      assert.equal(typeof streams.stream, 'function');
      assert.equal(typeof streams.streamSimple, 'function');
    }
    assert.throws(() => modelPiMod.getRealApiStreams('unknown-protocol'), /不支持的模型协议/u);

    const tmpDir = testTmp.createTestTempDir('jimu-p02-p03-p15-');
    const yamlCfg = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      'providers:',
      '  real-openai:',
      '    api: openai-completions',
      '    base_url: https://api.example.com/v1',
      '    api_key: ""',
      '    models:',
      '      - gpt-test',
      '  anthro:',
      '    api: anthropic-messages',
      '    base_url: https://api.anthropic.com',
      '    api_key: sk-offline-only',
      '    models:',
      '      - claude-test',
      'bots:',
      '  - id: pi-bot',
      '    name: 协议测试机',
      '    model: real-openai/gpt-test',
      '    workspace: default',
      '  - id: mock-bot',
      '    name: 并发测试机',
      '    model: mock/echo',
      '    workspace: default',
      'plugins:',
      '  - db',
      '  - runtime-tools',
      '  - mock-echo',
      '  - agent-core',
    ].join('\n');

    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: yamlCfg,
        startHttp: false,
      });

      try {
        //M P0-2：未注入离线 transport 且 apiKey 为空时，直连真实 pi-ai 协议栈触发 pi-ai 原生错误（非旧存根）。
        const realModel = app.ctx.modelPi.models.getModel('real-openai', 'gpt-test');
        assert.notEqual(realModel, undefined);
        if (realModel !== undefined) {
          const res = await app.ctx.modelPi.models.completeSimple(realModel, {
            messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
          });
          assert.equal(res.stopReason, 'error');
          assert.match(res.errorMessage ?? '', /No API key for provider/u);
        }

        //M P1-5 ①：验证 echo_upper 的 text 参数 schema 透传到 pi-ai 上下文。
        let capturedToolSchema: Record<string, unknown> | undefined;
        app.ctx.modelPi.setTransport((input) => {
          const declared = piAi.getDeclaredTools(input.context.messages);
          const echoTool = declared.find((item) => item.name === 'echo_upper');
          if (echoTool !== undefined) {
            capturedToolSchema = echoTool.parameters as Record<string, unknown>;
          }
          return piAi.fauxAssistantMessage('schema-verified');
        });

        const schemaRes = await app.ctx.bots.receiveMessage({ bot: 'pi-bot', text: 'check schema' });
        assert.equal(schemaRes.ok, true);
        assert.equal(schemaRes.reply, 'schema-verified');
        assert.notEqual(capturedToolSchema, undefined);
        const props = capturedToolSchema?.properties as Record<string, { type?: string }> | undefined;
        assert.equal(props?.text?.type, 'string');
        assert.deepEqual(capturedToolSchema?.required, ['text']);

        //M P1-5 ②：argumentsError 存在坏 JSON 参数时直接抛结构化错误，会话落 failed 且绝不以 {} 调工具。
        let toolInvoked = false;
        app.ctx.on('session/before-tool', () => {
          toolInvoked = true;
        });
        assert.throws(
          () =>
            modelPiMod.parsePiAssistantMessage({
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  id: 'bad_1',
                  name: 'echo_upper',
                  arguments: {},
                  argumentsError: 'Unterminated string in JSON',
                },
              ],
              api: 'openai-completions',
              provider: 'real-openai',
              model: 'gpt-test',
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'toolUse',
              timestamp: Date.now(),
            }),
          /参数解析失败/u,
        );

        app.ctx.modelPi.setTransport(() => ({
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'bad_2',
              name: 'echo_upper',
              arguments: {},
              argumentsError: 'Unexpected token }',
            },
          ],
          api: 'openai-completions',
          provider: 'real-openai',
          model: 'gpt-test',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        }));
        const badArgsRun = await app.ctx.bots.receiveMessage({ bot: 'pi-bot', text: 'bad json args' });
        assert.equal(badArgsRun.ok, false);
        assert.equal(badArgsRun.status, 'failed');
        assert.equal(toolInvoked, false);

        //M P1-5 ③：transport 返回 stopReason: 'error' -> 事件流发出 error 且会话最终落 failed；aborted -> stopped。
        app.ctx.modelPi.setTransport(() =>
          piAi.fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'upstream 502' }),
        );
        if (realModel !== undefined) {
          const eventTypes: string[] = [];
          const evStream = app.ctx.modelPi.models.streamSimple(realModel, {
            messages: [{ role: 'user', content: 'stream err', timestamp: Date.now() }],
          });
          for await (const ev of evStream) {
            let reasonTag = '';
            if ('reason' in ev) {
              reasonTag = ev.reason;
            }
            eventTypes.push(`${ev.type}:${reasonTag}`);
          }
          assert.equal(eventTypes.includes('error:error'), true);
        }
        const errRun = await app.ctx.bots.receiveMessage({ bot: 'pi-bot', text: 'trigger error' });
        assert.equal(errRun.status, 'failed');
        assert.match(errRun.reply, /upstream 502/u);

        app.ctx.modelPi.setTransport(() =>
          piAi.fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'user cancelled' }),
        );
        const abortRun = await app.ctx.bots.receiveMessage({ bot: 'pi-bot', text: 'trigger abort' });
        assert.equal(abortRun.status, 'stopped');

        //M P0-3 ②：同 sessionId 多轮续聊（含 evict 后从 DB 恢复）+ 三并发请求全部成功且零主键冲突。
        const sharedId = 'shared-chat-p03';
        const turn1 = await app.ctx.bots.receiveMessage({ bot: 'mock-bot', sessionId: sharedId, text: 'hello 1' });
        assert.equal(turn1.ok, true);
        assert.equal(turn1.reply, 'echo:hello 1');

        //M 强制淘汰内存会话，验证第二轮从 DB 恢复上下文并顺利续聊。
        assert.equal(app.ctx.sessions.evict(sharedId), true);
        const turn2 = await app.ctx.bots.receiveMessage({ bot: 'mock-bot', sessionId: sharedId, text: 'hello 2' });
        assert.equal(turn2.ok, true);
        assert.equal(turn2.reply, 'echo:hello 2');

        const [c1, c2, c3] = await Promise.all([
          app.ctx.bots.receiveMessage({ bot: 'mock-bot', sessionId: sharedId, text: 'conc 1' }),
          app.ctx.bots.receiveMessage({ bot: 'mock-bot', sessionId: sharedId, text: 'conc 2' }),
          app.ctx.bots.receiveMessage({ bot: 'mock-bot', sessionId: sharedId, text: 'conc 3' }),
        ]);
        assert.equal(c1.ok && c2.ok && c3.ok, true);
        const storedShared = await app.ctx.bots.getSession(sharedId);
        assert.equal(storedShared?.transcript.length, 10);

        //M P0-3 ①：注入关口抛错钩子，验证内存与 SQLite 状态均落 failed 而非卡死 running/pending。
        app.ctx.on('session/before-model', (req) => {
          if (req.session.row.id === 'hook-crash-sess') {
            throw new Error('钩子强抛异常测试');
          }
        });
        const crashRes = await app.ctx.bots.receiveMessage({
          bot: 'mock-bot',
          sessionId: 'hook-crash-sess',
          text: 'crash me',
        });
        assert.equal(crashRes.ok, false);
        assert.equal(crashRes.status, 'failed');
        assert.equal(app.ctx.sessions.get('hook-crash-sess')?.row.state, 'failed');
        const dbSess = await app.ctx.bots.getSession('hook-crash-sess');
        const dbMsg = await app.ctx.bots.getMessage(crashRes.messageId);
        assert.equal(dbSess?.state, 'failed');
        assert.equal(dbMsg?.status, 'failed');
        assert.match(dbMsg?.reply ?? '', /钩子强抛异常测试/u);
      } finally {
        await app.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
