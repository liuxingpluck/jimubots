/**
 * JimuBots v0.8.029 Track 2 专项集成与红军对抗单测：
 * 1. Bun 回环直连工具（fetchLoopbackDirect proxy: false）与供应商独立代理（NetProxy + Checks + ModelPi + SEC-02 + 多模态图像）；
 * 2. 回环 CSRF Origin / Host / Sec-Fetch-Site 守卫（Opus 5.5 P0 R1 + DNS Rebinding 防护）；
 * 3. programs 双模外部插件模型（managed + external_probe 收编 FRPC 与 AOBB :30098、409 控制边界、R4 鉴权收紧与 R7 state 兼容）。
 */
import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import type { ProgramSnapshot } from '../src/plugins/programs/index.ts';
import * as checks from '../src/utils/Checks.ts';
import * as netProxy from '../src/utils/NetProxy.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 启动一个本地回环 HTTP 代理桩，记录经代理送达的请求（含普通 HTTP 与 HTTPS CONNECT 隧道）并响应固定文本。 */
async function startFakeHttpProxy(): Promise<{
  readonly port: number;
  readonly url: string;
  readonly requests: Array<{ readonly method: string; readonly url: string }>;
  readonly connects: string[];
  close(): Promise<void>;
}> {
  const requests: Array<{ readonly method: string; readonly url: string }> = [];
  const connects: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? 'GET', url: req.url ?? '' });
    if ((req.url ?? '').includes('/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl_proxy_test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-proxy-test',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'via-fake-proxy-ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('via-proxy');
  });
  server.on('connect', (req, socket) => {
    connects.push(req.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('假代理未能绑定回环端口');
  }

  return {
    port: addr.port,
    url: `http://127.0.0.1:${String(addr.port)}`,
    requests,
    connects,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** 异步运行子进程并收集退出码、标准输出与标准错误（避免阻塞父进程事件循环）。 */
async function runChildScriptAsync(
  script: string,
  envOverrides: Record<string, string>,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ['-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

/** 分配一个立即可用且确认无人监听的死端口（避开 JimuBots 运维保留端口段 30085~30089 / 30185~30189）。 */
async function allocateUnusedPort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (addr === null || typeof addr === 'string') {
          srv.close(() => reject(new Error('无法分配临时端口')));
          return;
        }
        const boundPort = addr.port;
        srv.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve(boundPort);
        });
      });
    });
    const inLegacyOpsRange = port >= 30085 && port <= 30089;
    const inJimuOpsRange = port >= 30185 && port <= 30189;
    if (!inLegacyOpsRange && !inJimuOpsRange) return port;
  }
  throw new Error('未能分配到非运维保留空闲端口');
}

