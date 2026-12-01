/**
 * JimuBots v0.8.029 P0 全量对标超越集成测试（飞书富媒体/交互 + Relay 会话镜像 + 工作区自动绑定 + @@ 外部路由）：
 * 1. 飞书 `Typing` 敲键盘表情回应（加表情 + 终态/异常/Relay 撤回 + 失败静默降级）与 Relay 占位消息 `recallMessage` 撤回；
 * 2. 飞书单图 `image`、`post` 内嵌 `img`、`file`、`audio`、`media`、`merge_forward` 与 `parent_id` 引用回复全类型解析、
 *    落盘 `channels/feishu/inbox/YYYY-MM-DD/`（含 32MB 上限与 SEC-03 安全文件名）及 `[图片] @<路径>` 透传；
 * 3. 飞书出站裸 Markdown 纯文本清洗（`**` / `###` / 反引号 / `\\`）与多 `@_user_N`/`@机器人` 完整剥离（无空格命中前缀）；
 * 4. 飞书 Relay 对话全量双向镜像写入 `bot_sessions` / `bot_messages`（`channel: 'feishu'`，Web 接口实时可见）；
 * 5. `create_workspace` / `use_workspace` 自动绑定当前会话及 `bot_sessions.workspace`（同轮与跨轮相对路径零 SEC-03 拦截）；
 * 6. 飞书 `/relay on|off|auto` 运行时直通切换 + Web `POST /api/message` & `/api/message/async` SSE `@@agr`/`@@萧何`/`@@韩信`/`@@周小灵`
 *    直路由与 `relay_send` 工具。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import type { ChatRequest, Session, SessionMessage } from '../src/Sessions.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportAddReactionInput,
  FeishuTransportAddReactionResult,
  FeishuTransportDeleteReactionInput,
  FeishuTransportDownloadResourceInput,
  FeishuTransportDownloadResourceResult,
  FeishuTransportGetMessageInput,
  FeishuTransportGetMessageResult,
  FeishuTransportRecallMessageInput,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 构造合法 PNG 最小头字节用于多模态图片测试。 */
const SAMPLE_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
);

