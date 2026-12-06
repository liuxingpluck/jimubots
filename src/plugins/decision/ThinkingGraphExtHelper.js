// @ts-check
/**
 * 积木 AI 思考图扩展列（ext_json）、Obsidian 双向双链同步与演进副本历史辅助模块（归属 decision 插件目录）：
 * 1. 无损读写 thinking_nodes.ext_json（tags / links / toolName / revisions）
 *    与 thinking_checks.ext_json（orderIndex / usageKind）；
 * 2. 提供节点演进版本增量追加与 30 版滚动裁剪，以及 linkNodeId / unlinkNodeId 双向双链同步；
 * 3. 核心导出：解析节点扩展 / 序列化节点扩展 / 解析检查扩展 / 序列化检查扩展 / 计算节点演进历史 / 同步目标节点双链。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 节点标题落盘最大字符长度上限。 */
export const TITLE_MAX_CHARS = 60;

/** 单个思考节点保留的演进副本历史版本上限。 */
export const MAX_NODE_REVISIONS = 30;

/** 演进副本记录默认操作方标识。 */
export const DEFAULT_REVISION_ACTOR = 'system';

/** 检查登记默认使用类别标识。 */
export const DEFAULT_CHECK_USAGE_KIND = 'knowledge';

/** thinking_nodes 表幂等建表 SQL（逐行对齐中文注释并预留 ext_json 扩展列）。 */
export const THINKING_NODES_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS thinking_nodes (
  id           TEXT    PRIMARY KEY,                    -- 思考节点唯一编号
  bot_id       TEXT    NOT NULL,                       -- 归属机器人 ID
  parent_id    TEXT    NOT NULL DEFAULT '',            -- 父思考节点 ID（中心主题为空串）
  node_type    TEXT    NOT NULL DEFAULT 'topic',       -- 类别（topic/constraint/execution/knowledge/tool）
  title        TEXT    NOT NULL,                       -- 节点标题（最多 60 字符）
  summary      TEXT    NOT NULL DEFAULT '',            -- 节点摘要、规则正文或知识正文
  mandatory    INTEGER NOT NULL DEFAULT 0,             -- 是否为强行约束检查节点（0 否 / 1 是）
  sort_order   INTEGER NOT NULL DEFAULT 0,             -- 同层展示排序权重（越小越靠前）
  session_ids  TEXT    NOT NULL DEFAULT '[]',          -- 关联 20 位会话编号 JSON 数组
  ext_json     TEXT    NOT NULL DEFAULT '{}',          -- 扩展 JSON（tags/links/toolName/category/sourceUrl/revisions）
  created_at   INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at   INTEGER NOT NULL                        -- 最近更新毫秒时间戳
);`.trim();

/** thinking_nodes 查询加速索引 DDL。 */
export const THINKING_NODES_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_thinking_nodes_bot ON thinking_nodes (bot_id, parent_id, sort_order, created_at);',
];

/** thinking_checks 表幂等建表 SQL（逐行对齐中文注释并预留 ext_json 扩展列）。 */
export const THINKING_CHECKS_CREATE_SQL = `
CREATE TABLE IF NOT EXISTS thinking_checks (
  id           TEXT    PRIMARY KEY,                    -- 检查登记唯一编号
  bot_id       TEXT    NOT NULL,                       -- 归属机器人 ID
  node_id      TEXT    NOT NULL,                       -- 关联思考节点 ID
  session_id   TEXT    NOT NULL DEFAULT '',            -- 关联 20 位会话编号（可为空串）
  actor        TEXT    NOT NULL DEFAULT '',            -- 登记执行方标识（如 external/XiaoHe）
  status       TEXT    NOT NULL DEFAULT 'followed',    -- 状态（used/traversed/followed/waived/pending）
  note         TEXT    NOT NULL DEFAULT '',            -- 已遵循依据、引用说明或未遵循原因
  ext_json     TEXT    NOT NULL DEFAULT '{}',          -- 扩展 JSON（orderIndex / usageKind）
  created_at   INTEGER NOT NULL,                       -- 创建毫秒时间戳
  updated_at   INTEGER NOT NULL                        -- 最近更新毫秒时间戳
);`.trim();

/** thinking_checks 查询加速索引 DDL。 */
export const THINKING_CHECKS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_thinking_checks_node ON thinking_checks (bot_id, node_id, created_at DESC);',
];

/** 按节点语义类别映射的默认知识分类中文标签。 */
const DEFAULT_CATEGORY_BY_NODE_TYPE = new Map([
  ['topic', '主题'],
  ['constraint', '规范'],
  ['execution', '执行'],
  ['knowledge', '知识'],
  ['tool', '工具'],
]);

/** 允许的检查登记使用类别白名单。 */
const ALLOWED_USAGE_KINDS = new Set(['knowledge', 'tool', 'constraint']);

/**
 * 解析节点生效知识分类标签（未显式提供时按 nodeType 映射默认分类）。
 * @param {{ readonly nodeType: string, readonly rawCategory?: unknown }} input 节点类型与原始分类值。
 * @returns {string} 非空分类标签文本。
 */
export function 解析节点分类标签(input) {
  if (typeof input.rawCategory === 'string' && input.rawCategory.trim().length > 0) {
    return input.rawCategory.trim();
  }
  const mapped = DEFAULT_CATEGORY_BY_NODE_TYPE.get(input.nodeType);
  if (mapped !== undefined) return mapped;

  return '知识';
}

/**
 * 读取有限整数值（非有限数返回 0）。
 * 建议英文：readSafeInt
 * @param {{ readonly raw: unknown }} input 原始未知字段包装对象。
 * @returns {number} 截断后的整数值。
 */
export function 读取安全整数(input) {
  const num = Number(input.raw);
  if (Number.isFinite(num)) return Math.trunc(num);

  return 0;
}

/**
 * 读取非负整数值（负数、NaN 或非数字类型均回退为 0）。
 * 建议英文：readNonNegativeInt
 * @param {{ readonly raw: unknown }} input 原始未知数值字段包装对象。
 * @returns {number} 非负整数值（默认 0）。
 */
export function 读取非负整数(input) {
  if (typeof input.raw !== 'number' && typeof input.raw !== 'string') return 0;
  if (typeof input.raw === 'string' && input.raw.trim().length === 0) return 0;

  const num = Number(input.raw);
  if (Number.isFinite(num) && num >= 0) return Math.trunc(num);

  return 0;
}

/**
 * 规整思考节点检查登记的使用类别（未知或缺失时回退 knowledge）。
 * 建议英文：normalizeCheckUsageKind
 * @param {{ readonly raw: unknown }} input 原始 usageKind 字段包装对象。
 * @returns {string} 规整后的使用类别（knowledge / tool / constraint）。
 */
export function 规整检查用途(input) {
  if (typeof input.raw !== 'string') return DEFAULT_CHECK_USAGE_KIND;

  const clean = input.raw.trim().toLowerCase();
  if (ALLOWED_USAGE_KINDS.has(clean)) return clean;

  return DEFAULT_CHECK_USAGE_KIND;
}

/**
 * 规整字符串列表（支持 JSON 字符串或数组入参，去空、去重、可选排除自身 ID 并保序）。
 * 建议英文：normalizeDistinctTextList
 * @param {{ readonly raw: unknown, readonly excludeId?: string }} input 原始数组或 JSON 文本及可选排除项。
 * @returns {string[]} 去空去重保序后的字符串列表。
 */
export function 规整去重文本列表(input) {
  let list = input.raw;                                                      // 待校验的原始列表值
  if (typeof input.raw === 'string' && input.raw.trim().length > 0) {
    try {
      /** JSON 反序列化后的列表候选值 @type {unknown} */
      const decoded = JSON.parse(input.raw);
      list = decoded;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];

  const seen = new Set();                                                      // 已收录字符串去重集合
  /** @type {string[]} */
  const out = [];                                                              // 规整输出数组
  for (const item of list) {
    if (typeof item !== 'string') {
      continue;
    }
    const clean = item.trim();
    if (clean.length === 0 || seen.has(clean) || (input.excludeId !== undefined && clean === input.excludeId)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * 安全解析数据库 ext_json 列为普通键值对象（损坏 JSON 或非对象返回空对象）。
 * 建议英文：parseExtObject
 * @param {{ readonly raw: unknown }} input 原始 ext_json 字段包装对象。
 * @returns {Record<string, unknown>} 浅拷贝后的普通键值对象。
 */
export function 解析扩展对象(input) {
  if (recordUtils.isPlainObject(input.raw)) return { ...input.raw };
  if (typeof input.raw !== 'string' || input.raw.trim().length === 0) return {};

  try {
    /** JSON 反序列化后的扩展对象 @type {unknown} */
    const parsed = JSON.parse(input.raw);
    if (recordUtils.isPlainObject(parsed)) return { ...parsed };

    return {};
  } catch {
    return {};
  }
}

/**
 * 规整思考节点演进副本历史数组（校验字段类型并截断至最近 30 条）。
 * 建议英文：normalizeRevisions
 * @param {{ readonly raw: unknown }} input 原始 revisions 字段包装对象。
 * @returns {import('../../types/Types.ts').ThinkingNodeRevision[]} 规整后的演进副本列表。
 */
export function 规整演进历史(input) {
  if (!Array.isArray(input.raw)) return [];

  /** @type {import('../../types/Types.ts').ThinkingNodeRevision[]} */
  const out = [];                                                              // 规整后的演进版本数组
  for (const item of input.raw) {
    if (!recordUtils.isPlainObject(item)) {
      continue;
    }
    const rawVer = 读取非负整数({ raw: item.version });
    let version = out.length + 1;                                              // 有效递增版本号
    if (rawVer >= 1) {
      version = rawVer;
    }
    let actor = DEFAULT_REVISION_ACTOR;                                        // 演进操作方标识
    const cleanActor = recordUtils.readStringField({ record: item, keys: ['actor'] });
    if (cleanActor.length > 0) {
      actor = cleanActor;
    }
    out.push({
      version,
      sessionId: recordUtils.readStringField({ record: item, keys: ['sessionId'] }),
      title: recordUtils.readStringField({ record: item, keys: ['title'] }),
      summary: recordUtils.readStringField({ record: item, keys: ['summary'] }),
      tags: 规整去重文本列表({ raw: item.tags }),
      actor,
      atMs: 读取非负整数({ raw: item.atMs }),
    });
  }
  return out.slice(-MAX_NODE_REVISIONS);
}

/**
 * 解析 thinking_nodes.ext_json 扩展字段，返回基座对象及 tags/links/toolName/category/sourceUrl/revisions。
 * 建议英文：parseNodeExt
 * @param {{ readonly rawExtJson: unknown, readonly selfId: string, readonly nodeType?: string }} input 扩展 JSON 与类型。
 * @returns {{
 *   readonly baseExt: Record<string, unknown>, readonly tags: string[], readonly links: string[],
 *   readonly toolName: string, readonly category: string, readonly sourceUrl: string,
 *   readonly revisions: import('../../types/Types.ts').ThinkingNodeRevision[],
 * }} 解析后的节点扩展结构。
 */
export function 解析节点扩展(input) {
  const baseExt = 解析扩展对象({ raw: input.rawExtJson });
  let nodeType = 'knowledge';
  if (typeof input.nodeType === 'string' && input.nodeType.trim().length > 0) {
    nodeType = input.nodeType.trim();
  }
  return {
    baseExt,
    tags: 规整去重文本列表({ raw: baseExt.tags }),
    links: 规整去重文本列表({ raw: baseExt.links, excludeId: input.selfId }),
    toolName: recordUtils.readStringField({ record: baseExt, keys: ['toolName'] }),
    category: 解析节点分类标签({ nodeType, rawCategory: baseExt.category }),
    sourceUrl: recordUtils.readStringField({ record: baseExt, keys: ['sourceUrl'] }),
    revisions: 规整演进历史({ raw: baseExt.revisions }),
  };
}

/**
 * 将节点扩展属性无损序列化为 thinking_nodes.ext_json 字符串。
 * 建议英文：serializeNodeExt
 * @param {{
 *   readonly baseExt: Record<string, unknown>, readonly tags: readonly string[],
 *   readonly links: readonly string[], readonly toolName: string,
 *   readonly category: string, readonly sourceUrl: string,
 *   readonly revisions: readonly import('../../types/Types.ts').ThinkingNodeRevision[],
 * }} input 原扩展对象与最新标签、双链、工具名、分类、来源 URL 及演进历史。
 * @returns {string} 序列化后的 JSON 字符串。
 */
export function 序列化节点扩展(input) {
  return JSON.stringify({
    ...input.baseExt,
    tags: input.tags,
    links: input.links,
    toolName: input.toolName,
    category: input.category,
    sourceUrl: input.sourceUrl,
    revisions: input.revisions.slice(-MAX_NODE_REVISIONS),
  });
}

/**
 * 解析 thinking_checks.ext_json 扩展字段，读取 orderIndex 与 usageKind。
 * 建议英文：parseCheckExt
 * @param {{ readonly rawExtJson: unknown }} input 原始扩展 JSON 字段包装对象。
 * @returns {{ readonly orderIndex: number, readonly usageKind: string }} 解析后的检查扩展字段。
 */
export function 解析检查扩展(input) {
  const extObj = 解析扩展对象({ raw: input.rawExtJson });
  return { orderIndex: 读取非负整数({ raw: extObj.orderIndex }), usageKind: 规整检查用途({ raw: extObj.usageKind }) };
}

/**
 * 序列化检查扩展字段写入 thinking_checks.ext_json。
 * 建议英文：serializeCheckExt
 * @param {{ readonly orderIndex: number, readonly usageKind: string }} input 顺序号与使用类别。
 * @returns {string} 序列化后的 JSON 字符串。
 */
export function 序列化检查扩展(input) {
  return JSON.stringify({ orderIndex: input.orderIndex, usageKind: input.usageKind });
}

/**
 * 比较两个只读字符串数组是否内容与顺序完全一致。
 * 建议英文：areTextListsEqual
 * @param {{ readonly left: readonly string[], readonly right: readonly string[] }} input 待比较数组对。
 * @returns {boolean} 完全相等返回 true。
 */
function 文本列表相等(input) {
  if (input.left.length !== input.right.length) return false;

  for (let idx = 0; idx < input.left.length; idx += 1) {
    if (input.left[idx] !== input.right[idx]) return false;
  }
  return true;
}

/**
 * 根据节点新建或更新内容计算演进副本历史（新建记第 1 版，实质变更追加新版并封顶 30 版）。
 * 建议英文：computeNodeRevisions
 * @param {{
 *   readonly existing?: import('../../types/Types.ts').ThinkingNodeRecord,
 *   readonly title: string, readonly summary: string, readonly tags: readonly string[],
 *   readonly sessionId: string, readonly actor: string, readonly nowMs: number,
 * }} input 既有节点快照、最新标题/摘要/标签与操作者上下文。
 * @returns {import('../../types/Types.ts').ThinkingNodeRevision[]} 更新后的演进副本历史数组。
 */
export function 计算节点演进历史(input) {

  // ==================== 1. 规整触发演进的操作方与会话编号 ====================
  let sessionId = '';                                                          // 触发演进的会话 ID
  if (input.sessionId.trim().length > 0) {
    sessionId = input.sessionId.trim();
  }
  let actor = DEFAULT_REVISION_ACTOR;                                          // 触发演进的操作方标识
  if (input.actor.trim().length > 0) {
    actor = input.actor.trim();
  }
  const makeEntry = (/** @type {number} */ version) => ({
    version, sessionId, title: input.title, summary: input.summary,
    tags: [...input.tags], actor, atMs: input.nowMs,
  });

  // ==================== 2. 新建节点直接写入第 1 版演进快照 ====================
  if (input.existing === undefined) return [makeEntry(1)];

  // ==================== 3. 更新节点仅在标题/摘要/标签实质变化时追加版本 ====================
  const prevRevisions = input.existing.revisions;                              // 既有节点演进历史
  let baseTitle = input.existing.title;                                        // 对比基线标题
  let baseSummary = input.existing.summary;                                    // 对比基线摘要
  let baseTags = input.existing.tags;                                          // 对比基线标签
  let nextVersion = 1;                                                         // 变更后新版本号
  if (prevRevisions.length > 0) {
    const lastRev = prevRevisions[prevRevisions.length - 1];
    baseTitle = lastRev.title;
    baseSummary = lastRev.summary;
    baseTags = lastRev.tags;
    nextVersion = lastRev.version + 1;
  }

  const unchanged =
    input.title === baseTitle
    && input.summary === baseSummary
    && 文本列表相等({ left: input.tags, right: baseTags });
  if (unchanged) return prevRevisions.slice(-MAX_NODE_REVISIONS);

  return [...prevRevisions, makeEntry(nextVersion)].slice(-MAX_NODE_REVISIONS);
}

/**
 * 回写指定思考节点的 ext_json 与 updated_at 字段。
 * 建议英文：updateNodeExtJson
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus, readonly nodeId: string,
 *   readonly extJson: string, readonly nowMs: number, readonly reason: string,
 * }} input 总线门面、节点 ID、序列化扩展 JSON 与变更说明。
 */
function 回写节点扩展(input) {
  input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'runSql',
    args: [{
      sql: 'UPDATE thinking_nodes SET ext_json = ?, updated_at = ? WHERE id = ?',
      params: [input.extJson, input.nowMs, input.nodeId],
    }],
    reason: input.reason,
  });
}

/**
 * 同步更新对端思考节点的 ext_json.links（支持双向建链与双向解链）。
 * 建议英文：syncPeerNodeBidirectionalLink
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus, readonly targetNodeId: string,
 *   readonly peerNodeId: string, readonly mode: 'link' | 'unlink', readonly nowMs: number,
 * }} input 总线门面、目标节点 ID、对端节点 ID、操作模式与时间戳。
 * @returns {boolean} 目标节点存在时返回 true，不存在返回 false。
 */
export function 同步目标节点双链(input) {
  const targetRow = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT id, node_type, ext_json FROM thinking_nodes WHERE id = ?', params: [input.targetNodeId] }],
    reason: '双向双链同步前读取目标思考节点扩展字段',
  });
  if (targetRow === undefined) return false;

  const nodeType = recordUtils.readStringField({ record: targetRow, keys: ['node_type'] });
  const parsed = 解析节点扩展({ rawExtJson: targetRow.ext_json, selfId: input.targetNodeId, nodeType });
  let nextLinks = [...parsed.links];                                           // 同步更新后的目标节点双链列表
  if (input.mode === 'link') {
    if (nextLinks.includes(input.peerNodeId)) return true;

    nextLinks.push(input.peerNodeId);
  }
  if (input.mode === 'unlink') {
    nextLinks = nextLinks.filter((id) => id !== input.peerNodeId);
    if (nextLinks.length === parsed.links.length) return true;
  }

  const nextExtJson = 序列化节点扩展({
    baseExt: parsed.baseExt, tags: parsed.tags, links: nextLinks,
    toolName: parsed.toolName, category: parsed.category, sourceUrl: parsed.sourceUrl,
    revisions: parsed.revisions,
  });
  回写节点扩展({
    bus: input.bus, nodeId: input.targetNodeId, extJson: nextExtJson,
    nowMs: input.nowMs, reason: '双向双链同步更新对端思考节点的关联链接列表',
  });
  return true;
}

/**
 * 合并当前节点的双向双链列表并核验 linkNodeId 目标是否存在。
 * 建议英文：resolveNodeLinkChanges
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus, readonly nodeId: string,
 *   readonly baseLinks: readonly string[], readonly rawLinks?: readonly string[],
 *   readonly linkNodeId?: string, readonly unlinkNodeId?: string,
 * }} input 总线、当前节点 ID、原双链与全量/增量双链变更参数。
 * @returns {{
 *   readonly nextLinks: string[], readonly linkTargetId: string,
 *   readonly hasValidLinkTarget: boolean, readonly unlinkTargetId: string,
 * }} 合并后的双链列表及双向同步标识。
 */
export function 解析双链变更(input) {
  let nextLinks = [...input.baseLinks];                                        // 合并后的双链节点列表
  if (input.rawLinks !== undefined) {
    nextLinks = 规整去重文本列表({ raw: input.rawLinks, excludeId: input.nodeId });
  }

  let linkTargetId = '';                                                       // 待双向建链目标节点 ID
  if (typeof input.linkNodeId === 'string') {
    const cleanLink = input.linkNodeId.trim();
    if (cleanLink.length > 0 && cleanLink !== input.nodeId) {
      linkTargetId = cleanLink;
    }
  }
  let unlinkTargetId = '';                                                     // 待双向解链目标节点 ID
  if (typeof input.unlinkNodeId === 'string') {
    const cleanUnlink = input.unlinkNodeId.trim();
    if (cleanUnlink.length > 0 && cleanUnlink !== input.nodeId) {
      unlinkTargetId = cleanUnlink;
    }
  }

  let hasValidLinkTarget = false;                                              // 建链目标节点是否存在
  if (linkTargetId.length > 0 && linkTargetId !== unlinkTargetId) {
    const targetRow = input.bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'queryOne',
      args: [{ sql: 'SELECT id FROM thinking_nodes WHERE id = ?', params: [linkTargetId] }],
      reason: '核验双向双链目标节点是否存在',
    });
    if (targetRow !== undefined) {
      hasValidLinkTarget = true;
      if (!nextLinks.includes(linkTargetId)) {
        nextLinks.push(linkTargetId);
      }
    }
  }
  if (unlinkTargetId.length > 0) {
    nextLinks = nextLinks.filter((item) => item !== unlinkTargetId);
  }
  return { nextLinks, linkTargetId, hasValidLinkTarget, unlinkTargetId };
}

/**
 * 级联删除节点后清理同机器人存活节点 ext_json.links 中的悬空引用。
 * 建议英文：pruneDeletedNodeLinks
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus, readonly botId: string,
 *   readonly deletedIds: readonly string[], readonly nowMs: number,
 * }} input 总线门面、机器人 ID、已删节点列表与时间戳。
 * @returns {void} 无返回值。
 */
export function 清理残留节点双链(input) {
  if (input.deletedIds.length === 0) return;

  const deletedSet = new Set(input.deletedIds);
  const rows = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{ sql: 'SELECT id, node_type, ext_json FROM thinking_nodes WHERE bot_id = ?', params: [input.botId] }],
    reason: '删除节点后扫描存活节点清理悬空双向链接',
  });
  for (const row of rows) {
    const rowId = recordUtils.readStringField({ record: row, keys: ['id'] });
    if (rowId.length === 0) {
      continue;
    }
    const nodeType = recordUtils.readStringField({ record: row, keys: ['node_type'] });
    const parsed = 解析节点扩展({ rawExtJson: row.ext_json, selfId: rowId, nodeType });
    const filtered = parsed.links.filter((linkId) => !deletedSet.has(linkId));
    if (filtered.length === parsed.links.length) {
      continue;
    }
    const nextExtJson = 序列化节点扩展({
      baseExt: parsed.baseExt, tags: parsed.tags, links: filtered,
      toolName: parsed.toolName, category: parsed.category, sourceUrl: parsed.sourceUrl,
      revisions: parsed.revisions,
    });
    回写节点扩展({
      bus: input.bus, nodeId: rowId, extJson: nextExtJson,
      nowMs: input.nowMs, reason: '移除已被级联删除节点在存活节点中的双向链接',
    });
  }
}
