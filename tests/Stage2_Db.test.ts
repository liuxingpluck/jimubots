/**
 * Stage 2 数据库底座专项单测：
 * 验证异步 DbDriver/DbService 统一契约、多方言 DDL（SQLite + MySQL）、事务回滚、连接句柄防护与 P2-3 守卫。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as dbMigrateMod from '../scripts/Db_Migrate.ts';
import * as mainMod from '../src/Main.ts';
import * as sqliteDriverMod from '../src/plugins/db/drivers/SqliteDriver.ts';
import * as dbPlugin from '../src/plugins/db/index.ts';
import * as testTmp from './TestTmp.ts';
import type {
  DbDriver,
  DbFindOptions,
  DbSession,
  DbTableSchema,
  MigrationRecord,
} from '../src/plugins/db/index.ts';

interface NoteRow {
  readonly id: string;
  readonly body: string;
}

interface TagRow {
  readonly id: string;
  readonly noteId: string;
}

const notesTable: DbTableSchema<NoteRow> = {
  tableName: 'stage2_notes',
  columns: { id: 'id', body: 'body' },
};

const tagsTable: DbTableSchema<TagRow> = {
  tableName: 'stage2_tags',
  columns: { id: 'id', noteId: 'note_id' },
};

const MULTI_STMT_MIGRATION_V1 = [
  'CREATE TABLE IF NOT EXISTS `stage2_notes` (`id` text PRIMARY KEY NOT NULL, `body` text NOT NULL);',
  '--> statement-breakpoint',
  'CREATE TABLE IF NOT EXISTS `stage2_tags` (`id` text PRIMARY KEY NOT NULL, `note_id` text NOT NULL);',
].join('\n');

const STAGE2_DB_YAML = [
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
  '  - runtime-tools',
  '  - agent-core',
  '  - mock-echo',
].join('\n');

interface FakeMysqlBackingStore {
  readonly ledger: MigrationRecord[];
  readonly tables: Map<string, Array<Record<string, unknown>>>;
}

/**
 * 内存级模拟异步 MySQL 驱动（用于红军回归 P0-4：真挂 db + bots 跑通建表校验与全套异步 CRUD）。
 */
class FakeAsyncMysqlDriver implements DbDriver {
  readonly dialect = 'mysql' as const;
  readonly location: string;
  readonly appliedDdls: string[] = [];
  readonly executedDdls: string[] = [];
  ledgerInitialized = false;
  closed = false;

  private readonly ledger: MigrationRecord[];
  private readonly tables: Map<string, Array<Record<string, unknown>>>;

  constructor(location: string, shared?: FakeMysqlBackingStore) {
    this.location = location;
    this.ledger = shared?.ledger ?? [];
    this.tables = shared?.tables ?? new Map<string, Array<Record<string, unknown>>>();
  }

  async tableExists(tableName: string): Promise<boolean> {
    await Promise.resolve();
    return this.tables.has(tableName);
  }

  async executeDdl(sqlText: string): Promise<void> {
    await Promise.resolve();
    this.executedDdls.push(sqlText);
    const statements = sqlText.split('--> statement-breakpoint');
    for (const stmt of statements) {
      const createMatch = /CREATE TABLE IF NOT EXISTS `([A-Za-z0-9_]+)`/iu.exec(stmt);
      if (createMatch !== null && !this.tables.has(createMatch[1])) {
        this.tables.set(createMatch[1], []);
      }
      const alterMatch = /ALTER TABLE `([A-Za-z0-9_]+)` ADD COLUMN `([A-Za-z0-9_]+)`/iu.exec(stmt);
      if (alterMatch !== null) {
        const rows = this.getTableRows(alterMatch[1]);
        const colName = alterMatch[2];
        const colDefaults: Record<string, { jsKey: string; val: unknown }> = {
          meta_json: { jsKey: 'metaJson', val: '{}' },
          kind: { jsKey: 'kind', val: 'front' },
          origin_session_id: { jsKey: 'originSessionId', val: '' },
          fork_from_node_id: { jsKey: 'forkFromNodeId', val: '' },
          task_id: { jsKey: 'taskId', val: '' },
          turn_node_id: { jsKey: 'turnNodeId', val: '' },
        };
        const def = colDefaults[colName];
        if (def !== undefined) {
          for (const row of rows) {
            if (row[def.jsKey] === undefined) {
              row[def.jsKey] = def.val;
            }
          }
        }
      }
    }
  }

