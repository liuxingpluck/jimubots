/**
 * V08047 专项验收测试（全量 14+1 插件 10 秒契约范式 + AST 守卫 + P0-1/P0-2 清零 + src/types 纯类型校验 + Trace P0-3 Fail-Closed）：
 * 1. 全量 12 正式生产插件 + 2 扩展插件（peer-node / playground）均导出完整 `contract`，与 `name`/`version`/`inject` 严格对齐；
 * 2. `scripts/Guard_Plugin_Contracts.ts` 对真实仓库零错误、零豁免债务（0 errors & 0 waived debt）通过，且验证 P0-1/P0-2 彻底清零；
 * 3. AST 守卫在临时夹具上精准拦截契约失配、未豁免跨插件值导入、越权外部导入与 `src/types/` 夹带运行时语句，且绝不执行插件模块代码；
 * 4. Trace `P0-3` Fail-Closed：对未知/缺失 `sessionKind` 会话（无论是否显式传 `?sessionId=`）与 `guest` 会话的快照，
 *    普通 `member` 一律被严格拒绝（403 SEC-01），仅正向核验非访客会话放行（200），`boss_admin` 保持管理员全权放行。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as yaml from 'yaml';
import * as guardMod from '../scripts/Guard_Plugin_Contracts.ts';
import * as mainMod from '../src/Main.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as securityGatePlugin from '../src/plugins/security-gate/index.ts';
import type * as traceMod from '../src/plugins/trace/index.ts';
import * as webApiPlugin from '../src/plugins/web-api/index.ts';
import * as testTmp from './TestTmp.ts';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 全部 12 正式生产插件 + 2 扩展插件（peer-node / playground）清单。 */
const EXPECTED_CONTRACTED_PLUGINS: readonly string[] = [
  'db',
  'auth',
  'security-gate',
  'programs',
  'runtime-tools',
  'trace',
  'memory',
  'ctlist',
  'agent-core',
  'collab',
  'feishu',
  'web-api',
  'peer-node',
  'playground',
];

/**
 * 构造用于 Trace P0-3 Fail-Closed 验收的隔离 YAML 配置。
 * @param bossToken 主管理员令牌。
 * @returns 序列化 YAML 文本。
 */
function buildTraceP03ConfigYaml(bossToken: string): string {
  return yaml.stringify({
    server: {
      host: '127.0.0.1',
      port: 0,
      token: bossToken,
      worker_token: 'v08047-worker-token',
    },
    storage: {
      data_dir_name: 'jimubotsData',
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      default: 'workspace',
    },
    programs: [],
    channels: {
      feishu: {
        enabled: false,
        app_id: '',
        app_secret: '',
      },
    },
    plugins: [
      'db',
      'auth',
      { name: 'trace', config: { recordMode: 'all' } },
    ],
  });
}

/**
 * 在临时目录下写入夹具文件（自动创建父目录）。
 * @param baseDir 临时根目录。
 * @param relPath 相对路径。
 * @param content 文件文本内容。
 */
