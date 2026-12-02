/**
 * v0.8.068 `security-gate` 可插拔 `session/before-tool` 前置关口专项验证（#365 / #429 / #430）：
 * 1. 加载 `security-gate` 时：`session/before-tool` 在 `tool.run()` 执行之前拦截 `run_command` / `write_file` 与自定义策略工具，
 *    拒绝与 Layer-1 硬红线调用绝不触发 `tool.run()`，审批放行调用只审批一次且只执行一次（零双重弹窗）；
 * 2. 未加载 `security-gate` 时（#429 政策）：`run_command` 与 `write_file` 完全放行直接执行，不因缺审批服务抛 503，
 *    同时纯路径/命令安全防线（SEC-03 / SEC-04）依然有效；
 * 3. 动态卸载 `security-gate` 后：`ctx.effect` 自动摘除 `session/before-tool` 监听器与服务，后续工具调用立即完全放行。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as cordis from 'cordis';
import * as resourcesMod from '../src/Resources.ts';
import * as sessionsMod from '../src/Sessions.ts';
import * as toolsMod from '../src/Tools.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as testTmp from './TestTmp.ts';

const securityGatePlugin = pluginsIndex.getPlugin('security-gate')!;
const runtimeToolsPlugin = pluginsIndex.getPlugin('runtime-tools')!;

/** 构造单工作区最小测试 YAML 配置。 */
function buildGateConfigYaml(wsDirName: string): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    'workspaces:',
    `  proj: ${wsDirName}`,
  ].join('\n');
}

/** 构造已核验本机老板审批鉴权上下文。 */
const BOSS_AUTH = {
  verified: true,
  isLocal: true,
  role: 'boss_admin' as const,
  reason: 'token_verified',
};

