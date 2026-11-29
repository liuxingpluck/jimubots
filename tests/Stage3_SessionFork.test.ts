/**
 * Stage 3 Track 4 会话节点分叉（Session Fork）与前/后台统一会话实测：
 * 1. 普通轮次自动生成 turnNodeId（失败轮次不产生节点）；
 * 2. 同 Bot 分叉与跨 Bot（Bot A -> Bot B）挑历史中间节点（含工具调用）分叉；
 * 3. 二次分叉保持最初 originSessionId 不变，且原会话与分叉会话双向零污染；
 * 4. spawnBackgroundSession 前台一键派生后台（kind='background' + brief 注入 system + tags + taskId + 重启保留 kind）；
 * 5. front 会话思考档护栏（默认/封顶 <= medium，拦截 high/xhigh 越权，background 放行 high/xhigh）；
 * 6. 非法入参、未授权工作区（SEC-03）与不存在分叉节点的边界防护。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as botsPlugin from '../src/plugins/agent-core/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as testTmp from './TestTmp.ts';

/** 构建包含多 Bot（Bot A / Bot B / Bot C）、多工作区与 model-pi 的 Stage 3 分叉测试 YAML 配置。 */
function buildForkTestYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: default_ws',
    '  proj: proj_ws',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-fork-test-key',
    '    models:',
    '      - model-a',
    '      - model-b',
    '      - model-c',
    'bots:',
    '  - id: bot-a',
    '    name: 甲号前台机',
    '    model: mock/echo',
    '    system_prompt: 你是甲号前台快速助手',
    '    workspace: default',
    '  - id: bot-b',
    '    name: 乙号架构师',
    '    model: offline-llm/model-b',
    '    system_prompt: 你是乙号架构分析助手',
    '    workspace: proj',
    '  - id: bot-c',
    '    name: 丙号后台专家',
    '    model: offline-llm/model-c',
    '    system_prompt: 你是丙号后台深度专家',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
  ].join('\n');
}

