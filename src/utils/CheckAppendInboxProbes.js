// @ts-check
/**
 * 积木 AI Session.appendMessages 全生命周期、append_to_session 工具与 bots.receiveMessage 统一收件自检探针：
 * 1. 验证 idle / running(推理中与工具中不插队) / done / stopped / failed 唤醒与 archived 拦截；
 * 2. 验证 append_to_session 对运行中/已完成会话的唤醒、同机器人+scopeKey 隔离与自追加/归档拒绝；
 * 3. 验证 bots.receiveMessage 对多渠道入站、scopeKey 隔离合帧与 metadata 透传的完整闭环。
 */
import * as botsProbes from './CheckBotsProbes.js';
import * as recordUtils from './RecordUtils.js';

/**
 * 挂载确定性模型与工具行为探针，用于测试 appendMessages 推理中与工具执行期队列搬运时机。
 * @param {{
 *   readonly app: import('../Bus.ts').JimuApp,
 *   readonly state: { sessionId: string, toolQueued: boolean, inferQueued: boolean, seenToolBeforeDrain: boolean },
 * }} input 应用与探针共享状态。
 */
function 挂载生命周期探针监听(input) {
  const bus = input.app.bus;
  bus.on({
    module: 'check-probe',
    event: 'session/before-tool',
    handlerName: 'queueDuringToolExec',
    reason: '自检：模拟工具执行期间到达新消息，验证不中途插队进 messages',
    handler: (gate) => {
      if (gate.session.row.id !== input.state.sessionId || input.state.toolQueued) return;

      input.state.toolQueued = true;
      gate.session.appendMessage({ content: '工具执行期间排队' });
      const leaked = gate.session.messages.some((m) => m.text === '工具执行期间排队');
      if (leaked) {
        input.state.seenToolBeforeDrain = true;
      }
    },
  });
  bus.on({
    module: 'check-probe',
    event: 'session/before-model',
    handlerName: 'answerAppendLifecycleProbe',
    reason: '自检：按消息轨迹驱动多轮推理、推理期插队与唤醒复跑',
    handler: (req) => {
      if (req.session.row.id !== input.state.sessionId) return;

      const lastMsg = req.messages[req.messages.length - 1];
      let lastText = '';
      if (lastMsg !== undefined) {
        lastText = lastMsg.text;
      }
      if (lastText === '首句' && !input.state.inferQueued) {
        input.state.inferQueued = true;
        req.session.appendMessage({ content: '推理中插队' });
        req.answer = { text: '先答首句', toolCalls: [] };
        return;
      }
      if (lastText === '推理中插队') {
        req.answer = { text: '', toolCalls: [{ id: 'tc_mid', name: 'list_dir', arguments: {} }] };
        return;
      }
      if (lastText === '工具执行期间排队') {
        req.answer = { text: '工具和排队消息均已答复', toolCalls: [] };
        return;
      }
      req.answer = { text: `复跑回复:${lastText}`, toolCalls: [] };
    },
  });
}

