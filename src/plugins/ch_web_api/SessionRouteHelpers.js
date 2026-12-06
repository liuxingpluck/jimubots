// @ts-check
/**
 * 积木 AI HTTP 渠道会话路由辅助工具（归属 ch_web_api 插件目录）：
 * 承担切片日志尾部受控读取、请求体字段安全提取、内存运行态合并与已有会话冷恢复多轮续聊，
 * 保持 SessionRoutes.js 精简专注路由注册。
 */
import * as fs from 'node:fs/promises';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as modelCapabilities from './ModelCapabilitiesHelper.js';
import * as routeUtils from './RouteUtils.js';

/**
 * 从路由路径参数读取并校验安全会话编号（不合法时直接回复 400 并返回空串）。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js 各会话路由调用。
 * @param {{ readonly params: unknown, readonly reply: import('fastify').FastifyReply }} input 路由参数与响应对象。
 * @returns {Promise<string>} 校验通过的会话编号；校验失败已发送 400 时返回空串。
 */
export async function readValidSessionId(input) {
  const paramsObj = recordUtils.toPlainObject(input.params);
  const sessionId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
  if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) {
    await input.reply.code(400).send({ ok: false, error: '无效的 sessionId' });
    return '';
  }
  return sessionId;
}

/**
 * 仅读取日志文件尾部指定字节窗口并按行切分，防止超大日志文件占满内存。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（GET /api/sessions/:id/log）调用。
 * 建议英文：readLogFileTailLines
 * @param {{ readonly filePath: string, readonly maxBytes: number }} input 文件路径与最大字节上限。
 * @returns {Promise<string[]>} 尾部完整日志行数组。
 */
export async function 读取日志文件尾部(input) {
  const handle = await fs.open(input.filePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size <= 0) return [];

    const readBytes = Math.min(stat.size, input.maxBytes);
    const offset = stat.size - readBytes;
    const buffer = Buffer.allocUnsafe(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes) {
      const chunk = await handle.read(buffer, totalRead, readBytes - totalRead, offset + totalRead);
      if (chunk.bytesRead <= 0) {
        break;
      }
      totalRead += chunk.bytesRead;
    }
    let rawText = buffer.subarray(0, totalRead).toString('utf8');
    // 从文件中间截断时丢弃首段残缺行，避免半个多字节字符或残行污染解析结果。
    if (offset > 0) {
      const firstNewline = rawText.indexOf('\n');
      if (firstNewline >= 0) {
        rawText = rawText.slice(firstNewline + 1);
      }
    }
    const splitLines = rawText.split(/\r?\n/u);
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === '') {
      splitLines.pop();
    }
    return splitLines;
  } finally {
    await handle.close();
  }
}

/**
 * 从请求体兼容读取机器人标识（优先 botId，回落 bot 字段）。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js 在创建或续聊会话时调用。
 * @param {Record<string, unknown>} body 请求体字典。
 * @returns {string | undefined} 机器人 ID 或 undefined。
 */
export function readOptionalBotId(body) {
  const direct = recordUtils.readOptionalText({ record: body, key: 'botId', trim: false });
  if (direct !== undefined) return direct;

  return recordUtils.readOptionalText({ record: body, key: 'bot', trim: false });
}

/**
 * 解析查询串中的 includeArchived 布尔标志（仅 `'1'` 或 `'true'` 返回 true）。
 * 调用方：由 SessionRoutes.js 与 SessionMapRoute.js 调用。
 * @param {unknown} rawValue 原始查询参数值。
 * @returns {boolean} 是否包含已归档隐藏会话。
 */
