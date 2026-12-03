// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）会话发起、任意节点树形分叉与地图组装模块：
 * 1. 支持在指定工作区内新开根会话或从同工作区任意 front/work 节点继续分叉形成多级树；
 * 2. 严格拦截跨工作区分叉，写入 workspaceId/forkFromSessionId/originBotId/currentBotId/handledBotIds；
 * 3. 复用 SessionMapCore 与 SessionMapDb 输出该工作区的树形会话地图。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionMapCore from '../../utils/SessionMapCore.js';
import * as sessionMapDb from '../../utils/SessionMapDb.js';
import * as traceSummary from '../../utils/TraceSummary.js';
import * as workSessionGuard from '../../utils/WorkSessionGuard.js';
import * as helpers from './WorkspaceHelpers.js';
import * as workspaceOps from './WorkspaceOps.js';
import * as sessionGuards from './WorkspaceSessionGuards.js';

/** 默认工作区会话地图返回节点数上限。 */
const DEFAULT_WORKSPACE_MAP_LIMIT = 200;

/** 工作区会话地图允许单次返回的最大节点数上限。 */
const MAX_WORKSPACE_MAP_LIMIT = 400;

/** 工作区发起或分叉会话正文最大允许字符数。 */
const MAX_SESSION_TEXT_CHARS = 32768;

/** 工作区发起或分叉会话附加标识字段最大允许字符数。 */
const MAX_SESSION_META_FIELD_CHARS = 128;

/** 允许的会话类型集合。 */
const VALID_SESSION_KINDS = new Set(['front', 'work']);

/**
 * 按会话类型启动主循环（work 会话强制接入 5 分钟墙钟超时守卫）。
 * @param {{
 *   readonly isWorkKind: boolean,
 *   readonly session: import('../../Types.ts').SessionInstance,
 * }} input 类型标记与会话实例。
 * @returns {Promise<import('../../Types.ts').SessionRow>} 会话运行收工承诺。
 */
function startSessionExecution(input) {
  if (input.isWorkKind) {
    return workSessionGuard.带超时运行工作会话({ workSession: input.session });
  }
  return input.session.run();
}

/**
 * 在指定工作区内新开根会话或从任意同工作区节点分叉新并发会话，并异步启动主循环。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../Types.ts').WorkspaceSessionInput,
 * }} params 总线、Drizzle 实例与会话发起入参。
 * @returns {Promise<import('../../Types.ts').WorkspaceSessionStartResult>} 新建会话摘要。
 */