void test.describe('能力 1：NetProxy、Bun 回环直连、SEC-02 防劫持与 ModelPi 独立代理/多模态', () => {
  void test.it('NetProxy 三态解析、非法代理拦截（含运维自环端口）、经代理公网 HTTPS 约束', () => {
    //M T-PX-01 / T-PX-02：三态策略（inherit / direct / url）解析与 fetch 分发。
    const pDefault = netProxy.resolveProviderProxyPolicy({ rawProxy: undefined, providerId: 'p1' });
    assert.deepEqual(pDefault, { mode: 'inherit', url: '' });
    assert.equal(netProxy.createProviderFetch({ policy: pDefault }), undefined);

    const pEmpty = netProxy.resolveProviderProxyPolicy({ rawProxy: '   ' });
    assert.deepEqual(pEmpty, { mode: 'inherit', url: '' });

    const pInherit = netProxy.resolveProviderProxyPolicy({ rawProxy: 'inherit' });
    assert.deepEqual(pInherit, { mode: 'inherit', url: '' });

    const pDirect = netProxy.resolveProviderProxyPolicy({ rawProxy: 'direct' });
    assert.deepEqual(pDirect, { mode: 'direct', url: '' });
    assert.equal(typeof netProxy.createProviderFetch({ policy: pDirect }), 'function');

    const pClash = netProxy.resolveProviderProxyPolicy({ rawProxy: 'http://127.0.0.1:7892/' });
    assert.deepEqual(pClash, { mode: 'url', url: 'http://127.0.0.1:7892' });
    const pV6 = netProxy.resolveProviderProxyPolicy({ rawProxy: 'http://[::1]:7892' });
    assert.deepEqual(pV6, { mode: 'url', url: 'http://[::1]:7892' });

    //G T-PX-03 / RT-PX-03 / RT-PX-04：拦截非法协议、账密、路径/?/#、无端口、非回环与运维自环端口。
    const badProxies = [
      'socks5://127.0.0.1:7892',
      'pac+http://127.0.0.1:7892/proxy.pac',
      'http://127.0.0.1',
      'http://127.0.0.1:7892/api',
      'http://127.0.0.1:7892?x=1',
      'http://127.0.0.1:7892#frag',
      'http://user:pass@127.0.0.1:7892',
      'http://192.168.1.5:7890',
      'http://169.254.169.254:80',
      'http://[fd00:ec2::254]:80',
      'http://0.0.0.0:7892',
      'http://127.0.0.1:30186',
      'http://127.0.0.1:30185',
      'http://localhost:30089',
    ];
    for (const badProxy of badProxies) {
      assert.throws(() => netProxy.validateProxyUrl(badProxy), /SEC-05/u, `应拒绝非法代理：${badProxy}`);
    }
    assert.throws(
      () => netProxy.resolveProviderProxyPolicy({ rawProxy: 7892, providerId: 'num' }),
      /必须为字符串/u,
    );

    //G RT-PX-06 / RT-PX-07：经代理出站仅限公网 https:，严禁 http: 与回环/内网跳板。
    assert.equal(netProxy.assertProxiedTargetAllowed('https://api.openai.com/v1').hostname, 'api.openai.com');
    const badProxiedTargets = [
      'http://api.openai.com/v1',
      'https://127.0.0.1/v1',
      'https://localhost/v1',
      'http://10.0.0.8/v1',
      'https://10.0.0.8/v1',
      'https://192.168.1.20/v1',
      'https://172.16.0.5/v1',
      'https://gateway.local/v1',
      'https://metadata.internal/v1',
      'https://169.254.169.254/latest',
    ];
    for (const target of badProxiedTargets) {
      assert.throws(
        () => netProxy.assertProxiedTargetAllowed(target),
        /SEC-05/u,
        `经代理目标应拒绝：${target}`,
      );
    }
  });

  void test.it(
    'T-PX-04/05/07：子进程设 HTTP_PROXY 时默认劫持回环、fetchLoopbackDirect/direct 直连、url 走代理且死端口不回落',
    { timeout: 30_000 },
    async () => {
      const fakeProxy = await startFakeHttpProxy();
      const targetHits: string[] = [];
      const targetServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          targetHits.push(new URL(req.url).pathname);
          return new Response('direct');
        },
      });

      try {
        const targetUrl = `http://127.0.0.1:${String(targetServer.port)}/ping`;

        //M 1. 在隔离 Bun 子进程中注入 HTTP_PROXY，验证默认 fetch 会被劫持而 fetchLoopbackDirect/direct 直连成功。
        const probeScript = [
          'import * as netProxy from "./src/utils/NetProxy.ts";',
          `const target = ${JSON.stringify(targetUrl)};`,
          `const proxyUrl = ${JSON.stringify(fakeProxy.url)};`,
          'const rDefault = await (await fetch(target)).text();',
          'const rLoopback = await (await netProxy.fetchLoopbackDirect(target)).text();',
          'const directFetch = netProxy.createProviderFetch({ policy: { mode: "direct", url: "" } });',
          'const rDirect = await (await directFetch(target)).text();',
          'const proxiedFetch = netProxy.createProviderFetch({ policy: { mode: "url", url: proxyUrl } });',
          'const rProxied = await (await proxiedFetch(target)).text();',
          'console.log(JSON.stringify({ rDefault, rLoopback, rDirect, rProxied }));',
        ].join(' ');

        const childRes = await runChildScriptAsync(probeScript, {
          HTTP_PROXY: fakeProxy.url,
          HTTPS_PROXY: fakeProxy.url,
          ALL_PROXY: '',
          NO_PROXY: '',
        });
        assert.equal(childRes.code, 0, `子进程退出异常：${childRes.stderr}`);
        const parsedOut = JSON.parse(childRes.stdout.trim()) as {
          rDefault: string;
          rLoopback: string;
          rDirect: string;
          rProxied: string;
        };
        assert.equal(parsedOut.rDefault, 'via-proxy');
        assert.equal(parsedOut.rLoopback, 'direct');
        assert.equal(parsedOut.rDirect, 'direct');
        assert.equal(parsedOut.rProxied, 'via-proxy');
        assert.equal(targetHits.length, 2);
        assert.equal(fakeProxy.requests.length, 2);

        //M 2. T-PX-05：显式代理指向死端口时必须失败，绝不静默回落直连。
        const deadPort = await allocateUnusedPort();
        const deadFetch = netProxy.createProviderFetch({
          policy: { mode: 'url', url: `http://127.0.0.1:${String(deadPort)}` },
        });
        assert.notEqual(deadFetch, undefined);
        const hitsBeforeDead = targetHits.length;
        await assert.rejects(() => deadFetch!(targetUrl));
        assert.equal(targetHits.length, hitsBeforeDead);
      } finally {
        await targetServer.stop(true);
        await fakeProxy.close();
      }
    },
  );

  void test.it('SEC-02 改 proxy 防劫持与 R5 敏感键脱敏（password/passwd/passphrase）', () => {
    //G R5：覆盖蛇形与驼峰密码/口令敏感后缀，不误伤普通字段。
    const masked = security.maskSecretKeys({
      admin_password: 'p1',
      proxy_password: 'p2',
      frpc_passwd: 'p3',
      tls_passphrase: 'p4',
      proxyPassword: 'p5',
      adminPasswd: 'p6',
      sshPassphrase: 'p7',
      keyboard: 'ok',
    }) as Record<string, unknown>;
    assert.equal(masked.admin_password, '***');
    assert.equal(masked.proxy_password, '***');
    assert.equal(masked.frpc_passwd, '***');
    assert.equal(masked.tls_passphrase, '***');
    assert.equal(masked.proxyPassword, '***');
    assert.equal(masked.adminPasswd, '***');
    assert.equal(masked.sshPassphrase, '***');
    assert.equal(masked.keyboard, 'ok');

    //G RT-PX-01：新增或修改代理 URL 时保留 '***' / 空密钥必遭 SEC-02 400 拦截。
    const baseRec: security.ProviderSecretRecord = {
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-secret-orig',
      proxy: 'direct',
    };
    assert.throws(
      () => security.mergeProviderUpdate(baseRec, { proxy: 'http://127.0.0.1:7892', api_key: '***' }),
      /SEC-02/u,
    );
    assert.throws(
      () => security.mergeProviderUpdate(baseRec, { proxy: 'http://127.0.0.1:7892' }),
      /SEC-02/u,
    );

    const proxiedRec: security.ProviderSecretRecord = {
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-secret-orig',
      proxy: 'http://127.0.0.1:7892',
    };
    assert.throws(
      () => security.mergeProviderUpdate(proxiedRec, { proxy: 'http://127.0.0.1:7893', api_key: '***' }),
      /SEC-02/u,
    );

    //M 改代理同时显式重提交新 api_key 允许通过；同代理微调尾斜杠与降险改为 direct/inherit 允许保留旧密钥。
    const rotated = security.mergeProviderUpdate(proxiedRec, {
      proxy: 'http://127.0.0.1:7893',
      api_key: 'sk-secret-new',
    });
    assert.equal(rotated.api_key, 'sk-secret-new');
    assert.equal(rotated.proxy, 'http://127.0.0.1:7893');

    const sameNormalized = security.mergeProviderUpdate(proxiedRec, {
      proxy: 'http://127.0.0.1:7892/',
      api_key: '***',
    });
    assert.equal(sameNormalized.api_key, 'sk-secret-orig');

    const downgradedDirect = security.mergeProviderUpdate(proxiedRec, { proxy: 'direct', api_key: '***' });
    assert.equal(downgradedDirect.api_key, 'sk-secret-orig');
    assert.equal(downgradedDirect.proxy, 'direct');

    const downgradedInherit = security.mergeProviderUpdate(proxiedRec, { proxy: 'inherit', api_key: '***' });
    assert.equal(downgradedInherit.api_key, 'sk-secret-orig');
    assert.equal(downgradedInherit.proxy, 'inherit');
  });

  void test.it(
    'ModelPi 按供应商注入请求级 fetch、codex 强制 SSE、Google 隔离 failed 与多模态图像输入',
    { timeout: 30_000 },
    async () => {
      const fakeProxy = await startFakeHttpProxy();
      const tmpDir = testTmp.createTestTempDir('jimu-v0829-modelpi-');

      const makeYaml = (proxyOverride: string): string =>
        [
          'server:',
          '  host: 127.0.0.1',
          '  port: 0',
          'providers:',
          '  p_inherit:',
          '    api: openai-completions',
          '    base_url: https://api.example.com/v1',
          '    api_key: sk-inh',
          '    models: [m1]',
          '  p_direct:',
          '    api: openai-completions',
          '    base_url: https://api.example.com/v1',
          '    api_key: sk-dir',
          '    proxy: direct',
          '    models: [m1]',
          '  p_proxy:',
          '    api: openai-completions',
          '    base_url: https://api.example.com/v1',
          '    api_key: sk-px',
          `    proxy: ${proxyOverride}`,
          '    models: [m1]',
          '  p_codex:',
          '    api: openai-codex-responses',
          '    base_url: https://chatgpt.com/backend-api',
          '    api_key: sk-cdx',
          '    proxy: direct',
          '    models: [gpt-5-codex]',
          '  p_google_bad:',
          '    api: google-generative-ai',
          '    base_url: https://generativelanguage.googleapis.com',
          '    api_key: sk-goog',
          '    proxy: direct',
          '    models: [gemini-2.5-flash]',
          '  p_http_proxy_bad:',
          '    api: openai-completions',
          '    base_url: http://api.example.com/v1',
          '    api_key: sk-plain',
          `    proxy: ${fakeProxy.url}`,
          '    models: [m1]',
          'bots:',
          '  - id: bot-inh',
          '    name: 继承测试',
          '    model: p_inherit/m1',
          '  - id: bot-dir',
          '    name: 直连测试',
          '    model: p_direct/m1',
          '  - id: bot-px',
          '    name: 代理测试',
          '    model: p_proxy/m1',
          '  - id: bot-cdx',
          '    name: Codex测试',
          '    model: p_codex/gpt-5-codex',
          'plugins:',
          '  - db',
          '  - workspaces',
          '  - model-pi',
          '  - bots',
        ].join('\n');

      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: makeYaml(fakeProxy.url),
          startHttp: false,
        });

        try {
          //M 1. 验证单家失败隔离：Google 非 inherit 与明文 http + proxy 落 failed，其余 4 家 ok。
          const statuses = jimu.ctx.modelPi.getProviderStatus();
          const byId = new Map(statuses.map((item) => [item.id, item]));
          assert.equal(byId.get('p_inherit')?.state, 'ok');
          assert.equal(byId.get('p_direct')?.state, 'ok');
          assert.equal(byId.get('p_proxy')?.state, 'ok');
          assert.equal(byId.get('p_codex')?.state, 'ok');
          assert.equal(byId.get('p_google_bad')?.state, 'failed');
          assert.match(byId.get('p_google_bad')?.error ?? '', /不支持按供应商代理/u);
          assert.equal(byId.get('p_http_proxy_bad')?.state, 'failed');
          assert.match(byId.get('p_http_proxy_bad')?.error ?? '', /https:/u);

          //M 2. 验证快照包含脱敏 api_key 与 proxy 字段，且模型声明支持 text + image。
          const snapshot = jimu.ctx.modelPi.getProvidersSnapshot();
          const pxSnap = snapshot.find((item) => item.id === 'p_proxy');
          assert.equal(pxSnap?.api_key, '***');
          assert.equal(pxSnap?.proxy, fakeProxy.url);
          const regModel = jimu.ctx.modelPi.models.getModel('p_proxy', 'm1');
          assert.deepEqual(regModel?.input, ['text', 'image']);

          //M 3. 拦截离线 transport 核验 fetch、transport:'sse' 与多模态安全图片 Block。
          const seenCalls: Array<{
            providerId: string;
            hasFetch: boolean;
            transport: string | undefined;
            userContent: unknown;
          }> = [];
          jimu.ctx.modelPi.setTransport((input) => {
            const lastUser = [...input.context.messages].reverse().find((m) => m.role === 'user');
            seenCalls.push({
              providerId: input.providerId,
              hasFetch: typeof input.fetch === 'function',
              transport: input.transport,
              userContent: lastUser?.content,
            });
            return piAi.fauxAssistantMessage('transport-ok');
          });

          await jimu.ctx.bots.receiveMessage({ bot: 'bot-inh', text: 'inh' });
          await jimu.ctx.bots.receiveMessage({ bot: 'bot-dir', text: 'dir' });
          await jimu.ctx.bots.receiveMessage({ bot: 'bot-cdx', text: 'cdx' });

          const validPngDataUrl =
            'data:image/png;base64,'
            + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
          await jimu.ctx.bots.receiveMessage({
            bot: 'bot-px',
            text: '看图识物',
            attachments: [
              {
                id: 'img1',
                name: 'dot.png',
                mimeType: 'image/png',
                size: 68,
                kind: 'image',
                dataUrl: validPngDataUrl,
              },
            ],
          });

          assert.equal(seenCalls[0].providerId, 'p_inherit');
          assert.equal(seenCalls[0].hasFetch, false);
          assert.equal(seenCalls[1].providerId, 'p_direct');
          assert.equal(seenCalls[1].hasFetch, true);
          assert.equal(seenCalls[2].providerId, 'p_codex');
          assert.equal(seenCalls[2].hasFetch, true);
          assert.equal(seenCalls[2].transport, 'sse');
          assert.equal(seenCalls[3].providerId, 'p_proxy');
          assert.equal(seenCalls[3].hasFetch, true);
          assert.equal(Array.isArray(seenCalls[3].userContent), true);
          const contentBlocks = seenCalls[3].userContent as Array<{ type: string; mimeType?: string; data?: string }>;
          assert.equal(contentBlocks.some((b) => b.type === 'text'), true);
          const imgBlock = contentBlocks.find((b) => b.type === 'image');
          assert.equal(imgBlock?.mimeType, 'image/png');
          assert.equal(imgBlock?.data?.startsWith('iVBOR'), true);

          //M 4. 清除离线 transport，验证真实 pi-ai 请求确实通过假代理发出 CONNECT 隧道且直接 HTTP 桩亦可通过假代理 200 返回（T-PX-04）。
          jimu.ctx.modelPi.setTransport(undefined);
          const proxiedTurn = await jimu.ctx.bots.receiveMessage({ bot: 'bot-px', text: 'real proxy call' });
          assert.equal(proxiedTurn.status, 'failed');
          assert.equal(fakeProxy.connects.includes('api.example.com:443'), true);

          const directFetchViaProxy = netProxy.createProviderFetch({
            policy: { mode: 'url', url: fakeProxy.url },
          });
          assert.notEqual(directFetchViaProxy, undefined);
          const httpProxyRes = await directFetchViaProxy!('http://api.example.com/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'm1', messages: [] }),
          });
          assert.equal(httpProxyRes.status, 200);
          assert.equal(fakeProxy.requests.some((r) => r.url === 'http://api.example.com/v1/chat/completions'), true);

          //M 5. 验证 updateProvider 执行 SEC-02 防劫持校验（改 proxy 必须重交 api_key）。
          assert.throws(
            () =>
              jimu.ctx.modelPi.updateProvider('p_direct', {
                proxy: fakeProxy.url,
                api_key: '***',
              }),
            /SEC-02/u,
          );
          const updatedPx = jimu.ctx.modelPi.updateProvider('p_direct', {
            proxy: fakeProxy.url,
            api_key: 'sk-rotated',
          });
          assert.equal(updatedPx.api_key, '***');
          assert.equal(updatedPx.proxy, fakeProxy.url);

          //M 6. 验证 config/reloaded 修改 proxy 后新请求立即切换到新 fetch（T-PX-09）。
          const secondProxy = await startFakeHttpProxy();
          try {
            const reloadedCfg = checks.checkYamlConfig({
              server: { host: '127.0.0.1', port: 0 },
              providers: {
                p_proxy: {
                  api: 'openai-completions',
                  base_url: 'https://api.example.com/v1',
                  api_key: 'sk-px-2',
                  proxy: secondProxy.url,
                  models: ['m1'],
                },
              },
              bots: [{ id: 'bot-px', name: '代理测试', model: 'p_proxy/m1' }],
              plugins: ['db', 'workspaces', 'model-pi', 'bots'],
            });
            jimu.ctx.resources.applyConfig(reloadedCfg);
            await jimu.ctx.bots.receiveMessage({ bot: 'bot-px', text: 'reload proxy' });
            assert.equal(secondProxy.connects.includes('api.example.com:443'), true);
          } finally {
            await secondProxy.close();
          }
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
        await fakeProxy.close();
      }
    },
  );
});

