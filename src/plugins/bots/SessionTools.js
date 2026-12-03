// @ts-check
/**
 * 积木 AI 会话操控内置工具（归属 bots 插件目录）：
 * listRunningSessions 列出同机器人其他运行中会话；stopSession 停止同机器人的指定前序会话（禁止停止自身）。
 */
import * as workSessionGuard from '../../utils/WorkSessionGuard.js';
import * as harnessPrompt from './HarnessPrompt.js';

/** 两个会话操控工具开放的会话类型。 */
const TOOL_SESSION_KINDS = ['front', 'work'];

/** 仅前台会话可见的追加消息工具会话类型集合。 */
const FRONT_ONLY_SESSION_KINDS = ['front'];

/** 未指定停止原因时写入目标会话的默认原因。 */
const DEFAULT_STOP_REASON = '已被同机器人的新会话停止';

/**
 * 读取会话字符串型扩展字段（空值回退空串，非字符串抛错拦截）。
 * 建议英文：readOptionalScopeKey
 * @param {{ readonly session: import('../../Types.ts').SessionInstance, readonly key: string }} input 会话与键名。
 * @returns {string} 去除首尾空白后的扩展字符串。
 */
function 读取可选隔离域(input) {
  const raw = input.session.读取扩展数据(input.key);
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new Error(`会话隔离域字段 ${input.key} 类型非法`);
  }
  return raw.trim();
}

/**
 * 读取会话生效工作区编号（优先 workspaceId，其次 workspace，缺省返回空串）。
 * 建议英文：readSessionWorkspaceId
 * @param {import('../../Types.ts').SessionInstance} session 目标会话实例。
 * @returns {string} 工作区编号或空串。
 */
function 读取会话工作区标识(session) {
  const wsId = 读取可选隔离域({ session, key: 'workspaceId' });
  if (wsId.length > 0) return wsId;

  return 读取可选隔离域({ session, key: 'workspace' });
}

/**
 * 查询同机器人运行中会话：经 bus 调 sessions.listRunning，严格隔离同 Bot、同隔离域与同工作区，自动排除当前会话。
 * 建议英文：queryRunningSessions
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../Types.ts').SessionInstance,
 * }} input 总线与当前会话。
 * @returns {import('../../Types.ts').SessionInstance[]} 同机器人的其他运行中会话。
 */
export function 查询同机器人运行中会话(input) {
  const botId = harnessPrompt.读取机器人编号({ session: input.session });
  const rawScope = input.session.读取扩展数据('scopeKey');
  let scopeKey = '';
  if (typeof rawScope === 'string') {
    scopeKey = rawScope;
  }
  const currentWsId = 读取会话工作区标识(input.session);
  const running = input.bus.callFn({
    from: 'bots',
    plugin: 'sessions',
    fn: 'listRunning',
    args: [{ botId, excludeId: input.session.row.id, scopeKey, workspaceId: currentWsId }],
    reason: '查询同机器人、同隔离域且同工作区下除当前会话外仍在运行的会话',
  });
  return running.filter((item) => 读取会话工作区标识(item) === currentWsId);
}

/**
 * 构造列出运行中会话工具定义。
 * 建议英文：buildListRunningTool
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
 * @returns {import('../../Types.ts').ToolSpec} listRunningSessions 工具定义。
 */
export function 构造列出运行中会话工具(deps) {
  return {
    name: 'listRunningSessions',
    owner: 'bots',
    description: '列出与当前会话属于同一机器人、且仍在运行的其他会话（不含当前会话），'
      + '返回每个会话的 20 位 ID、开始时刻、已运行秒数与用户首句。',
    parameters: { type: 'object', properties: {}, required: [] },
    sessionKinds: TOOL_SESSION_KINDS,
    run: (input) => 执行列出运行中会话({ bus: deps.bus, input }),
  };
}

/**
 * 执行列出运行中会话：没有其他运行中会话时返回明确文本。
 * 建议英文：runListRunning
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../Types.ts').ToolRunInput,
 * }} params 总线与工具执行入参。
 * @returns {string} 运行中会话摘要文本。
 */
