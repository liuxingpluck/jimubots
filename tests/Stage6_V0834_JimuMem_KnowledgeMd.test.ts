/**
 * Stage 6 v0.8.034 Track J 全量验收测试：
 * 1. `jimumem` 官方定名、`programs` 配置范例合法性与自动发现、`GET /api/memory/jimumem/status` 鉴权/脱敏与健康探活；
 * 2. `jimumem`（Rust VGR）混合/图谱/快速检索报文适配（`/v1/ingest`、`/v1/remove`、`/v1/search`、numeric `id`），
 *    以及引擎离线/超时时在 `Session.run()` 对话轮次中 100% 平滑回退内置存储绝不阻断对话；
 * 3. 知识库双层架构：「DB 元数据 SSOT（`expectedUpdatedAt` 409 + 标签/双链/路径指针/SHA-256）+ 磁盘 `<docId>.md`」，
 *    覆盖 CJK 检索、`getGraph()`、`409` 防覆写、SHA-256 篡改校验、`SEC-03` 穿越/符号链接拦截与 `#762` 零迁移兼容。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import * as test from 'bun:test';
import * as yaml from 'yaml';
import * as kbServerMod from '../apps/knowledge/server/Server.ts';
import * as kbStoreMod from '../apps/knowledge/server/Store.ts';
import * as mainMod from '../src/Main.ts';
import * as memoryPlugin from '../src/plugins/memory/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/**
 * 构造挂载基础底座与可选 `programs` 段配置的应用 YAML 文本（严禁直连外部真实平台）。
 * @param input 鉴权令牌、可选 jimumem 端点与可选 programs YAML 片段。
 * @returns 序列化后的 YAML 配置字符串。
 */
function buildTrackJTestConfigYaml(input: {
  readonly token?: string;                       /** 可选远端 HTTP Bearer 令牌 */
  readonly programs?: readonly unknown[];        /** 可选 programs 配置项列表 */
  readonly memory?: Record<string, unknown>;     /** 可选 memory 插件配置段 */
}): string {
  const docObject: Record<string, unknown> = {
    server: {
      host: '127.0.0.1',
      port: 0,
      token: input.token ?? '',
    },
    storage: {
      data_dir_name: 'jimubotsData',
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      projA: 'proj_a',
    },
    bots: [
      {
        id: 'trackj-bot',
        name: 'Track J 记忆检验助手',
        model: 'mock/echo',
        system_prompt: '测试用智能体',
        workspace: 'projA',
      },
    ],
    programs: input.programs ?? [],
    plugins: ['db', 'runtime-tools', 'mock-echo', 'agent-core'],
  };
  if (input.memory !== undefined) {
    docObject.memory = input.memory;
  }
  return yaml.stringify(docObject);
}

/**
 * 启动绑定临时随机回环端口的模拟 Rust `jimumem` HTTP 服务。
 * @param handler 路由处理回调函数。
 * @returns baseUrl、已收请求日志数组与清理关闭句柄。
 */
