/**
 * Stage 6 v0.8.030 Track A 专项集成与对抗单测：
 * 1. SEC-05 精准放行本机受信任 VGR :30188 与显式配置的本机/局域网受信任服务，保留 :30185/:30186/:30187/:30189 防护与 SSRF 红线；
 * 2. Checklist `dataRevision` 单调递增防重启归 1 ABA 漏同步 + CTList 默认未完成优先视图与失效/已关闭选中清理；
 * 3. 知识库 `KnowledgeStore` 与 `PATCH /api/kb/docs/:id` `expectedUpdatedAt` 乐观锁返回 409 Conflict 且兼容旧调用。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as checklistViewState from '../apps/checklist/ChecklistViewState.ts';
import * as kbServerMod from '../apps/knowledge/server/Server.ts';
import * as kbStoreMod from '../apps/knowledge/server/Store.ts';
import * as mainMod from '../src/Main.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as memoryPlugin from '../src/plugins/memory/index.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 轻量清单变更探针响应结构。 */
interface ChecklistMetaPayload {
  readonly ok: boolean;         /** 请求成功标记 */
  readonly count: number;       /** 清单总数 */
  readonly revision: number;    /** 单调递增数据修订号 */
  readonly updatedAt: number;   /** 最近变更毫秒时间戳 */
}

/** 轻量清单条目创建/更新响应结构。 */
interface ChecklistItemPayload {
  readonly ok: boolean;                           /** 请求成功标记 */
  readonly item: ctlistPlugin.ChecklistItem;      /** 返回清单条目 */
}

/** 知识库文档详情 HTTP 响应结构。 */
interface KbDocDetailPayload {
  readonly ok: boolean;                      /** 请求成功标记 */
  readonly doc: kbStoreMod.KbDocDetail;      /** 文档详情记录 */
}

/** 知识库冲突错误 HTTP 响应结构。 */
interface KbConflictErrorPayload {
  readonly ok: boolean;                      /** 请求失败标记 */
  readonly code: string;                     /** 错误编码 */
  readonly error: string;                    /** 中文错误提示 */
  readonly updatedAt?: number;               /** 最新服务端 updatedAt */
  readonly currentUpdatedAt?: number;        /** 兼容冲突 updatedAt 字段 */
  readonly doc?: kbStoreMod.KbDocDetail;     /** 最新服务端文档快照 */
}

/** VGR Mock 调用记录项。 */
interface MockVgrCallRecord {
  readonly url: string;                        /** 请求完整 URL */
  readonly body: Record<string, unknown>;      /** 解析后的 JSON 请求体 */
}

/**
 * 构造仅启用指定插件集合的隔离测试 YAML 配置。
 * @param options 可选远端令牌与插件配置。
 * @returns YAML 配置字符串。
 */
function buildIsolatedYaml(options: {
  readonly token?: string;                               /** 可选访问令牌 */
  readonly plugins?: ReadonlyArray<string | Record<string, unknown>>;  /** 启用插件定义 */
}): string {
  const tokenText = options.token ?? '';
  const pluginEntries = options.plugins ?? ['ctlist'];
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${tokenText}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
  ];
  for (const entry of pluginEntries) {
    if (typeof entry === 'string') {
      lines.push(`  - name: ${entry}`);
      continue;
    }
    const serialized = JSON.stringify(entry);
    lines.push(`  - ${serialized}`);
  }
  return lines.join('\n');
}

/**
 * 构造用于内存与 VGR 联测的 `MemoryPlugin` 隔离应用实例。
 * @param options 数据目录与 memory 插件配置。
 * @returns 已就绪 JimuApp 实例。
 */
async function createMemoryTestApp(options: {
  readonly dataDir: string;                                  /** 隔离临时数据目录 */
  readonly memoryConfig?: memoryPlugin.MemoryPluginConfig;   /** memory 插件参数 */
}): Promise<mainMod.JimuApp> {
  const yamlText = buildIsolatedYaml({
    plugins: ['db', 'runtime-tools', 'mock-echo'],
  });
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: yamlText,
    startHttp: false,
  });
  try {
    await jimu.ctx.plugin(memoryPlugin, options.memoryConfig);
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
  return jimu;
}

/**
 * 构造确定性 VGR Mock fetch 桩：支持 `/v1/ingest`、`/v1/search` 与 `/v1/remove`，绝不连外网或实端口。
 * @param calls 调用记录输出数组。
 * @returns 兼容 `VgrFetchFn` 的异步响应函数。
 */
