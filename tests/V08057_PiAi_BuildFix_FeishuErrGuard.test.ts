/**
 * JimuBots `#298/#299` P0 回归验收单测：
 * 1. 验证 `scripts/Build.ts` 导出的 `createPiAiTelemetryFixPlugin()` 在真实 `Bun.build` 打包产物中，
 *    彻底修复 Bun 1.3.14 因 `@earendil-works/pi-ai` 不完整 `sideEffects` 导致 `instrumentCache`
 *    与遥测初始化未执行的致命崩溃（覆盖直接调用 `observeModelRequest` 与完整 `createModels().complete()` 链路）；
 * 2. 验证 `src/plugins/feishu/index.ts` 的 `resolveSafeFeishuBotReplyText` 及实时 `handleInboundEvent` /
 *    `session-queue/settled` 均在群聊彻底抑制 `failed` 内部异常外发，并在单聊将原始英文运行时报错降级为友好中文提示。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as buildMod from '../scripts/Build.ts';
import * as mainMod from '../src/Main.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as testTmp from './TestTmp.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 可记录全部出站消息的离线飞书测试传输桩。 */
class V08057FeishuTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];
  private msgSeq = 0;

  /** 启动桩传输层并立即上报已连接与机器人 open_id。 */
  async start(input: FeishuTransportStartInput): Promise<void> {
    input.onStatusChange?.({ connected: true, botOpenId: 'ou_bot_v08057' });
  }

  /** 记录发送载荷并返回递增消息 ID。 */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    this.msgSeq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_v08057_out_${String(this.msgSeq)}` };
  }

  /** 停止桩传输层。 */
  stop(): void {
    return;
  }
}

/**
 * 构造隔离测试专用 `config.yaml`（启用离线 `modelPi` + `feishu` 插件）。
 * @returns YAML 配置字符串。
 */
function buildV08057ConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_v08057_tok"',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'providers:',
    '  offline_llm:',
    '    api: openai-completions',
    '    base_url: "https://api.example.com/v1"',
    '    api_key: "sk-v08057-offline-test"',
    '    models:',
    '      - offline-v1',
    'bots:',
    '  - id: bot_v08057',
    '    name: "巡检助手"',
    '    model: "offline_llm/offline-v1"',
    '    system_prompt: "你是一个简洁的中文助手。"',
    '    workspace: default',
    'channels:',
    '  feishu:',
    '    enabled: true',
    '    app_id: "cli_v08057_app"',
    '    app_secret: "sec_v08057_secret"',
    '    bot_id: "bot_v08057"',
    '    bot_open_id: "ou_bot_v08057"',
    '    owner_open_ids:',
    '      - "ou_owner_v08057"',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - agent-core',
  ].join('\n');
}

/**
 * 构造模拟飞书入站文本事件。
 * @param input 聊天类型、聊天 ID、消息 ID、发送者与正文。
 * @returns 标准 `FeishuReceiveMessageEvent`。
 */
function makeInboundTextEvent(input: {
  readonly chatType: 'group' | 'p2p';    /** 群聊或单聊标识 */
  readonly chatId: string;               /** 飞书聊天 ID */
  readonly messageId: string;            /** 飞书消息 ID */
  readonly senderOpenId: string;         /** 发送者 open_id */
  readonly text: string;                 /** 文本正文 */
}): FeishuReceiveMessageEvent {
  let mentions: FeishuReceiveMessageEvent['message']['mentions'];
  if (input.chatType === 'group') {
    mentions = [
      {
        key: '@_user_1',
        id: { open_id: 'ou_bot_v08057' },
        name: '巡检助手',
      },
    ];
  }
  return {
    sender: {
      sender_type: 'user',
      sender_id: { open_id: input.senderOpenId },
    },
    message: {
      message_id: input.messageId,
      chat_id: input.chatId,
      chat_type: input.chatType,
      message_type: 'text',
      content: JSON.stringify({ text: input.text }),
      mentions,
    },
  };
}

void test.describe('V08057 #298/#299 pi-ai Bun.build 修复与飞书异常隔离守卫', () => {
  void test.it(
    '真实 Bun.build 使用 createPiAiTelemetryFixPlugin 打包后 observeModelRequest 与完整模型调用零崩溃',
    { timeout: 60_000 },
    async () => {
      const nonce = crypto.randomBytes(6).toString('hex');
      const workDir = path.join(REPO_ROOT, 'cache', `v08057-piai-${nonce}`);
      const entryPath = path.join(workDir, 'entry.ts');
      const bundlePath = path.join(workDir, 'bundle.js');
      fs.mkdirSync(workDir, { recursive: true });

      const entrySource = [
        "import * as piAi from '@earendil-works/pi-ai';",
        "import * as openaiCompletionsLazy from '@earendil-works/pi-ai/api/openai-completions.lazy';",
        "import { observeModelRequest } from '../../node_modules/@earendil-works/pi-ai/dist/telemetry.js';",
        'async function main(): Promise<void> {',
        '  const directObs = observeModelRequest(',
        "    { provider: 'test', id: 'm', api: 'openai-completions' },",
        '    {},',
        '    false,',
        '  );',
        '  directObs.onResult(undefined);',
        '  const models = piAi.createModels();',
        '  const model: piAi.Model<piAi.Api> = {',
        "    id: 'm',",
        "    name: 'm',",
        "    api: 'openai-completions',",
        "    provider: 'test',",
        "    baseUrl: 'https://127.0.0.1:1/v1',",
        '    reasoning: false,',
        "    input: ['text'],",
        '    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },',
        '    contextWindow: 4096,',
        '    maxTokens: 1024,',
        '  };',
        '  const provider = piAi.createProvider({',
        "    id: 'test',",
        "    name: 'test',",
        "    baseUrl: 'https://127.0.0.1:1/v1',",
        '    auth: {',
        '      apiKey: {',
        "        name: 'test key',",
        '        async resolve() {',
        "          return { auth: { apiKey: 'sk-test', baseUrl: 'https://127.0.0.1:1/v1' }, source: 'test' };",
        '        },',
        '      },',
        '    },',
        '    models: [model],',
        '    api: openaiCompletionsLazy.openAICompletionsApi(),',
        '  });',
        '  models.setProvider(provider);',
        '  const sseChunk = JSON.stringify({',
        "    id: 'c1',",
        "    object: 'chat.completion.chunk',",
        '    created: 1,',
        "    model: 'm',",
        "    choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],",
        '  });',
        '  const sse = `data: ${sseChunk}\\n\\ndata: [DONE]\\n\\n`;',
        '  const mockFetch = async () => {',
        "    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });",
        '  };',
        '  const res = await models.complete(',
        '    model,',
        "    { messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] },",
        '    { fetch: mockFetch },',
        '  );',
        "  if (res.stopReason !== 'stop') {",
        '    throw new Error(res.errorMessage ?? `unexpected stopReason: ${res.stopReason}`);',
        '  }',
        "  console.log('V08057_PI_AI_OK');",
        '}',
        'void main().catch((err: unknown) => {',
        '  console.error(err);',
        '  process.exit(2);',
        '});',
      ].join('\n');

      try {
        fs.writeFileSync(entryPath, entrySource, 'utf8');
        const buildResult = await Bun.build({
          entrypoints: [entryPath],
          target: 'bun',
          plugins: [buildMod.createPiAiTelemetryFixPlugin()],
        });
        assert.equal(buildResult.success, true, `Bun.build failed: ${JSON.stringify(buildResult.logs)}`);
        const bundledCode = await buildResult.outputs[0].text();
        assert.equal(bundledCode.includes('__piAiInstrumentCache'), true);
        fs.writeFileSync(bundlePath, bundledCode, 'utf8');

        const proc = Bun.spawnSync([process.execPath, bundlePath], {
          cwd: REPO_ROOT,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const stdout = proc.stdout.toString().trim();
        const stderr = proc.stderr.toString().trim();
        assert.equal(proc.exitCode, 0, `bundled run failed: stdout=${stdout}\nstderr=${stderr}`);
        assert.equal(stdout.includes('V08057_PI_AI_OK'), true);
        assert.equal(stderr.includes('instrumentCache'), false);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
  );

  void test.it('resolveSafeFeishuBotReplyText 精准区分正常回复、群聊抑制与单聊英文崩溃中文兜底', () => {
    const rawCrash = "TypeError: undefined is not an object (evaluating 'instrumentCache.get')";
    const cleanChineseFail = '当前模型服务暂时繁忙，请稍后再试。';

    //M 正常完成状态无论群聊还是单聊均原样透传。
    assert.equal(
      feishuPlugin.resolveSafeFeishuBotReplyText({
        status: 'done',
        reply: rawCrash,
        chatType: 'group',
        isOwner: false,
      }),
      rawCrash,
    );

    //M 群聊失败回复一律返回空串，彻底阻断异常外发。
    assert.equal(
      feishuPlugin.resolveSafeFeishuBotReplyText({
        status: 'failed',
        reply: rawCrash,
        chatType: 'group',
        isOwner: true,
      }),
      '',
    );
    assert.equal(
      feishuPlugin.resolveSafeFeishuBotReplyText({
        status: 'failed',
        reply: cleanChineseFail,
        chatType: 'GROUP',
        isOwner: false,
      }),
      '',
    );

    //M 单聊遇到英文 JS/网络运行时崩溃或堆栈帧，统一降级为友好中文提示。
    const rawCases = [
      rawCrash,
      'Cannot read properties of undefined (reading "metrics")',
      'ReferenceError: foo is not defined',
      'connect ECONNREFUSED 127.0.0.1:11434',
      'internal crash\n    at observeModelRequest (telemetry.js:107:35)',
    ];
    for (const sample of rawCases) {
      assert.equal(
        feishuPlugin.resolveSafeFeishuBotReplyText({
          status: 'failed',
          reply: sample,
          chatType: 'p2p',
          isOwner: true,
        }),
        feishuPlugin.FEISHU_P2P_INTERNAL_ERROR_REPLY,
      );
    }

    //M 单聊中已是面向用户的友好中文提示时保留原样。
    assert.equal(
      feishuPlugin.resolveSafeFeishuBotReplyText({
        status: 'failed',
        reply: cleanChineseFail,
        chatType: 'p2p',
        isOwner: false,
      }),
      cleanChineseFail,
    );
  });

  void test.it(
    '飞书实时 handleInboundEvent：群聊抑制原始英文异常（0 外发），单聊降级为友好中文提示',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08057-feishu-errguard-');
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildV08057ConfigYaml(),
        startHttp: false,
      });
      const transport = new V08057FeishuTransport();
      await app.ctx.plugin(feishuPlugin, { transport });
      const feishuSvc = app.ctx.get('feishu')!;
      try {
        feishuSvc.setTransport(transport, 'cli_v08057_app');
        await feishuSvc.connect();
        app.ctx.modelPi.setTransport(() => {
          throw new TypeError("undefined is not an object (evaluating 'instrumentCache.get')");
        });

        //M 1. 群聊 @机器人 触发模型底层异常：不得向群聊发送任何消息。
        const groupRes = await feishuSvc.handleInboundEvent(
          makeInboundTextEvent({
            chatType: 'group',
            chatId: 'oc_group_v08057',
            messageId: 'om_group_v08057_1',
            senderOpenId: 'ou_guest_v08057',
            text: '@_user_1 帮我看一下今天的数据',
          }),
        );
        assert.equal(groupRes.handled, true);
        assert.equal(groupRes.botResult?.status, 'failed');
        assert.equal(groupRes.replySent, false);
        assert.equal(transport.sentMessages.length, 0);

        //M 2. 单聊触发同样底层英文异常：发送友好中文兜底提示，绝不暴露英文 JS 报错。
        const p2pRes = await feishuSvc.handleInboundEvent(
          makeInboundTextEvent({
            chatType: 'p2p',
            chatId: 'oc_p2p_v08057',
            messageId: 'om_p2p_v08057_1',
            senderOpenId: 'ou_owner_v08057',
            text: '你好，帮我查一下状态',
          }),
        );
        assert.equal(p2pRes.handled, true);
        assert.equal(p2pRes.botResult?.status, 'failed');
        assert.equal(p2pRes.replySent, true);
        assert.equal(transport.sentMessages.length, 1);
        assert.equal(transport.sentMessages[0].text, feishuPlugin.FEISHU_P2P_INTERNAL_ERROR_REPLY);
        assert.equal(transport.sentMessages[0].text.includes('instrumentCache'), false);

        //M 3. 异步 session-queue/settled 补发分支在群聊同样抑制 failed 外发。
        const sentBeforeSettled = transport.sentMessages.length;
        app.ctx.emit('session-queue/settled', {
          item: {
            id: 101,
            sessionId: groupRes.sessionId ?? 'ses_group_v08057',
            claimKey: 'feishu:cli_v08057_app:om_group_v08057_2',
            kind: 'user',
            status: 'done',
            attempts: 1,
            messageId: 'msg_v08057_2',
            returnTo: '',
            observedAt: Date.now(),
            createdAt: Date.now(),
            origin: {
              channel: 'feishu',
              appId: 'cli_v08057_app',
              chatId: 'oc_group_v08057',
              replyToMessageId: 'om_group_v08057_2',
            },
            input: {
              text: '后台补发测试',
              turnPolicy: {
                role: 'guest',
                privateContext: false,
                memoryScopes: ['feishu:group:oc_group_v08057'],
              },
            },
          },
          outcome: {
            ok: false,
            messageId: 'msg_v08057_2',
            status: 'failed',
            reply: "TypeError: undefined is not an object (evaluating 'instrumentCache.get')",
          },
          delivered: false,
          recovered: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 40));
        assert.equal(transport.sentMessages.length, sentBeforeSettled);
      } finally {
        await app.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
