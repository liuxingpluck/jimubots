/**
 * JimuBots v0.8.038 Track A 专项验收测试（CTList `kb_ref` 知识文档引用块与三栏反向链接闭环）：
 * 1. `kb_ref` 块创建/更新/磁盘持久化/重载读取往返与 `urn: "jimu://kb/" + docId` 自动归一化，
 *    以及旧 `items.json` 向后兼容；
 * 2. 非法 `docId`（含 `../`、`/`、`\`、空白、孤点、超长、控制字符、`javascript:` 注入与缺失 `data`）
 *    在新建任务初始块、新增块、更新块及 `views.kb_ref` 全入口严格拒止 `400`；
 * 3. `toChecklistItemSummary` 预览与 `?summary=1&q=<知识文档标题|docId|摘录>` 服务端全文检索精准命中
 *    `kb_ref` 块、保留完整祖先链且绝不泄露 `blocks` 原文；
 * 4. 既有权限边界不降级：匿名 401、`worker_relay` 与受限 `chk_tok_` 禁删整项/禁审块/禁管理令牌且严守目录作用域、
 *    受限 `guest` 跨目录读写与全文检索零泄露。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as authPlugin from '../src/plugins/auth/index.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 清单列表接口响应体结构。 */
interface ChecklistListPayload {
  readonly ok: boolean;                                    /** 请求成功标志 */
  readonly summary?: boolean;                              /** 是否为摘要模式 */
  readonly query?: string;                                 /** 规范化搜索关键词 */
  readonly matchedCount?: number;                          /** 直接命中条目总数 */
  readonly count: number;                                  /** 返回条目总数 */
  readonly items: readonly Record<string, unknown>[];      /** 条目数组 */
}

/** 单条清单项响应体结构。 */
interface ChecklistItemPayload {
  readonly ok: boolean;                         /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;    /** 清单项完整记录 */
}

/** 单块增改接口响应体结构。 */
interface ChecklistBlockMutationPayload {
  readonly ok: boolean;                           /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;      /** 更新后的清单项 */
  readonly block: ctlistPlugin.ChecklistBlock;    /** 目标块记录 */
}

/** 清单项删除接口响应体结构（附带去重 `removedKbRefLinks`）。 */
interface ChecklistItemDeletePayload {
  readonly ok: boolean;                                               /** 请求成功标志 */
  readonly deleted: boolean;                                          /** 是否成功删除 */
  readonly id: string;                                                /** 被删任务 ID */
  readonly removedKbRefLinks?: readonly ctlistPlugin.ChecklistRemovedKbRefLink[]; /** 需同步解绑的知识引用 */
}

/** 错误响应体结构。 */
interface ErrorResponsePayload {
  readonly ok: boolean;      /** 固定为 false */
  readonly code?: string;    /** 机器可读错误码 */
  readonly error: string;    /** 错误说明文本 */
}

/** 独立 Worker 令牌签发响应体。 */
interface WorkerTokenCreatePayload {
  readonly ok: boolean;                                        /** 请求成功标志 */
  readonly token: string;                                      /** 明文 chk_tok_ 令牌 */
  readonly record: ctlistPlugin.PublicChecklistWorkerToken;    /** 公开令牌记录 */
}

/**
 * 构造包含 `db`、`auth`、`ctlist` 与可选 `worker_token` 的隔离测试 YAML。
 * @param spec 管理员主令牌与可选协同 Worker 令牌配置。
 * @returns YAML 配置文本。
 */
function buildKbRefTestYaml(spec: {
  readonly bossToken: string;       /** 管理员固定主令牌 */
  readonly workerToken?: string;    /** 可选外部协同 worker_relay 固定令牌 */
}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${spec.bossToken}"`,
  ];
  if (spec.workerToken !== undefined) {
    lines.push(`  worker_token: "${spec.workerToken}"`);
  }
  lines.push(
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
    '  - db',
    '  - auth',
    '  - ctlist',
  );
  return lines.join('\n');
}

/**
 * 启动无端口 Fastify inject 集成测试环境（支持多次重建验证磁盘持久化往返）。
 * @param envSpec 临时目录、管理员令牌与可选协同令牌。
 * @returns 应用实例、HTTP 服务与关闭回调。
 */
