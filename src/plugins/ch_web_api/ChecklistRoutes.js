// @ts-check
/**
 * 积木 AI HTTP 渠道工作清单路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：注册全部 9 条极简 `/api/checklist/*` REST 路由，100% 对齐前端工作台与 Checklist_Worker.mjs；
 * 2. 边界收口：复用 RouteUtils.js 统一执行鉴权、checklist 插件在线守卫、错误构造与字符串入参读取；
 * 3. 核心导出：注册工作清单路由（由 src/plugins/ch_web_api/Index.js 在构造期路由装配阶段调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as routeUtils from './RouteUtils.js';

/**
 * 读取请求体中的可选字符串数组字段（如 tags，非数组时抛出 400）。
 * @param {{ readonly body: Record<string, unknown>, readonly key: string }} input 请求体与字段名。
 * @returns {string[] | undefined} 原始字符串数组或 undefined。
 */
function readOptionalStringArray(input) {
  const rawVal = input.body[input.key];                                       // 原始数组字段值
  if (rawVal === undefined || rawVal === null) return undefined;
  if (!Array.isArray(rawVal)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: `参数 ${input.key} 必须为字符串数组` });
  }
  /** 过滤后的字符串数组 @type {string[]} */
  const items = [];
  for (const entry of rawVal) {
    if (typeof entry !== 'string') {
      throw routeUtils.createRouteError({ statusCode: 400, message: `参数 ${input.key} 内每一项必须为字符串` });
    }
    items.push(entry);
  }
  return items;
}

/**
 * 读取请求体中的可选数字字段（如 sortOrder，非有限数字时抛出 400）。
 * @param {{
 *   readonly body: Record<string, unknown>,
 *   readonly keys: readonly string[],
 *   readonly label: string,
 * }} input 请求体、候选键名列表与字段标签。
 * @returns {number | undefined} 有限数字或 undefined。
 */
function readOptionalNumber(input) {
  for (const key of input.keys) {
    const rawVal = input.body[key];                                           // 候选数字字段原始值
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: `参数 ${input.label} 必须为有效数字` });
    }
    return rawVal;
  }
  return undefined;
}

/**
 * 解析新建任务请求体中可选携带的初始记录块数组。
 * @param {unknown} rawBlocks 请求体中的 blocks 原始字段值。
 * @returns {import('../../types/Types.ts').ChecklistSeedBlockInput[] | undefined} 初始记录块数组或 undefined。
 */
function readOptionalSeedBlocks(rawBlocks) {
  if (rawBlocks === undefined || rawBlocks === null) return undefined;
  if (!Array.isArray(rawBlocks)) {
    throw routeUtils.createRouteError({ statusCode: 400, message: '参数 blocks 必须为数组' });
  }
  /** 校验通过的初始记录块入参数组 @type {import('../../types/Types.ts').ChecklistSeedBlockInput[]} */
  const parsed = [];
  for (const rawItem of rawBlocks) {
    if (!recordUtils.isPlainObject(rawItem)) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '参数 blocks 内每一项必须为对象' });
    }
    const content = routeUtils.readOptionalBodyString({ body: rawItem, keys: ['content'], label: 'blocks[].content' });
    if (content === undefined || content.trim().length === 0) {
      throw routeUtils.createRouteError({ statusCode: 400, message: '记录块内容不能为空' });
    }
    parsed.push({
      type: routeUtils.readOptionalBodyString({ body: rawItem, keys: ['type'], label: 'blocks[].type' }),
      title: routeUtils.readOptionalBodyString({ body: rawItem, keys: ['title'], label: 'blocks[].title' }),
      author: routeUtils.readOptionalBodyString({ body: rawItem, keys: ['author'], label: 'blocks[].author' }),
      authorRole: routeUtils.readOptionalBodyString({
        body: rawItem,
        keys: ['authorRole', 'author_role'],
        label: 'blocks[].authorRole',
      }),
      content,
    });
  }
  return parsed;
}

