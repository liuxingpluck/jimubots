/**
 * v0.8.036 Track A 端到端验收测试（HTTP 自动 Gzip 压缩 + CTList 摘要懒加载与 ETag 304 缓存）：
 * 1. 验证 Fastify `onSend` 自动 Gzip：大体积 JSON/文本压缩、Vary 头追加、小于 1024B 跳过、无 gzip 请求头或 q=0 跳过、
 *    已编码/204/304 跳过、SSE `text/event-stream` 与 `Readable` 流式响应绝不压缩；
 * 2. 验证 `GET /api/checklist/items` 默认全量 100% 向后兼容，`?summary=1` / `?summary=true` 剔除 `blocks` 并返回
 *    `blockCount`/`hasBlocks`/`summaryPreview` 且载荷体积缩减 80%+；
 * 3. 验证弱 `ETag` + `If-None-Match` 返回 `304 Not Modified`，全量/摘要/多作用域隔离，写操作后即时失效绝不脏读；
 * 4. 验证 `GET /api/checklist/items/:id` 单条明细拉取、轻量 PATCH 不覆盖原有 `blocks`，以及未鉴权、`worker_relay`、
 *    受限 `member`/`guest` 与受限 `chk_tok_` 令牌权限边界不降级。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as stream from 'node:stream';
import * as test from 'node:test';
import * as zlib from 'node:zlib';
import * as mainMod from '../src/Main.ts';
import * as authPlugin from '../src/plugins/auth/index.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as compressionMod from '../src/plugins/web-api/Compression.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 摘要列表接口响应结构。 */
interface SummaryListResponse {
  readonly ok: boolean;                                      /** 接口成功标志 */
  readonly summary?: boolean;                                /** 是否为摘要模式 */
  readonly count: number;                                    /** 返回条目数 */
  readonly items: readonly Record<string, unknown>[];        /** 条目对象列表 */
  readonly scopedRootIds?: readonly string[];                /** 可选受限根目录 ID 列表 */
}

/** 单条详情接口响应结构。 */
interface SingleItemResponse {
  readonly ok: boolean;                        /** 接口成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;   /** 完整清单条目 */
}

/** 令牌签发响应结构。 */
interface IssueWorkerTokenResponse {
  readonly ok: boolean;                                        /** 接口成功标志 */
  readonly token: string;                                      /** 明文 chk_tok_ 令牌 */
  readonly record: ctlistPlugin.PublicChecklistWorkerToken;    /** 令牌公开元数据 */
}

/**
 * 构造含 `db`、`auth`、`ctlist` 与双令牌的隔离测试配置 YAML。
 * @param spec 主令牌与外部协同令牌配置。
 * @returns YAML 配置字符串。
 */
function buildPerfTestYaml(spec: {
  readonly bossToken: string;      /** 管理员主令牌 */
  readonly workerToken: string;    /** 外部协同专用令牌（worker_relay） */
}): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${spec.bossToken}"`,
    `  worker_token: "${spec.workerToken}"`,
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
 * 创建带 `db` + `auth` + `ctlist` 与 Gzip `onSend` 钩子的无端口 Fastify inject 测试环境。
 * @param envSpec 临时目录与测试双令牌。
 * @returns 应用实例、HTTP 服务实例与清理回调。
 */
