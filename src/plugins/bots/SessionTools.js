// @ts-check
/**
 * 积木 AI 会话操控内置工具（归属 bots 插件目录）：
 * listRunningSessions 列出同机器人运行中会话；stopSession 停止前序会话；append_to_session 追加消息并按需唤醒。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as harnessPrompt from './HarnessPrompt.js';

/** 两个会话操控工具开放的会话类型。 */
const TOOL_SESSION_KINDS = ['front', 'work'];

/** 仅前台会话可见的追加消息工具会话类型集合。 */
const FRONT_ONLY_SESSION_KINDS = ['front'];

/** 未指定停止原因时写入目标会话的默认原因。 */
const DEFAULT_STOP_REASON = '已被同机器人的新会话停止';

/**
 * 查询同机器人同工作区下除当前会话外仍在运行的会话。
 * 调用方：由本文件 执行列出运行中会话、执行停止会话 与 bots/Index.js 的 injectBotPrompt 调用。
 * 建议英文：queryRunningSessions
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 * }} input 总线与当前会话。
 * @returns {import('../../types/Types.ts').SessionInstance[]} 同机器人的其他运行中会话。
 */
export function 查询同机器人运行中会话(input) {
  const botId = harnessPrompt.读取机器人编号({ session: input.session });       // 当前会话所属机器人 ID
  const currentWsId = input.session.getWorkspaceId();                           // 当前会话所属工作区 ID
  const running = input.bus.CallFn({
    from: 'bots',
    plugin: 'sessions',
    fn: 'listRunning',
    args: [{ botId, excludeId: input.session.row.id, workspaceId: currentWsId }],
    reason: '查询同机器人且同工作区下除当前会话外仍在运行的会话',
  });
  return running.filter((item) => item.getWorkspaceId() === currentWsId);
}

/**
 * 构造列出运行中会话工具定义。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.constructor 登记到 tools 骨架时调用。
 * 建议英文：buildListRunningTool
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
 * @returns {import('../../types/Types.ts').ToolSpec} listRunningSessions 工具定义。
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
 *   readonly input: import('../../types/Types.ts').ToolRunInput,
 * }} params 总线与工具调用入参。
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
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.constructor 登记到 tools 骨架时调用。
 * 建议英文：buildStopSessionTool
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
 * @returns {import('../../types/Types.ts').ToolSpec} stopSession 工具定义。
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
 * 执行停止会话：只在同机器人运行中会话里查目标，禁止停止自身与父会话。
 * 建议英文：runStopSession
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../types/Types.ts').ToolRunInput,
 * }} params 总线与工具调用入参。
 * @returns {string} 停止结果说明。
 */
function 执行停止会话(params) {

  //==========================================================
  //  1. 校验目标编号并禁止自杀或子杀父
  //==========================================================
  const current = params.input.session;                                         // 当前发起调用的会话实例
  const args = params.input.args;                                               // 工具调用结构化参数
  let targetId = '';                                                            // 待停止目标会话 ID
  if (typeof args.sessionId === 'string') targetId = args.sessionId.trim();
  if (targetId.length === 0) throw new Error('sessionId 不能为空');
  if (targetId === current.row.id) throw new Error('不能停止当前会话自身');

  const parentId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('forkFromSessionId') });
  if (parentId.length > 0 && targetId === parentId) throw new Error('不能停止派生当前会话的父会话');

  //==========================================================
  //  2. 定位同机器人运行中目标会话并停跑
  //==========================================================
  const others = 查询同机器人运行中会话({ bus: params.bus, session: current });
  const target = others.find((item) => item.row.id === targetId);               // 命中的运行中目标会话
  if (target === undefined) return `未停止：同机器人下没有运行中的会话 ${targetId}（可能已结束或不存在）`;
  if (current.row.kind === 'work' && target.row.kind === 'front') throw new Error('工作子会话不能停止前台会话');

  let reason = DEFAULT_STOP_REASON;                                             // 写入被停止会话的终止原因
  if (typeof args.reason === 'string' && args.reason.trim().length > 0) reason = args.reason.trim();
  target.stop(reason);
  return `已停止：会话 ${targetId}`;
}

/**
 * 构造追加消息到指定会话工具定义（仅对 front 会话开放）。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.constructor 登记到 tools 骨架时调用。
 * 建议英文：buildAppendToSessionTool
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线依赖。
 * @returns {import('../../types/Types.ts').ToolSpec} append_to_session 工具定义。
 */
export function 构造追加到会话工具(deps) {
  return {
    name: 'append_to_session',
    owner: 'bots',
    description: '向同机器人同工作区下的指定其他会话追加新用户消息；若目标会话尚未运行（如 done/stopped/idle），'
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
 * 执行追加到会话：校验 front 会话、同机器人同工作区并拒绝自身/archived，按需异步唤醒目标 run()。
 * 建议英文：runAppendToSession
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../types/Types.ts').ToolRunInput,
 * }} params 总线与工具调用入参。
 * @returns {string} 结构化 JSON 执行回执。
 */
function 执行追加到会话(params) {

  //==========================================================
  //  1. 校验调用方权限与入参合法性
  //==========================================================
  const current = params.input.session;                                         // 发起追加的当前前台会话
  if (current.row.kind !== 'front') throw new Error('仅前台会话可调用 append_to_session');
  const args = params.input.args;                                               // 工具调用结构化参数
  let targetId = '';                                                            // 目标会话 20 位编号
  if (typeof args.sessionId === 'string') targetId = args.sessionId.trim();
  if (targetId.length === 0) throw new Error('sessionId 不能为空');
  if (targetId === current.row.id) throw new Error('不能向当前会话自身追加消息');
  const rawContent = args.content;                                              // 待追加消息正文
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) throw new Error('content 不能为空');

  //==========================================================
  //  2. 查找目标会话并核验同机器人与同工作区归属
  //==========================================================
  const target = params.bus.CallFn({
    from: 'bots', plugin: 'sessions', fn: 'get', args: [targetId], reason: '查找同机器人同工作区目标会话以追加消息',
  });
  if (target === undefined) throw new Error(`未找到目标会话：${targetId}`);
  const currentBotId = harnessPrompt.读取机器人编号({ session: current });
  const targetBotId = harnessPrompt.读取机器人编号({ session: target });
  if (targetBotId !== currentBotId) throw new Error(`禁止跨机器人向会话 ${targetId} 追加消息`);
  if (current.getWorkspaceId() !== target.getWorkspaceId()) {
    throw new Error(`工作区越权：禁止跨工作区向会话 ${targetId} 追加消息`);
  }
  if (target.row.state === 'archived') throw new Error(`目标会话 ${targetId} 已归档，禁止追加消息`);

  //==========================================================
  //  3. 消息入队并按需异步唤醒主循环
  //==========================================================
  const wasRunning = target.row.state === 'running';                            // 追加前目标会话是否已在运行
  target.appendMessage({ content: rawContent });
  const queuedCount = target.appendMessages.length;                             // 当前待搬运消息队列长度
  let resumed = false;                                                          // 本次是否触发异步唤醒复跑
  if (!wasRunning) {
    resumed = true;
    void target.run().catch((err) => {
      console.error(`[bots] append_to_session 异步唤醒会话 ${targetId} 失败：${String(err)}`);
    });
  }
  return JSON.stringify({
    ok: true, accepted: true, delivered: false, sessionId: targetId,
    state: target.row.state, queuedCount, resumed,
  });
}
