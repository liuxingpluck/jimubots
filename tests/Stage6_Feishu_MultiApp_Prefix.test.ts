/**
 * JimuBots v0.8.028 多应用飞书 + Relay 五级直通与前缀路由矩阵集成测试：
 * 1. 多应用并发（`cli_app_xiaohe` 绑 `xiaohe`、`cli_app_zxl` 绑 `zxl`，各自挂独立 MockTransport）防串号双向回发；
 * 2. 外部人员（`isOwner=false`）在私聊/群聊发送 `cc ` / `CC ` / `哈基米` / `哈基米大帝` / `北美大豆包` /
 *    `hx ` / `韩信 ` / `xh ` / `萧何 ` 精准入队对应助手，本地模型 0 抢答，`GET /api/relay/inbox` 返回 `feishuMeta`；
 * 3. 五级严格优先级实测：`exclusive_bots > helpers[].prefixes > owner_p2p_direct > owner_group_direct > feishuDirectWorker`，
 *    叠加前缀长度降序匹配与 `config/reloaded` 热刷新；
 * 4. 跨重启模拟（`clearFeishuReplyContextCache()`）：凭 `fromWorker='feishu:<appId>:<chatId>'` 通过
 *    `POST /api/relay/reply` 仍精确回发对应 `appId` 的飞书机器人，绝不串号。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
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

/** 离线可控测试飞书传输桩：按应用隔离记录全部出站回复并允许模拟入站推送。 */
class MockMultiAppFeishuTransport implements FeishuTransport {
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
      throw new Error('MockMultiAppFeishuTransport 尚未 start');
    }
    await this.startInput.onMessage(event);
  }
}

/** 测试用多应用条目定义。 */
interface TestFeishuAppSpec {
  readonly appId: string;
  readonly botId: string;
}

/** 测试用 Relay 路由配置选项。 */
interface TestRelayRoutingSpec {
  readonly exclusiveBots?: ReadonlyArray<{ readonly bot: string; readonly helper: string }>;
  readonly helpers?: ReadonlyArray<{
    readonly name: string;
    readonly title?: string;
    readonly prefixes: readonly string[];
    readonly caseInsensitive?: boolean;
  }>;
  readonly nonOwnerPrefixRouting?: boolean;
  readonly ownerP2pDirect?: ReadonlyArray<{ readonly bot: string; readonly helper: string }>;
  readonly ownerGroupDirect?: ReadonlyArray<{ readonly chatId: string; readonly bot: string; readonly helper: string }>;
  readonly feishuDirectWorker?: string;
  readonly feishuOwnerOnly?: boolean;
  readonly feishuBotIds?: readonly string[];
}

/**
 * 构造多应用飞书 + 五级 Relay 路由测试专用 `config.yaml`。
 * @param options 机器人、多应用与 Relay 规则配置项。
 * @returns YAML 配置文本。
 */