export async function startOrForkSession(params) {
  const input = params.input;
  if (typeof input !== 'object' || input === null) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '发起工作区会话入参必须为对象' });
  }
  const safeWsId = helpers.assertSafeWorkspaceId(input.workspaceId);
  const workspace = workspaceOps.getWorkspaceRecord({ db: params.db, workspaceId: safeWsId });
  if (workspace === undefined) {
    throw helpers.createWorkspaceError({ statusCode: 404, message: `工作区不存在：${safeWsId}` });
  }

  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '消息正文不能为空' });
  }
  if (input.text.length > MAX_SESSION_TEXT_CHARS) {
    throw helpers.createWorkspaceError({
      statusCode: 400,
      message: `消息正文长度超出限制（最大 ${String(MAX_SESSION_TEXT_CHARS)} 字符）`,
    });
  }
  const cleanText = input.text.trim();

  let sessionKind = 'front';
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

  let cleanForkId = '';
  if (typeof input.forkFromSessionId === 'string' && input.forkFromSessionId.trim().length > 0) {
    cleanForkId = input.forkFromSessionId.trim();
    await helpers.flushSessionStoreIfOnline({ bus: params.bus });
    sessionGuards.assertForkParentInWorkspace({
      bus: params.bus,
      workspaceId: safeWsId,
      forkFromSessionId: cleanForkId,
    });
  }

  if (typeof input.botId === 'string' && input.botId.trim().length > MAX_SESSION_META_FIELD_CHARS) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '参数 botId 长度超出限制' });
  }
  if (typeof input.model === 'string' && input.model.trim().length > MAX_SESSION_META_FIELD_CHARS) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '参数 model 长度超出限制' });
  }
  const bot = sessionGuards.resolveTargetBotAndModel({
    bus: params.bus,
    workspace,
    botId: input.botId,
    model: input.model,
  });

  let cleanSender = 'user';
  if (typeof input.sender === 'string' && input.sender.trim().length > 0) {
    if (input.sender.trim().length > MAX_SESSION_META_FIELD_CHARS) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: '参数 sender 长度超出限制' });
    }
    cleanSender = input.sender.trim();
  }

  /** @type {Record<string, unknown>} */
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
  };
  if (cleanForkId.length > 0) {
    meta.forkFromSessionId = cleanForkId;
  }

  const isWorkKind = sessionKind === 'work';
  let guardParentId = '';
  let slotTransferred = false;
  if (isWorkKind) {
    guardParentId = `workspace:${safeWsId}`;
    if (cleanForkId.length > 0) {
      guardParentId = cleanForkId;
    }
    workSessionGuard.申请工作并发名额({ parentId: guardParentId });
    meta.maxSteps = workSessionGuard.WORK_SESSION_MAX_STEPS;
  }

  const entryTrace = traceSummary.规整入口追踪快照({ raw: input.entryTrace, fallbackChannel: 'workspace' });

  try {
    const createdAt = Date.now();
    const session = params.bus.callFn({
      from: 'workspaces',
      plugin: 'sessions',
      fn: 'create',
      args: [
        {
          kind: sessionKind,
          model: bot.model,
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
    const runPromise = startSessionExecution({ isWorkKind, session });
    slotTransferred = true;
    void runPromise
      .catch((err) => {
        const errText = recordUtils.getErrorMessage(err);
        console.error(`[workspaces] 异步运行会话 ${session.row.id} 失败：${errText}`);
        if (session.row.state === 'running') {
          try {
            session.stop(`执行异常中止：${errText}`);
          } catch {
            // 忽略异常收敛二次停机错误
          }
        }
      })
      .finally(() => {
        if (isWorkKind) {
          workSessionGuard.释放工作并发名额({ parentId: guardParentId });
        }
      });

    /** @type {string | undefined} */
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
      forkFromSessionId: forkRef,
      state: session.row.state,
      createdAt,
    };
  } finally {
    if (isWorkKind && !slotTransferred) {
      workSessionGuard.释放工作并发名额({ parentId: guardParentId });
    }
  }
}

/**
 * 组装指定工作区内全部会话的树形分层地图节点与血缘连线（复用 SessionMapCore 与 SessionMapDb）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../Types.ts').WorkspaceSessionMapQuery,
 * }} params 总线、Drizzle 实例与地图查询入参。
 * @returns {Promise<import('../../Types.ts').WorkspaceSessionMapResult>} 工作区会话地图快照。
 */
export async function buildWorkspaceSessionMap(params) {
  const safeWsId = helpers.assertSafeWorkspaceId(params.input.workspaceId);
  const workspace = workspaceOps.getWorkspaceRecord({ db: params.db, workspaceId: safeWsId });
  if (workspace === undefined) {
    throw helpers.createWorkspaceError({ statusCode: 404, message: `工作区不存在：${safeWsId}` });
  }

  let limit = DEFAULT_WORKSPACE_MAP_LIMIT;
  if (
    typeof params.input.limit === 'number'
    && Number.isInteger(params.input.limit)
    && params.input.limit > 0
  ) {
    limit = Math.min(params.input.limit, MAX_WORKSPACE_MAP_LIMIT);
  }

  await helpers.flushSessionStoreIfOnline({ bus: params.bus });
  const storedList = helpers.queryStoredSessionsForWorkspace({
    bus: params.bus,
    workspaceIdFilter: safeWsId,
    limit,
  });
  const memRowSnapshots = params.bus.callFn({
    from: 'workspaces',
    plugin: 'sessions',
    fn: 'list',
    args: [],
    reason: '读取内存活跃会话列表以组装工作区会话地图',
  });
  /** @type {import('../../Types.ts').SessionInstance[]} */
  const memSessions = [];
  for (const rowSnap of memRowSnapshots) {
    const snapWsId = recordUtils.readStringField({ record: rowSnap.meta, keys: ['workspaceId', 'workspace'] });
    if (snapWsId.length > 0 && snapWsId !== safeWsId) {
      continue;
    }
    const inst = params.bus.callFn({
      from: 'workspaces',
      plugin: 'sessions',
      fn: 'peek',
      args: [rowSnap.id],
      reason: '只读提取同工作区活跃会话实时状态与消息统计',
    });
    if (inst !== undefined) {
      memSessions.push(inst);
    }
  }

  const nowMs = Date.now();
  const merged = sessionMapDb.mergeStoredAndMemorySessions({
    storedList,
    memSessions,
    botIdFilter: '',
    workspaceIdFilter: safeWsId,
    limit,
    nowMs,
  });
  const sessionIds = merged.summaries.map((item) => item.id);
  const dbStatsById = sessionMapDb.查询地图消息统计({
    bus: params.bus,
    from: 'workspaces',
    sessionIds,
  });
  const graph = sessionMapCore.assembleMapGraph({
    summaries: merged.summaries,
    memById: merged.memById,
    dbStatsById,
    nowMs,
  });

  return {
    ok: true,
    workspaceId: safeWsId,
    count: graph.nodes.length,
    nodes: graph.nodes,
    edges: graph.edges,
    generatedAt: nowMs,
  };
}
