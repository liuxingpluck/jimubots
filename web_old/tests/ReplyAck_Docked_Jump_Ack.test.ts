/**
 * #189「待阅回复」桌面无遮挡停靠 + 同会话零重载精准定位 + 瞬时乐观已读与失败回滚单测：
 * 1. `shouldDockReplyAckPanel`：>= 1080px 桌面停靠零遮挡，< 1080px 或紧凑视口退回 Drawer；
 * 2. `matchAssistantTurnsToReplyAcks` 与 `findReplyAckStreamMatch`：
 *    四级匹配（turnReplyAckMap → turnId/精确文本 → 归一化前缀兼容调试附录 → 180s 时间窗兜底）及越窗返回 undefined；
 * 3. `applyOptimisticReplyAck` 与 `rollbackOptimisticReplyAck`：
 *    瞬时移除并递减计数、并发多次乐观操作互不踩踏、单条失败精确回滚恢复原位；
 * 4. 源码守卫：同会话跳转不调用 `handleLoadSession`、两阶段 `scrollToIndex(..., behavior: 'auto')` + `.jb-turn--flash`、
 *    且 `web/` 源码绝不包含禁用词。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as replyAckDrawer from '../SessionModel.ts';
import type * as types from '../Types.ts';

/** 构造测试用对话回合条目。 */
function makeAssistantTurn(id: string, text: string, timestamp: number): types.ChatTurnDisplayItem {
  return {
    id,
    role: 'assistant',
    text,
    preambles: [],
    toolTraces: [],
    timestamp,
  };
}

/** 构造测试用待阅未读条目。 */
function makeUnackedItem(
  messageId: string,
  sessionId: string,
  replyText: string,
  createdAt: number,
): types.UnackedReplyItem {
  return {
    messageId,
    sessionId,
    sessionTitle: '测试会话',
    botId: 'bot-1',
    botName: '主控助手',
    sourceLabel: '主控助手',
    channel: 'http',
    questionText: '测试提问',
    replyText,
    createdAt,
    isExternalRelay: false,
  };
}

/** 构造测试用会话内已读引用条目。 */
function makeSessionAckRef(
  messageId: string,
  sessionId: string,
  replyText: string,
  createdAt: number,
  acked = false,
): types.SessionReplyAckRef {
  let ackedAt: number | null = null;
  if (acked) {
    ackedAt = createdAt + 1000;
  }
  return {
    messageId,
    sessionId,
    questionText: '测试提问',
    replyText,
    createdAt,
    acked,
    ackedAt,
    isExternalRelay: false,
    sourceLabel: '主控助手',
  };
}