  async ensureLedger(): Promise<void> {
    await Promise.resolve();
    this.ledgerInitialized = true;
  }

  async listAppliedMigrations(plugin?: string): Promise<MigrationRecord[]> {
    await Promise.resolve();
    if (plugin === undefined) return [...this.ledger];

    return this.ledger.filter((item) => item.plugin === plugin);
  }

  async applyMigration(plugin: string, version: number, hash: string, sqlText: string): Promise<void> {
    await this.executeDdl(sqlText);
    this.appliedDdls.push(sqlText);
    this.ledger.push({ plugin, version, hash, appliedAt: Date.now() });
  }

  async insert<TRow extends object>(table: DbTableSchema<TRow>, row: TRow): Promise<void> {
    await Promise.resolve();
    const list = this.getTableRows(table.tableName);
    list.push({ ...(row as Record<string, unknown>) });
  }

  async upsert<TRow extends object>(
    table: DbTableSchema<TRow>,
    row: TRow,
    conflictKey: keyof TRow & string,
    updateKeys: ReadonlyArray<keyof TRow & string>,
  ): Promise<void> {
    await Promise.resolve();
    const list = this.getTableRows(table.tableName);
    const keyVal = (row as Record<string, unknown>)[conflictKey];
    const hit = list.find((item) => item[conflictKey] === keyVal);
    if (hit === undefined) {
      list.push({ ...(row as Record<string, unknown>) });
      return;
    }
    for (const k of updateKeys) {
      hit[k] = (row as Record<string, unknown>)[k];
    }
  }

  async updateWhere<TRow extends object>(
    table: DbTableSchema<TRow>,
    values: Partial<TRow>,
    where: Partial<TRow>,
  ): Promise<number> {
    await Promise.resolve();
    const list = this.getTableRows(table.tableName);
    let changes = 0;
    for (const row of list) {
      if (!this.matches(row, where)) {
        continue;
      }
      for (const [k, v] of Object.entries(values as Record<string, unknown>)) {
        if (v !== undefined) {
          row[k] = v;
        }
      }
      changes += 1;
    }
    return changes;
  }

  async findOne<TRow extends object>(table: DbTableSchema<TRow>, where: Partial<TRow>): Promise<TRow | undefined> {
    const rows = await this.findMany(table, { where, limit: 1 });
    return rows[0];
  }

  async findMany<TRow extends object>(table: DbTableSchema<TRow>, options?: DbFindOptions<TRow>): Promise<TRow[]> {
    await Promise.resolve();
    const list = this.getTableRows(table.tableName);
    let filtered = list.filter((row) => this.matches(row, options?.where));
    if (options?.orderBy !== undefined) {
      const sortKey = options.orderBy;
      let sign = 1;
      if (options.orderDir === 'desc') {
        sign = -1;
      }
      filtered = [...filtered].sort((a, b) => {
        const av = Number(a[sortKey] ?? 0);
        const bv = Number(b[sortKey] ?? 0);
        if (av < bv) return -1 * sign;
        if (av > bv) return 1 * sign;

        return 0;
      });
    }
    if (options?.limit !== undefined) {
      filtered = filtered.slice(0, options.limit);
    }
    return filtered.map((item) => ({ ...item }) as TRow);
  }

  async query<TRow extends Record<string, unknown> = Record<string, unknown>>(): Promise<TRow[]> {
    await Promise.resolve();
    return [];
  }

  async execute(): Promise<{ changes: number }> {
    await Promise.resolve();
    return { changes: 0 };
  }

