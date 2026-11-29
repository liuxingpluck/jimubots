/**
 * Stage 5 Phase 3 后台蜂群协同（swarm 插件）与零 Token 巡检调度全量自动化测试：
 * 1. 双驱动 Drizzle Schema（SQLite + MySQL）与 SWARM_LATEST_DDL 导出完整对齐；
 * 2. `#762` schema_version 守卫（空库建表、同版本重启保持时间戳与数据、老库缺/错版本 Fail-Fast 零篡改）；
 * 3. 前台会话派生多路 `readonly` 并行子会话 + `waitBatch` 汇合成功（含超时快照与前台 `swarm_spawn` 工具无死锁闭环）；
 * 4. `maxDepth = 1` 硬拦截（后台会话调用 `spawnBatch` 或 `swarm_spawn` 必拒）；
 * 5. 工作区读写锁（双 `readonly` 共存、`write` 与 `readonly`/`write` 冲突必抛 409 并清理锁、完成后自动释放可再获取）；
 * 6. 级联中止 `abortBatch` 与父会话中止信号（在途子会话收到 AbortSignal 中止、工作区锁归零、dispose 清理定时器）；
 * 7. 零 Token 周期巡检 `runPatrolTick`（空队列 0 模型调用；到期 `executor='bot' & patrol='auto'` 自动后台认领执行；`humanOnly` 100% 不碰）；
 * 8. `SEC-01` HTTP 路由未鉴权 401（含伪造 X-Forwarded-For）+ Bearer 放行端到端校验。
 */
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as dbDriver from '../src/plugins/db/drivers/DbDriver.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as dbSchema from '../src/plugins/db/Schema.ts';
import * as swarmPlugin from '../src/plugins/collab/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 构造 Stage 5 swarm 插件隔离测试配置 YAML。 */
function buildStage5SwarmYaml(options: { readonly token?: string; readonly patrolIntervalMs?: number } = {}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${options.token ?? ''}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    '  docs: docs_files',
    'bots:',
    '  - id: alpha',
    '    name: 前台主控机',
    '    model: mock/echo',
    '    workspace: proj',
    '  - id: worker-b',
    '    name: 后台分析机',
    '    model: mock/echo',
    '    workspace: docs',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  ];
  if (options.patrolIntervalMs !== undefined) {
    lines.push('swarm:', `  patrolIntervalMs: ${String(options.patrolIntervalMs)}`);
  }
  return lines.join('\n');
}

/** 构造已装配 swarm 插件（及可选 tasks / HTTP 服务）的隔离测试应用。 */
async function createSwarmTestApp(options: {
  readonly dataDir: string;
  readonly token?: string;
  readonly startHttp?: boolean;
  readonly withTasks?: boolean;
  readonly swarmConfig?: swarmPlugin.SwarmPluginConfig;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildStage5SwarmYaml({
      token: options.token,
      patrolIntervalMs: options.swarmConfig?.patrolIntervalMs,
    }),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    if (options.withTasks === true) {
      await jimu.ctx.plugin(pluginsIndex.getPlugin('ctlist')!);
    }
    let collabConfig: Record<string, unknown> | undefined;
    if (options.swarmConfig !== undefined) {
      collabConfig = { swarm: options.swarmConfig };
    }
    await jimu.ctx.plugin(pluginsIndex.getPlugin('collab')!, collabConfig);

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
    if (httpServer !== undefined) {
      await httpServer.close();
    }
    await jimu.close();
    throw err;
  }
}

/** 只读检查 SQLite 数据库中 schema_version 与 swarm 物理表列结构（绝不修改旧库）。 */
async function inspectSwarmDbReadonly(dbPath: string): Promise<{
  readonly hasSchemaVersion: boolean;
  readonly hasBatchesTable: boolean;
  readonly hasMembersTable: boolean;
  readonly batchCols: string[];
  readonly memberCols: string[];
  readonly schemaVersionRows: Array<{ component: string; version: number; updated_at: number }>;
}> {
  const roDrv = sqliteDriverMod.createSqliteDriver({
    dialect: 'sqlite',
    location: dbPath,
    readonly: true,
  });
  try {
    const hasSchemaVersion = await roDrv.tableExists('schema_version');
    const hasBatchesTable = await roDrv.tableExists('swarm_batches');
    const hasMembersTable = await roDrv.tableExists('swarm_members');
    let batchCols: string[] = [];
    if (hasBatchesTable) {
      const rows = await roDrv.query<{ name: string }>('PRAGMA table_info(`swarm_batches`);');
      batchCols = rows.map((row) => row.name);
    }
    let memberCols: string[] = [];
    if (hasMembersTable) {
      const rows = await roDrv.query<{ name: string }>('PRAGMA table_info(`swarm_members`);');
      memberCols = rows.map((row) => row.name);
    }
    let schemaVersionRows: Array<{ component: string; version: number; updated_at: number }> = [];
    if (hasSchemaVersion) {
      schemaVersionRows = await roDrv.query<{ component: string; version: number; updated_at: number }>(
        'SELECT component, version, updated_at FROM `schema_version` ORDER BY component;',
      );
    }
    return { hasSchemaVersion, hasBatchesTable, hasMembersTable, batchCols, memberCols, schemaVersionRows };
  } finally {
    await roDrv.close();
  }
}

