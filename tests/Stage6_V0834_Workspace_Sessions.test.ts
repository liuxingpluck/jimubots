/**
 * Stage 6 v0.8.034 Track N 工作区与多会话工作台专项验收测试：
 * 1. 验证 POST /api/workspaces（沙箱新建与本机目录绑定、SEC-01 权限、SEC-03 校验、重启持久化）；
 * 2. 验证 DELETE /api/workspaces/:name（仅解绑登记绝不删磁盘原文件、保护 default 不可删除、config.yaml 项持久化解绑）；
 * 3. 验证跨工作区多会话分组查询（GET /api/sessions?limit=200）、消息明细读取（GET /api/sessions/:id/messages）
 *    与带 workspace + sessionId 的直接对话闭环；
 * 4. 校验 web/WorkspaceView.tsx 导出签名向后兼容、三大主区标签、交互操作及全部 data-tour 锚点零缺失。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as piAi from '@earendil-works/pi-ai';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import * as mainMod from '../src/Main.ts';
import * as testTmp from './TestTmp.ts';

/** 仓库根目录绝对路径（当前测试位于 tests/）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 测试用管理员与外部协同令牌常量。 */
const BOSS_TOKEN = 'v0834-ws-boss-token-2026';
const WORKER_TOKEN = 'v0834-ws-worker-token-2026';

/** 构造测试用 YAML 配置的入参对象（`#783` 单对象入参）。 */
interface BuildTestConfigInput {
  readonly plugins: readonly string[];                /** 待装配插件列表 */
  readonly staticWorkspaces?: Record<string, string>; /** 可选静态 workspaces 配置 */
}

/**
 * 提取 pi-ai 上下文中末尾用户消息的纯文本正文（用于离线测试模型桩回显）。
 * @param msg 末尾消息对象。
 * @returns 提取出的纯文本内容。
 */
function extractPiMessageText(msg: piAi.Message | undefined): string {
  if (msg === undefined) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return '';

  const textParts: string[] = [];
  for (const part of msg.content) {
    if (part.type === 'text' && typeof part.text === 'string') {
      textParts.push(part.text);
    }
  }
  return textParts.join('\n');
}

/**
 * 以强类型返回发送 Fastify POST 注入请求（避免循环内 TS7022 推断报错）。
 * @param input Fastify 实例、目标 URL、请求头与 JSON 载荷（`#783` 单对象入参）。
 * @returns LightMyRequestResponse 响应对象。
 */
async function injectPost(input: {
  readonly fastify: FastifyInstance;            /** Fastify 实例 */
  readonly url: string;                         /** 请求路由 */
  readonly headers?: Record<string, string>;    /** 可选请求头 */
  readonly payload?: Record<string, unknown>;   /** 可选请求体 */
}): Promise<LightMyRequestResponse> {
  return input.fastify.inject({
    method: 'POST',
    url: input.url,
    headers: input.headers,
    payload: input.payload,
  });
}

/**
 * 构造隔离环境下的最小可测 config.yaml 文本。
 * @param input 插件列表与可选静态工作区配置。
 * @returns YAML 配置字符串。
 */
function buildTestConfigYaml(input: BuildTestConfigInput): string {
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${BOSS_TOKEN}"`,
    `  worker_token: "${WORKER_TOKEN}"`,
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
    ...input.plugins.map((pluginName) => `  - ${pluginName}`),
    'providers:',
    '  stub:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-v0834-offline-stub',
    '    models:',
    '      - echo-model',
    'bots:',
    '  - id: coder',
    '    name: 编码助手',
    '    model: stub/echo-model',
    '    workspace: default',
    '    system_prompt: "Workspace coding assistant"',
  ];
  if (input.staticWorkspaces !== undefined && Object.keys(input.staticWorkspaces).length > 0) {
    lines.push('workspaces:');
    for (const [wsKey, wsPath] of Object.entries(input.staticWorkspaces)) {
      lines.push(`  ${wsKey}: ${JSON.stringify(wsPath)}`);
    }
  }
  return lines.join('\n');
}

