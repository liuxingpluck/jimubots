/**
 * Stage 6 v0.8.034 Track K 专项验收单测：
 * 1. `Personas` 无状态独立评审服务与 API（`GET /api/personas`、`POST /api/personas/review`）：
 *    - 通用开源角色模板与文案洁净度校验（零私人称呼、零内部工程黑话）；
 *    - `SEC-01` 严格鉴权与角色边界（匿名 401 含伪造 X-Forwarded-For、worker_relay 403、guest 403、boss_admin/本机 200）；
 *    - 严格无状态执行（通过 modelPi.setTransport + 自定义 evaluator 实测 `tools: []` 零写工具、零 sessions 创建、零 DB 表写入）；
 *    - 独立性反锚定隔离（角色 B 收到的上下文绝不含角色 A 输出）+ 快照敏感凭据/附件/隐私字段剥离脱敏；
 *    - 判定收敛与容错（PASS / PASS_WITH_WARNINGS / BLOCK、单角色超时降级 partial、零预算 skipped、陈旧快照 stale）；
 * 2. Playground 联调增强（`GET /api/playground/plugins-xray` 与 `POST /api/playground/payload-diff` + 前端产物）：
 *    - 12 生产插件挂载 collab 后自动装配 `personas` + `playground`，返回完整 DAG 拓扑、路由数、工具数与脱敏健康快照；
 *    - `SEC-01` 同样拦截匿名 401 与 guest/worker_relay 403；
 *    - `PayloadDiff` 字段级对比精准标识 added / removed / changed / type_changed / unchanged，并强制 SEC-02 自动脱敏全部敏感字段；
 *    - 验证客户端 `computeClientPayloadDiff` 一致性及 `dist/playground/` 构建产物已包含「插件 X 光」与「载荷对比」交互面板。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as yaml from 'yaml';
import * as clientDiffAlgo from '../apps/playground/PayloadDiffAlgo.ts';
import * as mainMod from '../src/Main.ts';
import * as personasMod from '../src/plugins/collab/Personas.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as payloadDiffMod from '../src/plugins/playground/PayloadDiff.ts';
import * as playgroundPlugin from '../src/plugins/playground/index.ts';
import * as webStatic from '../src/utils/WebStatic.ts';
import * as testTmp from './TestTmp.ts';

/** 构造集成全套 12 生产插件或精简测试插件的隔离 YAML 配置。 */
function buildPersonasPlaygroundYaml(input: {
  readonly adminToken?: string;
  readonly workerToken?: string;
  readonly plugins: readonly string[];
}): string {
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
      proj: 'proj_files',
    },
    programs: [],
    channels: {
      feishu: {
        enabled: false,
        app_id: '',
        app_secret: '',
      },
    },
    providers: {
      stub: {
        api: 'openai-completions',
        base_url: 'https://api.example.com/v1',
        api_key: 'sk-provider-secret-do-not-leak-999999',
        models: ['reviewer-a', 'reviewer-b'],
      },
    },
    bots: [
      {
        id: 'main-bot',
        name: '主控助手',
        model: 'stub/reviewer-a',
        workspace: 'proj',
      },
    ],
    plugins: input.plugins,
  };
  return yaml.stringify(docObj);
}

/** 统计指定 SQLite 表当前记录数（用于验证无状态执行零落库）。 */
async function countTableRows(dbPath: string, tableName: string): Promise<number> {
  const roDrv = sqliteDriverMod.createSqliteDriver({
    dialect: 'sqlite',
    location: dbPath,
    readonly: true,
  });
  try {
    const exists = await roDrv.tableExists(tableName);
    if (!exists) return 0;

    const rows = await roDrv.query<{ readonly cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM \`${tableName}\`;`,
    );
    return Number(rows[0]?.cnt ?? 0);
  } finally {
    await roDrv.close();
  }
}

