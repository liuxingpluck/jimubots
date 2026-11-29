/**
 * 积木AI独立知识库存储引擎（`:30187`）：
 * 基于 `bun:sqlite` 原生 WAL + `FTS5` 全文检索虚表 + `<dataDir>/knowledge/docs/<docId>.md` 原子写盘，
 * 采用「DB 元数据 SSOT（409 乐观锁/标签/双链/路径指针与 SHA-256）+ 磁盘原子 `.md` 正文」双层架构：
 * 彻底隔离主服务 `jimubots.db`，遵循 `#762` 零运行期旧表迁移并严格兼容老库行内正文平滑读取，同时守卫 SEC-03 路径防穿越。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import * as kbMarkdownMod from '../../../src/plugins/knowledge/index.ts';
import * as crypto from 'node:crypto';

/** 知识库数据库 Schema 组件标识。 */
export const KB_SCHEMA_COMPONENT = 'knowledge';

/** 当前知识库数据库 Schema 版本号。 */
export const KB_SCHEMA_VERSION = 1;

export {
  BacklinkIndex,
  BacklinkIndexError,
  DEFAULT_MAX_GRAPH_EDGES,
  DEFAULT_MAX_GRAPH_NODES,
  DEFAULT_MAX_WIKILINKS_PER_DOC,
  HARD_MAX_GRAPH_EDGES,
  HARD_MAX_GRAPH_NODES,
  HARD_MAX_WIKILINKS_PER_DOC,
  KB_CONTENT_REFS_COMPONENT,
  KB_CONTENT_REFS_VERSION,
  KB_DOCS_SUBDIR,
  KB_LINKS_COMPONENT,
  KB_LINKS_TABLE,
  KB_LINKS_VERSION,
  KnowledgeMarkdownStorageError,
  MarkdownDocStore,
  TRIAD_URN_PATTERN,
  buildKbDocUrn,
  canAuthReadKnowledgeDoc,
  computeMarkdownSha256,
  escapeSqlLikePattern,
  parseMarkdownWikiLinks,
  parseTriadUrnSafe,
  validateSafeDocIdentifier,
  validateTriadUrn,
} from '../../../src/plugins/knowledge/index.ts';
export type {
  BacklinkDocSnapshot,
  CreateExplicitLinkInput,
  DeleteExplicitLinkInput,
  DocLinksQueryResult,
  KbContentIntegrityStatus,
  KbContentStorageMode,
  KbLinkEdgeRecord,
  MarkdownReadResult,
  MarkdownWriteResult,
  ParsedTriadUrn,
  ParsedWikiLink,
  ResolvedLinkItem,
  TriadEntityKind,
  UnresolvedLinkTarget,
} from '../../../src/plugins/knowledge/index.ts';

/** 合法文档类型集合。 */
export const KB_DOC_TYPES = ['markdown', 'canvas', 'tutorial'] as const;

/** 知识库文档类型枚举。 */
export type KbDocType = (typeof KB_DOC_TYPES)[number];

/** 合法文档状态集合。 */
export const KB_DOC_STATUSES = ['active', 'archived'] as const;

/** 知识库文档状态枚举。 */
export type KbDocStatus = (typeof KB_DOC_STATUSES)[number];

/** 关系图谱连线类型枚举。 */
export type KbGraphEdgeKind = 'wikilink' | 'canvas' | 'tag' | 'explicit';

/** 交互画布视口配置。 */
export interface KbCanvasViewport {
  readonly x: number;       /** 视口水平偏移量 */
  readonly y: number;       /** 视口垂直偏移量 */
  readonly zoom: number;    /** 视口缩放倍率 */
}

/** 交互画布节点定义（允许透传前端画布扩展字段）。 */
export interface KbCanvasNode {
  readonly id: string;                       /** 节点唯一标识 */
  readonly kind?: string;                    /** 节点类型（text / doc / step / card） */
  readonly x?: number;                       /** 节点横坐标 */
  readonly y?: number;                       /** 节点纵坐标 */
  readonly width?: number;                   /** 节点宽度 */
  readonly height?: number;                  /** 节点高度 */
  readonly label?: string;                   /** 节点显示标题 */
  readonly title?: string;                   /** 节点显示标题（前端画布字段） */
  readonly text?: string;                    /** 节点正文说明 */
  readonly docId?: string;                   /** 关联的知识库文档 ID */
  readonly linkedDocId?: string;             /** 关联的知识库文档 ID（前端画布字段） */
  readonly color?: string;                   /** 节点色标 */
  readonly [extraKey: string]: unknown;      /** 前端画布扩展属性 */
}

/** 交互画布连线定义（支持贝塞尔曲线与前端扩展字段）。 */
export interface KbCanvasEdge {
  readonly id: string;                       /** 连线唯一标识 */
  readonly source: string;                   /** 起点节点 ID */
  readonly target: string;                   /** 终点节点 ID */
  readonly label?: string;                   /** 连线标注文本 */
  readonly curve?: string;                   /** 曲线样式（bezier / straight / step） */
  readonly color?: string;                   /** 连线颜色 */
  readonly [extraKey: string]: unknown;      /** 前端连线扩展属性 */
}

/** 交互画布完整数据结构。 */
export interface KbCanvasData {
  readonly nodes: KbCanvasNode[];            /** 画布节点集合 */
  readonly edges: KbCanvasEdge[];            /** 画布连线集合 */
  readonly viewport?: KbCanvasViewport;      /** 可选画布视口状态 */
}

/** 文档反向链接条目。 */
export interface KbBacklinkItem {
  readonly id: string;            /** 引用来源文档 ID */
  readonly title: string;         /** 引用来源文档标题 */
  readonly docType: KbDocType;    /** 引用来源文档类型 */
}

/** 知识库文档完整记录。 */
export interface KbDocRecord {
  readonly id: string;                                                       /** 文档唯一 ID（格式 kb_<12hex>） */
  readonly title: string;                                                    /** 文档标题 */
  readonly docType: KbDocType;                                               /** 文档类型（markdown / canvas / tutorial） */
  readonly content: string;                                                  /** Markdown 正文或教程文字说明 */
  readonly canvas: KbCanvasData;                                             /** 交互画布结构数据 */
  readonly tags: string[];                                                   /** 规范化去重标签数组（不含前导 #） */
  readonly linksOut: string[];                                               /** 自动提取的对外双链目标与画布 docId 数组 */
  readonly pinned: boolean;                                                  /** 是否置顶 */
  readonly status: KbDocStatus;                                              /** 文档状态（active / archived） */
  readonly meta: Record<string, unknown>;                                    /** 扩展元信息对象 */
  readonly createdAt: number;                                                /** 创建毫秒时间戳 */
  readonly updatedAt: number;                                                /** 更新毫秒时间戳 */
  readonly contentStorage?: kbMarkdownMod.KbContentStorageMode;              /** 正文存储模式（disk_md / inline） */
  readonly contentPath?: string | null;                                      /** 磁盘 `.md` 相对路径指针（`docs/<docId>.md`） */
  readonly contentHash?: string | null;                                      /** 磁盘 `.md` SHA-256 摘要 */
  readonly contentIntegrity?: kbMarkdownMod.KbContentIntegrityStatus;        /** 正文摘要完整性核验结果 */
}

/** 知识库文档详情（附带实时计算的反向链接）。 */
export interface KbDocDetail extends KbDocRecord {
  readonly backlinks: KbBacklinkItem[];    /** 指向当前文档的反向链接列表 */
}

/** 文档列表检索结果项（附带命中文摘）。 */
export interface KbDocListItem extends KbDocRecord {
  readonly snippet: string;    /** 命中关键词上下文文摘 */
}

/** 创建文档入参。 */
export interface CreateKbDocInput {
  readonly title: string;                        /** 文档标题（必填非空） */
  readonly docType?: KbDocType;                  /** 文档类型（默认 markdown） */
  readonly content?: string;                     /** Markdown 正文或说明 */
  readonly canvas?: KbCanvasData;                /** 可选交互画布数据 */
  readonly tags?: readonly string[];             /** 可选标签数组（允许带 #，存库自动归一化） */
  readonly pinned?: boolean;                     /** 是否置顶（默认 false） */
  readonly status?: KbDocStatus;                 /** 文档状态（默认 active） */
  readonly meta?: Record<string, unknown>;       /** 可选扩展元数据 */
}

/** 查询单篇文档入参。 */
export interface GetKbDocInput {
  readonly id: string;                                                       /** 目标文档 ID */
  readonly strictIntegrity?: boolean;                                        /** 磁盘正文缺失或 SHA-256 校验失败时是否严格抛错 */
  readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean; /** 可选反向链接权限过滤回调 */
}

/** 单篇文档正文与 SHA-256 摘要对账报告。 */
export interface KbDocIntegrityReport {
  readonly ok: boolean;                                              /** 是否完全一致或属于合法旧版行内文档 */
  readonly id: string;                                               /** 文档主键 */
  readonly storageMode: kbMarkdownMod.KbContentStorageMode;          /** 存储模式（disk_md / inline） */
  readonly relativePath: string | null;                              /** 相对路径指针 */
  readonly expectedHash: string | null;                              /** DB 记录的期望 SHA-256 */
  readonly actualHash: string | null;                                /** 磁盘实测 SHA-256 */
  readonly bytes: number;                                            /** 字节大小 */
  readonly integrity: kbMarkdownMod.KbContentIntegrityStatus;        /** 完整性核验状态 */
  readonly message: string;                                          /** 可读诊断说明 */
}

/** 知识库健康统计快照（含双层存储分类计数）。 */
export interface KbStoreStats {
  readonly docCount: number;         /** 活跃文档总数 */
  readonly tagCount: number;         /** 活跃标签总数 */
  readonly diskDocCount: number;     /** 已落盘 `<dataDir>/knowledge/docs/*.md` 的文档数 */
  readonly inlineDocCount: number;   /** 行内或旧版未拆盘文档数 */
}

/** 局部更新文档入参。 */
export interface UpdateKbDocInput {
  readonly id: string;                                                       /** 目标文档 ID */
  readonly title?: string;                                                   /** 可选新标题 */
  readonly docType?: KbDocType;                                              /** 可选新文档类型 */
  readonly content?: string;                                                 /** 可选新正文 */
  readonly canvas?: KbCanvasData;                                            /** 可选新画布结构 */
  readonly tags?: readonly string[];                                         /** 可选新标签集合 */
  readonly pinned?: boolean;                                                 /** 可选新置顶标记 */
  readonly status?: KbDocStatus;                                             /** 可选新状态 */
  readonly meta?: Record<string, unknown>;                                   /** 可选新扩展元数据 */
  readonly expectedUpdatedAt?: number;                                       /** 可选乐观锁基准 updatedAt 毫秒时间戳（不一致时返 409 Conflict） */
  readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean; /** 可选反向链接权限过滤回调（含 409 冲突快照防泄露） */
}

/** 删除文档入参。 */
export interface DeleteKbDocInput {
  readonly id: string;    /** 待删除文档 ID */
}

/** 删除文档返回值。 */
export interface DeleteKbDocResult {
  readonly deleted: boolean;    /** 是否成功删除了记录 */
  readonly id: string;          /** 目标文档 ID */
}

/** 文档列表多维检索入参。 */
export interface ListKbDocsInput {
  readonly q?: string;                                                       /** 空格分词关键词（默认严格 AND 模糊检索） */
  readonly tags?: readonly string[];                                         /** 多标签过滤（严格 AND，不区分大小写） */
  readonly docType?: KbDocType;                                              /** 文档类型过滤 */
  readonly pinned?: boolean;                                                 /** 置顶状态过滤 */
  readonly status?: KbDocStatus | 'all';                                     /** 状态过滤（默认 active） */
  readonly limit?: number;                                                   /** 最大返回条数（默认 200） */
  readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean; /** 可选权限过滤回调 */
}

/** 标签频次统计条目。 */
export interface KbTagStat {
  readonly tag: string;      /** 规范化标签名（不含 #） */
  readonly count: number;    /** 在活跃文档中的出现次数 */
}

/** 图谱节点视图。 */
export interface KbGraphNode {
  readonly id: string;                                  /** 文档 ID 或外部跨实体 URN */
  readonly urn?: string;                                /** 标准三栏 URN（jimu://kb/<id> | jimu://ctlist/<id> | jimu://mem/<id>） */
  readonly entityKind?: kbMarkdownMod.TriadEntityKind;  /** 三栏实体类别（默认 kb；外部关联节点为 ctlist 或 mem） */
  readonly entityId?: string;                           /** 实体业务标识（文档 ID 或外部任务/记忆 ID） */
  readonly title: string;                               /** 节点展示标题 */
  readonly docType?: KbDocType;                         /** 文档类型（知识文档节点使用） */
  readonly tags: string[];                              /** 文档标签集合 */
  readonly pinned: boolean;                             /** 是否置顶 */
  readonly degree: number;                              /** 节点度数（关联边总数） */
  readonly excerpt?: string;                            /** 可选关联摘录片段 */
}