void test.describe('Stage 6 v0.8.034 工作区增删接口与多会话分组闭环', () => {
  void test.it(
    '用例 1：POST/DELETE /api/workspaces 权限与边界防护、外部目录绑定、持久化及绝不误删磁盘文件',
    async () => {
      const tmpRoot = testTmp.createTestTempDir('jimu-v0834-ws-rest-');
      const dataDir = path.join(tmpRoot, 'data');
      const externalRepoDir = path.join(tmpRoot, 'external-project');
      const cfgWsDir = path.join(dataDir, 'cfg_ws_dir');
      const sampleFilePath = path.join(tmpRoot, 'not-a-dir.txt');
      fs.mkdirSync(externalRepoDir, { recursive: true });
      fs.mkdirSync(cfgWsDir, { recursive: true });
      fs.writeFileSync(path.join(externalRepoDir, 'README.md'), '# External Project\n', 'utf8');
      fs.writeFileSync(path.join(cfgWsDir, 'keep.txt'), 'must-stay-on-disk', 'utf8');
      fs.writeFileSync(sampleFilePath, 'plain-file', 'utf8');

      const configYaml = buildTestConfigYaml({
        plugins: ['db', 'runtime-tools', 'agent-core', 'web-api'],
        staticWorkspaces: { cfg_ws: 'cfg_ws_dir' },
      });

      let app: mainMod.JimuApp | undefined;
      let restartedApp: mainMod.JimuApp | undefined;
      try {
        app = await mainMod.createApp({
          dataDir,
          configYaml,
          host: '127.0.0.1',
          port: 0,
          token: BOSS_TOKEN,
          startHttp: true,
        });

        const fastify = app.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        const bossHeaders = { authorization: `Bearer ${BOSS_TOKEN}` };
        const workerHeaders = { authorization: `Bearer ${WORKER_TOKEN}` };

        //G 1. SEC-01：远端未鉴权 401，worker_relay 角色 403。
        const unauthPostRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '203.0.113.34',
          payload: { name: 'unauth_ws' },
        });
        assert.equal(unauthPostRes.statusCode, 401);
        assert.equal(unauthPostRes.json<{ code: string }>().code, 'SEC-01');

        const workerPostRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '203.0.113.34',
          headers: workerHeaders,
          payload: { name: 'worker_ws' },
        });
        assert.equal(workerPostRes.statusCode, 403);
        assert.equal(workerPostRes.json<{ code: string }>().code, 'SEC-01');

        const unauthDelRes = await fastify.inject({
          method: 'DELETE',
          url: '/api/workspaces/cfg_ws',
          remoteAddress: '203.0.113.34',
        });
        assert.equal(unauthDelRes.statusCode, 401);

        const workerDelRes = await fastify.inject({
          method: 'DELETE',
          url: '/api/workspaces/cfg_ws',
          remoteAddress: '203.0.113.34',
          headers: workerHeaders,
        });
        assert.equal(workerDelRes.statusCode, 403);

        //G 2. SEC-03：非法名称、穿越路径、不存在目录（未开 createIfMissing）与非目录文件一律拦截。
        const traversalNameRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: '../evil' },
        });
        assert.equal(traversalNameRes.statusCode, 403);
        assert.equal(traversalNameRes.json<{ code: string }>().code, 'SEC-03');

        const badCharsNameRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'bad ws!' },
        });
        assert.equal(badCharsNameRes.statusCode, 400);
        assert.equal(badCharsNameRes.json<{ code: string }>().code, 'SEC-03');

        const defaultNameRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'default' },
        });
        assert.equal(defaultNameRes.statusCode, 400);

        const driveRelPath = ['C', ':', 'rel_only'].join('');
        const driveRelRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'bad_drive', path: driveRelPath },
        });
        assert.equal(driveRelRes.statusCode, 400);
        assert.equal(driveRelRes.json<{ code: string }>().code, 'SEC-03');

        const traversalPathRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'bad_rel', path: '../outside_proj' },
        });
        assert.equal(traversalPathRes.statusCode, 403);
        assert.equal(traversalPathRes.json<{ code: string }>().code, 'SEC-03');

        const missingDirRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'missing_proj', path: path.join(tmpRoot, 'does-not-exist'), createIfMissing: false },
        });
        assert.equal(missingDirRes.statusCode, 400);

        const fileAsDirRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'file_proj', path: sampleFilePath },
        });
        assert.equal(fileAsDirRes.statusCode, 400);

        //M 3. 沙箱新建空白项目工作区 & 重复名称拦截 409。
        const sandboxRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          remoteAddress: '203.0.113.34',
          headers: bossHeaders,
          payload: { name: 'sandbox_proj', createIfMissing: true },
        });
        assert.equal(sandboxRes.statusCode, 201);
        const sandboxJson = sandboxRes.json<{ ok: boolean; workspace: { name: string; root: string } }>();
        assert.equal(sandboxJson.ok, true);
        assert.equal(sandboxJson.workspace.name, 'sandbox_proj');
        assert.equal(
          sandboxJson.workspace.root,
          fs.realpathSync(path.join(dataDir, 'workspaces', 'sandbox_proj')),
        );

        const duplicateRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'sandbox_proj' },
        });
        assert.equal(duplicateRes.statusCode, 409);

        //M 4. 绑定本机绝对目录并验证 /tree 与 /file 即时可读。
        const bindRes = await fastify.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: bossHeaders,
          payload: { name: 'ext_repo', path: externalRepoDir, createIfMissing: false },
        });
        assert.equal(bindRes.statusCode, 201);
        const bindJson = bindRes.json<{ ok: boolean; workspace: { name: string; root: string } }>();
        assert.equal(bindJson.workspace.name, 'ext_repo');
        assert.equal(bindJson.workspace.root, fs.realpathSync(externalRepoDir));

        const treeRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/ext_repo/tree',
          headers: bossHeaders,
        });
        assert.equal(treeRes.statusCode, 200);
        const treeJson = treeRes.json<{ entries: Array<{ name: string }> }>();
        assert.equal(treeJson.entries.some((e) => e.name === 'README.md'), true);

        const fileRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/ext_repo/file?path=README.md',
          headers: bossHeaders,
        });
        assert.equal(fileRes.statusCode, 200);
        assert.equal(fileRes.json<{ content: string }>().content.includes('External Project'), true);

        //M 5. 保护 default 不可删除，未知工作区 404，移除登记绝不删除磁盘任何原文件。
        const delDefaultRes = await fastify.inject({
          method: 'DELETE',
          url: '/api/workspaces/default',
          headers: bossHeaders,
        });
        assert.equal(delDefaultRes.statusCode, 400);

        const delUnknownRes = await fastify.inject({
          method: 'DELETE',
          url: '/api/workspaces/no_such_ws',
          headers: bossHeaders,
        });
        assert.equal(delUnknownRes.statusCode, 404);

        const delExtRes = await fastify.inject({
          method: 'DELETE',
          url: '/api/workspaces/ext_repo',
          headers: bossHeaders,
        });
        assert.equal(delExtRes.statusCode, 200);
        const delExtJson = delExtRes.json<{ ok: boolean; removed: boolean; deletedFiles: boolean; name: string }>();
        assert.equal(delExtJson.ok, true);
        assert.equal(delExtJson.removed, true);
        assert.equal(delExtJson.deletedFiles, false);
        assert.equal(delExtJson.name, 'ext_repo');
        assert.equal(fs.existsSync(path.join(externalRepoDir, 'README.md')), true);
        assert.equal(fs.readFileSync(path.join(externalRepoDir, 'README.md'), 'utf8'), '# External Project\n');

        const delCfgRes = await fastify.inject({
          method: 'DELETE',
          url: '/api/workspaces/cfg_ws',
          headers: bossHeaders,
        });
        assert.equal(delCfgRes.statusCode, 200);
        assert.equal(fs.existsSync(path.join(cfgWsDir, 'keep.txt')), true);

        //M 6. 重启后验证：sandbox_proj 持久化保留，已解绑的 ext_repo 与 cfg_ws 均不再出现且原目录完好。
        await app.close();
        app = undefined;

        restartedApp = await mainMod.createApp({
          dataDir,
          configYaml,
          host: '127.0.0.1',
          port: 0,
          token: BOSS_TOKEN,
          startHttp: true,
        });
        const restartedFastify = restartedApp.server?.getFastify();
        assert.notEqual(restartedFastify, undefined);
        if (restartedFastify === undefined) return;

        const listAfterRestart = await restartedFastify.inject({
          method: 'GET',
          url: '/api/workspaces',
          headers: bossHeaders,
        });
        assert.equal(listAfterRestart.statusCode, 200);
        const wsNames = listAfterRestart
          .json<{ workspaces: Array<{ name: string }> }>()
          .workspaces.map((item) => item.name);
        assert.equal(wsNames.includes('default'), true);
        assert.equal(wsNames.includes('sandbox_proj'), true);
        assert.equal(wsNames.includes('ext_repo'), false);
        assert.equal(wsNames.includes('cfg_ws'), false);
      } finally {
        if (restartedApp !== undefined) {
          await restartedApp.close();
        }
        if (app !== undefined) {
          await app.close();
        }
        testTmp.removeTestTempDir(tmpRoot);
      }
    },
  );

  void test.it(
    '用例 2：多工作区多会话分组查询、./api/sessions/:id/messages 读取与工作区直连多轮续聊',
    async () => {
      const tmpRoot = testTmp.createTestTempDir('jimu-v0834-ws-sessions-');
      const dataDir = path.join(tmpRoot, 'data');
      const configYaml = buildTestConfigYaml({
        plugins: ['db', 'runtime-tools', 'agent-core', 'web-api'],
      });

      let app: mainMod.JimuApp | undefined;
      try {
        app = await mainMod.createApp({
          dataDir,
          configYaml,
          host: '127.0.0.1',
          port: 0,
          token: BOSS_TOKEN,
          startHttp: true,
        });
        app.ctx.modelPi.setTransport((transportInput) => {
          const lastMsg = transportInput.context.messages[transportInput.context.messages.length - 1];
          const promptText = extractPiMessageText(lastMsg);
          return piAi.fauxAssistantMessage(`ACK:${promptText}`);
        });

        const fastify = app.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        const headers = { authorization: `Bearer ${BOSS_TOKEN}` };

        //M 1. 创建两个独立项目工作区 proj_alpha 与 proj_beta。
        for (const wsName of ['proj_alpha', 'proj_beta']) {
          const createWsRes = await injectPost({
            fastify,
            url: '/api/workspaces',
            headers,
            payload: { name: wsName },
          });
          assert.equal(createWsRes.statusCode, 201);
        }

        //M 2. 分别向 proj_alpha（两条独立会话）与 proj_beta（一条会话）发送对话消息。
        const turnAlpha1 = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          headers,
          payload: {
            text: 'Alpha 会话 1 第一轮',
            workspace: 'proj_alpha',
            sessionId: 'ses_alpha_001',
            from: 'web-ui',
          },
        });
        assert.equal(turnAlpha1.statusCode, 200);
        assert.equal(turnAlpha1.json<{ reply: string }>().reply, 'ACK:Alpha 会话 1 第一轮');

        const turnAlpha1Round2 = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          headers,
          payload: {
            text: 'Alpha 会话 1 第二轮',
            workspace: 'proj_alpha',
            sessionId: 'ses_alpha_001',
            from: 'web-ui',
          },
        });
        assert.equal(turnAlpha1Round2.statusCode, 200);
        assert.equal(turnAlpha1Round2.json<{ reply: string }>().reply, 'ACK:Alpha 会话 1 第二轮');

        const turnAlpha2 = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          headers,
          payload: {
            text: 'Alpha 会话 2 任务',
            workspace: 'proj_alpha',
            sessionId: 'ses_alpha_002',
            from: 'web-ui',
          },
        });
        assert.equal(turnAlpha2.statusCode, 200);

        const turnBeta1 = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          headers,
          payload: {
            text: 'Beta 会话 1 任务',
            workspace: 'proj_beta',
            sessionId: 'ses_beta_001',
            from: 'web-ui',
          },
        });
        assert.equal(turnBeta1.statusCode, 200);

        //M 3. 拉取 GET /api/sessions?limit=200，验证各会话携带准确的 workspace 分组归属。
        const allSessionsRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions?limit=200',
          headers,
        });
        assert.equal(allSessionsRes.statusCode, 200);
        const sessionsList = allSessionsRes.json<{
          ok: boolean;
          sessions: Array<{ id: string; workspace: string; steps: number; reply: string }>;
        }>().sessions;
        const alphaSessions = sessionsList.filter((s) => s.workspace === 'proj_alpha');
        const betaSessions = sessionsList.filter((s) => s.workspace === 'proj_beta');
        assert.equal(alphaSessions.length, 2);
        assert.equal(betaSessions.length, 1);
        assert.equal(alphaSessions.some((s) => s.id === 'ses_alpha_001'), true);
        assert.equal(alphaSessions.some((s) => s.id === 'ses_alpha_002'), true);
        assert.equal(betaSessions[0]?.id, 'ses_beta_001');

        //M 4. 拉取 GET /api/sessions/ses_alpha_001/messages，验证多轮完整消息历史按时间升序返回。
        const msgListRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/messages',
          headers,
        });
        assert.equal(msgListRes.statusCode, 200);
        const msgPayload = msgListRes.json<{
          ok: boolean;
          sessionId: string;
          count: number;
          messages: Array<{ text: string; reply: string; workspace: string }>;
        }>();
        assert.equal(msgPayload.ok, true);
        assert.equal(msgPayload.sessionId, 'ses_alpha_001');
        assert.equal(msgPayload.count, 2);
        assert.equal(msgPayload.messages[0]?.text, 'Alpha 会话 1 第一轮');
        assert.equal(msgPayload.messages[0]?.reply, 'ACK:Alpha 会话 1 第一轮');
        assert.equal(msgPayload.messages[0]?.workspace, 'proj_alpha');
        assert.equal(msgPayload.messages[1]?.text, 'Alpha 会话 1 第二轮');
        assert.equal(msgPayload.messages[1]?.reply, 'ACK:Alpha 会话 1 第二轮');
      } finally {
        if (app !== undefined) {
          await app.close();
        }
        testTmp.removeTestTempDir(tmpRoot);
      }
    },
  );

  void test.it('用例 3：web/WorkspaceView.tsx 向后兼容导出、新三标签与引导锚点完整性校验', () => {
    const wsViewPath = path.join(REPO_ROOT, 'web', 'WorkspaceView.tsx');
    const source = fs.readFileSync(wsViewPath, 'utf8');

    //M 1. 验证原有导出契约 100% 保留。
    assert.equal(source.includes('export type MobileWorkspaceTab'), true);
    assert.equal(source.includes('export interface WorkspaceGuideTabCommand'), true);
    assert.equal(source.includes('export interface WorkspaceViewProps'), true);
    assert.equal(source.includes('export function WorkspaceView(props: WorkspaceViewProps)'), true);
    assert.equal(source.includes('onOpenSession?:'), true);

    //M 2. 验证项目文件夹 → 多会话核心重构元素与 REST 调用完整存在。
    assert.equal(source.includes('项目工作区'), true);
    assert.equal(source.includes('添加工作区'), true);
    assert.equal(source.includes('新建空白项目目录'), true);
    assert.equal(source.includes('绑定本机已有文件夹路径'), true);
    assert.equal(source.includes('💬 对话会话'), true);
    assert.equal(source.includes('📁 目录文件'), true);
    assert.equal(source.includes('🧠 记忆与锁'), true);
    assert.equal(source.includes('./api/workspaces'), true);
    assert.equal(source.includes('/messages'), true);
    assert.equal(source.includes('fetchServerSessions'), true);
    assert.equal(source.includes('sendMessageAsync'), true);

    //M 3. 验证全部 4 个 InteractiveGuide data-tour 锚点零丢失。
    for (const tourId of ['ws-selector-tree', 'ws-file-preview', 'ws-swarm-locks', 'ws-memory-search']) {
      assert.equal(source.includes(`data-tour="${tourId}"`), true, `缺失引导锚点 ${tourId}`);
    }

    //M 4. P0-1：验证并发切工作区/切会话防串写令牌与停止目标优先取 activeRunRef.current?.sessionId。
    for (const guardMarker of [
      'activeRunRef',
      'activeSessionIdRef',
      'selectedWsNameRef',
      'cancelActiveRun',
      'isRunActive',
      'activeRunRef.current?.sessionId',
    ]) {
      assert.equal(source.includes(guardMarker), true, `WorkspaceView.tsx 缺失并发隔离锚点 ${guardMarker}`);
    }
  });

  void test.it('用例 4：正式 runtime-tools 插件自动挂接 POST/DELETE /api/workspaces', async () => {
    const tmpRoot = testTmp.createTestTempDir('jimu-v0834-ws-runtime-');
    const configYaml = buildTestConfigYaml({
      plugins: ['db', 'runtime-tools', 'agent-core', 'web-api'],
    });

    let app: mainMod.JimuApp | undefined;
    try {
      app = await mainMod.createApp({
        dataDir: path.join(tmpRoot, 'data'),
        configYaml,
        host: '127.0.0.1',
        port: 0,
        token: BOSS_TOKEN,
        startHttp: true,
      });
      const fastify = app.server?.getFastify();
      assert.notEqual(fastify, undefined);
      if (fastify === undefined) return;

      const headers = { authorization: `Bearer ${BOSS_TOKEN}` };
      const createRes = await fastify.inject({
        method: 'POST',
        url: '/api/workspaces',
        headers,
        payload: { name: 'legacy_ws' },
      });
      assert.equal(createRes.statusCode, 201);

      const delRes = await fastify.inject({
        method: 'DELETE',
        url: '/api/workspaces/legacy_ws',
        headers,
      });
      assert.equal(delRes.statusCode, 200);
      assert.equal(delRes.json<{ deletedFiles: boolean }>().deletedFiles, false);
    } finally {
      if (app !== undefined) {
        await app.close();
      }
      testTmp.removeTestTempDir(tmpRoot);
    }
  });
});
