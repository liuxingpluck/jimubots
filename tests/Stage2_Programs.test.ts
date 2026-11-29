/**
 * Stage 2 programs 外部服务托管插件真进程端到端集成测试：
 * 实跑真实子进程（apps/workbench/server/Main.ts）闭环，验证自动拉起、{dataDir} 替换、健康探活、
 * 随 JimuBots 退出连带杀净 0 孤儿残留、SEC-01 远端 401 鉴权、启停控制接口、配置热重载与 window_mode 校验。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import type { ProgramSnapshot } from '../src/plugins/programs/index.ts';
import * as checks from '../src/utils/Checks.ts';
import * as configIO from '../src/utils/ConfigIO.ts';
import * as testTmp from './TestTmp.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 判断某端口是否命中 JimuBots / 旧版保留运维端口段。 */
function isReservedOpsPort(port: number): boolean {
  if (port >= 30085 && port <= 30089) return true;

  return port >= 30185 && port <= 30189;
}

/** 分配一个本机 127.0.0.1 上的空闲端口（避开运维保留端口段）。 */
async function allocateFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await new Promise<number>((resolve, reject) => {
      const probeServer = net.createServer();
      probeServer.once('error', reject);
      probeServer.listen(0, '127.0.0.1', () => {
        const addr = probeServer.address();
        if (addr === null || typeof addr === 'string') {
          probeServer.close(() => reject(new Error('无法获取空闲端口号')));
          return;
        }
        const boundPort = addr.port;
        probeServer.close((closeErr) => {
          if (closeErr !== undefined) {
            reject(closeErr);
            return;
          }
          resolve(boundPort);
        });
      });
    });
    if (!isReservedOpsPort(port)) return port;
  }
  throw new Error('未能分配到非运维保留空闲端口');
}

/** 轮询条件直到满足或超时。 */
async function waitUntil<T>(
  checkFn: () => Promise<T | undefined>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await checkFn();
    if (hit !== undefined) return hit;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 100);
      timer.unref();
    });
  }
  throw new Error(`等待超时（${String(timeoutMs)}ms）：${description}`);
}

/** 断言目标 PID 对应的进程已彻底终止（process.kill(pid, 0) 抛出 ESRCH）。 */
function assertProcessDead(pid: number): void {
  assert.equal(pid > 0, true, `待检测 PID 必须为正整数，实际为 ${String(pid)}`);
  let thrownErr: unknown;
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    thrownErr = err;
  }
  assert.notEqual(thrownErr, undefined, `预期子进程 ${String(pid)} 已随主服务彻底退出，但仍存活`);
  const errnoCode = (thrownErr as { code?: unknown }).code;
  assert.equal(errnoCode, 'ESRCH', `预期退出错误码为 ESRCH，实际为 ${String(errnoCode)}`);
}

/** 构造拉起真实 apps/workbench/server/Main.ts 的测试 YAML。 */
function buildWorkbenchYaml(options: {
  workbenchPort: number;
  token?: string;
  autoStart?: boolean;
  windowMode?: string;
}): string {
  const autoStartVal = options.autoStart ?? true;
  const windowModeVal = options.windowMode ?? 'detachable';
  const tokenVal = options.token ?? '';
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${tokenVal}"`,
    'plugins:',
    '  - name: programs',
    'programs:',
    '  - name: workbench',
    '    title: "积木AI工作台（清单版）"',
    '    enabled: true',
    `    auto_start: ${String(autoStartVal)}`,
    '    command:',
    '      - bun',
    '      - apps/workbench/server/Main.ts',
    '      - serve',
    '      - --data',
    '      - "{dataDir}"',
    '      - --host',
    '      - 127.0.0.1',
    '      - --port',
    `      - "${String(options.workbenchPort)}"`,
    `    url: "http://127.0.0.1:${String(options.workbenchPort)}/"`,
    `    health_url: "http://127.0.0.1:${String(options.workbenchPort)}/api/workbench/health"`,
    `    window_mode: ${windowModeVal}`,
    '    kill_on_exit: true',
    '  - name: manual-only',
    '    title: "手动工具服务"',
    '    enabled: true',
    '    auto_start: false',
    '    command:',
    '      - bun',
    '      - -e',
    '      - "setInterval(() => {}, 1000)"',
    '    window_mode: embedded',
    '    kill_on_exit: true',
    '  - name: disabled-tool',
    '    title: "已禁用服务"',
    '    enabled: false',
    '    auto_start: true',
    '    command:',
    '      - bun',
    '      - -e',
    '      - "setInterval(() => {}, 1000)"',
    '    window_mode: external',
    '    kill_on_exit: true',
  ].join('\n');
}

