/**
 * Stage 6 工作台同源收编与全链路控制面 API 验收测试：
 * 1. /workbench 相对 302 跳转（含 query 保留）、/workbench/ 与 /workbench/assets/* 同源 200 托管及 SEC-03 防穿越；
 * 2. tasks 一等字段（pinnedEntry / targetAgent / links）增改查、筛选、置顶优先排序与 SEC-05 危险协议拦截；
 * 3. POST /api/tasks/:id/replies 并发跟帖零丢帖（单事务原子追加）与边界校验；
 * 4. GET /api/tasks/export 全量干净 JSON 快照导出（不被 :id 抢匹配、脱敏敏感键、SEC-01 鉴权）；
 * 5. GET /api/sessions 跨端会话列表、POST /api/sessions/:id/stop 停止会话+级联中止蜂群、SSE Last-Event-ID 优先于 ?afterSeq=。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import type { ChatRequest } from '../src/Sessions.ts';
import * as tasksPlugin from '../src/plugins/ctlist/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as tracePlugin from '../src/plugins/trace/index.ts';
import * as webApiPlugin from '../src/plugins/web-api/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 解析后的单条 SSE 帧结构。 */
interface ParsedSseEvent {
  readonly id?: string;        /** 可选事件序号 ID */
  readonly event: string;      /** 事件名称 */
  readonly data: unknown;      /** 解析后的 JSON 数据载荷 */
}

/**
 * 构造 Stage 6 端到端测试隔离配置 YAML。
 * @param token 可选远端主鉴权令牌。
 * @returns 配置 YAML 文本。
 */
function buildStage6ConfigYaml(token = ''): string {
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
    '  proj: proj_files',
    '  docs: docs_files',
    'bots:',
    '  - id: hanxin',
    '    name: 韩信',
    '    model: mock/echo',
    '    workspace: proj',
    '  - id: zhouxiaoling',
    '    name: 周小玲',
    '    model: mock/echo',
    '    workspace: docs',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  ].join('\n');
}

/**
 * 装配带 ctlist、trace、collab、web-api 与真实 HTTP 服务的隔离测试环境。
 * @param options 测试目录与可选鉴权令牌。
 * @returns 启动就绪的应用、HTTP 服务实例与清理回调。
 */
async function createStage6Env(options: {
  readonly dataDir: string;     /** 隔离测试数据目录 */
  readonly token?: string;      /** 可选远端主令牌 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;               /** Cordis 应用实例 */
  readonly httpServer: serverMod.JimuHttpServer; /** 已监听的 Fastify 服务实例 */
  readonly baseUrl: string;                      /** 本机回环服务基址 */
  close(): Promise<void>;                        /** 优雅关闭服务与应用 */
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildStage6ConfigYaml(options.token ?? ''),
    startHttp: false,
  });

  try {
    await jimu.ctx.plugin(tracePlugin);
    await jimu.ctx.plugin(pluginsIndex.getPlugin('ctlist')!);
    await jimu.ctx.plugin(pluginsIndex.getPlugin('collab')!);
    await jimu.ctx.plugin(webApiPlugin, { sseHeartbeatMs: 120 });

    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    const listening = await httpServer.start();

    return {
      jimu,
      httpServer,
      baseUrl: `http://${listening.host}:${String(listening.port)}`,
      async close(): Promise<void> {
        await httpServer.close();
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
}

/**
 * 将原始 SSE 文本流解析为结构化事件数组（忽略注释心跳帧）。
 * @param rawBody SSE 完整响应文本。
 * @returns 解析出的事件条目数组。
 */
function parseSseFrames(rawBody: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  const blocks = rawBody.split('\n\n');
  for (const rawBlock of blocks) {
    const trimmed = rawBlock.trim();
    if (trimmed.length === 0 || trimmed.startsWith(':')) {
      continue;
    }
    let id: string | undefined;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('id:')) {
        id = line.slice('id:'.length).trim();
        continue;
      }
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
        continue;
      }
      if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    events.push({
      id,
      event: eventName,
      data: JSON.parse(dataLines.join('\n')) as unknown,
    });
  }
  return events;
}

