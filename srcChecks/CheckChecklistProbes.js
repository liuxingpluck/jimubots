// @ts-check
/**
 * 积木 AI 工作清单（Checklist）后端插件与 HTTP 路由完整离线自检探针：
 * 1. 核心职责：覆盖 /api/health 动态门控、远端鉴权、meta 修订号递增、建任务（#标签归一化）、
 *    按状态/标签/关键词筛选、局部更新、记录块增改删以及删父任务子任务自动升父级；
 * 2. 运行方式：使用独立临时目录与 Fastify 无端口 inject 闭环验真，不依赖线上 :30086 服务；
 * 3. 核心导出：检查工作清单插件闭环（由 src/Check_App.ts 在运行时自检阶段调用）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 探针远端鉴权共享令牌。 */
const CHECKLIST_PROBE_TOKEN = 'chk-probe-secret-token-2026';

/** 探针最小 config.yaml（仅配置远端鉴权令牌）。 */
const CHECKLIST_PROBE_YAML = [
  'server:',
  `  token: ${CHECKLIST_PROBE_TOKEN}`,
].join('\n');

/**
 * 解析 Fastify inject 响应 JSON 文本为普通对象。
 * @param {string} rawBody 响应原始正文字符串。
 * @returns {Record<string, unknown>} 解析后的普通键值对象。
 */
function parseJsonBody(rawBody) {
  /** 解析出的未知 JSON 值 @type {unknown} */
  const parsed = JSON.parse(rawBody);
  return recordUtils.toPlainObject(parsed);
}

/**
 * 调用 GET /api/checklist/meta 并返回解析后的元数据数值对象。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 *   readonly label: string,
 * }} input Fastify 实例、错误收集数组与步骤标签。
 * @returns {Promise<{ readonly count: number, readonly revision: number, readonly updatedAt: number }>} 元数据快照。
 */
async function readChecklistMeta(input) {
  const res = await input.fastify.inject({ method: 'GET', url: '/api/checklist/meta' });
  const body = parseJsonBody(res.body);
  if (res.statusCode !== 200 || body.ok !== true) {
    input.errors.push(`[清单 meta 失败] ${input.label} status=${String(res.statusCode)} body=${res.body}`);
  }
  return {
    count: Number(body.count),
    revision: Number(body.revision),
    updatedAt: Number(body.updatedAt),
  };
}

/**
 * 断言工作清单修订号严格大于前序值。
 * @param {{
 *   readonly prevRev: number,
 *   readonly nextRev: number,
 *   readonly label: string,
 *   readonly errors: string[],
 * }} input 前序修订号、最新修订号、步骤说明与错误数组。
 * @returns {void} 无返回值。
 */
function assertRevisionIncreased(input) {
  if (!Number.isFinite(input.nextRev) || input.nextRev <= input.prevRev) {
    input.errors.push(
      `[修订号未递增] ${input.label} prev=${String(input.prevRev)} next=${String(input.nextRev)}`,
    );
  }
}

