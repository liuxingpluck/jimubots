/**
 * Stage 5 Phase 3 远端机器人适配器与 130⇄132 双中控协同（relay 插件）全量自动化测试：
 * 1. 双驱动 Drizzle Schema（SQLite + MySQL）与 RELAY_LATEST_DDL 导出完整对齐；
 * 2. `#762` schema_version 守卫（空库建表、同版本重启保持时间戳与序列号连续、缺失/错版本 Fail-Fast 零篡改）；
 * 3. 右侧消费者架构隔离铁律（严禁监听或篡改 `channel/before-receive`，回执走 `channel/send` 原路回传）；
 * 4. 远端节点注册、心跳与 Lease TTL 过期自动转 `stale` 回收（含 `sweepExpiredLeases` 与断线恢复）；
 * 5. `enqueueInbound` + `pollInbox` + `replyMessage`（含 `alsoCloseIds` 事务批量关单根治连发积压）；
 * 6. `peerSend`（130⇄132）透传 `originSessionId` + `forkFromNodeId` 与 **`maxHops = 1` 硬防乒乓死循环**；
 * 7. 32MB 附件安全传输（`SEC-05` `validateMediaResponse` 体积/MIME 白名单 + `SEC-03` 防路径穿越 + 外链校验）；
 * 8. `SEC-02` 敏感字段入出库全量脱敏（`password_scrypt`/`password_sha256`/`api_key`/`Bearer`/`sk-*`）；
 * 9. `SEC-01` 远端未鉴权 401（含伪造 `X-Forwarded-For`）、Bearer 放行、双令牌角色隔离严禁 `worker_relay` 自审批及工具闭环。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as relayPlugin from '../src/plugins/collab/index.ts';
import * as dbDriver from '../src/plugins/db/drivers/DbDriver.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as dbSchema from '../src/plugins/db/Schema.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 构造 Stage 5 relay 插件隔离测试配置 YAML。 */
function buildStage5ConfigYaml(options: {
  readonly adminToken?: string;
  readonly serverWorkerToken?: string;
  readonly workerToken?: string;
  readonly workerTokens?: Readonly<Record<string, string>>;
} = {}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${options.adminToken ?? ''}"`,
  ];
  if (options.serverWorkerToken !== undefined) {
    lines.push(`  worker_token: "${options.serverWorkerToken}"`);
  }
  lines.push(
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    'bots:',
    '  - id: relay-tester',
    '    name: 协同测试机',
    '    model: mock/echo',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  );
  if (options.workerToken !== undefined || options.workerTokens !== undefined) {
    lines.push('relay:');
    if (options.workerToken !== undefined) {
      lines.push(`  workerToken: "${options.workerToken}"`);
    }
    if (options.workerTokens !== undefined) {
      lines.push('  workerTokens:');
      for (const [workerKey, workerTok] of Object.entries(options.workerTokens)) {
        lines.push(`    ${workerKey}: "${workerTok}"`);
      }
    }
  }
  return lines.join('\n');
}

