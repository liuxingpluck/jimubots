/**
 * Stage 6 极简独立清单插件（checklist）端到端验收测试：
 * 1. 单文件 JSON 原子存储（`<tmpDir>/checklist/items.json`）增改查删、排序、重启持久化及零建 SQLite 表验证；
 * 2. `GET /checklist` 相对 302 跳转（保留 query）、`/checklist/` 与 `/checklist/assets/*` 同源 200 及 SEC-03 防穿越与符号链接拦截；
 * 3. SEC-01 远端未鉴权 401 与带 Bearer 令牌 200/201 放行；
 * 4. `Build_Checklist.ts` 隔离构建产物零外部 CDN、零根绝对路径及轻量化体积校验。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as buildChecklistMod from '../apps/checklist/Build_Checklist.ts';
import * as mainMod from '../src/Main.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as testTmp from './TestTmp.ts';

/** 清单列表接口响应结构。 */
interface ChecklistListResponse {
  readonly ok: boolean;                             /** 接口成功标志 */
  readonly count: number;                           /** 条目总数 */
  readonly items: ctlistPlugin.ChecklistItem[];  /** 排序后的条目列表 */
}

/** 单条清单创建或更新响应结构。 */
interface ChecklistItemResponse {
  readonly ok: boolean;                           /** 接口成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;   /** 目标清单项 */
}

/** 清单删除响应结构。 */
interface ChecklistDeleteResponse {
  readonly ok: boolean;         /** 接口成功标志 */
  readonly deleted: boolean;    /** 是否已删除 */
  readonly id: string;          /** 被删除条目 ID */
}

/** 原子块新增/更新响应结构。 */
interface ChecklistBlockMutationResponse {
  readonly ok: boolean;                             /** 接口成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;     /** 更新后的完整清单项 */
  readonly block: ctlistPlugin.ChecklistBlock;   /** 目标块记录 */
}

/** 原子块删除响应结构。 */
interface ChecklistBlockDeleteResponse {
  readonly ok: boolean;                           /** 接口成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;   /** 删除块后的完整清单项 */
  readonly deletedBlockId: string;                /** 被删除块 ID */
}

/** 块内图片上传响应结构。 */
interface ChecklistUploadResponse {
  readonly ok: boolean;          /** 接口成功标志 */
  readonly filename: string;     /** 生成的安全随机文件名 */
  readonly mimeType: string;     /** 规范化 MIME 类型 */
  readonly size: number;         /** 图片字节大小 */
  readonly url: string;          /** 受保护相对读取 URL */
  readonly markdown: string;     /** Markdown 图片语法文本 */
}

/** 清单错误响应结构。 */
interface ChecklistErrorResponse {
  readonly ok: boolean;                                       /** 接口失败标志 */
  readonly code?: string;                                     /** 业务错误编码 */
  readonly error: string;                                     /** 错误信息文本 */
  readonly claim?: ctlistPlugin.ChecklistItemClaim;        /** 可选冲突占坑锁详情 */
  readonly auction?: ctlistPlugin.ChecklistAuctionState;   /** 可选冲突竞标状态详情 */
}

/** 清单轻量数据变更探针响应结构。 */
interface ChecklistMetaResponse {
  readonly ok: boolean;         /** 接口成功标志 */
  readonly count: number;       /** 当前条目总数 */
  readonly revision: number;    /** 进程内递增修订号 */
  readonly updatedAt: number;   /** 最近数据变更毫秒时间戳 */
}

/** 独立 Worker 令牌签发响应结构。 */
interface ChecklistTokenIssueResponse {
  readonly ok: boolean;                                          /** 接口成功标志 */
  readonly token: string;                                        /** 仅此次返回的明文 chk_tok_ 令牌 */
  readonly record: ctlistPlugin.PublicChecklistWorkerToken;   /** 公开令牌元数据（不含 tokenHash） */
}

/** 独立 Worker 令牌列表响应结构。 */
interface ChecklistTokenListResponse {
  readonly ok: boolean;                                            /** 接口成功标志 */
  readonly count: number;                                          /** 令牌总数 */
  readonly tokens: ctlistPlugin.PublicChecklistWorkerToken[];   /** 公开令牌列表 */
}

/** 独立 Worker 令牌吊销响应结构。 */
interface ChecklistTokenRevokeResponse {
  readonly ok: boolean;        /** 接口成功标志 */
  readonly revoked: boolean;   /** 是否已吊销 */
  readonly id: string;         /** 被吊销令牌 ID */
}

/** 多 AI 抢标/票选仲裁响应结构。 */
interface ChecklistAuctionResponse {
  readonly ok: boolean;                                             /** 接口成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;                     /** 更新或结算后的清单项 */
  readonly auction: ctlistPlugin.ChecklistAuctionState | null;   /** 当前竞标仲裁状态 */
}

/** 合法 1x1 透明 PNG 原始字节的 Base64 编码。 */
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/**
 * 将毫秒时间戳格式化为 17 位 UTC 毫秒时间前缀（`YYYYMMDDHHmmssSSS`），用于核验 20 位数字 ID 前缀。
 * @param timestampMs 毫秒时间戳。
 * @returns 17 位纯数字时间前缀字符串。
 */
function formatExpectedUtc17Prefix(timestampMs: number): string {
  const utcDate = new Date(timestampMs);
  const yearText = String(utcDate.getUTCFullYear()).padStart(4, '0');
  const monthText = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const dayText = String(utcDate.getUTCDate()).padStart(2, '0');
  const hourText = String(utcDate.getUTCHours()).padStart(2, '0');
  const minuteText = String(utcDate.getUTCMinutes()).padStart(2, '0');
  const secondText = String(utcDate.getUTCSeconds()).padStart(2, '0');
  const milliText = String(utcDate.getUTCMilliseconds()).padStart(3, '0');
  return `${yearText}${monthText}${dayText}${hourText}${minuteText}${secondText}${milliText}`;
}

/**
 * 构造极简清单插件测试配置 YAML。
 * @param configOptions 可选令牌与启用插件列表。
 * @returns 配置 YAML 字符串。
 */
