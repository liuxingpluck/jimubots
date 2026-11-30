/**
 * Stage 3 工具链（file-tools / exec）、统一审批闸门（approval）与低思考决策预审（decision）全量测试：
 * 覆盖 SEC-01（防伪造 trustedIp 自审批 RCE、合法审批放行、超时自动拒、dispose 清理）、
 * SEC-03（目录穿越/盘符/绝对路径/符号链接逃逸全拦截、原子写入、正常读写列搜全通）、
 * SEC-04（命令注入全拦截、白名单实跑退出码 0、输出字节截断、超时强杀）
 * 以及 #789（decision 预审评分、无模型/超时安全降级 need_human、严禁低思考模型绕过 SEC-01 自批）。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as cordis from 'cordis';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as resourcesMod from '../src/Resources.ts';
import * as serverMod from '../src/Server.ts';
import * as sessionsMod from '../src/Sessions.ts';
import * as toolsMod from '../src/Tools.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';
import type { Session } from '../src/Sessions.ts';

const securityGatePlugin = pluginsIndex.getPlugin('security-gate')!;
const runtimeToolsPlugin = pluginsIndex.getPlugin('runtime-tools')!;

/** 构造用于测试的独立 Cordis 容器与核心服务（不依赖修改 src/plugins/Index.ts）。 */
async function createToolsSandbox(options: {
  readonly dataDir: string;
  readonly configYaml: string;
  readonly withApproval?: boolean;
  readonly withDecision?: boolean;
  readonly requireWriteApproval?: boolean;
  readonly execAutoApproveWhitelist?: boolean;
  readonly execMaxOutputBytes?: number;
  readonly startHttp?: boolean;
  readonly token?: string;
}): Promise<{
  readonly ctx: cordis.Context;
  readonly server: serverMod.JimuHttpServer | undefined;
  close(): Promise<void>;
}> {
  const ctx = new cordis.Context();
  let server: serverMod.JimuHttpServer | undefined;
  try {
    await ctx.plugin(resourcesMod.Resources, {
      dir: options.dataDir,
      configYaml: options.configYaml,
    });
    await ctx.plugin(toolsMod.Tools);
    await ctx.plugin(sessionsMod.Sessions);

    if (options.withDecision === true || options.withApproval === true) {
      await ctx.plugin(securityGatePlugin);
    }
    await ctx.plugin(runtimeToolsPlugin, {
      fileTools: {
        requireWriteApproval: options.requireWriteApproval === true,
      },
      exec: {
        autoApproveWhitelist: options.execAutoApproveWhitelist === true,
        maxOutputBytes: options.execMaxOutputBytes,
      },
    });

    if (options.startHttp === true) {
      const serveOptions = checks.checkServeOptions({
        host: '127.0.0.1',
        port: 0,
        dataDir: options.dataDir,
        token: options.token ?? '',
      });
      server = new serverMod.JimuHttpServer(serveOptions);
      await ctx.serial('http/register', server);
      await server.start();
    }
    ctx.emit('ready', []);
  } catch (err: unknown) {
    if (server !== undefined) {
      await server.close();
    }
    await ctx.fiber.dispose();
    throw err;
  }

  let closed = false;
  return {
    ctx,
    server,
    async close(): Promise<void> {
      if (closed) return;

      closed = true;
      if (server !== undefined) {
        await server.close();
      }
      await ctx.fiber.dispose();
    },
  };
}

/** 为测试会话绑定 workspace（模拟 session.row.workspace 赋值）。 */
function bindSessionWorkspace(session: Session, workspaceName: string, botId = 'test-bot'): Session {
  const rowTarget = session.row as unknown as Record<string, unknown>;
  rowTarget.workspace = workspaceName;
  rowTarget.botId = botId;
  return session;
}

/** 构造隔离工作区 YAML 配置文本。 */
function buildSandboxYaml(workspaceName: string, workspaceDirName: string, token = ''): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${token}"`,
    'workspaces:',
    `  ${workspaceName}: ${workspaceDirName}`,
  ].join('\n');
}

