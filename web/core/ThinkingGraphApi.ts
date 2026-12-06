/**
 * 积木 AI 思考图与 Obsidian 双链知识库前端 HTTP 客户端封装（归位 web/core/）：
 * 1. 对接 GET /api/thinking-graph、POST/DELETE /api/thinking-graph/nodes 与 POST /api/thinking-graph/checks；
 * 2. 所有入参统一采用单对象封装，并对服务端回包缺省字段做显式安全规整；
 * 3. 所有外部 AI 与前端界面共用同一组规范 HTTP 接口。
 */
import type * as mapTypes from '../types/MapTypes.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as httpBase from './HttpBase.ts';

/** 合法节点类型集合（用于规整回包枚举）。 */
const VALID_NODE_TYPES = new Set<mapTypes.ThinkingNodeType>([
  'topic',
  'constraint',
  'execution',
  'knowledge',
  'tool',
]);

/** 合法检查与使用状态集合（用于规整回包枚举）。 */
const VALID_CHECK_STATUSES = new Set<mapTypes.ThinkingCheckStatus>([
  'used',
  'traversed',
  'followed',
  'waived',
  'pending',
]);

/**
 * 规整未知字符串数组（过滤非字符串项、裁剪空白并去重）。
 * @param input 原始未知数组值。
 * @returns 纯字符串只读数组。
 */
function normalizeStringArray(input: {
  /** 待清洗的未知数组值。 */
  readonly raw: unknown;
}): readonly string[] {
  if (!Array.isArray(input.raw)) return [];

  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of input.raw) {
    if (typeof item !== 'string') {
      continue;
    }
    const clean = item.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
    }
  }
  return list;
}

/**
 * 规整单条知识节点演进版本记录（兼容缺省字段）。
 * @param input 原始版本快照对象与默认序位。
 * @returns 规范化的 ThinkingNodeRevision 对象。
 */
function normalizeRevision(input: {
  /** 原始版本快照对象。 */
  readonly raw: Partial<mapTypes.ThinkingNodeRevision>;
  /** 缺省版本号回落值。 */
  readonly fallbackVersion: number;
}): mapTypes.ThinkingNodeRevision {
  const { raw, fallbackVersion } = input;
  let version = fallbackVersion;
  if (typeof raw.version === 'number' && Number.isFinite(raw.version) && raw.version > 0) {
    version = Math.round(raw.version);
  }
  let sessionId = '';
  if (typeof raw.sessionId === 'string') {
    sessionId = raw.sessionId.trim();
  }
  let title = '';
  if (typeof raw.title === 'string') {
    title = raw.title.trim();
  }
  let summary = '';
  if (typeof raw.summary === 'string') {
    summary = raw.summary;
  }
  let actor = '';
  if (typeof raw.actor === 'string') {
    actor = raw.actor.trim();
  }
  let atMs = 0;
  if (typeof raw.atMs === 'number' && Number.isFinite(raw.atMs)) {
    atMs = raw.atMs;
  }
  return {
    version,
    sessionId,
    title,
    summary,
    tags: formatUtils.normalizeTagList({ raw: raw.tags }),
    actor,
    atMs,
  };
}

/**
 * 规整服务端返回的思考/知识节点记录（显式补齐缺省字段）。
 * @param input 原始服务端节点数据。
 * @returns 字段完整的 ThinkingNodeItem 对象。
 */
