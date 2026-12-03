// @ts-check
/**
 * 积木 AI 会话地图轻量快照接口模块（归属 ch_web_api 插件目录）：
 * 暴露 GET /api/sessions/map?botId=<id>&limit=120，按需返回节点短预览、并发波次与分叉血缘边。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionMapCore from '../../utils/SessionMapCore.js';
import * as sessionMapDb from '../../utils/SessionMapDb.js';
import * as chatHelpers from './ChatHelpers.js';

/** 默认会话地图返回节点数上限。 */
const DEFAULT_MAP_LIMIT = 120;

/** 会话地图允许单次查询的最大节点数上限。 */
const MAX_MAP_LIMIT = 300;

/**
 * 注册轻量会话地图快照路由（GET /api/sessions/map）。
 * 建议英文：registerSessionMapRoute
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面。
 * @returns {void} 无返回值。
 */
export function 注册会话地图路由(deps) {
  const bus = deps.bus;

  deps.app.get('/api/sessions/map', async (req) => {
    chatHelpers.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readStringField({ record: queryObj, keys: ['botId'] });
    let limit = DEFAULT_MAP_LIMIT;
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, MAX_MAP_LIMIT);
    }

    let filterBotId;
    if (botId.length > 0) {
      filterBotId = botId;
    }
    const storedList = await bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'listRecentSessions',
      args: [{ botId: filterBotId, limit }],
      reason: '读取会话地图所需的最近持久化会话摘要列表',
    });
    const memRowSnapshots = bus.callFn({
      from: 'ch_web_api',
      plugin: 'sessions',
      fn: 'list',
      args: [],
      reason: '读取内存中活跃会话编号列表以合并最新运行态',
    });
    /** @type {import('../../Types.ts').SessionInstance[]} */
    const memSessions = [];
    for (const rowSnap of memRowSnapshots) {
      const inst = bus.callFn({
        from: 'ch_web_api',
        plugin: 'sessions',
        fn: 'peek',
        args: [rowSnap.id],
        reason: '只读提取活跃会话实时消息与运行耗时',
      });
      if (inst !== undefined) {
        memSessions.push(inst);
      }
    }

    const nowMs = Date.now();
    const merged = sessionMapDb.mergeStoredAndMemorySessions({
      storedList,
      memSessions,
      botIdFilter: botId,
      limit,
      nowMs,
    });
    const sessionIds = merged.summaries.map((item) => item.id);
    const dbStatsById = sessionMapDb.查询地图消息统计({ bus, sessionIds });
    const graph = sessionMapCore.assembleMapGraph({
      summaries: merged.summaries,
      memById: merged.memById,
      dbStatsById,
      nowMs,
    });

    let responseBotId = 'all';
    if (botId.length > 0) {
      responseBotId = botId;
    }
    return {
      ok: true,
      botId: responseBotId,
      count: graph.nodes.length,
      nodes: graph.nodes,
      edges: graph.edges,
      generatedAt: nowMs,
    };
  });
}
