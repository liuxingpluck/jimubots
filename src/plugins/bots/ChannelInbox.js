// @ts-check
/**
 * 积木 AI 统一渠道收件核心逻辑（归属 bots 插件目录）：
 * 1. 核心职责：统一收口正文校验、Bot/模型解析、1 秒连发合并、20 位并发会话创建、appendMessage 入队与开跑；
 * 2. 外置分流：单点维护 relay_messages 建表 DDL 与索引，当机器人配置 relayWorker 时自动写入中继队列；
 * 3. 核心导出：注册外置中继数据表（供 bots/Index.js 启动登记）、接收渠道消息（供 Bots.receiveMessage 调用）。
 */
import * as tracer from '../../trace/Tracer.ts';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as modelCapabilities from '../ch_web_api/ModelCapabilitiesHelper.js';
import * as relayRouting from './RelayRoutingHelper.js';

/** 外部渠道 metadata 严禁覆盖的系统保留元数据键名集合。 */
const RESERVED_META_KEYS = new Set([
  'scopeKey',
  'botId',
  'botName',
  'workspace',
  'workspaceId',
  'channel',
  'sender',
  'forkFromSessionId',
  'originBotId',
  'currentBotId',
  'handledBotIds',
  'maxSteps',
  'entryTrace',
  'appId',
  'thinkingEffort',
  'executionMode',
]);