/** 创建可控的延迟 Promise（供测试精准控制并发工作区持锁时序）。 */
function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (err: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

void test.describe('Stage 5 Phase 3：后台蜂群协同与零 Token 巡检（swarm 插件）', () => {
  void test.it('1. 双驱动 Drizzle Schema（SQLite + MySQL）与 SWARM_LATEST_DDL 导出完整对齐', () => {
    assert.equal(swarmPlugin.SWARM_SCHEMA_COMPONENT, 'swarm');
    assert.equal(swarmPlugin.SWARM_SCHEMA_VERSION, 1);
    assert.equal(swarmPlugin.swarmBatchesTable.tableName, 'swarm_batches');
    assert.equal(swarmPlugin.swarmMembersTable.tableName, 'swarm_members');

    const expectedBatchCols = [
      'id',
      'parent_session_id',
      'origin_session_id',
      'fork_from_node_id',
      'status',
      'total_workers',
      'completed_workers',
      'failed_workers',
      'summary',
      'created_at',
      'updated_at',
      'finished_at',
    ];
    const mappedBatchCols = Object.values(swarmPlugin.swarmBatchesTable.columns);
    for (const reqCol of expectedBatchCols) {
      assert.equal(mappedBatchCols.includes(reqCol), true, `swarmBatchesTable 缺少物理列 ${reqCol}`);
    }

    const expectedMemberCols = [
      'id',
      'batch_id',
      'worker_name',
      'bot_id',
      'workspace',
      'lock_mode',
      'child_session_id',
      'task_id',
      'status',
      'reply',
      'error',
      'created_at',
      'updated_at',
    ];
    const mappedMemberCols = Object.values(swarmPlugin.swarmMembersTable.columns);
    for (const reqCol of expectedMemberCols) {
      assert.equal(mappedMemberCols.includes(reqCol), true, `swarmMembersTable 缺少物理列 ${reqCol}`);
    }

    const batchSqliteKeys = Object.keys(swarmPlugin.swarmBatches);
    const batchMysqlKeys = Object.keys(swarmPlugin.swarmBatchesMysql);
    for (const jsKey of Object.keys(swarmPlugin.swarmBatchesTable.columns)) {
      assert.equal(batchSqliteKeys.includes(jsKey), true, `SQLite swarmBatches 缺少字段 ${jsKey}`);
      assert.equal(batchMysqlKeys.includes(jsKey), true, `MySQL swarmBatches 缺少字段 ${jsKey}`);
    }

    const memberSqliteKeys = Object.keys(swarmPlugin.swarmMembers);
    const memberMysqlKeys = Object.keys(swarmPlugin.swarmMembersMysql);
    for (const jsKey of Object.keys(swarmPlugin.swarmMembersTable.columns)) {
      assert.equal(memberSqliteKeys.includes(jsKey), true, `SQLite swarmMembers 缺少字段 ${jsKey}`);
      assert.equal(memberMysqlKeys.includes(jsKey), true, `MySQL swarmMembers 缺少字段 ${jsKey}`);
    }

    const sqliteDdl = dbDriver.resolveDialectSql(swarmPlugin.SWARM_LATEST_DDL, 'sqlite');
    const mysqlDdl = dbDriver.resolveDialectSql(swarmPlugin.SWARM_LATEST_DDL, 'mysql');
    assert.match(sqliteDdl, /CREATE TABLE IF NOT EXISTS `swarm_batches`/u);
    assert.match(sqliteDdl, /CREATE TABLE IF NOT EXISTS `swarm_members`/u);
    assert.match(mysqlDdl, /`id` VARCHAR\(191\) NOT NULL PRIMARY KEY/u);
    assert.match(mysqlDdl, /`created_at` BIGINT NOT NULL/u);
    assert.equal(mysqlDdl.includes('TEXT PRIMARY KEY'), false);
    assert.equal(sqliteDdl.includes('ALTER TABLE'), false);
    assert.equal(mysqlDdl.includes('ALTER TABLE'), false);
  });

  void test.it(
    '2. #762 schema_version 守卫：空库建表、同版本重启保持时间戳与数据、老库缺/错版本 Fail-Fast',
    { timeout: 60_000 },
    async () => {
      const tmpFresh = testTmp.createTestTempDir('jimu-s5-sw-fresh-');
      const tmpMissing = testTmp.createTestTempDir('jimu-s5-sw-missing-');
      const tmpMismatch = testTmp.createTestTempDir('jimu-s5-sw-mismatch-');

      try {
        //M 2a. 全新空库：建最新版表并写 schema_version(swarm -> v1)，且无 db_migrations。
        let initialUpdatedAt = 0;
        let persistedBatchId = '';
        const env1 = await createSwarmTestApp({ dataDir: tmpFresh });
        try {
          const ver1 = await env1.jimu.ctx.db.getSchemaVersion('swarm');
          assert.equal(ver1?.version, 1);
          assert.equal((ver1?.updatedAt ?? 0) > 0, true);
          initialUpdatedAt = ver1?.updatedAt ?? 0;
          const hasMigrationsTable = await env1.jimu.ctx.db.tableExists('db_migrations');
          assert.equal(hasMigrationsTable, false);

          const frontMsg = await env1.jimu.ctx.bots.receiveMessage({
            bot: 'alpha',
            text: '初始化前沿会话',
            from: 'boss',
          });
          const batch = await env1.jimu.ctx.swarm.spawnBatch({
            parentSessionId: frontMsg.sessionId,
            workers: [{ workerName: 'reader-1', workspace: 'proj', lockMode: 'readonly', prompt: '读取概况' }],
          });
          const waited = await env1.jimu.ctx.swarm.waitBatch({ batchId: batch.id });
          assert.equal(waited.status, 'done');
          persistedBatchId = waited.id;
        } finally {
          await env1.close();
        }

        //M 2b. 同版本重启：放行且不改写 updated_at，历史批次与成员明细持久可查。
        const env2 = await createSwarmTestApp({ dataDir: tmpFresh });
        try {
          const ver2 = await env2.jimu.ctx.db.getSchemaVersion('swarm');
          assert.equal(ver2?.version, 1);
          assert.equal(ver2?.updatedAt, initialUpdatedAt);

          const reloadedBatch = await env2.jimu.ctx.swarm.getBatch({ batchId: persistedBatchId });
          assert.equal(reloadedBatch?.status, 'done');
          assert.equal(reloadedBatch?.members.length, 1);
          assert.equal(reloadedBatch?.members[0].workerName, 'reader-1');
        } finally {
          await env2.close();
        }

        //M 2c. 构造已有 swarm 表但缺少 swarm schema_version 记录的老库 -> Fail-Fast 且零篡改。
        const missingApp = await mainMod.createApp({
          dataDir: tmpMissing,
          configYaml: buildStage5SwarmYaml(),
          startHttp: false,
        });
        const missingDbPath = path.join(tmpMissing, 'data', 'jimubots.db');
        try {
          const sqliteDdl = dbDriver.resolveDialectSql(swarmPlugin.SWARM_LATEST_DDL, 'sqlite');
          await missingApp.ctx.db.executeDdl(sqliteDdl);

          let missingErrMsg = '';
          try {
            await missingApp.ctx.plugin(pluginsIndex.getPlugin('collab')!);
            assert.fail('预期缺少 swarm schema_version 时必须 Fail-Fast 抛错');
          } catch (err: unknown) {
            missingErrMsg = (err as Error).message;
          }
          assert.match(missingErrMsg, /Fail-Fast/u);
          assert.match(missingErrMsg, /schema_version/u);
          assert.match(missingErrMsg, /Db_Migrate\.ts/u);
        } finally {
          await missingApp.close();
        }

        const missingInspected = await inspectSwarmDbReadonly(missingDbPath);
        assert.equal(missingInspected.hasBatchesTable, true);
        assert.equal(missingInspected.hasMembersTable, true);
        assert.equal(missingInspected.schemaVersionRows.some((row) => row.component === 'swarm'), false);

        //M 2d. 构造 schema_version 存在但版本不匹配（swarm -> v99）的老库 -> Fail-Fast 且原样保留 v99。
        const mismatchApp = await mainMod.createApp({
          dataDir: tmpMismatch,
          configYaml: buildStage5SwarmYaml(),
          startHttp: false,
        });
        const mismatchDbPath = path.join(tmpMismatch, 'data', 'jimubots.db');
        try {
          await mismatchApp.ctx.db.executeDdl(dbSchema.SCHEMA_VERSION_DDL);
          await mismatchApp.ctx.db.executeDdl(swarmPlugin.SWARM_LATEST_DDL);
          await mismatchApp.ctx.db.upsert(
            dbSchema.schemaVersionTable,
            { component: 'swarm', version: 99, updatedAt: 654321 },
            'component',
            ['version', 'updatedAt'],
          );

          let mismatchErrMsg = '';
          try {
            await mismatchApp.ctx.plugin(pluginsIndex.getPlugin('collab')!);
            assert.fail('预期 swarm 版本不匹配时必须 Fail-Fast 抛错');
          } catch (err: unknown) {
            mismatchErrMsg = (err as Error).message;
          }
          assert.match(mismatchErrMsg, /Fail-Fast/u);
          assert.match(mismatchErrMsg, /v99/u);
          assert.match(mismatchErrMsg, /v1/u);
        } finally {
          await mismatchApp.close();
        }

        const mismatchInspected = await inspectSwarmDbReadonly(mismatchDbPath);
        const swarmVerAfter = mismatchInspected.schemaVersionRows.find((row) => row.component === 'swarm');
        assert.equal(swarmVerAfter?.version, 99);
        assert.equal(swarmVerAfter?.updated_at, 654321);
      } finally {
        testTmp.removeTestTempDir(tmpFresh);
        testTmp.removeTestTempDir(tmpMissing);
        testTmp.removeTestTempDir(tmpMismatch);
      }
    },
  );

  void test.it('3. 前台派生多路 readonly 并行子会话 + waitBatch 汇合成功（含超时与 swarm_spawn 工具无死锁闭环）', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-sw-parallel-');
    try {
      const env = await createSwarmTestApp({ dataDir: tmpDir });
      try {
        //M 1. 前台对话产生可分叉节点 turnNodeId。
        const frontTurn = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          text: '请并发调研架构与文档',
          from: 'boss',
        });
        assert.equal(frontTurn.ok, true);
        assert.equal(frontTurn.turnNodeId.startsWith('node_'), true);

        //M 2. 派生 3 路 readonly 并行子会话（跨 proj / docs 工作区与不同机器人）。
        const batch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [
            { workerName: 'code-scan', botId: 'alpha', workspace: 'proj', lockMode: 'readonly', prompt: '扫描源码' },
            { workerName: 'arch-check', botId: 'alpha', workspace: 'proj', lockMode: 'readonly', prompt: '检查依赖' },
            { workerName: 'docs-read', botId: 'worker-b', workspace: 'docs', lockMode: 'readonly', prompt: '阅读文档' },
          ],
        });
        assert.equal(batch.status, 'running');
        assert.equal(batch.totalWorkers, 3);
        assert.equal(batch.originSessionId, frontTurn.sessionId);
        assert.equal(batch.forkFromNodeId, frontTurn.turnNodeId);

        const waited = await env.jimu.ctx.swarm.waitBatch({ batchId: batch.id });
        assert.equal(waited.status, 'done');
        assert.equal(waited.completed, true);
        assert.equal(waited.timedOut, false);
        assert.equal(waited.completedWorkers, 3);
        assert.equal(waited.failedWorkers, 0);
        assert.equal(waited.finishedAt !== null, true);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        for (const member of waited.members) {
          assert.equal(member.status, 'done');
          assert.equal(member.reply.startsWith('echo:'), true);
          const storedChild = await env.jimu.ctx.bots.getSession(member.childSessionId);
          assert.equal(storedChild?.kind, 'background');
          assert.equal(storedChild?.originSessionId, frontTurn.sessionId);
          assert.equal(storedChild?.forkFromNodeId, frontTurn.turnNodeId);
        }
        assert.match(waited.summary, /\[code-scan\] done: echo:扫描源码/u);
        assert.match(waited.summary, /\[docs-read\] done: echo:阅读文档/u);

        //M 3. 前台会话原轨迹保持纯净，未受后台并发输出污染。
        const frontSession = await env.jimu.ctx.bots.getSession(frontTurn.sessionId);
        assert.equal(frontSession?.transcript.length, 2);

        //M 4. 验证 waitBatch 超时返回运行中快照，待完成再 waitBatch 正常汇合。
        const slowGate = createDeferred<void>();
        const slowBatch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'slow-reader', workspace: 'proj', lockMode: 'readonly', prompt: '慢速调研' }],
          executor: async () => {
            await slowGate.promise;
            return 'slow-done';
          },
        });
        const timeoutRes = await env.jimu.ctx.swarm.waitBatch({ batchId: slowBatch.id, timeoutMs: 25 });
        assert.equal(timeoutRes.timedOut, true);
        assert.equal(timeoutRes.completed, false);
        assert.equal(timeoutRes.status, 'running');

        slowGate.resolve();
        const doneRes = await env.jimu.ctx.swarm.waitBatch({ batchId: slowBatch.id });
        assert.equal(doneRes.timedOut, false);
        assert.equal(doneRes.completed, true);
        assert.equal(doneRes.status, 'done');
        assert.equal(doneRes.members[0].reply, 'slow-done');

        //M 5. 模拟在真实前台 bots.receiveMessage 工具调用内直接触发 swarm_spawn / swarm_wait / swarm_status（验证零死锁）。
        let spawnedInsideTool = false;
        let toolWaitReply = '';
        env.jimu.ctx.on(
          'session/before-model',
          (req) => {
            if (req.session.row.kind !== 'front' || req.answer !== undefined) return;

            const latest = req.messages[req.messages.length - 1];
            if (latest?.role === 'user' && latest.text === 'trigger-swarm-tool' && !spawnedInsideTool) {
              spawnedInsideTool = true;
              req.answer = {
                text: '正在前台发起后台蜂群工具',
                toolCalls: [
                  {
                    id: 'call_swarm_spawn_1',
                    name: 'swarm_spawn',
                    arguments: {
                      workers: [
                        { workerName: 'tool-worker', workspace: 'docs', lockMode: 'readonly', prompt: '工具派生子任务' },
                      ],
                    },
                  },
                ],
              };
              return;
            }
            if (latest?.role === 'toolResult' && latest.toolCallId === 'call_swarm_spawn_1') {
              const parsed = JSON.parse(latest.text) as { ok: boolean; batch: { id: string } };
              req.answer = {
                text: '等待工具派生的蜂群完成',
                toolCalls: [
                  {
                    id: 'call_swarm_wait_1',
                    name: 'swarm_wait',
                    arguments: { batchId: parsed.batch.id },
                  },
                ],
              };
              return;
            }
            if (latest?.role === 'toolResult' && latest.toolCallId === 'call_swarm_wait_1') {
              toolWaitReply = latest.text;
              req.answer = {
                text: '前台收到蜂群汇总并完成',
                toolCalls: [],
              };
            }
          },
          { prepend: true },
        );

        const toolFlowResult = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          sessionId: frontTurn.sessionId,
          text: 'trigger-swarm-tool',
        });
        assert.equal(toolFlowResult.ok, true);
        assert.equal(toolFlowResult.reply, '前台收到蜂群汇总并完成');
        assert.match(toolWaitReply, /工具派生子任务/u);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. maxDepth = 1 硬拦截：后台会话禁止调 spawnBatch 与 swarm_spawn 工具防套娃', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-sw-maxdepth-');
    try {
      const env = await createSwarmTestApp({ dataDir: tmpDir });
      try {
        const frontTurn = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          text: '根前台会话',
        });

        const batch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'child-1', workspace: 'proj', lockMode: 'readonly', prompt: '后台一级任务' }],
        });
        const waited = await env.jimu.ctx.swarm.waitBatch({ batchId: batch.id });
        const childSessionId = waited.members[0].childSessionId;

        //G 4a. 已派生出的后台子会话禁止再调用 spawnBatch 派生孙会话。
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: childSessionId,
              workers: [{ workerName: 'grandchild', workspace: 'proj', lockMode: 'readonly', prompt: '企图套娃' }],
            }),
          (err: unknown) =>
            err instanceof swarmPlugin.SwarmError && err.statusCode === 403 && err.code === 'MAX_DEPTH_EXCEEDED',
        );

        //G 4b. 直接通过 bots.receiveMessage(kind='background') 创建的独立后台会话同样被 maxDepth=1 拦截。
        const directBg = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          kind: 'background',
          text: '独立后台任务',
        });
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: directBg.sessionId,
              workers: [{ workerName: 'grandchild-2', workspace: 'proj', lockMode: 'readonly', prompt: '企图套娃' }],
            }),
          (err: unknown) =>
            err instanceof swarmPlugin.SwarmError && err.statusCode === 403 && err.code === 'MAX_DEPTH_EXCEEDED',
        );

        //G 4c. 验证 Tools 层面：front 可见 swarm_spawn，background 不可见且调用直接拒绝。
        const frontToolNames = env.jimu.ctx.tools.listForKind('front').map((spec) => spec.name);
        const bgToolNames = env.jimu.ctx.tools.listForKind('background').map((spec) => spec.name);
        assert.equal(frontToolNames.includes('swarm_spawn'), true);
        assert.equal(bgToolNames.includes('swarm_spawn'), false);
        assert.equal(bgToolNames.includes('swarm_status'), true);

        const bgSession = env.jimu.ctx.sessions.get(childSessionId);
        assert.notEqual(bgSession, undefined);
        bgSession!.row.state = 'running';
        const abortCtrl = new AbortController();
        const toolOutcome = await env.jimu.ctx.tools.execute(
          {
            id: 'call_nested_spawn',
            name: 'swarm_spawn',
            arguments: {
              workers: [{ workerName: 'evil-nest', prompt: '后台试图调 swarm_spawn' }],
            },
          },
          bgSession!,
          abortCtrl.signal,
        );
        assert.equal(toolOutcome.isError, true);
        assert.match(toolOutcome.text, /没有这个工具：swarm_spawn/u);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('5. 工作区读写锁：双 readonly 共存、write 与 readonly/write 冲突抛 409 并清理锁、释放后可再获取', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-sw-locks-');
    try {
      const env = await createSwarmTestApp({ dataDir: tmpDir });
      try {
        const frontTurn = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          text: '读写锁并发测试会话',
        });

        //M 5a. 启动持有 proj 双 readonly 锁的在途批次。
        const roGate1 = createDeferred<void>();
        const roBatch1 = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [
            { workerName: 'ro-a', workspace: 'proj', lockMode: 'readonly', prompt: '只读 A' },
            { workerName: 'ro-b', workspace: 'proj', lockMode: 'readonly', prompt: '只读 B' },
          ],
          executor: async () => {
            await roGate1.promise;
            return 'ro1-ok';
          },
        });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 2);

        //M 5b. 同工作区 proj 上第 3 路 readonly 允许并发共存。
        const roGate2 = createDeferred<void>();
        const roBatch2 = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'ro-c', workspace: 'proj', lockMode: 'readonly', prompt: '只读 C' }],
          executor: async () => {
            await roGate2.promise;
            return 'ro2-ok';
          },
        });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 3);

        //G 5c. 同工作区 proj 已有 readonly 时，请求 write（即便同时申请 docs 的 write）必抛 409 且清理 docs 锁！
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: frontTurn.sessionId,
              workers: [
                { workerName: 'docs-writer', workspace: 'docs', lockMode: 'write', prompt: '写 docs' },
                { workerName: 'proj-writer', workspace: 'proj', lockMode: 'write', prompt: '写 proj 撞锁' },
              ],
            }),
          (err: unknown) =>
            err instanceof swarmPlugin.SwarmLockConflictError
            && err.statusCode === 409
            && err.conflicts.length === 3,
        );
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'docs' }).length, 0);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 3);

        //G 5d. 同批次内部互斥（write + readonly / write + write）同样抛 409 并保证零锁泄漏。
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: frontTurn.sessionId,
              workers: [
                { workerName: 'intra-ro', workspace: 'docs', lockMode: 'readonly', prompt: '批内读' },
                { workerName: 'intra-wr', workspace: 'docs', lockMode: 'write', prompt: '批内写' },
              ],
            }),
          (err: unknown) => err instanceof swarmPlugin.SwarmLockConflictError && err.statusCode === 409,
        );
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: frontTurn.sessionId,
              workers: [
                { workerName: 'intra-w1', workspace: 'docs', lockMode: 'write', prompt: '批内写 1' },
                { workerName: 'intra-w2', workspace: 'docs', lockMode: 'write', prompt: '批内写 2' },
              ],
            }),
          (err: unknown) => err instanceof swarmPlugin.SwarmLockConflictError && err.statusCode === 409,
        );
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'docs' }).length, 0);

        //M 5e. 放行全部 readonly 后锁自动清空，随后可顺利获取 proj 的独占 write 锁。
        roGate1.resolve();
        roGate2.resolve();
        await env.jimu.ctx.swarm.waitBatch({ batchId: roBatch1.id });
        await env.jimu.ctx.swarm.waitBatch({ batchId: roBatch2.id });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        const wrGate = createDeferred<void>();
        const writeBatch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'proj-writer-ok', workspace: 'proj', lockMode: 'write', prompt: '独占修改 proj' }],
          executor: async () => {
            await wrGate.promise;
            return 'write-ok';
          },
        });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 1);

        //G 5f. proj 持 write 锁期间，其他 readonly 与 write 均抛 409，而独立工作区 docs 的 write 可正常并行。
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: frontTurn.sessionId,
              workers: [{ workerName: 'blocked-ro', workspace: 'proj', lockMode: 'readonly', prompt: '被写锁阻塞的读' }],
            }),
          (err: unknown) => err instanceof swarmPlugin.SwarmLockConflictError && err.statusCode === 409,
        );
        await assert.rejects(
          async () =>
            env.jimu.ctx.swarm.spawnBatch({
              parentSessionId: frontTurn.sessionId,
              workers: [{ workerName: 'blocked-wr', workspace: 'proj', lockMode: 'write', prompt: '被写锁阻塞的写' }],
            }),
          (err: unknown) => err instanceof swarmPlugin.SwarmLockConflictError && err.statusCode === 409,
        );

        const docsWriteBatch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'docs-parallel-wr', workspace: 'docs', lockMode: 'write', prompt: '并行写 docs' }],
        });
        const docsDone = await env.jimu.ctx.swarm.waitBatch({ batchId: docsWriteBatch.id });
        assert.equal(docsDone.status, 'done');

        //M 5g. write 批次完成后锁自动释放，再次获取 proj write 锁成功。
        wrGate.resolve();
        const wrDone = await env.jimu.ctx.swarm.waitBatch({ batchId: writeBatch.id });
        assert.equal(wrDone.status, 'done');
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        const reacquiredBatch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'reacquire-wr', workspace: 'proj', lockMode: 'write', prompt: '再次获取 write 锁' }],
        });
        const reacquiredDone = await env.jimu.ctx.swarm.waitBatch({ batchId: reacquiredBatch.id });
        assert.equal(reacquiredDone.status, 'done');
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '6. 级联中止 abortBatch、父中止信号与 dispose：触发后在途子会话收到 AbortSignal 且工作区锁归零',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-sw-abort-');
    try {
      const env = await createSwarmTestApp({
        dataDir: tmpDir,
        swarmConfig: { patrolIntervalMs: 50 },
      });
      let envClosed = false;
      try {
        const frontTurn = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          text: '级联中止验证会话',
        });

        //M 6a. 显式调用 abortBatch：所有在途自定义 worker 收到 AbortSignal 且锁立即归零。
        const seenSignals: AbortSignal[] = [];
        let abortCallbacksTriggered = 0;
        const batchA = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [
            { workerName: 'slow-1', workspace: 'proj', lockMode: 'write', prompt: '长耗时任务 1' },
            { workerName: 'slow-2', workspace: 'docs', lockMode: 'readonly', prompt: '长耗时任务 2' },
          ],
          executor: (execCtx) => {
            seenSignals.push(execCtx.signal);
            return new Promise((_resolve, reject) => {
              execCtx.signal.addEventListener(
                'abort',
                () => {
                  abortCallbacksTriggered += 1;
                  reject(new Error('worker aborted by signal'));
                },
                { once: true },
              );
            });
          },
        });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 2);

        const abortedA = await env.jimu.ctx.swarm.abortBatch({
          batchId: batchA.id,
          reason: '老板要求立即停工',
        });
        assert.equal(abortedA.status, 'aborted');
        assert.equal(abortedA.finishedAt !== null, true);
        assert.equal(seenSignals.length, 2);
        assert.equal(seenSignals.every((sig) => sig.aborted), true);
        assert.equal(abortCallbacksTriggered, 2);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);
        for (const m of abortedA.members) {
          assert.equal(m.status, 'aborted');
          assert.equal(m.error, '老板要求立即停工');
        }

        //M 6b. 真实 bots.receiveMessage 后台子会话同样响应级联中止（Session.stop 触发 req.signal.aborted）。
        let realChildSignalAborted = false;
        const childStartedGate = createDeferred<void>();
        env.jimu.ctx.on(
          'session/before-model',
          (req): Promise<void> | void => {
            if (req.session.row.kind !== 'background') return undefined;

            const latest = req.messages[req.messages.length - 1];
            if (latest?.role === 'user' && latest.text === 'hang-real-child-until-abort') {
              childStartedGate.resolve();
              return new Promise<void>((resolve) => {
                if (req.signal.aborted) {
                  realChildSignalAborted = true;
                  resolve();
                  return;
                }
                req.signal.addEventListener(
                  'abort',
                  () => {
                    realChildSignalAborted = true;
                    resolve();
                  },
                  { once: true },
                );
              });
            }
            return undefined;
          },
          { prepend: true },
        );

        const batchReal = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [
            { workerName: 'real-bg', workspace: 'proj', lockMode: 'write', prompt: 'hang-real-child-until-abort' },
          ],
        });
        await childStartedGate.promise;
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 1);

        const abortedReal = await env.jimu.ctx.swarm.abortBatch({ batchId: batchReal.id, reason: '喊停真实子会话' });
        assert.equal(abortedReal.status, 'aborted');
        assert.equal(realChildSignalAborted, true);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        //M 6c. 传入父级 AbortSignal 触发级联中止并释放工作区锁。
        const parentCtrl = new AbortController();
        let parentAbortChildHit = false;
        const batchBySignal = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          signal: parentCtrl.signal,
          workers: [{ workerName: 'sig-worker', workspace: 'proj', lockMode: 'write', prompt: '监听父信号' }],
          executor: (execCtx) =>
            new Promise((_resolve, reject) => {
              execCtx.signal.addEventListener(
                'abort',
                () => {
                  parentAbortChildHit = true;
                  reject(new Error('parent signal aborted'));
                },
                { once: true },
              );
            }),
        });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'proj' }).length, 1);
        parentCtrl.abort();
        const waitedBySignal = await env.jimu.ctx.swarm.waitBatch({ batchId: batchBySignal.id });
        assert.equal(waitedBySignal.status, 'aborted');
        assert.equal(parentAbortChildHit, true);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        //M 6d. 前台父 Session.stop() 触发 session/change 自动级联中止。
        const frontSessionObj = env.jimu.ctx.sessions.get(frontTurn.sessionId);
        assert.notEqual(frontSessionObj, undefined);
        let sessionStopChildHit = false;
        const batchBySessionStop = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'ses-stop-worker', workspace: 'docs', lockMode: 'write', prompt: '随父会话停止' }],
          executor: (execCtx) =>
            new Promise((_resolve, reject) => {
              execCtx.signal.addEventListener(
                'abort',
                () => {
                  sessionStopChildHit = true;
                  reject(new Error('parent session stopped'));
                },
                { once: true },
              );
            }),
        });
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks({ workspace: 'docs' }).length, 1);
        frontSessionObj!.stop('前台会话主动终止');
        const waitedByStop = await env.jimu.ctx.swarm.waitBatch({ batchId: batchBySessionStop.id });
        assert.equal(waitedByStop.status, 'aborted');
        assert.equal(sessionStopChildHit, true);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        //M 6e. 验证 dispose()（env.close）时立刻清理定时巡检器并级联中止所有在途批次与锁。
        const swarmSvcRef = env.jimu.ctx.swarm;
        let disposeChildAborted = false;
        await swarmSvcRef.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'dispose-worker', workspace: 'proj', lockMode: 'write', prompt: '停机时清理' }],
          executor: (execCtx) =>
            new Promise((_resolve, reject) => {
              execCtx.signal.addEventListener(
                'abort',
                () => {
                  disposeChildAborted = true;
                  reject(new Error('disposed'));
                },
                { once: true },
              );
            }),
        });
        assert.equal(swarmSvcRef.getActiveWorkspaceLocks().length, 1);
        await env.close();
        envClosed = true;
        assert.equal(disposeChildAborted, true);
        assert.equal(swarmSvcRef.getActiveWorkspaceLocks().length, 0);
      } finally {
        if (!envClosed) {
          await env.close();
        }
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
    },
  );

  void test.it('7. 零 Token 周期巡检 runPatrolTick：空队列 0 模型调用，到期 bot+auto 后台认领完成，humanOnly 100% 不碰', async () => {
    const tmpNoTasks = testTmp.createTestTempDir('jimu-s5-sw-notask-');
    const tmpPatrol = testTmp.createTestTempDir('jimu-s5-sw-patrol-');

    try {
      //M 7a. 未挂载 ctx.tasks 时立刻零开销返回全零统计，0 模型调用。
      const envNoTasks = await createSwarmTestApp({ dataDir: tmpNoTasks, withTasks: false });
      try {
        let modelCalls = 0;
        envNoTasks.jimu.ctx.on('session/before-model', () => {
          modelCalls += 1;
        });
        const noTaskTick = await envNoTasks.jimu.ctx.swarm.runPatrolTick();
        assert.equal(noTaskTick.scanned, 0);
        assert.equal(noTaskTick.dispatched, 0);
        assert.equal(noTaskTick.skipped, 0);
        assert.equal(modelCalls, 0);
      } finally {
        await envNoTasks.close();
      }

      //M 7b. 挂载 tasks：空队列 / 仅含 humanOnly、watch、未来未到期任务时，零模型调用！
      const env = await createSwarmTestApp({ dataDir: tmpPatrol, withTasks: true });
      try {
        let modelCallCount = 0;
        const modelSessionsSeen: Array<{ id: string; kind: string }> = [];
        env.jimu.ctx.on('session/before-model', (req) => {
          modelCallCount += 1;
          modelSessionsSeen.push({ id: req.session.row.id, kind: req.session.row.kind });
        });

        const frontChat = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          text: '老板正常前台聊天记录',
        });
        const baselineCalls = modelCallCount;
        const baseTimeMs = 1_700_000_000_000;

        const emptyTick = await env.jimu.ctx.swarm.runPatrolTick({ nowMs: baseTimeMs });
        assert.equal(emptyTick.scanned, 0);
        assert.equal(emptyTick.dispatched, 0);
        assert.equal(emptyTick.skipped, 0);
        assert.equal(modelCallCount, baselineCalls);

        const humanOnlyTask = await env.jimu.ctx.tasks.createTask({
          title: '老板个人私事待办（严禁巡检触碰）',
          executor: 'human',
          patrol: 'none',
          humanOnly: true,
          status: 'todo',
          remindAt: baseTimeMs - 5_000,
        });
        const watchOnlyTask = await env.jimu.ctx.tasks.createTask({
          title: '仅观测提醒不自动派发',
          executor: 'bot',
          patrol: 'watch',
          status: 'todo',
          remindAt: baseTimeMs - 5_000,
        });
        const futureAutoTask = await env.jimu.ctx.tasks.createTask({
          title: '尚未到期的 auto 任务',
          executor: 'bot',
          patrol: 'auto',
          status: 'todo',
          remindAt: baseTimeMs + 60_000,
        });

        const dryTick = await env.jimu.ctx.swarm.runPatrolTick({ nowMs: baseTimeMs });
        assert.equal(dryTick.scanned, 0);
        assert.equal(dryTick.dispatched, 0);
        assert.equal(dryTick.skipped, 0);
        assert.equal(modelCallCount, baselineCalls, '空队列/无到期 auto 任务严禁触发任何模型调用');

        //M 7c. 构造 1 个被占坑互斥锁冲突（409）阻塞的 auto 任务 + 1 个可执行的到期 bot+auto 任务。
        await env.jimu.ctx.tasks.createTask({
          title: '正在持有互斥锁的任务',
          executor: 'bot',
          patrol: 'none',
          status: 'doing',
          lockTags: ['repo-critical'],
        });
        const conflictAutoTask = await env.jimu.ctx.tasks.createTask({
          title: '因 lockTags 409 冲突被巡检跳过的任务',
          executor: 'bot',
          patrol: 'auto',
          priority: 0,
          status: 'todo',
          workspace: 'docs',
          lockTags: ['repo-critical'],
          remindAt: baseTimeMs - 2_000,
        });
        const dueAutoTask = await env.jimu.ctx.tasks.createTask({
          title: '到期自动巡检修复日志任务',
          description: '扫描并汇总近期告警状态',
          executor: 'bot',
          patrol: 'auto',
          priority: 1,
          owner: 'worker-b',
          workspace: 'proj',
          status: 'todo',
          remindAt: baseTimeMs - 1_000,
        });

        const activeTick = await env.jimu.ctx.swarm.runPatrolTick({ nowMs: baseTimeMs });
        assert.equal(activeTick.scanned, 2);
        assert.equal(activeTick.dispatched, 1);
        assert.equal(activeTick.skipped, 1);
        assert.equal(modelCallCount > baselineCalls, true);
        assert.equal(env.jimu.ctx.swarm.getActiveWorkspaceLocks().length, 0);

        //G 核验到期 auto 任务已由独立 background 会话完成并回写结果，且前台聊天窗口 0 污染。
        const doneAuto = await env.jimu.ctx.tasks.getTask({ id: dueAutoTask.id });
        assert.equal(doneAuto?.status, 'done');
        assert.equal(doneAuto?.sessionId !== null && doneAuto.sessionId !== frontChat.sessionId, true);
        assert.match(doneAuto?.resultSummary ?? '', /^echo:\[定时后台巡检任务 /u);
        const patrolSessionId = doneAuto?.sessionId ?? '';
        const patrolSession = await env.jimu.ctx.bots.getSession(patrolSessionId);
        assert.equal(patrolSession?.kind, 'background');

        //G 核验 409 冲突、humanOnly、watch 与未到期任务均未被错误推进。
        const conflictReloaded = await env.jimu.ctx.tasks.getTask({ id: conflictAutoTask.id });
        assert.equal(conflictReloaded?.status, 'todo');
        const humanReloaded = await env.jimu.ctx.tasks.getTask({ id: humanOnlyTask.id });
        assert.equal(humanReloaded?.status, 'todo');
        assert.equal(humanReloaded?.sessionId, null);
        const watchReloaded = await env.jimu.ctx.tasks.getTask({ id: watchOnlyTask.id });
        assert.equal(watchReloaded?.status, 'todo');
        const futureReloaded = await env.jimu.ctx.tasks.getTask({ id: futureAutoTask.id });
        assert.equal(futureReloaded?.status, 'todo');

        const frontReloaded = await env.jimu.ctx.bots.getSession(frontChat.sessionId);
        assert.equal(frontReloaded?.transcript.length, 2, '后台巡检绝不能污染前台聊天窗口');
        const postBaselineSeen = modelSessionsSeen.slice(baselineCalls);
        assert.equal(postBaselineSeen.every((entry) => entry.kind === 'background'), true);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpNoTasks);
      testTmp.removeTestTempDir(tmpPatrol);
    }
  });

  void test.it(
    '8. SEC-01 HTTP 路由鉴权：远端未鉴权 401（含伪造 X-Forwarded-For）+ Bearer 放行与全路由闭环',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-sw-http-');
    const apiToken = 'swarm-boss-admin-token-9988';

    try {
      const env = await createSwarmTestApp({
        dataDir: tmpDir,
        token: apiToken,
        startHttp: true,
        withTasks: true,
      });

      try {
        const app = env.httpServer!.getFastify();

        //G 8a. 全部 5 个路由对未携带令牌的远端请求（即使伪造 X-Forwarded-For）一律返回 401 SEC-01。
        const protectedProbes: ReadonlyArray<{
          readonly method: 'GET' | 'POST';
          readonly url: string;
          readonly payload?: Record<string, unknown>;
        }> = [
          { method: 'GET', url: '/api/swarm/batches' },
          { method: 'GET', url: '/api/swarm/batches/swb_nonexistent' },
          { method: 'POST', url: '/api/swarm/batches/swb_nonexistent/abort', payload: { reason: 'unauth' } },
          { method: 'GET', url: '/api/swarm/locks' },
          { method: 'POST', url: '/api/swarm/patrol/tick', payload: {} },
        ];
        for (const probe of protectedProbes) {
          const deniedRes = await app.inject({
            method: probe.method,
            url: probe.url,
            remoteAddress: '10.10.10.20',
            headers: { 'x-forwarded-for': '127.0.0.1' },
            payload: probe.payload,
          });
          assert.equal(deniedRes.statusCode, 401, `预期远端未鉴权访问 ${probe.url} 返回 401`);
          const deniedJson = deniedRes.json<{ ok: boolean; code: string }>();
          assert.equal(deniedJson.ok, false);
          assert.equal(deniedJson.code, 'SEC-01');
        }

        //M 8b. 远端携带合法 Bearer 令牌完成全套 HTTP 路由闭环。
        const frontTurn = await env.jimu.ctx.bots.receiveMessage({
          bot: 'alpha',
          text: 'HTTP 测试前台会话',
        });
        const gate = createDeferred<void>();
        const slowBatch = await env.jimu.ctx.swarm.spawnBatch({
          parentSessionId: frontTurn.sessionId,
          workers: [{ workerName: 'http-worker', workspace: 'proj', lockMode: 'write', prompt: 'HTTP 检查锁与中止' }],
          executor: async (execCtx) => {
            await new Promise<void>((resolve, reject) => {
              const onAbort = (): void => {
                reject(new Error('http aborted'));
              };
              execCtx.signal.addEventListener('abort', onAbort, { once: true });
              void gate.promise.then(resolve);
            });
            return 'done';
          },
        });

        const locksRes = await app.inject({
          method: 'GET',
          url: '/api/swarm/locks',
          remoteAddress: '10.10.10.20',
          headers: { authorization: `Bearer ${apiToken}` },
        });
        assert.equal(locksRes.statusCode, 200);
        const locksBody = locksRes.json<{ ok: boolean; count: number; locks: Array<{ batchId: string }> }>();
        assert.equal(locksBody.ok, true);
        assert.equal(locksBody.count, 1);
        assert.equal(locksBody.locks[0].batchId, slowBatch.id);

        const listRes = await app.inject({
          method: 'GET',
          url: `/api/swarm/batches?parentSessionId=${frontTurn.sessionId}&status=running`,
          remoteAddress: '10.10.10.20',
          headers: { authorization: `Bearer ${apiToken}` },
        });
        assert.equal(listRes.statusCode, 200);
        assert.equal(listRes.json<{ count: number }>().count, 1);

        const getRes = await app.inject({
          method: 'GET',
          url: `/api/swarm/batches/${slowBatch.id}`,
          remoteAddress: '10.10.10.20',
          headers: { authorization: `Bearer ${apiToken}` },
        });
        assert.equal(getRes.statusCode, 200);
        assert.equal(getRes.json<{ batch: { id: string } }>().batch.id, slowBatch.id);

        const abortRes = await app.inject({
          method: 'POST',
          url: `/api/swarm/batches/${slowBatch.id}/abort`,
          remoteAddress: '10.10.10.20',
          headers: { authorization: `Bearer ${apiToken}` },
          payload: { reason: 'HTTP 远程中止' },
        });
        assert.equal(abortRes.statusCode, 200);
        const abortBody = abortRes.json<{ ok: boolean; batch: { status: string } }>();
        assert.equal(abortBody.ok, true);
        assert.equal(abortBody.batch.status, 'aborted');

        const locksAfterRes = await app.inject({
          method: 'GET',
          url: '/api/swarm/locks',
          remoteAddress: '10.10.10.20',
          headers: { authorization: `Bearer ${apiToken}` },
        });
        assert.equal(locksAfterRes.statusCode, 200);
        assert.equal(locksAfterRes.json<{ count: number }>().count, 0);

        const tickRes = await app.inject({
          method: 'POST',
          url: '/api/swarm/patrol/tick',
          remoteAddress: '10.10.10.20',
          headers: { authorization: `Bearer ${apiToken}` },
          payload: {},
        });
        assert.equal(tickRes.statusCode, 200);
        const tickBody = tickRes.json<{ ok: boolean; scanned: number; dispatched: number; skipped: number }>();
        assert.equal(tickBody.ok, true);
        assert.equal(tickBody.scanned, 0);
        assert.equal(tickBody.dispatched, 0);
        assert.equal(tickBody.skipped, 0);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
    },
  );
});