/** 扩展可注入行为的全功能离线飞书传输测试桩。 */
class ParityFeishuTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];
  readonly addedReactions: FeishuTransportAddReactionInput[] = [];
  readonly deletedReactions: FeishuTransportDeleteReactionInput[] = [];
  readonly recalledMessages: FeishuTransportRecallMessageInput[] = [];
  readonly resources = new Map<string, FeishuTransportDownloadResourceResult>();
  readonly storedMessages = new Map<string, FeishuTransportGetMessageResult>();
  failAddReaction = false;
  failDeleteReaction = false;
  failNextSend = false;
  private startInput: FeishuTransportStartInput | undefined;
  private msgSeq = 0;
  private reactSeq = 0;

  /** 启动传输测试桩并立即上报连接就绪。 */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startInput = input;
    input.onStatusChange?.({ connected: true });
  }

  /** 记录出站发送请求并返回递增消息 ID。 */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('模拟飞书发送故障');
    }
    this.msgSeq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_out_${String(this.msgSeq)}` };
  }

  /** 模拟添加消息表情回应（可配置故障降级测试）。 */
  async addReaction(input: FeishuTransportAddReactionInput): Promise<FeishuTransportAddReactionResult> {
    if (this.failAddReaction) {
      throw new Error('模拟 addReaction 接口超限');
    }
    this.reactSeq += 1;
    this.addedReactions.push(input);
    return { reactionId: `react_${String(this.reactSeq)}` };
  }

  /** 模拟撤回消息表情回应。 */
  async deleteReaction(input: FeishuTransportDeleteReactionInput): Promise<void> {
    if (this.failDeleteReaction) {
      throw new Error('模拟 deleteReaction 网络抖动');
    }
    this.deletedReactions.push(input);
  }

  /** 模拟撤回机器人发送的占位或错误消息。 */
  async recallMessage(input: FeishuTransportRecallMessageInput): Promise<void> {
    this.recalledMessages.push(input);
  }

  /** 模拟下载图片或文件媒体资源。 */
  async downloadResource(input: FeishuTransportDownloadResourceInput): Promise<FeishuTransportDownloadResourceResult> {
    const key = `${input.messageId}:${input.fileKey}`;
    const byMsg = this.resources.get(key);
    if (byMsg !== undefined) return byMsg;

    const byFileKey = this.resources.get(input.fileKey);
    if (byFileKey !== undefined) return byFileKey;

    throw new Error(`资源不存在: ${key}`);
  }

  /** 模拟根据 messageId 拉取父引用消息或合并转发子消息。 */
  async getMessage(input: FeishuTransportGetMessageInput): Promise<FeishuTransportGetMessageResult | undefined> {
    return this.storedMessages.get(input.messageId);
  }

  /** 停止传输桩。 */
  stop(): void {
    this.startInput = undefined;
  }

  /** 推送模拟飞书入站事件。 */
  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.startInput === undefined) {
      throw new Error('ParityFeishuTransport 尚未启动');
    }
    await this.startInput.onMessage(event);
  }
}

/** 生成本次 Parity 综合测试专用配置 YAML。 */
function buildParityConfigYaml(options: {
  readonly botId?: string;
  readonly botName?: string;
  readonly botOpenId?: string;
  readonly feishuPlaceholder?: boolean | string;
  readonly ownerP2pHelper?: string;
} = {}): string {
  const botId = options.botId ?? 'zxl';
  const botName = options.botName ?? '小灵';
  const botOpenId = options.botOpenId ?? 'ou_bot_self';
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_parity_tok_029"',
    'storage:',
    '  dialect: sqlite',
    '  sqlite: "data.db"',
    'bots:',
    `  - id: ${botId}`,
    `    name: "${botName}"`,
    '    model: "mock/echo"',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - collab',
    '  - web-api',
    'channels:',
    '  feishu:',
    '    enabled: true',
    '    app_id: "cli_parity_app"',
    '    app_secret: "sec_parity_secret"',
    `    bot_id: "${botId}"`,
    `    bot_open_id: "${botOpenId}"`,
    '    allowed_open_ids:',
    '      - "ou_owner_boss"',
    '      - "ou_external_guest"',
    '    owner_open_ids:',
    '      - "ou_owner_boss"',
    'relay:',
    '  worker_token: "worker_parity_tok_029"',
  ];
  if (options.feishuPlaceholder !== undefined) {
    lines.push(`  feishu_placeholder: ${JSON.stringify(options.feishuPlaceholder)}`);
  }
  lines.push(
    '  non_owner_prefix_routing: true',
    '  helpers:',
    '    - name: "Claude"',
    '      title: "周小灵"',
    '      prefixes:',
    '        - "cc "',
    '        - "周小灵"',
    '    - name: "HanXin-130"',
    '      title: "韩信"',
    '      prefixes:',
    '        - "hx "',
    '        - "韩信 "',
    '    - name: "XiaoHe"',
    '      title: "萧何"',
    '      prefixes:',
    '        - "xh "',
    '        - "萧何 "',
    '    - name: "AGR-Worker"',
    '      title: "agr"',
    '      prefixes:',
    '        - "agr "',
  );
  if (options.ownerP2pHelper !== undefined) {
    lines.push('  owner_p2p_direct:');
    lines.push(`    - bot: "${botId}"`);
    lines.push(`      helper: "${options.ownerP2pHelper}"`);
  }
  return lines.join('\n');
}

/** 构造完整测试运行时句柄（含 Feishu Mock、Relay、Bots、WebApi 与 HTTP 服务）。 */
async function setupParityEnv(options: {
  readonly dataDir: string;
  readonly feishuPlaceholder?: boolean | string;
  readonly ownerP2pHelper?: string;
} = { dataDir: '' }) {
  fs.mkdirSync(options.dataDir, { recursive: true });
  const yamlText = buildParityConfigYaml({
    feishuPlaceholder: options.feishuPlaceholder,
    ownerP2pHelper: options.ownerP2pHelper,
  });
  fs.writeFileSync(path.join(options.dataDir, 'config.yaml'), yamlText, 'utf8');

  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    startHttp: true,
  });
  try {
    const transport = new ParityFeishuTransport();
    await jimu.ctx.plugin(feishuPlugin);
    jimu.ctx.feishu.setTransport(transport, 'cli_parity_app');
    await jimu.ctx.feishu.connect();

    const srv = jimu.server;
    if (srv === undefined) {
      throw new Error('HTTP server did not start');
    }
    const baseUrl = `http://${srv.getHost()}:${String(srv.getPort())}`;

    return {
      jimu,
      transport,
      baseUrl,
      bossHeaders: {
        authorization: 'Bearer boss_parity_tok_029',
        'content-type': 'application/json',
      },
      workerHeaders: {
        authorization: 'Bearer worker_parity_tok_029',
        'content-type': 'application/json',
      },
      async close(): Promise<void> {
        await jimu.close();
      },
    };
  } catch (setupErr: unknown) {
    await jimu.close();
    throw setupErr;
  }
}

/** 构造基础飞书入站事件。 */
function buildFeishuMsgEvent(params: {
  readonly messageId: string;
  readonly chatId: string;
  readonly chatType?: 'p2p' | 'group';
  readonly senderOpenId?: string;
  readonly messageType: string;
  readonly content: string;
  readonly parentId?: string;
  readonly mentions?: FeishuReceiveMessageEvent['message']['mentions'];
}): FeishuReceiveMessageEvent {
  return {
    app_id: 'cli_parity_app',
    sender: {
      sender_type: 'user',
      sender_id: { open_id: params.senderOpenId ?? 'ou_owner_boss' },
    },
    message: {
      message_id: params.messageId,
      chat_id: params.chatId,
      chat_type: params.chatType ?? 'p2p',
      message_type: params.messageType,
      content: params.content,
      parent_id: params.parentId,
      mentions: params.mentions,
    },
  };
}

