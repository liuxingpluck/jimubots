/**
 * JimuBots v0.8.041 架构画布全链路升级与红军审计回归单元测试：
 * 1. `#debug` / `#DEBUG` / `#调试` / `#trace` 前后缀与中文紧邻识别，及代码块/行内代码/括号/Markdown 链接零误伤校验；
 * 2. 历次启动历史自动采集、跨重启持久化及残缺/损坏历史 JSON 文件安全容错；
 * 3. `GET /api/arch/snapshots` 四链路（boots / messages / patrols / streams）稳定 ID、巡检单份裁剪载荷与真实 SSE 帧计数；
 * 4. 严格递归密钥脱敏（PEM 私钥、URL 内嵌密码、裸 JWT、多前缀 Token、多 Cookie/Set-Cookie、转义 JSON、通用短/长 CLI flag）；
 * 5. `SEC-01` 严格 `requireBossAdmin` 权限拦截（匿名 401、guest/worker_relay/member 一律 403、仅 boss_admin 或无令牌本机 200）。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as botsMod from '../src/plugins/agent-core/Bots.ts';
import * as traceMod from '../src/plugins/trace/index.ts';
import * as testTmp from './TestTmp.ts';

/** 构造 v0.8.041 架构快照测试隔离配置 YAML（含可控密钥用于验证零泄露）。 */
function buildArchSnapshotConfigYaml(options?: {
  readonly token?: string;
  readonly workerToken?: string;
  readonly apiKey?: string;
}): string {
  const token = options?.token ?? '';
  const workerToken = options?.workerToken ?? '';
  const apiKey = options?.apiKey ?? 'sk-v08041-secret-api-key-999999';

  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${token}"`,
    `  worker_token: "${workerToken}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'providers:',
    '  mock-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    `    api_key: ${apiKey}`,
    '    models:',
    '      - v08041-model',
    'bots:',
    '  - id: partner',
    '    name: 架构测试助手',
    '    model: mock-llm/v08041-model',
    '    system_prompt: 你是精简可信的架构测试助手。',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - auth',
    '  - security-gate',
    '  - runtime-tools',
    '  - trace',
    '  - agent-core',
    '  - web-api',
  ].join('\n');
}

/** 安装确定性离线模型传输桩。 */
function installEchoTransport(jimu: mainMod.JimuApp): void {
  jimu.ctx.modelPi.setTransport(async (input) => {
    const lastMsg = input.context.messages[input.context.messages.length - 1];
    let lastText = '';
    if (lastMsg !== undefined && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
      lastText = lastMsg.content;
    }
    return piAi.fauxAssistantMessage(`echo:${lastText}`);
  });
}

void test.describe('v0.8.041 #debug / #DEBUG / #调试 前后缀全覆盖识别', () => {
  void test.it('支持前缀、后缀、大写、中文紧邻及标点相邻识别，并避免误伤 URL 锚点与英文长词', () => {
    const positiveCases: ReadonlyArray<{ readonly input: string; readonly expectedPrompt: string }> = [
      { input: '#debug 检查配置', expectedPrompt: '检查配置' },
      { input: '#DEBUG 检查配置', expectedPrompt: '检查配置' },
      { input: '#调试 检查配置', expectedPrompt: '检查配置' },
      { input: '#trace 检查配置', expectedPrompt: '检查配置' },
      { input: '检查配置 #debug', expectedPrompt: '检查配置' },
      { input: '检查配置 #DEBUG', expectedPrompt: '检查配置' },
      { input: '检查配置 #调试', expectedPrompt: '检查配置' },
      { input: '检查配置 #TRACE', expectedPrompt: '检查配置' },
      { input: '请帮我查一下状态#debug', expectedPrompt: '请帮我查一下状态' },
      { input: '请帮我查一下状态#DEBUG', expectedPrompt: '请帮我查一下状态' },
      { input: '请帮我查一下状态#调试', expectedPrompt: '请帮我查一下状态' },
      { input: '#debug帮我查一下状态', expectedPrompt: '帮我查一下状态' },
      { input: '#DEBUG', expectedPrompt: '#DEBUG' },
    ];

    for (const tc of positiveCases) {
      const parsed = botsMod.parseInlineTraceDebugTag(tc.input);
      assert.equal(parsed.enabled, true, `应当识别调试标签: ${tc.input}`);
      assert.equal(parsed.promptText, tc.expectedPrompt, `剥离后文本不匹配: ${tc.input}`);
    }

    const negativeCases = [
      '普通对话不包含任何标签',
      '打开 https://example.com/docs/page#debug 查看文档',
      '变量名 #debugger 不应误触发调试模式',
      '请看行内代码 `#debug` 和 `#调试` 的说明',
      '```ts\nconst flag = "#debug";\n// #调试\n```',
      '调用示例 foo(#debug) 不应误触发',
      '查看文档链接 [#debug](https://example.com/debug) 详情',
    ];
    for (const raw of negativeCases) {
      const parsed = botsMod.parseInlineTraceDebugTag(raw);
      assert.equal(parsed.enabled, false, `不应误触发调试标签: ${raw}`);
      assert.equal(parsed.promptText, raw);
    }

    //M 代码块内含 #debug 且外层也带 #debug 时：仅剥离外层标签，代码段原样保留（含缩进与内部 #debug）。
    const mixedCode = '```ts\nfunction demo() {\n  return "#debug";\n}\n```\n请审查这段代码 #debug';
    const mixedParsed = botsMod.parseInlineTraceDebugTag(mixedCode);
    assert.equal(mixedParsed.enabled, true);
    assert.equal(
      mixedParsed.promptText,
      '```ts\nfunction demo() {\n  return "#debug";\n}\n```\n请审查这段代码',
    );
  });
});

