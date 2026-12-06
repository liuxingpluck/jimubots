// @ts-check
/**
 * 积木 AI 服务端入口、手机版 `/m/` 静态托管与 `/api/programs` 回归探针（供 Check_App.ts 调用）：
 * 1. 验证 `/m` 302 跳转、`/m/` 与 `/m/index.html` 与 `/m/assets/*` 托管、未构建 503 提示与 `..`/空字节/符号链接 403 拦截；
 * 2. 验证 `GET /api/programs` 本机 200 伴生探测列表（aobb-dock/aobb-vision/magpie/vgr-memory）、远端 401/Bearer 200 与静默；
 * 3. 验证 `parseServeArgs` 兼容 `serve` 位置参数、`--host` 与 `version`/`--version`，
 *    以及 `runServe` 自动读取 `config.yaml` 的 `server.host`。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import * as fastifyPkg from 'fastify';
import * as mainEntry from '../src/Main.js';
import * as staticServe from '../src/plugins/ch_web_api/StaticServe.js';
import * as serveEntry from '../src/Serve.js';
import * as configParser from '../src/utils/ConfigParser.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 当前探针目录所在 `src/` 根目录绝对路径。 */
const SRC_ROOT_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'src');

/** 探针远端鉴权共享令牌。 */
const SERVE_PROBE_TOKEN = 'serve-mobile-probe-token-2026';

