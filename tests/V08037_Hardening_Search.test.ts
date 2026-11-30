/**
 * v0.8.037 Track A 端到端验收测试（CTList 服务端全文搜索 + Auth 异步 scrypt + Programs 子进程环境脱敏 + SQLite WAL 调优）：
 * 1. 验证 `GET /api/checklist/items?summary=1&q=...`（及 `/api/ctlist/items`）精准命中深层折叠块正文与结构化 `data`，
 *    保留完整祖先链、剥离 Base64 图片噪声、不泄露 `blocks` 原文、超长 `q` 返回 400、不污染无 `q` 列表缓存与 ETag，
 *    且严格遵守受限 `chk_tok_` 与受限 `guest` 作用域；
 * 2. 验证 Auth 异步 `crypto.scrypt`（`hashPasswordAsync` / `verifyPasswordAsync`）与既有同步格式 100% 互通及错密码拒绝，
 *    并端到端覆盖 `createUser` / `login` / `changePassword`；
 * 3. 验证 Programs 子进程环境变量脱敏（纯函数 + 真实托管子进程 `spawn`），过滤宿主 `OPENAI_API_KEY` / `JIMUBOTS_TOKEN` /
 *    `DB_PASSWORD` 等敏感凭据并放行程序显式声明的 `program.env`；
 * 4. 验证 `SqliteDriver` 建连初始化后 `PRAGMA journal_mode = wal`、`PRAGMA cache_size = -16000` 与
 *    `PRAGMA wal_autocheckpoint = 1000` 均已生效。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as authPlugin from '../src/plugins/auth/index.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as programsPlugin from '../src/plugins/programs/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 清单列表接口响应体结构。 */
interface ChecklistListResponse {
  readonly ok: boolean;                                    /** 接口成功标志 */
  readonly summary?: boolean;                              /** 是否为摘要模式 */
  readonly query?: string;                                 /** 可选规范化检索关键词 */
  readonly matchedCount?: number;                          /** 可选直接命中条目总数 */
  readonly count: number;                                  /** 返回条目总数（含祖先上下文） */
  readonly items: readonly Record<string, unknown>[];      /** 条目载荷数组 */
  readonly scopedRootIds?: readonly string[];              /** 可选受限根目录白名单 */
}

/** 独立 Worker 令牌签发响应体。 */
interface WorkerTokenIssueResponse {
  readonly ok: boolean;                                        /** 接口成功标志 */
  readonly token: string;                                      /** 明文 chk_tok_ 令牌 */
  readonly record: ctlistPlugin.PublicChecklistWorkerToken;    /** 令牌公开元数据 */
}

/**
 * 构造包含 `db`、`auth`、`ctlist` 的隔离测试配置 YAML。
 * @param spec 管理员主令牌配置。
 * @returns YAML 配置文本。
 */
function buildSearchTestYaml(spec: {
  readonly bossToken: string;    /** 管理员固定主令牌 */
}): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${spec.bossToken}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
    '  - db',
    '  - auth',
    '  - ctlist',
  ].join('\n');
}

/**
 * 创建带 `db` + `auth` + `ctlist` 的无端口 Fastify inject 集成测试环境。
 * @param envSpec 临时目录与管理员主令牌。
 * @returns 应用实例、HTTP 服务与关闭回调。
 */