/**
 * 验证 /api/health 动态门控、远端 401/Bearer 鉴权边界及 meta 轮询静默。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly busLogPath: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、总日志路径与错误数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function checkHealthAndAuthGate(input) {
  const healthRes = await input.fastify.inject({ method: 'GET', url: '/api/health' });
  const healthBody = parseJsonBody(healthRes.body);
  const navs = healthBody.enabledNavs;                                        // 前端动态启用的主导航列表
  const caps = recordUtils.toPlainObject(healthBody.capabilities);            // 前端能力布尔开关矩阵
  if (healthRes.statusCode !== 200 || !Array.isArray(navs) || !navs.includes('checklist')) {
    input.errors.push(`[清单导航门控失败] enabledNavs 未包含 checklist：${JSON.stringify(navs)}`);
  }
  if (caps.checklist !== true) {
    input.errors.push(`[清单能力门控失败] capabilities.checklist 预期 true，实际：${String(caps.checklist)}`);
  }

  const remoteReject = await input.fastify.inject({
    method: 'GET',
    url: '/api/checklist/meta',
    remoteAddress: '10.20.30.40',
  });
  if (remoteReject.statusCode !== 401) {
    input.errors.push(`[清单鉴权漏洞] 远端无令牌预期 401，实际=${String(remoteReject.statusCode)}`);
  }

  const remotePass = await input.fastify.inject({
    method: 'GET',
    url: '/api/checklist/meta',
    remoteAddress: '10.20.30.40',
    headers: { authorization: `Bearer ${CHECKLIST_PROBE_TOKEN}` },
  });
  if (remotePass.statusCode !== 200) {
    input.errors.push(`[清单鉴权失败] 远端持有效令牌预期 200，实际=${String(remotePass.statusCode)}`);
  }

  if (input.busLogPath.length > 0 && fs.existsSync(input.busLogPath)) {
    const masterLog = fs.readFileSync(input.busLogPath, 'utf8');              // 当日总日志正文
    if (masterLog.includes('/api/checklist/meta')) {
      input.errors.push('[清单轮询静默失效] GET /api/checklist/meta 不应刷屏写入主日志');
    }
  }
}

/**
 * 验证任务全生命周期（建父子孙任务、#标签归一化、筛选、更新、记录块增改删、删父升子级）。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly errors: string[],
 * }} input 应用控制句柄、Fastify 实例与错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function checkChecklistCrudAndHierarchy(input) {
  const fastify = input.fastify;                                              // 无端口 Fastify 测试实例
  const errors = input.errors;                                                // 探针错误收集数组

  //==========================================================
  //  1. 校验初始空表 meta 与新建根任务（含 # 标签归一化）
  //==========================================================
  const meta0 = await readChecklistMeta({ fastify, errors, label: '初始状态' });
  if (meta0.count !== 0 || meta0.updatedAt !== 0 || meta0.revision <= 0) {
    errors.push(`[清单初始 meta 异常] ${JSON.stringify(meta0)}`);
  }

  const createRootRes = await fastify.inject({
    method: 'POST',
    url: '/api/checklist/items',
    payload: {
      title: '  搭建工作清单后端插件  ',
      content: '支持极简 SQLite 与 REST 接口',
      tags: ['#status.ready', '##ai.claude', 'STATUS.READY', '   ', '#P0'],
      sortOrder: 10,
    },
  });
  const createRootBody = parseJsonBody(createRootRes.body);
  const rootItem = recordUtils.toPlainObject(createRootBody.item);            // 新建成功的顶层根任务对象
  const rootId = recordUtils.readStringField({ record: rootItem, keys: ['id'] });
  const rootTags = rootItem.tags;                                             // 归一化后的标签数组
  if (createRootRes.statusCode !== 201 || !/^\d{20}$/u.test(rootId)) {
    errors.push(`[新建任务失败] status=${String(createRootRes.statusCode)} body=${createRootRes.body}`);
  }
  const tagsNormalizedOk = Array.isArray(rootTags)
    && rootTags.length === 3
    && rootTags[0] === 'status.ready'
    && rootTags[1] === 'ai.claude'
    && rootTags[2] === 'P0';
  if (!tagsNormalizedOk) {
    errors.push(`[标签归一化失败] 预期 ['status.ready','ai.claude','P0']，实际：${JSON.stringify(rootTags)}`);
  }
  const meta1 = await readChecklistMeta({ fastify, errors, label: '新建根任务后' });
  assertRevisionIncreased({ prevRev: meta0.revision, nextRev: meta1.revision, label: '新建根任务', errors });

  //==========================================================
  //  2. 新建中间子任务与孙任务，并测试 status / tag / q 筛选
  //==========================================================
  const createMidRes = await fastify.inject({
    method: 'POST',
    url: '/api/checklist/items',
    payload: {
      parentId: rootId,
      title: '编写核心业务操作',
      content: '包含同事务删父升子级',
      tags: ['#backend', '#P0'],
    },
  });
  const midItem = recordUtils.toPlainObject(parseJsonBody(createMidRes.body).item);
  const midId = recordUtils.readStringField({ record: midItem, keys: ['id'] });
  if (createMidRes.statusCode !== 201 || midItem.parentId !== rootId) {
    errors.push(`[新建子任务失败] status=${String(createMidRes.statusCode)} body=${createMidRes.body}`);
  }

  const createLeafRes = await fastify.inject({
    method: 'POST',
    url: '/api/checklist/items',
    payload: {
      parentId: midId,
      title: '补充离线探针',
      content: '覆盖全部筛选与记录块用例',
      tags: ['#qa'],
      done: true,
    },
  });
  const leafItem = recordUtils.toPlainObject(parseJsonBody(createLeafRes.body).item);
  const leafId = recordUtils.readStringField({ record: leafItem, keys: ['id'] });
  if (createLeafRes.statusCode !== 201 || leafItem.parentId !== midId || leafItem.done !== true) {
    errors.push(`[新建孙任务失败] status=${String(createLeafRes.statusCode)} body=${createLeafRes.body}`);
  }

  const todoListRes = await fastify.inject({
    method: 'GET',
    url: '/api/checklist/items?status=todo',
  });
  const todoListBody = parseJsonBody(todoListRes.body);
  const doneListRes = await fastify.inject({
    method: 'GET',
    url: '/api/checklist/items?status=done',
  });
  const doneListBody = parseJsonBody(doneListRes.body);
  const tagListRes = await fastify.inject({
    method: 'GET',
    url: '/api/checklist/items?tag=%23p0',
  });
  const tagListBody = parseJsonBody(tagListRes.body);
  const queryListRes = await fastify.inject({
    method: 'GET',
    url: `/api/checklist/items?q=${encodeURIComponent('升子级')}`,
  });
  const queryListBody = parseJsonBody(queryListRes.body);
  if (todoListBody.count !== 2 || doneListBody.count !== 1) {
    errors.push(
      `[状态筛选失败] todo=${String(todoListBody.count)} done=${String(doneListBody.count)}`,
    );
  }
  if (tagListBody.count !== 2 || queryListBody.count !== 1) {
    errors.push(
      `[标签或关键词筛选失败] tagCount=${String(tagListBody.count)} qCount=${String(queryListBody.count)}`,
    );
  }

  //==========================================================
  //  3. 局部更新任务标题、标签与完成状态，并核验 404 边界
  //==========================================================
  const metaBeforePatch = await readChecklistMeta({ fastify, errors, label: '更新任务前' });
  const patchItemRes = await fastify.inject({
    method: 'PATCH',
    url: `/api/checklist/items/${rootId}`,
    payload: {
      title: '搭建工作清单后端插件（已定稿）',
      tags: ['#status.done', '#P1'],
      done: true,
    },
  });
  const patchedItem = recordUtils.toPlainObject(parseJsonBody(patchItemRes.body).item);
  const patchedTags = patchedItem.tags;                                       // 更新后的标签列表
  if (
    patchItemRes.statusCode !== 200
    || patchedItem.done !== true
    || patchedItem.title !== '搭建工作清单后端插件（已定稿）'
    || !Array.isArray(patchedTags)
    || patchedTags[0] !== 'status.done'
  ) {
    errors.push(`[更新任务失败] status=${String(patchItemRes.statusCode)} body=${patchItemRes.body}`);
  }
  const metaAfterPatch = await readChecklistMeta({ fastify, errors, label: '更新任务后' });
  assertRevisionIncreased({
    prevRev: metaBeforePatch.revision,
    nextRev: metaAfterPatch.revision,
    label: '更新任务',
    errors,
  });

  const missingItemRes = await fastify.inject({ method: 'GET', url: '/api/checklist/items/not-exist-id' });
  if (missingItemRes.statusCode !== 404) {
    errors.push(`[缺失任务状态码异常] 预期 404，实际=${String(missingItemRes.statusCode)}`);
  }

  // 回归断言：显式传 parentId: null 必须能将子任务升回根级（parentId=''），再挂回原父级不影响后续测试。
  const promoteNullRes = await fastify.inject({
    method: 'PATCH',
    url: `/api/checklist/items/${midId}`,
    payload: { parentId: null },
  });
  const promotedMid = recordUtils.toPlainObject(parseJsonBody(promoteNullRes.body).item);
  if (promoteNullRes.statusCode !== 200 || promotedMid.parentId !== '') {
    errors.push(`[parentId:null 升根级失败] status=${String(promoteNullRes.statusCode)} body=${promoteNullRes.body}`);
  }
  const reattachRes = await fastify.inject({
    method: 'PATCH',
    url: `/api/checklist/items/${midId}`,
    payload: { parentId: rootId },
  });
  const reattachedMid = recordUtils.toPlainObject(parseJsonBody(reattachRes.body).item);
  if (reattachRes.statusCode !== 200 || reattachedMid.parentId !== rootId) {
    errors.push(`[恢复父子关系失败] status=${String(reattachRes.statusCode)} body=${reattachRes.body}`);
  }

  //==========================================================
  //  4. 追加、编辑与删除记录块，并验证主任务块列表与修订号联动
  //==========================================================
  const addBlockRes = await fastify.inject({
    method: 'POST',
    url: `/api/checklist/items/${midId}/blocks`,
    payload: {
      type: 'markdown',
      title: '首轮进展',
      author: 'xiaohe-worker',
      authorRole: 'ai',
      content: '已完成表结构与核心增删改查。',
    },
  });
  const addBlockBody = parseJsonBody(addBlockRes.body);
  const addedBlock = recordUtils.toPlainObject(addBlockBody.block);           // 新增成功的记录块对象
  const blockId = recordUtils.readStringField({ record: addedBlock, keys: ['id'] });
  if (
    addBlockRes.statusCode !== 201
    || !/^blk_[0-9a-f]{10}$/u.test(blockId)
    || addedBlock.author !== 'xiaohe-worker'
    || addedBlock.authorRole !== 'ai'
  ) {
    errors.push(`[追加记录块失败] status=${String(addBlockRes.statusCode)} body=${addBlockRes.body}`);
  }
  const metaAfterAddBlock = await readChecklistMeta({ fastify, errors, label: '追加记录块后' });
  assertRevisionIncreased({
    prevRev: metaAfterPatch.revision,
    nextRev: metaAfterAddBlock.revision,
    label: '追加记录块',
    errors,
  });

  const patchBlockRes = await fastify.inject({
    method: 'PATCH',
    url: `/api/checklist/items/${midId}/blocks/${blockId}`,
    payload: {
      title: '首轮进展（修订）',
      content: '已完成表结构、核心逻辑与块编辑验证。',
    },
  });
  const patchedBlock = recordUtils.toPlainObject(parseJsonBody(patchBlockRes.body).block);
  if (patchBlockRes.statusCode !== 200 || patchedBlock.title !== '首轮进展（修订）') {
    errors.push(`[编辑记录块失败] status=${String(patchBlockRes.statusCode)} body=${patchBlockRes.body}`);
  }
  const metaAfterPatchBlock = await readChecklistMeta({ fastify, errors, label: '编辑记录块后' });
  assertRevisionIncreased({
    prevRev: metaAfterAddBlock.revision,
    nextRev: metaAfterPatchBlock.revision,
    label: '编辑记录块',
    errors,
  });

  // 追加第二块保留在 midId 上，用于验证删父任务时连同其剩余记录块一并清理。
  await fastify.inject({
    method: 'POST',
    url: `/api/checklist/items/${midId}/blocks`,
    payload: { author: 'boss', content: '待随父任务一并清理的记录块' },
  });
  const delBlockRes = await fastify.inject({
    method: 'DELETE',
    url: `/api/checklist/items/${midId}/blocks/${blockId}`,
  });
  const delBlockBody = parseJsonBody(delBlockRes.body);
  const midAfterDelBlock = recordUtils.toPlainObject(delBlockBody.item);      // 删首块后的中间任务对象
  const remainBlocks = midAfterDelBlock.blocks;                               // 剩余记录块数组
  const delBlockOk = delBlockRes.statusCode === 200
    && delBlockBody.deleted === true
    && Array.isArray(remainBlocks)
    && remainBlocks.length === 1;
  if (!delBlockOk) {
    errors.push(`[删除记录块失败] status=${String(delBlockRes.statusCode)} body=${delBlockRes.body}`);
  }

  //==========================================================
  //  5. 删除中间父任务与根任务：验证子任务自动升父级且块被清理
  //==========================================================
  const metaBeforeDelete = await readChecklistMeta({ fastify, errors, label: '删除父任务前' });
  const delMidRes = await fastify.inject({ method: 'DELETE', url: `/api/checklist/items/${midId}` });
  const delMidBody = parseJsonBody(delMidRes.body);
  if (delMidRes.statusCode !== 200 || delMidBody.deleted !== true || delMidBody.id !== midId) {
    errors.push(`[删除中间父任务失败] status=${String(delMidRes.statusCode)} body=${delMidRes.body}`);
  }
  const metaAfterDelete = await readChecklistMeta({ fastify, errors, label: '删除父任务后' });
  assertRevisionIncreased({
    prevRev: metaBeforeDelete.revision,
    nextRev: metaAfterDelete.revision,
    label: '删除父任务',
    errors,
  });

  // 确认被删父任务原本残留的记录块已在同事务中被物理清理干净。
  const orphanBlockRows = input.app.bus.CallFn({
    from: 'check',
    plugin: 'store',
    fn: 'queryAll',
    args: [{ sql: 'SELECT id FROM checklist_blocks WHERE item_id = ?', params: [midId] }],
    reason: '自检核验删除父任务后关联记录块已同步清除',
  });
  if (orphanBlockRows.length !== 0) {
    errors.push(`[孤儿记录块残留] 删除父任务 ${midId} 后仍残留 ${String(orphanBlockRows.length)} 条块`);
  }

  // 孙任务原本 parentId=midId，删掉 midId 后应自动提升至 rootId。
  const leafAfterMidDelRes = await fastify.inject({ method: 'GET', url: `/api/checklist/items/${leafId}` });
  const leafAfterMidDel = recordUtils.toPlainObject(parseJsonBody(leafAfterMidDelRes.body).item);
  if (leafAfterMidDelRes.statusCode !== 200 || leafAfterMidDel.parentId !== rootId) {
    errors.push(`[子任务升父级失败] 删中间父级后预期 parentId=${rootId}，实际：${leafAfterMidDelRes.body}`);
  }

  // 再删掉顶层 rootId 后，孙任务应自动提升为根任务（parentId=''）。
  await fastify.inject({ method: 'DELETE', url: `/api/checklist/items/${rootId}` });
  const leafAfterRootDelRes = await fastify.inject({ method: 'GET', url: `/api/checklist/items/${leafId}` });
  const leafAfterRootDel = recordUtils.toPlainObject(parseJsonBody(leafAfterRootDelRes.body).item);
  if (leafAfterRootDelRes.statusCode !== 200 || leafAfterRootDel.parentId !== '') {
    errors.push(`[根子任务升顶层失败] 删根任务后预期 parentId=''，实际：${leafAfterRootDelRes.body}`);
  }
}

/**
 * 验证工作清单注册的 4 个极简 AI 工具（checklist_create / list / update / add_block）在 front 与 work 会话均可执行。
 * @param {{ readonly app: import('../src/Bus.ts').JimuApp, readonly errors: string[] }} input 应用句柄与错误收集数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function checkChecklistAiTools(input) {
  const { app, errors } = input;
  const frontSess = app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'create',
    args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'demo-bot', botName: '自检助手' } }],
    reason: '自检：创建 front 会话验证清单 AI 工具调用',
  });
  const workSess = app.bus.CallFn({
    from: 'check',
    plugin: 'sessions',
    fn: 'create',
    args: [{ kind: 'work', model: 'demo/m1', meta: { botId: 'worker-bot', botName: '后台执行器' } }],
    reason: '自检：创建 work 会话验证清单 AI 工具调用',
  });
  frontSess.row.state = 'running';
  workSess.row.state = 'running';
  const signal = new AbortController().signal;                                 // 工具执行透传中止信号

  try {

    //==========================================================
    //  1. front 会话执行 checklist_create，随后 work 会话执行 checklist_list 与 checklist_update
    //==========================================================
    const createOutcome = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: {
            id: 'chk_t1',
            name: 'checklist_create',
            arguments: { title: 'AI 自动创建的清单任务', content: '验证 4 个极简清单工具', tags: ['#ai-probe'] },
          },
          session: frontSess,
          signal,
        },
      ],
      reason: '自检：验证 front 会话可执行 checklist_create',
    });
    if (createOutcome.isError) {
      errors.push(`[checklist_create 失败] text=${createOutcome.text}`);
      return;
    }
    const createdJson = parseJsonBody(createOutcome.text);
    const createdItem = recordUtils.toPlainObject(createdJson.item);           // 工具新建的清单任务对象
    const createdId = recordUtils.readStringField({ record: createdItem, keys: ['id'] });
    if (!/^\d{20}$/u.test(createdId)) {
      errors.push(`[checklist_create 编号异常] text=${createOutcome.text}`);
      return;
    }

    const listOutcome = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: { id: 'chk_t2', name: 'checklist_list', arguments: { tag: '#ai-probe' } },
          session: workSess,
          signal,
        },
      ],
      reason: '自检：验证 work 会话可执行 checklist_list 按标签检索',
    });
    if (listOutcome.isError || parseJsonBody(listOutcome.text).count !== 1) {
      errors.push(`[checklist_list 失败] isError=${String(listOutcome.isError)} text=${listOutcome.text}`);
    }

    const updateOutcome = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: {
            id: 'chk_t3',
            name: 'checklist_update',
            arguments: { id: createdId, title: 'AI 自动创建的清单任务（已完成）', done: true },
          },
          session: workSess,
          signal,
        },
      ],
      reason: '自检：验证 work 会话可执行 checklist_update 更新完成态',
    });
    if (updateOutcome.isError) {
      errors.push(`[checklist_update 失败] text=${updateOutcome.text}`);
    }
    if (!updateOutcome.isError) {
      const updatedItem = recordUtils.toPlainObject(parseJsonBody(updateOutcome.text).item);
      if (updatedItem.done !== true) {
        errors.push(`[checklist_update 状态未更新] text=${updateOutcome.text}`);
      }
    }

    //==========================================================
    //  2. front 会话执行 checklist_add_block，核验自动署名与默认 ai 角色
    //==========================================================
    const blockOutcome = await app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'execute',
      args: [
        {
          call: {
            id: 'chk_t4',
            name: 'checklist_add_block',
            arguments: { itemId: createdId, title: '执行小结', content: '已完成全部 4 个清单 AI 工具冒烟验证' },
          },
          session: frontSess,
          signal,
        },
      ],
      reason: '自检：验证 front 会话可执行 checklist_add_block 并自动署名当前机器人',
    });
    if (blockOutcome.isError) {
      errors.push(`[checklist_add_block 失败] text=${blockOutcome.text}`);
    }
    if (!blockOutcome.isError) {
      const addedBlock = recordUtils.toPlainObject(parseJsonBody(blockOutcome.text).block);
      if (addedBlock.author !== '自检助手' || addedBlock.authorRole !== 'ai') {
        errors.push(`[checklist_add_block 署名异常] text=${blockOutcome.text}`);
      }
    }
  } finally {
    frontSess.row.state = 'done';
    workSess.row.state = 'done';
  }
}

/**
 * 执行工作清单后端插件全量离线闭环自检探针（覆盖动态门控、鉴权、meta、CRUD、记录块、删父升子级与 4 个 AI 工具）。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 在运行门禁自检时调用。
 * 建议英文：runChecklistPluginProbes
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与从 Cordis 上下文提取 Fastify 实例的回调。
 * @returns {Promise<void>} 全部探针断言完成承诺。
 */
export async function 检查工作清单插件闭环(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-check-checklist-'));
  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: CHECKLIST_PROBE_YAML,
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);                                // 无端口测试 Fastify 实例
    await checkHealthAndAuthGate({
      fastify,
      busLogPath: app.bus.logFilePath,
      errors: input.errors,
    });
    await checkChecklistCrudAndHierarchy({ app, fastify, errors: input.errors });
    await checkChecklistAiTools({ app, errors: input.errors });
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
