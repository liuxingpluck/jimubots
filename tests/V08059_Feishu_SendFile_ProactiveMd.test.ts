/**
 * JimuBots v0.8.059 飞书主动文件外发与主动发送日记落盘单测：
 * 1. 验证 `POST /api/feishu/send-file` 支持工作区及安全 `<dataDir>` 子目录（含 `.zip` 归档），
 *    经 `SEC-01` / `SEC-03` / `SEC-05` 校验后调用传输层 `sendFile`（含 `.zip -> file_type=stream`）并返回标准回执；
 * 2. 验证 `POST /api/feishu/send-file` 严格拦截未鉴权/worker_relay 越权请求（`401`/`403` `SEC-01`）
 *    以及路径穿越、系统敏感文件（`../config.yaml` / `config.yaml` / `.env` / `data/jimubots.db`）和超限体积；
 * 3. 验证主动调用 `POST /api/feishu/send` 与 `POST /api/feishu/send-file` 均自动将发送记录追加到对应成员的
 *    `channels/feishu/chats/<bucket>/YYYY-MM-DD.md`（与 `sender_p2p_direct` 入站分桶完全一致，含 `master` 与兜底桶）。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportSendFileInput,
  FeishuTransportSendFileResult,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 模拟非本地回环远端来源 IP（RFC 5737 TEST-NET-2 文档保留段）。 */
const REMOTE_TEST_IP = '198.51.100.25';

/** 测试专用老板管理主令牌。 */
const BOSS_TOKEN = 'boss_v08059_tok';

/** 测试专用外部协同 worker_relay 令牌。 */
const WORKER_TOKEN = 'worker_v08059_tok';

/** 测试专用飞书应用密钥（用于校验 SEC-02 脱敏）。 */
const TEST_APP_SECRET = 'sec_v08059_secret_value';

/** 最小合法 ZIP 文件头字节（PK\x05\x06 空归档 EOCD）。 */
const SAMPLE_ZIP_BUFFER = Buffer.from([
  0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

/** 支持记录文本与文件外发调用的离线飞书测试传输桩。 */
class V08059FeishuTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];
  readonly sentFiles: FeishuTransportSendFileInput[] = [];
  private startInput: FeishuTransportStartInput | undefined;
  private msgSeq = 0;
  private fileSeq = 0;

  /** 启动传输桩并上报连接就绪。 */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startInput = input;
    input.onStatusChange?.({ connected: true, botOpenId: 'ou_bot_v08059' });
  }

  /** 记录文本发送请求并返回递增消息 ID。 */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    this.msgSeq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_v08059_msg_${String(this.msgSeq)}` };
  }

  /** 记录文件上传发送请求并返回标准 file 回执。 */
  async sendFile(input: FeishuTransportSendFileInput): Promise<FeishuTransportSendFileResult> {
    this.fileSeq += 1;
    this.sentFiles.push(input);
    return {
      messageId: `om_v08059_file_${String(this.fileSeq)}`,
      fileKey: `file_v08059_${String(this.fileSeq)}`,
      msgType: 'file',
    };
  }

  /** 停止传输桩。 */
  stop(): void {
    this.startInput = undefined;
  }

  /** 触发一条模拟入站飞书事件。 */
  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.startInput === undefined) {
      throw new Error('V08059FeishuTransport 尚未启动');
    }
    await this.startInput.onMessage(event);
  }
}

/**
 * 格式化本地日期字符串 `YYYY-MM-DD`，与飞书 per-person 日记文件名对齐。
 * @param nowMs 毫秒时间戳。
 * @returns `YYYY-MM-DD`。
 */
function formatLocalDate(nowMs: number): string {
  const dt = new Date(nowMs);
  const pad2 = (num: number): string => String(num).padStart(2, '0');
  return `${String(dt.getFullYear())}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

/**
 * 构造隔离测试专用 `config.yaml`（含 `feishu`、`collab` `sender_p2p_direct` 与默认工作区）。
 * @returns YAML 配置字符串。
 */
