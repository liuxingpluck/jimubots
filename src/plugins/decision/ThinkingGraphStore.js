// @ts-check
/**
 * 积木 AI 思考图（Thinking Graph）SQLite 持久化存储模块（归属 decision 插件目录）：
 * 1. 管理 thinking_nodes（主题 / 约束 / 执行 / 知识卡片 / 工具节点）与 thinking_checks（约束与知识工具引用台账）；
 * 2. 借助 ThinkingGraphExtHelper 读写 ext_json 扩展字段，实现 Obsidian 双向双链同步与 30 版演进副本历史；
 * 3. 核心导出：初始化思考图表 / 查询思考图 / 保存思考节点 / 删除思考节点 / 登记约束执行。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as extHelper from './ThinkingGraphExtHelper.js';

/** 允许的思考图节点语义类别映射表。 @type {ReadonlyMap<string, import('../../types/Types.ts').ThinkingNodeType>} */
const NODE_TYPE_MAP = new Map([
  ['topic', 'topic'], ['constraint', 'constraint'], ['execution', 'execution'],
  ['knowledge', 'knowledge'], ['tool', 'tool'],
]);

/** 允许的约束与知识引用登记状态白名单。 */
const ALLOWED_CHECK_STATUSES = new Set(['followed', 'waived', 'pending', 'used', 'traversed']);

/**
 * 规整节点类别字符串（未知值回退 topic）。
 * 建议英文：normalizeNodeType
 * @param {unknown} raw 原始节点类别值。
 * @returns {import('../../types/Types.ts').ThinkingNodeType} 规整后的合法类别。
 */
function 规整节点类别(raw) {
  if (typeof raw !== 'string') return 'topic';

  const matched = NODE_TYPE_MAP.get(raw.trim().toLowerCase());
  if (matched !== undefined) return matched;

  return 'topic';
}

/**
 * 将数据库 thinking_nodes 行转换为对外结构化对象。
 * 建议英文：rowToThinkingNode
 * @param {Record<string, unknown>} row SQLite 原始行记录。
 * @returns {import('../../types/Types.ts').ThinkingNodeRecord} 标准思考节点记录。
 */
export function 转换节点行(row) {
  const id = recordUtils.readStringField({ record: row, keys: ['id'] });
  const nodeType = 规整节点类别(row.node_type);
  const ext = extHelper.解析节点扩展({ rawExtJson: row.ext_json, selfId: id, nodeType });
  return {
    id,
    botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
    parentId: recordUtils.readStringField({ record: row, keys: ['parent_id'] }),
    nodeType,
    category: ext.category,
    title: recordUtils.readStringField({ record: row, keys: ['title'] }),
    summary: recordUtils.readStringField({ record: row, keys: ['summary'] }),
    mandatory: Number(row.mandatory) === 1,
    sortOrder: extHelper.读取安全整数({ raw: row.sort_order }),
    sessionIds: extHelper.规整去重文本列表({ raw: row.session_ids }),
    tags: ext.tags,
    links: ext.links,
    toolName: ext.toolName,
    sourceUrl: ext.sourceUrl,
    revisions: ext.revisions,
    createdAt: extHelper.读取安全整数({ raw: row.created_at }),
    updatedAt: extHelper.读取安全整数({ raw: row.updated_at }),
  };
}

/**
 * 将数据库 thinking_checks 行转换为对外检查登记对象。
 * 建议英文：rowToThinkingCheck
 * @param {Record<string, unknown>} row SQLite 原始行记录。
 * @returns {import('../../types/Types.ts').ThinkingCheckRecord} 标准约束或引用登记记录。
 */