function normalizeThinkingNode(input: {
  /** 原始服务端节点对象。 */
  readonly raw: Partial<mapTypes.ThinkingNodeItem>;
}): mapTypes.ThinkingNodeItem {
  const raw = input.raw;
  let nodeType: mapTypes.ThinkingNodeType = 'topic';
  if (raw.nodeType !== undefined && VALID_NODE_TYPES.has(raw.nodeType)) {
    nodeType = raw.nodeType;
  }
  let id = '';
  if (typeof raw.id === 'string') {
    id = raw.id.trim();
  }
  let botId = '';
  if (typeof raw.botId === 'string') {
    botId = raw.botId.trim();
  }
  let parentId = '';
  if (typeof raw.parentId === 'string') {
    parentId = raw.parentId.trim();
  }
  let title = '';
  if (typeof raw.title === 'string') {
    title = raw.title;
  }
  let summary = '';
  if (typeof raw.summary === 'string') {
    summary = raw.summary;
  }
  let sortOrder = 0;
  if (typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder)) {
    sortOrder = raw.sortOrder;
  }
  let toolName = '';
  if (typeof raw.toolName === 'string') {
    toolName = raw.toolName.trim();
  }
  let category: string | undefined;
  if (typeof raw.category === 'string' && raw.category.trim().length > 0) {
    category = raw.category.trim();
  }
  let sourceUrl: string | undefined;
  if (typeof raw.sourceUrl === 'string' && raw.sourceUrl.trim().length > 0) {
    sourceUrl = raw.sourceUrl.trim();
  }
  let createdAt = 0;
  if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) {
    createdAt = raw.createdAt;
  }
  let updatedAt = createdAt;
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) {
    updatedAt = raw.updatedAt;
  }
  const revisions: mapTypes.ThinkingNodeRevision[] = [];
  const rawRevs: unknown = raw.revisions;
  if (Array.isArray(rawRevs)) {
    const revList = rawRevs as readonly unknown[];
    for (let idx = 0; idx < revList.length; idx += 1) {
      const revRaw = revList[idx];
      if (revRaw !== undefined && typeof revRaw === 'object' && revRaw !== null) {
        revisions.push(normalizeRevision({ raw: revRaw, fallbackVersion: idx + 1 }));
      }
    }
  }
  return {
    id,
    botId,
    parentId,
    nodeType,
    category,
    sourceUrl,
    title,
    summary,
    mandatory: raw.mandatory === true,
    sortOrder,
    sessionIds: normalizeStringArray({ raw: raw.sessionIds }),
    tags: formatUtils.normalizeTagList({ raw: raw.tags }),
    links: normalizeStringArray({ raw: raw.links }),
    toolName,
    revisions,
    createdAt,
    updatedAt,
  };
}

/**
 * 规整服务端返回的会话用法或约束检查记录（显式补齐缺省字段）。
 * @param input 原始服务端检查记录。
 * @returns 字段完整的 ThinkingCheckItem 对象。
 */
function normalizeThinkingCheck(input: {
  /** 原始服务端检查记录。 */
  readonly raw: Partial<mapTypes.ThinkingCheckItem>;
}): mapTypes.ThinkingCheckItem {
  const raw = input.raw;
  let status: mapTypes.ThinkingCheckStatus = 'pending';
  if (raw.status !== undefined && VALID_CHECK_STATUSES.has(raw.status)) {
    status = raw.status;
  }
  let id = '';
  if (typeof raw.id === 'string') {
    id = raw.id.trim();
  }
  let botId = '';
  if (typeof raw.botId === 'string') {
    botId = raw.botId.trim();
  }
  let nodeId = '';
  if (typeof raw.nodeId === 'string') {
    nodeId = raw.nodeId.trim();
  }
  let sessionId = '';
  if (typeof raw.sessionId === 'string') {
    sessionId = raw.sessionId.trim();
  }
  let actor = '';
  if (typeof raw.actor === 'string') {
    actor = raw.actor.trim();
  }
  let orderIndex = 0;
  if (typeof raw.orderIndex === 'number' && Number.isFinite(raw.orderIndex) && raw.orderIndex > 0) {
    orderIndex = Math.round(raw.orderIndex);
  }
  let usageKind = '';
  if (typeof raw.usageKind === 'string') {
    usageKind = raw.usageKind.trim();
  }
  let note = '';
  if (typeof raw.note === 'string') {
    note = raw.note;
  }
  let createdAt = 0;
  if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) {
    createdAt = raw.createdAt;
  }
  let updatedAt = createdAt;
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) {
    updatedAt = raw.updatedAt;
  }
  return {
    id,
    botId,
    nodeId,
    sessionId,
    actor,
    status,
    orderIndex,
    usageKind,
    note,
    createdAt,
    updatedAt,
  };
}

/**
 * 拉取指定机器人的知识库节点与会话用法/约束登记台账（GET ./api/thinking-graph）。
 * 调用方：web/plugins/session-map/SessionMapPane.tsx。
 * @param input 目标机器人 ID 与可选静默标记。
 * @returns 规整后的知识库与思考图完整快照。
 */
