/**
 * web/SessionModel.ts 单元测试：
 * 覆盖严格 botId 隔离（消除同名 Bot / 空 botId 串会话）、每 Bot 30 条 / 总 300 条截断、
 * 本地隐藏会话防复活、切 Bot 优先级记忆、按 Bot 活动摘要与 deriveSessionRunState 状态机全边界。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as sessionModel from '../SessionModel.ts';
import type * as types from '../Types.ts';

/** 构造测试用 BotProfile。 */
function makeBot(id: string, name: string, helperWorkerId?: string): types.BotProfile {
  let exclusiveHelper: types.BotExclusiveHelperInfo | undefined;
  if (helperWorkerId !== undefined) {
    exclusiveHelper = { workerId: helperWorkerId, displayName: `Ext-${helperWorkerId}` };
  }
  return {
    id,
    name,
    model: 'openai/gpt-5',
    workspace: 'default',
    exclusiveHelper,
  };
}

/** 构造测试用 LocalSessionSummary。 */
function makeSession(
  overrides: Partial<types.LocalSessionSummary> & { readonly id: string; readonly botId: string },
): types.LocalSessionSummary {
  return {
    id: overrides.id,
    title: overrides.title ?? `Title ${overrides.id}`,
    botId: overrides.botId,
    botName: overrides.botName ?? '助手',
    model: overrides.model ?? 'openai/gpt-5',
    workspace: overrides.workspace ?? 'default',
    state: overrides.state ?? 'done',
    steps: overrides.steps ?? 1,
    kind: overrides.kind ?? 'front',
    channel: overrides.channel,
    originSessionId: overrides.originSessionId,
    taskId: overrides.taskId,
    relayPending: overrides.relayPending,
    updatedAt: overrides.updatedAt ?? 1_000,
  };
}