function 转换检查行(row) {
  const ext = extHelper.解析检查扩展({ rawExtJson: row.ext_json });
  return {
    id: recordUtils.readStringField({ record: row, keys: ['id'] }),
    botId: recordUtils.readStringField({ record: row, keys: ['bot_id'] }),
    nodeId: recordUtils.readStringField({ record: row, keys: ['node_id'] }),
    sessionId: recordUtils.readStringField({ record: row, keys: ['session_id'] }),
    actor: recordUtils.readStringField({ record: row, keys: ['actor'] }),
    status: recordUtils.readStringField({ record: row, keys: ['status'] }),
    note: recordUtils.readStringField({ record: row, keys: ['note'] }),
    orderIndex: ext.orderIndex,
    usageKind: ext.usageKind,
    createdAt: extHelper.读取安全整数({ raw: row.created_at }),
    updatedAt: extHelper.读取安全整数({ raw: row.updated_at }),
  };
}

/**
 * 按节点级联子树收集全部待删除思考节点 ID 列表。
 * 建议英文：collectSubtreeDeleteIds
 * @param {{ readonly allRows: readonly Record<string, unknown>[], readonly rootId: string }} input 同机器人行与根节点 ID。
 * @returns {string[]} 含根节点在内的待删除 ID 列表。
 */
function 收集待删子树编号(input) {
  /** @type {Map<string, string[]>} */
  const childrenMap = new Map();
  for (const row of input.allRows) {
    const id = recordUtils.readStringField({ record: row, keys: ['id'] });
    const pid = recordUtils.readStringField({ record: row, keys: ['parent_id'] });
    if (id.length === 0 || pid.length === 0) {
      continue;
    }
    let list = childrenMap.get(pid);
    if (list === undefined) {
      list = [];
      childrenMap.set(pid, list);
    }
    list.push(id);
  }
  /** @type {string[]} */
  const toDelete = [];
  const visited = new Set([input.rootId]);
  const queue = [input.rootId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) {
      continue;
    }
    toDelete.push(cur);
    const kids = childrenMap.get(cur);
    if (kids === undefined) {
      continue;
    }
    for (const kid of kids) {
      if (!visited.has(kid)) {
        visited.add(kid);
        queue.push(kid);
      }
    }
  }
  return toDelete;
}

/**
 * 合并新建或既有节点的字段基础值与输入覆盖项（不含双链与演进计算）。
 * 建议英文：mergeNodeBaseFields
 * @param {{
 *   readonly data: import('../../types/Types.ts').UpsertThinkingNodeInput,
 *   readonly existing?: import('../../types/Types.ts').ThinkingNodeRecord,
 *   readonly nodeId: string, readonly cleanTitle: string, readonly nowMs: number,
 * }} input 写入参数、可选既有快照、节点 ID、裁剪标题与时间戳。
 * @returns {{
 *   readonly parentId: string, readonly nodeType: import('../../types/Types.ts').ThinkingNodeType,
 *   readonly category: string, readonly title: string, readonly summary: string, readonly mandatory: boolean,
 *   readonly sortOrder: number, readonly sessionIds: string[], readonly tags: string[],
 *   readonly baseLinks: string[], readonly toolName: string, readonly sourceUrl: string, readonly createdAt: number,
 * }} 合并后的节点标量与列表字段。
 */