/** 图谱边视图。 */
export interface KbGraphEdge {
  readonly source: string;          /** 源文档 ID */
  readonly target: string;          /** 目标文档 ID */
  readonly kind: KbGraphEdgeKind;   /** 边类型（wikilink / canvas / explicit / tag） */
  readonly label: string;           /** 边展示标签 */
}

/** 关系图谱查询入参。 */
export interface GetKbGraphInput {
  readonly tag?: string;                                                     /** 可选按标签过滤子图 */
  readonly includeTagEdges?: boolean;                                        /** 是否补充稀疏同标签弱关联边（默认 true） */
  readonly maxNodes?: number;                                                /** 可选返回最大节点上限 */
  readonly maxEdges?: number;                                                /** 可选返回最大边上限 */
  readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean; /** 可选权限过滤回调 */
}

/** 关系图谱返回结构。 */
export interface KbGraphResult {
  readonly nodes: KbGraphNode[];    /** 图谱节点列表 */
  readonly edges: KbGraphEdge[];    /** 图谱连线列表 */
  readonly truncated?: boolean;     /** 是否因节点或边数触及上限发生截断 */
}

/** 全量导出 JSON 快照结构。 */
export interface KbExportSnapshot {
  readonly version: number;          /** 知识库 Schema 版本号 */
  readonly exportedAt: number;       /** 导出毫秒时间戳 */
  readonly docCount: number;         /** 导出文档总数 */
  readonly tagCount: number;         /** 活跃标签总数 */
  readonly tags: KbTagStat[];        /** 活跃标签统计列表 */
  readonly docs: KbDocRecord[];      /** 全量文档明细列表 */
}

/** 标准对外记忆检索入参。 */
export interface SearchKbMemoryInput {
  readonly query: string;                                                    /** 检索关键词（支持中英文空格分词 AND） */
  readonly tags?: readonly string[];                                         /** 可选标签严格 AND 过滤 */
  readonly limit?: number;                                                   /** 最大返回条数（默认 20） */
  readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean; /** 可选文档可读权限过滤回调 */
}

/** 标准对外记忆检索单条命中结构。 */
export interface KbMemoryHit {
  readonly docId: string;         /** 文档 ID */
  readonly title: string;         /** 文档标题 */
  readonly snippet: string;       /** 命中文摘 */
  readonly tags: string[];        /** 文档标签集合 */
  readonly docType: KbDocType;    /** 文档类型 */
  readonly updatedAt: number;     /** 最近更新毫秒时间戳 */
}

/** 标准对外记忆检索返回结果。 */
export interface SearchKbMemoryResult {
  readonly query: string;          /** 归一化检索词 */
  readonly total: number;          /** 命中条数 */
  readonly items: KbMemoryHit[];   /** 结构化记忆命中列表 */
}

/** 知识库存储引擎构造参数。 */
export interface KnowledgeStoreOptions {
  readonly dataDir: string;    /** 数据根目录（实际落盘至 `<dataDir>/knowledge/kb.db`） */
}

/** 数据库原始 `kb_docs` 行结构。 */
interface RawKbDocRow {
  readonly id: string;              /** 主键 ID */
  readonly title: string;           /** 标题 */
  readonly doc_type: string;        /** 文档类型列 */
  readonly content: string;         /** 正文列 */
  readonly canvas_json: string;     /** 画布 JSON 文本 */
  readonly tags_json: string;       /** 标签 JSON 数组文本 */
  readonly links_out_json: string;  /** 外链 JSON 数组文本 */
  readonly pinned: number;          /** 置顶标记（0 或 1） */
  readonly status: string;          /** 状态列 */
  readonly meta_json: string;       /** 扩展元数据 JSON 文本 */
  readonly created_at: number;      /** 创建时间戳 */
  readonly updated_at: number;      /** 更新时间戳 */
}

/** 存储层输入校验或并发冲突错误（附带建议 HTTP 状态码、错误码与可选冲突快照）。 */
export class KnowledgeStoreError extends Error {
  readonly statusCode: number;            /** 建议 HTTP 状态码 */
  readonly code: string;                  /** 结构化错误编码 */
  readonly currentUpdatedAt?: number;     /** 409 冲突时服务端当前最新 updatedAt 毫秒时间戳 */
  readonly currentDoc?: KbDocDetail;      /** 409 冲突时服务端当前最新文档快照 */

  /**
   * 构造存储层业务校验或乐观锁冲突异常。
   * @param statusCode 建议 HTTP 状态码。
   * @param code 结构化错误编码。
   * @param message 中文错误说明。
   * @param conflictMeta 可选并发冲突时的最新时间戳与文档快照。
   */
  constructor(
    statusCode: number,
    code: string,
    message: string,
    conflictMeta?: {
      readonly currentUpdatedAt?: number;
      readonly currentDoc?: KbDocDetail;
    },
  ) {
    super(message);
    this.name = 'KnowledgeStoreError';
    this.statusCode = statusCode;
    this.code = code;
    this.currentUpdatedAt = conflictMeta?.currentUpdatedAt;
    this.currentDoc = conflictMeta?.currentDoc;
  }
}

/** 单个标签在图谱中生成稀疏弱关联链的最大文档阈值（防止高热标签产生垃圾全连接边）。 */
const MAX_TAG_CHAIN_GROUP_SIZE = 16;

/** CJK 字符检测正则（用于触发中英文子串精确回退检索）。 */
const CJK_CHAR_PATTERN = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u;

/**
 * 校验并规范化文档类型枚举。
 * @param rawDocType 原始文档类型文本。
 * @returns 合法文档类型。
 */
export function normalizeDocType(rawDocType: unknown): KbDocType {
  if (rawDocType === undefined) return 'markdown';
  if (rawDocType === 'markdown' || rawDocType === 'canvas' || rawDocType === 'tutorial') {
    return rawDocType;
  }

  throw new KnowledgeStoreError(400, 'BAD_DOC_TYPE', `不支持的文档类型：${String(rawDocType)}`);
}

/**
 * 校验并规范化文档状态枚举。
 * @param rawStatus 原始状态文本。
 * @returns 合法文档状态。
 */
export function normalizeDocStatus(rawStatus: unknown): KbDocStatus {
  if (rawStatus === undefined) return 'active';
  if (rawStatus === 'active' || rawStatus === 'archived') return rawStatus;

  throw new KnowledgeStoreError(400, 'BAD_STATUS', `不支持的文档状态：${String(rawStatus)}`);
}

/**
 * 规范化单个标签文本（去首尾空白并剥离前导 `#`）。
 * @param rawTag 原始标签字符串。
 * @returns 清洗后的标签文本（可能为空串）。
 */
