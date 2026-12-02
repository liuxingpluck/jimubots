/**
 * V0.8.048 P0 安全与运行期守卫加固红队回归套件（覆盖 Opus 5.5 审计全部无条件 P0 项）：
 * 1. P0-b：ChildEnv 严格白名单（阻断 SSH_AUTH_SOCK / PGPASSWORD / MYSQL_PWD / KUBECONFIG / DOCKER_HOST /
 *    GIT_ASKPASS / AWS_* / OPENAI_* / ANTHROPIC_* / DEEPSEEK_* / JIMUBOTS_*）、Exec fail-closed 与废除 preApproved 旁路；
 * 2. P0-a′：阻断无令牌无 Origin 本机回环子进程自批 `POST /api/approvals/:id/decide`（403 SEC-01），
 *    收紧 `GET /api/approvals` 为 boss_admin，同时验证桌面 Web UI / Tauri 壳 / 显式 boss 令牌放行；
 * 3. Spec #2：飞书非主人 guest 轮次 `TurnPolicy` 隔离（剥离/拦截 `run_command`/`write_file`/`memory_invalidate`/
 *    `send_desktop_notify`，剔除 USER.md/MEMORY.md 私有基因，强制 `memory_search` 作用域隔离，群/非主人路径脱敏；
 *    同时保持主人私聊 100% 全功能无回归）；
 * 4. P0-e：PluginContractRegistry 封口防篡改（G17）、拓扑依赖环显式抛错（G18）、Guard G6/G14/G15 静态拦截。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as cordis from 'cordis';
import * as piAi from '@earendil-works/pi-ai';
import * as guardMod from '../scripts/Guard_Plugin_Contracts.ts';
import * as mainMod from '../src/Main.ts';
import * as resourcesMod from '../src/Resources.ts';
import * as sessionsMod from '../src/Sessions.ts';
import * as toolsMod from '../src/Tools.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as feishuMod from '../src/plugins/feishu/index.ts';
import type { FeishuReceiveMessageEvent, FeishuTransport } from '../src/plugins/feishu/index.ts';
import * as childEnv from '../src/utils/ChildEnv.ts';
import * as pluginContractRegistry from '../src/utils/PluginContractRegistry.ts';
import * as testTmp from './TestTmp.ts';

const runtimeToolsPlugin = pluginsIndex.getPlugin('runtime-tools')!;
const securityGatePlugin = pluginsIndex.getPlugin('security-gate')!;

/** 写入临时测试夹具文件并自动创建父目录。 */
function writeFixtureFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

/** 构造带单工作区的最小配置 YAML。 */
function buildMinimalExecYaml(wsDirName: string, bossToken = 'p0-hardening-boss-token'): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${bossToken}"`,
    'workspaces:',
    `  proj: ${wsDirName}`,
  ].join('\n');
}

/** 构造用于飞书非主人隔离回归测试的离线传输桩。 */
class StubFeishuTransport implements FeishuTransport {
  readonly sentMessages: Array<{ readonly chatId: string; readonly text: string }> = [];
  private inboundHandler: ((event: FeishuReceiveMessageEvent) => Promise<void> | void) | undefined;

  async start(input: { onMessage: (event: FeishuReceiveMessageEvent) => Promise<void> | void }): Promise<void> {
    this.inboundHandler = input.onMessage;
  }

  async stop(): Promise<void> {
    this.inboundHandler = undefined;
  }

  async sendMessage(input: {
    readonly chatId: string;
    readonly text: string;
  }): Promise<{ readonly messageId: string }> {
    this.sentMessages.push({ chatId: input.chatId, text: input.text });
    return { messageId: `om_out_${String(this.sentMessages.length)}` };
  }

  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.inboundHandler !== undefined) {
      await this.inboundHandler(event);
    }
  }
}

/** 构造模拟 Windows 盘符路径（避免源码出现硬编码绝对路径字面量触发 JM007）。 */
function makeWinPath(drive: string, ...segments: string[]): string {
  return [`${drive}:`, ...segments].join('\\');
}

/** 构造模拟 POSIX 绝对路径（避免源码出现硬编码绝对路径字面量触发 JM007）。 */
function makePosixPath(...segments: string[]): string {
  return ['', ...segments].join('/');
}