function 执行列出运行中会话(params) {
  const current = params.input.session;
  const others = 查询同机器人运行中会话({ bus: params.bus, session: current });
  if (others.length === 0) return '当前机器人没有其他运行中的会话。';

  return harnessPrompt.构造运行中会话段({ currentId: current.row.id, sessions: others, nowMs: Date.now() });
}

/**
 * 构造停止会话工具定义。
 * 建议英文：buildStopSessionTool
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
 * @returns {import('../../Types.ts').ToolSpec} stopSession 工具定义。
 */
export function 构造停止会话工具(deps) {
  return {
    name: 'stopSession',
    owner: 'bots',
    description: '停止同一机器人下指定的运行中会话（例如用户已纠正或取消的前序任务）。'
      + '只能停止同机器人的其他会话，不能停止当前会话自身；目标已结束或不存在时返回说明，不会报错。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '要停止的 20 位会话 ID' },
        reason: { type: 'string', description: '可选：停止原因，会写入被停止会话的最终回复' },
      },
      required: ['sessionId'],
    },
    requiredParams: ['sessionId'],
    sessionKinds: TOOL_SESSION_KINDS,
    run: (input) => 执行停止会话({ bus: deps.bus, input }),
  };
}

/**
 * 执行停止会话：只在同机器人运行中会话里查目标，禁止停止自身，目标不在时幂等返回。
 * 建议英文：runStopSession
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../Types.ts').ToolRunInput,
 * }} params 总线与工具执行入参。
 * @returns {string} 停止结果说明。
 */
function 执行停止会话(params) {
  const current = params.input.session;
  const args = params.input.args;
  let targetId = '';
  if (typeof args.sessionId === 'string') {
    targetId = args.sessionId.trim();
  }
  // 空 ID、停止自身与子会话反杀父会话属于越权调用错误：抛错后由工具层收敛为 isError 结果回给模型。
  if (targetId.length === 0) {
    throw new Error('sessionId 不能为空');
  }
  if (targetId === current.row.id) {
    throw new Error('不能停止当前会话自身');
  }
  const rawParentId = current.读取扩展数据('forkFromSessionId');
  let parentId = '';
  if (typeof rawParentId === 'string') {
    parentId = rawParentId.trim();
  }
  if (parentId.length > 0 && targetId === parentId) {
    throw new Error('不能停止派生当前会话的父会话');
  }

  // 只在同机器人运行中会话里找目标：不存在、已结束或属于其他机器人时统一幂等返回，不泄漏他人会话信息。
  const others = 查询同机器人运行中会话({ bus: params.bus, session: current });
  const target = others.find((item) => item.row.id === targetId);
  if (target === undefined) return `未停止：同机器人下没有运行中的会话 ${targetId}（可能已结束或不存在）`;
  if (current.row.kind === 'work' && target.row.kind === 'front') {
    throw new Error('工作子会话不能停止前台会话');
  }

  let reason = DEFAULT_STOP_REASON;
  if (typeof args.reason === 'string' && args.reason.trim().length > 0) {
    reason = args.reason.trim();
  }
  target.stop(reason);
  return `已停止：会话 ${targetId}`;
}

/**
 * 构造追加消息到指定会话工具定义（仅对 front 会话开放）。
 * 建议英文：buildAppendToSessionTool
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
 * @returns {import('../../Types.ts').ToolSpec} append_to_session 工具定义。
 */
export function 构造追加到会话工具(deps) {
  return {
    name: 'append_to_session',
    owner: 'bots',
    description: '向同机器人且同隔离域下的指定其他会话追加新用户消息；若目标会话尚未运行（如 done/stopped/idle），'
      + '自动异步唤醒继续执行。禁止追加给当前会话自身或已归档会话。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标 20 位会话 ID' },
        content: { type: 'string', description: '要追加发送给目标会话的消息正文' },
      },
      required: ['sessionId', 'content'],
    },
    requiredParams: ['sessionId', 'content'],
    sessionKinds: FRONT_ONLY_SESSION_KINDS,
    run: (input) => 执行追加到会话({ bus: deps.bus, input }),
  };
}

/**
 * 执行追加到会话：校验 front 会话、同机器人与 scopeKey 隔离并拒绝自身/archived，按需异步唤醒目标 run()。
 * 建议英文：runAppendToSession
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../Types.ts').ToolRunInput,
 * }} params 总线与工具执行入参。
 * @returns {string} 结构化 JSON 执行回执。
 */
