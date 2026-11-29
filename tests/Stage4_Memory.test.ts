/**
 * Stage 4 轻量记忆底座（memory 插件）全量实测：
 * 1. put 新建（自动生成与显式 docId）及同 docId 幂等覆写升版（version 递增、保留 createdAt、索引同步更新）；
 * 2. search 中英文混合检索（2 字中文/多字中文/英文/混合/部分词缀/特殊符号转义）、scope 隔离与 tags 精准交集过滤；
 * 3. invalidate 软删除（记录 reason 与 invalidatedAt）：默认 search 不再返回，includeInvalidated: true 可查，再 put 可恢复激活；
 * 4. SEC-02 入库与返回双保险脱敏（标题/正文/标签/元数据/失效原因及 SQLite 底层行均无明文密钥残留）；
 * 5. VGR 外部接口（经 SEC-05 外链校验）：可用时走 vgr+fts5 多跳融合；离线/超时/HTTP 500/重定向无感降级到 SQLite FTS5；
 * 6. #762 schema_version Fail-Fast 守卫（空库建表、同版本重启不改时间戳、缺失版本表与版本不匹配均 Fail-Fast 零改库）；
 * 7. SEC-01 四条 HTTP 路由鉴权（远端无令牌 401、Bearer 令牌 200、本机 TCP 200、%2F 编码 docId 路由）；
 * 8. ctx.tools 3 工具（memory_put / memory_search / memory_invalidate）端到端会话闭环调用及 SEC-02 脱敏。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as dbDriver from '../src/plugins/db/drivers/DbDriver.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as dbSchema from '../src/plugins/db/Schema.ts';
import * as memoryPlugin from '../src/plugins/memory/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';

/** 源码仓库根目录（通过相对 import.meta.dirname 推导，严禁硬编码绝对路径）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 统一测试临时根目录：<repoRoot>/cache/test-tmp（严禁使用 os.tmpdir()）。 */
const TEST_TMP_ROOT = path.join(REPO_ROOT, 'cache', 'test-tmp');

/**
 * 在 <repoRoot>/cache/test-tmp 下创建唯一隔离临时数据目录。
 * @param prefix 临时目录前缀名。
 * @returns 创建好的隔离临时目录路径。
 */
function createMemoryTempDir(prefix: string): string {
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_TMP_ROOT, prefix));
}

/**
 * 构造挂载基础底座（db + workspaces + mock-echo + bots）的测试 YAML 配置。
 * @param token 可选远端 HTTP 鉴权令牌。
 * @returns YAML 配置文本。
 */
function buildStage4ConfigYaml(token: string = ''): string {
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
    'workspaces:',
    '  projA: proj_a',
    '  projB: proj_b',
    'bots:',
    '  - id: mem-bot',
    '    name: 记忆测试助手',
    '    model: mock/echo',
    '    system_prompt: 你是严谨的记忆测试助手',
    '    workspace: projA',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  ].join('\n');
}

/**
 * 构造已挂载 memory 插件（及可选 Fastify HTTP 服务）的隔离测试应用。
 * @param options 应用装配参数。
 * @returns 包含 jimu 实例、httpServer 与统一关闭函数。
 */
async function createStage4App(options: {
  readonly dataDir: string;
  readonly token?: string;
  readonly startHttp?: boolean;
  readonly memoryConfig?: memoryPlugin.MemoryPluginConfig;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildStage4ConfigYaml(options.token ?? ''),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    await jimu.ctx.plugin(memoryPlugin, options.memoryConfig);
    if (options.startHttp === true) {
      const serveOptions = checks.resolveServeStartupOptions(
        { host: '127.0.0.1', port: 0 },
        jimu.ctx.resources.config,
      );
      httpServer = new serverMod.JimuHttpServer(serveOptions);
      await jimu.ctx.serial('http/register', httpServer);
      await httpServer.start();
    }
  } catch (error: unknown) {
    if (httpServer !== undefined) {
      await httpServer.close();
    }
    await jimu.close();
    throw error;
  }

  return {
    jimu,
    httpServer,
    async close(): Promise<void> {
      if (httpServer !== undefined) {
        await httpServer.close();
      }
      await jimu.close();
    },
  };
}

/**
 * 启动本机回环临时 HTTP Mock VGR 服务（绑定 127.0.0.1:0），测试完毕即时关闭。
 * @param handler 请求处理回调。
 * @returns baseUrl、已收请求记录与关闭句柄。
 */
async function startMockVgrServer(
  handler: (
    routePath: string,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{ readonly path: string; readonly body: Record<string, unknown> }>;
  close(): Promise<void>;
}> {
  const requests: Array<{ readonly path: string; readonly body: Record<string, unknown> }> = [];
  const srv = http.createServer((req, res) => {
    res.setHeader('connection', 'close');
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const rawText = Buffer.concat(chunks).toString('utf8');
      let parsedBody: Record<string, unknown> = {};
      if (rawText.trim().length > 0) {
        try {
          const decoded: unknown = JSON.parse(rawText);
          if (checks.isRecord(decoded)) {
            parsedBody = decoded;
          }
        } catch {
          parsedBody = {};
        }
      }
      const routePath = req.url ?? '/';
      requests.push({ path: routePath, body: parsedBody });
      Promise.resolve(handler(routePath, parsedBody, res)).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
  });

  await new Promise<void>((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = srv.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Mock VGR 服务未能绑定回环端口');
  }

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    requests,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        srv.close(() => {
          resolve();
        });
        srv.closeAllConnections();
      });
    },
  };
}

/**
 * 只读检查 SQLite 文件，核实Fail-Fast失败时未写入或篡改表结构与 schema_version。
 * @param dbPath SQLite 文件路径。
 * @returns 只读元数据检查快照。
 */