export async function fetchThinkingGraph(input: {
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 是否静默省略高频率调试日志。 */
  readonly silent?: boolean;
}): Promise<mapTypes.ThinkingGraphSnapshot> {
  // ==================== 1. 发起知识图谱拉取请求 ====================
  const qs = new URLSearchParams({ botId: input.botId.trim() });
  const raw = await httpBase.requestJson<Partial<mapTypes.ThinkingGraphSnapshot>>({
    path: `./api/thinking-graph?${qs.toString()}`,
    reason: '拉取知识库双链图谱、工具档案与会话用法台账',
    silent: input.silent === true,
  });

  // ==================== 2. 规整节点与检查台账缺省字段 ====================
  let botId = input.botId.trim();
  if (typeof raw.botId === 'string' && raw.botId.trim().length > 0) {
    botId = raw.botId.trim();
  }
  const nodes: mapTypes.ThinkingNodeItem[] = [];
  const rawNodes: unknown = raw.nodes;
  if (Array.isArray(rawNodes)) {
    for (const item of rawNodes as readonly unknown[]) {
      if (item !== undefined && typeof item === 'object' && item !== null) {
        nodes.push(normalizeThinkingNode({ raw: item }));
      }
    }
  }
  const checks: mapTypes.ThinkingCheckItem[] = [];
  const rawChecks: unknown = raw.checks;
  if (Array.isArray(rawChecks)) {
    for (const item of rawChecks as readonly unknown[]) {
      if (item !== undefined && typeof item === 'object' && item !== null) {
        checks.push(normalizeThinkingCheck({ raw: item }));
      }
    }
  }
  return {
    ok: raw.ok === true,
    botId,
    nodes,
    checks,
  };
}

/** 新建或更新思考图 / 知识库文档节点的通用请求载荷契约。 */
export interface UpsertThinkingNodePayload {
  readonly id?: string;                      /** 可选既有节点 ID（传入更新，缺省新建） */
  readonly botId: string;                    /** 归属机器人 ID */
  readonly parentId?: string;                /** 父节点 ID（中心主题或独立知识留空串） */
  readonly nodeType?: mapTypes.ThinkingNodeType; /** 节点语义类别 */
  readonly category?: string;                /** 可选自定义知识分类名称（支持任意自由分类文本） */
  readonly sourceUrl?: string;               /** 可选来源链接或引用路径 */
  readonly title: string;                    /** 节点标题 */
  readonly summary?: string;                 /** 正文摘要、强制规则或工具说明 */
  readonly mandatory?: boolean;              /** 是否为强行约束节点 */
  readonly sortOrder?: number;               /** 同级排序序号 */
  readonly sessionIds?: readonly string[];   /** 可选全量会话 ID 列表 */
  readonly linkSessionId?: string;           /** 可选追加关联的 20 位会话编号 */
  readonly unlinkSessionId?: string;         /** 可选解绑的 20 位会话编号 */
  readonly tags?: readonly string[];         /** 可选全量 Obsidian 标签列表 */
  readonly links?: readonly string[];        /** 可选全量双链目标节点 ID 列表 */
  readonly linkNodeId?: string;              /** 可选追加双向关联的知识节点 ID */
  readonly unlinkNodeId?: string;            /** 可选解除双向关联的知识节点 ID */
  readonly toolName?: string;                /** 可选绑定的目录工具名称 */
  readonly actor?: string;                   /** 可选变更操作方标识 */
  readonly sessionId?: string;               /** 可选触发本次演进变更的 20 位会话编号 */
}

/**
 * 创建或更新单个知识/思考节点，支持自定义分类、双链增删、标签、工具绑定与演进版本记录。
 * 调用方：SessionMapPane.tsx、KnowledgeDotCanvas.tsx、ThinkingNodeInspector.tsx、MapInspector.tsx。
 * @param input 节点创建或更新字段集合。
 * @returns 保存并规整后的知识节点响应。
 */
export async function upsertThinkingNode(input: UpsertThinkingNodePayload): Promise<{
  /** 接口成功标记。 */
  readonly ok: boolean;
  /** 已落盘的规整知识节点快照。 */
  readonly node: mapTypes.ThinkingNodeItem;
}> {
  // ==================== 1. 提交节点创建/更新载荷并规整返回节点 ====================
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly node?: Partial<mapTypes.ThinkingNodeItem>;
  }>({
    path: './api/thinking-graph/nodes',
    method: 'POST',
    body: input,
    reason: '新建或更新知识库双链节点、标签与版本快照',
  });
  let rawNode: Partial<mapTypes.ThinkingNodeItem> = {};
  if (res.node !== undefined) {
    rawNode = res.node;
  }
  return {
    ok: res.ok === true,
    node: normalizeThinkingNode({ raw: rawNode }),
  };
}