function buildChecklistTestYaml(configOptions?: {
  readonly token?: string;               /** 可选远端主鉴权令牌 */
  readonly plugins?: readonly string[];  /** 启用插件名列表（默认仅 checklist） */
  readonly distDir?: string;             /** 可选覆盖静态前端目录 */
}): string {
  const tokenText = configOptions?.token ?? '';
  const pluginNames = configOptions?.plugins ?? ['checklist'];
  const yamlLines = [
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
  for (const pluginName of pluginNames) {
    if ((pluginName === 'checklist' || pluginName === 'ctlist') && configOptions?.distDir !== undefined) {
      yamlLines.push(`  - name: ${pluginName}`);
      yamlLines.push('    config:');
      yamlLines.push(`      distDir: ${JSON.stringify(configOptions.distDir)}`);
      continue;
    }
    yamlLines.push(`  - name: ${pluginName}`);
  }
  return yamlLines.join('\n');
}

void test.describe('Stage 6：极简独立清单插件（checklist）端到端验收', () => {
  void test.it(
    '1. 独立 JSON 原子存储增改查删、排序、重启持久化且零建 SQLite 表',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-json-');
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ plugins: ['db', 'checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const firstServer = jimuFirst.server;
        assert.notEqual(firstServer, undefined);
        const appFirst = firstServer!.getFastify();

        //M 1a. 初始列表为空。
        const initialRes = await appFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        assert.equal(initialRes.statusCode, 200);
        const initialBody = initialRes.json<ChecklistListResponse>();
        assert.equal(initialBody.ok, true);
        assert.equal(initialBody.count, 0);
        assert.deepEqual(initialBody.items, []);

        //M 1b. 空标题返回 400。
        const badCreateRes = await appFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '   ' },
        });
        assert.equal(badCreateRes.statusCode, 400);

        //M 1c. 创建两条清单项（验证标签去前导 # 并去重、主键格式为 20 位纯数字时间顺序 ID）。
        const createResA = await appFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: {
            title: '第一条待办',
            content: '初始说明 A',
            tags: ['#工作', '工作', '##紧急', '  '],
          },
        });
        assert.equal(createResA.statusCode, 201);
        const itemA = createResA.json<ChecklistItemResponse>().item;
        assert.match(itemA.id, /^\d{20}$/u);
        assert.equal(itemA.title, '第一条待办');
        assert.equal(itemA.content, '初始说明 A');
        assert.deepEqual(itemA.tags, ['工作', '紧急']);
        assert.equal(itemA.done, false);

        const createResB = await appFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: {
            title: '第二条待办',
            content: '初始说明 B',
            tags: ['#生活'],
          },
        });
        assert.equal(createResB.statusCode, 201);
        const itemB = createResB.json<ChecklistItemResponse>().item;
        assert.match(itemB.id, /^\d{20}$/u);

        //M 1d. 局部更新标题、正文、标签并勾选 A 完成；确认固有升序排序下 A 保持在第 1 位不沉底不跳位。
        const patchResA = await appFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemA.id}`,
          payload: {
            title: '第一条已完成',
            content: '更新后的正文内容',
            tags: ['#复盘', '归档', '#复盘'],
            done: true,
          },
        });
        assert.equal(patchResA.statusCode, 200);
        const updatedA = patchResA.json<ChecklistItemResponse>().item;
        assert.equal(updatedA.title, '第一条已完成');
        assert.equal(updatedA.content, '更新后的正文内容');
        assert.deepEqual(updatedA.tags, ['复盘', '归档']);
        assert.equal(updatedA.done, true);

        const listAfterPatch = await appFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        assert.equal(listAfterPatch.statusCode, 200);
        const sortedBody = listAfterPatch.json<ChecklistListResponse>();
        assert.equal(sortedBody.count, 2);
        assert.equal(sortedBody.items[0]?.id, itemA.id);
        assert.equal(sortedBody.items[1]?.id, itemB.id);

        //M 1e. 校验单文件 JSON 已原子落盘至 `<tmpDir>/checklist/items.json` 且无残留 `.tmp` 文件。
        const jsonFilePath = path.join(tmpDir, 'checklist', 'items.json');
        assert.equal(fs.existsSync(jsonFilePath), true);
        const diskEntries = fs.readdirSync(path.join(tmpDir, 'checklist'));
        assert.deepEqual(diskEntries, ['items.json']);
        const parsedDiskItems = JSON.parse(fs.readFileSync(jsonFilePath, 'utf8')) as unknown[];
        assert.equal(Array.isArray(parsedDiskItems), true);
        assert.equal(parsedDiskItems.length, 2);

        //M 1f. 校验 SQLite 数据库零建 checklist 相关表。
        const sqliteRows = await jimuFirst.ctx.db.query<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) LIKE '%checklist%'`,
        );
        assert.equal(sqliteRows.length, 0);

        //M 1g. 删除 B 并核验不存在 ID 返回 404。
        const deleteResB = await appFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${itemB.id}`,
        });
        assert.equal(deleteResB.statusCode, 200);
        const deleteBody = deleteResB.json<ChecklistDeleteResponse>();
        assert.equal(deleteBody.ok, true);
        assert.equal(deleteBody.deleted, true);
        assert.equal(deleteBody.id, itemB.id);

        const deleteMissing = await appFirst.inject({
          method: 'DELETE',
          url: '/api/checklist/items/chk_000000000000',
        });
        assert.equal(deleteMissing.statusCode, 404);

        const patchMissing = await appFirst.inject({
          method: 'PATCH',
          url: '/api/checklist/items/chk_000000000000',
          payload: { title: '不存在' },
        });
        assert.equal(patchMissing.statusCode, 404);

        //M 1h. 关闭首实例并重启新实例，验证数据完整从 items.json 恢复。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
          startHttp: true,
        });
        const restartedServer = jimuRestarted.server;
        assert.notEqual(restartedServer, undefined);
        const reloadRes = await restartedServer!.getFastify().inject({
          method: 'GET',
          url: '/api/checklist/items',
        });
        assert.equal(reloadRes.statusCode, 200);
        const reloadedBody = reloadRes.json<ChecklistListResponse>();
        assert.equal(reloadedBody.count, 1);
        assert.equal(reloadedBody.items[0]?.id, itemA.id);
        assert.equal(reloadedBody.items[0]?.title, '第一条已完成');
        assert.equal(reloadedBody.items[0]?.content, '更新后的正文内容');
        assert.deepEqual(reloadedBody.items[0]?.tags, ['复盘', '归档']);
        assert.equal(reloadedBody.items[0]?.done, true);
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. GET /checklist 相对 302 跳转（含 query）、静态页 200 托管及 SEC-03 目录穿越与符号链接拦截',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createSymlinkTestTempDir('jimu-s6-chk-static-');
      const isolatedDistDir = path.join(tmpDir, 'dist-checklist');
      const outsideSecretPath = path.join(tmpDir, 'secret-outside.txt');
      fs.writeFileSync(outsideSecretPath, 'TOP_SECRET_DO_NOT_LEAK', 'utf8');

      await buildChecklistMod.buildChecklistWeb({ outDir: isolatedDistDir });
      const symlinkAssetPath = path.join(isolatedDistDir, 'assets', 'escape-link.txt');
      const createdSymlink = testTmp.tryCreateFileSymlink(outsideSecretPath, symlinkAssetPath);

      const jimuApp = await mainMod.createApp({
        dataDir: path.join(tmpDir, 'data-root'),
        configYaml: buildChecklistTestYaml({ plugins: ['checklist'], distDir: isolatedDistDir }),
        startHttp: true,
      });

      try {
        const fastifyApp = jimuApp.server!.getFastify();

        //M 2a. RFC 3986 相对 302 跳转（无前导斜杠，确保 /v8/checklist 子路径反代安全）。
        const plainRedirect = await fastifyApp.inject({ method: 'GET', url: '/checklist' });
        assert.equal(plainRedirect.statusCode, 302);
        assert.equal(plainRedirect.headers.location, 'checklist/');

        const queryRedirect = await fastifyApp.inject({ method: 'GET', url: '/checklist?from=nav&v=8' });
        assert.equal(queryRedirect.statusCode, 302);
        assert.equal(queryRedirect.headers.location, 'checklist/?from=nav&v=8');

        //M 2b. /checklist/ 与 /checklist/index.html 返回 200 HTML。
        const indexRes = await fastifyApp.inject({ method: 'GET', url: '/checklist/' });
        assert.equal(indexRes.statusCode, 200);
        assert.match(String(indexRes.headers['content-type']), /text\/html/u);
        assert.match(indexRes.body, /<title>CTList · 积木内容任务清单<\/title>/u);

        const indexHtmlRes = await fastifyApp.inject({ method: 'GET', url: '/checklist/index.html' });
        assert.equal(indexHtmlRes.statusCode, 200);
        assert.equal(indexHtmlRes.body, indexRes.body);

        //M 2c. /checklist/assets/* 返回构建好的静态资产（200）。
        const builtAssets = fs
          .readdirSync(path.join(isolatedDistDir, 'assets'))
          .filter((fileName) => fileName.endsWith('.js') || fileName.endsWith('.css'));
        assert.equal(builtAssets.length >= 2, true);
        for (const assetName of builtAssets) {
          const assetRes = await fastifyApp.inject({
            method: 'GET',
            url: `/checklist/assets/${assetName}`,
          });
          assert.equal(assetRes.statusCode, 200);
          assert.equal(assetRes.body.length > 0, true);
        }

        //M 2d. SEC-03：拦截编码与明文 `..` 目录穿越及外部符号链接读取。
        const encodedTraversalRes = await fastifyApp.inject({
          method: 'GET',
          url: '/checklist/assets/..%2F..%2Fsecret-outside.txt',
        });
        assert.equal(encodedTraversalRes.statusCode === 400 || encodedTraversalRes.statusCode === 403, true);
        assert.equal(encodedTraversalRes.body.includes('TOP_SECRET_DO_NOT_LEAK'), false);

        const dotTraversalRes = await fastifyApp.inject({
          method: 'GET',
          url: '/checklist/assets/%2e%2e%2fsecret-outside.txt',
        });
        assert.equal(dotTraversalRes.statusCode === 400 || dotTraversalRes.statusCode === 403, true);
        assert.equal(dotTraversalRes.body.includes('TOP_SECRET_DO_NOT_LEAK'), false);

        const backslashTraversalRes = await fastifyApp.inject({
          method: 'GET',
          url: '/checklist/assets/..%5c..%5csecret-outside.txt',
        });
        assert.equal(backslashTraversalRes.statusCode === 400 || backslashTraversalRes.statusCode === 403, true);
        assert.equal(backslashTraversalRes.body.includes('TOP_SECRET_DO_NOT_LEAK'), false);

        if (createdSymlink) {
          const symlinkRes = await fastifyApp.inject({
            method: 'GET',
            url: '/checklist/assets/escape-link.txt',
          });
          assert.equal(symlinkRes.statusCode, 403);
          assert.equal(symlinkRes.body.includes('TOP_SECRET_DO_NOT_LEAK'), false);
        }
      } finally {
        await jimuApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. SEC-01 远端未鉴权返回 401，携带合法 Bearer 令牌返回 200/201',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-auth-');
      const bossToken = 'jimu-checklist-boss-token-2026';
      const jimuApp = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
        startHttp: true,
      });

      try {
        const fastifyApp = jimuApp.server!.getFastify();
        const remoteIp = '203.0.113.42';

        //M 3a. 远端无令牌调用全部 4 个写读接口必须被 SEC-01 拦为 401。
        const unauthGet = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
        });
        assert.equal(unauthGet.statusCode, 401);

        const unauthPost = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          payload: { title: '未鉴权尝试写入' },
        });
        assert.equal(unauthPost.statusCode, 401);

        const unauthPatch = await fastifyApp.inject({
          method: 'PATCH',
          url: '/api/checklist/items/chk_1234567890ab',
          remoteAddress: remoteIp,
          payload: { done: true },
        });
        assert.equal(unauthPatch.statusCode, 401);

        const unauthDelete = await fastifyApp.inject({
          method: 'DELETE',
          url: '/api/checklist/items/chk_1234567890ab',
          remoteAddress: remoteIp,
        });
        assert.equal(unauthDelete.statusCode, 401);

        //M 3b. 携带合法 Bearer 令牌后远端正常读写（201 / 200）。
        const authHeaders = { authorization: `Bearer ${bossToken}` };
        const authCreate = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: '远端已鉴权创建', tags: ['#安全'] },
        });
        assert.equal(authCreate.statusCode, 201);
        const createdItem = authCreate.json<ChecklistItemResponse>().item;

        const authList = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(authList.statusCode, 200);
        assert.equal(authList.json<ChecklistListResponse>().count, 1);

        const authDelete = await fastifyApp.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${createdItem.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(authDelete.statusCode, 200);
      } finally {
        await jimuApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '4. Build_Checklist.ts 隔离构建产物零外部 CDN 与零根绝对路径',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-build-');
      const isolatedOutDir = path.join(tmpDir, 'out');
      try {
        const buildSummary = await buildChecklistMod.buildChecklistWeb({ outDir: isolatedOutDir });
        assert.equal(buildSummary.outDir, path.resolve(isolatedOutDir));
        assert.equal(buildSummary.fileCount >= 3, true);

        const indexHtml = fs.readFileSync(path.join(isolatedOutDir, 'index.html'), 'utf8');
        assert.match(indexHtml, /<title>CTList · 积木内容任务清单<\/title>/u);
        assert.doesNotMatch(
          indexHtml,
          /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu,
        );
        assert.doesNotMatch(indexHtml, /(?:src|href)=["']\/(?:assets|static|checklist)\//iu);
        assert.match(indexHtml, /href="\.\/assets\/[^"]+\.css"/u);
        assert.match(indexHtml, /src="\.\/assets\/[^"]+\.js"/u);

        //M 扫描所有打包产物（HTML/CSS/JS）确保零外部 CDN 引用且零根绝对 `/api/` 写死。
        const assetsDir = path.join(isolatedOutDir, 'assets');
        const assetNames = fs.readdirSync(assetsDir);
        assert.equal(assetNames.length >= 2, true);
        for (const assetName of assetNames) {
          const assetContent = fs.readFileSync(path.join(assetsDir, assetName), 'utf8');
          assert.doesNotMatch(
            assetContent,
            /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu,
          );
          if (assetName.endsWith('.js')) {
            assert.equal(assetContent.includes('../api/checklist/items'), true);
            assert.equal(assetContent.includes('../api/auth/login'), true);
            assert.equal(assetContent.includes('../api/health'), true);
          }
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '5. Jupyter 块式共写闭环：旧 items.json 无损投影首块 + 块增插改删 + 重启持久化 + 前端产物含 Tiptap/Virtuoso/悬浮条',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-blocks-');
      const checklistDir = path.join(tmpDir, 'checklist');
      fs.mkdirSync(checklistDir, { recursive: true });

      //M 5a. 预置旧版 items.json（无 blocks 字段，仅有 content），验证启动无损投影为第 1 个默认块。
      const legacyItemId = 'chk_legacy000001';
      const legacyRecords = [
        {
          id: legacyItemId,
          title: '旧版迁移清单项',
          content: '# 旧正文标题\n保留历史记录零丢失',
          tags: ['历史'],
          done: false,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      ];
      fs.writeFileSync(path.join(checklistDir, 'items.json'), JSON.stringify(legacyRecords, null, 2), 'utf8');

      const bossToken = 'jimu-checklist-block-token';
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const appFirst = jimuFirst.server!.getFastify();

        const listRes = await appFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        assert.equal(listRes.statusCode, 200);
        const loadedList = listRes.json<ChecklistListResponse>();
        assert.equal(loadedList.count, 1);
        const migratedItem = loadedList.items[0];
        assert.notEqual(migratedItem, undefined);
        assert.equal(migratedItem.blocks.length, 1);
        const legacyBlock = migratedItem.blocks[0];
        assert.match(legacyBlock.id, /^blk_[0-9a-f]{10}$/u);
        assert.equal(legacyBlock.type, 'markdown');
        assert.equal(legacyBlock.author, '记录');
        assert.equal(legacyBlock.authorRole, 'ai');
        assert.equal(legacyBlock.content, '# 旧正文标题\n保留历史记录零丢失');

        //M 5b. SEC-01 校验：远端未鉴权调用新增块接口必须返回 401。
        const unauthBlockPost = await appFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${legacyItemId}/blocks`,
          remoteAddress: '203.0.113.88',
          payload: { content: '未鉴权块', author: '匿名', authorRole: 'human' },
        });
        assert.equal(unauthBlockPost.statusCode, 401);

        //M 5c. 末尾追加块（人类作者）。
        const appendRes = await appFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${legacyItemId}/blocks`,
          payload: {
            content: '老板补充的末尾块',
            author: '老板',
            authorRole: 'human',
          },
        });
        assert.equal(appendRes.statusCode, 201);
        const appendedPayload = appendRes.json<ChecklistBlockMutationResponse>();
        assert.equal(appendedPayload.ok, true);
        assert.match(appendedPayload.block.id, /^blk_[0-9a-f]{10}$/u);
        assert.equal(appendedPayload.block.author, '老板');
        assert.equal(appendedPayload.block.authorRole, 'human');
        assert.equal(appendedPayload.item.blocks.length, 2);
        assert.equal(appendedPayload.item.blocks[1]?.id, appendedPayload.block.id);

        //M 5d. 通过 insertAfterBlockId 在第 1 块后中间插块（AI 作者）。
        const insertRes = await appFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${legacyItemId}/blocks`,
          payload: {
            content: '韩信在中间插入的方案块',
            author: '韩信',
            authorRole: 'ai',
            insertAfterBlockId: legacyBlock.id,
          },
        });
        assert.equal(insertRes.statusCode, 201);
        const insertedPayload = insertRes.json<ChecklistBlockMutationResponse>();
        assert.equal(insertedPayload.item.blocks.length, 3);
        assert.equal(insertedPayload.item.blocks[0]?.id, legacyBlock.id);
        assert.equal(insertedPayload.item.blocks[1]?.id, insertedPayload.block.id);
        assert.equal(insertedPayload.item.blocks[2]?.id, appendedPayload.block.id);

        //M 5e. PATCH 更新中间块内容与作者。
        const patchBlockRes = await appFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${legacyItemId}/blocks/${insertedPayload.block.id}`,
          payload: {
            content: '韩信更新后的方案正文',
            author: '韩信 v2',
          },
        });
        assert.equal(patchBlockRes.statusCode, 200);
        const patchedPayload = patchBlockRes.json<ChecklistBlockMutationResponse>();
        assert.equal(patchedPayload.block.content, '韩信更新后的方案正文');
        assert.equal(patchedPayload.block.author, '韩信 v2');
        assert.equal(patchedPayload.item.content.includes('韩信更新后的方案正文'), true);

        //M 5f. DELETE 删除末尾人类块，并验证不存在块返回 404。
        const deleteBlockRes = await appFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${legacyItemId}/blocks/${appendedPayload.block.id}`,
        });
        assert.equal(deleteBlockRes.statusCode, 200);
        const deletedPayload = deleteBlockRes.json<ChecklistBlockDeleteResponse>();
        assert.equal(deletedPayload.ok, true);
        assert.equal(deletedPayload.deletedBlockId, appendedPayload.block.id);
        assert.equal(deletedPayload.item.blocks.length, 2);

        const missingBlockPatch = await appFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${legacyItemId}/blocks/blk_0000000000`,
          payload: { content: '不存在' },
        });
        assert.equal(missingBlockPatch.statusCode, 404);

        //M 5g. 重启新实例，确认剩余 2 个块完整从 items.json 持久化恢复。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
          startHttp: true,
        });
        const reloadedRes = await jimuRestarted.server!.getFastify().inject({
          method: 'GET',
          url: '/api/checklist/items',
        });
        assert.equal(reloadedRes.statusCode, 200);
        const reloadedItem = reloadedRes.json<ChecklistListResponse>().items[0];
        assert.equal(reloadedItem.blocks.length, 2);
        assert.equal(reloadedItem.blocks[0]?.id, legacyBlock.id);
        assert.equal(reloadedItem.blocks[1]?.id, insertedPayload.block.id);
        assert.equal(reloadedItem.blocks[1]?.content, '韩信更新后的方案正文');

        //M 5h. 验证独立构建产物包含 Tiptap、Virtuoso、居中悬浮条样式，且仍零 CDN、零根绝对路径。
        const buildOutDir = path.join(tmpDir, 'dist-blocks-check');
        await buildChecklistMod.buildChecklistWeb({ outDir: buildOutDir });
        const assetsDir = path.join(buildOutDir, 'assets');
        const assetFiles = fs.readdirSync(assetsDir);
        let mergedJs = '';
        let mergedCss = '';
        for (const fileName of assetFiles) {
          const fileText = fs.readFileSync(path.join(assetsDir, fileName), 'utf8');
          assert.doesNotMatch(
            fileText,
            /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu,
          );
          if (fileName.endsWith('.js')) {
            mergedJs += fileText;
          }
          if (fileName.endsWith('.css')) {
            mergedCss += fileText;
          }
        }
        assert.equal(mergedJs.includes('ProseMirror') || mergedJs.includes('chk-tiptap-prose'), true);
        assert.equal(mergedJs.includes('chk-virtuoso'), true);
        assert.equal(mergedJs.includes('chk-block-toolbar'), true);
        assert.equal(mergedJs.includes('chk-view-tabs'), true);
        assert.equal(mergedCss.includes('.chk-block-toolbar'), true);
        assert.equal(mergedCss.includes('.chk-tiptap-scroll'), true);
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '6. 子任务层级（parentId）：创建、移动、环路检测 400、删除父项自动提升子项与重启孤儿归一化',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-tree-');
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();

        //M 6a. 创建根项 A，并验证根项 parentId 归一化为 null。
        const rootRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '根任务 A' },
        });
        assert.equal(rootRes.statusCode, 201);
        const itemA = rootRes.json<ChecklistItemResponse>().item;
        assert.equal(itemA.parentId, null);

        //M 6b. 传入不存在的 parentId 或非法类型 parentId 均返回 400。
        const missingParentRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '无效子项', parentId: 'chk_notexist0001' },
        });
        assert.equal(missingParentRes.statusCode, 400);
        assert.equal(missingParentRes.json<ChecklistErrorResponse>().code, 'PARENT_NOT_FOUND');

        const badTypeParentRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '非法类型父项', parentId: 12345 },
        });
        assert.equal(badTypeParentRes.statusCode, 400);
        assert.equal(badTypeParentRes.json<ChecklistErrorResponse>().code, 'INVALID_PARENT_ID');

        //M 6c. 创建三层链路 A -> B -> C。
        const childResB = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '子任务 B', parentId: itemA.id },
        });
        assert.equal(childResB.statusCode, 201);
        const itemB = childResB.json<ChecklistItemResponse>().item;
        assert.equal(itemB.parentId, itemA.id);

        const childResC = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '孙任务 C', parentId: itemB.id },
        });
        assert.equal(childResC.statusCode, 201);
        const itemC = childResC.json<ChecklistItemResponse>().item;
        assert.equal(itemC.parentId, itemB.id);

        //M 6d. 环路检测：将 A 的 parentId 设为自身或子孙 C 必须返 400 INVALID_PARENT_CYCLE。
        const selfCycleRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemA.id}`,
          payload: { parentId: itemA.id },
        });
        assert.equal(selfCycleRes.statusCode, 400);
        assert.equal(selfCycleRes.json<ChecklistErrorResponse>().code, 'INVALID_PARENT_CYCLE');

        const descendantCycleRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemA.id}`,
          payload: { parentId: itemC.id },
        });
        assert.equal(descendantCycleRes.statusCode, 400);
        assert.equal(descendantCycleRes.json<ChecklistErrorResponse>().code, 'INVALID_PARENT_CYCLE');

        const patchInvalidTypeRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemC.id}`,
          payload: { parentId: { bad: true } },
        });
        assert.equal(patchInvalidTypeRes.statusCode, 400);
        assert.equal(patchInvalidTypeRes.json<ChecklistErrorResponse>().code, 'INVALID_PARENT_ID');

        //M 6e. 将 C 提升为顶级任务（parentId: null），再重新挂回 B 下。
        const promoteCRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemC.id}`,
          payload: { parentId: null },
        });
        assert.equal(promoteCRes.statusCode, 200);
        assert.equal(promoteCRes.json<ChecklistItemResponse>().item.parentId, null);

        const reattachCRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemC.id}`,
          payload: { parentId: itemB.id },
        });
        assert.equal(reattachCRes.statusCode, 200);
        assert.equal(reattachCRes.json<ChecklistItemResponse>().item.parentId, itemB.id);

        //M 6f. 删除中间父项 B，直接子项 C 自动提升为 A 的子项（零误删）。
        const deleteBRes = await fastifyFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${itemB.id}`,
        });
        assert.equal(deleteBRes.statusCode, 200);

        const listAfterDeleteB = await fastifyFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        const itemsAfterDeleteB = listAfterDeleteB.json<ChecklistListResponse>().items;
        assert.equal(itemsAfterDeleteB.length, 2);
        const promotedC = itemsAfterDeleteB.find((record) => record.id === itemC.id);
        assert.notEqual(promotedC, undefined);
        assert.equal(promotedC?.parentId, itemA.id);

        //M 6g. 删除根项 A，C 自动提升为顶级任务（parentId: null）。
        const deleteARes = await fastifyFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${itemA.id}`,
        });
        assert.equal(deleteARes.statusCode, 200);

        const listAfterDeleteA = await fastifyFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        const itemsAfterDeleteA = listAfterDeleteA.json<ChecklistListResponse>().items;
        assert.equal(itemsAfterDeleteA.length, 1);
        assert.equal(itemsAfterDeleteA[0]?.id, itemC.id);
        assert.equal(itemsAfterDeleteA[0]?.parentId, null);

        //M 6h. 模拟磁盘脏数据（指向自身与指向不存在父项），重启加载自动防孤儿归一化为 null。
        await jimuFirst.close();
        const jsonFilePath = path.join(tmpDir, 'checklist', 'items.json');
        const dirtyRecords = [
          {
            id: 'chk_orphan000001',
            parentId: 'chk_missing99999',
            title: '孤儿任务',
            content: '',
            tags: [],
            done: false,
            blocks: [],
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
          {
            id: 'chk_self00000002',
            parentId: 'chk_self00000002',
            title: '自指任务',
            content: '',
            tags: [],
            done: false,
            blocks: [],
            createdAt: 1_700_000_000_001,
            updatedAt: 1_700_000_000_001,
          },
        ];
        fs.writeFileSync(jsonFilePath, JSON.stringify(dirtyRecords, null, 2), 'utf8');

        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
          startHttp: true,
        });
        const reloadedRes = await jimuRestarted.server!.getFastify().inject({
          method: 'GET',
          url: '/api/checklist/items',
        });
        assert.equal(reloadedRes.statusCode, 200);
        const reloadedItems = reloadedRes.json<ChecklistListResponse>().items;
        assert.equal(reloadedItems.length, 2);
        for (const reloadedRecord of reloadedItems) {
          assert.equal(reloadedRecord.parentId, null);
        }
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '7. 块内图片上传与受保护读取（SEC-01 鉴权 + 魔数/MIME 校验 + SEC-03 防目录穿越与软链接逃逸）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createSymlinkTestTempDir('jimu-s6-chk-uploads-');
      const dataRoot = path.join(tmpDir, 'data-root');
      const outsideSecretPath = path.join(tmpDir, 'outside-secret.png');
      fs.writeFileSync(outsideSecretPath, Buffer.from(SAMPLE_PNG_BASE64, 'base64'));

      const bossToken = 'jimu-checklist-upload-token-2026';
      const jimuApp = await mainMod.createApp({
        dataDir: dataRoot,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
        startHttp: true,
      });

      try {
        const fastifyApp = jimuApp.server!.getFastify();
        const remoteIp = '203.0.113.55';
        const authHeaders = { authorization: `Bearer ${bossToken}` };
        const expectedPngBuffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

        //M 7a. 远端未鉴权上传返回 401。
        const unauthUploadRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/uploads',
          remoteAddress: remoteIp,
          payload: {
            filename: 'demo.png',
            mimeType: 'image/png',
            dataBase64: SAMPLE_PNG_BASE64,
          },
        });
        assert.equal(unauthUploadRes.statusCode, 401);

        //M 7b. 合法 PNG（带 data:image/png;base64, 前缀）经鉴权上传返回 201。
        const uploadRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/uploads',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            filename: 'screenshot.png',
            mimeType: 'image/png',
            dataBase64: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
          },
        });
        assert.equal(uploadRes.statusCode, 201);
        const uploadedBody = uploadRes.json<ChecklistUploadResponse>();
        assert.equal(uploadedBody.ok, true);
        assert.match(uploadedBody.filename, /^img_[0-9a-f]{24}\.png$/u);
        assert.equal(uploadedBody.mimeType, 'image/png');
        assert.equal(uploadedBody.size, expectedPngBuffer.length);
        assert.equal(uploadedBody.url, `../api/checklist/uploads/${uploadedBody.filename}`);
        assert.equal(uploadedBody.markdown, `![图片](../api/checklist/uploads/${uploadedBody.filename})`);

        //M 7c. 远端未鉴权读取已上传图片返回 401；带令牌读取返回相同字节与安全响应头。
        const unauthReadRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/checklist/uploads/${uploadedBody.filename}`,
          remoteAddress: remoteIp,
        });
        assert.equal(unauthReadRes.statusCode, 401);

        const authReadRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/checklist/uploads/${uploadedBody.filename}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(authReadRes.statusCode, 200);
        assert.equal(authReadRes.headers['content-type'], 'image/png');
        assert.equal(authReadRes.headers['x-content-type-options'], 'nosniff');
        assert.equal(authReadRes.headers['cache-control'], 'private, max-age=86400');
        assert.equal(Buffer.compare(authReadRes.rawPayload, expectedPngBuffer), 0);

        //M 7d. 非法 MIME 与魔数伪造均返回 400 INVALID_IMAGE。
        const badMimeRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/uploads',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            mimeType: 'image/svg+xml',
            dataBase64: Buffer.from('<svg></svg>', 'utf8').toString('base64'),
          },
        });
        assert.equal(badMimeRes.statusCode, 400);
        assert.equal(badMimeRes.json<ChecklistErrorResponse>().code, 'INVALID_IMAGE');

        const badMagicRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/uploads',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            mimeType: 'image/png',
            dataBase64: Buffer.from('not-a-real-png-binary', 'utf8').toString('base64'),
          },
        });
        assert.equal(badMagicRes.statusCode, 400);
        assert.equal(badMagicRes.json<ChecklistErrorResponse>().code, 'INVALID_IMAGE');

        //M 7e. 目录穿越文件名与非白名单文件名均返 400 invalid_upload_filename；不存在的合法文件名返 404。
        const traversalResA = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/uploads/..%2Fitems.json',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(traversalResA.statusCode, 400);
        assert.equal(traversalResA.json<ChecklistErrorResponse>().error, 'invalid_upload_filename');

        const traversalResB = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/uploads/%2e%2e%2fsecret.txt',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(traversalResB.statusCode, 400);
        assert.equal(traversalResB.json<ChecklistErrorResponse>().error, 'invalid_upload_filename');

        const badNameRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/uploads/evil.png',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(badNameRes.statusCode, 400);
        assert.equal(badNameRes.json<ChecklistErrorResponse>().error, 'invalid_upload_filename');

        const missingUploadRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/uploads/img_0123456789abcdef01234567.png',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(missingUploadRes.statusCode, 404);

        //M 7f. SEC-03：若允许建符号链接，验证 uploads 目录内合法命名软链指向目录外被 403 拦截。
        const symlinkUploadPath = path.join(dataRoot, 'checklist', 'uploads', 'img_abcdef0123456789abcdef01.png');
        const createdSymlink = testTmp.tryCreateFileSymlink(outsideSecretPath, symlinkUploadPath);
        if (createdSymlink) {
          const symlinkReadRes = await fastifyApp.inject({
            method: 'GET',
            url: '/api/checklist/uploads/img_abcdef0123456789abcdef01.png',
            remoteAddress: remoteIp,
            headers: authHeaders,
          });
          assert.equal(symlinkReadRes.statusCode, 403);
        }
      } finally {
        await jimuApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '8. 块作者身份回退对接真实鉴权用户（缺失时优先取 requestAuth.username，否则回退「用户」而非「老板」）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-author-');
      const bossToken = 'jimu-checklist-author-token';
      const jimuApp = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
        startHttp: true,
      });

      try {
        const httpServer = jimuApp.server!;
        const fastifyApp = httpServer.getFastify();

        //M 注入测试用会话令牌解析器，模拟已登录账号上下文（username: 'leon'）。
        httpServer.setSessionTokenResolver((rawToken) => {
          if (rawToken !== 'session-leon-token') return undefined;

          return {
            verified: true,
            isLocal: false,
            role: 'member',
            reason: 'session_verified',
            userId: 'usr_leon',
            username: 'leon',
            displayName: 'Leon',
          };
        });

        const createItemRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '作者回退测试项' },
        });
        assert.equal(createItemRes.statusCode, 201);
        const targetItemId = createItemRes.json<ChecklistItemResponse>().item.id;

        //M 8a. 无登录用户名且未传 author 时，回退为「用户」而非硬编码「老板」。
        const fallbackUserRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/checklist/items/${targetItemId}/blocks`,
          payload: { content: '无作者缺省人类块' },
        });
        assert.equal(fallbackUserRes.statusCode, 201);
        const fallbackBlock = fallbackUserRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(fallbackBlock.author, '用户');
        assert.notEqual(fallbackBlock.author, '老板');
        assert.equal(fallbackBlock.authorRole, 'human');

        //M 8b. 携带账号会话令牌且未传 author 时，自动使用 requestAuth.username（leon）。
        const sessionUserRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/checklist/items/${targetItemId}/blocks`,
          remoteAddress: '203.0.113.66',
          headers: { authorization: 'Bearer session-leon-token' },
          payload: { content: '会话鉴权用户默认作者块', author: '   ' },
        });
        assert.equal(sessionUserRes.statusCode, 201);
        const sessionBlock = sessionUserRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(sessionBlock.author, 'leon');
        assert.equal(sessionBlock.authorRole, 'human');

        //M 8c. 前端显式传入 author 时，优先保留显式作者名。
        const explicitAuthorRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/checklist/items/${targetItemId}/blocks`,
          remoteAddress: '203.0.113.66',
          headers: { authorization: 'Bearer session-leon-token' },
          payload: { content: '显式作者块', author: 'Leon' },
        });
        assert.equal(explicitAuthorRes.statusCode, 201);
        assert.equal(explicitAuthorRes.json<ChecklistBlockMutationResponse>().block.author, 'Leon');

        //M 8d. AI 角色缺省 author 仍回退为「AI」（不受会话用户名覆盖）。
        const aiFallbackRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/checklist/items/${targetItemId}/blocks`,
          remoteAddress: '203.0.113.66',
          headers: { authorization: 'Bearer session-leon-token' },
          payload: { content: 'AI 缺省作者块', authorRole: 'ai' },
        });
        assert.equal(aiFallbackRes.statusCode, 201);
        const aiBlock = aiFallbackRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(aiBlock.author, 'AI');
        assert.equal(aiBlock.authorRole, 'ai');
      } finally {
        await jimuApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '9. 显式 sortOrder 固有升序排序、勾选不沉底、非法 sortOrder 400 与旧 chk_* 兼容持久化',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-sort-');
      const checklistDir = path.join(tmpDir, 'checklist');
      fs.mkdirSync(checklistDir, { recursive: true });

      //M 9a. 预置磁盘旧 chk_* 记录（含一条带 sortOrder 与一条不带 sortOrder），验证 100% 向后兼容读写。
      const preseededRecords = [
        {
          id: 'chk_legacy_plain01',
          title: '旧版无权重项',
          content: '历史内容',
          tags: ['旧版'],
          done: true,
          blocks: [],
          createdAt: 1_700_000_000_010,
          updatedAt: 1_700_000_000_099,
        },
        {
          id: 'chk_legacy_order02',
          sortOrder: 20,
          title: '旧版权重20项',
          content: '',
          tags: [],
          done: false,
          blocks: [],
          createdAt: 1_700_000_000_020,
          updatedAt: 1_700_000_000_020,
        },
      ];
      fs.writeFileSync(path.join(checklistDir, 'items.json'), JSON.stringify(preseededRecords, null, 2), 'utf8');

      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
        startHttp: true,
      });
      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();

        //M 9b. 新建两条 20 位数字 ID 项：一项显式 sortOrder=10（已完成），一项无 sortOrder（未完成）。
        const createOrder10Res = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '权重10已完成', sortOrder: 10, done: true },
        });
        assert.equal(createOrder10Res.statusCode, 201);
        const itemOrder10 = createOrder10Res.json<ChecklistItemResponse>().item;
        assert.match(itemOrder10.id, /^\d{20}$/u);
        assert.equal(itemOrder10.sortOrder, 10);

        const createNoOrderRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '新建无权重项', done: false },
        });
        assert.equal(createNoOrderRes.statusCode, 201);
        const itemNoOrder = createNoOrderRes.json<ChecklistItemResponse>().item;
        assert.match(itemNoOrder.id, /^\d{20}$/u);
        assert.equal(itemNoOrder.sortOrder, undefined);

        //M 9c. 校验固有升序规则：有 sortOrder 在前（10 < 20），无 sortOrder 按 createdAt 升序（旧项在前、新项在后）。
        const listInitialRes = await fastifyFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        assert.equal(listInitialRes.statusCode, 200);
        const orderedIds = listInitialRes.json<ChecklistListResponse>().items.map((record) => record.id);
        assert.deepEqual(orderedIds, [
          itemOrder10.id,
          'chk_legacy_order02',
          'chk_legacy_plain01',
          itemNoOrder.id,
        ]);

        //M 9d. PATCH 修改无权重项的 sortOrder=5，排至最前；勾选旧项 done 不影响排序位置。
        const patchSortRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemNoOrder.id}`,
          payload: { sortOrder: 5, done: true },
        });
        assert.equal(patchSortRes.statusCode, 200);
        assert.equal(patchSortRes.json<ChecklistItemResponse>().item.sortOrder, 5);

        const listAfterResort = await fastifyFirst.inject({ method: 'GET', url: '/api/checklist/items' });
        const reorderedIds = listAfterResort.json<ChecklistListResponse>().items.map((record) => record.id);
        assert.deepEqual(reorderedIds, [
          itemNoOrder.id,
          itemOrder10.id,
          'chk_legacy_order02',
          'chk_legacy_plain01',
        ]);

        //M 9e. 非法 sortOrder（字符串、null）返回 400 INVALID_SORT_ORDER。
        const badPostSort = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '非法排序项', sortOrder: '10' },
        });
        assert.equal(badPostSort.statusCode, 400);
        assert.equal(badPostSort.json<ChecklistErrorResponse>().code, 'INVALID_SORT_ORDER');

        const badPatchSort = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${itemOrder10.id}`,
          payload: { sortOrder: null },
        });
        assert.equal(badPatchSort.statusCode, 400);
        assert.equal(badPatchSort.json<ChecklistErrorResponse>().code, 'INVALID_SORT_ORDER');

        //M 9f. 重启后验证 sortOrder 与新旧 ID 顺序完全持久化。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
          startHttp: true,
        });
        const reloadedRes = await jimuRestarted.server!.getFastify().inject({
          method: 'GET',
          url: '/api/checklist/items',
        });
        assert.equal(reloadedRes.statusCode, 200);
        const reloadedItems = reloadedRes.json<ChecklistListResponse>().items;
        assert.deepEqual(
          reloadedItems.map((record) => record.id),
          [itemNoOrder.id, itemOrder10.id, 'chk_legacy_order02', 'chk_legacy_plain01'],
        );
        assert.equal(reloadedItems[0]?.sortOrder, 5);
        assert.equal(reloadedItems[3]?.sortOrder, undefined);
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '10. 多类型块引擎（flow/mindmap/custom:* + 结构化 data）：增改查、磁盘重载持久化、内存隔离与 400 校验',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-multiblock-');
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();

        //M 10a. 创建包含初始 markdown 块与 custom:gantt 块的清单项。
        const createItemRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: {
            title: '多类型画布文档',
            blocks: [
              { type: 'markdown', content: '# 架构概览', author: '老板', authorRole: 'human' },
              {
                type: 'custom:gantt',
                content: '',
                data: { lanes: [{ id: 'l1', title: 'v0.8.011' }], scale: 'day' },
                author: '韩信',
                authorRole: 'ai',
              },
            ],
          },
        });
        assert.equal(createItemRes.statusCode, 201);
        const createdItem = createItemRes.json<ChecklistItemResponse>().item;
        assert.equal(createdItem.blocks.length, 2);
        assert.equal(createdItem.blocks[0]?.type, 'markdown');
        assert.equal(createdItem.blocks[1]?.type, 'custom:gantt');
        assert.deepEqual(createdItem.blocks[1]?.data, { lanes: [{ id: 'l1', title: 'v0.8.011' }], scale: 'day' });
        assert.equal(createdItem.content, '# 架构概览');

        //M 10b. 追加 flow 流程图块与 mindmap 思维导图块。
        const flowData = {
          nodes: [
            { id: 'n1', label: '需求输入', x: 10, y: 20 },
            { id: 'n2', label: '编码验收', x: 240, y: 20 },
          ],
          edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
          height: 360,
        };
        const addFlowRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          payload: {
            type: 'flow',
            content: '',
            data: flowData,
            author: '韩信',
            authorRole: 'ai',
          },
        });
        assert.equal(addFlowRes.statusCode, 201);
        const flowBlock = addFlowRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(flowBlock.type, 'flow');
        assert.deepEqual(flowBlock.data, flowData);

        const mindmapData = {
          root: { id: 'root', text: 'JimuBots v0.8.011', children: [{ id: 'c1', text: '20位ID' }] },
          height: 420,
        };
        const addMindmapRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          payload: {
            type: 'mindmap',
            content: '',
            data: mindmapData,
            author: '老板',
            authorRole: 'human',
          },
        });
        assert.equal(addMindmapRes.statusCode, 201);
        const mindmapPayload = addMindmapRes.json<ChecklistBlockMutationResponse>();
        assert.equal(mindmapPayload.block.type, 'mindmap');
        assert.deepEqual(mindmapPayload.block.data, mindmapData);
        assert.equal(mindmapPayload.item.content, '# 架构概览');

        //M 10c. PATCH 更新 flow 块的结构化 data 与自定义 type。
        const updatedFlowData = {
          nodes: [{ id: 'n1', label: '需求确认', x: 30, y: 40 }],
          edges: [],
          height: 480,
        };
        const patchFlowRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${flowBlock.id}`,
          payload: {
            type: 'flow',
            data: updatedFlowData,
          },
        });
        assert.equal(patchFlowRes.statusCode, 200);
        const patchedFlowBlock = patchFlowRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(patchedFlowBlock.type, 'flow');
        assert.deepEqual(patchedFlowBlock.data, updatedFlowData);

        //M 10d. 校验非法 type 返回 400 INVALID_BLOCK_TYPE，非法 data（数组/标量/超 1MB）返回 400 INVALID_BLOCK_DATA。
        const badTypeSpaceRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          payload: { type: 'bad type!', content: '' },
        });
        assert.equal(badTypeSpaceRes.statusCode, 400);
        assert.equal(badTypeSpaceRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TYPE');

        const badTypeEmptyRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${flowBlock.id}`,
          payload: { type: '' },
        });
        assert.equal(badTypeEmptyRes.statusCode, 400);
        assert.equal(badTypeEmptyRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TYPE');

        const badDataArrayRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          payload: { type: 'flow', data: [1, 2, 3] },
        });
        assert.equal(badDataArrayRes.statusCode, 400);
        assert.equal(badDataArrayRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_DATA');

        const badDataStringRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${flowBlock.id}`,
          payload: { data: 'not-an-object' },
        });
        assert.equal(badDataStringRes.statusCode, 400);
        assert.equal(badDataStringRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_DATA');

        const oversizedDataRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          payload: {
            type: 'flow',
            data: { blob: 'x'.repeat(1024 * 1024 + 32) },
          },
        });
        assert.equal(oversizedDataRes.statusCode, 400);
        assert.equal(oversizedDataRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_DATA');

        //M 10e. 校验服务返回对象的 data 深拷贝隔离，外部修改不污染内存状态。
        const listedBeforeMutate = jimuFirst.ctx.checklist.listItems();
        const firstListedFlow = listedBeforeMutate[0]?.blocks.find((blockRecord) => blockRecord.id === flowBlock.id);
        assert.notEqual(firstListedFlow?.data, undefined);
        (firstListedFlow!.data as { height: number }).height = 9999;
        const listedAfterMutate = jimuFirst.ctx.checklist.listItems();
        const freshListedFlow = listedAfterMutate[0]?.blocks.find((blockRecord) => blockRecord.id === flowBlock.id);
        assert.equal((freshListedFlow?.data as { height: number }).height, 480);

        //M 10f. 关闭并重启新实例，校验 flow / mindmap / custom:gantt 块完整从 items.json 持久化恢复。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
          startHttp: true,
        });
        const reloadedRes = await jimuRestarted.server!.getFastify().inject({
          method: 'GET',
          url: '/api/checklist/items',
        });
        assert.equal(reloadedRes.statusCode, 200);
        const reloadedItem = reloadedRes.json<ChecklistListResponse>().items[0];
        assert.notEqual(reloadedItem, undefined);
        assert.equal(reloadedItem.blocks.length, 4);
        assert.equal(reloadedItem.blocks[0]?.type, 'markdown');
        assert.equal(reloadedItem.blocks[1]?.type, 'custom:gantt');
        assert.equal(reloadedItem.blocks[2]?.type, 'flow');
        assert.deepEqual(reloadedItem.blocks[2]?.data, updatedFlowData);
        assert.equal(reloadedItem.blocks[3]?.type, 'mindmap');
        assert.deepEqual(reloadedItem.blocks[3]?.data, mindmapData);
        assert.equal(reloadedItem.content, '# 架构概览');
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '11. v0.8.013 精确 20 位毫秒数字 ID + 一信息多视角块（views 创建/增量合并/删视角/双向同步/重启持久化/400 校验）',
    { timeout: 30_000 },
    async () => {
      assert.match(pluginsIndex.getPlugin('checklist')?.version ?? '', /^0\.8\.\d+$/u);
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-views-');
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();

        //M 11a. 创建带多视角初始块的清单项，核验 20 位毫秒数字 ID（17 位 UTC 毫秒前缀 + 3 位随机数）与初始 views 同步。
        const initialArchView = {
          layers: [{ id: 'layer-1', title: '接入层', nodes: ['Fastify', 'Auth'] }],
        };
        const createMultiViewRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: {
            title: '一信息多视角验收项',
            blocks: [
              {
                type: 'arch',
                views: {
                  markdown: '# 架构设计初稿',
                  arch: initialArchView,
                },
                author: '韩信',
                authorRole: 'ai',
              },
              {
                type: 'markdown',
                content: '普通无 views 兼容块',
                author: '老板',
                authorRole: 'human',
              },
            ],
          },
        });
        assert.equal(createMultiViewRes.statusCode, 201);
        const multiViewItem = createMultiViewRes.json<ChecklistItemResponse>().item;
        assert.match(multiViewItem.id, /^\d{20}$/u);
        assert.equal(multiViewItem.id.slice(0, 17), formatExpectedUtc17Prefix(multiViewItem.createdAt));
        assert.equal(multiViewItem.blocks.length, 2);

        const primaryBlock = multiViewItem.blocks[0];
        assert.notEqual(primaryBlock, undefined);
        assert.equal(primaryBlock?.type, 'arch');
        assert.equal(primaryBlock?.content, '# 架构设计初稿');
        assert.deepEqual(primaryBlock?.views, {
          markdown: '# 架构设计初稿',
          arch: initialArchView,
        });
        assert.equal(multiViewItem.content.includes('# 架构设计初稿'), true);
        assert.equal(multiViewItem.blocks[1]?.views, undefined);

        //M 11b. 连续快速创建第二条项，核验 20 位毫秒 ID 严格单调递增且唯一。
        const secondItemRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          payload: { title: '单调 ID 校验项' },
        });
        assert.equal(secondItemRes.statusCode, 201);
        const secondItem = secondItemRes.json<ChecklistItemResponse>().item;
        assert.match(secondItem.id, /^\d{20}$/u);
        assert.equal(secondItem.id.slice(0, 17), formatExpectedUtc17Prefix(secondItem.createdAt));
        assert.equal(secondItem.id > multiViewItem.id, true);

        //M 11c. 增量追加 flow 与 mindmap 新视角，既有 markdown 与 arch 视角须完整保留。
        const addedFlowView = {
          nodes: [{ id: 'n1', label: '接收请求' }],
          edges: [],
        };
        const addedMindmapView = {
          root: { id: 'root', text: '多视角同块', children: [{ id: 'c1', text: '零丢失' }] },
        };
        const appendViewsRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: {
            views: {
              flow: addedFlowView,
              mindmap: addedMindmapView,
            },
          },
        });
        assert.equal(appendViewsRes.statusCode, 200);
        const appendedBlock = appendViewsRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(appendedBlock.type, 'arch');
        assert.deepEqual(appendedBlock.views, {
          markdown: '# 架构设计初稿',
          arch: initialArchView,
          flow: addedFlowView,
          mindmap: addedMindmapView,
        });

        //M 11d. 切换默认优先展示引擎 type 为 flow，并保持全部 views 不丢。
        const switchTypeRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { type: 'flow' },
        });
        assert.equal(switchTypeRes.statusCode, 200);
        const switchedBlock = switchTypeRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(switchedBlock.type, 'flow');
        assert.deepEqual(switchedBlock.views, appendedBlock.views);

        //M 11e. 双向同步校验：更新 content 同步刷新 views.markdown；再更新 views.markdown（不传 content）同步刷新 content。
        const syncFromContentRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { content: '# 正文已更新 v2' },
        });
        assert.equal(syncFromContentRes.statusCode, 200);
        const syncedFromContentPayload = syncFromContentRes.json<ChecklistBlockMutationResponse>();
        assert.equal(syncedFromContentPayload.block.content, '# 正文已更新 v2');
        assert.equal(syncedFromContentPayload.block.views?.markdown, '# 正文已更新 v2');
        assert.deepEqual(syncedFromContentPayload.block.views?.flow, addedFlowView);
        assert.equal(syncedFromContentPayload.item.content.includes('# 正文已更新 v2'), true);

        const syncFromViewRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { views: { markdown: '# 视角驱动更新 v3' } },
        });
        assert.equal(syncFromViewRes.statusCode, 200);
        const syncedFromViewPayload = syncFromViewRes.json<ChecklistBlockMutationResponse>();
        assert.equal(syncedFromViewPayload.block.content, '# 视角驱动更新 v3');
        assert.equal(syncedFromViewPayload.block.views?.markdown, '# 视角驱动更新 v3');
        assert.deepEqual(syncedFromViewPayload.block.views?.mindmap, addedMindmapView);
        assert.equal(syncedFromViewPayload.item.content.includes('# 视角驱动更新 v3'), true);

        //M 11f. 传 null 删除单视角（arch），其他视角完好保留。
        const removeArchRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { views: { arch: null } },
        });
        assert.equal(removeArchRes.statusCode, 200);
        const afterRemoveArchBlock = removeArchRes.json<ChecklistBlockMutationResponse>().block;
        assert.deepEqual(afterRemoveArchBlock.views, {
          markdown: '# 视角驱动更新 v3',
          flow: addedFlowView,
          mindmap: addedMindmapView,
        });

        //M 11g. 通过 POST /blocks 新增多视角块，随后传 null 清空全部视角并验证 views 自动省略。
        const postViewsBlockRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${multiViewItem.id}/blocks`,
          payload: {
            type: 'todo',
            views: {
              todo: { items: [{ text: '写单测', done: true }] },
              table: { columns: ['项'], rows: [['OK']] },
              ignored: null,
            },
          },
        });
        assert.equal(postViewsBlockRes.statusCode, 201);
        const postedViewsBlock = postViewsBlockRes.json<ChecklistBlockMutationResponse>().block;
        assert.deepEqual(postedViewsBlock.views, {
          todo: { items: [{ text: '写单测', done: true }] },
          table: { columns: ['项'], rows: [['OK']] },
        });

        const clearAllViewsRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${postedViewsBlock.id}`,
          payload: { views: { todo: null, table: null } },
        });
        assert.equal(clearAllViewsRes.statusCode, 200);
        assert.equal(clearAllViewsRes.json<ChecklistBlockMutationResponse>().block.views, undefined);

        //M 11h. 校验非法 views 返回 400 INVALID_BLOCK_VIEWS（数组/标量/非法键/非法值/超 2MB）。
        const badViewsArrayRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${multiViewItem.id}/blocks`,
          payload: { views: ['not-an-object'] },
        });
        assert.equal(badViewsArrayRes.statusCode, 400);
        assert.equal(badViewsArrayRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_VIEWS');

        const badViewsKeyRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { views: { 'bad key!': 'text' } },
        });
        assert.equal(badViewsKeyRes.statusCode, 400);
        assert.equal(badViewsKeyRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_VIEWS');

        const badViewsValueRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { views: { flow: 12345 } },
        });
        assert.equal(badViewsValueRes.statusCode, 400);
        assert.equal(badViewsValueRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_VIEWS');

        const badViewsArrayValRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${multiViewItem.id}/blocks/${primaryBlock.id}`,
          payload: { views: { flow: [1, 2] } },
        });
        assert.equal(badViewsArrayValRes.statusCode, 400);
        assert.equal(badViewsArrayValRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_VIEWS');

        const oversizedViewsRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${multiViewItem.id}/blocks`,
          payload: {
            views: {
              markdown: 'v'.repeat(2 * 1024 * 1024 + 64),
            },
          },
        });
        assert.equal(oversizedViewsRes.statusCode, 400);
        assert.equal(oversizedViewsRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_VIEWS');

        //M 11i. 校验服务返回对象的 views 深拷贝隔离（structuredClone），外部修改不污染内存状态。
        const listedBeforeMutate = jimuFirst.ctx.checklist.listItems();
        const targetBeforeMutate = listedBeforeMutate.find((record) => record.id === multiViewItem.id);
        const flowViewBefore = targetBeforeMutate?.blocks[0]?.views?.flow as { nodes: { label: string }[] };
        assert.notEqual(flowViewBefore, undefined);
        flowViewBefore.nodes[0].label = '外部恶意篡改';
        const listedAfterMutate = jimuFirst.ctx.checklist.listItems();
        const targetAfterMutate = listedAfterMutate.find((record) => record.id === multiViewItem.id);
        const flowViewAfter = targetAfterMutate?.blocks[0]?.views?.flow as { nodes: { label: string }[] };
        assert.equal(flowViewAfter.nodes[0]?.label, '接收请求');

        //M 11j. 关闭并重启新实例，确认多视角块与无 views 历史块均完整从 items.json 持久化恢复。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ plugins: ['checklist'] }),
          startHttp: true,
        });
        const reloadedRes = await jimuRestarted.server!.getFastify().inject({
          method: 'GET',
          url: '/api/checklist/items',
        });
        assert.equal(reloadedRes.statusCode, 200);
        const reloadedItems = reloadedRes.json<ChecklistListResponse>().items;
        const reloadedMulti = reloadedItems.find((record) => record.id === multiViewItem.id);
        assert.notEqual(reloadedMulti, undefined);
        assert.equal(reloadedMulti?.blocks.length, 3);
        assert.equal(reloadedMulti?.blocks[0]?.type, 'flow');
        assert.equal(reloadedMulti?.blocks[0]?.content, '# 视角驱动更新 v3');
        assert.deepEqual(reloadedMulti?.blocks[0]?.views, {
          markdown: '# 视角驱动更新 v3',
          flow: addedFlowView,
          mindmap: addedMindmapView,
        });
        assert.equal(reloadedMulti?.blocks[1]?.views, undefined);
        assert.equal(reloadedMulti?.blocks[2]?.views, undefined);
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '12. v0.8.014 块级标题（title 创建/修改/清空/重启持久化/400 校验）与轻量变更探针 GET /api/checklist/meta',
    { timeout: 30_000 },
    async () => {
      assert.match(pluginsIndex.getPlugin('checklist')?.version ?? '', /^0\.8\.\d+$/u);
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-v0814-');
      const bossToken = 'jimu-checklist-v0814-token-2026';
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();
        const remoteIp = '203.0.113.99';
        const authHeaders = { authorization: `Bearer ${bossToken}` };

        //M 12a. GET /api/checklist/meta SEC-01 鉴权：远端未鉴权返回 401，带令牌返回初始 count=0, 单调正整数 revision。
        const unauthMetaRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
        });
        assert.equal(unauthMetaRes.statusCode, 401);

        const initialMetaRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(initialMetaRes.statusCode, 200);
        const initialMeta = initialMetaRes.json<ChecklistMetaResponse>();
        assert.equal(initialMeta.ok, true);
        assert.equal(initialMeta.count, 0);
        assert.equal(Number.isSafeInteger(initialMeta.revision) && initialMeta.revision >= 1, true);
        assert.equal(typeof initialMeta.updatedAt, 'number');
        assert.equal(initialMeta.updatedAt > 0, true);

        //M 12b. 新建清单项携带块级 title（含首尾空白修剪与纯空白省略），并核验 revision 递增。
        const createItemRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            title: '块级标题与元数据探针验收项',
            blocks: [
              {
                title: '  第一块架构标题  ',
                content: '首块正文内容',
                author: '韩信',
                authorRole: 'ai',
              },
              {
                title: '   ',
                content: '纯空白标题应被省略',
                author: '老板',
                authorRole: 'human',
              },
            ],
          },
        });
        assert.equal(createItemRes.statusCode, 201);
        const createdItem = createItemRes.json<ChecklistItemResponse>().item;
        assert.equal(createdItem.blocks.length, 2);
        const firstBlock = createdItem.blocks[0];
        const secondBlock = createdItem.blocks[1];
        assert.notEqual(firstBlock, undefined);
        assert.notEqual(secondBlock, undefined);
        assert.equal(firstBlock.title, '第一块架构标题');
        assert.equal(secondBlock.title, undefined);
        assert.equal(Object.hasOwn(secondBlock, 'title'), false);

        const metaAfterCreateItem = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterCreateItem.count, 1);
        assert.equal(metaAfterCreateItem.revision, initialMeta.revision + 1);

        //M 12c. POST /blocks 新增带 160 字符边界标题的块，revision 严格递增。
        const maxLenTitle = '标'.repeat(160);
        const addTitledBlockRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            title: `  ${maxLenTitle}  `,
            content: '边界 160 字符标题正文',
            author: '老板',
            authorRole: 'human',
          },
        });
        assert.equal(addTitledBlockRes.statusCode, 201);
        const addedBlock = addTitledBlockRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(addedBlock.title, maxLenTitle);

        const metaAfterAddBlock = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterAddBlock.revision, metaAfterCreateItem.revision + 1);

        //M 12d. PATCH 仅更新正文时原块 title 保持不丢；修改 title 更新生效；传空串清空并省略 title 属性。
        const patchContentOnlyRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${addedBlock.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { content: '仅改正文不传 title' },
        });
        assert.equal(patchContentOnlyRes.statusCode, 200);
        assert.equal(patchContentOnlyRes.json<ChecklistBlockMutationResponse>().block.title, maxLenTitle);

        const metaAfterPatchContent = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterPatchContent.revision, metaAfterAddBlock.revision + 1);

        const patchRenameTitleRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${addedBlock.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: '  更新后的块级标题  ' },
        });
        assert.equal(patchRenameTitleRes.statusCode, 200);
        assert.equal(patchRenameTitleRes.json<ChecklistBlockMutationResponse>().block.title, '更新后的块级标题');

        const clearTitleRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${addedBlock.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: '' },
        });
        assert.equal(clearTitleRes.statusCode, 200);
        const clearedBlock = clearTitleRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(clearedBlock.title, undefined);
        assert.equal(Object.hasOwn(clearedBlock, 'title'), false);

        const metaAfterClearTitle = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterClearTitle.revision, metaAfterPatchContent.revision + 2);

        //M 12e. 非法块 title（超 160 字符或非字符串类型）返回 400 INVALID_BLOCK_TITLE，且不递增 revision。
        const overLenTitle = '超'.repeat(161);
        const badCreateItemBlockTitleRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            title: '包含超长块标题的项',
            blocks: [{ title: overLenTitle, content: 'x' }],
          },
        });
        assert.equal(badCreateItemBlockTitleRes.statusCode, 400);
        assert.equal(badCreateItemBlockTitleRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TITLE');

        const badPostBlockOverLenRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: overLenTitle, content: 'x' },
        });
        assert.equal(badPostBlockOverLenRes.statusCode, 400);
        assert.equal(badPostBlockOverLenRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TITLE');

        const badPostBlockTypeRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${createdItem.id}/blocks`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: 12345, content: 'x' },
        });
        assert.equal(badPostBlockTypeRes.statusCode, 400);
        assert.equal(badPostBlockTypeRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TITLE');

        const badPatchBlockNullRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${firstBlock.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: null },
        });
        assert.equal(badPatchBlockNullRes.statusCode, 400);
        assert.equal(badPatchBlockNullRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TITLE');

        const badPatchBlockOverLenRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}/blocks/${firstBlock.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: overLenTitle },
        });
        assert.equal(badPatchBlockOverLenRes.statusCode, 400);
        assert.equal(badPatchBlockOverLenRes.json<ChecklistErrorResponse>().code, 'INVALID_BLOCK_TITLE');

        const metaAfterInvalidRequests = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterInvalidRequests.revision, metaAfterClearTitle.revision);

        //M 12f. 验证改条目、删块、新建/删条目均严格递增 revision 并更新 count。
        const patchItemRes = await fastifyFirst.inject({
          method: 'PATCH',
          url: `/api/checklist/items/${createdItem.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { done: true },
        });
        assert.equal(patchItemRes.statusCode, 200);
        const metaAfterPatchItem = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterPatchItem.revision, metaAfterInvalidRequests.revision + 1);

        const deleteSecondBlockRes = await fastifyFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${createdItem.id}/blocks/${secondBlock.id}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(deleteSecondBlockRes.statusCode, 200);
        const metaAfterDeleteBlock = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterDeleteBlock.revision, metaAfterPatchItem.revision + 1);

        const tempItemRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { title: '待删临时项' },
        });
        assert.equal(tempItemRes.statusCode, 201);
        const tempItemId = tempItemRes.json<ChecklistItemResponse>().item.id;
        const metaAfterCreateTemp = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterCreateTemp.count, 2);
        assert.equal(metaAfterCreateTemp.revision, metaAfterDeleteBlock.revision + 1);

        const deleteTempRes = await fastifyFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${tempItemId}`,
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(deleteTempRes.statusCode, 200);
        const metaAfterDeleteTemp = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: authHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterDeleteTemp.count, 1);
        assert.equal(metaAfterDeleteTemp.revision, metaAfterCreateTemp.revision + 1);

        //M 12g. 核验磁盘 items.json 干净持久化（有标题块存 title，清空块无 title 键），重启后恢复一致。
        const diskJsonPath = path.join(tmpDir, 'checklist', 'items.json');
        const diskRawItems = JSON.parse(fs.readFileSync(diskJsonPath, 'utf8')) as {
          readonly updatedAt: number;
          readonly blocks: Record<string, unknown>[];
        }[];
        assert.equal(diskRawItems.length, 1);
        assert.equal(diskRawItems[0].blocks[0].title, '第一块架构标题');
        assert.equal(Object.hasOwn(diskRawItems[0].blocks[1], 'title'), false);
        const persistedMaxUpdatedAt = diskRawItems[0].updatedAt;

        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
          startHttp: true,
        });
        const fastifyRestarted = jimuRestarted.server!.getFastify();

        const reloadedItemsRes = await fastifyRestarted.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(reloadedItemsRes.statusCode, 200);
        const reloadedItem = reloadedItemsRes.json<ChecklistListResponse>().items[0];
        assert.notEqual(reloadedItem, undefined);
        assert.equal(reloadedItem.blocks.length, 2);
        assert.equal(reloadedItem.blocks[0].title, '第一块架构标题');
        assert.equal(reloadedItem.blocks[1].title, undefined);
        assert.equal(Object.hasOwn(reloadedItem.blocks[1], 'title'), false);

        const reloadedMetaRes = await fastifyRestarted.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(reloadedMetaRes.statusCode, 200);
        const reloadedMeta = reloadedMetaRes.json<ChecklistMetaResponse>();
        assert.equal(reloadedMeta.ok, true);
        assert.equal(reloadedMeta.count, 1);
        assert.equal(reloadedMeta.revision > metaAfterDeleteTemp.revision, true);
        assert.equal(reloadedMeta.updatedAt, persistedMaxUpdatedAt);
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '13. v0.8.016 多 AI 原子占坑租约锁：鉴权 401、人工硬锁 403、互斥 409、续租、释放切 review、短租约过期接管与重启持久化',
    { timeout: 30_000 },
    async () => {
      assert.match(pluginsIndex.getPlugin('checklist')?.version ?? '', /^0\.8\.\d+$/u);
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-v0816-claim-');
      const bossToken = 'jimu-checklist-v0816-claim-token';
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();
        const remoteIp = '203.0.113.116';
        const authHeaders = { authorization: `Bearer ${bossToken}` };

        //M 13a. 创建测试任务：人工硬锁任务（#only.human / #仅人工）与多 AI 就绪任务（#status.ready）。
        const humanLockedRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            title: '仅人工决策任务',
            tags: ['#only.human', '#status.ready'],
          },
        });
        assert.equal(humanLockedRes.statusCode, 201);
        const humanLockedItem = humanLockedRes.json<ChecklistItemResponse>().item;

        const cnHumanLockedRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            title: '中文标签人工硬锁任务',
            tags: ['#仅人工', '#status.ready'],
          },
        });
        assert.equal(cnHumanLockedRes.statusCode, 201);
        const cnHumanLockedItem = cnHumanLockedRes.json<ChecklistItemResponse>().item;

        const readyTaskRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: {
            title: '多 AI 协同开发任务',
            tags: ['#status.ready', '#ai.any', '#backend'],
          },
        });
        assert.equal(readyTaskRes.statusCode, 201);
        const readyTask = readyTaskRes.json<ChecklistItemResponse>().item;

        //M 13b. SEC-01 鉴权：远端未携带令牌调用 claim / release 必须返回 401。
        const unauthClaimRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          payload: { agent: 'claude' },
        });
        assert.equal(unauthClaimRes.statusCode, 401);

        const unauthReleaseRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/release`,
          remoteAddress: remoteIp,
          payload: { agent: 'claude' },
        });
        assert.equal(unauthReleaseRes.statusCode, 401);

        //M 13c. 人工硬锁守卫：#only.human 与 #仅人工 均拦截返回 403 HUMAN_ONLY_LOCKED。
        const blockedHumanRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${humanLockedItem.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'claude' },
        });
        assert.equal(blockedHumanRes.statusCode, 403);
        assert.equal(blockedHumanRes.json<ChecklistErrorResponse>().code, 'HUMAN_ONLY_LOCKED');

        const blockedCnHumanRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${cnHumanLockedItem.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'claude' },
        });
        assert.equal(blockedCnHumanRes.statusCode, 403);
        assert.equal(blockedCnHumanRes.json<ChecklistErrorResponse>().code, 'HUMAN_ONLY_LOCKED');

        //M 13d. 非法入参与不存在条目返回 400 / 404。
        const badAgentRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: '   ' },
        });
        assert.equal(badAgentRes.statusCode, 400);
        assert.equal(badAgentRes.json<ChecklistErrorResponse>().code, 'INVALID_CLAIM_AGENT');

        const badNoteRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'claude', note: 'x'.repeat(201) },
        });
        assert.equal(badNoteRes.statusCode, 400);
        assert.equal(badNoteRes.json<ChecklistErrorResponse>().code, 'INVALID_CLAIM_NOTE');

        const missingClaimRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items/99999999999999999999/claim',
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'claude' },
        });
        assert.equal(missingClaimRes.statusCode, 404);

        //M 13e. AI A 占坑成功，AI B 争抢返回 409 ITEM_ALREADY_CLAIMED 且携带当前锁主 claim.agent。
        const claimARes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-alpha', note: '开始实现后端接口', leaseMs: 120_000 },
        });
        assert.equal(claimARes.statusCode, 200);
        const claimedByA = claimARes.json<ChecklistItemResponse>().item;
        assert.notEqual(claimedByA.claim, undefined);
        assert.equal(claimedByA.claim?.agent, 'ai-alpha');
        assert.equal(claimedByA.claim?.note, '开始实现后端接口');
        const originalClaimedAt = claimedByA.claim?.claimedAt ?? 0;
        const originalLeaseUntil = claimedByA.claim?.leaseUntil ?? 0;
        assert.equal(originalLeaseUntil > originalClaimedAt, true);

        const competeBRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-beta', note: '尝试争抢' },
        });
        assert.equal(competeBRes.statusCode, 409);
        const competeBBody = competeBRes.json<ChecklistErrorResponse>();
        assert.equal(competeBBody.ok, false);
        assert.equal(competeBBody.code, 'ITEM_ALREADY_CLAIMED');
        assert.equal(competeBBody.claim?.agent, 'ai-alpha');

        //M 13f. AI A 重入续租成功：保留原 claimedAt，刷新 leaseUntil 与新 note。
        await new Promise((resolve) => {
          setTimeout(resolve, 15);
        });
        const renewARes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-alpha', note: '进入联调阶段', leaseMs: 300_000 },
        });
        assert.equal(renewARes.statusCode, 200);
        const renewedByA = renewARes.json<ChecklistItemResponse>().item;
        assert.equal(renewedByA.claim?.agent, 'ai-alpha');
        assert.equal(renewedByA.claim?.claimedAt, originalClaimedAt);
        assert.equal((renewedByA.claim?.leaseUntil ?? 0) > originalLeaseUntil, true);
        assert.equal(renewedByA.claim?.note, '进入联调阶段');

        //M 13g. AI B 无 force 释放被拒 409 CLAIM_OWNER_MISMATCH；AI A 释放并 markReview: true 切换标签。
        const unauthorizedReleaseRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/release`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-beta' },
        });
        assert.equal(unauthorizedReleaseRes.statusCode, 409);
        assert.equal(unauthorizedReleaseRes.json<ChecklistErrorResponse>().code, 'CLAIM_OWNER_MISMATCH');

        const releaseARes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/release`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-alpha', markReview: true },
        });
        assert.equal(releaseARes.statusCode, 200);
        const releasedByA = releaseARes.json<ChecklistItemResponse>().item;
        assert.equal(releasedByA.claim, undefined);
        assert.equal(Object.hasOwn(releasedByA, 'claim'), false);
        assert.equal(releasedByA.tags.includes('status.ready'), false);
        assert.equal(releasedByA.tags.includes('status.review'), true);
        assert.equal(releasedByA.tags.includes('ai.any'), true);
        assert.equal(releasedByA.tags.includes('backend'), true);

        //M 13h. 极短租约（leaseMs: 30）过期后自动失效，列表自动省略 claim，且允许新 AI 接管。
        const shortLeaseRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-short-lived', leaseMs: 30, note: '短租测试' },
        });
        assert.equal(shortLeaseRes.statusCode, 200);
        assert.equal(shortLeaseRes.json<ChecklistItemResponse>().item.claim?.agent, 'ai-short-lived');

        await new Promise((resolve) => {
          setTimeout(resolve, 60);
        });

        const listAfterExpireRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(listAfterExpireRes.statusCode, 200);
        const expiredTarget = listAfterExpireRes
          .json<ChecklistListResponse>()
          .items.find((record) => record.id === readyTask.id);
        assert.notEqual(expiredTarget, undefined);
        assert.equal(expiredTarget?.claim, undefined);
        assert.equal(Object.hasOwn(expiredTarget as object, 'claim'), false);

        const takeoverRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${readyTask.id}/claim`,
          remoteAddress: remoteIp,
          headers: authHeaders,
          payload: { agent: 'ai-gamma', leaseMs: 600_000, note: '过期接管并持久校验' },
        });
        assert.equal(takeoverRes.statusCode, 200);
        const takenOverItem = takeoverRes.json<ChecklistItemResponse>().item;
        assert.equal(takenOverItem.claim?.agent, 'ai-gamma');
        assert.equal(takenOverItem.claim?.note, '过期接管并持久校验');

        //M 13i. 重启持久化校验：未过期占坑锁重启后完整恢复。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['checklist'] }),
          startHttp: true,
        });
        const fastifyRestarted = jimuRestarted.server!.getFastify();
        const reloadedRes = await fastifyRestarted.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: authHeaders,
        });
        assert.equal(reloadedRes.statusCode, 200);
        const reloadedReadyTask = reloadedRes
          .json<ChecklistListResponse>()
          .items.find((record) => record.id === readyTask.id);
        assert.notEqual(reloadedReadyTask, undefined);
        assert.equal(reloadedReadyTask?.claim?.agent, 'ai-gamma');
        assert.equal(reloadedReadyTask?.claim?.note, '过期接管并持久校验');
        assert.equal(reloadedReadyTask?.tags.includes('status.review'), true);
        assert.equal(reloadedReadyTask?.tags.includes('status.ready'), false);
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '14. v0.8.017 独立 Worker Token 最小权限隔离 + 5 秒抢标与公平票选破冰 + 公开 Skill 页与块级审核唤醒',
    { timeout: 30_000 },
    async () => {
      assert.match(pluginsIndex.getPlugin('checklist')?.version ?? '', /^0\.8\.\d+$/u);
      const tmpDir = testTmp.createTestTempDir('jimu-s6-chk-v0817-auction-');
      const bossToken = 'jimu-checklist-v0817-boss-secret';
      const jimuFirst = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['db', 'auth', 'checklist'] }),
        startHttp: true,
      });

      let jimuRestarted: mainMod.JimuApp | undefined;
      try {
        const fastifyFirst = jimuFirst.server!.getFastify();
        const remoteIp = '203.0.113.117';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };

        //M 14a. 公开静态 AI Skill 说明页免鉴权 200 返回 Markdown 且零密钥泄露。
        const skillRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/checklist/skill.md',
          remoteAddress: remoteIp,
        });
        assert.equal(skillRes.statusCode, 200);
        assert.match(String(skillRes.headers['content-type']), /text\/markdown/u);
        assert.equal(skillRes.headers['cache-control'], 'no-cache');
        assert.equal(skillRes.body.includes('/api/checklist/meta'), true);
        assert.equal(skillRes.body.includes('/api/checklist/items/:id/bid'), true);
        assert.equal(skillRes.body.includes('/api/checklist/items/:id/vote'), true);
        assert.equal(skillRes.body.includes('/review'), true);
        assert.equal(skillRes.body.includes(bossToken), false);

        //M 14b. 令牌管理路由强制 boss_admin：未鉴权 401；签发 3 个 Worker 令牌仅明文返一次且磁盘零明文。
        const unauthListTokens = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
        });
        assert.equal(unauthListTokens.statusCode, 401);

        const issueCodexRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: {
            agentName: 'codex',
            model: 'gpt-5.3-codex',
            skills: ['#backend', 'security', 'backend'],
          },
        });
        assert.equal(issueCodexRes.statusCode, 201);
        const codexIssued = issueCodexRes.json<ChecklistTokenIssueResponse>();
        assert.equal(codexIssued.ok, true);
        assert.match(codexIssued.token, /^chk_tok_[0-9a-f]{32}$/u);
        assert.match(codexIssued.record.id, /^tok_[0-9a-f]{12}$/u);
        assert.equal(codexIssued.record.agentName, 'codex');
        assert.equal(codexIssued.record.model, 'gpt-5.3-codex');
        assert.deepEqual(codexIssued.record.skills, ['backend', 'security']);
        assert.equal(codexIssued.record.tokenPrefix, codexIssued.token.slice(0, 14));
        assert.equal(Object.hasOwn(codexIssued.record as object, 'tokenHash'), false);

        const issueGrokRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: { agentName: 'grok', model: 'grok-4', skills: ['frontend'] },
        });
        assert.equal(issueGrokRes.statusCode, 201);
        const grokIssued = issueGrokRes.json<ChecklistTokenIssueResponse>();

        const issueClaudeRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: { agentName: 'claude', model: 'claude-opus-4', skills: ['backend'] },
        });
        assert.equal(issueClaudeRes.statusCode, 201);
        const claudeIssued = issueClaudeRes.json<ChecklistTokenIssueResponse>();

        const issueTempRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: { agentName: 'temp-worker' },
        });
        assert.equal(issueTempRes.statusCode, 201);
        const tempIssued = issueTempRes.json<ChecklistTokenIssueResponse>();

        //M 校验 GET /api/checklist/tokens（boss_admin）不含 tokenHash 且返回有效令牌明文供老板永久复制，磁盘双存哈希与明文。
        const listTokensRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
          headers: bossHeaders,
        });
        assert.equal(listTokensRes.statusCode, 200);
        const listedTokens = listTokensRes.json<ChecklistTokenListResponse>();
        assert.equal(listedTokens.count, 4);
        for (const tokenDto of listedTokens.tokens) {
          assert.equal(Object.hasOwn(tokenDto as object, 'tokenHash'), false);
          assert.equal(typeof tokenDto.tokenPlain, 'string');
          assert.equal(tokenDto.tokenPlain?.startsWith('chk_tok_'), true);
        }
        const codexListed = listedTokens.tokens.find((entry) => entry.id === codexIssued.record.id);
        assert.equal(codexListed?.tokenPlain, codexIssued.token);
        const tokensDiskPath = path.join(tmpDir, 'checklist', 'tokens.json');
        assert.equal(fs.existsSync(tokensDiskPath), true);
        const tokensDiskText = fs.readFileSync(tokensDiskPath, 'utf8');
        assert.equal(tokensDiskText.includes(codexIssued.token), true);
        assert.equal(tokensDiskText.includes(grokIssued.token), true);
        assert.equal(tokensDiskText.includes(claudeIssued.token), true);
        assert.equal(tokensDiskText.includes('"tokenHash"'), true);

        const codexHeaders = { authorization: `Bearer ${codexIssued.token}` };
        const grokHeaders = { authorization: `Bearer ${grokIssued.token}` };
        const claudeHeaders = { authorization: `Bearer ${claudeIssued.token}` };
        const tempHeaders = { authorization: `Bearer ${tempIssued.token}` };

        //M 14c. 最小权限隔离：chk_tok_ 可读写清单与写块自动署名，但访问 /api/users、/api/checklist/tokens、DELETE 均被拒。
        const workerMetaRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers: codexHeaders,
        });
        assert.equal(workerMetaRes.statusCode, 200);

        const workerUsersRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/users',
          remoteAddress: remoteIp,
          headers: codexHeaders,
        });
        assert.equal(workerUsersRes.statusCode === 401 || workerUsersRes.statusCode === 403, true);

        const workerManageTokensRes = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/tokens',
          remoteAddress: remoteIp,
          headers: codexHeaders,
        });
        assert.equal(workerManageTokensRes.statusCode === 401 || workerManageTokensRes.statusCode === 403, true);

        const workerCreateItemRes = await fastifyFirst.inject({
          method: 'POST',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { title: 'Worker 建子任务与审核测试', tags: ['#status.review', '#backend'] },
        });
        assert.equal(workerCreateItemRes.statusCode, 201);
        const workerCreatedItem = workerCreateItemRes.json<ChecklistItemResponse>().item;

        const workerAppendBlockRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${workerCreatedItem.id}/blocks`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { content: 'Codex 初版交付内容' },
        });
        assert.equal(workerAppendBlockRes.statusCode, 201);
        const autoSignedBlock = workerAppendBlockRes.json<ChecklistBlockMutationResponse>().block;
        assert.equal(autoSignedBlock.author, 'codex');
        assert.equal(autoSignedBlock.authorRole, 'ai');

        const workerDeleteItemRes = await fastifyFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${workerCreatedItem.id}`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
        });
        assert.equal(workerDeleteItemRes.statusCode, 403);
        assert.equal(workerDeleteItemRes.json<ChecklistErrorResponse>().code, 'WORKER_DELETE_FORBIDDEN');

        //M 14d. 块级审核反馈：Worker 调用 review 返回 403；老板打回 changes_requested 自动唤醒并递增 revision。
        const workerReviewRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${workerCreatedItem.id}/blocks/${autoSignedBlock.id}/review`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { status: 'approved', note: '试图自批' },
        });
        assert.equal(workerReviewRes.statusCode, 403);
        assert.equal(workerReviewRes.json<ChecklistErrorResponse>().code, 'WORKER_REVIEW_FORBIDDEN');

        const metaBeforeReview = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: codexHeaders,
          })
        ).json<ChecklistMetaResponse>();

        const bossReviewRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${workerCreatedItem.id}/blocks/${autoSignedBlock.id}/review`,
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: {
            status: 'changes_requested',
            note: '请补全异常超时重试逻辑',
            reviewer: '老板',
          },
        });
        assert.equal(bossReviewRes.statusCode, 200);
        const reviewedPayload = bossReviewRes.json<ChecklistBlockMutationResponse>();
        assert.equal(reviewedPayload.block.review?.status, 'changes_requested');
        assert.equal(reviewedPayload.block.review?.note, '请补全异常超时重试逻辑');
        assert.equal(reviewedPayload.block.review?.reviewer, '老板');
        assert.equal(reviewedPayload.item.tags.includes('status.review'), false);
        assert.equal(reviewedPayload.item.tags.includes('status.changes'), true);
        assert.equal(reviewedPayload.item.tags.includes('status.ready'), true);
        assert.equal(reviewedPayload.item.tags.includes('ai.codex'), true);

        const metaAfterReview = (
          await fastifyFirst.inject({
            method: 'GET',
            url: '/api/checklist/meta',
            remoteAddress: remoteIp,
            headers: codexHeaders,
          })
        ).json<ChecklistMetaResponse>();
        assert.equal(metaAfterReview.revision > metaBeforeReview.revision, true);

        //M 14e. 吊销令牌后立刻 401，吊销不存在令牌返回 404。
        const tempBeforeRevoke = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers: tempHeaders,
        });
        assert.equal(tempBeforeRevoke.statusCode, 200);

        const revokeTempRes = await fastifyFirst.inject({
          method: 'DELETE',
          url: `/api/checklist/tokens/${tempIssued.record.id}`,
          remoteAddress: remoteIp,
          headers: bossHeaders,
        });
        assert.equal(revokeTempRes.statusCode, 200);
        const revokeBody = revokeTempRes.json<ChecklistTokenRevokeResponse>();
        assert.equal(revokeBody.ok, true);
        assert.equal(revokeBody.revoked, true);
        assert.equal(revokeBody.id, tempIssued.record.id);

        const revokeMissingRes = await fastifyFirst.inject({
          method: 'DELETE',
          url: '/api/checklist/tokens/tok_000000000000',
          remoteAddress: remoteIp,
          headers: bossHeaders,
        });
        assert.equal(revokeMissingRes.statusCode, 404);

        const tempAfterRevoke = await fastifyFirst.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: tempHeaders,
        });
        assert.equal(tempAfterRevoke.statusCode, 401);

        //M 14f. 人工硬锁任务抢标被拒 403；单人抢标过窗直通自动授予 claim 与透明留档块。
        const humanTask = (
          await fastifyFirst.inject({
            method: 'POST',
            url: '/api/checklist/items',
            remoteAddress: remoteIp,
            headers: bossHeaders,
            payload: { title: '人工硬锁禁止抢标', tags: ['#only.human', '#status.ready'] },
          })
        ).json<ChecklistItemResponse>().item;

        const bidHumanRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${humanTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { plan: '尝试抢人工任务' },
        });
        assert.equal(bidHumanRes.statusCode, 403);
        assert.equal(bidHumanRes.json<ChecklistErrorResponse>().code, 'HUMAN_ONLY_LOCKED');

        const soloTask = (
          await fastifyFirst.inject({
            method: 'POST',
            url: '/api/checklist/items',
            remoteAddress: remoteIp,
            headers: bossHeaders,
            payload: { title: '单人直通抢标任务', tags: ['#status.ready', '#ai.any', '#backend'] },
          })
        ).json<ChecklistItemResponse>().item;

        const soloBidRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${soloTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { tools: ['bash'], plan: '独立实现并自测', bidWindowMs: 50 },
        });
        assert.equal(soloBidRes.statusCode, 200);
        const soloBidBody = soloBidRes.json<ChecklistAuctionResponse>();
        assert.equal(soloBidBody.auction?.status, 'bidding');
        assert.equal(soloBidBody.auction?.bids.length, 1);
        assert.equal(soloBidBody.auction?.bids[0]?.agent, 'codex');
        assert.equal(soloBidBody.auction?.bids[0]?.model, 'gpt-5.3-codex');

        await new Promise((resolve) => {
          setTimeout(resolve, 75);
        });

        const soloAuctionRes = await fastifyFirst.inject({
          method: 'GET',
          url: `/api/checklist/items/${soloTask.id}/auction`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
        });
        assert.equal(soloAuctionRes.statusCode, 200);
        const soloSettled = soloAuctionRes.json<ChecklistAuctionResponse>();
        assert.equal(soloSettled.auction?.status, 'decided');
        assert.equal(soloSettled.auction?.winner, 'codex');
        assert.equal(soloSettled.item.claim?.agent, 'codex');
        const soloAuditBlock = soloSettled.item.blocks.find(
          (blockRecord) => blockRecord.author === '竞标仲裁' && blockRecord.title === '抢标结果（单人直通）',
        );
        assert.notEqual(soloAuditBlock, undefined);

        const competeClaimedRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${soloTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { plan: '已被他人直通认领' },
        });
        assert.equal(competeClaimedRes.statusCode, 409);
        assert.equal(competeClaimedRes.json<ChecklistErrorResponse>().code, 'ITEM_ALREADY_CLAIMED');

        //M 14g. 多人抢标（Codex/Grok/Claude）：超窗迟到 409 + 全体正常票选胜出并自动授锁。
        const voteTask = (
          await fastifyFirst.inject({
            method: 'POST',
            url: '/api/checklist/items',
            remoteAddress: remoteIp,
            headers: bossHeaders,
            payload: { title: '多 AI 票选决胜任务', tags: ['#status.ready', '#ai.any', '#backend'] },
          })
        ).json<ChecklistItemResponse>().item;

        const voteBidCodex = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { tools: ['bash'], plan: 'Codex 方案', bidWindowMs: 80, voteWindowMs: 10_000 },
        });
        assert.equal(voteBidCodex.statusCode, 200);

        const voteBidGrok = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { tools: ['web'], plan: 'Grok 方案' },
        });
        assert.equal(voteBidGrok.statusCode, 200);

        const voteBidClaude = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: claudeHeaders,
          payload: { tools: ['AOBB', 'bash'], plan: 'Claude 全链路架构方案' },
        });
        assert.equal(voteBidClaude.statusCode, 200);

        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });

        //M 超窗迟到者抢标返回 409 BID_WINDOW_CLOSED。
        const lateBidRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: { agent: 'late-agent', plan: '迟到补标' },
        });
        assert.equal(lateBidRes.statusCode, 409);
        assert.equal(lateBidRes.json<ChecklistErrorResponse>().code, 'BID_WINDOW_CLOSED');

        //M 非参与者投票返回 400 INVALID_VOTE_PARTICIPANT。
        const outsiderVoteRes = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: bossHeaders,
          payload: { voter: 'outsider', targetAgent: 'claude' },
        });
        assert.equal(outsiderVoteRes.statusCode, 400);
        assert.equal(outsiderVoteRes.json<ChecklistErrorResponse>().code, 'INVALID_VOTE_PARTICIPANT');

        const vote1 = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { targetAgent: 'claude', reason: 'Claude 方案最完整' },
        });
        assert.equal(vote1.statusCode, 200);
        assert.equal(vote1.json<ChecklistAuctionResponse>().auction?.status, 'voting');

        const vote2 = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { targetAgent: 'claude', reason: '同意投给 Claude' },
        });
        assert.equal(vote2.statusCode, 200);
        assert.equal(vote2.json<ChecklistAuctionResponse>().auction?.status, 'voting');

        const vote3 = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: claudeHeaders,
          payload: { targetAgent: 'codex', reason: 'Codex 单测严谨' },
        });
        assert.equal(vote3.statusCode, 200);
        const voteSettled = vote3.json<ChecklistAuctionResponse>();
        assert.equal(voteSettled.auction?.status, 'decided');
        assert.equal(voteSettled.auction?.winner, 'claude');
        assert.equal(voteSettled.item.claim?.agent, 'claude');
        assert.notEqual(
          voteSettled.item.blocks.find(
            (blockRecord) => blockRecord.author === '竞标仲裁' && blockRecord.title === '多 AI 抢标与票选结果',
          ),
          undefined,
        );

        const postDecidedVote = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${voteTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { targetAgent: 'codex' },
        });
        assert.equal(postDecidedVote.statusCode, 409);
        assert.equal(postDecidedVote.json<ChecklistErrorResponse>().code, 'AUCTION_NOT_VOTING');

        //M 14h. 同行票 peerVotes 破冰验证（1:1:1 平局下有他投票胜过纯自投）。
        const peerTieTask = (
          await fastifyFirst.inject({
            method: 'POST',
            url: '/api/checklist/items',
            remoteAddress: remoteIp,
            headers: bossHeaders,
            payload: { title: '同行票破冰测试任务', tags: ['#status.ready', '#frontend'] },
          })
        ).json<ChecklistItemResponse>().item;

        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${peerTieTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { plan: 'Codex 先标', bidWindowMs: 50, voteWindowMs: 10_000 },
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${peerTieTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { plan: 'Grok 前端专精' },
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${peerTieTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: claudeHeaders,
          payload: { plan: 'Claude 方案' },
        });
        await new Promise((resolve) => {
          setTimeout(resolve, 75);
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${peerTieTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { targetAgent: 'codex' },
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${peerTieTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { targetAgent: 'claude' },
        });
        const peerTieFinal = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${peerTieTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: claudeHeaders,
          payload: { targetAgent: 'grok' },
        });
        assert.equal(peerTieFinal.statusCode, 200);
        const peerTieSettled = peerTieFinal.json<ChecklistAuctionResponse>();
        assert.equal(peerTieSettled.auction?.status, 'decided');
        assert.equal(peerTieSettled.auction?.winner, 'grok');
        assert.equal(peerTieSettled.item.claim?.agent, 'grok');

        //M 14i. 全员自投 1:1:1 僵局按 skillOverlap 确定性破冰（后标但技能最匹配的 codex 胜出）。
        const selfTieTask = (
          await fastifyFirst.inject({
            method: 'POST',
            url: '/api/checklist/items',
            remoteAddress: remoteIp,
            headers: bossHeaders,
            payload: { title: '全员自投技能匹配破冰任务', tags: ['#status.ready', '#backend', '#security'] },
          })
        ).json<ChecklistItemResponse>().item;

        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${selfTieTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { plan: 'Grok 先标', bidWindowMs: 50, voteWindowMs: 10_000 },
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${selfTieTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: claudeHeaders,
          payload: { plan: 'Claude 居中' },
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${selfTieTask.id}/bid`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { plan: 'Codex 后端与安全双技能匹配' },
        });
        await new Promise((resolve) => {
          setTimeout(resolve, 75);
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${selfTieTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: grokHeaders,
          payload: { targetAgent: 'grok' },
        });
        await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${selfTieTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: claudeHeaders,
          payload: { targetAgent: 'claude' },
        });
        const selfTieFinal = await fastifyFirst.inject({
          method: 'POST',
          url: `/api/checklist/items/${selfTieTask.id}/vote`,
          remoteAddress: remoteIp,
          headers: codexHeaders,
          payload: { targetAgent: 'codex' },
        });
        assert.equal(selfTieFinal.statusCode, 200);
        const selfTieSettled = selfTieFinal.json<ChecklistAuctionResponse>();
        assert.equal(selfTieSettled.auction?.status, 'decided');
        assert.equal(selfTieSettled.auction?.winner, 'codex');
        assert.equal(selfTieSettled.item.claim?.agent, 'codex');
        assert.equal(selfTieSettled.auction?.decisionSummary?.includes('skillOverlap'), true);
        assert.notEqual(
          selfTieSettled.item.blocks.find(
            (blockRecord) => blockRecord.author === '竞标仲裁' && blockRecord.title === '多 AI 抢标与票选结果',
          ),
          undefined,
        );

        //M 14j. 重启持久化验证：独立 Worker 令牌、吊销状态、竞标仲裁结果、自动 claim 与块审核批注均完整恢复。
        await jimuFirst.close();
        jimuRestarted = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildChecklistTestYaml({ token: bossToken, plugins: ['db', 'auth', 'checklist'] }),
          startHttp: true,
        });
        const fastifyRestarted = jimuRestarted.server!.getFastify();

        const restartedRevokedCheck = await fastifyRestarted.inject({
          method: 'GET',
          url: '/api/checklist/meta',
          remoteAddress: remoteIp,
          headers: tempHeaders,
        });
        assert.equal(restartedRevokedCheck.statusCode, 401);

        const restartedItemsRes = await fastifyRestarted.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteIp,
          headers: codexHeaders,
        });
        assert.equal(restartedItemsRes.statusCode, 200);
        const reloadedItems = restartedItemsRes.json<ChecklistListResponse>().items;
        const reloadedSelfTie = reloadedItems.find((record) => record.id === selfTieTask.id);
        assert.notEqual(reloadedSelfTie, undefined);
        assert.equal(reloadedSelfTie?.auction?.status, 'decided');
        assert.equal(reloadedSelfTie?.auction?.winner, 'codex');
        assert.equal(reloadedSelfTie?.auction?.bids.length, 3);
        assert.equal(reloadedSelfTie?.auction?.votes.length, 3);
        assert.equal(reloadedSelfTie?.claim?.agent, 'codex');
        assert.notEqual(
          reloadedSelfTie?.blocks.find((blockRecord) => blockRecord.title === '多 AI 抢标与票选结果'),
          undefined,
        );

        const reloadedReviewedItem = reloadedItems.find((record) => record.id === workerCreatedItem.id);
        assert.equal(reloadedReviewedItem?.blocks[0]?.review?.status, 'changes_requested');
        assert.equal(reloadedReviewedItem?.blocks[0]?.review?.note, '请补全异常超时重试逻辑');
      } finally {
        if (jimuRestarted !== undefined) {
          await jimuRestarted.close();
        }
        await jimuFirst.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '15. v0.8.018 CTList 正式定名插件入口与 /ctlist + /api/ctlist 双前缀路由兼容闭环',
    { timeout: 30_000 },
    async () => {
      assert.equal(ctlistPlugin.name, 'ctlist');
      assert.match(ctlistPlugin.version, /^0\.8\.\d+$/u);
      assert.match(pluginsIndex.getPlugin('checklist')?.version ?? '', /^0\.8\.\d+$/u);
      assert.equal(pluginsIndex.getPlugin('checklist')?.name, 'checklist');

      //M 15a. listBuiltinPlugins() 自动去重，保留主入口 ctlist，不因向后兼容别名 checklist 重复输出。
      const builtinSummaries = pluginsIndex.listBuiltinPlugins();
      const ctlistEntries = builtinSummaries.filter((entry) => entry.name === 'ctlist');
      const checklistAliasEntries = builtinSummaries.filter((entry) => entry.name === 'checklist');
      assert.equal(ctlistEntries.length, 1);
      assert.match(ctlistEntries[0]?.version ?? '', /^0\.8\.\d+$/u);
      assert.equal(checklistAliasEntries.length, 0);

      const tmpDir = testTmp.createTestTempDir('jimu-s6-ctlist-v0818-');
      const isolatedDistDir = path.join(tmpDir, 'dist-ctlist');
      await buildChecklistMod.buildChecklistWeb({ outDir: isolatedDistDir });

      const jimuApp = await mainMod.createApp({
        dataDir: path.join(tmpDir, 'data-root'),
        configYaml: buildChecklistTestYaml({ plugins: ['ctlist'], distDir: isolatedDistDir }),
        startHttp: true,
      });

      try {
        const fastifyApp = jimuApp.server!.getFastify();

        //M 15b. GET /ctlist 相对 302 跳转 ctlist/（保留 query），GET /ctlist/ 返回 200 HTML。
        const plainRedirect = await fastifyApp.inject({ method: 'GET', url: '/ctlist' });
        assert.equal(plainRedirect.statusCode, 302);
        assert.equal(plainRedirect.headers.location, 'ctlist/');

        const queryRedirect = await fastifyApp.inject({ method: 'GET', url: '/ctlist?from=nav&v=18' });
        assert.equal(queryRedirect.statusCode, 302);
        assert.equal(queryRedirect.headers.location, 'ctlist/?from=nav&v=18');

        const indexRes = await fastifyApp.inject({ method: 'GET', url: '/ctlist/' });
        assert.equal(indexRes.statusCode, 200);
        assert.match(String(indexRes.headers['content-type']), /text\/html/u);

        const indexHtmlRes = await fastifyApp.inject({ method: 'GET', url: '/ctlist/index.html' });
        assert.equal(indexHtmlRes.statusCode, 200);
        assert.equal(indexHtmlRes.body, indexRes.body);

        //M 15c. GET /ctlist/skill.md 免鉴权返回 200 Markdown 且含 CTList 标题与推荐前缀。
        const skillRes = await fastifyApp.inject({
          method: 'GET',
          url: '/ctlist/skill.md',
          remoteAddress: '203.0.113.118',
        });
        assert.equal(skillRes.statusCode, 200);
        assert.match(String(skillRes.headers['content-type']), /text\/markdown/u);
        assert.equal(skillRes.body.includes('CTList'), true);
        assert.equal(skillRes.body.includes('/api/ctlist/meta'), true);
        assert.equal(skillRes.body.includes('/api/checklist/*'), true);

        //M 15d. 初始 /api/ctlist/meta 返回 count=0 与初始 revision。
        const metaBeforeRes = await fastifyApp.inject({ method: 'GET', url: '/api/ctlist/meta' });
        assert.equal(metaBeforeRes.statusCode, 200);
        const metaBefore = metaBeforeRes.json<ChecklistMetaResponse>();
        assert.equal(metaBefore.ok, true);
        assert.equal(metaBefore.count, 0);
        assert.equal(metaBefore.revision >= 1, true);

        //M 15e. 通过 POST /api/ctlist/items 创建条目，在 GET /api/checklist/items 中立即可见。
        const createRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          payload: {
            title: 'CTList 双前缀共享状态验收条目',
            content: '写入 /api/ctlist/items 立即在 /api/checklist/items 可见',
            tags: ['#status.ready', '#ctlist'],
          },
        });
        assert.equal(createRes.statusCode, 201);
        const createdItem = createRes.json<ChecklistItemResponse>().item;
        assert.equal(createdItem.title, 'CTList 双前缀共享状态验收条目');

        const legacyListRes = await fastifyApp.inject({ method: 'GET', url: '/api/checklist/items' });
        assert.equal(legacyListRes.statusCode, 200);
        const legacyList = legacyListRes.json<ChecklistListResponse>();
        assert.equal(legacyList.ok, true);
        assert.equal(legacyList.count, 1);
        assert.equal(legacyList.items[0]?.id, createdItem.id);
        assert.equal(legacyList.items[0]?.title, createdItem.title);

        //M 15f. GET /api/ctlist/meta 返回最新计数 count=1 且 revision 严格递增。
        const metaAfterRes = await fastifyApp.inject({ method: 'GET', url: '/api/ctlist/meta' });
        assert.equal(metaAfterRes.statusCode, 200);
        const metaAfter = metaAfterRes.json<ChecklistMetaResponse>();
        assert.equal(metaAfter.ok, true);
        assert.equal(metaAfter.count, 1);
        assert.equal(metaAfter.revision > metaBefore.revision, true);
      } finally {
        await jimuApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