void test.describe('Stage 3 Track 4：会话节点分叉（Session Fork）与前/后台思考档护栏', () => {
  void test.it('普通轮次生成 turnNodeId、跨 Bot 挑中间节点分叉、二次分叉保留 originSessionId 且原会话零污染', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-fork-core-');
    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildForkTestYaml(),
        startHttp: false,
      });

      let sessAId = '';
      let node1 = '';
      let node2 = '';
      let node3 = '';
      let sessBId = '';
      let nodeB4 = '';
      let sessCId = '';

      try {
        //M 为 model-pi 注入离线 transport，记录收到的系统提示词、历史消息条数与思考档上限。
        const capturedPiInputs: Array<{
          modelId: string;
          systemPrompt: string;
          messageTexts: string[];
          maxThinkingEffort: unknown;
        }> = [];
        app.ctx.modelPi.setTransport((input) => {
          const texts: string[] = [];
          for (const msg of input.context.messages) {
            if (msg.role !== 'system' && typeof msg.content === 'string') {
              texts.push(msg.content);
            }
          }
          const sysText = piAi.getCurrentSystemPrompt(input.context.messages);
          capturedPiInputs.push({
            modelId: input.model.id,
            systemPrompt: sysText,
            messageTexts: texts,
            maxThinkingEffort: app.ctx.sessions.get(sessBId)?.getMeta('maxThinkingEffort'),
          });
          return piAi.fauxAssistantMessage(`pi-reply(${input.model.id}):${texts[texts.length - 1] ?? ''}`);
        });

        //M 1. Bot A 连续进行 3 轮对话（第 2 轮含工具调用），每轮自动产出唯一 turnNodeId。
        const r1 = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          text: '第一轮：初始化需求',
          from: 'owner',
        });
        assert.equal(r1.ok, true);
        assert.equal(r1.turnNodeId.startsWith('node_'), true);
        sessAId = r1.sessionId;
        node1 = r1.turnNodeId;

        const r2 = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          sessionId: sessAId,
          text: 'use-tool: middle-checkpoint',
          from: 'owner',
        });
        assert.equal(r2.ok, true);
        assert.equal(r2.toolRecords.length, 1);
        assert.equal(r2.turnNodeId.startsWith('node_'), true);
        assert.notEqual(r2.turnNodeId, node1);
        node2 = r2.turnNodeId;

        const r3 = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          sessionId: sessAId,
          text: '第三轮：走偏分支话题',
          from: 'owner',
        });
        assert.equal(r3.ok, true);
        assert.equal(r3.turnNodeId.startsWith('node_'), true);
        assert.notEqual(r3.turnNodeId, node2);
        node3 = r3.turnNodeId;

        //M 核验失败轮次不会生成 turnNodeId。
        app.ctx.on('session/before-model', (req) => {
          if (req.session.row.id === 'ses_fail_node') {
            throw new Error('模拟异常不生成节点');
          }
        });
        const failRes = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          sessionId: 'ses_fail_node',
          text: 'trigger fail',
        });
        assert.equal(failRes.ok, false);
        assert.equal(failRes.turnNodeId, '');
        const failMsg = await app.ctx.bots.getMessage(failRes.messageId);
        assert.equal(failMsg?.turnNodeId, '');

        const origSessBeforeFork = await app.ctx.bots.getSession(sessAId);
        assert.equal(origSessBeforeFork?.transcript.length, 8);
        assert.equal(origSessBeforeFork?.originSessionId, '');
        assert.equal(origSessBeforeFork?.forkFromNodeId, '');

        //M 2. 跨 Bot（Bot A -> Bot B）挑第 2 轮中间节点 node2 分叉：仅包含 1~2 轮（6 条消息），绝不含第 3 轮！
        const forkB = await app.ctx.bots.forkSession({
          sourceSessionId: sessAId,
          forkFromNodeId: node2,
          targetBotId: 'bot-b',
          kind: 'front',
          workspace: 'proj',
          brief: '从第 2 轮检查点接手架构分析',
        });
        sessBId = forkB.sessionId;
        assert.notEqual(sessBId, sessAId);
        assert.equal(forkB.originSessionId, sessAId);
        assert.equal(forkB.forkFromNodeId, node2);
        assert.equal(forkB.botId, 'bot-b');
        assert.equal(forkB.botName, '乙号架构师');
        assert.equal(forkB.workspace, 'proj');
        assert.equal(forkB.kind, 'front');
        assert.equal(forkB.maxThinkingEffort, 'medium');
        assert.equal(forkB.transcript.length, 6);
        assert.equal(
          forkB.transcript.some((msg) => msg.text.includes('第三轮：走偏分支话题')),
          false,
        );

        //M 3. 在分叉会话 sessB 上由 Bot B 续聊第 4 轮，生成 nodeB4，验证只带第 1~2 轮上下文 + brief。
        const rB4 = await app.ctx.bots.receiveMessage({
          sessionId: sessBId,
          text: '第四轮：请按架构检查点给出方案',
          from: 'owner',
        });
        assert.equal(rB4.ok, true);
        assert.equal(rB4.bot, '乙号架构师');
        assert.match(rB4.reply, /^pi-reply\(model-b\):/u);
        assert.equal(rB4.turnNodeId.startsWith('node_'), true);
        nodeB4 = rB4.turnNodeId;

        assert.equal(capturedPiInputs.length, 1);
        assert.equal(capturedPiInputs[0].modelId, 'model-b');
        assert.match(capturedPiInputs[0].systemPrompt, /乙号架构分析助手/u);
        assert.match(capturedPiInputs[0].systemPrompt, /从第 2 轮检查点接手架构分析/u);
        assert.equal(
          capturedPiInputs[0].messageTexts.some((txt) => txt.includes('第三轮')),
          false,
        );
        assert.equal(capturedPiInputs[0].maxThinkingEffort, 'medium');

        //M 4. 同 Bot 再加一轮在 sessB 上并测试二次分叉：originSessionId 必须依然保持最初源会话 sessAId！
        const rB5 = await app.ctx.bots.receiveMessage({
          sessionId: sessBId,
          text: '第一轮：初始化需求',
        });
        assert.equal(rB5.ok, true);
        assert.equal(rB5.turnNodeId.startsWith('node_'), true);

        //M 从 sessB 挑 nodeB4 二次分叉（同 Bot / 不含 rB5），验证同名文本不串台且 originSessionId === sessAId！
        const forkC = await app.ctx.bots.forkSession({
          sourceSessionId: sessBId,
          forkFromNodeId: nodeB4,
        });
        sessCId = forkC.sessionId;
        assert.notEqual(sessCId, sessBId);
        assert.notEqual(sessCId, sessAId);
        assert.equal(forkC.originSessionId, sessAId);
        assert.equal(forkC.forkFromNodeId, nodeB4);
        assert.equal(forkC.botId, 'bot-b');
        assert.equal(forkC.transcript.length, 8);

        //M 省略 forkFromNodeId 时，默认取最新节点（nodeB5）。
        const forkLatest = await app.ctx.bots.forkSession({
          sourceSessionId: sessBId,
          targetBotId: 'bot-a',
        });
        assert.equal(forkLatest.originSessionId, sessAId);
        assert.equal(forkLatest.forkFromNodeId, rB5.turnNodeId);
        assert.equal(forkLatest.transcript.length, 10);

        //M 5. 验证原会话 sessA 全程零改动、零污染，且修改 fork 返回对象或续聊 sessA 均互不串改。
        const origSessAfterForks = await app.ctx.bots.getSession(sessAId);
        assert.equal(origSessAfterForks?.botId, 'bot-a');
        assert.equal(origSessAfterForks?.workspace, 'default');
        assert.equal(origSessAfterForks?.originSessionId, '');
        assert.equal(origSessAfterForks?.forkFromNodeId, '');
        assert.equal(origSessAfterForks?.steps, origSessBeforeFork?.steps);
        assert.equal(origSessAfterForks?.reply, origSessBeforeFork?.reply);
        assert.deepEqual(origSessAfterForks?.transcript, origSessBeforeFork?.transcript);

        //M 原会话继续第 4 轮，确认不污染已创建的 sessC。
        const rA4 = await app.ctx.bots.receiveMessage({
          sessionId: sessAId,
          text: '原会话第4轮独立推进',
        });
        assert.equal(rA4.ok, true);
        const sessCStored = await app.ctx.bots.getSession(sessCId);
        assert.equal(sessCStored?.transcript.length, 8);
        assert.equal(
          sessCStored?.transcript.some((msg) => msg.text.includes('原会话第4轮独立推进')),
          false,
        );
      } finally {
        await app.close();
      }

      //M 6. 关闭重启后，所有分叉血缘字段与 turnNodeId 持久可读且可继续二次分叉。
      const app2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildForkTestYaml(),
        startHttp: false,
      });
      try {
        const persistedB = await app2.ctx.bots.getSession(sessBId);
        assert.equal(persistedB?.originSessionId, sessAId);
        assert.equal(persistedB?.forkFromNodeId, node2);
        assert.equal(persistedB?.kind, 'front');

        const msgsA = await app2.ctx.bots.listSessionMessages(sessAId);
        assert.equal(msgsA.length, 4);
        assert.equal(msgsA[0].turnNodeId, node1);
        assert.equal(msgsA[1].turnNodeId, node2);
        assert.equal(msgsA[2].turnNodeId, node3);

        const forkAfterRestart = await app2.ctx.bots.forkSession({
          sourceSessionId: sessCId,
          targetBotId: 'bot-a',
        });
        assert.equal(forkAfterRestart.originSessionId, sessAId);
      } finally {
        await app2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('spawnBackgroundSession 前台派生后台（kind=background + brief + tags + 后台高思考 + 重启保持 kind）', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-spawn-bg-');
    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildForkTestYaml(),
        startHttp: false,
      });
      await app.ctx.plugin(pluginsIndex.getPlugin('runtime-tools')!);

      let parentId = '';
      let parentNodeId = '';
      let bgSessionId = '';

      try {
        const frontRes = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          text: '请帮我安排后台深挖代码漏洞',
        });
        assert.equal(frontRes.ok, true);
        parentId = frontRes.sessionId;
        parentNodeId = frontRes.turnNodeId;

        //M 派生后台子会话：带 brief、tags、taskId、targetBotId='bot-c' 与默认 high 思考强度。
        const bgSpawned = await app.ctx.bots.spawnBackgroundSession({
          parentSessionId: parentId,
          targetBotId: 'bot-c',
          workspace: 'proj',
          taskId: 'task_audit_001',
          brief: '聚焦 src/plugins/bots 的分叉安全与事务一致性审计',
          tags: ['security', 'audit', 'security'],
          thinkingEffort: 'xhigh',
        });
        bgSessionId = bgSpawned.sessionId;
        assert.equal(bgSpawned.kind, 'background');
        assert.equal(bgSpawned.originSessionId, parentId);
        assert.equal(bgSpawned.forkFromNodeId, parentNodeId);
        assert.equal(bgSpawned.taskId, 'task_audit_001');
        assert.equal(bgSpawned.brief, '聚焦 src/plugins/bots 的分叉安全与事务一致性审计');
        assert.deepEqual(bgSpawned.tags, ['security', 'audit']);
        assert.equal(bgSpawned.maxThinkingEffort, 'xhigh');
        assert.equal(bgSpawned.transcript.length, 2);

        //M 验证后台子会话可使用 background 专属的工具集合且模型收到 brief + xhigh 思考档。
        let observedKind = '';
        let observedEffort: unknown;
        let observedSystem = '';
        let hasWriteFileTool = false;
        app.ctx.modelPi.setTransport((input) => {
          const ses = app.ctx.sessions.get(bgSessionId);
          observedKind = ses?.row.kind ?? '';
          observedEffort = ses?.getMeta('maxThinkingEffort');
          observedSystem = piAi.getCurrentSystemPrompt(input.context.messages);
          const declared = piAi.getDeclaredTools(input.context.messages);
          hasWriteFileTool = declared.some((tool) => tool.name === 'write_file');
          return piAi.fauxAssistantMessage('后台审计完成：事务与分叉血缘均正常');
        });

        const bgTurn = await app.ctx.bots.receiveMessage({
          sessionId: bgSessionId,
          text: '开始执行后台审计任务',
        });
        assert.equal(bgTurn.ok, true);
        assert.equal(bgTurn.bot, '丙号后台专家');
        assert.equal(observedKind, 'background');
        assert.equal(observedEffort, 'xhigh');
        assert.equal(hasWriteFileTool, true);
        assert.match(observedSystem, /聚焦 src\/plugins\/bots 的分叉安全与事务一致性审计/u);
        assert.match(observedSystem, /丙号后台深度专家/u);
      } finally {
        await app.close();
      }

      //M 重启恢复后后台会话 kind 必须仍为 'background'，绝不退化为 'front'。
      const app2 = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildForkTestYaml(),
        startHttp: false,
      });
      await app2.ctx.plugin(pluginsIndex.getPlugin('runtime-tools')!);
      try {
        const storedBg = await app2.ctx.bots.getSession(bgSessionId);
        assert.equal(storedBg?.kind, 'background');
        assert.equal(storedBg?.originSessionId, parentId);
        assert.equal(storedBg?.forkFromNodeId, parentNodeId);
        assert.equal(storedBg?.taskId, 'task_audit_001');
        assert.equal(storedBg?.maxThinkingEffort, 'xhigh');
        assert.equal(storedBg?.meta.brief, '聚焦 src/plugins/bots 的分叉安全与事务一致性审计');

        let restoredKindAfterRestart = '';
        app2.ctx.modelPi.setTransport(() => {
          restoredKindAfterRestart = app2.ctx.sessions.get(bgSessionId)?.row.kind ?? '';
          return piAi.fauxAssistantMessage('重启后后台续跑成功');
        });
        const bgTurn2 = await app2.ctx.bots.receiveMessage({
          sessionId: bgSessionId,
          text: '重启后继续后台任务',
        });
        assert.equal(bgTurn2.ok, true);
        assert.equal(restoredKindAfterRestart, 'background');
      } finally {
        await app2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('前台思考档护栏：front 默认/强制封顶 <= medium，拦截越权 high/xhigh 且兼容边界校验', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s3-thinking-guard-');
    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildForkTestYaml(),
        startHttp: false,
      });

      try {
        //M 1. 默认前台对话：before-model 阶段读取 meta.maxThinkingEffort === 'medium'，且不污染普通 meta_json。
        let beforeModelEffort: unknown;
        app.ctx.on('session/before-model', (req) => {
          if (req.session.row.id === 'ses_front_default') {
            beforeModelEffort = req.session.getMeta('maxThinkingEffort');
          }
        });
        const rDefault = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          sessionId: 'ses_front_default',
          text: '普通秒回问题',
        });
        assert.equal(rDefault.ok, true);
        assert.equal(beforeModelEffort, 'medium');
        const sessDefault = await app.ctx.bots.getSession('ses_front_default');
        assert.equal(sessDefault?.maxThinkingEffort, 'medium');
        assert.equal(sessDefault?.meta.maxThinkingEffort, undefined);

        //M 2. 前台显式传入 thinkingEffort='xhigh' -> 强制钳制封顶为 'medium'。
        let clampedBeforeModel: unknown;
        app.ctx.on('session/before-model', (req) => {
          if (req.session.row.id === 'ses_front_capped') {
            clampedBeforeModel = req.session.getMeta('maxThinkingEffort');
          }
        });
        const rHigh = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          sessionId: 'ses_front_capped',
          text: '尝试请求 xhigh 思考',
          thinkingEffort: 'xhigh',
        });
        assert.equal(rHigh.ok, true);
        assert.equal(clampedBeforeModel, 'medium');
        const sessCapped = await app.ctx.bots.getSession('ses_front_capped');
        assert.equal(sessCapped?.maxThinkingEffort, 'medium');
        assert.equal(sessCapped?.meta.maxThinkingEffort, 'medium');

        //M 3. 插件试图在 before-model / after-model 偷改 front 为 high -> 被护栏强制拉回 medium。
        app.ctx.on('session/before-model', (req) => {
          if (req.session.row.id === 'ses_front_plugin_tamper') {
            req.session.setMeta('maxThinkingEffort', 'high');
            req.session.setMeta('thinkingEffort', 'xhigh');
          }
        });
        await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          sessionId: 'ses_front_plugin_tamper',
          text: '插件偷改思考强度',
        });
        const sessTamper = await app.ctx.bots.getSession('ses_front_plugin_tamper');
        assert.equal(sessTamper?.maxThinkingEffort, 'medium');
        assert.equal(sessTamper?.meta.maxThinkingEffort, 'medium');
        assert.equal(sessTamper?.meta.thinkingEffort, 'medium');

        //M 4. 前台显式传入 low（<= medium）允许保留 low；forkSession 为 front 传 high 亦封顶 medium。
        const rLow = await app.ctx.bots.receiveMessage({
          bot: 'bot-a',
          text: '低思考快速回答',
          thinkingEffort: 'low',
        });
        const sessLow = await app.ctx.bots.getSession(rLow.sessionId);
        assert.equal(sessLow?.maxThinkingEffort, 'low');

        const forkedFrontCapped = await app.ctx.bots.forkSession({
          sourceSessionId: rDefault.sessionId,
          kind: 'front',
          thinkingEffort: 'high',
        });
        assert.equal(forkedFrontCapped.maxThinkingEffort, 'medium');
        assert.equal(forkedFrontCapped.meta.maxThinkingEffort, 'medium');

        //M 5. 边界参数与 SEC-03 工作区守卫校验。
        await assert.rejects(
          () => app.ctx.bots.forkSession({ sourceSessionId: 'nonexistent_session' }),
          /未找到待分叉的源会话/u,
        );
        await assert.rejects(
          () => app.ctx.bots.forkSession({ sourceSessionId: rDefault.sessionId, forkFromNodeId: 'node_missing' }),
          /未找到源会话/u,
        );
        await assert.rejects(
          () => app.ctx.bots.forkSession({ sourceSessionId: rDefault.sessionId, workspace: 'unregistered_ws' }),
          /未登记的工作区/u,
        );
        await assert.rejects(
          () =>
            app.ctx.bots.spawnBackgroundSession({
              parentSessionId: rDefault.sessionId,
              brief: '   ',
            }),
          /brief/u,
        );
      } finally {
        await app.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('#801 长会话分叉默认截断最近 100 条（支持 maxMessages 覆盖）+ read_session_history 工具翻查早期历史', async () => {
    assert.equal(botsPlugin.DEFAULT_RECENT_MESSAGES_LIMIT, 100);
    const tmpDir = testTmp.createTestTempDir('jimu-s3-fork-history-');
    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildForkTestYaml(),
        startHttp: false,
      });

      try {
        //M 1. 在源会话跑 65 轮（共 130 条消息 > 100），第 1 轮埋入早期秘密锚点。
        const longSessionId = 'ses_long_origin_130';
        for (let turn = 1; turn <= 65; turn += 1) {
          let turnText = `长会话普通轮次 ${String(turn)}`;
          if (turn === 1) {
            turnText = 'EARLY-SECRET-ANCHOR-001：初始密码是 PINEAPPLE-99';
          }
          if (turn === 10) {
            turnText = 'EARLY-ANCHOR-010：第十轮关键记录';
          }
          const turnRes = await app.ctx.bots.receiveMessage({
            bot: 'bot-a',
            sessionId: longSessionId,
            text: turnText,
          });
          assert.equal(turnRes.ok, true);
        }

        const fullOrigin = await app.ctx.bots.getSession(longSessionId);
        assert.equal(fullOrigin?.transcript.length, 130);

        //M 2. 默认分叉：最多只携带最近 100 条（截掉前 30 条），防止长会话撑爆上下文。
        const defaultFork = await app.ctx.bots.forkSession({
          sourceSessionId: longSessionId,
          targetBotId: 'bot-b',
          kind: 'background',
          brief: '核查长会话近期进展与早期密码',
        });
        assert.equal(defaultFork.totalSourceMessages, 130);
        assert.equal(defaultFork.truncatedMessagesCount, 30);
        assert.equal(defaultFork.transcript.length, 100);
        assert.equal(
          defaultFork.transcript.some((msg) => msg.text.includes('EARLY-SECRET-ANCHOR-001')),
          false,
        );
        assert.equal(defaultFork.transcript[defaultFork.transcript.length - 1]?.text.includes('65'), true);

        //M 3. spawnBackgroundSession 支持自定义 maxMessages 覆盖默认 100 条上限。
        const customBg = await app.ctx.bots.spawnBackgroundSession({
          parentSessionId: longSessionId,
          targetBotId: 'bot-c',
          brief: '仅带最近 12 条消息启动',
          maxMessages: 12,
        });
        assert.equal(customBg.totalSourceMessages, 130);
        assert.equal(customBg.truncatedMessagesCount, 118);
        assert.equal(customBg.transcript.length, 12);

        //M 4. 验证 AI 通过 read_session_history 工具自主按关键词翻查到被截断的早期消息（不传 sessionId 自动回溯 originSessionId）。
        let toolDeclaredInBg = false;
        let modelCalls = 0;
        app.ctx.modelPi.setTransport((input) => {
          modelCalls += 1;
          const declared = piAi.getDeclaredTools(input.context.messages);
          if (declared.some((tool) => tool.name === 'read_session_history')) {
            toolDeclaredInBg = true;
          }
          if (modelCalls === 1) {
            return piAi.fauxAssistantMessage(
              [
                piAi.fauxText('正在翻查早期历史'),
                piAi.fauxToolCall('read_session_history', { query: 'PINEAPPLE-99' }, { id: 'call_hist_1' }),
              ],
              { stopReason: 'toolUse' },
            );
          }

          const latestMsg = input.context.messages[input.context.messages.length - 1];
          let toolText = '';
          if (latestMsg?.role === 'toolResult') {
            for (const block of latestMsg.content) {
              if (block.type === 'text') {
                toolText += block.text;
              }
            }
          }
          return piAi.fauxAssistantMessage(`查到早期历史:${toolText}`);
        });

        const bgAsk = await app.ctx.bots.receiveMessage({
          sessionId: defaultFork.sessionId,
          text: '请用 read_session_history 帮我找回第 1 轮里的初始密码',
        });
        assert.equal(bgAsk.ok, true);
        assert.equal(toolDeclaredInBg, true);
        assert.equal(bgAsk.toolRecords.length, 1);
        assert.equal(bgAsk.toolRecords[0].name, 'read_session_history');
        assert.equal(bgAsk.toolRecords[0].isError, false);
        assert.match(bgAsk.reply, /PINEAPPLE-99/u);
        assert.match(bgAsk.reply, /"index":\s*0/u);

        //M 5. 验证 beforeIndex + limit 游标向前分页翻查更早消息。
        const page1 = await app.ctx.bots.readSessionHistory({
          sessionId: longSessionId,
          beforeIndex: 30,
          limit: 10,
        });
        assert.equal(page1.totalMessages, 130);
        assert.equal(page1.items.length, 10);
        assert.equal(page1.items[0]?.index, 20);
        assert.equal(page1.items[9]?.index, 29);
        assert.equal(page1.hasMore, true);
        assert.equal(page1.nextBeforeIndex, 20);

        const page2 = await app.ctx.bots.readSessionHistory({
          sessionId: longSessionId,
          beforeIndex: page1.nextBeforeIndex ?? 0,
          limit: 20,
        });
        assert.equal(page2.items.length, 20);
        assert.equal(page2.items[0]?.index, 0);
        assert.match(page2.items[0]?.text ?? '', /EARLY-SECRET-ANCHOR-001/u);
        assert.equal(page2.hasMore, false);
        assert.equal(page2.nextBeforeIndex, null);

        //M 6. 非法分页参数拦截。
        await assert.rejects(
          () => app.ctx.bots.forkSession({ sourceSessionId: longSessionId, maxMessages: 0 }),
          /正整数/u,
        );
        await assert.rejects(
          () => app.ctx.bots.readSessionHistory({ sessionId: longSessionId, limit: 101 }),
          /1~100/u,
        );
      } finally {
        await app.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
