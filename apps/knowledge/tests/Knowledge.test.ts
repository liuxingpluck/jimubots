/**
 * 积木AI独立知识库服务（`:30187`）端到端全量测试：
 * 覆盖独立 `<tmpDir>/knowledge/kb.db` 持久化（绝不触碰 `jimubots.db`）、Markdown 与交互画布教程 CRUD、
 * 中英文多词 AND 检索（FTS5 + LIKE 子串兜底）与多 `#属性.值` 标签严格 AND、`[[双链]]` 与 `backlinks` 反向链接、
 * `GET /api/kb/graph` 图谱与子图过滤、`GET /api/kb/export` 与 `POST /api/kb/memory/search`、
 * SEC-01 鉴权防护、SEC-03 静态目录与符号链接穿越拦截、`/api/kb/admin/shutdown` 优雅退出及 CLI 复用 `config.yaml` 令牌。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as test from 'node:test';
import * as testTmp from '../../../tests/TestTmp.ts';
import * as mainMod from '../server/Main.ts';
import * as serverMod from '../server/Server.ts';
import * as storeMod from '../server/Store.ts';

/**
 * 在隔离临时目录中执行异步回调并在结束后自动清理（绝不残留文件）。
 * @param prefix 临时目录前缀。
 * @param fn 测试逻辑回调。
 */
async function withTempDir(
  prefix: string,
  fn: (tempDir: string) => Promise<void>,
): Promise<void> {
  const tempDir = testTmp.createTestTempDir(prefix);
  try {
    await fn(tempDir);
  } finally {
    testTmp.removeTestTempDir(tempDir);
  }
}

/**
 * 启动绑定临时端口 `0` 的独立知识库服务实例，供真实 HTTP 端到端测试。
 * @param input 数据目录、远端令牌与可选静态目录。
 * @returns 已启动的 store、server 与 baseUrl。
 */
async function startTestKnowledgeServer(input: {
  readonly dataDir: string;       /** 测试数据目录 */
  readonly token: string;         /** 远端鉴权令牌 */
  readonly webDistDir?: string;   /** 可选静态前端目录 */
}): Promise<{
  readonly store: storeMod.KnowledgeStore;
  readonly server: serverMod.KnowledgeServer;
  readonly baseUrl: string;
  readonly port: number;
}> {
  const store = new storeMod.KnowledgeStore({ dataDir: input.dataDir });
  const server = new serverMod.KnowledgeServer({
    store,
    host: '127.0.0.1',
    port: 0,
    token: input.token,
    dataDirName: path.basename(input.dataDir),
    webDistDir: input.webDistDir,
  });
  const listenInfo = await server.start();
  return {
    store,
    server,
    baseUrl: `http://${listenInfo.host}:${String(listenInfo.port)}`,
    port: listenInfo.port,
  };
}

/**
 * 通过原始 TCP 套接字发送未经 WHATWG URL 归一化的 HTTP GET 请求，用于真实对抗 SEC-03 目录穿越防护。
 * @param input 目标端口与原始请求路径。
 * @returns HTTP 状态行与完整响应文本。
 */
