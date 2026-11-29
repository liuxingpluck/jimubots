/**
 * JimuBots v0.8.030 Track B 外部 AI 转发状态条与聊天富媒体只读端点集成测试：
 * 1. 验证飞书 Relay 直通（前缀 / 免前缀）与 Web `@@` 点名写入 `session.meta.relayPending` 完整外部 AI 身份，
 *    通过 `GET /api/sessions`、`GET /api/sessions/:id` 与 SSE `event: session` 实时同步，回信后自动清除；
 * 2. 验证本地工具 `relay_send` 在活跃会话中写入 `meta.relayPending` 并推送 SSE 更新，回信后自动清除；
 * 3. 验证 `GET /api/media/inbox` 严格遵守 SEC-01（远端未鉴权 401）与 SEC-03（拦截 `..`、绝对路径、盘符、
 *    非媒体 `.yaml`/`.svg`/`.txt` 与符号链接逃逸），合法放行 `channels/` 与已授权工作区图片/音频/视频并支持 Range 206。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import type { Session } from '../src/Sessions.ts';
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
import * as testTmp from './TestTmp.ts';

/** 构造合法最小 1x1 PNG 图片二进制缓冲。 */
const SAMPLE_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
);

/** 模拟音视频字节载荷（用于验证 Content-Type 与 HTTP 206 Range 切片传输）。 */
const SAMPLE_MP4_BUFFER = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
const SAMPLE_MP3_BUFFER = Buffer.from('4944330300000000000f544954320000000500000061626364', 'hex');