export function parseIncludeArchivedValue(rawValue) {
  if (typeof rawValue !== 'string') return false;

  const normalized = rawValue.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/**
 * 从内存会话实例读取当前缓存的标题、来源与归档状态扩展字段（统一供快照与详情合并复用）。
 * 调用方：由本文件 buildMemorySessionSnapshot 与 SessionRoutes.js（GET / PATCH /api/sessions/:id）调用。
 * @param {import('../../types/Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {{
 *   readonly title?: string,
 *   readonly titleSource?: 'auto' | 'manual',
 *   readonly hasTitleOverride: boolean,
 *   readonly archived: boolean,
 *   readonly archivedAt?: number,
 *   readonly hasArchivedOverride: boolean,
 * }} 内存扩展快照。
 */
export function readMemorySessionExtras(memSession) {
  const rawTitle = memSession.读取扩展数据('title');
  const rawSource = memSession.读取扩展数据('titleSource');
  const hasTitleOverride = rawTitle !== undefined;                             // 是否在内存显式设置或清空过标题
  let title;                                                                   // 归一化非空标题文本
  /** @type {'auto' | 'manual' | undefined} */
  let titleSource;
  if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
    title = rawTitle.trim();
    if (rawSource === 'auto' || rawSource === 'manual') {
      titleSource = rawSource;
    }
  }

  const rawArchived = memSession.读取扩展数据('archived');
  const rawArchivedAt = memSession.读取扩展数据('archivedAt');
  const hasArchivedOverride = memSession.row.archived !== undefined || typeof rawArchived === 'boolean';
  const archived = memSession.row.archived === true
    || memSession.row.state === 'archived'
    || rawArchived === true;
  let archivedAt;                                                              // 正值归档毫秒时间戳
  if (archived && typeof rawArchivedAt === 'number' && Number.isFinite(rawArchivedAt) && rawArchivedAt > 0) {
    archivedAt = rawArchivedAt;
  }
  return {
    title,
    titleSource,
    hasTitleOverride,
    archived,
    archivedAt,
    hasArchivedOverride,
  };
}

/**
 * 构建内存会话兜底快照响应对象（用于刚创建尚未完成首次落库时的瞬间读取）。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（GET /api/sessions/:id）调用。
 * @param {import('../../types/Types.ts').SessionInstance} memSession 内存会话实例。
 * @returns {Record<string, unknown>} 兼容前端 StoredSessionRecord 的字典。
 */
export function buildMemorySessionSnapshot(memSession) {
  let botId = 'default';
  const rawBotId = memSession.读取扩展数据('botId');
  if (typeof rawBotId === 'string' && rawBotId.length > 0) {
    botId = rawBotId;
  }
  let botName = '助手';
  const rawBotName = memSession.读取扩展数据('botName');
  if (typeof rawBotName === 'string' && rawBotName.length > 0) {
    botName = rawBotName;
  }
  let workspace = memSession.getWorkspaceId();                                 // 归一化所属工作区编号
  if (workspace.length === 0) {
    workspace = 'default';
  }
  let channel = 'http';
  const rawChannel = memSession.读取扩展数据('channel');
  if (typeof rawChannel === 'string' && rawChannel.length > 0) {
    channel = rawChannel;
  }
  const extras = readMemorySessionExtras(memSession);
  const nowMs = Date.now();
  return {
    id: memSession.row.id,
    botId,
    botName,
    originBotId: memSession.row.originBotId,
    currentBotId: memSession.row.currentBotId,
    handledBotIds: memSession.row.handledBotIds,
    workspace,
    workspaceId: workspace,
    kind: memSession.row.kind,
    channel,
    model: memSession.row.model,
    state: memSession.row.state,
    steps: memSession.row.steps,
    reply: memSession.row.reply,
    title: extras.title,
    titleSource: extras.titleSource,
    archived: extras.archived,
    archivedAt: extras.archivedAt,
    thinkingEffort: recordUtils.normalizeThinkingEffort({ value: memSession.读取扩展数据('thinkingEffort') }),
    transcript: memSession.messages,
    meta: memSession.row.meta,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

/**
 * 合并数据库持久化会话详情与内存中活跃会话的最新状态、标题、归档与思考强度字段。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（GET /api/sessions/:id）调用。
 * @param {{
 *   readonly detail: import('../../types/Types.ts').StoredSessionDetail,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 * }} input 持久化会话详情与可选内存活跃会话实例。
 * @returns {import('../../types/Types.ts').StoredSessionDetail} 合并最新运行态后的完整会话详情。
 */
export function buildMergedSessionDetail(input) {
  const { detail, memSession } = input;
  let state = detail.state;
  let steps = detail.steps;
  let replyText = detail.reply;
  let model = detail.model;
  let currentBotId = detail.currentBotId;
  let handledBotIds = detail.handledBotIds;
  let title = detail.title;
  let titleSource = detail.titleSource;
  let archived = detail.archived;
  let archivedAt = detail.archivedAt;
  let rawEffort = detail.meta.thinkingEffort;
  if (detail.thinkingEffort !== undefined) {
    rawEffort = detail.thinkingEffort;
  }
  let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });

  if (memSession !== undefined) {
    if (memSession.row.state === 'running') {
      state = memSession.row.state;
      steps = memSession.row.steps;
      replyText = memSession.row.reply;
      model = memSession.row.model;
      currentBotId = memSession.row.currentBotId;
      handledBotIds = [...memSession.row.handledBotIds];
    }
    const extras = readMemorySessionExtras(memSession);
    if (extras.hasTitleOverride) {
      title = extras.title;
      titleSource = extras.titleSource;
    }
    if (extras.hasArchivedOverride) {
      archived = extras.archived;
      archivedAt = extras.archivedAt;
    }
    const liveEffort = memSession.读取扩展数据('thinkingEffort');
    if (typeof liveEffort === 'string' && liveEffort.trim().length > 0) {
      thinkingEffort = recordUtils.normalizeThinkingEffort({ value: liveEffort });
    }
  }
  return {
    ...detail,
    state,
    steps,
    reply: replyText,
    model,
    currentBotId,
    handledBotIds,
    title,
    titleSource,
    archived,
    archivedAt,
    thinkingEffort,
  };
}

