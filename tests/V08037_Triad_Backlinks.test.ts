/**
 * JimuBots v0.8.037 Track B 专项验收测试（知识库 `[[双链]]` 解析索引与反向链接 / Triad Backlinks 引擎）：
 * 1. Markdown `[[标题]]`、`[[docId|别名]]`、`[[标题#锚点]]` 精确提取，严格跳过围栏代码块与行内代码及链接数上限防护；
 * 2. `#762` 零旧表 ALTER 迁表（独立 `kb_links` 边表 + 老库惰性全量建索引），文档增/改/删自动同步且无残留脏边，索引异常不破坏原文档保存；
 * 3. `POST/DELETE /api/knowledge/links` 显式跨实体 URN 绑定与解绑（含非法 URN 400 拦截）及 `GET /api/knowledge/graph` 上限与图谱返回；
 * 4. 权限边界校验（匿名 401、只读/协同角色写操作 403、受限角色读取私密文档 403 且公开文档反链/出链/图谱零泄露私密文档标题）。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import * as test from 'bun:test';
import * as fastifyMod from 'fastify';
import * as kbServerMod from '../apps/knowledge/server/Server.ts';
import * as kbStoreMod from '../apps/knowledge/server/Store.ts';
import * as kbPlugin from '../apps/knowledge/server/markdown/index.ts';
import * as securityMod from '../src/utils/Security.ts';
import * as webStaticMod from '../src/utils/WebStatic.ts';
import * as testTmp from './TestTmp.ts';

/** 文档双向链接接口响应结构。 */
interface DocLinksApiPayload {
  readonly ok: boolean;                                                /** 请求是否成功 */
  readonly docId: string;                                              /** 目标文档 ID */
  readonly urn: string;                                                /** 目标文档 URN */
  readonly outgoing: readonly kbPlugin.ResolvedLinkItem[];             /** 出链列表 */
  readonly backlinks: readonly kbPlugin.ResolvedLinkItem[];            /** 反向链接列表 */
  readonly unresolvedTargets: readonly kbPlugin.UnresolvedLinkTarget[];/** 未解析目标列表 */
}

/** 显式绑定边接口响应结构。 */
interface CreateLinkApiPayload {
  readonly ok: boolean;                          /** 请求是否成功 */
  readonly link: kbPlugin.KbLinkEdgeRecord;      /** 落库后的边记录 */
}

/** 解绑边接口响应结构。 */
interface DeleteLinkApiPayload {
  readonly ok: boolean;            /** 请求是否成功 */
  readonly deleted: boolean;       /** 是否真实删除 */
  readonly deletedCount: number;   /** 删除行数 */
}

/** 知识图谱接口响应结构。 */
interface GraphApiPayload {
  readonly ok: boolean;                                 /** 请求是否成功 */
  readonly nodes: readonly kbStoreMod.KbGraphNode[];    /** 图谱节点列表 */
  readonly edges: readonly kbStoreMod.KbGraphEdge[];    /** 图谱边列表 */
  readonly truncated?: boolean;                         /** 是否发生上限截断 */
}

/** 错误响应结构。 */
interface ErrorApiPayload {
  readonly ok: boolean;      /** 固定为 false */
  readonly code?: string;    /** 结构化错误码 */
  readonly error: string;    /** 错误说明 */
}

/**
 * 在隔离临时目录内执行异步测试并在结束时自动清理。
 * @param prefix 临时目录名称前缀。
 * @param fn 异步测试逻辑回调。
 */
async function withTempDir(prefix: string, fn: (tempDir: string) => Promise<void>): Promise<void> {
  const tempDir = testTmp.createTestTempDir(prefix);
  try {
    await fn(tempDir);
  } finally {
    testTmp.removeTestTempDir(tempDir);
  }
}