function buildMultiAppConfigYaml(options: {
  readonly apps: readonly TestFeishuAppSpec[];
  readonly relay?: TestRelayRoutingSpec;
}): string {
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_multiapp_admin_tok"',
    'storage:',
    '  dialect: sqlite',
    '  sqlite: "data.db"',
    'bots:',
  ];

  for (const appSpec of options.apps) {
    lines.push(`  - id: ${appSpec.botId}`);
    lines.push(`    name: "机器人-${appSpec.botId}"`);
    lines.push('    model: "mock/echo"');
  }

  lines.push(
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - collab',
    'channels:',
    '  feishu:',
    '    enabled: true',
    '    allowed_open_ids:',
    '      - "ou_owner_boss"',
    '      - "ou_external_guest"',
    '    owner_open_ids:',
    '      - "ou_owner_boss"',
    '    apps:',
  );

  for (const appSpec of options.apps) {
    lines.push(`      - enabled: true`);
    lines.push(`        app_id: "${appSpec.appId}"`);
    lines.push(`        app_secret: "sec_test_${appSpec.botId}_never_leak"`);
    lines.push(`        bot_id: "${appSpec.botId}"`);
    lines.push('        allowed_open_ids:');
    lines.push('          - "ou_owner_boss"');
    lines.push('          - "ou_external_guest"');
    lines.push('        owner_open_ids:');
    lines.push('          - "ou_owner_boss"');
  }

  lines.push('relay:');
  lines.push('  worker_token: "worker_multiapp_tok_028"');
  if (options.relay !== undefined) {
    if (options.relay.exclusiveBots !== undefined && options.relay.exclusiveBots.length > 0) {
      lines.push('  exclusive_bots:');
      for (const rule of options.relay.exclusiveBots) {
        lines.push(`    - bot: "${rule.bot}"`);
        lines.push(`      helper: "${rule.helper}"`);
      }
    }
    if (options.relay.helpers !== undefined && options.relay.helpers.length > 0) {
      lines.push('  helpers:');
      for (const helper of options.relay.helpers) {
        lines.push(`    - name: "${helper.name}"`);
        if (helper.title !== undefined) {
          lines.push(`      title: "${helper.title}"`);
        }
        if (helper.caseInsensitive !== undefined) {
          lines.push(`      case_insensitive: ${String(helper.caseInsensitive)}`);
        }
        lines.push('      prefixes:');
        for (const prefix of helper.prefixes) {
          lines.push(`        - ${JSON.stringify(prefix)}`);
        }
      }
    }
    if (options.relay.nonOwnerPrefixRouting !== undefined) {
      lines.push(`  non_owner_prefix_routing: ${String(options.relay.nonOwnerPrefixRouting)}`);
    }
    if (options.relay.ownerP2pDirect !== undefined && options.relay.ownerP2pDirect.length > 0) {
      lines.push('  owner_p2p_direct:');
      for (const rule of options.relay.ownerP2pDirect) {
        lines.push(`    - bot: "${rule.bot}"`);
        lines.push(`      helper: "${rule.helper}"`);
      }
    }
    if (options.relay.ownerGroupDirect !== undefined && options.relay.ownerGroupDirect.length > 0) {
      lines.push('  owner_group_direct:');
      for (const rule of options.relay.ownerGroupDirect) {
        lines.push(`    - chat_id: "${rule.chatId}"`);
        lines.push(`      bot: "${rule.bot}"`);
        lines.push(`      helper: "${rule.helper}"`);
      }
    }
    if (options.relay.feishuDirectWorker !== undefined) {
      lines.push(`  feishu_direct_worker: "${options.relay.feishuDirectWorker}"`);
    }
    if (options.relay.feishuOwnerOnly !== undefined) {
      lines.push(`  feishu_owner_only: ${String(options.relay.feishuOwnerOnly)}`);
    }
    if (options.relay.feishuBotIds !== undefined && options.relay.feishuBotIds.length > 0) {
      lines.push('  feishu_bot_ids:');
      for (const botId of options.relay.feishuBotIds) {
        lines.push(`    - "${botId}"`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * 构造飞书多应用入站文本事件载荷。
 * @param params 包含应用 ID、消息 ID、聊天 ID、场景类型、发送者与正文的单对象入参。
 * @returns 飞书 `im.message.receive_v1` 事件对象。
 */
function buildMultiAppFeishuEvent(params: {
  readonly appId: string;
  readonly messageId: string;
  readonly chatId: string;
  readonly chatType?: 'p2p' | 'group';
  readonly senderOpenId: string;
  readonly text: string;
}): FeishuReceiveMessageEvent {
  return {
    app_id: params.appId,
    sender: {
      sender_type: 'user',
      sender_id: {
        open_id: params.senderOpenId,
      },
    },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId,
      chat_type: params.chatType ?? 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: params.text }),
    },
  };
}

/**
 * 挂载多应用飞书 MockTransport 映射与 Fastify HTTP 服务。
 * @param options 临时数据目录、飞书多应用列表与 Relay 路由配置。
 * @returns 测试上下文句柄。
 */
async function createMultiAppTestEnv(options: {
  readonly dataDir: string;
  readonly apps: readonly TestFeishuAppSpec[];
  readonly relay?: TestRelayRoutingSpec;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  readonly transports: ReadonlyMap<string, MockMultiAppFeishuTransport>;
  readonly configPath: string;
  close(): Promise<void>;
}> {
  const yamlText = buildMultiAppConfigYaml({
    apps: options.apps,
    relay: options.relay,
  });
  const configPath = path.join(options.dataDir, 'config.yaml');
  fs.mkdirSync(options.dataDir, { recursive: true });
  fs.writeFileSync(configPath, yamlText, 'utf8');

  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    const transports = new Map<string, MockMultiAppFeishuTransport>();
    await jimu.ctx.plugin(feishuPlugin);
    for (const appSpec of options.apps) {
      const mockTransport = new MockMultiAppFeishuTransport();
      transports.set(appSpec.appId, mockTransport);
      jimu.ctx.feishu.setTransport(mockTransport, appSpec.appId);
    }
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
      transports,
      configPath,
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

/** 收件箱 HTTP 查询响应条目类型。 */
interface InboxHttpItem {
  readonly id: number;
  readonly fromWorker: string;
  readonly toWorker: string;
  readonly text: string;
  readonly feishuMeta?: {
    readonly appId?: string;
    readonly botId?: string;
    readonly chatId: string;
    readonly chatType?: string;
    readonly isOwner?: boolean;
    readonly senderOpenId?: string;
    readonly matchedRule?: string;
  };
}

/**
 * 通过 Fastify inject 调用 `GET /api/relay/inbox` 获取待处理收件。
 * @param params 包含 HTTP 应用、workerId 与可选 state 的单对象入参。
 * @returns 收件条目数组。
 */
async function fetchInboxViaHttp(params: {
  readonly httpServer: serverMod.JimuHttpServer;
  readonly workerId: string;
  readonly state?: string;
}): Promise<readonly InboxHttpItem[]> {
  const stateParam = params.state ?? 'pending';
  const res = await params.httpServer.getFastify().inject({
    method: 'GET',
    url: `/api/relay/inbox?workerId=${encodeURIComponent(params.workerId)}&state=${stateParam}&limit=50`,
    headers: { authorization: 'Bearer worker_multiapp_tok_028' },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json<{ readonly ok: boolean; readonly items: readonly InboxHttpItem[] }>();
  assert.equal(body.ok, true);
  return body.items;
}

/**
 * 通过 Fastify inject 调用 `POST /api/relay/reply` 回执指定协同消息。
 * @param params 包含 HTTP 服务、消息 ID、workerId 与回复正文的单对象入参。
 */
async function postReplyViaHttp(params: {
  readonly httpServer: serverMod.JimuHttpServer;
  readonly id: number;
  readonly workerId: string;
  readonly text: string;
}): Promise<void> {
  const res = await params.httpServer.getFastify().inject({
    method: 'POST',
    url: '/api/relay/reply',
    headers: { authorization: 'Bearer worker_multiapp_tok_028' },
    payload: {
      id: params.id,
      workerId: params.workerId,
      text: params.text,
    },
  });
  assert.equal(res.statusCode, 200);
}

void test.describe('Stage6 飞书多应用 + 五级直通与前缀路由矩阵（v0.8.028）', () => {
  void test.it('用例 1：双飞书应用并发入站与精准回发（cli_app_xiaohe ⇄ xiaohe，cli_app_zxl ⇄ zxl，零串号）', async () => {
    const tmpDir = testTmp.createTestTempDir('stage6-feishu-multiapp-concurrent-');
    try {
      const env = await createMultiAppTestEnv({
        dataDir: tmpDir,
        apps: [
          { appId: 'cli_app_xiaohe', botId: 'xiaohe' },
          { appId: 'cli_app_zxl', botId: 'zxl' },
        ],
        relay: {
          ownerP2pDirect: [
            { bot: 'xiaohe', helper: 'XiaoHe' },
            { bot: 'zxl', helper: 'Claude' },
          ],
        },
      });
      try {
        const transportXiaohe = env.transports.get('cli_app_xiaohe');
        const transportZxl = env.transports.get('cli_app_zxl');
        assert.notEqual(transportXiaohe, undefined);
        assert.notEqual(transportZxl, undefined);
        if (transportXiaohe === undefined || transportZxl === undefined) return;

        //M 并发推入来自两个独立飞书应用的老板私聊消息。
        await Promise.all([
          transportXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_multi_xh_1',
              chatId: 'oc_p2p_xiaohe_1',
              chatType: 'p2p',
              senderOpenId: 'ou_owner_boss',
              text: '萧何应用消息：准备发版',
            }),
          ),
          transportZxl.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_zxl',
              messageId: 'om_multi_zxl_1',
              chatId: 'oc_p2p_zxl_1',
              chatType: 'p2p',
              senderOpenId: 'ou_owner_boss',
              text: '小灵应用消息：巡检云主机',
            }),
          ),
        ]);

        const xhInbox = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'XiaoHe' });
        const claudeInbox = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'Claude' });
        assert.equal(xhInbox.length, 1);
        assert.equal(claudeInbox.length, 1);
        assert.equal(xhInbox[0].fromWorker, 'feishu:cli_app_xiaohe:oc_p2p_xiaohe_1');
        assert.equal(xhInbox[0].feishuMeta?.appId, 'cli_app_xiaohe');
        assert.equal(xhInbox[0].feishuMeta?.botId, 'xiaohe');
        assert.equal(xhInbox[0].feishuMeta?.isOwner, true);
        assert.equal(claudeInbox[0].fromWorker, 'feishu:cli_app_zxl:oc_p2p_zxl_1');
        assert.equal(claudeInbox[0].feishuMeta?.appId, 'cli_app_zxl');
        assert.equal(claudeInbox[0].feishuMeta?.botId, 'zxl');

        //M 分别回信并核验各自只通过对应应用的 Transport 原路送达，绝不串号。
        await postReplyViaHttp({
          httpServer: env.httpServer,
          id: xhInbox[0].id,
          workerId: 'XiaoHe',
          text: '萧何已就绪发版',
        });
        await postReplyViaHttp({
          httpServer: env.httpServer,
          id: claudeInbox[0].id,
          workerId: 'Claude',
          text: '小灵云主机正常',
        });

        assert.equal(transportXiaohe.sentMessages.length, 1);
        assert.equal(transportXiaohe.sentMessages[0].chatId, 'oc_p2p_xiaohe_1');
        assert.equal(transportXiaohe.sentMessages[0].replyToMessageId, 'om_multi_xh_1');
        assert.equal(transportXiaohe.sentMessages[0].text, '萧何已就绪发版');

        assert.equal(transportZxl.sentMessages.length, 1);
        assert.equal(transportZxl.sentMessages[0].chatId, 'oc_p2p_zxl_1');
        assert.equal(transportZxl.sentMessages[0].replyToMessageId, 'om_multi_zxl_1');
        assert.equal(transportZxl.sentMessages[0].text, '小灵云主机正常');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 2：外部成员（isOwner=false）在私聊/群聊触发 cc/hx/xh 前缀路由，本地模型 0 抢答', async () => {
    const tmpDir = testTmp.createTestTempDir('stage6-feishu-external-prefix-');
    try {
      const env = await createMultiAppTestEnv({
        dataDir: tmpDir,
        apps: [
          { appId: 'cli_app_xiaohe', botId: 'xiaohe' },
          { appId: 'cli_app_zxl', botId: 'zxl' },
        ],
        relay: {
          nonOwnerPrefixRouting: true,
          helpers: [
            { name: 'Claude', title: '哈基米', prefixes: ['cc ', 'CC ', '北美大豆包', '哈基米大帝', '哈基米'] },
            { name: 'HanXin', title: '韩信', prefixes: ['hx ', '韩信 '] },
            { name: 'XiaoHe', title: '萧何', prefixes: ['xh ', '萧何 '] },
          ],
        },
      });
      try {
        const transportXiaohe = env.transports.get('cli_app_xiaohe');
        const transportZxl = env.transports.get('cli_app_zxl');
        assert.notEqual(transportXiaohe, undefined);
        assert.notEqual(transportZxl, undefined);
        if (transportXiaohe === undefined || transportZxl === undefined) return;

        let modelCallCount = 0;
        env.jimu.ctx.on('session/before-model', () => {
          modelCallCount += 1;
        });

        //M 外部人员分别在私聊与群聊使用各类大小写/中英文前缀。
        await transportZxl.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_zxl',
            messageId: 'om_ext_cc_1',
            chatId: 'oc_ext_p2p_1',
            chatType: 'p2p',
            senderOpenId: 'ou_external_guest',
            text: 'cc 帮我查一下',
          }),
        );
        await transportXiaohe.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_xiaohe',
            messageId: 'om_ext_cc_2',
            chatId: 'oc_ext_grp_1',
            chatType: 'group',
            senderOpenId: 'ou_external_guest',
            text: 'CC 帮我查一下',
          }),
        );
        await transportXiaohe.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_xiaohe',
            messageId: 'om_ext_hjm_1',
            chatId: 'oc_ext_p2p_2',
            chatType: 'p2p',
            senderOpenId: 'ou_external_guest',
            text: '哈基米 帮我看下',
          }),
        );
        await transportZxl.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_zxl',
            messageId: 'om_ext_hx_1',
            chatId: 'oc_ext_grp_2',
            chatType: 'group',
            senderOpenId: 'ou_external_guest',
            text: 'hx 帮我改下代码',
          }),
        );
        await transportXiaohe.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_xiaohe',
            messageId: 'om_ext_hx_2',
            chatId: 'oc_ext_p2p_3',
            chatType: 'p2p',
            senderOpenId: 'ou_external_guest',
            text: '韩信 帮我看下',
          }),
        );
        await transportZxl.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_zxl',
            messageId: 'om_ext_xh_1',
            chatId: 'oc_ext_grp_3',
            chatType: 'group',
            senderOpenId: 'ou_external_guest',
            text: 'xh 帮我部署',
          }),
        );

        assert.equal(modelCallCount, 0);
        assert.equal(transportXiaohe.sentMessages.length, 0);
        assert.equal(transportZxl.sentMessages.length, 0);

        const claudeItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'Claude' });
        const hanxinItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'HanXin' });
        const xiaoheItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'XiaoHe' });

        assert.equal(claudeItems.length, 3);
        assert.equal(claudeItems.every((item) => item.feishuMeta?.isOwner === false), true);
        assert.equal(claudeItems[0].feishuMeta?.botId, 'zxl');
        assert.equal(claudeItems[0].feishuMeta?.chatType, 'p2p');
        assert.equal(claudeItems[1].feishuMeta?.botId, 'xiaohe');
        assert.equal(claudeItems[1].feishuMeta?.chatType, 'group');
        assert.equal(claudeItems[2].feishuMeta?.botId, 'xiaohe');

        assert.equal(hanxinItems.length, 2);
        assert.equal(hanxinItems[0].feishuMeta?.isOwner, false);
        assert.equal(hanxinItems[0].feishuMeta?.botId, 'zxl');
        assert.equal(hanxinItems[1].feishuMeta?.isOwner, false);
        assert.equal(hanxinItems[1].feishuMeta?.botId, 'xiaohe');

        assert.equal(xiaoheItems.length, 1);
        assert.equal(xiaoheItems[0].feishuMeta?.isOwner, false);
        assert.equal(xiaoheItems[0].feishuMeta?.botId, 'zxl');
        assert.equal(xiaoheItems[0].feishuMeta?.chatType, 'group');
        assert.equal(xiaoheItems[0].feishuMeta?.matchedRule, 'helpers.prefixes');

        //M 边界校验：未命中词边界的英文前缀（如 cclock）不误劫持，由本地模型正常应答。
        await transportZxl.emitInbound(
          buildMultiAppFeishuEvent({
            appId: 'cli_app_zxl',
            messageId: 'om_ext_nonprefix',
            chatId: 'oc_ext_p2p_local',
            chatType: 'p2p',
            senderOpenId: 'ou_external_guest',
            text: 'cclock 查询本地时间',
          }),
        );
        assert.equal(modelCallCount, 1);
        assert.equal(transportZxl.sentMessages.length, 1);
        assert.equal(transportZxl.sentMessages[0].chatId, 'oc_ext_p2p_local');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it(
    '用例 3：五级严格优先级 + 前缀长度降序匹配 + config/reloaded 热刷新实测',
    async () => {
      const tmpDir = testTmp.createTestTempDir('stage6-feishu-five-tier-');
      try {
        const apps: readonly TestFeishuAppSpec[] = [
          { appId: 'cli_app_excl', botId: 'excl_bot' },
          { appId: 'cli_app_xiaohe', botId: 'xiaohe' },
          { appId: 'cli_app_zxl', botId: 'zxl' },
        ];
        const env = await createMultiAppTestEnv({
          dataDir: tmpDir,
          apps,
          relay: {
            exclusiveBots: [{ bot: 'excl_bot', helper: 'ExclusiveWorker' }],
            nonOwnerPrefixRouting: true,
            helpers: [
              //M 故将短前缀放前面、长前缀放后面，验证按前缀长度降序匹配。
              { name: 'ShortHjmWorker', prefixes: ['哈基米'] },
              { name: 'Claude', prefixes: ['cc ', '哈基米大帝'] },
              { name: 'HanXin', prefixes: ['hx '] },
            ],
            ownerP2pDirect: [{ bot: 'xiaohe', helper: 'P2pOwnerWorker' }],
            ownerGroupDirect: [{ chatId: 'oc_vip_group', bot: 'xiaohe', helper: 'GroupOwnerWorker' }],
            feishuDirectWorker: 'LegacyFallbackWorker',
            feishuOwnerOnly: true,
            feishuBotIds: ['zxl'],
          },
        });
        try {
          const tExcl = env.transports.get('cli_app_excl');
          const tXiaohe = env.transports.get('cli_app_xiaohe');
          const tZxl = env.transports.get('cli_app_zxl');
          assert.notEqual(tExcl, undefined);
          assert.notEqual(tXiaohe, undefined);
          assert.notEqual(tZxl, undefined);
          if (tExcl === undefined || tXiaohe === undefined || tZxl === undefined) return;

          //M 1 > 2：独占机器人即便收到其他助手前缀与外部人消息，仍最高优先级锁定 ExclusiveWorker。
          await tExcl.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_excl',
              messageId: 'om_p1_vs_p2',
              chatId: 'oc_p1_chat',
              chatType: 'group',
              senderOpenId: 'ou_external_guest',
              text: 'hx 试图覆盖独占机器人',
            }),
          );
          const exclInbox = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'ExclusiveWorker' });
          assert.equal(exclInbox.length, 1);
          assert.equal(exclInbox[0].feishuMeta?.matchedRule, 'exclusive_bots');

          //M 前缀长度降序：'哈基米大帝' (5字) 必须压过写在前面的 '哈基米' (3字)。
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_len_desc',
              chatId: 'oc_len_chat',
              chatType: 'p2p',
              senderOpenId: 'ou_external_guest',
              text: '哈基米大帝 请分析长前缀优先级',
            }),
          );

          //M 2 > 3：老板私聊 xiaohe 发 'hx ...' 时，helpers[].prefixes 优先于 owner_p2p_direct。
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_p2_vs_p3',
              chatId: 'oc_p2p_xh',
              chatType: 'p2p',
              senderOpenId: 'ou_owner_boss',
              text: 'hx 老板私聊带前缀优先走韩信',
            }),
          );

          //M 2 > 4：老板在受信群发 'cc ...' 给 xiaohe 时，helpers[].prefixes 优先于 owner_group_direct。
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_p2_vs_p4',
              chatId: 'oc_vip_group',
              chatType: 'group',
              senderOpenId: 'ou_owner_boss',
              text: 'cc 受信群带前缀优先走 Claude',
            }),
          );

          //M 3 > 5：老板私聊 xiaohe 无前缀消息命中 owner_p2p_direct。
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_p3_hit',
              chatId: 'oc_p2p_xh',
              chatType: 'p2p',
              senderOpenId: 'ou_owner_boss',
              text: '老板私聊免前缀直通',
            }),
          );

          //M 4 > 5：老板在受信群 oc_vip_group 发给 xiaohe 无前缀消息命中 owner_group_direct。
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_p4_hit',
              chatId: 'oc_vip_group',
              chatType: 'group',
              senderOpenId: 'ou_owner_boss',
              text: '老板受信群免前缀直通',
            }),
          );

          //M 第 5 级兜底：老板给 zxl 发无前缀消息命中 feishuDirectWorker，保持两段旧格式 feishu:<chatId>。
          await tZxl.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_zxl',
              messageId: 'om_p5_hit',
              chatId: 'oc_zxl_legacy',
              chatType: 'p2p',
              senderOpenId: 'ou_owner_boss',
              text: '第 5 级老配置兜底直通',
            }),
          );

          //M 权限守卫：外部成员在私聊或受信群发无前缀消息绝不触发第 3/4/5 级直通，走本地回复。
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_guard_p2p_ext',
              chatId: 'oc_ext_p2p_guard',
              chatType: 'p2p',
              senderOpenId: 'ou_external_guest',
              text: '外部人私聊无前缀消息',
            }),
          );
          await tXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_guard_grp_ext',
              chatId: 'oc_vip_group',
              chatType: 'group',
              senderOpenId: 'ou_external_guest',
              text: '外部人在受信群无前缀消息',
            }),
          );

          const claudeItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'Claude' });
          const shortHjmItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'ShortHjmWorker' });
          const hanxinItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'HanXin' });
          const p2pItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'P2pOwnerWorker' });
          const grpItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'GroupOwnerWorker' });
          const legacyItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'LegacyFallbackWorker' });

          assert.equal(shortHjmItems.length, 0);
          assert.equal(claudeItems.length, 2);
          assert.equal(hanxinItems.length, 1);
          assert.equal(p2pItems.length, 1);
          assert.equal(p2pItems[0].feishuMeta?.matchedRule, 'owner_p2p_direct');
          assert.equal(grpItems.length, 1);
          assert.equal(grpItems[0].feishuMeta?.matchedRule, 'owner_group_direct');
          assert.equal(legacyItems.length, 1);
          assert.equal(legacyItems[0].fromWorker, 'feishu:oc_zxl_legacy');
          assert.equal(legacyItems[0].feishuMeta?.matchedRule, 'feishu_direct_worker');
          assert.equal(tXiaohe.sentMessages.length, 2);

          //M 热重载 config/reloaded：把 zxl 加入 exclusive_bots 后免重启即时生效。
          const reloadedYaml = buildMultiAppConfigYaml({
            apps,
            relay: {
              exclusiveBots: [
                { bot: 'excl_bot', helper: 'ExclusiveWorker' },
                { bot: 'zxl', helper: 'ReloadedZxlWorker' },
              ],
            },
          });
          fs.writeFileSync(env.configPath, reloadedYaml, 'utf8');
          env.jimu.ctx.resources.reloadConfig();

          await tZxl.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_zxl',
              messageId: 'om_after_reload',
              chatId: 'oc_zxl_reloaded',
              chatType: 'p2p',
              senderOpenId: 'ou_external_guest',
              text: '热重载后立即走 ReloadedZxlWorker',
            }),
          );
          const reloadedItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'ReloadedZxlWorker' });
          assert.equal(reloadedItems.length, 1);
          assert.equal(reloadedItems[0].feishuMeta?.appId, 'cli_app_zxl');
          assert.equal(reloadedItems[0].feishuMeta?.matchedRule, 'exclusive_bots');
        } finally {
          await env.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 4：跨重启模拟（clearFeishuReplyContextCache）仍凭 feishu:<appId>:<chatId> 精准回发对应飞书机器人',
    async () => {
      const tmpDir = testTmp.createTestTempDir('stage6-feishu-multiapp-restart-');
      try {
        const env = await createMultiAppTestEnv({
          dataDir: tmpDir,
          apps: [
            { appId: 'cli_app_xiaohe', botId: 'xiaohe' },
            { appId: 'cli_app_zxl', botId: 'zxl' },
          ],
          relay: {
            nonOwnerPrefixRouting: true,
            helpers: [{ name: 'HanXin', title: '韩信', prefixes: ['hx ', '韩信 '] }],
          },
        });
        try {
          const transportXiaohe = env.transports.get('cli_app_xiaohe');
          const transportZxl = env.transports.get('cli_app_zxl');
          assert.notEqual(transportXiaohe, undefined);
          assert.notEqual(transportZxl, undefined);
          if (transportXiaohe === undefined || transportZxl === undefined) return;

          await transportXiaohe.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_xiaohe',
              messageId: 'om_restart_xh_1',
              chatId: 'oc_restart_xh',
              chatType: 'p2p',
              senderOpenId: 'ou_external_guest',
              text: 'hx 来自萧何应用的任务',
            }),
          );
          await transportZxl.emitInbound(
            buildMultiAppFeishuEvent({
              appId: 'cli_app_zxl',
              messageId: 'om_restart_zxl_1',
              chatId: 'oc_restart_zxl',
              chatType: 'group',
              senderOpenId: 'ou_external_guest',
              text: '韩信 来自周小灵应用的任务',
            }),
          );

          //M 模拟服务进程重启，清空内存 LRU 上下文缓存。
          env.jimu.ctx.relay.clearFeishuReplyContextCache();

          const hanxinItems = await fetchInboxViaHttp({ httpServer: env.httpServer, workerId: 'HanXin' });
          assert.equal(hanxinItems.length, 2);
          assert.equal(hanxinItems[0].fromWorker, 'feishu:cli_app_xiaohe:oc_restart_xh');
          assert.equal(hanxinItems[0].feishuMeta?.appId, 'cli_app_xiaohe');
          assert.equal(hanxinItems[0].feishuMeta?.chatId, 'oc_restart_xh');
          assert.equal(hanxinItems[1].fromWorker, 'feishu:cli_app_zxl:oc_restart_zxl');
          assert.equal(hanxinItems[1].feishuMeta?.appId, 'cli_app_zxl');
          assert.equal(hanxinItems[1].feishuMeta?.chatId, 'oc_restart_zxl');

          await postReplyViaHttp({
            httpServer: env.httpServer,
            id: hanxinItems[0].id,
            workerId: 'HanXin',
            text: '重启后准确回到萧何应用',
          });
          await postReplyViaHttp({
            httpServer: env.httpServer,
            id: hanxinItems[1].id,
            workerId: 'HanXin',
            text: '重启后准确回到周小灵应用',
          });

          assert.equal(transportXiaohe.sentMessages.length, 1);
          assert.equal(transportXiaohe.sentMessages[0].chatId, 'oc_restart_xh');
          assert.equal(transportXiaohe.sentMessages[0].replyToMessageId, undefined);
          assert.equal(transportXiaohe.sentMessages[0].text, '重启后准确回到萧何应用');

          assert.equal(transportZxl.sentMessages.length, 1);
          assert.equal(transportZxl.sentMessages[0].chatId, 'oc_restart_zxl');
          assert.equal(transportZxl.sentMessages[0].replyToMessageId, undefined);
          assert.equal(transportZxl.sentMessages[0].text, '重启后准确回到周小灵应用');
        } finally {
          await env.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