/**
 * 为持久化会话列表项叠加内存中仍在更新的思考强度（并确保缺省为 'default'）。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（GET /api/sessions）调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly summaries: readonly import('../../types/Types.ts').StoredSessionSummary[],
 * }} input 总线门面与持久化会话摘要列表。
 * @returns {import('../../types/Types.ts').StoredSessionSummary[]} 补齐思考强度后的会话列表。
 */
export function mergeLiveEffortIntoSessionSummaries(input) {
  /** 合并后输出的会话摘要数组 @type {import('../../types/Types.ts').StoredSessionSummary[]} */
  const out = [];
  for (const item of input.summaries) {
    let rawEffort = item.meta.thinkingEffort;
    if (item.thinkingEffort !== undefined) {
      rawEffort = item.thinkingEffort;
    }
    let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
    const memSession = input.bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'peek',
      args: [item.id],
      reason: '只读合并内存中活跃会话思考强度至会话列表',
    });
    if (memSession !== undefined) {
      const liveEffort = memSession.读取扩展数据('thinkingEffort');
      if (typeof liveEffort === 'string' && liveEffort.trim().length > 0) {
        thinkingEffort = recordUtils.normalizeThinkingEffort({ value: liveEffort });
      }
    }
    out.push({ ...item, thinkingEffort });
  }
  return out;
}

/**
 * 把内存中活跃 running 会话的最新 state/steps/model 合并进机器人聊天消息列表（只读使用 peek 不污染 LRU）。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（GET /api/bots/:botId/messages）调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly messages: readonly import('../../types/Types.ts').BotChatMessage[],
 * }} input 总线与持久化消息列表。
 * @returns {import('../../types/Types.ts').BotChatMessage[]} 合并运行态后的聊天消息列表。
 */
export function mergeLiveSessionStateIntoBotMessages(input) {
  /** 按会话 ID 缓存的只读内存会话查找结果 @type {Map<string, import('../../types/Types.ts').SessionInstance | undefined>} */
  const memById = new Map();
  /** 合并运行态后的机器人聊天消息输出数组 @type {import('../../types/Types.ts').BotChatMessage[]} */
  const out = [];

  for (const msg of input.messages) {
    let sessionState = msg.sessionState;
    let sessionSteps = msg.sessionSteps;
    let sessionModel = msg.sessionModel;
    let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: msg.thinkingEffort });

    if (msg.sessionId.length > 0) {
      if (!memById.has(msg.sessionId)) {
        const memSession = input.bus.CallFn({
          from: 'ch_web_api',
          plugin: 'sessions',
          fn: 'peek',
          args: [msg.sessionId],
          reason: '只读合并内存中活跃并发会话状态至机器人连续聊天流',
        });
        memById.set(msg.sessionId, memSession);
      }
      const liveMem = memById.get(msg.sessionId);
      if (liveMem !== undefined) {
        if (liveMem.row.state === 'running' || sessionState === undefined) {
          sessionState = liveMem.row.state;
          sessionSteps = liveMem.row.steps;
          sessionModel = liveMem.row.model;
        }
        const liveEffort = liveMem.读取扩展数据('thinkingEffort');
        if (typeof liveEffort === 'string' && liveEffort.trim().length > 0) {
          thinkingEffort = recordUtils.normalizeThinkingEffort({ value: liveEffort });
        }
      }
    }

    out.push({
      ...msg,
      sessionState,
      sessionSteps,
      sessionModel,
      thinkingEffort,
    });
  }
  return out;
}

