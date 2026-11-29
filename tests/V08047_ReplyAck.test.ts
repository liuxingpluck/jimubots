/**
 * v0.8.047 Item 3「待阅回复」可配置未读确认与已读勾选专项验收单测：
 * 1. 默认关闭（`enabled: false`），`PUT /api/ui/reply-ack/settings` 持久化落库且同步反映在 `GET /api/settings`，
 *    不篡改 `config.yaml`；`config.yaml` 中 `ui.require_reply_ack: true` 可作缺省回落；
 * 2. 统一追踪内部 Bot 回复与外部 Relay 节点回信（含镜像入 `messages` 的 `@@` 外部回复与独立 `relay_messages` 回信），
 *    在 `GET /api/replies/unacked` 中返回完整 `questionText` + `replyText` 且不双计数，支持 `?sessionId=` 气泡映射与 `enabledSince` 起点过滤；
 * 3. `POST /api/replies/:messageId/ack` 支持单条确认已读及撤销已读（`acked: false`）；
 * 4. `POST /api/replies/ack-all` 支持全局与按会话一键批量确认全部未读；
 * 5. SEC-01 鉴权边界：远端匿名 401、`worker_relay` 403、`guest` 403、`peer_*`/访客隔离会话自动排除。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import type {} from '../src/plugins/agent-core/index.ts';
import type {} from '../src/plugins/auth/index.ts';
import type {} from '../src/plugins/collab/index.ts';
import type {} from '../src/plugins/web-api/index.ts';
import * as testTmp from './TestTmp.ts';

/** 隔离 HTTP 测试环境句柄。 */
interface ReplyAckHttpTestEnv {
  readonly jimu: mainMod.JimuApp;                /** Cordis 主应用实例 */
  readonly httpServer: serverMod.JimuHttpServer; /** Fastify HTTP 服务实例 */
  close(): Promise<void>;                        /** 优雅关闭与清理句柄 */
}

/**
 * 构建带 db + auth + mock-echo + agent-core + collab(relay) + web-api 的离线隔离 HTTP 测试环境。
 * @param input 临时数据目录与 config.yaml 原文（遵循 `#783` 单对象入参）。
 * @returns 已挂载路由的测试环境句柄。
 */