/** 构造已装配好 relay 插件（及可选 approval / HTTP 服务）的隔离测试应用。 */
async function createRelayTestApp(options: {
  readonly dataDir: string;
  readonly adminToken?: string;
  readonly serverWorkerToken?: string;
  readonly workerToken?: string;
  readonly workerTokens?: Readonly<Record<string, string>>;
  readonly relayConfig?: relayPlugin.RelayPluginConfig;
  readonly startHttp?: boolean;
  readonly withApproval?: boolean;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildStage5ConfigYaml({
      adminToken: options.adminToken,
      serverWorkerToken: options.serverWorkerToken,
      workerToken: options.workerToken,
      workerTokens: options.workerTokens,
    }),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    if (options.withApproval === true) {
      await jimu.ctx.plugin(pluginsIndex.getPlugin('security-gate')!);
    }
    let collabConfig: Record<string, unknown> | undefined;
    if (options.relayConfig !== undefined) {
      collabConfig = { relay: options.relayConfig };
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

/** 只读检查 SQLite 数据库中 schema_version 与 relay 表列信息（绝不修改旧库）。 */
async function inspectRelayDbReadonly(dbPath: string): Promise<{
  readonly hasSchemaVersion: boolean;
  readonly hasWorkersTable: boolean;
  readonly hasMessagesTable: boolean;
  readonly workerCols: string[];
  readonly messageCols: string[];
  readonly schemaVersionRows: Array<{ component: string; version: number; updated_at: number }>;
}> {
  const roDrv = sqliteDriverMod.createSqliteDriver({
    dialect: 'sqlite',
    location: dbPath,
    readonly: true,
  });
  try {
    const hasSchemaVersion = await roDrv.tableExists('schema_version');
    const hasWorkersTable = await roDrv.tableExists('relay_workers');
    const hasMessagesTable = await roDrv.tableExists('relay_messages');
    let workerCols: string[] = [];
    if (hasWorkersTable) {
      const rows = await roDrv.query<{ name: string }>('PRAGMA table_info(`relay_workers`);');
      workerCols = rows.map((colRow) => colRow.name);
    }
    let messageCols: string[] = [];
    if (hasMessagesTable) {
      const rows = await roDrv.query<{ name: string }>('PRAGMA table_info(`relay_messages`);');
      messageCols = rows.map((colRow) => colRow.name);
    }
    let schemaVersionRows: Array<{ component: string; version: number; updated_at: number }> = [];
    if (hasSchemaVersion) {
      schemaVersionRows = await roDrv.query<{ component: string; version: number; updated_at: number }>(
        'SELECT component, version, updated_at FROM `schema_version` ORDER BY component;',
      );
    }
    return {
      hasSchemaVersion,
      hasWorkersTable,
      hasMessagesTable,
      workerCols,
      messageCols,
      schemaVersionRows,
    };
  } finally {
    await roDrv.close();
  }
}

void test.describe('Stage 5 Phase 3：远端机器人适配器与 130⇄132 双中控协同（relay 插件）', () => {
  void test.it('1. 双驱动 Drizzle Schema（SQLite + MySQL）与 RELAY_LATEST_DDL 导出完整对齐', () => {
    assert.equal(relayPlugin.RELAY_SCHEMA_COMPONENT, 'relay');
    assert.equal(relayPlugin.RELAY_SCHEMA_VERSION, 1);
    assert.equal(relayPlugin.relayWorkersTable.tableName, 'relay_workers');
    assert.equal(relayPlugin.relayMessagesTable.tableName, 'relay_messages');

    const expectedWorkerCols = [
      'worker_id',
      'display_name',
      'endpoint',
      'capabilities',
      'status',
      'lease_ttl_ms',
      'last_heartbeat_at',
      'registered_at',
      'updated_at',
    ];
    const workerMappedCols = Object.values(relayPlugin.relayWorkersTable.columns);
    for (const reqCol of expectedWorkerCols) {
      assert.equal(workerMappedCols.includes(reqCol), true, `relayWorkersTable 缺少物理列 ${reqCol}`);
    }

    const expectedMsgCols = [
      'id',
      'direction',
      'from_worker',
      'to_worker',
      'session_id',
      'origin_session_id',
      'fork_from_node_id',
      'task_id',
      'hop_count',
      'state',
      'text',
      'reply_text',
      'attachments',
      'created_at',
      'replied_at',
    ];
    const msgMappedCols = Object.values(relayPlugin.relayMessagesTable.columns);
    for (const reqCol of expectedMsgCols) {
      assert.equal(msgMappedCols.includes(reqCol), true, `relayMessagesTable 缺少物理列 ${reqCol}`);
    }

    const workerSqliteKeys = Object.keys(relayPlugin.relayWorkers);
    const workerMysqlKeys = Object.keys(relayPlugin.relayWorkersMysql);
    for (const jsKey of Object.keys(relayPlugin.relayWorkersTable.columns)) {
      assert.equal(workerSqliteKeys.includes(jsKey), true, `SQLite relayWorkers 缺少字段 ${jsKey}`);
      assert.equal(workerMysqlKeys.includes(jsKey), true, `MySQL relayWorkers 缺少字段 ${jsKey}`);
    }

    const msgSqliteKeys = Object.keys(relayPlugin.relayMessages);
    const msgMysqlKeys = Object.keys(relayPlugin.relayMessagesMysql);
    for (const jsKey of Object.keys(relayPlugin.relayMessagesTable.columns)) {
      assert.equal(msgSqliteKeys.includes(jsKey), true, `SQLite relayMessages 缺少字段 ${jsKey}`);
      assert.equal(msgMysqlKeys.includes(jsKey), true, `MySQL relayMessages 缺少字段 ${jsKey}`);
    }

    const sqliteDdl = dbDriver.resolveDialectSql(relayPlugin.RELAY_LATEST_DDL, 'sqlite');
    const mysqlDdl = dbDriver.resolveDialectSql(relayPlugin.RELAY_LATEST_DDL, 'mysql');
    assert.match(sqliteDdl, /CREATE TABLE IF NOT EXISTS `relay_workers`/u);
    assert.match(sqliteDdl, /CREATE TABLE IF NOT EXISTS `relay_messages`/u);
    assert.match(mysqlDdl, /`worker_id` VARCHAR\(191\) NOT NULL PRIMARY KEY/u);
    assert.match(mysqlDdl, /`id` BIGINT NOT NULL PRIMARY KEY/u);
    assert.match(mysqlDdl, /`last_heartbeat_at` BIGINT NOT NULL/u);
    assert.equal(mysqlDdl.includes('TEXT PRIMARY KEY'), false);
    assert.equal(sqliteDdl.includes('ALTER TABLE'), false);
    assert.equal(mysqlDdl.includes('ALTER TABLE'), false);
  });

  void test.it(
    '2. #762 schema_version 守卫：空库建表、同版本重启保持时间戳与序列号连续、老库缺/错版本 Fail-Fast',
    { timeout: 60_000 },
    async () => {
      const tmpFresh = testTmp.createTestTempDir('jimu-s5-sv-fresh-');
      const tmpMissing = testTmp.createTestTempDir('jimu-s5-sv-missing-');
      const tmpMismatch = testTmp.createTestTempDir('jimu-s5-sv-mismatch-');

      try {
        //M 2a. 全新空库：建最新版表并写 schema_version(relay -> v1)，且无 db_migrations。
        let initialUpdatedAt = 0;
        let firstMessageId = 0;
        const env1 = await createRelayTestApp({ dataDir: tmpFresh });
        try {
          const ver1 = await env1.jimu.ctx.db.getSchemaVersion('relay');
          assert.equal(ver1?.version, 1);
          assert.equal((ver1?.updatedAt ?? 0) > 0, true);
          initialUpdatedAt = ver1?.updatedAt ?? 0;
          const hasMigrationsTable = await env1.jimu.ctx.db.tableExists('db_migrations');
          assert.equal(hasMigrationsTable, false);

          await env1.jimu.ctx.relay.registerWorker({
            workerId: 'HanXin-130',
            displayName: '韩信-130',
            capabilities: ['code', 'review'],
          });
          const msg1 = await env1.jimu.ctx.relay.enqueueInbound({
            toWorker: 'HanXin-130',
            fromWorker: 'feishu:boss',
            text: '第一条跨重启持久消息',
          });
          firstMessageId = msg1.id;
          assert.equal(firstMessageId, 1);
        } finally {
          await env1.close();
        }

        //M 2b. 同版本重启：放行且不改写 updated_at，新增消息自增 ID 从 2 连续接续。
        const env2 = await createRelayTestApp({ dataDir: tmpFresh });
        try {
          const ver2 = await env2.jimu.ctx.db.getSchemaVersion('relay');
          assert.equal(ver2?.version, 1);
          assert.equal(ver2?.updatedAt, initialUpdatedAt);

          const workerReloaded = await env2.jimu.ctx.relay.getWorker({ workerId: 'HanXin-130' });
          assert.equal(workerReloaded?.displayName, '韩信-130');

          const msg2 = await env2.jimu.ctx.relay.enqueueInbound({
            toWorker: 'HanXin-130',
            text: '重启后第二条消息',
          });
          assert.equal(msg2.id, firstMessageId + 1);
        } finally {
          await env2.close();
        }

        //M 2c. 构造已有 relay 表但缺少 relay schema_version 记录的老库 -> Fail-Fast 且零篡改。
        const missingApp = await mainMod.createApp({
          dataDir: tmpMissing,
          configYaml: buildStage5ConfigYaml(),
          startHttp: false,
        });
        const missingDbPath = path.join(tmpMissing, 'data', 'jimubots.db');
        try {
          const sqliteDdl = dbDriver.resolveDialectSql(relayPlugin.RELAY_LATEST_DDL, 'sqlite');
          await missingApp.ctx.db.executeDdl(sqliteDdl);

          let missingErrMsg = '';
          try {
            await missingApp.ctx.plugin(pluginsIndex.getPlugin('collab')!);
            assert.fail('预期缺少 relay schema_version 时必须 Fail-Fast 抛错');
          } catch (err: unknown) {
            missingErrMsg = (err as Error).message;
          }
          assert.match(missingErrMsg, /Fail-Fast/u);
          assert.match(missingErrMsg, /schema_version/u);
          assert.match(missingErrMsg, /Db_Migrate\.ts/u);
        } finally {
          await missingApp.close();
        }

        const missingInspected = await inspectRelayDbReadonly(missingDbPath);
        assert.equal(missingInspected.hasWorkersTable, true);
        assert.equal(missingInspected.hasMessagesTable, true);
        assert.equal(missingInspected.schemaVersionRows.some((row) => row.component === 'relay'), false);

        //M 2d. 构造 schema_version 存在但版本不匹配（relay -> v99）的老库 -> Fail-Fast 且原样保留 v99。
        const mismatchApp = await mainMod.createApp({
          dataDir: tmpMismatch,
          configYaml: buildStage5ConfigYaml(),
          startHttp: false,
        });
        const mismatchDbPath = path.join(tmpMismatch, 'data', 'jimubots.db');
        try {
          await mismatchApp.ctx.db.executeDdl(dbSchema.SCHEMA_VERSION_DDL);
          await mismatchApp.ctx.db.executeDdl(relayPlugin.RELAY_LATEST_DDL);
          await mismatchApp.ctx.db.upsert(
            dbSchema.schemaVersionTable,
            { component: 'relay', version: 99, updatedAt: 123456 },
            'component',
            ['version', 'updatedAt'],
          );

          let mismatchErrMsg = '';
          try {
            await mismatchApp.ctx.plugin(pluginsIndex.getPlugin('collab')!);
            assert.fail('预期 relay 版本不匹配时必须 Fail-Fast 抛错');
          } catch (err: unknown) {
            mismatchErrMsg = (err as Error).message;
          }
          assert.match(mismatchErrMsg, /Fail-Fast/u);
          assert.match(mismatchErrMsg, /v99/u);
          assert.match(mismatchErrMsg, /v1/u);
        } finally {
          await mismatchApp.close();
        }

        const mismatchInspected = await inspectRelayDbReadonly(mismatchDbPath);
        const relayVerAfter = mismatchInspected.schemaVersionRows.find((row) => row.component === 'relay');
        assert.equal(relayVerAfter?.version, 99);
        assert.equal(relayVerAfter?.updated_at, 123456);
      } finally {
        testTmp.removeTestTempDir(tmpFresh);
        testTmp.removeTestTempDir(tmpMissing);
        testTmp.removeTestTempDir(tmpMismatch);
      }
    },
  );

  void test.it('3. 右侧消费者隔离铁律：严禁挂接 channel/before-receive，回执仅走 channel/send', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-consumer-');
    try {
      const env = await createRelayTestApp({ dataDir: tmpDir });
      try {
        //G 验证源码中未挂接 channel/before-receive：派发 channel/before-receive 载荷原封不动且零拦截。
        const beforeReceivePayload = { channel: 'feishu', text: 'hello boss', touchedByRelay: false };
        await env.jimu.ctx.serial('channel/before-receive' as never, beforeReceivePayload as never);
        assert.equal(beforeReceivePayload.touchedByRelay, false);
        assert.equal(beforeReceivePayload.text, 'hello boss');

        //M 校验回执时通过 channel/send 事件将结果与上下文原路送出。
        const sentEvents: relayPlugin.RelayChannelSendPayload[] = [];
        env.jimu.ctx.on('channel/send', (payload) => {
          sentEvents.push(payload);
        });

        const enqueued = await env.jimu.ctx.relay.enqueueInbound({
          toWorker: 'HanXin-130',
          fromWorker: 'feishu:ou_boss',
          text: '请分析 Phase 3 Relay 设计',
          sessionId: 'ses_front_01',
          originSessionId: 'ses_root_00',
          forkFromNodeId: 'node_00',
        });

        await env.jimu.ctx.relay.replyMessage({
          id: enqueued.id,
          workerId: 'HanXin-130',
          text: '已完成分析并交付代码',
        });

        assert.equal(sentEvents.length, 1);
        assert.equal(sentEvents[0]?.source, 'relay');
        assert.equal(sentEvents[0]?.messageId, enqueued.id);
        assert.equal(sentEvents[0]?.sessionId, 'ses_front_01');
        assert.equal(sentEvents[0]?.originSessionId, 'ses_root_00');
        assert.equal(sentEvents[0]?.forkFromNodeId, 'node_00');
        assert.equal(sentEvents[0]?.fromWorker, 'HanXin-130');
        assert.equal(sentEvents[0]?.toWorker, 'feishu:ou_boss');
        assert.equal(sentEvents[0]?.text, '已完成分析并交付代码');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. Worker 注册、心跳续租、Lease TTL 过期转 stale 回收与 SEC-05 端点校验', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-workers-');
    try {
      const env = await createRelayTestApp({ dataDir: tmpDir });
      try {
        const staleEvents: relayPlugin.RelayWorkerRecord[] = [];
        env.jimu.ctx.on('relay/worker-stale', (worker) => {
          staleEvents.push(worker);
        });

        //G SEC-05 校验回调端点：禁止云元数据与本机运维端口段。
        await assert.rejects(
          () =>
            env.jimu.ctx.relay.registerWorker({
              workerId: 'Bad-Worker',
              endpoint: 'http://169.254.169.254/latest/meta-data',
            }),
          /SEC-05/u,
        );
        await assert.rejects(
          () =>
            env.jimu.ctx.relay.registerWorker({
              workerId: 'Loop-Worker',
              endpoint: 'http://127.0.0.1:30186/callback',
            }),
          /SEC-05/u,
        );

        const w130 = await env.jimu.ctx.relay.registerWorker({
          workerId: 'HanXin-130',
          displayName: '韩信 130',
          endpoint: 'http://127.0.0.1:19130/hook',
          capabilities: ['architect', 'review', 'architect'],
          leaseTtlMs: 5000,
          nowMs: 10_000,
        });
        assert.equal(w130.status, 'online');
        assert.deepEqual(w130.capabilities, ['architect', 'review']);

        const w132 = await env.jimu.ctx.relay.registerWorker({
          workerId: 'HaJiMi-132',
          displayName: '哈基米 132',
          capabilities: ['coder', 'test'],
          leaseTtlMs: 20_000,
          nowMs: 10_000,
        });
        assert.equal(w132.status, 'online');

        //M 12000ms 时两节点均未超 TTL，均保持 online。
        const onlineAt12k = await env.jimu.ctx.relay.listWorkers({ nowMs: 12_000 });
        assert.equal(onlineAt12k.length, 2);
        assert.equal(onlineAt12k.every((worker) => worker.status === 'online'), true);

        //M 15000ms 时 15000 - 10000 === 5000（未严格大于 leaseTtlMs），仍为 online；15001ms 严格超过即判 stale。
        const atBoundary = await env.jimu.ctx.relay.listWorkers({ nowMs: 15_000 });
        assert.equal(atBoundary.find((worker) => worker.workerId === 'HanXin-130')?.status, 'online');

        const afterExpiry = await env.jimu.ctx.relay.listWorkers({ nowMs: 15_001 });
        assert.equal(afterExpiry.find((worker) => worker.workerId === 'HanXin-130')?.status, 'stale');
        assert.equal(afterExpiry.find((worker) => worker.workerId === 'HaJiMi-132')?.status, 'online');
        assert.equal(staleEvents.length, 1);
        assert.equal(staleEvents[0]?.workerId, 'HanXin-130');

        //M 掉线节点重新心跳后立刻恢复为 online，并支持按 capability 过滤。
        const recovered = await env.jimu.ctx.relay.heartbeat({
          workerId: 'HanXin-130',
          nowMs: 16_000,
        });
        assert.equal(recovered.status, 'online');
        assert.equal(recovered.lastHeartbeatAt, 16_000);

        const coders = await env.jimu.ctx.relay.listWorkers({
          capability: 'coder',
          nowMs: 16_500,
        });
        assert.equal(coders.length, 1);
        assert.equal(coders[0]?.workerId, 'HaJiMi-132');

        //M 验证主动 offline 与真实时间等待下短租约到期扫尾。
        const offlined = await env.jimu.ctx.relay.heartbeat({
          workerId: 'HaJiMi-132',
          status: 'offline',
        });
        assert.equal(offlined.status, 'offline');

        await env.jimu.ctx.relay.registerWorker({
          workerId: 'ShortLease-131',
          leaseTtlMs: 25,
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 45);
        });
        const swept = await env.jimu.ctx.relay.sweepExpiredLeases();
        assert.equal(swept.staleWorkerIds.includes('ShortLease-131'), true);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('5. enqueueInbound + pollInbox + replyMessage（含 alsoCloseIds 批量关单与跨节点防篡改）', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-inbox-');
    try {
      const env = await createRelayTestApp({ dataDir: tmpDir });
      try {
        const m1 = await env.jimu.ctx.relay.enqueueInbound({ toWorker: 'HanXin-130', text: '告警1：磁盘 85%' });
        const m2 = await env.jimu.ctx.relay.enqueueInbound({ toWorker: 'HanXin-130', text: '告警2：磁盘 88%' });
        const m3 = await env.jimu.ctx.relay.enqueueInbound({ toWorker: 'HanXin-130', text: '告警3：磁盘 90%' });
        const m4 = await env.jimu.ctx.relay.enqueueInbound({
          toWorker: 'HanXin-130',
          fromWorker: 'workbench',
          text: '告警4：请统一清理缓存',
          taskId: 'task_clean_cache',
        });
        const m5Other = await env.jimu.ctx.relay.enqueueInbound({
          toWorker: 'HaJiMi-132',
          text: '属于 132 的独立消息',
        });

        const page1 = await env.jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'pending', limit: 2 });
        assert.equal(page1.count, 2);
        assert.deepEqual(
          page1.items.map((entry) => entry.id),
          [m1.id, m2.id],
        );

        const page2 = await env.jimu.ctx.relay.pollInbox({
          workerId: 'HanXin-130',
          state: 'pending',
          afterId: page1.lastId,
        });
        assert.deepEqual(
          page2.items.map((entry) => entry.id),
          [m3.id, m4.id],
        );

        //G 严禁借 alsoCloseIds 越权关闭投递给其他节点（HaJiMi-132）的消息，且事务须完整回滚。
        await assert.rejects(
          () =>
            env.jimu.ctx.relay.replyMessage({
              id: m4.id,
              workerId: 'HanXin-130',
              text: '尝试越权夹带关闭',
              alsoCloseIds: [m1.id, m5Other.id],
            }),
          /FORBIDDEN_WORKER_MISMATCH/u,
        );
        const m4AfterRollback = await env.jimu.ctx.relay.getMessage({ id: m4.id });
        const m1AfterRollback = await env.jimu.ctx.relay.getMessage({ id: m1.id });
        assert.equal(m4AfterRollback?.state, 'pending');
        assert.equal(m1AfterRollback?.state, 'pending');

        //M 正例：回执 m4 并一次性批量关闭 m1/m2/m3（自动幂等跳过不存在的 9999 与重复项）。
        const replyRes = await env.jimu.ctx.relay.replyMessage({
          id: m4.id,
          workerId: 'HanXin-130',
          text: '已清理历史缓存并处理积压告警',
          alsoCloseIds: [m1.id, m2.id, m3.id, m2.id, m4.id, 9999],
          closeNote: '合并关单',
        });
        assert.equal(replyRes.message.state, 'replied');
        assert.equal(replyRes.message.replyText, '已清理历史缓存并处理积压告警');
        assert.deepEqual(replyRes.closedIds, [m1.id, m2.id, m3.id]);
        assert.deepEqual(replyRes.skippedIds, [9999]);

        const remainingPending = await env.jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'pending' });
        assert.equal(remainingPending.count, 0);

        const closedItems = await env.jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'closed' });
        assert.deepEqual(
          closedItems.items.map((entry) => entry.id),
          [m1.id, m2.id, m3.id],
        );
        assert.equal(closedItems.items[0]?.replyText, '合并关单');

        //G 已结单消息禁止重复回执。
        await assert.rejects(
          () => env.jimu.ctx.relay.replyMessage({ id: m4.id, text: '重复回执' }),
          /MESSAGE_ALREADY_SETTLED/u,
        );
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('6. peerSend（130⇄132）透传 Session Fork 上下文、maxHops=1 硬防乒乓死循环与工具闭环', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-peer-');
    try {
      const env = await createRelayTestApp({ dataDir: tmpDir });
      try {
        await env.jimu.ctx.relay.registerWorker({ workerId: 'HanXin-130', capabilities: ['arch'] });
        await env.jimu.ctx.relay.registerWorker({ workerId: 'HaJiMi-132', capabilities: ['impl'] });

        const peerEvents: relayPlugin.RelayMessageRecord[] = [];
        env.jimu.ctx.on('relay/peer-sent', (msg) => {
          peerEvents.push(msg);
        });

        //M 6a. hopCount 默认 0：成功直发给 HaJiMi-132 并完整透传 originSessionId + forkFromNodeId。
        const forwarded = await env.jimu.ctx.relay.peerSend({
          fromWorker: 'HanXin-130',
          toWorker: 'HaJiMi-132',
          text: '请从该节点分叉实现 Phase 3 单测',
          sessionId: 'ses_130_work',
          originSessionId: 'ses_boss_origin_88',
          forkFromNodeId: 'node_turn_17',
          taskId: 'task_phase3_relay',
        });
        assert.equal(forwarded.direction, 'peer');
        assert.equal(forwarded.fromWorker, 'HanXin-130');
        assert.equal(forwarded.toWorker, 'HaJiMi-132');
        assert.equal(forwarded.originSessionId, 'ses_boss_origin_88');
        assert.equal(forwarded.forkFromNodeId, 'node_turn_17');
        assert.equal(forwarded.taskId, 'task_phase3_relay');
        assert.equal(forwarded.hopCount, 1);
        assert.equal(peerEvents.length, 1);

        //M HaJiMi-132 拉取收件箱看到完整 Session Fork 锚点及 hopCount=1。
        const inbox132 = await env.jimu.ctx.relay.pollInbox({ workerId: 'HaJiMi-132', state: 'pending' });
        assert.equal(inbox132.count, 1);
        assert.equal(inbox132.items[0]?.originSessionId, 'ses_boss_origin_88');
        assert.equal(inbox132.items[0]?.forkFromNodeId, 'node_turn_17');
        assert.equal(inbox132.items[0]?.hopCount, 1);

        //G 6b. maxHops = 1 硬防乒乓死循环：任何 hopCount >= 1 的再次转推必被拦截，且绝不入库！
        await assert.rejects(
          () =>
            env.jimu.ctx.relay.peerSend({
              fromWorker: 'HaJiMi-132',
              toWorker: 'HanXin-130',
              text: '自动乒乓反弹回 130',
              originSessionId: inbox132.items[0]?.originSessionId,
              forkFromNodeId: inbox132.items[0]?.forkFromNodeId,
              hopCount: inbox132.items[0]?.hopCount,
            }),
          /MAX_HOPS_EXCEEDED/u,
        );
        await assert.rejects(
          () =>
            env.jimu.ctx.relay.peerSend({
              fromWorker: 'HaJiMi-132',
              toWorker: 'HanXin-130',
              text: '显式 hopCount=2 也拒',
              hopCount: 2,
            }),
          /maxHops=1/u,
        );
        const inbox130 = await env.jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'pending' });
        assert.equal(inbox130.count, 0);

        //G 禁止向自身节点 peerSend。
        await assert.rejects(
          () =>
            env.jimu.ctx.relay.peerSend({
              fromWorker: 'HanXin-130',
              toWorker: 'HanXin-130',
              text: '自己发给自己',
            }),
          /SELF_PEER_SEND_FORBIDDEN/u,
        );

        //M 6c. 验证 ctx.tools 注册的两个受控工具 relay_list_workers 与 relay_peer_send（含 maxHops=1 硬拦截）。
        const session = env.jimu.ctx.sessions.create({ id: 'ses_tool_test', kind: 'background' });
        session.row.state = 'running';
        const abortCtrl = new AbortController();

        const listOutcome = await env.jimu.ctx.tools.execute(
          { id: 'call_list_1', name: 'relay_list_workers', arguments: {} },
          session,
          abortCtrl.signal,
        );
        assert.equal(listOutcome.isError, false);
        const parsedList = JSON.parse(listOutcome.text) as { ok: boolean; count: number };
        assert.equal(parsedList.ok, true);
        assert.equal(parsedList.count, 2);

        const peerOkOutcome = await env.jimu.ctx.tools.execute(
          {
            id: 'call_peer_ok',
            name: 'relay_peer_send',
            arguments: {
              fromWorker: 'HaJiMi-132',
              toWorker: 'HanXin-130',
              text: '工具发起一次合法直发',
              originSessionId: 'ses_origin_tool',
              forkFromNodeId: 'node_tool_1',
              hopCount: 0,
            },
          },
          session,
          abortCtrl.signal,
        );
        assert.equal(peerOkOutcome.isError, false);

        const peerLoopBlocked = await env.jimu.ctx.tools.execute(
          {
            id: 'call_peer_loop',
            name: 'relay_peer_send',
            arguments: {
              fromWorker: 'HanXin-130',
              toWorker: 'HaJiMi-132',
              text: '工具尝试二次转推防环拦截',
              hopCount: 1,
            },
          },
          session,
          abortCtrl.signal,
        );
        assert.equal(peerLoopBlocked.isError, true);
        assert.match(peerLoopBlocked.text, /MAX_HOPS_EXCEEDED/u);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('7. 32MB 附件安全校验（SEC-05 validateMediaResponse + SEC-03 防路径穿越）与 SEC-02 全量脱敏', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s5-sec235-');
    try {
      const env = await createRelayTestApp({ dataDir: tmpDir });
      try {
        //M 7a. 创建工作区内安全文件验证 workspace 边界正例。
        const wsRoot = env.jimu.ctx.workspaces.getWorkspace('proj')?.root;
        assert.notEqual(wsRoot, undefined);
        const samplePngBytes = Buffer.from('fake-png-binary-content', 'utf8');
        fs.writeFileSync(path.join(wsRoot as string, 'preview.png'), samplePngBytes);
        const expectedSha = crypto.createHash('sha256').update(samplePngBytes).digest('hex');

        const validAttachment = env.jimu.ctx.relay.validateAttachment({
          name: 'preview.png',
          mimeType: 'image/png; charset=binary',
          sizeBytes: samplePngBytes.byteLength,
          contentBase64: samplePngBytes.toString('base64'),
          workspace: 'proj',
        });
        assert.equal(validAttachment.name, 'preview.png');
        assert.equal(validAttachment.mimeType, 'image/png');
        assert.equal(validAttachment.sha256, expectedSha);

        //M 允许恰好 32MB 边界与合法 PDF/JPEG。
        const exact32Mb = 32 * 1024 * 1024;
        const boundaryPdf = env.jimu.ctx.relay.validateAttachment({
          name: 'reports/arch.pdf',
          mimeType: 'application/pdf',
          sizeBytes: exact32Mb,
        });
        assert.equal(boundaryPdf.sizeBytes, exact32Mb);

        //G 7b. SEC-05 拦截超过 32MB、非法 MIME 类型与 SSRF 附件 URL。
        assert.throws(
          () =>
            env.jimu.ctx.relay.validateAttachment({
              name: 'huge.png',
              mimeType: 'image/png',
              sizeBytes: exact32Mb + 1,
            }),
          /SEC-05/u,
        );
        assert.throws(
          () =>
            env.jimu.ctx.relay.validateAttachment({
              name: 'payload.html',
              mimeType: 'text/html',
              sizeBytes: 1024,
            }),
          /SEC-05/u,
        );
        assert.throws(
          () =>
            env.jimu.ctx.relay.validateAttachment({
              name: 'trojan.exe',
              mimeType: 'application/x-msdownload',
              sizeBytes: 1024,
            }),
          /SEC-05/u,
        );
        assert.throws(
          () =>
            env.jimu.ctx.relay.validateAttachment({
              name: 'ssrf.png',
              mimeType: 'image/png',
              sizeBytes: 128,
              url: 'http://169.254.169.254/latest/meta-data',
            }),
          /SEC-05/u,
        );

        //G 7c. SEC-03 拦截 ..、绝对路径、盘符、空字节等路径穿越攻击。
        const winDrivePath = ['C', ':', '\\', 'Windows', '\\', 'win.ini'].join('');
        const uncPath = ['\\', '\\', '192.168.1.50', '\\', 'share', '\\', 'a.png'].join('');
        const posixAbsPath = ['/', 'etc', '/', 'passwd'].join('');
        const traversalPayloads = [
          '../secret.png',
          'sub/../../secret.png',
          posixAbsPath,
          winDrivePath,
          uncPath,
          'a\0b.png',
        ];
        for (const badName of traversalPayloads) {
          assert.throws(
            () =>
              env.jimu.ctx.relay.validateAttachment({
                name: badName,
                mimeType: 'image/png',
                sizeBytes: 64,
              }),
            /SEC-03/u,
            `应当拦截非法附件路径：${badName}`,
          );
        }

        //M 7d. SEC-02 入库与返回双保险脱敏：覆写敏感文本与 JSON 载荷并校验 SQLite 底层行零明文残留。
        const secretInbound = await env.jimu.ctx.relay.enqueueInbound({
          toWorker: 'HanXin-130',
          text: [
            '请排查凭证配置 api_key=sk-real-secret-99999999',
            'Authorization: Bearer jwt-top-secret-token',
            'password_scrypt=scrypt$salt$realhash',
            'password_sha256="deadbeef00112233"',
          ].join('\n'),
          attachments: [validAttachment],
        });
        assert.equal(secretInbound.text.includes('sk-real-secret-99999999'), false);
        assert.equal(secretInbound.text.includes('jwt-top-secret-token'), false);
        assert.equal(secretInbound.text.includes('scrypt$salt$realhash'), false);
        assert.equal(secretInbound.text.includes('deadbeef00112233'), false);
        assert.equal(secretInbound.text.includes('***'), true);

        const secretPeer = await env.jimu.ctx.relay.peerSend({
          fromWorker: 'HanXin-130',
          toWorker: 'HaJiMi-132',
          text: JSON.stringify({
            app_secret: 'feishu-app-secret-leak',
            password_sha256: 'sha256-real-digest',
            safeNote: 'keep-this-note',
          }),
        });
        assert.equal(secretPeer.text.includes('feishu-app-secret-leak'), false);
        assert.equal(secretPeer.text.includes('sha256-real-digest'), false);
        assert.equal(secretPeer.text.includes('keep-this-note'), true);

        await env.jimu.ctx.relay.replyMessage({
          id: secretInbound.id,
          text: '已核对，临时 token=tok-reply-leak 已轮换',
        });

        const rawDbRows = await env.jimu.ctx.db.query<{ text: string; reply_text: string | null }>(
          'SELECT `text`, `reply_text` FROM `relay_messages` WHERE `id` = ?;',
          [secretInbound.id],
        );
        assert.equal(rawDbRows.length, 1);
        assert.equal(rawDbRows[0]?.text.includes('sk-real-secret-99999999'), false);
        assert.equal(rawDbRows[0]?.text.includes('scrypt$salt$realhash'), false);
        assert.equal((rawDbRows[0]?.reply_text ?? '').includes('tok-reply-leak'), false);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '8. SEC-01 HTTP 全路由鉴权（远端 401 + 伪造 X-Forwarded-For 拦截 + Bearer 放行）与双令牌防自审批',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s5-sec01-');
      const tmpBadCfg = testTmp.createTestTempDir('jimu-s5-badtok-');
      const adminToken = 'boss-admin-super-secret-001';
      const serverWorkerToken = 'server-worker-relay-token-002';
      const workerSharedToken = 'worker-relay-shared-token-130';
      const worker130Token = 'worker-hanxin-130-bound-token';
      const worker132Token = 'worker-hajimi-132-bound-token';

      try {
        //G 8a. 严禁配置与 boss_admin 完全相同的 worker_relay 令牌。
        await assert.rejects(
          () =>
            createRelayTestApp({
              dataDir: tmpBadCfg,
              adminToken,
              workerToken: adminToken,
            }),
          /SEC-01/u,
        );

        const env = await createRelayTestApp({
          dataDir: tmpDir,
          adminToken,
          serverWorkerToken,
          workerToken: workerSharedToken,
          workerTokens: {
            'HanXin-130': worker130Token,
            'HaJiMi-132': worker132Token,
          },
          startHttp: true,
          withApproval: true,
        });
        try {
          const httpSrv = env.httpServer;
          assert.notEqual(httpSrv, undefined);
          if (httpSrv === undefined) return;

          const app = httpSrv.getFastify();

          //G 8b. 远端未携带令牌访问全部 7 条 /api/relay/* 路由（即使伪造 X-Forwarded-For: 127.0.0.1）一律 401！
          const protectedRequests: Array<{
            readonly method: 'GET' | 'POST';
            readonly url: string;
            readonly payload?: Record<string, unknown>;
          }> = [
            { method: 'POST', url: '/api/relay/register', payload: { workerId: 'HanXin-130' } },
            { method: 'POST', url: '/api/relay/heartbeat', payload: { workerId: 'HanXin-130' } },
            { method: 'GET', url: '/api/relay/workers' },
            { method: 'GET', url: '/api/relay/inbox?workerId=HanXin-130' },
            { method: 'POST', url: '/api/relay/enqueue', payload: { toWorker: 'HanXin-130', text: 'unauth' } },
            { method: 'POST', url: '/api/relay/reply', payload: { id: 1, text: 'unauth' } },
            {
              method: 'POST',
              url: '/api/relay/peer-send',
              payload: { fromWorker: 'HanXin-130', toWorker: 'HaJiMi-132', text: 'unauth' },
            },
          ];
          for (const probe of protectedRequests) {
            const deniedRes = await app.inject({
              method: probe.method,
              url: probe.url,
              remoteAddress: '10.0.0.130',
              headers: { 'x-forwarded-for': '127.0.0.1' },
              payload: probe.payload,
            });
            assert.equal(deniedRes.statusCode, 401, `预期远端未鉴权访问 ${probe.url} 返回 401`);
            const deniedJson = deniedRes.json<{ ok: boolean; code: string }>();
            assert.equal(deniedJson.ok, false);
            assert.equal(deniedJson.code, 'SEC-01');
          }

          //M 8c. 远端携带合法 worker_relay Bearer 令牌完成全套协同闭环（含原生 server.worker_token 与节点绑定令牌）。
          const nativeWorkerRes = await app.inject({
            method: 'GET',
            url: '/api/relay/workers',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${serverWorkerToken}` },
          });
          assert.equal(nativeWorkerRes.statusCode, 200);
          const reg130 = await app.inject({
            method: 'POST',
            url: '/api/relay/register',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
            payload: { workerId: 'HanXin-130', displayName: '韩信 130', leaseTtlMs: 30_000 },
          });
          assert.equal(reg130.statusCode, 200);

          const reg132 = await app.inject({
            method: 'POST',
            url: '/api/relay/register',
            remoteAddress: '10.0.0.132',
            headers: { authorization: `Bearer ${worker132Token}` },
            payload: { workerId: 'HaJiMi-132', displayName: '哈基米 132', leaseTtlMs: 30_000 },
          });
          assert.equal(reg132.statusCode, 200);

          const hb130 = await app.inject({
            method: 'POST',
            url: '/api/relay/heartbeat',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
            payload: { workerId: 'HanXin-130' },
          });
          assert.equal(hb130.statusCode, 200);

          const workersRes = await app.inject({
            method: 'GET',
            url: '/api/relay/workers',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${workerSharedToken}` },
          });
          assert.equal(workersRes.statusCode, 200);
          assert.equal(workersRes.json<{ count: number }>().count, 2);

          //M 投递两条入站消息给 HanXin-130 并通过 HTTP reply + alsoCloseIds 批量关单。
          const enq1 = await app.inject({
            method: 'POST',
            url: '/api/relay/enqueue',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${adminToken}` },
            payload: { toWorker: 'HanXin-130', text: 'HTTP 连发告警 #1' },
          });
          assert.equal(enq1.statusCode, 200);
          const id1 = enq1.json<{ message: { id: number } }>().message.id;

          const enq2 = await app.inject({
            method: 'POST',
            url: '/api/relay/enqueue',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${adminToken}` },
            payload: { toWorker: 'HanXin-130', text: 'HTTP 连发告警 #2' },
          });
          assert.equal(enq2.statusCode, 200);
          const id2 = enq2.json<{ message: { id: number } }>().message.id;

          const inboxRes = await app.inject({
            method: 'GET',
            url: '/api/relay/inbox?workerId=HanXin-130&state=pending',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
          });
          assert.equal(inboxRes.statusCode, 200);
          assert.equal(inboxRes.json<{ count: number }>().count, 2);

          const replyHttpRes = await app.inject({
            method: 'POST',
            url: '/api/relay/reply',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
            payload: { id: id2, text: 'HTTP 回执并连带关单 #1', alsoCloseIds: [id1] },
          });
          assert.equal(replyHttpRes.statusCode, 200);
          assert.deepEqual(replyHttpRes.json<{ closedIds: number[] }>().closedIds, [id1]);

          //M 节点专属令牌禁止冒名顶替其他节点操作（HanXin-130 令牌不得冒充 HaJiMi-132）。
          const spoofRes = await app.inject({
            method: 'GET',
            url: '/api/relay/inbox?workerId=HaJiMi-132',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
          });
          assert.equal(spoofRes.statusCode, 403);

          //M HTTP peer-send 合法直发与 hopCount=1 409 硬防环。
          const peerHttpOk = await app.inject({
            method: 'POST',
            url: '/api/relay/peer-send',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
            payload: {
              fromWorker: 'HanXin-130',
              toWorker: 'HaJiMi-132',
              text: 'HTTP 跨机 Fork 移交',
              originSessionId: 'ses_http_root',
              forkFromNodeId: 'node_http_7',
            },
          });
          assert.equal(peerHttpOk.statusCode, 200);

          const peerHttpLoop = await app.inject({
            method: 'POST',
            url: '/api/relay/peer-send',
            remoteAddress: '10.0.0.132',
            headers: { authorization: `Bearer ${worker132Token}` },
            payload: {
              fromWorker: 'HaJiMi-132',
              toWorker: 'HanXin-130',
              text: 'HTTP 乒乓环回试探',
              hopCount: 1,
            },
          });
          assert.equal(peerHttpLoop.statusCode, 409);
          assert.equal(peerHttpLoop.json<{ code: string }>().code, 'MAX_HOPS_EXCEEDED');

          //G 8d. SEC-01 双令牌防自审批铁律：外部 worker_relay 严禁审批 approval 或调 /api/admin/approval-decide！
          let pendingApprovalId = '';
          env.jimu.ctx.once('approval/requested', (record) => {
            pendingApprovalId = record.id;
          });
          const approvalPromise = env.jimu.ctx.approval.requestApproval({
            kind: 'run_command',
            summary: '需要老板审批的高危命令',
            detail: 'rm -rf cache/old',
            sessionId: 'ses_apr_1',
            botId: 'relay-tester',
            workspace: 'proj',
            timeoutMs: 5_000,
          });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 20);
          });
          assert.equal(pendingApprovalId.startsWith('apr_'), true);

          //G 无论是远端 IP 还是本机回环，持有 worker_relay 令牌一律在 preHandler 被 SEC-01 拦死（403）！
          const selfApproveRemote = await app.inject({
            method: 'POST',
            url: `/api/approvals/${pendingApprovalId}/decide`,
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
            payload: { approve: true, trustedIp: true },
          });
          assert.equal(selfApproveRemote.statusCode, 403);
          assert.equal(selfApproveRemote.json<{ code: string }>().code, 'SEC-01');

          const selfApproveLoopback = await app.inject({
            method: 'POST',
            url: `/api/approvals/${pendingApprovalId}/decide`,
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${workerSharedToken}` },
            payload: { approve: true },
          });
          assert.equal(selfApproveLoopback.statusCode, 403);
          assert.equal(selfApproveLoopback.json<{ code: string }>().code, 'SEC-01');

          const nativeWorkerSelfApprove = await app.inject({
            method: 'POST',
            url: `/api/approvals/${pendingApprovalId}/decide`,
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${serverWorkerToken}` },
            payload: { approve: true },
          });
          assert.equal(nativeWorkerSelfApprove.statusCode, 403);
          assert.equal(nativeWorkerSelfApprove.json<{ code: string }>().code, 'SEC-01');

          const adminApproveAttack = await app.inject({
            method: 'POST',
            url: '/api/admin/approval-decide',
            remoteAddress: '10.0.0.130',
            headers: { authorization: `Bearer ${worker130Token}` },
            payload: { kind: 'command', requestId: pendingApprovalId, approve: true },
          });
          assert.equal(adminApproveAttack.statusCode, 403);
          assert.equal(adminApproveAttack.json<{ code: string }>().code, 'SEC-01');

          //G 验证服务层角色校验钩子 assertCanApprove 同等拦死 worker_relay。
          assert.throws(
            () =>
              env.jimu.ctx.relay.assertCanApprove({
                auth: { verified: true, isLocal: false, role: 'worker_relay', reason: 'worker_token_verified' },
                action: '审批高危命令',
              }),
            /SEC-01/u,
          );
          assert.doesNotThrow(() =>
            env.jimu.ctx.relay.assertCanApprove({
              auth: { verified: true, isLocal: false, role: 'boss_admin', reason: 'token_verified' },
              action: '审批高危命令',
            }),
          );

          //M 正例：仅 boss_admin 令牌可合法完成审批放行。
          const bossApproveOk = await app.inject({
            method: 'POST',
            url: `/api/approvals/${pendingApprovalId}/decide`,
            remoteAddress: '10.0.0.50',
            headers: { authorization: `Bearer ${adminToken}` },
            payload: { approve: true, note: '老板已核验放行' },
          });
          assert.equal(bossApproveOk.statusCode, 200);
          const settledApproval = await approvalPromise;
          assert.equal(settledApproval.approved, true);
          assert.equal(settledApproval.status, 'approved');
        } finally {
          await env.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
        testTmp.removeTestTempDir(tmpBadCfg);
      }
    },
  );
});