function createMockVgrFetch(calls: MockVgrCallRecord[]): memoryPlugin.VgrFetchFn {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    let parsedBody: Record<string, unknown> = {};
    if (typeof init?.body === 'string' && init.body.trim().length > 0) {
      parsedBody = JSON.parse(init.body) as Record<string, unknown>;
    }
    calls.push({ url: input, body: parsedBody });
    if (input.endsWith('/v1/search')) {
      let respScope = 'global';
      if (typeof parsedBody.scope === 'string') {
        respScope = parsedBody.scope;
      }
      const payload = {
        ok: true,
        items: [
          {
            docId: 'vgr/hop-30188',
            scope: respScope,
            title: 'VGR 30188 图谱召回结果',
            content: '通过 127.0.0.1:30188 检索成功，未降级为 FTS5',
            tags: ['vgr', '30188'],
            score: 0.96,
            hopsUsed: 2,
            graphRelations: ['Memory->CONNECTS->VGR:30188'],
          },
        ],
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

void test.describe('Stage 6 v0.8.030 Track A：VGR :30188 / Checklist 单调版本 / CTList 默认视图 / KB 乐观锁', () => {
  void test.it(
    '1. SEC-05 精准放行本机受信任 VGR :30188 与显式白名单，同时保留控制端口与 SSRF 红线',
    { timeout: 30_000 },
    async () => {
      assert.equal(security.TRUSTED_VGR_PORT, 30188);

      //G 无授权选项时，默认 validateOutboundUrl 仍保持拦截 30188 与运维端口段（兼容红军既有基线）。
      assert.throws(() => security.validateOutboundUrl('http://127.0.0.1:30188/v1/search'), /SEC-05/u);

      //M 受信任伴生服务校验器必须放行回环 :30188。
      const vgrLoopbackV4 = security.validateTrustedLocalServiceUrl('http://127.0.0.1:30188/v1/search');
      const vgrLocalhost = security.validateTrustedLocalServiceUrl('http://localhost:30188/v1/ingest');
      const vgrLoopbackV6 = security.validateTrustedLocalServiceUrl('http://[::1]:30188/v1/search');
      assert.equal(vgrLoopbackV4.port, '30188');
      assert.equal(vgrLocalhost.hostname, 'localhost');
      assert.equal(vgrLoopbackV6.port, '30188');

      //G 运维控制端口与历史代际端口段依旧死拦，云元数据与未授权 LAN :30188 一律拦截。
      const blockedControlTargets = [
        'http://127.0.0.1:30185/api/health',
        'http://127.0.0.1:30186/api/health',
        'http://localhost:30187/api/kb/health',
        'http://127.0.0.1:30189/api/health',
        'http://127.0.0.1:30086/api/health',
        'http://169.254.169.254/latest/meta-data',
        'http://192.168.1.50:30188/v1/search',
      ];
      for (const blockedUrl of blockedControlTargets) {
        assert.throws(
          () => security.validateTrustedLocalServiceUrl(blockedUrl),
          /SEC-05/u,
          `应阻断非放行目标：${blockedUrl}`,
        );
      }

      //M 显式 trustedLocalServices 或 allowLan 仅放行配置的 LAN 受信任 VGR，不放行未配置主机或云元数据。
      assert.doesNotThrow(() =>
        security.validateTrustedLocalServiceUrl('http://192.168.1.50:30188/v1/search', {
          trustedLocalServices: ['http://192.168.1.50:30188'],
        }),
      );
      assert.throws(
        () =>
          security.validateTrustedLocalServiceUrl('http://192.168.1.51:30188/v1/search', {
            trustedLocalServices: ['http://192.168.1.50:30188'],
          }),
        /SEC-05/u,
      );
      assert.throws(
        () =>
          security.validateTrustedLocalServiceUrl('http://169.254.169.254/latest/meta-data', {
            allowLan: true,
            trustedLocalServices: ['http://169.254.169.254'],
          }),
        /SEC-05/u,
      );

      //M 探活与 programs 校验放行本机 VGR :30188，仍拦截 30185/30186/30187/30189。
      assert.doesNotThrow(() => security.validateProbeTarget('http://127.0.0.1:30188/health'));
      assert.doesNotThrow(() => security.validateTcpProbeTarget({ host: '127.0.0.1', port: 30188 }));
      assert.throws(() => security.validateProbeTarget('http://127.0.0.1:30186/api/health'), /SEC-05/u);
      assert.throws(() => security.validateTcpProbeTarget({ host: '127.0.0.1', port: 30187 }), /SEC-05/u);

      const parsedPrograms = checks.checkProgramsConfig([
        {
          name: 'vgr',
          title: 'VGR Knowledge Engine',
          mode: 'external_probe',
          url: 'http://127.0.0.1:30188/health',
        },
      ]);
      assert.equal(parsedPrograms.length, 1);
      assert.equal(parsedPrograms[0]?.healthUrl, 'http://127.0.0.1:30188/health');
      assert.throws(
        () =>
          checks.checkProgramsConfig([
            {
              name: 'bad-ops',
              mode: 'external_probe',
              url: 'http://127.0.0.1:30187/api/kb/health',
            },
          ]),
        /SEC-05/u,
      );

      //M MemoryService 使用 http://127.0.0.1:30188 必须真实命中 VGR（engine: 'vgr+fts5'），绝不静默降级为 FTS5。
      const tmpDirMem = testTmp.createTestTempDir('jimu-v0830-vgr-');
      const tmpDirLan = testTmp.createTestTempDir('jimu-v0830-vgr-lan-');
      try {
        const recordedCalls: MockVgrCallRecord[] = [];
        const jimuMem = await createMemoryTestApp({
          dataDir: tmpDirMem,
          memoryConfig: {
            vgrEndpoint: 'http://127.0.0.1:30188',
            fetchImpl: createMockVgrFetch(recordedCalls),
            lookupFn: async () => [{ address: '127.0.0.1' }],
          },
        });
        try {
          const status = jimuMem.ctx.memory.getVgrStatus();
          assert.equal(status.state, 'ready');
          assert.equal(status.endpoint, 'http://127.0.0.1:30188');

          const putRes = await jimuMem.ctx.memory.put({
            docId: 'local/vgr-test',
            scope: 'workspace:trackA',
            title: 'VGR 30188 连通校验',
            content: '本机 30188 端口受信任放行验证。',
            tags: ['vgr'],
          });
          assert.equal(putRes.vgrSynced, true);

          const searchRes = await jimuMem.ctx.memory.search({
            query: '30188 放行',
            scope: 'workspace:trackA',
            hops: 2,
          });
          assert.equal(searchRes.ok, true);
          assert.equal(searchRes.engine, 'vgr+fts5');
          assert.equal(searchRes.degraded, false);
          assert.equal(searchRes.items.some((entry) => entry.docId === 'vgr/hop-30188'), true);
          assert.equal(recordedCalls.some((reqItem) => reqItem.url.startsWith('http://127.0.0.1:30188/v1/')), true);

          assert.throws(() => jimuMem.ctx.memory.setVgrEndpoint('http://127.0.0.1:30186'), /SEC-05/u);
          assert.throws(() => jimuMem.ctx.memory.setVgrEndpoint('http://127.0.0.1:30187'), /SEC-05/u);
          assert.throws(() => jimuMem.ctx.memory.setVgrEndpoint('http://192.168.88.9:30188'), /SEC-05/u);
        } finally {
          await jimuMem.close();
        }

        //M 显式 trustedLocalServices 白名单放行指定 LAN VGR 端点。
        const lanCalls: MockVgrCallRecord[] = [];
        const jimuLan = await createMemoryTestApp({
          dataDir: tmpDirLan,
          memoryConfig: {
            vgrEndpoint: 'http://192.168.88.10:30188',
            trustedLocalServices: ['http://192.168.88.10:30188'],
            fetchImpl: createMockVgrFetch(lanCalls),
          },
        });
        try {
          const lanStatus = jimuLan.ctx.memory.getVgrStatus();
          assert.equal(lanStatus.state, 'ready');
          assert.equal(lanStatus.endpoint, 'http://192.168.88.10:30188');
          const lanSearch = await jimuLan.ctx.memory.search({ query: '受信任局域网' });
          assert.equal(lanSearch.engine, 'vgr+fts5');
          assert.equal(lanSearch.degraded, false);
          assert.throws(() => jimuLan.ctx.memory.setVgrEndpoint('http://192.168.88.11:30188'), /SEC-05/u);
        } finally {
          await jimuLan.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDirMem);
        testTmp.removeTestTempDir(tmpDirLan);
      }
    },
  );

  void test.it(
    '2. Checklist 重启 revision 严格单调防 ABA 漏同步',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0830-chk-rev-');
      const token = 'jimu-v0830-chk-rev-token';
      const remoteIp = '203.0.113.45';
      const headers = { authorization: `Bearer ${token}` };

      let jimu1: mainMod.JimuApp | undefined;
      let jimu2: mainMod.JimuApp | undefined;
      let jimu3: mainMod.JimuApp | undefined;
      try {
        //M 第一轮启动：创建并修改条目，记录关闭前的最终 revision。
        jimu1 = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildIsolatedYaml({ token, plugins: ['ctlist'] }),
          startHttp: true,
        });
        const fastify1 = jimu1.server!.getFastify();
        const metaRes0 = await fastify1.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers,
        });
        assert.equal(metaRes0.statusCode, 200);
        const rev0 = metaRes0.json<ChecklistMetaPayload>().revision;
        assert.equal(Number.isSafeInteger(rev0) && rev0 > 1, true);

        const createRes = await fastify1.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers,
          payload: { title: 'ABA 测试任务' },
        });
        assert.equal(createRes.statusCode, 201);
        const createdItem = createRes.json<ChecklistItemPayload>().item;

        const metaRes1 = await fastify1.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers,
        });
        const rev1 = metaRes1.json<ChecklistMetaPayload>().revision;
        assert.equal(rev1, rev0 + 1);

        await jimu1.close();
        jimu1 = undefined;

        //M 第二轮同目录重启：revision 严禁归 1，必须严格大于 rev1。
        jimu2 = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildIsolatedYaml({ token, plugins: ['ctlist'] }),
          startHttp: true,
        });
        const fastify2 = jimu2.server!.getFastify();
        const metaRes2 = await fastify2.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers,
        });
        assert.equal(metaRes2.statusCode, 200);
        const rev2 = metaRes2.json<ChecklistMetaPayload>().revision;
        assert.notEqual(rev2, 1);
        assert.equal(Number.isSafeInteger(rev2), true);
        assert.equal(rev2 > rev1, true);

        const delRes = await fastify2.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${createdItem.id}`,
          remoteAddress: remoteIp,
          headers,
        });
        assert.equal(delRes.statusCode, 200);
        const metaResAfterDel = await fastify2.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers,
        });
        const revAfterDel = metaResAfterDel.json<ChecklistMetaPayload>().revision;
        assert.equal(revAfterDel, rev2 + 1);

        await jimu2.close();
        jimu2 = undefined;

        //M 第三轮即使 items.json 为空数组重启，revision 依然严格单调递增且存储格式纯净数组。
        jimu3 = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildIsolatedYaml({ token, plugins: ['ctlist'] }),
          startHttp: true,
        });
        const fastify3 = jimu3.server!.getFastify();
        const metaRes3 = await fastify3.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers,
        });
        const rev3 = metaRes3.json<ChecklistMetaPayload>().revision;
        assert.equal(rev3 > revAfterDel, true);

        const rawJson = fs.readFileSync(path.join(tmpDir, 'checklist', 'items.json'), 'utf8');
        const parsedDisk = JSON.parse(rawJson) as unknown;
        assert.equal(Array.isArray(parsedDisk), true);
      } finally {
        if (jimu3 !== undefined) {
          await jimu3.close();
        }
        if (jimu2 !== undefined) {
          await jimu2.close();
        }
        if (jimu1 !== undefined) {
          await jimu1.close();
        }
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. CTList 默认未完成优先视图（246 条已完成不淹没）与失效/已关闭选中自动清理',
    () => {
      assert.equal(checklistViewState.DEFAULT_CHECKLIST_SMART_VIEW, 'todo');

      const nowMs = Date.now();
      const mockItems: checklistViewState.FilterableChecklistItem[] = [];
      for (let idx = 0; idx < 246; idx += 1) {
        mockItems.push({
          id: `done_${String(idx)}`,
          title: `历史已完成事项 ${String(idx)}`,
          content: '',
          tags: ['历史'],
          done: true,
          blocks: [],
          createdAt: nowMs - 10_000 + idx,
          updatedAt: nowMs - 10_000 + idx,
        });
      }
      for (let idx = 0; idx < 4; idx += 1) {
        mockItems.push({
          id: `todo_${String(idx)}`,
          title: `当前未完成事项 ${String(idx)}`,
          content: '',
          tags: ['进行中'],
          done: false,
          blocks: [],
          createdAt: nowMs + idx,
          updatedAt: nowMs + idx,
        });
      }
      mockItems.push({
        id: 'done_parent',
        title: '已完成父阶段',
        content: '',
        tags: [],
        done: true,
        blocks: [],
        createdAt: nowMs + 100,
        updatedAt: nowMs + 100,
      });
      mockItems.push({
        id: 'todo_child',
        parentId: 'done_parent',
        title: '待办子任务',
        content: '',
        tags: [],
        done: false,
        blocks: [],
        createdAt: nowMs + 101,
        updatedAt: nowMs + 101,
      });

      const counts = checklistViewState.computeSmartViewCounts(mockItems, nowMs);
      assert.equal(counts.todo, 5);
      assert.equal(counts.done, 247);
      assert.equal(counts.all, 252);

      //M 默认 todo 视图精确筛选 5 条未完成 + 1 条父级上下文，不被 246 条已完成淹没。
      const filterMatch = checklistViewState.evaluateChecklistFilter({
        items: mockItems,
        smartView: checklistViewState.DEFAULT_CHECKLIST_SMART_VIEW,
        selectedTags: [],
        searchQuery: '',
        nowMs,
      });
      assert.equal(filterMatch.hasActiveFilter, true);
      assert.equal(filterMatch.matchedCount, 5);
      assert.equal(filterMatch.ancestorContextIds.has('done_parent'), true);
      assert.equal(filterMatch.allowedIds.size, 6);
      assert.equal(filterMatch.allowedIds.has('done_0'), false);

      //M 首次无历史选中：不强制选中第一条。
      const firstOpenRes = checklistViewState.resolveInitialChecklistSelection({
        items: mockItems,
        smartView: checklistViewState.DEFAULT_CHECKLIST_SMART_VIEW,
        nowMs,
        urlItemId: null,
        storedItemId: null,
      });
      assert.equal(firstOpenRes.selectedItem, undefined);
      assert.equal(firstOpenRes.shouldClearStaleSelection, false);

      //M 历史选中 ID 不存在或已被删除：返回 undefined 并要求清除旧残留。
      const missingRes = checklistViewState.resolveInitialChecklistSelection({
        items: mockItems,
        smartView: checklistViewState.DEFAULT_CHECKLIST_SMART_VIEW,
        nowMs,
        urlItemId: 'deleted_999',
        storedItemId: 'deleted_999',
      });
      assert.equal(missingRes.selectedItem, undefined);
      assert.equal(missingRes.shouldClearStaleSelection, true);

      //M 历史缓存选中条目已完成/已关闭（无显式 URL 深度链接）：在默认未完成视图下返回 undefined 并要求清除旧残留。
      const closedRes = checklistViewState.resolveInitialChecklistSelection({
        items: mockItems,
        smartView: checklistViewState.DEFAULT_CHECKLIST_SMART_VIEW,
        nowMs,
        urlItemId: null,
        storedItemId: 'done_12',
      });
      assert.equal(closedRes.selectedItem, undefined);
      assert.equal(closedRes.shouldClearStaleSelection, true);

      //M 历史选中为未完成有效项：正常恢复选中且无需清除。
      const validRes = checklistViewState.resolveInitialChecklistSelection({
        items: mockItems,
        smartView: checklistViewState.DEFAULT_CHECKLIST_SMART_VIEW,
        nowMs,
        urlItemId: null,
        storedItemId: 'todo_2',
      });
      assert.equal(validRes.selectedItem?.id, 'todo_2');
      assert.equal(validRes.shouldClearStaleSelection, false);
    },
  );

  void test.it(
    '4. 知识库 expectedUpdatedAt 乐观锁拒绝并发静默覆盖（409 Conflict）且向后兼容旧调用',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0830-kb-lock-');
      const token = 'jimu-v0830-kb-lock-token';
      const store = new kbStoreMod.KnowledgeStore({ dataDir: tmpDir });
      const server = new kbServerMod.KnowledgeServer({
        store,
        host: '127.0.0.1',
        port: 0,
        token,
        dataDirName: path.basename(tmpDir),
      });

      try {
        //M A. 存储层单测：连续同毫秒更新 strictly monotonic + 过期 expectedUpdatedAt 抛 409 CONFLICT。
        const directDoc = store.createDoc({
          title: '存储层并发锁测试',
          content: 'v1 内容',
        });
        const directUpdated = store.updateDoc({
          id: directDoc.id,
          content: 'v2 内容',
          expectedUpdatedAt: directDoc.updatedAt,
        });
        assert.notEqual(directUpdated, undefined);
        if (directUpdated === undefined) {
          throw new Error('预期 directUpdated 不为 undefined');
        }
        assert.equal(directUpdated.updatedAt > directDoc.updatedAt, true);

        let caughtStoreError: unknown;
        try {
          store.updateDoc({
            id: directDoc.id,
            content: '旧版本盲覆盖尝试',
            expectedUpdatedAt: directDoc.updatedAt,
          });
        } catch (err: unknown) {
          caughtStoreError = err;
        }
        assert.equal(caughtStoreError instanceof kbStoreMod.KnowledgeStoreError, true);
        const storeErr = caughtStoreError as kbStoreMod.KnowledgeStoreError;
        assert.equal(storeErr.statusCode, 409);
        assert.equal(storeErr.code, 'CONFLICT');
        assert.equal(storeErr.currentUpdatedAt, directUpdated.updatedAt);

        //G 非法 expectedUpdatedAt 必须 400 拒绝。
        assert.throws(
          () => store.updateDoc({ id: directDoc.id, content: 'bad', expectedUpdatedAt: -1 }),
          /expectedUpdatedAt/u,
        );

        //M B. HTTP 端到端测试：POST / PATCH 匹配 / 并发 409 / 旧调用不传 expectedUpdatedAt 兼容 / 非法参数 400。
        const listenInfo = await server.start();
        const baseUrl = `http://${listenInfo.host}:${String(listenInfo.port)}`;
        const authHeaders = {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        };

        const createRes = await fetch(`${baseUrl}/api/kb/docs`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            title: '并发协同知识文档',
            content: '初始版本 v1',
          }),
        });
        assert.equal(createRes.status, 200);
        const createdPayload = (await createRes.json()) as KbDocDetailPayload;
        const v1Time = createdPayload.doc.updatedAt;

        //M 协作者 A 基于 v1 更新成功 -> 升级到 v2。
        const patchARes = await fetch(`${baseUrl}/api/kb/docs/${createdPayload.doc.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            content: '协作者 A 的保存 v2',
            expectedUpdatedAt: v1Time,
          }),
        });
        assert.equal(patchARes.status, 200);
        const docV2 = ((await patchARes.json()) as KbDocDetailPayload).doc;
        assert.equal(docV2.content, '协作者 A 的保存 v2');
        assert.equal(docV2.updatedAt > v1Time, true);

        //G 协作者 B 仍持旧 v1 尝试覆盖 -> 必须返回 409 Conflict 并附最新 updatedAt 与 doc，且库中内容不被破坏。
        const patchBRes = await fetch(`${baseUrl}/api/kb/docs/${createdPayload.doc.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            content: '协作者 B 的过期覆盖',
            expectedUpdatedAt: v1Time,
          }),
        });
        assert.equal(patchBRes.status, 409);
        const conflictJson = (await patchBRes.json()) as KbConflictErrorPayload;
        assert.equal(conflictJson.ok, false);
        assert.equal(conflictJson.code, 'CONFLICT');
        assert.equal(conflictJson.updatedAt, docV2.updatedAt);
        assert.equal(conflictJson.currentUpdatedAt, docV2.updatedAt);
        assert.equal(conflictJson.doc?.content, '协作者 A 的保存 v2');

        //M 确认数据库内容仍是 A 的保存版本。
        const verifyGetRes = await fetch(`${baseUrl}/api/kb/docs/${createdPayload.doc.id}`, {
          method: 'GET',
          headers: authHeaders,
        });
        assert.equal(verifyGetRes.status, 200);
        const latestDoc = ((await verifyGetRes.json()) as KbDocDetailPayload).doc;
        assert.equal(latestDoc.content, '协作者 A 的保存 v2');
        assert.equal(latestDoc.updatedAt, docV2.updatedAt);

        //M 旧版调用方不传 expectedUpdatedAt：保持 100% 向后兼容。
        const legacyPatchRes = await fetch(`${baseUrl}/api/kb/docs/${createdPayload.doc.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            content: '旧版未传 expectedUpdatedAt 兼容保存',
          }),
        });
        assert.equal(legacyPatchRes.status, 200);
        const legacyDoc = ((await legacyPatchRes.json()) as KbDocDetailPayload).doc;
        assert.equal(legacyDoc.content, '旧版未传 expectedUpdatedAt 兼容保存');
        assert.equal(legacyDoc.updatedAt > docV2.updatedAt, true);

        //G 非法 expectedUpdatedAt 类型或负数：返回 400。
        const badTypeRes = await fetch(`${baseUrl}/api/kb/docs/${createdPayload.doc.id}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({
            content: 'bad input',
            expectedUpdatedAt: 'invalid-ts',
          }),
        });
        assert.equal(badTypeRes.status, 400);
      } finally {
        await server.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