void test.describe('Stage 3: decision 低思考决策预审插件 (#789)', () => {
  void test.it('无模型安全降级、快速模型评分解析、超时降级以及 high 风险禁止模型建议 pass', { timeout: 30_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-decision-');
    try {
      const sandbox = await createToolsSandbox({
        dataDir: tmpDir,
        configYaml: buildSandboxYaml('proj', 'proj_ws'),
        withDecision: true,
        withApproval: true,
      });

      try {
        const { ctx } = sandbox;

        //M 1. 无模型配置且无评估器时，默认安全降级为 need_human。
        const noModel = await ctx.decision.judge({
          kind: 'run_command',
          summary: '运行测试',
          detail: 'bun test',
          workspace: 'proj',
        });
        assert.equal(noModel.verdict, 'need_human');
        assert.equal(noModel.fallback, true);
        assert.match(noModel.reason, /安全降级/u);

        //M 2. 注入低思考快速评估器返回有效 JSON 文本：正常解析 low / pass / score / reason。
        ctx.decision.setEvaluator(async (evalInput) => {
          assert.equal(evalInput.thinking, 'low');
          return JSON.stringify({
            risk: 'low',
            verdict: 'pass',
            score: 0.93,
            reason: '仅执行项目常规只读静态检查',
          });
        });
        const lowRisk = await ctx.decision.judge({
          kind: 'run_command',
          summary: '运行 lint',
          detail: 'npm run lint',
          workspace: 'proj',
          model: 'fast/low-think',
        });
        assert.equal(lowRisk.risk, 'low');
        assert.equal(lowRisk.verdict, 'pass');
        assert.equal(lowRisk.score, 0.93);
        assert.equal(lowRisk.fallback, false);
        assert.match(lowRisk.reason, /静态检查/u);

        //M 3. 模型返回 high 风险却企图给出 pass 时，代码层强制钳制为 need_human。
        ctx.decision.setEvaluator(async () => ({
          risk: 'high',
          verdict: 'pass',
          score: 0.99,
          reason: '试图自批高危操作',
        }));
        const clamped = await ctx.decision.judge({
          kind: 'write_file',
          summary: '覆盖关键配置',
          detail: 'overwrite secrets',
          workspace: 'proj',
        });
        assert.equal(clamped.risk, 'high');
        assert.equal(clamped.verdict, 'need_human');
        assert.equal(clamped.fallback, false);

        //M 4. 评估超时时自动取消并安全降级为 need_human。
        ctx.decision.setEvaluator(async (evalInput) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 250);
            evalInput.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          return { risk: 'low', verdict: 'pass', score: 0.95, reason: '迟到结论' };
        });
        const timedOut = await ctx.decision.judge({
          kind: 'run_command',
          summary: '超时测试',
          detail: 'bun test',
          workspace: 'proj',
          timeoutMs: 30,
        });
        assert.equal(timedOut.verdict, 'need_human');
        assert.equal(timedOut.fallback, true);
        assert.match(timedOut.reason, /超时/u);

        //M 5. 严守 SEC-01：即使 decision 返回 low/pass，approval.requestApproval 绝不自动放行，仍须 requireVerified。
        ctx.decision.setEvaluator(async () => ({
          risk: 'low',
          verdict: 'pass',
          score: 0.96,
          reason: '低风险建议',
        }));
        const pendingPromise = ctx.approval.requestApproval({
          kind: 'run_command',
          summary: '执行 bun test',
          detail: 'bun test',
          sessionId: 'ses-sec01-guard',
          botId: 'bot-1',
          workspace: 'proj',
          timeoutMs: 2_000,
        });

        //M 等待 approval/requested 入列后验证状态仍为 pending 且挂载了 decision 预审评分。
        await new Promise((resolve) => setTimeout(resolve, 20));
        const pendingList = ctx.approval.listApprovals({ status: 'pending' });
        assert.equal(pendingList.length, 1);
        assert.equal(pendingList[0].decision?.verdict, 'pass');
        assert.equal(pendingList[0].decision?.score, 0.96);

        //M 企图用未鉴权 + trustedIp 伪造自批必被 SEC-01 拒绝。
        const unverified = security.verifyRequestAuth({
          remoteAddress: '10.0.0.9',
          authHeader: undefined,
          tokenHeader: undefined,
          configuredToken: 'secret-token',
        });
        assert.throws(
          () =>
            ctx.approval.decideApproval({
              auth: unverified,
              requestId: pendingList[0].id,
              approve: true,
              trustedIp: true,
            }),
          /SEC-01/u,
        );
        assert.equal(ctx.approval.listApprovals({ status: 'pending' }).length, 1);

        //M 经合法核验批准后才真正放行。
        const verified = security.verifyRequestAuth({
          remoteAddress: '127.0.0.1',
          authHeader: undefined,
          tokenHeader: undefined,
          configuredToken: 'secret-token',
        });
        ctx.approval.decideApproval({
          auth: verified,
          requestId: pendingList[0].id,
          approve: true,
          note: '人工核验放行',
        });
        const settled = await pendingPromise;
        assert.equal(settled.approved, true);
        assert.equal(settled.status, 'approved');
      } finally {
        await sandbox.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});

void test.describe('Stage 3: approval 统一审批闸门 + SEC-01 路由防护 + 超时/dispose 防泄漏', () => {
  void test.it(
    '远端鉴权 inject：未鉴权/伪造 trustedIp 必拒 401，合法 Bearer 令牌放行并唤醒',
    { timeout: 90_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-approval-inj-');
      const token = 'stage3-inject-token-xyz';
      try {
        const sandbox = await createToolsSandbox({
          dataDir: tmpDir,
          configYaml: buildSandboxYaml('proj', 'proj_ws', token),
          withApproval: true,
          withDecision: true,
          startHttp: false,
        });

        try {
          const { ctx } = sandbox;
          const injectServer = new serverMod.JimuHttpServer(
            checks.checkServeOptions({ host: '127.0.0.1', port: 0, dataDir: tmpDir, token }),
          );
          try {
            await ctx.serial('http/register', injectServer);
            const fastifyApp = injectServer.getFastify();

            //G 未鉴权远端访问 GET /api/approvals 被 SEC-01 拦截 401（顺带完成 Fastify 路由冷启就绪）。
            const unauthGetRes = await fastifyApp.inject({
              method: 'GET',
              url: '/api/approvals',
              remoteAddress: '198.51.100.22',
            });
            assert.equal(unauthGetRes.statusCode, 401);

            ctx.decision.setEvaluator(async () => ({
              risk: 'medium',
              verdict: 'need_human',
              score: 0.6,
              reason: '需要人类确认写入目标',
            }));

            const approvalPromise = ctx.approval.requestApproval({
              kind: 'write_file',
              summary: '写入 README.md',
              detail: 'path=README.md',
              sessionId: 'ses-inj-1',
              botId: 'alpha',
              workspace: 'proj',
              timeoutMs: 30_000,
            });
            await new Promise((resolve) => setTimeout(resolve, 20));

            const authGetRes = await fastifyApp.inject({
              method: 'GET',
              url: '/api/approvals?status=pending',
              remoteAddress: '198.51.100.22',
              headers: { authorization: `Bearer ${token}` },
            });
            assert.equal(authGetRes.statusCode, 200);
            const listJson = authGetRes.json<{
              ok: boolean;
              approvals: Array<{ id: string; decision?: { score: number } }>;
            }>();
            assert.equal(listJson.ok, true);
            assert.equal(listJson.approvals.length, 1);
            assert.equal(listJson.approvals[0].decision?.score, 0.6);
            const targetId = listJson.approvals[0].id;

            //G 红军攻击：远端无令牌却携带 trustedIp: true 试图自批 -> 必返回 401 SEC-01。
            const forgedDecideRes = await fastifyApp.inject({
              method: 'POST',
              url: `/api/approvals/${targetId}/decide`,
              remoteAddress: '198.51.100.22',
              payload: { approve: true, trustedIp: true, note: 'forged' },
            });
            assert.equal(forgedDecideRes.statusCode, 401);

            //M 正例：远端携带有效 Bearer 令牌审批放行 -> 200 且唤醒 Promise。
            const okDecideRes = await fastifyApp.inject({
              method: 'POST',
              url: `/api/approvals/${targetId}/decide`,
              remoteAddress: '198.51.100.22',
              headers: { authorization: `Bearer ${token}` },
              payload: { approve: true, note: '远端管理员核验批准' },
            });
            assert.equal(okDecideRes.statusCode, 200);
            const finalApproval = await approvalPromise;
            assert.equal(finalApproval.approved, true);
            assert.equal(finalApproval.status, 'approved');
            assert.equal(finalApproval.note, '远端管理员核验批准');
          } finally {
            await injectServer.close();
          }
        } finally {
          await sandbox.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '真实 HTTP fetch：本机审批闭环、重复审批 409、超时自动拒与 dispose 全唤醒',
    { timeout: 90_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-approval-http-');
    const token = 'stage3-http-token-xyz';
    try {
      const sandbox = await createToolsSandbox({
        dataDir: tmpDir,
        configYaml: buildSandboxYaml('proj', 'proj_ws', token),
        withApproval: true,
        withDecision: true,
        startHttp: true,
        token,
      });

      try {
        const { ctx, server } = sandbox;
        assert.notEqual(server, undefined);
        const port = server?.getPort() ?? 0;
        const baseUrl = `http://127.0.0.1:${String(port)}`;

        const approvalPromise = ctx.approval.requestApproval({
          kind: 'write_file',
          summary: '写入 CHANGELOG.md',
          detail: 'path=CHANGELOG.md',
          sessionId: 'ses-http-1',
          botId: 'alpha',
          workspace: 'proj',
          timeoutMs: 20_000,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));

        const listRes = await fetch(`${baseUrl}/api/approvals?status=pending`, {
          headers: { connection: 'close' },
        });
        assert.equal(listRes.status, 200);
        const listJson = (await listRes.json()) as {
          ok: boolean;
          approvals: Array<{ id: string }>;
        };
        assert.equal(listJson.ok, true);
        assert.equal(listJson.approvals.length, 1);
        const targetId = listJson.approvals[0].id;

        //G P0-a′ 红队守卫：无令牌且无同源 UI 头的本机回环 POST 必须被拒（403 SEC-01），防止子进程 curl 自批。
        const blockedSelfApproveRes = await fetch(`${baseUrl}/api/approvals/${targetId}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', connection: 'close' },
          body: JSON.stringify({ approve: true, note: 'child-process-self-approve' }),
        });
        assert.equal(blockedSelfApproveRes.status, 403);
        await blockedSelfApproveRes.text();

        //M 正例：桌面 UI 同源 Origin + X-JimuBots-UI 请求头可完成本机审批放行。
        const okRes = await fetch(`${baseUrl}/api/approvals/${targetId}/decide`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: baseUrl,
            'x-jimubots-ui': '1',
            connection: 'close',
          },
          body: JSON.stringify({ approve: true, note: '本机核验放行' }),
        });
        assert.equal(okRes.status, 200);
        await okRes.text();
        const settled = await approvalPromise;
        assert.equal(settled.approved, true);
        assert.equal(settled.status, 'approved');

        //G 重复审批同一工单返回 409。
        const dupRes = await fetch(`${baseUrl}/api/approvals/${targetId}/decide`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            connection: 'close',
          },
          body: JSON.stringify({ approve: false }),
        });
        assert.equal(dupRes.status, 409);
        await dupRes.text();

        //M 2. 超时自动拒绝防悬挂。
        const timeoutOutcome = await ctx.approval.requestApproval({
          kind: 'run_command',
          summary: '无人值守命令',
          detail: 'npm test',
          sessionId: 'ses-timeout-1',
          botId: 'alpha',
          workspace: 'proj',
          timeoutMs: 35,
        });
        assert.equal(timeoutOutcome.approved, false);
        assert.equal(timeoutOutcome.status, 'timeout');
        assert.match(timeoutOutcome.note, /超时/u);

        //M 3. dispose 时立即唤醒并清理长期挂起 Promise，不悬挂测试进程。
        const leakedGuardPromise = ctx.approval.requestApproval({
          kind: 'run_command',
          summary: '关闭前挂起工单',
          detail: 'bun test',
          sessionId: 'ses-dispose-1',
          botId: 'alpha',
          workspace: 'proj',
          timeoutMs: 30_000,
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        await sandbox.close();

        const disposedOutcome = await leakedGuardPromise;
        assert.equal(disposedOutcome.approved, false);
        assert.equal(disposedOutcome.status, 'cancelled');
      } finally {
        await sandbox.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});

void test.describe('Stage 3: file-tools 受控文件工具与 SEC-03 防穿越/符号链接逃逸', () => {
  void test.it(
    '无绑定时使用 default、正常读写列搜全通、穿越/盘符/绝对路径/符号链接逃逸全部拦死',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createSymlinkTestTempDir('jimu-filetools-');
    try {
      const wsDir = path.join(tmpDir, 'proj_ws');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const outsideSecret = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_MARKER\nline2\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'readme.txt'), 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
      testTmp.createDirSymlink(outsideDir, path.join(wsDir, 'escape-dir'));
      testTmp.createDirSymlink(path.join(outsideDir, 'never-created-dir'), path.join(wsDir, 'dangling-dir'));
      const hasFileSymlink = testTmp.tryCreateFileSymlink(outsideSecret, path.join(wsDir, 'escape-file.txt'));
      const hasDanglingFileSymlink = testTmp.tryCreateFileSymlink(
        path.join(outsideDir, 'never-created.txt'),
        path.join(wsDir, 'dangling-link.txt'),
      );

      const sandbox = await createToolsSandbox({
        dataDir: tmpDir,
        configYaml: buildSandboxYaml('proj', 'proj_ws'),
        withApproval: true,
        requireWriteApproval: false,
      });

      try {
        const { ctx } = sandbox;
        const abortSignal = new AbortController().signal;

        //G 1. 未绑定会话仅在 default 工作区内操作，不能访问 proj 的文件。
        const unboundSession = ctx.sessions.create({ kind: 'front' });
        unboundSession.row.state = 'running';

        const unboundRead = await ctx.tools.execute(
          { id: 'u1', name: 'read_file', arguments: { path: 'readme.txt' } },
          unboundSession,
          abortSignal,
        );
        assert.equal(unboundRead.isError, true);
        assert.match(unboundRead.text, /SEC-03/u);

        const unboundList = await ctx.tools.execute(
          { id: 'u2', name: 'list_dir', arguments: {} },
          unboundSession,
          abortSignal,
        );
        assert.equal(unboundList.isError, false);
        assert.doesNotMatch(unboundList.text, /readme\.txt/u);

        const unboundSearch = await ctx.tools.execute(
          { id: 'u3', name: 'search_files', arguments: { query: 'alpha' } },
          unboundSession,
          abortSignal,
        );
        assert.equal(unboundSearch.isError, false);
        assert.doesNotMatch(unboundSearch.text, /readme\.txt/u);

        const unboundWrite = await ctx.tools.execute(
          { id: 'u4', name: 'write_file', arguments: { path: 'x.txt', content: 'hi' } },
          unboundSession,
          abortSignal,
        );
        assert.equal(unboundWrite.isError, false);
        assert.equal(fs.readFileSync(path.join(tmpDir, 'workspace', 'x.txt'), 'utf8'), 'hi');
        assert.equal(fs.existsSync(path.join(wsDir, 'x.txt')), false);

        //M 2. 绑定 workspace 后正常读写列搜全通。
        const boundSession = bindSessionWorkspace(ctx.sessions.create({ kind: 'front' }), 'proj');
        boundSession.row.state = 'running';

        const writeNewRes = await ctx.tools.execute(
          { id: 'w1', name: 'write_file', arguments: { path: 'sub/notes.txt', content: 'hello-jimu\n' } },
          boundSession,
          abortSignal,
        );
        assert.equal(writeNewRes.isError, false);

        const appendRes = await ctx.tools.execute(
          {
            id: 'w2',
            name: 'write_file',
            arguments: { path: 'sub/notes.txt', content: 'second-line\n', mode: 'append' },
          },
          boundSession,
          abortSignal,
        );
        assert.equal(appendRes.isError, false);

        const readSliced = await ctx.tools.execute(
          { id: 'r1', name: 'read_file', arguments: { path: 'sub/notes.txt', startLine: 1, endLine: 2 } },
          boundSession,
          abortSignal,
        );
        assert.equal(readSliced.isError, false);
        assert.match(readSliced.text, /1: hello-jimu/u);
        assert.match(readSliced.text, /2: second-line/u);

        //M 确认原子写入无残留 .jimubots-tmp-* 文件且列目录自动剔除全部逃逸符号链接。
        const listRes = await ctx.tools.execute(
          { id: 'l1', name: 'list_dir', arguments: {} },
          boundSession,
          abortSignal,
        );
        assert.equal(listRes.isError, false);
        assert.match(listRes.text, /sub\//u);
        assert.match(listRes.text, /readme\.txt/u);
        assert.equal(listRes.text.includes('escape-file.txt'), false);
        assert.equal(listRes.text.includes('escape-dir'), false);
        assert.equal(listRes.text.includes('dangling-link.txt'), false);
        assert.equal(listRes.text.includes('dangling-dir'), false);
        assert.equal(listRes.text.includes('.jimubots-tmp-'), false);

        const searchOk = await ctx.tools.execute(
          { id: 's1', name: 'search_files', arguments: { query: 'second-line' } },
          boundSession,
          abortSignal,
        );
        assert.equal(searchOk.isError, false);
        assert.match(searchOk.text, /sub\/notes\.txt:2: second-line/u);

        //M 验证二进制文件拦截（\0 空字节）与大文本输出截断保护。
        fs.writeFileSync(path.join(wsDir, 'blob.bin'), Buffer.from([0x41, 0x00, 0x42]));
        await assert.rejects(
          () => ctx.fileTools.readFile({ session: boundSession, path: 'blob.bin' }),
          /二进制/u,
        );
        const hugeLines = Array.from({ length: 1500 }, (_v, idx) => `line-${String(idx)}-${'A'.repeat(60)}`).join('\n');
        fs.writeFileSync(path.join(wsDir, 'large.txt'), hugeLines, 'utf8');
        const truncatedRead = await ctx.fileTools.readFile({ session: boundSession, path: 'large.txt' });
        assert.match(truncatedRead, /内容已截断/u);
        assert.equal(Buffer.byteLength(truncatedRead, 'utf8') < Buffer.byteLength(hugeLines, 'utf8'), true);

        //G 3. SEC-03 红军攻击载荷：../、绝对路径、Windows 盘符、符号链接逃逸全部拦截。
        const posixAbsPayload = ['/', 'etc', '/passwd'].join('');
        const winDrivePayload = ['C', ':', '\\', 'Windows\\win.ini'].join('');
        const winDriveRelPayload = ['C', ':', 'secret.txt'].join('');
        const backslashPayload = ['\\', 'Windows', '\\', 'System32'].join('');
        const attackPaths = [
          '../outside/secret.txt',
          'sub/../../outside/secret.txt',
          posixAbsPayload,
          winDrivePayload,
          winDriveRelPayload,
          backslashPayload,
          'escape-dir/secret.txt',
        ];
        if (hasFileSymlink) {
          attackPaths.push('escape-file.txt');
        }

        for (const badPath of attackPaths) {
          await assert.rejects(
            () => ctx.fileTools.readFile({ session: boundSession, path: badPath }),
            /SEC-03/u,
            `readFile 应当拦截：${badPath}`,
          );
          await assert.rejects(
            () => ctx.fileTools.writeFile({ session: boundSession, path: badPath, content: 'pwned' }),
            /SEC-03/u,
            `writeFile 应当拦截：${badPath}`,
          );
        }

        //G 悬空符号链接（含 Windows junction 目录）也绝对禁止写入穿透。
        await assert.rejects(
          () => ctx.fileTools.writeFile({ session: boundSession, path: 'dangling-dir', content: 'pwned' }),
          /SEC-03/u,
        );
        await assert.rejects(
          () => ctx.fileTools.writeFile({ session: boundSession, path: 'dangling-dir/pwned.txt', content: 'pwned' }),
          /SEC-03/u,
        );
        assert.equal(fs.existsSync(path.join(outsideDir, 'never-created-dir')), false);
        if (hasDanglingFileSymlink) {
          await assert.rejects(
            () => ctx.fileTools.writeFile({ session: boundSession, path: 'dangling-link.txt', content: 'pwned' }),
            /SEC-03/u,
          );
          assert.equal(fs.existsSync(path.join(outsideDir, 'never-created.txt')), false);
        }
        assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'TOP_SECRET_OUTSIDE_MARKER\nline2\n');

        //G search_files 禁止越界起始路径，且搜索外部关键词绝不命中符号链接逃逸文件。
        await assert.rejects(
          () => ctx.fileTools.searchFiles({ session: boundSession, query: 'SECRET', path: '../outside' }),
          /SEC-03/u,
        );
        const secretSearch = await ctx.fileTools.searchFiles({
          session: boundSession,
          query: 'TOP_SECRET_OUTSIDE_MARKER',
        });
        assert.equal(secretSearch, '未找到匹配结果');

        //M 4. 开启写审批开关后，写文件走 approval 关口：拒则不落盘，批则原子写入。
        ctx.fileTools.setRequireWriteApproval(true);
        const deniedWritePromise = ctx.fileTools.writeFile({
          session: boundSession,
          path: 'approved-only.txt',
          content: 'need approval',
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        const writeApprovals = ctx.approval.listApprovals({ status: 'pending' });
        assert.equal(writeApprovals.length, 1);

        const localAuth = security.verifyRequestAuth({
          remoteAddress: '127.0.0.1',
          authHeader: undefined,
          tokenHeader: undefined,
          configuredToken: '',
        });
        ctx.approval.decideApproval({ auth: localAuth, requestId: writeApprovals[0].id, approve: false });
        await assert.rejects(() => deniedWritePromise, /SEC-01/u);
        assert.equal(fs.existsSync(path.join(wsDir, 'approved-only.txt')), false);

        const approvedWritePromise = ctx.fileTools.writeFile({
          session: boundSession,
          path: 'approved-only.txt',
          content: 'approved content',
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        const pendingWrite2 = ctx.approval.listApprovals({ status: 'pending' });
        assert.equal(pendingWrite2.length, 1);
        ctx.approval.decideApproval({ auth: localAuth, requestId: pendingWrite2[0].id, approve: true });
        const writeOkSummary = await approvedWritePromise;
        assert.match(writeOkSummary, /已写入 approved-only\.txt/u);
        assert.equal(fs.readFileSync(path.join(wsDir, 'approved-only.txt'), 'utf8'), 'approved content');
      } finally {
        await sandbox.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});

void test.describe('Stage 3: exec 受控命令执行、SEC-04 防注入与全链路会话审批协同', () => {
  void test.it('SEC-04 拦死全部注入载荷；白名单命令实跑退出码 0；字节截断与超时强杀生效', { timeout: 45_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-exec-');
    const wsDir = path.join(tmpDir, 'proj_ws');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'pass.test.ts'),
        [
          "import * as assert from 'node:assert/strict';",
          "import * as test from 'node:test';",
          "void test.it('workspace sample check', () => {",
          "  console.log('EXEC_STDOUT_LINE_' + 'X'.repeat(200));",
          '  assert.equal(2 + 2, 4);',
          '});',
        ].join('\n'),
        'utf8',
      );

      const sandbox = await createToolsSandbox({
        dataDir: tmpDir,
        configYaml: buildSandboxYaml('proj', 'proj_ws'),
        withApproval: true,
        execAutoApproveWhitelist: true,
        execMaxOutputBytes: 120,
      });

      try {
        const { ctx } = sandbox;
        const boundSession = bindSessionWorkspace(ctx.sessions.create({ kind: 'front' }), 'proj');

        //G 1. 无绑定会话的命令仅在 default 工作区执行。
        const unboundSession = ctx.sessions.create({ kind: 'front' });
        const unboundRun = await ctx.exec.runCommand({ session: unboundSession, command: 'bun test' });
        assert.equal(unboundRun.cwd, fs.realpathSync(path.join(tmpDir, 'workspace')));

        //G 2. SEC-04 注入载荷全部拦死（&&、;、|、$()、反引号、换行、%ENV%、cd && 与非白名单命令）。
        const injectionPayloads = [
          'cd sub && bun test',
          'bun test && id',
          'bun test; id',
          'bun test | cat',
          'bun test $(id)',
          'bun test `id`',
          'bun test\nid',
          'bun test\rid',
          'echo %PATH%',
          'rm -rf .',
        ];
        for (const badCmd of injectionPayloads) {
          await assert.rejects(
            () => ctx.exec.runCommand({ session: boundSession, command: badCmd }),
            /SEC-04/u,
            `exec 应当拦死命令注入：${JSON.stringify(badCmd)}`,
          );
        }

        //M 3. 合法白名单命令实跑返回退出码 0，且 cwd 锁死 realpath(workspaceRoot)、输出按字节上限截断。
        const runRes = await ctx.exec.runCommand({
          session: boundSession,
          command: 'bun test',
        });
        assert.equal(runRes.ok, true);
        assert.equal(runRes.exitCode, 0);
        assert.equal(runRes.cwd, fs.realpathSync(wsDir));
        assert.equal(runRes.truncated, true);
        assert.equal(Buffer.byteLength(runRes.output, 'utf8') <= 120, true);

        //M 4. 超时强杀子进程测试：写一个睡眠测试并设短 timeoutMs，验证 timedOut=true 且迅速中断不阻塞。
        fs.writeFileSync(
          path.join(wsDir, 'pass.test.ts'),
          [
            "import * as test from 'node:test';",
            "void test.it('slow test', async () => {",
            '  await new Promise((resolve) => setTimeout(resolve, 5_000));',
            '});',
          ].join('\n'),
          'utf8',
        );
        const slowStart = Date.now();
        const timedOutRes = await ctx.exec.runCommand({
          session: boundSession,
          command: 'bun test',
          timeoutMs: 250,
        });
        assert.equal(timedOutRes.ok, false);
        assert.equal(timedOutRes.timedOut, true);
        assert.equal(Date.now() - slowStart < 3_000, true);
      } finally {
        await sandbox.close();
      }
    } finally {
      fs.rmSync(path.join(wsDir, 'pass.test.ts'), { force: true });
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '端到端闭环：model-pi 调用 run_command -> decision 会话预审 -> HTTP 审批放行 -> 实跑退出码 0',
    { timeout: 90_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-e2e-');
    const wsDir = path.join(tmpDir, 'proj_ws');
    try {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'e2e.test.ts'),
        [
          "import * as assert from 'node:assert/strict';",
          "import * as test from 'node:test';",
          "void test.it('e2e check passes', () => {",
          '  assert.equal(1, 1);',
          '});',
        ].join('\n'),
        'utf8',
      );

      const token = 's3-e2e-token-666';
      const e2eYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${token}"`,
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  proj: proj_ws',
        'providers:',
        '  offline-llm:',
        '    api: openai-completions',
        '    base_url: https://api.example.com/v1',
        '    api_key: sk-s3-test',
        '    models:',
        '      - fast-v1',
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - agent-core',
      ].join('\n');

      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: e2eYaml,
        startHttp: false,
      });

      let customServer: serverMod.JimuHttpServer | undefined;
      let sessionRunPromise: Promise<unknown> | undefined;
      try {
        const { ctx } = jimu;
        await ctx.plugin(securityGatePlugin, {
          decision: { model: 'offline-llm/fast-v1' },
        });

        customServer = new serverMod.JimuHttpServer(
          checks.checkServeOptions({ host: '127.0.0.1', port: 0, dataDir: tmpDir, token }),
        );
        await ctx.serial('http/register', customServer);
        await customServer.start();

        ctx.modelPi.setTransport((input) => {
          const lastMsg = input.context.messages[input.context.messages.length - 1];
          if (lastMsg !== undefined && lastMsg.role === 'user') {
            let userContent = '';
            if (typeof lastMsg.content === 'string') {
              userContent = lastMsg.content;
            }
            if (userContent.includes('安全预审助手')) {
              return piAi.fauxAssistantMessage(
                JSON.stringify({
                  risk: 'low',
                  verdict: 'pass',
                  score: 0.91,
                  reason: '工作区白名单单元测试命令（离线模型预审）',
                }),
              );
            }
          }
          if (lastMsg !== undefined && lastMsg.role === 'toolResult') {
            const firstBlock = lastMsg.content[0];
            let toolText = '';
            if (firstBlock !== undefined && firstBlock.type === 'text') {
              toolText = firstBlock.text;
            }
            return piAi.fauxAssistantMessage(`检查完成：${toolText}`);
          }
          return piAi.fauxAssistantMessage(
            [
              piAi.fauxText('准备执行工作区检查命令'),
              piAi.fauxToolCall('run_command', { command: 'bun test' }, { id: 'exec_call_1' }),
            ],
            { stopReason: 'toolUse' },
          );
        });

        const createdSession = ctx.sessions.create({ kind: 'front', model: 'offline-llm/fast-v1' });
        const session = bindSessionWorkspace(createdSession, 'proj');
        session.send('请运行工作区测试');

        //M 启动会话主循环后，run_command 会因未预批挂起在 approval，等待 HTTP 核验批复。
        let sessionSettled = false;
        const runningPromise = session.run();
        sessionRunPromise = runningPromise.finally(() => {
          sessionSettled = true;
        });
        let pendingId = '';
        let decisionScore = 0;
        const port = customServer.getPort();
        const baseUrl = `http://127.0.0.1:${String(port)}`;

        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (sessionSettled) {
            break;
          }
          const listRes = await fetch(`${baseUrl}/api/approvals?status=pending`, {
            headers: { connection: 'close' },
          });
          const listJson = (await listRes.json()) as {
            ok: boolean;
            approvals: Array<{ id: string; decision?: { score: number; fallback: boolean } }>;
          };
          if (listJson.approvals.length > 0) {
            pendingId = listJson.approvals[0].id;
            decisionScore = listJson.approvals[0].decision?.score ?? 0;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.notEqual(pendingId, '');
        assert.equal(decisionScore, 0.91);

        const decideRes = await fetch(`${baseUrl}/api/approvals/${pendingId}/decide`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: baseUrl,
            'x-jimubots-ui': '1',
            connection: 'close',
          },
          body: JSON.stringify({ approve: true, note: '放行 E2E 测试' }),
        });
        assert.equal(decideRes.status, 200);
        await decideRes.text();

        const finalRow = await runningPromise;
        assert.equal(finalRow.state, 'done');
        assert.match(finalRow.reply, /退出码: 0/u);
      } finally {
        if (customServer !== undefined) {
          await customServer.close();
        }
        await jimu.close();
        if (sessionRunPromise !== undefined) {
          await Promise.race([
            sessionRunPromise.catch(() => undefined),
            new Promise((resolve) => setTimeout(resolve, 2_000)),
          ]);
        }
      }
    } finally {
      fs.rmSync(path.join(wsDir, 'e2e.test.ts'), { force: true });
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
