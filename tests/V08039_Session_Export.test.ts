/**
 * v0.8.039 Track B 会话一键导出 Obsidian Markdown 与 SEC-01 权限隔离专项验收单测：
 * 1. 纯函数 `formatSessionAsMarkdown`：YAML Frontmatter 换行/引号转义防注入、SEC-02 凭据脱敏、
 *    多轮 user/assistant/system 对话与超长工具输出 `<details>` 折叠、空会话渲染及安全文件名清洗；
 * 2. `GET /api/sessions/:id/export`：`?format=md`（默认）与 `?format=json` 精确响应头与正文，非法 `format=xml` 返回 400；
 * 3. SEC-01 鉴权与会话隔离边界：匿名 401、guest/worker_relay 403、member 导出 peer_* / guest / 未授权工作区 /
 *    他人会话 403、本人授权会话 200、不存在会话 404；
 * 4. 前端 `parseExportFilenameFromHeader` 与 `exportSessionMarkdown` 认证头、Blob 下载与 `URL.revokeObjectURL` 清理。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import type {} from '../src/plugins/agent-core/index.ts';
import type {} from '../src/plugins/auth/index.ts';
import * as sessionExport from '../src/plugins/web-api/SessionExport.ts';
import type {} from '../src/plugins/web-api/index.ts';
import * as webApiClient from '../web/Api.ts';
import * as testTmp from './TestTmp.ts';

/** 隔离 HTTP 测试环境句柄。 */
interface ExportHttpTestEnv {
  readonly jimu: mainMod.JimuApp;               /** Cordis 主应用实例 */
  readonly httpServer: serverMod.JimuHttpServer; /** Fastify HTTP 服务实例 */
  close(): Promise<void>;                        /** 优雅关闭与清理句柄 */
}

/**
 * 构建带 auth + agent-core + web-api 的离线隔离 HTTP 测试环境。
 * @param input 临时数据目录与 YAML 配置（`#783` 单对象入参）。
 * @returns 已挂载路由的测试环境。
 */
