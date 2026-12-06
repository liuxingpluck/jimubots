// @ts-check
/**
 * 积木 AI VGR 本地记忆库公网网关与独立界面离线自检探针（供 Check_App.ts 调用）：
 * 1. 核心职责：使用临时 stub 上游 HTTP 服务与临时只读 SQLite memory.db 验证 VGR 全部网关路由、
 *    独立鉴权隔离（vgr.api_key 绝不可访问主站 /api/*）、CORS、宿主机路径/pid/runtime 剥离、
 *    危险管理接口 404 拦截以及缺库优雅降级；
 * 2. 核心导出：检查Vgr网关与界面闭环（由 src/Check_App.ts 的 checkRuntimeContracts 调用）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import * as mainEntry from '../src/Main.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 探针主站管理员令牌。 */
const MAIN_PROBE_TOKEN = 'main-probe-secret-token-2026';

/** 探针 VGR 专属访问令牌（严禁能访问主站接口）。 */
const VGR_PROBE_KEY = 'vgr-probe-open-key-2026';

/** 校验宿主机绝对路径泄漏正则（含盘符前负向后顾，避免误伤 URL 协议前缀）。 */
const HOST_ABS_PATH_RE = new RegExp(
  '(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]|\\\\\\\\[A-Za-z0-9_.-]+\\\\|\\/(?:Users|home|var|tmp|root|mnt|private)\\/',
  'u',
);

/**
 * 断言响应体绝不含宿主机临时目录或盘符绝对路径。
 * @param {{ readonly label: string, readonly text: string, readonly tempDir: string, readonly errors: string[] }} input
 */
function assertNoHostPathLeak(input) {
  if (input.text.includes(input.tempDir) || HOST_ABS_PATH_RE.test(input.text)) {
    input.errors.push(`[VGR 路径泄漏] ${input.label} 疑似泄露绝对路径：${input.text.slice(0, 180)}`);
  }
}

/**
 * 创建临时测试用只读 VGR memory.db 并写入样本片段与实体关系三元组。
 * @param {{ readonly vgrDataDir: string }} input VGR 数据根目录。
 * @returns {string} 生成的 memory.db 完整磁盘路径。
 */
