/**
 * 积木AI工作台（清单版）全量自动化端到端测试：
 * 覆盖 CRUD、tmp+rename 原子落盘重启真持久化、409 占坑防撞锁、多维筛选、习惯打卡、
 * 时间线事件追加、只读导入、SEC-01 远端 401 鉴权防护、静态首页 GET / 200 HTML 与 JS/CSS 资源。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as fastifyMod from 'fastify';
import * as mainMod from '../server/Main.ts';
import * as serverMod from '../server/Server.ts';
import * as taskStoreMod from '../server/TaskStore.ts';
import type * as types from '../server/Types.ts';
import type * as webTypes from '../web/Types.ts';
import * as webUtils from '../web/WorkbenchUtils.ts';

const WORKBENCH_ROOT = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(WORKBENCH_ROOT, '..', '..');
const DIST_WEB_DIR = path.join(WORKBENCH_ROOT, 'dist', 'web');
const TEST_TMP_ROOT = path.join(REPO_ROOT, 'cache', 'test-tmp');

/**
 * 创建隔离的仓内临时数据目录（Windows 下严禁写入 C:\）并在回调结束后彻底清理。
 * @param fn 接收临时目录路径的异步测试逻辑。
 */
async function withTempDataDir(fn: (tempDir: string) => Promise<void>): Promise<void> {
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(TEST_TMP_ROOT, 'jimubots-wb-test-'));
  try {
    await fn(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

void test.describe('积木AI工作台（清单版）端到端测试', () => {
  void test.it('CRUD + 原子落盘重启真持久化 + 习惯打卡 + 时间线事件', { timeout: 30_000 }, async () => {
    await withTempDataDir(async (tempDir) => {
      const storeOne = new taskStoreMod.TaskStore(tempDir);
      const serverOne = new serverMod.WorkbenchServer(storeOne, {
        host: '127.0.0.1',
        port: 0,
        token: 'wb-secret-01',
        dataDirName: path.basename(tempDir),
        webDistDir: DIST_WEB_DIR,
      });

      const listenOne = await serverOne.start();
      const baseUrlOne = `http://${listenOne.host}:${String(listenOne.port)}`;
      const createdIds = { mainId: '', habitId: '' };
      try {
        const createRes = await fetch(`${baseUrlOne}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '完成清单版后端存储闭环',
            summary: '# 方案简报\n\n| 模块 | 状态 |\n| --- | --- |\n| TaskStore | ✅ 完成 |',
            status: 'pending_decision',
            priority: 'P0',
            owner: '韩信',
            lockTags: ['repo:jimubots'],
            list: '工作任务',
            quadrant: 'q1',
            tags: ['清单版', '架构'],
            doneCriteria: 'bun test 全绿',
            dueDate: '2026-12-01',
          }),
        });
        assert.equal(createRes.status, 200);
        const createdJson = (await createRes.json()) as { ok: boolean; task: types.ControlTask };
        assert.equal(createdJson.ok, true);
        createdIds.mainId = createdJson.task.id;
        assert.equal(createdJson.task.status, 'pending_decision');

        //M 局部更新任务状态与标题。
        const patchRes = await fetch(`${baseUrlOne}/api/workbench/tasks/${createdIds.mainId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '完成清单版前后端闭环',
            by: 'boss',
            reason: '明确前后端一体验收',
          }),
        });
        assert.equal(patchRes.status, 200);

        //M 追加时间线进展事件并验证 lastHeartbeatAt 刷新。
        const eventRes = await fetch(`${baseUrlOne}/api/workbench/tasks/${createdIds.mainId}/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'heartbeat',
            by: '韩信',
            text: '已完成 TaskStore 原子落盘实现',
          }),
        });
        assert.equal(eventRes.status, 200);
        const eventJson = (await eventRes.json()) as { ok: boolean; task: types.ControlTask };
        assert.equal(eventJson.task.events.length >= 3, true);
        assert.equal(typeof eventJson.task.lastHeartbeatAt, 'number');

        //M 创建习惯任务并测试连续打卡切换。
        const habitRes = await fetch(`${baseUrlOne}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '每日代码 Rules 巡检',
            kind: 'habit',
            list: '日常习惯',
            priority: 'P1',
          }),
        });
        assert.equal(habitRes.status, 200);
        const habitJson = (await habitRes.json()) as { task: types.ControlTask };
        createdIds.habitId = habitJson.task.id;

        const checkinOn = await fetch(`${baseUrlOne}/api/workbench/tasks/${createdIds.habitId}/checkin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ date: '2026-11-20' }),
        });
        assert.equal(checkinOn.status, 200);
        const checkinOnJson = (await checkinOn.json()) as { task: types.ControlTask };
        assert.deepEqual(checkinOnJson.task.checkIns, ['2026-11-20']);

        const checkinDefault = await fetch(`${baseUrlOne}/api/workbench/tasks/${createdIds.habitId}/checkin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(checkinDefault.status, 200);
        const checkinDefaultJson = (await checkinDefault.json()) as { task: types.ControlTask };
        assert.equal(checkinDefaultJson.task.checkIns?.length, 2);

        //M 再次对 2026-11-20 打卡应取消该天记录，保留今日打卡。
        const checkinOff = await fetch(`${baseUrlOne}/api/workbench/tasks/${createdIds.habitId}/checkin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ date: '2026-11-20' }),
        });
        assert.equal(checkinOff.status, 200);
        const checkinOffJson = (await checkinOff.json()) as { task: types.ControlTask };
        assert.equal(checkinOffJson.task.checkIns?.includes('2026-11-20') ?? false, false);
        assert.equal(checkinOffJson.task.checkIns?.length, 1);
      } finally {
        await serverOne.close();
      }

      //M 确认无残留 .tmp 文件且重启全新 Store 与 Server 后数据真持久化。
      const filesInDir = fs.readdirSync(tempDir);
      assert.equal(filesInDir.includes('control-plane-tasks.json'), true);
      assert.equal(
        filesInDir.some((fileName) => fileName.includes('.tmp.')),
        false,
      );

      const storeTwo = new taskStoreMod.TaskStore(tempDir);
      const serverTwo = new serverMod.WorkbenchServer(storeTwo, {
        host: '127.0.0.1',
        port: 0,
        token: 'wb-secret-01',
        dataDirName: path.basename(tempDir),
      });
      const listenTwo = await serverTwo.start();
      const baseUrlTwo = `http://${listenTwo.host}:${String(listenTwo.port)}`;
      try {
        const listRes = await fetch(`${baseUrlTwo}/api/workbench/tasks`);
        assert.equal(listRes.status, 200);
        const listJson = (await listRes.json()) as types.TaskBoardSnapshot;
        assert.equal(listJson.tasks.length, 2);
        const reloadedTask = listJson.tasks.find((taskEntry) => taskEntry.id === createdIds.mainId);
        assert.equal(reloadedTask?.title, '完成清单版前后端闭环');
        assert.equal(typeof listJson.pendingWaitMsById[createdIds.mainId], 'number');

        //M 验证 DELETE 硬删除。
        const delRes = await fetch(`${baseUrlTwo}/api/workbench/tasks/${createdIds.habitId}`, { method: 'DELETE' });
        assert.equal(delRes.status, 200);
        const afterDelRes = await fetch(`${baseUrlTwo}/api/workbench/tasks`);
        const afterDelJson = (await afterDelRes.json()) as types.TaskBoardSnapshot;
        assert.equal(afterDelJson.tasks.length, 1);
      } finally {
        await serverTwo.close();
      }
    });
  });

  void test.it('409 占坑防撞锁拦截与释放恢复', { timeout: 25_000 }, async () => {
    await withTempDataDir(async (tempDir) => {
      const store = new taskStoreMod.TaskStore(tempDir);
      const server = new serverMod.WorkbenchServer(store, {
        host: '127.0.0.1',
        port: 0,
        token: 'lock-test-token',
        dataDirName: path.basename(tempDir),
      });
      const listenInfo = await server.start();
      const baseUrl = `http://${listenInfo.host}:${String(listenInfo.port)}`;
      try {
        const taskARes = await fetch(`${baseUrl}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '任务 A 占用 repo:jimubots',
            status: 'running',
            owner: '韩信',
            lockTags: ['repo:jimubots', 'port:30184'],
          }),
        });
        assert.equal(taskARes.status, 200);
        const taskAJson = (await taskARes.json()) as { task: types.ControlTask };

        //G 直接创建带冲突锁且 status='running' 的任务 B 必须被 409 拦截。
        const conflictCreateRes = await fetch(`${baseUrl}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '任务 B 尝试直接抢锁',
            status: 'running',
            owner: '哈基米',
            lockTags: ['repo:jimubots'],
          }),
        });
        assert.equal(conflictCreateRes.status, 409);
        const conflictBody = (await conflictCreateRes.json()) as {
          ok: boolean;                              /** 请求成功标记 */
          conflicts: types.LockConflictDetail[];    /** 冲突明细列表 */
        };
        assert.equal(conflictBody.ok, false);
        assert.equal(conflictBody.conflicts[0]?.lockTag, 'repo:jimubots');
        assert.equal(conflictBody.conflicts[0]?.taskId, taskAJson.task.id);

        //M 任务 B 以 ready 入池，再尝试切换 running 同样返回 409。
        const readyBRes = await fetch(`${baseUrl}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '任务 B 排队等待',
            status: 'ready',
            owner: '哈基米',
            lockTags: ['repo:jimubots'],
          }),
        });
        assert.equal(readyBRes.status, 200);
        const readyBJson = (await readyBRes.json()) as { task: types.ControlTask };

        const patchBConflict = await fetch(`${baseUrl}/api/workbench/tasks/${readyBJson.task.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'running' }),
        });
        assert.equal(patchBConflict.status, 409);

        //M 释放任务 A 为 done 后，任务 B 顺利切入 running。
        const releaseARes = await fetch(`${baseUrl}/api/workbench/tasks/${taskAJson.task.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'done' }),
        });
        assert.equal(releaseARes.status, 200);

        const patchBOk = await fetch(`${baseUrl}/api/workbench/tasks/${readyBJson.task.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'running' }),
        });
        assert.equal(patchBOk.status, 200);
      } finally {
        await server.close();
      }
    });
  });

  void test.it('多维筛选（status/list/quadrant/priority/tag/q）与只读导入副本', { timeout: 25_000 }, async () => {
    await withTempDataDir(async (tempDir) => {
      const store = new taskStoreMod.TaskStore(tempDir);
      store.createTask({
        title: '核心 P0 紧急修复',
        status: 'pending_decision',
        priority: 'P0',
        list: '工作任务',
        quadrant: 'q1',
        tags: ['紧急', '后端'],
        owner: '韩信',
      });
      store.createTask({
        title: '前端 Markdown 渲染优化',
        status: 'running',
        priority: 'P1',
        list: '工作任务',
        quadrant: 'q2',
        tags: ['前端', 'UI'],
        owner: '哈基米',
      });
      store.createTask({
        title: '每日拉伸打卡',
        status: 'ready',
        priority: 'P2',
        list: '日常习惯',
        quadrant: 'q4',
        kind: 'habit',
        tags: ['健康'],
      });

      const server = new serverMod.WorkbenchServer(store, {
        host: '127.0.0.1',
        port: 0,
        token: 'filter-token',
        dataDirName: path.basename(tempDir),
      });
      const listenInfo = await server.start();
      const baseUrl = `http://${listenInfo.host}:${String(listenInfo.port)}`;
      try {
        const byStatus = await fetch(`${baseUrl}/api/workbench/tasks?status=pending_decision`);
        const byStatusJson = (await byStatus.json()) as types.TaskBoardSnapshot;
        assert.equal(byStatusJson.tasks.length, 1);
        assert.equal(byStatusJson.tasks[0]?.priority, 'P0');

        const byList = await fetch(`${baseUrl}/api/workbench/tasks?list=${encodeURIComponent('日常习惯')}`);
        const byListJson = (await byList.json()) as types.TaskBoardSnapshot;
        assert.equal(byListJson.tasks.length, 1);
        assert.equal(byListJson.tasks[0]?.title, '每日拉伸打卡');

        const byQuad = await fetch(`${baseUrl}/api/workbench/tasks?quadrant=q2`);
        const byQuadJson = (await byQuad.json()) as types.TaskBoardSnapshot;
        assert.equal(byQuadJson.tasks.length, 1);
        assert.equal(byQuadJson.tasks[0]?.owner, '哈基米');

        const byTagAndQ = await fetch(
          `${baseUrl}/api/workbench/tasks?tag=${encodeURIComponent('前端')}&q=Markdown`,
        );
        const byTagAndQJson = (await byTagAndQ.json()) as types.TaskBoardSnapshot;
        assert.equal(byTagAndQJson.tasks.length, 1);

        //M 准备只读源 JSON 文件，验证导入后源文件零修改、新数据合并入库（含 checkins 小写兼容）。
        const sourceJsonPath = path.join(tempDir, 'readonly-source.json');
        const sourceContent = JSON.stringify({
          version: 1,
          revision: 99,
          tasks: [
            {
              id: 'imported-1',
              title: '只读导入的历史任务',
              summary: '来自只读快照',
              status: 'ready',
              priority: 'P1',
              owner: 'central',
              lockTags: [],
              checkins: ['2026-11-23'],
            },
          ],
        });
        fs.writeFileSync(sourceJsonPath, sourceContent, 'utf8');

        const importRes = await fetch(`${baseUrl}/api/workbench/import-file`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filePath: sourceJsonPath, mode: 'merge' }),
        });
        assert.equal(importRes.status, 200);
        const importedTask = store.getTask('imported-1');
        assert.equal(importedTask?.title, '只读导入的历史任务');
        assert.deepEqual(importedTask?.checkIns, ['2026-11-23']);
        assert.equal(fs.readFileSync(sourceJsonPath, 'utf8'), sourceContent);
      } finally {
        await server.close();
      }
    });
  });

  void test.it('SEC-01 远端无令牌 401 鉴权防护（含伪造 X-Forwarded-For）', { timeout: 25_000 }, async () => {
    await withTempDataDir(async (tempDir) => {
      const store = new taskStoreMod.TaskStore(tempDir);
      const server = new serverMod.WorkbenchServer(store, {
        host: '127.0.0.1',
        port: 0,
        token: 'strong-workbench-token-888',
        dataDirName: path.basename(tempDir),
      });
      const app = server.getFastify();
      try {
        const remoteNoToken = await app.inject({
          method: 'GET',
          url: '/api/workbench/tasks',
          remoteAddress: '198.51.100.42',
        });
        assert.equal(remoteNoToken.statusCode, 401);

        const spoofedHeader = await app.inject({
          method: 'POST',
          url: '/api/workbench/tasks',
          remoteAddress: '198.51.100.42',
          headers: { 'x-forwarded-for': '127.0.0.1' },
          payload: { title: '伪造本机 IP 绕过测试' },
        });
        assert.equal(spoofedHeader.statusCode, 401);

        const wrongToken = await app.inject({
          method: 'GET',
          url: '/api/workbench/tasks',
          remoteAddress: '198.51.100.42',
          headers: { authorization: 'Bearer wrong-token' },
        });
        assert.equal(wrongToken.statusCode, 401);

        const validRemote = await app.inject({
          method: 'GET',
          url: '/api/workbench/tasks',
          remoteAddress: '198.51.100.42',
          headers: { authorization: 'Bearer strong-workbench-token-888' },
        });
        assert.equal(validRemote.statusCode, 200);

        const localNoToken = await app.inject({
          method: 'GET',
          url: '/api/workbench/tasks',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(localNoToken.statusCode, 200);
      } finally {
        await server.close();
      }
    });
  });

  void test.it('静态首页 GET / 返回 200 HTML 与 JS/CSS 资源 + CLI version 输出', { timeout: 30_000 }, async () => {
    assert.equal(fs.existsSync(path.join(DIST_WEB_DIR, 'index.html')), true);
    const versionExitCode = await mainMod.runWorkbenchMain(['version']);
    assert.equal(versionExitCode, 0);

    await withTempDataDir(async (tempDir) => {
      const store = new taskStoreMod.TaskStore(tempDir);
      const server = new serverMod.WorkbenchServer(store, {
        host: '127.0.0.1',
        port: 0,
        token: '',
        dataDirName: path.basename(tempDir),
        webDistDir: DIST_WEB_DIR,
      });
      const listenInfo = await server.start();
      const baseUrl = `http://${listenInfo.host}:${String(listenInfo.port)}`;
      try {
        const healthRes = await fetch(`${baseUrl}/api/workbench/health`);
        assert.equal(healthRes.status, 200);
        const healthJson = (await healthRes.json()) as { ok: boolean; service: string };
        assert.equal(healthJson.ok, true);
        assert.equal(healthJson.service, 'jimubots-workbench');

        const htmlRes = await fetch(`${baseUrl}/`);
        assert.equal(htmlRes.status, 200);
        assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/u);
        const htmlBody = await htmlRes.text();
        assert.match(htmlBody, /积木AI工作台 · 清单版/u);
        assert.match(htmlBody, /id="root"/u);

        const scriptMatch = /<script[^>]+src="\.\/([^"]+\.js)"/u.exec(htmlBody);
        assert.notEqual(scriptMatch, null);
        const jsAssetPath = scriptMatch?.[1] ?? '';
        const jsAssetRes = await fetch(`${baseUrl}/${jsAssetPath}`);
        assert.equal(jsAssetRes.status, 200);
        assert.match(jsAssetRes.headers.get('content-type') ?? '', /javascript/u);
        const jsText = await jsAssetRes.text();
        assert.equal(jsText.length > 1000, true);

        const cssMatch = /<link[^>]+href="\.\/([^"]+\.css)"/u.exec(htmlBody);
        assert.notEqual(cssMatch, null);
        const cssAssetPath = cssMatch?.[1] ?? '';
        const cssAssetRes = await fetch(`${baseUrl}/${cssAssetPath}`);
        assert.equal(cssAssetRes.status, 200);
        assert.match(cssAssetRes.headers.get('content-type') ?? '', /text\/css/u);
      } finally {
        await server.close();
      }
    });
  });

  void test.it(
    '默认监听 127.0.0.1:30184 + 100% 相对路径与 /workbench/ 子路径反代 0-404 兼容',
    { timeout: 30_000 },
    async () => {
      //G 确认默认服务死锁本机回环 127.0.0.1:30184，绝不监听 0.0.0.0 触发防火墙弹窗。
      assert.equal(serverMod.DEFAULT_WORKBENCH_HOST, '127.0.0.1');
      assert.equal(serverMod.DEFAULT_WORKBENCH_PORT, 30184);
      const defaultCli = mainMod.parseWorkbenchCliArgs(['serve']);
      assert.equal(defaultCli.host, '127.0.0.1');
      assert.equal(defaultCli.port, 30184);

      //M 验证相对 API 前缀解析与子路径反代识别。
      assert.equal(webUtils.resolveWorkbenchApiBase('/'), './api/workbench');
      assert.equal(webUtils.resolveWorkbenchApiBase('/index.html'), './api/workbench');
      assert.equal(webUtils.resolveWorkbenchApiBase('/workbench/'), './api/workbench');
      assert.equal(webUtils.resolveWorkbenchApiBase('/workbench/index.html'), './api/workbench');
      assert.equal(webUtils.resolveWorkbenchApiBase('/workbench'), '/workbench/api/workbench');

      assert.equal(webUtils.isWorkbenchSubpathMounted('/'), false);
      assert.equal(webUtils.isWorkbenchSubpathMounted('/index.html'), false);
      assert.equal(webUtils.isWorkbenchSubpathMounted('/workbench/'), true);
      assert.equal(webUtils.isWorkbenchSubpathMounted('/workbench/index.html'), true);
      assert.equal(webUtils.isWorkbenchSubpathMounted('/workbench'), true);
      assert.equal(webUtils.getBackToChatHref(), '../');

      await withTempDataDir(async (tempDir) => {
        const store = new taskStoreMod.TaskStore(tempDir);
        store.createTask({ title: '子路径反代兼容验证任务', priority: 'P0', status: 'pending_decision' });
        const server = new serverMod.WorkbenchServer(store, {
          host: '127.0.0.1',
          port: 0,
          token: '',
          dataDirName: path.basename(tempDir),
          webDistDir: DIST_WEB_DIR,
        });
        const listenInfo = await server.start();
        const baseUrl = `http://${listenInfo.host}:${String(listenInfo.port)}`;
        try {
          //M 无尾斜杠访问 /workbench 时应自动重定向至 /workbench/ 并保留查询参数。
          const redirectRes = await fetch(`${baseUrl}/workbench?token=demo`, { redirect: 'manual' });
          assert.equal(redirectRes.status, 302);
          assert.equal(redirectRes.headers.get('location'), '/workbench/?token=demo');

          //M 验证 /workbench/ 首页 HTML 绝不包含 <base href="/">，且静态资源与接口全部 200。
          const htmlRes = await fetch(`${baseUrl}/workbench/`);
          assert.equal(htmlRes.status, 200);
          const htmlBody = await htmlRes.text();
          assert.equal(htmlBody.includes('<base href="/"'), false);
          assert.match(htmlBody, /积木AI工作台 · 清单版 v0\.8/u);

          const scriptMatch = /<script[^>]+src="\.\/([^"]+\.js)"/u.exec(htmlBody);
          assert.notEqual(scriptMatch, null);
          const jsAssetPath = scriptMatch?.[1] ?? '';
          const jsAssetRes = await fetch(`${baseUrl}/workbench/${jsAssetPath}`);
          assert.equal(jsAssetRes.status, 200);
          const jsText = await jsAssetRes.text();
          assert.equal(jsText.includes('积木AI工作台 · 清单版 v0.8'), true);
          assert.equal(jsText.includes('返回聊天 v0.8'), true);
          assert.equal(jsText.includes('./api/workbench'), true);

          const cssMatch = /<link[^>]+href="\.\/([^"]+\.css)"/u.exec(htmlBody);
          assert.notEqual(cssMatch, null);
          const cssAssetPath = cssMatch?.[1] ?? '';
          const cssAssetRes = await fetch(`${baseUrl}/workbench/${cssAssetPath}`);
          assert.equal(cssAssetRes.status, 200);

          const subHealthRes = await fetch(`${baseUrl}/workbench/api/workbench/health`);
          assert.equal(subHealthRes.status, 200);
          const subTasksRes = await fetch(`${baseUrl}/workbench/api/workbench/tasks`);
          assert.equal(subTasksRes.status, 200);
          const subTasksJson = (await subTasksRes.json()) as types.TaskBoardSnapshot;
          assert.equal(subTasksJson.tasks.length, 1);
          assert.equal(subTasksJson.tasks[0]?.title, '子路径反代兼容验证任务');

          //M 验证前端构建产物包含统一 tasks 领域语义筛选与抽屉文案，且兼容 /v8/workbench/。
          assert.equal(jsText.includes('我的清单 (human)'), true);
          assert.equal(jsText.includes('AI 任务 (bot)'), true);
          assert.equal(jsText.includes('仅人工确认'), true);
          assert.equal(jsText.includes('同步主库'), true);
          assert.equal(webUtils.isWorkbenchSubpathMounted('/v8/workbench/'), true);
          assert.equal(webUtils.resolveWorkbenchApiBase('/v8/workbench/'), './api/workbench');
        } finally {
          await server.close();
        }
      });
    },
  );

  void test.it(
    '统一 tasks 语义读写、一致性校验、executor/patrol/humanOnly 筛选与纯函数过滤',
    { timeout: 25_000 },
    async () => {
      await withTempDataDir(async (tempDir) => {
        const storeOne = new taskStoreMod.TaskStore(tempDir);
        const serverOne = new serverMod.WorkbenchServer(storeOne, {
          host: '127.0.0.1',
          port: 0,
          token: 'unified-fields-token',
          dataDirName: path.basename(tempDir),
        });
        const listenOne = await serverOne.start();
        const baseUrl = `http://${listenOne.host}:${String(listenOne.port)}`;
        try {
          //M 1. 默认创建应落为 executor='human', patrol='none', humanOnly=false。
          const defRes = await fetch(`${baseUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: '默认个人待办任务' }),
          });
          assert.equal(defRes.status, 200);
          const defJson = (await defRes.json()) as { task: types.ControlTask };
          assert.equal(defJson.task.executor, 'human');
          assert.equal(defJson.task.patrol, 'none');
          assert.equal(defJson.task.humanOnly, false);
          assert.equal(defJson.task.sessionId, null);
          assert.equal(defJson.task.originSessionId, null);

          //M 2. 创建 AI 自动巡检任务与观察巡检任务并绑定 sessionId/originSessionId。
          const botAutoRes = await fetch(`${baseUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title: 'AI 自动巡检任务',
              executor: 'bot',
              patrol: 'auto',
              sessionId: 'ses-work-001',
              originSessionId: 'ses-front-001',
              lockTags: ['repo:jimubots'],
            }),
          });
          assert.equal(botAutoRes.status, 200);
          const botAutoJson = (await botAutoRes.json()) as { task: types.ControlTask };
          assert.equal(botAutoJson.task.executor, 'bot');
          assert.equal(botAutoJson.task.patrol, 'auto');
          assert.equal(botAutoJson.task.sessionId, 'ses-work-001');
          assert.equal(botAutoJson.task.originSessionId, 'ses-front-001');

          const botWatchRes = await fetch(`${baseUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title: 'AI 观察提醒任务',
              executor: 'bot',
              patrol: 'watch',
            }),
          });
          assert.equal(botWatchRes.status, 200);

          //M 3. 创建仅人工确认任务（humanOnly=true）。
          const humanLockedRes = await fetch(`${baseUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title: '老板亲批付款确认',
              humanOnly: true,
              priority: 'P0',
            }),
          });
          assert.equal(humanLockedRes.status, 200);
          const humanLockedJson = (await humanLockedRes.json()) as { task: types.ControlTask };
          assert.equal(humanLockedJson.task.humanOnly, true);
          assert.equal(humanLockedJson.task.executor, 'human');
          assert.equal(humanLockedJson.task.patrol, 'none');

          //G 4. 非法组合校验：humanOnly=true + executor='bot' 与 human + patrol='auto' 均返回 400。
          const badHumanBot = await fetch(`${baseUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: '非法组合', humanOnly: true, executor: 'bot' }),
          });
          assert.equal(badHumanBot.status, 400);

          const badHumanPatrol = await fetch(`${baseUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: '非法巡检', executor: 'human', patrol: 'auto' }),
          });
          assert.equal(badHumanPatrol.status, 400);

          //M 5. 校验后端多维筛选与统计计数。
          const onlyBotRes = await fetch(`${baseUrl}/api/workbench/tasks?executor=bot`);
          const onlyBotJson = (await onlyBotRes.json()) as types.TaskBoardSnapshot;
          assert.equal(onlyBotJson.tasks.length, 2);
          assert.equal(onlyBotJson.executorCounts.human, 2);
          assert.equal(onlyBotJson.executorCounts.bot, 2);
          assert.equal(onlyBotJson.humanOnlyCount, 1);

          const onlyHumanRes = await fetch(`${baseUrl}/api/workbench/tasks?executor=human`);
          const onlyHumanJson = (await onlyHumanRes.json()) as types.TaskBoardSnapshot;
          assert.equal(onlyHumanJson.tasks.length, 2);

          const onlyAutoRes = await fetch(`${baseUrl}/api/workbench/tasks?patrol=auto`);
          const onlyAutoJson = (await onlyAutoRes.json()) as types.TaskBoardSnapshot;
          assert.equal(onlyAutoJson.tasks.length, 1);
          assert.equal(onlyAutoJson.tasks[0]?.title, 'AI 自动巡检任务');

          const onlyLockedRes = await fetch(`${baseUrl}/api/workbench/tasks?humanOnly=true`);
          const onlyLockedJson = (await onlyLockedRes.json()) as types.TaskBoardSnapshot;
          assert.equal(onlyLockedJson.tasks.length, 1);
          assert.equal(onlyLockedJson.tasks[0]?.title, '老板亲批付款确认');

          const bySessionRes = await fetch(`${baseUrl}/api/workbench/tasks?sessionId=ses-work-001`);
          const bySessionJson = (await bySessionRes.json()) as types.TaskBoardSnapshot;
          assert.equal(bySessionJson.tasks.length, 1);

          //M 6. 验证前端纯函数胶囊过滤与计数逻辑。
          const allSnapRes = await fetch(`${baseUrl}/api/workbench/tasks`);
          const allSnap = (await allSnapRes.json()) as types.TaskBoardSnapshot;
          const allScope: webTypes.WorkbenchScope = { kind: 'smart', key: 'all' };
          const pillCounts = webUtils.countTasksByExecutor(allSnap.tasks, allScope, '', 'all');
          assert.equal(pillCounts.all, 4);
          assert.equal(pillCounts.human, 2);
          assert.equal(pillCounts.bot, 2);

          const botFiltered = allSnap.tasks.filter((entry) =>
            webUtils.matchesWorkbenchViewFilter(entry, allScope, '', 'all', 'bot'),
          );
          assert.equal(botFiltered.length, 2);
        } finally {
          await serverOne.close();
        }

        //M 7. 重启全新 TaskStore，验证磁盘真持久化完整保留所有统一字段。
        const storeTwo = new taskStoreMod.TaskStore(tempDir);
        const reloadedSnap = storeTwo.listTasks();
        assert.equal(reloadedSnap.tasks.length, 4);
        const reloadedBot = reloadedSnap.tasks.find((entry) => entry.title === 'AI 自动巡检任务');
        assert.equal(reloadedBot?.executor, 'bot');
        assert.equal(reloadedBot?.patrol, 'auto');
        assert.equal(reloadedBot?.sessionId, 'ses-work-001');
        assert.equal(reloadedBot?.originSessionId, 'ses-front-001');
      });
    },
  );

  void test.it('humanOnly === true 强制 403 拦截 AI/bot 执行器请求头越权操作', { timeout: 25_000 }, async () => {
    await withTempDataDir(async (tempDir) => {
      const store = new taskStoreMod.TaskStore(tempDir);
      const server = new serverMod.WorkbenchServer(store, {
        host: '127.0.0.1',
        port: 0,
        token: 'guard-test-token',
        dataDirName: path.basename(tempDir),
      });
      const listenInfo = await server.start();
      const baseUrl = `http://${listenInfo.host}:${String(listenInfo.port)}`;
      try {
        const lockedCreate = await fetch(`${baseUrl}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '仅人工私密财务确认',
            humanOnly: true,
            kind: 'habit',
          }),
        });
        assert.equal(lockedCreate.status, 200);
        const lockedId = ((await lockedCreate.json()) as { task: types.ControlTask }).task.id;

        const botCreate = await fetch(`${baseUrl}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'AI 可执行常规任务',
            executor: 'bot',
            patrol: 'auto',
            humanOnly: false,
          }),
        });
        assert.equal(botCreate.status, 200);
        const botId = ((await botCreate.json()) as { task: types.ControlTask }).task.id;

        //G 1. AI/bot 请求头尝试修改、代点完成、打卡、追加事件或删除 humanOnly 任务必须全部 403 拦截。
        const botPatch = await fetch(`${baseUrl}/api/workbench/tasks/${lockedId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'x-executor': 'bot' },
          body: JSON.stringify({ status: 'done', actor: 'human' }),
        });
        assert.equal(botPatch.status, 403);
        const botPatchJson = (await botPatch.json()) as { ok: boolean; code: string };
        assert.equal(botPatchJson.ok, false);
        assert.equal(botPatchJson.code, 'HUMAN_ONLY_GUARD');

        const agentEvent = await fetch(`${baseUrl}/api/workbench/tasks/${lockedId}/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-actor': 'ai' },
          body: JSON.stringify({ kind: 'note', text: 'AI 越权备注' }),
        });
        assert.equal(agentEvent.status, 403);

        const patrolCheckin = await fetch(`${baseUrl}/api/workbench/tasks/${lockedId}/checkin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-task-actor': 'patrol' },
          body: JSON.stringify({ date: '2026-11-24' }),
        });
        assert.equal(patrolCheckin.status, 403);

        const botDelete = await fetch(`${baseUrl}/api/workbench/tasks/${lockedId}`, {
          method: 'DELETE',
          headers: { 'x-jimu-executor': 'bot' },
        });
        assert.equal(botDelete.status, 403);

        //G 2. AI 请求头禁止直接创建处于 done 或 running 的 humanOnly 任务。
        const botCreateDoneLocked = await fetch(`${baseUrl}/api/workbench/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-executor': 'bot' },
          body: JSON.stringify({ title: 'AI 伪造已完成个人任务', humanOnly: true, status: 'done' }),
        });
        assert.equal(botCreateDoneLocked.status, 403);

        //M 3. 确认被拦任务状态未被污染，且 AI 可正常修改自己的 bot 任务。
        assert.equal(store.getTask(lockedId)?.status, 'ready');
        const botUpdateOwn = await fetch(`${baseUrl}/api/workbench/tasks/${botId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'x-executor': 'bot' },
          body: JSON.stringify({ status: 'running', owner: 'hanxin' }),
        });
        assert.equal(botUpdateOwn.status, 200);

        //M 4. 人类本人（无 AI 请求头）可正常完成 humanOnly 任务并打卡。
        const humanPatch = await fetch(`${baseUrl}/api/workbench/tasks/${lockedId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'done' }),
        });
        assert.equal(humanPatch.status, 200);
        assert.equal(store.getTask(lockedId)?.status, 'done');
      } finally {
        await server.close();
      }
    });
  });

  void test.it(
    '主库同步桥接 POST /api/workbench/sync-main-tasks（在线双向同步 + 离线平滑降级零报错 + 启动探测）',
    { timeout: 30_000 },
    async () => {
      await withTempDataDir(async (tempDir) => {
        //M 1. 先探测离线端口（先占后关获取未监听端口），验证离线同步平滑降级零报错。
        const probeApp = fastifyMod.fastify({ logger: false });
        await probeApp.listen({ host: '127.0.0.1', port: 0 });
        const closedAddr = probeApp.server.address();
        let unusedPort = 39999;
        if (closedAddr !== null && typeof closedAddr !== 'string') {
          unusedPort = closedAddr.port;
        }
        await probeApp.close();
        const offlineMainUrl = `http://127.0.0.1:${String(unusedPort)}/api/tasks`;

        const offlineStore = new taskStoreMod.TaskStore(tempDir);
        const offlineServer = new serverMod.WorkbenchServer(offlineStore, {
          host: '127.0.0.1',
          port: 0,
          token: '',
          dataDirName: path.basename(tempDir),
          mainApiUrl: offlineMainUrl,
        });
        const offlineListen = await offlineServer.start();
        const offlineWbUrl = `http://${offlineListen.host}:${String(offlineListen.port)}`;
        try {
          const offlineSyncRes = await fetch(`${offlineWbUrl}/api/workbench/sync-main-tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          assert.equal(offlineSyncRes.status, 200);
          const offlineSyncJson = (await offlineSyncRes.json()) as types.SyncMainTasksResult;
          assert.equal(offlineSyncJson.ok, true);
          assert.equal(offlineSyncJson.online, false);
          assert.equal(offlineSyncJson.synced, false);

          //M 离线时工作台本地 CRUD 正常落盘无异常。
          const localCreateRes = await fetch(`${offlineWbUrl}/api/workbench/tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id: 'local-wb-1',
              title: '本地离线创建任务',
              executor: 'bot',
              patrol: 'watch',
              lockTags: ['local:lock'],
            }),
          });
          assert.equal(localCreateRes.status, 200);
        } finally {
          await offlineServer.close();
        }

        //M 2. 拉起模拟主服务 /api/tasks + /api/tasks/import，验证在线双向同步与启动探测。
        const mainTasksMap = new Map<string, Record<string, unknown>>([
          [
            'main-bot-1',
            {
              id: 'main-bot-1',
              title: '主库 AI 巡检任务',
              description: '来自 jimubots.db 的统一任务',
              status: 'doing',
              priority: 0,
              executor: 'bot',
              patrol: 'auto',
              owner: 'hanxin',
              workspace: 'jimubots',
              sessionId: 'ses-main-01',
              originSessionId: 'ses-origin-00',
              lockTags: ['repo:main'],
              tags: ['主库'],
              humanOnly: false,
              resultSummary: '',
              meta: { list: '工作任务', quadrant: 'q1' },
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_050_000,
              completedAt: null,
            },
          ],
          [
            'main-human-1',
            {
              id: 'main-human-1',
              title: '主库仅人工个人待办',
              description: '',
              status: 'todo',
              priority: 1,
              executor: 'human',
              patrol: 'none',
              owner: 'boss',
              workspace: '',
              sessionId: null,
              originSessionId: null,
              lockTags: [],
              tags: ['私人'],
              humanOnly: true,
              resultSummary: '',
              meta: { list: '个人备忘', quadrant: 'q2' },
              createdAt: 1_700_000_010_000,
              updatedAt: 1_700_000_020_000,
              completedAt: null,
            },
          ],
        ]);

        const mockMainApp = fastifyMod.fastify({ logger: false });
        mockMainApp.get('/api/tasks', async () => {
          return {
            ok: true,
            count: mainTasksMap.size,
            tasks: Array.from(mainTasksMap.values()),
          };
        });
        mockMainApp.post('/api/tasks/import', async (req) => {
          const bodyObj = (req.body ?? {}) as { tasks?: Array<Record<string, unknown>> };
          const incoming = bodyObj.tasks ?? [];
          for (const entry of incoming) {
            if (typeof entry.id === 'string') {
              mainTasksMap.set(entry.id, entry);
            }
          }
          return { ok: true, importedCount: incoming.length };
        });

        await mockMainApp.listen({ host: '127.0.0.1', port: 0 });
        const mainAddr = mockMainApp.server.address();
        assert.notEqual(mainAddr, null);
        assert.notEqual(typeof mainAddr, 'string');
        const mainPort = (mainAddr as { port: number }).port;
        const onlineMainApiUrl = `http://127.0.0.1:${String(mainPort)}/api/tasks`;

        const onlineStore = new taskStoreMod.TaskStore(tempDir);
        const onlineServer = new serverMod.WorkbenchServer(onlineStore, {
          host: '127.0.0.1',
          port: 0,
          token: '',
          dataDirName: path.basename(tempDir),
          mainApiUrl: onlineMainApiUrl,
        });
        const onlineListen = await onlineServer.start();
        const onlineWbUrl = `http://${onlineListen.host}:${String(onlineListen.port)}`;
        try {
          const syncRes = await fetch(`${onlineWbUrl}/api/workbench/sync-main-tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ direction: 'both' }),
          });
          assert.equal(syncRes.status, 200);
          const syncJson = (await syncRes.json()) as types.SyncMainTasksResult;
          assert.equal(syncJson.ok, true);
          assert.equal(syncJson.online, true);
          assert.equal(syncJson.synced, true);
          assert.equal(syncJson.pulledCount, 2);
          assert.equal(syncJson.pushedCount, 1);

          //M 校验主库任务字段完整同步到工作台。
          const pulledBot = onlineStore.getTask('main-bot-1');
          assert.equal(pulledBot?.status, 'running');
          assert.equal(pulledBot?.priority, 'P0');
          assert.equal(pulledBot?.executor, 'bot');
          assert.equal(pulledBot?.patrol, 'auto');
          assert.equal(pulledBot?.humanOnly, false);
          assert.deepEqual(pulledBot?.lockTags, ['repo:main']);
          assert.equal(pulledBot?.sessionId, 'ses-main-01');
          assert.equal(pulledBot?.originSessionId, 'ses-origin-00');

          const pulledHuman = onlineStore.getTask('main-human-1');
          assert.equal(pulledHuman?.humanOnly, true);
          assert.equal(pulledHuman?.executor, 'human');
          assert.equal(pulledHuman?.list, '个人备忘');

          //M 校验工作台本地任务已推送回主库且完整携带 executor/patrol/lockTags。
          const pushedToMain = mainTasksMap.get('local-wb-1');
          assert.notEqual(pushedToMain, undefined);
          assert.equal(pushedToMain?.executor, 'bot');
          assert.equal(pushedToMain?.patrol, 'watch');
          assert.deepEqual(pushedToMain?.lockTags, ['local:lock']);

          //M 校验重复同步幂等性（无变更时拉取与推送均为 0）。
          const secondSyncRes = await fetch(`${onlineWbUrl}/api/workbench/sync-main-tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          const secondSyncJson = (await secondSyncRes.json()) as types.SyncMainTasksResult;
          assert.equal(secondSyncJson.pulledCount, 0);
          assert.equal(secondSyncJson.pushedCount, 0);
        } finally {
          await onlineServer.close();
        }

        //M 3. 验证 runWorkbenchMain 启动时通过 --main-api 自动探测并同步主库任务，退出信号正常关闭。
        const bootDir = path.join(tempDir, 'boot-sync-data');
        const abortCtrl = new AbortController();
        const bootPromise = mainMod.runWorkbenchMain(
          ['serve', '--data', bootDir, '--port', '0', '--main-api', onlineMainApiUrl],
          {
            signal: abortCtrl.signal,
            webDistDir: DIST_WEB_DIR,
            onStarted: () => {
              abortCtrl.abort();
            },
          },
        );
        const exitCode = await bootPromise;
        assert.equal(exitCode, 0);
        const bootedStore = new taskStoreMod.TaskStore(bootDir);
        assert.equal(bootedStore.getTask('main-bot-1')?.executor, 'bot');
        assert.equal(bootedStore.getTask('main-human-1')?.humanOnly, true);

        await mockMainApp.close();
      });
    },
  );
});
