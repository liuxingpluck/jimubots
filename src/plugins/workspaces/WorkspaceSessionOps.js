// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）会话发起、任意节点树形分叉与地图组装工具：
 * 1. 支持在指定工作区内新开根会话或从同工作区任意 front/work 节点继续分叉形成多级树；
 * 2. 拦截跨工作区分叉，写入 workspaceId/forkFromSessionId/originBotId/currentBotId/handledBotIds；
 * 3. 委派 sessionStore.buildSessionMap 输出该工作区的树形会话地图（零裸 SQL、零 N+1 循环）。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as modelCapabilities from '../ch_web_api/ModelCapabilitiesHelper.js';
import * as helpers from './WorkspaceHelpers.js';
import * as workspaceOps from './WorkspaceOps.js';
import * as sessionGuards from './WorkspaceSessionGuards.js';

/** 默认工作区会话地图返回节点上限。 */
const DEFAULT_WORKSPACE_MAP_LIMIT = 200;

/** 允许单次请求的最大工作区地图节点上限。 */
const MAX_WORKSPACE_MAP_LIMIT = 400;

/** 允许通过工作区接口创建的合法会话类型集合。 */
const VALID_SESSION_KINDS = new Set(['front', 'work']);

/**
 * 在指定工作区内新开根会话或从任意同工作区节点分叉新并发会话，并异步启动主循环。
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.startOrForkSession 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').WorkspaceSessionInput,
 * }} params 总线、Drizzle 实例与会话发起入参。
 * @returns {Promise<import('../../types/Types.ts').WorkspaceSessionStartResult>} 新建会话摘要。
 */
export async function startOrForkSession(params) {

  //==========================================================
  //  1. 校验工作区存在性、正文与会话类型
  //==========================================================
  const input = params.input;
  if (typeof input !== 'object' || input === null) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '发起工作区会话入参必须为对象' });
  }
  const safeWsId = helpers.assertSafeWorkspaceId(input.workspaceId);            // 校验后的安全工作区 ID
  const workspace = workspaceOps.getWorkspaceRecord({ db: params.db, workspaceId: safeWsId });
  if (workspace === undefined) {
    throw helpers.createWorkspaceError({ statusCode: 404, message: `工作区不存在：${safeWsId}` });
  }
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '消息正文不能为空' });
  }
  const cleanText = input.text.trim();                                          // 裁剪后的首条用户消息正文

  let sessionKind = 'front';                                                    // 会话类型（front 或 work）
  if (typeof input.kind === 'string' && input.kind.trim().length > 0) {
    const trimmedKind = input.kind.trim();
    if (!VALID_SESSION_KINDS.has(trimmedKind)) {
      throw helpers.createWorkspaceError({
        statusCode: 400,
        message: `无效的会话类型：${trimmedKind}（仅支持 front 或 work）`,
      });
    }
    sessionKind = trimmedKind;
  }

  //==========================================================
  //  2. 校验同工作区分叉血缘并统一解析执行机器人与模型
  //==========================================================
  let cleanForkId = '';                                                         // 分叉来源 20 位父会话 ID
  if (typeof input.forkFromSessionId === 'string' && input.forkFromSessionId.trim().length > 0) {
    cleanForkId = input.forkFromSessionId.trim();
    await sessionGuards.assertForkParentInWorkspace({
      bus: params.bus,
      workspaceId: safeWsId,
      forkFromSessionId: cleanForkId,
    });
  }
  const bot = sessionGuards.resolveTargetBotAndModel({
    bus: params.bus,
    workspace,
    botId: input.botId,
    model: input.model,
  });
  let cleanSender = 'user';                                                     // 发起会话的用户标识
  if (typeof input.sender === 'string' && input.sender.trim().length > 0) {
    cleanSender = input.sender.trim();
  }
  let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: input.thinkingEffort });
  if (thinkingEffort === 'default') {
    const config = params.bus.ReadVal({
      from: 'workspaces',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照按目标模型解析工作区会话默认次高思考强度',
    });
    const resolvedDefault = modelCapabilities.resolveCachedDefaultThinkingLevel({
      config,
      fullModel: bot.model,
    });
    if (resolvedDefault !== '') {
      thinkingEffort = resolvedDefault;
    }
  }

  //==========================================================
  //  3. 创建 20 位会话、追加首条消息并异步启动主循环
  //==========================================================
  /** 写入新工作区会话 meta 的结构化元数据字典 @type {Record<string, unknown>} */
  const meta = {
    botId: bot.botId,
    botName: bot.botName,
    workspace: safeWsId,
    workspaceId: safeWsId,
    channel: 'workspace',
    sender: cleanSender,
    originBotId: bot.botId,
    currentBotId: bot.botId,
    handledBotIds: [bot.botId],
    thinkingEffort,
  };
  if (cleanForkId.length > 0) {
    meta.forkFromSessionId = cleanForkId;
  }

  const entryTrace = tracer.NormalizeEntryTrace({ raw: input.entryTrace, fallbackChannel: 'workspace' });
  const createdAt = Date.now();                                                 // 会话创建毫秒时间戳
  const session = params.bus.CallFn({
    from: 'workspaces',
    plugin: 'sessions',
    fn: 'create',
    args: [
      {
        kind: sessionKind,
        model: bot.model,
        thinkingEffort,
        originBotId: bot.botId,
        currentBotId: bot.botId,
        handledBotIds: [bot.botId],
        meta,
        entryTrace,
      },
    ],
    reason: '在工作区创建 20 位并发会话并记录归属与分叉血缘',
  });
  session.appendMessage({ content: cleanText, createdAt });
  void session.run().catch((err) => {
    const errText = recordUtils.getErrorMessage(err);
    console.error(`[workspaces] 异步运行会话 ${session.row.id} 失败：${errText}`);
    if (session.row.state === 'running') {
      try {
        session.stop(`执行异常中止：${errText}`);
      } catch {
        // 忽略异常收敛时的二次停机错误。
      }
    }
  });

  /** 返回给调用方的可选分叉父会话 ID @type {string | undefined} */
  let forkRef;
  if (cleanForkId.length > 0) {
    forkRef = cleanForkId;
  }
  return {
    workspaceId: safeWsId,
    sessionId: session.row.id,
    kind: session.row.kind,
    botId: bot.botId,
    botName: bot.botName,
    model: session.row.model,
    thinkingEffort,
    forkFromSessionId: forkRef,
    state: session.row.state,
    createdAt,
  };
}