function 合并节点基础字段(input) {
  const { data, existing, nodeId, cleanTitle, nowMs } = input;
  const draft = {
    parentId: '',                                                              // 合并后父节点 ID
    nodeType: /** @type {import('../../types/Types.ts').ThinkingNodeType} */ ('topic'),
    category: '',                                                              // 合并后自定义知识分类标签
    title: cleanTitle,                                                         // 合并后节点标题
    summary: '',                                                               // 合并后节点摘要正文
    sortOrder: 0,                                                              // 合并后同层排序权重
    toolName: '',                                                              // 合并后工具节点名称
    sourceUrl: '',                                                             // 合并后来源 URL 地址
    createdAt: nowMs,                                                          // 创建毫秒时间戳
    sessionIds: /** @type {string[]} */ ([]),                                  // 合并后关联会话 ID 列表
    tags: /** @type {string[]} */ ([]),                                        // 合并后知识标签列表
    baseLinks: /** @type {string[]} */ ([]),                                   // 合并前既有双链节点列表
  };
  if (existing !== undefined) {
    draft.parentId = existing.parentId;
    draft.nodeType = existing.nodeType;
    draft.category = existing.category;
    if (cleanTitle.length === 0) {
      draft.title = existing.title;
    }
    draft.summary = existing.summary;
    draft.sortOrder = existing.sortOrder;
    draft.toolName = existing.toolName;
    draft.sourceUrl = existing.sourceUrl;
    if (existing.createdAt > 0) {
      draft.createdAt = existing.createdAt;
    }
    draft.sessionIds = [...existing.sessionIds];
    draft.tags = [...existing.tags];
    draft.baseLinks = [...existing.links];
  }

  if (data.parentId !== undefined) {
    draft.parentId = data.parentId.trim();
  }
  if (draft.parentId === nodeId) {
    draft.parentId = '';
  }
  if (data.nodeType !== undefined) {
    draft.nodeType = 规整节点类别(data.nodeType);
  }
  if (typeof data.category === 'string') {
    draft.category = data.category.trim();
  }
  draft.category = extHelper.解析节点分类标签({ nodeType: draft.nodeType, rawCategory: draft.category });
  if (data.summary !== undefined) {
    draft.summary = data.summary.trim();
  }
  let mandatory = draft.nodeType === 'constraint';                             // 是否为强行约束节点
  if (existing !== undefined) {
    mandatory = existing.mandatory;
  }
  if (data.mandatory !== undefined) {
    mandatory = data.mandatory === true;
  }
  if (typeof data.sortOrder === 'number' && Number.isFinite(data.sortOrder)) {
    draft.sortOrder = Math.round(data.sortOrder);
  }
  if (data.sessionIds !== undefined) {
    draft.sessionIds = extHelper.规整去重文本列表({ raw: data.sessionIds });
  }
  if (typeof data.linkSessionId === 'string' && data.linkSessionId.trim().length > 0) {
    const linkSid = data.linkSessionId.trim();
    if (!draft.sessionIds.includes(linkSid)) {
      draft.sessionIds.push(linkSid);
    }
  }
  if (typeof data.unlinkSessionId === 'string' && data.unlinkSessionId.trim().length > 0) {
    const unlinkSid = data.unlinkSessionId.trim();
    draft.sessionIds = draft.sessionIds.filter((sid) => sid !== unlinkSid);
  }
  if (data.tags !== undefined) {
    draft.tags = extHelper.规整去重文本列表({ raw: data.tags });
  }
  if (typeof data.toolName === 'string') {
    draft.toolName = data.toolName.trim();
  }
  if (typeof data.sourceUrl === 'string') {
    draft.sourceUrl = data.sourceUrl.trim();
  }
  return { ...draft, mandatory };
}

/**
 * 幂等注册思考图两张核心数据表与查询索引。
 * 调用方：src/plugins/decision/Index.js（Decision.constructor）。
 * 建议英文：initThinkingGraphTables
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function 初始化思考图表(input) {
  input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'registerTable',
    args: [{
      plugin: 'decision', name: 'thinking_nodes',
      createSql: extHelper.THINKING_NODES_CREATE_SQL, indexes: extHelper.THINKING_NODES_INDEXES,
    }],
    reason: '初始化：登记思考图节点与主题约束持久化表',
  });
  input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'registerTable',
    args: [{
      plugin: 'decision', name: 'thinking_checks',
      createSql: extHelper.THINKING_CHECKS_CREATE_SQL, indexes: extHelper.THINKING_CHECKS_INDEXES,
    }],
    reason: '初始化：登记思考图强制约束执行检查登记表',
  });
}

/**
 * 查询指定机器人的全部思考图节点与强制约束执行登记历史。
 * 建议英文：getThinkingGraph
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly botId: string }} input 总线与机器人 ID。
 * @returns {import('../../types/Types.ts').ThinkingGraphResult} 思考图完整快照。
 */