void test.describe('能力 2：回环 CSRF Origin / Host / Sec-Fetch-Site 守卫（Opus 5.5 P0 R1）', () => {
  void test.it('拦截外域/跨端口 Origin 与 DNS Rebinding Host，放行本机 CLI 与同源/Tauri 请求', async () => {
    const bossToken = 'csrf-boss-token-999';
    const srv = new serverMod.JimuHttpServer(
      checks.checkServeOptions({ host: '127.0.0.1', port: 0, token: bossToken }),
    );
    let shutdownCount = 0;
    srv.setShutdownHandler(() => {
      shutdownCount += 1;
    });
    const bound = await srv.start();
    const baseUrl = `http://127.0.0.1:${String(bound.port)}`;

    try {
      //G 1. RT-CS-01：外域网页 Origin / 跨端口回环（如 :30098） / null Origin 发起写请求全部 403 SEC-01。
      const evilOrigins = [
        'https://evil.example',
        'http://evil.example:8080',
        'http://127.0.0.1:30098',
        'http://localhost:30185',
        'null',
        'file://',
      ];
      for (const evilOrigin of evilOrigins) {
        const res = await fetch(`${baseUrl}/api/admin/shutdown`, {
          method: 'POST',
          headers: { origin: evilOrigin },
        });
        assert.equal(res.status, 403, `Origin=${evilOrigin} 必须返回 403`);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'SEC-01');
      }
      assert.equal(shutdownCount, 0);

      //G 2. RT-CS-03：Sec-Fetch-Site 为 cross-site 或 same-site 的回环写请求被拦 403。
      for (const badSite of ['cross-site', 'same-site']) {
        const siteRes = await fetch(`${baseUrl}/api/admin/shutdown`, {
          method: 'POST',
          headers: { 'sec-fetch-site': badSite },
        });
        assert.equal(siteRes.status, 403);
      }
      assert.equal(shutdownCount, 0);

      //G 3. RT-CS-02：Host 为外域 DNS Rebinding 或错误端口一律 403 SEC-01。
      const fastify = srv.getFastify();
      const rebindGet = await fastify.inject({
        method: 'GET',
        url: '/api/meta/rules',
        remoteAddress: '127.0.0.1',
        headers: { host: `evil.example:${String(bound.port)}` },
      });
      assert.equal(rebindGet.statusCode, 403);
      assert.equal(rebindGet.json<{ code: string }>().code, 'SEC-01');

      const wrongPortGet = await fastify.inject({
        method: 'GET',
        url: '/api/meta/rules',
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:9999' },
      });
      assert.equal(wrongPortGet.statusCode, 403);

      //G 4. 带外域 Origin 的跨源 GET 也拦截 403；但普通浏览器顶层导航（无 Origin + Sec-Fetch-Site: cross-site）放行 200。
      const corsGet = await fetch(`${baseUrl}/api/meta/rules`, {
        headers: { origin: 'https://evil.example' },
      });
      assert.equal(corsGet.status, 403);

      const topNavGet = await fetch(`${baseUrl}/api/meta/rules`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(topNavGet.status, 200);

      //M 5. RT-CS-04：无 Origin 本机 CLI/curl、同源回环 Origin 与 Tauri 壳 Origin 放行 200。
      const noOriginRes = await fetch(`${baseUrl}/api/admin/shutdown`, {
        method: 'POST',
      });
      assert.equal(noOriginRes.status, 200);

      const allowedOrigins = [
        `http://127.0.0.1:${String(bound.port)}`,
        `http://localhost:${String(bound.port)}`,
        `http://[::1]:${String(bound.port)}`,
        'tauri://localhost',
        'https://tauri.localhost',
      ];
      for (const okOrigin of allowedOrigins) {
        const okRes = await fetch(`${baseUrl}/api/admin/shutdown`, {
          method: 'POST',
          headers: { origin: okOrigin, 'sec-fetch-site': 'same-origin' },
        });
        assert.equal(okRes.status, 200, `合法 Origin=${okOrigin} 应放行 200`);
      }

      //M 6. 远端带显式 Bearer bossToken 不受环境回环 CSRF 限制（鉴权凭据非环境信任）。
      const remoteRes = await fastify.inject({
        method: 'POST',
        url: '/api/admin/shutdown',
        remoteAddress: '198.51.100.77',
        headers: {
          authorization: `Bearer ${bossToken}`,
          host: 'bot.remote.example:30186',
          origin: 'https://dashboard.remote.example',
        },
      });
      assert.equal(remoteRes.statusCode, 200);
    } finally {
      await srv.close();
    }
  });
});

