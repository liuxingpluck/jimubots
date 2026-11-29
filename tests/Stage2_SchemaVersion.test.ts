/**
 * Stage 2 `#762` schema_version 版本守卫与独立离线迁移实测（支持 v1->v3 与 v2->v3 离线演进）：
 * 覆盖四场景：
 * 1. 全新空库自动建最新版（v3）表结构并写入 `schema_version`；
 * 2. 同版本正常启动放行且不覆写版本时间戳；
 * 3. 老库缺失 `schema_version` 或版本号不匹配（v1/v2 vs v3）时 Fail-Fast 拒绝启动且绝不改库；
 * 4. `scripts/Db_Migrate.ts` 与 `db-migrate` 子命令（含 `--dry-run`、幂等重跑、护栏校验）迁移后再启动成功。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as dbMigrateMod from '../scripts/Db_Migrate.ts';
import * as mainMod from '../src/Main.ts';
import * as dbDriver from '../src/plugins/db/drivers/DbDriver.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as dbSchema from '../src/plugins/db/Schema.ts';
import * as testTmp from './TestTmp.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const SCHEMA_TEST_YAML = [
  'server:',
  '  host: 127.0.0.1',
  '  port: 0',
  'storage:',
  '  data_dir_name: jimubotsData',
  'db:',
  '  dialect: sqlite',
  '  file: data/jimubots.db',
  'plugins:',
  '  - db',
  '  - workspaces',
  '  - bots',
  '  - mock-echo',
].join('\n');

const LEGACY_V1_DDL = [
  'CREATE TABLE IF NOT EXISTS `sessions` (',
  '  `id` text PRIMARY KEY NOT NULL,',
  '  `bot_id` text NOT NULL,',
  '  `bot_name` text NOT NULL,',
  '  `workspace` text NOT NULL,',
  '  `model` text NOT NULL,',
  '  `state` text NOT NULL,',
  '  `steps` integer NOT NULL,',
  '  `reply` text NOT NULL,',
  '  `transcript_json` text NOT NULL,',
  '  `created_at` integer NOT NULL,',
  '  `updated_at` integer NOT NULL',
  ');',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `messages` (',
  '  `id` text PRIMARY KEY NOT NULL,',
  '  `session_id` text NOT NULL,',
  '  `bot_id` text NOT NULL,',
  '  `bot_name` text NOT NULL,',
  '  `sender` text NOT NULL,',
  '  `workspace` text NOT NULL,',
  '  `text` text NOT NULL,',
  '  `reply` text NOT NULL,',
  '  `status` text NOT NULL,',
  '  `tool_records_json` text NOT NULL,',
  '  `created_at` integer NOT NULL,',
  '  `updated_at` integer NOT NULL',
  ');',
].join('\n');

const LEGACY_V2_DDL = [
  'CREATE TABLE IF NOT EXISTS `sessions` (',
  '  `id` text PRIMARY KEY NOT NULL,',
  '  `bot_id` text NOT NULL,',
  '  `bot_name` text NOT NULL,',
  '  `workspace` text NOT NULL,',
  '  `model` text NOT NULL,',
  '  `state` text NOT NULL,',
  '  `steps` integer NOT NULL,',
  '  `reply` text NOT NULL,',
  '  `transcript_json` text NOT NULL,',
  "  `meta_json` text NOT NULL DEFAULT '{}',",
  '  `created_at` integer NOT NULL,',
  '  `updated_at` integer NOT NULL',
  ');',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `messages` (',
  '  `id` text PRIMARY KEY NOT NULL,',
  '  `session_id` text NOT NULL,',
  '  `bot_id` text NOT NULL,',
  '  `bot_name` text NOT NULL,',
  '  `sender` text NOT NULL,',
  '  `workspace` text NOT NULL,',
  '  `text` text NOT NULL,',
  '  `reply` text NOT NULL,',
  '  `status` text NOT NULL,',
  '  `tool_records_json` text NOT NULL,',
  '  `created_at` integer NOT NULL,',
  '  `updated_at` integer NOT NULL',
  ');',
].join('\n');

/**
 * 写入指定目录的最小可用 config.yaml 供 CLI 子进程测试使用。
 */