void test.describe('Stage6 v0.8.029 Feishu / Relay / Workspace 全量对标与超越验证', () => {
  void test.it('1. 飞书 Typing 表情回应（正常/失败降级）与 Relay 占位消息撤回闭环', async () => {
    const tmpDir = testTmp.createTestTempDir('v0829-typing-recall-');
    try {
      const env = await setupParityEnv({
        dataDir: tmpDir,
        feishuPlaceholder: '⏳ 已转交外部助手处理中...',
        ownerP2pHelper: 'HanXin-130',
      });
      try {
        //M 1a. 普通白名单成员走本地回复：开始时加 Typing，完成后立刻撤回。
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_typing_local_1',
            chatId: 'oc_guest_local',
            senderOpenId: 'ou_external_guest',
            messageType: 'text',
            content: JSON.stringify({ text: '本地测试你好' }),
          }),
        );
        assert.equal(env.transport.addedReactions.length, 1);
        assert.equal(env.transport.addedReactions[0].messageId, 'om_typing_local_1');
        assert.equal(env.transport.addedReactions[0].emojiType, 'Typing');
        assert.equal(env.transport.deletedReactions.length, 1);
        assert.equal(env.transport.deletedReactions[0].messageId, 'om_typing_local_1');
        assert.equal(env.transport.deletedReactions[0].reactionId, 'react_1');

        //M 1b. addReaction / deleteReaction 故障均静默降级，绝不拖垮主对话流程。
        env.transport.failAddReaction = true;
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_typing_fail_add',
            chatId: 'oc_guest_local',
            senderOpenId: 'ou_external_guest',
            messageType: 'text',
            content: JSON.stringify({ text: '表情加挂失败仍应回复' }),
          }),
        );
        assert.equal(env.transport.sentMessages.at(-1)?.text.includes('表情加挂失败仍应回复'), true);
        env.transport.failAddReaction = false;

        //M 1c. 老板消息命中 Relay 直通 + feishuPlaceholder：先加 Typing 与发占位消息，待真回信后再撤回占位并撤回 Typing！
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_relay_typing_1',
            chatId: 'oc_boss_p2p_1',
            senderOpenId: 'ou_owner_boss',
            messageType: 'text',
            content: JSON.stringify({ text: '帮我巡检 130 服务' }),
          }),
        );
        assert.equal(env.transport.addedReactions.length, 2);
        assert.equal(env.transport.addedReactions[1].messageId, 'om_relay_typing_1');
        //M 尚未回信时 Typing 仍挂在用户消息上，且发出了 1 条占位消息。
        assert.equal(env.transport.deletedReactions.length, 1);
        assert.equal(env.transport.recalledMessages.length, 0);
        const placeholderSent = env.transport.sentMessages.at(-1);
        assert.equal(placeholderSent?.text, '⏳ 已转交外部助手处理中...');

        const inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'pending' });
        assert.equal(inbox.count, 1);

        const replyRes = await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            id: inbox.items[0].id,
            workerId: 'HanXin-130',
            text: '130 全部服务正常。',
          }),
        });
        assert.equal(replyRes.status, 200);
        //M 回信完成后：占位消息被 recallMessage 撤回，真实回信送达，且 Typing 表情被撤回！
        assert.equal(env.transport.recalledMessages.length, 1);
        assert.equal(env.transport.sentMessages.at(-1)?.text, '130 全部服务正常。');
        assert.equal(env.transport.deletedReactions.length, 2);
        assert.equal(env.transport.deletedReactions[1].messageId, 'om_relay_typing_1');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('2. 单图/post图文混排/文件/语音/合并转发/引用回复全类型解析落盘与 32MB/SEC-03 防护', async () => {
    const tmpDir = testTmp.createTestTempDir('v0829-media-types-');
    try {
      const env = await setupParityEnv({ dataDir: tmpDir });
      try {
        //M 2a. 单图 image（无文字）不再被 empty_text 丢弃，真实落盘并透传 [图片] @<path>。
        env.transport.resources.set('om_img_solo:img_key_solo_1', {
          buffer: SAMPLE_PNG_BUFFER,
          contentType: 'image/png',
          fileName: 'screenshot.png',
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_img_solo',
            chatId: 'oc_media_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'image',
            content: JSON.stringify({ image_key: 'img_key_solo_1' }),
          }),
        );
        const soloReply = env.transport.sentMessages.at(-1)?.text ?? '';
        assert.equal(soloReply.includes('[图片] @'), true);
        assert.equal(soloReply.includes('channels'), true);

        const matchSaved = /@([^\s\n]+)/u.exec(soloReply);
        assert.notEqual(matchSaved, null);
        const savedImgPath = matchSaved?.[1] ?? '';
        assert.equal(fs.existsSync(savedImgPath), true);
        assert.equal(fs.readFileSync(savedImgPath).equals(SAMPLE_PNG_BUFFER), true);

        //M 2b. post 图文混排（内嵌 img + cc你好）落盘并命中 Claude 前缀且携带 SEC-05 附件进 Relay 收件箱。
        env.transport.resources.set('om_post_img:img_post_k1', {
          buffer: SAMPLE_PNG_BUFFER,
          contentType: 'image/png',
          fileName: 'bug.png',
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_post_img',
            chatId: 'oc_post_group',
            chatType: 'group',
            senderOpenId: 'ou_external_guest',
            messageType: 'post',
            content: JSON.stringify({
              zh_cn: {
                content: [
                  [
                    { tag: 'img', image_key: 'img_post_k1' },
                    { tag: 'text', text: ' cc你好 看看这张报错图' },
                  ],
                ],
              },
            }),
          }),
        );
        const claudeInbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'Claude', state: 'pending' });
        assert.equal(claudeInbox.count, 1);
        assert.equal(claudeInbox.items[0].text.includes('[图片] @'), true);
        assert.equal(claudeInbox.items[0].text.includes('cc你好'), true);
        assert.equal(claudeInbox.items[0].attachments.length, 1);
        assert.equal(claudeInbox.items[0].attachments[0].mimeType, 'image/png');
        assert.equal(
          claudeInbox.items[0].attachments[0].name.includes('channels/feishu/chats/guest_ou_external_guest/files/'),
          true,
        );

        //M 2c. file 消息携带路径穿越文件名（../../etc/passwd.txt）自动经 SEC-03 净化为安全单段名落盘 inbox。
        const textBuf = Buffer.from('hello safe file body', 'utf8');
        env.transport.resources.set('om_file_1:fk_evil_1', {
          buffer: textBuf,
          contentType: 'text/plain',
          fileName: '../../evil.txt',
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_file_1',
            chatId: 'oc_file_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'file',
            content: JSON.stringify({ file_key: 'fk_evil_1', file_name: '../../evil.txt' }),
          }),
        );
        const fileReply = env.transport.sentMessages.at(-1)?.text ?? '';
        assert.equal(fileReply.includes('[文件] @'), true);
        assert.equal(fileReply.includes('..'), false);

        //M 2d. audio 语音 + merge_forward 合并转发 + parent_id 引用消息拉取。
        env.transport.resources.set('om_audio_1:ak_1', {
          buffer: Buffer.from('RIFF\x00\x00\x00\x00WAVE', 'latin1'),
          contentType: 'audio/wav',
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_audio_1',
            chatId: 'oc_audio_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'audio',
            content: JSON.stringify({ file_key: 'ak_1', duration: 4200 }),
          }),
        );
        assert.equal((env.transport.sentMessages.at(-1)?.text ?? '').includes('[语音 4s] @'), true);

        env.transport.storedMessages.set('om_merge_1', {
          items: [
            {
              messageId: 'om_merge_1',
              msgType: 'merge_forward',
              content: '{}',
            },
            {
              messageId: 'om_child_1',
              upperMessageId: 'om_merge_1',
              msgType: 'text',
              content: JSON.stringify({ text: '第一条子消息结论' }),
              senderName: '研发甲',
            },
            {
              messageId: 'om_child_2',
              upperMessageId: 'om_merge_1',
              msgType: 'text',
              content: JSON.stringify({ text: '第二条子消息补充' }),
              senderName: '研发乙',
            },
          ],
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_merge_1',
            chatId: 'oc_merge_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'merge_forward',
            content: '{}',
          }),
        );
        const mergeReply = env.transport.sentMessages.at(-1)?.text ?? '';
        assert.equal(mergeReply.includes('[合并转发消息]'), true);
        assert.equal(mergeReply.includes('研发甲: 第一条子消息结论'), true);
        assert.equal(mergeReply.includes('研发乙: 第二条子消息补充'), true);

        env.transport.storedMessages.set('om_parent_orig', {
          items: [
            {
              messageId: 'om_parent_orig',
              msgType: 'text',
              content: JSON.stringify({ text: '请先修好登录接口' }),
            },
          ],
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_reply_child',
            chatId: 'oc_quote_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'text',
            content: JSON.stringify({ text: '已经定位完成' }),
            parentId: 'om_parent_orig',
          }),
        );
        const quoteReply = env.transport.sentMessages.at(-1)?.text ?? '';
        assert.equal(quoteReply.includes('【回复的消息：请先修好登录接口】'), true);
        assert.equal(quoteReply.includes('已经定位完成'), true);

        //M 2e. 超过 32MB 资源：安全跳过落盘不崩主流程，仍能回消息。
        const oversizeBuf = Buffer.alloc(security.MAX_REMOTE_MEDIA_BYTES + 16);
        env.transport.resources.set('om_huge_1:fk_huge_1', {
          buffer: oversizeBuf,
          contentType: 'application/pdf',
          fileName: 'too-big.pdf',
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_huge_1',
            chatId: 'oc_huge_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'file',
            content: JSON.stringify({ file_key: 'fk_huge_1', file_name: 'too-big.pdf' }),
          }),
        );
        assert.equal((env.transport.sentMessages.at(-1)?.text ?? '').includes('too-big.pdf'), true);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('3. 飞书出站纯文本清洗 + 多 @ 提及与无空格前缀精准命中', async () => {
    const tmpDir = testTmp.createTestTempDir('v0829-sanitize-mention-');
    try {
      const env = await setupParityEnv({ dataDir: tmpDir });
      try {
        //M 3a. 验证 sendReply 自动剥离裸 Markdown 符号（**、###、反引号、多余双反斜杠）。
        const sanitizedOut = await env.jimu.ctx.feishu.sendReply({
          appId: 'cli_parity_app',
          chatId: 'oc_clean_out',
          text: '### 状态报告\n结果：**全部通过**\n路径：`src\\\\sub\\\\app`',
        });
        assert.equal(sanitizedOut.chunks[0].includes('**'), false);
        assert.equal(sanitizedOut.chunks[0].includes('###'), false);
        assert.equal(sanitizedOut.chunks[0].includes('`'), false);
        assert.equal(sanitizedOut.chunks[0].includes('\\\\'), false);
        assert.equal(sanitizedOut.chunks[0].includes('状态报告'), true);
        assert.equal(sanitizedOut.chunks[0].includes('全部通过'), true);

        //M 3b. 群聊多 @ 提及（@_user_10 + @小灵无空格直连 cc你好）完整剥离机器人 @，保留 @张三，且精准路由到 Claude。
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_multi_at_1',
            chatId: 'oc_group_at',
            chatType: 'group',
            senderOpenId: 'ou_external_guest',
            messageType: 'text',
            content: JSON.stringify({ text: '@_user_1 @_user_10@小灵cc你好 请协助@_user_2查一下' }),
            mentions: [
              { key: '@_user_1', id: { open_id: 'ou_bot_self' }, name: '小灵' },
              { key: '@_user_10', id: { open_id: 'ou_bot_self' }, name: '小灵' },
              { key: '@_user_2', id: { open_id: 'ou_zhangsan' }, name: '张三' },
            ],
          }),
        );
        const claudeInbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'Claude', state: 'pending' });
        assert.equal(claudeInbox.count, 1);
        assert.equal(claudeInbox.items[0].text, 'cc你好 请协助@张三查一下');

        //M 3c. 单图 [图片] 后无空格直接带 cc你好 也应穿透前导图标记命中前缀！
        env.transport.resources.set('om_img_prefix:img_p1', {
          buffer: SAMPLE_PNG_BUFFER,
          contentType: 'image/png',
        });
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_img_prefix',
            chatId: 'oc_group_at',
            chatType: 'group',
            senderOpenId: 'ou_external_guest',
            messageType: 'post',
            content: JSON.stringify({
              zh_cn: {
                content: [[{ tag: 'img', image_key: 'img_p1' }, { tag: 'text', text: ' cc你好 无空格也能命中' }]],
              },
            }),
          }),
        );
        const claudeInboxAfter = await env.jimu.ctx.relay.pollInbox({ workerId: 'Claude', state: 'pending' });
        assert.equal(claudeInboxAfter.count, 2);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. 飞书 Relay 对话全量双向镜像写入 bot_sessions / bot_messages（Web 端实时可见）', async () => {
    const tmpDir = testTmp.createTestTempDir('v0829-relay-mirror-');
    try {
      const env = await setupParityEnv({
        dataDir: tmpDir,
        ownerP2pHelper: 'HanXin-130',
      });
      try {
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_mirror_1',
            chatId: 'oc_mirror_chat',
            senderOpenId: 'ou_owner_boss',
            messageType: 'text',
            content: JSON.stringify({ text: '帮我查一下磁盘占用' }),
          }),
        );

        const inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'pending' });
        assert.equal(inbox.count, 1);
        const targetSessionId = inbox.items[0].sessionId ?? '';
        assert.notEqual(targetSessionId, '');

        //M 入队后立刻可在 Web /api/sessions 与 /messages 查到该飞书对话处于 running/pending。
        const listRes = await fetch(`${env.baseUrl}/api/sessions`, { headers: env.bossHeaders });
        assert.equal(listRes.status, 200);
        const listBody = (await listRes.json()) as {
          sessions: Array<{ id: string; channel: string; state: string }>;
        };
        const foundSession = listBody.sessions.find((entry) => entry.id === targetSessionId);
        assert.notEqual(foundSession, undefined);
        assert.equal(foundSession?.channel, 'feishu');
        assert.equal(foundSession?.state, 'running');

        const msgsBeforeRes = await fetch(`${env.baseUrl}/api/sessions/${targetSessionId}/messages`, {
          headers: env.bossHeaders,
        });
        assert.equal(msgsBeforeRes.status, 200);
        const msgsBefore = (await msgsBeforeRes.json()) as {
          channel: string;
          messages: Array<{ text: string; reply: string; status: string; channel: string }>;
        };
        assert.equal(msgsBefore.channel, 'feishu');
        assert.equal(msgsBefore.messages.length, 1);
        assert.equal(msgsBefore.messages[0].text, '帮我查一下磁盘占用');
        assert.equal(msgsBefore.messages[0].status, 'pending');
        assert.equal(msgsBefore.messages[0].channel, 'feishu');

        //M 外部 AI 回信后：飞书收到回复，Web /api/sessions/:id 与 /messages 同步变为 done 并含真实回复。
        const replyRes = await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            id: inbox.items[0].id,
            workerId: 'HanXin-130',
            text: '磁盘剩余空间 128GB，一切正常。',
          }),
        });
        assert.equal(replyRes.status, 200);

        const sessionAfterRes = await fetch(`${env.baseUrl}/api/sessions/${targetSessionId}`, {
          headers: env.bossHeaders,
        });
        assert.equal(sessionAfterRes.status, 200);
        const sessionAfter = (await sessionAfterRes.json()) as {
          session: { state: string; reply: string; channel: string; transcript: SessionMessage[] };
        };
        assert.equal(sessionAfter.session.state, 'done');
        assert.equal(sessionAfter.session.reply, '磁盘剩余空间 128GB，一切正常。');
        assert.equal(sessionAfter.session.channel, 'feishu');
        assert.equal(sessionAfter.session.transcript.length, 2);
        assert.equal(sessionAfter.session.transcript[0].role, 'user');
        assert.equal(sessionAfter.session.transcript[1].role, 'assistant');
        assert.equal(sessionAfter.session.transcript[1].text, '磁盘剩余空间 128GB，一切正常。');

        const msgsAfterRes = await fetch(`${env.baseUrl}/api/sessions/${targetSessionId}/messages`, {
          headers: env.bossHeaders,
        });
        const msgsAfter = (await msgsAfterRes.json()) as {
          messages: Array<{ reply: string; status: string }>;
        };
        assert.equal(msgsAfter.messages[0].status, 'done');
        assert.equal(msgsAfter.messages[0].reply, '磁盘剩余空间 128GB，一切正常。');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('5. create_workspace / use_workspace 自动绑定会话（同轮与跨轮相对路径写读零 SEC-03 拦截）', async () => {
    const tmpDir = testTmp.createTestTempDir('v0829-ws-autobind-');
    try {
      const env = await setupParityEnv({ dataDir: tmpDir });
      try {
        let sawRuntimeHint = false;
        //M 注册模型响应驱动：第 1 轮自动调用 create_workspace -> 立即调 write_file('src/app.txt')；第 2 轮调用 read_file('src/app.txt')。
        env.jimu.ctx.on('session/before-model', (req: ChatRequest) => {
          if (req.system.some((s) => s.includes('已绑定该工作区') && s.includes('只需传工作区内相对路径'))) {
            sawRuntimeHint = true;
          }
          const lastMsg = req.messages[req.messages.length - 1];
          if (lastMsg?.role === 'user' && lastMsg.text.includes('创建项目并写入文件')) {
            req.answer = {
              text: '',
              toolCalls: [{ id: 'tc_create_1', name: 'create_workspace', arguments: { name: 'demo_proj' } }],
            };
            return;
          }
          if (lastMsg?.role === 'toolResult' && lastMsg.toolCallId === 'tc_create_1') {
            const parsedHint = JSON.parse(lastMsg.text) as { activeWorkspace: string; hint: string };
            assert.equal(parsedHint.activeWorkspace, 'demo_proj');
            assert.equal(parsedHint.hint.includes('已绑定该工作区'), true);
            assert.equal(parsedHint.hint.includes('相对路径'), true);
            req.answer = {
              text: '',
              toolCalls: [
                {
                  id: 'tc_write_1',
                  name: 'write_file',
                  arguments: { path: 'src/app.txt', content: 'v0829-bound-content' },
                },
              ],
            };
            return;
          }
          if (lastMsg?.role === 'toolResult' && lastMsg.toolCallId === 'tc_write_1') {
            req.answer = { text: '已在新工作区写入 src/app.txt', toolCalls: [] };
            return;
          }
          if (lastMsg?.role === 'user' && lastMsg.text.includes('读回刚刚写入的文件')) {
            req.answer = {
              text: '',
              toolCalls: [{ id: 'tc_read_1', name: 'read_file', arguments: { path: 'src/app.txt' } }],
            };
            return;
          }
          if (lastMsg?.role === 'toolResult' && lastMsg.toolCallId === 'tc_read_1') {
            req.answer = { text: `读取成功:${lastMsg.text}`, toolCalls: [] };
            return;
          }
          if (lastMsg?.role === 'user' && lastMsg.text.includes('切换回默认工作区')) {
            req.answer = {
              text: '',
              toolCalls: [{ id: 'tc_use_1', name: 'use_workspace', arguments: { name: 'default' } }],
            };
            return;
          }
          if (lastMsg?.role === 'toolResult' && lastMsg.toolCallId === 'tc_use_1') {
            req.answer = { text: '已切回 default', toolCalls: [] };
          }
        });

        const turn1 = await env.jimu.ctx.bots.receiveMessage({
          bot: 'zxl',
          text: '创建项目并写入文件',
          from: 'web:boss',
        });
        assert.equal(turn1.ok, true);
        assert.equal(turn1.reply, '已在新工作区写入 src/app.txt');
        assert.equal(sawRuntimeHint, true);

        const writtenFile = path.join(tmpDir, 'workspaces', 'demo_proj', 'src', 'app.txt');
        assert.equal(fs.existsSync(writtenFile), true);
        assert.equal(fs.readFileSync(writtenFile, 'utf8'), 'v0829-bound-content');

        const storedAfterTurn1 = await env.jimu.ctx.bots.getSession(turn1.sessionId);
        assert.equal(storedAfterTurn1?.workspace, 'demo_proj');
        assert.equal(storedAfterTurn1?.meta?.workspace, 'demo_proj');

        //M 下一轮不传 workspace 续聊，优先命中 session.getMeta('workspace')='demo_proj'，成功读回文件！
        const turn2 = await env.jimu.ctx.bots.receiveMessage({
          sessionId: turn1.sessionId,
          bot: 'zxl',
          text: '读回刚刚写入的文件',
          from: 'web:boss',
        });
        assert.equal(turn2.ok, true);
        assert.equal(turn2.reply.includes('v0829-bound-content'), true);

        //M use_workspace 切换后同步落库 bot_sessions.workspace。
        const turn3 = await env.jimu.ctx.bots.receiveMessage({
          sessionId: turn1.sessionId,
          bot: 'zxl',
          text: '切换回默认工作区',
          from: 'web:boss',
        });
        assert.equal(turn3.ok, true);
        const storedAfterTurn3 = await env.jimu.ctx.bots.getSession(turn1.sessionId);
        assert.equal(storedAfterTurn3?.workspace, 'default');
        assert.equal(storedAfterTurn3?.meta?.workspace, 'default');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('6. 飞书 /relay on|off|auto 开关 + Web 聊天 @@agr/@@萧何/@@韩信/@@周小灵 路由 + SSE + relay_send', async () => {
    const tmpDir = testTmp.createTestTempDir('v0829-switch-web-mention-');
    try {
      const env = await setupParityEnv({
        dataDir: tmpDir,
        ownerP2pHelper: 'HanXin-130',
      });
      try {
        //M 6a. 飞书 /relay 权限校验与动态切换 off -> 本地回复 -> on -> auto。
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_relay_cmd_guest',
            chatId: 'oc_switch_chat',
            senderOpenId: 'ou_external_guest',
            messageType: 'text',
            content: JSON.stringify({ text: '/relay off' }),
          }),
        );
        assert.equal((env.transport.sentMessages.at(-1)?.text ?? '').includes('权限不足'), true);

        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_relay_cmd_off',
            chatId: 'oc_switch_chat',
            senderOpenId: 'ou_owner_boss',
            messageType: 'text',
            content: JSON.stringify({ text: '/relay off' }),
          }),
        );
        assert.equal((env.transport.sentMessages.at(-1)?.text ?? '').includes('已关闭'), true);

        //M 关闭直通后老板消息走本地 mock/echo，不再进入 HanXin-130。
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_after_off',
            chatId: 'oc_switch_chat',
            senderOpenId: 'ou_owner_boss',
            messageType: 'text',
            content: JSON.stringify({ text: '本地机器人接管吧' }),
          }),
        );
        assert.equal((env.transport.sentMessages.at(-1)?.text ?? '').includes('echo:本地机器人接管吧'), true);

        //M 切换 /relay on XiaoHe 后非直通配置聊天强制转发 XiaoHe，随后 /relay auto 恢复默认。
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_relay_cmd_on',
            chatId: 'oc_guest_force',
            senderOpenId: 'ou_owner_boss',
            messageType: 'text',
            content: JSON.stringify({ text: '/relay on XiaoHe' }),
          }),
        );
        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_force_msg',
            chatId: 'oc_guest_force',
            senderOpenId: 'ou_external_guest',
            messageType: 'text',
            content: JSON.stringify({ text: '无前缀直通萧何执行任务' }),
          }),
        );
        const xiaoheInbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
        assert.equal(xiaoheInbox.count, 1);
        assert.equal(xiaoheInbox.items[0].text, '无前缀直通萧何执行任务');

        await env.transport.emitInbound(
          buildFeishuMsgEvent({
            messageId: 'om_relay_cmd_auto',
            chatId: 'oc_switch_chat',
            senderOpenId: 'ou_owner_boss',
            messageType: 'text',
            content: JSON.stringify({ text: '/relay auto' }),
          }),
        );
        assert.equal((env.transport.sentMessages.at(-1)?.text ?? '').includes('auto'), true);

        //M 6b. Web POST /api/message 发送 `@@韩信` / `@@萧何` 直接入队对应外部 AI，回信后同步回显到当前会话。
        const syncWebRes = await fetch(`${env.baseUrl}/api/message`, {
          method: 'POST',
          headers: env.bossHeaders,
          body: JSON.stringify({
            bot: 'zxl',
            text: '@@韩信 请帮我审计登录模块',
            from: 'web:boss',
          }),
        });
        assert.equal(syncWebRes.status, 200);
        const syncWebJson = (await syncWebRes.json()) as {
          ok: boolean;
          sessionId: string;
          status: string;
          routedTo: string;
          relayMessageId: number;
        };
        assert.equal(syncWebJson.ok, true);
        assert.equal(syncWebJson.status, 'running');
        assert.equal(syncWebJson.routedTo, 'HanXin-130');

        await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            id: syncWebJson.relayMessageId,
            workerId: 'HanXin-130',
            text: '韩信审计完成：无安全漏洞。',
          }),
        });

        const webSessionRes = await fetch(`${env.baseUrl}/api/sessions/${syncWebJson.sessionId}`, {
          headers: env.bossHeaders,
        });
        const webSessionJson = (await webSessionRes.json()) as {
          session: { state: string; reply: string };
        };
        assert.equal(webSessionJson.session.state, 'done');
        assert.equal(webSessionJson.session.reply, '韩信审计完成：无安全漏洞。');

        //M 6c. Web POST /api/message/async + SSE + `@@agr` 与 `@@周小灵`（无空格）闭环！
        const asyncAgrRes = await fetch(`${env.baseUrl}/api/message/async`, {
          method: 'POST',
          headers: env.bossHeaders,
          body: JSON.stringify({
            bot: 'zxl',
            text: '@@agr 检查云主机水位',
            from: 'web:boss',
          }),
        });
        assert.equal(asyncAgrRes.status, 202);
        const asyncAgrJson = (await asyncAgrRes.json()) as { sessionId: string };

        const sseRes = await fetch(`${env.baseUrl}/api/sessions/${asyncAgrJson.sessionId}/events`, {
          headers: env.bossHeaders,
        });
        assert.equal(sseRes.status, 200);

        //M 稍后外部 AGR-Worker 拉取 inbox 并回信，验证 SSE 流最终推送 event: done 及真实回复文本。
        const agrInbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'AGR-Worker', state: 'pending' });
        assert.equal(agrInbox.count, 1);
        assert.equal(agrInbox.items[0].text, '检查云主机水位');

        await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            id: agrInbox.items[0].id,
            workerId: 'AGR-Worker',
            text: 'AGR 水位一切正常（CPU 12%）。',
          }),
        });
        const sseText = await sseRes.text();
        assert.equal(sseText.includes('event: done'), true);
        assert.equal(sseText.includes('AGR 水位一切正常（CPU 12%）。'), true);

        //M 同理验证 `@@周小灵` 无空格直路由到 Claude。
        const zxlMentionRes = await fetch(`${env.baseUrl}/api/message`, {
          method: 'POST',
          headers: env.bossHeaders,
          body: JSON.stringify({
            bot: 'zxl',
            sessionId: syncWebJson.sessionId,
            text: '@@周小灵总结刚才报告',
            from: 'web:boss',
          }),
        });
        assert.equal(zxlMentionRes.status, 200);
        const zxlMentionJson = (await zxlMentionRes.json()) as { routedTo: string; relayMessageId: number };
        assert.equal(zxlMentionJson.routedTo, 'Claude');

        const zxlInbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'Claude', state: 'pending' });
        assert.equal(zxlInbox.items.some((item) => item.text === '总结刚才报告'), true);

        //M 6d. 验证注册进 ctx.tools 的 `relay_send` 工具可由本地 AI 直接派单外部节点并回写当前会话。
        const testSess: Session = env.jimu.ctx.sessions.create({
          id: 'ses_tool_relay_send_1',
          kind: 'front',
          model: 'mock/echo',
        });
        testSess.row.state = 'running';
        const toolOutcome = await env.jimu.ctx.tools.execute(
          {
            id: 'call_relay_1',
            name: 'relay_send',
            arguments: { toWorker: '萧何', text: '请通过工具确认发版窗口' },
          },
          testSess,
          new AbortController().signal,
        );
        assert.equal(toolOutcome.isError, false);
        const parsedToolRes = JSON.parse(toolOutcome.text) as {
          ok: boolean;
          workerId: string;
          relayMessageId: number;
        };
        assert.equal(parsedToolRes.ok, true);
        assert.equal(parsedToolRes.workerId, 'XiaoHe');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
