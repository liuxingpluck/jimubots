// @ts-check
/**
 * 积木 AI 思考图 HTTP 接口路由（归属 ch_web_api 插件目录）：
 * 1. GET /api/thinking-graph：读取机器人主题、约束、执行分支、知识卡片、工具节点与登记历史；
 * 2. POST /api/thinking-graph/nodes：新建或更新思考图节点（透传标签、双向双链、工具名与演进上下文）；
 * 3. DELETE /api/thinking-graph/nodes/:id：级联删除思考节点及子分支并清理悬空双链；
 * 4. POST /api/thinking-graph/checks：登记强行约束或知识/工具引用检查记录（含顺序号与用途类别）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';

/** 允许的思考节点语义类别映射表。 @type {ReadonlyMap<string, import('../../types/Types.ts').ThinkingNodeType>} */
const NODE_TYPE_MAP = new Map([
  ['topic', 'topic'],
  ['constraint', 'constraint'],
  ['execution', 'execution'],
  ['knowledge', 'knowledge'],
  ['tool', 'tool'],
]);

/** 允许的检查登记使用类别映射表。 @type {ReadonlyMap<string, 'knowledge' | 'tool' | 'constraint'>} */
const USAGE_KIND_MAP = new Map([
  ['knowledge', 'knowledge'],
  ['tool', 'tool'],
  ['constraint', 'constraint'],
]);

/**
 * 解析可选思考节点类别字符串。
 * 建议英文：readOptionalNodeType
 * @param {unknown} raw 原始 nodeType 字段值。
 * @returns {import('../../types/Types.ts').ThinkingNodeType | undefined} 合法类别或 undefined。
 */
function 读取节点类别(raw) {
  if (typeof raw !== 'string') return undefined;

  return NODE_TYPE_MAP.get(raw.trim().toLowerCase());
}

/**
 * 解析可选检查用途类别字符串。
 * 建议英文：readOptionalUsageKind
 * @param {unknown} raw 原始 usageKind 字段值。
 * @returns {'knowledge' | 'tool' | 'constraint' | undefined} 合法用途类别或 undefined。
 */
function 读取使用类型(raw) {
  if (typeof raw !== 'string') return undefined;

  return USAGE_KIND_MAP.get(raw.trim().toLowerCase());
}

/**
 * 读取请求体中的可选字符串数组字段。
 * 建议英文：readOptionalStringList
 * @param {{ readonly record: Record<string, unknown>, readonly key: string }} input 请求体对象与键名。
 * @returns {readonly string[] | undefined} 过滤后的字符串数组或 undefined。
 */
function 读取可选字符串数组(input) {
  const raw = input.record[input.key];
  if (!Array.isArray(raw)) return undefined;

  return raw.filter((item) => typeof item === 'string');
}

/**
 * 读取请求体中的可选有限数字字段。
 * 建议英文：readOptionalNumber
 * @param {{ readonly record: Record<string, unknown>, readonly key: string }} input 请求体对象与键名。
 * @returns {number | undefined} 有限数字值或 undefined。
 */