async function createExportTestEnv(input: {
  readonly dataDir: string;       /** 临时隔离数据目录 */
  readonly configYaml: string;    /** config.yaml 原文 */
}): Promise<ExportHttpTestEnv> {
  fs.writeFileSync(path.join(input.dataDir, 'config.yaml'), input.configYaml, 'utf8');
  const jimu = await mainMod.createApp({
    dataDir: input.dataDir,
    configYaml: input.configYaml,
    startHttp: false,
  });

  try {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    return {
      jimu,
      httpServer,
      async close(): Promise<void> {
        await httpServer.close();
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
}

void test.describe('v0.8.039 Track B 会话导出 Obsidian Markdown 与权限隔离验收', () => {
  void test.it('1. formatSessionAsMarkdown：YAML 防注入、凭据脱敏、多轮对话折叠与空会话渲染', () => {
    const fixedExportedAt = '2026-11-28T08:30:00.000Z';
    const longToolOutput = [
      'Line 01: stdout prefix with ```nested fence```',
      'Line 02: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload',
      'Line 03: api_key="sk-live-1234567890abcdef"',
      'Line 04: ' + 'A'.repeat(160),
      'Line 05: ' + 'B'.repeat(160),
      'Line 06: end of log',
    ].join('\n');

    const markdown = sessionExport.formatSessionAsMarkdown({
      exportedAt: fixedExportedAt,
      session: {
        id: 'ses_export_01',
        title: '需求讨论 "双引号" \\反斜杠\n---\ninjected_key: true\r\n附带 sk-testsecret9876543210',
        botId: 'coder',
        botName: '代码助手 "Alpha"\n换行',
        workspace: 'alpha-proj',
        model: 'mock/echo',
        state: 'done',
        kind: 'front',
        transcript: [
          {
            role: 'system',
            text: '系统上下文初始化完成，禁止泄露 token=super-secret-value-001',
            timestamp: Date.parse('2026-11-28T08:00:00.000Z'),
          },
          {
            role: 'user',
            text: '请排查鉴权问题，测试密钥 sk-abcd1234efgh5678 与 Bearer top-secret-bearer-token',
            timestamp: Date.parse('2026-11-28T08:01:00.000Z'),
          },
          {
            role: 'assistant',
            text: '好的，我先运行日志排查工具。',
            toolCalls: [
              {
                id: 'call_log_1',
                name: 'read_logs',
                arguments: {
                  path: 'logs/app.log',
                  api_key: 'should-be-masked-key',
                },
              },
            ],
            timestamp: Date.parse('2026-11-28T08:01:05.000Z'),
          },
          {
            role: 'toolResult',
            toolCallId: 'call_log_1',
            text: longToolOutput,
            isError: false,
            timestamp: Date.parse('2026-11-28T08:01:06.000Z'),
          },
          {
            role: 'assistant',
            text: '排查完成：已脱敏定位问题并修复。',
            timestamp: Date.parse('2026-11-28T08:01:10.000Z'),
          },
        ],
      },
    });

    //M 校验 YAML Frontmatter 完整性与防换行/引号注入。
    const fmMatch = /^---\n([\s\S]*?)\n---\n/u.exec(markdown);
    assert.ok(fmMatch !== null, '应包含标准 YAML Frontmatter');
    const fmBlock = fmMatch[1] ?? '';
    const fmLines = fmBlock.split('\n');
    assert.equal(fmLines.some((line) => line.startsWith('injected_key:')), false, '禁止换行注入出新的 YAML 键');
    assert.ok(fmBlock.includes('session_id: "ses_export_01"'));
    assert.ok(fmBlock.includes('workspace: "alpha-proj"'));
    assert.ok(fmBlock.includes(`exported_at: "${fixedExportedAt}"`));
    assert.ok(fmBlock.includes('message_count: 5'));
    assert.ok(fmBlock.includes('\\"双引号\\"'));
    assert.ok(fmBlock.includes('\\\\反斜杠'));

    //M 校验 SEC-02 凭据全量脱敏（正文、标题、工具参数、工具输出均不得出现明文密钥）。
    assert.equal(markdown.includes('sk-testsecret9876543210'), false);
    assert.equal(markdown.includes('sk-abcd1234efgh5678'), false);
    assert.equal(markdown.includes('top-secret-bearer-token'), false);
    assert.equal(markdown.includes('super-secret-value-001'), false);
    assert.equal(markdown.includes('should-be-masked-key'), false);
    assert.equal(markdown.includes('eyJhbGciOiJIUzI1NiJ9.secretpayload'), false);
    assert.equal(markdown.includes('sk-live-1234567890abcdef'), false);

    //M 校验三类对话角色标题 + ISO 时间戳 + 超长工具输出 `<details>` 折叠摘要。
    assert.ok(markdown.includes('## 系统 · 2026-11-28T08:00:00.000Z'));
    assert.ok(markdown.includes('## 用户 · 2026-11-28T08:01:00.000Z'));
    assert.ok(markdown.includes('## 助手 · 2026-11-28T08:01:10.000Z'));
    assert.ok(markdown.includes('<details>'));
    assert.ok(markdown.includes('<summary>工具输出：read_logs（成功'));
    assert.ok(markdown.includes('````text'), '嵌套反引号应自动升级围栏长度避免提前闭合');

    //M 校验空会话优雅渲染。
    const emptyMd = sessionExport.formatSessionAsMarkdown({
      exportedAt: fixedExportedAt,
      session: {
        id: 'ses_empty_01',
        botId: 'echo',
        botName: '回声助手',
        workspace: 'default',
        transcript: [],
      },
    });
    assert.ok(emptyMd.includes('session_id: "ses_empty_01"'));
    assert.ok(emptyMd.includes('message_count: 0'));
    assert.ok(emptyMd.includes('该会话暂无对话消息记录'));

    //M 校验 YAML 转义辅助与文件名清洗（防响应头注入）。
    assert.equal(sessionExport.escapeYamlDoubleQuoted('a\nb"c\\d\r\t'), '"a\\nb\\"c\\\\d\\r\\t"');
    assert.equal(sessionExport.sanitizeExportFilenameId('ses_ok-123\r\n";evil/../../中文'), 'ses_ok-123-evil');
    assert.equal(sessionExport.sanitizeExportFilenameId('///中文///'), 'export');

    //M 校验 SEC-02 转义 JSON 字符串脱敏（不吞闭合 \" 与 JSON 结构）+ 递归脱敏 + 反引号转义 + 附件摘要 + 5000 条截断。
    const nestedJsonInput = JSON.stringify({
      cmd: JSON.stringify({
        api_key: 'abc_super_secret_987',
        note: 'token=real_secret_token',
      }),
    });
    const maskedNestedJson = security.maskInlineSecrets(nestedJsonInput);
    assert.equal(maskedNestedJson.includes('abc_super_secret_987'), false);
    assert.equal(maskedNestedJson.includes('real_secret_token'), false);
    const parsedOuter = JSON.parse(maskedNestedJson) as { readonly cmd: string };
    const parsedInner = JSON.parse(parsedOuter.cmd) as { readonly api_key: string; readonly note: string };
    assert.equal(parsedInner.api_key, '***');
    assert.equal(parsedInner.note, 'token=***');

    const jsonDocWithNestedAndAtt = sessionExport.formatSessionAsJson({
      exportedAt: fixedExportedAt,
      session: {
        id: 'ses_p02_json',
        botId: 'coder',
        botName: '代码助手',
        workspace: 'alpha-proj',
        meta: {
          customNote: 'Authorization: Bearer meta-bearer-leak-111 与 sk-metaLeakSecret999999',
          nestedPayload: JSON.stringify({ api_key: 'nested_meta_secret_222', note: 'token=nested_meta_tok_333' }),
        },
        transcript: [
          {
            role: 'user',
            text: '请看截图附件',
            attachments: [
              {
                id: 'att_1',
                name: 'screen-sk-filenameSecret123456.png',
                mimeType: 'image/png',
                size: 2048,
                kind: 'image',
                dataUrl: 'data:image/png;base64,SUPER_SECRET_RAW_BASE64_PAYLOAD',
                textPreview: 'NEVER_EXPORT_RAW_PREVIEW',
              } as sessionExport.ExportableAttachmentInput,
            ],
            timestamp: Date.parse('2026-11-28T08:02:00.000Z'),
          },
          {
            role: 'assistant',
            text: '执行命令',
            toolCalls: [
              {
                id: 'call_nested_1',
                name: 'bad`tool`name',
                arguments: {
                  cmd: JSON.stringify({
                    api_key: 'abc_super_secret_987',
                    note: 'token=real_secret_token',
                  }),
                  remark: 'Bearer arg-bearer-leak-444 and sk-argLeakSecret555555',
                },
              },
            ],
            timestamp: Date.parse('2026-11-28T08:02:05.000Z'),
          },
        ],
      },
    });
    const serializedJsonDoc = JSON.stringify(jsonDocWithNestedAndAtt);
    assert.equal(serializedJsonDoc.includes('abc_super_secret_987'), false);
    assert.equal(serializedJsonDoc.includes('real_secret_token'), false);
    assert.equal(serializedJsonDoc.includes('arg-bearer-leak-444'), false);
    assert.equal(serializedJsonDoc.includes('sk-argLeakSecret555555'), false);
    assert.equal(serializedJsonDoc.includes('meta-bearer-leak-111'), false);
    assert.equal(serializedJsonDoc.includes('sk-metaLeakSecret999999'), false);
    assert.equal(serializedJsonDoc.includes('nested_meta_secret_222'), false);
    assert.equal(serializedJsonDoc.includes('nested_meta_tok_333'), false);
    assert.equal(serializedJsonDoc.includes('sk-filenameSecret123456'), false);
    assert.equal(serializedJsonDoc.includes('SUPER_SECRET_RAW_BASE64_PAYLOAD'), false);
    assert.equal(serializedJsonDoc.includes('NEVER_EXPORT_RAW_PREVIEW'), false);
    assert.ok(serializedJsonDoc.includes('image/png'));
    assert.ok(serializedJsonDoc.includes('2048'));

    const mdWithBacktickAndAtt = sessionExport.formatSessionAsMarkdown({
      exportedAt: fixedExportedAt,
      session: {
        id: 'ses_p13_md',
        botId: 'coder',
        botName: '代码助手',
        workspace: 'alpha-proj',
        transcript: [
          {
            role: 'user',
            text: '附带一张图片',
            attachments: [
              {
                id: 'att_2',
                name: 'demo`pic.png',
                mimeType: 'image/png',
                size: 4096,
                kind: 'image',
                dataUrl: 'data:image/png;base64,RAW_BASE64_MUST_NOT_APPEAR',
              } as sessionExport.ExportableAttachmentInput,
            ],
            timestamp: Date.parse('2026-11-28T08:03:00.000Z'),
          },
          {
            role: 'assistant',
            text: '调用异常名称工具',
            toolCalls: [
              {
                id: 'call_bt_1',
                name: 'bad`tool`name',
                arguments: {
                  cmd: JSON.stringify({ api_key: 'abc_super_secret_987', note: 'token=real_secret_token' }),
                },
              },
            ],
            timestamp: Date.parse('2026-11-28T08:03:05.000Z'),
          },
        ],
      },
    });
    assert.ok(mdWithBacktickAndAtt.includes("`bad'tool'name`"), '工具名中的行内反引号应被替换以防破坏行内代码');
    assert.ok(mdWithBacktickAndAtt.includes("附件：`demo'pic.png`（image/png，4096 字节）"));
    assert.equal(mdWithBacktickAndAtt.includes('RAW_BASE64_MUST_NOT_APPEAR'), false);
    assert.equal(mdWithBacktickAndAtt.includes('abc_super_secret_987'), false);
    assert.equal(mdWithBacktickAndAtt.includes('real_secret_token'), false);

    //M 校验超过 MAX_EXPORT_MESSAGES (5000) 条时的自动截断保护（仅保留最新 5000 条并注明截断）。
    const hugeTranscript: sessionExport.ExportableSessionMessage[] = [];
    const totalHuge = sessionExport.MAX_EXPORT_MESSAGES + 5;
    for (let idx = 0; idx < totalHuge; idx += 1) {
      hugeTranscript.push({
        role: 'user',
        text: `msg-seq-${String(idx).padStart(5, '0')}`,
        timestamp: Date.parse('2026-11-28T08:00:00.000Z') + idx * 1000,
      });
    }
    const truncatedMd = sessionExport.formatSessionAsMarkdown({
      exportedAt: fixedExportedAt,
      session: {
        id: 'ses_huge_01',
        title: '超长会话截断测试',
        botId: 'coder',
        botName: '代码助手',
        workspace: 'default',
        transcript: hugeTranscript,
      },
    });
    assert.ok(truncatedMd.includes('message_count: 5000'));
    assert.ok(truncatedMd.includes('truncated: true'));
    assert.ok(truncatedMd.includes('已截断最早 5 条'));
    assert.equal(truncatedMd.includes('msg-seq-00000'), false);
    assert.equal(truncatedMd.includes('msg-seq-00004'), false);
    assert.ok(truncatedMd.includes('msg-seq-00005'));
    assert.ok(truncatedMd.includes(`msg-seq-${String(totalHuge - 1).padStart(5, '0')}`));

    const truncatedJson = sessionExport.formatSessionAsJson({
      exportedAt: fixedExportedAt,
      session: {
        id: 'ses_huge_01',
        botId: 'coder',
        botName: '代码助手',
        workspace: 'default',
        transcript: hugeTranscript,
      },
    }) as {
      readonly session: {
        readonly messageCount: number;
        readonly truncated?: boolean;
        readonly omittedMessageCount?: number;
      };
    };
    assert.equal(truncatedJson.session.messageCount, 5000);
    assert.equal(truncatedJson.session.truncated, true);
    assert.equal(truncatedJson.session.omittedMessageCount, 5);
  });

  void test.it(
    '2. GET /api/sessions/:id/export 路由：md/json 响应头与内容、400 非法格式及 SEC-01 全角色/隔离边界',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0839-session-export');
      const bossToken = 'boss-export-token-0839';
      const workerToken = 'worker-export-token-0839';
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        `  workerToken: "${workerToken}"`,
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
        '  proj-alpha: proj-alpha',
        '  proj-beta: proj-beta',
        'bots:',
        '  - id: echo-bot',
        '    name: 回声助手',
        '    model: mock/echo',
        '    workspace: default',
        'plugins:',
        '  - db',
        '  - runtime-tools',
        '  - auth',
        '  - mock-echo',
        '  - agent-core',
        '  - web-api',
      ].join('\n');

      const env = await createExportTestEnv({ dataDir: tmpDir, configYaml });
      try {
        const fastify = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.42';

        //M 准备多角色账号：member（仅授权 default + proj-alpha）、otherMember、guest。
        const memberUser = await env.jimu.ctx.auth.createUser({
          username: 'member_alpha',
          displayName: '成员甲',
          password: 'MemberPassword123!',
          role: 'member',
          allowedWorkspaces: ['default', 'proj-alpha'],
        });
        const otherMember = await env.jimu.ctx.auth.createUser({
          username: 'member_beta',
          displayName: '成员乙',
          password: 'MemberPassword456!',
          role: 'member',
          allowedWorkspaces: ['default', 'proj-beta'],
        });
        await env.jimu.ctx.auth.createUser({
          username: 'guest_viewer',
          displayName: '访客账号',
          password: 'GuestPassword123!',
          role: 'guest',
          allowedWorkspaces: ['default'],
        });

        const memberLogin = await env.jimu.ctx.auth.login({
          username: 'member_alpha',
          password: 'MemberPassword123!',
          clientIp: remoteAddr,
        });
        const guestLogin = await env.jimu.ctx.auth.login({
          username: 'guest_viewer',
          password: 'GuestPassword123!',
          clientIp: remoteAddr,
        });

        //M 1) 创建一条归属 proj-alpha 的常规会话（含敏感凭据用于验证脱敏）。
        const normalRes = await env.jimu.ctx.bots.receiveMessage({
          sessionId: 'ses_alpha_001',
          bot: 'echo-bot',
          workspace: 'proj-alpha',
          text: '请检查密钥 sk-export-secret-999999 与 Bearer export-bearer-token-888',
        });
        assert.equal(normalRes.ok, true);

        //M 2) 创建一条归属 proj-beta（member_alpha 无权访问工作区）的会话。
        const betaRes = await env.jimu.ctx.bots.receiveMessage({
          sessionId: 'ses_beta_001',
          bot: 'echo-bot',
          workspace: 'proj-beta',
          text: '机密项目 Beta 内部讨论',
        });
        assert.equal(betaRes.ok, true);

        //M 3) 创建一条在 default 工作区但明确标记归属 otherMember 的会话（测同工作区他人会话隔离）。
        const otherOwnedMem = env.jimu.ctx.sessions.create({
          id: 'ses_other_owner_001',
          kind: 'front',
          model: 'mock/echo',
          meta: {
            workspace: 'default',
            botId: 'echo-bot',
            botName: '回声助手',
            ownerUserId: otherMember.id,
          },
          seed: {
            state: 'done',
            steps: 1,
            reply: '成员乙专属内容',
            messages: [
              { role: 'user', text: '这是成员乙的私人问题', timestamp: Date.now() - 1000 },
              { role: 'assistant', text: '成员乙专属内容', timestamp: Date.now() },
            ],
          },
        });
        assert.equal(otherOwnedMem.row.id, 'ses_other_owner_001');

        //M 4) 创建一条在 default 工作区且归属 member_alpha 本人的会话。
        const selfOwnedMem = env.jimu.ctx.sessions.create({
          id: 'ses_self_owner_001',
          kind: 'front',
          model: 'mock/echo',
          meta: {
            workspace: 'default',
            botId: 'echo-bot',
            botName: '回声助手',
            ownerUserId: memberUser.id,
          },
          seed: {
            state: 'done',
            steps: 1,
            reply: '成员甲自己的会话回复',
            messages: [
              { role: 'user', text: '成员甲自己的提问', timestamp: Date.now() - 1000 },
              { role: 'assistant', text: '成员甲自己的会话回复', timestamp: Date.now() },
            ],
          },
        });
        assert.equal(selfOwnedMem.row.id, 'ses_self_owner_001');

        //M 5) 创建一条 peer_* 隔离访客会话 + 一条非 peer_ 前缀但 kind='guest' 的隔离会话。
        const peerRes = await env.jimu.ctx.bots.receivePeerMessage({
          botId: 'echo-bot',
          channel: 'shop',
          accountId: 'acc_01',
          peerId: 'cust_99',
          text: '你好，查询订单进度',
        });
        assert.equal(peerRes.ok, true);
        assert.ok(peerRes.sessionId.startsWith('peer_'));

        env.jimu.ctx.sessions.create({
          id: 'ses_hidden_guest_001',
          kind: 'guest',
          model: 'mock/echo',
          meta: { workspace: 'default', botId: 'echo-bot', botName: '回声助手' },
          seed: {
            state: 'done',
            messages: [{ role: 'user', text: '访客咨询消息', timestamp: Date.now() }],
          },
        });

        //M 6) 通过真实 POST /api/message 由 member_alpha 创建会话（验证服务端强制写只读 ownerUserId 且忽略请求体伪造）。
        const memberPostRes = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: {
            authorization: `Bearer ${memberLogin.token}`,
            'content-type': 'application/json',
          },
          payload: {
            sessionId: 'ses_member_posted_001',
            bot: 'echo-bot',
            workspace: 'proj-alpha',
            text: '成员甲经 POST /api/message 发起的会话',
            ownerUserId: otherMember.id,
            ownerRole: 'boss_admin',
            meta: { ownerUserId: otherMember.id },
          },
        });
        assert.equal(memberPostRes.statusCode, 200);
        const postedStored = await env.jimu.ctx.bots.getSession('ses_member_posted_001');
        assert.notEqual(postedStored, undefined);
        assert.equal(postedStored?.meta.ownerUserId, memberUser.id);
        assert.equal(postedStored?.meta.ownerUsername, 'member_alpha');
        assert.equal(postedStored?.meta.ownerRole, 'member');

        //M 7) 通过真实 POST /api/message 由 boss_admin 创建会话（写入 ownerRole: 'boss_admin'，member 必被拒）。
        const bossPostRes = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: {
            authorization: `Bearer ${bossToken}`,
            'content-type': 'application/json',
          },
          payload: {
            sessionId: 'ses_boss_posted_001',
            bot: 'echo-bot',
            workspace: 'default',
            text: '管理员机密对话内容',
          },
        });
        assert.equal(bossPostRes.statusCode, 200);
        const bossStored = await env.jimu.ctx.bots.getSession('ses_boss_posted_001');
        assert.equal(bossStored?.meta.ownerRole, 'boss_admin');

        //M 8) 创建一条缺失 ownerUserId 的历史/飞书无主会话（验证 member Fail-Closed 拒绝）。
        env.jimu.ctx.sessions.create({
          id: 'ses_ownerless_legacy_001',
          kind: 'front',
          model: 'mock/echo',
          meta: { workspace: 'default', botId: 'echo-bot', botName: '回声助手' },
          seed: {
            state: 'done',
            messages: [{ role: 'user', text: '历史无主/飞书消息', timestamp: Date.now() }],
          },
        });

        //G A. 匿名请求 -> 401
        const anonRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/export?format=md',
          remoteAddress: remoteAddr,
        });
        assert.equal(anonRes.statusCode, 401);

        //G B. guest 角色 -> 403（先验拦截）
        const guestRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/export?format=md',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${guestLogin.token}` },
        });
        assert.equal(guestRes.statusCode, 403);

        //G C. worker_relay 令牌 -> 403（先验拦截）
        const workerRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/export?format=md',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerRes.statusCode, 403);

        //G D~I. member 访问 peer_* / guest / 未授权工作区 / 他人会话 / 管理员会话 / 历史无主会话 / 不存在会话：
        //G      严格 Fail-Closed 且统一返回 404（与不存在会话完全一致，彻底消除 403 vs 404 存在性 Oracle）。
        const memberForbiddenOrMissingIds = [
          peerRes.sessionId,
          'ses_hidden_guest_001',
          'ses_beta_001',
          'ses_other_owner_001',
          'ses_boss_posted_001',
          'ses_ownerless_legacy_001',
          'ses_alpha_001',
          'ses_does_not_exist_999',
        ];
        for (const blockedSessionId of memberForbiddenOrMissingIds) {
          const blockedRes = await fastify.inject({
            method: 'GET',
            url: `/api/sessions/${encodeURIComponent(blockedSessionId)}/export?format=md`,
            remoteAddress: remoteAddr,
            headers: { authorization: `Bearer ${memberLogin.token}` },
          });
          assert.equal(blockedRes.statusCode, 404, `member 访问 ${blockedSessionId} 应统一返回 404 消除 Oracle`);
          assert.equal(blockedRes.json<{ error: string }>().error, 'session_not_found');
        }

        //G H. member 可正常导出授权工作区且归属本人的会话（内存预置与真实 POST /api/message 创建）-> 200
        const memberSelfRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_self_owner_001/export',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${memberLogin.token}` },
        });
        assert.equal(memberSelfRes.statusCode, 200);
        assert.equal(memberSelfRes.headers['content-type'], 'text/markdown; charset=utf-8');
        assert.equal(
          memberSelfRes.headers['content-disposition'],
          'attachment; filename="session-ses_self_owner_001.md"',
        );
        assert.equal(memberSelfRes.headers['cache-control'], 'private, no-store');
        assert.equal(memberSelfRes.headers.vary, 'Authorization, X-Jimu-Token');
        assert.ok(memberSelfRes.body.includes('成员甲自己的提问'));

        const memberPostedExportRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_member_posted_001/export?format=md',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${memberLogin.token}` },
        });
        assert.equal(memberPostedExportRes.statusCode, 200);
        assert.ok(memberPostedExportRes.body.includes('成员甲经 POST /api/message 发起的会话'));

        //G I2. boss_admin 访问不存在会话仍返回 404
        const bossMissingRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_does_not_exist_999/export?format=md',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossMissingRes.statusCode, 404);

        //M J. boss_admin 导出 format=md（含 SEC-02 脱敏 + 精确响应头）-> 200
        const mdExportRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/export?format=md',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(mdExportRes.statusCode, 200);
        assert.equal(mdExportRes.headers['content-type'], 'text/markdown; charset=utf-8');
        assert.equal(
          mdExportRes.headers['content-disposition'],
          'attachment; filename="session-ses_alpha_001.md"',
        );
        assert.equal(mdExportRes.headers['cache-control'], 'private, no-store');
        assert.equal(mdExportRes.headers.vary, 'Authorization, X-Jimu-Token');
        assert.ok(mdExportRes.body.startsWith('---\nsession_id: "ses_alpha_001"\n'));
        assert.ok(mdExportRes.body.includes('workspace: "proj-alpha"'));
        assert.ok(mdExportRes.body.includes('## 用户 · '));
        assert.ok(mdExportRes.body.includes('## 助手 · '));
        assert.equal(mdExportRes.body.includes('sk-export-secret-999999'), false);
        assert.equal(mdExportRes.body.includes('export-bearer-token-888'), false);

        //M K. boss_admin 导出 format=json -> 200 且脱敏
        const jsonExportRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/export?format=json',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(jsonExportRes.statusCode, 200);
        assert.equal(jsonExportRes.headers['content-type'], 'application/json; charset=utf-8');
        assert.equal(
          jsonExportRes.headers['content-disposition'],
          'attachment; filename="session-ses_alpha_001.json"',
        );
        assert.equal(jsonExportRes.headers['cache-control'], 'private, no-store');
        const jsonVaryHeader = String(jsonExportRes.headers.vary ?? '');
        assert.ok(jsonVaryHeader.includes('Authorization'));
        assert.ok(jsonVaryHeader.includes('X-Jimu-Token'));
        const parsedJson = JSON.parse(jsonExportRes.body) as {
          readonly ok: boolean;
          readonly session: {
            readonly id: string;
            readonly workspace: string;
            readonly transcript: ReadonlyArray<{ readonly text: string }>;
          };
        };
        assert.equal(parsedJson.ok, true);
        assert.equal(parsedJson.session.id, 'ses_alpha_001');
        assert.equal(parsedJson.session.workspace, 'proj-alpha');
        assert.equal(jsonExportRes.body.includes('sk-export-secret-999999'), false);

        //M L. 非法 format=xml -> 400
        const invalidFormatRes = await fastify.inject({
          method: 'GET',
          url: '/api/sessions/ses_alpha_001/export?format=xml',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(invalidFormatRes.statusCode, 400);

        //M M. boss_admin 可导出 peer_* 隔离会话 -> 200
        const bossPeerRes = await fastify.inject({
          method: 'GET',
          url: `/api/sessions/${encodeURIComponent(peerRes.sessionId)}/export?format=md`,
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossPeerRes.statusCode, 200);
        assert.ok(bossPeerRes.body.includes(`session_id: "${peerRes.sessionId}"`));
      } finally {
        await env.close();
      }
    },
  );

  void test.it('3. 前端 Api.ts parseExportFilenameFromHeader 与 exportSessionMarkdown 下载清理链路', async () => {
    assert.equal(
      webApiClient.parseExportFilenameFromHeader('attachment; filename="session-ses_abc123.md"', 'ses_abc123'),
      'session-ses_abc123.md',
    );
    assert.equal(
      webApiClient.parseExportFilenameFromHeader('attachment; filename="bad.exe"', 'ses_xyz_01'),
      'session-ses_xyz_01.md',
    );
    assert.equal(
      webApiClient.parseExportFilenameFromHeader(null, 'ses_fallback/99'),
      'session-ses_fallback-99.md',
    );

    const originalFetch = globalThis.fetch;
    const originalCreateDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevokeDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;

    let capturedUrl = '';
    let capturedAuthHeader = '';
    let clickedDownload = '';
    let removedAnchor = false;
    const revokedUrls: string[] = [];
    const scheduledTimers: Array<{ readonly fn: () => void; readonly delay: number }> = [];

    const mockAnchor = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click(): void {
        clickedDownload = mockAnchor.download;
      },
      remove(): void {
        removedAnchor = true;
      },
    };

    try {
      (globalThis as unknown as { window: unknown }).window = {
        location: { search: '', pathname: '/' },
        localStorage: {
          getItem(key: string): string | null {
            if (key === 'jimubots.web.token') return 'unit-test-bearer-token';

            return null;
          },
        },
        setTimeout(fn: () => void, delay: number): number {
          scheduledTimers.push({ fn, delay });
          return scheduledTimers.length;
        },
      };
      (globalThis as unknown as { document: unknown }).document = {
        createElement(): unknown {
          return mockAnchor;
        },
        body: {
          appendChild(): void {
            return;
          },
        },
      };
      URL.createObjectURL = (): string => 'blob:mock-export-url';
      URL.revokeObjectURL = (blobUrl: string): void => {
        revokedUrls.push(blobUrl);
      };
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (typeof input === 'string') {
          capturedUrl = input;
        }
        if (input instanceof URL) {
          capturedUrl = input.toString();
        }
        if (typeof input !== 'string' && !(input instanceof URL)) {
          capturedUrl = input.url;
        }
        const headers = new Headers(init?.headers);
        capturedAuthHeader = headers.get('authorization') ?? '';
        return new Response('---\nsession_id: "ses_web_01"\n---\n\n# 测试\n', {
          status: 200,
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': 'attachment; filename="session-ses_web_01.md"',
          },
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const result = await webApiClient.exportSessionMarkdown('ses_web_01', controller.signal);
      assert.equal(capturedUrl, './api/sessions/ses_web_01/export?format=md');
      assert.equal(capturedAuthHeader, 'Bearer unit-test-bearer-token');
      assert.equal(result.filename, 'session-ses_web_01.md');
      assert.ok(result.bytes > 0);
      assert.equal(clickedDownload, 'session-ses_web_01.md');
      assert.equal(removedAnchor, false, '应延迟 1000ms 再释放下载节点与 Blob URL');
      assert.deepEqual(revokedUrls, []);
      assert.equal(scheduledTimers.length, 1);
      assert.equal(scheduledTimers[0]?.delay, 1000);
      scheduledTimers[0]?.fn();
      assert.equal(removedAnchor, true);
      assert.deepEqual(revokedUrls, ['blob:mock-export-url']);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalCreateDesc !== undefined) {
        Object.defineProperty(URL, 'createObjectURL', originalCreateDesc);
      }
      if (originalRevokeDesc !== undefined) {
        Object.defineProperty(URL, 'revokeObjectURL', originalRevokeDesc);
      }
      (globalThis as unknown as { document: unknown }).document = originalDocument;
      (globalThis as unknown as { window: unknown }).window = originalWindow;
    }
  });
});