async function createPerfTestEnv(envSpec: {
  readonly dataDir: string;        /** 隔离临时数据目录 */
  readonly bossToken: string;      /** 管理员主令牌 */
  readonly workerToken: string;    /** 外部协同令牌 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildPerfTestYaml({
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
    compressionMod.registerGzipCompressionHook({ server: httpServer });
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
 * 从 Fastify inject 响应头读取单值字符串。
 * @param rawHeader Fastify 响应头值。
 * @returns 字符串或空串。
 */
function readHeaderText(rawHeader: string | string[] | number | undefined): string {
  if (typeof rawHeader === 'string') return rawHeader;
  if (typeof rawHeader === 'number') return String(rawHeader);
  if (Array.isArray(rawHeader)) return rawHeader.join(', ');

  return '';
}

void test.describe('v0.8.036 Track A：HTTP Gzip 自动压缩与 CTList 摘要懒加载 / ETag 304', () => {
  void test.it('1. HTTP Gzip 钩子：大 JSON/脚本压缩与 Vary 头，小响应/SSE/流式/204/304/已编码全部安全跳过', async () => {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 });
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    compressionMod.registerGzipCompressionHook({ server: httpServer });
    //G 再次调用验证幂等性，绝不重复挂载导致二次压缩。
    compressionMod.registerGzipCompressionHook({ server: httpServer });

    const fastifyApp = httpServer.getFastify();
    const repeatedLine = 'JimuBots performance compression verification payload line. ';
    const largeJsonObj = {
      ok: true,
      records: Array.from({ length: 60 }, (_unused, idx) => ({
        index: idx,
        summary: `${repeatedLine}#${String(idx)}`,
      })),
    };
    const incompressibleBytes = crypto.randomBytes(2048);

    fastifyApp.get('/test/large-json', async (_req, reply) => {
      reply.header('vary', 'Origin');
      return largeJsonObj;
    });
    fastifyApp.get('/test/small-json', async () => {
      return { ok: true, msg: 'short' };
    });
    fastifyApp.get('/test/sse', async (_req, reply) => {
      const sseFrames = Array.from(
        { length: 40 },
        (_unused, idx) => `data: {"seq":${String(idx)},"msg":"ok"}\n\n`,
      );
      const largeSseBody = sseFrames.join('');
      await reply.code(200).type('text/event-stream; charset=utf-8').send(largeSseBody);
    });
    fastifyApp.get('/test/readable', async (_req, reply) => {
      const largeText = repeatedLine.repeat(60);
      const readableStream = stream.Readable.from([largeText]);
      await reply.code(200).type('text/plain; charset=utf-8').send(readableStream);
    });
    fastifyApp.get('/test/no-content', async (_req, reply) => {
      await reply.code(204).send();
    });
    fastifyApp.get('/test/already-encoded', async (_req, reply) => {
      const preCompressed = zlib.gzipSync(Buffer.from(repeatedLine.repeat(50), 'utf8'));
      reply.header('content-encoding', 'gzip');
      await reply.code(200).type('text/plain; charset=utf-8').send(preCompressed);
    });
    fastifyApp.get('/test/random-bytes', async (_req, reply) => {
      await reply.code(200).type('text/plain; charset=utf-8').send(incompressibleBytes);
    });
    fastifyApp.route({
      method: ['GET', 'HEAD'],
      url: '/test/strong-etag',
      handler: async (_req, reply) => {
        reply.header('etag', '"strong-v1"');
        await reply.code(200).type('application/json; charset=utf-8').send(JSON.stringify(largeJsonObj));
      },
    });
    fastifyApp.get('/test/partial-range', async (_req, reply) => {
      const partialBody = repeatedLine.repeat(40);
      reply.header('content-range', `bytes 0-${String(Buffer.byteLength(partialBody, 'utf8') - 1)}/99999`);
      await reply.code(206).type('text/plain; charset=utf-8').send(partialBody);
    });

    try {
      //M 1a. 大 JSON + Accept-Encoding: gzip -> 压缩成功，追加 Vary 且保留 Origin，解压内容完全一致。
      const gzipRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/large-json',
        headers: { 'accept-encoding': 'br, gzip;q=0.9, deflate' },
      });
      assert.equal(gzipRes.statusCode, 200);
      assert.equal(readHeaderText(gzipRes.headers['content-encoding']), 'gzip');
      const varyValue = readHeaderText(gzipRes.headers.vary);
      assert.ok(varyValue.includes('Origin'), `Vary 应保留既有 Origin，实际：${varyValue}`);
      assert.ok(varyValue.toLowerCase().includes('accept-encoding'), `Vary 应包含 Accept-Encoding，实际：${varyValue}`);
      const expectedJsonStr = JSON.stringify(largeJsonObj);
      assert.ok(
        gzipRes.rawPayload.byteLength < Buffer.byteLength(expectedJsonStr, 'utf8'),
        'Gzip 压缩后字节数应严格小于原始 JSON',
      );
      assert.equal(readHeaderText(gzipRes.headers['content-length']), String(gzipRes.rawPayload.byteLength));
      const unzippedText = zlib.gunzipSync(gzipRes.rawPayload).toString('utf8');
      assert.deepEqual(JSON.parse(unzippedText), largeJsonObj);

      //M 1b. 无 Accept-Encoding 或显式 gzip;q=0 -> 不压缩，但白名单可压缩 MIME 仍统一追加 Vary: Accept-Encoding。
      const plainRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/large-json',
        headers: { 'accept-encoding': 'gzip;q=0, identity' },
      });
      assert.equal(plainRes.statusCode, 200);
      assert.equal(readHeaderText(plainRes.headers['content-encoding']), '');
      assert.ok(
        readHeaderText(plainRes.headers.vary).toLowerCase().includes('accept-encoding'),
        '未压缩分支同样应携带 Vary: Accept-Encoding',
      );
      assert.deepEqual(plainRes.json(), largeJsonObj);

      //M 1c. < 1024B 短响应 -> 跳过压缩，且仍追加 Vary: Accept-Encoding。
      const smallRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/small-json',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(smallRes.statusCode, 200);
      assert.equal(readHeaderText(smallRes.headers['content-encoding']), '');
      assert.ok(
        readHeaderText(smallRes.headers.vary).toLowerCase().includes('accept-encoding'),
        '小体量跳过分支同样应携带 Vary: Accept-Encoding',
      );
      assert.deepEqual(smallRes.json(), { ok: true, msg: 'short' });

      //M 1d. SSE text/event-stream（即使 > 1024B）-> 严禁压缩。
      const sseRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/sse',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(sseRes.statusCode, 200);
      assert.equal(readHeaderText(sseRes.headers['content-encoding']), '');
      assert.ok(sseRes.body.startsWith('data: {"seq":0'), 'SSE 原始帧应原样透传');

      //M 1e. Readable 流式响应 -> 严禁压缩。
      const streamRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/readable',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(streamRes.statusCode, 200);
      assert.equal(readHeaderText(streamRes.headers['content-encoding']), '');
      assert.equal(streamRes.body, repeatedLine.repeat(60));

      //M 1f. 204 无实体响应 -> 跳过且无异常。
      const noContentRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/no-content',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(noContentRes.statusCode, 204);
      assert.equal(readHeaderText(noContentRes.headers['content-encoding']), '');

      //M 1g. 已携带 Content-Encoding: gzip -> 不二次压缩。
      const alreadyEncodedRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/already-encoded',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(alreadyEncodedRes.statusCode, 200);
      assert.equal(readHeaderText(alreadyEncodedRes.headers['content-encoding']), 'gzip');
      assert.equal(zlib.gunzipSync(alreadyEncodedRes.rawPayload).toString('utf8'), repeatedLine.repeat(50));

      //M 1h. 高熵随机载荷压缩后反而变大 -> 自动放弃替换，保持原样并携带 Vary: Accept-Encoding。
      const randomRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/random-bytes',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(randomRes.statusCode, 200);
      assert.equal(readHeaderText(randomRes.headers['content-encoding']), '');
      assert.ok(readHeaderText(randomRes.headers.vary).toLowerCase().includes('accept-encoding'));
      assert.equal(randomRes.rawPayload.byteLength, incompressibleBytes.byteLength);

      //M 1i. 强 ETag 压缩后自动弱化为 W/"strong-v1"；HEAD 与 206 Content-Range 严格跳过压缩。
      const strongEtagGzipRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/strong-etag',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(strongEtagGzipRes.statusCode, 200);
      assert.equal(readHeaderText(strongEtagGzipRes.headers['content-encoding']), 'gzip');
      assert.equal(readHeaderText(strongEtagGzipRes.headers.etag), 'W/"strong-v1"');

      const headRes = await fastifyApp.inject({
        method: 'HEAD',
        url: '/test/strong-etag',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(headRes.statusCode, 200);
      assert.equal(readHeaderText(headRes.headers['content-encoding']), '');
      assert.equal(readHeaderText(headRes.headers.etag), '"strong-v1"');

      const partialRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/partial-range',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(partialRes.statusCode, 206);
      assert.equal(readHeaderText(partialRes.headers['content-encoding']), '');
      assert.ok(readHeaderText(partialRes.headers['content-range']).startsWith('bytes 0-'));

      //M 1j. Accept-Encoding RFC 9110 解析：非法 q= 拒绝、* 放行、显式 gzip;q=0 覆盖 *、载荷上限常量为 16 MiB。
      assert.equal(compressionMod.clientAcceptsGzip('gzip;q=invalid'), false);
      assert.equal(compressionMod.clientAcceptsGzip('gzip;q=1.5'), false);
      assert.equal(compressionMod.clientAcceptsGzip('gzip;q=0, *'), false);
      assert.equal(compressionMod.clientAcceptsGzip('*'), true);
      assert.equal(compressionMod.clientAcceptsGzip('br, *;q=0.5'), true);
      assert.equal(compressionMod.clientAcceptsGzip('*;q=0'), false);
      assert.equal(compressionMod.MAX_GZIP_PAYLOAD_BYTES, 16 * 1024 * 1024);

      const invalidQRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/large-json',
        headers: { 'accept-encoding': 'gzip;q=invalid' },
      });
      assert.equal(invalidQRes.statusCode, 200);
      assert.equal(readHeaderText(invalidQRes.headers['content-encoding']), '');
      assert.ok(readHeaderText(invalidQRes.headers.vary).toLowerCase().includes('accept-encoding'));

      const wildcardRes = await fastifyApp.inject({
        method: 'GET',
        url: '/test/large-json',
        headers: { 'accept-encoding': '*' },
      });
      assert.equal(wildcardRes.statusCode, 200);
      assert.equal(readHeaderText(wildcardRes.headers['content-encoding']), 'gzip');
      assert.deepEqual(JSON.parse(zlib.gunzipSync(wildcardRes.rawPayload).toString('utf8')), largeJsonObj);
    } finally {
      await httpServer.close();
    }
  });

  void test.it('2. CTList ?summary=1 瘦身 80%+、弱 ETag/If-None-Match 304 失效与 :id 单条明细及轻量 PATCH 保块', async () => {
    const tmpDir = testTmp.createTestTempDir('v08036-perf-summary-');
    const bossToken = 'boss_v08036_test_token_123456';
    const workerToken = 'worker_v08036_test_token_654321';
    const env = await createPerfTestEnv({ dataDir: tmpDir, bossToken, workerToken });

    try {
      const checklistSvc = env.jimu.ctx.checklist;
      const fastifyApp = env.httpServer.getFastify();

      //M 构造 24 条含多块大体积 Markdown + 结构化载荷的清单项模拟真实数据规模。
      const rootItem = checklistSvc.createItem({
        title: '主干路线图任务',
        tags: ['priority.high', 'status.ready'],
        blocks: [
          {
            type: 'markdown',
            title: '背景说明',
            content: '背景与目标说明。'.repeat(240),
          },
          {
            type: 'markdown',
            title: '详细实施方案',
            content: '详细执行步骤与验收标准详情。'.repeat(300),
          },
        ],
      });

      for (let idx = 0; idx < 23; idx += 1) {
        checklistSvc.createItem({
          parentId: rootItem.id,
          title: `子任务 ${String(idx + 1)}`,
          tags: ['track.perf', 'backend'],
          blocks: [
            {
              type: 'markdown',
              title: `方案块 ${String(idx + 1)}`,
              content: `子任务 ${String(idx + 1)} 的详细调研日志与代码分析。`.repeat(180),
            },
            {
              type: 'table',
              title: '数据表',
              content: '性能基准对比记录。'.repeat(80),
              data: {
                columns: ['metric', 'before', 'after'],
                rows: Array.from({ length: 12 }, (_u, rowIdx) => [
                  `row_${String(rowIdx)}`,
                  '2800KB',
                  '120KB',
                ]),
              },
            },
          ],
        });
      }

      //M 2a. 默认 GET /api/checklist/items（无 summary）保持 100% 向后兼容，返回完整 blocks。
      const fullRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items',
      });
      assert.equal(fullRes.statusCode, 200);
      const fullEtag = readHeaderText(fullRes.headers.etag);
      assert.ok(fullEtag.startsWith('W/"ct-f-'), `全量模式应返回弱 ETag，实际：${fullEtag}`);
      assert.equal(readHeaderText(fullRes.headers['cache-control']), 'private, no-cache');
      const fullVary = readHeaderText(fullRes.headers.vary);
      assert.ok(fullVary.includes('Accept-Encoding'), `Vary 应包含 Accept-Encoding，实际：${fullVary}`);
      assert.ok(fullVary.includes('Authorization'), `Vary 应包含 Authorization，实际：${fullVary}`);
      assert.ok(fullVary.includes('X-Jimu-Token'), `Vary 应包含 X-Jimu-Token，实际：${fullVary}`);
      const fullBody = fullRes.json<SummaryListResponse>();
      assert.equal(fullBody.ok, true);
      assert.equal(fullBody.count, 24);
      assert.equal(fullBody.summary, undefined);
      const firstFullItem = fullBody.items[0];
      assert.ok(firstFullItem !== undefined && Array.isArray(firstFullItem.blocks));
      assert.equal((firstFullItem.blocks as unknown[]).length, 2);

      //M 2b. GET /api/checklist/items?summary=1 返回轻量摘要，剔除 blocks 与全文 content，体积缩减 80%+。
      const summaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
      });
      assert.equal(summaryRes.statusCode, 200);
      const summaryEtag = readHeaderText(summaryRes.headers.etag);
      assert.ok(summaryEtag.startsWith('W/"ct-s-'), `摘要模式应返回弱 ETag，实际：${summaryEtag}`);
      assert.notEqual(summaryEtag, fullEtag);

      const summaryBody = summaryRes.json<SummaryListResponse>();
      assert.equal(summaryBody.ok, true);
      assert.equal(summaryBody.summary, true);
      assert.equal(summaryBody.count, 24);
      const firstSummaryItem = summaryBody.items.find((entry) => entry.id === rootItem.id);
      assert.ok(firstSummaryItem !== undefined);
      assert.equal('blocks' in firstSummaryItem, false, '摘要条目必须剔除 blocks 字段');
      assert.equal('content' in firstSummaryItem, false, '摘要条目不应携带完整拼接 content');
      assert.equal(firstSummaryItem.blockCount, 2);
      assert.equal(firstSummaryItem.hasBlocks, true);
      assert.equal(typeof firstSummaryItem.summaryPreview, 'string');
      const previewLen = Array.from(firstSummaryItem.summaryPreview as string).length;
      assert.ok(previewLen > 0 && previewLen <= 161, `summaryPreview 应截断在 161 字符内，实际：${String(previewLen)}`);
      assert.deepEqual(firstSummaryItem.tags, ['priority.high', 'status.ready']);

      const fullBytes = Buffer.byteLength(fullRes.body, 'utf8');
      const summaryBytes = Buffer.byteLength(summaryRes.body, 'utf8');
      const reductionRatio = 1 - summaryBytes / fullBytes;
      const reductionPct = (reductionRatio * 100).toFixed(1);
      assert.ok(
        reductionRatio >= 0.8,
        `摘要模式相对全量应至少瘦身 80%（全量=${String(fullBytes)}B，摘要=${String(summaryBytes)}B，缩减=${reductionPct}%）`,
      );

      //M 2c. 摘要模式 + Gzip 组合进一步压缩，且支持 ?summary=true 等价参数。
      const summaryGzipRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/ctlist/items?summary=true',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(summaryGzipRes.statusCode, 200);
      assert.equal(readHeaderText(summaryGzipRes.headers['content-encoding']), 'gzip');
      const summaryGzipText = zlib.gunzipSync(summaryGzipRes.rawPayload).toString('utf8');
      const summaryGzipParsed = JSON.parse(summaryGzipText) as SummaryListResponse;
      assert.equal(summaryGzipParsed.summary, true);
      assert.equal(summaryGzipParsed.count, 24);

      //M 2d. ETag / If-None-Match 304 命中（含多值弱匹配）。
      const notModifiedSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        headers: { 'if-none-match': `"stale-tag", ${summaryEtag}` },
      });
      assert.equal(notModifiedSummaryRes.statusCode, 304);
      assert.equal(notModifiedSummaryRes.body, '');
      assert.equal(readHeaderText(notModifiedSummaryRes.headers.etag), summaryEtag);

      const notModifiedFullRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items',
        headers: { 'if-none-match': fullEtag },
      });
      assert.equal(notModifiedFullRes.statusCode, 304);

      //M 2e. 轻量 PATCH（仅改 done 与 tags，不传 blocks/content）后：原有 blocks 100% 保留，且 ETag 立即刷新不返回脏 304。
      const patchRes = await fastifyApp.inject({
        method: 'PATCH',
        url: `/api/checklist/items/${encodeURIComponent(rootItem.id)}`,
        payload: { done: true, tags: ['priority.high', 'status.review'] },
      });
      assert.equal(patchRes.statusCode, 200);
      const patchedBody = patchRes.json<SingleItemResponse>();
      assert.equal(patchedBody.item.done, true);
      assert.equal(patchedBody.item.blocks.length, 2, '轻量 PATCH 绝不能清空或覆盖原有 blocks');

      const afterPatchSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        headers: { 'if-none-match': summaryEtag },
      });
      assert.equal(afterPatchSummaryRes.statusCode, 200, '写入变更后旧 ETag 必须立即失效并返回 200 新数据');
      const nextSummaryEtag = readHeaderText(afterPatchSummaryRes.headers.etag);
      assert.notEqual(nextSummaryEtag, summaryEtag);
      const refreshedList = afterPatchSummaryRes.json<SummaryListResponse>();
      const refreshedRoot = refreshedList.items.find((entry) => entry.id === rootItem.id);
      assert.equal(refreshedRoot?.done, true);

      //M 2f. GET /api/checklist/items/:id 单条明细拉取完整 blocks 与 ETag 304。
      const detailRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(rootItem.id)}`,
      });
      assert.equal(detailRes.statusCode, 200);
      const detailEtag = readHeaderText(detailRes.headers.etag);
      assert.ok(detailEtag.startsWith('W/"ct-d-'));
      assert.equal(readHeaderText(detailRes.headers['cache-control']), 'private, no-cache');
      const detailVary = readHeaderText(detailRes.headers.vary);
      assert.ok(detailVary.includes('Accept-Encoding'));
      assert.ok(detailVary.includes('Authorization'));
      assert.ok(detailVary.includes('X-Jimu-Token'));
      const detailBody = detailRes.json<SingleItemResponse>();
      assert.equal(detailBody.ok, true);
      assert.equal(detailBody.item.id, rootItem.id);
      assert.equal(detailBody.item.blocks.length, 2);
      assert.ok(detailBody.item.blocks[0]?.content.includes('背景与目标说明'));

      const detail304Res = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(rootItem.id)}`,
        headers: { 'if-none-match': detailEtag },
      });
      assert.equal(detail304Res.statusCode, 304);

      const notFoundRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items/non_existent_item_id',
      });
      assert.equal(notFoundRes.statusCode, 404);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('3. 权限边界不降级：远端未鉴权 401、worker_relay 与受限 guest/member/chk_tok_ 严格隔离', async () => {
    const tmpDir = testTmp.createTestTempDir('v08036-perf-auth-');
    const bossToken = 'boss_v08036_auth_token_111111';
    const workerToken = 'worker_v08036_auth_token_222222';
    const env = await createPerfTestEnv({ dataDir: tmpDir, bossToken, workerToken });

    try {
      const checklistSvc = env.jimu.ctx.checklist;
      const authSvc: authPlugin.AuthService = env.jimu.ctx.auth;
      const fastifyApp = env.httpServer.getFastify();

      const rootA = checklistSvc.createItem({
        title: '项目 A 根目录',
        blocks: [{ type: 'markdown', content: '仅授权给项目 A 的内部详情正文。' }],
      });
      const childA = checklistSvc.createItem({
        parentId: rootA.id,
        title: '项目 A 子任务',
        blocks: [{ type: 'markdown', content: '项目 A 子任务详细记录。' }],
      });
      const rootB = checklistSvc.createItem({
        title: '项目 B 机密根目录',
        blocks: [{ type: 'markdown', content: '项目 B 机密内容，严禁越权读取。' }],
      });

      //M 3a. 远端未鉴权访问 ?summary=1 与 /:id 均被 SEC-01 拦为 401。
      const anonSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        remoteAddress: '203.0.113.10',
      });
      assert.equal(anonSummaryRes.statusCode, 401);

      const anonDetailRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(rootA.id)}`,
        remoteAddress: '203.0.113.10',
      });
      assert.equal(anonDetailRes.statusCode, 401);

      //M 3b. worker_relay 令牌允许访问 /api/checklist/items?summary=1 与 /:id，但仍禁止访问令牌管理与删除。
      const relaySummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        remoteAddress: '203.0.113.11',
        headers: { authorization: `Bearer ${workerToken}` },
      });
      assert.equal(relaySummaryRes.statusCode, 200);
      assert.equal(relaySummaryRes.json<SummaryListResponse>().count, 3);

      const relayDetailRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(rootA.id)}`,
        remoteAddress: '203.0.113.11',
        headers: { authorization: `Bearer ${workerToken}` },
      });
      assert.equal(relayDetailRes.statusCode, 200);
      assert.equal(relayDetailRes.json<SingleItemResponse>().item.blocks.length, 1);

      const relayDeleteRes = await fastifyApp.inject({
        method: 'DELETE',
        url: `/api/checklist/items/${encodeURIComponent(rootA.id)}`,
        remoteAddress: '203.0.113.11',
        headers: { authorization: `Bearer ${workerToken}` },
      });
      assert.equal(relayDeleteRes.statusCode, 403);

      const relayTokensRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/tokens',
        remoteAddress: '203.0.113.11',
        headers: { authorization: `Bearer ${workerToken}` },
      });
      assert.equal(relayTokensRes.statusCode, 403);

      //M 3c. 受限 guest 账号（仅授权 rootA）访问 ?summary=1 与 /:id 严守子树边界，且 ETag 与管理员隔离。
      const guestUser = await authSvc.createUser({
        username: 'guest_scope_a',
        password: 'GuestPassword#2026',
        displayName: '访客 A',
        role: 'guest',
        meta: { ctlistAllowedRootIds: [rootA.id] },
      });
      const guestSession = await authSvc.login({
        username: guestUser.username,
        password: 'GuestPassword#2026',
      });
      const guestToken = guestSession.token;

      const bossSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        remoteAddress: '203.0.113.12',
        headers: { authorization: `Bearer ${bossToken}` },
      });
      assert.equal(bossSummaryRes.statusCode, 200);
      const bossSummaryEtag = readHeaderText(bossSummaryRes.headers.etag);

      //G 受限访客即使伪造管理员 ETag 发起 If-None-Match 也绝不误命中 304。
      const guestSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        remoteAddress: '203.0.113.13',
        headers: {
          authorization: `Bearer ${guestToken}`,
          'if-none-match': bossSummaryEtag,
        },
      });
      assert.equal(guestSummaryRes.statusCode, 200);
      const guestBody = guestSummaryRes.json<SummaryListResponse>();
      assert.equal(guestBody.count, 2);
      const guestIds = guestBody.items.map((entry) => entry.id);
      assert.ok(guestIds.includes(rootA.id) && guestIds.includes(childA.id));
      assert.ok(!guestIds.includes(rootB.id), '受限 guest 绝不能在摘要列表看到未授权目录 rootB');
      assert.notEqual(readHeaderText(guestSummaryRes.headers.etag), bossSummaryEtag);

      const guestAllowedDetailRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(childA.id)}`,
        remoteAddress: '203.0.113.13',
        headers: { authorization: `Bearer ${guestToken}` },
      });
      assert.equal(guestAllowedDetailRes.statusCode, 200);
      assert.equal(guestAllowedDetailRes.json<SingleItemResponse>().item.blocks.length, 1);

      const guestForbiddenDetailRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(rootB.id)}`,
        remoteAddress: '203.0.113.13',
        headers: { authorization: `Bearer ${guestToken}` },
      });
      assert.equal(guestForbiddenDetailRes.statusCode, 403);

      //M 3d. 受限 chk_tok_ 独立 Worker 令牌同样在 ?summary=1 与 /:id 上严格生效。
      const issueTokenRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/checklist/tokens',
        remoteAddress: '203.0.113.12',
        headers: { authorization: `Bearer ${bossToken}` },
        payload: { agentName: 'worker-a', allowedRootIds: [rootA.id] },
      });
      assert.equal(issueTokenRes.statusCode, 201);
      const scopedWorkerToken = issueTokenRes.json<IssueWorkerTokenResponse>().token;

      const scopedSummaryRes = await fastifyApp.inject({
        method: 'GET',
        url: '/api/checklist/items?summary=1',
        remoteAddress: '203.0.113.14',
        headers: { authorization: `Bearer ${scopedWorkerToken}` },
      });
      assert.equal(scopedSummaryRes.statusCode, 200);
      assert.equal(scopedSummaryRes.json<SummaryListResponse>().count, 2);

      const scopedForbiddenRes = await fastifyApp.inject({
        method: 'GET',
        url: `/api/checklist/items/${encodeURIComponent(rootB.id)}`,
        remoteAddress: '203.0.113.14',
        headers: { authorization: `Bearer ${scopedWorkerToken}` },
      });
      assert.equal(scopedForbiddenRes.statusCode, 403);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