function 读取可选数字(input) {
  const raw = input.record[input.key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;

  return undefined;
}

/**
 * 注册思考图读、写、删与约束检查登记 4 组 HTTP 接口。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 调用。
 * 建议英文：registerThinkingGraphRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面依赖。
 */
export function 注册思考图路由(deps) {
  const { app, bus } = deps;

  // ==================== 1. 查询指定机器人的完整思考图与登记记录（GET /api/thinking-graph） ====================
  app.get('/api/thinking-graph', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const query = recordUtils.toPlainObject(req.query);
    const botId = recordUtils.readStringField({ record: query, keys: ['botId'] });
    if (botId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'botId 不能为空' });
      return;
    }

    const result = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'getThinkingGraph',
      args: [{ botId }],
      reason: 'HTTP 接口读取机器人思考图主题、知识双链与检查台账',
    });
    await reply.code(200).send({ ok: true, ...result });
  });

  // ==================== 2. 新建或更新思考图节点（POST /api/thinking-graph/nodes） ====================
  app.post('/api/thinking-graph/nodes', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    const botId = recordUtils.readStringField({ record: body, keys: ['botId'] });
    const title = recordUtils.readStringField({ record: body, keys: ['title'] });
    const nodeId = recordUtils.readOptionalText({ record: body, key: 'id', trim: true });
    if (botId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'botId 不能为空' });
      return;
    }
    if (nodeId === undefined && title.length === 0) {
      await reply.code(400).send({ ok: false, error: '新建思考节点时 title 不能为空' });
      return;
    }

    /** @type {boolean | undefined} */
    let mandatory;                                                             // 可选强行约束标记
    if (typeof body.mandatory === 'boolean') {
      mandatory = body.mandatory;
    }

    const saved = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'upsertThinkingNode',
      args: [
        {
          id: nodeId,
          botId,
          parentId: recordUtils.readOptionalText({ record: body, key: 'parentId', allowEmpty: true, trim: true }),
          nodeType: 读取节点类别(body.nodeType),
          category: recordUtils.readOptionalText({ record: body, key: 'category', allowEmpty: true, trim: true }),
          title,
          summary: recordUtils.readOptionalText({ record: body, key: 'summary', allowEmpty: true, trim: true }),
          mandatory,
          sortOrder: 读取可选数字({ record: body, key: 'sortOrder' }),
          sessionIds: 读取可选字符串数组({ record: body, key: 'sessionIds' }),
          linkSessionId: recordUtils.readOptionalText({ record: body, key: 'linkSessionId', trim: true }),
          unlinkSessionId: recordUtils.readOptionalText({ record: body, key: 'unlinkSessionId', trim: true }),
          tags: 读取可选字符串数组({ record: body, key: 'tags' }),
          links: 读取可选字符串数组({ record: body, key: 'links' }),
          linkNodeId: recordUtils.readOptionalText({ record: body, key: 'linkNodeId', trim: true }),
          unlinkNodeId: recordUtils.readOptionalText({ record: body, key: 'unlinkNodeId', trim: true }),
          toolName: recordUtils.readOptionalText({ record: body, key: 'toolName', allowEmpty: true, trim: true }),
          sourceUrl: recordUtils.readOptionalText({ record: body, key: 'sourceUrl', allowEmpty: true, trim: true }),
          actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
          sessionId: recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }),
        },
      ],
      reason: 'HTTP 接口创建或更新思考图节点、双链与演进版本',
    });
    await reply.code(200).send({ ok: true, node: saved });
  });

  // ==================== 3. 级联删除思考节点及子分支（DELETE /api/thinking-graph/nodes/:id） ====================
  app.delete('/api/thinking-graph/nodes/:id', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const nodeId = recordUtils.readStringField({ record: params, keys: ['id'] });
    if (nodeId.length === 0) {
      await reply.code(400).send({ ok: false, error: 'nodeId 不能为空' });
      return;
    }

    const outcome = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'deleteThinkingNode',
      args: [{ nodeId }],
      reason: 'HTTP 接口删除思考图节点及全部下级分支',
    });
    await reply.code(200).send({ ok: true, ...outcome });
  });

  // ==================== 4. 登记约束遵守或知识/工具引用检查记录（POST /api/thinking-graph/checks） ====================
  app.post('/api/thinking-graph/checks', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    const nodeId = recordUtils.readStringField({ record: body, keys: ['nodeId'] });
    const note = recordUtils.readStringField({ record: body, keys: ['note'] });
    if (nodeId.length === 0 || note.length === 0) {
      await reply.code(400).send({ ok: false, error: 'nodeId 与 note 均不能为空（必须登记检查原因）' });
      return;
    }

    const check = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'registerThinkingCheck',
      args: [
        {
          botId: recordUtils.readOptionalText({ record: body, key: 'botId', trim: true }),
          nodeId,
          sessionId: recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }),
          actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
          status: recordUtils.readOptionalText({ record: body, key: 'status', trim: true }),
          note,
          orderIndex: 读取可选数字({ record: body, key: 'orderIndex' }),
          usageKind: 读取使用类型(body.usageKind),
        },
      ],
      reason: 'HTTP 接口登记约束遵守、知识使用或工具引用记录',
    });
    await reply.code(200).send({ ok: true, check });
  });
}
