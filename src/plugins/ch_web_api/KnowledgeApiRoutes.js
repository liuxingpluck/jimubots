// @ts-check
/**
 * 积木 AI 层次化知识库与 Obsidian Vault 开放 REST 接口（归属 ch_web_api 插件目录）：
 * 1. GET /api/kb/docs：跨机器人或多条件检索知识文档及分类/标签汇总；
 * 2. GET /api/kb/docs/:id：读取单条知识文档详情及直属子文档；
 * 3. POST /api/kb/docs：新建或更新知识文档并实时镜像到 `<dataDir>/knowledge/`；
 * 4. POST /api/kb/import：批量幂等导入树形知识（自动脱敏凭据 + 按 `(botId, parentId, title)` 去重）；
 * 5. POST /api/kb/sync-disk：触发全量或单机器人原生 Markdown 仓库同步；
 * 6. DELETE /api/kb/docs/:id：级联删除知识文档、子树与对应磁盘 `.md` 文件。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';

/** 允许的思考与知识节点语义类别映射表。 @type {ReadonlyMap<string, import('../../types/Types.ts').ThinkingNodeType>} */
const NODE_TYPE_MAP = new Map([
  ['topic', 'topic'],
  ['constraint', 'constraint'],
  ['execution', 'execution'],
  ['knowledge', 'knowledge'],
  ['tool', 'tool'],
]);

/**
 * 解析可选节点语义类别字符串。
 * @param {unknown} raw 原始 nodeType 参数值。
 * @returns {import('../../types/Types.ts').ThinkingNodeType | undefined} 合法节点类别或 undefined。
 */
function parseOptionalNodeType(raw) {
  if (typeof raw !== 'string') return undefined;

  return NODE_TYPE_MAP.get(raw.trim().toLowerCase());
}

/**
 * 读取对象中可选字符串数组字段（非数组返回 undefined）。
 * @param {{ readonly record: Record<string, unknown>, readonly key: string }} input 对象与键名。
 * @returns {readonly string[] | undefined} 字符串数组或 undefined。
 */
function readOptionalStringArray(input) {
  const raw = input.record[input.key];
  if (!Array.isArray(raw)) return undefined;

  return raw.filter((item) => typeof item === 'string');
}

/**
 * 读取对象中可选有限数字字段。
 * @param {{ readonly record: Record<string, unknown>, readonly key: string }} input 对象与键名。
 * @returns {number | undefined} 有限数字或 undefined。
 */
