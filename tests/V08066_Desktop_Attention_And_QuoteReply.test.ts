/**
 * Desktop UX 综合门禁单测（#413 / #414 / #416 / #417 / #421 / #422）：
 * 1. `#414` & `#421`：引用回复前缀格式化/单行截断/去套娃与助手回合原提问关联；
 * 2. `#413`：后台窗口未读标题闪烁、聚焦自动停闪、`/api/system/attention` 鉴权与单测态零误触真托盘；
 * 3. `#417`：发送即已读与活跃聚焦停底防抖自动已读（失焦/后台保持未读）；
 * 4. `#416`：并发多条 Relay 回信逐条即时广播 SSE 刷新帧（无需等全部结清或 F5）；
 * 5. 静态契约断言：Rust `attention.rs` / `control_api.rs`、`web/Main.tsx` 与 `web/BotSessionsTab.tsx`。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as sessionStreamMod from '../src/plugins/web-api/routes/SessionStream.ts';
import type { SseSessionStream } from '../src/plugins/web-api/routes/SseSessionStream.ts';
import type * as routeTypes from '../src/plugins/web-api/routes/Types.ts';
import * as chatTurnHelpers from '../web/ChatTurnHelpers.ts';
import * as desktopAttention from '../web/DesktopAttention.ts';
import * as replyAutoAck from '../web/ReplyAutoAck.ts';
import * as testTmp from './TestTmp.ts';

/** 测试仓库根目录。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 测试用管理员与中继令牌。 */
const TEST_BOSS_TOKEN = 'v08066-boss-admin-token-2026';
const TEST_WORKER_TOKEN = 'v08066-worker-relay-token-2026';

/**
 * 构造隔离的最小 web-api 后端配置 YAML（可选覆盖 `ports.shell`）。
 * @param input 可选显式托盘端口。
 * @returns 合法 YAML 配置文本。
 */
function buildWebApiConfigYaml(input: {
  readonly shellPort?: number;    /** 可选显式桌面壳子端口 */
}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${TEST_BOSS_TOKEN}"`,
    `  workerToken: "${TEST_WORKER_TOKEN}"`,
  ];
  if (input.shellPort !== undefined) {
    lines.push('ports:', `  shell: ${String(input.shellPort)}`);
  }
  lines.push(
    'storage:',
    '  data_dir_name: jimubotsData',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - agent-core',
    '  - web-api',
    'bots:',
    '  - id: default',
    '    name: 积木助手',
    '    model: mock/echo',
    '    workspace: default',
  );
  return lines.join('\n');
}

