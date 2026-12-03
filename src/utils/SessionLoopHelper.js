// @ts-check
/**
 * 积木 AI 会话推理循环与缓存清理辅助模块：
 * 承载单步模型/工具链推进、最大步数钳位、运行中会话筛选与空闲缓存回收逻辑，保持 Sessions.js 主文件精简。
 */

/** 默认单场会话防死循环安全步数上限。 */
export const DEFAULT_MAX_LOOP_STEPS = 40;

/**
 * 解析单场会话允许的最大推理步数上限（严格钳位在 1..DEFAULT_MAX_LOOP_STEPS 闭区间）。
 * 建议英文：resolveSessionMaxSteps
 * @param {import('../Types.ts').SessionInstance} session 目标会话实例。
 * @returns {number} 合法正整数步数上限。
 */
export function 解析会话最大步数(session) {
  const rawMax = session.读取扩展数据('maxSteps');
  if (typeof rawMax === 'number' && Number.isFinite(rawMax)) {
    const intVal = Math.floor(rawMax);
    if (intVal < 1) return 1;

    return Math.min(DEFAULT_MAX_LOOP_STEPS, intVal);
  }
  return DEFAULT_MAX_LOOP_STEPS;
}

/**
 * 按 20 位会话 ID 升序比较（即按创建时间先后）。
 * 建议英文：compareSessionId
 * @param {import('../Types.ts').SessionInstance} left 左侧会话。
 * @param {import('../Types.ts').SessionInstance} right 右侧会话。
 * @returns {number} 排序比较值。
 */
export function 按会话编号升序(left, right) {
  return left.row.id.localeCompare(right.row.id);
}

/**
 * 读取内存会话实例的生效工作区编号（优先 workspaceId，其次兼容 workspace）。
 * 建议英文：readSessionWorkspaceId
 * @param {import('../Types.ts').SessionInstance} session 目标会话实例。
 * @returns {string} 归一化工作区编号（缺省为空串）。
 */
function 读取会话工作区标识(session) {
  const rawWsId = session.读取扩展数据('workspaceId');
  if (typeof rawWsId === 'string' && rawWsId.trim().length > 0) return rawWsId.trim();

  const rawWs = session.读取扩展数据('workspace');
  if (typeof rawWs === 'string' && rawWs.trim().length > 0) return rawWs.trim();

  return '';
}

/**
 * 筛选同一机器人、同一隔离域及同工作区下正在运行的内存会话实例（按 20 位 ID 升序）。
 * 建议英文：filterRunningSessions
 * @param {{
 *   readonly sessions: Iterable<import('../Types.ts').SessionInstance>,
 *   readonly query: import('../Types.ts').RunningSessionQuery,
 * }} input 内存会话集合与筛选条件。
 * @returns {import('../Types.ts').SessionInstance[]} 命中的运行中会话列表。
 */
export function 筛选运行中同Bot会话(input) {
  /** @type {import('../Types.ts').SessionInstance[]} */
  const matched = [];
  let expectedScope = '';
  if (typeof input.query.scopeKey === 'string') {
    expectedScope = input.query.scopeKey;
  }
  let expectedWorkspace = '';
  if (typeof input.query.workspaceId === 'string') {
    expectedWorkspace = input.query.workspaceId.trim();
  }
  for (const session of input.sessions) {
    const isRunning = session.row.state === 'running';
    const isExcluded = session.row.id === input.query.excludeId;
    const isSameBot = session.读取扩展数据('botId') === input.query.botId;
    const rawScope = session.读取扩展数据('scopeKey');
    let sessionScope = '';
    if (typeof rawScope === 'string') {
      sessionScope = rawScope;
    }
    const workspaceMatched = expectedWorkspace.length === 0 || 读取会话工作区标识(session) === expectedWorkspace;
    if (isRunning && !isExcluded && isSameBot && sessionScope === expectedScope && workspaceMatched) {
      matched.push(session);
    }
  }
  matched.sort(按会话编号升序);
  return matched;
}

/**
 * 当缓存超过上限时，从最旧条目开始清理非 running 且无待搬运消息的空闲会话。
 * 建议英文：evictExtraIdleSessions
 * @param {{
 *   readonly sessionRecords: Map<string, import('../Types.ts').SessionInstance>,
 *   readonly maxCachedSessions: number,
 * }} input 会话缓存 Map 与最大缓存容量。
 */
export function 清理空闲会话记录(input) {
  if (input.sessionRecords.size <= input.maxCachedSessions) return;

  for (const [id, session] of input.sessionRecords.entries()) {
    if (input.sessionRecords.size <= input.maxCachedSessions) {
      break;
    }
    // 仅清理非运行中且无待搬运消息的空闲会话，避免驱逐活跃实例或丢失队列消息。
    if (session.row.state !== 'running' && !session.loopRunning && session.appendMessages.length === 0) {
      input.sessionRecords.delete(id);
    }
  }
}

/**
 * 顺序执行模型请求的工具调用，逐个经关口三/关口四审查并写入历史；中途喊停或抛错时为剩余调用补写中止结果。
 * 建议英文：executeToolCallChain
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly session: import('../Types.ts').SessionInstance,
 *   readonly toolCalls: readonly import('../Types.ts').ToolCall[],
 *   readonly signal: AbortSignal,
 *   readonly emitAfterTool: (toolDone: import('../Types.ts').ToolDone) => Promise<unknown>,
 *   readonly appendMessage: (msg: import('../Types.ts').SessionMessage) => void,
 *   readonly stopSession: (reason: string) => void,
 * }} input 工具链执行所需的总线、会话实例与阶段回调。
 * @returns {Promise<'continue' | 'halt'>} 关口四喊停返回 `'halt'`，否则返回 `'continue'`。
 */