function buildV08059ConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${BOSS_TOKEN}"`,
    `  worker_token: "${WORKER_TOKEN}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'bots:',
    '  - id: bot_v08059',
    '    name: "测试助手"',
    '    model: "mock/echo"',
    '    workspace: default',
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
    '    app_id: "cli_v08059_app"',
    `    app_secret: "${TEST_APP_SECRET}"`,
    '    bot_id: "bot_v08059"',
    '    bot_open_id: "ou_bot_v08059"',
    '    owner_open_ids:',
    '      - "ou_owner_v08059"',
    'relay:',
    `  worker_token: "${WORKER_TOKEN}"`,
    '  feishu_placeholder: false',
    '  helpers:',
    '    - name: "AlphaWorker"',
    '      title: "一号助手"',
    '      prefixes:',
    '        - "aw "',
    '  sender_p2p_direct:',
    '    - bot: "bot_v08059"',
    '      open_id: "ou_peer_alpha_059"',
    '      helper: "AlphaWorker"',
  ].join('\n');
}

/**
 * 启动隔离测试实例（自动挂载 `feishu` 插件、离线传输桩与 Fastify HTTP 服务）。
 * @param tmpDir 隔离临时数据目录。
 * @returns 应用、HTTP 服务、传输桩与统一清理句柄。
 */
async function createV08059TestEnv(tmpDir: string): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  readonly transport: V08059FeishuTransport;
  close(): Promise<void>;
}> {
  const jimu = await mainMod.createApp({
    dataDir: tmpDir,
    configYaml: buildV08059ConfigYaml(),
    startHttp: false,
  });
  const transport = new V08059FeishuTransport();
  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    await jimu.ctx.plugin(feishuPlugin);
    jimu.ctx.feishu.setTransport(transport, 'cli_v08059_app');
    await jimu.ctx.feishu.connect();

    const serveOptions = checks.resolveServeStartupOptions(
      { host: '127.0.0.1', port: 0 },
      jimu.ctx.resources.config,
    );
    httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    await httpServer.start();

    const startedServer = httpServer;
    return {
      jimu,
      httpServer: startedServer,
      transport,
      async close(): Promise<void> {
        await startedServer.close();
        await jimu.close();
      },
    };
  } catch (setupErr: unknown) {
    if (httpServer !== undefined) {
      await httpServer.close();
    }
    await jimu.close();
    throw setupErr;
  }
}

/**
 * 构造单聊文本入站飞书事件。
 * @param input 消息 ID、聊天 ID、发送者与文本。
 * @returns 标准 `FeishuReceiveMessageEvent`。
 */
function makeP2pTextEvent(input: {
  readonly messageId: string;       /** 入站消息 ID */
  readonly chatId: string;          /** 单聊 chatId */
  readonly senderOpenId: string;    /** 发送者 open_id */
  readonly text: string;            /** 消息正文 */
}): FeishuReceiveMessageEvent {
  return {
    app_id: 'cli_v08059_app',
    sender: {
      sender_type: 'user',
      sender_id: { open_id: input.senderOpenId },
    },
    message: {
      message_id: input.messageId,
      chat_id: input.chatId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: input.text }),
    },
  };
}

void test.describe('V08059 Feishu POST /api/feishu/send-file 与主动发送每日 Markdown 留档', () => {
  void test.it('用例 1：POST /api/feishu/send-file 正常外发工作区与安全 dataDir 内的 .zip 文件并净化文件名', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08059-send-file-');
    const env = await createV08059TestEnv(tmpDir);

    try {
      const httpApp = env.httpServer.getFastify();
      const wsDir = path.join(tmpDir, 'workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      const zipPath = path.join(wsDir, 'release-bundle.zip');
      fs.writeFileSync(zipPath, SAMPLE_ZIP_BUFFER);

      //M 1a. 从默认工作区发送 .zip 文件，验证路径分隔符文件名净化与标准 JSON 回执。
      const wsRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: REMOTE_TEST_IP,
        headers: { authorization: `Bearer ${BOSS_TOKEN}` },
        payload: {
          chatId: 'oc_sendfile_ws_059',
          filePath: 'release-bundle.zip',
          fileName: '../../evil/最终归档.zip',
          replyToMessageId: 'om_parent_059',
        },
      });
      assert.equal(wsRes.statusCode, 200);
      const wsBody = wsRes.json<{
        ok: boolean;
        appId?: string;
        chatId: string;
        messageId?: string;
        fileKey?: string;
        msgType: string;
        fileName: string;
        sizeBytes: number;
      }>();
      assert.equal(wsBody.ok, true);
      assert.equal(wsBody.appId, 'cli_v08059_app');
      assert.equal(wsBody.chatId, 'oc_sendfile_ws_059');
      assert.equal(wsBody.messageId, 'om_v08059_file_1');
      assert.equal(wsBody.fileKey, 'file_v08059_1');
      assert.equal(wsBody.msgType, 'file');
      assert.equal(wsBody.fileName, '最终归档.zip');
      assert.equal(wsBody.sizeBytes, SAMPLE_ZIP_BUFFER.byteLength);

      assert.equal(env.transport.sentFiles.length, 1);
      assert.equal(env.transport.sentFiles[0].chatId, 'oc_sendfile_ws_059');
      assert.equal(env.transport.sentFiles[0].fileName, '最终归档.zip');
      assert.equal(env.transport.sentFiles[0].replyToMessageId, 'om_parent_059');
      assert.equal(Buffer.compare(env.transport.sentFiles[0].buffer, SAMPLE_ZIP_BUFFER), 0);

      //M 1b. 从安全 `<dataDir>/channels/feishu/chats/...` 与 `<dataDir>/workspaces/...` 发送 .zip 文件。
      const chatsFileDir = path.join(tmpDir, 'channels', 'feishu', 'chats', 'master', 'files', '2026-12-01');
      fs.mkdirSync(chatsFileDir, { recursive: true });
      fs.writeFileSync(path.join(chatsFileDir, 'chat-export.zip'), SAMPLE_ZIP_BUFFER);

      const chatFileRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: '127.0.0.1',
        payload: {
          chatId: 'oc_sendfile_ws_059',
          filePath: 'channels/feishu/chats/master/files/2026-12-01/chat-export.zip',
        },
      });
      assert.equal(chatFileRes.statusCode, 200);
      const chatFileBody = chatFileRes.json<{ ok: boolean; fileName: string; msgType: string }>();
      assert.equal(chatFileBody.ok, true);
      assert.equal(chatFileBody.fileName, 'chat-export.zip');
      assert.equal(chatFileBody.msgType, 'file');

      const workspacesSubDir = path.join(tmpDir, 'workspaces', 'proj_alpha');
      fs.mkdirSync(workspacesSubDir, { recursive: true });
      fs.writeFileSync(path.join(workspacesSubDir, 'proj-out.zip'), SAMPLE_ZIP_BUFFER);

      const wsSubRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: '127.0.0.1',
        payload: {
          chatId: 'oc_sendfile_ws_059',
          filePath: 'workspaces/proj_alpha/proj-out.zip',
        },
      });
      assert.equal(wsSubRes.statusCode, 200);
      assert.equal(wsSubRes.json<{ ok: boolean; fileName: string }>().fileName, 'proj-out.zip');
      assert.equal(env.transport.sentFiles.length, 3);

      //M 1c. 验证 `LarkSdkTransport.sendFile` 对 `.zip` 扩展名映射 `file_type: 'stream'` 并携带安全文件名。
      const sdkTransport = new feishuPlugin.LarkSdkTransport();
      const capturedUploads: Array<{ readonly file_type: string; readonly file_name: string }> = [];
      const mockClient = {
        im: {
          v1: {
            file: {
              create: async (req: { readonly data: { readonly file_type: string; readonly file_name: string } }) => {
                capturedUploads.push({ file_type: req.data.file_type, file_name: req.data.file_name });
                return { file_key: 'file_sdk_stream_1' };
              },
            },
            message: {
              create: async () => ({ code: 0, data: { message_id: 'om_sdk_stream_1' } }),
            },
          },
        },
      };
      (sdkTransport as unknown as { client: unknown }).client = mockClient;
      const sdkSent = await sdkTransport.sendFile({
        chatId: 'oc_sendfile_ws_059',
        filePath: zipPath,
        fileName: '最终归档.zip',
        buffer: SAMPLE_ZIP_BUFFER,
      });
      assert.equal(sdkSent.messageId, 'om_sdk_stream_1');
      assert.equal(sdkSent.fileKey, 'file_sdk_stream_1');
      assert.equal(sdkSent.msgType, 'file');
      assert.equal(capturedUploads.length, 1);
      assert.equal(capturedUploads[0].file_type, 'stream');
      assert.equal(capturedUploads[0].file_name, '最终归档.zip');
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 2：POST /api/feishu/send-file 严格阻断 SEC-01 未授权、SEC-03 路径穿越/敏感文件与 SEC-05 超大文件', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08059-sec-');
    const env = await createV08059TestEnv(tmpDir);

    try {
      const httpApp = env.httpServer.getFastify();
      const wsDir = path.join(tmpDir, 'workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'valid.zip'), SAMPLE_ZIP_BUFFER);
      fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET_KEY=top_secret_val\n', 'utf8');

      //G 2a. SEC-01：远端无令牌拒绝（401），worker_relay 协同令牌越权拒绝（403）。
      const anonRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: REMOTE_TEST_IP,
        headers: { 'x-forwarded-for': '127.0.0.1' },
        payload: { chatId: 'oc_sec_059', filePath: 'valid.zip' },
      });
      assert.equal(anonRes.statusCode, 401);
      assert.equal(anonRes.json<{ code: string }>().code, 'SEC-01');

      const workerRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: REMOTE_TEST_IP,
        headers: { authorization: `Bearer ${WORKER_TOKEN}` },
        payload: { chatId: 'oc_sec_059', filePath: 'valid.zip' },
      });
      assert.equal(workerRes.statusCode, 403);
      assert.equal(workerRes.json<{ code: string }>().code, 'SEC-01');

      //G 2b. SEC-03：拦截目录穿越、受保护配置/环境/数据库文件及绝对路径。
      const badPaths = [
        '../config.yaml',
        'config.yaml',
        '.env',
        'data/jimubots.db',
        'channels/feishu/paired-owners.json',
        path.join(tmpDir, 'config.yaml'),
      ];
      for (const badPath of badPaths) {
        const secRes = await httpApp.inject({
          method: 'POST',
          url: '/api/feishu/send-file',
          remoteAddress: REMOTE_TEST_IP,
          headers: { authorization: `Bearer ${BOSS_TOKEN}` },
          payload: { chatId: 'oc_sec_059', filePath: badPath },
        });
        assert.equal(
          secRes.statusCode === 400 || secRes.statusCode === 403,
          true,
          `应以 400/403 拦截非法路径 ${badPath}，实际=${String(secRes.statusCode)}`,
        );
        assert.equal(secRes.json<{ code: string }>().code, 'SEC-03');
      }

      //G 2c. SEC-05：拦截超过 32MB 体积上限的文件。
      const hugeFile = path.join(wsDir, 'oversize-33mb.zip');
      fs.writeFileSync(hugeFile, Buffer.alloc(0));
      fs.truncateSync(hugeFile, 32 * 1024 * 1024 + 1);
      const sec05Res = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: '127.0.0.1',
        payload: { chatId: 'oc_sec_059', filePath: 'oversize-33mb.zip' },
      });
      assert.equal(sec05Res.statusCode, 413);
      assert.equal(sec05Res.json<{ code: string }>().code, 'SEC-05');
      assert.equal(env.transport.sentFiles.length, 0);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('用例 3：主动 POST /api/feishu/send 与 POST /api/feishu/send-file 均追加到对应成员每日 Markdown 日记', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08059-proactive-md-');
    const env = await createV08059TestEnv(tmpDir);

    try {
      const httpApp = env.httpServer.getFastify();
      const wsDir = path.join(tmpDir, 'workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'weekly-pack.zip'), SAMPLE_ZIP_BUFFER);

      const dateStr = formatLocalDate(Date.now());
      const peerChatId = 'oc_peer_alpha_chat_059';

      //M 3a. 先模拟一条命中 `sender_p2p_direct`（helper = AlphaWorker）的入站消息，建立入站日记与 recentSenders 记录。
      await env.transport.emitInbound(
        makeP2pTextEvent({
          messageId: 'om_in_alpha_1',
          chatId: peerChatId,
          senderOpenId: 'ou_peer_alpha_059',
          text: '你好，请查收今日进度',
        }),
      );

      const alphaMdPath = path.join(tmpDir, 'channels', 'feishu', 'chats', 'AlphaWorker', `${dateStr}.md`);
      assert.equal(fs.existsSync(alphaMdPath), true, '入站 sender_p2p_direct 应先写入 AlphaWorker 当日日记');
      const afterInboundContent = fs.readFileSync(alphaMdPath, 'utf8');
      assert.equal(afterInboundContent.includes('你好，请查收今日进度'), true);

      //M 3b. 向同一 peerChatId 主动发送文本（携带敏感 appSecret 同步验证 SEC-02 脱敏）与主动发送文件。
      const sendRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send',
        remoteAddress: REMOTE_TEST_IP,
        headers: { authorization: `Bearer ${BOSS_TOKEN}` },
        payload: {
          chatId: peerChatId,
          text: `主动进度同步通知（附脱敏检查 ${TEST_APP_SECRET}）`,
        },
      });
      assert.equal(sendRes.statusCode, 200);

      const sendFileRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: REMOTE_TEST_IP,
        headers: { authorization: `Bearer ${BOSS_TOKEN}` },
        payload: {
          chatId: peerChatId,
          filePath: 'weekly-pack.zip',
          fileName: '周报打包.zip',
        },
      });
      assert.equal(sendFileRes.statusCode, 200);

      //M 校验两条主动发送均精准追加到了与入站一致的 `channels/feishu/chats/AlphaWorker/YYYY-MM-DD.md`。
      const alphaMdFinal = fs.readFileSync(alphaMdPath, 'utf8');
      assert.equal(alphaMdFinal.includes('主动发送（/api/feishu/send）'), true);
      assert.equal(alphaMdFinal.includes('主动进度同步通知'), true);
      assert.equal(alphaMdFinal.includes(TEST_APP_SECRET), false, '日记落盘绝不可泄露 appSecret');
      assert.equal(alphaMdFinal.includes('主动发送文件（/api/feishu/send-file）'), true);
      assert.equal(alphaMdFinal.includes('[文件] 周报打包.zip'), true);

      //M 3c. 验证老板私聊命中 `master` 目录以及全新未知 chatId 降级至 `chat_<shortHash>` 目录。
      const ownerChatId = 'oc_owner_chat_059';
      await env.transport.emitInbound(
        makeP2pTextEvent({
          messageId: 'om_in_owner_1',
          chatId: ownerChatId,
          senderOpenId: 'ou_owner_v08059',
          text: '老板打个招呼',
        }),
      );
      const ownerSendRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send',
        remoteAddress: '127.0.0.1',
        payload: {
          chatId: ownerChatId,
          text: '向老板主动汇报完成',
        },
      });
      assert.equal(ownerSendRes.statusCode, 200);
      const masterMdPath = path.join(tmpDir, 'channels', 'feishu', 'chats', 'master', `${dateStr}.md`);
      assert.equal(fs.existsSync(masterMdPath), true);
      assert.equal(fs.readFileSync(masterMdPath, 'utf8').includes('向老板主动汇报完成'), true);

      const unknownChatId = 'oc_cold_unknown_chat_059';
      const fallbackRes = await httpApp.inject({
        method: 'POST',
        url: '/api/feishu/send-file',
        remoteAddress: '127.0.0.1',
        payload: {
          chatId: unknownChatId,
          filePath: 'weekly-pack.zip',
        },
      });
      assert.equal(fallbackRes.statusCode, 200);
      const expectedHash = crypto.createHash('sha1').update(unknownChatId).digest('hex').slice(0, 8);
      const fallbackMdPath = path.join(
        tmpDir,
        'channels',
        'feishu',
        'chats',
        `chat_${expectedHash}`,
        `${dateStr}.md`,
      );
      assert.equal(fs.existsSync(fallbackMdPath), true);
      assert.equal(fs.readFileSync(fallbackMdPath, 'utf8').includes('[文件] weekly-pack.zip'), true);
    } finally {
      await env.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
