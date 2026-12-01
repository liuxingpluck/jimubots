/**
 * Stage 0 / Fastify 5 底座单测：验证 SourceDir 防误判、Checks 入口一次校验，以及 Fastify 127.0.0.1:0 真实 HTTP 联调。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as sourceDir from '../src/utils/SourceDir.ts';
import * as testTmp from './TestTmp.ts';

void test.describe('SourceDir 后端源码目录识别', () => {
  void test.it('准确识别 src/Main.ts 与子目录路径，不误判 web/src/App.tsx', () => {
    assert.equal(sourceDir.SOURCE_DIR, 'src');
    assert.equal(sourceDir.getSourceStart('src/Main.ts'), 0);
    assert.equal(sourceDir.getSourceStart('./src/utils/Checks.ts'), 2);
    assert.equal(sourceDir.getSourceStart('jimubots/src/Server.ts'), 9);
    assert.equal(sourceDir.getBackendRelPath('jimubots\\src\\Main.ts'), 'src/Main.ts');

    //G 前端 web/src 与旧代 src7 一律不得误判为后端源码。
    assert.equal(sourceDir.getSourceStart('web/src/App.tsx'), -1);
    assert.equal(sourceDir.getSourceStart('jimubots/web/src/App.tsx'), -1);
    assert.equal(sourceDir.getSourceStart('src7/Main.ts'), -1);
    assert.equal(sourceDir.getBackendRelPath('web/src/App.tsx'), undefined);
  });
});

void test.describe('Checks 入口一次性校验', () => {
  void test.it('合法参数与默认值一次通过', () => {
    const defaults = checks.checkServeOptions({});
    assert.equal(defaults.host, '127.0.0.1');
    assert.equal(defaults.port, 30186);
    assert.equal(defaults.dataDirName, 'jimubotsData');

    const custom = checks.checkServeOptions({
      host: '127.0.0.1',
      port: '0',
      dataDir: 'jimubotsData',
    });
    assert.equal(custom.port, 0);
    assert.equal(custom.dataDirName, 'jimubotsData');
  });

  void test.it('非法端口、空参数与目录穿越段在入口立即拒绝', () => {
    assert.throws(() => checks.checkServeOptions({ port: -1 }), /端口/u);
    assert.throws(() => checks.checkServeOptions({ port: 70000 }), /端口/u);
    assert.throws(() => checks.checkServeOptions({ port: 'abc' }), /非法端口/u);
    assert.throws(() => checks.checkServeOptions({ host: '   ' }), /非法监听地址/u);
    assert.throws(() => checks.checkServeOptions({ dataDir: '' }), /不能为空/u);
    assert.throws(() => checks.checkServeOptions({ dataDir: '../legacyData' }), /目录穿越/u);
  });

  void test.it('Checks.parseServeArgs 正确解析合法标志并拒绝缺失取值', () => {
    const parsed = checks.parseServeArgs(['--data', 'jimubotsData', '--port', '30186', '--host', '127.0.0.1']);
    assert.deepEqual(parsed, { dataDir: 'jimubotsData', port: '30186', host: '127.0.0.1' });

    assert.throws(() => checks.parseServeArgs(['--port']), /缺少取值/u);
    assert.throws(() => checks.parseServeArgs(['--unknown', '1']), /不支持/u);
  });

  void test.it('P0-1 runMain 与 resolveServeStartupOptions 严格保留 config.yaml 强令牌与端口', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-p01-cli-');
    const strongToken = 'cfg-strong-token-p01-9988';
    try {
      //M 解析 config.yaml 中 server.{host, port, token}，CLI 未传 --token / --port 时绝不被 '' 抹除。
      const cfgYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${strongToken}"`,
        'plugins:',
        '  - mock-echo',
      ].join('\n');
      fs.writeFileSync(path.join(tmpDir, 'config.yaml'), cfgYaml, 'utf8');

      const parsedCfg = checks.checkYamlConfig({
        server: { host: '127.0.0.1', port: 30187, token: strongToken },
      });
      const cliOnlyData = checks.parseServeArgs(['--data', tmpDir]);
      assert.equal(cliOnlyData.token, undefined);
      assert.equal(cliOnlyData.port, undefined);

      const resolved = checks.resolveServeStartupOptions(cliOnlyData, parsedCfg);
      assert.equal(resolved.token, strongToken);
      assert.equal(resolved.port, 30187);
      assert.equal(resolved.host, '127.0.0.1');

      //M 真跑 runMain(['serve', '--data', tmpDir])（未传 --token），校验 activeToken 与端口严格继承 config.yaml。
      const controller = new AbortController();
      let startedApp: mainMod.JimuApp | undefined;
      const exitCode = await mainMod.runMain(['serve', '--data', tmpDir], {
        signal: controller.signal,
        onStarted: (jimu) => {
          startedApp = jimu;
          controller.abort();
        },
      });
      assert.equal(exitCode, 0);
      assert.notEqual(startedApp, undefined);

      //M 用指定端口再跑一次 runMain + inject，实测远端无令牌 401、带 config.yaml 令牌 200。
      const probeSrv = new serverMod.JimuHttpServer(checks.checkServeOptions({ host: '127.0.0.1', port: 0 }));
      const bound = await probeSrv.start();
      const freePort = bound.port;
      await probeSrv.close();

      const cfgWithPort = [
        'server:',
        '  host: 127.0.0.1',
        `  port: ${String(freePort)}`,
        `  token: "${strongToken}"`,
        'plugins:',
        '  - mock-echo',
      ].join('\n');
      fs.writeFileSync(path.join(tmpDir, 'config.yaml'), cfgWithPort, 'utf8');

      const controller2 = new AbortController();
      let remoteUnauthStatus = 0;
      let remoteAuthStatus = 0;
      let actualPort = 0;
      await mainMod.runMain(['serve', '--data', tmpDir], {
        signal: controller2.signal,
        onStarted: (jimu) => {
          actualPort = jimu.server?.getPort() ?? 0;
          const fastify = jimu.server?.getFastify();
          void (async () => {
            if (fastify !== undefined) {
              const resUnauth = await fastify.inject({
                method: 'POST',
                url: '/api/admin/verify-check',
                remoteAddress: '198.51.100.20',
              });
              remoteUnauthStatus = resUnauth.statusCode;

              const resAuth = await fastify.inject({
                method: 'POST',
                url: '/api/admin/verify-check',
                remoteAddress: '198.51.100.20',
                headers: { authorization: `Bearer ${strongToken}` },
              });
              remoteAuthStatus = resAuth.statusCode;
            }
          })().finally(() => {
            controller2.abort();
          });
        },
      });

      assert.equal(actualPort, freePort);
      assert.equal(remoteUnauthStatus, 401);
      assert.equal(remoteAuthStatus, 200);
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});

void test.describe('Fastify 5 JimuHttpServer 真实 HTTP 联调（127.0.0.1:0）', () => {
  void test.it('GET /api/health、/api/meta/rules 与本机免令牌 /api/admin/verify-check 返回 200', async () => {
    //G 严格绑定 127.0.0.1 与临时端口 0，测完立刻 close()，绝不触发防火墙弹窗。
    const options = checks.checkServeOptions({
      host: '127.0.0.1',
      port: 0,
      dataDir: 'jimubotsData',
      token: 'jimu-secret-token',
    });
    const srv = new serverMod.JimuHttpServer(options);
    const bound = await srv.start();

    try {
      assert.equal(bound.host, '127.0.0.1');
      assert.equal(bound.port > 0, true);
      assert.equal(srv.getPort(), bound.port);

      const baseUrl = `http://${bound.host}:${bound.port}`;
      const versionJsonPath = path.resolve(import.meta.dirname, '..', 'version.json');
      const diskVersion = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8')) as {
        appVersion: string;
        shellVersion: string;
      };
      assert.equal(serverMod.APP_VERSION, diskVersion.appVersion);
      assert.equal(serverMod.SHELL_VERSION, diskVersion.shellVersion);
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.deepEqual(healthJson, {
        ok: true,
        project: 'jimubots',
        engine: 'fastify',
        sourceDir: 'src',
        dataDirName: 'jimubotsData',
        port: bound.port,
        version: diskVersion.appVersion,
        shellVersion: diskVersion.shellVersion,
      });

      const rulesRes = await fetch(`${baseUrl}/api/meta/rules`);
      assert.equal(rulesRes.status, 200);
      const rulesJson = (await rulesRes.json()) as {
        ok: boolean;
        rulesCount: number;
        securityInvariantsCount: number;
        rules: Array<{ id: string }>;
        securityInvariants: Array<{ id: string }>;
      };
      assert.equal(rulesJson.ok, true);
      assert.equal(rulesJson.rulesCount, 12);
      assert.equal(rulesJson.securityInvariantsCount, 5);
      assert.equal(rulesJson.rules[0].id, 'JM001');
      assert.equal(rulesJson.rules[9].id, 'JM010');
      assert.equal(rulesJson.rules[10].id, 'JM011');
      assert.equal(rulesJson.rules[11].id, 'JM012');
      assert.equal(rulesJson.securityInvariants[0].id, 'SEC-01');
      assert.equal(rulesJson.securityInvariants[4].id, 'SEC-05');

      //M 本机回环请求不查令牌即可通过受保护接口。
      const localVerify = await fetch(`${baseUrl}/api/admin/verify-check`, { method: 'POST' });
      assert.equal(localVerify.status, 200);
      const localBody = (await localVerify.json()) as { ok: boolean; isLocal: boolean };
      assert.equal(localBody.ok, true);
      assert.equal(localBody.isLocal, true);

      const missingRes = await fetch(`${baseUrl}/api/not-exists`);
      assert.equal(missingRes.status, 404);

      //M P2-4：恶意非法 JSON 必须保留 400（不得吞成 500），超大请求必须保留 413。
      const badJsonRes = await fetch(`${baseUrl}/api/admin/verify-check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      });
      assert.equal(badJsonRes.status, 400);

      const oversizedPayload = 'x'.repeat(1_200_000);
      const tooLargeRes = await fetch(`${baseUrl}/api/admin/verify-check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: oversizedPayload }),
      });
      assert.equal(tooLargeRes.status, 413);
    } finally {
      await srv.close();
    }
  });
});