function seedTempVgrSqliteDb(input) {
  const dbPath = path.join(input.vgrDataDir, 'data', 'memory', 'memory.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.Database(dbPath);
  try {
    db.exec([
      'CREATE TABLE docs(',
      '  id INTEGER PRIMARY KEY, source TEXT NOT NULL, scope TEXT NOT NULL, bot TEXT NOT NULL,',
      '  customer TEXT NOT NULL, session TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,',
      '  at INTEGER NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER NOT NULL,',
      '  vec BLOB, graph INTEGER NOT NULL DEFAULT 0',
      ');',
      'CREATE TABLE entities(id INTEGER PRIMARY KEY, space TEXT NOT NULL, name TEXT NOT NULL, vec BLOB);',
      'CREATE TABLE relations(',
      '  id INTEGER PRIMARY KEY, space TEXT NOT NULL, text TEXT NOT NULL, subj INTEGER NOT NULL,',
      '  obj INTEGER NOT NULL, vec BLOB',
      ');',
      'CREATE TABLE rel_docs(relation INTEGER NOT NULL, doc INTEGER NOT NULL, PRIMARY KEY(relation, doc));',
    ].join('\n'));

    const insDoc = db.prepare([
      'INSERT INTO docs(id, source, scope, bot, customer, session, title, text, at, start_at, end_at, vec, graph)',
      'VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ].join(' '));
    insDoc.run(
      1, 'kb:guide', 'knowledge', '', '', '', '架构指引',
      'VGR 使用 BGE-M3 1024 维向量与关系图谱检索', 1733300000000, 0, 24, Buffer.from([1, 2, 3, 4]), 1,
    );
    insDoc.run(
      2, 'chat:101', 'history', 'demo-bot', 'feishu:u1', 's1', '客户会话',
      '客户确认合同金额 36 万元下周交付', 1733300100000, 0, 16, null, 0,
    );
    insDoc.finalize();

    const insEnt = db.prepare('INSERT INTO entities(id, space, name) VALUES(?, ?, ?)');
    insEnt.run(1, 'k:', 'VGR引擎');
    insEnt.run(2, 'k:', 'BGE-M3');
    insEnt.run(3, 'h:feishu:u1', '合同HT-01');
    insEnt.run(4, 'h:feishu:u1', '36万元');
    insEnt.finalize();

    const insRel = db.prepare('INSERT INTO relations(id, space, text, subj, obj) VALUES(?, ?, ?, ?, ?)');
    insRel.run(1, 'k:', '使用向量模型', 1, 2);
    insRel.run(2, 'h:feishu:u1', '约定金额', 3, 4);
    insRel.finalize();

    const insLink = db.prepare('INSERT INTO rel_docs(relation, doc) VALUES(?, ?)');
    insLink.run(1, 1);
    insLink.run(2, 2);
    insLink.finalize();
  } finally {
    db.close();
  }
  return dbPath;
}

/**
 * 启动本地回环临时 VGR 上游 HTTP 测试桩，记录所有转发路径与载荷并模拟 Rust 引擎响应。
 * @param {{ readonly vgrDataDir: string }} input VGR 数据根目录（刻意混入 /health 验证剥离）。
 * @returns {{
 *   readonly server: ReturnType<typeof Bun.serve>,
 *   readonly baseUrl: string,
 *   readonly calls: Array<{ readonly method: string, readonly path: string, readonly body: unknown }>,
 * }} 已监听的服务句柄、根地址与请求记录表。
 */
function startStubVgrUpstream(input) {
  /** @type {Array<{ readonly method: string, readonly path: string, readonly body: unknown }>} */
  const calls = [];
  const server = globalThis.Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const urlObj = new URL(req.url);
      let bodyJson = /** @type {unknown} */ (undefined);
      if (req.method === 'POST') {
        const raw = await req.text();
        if (raw.trim().length > 0) bodyJson = JSON.parse(raw);
      }
      calls.push({ method: req.method, path: urlObj.pathname, body: bodyJson });

      if (req.method === 'GET' && urlObj.pathname === '/health') {
        return Response.json({
          ok: true,
          service: 'jmbots-memory',
          version: '0.1.0',
          runtime: input.vgrDataDir,
          pid: 43512,
          rssMb: 128.4,
          counts: { docs: 2, knowledge: 1, history: 1, embedded: 1, entities: 4, relations: 2, graphPending: 1 },
          embedding: { ready: true, model: 'bge-m3-int8', dim: 1024 },
          graph: true,
          rerank: false,
          defaultMode: 'hybrid',
          llm: 'demo/m1',
          extractModel: 'demo/m1',
        });
      }
      if (req.method === 'POST' && urlObj.pathname === '/ingest') {
        const rec = recordUtils.toPlainObject(bodyJson);
        let cnt = 0;
        if (Array.isArray(rec.docs)) cnt = rec.docs.length;
        return Response.json({ ok: true, count: cnt });
      }
      if (req.method === 'POST' && urlObj.pathname === '/search') {
        const rec = recordUtils.toPlainObject(bodyJson);
        return Response.json({
          hits: [{
            id: 1, scope: 'knowledge', source: 'kb:guide', title: '架构指引',
            snippet: 'VGR 多跳记忆检索', score: 0.91, via: ['keyword', 'vector'],
            relations: ['VGR引擎 使用向量模型 BGE-M3'],
          }],
          mode: rec.mode,
          queryEntities: ['VGR'],
          relations: ['VGR引擎 使用向量模型 BGE-M3'],
          ms: { total: 3 },
        });
      }
      if (req.method === 'POST' && urlObj.pathname === '/remove') return Response.json({ ok: true, deleted: 1 });
      if (req.method === 'POST' && urlObj.pathname === '/embed') {
        return Response.json({ ok: true, model: 'bge-m3-int8', dim: 1024, vectors: [[0.1, 0.2]] });
      }
      if (req.method === 'GET' && urlObj.pathname === '/passages/12') {
        return Response.json({
          passage: { id: 12, source: 'kb:guide', scope: 'knowledge', title: '架构指引', text: '完整正文内容' },
          relations: ['VGR引擎 使用向量模型 BGE-M3'],
        });
      }
      if (req.method === 'POST' && urlObj.pathname === '/graph/retry') return Response.json({ ok: true, retry: 2 });

      return new Response('not found', { status: 404 });
    },
  });
  return { server, baseUrl: `http://127.0.0.1:${String(server.port)}`, calls };
}