void test.describe('能力 3：programs 双模（managed + external_probe、AOBB :30098 与 FRPC）及 R4/R7 修复', () => {
  void test.it('Checks 校验 external_probe、元数据、SEC-04 解释器黑名单与 SEC-05 探活目标约束', () => {
    //M T-PG-01：省略 mode 向后兼容为 managed。
    const managedParsed = checks.checkProgramsConfig([
      {
        name: 'frpc',
        title: 'FRPC 隧道',
        command: ['bun', '-v'],
        category: 'network',
        icon: 'link',
        note: '内网穿透',
        probe: { type: 'tcp', host: '127.0.0.1', port: 7400 },
        url: 'http://127.0.0.1:7400/',
      },
      {
        name: 'aobb-console',
        title: 'AOBB 控制台',
        mode: 'external_probe',
        category: 'console',
        icon: 'terminal',
        note: '独立控制台 :30098',
        probe: {
          type: 'http',
          url: 'http://127.0.0.1:30098/',
          expect: [200, 204, 301, 302, 401],
          interval_ms: 10000,
          timeout_ms: 2000,
        },
        url: 'http://127.0.0.1:30098/',
      },
      {
        name: 'aobb-url-derived',
        mode: 'external_probe',
        url: 'http://127.0.0.1:30098/console',
      },
    ]);

    assert.equal(managedParsed[0].mode, 'managed');
    assert.equal(managedParsed[0].autoStart, true);
    assert.equal(managedParsed[0].killOnExit, true);
    assert.equal(managedParsed[0].category, 'network');
    assert.equal(managedParsed[0].icon, 'link');
    assert.equal(managedParsed[0].note, '内网穿透');
    assert.equal(managedParsed[0].probe?.type, 'tcp');
    assert.equal(managedParsed[0].probe?.port, 7400);

    assert.equal(managedParsed[1].mode, 'external_probe');
    assert.equal(managedParsed[1].autoStart, false);
    assert.equal(managedParsed[1].killOnExit, false);
    assert.equal(managedParsed[1].command.length, 0);
    assert.equal(managedParsed[1].probe?.type, 'http');
    assert.deepEqual(managedParsed[1].probe?.expectStatus, [200, 204, 301, 302, 401]);
    assert.equal(managedParsed[1].category, 'console');
    assert.equal(managedParsed[1].icon, 'terminal');
    assert.equal(managedParsed[1].note, '独立控制台 :30098');

    assert.equal(managedParsed[2].mode, 'external_probe');
    assert.equal(managedParsed[2].probe?.type, 'http');
    assert.equal(managedParsed[2].probe?.url, 'http://127.0.0.1:30098/console');

    //G T-PG-02：external_probe 禁带 command/cwd/auto_start:true/kill_on_exit:true 或缺失探活目标。
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'bad-ext-cmd', mode: 'external_probe', command: ['bun', '-v'] }]),
      /禁止配置/u,
    );
    assert.throws(
      () =>
        checks.checkProgramsConfig([
          { name: 'bad-ext-cwd', mode: 'external_probe', cwd: 'apps', url: 'http://127.0.0.1:30098/' },
        ]),
      /禁止配置/u,
    );
    assert.throws(
      () =>
        checks.checkProgramsConfig([
          { name: 'bad-ext-auto', mode: 'external_probe', auto_start: true, url: 'http://127.0.0.1:30098/' },
        ]),
      /禁止为 true/u,
    );
    assert.throws(
      () =>
        checks.checkProgramsConfig([
          { name: 'bad-ext-kill', mode: 'external_probe', kill_on_exit: true, url: 'http://127.0.0.1:30098/' },
        ]),
      /禁止为 true/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'bad-ext-noprobe', mode: 'external_probe' }]),
      /必须配置/u,
    );

    //G RT-PG-05：SEC-04 拦截 Shell 解释器内联脚本、反引号与 $(。
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'ps-evil', command: ['powershell', '-Command', 'whoami'] }]),
      /Shell 解释器/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'cmd-evil', command: ['cmd', '/c', 'dir'] }]),
      /Shell 解释器/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'tick-evil', command: ['bun', '-e', '`whoami`'] }]),
      /反引号/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'sub-evil', command: ['bun', '-e', '$(whoami)'] }]),
      /\$\(/u,
    );

    //G RT-PG-02：SEC-05 拦截探活指向运维端口段、元数据 IP 及非回环主机。
    const badProbeConfigs = [
      { name: 'p-30186', mode: 'external_probe', probe: { type: 'http', url: 'http://127.0.0.1:30186/api/health' } },
      { name: 'p-30185', mode: 'external_probe', probe: { type: 'http', url: 'http://127.0.0.1:30185/' } },
      { name: 'p-30089', mode: 'external_probe', probe: { type: 'tcp', host: '127.0.0.1', port: 30089 } },
      { name: 'p-imds', mode: 'external_probe', probe: { type: 'http', url: 'http://169.254.169.254:80/latest' } },
      { name: 'p-v6imds', mode: 'external_probe', probe: { type: 'http', url: 'http://[::ffff:a9fe:a9fe]:80/' } },
      { name: 'p-lan', mode: 'external_probe', probe: { type: 'http', url: 'http://192.168.1.10:8080/' } },
    ];
    for (const badCfg of badProbeConfigs) {
      assert.throws(() => checks.checkProgramsConfig([badCfg]), /SEC-05/u);
    }
  });

  void test.it(
    'external_probe 真实探活（302 不跳转、不泄露响应体、TCP 滞回、409 控制边界、disposeAll 跳过与 R4 权限收紧）',
    { timeout: 35_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0829-prog-dual-');
      const fakeProxy = await startFakeHttpProxy();

      //M 模拟外部控制台（类似 AOBB :30098）：返回 302 跳转向云元数据（绝不应跟随）且 body 含敏感串（绝不应泄露）。
      let consoleHttpHits = 0;
      const aobbMock = http.createServer((_req, res) => {
        consoleHttpHits += 1;
        res.writeHead(302, {
          location: 'http://169.254.169.254/latest/meta-data',
          'content-type': 'text/plain',
        });
        res.end('SENSITIVE_BODY_LEAK_MARKER');
      });
      await new Promise<void>((resolve, reject) => {
        aobbMock.once('error', reject);
        aobbMock.listen(0, '127.0.0.1', () => resolve());
      });
      const aobbPort = (aobbMock.address() as net.AddressInfo).port;

      //M 模拟外部 FRPC 管理 TCP 端口（先开 -> 关 3 次 -> 重开）。
      let frpcServer: net.Server | undefined = net.createServer((sock) => sock.destroy());
      await new Promise<void>((resolve, reject) => {
        frpcServer!.once('error', reject);
        frpcServer!.listen(0, '127.0.0.1', () => resolve());
      });
      const frpcPort = (frpcServer.address() as net.AddressInfo).port;
      const deadPort = await allocateUnusedPort();

      const bossToken = 'prog-boss-token-0829';
      const workerToken = 'prog-worker-token-0829';
      const yamlCfg = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        `  worker_token: "${workerToken}"`,
        'plugins:',
        '  - db',
        '  - auth',
        '  - programs',
        'programs:',
        '  - name: aobb-console',
        '    title: "AOBB 控制台"',
        '    mode: external_probe',
        '    category: console',
        '    icon: desktop',
        '    note: "外部 :30098 控制台模拟"',
        '    probe:',
        '      type: http',
        `      url: "http://127.0.0.1:${String(aobbPort)}/"`,
        '      expect: [200, 204, 301, 302, 401]',
        '      interval_ms: 60000',
        '      timeout_ms: 2000',
        `    url: "http://127.0.0.1:${String(aobbPort)}/"`,
        '    window_mode: detachable',
        '  - name: frpc-ext',
        '    title: "FRPC 外部隧道"',
        '    mode: external_probe',
        '    category: tunnel',
        '    icon: share',
        '    note: "TCP 端口探活"',
        '    probe:',
        '      type: tcp',
        '      host: 127.0.0.1',
        `      port: ${String(frpcPort)}`,
        '      interval_ms: 60000',
        '      timeout_ms: 1500',
        '  - name: offline-ext',
        '    title: "离线外部服务"',
        '    mode: external_probe',
        '    probe:',
        '      type: tcp',
        '      host: 127.0.0.1',
        `      port: ${String(deadPort)}`,
        '      interval_ms: 60000',
        '      timeout_ms: 500',
        '  - name: managed-sleep',
        '    title: "受管长驻脚本"',
        '    enabled: true',
        '    auto_start: false',
        '    command:',
        '      - bun',
        '      - -e',
        '      - "setInterval(() => {}, 1000)"',
      ].join('\n');

      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlCfg,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          //M 创建 member 普通成员账号并登录获取其会话令牌，用于验证 R4 越权拦截。
          await jimu.ctx.auth.createUser({
            username: 'prog_member',
            password: 'MemberPass_0829!',
            role: 'member',
          });
          const memberLogin = await jimu.ctx.auth.login({
            username: 'prog_member',
            password: 'MemberPass_0829!',
          });

          const fastify = jimu.server?.getFastify();
          assert.notEqual(fastify, undefined);
          if (fastify === undefined) return;

          //M 1. 验证首探状态：aobb-console / frpc-ext -> running，offline-ext -> stopped。
          await jimu.ctx.programs.probeExternalPrograms();
          const aobbSnap = jimu.ctx.programs.getProgram('aobb-console');
          assert.equal(aobbSnap?.mode, 'external_probe');
          assert.equal(aobbSnap?.controllable, false);
          assert.equal(aobbSnap?.status, 'running');
          assert.equal(aobbSnap?.state, 'running');
          assert.equal(aobbSnap?.category, 'console');
          assert.equal(aobbSnap?.icon, 'desktop');
          assert.equal(aobbSnap?.note, '外部 :30098 控制台模拟');
          assert.equal(aobbSnap?.pid, null);
          assert.equal(typeof aobbSnap?.lastProbeAt, 'number');
          assert.equal(typeof aobbSnap?.lastProbeLatencyMs, 'number');

          //G T-RS-01 / RT-PG-03 / RT-PG-04：探活 302 不跟随跳转、不经 HTTP_PROXY、且绝不泄露响应体敏感字串。
          const hitsAtFirstProbe = consoleHttpHits;
          await jimu.ctx.programs.probeProgram('aobb-console');
          assert.equal(consoleHttpHits, hitsAtFirstProbe + 1);

          //M 在独立注入 HTTP_PROXY 的冷启动子进程中验证 programs HTTP 探活依然走 fetchLoopbackDirect（代理请求=0）。
          const childDataDir = path.join(tmpDir, 'child-proxy-probe');
          const proxyProbeScript = [
            'import * as mainMod from "./src/Main.ts";',
            `const dataDir = ${JSON.stringify(childDataDir)};`,
            `const aobbUrl = ${JSON.stringify(`http://127.0.0.1:${String(aobbPort)}/`)};`,
            'const yaml = [',
            '  "server:",',
            '  "  host: 127.0.0.1",',
            '  "  port: 0",',
            '  "plugins: [programs]",',
            '  "programs:",',
            '  "  - name: aobb-env-proxy",',
            '  "    mode: external_probe",',
            '  "    probe:",',
            '  "      type: http",',
            '  `      url: "${aobbUrl}"`,',
            '  "      expect: [302]",',
            '].join("\\n");',
            'const app = await mainMod.createApp({ dataDir, configYaml: yaml, startHttp: false });',
            'try {',
            '  const snap = await app.ctx.programs.probeProgram("aobb-env-proxy");',
            '  console.log(JSON.stringify({ status: snap.status, state: snap.state }));',
            '} finally { await app.close(); }',
          ].join(' ');
          const hitsBeforeChildProbe = consoleHttpHits;
          const childProbeRes = await runChildScriptAsync(proxyProbeScript, {
            HTTP_PROXY: fakeProxy.url,
            HTTPS_PROXY: fakeProxy.url,
            ALL_PROXY: '',
            NO_PROXY: '',
          });
          assert.equal(childProbeRes.code, 0, `子进程探活失败：${childProbeRes.stderr}`);
          const childSnap = JSON.parse(childProbeRes.stdout.trim()) as { status: string; state: string };
          assert.equal(childSnap.status, 'running');
          assert.equal(childSnap.state, 'running');
          assert.equal(consoleHttpHits >= hitsBeforeChildProbe + 1, true);
          assert.equal(fakeProxy.requests.length, 0);

          const frpcSnap = jimu.ctx.programs.getProgram('frpc-ext');
          assert.equal(frpcSnap?.status, 'running');
          assert.equal(frpcSnap?.state, 'running');

          const offlineSnap = jimu.ctx.programs.getProgram('offline-ext');
          assert.equal(offlineSnap?.status, 'stopped');
          assert.equal(offlineSnap?.state, 'stopped');

          //M 2. T-PG-05：关闭 FRPC TCP 端口连续探活 3 次降级 unhealthy，恢复监听后 1 次成功即恢复 running。
          await new Promise<void>((resolve) => {
            frpcServer!.close(() => resolve());
          });
          frpcServer = undefined;
          const fail1 = await jimu.ctx.programs.probeProgram('frpc-ext');
          const fail2 = await jimu.ctx.programs.probeProgram('frpc-ext');
          assert.equal(fail1.status, 'running');
          assert.equal(fail2.status, 'running');
          const fail3 = await jimu.ctx.programs.probeProgram('frpc-ext');
          assert.equal(fail3.status, 'unhealthy');
          assert.equal(fail3.state, 'unhealthy');

          frpcServer = net.createServer((sock) => sock.destroy());
          await new Promise<void>((resolve, reject) => {
            frpcServer!.once('error', reject);
            frpcServer!.listen(frpcPort, '127.0.0.1', () => resolve());
          });
          const recovered = await jimu.ctx.programs.probeProgram('frpc-ext');
          assert.equal(recovered.status, 'running');
          assert.equal(recovered.state, 'running');

          //G 3. T-PG-06：对 external_probe 调用 start/stop/restart 返回 409 external_not_controllable。
          type InjectJsonReply = { readonly statusCode: number; json<T>(): T };
          for (const action of ['start', 'stop', 'restart'] as const) {
            const ctrlRes: InjectJsonReply = await fastify.inject({
              method: 'POST',
              url: `/api/programs/aobb-console/${action}`,
              remoteAddress: '198.51.100.60',
              headers: { authorization: `Bearer ${bossToken}` },
            });
            assert.equal(ctrlRes.statusCode, 409);
            assert.equal(ctrlRes.json<{ code: string }>().code, 'external_not_controllable');
          }
          const isExternalControlErr = (err: unknown): boolean => {
            if (typeof err !== 'object' || err === null) return false;

            const rec = err as { code?: unknown; statusCode?: unknown };
            return rec.code === 'external_not_controllable' && rec.statusCode === 409;
          };
          await assert.rejects(() => jimu.ctx.programs.startProgram('aobb-console'), isExternalControlErr);
          await assert.rejects(() => jimu.ctx.programs.stopProgram('aobb-console'), isExternalControlErr);
          await assert.rejects(() => jimu.ctx.programs.restartProgram('aobb-console'), isExternalControlErr);

          //G 4. RT-PG-01：member GET /api/programs 返回 200（隐藏 healthUrl）且禁启停 403；worker_relay 一律 403。
          const memberListRes: InjectJsonReply = await fastify.inject({
            method: 'GET',
            url: '/api/programs',
            remoteAddress: '198.51.100.60',
            headers: { authorization: `Bearer ${memberLogin.token}` },
          });
          assert.equal(memberListRes.statusCode, 200);
          const listJson = memberListRes.json<{ programs: ProgramSnapshot[] }>();
          const redactedAobb = listJson.programs.find((p) => p.name === 'aobb-console');
          assert.equal(redactedAobb?.healthUrl, null);
          assert.equal(JSON.stringify(listJson).includes('SENSITIVE_BODY_LEAK_MARKER'), false);

          const workerListRes: InjectJsonReply = await fastify.inject({
            method: 'GET',
            url: '/api/programs',
            remoteAddress: '198.51.100.60',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerListRes.statusCode, 403);
          assert.equal(workerListRes.json<{ code: string }>().code, 'SEC-01');

          for (const unprivilegedToken of [memberLogin.token, workerToken]) {
            for (const act of ['start', 'stop', 'restart', 'probe']) {
              const denyRes: InjectJsonReply = await fastify.inject({
                method: 'POST',
                url: `/api/programs/managed-sleep/${act}`,
                remoteAddress: '198.51.100.60',
                headers: { authorization: `Bearer ${unprivilegedToken}` },
              });
              assert.equal(denyRes.statusCode, 403, `非 boss 调 /${act} 必须返回 403`);
            }
          }

          //M 5. boss_admin 可读到完整 healthUrl 与 state/status 并可调 POST /api/programs/:name/probe。
          const bossListRes = await fastify.inject({
            method: 'GET',
            url: '/api/programs',
            remoteAddress: '198.51.100.60',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(bossListRes.statusCode, 200);
          const bossAobb = bossListRes.json<{ programs: ProgramSnapshot[] }>().programs.find(
            (p) => p.name === 'aobb-console',
          );
          assert.equal(bossAobb?.healthUrl, `http://127.0.0.1:${String(aobbPort)}/`);
          assert.equal(bossAobb?.state, 'running');

          const probeRouteRes = await fastify.inject({
            method: 'POST',
            url: '/api/programs/aobb-console/probe',
            remoteAddress: '198.51.100.60',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(probeRouteRes.statusCode, 200);
          assert.equal(probeRouteRes.json<{ ok: boolean; program: ProgramSnapshot }>().program.status, 'running');
        } finally {
          await jimu.close();
        }

        //G 6. disposeAll 跳过 external_probe，外部 AOBB 与 FRPC 模拟服务端依然存活可连。
        const afterCloseRes = await netProxy.fetchLoopbackDirect(`http://127.0.0.1:${String(aobbPort)}/`, {
          redirect: 'manual',
        });
        assert.equal(afterCloseRes.status, 302);
        await afterCloseRes.body?.cancel();
      } finally {
        await new Promise<void>((resolve) => {
          aobbMock.close(() => resolve());
        });
        if (frpcServer !== undefined) {
          await new Promise<void>((resolve) => {
            frpcServer!.close(() => resolve());
          });
        }
        await fakeProxy.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '探活优先统一模型（Probe-First Hybrid）：managed+enabled:false 主动探活、防撞车启动、409 禁误杀与关闭恢复 stopped',
    { timeout: 35_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0834-probe-hybrid-');
      const hybridDisabledPort = await allocateUnusedPort();
      const hybridAutoPort = await allocateUnusedPort();
      const disabledSpawnMarker = path.join(tmpDir, 'disabled-spawned.flag');
      const autoSpawnMarker = path.join(tmpDir, 'auto-spawned.flag');

      const createMockHttpServer = (): http.Server =>
        http.createServer((_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
          res.end('{"ok":true}');
        });

      const listenLoopback = async (srv: http.Server, port: number): Promise<void> => {
        await new Promise<void>((resolve, reject) => {
          srv.once('error', reject);
          srv.listen(port, '127.0.0.1', () => resolve());
        });
      };

      const closeHttpServer = async (srv: http.Server): Promise<void> => {
        srv.closeAllConnections();
        await new Promise<void>((resolve) => {
          srv.close(() => resolve());
        });
      };

      const waitForProgramCondition = async (
        checkFn: () => ProgramSnapshot | undefined,
        predicate: (snap: ProgramSnapshot) => boolean,
        timeoutMs: number,
        label: string,
      ): Promise<ProgramSnapshot> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const snap = checkFn();
          if (snap !== undefined && predicate(snap)) return snap;

          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 60);
            timer.unref();
          });
        }
        throw new Error(`等待超时（${String(timeoutMs)}ms）：${label}`);
      };

      //M 1. 启动应用前先启动 hybridAutoMock 模拟外部已占端口的服务，验证 auto_start: true 不重复拉起撞车。
      let hybridAutoMock: http.Server | undefined = createMockHttpServer();
      await listenLoopback(hybridAutoMock, hybridAutoPort);
      let hybridDisabledMock: http.Server | undefined;

      const bossToken = 'prog-hybrid-boss-0834';
      const disabledMarkerScript = [
        'import * as fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(disabledSpawnMarker)}, "spawned");`,
        'setInterval(() => {}, 1000);',
      ].join(' ');
      const autoServeScript = [
        'import * as fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(autoSpawnMarker)}, "spawned");`,
        `Bun.serve({ hostname: "127.0.0.1", port: ${String(hybridAutoPort)},`,
        ' fetch: () => Response.json({ ok: true }) });',
      ].join(' ');

      const yamlCfg = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        'plugins:',
        '  - db',
        '  - auth',
        '  - programs',
        'programs:',
        '  - name: hybrid-disabled',
        '    title: "混合探活禁用托管项"',
        '    mode: managed',
        '    enabled: false',
        '    auto_start: false',
        '    command:',
        '      - bun',
        '      - -e',
        `      - ${JSON.stringify(disabledMarkerScript)}`,
        `    health_url: "http://127.0.0.1:${String(hybridDisabledPort)}/health"`,
        '    probe:',
        '      type: http',
        `      url: "http://127.0.0.1:${String(hybridDisabledPort)}/health"`,
        '      interval_ms: 150',
        '      timeout_ms: 1500',
        '  - name: hybrid-auto',
        '    title: "混合探活自启动托管项"',
        '    mode: managed',
        '    enabled: true',
        '    auto_start: true',
        '    command:',
        '      - bun',
        '      - -e',
        `      - ${JSON.stringify(autoServeScript)}`,
        `    health_url: "http://127.0.0.1:${String(hybridAutoPort)}/health"`,
      ].join('\n');

      let spawnedAutoPid: number | undefined;
      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlCfg,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const fastify = jimu.server?.getFastify();
          assert.notEqual(fastify, undefined);
          if (fastify === undefined) return;

          //M 2. 确认 hybrid-auto 发现外部已存活且未撞车拉起子进程；hybrid-disabled 初始仍为 stopped。
          await jimu.ctx.programs.probeExternalPrograms();
          const autoInitial = jimu.ctx.programs.getProgram('hybrid-auto');
          assert.equal(autoInitial?.mode, 'managed');
          assert.equal(autoInitial?.hasProbe, true);
          assert.equal(autoInitial?.status, 'running');
          assert.equal(autoInitial?.pid, null);
          assert.equal(autoInitial?.detectedExternal, true);
          assert.equal(autoInitial?.controllable, false);
          assert.equal(fs.existsSync(autoSpawnMarker), false);

          const disabledInitial = jimu.ctx.programs.getProgram('hybrid-disabled');
          assert.equal(disabledInitial?.mode, 'managed');
          assert.equal(disabledInitial?.hasProbe, true);
          assert.equal(disabledInitial?.enabled, false);
          assert.equal(disabledInitial?.status, 'stopped');
          assert.equal(disabledInitial?.pid, null);
          assert.equal(disabledInitial?.detectedExternal, false);
          assert.equal(disabledInitial?.controllable, true);

          //M 3. 启动本地模拟 HTTP 服务模拟「外部已独立启动」→ 触发探活 → 立即转为 running 且记录耗时。
          hybridDisabledMock = createMockHttpServer();
          await listenLoopback(hybridDisabledMock, hybridDisabledPort);

          type InjectJsonReply = { readonly statusCode: number; json<T>(): T };
          const probeRes: InjectJsonReply = await fastify.inject({
            method: 'POST',
            url: '/api/programs/hybrid-disabled/probe',
            remoteAddress: '198.51.100.61',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(probeRes.statusCode, 200);
          const probeJson = probeRes.json<{ ok: boolean; program: ProgramSnapshot }>();
          assert.equal(probeJson.ok, true);
          assert.equal(probeJson.program.status, 'running');
          assert.equal(probeJson.program.state, 'running');
          assert.equal(probeJson.program.pid, null);
          assert.equal(probeJson.program.detectedExternal, true);
          assert.equal(probeJson.program.controllable, false);
          assert.equal(typeof probeJson.program.lastProbeAt, 'number');
          assert.equal(typeof probeJson.program.lastProbeLatencyMs, 'number');
          assert.equal((probeJson.program.lastProbeLatencyMs ?? -1) >= 0, true);
          assert.equal(probeJson.program.lastError, '');

          //G 4. 此时调用 start 绝不重复 spawn 撞车；调用 stop / restart 返回 409 且不误杀外部进程。
          const startSnap = await jimu.ctx.programs.startProgram('hybrid-disabled');
          assert.equal(startSnap.status, 'running');
          assert.equal(startSnap.pid, null);
          assert.equal(startSnap.detectedExternal, true);

          const httpStartRes: InjectJsonReply = await fastify.inject({
            method: 'POST',
            url: '/api/programs/hybrid-disabled/start',
            remoteAddress: '198.51.100.61',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(httpStartRes.statusCode, 200);
          assert.equal(httpStartRes.json<{ program: ProgramSnapshot }>().program.pid, null);
          assert.equal(fs.existsSync(disabledSpawnMarker), false);

          const isExternalControlErr = (err: unknown): boolean => {
            if (typeof err !== 'object' || err === null) return false;

            const rec = err as { code?: unknown; statusCode?: unknown };
            return rec.code === 'external_not_controllable' && rec.statusCode === 409;
          };
          await assert.rejects(() => jimu.ctx.programs.stopProgram('hybrid-disabled'), isExternalControlErr);

          for (const denyAction of ['stop', 'restart'] as const) {
            const denyRes: InjectJsonReply = await fastify.inject({
              method: 'POST',
              url: `/api/programs/hybrid-disabled/${denyAction}`,
              remoteAddress: '198.51.100.61',
              headers: { authorization: `Bearer ${bossToken}` },
            });
            assert.equal(denyRes.statusCode, 409, `外部运行期调用 /${denyAction} 应返回 409`);
            assert.equal(denyRes.json<{ code: string }>().code, 'external_not_controllable');
          }

          //G 确认外部模拟 HTTP 服务仍然健在，未被误杀。
          const externalAliveRes = await netProxy.fetchLoopbackDirect(
            `http://127.0.0.1:${String(hybridDisabledPort)}/health`,
          );
          assert.equal(externalAliveRes.status, 200);
          await externalAliveRes.body?.cancel();

          //M 5. 关闭外部模拟 HTTP 服务 → 再次探活 → 状态干净恢复为 stopped（detectedExternal=false）。
          await closeHttpServer(hybridDisabledMock);
          hybridDisabledMock = undefined;

          const reProbeRes: InjectJsonReply = await fastify.inject({
            method: 'POST',
            url: '/api/programs/hybrid-disabled/probe',
            remoteAddress: '198.51.100.61',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(reProbeRes.statusCode, 200);
          const reProbeJson = reProbeRes.json<{ ok: boolean; program: ProgramSnapshot }>();
          assert.equal(reProbeJson.program.status, 'stopped');
          assert.equal(reProbeJson.program.state, 'stopped');
          assert.equal(reProbeJson.program.detectedExternal, false);
          assert.equal(reProbeJson.program.controllable, true);
          assert.equal(reProbeJson.program.lastError, '');

          //M 6. 验证周期探活定时器同样覆盖 mode:managed + enabled:false 条目（自动发现上线与下线）。
          hybridDisabledMock = createMockHttpServer();
          await listenLoopback(hybridDisabledMock, hybridDisabledPort);
          const periodicUp = await waitForProgramCondition(
            () => jimu.ctx.programs.getProgram('hybrid-disabled'),
            (snap) => snap.status === 'running' && snap.detectedExternal,
            5_000,
            '周期探活发现 enabled:false 外部服务上线',
          );
          assert.equal((periodicUp.lastProbeLatencyMs ?? -1) >= 0, true);

          await closeHttpServer(hybridDisabledMock);
          hybridDisabledMock = undefined;

          //M P1-1 验证：managed+detectedExternal 周期探活失败采用 3 次滞回（第 1~2 次维持 running，第 3 次收敛 stopped）。
          type PeriodicProbeInternals = {
            programEntries: Map<string, unknown>;
            applyProbeOutcome: (
              entry: unknown,
              outcome: { ok: boolean; errorSummary: string; latencyMs: number },
              options?: { readonly periodic?: boolean },
            ) => void;
          };
          const internalSvc = jimu.ctx.programs as unknown as PeriodicProbeInternals;
          const hybridEntry = internalSvc.programEntries.get('hybrid-disabled');
          assert.notEqual(hybridEntry, undefined);
          internalSvc.applyProbeOutcome(
            hybridEntry,
            { ok: false, errorSummary: 'refused', latencyMs: 5 },
            { periodic: true },
          );
          assert.equal(jimu.ctx.programs.getProgram('hybrid-disabled')?.status, 'running');
          assert.equal(jimu.ctx.programs.getProgram('hybrid-disabled')?.detectedExternal, true);
          internalSvc.applyProbeOutcome(
            hybridEntry,
            { ok: false, errorSummary: 'refused', latencyMs: 5 },
            { periodic: true },
          );
          assert.equal(jimu.ctx.programs.getProgram('hybrid-disabled')?.status, 'running');
          internalSvc.applyProbeOutcome(
            hybridEntry,
            { ok: false, errorSummary: 'refused', latencyMs: 5 },
            { periodic: true },
          );
          assert.equal(jimu.ctx.programs.getProgram('hybrid-disabled')?.status, 'stopped');
          assert.equal(jimu.ctx.programs.getProgram('hybrid-disabled')?.detectedExternal, false);

          //M 恢复外部服务再切回 running，随后由后台周期定时器连续 3 次探活失败自然收敛 stopped。
          hybridDisabledMock = createMockHttpServer();
          await listenLoopback(hybridDisabledMock, hybridDisabledPort);
          await jimu.ctx.programs.probeProgram('hybrid-disabled');
          assert.equal(jimu.ctx.programs.getProgram('hybrid-disabled')?.status, 'running');
          await closeHttpServer(hybridDisabledMock);
          hybridDisabledMock = undefined;

          const periodicDown = await waitForProgramCondition(
            () => jimu.ctx.programs.getProgram('hybrid-disabled'),
            (snap) => snap.status === 'stopped' && !snap.detectedExternal,
            5_000,
            '周期探活发现外部服务关闭并恢复 stopped',
          );
          assert.equal(periodicDown.controllable, true);

          //M 7. 关闭 hybridAutoMock 后再次探活恢复 stopped，随后可正常按 command 拉起并由 jimu.close() 清理。
          await closeHttpServer(hybridAutoMock);
          hybridAutoMock = undefined;
          const autoRecovered = await jimu.ctx.programs.probeProgram('hybrid-auto');
          assert.equal(autoRecovered.status, 'stopped');
          assert.equal(autoRecovered.detectedExternal, false);

          const launchedAuto = await jimu.ctx.programs.startProgram('hybrid-auto');
          assert.equal(launchedAuto.status, 'running');
          assert.equal(launchedAuto.detectedExternal, false);
          assert.equal(launchedAuto.controllable, true);
          assert.notEqual(launchedAuto.pid, null);
          assert.equal(fs.existsSync(autoSpawnMarker), true);
          spawnedAutoPid = launchedAuto.pid ?? undefined;
        } finally {
          await jimu.close();
        }

        //G 验证由 JimuBots 拉起的托管子进程已彻底终止（ESRCH）。
        if (spawnedAutoPid !== undefined) {
          let probeErr: unknown;
          try {
            process.kill(spawnedAutoPid, 0);
          } catch (err: unknown) {
            probeErr = err;
          }
          assert.notEqual(probeErr, undefined);
        }
      } finally {
        if (hybridDisabledMock !== undefined) {
          await closeHttpServer(hybridDisabledMock);
        }
        if (hybridAutoMock !== undefined) {
          await closeHttpServer(hybridAutoMock);
        }
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