void test.describe('Stage 6 v0.8.034 Track K：Personas 无状态评审与 Playground X 光/载荷对比验收', () => {
  void test.it(
    '1. Personas 通用模板洁净度、SEC-01 全角色权限矩阵与输入校验（401 / 403 / 400 / 200）',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-personas-auth-');
      const adminToken = 'boss-admin-personas-token-2026';
      const workerToken = 'worker-relay-personas-token-2026';

      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildPersonasPlaygroundYaml({
          adminToken,
          workerToken,
          plugins: ['db', 'auth', 'security-gate', 'runtime-tools', 'agent-core', 'collab', 'playground'],
        }),
        startHttp: true,
      });

      try {
        const fastify = jimu.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        //M 1a. 创建 guest 与 boss_admin 账号并登录获取真实会话令牌。
        await jimu.ctx.auth.createUser({
          username: 'pg_guest',
          password: 'guest_password_123',
          role: 'guest',
        });
        await jimu.ctx.auth.createUser({
          username: 'pg_boss',
          password: 'boss_password_123',
          role: 'boss_admin',
        });
        const guestLogin = await jimu.ctx.auth.login({
          username: 'pg_guest',
          password: 'guest_password_123',
        });
        const bossLogin = await jimu.ctx.auth.login({
          username: 'pg_boss',
          password: 'boss_password_123',
        });

        //M 1b. 校验内置通用开源角色模板存在且绝不含有任何私人称呼或内部黑话。
        const templates = jimu.ctx.personas.listPersonas();
        const templateIds = templates.map((item) => item.id);
        assert.equal(templateIds.includes('architect'), true);
        assert.equal(templateIds.includes('security'), true);
        assert.equal(templateIds.includes('product'), true);
        assert.equal(templateIds.includes('qa'), true);
        const templatesJson = JSON.stringify(templates);
        const forbiddenTerms = ['老板', '小克', '克劳德', '红军', '拍砖', '四件套'];
        for (const term of forbiddenTerms) {
          assert.equal(templatesJson.includes(term), false, `角色文案不应包含内部词：${term}`);
        }

        //M 1c. SEC-01：远端匿名（含伪造 X-Forwarded-For）全部 401；guest 与 worker_relay 全部 403。
        const injectEndpoint = async (
          url: string,
          method: 'GET' | 'POST',
          remoteAddress: string,
          headers: Record<string, string>,
        ): Promise<{ readonly statusCode: number; readonly body: string }> => {
          if (method === 'GET') {
            return fastify.inject({ method: 'GET', url, remoteAddress, headers });
          }
          return fastify.inject({
            method: 'POST',
            url,
            remoteAddress,
            headers,
            payload: { summary: 'test' },
          });
        };

        const endpoints: ReadonlyArray<{ readonly method: 'GET' | 'POST'; readonly url: string }> = [
          { method: 'GET', url: '/api/personas' },
          { method: 'POST', url: '/api/personas/review' },
          { method: 'GET', url: '/api/playground/plugins-xray' },
          { method: 'POST', url: '/api/playground/payload-diff' },
        ];
        for (const ep of endpoints) {
          const anonRes = await injectEndpoint(ep.url, ep.method, '198.51.100.77', {
            'x-forwarded-for': '127.0.0.1',
          });
          assert.equal(anonRes.statusCode, 401, `匿名请求 ${ep.url} 应返回 401`);

          const workerRes = await injectEndpoint(ep.url, ep.method, '198.51.100.77', {
            authorization: `Bearer ${workerToken}`,
          });
          assert.equal(workerRes.statusCode, 403, `worker_relay 访问 ${ep.url} 应返回 403`);
          const workerBody = JSON.parse(workerRes.body) as { readonly code: string };
          assert.equal(workerBody.code, 'SEC-01');

          const guestRes = await injectEndpoint(ep.url, ep.method, '198.51.100.77', {
            authorization: `Bearer ${guestLogin.token}`,
          });
          assert.equal(guestRes.statusCode, 403, `guest 访问 ${ep.url} 应返回 403`);
          const guestBody = JSON.parse(guestRes.body) as { readonly code: string };
          assert.equal(guestBody.code, 'SEC-01');
        }

        //M 1d. 远端 boss_admin 登录令牌与固定管理员令牌可访问 GET /api/personas 并触发 400 参数校验。
        const listRes = await fastify.inject({
          method: 'GET',
          url: '/api/personas',
          remoteAddress: '198.51.100.77',
          headers: { authorization: `Bearer ${bossLogin.token}` },
        });
        assert.equal(listRes.statusCode, 200);
        const listBody = listRes.json<{ readonly ok: boolean; readonly personas: personasMod.PersonaSummary[] }>();
        assert.equal(listBody.ok, true);
        assert.equal(listBody.personas.length >= 4, true);

        const emptyPayloadRes = await fastify.inject({
          method: 'POST',
          url: '/api/personas/review',
          remoteAddress: '198.51.100.77',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {},
        });
        assert.equal(emptyPayloadRes.statusCode, 400);
        assert.equal(emptyPayloadRes.json<{ readonly code: string }>().code, 'BAD_INPUT');

        const unknownPersonaRes = await fastify.inject({
          method: 'POST',
          url: '/api/personas/review',
          remoteAddress: '198.51.100.77',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { summary: '检查架构边界', personas: ['unknown_role'] },
        });
        assert.equal(unknownPersonaRes.statusCode, 400);
        assert.equal(unknownPersonaRes.json<{ readonly code: string }>().code, 'UNKNOWN_PERSONA');
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. Personas 严格无状态执行（直连 modelPi transport：零工具、零写库、角色独立隔绝、脱敏与容错收敛）',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-personas-stateless-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildPersonasPlaygroundYaml({
          plugins: ['db', 'security-gate', 'runtime-tools', 'agent-core', 'collab'],
        }),
        startHttp: true,
      });

      try {
        const fastify = jimu.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        const dbFilePath = path.join(jimu.ctx.resources.root, 'data', 'jimubots.db');
        const initialBotSessions = await countTableRows(dbFilePath, 'bot_sessions');
        const initialBotMessages = await countTableRows(dbFilePath, 'bot_messages');
        assert.equal(initialBotSessions, 0);
        assert.equal(initialBotMessages, 0);
        assert.equal(jimu.ctx.sessions.list().length, 0);

        //M 2a. 使用真实的 modelPi.setTransport 验证直调 pi-ai 链路：工具集必为空，角色互不泄漏，输入凭据必脱敏。
        interface CapturedModelCall {
          readonly modelId: string;
          readonly systemPrompt: string;
          readonly userText: string;
          readonly toolsLength: number;
        }
        const capturedCalls: CapturedModelCall[] = [];
        const uniqueArchMarker = 'ARCH_FINDING_ISOLATION_TOKEN_987654';

        jimu.ctx.modelPi.setTransport((transportInput) => {
          const userTexts: string[] = [];
          for (const msg of transportInput.context.messages) {
            if (msg.role === 'user' && typeof msg.content === 'string') {
              userTexts.push(msg.content);
            }
          }
          const userText = userTexts.join('\n');
          const sysText = piAi.getCurrentSystemPrompt(transportInput.context.messages);
          const declaredTools = piAi.getDeclaredTools(transportInput.context.messages);
          capturedCalls.push({
            modelId: `${transportInput.providerId}/${transportInput.model.id}`,
            systemPrompt: sysText,
            userText,
            toolsLength: declaredTools.length,
          });

          if (sysText.includes('架构审校')) {
            return piAi.fauxAssistantMessage(
              JSON.stringify({
                verdict: 'PASS_WITH_WARNINGS',
                summary: `建议补充幂等键校验 (${uniqueArchMarker})`,
                counterAdvice: '先保持单表索引，避免过度拆库。',
                findings: [
                  {
                    severity: 'P1',
                    title: '缺少显式幂等键唯一索引',
                    detail: '重试入池可能重复排队',
                    evidence: 'Tasks.ts',
                    verifiableCondition: '同一 source_ref 重试仅产生 1 条记录',
                  },
                ],
              }),
            );
          }

          return piAi.fauxAssistantMessage(
            JSON.stringify({
              verdict: 'BLOCK',
              summary: '检测到未受限的外链请求路径，存在越权风险。',
              counterAdvice: '可先限制白名单域名放行。',
              findings: [
                {
                  severity: 'P0',
                  title: '缺少出站 URL 白名单校验',
                  detail: '可能被恶意诱导访问内网地址',
                  evidence: 'ProxyFetcher.ts',
                  counterexample: '传入 http://169.254.169.254/',
                  verifiableCondition: '非法内网 URL 必须被 validateOutboundUrl 拦截',
                  recommendation: '接入 security.validateOutboundUrl',
                },
              ],
            }),
          );
        });

        const reviewRes = await fastify.inject({
          method: 'POST',
          url: '/api/personas/review',
          remoteAddress: '127.0.0.1',
          payload: {
            taskId: 'tsk_demo_001',
            title: '新增只读导出路由',
            personas: ['architect', 'security'],
            models: ['stub/reviewer-a', 'stub/reviewer-b'],
            summary:
              '请审查 Bearer sk-inline-secret-123456789 与 DB_PASSWORD=env-pw-secret-111 token="kv-tok-222" 是否已脱敏',
            codeDiff: '+ api_key=raw-inline-key-333\n+ CLIENT_SECRET=\'quoted-sec-444\'',
            snapshot: {
              attachments: [{ name: 'secret.png', contentBase64: 'AAAABBBB' }],
              senderOpenId: 'ou_private_user_123',
              api_key: 'sk-snapshot-secret-key-000111',
              endpoint: 'https://api.example.com/export',
            },
          },
        });

        assert.equal(reviewRes.statusCode, 200);
        const body = reviewRes.json<personasMod.PersonasReviewResult & { readonly ok: boolean }>();
        assert.equal(body.ok, true);
        assert.equal(body.stateless, true);
        assert.equal(body.toolsCount, 0);
        assert.equal(body.status, 'completed');
        assert.equal(body.verdict, 'BLOCK');
        assert.equal(body.stale, false);
        assert.equal(body.taskId, 'tsk_demo_001');
        assert.equal(body.reviews.length, 2);
        assert.equal(body.findings[0].severity, 'P0');
        assert.equal(body.findings[1].severity, 'P1');

        //M 校验两次模型调用均严禁挂载工具、使用异构模型、互不泄漏、且敏感字段与附件已在送模前剥离。
        assert.equal(capturedCalls.length, 2);
        assert.equal(capturedCalls.some((c) => c.modelId === 'stub/reviewer-a'), true);
        assert.equal(capturedCalls.some((c) => c.modelId === 'stub/reviewer-b'), true);
        for (const call of capturedCalls) {
          assert.equal(call.toolsLength, 0);
          assert.equal(call.userText.includes('sk-inline-secret-123456789'), false);
          assert.equal(call.userText.includes('sk-snapshot-secret-key-000111'), false);
          assert.equal(call.userText.includes('env-pw-secret-111'), false);
          assert.equal(call.userText.includes('kv-tok-222'), false);
          assert.equal(call.userText.includes('raw-inline-key-333'), false);
          assert.equal(call.userText.includes('quoted-sec-444'), false);
          assert.equal(call.userText.includes('AAAABBBB'), false);
          assert.equal(call.userText.includes('ou_private_user_123'), false);
          assert.equal(call.userText.includes('[STRIPPED]'), true);
          assert.equal(call.userText.includes(uniqueArchMarker), false);
        }

        //M 严格无状态检查：session 内存表与 SQLite 持久化表保持绝对零增长。
        assert.equal(jimu.ctx.sessions.list().length, 0);
        const afterBotSessions = await countTableRows(dbFilePath, 'bot_sessions');
        const afterBotMessages = await countTableRows(dbFilePath, 'bot_messages');
        assert.equal(afterBotSessions, 0);
        assert.equal(afterBotMessages, 0);

        //M 2b. 注入自定义 evaluator 验证局部超时、零预算与陈旧快照（stale）容错收敛。
        jimu.ctx.personas.setEvaluator(async (evalInput) => {
          assert.equal(evalInput.tools.length, 0);
          if (evalInput.persona.id === 'qa') {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 350);
              t.unref();
            });
          }
          return {
            verdict: 'PASS',
            summary: `${evalInput.persona.title}通过检查`,
            findings: [],
          };
        });

        const partialTimeoutResult = await jimu.ctx.personas.reviewSnapshot({
          summary: '测试部分角色超时不误判 PASS',
          personas: ['product', 'qa'],
          timeoutMs: 60,
        });
        assert.equal(partialTimeoutResult.status, 'partial');
        assert.equal(partialTimeoutResult.verdict, 'PASS_WITH_WARNINGS');
        const qaRole = partialTimeoutResult.reviews.find((r) => r.personaId === 'qa');
        const productRole = partialTimeoutResult.reviews.find((r) => r.personaId === 'product');
        assert.equal(qaRole?.status, 'timed_out');
        assert.equal(productRole?.status, 'completed');

        //M 零预算：直接跳过模型调用（totalTokens === 0），绝不返回 PASS。
        const zeroBudgetResult = await jimu.ctx.personas.reviewSnapshot({
          summary: '测试零 Token 预算保护',
          personas: ['architect'],
          budgetTokens: 0,
        });
        assert.equal(zeroBudgetResult.status, 'partial');
        assert.equal(zeroBudgetResult.verdict, 'PASS_WITH_WARNINGS');
        assert.equal(zeroBudgetResult.reviews[0].status, 'skipped');
        assert.equal(zeroBudgetResult.usage.totalTokens, 0);

        //M 版本过期陈旧快照：标 stale = true 且 status = 'stale'，不返回无告警 PASS。
        const staleResult = await jimu.ctx.personas.reviewSnapshot({
          summary: '测试版本陈旧快照识别',
          personas: ['product'],
          snapshotVersion: 'rev-10',
          currentVersion: 'rev-11',
        });
        assert.equal(staleResult.stale, true);
        assert.equal(staleResult.status, 'stale');
        assert.equal(staleResult.verdict, 'PASS_WITH_WARNINGS');
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. Playground X 光拓扑与 PayloadDiff 脱敏对比全链路验收（含全 12 插件挂接与 built dist/playground 验证）',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-playground-xray-diff-');
      const adminToken = 'boss-admin-playground-token-888';

      //M 3a. 启动完整 12 生产插件（通过 collab 自动同时挂载 personas 与 playground），验证零冲突且全部健康。
      const fullApp = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildPersonasPlaygroundYaml({
          adminToken,
          plugins: [
            'db',
            'auth',
            'security-gate',
            'programs',
            'runtime-tools',
            'trace',
            'memory',
            'ctlist',
            'agent-core',
            'collab',
            'feishu',
            'web-api',
            'playground',
          ],
        }),
        startHttp: true,
      });

      try {
        const fastify = fullApp.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        //M 3b. 请求 GET /api/playground/plugins-xray 验证 DAG 拓扑、路由计数、工具计数及 SEC-02 零明文密钥。
        const xrayRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/plugins-xray',
          remoteAddress: '198.51.100.88',
          headers: { authorization: `Bearer ${adminToken}` },
        });
        assert.equal(xrayRes.statusCode, 200);
        assert.equal(xrayRes.body.includes('sk-provider-secret-do-not-leak-999999'), false);

        const xrayJson = xrayRes.json<playgroundPlugin.PluginsXraySnapshot & { readonly ok: boolean }>();
        assert.equal(xrayJson.ok, true);
        assert.equal(xrayJson.summary.pluginCount >= 12, true);
        assert.equal(xrayJson.summary.failedCount, 0);
        assert.equal(xrayJson.summary.routeCount >= 10, true);
        assert.equal(xrayJson.summary.toolCount >= 10, true);

        const collabNode = xrayJson.nodes.find((n) => n.name === 'collab');
        assert.notEqual(collabNode, undefined);
        assert.equal(collabNode?.provides.some((p) => p.name === 'personas' && p.ready), true);
        assert.equal(collabNode?.routes.some((r) => r.path === '/api/personas/review'), true);

        const playgroundNode = xrayJson.nodes.find((n) => n.name === 'playground');
        assert.notEqual(playgroundNode, undefined);
        assert.equal(playgroundNode?.routes.some((r) => r.path === '/api/playground/plugins-xray'), true);
        assert.equal(playgroundNode?.routes.some((r) => r.path === '/api/playground/payload-diff'), true);

        assert.equal(xrayJson.edges.some((e) => e.from === 'db' && e.to === 'collab'), true);
        assert.equal(xrayJson.edges.some((e) => e.from === 'agent-core' && e.to === 'web-api'), true);
        assert.equal(xrayJson.providers.length, 1);
        assert.equal(xrayJson.providers[0].api_key, '***');

        //M 3c. 请求 POST /api/playground/payload-diff：校验 400 非法参数、结构化字段对比与 SEC-02 敏感脱敏。
        const badDiffRes = await fastify.inject({
          method: 'POST',
          url: '/api/playground/payload-diff',
          remoteAddress: '198.51.100.88',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { left: { a: 1 } },
        });
        assert.equal(badDiffRes.statusCode, 400);

        const leftPayload = {
          model: 'openai/gpt-5',
          max_tokens: 2048,
          temperature: 0.2,
          api_key: 'sk-left-secret-value-11111111',
          token: 'tok_left_secret_111',
          password_scrypt: 'scrypt$salt$left',
          headers: {
            Authorization: 'Bearer bearer-secret-left-999',
          },
          legacyFlag: true,
          envSnippet: 'DB_PASSWORD=inline-db-pass-555 secret="inline-sec-666"',
          messages: [{ role: 'user', content: '使用 sk-inlineleft999999999 与 api_key=kv-key-777 鉴权' }],
        };
        const rightPayload = {
          model: 'anthropic/claude-sonnet',
          max_tokens: 4096,
          temperature: 0.2,
          api_key: 'sk-right-secret-value-22222222',
          token: 'tok_left_secret_111',
          password_scrypt: 'scrypt$salt$right',
          headers: {
            Authorization: 'Bearer bearer-secret-right-888',
          },
          stream: true,
          envSnippet: 'DB_PASSWORD=inline-db-pass-999 secret="inline-sec-666"',
          messages: [
            { role: 'user', content: '使用 sk-inlineleft999999999 与 api_key=kv-key-777 鉴权' },
            { role: 'assistant', content: '已完成核验' },
          ],
        };

        const diffRes = await fastify.inject({
          method: 'POST',
          url: '/api/playground/payload-diff',
          remoteAddress: '198.51.100.88',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            left: leftPayload,
            right: rightPayload,
            includeUnchanged: true,
          },
        });
        assert.equal(diffRes.statusCode, 200);

        //M 绝对红线：任何原始敏感凭据绝不能以明文形式出现在 HTTP 响应体中。
        const leakedLiterals = [
          'sk-left-secret-value-11111111',
          'sk-right-secret-value-22222222',
          'tok_left_secret_111',
          'scrypt$salt$left',
          'scrypt$salt$right',
          'bearer-secret-left-999',
          'bearer-secret-right-888',
          'sk-inlineleft999999999',
          'inline-db-pass-555',
          'inline-db-pass-999',
          'inline-sec-666',
          'kv-key-777',
        ];
        for (const secretLiteral of leakedLiterals) {
          assert.equal(diffRes.body.includes(secretLiteral), false, `PayloadDiff 响应不得泄露凭据 ${secretLiteral}`);
        }

        const diffJson = diffRes.json<payloadDiffMod.PayloadDiffResult & { readonly ok: boolean }>();
        assert.equal(diffJson.ok, true);
        assert.equal(diffJson.summary.added >= 2, true);
        assert.equal(diffJson.summary.removed >= 1, true);
        assert.equal(diffJson.summary.changed >= 5, true);
        assert.equal(diffJson.summary.maskedCount >= 4, true);

        const apiKeyEntry = diffJson.entries.find((e) => e.path === 'api_key');
        assert.equal(apiKeyEntry?.changeType, 'changed');
        assert.equal(apiKeyEntry?.masked, true);
        assert.equal(apiKeyEntry?.beforeValue, '***');
        assert.equal(apiKeyEntry?.afterValue, '***');

        const tokenEntry = diffJson.entries.find((e) => e.path === 'token');
        assert.equal(tokenEntry?.changeType, 'unchanged');
        assert.equal(tokenEntry?.masked, true);
        assert.equal(tokenEntry?.beforeValue, '***');

        //M max_tokens 属于模型参数而非密钥，应明文识别数值变化。
        const maxTokensEntry = diffJson.entries.find((e) => e.path === 'max_tokens');
        assert.equal(maxTokensEntry?.masked, false);
        assert.equal(maxTokensEntry?.changeType, 'changed');
        assert.equal(maxTokensEntry?.beforeValue, 2048);
        assert.equal(maxTokensEntry?.afterValue, 4096);

        const addedStreamEntry = diffJson.entries.find((e) => e.path === 'stream');
        assert.equal(addedStreamEntry?.changeType, 'added');
        assert.equal(addedStreamEntry?.afterValue, true);

        const removedLegacyEntry = diffJson.entries.find((e) => e.path === 'legacyFlag');
        assert.equal(removedLegacyEntry?.changeType, 'removed');
        assert.equal(removedLegacyEntry?.beforeValue, true);

        //M 验证前后端 PayloadDiff 算法对同一载荷产出完全一致的统计计数与脱敏标记。
        const clientDiff = clientDiffAlgo.computeClientPayloadDiff(leftPayload, rightPayload);
        assert.deepEqual(clientDiff.summary, diffJson.summary);
        assert.equal(JSON.stringify(clientDiff.maskedLeft).includes('sk-left-secret-value-11111111'), false);

        //M 3d. 验证已编译产物 dist/playground/ 已注入「插件 X 光」与「载荷对比」交互视图并可 200 访问。
        const builtDistDir = webStatic.resolvePlaygroundDistDir();
        assert.notEqual(builtDistDir, null, 'dist/playground/ 必须已编译就绪');
        const indexRes = await fastify.inject({ method: 'GET', url: '/playground/' });
        assert.equal(indexRes.statusCode, 200);
        assert.equal(indexRes.body.includes('积木AI'), true);

        if (builtDistDir !== null) {
          const assetsDir = path.join(builtDistDir, 'assets');
          const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
          assert.equal(jsFiles.length >= 1, true);
          const mergedBundle = jsFiles.map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')).join('\n');
          assert.equal(mergedBundle.includes('插件 X 光'), true);
          assert.equal(mergedBundle.includes('PayloadDiff'), true);
          assert.equal(mergedBundle.includes('../api/playground/plugins-xray'), true);
          assert.equal(mergedBundle.includes('../api/playground/payload-diff'), true);
          assert.equal(mergedBundle.includes('jimubots.web.token'), true);
        }
      } finally {
        await fullApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