async function createSearchTestEnv(envSpec: {
  readonly dataDir: string;      /** 隔离临时数据目录 */
  readonly bossToken: string;    /** 管理员固定主令牌 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildSearchTestYaml({ bossToken: envSpec.bossToken });
  fs.writeFileSync(path.join(envSpec.dataDir, 'config.yaml'), yamlText, 'utf8');
  const jimu = await mainMod.createApp({
    dataDir: envSpec.dataDir,
    configYaml: yamlText,
    startHttp: false,
  });

  try {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    return {
      jimu,
      httpServer,
      async close(): Promise<void> {
        await httpServer.close();
        await jimu.close();
      },
    };
  } catch (thrownError: unknown) {
    await jimu.close();
    throw thrownError;
  }
}

/**
 * 读取 Fastify inject 响应头单值文本。
 * @param rawHeader 原始响应头值。
 * @returns 归一化字符串。
 */
function readHeaderText(rawHeader: string | string[] | number | undefined): string {
  if (typeof rawHeader === 'string') return rawHeader;
  if (typeof rawHeader === 'number') return String(rawHeader);
  if (Array.isArray(rawHeader)) return rawHeader.join(', ');

  return '';
}

/**
 * 等待指定文件出现在磁盘且非空（用于等待真实子进程写完环境变量快照）。
 * @param waitSpec 文件路径与超时毫秒数。
 * @returns 读取到的 UTF-8 文本内容。
 */
async function waitForNonEmptyFile(waitSpec: {
  readonly filePath: string;     /** 目标输出文件路径 */
  readonly timeoutMs: number;    /** 最大等待毫秒数 */
}): Promise<string> {
  const deadlineMs = Date.now() + waitSpec.timeoutMs;
  while (Date.now() < deadlineMs) {
    if (fs.existsSync(waitSpec.filePath)) {
      const content = fs.readFileSync(waitSpec.filePath, 'utf8').trim();
      if (content.length > 0) return content;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
  }
  throw new Error(`等待子进程输出文件超时：${waitSpec.filePath}`);
}

void test.describe('v0.8.037 Track A：CTList 全文检索、Auth 异步 scrypt、Programs 脱敏与 SQLite WAL 调优', () => {
  void test.it('1. CTList 服务端全文搜索：深层块命中、保留祖先链、零块原文泄露、缓存隔离与受限作用域', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08037-ctlist-search-');
    const bossToken = 'boss-token-v08037-search';
    const env = await createSearchTestEnv({ dataDir: tmpDir, bossToken });

    try {
      const checklistSvc = env.jimu.ctx.checklist;
      const authSvc = env.jimu.ctx.auth;
      const fastifyApp = env.httpServer.getFastify();
      const bossHeaders = { authorization: `Bearer ${bossToken}` };

      //M 1a. 构造三层授权子树（rootA -> parentA -> leafA）及一条完全隔离的机密根任务（secretRoot）。
      const rootA = checklistSvc.createItem({
        title: '公开项目根节点A',
        tags: ['项目A'],
        content: '根节点简述',
      });
      const parentA = checklistSvc.createItem({
        parentId: rootA.id,
        title: '研发中层目录A',
        tags: ['研发'],
        content: '中层目录说明',
      });
      const inlineBase64Noise = [
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC',
        'AAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      ].join('');
      const leafA = checklistSvc.createItem({
        parentId: parentA.id,
        title: '深层折叠块检索验证任务',
        tags: ['检索验证'],
        blocks: [
          {
            title: '首块概览',
            content: `这是首块普通正文，含内联图噪声：![dot](${inlineBase64Noise})`,
            author: '测试用户',
            authorRole: 'human',
          },
          {
            title: '第2块深层折叠正文',
            content: '前面填充一段普通说明文字，随后出现核心暗号：量子折叠块暗号_X99，用于验证 ?summary=1&q= 服务端全文检索。',
            author: '测试用户',
            authorRole: 'human',
          },
          {
            type: 'todo',
            title: '第3块结构化载荷',
            content: '结构化清单块',
            data: {
              items: [
                { text: '结构化载荷秘钥_Z77', done: false },
                { img: inlineBase64Noise },
              ],
            },
            author: 'AI',
            authorRole: 'ai',
          },
        ],
      });
      const secretRoot = checklistSvc.createItem({
        title: '机密财务根目录B',
        tags: ['机密'],
        blocks: [
          {
            title: '首块',
            content: '财务机密概览',
            author: '管理员',
            authorRole: 'human',
          },
          {
            title: '第二块机密明细',
            content: '包含同款关键词 量子折叠块暗号_X99 与 仅机密根独有词_S88',
            author: '管理员',
            authorRole: 'human',
          },
        ],
      });

      //M 1b. 先预热无 q 的 ?summary=1 列表缓存与 ETag。
      const baseSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        headers: bossHeaders,
      });
      assert.equal(baseSummaryRes.statusCode, 200);
      const baseEtag = readHeaderText(baseSummaryRes.headers.etag);
      assert.ok(baseEtag.startsWith('W/"ct-s-'), `摘要基线 ETag 应为 s 模式，实际：${baseEtag}`);
      const baseBody = baseSummaryRes.json<ChecklistListResponse>();
      assert.equal(baseBody.summary, true);
      assert.equal(baseBody.count, 4);

      //M 1c. 管理员检索深层第2块关键词：命中 leafA 与 secretRoot，同时保留 rootA + parentA 祖先链，绝不泄露 blocks。
      const searchRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('量子折叠块暗号_X99')}`,
        headers: bossHeaders,
      });
      assert.equal(searchRes.statusCode, 200);
      const searchEtag = readHeaderText(searchRes.headers.etag);
      assert.ok(searchEtag.startsWith('W/"ct-sq-'), `搜索摘要 ETag 应为 sq 模式，实际：${searchEtag}`);
      assert.notEqual(searchEtag, baseEtag);

      const searchBody = searchRes.json<ChecklistListResponse>();
      assert.equal(searchBody.ok, true);
      assert.equal(searchBody.summary, true);
      assert.equal(searchBody.matchedCount, 2);
      const returnedIds = searchBody.items.map((entry) => String(entry.id));
      assert.ok(returnedIds.includes(rootA.id), '应保留命中条目的顶级祖先 rootA');
      assert.ok(returnedIds.includes(parentA.id), '应保留命中条目的中间祖先 parentA');
      assert.ok(returnedIds.includes(leafA.id), '应直接命中 leafA');
      assert.ok(returnedIds.includes(secretRoot.id), '管理员应能检索到 secretRoot');

      const leafSummary = searchBody.items.find((entry) => entry.id === leafA.id);
      const rootSummary = searchBody.items.find((entry) => entry.id === rootA.id);
      assert.ok(leafSummary !== undefined);
      assert.ok(rootSummary !== undefined);
      assert.equal(Object.prototype.hasOwnProperty.call(leafSummary, 'blocks'), false, 'summary=1&q= 严禁泄露 blocks');
      assert.equal(Object.prototype.hasOwnProperty.call(leafSummary, 'content'), false, 'summary=1&q= 严禁泄露全文 content');
      assert.equal(leafSummary.searchMatched, true);
      assert.equal(typeof leafSummary.matchedSnippet, 'string');
      const leafSnippet = String(leafSummary.matchedSnippet);
      assert.ok(leafSnippet.includes('量子折叠块暗号_X99'), `命中摘要应包含关键词，实际：${leafSnippet}`);
      assert.ok(Array.from(leafSnippet).length <= 140, 'matchedSnippet 不得超过 140 字符');
      assert.equal(rootSummary.searchMatched, undefined, '仅作祖先上下文保留的父节点不应标记 searchMatched');

      //M 1d. 同步验证 /api/ctlist/items 别名与结构化 block.data 检索，以及 Base64 噪声剥离。
      const dataSearchRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/ctlist/items?summary=1&q=${encodeURIComponent('结构化载荷秘钥_Z77')}`,
        headers: bossHeaders,
      });
      assert.equal(dataSearchRes.statusCode, 200);
      const dataSearchBody = dataSearchRes.json<ChecklistListResponse>();
      assert.equal(dataSearchBody.matchedCount, 1);
      assert.deepEqual(
        dataSearchBody.items.map((entry) => String(entry.id)),
        [rootA.id, parentA.id, leafA.id],
      );

      const base64NoiseRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('iVBORw0KGgo')}`,
        headers: bossHeaders,
      });
      assert.equal(base64NoiseRes.statusCode, 200);
      const base64NoiseBody = base64NoiseRes.json<ChecklistListResponse>();
      assert.equal(base64NoiseBody.count, 0, 'data:image Base64 噪声必须被剥离，不得误命中');

      //M 1e. 超长 q（>200 字符）返回 400 INVALID_SEARCH_QUERY。
      const tooLongRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('测'.repeat(201))}`,
        headers: bossHeaders,
      });
      assert.equal(tooLongRes.statusCode, 400);
      const tooLongBody = tooLongRes.json<{ readonly ok: boolean; readonly code: string }>();
      assert.equal(tooLongBody.ok, false);
      assert.equal(tooLongBody.code, 'INVALID_SEARCH_QUERY');

      //M 1f. ETag 304 复用与缓存隔离：搜索请求既支持自身 304，也绝不污染无 q 的列表缓存与 ETag。
      const search304Res = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('量子折叠块暗号_X99')}`,
        headers: {
          ...bossHeaders,
          'if-none-match': searchEtag,
        },
      });
      assert.equal(search304Res.statusCode, 304);

      const baseAfterSearch304Res = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        headers: {
          ...bossHeaders,
          'if-none-match': baseEtag,
        },
      });
      assert.equal(baseAfterSearch304Res.statusCode, 304, '无 q 列表缓存与 ETag 不得受带 q 搜索污染');

      const baseAfterSearchFullRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        headers: bossHeaders,
      });
      assert.equal(baseAfterSearchFullRes.statusCode, 200);
      assert.equal(readHeaderText(baseAfterSearchFullRes.headers.etag), baseEtag);
      assert.equal(baseAfterSearchFullRes.json<ChecklistListResponse>().count, 4);

      //M 1g. 受限 chk_tok_ Worker 令牌与受限 guest 账号严格遵守作用域，绝不搜出越权目录条目。
      const issueTokenRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/checklist/tokens',
        headers: bossHeaders,
        payload: {
          agentName: 'scoped-search-worker',
          allowedRootIds: [rootA.id],
        },
      });
      assert.equal(issueTokenRes.statusCode, 201);
      const issuedWorker = issueTokenRes.json<WorkerTokenIssueResponse>();
      const workerHeaders = { authorization: `Bearer ${issuedWorker.token}` };

      await authSvc.createUser({
        username: 'scoped_guest',
        password: 'guest9password',
        role: 'guest',
        ctlistAllowedRootIds: [rootA.id],
      });
      const guestLogin = await authSvc.login({
        username: 'scoped_guest',
        password: 'guest9password',
        clientIp: '10.0.0.8',
      });
      const guestHeaders = { authorization: `Bearer ${guestLogin.token}` };

      for (const scopedCase of [
        { label: '受限 chk_tok_ Worker', headers: workerHeaders },
        { label: '受限 guest 会话', headers: guestHeaders },
      ]) {
        const scopedHitRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/checklist/items?summary=1&q=${encodeURIComponent('量子折叠块暗号_X99')}`,
          headers: scopedCase.headers,
        });
        assert.equal(scopedHitRes.statusCode, 200, `${scopedCase.label} 搜索应成功`);
        const scopedHitBody = scopedHitRes.json<ChecklistListResponse>();
        const scopedIds = scopedHitBody.items.map((entry) => String(entry.id));
        assert.deepEqual(
          scopedIds,
          [rootA.id, parentA.id, leafA.id],
          `${scopedCase.label} 仅可见授权子树命中及其祖先链`,
        );
        assert.equal(scopedIds.includes(secretRoot.id), false, `${scopedCase.label} 严禁泄露越权目录 secretRoot`);

        const scopedSecretOnlyRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/checklist/items?summary=1&q=${encodeURIComponent('仅机密根独有词_S88')}`,
          headers: scopedCase.headers,
        });
        assert.equal(scopedSecretOnlyRes.statusCode, 200);
        assert.equal(
          scopedSecretOnlyRes.json<ChecklistListResponse>().count,
          0,
          `${scopedCase.label} 检索越权目录专属词必须返回 0 条`,
        );
      }
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('2. Auth 异步 scrypt：与既有同步格式 100% 互通、错密码拒绝与端到端登录改密', async () => {
    const plain = 'AsyncScrypt#2026!';
    const wrong = 'WrongScrypt#2026!';

    //M 2a. 异步生成哈希格式与同步格式完全一致，且同步/异步双向校验 100% 互通。
    const asyncHash = await authPlugin.hashPasswordAsync(plain);
    const syncHash = authPlugin.hashPassword(plain);
    assert.match(asyncHash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/u);
    assert.notEqual(asyncHash, syncHash);

    const verifyAsyncOnAsync = await authPlugin.verifyPasswordAsync(plain, asyncHash);
    const verifyAsyncOnSync = await authPlugin.verifyPasswordAsync(plain, syncHash);
    assert.equal(verifyAsyncOnAsync, true);
    assert.equal(verifyAsyncOnSync, true);
    assert.equal(authPlugin.verifyPassword(plain, asyncHash), true);

    const rejectWrongOnAsync = await authPlugin.verifyPasswordAsync(wrong, asyncHash);
    const rejectWrongOnSync = await authPlugin.verifyPasswordAsync(wrong, syncHash);
    const rejectBadFormat = await authPlugin.verifyPasswordAsync(plain, 'bad$format');
    assert.equal(rejectWrongOnAsync, false);
    assert.equal(rejectWrongOnSync, false);
    assert.equal(rejectBadFormat, false);

    //M 2b. 端到端验证 AuthService（createUser / login / 错密码 401 / changePassword）均走异步 scrypt。
    const tmpDir = testTmp.createTestTempDir('jimu-v08037-auth-async-');
    const env = await createSearchTestEnv({ dataDir: tmpDir, bossToken: 'boss-auth-async-tok' });
    try {
      const authSvc = env.jimu.ctx.auth;
      const created = await authSvc.createUser({
        username: 'async_user',
        password: plain,
        role: 'member',
      });
      const loginOk = await authSvc.login({
        username: 'async_user',
        password: plain,
        clientIp: '127.0.0.1',
      });
      assert.equal(loginOk.user.id, created.id);
      assert.ok(loginOk.token.startsWith('jbs_'));

      await assert.rejects(
        () => authSvc.login({ username: 'async_user', password: wrong, clientIp: '127.0.0.1' }),
        (err: unknown) => {
          return err instanceof authPlugin.AuthError
            && err.statusCode === 401
            && err.code === 'INVALID_CREDENTIALS';
        },
      );

      const nextPlain = 'NextAsync#2026!';
      await authSvc.changePassword({
        userId: created.id,
        oldPassword: plain,
        newPassword: nextPlain,
        currentTokenHash: authPlugin.hashSessionToken(loginOk.token),
      });
      await assert.rejects(
        () => authSvc.login({ username: 'async_user', password: plain, clientIp: '127.0.0.2' }),
        (err: unknown) => err instanceof authPlugin.AuthError && err.code === 'INVALID_CREDENTIALS',
      );
      const loginAfterChange = await authSvc.login({
        username: 'async_user',
        password: nextPlain,
        clientIp: '127.0.0.2',
      });
      assert.equal(loginAfterChange.user.id, created.id);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('3. Programs 托管子进程环境变量脱敏：过滤宿主敏感凭据并放行显式 program.env', async () => {
    //M 3a. 纯函数单元测试覆盖全量敏感键名模式与显式 env 放行/覆盖。
    const mockHostEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      NODE_ENV: 'production',
      SAFE_RUNTIME_MODE: 'production',
      OPENAI_API_KEY: 'sk-host-secret-openai',
      ANTHROPIC_API_KEY: 'sk-ant-host',
      FEISHU_APP_SECRET: 'feishu-secret',
      JWT_SECRET_KEY: 'jwt-secret-key',
      GITHUB_ACCESS_TOKEN: 'ghp-host-token',
      SSH_PRIVATE_KEY: 'pem-host-key',
      DB_PASSWORD: 'db-host-password',
      MYSQL_PASSWD: 'mysql-host-passwd',
      SLACK_AUTH_TOKEN: 'xoxb-host-auth',
      JIMUBOTS_TOKEN: 'jb-host-main-token',
      JIMUBOTS_WORKER_TOKEN: 'jb-host-worker-token',
    };
    const sanitized = programsPlugin.buildSanitizedChildEnv({
      hostEnv: mockHostEnv,
      explicitEnv: {
        OPENAI_API_KEY: 'sk-child-explicit-override',
        CHILD_EXPLICIT_VAR: 'allowed-value',
      },
    });
    assert.equal(sanitized.PATH, '/usr/bin');
    assert.equal(sanitized.NODE_ENV, 'production');
    assert.equal(sanitized.SAFE_RUNTIME_MODE, undefined, 'P0-b 严格白名单不应继承未登记的任意宿主环境变量');
    assert.equal(sanitized.OPENAI_API_KEY, 'sk-child-explicit-override', '程序显式声明的 env 必须放行');
    assert.equal(sanitized.CHILD_EXPLICIT_VAR, 'allowed-value');
    assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
    assert.equal(sanitized.FEISHU_APP_SECRET, undefined);
    assert.equal(sanitized.JWT_SECRET_KEY, undefined);
    assert.equal(sanitized.GITHUB_ACCESS_TOKEN, undefined);
    assert.equal(sanitized.SSH_PRIVATE_KEY, undefined);
    assert.equal(sanitized.DB_PASSWORD, undefined);
    assert.equal(sanitized.MYSQL_PASSWD, undefined);
    assert.equal(sanitized.SLACK_AUTH_TOKEN, undefined);
    assert.equal(sanitized.JIMUBOTS_TOKEN, undefined);
    assert.equal(sanitized.JIMUBOTS_WORKER_TOKEN, undefined);

    //M 3b. 真实 ProgramsService 子进程 spawn 验收：宿主进程注入密钥后，子进程收不到宿主密钥但能收到显式 env。
    const tmpDir = testTmp.createTestTempDir('jimu-v08037-programs-env-');
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    const prevJmbToken = process.env.JIMUBOTS_TOKEN;
    const prevDbPass = process.env.DB_PASSWORD;
    process.env.OPENAI_API_KEY = 'sk-leak-check-host-only';
    process.env.JIMUBOTS_TOKEN = 'jb-leak-check-host-only';
    process.env.DB_PASSWORD = 'db-leak-check-host-only';

    const probeScriptPath = path.join(tmpDir, 'dump-env.mjs');
    const dumpOutPath = path.join(tmpDir, 'child-env.json');
    fs.writeFileSync(
      probeScriptPath,
      [
        'import * as fs from "node:fs";',
        'const outPath = process.argv[2];',
        'const snapshot = {',
        '  OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,',
        '  JIMUBOTS_TOKEN: process.env.JIMUBOTS_TOKEN ?? null,',
        '  DB_PASSWORD: process.env.DB_PASSWORD ?? null,',
        '  EXPLICIT_CHILD_FLAG: process.env.EXPLICIT_CHILD_FLAG ?? null,',
        '  CUSTOM_API_KEY: process.env.CUSTOM_API_KEY ?? null,',
        '};',
        'fs.writeFileSync(outPath, JSON.stringify(snapshot), "utf8");',
        'setInterval(() => {}, 10000);',
      ].join('\n'),
      'utf8',
    );

    const commandYamlLine = [
      '    command: [',
      `${JSON.stringify(process.execPath)}, `,
      `${JSON.stringify(probeScriptPath)}, `,
      `${JSON.stringify(dumpOutPath)}]`,
    ].join('');
    const yamlText = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      '  token: "boss-programs-env-test"',
      'storage:',
      '  data_dir_name: jimubotsData',
      'plugins:',
      '  - programs',
      'programs:',
      '  - name: env-probe-child',
      '    title: Env Probe Child',
      '    mode: managed',
      '    enabled: true',
      '    auto_start: false',
      '    kill_on_exit: true',
      commandYamlLine,
      '    env:',
      '      EXPLICIT_CHILD_FLAG: "from-program-env"',
      '      CUSTOM_API_KEY: "explicit-allowed-key"',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'config.yaml'), yamlText, 'utf8');

    const jimu = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: yamlText,
      startHttp: false,
    });
    try {
      const snap = await jimu.ctx.programs.startProgram('env-probe-child');
      assert.equal(snap.status, 'running');
      const dumpedJson = await waitForNonEmptyFile({ filePath: dumpOutPath, timeoutMs: 5000 });
      const childObserved = JSON.parse(dumpedJson) as Record<string, string | null>;
      assert.equal(childObserved.OPENAI_API_KEY, null, '子进程严禁继承宿主 OPENAI_API_KEY');
      assert.equal(childObserved.JIMUBOTS_TOKEN, null, '子进程严禁继承宿主 JIMUBOTS_TOKEN');
      assert.equal(childObserved.DB_PASSWORD, null, '子进程严禁继承宿主 DB_PASSWORD');
      assert.equal(childObserved.EXPLICIT_CHILD_FLAG, 'from-program-env', '显式 program.env 必须注入子进程');
      assert.equal(childObserved.CUSTOM_API_KEY, 'explicit-allowed-key', '显式 program.env 敏感名键必须放行');
      await jimu.ctx.programs.stopProgram('env-probe-child');
    } finally {
      await jimu.close();
      if (prevOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      }
      if (prevOpenAiKey !== undefined) {
        process.env.OPENAI_API_KEY = prevOpenAiKey;
      }
      if (prevJmbToken === undefined) {
        delete process.env.JIMUBOTS_TOKEN;
      }
      if (prevJmbToken !== undefined) {
        process.env.JIMUBOTS_TOKEN = prevJmbToken;
      }
      if (prevDbPass === undefined) {
        delete process.env.DB_PASSWORD;
      }
      if (prevDbPass !== undefined) {
        process.env.DB_PASSWORD = prevDbPass;
      }
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. SQLite WAL 调优：初始化后 journal_mode=wal、cache_size=-16000 与 wal_autocheckpoint=1000 均生效', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08037-sqlite-wal-');
    const dbPath = path.join(tmpDir, 'data', 'wal-tuning.db');
    const driver = new sqliteDriverMod.SqliteDriver({
      dialect: 'sqlite',
      location: dbPath,
    });
    try {
      const journalRows = await driver.query<{ readonly journal_mode: string }>('PRAGMA journal_mode;');
      const fkRows = await driver.query<{ readonly foreign_keys: number }>('PRAGMA foreign_keys;');
      const busyRows = await driver.query<{ readonly timeout: number }>('PRAGMA busy_timeout;');
      const cacheRows = await driver.query<{ readonly cache_size: number }>('PRAGMA cache_size;');
      const checkpointRows = await driver.query<{ readonly wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint;');

      assert.equal(String(journalRows[0]?.journal_mode).toLowerCase(), 'wal');
      assert.equal(Number(fkRows[0]?.foreign_keys), 1);
      assert.equal(Number(busyRows[0]?.timeout), 5000);
      assert.equal(Number(cacheRows[0]?.cache_size), -16000);
      assert.equal(Number(checkpointRows[0]?.wal_autocheckpoint), 1000);
    } finally {
      await driver.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '5. P1-3/P1-4 回归：扩展敏感环境变量脱敏、Windows 大小写键去重、programs[].env 变更感知与超长密码快速拒止',
    async () => {
      //M 5a. 扩展敏感环境变量脱敏与 Windows 必需变量保留、宿主大小写重复键去重。
      const extendedHostEnv: NodeJS.ProcessEnv = {
        Path: 'mock-old-path',
        PATH: 'mock-system-bin',
        SystemRoot: 'mock-system-root',
        TEMP: 'mock-temp-dir',
        USERPROFILE: 'mock-user-profile',
        APPDATA: 'mock-appdata-roaming',
        COMSPEC: 'mock-comspec-shell',
        GITHUB_TOKEN: 'ghp_sensitive_token',
        NPM_TOKEN: 'npm_sensitive_token',
        HF_TOKEN: 'hf_sensitive_token',
        AWS_SECRET_ACCESS_KEY: 'aws_secret_value',
        DATABASE_URL: 'postgres://user:pass@localhost:5432/prod',
        REDIS_URL: 'redis://:secret@127.0.0.1:6379/0',
        GOOGLE_APPLICATION_CREDENTIALS: 'gcp-creds-file.json',
        SESSION_COOKIE: 'sid=secret_cookie',
      };
      const sanitized = programsPlugin.buildSanitizedChildEnv({
        hostEnv: extendedHostEnv,
      });

      assert.equal(sanitized.GITHUB_TOKEN, undefined);
      assert.equal(sanitized.NPM_TOKEN, undefined);
      assert.equal(sanitized.HF_TOKEN, undefined);
      assert.equal(sanitized.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(sanitized.DATABASE_URL, undefined);
      assert.equal(sanitized.REDIS_URL, undefined);
      assert.equal(sanitized.GOOGLE_APPLICATION_CREDENTIALS, undefined);
      assert.equal(sanitized.SESSION_COOKIE, undefined);

      assert.equal(sanitized.PATH, 'mock-system-bin');
      assert.equal(Object.prototype.hasOwnProperty.call(sanitized, 'Path'), false, '宿主大小写冲突旧键必须被清理');
      assert.equal(sanitized.SystemRoot, 'mock-system-root');
      assert.equal(sanitized.TEMP, 'mock-temp-dir');
      assert.equal(sanitized.USERPROFILE, 'mock-user-profile');
      assert.equal(sanitized.APPDATA, 'mock-appdata-roaming');
      assert.equal(sanitized.COMSPEC, 'mock-comspec-shell');

      const pathKeyCount = Object.keys(sanitized).filter((k) => k.toLowerCase() === 'path').length;
      assert.equal(pathKeyCount, 1);

      //M 5b. ProgramItemConfig.env 解析与 isSameLaunchConfig 变更检测（确保修改 env 触发热重载重启）。
      const parsedProgramsA = checks.checkProgramsConfig([
        {
          name: 'demo-worker',
          command: ['bun', 'run', 'worker.ts'],
          env: { WORKER_MODE: 'v1' },
        },
      ]);
      const parsedProgramsB = checks.checkProgramsConfig([
        {
          name: 'demo-worker',
          command: ['bun', 'run', 'worker.ts'],
          env: { WORKER_MODE: 'v2' },
        },
      ]);
      assert.deepEqual(parsedProgramsA[0]?.env, { WORKER_MODE: 'v1' });
      assert.equal(programsPlugin.isSameLaunchConfig(parsedProgramsA[0], parsedProgramsA[0]), true);
      assert.equal(programsPlugin.isSameLaunchConfig(parsedProgramsA[0], parsedProgramsB[0]), false);

      //M 5c. 超长口令（> 1024 字符）在 verifyPasswordAsync/verifyPassword 与 AuthService.login 中快速拒止，不进 scrypt。
      const validHash = await authPlugin.hashPasswordAsync('NormalPass#123');
      const hugePassword = 'A'.repeat(authPlugin.MAX_VERIFY_PASSWORD_LENGTH + 1);
      const startMs = Date.now();
      const asyncRejected = await authPlugin.verifyPasswordAsync(hugePassword, validHash);
      const syncRejected = authPlugin.verifyPassword(hugePassword, validHash);
      const elapsedMs = Date.now() - startMs;
      assert.equal(asyncRejected, false);
      assert.equal(syncRejected, false);
      assert.ok(elapsedMs < 200, `超长密码应直接短路拒止，实际耗时 ${String(elapsedMs)}ms`);

      const tmpDir = testTmp.createTestTempDir('jimu-v08037-auth-longpw-');
      const env = await createSearchTestEnv({ dataDir: tmpDir, bossToken: 'boss-longpw-tok' });
      try {
        await env.jimu.ctx.auth.createUser({
          username: 'longpw_user',
          password: 'NormalPass#123',
          role: 'member',
        });
        await assert.rejects(
          () =>
            env.jimu.ctx.auth.login({
              username: 'longpw_user',
              password: hugePassword,
              clientIp: '127.0.0.1',
            }),
          (err: unknown) => {
            return err instanceof authPlugin.AuthError
              && err.statusCode === 400
              && err.code === 'PASSWORD_TOO_LONG';
          },
        );
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