async function startMockJimuMemHttpServer(
  handler: (
    method: string,
    routePath: string,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly body: Record<string, unknown>;
  }>;
  close(): Promise<void>;
}> {
  const requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly body: Record<string, unknown>;
  }> = [];

  const server = http.createServer((req, res) => {
    res.setHeader('connection', 'close');
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: Record<string, unknown> = {};
      if (rawBody.trim().length > 0) {
        try {
          const decoded: unknown = JSON.parse(rawBody);
          if (checks.isRecord(decoded)) {
            parsedBody = decoded;
          }
        } catch {
          parsedBody = {};
        }
      }
      const method = (req.method ?? 'GET').toUpperCase();
      const routePath = req.url ?? '/';
      requests.push({ method, path: routePath, body: parsedBody });
      Promise.resolve(handler(method, routePath, parsedBody, res)).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('模拟 jimumem HTTP 服务未能绑定端口');
  }

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    requests,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

/**
 * 组装启动含 memory 插件与独立测试 Fastify 服务的 JimuApp 运行环境。
 * @param input 数据目录、配置、令牌与内存插件选项。
 * @returns jimu、httpServer 与统一 close 释放方法。
 */
async function createTrackJMemoryApp(input: {
  readonly dataDir: string;
  readonly token?: string;
  readonly startHttp?: boolean;
  readonly programs?: readonly unknown[];
  readonly memoryYaml?: Record<string, unknown>;
  readonly memoryConfig?: memoryPlugin.MemoryPluginConfig;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: input.dataDir,
    configYaml: buildTrackJTestConfigYaml({
      token: input.token,
      programs: input.programs,
      memory: input.memoryYaml,
    }),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    await jimu.ctx.plugin(memoryPlugin, input.memoryConfig);
    if (input.startHttp === true) {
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

void test.describe('Stage 6 v0.8.034 Track J：jimumem VGR 接入与知识库 DB SSOT + 磁盘 MD 验收', () => {
  void test.it(
    '1. jimumem 官方命名、programs 配置范例合法性、自动发现与 GET /api/memory/jimumem/status 全态验收',
    async () => {
      assert.equal(memoryPlugin.JIMUMEM_PROGRAM_NAME, 'jimumem');
      assert.equal(memoryPlugin.JIMUMEM_DEFAULT_PORT, 30188);

      //M 1a. 验证 programs 配置范例（managed / externalProbe / yaml）全部严格通过 Checks.checkProgramsConfig，且零旧命名残留。
      const programExample = memoryPlugin.buildJimuMemProgramConfigExample();
      const serializedExample = JSON.stringify(programExample);
      assert.equal(serializedExample.includes('jimumem'), true);
      assert.equal(serializedExample.includes('jmbots-memory'), false);

      const checkedManaged = checks.checkProgramsConfig([programExample.managed]);
      assert.equal(checkedManaged.length, 1);
      assert.equal(checkedManaged[0]?.name, 'jimumem');
      assert.equal(checkedManaged[0]?.mode, 'managed');
      assert.equal(checkedManaged[0]?.healthUrl, 'http://127.0.0.1:30188/health');

      const checkedExternal = checks.checkProgramsConfig([programExample.externalProbe]);
      assert.equal(checkedExternal.length, 1);
      assert.equal(checkedExternal[0]?.name, 'jimumem');
      assert.equal(checkedExternal[0]?.mode, 'external_probe');

      const parsedYamlRoot = yaml.parse(programExample.yaml) as { programs?: unknown };
      const checkedYamlPrograms = checks.checkProgramsConfig(parsedYamlRoot.programs);
      assert.equal(checkedYamlPrograms.length, 1);
      assert.equal(checkedYamlPrograms[0]?.name, 'jimumem');

      //M P1-4：mode=managed 且 enabled=false 但配置了 probe/healthUrl 时同样允许自动发现探活端点。
      const disabledHybridPrograms = checks.checkProgramsConfig([
        {
          name: 'jimumem',
          mode: 'managed',
          enabled: false,
          auto_start: false,
          command: ['jimumem', 'serve'],
          health_url: 'http://127.0.0.1:30188/health',
          probe: {
            type: 'http',
            url: 'http://127.0.0.1:30188/health',
            allow_lan: false,
          },
        },
      ]);
      const discoveredHybrid = memoryPlugin.resolveJimuMemEndpointFromPrograms(disabledHybridPrograms);
      assert.equal(discoveredHybrid?.endpoint, 'http://127.0.0.1:30188');
      assert.equal(discoveredHybrid?.allowLan, false);

      //M 1b. 从 config.yaml 的 programs 条目（name: jimumem, :30188）自动发现端点，验证在线/降级状态接口与 SEC-01/02。
      const tmpDir = testTmp.createTestTempDir('jimu-v0834-mem-status-');
      const authToken = 'trackj-status-bearer-secret-7788';
      const internalMemToken = 'sk-internal-jimumem-engine-token-999';
      let simulateOffline = false;

      const stubFetch: memoryPlugin.VgrFetchFn = async (urlText: string): Promise<Response> => {
        if (simulateOffline) {
          return new Response(
            JSON.stringify({ ok: false, error: `connect failed bearer=${internalMemToken}` }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          );
        }
        if (urlText === 'http://127.0.0.1:30188/health') {
          return new Response(
            JSON.stringify({
              ok: true,
              service: 'jimumem',
              version: '0.2.0',
              pid: 43210,
              counts: { docs: 128, entities: 64, relations: 96 },
              embedding: { ready: true, model: 'bge-m3-int8', dim: 1024 },
              paused: false,
              graph: true,
              rerank: true,
              defaultMode: 'hybrid',
              rssMb: 215,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const appEnv = await createTrackJMemoryApp({
        dataDir: tmpDir,
        token: authToken,
        startHttp: true,
        programs: [programExample.externalProbe],
        memoryConfig: {
          jimumemToken: internalMemToken,
          fetchImpl: stubFetch,
          lookupFn: async () => [{ address: '127.0.0.1' }],
        },
      });

      try {
        const fastifyApp = appEnv.httpServer!.getFastify();

        //G SEC-01：远端无令牌访问 GET /api/memory/jimumem/status 必须 401 拦截。
        const deniedRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/memory/jimumem/status',
          remoteAddress: '198.51.100.77',
        });
        assert.equal(deniedRes.statusCode, 401);
        assert.equal(deniedRes.json<{ code: string }>().code, 'SEC-01');

        //M 远端携带 Bearer 令牌访问状态接口：返回 live 健康状态与 programs 示例，且 SEC-02 零泄露任何令牌。
        const onlineRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/memory/jimumem/status',
          remoteAddress: '198.51.100.77',
          headers: { authorization: `Bearer ${authToken}` },
        });
        assert.equal(onlineRes.statusCode, 200);
        assert.equal(onlineRes.body.includes(authToken), false);
        assert.equal(onlineRes.body.includes(internalMemToken), false);

        const onlineBody = onlineRes.json<{ ok: boolean } & memoryPlugin.JimuMemStatusSnapshot>();
        assert.equal(onlineBody.ok, true);
        assert.equal(onlineBody.name, 'jimumem');
        assert.equal(onlineBody.enabled, true);
        assert.equal(onlineBody.endpoint, 'http://127.0.0.1:30188');
        assert.equal(onlineBody.endpointSource, 'programs');
        assert.equal(onlineBody.state, 'ready');
        assert.equal(onlineBody.healthState, 'online');
        assert.equal(onlineBody.online, true);
        assert.equal(onlineBody.degraded, false);
        assert.equal(onlineBody.health?.embeddingReady, true);
        assert.equal(onlineBody.health?.embeddingModel, 'bge-m3-int8');
        assert.equal(onlineBody.health?.graphEnabled, true);
        assert.equal(onlineBody.health?.counts.docs, 128);
        assert.equal(onlineBody.programExample.managed.name, 'jimumem');

        //M 模拟 jimumem 返回 503 离线，验证 /api/memory/jimumem/status 平滑报告 degraded 且绝不 500。
        simulateOffline = true;
        const localTcpBase = `http://127.0.0.1:${String(appEnv.httpServer!.getPort())}`;
        const degradedRes = await fetch(`${localTcpBase}/api/memory/jimumem/status`, {
          headers: { connection: 'close' },
        });
        assert.equal(degradedRes.status, 200);
        const degradedJson = (await degradedRes.json()) as {
          ok: boolean;
        } & memoryPlugin.JimuMemStatusSnapshot;
        assert.equal(degradedJson.ok, true);
        assert.equal(degradedJson.online, false);
        assert.equal(degradedJson.degraded, true);
        assert.equal(degradedJson.healthState, 'degraded');
        assert.equal(degradedJson.lastError.includes('503'), true);

        //M 清空端点后状态平滑回到 disabled。
        appEnv.jimu.ctx.memory.setJimuMemEndpoint(undefined);
        const disabledStatus = await appEnv.jimu.ctx.memory.getJimuMemStatus({ probe: false });
        assert.equal(disabledStatus.enabled, false);
        assert.equal(disabledStatus.state, 'disabled');
        assert.equal(disabledStatus.healthState, 'disabled');
      } finally {
        await appEnv.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    60_000,
  );

  void test.it(
    '2. jimumem Rust VGR 协议适配（ingest/search 三模式/remove/numeric id Citation）与 Session 对话中离线平滑回退',
    async () => {
      const tmpLive = testTmp.createTestTempDir('jimu-v0834-rust-live-');
      const tmpDegraded = testTmp.createTestTempDir('jimu-v0834-rust-off-');

      const mockRustVgr = await startMockJimuMemHttpServer((_method, routePath, body, res) => {
        res.setHeader('content-type', 'application/json');
        if (routePath === '/health' || routePath === '/v1/health') {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              ok: true,
              service: 'jimumem',
              version: '0.2.1',
              pid: 55123,
              counts: { docs: 4, entities: 2, relations: 3 },
              embedding: { ready: true, model: 'bge-m3-int8', dim: 1024 },
              graph: true,
              rerank: true,
              defaultMode: 'hybrid',
            }),
          );
          return;
        }
        if (routePath === '/v1/ingest' || routePath === '/v1/remove') {
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true, count: 1 }));
          return;
        }
        if (routePath === '/v1/search') {
          let reqMode = 'hybrid';
          if (typeof body.mode === 'string') {
            reqMode = body.mode;
          }
          res.statusCode = 200;
          //M 模拟真实 Rust memsvc Citation 响应（数字 id + source + customer + snippet + via + relations）。
          res.end(
            JSON.stringify({
              hits: [
                {
                  id: 42,
                  scope: 'history',
                  source: 'rust/vgr-citation-42',
                  bot: '',
                  customer: 'workspace:projA',
                  session: '',
                  title: 'Rust VGR 实体图谱召回',
                  snippet: '通过 bge-m3 向量与图谱关系命中 jimumem 引擎结论。',
                  score: 0.94,
                  at: 1732700000000,
                  start: 0,
                  end: 28,
                  via: ['keyword', 'vector', 'graph'],
                  relations: ['MemoryService->USES->jimumem', 'jimumem->BACKED_BY->RustVGR'],
                },
              ],
              mode: reqMode,
              queryEntities: ['jimumem'],
              relations: ['MemoryService->USES->jimumem'],
              ms: { keyword: 1, vector: 2, graph: 3 },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
      });

      try {
        //M 2a. 在线对接模拟 Rust jimumem 协议。
        const liveEnv = await createTrackJMemoryApp({
          dataDir: tmpLive,
          memoryConfig: { jimumemEndpoint: mockRustVgr.baseUrl, jimumemTimeoutMs: 1000 },
        });
        try {
          const putRes = await liveEnv.jimu.ctx.memory.put({
            docId: 'arch/jimumem-v1',
            scope: 'workspace:projA',
            title: 'JimuMem 进程插件接入架构',
            content: 'jimumem 提供 fast/hybrid/graph 三档检索并支持平滑回退本地 SQLite FTS5。',
            tags: ['jimumem', 'vgr'],
            source: 'architect',
          });
          assert.equal(putRes.vgrSynced, true);

          const ingestCall = mockRustVgr.requests.find((reqItem) => reqItem.path === '/v1/ingest');
          assert.notEqual(ingestCall, undefined);
          const ingestDocs = ingestCall!.body.docs as Array<Record<string, unknown>>;
          assert.equal(ingestDocs[0]?.source, 'arch/jimumem-v1');
          assert.equal(ingestDocs[0]?.text, putRes.content);
          assert.equal(ingestDocs[0]?.customer, 'workspace:projA');
          assert.equal(typeof ingestDocs[0]?.at, 'number');

          const graphSearch = await liveEnv.jimu.ctx.memory.search({
            query: 'jimumem 引擎',
            scope: 'workspace:projA',
            mode: 'graph',
            hops: 2,
          });
          assert.equal(graphSearch.ok, true);
          assert.equal(graphSearch.engine, 'vgr+fts5');
          assert.equal(graphSearch.degraded, false);
          assert.equal(graphSearch.modeRequested, 'graph');
          assert.equal(graphSearch.modeActual, 'graph');

          const searchCall = mockRustVgr.requests.find((reqItem) => reqItem.path === '/v1/search');
          assert.equal(searchCall?.body.mode, 'graph');
          assert.equal(searchCall?.body.customer, 'workspace:projA');

          const rustHit = graphSearch.items.find((hitItem) => hitItem.docId === 'rust/vgr-citation-42');
          assert.notEqual(rustHit, undefined);
          assert.equal(rustHit?.matchSource, 'vgr');
          assert.deepEqual(rustHit?.graphRelations, [
            'MemoryService->USES->jimumem',
            'jimumem->BACKED_BY->RustVGR',
          ]);
          assert.deepEqual(rustHit?.metadata.jimumemVia, ['keyword', 'vector', 'graph']);

          await liveEnv.jimu.ctx.memory.invalidate({
            docId: 'arch/jimumem-v1',
            reason: '验证 remove 同步 Rust source 字段',
          });
          const removeCall = mockRustVgr.requests.find((reqItem) => reqItem.path === '/v1/remove');
          assert.equal(removeCall?.body.docId, 'arch/jimumem-v1');
          assert.equal(removeCall?.body.source, 'arch/jimumem-v1');
        } finally {
          await liveEnv.close();
        }
      } finally {
        await mockRustVgr.close();
      }

      //M 2b. 引擎已离线，在真实 Session.run() 对话轮次中调用 memory_put + memory_search，100% 无感回退不阻断对话！
      const deadEndpoint = mockRustVgr.baseUrl;
      const degradedEnv = await createTrackJMemoryApp({
        dataDir: tmpDegraded,
        memoryConfig: { jimumemEndpoint: deadEndpoint, jimumemTimeoutMs: 120 },
      });

      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (...args: unknown[]): void => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
      };

      try {
        const { ctx } = degradedEnv.jimu;
        ctx.on('session/before-model', (req) => {
          if (req.session.row.id !== 'ses_trackj_fallback') return;

          if (req.session.row.steps === 1) {
            req.answer = {
              text: '记录配置结论',
              toolCalls: [
                {
                  id: 'call_put_off',
                  name: 'memory_put',
                  arguments: {
                    docId: 'fallback/decision-1',
                    scope: 'workspace:projA',
                    title: '离线回退验证结论',
                    content: '即便 jimumem 离线，内置 SQLite FTS5 仍持续护航对话。',
                    tags: ['fallback'],
                  },
                },
              ],
            };
            return;
          }
          if (req.session.row.steps === 2) {
            req.answer = {
              text: '检索本地记忆',
              toolCalls: [
                {
                  id: 'call_search_off',
                  name: 'memory_search',
                  arguments: {
                    query: '持续护航对话',
                    scope: 'workspace:projA',
                    mode: 'hybrid',
                  },
                },
              ],
            };
            return;
          }
          req.answer = {
            text: '离线回退验证完成，对话未中断。',
            toolCalls: [],
          };
        });

        const chatSession = ctx.sessions.create({
          id: 'ses_trackj_fallback',
          kind: 'front',
          model: 'mock/echo',
        });
        chatSession.send('请写入并检索一条重要记忆');
        const finalRow = await chatSession.run();
        assert.equal(finalRow.state, 'done');
        assert.equal(finalRow.reply, '离线回退验证完成，对话未中断。');

        const toolResults = chatSession.messages.filter((msg) => msg.role === 'toolResult');
        assert.equal(toolResults.length, 2);
        const firstTool = toolResults[0];
        const secondTool = toolResults[1];
        if (firstTool === undefined || secondTool === undefined) {
          throw new Error('期望产生 2 条 toolResult 响应');
        }
        assert.equal(firstTool.isError, false);
        assert.equal(secondTool.isError, false);

        const searchOut = JSON.parse(secondTool.text) as memoryPlugin.MemorySearchResult;
        assert.equal(searchOut.ok, true);
        assert.equal(searchOut.engine, 'fts5');
        assert.equal(searchOut.degraded, true);
        assert.equal(searchOut.modeActual, 'fts5');
        assert.equal(searchOut.total, 1);
        assert.equal(searchOut.items[0]?.docId, 'fallback/decision-1');

        const liveStatus = await ctx.memory.getJimuMemStatus({ probe: false });
        assert.equal(liveStatus.online, false);
        assert.equal(liveStatus.degraded, true);
        assert.equal(warnings.some((line) => line.includes('[降级告警:memory]')), true);
      } finally {
        console.warn = originalWarn;
        await degradedEnv.close();
        testTmp.removeTestTempDir(tmpLive);
        testTmp.removeTestTempDir(tmpDegraded);
      }
    },
    60_000,
  );

  void test.it(
    '3. 知识库双层架构：DB 元数据 SSOT（409 乐观锁/指针/SHA-256）+ 磁盘 <docId>.md 原子写盘、篡改校验与双链检索',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0834-kb-ssot-');
      const kbStore = new kbStoreMod.KnowledgeStore({ dataDir: tmpDir });
      const kbServer = new kbServerMod.KnowledgeServer({
        store: kbStore,
        host: '127.0.0.1',
        port: 0,
        token: 'trackj-kb-token',
        dataDirName: path.basename(tmpDir),
      });

      try {
        const fastifyApp = kbServer.getFastify();
        const targetDoc = kbStore.createDoc({
          title: '向量图谱基础规范',
          docType: 'markdown',
          content: '# 规范总纲\n\n支持跨文档双链与摘要校验。',
          tags: ['#领域.后端'],
        });

        //M 构造大篇幅正文（> 24KB）验证原子写盘与 DB 剥离正文。
        const longParagraph = '双层架构核验段落：DB 只留元数据 SSOT，正文原子写盘落为原生 Markdown 文件。\n';
        const largeBody = [
          '# 架构深度设计',
          '',
          `参考前置定义 [[${targetDoc.title}|前置规范]]。`,
          '',
          longParagraph.repeat(320),
          '尾注关键词：原子写盘FTS5验证。',
        ].join('\n');

        const largeDoc = kbStore.createDoc({
          title: '双层知识库工程手册',
          docType: 'markdown',
          content: largeBody,
          tags: ['#架构.存储', 'Markdown'],
          pinned: true,
        });

        const expectedMdPath = path.join(tmpDir, 'knowledge', 'docs', `${largeDoc.id}.md`);
        assert.equal(fs.existsSync(expectedMdPath), true);
        assert.equal(fs.readFileSync(expectedMdPath, 'utf8'), largeBody);

        const expectedSha256 = crypto
          .createHash('sha256')
          .update(Buffer.from(largeBody, 'utf8'))
          .digest('hex');
        assert.equal(largeDoc.contentStorage, 'disk_md');
        assert.equal(largeDoc.contentPath, `docs/${largeDoc.id}.md`);
        assert.equal(largeDoc.contentHash, expectedSha256);
        assert.equal(largeDoc.contentIntegrity, 'verified');

        //M 核实 docs/ 目录零临时文件残留。
        const docsEntries = fs.readdirSync(kbStore.getDocsDirPath());
        assert.equal(
          docsEntries.some((entry) => entry.includes('.tmp.')),
          false,
        );

        //M 直查 SQLite 核验 kb_docs.content 已被剥离为空串，kb_content_refs 精确记录路径与摘要。
        const roDb = new sqlite.Database(kbStore.getDbFilePath(), { readonly: true });
        try {
          const docStmt = roDb.prepare<{ content: string; links_out_json: string }, [string]>(
            'SELECT content, links_out_json FROM kb_docs WHERE id = ?;',
          );
          let rawDocRow: { content: string; links_out_json: string } | null = null;
          try {
            rawDocRow = docStmt.get(largeDoc.id);
          } finally {
            docStmt.finalize();
          }
          assert.equal(rawDocRow?.content, '');
          assert.equal(rawDocRow?.links_out_json.includes(targetDoc.title), true);

          const refStmt = roDb.prepare<
            { relative_path: string; content_hash: string; storage_mode: string; bytes: number },
            [string]
          >(
            'SELECT relative_path, content_hash, storage_mode, bytes FROM kb_content_refs WHERE doc_id = ?;',
          );
          let refRow:
            | { relative_path: string; content_hash: string; storage_mode: string; bytes: number }
            | null = null;
          try {
            refRow = refStmt.get(largeDoc.id);
          } finally {
            refStmt.finalize();
          }
          assert.equal(refRow?.relative_path, `docs/${largeDoc.id}.md`);
          assert.equal(refRow?.content_hash, expectedSha256);
          assert.equal(refRow?.storage_mode, 'disk_md');
          assert.equal(refRow?.bytes, Buffer.byteLength(largeBody, 'utf8'));
        } finally {
          roDb.close(true);
        }

        //M 验证 CJK + 英文混合检索、反向链接、全库图谱与导出接口。
        const searchRes = kbStore.listDocs({ q: '原子写盘FTS5验证 存储', tags: ['#架构.存储'] });
        assert.equal(searchRes.length, 1);
        assert.equal(searchRes[0]?.id, largeDoc.id);
        assert.equal(searchRes[0]?.content.length, largeBody.length);

        //M P1-3 验证：按标签或 limit 查询时先过滤元数据，跳过非命中文档的磁盘读取与哈希计算。
        const extraDoc = kbStore.createDoc({
          title: '未命中标签对比文档',
          docType: 'markdown',
          content: '# 不应被水合\n\n仅供测试标签过滤跳过磁盘读取。',
          tags: ['#无关标签'],
        });
        type ReadVerifiedArg = Parameters<kbStoreMod.MarkdownDocStore['readDocVerifiedSync']>[0];
        type ReadVerifiedRet = ReturnType<kbStoreMod.MarkdownDocStore['readDocVerifiedSync']>;
        type ReadVerifiedMethod = (this: kbStoreMod.MarkdownDocStore, input: ReadVerifiedArg) => ReadVerifiedRet;
        const protoHolder = kbStoreMod.MarkdownDocStore.prototype as unknown as Record<string, ReadVerifiedMethod>;
        const origReadVerified = protoHolder['readDocVerifiedSync'];
        assert.notEqual(origReadVerified, undefined);
        const hydratedDocIds: string[] = [];
        protoHolder['readDocVerifiedSync'] = function patchedRead(
          this: kbStoreMod.MarkdownDocStore,
          readInput: ReadVerifiedArg,
        ): ReadVerifiedRet {
          hydratedDocIds.push(readInput.docId);
          return origReadVerified.call(this, readInput);
        };
        try {
          const tagFiltered = kbStore.listDocs({ tags: ['#架构.存储'], limit: 1 });
          assert.equal(tagFiltered.length, 1);
          assert.equal(tagFiltered[0]?.id, largeDoc.id);
          assert.deepEqual(hydratedDocIds, [largeDoc.id]);

          hydratedDocIds.length = 0;
          const limitedList = kbStore.listDocs({ limit: 1 });
          assert.equal(limitedList.length, 1);
          assert.equal(hydratedDocIds.length, 1);
        } finally {
          if (origReadVerified !== undefined) {
            protoHolder['readDocVerifiedSync'] = origReadVerified;
          }
          kbStore.deleteDoc({ id: extraDoc.id });
        }

        const targetDetail = kbStore.getDoc({ id: targetDoc.id });
        assert.equal(targetDetail?.backlinks.some((bk) => bk.id === largeDoc.id), true);

        const graphResult = kbStore.getGraph();
        assert.equal(
          graphResult.edges.some(
            (edge) => edge.source === largeDoc.id && edge.target === targetDoc.id && edge.kind === 'wikilink',
          ),
          true,
        );

        const healthRes = await fastifyApp.inject({ method: 'GET', url: '/api/kb/health' });
        assert.equal(healthRes.statusCode, 200);
        const healthJson = healthRes.json<{
          ok: boolean;
          storageMode: string;
          diskDocCount: number;
          inlineDocCount: number;
        }>();
        assert.equal(healthJson.storageMode, 'db_ssot_disk_md');
        assert.equal(healthJson.diskDocCount, 2);
        assert.equal(healthJson.inlineDocCount, 0);

        //M 3b. 乐观锁 409 冲突保护：过期 expectedUpdatedAt 写入必须被拒绝且磁盘 .md 不受任何污染！
        const validUpdate = kbStore.updateDoc({
          id: largeDoc.id,
          content: '# 架构深度设计 V2\n\n已原子更新落盘正文。',
          expectedUpdatedAt: largeDoc.updatedAt,
        });
        assert.notEqual(validUpdate, undefined);
        assert.equal(fs.readFileSync(expectedMdPath, 'utf8'), '# 架构深度设计 V2\n\n已原子更新落盘正文。');

        const stalePatchRes = await fastifyApp.inject({
          method: 'PATCH',
          url: `/api/kb/docs/${largeDoc.id}`,
          payload: {
            content: '并发过期写试图偷偷覆盖正文！',
            expectedUpdatedAt: largeDoc.updatedAt,
          },
        });
        assert.equal(stalePatchRes.statusCode, 409);
        assert.equal(
          fs.readFileSync(expectedMdPath, 'utf8'),
          '# 架构深度设计 V2\n\n已原子更新落盘正文。',
        );

        //M 3c. 模拟磁盘文件遭外部篡改 -> SHA-256 完整性校验准确检出并在 strict 模式下返 409。
        fs.writeFileSync(expectedMdPath, 'TAMPERED_OUTSIDE_SSOT', 'utf8');
        const integrityRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/kb/docs/${largeDoc.id}/integrity`,
        });
        assert.equal(integrityRes.statusCode, 200);
        const integrityJson = integrityRes.json<{
          ok: boolean;
          report: kbStoreMod.KbDocIntegrityReport;
        }>();
        assert.equal(integrityJson.report.ok, false);
        assert.equal(integrityJson.report.integrity, 'hash_mismatch');

        const strictGetRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/kb/docs/${largeDoc.id}?verify=true`,
        });
        assert.equal(strictGetRes.statusCode, 409);
        const strictErr = strictGetRes.json<{ ok: boolean; code: string }>();
        assert.equal(strictErr.code, 'CONTENT_INTEGRITY_MISMATCH');

        //M 3d. 删除文档同步移除磁盘 .md 与 DB 指针。
        const delResult = kbStore.deleteDoc({ id: largeDoc.id });
        assert.equal(delResult.deleted, true);
        assert.equal(fs.existsSync(expectedMdPath), false);
      } finally {
        await kbServer.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    60_000,
  );

  void test.it(
    '4. #762 零迁移老库行内正文无损平滑兼容 + SEC-03 路径穿越与符号链接逃逸强拦截',
    async () => {
      const legacyDir = testTmp.createTestTempDir('jimu-v0834-kb-legacy-');
      const failFastDir = testTmp.createTestTempDir('jimu-v0834-kb-badver-');
      const symlinkDir = testTmp.createSymlinkTestTempDir('jimu-v0834-kb-sec03-');

      try {
        //M 4a. 手工构造 v0.8.033 老版 kb.db（仅含 kb_schema_version['knowledge']=1 + kb_docs + FTS5，无 kb_content_refs）。
        const legacyKbDir = path.join(legacyDir, 'knowledge');
        fs.mkdirSync(legacyKbDir, { recursive: true });
        const legacyDbPath = path.join(legacyKbDir, 'kb.db');
        const legacySeedUpdatedAt = 1732600000123;
        const legacyVersionTs = 1732500000000;
        const legacyRawDb = new sqlite.Database(legacyDbPath, { create: true });
        legacyRawDb.exec(`
          CREATE TABLE kb_schema_version (
            component TEXT PRIMARY KEY,
            version INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE kb_docs (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            doc_type TEXT NOT NULL DEFAULT 'markdown',
            content TEXT NOT NULL DEFAULT '',
            canvas_json TEXT NOT NULL DEFAULT '{}',
            tags_json TEXT NOT NULL DEFAULT '[]',
            links_out_json TEXT NOT NULL DEFAULT '[]',
            pinned INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'active',
            meta_json TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE VIRTUAL TABLE kb_docs_fts USING fts5(doc_id UNINDEXED, title, content, tags_text);
        `);
        legacyRawDb
          .query('INSERT INTO kb_schema_version (component, version, updated_at) VALUES (?, ?, ?);')
          .run('knowledge', 1, legacyVersionTs);
        legacyRawDb
          .query(
            `INSERT INTO kb_docs (
               id, title, doc_type, content, canvas_json, tags_json, links_out_json,
               pinned, status, meta_json, created_at, updated_at
             ) VALUES (?, ?, 'markdown', ?, '{"nodes":[],"edges":[]}', '["历史兼容"]', '[]', 0, 'active', '{}', ?, ?);`,
          )
          .run(
            'kb_legacy000001',
            '历史行内知识条目',
            '老数据完整正文：保留在 kb_docs.content，升级过程零丢失且可读可检索。',
            legacySeedUpdatedAt,
            legacySeedUpdatedAt,
          );
        legacyRawDb
          .query('INSERT INTO kb_docs_fts (doc_id, title, content, tags_text) VALUES (?, ?, ?, ?);')
          .run(
            'kb_legacy000001',
            '历史行内知识条目',
            '老数据完整正文：保留在 kb_docs.content，升级过程零丢失且可读可检索。',
            '历史兼容',
          );
        legacyRawDb.close(true);

        //M 使用新版双层 KnowledgeStore 打开老库，验证不篡改 knowledge=1 版本时间戳且平滑可读可更新。
        const upgradedStore = new kbStoreMod.KnowledgeStore({ dataDir: legacyDir });
        try {
          const legacyDoc = upgradedStore.getDoc({ id: 'kb_legacy000001', strictIntegrity: true });
          assert.notEqual(legacyDoc, undefined);
          assert.equal(legacyDoc?.contentStorage, 'inline');
          assert.equal(legacyDoc?.contentIntegrity, 'inline_legacy');
          assert.equal(
            legacyDoc?.content,
            '老数据完整正文：保留在 kb_docs.content，升级过程零丢失且可读可检索。',
          );

          const legacyIntegrity = upgradedStore.verifyDocIntegrity({ id: 'kb_legacy000001' });
          assert.equal(legacyIntegrity?.ok, true);
          assert.equal(legacyIntegrity?.integrity, 'inline_legacy');

          const legacySearch = upgradedStore.listDocs({ q: '零丢失' });
          assert.equal(legacySearch.length, 1);
          assert.equal(legacySearch[0]?.id, 'kb_legacy000001');

          //M 对老数据执行局部更新，平滑迁移到磁盘 <docId>.md。
          const migratedUpdate = upgradedStore.updateDoc({
            id: 'kb_legacy000001',
            tags: ['历史兼容', '已拆盘'],
            expectedUpdatedAt: legacySeedUpdatedAt,
          });
          assert.equal(migratedUpdate?.contentStorage, 'disk_md');
          assert.equal(migratedUpdate?.contentIntegrity, 'verified');
          assert.equal(
            fs.readFileSync(path.join(legacyKbDir, 'docs', 'kb_legacy000001.md'), 'utf8'),
            '老数据完整正文：保留在 kb_docs.content，升级过程零丢失且可读可检索。',
          );
        } finally {
          upgradedStore.close();
        }

        const verifyVerDb = new sqlite.Database(legacyDbPath, { readonly: true });
        try {
          const knowledgeVerRow = verifyVerDb
            .query<{ version: number; updated_at: number }, [string]>(
              'SELECT version, updated_at FROM kb_schema_version WHERE component = ?;',
            )
            .get('knowledge');
          assert.equal(knowledgeVerRow?.version, 1);
          assert.equal(knowledgeVerRow?.updated_at, legacyVersionTs);
          const refsVerRow = verifyVerDb
            .query<{ version: number }, [string]>(
              'SELECT version FROM kb_schema_version WHERE component = ?;',
            )
            .get(kbStoreMod.KB_CONTENT_REFS_COMPONENT);
          assert.equal(refsVerRow?.version, 1);
        } finally {
          verifyVerDb.close(true);
        }

        //M 4b. #762 版本不匹配 Fail-Fast 守卫。
        const badKbDir = path.join(failFastDir, 'knowledge');
        fs.mkdirSync(badKbDir, { recursive: true });
        const badDb = new sqlite.Database(path.join(badKbDir, 'kb.db'), { create: true });
        badDb.exec([
          'CREATE TABLE kb_schema_version (',
          '  component TEXT PRIMARY KEY,',
          '  version INTEGER NOT NULL,',
          '  updated_at INTEGER NOT NULL',
          ');',
          'CREATE TABLE kb_docs (id TEXT PRIMARY KEY, title TEXT NOT NULL);',
        ].join('\n'));
        badDb
          .query('INSERT INTO kb_schema_version (component, version, updated_at) VALUES (?, ?, ?);')
          .run('knowledge', 99, 123456);
        badDb.close(true);

        assert.throws(
          () => new kbStoreMod.KnowledgeStore({ dataDir: failFastDir }),
          /SCHEMA_VERSION_MISMATCH|不匹配/u,
        );

        //M 4c. SEC-03：拦截目录穿越、反斜杠、盘符、编码绕过及 docs/ 内符号链接逃逸！
        const secDataDir = path.join(symlinkDir, 'kb-data');
        const secStore = new kbStoreMod.KnowledgeStore({ dataDir: secDataDir });
        const secServer = new kbServerMod.KnowledgeServer({
          store: secStore,
          host: '127.0.0.1',
          port: 0,
          token: 'sec03-kb-token',
          dataDirName: 'kb-data',
        });

        try {
          const fakeDriveAttack = ['C', ':', '\\', 'Windows', '\\', 'win.ini'].join('');
          const traversalInputs = [
            '../outside',
            '..\\outside',
            fakeDriveAttack,
            '%2e%2e%2fsecret',
            'kb_safe/../../etc/passwd',
            'bad:doc',
          ];
          for (const badId of traversalInputs) {
            assert.throws(() => secStore.getDoc({ id: badId }), /SEC-03/u);
            assert.throws(() => secStore.deleteDoc({ id: badId }), /SEC-03/u);
            assert.throws(
              () =>
                kbStoreMod.validateSafeDocIdentifier({
                  docId: 'kb_0123456789ab',
                  relativePath: badId,
                }),
              /SEC-03/u,
            );
          }

          const httpTraversalRes = await secServer.getFastify().inject({
            method: 'GET',
            url: '/api/kb/docs/%2e%2e%2foutside',
          });
          assert.equal(httpTraversalRes.statusCode, 403);
          assert.equal(httpTraversalRes.json<{ code: string }>().code, 'SEC-03');

          //M 构造符号链接指向仓外敏感文件，验证 SEC-03 严格拦截读取与写入并触发 DB 事务回滚。
          const createdReal = secStore.createDoc({
            title: '符号链接防逃逸目标',
            content: '初始安全正文内容',
          });
          const outsideSecretFile = path.join(symlinkDir, 'host-secret.txt');
          fs.writeFileSync(outsideSecretFile, 'HOST_SECRET_CONTENT', 'utf8');
          const targetMdFile = path.join(secStore.getDocsDirPath(), `${createdReal.id}.md`);
          fs.rmSync(targetMdFile, { force: true });
          const symlinkMade = testTmp.tryCreateFileSymlink(outsideSecretFile, targetMdFile);
          if (symlinkMade) {
            assert.throws(() => secStore.getDoc({ id: createdReal.id }), /SEC-03/u);
            assert.throws(
              () =>
                secStore.updateDoc({
                  id: createdReal.id,
                  content: '企图借符号链接覆写仓外文件',
                  expectedUpdatedAt: createdReal.updatedAt,
                }),
              /SEC-03/u,
            );
            assert.equal(fs.readFileSync(outsideSecretFile, 'utf8'), 'HOST_SECRET_CONTENT');
            const verifyRes = await secServer.getFastify().inject({
              method: 'GET',
              url: `/api/kb/docs/${createdReal.id}`,
            });
            assert.equal(verifyRes.statusCode, 403);
            assert.equal(verifyRes.body.includes('HOST_SECRET_CONTENT'), false);
          }
        } finally {
          await secServer.close();
        }
      } finally {
        testTmp.removeTestTempDir(legacyDir);
        testTmp.removeTestTempDir(failFastDir);
        testTmp.removeTestTempDir(symlinkDir);
      }
    },
    60_000,
  );
});