/**
 * 级联删除指定知识/思考节点及全部子分支（DELETE ./api/thinking-graph/nodes/:id）。
 * @param input 待删除节点 ID。
 * @returns 已删除节点编号列表。
 */
export function deleteThinkingNode(input: {
  /** 待删除思考/知识节点 ID。 */
  readonly nodeId: string;
}): Promise<{
  /** 接口成功标记。 */
  readonly ok: boolean;
  /** 已删除节点编号数组。 */
  readonly deletedIds: readonly string[];
}> {
  const cleanId = encodeURIComponent(input.nodeId.trim());
  return httpBase.requestJson({
    path: `./api/thinking-graph/nodes/${cleanId}`,
    method: 'DELETE',
    reason: '级联删除知识库节点及关联检查台账',
  });
}

/**
 * 登记一次会话知识用法、遍历弃用或约束遵守记录（POST ./api/thinking-graph/checks）。
 * @param input 目标节点 ID、状态、使用顺序、执行方与必填说明依据。
 * @returns 落盘并规整后的登记记录。
 */
export async function registerThinkingCheck(input: {
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 目标知识/约束节点 ID。 */
  readonly nodeId: string;
  /** 可选关联 20 位会话编号。 */
  readonly sessionId?: string;
  /** 登记执行方标识。 */
  readonly actor?: string;
  /** 执行状态（used / traversed / followed / waived / pending）。 */
  readonly status: mapTypes.ThinkingCheckStatus;
  /** 可选会话内命中顺序号（1, 2, 3...）。 */
  readonly orderIndex?: number;
  /** 可选使用分类说明标识。 */
  readonly usageKind?: string;
  /** 强制必填：用法启发、已遵守情况或读过弃用理由。 */
  readonly note: string;
}): Promise<{
  /** 接口成功标记。 */
  readonly ok: boolean;
  /** 已落盘的规整检查记录。 */
  readonly check: mapTypes.ThinkingCheckItem;
}> {
  // ==================== 1. 提交用法与约束检查登记并规整回包 ====================
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly check?: Partial<mapTypes.ThinkingCheckItem>;
  }>({
    path: './api/thinking-graph/checks',
    method: 'POST',
    body: input,
    reason: '登记知识用法启发、遍历弃用理由或约束执行台账',
  });
  let rawCheck: Partial<mapTypes.ThinkingCheckItem> = {};
  if (res.check !== undefined) {
    rawCheck = res.check;
  }
  return {
    ok: res.ok === true,
    check: normalizeThinkingCheck({ raw: rawCheck }),
  };
}

/**
 * 拉取知识库全量或按条件过滤的文档清单（GET ./api/kb/docs，支持 botId='all' 跨机器人浏览）。
 * 调用方：web/plugins/knowledge/KnowledgeView.tsx。
 * @param input 可选机器人 ID、父级 ID、分类、标签、关键词与静默开关。
 * @returns 规整后的知识库文档列表快照。
 */
