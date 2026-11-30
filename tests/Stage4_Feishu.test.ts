/**
 * JimuBots v0.8 Phase 2 飞书渠道单入口插件（`feishu`）全量自动化测试：
 * 1. 默认 `enabled: false` 与缺失凭证绝不启动长连接，`appSecret` 在状态接口、日志与异常中零泄露（`SEC-02`）；
 * 2. V2 蓝图 `channel/after-receive` 单入口黄金链路：`im.message.receive_v1` -> `channel/after-receive`
 *    -> `ctx.bots.receiveMessage`（`mock-echo`）-> 异步 `sendReply` 回传，以及按 `chatId` 持久化 `sessionId` 跨重启续聊；
 * 3. `text` / `post` 富文本正文提取纯化与 `@_user_N` 占位符清理；
 * 4. `message_id` TTL LRU 幂等去重（顺序重推、并发锁防穿透、LRU 容量淘汰、TTL 过期恢复）；
 * 5. 机器人自身/应用消息拦截防自回环（`sender_type=app|bot` 与 `bot_open_id` 匹配）；
 * 6. `allowedOpenIds` 白名单拦截与 `ownerOpenIds` 老板身份标定；
 * 7. `/new` 指令重开新会话（单独 `/new` 与 `/new <后续问题>`）；
 * 8. 超长回复（含多字节中文与 Emoji）按 UTF-8 <= 4000 字节自动分段回发及异常隔离不崩主循环；
 * 9. `channel/send` 事件桥接（仅消费 `payload.channel === 'feishu'`，兼容按 `sessionId` 反查 `chatId`）；
 * 10. `SEC-01` 路由守卫（`GET /api/feishu/status`、`POST /api/feishu/send` 未鉴权 401、`worker_relay` 403、`boss_admin`/本机 200）；
 * 11. `dispose()` 干净停止传输层与定时器（零泄漏）及 `LarkSdkTransport` 离线安全边界。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuAfterReceiveEvent,
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 离线可控测试传输层：零联网记录 start/stop/sendMessage 调用并模拟推送入站消息。 */
class MockFeishuTransport implements FeishuTransport {
  startCalls = 0;
  stopCalls = 0;
  lastStartInput: FeishuTransportStartInput | undefined;
  readonly sentMessages: FeishuTransportSendInput[] = [];
  nextSendError: Error | undefined;
  failNextSendCount = 0;
  sendDelayMs = 0;
  private msgSeq = 0;

  /** 启动传输桩，记录参数但不连接公网。 */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startCalls += 1;
    this.lastStartInput = input;
    input.onStatusChange?.({ connected: true });
  }

  /** 记录出站发送请求并按需模拟延迟或异常。 */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    if (this.sendDelayMs > 0) {
      await Bun.sleep(this.sendDelayMs);
    }
    if (this.nextSendError !== undefined) {
      const err = this.nextSendError;
      if (this.failNextSendCount > 0) {
        this.failNextSendCount -= 1;
        if (this.failNextSendCount === 0) {
          this.nextSendError = undefined;
        }
      }
      throw err;
    }
    this.msgSeq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_reply_${String(this.msgSeq)}` };
  }

  /** 停止传输桩并计数。 */
  stop(): void {
    this.stopCalls += 1;
  }

  /** 模拟飞书服务器推送一条 `im.message.receive_v1` 事件。 */
  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.lastStartInput === undefined) {
      throw new Error('MockFeishuTransport 尚未 start，无法推送事件');
    }
    await this.lastStartInput.onMessage(event);
  }
}

/** 生成测试专用 YAML 配置文本。 */
function buildFeishuTestYaml(options: {
  readonly bossToken?: string;
  readonly workerToken?: string;
  readonly withFeishuChannel?: boolean;
  readonly feishuEnabled?: boolean;
  readonly appId?: string;
  readonly appSecret?: string;
  readonly botId?: string;
  readonly botOpenId?: string;
  readonly allowedOpenIds?: readonly string[];
  readonly ownerOpenIds?: readonly string[];
  readonly extraBots?: boolean;
  readonly customBotModel?: string;
} = {}): string {
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${options.bossToken ?? ''}"`,
  ];
  if (options.workerToken !== undefined) {
    lines.push(`  worker_token: "${options.workerToken}"`);
  }
  lines.push(
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    'bots:',
    '  - id: primary-bot',
    '    name: 主前台助手',
    `    model: ${options.customBotModel ?? 'mock/echo'}`,
    '    system_prompt: 你是飞书单入口测试助手',
    '    workspace: proj',
  );
  if (options.extraBots === true) {
    lines.push(
      '  - id: secondary-bot',
      '    name: 备用机器人',
      '    model: mock/echo',
      '    workspace: proj',
    );
  }
  lines.push(
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - web-api',
    '  - agent-core',
  );
  if (options.withFeishuChannel === true) {
    lines.push('channels:', '  feishu:');
    if (options.feishuEnabled !== undefined) {
      lines.push(`    enabled: ${String(options.feishuEnabled)}`);
    }
    if (options.appId !== undefined) {
      lines.push(`    app_id: "${options.appId}"`);
    }
    if (options.appSecret !== undefined) {
      lines.push(`    app_secret: "${options.appSecret}"`);
    }
    if (options.botId !== undefined) {
      lines.push(`    bot_id: "${options.botId}"`);
    }
    if (options.botOpenId !== undefined) {
      lines.push(`    bot_open_id: "${options.botOpenId}"`);
    }
    if (options.allowedOpenIds !== undefined) {
      lines.push('    allowed_open_ids:');
      for (const openId of options.allowedOpenIds) {
        lines.push(`      - "${openId}"`);
      }
    }
    if (options.ownerOpenIds !== undefined) {
      lines.push('    owner_open_ids:');
      for (const openId of options.ownerOpenIds) {
        lines.push(`      - "${openId}"`);
      }
    }
  }
  return lines.join('\n');
}

