/**
 * Stage 4 Phase 2 统一任务底座（tasks 插件）全量自动化测试：
 * 1. 双驱动 Drizzle Schema（SQLite + MySQL）与 DDL 导出核验；
 * 2. `#762` schema_version 守卫（空库初始化、同版本重启不覆写、缺失/错版本 Fail-Fast 零篡改）；
 * 3. CRUD、多维检索过滤（executor/status/patrol/workspace/owner/query）与重启持久化；
 * 4. 409 lockTags 互斥锁冲突拦截与 releaseLock 释放后成功认领（防 130/132 双中控撞车）；
 * 5. humanOnly / executor='human' 服务侧 + 工具侧（task_list/task_create/task_update）硬拦截；
 * 6. 零 Token 纯代码巡检预筛 findDuePatrolCandidates（零模型调用、零空跑写库）；
 * 7. v0.7 control-plane-tasks.json 一次性无损幂等导入（跳过已存在 ID、只读不改源文件）；
 * 8. SEC-01 远端未鉴权 401（含伪造 X-Forwarded-For）+ Bearer 放行与全量 REST 路由端到端闭环。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as dbDriver from '../src/plugins/db/drivers/DbDriver.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as dbSchema from '../src/plugins/db/Schema.ts';
import * as tasksPlugin from '../src/plugins/ctlist/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 构造 Stage 4 tasks 插件隔离测试配置 YAML。 */
function buildStage4ConfigYaml(token = ''): string {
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
    'bots:',
    '  - id: alpha',
    '    name: 任务测试机',
    '    model: mock/echo',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  ].join('\n');
}