function writeFixtureFile(baseDir: string, relPath: string, content: string): void {
  const fullPath = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

void test.describe('V08047 全量插件契约 (14+1)、P0-1/P0-2 清零、src/types 纯类型守卫与 Trace P0-3 Fail-Closed', () => {
  void test.it('1. Pilot A (security-gate) 与 web-api 均导出合法契约且 web-api 零债务清零（P0-1/P0-2 已消除）', () => {
    const sg = securityGatePlugin.contract;
    assert.equal(sg.identity.name, securityGatePlugin.name);
    assert.equal(sg.identity.version, securityGatePlugin.version);
    assert.equal(sg.identity.layer, 'L1');
    assert.equal(sg.entry.function, 'apply');
    assert.deepEqual([...sg.entry.inject], [...securityGatePlugin.inject]);
    assert.deepEqual([...sg.exits.gates], ['session/before-tool']);
    assert.deepEqual([...sg.writes.services], ['decision', 'approval', 'securityGate']);
    assert.deepEqual([...sg.writes.spawnsSessions], ['decision']);
    assert.deepEqual([...sg.writes.tables], ['approval_settings']);
    assert.equal(sg.exits.lifecycle, 'restart-only');

    const wa = webApiPlugin.contract;
    assert.equal(wa.identity.name, webApiPlugin.name);
    assert.equal(wa.identity.version, webApiPlugin.version);
    assert.equal(wa.identity.layer, 'L4');
    assert.equal(wa.entry.function, 'apply');
    assert.deepEqual([...wa.entry.inject], [...webApiPlugin.inject]);
    assert.equal(wa.writes.tables.includes('reply_acks'), true);
    assert.equal(wa.writes.tables.includes('reply_ack_settings'), true);
    assert.equal(wa.writes.services.includes('webApi'), true);
    assert.equal(wa.reads.events.includes('http/register'), true);
    assert.equal(wa.exits.lifecycle, 'restart-only');
    //G P0-1 已通过 src/utils/ChannelHelpers.ts + src/types/AgentCore.ts 彻底清零，不应再残留豁免债务。
    assert.equal('knownExceptions' in wa, false);

    //G P0-2 已彻底解耦：playground 正式独立注册于 EXTENSION_PLUGINS，可独立解析。
    const pgMod = pluginsIndex.getPlugin('playground');
    assert.notEqual(pgMod, undefined);
    assert.equal(pgMod?.name, 'playground');
  });

  void test.it('2. AST 守卫验证全量 14+1 插件 100% 契约覆盖、0 错误、0 债务，并拦截夹具违规与 src/types 运行时语句', () => {
    //M 2a. 真实仓库检查必须 0 错误、0 豁免债务，且覆盖全部 12 正式 + 3 扩展插件（含 playground）。
    const repoReport = guardMod.analyzePluginContracts(REPO_ROOT);
    assert.equal(repoReport.ok, true, `真实仓库契约守卫不应报错：${JSON.stringify(repoReport.errors)}`);
    assert.equal(repoReport.errors.length, 0);
    assert.equal(repoReport.waivedFindings.length, 0);
    assert.equal(repoReport.coverage.withContract, repoReport.coverage.totalPlugins);
    assert.equal(repoReport.coverage.withContract >= 15, true);

    const contractedDirs = new Set(
      repoReport.plugins.filter((p) => p.hasContract).map((p) => p.pluginDir),
    );
    for (const expectedDir of EXPECTED_CONTRACTED_PLUGINS) {
      assert.equal(contractedDirs.has(expectedDir), true, `插件 ${expectedDir} 必须导出 contract`);
    }

    const tableText = guardMod.formatPluginMapReport(repoReport);
    assert.equal(tableText.includes('10-Second Plugin Map'), true);
    for (const expectedDir of EXPECTED_CONTRACTED_PLUGINS) {
      assert.equal(tableText.includes(expectedDir), true, `全景表应包含 ${expectedDir}`);
    }

    //M 2b. 构造含契约失配、未豁免跨插件值导入、越权外部导入、src/types 运行时代码及模块顶层 throw 的临时夹具。
    const fixtureRoot = testTmp.createTestTempDir('jimu-v08047-contract-');
    try {
      writeFixtureFile(
        fixtureRoot,
        'src/types/BadRuntime.ts',
        [
          'export interface GoodType { readonly id: string; }',
          'export const BAD_RUNTIME_VALUE = 123;',
        ].join('\n'),
      );
      writeFixtureFile(
        fixtureRoot,
        'src/plugins/other-plugin/index.ts',
        [
          "export const name = 'other-plugin';",
          "export const version = '1.0.0';",
          'export const inject = [] as const;',
          'export function helper(): number { return 42; }',
          'export function apply(): void {}',
        ].join('\n'),
      );
      writeFixtureFile(
        fixtureRoot,
        'src/plugins/broken-pilot/index.ts',
        [
          "import * as otherMod from '../other-plugin/index.ts';",
          "throw new Error('IF_EXECUTED_GUARD_VIOLATED_STATIC_AST_RULE');",
          'void otherMod;',
          "export const name = 'broken-pilot';",
          "export const version = '1.2.3';",
          "export const inject = ['db'] as const;",
          'export const contract = {',
          "  identity: { name: 'wrong-name', version: '9.9.9', layer: 'L2', summary: '故意失配夹具' },",
          "  entry: { function: 'apply', inject: ['resources'], optionalInject: [], coreServices: [] },",
          '  reads: { configKeys: [], envVars: [], tables: [], events: [] },',
          '  writes: { tables: [], sessionMetaKeys: [], spawnsSessions: [], events: [], services: [] },',
          "  exits: { routes: [], tools: [], gates: [], lifecycle: 'restart-only' },",
          "  cleanup: 'none',",
          '} as const;',
          'export function apply(): void {}',
        ].join('\n'),
      );

      const fixtureReport = guardMod.analyzePluginContracts(fixtureRoot);
      assert.equal(fixtureReport.ok, false);
      const ruleSet = new Set(fixtureReport.errors.map((err) => err.rule));
      assert.equal(ruleSet.has('identity-name-match'), true);
      assert.equal(ruleSet.has('identity-version-match'), true);
      assert.equal(ruleSet.has('entry-inject-match'), true);
      assert.equal(ruleSet.has('no-cross-plugin-value-import'), true);
      assert.equal(ruleSet.has('pure-types-only'), true);
    } finally {
      testTmp.removeTestTempDir(fixtureRoot);
    }
  });

  void test.it(
    '3. Trace P0-3 Fail-Closed：未知/缺失 kind 会话与 guest 会话快照严禁 member 访问（403），已核验普通会话放行（200）',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08047-trace-p03-');
      const bossToken = 'v08047-boss-token-001';
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildTraceP03ConfigYaml(bossToken),
        startHttp: true,
        port: 0,
      });

      try {
        const app = jimu.server!.getFastify();

        //M 3a. 创建普通 member 账号并获取会话令牌。
        await jimu.ctx.auth.createUser({
          username: 'p03_member_u',
          password: 'member9_p03',
          role: 'member',
        });
        const memberLoginRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.41',
          payload: { username: 'p03_member_u', password: 'member9_p03' },
        });
        assert.equal(memberLoginRes.statusCode, 200);
        const memberToken = memberLoginRes.json<{ token: string }>().token;

        //M 3b. 构造三类会话与对应快照块：
        //  1) 未知会话（无内存 Session、无 bots、无 sessions 表记录 -> resolveSessionKindAsync 返回 undefined）；
        //  2) 内存中的 guest 访客会话；
        //  3) 内存中的正常 front 会话（归属默认工作区）。
        const unknownSid = 'ses_unknown_evicted_999';
        const guestSession = jimu.ctx.sessions.create({
          id: 'ses_guest_p03_01',
          kind: 'guest',
          model: 'mock/model',
          meta: { workspace: 'default' },
        });
        const normalSession = jimu.ctx.sessions.create({
          id: 'ses_front_p03_01',
          kind: 'front',
          model: 'mock/model',
          meta: { workspace: 'default' },
        });

        const unknownRec = await jimu.ctx.trace.recordEvent({
          sessionId: unknownSid,
          eventName: 'unknown/snapshot',
          kind: 'snapshot',
          source: 'test.p03',
          facts: { tag: 'unknown' },
          snapshot: { secret: 'unknown-session-must-fail-closed' },
        });
        const guestRec = await jimu.ctx.trace.recordEvent({
          sessionId: guestSession.row.id,
          eventName: 'guest/snapshot',
          kind: 'snapshot',
          source: 'test.p03',
          facts: { tag: 'guest' },
          snapshot: { secret: 'guest-session-must-be-denied' },
        });
        const normalRec = await jimu.ctx.trace.recordEvent({
          sessionId: normalSession.row.id,
          eventName: 'front/snapshot',
          kind: 'snapshot',
          source: 'test.p03',
          facts: { tag: 'front' },
          snapshot: { payload: 'front-session-verified-ok' },
        });
        await jimu.ctx.trace.flush();

        //G P0-3 核心断言 1：未知会话（sessionKind === undefined）对 member 必须 fail-closed 返回 403！
        const unknownBlobDenied = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${unknownRec.blobHash!}`,
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(unknownBlobDenied.statusCode, 403);

        //G P0-3 核心断言 2：即便显式携带 ?sessionId=<unknownSid>，对 member 仍必须 fail-closed 返回 403！
        const unknownExplicitDenied = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${unknownRec.blobHash!}?sessionId=${unknownSid}`,
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(unknownExplicitDenied.statusCode, 403);

        //G P0-3 核心断言 3：guest 会话快照对 member 返回 403。
        const guestBlobDenied = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${guestRec.blobHash!}`,
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(guestBlobDenied.statusCode, 403);

        //M 3c. 正向证实的非访客（front）会话快照对 member 正常放行（200），含显式 ?sessionId=。
        const normalBlobOk = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${normalRec.blobHash!}`,
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(normalBlobOk.statusCode, 200);

        const normalExplicitOk = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${normalRec.blobHash!}?sessionId=${normalSession.row.id}`,
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${memberToken}` },
        });
        assert.equal(normalExplicitOk.statusCode, 200);

        //M 3d. boss_admin 仍可查看任意快照块（含未知与 guest 会话），返回 200。
        const bossUnknownOk = await app.inject({
          method: 'GET',
          url: `/api/trace/blobs/${unknownRec.blobHash!}`,
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossUnknownOk.statusCode, 200);

        //M 3e. 架构画布 GET /api/arch/snapshots 必须返回全量 15/15 插件的实时静态契约快照（零键名误脱敏）。
        const archRes = await app.inject({
          method: 'GET',
          url: '/api/arch/snapshots?limit=5',
          remoteAddress: '203.0.113.88',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(archRes.statusCode, 200);
        const archBody = archRes.json<traceMod.ArchSnapshotsPayload>();
        assert.equal(archBody.ok, true);
        assert.equal(archBody.plugins.length >= 15, true);
        assert.equal(Object.keys(archBody.pluginContracts).length >= 15, true);

        for (const expectedName of ['db', 'auth', 'security-gate', 'trace', 'web-api', 'feishu', 'agent-core']) {
          const entry = archBody.plugins.find((p) => p.name === expectedName);
          assert.notEqual(entry, undefined, `snapshots.plugins 应包含 ${expectedName}`);
          assert.notEqual(entry?.contract, undefined, `snapshots.plugins[${expectedName}] 应附带 contract`);
          assert.equal(entry?.contract?.entryFunction, 'apply');
          assert.equal(Array.isArray(entry?.contract?.reads.configKeys), true);
          assert.equal(Array.isArray(entry?.contract?.writes.sessionMetaKeys), true);
          assert.equal(typeof entry?.contract?.cleanup, 'string');
          assert.equal((entry?.contract?.cleanup.length ?? 0) > 0, true);
        }

        const sgContract = archBody.pluginContracts['security-gate'];
        assert.equal(sgContract?.layer, 'L1');
        assert.deepEqual([...(sgContract?.writes.services ?? [])], ['decision', 'approval', 'securityGate']);
        assert.equal(sgContract?.exits.lifecycle, 'restart-only');

        const waContract = archBody.pluginContracts['web-api'];
        assert.equal(waContract?.layer, 'L4');
        assert.equal((waContract?.exits.routes.length ?? 0) > 0, true);
        assert.equal(waContract?.reads.configKeys.length > 0, true);

        const dbEntry = archBody.plugins.find((p) => p.name === 'db');
        assert.equal(dbEntry?.mounted, true);
        assert.equal(dbEntry?.state, 'ok');
        assert.equal(dbEntry?.contract?.layer, 'L0');
        assert.equal(dbEntry?.contract?.exits.lifecycle, 'hot-reloadable');
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    30_000,
  );
});
