/**
 * Stage 6 统一多渠道来源标记与行内全链路实时调试追踪专项单测（#951 + #952）：
 * 1. 行内 `#调试` / `#追踪` / `#trace` / `#debug` 标签检测与剥离、工具调用与 `trace` 事件实时采集、
 *    无裸 Markdown 纯文本调试块拼接落盘、密钥严格脱敏与临时监听器零泄漏；
 * 2. 飞书来源消息（`from: 'feishu:ou_test'` / `ses_feishu_...`）与普通 HTTP 消息写入同一会话时，
 *    校验 `getSessionMessages`、`GET /api/sessions`、`GET /api/sessions/:id` 与 `GET /api/sessions/:id/messages`
 *    准确区分 `channel: 'feishu'` 与 `channel: 'http'` 且 100% 向后兼容既有 `meta` 契约。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import type { ChatRequest } from '../src/Sessions.ts';
import type { ChatAttachment, StoredMessageRecord } from '../src/plugins/agent-core/Bots.ts';
import * as tracePlugin from '../src/plugins/trace/index.ts';
import * as webApiPlugin from '../src/plugins/web-api/index.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/**
 * 构造测试隔离配置 YAML（支持切换 agent-core 或 mock-echo 插件集合）。
 * @param options 令牌、插件列表与模型标识配置对象。
 * @returns 配置 YAML 文本。
 */
function buildUnifiedTestConfigYaml(options: {
  readonly token?: string;               /** 可选远端主鉴权令牌 */
  readonly plugins: readonly string[];   /** 待加载的插件名称列表 */
  readonly model: string;                /** 机器人默认模型标识 */
}): string {
  const pluginLines = options.plugins.map((pluginName) => `  - ${pluginName}`);
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${options.token ?? ''}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: default_files',
    'bots:',
    '  - id: debugbot',
    '    name: 追踪助手',
    `    model: ${options.model}`,
    '    workspace: default',
    '    systemPrompt: 你是负责联调测试的智能体。',
    'plugins:',
    ...pluginLines,
  ].join('\n');
}