void test.describe('v0.8.041 递归密钥脱敏与 4 链路实时快照持久化验证', () => {
  void test.it('redactArchValue 与 redactCliArgv 堵死全部 7 类脱敏绕过漏洞', () => {
    const samplePem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAsuperSecretPrivateKeyBody1234567890',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const sampleJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.'
      + 'eyJzdWIiOiJib3NzLTAwMSIsInJvbGUiOiJib3NzX2FkbWluIn0.'
      + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    const dirty = {
      api_key: 'sk-live-secret-1111111111',
      apiKey: 'plain-apikey-2222',
      secret: 'top-secret-3333',
      app_secret: 'feishu-app-secret-4444',
      appSecret: 'feishu-appSecret-5555',
      token: 'main-token-6666',
      worker_token: 'worker-token-7777',
      password: 'my-password-8888',
      authorization: 'Bearer bearer-token-9999',
      cookie: 'session_id=cookie-secret-0000',
      nested: {
        note: 'Authorization: Bearer inline-jwt-abc123; key=sk-inline9876543210; cookie=sid=xyz999',
        pemText: `key=${samplePem}`,
        proxyUrls:
          'https://alice:proxyPass123@proxy.example.com:8443/v1 '
          + 'socks5h://bob:socksSecret456@127.0.0.1:1080 '
          + 'wss://carol:wsSecret789@ws.example.com/live',
        bareJwt: `raw_token_here ${sampleJwt} end`,
        prefixTokens:
          'github_pat_11ABCDEFGH_secret12345 gho_abcDEF1234567890 '
          + 'xoxp-1234567890-abcdef1234 glpat-abcDEF_1234567890',
        requestHeaders: 'Cookie: theme=dark; sid=multi_cookie_secret_999; lang=zh\r\nX-Trace: safe_hdr',
        responseHeaders: 'Set-Cookie: session=set_cookie_secret_888; Path=/; HttpOnly',
        escapedJson:
          '{\\"api_key\\":\\"escaped_secret_123\\",\\"encryptKey\\":\\"enc_key_456\\",'
          + '\\"privateKey\\":\\"priv_key_789\\",\\"accessToken\\":\\"acc_tok_111\\",'
          + '\\"refreshToken\\":\\"ref_tok_222\\",\\"clientSecret\\":\\"cli_sec_333\\",'
          + '\\"verificationToken\\":\\"ver_tok_444\\"}',
        safeField: 'hello-world',
      },
    };

    const cleaned = traceMod.redactArchValue(dirty);
    const serialized = JSON.stringify(cleaned);
    for (const leaked of [
      'sk-live-secret-1111111111',
      'plain-apikey-2222',
      'top-secret-3333',
      'feishu-app-secret-4444',
      'feishu-appSecret-5555',
      'main-token-6666',
      'worker-token-7777',
      'my-password-8888',
      'bearer-token-9999',
      'cookie-secret-0000',
      'inline-jwt-abc123',
      'sk-inline9876543210',
      'sid=xyz999',
      'superSecretPrivateKeyBody1234567890',
      'proxyPass123',
      'socksSecret456',
      'wsSecret789',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'github_pat_11ABCDEFGH_secret12345',
      'gho_abcDEF1234567890',
      'xoxp-1234567890-abcdef1234',
      'glpat-abcDEF_1234567890',
      'multi_cookie_secret_999',
      'set_cookie_secret_888',
      'escaped_secret_123',
      'enc_key_456',
      'priv_key_789',
      'acc_tok_111',
      'ref_tok_222',
      'cli_sec_333',
      'ver_tok_444',
    ]) {
      assert.equal(serialized.includes(leaked), false, `检测到敏感凭证泄露: ${leaked}`);
    }

    assert.equal(cleaned.api_key, '***REDACTED***');
    assert.equal(cleaned.apiKey, '***REDACTED***');
    assert.equal(cleaned.secret, '***REDACTED***');
    assert.equal(cleaned.app_secret, '***REDACTED***');
    assert.equal(cleaned.appSecret, '***REDACTED***');
    assert.equal(cleaned.token, '***REDACTED***');
    assert.equal(cleaned.worker_token, '***REDACTED***');
    assert.equal(cleaned.password, '***REDACTED***');
    assert.equal(cleaned.authorization, '***REDACTED***');
    assert.equal(cleaned.cookie, '***REDACTED***');
    assert.equal(cleaned.nested.safeField, 'hello-world');
    assert.equal(cleaned.nested.requestHeaders.includes('X-Trace: safe_hdr'), true);
    assert.equal(cleaned.nested.note.includes('***REDACTED***'), true);

    //M 验证 redactCliArgv 通用短/长敏感标志与 URL 代理参数脱敏。
    const safeArgv = traceMod.redactCliArgv([
      'serve',
      '--port',
      '30186',
      '-t',
      'short_tok_1',
      '-k',
      'short_key_2',
      '-p',
      'short_pass_3',
      '-t=inline_tok_4',
      '--auth-header=auth_val_5',
      '--custom-cookie',
      'cookie_val_6',
      '--proxy',
      'http://proxyu:proxyp@127.0.0.1:7890',
      '--proxy=socks5://su:sp@127.0.0.1:1080',
    ]);
    const argvJoined = safeArgv.join(' ');
    for (const secretArg of [
      'short_tok_1',
      'short_key_2',
      'short_pass_3',
      'inline_tok_4',
      'auth_val_5',
      'cookie_val_6',
      'proxyp',
      'sp@127.0.0.1',
    ]) {
      assert.equal(argvJoined.includes(secretArg), false, `CLI 参数存在泄露: ${secretArg}`);
    }
    assert.equal(safeArgv.includes('--port'), true);
    assert.equal(safeArgv.includes('30186'), true);
    assert.equal(argvJoined.includes('http://proxyu:***REDACTED***@127.0.0.1:7890'), true);
    assert.equal(argvJoined.includes('socks5://su:***REDACTED***@127.0.0.1:1080'), true);
  });

  void test.it('readPersistedHistoryFile 严格过滤残缺/损坏历史记录且绝不崩溃', () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08041-corrupt-');
    try {
      const brokenJsonPath = path.join(tmpDir, 'broken.json');
      fs.writeFileSync(brokenJsonPath, '{not-valid-json', 'utf8');
      assert.deepEqual(traceMod.readPersistedHistoryFile(brokenJsonPath), []);

      const mixedPath = path.join(tmpDir, 'mixed.json');
      const mixedRecords = [
        { id: 'missing-arrays', chainId: 'boot', label: 'bad1', summary: 'bad1', timestamp: 1 },
        {
          id: 'bad-hit-nodes',
          chainId: 'boot',
          label: 'bad2',
          summary: 'bad2',
          timestamp: 2,
          hitNodeIds: [123],
          hitEdgeIds: [],
          nodeValues: {},
        },
        {
          id: 'bad-node-fields',
          chainId: 'boot',
          label: 'bad3',
          summary: 'bad3',
          timestamp: 3,
          hitNodeIds: ['boot-cli-argv'],
          hitEdgeIds: [],
          nodeValues: { 'boot-cli-argv': { hit: true } },
        },
        {
          id: 'bad-chain',
          chainId: 'unknown_chain',
          label: 'bad4',
          summary: 'bad4',
          timestamp: 4,
          hitNodeIds: [],
          hitEdgeIds: [],
          nodeValues: {},
        },
        {
          id: 'valid-boot-1',
          chainId: 'boot',
          label: '启动 #1',
          summary: 'ok',
          timestamp: 1000,
          hitNodeIds: ['boot-cli-argv'],
          hitEdgeIds: ['edge-boot-1'],
          nodeValues: {
            'boot-cli-argv': {
              hit: true,
              fields: { api_key: 'sk-should-redact-on-read-999' },
            },
          },
        },
      ];
      fs.writeFileSync(mixedPath, JSON.stringify(mixedRecords), 'utf8');
      const loaded = traceMod.readPersistedHistoryFile(mixedPath);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.id, 'valid-boot-1');
      assert.equal(loaded[0]?.nodeValues['boot-cli-argv']?.fields.api_key, '***REDACTED***');
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '启动历史跨重启持久化 + 4 链路聚合 + #debug 消息回放 + SEC-01 鉴权（401 / 403 / 200）',
    { timeout: 35_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08041-arch-');
      const bossToken = 'v08041-boss-secret-token-abc';
      const workerToken = 'v08041-worker-secret-token-def';
      const providerApiKey = 'sk-v08041-provider-secret-xyz12345';

      //M 1. 首次启动：自动落盘启动快照 #1，即使无任何 #debug 消息也能优雅返回 boots 与 streams。
      const jimu1 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildArchSnapshotConfigYaml({
          token: bossToken,
          workerToken,
          apiKey: providerApiKey,
        }),
        startHttp: true,
        port: 0,
        argv: ['serve', '--port', '30186', '--token', bossToken],
      });

      try {
        const app1 = jimu1.server!.getFastify();
        const firstRes = await app1.inject({
          method: 'GET',
          url: '/api/arch/snapshots?limit=10',
        });
        assert.equal(firstRes.statusCode, 200);
        const firstBody = firstRes.json<traceMod.ArchSnapshotsPayload>();
        assert.equal(firstBody.ok, true);
        assert.equal(firstBody.boots.length, 1);
        assert.equal(firstBody.messages.length, 0);
        assert.equal(firstBody.streams.length >= 1, true);
        assert.equal(firstBody.boots[0]?.nodeValues['boot-runtime-config']?.hit, true);

        const firstSerialized = JSON.stringify(firstBody);
        assert.equal(firstSerialized.includes(bossToken), false);
        assert.equal(firstSerialized.includes(workerToken), false);
        assert.equal(firstSerialized.includes(providerApiKey), false);
      } finally {
        await jimu1.close();
      }

      //M 2. 第二次重启：应持久化累计保留 2 次启动历史，且验证 #debug 后缀录制、巡检事件与 SEC-01 鉴权。
      const jimu2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildArchSnapshotConfigYaml({
          token: bossToken,
          workerToken,
          apiKey: providerApiKey,
        }),
        startHttp: true,
        port: 0,
        argv: ['serve', '--host', '127.0.0.1'],
      });

      try {
        installEchoTransport(jimu2);
        const app2 = jimu2.server!.getFastify();

        //M 2a. 校验持久化启动历史文件已存在、包含 2 次启动且无明文密钥。
        const bootFilePath = path.join(tmpDir, 'data', 'arch_boot_history.json');
        assert.equal(fs.existsSync(bootFilePath), true);
        const bootFileRaw = fs.readFileSync(bootFilePath, 'utf8');
        assert.equal(bootFileRaw.includes(bossToken), false);
        assert.equal(bootFileRaw.includes(providerApiKey), false);

        //M 2b. 发送带 `#DEBUG` 后缀消息，触发单轮按需录制。
        const msgRes = await app2.inject({
          method: 'POST',
          url: '/api/message',
          payload: {
            bot: 'partner',
            sessionId: 'ses_v08041_debug_msg',
            text: '请验证全链路回放快照 #DEBUG',
          },
        });
        assert.equal(msgRes.statusCode, 200);

        //M 2c. 写入一条访客隔离会话轨迹，验证非管理员 member 无法在 snapshots 中看到 peer_ 会话。
        await jimu2.ctx.trace.recordEvent({
          sessionId: 'peer_v08041_isolated',
          eventName: 'session/before-model',
          kind: 'dispatch',
          source: 'test.v08041',
          facts: { model: 'mock-llm/v08041-model', api_key: 'sk-peer-secret-99999999' },
        });

        //M 2d. 触发一条带超大文本与密钥的巡检派单事件，验证单份裁剪载荷与零密钥泄露。
        (jimu2.ctx as unknown as { emit(name: string, payload: unknown): void }).emit('swarm/patrol-dispatched', {
          taskId: 'task_v08041_auto_1',
          outcome: 'done',
          childSessionId: 'ses_patrol_v08041',
          secret: 'patrol-secret-should-hide',
          hugeDump: 'X'.repeat(1500),
        });

        await jimu2.ctx.trace.flush();

        //M 2d-sse. 建立一次真实 SSE 流订阅已完成会话，验证 totalFramesSent 真实逐帧计数（非仅注销 +1）。
        const sseRes = await app2.inject({
          method: 'GET',
          url: '/api/sessions/ses_v08041_debug_msg/events?afterSeq=0',
        });
        assert.equal(sseRes.statusCode, 200);
        const sseStatsAfter = jimu2.ctx.webApi.getSseRuntimeStats();
        assert.equal(sseStatsAfter.totalFramesSent >= 3, true);

        //M 2e. 创建 guest 与 member 账号验证 SEC-01 严格 requireBossAdmin 权限边界。
        await jimu2.ctx.auth.createUser({
          username: 'arch_guest_u',
          password: 'guest_password_041',
          role: 'guest',
        });
        await jimu2.ctx.auth.createUser({
          username: 'arch_member_u',
          password: 'member_password_041',
          role: 'member',
        });

        const guestLogin = await app2.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.41',
          payload: { username: 'arch_guest_u', password: 'guest_password_041' },
        });
        const guestToken = guestLogin.json<{ token: string }>().token;

        const memberLogin = await app2.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.42',
          payload: { username: 'arch_member_u', password: 'member_password_041' },
        });
        const memberToken = memberLogin.json<{ token: string }>().token;

        //G 匿名远端访问 -> 401
        const anonRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots',
          remoteAddress: '203.0.113.41',
        });
        assert.equal(anonRes.statusCode, 401);

        //G guest 访问 -> 403
        const guestRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestRes.statusCode, 403);

        //G worker_relay（远端与本机回环均拦截）-> 403
        const workerRemoteRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerRemoteRes.statusCode, 403);

        const workerLocalRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots',
          remoteAddress: '127.0.0.1',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerLocalRes.statusCode, 403);

        //G 普通 member 访问 -> 严格 403（零跨租户会话、全局拓扑或物理库统计泄露）
        const memberRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots?limit=20',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(memberRes.statusCode, 403);

        //G 非法 limit 参数 -> 400
        const badLimitRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots?limit=abc',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(badLimitRes.statusCode, 400);

        //M boss_admin 访问 -> 200 且四链路完整聚合 + 稳定推流 ID + 巡检单份裁剪载荷 + 零密钥泄露
        const adminRes = await app2.inject({
          method: 'GET',
          url: '/api/arch/snapshots?limit=20',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(adminRes.statusCode, 200);
        const adminBody = adminRes.json<traceMod.ArchSnapshotsPayload>();
        assert.equal(adminBody.ok, true);
        assert.equal(adminBody.boots.length, 2);
        assert.equal(adminBody.messages.length >= 1, true);
        assert.equal(adminBody.patrols.length >= 1, true);
        assert.equal(adminBody.streams.length >= 1, true);
        assert.equal(adminBody.streams[0]?.id, 'stream_live_overview');
        assert.equal(
          Number(adminBody.streams[0]?.nodeValues['trace-sse-bus']?.fields.totalFramesSent ?? 0) >= 3,
          true,
        );

        //M 校验巡检记录仅在 1 个主节点保存 1 份裁剪后的 raw 载荷（不重复复制 3 份且超长字符串已截断）。
        const patrolSnap = adminBody.patrols[0];
        assert.notEqual(patrolSnap, undefined);
        const patrolRawNodes = Object.entries(patrolSnap?.nodeValues ?? {}).filter(
          ([, val]) => val.raw !== undefined,
        );
        assert.equal(patrolRawNodes.length, 1);
        const patrolRawJson = JSON.stringify(patrolRawNodes[0]?.[1]?.raw ?? {});
        assert.equal(patrolRawJson.includes('X'.repeat(600)), false);
        assert.equal(patrolRawJson.includes('[truncated:1500]'), true);

        const debugMsgSnap = adminBody.messages.find((m) => m.sessionId === 'ses_v08041_debug_msg');
        assert.notEqual(debugMsgSnap, undefined);
        assert.equal(debugMsgSnap?.hitNodeIds.includes('msg-bots-model'), true);
        assert.equal(debugMsgSnap?.nodeValues['msg-envelope-state']?.fields.sessionId, 'ses_v08041_debug_msg');
        assert.notEqual(debugMsgSnap?.runtimeBase, undefined);

        const fullJson = JSON.stringify(adminBody);
        for (const forbidden of [
          bossToken,
          workerToken,
          providerApiKey,
          'sk-peer-secret-99999999',
          'patrol-secret-should-hide',
        ]) {
          assert.equal(fullJson.includes(forbidden), false, `快照响应存在密钥泄露: ${forbidden}`);
        }
        assert.equal(fullJson.includes('***REDACTED***'), true);
      } finally {
        await jimu2.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