/**
 * 使用独立 Fastify 实例验证 `/m` 302 跳转、`/m/` 与 `/m/assets/*` 托管、503 提示与 403 目录穿越拦截。
 * @param {string[]} errors 契约错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查手机版静态托管与防穿越(errors) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-mobile-static-'));
  const webDir = path.join(tempDir, 'web');
  const mobileDir = path.join(tempDir, 'web-mobile');
  const outsideSecret = path.join(tempDir, 'secret.txt');

  //==========================================================
  //  1. 准备隔离临时桌面端、手机端静态产物与目录外敏感文件
  //==========================================================
  fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(mobileDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body>pc-home</body></html>', 'utf8');
  fs.writeFileSync(
    path.join(mobileDir, 'index.html'),
    '<!doctype html><html><body><div id="mobile-root">mobile-home</div></body></html>',
    'utf8',
  );
  fs.writeFileSync(path.join(mobileDir, 'assets', 'mobile-app.js'), 'console.log("mobile-ok");', 'utf8');
  fs.writeFileSync(path.join(mobileDir, 'assets', 'mobile.css'), 'body{margin:0}', 'utf8');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_MUST_NOT_LEAK', 'utf8');

  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideSecret, path.join(mobileDir, 'assets', 'escape-link.txt'));
    symlinkCreated = true;
  } catch {
    // 非提权环境下若系统不允许创建符号链接则跳过该断言
  }

  const appWithMobile = fastifyPkg.fastify({ logger: false });
  const appWithoutMobile = fastifyPkg.fastify({ logger: false });
  try {
    //==========================================================
    //  2. 验证已构建手机版静态资源托管与越界 403 拦截
    //==========================================================
    staticServe.挂载前端静态路由({
      app: appWithMobile,
      webDistDir: webDir,
      mobileWebDistDir: mobileDir,
    });

    const redirectRes = await appWithMobile.inject({ method: 'GET', url: '/m' });
    if (redirectRes.statusCode !== 302 || redirectRes.headers.location !== '/m/') {
      const actualStatus = String(redirectRes.statusCode);
      const actualLoc = String(redirectRes.headers.location);
      errors.push(`[手机版重定向失败] GET /m 预期 302 -> /m/，实际=${actualStatus} loc=${actualLoc}`);
    }

    const indexRes = await appWithMobile.inject({ method: 'GET', url: '/m/' });
    if (indexRes.statusCode !== 200 || !indexRes.body.includes('mobile-home')) {
      errors.push(`[手机版入口失败] GET /m/ status=${String(indexRes.statusCode)} body=${indexRes.body}`);
    }

    const explicitIndexRes = await appWithMobile.inject({ method: 'GET', url: '/m/index.html' });
    if (explicitIndexRes.statusCode !== 200 || !explicitIndexRes.body.includes('mobile-home')) {
      errors.push(`[手机版显式入口失败] GET /m/index.html status=${String(explicitIndexRes.statusCode)}`);
    }

    const jsRes = await appWithMobile.inject({ method: 'GET', url: '/m/assets/mobile-app.js' });
    if (jsRes.statusCode !== 200 || !jsRes.body.includes('mobile-ok')) {
      errors.push(`[手机版 JS 资源失败] status=${String(jsRes.statusCode)} body=${jsRes.body}`);
    }

    const cssRes = await appWithMobile.inject({ method: 'GET', url: '/m/assets/mobile.css' });
    if (cssRes.statusCode !== 200 || !String(cssRes.headers['content-type']).includes('text/css')) {
      errors.push(`[手机版 CSS MIME 异常] status=${String(cssRes.statusCode)} ct=${String(cssRes.headers['content-type'])}`);
    }

    const missingAssetRes = await appWithMobile.inject({ method: 'GET', url: '/m/assets/not-found.js' });
    if (missingAssetRes.statusCode !== 404) {
      errors.push(`[手机版缺失资源状态码异常] 预期 404，实际=${String(missingAssetRes.statusCode)}`);
    }

    for (const evilUrl of [
      '/m/assets/..%2Fsecret.txt',
      '/m/assets/%2e%2e%2fsecret.txt',
      '/m/assets/a%00b.js',
      '/m/assets/a%5cb.js',
    ]) {
      const blockedRes = await appWithMobile.inject({ method: 'GET', url: evilUrl });
      if (blockedRes.statusCode !== 403) {
        errors.push(`[手机版静态越界未拦] ${evilUrl} 预期 403，实际=${String(blockedRes.statusCode)}`);
      }
    }
    if (symlinkCreated) {
      const linkRes = await appWithMobile.inject({ method: 'GET', url: '/m/assets/escape-link.txt' });
      if (linkRes.statusCode !== 403) {
        errors.push(`[手机版符号链接逃逸未拦] 预期 403，实际=${String(linkRes.statusCode)}`);
      }
    }

    //==========================================================
    //  3. 验证未构建手机版时的 503 构建引导提示与 403 防护仍生效
    //==========================================================
    staticServe.挂载前端静态路由({
      app: appWithoutMobile,
      webDistDir: webDir,
      mobileWebDistDir: undefined,
    });
    const unbuiltRes = await appWithoutMobile.inject({ method: 'GET', url: '/m/' });
    if (unbuiltRes.statusCode !== 503 || !unbuiltRes.body.includes('请先运行 npm run build:mobile')) {
      errors.push(`[手机版未构建引导异常] status=${String(unbuiltRes.statusCode)} body=${unbuiltRes.body}`);
    }
    const unbuiltTraversal = await appWithoutMobile.inject({ method: 'GET', url: '/m/assets/..%2Fsecret.txt' });
    if (unbuiltTraversal.statusCode !== 403) {
      errors.push(`[未构建状态越界未拦] 预期 403，实际=${String(unbuiltTraversal.statusCode)}`);
    }
  } finally {
    await appWithMobile.close();
    await appWithoutMobile.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 验证完整应用装配下 `GET /api/programs` 契约、鉴权边界、日志静默及 `/m` 挂载。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 回调。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查Programs与Serve托管集成(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-programs-probe-'));
  const sampleYaml = [
    'server:',
    `  token: ${SERVE_PROBE_TOKEN}`,
    'bots:',
    '  - id: demo-bot',
    '    name: 自检助手',
    '    model: demo/m1',
    '    workspace: default',
  ].join('\n');

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: sampleYaml,
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);

    const localRes = await fastify.inject({ method: 'GET', url: '/api/programs' });
    const localJson = recordUtils.toPlainObject(JSON.parse(localRes.body));
    /** @type {unknown[]} */
    let progList = [];
    if (Array.isArray(localJson.programs)) progList = localJson.programs;
    const progNames = progList.map((item) => recordUtils.readStringField({
      record: recordUtils.toPlainObject(item),
      keys: ['name'],
    }));
    const hasExpectedProgs = ['aobb-dock', 'aobb-vision', 'magpie', 'vgr-memory'].every((n) => progNames.includes(n));
    if (
      localRes.statusCode !== 200
      || localJson.ok !== true
      || localJson.count !== progList.length
      || progList.length !== 4
      || !hasExpectedProgs
    ) {
      errors.push(`[GET /api/programs 契约失败] status=${String(localRes.statusCode)} body=${localRes.body}`);
    }

    const remoteReject = await fastify.inject({
      method: 'GET',
      url: '/api/programs',
      remoteAddress: '10.20.30.40',
    });
    if (remoteReject.statusCode !== 401) {
      errors.push(`[GET /api/programs 鉴权漏洞] 远端无令牌预期 401，实际=${String(remoteReject.statusCode)}`);
    }

    const remotePass = await fastify.inject({
      method: 'GET',
      url: '/api/programs',
      remoteAddress: '10.20.30.40',
      headers: { authorization: `Bearer ${SERVE_PROBE_TOKEN}` },
    });
    if (remotePass.statusCode !== 200) {
      errors.push(`[GET /api/programs 令牌失效] 远端持有效令牌预期 200，实际=${String(remotePass.statusCode)}`);
    }

    const mRedirect = await fastify.inject({ method: 'GET', url: '/m' });
    if (mRedirect.statusCode !== 302 || mRedirect.headers.location !== '/m/') {
      errors.push(`[集成手机版跳转失败] GET /m status=${String(mRedirect.statusCode)}`);
    }

    const mPage = await fastify.inject({ method: 'GET', url: '/m/' });
    if (mPage.statusCode !== 200 && mPage.statusCode !== 503) {
      errors.push(`[集成手机版主页状态异常] GET /m/ status=${String(mPage.statusCode)}`);
    }

    const mBlocked = await fastify.inject({ method: 'GET', url: '/m/assets/..%2Fconfig.yaml' });
    if (mBlocked.statusCode !== 403) {
      errors.push(`[集成手机版穿越拦截失败] 预期 403，实际=${String(mBlocked.statusCode)}`);
    }

    if (fs.existsSync(app.bus.logFilePath)) {
      const logText = fs.readFileSync(app.bus.logFilePath, 'utf8');
      if (logText.includes('/api/programs')) {
        errors.push('[轮询静默失效] GET /api/programs 不应写入每日总日志');
      }
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 验证 `parseServeArgs`、`version`/`--version` 子命令及 `runServe` 读取 `<dataDir>/config.yaml` `server.host`。
 * @param {string[]} errors 契约错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查Serve参数与Host读取(errors) {

  //==========================================================
  //  1. 校验 parseServeArgs 兼容 serve 位置参数、--host 与 version/--version
  //==========================================================
  const fullOpts = serveEntry.parseServeArgs([
    'serve', '--data', 'customData', '--port', '31086', '--host', '0.0.0.0',
  ]);
  if (
    fullOpts.dataDir !== 'customData'
    || fullOpts.port !== 31086
    || fullOpts.host !== '0.0.0.0'
    || !fullOpts.hostExplicit
    || fullOpts.showVersion
  ) {
    errors.push(`[parseServeArgs 显式参数失败] opts=${JSON.stringify(fullOpts)}`);
  }

  const implicitHostOpts = serveEntry.parseServeArgs(['serve', '--data', 'dataOnly', '--port', '31087']);
  if (
    implicitHostOpts.dataDir !== 'dataOnly'
    || implicitHostOpts.port !== 31087
    || implicitHostOpts.host !== '127.0.0.1'
    || implicitHostOpts.hostExplicit
  ) {
    errors.push(`[parseServeArgs 默认主机失败] opts=${JSON.stringify(implicitHostOpts)}`);
  }

  for (const verArgv of [['version'], ['--version'], ['-v']]) {
    const verOpts = serveEntry.parseServeArgs(verArgv);
    if (!verOpts.showVersion) {
      errors.push(`[parseServeArgs 版本子命令失效] argv=${JSON.stringify(verArgv)}`);
    }
  }

  const expectedVer = configParser.readPackageVersion();
  const versionBanner = serveEntry.formatServeVersionLine();
  if (!versionBanner.startsWith('jimubots v') || !versionBanner.includes(expectedVer)) {
    errors.push(`[版本输出格式异常] banner=${versionBanner} expected=${expectedVer}`);
  }

  // 实测 `bun src/Serve.js version` 与 `--version` 均可快速退出 0。
  const serveScriptPath = path.join(SRC_ROOT_DIR, 'Serve.js');
  for (const subCmd of ['version', '--version']) {
    const spawnRes = globalThis.Bun.spawnSync([process.execPath, serveScriptPath, subCmd], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const outText = spawnRes.stdout.toString().trim();
    if (spawnRes.exitCode !== 0 || !outText.startsWith('jimubots v')) {
      errors.push(`[Serve CLI ${subCmd} 失败] code=${String(spawnRes.exitCode)} out=${outText}`);
    }
  }

  //==========================================================
  //  2. 校验 runServe 在未显式传 --host 时自动采用 config.yaml server.host
  //==========================================================
  const tempHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-serve-host-'));
  const tempFallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-serve-default-'));
  try {
    fs.writeFileSync(
      path.join(tempHostDir, 'config.yaml'),
      'server:\n  host: 0.0.0.0\nbots:\n  - { id: demo-bot, name: 测试, model: demo/m1 }\n',
      'utf8',
    );

    const appFromCfg = await serveEntry.runServe(['serve', '--data', tempHostDir, '--port', '0']);
    try {
      const boundHost = appFromCfg.bus.ReadVal({
        from: 'check',
        plugin: 'webApi',
        key: 'host',
        reason: '自检核验未传 --host 时已从 config.yaml 读取 server.host',
      });
      const boundPort = appFromCfg.bus.ReadVal({
        from: 'check',
        plugin: 'webApi',
        key: 'port',
        reason: '自检核验 Serve 已绑定有效临时端口',
      });
      if (boundHost !== '0.0.0.0' || boundPort <= 0) {
        errors.push(`[config.yaml host 绑定失败] host=${boundHost} port=${String(boundPort)}`);
      }
      const progResp = await fetch(`http://127.0.0.1:${String(boundPort)}/api/programs`);
      if (progResp.status !== 200) {
        errors.push(`[Serve 监听 /api/programs 失败] status=${String(progResp.status)}`);
      }
    } finally {
      await appFromCfg.close();
    }

    const appOverride = await serveEntry.runServe([
      'serve', '--data', tempHostDir, '--port', '0', '--host', '127.0.0.1',
    ]);
    try {
      const overrideHost = appOverride.bus.ReadVal({
        from: 'check',
        plugin: 'webApi',
        key: 'host',
        reason: '自检核验显式 --host 覆盖 config.yaml server.host',
      });
      if (overrideHost !== '127.0.0.1') {
        errors.push(`[命令行 --host 覆盖失败] 预期 127.0.0.1，实际=${overrideHost}`);
      }
    } finally {
      await appOverride.close();
    }

    const appDefault = await serveEntry.runServe(['--data', tempFallbackDir, '--port', '0']);
    try {
      const fallbackHost = appDefault.bus.ReadVal({
        from: 'check',
        plugin: 'webApi',
        key: 'host',
        reason: '自检核验无 config.yaml 时默认回退 127.0.0.1',
      });
      if (fallbackHost !== '127.0.0.1') {
        errors.push(`[默认监听主机回退失败] 预期 127.0.0.1，实际=${fallbackHost}`);
      }
    } finally {
      await appDefault.close();
    }
  } finally {
    fs.rmSync(tempHostDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(tempFallbackDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 串联执行手机版静态托管、`/api/programs` 与 `Serve.js` 参数/主机配置全量回归探针。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 调用。
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 实例回调。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function 检查手机版托管与Serve入口(input) {
  await 检查手机版静态托管与防穿越(input.errors);
  await 检查Programs与Serve托管集成(input);
  await 检查Serve参数与Host读取(input.errors);
}