/**
 * 注册全部 `/api/checklist/*` 极简 REST 路由（含 meta、items 与 blocks 全套增删改查）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerChecklistRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify HTTP 实例与强类型总线门面。
 * @returns {void} 无返回值。
 */
export function 注册工作清单路由(deps) {
  const app = deps.app;                                                       // Fastify HTTP 路由注册实例
  const bus = deps.bus;                                                       // 强类型总线显式门面实例
  const checklistGuardInput = { pluginName: 'checklist', unavailableError: 'checklist_unavailable' };
  const checklistErrCfg = {
    fallbackMessage: '工作清单内部处理失败，请稍后重试',
    extraBadRequestHints: ['不能将任务设为自身'],
  };

  //==========================================================
  //  1. 轻量元数据查询路由（GET /api/checklist/meta，供轮询静默）
  //==========================================================
  app.get('/api/checklist/meta', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const meta = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'getMeta',
        args: [],
        reason: '读取工作清单轻量总数与单调递增修订号',
      });
      await reply.code(200).send(meta);
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  2. 任务列表查询与单条详情路由（GET /items、GET /items/:id）
  //==========================================================
  app.get('/api/checklist/items', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const queryObj = recordUtils.toPlainObject(req.query);                  // 规范化查询参数对象
      const status = routeUtils.readScalarQueryString({ query: queryObj, key: 'status' });
      const tag = routeUtils.readScalarQueryString({ query: queryObj, key: 'tag' });
      const q = routeUtils.readScalarQueryString({ query: queryObj, key: 'q' });
      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'listItems',
        args: [{ status, tag, q }],
        reason: '按状态、标签与关键词查询工作清单任务列表',
      });
      await reply.code(200).send(result);
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.get('/api/checklist/items/:id', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const itemId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const item = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'getItem',
        args: [itemId],
        reason: '按编号读取单条完整工作清单任务详情',
      });
      if (item === undefined) {
        await reply.code(404).send({ ok: false, error: `任务不存在：${itemId}` });
        return;
      }
      await reply.code(200).send({ ok: true, item });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  3. 任务新建、局部更新与删除路由（POST / PATCH / DELETE）
  //==========================================================
  app.post('/api/checklist/items', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const body = recordUtils.toPlainObject(req.body);                       // 规范化新建任务请求体
      const title = routeUtils.readOptionalBodyString({ body, keys: ['title'], label: 'title' });
      if (title === undefined || title.trim().length === 0) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '任务标题不能为空' });
      }
      const content = routeUtils.readOptionalBodyString({ body, keys: ['content'], label: 'content' });
      const tags = readOptionalStringArray({ body, key: 'tags' });
      const done = routeUtils.readOptionalBoolean({ body, key: 'done' });
      const parentId = routeUtils.readOptionalBodyString({ body, keys: ['parentId', 'parent_id'], label: 'parentId' });
      const sortOrder = readOptionalNumber({ body, keys: ['sortOrder', 'sort_order'], label: 'sortOrder' });
      const blocks = readOptionalSeedBlocks(body.blocks);

      const item = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'createItem',
        args: [{ title, content, tags, done, parentId, sortOrder, blocks }],
        reason: 'HTTP 请求新建工作清单任务',
      });
      await reply.code(201).send({ ok: true, item });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.patch('/api/checklist/items/:id', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const body = recordUtils.toPlainObject(req.body);                       // 规范化局部更新请求体
      const id = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const title = routeUtils.readOptionalBodyString({ body, keys: ['title'], label: 'title' });
      const content = routeUtils.readOptionalBodyString({ body, keys: ['content'], label: 'content' });
      const tags = readOptionalStringArray({ body, key: 'tags' });
      const done = routeUtils.readOptionalBoolean({ body, key: 'done' });
      const parentId = routeUtils.readOptionalBodyString({
        body,
        keys: ['parentId', 'parent_id'],
        label: 'parentId',
        nullAsEmpty: true,
      });
      const sortOrder = readOptionalNumber({ body, keys: ['sortOrder', 'sort_order'], label: 'sortOrder' });

      const item = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'updateItem',
        args: [{ id, title, content, tags, done, parentId, sortOrder }],
        reason: 'HTTP 请求局部更新工作清单任务',
      });
      await reply.code(200).send({ ok: true, item });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.delete('/api/checklist/items/:id', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const id = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'deleteItem',
        args: [id],
        reason: 'HTTP 请求同事务删除工作清单任务并升子级',
      });
      await reply.code(200).send({ ok: true, deleted: result.deleted, id: result.id });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  //==========================================================
  //  4. 任务记录块追加、局部编辑与删除路由（/items/:id/blocks*）
  //==========================================================
  app.post('/api/checklist/items/:id/blocks', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const body = recordUtils.toPlainObject(req.body);                       // 规范化新增记录块请求体
      const itemId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const content = routeUtils.readOptionalBodyString({ body, keys: ['content'], label: 'content' });
      if (content === undefined || content.trim().length === 0) {
        throw routeUtils.createRouteError({ statusCode: 400, message: '记录块内容不能为空' });
      }
      const type = routeUtils.readOptionalBodyString({ body, keys: ['type'], label: 'type' });
      const title = routeUtils.readOptionalBodyString({ body, keys: ['title'], label: 'title' });
      const author = routeUtils.readOptionalBodyString({ body, keys: ['author'], label: 'author' });
      const authorRole = routeUtils.readOptionalBodyString({
        body,
        keys: ['authorRole', 'author_role'],
        label: 'authorRole',
      });

      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'addBlock',
        args: [{ itemId, type, title, author, authorRole, content }],
        reason: 'HTTP 请求向指定工作清单任务追加记录块',
      });
      await reply.code(201).send({ ok: true, item: result.item, block: result.block });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.patch('/api/checklist/items/:id/blocks/:blockId', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const body = recordUtils.toPlainObject(req.body);                       // 规范化编辑记录块请求体
      const itemId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const blockId = recordUtils.readStringField({ record: paramsObj, keys: ['blockId'] });
      const type = routeUtils.readOptionalBodyString({ body, keys: ['type'], label: 'type' });
      const title = routeUtils.readOptionalBodyString({ body, keys: ['title'], label: 'title' });
      const content = routeUtils.readOptionalBodyString({ body, keys: ['content'], label: 'content' });

      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'updateBlock',
        args: [{ itemId, blockId, type, title, content }],
        reason: 'HTTP 请求局部编辑任务记录块',
      });
      await reply.code(200).send({ ok: true, item: result.item, block: result.block });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });

  app.delete('/api/checklist/items/:id/blocks/:blockId', async (req, reply) => {
    try {
      const ready = await routeUtils.guardPluginRoute({ bus, req, reply, ...checklistGuardInput });
      if (!ready) return;

      const paramsObj = recordUtils.toPlainObject(req.params);                // 规范化路径参数对象
      const itemId = recordUtils.readStringField({ record: paramsObj, keys: ['id'] });
      const blockId = recordUtils.readStringField({ record: paramsObj, keys: ['blockId'] });
      const result = bus.CallFn({
        from: 'ch_web_api',
        plugin: 'checklist',
        fn: 'deleteBlock',
        args: [{ itemId, blockId }],
        reason: 'HTTP 请求删除任务记录块',
      });
      await reply.code(200).send({
        ok: true,
        deleted: result.deleted,
        blockId: result.blockId,
        item: result.item,
      });
    } catch (err) {
      const mapped = routeUtils.mapPluginRouteError({ err, ...checklistErrCfg });
      await reply.code(mapped.statusCode).send({ ok: false, error: mapped.errorText });
    }
  });
}
