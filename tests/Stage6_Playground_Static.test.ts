/**
 * Stage 6 双形态学习系统（`/playground/`）同源静态托管专项回归单测：
 * 1. `GET /playground` RFC 3986 相对 302 跳转（`Location: playground/`，带 `?mode=code` 完整保留查询串）；
 * 2. `GET /playground/` 与 `/playground/index.html` 返回 200 HTML（含 `积木AI`、零外部 CDN、零根绝对路径）；
 * 3. `GET /playground/assets/*` 经 SEC-03 `resolveSafeWorkspacePath` + `realpath` 双重拦截目录穿越与软链接逃逸（403/404）；
 * 4. 产物未构建时 `/playground/` 返回友好 503 提示，并校验 `JimuHttpServer` 主进程端到端挂载。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as fastifyMod from 'fastify';
import * as mainMod from '../src/Main.ts';
import * as webStatic from '../src/utils/WebStatic.ts';
import * as testTmp from './TestTmp.ts';

/** 外部 CDN 静态资产红线检测正则（严禁加载外部公共 CDN）。 */
const EXTERNAL_CDN_RE =
  /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com|fonts\.gstatic\.com)/iu;

/** 根绝对路径静态资产引用检测正则（子路径反代 `/v8/playground/` 必须使用相对路径 `./assets/`）。 */
const ROOT_ABSOLUTE_ASSET_RE = /(?:src|href)=["']\/(?:assets|static|playground)\//iu;

/** 静态托管错误响应结构。 */
interface StaticErrorResponse {
  readonly ok: boolean;       /** 请求成功标志 */
  readonly error: string;     /** 错误编码 */
  readonly hint?: string;     /** 可选中文排障提示 */
}

/** 构造隔离双形态学习系统静态产物的入参。 */
interface PlaygroundFixtureInput {
  readonly distDir: string;    /** 临时静态产物根目录 */
}

/**
 * 校验状态码是否命中 SEC-03 越界拦截预期（403 或 404）。
 * @param statusCode HTTP 响应状态码。
 * @returns 状态码为 403 或 404 时返回 true。
 */
function isSec03BlockedStatus(statusCode: number): boolean {
  return statusCode === 403 || statusCode === 404;
}

/**
 * 校验双形态学习系统 HTML 满足标题/品牌文案（`积木AI`）、零外部 CDN 与零根绝对路径底线。
 * @param htmlText 响应 HTML 全文。
 */
function assertSafePlaygroundHtml(htmlText: string): void {
  assert.equal(htmlText.includes('积木AI'), true);
  assert.doesNotMatch(htmlText, EXTERNAL_CDN_RE);
  assert.doesNotMatch(htmlText, ROOT_ABSOLUTE_ASSET_RE);
}

/**
 * 写入最小隔离 `dist/playground/` 静态产物（含 `index.html` 与 `./assets/*`）。
 * @param input 目标产物目录配置。
 */
function writeIsolatedPlaygroundFixture(input: PlaygroundFixtureInput): void {
  const assetsDir = path.join(input.distDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const sampleHtml = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <title>积木AI · JimuBots 双形态学习系统</title>',
    '  <link rel="stylesheet" href="./assets/app-test.css" />',
    '</head>',
    '<body>',
    '  <div id="root">积木AI 双形态学习系统</div>',
    '  <script type="module" src="./assets/app-test.js"></script>',
    '</body>',
    '</html>',
  ].join('\n');
  fs.writeFileSync(path.join(input.distDir, 'index.html'), sampleHtml, 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'app-test.js'), 'console.log("playground-ready");\n', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'app-test.css'), 'body { margin: 0; }\n', 'utf8');
}

/**
 * 构造用于验证主进程同源静态挂载的极简配置 YAML。
 * @returns 隔离配置 YAML 字符串。
 */
function buildMinimalServerYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: ""',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins: []',
  ].join('\n');
}

