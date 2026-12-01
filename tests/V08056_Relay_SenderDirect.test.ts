/**
 * JimuBots v0.8.056 Per-`open_id` 私聊直通（`relay.sender_p2p_direct`）+
 * 非老板内部助手前缀安全护盾（`non_owner_prefix_routing` 默认 `false`）+
 * 飞书最近入站发送者发现（`GET /api/feishu/status` -> `recentSenders`）端到端测试。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as broadcastMod from '../scripts/Broadcast_Workers.ts';
import * as mainMod from '../src/Main.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuReceiveMessageEvent,
  FeishuRecentSenderRecord,
  FeishuTransport,
  FeishuTransportDownloadResourceInput,
  FeishuTransportDownloadResourceResult,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 最小合法 1x1 PNG 像素缓冲区（供入站媒体落盘路径校验测试用）。 */
const TINY_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c'
    + '6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

/** 离线可控飞书传输桩：记录全部出站消息、支持模拟媒体下载并允许主动模拟入站推送。 */
class MockSenderDirectTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];                                     /** 已发送出站飞书消息清单 */
  readonly resources = new Map<string, FeishuTransportDownloadResourceResult>();              /** 模拟媒体资源下载表 */
  private startInput: FeishuTransportStartInput | undefined;                                  /** 启动回调上下文 */
  private seq = 0;                                                                            /** 递增测试消息序列号 */

  /**
   * 启动离线测试传输桩并立即上报长连接就绪。
   * @param input 飞书传输层启动参数。
   */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startInput = input;
    input.onStatusChange?.({ connected: true });
  }

  /**
   * 记录出站发送请求并返回递增测试消息 ID。
   * @param input 出站发送参数。
   * @returns 模拟的飞书发送回执。
   */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    this.seq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_sd_out_${String(this.seq)}` };
  }

  /**
   * 按 `messageId:fileKey` 返回预置的离线测试媒体字节流。
   * @param input 资源下载入参。
   * @returns 模拟下载结果。
   */
  async downloadResource(input: FeishuTransportDownloadResourceInput): Promise<FeishuTransportDownloadResourceResult> {
    const key = `${input.messageId}:${input.fileKey}`;
    const found = this.resources.get(key);
    if (found === undefined) {
      throw new Error(`未找到测试媒体资源：${key}`);
    }
    return found;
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
      throw new Error('MockSenderDirectTransport 尚未 start');
    }
    await this.startInput.onMessage(event);
  }
}

/** 构造测试专用 `config.yaml` 的 Relay 路由配置入参。 */
interface SenderDirectRelaySpec {
  readonly senderP2pDirect?: ReadonlyArray<{
    readonly bot: string;       /** 目标机器人 ID */
    readonly openId: string;    /** 发送者 open_id */
    readonly helper: string;    /** 目标 workerId */
  }>;                           /** 按发送者私聊直通规则（支持 snake_case / camelCase 输出） */
  readonly useCamelCase?: boolean;                                                       /** 是否以 camelCase 序列化 */
  readonly helpers?: ReadonlyArray<{
    readonly name: string;                     /** 助手 workerId */
    readonly prefixes: readonly string[];      /** 触发前缀列表 */
  }>;                                          /** 内部助手前缀列表 */
  readonly nonOwnerPrefixRouting?: boolean;                                              /** 是否允许非老板触发前缀 */
  readonly ownerP2pDirect?: ReadonlyArray<{ readonly bot: string; readonly helper: string }>; /** 老板私聊直通规则 */
}

/**
 * 构建隔离测试专用 `config.yaml` 文本（零硬编码敏感身份，全部使用合成占位标识）。
 * @param options 飞书白名单与 Relay 路由配置。
 * @returns YAML 配置字符串。
 */
function buildSenderDirectConfigYaml(options: {
  readonly allowedOpenIds?: readonly string[];    /** 可选白名单 open_id 列表 */
  readonly relay?: SenderDirectRelaySpec;         /** 可选 Relay 路由配置 */
}): string {
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_sd_admin_tok_056"',
    'storage:',
    '  dialect: sqlite',
    '  sqlite: "data.db"',
    'bots:',
    '  - id: bot_front',
    '    name: "前台助手"',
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
    '    app_id: "cli_test_app_front"',
    '    app_secret: "sec_test_front_secret_056"',
    '    bot_id: "bot_front"',
    '    owner_open_ids:',
    '      - "ou_test_owner"',
  ];

  if (options.allowedOpenIds !== undefined && options.allowedOpenIds.length > 0) {
    lines.push('    allowed_open_ids:');
    for (const openId of options.allowedOpenIds) {
      lines.push(`      - ${JSON.stringify(openId)}`);
    }
  }

  lines.push('relay:');
  lines.push('  worker_token: "worker_sd_tok_056"');
  lines.push('  feishu_placeholder: false');
  const relay = options.relay;
  if (relay !== undefined) {
    if (relay.senderP2pDirect !== undefined && relay.senderP2pDirect.length > 0) {
      let listKey = 'sender_p2p_direct';
      let openIdKey = 'open_id';
      if (relay.useCamelCase === true) {
        listKey = 'senderP2pDirect';
        openIdKey = 'openId';
      }
      lines.push(`  ${listKey}:`);
      for (const rule of relay.senderP2pDirect) {
        lines.push(`    - bot: ${JSON.stringify(rule.bot)}`);
        lines.push(`      ${openIdKey}: ${JSON.stringify(rule.openId)}`);
        lines.push(`      helper: ${JSON.stringify(rule.helper)}`);
      }
    }
    if (relay.helpers !== undefined && relay.helpers.length > 0) {
      lines.push('  helpers:');
      for (const helper of relay.helpers) {
        lines.push(`    - name: ${JSON.stringify(helper.name)}`);
        lines.push('      prefixes:');
        for (const prefix of helper.prefixes) {
          lines.push(`        - ${JSON.stringify(prefix)}`);
        }
      }
    }
    if (relay.nonOwnerPrefixRouting !== undefined) {
      let flagKey = 'non_owner_prefix_routing';
      if (relay.useCamelCase === true) {
        flagKey = 'nonOwnerPrefixRouting';
      }
      lines.push(`  ${flagKey}: ${String(relay.nonOwnerPrefixRouting)}`);
    }
    if (relay.ownerP2pDirect !== undefined && relay.ownerP2pDirect.length > 0) {
      lines.push('  owner_p2p_direct:');
      for (const rule of relay.ownerP2pDirect) {
        lines.push(`    - bot: ${JSON.stringify(rule.bot)}`);
        lines.push(`      helper: ${JSON.stringify(rule.helper)}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * 构造飞书入站文本事件。
 * @param params 消息 ID、聊天 ID、场景类型、发送者与文本内容。
 * @returns 飞书 `im.message.receive_v1` 事件对象。
 */
