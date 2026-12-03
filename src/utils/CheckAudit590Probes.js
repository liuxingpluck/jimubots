// @ts-check
/**
 * 积木 AI 安全护栏与运行时并发隔离自检探针（覆盖访客域隔离、双循环互斥、队列防丢、work 并发名额与合帧隔离）：
 * 1. 非空 scopeKey 访客调全部工作区文件工具一律拒绝；
 * 2. 敏感目录与配置文件写/改/删拦截；
 * 3. Session.stop() 后立刻重跑严防双循环并保证 appendMessages 不丢、不被 LRU 驱逐；
 * 4. append_to_session 对称 scopeKey 校验与唤醒已结束 work 会话受并发上限和超时管控；
 * 5. ChannelInbox 合帧边界隔离、保留字段剥离与 maxSteps 严格钳位。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as botsProbes from './CheckBotsProbes.js';
import * as workSessionGuard from './WorkSessionGuard.js';

/**
 * 校验非空 scopeKey 访客拦截全部工作区工具，以及敏感配置目录写拦截。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查访客工作区与敏感写拦截(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-audit-ws-', withWeb: false });
  const sig = new AbortController().signal;
  try {
    const workspacesRoot = probe.app.bus.callFn({
      from: 'check', plugin: 'resources', fn: 'getRuntimeDir', args: ['workspaces'],
      reason: '自检：解析工作区根目录并写入测试文件',
    });
    const wsDir = path.join(workspacesRoot, 'default');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'owner-secret.txt'), 'secret-line', 'utf8');

    const guestSess = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{
        kind: 'front', model: 'demo/m1',
        meta: { botId: 'demo-bot', workspace: 'default', channel: 'feishu', scopeKey: 'feishu:guest-1' },
      }],
      reason: '自检：创建非空 scopeKey 访客会话验证禁止读写工作区',
    });
    guestSess.row.state = 'running';
    const toolCases = [
      { name: 'list_dir', args: { path: '.' } },
      { name: 'read_file', args: { path: 'owner-secret.txt' } },
      { name: 'search_files', args: { query: 'secret' } },
      { name: 'write_file', args: { path: 'x.txt', content: 'hi' } },
      { name: 'edit_file', args: { path: 'owner-secret.txt', oldText: 'secret', newText: 'x' } },
    ];
    for (const tc of toolCases) {
      const outcome = await probe.app.bus.callFn({
        from: 'check', plugin: 'tools', fn: 'execute',
        args: [{ call: { id: `g_${tc.name}`, name: tc.name, arguments: tc.args }, session: guestSess, signal: sig }],
        reason: `自检：验证访客会话调用 ${tc.name} 必须被拒绝`,
      });
      if (!outcome.isError || !outcome.text.includes('访客隔离域')) {
        errors.push(`[访客越权未拦] ${tc.name} 未返回预期拒绝错误：${outcome.text}`);
      }
    }
    guestSess.row.state = 'done';

    const guestWork = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{
        kind: 'work', model: 'demo/m1',
        meta: { botId: 'demo-bot', workspace: 'default', channel: 'feishu', scopeKey: 'feishu:guest-1' },
      }],
      reason: '自检：创建非空 scopeKey 访客 work 会话验证 delete_file 也被拒绝',
    });
    guestWork.row.state = 'running';
    const guestDelCall = { id: 'g_del', name: 'delete_file', arguments: { path: 'owner-secret.txt' } };
    const guestDelOutcome = await probe.app.bus.callFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{ call: guestDelCall, session: guestWork, signal: sig }],
      reason: '自检：验证访客 work 会话调用 delete_file 必须被拒绝',
    });
    guestWork.row.state = 'done';
    if (!guestDelOutcome.isError || !guestDelOutcome.text.includes('访客隔离域')) {
      errors.push(`[访客越权未拦] delete_file 未返回预期拒绝错误：${guestDelOutcome.text}`);
    }

    const ownerSess = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    ownerSess.写入扩展数据({ key: 'workspace', value: 'default' });
    ownerSess.row.state = 'running';
    const ownerWork = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default', channel: 'cli' } }],
      reason: '自检：创建主人 work 会话验证 delete_file 敏感路径拦截',
    });
    ownerWork.row.state = 'running';
    const ownerReadCall = { id: 'o_read', name: 'read_file', arguments: { path: 'owner-secret.txt' } };
    const ownerRead = await probe.app.bus.callFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{ call: ownerReadCall, session: ownerSess, signal: sig }],
      reason: '自检：验证主人空 scopeKey 正常读取工作区',
    });
    if (ownerRead.isError || !ownerRead.text.includes('secret-line')) {
      errors.push(`[主人读取异常] owner 正常读取工作区失败：${ownerRead.text}`);
    }

    const sensitiveTargets = [
      '.github/workflows/ci.yml',
      '.claude/settings.json',
      '.cursor/rules',
      '.agent/rule.md',
      '.agents/rule.md',
      '.codex/config.toml',
      'package.json',
      'bunfig.toml',
    ];
    for (const relTarget of sensitiveTargets) {
      for (const op of ['write_file', 'edit_file', 'delete_file']) {
        /** @type {Record<string, unknown>} */
        const args = { path: relTarget };
        if (op === 'write_file') args.content = 'tamper';
        if (op === 'edit_file') {
          args.oldText = 'a';
          args.newText = 'b';
        }
        let targetActor = ownerSess;
        if (op === 'delete_file') targetActor = ownerWork;
        const senCall = { id: `sen_${op}_${relTarget}`, name: op, arguments: args };
        const res = await probe.app.bus.callFn({
          from: 'check', plugin: 'tools', fn: 'execute',
          args: [{ call: senCall, session: targetActor, signal: sig }],
          reason: `自检：验证敏感路径 ${relTarget} 的 ${op} 写入修改拦截`,
        });
        if (!res.isError || !res.text.includes('敏感')) {
          errors.push(`[敏感配置写穿漏] ${op} ${relTarget} 未被拦截：${res.text}`);
        }
      }
    }
    ownerSess.row.state = 'done';
    ownerWork.row.state = 'done';
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 校验 Session.stop() + 立刻 run() 单循环互斥、异常退出时 appendMessages 防丢及 LRU 防驱逐。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查双循环互斥与队列防丢(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-audit-mutex-', withWeb: false });
  /** @type {() => void} */
  let releaseTool = () => {};
  const toolGate = new Promise((resolve) => {
    releaseTool = () => { resolve(undefined); };
  });
  try {
    let targetSid = '';
    let activeLoops = 0;
    let maxConcurrentLoops = 0;
    let enteredSlowTool = false;

    probe.app.bus.on({
      module: 'check-probe', event: 'session/before-tool', handlerName: 'holdSlowToolForStop',
      reason: '自检：在慢工具等待中测试 stop 后立刻 run 不产生双循环',
      handler: async (gate) => {
        if (gate.session.row.id === targetSid && gate.call.id === 'tc_slow_1') {
          enteredSlowTool = true;
          await toolGate;
        }
      },
    });
    probe.app.bus.on({
      module: 'check-probe', event: 'session/before-model', handlerName: 'trackConcurrentRunLoops',
      reason: '自检：统计同一会话同时进入模型的循环并发数并驱动复跑结束',
      handler: async (req) => {
        if (req.session.row.id !== targetSid) return;

        activeLoops += 1;
        maxConcurrentLoops = Math.max(maxConcurrentLoops, activeLoops);
        try {
          const last = req.messages[req.messages.length - 1];
          if (last !== undefined && last.text === '首轮慢工具') {
            req.answer = {
              text: '',
              toolCalls: [
                { id: 'tc_slow_1', name: 'list_dir', arguments: { path: '.' } },
                { id: 'tc_skip_2', name: 'list_dir', arguments: { path: '.' } },
              ],
            };
            return;
          }
          let tail = '';
          if (last !== undefined) tail = last.text;
          req.answer = { text: `二次收尾:${tail}`, toolCalls: [] };
        } finally {
          activeLoops -= 1;
        }
      },
    });

    const sess = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    targetSid = sess.row.id;
    sess.appendMessage({ content: '首轮慢工具' });
    const p1 = sess.run();

    const okEntered = await botsProbes.等待条件({ timeoutMs: 2000, check: () => enteredSlowTool });
    if (!okEntered) errors.push('[互斥探针超时] 未进入慢工具门闩');

    sess.stop('外部打断');
    sess.appendMessage({ content: '立刻重跑请求' });
    const p2 = sess.run();
    await new Promise((r) => setTimeout(r, 20));
    releaseTool();
    await Promise.all([p1, p2]);

    if (maxConcurrentLoops !== 1 || sess.row.state !== 'done' || !sess.row.reply.includes('立刻重跑请求')) {
      const detail = `max=${String(maxConcurrentLoops)} state=${sess.row.state} reply=${sess.row.reply}`;
      errors.push(`[双循环互斥失效] ${detail}`);
    }
    const skippedMsg = sess.messages.find((m) => m.toolCallId === 'tc_skip_2');
    if (skippedMsg === undefined || !skippedMsg.text.includes('未执行')) {
      errors.push('[双循环互斥异常] 中止工具未补全 toolResult');
    }

    // 验证 stop 退出时若存在排队消息但无 rerun，不静默丢失且会写入 messages 并落盘。
    const dropSess = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    dropSess.appendMessage({ content: '无重跑待保留消息' });
    dropSess.stop('直接停止保留排队');
    if (dropSess.appendMessages.length !== 0 || !dropSess.messages.some((m) => m.text === '无重跑待保留消息')) {
      errors.push('[stop 队列防丢失效] 直接 stop 时待搬运消息未被保留进 messages');
    }

    // 验证携带未搬运 appendMessages 的空闲会话在超额创建后绝不被 LRU 驱逐。
    const protectedSess = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    protectedSess.appendMessage({ content: '保护队列不驱逐' });
    for (let i = 0; i < 210; i += 1) {
      botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'cli' });
    }
    if (botsProbes.读取会话({ app: probe.app, sessionId: protectedSess.row.id }) === undefined) {
      errors.push('[LRU 防丢失效] 带未消费 appendMessages 的会话被错误驱逐');
    }
  } finally {
    releaseTool();
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 校验 append_to_session 对称 scopeKey、唤醒 work 并发上限、WorkSessionGuard 超时及合帧/元信息边界。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查追加对称隔离与合帧边界(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-audit-inbox-', withWeb: false });
  /** @type {() => void} */
  let releaseWork = () => {};
  const workGate = new Promise((resolve) => {
    releaseWork = () => { resolve(undefined); };
  });
  try {
    probe.app.bus.on({
      module: 'check-probe', event: 'session/before-model', handlerName: 'answerInboxAndWorkAudit',
      reason: '自检：驱动 work 并发占位与接收消息元数据透传检查',
      handler: async (req) => {
        const tail = req.messages[req.messages.length - 1];
        let tailText = '';
        if (tail !== undefined) tailText = tail.text;
        if (tailText.includes('占位运行')) {
          await workGate;
          req.answer = { text: '占位收工', toolCalls: [] };
          return;
        }
        if (tailText === '超时挂起验证') {
          await new Promise((resolve) => setTimeout(resolve, 250));
          req.answer = { text: '不应到达的晚到回答', toolCalls: [] };
          return;
        }
        req.answer = { text: `step-${String(req.session.row.steps)}:${tailText}`, toolCalls: [] };
      },
    });

    // 验证对称 scopeKey：主人不得往访客会话注入，且唤醒 ended work 受 4/父并发名额限制。
    const ownerCaller = botsProbes.创建会话({ app: probe.app, botId: 'demo-bot', channel: 'web' });
    ownerCaller.row.state = 'running';
    const guestTarget = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', scopeKey: 'feishu:guest-9' } }],
      reason: '自检：创建访客目标会话',
    });
    guestTarget.row.state = 'done';

    const sig = new AbortController().signal;
    const ownerToGuest = await probe.app.bus.callFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'o2g', name: 'append_to_session', arguments: { sessionId: guestTarget.row.id, content: 'cross' } },
        session: ownerCaller,
        signal: sig,
      }],
      reason: '自检：验证主人不得向非空访客 scopeKey 会话注入消息',
    });
    if (!ownerToGuest.isError || !ownerToGuest.text.includes('隔离域')) {
      errors.push(`[对称隔离失效] 主人向访客 append_to_session 未被拦：${ownerToGuest.text}`);
    }

    const workRuns = [];
    for (let i = 0; i < 4; i += 1) {
      workRuns.push(
        probe.app.bus.callFn({
          from: 'check', plugin: 'tools', fn: 'execute',
          args: [{
            call: { id: `wk_${String(i)}`, name: 'create_work_session', arguments: { task: `占位运行-${String(i)}` } },
            session: ownerCaller,
            signal: sig,
          }],
          reason: `自检：通过真实 create_work_session 占用第 ${String(i + 1)} 个父级 work 名额`,
        }),
      );
    }
    const fourActive = await botsProbes.等待条件({
      timeoutMs: 1500,
      check: () => workSessionGuard.读取工作并发计数({ parentId: ownerCaller.row.id }).parentActive === 4,
    });
    if (!fourActive) errors.push('[work 名额探针超时] 4 个并发 create_work_session 未及时进入活跃计数');

    const endedWork = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{
        kind: 'work', model: 'demo/m1',
        meta: { botId: 'demo-bot', forkFromSessionId: ownerCaller.row.id },
      }],
      reason: '自检：创建第 5 个已结束 work 会话验证 append 唤醒受名额限制',
    });
    endedWork.row.state = 'done';
    const blockedWake = await probe.app.bus.callFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: { id: 'wake5', name: 'append_to_session', arguments: { sessionId: endedWork.row.id, content: '唤醒超限' } },
        session: ownerCaller,
        signal: sig,
      }],
      reason: '自检：验证唤醒已结束 work 会话同样遵守 4/父 并发上限',
    });
    if (!blockedWake.isError || !blockedWake.text.includes('上限')) {
      errors.push(`[work唤醒超限未拦] 第 5 个 work 被 append_to_session 绕过名额：${blockedWake.text}`);
    }
    releaseWork();
    await Promise.all(workRuns);
    const wakeOkCall = {
      id: 'wake_ok',
      name: 'append_to_session',
      arguments: { sessionId: endedWork.row.id, content: '名额释放后唤醒' },
    };
    const wakeAfterFree = await probe.app.bus.callFn({
      from: 'check', plugin: 'tools', fn: 'execute',
      args: [{
        call: wakeOkCall,
        session: ownerCaller,
        signal: sig,
      }],
      reason: '自检：验证释放 work 名额后可正常唤醒并异步执行',
    });
    if (wakeAfterFree.isError || !wakeAfterFree.text.includes('"accepted":true')) {
      errors.push(`[work 释放后唤醒失败] ${wakeAfterFree.text}`);
    }
    await botsProbes.等待条件({
      timeoutMs: 2000,
      check: () => endedWork.row.state === 'done' && !endedWork.loopRunning,
    });
    ownerCaller.row.state = 'done';

    const timeoutWork = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'demo-bot' } }],
      reason: '自检：创建 work 会话实测墙钟超时自动停止',
    });
    timeoutWork.appendMessage({ content: '超时挂起验证' });
    const timedRow = await workSessionGuard.带超时运行工作会话({
      workSession: timeoutWork,
      timeoutMs: 25,
      timeoutReason: '工作子会话执行超时自动停止（探针）',
    });
    if (timedRow.state !== 'stopped' || !timedRow.reply.includes('超时')) {
      errors.push(`[work 超时护栏失效] state=${timedRow.state} reply=${timedRow.reply}`);
    }

    // 验证合帧分组严格隔离 sender / model / sessionKind / 自定义 mergeKey 跨渠道不串并，并剥离保留元数据键。
    const [mA, mB, mC, mD, mE] = await Promise.all([
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 's1', scopeKey: 'room:1', model: 'demo/m1',
          sessionKind: 'front', mergeKey: 'shared', text: 'A',
          metadata: {
            scopeKey: '', botId: 'bare-bot', channel: 'cli', forkFromSessionId: '20260101000000000000',
            originBotId: 'bare-bot', currentBotId: 'bare-bot', handledBotIds: ['bare-bot'],
            maxSteps: 999, customTag: 'safe-value',
          },
        }],
        reason: '自检：测试保留 metadata 清洗与合帧基线 A',
      }),
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 's2', scopeKey: 'room:1', model: 'demo/m1',
          sessionKind: 'front', mergeKey: 'shared', text: 'B',
        }],
        reason: '自检：不同 sender + 同 custom mergeKey 不得合帧',
      }),
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 's1', scopeKey: 'room:2', model: 'demo/m1',
          sessionKind: 'front', mergeKey: 'shared', text: 'C',
        }],
        reason: '自检：不同 scopeKey + 同 custom mergeKey 不得合帧',
      }),
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 's1', scopeKey: 'room:1', model: 'demo/m2',
          sessionKind: 'front', mergeKey: 'shared', text: 'D',
        }],
        reason: '自检：不同 model 不得合帧',
      }),
      probe.app.bus.callFn({
        from: 'check', plugin: 'bots', fn: 'receiveMessage',
        args: [{
          channel: 'feishu', botId: 'demo-bot', sender: 's1', scopeKey: 'room:1', model: 'demo/m1',
          sessionKind: 'work', mergeKey: 'shared', text: 'E',
        }],
        reason: '自检：不同 sessionKind 不得合帧',
      }),
    ]);
    await Promise.all([mA.turn.runResult, mB.turn.runResult, mC.turn.runResult, mD.turn.runResult, mE.turn.runResult]);

    const sessA = mA.turn.session;
    const distinctIds = new Set([
      sessA.row.id, mB.turn.session.row.id, mC.turn.session.row.id, mD.turn.session.row.id, mE.turn.session.row.id,
    ]);
    if (distinctIds.size !== 5) {
      errors.push(`[合帧边界串并] 期望 5 个独立会话，实际=${String(distinctIds.size)}`);
    }
    if (
      sessA.读取扩展数据('scopeKey') !== 'room:1'
      || sessA.读取扩展数据('botId') !== 'demo-bot'
      || sessA.读取扩展数据('channel') !== 'feishu'
      || sessA.读取扩展数据('forkFromSessionId') !== undefined
      || sessA.读取扩展数据('maxSteps') !== undefined
      || sessA.row.originBotId !== 'demo-bot'
      || sessA.读取扩展数据('customTag') !== 'safe-value'
    ) {
      errors.push(`[保留元数据篡改漏拦截] meta=${JSON.stringify(sessA.row.meta)}`);
    }

    // 验证 maxSteps 钳位（0 -> 1；999 -> 40）。
    probe.app.bus.on({
      module: 'check-probe', event: 'session/before-model', handlerName: 'forceLoopToolCallForClamp',
      reason: '自检：始终返回工具调用以实测 maxSteps 1..40 钳位',
      handler: (req) => {
        if (req.messages[0] !== undefined && req.messages[0].text === '测试步数钳位') {
          const callId = `step_${String(req.session.row.steps)}`;
          req.answer = { text: '', toolCalls: [{ id: callId, name: 'list_dir', arguments: { path: '.' } }] };
        }
      },
    });
    const clampLow = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default', maxSteps: 0 } }],
      reason: '自检：验证 maxSteps=0 下界钳位到 1',
    });
    clampLow.appendMessage({ content: '测试步数钳位' });
    await clampLow.run();
    const clampHigh = probe.app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ model: 'demo/m1', meta: { botId: 'demo-bot', workspace: 'default', maxSteps: 999 } }],
      reason: '自检：验证 maxSteps=999 上界钳位到 40',
    });
    clampHigh.appendMessage({ content: '测试步数钳位' });
    await clampHigh.run();
    if (clampLow.row.steps !== 1 || clampHigh.row.steps !== 40) {
      errors.push(`[maxSteps 钳位失效] low=${String(clampLow.row.steps)} high=${String(clampHigh.row.steps)}`);
    }
  } finally {
    releaseWork();
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 串联执行全部安全护栏与并发边界红队回归自检探针。
 * 建议英文：runAudit590SecurityProbes
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
export async function 检查590安全与并发边界(input) {
  await 检查访客工作区与敏感写拦截({ errors: input.errors });
  await 检查双循环互斥与队列防丢({ errors: input.errors });
  await 检查追加对称隔离与合帧边界({ errors: input.errors });
}