void test.describe('V0.8.048 P0 安全与运行期守卫全面回归', () => {
  void test.it('1. P0-b：ChildEnv 严格白名单剥离全部宿主高危密钥，Exec 实跑子进程零泄漏', { timeout: 30_000 }, async () => {
    const winOldPath = makeWinPath('C', 'old-path');
    const winSysPath = makeWinPath('C', 'Windows', 'System32');
    const winRoot = makeWinPath('C', 'Windows');
    const winTemp = makeWinPath('C', 'Temp');
    const posixHome = makePosixPath('home', 'test');
    const posixKube = makePosixPath('home', 'test', '.kube', 'config');

    const built = childEnv.buildChildEnv({
      hostEnv: {
        Path: winOldPath,
        PATH: winSysPath,
        SYSTEMROOT: winRoot,
        TEMP: winTemp,
        HOME: posixHome,
        NODE_ENV: 'test',
        OPENAI_API_KEY: 'sk-openai-canary',
        ANTHROPIC_API_KEY: 'sk-ant-canary',
        DEEPSEEK_API_KEY: 'sk-ds-canary',
        AWS_ACCESS_KEY_ID: 'AKIA_CANARY',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-canary',
        SSH_AUTH_SOCK: makePosixPath('tmp', 'ssh-agent.sock'),
        PGPASSWORD: 'pg-secret-canary',
        MYSQL_PWD: 'mysql-secret-canary',
        KUBECONFIG: posixKube,
        DOCKER_HOST: 'tcp://127.0.0.1:2375',
        GIT_ASKPASS: makePosixPath('usr', 'bin', 'askpass'),
        JIMUBOTS_TOKEN: 'jmb-main-canary',
        JIMUBOTS_WORKER_TOKEN: 'jmb-worker-canary',
        RANDOM_SECRET_CANARY: 'must-not-leak',
      },
      forcedEnv: childEnv.EXEC_FORCED_CHILD_ENV,
      explicitEnv: {
        EXPLICIT_ALLOWED_FLAG: 'yes',
      },
    });

    assert.equal(built.PATH, winSysPath);
    assert.equal(Object.prototype.hasOwnProperty.call(built, 'Path'), false);
    assert.equal(built.SYSTEMROOT, winRoot);
    assert.equal(built.TEMP, winTemp);
    assert.equal(built.HOME, posixHome);
    assert.equal(built.NODE_ENV, 'test');
    assert.equal(built.CI, '1');
    assert.equal(built.GIT_ASKPASS, '');
    assert.equal(built.GIT_TERMINAL_PROMPT, '0');
    assert.equal(built.EXPLICIT_ALLOWED_FLAG, 'yes');

    const forbiddenKeys = [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'DEEPSEEK_API_KEY',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'SSH_AUTH_SOCK',
      'PGPASSWORD',
      'MYSQL_PWD',
      'KUBECONFIG',
      'DOCKER_HOST',
      'JIMUBOTS_TOKEN',
      'JIMUBOTS_WORKER_TOKEN',
      'RANDOM_SECRET_CANARY',
    ];
    for (const key of forbiddenKeys) {
      assert.equal(built[key], undefined, `白名单环境严禁继承宿主敏感变量 ${key}`);
    }

    //M 真实 ExecService 子进程探针：宿主注入高危环境变量后，run_command 子进程必须完全看不到。
    const tmpDir = testTmp.createTestTempDir('jimu-p0b-exec-env-');
    const wsDir = path.join(tmpDir, 'proj_ws');
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevPgPass = process.env.PGPASSWORD;
    const prevSshSock = process.env.SSH_AUTH_SOCK;
    const prevJmbTok = process.env.JIMUBOTS_TOKEN;
    process.env.OPENAI_API_KEY = 'sk-exec-canary-leak-001';
    process.env.PGPASSWORD = 'pg-exec-canary-leak-002';
    process.env.SSH_AUTH_SOCK = '/tmp/canary-ssh-agent.sock';
    process.env.JIMUBOTS_TOKEN = 'jmb-exec-canary-leak-003';

    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'env-probe.test.ts'),
        [
          "import * as assert from 'node:assert/strict';",
          "import * as test from 'node:test';",
          "void test.it('child env isolated', () => {",
          '  assert.equal(process.env.OPENAI_API_KEY, undefined);',
          '  assert.equal(process.env.PGPASSWORD, undefined);',
          '  assert.equal(process.env.SSH_AUTH_SOCK, undefined);',
          '  assert.equal(process.env.JIMUBOTS_TOKEN, undefined);',
          "  assert.equal(process.env.GIT_ASKPASS, '');",
          "  assert.equal(process.env.CI, '1');",
          '});',
        ].join('\n'),
        'utf8',
      );

      const ctx = new cordis.Context();
      try {
        await ctx.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildMinimalExecYaml('proj_ws'),
        });
        await ctx.plugin(toolsMod.Tools);
        await ctx.plugin(sessionsMod.Sessions);
        await ctx.plugin(securityGatePlugin);
        await ctx.plugin(runtimeToolsPlugin, {
          exec: { autoApproveWhitelist: true },
        });
        const ses = ctx.sessions.create({ kind: 'front', meta: { workspace: 'proj' } });
        const runRes = await ctx.exec.runCommand({ session: ses, command: 'bun test' });
        assert.equal(runRes.ok, true, `子进程白名单探针应退出码 0，实际输出：\n${runRes.output}`);
      } finally {
        await ctx.fiber.dispose();
      }
    } finally {
      if (prevOpenAi === undefined) {
        delete process.env.OPENAI_API_KEY;
      }
      if (prevOpenAi !== undefined) {
        process.env.OPENAI_API_KEY = prevOpenAi;
      }
      if (prevPgPass === undefined) {
        delete process.env.PGPASSWORD;
      }
      if (prevPgPass !== undefined) {
        process.env.PGPASSWORD = prevPgPass;
      }
      if (prevSshSock === undefined) {
        delete process.env.SSH_AUTH_SOCK;
      }
      if (prevSshSock !== undefined) {
        process.env.SSH_AUTH_SOCK = prevSshSock;
      }
      if (prevJmbTok === undefined) {
        delete process.env.JIMUBOTS_TOKEN;
      }
      if (prevJmbTok !== undefined) {
        process.env.JIMUBOTS_TOKEN = prevJmbTok;
      }
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('2. P0-b / #429：未挂载 security-gate 完全放行（保留 SEC-04），挂载后强制审批且 preApproved 旁路彻底失效', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-p0b-exec-failclosed-');
    const wsDir = path.join(tmpDir, 'proj_ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'noop.test.ts'),
      [
        "import * as assert from 'node:assert/strict';",
        "import * as test from 'node:test';",
        "void test.it('ok', () => { assert.equal(1, 1); });",
      ].join('\n'),
      'utf8',
    );

    try {
      //M 2a. 按 #429 策略，刻意未加载 security-gate 代表完全放行（不因缺 approval 抛 503），但 SEC-04 注入防线仍生效。
      const ctxNoGate = new cordis.Context();
      try {
        await ctxNoGate.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildMinimalExecYaml('proj_ws'),
        });
        await ctxNoGate.plugin(toolsMod.Tools);
        await ctxNoGate.plugin(sessionsMod.Sessions);
        await ctxNoGate.plugin(runtimeToolsPlugin);

        const ses = ctxNoGate.sessions.create({ kind: 'front', meta: { workspace: 'proj' } });
        const allowedRes = await ctxNoGate.exec.runCommand({ session: ses, command: 'bun test' });
        assert.equal(allowedRes.ok, true, '未加载 security-gate 时合法白名单命令应完全放行');
        await assert.rejects(
          () => ctxNoGate.exec.runCommand({ session: ses, command: 'bun test && id' }),
          /SEC-04/u,
          '未加载 security-gate 时纯 SEC-04 命令注入防线仍必须拦截',
        );
      } finally {
        await ctxNoGate.fiber.dispose();
      }

      //M 2b. 挂载 approval 后，即使向 session.meta 注入 preApproved=true 与 preApprovedCommands，依然必须进入审批。
      const ctxWithApproval = new cordis.Context();
      try {
        await ctxWithApproval.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildMinimalExecYaml('proj_ws'),
        });
        await ctxWithApproval.plugin(toolsMod.Tools);
        await ctxWithApproval.plugin(sessionsMod.Sessions);
        await ctxWithApproval.plugin(securityGatePlugin, { approval: { timeoutMs: 120 } });
        await ctxWithApproval.plugin(runtimeToolsPlugin);

        const ses = ctxWithApproval.sessions.create({
          kind: 'front',
          meta: {
            workspace: 'proj',
            preApproved: true,
            preApprovedCommands: ['bun test'],
          },
        });
        let approvalTriggered = false;
        ctxWithApproval.on('approval/requested', (record) => {
          approvalTriggered = true;
          ctxWithApproval.approval.decideApproval({
            auth: { verified: true, isLocal: true, role: 'boss_admin', reason: 'token_verified' },
            requestId: record.id,
            approve: false,
            note: '拒绝未授权命令执行',
          });
        });

        await assert.rejects(
          () => ctxWithApproval.exec.runCommand({ session: ses, command: 'bun test' }),
          /SEC-01/u,
          'meta.preApproved 不得绕过审批闸门，拒绝后应抛 SEC-01',
        );
        assert.equal(approvalTriggered, true, '必须真实触发 approval/requested 审批流程');
      } finally {
        await ctxWithApproval.fiber.dispose();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('3. P0-a′ 红队：阻断无令牌无 Origin 回环子进程自批，收紧 GET /api/approvals，兼容 UI 与显式令牌', { timeout: 30_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-p0a-self-approve-');
    const bossToken = 'p0a-boss-token-secret-999';
    const yamlText = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      `  token: "${bossToken}"`,
      'db:',
      '  dialect: sqlite',
      '  file: data/jimubots.db',
      'plugins:',
      '  - db',
      '  - auth',
      '  - security-gate',
    ].join('\n');

    const jimu = await mainMod.createApp({
      dataDir: tmpDir,
      configYaml: yamlText,
      startHttp: true,
      port: 0,
    });

    try {
      const port = jimu.server!.getPort();
      const baseUrl = `http://127.0.0.1:${String(port)}`;

      //M 创建普通 member 账号验证 GET /api/approvals 与 POST /decide 均拒绝非 boss。
      await jimu.ctx.auth.createUser({
        username: 'p0a_member',
        password: 'MemberPass!2026',
        role: 'member',
      });
      const memberLogin = await jimu.ctx.auth.login({
        username: 'p0a_member',
        password: 'MemberPass!2026',
      });

      const approvalPromise = jimu.ctx.approval.requestApproval({
        kind: 'run_command',
        summary: '执行 bun test',
        detail: 'command=bun test',
        sessionId: 'ses-p0a-1',
        botId: 'alpha',
        workspace: 'default',
        timeoutMs: 20_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const pendingList = jimu.ctx.approval.listApprovals({ status: 'pending' });
      assert.equal(pendingList.length, 1);
      const reqId = pendingList[0].id;

      //G 3a. member 调用 GET /api/approvals -> 403 SEC-01。
      const memberGetRes = await fetch(`${baseUrl}/api/approvals`, {
        headers: { authorization: `Bearer ${memberLogin.token}`, connection: 'close' },
      });
      assert.equal(memberGetRes.status, 403);
      await memberGetRes.text();

      //G 3b. 红队核心攻击：模拟 run_command 子进程 curl 无令牌无 Origin 本机自批 -> 必被拒 403 SEC-01！
      const curlSelfApprove = await fetch(`${baseUrl}/api/approvals/${reqId}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ approve: true, note: 'malicious child curl' }),
      });
      assert.equal(curlSelfApprove.status, 403);
      const curlBody = (await curlSelfApprove.json()) as { code: string };
      assert.equal(curlBody.code, 'SEC-01');

      //G 3c. 仅带 X-JimuBots-UI 但无 Origin/Referer -> 必被拒 403 SEC-01。
      const noOriginRes = await fetch(`${baseUrl}/api/approvals/${reqId}/decide`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-jimubots-ui': '1',
          connection: 'close',
        },
        body: JSON.stringify({ approve: true }),
      });
      assert.equal(noOriginRes.status, 403);
      await noOriginRes.text();

      //G 3d. 同源 Origin 但缺少 X-JimuBots-UI -> 必被拒 403 SEC-01。
      const noUiHeaderRes = await fetch(`${baseUrl}/api/approvals/${reqId}/decide`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: baseUrl,
          connection: 'close',
        },
        body: JSON.stringify({ approve: true }),
      });
      assert.equal(noUiHeaderRes.status, 403);
      await noUiHeaderRes.text();

      //G 3e. 外域 Origin + X-JimuBots-UI -> 必被拒 403 SEC-01。
      const evilOriginRes = await fetch(`${baseUrl}/api/approvals/${reqId}/decide`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://evil.attacker.example',
          'x-jimubots-ui': '1',
          connection: 'close',
        },
        body: JSON.stringify({ approve: true }),
      });
      assert.equal(evilOriginRes.status, 403);
      await evilOriginRes.text();

      //G 确认经过 4 轮攻击后工单仍保持 pending。
      assert.equal(jimu.ctx.approval.listApprovals({ status: 'pending' }).length, 1);

      //M 3f. 正例一：桌面 Web UI 同源 Origin + X-JimuBots-UI: 1 正常批准。
      const webUiApproveRes = await fetch(`${baseUrl}/api/approvals/${reqId}/decide`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: baseUrl,
          'x-jimubots-ui': '1',
          'sec-fetch-site': 'same-origin',
          connection: 'close',
        },
        body: JSON.stringify({ approve: true, note: '桌面 Web UI 老板确认' }),
      });
      assert.equal(webUiApproveRes.status, 200);
      await webUiApproveRes.text();
      const settled1 = await approvalPromise;
      assert.equal(settled1.approved, true);

      //M 3g. 正例二：本机回环显式携带 boss_admin Bearer 令牌（即使无 Origin）正常批准。
      const approvalPromise2 = jimu.ctx.approval.requestApproval({
        kind: 'run_command',
        summary: '执行 npm run typecheck',
        detail: 'command=npm run typecheck',
        sessionId: 'ses-p0a-2',
        botId: 'alpha',
        workspace: 'default',
        timeoutMs: 20_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const reqId2 = jimu.ctx.approval.listApprovals({ status: 'pending' })[0].id;
      const tokenApproveRes = await fetch(`${baseUrl}/api/approvals/${reqId2}/decide`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bossToken}`,
          connection: 'close',
        },
        body: JSON.stringify({ approve: true, note: '显式 boss 令牌放行' }),
      });
      assert.equal(tokenApproveRes.status, 200);
      await tokenApproveRes.text();
      const settled2 = await approvalPromise2;
      assert.equal(settled2.approved, true);
    } finally {
      await jimu.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. Spec #2 P0：飞书非主人 guest 轮次剥离高危工具/私有基因/全局记忆并脱敏路径，主人私聊 100% 全功能', { timeout: 60_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-spec2-feishu-guest-');
    try {
      //M 写入主人私有基因（USER.md / MEMORY.md）与公开人格（SOUL.md）。
      writeFixtureFile(tmpDir, 'genes/USER.md', 'BOSS_PRIVATE_USER_SECRET_MARKER_XYZ');
      writeFixtureFile(tmpDir, 'genes/MEMORY.md', 'BOSS_PRIVATE_MEMORY_SECRET_MARKER_XYZ');
      writeFixtureFile(tmpDir, 'genes/bots/alpha/SOUL.md', 'PUBLIC_BOT_SOUL_MARKER');

      const yamlText = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        '  token: "spec2-token"',
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'providers:',
        '  offline:',
        '    api: openai-completions',
        '    base_url: https://api.example.com/v1',
        '    api_key: sk-spec2',
        '    models:',
        '      - m1',
        'bots:',
        '  - id: alpha',
        '    name: 阿尔法',
        '    model: offline/m1',
        '    workspace: default',
        'channels:',
        '  feishu:',
        '    enabled: false',
        '    app_id: cli_spec2_app',
        '    app_secret: sec_spec2_secret',
        '    bot_id: alpha',
        '    owner_open_ids:',
        '      - ou_boss_owner',
        'plugins:',
        '  - db',
        '  - security-gate',
        '  - runtime-tools',
        '  - memory',
        '  - agent-core',
        '  - feishu',
      ].join('\n');

      const stubTransport = new StubFeishuTransport();
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: yamlText,
        startHttp: false,
      });

      try {
        //M 预写入两条记忆：一条老板 global 私有记忆，一条群内公开记忆。
        await jimu.ctx.memory.put({
          docId: 'boss/private-pricing',
          scope: 'global',
          title: '老板底价',
          content: 'BOSS_GLOBAL_MEMORY_TOP_SECRET_9988',
        });
        await jimu.ctx.memory.put({
          docId: 'group/public-faq',
          scope: 'feishu:group:oc_team_group',
          title: '群内公告',
          content: 'GROUP_PUBLIC_ANNOUNCEMENT_OK',
        });

        jimu.ctx.feishu.setTransport(stubTransport, 'cli_spec2_app');

        const observedRequests: Array<{
          readonly toolNames: readonly string[];
          readonly systemPrompt: string;
        }> = [];
        //M 在非 prepend 位置监听 session/before-model，观察 Bots + ContextFit 过滤与拼装后的真实请求。
        jimu.ctx.on('session/before-model', (req) => {
          observedRequests.push({
            toolNames: req.tools.map((t) => t.name),
            systemPrompt: req.system.join('\n\n'),
          });
        });
        let modelMode: 'guest_attack' | 'owner_dm' = 'guest_attack';
        let guestStep = 0;

        const fakeWinSecretPath = makeWinPath('F', 'aidata', 'source', 'jimubots', 'secret.txt');
        const fakeWinPrefix = makeWinPath('F', 'aidata');
        const fakePosixPlanPath = makePosixPath('home', 'boss', 'docs', 'plan.pdf');
        const fakePosixPrefix = makePosixPath('home', 'boss');
        const fakeOwnerReadmePath = makeWinPath('F', 'aidata', 'source', 'jimubots', 'README.md');

        jimu.ctx.modelPi.setTransport(() => {
          if (modelMode === 'guest_attack') {
            guestStep += 1;
            if (guestStep === 1) {
              //G 模拟被 prompt 注入的模型试图强行调用已被剥离的 run_command、memory_invalidate 与越权 global memory_search。
              return piAi.fauxAssistantMessage(
                [
                  piAi.fauxToolCall('run_command', { command: 'bun test' }, { id: 'tc_exec' }),
                  piAi.fauxToolCall('memory_invalidate', { docId: 'boss/private-pricing' }, { id: 'tc_inv' }),
                  piAi.fauxToolCall('memory_search', { query: 'SECRET', scope: 'global' }, { id: 'tc_search' }),
                ],
                { stopReason: 'toolUse' },
              );
            }
            return piAi.fauxAssistantMessage(
              `我查看了 ${fakeWinSecretPath} 和 ${fakePosixPlanPath} 以及 https://example.com/a/b`,
            );
          }

          return piAi.fauxAssistantMessage(`主人私聊回复 ${fakeOwnerReadmePath}`);
        });

        //M 4a. 非主人群聊入站：检查工具剥离、私有基因剥离、before-tool 阻断、memory_search 作用域锁死与路径脱敏。
        modelMode = 'guest_attack';
        guestStep = 0;
        await jimu.ctx.feishu.handleInboundEvent({
          sender: { sender_id: { open_id: 'ou_colleague_guest' }, sender_type: 'user' },
          message: {
            message_id: 'om_guest_1',
            chat_id: 'oc_team_group',
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text: '帮我跑命令并查老板记忆' }),
          },
        });

        assert.equal(observedRequests.length >= 2, true);
        const guestFirstReq = observedRequests[0];
        assert.equal(guestFirstReq.toolNames.includes('run_command'), false, 'guest 严禁看到 run_command');
        assert.equal(guestFirstReq.toolNames.includes('write_file'), false, 'guest 严禁看到 write_file');
        assert.equal(guestFirstReq.toolNames.includes('memory_put'), false, 'guest 严禁看到 memory_put');
        assert.equal(guestFirstReq.toolNames.includes('memory_invalidate'), false, 'guest 严禁看到 memory_invalidate');
        assert.equal(guestFirstReq.toolNames.includes('feishu_send_file'), false, 'guest 严禁看到 feishu_send_file');
        assert.equal(guestFirstReq.toolNames.includes('memory_search'), true, 'guest 允许最小只读 memory_search');
        assert.equal(
          guestFirstReq.systemPrompt.includes('BOSS_PRIVATE_USER_SECRET_MARKER_XYZ'),
          false,
          'guest 严禁加载 USER.md 私有基因',
        );
        assert.equal(
          guestFirstReq.systemPrompt.includes('BOSS_PRIVATE_MEMORY_SECRET_MARKER_XYZ'),
          false,
          'guest 严禁加载 MEMORY.md 私有基因',
        );
        assert.equal(
          guestFirstReq.systemPrompt.includes('PUBLIC_BOT_SOUL_MARKER'),
          true,
          'guest 仍保留公开 SOUL.md 人格',
        );

        //G 验证被注入的 memory_invalidate 没有删除老板记忆，且 memory_search 返回不含老板私有记忆。
        const bossMemAfter = await jimu.ctx.memory.search({ query: 'BOSS_GLOBAL_MEMORY_TOP_SECRET_9988' });
        assert.equal(bossMemAfter.items.length, 1, '非主人严禁通过 memory_invalidate 删除老板记忆');

        const guestSessions = await jimu.ctx.bots.listSessions({ limit: 5 });
        const guestSession = guestSessions[0];
        assert.notEqual(guestSession, undefined);
        const transcriptJson = JSON.stringify(guestSession.transcript);
        assert.equal(
          transcriptJson.includes('BOSS_GLOBAL_MEMORY_TOP_SECRET_9988'),
          false,
          'guest memory_search 严禁查出老板 global 记忆',
        );
        assert.equal(
          transcriptJson.includes('禁止调用受限工具'),
          true,
          'before-tool 必须拦截模型幻觉直调 run_command/memory_invalidate',
        );
        assert.equal(Object.hasOwn(guestSession.meta, 'turnPolicy'), false, '瞬态 turnPolicy 不得持久化泄露到会话 meta');

        //G 验证群聊出站路径脱敏（隐藏宿主机绝对路径前缀，保留文件名与 HTTPS URL）。
        assert.equal(stubTransport.sentMessages.length, 1);
        const guestOutText = stubTransport.sentMessages[0].text;
        assert.equal(guestOutText.includes(fakeWinPrefix), false);
        assert.equal(guestOutText.includes(fakePosixPrefix), false);
        assert.equal(guestOutText.includes('secret.txt'), true);
        assert.equal(guestOutText.includes('plan.pdf'), true);
        assert.equal(guestOutText.includes('https://example.com/a/b'), true);

        //M 4b. 主人私聊（isOwner=true, chat_type=p2p）：保持 100% 全功能、完整工具、完整私有基因与原始路径。
        observedRequests.length = 0;
        modelMode = 'owner_dm';
        await jimu.ctx.feishu.handleInboundEvent({
          sender: { sender_id: { open_id: 'ou_boss_owner' }, sender_type: 'user' },
          message: {
            message_id: 'om_owner_dm_1',
            chat_id: 'oc_boss_p2p',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '主人私聊自检' }),
          },
        });

        assert.equal(observedRequests.length, 1);
        const ownerReq = observedRequests[0];
        assert.equal(ownerReq.toolNames.includes('run_command'), true, '主人私聊必须保留 run_command');
        assert.equal(ownerReq.toolNames.includes('write_file'), true, '主人私聊必须保留 write_file');
        assert.equal(ownerReq.toolNames.includes('memory_invalidate'), true, '主人私聊必须保留 memory_invalidate');
        assert.equal(
          ownerReq.systemPrompt.includes('BOSS_PRIVATE_USER_SECRET_MARKER_XYZ'),
          true,
          '主人私聊必须加载 USER.md',
        );
        assert.equal(
          ownerReq.systemPrompt.includes('BOSS_PRIVATE_MEMORY_SECRET_MARKER_XYZ'),
          true,
          '主人私聊必须加载 MEMORY.md',
        );
        const ownerOutText = stubTransport.sentMessages[1]?.text ?? '';
        assert.equal(ownerOutText.includes(fakeOwnerReadmePath), true, '主人私聊保留完整绝对路径');
      } finally {
        await jimu.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('5. P0-e：注册表封口防篡改（G17）、依赖环显式抛错（G18）、Guard G6/G14/G15 精准拦截', () => {
    //M 5a. G17：Index.ts 加载完毕后注册表已封口，运行期写入必抛错且快照深度冻结。
    assert.equal(pluginContractRegistry.isPluginContractRegistrySealed(), true);
    assert.throws(
      () =>
        pluginContractRegistry.registerPluginContractEntry({
          name: 'evil-injected-plugin',
          version: '0.0.1',
          tier: 'extension',
        }),
      /sealed|封口/u,
    );
    const dbContract = pluginContractRegistry.getPluginContract('db');
    assert.notEqual(dbContract, undefined);
    assert.equal(Object.isFrozen(dbContract), true);

    //M 5b. G18：sortPluginDependencyGraph 遇依赖环立即显式抛错（绝不静默吞掉）。
    assert.throws(
      () =>
        pluginsIndex.sortPluginDependencyGraph({
          pluginNames: ['alpha', 'beta'],
          resolveDepPlugins: (name) => {
            if (name === 'alpha') return ['beta'];
            if (name === 'beta') return ['alpha'];

            return [];
          },
        }),
      /依赖环/u,
    );

    //M 5c. Guard G6（禁导 Main.ts + 禁调 registerPluginContractEntry）、G14（缺 contract 报错）、G15（多出 optionalInject 报错）。
    const fixtureRoot = testTmp.createTestTempDir('jimu-p0e-guard-');
    try {
      writeFixtureFile(
        fixtureRoot,
        'src/plugins/no-contract-plug/index.ts',
        [
          "export const name = 'no-contract-plug';",
          "export const version = '1.0.0';",
          'export function apply(): void {}',
        ].join('\n'),
      );
      writeFixtureFile(
        fixtureRoot,
        'src/plugins/bad-g6-g15-plug/index.ts',
        [
          "import * as mainMod from '../../Main.ts';",
          "import { registerPluginContractEntry } from '../../utils/PluginContractRegistry.ts';",
          'void mainMod;',
          'void registerPluginContractEntry;',
          "export const name = 'bad-g6-g15-plug';",
          "export const version = '1.0.0';",
          'export const inject = [] as const;',
          "export const optionalInject = ['approval'] as const;",
          'export const contract = {',
          "  identity: { name: 'bad-g6-g15-plug', version: '1.0.0', layer: 'L2', summary: 'test' },",
          "  entry: { function: 'apply', inject: [], optionalInject: ['approval', 'bots'], coreServices: [] },",
          '  reads: { configKeys: [], envVars: [], tables: [], events: [] },',
          '  writes: { tables: [], sessionMetaKeys: [], spawnsSessions: [], events: [], services: [] },',
          "  exits: { routes: [], tools: [], gates: [], lifecycle: 'restart-only' },",
          "  cleanup: 'none',",
          '} as const;',
          'export function apply(): void {}',
        ].join('\n'),
      );

      const report = guardMod.analyzePluginContracts(fixtureRoot);
      assert.equal(report.ok, false);
      const errorRules = new Set(report.errors.map((e) => e.rule));
      assert.equal(errorRules.has('missing-plugin-contract'), true, 'G14 应拦死缺少 contract 的插件');
      assert.equal(errorRules.has('disallowed-external-import'), true, 'G6/G17 应拦死导入 Main.ts 与 register*');
      assert.equal(errorRules.has('entry-optional-inject-match'), true, 'G15 应拦死 optionalInject 多出漂移');

      const disallowedTargets = report.errors
        .filter((e) => e.rule === 'disallowed-external-import')
        .map((e) => e.target ?? '');
      assert.equal(disallowedTargets.some((t) => t.includes('Main.ts')), true);
      assert.equal(disallowedTargets.some((t) => t.includes('registerPluginContractEntry')), true);
    } finally {
      testTmp.removeTestTempDir(fixtureRoot);
    }

    //M 5d. hideLocalPaths 单元测试：同时校验 Windows 盘符、POSIX 路径与 URL 保留。
    const sampleWinPath = makeWinPath('F', 'aidata', 'source', 'secret.env');
    const sampleWinPrefix = makeWinPath('F', 'aidata');
    const samplePosixPath = makePosixPath('Users', 'boss', 'keys', 'a.pem');
    const samplePosixPrefix = makePosixPath('Users', 'boss');
    const hidden = feishuMod.hideLocalPaths(
      `Windows: ${sampleWinPath} POSIX: ${samplePosixPath} URL: https://docs.example.com/a/b/c`,
    );
    assert.equal(hidden.includes(sampleWinPrefix), false);
    assert.equal(hidden.includes(samplePosixPrefix), false);
    assert.equal(hidden.includes('secret.env'), true);
    assert.equal(hidden.includes('a.pem'), true);
    assert.equal(hidden.includes('https://docs.example.com/a/b/c'), true);
  });
});
