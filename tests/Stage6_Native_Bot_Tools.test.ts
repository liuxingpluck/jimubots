/**
 * Stage 6 原生 Bot 自决工具与桌面右下角弹窗通知专项单测（#956 第一期闭环）：
 * 1. CTList 原生 AI Tools 全流程：`ctlist_create_item` → `ctlist_list_items` → `ctlist_add_block` →
 *    `ctlist_update_item` 及入参类型守卫校验；
 * 2. 后台子会话非阻塞派发与回写：`spawn_subsession` 即时返回 running + 后台执行完成后经 `list_subsessions`、
 *    父会话 `meta.subsessions` 及 `GET / POST /api/sessions/:id/subsessions` 核验 `status: 'done'` 与回复预览；
 * 3. 本机原生桌面通知闭环：`POST /api/system/notify` 远端未鉴权返回 401、托盘离线优雅降级返回
 *    `{ ok: true, delivered: false, reason: 'shell_offline' }`、连接本机 Mock Shell 返回 `delivered: true`
 *    并核对精确 `title`/`body`/`url`，同步验证 Bot 工具 `send_desktop_notify`。
 */
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import type { ChatRequest } from '../src/Sessions.ts';
import * as testTmp from './TestTmp.ts';

/** 测试统一远端鉴权主令牌。 */
const TEST_ADMIN_TOKEN = 'stage6-native-tools-token-2026';

/** 构造带隔离配置与可选 `ports.shell` 覆盖的 YAML 文本。 */
function buildNativeToolsConfigYaml(input: {
  readonly plugins: readonly string[];    /** 启用的插件名清单 */
  readonly shellPort: number;             /** 桌面托盘本机控制端口 */
  readonly token?: string;                /** 可选远端主鉴权令牌 */
}): string {
  const pluginLines = input.plugins.map((pluginName) => `  - ${pluginName}`);
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${input.token ?? TEST_ADMIN_TOKEN}"`,
    'ports:',
    `  shell: ${String(input.shellPort)}`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: default_files',
    'bots:',
    '  - id: workerbot',
    '    name: 积木助手',
    '    model: demo/native-tools',
    '    workspace: default',
    '    systemPrompt: 你是负责原生工具联调测试的智能体。',
    'plugins:',
    ...pluginLines,
  ].join('\n');
}

/** 分配一个本机空闲临时端口后立即关闭，保证无任何服务监听该端口（用于离线降级用例）。 */
async function reserveClosedLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probeServer = net.createServer();
    probeServer.once('error', reject);
    probeServer.listen(0, '127.0.0.1', () => {
      const boundAddr = probeServer.address();
      if (boundAddr === null || typeof boundAddr === 'string') {
        probeServer.close(() => reject(new Error('无法分配临时回环端口')));
        return;
      }
      const allocatedPort = boundAddr.port;
      probeServer.close((closeErr) => {
        if (closeErr !== undefined && closeErr !== null) {
          reject(closeErr);
          return;
        }
        resolve(allocatedPort);
      });
    });
  });
}

/** 启动本机回环 Mock Shell 通知服务，记录全部收到的 `/shell/notify` JSON 载荷。 */
async function startMockShellNotifyServer(): Promise<{
  readonly port: number;                                                          /** 实际监听回环端口 */
  readonly received: Array<{ title?: string; body?: string; url?: string }>;      /** 已收到的通知列表 */
  close(): Promise<void>;                                                         /** 关闭 Mock 服务 */
}> {
  const received: Array<{ title?: string; body?: string; url?: string }> = [];
  const httpServer = http.createServer((req, res) => {
    const bodyChunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      bodyChunks.push(chunk);
    });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/shell/notify') {
        const rawBody = Buffer.concat(bodyChunks).toString('utf8');
        const parsed = JSON.parse(rawBody) as { title?: string; body?: string; url?: string };
        received.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, delivered: true }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const boundAddr = httpServer.address();
  if (boundAddr === null || typeof boundAddr === 'string') {
    throw new Error('Mock Shell 服务未获得有效端口');
  }

  return {
    port: boundAddr.port,
    received,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    },
  };
}