/**
 * 检查 Session.appendMessages 全生命周期（idle/running/done/stopped/failed 唤醒与 archived 拦截）。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查队列全生命周期(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-append-life-', withWeb: false });
  try {
    const sess = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    sess.写入扩展数据({ key: 'workspace', value: 'default' });
    const state = { sessionId: sess.row.id, toolQueued: false, inferQueued: false, seenToolBeforeDrain: false };
    挂载生命周期探针监听({ app: probe.app, state });

    // 1. idle 态压入 appendMessages 时不应直接修改 messages。
    sess.appendMessage({ content: '首句' });
    if (sess.appendMessages.length !== 1 || sess.messages.length !== 0) {
      const qLen = String(sess.appendMessages.length);
      errors.push(`[appendMessages idle 异常] queue=${qLen} msgs=${String(sess.messages.length)}`);
    }

    const rowDone = await sess.run();
    if (rowDone.state !== 'done' || sess.appendMessages.length !== 0 || state.seenToolBeforeDrain) {
      errors.push(`[appendMessages 运行搬运异常] state=${rowDone.state} leaked=${String(state.seenToolBeforeDrain)}`);
    }
    const orderSummary = sess.messages.map((m) => `${m.role}:${m.text}`).join('|');
    const expectedParts = [
      'user:首句',
      'assistant:先答首句',
      'user:推理中插队',
      'assistant:',
      'toolResult:',
      'user:工具执行期间排队',
      'assistant:工具和排队消息均已答复',
    ];
    let lastPos = -1;
    for (const part of expectedParts) {
      const idx = orderSummary.indexOf(part, lastPos + 1);
      if (idx <= lastPos) {
        errors.push(`[appendMessages 时序错乱] 缺少或乱序 ${part}，实际=${orderSummary}`);
        break;
      }
      lastPos = idx;
    }

    // 2. done / stopped / failed 状态再次 appendMessage + run() 平滑重入 running 并完成。
    sess.appendMessage({ content: '已完成再唤醒' });
    const rowAfterDone = await sess.run();
    if (rowAfterDone.state !== 'done' || rowAfterDone.reply !== '复跑回复:已完成再唤醒') {
      errors.push(`[done 唤醒失败] state=${rowAfterDone.state} reply=${rowAfterDone.reply}`);
    }

    sess.stop('测试停止态');
    sess.appendMessage({ content: '已停止再唤醒' });
    const rowAfterStop = await sess.run();
    if (rowAfterStop.state !== 'done' || rowAfterStop.reply !== '复跑回复:已停止再唤醒') {
      errors.push(`[stopped 唤醒失败] state=${rowAfterStop.state} reply=${rowAfterStop.reply}`);
    }

    sess.row.state = 'failed';
    sess.appendMessage({ content: '失败态再唤醒' });
    const rowAfterFail = await sess.run();
    if (rowAfterFail.state !== 'done' || rowAfterFail.reply !== '复跑回复:失败态再唤醒') {
      errors.push(`[failed 唤醒失败] state=${rowAfterFail.state} reply=${rowAfterFail.reply}`);
    }

    const persisted = await probe.app.bus.callFn({
      from: 'check', plugin: 'sessionStore', fn: 'getSessionMessages',
      args: [{ sessionId: sess.row.id }], reason: '自检：验证搬运消息已完整落盘',
    });
    if (!persisted.some((m) => m.text === '推理中插队') || !persisted.some((m) => m.text === '已停止再唤醒')) {
      errors.push('[appendMessages 持久化缺失] sessionStore 未落盘队列搬运消息');
    }

    // 3. archived 态必须严格拦截 appendMessage / send / run。
    sess.row.state = 'archived';
    let blockedAppend = false;
    let blockedSend = false;
    let blockedRun = false;
    try { sess.appendMessage({ content: '禁' }); } catch { blockedAppend = true; }
    try { sess.send('禁'); } catch { blockedSend = true; }
    try { await sess.run(); } catch { blockedRun = true; }
    if (!blockedAppend || !blockedSend || !blockedRun) {
      const detail = `append=${String(blockedAppend)} send=${String(blockedSend)} run=${String(blockedRun)}`;
      errors.push(`[archived 拦截失效] ${detail}`);
    }
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 检查 append_to_session 工具与 bots.receiveMessage 统一渠道收件入口。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查追加工具与统一收件(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-append-tool-', withWeb: false });
  /** @type {() => void} */
  let releaseSlow = () => {};
  const slowGate = new Promise((resolve) => {
    releaseSlow = () => { resolve(undefined); };
  });
  try {
    probe.app.bus.on({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'answerInboxAndToolProbe',
      reason: '自检：响应 append_to_session 唤醒与 bots.receiveMessage 渠道收件',
      handler: async (req) => {
        const lastMsg = req.messages[req.messages.length - 1];
        let text = '';
        if (lastMsg !== undefined) {
          text = lastMsg.text;
        }
        if (text === '慢运行占用') {
          await slowGate;
          req.answer = { text: '慢运行收工', toolCalls: [] };
          return;
        }
        req.answer = { text: `应答:${text}`, toolCalls: [] };
      },
    });

    const caller = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'web' });
    caller.row.state = 'running';
    const targetDone = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'web' });
    targetDone.row.state = 'done';
    const targetRunning = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'web' });
    targetRunning.appendMessage({ content: '慢运行占用' });
    const slowPromise = targetRunning.run();

    const otherBot = botsProbes.创建会话({ app: probe.app, botId: 'bare-bot', channel: 'web' });
    const guestA = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', scopeKey: 'feishu:u1' } }],
      reason: '自检：创建访客 A 会话',
    });
    const guestB = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', scopeKey: 'feishu:u2' } }],
      reason: '自检：创建访客 B 会话',
    });
    const archivedSess = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'web' });
    archivedSess.row.state = 'archived';

    const workCaller = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot' } }],
      reason: '自检：创建 work 会话验证禁止调用 append_to_session',
    });
    workCaller.row.state = 'running';
    const sig = new AbortController().signal;
    /**
     * 辅助调用 append_to_session 工具。
     * @param {import('../Types.ts').SessionInstance} actor 调用方会话。
     * @param {string} sid 目标会话 ID。
     * @param {string} content 消息正文。
     * @returns {Promise<import('../Types.ts').ToolOutcome>} 工具执行结果。
     */
    const callAppend = (actor, sid, content) => {
      const call = { id: `tc_${sid}`, name: 'append_to_session', arguments: { sessionId: sid, content } };
      return probe.app.bus.callFn({
        from: 'check', plugin: 'tools', fn: 'execute',
        args: [{ call, session: actor, signal: sig }],
        reason: '自检：执行 append_to_session 工具测试',
      });
    };

    const resDone = await callAppend(caller, targetDone.row.id, '唤醒已完成会话');
    const doneJson = recordUtils.toPlainObject(JSON.parse(resDone.text));
    if (resDone.isError || doneJson.ok !== true || doneJson.resumed !== true || doneJson.queuedCount !== 1) {
      errors.push(`[append_to_session 唤醒失败] ${resDone.text}`);
    }
    const targetFinished = await botsProbes.等待条件({
      timeoutMs: 2000,
      check: () => targetDone.row.state === 'done' && targetDone.row.reply === '应答:唤醒已完成会话',
    });
    if (!targetFinished) {
      errors.push(`[append_to_session 唤醒未收工] state=${targetDone.row.state} reply=${targetDone.row.reply}`);
    }

    const resRunning = await callAppend(caller, targetRunning.row.id, '运行中追加一句');
    const runJson = recordUtils.toPlainObject(JSON.parse(resRunning.text));
    if (resRunning.isError || runJson.ok !== true || runJson.resumed !== false || runJson.queuedCount !== 1) {
      errors.push(`[append_to_session 运行中追加失败] ${resRunning.text}`);
    }
    releaseSlow();
    await slowPromise;

    const denyCases = [
      { label: '自追加', actor: caller, sid: caller.row.id },
      { label: '跨机器人', actor: caller, sid: otherBot.row.id },
      { label: '已归档', actor: caller, sid: archivedSess.row.id },
      { label: '访客跨他人域', actor: guestA, sid: guestB.row.id },
      { label: '访客越权主人域', actor: guestA, sid: targetDone.row.id },
      { label: 'work子会话禁止调用', actor: workCaller, sid: targetDone.row.id },
    ];
    for (const item of denyCases) {
      const denied = await callAppend(item.actor, item.sid, '越权测试');
      if (!denied.isError) {
        errors.push(`[append_to_session 安全越权未拦] 场景=${item.label}`);
      }
    }
    caller.row.state = 'done';
    workCaller.row.state = 'done';

    // 测试 bots.receiveMessage 多渠道入站、scopeKey 隔离与连发合并。
    const [r1, r2, r3] = await Promise.all([
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 'ou_1',
          scopeKey: 'feishu:ou_1', text: '飞书1', metadata: { chatId: 'oc_9' },
        }],
        reason: '自检：测试 bots.receiveMessage 飞书收件 1',
      }),
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 'ou_1',
          scopeKey: 'feishu:ou_1', text: '飞书2', metadata: { chatId: 'oc_9' },
        }],
        reason: '自检：测试 bots.receiveMessage 飞书收件 2',
      }),
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{ channel: 'feishu', botId: 'demo-bot', sender: 'ou_2', scopeKey: 'feishu:ou_2', text: '访客2' }],
        reason: '自检：测试 bots.receiveMessage 不同 scopeKey 不串并',
      }),
    ]);
    const row1 = await r1.turn.runResult;
    const row3 = await r3.turn.runResult;
    if (
      r1.turn.session.row.id !== r2.turn.session.row.id
      || r1.count !== 2
      || r1.turn.session.row.id === r3.turn.session.row.id
      || r1.turn.session.读取扩展数据('channel') !== 'feishu'
      || r1.turn.session.读取扩展数据('chatId') !== 'oc_9'
      || row1.reply !== '应答:飞书1\n飞书2'
      || row3.reply !== '应答:访客2'
    ) {
      errors.push(`[bots.receiveMessage 异常] r1=${row1.id}(${row1.reply}) r3=${row3.id}(${row3.reply})`);
    }
  } finally {
    releaseSlow();
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 串联执行 appendMessages 全生命周期、append_to_session 与 bots.receiveMessage 探针。
 * 建议英文：checkAppendAndChannelInbox
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查队列与统一收件(input) {
  await 检查队列全生命周期({ errors: input.errors });
  await 检查追加工具与统一收件({ errors: input.errors });
}