export async function 执行工具调用链(input) {
  let doneCount = 0;
  try {
    for (const toolCall of input.toolCalls) {
      // 经 Tools.execute 过关口三执行单个工具，再过关口四审查或改写结果后追加进历史。
      const toolOutcome = await input.bus.callFn({
        from: 'sessions',
        plugin: 'tools',
        fn: 'execute',
        args: [{ call: toolCall, session: input.session, signal: input.signal }],
        reason: '经关口三审查并执行单次工具调用',
      });
      /** @type {import('../Types.ts').ToolDone} */
      const toolDone = { session: input.session, call: toolCall, outcome: toolOutcome };
      await input.emitAfterTool(toolDone);
      input.appendMessage({
        role: 'toolResult',
        text: toolDone.outcome.text,
        toolCallId: toolCall.id,
        isError: toolDone.outcome.isError,
        timestamp: Date.now(),
      });
      doneCount += 1;
      if (toolDone.stop !== undefined) {
        input.stopSession(toolDone.stop);
        return 'halt';
      }
      if (input.signal.aborted || input.session.row.state !== 'running') return 'halt';
    }
    return 'continue';
  } finally {
    // 中途喊停或抛错时，为剩余未回写结果的工具调用逐个补写中止结果，保证下轮 tool_calls 与 tool 消息成对。
    for (const skipped of input.toolCalls.slice(doneCount)) {
      const text = '未执行：本轮工具链已中止';
      input.appendMessage({ role: 'toolResult', text, toolCallId: skipped.id, isError: true, timestamp: Date.now() });
    }
  }
}

/**
 * 执行单步模型推理循环：依次经过 before-model、call-model、after-model 与工具调用链。
 * 建议英文：executeOneModelStep
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly session: import('../Types.ts').SessionInstance,
 *   readonly abortSignal: AbortSignal,
 *   readonly isStopRequested: () => boolean,
 *   readonly hasPendingAppends: () => boolean,
 *   readonly drainQueue: () => number,
 *   readonly emitBeforeModel: (req: import('../Types.ts').ChatRequest) => Promise<unknown>,
 *   readonly emitCallModel: (req: import('../Types.ts').ChatRequest) => Promise<unknown>,
 *   readonly emitAfterModel: (req: import('../Types.ts').AnsweredRequest) => Promise<unknown>,
 *   readonly emitAfterTool: (toolDone: import('../Types.ts').ToolDone) => Promise<unknown>,
 *   readonly appendMessage: (msg: import('../Types.ts').SessionMessage) => void,
 *   readonly changeState: (nextState: import('../Types.ts').SessionState) => void,
 *   readonly stopSession: (reason: string) => void,
 * }} input 单步循环所需的会话上下文、事件派发与状态转换回调。
 * @returns {Promise<'continue' | 'halt'>} `'continue'` 继续下一步，`'halt'` 本轮终止。
 */
export async function 执行单步模型循环(input) {
  const session = input.session;
  const abortSignal = input.abortSignal;
  if (input.isStopRequested() || session.row.state !== 'running' || abortSignal.aborted) return 'halt';

  input.drainQueue();
  session.row.steps += 1;
  const tools = input.bus.callFn({
    from: 'sessions',
    plugin: 'tools',
    fn: 'listForKind',
    args: [session.row.kind],
    reason: '读取当前会话类型可见的工具定义清单',
  });
  /** @type {import('../Types.ts').ChatRequest} */
  const chatRequest = {
    session,                             /** 当前关联的会话实例 */
    model: session.row.model,            /** 本轮使用的模型标识 */
    system: [],                          /** 待插件注入的系统提示词数组 */
    tools,                               /** 当前会话类型可见的工具清单 */
    messages: [...session.messages],     /** 截至本步的历史消息拷贝 */
    signal: abortSignal,                 /** 本轮运行的中止控制信号 */
  };

  await input.emitBeforeModel(chatRequest);
  if (chatRequest.stop !== undefined) {
    input.stopSession(chatRequest.stop);
    return 'halt';
  }
  if (abortSignal.aborted || session.row.state !== 'running') return 'halt';

  await input.emitCallModel(chatRequest);
  if (chatRequest.stop !== undefined) {
    input.stopSession(chatRequest.stop);
    return 'halt';
  }
  if (abortSignal.aborted || session.row.state !== 'running') return 'halt';

  // 无任何模型服务回写 answer 时显式收敛为 failed（严禁假回复兜底）。
  if (chatRequest.answer === undefined) {
    session.row.reply = '失败：未挂载响应 session/call-model 的模型服务';
    input.changeState('failed');
    return 'halt';
  }

  /** @type {import('../Types.ts').AnsweredRequest} */
  const answeredRequest = { ...chatRequest, answer: chatRequest.answer };
  await input.emitAfterModel(answeredRequest);
  if (answeredRequest.stop !== undefined) {
    input.stopSession(answeredRequest.stop);
    return 'halt';
  }
  if (abortSignal.aborted || session.row.state !== 'running') return 'halt';

  const replyText = answeredRequest.answer.text;
  const toolCalls = answeredRequest.answer.toolCalls;
  input.appendMessage({ role: 'assistant', text: replyText, toolCalls, timestamp: Date.now() });
  if (toolCalls.length === 0) {
    if (input.hasPendingAppends() && !input.isStopRequested() && !abortSignal.aborted) {
      return 'continue';
    }
    session.row.reply = replyText;
    input.changeState('done');
    return 'halt';
  }
  return 执行工具调用链({
    bus: input.bus,
    session,
    toolCalls,
    signal: abortSignal,
    emitAfterTool: input.emitAfterTool,
    appendMessage: input.appendMessage,
    stopSession: input.stopSession,
  });
}