export function 查询思考图(input) {
  const cleanBotId = input.botId.trim();
  if (cleanBotId.length === 0) return { botId: '', nodes: [], checks: [] };

  const nodeSql = [
    'SELECT id, bot_id, parent_id, node_type, title, summary, mandatory, sort_order,',
    'session_ids, ext_json, created_at, updated_at',
    'FROM thinking_nodes WHERE bot_id = ? ORDER BY sort_order ASC, created_at ASC',
  ].join(' ');
  const nodeRows = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll', args: [{ sql: nodeSql, params: [cleanBotId] }],
    reason: '查询机器人思考图主题、知识卡片、工具节点、双链与演进历史',
  });
  const checkSql = [
    'SELECT id, bot_id, node_id, session_id, actor, status, note, ext_json,',
    'created_at, updated_at FROM thinking_checks WHERE bot_id = ? ORDER BY created_at DESC',
  ].join(' ');
  const checkRows = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll', args: [{ sql: checkSql, params: [cleanBotId] }],
    reason: '查询机器人思考图约束与知识工具引用检查登记记录',
  });

  return {
    botId: cleanBotId,
    nodes: nodeRows.map((row) => 转换节点行(row)),
    checks: checkRows.map((row) => 转换检查行(row)),
  };
}

/**
 * 创建或更新单个思考图节点，支持标签、双向双链同步与 30 版演进副本记录。
 * 建议英文：upsertThinkingNode
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly data: import('../../types/Types.ts').UpsertThinkingNodeInput,
 * }} input 总线与节点写入参数。
 * @returns {import('../../types/Types.ts').ThinkingNodeRecord} 保存后的思考节点记录。
 */