function buildFeishuTextEvent(params: {
  readonly messageId: string;              /** 飞书消息 ID */
  readonly chatId: string;                 /** 飞书聊天 ID */
  readonly chatType?: 'p2p' | 'group';     /** 聊天类型（默认 p2p） */
  readonly senderOpenId: string;           /** 发送者 open_id */
  readonly text: string;                   /** 文本正文 */
}): FeishuReceiveMessageEvent {
  return {
    app_id: 'cli_test_app_front',
    sender: {
      sender_type: 'user',
      sender_id: { open_id: params.senderOpenId },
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

/** 隔离测试运行时环境句柄。 */
interface SenderDirectTestEnv {
  readonly jimu: mainMod.JimuApp;                      /** JimuApp 实例 */
  readonly httpServer: serverMod.JimuHttpServer;       /** Fastify HTTP 服务 */
  readonly baseUrl: string;                            /** 本地回环服务基址 */
  readonly transport: MockSenderDirectTransport;       /** 注入的离线飞书传输桩 */
  readonly configPath: string;                         /** 临时 config.yaml 路径 */
  close(): Promise<void>;                              /** 关闭并释放资源 */
}

/**
 * 创建隔离的飞书 + Relay + HTTP 测试环境。
 * @param options 临时目录、白名单与 Relay 配置。
 * @returns 测试环境句柄。
 */
async function createSenderDirectEnv(options: {
  readonly dataDir: string;                       /** 临时数据目录 */
  readonly allowedOpenIds?: readonly string[];    /** 可选白名单 open_id */
  readonly relay?: SenderDirectRelaySpec;         /** 可选 Relay 路由配置 */
}): Promise<SenderDirectTestEnv> {
  const configPath = path.join(options.dataDir, 'config.yaml');
  fs.mkdirSync(options.dataDir, { recursive: true });
  fs.writeFileSync(
    configPath,
    buildSenderDirectConfigYaml({
      allowedOpenIds: options.allowedOpenIds,
      relay: options.relay,
    }),
    'utf8',
  );

  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    const transport = new MockSenderDirectTransport();
    await jimu.ctx.plugin(feishuPlugin);
    jimu.ctx.feishu.setTransport(transport, 'cli_test_app_front');
    await jimu.ctx.feishu.connect();

    const serveOptions = checks.resolveServeStartupOptions(
      { host: '127.0.0.1', port: 0 },
      jimu.ctx.resources.config,
    );
    httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    const bound = await httpServer.start();
    const baseUrl = `http://${bound.host}:${String(bound.port)}`;

    return {
      jimu,
      httpServer,
      baseUrl,
      transport,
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

/** HTTP 收件箱条目最小视图。 */
interface RelayInboxView {
  readonly id: number;            /** 消息主键 ID */
  readonly fromWorker: string;    /** 入站来源标识 */
  readonly toWorker: string;      /** 目标消费节点 ID */
  readonly text: string;          /** 消息正文 */
  readonly feishuMeta?: {
    readonly appId?: string;           /** 飞书应用 ID */
    readonly botId?: string;           /** 前台机器人 ID */
    readonly chatId: string;           /** 聊天 ID */
    readonly chatType?: string;        /** 聊天类型 */
    readonly isOwner?: boolean;        /** 是否老板 */
    readonly senderOpenId?: string;    /** 发送者 open_id */
    readonly matchedRule?: string;     /** 命中规则名 */
  };                              /** 飞书来源元数据 */
}

/**
 * 通过 HTTP 拉取指定 workerId 的 pending 收件箱。
 * @param httpServer Fastify HTTP 服务实例。
 * @param workerId 目标节点 ID。
 * @returns 待处理协同消息数组。
 */
async function fetchWorkerInbox(
  httpServer: serverMod.JimuHttpServer,
  workerId: string,
): Promise<readonly RelayInboxView[]> {
  const res = await httpServer.getFastify().inject({
    method: 'GET',
    url: `/api/relay/inbox?workerId=${encodeURIComponent(workerId)}&state=pending&limit=50`,
    headers: { authorization: 'Bearer worker_sd_tok_056' },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json<{ readonly ok: boolean; readonly items: readonly RelayInboxView[] }>();
  assert.equal(body.ok, true);
  return body.items;
}

/**
 * 通过 `POST /api/relay/reply` 回执协同消息。
 * @param params HTTP 服务、消息 ID、节点 ID 与回执正文。
 */
async function postWorkerReply(params: {
  readonly httpServer: serverMod.JimuHttpServer;    /** Fastify HTTP 服务实例 */
  readonly id: number;                              /** 协同消息 ID */
  readonly workerId: string;                        /** 回执节点 ID */
  readonly text: string;                            /** 回执正文 */
}): Promise<void> {
  const res = await params.httpServer.getFastify().inject({
    method: 'POST',
    url: '/api/relay/reply',
    headers: { authorization: 'Bearer worker_sd_tok_056' },
    payload: {
      id: params.id,
      workerId: params.workerId,
      text: params.text,
    },
  });
  assert.equal(res.statusCode, 200);
}

void test.describe('v0.8.056 sender_p2p_direct + 非老板前缀护盾 + 飞书最近发送者发现', () => {
  void test.it('用例 1：sender_p2p_direct 精准按 (bot, open_id) 路由私聊并原路回信，不误伤老板/群聊/未知访客', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-sender-direct-');
    try {
      const env = await createSenderDirectEnv({
        dataDir: tmpDir,
        relay: {
          senderP2pDirect: [
            { bot: 'bot_front', openId: 'ou_test_user_a', helper: 'Worker_A' },
            { bot: 'bot_front', openId: 'ou_test_user_b', helper: 'Worker_B' },
          ],
          ownerP2pDirect: [{ bot: 'bot_front', helper: 'Owner_Worker' }],
        },
      });
      try {
        //M 1a. User A 与 User B 私聊同一前台机器人（零前缀），分别精准进入 Worker_A 与 Worker_B。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_sd_user_a_1',
            chatId: 'oc_p2p_user_a',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_a',
            text: '你好，我是用户 A，携带测试令牌 Bearer secret_transcript_tok_a',
          }),
        );
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_sd_user_b_1',
            chatId: 'oc_p2p_user_b',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_b',
            text: '你好，我是用户 B',
          }),
        );

        //M 1b. 老板私聊同一机器人仍命中 owner_p2p_direct -> Owner_Worker。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_sd_owner_1',
            chatId: 'oc_p2p_owner',
            chatType: 'p2p',
            senderOpenId: 'ou_test_owner',
            text: '老板私聊巡检指令',
          }),
        );

        //M 1c. 未配置 sender_p2p_direct 的未知访客私聊回落到本地原生机器人（0 Relay 入队）。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_sd_guest_1',
            chatId: 'oc_p2p_guest_c',
            chatType: 'p2p',
            senderOpenId: 'ou_test_guest_c',
            text: '陌生访客问候',
          }),
        );

        //M 1d. 群聊场景绝不触发 sender_p2p_direct，User A 在群里发消息走本地机器人。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_sd_user_a_grp',
            chatId: 'oc_group_shared_1',
            chatType: 'group',
            senderOpenId: 'ou_test_user_a',
            text: '用户 A 在群里发言',
          }),
        );

        const workerAInbox = await fetchWorkerInbox(env.httpServer, 'Worker_A');
        const workerBInbox = await fetchWorkerInbox(env.httpServer, 'Worker_B');
        const ownerInbox = await fetchWorkerInbox(env.httpServer, 'Owner_Worker');

        assert.equal(workerAInbox.length, 1);
        assert.equal(workerAInbox[0].feishuMeta?.matchedRule, 'sender_p2p_direct');
        assert.equal(workerAInbox[0].feishuMeta?.senderOpenId, 'ou_test_user_a');
        assert.equal(workerAInbox[0].feishuMeta?.chatId, 'oc_p2p_user_a');
        assert.equal(workerAInbox[0].feishuMeta?.isOwner, false);

        assert.equal(workerBInbox.length, 1);
        assert.equal(workerBInbox[0].feishuMeta?.matchedRule, 'sender_p2p_direct');
        assert.equal(workerBInbox[0].feishuMeta?.senderOpenId, 'ou_test_user_b');
        assert.equal(workerBInbox[0].feishuMeta?.chatId, 'oc_p2p_user_b');

        assert.equal(ownerInbox.length, 1);
        assert.equal(ownerInbox[0].feishuMeta?.matchedRule, 'owner_p2p_direct');
        assert.equal(ownerInbox[0].feishuMeta?.isOwner, true);

        //M 本地原生机器人应只应答了未知访客私聊与 User A 群聊两条消息。
        assert.equal(env.transport.sentMessages.length, 2);
        assert.equal(env.transport.sentMessages[0].chatId, 'oc_p2p_guest_c');
        assert.equal(env.transport.sentMessages[1].chatId, 'oc_group_shared_1');

        //M 1e. Worker_A / Worker_B / Owner_Worker 经 POST /api/relay/reply 原路回发至各自用户的准确 chatId。
        await postWorkerReply({
          httpServer: env.httpServer,
          id: workerAInbox[0].id,
          workerId: 'Worker_A',
          text: '来自 Worker_A 的专属回复',
        });
        await postWorkerReply({
          httpServer: env.httpServer,
          id: workerBInbox[0].id,
          workerId: 'Worker_B',
          text: '来自 Worker_B 的专属回复',
        });
        await postWorkerReply({
          httpServer: env.httpServer,
          id: ownerInbox[0].id,
          workerId: 'Owner_Worker',
          text: '老板巡检回复：携带凭证 Bearer owner_secret_tok_999 均已脱敏',
        });

        assert.equal(env.transport.sentMessages.length, 5);
        assert.equal(env.transport.sentMessages[2].chatId, 'oc_p2p_user_a');
        assert.equal(env.transport.sentMessages[2].replyToMessageId, 'om_sd_user_a_1');
        assert.equal(env.transport.sentMessages[2].text, '来自 Worker_A 的专属回复');
        assert.equal(env.transport.sentMessages[3].chatId, 'oc_p2p_user_b');
        assert.equal(env.transport.sentMessages[3].replyToMessageId, 'om_sd_user_b_1');
        assert.equal(env.transport.sentMessages[3].text, '来自 Worker_B 的专属回复');
        assert.equal(env.transport.sentMessages[4].chatId, 'oc_p2p_owner');
        assert.equal(env.transport.sentMessages[4].replyToMessageId, 'om_sd_owner_1');

        //M 1f. 校验 per-person Markdown 日志（channels/feishu/chats/<person>/<YYYY-MM-DD>.md）：老板归 master、好友归各自目录、SEC-02 脱敏。
        const nowDate = new Date();
        const pad2 = (num: number): string => String(num).padStart(2, '0');
        const todayStr = `${String(nowDate.getFullYear())}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())}`;
        const legacyTranscriptsDir = path.join(tmpDir, 'channels', 'feishu', 'transcripts');
        assert.equal(fs.existsSync(legacyTranscriptsDir), false);

        const chatMasterPath = path.join(tmpDir, 'channels', 'feishu', 'chats', 'master', `${todayStr}.md`);
        const chatAPath = path.join(tmpDir, 'channels', 'feishu', 'chats', 'Worker_A', `${todayStr}.md`);
        const chatBPath = path.join(tmpDir, 'channels', 'feishu', 'chats', 'Worker_B', `${todayStr}.md`);
        assert.equal(fs.existsSync(chatMasterPath), true);
        assert.equal(fs.existsSync(chatAPath), true);
        assert.equal(fs.existsSync(chatBPath), true);

        const mdMaster = fs.readFileSync(chatMasterPath, 'utf8');
        assert.equal(mdMaster.includes(`老板（\`ou_test_owner\` · msg #${String(ownerInbox[0].id)}）`), true);
        assert.equal(mdMaster.includes('老板私聊巡检指令'), true);
        assert.equal(mdMaster.includes(`Owner_Worker（回复 #${String(ownerInbox[0].id)}）`), true);
        assert.equal(mdMaster.includes('owner_secret_tok_999'), false);
        assert.equal(mdMaster.includes('Bearer ***'), true);

        const mdA = fs.readFileSync(chatAPath, 'utf8');
        assert.equal(mdA.includes(`用户（\`ou_test_user_a\` · msg #${String(workerAInbox[0].id)}）`), true);
        assert.equal(mdA.includes('你好，我是用户 A'), true);
        assert.equal(mdA.includes('secret_transcript_tok_a'), false);
        assert.equal(mdA.includes('Bearer ***'), true);
        assert.equal(mdA.includes(`Worker_A（回复 #${String(workerAInbox[0].id)}）`), true);
        assert.equal(mdA.includes('来自 Worker_A 的专属回复'), true);
        assert.equal(mdA.includes('---'), true);

        const mdB = fs.readFileSync(chatBPath, 'utf8');
        assert.equal(mdB.includes(`用户（\`ou_test_user_b\` · msg #${String(workerBInbox[0].id)}）`), true);
        assert.equal(mdB.includes('你好，我是用户 B'), true);
        assert.equal(mdB.includes(`Worker_B（回复 #${String(workerBInbox[0].id)}）`), true);
        assert.equal(mdB.includes('来自 Worker_B 的专属回复'), true);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 2：默认拦截非老板触发内部 helpers.prefixes，老板正常触发，显式开启开关可恢复兼容', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-prefix-shield-');
    try {
      const env = await createSenderDirectEnv({
        dataDir: tmpDir,
        relay: {
          senderP2pDirect: [{ bot: 'bot_front', openId: 'ou_test_user_a', helper: 'Worker_A' }],
          helpers: [
            { name: 'Internal_Alpha', prefixes: ['aa ', '阿尔法'] },
            { name: 'Internal_Beta', prefixes: ['bb '] },
          ],
        },
      });
      try {
        //M 2a. 默认 non_owner_prefix_routing=false：非老板发送内部前缀在私聊和群聊均不得路由到内部助手。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_shield_guest_p2p',
            chatId: 'oc_shield_guest_p2p',
            chatType: 'p2p',
            senderOpenId: 'ou_test_guest_c',
            text: 'aa 试图触发内部助手',
          }),
        );
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_shield_guest_grp',
            chatId: 'oc_shield_grp',
            chatType: 'group',
            senderOpenId: 'ou_test_guest_c',
            text: 'bb 群里试图触发内部助手',
          }),
        );

        //M 2b. 命中 sender_p2p_direct 的非老板即便输入内部前缀，也优先锁定其专属 Worker_A。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_shield_user_a_prefix',
            chatId: 'oc_shield_user_a',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_a',
            text: 'aa 即便带前缀也只去专属节点',
          }),
        );

        //M 2c. 老板仍可正常触发 helpers.prefixes 路由到 Internal_Alpha / Internal_Beta。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_shield_owner_aa',
            chatId: 'oc_shield_owner',
            chatType: 'p2p',
            senderOpenId: 'ou_test_owner',
            text: 'aa 老板内部指令',
          }),
        );
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_shield_owner_bb',
            chatId: 'oc_shield_grp',
            chatType: 'group',
            senderOpenId: 'ou_test_owner',
            text: 'bb 老板群内指令',
          }),
        );

        const alphaBefore = await fetchWorkerInbox(env.httpServer, 'Internal_Alpha');
        const betaBefore = await fetchWorkerInbox(env.httpServer, 'Internal_Beta');
        const workerABefore = await fetchWorkerInbox(env.httpServer, 'Worker_A');

        assert.equal(alphaBefore.length, 1);
        assert.equal(alphaBefore[0].feishuMeta?.isOwner, true);
        assert.equal(alphaBefore[0].feishuMeta?.matchedRule, 'helpers.prefixes');
        assert.equal(betaBefore.length, 1);
        assert.equal(betaBefore[0].feishuMeta?.isOwner, true);
        assert.equal(workerABefore.length, 1);
        assert.equal(workerABefore[0].feishuMeta?.matchedRule, 'sender_p2p_direct');
        //M 非老板两条被护盾挡下的前缀消息由本地原生机器人兜底处理。
        assert.equal(env.transport.sentMessages.length, 2);

        //M 2d. 显式开启 non_owner_prefix_routing: true 并热重载后，非老板可按兼容模式触发前缀。
        fs.writeFileSync(
          env.configPath,
          buildSenderDirectConfigYaml({
            relay: {
              nonOwnerPrefixRouting: true,
              helpers: [{ name: 'Internal_Alpha', prefixes: ['aa '] }],
            },
          }),
          'utf8',
        );
        env.jimu.ctx.resources.reloadConfig();

        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_shield_guest_optin',
            chatId: 'oc_shield_guest_p2p',
            chatType: 'p2p',
            senderOpenId: 'ou_test_guest_c',
            text: 'aa 显式放开后的外部前缀测试',
          }),
        );

        const alphaAfter = await fetchWorkerInbox(env.httpServer, 'Internal_Alpha');
        assert.equal(alphaAfter.length, 2);
        assert.equal(alphaAfter[1].feishuMeta?.isOwner, false);
        assert.equal(alphaAfter[1].feishuMeta?.matchedRule, 'helpers.prefixes');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 3：config/reloaded 免重启热更新 sender_p2p_direct（同时验证 snake_case 与 camelCase）', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-hotreload-');
    try {
      const env = await createSenderDirectEnv({
        dataDir: tmpDir,
        relay: {},
      });
      try {
        //M 初始无规则：User D 走本地原生回复。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_hr_1',
            chatId: 'oc_hr_user_d',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_d',
            text: '热重载前问候',
          }),
        );
        assert.equal(env.transport.sentMessages.length, 1);

        //M 第 1 次热重载（snake_case sender_p2p_direct + open_id）：新增 User D -> Worker_D1。
        fs.writeFileSync(
          env.configPath,
          buildSenderDirectConfigYaml({
            relay: {
              senderP2pDirect: [{ bot: 'bot_front', openId: 'ou_test_user_d', helper: 'Worker_D1' }],
            },
          }),
          'utf8',
        );
        env.jimu.ctx.resources.reloadConfig();

        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_hr_2',
            chatId: 'oc_hr_user_d',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_d',
            text: '第 1 次热重载后消息',
          }),
        );
        const d1Inbox = await fetchWorkerInbox(env.httpServer, 'Worker_D1');
        assert.equal(d1Inbox.length, 1);
        assert.equal(d1Inbox[0].feishuMeta?.matchedRule, 'sender_p2p_direct');

        //M 第 2 次热重载（camelCase senderP2pDirect + openId）：切换 User D -> Worker_D2。
        fs.writeFileSync(
          env.configPath,
          buildSenderDirectConfigYaml({
            relay: {
              useCamelCase: true,
              senderP2pDirect: [{ bot: 'bot_front', openId: 'ou_test_user_d', helper: 'Worker_D2' }],
            },
          }),
          'utf8',
        );
        env.jimu.ctx.resources.reloadConfig();

        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_hr_3',
            chatId: 'oc_hr_user_d',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_d',
            text: '第 2 次热重载后消息',
          }),
        );
        const d2Inbox = await fetchWorkerInbox(env.httpServer, 'Worker_D2');
        assert.equal(d2Inbox.length, 1);
        assert.equal(d2Inbox[0].feishuMeta?.matchedRule, 'sender_p2p_direct');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 4：GET /api/feishu/status 返回有界且经 SEC-02 脱敏的 recentSenders（上限 100 条）', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-recent-senders-');
    try {
      const env = await createSenderDirectEnv({
        dataDir: tmpDir,
        allowedOpenIds: ['ou_test_owner', 'ou_test_user_a'],
      });
      try {
        //M 4a. 包含敏感密钥与超长正文的入站消息，验证预览脱敏与 40 字符截断。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_rs_secret',
            chatId: 'oc_rs_owner',
            chatType: 'p2p',
            senderOpenId: 'ou_test_owner',
            text:
              '凭证 Bearer tok_never_leak_999 与 sk-secretkey1234567890 '
              + '还有 api_key=my_secret_val 和 sec_test_front_secret_056 超长尾巴内容',
          }),
        );

        //M 4b. 即便新朋友尚未加入 allowed_open_ids，首次打招呼仍写入 recentSenders 便于管理员快速发现 open_id。
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_rs_new_friend',
            chatId: 'oc_rs_new_friend',
            chatType: 'p2p',
            senderOpenId: 'ou_test_new_friend',
            text: '你好，刚加好友来报个到',
          }),
        );

        const statusRes = await env.httpServer.getFastify().inject({
          method: 'GET',
          url: '/api/feishu/status',
          remoteAddress: '198.51.100.56',
          headers: { authorization: 'Bearer boss_sd_admin_tok_056' },
        });
        assert.equal(statusRes.statusCode, 200);
        const statusBody = statusRes.json<{
          readonly ok: boolean;
          readonly recentSenders?: readonly FeishuRecentSenderRecord[];
        }>();
        assert.equal(statusBody.ok, true);
        assert.notEqual(statusBody.recentSenders, undefined);

        const list = statusBody.recentSenders ?? [];
        assert.equal(list.length, 2);

        //M 最新入站排首位（ou_test_new_friend），次位为 ou_test_owner。
        assert.equal(list[0].appId, 'cli_test_app_front');
        assert.equal(list[0].botId, 'bot_front');
        assert.equal(list[0].senderOpenId, 'ou_test_new_friend');
        assert.equal(list[0].chatId, 'oc_rs_new_friend');
        assert.equal(list[0].chatType, 'p2p');
        assert.equal(list[0].isOwner, false);
        assert.equal(list[0].previewText, '你好，刚加好友来报个到');
        assert.equal(typeof list[0].lastSeenAt, 'number');

        assert.equal(list[1].senderOpenId, 'ou_test_owner');
        assert.equal(list[1].isOwner, true);
        assert.equal(Array.from(list[1].previewText).length <= 40, true);
        assert.equal(list[1].previewText.includes('tok_never_leak_999'), false);
        assert.equal(list[1].previewText.includes('sk-secretkey1234567890'), false);
        assert.equal(list[1].previewText.includes('my_secret_val'), false);
        assert.equal(list[1].previewText.includes('sec_test_front_secret_056'), false);
        assert.equal(statusRes.body.includes('sec_test_front_secret_056'), false);

        //M 4c. 灌入 115 个不同发送者，核验内存上限严格有界 <= 100，淘汰最早条目并保留最新条目。
        for (let idx = 1; idx <= 115; idx += 1) {
          await env.transport.emitInbound(
            buildFeishuTextEvent({
              messageId: `om_rs_bulk_${String(idx)}`,
              chatId: `oc_rs_bulk_${String(idx)}`,
              chatType: 'p2p',
              senderOpenId: `ou_test_bulk_${String(idx)}`,
              text: `第 ${String(idx)} 条打招呼`,
            }),
          );
        }

        const boundedRes = await env.httpServer.getFastify().inject({
          method: 'GET',
          url: '/api/feishu/status',
          remoteAddress: '198.51.100.56',
          headers: { authorization: 'Bearer boss_sd_admin_tok_056' },
        });
        assert.equal(boundedRes.statusCode, 200);
        const boundedBody = boundedRes.json<{
          readonly recentSenders?: readonly FeishuRecentSenderRecord[];
        }>();
        const boundedList = boundedBody.recentSenders ?? [];
        assert.equal(boundedList.length, 100);
        assert.equal(boundedList[0].senderOpenId, 'ou_test_bulk_115');
        assert.equal(boundedList[99].senderOpenId, 'ou_test_bulk_16');
        assert.equal(
          boundedList.some((entry) => entry.senderOpenId === 'ou_test_bulk_1'),
          false,
        );
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 5：POST /api/relay/reply 支持 followUp=true 异步续发同用户飞书与日志，严拒跨节点越权跟进', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-followup-');
    try {
      const env = await createSenderDirectEnv({
        dataDir: tmpDir,
        relay: {
          senderP2pDirect: [
            { bot: 'bot_front', openId: 'ou_test_user_a', helper: 'Worker_A' },
            { bot: 'bot_front', openId: 'ou_test_user_b', helper: 'Worker_B' },
          ],
        },
      });
      try {
        await env.transport.emitInbound(
          buildFeishuTextEvent({
            messageId: 'om_fu_user_a_1',
            chatId: 'oc_fu_user_a',
            chatType: 'p2p',
            senderOpenId: 'ou_test_user_a',
            text: '帮我异步调研一下并分两次回复',
          }),
        );

        const workerAInbox = await fetchWorkerInbox(env.httpServer, 'Worker_A');
        assert.equal(workerAInbox.length, 1);
        const msgId = workerAInbox[0].id;

        //M 5a. 首次正常回执（state 转为 replied）。
        await postWorkerReply({
          httpServer: env.httpServer,
          id: msgId,
          workerId: 'Worker_A',
          text: '收到，已启动后台调研，稍后同步结果。',
        });
        assert.equal(env.transport.sentMessages.length, 1);
        assert.equal(env.transport.sentMessages[0].chatId, 'oc_fu_user_a');

        //M 5b. 不带 followUp 再次回执仍按既有幂等语义返回 409。
        const dupRes = await env.httpServer.getFastify().inject({
          method: 'POST',
          url: '/api/relay/reply',
          headers: { authorization: 'Bearer worker_sd_tok_056' },
          payload: {
            id: msgId,
            workerId: 'Worker_A',
            text: '未标记 followUp 的重复提交',
          },
        });
        assert.equal(dupRes.statusCode, 409);

        //M 5c. 另一节点 Worker_B 试图借 followUp=true 向 User A 的消息跨界发信，必须严格 403 拒绝。
        const hijackRes = await env.httpServer.getFastify().inject({
          method: 'POST',
          url: '/api/relay/reply',
          headers: { authorization: 'Bearer worker_sd_tok_056' },
          payload: {
            id: msgId,
            workerId: 'Worker_B',
            text: '试图越权给用户 A 推消息',
            followUp: true,
          },
        });
        assert.equal(hijackRes.statusCode, 403);
        assert.equal(env.transport.sentMessages.length, 1);

        //M 5d. 原归属节点 Worker_A 使用 followUp=true 成功向同一用户飞书聊天续发第二条异步消息。
        const followUpRes = await env.httpServer.getFastify().inject({
          method: 'POST',
          url: '/api/relay/reply',
          headers: { authorization: 'Bearer worker_sd_tok_056' },
          payload: {
            id: msgId,
            workerId: 'Worker_A',
            text: '调研完成：这是第二条异步跟进结果。',
            followUp: true,
          },
        });
        assert.equal(followUpRes.statusCode, 200);
        assert.equal(env.transport.sentMessages.length, 2);
        assert.equal(env.transport.sentMessages[1].chatId, 'oc_fu_user_a');
        assert.equal(env.transport.sentMessages[1].text, '调研完成：这是第二条异步跟进结果。');

        //M 5e. 验证 per-person Markdown 日志同时记录了入站、首次回复与异步跟进三条内容（归档至 chats/Worker_A/）。
        const nowDate = new Date();
        const pad2 = (num: number): string => String(num).padStart(2, '0');
        const todayStr = `${String(nowDate.getFullYear())}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())}`;
        const chatPath = path.join(tmpDir, 'channels', 'feishu', 'chats', 'Worker_A', `${todayStr}.md`);
        assert.equal(fs.existsSync(chatPath), true);
        const mdText = fs.readFileSync(chatPath, 'utf8');
        assert.equal(mdText.includes('帮我异步调研一下并分两次回复'), true);
        assert.equal(mdText.includes('收到，已启动后台调研，稍后同步结果。'), true);
        assert.equal(mdText.includes(`Worker_A（跟进 #${String(msgId)}）`), true);
        assert.equal(mdText.includes('调研完成：这是第二条异步跟进结果。'), true);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 6：飞书入站附件按成员分目录落盘 channels/feishu/chats/<person>/files/YYYY-MM-DD/ 并严守 SEC-03', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-person-files-');
    try {
      const env = await createSenderDirectEnv({
        dataDir: tmpDir,
        relay: {
          senderP2pDirect: [{ bot: 'bot_front', openId: 'ou_test_user_a', helper: 'Worker_A' }],
          ownerP2pDirect: [{ bot: 'bot_front', helper: 'Owner_Worker' }],
        },
      });
      try {
        const nowDate = new Date();
        const pad2 = (num: number): string => String(num).padStart(2, '0');
        const todayStr = `${String(nowDate.getFullYear())}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())}`;

        //M 6a. 老板发送图片附件 -> 落盘至 channels/feishu/chats/master/files/YYYY-MM-DD/。
        env.transport.resources.set('om_att_owner:img_owner_1', {
          buffer: TINY_PNG_BUFFER,
          contentType: 'image/png',
          fileName: 'owner_shot.png',
        });
        await env.transport.emitInbound({
          app_id: 'cli_test_app_front',
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_test_owner' } },
          message: {
            message_id: 'om_att_owner',
            chat_id: 'oc_att_owner',
            chat_type: 'p2p',
            message_type: 'image',
            content: JSON.stringify({ image_key: 'img_owner_1' }),
          },
        });
        const ownerInbox = await fetchWorkerInbox(env.httpServer, 'Owner_Worker');
        assert.equal(ownerInbox.length, 1);
        const ownerRelPrefix = `channels/feishu/chats/master/files/${todayStr}/`;
        assert.equal(ownerInbox[0].text.replace(/\\/gu, '/').includes(ownerRelPrefix), true);
        const ownerFilesDir = path.join(tmpDir, 'channels', 'feishu', 'chats', 'master', 'files', todayStr);
        assert.equal(fs.existsSync(ownerFilesDir), true);
        assert.equal(fs.readdirSync(ownerFilesDir).length, 1);

        //M 6b. 老板同步验证 followUp=true 异步跟进也落盘至 channels/feishu/chats/master/YYYY-MM-DD.md。
        await postWorkerReply({
          httpServer: env.httpServer,
          id: ownerInbox[0].id,
          workerId: 'Owner_Worker',
          text: '已收到老板截图，先分析中。',
        });
        const ownerFollowUpRes = await env.httpServer.getFastify().inject({
          method: 'POST',
          url: '/api/relay/reply',
          headers: { authorization: 'Bearer worker_sd_tok_056' },
          payload: {
            id: ownerInbox[0].id,
            workerId: 'Owner_Worker',
            text: '截图分析完毕：全部正常。',
            followUp: true,
          },
        });
        assert.equal(ownerFollowUpRes.statusCode, 200);
        const masterMd = fs.readFileSync(
          path.join(tmpDir, 'channels', 'feishu', 'chats', 'master', `${todayStr}.md`),
          'utf8',
        );
        assert.equal(masterMd.includes(`Owner_Worker（回复 #${String(ownerInbox[0].id)}）`), true);
        assert.equal(masterMd.includes(`Owner_Worker（跟进 #${String(ownerInbox[0].id)}）`), true);
        assert.equal(masterMd.includes('截图分析完毕：全部正常。'), true);

        //M 6c. sender_p2p_direct 好友发送图片 -> 落盘至 channels/feishu/chats/Worker_A/files/YYYY-MM-DD/。
        env.transport.resources.set('om_att_friend:img_friend_1', {
          buffer: TINY_PNG_BUFFER,
          contentType: 'image/png',
          fileName: 'friend_shot.png',
        });
        await env.transport.emitInbound({
          app_id: 'cli_test_app_front',
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_test_user_a' } },
          message: {
            message_id: 'om_att_friend',
            chat_id: 'oc_att_friend',
            chat_type: 'p2p',
            message_type: 'image',
            content: JSON.stringify({ image_key: 'img_friend_1' }),
          },
        });
        const friendInbox = await fetchWorkerInbox(env.httpServer, 'Worker_A');
        assert.equal(friendInbox.length, 1);
        const friendRelPrefix = `channels/feishu/chats/Worker_A/files/${todayStr}/`;
        assert.equal(friendInbox[0].text.replace(/\\/gu, '/').includes(friendRelPrefix), true);
        const friendFilesDir = path.join(tmpDir, 'channels', 'feishu', 'chats', 'Worker_A', 'files', todayStr);
        assert.equal(fs.existsSync(friendFilesDir), true);
        assert.equal(fs.readdirSync(friendFilesDir).length, 1);

        //M 6d. 未配置 sender_p2p_direct 的访客发送附件 -> 落盘至 channels/feishu/chats/guest_<safeId>/files/YYYY-MM-DD/。
        env.transport.resources.set('om_att_guest:img_guest_1', {
          buffer: TINY_PNG_BUFFER,
          contentType: 'image/png',
          fileName: 'guest_shot.png',
        });
        await env.transport.emitInbound({
          app_id: 'cli_test_app_front',
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_test_guest_c' } },
          message: {
            message_id: 'om_att_guest',
            chat_id: 'oc_att_guest',
            chat_type: 'p2p',
            message_type: 'image',
            content: JSON.stringify({ image_key: 'img_guest_1' }),
          },
        });
        const guestFilesDir = path.join(
          tmpDir,
          'channels',
          'feishu',
          'chats',
          'guest_ou_test_guest_c',
          'files',
          todayStr,
        );
        assert.equal(fs.existsSync(guestFilesDir), true);
        assert.equal(fs.readdirSync(guestFilesDir).length, 1);

        //M 6e. 恶意路径穿越 open_id 必须经 SEC-03 严格净化，落盘至安全目录且零 `..` 越界。
        env.transport.resources.set('om_att_evil:img_evil_1', {
          buffer: TINY_PNG_BUFFER,
          contentType: 'image/png',
          fileName: '../../evil.png',
        });
        await env.transport.emitInbound({
          app_id: 'cli_test_app_front',
          sender: { sender_type: 'user', sender_id: { open_id: '../../evil/guest' } },
          message: {
            message_id: 'om_att_evil',
            chat_id: 'oc_att_evil',
            chat_type: 'p2p',
            message_type: 'image',
            content: JSON.stringify({ image_key: 'img_evil_1' }),
          },
        });
        const evilSanitizedDir = path.join(
          tmpDir,
          'channels',
          'feishu',
          'chats',
          'guest_evil_guest',
          'files',
          todayStr,
        );
        assert.equal(fs.existsSync(evilSanitizedDir), true);
        assert.equal(fs.readdirSync(evilSanitizedDir).length, 1);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 7：Broadcast_Workers.ts 按需向指定节点广播 [SYSTEM_NOTICE] 内部通知并拦截自发自收', async () => {
    const tmpDir = testTmp.createTestTempDir('v08056-broadcast-');
    try {
      const env = await createSenderDirectEnv({ dataDir: tmpDir });
      try {
        const parsed = broadcastMod.parseBroadcastCliArgs({
          args: [
            '--workers',
            'Worker_A, Worker_B, Worker_A',
            '--message',
            '新策略已上线，请查看文档',
            '--from',
            'PrimaryHub',
            '--url',
            env.baseUrl,
            '--token',
            'worker_sd_tok_056',
          ],
          env: {},
        });
        assert.deepEqual(parsed.workers, ['Worker_A', 'Worker_B']);
        assert.equal(parsed.message, '[SYSTEM_NOTICE] 新策略已上线，请查看文档');
        assert.equal(parsed.fromWorker, 'PrimaryHub');

        assert.throws(() => {
          broadcastMod.parseBroadcastCliArgs({
            args: ['--workers', 'PrimaryHub,Worker_A', '--message', '禁止发给自己'],
            env: {},
          });
        }, /不能包含发送方自身节点/u);

        const deliveries = await broadcastMod.broadcastSystemNotice({ options: parsed });
        assert.equal(deliveries.length, 2);
        assert.equal(deliveries[0].ok, true);
        assert.equal(deliveries[1].ok, true);

        const inboxA = await fetchWorkerInbox(env.httpServer, 'Worker_A');
        const inboxB = await fetchWorkerInbox(env.httpServer, 'Worker_B');
        assert.equal(inboxA.length, 1);
        assert.equal(inboxA[0].fromWorker, 'PrimaryHub');
        assert.equal(inboxA[0].text, '[SYSTEM_NOTICE] 新策略已上线，请查看文档');
        assert.equal(inboxB.length, 1);
        assert.equal(inboxB[0].fromWorker, 'PrimaryHub');
        assert.equal(inboxB[0].text, '[SYSTEM_NOTICE] 新策略已上线，请查看文档');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