async function createReplyAckTestEnv(input: {
  readonly dataDir: string;       /** 临时隔离数据目录 */
  readonly configYaml: string;    /** config.yaml 原文 */
}): Promise<ReplyAckHttpTestEnv> {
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

void test.describe('v0.8.047 Item 3「待阅回复」可配置未读确认与已读勾选验收', () => {
  void test.it(
    '1. 默认关闭与持久化切换 + 内部 Bot / 外部 Relay 统一追踪 + 单条已读/撤销 + 批量已读 + SEC-01 鉴权边界',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0847-reply-ack-main');
      const bossToken = 'boss-reply-ack-token-0847';
      const workerToken = 'worker-reply-ack-token-0847';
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
        '  - collab',
        '  - web-api',
      ].join('\n');

      const env = await createReplyAckTestEnv({ dataDir: tmpDir, configYaml });
      try {
        const fastify = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.88';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };
        const workerHeaders = { authorization: `Bearer ${workerToken}` };

        //M 准备 guest 与 member 账号，验证 SEC-01 角色隔离边界。
        await env.jimu.ctx.auth.createUser({
          username: 'guest_ack_user',
          displayName: '访客测试',
          password: 'GuestAckPassword123!',
          role: 'guest',
          allowedWorkspaces: ['default'],
        });
        const guestLogin = await env.jimu.ctx.auth.login({
          username: 'guest_ack_user',
          password: 'GuestAckPassword123!',
        });
        assert.ok(guestLogin.token.length > 0);
        const guestHeaders = { authorization: `Bearer ${guestLogin.token}` };

        //M 1. 验证默认配置为 enabled=false，且 GET /api/settings 同步暴露 ui.require_reply_ack=false。
        const initSettingRes = await fastify.inject({
          method: 'GET',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(initSettingRes.statusCode, 200);
        const initSettingBody = initSettingRes.json<{
          readonly ok: boolean;
          readonly enabled: boolean;
          readonly source: string;
          readonly configDefault: boolean;
        }>();
        assert.equal(initSettingBody.ok, true);
        assert.equal(initSettingBody.enabled, false);
        assert.equal(initSettingBody.source, 'config');
        assert.equal(initSettingBody.configDefault, false);

        const settingsSnapBefore = await fastify.inject({
          method: 'GET',
          url: '/api/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(settingsSnapBefore.statusCode, 200);
        const snapBeforeBody = settingsSnapBefore.json<{
          readonly ok: boolean;
          readonly settings: { readonly ui?: { readonly require_reply_ack?: boolean } };
        }>();
        assert.equal(snapBeforeBody.settings.ui?.require_reply_ack, false);

        //M 2. 切换 PUT /api/ui/reply-ack/settings 为 true 并确认落库持久生效且不修改 config.yaml。
        const rawConfigBefore = fs.readFileSync(path.join(tmpDir, 'config.yaml'), 'utf8');
        const toggleOnRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: true },
        });
        assert.equal(toggleOnRes.statusCode, 200);
        const toggleOnBody = toggleOnRes.json<{
          readonly ok: boolean;
          readonly enabled: boolean;
          readonly enabledSince: number | null;
          readonly source: string;
        }>();
        assert.equal(toggleOnBody.ok, true);
        assert.equal(toggleOnBody.enabled, true);
        assert.ok(
          typeof toggleOnBody.enabledSince === 'number' && toggleOnBody.enabledSince > 0,
          '从未开启切换为开启且未显式传入 enabledSince 时应自动记录当前起点时间戳',
        );
        assert.equal(toggleOnBody.source, 'db');
        assert.equal(fs.readFileSync(path.join(tmpDir, 'config.yaml'), 'utf8'), rawConfigBefore);

        const verifySettingRes = await fastify.inject({
          method: 'GET',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(verifySettingRes.statusCode, 200);
        assert.equal(verifySettingRes.json<{ readonly enabled: boolean }>().enabled, true);

        const settingsSnapAfter = await fastify.inject({
          method: 'GET',
          url: '/api/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(settingsSnapAfter.statusCode, 200);
        const snapAfterBody = settingsSnapAfter.json<{
          readonly settings: { readonly ui?: { readonly require_reply_ack?: boolean } };
        }>();
        assert.equal(snapAfterBody.settings.ui?.require_reply_ack, true);

        //M 3. 产生三类 AI 回复：
        //M    A) 内部 Bot 回复（POST /api/message）
        const botMsgRes = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            bot: 'echo-bot',
            text: '请总结今天的研发进度',
            sessionId: 'ses_internal_01',
          },
        });
        assert.equal(botMsgRes.statusCode, 200);
        const botMsgBody = botMsgRes.json<{
          readonly ok: boolean;
          readonly messageId: string;
          readonly sessionId: string;
          readonly reply: string;
        }>();
        assert.equal(botMsgBody.ok, true);
        assert.ok(botMsgBody.messageId.length > 0);

        //M    B) 外部 Relay 节点回复（注册「萧和大管家」节点 + 镜像入 messages + replyMessage 回执）
        const relaySvc = env.jimu.ctx.get('relay');
        assert.ok(relaySvc !== undefined, 'relay 插件应已挂载');
        await relaySvc.registerWorker({
          workerId: 'XiaoHe',
          displayName: '萧和大管家',
          capabilities: ['plan', 'review'],
        });
        const mirroredIn = await env.jimu.ctx.bots.mirrorInboundMessage({
          sessionId: 'ses_relay_01',
          bot: 'echo-bot',
          text: '@@XiaoHe 帮我审一下今天的配置变更',
          from: 'web',
          channel: 'http',
        });
        const relayEnqueued = await relaySvc.enqueueInbound({
          fromWorker: 'boss',
          toWorker: 'XiaoHe',
          sessionId: 'ses_relay_01',
          text: '@@XiaoHe 帮我审一下今天的配置变更',
        });
        await relaySvc.replyMessage({
          id: relayEnqueued.id,
          workerId: 'XiaoHe',
          text: '萧和已审核完毕，变更安全可发布。',
        });

        //M    C) 独立外部 Relay 回信（不关联已存在会话，验证独立 relay_messages 也进入待阅队列）
        const standaloneRelay = await relaySvc.enqueueInbound({
          fromWorker: 'boss',
          toWorker: 'XiaoHe',
          text: '独立直发给萧和的夜间巡检指令',
        });
        await relaySvc.replyMessage({
          id: standaloneRelay.id,
          workerId: 'XiaoHe',
          text: '夜间巡检全部绿灯通过。',
        });

        //M    D) 访客 peer_ 隔离会话回复（必须被排除在待阅收件箱之外）
        await env.jimu.ctx.bots.receivePeerMessage({
          botId: 'echo-bot',
          channel: 'yucang',
          accountId: 'acc_1',
          peerId: 'cust_99',
          text: '访客咨询消息不应出现在待阅列表',
        });

        //M 4. 查询 GET /api/replies/unacked?limit=100&sessionId=ses_internal_01，验证全部三类有效回复都在列且无双计数。
        const unackedRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked?limit=100&sessionId=ses_internal_01',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(unackedRes.statusCode, 200);
        const unackedBody = unackedRes.json<{
          readonly ok: boolean;
          readonly enabled: boolean;
          readonly totalCount: number;
          readonly items: ReadonlyArray<{
            readonly messageId: string;
            readonly sessionId: string;
            readonly botId: string;
            readonly sourceLabel: string;
            readonly questionText: string;
            readonly replyText: string;
            readonly createdAt: number;
            readonly isExternalRelay: boolean;
          }>;
          readonly ackedMessageIds: readonly string[];
          readonly sessionReplies?: ReadonlyArray<{
            readonly messageId: string;
            readonly acked: boolean;
          }>;
        }>();
        assert.equal(unackedBody.ok, true);
        assert.equal(unackedBody.enabled, true);
        assert.equal(unackedBody.totalCount, 3, '应精确包含 1 条内部 Bot + 1 条镜像 Relay + 1 条独立 Relay（排除 peer_ 访客）');
        assert.equal(unackedBody.items.length, 3);
        assert.equal(unackedBody.ackedMessageIds.length, 0);

        const internalItem = unackedBody.items.find((item) => item.messageId === botMsgBody.messageId);
        assert.ok(internalItem !== undefined, '内部 Bot 回复应出现在未读列表');
        assert.equal(internalItem.isExternalRelay, false);
        assert.equal(internalItem.questionText, '请总结今天的研发进度');
        assert.ok(internalItem.replyText.includes('请总结今天的研发进度'));

        const mirroredRelayItem = unackedBody.items.find((item) => item.messageId === mirroredIn.messageId);
        assert.ok(mirroredRelayItem !== undefined, '镜像外部 Relay 回复应出现在未读列表且不被双计数');
        assert.equal(mirroredRelayItem.isExternalRelay, true);
        assert.equal(mirroredRelayItem.botId, 'XiaoHe');
        assert.ok(mirroredRelayItem.sourceLabel.includes('萧和大管家'));
        assert.equal(mirroredRelayItem.questionText, '@@XiaoHe 帮我审一下今天的配置变更');
        assert.equal(mirroredRelayItem.replyText, '萧和已审核完毕，变更安全可发布。');

        const standaloneMsgId = `relay_${String(standaloneRelay.id)}`;
        const standaloneItem = unackedBody.items.find((item) => item.messageId === standaloneMsgId);
        assert.ok(standaloneItem !== undefined, '独立外部 Relay 回复应以 relay_<id> 出现在未读列表');
        assert.equal(standaloneItem.isExternalRelay, true);
        assert.equal(standaloneItem.questionText, '独立直发给萧和的夜间巡检指令');
        assert.equal(standaloneItem.replyText, '夜间巡检全部绿灯通过。');

        //M 校验 sessionReplies 返回当前会话的气泡已读映射。
        assert.ok(unackedBody.sessionReplies !== undefined);
        assert.equal(unackedBody.sessionReplies.length, 1);
        assert.equal(unackedBody.sessionReplies[0]?.messageId, botMsgBody.messageId);
        assert.equal(unackedBody.sessionReplies[0]?.acked, false);

        //M 5. 单条确认已读 POST /api/replies/:messageId/ack -> 从未读列表移除。
        const ackOneRes = await fastify.inject({
          method: 'POST',
          url: `/api/replies/${encodeURIComponent(botMsgBody.messageId)}/ack`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { acked: true },
        });
        assert.equal(ackOneRes.statusCode, 200);
        const ackOneBody = ackOneRes.json<{
          readonly ok: boolean;
          readonly messageId: string;
          readonly acked: boolean;
          readonly ackedAt: number | null;
        }>();
        assert.equal(ackOneBody.ok, true);
        assert.equal(ackOneBody.acked, true);
        assert.ok(typeof ackOneBody.ackedAt === 'number' && ackOneBody.ackedAt > 0);

        const afterAckOneRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked?sessionId=ses_internal_01',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        const afterAckOneBody = afterAckOneRes.json<{
          readonly totalCount: number;
          readonly items: ReadonlyArray<{ readonly messageId: string }>;
          readonly ackedMessageIds: readonly string[];
          readonly sessionReplies?: ReadonlyArray<{ readonly messageId: string; readonly acked: boolean }>;
        }>();
        assert.equal(afterAckOneBody.totalCount, 2);
        assert.equal(
          afterAckOneBody.items.some((item) => item.messageId === botMsgBody.messageId),
          false,
        );
        assert.ok(afterAckOneBody.ackedMessageIds.includes(botMsgBody.messageId));
        assert.equal(afterAckOneBody.sessionReplies?.[0]?.acked, true);

        //M 6. 撤销单条已读（acked: false）-> 恢复回未读列表。
        const undoAckRes = await fastify.inject({
          method: 'POST',
          url: `/api/replies/${encodeURIComponent(botMsgBody.messageId)}/ack`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { acked: false },
        });
        assert.equal(undoAckRes.statusCode, 200);
        assert.equal(undoAckRes.json<{ readonly acked: boolean }>().acked, false);

        const afterUndoRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(afterUndoRes.json<{ readonly totalCount: number }>().totalCount, 3);

        //M 7. 批量全部标为已读 POST /api/replies/ack-all -> 清空全部剩余未读项。
        const ackAllRes = await fastify.inject({
          method: 'POST',
          url: '/api/replies/ack-all',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {},
        });
        assert.equal(ackAllRes.statusCode, 200);
        const ackAllBody = ackAllRes.json<{ readonly ok: boolean; readonly ackedCount: number }>();
        assert.equal(ackAllBody.ok, true);
        assert.equal(ackAllBody.ackedCount, 3);

        const afterAckAllRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(afterAckAllRes.json<{ readonly totalCount: number }>().totalCount, 0);

        //M 8. SEC-01 鉴权边界验证：远端匿名 401、worker_relay 403、guest 403。
        const anonSettingsRes = await fastify.inject({
          method: 'GET',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
        });
        assert.equal(anonSettingsRes.statusCode, 401);

        const anonUnackedRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
        });
        assert.equal(anonUnackedRes.statusCode, 401);

        const workerUnackedRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
        });
        assert.equal(workerUnackedRes.statusCode, 403);

        const workerPutRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
          payload: { enabled: false },
        });
        assert.equal(workerPutRes.statusCode, 403);

        const guestUnackedRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: guestHeaders,
        });
        assert.equal(guestUnackedRes.statusCode, 403);

        const guestAckAllRes = await fastify.inject({
          method: 'POST',
          url: '/api/replies/ack-all',
          remoteAddress: remoteAddr,
          headers: guestHeaders,
          payload: {},
        });
        assert.equal(guestAckAllRes.statusCode, 403);

        //M 9. 非法入参校验返回 400。
        const badPutRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: 'yes' },
        });
        assert.equal(badPutRes.statusCode, 400);
      } finally {
        await env.close();
      }
    },
  );

  void test.it(
    '2. config.yaml ui.require_reply_ack 默认值回落与 enabledSince 起始时间过滤',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0847-reply-ack-config-fallback');
      const bossToken = 'boss-reply-ack-cfg-0847';
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        'ui:',
        '  require_reply_ack: true',
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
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

      const env = await createReplyAckTestEnv({ dataDir: tmpDir, configYaml });
      try {
        const fastify = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.89';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };

        //M 配置文件 ui.require_reply_ack=true 应自动作为未覆盖时的默认值。
        const cfgRes = await fastify.inject({
          method: 'GET',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(cfgRes.statusCode, 200);
        const cfgBody = cfgRes.json<{
          readonly enabled: boolean;
          readonly source: string;
          readonly configDefault: boolean;
        }>();
        assert.equal(cfgBody.enabled, true);
        assert.equal(cfgBody.source, 'config');
        assert.equal(cfgBody.configDefault, true);

        //M 先发一条旧消息，再将 enabledSince 设为未来时间戳，确认旧消息被起点过滤器跳过。
        await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { bot: 'echo-bot', text: '开启起点前的历史提问', sessionId: 'ses_since_01' },
        });
        const futureCutoff = Date.now() + 60_000;
        const setSinceRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: true, enabledSince: futureCutoff },
        });
        assert.equal(setSinceRes.statusCode, 200);
        assert.equal(setSinceRes.json<{ readonly enabledSince: number | null }>().enabledSince, futureCutoff);

        const filteredRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(filteredRes.json<{ readonly totalCount: number }>().totalCount, 0);

        //M 清空 enabledSince（传 null）后历史未读恢复可见。
        const clearSinceRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: true, enabledSince: null },
        });
        assert.equal(clearSinceRes.statusCode, 200);
        const restoredRes = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(restoredRes.json<{ readonly totalCount: number }>().totalCount, 1);
      } finally {
        await env.close();
      }
    },
  );

  void test.it(
    '3. 关闭态切换为开启态自动记录 enabledSince：开启前历史回复不刷屏，开启后新回复正常入列，显式传 null 仍可查看历史',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0847-reply-ack-auto-since');
      const bossToken = 'boss-reply-ack-auto-since-0847';
      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${bossToken}"`,
        'db:',
        '  dialect: sqlite',
        '  file: data/jimubots.db',
        'workspaces:',
        '  default: workspace',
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

      const env = await createReplyAckTestEnv({ dataDir: tmpDir, configYaml });
      try {
        const fastify = env.httpServer.getFastify();
        const remoteAddr = '203.0.113.90';
        const bossHeaders = { authorization: `Bearer ${bossToken}` };

        //M 1. 在关闭态先产生一条历史回复。
        const oldMsgRes = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { bot: 'echo-bot', text: '开启前的古老历史消息', sessionId: 'ses_auto_since_old' },
        });
        assert.equal(oldMsgRes.statusCode, 200);

        await new Promise((resolve) => setTimeout(resolve, 20));

        //M 2. 不传 enabledSince 直接由 false -> true 开启，确认自动打上当前毫秒起点且旧消息不刷屏。
        const beforeToggleMs = Date.now();
        const enableRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: true },
        });
        assert.equal(enableRes.statusCode, 200);
        const enableBody = enableRes.json<{
          readonly ok: boolean;
          readonly enabled: boolean;
          readonly enabledSince: number | null;
        }>();
        assert.equal(enableBody.ok, true);
        assert.equal(enableBody.enabled, true);
        assert.ok(
          typeof enableBody.enabledSince === 'number' && enableBody.enabledSince >= beforeToggleMs,
          'OFF -> ON 自动生成的 enabledSince 应为非空当前时间戳',
        );

        const unackedAfterEnable = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(unackedAfterEnable.statusCode, 200);
        assert.equal(
          unackedAfterEnable.json<{ readonly totalCount: number }>().totalCount,
          0,
          '开启前的历史回复不应刷屏进入待阅收件箱',
        );

        //M 3. 开启后产生的新回复应正常进入待阅收件箱。
        const freshMsgRes = await fastify.inject({
          method: 'POST',
          url: '/api/message',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { bot: 'echo-bot', text: '开启后的新提问', sessionId: 'ses_auto_since_new' },
        });
        assert.equal(freshMsgRes.statusCode, 200);

        const unackedWithFresh = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(unackedWithFresh.statusCode, 200);
        const unackedWithFreshBody = unackedWithFresh.json<{
          readonly totalCount: number;
          readonly items: ReadonlyArray<{ readonly questionText: string }>;
        }>();
        assert.equal(unackedWithFreshBody.totalCount, 1);
        assert.equal(unackedWithFreshBody.items[0]?.questionText, '开启后的新提问');

        //M 4. 显式传入 enabledSince: null 时尊重显式意图，全部历史未读恢复可见。
        const showAllRes = await fastify.inject({
          method: 'PUT',
          url: '/api/ui/reply-ack/settings',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { enabled: true, enabledSince: null },
        });
        assert.equal(showAllRes.statusCode, 200);
        assert.equal(showAllRes.json<{ readonly enabledSince: number | null }>().enabledSince, null);

        const unackedAllHistory = await fastify.inject({
          method: 'GET',
          url: '/api/replies/unacked',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(unackedAllHistory.statusCode, 200);
        assert.equal(unackedAllHistory.json<{ readonly totalCount: number }>().totalCount, 2);
      } finally {
        await env.close();
      }
    },
  );
});