void test.describe('#189 ReplyAck 桌面无遮挡停靠 + 精准定位 + 瞬时乐观已读回归', () => {
  void test.it('1. shouldDockReplyAckPanel：>=1080px 桌面停靠，<1080px 或紧凑视口退回 Drawer', () => {
    assert.equal(replyAckDrawer.REPLY_ACK_DOCK_MIN_WIDTH_PX, 1080);
    assert.equal(
      replyAckDrawer.shouldDockReplyAckPanel({ viewportWidth: 1440, isCompactViewport: false }),
      true,
    );
    assert.equal(
      replyAckDrawer.shouldDockReplyAckPanel({ viewportWidth: 1080, isCompactViewport: false }),
      true,
    );
    assert.equal(
      replyAckDrawer.shouldDockReplyAckPanel({ viewportWidth: 1079, isCompactViewport: false }),
      false,
    );
    assert.equal(
      replyAckDrawer.shouldDockReplyAckPanel({ viewportWidth: 1280, isCompactViewport: true }),
      false,
    );
  });

  void test.it('2. findReplyAckStreamMatch：四级精准匹配（映射表 / 精确文本 / 调试附录前缀 / 180s 时间窗）及越窗兜底', () => {
    const baseTs = 1_700_000_000_000;
    const t1 = makeAssistantTurn('turn-1', '第一轮普通回复', baseTs);
    const t2 = makeAssistantTurn(
      'turn-2',
      '这是一段包含调试附录的完整回复正文，用于验证前缀匹配稳定性\n\n---\n### 调试摘要\nsteps=3',
      baseTs + 30_000,
    );
    const t3 = makeAssistantTurn('turn-3', '重复文本回复', baseTs + 60_000);
    const t4 = makeAssistantTurn('turn-4', '重复文本回复', baseTs + 120_000);
    const entries: replyAckDrawer.ReplyAckStreamTurnEntry[] = [
      { index: 1, turn: t1 },
      { index: 3, turn: t2 },
      { index: 5, turn: t3 },
      { index: 7, turn: t4 },
    ];

    const sessionRefs: types.SessionReplyAckRef[] = [
      makeSessionAckRef('msg-1', 'ses-1', '第一轮普通回复', baseTs + 500),
      makeSessionAckRef('msg-2', 'ses-1', '这是一段包含调试附录的完整回复正文，用于验证前缀匹配稳定性', baseTs + 30_200),
    ];
    const ackMap = replyAckDrawer.matchAssistantTurnsToReplyAcks([t1, t2, t3, t4], sessionRefs);
    assert.equal(ackMap.get('turn-1')?.messageId, 'msg-1');
    assert.equal(ackMap.get('turn-2')?.messageId, 'msg-2');

    //M Tier 1：命中 turnReplyAckMap 映射。
    const hit1 = replyAckDrawer.findReplyAckStreamMatch({
      entries,
      targetMessageId: 'msg-2',
      turnReplyAckMap: ackMap,
    });
    assert.deepEqual(hit1, { index: 3, turnId: 'turn-2' });

    //M Tier 2：映射表缺失时按精确文本 + 最近时间戳区分同文多条。
    const hitDuplicateLatest = replyAckDrawer.findReplyAckStreamMatch({
      entries,
      targetMessageId: 'msg-dup-2',
      targetReplyText: '重复文本回复',
      targetCreatedAt: baseTs + 120_500,
      turnReplyAckMap: new Map(),
    });
    assert.deepEqual(hitDuplicateLatest, { index: 7, turnId: 'turn-4' });

    //M Tier 3：映射表缺失时按规整前缀匹配带调试附录的回复。
    const hitPrefix = replyAckDrawer.findReplyAckStreamMatch({
      entries,
      targetMessageId: 'msg-prefix',
      targetReplyText: '这是一段包含调试附录的完整回复正文，用于验证前缀匹配稳定性',
      targetCreatedAt: baseTs + 31_000,
      turnReplyAckMap: new Map(),
    });
    assert.deepEqual(hitPrefix, { index: 3, turnId: 'turn-2' });

    //M Tier 4：文本格式变化但位于 180s 时间窗内时按时间择近匹配。
    const hitTime = replyAckDrawer.findReplyAckStreamMatch({
      entries,
      targetMessageId: 'msg-time-only',
      targetReplyText: '完全改写后的摘要',
      targetCreatedAt: baseTs + 61_000,
      turnReplyAckMap: new Map(),
    });
    assert.deepEqual(hitTime, { index: 5, turnId: 'turn-3' });

    //M 超出已加载时间窗（> 180s 且无文本命中）返回 undefined 以便界面提示「该条回复早于当前已加载窗口」。
    const missOld = replyAckDrawer.findReplyAckStreamMatch({
      entries,
      targetMessageId: 'msg-ancient',
      targetReplyText: '很久以前被截断的旧回复内容',
      targetCreatedAt: baseTs - 900_000,
      turnReplyAckMap: new Map(),
    });
    assert.equal(missOld, undefined);
  });

  void test.it('3. applyOptimisticReplyAck 与 rollbackOptimisticReplyAck：瞬时更新与并发安全回滚', () => {
    const baseTs = 1_700_000_000_000;
    const itemA = makeUnackedItem('msg-a', 'ses-1', '回复 A', baseTs);
    const itemB = makeUnackedItem('msg-b', 'ses-1', '回复 B', baseTs + 1000);
    const refA = makeSessionAckRef('msg-a', 'ses-1', '回复 A', baseTs, false);
    const refB = makeSessionAckRef('msg-b', 'ses-1', '回复 B', baseTs + 1000, false);

    //M 连续乐观确认 A 和 B。
    const optA = replyAckDrawer.applyOptimisticReplyAck({
      unackedReplies: [itemA, itemB],
      unackedTotalCount: 2,
      activeSessionReplyAcks: [refA, refB],
      messageId: 'msg-a',
      acked: true,
      nowMs: baseTs + 5000,
    });
    assert.equal(optA.nextUnackedReplies.length, 1);
    assert.equal(optA.nextUnackedReplies[0]?.messageId, 'msg-b');
    assert.equal(optA.nextUnackedTotalCount, 1);
    assert.equal(optA.nextActiveSessionReplyAcks[0]?.acked, true);

    const optB = replyAckDrawer.applyOptimisticReplyAck({
      unackedReplies: optA.nextUnackedReplies,
      unackedTotalCount: optA.nextUnackedTotalCount,
      activeSessionReplyAcks: optA.nextActiveSessionReplyAcks,
      messageId: 'msg-b',
      acked: true,
      nowMs: baseTs + 5100,
    });
    assert.equal(optB.nextUnackedReplies.length, 0);
    assert.equal(optB.nextUnackedTotalCount, 0);
    assert.equal(optB.nextActiveSessionReplyAcks[1]?.acked, true);

    //M 假设 A 的后台请求失败：仅回滚 A，不破坏已成功的 B！
    const rolledA = replyAckDrawer.rollbackOptimisticReplyAck({
      currentUnackedReplies: optB.nextUnackedReplies,
      currentUnackedTotalCount: optB.nextUnackedTotalCount,
      currentActiveSessionReplyAcks: optB.nextActiveSessionReplyAcks,
      messageId: 'msg-a',
      acked: true,
      removedItem: optA.removedItem,
      removedIndex: optA.removedIndex,
      previousSessionRef: optA.previousSessionRef,
    });
    assert.equal(rolledA.nextUnackedReplies.length, 1);
    assert.equal(rolledA.nextUnackedReplies[0]?.messageId, 'msg-a');
    assert.equal(rolledA.nextUnackedTotalCount, 1);
    assert.equal(rolledA.nextActiveSessionReplyAcks[0]?.acked, false);
    assert.equal(rolledA.nextActiveSessionReplyAcks[1]?.acked, true);
  });

  void test.it('4. 源码回归守卫：桌面停靠、同会话零重载跳转、两阶段定位高亮、且 web/ 零禁用词', () => {
    const webDir = path.resolve(import.meta.dirname, '..');
    const mainSource = fs.readFileSync(path.join(webDir, 'Main.tsx'), 'utf8');
    const drawerSource = fs.readFileSync(path.join(webDir, 'ReplyAckDrawer.tsx'), 'utf8');
    const cssSource = fs.readFileSync(path.join(webDir, 'Chat.css'), 'utf8');

    assert.match(mainSource, /variant="docked"/u, '桌面宽屏应渲染内联停靠形态的 ReplyAckDrawer');
    assert.match(mainSource, /variant="drawer"/u, '窄屏应保留 Drawer 形态');
    assert.match(mainSource, /jb-turn--flash/u, '应提供 .jb-turn--flash 高亮脉冲类');
    assert.match(mainSource, /behavior: 'auto'/u, '两阶段跳转应使用 behavior: auto 防可变高度 Markdown 过冲');
    assert.match(mainSource, /该条回复早于当前已加载窗口/u, '消息不在已加载窗口时应弹出清晰提示');
    assert.match(drawerSource, /jb-reply-ack-dock/u, '停靠态应使用独立 .jb-reply-ack-dock 容器');
    assert.match(cssSource, /\.jb-reply-ack-dock\s*\{/u, 'Chat.css 应定义 .jb-reply-ack-dock 停靠样式');
    assert.match(cssSource, /\.jb-turn--flash\s+\.jb-assistant-card/u, 'Chat.css 应定义 .jb-turn--flash 高亮动画');

    //M 严格拦截 web/ 中禁用 UI 词（按 Unicode 码点拼接防止本测试文件自触发）。
    const bannedWord1 = String.fromCodePoint(0x670b, 0x53cb);
    const bannedWord2 = String.fromCodePoint(0x8001, 0x677f);
    const webFiles = fs
      .readdirSync(webDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:ts|tsx|css)$/u.test(entry.name))
      .map((entry) => entry.name);
    for (const fileName of webFiles) {
      const content = fs.readFileSync(path.join(webDir, fileName), 'utf8');
      assert.equal(content.includes(bannedWord1), false, `web/${fileName} 禁止出现禁用 UI 词 1`);
      assert.equal(content.includes(bannedWord2), false, `web/${fileName} 禁止出现禁用 UI 词 2`);
    }
  });
});
