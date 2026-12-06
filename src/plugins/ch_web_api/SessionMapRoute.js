// @ts-check
/**
 * 积木 AI 会话地图轻量快照接口（归属 ch_web_api 插件目录）：
 * 1. 核心职责：暴露 GET /api/sessions/map?botId=<id>&limit=120，委派 sessionStore.buildSessionMap 统一组装；
 * 2. 表边界守卫：不直接查库或遍历 sessions 缓存，全量表读写与内存合并均收敛于 session-store；
 * 3. 核心导出：注册会话地图路由（由 src/plugins/ch_web_api/Index.js 在构造期路由装配阶段调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';
import * as routeHelpers from './SessionRouteHelpers.js';

/** 默认会话地图返回节点数上限。 */
const DEFAULT_MAP_LIMIT = 120;

/** 会话地图允许单次查询的最大节点数上限。 */
const MAX_MAP_LIMIT = 300;

/**
 * 注册轻量会话地图快照路由（GET /api/sessions/map）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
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

    //==========================================================
    //  1. 校验请求鉴权并解析 botId 与条数上限参数
    //==========================================================
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const queryObj = recordUtils.toPlainObject(req.query);                     // 规范化查询参数对象
    const botId = recordUtils.readStringField({ record: queryObj, keys: ['botId'] });
    let limit = DEFAULT_MAP_LIMIT;                                             // 本次地图最大返回节点数
    const parsedLimit = Number(queryObj.limit);
    if (Number.isInteger(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, MAX_MAP_LIMIT);
    }
    const includeArchived = routeHelpers.parseIncludeArchivedValue(queryObj.includeArchived);

    /** 传给 sessionStore.buildSessionMap 的可选机器人过滤 ID @type {string | undefined} */
    let filterBotId;
    if (botId.length > 0) {
      filterBotId = botId;
    }

    //==========================================================
    //  2. 委派 session-store 组装完整会话地图并返回标准快照
    //==========================================================
    const graph = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'sessionStore',
      fn: 'buildSessionMap',
      args: [{ botId: filterBotId, limit, includeArchived }],
      reason: '委派 session-store 统一合并持久化与内存活跃会话并组装地图图谱',
    });

    let responseBotId = 'all';                                                 // 对外展示的筛选机器人标识
    if (botId.length > 0) {
      responseBotId = botId;
    }
    return {
      ok: true,
      botId: responseBotId,
      count: graph.nodes.length,
      archivedCount: graph.archivedCount,
      nodes: graph.nodes,
      edges: graph.edges,
      generatedAt: graph.generatedAt,
    };
  });
}
