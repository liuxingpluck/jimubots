/**
 * Stage 1 Cordis 4 端到端闭环单测：
 * 验证 YAML 配置加载 -> Cordis 四件套挂载 -> mock-echo 插件 -> 四关口放行/拦截/喊停 -> Fastify 127.0.0.1:0。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as mockEcho from '../src/plugins/mock-echo/index.ts';
import * as testTmp from './TestTmp.ts';
import type { SessionState } from '../src/Sessions.ts';

const STAGE1_TEST_YAML = [
  'server:',
  '  host: 127.0.0.1',
  '  port: 0',
  '  token: ""',
  'storage:',
  '  data_dir_name: jimubotsData',
  'plugins:',
  '  - mock-echo',
].join('\n');

void test.describe('Stage 1 Cordis 4 四件套 + mock-echo 全关口闭环', () => {
  void test.it('放行路径：发消息 -> before-model -> 调工具 -> before-tool -> after-tool -> after-model -> 最终回答', async () => {
    mockEcho.resetTrace();
    const jimu = await mainMod.createApp({
      dataDir: 'jimubotsData',
      configYaml: STAGE1_TEST_YAML,
      startHttp: true,
      port: 0,
    });

    try {
      const { ctx, server } = jimu;
      assert.equal(ctx.resources.pluginStatus.length, 1);
      assert.equal(ctx.resources.pluginStatus[0].state, 'ok');
      assert.equal(ctx.tools.listForKind('front').length, 1);
      assert.equal(mockEcho.lastTrace.includes('ready'), true);

      const states: SessionState[] = [];
      let msgCount = 0;
      ctx.on('session/change', (session) => {
        states.push(session.row.state);
      });
      ctx.on('session/new-message', () => {
        msgCount += 1;
      });

      const session = ctx.sessions.create({ kind: 'front', model: 'mock/echo' });
      session.send('use-tool: hello jimu');
      const finalRow = await session.run();

      assert.equal(finalRow.state, 'done');
      assert.equal(finalRow.steps, 2);
      assert.equal(finalRow.reply, 'final(UPPER:HELLO JIMU)');
      assert.deepEqual(states, ['running', 'done']);
      assert.equal(msgCount, 4);
      assert.deepEqual(mockEcho.lastTrace, [
        'ready',
        'before-model:1',
        'after-model:1',
        'before-tool:echo_upper',
        'after-tool:echo_upper:ok',
        'before-model:2',
        'after-model:2',
      ]);

      //M 同步验证同一应用装配出的 Fastify 5 健康检查端点。
      assert.notEqual(server, undefined);
      const port = server?.getPort() ?? 0;
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(healthRes.status, 200);
    } finally {
      await jimu.close();
    }
  });

  void test.it('拦截路径：关口三 session/before-tool 写入 gate.deny 时跳过工具，拒绝理由经 after-tool 回传模型', async () => {
    mockEcho.resetTrace();
    const jimu = await mainMod.createApp({
      dataDir: 'jimubotsData',
      configYaml: STAGE1_TEST_YAML,
      startHttp: false,
    });

    try {
      const { ctx } = jimu;
      ctx.on('session/before-tool', (gate) => {
        if (gate.call.name === 'echo_upper') {
          gate.deny = '审批未通过';
        }
      });

      const session = ctx.sessions.create({ kind: 'front' });
      session.send('use-tool: blocked');
      const finalRow = await session.run();

      assert.equal(finalRow.state, 'done');
      assert.equal(finalRow.reply, 'final(未执行：审批未通过)');
      assert.equal(mockEcho.lastTrace.includes('after-tool:echo_upper:err'), true);
    } finally {
      await jimu.close();
    }
  });

  void test.it('喊停路径：关口一 session/before-model 写入 req.stop 时整轮立即停止', async () => {
    mockEcho.resetTrace();
    const jimu = await mainMod.createApp({
      dataDir: 'jimubotsData',
      configYaml: STAGE1_TEST_YAML,
      startHttp: false,
    });

    try {
      const { ctx } = jimu;
      ctx.on('session/before-model', (req) => {
        req.stop = '预算拦截喊停';
      });

      const session = ctx.sessions.create({ kind: 'front' });
      session.send('hello');
      const finalRow = await session.run();

      assert.equal(finalRow.state, 'stopped');
      assert.equal(finalRow.reply, '预算拦截喊停');
    } finally {
      await jimu.close();
    }
  });

  void test.it('P0-3 关口抛错时 Session.run() 必收敛为 failed 而不卡死 running', async () => {
    const jimu = await mainMod.createApp({
      dataDir: 'jimubotsData',
      configYaml: STAGE1_TEST_YAML,
      startHttp: false,
    });

    try {
      const { ctx } = jimu;
      ctx.on('session/after-model', () => {
        throw new Error('模拟 after-model 审计钩子崩溃');
      });

      const session = ctx.sessions.create({ kind: 'front' });
      session.send('trigger hook failure');
      const finalRow = await session.run();

      assert.equal(finalRow.state, 'failed');
      assert.match(finalRow.reply, /模拟 after-model 审计钩子崩溃/u);
    } finally {
      await jimu.close();
    }
  });

  void test.it('P1-6 Sessions LRU 容量上限 + evict，以及 mock-echo lastTrace 环形上限与作用域隔离', async () => {
    mockEcho.resetTrace();
    const jimu = await mainMod.createApp({
      dataDir: 'jimubotsData',
      configYaml: STAGE1_TEST_YAML,
      startHttp: false,
    });

    try {
      const { ctx } = jimu;
      //M 非 mock/* 模型事件绝不污染 mockEcho.lastTrace。
      ctx.on('session/before-model', (req) => {
        if (req.model === 'custom/other') {
          req.answer = { text: 'custom-ok', toolCalls: [] };
        }
      });
      const customSession = ctx.sessions.create({ id: 'custom-1', model: 'custom/other' });
      customSession.send('hi');
      await customSession.run();
      assert.deepEqual(mockEcho.lastTrace, ['ready']);

      //M 批量创建超过 200 条会话，LRU 缓存严格截断在 200 以内，且支持显式 evict。
      for (let i = 0; i < 230; i += 1) {
        const sess = ctx.sessions.create({ id: `lru_${String(i)}`, model: 'mock/echo' });
        sess.send(`msg_${String(i)}`);
        await sess.run();
      }
      assert.equal(ctx.sessions.list().length <= 200, true);
      assert.equal(ctx.sessions.get('lru_0'), undefined);
      assert.notEqual(ctx.sessions.get('lru_229'), undefined);
      assert.equal(ctx.sessions.evict('lru_229'), true);
      assert.equal(ctx.sessions.get('lru_229'), undefined);

      //M mock-echo.lastTrace 环形上限严格不超过 200。
      assert.equal(mockEcho.lastTrace.length <= mockEcho.MAX_TRACE_ENTRIES, true);
    } finally {
      await jimu.close();
    }
  });

  void test.it('P2-2 Main.ts 插件按依赖拓扑就绪顺序装配，且 Map 注册表免疫原型链污染', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-p22-order-');
    const reverseYaml = [
      'server:',
      '  host: 127.0.0.1',
      '  port: 0',
      'plugins:',
      '  - web-api',
      '  - agent-core',
      '  - mock-echo',
      '  - runtime-tools',
      '  - db',
      '  - toString',
      '  - constructor',
    ].join('\n');

    try {
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: reverseYaml,
        startHttp: false,
      });
      try {
        const statusMap = new Map(jimu.ctx.resources.pluginStatus.map((item) => [item.name, item]));
        assert.equal(statusMap.get('db')?.state, 'ok');
        assert.equal(statusMap.get('runtime-tools')?.state, 'ok');
        assert.equal(statusMap.get('agent-core')?.state, 'ok');
        assert.equal(statusMap.get('web-api')?.state, 'ok');
        assert.equal(statusMap.get('toString')?.state, 'failed');
        assert.equal(statusMap.get('constructor')?.state, 'failed');
      } finally {
        await jimu.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