void test.describe('V08066 Desktop Attention, Quote-Reply, Live Relay SSE & Auto-Ack', () => {
  void test.it('#414/#421: extractQuotePreview, buildQuotedMessagePrefix & replyToText pairing', () => {
    const multiline = '  第一行提问\n\n   第二行   细节\t信息  ';
    assert.equal(chatTurnHelpers.extractQuotePreview(multiline), '第一行提问 第二行 细节 信息');

    const nested = '【回复的消息：旧引用内容】\n  老板新的追问  ';
    assert.equal(chatTurnHelpers.extractQuotePreview(nested), '老板新的追问');

    const longChinese = '积'.repeat(200);
    const truncated = chatTurnHelpers.extractQuotePreview(longChinese);
    assert.equal(Array.from(truncated).length, 161);
    assert.ok(truncated.endsWith('…'));

    const prefix = chatTurnHelpers.buildQuotedMessagePrefix({
      id: 'assistant-1',
      senderLabel: '萧和大管家',
      preview: '这是   一段\n多行回复',
    });
    assert.equal(prefix, '【回复的消息：这是 一段 多行回复】\n');

    const emptyPrefix = chatTurnHelpers.buildQuotedMessagePrefix({
      id: 'assistant-2',
      senderLabel: '你',
      preview: '   ',
    });
    assert.equal(emptyPrefix, '');

    const turns = chatTurnHelpers.buildTurnDisplayItems(
      [
        { role: 'user', text: '请帮我查一下 #413 进度', timestamp: 1000 },
        { role: 'assistant', text: '已完成 #413 开发', timestamp: 2000 },
      ],
      'done',
      '已完成 #413 开发',
    );
    assert.equal(turns.length, 2);
    assert.equal(turns[1]?.role, 'assistant');
    assert.equal(turns[1]?.replyToText, '请帮我查一下 #413 进度');
  });

  void test.it('#413: DesktopAttention controller blinks on background reply and restores on focus', async () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const timerBox: { tick: (() => void) | undefined } = { tick: undefined };
    let clearedCount = 0;
    let hiddenFlag = false;
    let focusedFlag = true;
    const fetchCalls: Array<{
      readonly url: string;                /** 请求 URL */
      readonly auth: string | undefined;   /** 携带鉴权头 */
    }> = [];

    const mockDoc: desktopAttention.AttentionDocumentLike = {
      title: 'JimuBots v0.8.066 · 智能对话控制台',
      get hidden(): boolean {
        return hiddenFlag;
      },
      hasFocus: () => focusedFlag,
      addEventListener: (type, listener) => {
        const set = docListeners.get(type) ?? new Set<() => void>();
        set.add(listener);
        docListeners.set(type, set);
      },
      removeEventListener: (type, listener) => {
        docListeners.get(type)?.delete(listener);
      },
    };
    const mockWin: desktopAttention.AttentionWindowLike = {
      addEventListener: (type, listener) => {
        const set = winListeners.get(type) ?? new Set<() => void>();
        set.add(listener);
        winListeners.set(type, set);
      },
      removeEventListener: (type, listener) => {
        winListeners.get(type)?.delete(listener);
      },
      setInterval: (handler) => {
        timerBox.tick = handler;
        return 42 as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: () => {
        clearedCount += 1;
        timerBox.tick = undefined;
      },
    };
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      let reqUrl = '';
      if (typeof input === 'string') {
        reqUrl = input;
      }
      if (input instanceof URL) {
        reqUrl = input.toString();
      }
      if (typeof input === 'object' && input !== null && 'url' in input && typeof input.url === 'string') {
        reqUrl = input.url;
      }
      fetchCalls.push({ url: reqUrl, auth: headers.authorization });
      return new Response(JSON.stringify({ ok: true, flashed: true }), { status: 200 });
    }) as typeof fetch;

    const ctrl = desktopAttention.createDesktopAttentionController({
      doc: mockDoc,
      win: mockWin,
      fetchFn: mockFetch,
      getAuthToken: () => 'demo-token',
    });

    // 1. 窗口可见且聚焦时，不闪烁、不发请求
    assert.equal(ctrl.notifyReplyArrived(), false);
    assert.equal(ctrl.isBlinking(), false);
    assert.equal(mockDoc.title, 'JimuBots v0.8.066 · 智能对话控制台');
    assert.equal(fetchCalls.length, 0);

    // 2. 失焦后收到回复 -> 启动标题闪烁并异步 POST ./api/system/attention
    focusedFlag = false;
    assert.equal(ctrl.notifyReplyArrived(), true);
    assert.equal(ctrl.isBlinking(), true);
    assert.equal(mockDoc.title, desktopAttention.ATTENTION_BLINK_TITLE);
    await Promise.resolve();
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0]?.url, './api/system/attention');
    assert.equal(fetchCalls[0]?.auth, 'Bearer demo-token');

    // 3. 定时轮换标题：警报标题 <-> 原标题
    assert.ok(timerBox.tick !== undefined);
    timerBox.tick();
    assert.equal(mockDoc.title, 'JimuBots v0.8.066 · 智能对话控制台');
    timerBox.tick();
    assert.equal(mockDoc.title, desktopAttention.ATTENTION_BLINK_TITLE);

    // 4. 窗口恢复聚焦 -> 立即停闪并恢复原标题
    focusedFlag = true;
    hiddenFlag = false;
    for (const listener of winListeners.get('focus') ?? []) {
      listener();
    }
    assert.equal(ctrl.isBlinking(), false);
    assert.equal(mockDoc.title, 'JimuBots v0.8.066 · 智能对话控制台');
    assert.ok(clearedCount >= 1);

    ctrl.dispose();
  });

  void test.it('#413: POST /api/system/attention guards boss_admin auth & suppresses live port', async () => {
    const tempDir = testTmp.createTestTempDir('v08066-attention-default-');
    const app = await mainMod.createApp({
      dataDir: tempDir,
      configYaml: buildWebApiConfigYaml({}),
      startHttp: true,
    });
    try {
      assert.ok(app.server !== undefined);
      const fastify = app.server.getFastify();

      // 1. worker_relay 令牌访问被拒（403）
      const workerRes = await fastify.inject({
        method: 'POST',
        url: '/api/system/attention',
        remoteAddress: '10.0.0.8',
        headers: { authorization: `Bearer ${TEST_WORKER_TOKEN}` },
      });
      assert.equal(workerRes.statusCode, 403);

      // 2. 远端无令牌访问被拒（401）
      const unauthRes = await fastify.inject({
        method: 'POST',
        url: '/api/system/attention',
        remoteAddress: '10.0.0.8',
      });
      assert.equal(unauthRes.statusCode, 401);

      // 3. boss_admin 在单测默认环境下优雅降级（不碰真实 :30185）
      const okRes = await fastify.inject({
        method: 'POST',
        url: '/api/system/attention',
        remoteAddress: '10.0.0.8',
        headers: { authorization: `Bearer ${TEST_BOSS_TOKEN}` },
      });
      assert.equal(okRes.statusCode, 200);
      assert.deepEqual(okRes.json(), { ok: true, flashed: false, reason: 'shell_offline' });
    } finally {
      await app.close();
      testTmp.removeTestTempDir(tempDir);
    }
  });

  void test.it('#413: POST /api/system/attention forwards to explicit mock shell port', async () => {
    let shellHits = 0;
    const mockShell = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/shell/attention') {
        shellHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, flashed: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      mockShell.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockShell.address();
    let mockPort = 0;
    if (typeof addr === 'object' && addr !== null) {
      mockPort = addr.port;
    }
    assert.ok(mockPort > 0);

    const tempDir = testTmp.createTestTempDir('v08066-attention-mock-');
    const app = await mainMod.createApp({
      dataDir: tempDir,
      configYaml: buildWebApiConfigYaml({ shellPort: mockPort }),
      startHttp: true,
    });
    try {
      assert.ok(app.server !== undefined);
      const res = await app.server.getFastify().inject({
        method: 'POST',
        url: '/api/system/attention',
        headers: { authorization: `Bearer ${TEST_BOSS_TOKEN}` },
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { ok: true, flashed: true });
      assert.equal(shellHits, 1);
    } finally {
      await app.close();
      await new Promise<void>((resolve) => {
        mockShell.close(() => resolve());
      });
      testTmp.removeTestTempDir(tempDir);
    }
  });

  void test.it('#417: ReplyAutoAck auto-acks on send & focused view, keeps blurred unread', async () => {
    const ackedSessions: string[] = [];
    let activeWindow = true;
    let scheduledTimerFn: (() => void) | undefined;
    /** 读取当前已调度的防抖回调。 */
    const readScheduledTimerFn = (): (() => void) | undefined => scheduledTimerFn;
    let cancelledCount = 0;

    const ctrl = replyAutoAck.createReplyAutoAckController({
      isWindowActive: () => activeWindow,
      onAckSession: async (sid) => {
        ackedSessions.push(sid);
      },
      delayMs: 1200,
      setTimer: (fn) => {
        scheduledTimerFn = fn;
        return 7 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {
        cancelledCount += 1;
        scheduledTimerFn = undefined;
      },
    });

    // 1. 发送时立即已读（仅在启用时）
    ctrl.ackSessionOnSend('ses_alpha', false);
    await Promise.resolve();
    assert.deepEqual(ackedSessions, []);

    ctrl.ackSessionOnSend('ses_alpha', true);
    await Promise.resolve();
    assert.deepEqual(ackedSessions, ['ses_alpha']);

    // 2. 后台失焦时绝不自动已读
    activeWindow = false;
    ctrl.scheduleActiveViewAck({ sessionId: 'ses_beta', enabled: true, atBottom: true, unreadCount: 3 });
    assert.equal(readScheduledTimerFn(), undefined);

    // 3. 聚焦且停留在底部时，调度温和防抖并自动已读
    activeWindow = true;
    ctrl.scheduleActiveViewAck({ sessionId: 'ses_beta', enabled: true, atBottom: true, unreadCount: 3 });
    const fireScheduled = readScheduledTimerFn();
    assert.ok(fireScheduled !== undefined);
    fireScheduled();
    await Promise.resolve();
    assert.deepEqual(ackedSessions, ['ses_alpha', 'ses_beta']);

    // 4. 未在底部时取消调度
    ctrl.scheduleActiveViewAck({ sessionId: 'ses_gamma', enabled: true, atBottom: true, unreadCount: 1 });
    assert.ok(readScheduledTimerFn() !== undefined);
    ctrl.scheduleActiveViewAck({ sessionId: 'ses_gamma', enabled: true, atBottom: false, unreadCount: 1 });
    assert.equal(readScheduledTimerFn(), undefined);
    assert.ok(cancelledCount >= 1);

    ctrl.dispose();
  });

  void test.it('#416: broadcastRelayReplied pushes SSE frames while sibling runs stay pending', () => {
    const asyncRuns = new Map<string, routeTypes.AsyncRunState>();
    asyncRuns.set('ses_feishu_shared', {
      sessionId: 'ses_feishu_shared',
      botId: 'main-bot',
      botName: '萧和大管家',
      workspace: 'default',
      kind: 'front',
      channel: 'http',
      activeCount: 3,
      stopEpoch: 0,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const fakeCtx = {
      sessions: {
        get: () => undefined,
      },
    } as unknown as ConstructorParameters<typeof sessionStreamMod.SseStreamHub>[0]['ctx'];

    const hub = new sessionStreamMod.SseStreamHub({
      ctx: fakeCtx,
      asyncRuns,
      isDisposed: () => false,
    });

    const receivedFrames: routeTypes.SseSessionEventPayload[] = [];
    let pumpCalls = 0;
    const mockStream = {
      sessionId: 'ses_feishu_shared',
      getLastSentSeq: () => 0,
      isClosed: () => false,
      isFinalizing: () => false,
      schedulePump: () => {
        pumpCalls += 1;
      },
      sendSessionEvent: (payload: routeTypes.SseSessionEventPayload) => {
        receivedFrames.push(payload);
      },
      close: () => undefined,
    } as unknown as SseSessionStream;

    hub.registerStream(mockStream);
    const delivered = hub.broadcastRelayReplied({
      id: 412,
      direction: 'outbound',
      fromWorker: 'web:boss',
      toWorker: 'claude-worker',
      sessionId: 'ses_feishu_shared',
      originSessionId: '',
      forkFromNodeId: '',
      taskId: '',
      hopCount: 0,
      attachments: [],
      text: '第 1 条并发提问',
      replyText: '第 1 条并发回复已到达',
      state: 'replied',
      createdAt: Date.now() - 1000,
      repliedAt: Date.now(),
    });

    assert.equal(delivered, true);
    assert.equal(pumpCalls, 1);
    assert.equal(receivedFrames.length, 1);
    assert.equal(receivedFrames[0]?.relayMessageId, 412);
    assert.equal(receivedFrames[0]?.reply, '第 1 条并发回复已到达');
    assert.equal(receivedFrames[0]?.state, 'running');
  });

  void test.it('Static contracts: Rust attention/control_api, Main.tsx & BotSessionsTab.tsx', () => {
    const attentionRs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'shell', 'src-tauri', 'src', 'attention.rs'),
      'utf8',
    );
    assert.ok(attentionRs.includes('request_main_window_attention'));
    assert.ok(attentionRs.includes('request_user_attention'));
    assert.ok(attentionRs.includes('UserAttentionType::Informational'));

    const controlApiRs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'shell', 'src-tauri', 'src', 'control_api.rs'),
      'utf8',
    );
    assert.ok(controlApiRs.includes('"/shell/attention"'));
    assert.ok(controlApiRs.includes('ControlRoute::Attention'));

    const mainTsx = fs.readFileSync(path.join(REPO_ROOT, 'web', 'Main.tsx'), 'utf8');
    assert.ok(mainTsx.includes('ReplyQuoteBar'));
    assert.ok(mainTsx.includes('MessageContextMenuWrapper'));
    assert.ok(mainTsx.includes('ReplyOriginQuoteLine'));
    assert.ok(mainTsx.includes('createDesktopAttentionController'));
    assert.ok(mainTsx.includes('createReplyAutoAckController'));

    const replyQuoteBarTsx = fs.readFileSync(path.join(REPO_ROOT, 'web', 'ReplyQuoteBar.tsx'), 'utf8');
    assert.ok(replyQuoteBarTsx.includes("trigger={['contextMenu']}"));

    const botSessionsTabTsx = fs.readFileSync(path.join(REPO_ROOT, 'web', 'BotSessionsTab.tsx'), 'utf8');
    assert.equal(botSessionsTabTsx.includes('{props.botName} · 会话'), false);
  });
});