void test.describe('Stage 6：工作台同源收编、tasks 核心增强与 web-api 会话控制验收', () => {
  void test.it(
    '1. /workbench 相对 302 跳转（含 query 保留）、/workbench/ 与 /workbench/assets/* 同源 200 及 SEC-03 防穿越',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-wb-static-');
      const env = await createStage6Env({ dataDir: tmpDir });

      try {
        const app = env.httpServer.getFastify();

        //M 1a. GET /workbench 返回 RFC 3986 相对 302 跳转 workbench/（无前导斜杠，确保 /v8/workbench 子路径安全）。
        const redirPlain = await app.inject({ method: 'GET', url: '/workbench' });
        assert.equal(redirPlain.statusCode, 302);
        assert.equal(redirPlain.headers.location, 'workbench/');

        //M 1b. GET /workbench?tab=tasks&agent=hanxin 相对跳转且完整保留查询串。
        const redirQuery = await app.inject({ method: 'GET', url: '/workbench?tab=tasks&agent=hanxin' });
        assert.equal(redirQuery.statusCode, 302);
        assert.equal(redirQuery.headers.location, 'workbench/?tab=tasks&agent=hanxin');

        //M 1c. GET /workbench/ 与 /workbench/index.html 同源返回 dist/web/index.html（200）。
        const indexRes = await app.inject({ method: 'GET', url: '/workbench/' });
        assert.equal(indexRes.statusCode, 200);
        assert.match(String(indexRes.headers['content-type']), /text\/html/u);
        assert.match(indexRes.body, /<html|<!doctype html/iu);

        const indexHtmlRes = await app.inject({ method: 'GET', url: '/workbench/index.html' });
        assert.equal(indexHtmlRes.statusCode, 200);
        assert.equal(indexHtmlRes.body, indexRes.body);

        //M 1d. 读取 dist/web/assets/ 下实际打包文件，验证 /workbench/assets/* 同源 200 与 SEC-03 防穿越。
        const distAssetsDir = path.resolve(import.meta.dirname, '..', 'dist', 'web', 'assets');
        const assetFiles = fs.readdirSync(distAssetsDir);
        assert.equal(assetFiles.length > 0, true);
        const firstAsset = assetFiles[0];

        const assetRes = await app.inject({ method: 'GET', url: `/workbench/assets/${firstAsset}` });
        assert.equal(assetRes.statusCode, 200);
        assert.equal(assetRes.body.length > 0, true);

        const traversalRes = await app.inject({ method: 'GET', url: '/workbench/assets/..%2F..%2Fpackage.json' });
        assert.equal(traversalRes.statusCode === 400 || traversalRes.statusCode === 403, true);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. tasks 一等字段（pinnedEntry / targetAgent / links）增改查、筛选、置顶优先排序与 SEC-05 危险协议拦截',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-tasks-fields-');
      const env = await createStage6Env({ dataDir: tmpDir });

      try {
        const app = env.httpServer.getFastify();

        //M 2a. 创建普通高优 doing 任务（非置顶），再创建常驻置顶入口卡（todo 较低优），验证置顶卡必须排在最前。
        const normalCreateRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          payload: {
            id: 'tsk_normal_doing',
            title: '普通进行中任务',
            status: 'doing',
            priority: 0,
            executor: 'bot',
            targetAgent: 'zhouxiaoling',
            pinnedEntry: false,
            links: [{ label: '架构文档', url: '/arch', kind: 'doc' }],
          },
        });
        assert.equal(normalCreateRes.statusCode, 200);
        const normalTask = normalCreateRes.json<{ task: tasksPlugin.TaskRecord }>().task;
        assert.equal(normalTask.pinnedEntry, false);
        assert.equal(normalTask.targetAgent, 'zhouxiaoling');
        assert.deepEqual(normalTask.links, [{ label: '架构文档', url: '/arch', kind: 'doc' }]);

        const pinnedCreateRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          payload: {
            id: 'tsk_pinned_entry',
            title: '韩信常驻协同入口卡',
            status: 'todo',
            priority: 2,
            executor: 'bot',
            pinnedEntry: true,
            targetAgent: 'hanxin',
            links: [
              { label: '工作台首页', url: './workbench/?tab=tasks', kind: 'workbench' },
              { label: '上一级页面', url: '../status' },
              { label: '内网面板', url: 'http://127.0.0.1:30186/workbench/' },
              { label: '官方文档', url: 'https://example.com/docs?v=8', kind: 'external' },
            ],
          },
        });
        assert.equal(pinnedCreateRes.statusCode, 200);
        const pinnedTask = pinnedCreateRes.json<{ task: tasksPlugin.TaskRecord }>().task;
        assert.equal(pinnedTask.pinnedEntry, true);
        assert.equal(pinnedTask.targetAgent, 'hanxin');
        assert.equal(pinnedTask.links.length, 4);

        //M 2b. 全量列表排序：pinnedEntry=true 即使状态为 todo/priority=2 仍必须排在 doing/priority=0 之前。
        const listAllRes = await app.inject({ method: 'GET', url: '/api/tasks' });
        assert.equal(listAllRes.statusCode, 200);
        const allTasks = listAllRes.json<{ tasks: tasksPlugin.TaskRecord[] }>().tasks;
        assert.equal(allTasks.length, 2);
        assert.equal(allTasks[0].id, 'tsk_pinned_entry');
        assert.equal(allTasks[1].id, 'tsk_normal_doing');

        //M 2c. 按 pinnedEntry 与 targetAgent 筛选。
        const filterPinnedRes = await app.inject({ method: 'GET', url: '/api/tasks?pinnedEntry=true' });
        assert.equal(filterPinnedRes.statusCode, 200);
        const pinnedOnly = filterPinnedRes.json<{ tasks: tasksPlugin.TaskRecord[] }>().tasks;
        assert.equal(pinnedOnly.length, 1);
        assert.equal(pinnedOnly[0].id, 'tsk_pinned_entry');

        const filterAgentRes = await app.inject({ method: 'GET', url: '/api/tasks?targetAgent=zhouxiaoling' });
        assert.equal(filterAgentRes.statusCode, 200);
        const zxlOnly = filterAgentRes.json<{ tasks: tasksPlugin.TaskRecord[] }>().tasks;
        assert.equal(zxlOnly.length, 1);
        assert.equal(zxlOnly[0].id, 'tsk_normal_doing');

        //M 2d. PATCH 更新 pinnedEntry / targetAgent / links 并持久化复查。
        const patchRes = await app.inject({
          method: 'PATCH',
          url: '/api/tasks/tsk_normal_doing',
          payload: {
            pinnedEntry: true,
            targetAgent: 'hanxin',
            links: [{ label: '更新后快链', url: 'https://example.org/updated' }],
          },
        });
        assert.equal(patchRes.statusCode, 200);
        const patchedTask = patchRes.json<{ task: tasksPlugin.TaskRecord }>().task;
        assert.equal(patchedTask.pinnedEntry, true);
        assert.equal(patchedTask.targetAgent, 'hanxin');
        assert.deepEqual(patchedTask.links, [{ label: '更新后快链', url: 'https://example.org/updated' }]);

        //G 2e. SEC-05 危险协议与协议相对路径拦截（javascript: / data: / vbscript: / //evil.com）。
        const dangerousUrls = [
          'javascript:alert(1)',
          'JAVASCRIPT:void(0)',
          'data:text/html,<script>alert(1)</script>',
          'vbscript:msgbox(1)',
          '//evil.example.com/phish',
        ];
        for (const badUrl of dangerousUrls) {
          const badRes = await app.inject({
            method: 'POST',
            url: '/api/tasks',
            payload: {
              title: '危险快链拦截验证',
              links: [{ label: '恶意链接', url: badUrl }],
            },
          });
          assert.equal(badRes.statusCode, 400, `危险 URL 必须被 SEC-05 拒绝：${badUrl}`);
          const badJson = badRes.json<{ ok: boolean; code: string }>();
          assert.equal(badJson.ok, false);
          assert.equal(badJson.code, 'SEC-05');
        }

        //G 2f. 空 label 拒绝（400）。
        const emptyLabelRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          payload: {
            title: '空标签链接校验',
            links: [{ label: '   ', url: 'https://example.com' }],
          },
        });
        assert.equal(emptyLabelRes.statusCode, 400);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. POST /api/tasks/:id/replies 并发跟帖零丢帖（单事务原子追加）与边界校验',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-replies-');
      const token = 'stage6-replies-token';
      const env = await createStage6Env({ dataDir: tmpDir, token });

      try {
        const app = env.httpServer.getFastify();
        const created = await env.jimu.ctx.tasks.createTask({
          id: 'tsk_concurrent_replies',
          title: '并发跟帖压测卡',
          executor: 'bot',
        });

        //G 3a. 远端未鉴权调用必须返回 401 SEC-01。
        const unauthRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${created.id}/replies`,
          remoteAddress: '198.51.100.22',
          payload: { author: 'hacker', role: 'boss', content: '未授权跟帖' },
        });
        assert.equal(unauthRes.statusCode, 401);

        //M 3b. 12 路并发 POST /api/tasks/:id/replies，验证零丢帖且每条含唯一 rep_ ID 与 createdAt。
        const totalConcurrent = 12;
        const roles: readonly tasksPlugin.TaskReplyRole[] = ['boss', 'human', 'bot'];
        const concurrentPromises = Array.from({ length: totalConcurrent }, (_unused, idx) =>
          app.inject({
            method: 'POST',
            url: `/api/tasks/${created.id}/replies`,
            remoteAddress: '198.51.100.22',
            headers: { authorization: `Bearer ${token}` },
            payload: {
              author: `发言人-${String(idx)}`,
              role: roles[idx % roles.length],
              content: `并发跟帖内容 #${String(idx)}`,
            },
          }),
        );

        const responses = await Promise.all(concurrentPromises);
        const replyIds = new Set<string>();
        for (const res of responses) {
          assert.equal(res.statusCode, 200);
          const json = res.json<{ ok: boolean; reply: tasksPlugin.TaskReplyItem }>();
          assert.equal(json.ok, true);
          assert.match(json.reply.id, /^rep_\d+_[0-9a-f]+$/u);
          assert.equal(json.reply.createdAt > 0, true);
          replyIds.add(json.reply.id);
        }
        assert.equal(replyIds.size, totalConcurrent);

        const reloaded = await env.jimu.ctx.tasks.getTask({ id: created.id });
        const storedReplies = reloaded?.meta.replies ?? [];
        assert.equal(storedReplies.length, totalConcurrent);
        const storedContents = new Set(storedReplies.map((item) => item.content));
        for (let idx = 0; idx < totalConcurrent; idx += 1) {
          assert.equal(storedContents.has(`并发跟帖内容 #${String(idx)}`), true);
        }

        //G 3c. 空 content 返回 400，不存在的任务 ID 返回 404。
        const emptyContentRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${created.id}/replies`,
          payload: { author: 'boss', role: 'boss', content: '   ' },
        });
        assert.equal(emptyContentRes.statusCode, 400);

        const notFoundRes = await app.inject({
          method: 'POST',
          url: '/api/tasks/tsk_does_not_exist/replies',
          payload: { author: 'boss', role: 'boss', content: 'hello' },
        });
        assert.equal(notFoundRes.statusCode, 404);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '4. GET /api/tasks/export 返回全量干净 JSON 快照（不被 :id 抢匹配、脱敏敏感键、SEC-01 鉴权）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-export-');
      const token = 'stage6-export-token';
      const env = await createStage6Env({ dataDir: tmpDir, token });

      try {
        const app = env.httpServer.getFastify();

        await env.jimu.ctx.tasks.createTask({
          id: 'tsk_export_1',
          title: '导出测试任务一',
          pinnedEntry: true,
          targetAgent: 'hanxin',
          links: [{ label: '仪表盘', url: '/workbench/' }],
          meta: {
            list: '核心主线',
            api_key: 'sk-should-be-masked-secret',
            nested: { accessToken: 'tok-should-be-masked' },
          },
        });
        await env.jimu.ctx.tasks.createTask({
          id: 'tsk_export_2',
          title: '导出测试任务二',
          executor: 'bot',
        });

        //G 4a. 远端未鉴权导出必须被 SEC-01 拦截（401）。
        const unauthExport = await app.inject({
          method: 'GET',
          url: '/api/tasks/export',
          remoteAddress: '198.51.100.33',
        });
        assert.equal(unauthExport.statusCode, 401);

        //M 4b. 合法令牌导出返回完整快照，未被 /api/tasks/:id 误匹配为 404，且自动脱敏 meta 敏感字段。
        const exportRes = await app.inject({
          method: 'GET',
          url: '/api/tasks/export',
          remoteAddress: '198.51.100.33',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(exportRes.statusCode, 200);
        const snapshot = exportRes.json<{
          ok: boolean;
          exportedAt: number;
          version: number;
          count: number;
          tasks: tasksPlugin.TaskRecord[];
        }>();
        assert.equal(snapshot.ok, true);
        assert.equal(typeof snapshot.exportedAt, 'number');
        assert.equal(snapshot.exportedAt > 0, true);
        assert.equal(snapshot.version, tasksPlugin.TASKS_SCHEMA_VERSION);
        assert.equal(snapshot.count, 2);
        assert.equal(snapshot.tasks.length, 2);
        assert.equal(snapshot.tasks[0].id, 'tsk_export_1');
        assert.equal(snapshot.tasks[0].meta.api_key, '***');
        assert.equal((snapshot.tasks[0].meta.nested as Record<string, unknown>).accessToken, '***');
        assert.equal(JSON.stringify(snapshot).includes('sk-should-be-masked-secret'), false);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '5. GET /api/sessions 列表过滤、POST /api/sessions/:id/stop 停止与蜂群级联中止、SSE Last-Event-ID 优先于 ?afterSeq=',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-sessions-api-');
      const token = 'stage6-sessions-token';
      const env = await createStage6Env({ dataDir: tmpDir, token });

      try {
        const app = env.httpServer.getFastify();

        //M 5a. 创建两个不同机器人/工作区与类型的持久化会话，验证 GET /api/sessions 筛选与完整字段。
        const msg1 = await env.jimu.ctx.bots.receiveMessage({
          bot: 'hanxin',
          text: '会话列表测试一',
          workspace: 'proj',
          taskId: 'tsk_link_01',
        });
        const msg2 = await env.jimu.ctx.bots.receiveMessage({
          bot: 'zhouxiaoling',
          text: '会话列表测试二',
          workspace: 'docs',
          kind: 'background',
          taskId: 'tsk_link_02',
        });

        const unauthList = await app.inject({
          method: 'GET',
          url: '/api/sessions',
          remoteAddress: '198.51.100.44',
        });
        assert.equal(unauthList.statusCode, 401);

        const listAllRes = await app.inject({
          method: 'GET',
          url: '/api/sessions?limit=100',
          remoteAddress: '198.51.100.44',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(listAllRes.statusCode, 200);
        const listAllJson = listAllRes.json<{
          ok: boolean;
          sessions: Array<Record<string, unknown>>;
        }>();
        assert.equal(listAllJson.ok, true);
        assert.equal(listAllJson.sessions.length >= 2, true);

        const requiredKeys = [
          'id',
          'botId',
          'botName',
          'workspace',
          'kind',
          'state',
          'steps',
          'reply',
          'updatedAt',
          'createdAt',
          'taskId',
        ];
        const firstSummary = listAllJson.sessions.find((item) => item.id === msg1.sessionId);
        assert.notEqual(firstSummary, undefined);
        for (const reqKey of requiredKeys) {
          assert.equal(Object.hasOwn(firstSummary as object, reqKey), true, `GET /api/sessions 缺少字段 ${reqKey}`);
        }
        assert.equal(firstSummary?.botId, 'hanxin');
        assert.equal(firstSummary?.botName, '韩信');
        assert.equal(firstSummary?.workspace, 'proj');
        assert.equal(firstSummary?.taskId, 'tsk_link_01');

        const filterBgRes = await app.inject({
          method: 'GET',
          url: '/api/sessions?botId=zhouxiaoling&workspace=docs&kind=background&limit=5',
        });
        assert.equal(filterBgRes.statusCode, 200);
        const filterBgJson = filterBgRes.json<{ sessions: Array<{ id: string }> }>();
        assert.equal(filterBgJson.sessions.length, 1);
        assert.equal(filterBgJson.sessions[0].id, msg2.sessionId);

        //M 5b. POST /api/sessions/:id/stop：找不到返回 404；已结束会话优雅返回 stopped=false；运行中会话停止并级联中止蜂群。
        const stopMissing = await app.inject({ method: 'POST', url: '/api/sessions/ses_missing_404/stop' });
        assert.equal(stopMissing.statusCode, 404);

        const stopFinished = await app.inject({ method: 'POST', url: `/api/sessions/${msg1.sessionId}/stop` });
        assert.equal(stopFinished.statusCode, 200);
        const stopFinishedJson = stopFinished.json<{
          ok: boolean;
          sessionId: string;
          stopped: boolean;
          state: string;
        }>();
        assert.equal(stopFinishedJson.ok, true);
        assert.equal(stopFinishedJson.sessionId, msg1.sessionId);
        assert.equal(stopFinishedJson.stopped, false);
        assert.equal(stopFinishedJson.state, 'done');

        //M 构造一个卡在 before-model 中的运行中会话，再挂载一个运行中蜂群批次，验证 stop 接口双双中止。
        let markEnteredModel!: () => void;
        const enteredModelPromise = new Promise<void>((resolve) => {
          markEnteredModel = resolve;
        });
        const slowSessionId = 'ses_slow_cancel_target';
        const disposeSlowHook = env.jimu.ctx.on(
          'session/before-model',
          async (req: ChatRequest) => {
            if (req.session.row.id !== slowSessionId) return;

            markEnteredModel();
            await new Promise<void>((resolve) => {
              if (req.signal.aborted) {
                resolve();
                return;
              }
              req.signal.addEventListener(
                'abort',
                () => {
                  req.stop = 'user_cancelled';
                  resolve();
                },
                { once: true },
              );
            });
          },
          { prepend: true },
        );

        const asyncRes = await app.inject({
          method: 'POST',
          url: '/api/message/async',
          payload: {
            sessionId: slowSessionId,
            bot: 'hanxin',
            text: '等待用户手动中止的长思考任务',
          },
        });
        assert.equal(asyncRes.statusCode, 202);
        await enteredModelPromise;

        const batchStarted = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: slowSessionId,
          workers: [{ name: 'worker-slow', prompt: '后台耗时检查', workspace: 'proj', lockMode: 'readonly' }],
          executor: async ({ signal }) => {
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
            return { reply: 'aborted', status: 'failed' };
          },
        });
        assert.equal(batchStarted.status, 'running');

        const stopRunningRes = await app.inject({
          method: 'POST',
          url: `/api/sessions/${slowSessionId}/stop`,
        });
        disposeSlowHook();
        assert.equal(stopRunningRes.statusCode, 200);
        const stopRunningJson = stopRunningRes.json<{
          ok: boolean;
          sessionId: string;
          stopped: boolean;
          state: string;
        }>();
        assert.equal(stopRunningJson.ok, true);
        assert.equal(stopRunningJson.sessionId, slowSessionId);
        assert.equal(stopRunningJson.stopped, true);
        assert.equal(stopRunningJson.state, 'stopped');

        const batchAfterStop = await env.jimu.ctx.swarm.waitBatch({ batchId: batchStarted.id, timeoutMs: 5000 });
        assert.equal(batchAfterStop.status, 'aborted');

        //M 5c. SSE Last-Event-ID 优先于 ?afterSeq=（红军 P2-2）：同时传 ?afterSeq=0 与 Last-Event-ID=cutSeq，绝不重放 <= cutSeq 帧。
        await env.jimu.ctx.trace.recordEvent({
          sessionId: msg1.sessionId,
          eventName: 'custom/probe',
          kind: 'custom_probe',
          source: 'stage6-test',
          facts: { step: 1 },
        });
        await env.jimu.ctx.trace.recordEvent({
          sessionId: msg1.sessionId,
          eventName: 'custom/probe',
          kind: 'custom_probe',
          source: 'stage6-test',
          facts: { step: 2 },
        });
        await env.jimu.ctx.trace.recordEvent({
          sessionId: msg1.sessionId,
          eventName: 'custom/probe',
          kind: 'custom_probe',
          source: 'stage6-test',
          facts: { step: 3 },
        });
        await env.jimu.ctx.trace.flush();

        const allTrace = await env.jimu.ctx.trace.querySessionTrace({ sessionId: msg1.sessionId, limit: 50 });
        assert.equal(allTrace.length >= 3, true);
        const cutSeq = allTrace[allTrace.length - 2].seq;
        const expectedLastSeq = allTrace[allTrace.length - 1].seq;

        const sseRes = await fetch(
          `${env.baseUrl}/api/sessions/${msg1.sessionId}/events?afterSeq=0`,
          {
            headers: {
              'last-event-id': String(cutSeq),
            },
          },
        );
        assert.equal(sseRes.status, 200);
        const sseText = await sseRes.text();
        const frames = parseSseFrames(sseText);
        const traceFrames = frames.filter((frame) => frame.event === 'trace');
        assert.equal(traceFrames.length, 1);
        assert.equal(traceFrames[0].id, String(expectedLastSeq));
        const doneFrame = frames.find((frame) => frame.event === 'done');
        assert.notEqual(doneFrame, undefined);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