/** 构造隔离的测试应用实例（支持注入 MockTransport 与可选 HTTP 服务）。 */
async function createFeishuTestEnv(options: {
  readonly dataDir: string;
  readonly yamlOptions?: Parameters<typeof buildFeishuTestYaml>[0];
  readonly pluginConfig?: feishuPlugin.FeishuPluginConfig;
  readonly transport?: MockFeishuTransport;
  readonly startHttp?: boolean;
  readonly autoConnect?: boolean;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer | undefined;
  readonly transport: MockFeishuTransport;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildFeishuTestYaml(options.yamlOptions),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  const mockTransport = options.transport ?? new MockFeishuTransport();
  try {
    await jimu.ctx.plugin(feishuPlugin, options.pluginConfig);
    jimu.ctx.feishu.setTransport(mockTransport);

    if (options.autoConnect !== false) {
      await jimu.ctx.feishu.connect();
    }

    if (options.startHttp === true) {
      const serveOptions = checks.resolveServeStartupOptions(
        { host: '127.0.0.1', port: 0 },
        jimu.ctx.resources.config,
      );
      httpServer = new serverMod.JimuHttpServer(serveOptions);
      await jimu.ctx.serial('http/register', httpServer);
      await httpServer.start();
    }

    return {
      jimu,
      httpServer,
      transport: mockTransport,
      async close(): Promise<void> {
        if (httpServer !== undefined) {
          await httpServer.close();
        }
        await jimu.close();
      },
    };
  } catch (error: unknown) {
    if (httpServer !== undefined) {
      await httpServer.close();
    }
    await jimu.close();
    throw error;
  }
}

/** 构造标准飞书 `im.message.receive_v1` 测试事件对象。 */
function makeInboundEvent(overrides: {
  readonly messageId: string;
  readonly chatId?: string;
  readonly chatType?: string;
  readonly openId?: string;
  readonly senderType?: string;
  readonly messageType?: string;
  readonly content?: string;
  readonly mentions?: FeishuReceiveMessageEvent['message']['mentions'];
}): FeishuReceiveMessageEvent {
  return {
    event_id: `ev_${overrides.messageId}`,
    app_id: 'cli_test_0001',
    sender: {
      sender_id: { open_id: overrides.openId ?? 'ou_user_default' },
      sender_type: overrides.senderType ?? 'user',
    },
    message: {
      message_id: overrides.messageId,
      chat_id: overrides.chatId ?? 'oc_chat_default',
      chat_type: overrides.chatType ?? 'p2p',
      message_type: overrides.messageType ?? 'text',
      content: overrides.content ?? JSON.stringify({ text: '你好' }),
      mentions: overrides.mentions,
    },
  };
}

void test.describe('Stage 4 Phase 2：飞书渠道单入口插件（feishu）', () => {
  void test.it(
    '1. 默认 enabled: false 绝不建连，且 appSecret 在状态接口、日志与异常中零泄露（SEC-02）',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-sec02-');
    const secretVal = 'sec_feishu_never_leak_987654';
    const capturedConsoleErrors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]): void => {
      capturedConsoleErrors.push(args.map((item) => String(item)).join(' '));
    };

    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          bossToken: 'boss-feishu-tok',
          withFeishuChannel: true,
          appId: 'cli_0123456789abcdef',
          appSecret: secretVal,
        },
        startHttp: true,
      });

      try {
        //G 默认未设 enabled: true，严禁触发任何 WSClient/transport 启动（不抢 v0.7 长连接）。
        assert.equal(env.transport.startCalls, 0);
        const status = env.jimu.ctx.feishu.getStatus();
        assert.equal(status.enabled, false);
        assert.equal(status.connected, false);
        assert.equal(status.hasCredentials, true);
        assert.equal(status.botId, 'primary-bot');
        assert.equal(status.activeChatCount, 0);
        assert.equal(status.processedCount, 0);
        assert.equal(JSON.stringify(status).includes(secretVal), false);

        const httpApp = env.httpServer!.getFastify();
        const statusRes = await httpApp.inject({
          method: 'GET',
          url: '/api/feishu/status',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(statusRes.statusCode, 200);
        assert.equal(statusRes.body.includes(secretVal), false);
        const statusJson = statusRes.json<Record<string, unknown>>();
        assert.equal(statusJson.ok, true);
        assert.equal(statusJson.enabled, false);
        assert.equal(statusJson.connected, false);
        assert.equal(statusJson.hasCredentials, true);
        assert.equal(Object.hasOwn(statusJson, 'appSecret'), false);
        assert.equal(Object.hasOwn(statusJson, 'app_secret'), false);

        //M 同步检查 /api/settings 也自动脱敏 channels.feishu.app_secret。
        const settingsRes = await httpApp.inject({
          method: 'GET',
          url: '/api/settings',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(settingsRes.statusCode, 200);
        assert.equal(settingsRes.body.includes(secretVal), false);

        //G 验证包含 appSecret、Bearer 与 sk-* 的异常与日志均被彻底脱敏为 ***。
        env.transport.nextSendError = new Error(
          `Axios fail app_secret=${secretVal} token=${secretVal} Authorization: Bearer tok-abc sk-secret12345`,
        );
        env.transport.failNextSendCount = 1;
        const sendErrRes = await httpApp.inject({
          method: 'POST',
          url: '/api/feishu/send',
          remoteAddress: '127.0.0.1',
          payload: { chatId: 'oc_leak_check', text: 'probe' },
        });
        assert.equal(sendErrRes.statusCode, 502);
        assert.equal(sendErrRes.body.includes(secretVal), false);
        assert.equal(sendErrRes.body.includes('tok-abc'), false);
        assert.equal(sendErrRes.body.includes('sk-secret12345'), false);
        assert.equal(sendErrRes.body.includes('***'), true);

        const directMasked = feishuPlugin.sanitizeSecretText(
          `raw=${secretVal} Bearer jwt-xyz sk-testtoken999`,
          [secretVal],
        );
        assert.equal(directMasked.includes(secretVal), false);
        assert.equal(directMasked.includes('jwt-xyz'), false);
        assert.equal(directMasked.includes('sk-testtoken999'), false);
      } finally {
        await env.close();
      }

      //G enabled: true 但缺少 app_secret 时同样绝不建连。
      const missingCredEnv = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_missing_secret',
          appSecret: '',
        },
      });
      try {
        assert.equal(missingCredEnv.transport.startCalls, 0);
        assert.equal(missingCredEnv.jimu.ctx.feishu.getStatus().connected, false);
        assert.equal(missingCredEnv.jimu.ctx.feishu.getStatus().hasCredentials, false);
      } finally {
        await missingCredEnv.close();
      }

      for (const errLine of capturedConsoleErrors) {
        assert.equal(errLine.includes(secretVal), false);
      }
    } finally {
      console.error = origConsoleError;
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '2. V2 单入口黄金链路与持久化 sessionId 跨重启连续对话',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-pipeline-');
    try {
      const afterReceiveEvents: FeishuAfterReceiveEvent[] = [];
      const env1 = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_pipeline_001',
          ownerOpenIds: ['ou_boss'],
          extraBots: true,
        },
      });

      let persistedSessionId = '';
      try {
        assert.equal(env1.transport.startCalls, 1);
        assert.equal(env1.jimu.ctx.feishu.getStatus().connected, true);
        assert.equal(env1.jimu.ctx.feishu.getStatus().botId, 'primary-bot');

        env1.jimu.ctx.on('channel/after-receive', (payload) => {
          afterReceiveEvents.push(payload);
        });

        await env1.transport.emitInbound(
          makeInboundEvent({
            messageId: 'om_msg_1',
            chatId: 'oc_boss_p2p',
            openId: 'ou_boss',
            content: JSON.stringify({ text: '第一条飞书消息' }),
          }),
        );

        assert.equal(afterReceiveEvents.length, 1);
        assert.equal(afterReceiveEvents[0]?.channel, 'feishu');
        assert.equal(afterReceiveEvents[0]?.chatId, 'oc_boss_p2p');
        assert.equal(afterReceiveEvents[0]?.senderOpenId, 'ou_boss');
        assert.equal(afterReceiveEvents[0]?.isOwner, true);
        assert.equal(afterReceiveEvents[0]?.botId, 'primary-bot');
        assert.equal(afterReceiveEvents[0]?.text, '第一条飞书消息');

        persistedSessionId = afterReceiveEvents[0].sessionId;
        assert.equal(persistedSessionId.length > 0, true);

        assert.equal(env1.transport.sentMessages.length, 1);
        assert.equal(env1.transport.sentMessages[0]?.chatId, 'oc_boss_p2p');
        assert.equal(env1.transport.sentMessages[0]?.replyToMessageId, 'om_msg_1');
        assert.equal(env1.transport.sentMessages[0]?.text, 'echo:第一条飞书消息');

        //M 同一聊天发送第二条消息，必须复用同一前台 sessionId。
        await env1.transport.emitInbound(
          makeInboundEvent({
            messageId: 'om_msg_2',
            chatId: 'oc_boss_p2p',
            openId: 'ou_boss',
            content: JSON.stringify({ text: '第二条连续消息' }),
          }),
        );
        assert.equal(afterReceiveEvents.length, 2);
        assert.equal(afterReceiveEvents[1]?.sessionId, persistedSessionId);
        assert.equal(env1.transport.sentMessages[1]?.text, 'echo:第二条连续消息');
        assert.equal(env1.jimu.ctx.feishu.getStatus().activeChatCount, 1);
        assert.equal(env1.jimu.ctx.feishu.getStatus().processedCount, 2);
      } finally {
        await env1.close();
      }

      //M 模拟服务重启，使用同一 dataDir 重新挂载，验证 chatId -> sessionId 持久化恢复与指定 bot_id 路由。
      const env2 = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_pipeline_001',
          botId: 'secondary-bot',
          extraBots: true,
        },
      });
      try {
        const afterRestartEvents: FeishuAfterReceiveEvent[] = [];
        env2.jimu.ctx.on('channel/after-receive', (payload) => {
          afterRestartEvents.push(payload);
        });
        await env2.transport.emitInbound(
          makeInboundEvent({
            messageId: 'om_msg_3',
            chatId: 'oc_boss_p2p',
            openId: 'ou_colleague',
            content: JSON.stringify({ text: '重启后继续聊' }),
          }),
        );
        assert.equal(afterRestartEvents.length, 1);
        assert.equal(afterRestartEvents[0]?.sessionId, persistedSessionId);
        assert.equal(afterRestartEvents[0]?.botId, 'secondary-bot');
        assert.equal(afterRestartEvents[0]?.isOwner, false);
        assert.equal(env2.transport.sentMessages[0]?.text, 'echo:重启后继续聊');

        const storedSession = await env2.jimu.ctx.bots.getSession(persistedSessionId);
        assert.notEqual(storedSession, undefined);
        assert.equal(storedSession!.kind, 'front');
        assert.equal(storedSession!.transcript.length >= 6, true);
      } finally {
        await env2.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '3. 支持 post 富文本纯化与群聊 @ 占位符清理',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-post-');
    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_post_001',
          botOpenId: 'ou_bot_self',
        },
      });
      try {
        //M 测试直出格式 post 富文本提取（含 title / text / at / a / img）。
        const postContentDirect = JSON.stringify({
          title: '发布通知',
          content: [
            [
              { tag: 'text', text: '请查阅 ' },
              { tag: 'a', text: '构建日志', href: 'https://example.com/log' },
            ],
            [
              { tag: 'at', user_id: 'ou_dev', user_name: '研发同学' },
              { tag: 'text', text: ' 附图如下 ' },
              { tag: 'img', image_key: 'img_v2_abc' },
            ],
          ],
        });
        await env.transport.emitInbound(
          makeInboundEvent({
            messageId: 'om_post_1',
            chatId: 'oc_group_1',
            chatType: 'group',
            messageType: 'post',
            content: postContentDirect,
          }),
        );
        assert.equal(env.transport.sentMessages.length, 1);
        assert.equal(
          env.transport.sentMessages[0]?.text,
          'echo:发布通知\n请查阅 构建日志\n@研发同学 附图如下 [图片]',
        );

        //M 测试多语言包装格式 { zh_cn: { title, content } } 与 @ 机器人占位清理。
        const postContentZh = JSON.stringify({
          zh_cn: {
            title: '多语言标题',
            content: [[{ tag: 'text', text: '第一行内容' }]],
          },
        });
        await env.transport.emitInbound(
          makeInboundEvent({
            messageId: 'om_post_2',
            chatId: 'oc_group_1',
            chatType: 'group',
            messageType: 'post',
            content: postContentZh,
          }),
        );
        assert.equal(env.transport.sentMessages[1]?.text, 'echo:多语言标题\n第一行内容');

        await env.transport.emitInbound(
          makeInboundEvent({
            messageId: 'om_mention_1',
            chatId: 'oc_group_1',
            chatType: 'group',
            messageType: 'text',
            content: JSON.stringify({ text: '@_user_1 帮我转告 @_user_2' }),
            mentions: [
              { key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: '萧何' },
              { key: '@_user_2', id: { open_id: 'ou_other' }, name: '张三' },
            ],
          }),
        );
        assert.equal(env.transport.sentMessages[2]?.text, 'echo:帮我转告 @张三');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '4. message_id TTL LRU 幂等去重（顺序、并发、容量淘汰与 TTL 过期）',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-dedup-');
      try {
        const lruEnv = await createFeishuTestEnv({
          dataDir: tmpDir,
          yamlOptions: {
            withFeishuChannel: true,
            feishuEnabled: true,
            appId: 'cli_0123456789abcdef',
            appSecret: 'sec_dedup_001',
          },
          pluginConfig: {
            dedupTtlMs: 30_000,
            dedupMaxEntries: 2,
          },
        });
        try {
          //M 1. 顺序重复事件只回复 1 次。
          const dupEvent = makeInboundEvent({
            messageId: 'om_dup_1',
            chatId: 'oc_dedup',
            content: JSON.stringify({ text: '只处理一次' }),
          });
          const firstRes = await lruEnv.jimu.ctx.feishu.handleInboundEvent(dupEvent);
          const secondRes = await lruEnv.jimu.ctx.feishu.handleInboundEvent(dupEvent);
          assert.equal(firstRes.handled, true);
          assert.equal(secondRes.handled, false);
          assert.equal(secondRes.reason, 'duplicate');
          assert.equal(lruEnv.transport.sentMessages.length, 1);

          //M 2. 并发重推同 message_id（利用 sendDelayMs 拉长窗口），inFlight 锁拦截第二个。
          lruEnv.transport.sendDelayMs = 25;
          const concurrentEvent = makeInboundEvent({
            messageId: 'om_dup_concurrent',
            chatId: 'oc_dedup',
            content: JSON.stringify({ text: '并发重推' }),
          });
          const [concA, concB] = await Promise.all([
            lruEnv.jimu.ctx.feishu.handleInboundEvent(concurrentEvent),
            lruEnv.jimu.ctx.feishu.handleInboundEvent(concurrentEvent),
          ]);
          lruEnv.transport.sendDelayMs = 0;
          assert.equal(concA.handled, true);
          assert.equal(concB.handled, false);
          assert.equal(concB.reason, 'duplicate');
          assert.equal(lruEnv.transport.sentMessages.length, 2);

          //M 3. LRU 容量上限为 2：内存 LRU 淘汰 om_dup_1 后，持久化 session_queue UNIQUE(claim_key) 仍兜底拦重，不重复回答。
          await lruEnv.jimu.ctx.feishu.handleInboundEvent(
            makeInboundEvent({
              messageId: 'om_lru_3',
              chatId: 'oc_dedup',
              content: JSON.stringify({ text: '三号' }),
            }),
          );
          const stillCached = await lruEnv.jimu.ctx.feishu.handleInboundEvent(concurrentEvent);
          assert.equal(stillCached.reason, 'duplicate');

          const evictedStillDeduped = await lruEnv.jimu.ctx.feishu.handleInboundEvent(dupEvent);
          assert.equal(evictedStillDeduped.handled, false);
          assert.equal(evictedStillDeduped.reason, 'duplicate');
        } finally {
          await lruEnv.close();
        }

        //M 4. 独立验证短内存 TTL 过期后，持久化 session_queue claim_key 依然拦截重复投递（消除重启/过期重答漏洞）。
        const ttlEnv = await createFeishuTestEnv({
          dataDir: tmpDir,
          yamlOptions: {
            withFeishuChannel: true,
            feishuEnabled: true,
            appId: 'cli_0123456789abcdef',
            appSecret: 'sec_dedup_001',
          },
          pluginConfig: {
            dedupTtlMs: 35,
            dedupMaxEntries: 100,
          },
        });
        try {
          const ttlEvent = makeInboundEvent({
            messageId: 'om_ttl_1',
            chatId: 'oc_dedup',
            content: JSON.stringify({ text: 'TTL 验证' }),
          });
          const initial = await ttlEnv.jimu.ctx.feishu.handleInboundEvent(ttlEvent);
          const immediateDup = await ttlEnv.jimu.ctx.feishu.handleInboundEvent(ttlEvent);
          assert.equal(initial.handled, true);
          assert.equal(immediateDup.handled, false);
          assert.equal(immediateDup.reason, 'duplicate');

          await Bun.sleep(60);
          const expiredStillDeduped = await ttlEnv.jimu.ctx.feishu.handleInboundEvent(ttlEvent);
          assert.equal(expiredStillDeduped.handled, false);
          assert.equal(expiredStillDeduped.reason, 'duplicate');
        } finally {
          await ttlEnv.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '5. 拦截机器人自身消息（防自回环）与 allowedOpenIds 白名单过滤',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-guards-');
    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_guard_001',
          botOpenId: 'ou_bot_self',
          allowedOpenIds: ['ou_boss', 'ou_trusted'],
          ownerOpenIds: ['ou_boss'],
        },
      });
      try {
        //G 1. 拦截 sender_type === 'app' / 'bot' 以及 open_id === botOpenId。
        const appSelf = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({ messageId: 'om_self_1', openId: 'ou_boss', senderType: 'app' }),
        );
        const botSelf = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({ messageId: 'om_self_2', openId: 'ou_boss', senderType: 'bot' }),
        );
        const openIdSelf = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({ messageId: 'om_self_3', openId: 'ou_bot_self', senderType: 'user' }),
        );
        assert.equal(appSelf.handled, false);
        assert.equal(appSelf.reason, 'self_or_bot_message');
        assert.equal(botSelf.handled, false);
        assert.equal(botSelf.reason, 'self_or_bot_message');
        assert.equal(openIdSelf.handled, false);
        assert.equal(openIdSelf.reason, 'self_or_bot_message');

        //G 2. 非白名单陌生人消息一律拒绝路由。
        const stranger = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({ messageId: 'om_stranger_1', openId: 'ou_stranger_xyz' }),
        );
        assert.equal(stranger.handled, false);
        assert.equal(stranger.reason, 'sender_not_allowed');
        assert.equal(env.transport.sentMessages.length, 0);

        //M 3. 白名单发送者正常放行并回发。
        const trusted = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_trusted_1',
            openId: 'ou_trusted',
            content: JSON.stringify({ text: '白名单放行验证' }),
          }),
        );
        assert.equal(trusted.handled, true);
        assert.equal(env.transport.sentMessages.length, 1);
        assert.equal(env.transport.sentMessages[0]?.text, 'echo:白名单放行验证');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('6. /new 指令重开新会话（纯 /new 与 /new <问题>）', { timeout: 60_000 }, async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-new-cmd-');
    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_new_cmd_001',
        },
      });
      try {
        const chatId = 'oc_new_cmd_chat';
        const turn1 = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_n1',
            chatId,
            content: JSON.stringify({ text: '旧会话消息' }),
          }),
        );
        assert.equal(turn1.handled, true);
        const firstSessionId = turn1.sessionId!;
        assert.equal(firstSessionId.length > 0, true);

        //M 单独发送 /new：切换至新 sessionId 并回复确认文案。
        const resetTurn = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_n2',
            chatId,
            content: JSON.stringify({ text: ' /new ' }),
          }),
        );
        assert.equal(resetTurn.handled, true);
        assert.equal(resetTurn.action, 'new_session');
        const secondSessionId = resetTurn.sessionId!;
        assert.notEqual(secondSessionId, firstSessionId);
        assert.equal(env.transport.sentMessages[1]?.text.includes('新会话'), true);

        //M 后续普通消息使用新 sessionId。
        const turn2 = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_n3',
            chatId,
            content: JSON.stringify({ text: '新会话第一问' }),
          }),
        );
        assert.equal(turn2.sessionId, secondSessionId);
        assert.equal(env.transport.sentMessages[2]?.text, 'echo:新会话第一问');

        //M `/new <问题>` 一次完成换会话与直投问答。
        const resetWithPrompt = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_n4',
            chatId,
            content: JSON.stringify({ text: '/new 带问题的全新会话' }),
          }),
        );
        assert.equal(resetWithPrompt.handled, true);
        assert.equal(resetWithPrompt.action, 'routed');
        assert.notEqual(resetWithPrompt.sessionId, secondSessionId);
        assert.equal(env.transport.sentMessages[3]?.text, 'echo:带问题的全新会话');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '7. 超长回复按 UTF-8 <= 4000 字节自动分段回发，且发送异常捕获不崩主循环',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-chunking-');
    const origConsoleError = console.error;
    console.error = (): void => undefined;

    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_chunk_secret_999',
        },
      });
      try {
        //M 构造包含中文与 Emoji 的超长文本（UTF-8 > 10000 字节），验证安全切分且绝不劈断多字节字符。
        const longUnit = '积木Bot飞书长文本分段验证🚀\n';
        const longPayload = longUnit.repeat(320);
        assert.equal(Buffer.byteLength(longPayload, 'utf8') > 9000, true);

        const inboundRes = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_long_1',
            chatId: 'oc_long_chat',
            content: JSON.stringify({ text: longPayload }),
          }),
        );
        assert.equal(inboundRes.handled, true);
        assert.equal(inboundRes.replySent, true);
        assert.equal(env.transport.sentMessages.length >= 3, true);

        let reassembled = '';
        for (let idx = 0; idx < env.transport.sentMessages.length; idx += 1) {
          const chunkMsg = env.transport.sentMessages[idx];
          const byteLen = Buffer.byteLength(chunkMsg.text, 'utf8');
          assert.equal(byteLen > 0, true);
          assert.equal(byteLen <= 4000, true);
          assert.equal(chunkMsg.text.includes('\uFFFD'), false);
          if (idx === 0) {
            assert.equal(chunkMsg.replyToMessageId, 'om_long_1');
          }
          if (idx > 0) {
            assert.equal(chunkMsg.replyToMessageId, undefined);
            reassembled += '\n';
          }
          reassembled += chunkMsg.text;
        }
        assert.equal(reassembled.replaceAll('\n', ''), `echo:${longPayload.trim()}`.replaceAll('\n', ''));

        //G 回发阶段抛出包含 appSecret 的传输异常，主循环捕获并脱敏返回 replySent=false，后续消息仍正常。
        env.transport.nextSendError = new Error('network failed with app_secret=sec_chunk_secret_999');
        env.transport.failNextSendCount = 1;
        const failedReplyTurn = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_err_1',
            chatId: 'oc_long_chat',
            content: JSON.stringify({ text: '触发回发失败' }),
          }),
        );
        assert.equal(failedReplyTurn.handled, true);
        assert.equal(failedReplyTurn.replySent, false);
        assert.equal(failedReplyTurn.replyError?.includes('sec_chunk_secret_999'), false);

        const recoveredTurn = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_recover_1',
            chatId: 'oc_long_chat',
            content: JSON.stringify({ text: '故障后自动恢复' }),
          }),
        );
        assert.equal(recoveredTurn.handled, true);
        assert.equal(recoveredTurn.replySent, true);
        const lastSent = env.transport.sentMessages[env.transport.sentMessages.length - 1];
        assert.equal(lastSent?.text, 'echo:故障后自动恢复');
      } finally {
        await env.close();
      }
    } finally {
      console.error = origConsoleError;
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '8. channel/send 事件桥接（仅处理 channel === "feishu" 并兼容 sessionId 反查）',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-chsend-');
    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_chsend_001',
        },
      });
      try {
        //G 非 feishu 渠道事件必须静默忽略。
        await env.jimu.ctx.serial('channel/send' as never, {
          channel: 'web',
          chatId: 'oc_bridge_chat',
          text: 'should_ignore_web',
        } as never);
        assert.equal(env.transport.sentMessages.length, 0);

        //M 先入站建立 chatId <-> sessionId 映射。
        const inbound = await env.jimu.ctx.feishu.handleInboundEvent(
          makeInboundEvent({
            messageId: 'om_bridge_in',
            chatId: 'oc_bridge_chat',
            content: JSON.stringify({ text: '转后台处理' }),
          }),
        );
        assert.equal(env.transport.sentMessages.length, 1);

        //M 1. 直接带 chatId 的 channel/send 回传。
        await env.jimu.ctx.serial('channel/send' as never, {
          channel: 'feishu',
          chatId: 'oc_bridge_chat',
          replyToMessageId: 'om_bridge_in',
          text: '来自 relay 的结果卡片',
        } as never);
        assert.equal(env.transport.sentMessages.length, 2);
        assert.equal(env.transport.sentMessages[1]?.chatId, 'oc_bridge_chat');
        assert.equal(env.transport.sentMessages[1]?.replyToMessageId, 'om_bridge_in');
        assert.equal(env.transport.sentMessages[1]?.text, '来自 relay 的结果卡片');

        //M 2. 仅传 sessionId 反查对应飞书 chatId 回传。
        await env.jimu.ctx.serial('channel/send' as never, {
          channel: 'feishu',
          sessionId: inbound.sessionId,
          text: '按 sessionId 反查回传成功',
        } as never);
        assert.equal(env.transport.sentMessages.length, 3);
        assert.equal(env.transport.sentMessages[2]?.chatId, 'oc_bridge_chat');
        assert.equal(env.transport.sentMessages[2]?.text, '按 sessionId 反查回传成功');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '9. SEC-01 路由鉴权矩阵（未鉴权 401、worker_relay 禁调 /send 403、boss_admin 200）与 dispose 清理',
    { timeout: 60_000 },
    async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-s4-feishu-sec01-');
    const bossToken = 'boss-feishu-admin-001';
    const workerToken = 'worker-feishu-relay-002';

    try {
      const env = await createFeishuTestEnv({
        dataDir: tmpDir,
        yamlOptions: {
          bossToken,
          workerToken,
          withFeishuChannel: true,
          feishuEnabled: true,
          appId: 'cli_0123456789abcdef',
          appSecret: 'sec_sec01_001',
        },
        startHttp: true,
      });

      try {
        const httpApp = env.httpServer!.getFastify();

        //G 1. 未鉴权远端访问（含伪造 x-forwarded-for）一律 401 SEC-01。
        const unauthStatus = await httpApp.inject({
          method: 'GET',
          url: '/api/feishu/status',
          remoteAddress: '198.51.100.20',
          headers: { 'x-forwarded-for': '127.0.0.1' },
        });
        assert.equal(unauthStatus.statusCode, 401);
        assert.equal(unauthStatus.json<{ code: string }>().code, 'SEC-01');

        const unauthSend = await httpApp.inject({
          method: 'POST',
          url: '/api/feishu/send',
          remoteAddress: '198.51.100.20',
          headers: { 'x-forwarded-for': '127.0.0.1' },
          payload: { chatId: 'oc_1', text: 'hijack' },
        });
        assert.equal(unauthSend.statusCode, 401);
        assert.equal(unauthSend.json<{ code: string }>().code, 'SEC-01');

        //G 2. worker_relay 收口至协同白名单，禁调 /api/feishu/*（403 SEC-01）；boss_admin 只读 status 返回 200。
        const workerStatus = await httpApp.inject({
          method: 'GET',
          url: '/api/feishu/status',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerStatus.statusCode, 403);
        assert.equal(workerStatus.json<{ code: string }>().code, 'SEC-01');

        const bossStatus = await httpApp.inject({
          method: 'GET',
          url: '/api/feishu/status',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossStatus.statusCode, 200);
        assert.equal(bossStatus.body.includes('sec_sec01_001'), false);

        const workerSend = await httpApp.inject({
          method: 'POST',
          url: '/api/feishu/send',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${workerToken}` },
          payload: { chatId: 'oc_1', text: 'worker_forbidden' },
        });
        assert.equal(workerSend.statusCode, 403);
        assert.equal(workerSend.json<{ code: string }>().code, 'SEC-01');

        //M 3. 远端 boss_admin 令牌合法推消息返回 200，非法空字段返回 400。
        const badSend = await httpApp.inject({
          method: 'POST',
          url: '/api/feishu/send',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${bossToken}` },
          payload: { chatId: '', text: 'missing chatId' },
        });
        assert.equal(badSend.statusCode, 400);

        const bossSend = await httpApp.inject({
          method: 'POST',
          url: '/api/feishu/send',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${bossToken}` },
          payload: { chatId: 'oc_boss_push', text: '来自远端老板令牌的推播' },
        });
        assert.equal(bossSend.statusCode, 200);
        const bossSendJson = bossSend.json<{ ok: boolean; chunks: string[]; messageIds: string[] }>();
        assert.equal(bossSendJson.ok, true);
        assert.deepEqual(bossSendJson.chunks, ['来自远端老板令牌的推播']);
        assert.equal(bossSendJson.messageIds.length, 1);
        assert.equal(env.transport.sentMessages[0]?.chatId, 'oc_boss_push');
        assert.equal(env.transport.sentMessages[0]?.text, '来自远端老板令牌的推播');

        //M 4. 验证 dispose() 干净停止传输层与定时器且幂等安全。
        await env.jimu.ctx.feishu.dispose();
        await env.jimu.ctx.feishu.dispose();
        assert.equal(env.transport.stopCalls, 1);
        assert.equal(env.jimu.ctx.feishu.getStatus().connected, false);
        await assert.rejects(
          () => env.jimu.ctx.feishu.sendReply({ chatId: 'oc_boss_push', text: 'after dispose' }),
          /已停止/u,
        );

        //M 5. 默认 LarkSdkTransport 离线构造与幂等 stop() 零联网验证。
        const sdkTransport = new feishuPlugin.LarkSdkTransport();
        sdkTransport.stop();
        await assert.rejects(
          () => sdkTransport.sendMessage({ chatId: 'oc_1', text: 'not started' }),
          /尚未初始化/u,
        );
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