async function inspectMemorySqliteReadonly(dbPath: string): Promise<{
  readonly hasSchemaVersion: boolean;
  readonly hasMemoryDocs: boolean;
  readonly schemaVersionRows: Array<{ component: string; version: number; updated_at: number }>;
}> {
  const roDrv = sqliteDriverMod.createSqliteDriver({
    dialect: 'sqlite',
    location: dbPath,
    readonly: true,
  });
  try {
    const hasSchemaVersion = await roDrv.tableExists('schema_version');
    const hasMemoryDocs = await roDrv.tableExists('memory_docs');
    let schemaVersionRows: Array<{ component: string; version: number; updated_at: number }> = [];
    if (hasSchemaVersion) {
      schemaVersionRows = await roDrv.query<{ component: string; version: number; updated_at: number }>(
        'SELECT component, version, updated_at FROM `schema_version` ORDER BY component;',
      );
    }
    return { hasSchemaVersion, hasMemoryDocs, schemaVersionRows };
  } finally {
    await roDrv.close();
  }
}

void test.describe('Stage 4：轻量记忆底座（memory 插件）全链路实测', () => {
  void test.it(
    'put 新建（自动/显式 docId）与同 docId 幂等覆写升版，及 get 查询',
    { timeout: 60_000 },
    async () => {
    const tmpDir = createMemoryTempDir('jimu-s4-mem-put-');
    const env = await createStage4App({ dataDir: tmpDir });

    try {
      const { memory } = env.jimu.ctx;

      //M 1. 省略 docId 自动生成主键，version=1，scope 默认 global。
      const autoDoc = await memory.put({
        title: '自动主键记忆',
        content: '默认全局偏好：中文交流与 EST 时区。',
        tags: ['preference', 'timezone'],
      });
      assert.equal(autoDoc.docId.startsWith('mem_'), true);
      assert.equal(autoDoc.created, true);
      assert.equal(autoDoc.version, 1);
      assert.equal(autoDoc.scope, 'global');
      assert.equal(autoDoc.status, 'active');
      assert.deepEqual(autoDoc.tags, ['preference', 'timezone']);

      //M 2. 显式 docId 新建，随后同 docId 覆写两次递增 version 至 3，保留首次 createdAt。
      const explicitDocId = 'proj/jimubots/arch-v2';
      const v1 = await memory.put({
        docId: explicitDocId,
        scope: 'workspace:projA',
        title: '架构拍板 V1',
        content: '早期版本采用四件套极简骨架与 SQLite 草案。',
        tags: ['arch', 'v1', 'arch'],
        source: 'boss',
        metadata: { phase: 1, priority: 'high' },
      });
      assert.equal(v1.docId, explicitDocId);
      assert.equal(v1.created, true);
      assert.equal(v1.version, 1);
      assert.deepEqual(v1.tags, ['arch', 'v1']);

      const v2 = await memory.put({
        docId: explicitDocId,
        scope: 'workspace:projA',
        title: '架构拍板 V2',
        content: '最终版收敛为 2 实体 + 1 轻资产 Memory，优先 FTS5 并预留 VGR。',
        tags: ['arch', 'v08'],
        source: 'boss',
        metadata: { phase: 2, owner: 'memory-team' },
      });
      assert.equal(v2.created, false);
      assert.equal(v2.version, 2);
      assert.equal(v2.createdAt, v1.createdAt);
      assert.equal(v2.updatedAt >= v1.updatedAt, true);
      assert.deepEqual(v2.tags, ['arch', 'v08']);
      assert.deepEqual(v2.metadata, { phase: 2, owner: 'memory-team' });

      const v3 = await memory.put({
        docId: explicitDocId,
        scope: 'workspace:projA',
        title: '架构拍板 V2 定稿',
        content: '定稿版新增 Tag 精准索引与 SEC-02 脱敏保障。',
        tags: ['arch', 'v08', 'final'],
        source: 'boss',
        meta: { phase: 2, finalized: true },
      });
      assert.equal(v3.version, 3);
      assert.equal(v3.created, false);
      assert.deepEqual(v3.metadata, { phase: 2, finalized: true });

      //M 3. get 按 docId 读取最新记录，且旧版 tags/文本不再残留命中。
      const fetched = await memory.get({ docId: explicitDocId });
      assert.notEqual(fetched, undefined);
      assert.equal(fetched?.version, 3);
      assert.equal(fetched?.title, '架构拍板 V2 定稿');

      const oldTagSearch = await memory.search({ tags: ['v1'], scope: 'workspace:projA' });
      assert.equal(oldTagSearch.total, 0);

      const newContentSearch = await memory.search({ query: '精准索引', scope: 'workspace:projA' });
      assert.equal(newContentSearch.total, 1);
      assert.equal(newContentSearch.items[0]?.docId, explicitDocId);

      const missing = await memory.get({ docId: 'not/exists/doc' });
      assert.equal(missing, undefined);
    } finally {
      await env.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void test.it(
    'search 中英文关键词、部分词缀、特殊符号安全转义、scope 隔离与 tags 精准交集过滤',
    { timeout: 60_000 },
    async () => {
    const tmpDir = createMemoryTempDir('jimu-s4-mem-search-');
    const env = await createStage4App({ dataDir: tmpDir });

    try {
      const { memory } = env.jimu.ctx;

      await memory.put({
        docId: 'projA/fts5-design',
        scope: 'workspace:projA',
        title: 'JimuBots 轻量记忆底座',
        content: '采用 SQLite FTS5 unicode61 中英文分词与 Tag 精准索引实现毫秒召回。',
        tags: ['arch', 'fts5', 'memory'],
      });
      await memory.put({
        docId: 'projA/subtag-check',
        scope: 'workspace:projA',
        title: '子串标签边界校验',
        content: '测试标签 architecture 不会误命中精确标签 arch。',
        tags: ['architecture', 'v08'],
      });
      await memory.put({
        docId: 'projB/isolated-secret-rule',
        scope: 'workspace:projB',
        title: '项目 B 独立规则',
        content: 'JimuBots 轻量记忆底座在项目 B 的隔离规则，不能泄漏给项目 A。',
        tags: ['arch', 'fts5'],
      });
      await memory.put({
        docId: 'bot/alpha/style',
        scope: 'bot:alpha',
        title: 'Alpha 回复风格',
        content: '使用 AI 技术总结与中文短句回答。',
        tags: ['style'],
      });

      //M 1. 2 字中文关键词检索（验证 unicode61 + 汉字分词对短中文 100% 命中且不误命中颠倒字序）。
      const zhShort = await memory.search({ query: '记忆', scope: 'workspace:projA' });
      assert.equal(zhShort.engine, 'fts5');
      assert.equal(zhShort.degraded, false);
      assert.equal(zhShort.total, 1);
      assert.equal(zhShort.items[0]?.docId, 'projA/fts5-design');

      //M 2. 中英文混合关键词 + 2 字英文 "AI" + 英文前缀子串 "jimu"（LIKE 兜底）。
      const mixedRes = await memory.search({ query: 'JimuBots 记忆', scope: 'workspace:projA' });
      assert.equal(mixedRes.total, 1);
      assert.equal(mixedRes.items[0]?.docId, 'projA/fts5-design');

      const aiRes = await memory.search({ query: 'AI', scope: 'bot:alpha' });
      assert.equal(aiRes.total, 1);
      assert.equal(aiRes.items[0]?.docId, 'bot/alpha/style');

      const prefixRes = await memory.search({ query: 'Jimu', scope: 'workspace:projA' });
      assert.equal(prefixRes.total, 1);
      assert.equal(prefixRes.items[0]?.docId, 'projA/fts5-design');

      //M 3. scope 严格隔离校验：workspace:projA 不应捞到 workspace:projB。
      const crossScopeRes = await memory.search({ query: '隔离规则', scope: 'workspace:projA' });
      assert.equal(crossScopeRes.total, 0);

      const projBRes = await memory.search({ query: '隔离规则', scope: 'workspace:projB' });
      assert.equal(projBRes.total, 1);
      assert.equal(projBRes.items[0]?.docId, 'projB/isolated-secret-rule');

      //M 4. tags 精准过滤：tags=['arch'] 仅命中含 'arch' 的文档，不误命中 'architecture'。
      const exactTagRes = await memory.search({ tags: ['arch'], scope: 'workspace:projA' });
      assert.equal(exactTagRes.total, 1);
      assert.equal(exactTagRes.items[0]?.docId, 'projA/fts5-design');

      const multiTagRes = await memory.search({ tags: ['arch', 'fts5'], scope: 'workspace:projA' });
      assert.equal(multiTagRes.total, 1);

      const emptyIntersectRes = await memory.search({ tags: ['arch', 'nonexistent'], scope: 'workspace:projA' });
      assert.equal(emptyIntersectRes.total, 0);

      //M 5. limit 限制与对抗 FTS5 语法特殊字符查询零崩溃。
      const limitedRes = await memory.search({ limit: 2 });
      assert.equal(limitedRes.items.length, 2);

      const adversarialRes = await memory.search({ query: 'OR AND NOT * () : "hack" %_\\' });
      assert.equal(adversarialRes.ok, true);
      assert.equal(adversarialRes.total, 0);
    } finally {
      await env.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void test.it(
    'invalidate 逻辑失效后默认搜不到、includeInvalidated: true 可查，且可重新 put 覆写恢复',
    { timeout: 60_000 },
    async () => {
    const tmpDir = createMemoryTempDir('jimu-s4-mem-inv-');
    const env = await createStage4App({ dataDir: tmpDir });

    try {
      const { memory } = env.jimu.ctx;
      const docId = 'proj/jimubots/deprecated-rule';

      await memory.put({
        docId,
        scope: 'global',
        title: '旧版同步策略',
        content: '旧结论：定时全量覆盖 config.yaml。',
        tags: ['policy', 'legacy'],
      });

      const beforeInv = await memory.search({ query: '旧结论' });
      assert.equal(beforeInv.total, 1);

      const invRes = await memory.invalidate({
        docId,
        reason: '已被原子配置热更新取代',
      });
      assert.equal(invRes.ok, true);
      assert.equal(invRes.found, true);
      assert.equal(invRes.status, 'invalidated');
      assert.equal(invRes.invalidatedReason, '已被原子配置热更新取代');
      assert.equal((invRes.invalidatedAt ?? 0) > 0, true);

      //M 默认 search 不返回已失效文档，includeInvalidated: true 可正常查出。
      const afterInvDefault = await memory.search({ query: '旧结论' });
      assert.equal(afterInvDefault.total, 0);

      const afterInvIncluded = await memory.search({ query: '旧结论', includeInvalidated: true });
      assert.equal(afterInvIncluded.total, 1);
      assert.equal(afterInvIncluded.items[0]?.status, 'invalidated');
      assert.equal(afterInvIncluded.items[0]?.invalidatedReason, '已被原子配置热更新取代');

      //M get 默认可查失效详情，includeInvalidated: false 时返回 undefined。
      const gotDetail = await memory.get({ docId });
      assert.equal(gotDetail?.status, 'invalidated');
      const gotActiveOnly = await memory.get({ docId, includeInvalidated: false });
      assert.equal(gotActiveOnly, undefined);

      //M 同 docId 重新 put 可覆写升版并恢复为 active。
      const revived = await memory.put({
        docId,
        scope: 'global',
        title: '新版配置策略',
        content: '新结论：经 /api/settings/reload 原子预校验写盘。',
        tags: ['policy', 'v08'],
      });
      assert.equal(revived.status, 'active');
      assert.equal(revived.version, 2);
      assert.equal(revived.invalidatedAt, null);
      assert.equal(revived.invalidatedReason, null);

      const afterRevive = await memory.search({ query: '新结论' });
      assert.equal(afterRevive.total, 1);

      const missingInv = await memory.invalidate({ docId: 'nonexistent-doc', reason: 'test' });
      assert.equal(missingInv.ok, false);
      assert.equal(missingInv.found, false);
    } finally {
      await env.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void test.it(
    'SEC-02 记忆入库与出库敏感密钥自动脱敏（含底层 SQLite 原始行与 FTS5 索引零泄漏）',
    { timeout: 60_000 },
    async () => {
    const tmpDir = createMemoryTempDir('jimu-s4-mem-sec02-');
    const env = await createStage4App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const secrets = [
        'sk-live-secret-alpha-999999',
        'bearer-jwt-secret-888888',
        'scrypt$secret-hash-777777',
        'sha256-secret-hash-666666',
        'app-secret-value-555555',
        'client-secret-value-444444',
        'inline-api-key-333333',
      ];

      const written = await ctx.memory.put({
        docId: 'sec02/audit-doc',
        scope: 'global',
        title: `鉴权说明 token=${secrets[1]}`,
        content: [
          `主密钥：${secrets[0]}`,
          `配置行：api_key=${secrets[6]} Authorization: Bearer ${secrets[1]}`,
          `密码哈希：password_scrypt=${secrets[2]} password_sha256=${secrets[3]}`,
          `内联 JSON：{"app_secret":"${secrets[4]}","note":"保留可用说明"}`,
        ].join('\n'),
        tags: [`api_key=${secrets[6]}`, 'security-audit'],
        source: `Bearer ${secrets[1]}`,
        metadata: {
          region: 'us-east',
          api_key: secrets[0],
          password_scrypt: secrets[2],
          password_sha256: secrets[3],
          nested: {
            clientSecret: secrets[5],
            authorization: `Bearer ${secrets[1]}`,
          },
        },
      });

      assert.equal(written.metadata.region, 'us-east');
      assert.equal(written.metadata.api_key, '***');
      assert.equal(written.metadata.password_scrypt, '***');
      assert.equal(written.metadata.password_sha256, '***');
      assert.equal(written.content.includes('保留可用说明'), true);
      assert.equal(written.content.includes('api_key=***'), true);
      assert.equal(written.content.includes('Bearer ***'), true);

      const invRes = await ctx.memory.invalidate({
        docId: 'sec02/audit-doc',
        reason: `轮换撤销旧密钥 token=${secrets[1]}`,
      });
      assert.equal(invRes.invalidatedReason?.includes('token=***'), true);

      const queried = await ctx.memory.search({ query: '保留可用说明', includeInvalidated: true });
      const fetched = await ctx.memory.get({ docId: 'sec02/audit-doc' });
      const rawDocs = await ctx.db.query<Record<string, unknown>>(
        'SELECT * FROM `memory_docs` WHERE `doc_id` = ?',
        ['sec02/audit-doc'],
      );
      const rawFts = await ctx.db.query<Record<string, unknown>>(
        'SELECT * FROM `memory_docs_fts` WHERE `doc_id` = ?',
        ['sec02/audit-doc'],
      );

      const combinedDump = [
        JSON.stringify(written),
        JSON.stringify(invRes),
        JSON.stringify(queried),
        JSON.stringify(fetched),
        JSON.stringify(rawDocs),
        JSON.stringify(rawFts),
      ].join('\n');

      for (const secret of secrets) {
        assert.equal(combinedDump.includes(secret), false, `检测到未脱敏密钥泄漏：${secret}`);
      }
    } finally {
      await env.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void test.it(
    'VGR 多跳检索可用走 vgr+fts5，离线/超时/HTTP500/重定向优雅降级 FTS5，及 SEC-05 SSRF 拦截',
    { timeout: 60_000 },
    async () => {
    const tmpDirLive = createMemoryTempDir('jimu-s4-vgr-live-');
    const tmpDirOffline = createMemoryTempDir('jimu-s4-vgr-off-');
    const capturedWarnings: string[] = [];
    const originalWarn = console.warn;

    const mockVgr = await startMockVgrServer((routePath, body, res) => {
      res.setHeader('content-type', 'application/json');
      if (routePath === '/v1/ingest' || routePath === '/v1/remove') {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (routePath === '/v1/search') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            hits: [
              {
                docId: 'proj/vgr-hop-1',
                scope: 'workspace:projA',
                title: 'VGR 多跳推理命中',
                content: '通过实体消歧关联到部署架构结论。',
                tags: ['graph'],
                score: 9.5,
                hops: body.hops ?? 2,
                relations: ['JimuBots->USES->VGR', 'VGR->LINKS->部署架构'],
              },
              {
                docId: 'proj/invalidated-local',
                scope: 'workspace:projA',
                title: '本地已废止但 VGR 残留条目',
                content: '应当被本地 status=invalidated 拦截。',
                tags: ['graph'],
                score: 10,
              },
              {
                docId: 'proj/other-scope-vgr',
                scope: 'workspace:projB',
                title: '跨隔离域条目',
                content: '应当被 scope 过滤拦截。',
                tags: ['graph'],
                score: 10,
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    const slowVgr = await startMockVgrServer(async (_routePath, _body, res) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 300);
      });
      if (!res.writableEnded) {
        res.statusCode = 200;
        res.end(JSON.stringify({ hits: [] }));
      }
    });

    //M 启动一个只占用临时端口并立刻关闭的 server 以稳定获得不可达端口。
    const deadVgr = await startMockVgrServer((_p, _b, res) => {
      res.end('{}');
    });
    const deadEndpoint = deadVgr.baseUrl;
    await deadVgr.close();

    try {
      console.warn = (...args: unknown[]): void => {
        capturedWarnings.push(args.map((entry) => String(entry)).join(' '));
      };

      //M 1. VGR 在线联调：put 同步 /v1/ingest、search 走 vgr+fts5 多跳融合并过滤失效与越域文档。
      const liveEnv = await createStage4App({
        dataDir: tmpDirLive,
        memoryConfig: { vgrEndpoint: mockVgr.baseUrl, vgrTimeoutMs: 1000 },
      });
      try {
        const putOk = await liveEnv.jimu.ctx.memory.put({
          docId: 'proj/local-fts',
          scope: 'workspace:projA',
          title: '本地记忆',
          content: '部署架构依赖本地 FTS5 与外挂图谱协同。',
          tags: ['graph'],
        });
        assert.equal(putOk.vgrSynced, true);
        assert.equal(mockVgr.requests.some((reqItem) => reqItem.path === '/v1/ingest'), true);

        await liveEnv.jimu.ctx.memory.put({
          docId: 'proj/invalidated-local',
          scope: 'workspace:projA',
          title: '待废止条',
          content: '测试废止隔离。',
          tags: ['graph'],
        });
        await liveEnv.jimu.ctx.memory.invalidate({ docId: 'proj/invalidated-local', reason: '过期' });
        assert.equal(mockVgr.requests.some((reqItem) => reqItem.path === '/v1/remove'), true);

        const vgrSearchRes = await liveEnv.jimu.ctx.memory.search({
          query: '部署架构',
          scope: 'workspace:projA',
          hops: 2,
        });
        assert.equal(vgrSearchRes.ok, true);
        assert.equal(vgrSearchRes.engine, 'vgr+fts5');
        assert.equal(vgrSearchRes.degraded, false);

        const hitIds = vgrSearchRes.items.map((item) => item.docId);
        assert.equal(hitIds.includes('proj/vgr-hop-1'), true);
        assert.equal(hitIds.includes('proj/local-fts'), true);
        assert.equal(hitIds.includes('proj/invalidated-local'), false);
        assert.equal(hitIds.includes('proj/other-scope-vgr'), false);

        const vgrHit = vgrSearchRes.items.find((item) => item.docId === 'proj/vgr-hop-1');
        assert.equal(vgrHit?.matchSource, 'vgr');
        assert.equal(vgrHit?.hopsUsed, 2);
        assert.deepEqual(vgrHit?.graphRelations, ['JimuBots->USES->VGR', 'VGR->LINKS->部署架构']);

        //M 2. 显式校验 SEC-05 外链防 SSRF：云元数据、运维端口、file://、账密与单次覆盖均阻断。
        assert.throws(
          () => liveEnv.jimu.ctx.memory.setVgrEndpoint('http://169.254.169.254/latest/meta-data'),
          /SEC-05/u,
        );
        assert.throws(() => liveEnv.jimu.ctx.memory.setVgrEndpoint('http://127.0.0.1:30186'), /SEC-05/u);
        await assert.rejects(
          () => liveEnv.jimu.ctx.memory.search({ query: '部署', vgrEndpoint: 'file:///etc/passwd' }),
          /SEC-05/u,
        );
        await assert.rejects(
          () => liveEnv.jimu.ctx.memory.search({ query: '部署', vgrEndpoint: 'https://user:pass@example.com' }),
          /SEC-05/u,
        );
      } finally {
        await liveEnv.close();
      }

      //M 3. VGR 离线（连接拒绝）与 VGR 超时（slowVgr > vgrTimeoutMs）：零抛错自动无感降级 SQLite FTS5。
      const offlineEnv = await createStage4App({
        dataDir: tmpDirOffline,
        memoryConfig: { vgrEndpoint: deadEndpoint, vgrTimeoutMs: 60 },
      });
      try {
        const putDegraded = await offlineEnv.jimu.ctx.memory.put({
          docId: 'offline/doc-1',
          scope: 'global',
          title: '降级可用测试',
          content: '即使 VGR 离线，本地 SQLite FTS5 仍正常入库与检索。',
          tags: ['resilient'],
        });
        assert.equal(putDegraded.vgrSynced, false);
        assert.equal(putDegraded.version, 1);

        const searchOffline = await offlineEnv.jimu.ctx.memory.search({ query: '无感降级' });
        assert.equal(searchOffline.ok, true);
        assert.equal(searchOffline.engine, 'fts5');
        assert.equal(searchOffline.degraded, true);
        assert.equal((searchOffline.warning ?? '').length > 0, true);

        const searchLocalHit = await offlineEnv.jimu.ctx.memory.search({ query: '离线' });
        assert.equal(searchLocalHit.engine, 'fts5');
        assert.equal(searchLocalHit.degraded, true);
        assert.equal(searchLocalHit.total, 1);
        assert.equal(searchLocalHit.items[0]?.docId, 'offline/doc-1');

        //M 切换至超慢 VGR 端点，验证超时后同样无感降级为 FTS5。
        offlineEnv.jimu.ctx.memory.setVgrEndpoint(slowVgr.baseUrl);
        const searchTimeout = await offlineEnv.jimu.ctx.memory.search({ query: '离线' });
        assert.equal(searchTimeout.engine, 'fts5');
        assert.equal(searchTimeout.degraded, true);
        assert.equal(searchTimeout.total, 1);
        assert.equal(capturedWarnings.some((line) => line.includes('[降级告警:memory]')), true);

        //M 切换至 302 重定向至云元数据的恶意 VGR 端点，验证 SEC-05 阻断重定向并安全降级 FTS5。
        const redirectVgr = await startMockVgrServer((_p, _b, res) => {
          res.statusCode = 302;
          res.setHeader('location', 'http://169.254.169.254/latest/meta-data');
          res.end();
        });
        try {
          offlineEnv.jimu.ctx.memory.setVgrEndpoint(redirectVgr.baseUrl);
          const searchRedirect = await offlineEnv.jimu.ctx.memory.search({ query: '离线' });
          assert.equal(searchRedirect.engine, 'fts5');
          assert.equal(searchRedirect.degraded, true);
          assert.match(searchRedirect.warning ?? '', /SEC-05/u);
          assert.equal(searchRedirect.total, 1);
        } finally {
          await redirectVgr.close();
        }
      } finally {
        await offlineEnv.close();
      }
    } finally {
      console.warn = originalWarn;
      await mockVgr.close();
      await slowVgr.close();
      fs.rmSync(tmpDirLive, { recursive: true, force: true });
      fs.rmSync(tmpDirOffline, { recursive: true, force: true });
    }
  });

  void test.it(
    '#762 schema_version 守卫：空库建表、同版本重启不改时间戳、缺失与不匹配 Fail-Fast 零篡改',
    { timeout: 60_000 },
    async () => {
    const tmpFresh = createMemoryTempDir('jimu-s4-sv-fresh-');
    const tmpLegacy = createMemoryTempDir('jimu-s4-sv-legacy-');
    const tmpMismatch = createMemoryTempDir('jimu-s4-sv-mismatch-');

    try {
      //M 1. 全新空库建最新版 memory 表并写 schema_version=1。
      let initialUpdatedAt = 0;
      const env1 = await createStage4App({ dataDir: tmpFresh });
      try {
        const ver1 = await env1.jimu.ctx.db.getSchemaVersion(memoryPlugin.MEMORY_SCHEMA_COMPONENT);
        assert.equal(ver1?.version, 1);
        initialUpdatedAt = ver1?.updatedAt ?? 0;
        assert.equal(initialUpdatedAt > 0, true);
        const hasDocsTable = await env1.jimu.ctx.db.tableExists('memory_docs');
        const hasTagsTable = await env1.jimu.ctx.db.tableExists('memory_doc_tags');
        const hasFtsTable = await env1.jimu.ctx.db.tableExists('memory_docs_fts');
        assert.equal(hasDocsTable, true);
        assert.equal(hasTagsTable, true);
        assert.equal(hasFtsTable, true);

        await env1.jimu.ctx.memory.put({
          docId: 'sv/persist-1',
          content: '重启后持久化检索验证文本。',
          tags: ['persist'],
        });
      } finally {
        await env1.close();
      }

      //M 2. 同版本重启：不覆写 updatedAt，既有记忆与 FTS5 索引完整保留。
      const env2 = await createStage4App({ dataDir: tmpFresh });
      try {
        const ver2 = await env2.jimu.ctx.db.getSchemaVersion(memoryPlugin.MEMORY_SCHEMA_COMPONENT);
        assert.equal(ver2?.version, 1);
        assert.equal(ver2?.updatedAt, initialUpdatedAt);

        const foundAfterRestart = await env2.jimu.ctx.memory.search({ query: '持久化检索' });
        assert.equal(foundAfterRestart.total, 1);
        assert.equal(foundAfterRestart.items[0]?.docId, 'sv/persist-1');
      } finally {
        await env2.close();
      }

      //M 3. 构造已存在 memory_docs 旧表但无 schema_version 的老库 -> 必 Fail-Fast 且零修改。
      const legacyDbPath = path.join(tmpLegacy, 'data', 'jimubots.db');
      const legacyDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: legacyDbPath });
      try {
        const memoryDdl = dbDriver.resolveDialectSql(memoryPlugin.MEMORY_LATEST_DDL, 'sqlite');
        await legacyDrv.executeDdl(memoryDdl);
      } finally {
        await legacyDrv.close();
      }

      const appLegacy = await mainMod.createApp({
        dataDir: tmpLegacy,
        configYaml: buildStage4ConfigYaml(),
        plugins: ['db'],
        startHttp: false,
      });
      try {
        let legacyErr = '';
        try {
          await appLegacy.ctx.plugin(memoryPlugin);
        } catch (err: unknown) {
          if (err instanceof Error) {
            legacyErr = err.message;
          }
        }
        assert.match(legacyErr, /Fail-Fast|schema_version/iu);
      } finally {
        await appLegacy.close();
      }

      const legacyReadonly = await inspectMemorySqliteReadonly(legacyDbPath);
      assert.equal(legacyReadonly.hasMemoryDocs, true);
      assert.equal(legacyReadonly.hasSchemaVersion, false);

      //M 4. 构造 schema_version 版本不匹配（v2 vs 期望 v1）-> 必 Fail-Fast 且不覆写库版本。
      const mismatchDbPath = path.join(tmpMismatch, 'data', 'jimubots.db');
      const mismatchDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: mismatchDbPath });
      try {
        const memoryDdl = dbDriver.resolveDialectSql(memoryPlugin.MEMORY_LATEST_DDL, 'sqlite');
        await mismatchDrv.executeDdl(memoryDdl);
        const svDdl = dbDriver.resolveDialectSql(dbSchema.SCHEMA_VERSION_DDL, 'sqlite');
        await mismatchDrv.executeDdl(svDdl);
        await mismatchDrv.upsert(
          dbSchema.schemaVersionTable,
          { component: 'memory', version: 2, updatedAt: 777777 },
          'component',
          ['version', 'updatedAt'],
        );
      } finally {
        await mismatchDrv.close();
      }

      const appMismatch = await mainMod.createApp({
        dataDir: tmpMismatch,
        configYaml: buildStage4ConfigYaml(),
        startHttp: false,
      });
      try {
        let mismatchErr = '';
        try {
          await appMismatch.ctx.plugin(memoryPlugin);
        } catch (err: unknown) {
          if (err instanceof Error) {
            mismatchErr = err.message;
          }
        }
        assert.match(mismatchErr, /v2/u);
        assert.match(mismatchErr, /v1/u);
      } finally {
        await appMismatch.close();
      }

      const mismatchReadonly = await inspectMemorySqliteReadonly(mismatchDbPath);
      const memoryVerRow = mismatchReadonly.schemaVersionRows.find((row) => row.component === 'memory');
      assert.deepEqual(memoryVerRow, { component: 'memory', version: 2, updated_at: 777777 });
    } finally {
      fs.rmSync(tmpFresh, { recursive: true, force: true });
      fs.rmSync(tmpLegacy, { recursive: true, force: true });
      fs.rmSync(tmpMismatch, { recursive: true, force: true });
    }
  });

  void test.it(
    'SEC-01 四条 HTTP 路由鉴权：远端无令牌 401、Bearer 200、本机 TCP 200 与 %2F docId 读写',
    { timeout: 60_000 },
    async () => {
    const tmpDir = createMemoryTempDir('jimu-s4-http-sec01-');
    const token = 'stage4-memory-bearer-999';
    const env = await createStage4App({ dataDir: tmpDir, token, startHttp: true });

    try {
      const server = env.httpServer;
      assert.notEqual(server, undefined);
      const fastifyApp = server!.getFastify();
      const slashDocId = 'proj/jimubots/arch-v2';
      const encodedDocId = encodeURIComponent(slashDocId);

      //M 1. 远端未携带令牌访问全部 4 条路由 -> 统一 401 SEC-01。
      const remoteChecks = await Promise.all([
        fastifyApp.inject({ method: 'GET', url: '/api/memory/search?query=test', remoteAddress: '203.0.113.88' }),
        fastifyApp.inject({ method: 'GET', url: `/api/memory/${encodedDocId}`, remoteAddress: '203.0.113.88' }),
        fastifyApp.inject({
          method: 'POST',
          url: '/api/memory/put',
          remoteAddress: '203.0.113.88',
          payload: { docId: slashDocId, content: 'denied' },
        }),
        fastifyApp.inject({
          method: 'POST',
          url: '/api/memory/invalidate',
          remoteAddress: '203.0.113.88',
          payload: { docId: slashDocId, reason: 'denied' },
        }),
      ]);
      for (const deniedRes of remoteChecks) {
        assert.equal(deniedRes.statusCode, 401);
        const deniedBody = deniedRes.json<{ ok: boolean; code: string }>();
        assert.equal(deniedBody.ok, false);
        assert.equal(deniedBody.code, 'SEC-01');
      }

      //M 2. 远端携带 Bearer 令牌 -> 200 放行完成 put -> get(%2F) -> search -> invalidate 全流程。
      const authHeaders = { authorization: `Bearer ${token}` };
      const putRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/memory/put',
        remoteAddress: '203.0.113.88',
        headers: authHeaders,
        payload: {
          docId: slashDocId,
          scope: 'workspace:projA',
          title: 'HTTP 记忆写入',
          content: '经 Bearer 鉴权写入带斜杠主键的架构记忆 api_key=sk-remote-hidden-1234。',
          tags: ['http', 'arch'],
        },
      });
      assert.equal(putRes.statusCode, 200);
      const putJson = putRes.json<{ ok: boolean; created: boolean; doc: memoryPlugin.MemoryDocument }>();
      assert.equal(putJson.ok, true);
      assert.equal(putJson.created, true);
      assert.equal(putJson.doc.docId, slashDocId);
      assert.equal(putJson.doc.content.includes('sk-remote-hidden-1234'), false);
      assert.equal(putJson.doc.content.includes('api_key=***'), true);

      const getRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/memory/${encodedDocId}`,
        remoteAddress: '203.0.113.88',
        headers: authHeaders,
      });
      assert.equal(getRes.statusCode, 200);
      const getJson = getRes.json<{ ok: boolean; doc: memoryPlugin.MemoryDocument }>();
      assert.equal(getJson.doc.docId, slashDocId);

      const searchRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/memory/search?query=%E6%9E%B6%E6%9E%84&scope=workspace%3AprojA&tags=http,arch',
        remoteAddress: '203.0.113.88',
        headers: authHeaders,
      });
      assert.equal(searchRes.statusCode, 200);
      const searchJson = searchRes.json<memoryPlugin.MemorySearchResult>();
      assert.equal(searchJson.total, 1);
      assert.equal(searchJson.items[0]?.docId, slashDocId);

      //M 3. 本机真实 TCP fetch 免令牌放行与 400/404 边界校验。
      const port = server!.getPort();
      const baseUrl = `http://127.0.0.1:${String(port)}`;
      const closeHeaders = { connection: 'close', 'content-type': 'application/json' };

      const localInvRes = await fetch(`${baseUrl}/api/memory/invalidate`, {
        method: 'POST',
        headers: closeHeaders,
        body: JSON.stringify({ docId: slashDocId, reason: '本机接口废止' }),
      });
      assert.equal(localInvRes.status, 200);
      const localInvJson = (await localInvRes.json()) as { ok: boolean; status: string };
      assert.equal(localInvJson.ok, true);
      assert.equal(localInvJson.status, 'invalidated');

      const localSearchAfterInv = await fetch(`${baseUrl}/api/memory/search?query=Bearer`, {
        headers: { connection: 'close' },
      });
      assert.equal(localSearchAfterInv.status, 200);
      const localSearchJson = (await localSearchAfterInv.json()) as memoryPlugin.MemorySearchResult;
      assert.equal(localSearchJson.total, 0);

      const badPutRes = await fetch(`${baseUrl}/api/memory/put`, {
        method: 'POST',
        headers: closeHeaders,
        body: JSON.stringify({ docId: 'bad', content: '' }),
      });
      assert.equal(badPutRes.status, 400);

      const badSearchRes = await fetch(`${baseUrl}/api/memory/search?limit=notnum`, {
        headers: { connection: 'close' },
      });
      assert.equal(badSearchRes.status, 400);

      const missingGetRes = await fetch(`${baseUrl}/api/memory/does-not-exist`, {
        headers: { connection: 'close' },
      });
      assert.equal(missingGetRes.status, 404);
    } finally {
      await env.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void test.it(
    'ctx.tools 3 工具（memory_put / memory_search / memory_invalidate）端到端会话调用与 SEC-02 脱敏',
    { timeout: 60_000 },
    async () => {
    const tmpDir = createMemoryTempDir('jimu-s4-mem-tools-');
    const env = await createStage4App({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const frontTools = ctx.tools.listForKind('front').map((tool) => tool.name);
      assert.equal(frontTools.includes('memory_put'), true);
      assert.equal(frontTools.includes('memory_search'), true);
      assert.equal(frontTools.includes('memory_invalidate'), true);

      //M 1. 直接验证缺少必填参数拦截与直接 tools.execute 调用。
      const directSession = ctx.sessions.create({ id: 'ses_mem_tool_direct', kind: 'front', model: 'mock/echo' });
      const missingContentOutcome = await ctx.tools.execute(
        { id: 'call_bad_1', name: 'memory_put', arguments: { scope: 'global' } },
        directSession,
        new AbortController().signal,
      );
      assert.equal(missingContentOutcome.isError, true);

      //M 2. 在真实 Session.run() 会话循环中依次调度 memory_put -> memory_search -> memory_invalidate 闭环。
      const toolDocId = 'tool/e2e/memory-1';
      const secretToken = 'sk-tool-secret-leak-prevent-001';
      ctx.on('session/before-model', (req) => {
        if (req.session.row.id !== 'ses_mem_e2e_loop') return;

        const step = req.session.row.steps;
        if (step === 1) {
          req.answer = {
            text: '写入记忆',
            toolCalls: [
              {
                id: 'tc_put',
                name: 'memory_put',
                arguments: {
                  docId: toolDocId,
                  scope: 'workspace:projA',
                  title: '工具写入规则',
                  content: `智能体沉淀规范，注意拦截敏感键值 token=${secretToken} 与 ${secretToken}`,
                  tags: ['agent', 'tool'],
                  metadata: { api_key: secretToken, safeFlag: true },
                },
              },
            ],
          };
          return;
        }
        if (step === 2) {
          req.answer = {
            text: '检索刚写入的记忆',
            toolCalls: [
              {
                id: 'tc_search',
                name: 'memory_search',
                arguments: {
                  query: '沉淀规范',
                  scope: 'workspace:projA',
                  tags: ['agent'],
                },
              },
            ],
          };
          return;
        }
        if (step === 3) {
          req.answer = {
            text: '标记失效',
            toolCalls: [
              {
                id: 'tc_inv',
                name: 'memory_invalidate',
                arguments: {
                  docId: toolDocId,
                  reason: '端到端验证完成后作废',
                },
              },
            ],
          };
          return;
        }
        req.answer = {
          text: 'memory 工具闭环执行完毕',
          toolCalls: [],
        };
      });

      const loopSession = ctx.sessions.create({ id: 'ses_mem_e2e_loop', kind: 'front', model: 'mock/echo' });
      loopSession.send('开始执行记忆工具三连闭环');
      const finalRow = await loopSession.run();
      assert.equal(finalRow.state, 'done');
      assert.equal(finalRow.reply, 'memory 工具闭环执行完毕');

      //M 3. 核验工具执行结果消息均已完成 SEC-02 脱敏且最终状态为 invalidated。
      const toolResults = loopSession.messages.filter((msg) => msg.role === 'toolResult');
      assert.equal(toolResults.length, 3);
      for (const msg of toolResults) {
        assert.equal(msg.isError, false);
        assert.equal(msg.text.includes(secretToken), false);
      }

      const searchToolPayload = JSON.parse(toolResults[1].text) as memoryPlugin.MemorySearchResult;
      assert.equal(searchToolPayload.total, 1);
      assert.equal(searchToolPayload.items[0]?.docId, toolDocId);
      assert.equal(searchToolPayload.items[0]?.metadata.api_key, '***');
      assert.equal(searchToolPayload.items[0]?.metadata.safeFlag, true);

      const afterLoopDefault = await ctx.memory.search({ query: '沉淀规范', scope: 'workspace:projA' });
      assert.equal(afterLoopDefault.total, 0);

      const afterLoopAll = await ctx.memory.search({
        query: '沉淀规范',
        scope: 'workspace:projA',
        includeInvalidated: true,
      });
      assert.equal(afterLoopAll.total, 1);
      assert.equal(afterLoopAll.items[0]?.status, 'invalidated');
      assert.equal(afterLoopAll.items[0]?.invalidatedReason, '端到端验证完成后作废');
    } finally {
      await env.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