  async transaction<T>(fn: (tx: DbSession) => Promise<T> | T): Promise<T> {
    const snapshot = new Map<string, Array<Record<string, unknown>>>();
    for (const [name, rows] of this.tables.entries()) {
      snapshot.set(name, rows.map((r) => ({ ...r })));
    }
    try {
      return await fn(this);
    } catch (error: unknown) {
      this.tables.clear();
      for (const [name, rows] of snapshot.entries()) {
        this.tables.set(name, rows);
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.resolve();
    this.closed = true;
  }

  private getTableRows(tableName: string): Array<Record<string, unknown>> {
    let list = this.tables.get(tableName);
    if (list === undefined) {
      list = [];
      this.tables.set(tableName, list);
    }
    return list;
  }

  private matches<TRow extends object>(row: Record<string, unknown>, where: Partial<TRow> | undefined): boolean {
    if (where === undefined) return true;

    for (const [k, v] of Object.entries(where as Record<string, unknown>)) {
      if (v !== undefined && row[k] !== v) return false;
    }
    return true;
  }
}

void test.describe('Stage 2 db 插件：方言无关异步契约 + 迁移账本 + 事务 + 持久化', () => {
  void test.it('迁移账本多语句拆段建表、重复运行幂等，且篡改历史迁移时拒绝启动', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-db-mig-');
    try {
      const app1 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        plugins: ['db'],
        startHttp: false,
      });

      try {
        assert.equal(app1.ctx.db.dialect, 'sqlite');
        assert.equal(fs.existsSync(path.join(tmpDir, 'data', 'jimubots.db')), true);

        app1.ctx.db.registerMigration('demo_notes', { version: 1, sql: MULTI_STMT_MIGRATION_V1 });
        await app1.ctx.db.runMigrations();
        //M 二次运行必须完全幂等。
        await app1.ctx.db.runMigrations();

        await app1.ctx.db.insert(notesTable, { id: 'n1', body: 'first-note' });
        await app1.ctx.db.insert(tagsTable, { id: 't1', noteId: 'n1' });

        const loadedNotes = await app1.ctx.db.findMany(notesTable);
        const loadedTags = await app1.ctx.db.findMany(tagsTable);
        assert.equal(loadedNotes.length, 1);
        assert.equal(loadedTags.length, 1);
        const applied = await app1.ctx.db.listMigrations('demo_notes');
        assert.equal(applied.length, 1);
      } finally {
        await app1.close();
      }

      //M 重开同一数据库，故意提交被篡改的 v1 SQL，必须触发校验和防篡改报错。
      const app2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        plugins: ['db'],
        startHttp: false,
      });
      try {
        app2.ctx.db.registerMigration('demo_notes', {
          version: 1,
          sql: 'CREATE TABLE IF NOT EXISTS `stage2_notes` (`id` text PRIMARY KEY);',
        });
        await assert.rejects(() => app2.ctx.db.runMigrations(), /校验和不匹配/u);
      } finally {
        await app2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('异步事务异常自动回滚、并发事务安全串行，且正常提交持久可读', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-db-tx-');
    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        plugins: ['db'],
        startHttp: false,
      });

      try {
        app.ctx.db.registerMigration('demo_notes', { version: 1, sql: MULTI_STMT_MIGRATION_V1 });
        await app.ctx.db.runMigrations();

        await assert.rejects(
          () =>
            app.ctx.db.transaction(async (tx) => {
              await tx.insert(notesTable, { id: 'rollback-1', body: 'should-not-persist' });
              throw new Error('模拟业务异常触发回滚');
            }),
          /模拟业务异常/u,
        );

        const rowsAfterRollback = await app.ctx.db.findMany(notesTable);
        assert.equal(rowsAfterRollback.length, 0);

        //M 并发异步事务必须串行执行不撞锁，且正常提交全部落库。
        await Promise.all([
          app.ctx.db.transaction(async (tx) => {
            await Promise.resolve();
            await tx.insert(notesTable, { id: 'ok-1', body: 'committed-1' });
          }),
          app.ctx.db.transaction(async (tx) => {
            await Promise.resolve();
            await tx.insert(notesTable, { id: 'ok-2', body: 'committed-2' });
          }),
        ]);
        const committed = await app.ctx.db.findOne(notesTable, { id: 'ok-1' });
        assert.equal(committed?.body, 'committed-1');
        const allOk = await app.ctx.db.findMany(notesTable, { orderBy: 'id' });
        assert.equal(allOk.length, 2);
      } finally {
        await app.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('关库重开真持久化：bots 写入消息与会话后关闭 DbService，重新打开完整读出', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-db-persist-');
    try {
      let savedMessageId = '';
      let savedSessionId = '';

      const app1 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        startHttp: false,
      });
      try {
        //M 模拟插件在关口往 session.row.meta 写入自定义扩展字段（含 setMeta 与直接写入）。
        app1.ctx.on('session/before-model', (req) => {
          req.session.setMeta('pluginTag', 'context-fit');
          req.session.setMeta('summaryCount', 2);
        });

        const res = await app1.ctx.bots.receiveMessage({
          text: 'use-tool: persist me',
          from: 'owner',
        });
        assert.equal(res.ok, true);
        assert.equal(res.reply, 'final(UPPER:PERSIST ME)');
        assert.equal(res.toolRecords.length, 1);
        savedMessageId = res.messageId;
        savedSessionId = res.sessionId;
      } finally {
        //M 显式异步关闭数据库并销毁整个 Cordis 实例。
        await app1.ctx.db.close();
        await app1.close();
      }

      //M 重新启动全新实例指向同一 SQLite 文件，验证消息、回复、工具记录、会话轨迹与 meta_json 100% 完整读出。
      const app2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        startHttp: false,
      });
      try {
        const msg = await app2.ctx.bots.getMessage(savedMessageId);
        assert.notEqual(msg, undefined);
        assert.equal(msg?.text, 'use-tool: persist me');
        assert.equal(msg?.reply, 'final(UPPER:PERSIST ME)');
        assert.equal(msg?.status, 'done');
        assert.equal(msg?.toolRecords.length, 1);
        assert.equal(msg?.toolRecords[0].name, 'echo_upper');

        const sess = await app2.ctx.bots.getSession(savedSessionId);
        assert.notEqual(sess, undefined);
        assert.equal(sess?.state, 'done');
        assert.equal(sess?.steps, 2);
        assert.equal(sess?.transcript.length, 4);
        assert.equal(sess?.meta.pluginTag, 'context-fit');
        assert.equal(sess?.meta.summaryCount, 2);

        //M 续聊第二轮并追加新 meta 字段，验证重启恢复后原 meta 保留且新写入持久生效。
        app2.ctx.on('session/after-model', (req) => {
          req.session.setMeta('secondTurn', true);
        });
        const turn2 = await app2.ctx.bots.receiveMessage({
          sessionId: savedSessionId,
          text: 'turn 2',
          from: 'owner',
        });
        assert.equal(turn2.ok, true);
        const sessAfterTurn2 = await app2.ctx.bots.getSession(savedSessionId);
        assert.equal(sessAfterTurn2?.meta.pluginTag, 'context-fit');
        assert.equal(sessAfterTurn2?.meta.summaryCount, 2);
        assert.equal(sessAfterTurn2?.meta.secondTurn, true);

        //M 损坏的 meta_json 必须优雅降级为 {}，绝不导致查库崩溃。
        await app2.ctx.db.execute('UPDATE `sessions` SET `meta_json` = ? WHERE `id` = ?', [
          '{broken-json',
          savedSessionId,
        ]);
        const damagedSess = await app2.ctx.bots.getSession(savedSessionId);
        assert.deepEqual(damagedSess?.meta, {});
      } finally {
        await app2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('#762 SQLite 老库（无 schema_version）启动 Fail-Fast 拒绝且不改库，经 Db_Migrate 迁移后恢复启动', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-db-v1-v2-');
    const legacyV1Sqlite = [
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

    try {
      //M 1. 构造老版 v1 数据库（缺少 sessions.meta_json 且无 schema_version 表），写入一条老会话。
      const legacyDrv = sqliteDriverMod.createSqliteDriver({
        dialect: 'sqlite',
        location: path.join(tmpDir, 'data', 'jimubots.db'),
      });
      try {
        await legacyDrv.executeDdl(legacyV1Sqlite);
        await legacyDrv.execute(
          [
            'INSERT INTO `sessions` (`id`, `bot_id`, `bot_name`, `workspace`, `model`, `state`,',
            '`steps`, `reply`, `transcript_json`, `created_at`, `updated_at`)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ].join(' '),
          ['legacy-sess-v1', 'default', '助手', 'default', 'mock/echo', 'done', 1, 'old-reply', '[]', 1000, 1000],
        );
      } finally {
        await legacyDrv.close();
      }

      //M 2. 业务启动必须 Fail-Fast 拒绝，且绝不偷偷建 schema_version 或执行 ALTER TABLE。
      await assert.rejects(
        () =>
          mainMod.createApp({
            dataDir: tmpDir,
            configYaml: STAGE2_DB_YAML,
            startHttp: false,
          }),
        /schema_version/u,
      );

      //M 3. 运行独立迁移脚本升级后，业务启动恢复正常并可读写扩展 meta。
      const migrateReport = await dbMigrateMod.runBotsMigration({ dataDir: tmpDir });
      assert.equal(migrateReport.status, 'migrated');
      assert.equal(migrateReport.fromVersion, 1);
      assert.equal(migrateReport.toVersion, 3);

      const upgradedApp = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        startHttp: false,
      });
      try {
        const versionRec = await upgradedApp.ctx.db.getSchemaVersion('bots');
        assert.equal(versionRec?.version, 3);

        const legacySess = await upgradedApp.ctx.bots.getSession('legacy-sess-v1');
        assert.notEqual(legacySess, undefined);
        assert.equal(legacySess?.kind, 'front');
        assert.equal(legacySess?.originSessionId, '');
        assert.equal(legacySess?.forkFromNodeId, '');
        assert.equal(legacySess?.taskId, '');
        assert.deepEqual(legacySess?.meta, {});

        upgradedApp.ctx.on('session/before-model', (req) => {
          req.session.setMeta('upgradedFrom', 'v1');
        });
        const nextTurn = await upgradedApp.ctx.bots.receiveMessage({
          sessionId: 'legacy-sess-v1',
          text: 'hello after v3',
        });
        assert.equal(nextTurn.ok, true);
        assert.equal(nextTurn.turnNodeId.startsWith('node_'), true);
        const updatedSess = await upgradedApp.ctx.bots.getSession('legacy-sess-v1');
        assert.equal(updatedSess?.meta.upgradedFrom, 'v1');
      } finally {
        await upgradedApp.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('P0-4 MySQL 异步驱动与方言 DDL：挂完整 db+bots 跑通建表校验（无 TEXT PK/INT 时间戳）与全套异步读写', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-db-mysql-');
    const mysqlYaml = [
      'db:',
      '  dialect: mysql',
      '  file: data/unused.db',
      'plugins:',
      '  - db',
      '  - runtime-tools',
      '  - agent-core',
      '  - mock-echo',
    ].join('\n');

    try {
      await assert.rejects(
        () =>
          mainMod.createApp({
            dataDir: tmpDir,
            configYaml: mysqlYaml,
            startHttp: false,
          }),
        /尚未注册 mysql 驱动/u,
      );

      let mysqlDriverRef: FakeAsyncMysqlDriver | undefined;
      dbPlugin.registerDriverFactory('mysql', async (opts) => {
        await Promise.resolve();
        mysqlDriverRef = new FakeAsyncMysqlDriver(opts.location);
        return mysqlDriverRef;
      });

      try {
        assert.equal(dbPlugin.listRegisteredDialects().includes('mysql'), true);
        const app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: mysqlYaml,
          startHttp: false,
        });

        try {
          assert.equal(app.ctx.db.dialect, 'mysql');
          const verRec = await app.ctx.db.getSchemaVersion('bots');
          assert.equal(verRec?.version, 3);

          //G P0-4 DDL 核验：MySQL DDL 绝不含 TEXT PRIMARY KEY 或 32 位 INT 时间戳，且 LONGTEXT 禁设字面量 DEFAULT。
          const schemaVerDdl = mysqlDriverRef?.executedDdls[0] ?? '';
          const latestBotsDdl = mysqlDriverRef?.executedDdls[1] ?? '';
          assert.equal(/`component`\s+VARCHAR\(191\)\s+NOT\s+NULL\s+PRIMARY\s+KEY/iu.test(schemaVerDdl), true);
          assert.equal(/`updated_at`\s+BIGINT\s+NOT\s+NULL/iu.test(schemaVerDdl), true);
          assert.equal(/TEXT\s+PRIMARY\s+KEY/iu.test(latestBotsDdl), false);
          assert.equal(/VARCHAR\(191\)\s+NOT\s+NULL\s+PRIMARY\s+KEY/iu.test(latestBotsDdl), true);
          assert.equal(/`created_at`\s+BIGINT\s+NOT\s+NULL/iu.test(latestBotsDdl), true);
          assert.equal(/`updated_at`\s+BIGINT\s+NOT\s+NULL/iu.test(latestBotsDdl), true);
          assert.equal(/`(?:created_at|updated_at)`\s+INT\b/iu.test(latestBotsDdl), false);
          assert.equal(/`meta_json`\s+LONGTEXT\s+NOT\s+NULL/iu.test(latestBotsDdl), true);
          assert.equal(/`meta_json`[^,\n]*DEFAULT/iu.test(latestBotsDdl), false);
          assert.equal(/`kind`\s+VARCHAR\(32\)\s+NOT\s+NULL\s+DEFAULT\s+'front'/iu.test(latestBotsDdl), true);
          assert.equal(/`origin_session_id`\s+VARCHAR\(191\)\s+NOT\s+NULL\s+DEFAULT\s+''/iu.test(latestBotsDdl), true);
          assert.equal(/`fork_from_node_id`\s+VARCHAR\(191\)\s+NOT\s+NULL\s+DEFAULT\s+''/iu.test(latestBotsDdl), true);
          assert.equal(/`task_id`\s+VARCHAR\(191\)\s+NOT\s+NULL\s+DEFAULT\s+''/iu.test(latestBotsDdl), true);
          assert.equal(/`turn_node_id`\s+VARCHAR\(191\)\s+NOT\s+NULL\s+DEFAULT\s+''/iu.test(latestBotsDdl), true);

          //M 全套异步读写：同 sessionId 两轮对话（含工具调用 + 写入 meta）+ 查库读回。
          app.ctx.on('session/before-model', (req) => {
            req.session.setMeta('mysqlTag', 'persisted-ok');
          });
          const r1 = await app.ctx.bots.receiveMessage({
            sessionId: 'mysql-sess-1',
            text: 'use-tool: mysql ok',
            from: 'mysql-user',
          });
          assert.equal(r1.ok, true);
          assert.equal(r1.reply, 'final(UPPER:MYSQL OK)');

          const r2 = await app.ctx.bots.receiveMessage({
            sessionId: 'mysql-sess-1',
            text: 'turn 2',
            from: 'mysql-user',
          });
          assert.equal(r2.ok, true);
          assert.equal(r2.reply, 'echo:turn 2');

          const storedMsg = await app.ctx.bots.getMessage(r1.messageId);
          assert.equal(storedMsg?.toolRecords.length, 1);
          const storedSess = await app.ctx.bots.getSession('mysql-sess-1');
          assert.equal(storedSess?.transcript.length, 6);
          assert.equal(storedSess?.meta.mysqlTag, 'persisted-ok');
          const allSessions = await app.ctx.bots.listSessions();
          assert.equal(allSessions.length, 1);
        } finally {
          await app.close();
        }
        assert.equal(mysqlDriverRef?.closed, true);

        //M MySQL 老库缺失 schema_version 时，启动必须 Fail-Fast 拒绝且绝不写入 schema_version。
        const sharedMysqlStore: FakeMysqlBackingStore = { ledger: [], tables: new Map() };
        sharedMysqlStore.tables.set('sessions', [
          {
            id: 'legacy-mysql-v1',
            botId: 'default',
            botName: '助手',
            workspace: 'default',
            model: 'mock/echo',
            state: 'done',
            steps: 1,
            reply: 'old-mysql',
            transcriptJson: '[]',
            createdAt: 1000,
            updatedAt: 1000,
          },
        ]);
        dbPlugin.registerDriverFactory('mysql', async (opts) => {
          await Promise.resolve();
          return new FakeAsyncMysqlDriver(opts.location, sharedMysqlStore);
        });
        await assert.rejects(
          () =>
            mainMod.createApp({
              dataDir: tmpDir,
              configYaml: mysqlYaml,
              startHttp: false,
            }),
          /schema_version/u,
        );
        assert.equal(sharedMysqlStore.tables.has('schema_version'), false);
      } finally {
        dbPlugin.unregisterDriverFactory('mysql');
      }

      //G 静态边界核验：除 SqliteDriver.ts 外严禁直接导入 bun:sqlite，且 bots 零 SQLite 同步强绑定及零在线 ALTER TABLE。
      const pluginsRoot = path.resolve(import.meta.dirname, '../src/plugins');
      const stack = [pluginsRoot];
      while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined) {
          continue;
        }
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
            continue;
          }
          if (!entry.name.endsWith('.ts')) {
            continue;
          }
          const rel = path.relative(pluginsRoot, full).split(path.sep).join('/');
          const content = fs.readFileSync(full, 'utf8');
          if (rel !== 'db/drivers/SqliteDriver.ts') {
            assert.equal(content.includes("'bun:sqlite'"), false, `业务文件禁止直接导入 bun:sqlite：${rel}`);
          }
          const isBotsFile =
            rel === 'agent-core/Bots.ts'
            || rel.startsWith('agent-core/bots/')
            || rel === 'agent-core/BotsSchema.ts';
          if (isBotsFile) {
            const codeOnly = content.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/.*$/gmu, '');
            assert.equal(content.includes('SqliteOrm'), false, `bots 禁止耦合 SqliteOrm：${rel}`);
            assert.equal(content.includes('SqliteTx'), false, `bots 禁止耦合 SqliteTx：${rel}`);
            assert.equal(content.includes('getOrm('), false, `bots 禁止调用 getOrm：${rel}`);
            assert.equal(/ALTER\s+TABLE/iu.test(codeOnly), false, `bots 启动路径禁止保留 ALTER TABLE：${rel}`);
            assert.equal(codeOnly.includes('registerMigration'), false, `bots 禁止再调用 registerMigration：${rel}`);
            const hasSyncSqliteCall = /\.(?:values|where|from|orderBy)\([^)]*\)\s*\.(?:run|get|all)\(/u.test(content);
            assert.equal(hasSyncSqliteCall, false, `bots 禁止调用 SQLite 同步 .run/.get/.all：${rel}`);
          }
        }
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('P1-7 & P2-3 SqliteDriver 构造失败必关句柄、busy_timeout=5000 且拦截迁移裸 COMMIT/ROLLBACK', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-db-guard-');
    try {
      //M P1-7：向文件写入非 SQLite 损坏内容，触发 PRAGMA 失败后句柄必被关闭（文件可正常删改）。
      const corruptPath = path.join(tmpDir, 'corrupt.db');
      fs.writeFileSync(corruptPath, 'NOT-A-VALID-SQLITE-HEADER-0000', 'utf8');
      assert.throws(() => sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: corruptPath }));
      fs.rmSync(corruptPath, { force: true });
      assert.equal(fs.existsSync(corruptPath), false);