/** 轮询等待异步条件成立，超时则抛错。 */
async function waitUntil(input: {
  readonly check: () => Promise<boolean> | boolean;    /** 条件断言函数 */
  readonly timeoutMs: number;                          /** 最长等待毫秒数 */
  readonly label: string;                              /** 超时错误描述 */
}): Promise<void> {
  const deadline = Date.now() + input.timeoutMs;
  while (Date.now() < deadline) {
    const matched = await input.check();
    if (matched) return;

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`等待超时：${input.label}`);
}

void test.describe('Stage 6 Bot 原生自决 Tools 与桌面右下角原生通知闭环', () => {
  void test.it(
    '用例 1：ctlist_create_item → ctlist_list_items → ctlist_add_block → ctlist_update_item 全流程',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-ctlist-tools-');
      const closedPort = await reserveClosedLoopbackPort();
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildNativeToolsConfigYaml({
          plugins: ['db', 'runtime-tools', 'ctlist', 'agent-core'],
          shellPort: closedPort,
        }),
        startHttp: false,
      });

      try {
        const session = jimu.ctx.sessions.create({ id: 'ses_ctlist_test', kind: 'front', model: 'demo/native-tools' });
        session.row.state = 'running';
        session.setMeta('botName', '积木助手');
        const abortSignal = new AbortController().signal;

        //M 1. 创建主任务并附带 initialText（自动追加 AI 初始文本块）。
        const createOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_create_1',
            name: 'ctlist_create_item',
            arguments: {
              title: '上线 #956 第一期闭环',
              tags: ['#status.ready', '#backend'],
              initialText: '首块初始说明：覆盖原生工具与通知接口。',
            },
          },
          session,
          abortSignal,
        );
        assert.equal(createOutcome.isError, false, createOutcome.text);
        const createdMain = JSON.parse(createOutcome.text) as {
          ok: boolean;
          id: string;
          title: string;
          parentId: string | null;
          tags: string[];
        };
        assert.equal(createdMain.ok, true);
        assert.equal(createdMain.title, '上线 #956 第一期闭环');
        assert.equal(createdMain.parentId, null);
        assert.deepEqual(createdMain.tags, ['status.ready', 'backend']);

        //M 2. 创建子任务关联主任务 parentId。
        const createChildOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_create_2',
            name: 'ctlist_create_item',
            arguments: {
              title: '补齐 Rust 控制接口单测',
              parentId: createdMain.id,
              tags: ['rust'],
            },
          },
          session,
          abortSignal,
        );
        assert.equal(createChildOutcome.isError, false, createChildOutcome.text);
        const createdChild = JSON.parse(createChildOutcome.text) as { id: string; parentId: string | null };
        assert.equal(createdChild.parentId, createdMain.id);

        //M 3. 按 tag 与 query 条件过滤查询清单摘要。
        const listOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_list_1',
            name: 'ctlist_list_items',
            arguments: {
              query: '#956',
              tag: '#backend',
              onlyOpen: true,
              limit: 10,
            },
          },
          session,
          abortSignal,
        );
        assert.equal(listOutcome.isError, false, listOutcome.text);
        const listPayload = JSON.parse(listOutcome.text) as {
          ok: boolean;
          totalCount: number;
          items: Array<{
            id: string;
            parentId: string | null;
            title: string;
            done: boolean;
            tags: string[];
            blockCount: number;
            updatedAt: number;
          }>;
        };
        assert.equal(listPayload.ok, true);
        assert.equal(listPayload.totalCount, 1);
        assert.equal(listPayload.items.length, 1);
        assert.equal(listPayload.items[0].id, createdMain.id);
        assert.equal(listPayload.items[0].blockCount, 1);

        //M 4. 追加 checklist 形态 AI 块并校验持久化结果。
        const addBlockOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_block_1',
            name: 'ctlist_add_block',
            arguments: {
              itemId: createdMain.id,
              text: '- [x] 完成 CTList 工具\n- [x] 完成子会话工具',
              kind: 'checklist',
            },
          },
          session,
          abortSignal,
        );
        assert.equal(addBlockOutcome.isError, false, addBlockOutcome.text);
        const addedBlock = JSON.parse(addBlockOutcome.text) as {
          ok: boolean;
          itemId: string;
          blockId: string;
          kind: string;
        };
        assert.equal(addedBlock.ok, true);
        assert.equal(addedBlock.itemId, createdMain.id);
        assert.equal(addedBlock.kind, 'checklist');
        assert.ok(addedBlock.blockId.startsWith('blk_'));

        const storedMain = jimu.ctx.checklist.listItems().find((entry) => entry.id === createdMain.id);
        assert.ok(storedMain !== undefined);
        assert.equal(storedMain.blocks.length, 2);
        assert.equal(storedMain.blocks[0].author, '积木助手');
        assert.equal(storedMain.blocks[0].authorRole, 'ai');
        assert.equal(storedMain.blocks[1].authorRole, 'ai');

        //M 5. 更新任务标题、标签与完成状态，再验证 onlyOpen 过滤已排除该项。
        const updateOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_update_1',
            name: 'ctlist_update_item',
            arguments: {
              itemId: createdMain.id,
              title: '上线 #956 第一期闭环（已验收）',
              done: true,
              tags: ['status.done', 'backend'],
            },
          },
          session,
          abortSignal,
        );
        assert.equal(updateOutcome.isError, false, updateOutcome.text);
        const updatedMain = JSON.parse(updateOutcome.text) as {
          ok: boolean;
          done: boolean;
          title: string;
          tags: string[];
        };
        assert.equal(updatedMain.ok, true);
        assert.equal(updatedMain.done, true);
        assert.equal(updatedMain.title, '上线 #956 第一期闭环（已验收）');
        assert.deepEqual(updatedMain.tags, ['status.done', 'backend']);

        const openListOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_list_open',
            name: 'ctlist_list_items',
            arguments: { onlyOpen: true, parentId: createdMain.id },
          },
          session,
          abortSignal,
        );
        assert.equal(openListOutcome.isError, false);
        const openList = JSON.parse(openListOutcome.text) as {
          totalCount: number;
          items: Array<{ id: string }>;
        };
        assert.equal(openList.totalCount, 1);
        assert.equal(openList.items[0].id, createdChild.id);

        //G 6. 非法类型入参必须返回清晰中文错误，不得静默绕过。
        const invalidKindOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_invalid_kind',
            name: 'ctlist_add_block',
            arguments: { itemId: createdMain.id, text: '测试', kind: 'unknown' },
          },
          session,
          abortSignal,
        );
        assert.equal(invalidKindOutcome.isError, true);
        assert.ok(invalidKindOutcome.text.includes('kind'));
      } finally {
        await jimu.close();
      }
    },
  );

  void test.it(
    '用例 2：spawn_subsession 非阻塞异步派发 + 后台完成后 list_subsessions 与 REST API 可查 done 及预览',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-subsessions-');
      const mockShell = await startMockShellNotifyServer();
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildNativeToolsConfigYaml({
          plugins: ['db', 'runtime-tools', 'agent-core', 'web-api'],
          shellPort: mockShell.port,
        }),
        startHttp: true,
      });

      try {
        assert.ok(jimu.server !== undefined);
        const fastifyApp = jimu.server.getFastify();

        //M 模拟慢速后台模型：子会话延迟 50ms 返回结果，证明 spawn_subsession 绝不阻塞前台返回。
        jimu.ctx.on('session/before-model', async (req: ChatRequest) => {
          const lastMsg = req.messages[req.messages.length - 1];
          if (req.session.row.id.startsWith('sub_')) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 50);
            });
            req.answer = {
              text: `后台分析结论：已完成「${lastMsg?.text ?? ''}」`,
              toolCalls: [],
            };
            return;
          }
          req.answer = {
            text: `前台回复：${lastMsg?.text ?? ''}`,
            toolCalls: [],
          };
        });

        //M 先创建一条持久化父会话，验证 meta.subsessions 同步写回数据库且零 DB 迁移。
        const parentTurn = await jimu.ctx.bots.receiveMessage({
          sessionId: 'ses_parent_main',
          text: '初始化父会话',
        });
        assert.equal(parentTurn.ok, true);

        const parentSession = jimu.ctx.sessions.get('ses_parent_main');
        assert.ok(parentSession !== undefined);
        parentSession.row.state = 'running';
        const abortSignal = new AbortController().signal;

        //M 1. 调用 spawn_subsession 工具，校验毫秒级即时非阻塞返回 running。
        const startedAt = Date.now();
        const spawnOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_spawn_1',
            name: 'spawn_subsession',
            arguments: {
              task: '扫描本仓依赖并生成风险简报',
              title: '依赖风险巡检',
              notifyOnComplete: true,
            },
          },
          parentSession,
          abortSignal,
        );
        const spawnElapsedMs = Date.now() - startedAt;
        assert.equal(spawnOutcome.isError, false, spawnOutcome.text);
        const spawnPayload = JSON.parse(spawnOutcome.text) as {
          ok: boolean;
          subSessionId: string;
          status: string;
          message: string;
        };
        assert.equal(spawnPayload.ok, true);
        assert.equal(spawnPayload.status, 'running');
        assert.match(spawnPayload.subSessionId, /^sub_\d+_[0-9a-f]{6}$/u);
        assert.ok(spawnElapsedMs < 500, `spawn_subsession 不应阻塞等待后台完成，实际耗时 ${String(spawnElapsedMs)}ms`);

        //M 2. 等待后台子会话执行结束并自动回写状态与桌面通知。
        await waitUntil({
          timeoutMs: 5000,
          label: '后台子会话完成',
          check: async () => {
            const records = await jimu.ctx.subsessions.listSubSessions({ parentSessionId: 'ses_parent_main' });
            const matched = records.find((entry) => entry.subSessionId === spawnPayload.subSessionId);
            return matched !== undefined && matched.status === 'done';
          },
        });

        //M 3. 通过 list_subsessions 工具查询子会话状态与回复预览（后台结果已自动回流并收敛父会话终态，模拟新工具调用前恢复 running）。
        parentSession.row.state = 'running';
        const listToolOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_list_sub_1',
            name: 'list_subsessions',
            arguments: {},
          },
          parentSession,
          abortSignal,
        );
        assert.equal(listToolOutcome.isError, false, listToolOutcome.text);
        const listToolData = JSON.parse(listToolOutcome.text) as {
          ok: boolean;
          parentSessionId: string;
          subsessions: Array<{
            subSessionId: string;
            title: string;
            status: string;
            replyPreview?: string;
            finishedAt?: number;
          }>;
        };
        assert.equal(listToolData.ok, true);
        assert.equal(listToolData.parentSessionId, 'ses_parent_main');
        assert.equal(listToolData.subsessions.length, 1);
        assert.equal(listToolData.subsessions[0].subSessionId, spawnPayload.subSessionId);
        assert.equal(listToolData.subsessions[0].title, '依赖风险巡检');
        assert.equal(listToolData.subsessions[0].status, 'done');
        assert.ok((listToolData.subsessions[0].replyPreview ?? '').includes('扫描本仓依赖并生成风险简报'));
        assert.equal(typeof listToolData.subsessions[0].finishedAt, 'number');

        //M 4. 通过 GET /api/sessions/:id/subsessions 查询并核验未认证远端拦截 401。
        const unauthGetResp = await fastifyApp.inject({
          method: 'GET',
          url: '/api/sessions/ses_parent_main/subsessions',
          remoteAddress: '203.0.113.10',
        });
        assert.equal(unauthGetResp.statusCode, 401);

        const authGetResp = await fastifyApp.inject({
          method: 'GET',
          url: '/api/sessions/ses_parent_main/subsessions',
          remoteAddress: '203.0.113.10',
          headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
        });
        assert.equal(authGetResp.statusCode, 200);
        const httpListData = authGetResp.json<{
          ok: boolean;
          subsessions: Array<{ subSessionId: string; status: string; replyPreview?: string }>;
        }>();
        assert.equal(httpListData.ok, true);
        assert.equal(httpListData.subsessions.length, 1);
        assert.equal(httpListData.subsessions[0].status, 'done');
        assert.ok((httpListData.subsessions[0].replyPreview ?? '').includes('后台分析结论'));

        //M 5. 校验父会话 DB meta.subsessions 持久化与完成桌面通知回调。
        const persistedParent = await jimu.ctx.bots.getSession('ses_parent_main');
        assert.ok(persistedParent !== undefined);
        assert.ok(Array.isArray(persistedParent.meta.subsessions));
        assert.equal(persistedParent.meta.subsessions.length, 1);
        assert.equal(persistedParent.meta.subsessions[0].status, 'done');

        await waitUntil({
          timeoutMs: 2000,
          label: '子会话完成自动通知 Mock Shell',
          check: () => mockShell.received.length >= 1,
        });
        assert.ok((mockShell.received[0].title ?? '').includes('依赖风险巡检'));

        //M 6. 通过 POST /api/sessions/:id/subsessions 外部触发后台子会话。
        const httpSpawnResp = await fastifyApp.inject({
          method: 'POST',
          url: '/api/sessions/ses_parent_main/subsessions',
          remoteAddress: '203.0.113.10',
          headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
          payload: {
            task: '由开放 REST API 派发的巡检任务',
            title: 'API 巡检',
            notifyOnComplete: false,
          },
        });
        assert.equal(httpSpawnResp.statusCode, 200);
        const httpSpawnData = httpSpawnResp.json<{ ok: boolean; subSessionId: string; status: string }>();
        assert.equal(httpSpawnData.ok, true);
        assert.equal(httpSpawnData.status, 'running');

        await waitUntil({
          timeoutMs: 5000,
          label: 'REST API 派发子会话完成',
          check: async () => {
            const records = await jimu.ctx.subsessions.listSubSessions({ parentSessionId: 'ses_parent_main' });
            const found = records.find((entry) => entry.subSessionId === httpSpawnData.subSessionId);
            return found !== undefined && found.status === 'done';
          },
        });
      } finally {
        await jimu.close();
        await mockShell.close();
      }
    },
  );

  void test.it(
    '用例 3：POST /api/system/notify 鉴权、无托盘优雅降级与本机 Mock Shell 实测送达',
    { timeout: 30_000 },
    async () => {
      //M 阶段 A：托盘未启动场景（指向已关闭空闲端口，验证 401 鉴权与 shell_offline 优雅降级）。
      const closedPort = await reserveClosedLoopbackPort();
      const tmpOfflineDir = testTmp.createTestTempDir('jimu-s6-notify-offline-');
      const offlineApp = await mainMod.createApp({
        dataDir: tmpOfflineDir,
        configYaml: buildNativeToolsConfigYaml({
          plugins: ['db', 'runtime-tools', 'agent-core', 'web-api'],
          shellPort: closedPort,
        }),
        startHttp: true,
      });

      try {
        assert.ok(offlineApp.server !== undefined);
        const offlineFastify = offlineApp.server.getFastify();

        //G 1. 远端未认证调用返回 401。
        const unauthResp = await offlineFastify.inject({
          method: 'POST',
          url: '/api/system/notify',
          remoteAddress: '203.0.113.10',
          payload: { title: '未认证提醒', body: '应被 SEC-01 拦截' },
        });
        assert.equal(unauthResp.statusCode, 401);

        //G 2. 非法 URL 协议或空标题+正文返回 400。
        const invalidUrlResp = await offlineFastify.inject({
          method: 'POST',
          url: '/api/system/notify',
          remoteAddress: '203.0.113.10',
          headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
          payload: { title: '告警', body: '非法链接', url: 'javascript:alert(1)' },
        });
        assert.equal(invalidUrlResp.statusCode, 400);

        //M 3. 认证后无托盘监听时优雅返回 { ok: true, delivered: false, reason: 'shell_offline' }。
        const offlineResp = await offlineFastify.inject({
          method: 'POST',
          url: '/api/system/notify',
          remoteAddress: '203.0.113.10',
          headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
          payload: { title: '离线测试', body: '托盘未启动不应抛异常' },
        });
        assert.equal(offlineResp.statusCode, 200);
        assert.deepEqual(offlineResp.json(), {
          ok: true,
          delivered: false,
          reason: 'shell_offline',
        });
      } finally {
        await offlineApp.close();
      }

      //M 阶段 B：托盘在线场景（连接本机 Mock Shell，核验 HTTP 接口与 send_desktop_notify 工具双路径送达）。
      const mockShell = await startMockShellNotifyServer();
      const tmpOnlineDir = testTmp.createTestTempDir('jimu-s6-notify-online-');
      const onlineApp = await mainMod.createApp({
        dataDir: tmpOnlineDir,
        configYaml: buildNativeToolsConfigYaml({
          plugins: ['db', 'runtime-tools', 'agent-core', 'web-api'],
          shellPort: mockShell.port,
        }),
        startHttp: true,
      });

      try {
        assert.ok(onlineApp.server !== undefined);
        const onlineFastify = onlineApp.server.getFastify();

        const onlineResp = await onlineFastify.inject({
          method: 'POST',
          url: '/api/system/notify',
          remoteAddress: '203.0.113.10',
          headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
          payload: {
            title: '积木AI 任务完成',
            body: '回归清单已全部核验通过',
            url: 'http://127.0.0.1:30186/ctlist/',
          },
        });
        assert.equal(onlineResp.statusCode, 200);
        assert.deepEqual(onlineResp.json(), {
          ok: true,
          delivered: true,
        });

        //M 同步测试 Bot 原生工具 send_desktop_notify。
        const session = onlineApp.ctx.sessions.create({ id: 'ses_notify_tool', kind: 'front', model: 'demo/model' });
        session.row.state = 'running';
        const toolOutcome = await onlineApp.ctx.tools.execute(
          {
            id: 'call_notify_tool',
            name: 'send_desktop_notify',
            arguments: {
              title: '机器人主动提醒',
              body: '需要老板审批下一阶段发布方案',
            },
          },
          session,
          new AbortController().signal,
        );
        assert.equal(toolOutcome.isError, false, toolOutcome.text);
        assert.deepEqual(JSON.parse(toolOutcome.text), { ok: true, delivered: true });

        assert.equal(mockShell.received.length, 2);
        assert.equal(mockShell.received[0].title, '积木AI 任务完成');
        assert.equal(mockShell.received[0].body, '回归清单已全部核验通过');
        assert.equal(mockShell.received[0].url, 'http://127.0.0.1:30186/ctlist/');
        assert.equal(mockShell.received[1].title, '机器人主动提醒');
        assert.equal(mockShell.received[1].body, '需要老板审批下一阶段发布方案');
      } finally {
        await onlineApp.close();
        await mockShell.close();
      }
    },
  );
});