function 执行追加到会话(params) {
  const current = params.input.session;
  if (current.row.kind !== 'front') {
    throw new Error('仅前台会话可调用 append_to_session');
  }

  const args = params.input.args;
  let targetId = '';
  if (typeof args.sessionId === 'string') {
    targetId = args.sessionId.trim();
  }
  if (targetId.length === 0) {
    throw new Error('sessionId 不能为空');
  }
  if (targetId === current.row.id) {
    throw new Error('不能向当前会话自身追加消息');
  }

  const rawContent = args.content;
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
    throw new Error('content 不能为空');
  }

  const target = params.bus.callFn({
    from: 'bots',
    plugin: 'sessions',
    fn: 'get',
    args: [targetId],
    reason: '查找同机器人同隔离域目标会话以追加消息并按需唤醒',
  });
  if (target === undefined) {
    throw new Error(`未找到目标会话：${targetId}`);
  }

  const currentBotId = harnessPrompt.读取机器人编号({ session: current });
  const targetBotId = harnessPrompt.读取机器人编号({ session: target });
  if (targetBotId !== currentBotId) {
    throw new Error(`禁止跨机器人向会话 ${targetId} 追加消息`);
  }

  const currentScope = 读取可选隔离域({ session: current, key: 'scopeKey' });
  const targetScope = 读取可选隔离域({ session: target, key: 'scopeKey' });
  if (currentScope !== targetScope) {
    throw new Error(`隔离域越权：禁止跨隔离域向会话 ${targetId} 追加消息`);
  }
  const currentWs = 读取会话工作区标识(current);
  const targetWs = 读取会话工作区标识(target);
  if (currentWs !== targetWs) {
    throw new Error(`工作区越权：禁止跨工作区向会话 ${targetId} 追加消息`);
  }
  if (target.row.state === 'archived') {
    throw new Error(`目标会话 ${targetId} 已归档，禁止追加消息`);
  }

  const wasRunning = target.row.state === 'running';
  let resumed = false;
  if (!wasRunning && target.row.kind === 'work') {
    let parentId = current.row.id;
    const rawParent = target.读取扩展数据('forkFromSessionId');
    if (typeof rawParent === 'string' && rawParent.trim().length > 0) {
      parentId = rawParent.trim();
    }
    workSessionGuard.申请工作并发名额({ parentId });
    let slotTransferred = false;
    try {
      const curMaxSteps = target.读取扩展数据('maxSteps');
      const overMax = typeof curMaxSteps !== 'number'
        || !Number.isInteger(curMaxSteps)
        || curMaxSteps > workSessionGuard.WORK_SESSION_MAX_STEPS;
      if (overMax) {
        target.写入扩展数据({ key: 'maxSteps', value: workSessionGuard.WORK_SESSION_MAX_STEPS });
      }
      target.appendMessage({ content: rawContent });
      const workQueuedCount = target.appendMessages.length;
      resumed = true;
      slotTransferred = true;
      void workSessionGuard
        .带超时运行工作会话({ workSession: target })
        .catch((err) => {
          console.error(`[bots] append_to_session 异步唤醒 work 会话 ${targetId} 失败：${String(err)}`);
        })
        .finally(() => {
          workSessionGuard.释放工作并发名额({ parentId });
        });
      return JSON.stringify({
        ok: true,
        accepted: true,
        delivered: false,
        sessionId: targetId,
        state: target.row.state,
        queuedCount: workQueuedCount,
        resumed,
      });
    } finally {
      if (!slotTransferred) {
        workSessionGuard.释放工作并发名额({ parentId });
      }
    }
  }

  target.appendMessage({ content: rawContent });
  const queuedCount = target.appendMessages.length;
  if (!wasRunning) {
    resumed = true;
    void target.run().catch((err) => {
      console.error(`[bots] append_to_session 异步唤醒会话 ${targetId} 失败：${String(err)}`);
    });
  }

  return JSON.stringify({
    ok: true,
    accepted: true,
    delivered: false,
    sessionId: targetId,
    state: target.row.state,
    queuedCount,
    resumed,
  });
}