export function normalizeSingleTag(rawTag: string): string {
  return rawTag.trim().replace(/^#+/u, '').trim();
}

/**
 * 规范化并按大小写无关去重标签列表（支持普通标签与 `#属性.值` 枚举标签，存时不带 `#`）。
 * @param rawTags 原始标签数组。
 * @returns 规范化去重后的标签数组。
 */
export function normalizeTagList(rawTags: readonly string[] | undefined): string[] {
  if (rawTags === undefined || rawTags.length === 0) return [];

  const seenLowerTags = new Set<string>();
  const normalizedTags: string[] = [];
  for (const rawTag of rawTags) {
    if (typeof rawTag !== 'string') continue;

    const cleanTag = normalizeSingleTag(rawTag);
    if (cleanTag.length === 0) continue;

    const lowerTag = cleanTag.toLowerCase();
    if (seenLowerTags.has(lowerTag)) continue;

    seenLowerTags.add(lowerTag);
    normalizedTags.push(cleanTag);
  }
  return normalizedTags;
}

/**
 * 校验并规范化交互画布结构（保留全部节点与连线前端扩展字段）。
 * @param rawCanvas 原始画布对象。
 * @returns 规范化画布数据。
 */
export function normalizeCanvasData(rawCanvas: unknown): KbCanvasData {
  if (rawCanvas === undefined || rawCanvas === null) {
    return { nodes: [], edges: [] };
  }
  if (typeof rawCanvas !== 'object' || Array.isArray(rawCanvas)) {
    throw new KnowledgeStoreError(400, 'BAD_CANVAS', 'canvas 字段必须为对象结构');
  }

  const canvasObj = rawCanvas as Record<string, unknown>;
  const normalizedNodes: KbCanvasNode[] = [];
  if (Array.isArray(canvasObj.nodes)) {
    for (const candidateNode of canvasObj.nodes) {
      if (typeof candidateNode !== 'object' || candidateNode === null || Array.isArray(candidateNode)) {
        continue;
      }
      const nodeRecord = candidateNode as Record<string, unknown>;
      if (typeof nodeRecord.id !== 'string' || nodeRecord.id.trim().length === 0) continue;

      normalizedNodes.push({ ...nodeRecord, id: nodeRecord.id.trim() });
    }
  }

  const normalizedEdges: KbCanvasEdge[] = [];
  if (Array.isArray(canvasObj.edges)) {
    for (const candidateEdge of canvasObj.edges) {
      if (typeof candidateEdge !== 'object' || candidateEdge === null || Array.isArray(candidateEdge)) {
        continue;
      }
      const edgeRecord = candidateEdge as Record<string, unknown>;
      if (typeof edgeRecord.id !== 'string' || edgeRecord.id.trim().length === 0) continue;
      if (typeof edgeRecord.source !== 'string' || edgeRecord.source.trim().length === 0) continue;
      if (typeof edgeRecord.target !== 'string' || edgeRecord.target.trim().length === 0) continue;

      normalizedEdges.push({
        ...edgeRecord,
        id: edgeRecord.id.trim(),
        source: edgeRecord.source.trim(),
        target: edgeRecord.target.trim(),
      });
    }
  }

  let normalizedViewport: KbCanvasViewport | undefined;
  const rawViewport = canvasObj.viewport;
  if (typeof rawViewport === 'object' && rawViewport !== null && !Array.isArray(rawViewport)) {
    const vpRecord = rawViewport as Record<string, unknown>;
    if (
      typeof vpRecord.x === 'number'
      && Number.isFinite(vpRecord.x)
      && typeof vpRecord.y === 'number'
      && Number.isFinite(vpRecord.y)
      && typeof vpRecord.zoom === 'number'
      && Number.isFinite(vpRecord.zoom)
    ) {
      normalizedViewport = { x: vpRecord.x, y: vpRecord.y, zoom: vpRecord.zoom };
    }
  }

  if (normalizedViewport !== undefined) {
    return {
      nodes: normalizedNodes,
      edges: normalizedEdges,
      viewport: normalizedViewport,
    };
  }
  return {
    nodes: normalizedNodes,
    edges: normalizedEdges,
  };
}

/**
 * 校验并规范化文档扩展元信息对象。
 * @param rawMeta 原始元信息输入。
 * @returns 干净的键值对象。
 */
function normalizeMetaObject(rawMeta: unknown): Record<string, unknown> {
  if (rawMeta === undefined || rawMeta === null) return {};
  if (typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    throw new KnowledgeStoreError(400, 'BAD_META', 'meta 字段必须为纯对象');
  }
  return { ...(rawMeta as Record<string, unknown>) };
}

/**
 * 从 Markdown 正文提取 `[[双链]]` 目标名数组（严格跳过围栏代码块与行内代码，支持 `[[目标|别名]]` 与 `[[目标#小节]]`）。
 * @param content 文档正文内容。
 * @returns 去重后的双链目标数组。
 */
function extractContentWikiLinks(content: string): string[] {
  if (content.length === 0) return [];

  const parsedLinks = kbMarkdownMod.parseMarkdownWikiLinks({ content });
  const seenTargets = new Set<string>();
  const extractedTargets: string[] = [];
  for (const linkItem of parsedLinks) {
    if (seenTargets.has(linkItem.rawTarget)) continue;
    seenTargets.add(linkItem.rawTarget);
    extractedTargets.push(linkItem.rawTarget);
  }
  return extractedTargets;
}

/**
 * 提取画布节点引用的知识库文档 ID 列表（去重）。
 * @param canvas 画布结构数据。
 * @returns 去重后的文档 ID 数组。
 */
function extractCanvasNodeDocIds(canvas: KbCanvasData | undefined): string[] {
  if (canvas === undefined || !Array.isArray(canvas.nodes)) return [];

  const seenIds = new Set<string>();
  const docIds: string[] = [];
  for (const canvasNode of canvas.nodes) {
    let rawLinkedId = '';
    if (typeof canvasNode.linkedDocId === 'string') {
      rawLinkedId = canvasNode.linkedDocId.trim();
    }
    if (rawLinkedId.length === 0 && typeof canvasNode.docId === 'string') {
      rawLinkedId = canvasNode.docId.trim();
    }
    if (rawLinkedId.length === 0 || seenIds.has(rawLinkedId)) continue;

    seenIds.add(rawLinkedId);
    docIds.push(rawLinkedId);
  }
  return docIds;
}

/**
 * 解析文档正文 `[[目标名]]`（支持 `[[目标|别名]]` 提取左侧目标）与画布节点关联的 `docId`，去重返回。
 * @param content 文档正文内容。
 * @param canvas 可选交互画布数据。
 * @returns 去重后的外链目标列表。
 */
export function extractWikiLinks(content: string, canvas?: KbCanvasData): string[] {
  const seenLinks = new Set<string>();
  const combinedLinks: string[] = [];

  for (const contentTarget of extractContentWikiLinks(content)) {
    if (seenLinks.has(contentTarget)) continue;

    seenLinks.add(contentTarget);
    combinedLinks.push(contentTarget);
  }

  if (canvas !== undefined && Array.isArray(canvas.nodes)) {
    for (const canvasNode of canvas.nodes) {
      let rawLinkedId = '';
      if (typeof canvasNode.linkedDocId === 'string') {
        rawLinkedId = canvasNode.linkedDocId.trim();
      }
      if (rawLinkedId.length === 0 && typeof canvasNode.docId === 'string') {
        rawLinkedId = canvasNode.docId.trim();
      }
      if (rawLinkedId.length === 0 || seenLinks.has(rawLinkedId)) continue;

      seenLinks.add(rawLinkedId);
      combinedLinks.push(rawLinkedId);
    }
  }

  return combinedLinks;
}

/**
 * 生成格式为 `kb_<12hex>` 的随机文档 ID。
 * @returns 唯一文档主键字符串。
 */
function createDocId(): string {
  return `kb_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 将 SQLite `LIKE` 特殊通配符（`%`、`_`、`\`）转义，防止模式注入。
 * @param rawKeyword 原始关键词。
 * @returns 转义后的 LIKE 模糊匹配模式串。
 */
function buildEscapedLikePattern(rawKeyword: string): string {
  const escapedText = rawKeyword
    .toLowerCase()
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
  return `%${escapedText}%`;
}

/**
 * 将空格分词的检索关键词构造成安全的 FTS5 严格 AND 查询表达式。
 * @param searchKeywords 非空关键词数组。
 * @returns FTS5 `MATCH` 表达式；无有效词元时返回 undefined。
 */
function buildFtsMatchExpression(searchKeywords: readonly string[]): string | undefined {
  const ftsClauses: string[] = [];
  for (const keyword of searchKeywords) {
    const cleanedToken = keyword.replaceAll('"', '').trim();
    if (cleanedToken.length === 0) continue;

    ftsClauses.push(`"${cleanedToken}"*`);
  }
  if (ftsClauses.length === 0) return undefined;

  return ftsClauses.join(' AND ');
}

/**
 * 生成命中文摘：优先在正文围绕首个命中关键词截取上下文窗口，无关键词时返回正文首段摘要。
 * @param docRecord 文档记录。
 * @param searchKeywords 检索关键词数组。
 * @returns 紧凑单行文摘文本。
 */
function buildDocSnippet(docRecord: KbDocRecord, searchKeywords: readonly string[]): string {
  const compactContent = docRecord.content.replace(/\s+/gu, ' ').trim();
  let baseText = docRecord.title;
  if (compactContent.length > 0) {
    baseText = compactContent;
  }
  const maxSnippetLength = 160;
  if (baseText.length === 0) return '';

  if (searchKeywords.length === 0) {
    if (baseText.length <= maxSnippetLength) return baseText;

    return `${baseText.slice(0, maxSnippetLength)}...`;
  }

  const lowerContent = baseText.toLowerCase();
  let bestHitIndex = -1;
  for (const keyword of searchKeywords) {
    const foundIndex = lowerContent.indexOf(keyword.toLowerCase());
    if (foundIndex < 0) continue;
    if (bestHitIndex < 0 || foundIndex < bestHitIndex) {
      bestHitIndex = foundIndex;
    }
  }

  if (bestHitIndex < 0) {
    if (baseText.length <= maxSnippetLength) return baseText;

    return `${baseText.slice(0, maxSnippetLength)}...`;
  }

  const windowStart = Math.max(0, bestHitIndex - 36);
  const windowEnd = Math.min(baseText.length, windowStart + maxSnippetLength);
  let snippetText = baseText.slice(windowStart, windowEnd);
  if (windowStart > 0) {
    snippetText = `...${snippetText}`;
  }
  if (windowEnd < baseText.length) {
    snippetText = `${snippetText}...`;
  }
  return snippetText;
}

/**
 * 安全反序列化 JSON 数组为字符串列表。
 * @param rawJson 数据库 JSON 字符串。
 * @returns 字符串数组。
 */
function parseStringArrayJson(rawJson: string): string[] {
  try {
    const parsedValue: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsedValue)) return [];

    const stringValues: string[] = [];
    for (const candidateItem of parsedValue) {
      if (typeof candidateItem === 'string') {
        stringValues.push(candidateItem);
      }
    }
    return stringValues;
  } catch {
    return [];
  }
}

/**
 * 安全反序列化 JSON 文本为画布数据结构。
 * @param rawJson 数据库画布 JSON 字符串。
 * @returns 规范化画布数据。
 */
function parseCanvasJson(rawJson: string): KbCanvasData {
  try {
    const parsedValue: unknown = JSON.parse(rawJson);
    return normalizeCanvasData(parsedValue);
  } catch {
    return { nodes: [], edges: [] };
  }
}

/**
 * 安全反序列化 JSON 文本为元信息对象。
 * @param rawJson 数据库元信息 JSON 字符串。
 * @returns 键值对象。
 */
function parseMetaJson(rawJson: string): Record<string, unknown> {
  try {
    const parsedValue: unknown = JSON.parse(rawJson);
    if (typeof parsedValue !== 'object' || parsedValue === null || Array.isArray(parsedValue)) {
      return {};
    }
    return parsedValue as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 将数据库原始 `kb_docs` 行对象转换为强类型 `KbDocRecord`。
 * @param rawRow SQLite 查询原始行。
 * @returns 强类型文档记录。
 */
function mapRawRowToDocRecord(rawRow: RawKbDocRow): KbDocRecord {
  let resolvedDocType: KbDocType = 'markdown';
  if (rawRow.doc_type === 'canvas' || rawRow.doc_type === 'tutorial') {
    resolvedDocType = rawRow.doc_type;
  }

  let resolvedStatus: KbDocStatus = 'active';
  if (rawRow.status === 'archived') {
    resolvedStatus = 'archived';
  }

  return {
    id: rawRow.id,
    title: rawRow.title,
    docType: resolvedDocType,
    content: rawRow.content,
    canvas: parseCanvasJson(rawRow.canvas_json),
    tags: parseStringArrayJson(rawRow.tags_json),
    linksOut: parseStringArrayJson(rawRow.links_out_json),
    pinned: rawRow.pinned === 1,
    status: resolvedStatus,
    meta: parseMetaJson(rawRow.meta_json),
    createdAt: rawRow.created_at,
    updatedAt: rawRow.updated_at,
  };
}

/**
 * 判断文档标签集合是否满足多标签严格 AND（不区分大小写）。
 * @param docTags 文档已存标签数组。
 * @param requiredLowerTags 归一化小写必填标签集合。
 * @returns 全部命中返回 true。
 */
function matchesAllRequiredTags(docTags: readonly string[], requiredLowerTags: readonly string[]): boolean {
  if (requiredLowerTags.length === 0) return true;

  const docLowerTagSet = new Set<string>();
  for (const existingTag of docTags) {
    docLowerTagSet.add(existingTag.toLowerCase());
  }

  for (const requiredTag of requiredLowerTags) {
    if (!docLowerTagSet.has(requiredTag)) return false;
  }
  return true;
}

/** 数据库原始 `kb_content_refs` 正文指针行结构。 */
interface RawKbContentRefRow {
  readonly doc_id: string;           /** 关联文档主键 ID */
  readonly relative_path: string;    /** 相对 `<dataDir>/knowledge` 的磁盘路径指针 */
  readonly content_hash: string;     /** SHA-256 十六进制摘要 */
  readonly bytes: number;            /** 正文 UTF-8 字节长度 */
  readonly storage_mode: string;     /** 存储模式（disk_md / inline） */
  readonly updated_at: number;       /** 最近落盘毫秒时间戳 */
}

/**
 * 积木AI独立知识库存储引擎类（独立 SQLite SSOT 元数据 + `<dataDir>/knowledge/docs/<docId>.md` 原子写盘）。
 */
export class KnowledgeStore {
  private readonly dbFilePath: string;                     /** 知识库 SQLite 物理文件路径 */
  private readonly mdStore: kbMarkdownMod.MarkdownDocStore;/** 磁盘原子 `.md` 正文仓储 */
  private readonly dbClient: sqlite.Database;              /** 底层 bun:sqlite 连接实例 */
  private readonly backlinkIndex: kbMarkdownMod.BacklinkIndex; /** 独立 `kb_links` 双向链接与 URN 边索引引擎 */
  private lazyBacklinkChecked = false;                     /** 是否已执行过惰性全量建索引检查 */
  private closed = false;                                  /** 连接是否已关闭标记 */

  /**
   * 初始化独立知识库存储引擎，自动创建 `<dataDir>/knowledge/kb.db` 与 `docs/` 目录，并执行 `#762` Schema 版本守卫。
   * @param options 存储引擎构造配置（包含数据根目录）。
   */
  constructor(options: KnowledgeStoreOptions) {
    const resolvedDataDir = path.resolve(options.dataDir);
    const knowledgeDir = path.join(resolvedDataDir, 'knowledge');
    fs.mkdirSync(knowledgeDir, { recursive: true });
    this.mdStore = new kbMarkdownMod.MarkdownDocStore({ dataDir: resolvedDataDir });
    this.dbFilePath = path.join(knowledgeDir, 'kb.db');
    this.dbClient = new sqlite.Database(this.dbFilePath, { create: true });
    this.backlinkIndex = new kbMarkdownMod.BacklinkIndex({
      sql: this.createLinksSqlAdapter(),
    });
    try {
      this.dbClient.exec('PRAGMA journal_mode = WAL;');
      this.dbClient.exec('PRAGMA busy_timeout = 5000;');
      this.dbClient.exec('PRAGMA synchronous = NORMAL;');
      this.dbClient.exec('PRAGMA foreign_keys = ON;');
      this.ensureSchemaInitialized();
    } catch (initError: unknown) {
      this.closed = true;
      try {
        this.dbClient.close(true);
      } catch {
        //G Fail-Fast 初始化失败时确保释放底层 SQLite 句柄（防 Windows EBUSY 残留锁）。
      }
      throw initError;
    }
  }

  /**
   * 构造供 `BacklinkIndex` 使用的轻量 SQL 适配器（每条语句即时 finalize，防 Windows EBUSY）。
   * @returns `KbLinksSqlAdapter` 实现对象。
   */
  private createLinksSqlAdapter(): kbMarkdownMod.KbLinksSqlAdapter {
    return {
      exec: (sqlText: string): void => {
        this.dbClient.exec(sqlText);
      },
      get: <TRow>(sqlText: string, params: readonly unknown[] = []): TRow | null => {
        return this.stmtGet<TRow>(sqlText, ...(params as sqlite.SQLQueryBindings[]));
      },
      all: <TRow>(sqlText: string, params: readonly unknown[] = []): TRow[] => {
        return this.stmtAll<TRow>(sqlText, ...(params as sqlite.SQLQueryBindings[]));
      },
      run: (sqlText: string, params: readonly unknown[] = []): { readonly changes: number } => {
        const res = this.stmtRun(sqlText, ...(params as sqlite.SQLQueryBindings[]));
        return { changes: res.changes };
      },
      transaction: <TResult>(fn: () => TResult): TResult => {
        const tx = this.dbClient.transaction(fn);
        return tx();
      },
    };
  }

  /**
   * 获取底层双向链接索引引擎实例。
   * @returns `BacklinkIndex` 实例。
   */
  getBacklinkIndex(): kbMarkdownMod.BacklinkIndex {
    return this.backlinkIndex;
  }

  /**
   * 获取知识库物理数据库文件路径。
   * @returns `kb.db` 绝对路径。
   */
  getDbFilePath(): string {
    return this.dbFilePath;
  }

  /**
   * 获取知识库磁盘 Markdown 正文根目录路径（`<dataDir>/knowledge/docs`）。
   * @returns `docs` 目录绝对路径。
   */
  getDocsDirPath(): string {
    return this.mdStore.getDocsDirPath();
  }

  /**
   * 判断数据库连接是否已关闭。
   * @returns 已关闭返回 true。
   */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * 优雅刷盘 WAL 并关闭 SQLite 连接句柄（所有预编译语句均已即时 finalize，强制无泄漏关库防 Windows EBUSY）。
   */
  close(): void {
    if (this.closed) return;

    this.closed = true;
    try {
      this.dbClient.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      //G 关闭阶段忽略只读或并发检查点告警，确保底层连接释放。
    }
    this.dbClient.close(true);
  }

  /**
   * 编译执行单行查询并立即 `finalize()` 释放底层 SQLite 句柄（防 Windows `close(true)` / 删目录遇 `EBUSY`）。
   * @param sqlText SQL 查询语句。
   * @param params 位置绑定参数列表。
   * @returns 命中首行或 null。
   */
  private stmtGet<TRow>(sqlText: string, ...params: sqlite.SQLQueryBindings[]): TRow | null {
    const stmt = this.dbClient.prepare<TRow, sqlite.SQLQueryBindings[]>(sqlText);
    try {
      return stmt.get(...params);
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 编译执行多行查询并立即 `finalize()` 释放底层 SQLite 句柄。
   * @param sqlText SQL 查询语句。
   * @param params 位置绑定参数列表。
   * @returns 查询行数组。
   */
  private stmtAll<TRow>(sqlText: string, ...params: sqlite.SQLQueryBindings[]): TRow[] {
    const stmt = this.dbClient.prepare<TRow, sqlite.SQLQueryBindings[]>(sqlText);
    try {
      return stmt.all(...params);
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 编译执行写操作语句并立即 `finalize()` 释放底层 SQLite 句柄。
   * @param sqlText SQL 写入/更新/删除语句。
   * @param params 位置绑定参数列表。
   * @returns SQLite 变更行数与 lastInsertRowid。
   */
  private stmtRun(sqlText: string, ...params: sqlite.SQLQueryBindings[]): sqlite.Changes {
    const stmt = this.dbClient.prepare<unknown, sqlite.SQLQueryBindings[]>(sqlText);
    try {
      return stmt.run(...params);
    } finally {
      stmt.finalize();
    }
  }

  /**
   * 建表与 `#762` Schema 版本守卫：
   * - 全新空库：建最新版 `kb_docs` + `kb_docs_fts` + `kb_content_refs` 并记录版本；
   * - 已有 v1 旧库：严禁改动 `kb_docs` 列定义，仅验证 `knowledge` 版本后安全增量补建独立新表 `kb_content_refs`；
   * - 缺失或版本不匹配时立即 Fail-Fast 拒绝自动改造。
   */
  private ensureSchemaInitialized(): void {
    const existingDocsTable = this.stmtGet<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kb_docs';",
    );

    const existingVersionTable = this.stmtGet<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kb_schema_version';",
    );

    if (existingDocsTable !== null) {
      if (existingVersionTable === null) {
        throw new KnowledgeStoreError(
          500,
          'SCHEMA_VERSION_MISSING',
          '知识库数据库缺失 kb_schema_version 版本表，拒绝自动修改旧库',
        );
      }

      const versionRow = this.stmtGet<{ version: number }>(
        'SELECT version FROM kb_schema_version WHERE component = ?;',
        KB_SCHEMA_COMPONENT,
      );

      if (versionRow === null || versionRow.version !== KB_SCHEMA_VERSION) {
        let foundVersion = 'missing';
        if (versionRow !== null) {
          foundVersion = String(versionRow.version);
        }
        throw new KnowledgeStoreError(
          500,
          'SCHEMA_VERSION_MISMATCH',
          `知识库 Schema 版本不匹配（期望 ${String(KB_SCHEMA_VERSION)}，实际 ${foundVersion}）`,
        );
      }

      this.ensureContentRefsTableInitialized();
      this.backlinkIndex.ensureSchema();
      return;
    }

    //M 全新空库：一次性事务建立完整表结构、索引、FTS5 虚表、磁盘指针表与版本记录。
    const initSchemaTx = this.dbClient.transaction(() => {
      this.dbClient.exec(`
        CREATE TABLE IF NOT EXISTS kb_schema_version (
          component TEXT PRIMARY KEY,
          version INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kb_docs (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          doc_type TEXT NOT NULL DEFAULT 'markdown',
          content TEXT NOT NULL DEFAULT '',
          canvas_json TEXT NOT NULL DEFAULT '{}',
          tags_json TEXT NOT NULL DEFAULT '[]',
          links_out_json TEXT NOT NULL DEFAULT '[]',
          pinned INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active',
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_docs_type_status
          ON kb_docs (doc_type, status, updated_at);

        CREATE INDEX IF NOT EXISTS idx_kb_docs_pinned_updated
          ON kb_docs (pinned, updated_at);

        CREATE VIRTUAL TABLE IF NOT EXISTS kb_docs_fts
          USING fts5(doc_id UNINDEXED, title, content, tags_text);

        CREATE TABLE IF NOT EXISTS kb_content_refs (
          doc_id TEXT PRIMARY KEY,
          relative_path TEXT NOT NULL UNIQUE,
          content_hash TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          storage_mode TEXT NOT NULL DEFAULT 'disk_md',
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_content_refs_mode_updated
          ON kb_content_refs (storage_mode, updated_at);
      `);

      const initTs = Date.now();
      this.stmtRun(
        `INSERT OR REPLACE INTO kb_schema_version (component, version, updated_at)
         VALUES (?, ?, ?);`,
        KB_SCHEMA_COMPONENT,
        KB_SCHEMA_VERSION,
        initTs,
      );
      this.stmtRun(
        `INSERT OR REPLACE INTO kb_schema_version (component, version, updated_at)
         VALUES (?, ?, ?);`,
        kbMarkdownMod.KB_CONTENT_REFS_COMPONENT,
        kbMarkdownMod.KB_CONTENT_REFS_VERSION,
        initTs,
      );
    });
    initSchemaTx();
    this.backlinkIndex.ensureSchema();
  }

  /**
   * 确保独立正文路径指针组件表 `kb_content_refs` 就绪（遵循 `#762` 新增组件规则，绝不动旧表结构）。
   */
  private ensureContentRefsTableInitialized(): void {
    const existingRefsTable = this.stmtGet<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kb_content_refs';",
    );

    const refsVersionRow = this.stmtGet<{ version: number }>(
      'SELECT version FROM kb_schema_version WHERE component = ?;',
      kbMarkdownMod.KB_CONTENT_REFS_COMPONENT,
    );

    if (existingRefsTable !== null) {
      if (refsVersionRow === null || refsVersionRow.version !== kbMarkdownMod.KB_CONTENT_REFS_VERSION) {
        let actualRefVer = 'missing';
        if (refsVersionRow !== null) {
          actualRefVer = String(refsVersionRow.version);
        }
        throw new KnowledgeStoreError(
          500,
          'SCHEMA_VERSION_MISMATCH',
          `知识库正文指针组件 Schema 版本不匹配（期望 ${String(kbMarkdownMod.KB_CONTENT_REFS_VERSION)}，实际 ${actualRefVer}）`,
        );
      }
      return;
    }

    if (refsVersionRow !== null && refsVersionRow.version !== kbMarkdownMod.KB_CONTENT_REFS_VERSION) {
      throw new KnowledgeStoreError(
        500,
        'SCHEMA_VERSION_MISMATCH',
        `知识库正文指针组件版本记录冲突（实际 ${String(refsVersionRow.version)}）`,
      );
    }

    const createRefsTx = this.dbClient.transaction(() => {
      this.dbClient.exec(`
        CREATE TABLE IF NOT EXISTS kb_content_refs (
          doc_id TEXT PRIMARY KEY,
          relative_path TEXT NOT NULL UNIQUE,
          content_hash TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          storage_mode TEXT NOT NULL DEFAULT 'disk_md',
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_content_refs_mode_updated
          ON kb_content_refs (storage_mode, updated_at);
      `);
      this.stmtRun(
        `INSERT OR REPLACE INTO kb_schema_version (component, version, updated_at)
         VALUES (?, ?, ?);`,
        kbMarkdownMod.KB_CONTENT_REFS_COMPONENT,
        kbMarkdownMod.KB_CONTENT_REFS_VERSION,
        Date.now(),
      );
    });
    createRefsTx();
  }

  /**
   * 统计活跃文档数、活跃标签数及双层正文落盘分布计数（供健康探针快速返回）。
   * @returns 文档数、标签数与磁盘/行内存储统计。
   */
  getStats(): KbStoreStats {
    const countRow = this.stmtGet<{ total: number }>(
      "SELECT COUNT(*) AS total FROM kb_docs WHERE status = 'active';",
    );
    let docCount = 0;
    if (countRow !== null) {
      docCount = countRow.total;
    }

    const diskCountRow = this.stmtGet<{ total: number }>(
      `SELECT COUNT(*) AS total
       FROM kb_docs AS d
       JOIN kb_content_refs AS r ON r.doc_id = d.id
       WHERE d.status = 'active' AND r.storage_mode = 'disk_md';`,
    );
    let diskDocCount = 0;
    if (diskCountRow !== null) {
      diskDocCount = diskCountRow.total;
    }

    const activeTags = this.listTags();
    return {
      docCount,
      tagCount: activeTags.length,
      diskDocCount,
      inlineDocCount: Math.max(0, docCount - diskDocCount),
    };
  }

  /**
   * 新建知识库文档：DB 元数据作为 SSOT，Markdown 正文原子写入 `<dataDir>/knowledge/docs/<docId>.md` 并在同事务提交指针与 SHA-256。
   * @param input 文档创建入参对象。
   * @returns 创建完成后的文档详情（含反向链接及摘要元数据）。
   */
  createDoc(input: CreateKbDocInput): KbDocDetail {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      throw new KnowledgeStoreError(400, 'BAD_TITLE', '文档标题 title 不能为空');
    }

    const cleanTitle = input.title.trim();
    const docType = normalizeDocType(input.docType);
    let content = '';
    if (typeof input.content === 'string') {
      content = input.content;
    }
    const canvas = normalizeCanvasData(input.canvas);
    const tags = normalizeTagList(input.tags);
    const linksOut = extractWikiLinks(content, canvas);
    let pinnedFlag = 0;
    if (input.pinned === true) {
      pinnedFlag = 1;
    }
    const status = normalizeDocStatus(input.status);
    const meta = normalizeMetaObject(input.meta);
    const nowTs = Date.now();
    const docId = createDocId();
    const shouldUseDiskMd = docType === 'markdown' || content.length > 0;
    let contentStorage: kbMarkdownMod.KbContentStorageMode = 'inline';
    let contentPath: string | null = null;
    let contentHash: string | null = null;
    let contentIntegrity: kbMarkdownMod.KbContentIntegrityStatus = 'inline_legacy';

    const insertTx = this.dbClient.transaction(() => {
      let storedDbContent = content;
      if (shouldUseDiskMd) {
        storedDbContent = '';
      }

      this.stmtRun(
        `INSERT INTO kb_docs (
           id, title, doc_type, content, canvas_json, tags_json, links_out_json,
           pinned, status, meta_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        docId,
        cleanTitle,
        docType,
        storedDbContent,
        JSON.stringify(canvas),
        JSON.stringify(tags),
        JSON.stringify(linksOut),
        pinnedFlag,
        status,
        JSON.stringify(meta),
        nowTs,
        nowTs,
      );

      this.stmtRun(
        `INSERT INTO kb_docs_fts (doc_id, title, content, tags_text)
         VALUES (?, ?, ?, ?);`,
        docId,
        cleanTitle,
        content,
        tags.join(' '),
      );

      if (shouldUseDiskMd) {
        const writeOutcome = this.mdStore.writeDocAtomicSync({
          docId,
          content,
        });
        this.stmtRun(
          `INSERT INTO kb_content_refs (
             doc_id, relative_path, content_hash, bytes, storage_mode, updated_at
           ) VALUES (?, ?, ?, ?, 'disk_md', ?);`,
          docId,
          writeOutcome.relativePath,
          writeOutcome.sha256,
          writeOutcome.bytes,
          nowTs,
        );
        contentStorage = 'disk_md';
        contentPath = writeOutcome.relativePath;
        contentHash = writeOutcome.sha256;
        contentIntegrity = 'verified';
      }
    });

    try {
      insertTx();
    } catch (txError: unknown) {
      if (shouldUseDiskMd) {
        try {
          this.mdStore.deleteDocSync({ docId });
        } catch {
          //G 忽略新建回滚时的清理报错。
        }
      }
      throw txError;
    }

    const createdRecord: KbDocRecord = {
      id: docId,
      title: cleanTitle,
      docType,
      content,
      canvas,
      tags,
      linksOut,
      pinned: pinnedFlag === 1,
      status,
      meta,
      createdAt: nowTs,
      updatedAt: nowTs,
      contentStorage,
      contentPath,
      contentHash,
      contentIntegrity,
    };
    this.safeSyncDocBacklinks({ doc: createdRecord });
    return {
      ...createdRecord,
      backlinks: this.computeBacklinksForDoc(createdRecord),
    };
  }

  /**
   * 按 ID 读取单篇文档详情，优先按 `kb_content_refs` 原子指针校验读取磁盘 `.md`，无指针老数据自动无缝读取 `kb_docs.content`。
   * @param input 文档查询入参对象。
   * @returns 命中文档详情，未找到则返回 undefined。
   */
  getDoc(input: GetKbDocInput): KbDocDetail | undefined {
    const cleanDocId = input.id.trim();
    if (cleanDocId.length === 0) return undefined;

    kbMarkdownMod.validateSafeDocIdentifier({ docId: cleanDocId });

    const rawRow = this.stmtGet<RawKbDocRow>('SELECT * FROM kb_docs WHERE id = ?;', cleanDocId);
    if (rawRow === null) return undefined;

    const refRow = this.stmtGet<RawKbContentRefRow>(
      'SELECT * FROM kb_content_refs WHERE doc_id = ?;',
      cleanDocId,
    );

    const docRecord = this.hydrateDocRecord({
      rawRow,
      refRow: refRow ?? undefined,
      strictIntegrity: input.strictIntegrity === true,
      rethrowSecurityError: true,
    });
    return {
      ...docRecord,
      backlinks: this.computeBacklinksForDoc(docRecord, input.canReadDoc),
    };
  }

  /**
   * 专项校验单篇文档磁盘正文 SHA-256 摘要与 DB SSOT 指针一致性（不自动抛出不匹配异常，供诊断与对账接口调用）。
   * @param input 目标文档 ID 入参。
   * @returns 对账报告对象；文档不存在返回 undefined。
   */
  verifyDocIntegrity(input: { readonly id: string }): KbDocIntegrityReport | undefined {
    const cleanDocId = input.id.trim();
    if (cleanDocId.length === 0) return undefined;

    kbMarkdownMod.validateSafeDocIdentifier({ docId: cleanDocId });

    const rawRow = this.stmtGet<RawKbDocRow>('SELECT * FROM kb_docs WHERE id = ?;', cleanDocId);
    if (rawRow === null) return undefined;

    const refRow = this.stmtGet<RawKbContentRefRow>(
      'SELECT * FROM kb_content_refs WHERE doc_id = ?;',
      cleanDocId,
    );
    if (refRow === null || refRow.storage_mode !== 'disk_md') {
      return {
        ok: true,
        id: cleanDocId,
        storageMode: 'inline',
        relativePath: null,
        expectedHash: null,
        actualHash: null,
        bytes: Buffer.byteLength(rawRow.content, 'utf8'),
        integrity: 'inline_legacy',
        message: '行内历史正文文档，无需校验磁盘文件指针。',
      };
    }

    const readOutcome = this.mdStore.readDocVerifiedSync({
      docId: cleanDocId,
      relativePath: refRow.relative_path,
      expectedHash: refRow.content_hash,
      strict: false,
    });
    return {
      ok: readOutcome.integrity === 'verified',
      id: cleanDocId,
      storageMode: 'disk_md',
      relativePath: refRow.relative_path,
      expectedHash: refRow.content_hash,
      actualHash: readOutcome.actualHash,
      bytes: readOutcome.bytes,
      integrity: readOutcome.integrity,
      message: readOutcome.errorMessage ?? '磁盘 Markdown 正文与数据库 SHA-256 摘要完全一致。',
    };
  }

  /**
   * 局部更新文档：先在事务内校验 `expectedUpdatedAt` 乐观锁（409 冲突绝不写盘），
   * 再执行原子 `tmp+fsync+renameSync` 更新 `<docId>.md` 并提交 `kb_content_refs` 指针与 SHA-256。
   * @param input 文档更新入参对象。
   * @returns 更新后的文档详情，文档不存在返回 undefined；版本冲突抛出 409 `KnowledgeStoreError`。
   */
  updateDoc(input: UpdateKbDocInput): KbDocDetail | undefined {
    const cleanDocId = input.id.trim();
    if (cleanDocId.length === 0) return undefined;

    kbMarkdownMod.validateSafeDocIdentifier({ docId: cleanDocId });

    if (
      input.expectedUpdatedAt !== undefined
      && (typeof input.expectedUpdatedAt !== 'number'
        || !Number.isFinite(input.expectedUpdatedAt)
        || input.expectedUpdatedAt < 0)
    ) {
      throw new KnowledgeStoreError(400, 'BAD_EXPECTED_UPDATED_AT', 'expectedUpdatedAt 必须为非负有限毫秒时间戳');
    }

    let updatedRecord: KbDocRecord | undefined;
    let previousTitle: string | undefined;
    const updateTx = this.dbClient.transaction(() => {
      const existingRawRow = this.stmtGet<RawKbDocRow>('SELECT * FROM kb_docs WHERE id = ?;', cleanDocId);
      if (existingRawRow === null) return;

      const existingRefRow = this.stmtGet<RawKbContentRefRow>(
        'SELECT * FROM kb_content_refs WHERE doc_id = ?;',
        cleanDocId,
      );

      //M 若本次未显式更新正文，则必须严格经磁盘/老数据平滑读取已有正文；若覆盖正文且原路径含符号链接亦先触发 SEC-03。
      const existingDoc = this.hydrateDocRecord({
        rawRow: existingRawRow,
        refRow: existingRefRow ?? undefined,
        strictIntegrity: false,
        rethrowSecurityError: true,
      });
      previousTitle = existingDoc.title;

      if (input.expectedUpdatedAt !== undefined && existingDoc.updatedAt !== input.expectedUpdatedAt) {
        const currentDetail: KbDocDetail = {
          ...existingDoc,
          backlinks: this.computeBacklinksForDoc(existingDoc, input.canReadDoc),
        };
        throw new KnowledgeStoreError(
          409,
          'CONFLICT',
          `文档已被其他会话修改（预期 updatedAt=${String(input.expectedUpdatedAt)}，当前最新 updatedAt=${String(existingDoc.updatedAt)}），请刷新或合并后再保存`,
          {
            currentUpdatedAt: existingDoc.updatedAt,
            currentDoc: currentDetail,
          },
        );
      }

      let nextTitle = existingDoc.title;
      if (input.title !== undefined) {
        if (typeof input.title !== 'string' || input.title.trim().length === 0) {
          throw new KnowledgeStoreError(400, 'BAD_TITLE', '文档标题 title 不能为空');
        }
        nextTitle = input.title.trim();
      }

      let nextDocType = existingDoc.docType;
      if (input.docType !== undefined) {
        nextDocType = normalizeDocType(input.docType);
      }

      let nextContent = existingDoc.content;
      if (input.content !== undefined) {
        if (typeof input.content !== 'string') {
          throw new KnowledgeStoreError(400, 'BAD_CONTENT', '文档正文 content 必须为字符串');
        }
        nextContent = input.content;
      }

      let nextCanvas = existingDoc.canvas;
      if (input.canvas !== undefined) {
        nextCanvas = normalizeCanvasData(input.canvas);
      }

      let nextTags = existingDoc.tags;
      if (input.tags !== undefined) {
        nextTags = normalizeTagList(input.tags);
      }

      let nextPinned = existingDoc.pinned;
      if (input.pinned !== undefined) {
        nextPinned = input.pinned === true;
      }

      let nextStatus = existingDoc.status;
      if (input.status !== undefined) {
        nextStatus = normalizeDocStatus(input.status);
      }

      let nextMeta = existingDoc.meta;
      if (input.meta !== undefined) {
        nextMeta = normalizeMetaObject(input.meta);
      }

      const nextLinksOut = extractWikiLinks(nextContent, nextCanvas);
      let nextPinnedInt = 0;
      if (nextPinned) {
        nextPinnedInt = 1;
      }
      //M 保证每次写盘后 updatedAt 严格递增，杜绝同一毫秒内连续写入触发乐观锁漏判。
      const nextUpdatedAt = Math.max(Date.now(), existingDoc.updatedAt + 1);
      const shouldUseDiskMd = nextDocType === 'markdown' || nextContent.length > 0;
      let storedDbContent = nextContent;
      if (shouldUseDiskMd) {
        storedDbContent = '';
      }

      if (input.expectedUpdatedAt !== undefined) {
        const casUpdateResult = this.stmtRun(
          `UPDATE kb_docs
           SET title = ?, doc_type = ?, content = ?, canvas_json = ?, tags_json = ?,
               links_out_json = ?, pinned = ?, status = ?, meta_json = ?, updated_at = ?
           WHERE id = ? AND updated_at = ?;`,
          nextTitle,
          nextDocType,
          storedDbContent,
          JSON.stringify(nextCanvas),
          JSON.stringify(nextTags),
          JSON.stringify(nextLinksOut),
          nextPinnedInt,
          nextStatus,
          JSON.stringify(nextMeta),
          nextUpdatedAt,
          cleanDocId,
          input.expectedUpdatedAt,
        );
        if (casUpdateResult.changes === 0) {
          const latestRawRow = this.stmtGet<RawKbDocRow>('SELECT * FROM kb_docs WHERE id = ?;', cleanDocId);
          if (latestRawRow === null) return;

          const latestRefRow = this.stmtGet<RawKbContentRefRow>(
            'SELECT * FROM kb_content_refs WHERE doc_id = ?;',
            cleanDocId,
          );
          const latestDoc = this.hydrateDocRecord({
            rawRow: latestRawRow,
            refRow: latestRefRow ?? undefined,
            strictIntegrity: false,
            rethrowSecurityError: false,
          });
          throw new KnowledgeStoreError(
            409,
            'CONFLICT',
            `文档已被其他会话修改（预期 updatedAt=${String(input.expectedUpdatedAt)}，当前最新 updatedAt=${String(latestDoc.updatedAt)}），请刷新或合并后再保存`,
            {
              currentUpdatedAt: latestDoc.updatedAt,
              currentDoc: {
                ...latestDoc,
                backlinks: this.computeBacklinksForDoc(latestDoc, input.canReadDoc),
              },
            },
          );
        }
      }
      if (input.expectedUpdatedAt === undefined) {
        this.stmtRun(
          `UPDATE kb_docs
           SET title = ?, doc_type = ?, content = ?, canvas_json = ?, tags_json = ?,
               links_out_json = ?, pinned = ?, status = ?, meta_json = ?, updated_at = ?
           WHERE id = ?;`,
          nextTitle,
          nextDocType,
          storedDbContent,
          JSON.stringify(nextCanvas),
          JSON.stringify(nextTags),
          JSON.stringify(nextLinksOut),
          nextPinnedInt,
          nextStatus,
          JSON.stringify(nextMeta),
          nextUpdatedAt,
          cleanDocId,
        );
      }

      let contentStorage: kbMarkdownMod.KbContentStorageMode = 'inline';
      let contentPath: string | null = null;
      let contentHash: string | null = null;
      let contentIntegrity: kbMarkdownMod.KbContentIntegrityStatus = 'inline_legacy';

      if (shouldUseDiskMd) {
        const writeOutcome = this.mdStore.writeDocAtomicSync({
          docId: cleanDocId,
          content: nextContent,
        });
        this.stmtRun(
          `INSERT OR REPLACE INTO kb_content_refs (
             doc_id, relative_path, content_hash, bytes, storage_mode, updated_at
           ) VALUES (?, ?, ?, ?, 'disk_md', ?);`,
          cleanDocId,
          writeOutcome.relativePath,
          writeOutcome.sha256,
          writeOutcome.bytes,
          nextUpdatedAt,
        );
        contentStorage = 'disk_md';
        contentPath = writeOutcome.relativePath;
        contentHash = writeOutcome.sha256;
        contentIntegrity = 'verified';
      }
      if (!shouldUseDiskMd) {
        this.stmtRun('DELETE FROM kb_content_refs WHERE doc_id = ?;', cleanDocId);
        this.mdStore.deleteDocSync({
          docId: cleanDocId,
          relativePath: existingRefRow?.relative_path,
        });
      }

      this.stmtRun('DELETE FROM kb_docs_fts WHERE doc_id = ?;', cleanDocId);
      this.stmtRun(
        `INSERT INTO kb_docs_fts (doc_id, title, content, tags_text)
         VALUES (?, ?, ?, ?);`,
        cleanDocId,
        nextTitle,
        nextContent,
        nextTags.join(' '),
      );

      updatedRecord = {
        id: cleanDocId,
        title: nextTitle,
        docType: nextDocType,
        content: nextContent,
        canvas: nextCanvas,
        tags: nextTags,
        linksOut: nextLinksOut,
        pinned: nextPinned,
        status: nextStatus,
        meta: nextMeta,
        createdAt: existingDoc.createdAt,
        updatedAt: nextUpdatedAt,
        contentStorage,
        contentPath,
        contentHash,
        contentIntegrity,
      };
    });
    updateTx();

    if (updatedRecord === undefined) return undefined;

    this.safeSyncDocBacklinks({ doc: updatedRecord, previousTitle });
    return {
      ...updatedRecord,
      backlinks: this.computeBacklinksForDoc(updatedRecord, input.canReadDoc),
    };
  }

  /**
   * 永久删除指定文档：先在事务内移除 `kb_docs`、`kb_docs_fts` 与 `kb_content_refs`，随后清理磁盘 `.md` 与 `kb_links` 脏边。
   * @param input 文档删除入参对象。
   * @returns 删除结果（deleted 指示是否存在并被移除）。
   */
  deleteDoc(input: DeleteKbDocInput): DeleteKbDocResult {
    const cleanDocId = input.id.trim();
    if (cleanDocId.length === 0) return { deleted: false, id: cleanDocId };

    kbMarkdownMod.validateSafeDocIdentifier({ docId: cleanDocId });

    let deletedChanges = 0;
    let deletedRelPath: string | undefined;
    const deleteTx = this.dbClient.transaction(() => {
      const refRow = this.stmtGet<{ relative_path: string }>(
        'SELECT relative_path FROM kb_content_refs WHERE doc_id = ?;',
        cleanDocId,
      );
      if (refRow !== null) {
        deletedRelPath = refRow.relative_path;
      }

      const deleteResult = this.stmtRun('DELETE FROM kb_docs WHERE id = ?;', cleanDocId);
      deletedChanges = deleteResult.changes;
      this.stmtRun('DELETE FROM kb_docs_fts WHERE doc_id = ?;', cleanDocId);
      this.stmtRun('DELETE FROM kb_content_refs WHERE doc_id = ?;', cleanDocId);
    });
    deleteTx();

    if (deletedChanges > 0) {
      this.mdStore.deleteDocSync({
        docId: cleanDocId,
        relativePath: deletedRelPath,
      });
      this.safeRemoveDocBacklinks({ docId: cleanDocId });
    }

    return {
      deleted: deletedChanges > 0,
      id: cleanDocId,
    };
  }

  /**
   * 显式全量重建所有活跃文档的 `kb_links` 自动双链索引（保留跨实体显式绑定边）。
   * @returns 已索引文档数与写入边数。
   */
  reindexBacklinks(): { readonly indexedDocs: number; readonly edgeCount: number } {
    this.lazyBacklinkChecked = true;
    const allSnapshots = this.loadActiveBacklinkSnapshots({ hydrateContent: true });
    return this.backlinkIndex.reindexAllDocs({ allDocs: allSnapshots });
  }

  /**
   * 查询单篇文档的出链、反向链接与未解析目标（支持传入权限裁剪回调，绝不泄露私密文档标题）。
   * @param input 目标文档 ID 与可选权限回调。
   * @returns 双向链接结果对象；文档不存在返回 undefined。
   */
  getDocLinks(input: {
    readonly id: string;
    readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean;
  }): kbMarkdownMod.DocLinksQueryResult | undefined {
    const cleanDocId = input.id.trim();
    if (cleanDocId.length === 0) return undefined;

    kbMarkdownMod.validateSafeDocIdentifier({ docId: cleanDocId });
    const rawRow = this.stmtGet<{ id: string }>('SELECT id FROM kb_docs WHERE id = ?;', cleanDocId);
    if (rawRow === null) return undefined;

    this.ensureBacklinksLazyPopulated();
    const allSnapshots = this.loadActiveBacklinkSnapshots({ hydrateContent: false });
    return this.backlinkIndex.getDocLinks({
      docId: cleanDocId,
      allDocs: allSnapshots,
      canReadDoc: input.canReadDoc,
    });
  }

  /**
   * 显式绑定跨实体 URN 关联边（如 `jimu://ctlist/<itemId>` ↔ `jimu://kb/<docId>`）。
   * @param input 显式绑定参数对象。
   * @returns 落库后的边记录。
   */
  createExplicitLink(input: kbMarkdownMod.CreateExplicitLinkInput): kbMarkdownMod.KbLinkEdgeRecord {
    return this.backlinkIndex.createExplicitLink(input);
  }

  /**
   * 按主键 ID 查询单条关联边记录（用于删除前校验源/目标 URN 权限，消除 IDOR）。
   * @param input 目标边主键 ID。
   * @returns 边记录或 undefined。
   */
  getExplicitLinkById(input: { readonly id: number }): kbMarkdownMod.KbLinkEdgeRecord | undefined {
    return this.backlinkIndex.getLinkById(input);
  }

  /**
   * 解除显式跨实体 URN 关联边。
   * @param input 删除定位参数对象。
   * @returns 删除结果。
   */
  deleteExplicitLink(
    input: kbMarkdownMod.DeleteExplicitLinkInput,
  ): { readonly deleted: boolean; readonly deletedCount: number } {
    return this.backlinkIndex.deleteExplicitLink(input);
  }

  /**
   * 多维检索知识库文档：支持 FTS5 + 中英文子串严格 AND、多标签严格 AND、类型/置顶/状态过滤与文摘生成。
   * 排序固定为置顶优先，其次按 `updatedAt DESC`。
   * @param input 文档检索条件对象。
   * @returns 带文摘的文档列表。
   */
  listDocs(input: ListKbDocsInput = {}): KbDocListItem[] {
    const rawQuery = input.q ?? '';
    const searchKeywords = rawQuery
      .trim()
      .split(/\s+/u)
      .filter((keywordPart) => keywordPart.length > 0);

    const requiredLowerTags = normalizeTagList(input.tags).map((tagItem) => tagItem.toLowerCase());
    const targetStatus = input.status ?? 'active';

    let effectiveLimit = 200;
    if (typeof input.limit === 'number' && Number.isFinite(input.limit)) {
      effectiveLimit = Math.max(1, Math.min(1000, Math.floor(input.limit)));
    }

    const whereClauses: string[] = [];
    const sqlBindings: Array<string | number> = [];

    if (targetStatus !== 'all') {
      whereClauses.push('status = ?');
      sqlBindings.push(targetStatus);
    }
    if (input.docType !== undefined) {
      whereClauses.push('doc_type = ?');
      sqlBindings.push(input.docType);
    }
    if (input.pinned !== undefined) {
      let pinnedSqlValue = 0;
      if (input.pinned) {
        pinnedSqlValue = 1;
      }
      whereClauses.push('pinned = ?');
      sqlBindings.push(pinnedSqlValue);
    }

    if (searchKeywords.length > 0) {
      const matchedDocIds = this.resolveKeywordMatchedDocIds(searchKeywords);
      if (matchedDocIds.length === 0) return [];

      const idPlaceholders = matchedDocIds.map(() => '?').join(', ');
      whereClauses.push(`id IN (${idPlaceholders})`);
      for (const matchedId of matchedDocIds) {
        sqlBindings.push(matchedId);
      }
    }

    let whereSql = '';
    if (whereClauses.length > 0) {
      whereSql = `WHERE ${whereClauses.join(' AND ')}`;
    }

    let limitSql = '';
    if (searchKeywords.length === 0 && requiredLowerTags.length === 0 && input.canReadDoc === undefined) {
      limitSql = ' LIMIT ?';
      sqlBindings.push(effectiveLimit);
    }

    const querySql = `SELECT * FROM kb_docs ${whereSql} ORDER BY pinned DESC, updated_at DESC${limitSql};`;
    const candidateRows = this.stmtAll<RawKbDocRow>(querySql, ...sqlBindings);

    //M P1-3：先基于 kb_docs 元数据完成标签与权限过滤及上限截断，再按需水合磁盘正文，避免全库 O(N) 同步 IO。
    const filteredRows: RawKbDocRow[] = [];
    for (const rawRow of candidateRows) {
      if (requiredLowerTags.length > 0) {
        const rowTags = parseStringArrayJson(rawRow.tags_json);
        if (!matchesAllRequiredTags(rowTags, requiredLowerTags)) {
          continue;
        }
      }
      if (input.canReadDoc !== undefined) {
        const metaSnapshot: kbMarkdownMod.BacklinkDocSnapshot = {
          id: rawRow.id,
          title: rawRow.title,
          docType: rawRow.doc_type,
          status: rawRow.status,
          content: '',
          tags: parseStringArrayJson(rawRow.tags_json),
          meta: parseMetaJson(rawRow.meta_json),
        };
        if (!input.canReadDoc(metaSnapshot)) {
          continue;
        }
      }
      filteredRows.push(rawRow);
      if (filteredRows.length >= effectiveLimit) break;
    }

    if (filteredRows.length === 0) return [];

    const contentRefsMap = this.loadContentRefsMap();
    const matchedItems: KbDocListItem[] = [];
    for (const rawRow of filteredRows) {
      const docRecord = this.hydrateDocRecord({
        rawRow,
        refRow: contentRefsMap.get(rawRow.id),
        strictIntegrity: false,
        rethrowSecurityError: false,
      });
      matchedItems.push({
        ...docRecord,
        snippet: buildDocSnippet(docRecord, searchKeywords),
      });
    }
    return matchedItems;
  }

  /**
   * 统计所有活跃文档中的标签出现次数，按频次降序返回（支持传入权限过滤回调裁剪受限文档标签）。
   * @param input 可选文档可读权限过滤回调。
   * @returns 标签频次列表。
   */
  listTags(input?: {
    readonly canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean;
  }): KbTagStat[] {
    const tagRows = this.stmtAll<{
      id: string;
      title: string;
      doc_type: string;
      status: string;
      tags_json: string;
      meta_json: string;
    }>(
      "SELECT id, title, doc_type, status, tags_json, meta_json FROM kb_docs WHERE status = 'active' ORDER BY updated_at DESC;",
    );

    const tagCounterMap = new Map<string, { displayTag: string; count: number }>();
    for (const tagRow of tagRows) {
      const docTags = parseStringArrayJson(tagRow.tags_json);
      if (input?.canReadDoc !== undefined) {
        const metaSnapshot: kbMarkdownMod.BacklinkDocSnapshot = {
          id: tagRow.id,
          title: tagRow.title,
          docType: tagRow.doc_type,
          status: tagRow.status,
          content: '',
          tags: docTags,
          meta: parseMetaJson(tagRow.meta_json),
        };
        if (!input.canReadDoc(metaSnapshot)) {
          continue;
        }
      }
      for (const docTag of docTags) {
        const lowerKey = docTag.toLowerCase();
        const existingBucket = tagCounterMap.get(lowerKey);
        if (existingBucket !== undefined) {
          existingBucket.count += 1;
          continue;
        }
        tagCounterMap.set(lowerKey, { displayTag: docTag, count: 1 });
      }
    }

    const tagStats: KbTagStat[] = [];
    for (const tagBucket of tagCounterMap.values()) {
      tagStats.push({ tag: tagBucket.displayTag, count: tagBucket.count });
    }
    tagStats.sort((leftStat, rightStat) => {
      if (rightStat.count !== leftStat.count) return rightStat.count - leftStat.count;

      return leftStat.tag.localeCompare(rightStat.tag);
    });
    return tagStats;
  }

  /**
   * 实时构建知识库关系图谱（wikilink + canvas + explicit + 可选稀疏 tag 边），
   * 严格按可读权限过滤节点与边，并受 `maxNodes` / `maxEdges` 上限保护。
   * @param input 图谱过滤、权限与上限选项。
   * @returns 图谱节点（含度数与 URN）、去重连线集合与截断标记。
   */
  getGraph(input: GetKbGraphInput = {}): KbGraphResult {
    let filterTagClean = '';
    if (input.tag !== undefined) {
      filterTagClean = normalizeSingleTag(input.tag);
    }
    const filterTagLower = filterTagClean.toLowerCase();
    const includeTagEdges = input.includeTagEdges !== false;

    let effectiveMaxNodes = kbMarkdownMod.DEFAULT_MAX_GRAPH_NODES;
    if (typeof input.maxNodes === 'number' && Number.isFinite(input.maxNodes) && input.maxNodes > 0) {
      effectiveMaxNodes = Math.min(kbMarkdownMod.HARD_MAX_GRAPH_NODES, Math.floor(input.maxNodes));
    }
    let effectiveMaxEdges = kbMarkdownMod.DEFAULT_MAX_GRAPH_EDGES;
    if (typeof input.maxEdges === 'number' && Number.isFinite(input.maxEdges) && input.maxEdges > 0) {
      effectiveMaxEdges = Math.min(kbMarkdownMod.HARD_MAX_GRAPH_EDGES, Math.floor(input.maxEdges));
    }

    const activeRows = this.stmtAll<RawKbDocRow>(
      "SELECT * FROM kb_docs WHERE status = 'active' ORDER BY pinned DESC, updated_at DESC;",
    );
    const contentRefsMap = this.loadContentRefsMap();

    const readableRows: RawKbDocRow[] = [];
    for (const rawRow of activeRows) {
      const rowTags = parseStringArrayJson(rawRow.tags_json);
      if (filterTagLower.length > 0 && !matchesAllRequiredTags(rowTags, [filterTagLower])) {
        continue;
      }
      if (input.canReadDoc !== undefined) {
        const metaSnapshot: kbMarkdownMod.BacklinkDocSnapshot = {
          id: rawRow.id,
          title: rawRow.title,
          docType: rawRow.doc_type,
          status: rawRow.status,
          content: '',
          tags: rowTags,
          meta: parseMetaJson(rawRow.meta_json),
        };
        if (!input.canReadDoc(metaSnapshot)) {
          continue;
        }
      }
      readableRows.push(rawRow);
    }

    let truncated = false;
    let boundedRows = readableRows;
    if (readableRows.length > effectiveMaxNodes) {
      boundedRows = readableRows.slice(0, effectiveMaxNodes);
      truncated = true;
    }

    const activeDocs: KbDocRecord[] = [];
    for (const rawRow of boundedRows) {
      const docRecord = this.hydrateDocRecord({
        rawRow,
        refRow: contentRefsMap.get(rawRow.id),
        strictIntegrity: false,
        rethrowSecurityError: false,
      });
      activeDocs.push(docRecord);
    }

    const docByIdMap = new Map<string, KbDocRecord>();
    const docByLowerTitleMap = new Map<string, KbDocRecord>();
    for (const docRecord of activeDocs) {
      docByIdMap.set(docRecord.id, docRecord);
      const lowerTitleKey = docRecord.title.trim().toLowerCase();
      if (!docByLowerTitleMap.has(lowerTitleKey)) {
        docByLowerTitleMap.set(lowerTitleKey, docRecord);
      }
    }

    const graphEdges: KbGraphEdge[] = [];
    const dedupeEdgeKeys = new Set<string>();
    const linkedPairKeys = new Set<string>();

    const buildPairKey = (firstId: string, secondId: string): string => {
      if (firstId < secondId) return `${firstId}<>${secondId}`;

      return `${secondId}<>${firstId}`;
    };

    const appendGraphEdge = (
      sourceId: string,
      targetId: string,
      kind: KbGraphEdgeKind,
      label: string,
    ): void => {
      if (sourceId === targetId) return;
      if (graphEdges.length >= effectiveMaxEdges) {
        truncated = true;
        return;
      }

      const edgeKey = `${sourceId}|${targetId}|${kind}`;
      if (dedupeEdgeKeys.has(edgeKey)) return;

      dedupeEdgeKeys.add(edgeKey);
      linkedPairKeys.add(buildPairKey(sourceId, targetId));
      graphEdges.push({ source: sourceId, target: targetId, kind, label });
    };

    //M 1. 提取画布关联文档边（kind = 'canvas'）与正文双链边（kind = 'wikilink'）。
    for (const sourceDoc of activeDocs) {
      for (const canvasNode of sourceDoc.canvas.nodes) {
        let linkedId = '';
        if (typeof canvasNode.linkedDocId === 'string') {
          linkedId = canvasNode.linkedDocId.trim();
        }
        if (linkedId.length === 0 && typeof canvasNode.docId === 'string') {
          linkedId = canvasNode.docId.trim();
        }
        if (linkedId.length === 0) continue;

        const targetCanvasDoc = docByIdMap.get(linkedId);
        if (targetCanvasDoc === undefined) continue;

        let edgeLabel = targetCanvasDoc.title;
        if (typeof canvasNode.title === 'string' && canvasNode.title.trim().length > 0) {
          edgeLabel = canvasNode.title.trim();
        }
        if (typeof canvasNode.label === 'string' && canvasNode.label.trim().length > 0) {
          edgeLabel = canvasNode.label.trim();
        }
        appendGraphEdge(sourceDoc.id, targetCanvasDoc.id, 'canvas', edgeLabel);
      }

      const contentWikiLinks = extractContentWikiLinks(sourceDoc.content);
      for (const rawTarget of contentWikiLinks) {
        const targetById = docByIdMap.get(rawTarget);
        const resolvedTarget = targetById ?? docByLowerTitleMap.get(rawTarget.toLowerCase());
        if (resolvedTarget === undefined) continue;

        appendGraphEdge(sourceDoc.id, resolvedTarget.id, 'wikilink', rawTarget);
      }
    }

    //M 1b. 补充 `kb_links` 边表中的显式关联边：支持 kb↔kb 及「可读 kb 文档 ↔ ctlist/mem 外部实体」（严格受 canReadDoc 与 maxNodes/maxEdges 保护）。
    const externalNodeMap = new Map<
      string,
      {
        readonly urn: string;
        readonly entityKind: 'ctlist' | 'mem';
        readonly entityId: string;
        readonly title: string;
        readonly excerpt: string;
      }
    >();
    const storedEdges = this.backlinkIndex.listResolvedEdges({ limit: effectiveMaxEdges });
    for (const edgeRow of storedEdges) {
      if (edgeRow.linkType === 'wikilink' || edgeRow.linkType === 'canvas') continue;

      const parsedSrc = kbMarkdownMod.parseTriadUrnSafe({ urn: edgeRow.srcUrn });
      const parsedDst = kbMarkdownMod.parseTriadUrnSafe({ urn: edgeRow.dstUrn });
      if (parsedSrc === undefined || parsedDst === undefined) continue;

      let edgeLabel = edgeRow.linkType;
      if (edgeRow.rawTarget.length > 0 && !edgeRow.rawTarget.startsWith('jimu://')) {
        edgeLabel = edgeRow.rawTarget;
      }

      if (parsedSrc.kind === 'kb' && parsedDst.kind === 'kb') {
        if (!docByIdMap.has(parsedSrc.entityId) || !docByIdMap.has(parsedDst.entityId)) continue;

        appendGraphEdge(parsedSrc.entityId, parsedDst.entityId, 'explicit', edgeLabel);
        continue;
      }

      //M 仅纳入「一端为当前可读 kb 文档、另一端为 ctlist 或 mem」的显式跨实体关联边，绝不泄露不可读文档或孤立外部实体。
      const srcIsReadableKb = parsedSrc.kind === 'kb' && docByIdMap.has(parsedSrc.entityId);
      const dstIsReadableKb = parsedDst.kind === 'kb' && docByIdMap.has(parsedDst.entityId);
      const srcIsExternal = parsedSrc.kind === 'ctlist' || parsedSrc.kind === 'mem';
      const dstIsExternal = parsedDst.kind === 'ctlist' || parsedDst.kind === 'mem';
      if (!(srcIsReadableKb && dstIsExternal) && !(dstIsReadableKb && srcIsExternal)) {
        continue;
      }

      let extParsed = parsedDst;
      let edgeSourceId = parsedSrc.entityId;
      let edgeTargetId = parsedDst.urn;
      if (dstIsReadableKb && srcIsExternal) {
        extParsed = parsedSrc;
        edgeSourceId = parsedSrc.urn;
        edgeTargetId = parsedDst.entityId;
      }
      if (extParsed.kind !== 'ctlist' && extParsed.kind !== 'mem') continue;

      const extNodeId = extParsed.urn;
      const edgeKey = `${edgeSourceId}|${edgeTargetId}|explicit`;
      if (dedupeEdgeKeys.has(edgeKey)) continue;

      if (graphEdges.length >= effectiveMaxEdges) {
        truncated = true;
        continue;
      }

      if (!externalNodeMap.has(extNodeId)) {
        if (activeDocs.length + externalNodeMap.size >= effectiveMaxNodes) {
          truncated = true;
          continue;
        }
        let externalTitle = `${extParsed.kind}:${extParsed.entityId}`;
        const cleanRawTarget = edgeRow.rawTarget.trim();
        if (cleanRawTarget.length > 0 && !cleanRawTarget.startsWith('jimu://')) {
          externalTitle = cleanRawTarget;
        }
        externalNodeMap.set(extNodeId, {
          urn: extNodeId,
          entityKind: extParsed.kind,
          entityId: extParsed.entityId,
          title: externalTitle,
          excerpt: edgeRow.snippet.trim(),
        });
      }

      appendGraphEdge(edgeSourceId, edgeTargetId, 'explicit', edgeLabel);
    }

    //M 2. 可选补充稀疏同标签弱关联链（线性 O(N) 上界，彻底杜绝高热标签全连接垃圾边）。
    if (includeTagEdges) {
      const docsByTagMap = new Map<string, { displayTag: string; docIds: string[] }>();
      for (const docRecord of activeDocs) {
        for (const docTag of docRecord.tags) {
          const lowerTagKey = docTag.toLowerCase();
          if (filterTagLower.length > 0 && lowerTagKey === filterTagLower) continue;

          const existingGroup = docsByTagMap.get(lowerTagKey);
          if (existingGroup !== undefined) {
            existingGroup.docIds.push(docRecord.id);
            continue;
          }
          docsByTagMap.set(lowerTagKey, { displayTag: docTag, docIds: [docRecord.id] });
        }
      }

      for (const tagGroup of docsByTagMap.values()) {
        if (tagGroup.docIds.length < 2 || tagGroup.docIds.length > MAX_TAG_CHAIN_GROUP_SIZE) {
          continue;
        }
        for (let idx = 0; idx < tagGroup.docIds.length - 1; idx += 1) {
          const leftDocId = tagGroup.docIds[idx];
          const rightDocId = tagGroup.docIds[idx + 1];
          if (leftDocId === undefined || rightDocId === undefined) continue;

          if (linkedPairKeys.has(buildPairKey(leftDocId, rightDocId))) continue;

          appendGraphEdge(leftDocId, rightDocId, 'tag', `#${tagGroup.displayTag}`);
        }
      }
    }

    //M 3. 统计各节点度数并组装返回。
    const nodeDegreeMap = new Map<string, number>();
    for (const edgeItem of graphEdges) {
      nodeDegreeMap.set(edgeItem.source, (nodeDegreeMap.get(edgeItem.source) ?? 0) + 1);
      nodeDegreeMap.set(edgeItem.target, (nodeDegreeMap.get(edgeItem.target) ?? 0) + 1);
    }

    const graphNodes: KbGraphNode[] = [];
    for (const docRecord of activeDocs) {
      graphNodes.push({
        id: docRecord.id,
        urn: kbMarkdownMod.buildKbDocUrn({ docId: docRecord.id }),
        entityKind: 'kb',
        entityId: docRecord.id,
        title: docRecord.title,
        docType: docRecord.docType,
        tags: docRecord.tags,
        pinned: docRecord.pinned,
        degree: nodeDegreeMap.get(docRecord.id) ?? 0,
      });
    }
    for (const extNode of externalNodeMap.values()) {
      const extDegree = nodeDegreeMap.get(extNode.urn) ?? 0;
      if (extDegree <= 0) continue;

      graphNodes.push({
        id: extNode.urn,
        urn: extNode.urn,
        entityKind: extNode.entityKind,
        entityId: extNode.entityId,
        title: extNode.title,
        tags: [],
        pinned: false,
        degree: extDegree,
        ...(extNode.excerpt.length > 0 && { excerpt: extNode.excerpt }),
      });
    }

    return {
      nodes: graphNodes,
      edges: graphEdges,
      truncated,
    };
  }

  /**
   * 导出全量知识库干净 JSON 快照供一键备份（自动水合磁盘 `.md` 与历史行内文档正文）。
   * @returns 包含版本号、时间戳、统计、标签与全部文档的快照对象。
   */
  exportSnapshot(): KbExportSnapshot {
    const allRows = this.stmtAll<RawKbDocRow>(
      'SELECT * FROM kb_docs ORDER BY pinned DESC, updated_at DESC;',
    );
    const contentRefsMap = this.loadContentRefsMap();
    const allDocs = allRows.map((rawRow) =>
      this.hydrateDocRecord({
        rawRow,
        refRow: contentRefsMap.get(rawRow.id),
        strictIntegrity: false,
        rethrowSecurityError: false,
      }),
    );
    const activeTags = this.listTags();
    return {
      version: KB_SCHEMA_VERSION,
      exportedAt: Date.now(),
      docCount: allDocs.length,
      tagCount: activeTags.length,
      tags: activeTags,
      docs: allDocs,
    };
  }

  /**
   * 标准对外记忆搜索接口（供 JimuBots 主进程或其他系统检索结构化知识记忆）。
   * @param input 记忆检索请求对象（query / tags / limit）。
   * @returns 结构化记忆命中列表。
   */
  searchMemory(input: SearchKbMemoryInput): SearchKbMemoryResult {
    let normalizedQuery = '';
    if (typeof input.query === 'string') {
      normalizedQuery = input.query.trim();
    }
    let effectiveLimit = 20;
    if (typeof input.limit === 'number' && Number.isFinite(input.limit)) {
      effectiveLimit = Math.max(1, Math.min(200, Math.floor(input.limit)));
    }

    const matchedDocs = this.listDocs({
      q: normalizedQuery,
      tags: input.tags,
      status: 'active',
      limit: effectiveLimit,
      canReadDoc: input.canReadDoc,
    });

    const memoryHits: KbMemoryHit[] = [];
    for (const matchedDoc of matchedDocs) {
      memoryHits.push({
        docId: matchedDoc.id,
        title: matchedDoc.title,
        snippet: matchedDoc.snippet,
        tags: matchedDoc.tags,
        docType: matchedDoc.docType,
        updatedAt: matchedDoc.updatedAt,
      });
    }

    return {
      query: normalizedQuery,
      total: memoryHits.length,
      items: memoryHits,
    };
  }

  /**
   * 批量读取全表正文指针映射（避免列表/图谱场景产生 N+1 SQL 查询）。
   * @returns 按 `doc_id` 索引的正文指针字典。
   */
  private loadContentRefsMap(): Map<string, RawKbContentRefRow> {
    const refRows = this.stmtAll<RawKbContentRefRow>('SELECT * FROM kb_content_refs;');
    const refMap = new Map<string, RawKbContentRefRow>();
    for (const refRow of refRows) {
      refMap.set(refRow.doc_id, refRow);
    }
    return refMap;
  }

  /**
   * 从磁盘 `.md`（双层新记录）或 `kb_docs.content`（旧版行内老数据）水合组装完整的 `KbDocRecord`。
   * @param input 数据库主表行、可选指针行及校验策略。
   * @returns 含完整性状态与路径摘要元信息的文档记录。
   */
  private hydrateDocRecord(input: {
    readonly rawRow: RawKbDocRow;                  /** SQLite 主表记录行 */
    readonly refRow: RawKbContentRefRow | undefined; /** 可选正文指针表记录行 */
    readonly strictIntegrity: boolean;             /** 缺失或哈希篡改时是否抛错 */
    readonly rethrowSecurityError: boolean;        /** 遇到 SEC-03 符号链接越界时是否抛错 */
  }): KbDocRecord {
    const baseRecord = mapRawRowToDocRecord(input.rawRow);
    if (input.refRow === undefined || input.refRow.storage_mode !== 'disk_md') {
      return {
        ...baseRecord,
        contentStorage: 'inline',
        contentPath: null,
        contentHash: null,
        contentIntegrity: 'inline_legacy',
      };
    }

    try {
      const diskResult = this.mdStore.readDocVerifiedSync({
        docId: input.rawRow.id,
        relativePath: input.refRow.relative_path,
        expectedHash: input.refRow.content_hash,
        strict: input.strictIntegrity,
      });

      if (diskResult.exists) {
        return {
          ...baseRecord,
          content: diskResult.content,
          contentStorage: 'disk_md',
          contentPath: input.refRow.relative_path,
          contentHash: input.refRow.content_hash,
          contentIntegrity: diskResult.integrity,
        };
      }

      //M 非严格读取且磁盘文件遗失时，尝试以 FTS5 已索引内容降级呈现并明确标注 missing_file。
      let fallbackContent = baseRecord.content;
      if (fallbackContent.length === 0) {
        const ftsRow = this.stmtGet<{ content: string }>(
          'SELECT content FROM kb_docs_fts WHERE doc_id = ?;',
          input.rawRow.id,
        );
        if (ftsRow !== null) {
          fallbackContent = ftsRow.content;
        }
      }
      return {
        ...baseRecord,
        content: fallbackContent,
        contentStorage: 'disk_md',
        contentPath: input.refRow.relative_path,
        contentHash: input.refRow.content_hash,
        contentIntegrity: 'missing_file',
      };
    } catch (readError: unknown) {
      if (readError instanceof kbMarkdownMod.KnowledgeMarkdownStorageError) {
        throw readError;
      }
      if (input.rethrowSecurityError) {
        throw readError;
      }
      return {
        ...baseRecord,
        content: '',
        contentStorage: 'disk_md',
        contentPath: input.refRow.relative_path,
        contentHash: input.refRow.content_hash,
        contentIntegrity: 'security_blocked',
      };
    }
  }

  /**
   * 构造供 `BacklinkIndex` 使用的单篇文档快照对象。
   * @param docRecord 文档完整记录。
   * @returns 双向链接引擎快照对象。
   */
  private toBacklinkSnapshot(docRecord: KbDocRecord): kbMarkdownMod.BacklinkDocSnapshot {
    return {
      id: docRecord.id,
      title: docRecord.title,
      docType: docRecord.docType,
      status: docRecord.status,
      content: docRecord.content,
      canvasNodeDocIds: extractCanvasNodeDocIds(docRecord.canvas),
      tags: docRecord.tags,
      meta: docRecord.meta,
    };
  }

  /**
   * 加载全库活跃文档快照（`hydrateContent=false` 时仅读元数据免磁盘 IO，供常规查询与同步使用）。
   * @param input 是否需要水合磁盘正文标志。
   * @returns 活跃文档快照列表。
   */
  private loadActiveBacklinkSnapshots(input: {
    readonly hydrateContent: boolean;
  }): kbMarkdownMod.BacklinkDocSnapshot[] {
    const activeRows = this.stmtAll<RawKbDocRow>(
      "SELECT * FROM kb_docs WHERE status = 'active' ORDER BY updated_at DESC;",
    );
    if (!input.hydrateContent) {
      return activeRows.map((rawRow) => {
        const parsedCanvas = parseCanvasJson(rawRow.canvas_json);
        return {
          id: rawRow.id,
          title: rawRow.title,
          docType: rawRow.doc_type,
          status: rawRow.status,
          content: rawRow.content,
          canvasNodeDocIds: extractCanvasNodeDocIds(parsedCanvas),
          tags: parseStringArrayJson(rawRow.tags_json),
          meta: parseMetaJson(rawRow.meta_json),
        };
      });
    }

    const contentRefsMap = this.loadContentRefsMap();
    return activeRows.map((rawRow) => {
      const hydrated = this.hydrateDocRecord({
        rawRow,
        refRow: contentRefsMap.get(rawRow.id),
        strictIntegrity: false,
        rethrowSecurityError: false,
      });
      return this.toBacklinkSnapshot(hydrated);
    });
  }

  /**
   * 首次查询发现尚未建立文档自动双链边（`wikilink`/`canvas`）且库内存在活跃文档时，惰性执行一次全量双链重建。
   * 仅检查自动提取边而非总行数，避免先调用 `POST /links` 插入显式边后短路掉老库历史双链索引。
   */
  private ensureBacklinksLazyPopulated(): void {
    if (this.lazyBacklinkChecked) return;

    this.lazyBacklinkChecked = true;
    if (this.backlinkIndex.hasIndexedDocLinks()) return;

    const countRow = this.stmtGet<{ total: number }>(
      "SELECT COUNT(*) AS total FROM kb_docs WHERE status = 'active';",
    );
    if (countRow === null || countRow.total === 0) return;

    const fullSnapshots = this.loadActiveBacklinkSnapshots({ hydrateContent: true });
    this.backlinkIndex.reindexAllDocs({ allDocs: fullSnapshots });
  }

  /**
   * 文档新增或更新后安全同步其 `kb_links` 边索引（异常绝不破坏原文档持久化结果）。
   * @param input 已落盘的文档记录与可选变更前旧标题。
   */
  private safeSyncDocBacklinks(input: {
    readonly doc: KbDocRecord;
    readonly previousTitle?: string;
  }): void {
    try {
      this.ensureBacklinksLazyPopulated();
      const allSnapshots = this.loadActiveBacklinkSnapshots({ hydrateContent: false });
      const currentSnapshot = this.toBacklinkSnapshot(input.doc);
      const mergedSnapshots: kbMarkdownMod.BacklinkDocSnapshot[] = [];
      let replaced = false;
      for (const snap of allSnapshots) {
        if (snap.id === currentSnapshot.id) {
          mergedSnapshots.push(currentSnapshot);
          replaced = true;
          continue;
        }
        mergedSnapshots.push(snap);
      }
      if (!replaced && currentSnapshot.status === 'active') {
        mergedSnapshots.push(currentSnapshot);
      }
      this.backlinkIndex.syncDocLinks({
        doc: currentSnapshot,
        allDocs: mergedSnapshots,
        previousTitle: input.previousTitle,
      });
    } catch {
      //G 索引写失败时静默降级，确保绝不破坏原文档保存与磁盘落盘事务。
    }
  }

  /**
   * 文档删除后安全清理其 `kb_links` 出链与入链脏边（异常绝不破坏删除流程）。
   * @param input 已删除的文档 ID。
   */
  private safeRemoveDocBacklinks(input: { readonly docId: string }): void {
    try {
      const remainingSnapshots = this.loadActiveBacklinkSnapshots({ hydrateContent: false });
      this.backlinkIndex.removeDocLinks({
        docId: input.docId,
        remainingDocs: remainingSnapshots,
      });
    } catch {
      //G 清理边索引失败时静默降级，确保文档删除结果不受影响。
    }
  }

  /**
   * 基于 `kb_links` 边索引实时查询指向目标文档的全部活跃知识库反向链接（支持按权限裁剪）。
   * @param targetDoc 目标文档记录。
   * @param canReadDoc 可选文档可读性裁剪回调。
   * @returns 反向链接条目列表。
   */
  private computeBacklinksForDoc(
    targetDoc: KbDocRecord,
    canReadDoc?: (doc: kbMarkdownMod.BacklinkDocSnapshot) => boolean,
  ): KbBacklinkItem[] {
    this.ensureBacklinksLazyPopulated();
    const allSnapshots = this.loadActiveBacklinkSnapshots({ hydrateContent: false });
    const docTypeById = new Map<string, KbDocType>();
    for (const snap of allSnapshots) {
      let resolvedType: KbDocType = 'markdown';
      if (snap.docType === 'canvas' || snap.docType === 'tutorial') {
        resolvedType = snap.docType;
      }
      docTypeById.set(snap.id, resolvedType);
    }

    const linksResult = this.backlinkIndex.getDocLinks({
      docId: targetDoc.id,
      allDocs: allSnapshots,
      canReadDoc,
    });
    const backlinkList: KbBacklinkItem[] = [];
    const seenIds = new Set<string>();
    for (const item of linksResult.backlinks) {
      if (item.docId === null || seenIds.has(item.docId)) continue;
      seenIds.add(item.docId);
      backlinkList.push({
        id: item.docId,
        title: item.title,
        docType: docTypeById.get(item.docId) ?? 'markdown',
      });
    }
    return backlinkList;
  }

  /**
   * 优先通过原生 FTS5 索引执行毫秒级多关键词严格 AND 检索；
   * 当查询含中文字符或 FTS5 查不到短词/子串时，自动联合 `kb_docs` + `kb_docs_fts` 执行 SQLite `LIKE` 多关键词严格 AND，
   * 保证正文字段拆盘落至 `.md` 后中英文短词子串仍 100% 精准召回。
   * @param searchKeywords 拆分后的非空关键词数组。
   * @returns 命中的文档 ID 去重数组。
   */
  private resolveKeywordMatchedDocIds(searchKeywords: readonly string[]): string[] {
    const matchedIdSet = new Set<string>();
    const ftsExpression = buildFtsMatchExpression(searchKeywords);
    if (ftsExpression !== undefined) {
      try {
        const ftsRows = this.stmtAll<{ doc_id: string }>(
          'SELECT doc_id FROM kb_docs_fts WHERE kb_docs_fts MATCH ?;',
          ftsExpression,
        );
        for (const ftsRow of ftsRows) {
          matchedIdSet.add(ftsRow.doc_id);
        }
      } catch {
        //G 特殊符号触发 FTS5 语法异常时静默交由下方参数化 LIKE 兜底。
      }
    }

    let containsCjk = false;
    for (const keyword of searchKeywords) {
      if (CJK_CHAR_PATTERN.test(keyword)) {
        containsCjk = true;
        break;
      }
    }

    //M 仅当 FTS5 未命中（如英文词中子串/符号词）或含中文短词时，执行参数化 LIKE 多关键词严格 AND 兜底。
    if (matchedIdSet.size === 0 || containsCjk) {
      const likeClauses: string[] = [];
      const likeBindings: string[] = [];
      for (const keyword of searchKeywords) {
        const likePattern = buildEscapedLikePattern(keyword);
        likeClauses.push(
          "(LOWER(d.title) LIKE ? ESCAPE '\\' OR LOWER(d.content) LIKE ? ESCAPE '\\' "
            + "OR LOWER(COALESCE(f.content, '')) LIKE ? ESCAPE '\\' OR LOWER(d.tags_json) LIKE ? ESCAPE '\\')",
        );
        likeBindings.push(likePattern, likePattern, likePattern, likePattern);
      }

      const fallbackSql = [
        'SELECT DISTINCT d.id',
        'FROM kb_docs AS d',
        'LEFT JOIN kb_docs_fts AS f ON f.doc_id = d.id',
        `WHERE ${likeClauses.join(' AND ')};`,
      ].join(' ');
      const likeRows = this.stmtAll<{ id: string }>(fallbackSql, ...likeBindings);
      for (const likeRow of likeRows) {
        matchedIdSet.add(likeRow.id);
      }
    }

    return Array.from(matchedIdSet);
  }
}