async function sendRawHttpGet(input: {
  readonly port: number;      /** 目标监听端口 */
  readonly rawPath: string;   /** 未经客户端归一化的原始路径 */
}): Promise<{ readonly statusCode: number; readonly rawResponse: string }> {
  return await new Promise((resolveSocket, rejectSocket) => {
    const tcpSocket = net.createConnection({ host: '127.0.0.1', port: input.port });
    const responseChunks: Buffer[] = [];
    tcpSocket.on('connect', () => {
      tcpSocket.write(
        `GET ${input.rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
      );
    });
    tcpSocket.on('data', (chunk) => {
      responseChunks.push(chunk);
    });
    tcpSocket.on('error', (socketError) => {
      rejectSocket(socketError);
    });
    tcpSocket.on('end', () => {
      const rawResponse = Buffer.concat(responseChunks).toString('utf8');
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/u.exec(rawResponse);
      let statusCode = 0;
      if (statusMatch !== null) {
        statusCode = Number(statusMatch[1]);
      }
      resolveSocket({ statusCode, rawResponse });
    });
  });
}

void test.describe('积木AI独立知识库服务（:30187）端到端测试', () => {
  void test.it('1. 独立 <tmpDir>/knowledge/kb.db 建库与重启真持久化，绝不触碰 jimubots.db', async () => {
    await withTempDir('kb-persist-', async (tempDir) => {
      const storeFirst = new storeMod.KnowledgeStore({ dataDir: tempDir });
      const expectedDbPath = path.join(tempDir, 'knowledge', 'kb.db');
      assert.equal(storeFirst.getDbFilePath(), expectedDbPath);
      assert.equal(fs.existsSync(expectedDbPath), true);
      assert.equal(fs.existsSync(path.join(tempDir, 'jimubots.db')), false);
      assert.equal(fs.existsSync(path.join(tempDir, 'data', 'jimubots.db')), false);

      const created = storeFirst.createDoc({
        title: '独立知识库架构说明',
        content: '采用独立 SQLite WAL 与 FTS5，彻底隔离主服务数据库。',
        tags: ['#架构.存储', 'SQLite'],
        pinned: true,
      });
      assert.match(created.id, /^kb_[0-9a-f]{12}$/u);
      assert.deepEqual(created.tags, ['架构.存储', 'SQLite']);
      storeFirst.close();
      assert.equal(storeFirst.isClosed(), true);

      //M 重启重新打开同一个数据目录，校验数据与索引完整持久保留。
      const storeSecond = new storeMod.KnowledgeStore({ dataDir: tempDir });
      try {
        const reloaded = storeSecond.getDoc({ id: created.id });
        assert.notEqual(reloaded, undefined);
        assert.equal(reloaded?.title, '独立知识库架构说明');
        assert.equal(reloaded?.pinned, true);
        assert.deepEqual(reloaded?.tags, ['架构.存储', 'SQLite']);
        assert.equal(fs.existsSync(path.join(tempDir, 'jimubots.db')), false);
      } finally {
        storeSecond.close();
      }
    });
  });

  void test.it('2. Markdown 文档 + 画布教程（节点与贝塞尔连线 JSON）完整 REST CRUD', async () => {
    await withTempDir('kb-crud-', async (tempDir) => {
      const runtime = await startTestKnowledgeServer({ dataDir: tempDir, token: 'kb-test-token' });
      try {
        //M 创建 Markdown 文档。
        const createMdRes = await fetch(`${runtime.baseUrl}/api/kb/docs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '快速上手指南',
            docType: 'markdown',
            content: '# 入门\n\n支持 Markdown 正文与代码片段。',
            tags: ['#状态.已发布', '入门'],
            meta: { author: 'architect', readingMinutes: 3 },
          }),
        });
        assert.equal(createMdRes.status, 200);
        const createdMdJson = (await createMdRes.json()) as { ok: boolean; doc: storeMod.KbDocDetail };
        assert.equal(createdMdJson.ok, true);
        assert.equal(createdMdJson.doc.docType, 'markdown');
        assert.deepEqual(createdMdJson.doc.tags, ['状态.已发布', '入门']);

        //M 创建交互画布教程（包含关联 docId 节点、贝塞尔连线与视口）。
        const canvasPayload: storeMod.KbCanvasData = {
          nodes: [
            { id: 'n1', kind: 'step', x: 100, y: 120, width: 240, height: 90, label: '步骤一：准备环境' },
            {
              id: 'n2',
              kind: 'doc',
              x: 440,
              y: 120,
              width: 260,
              height: 100,
              label: '关联入门文档',
              docId: createdMdJson.doc.id,
            },
          ],
          edges: [
            {
              id: 'e1',
              source: 'n1',
              target: 'n2',
              label: '下一步',
              curve: 'bezier',
              controlOffset: 64,
            },
          ],
          viewport: { x: 12, y: -24, zoom: 1.15 },
        };

        const createCanvasRes = await fetch(`${runtime.baseUrl}/api/kb/docs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '部署流程画布教程',
            docType: 'tutorial',
            content: '按照画布节点顺序完成服务部署。',
            canvas: canvasPayload,
            tags: ['教程', '#类型.画布'],
            pinned: true,
          }),
        });
        assert.equal(createCanvasRes.status, 200);
        const createdCanvasJson = (await createCanvasRes.json()) as {
          ok: boolean;
          doc: storeMod.KbDocDetail;
        };
        assert.equal(createdCanvasJson.doc.docType, 'tutorial');
        assert.equal(createdCanvasJson.doc.canvas.nodes.length, 2);
        assert.equal(createdCanvasJson.doc.canvas.edges.length, 1);
        assert.equal(createdCanvasJson.doc.canvas.edges[0]?.curve, 'bezier');
        assert.equal(createdCanvasJson.doc.canvas.edges[0]?.controlOffset, 64);
        assert.deepEqual(createdCanvasJson.doc.canvas.viewport, { x: 12, y: -24, zoom: 1.15 });
        assert.deepEqual(createdCanvasJson.doc.linksOut, [createdMdJson.doc.id]);

        //M 局部 PATCH 更新教程标题与正文。
        const patchRes = await fetch(`${runtime.baseUrl}/api/kb/docs/${createdCanvasJson.doc.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '部署流程画布教程（修订版）',
            content: '按照画布节点顺序完成部署，并参考 [[快速上手指南]]。',
          }),
        });
        assert.equal(patchRes.status, 200);
        const patchedJson = (await patchRes.json()) as { ok: boolean; doc: storeMod.KbDocDetail };
        assert.equal(patchedJson.doc.title, '部署流程画布教程（修订版）');
        assert.equal(patchedJson.doc.linksOut.includes('快速上手指南'), true);
        assert.equal(patchedJson.doc.linksOut.includes(createdMdJson.doc.id), true);

        //M 读取单篇文档验证持久结果。
        const getRes = await fetch(`${runtime.baseUrl}/api/kb/docs/${createdCanvasJson.doc.id}`);
        assert.equal(getRes.status, 200);
        const getJson = (await getRes.json()) as { ok: boolean; doc: storeMod.KbDocDetail };
        assert.equal(getJson.doc.title, '部署流程画布教程（修订版）');

        //M 删除文档并校验再次查询返回 404。
        const deleteRes = await fetch(`${runtime.baseUrl}/api/kb/docs/${createdCanvasJson.doc.id}`, {
          method: 'DELETE',
        });
        assert.equal(deleteRes.status, 200);
        const deleteJson = (await deleteRes.json()) as { ok: boolean; deleted: boolean; id: string };
        assert.equal(deleteJson.deleted, true);

        const afterDeleteRes = await fetch(`${runtime.baseUrl}/api/kb/docs/${createdCanvasJson.doc.id}`);
        assert.equal(afterDeleteRes.status, 404);
      } finally {
        await runtime.server.close();
      }
    });
  });

  void test.it('3. 中英文多词 AND 模糊检索 + 多 #属性.值 标签严格 AND + snippet + 置顶排序', async () => {
    await withTempDir('kb-search-', async (tempDir) => {
      const runtime = await startTestKnowledgeServer({ dataDir: tempDir, token: 'kb-search-token' });
      try {
        const docA = runtime.store.createDoc({
          title: '微内核插件架构与 FTS5 索引调优',
          content: '本文详细记录 SQLite FTS5 在中文子串检索与交互画布渲染中的毫秒级优化实践。',
          tags: ['#领域.后端', '#状态.已发布', 'FTS5', '#fts5'],
          pinned: false,
        });
        const docB = runtime.store.createDoc({
          title: '前端画布节点规范',
          content: '介绍交互画布贝塞尔连线坐标算法与视口缩放策略。',
          tags: ['#领域.前端', '#状态.已发布'],
          pinned: true,
        });
        runtime.store.createDoc({
          title: '草稿备忘',
          content: '仅包含 SQLite 词元，不含画布或索引优化。',
          tags: ['#领域.后端', '#状态.草稿'],
          pinned: false,
        });

        //M 校验标签归一化去重（不含前导 #）。
        assert.deepEqual(docA.tags, ['领域.后端', '状态.已发布', 'FTS5']);

        //M 测试中文短词子串 + 英文多关键词严格 AND 检索（命中「画布」与「FTS5」）。
        const startMs = performance.now();
        const searchParams = new URLSearchParams({ q: '画布 FTS5' });
        const searchRes = await fetch(`${runtime.baseUrl}/api/kb/docs?${searchParams.toString()}`);
        const elapsedMs = performance.now() - startMs;
        assert.equal(searchRes.status, 200);
        const searchJson = (await searchRes.json()) as {
          ok: boolean;
          total: number;
          docs: storeMod.KbDocListItem[];
        };
        assert.equal(searchJson.total, 1);
        assert.equal(searchJson.docs[0]?.id, docA.id);
        assert.equal(searchJson.docs[0]?.snippet.includes('画布') || searchJson.docs[0]?.snippet.includes('FTS5'), true);
        assert.equal(elapsedMs < 500, true);

        //M 测试多标签严格 AND 过滤（支持带 # 与不区分大小写）。
        const tagParams = new URLSearchParams({ tags: '#领域.后端,状态.已发布,fts5' });
        const tagFilterRes = await fetch(`${runtime.baseUrl}/api/kb/docs?${tagParams.toString()}`);
        assert.equal(tagFilterRes.status, 200);
        const tagFilterJson = (await tagFilterRes.json()) as {
          ok: boolean;
          total: number;
          docs: storeMod.KbDocListItem[];
        };
        assert.equal(tagFilterJson.total, 1);
        assert.equal(tagFilterJson.docs[0]?.id, docA.id);

        //M 测试置顶文档排在最前。
        const allListRes = await fetch(`${runtime.baseUrl}/api/kb/docs`);
        const allListJson = (await allListRes.json()) as { docs: storeMod.KbDocListItem[] };
        assert.equal(allListJson.docs[0]?.id, docB.id);

        //M 测试 GET /api/kb/tags 频次降序统计。
        const tagsRes = await fetch(`${runtime.baseUrl}/api/kb/tags`);
        assert.equal(tagsRes.status, 200);
        const tagsJson = (await tagsRes.json()) as { ok: boolean; tags: storeMod.KbTagStat[] };
        assert.equal(tagsJson.ok, true);
        const publishedStat = tagsJson.tags.find((entry) => entry.tag === '状态.已发布');
        assert.equal(publishedStat?.count, 2);
      } finally {
        await runtime.server.close();
      }
    });
  });

  void test.it('4. [[双链]] 自动提取（含别名与画布 docId）及反向链接 backlinks 精确计算', async () => {
    await withTempDir('kb-links-', async (tempDir) => {
      const runtime = await startTestKnowledgeServer({ dataDir: tempDir, token: 'kb-links-token' });
      try {
        const extracted = storeMod.extractWikiLinks(
          '关联 [[核心架构]]、[[交互画布|画布别名]] 与重复 [[核心架构|再次提及]]',
          {
            nodes: [{ id: 'n1', docId: 'kb_001122334455', label: '卡片' }],
            edges: [],
          },
        );
        assert.deepEqual(extracted, ['核心架构', '交互画布', 'kb_001122334455']);

        const targetDoc = runtime.store.createDoc({
          title: '核心架构',
          docType: 'markdown',
          content: '系统核心边界说明。',
        });
        const sourceByTitle = runtime.store.createDoc({
          title: '研发周报',
          docType: 'markdown',
          content: '本周完成 [[核心架构|主线边界]] 梳理。',
        });
        const sourceByCanvas = runtime.store.createDoc({
          title: '架构全景画布',
          docType: 'canvas',
          content: '可视化架构依赖图。',
          canvas: {
            nodes: [{ id: 'c1', docId: targetDoc.id, label: '核心节点' }],
            edges: [],
          },
        });

        const detailRes = await fetch(`${runtime.baseUrl}/api/kb/docs/${targetDoc.id}`);
        assert.equal(detailRes.status, 200);
        const detailJson = (await detailRes.json()) as { ok: boolean; doc: storeMod.KbDocDetail };
        const backlinkIds = detailJson.doc.backlinks.map((entry) => entry.id);
        assert.equal(backlinkIds.includes(sourceByTitle.id), true);
        assert.equal(backlinkIds.includes(sourceByCanvas.id), true);
        assert.equal(detailJson.doc.backlinks.length, 2);
      } finally {
        await runtime.server.close();
      }
    });
  });

  void test.it('5. GET /api/kb/graph 实时关系图谱边生成（wikilink + canvas）与按标签筛选子图', async () => {
    await withTempDir('kb-graph-', async (tempDir) => {
      const runtime = await startTestKnowledgeServer({ dataDir: tempDir, token: 'kb-graph-token' });
      try {
        const docCore = runtime.store.createDoc({
          title: '知识引擎',
          docType: 'markdown',
          content: '基础存储引擎。',
          tags: ['后端', '核心'],
        });
        const docWiki = runtime.store.createDoc({
          title: '检索策略',
          docType: 'markdown',
          content: '依赖于 [[知识引擎]] 的 FTS5 虚表。',
          tags: ['后端'],
        });
        const docCanvas = runtime.store.createDoc({
          title: '知识图谱画布',
          docType: 'canvas',
          content: '画布视图。',
          canvas: {
            nodes: [{ id: 'node-core', docId: docCore.id, label: '核心存储' }],
            edges: [],
          },
          tags: ['后端', '可视化'],
        });
        runtime.store.createDoc({
          title: '无关行政公告',
          docType: 'markdown',
          content: '放假通知。',
          tags: ['行政'],
        });

        const fullGraphRes = await fetch(`${runtime.baseUrl}/api/kb/graph`);
        assert.equal(fullGraphRes.status, 200);
        const fullGraph = (await fullGraphRes.json()) as { ok: boolean } & storeMod.KbGraphResult;
        assert.equal(fullGraph.ok, true);
        assert.equal(fullGraph.nodes.length, 4);

        const wikiEdge = fullGraph.edges.find(
          (edge) => edge.source === docWiki.id && edge.target === docCore.id && edge.kind === 'wikilink',
        );
        assert.notEqual(wikiEdge, undefined);

        const canvasEdge = fullGraph.edges.find(
          (edge) => edge.source === docCanvas.id && edge.target === docCore.id && edge.kind === 'canvas',
        );
        assert.notEqual(canvasEdge, undefined);

        const coreNode = fullGraph.nodes.find((node) => node.id === docCore.id);
        assert.equal((coreNode?.degree ?? 0) >= 2, true);

        //M 按标签「后端」过滤子图，应自动剔除「无关行政公告」且保留双链与画布边。
        const filteredGraphRes = await fetch(
          `${runtime.baseUrl}/api/kb/graph?${new URLSearchParams({ tag: '#后端' }).toString()}`,
        );
        assert.equal(filteredGraphRes.status, 200);
        const filteredGraph = (await filteredGraphRes.json()) as storeMod.KbGraphResult;
        assert.equal(filteredGraph.nodes.length, 3);
        assert.equal(
          filteredGraph.nodes.some((node) => node.title === '无关行政公告'),
          false,
        );
        assert.equal(
          filteredGraph.edges.some((edge) => edge.kind === 'wikilink'),
          true,
        );
        assert.equal(
          filteredGraph.edges.some((edge) => edge.kind === 'canvas'),
          true,
        );
      } finally {
        await runtime.server.close();
      }
    });
  });

  void test.it('6. GET /api/kb/export 与 POST /api/kb/memory/search 标准对外接口', async () => {
    await withTempDir('kb-export-mem-', async (tempDir) => {
      const runtime = await startTestKnowledgeServer({ dataDir: tempDir, token: 'kb-mem-token' });
      try {
        const docOne = runtime.store.createDoc({
          title: '发布检查清单',
          docType: 'markdown',
          content: '上线前必须完成安全基线回归与知识库快照备份。',
          tags: ['#流程.发布', '安全'],
        });
        runtime.store.createDoc({
          title: '历史归档方案',
          docType: 'markdown',
          content: '旧版已废弃流程说明。',
          tags: ['历史'],
          status: 'archived',
        });

        const exportRes = await fetch(`${runtime.baseUrl}/api/kb/export`);
        assert.equal(exportRes.status, 200);
        const exportJson = (await exportRes.json()) as { ok: boolean } & storeMod.KbExportSnapshot;
        assert.equal(exportJson.ok, true);
        assert.equal(exportJson.version, storeMod.KB_SCHEMA_VERSION);
        assert.equal(exportJson.docCount, 2);
        assert.equal(exportJson.docs.length, 2);

        const memRes = await fetch(`${runtime.baseUrl}/api/kb/memory/search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: '安全 快照备份',
            tags: ['#流程.发布'],
            limit: 5,
          }),
        });
        assert.equal(memRes.status, 200);
        const memJson = (await memRes.json()) as { ok: boolean } & storeMod.SearchKbMemoryResult;
        assert.equal(memJson.ok, true);
        assert.equal(memJson.total, 1);
        assert.equal(memJson.items[0]?.docId, docOne.id);
        assert.equal(memJson.items[0]?.title, '发布检查清单');
        assert.equal(memJson.items[0]?.docType, 'markdown');
        assert.equal(memJson.items[0]?.snippet.includes('安全'), true);
        assert.equal(typeof memJson.items[0]?.updatedAt, 'number');
      } finally {
        await runtime.server.close();
      }
    });
  });

  void test.it('7. SEC-01 远端 401/200 鉴权、SEC-03 静态目录与符号链接穿越拦截、shutdown 与 config.yaml 复用', async () => {
    const symlinkTempDir = testTmp.createSymlinkTestTempDir('kb-sec-');
    try {
      const dataDir = path.join(symlinkTempDir, 'data');
      const staticDir = path.join(symlinkTempDir, 'dist-knowledge');
      const assetsDir = path.join(staticDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><h1>KB UI</h1>', 'utf8');
      fs.writeFileSync(path.join(assetsDir, 'app.js'), 'console.log("kb");', 'utf8');

      //M 在静态目录外部放置敏感文件，并尝试在 assets 内创建越界符号链接。
      const outsideSecretFile = path.join(symlinkTempDir, 'outside-secret.txt');
      fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_VALUE', 'utf8');
      const symlinkPath = path.join(assetsDir, 'escape-link.txt');
      const symlinkCreated = testTmp.tryCreateFileSymlink(outsideSecretFile, symlinkPath);

      const kbStore = new storeMod.KnowledgeStore({ dataDir });
      const kbServer = new serverMod.KnowledgeServer({
        store: kbStore,
        host: '127.0.0.1',
        port: 0,
        token: 'super-secret-kb-token',
        dataDirName: 'data',
        webDistDir: staticDir,
      });

      try {
        const fastifyApp = kbServer.getFastify();

        //M SEC-01：远端健康探针无需鉴权放行，且绝不泄露令牌。
        const remoteHealth = await fastifyApp.inject({
          method: 'GET',
          url: '/api/kb/health',
          remoteAddress: '203.0.113.42',
        });
        assert.equal(remoteHealth.statusCode, 200);
        assert.equal(remoteHealth.body.includes('super-secret-kb-token'), false);
        const healthBody = remoteHealth.json() as {
          ok: boolean;
          service: string;
          version: string;
          docCount: number;
          tagCount: number;
        };
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.service, 'jimubots-knowledge');
        assert.equal(healthBody.version, '0.8.007');

        //M SEC-01：远端未携带令牌 -> 401；错误令牌 -> 401；Bearer 与 x-jimu-token 正确 -> 200。
        const remoteNoAuth = await fastifyApp.inject({
          method: 'GET',
          url: '/api/kb/docs',
          remoteAddress: '203.0.113.42',
        });
        assert.equal(remoteNoAuth.statusCode, 401);
        assert.equal(remoteNoAuth.body.includes('super-secret-kb-token'), false);

        const remoteWrongAuth = await fastifyApp.inject({
          method: 'GET',
          url: '/api/kb/docs',
          remoteAddress: '203.0.113.42',
          headers: { authorization: 'Bearer wrong-token' },
        });
        assert.equal(remoteWrongAuth.statusCode, 401);

        const remoteBearerOk = await fastifyApp.inject({
          method: 'GET',
          url: '/api/kb/docs',
          remoteAddress: '203.0.113.42',
          headers: { authorization: 'Bearer super-secret-kb-token' },
        });
        assert.equal(remoteBearerOk.statusCode, 200);

        const remoteHeaderOk = await fastifyApp.inject({
          method: 'GET',
          url: '/api/kb/docs',
          remoteAddress: '203.0.113.42',
          headers: { 'x-jimu-token': 'super-secret-kb-token' },
        });
        assert.equal(remoteHeaderOk.statusCode, 200);

        //M SEC-03：正常静态页面与资源返回 200；目录穿越与符号链接越界返回 403。
        const indexRes = await fastifyApp.inject({ method: 'GET', url: '/' });
        assert.equal(indexRes.statusCode, 200);
        assert.equal(indexRes.body.includes('KB UI'), true);

        const assetRes = await fastifyApp.inject({ method: 'GET', url: '/assets/app.js' });
        assert.equal(assetRes.statusCode, 200);

        const dotdotOutcome = serverMod.resolveSafeStaticAsset({
          staticRoot: staticDir,
          requestPath: '/assets/../../outside-secret.txt',
        });
        assert.equal(dotdotOutcome.status, 'traversal');

        const encodedOutcome = serverMod.resolveSafeStaticAsset({
          staticRoot: staticDir,
          requestPath: '/assets/%2e%2e/%2e%2e/outside-secret.txt',
        });
        assert.equal(encodedOutcome.status, 'traversal');

        const backslashRes = await fastifyApp.inject({
          method: 'GET',
          url: '/assets/..%5c..%5coutside-secret.txt',
        });
        assert.equal(backslashRes.statusCode, 403);
        assert.equal(backslashRes.body.includes('TOP_SECRET_VALUE'), false);

        if (symlinkCreated) {
          const symlinkRes = await fastifyApp.inject({
            method: 'GET',
            url: '/assets/escape-link.txt',
          });
          assert.equal(symlinkRes.statusCode, 403);
          assert.equal(symlinkRes.body.includes('TOP_SECRET_VALUE'), false);
        }

        //M 真实 TCP 原始报文对抗 SEC-03：绕过浏览器/inject URL 归一化直发 `..` 与 `%2e%2e`，必须严格 403 拦截。
        const liveListen = await kbServer.start();
        const rawDotdot = await sendRawHttpGet({
          port: liveListen.port,
          rawPath: '/assets/../../outside-secret.txt',
        });
        assert.equal(rawDotdot.statusCode, 403);
        assert.equal(rawDotdot.rawResponse.includes('TOP_SECRET_VALUE'), false);

        const rawEncodedDotdot = await sendRawHttpGet({
          port: liveListen.port,
          rawPath: '/assets/%2e%2e/%2e%2e/outside-secret.txt',
        });
        assert.equal(rawEncodedDotdot.statusCode, 403);
        assert.equal(rawEncodedDotdot.rawResponse.includes('TOP_SECRET_VALUE'), false);
      } finally {
        await kbServer.close();
      }

      //M SEC-01 未配置令牌时，远端一律 401 拒绝；且前端未构建时 GET / 返回清晰 503 JSON。
      const noTokenStore = new storeMod.KnowledgeStore({ dataDir: path.join(symlinkTempDir, 'no-token') });
      const noTokenServer = new serverMod.KnowledgeServer({
        store: noTokenStore,
        host: '127.0.0.1',
        port: 0,
        token: '',
        dataDirName: 'no-token',
        webDistDir: path.join(symlinkTempDir, 'missing-dist'),
      });
      try {
        const remoteRejected = await noTokenServer.getFastify().inject({
          method: 'GET',
          url: '/api/kb/docs',
          remoteAddress: '198.51.100.7',
        });
        assert.equal(remoteRejected.statusCode, 401);

        const unbuiltRes = await noTokenServer.getFastify().inject({ method: 'GET', url: '/' });
        assert.equal(unbuiltRes.statusCode, 503);
        const unbuiltJson = unbuiltRes.json() as { ok: boolean; code: string };
        assert.equal(unbuiltJson.ok, false);
        assert.equal(unbuiltJson.code, 'WEB_NOT_BUILT');
      } finally {
        await noTokenServer.close();
      }

      //M CLI 复用 config.yaml server.token + POST /api/kb/admin/shutdown 优雅退出释放端口与 WAL。
      const cliDataDir = path.join(symlinkTempDir, 'cli-data');
      fs.mkdirSync(cliDataDir, { recursive: true });
      fs.writeFileSync(
        path.join(cliDataDir, 'config.yaml'),
        'server:\n  host: 127.0.0.1\n  port: 30186\n  token: yaml-reused-token-99\n',
        'utf8',
      );
      assert.equal(mainMod.readServerTokenFromConfigYaml(cliDataDir), 'yaml-reused-token-99');

      let startedPort = 0;
      const startedReady = new Promise<void>((resolveReady) => {
        const mainPromise = mainMod.runKnowledgeMain(
          ['serve', '--data', cliDataDir, '--host', '127.0.0.1', '--port', '0'],
          {
            onStarted: (listenInfo) => {
              startedPort = listenInfo.port;
              resolveReady();
            },
          },
        );
        void mainPromise.then((exitCode) => {
          assert.equal(exitCode, 0);
        });
      });

      await startedReady;
      assert.equal(startedPort > 0, true);

      const liveHealthRes = await fetch(`http://127.0.0.1:${String(startedPort)}/api/kb/health`);
      assert.equal(liveHealthRes.status, 200);

      const shutdownRes = await fetch(`http://127.0.0.1:${String(startedPort)}/api/kb/admin/shutdown`, {
        method: 'POST',
      });
      assert.equal(shutdownRes.status, 200);
      const shutdownJson = (await shutdownRes.json()) as { ok: boolean; shuttingDown: boolean };
      assert.equal(shutdownJson.ok, true);
      assert.equal(shutdownJson.shuttingDown, true);

      //M 等待端口释放并验证优雅退出后连接被拒绝。
      let portClosed = false;
      for (let attempt = 0; attempt < 25; attempt += 1) {
        await new Promise((resolveWait) => {
          setTimeout(resolveWait, 40);
        });
        try {
          await fetch(`http://127.0.0.1:${String(startedPort)}/api/kb/health`);
        } catch {
          portClosed = true;
          break;
        }
      }
      assert.equal(portClosed, true);
    } finally {
      testTmp.removeTestTempDir(symlinkTempDir);
    }
  });
});