/** 构造已装配好 tasks 插件与可选 Fastify HTTP 服务的测试环境（不修改 plugins/Index.ts）。 */
async function createTasksTestApp(options: {
  readonly dataDir: string;
  readonly token?: string;
  readonly startHttp?: boolean;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildStage4ConfigYaml(options.token ?? ''),
    startHttp: false,
  });

  try {
    await jimu.ctx.plugin(pluginsIndex.getPlugin('ctlist')!);
    let httpServer: serverMod.JimuHttpServer | undefined;
    if (options.startHttp === true) {
      const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
      httpServer = new serverMod.JimuHttpServer(serveOptions);
      await jimu.ctx.serial('http/register', httpServer);
      await httpServer.start();
    }

    return {
      jimu,
      httpServer,
      async close(): Promise<void> {
        if (httpServer !== undefined) {
          await httpServer.close();
        }
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
}

/** 只读检查 SQLite 数据库中 schema_version 与 tasks 物理表列信息（绝不修改旧库）。 */
async function inspectTasksDbReadonly(dbPath: string): Promise<{
  readonly hasSchemaVersion: boolean;
  readonly hasTasksTable: boolean;
  readonly taskCols: string[];
  readonly schemaVersionRows: Array<{ component: string; version: number; updated_at: number }>;
}> {
  const roDrv = sqliteDriverMod.createSqliteDriver({
    dialect: 'sqlite',
    location: dbPath,
    readonly: true,
  });
  try {
    const hasSchemaVersion = await roDrv.tableExists('schema_version');
    const hasTasksTable = await roDrv.tableExists('tasks');
    let taskCols: string[] = [];
    if (hasTasksTable) {
      const colRows = await roDrv.query<{ name: string }>('PRAGMA table_info(`tasks`);');
      taskCols = colRows.map((colRow) => colRow.name);
    }
    let schemaVersionRows: Array<{ component: string; version: number; updated_at: number }> = [];
    if (hasSchemaVersion) {
      schemaVersionRows = await roDrv.query<{ component: string; version: number; updated_at: number }>(
        'SELECT component, version, updated_at FROM `schema_version` ORDER BY component;',
      );
    }
    return { hasSchemaVersion, hasTasksTable, taskCols, schemaVersionRows };
  } finally {
    await roDrv.close();
  }
}

void test.describe('Stage 4 Phase 2：统一任务底座（tasks 插件）', () => {
  void test.it('1. 双驱动 Drizzle Schema（SQLite + MySQL）与 TASKS_LATEST_DDL 导出完整对齐', () => {
    assert.equal(tasksPlugin.TASKS_SCHEMA_COMPONENT, 'tasks');
    assert.equal(tasksPlugin.TASKS_SCHEMA_VERSION, 1);
    assert.equal(tasksPlugin.tasksTable.tableName, 'tasks');

    const expectedPhysicalCols = [
      'id',
      'title',
      'description',
      'status',
      'priority',
      'executor',
      'patrol',
      'owner',
      'workspace',
      'session_id',
      'origin_session_id',
      'lock_tags_json',
      'tags_json',
      'due_at',
      'remind_at',
      'human_only',
      'pinned_entry',
      'target_agent',
      'links_json',
      'result_summary',
      'meta_json',
      'created_at',
      'updated_at',
      'completed_at',
    ];
    const mappedCols = Object.values(tasksPlugin.tasksTable.columns);
    for (const reqCol of expectedPhysicalCols) {
      assert.equal(mappedCols.includes(reqCol), true, `tasksTable 缺少物理列 ${reqCol}`);
    }

    const sqliteOrmCols = Object.keys(tasksPlugin.tasks);
    const mysqlOrmCols = Object.keys(tasksPlugin.tasksMysql);
    for (const jsKey of Object.keys(tasksPlugin.tasksTable.columns)) {
      assert.equal(sqliteOrmCols.includes(jsKey), true, `SQLite Drizzle 缺少字段 ${jsKey}`);
      assert.equal(mysqlOrmCols.includes(jsKey), true, `MySQL Drizzle 缺少字段 ${jsKey}`);
    }

    const sqliteDdl = dbDriver.resolveDialectSql(tasksPlugin.TASKS_LATEST_DDL, 'sqlite');
    const mysqlDdl = dbDriver.resolveDialectSql(tasksPlugin.TASKS_LATEST_DDL, 'mysql');
    assert.match(sqliteDdl, /CREATE TABLE IF NOT EXISTS `tasks`/u);
    assert.match(sqliteDdl, /`human_only` integer NOT NULL DEFAULT 0/u);
    assert.match(sqliteDdl, /`pinned_entry` integer NOT NULL DEFAULT 0/u);
    assert.match(sqliteDdl, /`target_agent` text NOT NULL DEFAULT ''/u);
    assert.match(sqliteDdl, /`links_json` text NOT NULL DEFAULT '\[\]'/u);
    assert.match(sqliteDdl, /`idx_tasks_pinned_agent`/u);
    assert.match(sqliteDdl, /`idx_tasks_status_updated`/u);
    assert.match(mysqlDdl, /`id` VARCHAR\(191\) NOT NULL PRIMARY KEY/u);
    assert.match(mysqlDdl, /`created_at` BIGINT NOT NULL/u);
    assert.match(mysqlDdl, /`human_only` TINYINT\(1\) NOT NULL DEFAULT 0/u);
    assert.match(mysqlDdl, /`pinned_entry` TINYINT\(1\) NOT NULL DEFAULT 0/u);
    assert.match(mysqlDdl, /`target_agent` VARCHAR\(191\) NOT NULL DEFAULT ''/u);
    assert.match(mysqlDdl, /`links_json` LONGTEXT NOT NULL/u);
    assert.match(mysqlDdl, /`idx_tasks_pinned_agent`/u);
    assert.match(mysqlDdl, /`idx_tasks_status_updated`/u);
    assert.equal(mysqlDdl.includes('TEXT PRIMARY KEY'), false);
  });

  void test.it(
    '2. #762 schema_version 守卫：空库建表、同版本重启不改时间戳、老库缺版本/错版本 Fail-Fast',
    { timeout: 60_000 },
    async () => {
    const tmpFresh = testTmp.createTestTempDir('jimu-s4-sv-fresh-');
    const tmpMissing = testTmp.createTestTempDir('jimu-s4-sv-missing-');
    const tmpMismatch = testTmp.createTestTempDir('jimu-s4-sv-mismatch-');

    try {
      //M 2a. 全新空库：自动建表并写入 schema_version(tasks -> v1)。
      let initialUpdatedAt = 0;
      let createdTaskId = '';
      const env1 = await createTasksTestApp({ dataDir: tmpFresh });
      try {
        const ver1 = await env1.jimu.ctx.db.getSchemaVersion('tasks');
        assert.equal(ver1?.version, 1);
        assert.equal((ver1?.updatedAt ?? 0) > 0, true);
        initialUpdatedAt = ver1?.updatedAt ?? 0;

        const created = await env1.jimu.ctx.tasks.createTask({
          title: '验证 schema_version 重启持久',
          executor: 'bot',
          patrol: 'watch',
        });
        createdTaskId = created.id;
      } finally {
        await env1.close();
      }

      //M 2b. 同版本重启：正常放行且不覆写 updated_at。
      const env2 = await createTasksTestApp({ dataDir: tmpFresh });
      try {
        const ver2 = await env2.jimu.ctx.db.getSchemaVersion('tasks');
        assert.equal(ver2?.version, 1);
        assert.equal(ver2?.updatedAt, initialUpdatedAt);

        const reloaded = await env2.jimu.ctx.tasks.getTask({ id: createdTaskId });
        assert.equal(reloaded?.title, '验证 schema_version 重启持久');
      } finally {
        await env2.close();
      }

      //M 2c. 构造已有 tasks 表但缺少 tasks schema_version 记录的老库 -> Fail-Fast 且零篡改。
      const missingApp = await mainMod.createApp({
        dataDir: tmpMissing,
        configYaml: buildStage4ConfigYaml(),
        startHttp: false,
      });
      const missingDbPath = path.join(tmpMissing, 'data', 'jimubots.db');
      try {
        const sqliteDdl = dbDriver.resolveDialectSql(tasksPlugin.TASKS_LATEST_DDL, 'sqlite');
        await missingApp.ctx.db.executeDdl(sqliteDdl);

        let missingErrMsg = '';
        try {
          await missingApp.ctx.plugin(pluginsIndex.getPlugin('ctlist')!);
          assert.fail('预期缺少 tasks schema_version 时必须 Fail-Fast 抛错');
        } catch (err: unknown) {
          missingErrMsg = (err as Error).message;
        }
        assert.match(missingErrMsg, /Fail-Fast/u);
        assert.match(missingErrMsg, /schema_version/u);
        assert.match(missingErrMsg, /Db_Migrate\.ts/u);
      } finally {
        await missingApp.close();
      }

      const afterMissing = await inspectTasksDbReadonly(missingDbPath);
      assert.equal(afterMissing.hasTasksTable, true);
      assert.equal(
        afterMissing.schemaVersionRows.some((row) => row.component === 'tasks'),
        false,
      );

      //M 2d. 构造 schema_version 版本不匹配（tasks -> v9）-> Fail-Fast 且不覆写版本表。
      const mismatchApp = await mainMod.createApp({
        dataDir: tmpMismatch,
        configYaml: buildStage4ConfigYaml(),
        startHttp: false,
      });
      const mismatchDbPath = path.join(tmpMismatch, 'data', 'jimubots.db');
      try {
        const sqliteDdl = dbDriver.resolveDialectSql(tasksPlugin.TASKS_LATEST_DDL, 'sqlite');
        await mismatchApp.ctx.db.executeDdl(sqliteDdl);
        await mismatchApp.ctx.db.upsert(
          dbSchema.schemaVersionTable,
          { component: 'tasks', version: 9, updatedAt: 777_888 },
          'component',
          ['version', 'updatedAt'],
        );

        let mismatchErrMsg = '';
        try {
          await mismatchApp.ctx.plugin(pluginsIndex.getPlugin('ctlist')!);
          assert.fail('预期 tasks schema_version 版本不匹配时必须 Fail-Fast 抛错');
        } catch (err: unknown) {
          mismatchErrMsg = (err as Error).message;
        }
        assert.match(mismatchErrMsg, /v9/u);
        assert.match(mismatchErrMsg, /v1/u);
      } finally {
        await mismatchApp.close();
      }

      const afterMismatch = await inspectTasksDbReadonly(mismatchDbPath);
      const tasksVerRow = afterMismatch.schemaVersionRows.find((row) => row.component === 'tasks');
      assert.deepEqual(tasksVerRow, { component: 'tasks', version: 9, updated_at: 777_888 });
    } finally {
      testTmp.removeTestTempDir(tmpFresh);
      testTmp.removeTestTempDir(tmpMissing);
      testTmp.removeTestTempDir(tmpMismatch);
    }
  });

  void test.it(
    '3. CRUD、多维过滤（executor/status/patrol/workspace/owner/query）与生命周期事件',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-crud-');
    const env = await createTasksTestApp({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const emittedEvents: string[] = [];
      ctx.on('task/created', (task) => {
        emittedEvents.push(`created:${task.id}`);
      });
      ctx.on('task/updated', (task) => {
        emittedEvents.push(`updated:${task.id}:${task.status}`);
      });
      ctx.on('task/completed', (task) => {
        emittedEvents.push(`completed:${task.id}`);
      });
      ctx.on('task/deleted', (taskId) => {
        emittedEvents.push(`deleted:${taskId}`);
      });

      const taskHuman = await ctx.tasks.createTask({
        title: '整理报销发票',
        description: '周五前提交财务',
        status: 'inbox',
        priority: 2,
        executor: 'human',
        owner: 'boss',
        workspace: 'default',
        tags: ['个人', '财务'],
        humanOnly: true,
      });
      const taskBot = await ctx.tasks.createTask({
        title: '夜间回归测试巡检',
        description: '自动检查 TypeScript 与 ESLint',
        status: 'todo',
        priority: 0,
        executor: 'bot',
        patrol: 'auto',
        owner: 'hanxin-130',
        workspace: 'proj',
        tags: ['CI', '质量'],
        lockTags: ['repo:jimubots'],
      });

      assert.equal(taskHuman.humanOnly, true);
      assert.equal(taskHuman.executor, 'human');
      assert.equal(taskHuman.patrol, 'none');
      assert.equal(taskBot.priority, 0);
      assert.deepEqual(taskBot.lockTags, ['repo:jimubots']);

      const fetched = await ctx.tasks.getTask({ id: taskBot.id });
      assert.equal(fetched?.title, '夜间回归测试巡检');
      const missingTask = await ctx.tasks.getTask({ id: 'not-exists' });
      assert.equal(missingTask, undefined);

      //M 按 executor / status / patrol / workspace / owner / query 多维过滤。
      const botTasks = await ctx.tasks.listTasks({ executor: 'bot' });
      assert.deepEqual(
        botTasks.map((entry) => entry.id),
        [taskBot.id],
      );

      const patrolTasks = await ctx.tasks.listTasks({ patrol: 'auto', workspace: 'proj', owner: 'hanxin-130' });
      assert.equal(patrolTasks.length, 1);
      assert.equal(patrolTasks[0].id, taskBot.id);

      const queriedByWord = await ctx.tasks.listTasks({ query: '财务' });
      assert.deepEqual(
        queriedByWord.map((entry) => entry.id),
        [taskHuman.id],
      );

      const multiStatus = await ctx.tasks.listTasks({ status: ['inbox', 'todo'] });
      assert.equal(multiStatus.length, 2);

      //M 更新状态为 done 自动填充 completedAt，重开则清空 completedAt。
      const completed = await ctx.tasks.updateTask({
        id: taskBot.id,
        status: 'done',
        resultSummary: '全绿通过',
      });
      assert.equal(completed.status, 'done');
      assert.equal(typeof completed.completedAt, 'number');
      assert.equal(completed.resultSummary, '全绿通过');

      const reopened = await ctx.tasks.updateTask({
        id: taskBot.id,
        status: 'todo',
      });
      assert.equal(reopened.status, 'todo');
      assert.equal(reopened.completedAt, null);

      const delRes = await ctx.tasks.deleteTask({ id: taskHuman.id });
      assert.equal(delRes.deleted, true);
      const afterDeleted = await ctx.tasks.getTask({ id: taskHuman.id });
      assert.equal(afterDeleted, undefined);

      assert.equal(emittedEvents.includes(`created:${taskBot.id}`), true);
      assert.equal(emittedEvents.includes(`completed:${taskBot.id}`), true);
      assert.equal(emittedEvents.includes(`deleted:${taskHuman.id}`), true);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '4. 409 lockTags 互斥锁冲突强检查与 releaseLock 释放后成功认领',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-lock-');
    const env = await createTasksTestApp({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const task130 = await ctx.tasks.createTask({
        title: '韩信 130 修改核心底座',
        executor: 'bot',
        status: 'todo',
        lockTags: ['repo:jimubots', 'port:30186'],
      });
      const task132 = await ctx.tasks.createTask({
        title: '哈基米 132 试图改同一仓库',
        executor: 'bot',
        status: 'todo',
        lockTags: ['repo:jimubots'],
      });
      const taskDisjoint = await ctx.tasks.createTask({
        title: '独立文档任务（无锁冲突）',
        executor: 'bot',
        status: 'todo',
        lockTags: ['docs:v08'],
      });

      //M 1. 韩信 130 认领成功并进入 doing 持锁。
      const claimed130 = await ctx.tasks.claimTask({
        id: task130.id,
        owner: 'hanxin-130',
        sessionId: 'ses-130',
        originSessionId: 'ses-origin-1',
      });
      assert.equal(claimed130.status, 'doing');
      assert.equal(claimed130.owner, 'hanxin-130');
      assert.equal(claimed130.sessionId, 'ses-130');
      assert.equal(claimed130.originSessionId, 'ses-origin-1');

      //G 2. 哈基米 132 认领同锁任务必须被 409 TaskLockConflictError 拦死。
      let caughtConflict: unknown;
      try {
        await ctx.tasks.claimTask({
          id: task132.id,
          owner: 'hakimi-132',
          sessionId: 'ses-132',
        });
        assert.fail('预期 lockTags 冲突时必须抛出 409 TaskLockConflictError');
      } catch (err: unknown) {
        caughtConflict = err;
      }
      assert.equal(caughtConflict instanceof tasksPlugin.TaskLockConflictError, true);
      const conflictErr = caughtConflict as tasksPlugin.TaskLockConflictError;
      assert.equal(conflictErr.statusCode, 409);
      assert.equal(conflictErr.code, 'LOCK_CONFLICT');
      assert.equal(conflictErr.conflicts[0]?.lockTag, 'repo:jimubots');
      assert.equal(conflictErr.conflicts[0]?.taskId, task130.id);

      //G 3. 直接 createTask(doing) 或 updateTask(doing) 抢同锁也必须 409 拦截。
      await assert.rejects(
        () =>
          ctx.tasks.createTask({
            title: '绕过 claim 直接创建 doing',
            executor: 'bot',
            status: 'doing',
            lockTags: ['port:30186'],
          }),
        (err: unknown) => err instanceof tasksPlugin.TaskLockConflictError && err.statusCode === 409,
      );
      await assert.rejects(
        () => ctx.tasks.updateTask({ id: task132.id, status: 'doing' }),
        (err: unknown) => err instanceof tasksPlugin.TaskLockConflictError && err.statusCode === 409,
      );

      //M 4. 锁无交集的任务可真并行认领。
      const claimedDisjoint = await ctx.tasks.claimTask({
        id: taskDisjoint.id,
        owner: 'hakimi-132',
        sessionId: 'ses-doc',
      });
      assert.equal(claimedDisjoint.status, 'doing');

      //M 5. 释放 130 的锁后，132 立刻可以成功认领。
      const released130 = await ctx.tasks.releaseLock({
        id: task130.id,
        nextStatus: 'done',
        resultSummary: '底座重构提交完毕',
      });
      assert.equal(released130.status, 'done');
      assert.equal(typeof released130.completedAt, 'number');

      const claimed132 = await ctx.tasks.claimTask({
        id: task132.id,
        owner: 'hakimi-132',
        sessionId: 'ses-132',
      });
      assert.equal(claimed132.status, 'doing');
      assert.equal(claimed132.owner, 'hakimi-132');

      //M 6. 也支持按单个 lockTag 部分释放（保留任务 doing，仅卸掉指定标签）。
      const partialReleased = await ctx.tasks.releaseLock({
        id: task132.id,
        lockTags: ['repo:jimubots'],
      });
      assert.equal(partialReleased.status, 'doing');
      assert.deepEqual(partialReleased.lockTags, []);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '5. humanOnly / executor=human 硬守卫（服务侧 + ctx.tools 工具侧双重拦死）',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-human-guard-');
    const env = await createTasksTestApp({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const abortSignal = new AbortController().signal;
      const aiSession = ctx.sessions.create({ id: 'ses_ai_task_guard', kind: 'front', model: 'mock/echo' });
      aiSession.row.state = 'running';

      const personalTask = await ctx.tasks.createTask({
        title: '去银行办理个人网银 U 盾',
        executor: 'human',
        humanOnly: true,
        status: 'todo',
        owner: 'boss',
      });
      const humanDecisionTask = await ctx.tasks.createTask({
        title: '确认正式上线时间',
        executor: 'human',
        humanOnly: false,
        status: 'inbox',
        owner: 'boss',
      });
      const botTask = await ctx.tasks.createTask({
        title: '自动生成日报汇总',
        executor: 'bot',
        patrol: 'auto',
        status: 'todo',
        owner: 'alpha',
      });

      //G 5a. 服务侧硬拦截：AI / patrol 不得认领、修改、勾选或删除 humanOnly / human 任务。
      await assert.rejects(
        () => ctx.tasks.claimTask({ id: personalTask.id, owner: 'bot-a' }),
        /HUMAN_ONLY_GUARD/u,
      );
      await assert.rejects(
        () => ctx.tasks.claimTask({ id: humanDecisionTask.id, owner: 'bot-a' }),
        /HUMAN_ONLY_GUARD/u,
      );
      await assert.rejects(
        () => ctx.tasks.updateTask({ id: personalTask.id, status: 'done', actor: 'bot' }),
        /HUMAN_ONLY_GUARD/u,
      );
      await assert.rejects(
        () => ctx.tasks.updateTask({ id: personalTask.id, title: 'AI篡改', actor: 'patrol' }),
        /HUMAN_ONLY_GUARD/u,
      );
      await assert.rejects(
        () => ctx.tasks.updateTask({ id: personalTask.id, humanOnly: false, actor: 'bot' }),
        /HUMAN_ONLY_GUARD/u,
      );
      await assert.rejects(
        () => ctx.tasks.updateTask({ id: humanDecisionTask.id, status: 'done', actor: 'bot' }),
        /HUMAN_ONLY_GUARD/u,
      );
      await assert.rejects(
        () => ctx.tasks.deleteTask({ id: personalTask.id, actor: 'bot' }),
        /HUMAN_ONLY_GUARD/u,
      );

      //G 5b. 工具侧（ctx.tools.execute）硬拦截：task_list / task_create / task_update。
      const listOutcome = await ctx.tools.execute(
        { id: 'tc_list_1', name: 'task_list', arguments: { executor: 'human' } },
        aiSession,
        abortSignal,
      );
      assert.equal(listOutcome.isError, false);
      const listPayload = JSON.parse(listOutcome.text) as { ok: boolean; count: number };
      assert.equal(listPayload.ok, true);
      assert.equal(listPayload.count, 2);

      //G AI 通过 task_create 试图直接创建处于 done/doing 的 humanOnly 任务 -> 必被拦死。
      const badCreateDone = await ctx.tools.execute(
        {
          id: 'tc_create_bad1',
          name: 'task_create',
          arguments: { title: '代老板勾选完成', humanOnly: true, status: 'done' },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(badCreateDone.isError, true);
      assert.match(badCreateDone.text, /HUMAN_ONLY_GUARD/u);

      //M AI 允许创建一个待人类确认的 inbox 提醒项（不可为 doing/done）。
      const okCreateRemind = await ctx.tools.execute(
        {
          id: 'tc_create_ok1',
          name: 'task_create',
          arguments: { title: '提醒老板确认发版清单', humanOnly: true, status: 'inbox' },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(okCreateRemind.isError, false);
      const createdRemindPayload = JSON.parse(okCreateRemind.text) as { task: tasksPlugin.TaskRecord };
      assert.equal(createdRemindPayload.task.humanOnly, true);
      assert.equal(createdRemindPayload.task.executor, 'human');

      //G AI 通过 task_update 试图修改或勾选 humanOnly 个人任务 -> 全部拦截。
      const badUpdateTick = await ctx.tools.execute(
        {
          id: 'tc_upd_bad1',
          name: 'task_update',
          arguments: { id: personalTask.id, status: 'done' },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(badUpdateTick.isError, true);
      assert.match(badUpdateTick.text, /HUMAN_ONLY_GUARD/u);

      const badUpdateTitle = await ctx.tools.execute(
        {
          id: 'tc_upd_bad2',
          name: 'task_update',
          arguments: { id: personalTask.id, title: '擅自改标题' },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(badUpdateTitle.isError, true);
      assert.match(badUpdateTitle.text, /HUMAN_ONLY_GUARD/u);

      const badUpdateUnlock = await ctx.tools.execute(
        {
          id: 'tc_upd_bad3',
          name: 'task_update',
          arguments: { id: personalTask.id, humanOnly: false },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(badUpdateUnlock.isError, true);
      assert.match(badUpdateUnlock.text, /HUMAN_ONLY_GUARD/u);

      const badUpdateHumanExec = await ctx.tools.execute(
        {
          id: 'tc_upd_bad4',
          name: 'task_update',
          arguments: { id: humanDecisionTask.id, status: 'doing' },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(badUpdateHumanExec.isError, true);
      assert.match(badUpdateHumanExec.text, /HUMAN_ONLY_GUARD/u);

      //M AI 可以正常通过 task_update 推进属于 bot 的任务。
      const okUpdateBot = await ctx.tools.execute(
        {
          id: 'tc_upd_ok1',
          name: 'task_update',
          arguments: { id: botTask.id, status: 'doing', resultSummary: '正在生成日报' },
        },
        aiSession,
        abortSignal,
      );
      assert.equal(okUpdateBot.isError, false);
      const updatedBotPayload = JSON.parse(okUpdateBot.text) as { task: tasksPlugin.TaskRecord };
      assert.equal(updatedBotPayload.task.status, 'doing');
      assert.equal(updatedBotPayload.task.sessionId, aiSession.row.id);

      //M 人类本人（actor='human'）可以正常勾选完成自己的 humanOnly 待办。
      const humanChecked = await ctx.tasks.updateTask({
        id: personalTask.id,
        status: 'done',
        actor: 'human',
      });
      assert.equal(humanChecked.status, 'done');
      assert.equal(typeof humanChecked.completedAt, 'number');
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '6. 零 Token 纯代码巡检预筛 findDuePatrolCandidates（零模型、零写库）',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-patrol-');
    const env = await createTasksTestApp({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const baseNow = 1_700_000_000_000;

      const autoImmediate = await ctx.tasks.createTask({
        title: '立即巡检 PR 状态',
        executor: 'bot',
        patrol: 'auto',
        status: 'todo',
        priority: 0,
      });
      const watchDue = await ctx.tasks.createTask({
        title: '到期提醒巡检',
        executor: 'bot',
        patrol: 'watch',
        status: 'inbox',
        priority: 1,
        remindAt: baseNow - 5_000,
      });
      const futureScheduled = await ctx.tasks.createTask({
        title: '未来定时巡检',
        executor: 'bot',
        patrol: 'auto',
        status: 'todo',
        remindAt: baseNow + 60_000,
      });
      await ctx.tasks.createTask({
        title: '关闭巡检的 Bot 任务',
        executor: 'bot',
        patrol: 'none',
        status: 'todo',
      });
      await ctx.tasks.createTask({
        title: '已在执行中的巡检任务',
        executor: 'bot',
        patrol: 'auto',
        status: 'doing',
      });
      await ctx.tasks.createTask({
        title: '已完成的巡检任务',
        executor: 'bot',
        patrol: 'auto',
        status: 'done',
      });
      await ctx.tasks.createTask({
        title: '人类专属任务绝不入巡检',
        executor: 'human',
        humanOnly: true,
        status: 'todo',
      });

      const dueAtBase = await ctx.tasks.findDuePatrolCandidates({ nowMs: baseNow });
      assert.deepEqual(
        dueAtBase.map((entry) => entry.id),
        [autoImmediate.id, watchDue.id],
      );

      //M 时间推进到 remindAt 之后，未来定时巡检自动进入候选集；且全程零改库。
      const dueLater = await ctx.tasks.findDuePatrolCandidates({ nowMs: baseNow + 60_001 });
      assert.deepEqual(
        dueLater.map((entry) => entry.id),
        [autoImmediate.id, watchDue.id, futureScheduled.id],
      );

      //M 验证只读零污染：updatedAt 与初始值完全一致。
      const reloadedAuto = await ctx.tasks.getTask({ id: autoImmediate.id });
      assert.equal(reloadedAuto?.updatedAt, autoImmediate.updatedAt);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '7. v0.7 control-plane-tasks.json 一次性无损幂等导入（跳过已存在 ID、不改源文件）',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-import-');
    const env = await createTasksTestApp({ dataDir: tmpDir });

    try {
      const { ctx } = env.jimu;
      const legacyJsonPath = path.join(tmpDir, 'control-plane-tasks.json');
      const legacyPayload = {
        version: 1,
        revision: 42,
        tasks: [
          {
            id: 'ct-legacy-1',
            title: '核对双中控路由边界',
            summary: '必须保证 maxHops=1 防循环',
            status: 'pending_decision',
            priority: 'P0',
            owner: 'boss',
            lockTags: ['repo:jimubots'],
            list: '工作任务',
            quadrant: 'q1',
            tags: ['架构', 'v0.8'],
            doneCriteria: '测试全绿通过',
            dueDate: '2026-12-01',
            events: [{ at: 1_700_000_001_000, by: '韩信', kind: 'created', text: '创建待拍板任务' }],
            createdAt: 1_700_000_001_000,
            updatedAt: 1_700_000_002_000,
            lastHeartbeatAt: 1_700_000_002_000,
            sourceRef: { channel: 'feishu', chatId: 'oc_123' },
          },
          {
            id: 'ct-legacy-habit',
            title: '每日代码 Rules 巡检',
            summary: '',
            status: 'ready',
            priority: 'P2',
            owner: '',
            lockTags: [],
            list: '日常习惯',
            kind: 'habit',
            checkins: ['2026-11-22', '2026-11-23'],
            doneCriteria: '',
            events: [],
            createdAt: 1_700_000_003_000,
            updatedAt: 1_700_000_003_000,
            lastHeartbeatAt: null,
          },
          {
            id: 'ct-legacy-bot',
            title: '后台构建任务',
            summary: '跑通打包脚本',
            status: 'running',
            priority: 'P1',
            owner: 'hanxin-130',
            lockTags: ['build:dist'],
            doneCriteria: 'exitCode=0',
            events: [],
            createdAt: 1_700_000_004_000,
            updatedAt: 1_700_000_005_000,
            lastHeartbeatAt: 1_700_000_005_000,
          },
        ],
      };
      const originalRawText = JSON.stringify(legacyPayload, null, 2);
      fs.writeFileSync(legacyJsonPath, originalRawText, 'utf8');

      const firstImport = await ctx.tasks.importControlPlaneJson({ filePath: legacyJsonPath });
      assert.equal(firstImport.totalInSource, 3);
      assert.equal(firstImport.importedCount, 3);
      assert.equal(firstImport.skippedCount, 0);
      assert.equal(firstImport.invalidCount, 0);
      assert.equal(fs.readFileSync(legacyJsonPath, 'utf8'), originalRawText);

      //M 验证无损映射。
      const imported1 = await ctx.tasks.getTask({ id: 'ct-legacy-1' });
      assert.equal(imported1?.status, 'inbox');
      assert.equal(imported1?.priority, 0);
      assert.equal(imported1?.description, '必须保证 maxHops=1 防循环');
      assert.equal(imported1?.executor, 'human');
      assert.equal(imported1?.dueAt !== null, true);
      assert.equal(imported1?.meta.legacyStatus, 'pending_decision');
      assert.equal(imported1?.meta.quadrant, 'q1');
      assert.equal(imported1?.meta.doneCriteria, '测试全绿通过');
      assert.equal(imported1?.meta.dueDate, '2026-12-01');
      assert.equal(imported1?.meta.events?.length, 1);
      assert.deepEqual(imported1?.meta.sourceRef, { channel: 'feishu', chatId: 'oc_123' });

      const importedHabit = await ctx.tasks.getTask({ id: 'ct-legacy-habit' });
      assert.equal(importedHabit?.status, 'todo');
      assert.equal(importedHabit?.priority, 2);
      assert.equal(importedHabit?.meta.kind, 'habit');
      assert.deepEqual(importedHabit?.meta.checkIns, ['2026-11-22', '2026-11-23']);

      const importedBot = await ctx.tasks.getTask({ id: 'ct-legacy-bot' });
      assert.equal(importedBot?.status, 'doing');
      assert.equal(importedBot?.executor, 'bot');
      assert.deepEqual(importedBot?.lockTags, ['build:dist']);

      //M 修改已导入记录后再次导入，验证幂等跳过不覆盖。
      await ctx.tasks.updateTask({ id: 'ct-legacy-bot', resultSummary: 'v0.8-local-edit' });
      const secondImport = await ctx.tasks.importControlPlaneJson({ filePath: legacyJsonPath });
      assert.equal(secondImport.importedCount, 0);
      assert.equal(secondImport.skippedCount, 3);
      assert.deepEqual(secondImport.skippedIds, ['ct-legacy-1', 'ct-legacy-habit', 'ct-legacy-bot']);

      const keptBot = await ctx.tasks.getTask({ id: 'ct-legacy-bot' });
      assert.equal(keptBot?.resultSummary, 'v0.8-local-edit');
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '8. SEC-01 远端未鉴权 401 + Bearer 放行与全量 REST 路由端到端闭环',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-http-sec01-');
    const token = 'stage4-tasks-token-2026';
    const env = await createTasksTestApp({ dataDir: tmpDir, token, startHttp: true });

    try {
      const server = env.httpServer;
      assert.notEqual(server, undefined);
      const fastifyApp = server!.getFastify();

      //G 8a. 全部 REST 路由远端无令牌均必须返回 401 SEC-01（含伪造 x-forwarded-for）。
      const protectedRequests: Array<{
        readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
        readonly url: string;
        readonly payload?: Record<string, unknown>;
      }> = [
        { method: 'GET', url: '/api/tasks' },
        { method: 'POST', url: '/api/tasks', payload: { title: '未鉴权创建' } },
        { method: 'GET', url: '/api/tasks/any-id' },
        { method: 'PATCH', url: '/api/tasks/any-id', payload: { status: 'done' } },
        { method: 'DELETE', url: '/api/tasks/any-id' },
        { method: 'POST', url: '/api/tasks/any-id/claim', payload: { owner: 'bot' } },
        { method: 'POST', url: '/api/tasks/any-id/release', payload: {} },
        { method: 'POST', url: '/api/tasks/import', payload: { tasks: [] } },
      ];

      for (const reqSpec of protectedRequests) {
        const deniedRes = await fastifyApp.inject({
          method: reqSpec.method,
          url: reqSpec.url,
          remoteAddress: '198.51.100.77',
          headers: { 'x-forwarded-for': '127.0.0.1' },
          payload: reqSpec.payload,
        });
        assert.equal(deniedRes.statusCode, 401, `${reqSpec.method} ${reqSpec.url} 应返回 401`);
        const deniedBody = deniedRes.json<{ ok: boolean; code: string }>();
        assert.equal(deniedBody.ok, false);
        assert.equal(deniedBody.code, 'SEC-01');
      }

      //G 8b. 远端请求即使携带合法 Bearer，也不允许通过 import filePath 读取服务端本地文件（SEC-03）。
      const remoteFileImportRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/tasks/import',
        remoteAddress: '198.51.100.77',
        headers: { authorization: `Bearer ${token}` },
        payload: { filePath: 'control-plane-tasks.json' },
      });
      assert.equal(remoteFileImportRes.statusCode, 403);
      assert.equal(remoteFileImportRes.json<{ code: string }>().code, 'SEC-03');

      //M 8c. 远端携带正确 Bearer 令牌走通全量 REST 闭环。
      const authHeaders = { authorization: `Bearer ${token}` };

      const createARes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/tasks',
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: {
          title: 'HTTP 任务 A',
          executor: 'bot',
          patrol: 'auto',
          lockTags: ['repo:jimubots'],
          workspace: 'proj',
        },
      });
      assert.equal(createARes.statusCode, 200);
      const taskA = createARes.json<{ ok: boolean; task: tasksPlugin.TaskRecord }>().task;

      const createBRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/tasks',
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: {
          title: 'HTTP 任务 B',
          executor: 'bot',
          lockTags: ['repo:jimubots'],
        },
      });
      assert.equal(createBRes.statusCode, 200);
      const taskB = createBRes.json<{ ok: boolean; task: tasksPlugin.TaskRecord }>().task;

      const claimARes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/tasks/${taskA.id}/claim`,
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: { owner: 'hanxin-130', sessionId: 'ses-http-130' },
      });
      assert.equal(claimARes.statusCode, 200);
      assert.equal(claimARes.json<{ task: tasksPlugin.TaskRecord }>().task.status, 'doing');

      //G 抢锁返回 409 与 conflicts 明细。
      const claimBConflictRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/tasks/${taskB.id}/claim`,
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: { owner: 'hakimi-132', sessionId: 'ses-http-132' },
      });
      assert.equal(claimBConflictRes.statusCode, 409);
      const conflictJson = claimBConflictRes.json<{
        ok: boolean;
        code: string;
        conflicts: tasksPlugin.TaskLockConflictDetail[];
      }>();
      assert.equal(conflictJson.ok, false);
      assert.equal(conflictJson.code, 'LOCK_CONFLICT');
      assert.equal(conflictJson.conflicts[0]?.lockTag, 'repo:jimubots');

      //M PATCH 任务 A 为 done 后，任务 B 认领成功。
      const patchARes = await fastifyApp.inject({
        method: 'PATCH',
        url: `/api/tasks/${taskA.id}`,
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: { status: 'done', resultSummary: 'http done' },
      });
      assert.equal(patchARes.statusCode, 200);

      const claimBOkRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/tasks/${taskB.id}/claim`,
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: { owner: 'hakimi-132', sessionId: 'ses-http-132' },
      });
      assert.equal(claimBOkRes.statusCode, 200);

      //M 通过 HTTP release 接口释放任务 B 的锁并切回 todo。
      const releaseBRes = await fastifyApp.inject({
        method: 'POST',
        url: `/api/tasks/${taskB.id}/release`,
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: { nextStatus: 'todo', resultSummary: '释放锁回归' },
      });
      assert.equal(releaseBRes.statusCode, 200);
      assert.equal(releaseBRes.json<{ task: tasksPlugin.TaskRecord }>().task.status, 'todo');

      //M 远端 Bearer 导入 JSON 快照。
      const importRes = await fastifyApp.inject({
        method: 'POST',
        url: '/api/tasks/import',
        remoteAddress: '198.51.100.77',
        headers: authHeaders,
        payload: {
          tasks: [
            {
              id: 'http-imp-1',
              title: '远端导入任务',
              status: 'ready',
              priority: 'P1',
              owner: 'alpha',
              lockTags: [],
            },
          ],
        },
      });
      assert.equal(importRes.statusCode, 200);
      assert.equal(importRes.json<{ importedCount: number }>().importedCount, 1);

      //M 本机真实 TCP fetch 访问列表、详情与删除。
      const baseUrl = `http://127.0.0.1:${String(server!.getPort())}`;
      const closeHeaders = { connection: 'close' };

      const listFetch = await fetch(`${baseUrl}/api/tasks?executor=bot&query=HTTP`, { headers: closeHeaders });
      assert.equal(listFetch.status, 200);
      const listJson = (await listFetch.json()) as { ok: boolean; count: number; tasks: tasksPlugin.TaskRecord[] };
      assert.equal(listJson.ok, true);
      assert.equal(listJson.count, 3);
      assert.equal(
        listJson.tasks.some((item) => item.id === 'http-imp-1'),
        true,
      );

      const getOneFetch = await fetch(`${baseUrl}/api/tasks/http-imp-1`, { headers: closeHeaders });
      assert.equal(getOneFetch.status, 200);
      const getOneJson = (await getOneFetch.json()) as { task: tasksPlugin.TaskRecord };
      assert.equal(getOneJson.task.title, '远端导入任务');

      const delFetch = await fetch(`${baseUrl}/api/tasks/http-imp-1`, {
        method: 'DELETE',
        headers: closeHeaders,
      });
      assert.equal(delFetch.status, 200);
      const delJson = (await delFetch.json()) as { deleted: boolean };
      assert.equal(delJson.deleted, true);

      const afterDelFetch = await fetch(`${baseUrl}/api/tasks/http-imp-1`, { headers: closeHeaders });
      assert.equal(afterDelFetch.status, 404);
      await afterDelFetch.text();
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