export function 保存思考节点(input) {

  // ==================== 1. 校验输入并读取可选既有节点快照 ====================
  const data = input.data;
  const cleanBotId = data.botId.trim();
  let cleanTitle = '';                                                         // 裁剪并限长 60 字的节点标题
  if (typeof data.title === 'string') {
    cleanTitle = data.title.trim().slice(0, extHelper.TITLE_MAX_CHARS);
  }
  if (cleanBotId.length === 0) {
    throw new Error('botId 不能为空');
  }

  const nowMs = Date.now();                                                    // 节点写入毫秒时间戳
  let nodeId = '';                                                             // 目标思考节点主键
  if (typeof data.id === 'string' && data.id.trim().length > 0) {
    nodeId = data.id.trim();
  }
  /** @type {Record<string, unknown> | undefined} */
  let existingRow;
  if (nodeId.length > 0) {
    existingRow = input.bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'queryOne',
      args: [{ sql: 'SELECT * FROM thinking_nodes WHERE id = ?', params: [nodeId] }],
      reason: '更新前检查既有思考节点快照',
    });
  }
  if (nodeId.length === 0) {
    nodeId = `tg_${recordUtils.generateId20(new Date(nowMs))}`;
  }
  if (existingRow === undefined && cleanTitle.length === 0) {
    throw new Error('新建思考节点时 title 不能为空');
  }

  // ==================== 2. 合并既有字段、扩展属性、双链与演进历史 ====================
  /** @type {import('../../types/Types.ts').ThinkingNodeRecord | undefined} */
  let existing;                                                                // 既有节点结构化快照
  /** @type {Record<string, unknown>} */
  let baseExt = {};                                                            // 保留未知键的扩展基座对象
  if (existingRow !== undefined) {
    existing = 转换节点行(existingRow);
    baseExt = extHelper.解析扩展对象({ raw: existingRow.ext_json });
  }

  const merged = 合并节点基础字段({ data, existing, nodeId, cleanTitle, nowMs });
  const linkPlan = extHelper.解析双链变更({
    bus: input.bus, nodeId, baseLinks: merged.baseLinks,
    rawLinks: data.links, linkNodeId: data.linkNodeId, unlinkNodeId: data.unlinkNodeId,
  });
  let revisionActor = extHelper.DEFAULT_REVISION_ACTOR;                        // 演进副本操作方标识
  if (typeof data.actor === 'string' && data.actor.trim().length > 0) {
    revisionActor = data.actor.trim();
  }
  let revisionSessionId = '';                                                  // 演进副本关联会话编号
  if (typeof data.sessionId === 'string' && data.sessionId.trim().length > 0) {
    revisionSessionId = data.sessionId.trim();
  }
  const nextRevisions = extHelper.计算节点演进历史({
    existing, title: merged.title, summary: merged.summary, tags: merged.tags,
    sessionId: revisionSessionId, actor: revisionActor, nowMs,
  });

  let mandatoryFlag = 0;                                                       // 整数落盘强制标记
  if (merged.mandatory) {
    mandatoryFlag = 1;
  }
  const sessionIdsJson = JSON.stringify(merged.sessionIds);
  const extJson = extHelper.序列化节点扩展({
    baseExt, tags: merged.tags, links: linkPlan.nextLinks,
    toolName: merged.toolName, category: merged.category, sourceUrl: merged.sourceUrl,
    revisions: nextRevisions,
  });

  // ==================== 3. 落盘 INSERT 或 UPDATE 并同步对端双链 ====================
  if (existing !== undefined) {
    const updateSql = [
      'UPDATE thinking_nodes SET parent_id = ?, node_type = ?, title = ?, summary = ?,',
      'mandatory = ?, sort_order = ?, session_ids = ?, ext_json = ?, updated_at = ? WHERE id = ?',
    ].join(' ');
    input.bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'runSql',
      args: [{
        sql: updateSql,
        params: [
          merged.parentId, merged.nodeType, merged.title, merged.summary,
          mandatoryFlag, merged.sortOrder, sessionIdsJson, extJson, nowMs, nodeId,
        ],
      }],
      reason: '持久化更新既有思考图节点、标签、双链与演进历史',
    });
  }
  if (existing === undefined) {
    const insertSql = [
      'INSERT INTO thinking_nodes (id, bot_id, parent_id, node_type, title, summary,',
      'mandatory, sort_order, session_ids, ext_json, created_at, updated_at)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ].join(' ');
    input.bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'runSql',
      args: [{
        sql: insertSql,
        params: [
          nodeId, cleanBotId, merged.parentId, merged.nodeType, merged.title, merged.summary,
          mandatoryFlag, merged.sortOrder, sessionIdsJson, extJson, merged.createdAt, nowMs,
        ],
      }],
      reason: '持久化新建思考图节点、扩展标签、双链与初始演进版本',
    });
  }

  if (linkPlan.hasValidLinkTarget) {
    extHelper.同步目标节点双链({
      bus: input.bus, targetNodeId: linkPlan.linkTargetId, peerNodeId: nodeId, mode: 'link', nowMs,
    });
  }
  if (linkPlan.unlinkTargetId.length > 0) {
    extHelper.同步目标节点双链({
      bus: input.bus, targetNodeId: linkPlan.unlinkTargetId, peerNodeId: nodeId, mode: 'unlink', nowMs,
    });
  }

  return {
    id: nodeId, botId: cleanBotId, parentId: merged.parentId, nodeType: merged.nodeType,
    category: merged.category, title: merged.title, summary: merged.summary, mandatory: merged.mandatory,
    sortOrder: merged.sortOrder, sessionIds: merged.sessionIds, tags: merged.tags, links: linkPlan.nextLinks,
    toolName: merged.toolName, sourceUrl: merged.sourceUrl, revisions: nextRevisions,
    createdAt: merged.createdAt, updatedAt: nowMs,
  };
}

/**
 * 级联删除指定思考节点及其全部子分支、关联检查记录及存活节点的悬空双链。
 * 建议英文：deleteThinkingNode
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly nodeId: string }} input 总线与待删除节点 ID。
 * @returns {{ readonly deletedIds: string[] }} 已删除节点 ID 列表。
 */