function writeTestConfig(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yaml'), SCHEMA_TEST_YAML, 'utf8');
}

/**
 * 只读检查 SQLite 文件内已存在的表、sessions/messages 列名与指定会话行（绝不修改目标数据库文件）。
 */
async function inspectSqliteReadonly(dbPath: string): Promise<{
  hasSchemaVersion: boolean;
  hasDbMigrations: boolean;
  sessionCols: string[];
  messageCols: string[];
  schemaVersionRows: Array<{ component: string; version: number; updated_at: number }>;
  sessionCount: number;
}> {
  const roDrv = sqliteDriverMod.createSqliteDriver({
    dialect: 'sqlite',
    location: dbPath,
    readonly: true,
  });
  try {
    const hasSchemaVersion = await roDrv.tableExists('schema_version');
    const hasDbMigrations = await roDrv.tableExists('db_migrations');
    const colRows = await roDrv.query<{ name: string }>('PRAGMA table_info(`sessions`);');
    const msgColRows = await roDrv.query<{ name: string }>('PRAGMA table_info(`messages`);');
    let schemaVersionRows: Array<{ component: string; version: number; updated_at: number }> = [];
    if (hasSchemaVersion) {
      schemaVersionRows = await roDrv.query<{ component: string; version: number; updated_at: number }>(
        'SELECT component, version, updated_at FROM `schema_version` ORDER BY component;',
      );
    }
    const countRows = await roDrv.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM `sessions`;');
    return {
      hasSchemaVersion,
      hasDbMigrations,
      sessionCols: colRows.map((row) => row.name),
      messageCols: msgColRows.map((row) => row.name),
      schemaVersionRows,
      sessionCount: Number(countRows[0]?.cnt ?? 0),
    };
  } finally {
    await roDrv.close();
  }
}