async function createKbRefTestEnv(envSpec: {
  readonly dataDir: string;         /** 隔离临时数据目录 */
  readonly bossToken: string;       /** 管理员固定主令牌 */
  readonly workerToken?: string;    /** 可选外部协同 worker_relay 固定令牌 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildKbRefTestYaml({
    bossToken: envSpec.bossToken,
    workerToken: envSpec.workerToken,
  });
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

void test.describe('v0.8.038 Track A：CTList kb_ref 知识文档引用块与三栏反向链接闭环验收', () => {
  void test.it('1. kb_ref 块创建/更新/持久化/重载往返与 urn 自动归一化（含旧 items.json 兼容）', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08038-kbref-roundtrip-');
    const bossToken = 'boss-token-v08038-roundtrip';
    const bossHeaders = { authorization: `Bearer ${bossToken}` };

    try {
      //M 1a. 先写入一份包含旧版无 type 块与历史无 urn 的 kb_ref 块的 items.json，验证 100% 向后兼容加载。
      const checklistDir = path.join(tmpDir, 'checklist');
      fs.mkdirSync(checklistDir, { recursive: true });
      const legacyItemsPayload = [
        {
          id: 'chk_legacy_001',
          parentId: null,
          title: '旧版历史任务',
          content: '旧版正文内容',
          tags: ['历史'],
          done: false,
          blocks: [
            {
              id: 'blk_0000000001',
              author: '历史作者',
              authorRole: 'human',
              content: '旧版无 type 块',
              createdAt: 1700000000000,
              updatedAt: 1700000000000,
            },
            {
              id: 'blk_0000000002',
              type: 'kb_ref',
              title: '历史知识文档',
              author: '历史作者',
              authorRole: 'human',
              content: '历史摘录',
              data: {
                docId: 'kb_legacy_doc.01',
              },
              createdAt: 1700000000001,
              updatedAt: 1700000000001,
            },
          ],
          createdAt: 1700000000000,
          updatedAt: 1700000000001,
        },
      ];
      fs.writeFileSync(path.join(checklistDir, 'items.json'), JSON.stringify(legacyItemsPayload, null, 2), 'utf8');

      const env1 = await createKbRefTestEnv({ dataDir: tmpDir, bossToken });
      let createdItemId = '';
      let createdBlockId = '';

      try {
        const fastify1 = env1.httpServer.getFastify();

        //M 校验旧项无损加载且历史 kb_ref 自动补齐规范 urn。
        const legacyRes = await fastify1.inject({
          method: 'GET',
          url: '/api/checklist/items/chk_legacy_001',
          headers: bossHeaders,
        });
        assert.equal(legacyRes.statusCode, 200);
        const legacyBody = legacyRes.json<ChecklistItemPayload>();
        assert.equal(legacyBody.item.blocks.length, 2);
        assert.equal(legacyBody.item.blocks[0]?.type, 'markdown');
        assert.equal(legacyBody.item.blocks[1]?.type, 'kb_ref');
        assert.equal(legacyBody.item.blocks[1]?.data?.urn, 'jimu://kb/kb_legacy_doc.01');

        //M 1b. 通过 POST /api/checklist/items 携带初始 kb_ref 块创建任务（传入伪造 urn 须被强制覆写为规范 urn）。
        const createItemRes = await fastify1.inject({
          method: 'POST',
          url: '/api/checklist/items',
          headers: bossHeaders,
          payload: {
            title: '三栏协同设计任务',
            tags: ['架构'],
            blocks: [
              {
                type: 'kb_ref',
                title: '三栏融合总体方案',
                content: '涵盖任务、知识与记忆的 URN 互联规范',
                data: {
                  docId: 'kb_triad_arch-01',
                  headingAnchor: '#第二阶段',
                  urn: 'jimu://mem/tampered-should-be-ignored',
                },
              },
            ],
          },
        });
        assert.equal(createItemRes.statusCode, 201);
        const createdItemBody = createItemRes.json<ChecklistItemPayload>();
        createdItemId = createdItemBody.item.id;
        assert.equal(createdItemBody.item.blocks.length, 1);
        const initialKbBlock = createdItemBody.item.blocks[0];
        assert.ok(initialKbBlock !== undefined);
        assert.equal(initialKbBlock.type, 'kb_ref');
        assert.equal(initialKbBlock.title, '三栏融合总体方案');
        assert.equal(initialKbBlock.content, '涵盖任务、知识与记忆的 URN 互联规范');
        assert.equal(initialKbBlock.data?.docId, 'kb_triad_arch-01');
        assert.equal(initialKbBlock.data?.title, '三栏融合总体方案');
        assert.equal(initialKbBlock.data?.headingAnchor, '第二阶段');
        assert.equal(initialKbBlock.data?.urn, 'jimu://kb/kb_triad_arch-01');

        //M 1c. 通过 POST /api/ctlist/items/:id/blocks 追加 kb_ref 块（仅传 data.title 时自动同步块 title）。
        const createBlockRes = await fastify1.inject({
          method: 'POST',
          url: `/api/ctlist/items/${encodeURIComponent(createdItemId)}/blocks`,
          headers: bossHeaders,
          payload: {
            type: 'kb_ref',
            content: '接口安全基线摘录',
            data: {
              docId: 'kb_sec_baseline.v2',
              title: '安全基线文档',
              headingAnchor: 'SEC-03',
            },
          },
        });
        assert.equal(createBlockRes.statusCode, 201);
        const createdBlockBody = createBlockRes.json<ChecklistBlockMutationPayload>();
        createdBlockId = createdBlockBody.block.id;
        assert.equal(createdBlockBody.block.type, 'kb_ref');
        assert.equal(createdBlockBody.block.title, '安全基线文档');
        assert.equal(createdBlockBody.block.data?.docId, 'kb_sec_baseline.v2');
        assert.equal(createdBlockBody.block.data?.urn, 'jimu://kb/kb_sec_baseline.v2');
        assert.equal(createdBlockBody.block.data?.headingAnchor, 'SEC-03');

        //M 1d. 通过 PATCH 更新 docId、锚点与摘录，验证 urn 随 docId 自动重新归一化。
        const patchBlockRes = await fastify1.inject({
          method: 'PATCH',
          url: `/api/ctlist/items/${encodeURIComponent(createdItemId)}/blocks/${encodeURIComponent(createdBlockId)}`,
          headers: bossHeaders,
          payload: {
            title: '安全基线文档（修订版）',
            content: '已补充路径穿越与 XSS 防护细则',
            data: {
              docId: 'kb_sec_baseline.v3',
              headingAnchor: '#SEC-03-updated',
            },
          },
        });
        assert.equal(patchBlockRes.statusCode, 200);
        const patchedBlockBody = patchBlockRes.json<ChecklistBlockMutationPayload>();
        assert.equal(patchedBlockBody.block.title, '安全基线文档（修订版）');
        assert.equal(patchedBlockBody.block.content, '已补充路径穿越与 XSS 防护细则');
        assert.equal(patchedBlockBody.block.data?.docId, 'kb_sec_baseline.v3');
        assert.equal(patchedBlockBody.block.data?.title, '安全基线文档（修订版）');
        assert.equal(patchedBlockBody.block.data?.headingAnchor, 'SEC-03-updated');
        assert.equal(patchedBlockBody.block.data?.urn, 'jimu://kb/kb_sec_baseline.v3');
      } finally {
        await env1.close();
      }

      //M 1e. 重启新实例从磁盘 items.json 重载，验证 kb_ref 持久化与读取往返 100% 一致。
      const env2 = await createKbRefTestEnv({ dataDir: tmpDir, bossToken });
      try {
        const fastify2 = env2.httpServer.getFastify();
        const reloadRes = await fastify2.inject({
          method: 'GET',
          url: `/api/checklist/items/${encodeURIComponent(createdItemId)}`,
          headers: bossHeaders,
        });
        assert.equal(reloadRes.statusCode, 200);
        const reloadedBody = reloadRes.json<ChecklistItemPayload>();
        assert.equal(reloadedBody.item.blocks.length, 2);
        const reloadedBlock = reloadedBody.item.blocks.find((blk) => blk.id === createdBlockId);
        assert.ok(reloadedBlock !== undefined);
        assert.equal(reloadedBlock.type, 'kb_ref');
        assert.equal(reloadedBlock.title, '安全基线文档（修订版）');
        assert.equal(reloadedBlock.content, '已补充路径穿越与 XSS 防护细则');
        assert.equal(reloadedBlock.data?.docId, 'kb_sec_baseline.v3');
        assert.equal(reloadedBlock.data?.urn, 'jimu://kb/kb_sec_baseline.v3');
        assert.equal(reloadedBlock.data?.headingAnchor, 'SEC-03-updated');
      } finally {
        await env2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('2. 非法 docId（../、/、\\、空白、孤点、超长、控制字符、XSS 协议与缺 data）一律严格拒止 400', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08038-kbref-invalid-');
    const bossToken = 'boss-token-v08038-invalid';
    const env = await createKbRefTestEnv({ dataDir: tmpDir, bossToken });

    try {
      const fastifyApp = env.httpServer.getFastify();
      const bossHeaders = { authorization: `Bearer ${bossToken}` };
      const hostItem = env.jimu.ctx.checklist.createItem({
        title: '非法 docId 校验宿主任务',
        blocks: [
          {
            type: 'kb_ref',
            title: '合法初始引用',
            data: { docId: 'kb_valid_01' },
          },
        ],
      });
      const existingKbBlockId = hostItem.blocks[0]?.id ?? '';
      assert.ok(existingKbBlockId.length > 0);

      const invalidDocIds: readonly unknown[] = [
        '',
        '   ',
        ' kb_trim_trap ',
        'doc with space',
        '.',
        '..',
        '../etc/passwd',
        'foo..bar',
        'dir/subdoc',
        'dir\\subdoc',
        'javascript:alert(1)',
        'kb_ctrl\nline',
        'kb_null\u0000byte',
        'a'.repeat(129),
        12345,
        null,
        undefined,
      ];

      for (const badDocId of invalidDocIds) {
        //M POST 新增 kb_ref 块拒止 400。
        const postBlockRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/checklist/items/${encodeURIComponent(hostItem.id)}/blocks`,
          headers: bossHeaders,
          payload: {
            type: 'kb_ref',
            title: '恶意引用',
            data: { docId: badDocId },
          },
        });
        assert.equal(
          postBlockRes.statusCode,
          400,
          `POST block 应拒绝非法 docId=${JSON.stringify(badDocId)}，实际状态码：${String(postBlockRes.statusCode)}`,
        );
        const postErr = postBlockRes.json<ErrorResponsePayload>();
        assert.equal(postErr.ok, false);
        assert.equal(postErr.code, 'INVALID_KB_REF_DOC_ID');

        //M PATCH 更新 kb_ref 块拒止 400。
        const patchUrl = `/api/checklist/items/${encodeURIComponent(hostItem.id)}`
          + `/blocks/${encodeURIComponent(existingKbBlockId)}`;
        const patchBlockRes = await fastifyApp.inject({
          method: 'PATCH',
          url: patchUrl,
          headers: bossHeaders,
          payload: {
            data: { docId: badDocId },
          },
        });
        assert.equal(
          patchBlockRes.statusCode,
          400,
          `PATCH block 应拒绝非法 docId=${JSON.stringify(badDocId)}，实际状态码：${String(patchBlockRes.statusCode)}`,
        );

        //M POST 新建项初始 blocks 中含非法 kb_ref 拒止 400。
        const postItemRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/items',
          headers: bossHeaders,
          payload: {
            title: '携带非法初始 kb_ref 块的任务',
            blocks: [{ type: 'kb_ref', data: { docId: badDocId } }],
          },
        });
        assert.equal(postItemRes.statusCode, 400);
      }

      //M 缺少 data 字段创建 kb_ref 块必须返回 400 INVALID_KB_REF_DATA。
      const missingDataRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/checklist/items/${encodeURIComponent(hostItem.id)}/blocks`,
        headers: bossHeaders,
        payload: {
          type: 'kb_ref',
          title: '缺 data 块',
        },
      });
      assert.equal(missingDataRes.statusCode, 400);
      assert.equal(missingDataRes.json<ErrorResponsePayload>().code, 'INVALID_KB_REF_DATA');

      //M 多视角 views.kb_ref 传入非法 docId 同样严格拒止 400。
      const badViewRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/checklist/items/${encodeURIComponent(hostItem.id)}/blocks`,
        headers: bossHeaders,
        payload: {
          type: 'markdown',
          content: '普通块',
          views: {
            kb_ref: { docId: '../escape' },
          },
        },
      });
      assert.equal(badViewRes.statusCode, 400);
      assert.equal(badViewRes.json<ErrorResponsePayload>().code, 'INVALID_KB_REF_DOC_ID');

      //M 确认原合法块未受任何非法请求污染。
      const verifyItem = env.jimu.ctx.checklist.getItemById(hostItem.id);
      assert.equal(verifyItem?.blocks.length, 1);
      assert.equal(verifyItem?.blocks[0]?.data?.docId, 'kb_valid_01');
      assert.equal(verifyItem?.blocks[0]?.data?.urn, 'jimu://kb/kb_valid_01');
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('3. toChecklistItemSummary 预览与 ?summary=1&q= 服务端全文检索精准命中 kb_ref 且不泄露 blocks', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08038-kbref-search-');
    const bossToken = 'boss-token-v08038-search';
    const env = await createKbRefTestEnv({ dataDir: tmpDir, bossToken });

    try {
      const checklistSvc = env.jimu.ctx.checklist;
      const fastifyApp = env.httpServer.getFastify();
      const bossHeaders = { authorization: `Bearer ${bossToken}` };

      const rootItem = checklistSvc.createItem({
        title: '知识协同项目根目录',
        content: '顶层目录描述',
      });
      //M 故意在 kb_ref 之前放置大体积 todo 块（超 260 段数据），验证显式 kb_ref 索引不受片段上限截断影响。
      const manyTodoItems = Array.from({ length: 280 }, (_unused, idx) => ({
        id: `t_${String(idx)}`,
        text: `占位检查项_${String(idx)}`,
        done: false,
      }));
      const leafWithLargePrefix = checklistSvc.createItem({
        parentId: rootItem.id,
        title: '普通子任务标题不含检索词',
        blocks: [
          {
            type: 'todo',
            title: '前置大清单块',
            content: '普通前置清单',
            data: { items: manyTodoItems },
          },
          {
            type: 'kb_ref',
            title: '三栏反链架构白皮书',
            content: '关键摘录：跨实体双向链接索引一致性保障方案',
            data: {
              docId: 'kb_triad_whitepaper_038',
              headingAnchor: 'sec-backlink-sync',
            },
          },
        ],
      });

      const kbRefOnlyItem = checklistSvc.createItem({
        title: '仅含知识引用块的任务',
        blocks: [
          {
            type: 'kb_ref',
            title: '独立部署运维指南',
            content: '单文件原子落盘与备份恢复步骤',
            data: {
              docId: 'kb_ops_guide_038',
              headingAnchor: 'backup-restore',
            },
          },
        ],
      });

      //M 3a. 验证 toChecklistItemSummary 预览包含 kb_ref 标题、docId 与摘录，且剔除 blocks。
      const summaryRecord = ctlistPlugin.toChecklistItemSummary(kbRefOnlyItem);
      assert.equal(summaryRecord.blockCount, 1);
      assert.equal(summaryRecord.hasBlocks, true);
      assert.ok(summaryRecord.summaryPreview.includes('独立部署运维指南'));
      assert.ok(summaryRecord.summaryPreview.includes('kb_ops_guide_038'));
      assert.ok(summaryRecord.summaryPreview.includes('单文件原子落盘与备份恢复步骤'));
      assert.equal('blocks' in summaryRecord, false);

      //M 3b. 按 kb_ref 文档标题检索：命中 leafWithLargePrefix + 保留祖先 rootItem，不泄露 blocks。
      const byTitleRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('三栏反链架构白皮书')}`,
        headers: bossHeaders,
      });
      assert.equal(byTitleRes.statusCode, 200);
      const byTitleBody = byTitleRes.json<ChecklistListPayload>();
      assert.equal(byTitleBody.ok, true);
      assert.equal(byTitleBody.summary, true);
      assert.equal(byTitleBody.matchedCount, 1);
      const byTitleIds = byTitleBody.items.map((entry) => String(entry.id));
      assert.equal(byTitleIds.includes(rootItem.id), true);
      assert.equal(byTitleIds.includes(leafWithLargePrefix.id), true);
      assert.equal(byTitleIds.includes(kbRefOnlyItem.id), false);

      const matchedEntryByTitle = byTitleBody.items.find((entry) => entry.id === leafWithLargePrefix.id);
      assert.ok(matchedEntryByTitle !== undefined);
      assert.equal(matchedEntryByTitle.searchMatched, true);
      assert.equal(typeof matchedEntryByTitle.matchedSnippet, 'string');
      assert.ok(String(matchedEntryByTitle.matchedSnippet).includes('三栏反链架构白皮书'));
      for (const entry of byTitleBody.items) {
        assert.equal('blocks' in entry, false, 'summary=1 搜索结果绝不可泄露 blocks 原文');
        assert.equal('content' in entry, false, 'summary=1 搜索结果绝不可泄露全文 content');
      }

      //M 3c. 按 kb_ref docId 检索（走 /api/ctlist/items 正式前缀）：精准命中且零 blocks 泄露。
      const byDocIdRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/ctlist/items?summary=1&q=${encodeURIComponent('kb_triad_whitepaper_038')}`,
        headers: bossHeaders,
      });
      assert.equal(byDocIdRes.statusCode, 200);
      const byDocIdBody = byDocIdRes.json<ChecklistListPayload>();
      assert.equal(byDocIdBody.matchedCount, 1);
      const matchedEntryByDocId = byDocIdBody.items.find((entry) => entry.id === leafWithLargePrefix.id);
      assert.ok(matchedEntryByDocId !== undefined);
      assert.equal(matchedEntryByDocId.searchMatched, true);
      assert.ok(String(matchedEntryByDocId.matchedSnippet).includes('kb_triad_whitepaper_038'));
      assert.equal('blocks' in matchedEntryByDocId, false);

      //M 3d. 按 kb_ref 摘录说明检索：同样精准命中。
      const byExcerptRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('跨实体双向链接索引一致性保障方案')}`,
        headers: bossHeaders,
      });
      assert.equal(byExcerptRes.statusCode, 200);
      const byExcerptBody = byExcerptRes.json<ChecklistListPayload>();
      assert.equal(byExcerptBody.matchedCount, 1);
      assert.equal(byExcerptBody.items.some((entry) => entry.id === leafWithLargePrefix.id), true);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. worker_relay / chk_tok_ / guest 既有权限边界不降级且跨目录零泄露', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08038-kbref-perm-');
    const bossToken = 'boss-token-v08038-perm';
    const relayWorkerToken = 'worker-relay-token-v08038-perm';
    const env = await createKbRefTestEnv({
      dataDir: tmpDir,
      bossToken,
      workerToken: relayWorkerToken,
    });

    try {
      const checklistSvc = env.jimu.ctx.checklist;
      const authSvc: authPlugin.AuthService = env.jimu.ctx.auth;
      const fastifyApp = env.httpServer.getFastify();
      const bossHeaders = { authorization: `Bearer ${bossToken}` };
      const workerRelayHeaders = {
        authorization: `Bearer ${relayWorkerToken}`,
        'x-forwarded-for': '203.0.113.21',
      };

      const publicRoot = checklistSvc.createItem({
        title: '公开授权根目录',
        content: '公开任务区',
      });
      const secretRoot = checklistSvc.createItem({
        title: '机密隔离根目录',
        blocks: [
          {
            type: 'kb_ref',
            title: '机密财务战略文档',
            content: '仅管理员可见的机密摘录',
            data: { docId: 'kb_secret_finance_038' },
          },
        ],
      });

      //M 4a. 远端匿名请求必须 401（模拟远端地址）。
      const anonRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        remoteAddress: '203.0.113.10',
      });
      assert.equal(anonRes.statusCode, 401);

      //M 4b. worker_relay 角色可以写入 kb_ref 块，但仍严格禁止删除整项（403）与审核块（403）。
      const workerCreateKbRefRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/ctlist/items/${encodeURIComponent(publicRoot.id)}/blocks`,
        remoteAddress: '203.0.113.21',
        headers: workerRelayHeaders,
        payload: {
          type: 'kb_ref',
          title: '协作节点关联文档',
          content: '由外部协作节点写入',
          data: { docId: 'kb_worker_ref_038' },
        },
      });
      assert.equal(workerCreateKbRefRes.statusCode, 201);
      const workerKbBlockId = workerCreateKbRefRes.json<ChecklistBlockMutationPayload>().block.id;

      const workerDeleteItemRes = await fastifyApp.inject({
        method: 'DELETE',
        url: `/api/ctlist/items/${encodeURIComponent(publicRoot.id)}`,
        remoteAddress: '203.0.113.21',
        headers: workerRelayHeaders,
      });
      assert.equal(workerDeleteItemRes.statusCode, 403);
      assert.equal(workerDeleteItemRes.json<ErrorResponsePayload>().code, 'WORKER_DELETE_FORBIDDEN');

      const reviewUrl = `/api/ctlist/items/${encodeURIComponent(publicRoot.id)}`
        + `/blocks/${encodeURIComponent(workerKbBlockId)}/review`;
      const workerReviewBlockRes = await fastifyApp.inject({
        method: 'POST',
        url: reviewUrl,
        remoteAddress: '203.0.113.21',
        headers: workerRelayHeaders,
        payload: { status: 'approved' },
      });
      assert.equal(workerReviewBlockRes.statusCode, 403);
      assert.equal(workerReviewBlockRes.json<ErrorResponsePayload>().code, 'WORKER_REVIEW_FORBIDDEN');

      //M 4c. 受限 chk_tok_ Worker 令牌仅限 publicRoot：越界写 kb_ref 或搜索机密 kb_ref 必须被 403 / 零命中阻断。
      const issueTokenRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/ctlist/tokens',
        headers: bossHeaders,
        payload: {
          agentName: 'scoped-worker-038',
          allowedRootIds: [publicRoot.id],
        },
      });
      assert.equal(issueTokenRes.statusCode, 201);
      const scopedWorkerToken = issueTokenRes.json<WorkerTokenCreatePayload>().token;
      const scopedWorkerHeaders = { authorization: `Bearer ${scopedWorkerToken}` };

      const scopedWorkerForbiddenAddRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/ctlist/items/${encodeURIComponent(secretRoot.id)}/blocks`,
        remoteAddress: '203.0.113.22',
        headers: scopedWorkerHeaders,
        payload: {
          type: 'kb_ref',
          title: '越权关联尝试',
          data: { docId: 'kb_worker_ref_038' },
        },
      });
      assert.equal(scopedWorkerForbiddenAddRes.statusCode, 403);
      assert.equal(scopedWorkerForbiddenAddRes.json<ErrorResponsePayload>().code, 'FORBIDDEN_SCOPE');

      const scopedWorkerSearchSecretRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/ctlist/items?summary=1&q=${encodeURIComponent('kb_secret_finance_038')}`,
        remoteAddress: '203.0.113.22',
        headers: scopedWorkerHeaders,
      });
      assert.equal(scopedWorkerSearchSecretRes.statusCode, 200);
      assert.equal(scopedWorkerSearchSecretRes.json<ChecklistListPayload>().matchedCount, 0);
      assert.equal(scopedWorkerSearchSecretRes.json<ChecklistListPayload>().items.length, 0);

      //M 4d. 受限 guest 账号仅授权 publicRoot：可搜索公开 kb_ref，但对机密目录写/读/检索均被严格隔离。
      const guestUser = await authSvc.createUser({
        username: 'guest_v08038',
        password: 'GuestPass038!ChangeMe',
        displayName: '受限访客',
        role: 'guest',
        meta: {
          ctlistAllowedRootIds: [publicRoot.id],
        },
      });
      assert.equal(guestUser.role, 'guest');
      const guestLogin = await authSvc.login({
        username: 'guest_v08038',
        password: 'GuestPass038!ChangeMe',
      });
      assert.ok(guestLogin !== undefined);
      const guestHeaders = { authorization: `Bearer ${guestLogin.token}` };

      //M guest 搜索公开目录中的 kb_ref 正常命中且不泄露 blocks。
      const guestSearchPublicRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('kb_worker_ref_038')}`,
        remoteAddress: '203.0.113.30',
        headers: guestHeaders,
      });
      assert.equal(guestSearchPublicRes.statusCode, 200);
      const guestSearchPublicBody = guestSearchPublicRes.json<ChecklistListPayload>();
      assert.equal(guestSearchPublicBody.matchedCount, 1);
      assert.equal(guestSearchPublicBody.items.some((entry) => entry.id === publicRoot.id), true);

      //M guest 搜索机密目录中的 kb_ref 零命中，访问机密项详情与写块均返回 403 FORBIDDEN_SCOPE。
      const guestSearchSecretRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items?summary=1&q=${encodeURIComponent('kb_secret_finance_038')}`,
        remoteAddress: '203.0.113.30',
        headers: guestHeaders,
      });
      assert.equal(guestSearchSecretRes.statusCode, 200);
      assert.equal(guestSearchSecretRes.json<ChecklistListPayload>().matchedCount, 0);
      assert.equal(guestSearchSecretRes.json<ChecklistListPayload>().items.length, 0);

      const guestReadSecretRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(secretRoot.id)}`,
        remoteAddress: '203.0.113.30',
        headers: guestHeaders,
      });
      assert.equal(guestReadSecretRes.statusCode, 403);
      assert.equal(guestReadSecretRes.json<ErrorResponsePayload>().code, 'FORBIDDEN_SCOPE');

      const guestAddSecretBlockRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/checklist/items/${encodeURIComponent(secretRoot.id)}/blocks`,
        remoteAddress: '203.0.113.30',
        headers: guestHeaders,
        payload: {
          type: 'kb_ref',
          title: '访客越权关联',
          data: { docId: 'kb_worker_ref_038' },
        },
      });
      assert.equal(guestAddSecretBlockRes.statusCode, 403);
      assert.equal(guestAddSecretBlockRes.json<ErrorResponsePayload>().code, 'FORBIDDEN_SCOPE');

      //M guest 访问管理端令牌列表同样被拒绝（403）。
      const guestTokensRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/tokens',
        remoteAddress: '203.0.113.30',
        headers: guestHeaders,
      });
      assert.equal(guestTokensRes.statusCode, 403);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('5. P0/P1 回归：kb_ref 编辑标题（含显式清空）与摘录持久化往返 + DELETE /items/:id 返回去重 removedKbRefLinks', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08038-kbref-p0p1-');
    const bossToken = 'boss-token-v08038-p0p1';
    const bossHeaders = { authorization: `Bearer ${bossToken}` };

    try {
      const env1 = await createKbRefTestEnv({ dataDir: tmpDir, bossToken });
      let editItemId = '';
      let editBlockId = '';

      try {
        const fastify1 = env1.httpServer.getFastify();

        //M 5a. 创建含 kb_ref 块的任务，并通过 PATCH 模拟前端结构化保存透传 views + data + title + content。
        const createRes = await fastify1.inject({
          method: 'POST',
          url: '/api/checklist/items',
          headers: bossHeaders,
          payload: {
            title: '知识引用编辑回归任务',
            blocks: [
              {
                type: 'kb_ref',
                title: '初始文档标题',
                content: '初始摘录说明',
                data: {
                  docId: 'kb_edit_roundtrip_01',
                  title: '初始文档标题',
                  headingAnchor: 'sec-init',
                },
              },
            ],
          },
        });
        assert.equal(createRes.statusCode, 201);
        const createdItem = createRes.json<ChecklistItemPayload>().item;
        editItemId = createdItem.id;
        editBlockId = createdItem.blocks[0]?.id ?? '';
        assert.ok(editBlockId.length > 0);

        //M 5b. 编辑标题与摘录（content）并透传 views.kb_ref + data，确认 content 与 title 均完整持久化。
        const patchMetaRes = await fastify1.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${encodeURIComponent(editItemId)}/blocks/${encodeURIComponent(editBlockId)}`,
          headers: bossHeaders,
          payload: {
            title: '修订后的文档标题',
            content: '修订后的关键摘录内容，绝不可被静默丢弃',
            data: {
              docId: 'kb_edit_roundtrip_01',
              title: '修订后的文档标题',
              headingAnchor: 'sec-v2',
              urn: 'jimu://kb/kb_edit_roundtrip_01',
            },
            views: {
              kb_ref: {
                docId: 'kb_edit_roundtrip_01',
                title: '修订后的文档标题',
                headingAnchor: 'sec-v2',
                urn: 'jimu://kb/kb_edit_roundtrip_01',
              },
            },
          },
        });
        assert.equal(patchMetaRes.statusCode, 200);
        const patchMetaBody = patchMetaRes.json<ChecklistBlockMutationPayload>();
        assert.equal(patchMetaBody.block.title, '修订后的文档标题');
        assert.equal(patchMetaBody.block.content, '修订后的关键摘录内容，绝不可被静默丢弃');
        assert.equal(patchMetaBody.block.data?.title, '修订后的文档标题');
        assert.equal(patchMetaBody.block.data?.headingAnchor, 'sec-v2');

        //M 5c. 仅传入 title: "" 显式清空块级标题，绝不可被旧 data.title 强制覆盖回填。
        const clearTitleOnlyRes = await fastify1.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${encodeURIComponent(editItemId)}/blocks/${encodeURIComponent(editBlockId)}`,
          headers: bossHeaders,
          payload: {
            title: '',
          },
        });
        assert.equal(clearTitleOnlyRes.statusCode, 200);
        const clearTitleOnlyBody = clearTitleOnlyRes.json<ChecklistBlockMutationPayload>();
        assert.equal(clearTitleOnlyBody.block.title, undefined);
        assert.equal(clearTitleOnlyBody.block.data?.title, undefined);
        assert.equal(clearTitleOnlyBody.block.content, '修订后的关键摘录内容，绝不可被静默丢弃');

        //M 5d. 同时传入 title: "" 与新摘录（即使 data 仍带旧 title），块级 title 仍保持清空。
        const clearTitleWithDataRes = await fastify1.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${encodeURIComponent(editItemId)}/blocks/${encodeURIComponent(editBlockId)}`,
          headers: bossHeaders,
          payload: {
            title: '',
            content: '二次更新摘录（已清空块标题）',
            data: {
              docId: 'kb_edit_roundtrip_01',
              title: '卡片内残留旧标题',
              headingAnchor: 'sec-v3',
            },
          },
        });
        assert.equal(clearTitleWithDataRes.statusCode, 200);
        const clearTitleWithDataBody = clearTitleWithDataRes.json<ChecklistBlockMutationPayload>();
        assert.equal(clearTitleWithDataBody.block.title, undefined);
        assert.equal(clearTitleWithDataBody.block.content, '二次更新摘录（已清空块标题）');
        assert.equal(clearTitleWithDataBody.block.data?.headingAnchor, 'sec-v3');

        //M 5e. 创建包含重复 kb_ref 块与多视角 views.kb_ref 的任务，DELETE /items/:id 必须返回去重 removedKbRefLinks。
        const deleteTargetRes = await fastify1.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          headers: bossHeaders,
          payload: {
            title: '待删关联任务（含重复与多视角 kb_ref）',
            blocks: [
              {
                type: 'kb_ref',
                title: '文档 A 首次引用',
                data: { docId: 'kb_del_dup_01' },
              },
              {
                type: 'kb_ref',
                title: '文档 A 重复引用',
                data: { docId: 'kb_del_dup_01' },
              },
              {
                type: 'kb_ref',
                title: '文档 B 独立引用',
                data: { docId: 'kb_del_single_02' },
              },
              {
                type: 'markdown',
                content: '附带 kb_ref 视角的普通块',
                views: {
                  kb_ref: { docId: 'kb_del_view_03' },
                },
              },
            ],
          },
        });
        assert.equal(deleteTargetRes.statusCode, 201);
        const deleteTargetId = deleteTargetRes.json<ChecklistItemPayload>().item.id;

        const deleteRes = await fastify1.inject({
          method: 'DELETE',
          url: `/api/ctlist/items/${encodeURIComponent(deleteTargetId)}`,
          headers: bossHeaders,
        });
        assert.equal(deleteRes.statusCode, 200);
        const deleteBody = deleteRes.json<ChecklistItemDeletePayload>();
        assert.equal(deleteBody.ok, true);
        assert.equal(deleteBody.deleted, true);
        assert.equal(deleteBody.id, deleteTargetId);
        assert.deepEqual(deleteBody.removedKbRefLinks, [
          { itemId: deleteTargetId, docId: 'kb_del_dup_01' },
          { itemId: deleteTargetId, docId: 'kb_del_single_02' },
          { itemId: deleteTargetId, docId: 'kb_del_view_03' },
        ]);
      } finally {
        await env1.close();
      }

      //M 5f. 重启实例验证清空后的块标题与最新摘录在磁盘 items.json 中 100% 持久化一致。
      const env2 = await createKbRefTestEnv({ dataDir: tmpDir, bossToken });
      try {
        const fastify2 = env2.httpServer.getFastify();
        const reloadRes = await fastify2.inject({
          method: 'GET',
          url: `/api/checklist/items/${encodeURIComponent(editItemId)}`,
          headers: bossHeaders,
        });
        assert.equal(reloadRes.statusCode, 200);
        const reloadedBlock = reloadRes.json<ChecklistItemPayload>().item.blocks.find(
          (blk) => blk.id === editBlockId,
        );
        assert.ok(reloadedBlock !== undefined);
        assert.equal(reloadedBlock.title, undefined);
        assert.equal(reloadedBlock.content, '二次更新摘录（已清空块标题）');
        assert.equal(reloadedBlock.data?.headingAnchor, 'sec-v3');
      } finally {
        await env2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