/** 构造轻量 HTTP 健康检查子进程条目 YAML 片段（毫秒级启动，供热重载测试复用）。 */
function buildFastHttpProgramBlock(name: string, title: string, port: number, windowMode?: string): string[] {
  const inlineScript = [
    `Bun.serve({ hostname: "127.0.0.1", port: ${String(port)},`,
    ' fetch: () => Response.json({ ok: true }) });',
  ].join('');
  const lines = [
    `  - name: ${name}`,
    `    title: ${JSON.stringify(title)}`,
    '    command:',
    '      - bun',
    '      - -e',
    `      - ${JSON.stringify(inlineScript)}`,
    `    health_url: "http://127.0.0.1:${String(port)}/health"`,
  ];
  if (windowMode !== undefined) {
    lines.push(`    window_mode: ${windowMode}`);
  }
  return lines;
}

void test.describe('Stage 2 programs 外部服务托管插件真进程端到端集成测试', () => {
  void test.it(
    '真拉起 apps/workbench/server/Main.ts -> 健康探活 200 -> 退出连带杀净 0 孤儿残留（ESRCH）',
    { timeout: 45_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s2-prog-e2e-');
      const workbenchPort = await allocateFreePort();
      const yamlText = buildWorkbenchYaml({ workbenchPort });

      let trackedChildPid: number | undefined;
      try {
        const jimuApp = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlText,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const serverPort = jimuApp.server?.getPort() ?? 0;
          assert.equal(serverPort > 0, true);
          const baseUrl = `http://127.0.0.1:${String(serverPort)}`;

          //M 1. 轮询 GET /api/programs 确认 workbench 达到 running 并拿到真实子进程 PID。
          const runningProgram = await waitUntil(async () => {
            const listRes = await fetch(`${baseUrl}/api/programs`);
            if (listRes.status !== 200) return undefined;

            const listJson = (await listRes.json()) as { ok: boolean; programs: ProgramSnapshot[] };
            const wbItem = listJson.programs.find((prog) => prog.name === 'workbench');
            if (wbItem !== undefined && wbItem.status === 'running' && wbItem.pid !== null) {
              return wbItem;
            }
            return undefined;
          }, 25_000, 'workbench 达到 running 状态');

          assert.equal(runningProgram.title, '积木AI工作台（清单版）');
          assert.equal(runningProgram.windowMode, 'detachable');
          assert.equal(runningProgram.autoStart, true);
          assert.equal(runningProgram.killOnExit, true);
          assert.equal(runningProgram.lastError, '');
          assert.equal(runningProgram.url, `http://127.0.0.1:${String(workbenchPort)}/`);
          assert.equal(
            runningProgram.healthUrl,
            `http://127.0.0.1:${String(workbenchPort)}/api/workbench/health`,
          );

          const childPid = runningProgram.pid ?? 0;
          assert.equal(childPid > 0, true);
          trackedChildPid = childPid;
          //G 确认此时真实操作系统子进程存活。
          process.kill(childPid, 0);

          //M 2. 校验 auto_start: false 与 enabled: false 均保持 stopped。
          const listRes = await fetch(`${baseUrl}/api/programs`);
          const listJson = (await listRes.json()) as { ok: boolean; programs: ProgramSnapshot[] };
          const manualItem = listJson.programs.find((prog) => prog.name === 'manual-only');
          const disabledItem = listJson.programs.find((prog) => prog.name === 'disabled-tool');
          assert.equal(manualItem?.status, 'stopped');
          assert.equal(manualItem?.windowMode, 'embedded');
          assert.equal(disabledItem?.status, 'stopped');
          assert.equal(disabledItem?.windowMode, 'external');

          //M 3. 直连真实拉起的 workbench /api/workbench/health 探活并验证 {dataDir} 已替换生效。
          const wbHealthRes = await fetch(`http://127.0.0.1:${String(workbenchPort)}/api/workbench/health`);
          assert.equal(wbHealthRes.status, 200);
          const wbHealthJson = (await wbHealthRes.json()) as {
            ok: boolean;
            service: string;
            dataDirName: string;
          };
          assert.equal(wbHealthJson.ok, true);
          assert.equal(wbHealthJson.service, 'jimubots-workbench');
          assert.equal(wbHealthJson.dataDirName, path.basename(tmpDir));
        } finally {
          //M 4. 模拟 JimuBots 退出并断言子进程 100% 连带杀净（ESRCH）。
          await jimuApp.close();
        }

        assert.notEqual(trackedChildPid, undefined);
        assertProcessDead(trackedChildPid ?? 0);
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    'SEC-01 远端 401 鉴权防护与 POST /api/programs/:name/(start|stop|restart) 控制闭环',
    { timeout: 45_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s2-prog-ctrl-');
      const workbenchPort = await allocateFreePort();
      const remoteToken = 'prog-remote-secret-080';
      const yamlText = buildWorkbenchYaml({
        workbenchPort,
        token: remoteToken,
        autoStart: false,
      });

      const pidsToVerifyDead: number[] = [];
      try {
        const jimuApp = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: yamlText,
          startHttp: true,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const fastify = jimuApp.server?.getFastify();
          assert.notEqual(fastify, undefined);
          if (fastify === undefined) return;

          //G 1. 远端未携带令牌访问清单与控制接口一律拦截 401（SEC-01）。
          const remoteUnauthGet = await fastify.inject({
            method: 'GET',
            url: '/api/programs',
            remoteAddress: '198.51.100.80',
          });
          assert.equal(remoteUnauthGet.statusCode, 401);

          const remoteUnauthRestart = await fastify.inject({
            method: 'POST',
            url: '/api/programs/workbench/restart',
            remoteAddress: '198.51.100.80',
          });
          assert.equal(remoteUnauthRestart.statusCode, 401);

          const remoteUnauthStart = await fastify.inject({
            method: 'POST',
            url: '/api/programs/workbench/start',
            remoteAddress: '198.51.100.80',
          });
          assert.equal(remoteUnauthStart.statusCode, 401);

          //M 2. 携带合法 Bearer 令牌的远端请求放行，并通过接口完成 start -> restart -> stop 全流程。
          const authHeader = { authorization: `Bearer ${remoteToken}` };
          const authedList = await fastify.inject({
            method: 'GET',
            url: '/api/programs',
            remoteAddress: '198.51.100.80',
            headers: authHeader,
          });
          assert.equal(authedList.statusCode, 200);

          const startRes = await fastify.inject({
            method: 'POST',
            url: '/api/programs/workbench/start',
            remoteAddress: '198.51.100.80',
            headers: authHeader,
          });
          assert.equal(startRes.statusCode, 200);
          const startJson = startRes.json<{ ok: boolean; program: ProgramSnapshot }>();
          assert.equal(startJson.ok, true);
          assert.equal(startJson.program.status, 'running');
          const firstPid = startJson.program.pid ?? 0;
          assert.equal(firstPid > 0, true);
          pidsToVerifyDead.push(firstPid);

          const restartRes = await fastify.inject({
            method: 'POST',
            url: '/api/programs/workbench/restart',
            remoteAddress: '198.51.100.80',
            headers: authHeader,
          });
          assert.equal(restartRes.statusCode, 200);
          const restartJson = restartRes.json<{ ok: boolean; program: ProgramSnapshot }>();
          assert.equal(restartJson.ok, true);
          assert.equal(restartJson.program.status, 'running');
          assert.equal(restartJson.program.restartCount, 1);
          const secondPid = restartJson.program.pid ?? 0;
          assert.equal(secondPid > 0, true);
          assert.notEqual(secondPid, firstPid);
          pidsToVerifyDead.push(secondPid);
          assertProcessDead(firstPid);

          const stopRes = await fastify.inject({
            method: 'POST',
            url: '/api/programs/workbench/stop',
            remoteAddress: '198.51.100.80',
            headers: authHeader,
          });
          assert.equal(stopRes.statusCode, 200);
          const stopJson = stopRes.json<{ ok: boolean; program: ProgramSnapshot }>();
          assert.equal(stopJson.ok, true);
          assert.equal(stopJson.program.status, 'stopped');
          assert.equal(stopJson.program.pid, null);
          assertProcessDead(secondPid);

          //M 3. 未配置程序返回 404，已禁用程序启动返回 400。
          const missingRes = await fastify.inject({
            method: 'POST',
            url: '/api/programs/unknown-app/start',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(missingRes.statusCode, 404);

          const disabledStartRes = await fastify.inject({
            method: 'POST',
            url: '/api/programs/disabled-tool/start',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(disabledStartRes.statusCode, 400);
        } finally {
          await jimuApp.close();
        }

        for (const oldPid of pidsToVerifyDead) {
          assertProcessDead(oldPid);
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it('config/reloaded 热刷新：保留未改动存活服务、停掉移除项、拉起新增项', { timeout: 35_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s2-prog-reload-');
    const portKeep = await allocateFreePort();
    const portRemove = await allocateFreePort();
    const portAdded = await allocateFreePort();

    const initialYaml = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      'plugins:',
      '  - programs',
      'programs:',
      ...buildFastHttpProgramBlock('keep-wb', '保留工作台', portKeep),
      ...buildFastHttpProgramBlock('remove-wb', '待移除工作台', portRemove),
    ].join('\n');

    const reloadedYaml = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      'plugins:',
      '  - programs',
      'programs:',
      ...buildFastHttpProgramBlock('keep-wb', '保留工作台-改名不重启', portKeep, 'embedded'),
      ...buildFastHttpProgramBlock('added-wb', '新启用工作台', portAdded),
    ].join('\n');

    let keepPid = 0;
    let removePid = 0;
    let addedPid = 0;

    try {
      const jimuApp = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: initialYaml,
        startHttp: false,
      });

      try {
        await waitUntil(async () => {
          const keepSnap = jimuApp.ctx.programs.getProgram('keep-wb');
          const removeSnap = jimuApp.ctx.programs.getProgram('remove-wb');
          if (
            keepSnap?.status === 'running'
            && keepSnap.pid !== null
            && removeSnap?.status === 'running'
            && removeSnap.pid !== null
          ) {
            keepPid = keepSnap.pid;
            removePid = removeSnap.pid;
            return true;
          }
          return undefined;
        }, 15_000, 'keep-wb 与 remove-wb 初始启动');

        //M 触发 config/reloaded 并同步等待差量刷新完成。
        const nextConfig = configIO.parseAndCheckConfigYaml(reloadedYaml);
        jimuApp.ctx.resources.applyConfig(nextConfig);

        await waitUntil(async () => {
          const addedSnap = jimuApp.ctx.programs.getProgram('added-wb');
          const removedSnap = jimuApp.ctx.programs.getProgram('remove-wb');
          if (removedSnap === undefined && addedSnap?.status === 'running' && addedSnap.pid !== null) {
            addedPid = addedSnap.pid;
            return true;
          }
          return undefined;
        }, 15_000, '热重载后 remove-wb 下线且 added-wb 启动');

        //G 验证未改动的 keep-wb 保持原 PID 不断线，仅热更新元信息；remove-wb 进程彻底终止。
        const keepAfterReload = jimuApp.ctx.programs.getProgram('keep-wb');
        assert.equal(keepAfterReload?.pid, keepPid);
        assert.equal(keepAfterReload?.title, '保留工作台-改名不重启');
        assert.equal(keepAfterReload?.windowMode, 'embedded');
        assert.equal(keepAfterReload?.restartCount, 0);
        assertProcessDead(removePid);
      } finally {
        await jimuApp.close();
      }

      assert.equal(keepPid > 0, true);
      assert.equal(addedPid > 0, true);
      assertProcessDead(keepPid);
      assertProcessDead(addedPid);
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('Checks.checkProgramsConfig 校验 window_mode、SEC-03 cwd、SEC-05 URL 与配置模板合法性', () => {
    const parsedModes = checks.checkProgramsConfig([
      { name: 'app-default', command: ['bun', '-v'] },
      { name: 'app-emb', command: ['bun', '-v'], window_mode: 'embedded', auto_start: false, kill_on_exit: false },
      { name: 'app-ext', command: ['bun', '-v'], windowMode: 'external', title: '外部浏览器窗口' },
    ]);
    assert.equal(parsedModes[0].windowMode, 'detachable');
    assert.equal(parsedModes[0].title, 'app-default');
    assert.equal(parsedModes[0].autoStart, true);
    assert.equal(parsedModes[0].killOnExit, true);
    assert.equal(parsedModes[1].windowMode, 'embedded');
    assert.equal(parsedModes[1].autoStart, false);
    assert.equal(parsedModes[1].killOnExit, false);
    assert.equal(parsedModes[2].windowMode, 'external');
    assert.equal(parsedModes[2].title, '外部浏览器窗口');

    //G 放行本机 30184 非运维端口，拦死无效 window_mode、原型保留键、重复名、越界 cwd 与 SSRF URL。
    assert.doesNotThrow(() =>
      checks.checkProgramsConfig([
        {
          name: 'wb',
          command: ['bun', 'apps/workbench/server/Main.ts'],
          cwd: 'apps/workbench',
          url: 'http://127.0.0.1:30184/',
          health_url: 'http://127.0.0.1:30184/api/workbench/health',
        },
      ]),
    );

    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'bad-mode', command: ['bun', '-v'], window_mode: 'popup' }]),
      /不支持的值/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'constructor', command: ['bun', '-v'] }]),
      /非法托管程序名/u,
    );
    assert.throws(
      () =>
        checks.checkProgramsConfig([
          { name: 'dup', command: ['bun', '-v'] },
          { name: 'dup', command: ['bun', '-v'] },
        ]),
      /重复程序名/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'empty-cmd', command: [] }]),
      /非空字符串数组/u,
    );
    assert.throws(
      () => checks.checkProgramsConfig([{ name: 'bad-cwd', command: ['bun', '-v'], cwd: '../outside' }]),
      /目录穿越/u,
    );
    assert.throws(
      () =>
        checks.checkProgramsConfig([
          { name: 'bad-health', command: ['bun', '-v'], health_url: 'http://169.254.169.254/latest' },
        ]),
      /SEC-05/u,
    );
    assert.throws(
      () =>
        checks.checkProgramsConfig([
          { name: 'ops-port', command: ['bun', '-v'], health_url: 'http://127.0.0.1:30186/api/health' },
        ]),
      /SEC-05/u,
    );

    //M 校验仓库根目录 config.example.yaml 可直接通过 ConfigIO.parseAndCheckConfigYaml，且工作台已同源收编不再自启 :30184。
    const exampleYamlText = fs.readFileSync(path.join(REPO_ROOT, 'config.example.yaml'), 'utf8');
    const exampleConfig = configIO.parseAndCheckConfigYaml(exampleYamlText);
    const exampleWorkbench = exampleConfig.programs.find((prog) => prog.name === 'workbench');
    assert.equal(exampleWorkbench, undefined);
  });
});
