// @ts-check
/**
 * 积木 AI 极简外置中继双 Web API（归属 ch_web_api 插件目录）：
 * 1. 核心职责：注册 GET/POST /api/relay/inbox（收件拉取与投递）与 POST /api/relay/reply（多渠道动态回复）；
 * 2. 协作拆分：建表 SQL、参数提取、Web 会话写库与飞书回复分发均收敛在同目录 RelayHelpers.js；
 * 3. 核心导出：注册外置中继路由（由 src/plugins/ch_web_api/Index.js 在构造期路由装配阶段调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as relayHelpers from './RelayHelpers.js';

/** 拉取中继收件箱时的默认单次返回条数上限。 */
const DEFAULT_INBOX_LIMIT = 50;

/** 拉取中继收件箱时允许客户端请求的最大条数上限。 */
const MAX_INBOX_LIMIT = 200;

/** 长轮询等待新收件时单次允许的最大等待毫秒数。 */
const MAX_LONG_POLL_MS = 30_000;

/**
 * 注册外置中继双路由：GET/POST /api/relay/inbox（拉取与投递收件）与 POST /api/relay/reply（动态多渠道回复）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerRelayRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify HTTP 实例与强类型总线门面。
 * @returns {void} 无返回值。
 */
export function 注册外置中继路由(deps) {
  const { app, bus } = deps;

  /**
   * 挂起等待新中继收件的长轮询等待器集合与动态报到台账（仅内存态，进程重启后由监听脚本重新报到）。
   * @type {Set<{ readonly workerId: string, readonly wake: () => void }>}
   */
  const relayWaiters = new Set();
  /**
   * 在线外部会话动态报到台账。
   * @type {Map<string, { readonly workerId: string, readonly name: string, readonly lastSeenAt: number }>}
   */
  const registeredAgents = new Map();

  /**
   * 唤醒匹配目标 workerId（或未指定过滤条件）的全部挂起长轮询等待器。
   * @param {{ readonly workerId: string }} input 目标外置工作节点标识。
   */
  const notifyWaiters = (input) => {
    for (const waiter of [...relayWaiters]) {
      if (waiter.workerId.length === 0 || waiter.workerId === input.workerId) {
        waiter.wake();
      }
    }
  };

  /**
   * 挂起当前请求直到目标 workerId 有新消息唤醒、超时或客户端断开连接。
   * @param {{
   *   readonly workerId: string,
   *   readonly waitMs: number,
   *   readonly req: import('fastify').FastifyRequest,
   * }} input 目标工作节点、等待时长与请求对象。
   * @returns {Promise<void>} 唤醒或到期承诺。
   */
  const waitForInboxWake = (input) => {
    return new Promise((resolve) => {
      if (input.req.raw.destroyed || input.req.raw.closed) {
        resolve();
        return;
      }
      let settled = false;                                                     // 本次等待是否已收口
      /** 超时兜底定时器句柄 @type {ReturnType<typeof setTimeout> | undefined} */
      let timerId;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        relayWaiters.delete(waiter);
        input.req.raw.removeListener('close', finish);
        resolve();
      };
      const waiter = { workerId: input.workerId, wake: finish };               // 登记到内存集合的唤醒句柄
      relayWaiters.add(waiter);
      timerId = setTimeout(finish, input.waitMs);
      input.req.raw.once('close', finish);
    });
  };

  bus.On({
    module: 'ch_web_api',
    event: 'relay/inbox-created',
    handlerName: 'wakeRelayWaiters',
    reason: '收到中继新消息入库事件后立即唤醒对应长轮询等待器',
    handler: (payload) => {
      notifyWaiters({ workerId: payload.workerId });
    },
  });

  app.addHook('onClose', async () => {
    for (const waiter of [...relayWaiters]) {
      waiter.wake();
    }
  });

  //==========================================================
  //  1. 注册外置程序拉取收件接口（GET /api/relay/inbox）
  //==========================================================
  // 注：relay_messages 建表与联合索引已由前置依赖插件 bots 在构造阶段单点注册。
  app.get('/api/relay/inbox', async (req) => {

    //==========================================================
    //  2.1 提取过滤参数（workerId / state / limit / waitMs）并构造查询条件
    //==========================================================
    const query = recordUtils.toPlainObject(req.query);                        // 规范化查询参数对象
    const workerId = recordUtils.readTextWithFallback({ record: query, keys: ['workerId', 'worker_id'] });
    const state = recordUtils.readTextWithFallback({ record: query, keys: ['state'], fallback: 'pending' });
    let limit = DEFAULT_INBOX_LIMIT;                                           // 本次拉取返回条数上限
    const parsedLimit = Number(query.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, MAX_INBOX_LIMIT);
    }
    let waitMs = 0;                                                            // 可选长轮询等待毫秒数
    let rawWaitMs = query.waitMs;
    if (rawWaitMs === undefined) {
      rawWaitMs = query.wait_ms;
    }
    const parsedWaitMs = Number(rawWaitMs);
    if (Number.isInteger(parsedWaitMs) && parsedWaitMs > 0) {
      waitMs = Math.min(parsedWaitMs, MAX_LONG_POLL_MS);
    }

    /** SQL WHERE 子句过滤条件片段数组 @type {string[]} */
    const conditions = [];
    /** 与 WHERE 占位符按序对应的 SQL 绑定参数数组 @type {unknown[]} */
    const sqlParams = [];
    if (state !== 'all') {
      conditions.push('state = ?');
      sqlParams.push(state);
    }
    if (workerId.length > 0) {
      conditions.push('worker_id = ?');
      sqlParams.push(workerId);
    }

    let whereSql = '';                                                         // 拼接完成的 WHERE 条件子句
    if (conditions.length > 0) {
      whereSql = ` WHERE ${conditions.join(' AND ')}`;
    }
    sqlParams.push(limit);

    //==========================================================
    //  2.2 按自增编号升序查询收件记录（无待处理且传入 waitMs 时挂起长轮询唤醒）
    //==========================================================
    const queryInboxItems = () => {
      const rows = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'store',
        fn: 'queryAll',
        args: [
          {
            sql: `SELECT * FROM relay_messages${whereSql} ORDER BY id ASC LIMIT ?`,
            params: sqlParams,
          },
        ],
        reason: '外置程序拉取中继收件箱消息清单',
      });
      return rows.map((row) => relayHelpers.解析中继行(row));
    };

    let items = queryInboxItems();                                             // 转换后的对外收件条目列表
    if (items.length === 0 && waitMs > 0) {
      await waitForInboxWake({ workerId, waitMs, req });
      items = queryInboxItems();
    }
    let lastId = 0;                                                            // 本批最后一条消息自增编号
    if (items.length > 0) {
      lastId = Number(items[items.length - 1].id);
    }
    return {
      ok: true,
      count: items.length,
      lastId,
      items,
    };
  });

  //==========================================================
  //  3. 注册外部投递中继收件接口（POST /api/relay/inbox）
  //==========================================================
  app.post('/api/relay/inbox', async (req, reply) => {

    //==========================================================
    //  3.1 校验入站消息正文并解析来源渠道与默认回复目标
    //==========================================================
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const text = recordUtils.readTextWithFallback({ record: body, keys: ['text', 'message'] });
    if (text.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const workerId = recordUtils.readTextWithFallback({ record: body, keys: ['workerId', 'worker_id'] });
    const botId = recordUtils.readTextWithFallback({ record: body, keys: ['botId', 'bot_id'], fallback: 'default' });
    const sourceChannel = recordUtils.readTextWithFallback({
      record: body,
      keys: ['sourceChannel', 'source_channel'],
      fallback: 'api',
    });
    const feishuMeta = relayHelpers.规整飞书元信息(body.feishuMeta);            // 可选飞书来路元数据

    // 未显式指定默认回复渠道时：飞书来路默认双发 ['feishu', 'web']，其余默认 ['web']。
    let defaultChannels = relayHelpers.规整渠道列表(body.defaultChannels);
    if (defaultChannels.length === 0 && sourceChannel === 'feishu') {
      defaultChannels = ['feishu', 'web'];
    }
    if (defaultChannels.length === 0) {
      defaultChannels = ['web'];
    }

    //==========================================================
    //  3.2 先落库 Web 会话留痕，再插入 pending 中继收件记录
    //==========================================================
    const rawSessionId = recordUtils.readTextWithFallback({ record: body, keys: ['sessionId', 'session_id'] });
    const webWriteRes = await relayHelpers.写入Web会话消息({
      bus,
      sessionId: rawSessionId,
      botId,
      sourceChannel,
      role: 'user',
      text,
    });

    const nowMs = Date.now();                                                  // 收件入库毫秒时间戳
    let feishuMetaJson = '';                                                   // 序列化后的飞书来路元信息 JSON
    if (feishuMeta !== null) {
      feishuMetaJson = JSON.stringify(feishuMeta);
    }

    const insertResult = relayHelpers.execSQL({
      bus,
      sql: relayHelpers.SQL_INS_RELAY,
      params: [
        workerId,
        botId,
        sourceChannel,
        webWriteRes.sessionId,
        text,
        feishuMetaJson,
        JSON.stringify(defaultChannels),
        'pending',
        '',
        nowMs,
        0,
      ],
      reason: '向中继收件箱投递待外置程序处理的消息',
    });

    const item = {
      id: insertResult.lastInsertRowid,
      workerId,
      botId,
      sourceChannel,
      sessionId: webWriteRes.sessionId,
      text,
      feishuMeta,
      defaultChannels,
      state: 'pending',
      replyText: '',
      createdAt: nowMs,
      repliedAt: null,
    };
    notifyWaiters({ workerId });
    return { ok: true, item };
  });

  //==========================================================
  //  4. 注册动态多渠道回复接口（POST /api/relay/reply）
  //==========================================================
  app.post('/api/relay/reply', async (req, reply) => {

    //==========================================================
    //  4.1 校验回复目标 id 与正文，并从数据库加载原始中继记录
    //==========================================================
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const id = Number(body.id);                                                // 目标中继消息自增编号
    if (!Number.isSafeInteger(id) || id <= 0) {
      await reply.code(400).send({ ok: false, error: 'id 必须为正整数' });
      return;
    }

    const text = recordUtils.readTextWithFallback({ record: body, keys: ['text', 'reply'] });
    if (text.length === 0) {
      await reply.code(400).send({ ok: false, error: 'text 不能为空' });
      return;
    }

    const row = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'store',
      fn: 'queryOne',
      args: [{ sql: 'SELECT * FROM relay_messages WHERE id = ?', params: [id] }],
      reason: '回复前读取目标中继消息原始记录',
    });
    if (row === undefined) {
      await reply.code(404).send({ ok: false, error: '未找到对应中继消息' });
      return;
    }
    const record = relayHelpers.解析中继行(row);                                // 解析后的原始中继消息结构体

    //==========================================================
    //  4.2 决策目标分发渠道清单并按序投递各渠道（feishu / web）
    //==========================================================
    let targetChannels = relayHelpers.规整渠道列表(body.channels);              // 本次回复最终投递渠道列表
    if (targetChannels.length === 0) {
      targetChannels = relayHelpers.规整渠道列表(record.defaultChannels);
    }
    if (targetChannels.length === 0) {
      targetChannels = ['web'];
    }

    const feishuTarget = recordUtils.toPlainObject(body.feishuTarget);         // 请求覆盖的飞书目标参数
    let sessionId = recordUtils.readTextWithFallback({
      record: body,
      keys: ['sessionId', 'session_id'],
      fallback: String(record.sessionId),
    });

    /** 各回复渠道的分发回执结果清单 @type {Record<string, unknown>[]} */
    const channelResults = [];
    for (const channelName of targetChannels) {
      if (channelName === 'feishu') {
        const feishuRes = await relayHelpers.发送飞书回复({
          bus,
          text,
          storedMeta: record.feishuMeta,
          feishuTarget,
        });
        channelResults.push(feishuRes);
        continue;
      }
      if (channelName === 'web') {
        const webRes = await relayHelpers.写入Web会话消息({
          bus,
          sessionId,
          botId: String(record.botId),
          sourceChannel: String(record.sourceChannel),
          role: 'assistant',
          text,
        });
        sessionId = webRes.sessionId;
        channelResults.push({ channel: 'web', ok: true, ...webRes });
        continue;
      }
      channelResults.push({ channel: channelName, ok: false, error: '暂不支持该回复渠道' });
    }

    //==========================================================
    //  4.3 回写中继消息已回复状态并返回汇总回执
    //==========================================================
    const repliedAt = Date.now();                                              // 本次回复完成毫秒时间戳
    const updateRelaySql =
      'UPDATE relay_messages SET state = ?, reply_text = ?, replied_at = ?, session_id = ? WHERE id = ?';
    relayHelpers.execSQL({
      bus,
      sql: updateRelaySql,
      params: ['replied', text, repliedAt, sessionId, id],
      reason: '多渠道回复完成后更新中继消息为 replied 状态',
    });

    const message = {
      ...record,
      sessionId,
      state: 'replied',
      replyText: text,
      repliedAt,
    };
    return {
      ok: true,
      message,
      channels: targetChannels,
      channelResults,
    };
  });

  //==========================================================
  //  5. 注册外部 AI 会话动态报到与在线清单接口（POST/GET /api/relay/agents*）
  //==========================================================
  app.post('/api/relay/agents/register', async (req, reply) => {
    const body = recordUtils.toPlainObject(req.body);                          // 规范化请求体对象
    const workerId = recordUtils.readTextWithFallback({ record: body, keys: ['workerId', 'worker_id'] });
    if (workerId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'workerId 不能为空' });
      return;
    }

    const agentName = recordUtils.readTextWithFallback({
      record: body,
      keys: ['name'],
      fallback: workerId,
    });
    const agent = { workerId, name: agentName, lastSeenAt: Date.now() };       // 本次登记的外部会话快照
    registeredAgents.set(workerId, agent);
    return {
      ok: true,
      agent,
      endpoints: { inbox: '/api/relay/inbox', reply: '/api/relay/reply' },
    };
  });

  app.get('/api/relay/agents', async () => {
    const agents = [...registeredAgents.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return { ok: true, count: agents.length, agents };
  });
}

/*
 * 【后续按需完善的风险提醒（当前刻意保持极简，暂未预先塞入防御逻辑）】
 * 1. 安全鉴权：当前 /api/relay/inbox 与 /api/relay/reply 未加回环或 Bearer Token 鉴权；开放外网前需补全。
 * 2. 并发防重入与幂等：未加并发锁与抢单态，多外置程序并发拉取或重复回复同一 id 可能导致重复发信。
 * 3. 发送失败重试：按 channels 逐渠道尽力发送后即标 replied，飞书失败不会自动重试，后续可补重试队列。
 * 4. 服务崩溃恢复：无外置程序心跳与任务租约，处理中途崩溃时消息将留在 pending 等待重启后重新拉取。
 */
