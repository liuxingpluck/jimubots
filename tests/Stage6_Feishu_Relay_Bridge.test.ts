/**
 * JimuBots v0.8.027 飞书「萧何」直通宿主机大哥（BigBrother）双向 Relay 通道集成测试：
 * 1. 未配 `feishuDirectWorker` 时默认走本地 `xiaohe`（`mock-echo`）100% 零回归，不入队 Relay；
 * 2. 配置 `feishu_direct_worker: "BigBrother"` + `feishu_owner_only: true` + `feishu_bot_ids: ["xiaohe"]` 时：
 *    - 老板消息经 `channel/after-receive` 转入 `BigBrother` 收件箱并置 `handled = true`，本地 `xiaohe` 零调用不抢答；
 *    - 非老板（普通白名单成员）消息不入队，正常走本地 `xiaohe` 回复；
 * 3. `POST /api/relay/reply` 经 `channel/send` 准确回发 `FeishuTransport.sendMessage`：
 *    - 内存缓存命中时准确携带 `chatId` 与原飞书 `replyToMessageId`；
 *    - 清空内存缓存（模拟服务重启）后仍凭 `fromWorker = 'feishu:<chatId>'` 准确回发飞书，零丢单。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 离线可控测试飞书传输桩：记录全部出站回复并允许模拟入站推送。 */
class MockBridgeFeishuTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];
  private startInput: FeishuTransportStartInput | undefined;
  private seq = 0;

  /**
   * 启动离线测试传输桩并立即上报已连接。
   * @param input 飞书传输层启动参数。
   */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startInput = input;
    input.onStatusChange?.({ connected: true });
  }

  /**
   * 记录出站发送请求并返回递增测试消息 ID。
   * @param input 出站发送参数。
   * @returns 模拟的飞书发送结果。
   */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    this.seq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_out_${String(this.seq)}` };
  }

  /** 停止传输桩。 */
  stop(): void {
    this.startInput = undefined;
  }

  /**
   * 模拟飞书服务器推送一条 `im.message.receive_v1` 入站事件。
   * @param event 模拟飞书入站事件载荷。
   */
  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.startInput === undefined) {
      throw new Error('MockBridgeFeishuTransport 尚未 start');
    }
    await this.startInput.onMessage(event);
  }
}

/**
 * 构造测试专用 config.yaml（支持按需开启顶层 `relay` 飞书直通配置）。
 * @param options 场景开关配置项。
 * @returns YAML 文本。
 */
function buildBridgeTestYaml(options: {
  readonly feishuDirectWorker?: string;
  readonly feishuOwnerOnly?: boolean;
  readonly feishuBotIds?: readonly string[];
}): string {
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_bridge_admin_tok"',
    'storage:',
    '  dialect: sqlite',
    '  sqlite: "data.db"',
    'bots:',
    '  - id: xiaohe',
    '    name: "萧和大管家"',
    '    model: "mock/echo"',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - collab',
    'channels:',
    '  feishu:',
    '    enabled: true',
    '    app_id: "cli_test_xiaohe_app"',
    '    app_secret: "sec_test_xiaohe_never_leak"',
    '    bot_id: "xiaohe"',
    '    allowed_open_ids:',
    '      - "ou_owner_boss"',
    '      - "ou_member_guest"',
    '    owner_open_ids:',
    '      - "ou_owner_boss"',
  ];

  if (options.feishuDirectWorker !== undefined) {
    lines.push('relay:');
    lines.push('  worker_token: "worker_bridge_tok_027"');
    lines.push(`  feishu_direct_worker: "${options.feishuDirectWorker}"`);
    if (options.feishuOwnerOnly !== undefined) {
      lines.push(`  feishu_owner_only: ${String(options.feishuOwnerOnly)}`);
    }
    if (options.feishuBotIds !== undefined) {
      lines.push('  feishu_bot_ids:');
      for (const botId of options.feishuBotIds) {
        lines.push(`    - "${botId}"`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * 构造飞书标准文本入站事件载荷。
 * @param params 包含消息 ID、聊天 ID、发送者与正文的单对象入参。
 * @returns 飞书 `im.message.receive_v1` 事件对象。
 */
function buildFeishuTextEvent(params: {
  readonly messageId: string;
  readonly chatId: string;
  readonly senderOpenId: string;
  readonly text: string;
}): FeishuReceiveMessageEvent {
  return {
    app_id: 'cli_test_xiaohe_app',
    sender: {
      sender_type: 'user',
      sender_id: {
        open_id: params.senderOpenId,
      },
    },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: params.text }),
    },
  };
}

/**
 * 挂载带 MockFeishuTransport 与 HTTP 服务的完整测试环境。
 * @param options 临时数据目录与配置选项。
 * @returns 测试上下文句柄。
 */
async function createBridgeTestEnv(options: {
  readonly dataDir: string;
  readonly feishuDirectWorker?: string;
  readonly feishuOwnerOnly?: boolean;
  readonly feishuBotIds?: readonly string[];
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  readonly transport: MockBridgeFeishuTransport;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: buildBridgeTestYaml({
      feishuDirectWorker: options.feishuDirectWorker,
      feishuOwnerOnly: options.feishuOwnerOnly,
      feishuBotIds: options.feishuBotIds,
    }),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    const transport = new MockBridgeFeishuTransport();
    await jimu.ctx.plugin(feishuPlugin);
    jimu.ctx.feishu.setTransport(transport);
    await jimu.ctx.feishu.connect();

    const serveOptions = checks.resolveServeStartupOptions(
      { host: '127.0.0.1', port: 0 },
      jimu.ctx.resources.config,
    );
    httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    await httpServer.start();

    return {
      jimu,
      httpServer,
      transport,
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

void test.describe('Stage6 飞书「萧何」直通宿主机大哥双向 Relay 通道（v0.8.027）', () => {
  void test.it('用例 1：未配置 feishuDirectWorker 时默认走本地 xiaohe 零回归且不入队 Relay', async () => {
    const tmpDir = testTmp.createTestTempDir('stage6-feishu-bridge-default-');
    try {
      const env = await createBridgeTestEnv({ dataDir: tmpDir });
      try {
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_default_1',
            chatId: 'oc_default_chat',
            senderOpenId: 'ou_owner_boss',
            text: '萧何你在吗',
          }),
        );

        assert.equal(env.transport.sentMessages.length, 1);
        assert.equal(env.transport.sentMessages[0].chatId, 'oc_default_chat');
        assert.equal(env.transport.sentMessages[0].text.includes('萧何你在吗'), true);

        const inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'BigBrother', state: 'all' });
        assert.equal(inbox.count, 0);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 2：启用直通后老板消息入队且本地模型零抢答，非老板消息仍走本地 xiaohe', async () => {
    const tmpDir = testTmp.createTestTempDir('stage6-feishu-bridge-filter-');
    try {
      const env = await createBridgeTestEnv({
        dataDir: tmpDir,
        feishuDirectWorker: 'BigBrother',
        feishuOwnerOnly: true,
        feishuBotIds: ['xiaohe'],
      });
      try {
        let modelCallCount = 0;
        env.jimu.ctx.on('session/before-model', () => {
          modelCallCount += 1;
        });

        //M 2a. 老板给 xiaohe 发消息：直接入队 BigBrother，handled=true，本地模型 0 次调用、不发本地回复。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_boss_001',
            chatId: 'oc_boss_chat_1',
            senderOpenId: 'ou_owner_boss',
            text: '大哥帮我部署 v0.8.027',
          }),
        );

        assert.equal(modelCallCount, 0);
        assert.equal(env.transport.sentMessages.length, 0);

        const bossInbox = await env.jimu.ctx.relay.pollInbox({
          workerId: 'BigBrother',
          state: 'pending',
        });
        assert.equal(bossInbox.count, 1);
        assert.equal(bossInbox.items[0].fromWorker, 'feishu:oc_boss_chat_1');
        assert.equal(bossInbox.items[0].toWorker, 'BigBrother');
        assert.equal(bossInbox.items[0].direction, 'inbound');
        assert.equal(bossInbox.items[0].text, '大哥帮我部署 v0.8.027');
        assert.equal(typeof bossInbox.items[0].sessionId, 'string');

        //M 2b. 非老板（普通白名单成员）发消息：不入队 BigBrother，正常走本地 xiaohe（mock-echo）回复。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_guest_001',
            chatId: 'oc_guest_chat_1',
            senderOpenId: 'ou_member_guest',
            text: '普通成员问候',
          }),
        );

        assert.equal(modelCallCount, 1);
        assert.equal(env.transport.sentMessages.length, 1);
        assert.equal(env.transport.sentMessages[0].chatId, 'oc_guest_chat_1');
        assert.equal(env.transport.sentMessages[0].text.includes('普通成员问候'), true);

        const afterGuestInbox = await env.jimu.ctx.relay.pollInbox({
          workerId: 'BigBrother',
          state: 'pending',
        });
        assert.equal(afterGuestInbox.count, 1);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 3：POST /api/relay/reply 经 channel/send 准确回发飞书（含模拟重启清空内存缓存兜底）', async () => {
    const tmpDir = testTmp.createTestTempDir('stage6-feishu-bridge-reply-');
    try {
      const env = await createBridgeTestEnv({
        dataDir: tmpDir,
        feishuDirectWorker: 'BigBrother',
        feishuOwnerOnly: true,
        feishuBotIds: ['xiaohe'],
      });
      try {
        //M 3a. 入队第 1 条老板飞书消息并走 POST /api/relay/reply（命中内存 LRU 缓存，带原 replyToMessageId）。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_boss_reply_1',
            chatId: 'oc_boss_chat_live',
            senderOpenId: 'ou_owner_boss',
            text: '第一条任务指令',
          }),
        );

        const httpApp = env.httpServer.getFastify();
        const firstInboxRes = await httpApp.inject({
          method: 'GET',
          url: '/api/relay/inbox?workerId=BigBrother&state=pending&limit=50',
          headers: { authorization: 'Bearer worker_bridge_tok_027' },
        });
        assert.equal(firstInboxRes.statusCode, 200);
        const firstInboxJson = firstInboxRes.json<{
          readonly ok: boolean;
          readonly items: readonly { readonly id: number; readonly fromWorker: string }[];
        }>();
        assert.equal(firstInboxJson.ok, true);
        assert.equal(firstInboxJson.items.length, 1);
        const firstMsgId = firstInboxJson.items[0].id;

        const firstReplyRes = await httpApp.inject({
          method: 'POST',
          url: '/api/relay/reply',
          headers: { authorization: 'Bearer worker_bridge_tok_027' },
          payload: {
            id: firstMsgId,
            workerId: 'BigBrother',
            text: '大哥已收到第一条指令，正在执行！',
          },
        });
        assert.equal(firstReplyRes.statusCode, 200);
        assert.equal(env.transport.sentMessages.length, 1);
        assert.equal(env.transport.sentMessages[0].chatId, 'oc_boss_chat_live');
        assert.equal(env.transport.sentMessages[0].replyToMessageId, 'om_boss_reply_1');
        assert.equal(env.transport.sentMessages[0].text, '大哥已收到第一条指令，正在执行！');

        //M 3b. 入队第 2 条消息后清空内存 LRU（模拟进程重启），验证仍凭 fromWorker='feishu:<chatId>' 准确回发。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_boss_reply_2',
            chatId: 'oc_boss_chat_restart',
            senderOpenId: 'ou_owner_boss',
            text: '重启后第二条指令',
          }),
        );
        const secondInbox = await env.jimu.ctx.relay.pollInbox({
          workerId: 'BigBrother',
          state: 'pending',
        });
        assert.equal(secondInbox.count, 1);
        const secondMsgId = secondInbox.items[0].id;

        env.jimu.ctx.relay.clearFeishuReplyContextCache();

        const secondReplyRes = await httpApp.inject({
          method: 'POST',
          url: '/api/relay/reply',
          headers: { authorization: 'Bearer worker_bridge_tok_027' },
          payload: {
            id: secondMsgId,
            workerId: 'BigBrother',
            text: '重启后依然原路送达飞书！',
          },
        });
        assert.equal(secondReplyRes.statusCode, 200);
        assert.equal(env.transport.sentMessages.length, 2);
        assert.equal(env.transport.sentMessages[1].chatId, 'oc_boss_chat_restart');
        assert.equal(env.transport.sentMessages[1].replyToMessageId, undefined);
        assert.equal(env.transport.sentMessages[1].text, '重启后依然原路送达飞书！');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