export function 删除思考节点(input) {
  const cleanId = input.nodeId.trim();
  if (cleanId.length === 0) return { deletedIds: [] };

  const targetRow = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT bot_id FROM thinking_nodes WHERE id = ?', params: [cleanId] }],
    reason: '删除前查找思考节点归属机器人以便级联清理子树',
  });
  if (targetRow === undefined) return { deletedIds: [] };

  const botId = recordUtils.readStringField({ record: targetRow, keys: ['bot_id'] });
  const allRows = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{ sql: 'SELECT id, parent_id FROM thinking_nodes WHERE bot_id = ?', params: [botId] }],
    reason: '收集同机器人思考节点父子关系以级联删除子分支',
  });

  const toDelete = 收集待删子树编号({ allRows, rootId: cleanId });
  const placeholders = toDelete.map(() => '?').join(', ');
  input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'runSql',
    args: [{ sql: `DELETE FROM thinking_checks WHERE node_id IN (${placeholders})`, params: toDelete }],
    reason: '级联清理被删思考节点关联的强制约束检查记录',
  });
  input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'runSql',
    args: [{ sql: `DELETE FROM thinking_nodes WHERE id IN (${placeholders})`, params: toDelete }],
    reason: '级联删除目标思考节点及全部子分支',
  });
  extHelper.清理残留节点双链({ bus: input.bus, botId, deletedIds: toDelete, nowMs: Date.now() });
  return { deletedIds: toDelete };
}

/**
 * 登记一次强制约束检查或知识/工具引用记录（强制填写依据或使用说明）。
 * 建议英文：registerThinkingCheck
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly data: import('../../types/Types.ts').RegisterThinkingCheckInput,
 * }} input 总线与登记参数。
 * @returns {import('../../types/Types.ts').ThinkingCheckRecord} 新建的检查登记记录。
 */
export function 登记约束执行(input) {

  // ==================== 1. 校验必填参数并核验目标节点存在 ====================
  const data = input.data;
  const cleanNodeId = data.nodeId.trim();
  const cleanNote = data.note.trim();
  if (cleanNodeId.length === 0) {
    throw new Error('nodeId 不能为空');
  }
  if (cleanNote.length === 0) {
    throw new Error('必须说明已遵守依据、引用说明或未遵循原因（note 不能为空）');
  }

  const nodeRow = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT bot_id FROM thinking_nodes WHERE id = ?', params: [cleanNodeId] }],
    reason: '核验目标思考节点是否存在并补齐归属机器人',
  });
  if (nodeRow === undefined) {
    throw new Error(`未找到思考节点：${cleanNodeId}`);
  }
  let botId = recordUtils.readStringField({ record: nodeRow, keys: ['bot_id'] });
  if (typeof data.botId === 'string' && data.botId.trim().length > 0) {
    botId = data.botId.trim();
  }

  // ==================== 2. 规整状态、顺序号、用途类别并落盘 ====================
  let status = 'followed';                                                     // 规整后的检查状态
  if (typeof data.status === 'string') {
    const cleanStatus = data.status.trim().toLowerCase();
    if (ALLOWED_CHECK_STATUSES.has(cleanStatus)) {
      status = cleanStatus;
    }
  }
  let actor = 'ai/session';                                                    // 登记执行方标识
  if (typeof data.actor === 'string' && data.actor.trim().length > 0) {
    actor = data.actor.trim();
  }
  let sessionId = '';                                                          // 关联 20 位会话编号
  if (typeof data.sessionId === 'string' && data.sessionId.trim().length > 0) {
    sessionId = data.sessionId.trim();
  }
  const orderIndex = extHelper.读取非负整数({ raw: data.orderIndex });         // 单次会话轨迹顺序号
  const usageKind = extHelper.规整检查用途({ raw: data.usageKind });            // 引用检查用途类别
  const extJson = extHelper.序列化检查扩展({ orderIndex, usageKind });

  const nowMs = Date.now();                                                    // 检查登记毫秒时间戳
  const checkId = `chk_${recordUtils.generateId20(new Date(nowMs))}`;
  const insertSql = [
    'INSERT INTO thinking_checks',
    '(id, bot_id, node_id, session_id, actor, status, note, ext_json, created_at, updated_at)',
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ].join(' ');
  const insertParams = [checkId, botId, cleanNodeId, sessionId, actor, status, cleanNote, extJson, nowMs, nowMs];
  input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'runSql',
    args: [{ sql: insertSql, params: insertParams }],
    reason: '写入约束遵守、知识使用或工具引用登记台账',
  });

  return {
    id: checkId, botId, nodeId: cleanNodeId, sessionId, actor, status,
    note: cleanNote, orderIndex, usageKind, createdAt: nowMs, updatedAt: nowMs,
  };
}