void test.describe('Stage 6 统一多渠道来源标记与行内全链路实时调试追踪', () => {
  void test.it(
    '用例 1：#调试 行内标签剥离、工具调用与 trace 事件全链路纯文本追踪附录、密钥脱敏且普通消息不附带追踪块',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-inline-trace-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildUnifiedTestConfigYaml({
          plugins: ['db', 'runtime-tools', 'agent-core'],
          model: 'demo/trace-model',
        }),
        startHttp: false,
      });

      try {
        await jimu.ctx.plugin(tracePlugin);

        //M 注册演示工具，在执行期额外发射一条含敏感字段的自定义 trace/record 事件检验采集与脱敏。
        jimu.ctx.tools.register({
          name: 'lookup_status',
          description: '查询系统运行状态（调试追踪专项单测工具）',
          sessionKinds: ['front'],
          run: (args, session) => {
            jimu.ctx.emit('trace/record', {
              sessionId: session.row.id,
              eventName: 'custom/tool-probe',
              kind: 'custom',
              source: 'Stage6_Unified_Channel_Trace.test.ts',
              facts: {
                toolName: 'lookup_status',
                md5: 'deadbeef1234',
                token: 'tok-should-mask-888',
              },
              snapshot: {
                query: args.query,
              },
            });
            return 'status=healthy';
          },
        });

        const modelSeenUserTexts: string[] = [];
        //M 挂接测试模型处理器：首步触发带敏感参数的工具调用，第二步返回干净答复；普通轮次直接回复。
        jimu.ctx.on('session/before-model', (req: ChatRequest) => {
          const lastMsg = req.messages[req.messages.length - 1];
          if (lastMsg !== undefined && lastMsg.role === 'user') {
            modelSeenUserTexts.push(lastMsg.text);
            if (lastMsg.text.includes('查一下状态')) {
              req.answer = {
                text: '正在查询状态',
                toolCalls: [
                  {
                    id: 'call_lookup_01',
                    name: 'lookup_status',
                    arguments: {
                      query: 'alpha',
                      api_key: 'sk-leak-must-mask-999',
                    },
                  },
                ],
              };
              return;
            }
            req.answer = {
              text: `直答：${lastMsg.text}`,
              toolCalls: [],
            };
            return;
          }

          req.answer = {
            text: '系统状态正常（healthy）。',
            toolCalls: [],
          };
        });

        //M 1a. 发送带 `#调试` 的飞书消息，校验剥离标签、工具调用记录、trace 轨迹、无裸 Markdown 与脱敏。
        const debugSessionId = 'ses_feishu_debug_01';
        const debugResult = await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: debugSessionId,
          from: 'feishu:ou_debug_user',
          text: '#调试 帮我查一下状态',
        });

        assert.equal(debugResult.ok, true);
        assert.equal(debugResult.channel, 'feishu');
        assert.equal(modelSeenUserTexts[0], '帮我查一下状态');
        assert.equal(modelSeenUserTexts[0].includes('#调试'), false);

        assert.equal(debugResult.reply.includes('系统状态正常（healthy）。'), true);
        assert.equal(debugResult.reply.includes('---\n[本轮全链路调试追踪]'), true);
        assert.equal(debugResult.reply.includes('1. 渠道与会话：飞书 (feishu:ou_debug_user)'), true);
        assert.equal(debugResult.reply.includes(debugSessionId), true);
        assert.equal(debugResult.reply.includes('追踪助手 (debugbot)'), true);
        assert.equal(debugResult.reply.includes('demo/trace-model'), true);
        assert.equal(debugResult.reply.includes('系统词MD5:'), true);
        assert.equal(debugResult.reply.includes('#1 lookup_status('), true);
        assert.equal(debugResult.reply.includes('-> 成功'), true);
        assert.equal(debugResult.reply.includes('context-fit/before-model'), true);
        assert.equal(debugResult.reply.includes('custom/tool-probe'), true);
        assert.equal(debugResult.reply.includes('sortedToolNames='), true);
        assert.equal(debugResult.reply.includes('5. 结论摘要：done | 推理步数 2 步 | 本轮耗时'), true);

        //G 安全脱敏与无裸 Markdown 校验：敏感凭证绝不泄露，追踪块中无 ** / ### / 反引号。
        assert.equal(debugResult.reply.includes('sk-leak-must-mask-999'), false);
        assert.equal(debugResult.reply.includes('tok-should-mask-888'), false);
        assert.equal(debugResult.reply.includes('[REDACTED]'), true);
        const traceSectionStart = debugResult.reply.indexOf('---\n[本轮全链路调试追踪]');
        const traceSectionText = debugResult.reply.slice(traceSectionStart);
        assert.equal(traceSectionText.includes('**'), false);
        assert.equal(traceSectionText.includes('###'), false);
        assert.equal(traceSectionText.includes('`'), false);

        //M 持久化校验：sessions.transcript 的 assistant 最终消息与 messages 表均完整保留调试追踪块。
        const storedDebugSession = await jimu.ctx.bots.getSession(debugSessionId);
        assert.notEqual(storedDebugSession, undefined);
        const lastAssistantMsg = storedDebugSession?.transcript[storedDebugSession.transcript.length - 1];
        assert.equal(lastAssistantMsg?.role, 'assistant');
        assert.equal(lastAssistantMsg?.text.includes('[本轮全链路调试追踪]'), true);

        const storedDebugMessages = await jimu.ctx.bots.getSessionMessages(debugSessionId);
        assert.equal(storedDebugMessages.length, 1);
        assert.equal(storedDebugMessages[0].reply.includes('[本轮全链路调试追踪]'), true);

        //M 1b. 普通不带 `#调试` 的消息绝不附带追踪块，且上轮临时监听器已在 finally 中注销。
        const normalResult = await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: debugSessionId,
          from: 'web_user',
          text: '普通问候消息',
        });

        assert.equal(normalResult.ok, true);
        assert.equal(normalResult.reply, '直答：普通问候消息');
        assert.equal(normalResult.reply.includes('[本轮全链路调试追踪]'), false);

        //M 1c. 仅发送 `#debug` 标签时保留原文送模，仍正常附带追踪块且工具调用显示“无”。
        const tagOnlyResult = await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: 'ses_http_tag_only',
          text: '#debug',
        });

        assert.equal(tagOnlyResult.ok, true);
        assert.equal(modelSeenUserTexts[2], '#debug');
        assert.equal(tagOnlyResult.reply.includes('[本轮全链路调试追踪]'), true);
        assert.equal(tagOnlyResult.reply.includes('1. 渠道与会话：HTTP | ses_http_tag_only'), true);
        assert.equal(tagOnlyResult.reply.includes('3. 工具调用明细：无'), true);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 2：同会话混写飞书与 HTTP 消息，校验会话摘要与消息接口准确返回 channel 与 from 区分',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-channel-source-');
      const token = 'stage6-channel-token';
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildUnifiedTestConfigYaml({
          token,
          plugins: ['db', 'runtime-tools', 'mock-echo', 'agent-core'],
          model: 'mock/echo',
        }),
        startHttp: false,
      });

      let httpServer: serverMod.JimuHttpServer | undefined;
      try {
        await jimu.ctx.plugin(webApiPlugin, { sseHeartbeatMs: 200 });
        const serveOptions = checks.resolveServeStartupOptions(
          { host: '127.0.0.1', port: 0 },
          jimu.ctx.resources.config,
        );
        httpServer = new serverMod.JimuHttpServer(serveOptions);
        await jimu.ctx.serial('http/register', httpServer);
        const app = httpServer.getFastify();

        //M 2a. 同一飞书会话先后写入 1 条飞书消息与 1 条 HTTP 消息，验证逐条消息与会话渠道准确区分。
        const mixedSessionId = 'ses_feishu_mixed_01';
        const feishuMsg = await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: mixedSessionId,
          from: 'feishu:ou_test',
          text: '来自飞书的第一条消息',
        });
        const httpInMixedMsg = await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: mixedSessionId,
          from: 'web_boss',
          text: '来自网页端的第二条消息',
        });

        assert.equal(feishuMsg.channel, 'feishu');
        assert.equal(httpInMixedMsg.channel, 'http');

        //M 2b. 再创建 1 个纯 HTTP 会话与 1 个非 ses_feishu_ 前缀但最新消息来自飞书的会话。
        const pureHttpSessionId = 'ses_http_plain_01';
        await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: pureHttpSessionId,
          text: '纯 HTTP 渠道消息',
        });

        const latestFeishuSessionId = 'ses_shared_latest_feishu';
        await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: latestFeishuSessionId,
          from: 'web_user',
          text: '先从网页发起',
        });
        await jimu.ctx.bots.receiveMessage({
          bot: 'debugbot',
          sessionId: latestFeishuSessionId,
          from: 'feishu:ou_latest',
          text: '最新一轮改由飞书续聊',
        });

        //M 2c. 校验 GET /api/sessions 返回的会话摘要 channel 字段与纯 HTTP 会话 meta 零污染。
        const sessionsRes = await app.inject({
          method: 'GET',
          url: '/api/sessions?limit=50',
          remoteAddress: '198.51.100.21',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(sessionsRes.statusCode, 200);
        const sessionsJson = sessionsRes.json<{
          readonly ok: boolean;
          readonly sessions: ReadonlyArray<{ readonly id: string; readonly channel: string }>;
        }>();
        assert.equal(sessionsJson.ok, true);

        const mixedSummary = sessionsJson.sessions.find((entry) => entry.id === mixedSessionId);
        const pureHttpSummary = sessionsJson.sessions.find((entry) => entry.id === pureHttpSessionId);
        const latestFeishuSummary = sessionsJson.sessions.find((entry) => entry.id === latestFeishuSessionId);
        assert.equal(mixedSummary?.channel, 'feishu');
        assert.equal(pureHttpSummary?.channel, 'http');
        assert.equal(latestFeishuSummary?.channel, 'feishu');

        //M 2d. 校验 GET /api/sessions/:id/messages（含 SEC-01 鉴权拦截与多渠道逐条字段）。
        const unauthMsgsRes = await app.inject({
          method: 'GET',
          url: `/api/sessions/${mixedSessionId}/messages`,
          remoteAddress: '198.51.100.21',
        });
        assert.equal(unauthMsgsRes.statusCode, 401);

        const mixedMsgsRes = await app.inject({
          method: 'GET',
          url: `/api/sessions/${mixedSessionId}/messages`,
          remoteAddress: '198.51.100.21',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(mixedMsgsRes.statusCode, 200);
        const mixedMsgsJson = mixedMsgsRes.json<{
          readonly ok: boolean;
          readonly sessionId: string;
          readonly channel: string;
          readonly count: number;
          readonly messages: readonly StoredMessageRecord[];
        }>();
        assert.equal(mixedMsgsJson.ok, true);
        assert.equal(mixedMsgsJson.sessionId, mixedSessionId);
        assert.equal(mixedMsgsJson.channel, 'feishu');
        assert.equal(mixedMsgsJson.count, 2);
        assert.equal(mixedMsgsJson.messages[0].channel, 'feishu');
        assert.equal(mixedMsgsJson.messages[0].from, 'feishu:ou_test');
        assert.equal(mixedMsgsJson.messages[1].channel, 'http');
        assert.equal(mixedMsgsJson.messages[1].from, 'web_boss');

        //M 2e. 校验 GET /api/sessions/:id 完整轨迹中每条 user 消息自带 channel 与 from，且纯 HTTP 会话 meta 为 {}。
        const mixedDetailRes = await app.inject({
          method: 'GET',
          url: `/api/sessions/${mixedSessionId}`,
        });
        assert.equal(mixedDetailRes.statusCode, 200);
        const mixedDetailJson = mixedDetailRes.json<{
          readonly ok: boolean;
          readonly session: {
            readonly channel: string;
            readonly transcript: ReadonlyArray<{
              readonly role: string;
              readonly channel?: string;
              readonly from?: string;
            }>;
          };
        }>();
        assert.equal(mixedDetailJson.session.channel, 'feishu');
        const userTranscriptMsgs = mixedDetailJson.session.transcript.filter((msg) => msg.role === 'user');
        assert.equal(userTranscriptMsgs.length, 2);
        assert.equal(userTranscriptMsgs[0].channel, 'feishu');
        assert.equal(userTranscriptMsgs[0].from, 'feishu:ou_test');
        assert.equal(userTranscriptMsgs[1].channel, 'http');
        assert.equal(userTranscriptMsgs[1].from, 'web_boss');

        const pureHttpDetail = await jimu.ctx.bots.getSession(pureHttpSessionId);
        assert.equal(pureHttpDetail?.channel, 'http');
        assert.equal(pureHttpDetail?.meta.channel, undefined);
        assert.equal(pureHttpDetail?.meta.from, undefined);

        const missingMsgsRes = await app.inject({
          method: 'GET',
          url: '/api/sessions/ses_missing_channel_404/messages',
        });
        assert.equal(missingMsgsRes.statusCode, 404);
      } finally {
        if (httpServer !== undefined) {
          await httpServer.close();
        }
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 3：POST /api/message 支持单轮 model 覆盖与图片/文本附件持久化（含拦截非法 data:image/svg+xml）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-model-attach-');
      const token = 'stage6-attach-token';
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildUnifiedTestConfigYaml({
          token,
          plugins: ['db', 'runtime-tools', 'agent-core'],
          model: 'demo/default-model',
        }),
        startHttp: false,
      });

      let httpServer: serverMod.JimuHttpServer | undefined;
      try {
        await jimu.ctx.plugin(webApiPlugin, { sseHeartbeatMs: 200 });
        const serveOptions = checks.resolveServeStartupOptions(
          { host: '127.0.0.1', port: 0 },
          jimu.ctx.resources.config,
        );
        httpServer = new serverMod.JimuHttpServer(serveOptions);
        await jimu.ctx.serial('http/register', httpServer);
        const app = httpServer.getFastify();

        const capturedModels: string[] = [];
        const capturedSystems: string[] = [];
        const capturedUserTexts: string[] = [];
        jimu.ctx.on('session/before-model', (req: ChatRequest) => {
          capturedModels.push(req.model);
          capturedSystems.push(req.system.join('\n\n'));
          const lastMsg = req.messages[req.messages.length - 1];
          if (lastMsg !== undefined && lastMsg.role === 'user') {
            capturedUserTexts.push(lastMsg.text);
          }
          req.answer = {
            text: `已收到模型=${req.model}`,
            toolCalls: [],
          };
        });

        //G 3a. 严防 SVG XSS：非法 data:image/svg+xml 附件在入口即返回 400 且绝不送模。
        const svgRejectRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: '198.51.100.31',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            bot: 'debugbot',
            text: '尝试注入 SVG',
            attachments: [
              {
                id: 'att_svg_bad',
                name: 'evil.svg',
                mimeType: 'image/svg+xml',
                size: 48,
                kind: 'image',
                dataUrl: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
              },
            ],
          },
        });
        assert.equal(svgRejectRes.statusCode, 400);
        const svgRejectJson = svgRejectRes.json<{ readonly ok: boolean; readonly error: string }>();
        assert.equal(svgRejectJson.ok, false);
        assert.equal(svgRejectJson.error.includes('不安全'), true);
        assert.equal(capturedModels.length, 0);

        //M 3b. 单轮 model 覆盖 + 合法 PNG 图片与文本文件附件 + #调试 追踪校验。
        const validPngDataUrl =
          'data:image/png;base64,'
          + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        const targetSessionId = 'ses_http_model_attach_01';
        const overrideModel = 'magpie/workbuddy/hy4free';
        const sendRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: '198.51.100.31',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            bot: 'debugbot',
            sessionId: targetSessionId,
            from: 'web_boss',
            model: overrideModel,
            text: '#调试 请结合附件分析配置',
            attachments: [
              {
                id: 'att_img_01',
                name: 'screen.png',
                mimeType: 'image/png',
                size: 68,
                kind: 'image',
                dataUrl: validPngDataUrl,
              },
              {
                id: 'att_txt_01',
                name: 'config.txt',
                mimeType: 'text/plain',
                size: 32,
                kind: 'file',
                textPreview: 'timeout=30s\nmode=strict',
              },
            ],
          },
        });
        assert.equal(sendRes.statusCode, 200);
        const sendJson = sendRes.json<{
          readonly ok: boolean;
          readonly sessionId: string;
          readonly reply: string;
        }>();
        assert.equal(sendJson.ok, true);
        assert.equal(sendJson.sessionId, targetSessionId);
        assert.equal(capturedModels[0], overrideModel);
        assert.equal(capturedSystems[0].includes(`- 当前运行模型：${overrideModel}`), true);
        assert.equal(capturedUserTexts[0].includes('[附件文件：config.txt]\ntimeout=30s\nmode=strict'), true);
        assert.equal(capturedUserTexts[0].includes('[用户附带图片：screen.png (image/png, 68 bytes)]'), true);
        assert.equal(sendJson.reply.includes('[本轮全链路调试追踪]'), true);
        assert.equal(sendJson.reply.includes(overrideModel), true);

        //M 3c. GET /api/sessions/:id 完整回显持久化于 transcript_json 中的 attachments（零 DB 迁移）。
        const detailRes = await app.inject({
          method: 'GET',
          url: `/api/sessions/${targetSessionId}`,
          remoteAddress: '198.51.100.31',
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(detailRes.statusCode, 200);
        const detailJson = detailRes.json<{
          readonly ok: boolean;
          readonly session: {
            readonly model: string;
            readonly transcript: ReadonlyArray<{
              readonly role: string;
              readonly text: string;
              readonly attachments?: readonly ChatAttachment[];
            }>;
          };
        }>();
        assert.equal(detailJson.ok, true);
        assert.equal(detailJson.session.model, overrideModel);
        const persistedUserMsg = detailJson.session.transcript.find((entry) => entry.role === 'user');
        assert.notEqual(persistedUserMsg, undefined);
        assert.equal(persistedUserMsg?.attachments?.length, 2);
        assert.equal(persistedUserMsg?.attachments?.[0].id, 'att_img_01');
        assert.equal(persistedUserMsg?.attachments?.[0].kind, 'image');
        assert.equal(persistedUserMsg?.attachments?.[0].dataUrl, validPngDataUrl);
        assert.equal(persistedUserMsg?.attachments?.[1].id, 'att_txt_01');
        assert.equal(persistedUserMsg?.attachments?.[1].kind, 'file');
        assert.equal(persistedUserMsg?.attachments?.[1].textPreview, 'timeout=30s\nmode=strict');

        //M 3d. 续聊不传 model 时自动回退机器人默认模型，且允许 text 为空串但携带附件自动补全提示。
        const attachOnlyRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: '198.51.100.31',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            bot: 'debugbot',
            sessionId: targetSessionId,
            text: '',
            attachments: [
              {
                id: 'att_only_02',
                name: 'notes.md',
                mimeType: 'text/markdown',
                size: 18,
                kind: 'file',
                textPreview: '仅附件无正文内容',
              },
            ],
          },
        });
        assert.equal(attachOnlyRes.statusCode, 200);
        assert.equal(capturedModels[1], 'demo/default-model');
        assert.equal(capturedUserTexts[1].includes('用户发送了 1 个附件，请结合附件内容回复。'), true);
        assert.equal(capturedUserTexts[1].includes('[附件文件：notes.md]\n仅附件无正文内容'), true);

        //G 3e. text 与 attachments 均为空时仍按 400 拒绝。
        const emptyBothRes = await app.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: '198.51.100.31',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            bot: 'debugbot',
            text: '   ',
            attachments: [],
          },
        });
        assert.equal(emptyBothRes.statusCode, 400);
      } finally {
        if (httpServer !== undefined) {
          await httpServer.close();
        }
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