void test.describe('web/SessionModel.ts 严格按 Bot 隔离与运行态派生测试', () => {
  void test.it('selectSessionsForBot 与 matchesBotSession：严格按 botId 隔离，禁止 botName 兜底', () => {
    const botA = makeBot('bot-a', '助手');
    const botB = makeBot('bot-b', '助手');
    const sessions: types.LocalSessionSummary[] = [
      makeSession({ id: 'ses_a1', botId: 'bot-a', botName: '助手', updatedAt: 300 }),
      makeSession({ id: 'ses_a2_bg', botId: 'bot-a', botName: '助手', kind: 'background', updatedAt: 250 }),
      makeSession({ id: 'ses_b1', botId: 'bot-b', botName: '助手', updatedAt: 400 }),
      makeSession({ id: 'ses_orphan', botId: '', botName: '助手', updatedAt: 500 }),
      makeSession({ id: 'ses_guest', botId: 'bot-a', kind: 'guest', updatedAt: 600 }),
      makeSession({ id: 'peer_1234', botId: 'bot-a', kind: 'front', updatedAt: 700 }),
      makeSession({ id: 'ses_a_hidden', botId: 'bot-a', updatedAt: 800 }),
    ];

    const hidden = new Set<string>(['ses_a_hidden']);
    const bucketA = sessionModel.selectSessionsForBot({ sessions, botId: botA.id, hiddenIds: hidden });
    assert.deepEqual(
      bucketA.front.map((s) => s.id),
      ['ses_a1'],
      '同名 Bot 与空 botId 历史条目不得串入 bot-a 前台列表，且 guest/peer_/hidden 必须被过滤',
    );
    assert.deepEqual(
      bucketA.background.map((s) => s.id),
      ['ses_a2_bg'],
    );

    const bucketB = sessionModel.selectSessionsForBot({ sessions, botId: botB.id, hiddenIds: hidden });
    assert.deepEqual(
      bucketB.front.map((s) => s.id),
      ['ses_b1'],
    );

    const bucketEmpty = sessionModel.selectSessionsForBot({ sessions, botId: '', hiddenIds: hidden });
    assert.equal(bucketEmpty.front.length, 0);
    assert.equal(bucketEmpty.background.length, 0);

    assert.equal(sessionModel.matchesBotSession(sessions[3]!, botA), false, '空 botId 严禁按 botName 吞并');
  });

  void test.it('capSessionsPerBot 与 mergeLocalAndServerSessions：每 Bot 30 条 / 总 300 条且隐藏会话不复活', () => {
    const manySessions: types.LocalSessionSummary[] = [];
    for (let idx = 0; idx < 45; idx += 1) {
      manySessions.push(makeSession({ id: `ses_hot_${String(idx)}`, botId: 'bot-hot', updatedAt: 10_000 + idx }));
    }
    manySessions.push(makeSession({ id: 'ses_cold_1', botId: 'bot-cold', updatedAt: 100 }));

    const capped = sessionModel.capSessionsPerBot(manySessions);
    const hotCount = capped.filter((s) => s.botId === 'bot-hot').length;
    const coldCount = capped.filter((s) => s.botId === 'bot-cold').length;
    assert.equal(hotCount, sessionModel.MAX_SESSIONS_PER_BOT);
    assert.equal(coldCount, 1, '冷门 Bot 会话不得被活跃 Bot 挤出');

    const hidden = new Set<string>(['ses_hidden_1']);
    const merged = sessionModel.mergeLocalAndServerSessions(
      [makeSession({ id: 'ses_local_1', botId: 'bot-a', updatedAt: 100 })],
      [
        {
          id: 'ses_hidden_1',
          botId: 'bot-a',
          botName: 'A',
          workspace: 'default',
          state: 'done',
          steps: 2,
          reply: 'should stay hidden',
          createdAt: 200,
          updatedAt: 200,
        },
        {
          id: 'ses_srv_2',
          botId: 'bot-a',
          botName: 'A',
          workspace: 'default',
          state: 'done',
          steps: 3,
          reply: 'visible',
          createdAt: 300,
          updatedAt: 300,
        },
      ],
      hidden,
    );
    assert.equal(merged.some((s) => s.id === 'ses_hidden_1'), false, '隐藏会话不得被服务端同步复活');
    assert.equal(merged.some((s) => s.id === 'ses_srv_2'), true);
  });

  void test.it('pickSessionForBotEntry：草稿优先 > lastViewed > 最新 front > undefined', () => {
    const botA = makeBot('bot-a', 'Bot A');
    const sessions: types.LocalSessionSummary[] = [
      makeSession({ id: 'ses_old', botId: 'bot-a', updatedAt: 100 }),
      makeSession({ id: 'ses_new', botId: 'bot-a', updatedAt: 500 }),
    ];

    // 1. 存在未发空白草稿时返回 undefined
    assert.equal(
      sessionModel.pickSessionForBotEntry({
        bot: botA,
        sessions,
        hiddenIds: new Set(),
        lastSessionByBot: { 'bot-a': 'ses_old' },
        hasNewSessionDraft: true,
      }),
      undefined,
    );

    // 2. 命中 lastViewed 时回到上次查看会话
    assert.equal(
      sessionModel.pickSessionForBotEntry({
        bot: botA,
        sessions,
        hiddenIds: new Set(),
        lastSessionByBot: { 'bot-a': 'ses_old' },
        hasNewSessionDraft: false,
      })?.id,
      'ses_old',
    );

    // 3. lastViewed 被隐藏时回退最新 front
    assert.equal(
      sessionModel.pickSessionForBotEntry({
        bot: botA,
        sessions,
        hiddenIds: new Set(['ses_old']),
        lastSessionByBot: { 'bot-a': 'ses_old' },
        hasNewSessionDraft: false,
      })?.id,
      'ses_new',
    );
  });

  void test.it('buildBotActivityMap：按 botId 与 exclusiveHelper.workerId 精准聚合未读/运行/外部待回', () => {
    const botA = makeBot('bot-a', 'Bot A');
    const botExt = makeBot('bot-ext', 'Bot Ext', 'worker-alpha');
    const sessions: types.LocalSessionSummary[] = [
      makeSession({ id: 'ses_a_run', botId: 'bot-a', state: 'running', updatedAt: 100 }),
      makeSession({
        id: 'ses_ext_relay',
        botId: 'bot-ext',
        state: 'running',
        relayPending: { workerId: 'worker-alpha', displayName: 'Alpha', forwardedAt: 100 },
        updatedAt: 200,
      }),
    ];
    const unacked: types.UnackedReplyItem[] = [
      {
        messageId: 'm1',
        sessionId: 'ses_ext_relay',
        sessionTitle: 'Ext',
        botId: 'worker-alpha',
        botName: 'Alpha',
        sourceLabel: 'Alpha',
        channel: 'relay',
        questionText: 'q',
        replyText: 'a',
        createdAt: 300,
        isExternalRelay: true,
      },
      {
        messageId: 'm2',
        sessionId: 'ses_unknown',
        sessionTitle: 'Unknown',
        botId: 'orphan-worker',
        botName: 'Orphan',
        sourceLabel: 'Orphan',
        channel: 'relay',
        questionText: 'q',
        replyText: 'a',
        createdAt: 301,
        isExternalRelay: true,
      },
    ];

    const map = sessionModel.buildBotActivityMap({ sessions, unackedItems: unacked, bots: [botA, botExt] });
    assert.deepEqual(map.get('bot-a'), { runningCount: 1, relayPendingCount: 0, unackedCount: 0 });
    assert.deepEqual(map.get('bot-ext'), { runningCount: 0, relayPendingCount: 1, unackedCount: 1 });
  });

  void test.it('deriveSessionRunState：覆盖 10+ 关键场景（@@ 窗口、接管历史本地运行、89s/91s 软超时边界、failed 气泡）', () => {
    const baseNow = 200_000;

    // 1. 完全空闲
    const rIdle = sessionModel.deriveSessionRunState({
      sessionState: 'idle',
      relayPending: undefined,
      activePending: [],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.deepEqual(rIdle, { kind: 'idle', canStop: false, blocksHotReload: false });

    // 2. 本地模型运行中（即使 Bot 后来被接管，只看会话证据 -> 可停止且阻塞热更新）
    const rLocal = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: undefined,
      activePending: [],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.deepEqual(rLocal, { kind: 'local_streaming', canStop: true, blocksHotReload: true });

    // 3. 普通本地消息 POST 投递中 -> delivering，不可停止但阻塞热更新
    const rDeliverLocal = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: undefined,
      activePending: [{ status: 'queued', isRelayBoundTurn: false }],
      submittingPostCount: 1,
      nowMs: baseNow,
    });
    assert.deepEqual(rDeliverLocal, { kind: 'delivering', canStop: false, blocksHotReload: true });

    // 4. @@ 外部派发 POST 投递中 -> delivering，不可停止且不阻塞热更新
    const rDeliverRelay = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: undefined,
      activePending: [{ status: 'queued', isRelayBoundTurn: true }],
      submittingPostCount: 1,
      nowMs: baseNow,
    });
    assert.deepEqual(rDeliverRelay, { kind: 'delivering', canStop: false, blocksHotReload: false });

    // 5. @@ 外部派发已 202 accepted 但 relayPending 尚未落盘 -> relay_dispatched，绝不误显停止键
    const rAtAtWindow = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: undefined,
      activePending: [{ status: 'accepted', isRelayBoundTurn: true }],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.deepEqual(rAtAtWindow, { kind: 'relay_dispatched', canStop: false, blocksHotReload: false });

    // 6. 只有 failed 气泡 + done -> idle
    const rFailedOnly = sessionModel.deriveSessionRunState({
      sessionState: 'done',
      relayPending: undefined,
      activePending: [{ status: 'failed', isRelayBoundTurn: true }],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.equal(rFailedOnly.kind, 'idle');

    // 7. 只有 failed 气泡 + running -> local_streaming
    const rFailedWithLocal = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: undefined,
      activePending: [{ status: 'failed', isRelayBoundTurn: true }],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.equal(rFailedWithLocal.kind, 'local_streaming');
    assert.equal(rFailedWithLocal.canStop, true);

    // 8. relayPending 89 秒（未超时）
    const rRelay89 = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: { workerId: 'ext-1', displayName: 'Ext One', forwardedAt: baseNow - 89_000 },
      activePending: [],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.equal(rRelay89.kind, 'relay_dispatched');
    assert.equal(rRelay89.canStop, false);
    assert.equal(rRelay89.blocksHotReload, false);
    assert.equal(rRelay89.relayWorkerName, 'Ext One');

    // 9. relayPending 90 秒整（未超过 > 阈值）
    const rRelay90 = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: { workerId: 'ext-1', displayName: 'Ext One', forwardedAt: baseNow - 90_000 },
      activePending: [],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.equal(rRelay90.kind, 'relay_dispatched');

    // 10. relayPending 91 秒（超过软超时 -> relay_overdue）
    const rRelay91 = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: { workerId: 'ext-1', displayName: 'Ext One', forwardedAt: baseNow - 91_000 },
      activePending: [],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.equal(rRelay91.kind, 'relay_overdue');
    assert.equal(rRelay91.canStop, false);
    assert.equal(rRelay91.blocksHotReload, false);

    // 11. 混合 pending（一条普通 + 一条 relay）+ submittingPostCount=0 + running -> local_streaming
    const rMixedPending = sessionModel.deriveSessionRunState({
      sessionState: 'running',
      relayPending: undefined,
      activePending: [
        { status: 'accepted', isRelayBoundTurn: true },
        { status: 'accepted', isRelayBoundTurn: false },
      ],
      submittingPostCount: 0,
      nowMs: baseNow,
    });
    assert.equal(rMixedPending.kind, 'local_streaming');
    assert.equal(rMixedPending.canStop, true);
  });
});