void test.describe('v0.8.037 Track B：知识库 [[双链]] 索引与 Triad Backlinks 引擎验收', () => {
  void test.it('1. Markdown [[双链]] 精确解析（标题/ID/别名/锚点）+ 跳过代码块与行内代码 + 上限防 DoS', () => {
    const sampleMarkdown = [
      '# 架构导览',
      '',
      '正常引用 [[系统总览]]、带别名 [[kb_0123456789ab|底座规范]]、带小节锚点 [[安全基线#SEC-03]] 与组合 [[部署手册#容器化|部署指南]]。',
      '行内代码中的 `[[不应匹配的行内代码]]` 和双反引号 ``[[也不应匹配]]`` 必须完全跳过，转义 \\[[转义目标]] 也不应匹配。',
      '',
      '```markdown',
      '围栏代码块内 [[围栏反引号假链接]] 与 [[kb_fake00000001|假别名]] 必须跳过',
      '```',
      '',
      '~~~ts',
      'const ignored = "[[波浪号围栏假链接]]";',
      '~~~',
      '',
      '代码块恢复后的 [[收尾文档]] 应正常提取。',
    ].join('\n');

    const parsed = kbPlugin.parseMarkdownWikiLinks({ content: sampleMarkdown });
    assert.equal(parsed.length, 5);

    assert.equal(parsed[0]?.rawTarget, '系统总览');
    assert.equal(parsed[0]?.anchor, '');
    assert.equal(parsed[0]?.alias, '');
    assert.equal(parsed[0]?.lineNumber, 3);
    assert.equal(parsed[0]?.snippet.includes('[[系统总览]]'), true);

    assert.equal(parsed[1]?.rawTarget, 'kb_0123456789ab');
    assert.equal(parsed[1]?.alias, '底座规范');
    assert.equal(parsed[1]?.anchor, '');

    assert.equal(parsed[2]?.rawTarget, '安全基线');
    assert.equal(parsed[2]?.anchor, 'SEC-03');
    assert.equal(parsed[2]?.alias, '');

    assert.equal(parsed[3]?.rawTarget, '部署手册');
    assert.equal(parsed[3]?.anchor, '容器化');
    assert.equal(parsed[3]?.alias, '部署指南');

    assert.equal(parsed[4]?.rawTarget, '收尾文档');
    assert.equal(parsed[4]?.lineNumber, 14);

    //M 验证单文档链接数上限保护防 DoS。
    const manyLinksLines: string[] = [];
    for (let idx = 0; idx < 260; idx += 1) {
      manyLinksLines.push(`引用 [[目标文档_${String(idx)}]]`);
    }
    const defaultCapped = kbPlugin.parseMarkdownWikiLinks({ content: manyLinksLines.join('\n') });
    assert.equal(defaultCapped.length, kbPlugin.DEFAULT_MAX_WIKILINKS_PER_DOC);

    const customCapped = kbPlugin.parseMarkdownWikiLinks({
      content: manyLinksLines.join('\n'),
      maxLinks: 7,
    });
    assert.equal(customCapped.length, 7);

    //M 验证三栏 URN 白名单格式与非法 URN 拦截。
    const validKb = kbPlugin.validateTriadUrn({ urn: 'jimu://kb/kb_0123456789ab#sec_1' });
    assert.equal(validKb.kind, 'kb');
    assert.equal(validKb.entityId, 'kb_0123456789ab');
    assert.equal(validKb.anchor, 'sec_1');

    const validCt = kbPlugin.validateTriadUrn({ urn: 'jimu://ctlist/item_42#blk_9a' });
    assert.equal(validCt.kind, 'ctlist');
    assert.equal(validCt.baseUrn, 'jimu://ctlist/item_42');

    const validMem = kbPlugin.validateTriadUrn({ urn: 'jimu://mem/mem-doc.01' });
    assert.equal(validMem.kind, 'mem');

    const badUrns = [
      '',
      'http://example.com/doc',
      'jimu://shell/rm_rf',
      'jimu://kb/../secret',
      'jimu://kb/doc with space',
      'jimu://ctlist/item/nested',
      'jimu://mem/doc#bad/anchor',
    ];
    for (const badUrn of badUrns) {
      assert.throws(() => kbPlugin.validateTriadUrn({ urn: badUrn }), /BAD_URN|非法 URN|穿越/u);
    }
  });

  void test.it('2. 文档增/改/删自动同步 kb_links 且无残留脏边 + 零旧表 ALTER + 老库惰性建索引 + 容错不破保存', async () => {
    await withTempDir('kb-v0837-sync-', async (tempDir) => {
      const store = new kbStoreMod.KnowledgeStore({ dataDir: tempDir });
      try {
        //M 验证 #762 零旧表 ALTER：kb_docs 列保持原样，kb_links 为独立新表。
        const roDb = new sqlite.Database(store.getDbFilePath(), { readonly: true });
        try {
          const tableRows = roDb
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table';")
            .all();
          const tableNames = new Set(tableRows.map((row) => row.name));
          assert.equal(tableNames.has('kb_docs'), true);
          assert.equal(tableNames.has('kb_links'), true);

          const kbDocsCols = roDb.query<{ name: string }, []>('PRAGMA table_info(kb_docs);').all();
          assert.deepEqual(
            kbDocsCols.map((col) => col.name),
            [
              'id',
              'title',
              'doc_type',
              'content',
              'canvas_json',
              'tags_json',
              'links_out_json',
              'pinned',
              'status',
              'meta_json',
              'created_at',
              'updated_at',
            ],
          );
        } finally {
          roDb.close(true);
        }

        //M 先建 A（引用尚未存在的 B），确认进入 unresolvedTargets；再建 B，确认自动收敛为 resolved 出链与反链。
        const docA = store.createDoc({
          title: '索引入口文档',
          content: '前置依赖 [[架构核心]] 以及尚未编写的 [[未来规划#阶段二]]。',
        });
        const linksABefore = store.getDocLinks({ id: docA.id });
        assert.notEqual(linksABefore, undefined);
        assert.equal(linksABefore?.outgoing.length, 0);
        assert.equal(linksABefore?.unresolvedTargets.length, 2);

        const docB = store.createDoc({
          title: '架构核心',
          content: '核心边界与存储策略。',
        });
        const linksAAfterB = store.getDocLinks({ id: docA.id });
        assert.equal(linksAAfterB?.outgoing.length, 1);
        assert.equal(linksAAfterB?.outgoing[0]?.docId, docB.id);
        assert.equal(linksAAfterB?.outgoing[0]?.title, '架构核心');
        assert.equal(linksAAfterB?.unresolvedTargets.length, 1);
        assert.equal(linksAAfterB?.unresolvedTargets[0]?.rawTarget, '未来规划');
        assert.equal(linksAAfterB?.unresolvedTargets[0]?.anchor, '阶段二');

        const linksB = store.getDocLinks({ id: docB.id });
        assert.equal(linksB?.backlinks.length, 1);
        assert.equal(linksB?.backlinks[0]?.docId, docA.id);
        assert.equal(linksB?.backlinks[0]?.title, '索引入口文档');

        //M 建 C 后编辑 A：移除对 B 的引用，改为引用 [[C|别称]] 与代码块中的假引用 `[[架构核心]]`。
        const docC = store.createDoc({
          title: '插件规范',
          content: '插件边界与单对象入参规范。',
        });
        store.updateDoc({
          id: docA.id,
          content: `改链指向 [[${docC.id}|插件别称]]，并忽略行内 \`[[架构核心]]\`。`,
        });

        const linksBAfterEdit = store.getDocLinks({ id: docB.id });
        assert.equal(linksBAfterEdit?.backlinks.length, 0);

        const linksCAfterEdit = store.getDocLinks({ id: docC.id });
        assert.equal(linksCAfterEdit?.backlinks.length, 1);
        assert.equal(linksCAfterEdit?.backlinks[0]?.docId, docA.id);

        //M 给 C 绑定一条外部任务边后删除 C，验证 kb_links 中零残留 C 的 src_urn / dst_urn 脏边。
        store.createExplicitLink({
          srcUrn: 'jimu://ctlist/chk_cleanup_01',
          dstUrn: kbPlugin.buildKbDocUrn({ docId: docC.id }),
          linkType: 'kb_ref',
          snippet: '即将随文档删除一起清理',
        });
        const deleteRes = store.deleteDoc({ id: docC.id });
        assert.equal(deleteRes.deleted, true);

        const checkDirtyDb = new sqlite.Database(store.getDbFilePath(), { readonly: true });
        try {
          const dirtyRow = checkDirtyDb
            .query<{ total: number }, [string, string]>(
              'SELECT COUNT(*) AS total FROM kb_links WHERE src_urn LIKE ? OR dst_urn LIKE ?;',
            )
            .get(`%${docC.id}%`, `%${docC.id}%`);
          assert.equal(dirtyRow?.total, 0);
        } finally {
          checkDirtyDb.close(true);
        }

        const linksAAfterDelC = store.getDocLinks({ id: docA.id });
        assert.equal(linksAAfterDelC?.outgoing.length, 0);
        assert.equal(linksAAfterDelC?.unresolvedTargets.some((item) => item.rawTarget === docC.id), true);

        //M 容错验证：即使同步索引过程抛出异常，文档原保存流程仍必须 100% 成功落盘。
        const origSync = store.getBacklinkIndex().syncDocLinks.bind(store.getBacklinkIndex());
        store.getBacklinkIndex().syncDocLinks = () => {
          throw new Error('simulated_index_write_failure');
        };
        try {
          const resilientDoc = store.createDoc({
            title: '索引容错验证文档',
            content: '正文写入绝不能因边表异常而失败。',
          });
          const loaded = store.getDoc({ id: resilientDoc.id });
          assert.equal(loaded?.title, '索引容错验证文档');
          assert.equal(loaded?.content, '正文写入绝不能因边表异常而失败。');
        } finally {
          store.getBacklinkIndex().syncDocLinks = origSync;
        }
      } finally {
        store.close();
      }

      //M 验证空边表老库（无 kb_links 数据）在首次查询时惰性全量建索引。
      const legacyDir = path.join(tempDir, 'legacy-lazy');
      const legacyKbDir = path.join(legacyDir, 'knowledge');
      fs.mkdirSync(legacyKbDir, { recursive: true });
      const legacyDb = new sqlite.Database(path.join(legacyKbDir, 'kb.db'), { create: true });
      const ts = Date.now();
      legacyDb.exec(`
        CREATE TABLE kb_schema_version (
          component TEXT PRIMARY KEY,
          version INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE kb_docs (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, doc_type TEXT NOT NULL DEFAULT 'markdown',
          content TEXT NOT NULL DEFAULT '', canvas_json TEXT NOT NULL DEFAULT '{}',
          tags_json TEXT NOT NULL DEFAULT '[]', links_out_json TEXT NOT NULL DEFAULT '[]',
          pinned INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
          meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE kb_docs_fts USING fts5(doc_id UNINDEXED, title, content, tags_text);
      `);
      legacyDb
        .query('INSERT INTO kb_schema_version (component, version, updated_at) VALUES (?, ?, ?);')
        .run('knowledge', 1, ts);
      const legacyInsertSql = [
        'INSERT INTO kb_docs (',
        '  id, title, doc_type, content, canvas_json, tags_json,',
        '  links_out_json, pinned, status, meta_json, created_at, updated_at',
        ') VALUES (?, ?, \'markdown\', ?, \'{"nodes":[],"edges":[]}\', \'[]\', ?, 0, \'active\', \'{}\', ?, ?);',
      ].join(' ');
      legacyDb
        .query(legacyInsertSql)
        .run('kb_old_target01', '历史目标文档', '旧版目标正文。', '[]', ts, ts);
      legacyDb
        .query(legacyInsertSql)
        .run('kb_old_source01', '历史来源文档', '引用了 [[历史目标文档#第一章]]。', '["历史目标文档"]', ts, ts);
      legacyDb.close(true);

      const upgradedStore = new kbStoreMod.KnowledgeStore({ dataDir: legacyDir });
      try {
        const lazyLinks = upgradedStore.getDocLinks({ id: 'kb_old_target01' });
        assert.equal(lazyLinks?.backlinks.length, 1);
        assert.equal(lazyLinks?.backlinks[0]?.docId, 'kb_old_source01');
        assert.equal(lazyLinks?.backlinks[0]?.anchor, '第一章');
      } finally {
        upgradedStore.close();
      }
    });
  });

  void test.it('3. POST/DELETE /api/knowledge/links 显式 URN 绑定与解绑（非法 URN 400）+ GET /api/knowledge/graph', async () => {
    await withTempDir('kb-v0837-http-links-', async (tempDir) => {
      const store = new kbStoreMod.KnowledgeStore({ dataDir: tempDir });
      const server = new kbServerMod.KnowledgeServer({
        store,
        host: '127.0.0.1',
        port: 0,
        token: 'admin-secret-token-037',
        dataDirName: 'v0837-links',
      });

      try {
        const app = server.getFastify();
        const docArch = store.createDoc({
          title: '三栏图谱架构',
          content: '核心方案参考 [[接口契约#链接管理]]。',
          tags: ['架构'],
        });
        const docSpec = store.createDoc({
          title: '接口契约',
          content: '定义统一 URN 协议。',
          tags: ['架构'],
        });
        const docExtra = store.createDoc({
          title: '任务清单集成',
          content: '独立文档，将通过显式 URN 边挂接。',
          tags: ['架构'],
        });

        //M 显式绑定 CTList 任务 -> 知识文档。
        const bindCtRes = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          payload: {
            srcUrn: 'jimu://ctlist/chk_906#blk_01',
            dstUrn: `jimu://kb/${docArch.id}`,
            linkType: 'kb_ref',
            label: '任务 #906 三栏融合方案',
            snippet: '在工作清单中挂接三栏图谱架构文档',
          },
        });
        assert.equal(bindCtRes.statusCode, 200);
        const bindCtJson = bindCtRes.json<CreateLinkApiPayload>();
        assert.equal(bindCtJson.ok, true);
        assert.equal(bindCtJson.link.srcUrn, 'jimu://ctlist/chk_906#blk_01');
        assert.equal(bindCtJson.link.dstUrn, `jimu://kb/${docArch.id}`);

        //M 显式绑定 知识文档 -> jimumem 记忆节点，以及 知识文档 <-> 知识文档。
        const bindMemRes = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          payload: {
            srcUrn: `jimu://kb/${docArch.id}`,
            dstUrn: 'jimu://mem/mem_triad_01',
            linkType: 'related',
            label: '长期语义记忆快照',
            snippet: '关联右侧记忆图谱',
          },
        });
        assert.equal(bindMemRes.statusCode, 200);

        const bindKbRes = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          payload: {
            srcUrn: `jimu://kb/${docSpec.id}`,
            dstUrn: `jimu://kb/${docExtra.id}`,
            linkType: 'manual',
            label: '人工关联集成文档',
          },
        });
        assert.equal(bindKbRes.statusCode, 200);

        //M 查询 GET /api/knowledge/docs/:id/links 核验出链、反链与字段完整度。
        const linksRes = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${docArch.id}/links`,
        });
        assert.equal(linksRes.statusCode, 200);
        const linksJson = linksRes.json<DocLinksApiPayload>();
        assert.equal(linksJson.ok, true);
        assert.equal(linksJson.docId, docArch.id);
        assert.equal(linksJson.outgoing.some((item) => item.docId === docSpec.id && item.anchor === '链接管理'), true);
        assert.equal(
          linksJson.outgoing.some((item) => item.urn === 'jimu://mem/mem_triad_01' && item.entityKind === 'mem'),
          true,
        );
        assert.equal(
          linksJson.backlinks.some(
            (item) =>
              item.urn === 'jimu://ctlist/chk_906#blk_01'
              && item.entityKind === 'ctlist'
              && item.linkType === 'kb_ref'
              && item.snippet.includes('挂接'),
          ),
          true,
        );

        //M 非法 URN 必须返回 400 拦截。
        const badUrnRes = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          payload: {
            srcUrn: 'https://evil.invalid/xss',
            dstUrn: `jimu://kb/${docArch.id}`,
          },
        });
        assert.equal(badUrnRes.statusCode, 400);
        assert.equal(badUrnRes.json<ErrorApiPayload>().code, 'BAD_URN');

        const selfLoopRes = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          payload: {
            srcUrn: `jimu://kb/${docArch.id}`,
            dstUrn: `jimu://kb/${docArch.id}`,
          },
        });
        assert.equal(selfLoopRes.statusCode, 400);

        //M 验证 GET /api/knowledge/graph 返回节点与边（含 3 篇 kb 文档 + 2 个关联 ctlist/mem 外部实体节点，以及 wikilink 与 explicit 边）与上限保护。
        const graphRes = await app.inject({
          method: 'GET',
          url: '/api/knowledge/graph?includeTagEdges=false',
        });
        assert.equal(graphRes.statusCode, 200);
        const graphJson = graphRes.json<GraphApiPayload>();
        assert.equal(graphJson.ok, true);
        assert.equal(graphJson.nodes.length, 5);
        const kbDocIdSet = new Set([docArch.id, docSpec.id, docExtra.id]);
        assert.equal(graphJson.nodes.filter((node) => kbDocIdSet.has(node.id)).length, 3);
        assert.equal(
          graphJson.nodes.some((node) => node.id === 'jimu://ctlist/chk_906#blk_01'),
          true,
        );
        assert.equal(
          graphJson.nodes.some((node) => node.id === 'jimu://mem/mem_triad_01'),
          true,
        );
        assert.equal(
          graphJson.edges.some(
            (edge) => edge.source === docArch.id && edge.target === docSpec.id && edge.kind === 'wikilink',
          ),
          true,
        );
        assert.equal(
          graphJson.edges.some(
            (edge) => edge.source === docSpec.id && edge.target === docExtra.id && edge.kind === 'explicit',
          ),
          true,
        );

        const cappedGraphRes = await app.inject({
          method: 'GET',
          url: '/api/knowledge/graph?maxNodes=2',
        });
        assert.equal(cappedGraphRes.statusCode, 200);
        const cappedGraphJson = cappedGraphRes.json<GraphApiPayload>();
        assert.equal(cappedGraphJson.nodes.length, 2);
        assert.equal(cappedGraphJson.truncated, true);

        //M 解除显式绑定并确认反链立即消失。
        const delLinkRes = await app.inject({
          method: 'DELETE',
          url: '/api/knowledge/links',
          payload: {
            srcUrn: 'jimu://ctlist/chk_906#blk_01',
            dstUrn: `jimu://kb/${docArch.id}`,
          },
        });
        assert.equal(delLinkRes.statusCode, 200);
        const delLinkJson = delLinkRes.json<DeleteLinkApiPayload>();
        assert.equal(delLinkJson.ok, true);
        assert.equal(delLinkJson.deleted, true);

        const afterUnbindRes = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${docArch.id}/links`,
        });
        assert.equal(afterUnbindRes.statusCode, 200);
        assert.equal(
          afterUnbindRes.json<DocLinksApiPayload>().backlinks.some((item) => item.urn.startsWith('jimu://ctlist/')),
          false,
        );
      } finally {
        await server.close();
      }
    });
  });

  void test.it('4. 权限边界校验：匿名 401、只读角色写 403、受限角色绝不泄露私密文档标题与反链', async () => {
    await withTempDir('kb-v0837-rbac-', async (tempDir) => {
      const store = new kbStoreMod.KnowledgeStore({ dataDir: tempDir });
      const adminToken = 'v0837-admin-token-aaa';
      const guestToken = 'v0837-guest-token-bbb';
      const workerToken = 'v0837-worker-token-ccc';
      const memberToken = 'v0837-member-token-ddd';

      const server = new kbServerMod.KnowledgeServer({
        store,
        host: '127.0.0.1',
        port: 0,
        token: adminToken,
        dataDirName: 'v0837-rbac',
        roleTokens: [
          { token: guestToken, role: 'guest', userId: 'usr_guest_1', allowedWorkspaces: ['public'] },
          { token: workerToken, role: 'worker_relay', userId: 'usr_worker_1' },
          { token: memberToken, role: 'member', userId: 'usr_member_1', allowedWorkspaces: ['teamA'] },
        ],
      });

      try {
        const app = server.getFastify();
        const remoteIp = '203.0.113.88';

        const secretDoc = store.createDoc({
          title: '绝密收购财务模型',
          content: '机密评估引用了 [[公开产品手册]]。',
          tags: ['私密', '财务'],
          meta: { visibility: 'private', ownerId: 'usr_boss_0', workspace: 'executive' },
        });
        const publicDoc = store.createDoc({
          title: '公开产品手册',
          content: '面向所有用户的公开说明，内部人员可进一步参阅 [[绝密收购财务模型]]。',
          tags: ['产品'],
          meta: { visibility: 'public', workspace: 'public' },
        });
        const teamADoc = store.createDoc({
          title: '团队 A 设计稿',
          content: '关联 [[公开产品手册]]。',
          tags: ['设计'],
          meta: { workspace: 'teamA' },
        });

        //M 4a. 匿名远端访问所有链接与图谱接口必须 401 拒绝。
        const anonLinks = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${publicDoc.id}/links`,
          remoteAddress: remoteIp,
        });
        assert.equal(anonLinks.statusCode, 401);

        const anonGraph = await app.inject({
          method: 'GET',
          url: '/api/knowledge/graph',
          remoteAddress: remoteIp,
        });
        assert.equal(anonGraph.statusCode, 401);

        const anonPost = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          remoteAddress: remoteIp,
          payload: { srcUrn: 'jimu://ctlist/t1', dstUrn: `jimu://kb/${publicDoc.id}` },
        });
        assert.equal(anonPost.statusCode, 401);

        const anonDel = await app.inject({
          method: 'DELETE',
          url: '/api/knowledge/links',
          remoteAddress: remoteIp,
          payload: { srcUrn: 'jimu://ctlist/t1', dstUrn: `jimu://kb/${publicDoc.id}` },
        });
        assert.equal(anonDel.statusCode, 401);

        //M 4b. guest 尝试直接读取私密文档或其链接接口 -> 403 且响应体绝不包含私密文档标题。
        const guestReadSecret = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${secretDoc.id}`,
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestReadSecret.statusCode, 403);
        assert.equal(guestReadSecret.body.includes('绝密收购财务模型'), false);

        const guestSecretLinks = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${secretDoc.id}/links`,
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestSecretLinks.statusCode, 403);
        assert.equal(guestSecretLinks.body.includes('绝密收购财务模型'), false);

        //M 4c. guest 读取公开文档详情、双向链接与知识图谱：绝不泄露私密文档或跨工作区文档标题与反链！
        const guestPublicLinks = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${publicDoc.id}/links`,
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestPublicLinks.statusCode, 200);
        assert.equal(guestPublicLinks.body.includes('绝密收购财务模型'), false);
        assert.equal(guestPublicLinks.body.includes(secretDoc.id), false);
        assert.equal(guestPublicLinks.body.includes('团队 A 设计稿'), false);
        const guestPublicJson = guestPublicLinks.json<DocLinksApiPayload>();
        assert.equal(guestPublicJson.backlinks.length, 0);
        assert.equal(guestPublicJson.outgoing.length, 0);

        const guestPublicDetail = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${publicDoc.id}`,
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestPublicDetail.statusCode, 200);
        assert.equal(guestPublicDetail.body.includes(secretDoc.id), false);

        const guestGraph = await app.inject({
          method: 'GET',
          url: '/api/knowledge/graph',
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestGraph.statusCode, 200);
        const guestGraphJson = guestGraph.json<GraphApiPayload>();
        assert.equal(guestGraphJson.nodes.length, 1);
        assert.equal(guestGraphJson.nodes[0]?.id, publicDoc.id);
        assert.equal(guestGraph.body.includes('绝密收购财务模型'), false);

        //M 4d. guest / worker_relay 无写权限调用 POST / DELETE /api/knowledge/links -> 403！
        for (const readonlyToken of [guestToken, workerToken]) {
          const postDenied = await app.inject({
            method: 'POST',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: { authorization: `Bearer ${readonlyToken}` },
            payload: { srcUrn: 'jimu://ctlist/task_ro', dstUrn: `jimu://kb/${publicDoc.id}` },
          });
          assert.equal(postDenied.statusCode, 403);

          const delDenied = await app.inject({
            method: 'DELETE',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: { authorization: `Bearer ${readonlyToken}` },
            payload: { srcUrn: 'jimu://ctlist/task_ro', dstUrn: `jimu://kb/${publicDoc.id}` },
          });
          assert.equal(delDenied.statusCode, 403);
        }

        //M 4e. member 仅可绑定有权访问的文档，绑定私密文档被 403 拦截；boss_admin 可见全量反链与图谱。
        const memberBindSecret = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${memberToken}` },
          payload: { srcUrn: 'jimu://ctlist/task_m1', dstUrn: `jimu://kb/${secretDoc.id}` },
        });
        assert.equal(memberBindSecret.statusCode, 403);

        const memberBindOwn = await app.inject({
          method: 'POST',
          url: '/api/knowledge/links',
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${memberToken}` },
          payload: { srcUrn: 'jimu://ctlist/task_m1', dstUrn: `jimu://kb/${teamADoc.id}` },
        });
        assert.equal(memberBindOwn.statusCode, 200);

        const adminPublicLinks = await app.inject({
          method: 'GET',
          url: `/api/knowledge/docs/${publicDoc.id}/links`,
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${adminToken}` },
        });
        assert.equal(adminPublicLinks.statusCode, 200);
        const adminPublicJson = adminPublicLinks.json<DocLinksApiPayload>();
        assert.equal(adminPublicJson.backlinks.some((item) => item.docId === secretDoc.id), true);
        assert.equal(adminPublicJson.outgoing.some((item) => item.docId === secretDoc.id), true);

        const adminGraph = await app.inject({
          method: 'GET',
          url: '/api/knowledge/graph',
          remoteAddress: remoteIp,
          headers: { authorization: `Bearer ${adminToken}` },
        });
        assert.equal(adminGraph.statusCode, 200);
        const adminGraphJson = adminGraph.json<GraphApiPayload>();
        assert.equal(adminGraphJson.nodes.length, 4);
        assert.equal(
          adminGraphJson.nodes.some((node) => node.id === 'jimu://ctlist/task_m1'),
          true,
        );
      } finally {
        await server.close();
      }
    });
  });

  void test.it(
    '5. P0-1 代理网关签名闭环：远端 guest 绝不回环提权 boss_admin、伪造/缺失签名 401、worker_relay 403、/api/knowledge/* 可达',
    async () => {
      await withTempDir('kb-v0837-gateway-p01-', async (tempDir) => {
        const sharedToken = 'shared-gateway-secret-v0837';
        const store = new kbStoreMod.KnowledgeStore({ dataDir: tempDir });
        let shutdownInvoked = false;
        const kbServer = new kbServerMod.KnowledgeServer({
          store,
          host: '127.0.0.1',
          port: 0,
          token: sharedToken,
          dataDirName: 'v0837-gateway',
          onShutdownRequested: () => {
            shutdownInvoked = true;
          },
        });
        const proxyApp = fastifyMod.fastify({ logger: false });

        try {
          const listenInfo = await kbServer.start();
          const upstreamOrigin = `http://${listenInfo.host}:${String(listenInfo.port)}`;

          const secretDoc = store.createDoc({
            title: '董事局绝密预案',
            content: '绝密预案正文关键词：网关提权防线',
            tags: ['私密', '董事局'],
            meta: { visibility: 'private', ownerId: 'usr_boss_0', workspace: 'executive' },
          });
          const publicDoc = store.createDoc({
            title: '公开帮助文档',
            content: '普通帮助内容关键词：网关提权防线',
            tags: ['帮助'],
            meta: { visibility: 'public', workspace: 'public' },
          });

          proxyApp.setErrorHandler((err, _req, reply) => {
            if (err instanceof securityMod.SecurityError) {
              void reply.code(err.statusCode).send({ ok: false, code: err.code, error: err.message });
              return;
            }
            void reply.code(500).send({ ok: false, error: String(err) });
          });

          const resolveMockProxyAuth = (req: fastifyMod.FastifyRequest): securityMod.AuthContext => {
            const authHeader = req.headers.authorization;
            if (authHeader === 'Bearer guest-session-tok') {
              return {
                verified: true,
                isLocal: false,
                role: 'guest',
                reason: 'session_token_verified',
                userId: 'usr_guest_proxy',
                allowedWorkspaces: ['public'],
              };
            }
            if (authHeader === 'Bearer worker-relay-tok') {
              return {
                verified: true,
                isLocal: false,
                role: 'worker_relay',
                reason: 'worker_token_verified',
              };
            }
            if (authHeader === `Bearer ${sharedToken}`) {
              return {
                verified: true,
                isLocal: false,
                role: 'boss_admin',
                reason: 'token_verified',
              };
            }
            return {
              verified: false,
              isLocal: false,
              role: 'anonymous',
              reason: 'invalid_token',
            };
          };

          webStaticMod.registerWebAndWorkbenchRoutes(proxyApp, resolveMockProxyAuth, {
            upstreamOrigin,
            serverToken: sharedToken,
          });

          const remoteIp = '198.51.100.25';
          const guestHeaders = { authorization: 'Bearer guest-session-tok' };
          const workerHeaders = { authorization: 'Bearer worker-relay-tok' };
          const adminHeaders = { authorization: `Bearer ${sharedToken}` };

          //M 5a. 远端 guest 经由主服务 /kb/* 与 /api/knowledge/* 代理，绝不能回环提权为 boss_admin！
          for (const forbiddenUrl of [
            '/kb/api/kb/export',
            '/kb/api/knowledge/export',
            '/api/knowledge/export',
          ]) {
            const exportRes = await proxyApp.inject({
              method: 'GET',
              url: forbiddenUrl,
              remoteAddress: remoteIp,
              headers: guestHeaders,
            });
            assert.equal(exportRes.statusCode, 403, `guest 访问 ${forbiddenUrl} 必须返回 403`);
          }

          for (const shutdownUrl of ['/kb/api/kb/admin/shutdown', '/api/knowledge/admin/shutdown']) {
            const shutdownRes = await proxyApp.inject({
              method: 'POST',
              url: shutdownUrl,
              remoteAddress: remoteIp,
              headers: guestHeaders,
            });
            assert.equal(shutdownRes.statusCode, 403, `guest 访问 ${shutdownUrl} 必须返回 403`);
          }
          assert.equal(shutdownInvoked, false);

          const guestProxyPostLink = await proxyApp.inject({
            method: 'POST',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: guestHeaders,
            payload: { srcUrn: 'jimu://ctlist/t_proxy', dstUrn: `jimu://kb/${publicDoc.id}` },
          });
          assert.equal(guestProxyPostLink.statusCode, 403);

          //M 5b. guest 经主服务代理读取 /api/knowledge/docs、/tags 与 /memory/search 严格裁剪私密文档。
          const guestDocsRes = await proxyApp.inject({
            method: 'GET',
            url: '/api/knowledge/docs',
            remoteAddress: remoteIp,
            headers: guestHeaders,
          });
          assert.equal(guestDocsRes.statusCode, 200);
          assert.equal(guestDocsRes.body.includes(secretDoc.title), false);
          assert.equal(guestDocsRes.body.includes(publicDoc.title), true);

          const guestTagsRes = await proxyApp.inject({
            method: 'GET',
            url: '/kb/api/kb/tags',
            remoteAddress: remoteIp,
            headers: guestHeaders,
          });
          assert.equal(guestTagsRes.statusCode, 200);
          assert.equal(guestTagsRes.body.includes('董事局'), false);
          assert.equal(guestTagsRes.body.includes('帮助'), true);

          const guestMemRes = await proxyApp.inject({
            method: 'POST',
            url: '/api/knowledge/memory/search',
            remoteAddress: remoteIp,
            headers: guestHeaders,
            payload: { query: '网关提权防线' },
          });
          assert.equal(guestMemRes.statusCode, 200);
          assert.equal(guestMemRes.body.includes(secretDoc.id), false);
          assert.equal(guestMemRes.body.includes(publicDoc.id), true);

          //M 5c. worker_relay 经由 /kb/* 与 /api/knowledge/* 必须被代理层 403 拦截。
          for (const workerBlockedUrl of ['/kb/api/kb/docs', '/kb/', '/api/knowledge/docs']) {
            const workerRes = await proxyApp.inject({
              method: 'GET',
              url: workerBlockedUrl,
              remoteAddress: remoteIp,
              headers: workerHeaders,
            });
            assert.equal(workerRes.statusCode, 403, `worker_relay 访问 ${workerBlockedUrl} 必须返回 403`);
          }

          //M 5d. boss_admin 通过主服务 /api/knowledge/* 正常可达并保留管理员权限。
          const adminExportRes = await proxyApp.inject({
            method: 'GET',
            url: '/api/knowledge/export',
            remoteAddress: remoteIp,
            headers: adminHeaders,
          });
          assert.equal(adminExportRes.statusCode, 200);
          assert.equal(adminExportRes.body.includes(secretDoc.id), true);

          //M 5e. 知识库服务端直连带 x-jimu-proxied=1 但缺少签名/签名伪造/过期时间窗：即使源 IP 为 127.0.0.1 也绝不回落 boss_admin！
          const kbApp = kbServer.getFastify();
          const missingSigRes = await kbApp.inject({
            method: 'GET',
            url: '/api/knowledge/docs',
            remoteAddress: '127.0.0.1',
            headers: {
              [securityMod.KNOWLEDGE_GATEWAY_PROXIED_HEADER]: '1',
            },
          });
          assert.equal(missingSigRes.statusCode, 401);

          const forgedSigRes = await kbApp.inject({
            method: 'GET',
            url: '/api/knowledge/docs',
            remoteAddress: '127.0.0.1',
            headers: {
              [securityMod.KNOWLEDGE_GATEWAY_PROXIED_HEADER]: '1',
              [securityMod.KNOWLEDGE_GATEWAY_AUTH_HEADER]: Buffer.from(
                JSON.stringify({ role: 'boss_admin', ts: Date.now() }),
                'utf8',
              ).toString('base64url'),
              [securityMod.KNOWLEDGE_GATEWAY_SIG_HEADER]: '0'.repeat(64),
            },
          });
          assert.equal(forgedSigRes.statusCode, 401);

          const expiredHeaders = securityMod.signKnowledgeGatewayAuth({
            auth: { verified: true, isLocal: false, role: 'boss_admin', reason: 'token_verified' },
            serverToken: sharedToken,
            nowMs: Date.now() - 120_000,
          });
          const expiredRes = await kbApp.inject({
            method: 'GET',
            url: '/api/knowledge/docs',
            remoteAddress: '127.0.0.1',
            headers: {
              [securityMod.KNOWLEDGE_GATEWAY_PROXIED_HEADER]: expiredHeaders.proxied,
              [securityMod.KNOWLEDGE_GATEWAY_AUTH_HEADER]: expiredHeaders.gatewayAuth,
              [securityMod.KNOWLEDGE_GATEWAY_SIG_HEADER]: expiredHeaders.gatewaySig,
            },
          });
          assert.equal(expiredRes.statusCode, 401);
        } finally {
          await proxyApp.close();
          await kbServer.close();
        }
      });
    },
  );

  void test.it(
    '6. P0-2 RBAC/IDOR/409防泄露/存在性Oracle封口：按 id 删边 IDOR 403、导出与关停 403、POST /docs 归属与越界、409 零私密反链',
    async () => {
      await withTempDir('kb-v0837-rbac-p02-', async (tempDir) => {
        const store = new kbStoreMod.KnowledgeStore({ dataDir: tempDir });
        const adminToken = 'p02-admin-tok';
        const memberToken = 'p02-member-tok';
        const guestToken = 'p02-guest-tok';

        const server = new kbServerMod.KnowledgeServer({
          store,
          host: '127.0.0.1',
          port: 0,
          token: adminToken,
          dataDirName: 'v0837-p02',
          roleTokens: [
            { token: memberToken, role: 'member', userId: 'usr_m_alpha', allowedWorkspaces: ['teamA'] },
            { token: guestToken, role: 'guest', userId: 'usr_g_beta', allowedWorkspaces: ['public'] },
          ],
        });

        try {
          const app = server.getFastify();
          const remoteIp = '203.0.113.99';
          const memberHeaders = { authorization: `Bearer ${memberToken}` };
          const guestHeaders = { authorization: `Bearer ${guestToken}` };

          const teamDoc = store.createDoc({
            title: '团队 A 协作文档',
            content: '初始团队正文',
            tags: ['团队A'],
            meta: { workspace: 'teamA', ownerId: 'usr_m_alpha' },
          });
          const secretDoc = store.createDoc({
            title: '机密并购清单',
            content: '机密文档反链引用了 [[团队 A 协作文档]]。',
            tags: ['私密', '机密标签'],
            meta: { visibility: 'private', ownerId: 'usr_boss_0', workspace: 'executive' },
          });

          //M 6a. 管理员创建一条指向私密文档的显式边与一条跨实体非 kb 边；member 按 id 尝试 IDOR 删除必须返 403！
          const secretEdge = store.createExplicitLink({
            srcUrn: 'jimu://ctlist/boss_task_1',
            dstUrn: `jimu://kb/${secretDoc.id}`,
            linkType: 'kb_ref',
          });
          const nonKbEdge = store.createExplicitLink({
            srcUrn: 'jimu://ctlist/boss_task_2',
            dstUrn: 'jimu://mem/boss_mem_2',
            linkType: 'related',
          });

          const idorSecretDel = await app.inject({
            method: 'DELETE',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: { id: secretEdge.id },
          });
          assert.equal(idorSecretDel.statusCode, 403);
          assert.notEqual(store.getExplicitLinkById({ id: secretEdge.id }), undefined);

          const idorNonKbDel = await app.inject({
            method: 'DELETE',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: { id: nonKbEdge.id },
          });
          assert.equal(idorNonKbDel.statusCode, 403);
          assert.notEqual(store.getExplicitLinkById({ id: nonKbEdge.id }), undefined);

          const missingEdgeDel = await app.inject({
            method: 'DELETE',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: { id: 999_999 },
          });
          assert.equal(missingEdgeDel.statusCode, 404);

          //M 6b. 存在性 Oracle 封口：member 绑定不存在 kb 文档与私密 kb 文档均返回完全相同的 403 FORBIDDEN_DOC。
          const bindMissingRes = await app.inject({
            method: 'POST',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: { srcUrn: 'jimu://ctlist/probe_1', dstUrn: 'jimu://kb/kb_000000000000' },
          });
          const bindForbiddenRes = await app.inject({
            method: 'POST',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: { srcUrn: 'jimu://ctlist/probe_1', dstUrn: `jimu://kb/${secretDoc.id}` },
          });
          assert.equal(bindMissingRes.statusCode, 403);
          assert.equal(bindForbiddenRes.statusCode, 403);
          assert.deepEqual(bindMissingRes.json<ErrorApiPayload>(), bindForbiddenRes.json<ErrorApiPayload>());

          const bindNonKbPairRes = await app.inject({
            method: 'POST',
            url: '/api/knowledge/links',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: { srcUrn: 'jimu://ctlist/t_a', dstUrn: 'jimu://mem/m_b' },
          });
          assert.equal(bindNonKbPairRes.statusCode, 403);

          //M 6c. GET /export 与 POST /admin/shutdown 对非管理员一律返 403（双前缀均对齐）。
          for (const nonAdminHeaders of [memberHeaders, guestHeaders]) {
            for (const exportUrl of ['/api/kb/export', '/api/knowledge/export']) {
              const expRes = await app.inject({
                method: 'GET',
                url: exportUrl,
                remoteAddress: remoteIp,
                headers: nonAdminHeaders,
              });
              assert.equal(expRes.statusCode, 403);
            }
            for (const stopUrl of ['/api/kb/admin/shutdown', '/api/knowledge/admin/shutdown']) {
              const stopRes = await app.inject({
                method: 'POST',
                url: stopUrl,
                remoteAddress: remoteIp,
                headers: nonAdminHeaders,
              });
              assert.equal(stopRes.statusCode, 403);
            }
          }

          //M 6d. POST /docs：非管理员强制覆写 meta.ownerId 并拦截越界 workspace。
          const spoofCreateRes = await app.inject({
            method: 'POST',
            url: '/api/knowledge/docs',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: {
              title: '成员新建合法文档',
              content: '团队内协作',
              meta: { ownerId: 'usr_boss_0', workspace: 'teamA' },
            },
          });
          assert.equal(spoofCreateRes.statusCode, 200);
          const createdPayload = spoofCreateRes.json<{ readonly ok: boolean; readonly doc: kbStoreMod.KbDocRecord }>();
          assert.equal(createdPayload.doc.meta.ownerId, 'usr_m_alpha');

          const crossWsCreateRes = await app.inject({
            method: 'POST',
            url: '/api/knowledge/docs',
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: {
              title: '越界工作区文档',
              content: '不应创建成功',
              meta: { workspace: 'executive' },
            },
          });
          assert.equal(crossWsCreateRes.statusCode, 403);

          //M 6e. 409 CONFLICT 绝不向 member 泄露私密反链标题或 ID！
          const conflictRes = await app.inject({
            method: 'PATCH',
            url: `/api/knowledge/docs/${teamDoc.id}`,
            remoteAddress: remoteIp,
            headers: memberHeaders,
            payload: {
              content: '带过期时间戳的编辑冲突',
              expectedUpdatedAt: 1,
            },
          });
          assert.equal(conflictRes.statusCode, 409);
          assert.equal(conflictRes.body.includes(secretDoc.id), false);
          assert.equal(conflictRes.body.includes(secretDoc.title), false);
        } finally {
          await server.close();
        }
      });
    },
  );

  void test.it(
    '7. P0-3 边劫持防护、LIKE 通配符精确转义与先插显式边后仍惰性重建历史文档双链',
    async () => {
      await withTempDir('kb-v0837-index-p03-', async (tempDir) => {
        //M 7a. 同名新文档绝不劫持已有已解析 wikilink 边。
        const store = new kbStoreMod.KnowledgeStore({ dataDir: tempDir });
        try {
          const origTarget = store.createDoc({
            title: '同名核心规范',
            content: '原始目标文档',
          });
          const referrer = store.createDoc({
            title: '引用方文档',
            content: '严格指向 [[同名核心规范]]。',
          });
          const beforeDup = store.getDocLinks({ id: referrer.id });
          assert.equal(beforeDup?.outgoing.length, 1);
          assert.equal(beforeDup?.outgoing[0]?.docId, origTarget.id);

          const dupTarget = store.createDoc({
            title: '同名核心规范',
            content: '后建同名文档不得抢占已有边',
          });
          const afterDup = store.getDocLinks({ id: referrer.id });
          assert.equal(afterDup?.outgoing.length, 1);
          assert.equal(afterDup?.outgoing[0]?.docId, origTarget.id);
          assert.notEqual(afterDup?.outgoing[0]?.docId, dupTarget.id);

          const origBacklinks = store.getDocLinks({ id: origTarget.id });
          assert.equal(origBacklinks?.backlinks.some((item) => item.docId === referrer.id), true);

          //M 7b. 带 `_` 的 docId LIKE 转义精确匹配：删除 `kb_a_1` 绝不误删 `kb_aX1#sec` 的边。
          assert.equal(kbPlugin.escapeSqlLikePattern('jimu://kb/kb_a%1\\x'), 'jimu://kb/kb\\_a\\%1\\\\x');
          const edgeUnder = store.createExplicitLink({
            srcUrn: 'jimu://kb/kb_a_1#sec',
            dstUrn: `jimu://kb/${origTarget.id}`,
            linkType: 'manual',
          });
          const edgeAlpha = store.createExplicitLink({
            srcUrn: 'jimu://kb/kb_aX1#sec',
            dstUrn: `jimu://kb/${origTarget.id}`,
            linkType: 'manual',
          });
          store.getBacklinkIndex().removeDocLinks({
            docId: 'kb_a_1',
            remainingDocs: [],
          });
          assert.equal(store.getExplicitLinkById({ id: edgeUnder.id }), undefined);
          assert.notEqual(store.getExplicitLinkById({ id: edgeAlpha.id }), undefined);
        } finally {
          store.close();
        }

        //M 7c. 先调用 POST /links 插入显式边后，老库历史文档双链依然会被惰性重建索引。
        const legacyDir = path.join(tempDir, 'legacy-after-explicit');
        const legacyKbDir = path.join(legacyDir, 'knowledge');
        fs.mkdirSync(legacyKbDir, { recursive: true });
        const legacyDb = new sqlite.Database(path.join(legacyKbDir, 'kb.db'), { create: true });
        const ts = Date.now();
        legacyDb.exec(`
          CREATE TABLE kb_schema_version (
            component TEXT PRIMARY KEY,
            version INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE kb_docs (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, doc_type TEXT NOT NULL DEFAULT 'markdown',
            content TEXT NOT NULL DEFAULT '', canvas_json TEXT NOT NULL DEFAULT '{}',
            tags_json TEXT NOT NULL DEFAULT '[]', links_out_json TEXT NOT NULL DEFAULT '[]',
            pinned INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
            meta_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );
          CREATE VIRTUAL TABLE kb_docs_fts USING fts5(doc_id UNINDEXED, title, content, tags_text);
        `);
        legacyDb
          .query('INSERT INTO kb_schema_version (component, version, updated_at) VALUES (?, ?, ?);')
          .run('knowledge', 1, ts);
        const legacyInsert = [
          'INSERT INTO kb_docs (',
          '  id, title, doc_type, content, canvas_json, tags_json,',
          '  links_out_json, pinned, status, meta_json, created_at, updated_at',
          ') VALUES (?, ?, \'markdown\', ?, \'{"nodes":[],"edges":[]}\', \'[]\', ?, 0, \'active\', \'{}\', ?, ?);',
        ].join(' ');
        legacyDb.query(legacyInsert).run('kb_hist_dst', '老库目标', '目标正文', '[]', ts, ts);
        legacyDb.query(legacyInsert).run('kb_hist_src', '老库来源', '引用了 [[老库目标]]。', '["老库目标"]', ts, ts);
        legacyDb.close(true);

        const lazyStore = new kbStoreMod.KnowledgeStore({ dataDir: legacyDir });
        try {
          lazyStore.createExplicitLink({
            srcUrn: 'jimu://ctlist/task_first',
            dstUrn: 'jimu://kb/kb_hist_dst',
            linkType: 'kb_ref',
          });
          const linksAfterExplicit = lazyStore.getDocLinks({ id: 'kb_hist_dst' });
          assert.equal(
            linksAfterExplicit?.backlinks.some((item) => item.urn === 'jimu://ctlist/task_first'),
            true,
          );
          assert.equal(
            linksAfterExplicit?.backlinks.some((item) => item.docId === 'kb_hist_src'),
            true,
            '先插显式边不得短路老库历史文档双链的惰性索引',
          );
        } finally {
          lazyStore.close();
        }
      });
    },
  );
});