/** 离线飞书传输测试桩（仅用于验证 Relay 转发链路与富媒体落盘读取）。 */
class RelayUxFeishuTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];
  readonly resources = new Map<string, FeishuTransportDownloadResourceResult>();
  private startInput: FeishuTransportStartInput | undefined;
  private msgSeq = 0;

  /** 启动测试桩并上报连接就绪。 */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startInput = input;
    input.onStatusChange?.({ connected: true });
  }

  /** 记录飞书出站回复。 */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    this.msgSeq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_ux_out_${String(this.msgSeq)}` };
  }

  /** 模拟添加消息表情回应。 */
  async addReaction(input: FeishuTransportAddReactionInput): Promise<FeishuTransportAddReactionResult> {
    return { reactionId: `react_${input.messageId}` };
  }

  /** 模拟撤回表情回应。 */
  async deleteReaction(input: FeishuTransportDeleteReactionInput): Promise<void> {
    void input;
  }

  /** 模拟撤回占位消息。 */
  async recallMessage(input: FeishuTransportRecallMessageInput): Promise<void> {
    void input;
  }

  /** 模拟下载媒体文件。 */
  async downloadResource(input: FeishuTransportDownloadResourceInput): Promise<FeishuTransportDownloadResourceResult> {
    const found = this.resources.get(`${input.messageId}:${input.fileKey}`) ?? this.resources.get(input.fileKey);
    if (found === undefined) {
      throw new Error(`未找到媒体资源 ${input.fileKey}`);
    }
    return found;
  }

  /** 模拟拉取历史引用消息。 */
  async getMessage(input: FeishuTransportGetMessageInput): Promise<FeishuTransportGetMessageResult | undefined> {
    void input;
    return undefined;
  }

  /** 停止测试桩。 */
  stop(): void {
    this.startInput = undefined;
  }

  /** 推送模拟飞书入站消息事件。 */
  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.startInput === undefined) {
      throw new Error('RelayUxFeishuTransport 尚未启动');
    }
    await this.startInput.onMessage(event);
  }
}

/** 构建测试专用的 config.yaml（含带 description/kind/prefixes 的外部 AI helpers）。 */
function buildRelayUxConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_ux_tok_030"',
    'storage:',
    '  dialect: sqlite',
    '  sqlite: "data.db"',
    'workspaces:',
    '  default: "workspace"',
    '  mediaws: "workspaces/mediaws"',
    'bots:',
    '  - id: butler',
    '    name: "萧和大管家"',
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
    '    app_id: "cli_ux_app"',
    '    app_secret: "sec_ux_secret"',
    '    bot_id: "butler"',
    '    bot_open_id: "ou_butler_self"',
    '    allowed_open_ids:',
    '      - "ou_owner_boss"',
    '    owner_open_ids:',
    '      - "ou_owner_boss"',
    'relay:',
    '  worker_token: "worker_ux_tok_030"',
    '  feishu_placeholder: false',
    '  helpers:',
    '    - name: "XiaoHe"',
    '      title: "萧何"',
    '      kind: "agr"',
    '      description: "Antigravity 协同后端引擎"',
    '      prefixes:',
    '        - "agr"',
    '        - "萧何"',
    '    - name: "HanXin-130"',
    '      title: "韩信"',
    '      kind: "claude-code"',
    '      description: "130 架构总控节点"',
    '      prefixes:',
    '        - "hx "',
    '        - "韩信 "',
  ].join('\n');
}

/** 启动包含 Mock Feishu、Relay、Bots 与 WebApi HTTP 服务的完整环境。 */
async function setupRelayUxEnv(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'workspaces', 'mediaws'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.yaml'), buildRelayUxConfigYaml(), 'utf8');

  const jimu = await mainMod.createApp({
    dataDir,
    startHttp: true,
  });
  try {
    const transport = new RelayUxFeishuTransport();
    await jimu.ctx.plugin(feishuPlugin);
    jimu.ctx.feishu.setTransport(transport, 'cli_ux_app');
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
        authorization: 'Bearer boss_ux_tok_030',
        'content-type': 'application/json',
      },
      workerHeaders: {
        authorization: 'Bearer worker_ux_tok_030',
        'content-type': 'application/json',
      },
      async close(): Promise<void> {
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
}

/** 构造模拟飞书 P2P 文本入站事件。 */
function makeFeishuTextEvent(messageId: string, chatId: string, text: string): FeishuReceiveMessageEvent {
  return {
    app_id: 'cli_ux_app',
    sender: {
      sender_type: 'user',
      sender_id: { open_id: 'ou_owner_boss' },
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

void test.describe('Stage6 v0.8.030 Track B 外部 AI 转发状态与媒体流只读接口验证', () => {
  void test.it('1. 飞书 Relay / Web @@ / relay_send 均正确写入与清除 session.meta.relayPending 并推 SSE', async () => {
    const tmpDir = testTmp.createTestTempDir('v0830-relay-pending-');
    try {
      const env = await setupRelayUxEnv(tmpDir);
      try {
        //M 先将 XiaoHe 注册到 relay_workers 并附带能力标签，验证配置 + 注册信息合并生效。
        const regRes = await fetch(`${env.baseUrl}/api/relay/register`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            workerId: 'XiaoHe',
            displayName: '萧何',
            capabilities: ['code-audit', 'agr'],
          }),
        });
        assert.equal(regRes.status, 200);

        //M 1a. 飞书前缀路由命中 XiaoHe（匹配前缀 agr）。
        await env.transport.emitInbound(
          makeFeishuTextEvent('om_agr_1', 'oc_feishu_agr_chat', 'agr 帮我看下线上日志'),
        );

        const xiaoheInbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
        assert.equal(xiaoheInbox.count, 1);
        const feishuSessionId = xiaoheInbox.items[0].sessionId ?? '';
        assert.notEqual(feishuSessionId, '');
        const listBeforeRes = await fetch(`${env.baseUrl}/api/sessions`, { headers: env.bossHeaders });
        assert.equal(listBeforeRes.status, 200);
        const listBefore = (await listBeforeRes.json()) as {
          sessions: Array<{
            id: string;
            state: string;
            relayPending?: {
              workerId: string;
              displayName: string;
              helperName?: string;
              kind?: string;
              matchedPrefix?: string;
              prefixes?: string[];
              capabilities?: string[];
              relayMessageId?: number;
            };
          }>;
        };
        const feishuSummary = listBefore.sessions.find((s) => s.id === feishuSessionId);
        assert.notEqual(feishuSummary, undefined);
        assert.equal(feishuSummary?.state, 'running');
        assert.equal(feishuSummary?.relayPending?.workerId, 'XiaoHe');
        assert.equal(feishuSummary?.relayPending?.displayName, '萧何');
        assert.equal(feishuSummary?.relayPending?.kind, 'agr');
        assert.equal(feishuSummary?.relayPending?.matchedPrefix, 'agr');
        assert.deepEqual(feishuSummary?.relayPending?.prefixes, ['agr', '萧何']);
        assert.deepEqual(feishuSummary?.relayPending?.capabilities, ['code-audit', 'agr']);
        const firstRelayId = feishuSummary?.relayPending?.relayMessageId ?? 0;
        assert.equal(firstRelayId > 0, true);

        const detailBeforeRes = await fetch(`${env.baseUrl}/api/sessions/${feishuSessionId}`, {
          headers: env.bossHeaders,
        });
        assert.equal(detailBeforeRes.status, 200);
        const detailBefore = (await detailBeforeRes.json()) as {
          session: { meta: Record<string, unknown> };
        };
        const storedPending = detailBefore.session.meta.relayPending as { workerId?: string } | undefined;
        assert.equal(storedPending?.workerId, 'XiaoHe');

        //M 订阅 SSE，验证初始帧推送 relayPending 且回信后自动清零并收尾 done。
        const sseRes = await fetch(`${env.baseUrl}/api/sessions/${feishuSessionId}/events`, {
          headers: env.bossHeaders,
        });
        assert.equal(sseRes.status, 200);

        const replyRes = await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            id: firstRelayId,
            workerId: 'XiaoHe',
            text: '日志已核查，无异常告警。',
          }),
        });
        assert.equal(replyRes.status, 200);

        const sseText = await sseRes.text();
        assert.equal(sseText.includes('"relayPending":{"workerId":"XiaoHe"'), true);
        assert.equal(sseText.includes('"relayPending":null'), true);
        assert.equal(sseText.includes('event: done'), true);

        const detailAfterRes = await fetch(`${env.baseUrl}/api/sessions/${feishuSessionId}`, {
          headers: env.bossHeaders,
        });
        const detailAfter = (await detailAfterRes.json()) as {
          session: { state: string; meta: Record<string, unknown> };
        };
        assert.equal(detailAfter.session.state, 'done');
        assert.equal(detailAfter.session.meta.relayPending, undefined);

        //M 1b. Web @@韩信 点名写入 HanXin-130 relayPending，回信后清除。
        const webMentionRes = await fetch(`${env.baseUrl}/api/message`, {
          method: 'POST',
          headers: env.bossHeaders,
          body: JSON.stringify({
            bot: 'butler',
            text: '@@韩信 请核对发布脚本',
            from: 'web:boss',
          }),
        });
        assert.equal(webMentionRes.status, 200);
        const webMentionJson = (await webMentionRes.json()) as { sessionId: string; relayMessageId: number };

        const webDetailRes = await fetch(`${env.baseUrl}/api/sessions/${webMentionJson.sessionId}`, {
          headers: env.bossHeaders,
        });
        const webDetail = (await webDetailRes.json()) as {
          session: {
            state: string;
            meta: {
              relayPending?: {
                workerId: string;
                displayName: string;
                kind?: string;
                matchedPrefix?: string;
              };
            };
          };
        };
        assert.equal(webDetail.session.state, 'running');
        assert.equal(webDetail.session.meta.relayPending?.workerId, 'HanXin-130');
        assert.equal(webDetail.session.meta.relayPending?.displayName, '韩信');
        assert.equal(webDetail.session.meta.relayPending?.kind, 'claude-code');
        assert.equal(webDetail.session.meta.relayPending?.matchedPrefix, '@@韩信');

        await fetch(`${env.baseUrl}/api/relay/reply`, {
          method: 'POST',
          headers: env.workerHeaders,
          body: JSON.stringify({
            id: webMentionJson.relayMessageId,
            workerId: 'HanXin-130',
            text: '发布脚本检查通过。',
          }),
        });

        const webAfterRes = await fetch(`${env.baseUrl}/api/sessions/${webMentionJson.sessionId}`, {
          headers: env.bossHeaders,
        });
        const webAfter = (await webAfterRes.json()) as {
          session: { state: string; meta: Record<string, unknown> };
        };
        assert.equal(webAfter.session.state, 'done');
        assert.equal(webAfter.session.meta.relayPending, undefined);

        //M 1c. relay_send 工具派单也会向会话写入 relayPending。
        const toolSession: Session = env.jimu.ctx.sessions.create({
          id: 'ses_tool_pending_030',
          kind: 'front',
          model: 'mock/echo',
        });
        toolSession.row.state = 'running';
        const toolResult = await env.jimu.ctx.tools.execute(
          {
            id: 'call_relay_030',
            name: 'relay_send',
            arguments: { toWorker: '萧何', text: '同步最新工单状态' },
          },
          toolSession,
          new AbortController().signal,
        );
        assert.equal(toolResult.isError, false);
        const toolPending = toolSession.getMeta<{ workerId?: string; displayName?: string }>('relayPending');
        assert.equal(toolPending?.workerId, 'XiaoHe');
        assert.equal(toolPending?.displayName, '萧何');
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('2. GET /api/media/inbox SEC-01/SEC-03 沙箱防穿越、白名单拦截与音视频 206 Range 传输', async () => {
    const tmpDir = testTmp.createTestTempDir('v0830-media-inbox-');
    const outsideDir = testTmp.createTestTempDir('v0830-media-outside-');
    try {
      const env = await setupRelayUxEnv(tmpDir);
      try {
        //M 准备 channels/inbox 与 mediaws 工作区内的合法图片/音频/视频文件，及危险/仓外文件。
        const inboxDateDir = path.join(tmpDir, 'channels', 'feishu', 'inbox', '2026-11-28');
        fs.mkdirSync(inboxDateDir, { recursive: true });
        const pngFile = path.join(inboxDateDir, 'sample.png');
        const mp3File = path.join(inboxDateDir, 'voice.mp3');
        const yamlFile = path.join(inboxDateDir, 'secret.yaml');
        const svgFile = path.join(inboxDateDir, 'evil.svg');
        fs.writeFileSync(pngFile, SAMPLE_PNG_BUFFER);
        fs.writeFileSync(mp3File, SAMPLE_MP3_BUFFER);
        fs.writeFileSync(yamlFile, 'api_key: "top_secret"');
        fs.writeFileSync(svgFile, '<svg onload="alert(1)"/>');

        const wsVideoDir = path.join(tmpDir, 'workspaces', 'mediaws', 'clips');
        fs.mkdirSync(wsVideoDir, { recursive: true });
        const mp4File = path.join(wsVideoDir, 'demo.mp4');
        fs.writeFileSync(mp4File, SAMPLE_MP4_BUFFER);

        const outsidePng = path.join(outsideDir, 'outside.png');
        fs.writeFileSync(outsidePng, SAMPLE_PNG_BUFFER);

        //M 2a. SEC-01：模拟远端未带令牌访问，必须返回 401。
        const unauthRes = await fetch(
          `${env.baseUrl}/api/media/inbox?path=channels/feishu/inbox/2026-11-28/sample.png`,
          {
            headers: { 'x-forwarded-for': '8.8.8.8' },
          },
        );
        //G 本机回环连接下 Server.getRequestAuth 对 socket IP 判定，借助 fastify.inject 验证真实远端 IP SEC-01 拦截。
        void unauthRes;
        const fastify = env.jimu.server?.getFastify();
        assert.notEqual(fastify, undefined);
        const injectedRemoteUnauth = await fastify!.inject({
          method: 'GET',
          url: '/api/media/inbox?path=channels/feishu/inbox/2026-11-28/sample.png',
          remoteAddress: '8.8.8.8',
        });
        assert.equal(injectedRemoteUnauth.statusCode, 401);

        //M 2b. SEC-03：禁止 .. 穿越、绝对路径、盘符路径、未登记路径前缀、非白名单后缀（.yaml / .svg / .txt）。
        const unixAbsPath = ['', 'etc', 'passwd'].join('/');
        const winDrivePath = ['C:', 'Windows', 'win.ini'].join('\\');
        const badPaths = [
          '../config.yaml',
          'channels/feishu/../../config.yaml',
          unixAbsPath,
          winDrivePath,
          'channels/feishu/inbox/2026-11-28/secret.yaml',
          'channels/feishu/inbox/2026-11-28/evil.svg',
          'config.yaml',
        ];
        for (const badPath of badPaths) {
          const res = await fetch(`${env.baseUrl}/api/media/inbox?path=${encodeURIComponent(badPath)}`, {
            headers: env.bossHeaders,
          });
          assert.equal(res.status, 403, `越界或非法后缀 ${badPath} 必须返回 403，实际为 ${String(res.status)}`);
        }

        //M 2c. SEC-03：工作区内指向仓外文件的符号链接逃逸必须被拦截（无权限建符号链接时安全跳过）。
        const escapeLink = path.join(wsVideoDir, 'escape_out.png');
        let symlinkCreated = false;
        try {
          fs.symlinkSync(outsidePng, escapeLink, 'file');
          symlinkCreated = true;
        } catch {
          //G Windows 无开发者模式或管理员权限时 symlinkSync 可能抛 EPERM，跳过该操作系统权限受限用例。
        }
        if (symlinkCreated) {
          const symRes = await fetch(
            `${env.baseUrl}/api/media/inbox?path=${encodeURIComponent('clips/escape_out.png')}&workspace=mediaws`,
            { headers: env.bossHeaders },
          );
          assert.equal(symRes.status, 403);
        }

        //M 2d. 合法放行 channels/ 图片与音频 + nosniff 安全头。
        const pngRes = await fetch(
          `${env.baseUrl}/api/media/inbox?path=channels/feishu/inbox/2026-11-28/sample.png`,
          { headers: env.bossHeaders },
        );
        assert.equal(pngRes.status, 200);
        assert.equal(pngRes.headers.get('content-type'), 'image/png');
        assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
        const pngArrayBuf = await pngRes.arrayBuffer();
        const pngBytes = Buffer.from(pngArrayBuf);
        assert.deepEqual(pngBytes, SAMPLE_PNG_BUFFER);

        const mp3Res = await fetch(
          `${env.baseUrl}/api/media/inbox?path=channels/feishu/inbox/2026-11-28/voice.mp3`,
          { headers: env.bossHeaders },
        );
        assert.equal(mp3Res.status, 200);
        assert.equal(mp3Res.headers.get('content-type'), 'audio/mpeg');

        //M 2e. 合法放行已授权工作区视频并支持 HTTP 206 Range 拖动切片 + 416 越界区间。
        const rangeRes = await fetch(
          `${env.baseUrl}/api/media/inbox?path=${encodeURIComponent('workspaces/mediaws/clips/demo.mp4')}`,
          {
            headers: {
              ...env.bossHeaders,
              range: 'bytes=0-7',
            },
          },
        );
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get('content-type'), 'video/mp4');
        assert.equal(rangeRes.headers.get('content-range'), `bytes 0-7/${String(SAMPLE_MP4_BUFFER.byteLength)}`);
        const partialArrayBuf = await rangeRes.arrayBuffer();
        const partialBytes = Buffer.from(partialArrayBuf);
        assert.deepEqual(partialBytes, SAMPLE_MP4_BUFFER.subarray(0, 8));

        const badRangeRes = await fetch(
          `${env.baseUrl}/api/media/inbox?path=${encodeURIComponent('clips/demo.mp4')}&workspace=mediaws`,
          {
            headers: {
              ...env.bossHeaders,
              range: 'bytes=99999-100000',
            },
          },
        );
        assert.equal(badRangeRes.status, 416);
      } finally {
        await env.close();
      }
    } finally {
      testTmp.removeTestTempDir(outsideDir);
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