/**
 * 依据持久化详情重建冷会话恢复所需的扩展元数据字典（保留自定义字段并补全归属基准键）。
 * @param {import('../../types/Types.ts').StoredSessionDetail} detail 持久化会话完整详情快照。
 * @returns {Record<string, unknown>} 合并后的会话扩展元数据字典。
 */
function buildRestoredSessionMeta(detail) {
  /** 待传入 sessions.create 的恢复元数据字典 @type {Record<string, unknown>} */
  const restoredMeta = { ...detail.meta };
  if (detail.botId.length > 0) {
    restoredMeta.botId = detail.botId;
  }
  if (detail.botName.length > 0) {
    restoredMeta.botName = detail.botName;
  }
  let effectiveWorkspace = detail.workspace;                                   // 归一化所属工作区编号
  if (typeof detail.workspaceId === 'string' && detail.workspaceId.trim().length > 0) {
    effectiveWorkspace = detail.workspaceId.trim();
  }
  if (effectiveWorkspace.length > 0) {
    restoredMeta.workspace = effectiveWorkspace;
    restoredMeta.workspaceId = effectiveWorkspace;
  }
  if (detail.channel.length > 0) {
    restoredMeta.channel = detail.channel;
  }
  let rawEffort = detail.meta.thinkingEffort;
  if (detail.thinkingEffort !== undefined) {
    rawEffort = detail.thinkingEffort;
  }
  restoredMeta.thinkingEffort = recordUtils.normalizeThinkingEffort({ value: rawEffort });
  return restoredMeta;
}

/**
 * 获取或从 session-store 冷恢复目标会话实例，按入参动态切换机器人与模型并校验归档态。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（POST /api/sessions/:id/messages）调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionId: string,
 *   readonly requestedModel?: string,
 *   readonly requestedBotId?: string,
 *   readonly requestedThinkingEffort?: import('../../types/Types.ts').ThinkingEffort,
 * }} input 总线门面、目标会话编号与可选动态模型/机器人/思考强度覆盖参数。
 * @returns {Promise<
 *   | { readonly ok: true, readonly session: import('../../types/Types.ts').SessionInstance }
 *   | { readonly ok: false, readonly statusCode: number, readonly error: string }
 * >} 恢复并校验就绪的目标会话实例，或失败时的 HTTP 状态码与原因。
 */