void test.describe('Stage 6：双形态学习系统（/playground/）同源静态托管与 SEC-03 回归验收', () => {
  void test.it(
    '1. 隔离静态产物托管：GET /playground 相对 302（含 query）、/playground/ 200 及 SEC-03 穿越/软链拦截',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createSymlinkTestTempDir('jimu-s6-pg-static-');
      const isolatedDistDir = path.join(tmpDir, 'dist-playground');
      const outsideSecretPath = path.join(tmpDir, 'secret-outside.txt');
      fs.writeFileSync(outsideSecretPath, 'TOP_SECRET_PLAYGROUND_DO_NOT_LEAK', 'utf8');
      writeIsolatedPlaygroundFixture({ distDir: isolatedDistDir });

      const symlinkAssetPath = path.join(isolatedDistDir, 'assets', 'escape-link.txt');
      const createdSymlink = testTmp.tryCreateFileSymlink(outsideSecretPath, symlinkAssetPath);

      const fastifyApp = fastifyMod.fastify({ logger: false });
      webStatic.registerPlaygroundRoutes({
        fastifyApp,
        playgroundDistDir: isolatedDistDir,
      });

      try {
        //M 1a. RFC 3986 相对 302 跳转（无前导斜杠，确保 /v8/playground 反代安全并完整保留查询串）。
        const plainRedirect = await fastifyApp.inject({ method: 'GET', url: '/playground' });
        assert.equal(plainRedirect.statusCode, 302);
        assert.equal(plainRedirect.headers.location, 'playground/');

        const queryRedirect = await fastifyApp.inject({ method: 'GET', url: '/playground?mode=code' });
        assert.equal(queryRedirect.statusCode, 302);
        assert.equal(queryRedirect.headers.location, 'playground/?mode=code');

        //M 1b. GET /playground/ 与 /playground/index.html 返回 200 HTML，校验含积木AI、零 CDN 与零根绝对路径。
        const indexRes = await fastifyApp.inject({ method: 'GET', url: '/playground/' });
        assert.equal(indexRes.statusCode, 200);
        assert.match(String(indexRes.headers['content-type']), /text\/html/u);
        assertSafePlaygroundHtml(indexRes.body);

        const indexHtmlRes = await fastifyApp.inject({ method: 'GET', url: '/playground/index.html' });
        assert.equal(indexHtmlRes.statusCode, 200);
        assert.equal(indexHtmlRes.body, indexRes.body);

        //M 1c. /playground/assets/* 正常返回构建资产并附带合理 MIME 与缓存头，缺失资源返回 404。
        const jsAssetRes = await fastifyApp.inject({ method: 'GET', url: '/playground/assets/app-test.js' });
        assert.equal(jsAssetRes.statusCode, 200);
        assert.match(String(jsAssetRes.headers['content-type']), /javascript/u);
        assert.match(String(jsAssetRes.headers['cache-control']), /max-age=3600/u);

        const cssAssetRes = await fastifyApp.inject({ method: 'GET', url: '/playground/assets/app-test.css' });
        assert.equal(cssAssetRes.statusCode, 200);
        assert.match(String(cssAssetRes.headers['content-type']), /text\/css/u);

        const missingAssetRes = await fastifyApp.inject({ method: 'GET', url: '/playground/assets/missing.js' });
        assert.equal(missingAssetRes.statusCode, 404);

        //M 1d. SEC-03 拦截明文/编码目录穿越与反斜杠穿越，全部返回 403 或 404 且绝不泄露外部文件内容。
        const rawTraversalRes = await fastifyApp.inject({
          method: 'GET',
          url: '/playground/assets/../../etc/passwd',
        });
        assert.equal(isSec03BlockedStatus(rawTraversalRes.statusCode), true);

        const encodedEtcRes = await fastifyApp.inject({
          method: 'GET',
          url: '/playground/assets/..%2F..%2Fetc%2Fpasswd',
        });
        assert.equal(isSec03BlockedStatus(encodedEtcRes.statusCode), true);

        const encodedSecretRes = await fastifyApp.inject({
          method: 'GET',
          url: '/playground/assets/%2e%2e%2f%2e%2e%2fsecret-outside.txt',
        });
        assert.equal(isSec03BlockedStatus(encodedSecretRes.statusCode), true);
        assert.equal(encodedSecretRes.body.includes('TOP_SECRET_PLAYGROUND_DO_NOT_LEAK'), false);

        const backslashSecretRes = await fastifyApp.inject({
          method: 'GET',
          url: '/playground/assets/..%5c..%5csecret-outside.txt',
        });
        assert.equal(isSec03BlockedStatus(backslashSecretRes.statusCode), true);
        assert.equal(backslashSecretRes.body.includes('TOP_SECRET_PLAYGROUND_DO_NOT_LEAK'), false);

        //M 1e. SEC-03 realpath 拦截符号链接逃逸，返回 403 且绝不泄露外部文件内容。
        if (createdSymlink) {
          const symlinkRes = await fastifyApp.inject({
            method: 'GET',
            url: '/playground/assets/escape-link.txt',
          });
          assert.equal(isSec03BlockedStatus(symlinkRes.statusCode), true);
          assert.equal(symlinkRes.statusCode, 403);
          assert.equal(symlinkRes.body.includes('TOP_SECRET_PLAYGROUND_DO_NOT_LEAK'), false);
        }
      } finally {
        await fastifyApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 产物未构建时 /playground/ 返回友好 503 提示，且 /playground 仍正确相对 302 跳转',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-pg-empty-');
      const emptyDistDir = path.join(tmpDir, 'dist-playground-missing');
      fs.mkdirSync(emptyDistDir, { recursive: true });

      const fastifyApp = fastifyMod.fastify({ logger: false });
      webStatic.registerPlaygroundRoutes({
        fastifyApp,
        playgroundDistDir: emptyDistDir,
      });

      try {
        const redirectRes = await fastifyApp.inject({ method: 'GET', url: '/playground?mode=code' });
        assert.equal(redirectRes.statusCode, 302);
        assert.equal(redirectRes.headers.location, 'playground/?mode=code');

        const missingIndexRes = await fastifyApp.inject({ method: 'GET', url: '/playground/' });
        assert.equal(missingIndexRes.statusCode, 503);
        const body = missingIndexRes.json<StaticErrorResponse>();
        assert.equal(body.ok, false);
        assert.equal(body.error, 'playground_ui_not_built');
        assert.equal(typeof body.hint === 'string' && body.hint.length > 0, true);

        const missingAssetRes = await fastifyApp.inject({ method: 'GET', url: '/playground/assets/app.js' });
        assert.equal(missingAssetRes.statusCode, 404);
      } finally {
        await fastifyApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. 主进程 JimuHttpServer 端到端挂载：/playground 相对跳转、真实产物校验与 SEC-03 防穿越',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-pg-server-');
      const jimuApp = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildMinimalServerYaml(),
        startHttp: true,
      });

      try {
        const httpServer = jimuApp.server;
        assert.notEqual(httpServer, undefined);
        const fastifyApp = httpServer!.getFastify();

        //M 3a. 主服务原生挂接 /playground 相对 302 与查询串保留。
        const plainRedirect = await fastifyApp.inject({ method: 'GET', url: '/playground' });
        assert.equal(plainRedirect.statusCode, 302);
        assert.equal(plainRedirect.headers.location, 'playground/');

        const queryRedirect = await fastifyApp.inject({ method: 'GET', url: '/playground?mode=code' });
        assert.equal(queryRedirect.statusCode, 302);
        assert.equal(queryRedirect.headers.location, 'playground/?mode=code');

        //M 3b. 主服务 /playground/assets/* 拦截目录穿越（无论是否已构建产物均返回 403 或 404）。
        const rawEtcRes = await fastifyApp.inject({
          method: 'GET',
          url: '/playground/assets/../../etc/passwd',
        });
        assert.equal(isSec03BlockedStatus(rawEtcRes.statusCode), true);

        const encodedEtcRes = await fastifyApp.inject({
          method: 'GET',
          url: '/playground/assets/..%2F..%2Fetc%2Fpasswd',
        });
        assert.equal(isSec03BlockedStatus(encodedEtcRes.statusCode), true);

        //M 3c. 若真实 dist/playground/ 已构建则校验真实 HTML 与静态资产；未构建时校验友好 503。
        const realDistDir = webStatic.resolvePlaygroundDistDir();
        const indexRes = await fastifyApp.inject({ method: 'GET', url: '/playground/' });
        if (realDistDir !== null) {
          assert.equal(indexRes.statusCode, 200);
          assert.match(String(indexRes.headers['content-type']), /text\/html/u);
          assertSafePlaygroundHtml(indexRes.body);

          const indexHtmlRes = await fastifyApp.inject({ method: 'GET', url: '/playground/index.html' });
          assert.equal(indexHtmlRes.statusCode, 200);
          assert.equal(indexHtmlRes.body, indexRes.body);

          const realAssetsDir = path.join(realDistDir, 'assets');
          if (fs.existsSync(realAssetsDir)) {
            const builtAssetFiles = fs
              .readdirSync(realAssetsDir)
              .filter((fileName) => fileName.endsWith('.js') || fileName.endsWith('.css'));
            for (const assetName of builtAssetFiles) {
              const assetRes = await fastifyApp.inject({
                method: 'GET',
                url: `/playground/assets/${assetName}`,
              });
              assert.equal(assetRes.statusCode, 200);
              assert.equal(assetRes.body.length > 0, true);
            }
          }
          return;
        }

        assert.equal(indexRes.statusCode, 503);
        const missingBody = indexRes.json<StaticErrorResponse>();
        assert.equal(missingBody.ok, false);
        assert.equal(missingBody.error, 'playground_ui_not_built');
      } finally {
        await jimuApp.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