/** 外置中继收件表全仓唯一幂等建表 DDL（每列对齐中文注释并预留 ext_json 扩展列）。 */
const RELAY_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS relay_messages (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,  -- 自增中继消息编号
  worker_id              TEXT    NOT NULL DEFAULT '',        -- 目标外置程序标识
  bot_id                 TEXT    NOT NULL DEFAULT '',        -- 关联机器人编号
  source_channel         TEXT    NOT NULL DEFAULT 'api',     -- 入站来源渠道（feishu / web / api）
  session_id             TEXT    NOT NULL DEFAULT '',        -- 关联 20 位 Web 会话编号
  text                   TEXT    NOT NULL DEFAULT '',        -- 入站消息正文内容
  feishu_meta_json       TEXT    NOT NULL DEFAULT '',        -- 飞书来路元数据 JSON（空串表示无）
  default_channels_json  TEXT    NOT NULL DEFAULT '["web"]', -- 默认回复目标渠道 JSON 数组
  state                  TEXT    NOT NULL DEFAULT 'pending', -- 处理状态（pending / replied）
  reply_text             TEXT    NOT NULL DEFAULT '',        -- 外置程序回复正文
  created_at             INTEGER NOT NULL,                   -- 入站创建毫秒时间戳
  replied_at             INTEGER NOT NULL DEFAULT 0,         -- 回复完成毫秒时间戳（0 表示未回复）
  ext_json               TEXT    NOT NULL DEFAULT '{}'       -- 预留扩展字段 JSON，未知新字段先落此列
);`.trim();

/** 按处理状态、外置程序标识与自增编号加速拉取待处理消息的唯一联合索引 DDL。 */
const RELAY_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_relay_messages_state_worker ON relay_messages (state, worker_id, id ASC);';

/** 向 relay_messages 插入一条待处理外置中继消息的参数化 SQL。 */
const RELAY_INSERT_SQL =
  'INSERT INTO relay_messages (worker_id, bot_id, source_channel, session_id, text,'
  + ' feishu_meta_json, default_channels_json, state, reply_text, created_at, replied_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/**
 * 向 Store 单点幂等登记 relay_messages 收件表与联合索引（仅在 store 插件在线时执行，全仓唯一建表维护点）。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.constructor 在启动装配阶段调用一次。
 * 建议英文：registerRelayTable
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function 注册外置中继数据表(input) {
  const isStoreOnline = input.bus.CallFn({
    from: 'bots',
    plugin: 'resources',
    fn: 'isPluginOnline',
    args: ['store'],
    reason: '启动单点注册 relay_messages 表前检测 store 插件是否在线',
  });
  if (!isStoreOnline) return;

  input.bus.CallFn({
    from: 'bots',
    plugin: 'store',
    fn: 'registerTable',
    args: [
      {
        plugin: 'bots',
        name: 'relay_messages',
        createSql: RELAY_CREATE_SQL,
        indexes: [RELAY_INDEX_SQL],
      },
    ],
    reason: '初始化：单点注册外置中继收件箱 relay_messages 表与联合索引',
  });
}

/**
 * 校验并提取可选的 20 位分叉来源会话编号。
 * 建议英文：parseForkSessionId
 * @param {string | undefined} rawForkId 原始分叉来源编号。
 * @returns {string} 合法 20 位编号或空串。
 */
function 解析分叉来源编号(rawForkId) {
  if (rawForkId === undefined || rawForkId.trim().length === 0) return '';

  const trimmed = rawForkId.trim();                                            // 裁剪空白后的分叉父会话 ID
  if (!recordUtils.ID20_RE.test(trimmed)) {
    throw new Error('无效的 forkFromSessionId，必须为 20 位数字');
  }

  return trimmed;
}

/**
 * 将外置模式机器人收到的消息落盘至 relay_messages 表，供外置程序通过 GET /api/relay/inbox 拉取。
 * 建议英文：enqueueRelayMessage
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workerId: string,
 *   readonly botId: string,
 *   readonly channel: string,
 *   readonly sessionId: string,
 *   readonly text: string,
 *   readonly metadata?: Record<string, unknown>,
 *   readonly onRelayEnqueued?: (payload: import('../../types/Types.ts').RelayInboxCreatedPayload) => void,
 * }} input 外置中继写入参数。
 */
function 写入外置中继收件(input) {

  //==========================================================
  //  1. 检查 store 插件在线状态并组装飞书来路元数据与默认回复渠道
  //==========================================================
  const isStoreOnline = input.bus.CallFn({
    from: 'bots',
    plugin: 'resources',
    fn: 'isPluginOnline',
    args: ['store'],
    reason: '外置模式入站分流前检测 store 插件是否在线',
  });
  if (!isStoreOnline) return;

  let defaultChannels = ['web'];                                               // 默认回复目标渠道列表
  let feishuMetaJson = '';                                                     // 序列化后的飞书来路元数据 JSON
  if (input.channel === 'feishu') {
    defaultChannels = ['feishu', 'web'];
    const metaObj = recordUtils.toPlainObject(input.metadata);                 // 规范化后的渠道附加元数据
    const appId = recordUtils.readStringField({ record: metaObj, keys: ['appId', 'app_id'] });
    const chatId = recordUtils.readStringField({ record: metaObj, keys: ['chatId', 'chat_id'] });
    const messageId = recordUtils.readStringField({ record: metaObj, keys: ['messageId', 'message_id'] });
    if (appId.length > 0 || chatId.length > 0 || messageId.length > 0) {
      feishuMetaJson = JSON.stringify({ appId, chatId, messageId });
    }
  }

  //==========================================================
  //  2. 向已注册的 relay_messages 表插入待处理中继记录
  //==========================================================
  input.bus.CallFn({
    from: 'bots',
    plugin: 'store',
    fn: 'runSql',
    args: [
      {
        sql: RELAY_INSERT_SQL,
        params: [
          input.workerId,
          input.botId,
          input.channel,
          input.sessionId,
          input.text,
          feishuMetaJson,
          JSON.stringify(defaultChannels),
          'pending',
          '',
          Date.now(),
          0,
        ],
      },
    ],
    reason: '外置模式入站分流：将消息写入 relay_messages 供外置程序拉取',
  });
  if (input.onRelayEnqueued !== undefined) {
    input.onRelayEnqueued({
      workerId: input.workerId,
      botId: input.botId,
      sessionId: input.sessionId,
    });
  }
}

/**
 * 解析目标机器人配置与生效模型标识（委派 resources.resolveBotAndModel 统一兜底链）。
 * 建议英文：resolveBotAndModel
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId?: string,
 *   readonly model?: string,
 * }} input 总线门面、可选机器人标识与覆盖模型。
 * @returns {import('../../types/Types.ts').ResolvedBotAndModel} 解析后的机器人、模型与外置工作节点摘要。
 */
function 解析机器人与模型(input) {
  return input.bus.CallFn({
    from: 'bots',
    plugin: 'resources',
    fn: 'resolveBotAndModel',
    args: [{ botId: input.botId, model: input.model }],
    reason: '统一收件：按优先级解析目标机器人、默认工作区、模型与外置工作节点',
  });
}

/**
 * 构造写入新会话 meta 的安全扩展元数据字典（过滤原型污染键并锁定核心标识字段）。
 * 建议英文：buildSessionMeta
 * @param {{
 *   readonly bot: { readonly botId: string, readonly botName: string, readonly workspace: string },
 *   readonly channel: string,
 *   readonly sender: string,
 *   readonly scopeKey: string,
 *   readonly forkFromSessionId: string,
 *   readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 *   readonly executionMode: 'auto' | 'approve',
 *   readonly metadata?: Record<string, unknown>,
 * }} input 机器人摘要、渠道上下文与附加元数据。
 * @returns {Record<string, unknown>} 规整后的会话扩展元数据对象。
 */
function 构造会话元数据(input) {
  /** 写入新会话 meta 的安全键值映射字典 @type {Record<string, unknown>} */
  const meta = {};
  if (recordUtils.isPlainObject(input.metadata)) {
    for (const [key, value] of Object.entries(input.metadata)) {
      // 跳过原型污染保留键与系统核心保留字段，禁止外部入参伪造归属。
      if (recordUtils.RESERVED_PROTO_KEYS.has(key) || RESERVED_META_KEYS.has(key)) continue;
      meta[key] = value;
    }
  }

  meta.botId = input.bot.botId;
  meta.botName = input.bot.botName;
  meta.workspace = input.bot.workspace;
  meta.workspaceId = input.bot.workspace;
  meta.channel = input.channel;
  meta.sender = input.sender;
  meta.originBotId = input.bot.botId;
  meta.currentBotId = input.bot.botId;
  meta.handledBotIds = [input.bot.botId];
  meta.thinkingEffort = input.thinkingEffort;
  meta.executionMode = input.executionMode;
  if (input.scopeKey.length > 0) {
    meta.scopeKey = input.scopeKey;
  }
  if (input.forkFromSessionId.length > 0) {
    meta.forkFromSessionId = input.forkFromSessionId;
  }
  return meta;
}

/**
 * 校验同工作区分叉边界：经 sessionStore.getSessionWorkspaceInfo 查询父会话归属，归档或跨区直接抛 409 拒绝。
 * 建议英文：assertSameWorkspaceFork
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly forkFromSessionId: string,
 *   readonly targetWorkspace: string,
 * }} input 总线门面、分叉来源父会话 ID 与目标机器人工作区。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 校验同工作区分叉(input) {
  if (input.forkFromSessionId.length === 0) return;

  //==========================================================
  //  1. 优先经 session-store 正式接口查询父会话归属（离线模式回落只读内存）
  //==========================================================
  let parentWsId = '';                                                         // 分叉来源父会话所属工作区 ID
  let parentState = '';                                                        // 分叉来源父会话当前运行状态
  let parentArchived = false;                                                  // 分叉来源父会话是否已归档隐藏
  const isSessionStoreOnline = input.bus.CallFn({
    from: 'bots',
    plugin: 'resources',
    fn: 'isPluginOnline',
    args: ['session-store'],
    reason: '校验分叉父会话前检测 session-store 是否在线',
  });
  if (isSessionStoreOnline) {
    const parentInfo = await input.bus.CallFn({
      from: 'bots',
      plugin: 'sessionStore',
      fn: 'getSessionWorkspaceInfo',
      args: [input.forkFromSessionId],
      reason: '查询分叉来源父会话的工作区归属与状态，拦截跨工作区分叉',
    });
    if (parentInfo !== undefined) {
      parentWsId = parentInfo.workspaceId;
      parentState = parentInfo.state;
      parentArchived = parentInfo.archived === true;
    }
  }
  if (!isSessionStoreOnline) {
    const memParent = input.bus.CallFn({
      from: 'bots',
      plugin: 'sessions',
      fn: 'peek',
      args: [input.forkFromSessionId],
      reason: '纯内存模式下只读核验分叉来源父会话的工作区归属',
    });
    if (memParent !== undefined) {
      parentWsId = memParent.getWorkspaceId();
      parentState = memParent.row.state;
      parentArchived = memParent.row.archived === true || memParent.读取扩展数据('archived') === true;
    }
  }

  //==========================================================
  //  2. 拦截已归档父会话与跨工作区分叉（统一返回 409 状态码）
  //==========================================================
  if (parentState === 'archived' || parentArchived) {
    /** 带 409 冲突状态码的归档分叉拒绝错误 @type {Error & { statusCode?: number }} */
    const err = new Error(`禁止分叉已归档会话：${input.forkFromSessionId}`);
    err.statusCode = 409;
    throw err;
  }
  if (parentWsId.length > 0 && parentWsId !== input.targetWorkspace) {
    /** 带 409 冲突状态码的跨工作区分叉拒绝错误 @type {Error & { statusCode?: number }} */
    const err = new Error(
      `禁止跨工作区分叉会话：父会话属于 ${parentWsId}，当前机器人工作区为 ${input.targetWorkspace}`,
    );
    err.statusCode = 409;
    throw err;
  }
}

/**
 * 生成 1 秒合并分组键（含 channel/botId/scopeKey/sender/model/sessionKind/fork，自定义键强制加前缀命名空间）。
 * 建议英文：resolveMergeKey
 * @param {{
 *   readonly channel: string,
 *   readonly botId: string,
 *   readonly scopeKey: string,
 *   readonly sender: string,
 *   readonly model: string,
 *   readonly sessionKind: string,
 *   readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 *   readonly forkFromSessionId: string,
 *   readonly mergeKey?: string,
 * }} input 渠道、机器人、隔离域、发言人、模型、会话类型、思考强度、分叉编号与可选自定义键。
 * @returns {string} 合并分组键。
 */
function 计算合并分组键(input) {
  const customKey = recordUtils.readNonEmptyText({ value: input.mergeKey });    // 调用方可选传入的自定义合帧键
  if (customKey.length > 0) {
    const namespaced = `${input.channel}:${input.botId}:${input.scopeKey}:${customKey}`;
    return JSON.stringify([
      'custom',
      namespaced,
      input.sender,
      input.model,
      input.sessionKind,
      input.thinkingEffort,
      input.forkFromSessionId,
    ]);
  }

  return JSON.stringify([
    'default',
    input.channel,
    input.botId,
    input.scopeKey,
    input.sender,
    input.model,
    input.sessionKind,
    input.thinkingEffort,
    input.forkFromSessionId,
  ]);
}

/**
 * 统一渠道收件核心流程：校验正文、定位机器人与模型、1 秒窗口合并并创建 20 位并发会话压入 appendMessage 开跑。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.receiveMessage 调用（承接 Web / 飞书 / CLI 全渠道入站）。
 * 建议英文：receiveChannelMessage
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly mergeMessage: (input: import('../../types/Types.ts').MergeMessageInput) =>
 *     Promise<import('../../types/Types.ts').MergeOutcome>,
 *   readonly input: import('../../types/Types.ts').ReceiveMessageInput,
 *   readonly onRelayEnqueued?: (payload: import('../../types/Types.ts').RelayInboxCreatedPayload) => void,
 * }} params 总线门面、合并函数、标准收件参数与可选中继唤醒回调。
 * @returns {Promise<import('../../types/Types.ts').MergeOutcome>} 本条消息所在批次的合并与会话句柄结果。
 */
export async function 接收渠道消息(params) {

  //==========================================================
  //  1. 校验正文非空并解析渠道上下文、机器人与分叉安全边界
  //==========================================================
  const input = params.input;
  if (
    typeof input !== 'object'
    || input === null
    || typeof input.text !== 'string'
    || input.text.trim().length === 0
  ) {
    throw new Error('消息正文不能为空');
  }

  const channel = recordUtils.readNonEmptyText({ value: input.channel, fallback: 'web' });
  const sender = recordUtils.readNonEmptyText({ value: input.sender, fallback: 'user' });
  const scopeKey = recordUtils.readNonEmptyText({ value: input.scopeKey });
  const sessionKind = recordUtils.readNonEmptyText({ value: input.sessionKind, fallback: 'front' });
  const forkFromSessionId = 解析分叉来源编号(input.forkFromSessionId);          // 校验后的分叉父会话 ID
  const bot = 解析机器人与模型({ bus: params.bus, botId: input.botId, model: input.model });
  await 校验同工作区分叉({ bus: params.bus, forkFromSessionId, targetWorkspace: bot.workspace });

  let thinkingEffort = recordUtils.normalizeThinkingEffort({ value: input.thinkingEffort });
  if (thinkingEffort === 'default') {
    const config = params.bus.ReadVal({
      from: 'bots',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照按目标模型解析默认次高思考强度档位',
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
  //  2. 组装安全会话元数据、入口追踪快照与 1 秒合帧分组键
  //==========================================================
  /** 规范化后的工具执行模式（默认审核确认模式 approve） @type {'auto' | 'approve'} */
  let executionMode = 'approve';
  if (input.executionMode === 'auto') {
    executionMode = 'auto';
  }
  const meta = 构造会话元数据({
    bot,
    channel,
    sender,
    scopeKey,
    forkFromSessionId,
    thinkingEffort,
    executionMode,
    metadata: input.metadata,
  });

  /** 原始入站入口追踪快照（用于输出首行 [ENTRY] 轨迹日志） @type {unknown} */
  let rawEntryTrace = input.entryTrace;
  if (rawEntryTrace === undefined && recordUtils.isPlainObject(input.metadata)) {
    rawEntryTrace = input.metadata.entryTrace;
  }
  const entryTrace = tracer.NormalizeEntryTrace({
    raw: rawEntryTrace,
    fallbackChannel: channel,
  });
  const mergeKey = 计算合并分组键({
    channel,
    botId: bot.botId,
    scopeKey,
    sender,
    model: bot.model,
    sessionKind,
    thinkingEffort,
    forkFromSessionId,
    mergeKey: input.mergeKey,
  });

  //==========================================================
  //  3. 提交 1 秒固定窗口合并器，到期后创建会话并按模式分流开跑
  //==========================================================
  /**
   * 窗口到期派发：创建 20 位并发会话，外置模式分流中继表，内置模式压入 appendMessage 启动主循环。
   * @param {string} mergedText 合并后的消息正文。
   * @returns {Promise<import('../../types/Types.ts').MergedTurn>} 会话实例与运行收工承诺。
   */
  const dispatch = async (mergedText) => {
    const routeConfig = params.bus.ReadVal({
      from: 'bots',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照解析飞书好友私聊、群聊与前缀多路外置中继路由',
    });
    const resolvedRoute = relayRouting.解析外置中继路由({
      config: routeConfig,
      botId: bot.botId,
      defaultWorker: bot.relayWorker,
      channel,
      sender,
      metadata: input.metadata,
      text: mergedText,
    });
    if (resolvedRoute.workerId.length > 0) {
      meta.relayWorker = resolvedRoute.workerId;
    }
    const session = params.bus.CallFn({
      from: 'bots',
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
      reason: '统一渠道收件：窗口收口后新建 20 位并发会话并开跑',
    });

    // 若命中外置中继路由或机器人绑定了外置工作节点，仅记录入站消息、切为 running 并写入 relay_messages。
    if (resolvedRoute.workerId.length > 0) {
      session.send(resolvedRoute.text);
      session.标记运行中();
      写入外置中继收件({
        bus: params.bus,
        workerId: resolvedRoute.workerId,
        botId: bot.botId,
        channel,
        sessionId: session.row.id,
        text: resolvedRoute.text,
        metadata: input.metadata,
        onRelayEnqueued: params.onRelayEnqueued,
      });
      return { session, runResult: Promise.resolve(session.row) };
    }

    session.appendMessage({ content: resolvedRoute.text });
    const runResult = session.run();                                           // 会话异步主循环结束承诺
    return { session, runResult };
  };

  return params.mergeMessage({ key: mergeKey, text: input.text, dispatch });
}
