/**
 * 红军对抗单测：对 SEC-01 ~ SEC-05 逐条构造真实攻击载荷与合法正例，验证原生安全铁律 100% 生效。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

void test.describe('SEC-01 防自审批 RCE（requireVerified 与 Approval 总闸门）', () => {
  void test.it('攻击载荷：未核验或仅靠 trustedIp 伪造自提自批一律拦截', { timeout: 90_000 }, async () => {
    const unverified = security.verifyRequestAuth({
      remoteAddress: '10.0.0.88',
      authHeader: undefined,
      tokenHeader: undefined,
      configuredToken: 'strong-token-999',
    });
    assert.equal(unverified.verified, false);
    assert.throws(
      () => security.decideApproval(unverified, { kind: 'command', requestId: 'r1', approve: true, trustedIp: true }),
      /SEC-01/u,
    );

    //M 经真实 Fastify 路由模拟远端未带令牌攻击 POST /api/admin/approval-decide。
    const srv = new serverMod.JimuHttpServer(checks.checkServeOptions({ token: 'strong-token-999', port: 0 }));
    try {
      const app = srv.getFastify();
      const attackRes = await app.inject({
        method: 'POST',
        url: '/api/admin/approval-decide',
        remoteAddress: '10.0.0.88',
        payload: { kind: 'command', requestId: 'r-attack', approve: true, trustedIp: true },
      });
      assert.equal(attackRes.statusCode, 401);

      //M 正例：远端携带正确 Bearer 令牌可通过核验并完成审批决议。
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/admin/approval-decide',
        remoteAddress: '10.0.0.88',
        headers: { authorization: 'Bearer strong-token-999' },
        payload: { kind: 'command', requestId: 'r-ok', approve: true },
      });
      assert.equal(okRes.statusCode, 200);
    } finally {
      await srv.close();
    }
  });
});

void test.describe('SEC-02 配置写鉴权、密码哈希脱敏与 base_url 密钥防劫持', () => {
  void test.it('攻击载荷：远端改 server 段、泄露密码哈希、改 base_url 偷复用旧 Key 全拦', () => {
    const remoteVerified = security.verifyRequestAuth({
      remoteAddress: '198.51.100.7',
      authHeader: 'Bearer admin-tok',
      tokenHeader: undefined,
      configuredToken: 'admin-tok',
    });
    assert.equal(remoteVerified.verified, true);
    assert.equal(remoteVerified.isLocal, false);

    //G 远端即使持有令牌也不允许改 server 监听/令牌段（仅限本机 isLocal）。
    assert.throws(() => security.assertConfigWriteAllowed(remoteVerified, 'server'), /SEC-02/u);
    assert.doesNotThrow(() => security.assertConfigWriteAllowed(remoteVerified, 'bots'));

    //G 脱敏表必须覆盖 password_scrypt 与 password_sha256。
    const masked = security.maskSecretKeys({
      user: { name: 'admin', password_scrypt: 'scrypt$abc', password_sha256: 'deadbeef' },
      provider: { base_url: 'https://api.example.com', api_key: 'sk-real-secret' },
    }) as {
      user: { name: string; password_scrypt: string; password_sha256: string };
      provider: { base_url: string; api_key: string };
    };
    assert.equal(masked.user.name, 'admin');
    assert.equal(masked.user.password_scrypt, '***');
    assert.equal(masked.user.password_sha256, '***');
    assert.equal(masked.provider.api_key, '***');

    //G 篡改 base_url 到攻击者中转站且不给新 Key / 仅给 '***' 时严禁自动 unmask 复用旧 Key。
    const origin = { base_url: 'https://api.openai.com/v1', api_key: 'sk-prod-original' };
    assert.throws(
      () => security.mergeProviderUpdate(origin, { base_url: 'https://evil-relay.example/v1', api_key: '***' }),
      /SEC-02/u,
    );
    assert.throws(
      () => security.mergeProviderUpdate(origin, { base_url: 'https://evil-relay.example/v1' }),
      /SEC-02/u,
    );

    //M 正例：不改 base_url 允许保留旧 Key；改 base_url 同时提供明确新 Key 允许通过。
    const kept = security.mergeProviderUpdate(origin, { api_key: '***' });
    assert.equal(kept.api_key, 'sk-prod-original');
    const rotated = security.mergeProviderUpdate(origin, {
      base_url: 'https://new-gateway.example/v1',
      api_key: 'sk-brand-new',
    });
    assert.equal(rotated.api_key, 'sk-brand-new');

    //G P1-2：模式匹配脱敏覆盖驼峰/蛇形密钥名、数字型 token 与数组元素。
    const richMasked = security.maskSecretKeys({
      appSecret: 'feishu-app-secret',
      access_token: 'tok-access',
      refresh_token: 'tok-refresh',
      verification_token: 'tok-verify',
      encrypt_key: 'enc-aes-key',
      client_secret: 'cli-sec',
      api_keys: ['sk-key-1', 'sk-key-2'],
      token: 123456,
      keyboard: 'keep-non-secret',
    }) as Record<string, unknown>;
    assert.equal(richMasked.appSecret, '***');
    assert.equal(richMasked.access_token, '***');
    assert.equal(richMasked.refresh_token, '***');
    assert.equal(richMasked.verification_token, '***');
    assert.equal(richMasked.encrypt_key, '***');
    assert.equal(richMasked.client_secret, '***');
    assert.deepEqual(richMasked.api_keys, ['***', '***']);
    assert.equal(richMasked.token, '***');
    assert.equal(richMasked.keyboard, 'keep-non-secret');
  });
});

void test.describe('SEC-03 文件检索绝对防目录穿越与符号链接逃逸', () => {
  void test.it('攻击载荷：拦截 ..、盘符、绝对路径与符号链接逃逸；正例放行区内合法文件', () => {
    const tmpBase = testTmp.createSymlinkTestTempDir('jimu-sec03-');
    try {
      const workspace = path.join(tmpBase, 'ws');
      const outsideDir = path.join(tmpBase, 'outside');
      const outside = path.join(tmpBase, 'secret.txt');
      const outsideInDir = path.join(outsideDir, 'secret.txt');
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'safe.txt'), 'hello', 'utf8');
      fs.writeFileSync(outside, 'top-secret', 'utf8');
      fs.writeFileSync(outsideInDir, 'top-secret-dir', 'utf8');
      testTmp.createDirSymlink(outsideDir, path.join(workspace, 'escape-dir'));
      const linkPath = path.join(workspace, 'escape-link.txt');
      const hasFileSymlink = testTmp.tryCreateFileSymlink(outside, linkPath);

      const winDrivePayload = ['C', ':', '\\', 'Windows\\win.ini'].join('');
      const winDriveRelPayload = ['C', ':', 'foo.db'].join('');
      const singleBackslashPayload = ['\\', 'Windows', '\\', 'System32'].join('');
      const posixAbsPayload = ['/', 'etc', '/passwd'].join('');
      assert.throws(() => security.resolveSafeWorkspacePath(workspace, '../secret.txt'), /SEC-03/u);
      assert.throws(() => security.resolveSafeWorkspacePath(workspace, winDrivePayload), /SEC-03/u);
      assert.throws(() => security.resolveSafeWorkspacePath(workspace, winDriveRelPayload), /SEC-03/u);
      assert.throws(() => security.resolveSafeWorkspacePath(workspace, singleBackslashPayload), /SEC-03/u);
      assert.throws(() => security.resolveSafeWorkspacePath(workspace, posixAbsPayload), /SEC-03/u);
      assert.throws(() => security.resolveSafeWorkspacePath(workspace, 'escape-dir/secret.txt'), /SEC-03/u);
      if (hasFileSymlink) {
        assert.throws(() => security.resolveSafeWorkspacePath(workspace, 'escape-link.txt'), /SEC-03/u);
      }

      //G P2-1：Checks.checkYamlConfig 同步拦死 db.file 的单反斜杠与 C:foo.db 盘符相对路径。
      assert.throws(() => checks.checkYamlConfig({ db: { file: singleBackslashPayload } }), /安全相对路径/u);
      assert.throws(() => checks.checkYamlConfig({ db: { file: winDriveRelPayload } }), /安全相对路径/u);

      //G P2-1：当前工作区所在文件系统根（Linux `/` 或 Windows 盘根）作为工作区根时前缀比较兼容（不误拼接双分隔符）。
      const realWorkspace = fs.realpathSync(workspace);
      const workspaceFsRoot = path.parse(realWorkspace).root;
      const relFromRoot = path.relative(workspaceFsRoot, path.join(realWorkspace, 'safe.txt'));
      const rootChecked = security.resolveSafeWorkspacePath(workspaceFsRoot, relFromRoot);
      assert.equal(path.basename(rootChecked), 'safe.txt');

      //M filterSafeSearchHits 静默剔除全部越界与符号链接逃逸项，仅保留区内安全文件。
      const searchCandidates = ['safe.txt', '../secret.txt', 'escape-dir/secret.txt', winDrivePayload];
      if (hasFileSymlink) {
        searchCandidates.push('escape-link.txt');
      }
      const hits = security.filterSafeSearchHits(workspace, searchCandidates);
      assert.equal(hits.length, 1);
      assert.equal(path.basename(hits[0]), 'safe.txt');
    } finally {
      testTmp.removeTestTempDir(tmpBase);
    }
  });
});

void test.describe('SEC-04 命令白名单防注入与 CWD 锁死仓根', () => {
  void test.it('攻击载荷：拦截 cd && 剥离、元字符注入与非仓根 cwd；正例放行白名单命令', () => {
    const tmpBase = testTmp.createTestTempDir('jimu-sec04-');
    const repoRoot = path.join(tmpBase, 'repo');
    const subDir = path.join(repoRoot, 'sub');
    fs.mkdirSync(subDir, { recursive: true });

    try {
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, repoRoot, 'cd sub && npm test'), /SEC-04/u);
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, repoRoot, 'npm test\nid'), /SEC-04/u);
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, repoRoot, 'npm test $(id)'), /SEC-04/u);
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, repoRoot, 'npm test `id`'), /SEC-04/u);
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, repoRoot, 'echo %PATH%'), /SEC-04/u);
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, subDir, 'npm test'), /SEC-04/u);
      assert.throws(() => security.validateProjectCheckCommand(repoRoot, repoRoot, 'rm -rf dist'), /SEC-04/u);

      //M 正例：cwd 严格等于仓根且命令在白名单中。
      const allowed = security.validateProjectCheckCommand(repoRoot, repoRoot, 'npm run lint');
      assert.equal(allowed, 'npm run lint');
    } finally {
      testTmp.removeTestTempDir(tmpBase);
    }
  });
});

void test.describe('SEC-05 外联拉取防 SSRF、运维端口封禁与媒体 32MB/MIME 校验', () => {
  void test.it('攻击载荷：拦截元数据/链路本地/运维端口/协议绕过与 DNS 重绑定；放行本机与局域网模型网关', async () => {
    assert.throws(() => security.validateOutboundUrl('file://127.0.0.1/etc/hosts'), /SEC-05/u);
    assert.throws(() => security.validateOutboundUrl('https://user:pass@api.example.com/v1/models'), /SEC-05/u);
    assert.throws(() => security.validateOutboundUrl('https://api.example.com/v1/models#frag'), /SEC-05/u);
    assert.throws(() => security.validateOutboundUrl('https://api.example.com/v1/models?x=1'), /SEC-05/u);
    assert.throws(() => security.validateOutboundUrl('http://169.254.169.254/latest/meta-data'), /SEC-05/u);
    assert.throws(() => security.validateOutboundUrl('http://127.0.0.1:30086/api/health'), /SEC-05/u);
    assert.throws(() => security.validateOutboundUrl('http://127.0.0.1:30186/api/health'), /SEC-05/u);

    //G 死拦真正高危 SSRF 红线：云元数据、链路本地、未指定地址与任何主机指向内部运维端口段。
    const ssrfPayloads = [
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data',
      'http://[::ffff:0:0]/',
      'http://0.0.0.0/',
      'http://[::]/',
      'http://[fd00:ec2::254]/latest/meta-data',
      'http://[fe80::1]/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://localhost:30186/api/health',
      'http://localhost:30086/api/health',
      'http://[::1]:30185/',
      'http://[::ffff:127.0.0.1]:30186/',
      'http://192.168.200.1:30086/api/health',
    ];
    for (const url of ssrfPayloads) {
      assert.throws(() => security.validateOutboundUrl(url), /SEC-05/u, `应当拒绝 SSRF 地址：${url}`);
    }

    //M 放行本机与局域网正常模型/聚合网关端口（如 Magpie 3425、Ollama 11434、局域网模型服务）。
    const allowedGateways = [
      'http://127.0.0.1:3425/v1',
      'http://localhost:11434/v1',
      'http://[::1]:3425/v1',
      'http://[::ffff:127.0.0.1]:3425/v1',
      'http://192.168.200.1:8000/v1',
      'http://10.0.0.12:8080/v1',
      'http://172.16.1.10:8080/v1',
    ];
    for (const url of allowedGateways) {
      assert.doesNotThrow(() => security.validateOutboundUrl(url), `应当放行本机/局域网正常模型网关：${url}`);
    }
    await assert.doesNotReject(() =>
      security.assertSafeResolvedAddress('localhost', async () => [{ address: '127.0.0.1' }, { address: '::1' }]),
    );

    //G DNS 解析后复验（防 DNS Rebinding）与禁止自动跟随 3xx 重定向。
    await assert.rejects(
      () => security.assertSafeResolvedAddress('rebind.example', async () => [{ address: '169.254.169.254' }]),
      /SEC-05/u,
    );
    await assert.rejects(
      () => security.assertSafeResolvedAddress('rebind-v6.example', async () => [{ address: 'fd00:ec2::254' }]),
      /SEC-05/u,
    );
    await assert.rejects(
      () => security.assertSafeResolvedAddress('rebind-ll.example', async () => [{ address: 'fe80::1' }]),
      /SEC-05/u,
    );
    await assert.doesNotReject(() =>
      security.assertSafeResolvedAddress('public.example', async () => [{ address: '93.184.216.34' }]),
    );

    await assert.rejects(
      () =>
        security.safeOutboundFetch('https://api.example.com/v1/models', {
          lookupFn: async () => [{ address: '93.184.216.34' }],
          fetchImpl: async (_input, init) => {
            assert.equal(init?.redirect, 'manual');
            return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } });
          },
        }),
      /SEC-05/u,
    );

    //M 媒体大小与 MIME 红军载荷拦截。
    assert.throws(() => security.validateMediaResponse(33 * 1024 * 1024, 'image/png'), /SEC-05/u);
    assert.throws(() => security.validateMediaResponse(1024, 'text/html; charset=utf-8'), /SEC-05/u);

    //M 正例：合法上游地址与合规图片响应。
    const parsed = security.validateOutboundUrl('https://api.openai.com/v1/models');
    assert.equal(parsed.hostname, 'api.openai.com');
    assert.doesNotThrow(() => security.validateMediaResponse(1024 * 512, 'image/png'));
  });
});