/**
 * 校验 VGR 界面入口、远端鉴权、核心权限隔离与 CORS 预检响应头。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input Fastify 测试实例、临时根目录与错误收集数组。
 */
async function checkVgrUiAuthAndIsolation(input) {
  const { fastify, tempDir, errors } = input;

  //==========================================================
  //  1. 校验 /vgr 跳转与独立界面 HTML 响应
  //==========================================================
  const redirRes = await fastify.inject({ method: 'GET', url: '/vgr' });
  if (redirRes.statusCode !== 302 || redirRes.headers.location !== '/vgr/') {
    errors.push(`[VGR 跳转失败] 预期 302 -> /vgr/，实际=${String(redirRes.statusCode)}`);
  }
  const pageRes = await fastify.inject({ method: 'GET', url: '/vgr/' });
  if (
    pageRes.statusCode !== 200
    || !String(pageRes.headers['content-type']).includes('text/html')
    || pageRes.headers['cache-control'] !== 'no-cache'
    || !pageRes.body.includes('./api')
  ) {
    errors.push(`[VGR 独立界面失败] status=${String(pageRes.statusCode)}`);
  }
  assertNoHostPathLeak({ label: 'GET /vgr/', text: pageRes.body, tempDir, errors });

  //==========================================================
  //  2. 校验远端 401、vgr.api_key 放行、主站严格隔离及 CORS 预检
  //==========================================================
  const remoteNoKey = await fastify.inject({ method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40' });
  const remoteWrong = await fastify.inject({
    method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40',
    headers: { authorization: 'Bearer wrong-key' },
  });
  if (remoteNoKey.statusCode !== 401 || remoteWrong.statusCode !== 401) {
    errors.push(`[VGR 鉴权漏洞] noKey=${String(remoteNoKey.statusCode)} wrong=${String(remoteWrong.statusCode)}`);
  }

  const vgrHealthRes = await fastify.inject({
    method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40',
    headers: { 'x-api-key': VGR_PROBE_KEY },
  });
  const healthJson = recordUtils.toPlainObject(JSON.parse(vgrHealthRes.body));
  if (
    vgrHealthRes.statusCode !== 200
    || healthJson.ok !== true
    || healthJson.service !== 'jmbots-memory'
    || healthJson.runtime !== undefined
    || healthJson.pid !== undefined
    || healthJson.rssMb !== undefined
  ) {
    errors.push(`[VGR 健康脱敏失败] status=${String(vgrHealthRes.statusCode)} body=${vgrHealthRes.body}`);
  }
  assertNoHostPathLeak({ label: 'GET /vgr/api/health', text: vgrHealthRes.body, tempDir, errors });

  // 核心隔离断言：持 vgr.api_key 访问主站受保护接口必须严格返回 401。
  const mainBotsRes = await fastify.inject({
    method: 'GET', url: '/api/bots', remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${VGR_PROBE_KEY}` },
  });
  const mainSettingsRes = await fastify.inject({
    method: 'GET', url: '/api/settings', remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${VGR_PROBE_KEY}` },
  });
  if (mainBotsRes.statusCode !== 401 || mainSettingsRes.statusCode !== 401) {
    errors.push(
      `[VGR 越权隔离失效] vgr.api_key 调主站预期 401，实际 bots=${String(mainBotsRes.statusCode)}`
        + ` settings=${String(mainSettingsRes.statusCode)}`,
    );
  }

  const adminVgrRes = await fastify.inject({
    method: 'GET', url: '/vgr/api/health', remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${MAIN_PROBE_TOKEN}` },
  });
  if (adminVgrRes.statusCode !== 200) {
    errors.push(`[VGR 管理员令牌失效] 预期 200，实际=${String(adminVgrRes.statusCode)}`);
  }

  const corsRes = await fastify.inject({ method: 'OPTIONS', url: '/vgr/api/search', remoteAddress: '10.20.30.40' });
  if (
    corsRes.statusCode !== 204
    || corsRes.headers['access-control-allow-origin'] !== '*'
    || !String(corsRes.headers['access-control-allow-headers']).includes('x-api-key')
  ) {
    errors.push(`[VGR CORS 预检异常] status=${String(corsRes.statusCode)} hdr=${JSON.stringify(corsRes.headers)}`);
  }
}

/**
 * 校验 VGR 全量写入/检索/删除/嵌入/原文/重抽/文档列表/图谱读取与危险接口 404 拦截。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly stubCalls: ReadonlyArray<{ readonly method: string, readonly path: string, readonly body: unknown }>,
 *   readonly dbPath: string,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、上游调用记录、SQLite 路径、临时目录与错误数组。
 */
async function checkVgrApisDbAndForbiddenPaths(input) {
  const { fastify, stubCalls, dbPath, tempDir, errors } = input;
  const authHdr = { authorization: `Bearer ${VGR_PROBE_KEY}` };

  //==========================================================
  //  1. 验证 /ingest 简写归一化、/search 默认值、/remove、/embed、/passages/:id 与 /graph/retry
  //==========================================================
  const sampleText = '这是一段用于校验 VGR 简写入库接口自动补全标题与字节长度边界的测试文档内容。';
  const ingRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/ingest', remoteAddress: '10.20.30.40', headers: authHdr,
    payload: { text: sampleText, customer: 'demo:c1', graph: false },
  });
  const ingJson = recordUtils.toPlainObject(JSON.parse(ingRes.body));
  const ingSrc = recordUtils.readStringField({ record: ingJson, keys: ['source'] });
  const ingUpstream = stubCalls.find((c) => c.path === '/ingest');
  const upBody = recordUtils.toPlainObject(ingUpstream && ingUpstream.body);
  const upDocs = upBody.docs;
  let firstDoc = /** @type {Record<string, unknown>} */ ({});
  if (Array.isArray(upDocs)) {
    firstDoc = recordUtils.toPlainObject(upDocs[0]);
  }
  if (
    ingRes.statusCode !== 200 || ingJson.ok !== true || ingJson.count !== 1 || !ingSrc.startsWith('api:')
    || firstDoc.scope !== 'knowledge' || firstDoc.end !== sampleText.length
    || firstDoc.title !== sampleText.slice(0, 40) || firstDoc.graph !== false
  ) {
    errors.push(`[VGR /ingest 简写归一化失败] status=${String(ingRes.statusCode)} body=${ingRes.body}`);
  }

  const batchIngRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/ingest', remoteAddress: '10.20.30.40', headers: authHdr,
    payload: { docs: [{ text: '批量写入文档', scope: 'history', customer: 'demo:c2' }] },
  });
  if (batchIngRes.statusCode !== 200 || !batchIngRes.body.includes('"count":1')) {
    errors.push(`[VGR /ingest docs 数组失败] status=${String(batchIngRes.statusCode)} body=${batchIngRes.body}`);
  }

  const searchRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/search', remoteAddress: '10.20.30.40', headers: authHdr,
    payload: { query: '架构' },
  });
  const searchJson = recordUtils.toPlainObject(JSON.parse(searchRes.body));
  const searchCall = stubCalls.find((c) => c.path === '/search');
  const searchUpBody = recordUtils.toPlainObject(searchCall && searchCall.body);
  if (
    searchRes.statusCode !== 200 || searchJson.ok !== true || !Array.isArray(searchJson.hits)
    || searchUpBody.scope !== 'knowledge' || searchUpBody.mode !== 'hybrid' || searchUpBody.limit !== 8
  ) {
    errors.push(`[VGR /search 失败] status=${String(searchRes.statusCode)} body=${searchRes.body}`);
  }

  const rmRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/remove', remoteAddress: '10.20.30.40', headers: authHdr,
    payload: { source: 'kb:guide' },
  });
  const embRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/embed', remoteAddress: '10.20.30.40', headers: authHdr,
    payload: { texts: ['hello'] },
  });
  const overEmbRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/embed', remoteAddress: '10.20.30.40', headers: authHdr,
    payload: { texts: Array.from({ length: 33 }, (_, idx) => `t${String(idx)}`) },
  });
  const psgRes = await fastify.inject({
    method: 'GET', url: '/vgr/api/passages/12', remoteAddress: '10.20.30.40', headers: authHdr,
  });
  const badPsgRes = await fastify.inject({
    method: 'GET', url: '/vgr/api/passages/abc', remoteAddress: '10.20.30.40', headers: authHdr,
  });
  const retryRes = await fastify.inject({
    method: 'POST', url: '/vgr/api/graph/retry', remoteAddress: '10.20.30.40', headers: authHdr,
  });
  if (
    rmRes.statusCode !== 200 || embRes.statusCode !== 200 || overEmbRes.statusCode !== 400
    || psgRes.statusCode !== 200 || badPsgRes.statusCode !== 400 || retryRes.statusCode !== 200
  ) {
    errors.push(
      `[VGR 代理路由异常] rm=${String(rmRes.statusCode)} emb=${String(embRes.statusCode)}`
        + ` overEmb=${String(overEmbRes.statusCode)} psg=${String(psgRes.statusCode)}`
        + ` badPsg=${String(badPsgRes.statusCode)} retry=${String(retryRes.statusCode)}`,
    );
  }

  //==========================================================
  //  2. 验证只读 SQLite /docs 与 /graph、缺库降级及危险管理接口 404 拦截
  //==========================================================
  const docsRes = await fastify.inject({
    method: 'GET', url: '/vgr/api/docs?limit=50&customer=feishu:u1&scope=history',
    remoteAddress: '10.20.30.40', headers: authHdr,
  });
  const docsJson = recordUtils.toPlainObject(JSON.parse(docsRes.body));
  let docItems = /** @type {unknown[]} */ ([]);
  if (Array.isArray(docsJson.items)) docItems = docsJson.items;
  if (docsRes.statusCode !== 200 || docItems.length !== 1) {
    errors.push(`[VGR /docs 查询失败] status=${String(docsRes.statusCode)} body=${docsRes.body}`);
  }
  assertNoHostPathLeak({ label: 'GET /vgr/api/docs', text: docsRes.body, tempDir, errors });

  const graphRes = await fastify.inject({
    method: 'GET', url: '/vgr/api/graph?space=k:&limit=120', remoteAddress: '10.20.30.40', headers: authHdr,
  });
  const graphJson = recordUtils.toPlainObject(JSON.parse(graphRes.body));
  let gNodes = /** @type {unknown[]} */ ([]);
  if (Array.isArray(graphJson.nodes)) gNodes = graphJson.nodes;
  let gEdges = /** @type {unknown[]} */ ([]);
  if (Array.isArray(graphJson.edges)) gEdges = graphJson.edges;
  if (graphRes.statusCode !== 200 || gNodes.length !== 2 || gEdges.length !== 1) {
    errors.push(`[VGR /graph 查询失败] status=${String(graphRes.statusCode)} body=${graphRes.body}`);
  }
  assertNoHostPathLeak({ label: 'GET /vgr/api/graph', text: graphRes.body, tempDir, errors });

  // 验证库文件尚不存在时 /docs 与 /graph 优雅返回空数组而不报错。
  fs.unlinkSync(dbPath);
  const emptyDocs = await fastify.inject({ method: 'GET', url: '/vgr/api/docs', headers: authHdr });
  const emptyGraph = await fastify.inject({ method: 'GET', url: '/vgr/api/graph', headers: authHdr });
  if (emptyDocs.statusCode !== 200 || emptyGraph.statusCode !== 200 || !emptyDocs.body.includes('"items":[]')) {
    errors.push(`[VGR 缺库降级异常] docs=${emptyDocs.body} graph=${emptyGraph.body}`);
  }

  for (const blocked of [
    { method: /** @type {const} */ ('GET'), url: '/vgr/api/jmbots/v1/exit' },
    { method: /** @type {const} */ ('POST'), url: '/vgr/api/jmbots/v1/exit' },
    { method: /** @type {const} */ ('POST'), url: '/vgr/api/jmbots/v1/pause' },
    { method: /** @type {const} */ ('POST'), url: '/vgr/api/ingest-dir' },
  ]) {
    const blkRes = await fastify.inject({
      method: blocked.method, url: blocked.url, remoteAddress: '10.20.30.40', headers: authHdr,
    });
    if (blkRes.statusCode !== 404) {
      errors.push(`[VGR 危险接口未拦截 404] ${blocked.method} ${blocked.url} 实际=${String(blkRes.statusCode)}`);
    }
  }
  const leakedCall = stubCalls.find(
    (c) => c.path.includes('/jmbots/') || c.path.includes('ingest-dir'),
  );
  if (leakedCall !== undefined) {
    errors.push(`[VGR 危险路径穿透到上游] ${leakedCall.path}`);
  }
}

/**
 * 串联执行 VGR 记忆库公网网关与独立界面全量离线自检探针。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 调用。
 * 建议英文：runVgrProbes
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 实例的回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function 检查Vgr网关与界面闭环(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-check-vgr-'));
  const vgrDataDir = path.join(tempDir, 'vgr-data');
  const dbPath = seedTempVgrSqliteDb({ vgrDataDir });
  const stub = startStubVgrUpstream({ vgrDataDir });
  const capturedLogs = /** @type {string[]} */ ([]);
  const configYaml = [
    'server:',
    `  token: ${MAIN_PROBE_TOKEN}`,
    'vgr:',
    '  enabled: true',
    `  upstream_url: ${stub.baseUrl}`,
    `  data_dir: ${vgrDataDir}`,
    `  api_key: ${VGR_PROBE_KEY}`,
  ].join('\n');

  const app = await mainEntry.createApp({
    dataDir: path.join(tempDir, 'app-data'),
    configYaml,
    logDir: path.join(tempDir, 'logs'),
    consoleLog: false,
    enableLog: true,
    onLog: (line) => capturedLogs.push(line),
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);
    await checkVgrUiAuthAndIsolation({ fastify, tempDir, errors: input.errors });
    await checkVgrApisDbAndForbiddenPaths({
      fastify,
      stubCalls: stub.calls,
      dbPath,
      tempDir,
      errors: input.errors,
    });
    if (capturedLogs.some((line) => line.includes(VGR_PROBE_KEY) || line.includes(MAIN_PROBE_TOKEN))) {
      input.errors.push('[VGR 日志脱敏失败] 控制台日志泄露明文密钥');
    }
  } finally {
    await stub.server.stop(true);
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