void test.describe('Stage 2 #762 schema_version 版本守卫与独立离线迁移', () => {
  void test.it('场景 1 & 2：全新空库自动建最新版表并写 schema_version=3；同版本重启正常放行且不改时间戳', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-sv-fresh-');
    try {
      //M 1. 全新空库启动：自动建 schema_version + 最新版 sessions(含分叉溯源列) + messages(含 turn_node_id)。
      let initialUpdatedAt = 0;
      let savedSessionId = '';
      const app1 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: SCHEMA_TEST_YAML,
        startHttp: false,
      });
      try {
        const verRow = await app1.ctx.db.getSchemaVersion('bots');
        assert.notEqual(verRow, undefined);
        assert.equal(verRow?.version, 3);
        assert.equal((verRow?.updatedAt ?? 0) > 0, true);
        initialUpdatedAt = verRow?.updatedAt ?? 0;

        //G 空库建最新版表结构不依赖 db_migrations，且 sessions/messages 直接包含 v3 全部新列。
        const hasDbMigrations = await app1.ctx.db.tableExists('db_migrations');
        assert.equal(hasDbMigrations, false);
        const colRows = await app1.ctx.db.query<{ name: string }>('PRAGMA table_info(`sessions`);');
        const colSet = new Set(colRows.map((item) => item.name));
        for (const reqCol of ['meta_json', 'kind', 'origin_session_id', 'fork_from_node_id', 'task_id']) {
          assert.equal(colSet.has(reqCol), true, `sessions 缺少列 ${reqCol}`);
        }
        const msgColRows = await app1.ctx.db.query<{ name: string }>('PRAGMA table_info(`messages`);');
        assert.equal(msgColRows.some((item) => item.name === 'turn_node_id'), true);

        app1.ctx.on('session/before-model', (req) => {
          req.session.setMeta('svFresh', true);
        });
        const msgRes = await app1.ctx.bots.receiveMessage({ text: 'hello fresh schema_version' });
        assert.equal(msgRes.ok, true);
        assert.equal(msgRes.turnNodeId.startsWith('node_'), true);
        savedSessionId = msgRes.sessionId;
      } finally {
        await app1.close();
      }

      //M 2. 同版本再次启动：直接通过校验放行，updated_at 不被改写，历史数据完整可读。
      const app2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: SCHEMA_TEST_YAML,
        startHttp: false,
      });
      try {
        const verRow2 = await app2.ctx.db.getSchemaVersion('bots');
        assert.equal(verRow2?.version, 3);
        assert.equal(verRow2?.updatedAt, initialUpdatedAt);

        const loaded = await app2.ctx.bots.getSession(savedSessionId);
        assert.notEqual(loaded, undefined);
        assert.equal(loaded?.kind, 'front');
        assert.deepEqual(loaded?.meta, { svFresh: true });
      } finally {
        await app2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('场景 3：老库缺失 schema_version 或版本号不匹配（v1/v2 vs v3）时，立即 Fail-Fast 拒绝且零修改数据库', async () => {
    const tmpDirMissing = testTmp.createTestTempDir('jimu-s2-sv-legacy-');
    const tmpDirMismatch = testTmp.createTestTempDir('jimu-s2-sv-mismatch-');
    const tmpDirV2Mismatch = testTmp.createTestTempDir('jimu-s2-sv-v2-mismatch-');
    try {
      //M 3a. 构造缺失 schema_version 表的老版 v1 SQLite 数据库。
      const legacyDbPath = path.join(tmpDirMissing, 'data', 'jimubots.db');
      const legacyDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: legacyDbPath });
      try {
        await legacyDrv.executeDdl(LEGACY_V1_DDL);
        await legacyDrv.execute(
          [
            'INSERT INTO `sessions` (`id`, `bot_id`, `bot_name`, `workspace`, `model`, `state`,',
            '`steps`, `reply`, `transcript_json`, `created_at`, `updated_at`)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ].join(' '),
          ['v1-keep', 'default', '助手', 'default', 'mock/echo', 'done', 1, 'v1-reply', '[]', 1000, 1000],
        );
      } finally {
        await legacyDrv.close();
      }

      //G 业务启动必须 Fail-Fast 报错，提示中英文信息与两个独立迁移命令。
      let missingErrText = '';
      try {
        await mainMod.createApp({
          dataDir: tmpDirMissing,
          configYaml: SCHEMA_TEST_YAML,
          startHttp: false,
        });
        assert.fail('预期老库缺失 schema_version 时应当 Fail-Fast 抛错');
      } catch (err: unknown) {
        missingErrText = (err as Error).message;
      }
      assert.match(missingErrText, /Fail-Fast/u);
      assert.match(missingErrText, /schema_version/u);
      assert.match(missingErrText, /bun scripts\/Db_Migrate\.ts --data/u);
      assert.match(missingErrText, /jimubots db-migrate --data/u);

      //G 只读核验老库未被篡改：无 schema_version、无 db_migrations、无 meta_json/kind、老会话仍在。
      const afterMissing = await inspectSqliteReadonly(legacyDbPath);
      assert.equal(afterMissing.hasSchemaVersion, false);
      assert.equal(afterMissing.hasDbMigrations, false);
      assert.equal(afterMissing.sessionCols.includes('meta_json'), false);
      assert.equal(afterMissing.sessionCols.includes('kind'), false);
      assert.equal(afterMissing.sessionCount, 1);

      //M 3b. 构造 schema_version 版本不匹配（v1 vs 期望 v3）。
      const mismatchDbPath = path.join(tmpDirMismatch, 'data', 'jimubots.db');
      const mismatchDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: mismatchDbPath });
      try {
        await mismatchDrv.executeDdl(LEGACY_V1_DDL);
        const svSql = dbDriver.resolveDialectSql(dbSchema.SCHEMA_VERSION_DDL, 'sqlite');
        await mismatchDrv.executeDdl(svSql);
        await mismatchDrv.upsert(
          dbSchema.schemaVersionTable,
          { component: 'bots', version: 1, updatedAt: 123456 },
          'component',
          ['version', 'updatedAt'],
        );
      } finally {
        await mismatchDrv.close();
      }

      let mismatchErrText = '';
      try {
        await mainMod.createApp({
          dataDir: tmpDirMismatch,
          configYaml: SCHEMA_TEST_YAML,
          startHttp: false,
        });
        assert.fail('预期 schema_version 版本不匹配时应当 Fail-Fast 抛错');
      } catch (err: unknown) {
        mismatchErrText = (err as Error).message;
      }
      assert.match(mismatchErrText, /v1/u);
      assert.match(mismatchErrText, /v3/u);
      assert.match(mismatchErrText, /bun scripts\/Db_Migrate\.ts --data/u);
      assert.match(mismatchErrText, /jimubots db-migrate --data/u);

      const afterMismatch = await inspectSqliteReadonly(mismatchDbPath);
      assert.equal(afterMismatch.hasSchemaVersion, true);
      assert.equal(afterMismatch.sessionCols.includes('meta_json'), false);
      assert.deepEqual(afterMismatch.schemaVersionRows, [{ component: 'bots', version: 1, updated_at: 123456 }]);

      //M 3c. 构造 v2 数据库（schema_version=2 vs 期望 v3）：启动必须 Fail-Fast 拒绝且绝不在线 ALTER TABLE。
      const v2DbPath = path.join(tmpDirV2Mismatch, 'data', 'jimubots.db');
      const v2Drv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: v2DbPath });
      try {
        await v2Drv.executeDdl(LEGACY_V2_DDL);
        const svSql = dbDriver.resolveDialectSql(dbSchema.SCHEMA_VERSION_DDL, 'sqlite');
        await v2Drv.executeDdl(svSql);
        await v2Drv.upsert(
          dbSchema.schemaVersionTable,
          { component: 'bots', version: 2, updatedAt: 222222 },
          'component',
          ['version', 'updatedAt'],
        );
      } finally {
        await v2Drv.close();
      }

      let v2ErrText = '';
      try {
        await mainMod.createApp({
          dataDir: tmpDirV2Mismatch,
          configYaml: SCHEMA_TEST_YAML,
          startHttp: false,
        });
        assert.fail('预期 v2 数据库在期望 v3 时应当 Fail-Fast 抛错');
      } catch (err: unknown) {
        v2ErrText = (err as Error).message;
      }
      assert.match(v2ErrText, /v2/u);
      assert.match(v2ErrText, /v3/u);
      assert.match(v2ErrText, /bun scripts\/Db_Migrate\.ts --data/u);

      const afterV2Mismatch = await inspectSqliteReadonly(v2DbPath);
      assert.equal(afterV2Mismatch.sessionCols.includes('kind'), false);
      assert.equal(afterV2Mismatch.messageCols.includes('turn_node_id'), false);
      assert.deepEqual(afterV2Mismatch.schemaVersionRows, [{ component: 'bots', version: 2, updated_at: 222222 }]);
    } finally {
      testTmp.removeTestTempDir(tmpDirMissing);
      testTmp.removeTestTempDir(tmpDirMismatch);
      testTmp.removeTestTempDir(tmpDirV2Mismatch);
    }
  });

  void test.it('场景 4a：runBotsMigration 覆盖 v1->v3、v2->v3（--dry-run 预检 -> 正式迁移 -> 幂等重跑 -> 半迁移补登）', async () => {
    const tmpDirV1 = testTmp.createTestTempDir('jimu-s2-sv-prog-v1-');
    const tmpDirV2 = testTmp.createTestTempDir('jimu-s2-sv-prog-v2-');
    const tmpPartialDir = testTmp.createTestTempDir('jimu-s2-sv-partial-');
    try {
      //M 4a-1. 构造 v1 老库，验证 --dry-run -> v1->v3 迁移 -> 幂等重跑 -> 重启。
      writeTestConfig(tmpDirV1);
      const dbPathV1 = path.join(tmpDirV1, 'data', 'jimubots.db');
      const drvV1 = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: dbPathV1 });
      try {
        await drvV1.executeDdl(LEGACY_V1_DDL);
        await drvV1.execute(
          [
            'INSERT INTO `sessions` (`id`, `bot_id`, `bot_name`, `workspace`, `model`, `state`,',
            '`steps`, `reply`, `transcript_json`, `created_at`, `updated_at`)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ].join(' '),
          ['cli-legacy-1', 'default', '助手', 'default', 'mock/echo', 'done', 2, 'before-mig', '[]', 2000, 2000],
        );
      } finally {
        await drvV1.close();
      }

      const dryReport = await dbMigrateMod.runBotsMigration({ dataDir: tmpDirV1, dryRun: true });
      assert.equal(dryReport.status, 'planned');
      assert.equal(dryReport.fromVersion, 1);
      assert.equal(dryReport.toVersion, 3);
      assert.match(dryReport.message, /\[dry-run\]/u);
      const afterDry = await inspectSqliteReadonly(dbPathV1);
      assert.equal(afterDry.hasSchemaVersion, false);
      assert.equal(afterDry.sessionCols.includes('meta_json'), false);
      assert.equal(afterDry.sessionCols.includes('kind'), false);

      const runReport = await dbMigrateMod.runBotsMigration({ dataDir: tmpDirV1 });
      assert.equal(runReport.status, 'migrated');
      assert.equal(runReport.fromVersion, 1);
      assert.equal(runReport.toVersion, 3);
      assert.match(runReport.message, /迁移完成/u);

      const afterMigrate = await inspectSqliteReadonly(dbPathV1);
      assert.equal(afterMigrate.hasSchemaVersion, true);
      for (const col of ['meta_json', 'kind', 'origin_session_id', 'fork_from_node_id', 'task_id']) {
        assert.equal(afterMigrate.sessionCols.includes(col), true);
      }
      assert.equal(afterMigrate.messageCols.includes('turn_node_id'), true);
      assert.equal(afterMigrate.schemaVersionRows[0]?.component, 'bots');
      assert.equal(afterMigrate.schemaVersionRows[0]?.version, 3);

      const rerunReport = await dbMigrateMod.runBotsMigration({ dataDir: tmpDirV1 });
      assert.equal(rerunReport.status, 'up-to-date');
      assert.match(rerunReport.message, /已是最新版本，无需迁移/u);
      const cliExit = await mainMod.runMain(['db-migrate', '--data', tmpDirV1]);
      assert.equal(cliExit, 0);

      const appV1 = await mainMod.createApp({ dataDir: tmpDirV1, startHttp: false });
      try {
        const oldSess = await appV1.ctx.bots.getSession('cli-legacy-1');
        assert.notEqual(oldSess, undefined);
        assert.equal(oldSess?.reply, 'before-mig');
        assert.equal(oldSess?.kind, 'front');
        assert.deepEqual(oldSess?.meta, {});

        appV1.ctx.on('session/before-model', (req) => {
          req.session.setMeta('cliMigrated', true);
        });
        const res = await appV1.ctx.bots.receiveMessage({
          sessionId: 'cli-legacy-1',
          text: 'turn after cli migrate',
        });
        assert.equal(res.ok, true);
        assert.equal(res.turnNodeId.startsWith('node_'), true);
        const updated = await appV1.ctx.bots.getSession('cli-legacy-1');
        assert.deepEqual(updated?.meta, { cliMigrated: true });
      } finally {
        await appV1.close();
      }

      //M 4a-2. 构造 v2 数据库（schema_version=2，含 meta_json，缺 v3 列）：验证 --dry-run -> v2->v3 迁移 -> 幂等。
      writeTestConfig(tmpDirV2);
      const dbPathV2 = path.join(tmpDirV2, 'data', 'jimubots.db');
      const drvV2 = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: dbPathV2 });
      try {
        await drvV2.executeDdl(LEGACY_V2_DDL);
        const svSql = dbDriver.resolveDialectSql(dbSchema.SCHEMA_VERSION_DDL, 'sqlite');
        await drvV2.executeDdl(svSql);
        await drvV2.upsert(
          dbSchema.schemaVersionTable,
          { component: 'bots', version: 2, updatedAt: 3000 },
          'component',
          ['version', 'updatedAt'],
        );
        await drvV2.execute(
          [
            'INSERT INTO `sessions` (`id`, `bot_id`, `bot_name`, `workspace`, `model`, `state`,',
            '`steps`, `reply`, `transcript_json`, `meta_json`, `created_at`, `updated_at`)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ].join(' '),
          [
            'v2-sess-1',
            'default',
            '助手',
            'default',
            'mock/echo',
            'done',
            1,
            'v2-reply',
            JSON.stringify([
              { role: 'user', text: 'hi v2', timestamp: 3000 },
              { role: 'assistant', text: 'v2-reply', toolCalls: [], timestamp: 3001 },
            ]),
            JSON.stringify({ v2Tag: 'keep-me' }),
            3000,
            3001,
          ],
        );
      } finally {
        await drvV2.close();
      }

      const dryV2 = await dbMigrateMod.runBotsMigration({ dataDir: tmpDirV2, dryRun: true });
      assert.equal(dryV2.status, 'planned');
      assert.equal(dryV2.fromVersion, 2);
      assert.equal(dryV2.toVersion, 3);
      assert.equal(dryV2.actions.some((item) => item.includes('新增 meta_json')), false);

      const migV2 = await dbMigrateMod.runBotsMigration({ dataDir: tmpDirV2 });
      assert.equal(migV2.status, 'migrated');
      assert.equal(migV2.fromVersion, 2);
      assert.equal(migV2.toVersion, 3);

      const rerunV2 = await dbMigrateMod.runBotsMigration({ dataDir: tmpDirV2 });
      assert.equal(rerunV2.status, 'up-to-date');

      const appV2 = await mainMod.createApp({ dataDir: tmpDirV2, startHttp: false });
      try {
        const verV2 = await appV2.ctx.db.getSchemaVersion('bots');
        assert.equal(verV2?.version, 3);
        const restoredV2 = await appV2.ctx.bots.getSession('v2-sess-1');
        assert.equal(restoredV2?.kind, 'front');
        assert.equal(restoredV2?.originSessionId, '');
        assert.equal(restoredV2?.forkFromNodeId, '');
        assert.equal(restoredV2?.taskId, '');
        assert.deepEqual(restoredV2?.meta, { v2Tag: 'keep-me' });

        //M 升级至 v3 后可直接在旧 v2 会话上继续对话并分叉。
        const forkedFromV2 = await appV2.ctx.bots.forkSession({
          sourceSessionId: 'v2-sess-1',
          kind: 'background',
          brief: '承接 v2 老会话继续深入',
        });
        assert.equal(forkedFromV2.originSessionId, 'v2-sess-1');
        assert.equal(forkedFromV2.transcript.length, 2);
      } finally {
        await appV2.close();
      }

      //M 4e. 兼容已有 meta_json 列但缺失 schema_version 的半迁移老库（不重复执行 ADD COLUMN）。
      const partialDbPath = path.join(tmpPartialDir, 'data', 'jimubots.db');
      const partialDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: partialDbPath });
      try {
        await partialDrv.executeDdl(LEGACY_V1_DDL);
        await partialDrv.executeDdl("ALTER TABLE `sessions` ADD COLUMN `meta_json` text NOT NULL DEFAULT '{}';");
      } finally {
        await partialDrv.close();
      }
      const partialReport = await dbMigrateMod.runBotsMigration({ dataDir: tmpPartialDir });
      assert.equal(partialReport.status, 'migrated');
      assert.equal(partialReport.actions.some((item) => item.includes('新增 meta_json')), false);

      const appPartial = await mainMod.createApp({
        dataDir: tmpPartialDir,
        configYaml: SCHEMA_TEST_YAML,
        startHttp: false,
      });
      try {
        const partialVer = await appPartial.ctx.db.getSchemaVersion('bots');
        assert.equal(partialVer?.version, 3);
      } finally {
        await appPartial.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDirV1);
      testTmp.removeTestTempDir(tmpDirV2);
      testTmp.removeTestTempDir(tmpPartialDir);
    }
  });

  void test.it(
    '场景 4b：真实子进程运行 bun scripts/Db_Migrate.ts 完成 v1->v3 迁移与幂等重跑',
    { timeout: 120_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s2-sv-sub-');
      try {
        writeTestConfig(tmpDir);
        const dbPath = path.join(tmpDir, 'data', 'jimubots.db');
        const drv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: dbPath });
        try {
          await drv.executeDdl(LEGACY_V1_DDL);
        } finally {
          await drv.close();
        }

        const dryProc = Bun.spawnSync(
          [process.execPath, path.join(REPO_ROOT, 'scripts/Db_Migrate.ts'), '--data', tmpDir, '--dry-run'],
          { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        assert.equal(dryProc.exitCode, 0, dryProc.stderr.toString());
        assert.match(dryProc.stdout.toString(), /\[dry-run\]/u);
        const afterDry = await inspectSqliteReadonly(dbPath);
        assert.equal(afterDry.hasSchemaVersion, false);

        const runProc = Bun.spawnSync(
          [process.execPath, path.join(REPO_ROOT, 'scripts/Db_Migrate.ts'), '--data', tmpDir],
          { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        assert.equal(runProc.exitCode, 0, runProc.stderr.toString());
        assert.match(runProc.stdout.toString(), /迁移完成/u);

        const rerunProc = Bun.spawnSync(
          [process.execPath, path.join(REPO_ROOT, 'scripts/Db_Migrate.ts'), '--data', tmpDir],
          { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        assert.equal(rerunProc.exitCode, 0, rerunProc.stderr.toString());
        assert.match(rerunProc.stdout.toString(), /已是最新版本，无需迁移/u);
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '场景 4c：真实子进程运行 src/Main.ts db-migrate 与 src/CliEntry.ts db-migrate',
    { timeout: 120_000 },
    () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s2-sv-cli2-');
      try {
        writeTestConfig(tmpDir);
        const mainCliProc = Bun.spawnSync(
          [process.execPath, path.join(REPO_ROOT, 'src/Main.ts'), 'db-migrate', '--data', tmpDir],
          { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        assert.equal(mainCliProc.exitCode, 0, mainCliProc.stderr.toString());
        assert.match(mainCliProc.stdout.toString(), /迁移完成/u);

        const entryCliProc = Bun.spawnSync(
          [process.execPath, path.join(REPO_ROOT, 'src/CliEntry.ts'), 'db-migrate', '--data', tmpDir],
          { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
        );
        assert.equal(entryCliProc.exitCode, 0, entryCliProc.stderr.toString());
        assert.match(entryCliProc.stdout.toString(), /已是最新版本，无需迁移/u);
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it('安全护栏：严禁 Db_Migrate 触碰 jmbotsData / jmbotsDataS4 或包含目录穿越段', async () => {
    assert.throws(() => dbMigrateMod.parseDbMigrateArgs(['--data', '../../AIJMBots/jmbotsData']), /安全护栏|目录穿越/u);
    assert.throws(() => dbMigrateMod.parseDbMigrateArgs(['--data', 'cache/jmbotsDataS4']), /安全护栏/u);
    assert.throws(() => dbMigrateMod.parseDbMigrateArgs(['--data', '../jmbots']), /安全护栏|目录穿越/u);
    await assert.rejects(() => dbMigrateMod.runBotsMigration({ dataDir: 'cache/jmbotsData' }), /安全护栏/u);
  });
});