/**
 * 组装指定工作区内全部会话的树形分层地图节点与血缘连线（统一委派 sessionStore.buildSessionMap）。
 * 调用方：由 src/plugins/workspaces/Index.js 的 Workspaces.buildWorkspaceSessionMap 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').WorkspaceSessionMapQuery,
 * }} params 总线、Drizzle 实例与地图查询入参。
 * @returns {Promise<import('../../types/Types.ts').WorkspaceSessionMapResult>} 工作区会话地图快照。
 */
export async function buildWorkspaceSessionMap(params) {
  const safeWsId = helpers.assertSafeWorkspaceId(params.input.workspaceId);
  const workspace = workspaceOps.getWorkspaceRecord({ db: params.db, workspaceId: safeWsId });
  if (workspace === undefined) {
    throw helpers.createWorkspaceError({ statusCode: 404, message: `工作区不存在：${safeWsId}` });
  }

  let limit = DEFAULT_WORKSPACE_MAP_LIMIT;                                      // 本次工作区地图节点上限
  if (typeof params.input.limit === 'number' && Number.isInteger(params.input.limit) && params.input.limit > 0) {
    limit = Math.min(params.input.limit, MAX_WORKSPACE_MAP_LIMIT);
  }
  const includeArchived = params.input.includeArchived === true;               // 是否包含已归档隐藏会话

  const graph = await params.bus.CallFn({
    from: 'workspaces',
    plugin: 'sessionStore',
    fn: 'buildSessionMap',
    args: [{ workspaceId: safeWsId, limit, includeArchived }],
    reason: '委派 session-store 组装指定工作区的树形会话地图快照',
  });
  return {
    ok: true,
    workspaceId: safeWsId,
    count: graph.nodes.length,
    archivedCount: graph.archivedCount,
    nodes: graph.nodes,
    edges: graph.edges,
    generatedAt: graph.generatedAt,
  };
}