export async function resolveSessionForAppend(input) {
  const { bus, sessionId } = input;
  let cleanModel = '';                                                         // 请求体显式指定的切换模型标识
  if (typeof input.requestedModel === 'string' && input.requestedModel.trim().length > 0) {
    cleanModel = input.requestedModel.trim();
  }
  let cleanBotId = '';                                                         // 请求体显式指定的切换机器人 ID
  if (typeof input.requestedBotId === 'string' && input.requestedBotId.trim().length > 0) {
    cleanBotId = input.requestedBotId.trim();
  }

  //==========================================================
  //  1. 优先命中内存缓存，未加载时从 session-store 冷恢复历史消息重建实例
  //==========================================================
  let session = bus.CallFn({
    from: 'ch_web_api',
    plugin: 'sessions',
    fn: 'get',
    args: [sessionId],
    reason: '追加多轮对话前优先查找内存中已缓存的会话实例',
  });
  if (session === undefined) {
    const detail = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId }],
      reason: '内存未命中目标会话，从 session-store 读取完整历史轨迹执行冷恢复',
    });
    if (detail === undefined) {
      return { ok: false, statusCode: 404, error: 'session_not_found' };
    }
    if (detail.state === 'archived' || detail.archived === true) {
      return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
    }
    let initialModel = detail.model;                                           // 冷恢复会话采用的初始模型标识
    if (cleanModel.length > 0) {
      initialModel = cleanModel;
    }
    const restoredMeta = buildRestoredSessionMeta(detail);
    const restoredEffort = recordUtils.normalizeThinkingEffort({ value: restoredMeta.thinkingEffort });
    session = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'create',
      args: [
        {
          id: detail.id,
          kind: detail.kind,
          model: initialModel,
          thinkingEffort: restoredEffort,
          originBotId: detail.originBotId,
          currentBotId: detail.currentBotId,
          handledBotIds: detail.handledBotIds,
          meta: restoredMeta,
          seed: {
            state: detail.state,
            steps: detail.steps,
            reply: detail.reply,
            title: detail.title,
            titleSource: detail.titleSource,
            archived: detail.archived,
            archivedAt: detail.archivedAt,
            thinkingEffort: restoredEffort,
            originBotId: detail.originBotId,
            currentBotId: detail.currentBotId,
            handledBotIds: detail.handledBotIds,
            messages: detail.transcript,
          },
        },
      ],
      reason: '依据 session-store 历史消息轨迹在内存中冷恢复已有会话实例',
    });
  }

  //==========================================================
  //  2. 拦截归档态、按入参动态切换机器人与模型并补齐缺省模型兜底
  //==========================================================
  if (
    session.row.state === 'archived'
    || session.row.archived === true
    || session.读取扩展数据('archived') === true
  ) {
    return { ok: false, statusCode: 409, error: '会话已归档，禁止继续追加消息' };
  }
  if (cleanBotId.length > 0) {
    const pickedBot = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'pickBot',
      args: [cleanBotId],
      reason: '追加会话消息切换机器人前核验目标机器人已配置存在',
    });
    if (pickedBot === undefined) {
      return { ok: false, statusCode: 404, error: `指定的机器人不存在：${cleanBotId}` };
    }
    session.switchCurrentBot({ botId: pickedBot.id, botName: pickedBot.name });
  }
  if (cleanModel.length > 0) {
    session.row.model = cleanModel;
  }
  if (session.row.model.trim().length === 0) {
    const fallback = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'resolveBotAndModel',
      args: [{ botId: session.row.currentBotId, allowEmptyModel: true }],
      reason: '已有会话未绑定模型时按当前机器人与全局默认模型兜底解析',
    });
    if (fallback.model.length > 0) {
      session.row.model = fallback.model;
    }
  }
  if (session.row.model.trim().length === 0) {
    return { ok: false, statusCode: 400, error: '会话未指定可用模型，请在请求体传入 model 或配置默认模型' };
  }

  const currentEffort = session.读取扩展数据('thinkingEffort');
  /** 待写入会话的最终思考强度（undefined 表示沿用既有设置） @type {import('../../types/Types.ts').ThinkingEffort | undefined} */
  let nextEffort;
  if (input.requestedThinkingEffort !== undefined && input.requestedThinkingEffort !== 'default') {
    nextEffort = input.requestedThinkingEffort;
  }
  if (
    nextEffort === undefined
    && (
      input.requestedThinkingEffort === 'default'
      || cleanModel.length > 0
      || currentEffort === undefined
      || currentEffort === 'default'
    )
  ) {
    const config = bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照解析续聊目标模型次高思考强度档位',
    });
    const resolvedDefault = modelCapabilities.resolveCachedDefaultThinkingLevel({
      config,
      fullModel: session.row.model,
    });
    nextEffort = 'default';
    if (resolvedDefault !== '') {
      nextEffort = resolvedDefault;
    }
  }
  if (nextEffort !== undefined) {
    session.写入扩展数据({ key: 'thinkingEffort', value: nextEffort });
  }
  return { ok: true, session };
}

/**
 * 读取或动态渲染单场会话人类可读审计 Markdown 文档及各步合并系统提示词快照。
 * 调用方：由 src/plugins/ch_web_api/SessionRoutes.js（GET /api/sessions/:id/readable-md）调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionId: string,
 * }} input 总线门面与已校验安全的会话编号。
 * @returns {Promise<import('../../types/Types.ts').SessionReadableDocResult | undefined>} 审计文档结果或 undefined。
 */
export async function loadSessionReadableMd(input) {
  let detail;
  if (routeUtils.isPluginOnline({ bus: input.bus, pluginName: 'session-store' })) {
    detail = await input.bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'getSessionDetail',
      args: [{ sessionId: input.sessionId }],
      reason: '读取会话持久化详情用于审计文档或历史动态渲染',
    });
  }
  const memSession = input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'sessions',
    fn: 'peek',
    args: [input.sessionId],
    reason: '只读查看内存中活跃会话用于审计文档补全',
  });
  return input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'bots',
    fn: 'getReadableSessionDoc',
    args: [{ sessionId: input.sessionId, detail, memSession }],
    reason: '获取或动态渲染单场会话人类可读审计 Markdown 文档',
  });
}