      //M P2-3：验证 busy_timeout = 5000，且迁移 SQL 顶层裸 COMMIT / ROLLBACK 被拦截。
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: STAGE2_DB_YAML,
        plugins: ['db'],
        startHttp: false,
      });
      try {
        const timeoutRows = await app.ctx.db.query<{ timeout?: number; busy_timeout?: number }>('PRAGMA busy_timeout;');
        const timeoutVal = timeoutRows[0]?.timeout ?? timeoutRows[0]?.busy_timeout;
        assert.equal(timeoutVal, 5000);

        app.ctx.db.registerMigration('bad_commit_mig', {
          version: 1,
          sql: 'CREATE TABLE IF NOT EXISTS `t_bad` (`id` text PRIMARY KEY); COMMIT;',
        });
        await assert.rejects(() => app.ctx.db.runMigrations(), /COMMIT\/ROLLBACK/u);

        //G 正例：列名或注释中含有 commit 字样不得误报。
        app.ctx.db.registerMigration('good_commit_col', {
          version: 1,
          sql: 'CREATE TABLE IF NOT EXISTS `t_good` (`id` text PRIMARY KEY, `commit_sha` text NOT NULL);',
        });
        //M 清空前面失败插件影响仅需单测独立驱动；直接用独立驱动测正例。
      } finally {
        await app.close();
      }

      const goodDrv = sqliteDriverMod.createSqliteDriver({ dialect: 'sqlite', location: ':memory:' });
      try {
        await goodDrv.applyMigration(
          'good_commit_col',
          1,
          'h1',
          'CREATE TABLE IF NOT EXISTS `t_good` (`id` text PRIMARY KEY, `commit_sha` text NOT NULL);',
        );
        await assert.rejects(
          () => goodDrv.applyMigration('bad_rollback', 1, 'h2', 'ROLLBACK;'),
          /COMMIT\/ROLLBACK/u,
        );
      } finally {
        await goodDrv.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