export async function fetchKbDocs(input?: {
  readonly botId?: string;    /** 可选目标机器人 ID（传 'all' 拉取全部机器人知识库） */
  readonly parentId?: string; /** 可选父文档 ID 过滤条件 */
  readonly category?: string; /** 可选自定义分类名称过滤条件 */
  readonly tag?: string;      /** 可选语义标签过滤条件 */
  readonly q?: string;        /** 可选全文检索关键词 */
  readonly silent?: boolean;  /** 是否静默省略 HTTP 日志 */
}): Promise<mapTypes.KbDocsListResponse> {
  const params = new URLSearchParams();
  if (input !== undefined) {
    if (input.botId !== undefined && input.botId.trim().length > 0) {
      params.set('botId', input.botId.trim());
    }
    if (input.parentId !== undefined) {
      params.set('parentId', input.parentId.trim());
    }
    if (input.category !== undefined && input.category.trim().length > 0) {
      params.set('category', input.category.trim());
    }
    if (input.tag !== undefined && input.tag.trim().length > 0) {
      params.set('tag', formatUtils.normalizeTagText({ raw: input.tag }));
    }
    if (input.q !== undefined && input.q.trim().length > 0) {
      params.set('q', input.q.trim());
    }
  }
  const qs = params.toString();
  let path = './api/kb/docs';
  if (qs.length > 0) {
    path = `./api/kb/docs?${qs}`;
  }

  const raw = await httpBase.requestJson<Partial<mapTypes.KbDocsListResponse> & { readonly nodes?: unknown }>({
    path,
    reason: '拉取知识库文档列表与全部分类标签索引',
    silent: input !== undefined && input.silent === true,
  });
  const items: mapTypes.ThinkingNodeItem[] = [];
  let rawList: unknown = raw.items;
  if (!Array.isArray(rawList) && Array.isArray(raw.nodes)) {
    rawList = raw.nodes;
  }
  if (Array.isArray(rawList)) {
    for (const item of rawList as readonly unknown[]) {
      if (item !== undefined && typeof item === 'object' && item !== null) {
        items.push(normalizeThinkingNode({ raw: item }));
      }
    }
  }
  let vaultRelDir = '';
  if (typeof raw.vaultRelDir === 'string') {
    vaultRelDir = raw.vaultRelDir.trim();
  }
  let count = items.length;
  if (typeof raw.count === 'number' && Number.isFinite(raw.count)) {
    count = raw.count;
  }
  return {
    ok: raw.ok === true,
    count,
    vaultRelDir,
    categories: normalizeStringArray({ raw: raw.categories }),
    tags: formatUtils.normalizeTagList({ raw: raw.tags }),
    items,
  };
}

/**
 * 新建或更新知识库文档节点（POST ./api/kb/docs）。
 * 调用方：web/plugins/knowledge/*。
 * @param input 知识文档创建或局部更新载荷。
 * @returns 保存并规整后的知识文档节点。
 */
export async function upsertKbDoc(input: UpsertThinkingNodePayload): Promise<{
  readonly ok: boolean;                 /** 接口成功标记 */
  readonly doc: mapTypes.ThinkingNodeItem; /** 已落盘的知识文档快照 */
  readonly node: mapTypes.ThinkingNodeItem; /** 兼容 node 字段读取的同义引用 */
}> {
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly doc?: Partial<mapTypes.ThinkingNodeItem>;
    readonly node?: Partial<mapTypes.ThinkingNodeItem>;
    readonly item?: Partial<mapTypes.ThinkingNodeItem>;
  }>({
    path: './api/kb/docs',
    method: 'POST',
    body: input,
    reason: '新建或更新知识库文档内容、自定义分类、标签与子层级',
  });
  let rawDoc: Partial<mapTypes.ThinkingNodeItem> = {};
  if (res.doc !== undefined) {
    rawDoc = res.doc;
  }
  if (res.doc === undefined && res.node !== undefined) {
    rawDoc = res.node;
  }
  if (res.doc === undefined && res.node === undefined && res.item !== undefined) {
    rawDoc = res.item;
  }
  const normalized = normalizeThinkingNode({ raw: rawDoc });
  return { ok: res.ok === true, doc: normalized, node: normalized };
}

/**
 * 删除指定知识库文档及其全部子内容（DELETE ./api/kb/docs/:id）。
 * 调用方：web/plugins/knowledge/*。
 * @param input 待删除知识文档 ID。
 * @returns 已删除节点编号列表。
 */
export async function deleteKbDoc(input: {
  readonly id: string; /** 待删除知识文档 ID */
}): Promise<{
  readonly ok: boolean;                  /** 接口成功标记 */
  readonly deletedIds: readonly string[]; /** 已删除文档编号列表 */
}> {
  const cleanId = input.id.trim();
  const res = await httpBase.requestJson<{
    readonly ok?: boolean;
    readonly id?: string;
    readonly deletedIds?: readonly unknown[];
  }>({
    path: `./api/kb/docs/${encodeURIComponent(cleanId)}`,
    method: 'DELETE',
    reason: '删除知识库文档及级联清理子内容',
  });
  let deletedIds = normalizeStringArray({ raw: res.deletedIds });
  if (deletedIds.length === 0 && typeof res.id === 'string' && res.id.trim().length > 0) {
    deletedIds = [res.id.trim()];
  }
  if (deletedIds.length === 0 && cleanId.length > 0) {
    deletedIds = [cleanId];
  }
  return { ok: res.ok === true, deletedIds };
}