function readOptionalFiniteNumber(input) {
  const raw = input.record[input.key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;

  return undefined;
}

/**
 * 注册 6 条知识库 REST API（全部受 httpAuth.assertSessionRequestAuthorized 统一鉴权保护）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 调用。
 * @param {{ readonly app: import('fastify').FastifyInstance, readonly bus: import('../../Bus.ts').Bus }} deps 依赖。
 */
export function 注册知识库路由(deps) {
  const { app, bus } = deps;

  app.get('/api/kb/docs', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const query = recordUtils.toPlainObject(req.query);
    /** @type {string | undefined} */
    let parentIdFilter;
    if (Object.prototype.hasOwnProperty.call(query, 'parentId') && typeof query.parentId === 'string') {
      parentIdFilter = query.parentId.trim();
    }

    const result = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'listKnowledgeDocs',
      args: [{
        botId: recordUtils.readOptionalText({ record: query, key: 'botId', trim: true }),
        parentId: parentIdFilter,
        category: recordUtils.readOptionalText({ record: query, key: 'category', trim: true }),
        tag: recordUtils.readOptionalText({ record: query, key: 'tag', trim: true }),
        q: recordUtils.readOptionalText({ record: query, key: 'q', trim: true }),
      }],
      reason: 'HTTP 接口多条件检索层次化知识库文档列表',
    });
    await reply.code(200).send({ ok: true, ...result });
  });

  app.get('/api/kb/docs/:id', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const id = recordUtils.readStringField({ record: params, keys: ['id'] });
    if (id.length === 0) {
      await reply.code(400).send({ ok: false, error: 'id 不能为空' });
      return;
    }

    const found = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'getKnowledgeDoc',
      args: [{ id }],
      reason: 'HTTP 接口读取单条知识库文档及下级子文档',
    });
    if (found === undefined) {
      await reply.code(404).send({ ok: false, error: 'kb_doc_not_found' });
      return;
    }
    await reply.code(200).send({ ok: true, item: found.item, children: found.children });
  });

  app.post('/api/kb/docs', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    let botId = recordUtils.readStringField({ record: body, keys: ['botId'] });
    if (botId.length === 0) botId = 'xiaohe';
    const docId = recordUtils.readOptionalText({ record: body, key: 'id', trim: true });
    const title = recordUtils.readStringField({ record: body, keys: ['title'] });
    if (docId === undefined && title.length === 0) {
      await reply.code(400).send({ ok: false, error: '新建知识文档时 title 不能为空' });
      return;
    }

    /** @type {boolean | undefined} */
    let mandatory;
    if (typeof body.mandatory === 'boolean') mandatory = body.mandatory;

    const item = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'upsertKnowledgeDoc',
      args: [{
        id: docId,
        botId,
        parentId: recordUtils.readOptionalText({ record: body, key: 'parentId', allowEmpty: true, trim: true }),
        nodeType: parseOptionalNodeType(body.nodeType),
        category: recordUtils.readOptionalText({ record: body, key: 'category', allowEmpty: true, trim: true }),
        title,
        content: recordUtils.readOptionalText({ record: body, key: 'content', allowEmpty: true, trim: false }),
        summary: recordUtils.readOptionalText({ record: body, key: 'summary', allowEmpty: true, trim: false }),
        mandatory,
        sortOrder: readOptionalFiniteNumber({ record: body, key: 'sortOrder' }),
        tags: readOptionalStringArray({ record: body, key: 'tags' }),
        links: readOptionalStringArray({ record: body, key: 'links' }),
        sourceUrl: recordUtils.readOptionalText({ record: body, key: 'sourceUrl', allowEmpty: true, trim: true }),
        actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
        sessionId: recordUtils.readOptionalText({ record: body, key: 'sessionId', trim: true }),
      }],
      reason: 'HTTP 接口写入知识库文档并镜像同步 Obsidian Markdown 仓库',
    });
    await reply.code(200).send({ ok: true, item });
  });

  app.post('/api/kb/import', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (!recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    if (!Array.isArray(body.items)) {
      await reply.code(400).send({ ok: false, error: '参数 items 必须为数组' });
      return;
    }

    const outcome = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'batchImportKnowledge',
      args: [{
        botId: recordUtils.readOptionalText({ record: body, key: 'botId', trim: true }),
        actor: recordUtils.readOptionalText({ record: body, key: 'actor', trim: true }),
        items: /** @type {import('../../types/Types.ts').KnowledgeBatchImportItem[]} */ (body.items),
      }],
      reason: 'HTTP 接口批量幂等导入树形知识库并同步磁盘 Vault',
    });
    await reply.code(200).send(outcome);
  });

  app.post('/api/kb/sync-disk', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const body = recordUtils.toPlainObject(req.body);
    const query = recordUtils.toPlainObject(req.query);
    let botId = recordUtils.readOptionalText({ record: body, key: 'botId', trim: true });
    if (botId === undefined) {
      botId = recordUtils.readOptionalText({ record: query, key: 'botId', trim: true });
    }

    const syncRes = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'syncKnowledgeDiskVault',
      args: [{ botId }],
      reason: 'HTTP 接口手动触发原生 Obsidian 文件夹全量磁盘同步',
    });
    await reply.code(200).send(syncRes);
  });

  app.delete('/api/kb/docs/:id', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    const params = recordUtils.toPlainObject(req.params);
    const id = recordUtils.readStringField({ record: params, keys: ['id'] });
    if (id.length === 0) {
      await reply.code(400).send({ ok: false, error: 'id 不能为空' });
      return;
    }

    const outcome = bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'deleteThinkingNode',
      args: [{ nodeId: id }],
      reason: 'HTTP 接口级联删除知识库文档、子树与对应磁盘 Markdown 文件',
    });
    if (outcome.deletedIds.length === 0) {
      await reply.code(404).send({ ok: false, error: 'kb_doc_not_found' });
      return;
    }
    await reply.code(200).send({ ok: true, deletedIds: outcome.deletedIds });
  });
}