void test.describe('V08068 security-gate 可插拔 session/before-tool 前置关口验证（#429）', () => {
  void test.it(
    '1. 关口已加载：session/before-tool 先于 tool.run() 拦截拒绝与红线调用，放行调用零双重审批',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08068-loaded-');
      const wsDir = path.join(tmpDir, 'proj_ws');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'check.test.ts'),
        [
          "import * as assert from 'node:assert/strict';",
          "import * as test from 'node:test';",
          "void test.it('ok', () => { assert.equal(1 + 1, 2); });",
        ].join('\n'),
        'utf8',
      );

      const ctx = new cordis.Context();
      try {
        await ctx.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildGateConfigYaml('proj_ws'),
        });
        await ctx.plugin(toolsMod.Tools);
        await ctx.plugin(sessionsMod.Sessions);
        await ctx.plugin(securityGatePlugin, { approval: { timeoutMs: 2_000 } });

        //M 1a. 用可计数探针工具验证：被拒与命中硬红线时 tool.run() 绝对零调用，放行时审批与执行各仅 1 次。
        let spyRunCount = 0;
        ctx.tools.register({
          name: 'run_command',
          description: '探针 run_command（验证关口前置执行顺序）',
          requiredParams: ['command'],
          sessionKinds: ['front'],
          run: (args) => {
            spyRunCount += 1;
            return `executed:${String(args.command)}`;
          },
        });

        let approvalCount = 0;
        let nextApprove = false;
        ctx.on('approval/requested', (record) => {
          approvalCount += 1;
          let decisionNote = '拒绝执行';
          if (nextApprove) {
            decisionNote = '允许执行';
          }
          ctx.approval.decideApproval({
            auth: BOSS_AUTH,
            requestId: record.id,
            approve: nextApprove,
            note: decisionNote,
          });
        });

        const session = ctx.sessions.create({ kind: 'front', meta: { workspace: 'proj', botId: 'gate_bot' } });
        session.row.state = 'running';
        const signal = new AbortController().signal;

        //G Layer-1 硬红线（rm -rf /）：0ms 前置拦截，既不弹审批卡，也不调用 tool.run()。
        const redlineOutcome = await ctx.tools.execute(
          { id: 'c_redline', name: 'run_command', arguments: { command: 'rm -rf /' } },
          session,
          signal,
        );
        assert.equal(redlineOutcome.isError, true);
        assert.match(redlineOutcome.text, /硬红线拦截/u);
        assert.equal(approvalCount, 0, '硬红线拦截不应产生人工审批工单');
        assert.equal(spyRunCount, 0, '硬红线拦截绝不能执行 tool.run()');

        //G 人工拒绝：触发 1 次审批后写入 gate.deny，tool.run() 绝不被调用。
        nextApprove = false;
        const deniedOutcome = await ctx.tools.execute(
          { id: 'c_deny', name: 'run_command', arguments: { command: 'bun test' } },
          session,
          signal,
        );
        assert.equal(deniedOutcome.isError, true);
        assert.match(deniedOutcome.text, /未执行/u);
        assert.equal(approvalCount, 1);
        assert.equal(spyRunCount, 0, '审批被拒后绝不能执行 tool.run()');

        //G 人工放行：只弹 1 次审批（零双重审批），且 tool.run() 精确执行 1 次。
        nextApprove = true;
        const allowedOutcome = await ctx.tools.execute(
          { id: 'c_allow', name: 'run_command', arguments: { command: 'bun test' } },
          session,
          signal,
        );
        assert.equal(allowedOutcome.isError, false);
        assert.equal(allowedOutcome.text, 'executed:bun test');
        assert.equal(approvalCount, 2, '本次放行应仅新增 1 次审批');
        assert.equal(spyRunCount, 1, '放行后 tool.run() 应精确执行 1 次');

        //M 1b. 验证 declareToolPolicy 自定义策略与 disposer 自动撤回。
        let customRunCount = 0;
        ctx.tools.register({
          name: 'custom_danger',
          description: '自定义受控工具',
          requiredParams: ['action'],
          sessionKinds: ['front'],
          run: () => {
            customRunCount += 1;
            return 'custom-ok';
          },
        });
        const releasePolicy = ctx.securityGate.declareToolPolicy({
          toolName: 'custom_danger',
          kind: 'custom_danger',
          buildSummary: (p) => `执行自定义动作：${String(p.args.action)}`,
          buildDetail: (p) => `workspace=${p.workspace}\naction=${String(p.args.action)}`,
        });

        nextApprove = false;
        const customDenied = await ctx.tools.execute(
          { id: 'c_custom_deny', name: 'custom_danger', arguments: { action: 'drop_cache' } },
          session,
          signal,
        );
        assert.equal(customDenied.isError, true);
        assert.equal(customRunCount, 0);

        releasePolicy();
        const customAfterRelease = await ctx.tools.execute(
          { id: 'c_custom_pass', name: 'custom_danger', arguments: { action: 'drop_cache' } },
          session,
          signal,
        );
        assert.equal(customAfterRelease.isError, false);
        assert.equal(customRunCount, 1);
      } finally {
        await ctx.fiber.dispose();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 真实 runtime-tools + security-gate：run_command 与 write_file 审批零双重弹窗，拒绝不落盘/不派生',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08068-real-loaded-');
      const wsDir = path.join(tmpDir, 'proj_ws');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'unit.test.ts'),
        [
          "import * as assert from 'node:assert/strict';",
          "import * as test from 'node:test';",
          "void test.it('ok', () => { assert.equal(2, 2); });",
        ].join('\n'),
        'utf8',
      );

      const ctx = new cordis.Context();
      try {
        await ctx.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildGateConfigYaml('proj_ws'),
        });
        await ctx.plugin(toolsMod.Tools);
        await ctx.plugin(sessionsMod.Sessions);
        await ctx.plugin(securityGatePlugin, { approval: { timeoutMs: 2_000 } });
        await ctx.plugin(runtimeToolsPlugin, {
          fileTools: { requireWriteApproval: true },
        });
        ctx.emit('ready', []);

        const approvalEvents: string[] = [];
        let shouldApprove = false;
        ctx.on('approval/requested', (record) => {
          approvalEvents.push(record.kind);
          let decisionNote = '拒绝';
          if (shouldApprove) {
            decisionNote = '批准';
          }
          ctx.approval.decideApproval({
            auth: BOSS_AUTH,
            requestId: record.id,
            approve: shouldApprove,
            note: decisionNote,
          });
        });

        const session = ctx.sessions.create({ kind: 'front', meta: { workspace: 'proj', botId: 'real_bot' } });
        session.row.state = 'running';
        const signal = new AbortController().signal;

        //G write_file 被拒 -> 不落盘且仅审批 1 次。
        shouldApprove = false;
        const writeDenied = await ctx.tools.execute(
          { id: 'rw_1', name: 'write_file', arguments: { path: 'denied.txt', content: 'no' } },
          session,
          signal,
        );
        assert.equal(writeDenied.isError, true);
        assert.equal(fs.existsSync(path.join(wsDir, 'denied.txt')), false);
        assert.deepEqual(approvalEvents, ['write_file']);

        //G write_file 放行 -> 落盘且仅审批 1 次（绝不出现双重弹窗）。
        shouldApprove = true;
        const writeAllowed = await ctx.tools.execute(
          { id: 'rw_2', name: 'write_file', arguments: { path: 'ok.txt', content: 'hello-gate' } },
          session,
          signal,
        );
        assert.equal(writeAllowed.isError, false);
        assert.equal(fs.readFileSync(path.join(wsDir, 'ok.txt'), 'utf8'), 'hello-gate');
        assert.deepEqual(approvalEvents, ['write_file', 'write_file']);

        //G run_command 放行 -> 真实运行 bun test 退出码 0 且仅审批 1 次（绝不出现双重弹窗）。
        const execAllowed = await ctx.tools.execute(
          { id: 're_1', name: 'run_command', arguments: { command: 'bun test' } },
          session,
          signal,
        );
        assert.equal(execAllowed.isError, false);
        assert.match(execAllowed.text, /退出码: 0/u);
        assert.deepEqual(approvalEvents, ['write_file', 'write_file', 'run_command']);
      } finally {
        await ctx.fiber.dispose();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. 未加载 security-gate（#429 完全放行）：run_command 与 write_file 直接执行，纯 SEC-03/SEC-04 仍保留',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08068-unloaded-');
      const wsDir = path.join(tmpDir, 'proj_ws');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'pass.test.ts'),
        [
          "import * as assert from 'node:assert/strict';",
          "import * as test from 'node:test';",
          "void test.it('ok', () => { assert.equal(3, 3); });",
        ].join('\n'),
        'utf8',
      );

      const ctx = new cordis.Context();
      try {
        await ctx.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildGateConfigYaml('proj_ws'),
        });
        await ctx.plugin(toolsMod.Tools);
        await ctx.plugin(sessionsMod.Sessions);
        //M 刻意不加载 security-gate（#429：用户未加载前置安全关口即代表完全放行）。
        await ctx.plugin(runtimeToolsPlugin, {
          fileTools: { requireWriteApproval: true },
          exec: { autoApproveWhitelist: false },
        });
        ctx.emit('ready', []);

        assert.equal(ctx.get('securityGate'), undefined);
        assert.equal(ctx.get('approval'), undefined);

        const session = ctx.sessions.create({ kind: 'front', meta: { workspace: 'proj', botId: 'free_bot' } });
        session.row.state = 'running';
        const signal = new AbortController().signal;

        const writeOutcome = await ctx.tools.execute(
          { id: 'u_w1', name: 'write_file', arguments: { path: 'free.txt', content: 'allow-all' } },
          session,
          signal,
        );
        assert.equal(writeOutcome.isError, false, `未加载 security-gate 时 write_file 应放行：${writeOutcome.text}`);
        assert.equal(fs.readFileSync(path.join(wsDir, 'free.txt'), 'utf8'), 'allow-all');

        const execOutcome = await ctx.tools.execute(
          { id: 'u_e1', name: 'run_command', arguments: { command: 'bun test' } },
          session,
          signal,
        );
        assert.equal(execOutcome.isError, false, `未加载 security-gate 时 run_command 应放行：${execOutcome.text}`);
        assert.match(execOutcome.text, /退出码: 0/u);

        //G 纯工具边界防线（SEC-03 路径穿越 / SEC-04 命令注入）依然生效。
        const traversalOutcome = await ctx.tools.execute(
          { id: 'u_w2', name: 'write_file', arguments: { path: '../escape.txt', content: 'bad' } },
          session,
          signal,
        );
        assert.equal(traversalOutcome.isError, true);
        assert.match(traversalOutcome.text, /SEC-03/u);

        const injectOutcome = await ctx.tools.execute(
          { id: 'u_e2', name: 'run_command', arguments: { command: 'bun test && id' } },
          session,
          signal,
        );
        assert.equal(injectOutcome.isError, true);
        assert.match(injectOutcome.text, /SEC-04/u);
      } finally {
        await ctx.fiber.dispose();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '4. 动态卸载 security-gate：自动摘除 session/before-tool 钩子与服务，后续工具立即完全放行',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08068-dynamic-unload-');
      const wsDir = path.join(tmpDir, 'proj_ws');
      fs.mkdirSync(wsDir, { recursive: true });

      const ctx = new cordis.Context();
      try {
        await ctx.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: buildGateConfigYaml('proj_ws'),
        });
        await ctx.plugin(toolsMod.Tools);
        await ctx.plugin(sessionsMod.Sessions);

        let spyRunCount = 0;
        ctx.tools.register({
          name: 'run_command',
          description: '动态卸载探针工具',
          requiredParams: ['command'],
          sessionKinds: ['front'],
          run: (args) => {
            spyRunCount += 1;
            return `ran:${String(args.command)}`;
          },
        });

        const gateFork = ctx.plugin(securityGatePlugin, { approval: { timeoutMs: 2_000 } });
        await gateFork;
        assert.notEqual(ctx.get('securityGate'), undefined);

        ctx.on('approval/requested', (record) => {
          ctx.approval.decideApproval({
            auth: BOSS_AUTH,
            requestId: record.id,
            approve: false,
            note: '卸载前拦截',
          });
        });

        const session = ctx.sessions.create({ kind: 'front', meta: { workspace: 'proj' } });
        session.row.state = 'running';
        const signal = new AbortController().signal;

        //M 卸载前：关口拦截生效，tool.run() 未执行。
        const beforeUnload = await ctx.tools.execute(
          { id: 'd_1', name: 'run_command', arguments: { command: 'bun test' } },
          session,
          signal,
        );
        assert.equal(beforeUnload.isError, true);
        assert.equal(spyRunCount, 0);

        //M 动态卸载 security-gate 插件：移除 session/before-tool 钩子与 securityGate/approval 服务。
        await gateFork.dispose();
        assert.equal(ctx.get('securityGate'), undefined);
        assert.equal(ctx.get('approval'), undefined);

        //M 卸载后：无前置关口拦截，tool.run() 直接执行（完全放行）。
        const afterUnload = await ctx.tools.execute(
          { id: 'd_2', name: 'run_command', arguments: { command: 'bun test' } },
          session,
          signal,
        );
        assert.equal(afterUnload.isError, false, `动态卸载后应完全放行，实际：${afterUnload.text}`);
        assert.equal(afterUnload.text, 'ran:bun test');
        assert.equal(spyRunCount, 1);
      } finally {
        await ctx.fiber.dispose();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
