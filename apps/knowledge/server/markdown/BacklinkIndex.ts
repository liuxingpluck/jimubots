/**
 * 知识库双向链接与三栏 URN 边索引引擎（零旧表迁表 `#762` + 纯函数 Markdown `[[双链]]` 解析器）：
 * 1. 仅通过 `CREATE TABLE IF NOT EXISTS kb_links` 新建独立边表，绝不 `ALTER` 既有 `kb_docs` 或任何旧表；
 * 2. 提供严格跳过围栏代码块与行内代码的 `[[双链]]` 解析器，支持 `[[docId]]`、`[[标题]]`、`[[目标|别名]]`、`[[目标#小节]]` 与链接数上限防护；
 * 3. 支持文档写时自动同步出链/入链、删后无脏边清理、惰性全量重建，以及 `jimu://(kb|ctlist|mem)/...` 跨实体 URN 显式绑定与权限过滤图谱查询；
 * 4. 严禁引入 `bun:sqlite`，通过轻量 SQL 执行适配器保持驱动隔离。
 */
import * as security from '../../../../src/utils/Security.ts';

/** 独立双向链接索引组件名（严格遵循 `#762` 新增组件规则）。 */
export const KB_LINKS_COMPONENT = 'knowledge_links';

/** 独立双向链接索引组件版本号。 */
export const KB_LINKS_VERSION = 1;

/** 独立双向链接边表名称。 */
export const KB_LINKS_TABLE = 'kb_links';

/** 单文档默认最大解析双链条数（防恶意超长文档 DoS）。 */
export const DEFAULT_MAX_WIKILINKS_PER_DOC = 200;

/** 单文档允许配置的解析双链条数硬上限。 */
export const HARD_MAX_WIKILINKS_PER_DOC = 500;

/** 图谱默认最大返回节点数。 */
export const DEFAULT_MAX_GRAPH_NODES = 200;

/** 图谱允许返回的最大节点数硬上限。 */
export const HARD_MAX_GRAPH_NODES = 500;

/** 图谱默认最大返回边数。 */
export const DEFAULT_MAX_GRAPH_EDGES = 800;

/** 图谱允许返回的最大边数硬上限。 */
export const HARD_MAX_GRAPH_EDGES = 2000;

/** 合法跨实体三栏 URN 白名单正则：`jimu://(kb|ctlist|mem)/<id>[#<anchor>]`。 */
export const TRIAD_URN_PATTERN = /^jimu:\/\/(kb|ctlist|mem)\/[a-zA-Z0-9._-]+(?:#[a-zA-Z0-9._-]+)?$/u;

/** 合法显式边类型白名单正则。 */
const SAFE_LINK_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

/** 合法 URN 片段标识符正则（用于判断锚点是否可拼入 URN 片段）。 */
const SAFE_URN_FRAGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/u;

/** 系统自动从文档正文与画布提取的链接类型集合（重建文档出链时仅刷新此类边，保留手动绑定边）。 */
const AUTO_EXTRACTED_LINK_TYPES = new Set(['wikilink', 'canvas']);

/** 允许参与三栏 URN 关联的实体类别枚举。 */
export type TriadEntityKind = 'kb' | 'ctlist' | 'mem';

/** 解析后的三栏 URN 结构。 */
export interface ParsedTriadUrn {
  readonly urn: string;              /** 规范化完整 URN 字符串 */
  readonly baseUrn: string;          /** 剥离 `#anchor` 后的实体根 URN */
  readonly kind: TriadEntityKind;    /** 实体类别（kb / ctlist / mem） */
  readonly entityId: string;         /** 实体唯一标识 */
  readonly anchor: string;           /** 可选锚点片段（无锚点时为空串） */
}

/** 单条从 Markdown 正文解析出的 `[[双链]]` 结构。 */
export interface ParsedWikiLink {
  readonly rawText: string;       /** `[[...]]` 内部原始文本 */
  readonly rawTarget: string;     /** 剥离 `#小节` 与 `|别名` 后的目标文档标识或标题 */
  readonly anchor: string;        /** 可选 `#小节` 锚点文本（无锚点时为空串） */
  readonly alias: string;         /** 可选 `|别名` 展示文本（无别名时为空串） */
  readonly snippet: string;       /** 所在行提取的紧凑上下文片段 */
  readonly lineNumber: number;    /** 1-based 所在行号 */
}

/** 供反向链接引擎使用的轻量 SQL 执行适配器（隔离具体数据库驱动）。 */
export interface KbLinksSqlAdapter {
  readonly exec: (sqlText: string) => void;                                                        /** 执行 DDL 或无参 SQL */
  readonly get: <TRow>(sqlText: string, params?: readonly unknown[]) => TRow | null;               /** 查询单行记录 */
  readonly all: <TRow>(sqlText: string, params?: readonly unknown[]) => TRow[];                    /** 查询多行记录 */
  readonly run: (sqlText: string, params?: readonly unknown[]) => { readonly changes: number };    /** 执行写操作 SQL */
  readonly transaction: <TResult>(fn: () => TResult) => TResult;                                   /** 在事务内同步执行回调 */
}

/** 供链接解析与权限裁剪使用的轻量文档索引视图。 */
export interface BacklinkDocSnapshot {
  readonly id: string;                                  /** 文档唯一 ID */
  readonly title: string;                               /** 文档标题 */
  readonly docType: string;                             /** 文档类型（markdown / canvas / tutorial） */
  readonly status: string;                              /** 文档状态（active / archived） */
  readonly content: string;                             /** 文档完整 Markdown 正文 */
  readonly canvasNodeDocIds?: readonly string[];        /** 可选画布节点引用的关联文档 ID 列表 */
  readonly tags?: readonly string[];                    /** 可选文档标签数组 */
  readonly meta?: Readonly<Record<string, unknown>>;    /** 可选文档扩展元数据 */
}

/** `kb_links` 边表持久记录结构。 */
export interface KbLinkEdgeRecord {
  readonly id: number;            /** 边自增主键 ID */
  readonly srcUrn: string;        /** 来源实体 URN */
  readonly dstUrn: string;        /** 目标实体 URN（未解析双链为空串） */
  readonly rawTarget: string;     /** 原始目标文本或展示标签 */
  readonly linkType: string;      /** 边类型（wikilink / canvas / kb_ref / manual 等） */
  readonly anchor: string;        /** 可选小节或块锚点 */
  readonly snippet: string;       /** 关联上下文摘要片段 */
  readonly updatedAt: number;     /** 最近更新毫秒时间戳 */
}

/** 单条文档出链或反向链接 API 返回项。 */
export interface ResolvedLinkItem {
  readonly urn: string;                    /** 对端实体 URN */
  readonly docId: string | null;           /** 对端知识库文档 ID（跨实体外部 URN 为 null） */
  readonly entityKind: TriadEntityKind;    /** 对端实体类别（kb / ctlist / mem） */
  readonly entityId: string;               /** 对端实体 ID */
  readonly title: string;                  /** 对端文档标题或外部实体展示标签 */
  readonly linkType: string;               /** 链接类型（wikilink / canvas / kb_ref / manual 等） */
  readonly snippet: string;                /** 上下文摘要片段 */
  readonly anchor: string;                 /** 可选锚点文本 */
  readonly rawTarget: string;              /** 原始引用目标文本 */
}

/** 单条未解析 `[[双链]]` 目标提示项。 */
export interface UnresolvedLinkTarget {
  readonly rawTarget: string;     /** 未匹配到已有文档的目标标题或 ID */
  readonly anchor: string;        /** 可选小节锚点 */
  readonly linkType: string;      /** 链接来源类型（wikilink / canvas） */
  readonly snippet: string;       /** 引用上下文摘要片段 */
}

/** `GET /api/knowledge/docs/:id/links` 响应主体数据。 */
export interface DocLinksQueryResult {
  readonly docId: string;                                         /** 当前文档 ID */
  readonly urn: string;                                           /** 当前文档标准 URN */
  readonly outgoing: readonly ResolvedLinkItem[];                 /** 已解析出链列表（含站内文档与外部 URN） */
  readonly backlinks: readonly ResolvedLinkItem[];                /** 指向本文的反向链接列表（已按权限裁剪） */
  readonly unresolvedTargets: readonly UnresolvedLinkTarget[];    /** 尚未解析匹配的出链目标列表 */
}

/** `BacklinkIndex` 构造入参（`#783`）。 */
export interface BacklinkIndexOptions {
  readonly sql: KbLinksSqlAdapter;       /** 轻量 SQL 执行适配器 */
  readonly maxLinksPerDoc?: number;      /** 可选单文档双链上限（默认 200） */
}

/** `parseMarkdownWikiLinks` 入参（`#783`）。 */
export interface ParseMarkdownWikiLinksInput {
  readonly content: string;              /** 原始 Markdown 正文 */
  readonly maxLinks?: number;            /** 可选最大提取条数上限（默认 200） */
}

/** `syncDocLinks` 入参（`#783`）。 */
export interface SyncDocLinksInput {
  readonly doc: BacklinkDocSnapshot;                   /** 待同步的源文档快照 */
  readonly allDocs: readonly BacklinkDocSnapshot[];    /** 当前活跃文档集合（用于解析标题与 ID） */
  readonly previousTitle?: string;                     /** 可选修改前的旧标题（用于重算失效入链） */
  readonly nowMs?: number;                             /** 可选写入时间戳（默认 Date.now()） */
}

/** `createExplicitLink` 入参（`#783`）。 */
export interface CreateExplicitLinkInput {
  readonly srcUrn: string;        /** 来源 URN（须满足白名单格式） */
  readonly dstUrn: string;        /** 目标 URN（须满足白名单格式） */
  readonly linkType?: string;     /** 可选显式边类型（默认 `kb_ref`） */
  readonly rawTarget?: string;    /** 可选可读标签或目标描述 */
  readonly snippet?: string;      /** 可选关联上下文摘要 */
  readonly nowMs?: number;        /** 可选时间戳 */
}

/** `deleteExplicitLink` 入参（`#783`）。 */
export interface DeleteExplicitLinkInput {
  readonly id?: number;          /** 可选边主键 ID */
  readonly srcUrn?: string;      /** 可选来源 URN */
  readonly dstUrn?: string;      /** 可选目标 URN */
  readonly linkType?: string;    /** 可选边类型过滤 */
}

/** `getDocLinks` 入参（`#783`）。 */
export interface GetDocLinksInput {
  readonly docId: string;                                         /** 目标文档 ID */
  readonly allDocs: readonly BacklinkDocSnapshot[];               /** 全库活跃文档集合 */
  readonly canReadDoc?: (doc: BacklinkDocSnapshot) => boolean;    /** 可选文档可读性裁剪回调 */
}

/** 双向链接索引参数校验错误。 */
export class BacklinkIndexError extends Error {
  readonly statusCode: number;    /** 建议 HTTP 响应状态码 */
  readonly code: string;          /** 结构化业务错误码 */

  /**
   * 构造双向链接索引业务错误。
   * @param statusCode HTTP 状态码。
   * @param code 结构化错误码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'BacklinkIndexError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 数据库 `kb_links` 原始行结构。 */
interface RawKbLinkRow {
  readonly id: number;            /** 边自增主键 */
  readonly src_urn: string;       /** 来源 URN */
  readonly dst_urn: string;       /** 目标 URN */
  readonly raw_target: string;    /** 原始目标文本 */
  readonly link_type: string;     /** 边类型 */
  readonly anchor: string;        /** 锚点文本 */
  readonly snippet: string;       /** 上下文片段 */
  readonly updated_at: number;    /** 更新时间戳 */
}

/**
 * 转义 SQLite `LIKE` 模式中的通配符字符（`\`、`%`、`_`），配合 `ESCAPE '\'` 实现字面量精确前缀匹配。
 * @param raw 原始文本。
 * @returns 转义后的字面量匹配串。
 */
export function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/gu, (matchedChar) => `\\${matchedChar}`);
}

/**
 * 钳制正整数到指定闭区间。
 * @param rawVal 原始数值。
 * @param defaultVal 缺省值。
 * @param minVal 最小允许值。
 * @param maxVal 最大允许值。
 * @returns 钳制后的整数值。
 */
function clampInteger(rawVal: number | undefined, defaultVal: number, minVal: number, maxVal: number): number {
  if (rawVal === undefined || !Number.isFinite(rawVal)) return defaultVal;

  const floored = Math.floor(rawVal);
  if (floored < minVal) return minVal;
  if (floored > maxVal) return maxVal;

  return floored;
}

/**
 * 构造知识库文档标准 URN（`jimu://kb/<docId>`，锚点合法时可附加 `#<anchor>`）。
 * @param input 文档 ID 与可选锚点。
 * @returns 规范化 URN 字符串。
 */
export function buildKbDocUrn(input: {
  readonly docId: string;      /** 知识库文档 ID */
  readonly anchor?: string;    /** 可选合法锚点片段 */
}): string {
  const cleanDocId = input.docId.trim();
  const baseUrn = `jimu://kb/${cleanDocId}`;
  const cleanAnchor = (input.anchor ?? '').trim();
  if (cleanAnchor.length > 0 && SAFE_URN_FRAGMENT_PATTERN.test(cleanAnchor)) {
    return `${baseUrn}#${cleanAnchor}`;
  }
  return baseUrn;
}

/**
 * 校验并解析三栏 URN（严格遵循 `jimu://(kb|ctlist|mem)/[a-zA-Z0-9._-]+(?:#[a-zA-Z0-9._-]+)?` 并拦截 `..` 穿越）。
 * @param input 包含待校验 URN 字符串的入参对象。
 * @returns 解析后的强类型 URN 描述对象；格式非法抛出 400 `BacklinkIndexError`。
 */
export function validateTriadUrn(input: { readonly urn: string }): ParsedTriadUrn {
  if (typeof input.urn !== 'string') {
    throw new BacklinkIndexError(400, 'BAD_URN', 'URN 必须为非空字符串');
  }
  const cleanUrn = input.urn.trim();
  if (cleanUrn.length === 0 || cleanUrn.length > 256 || !TRIAD_URN_PATTERN.test(cleanUrn)) {
    throw new BacklinkIndexError(
      400,
      'BAD_URN',
      `非法 URN 格式，仅允许 jimu://(kb|ctlist|mem)/<id>[#<anchor>]：${cleanUrn}`,
    );
  }

  const withoutScheme = cleanUrn.slice('jimu://'.length);
  const slashIdx = withoutScheme.indexOf('/');
  const kind = withoutScheme.slice(0, slashIdx) as TriadEntityKind;
  const remainder = withoutScheme.slice(slashIdx + 1);
  const hashIdx = remainder.indexOf('#');

  let entityId = remainder;
  let anchor = '';
  if (hashIdx >= 0) {
    entityId = remainder.slice(0, hashIdx);
    anchor = remainder.slice(hashIdx + 1);
  }

  if (
    entityId === '.'
    || entityId === '..'
    || entityId.includes('..')
    || anchor === '.'
    || anchor === '..'
    || anchor.includes('..')
  ) {
    throw new BacklinkIndexError(400, 'BAD_URN', `URN 禁止包含路径穿越段：${cleanUrn}`);
  }

  return {
    urn: cleanUrn,
    baseUrn: `jimu://${kind}/${entityId}`,
    kind,
    entityId,
    anchor,
  };
}

/**
 * 安全尝试解析三栏 URN（不抛异常，非法时返回 undefined）。
 * @param input 待解析 URN 字符串。
 * @returns 解析结果或 undefined。
 */
export function parseTriadUrnSafe(input: { readonly urn: string }): ParsedTriadUrn | undefined {
  try {
    return validateTriadUrn({ urn: input.urn });
  } catch {
    return undefined;
  }
}

/**
 * 校验显式边类型字符串（非空且仅含小写字母/数字/下划线/短横线，且不占用系统自动类型）。
 * @param rawLinkType 可选原始边类型文本。
 * @returns 规范化边类型字符串。
 */
function normalizeExplicitLinkType(rawLinkType: string | undefined): string {
  if (rawLinkType === undefined || rawLinkType.trim().length === 0) return 'kb_ref';

  const cleanType = rawLinkType.trim().toLowerCase();
  if (!SAFE_LINK_TYPE_PATTERN.test(cleanType)) {
    throw new BacklinkIndexError(400, 'BAD_LINK_TYPE', `非法链接类型：${rawLinkType}`);
  }
  if (AUTO_EXTRACTED_LINK_TYPES.has(cleanType)) {
    throw new BacklinkIndexError(400, 'BAD_LINK_TYPE', `显式绑定禁止使用系统自动边类型：${cleanType}`);
  }
  return cleanType;
}

/**
 * 提取单行上下文摘要（规范化多余空白并限制在 160 字符内）。
 * @param rawLine 原始单行文本。
 * @param matchOffset 命中位置偏移量。
 * @returns 紧凑单行摘要。
 */
function buildLineSnippet(rawLine: string, matchOffset: number): string {
  const maxLen = 160;
  const normalized = rawLine.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxLen) return normalized;

  const start = Math.max(0, Math.min(matchOffset - 40, normalized.length - maxLen));
  const end = Math.min(normalized.length, start + maxLen);
  let excerpt = normalized.slice(start, end);
  if (start > 0) {
    excerpt = `...${excerpt}`;
  }
  if (end < normalized.length) {
    excerpt = `${excerpt}...`;
  }
  return excerpt;
}

/**
 * 检测某行是否为 Markdown 围栏代码块起始标记（支持 3 个及以上反引号或波浪号）。
 * @param line 单行文本。
 * @returns 围栏字符与长度，非围栏起始行返回 null。
 */
function detectFenceOpen(line: string): { readonly char: '`' | '~'; readonly length: number } | null {
  const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
  if (match === null) return null;

  const fenceToken = match[1] ?? '';
  const infoString = match[2] ?? '';
  const fenceChar = fenceToken[0] as '`' | '~';
  //M 遵循 CommonMark：反引号围栏的 info string 不得包含反引号，避免把行内多反引号代码误判为围栏起始。
  if (fenceChar === '`' && infoString.includes('`')) return null;

  return { char: fenceChar, length: fenceToken.length };
}

/**
 * 检测某行是否闭合当前已打开的 Markdown 围栏代码块。
 * @param line 单行文本。
 * @param activeFence 当前打开的围栏描述。
 * @returns 闭合返回 true。
 */
function isFenceClose(
  line: string,
  activeFence: { readonly char: '`' | '~'; readonly length: number },
): boolean {
  const trimmedStart = line.replace(/^\s{0,3}/u, '');
  if (!trimmedStart.startsWith(activeFence.char)) return false;

  let runLen = 0;
  while (runLen < trimmedStart.length && trimmedStart[runLen] === activeFence.char) {
    runLen += 1;
  }
  if (runLen < activeFence.length) return false;

  return trimmedStart.slice(runLen).trim().length === 0;
}

/**
 * 在单行普通文本中扫描 `[[双链]]`，严格跳过任意长度反引号包裹的行内代码片段（`` `...` `` / `` ``...`` ``）。
 * @param input 单行内容、行号、收集数组、去重集合与剩余配额。
 */
function scanWikiLinksInLine(input: {
  readonly line: string;                 /** 单行 Markdown 文本 */
  readonly lineNumber: number;           /** 1-based 行号 */
  readonly results: ParsedWikiLink[];    /** 输出结果收集数组 */
  readonly seenKeys: Set<string>;        /** 规范化目标去重集合 */
  readonly maxLinks: number;             /** 单文档最大链接条数上限 */
}): void {
  const lineText = input.line;
  const lineLen = lineText.length;
  let cursor = 0;

  while (cursor < lineLen && input.results.length < input.maxLinks) {
    const ch = lineText[cursor];

    //M 1. 遇到反引号：按 CommonMark 规则精确匹配等长闭合反引号并整段跳过行内代码。
    if (ch === '`') {
      let tickLen = 1;
      while (cursor + tickLen < lineLen && lineText[cursor + tickLen] === '`') {
        tickLen += 1;
      }
      const closeStart = findMatchingBacktickClose(lineText, cursor + tickLen, tickLen);
      if (closeStart >= 0) {
        cursor = closeStart + tickLen;
        continue;
      }
      cursor += tickLen;
      continue;
    }

    //M 2. 遇到非转义 `[[`：扫描至同级 `]]`（禁止跨 `[`、`]` 或反引号）。
    if (ch === '[' && lineText[cursor + 1] === '[') {
      const isEscaped = cursor > 0 && lineText[cursor - 1] === '\\';
      if (isEscaped) {
        cursor += 2;
        continue;
      }

      const closeIdx = lineText.indexOf(']]', cursor + 2);
      if (closeIdx < 0) {
        cursor += 2;
        continue;
      }

      const rawInner = lineText.slice(cursor + 2, closeIdx);
      if (rawInner.includes('[') || rawInner.includes(']')) {
        cursor += 2;
        continue;
      }

      const parsedItem = parseSingleWikiLinkInner({
        rawInner,
        lineText,
        lineNumber: input.lineNumber,
        matchOffset: cursor,
      });
      if (parsedItem !== null) {
        const dedupeKey = `${parsedItem.rawTarget.toLowerCase()}#${parsedItem.anchor.toLowerCase()}`;
        if (!input.seenKeys.has(dedupeKey)) {
          input.seenKeys.add(dedupeKey);
          input.results.push(parsedItem);
        }
      }
      cursor = closeIdx + 2;
      continue;
    }

    cursor += 1;
  }
}

/**
 * 查找与起始长度完全一致的闭合反引号序列起点索引。
 * @param lineText 单行文本。
 * @param fromIdx 搜索起始索引。
 * @param tickLen 期望反引号连续长度。
 * @returns 闭合序列起点索引，未找到返回 -1。
 */
function findMatchingBacktickClose(lineText: string, fromIdx: number, tickLen: number): number {
  let idx = fromIdx;
  const totalLen = lineText.length;
  while (idx < totalLen) {
    if (lineText[idx] !== '`') {
      idx += 1;
      continue;
    }
    let runLen = 1;
    while (idx + runLen < totalLen && lineText[idx + runLen] === '`') {
      runLen += 1;
    }
    if (runLen === tickLen) return idx;

    idx += runLen;
  }
  return -1;
}

/**
 * 解析单条 `[[...]]` 内部文本为目标、小节锚点与别名（支持 `[[docId]]`、`[[标题]]`、`[[目标|别名]]`、`[[目标#小节]]`、`[[目标#小节|别名]]`）。
 * @param input 内部文本及行上下文。
 * @returns 结构化双链对象，目标为空时返回 null。
 */
function parseSingleWikiLinkInner(input: {
  readonly rawInner: string;       /** `[[` 与 `]]` 之间的原始内容 */
  readonly lineText: string;       /** 所在行原文 */
  readonly lineNumber: number;     /** 1-based 行号 */
  readonly matchOffset: number;    /** 行内偏移量 */
}): ParsedWikiLink | null {
  const cleanRaw = input.rawInner.trim();
  if (cleanRaw.length === 0) return null;

  const pipeIdx = cleanRaw.indexOf('|');
  let targetAndAnchor = cleanRaw;
  let alias = '';
  if (pipeIdx >= 0) {
    targetAndAnchor = cleanRaw.slice(0, pipeIdx).trim();
    alias = cleanRaw.slice(pipeIdx + 1).trim();
  }

  const hashIdx = targetAndAnchor.indexOf('#');
  let rawTarget = targetAndAnchor;
  let anchor = '';
  if (hashIdx >= 0) {
    rawTarget = targetAndAnchor.slice(0, hashIdx).trim();
    anchor = targetAndAnchor.slice(hashIdx + 1).trim();
  }
  if (rawTarget.length === 0) return null;

  return {
    rawText: cleanRaw,
    rawTarget,
    anchor,
    alias,
    snippet: buildLineSnippet(input.lineText, input.matchOffset),
    lineNumber: input.lineNumber,
  };
}

/**
 * 纯函数解析 Markdown 正文中的全部 `[[双链]]`：
 * 严格跳过围栏代码块（```` ```...``` ```` / `~~~...~~~`）与行内代码（`` `...` ``），并受单文档链接上限保护防 DoS。
 * @param input Markdown 正文与可选链接数上限。
 * @returns 去重后的结构化双链数组。
 */
export function parseMarkdownWikiLinks(input: ParseMarkdownWikiLinksInput): ParsedWikiLink[] {
  if (typeof input.content !== 'string' || input.content.length === 0) return [];

  const maxLinks = clampInteger(
    input.maxLinks,
    DEFAULT_MAX_WIKILINKS_PER_DOC,
    1,
    HARD_MAX_WIKILINKS_PER_DOC,
  );
  const lines = input.content.split(/\r?\n/u);
  const results: ParsedWikiLink[] = [];
  const seenKeys = new Set<string>();
  let activeFence: { readonly char: '`' | '~'; readonly length: number } | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    if (results.length >= maxLinks) {
      break;
    }

    const currentLine = lines[lineIdx] ?? '';
    if (activeFence !== null) {
      if (isFenceClose(currentLine, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const openedFence = detectFenceOpen(currentLine);
    if (openedFence !== null) {
      activeFence = openedFence;
      continue;
    }

    scanWikiLinksInLine({
      line: currentLine,
      lineNumber: lineIdx + 1,
      results,
      seenKeys,
      maxLinks,
    });
  }

  return results;
}

/**
 * 将数据库原始 `kb_links` 行转换为强类型 `KbLinkEdgeRecord`。
 * @param row 原始数据库行。
 * @returns 强类型边记录。
 */
function mapRawLinkRow(row: RawKbLinkRow): KbLinkEdgeRecord {
  return {
    id: row.id,
    srcUrn: row.src_urn,
    dstUrn: row.dst_urn,
    rawTarget: row.raw_target,
    linkType: row.link_type,
    anchor: row.anchor,
    snippet: row.snippet,
    updatedAt: row.updated_at,
  };
}

/** 活跃文档 ID 与小写标题双索引查找映射。 */
interface DocLookupMaps {
  readonly byId: ReadonlyMap<string, BacklinkDocSnapshot>;            /** 按文档 ID 只读索引表 */
  readonly byLowerTitle: ReadonlyMap<string, BacklinkDocSnapshot>;    /** 按小写标题只读索引表 */
}

/**
 * 构建文档 ID 与小写标题双索引映射，供双链目标 O(1) 解析。
 * @param allDocs 全库活跃文档集合。
 * @returns ID 映射与小写标题映射。
 */
function buildDocLookupMaps(allDocs: readonly BacklinkDocSnapshot[]): DocLookupMaps {
  const byId = new Map<string, BacklinkDocSnapshot>();
  const byLowerTitle = new Map<string, BacklinkDocSnapshot>();
  for (const docItem of allDocs) {
    if (docItem.status !== 'active') {
      continue;
    }

    byId.set(docItem.id, docItem);
    const lowerTitle = docItem.title.trim().toLowerCase();
    if (lowerTitle.length > 0 && !byLowerTitle.has(lowerTitle)) {
      byLowerTitle.set(lowerTitle, docItem);
    }
  }
  return { byId, byLowerTitle };
}

/**
 * 按 ID 精确优先、标题大小写不敏感次之解析双链目标文档。
 * @param targetText 目标 ID 或标题文本。
 * @param lookup 文档查找映射表。
 * @returns 命中的文档快照或 undefined。
 */
function resolveTargetDoc(targetText: string, lookup: DocLookupMaps): BacklinkDocSnapshot | undefined {
  const clean = targetText.trim();
  if (clean.length === 0) return undefined;

  const byId = lookup.byId.get(clean);
  if (byId !== undefined) return byId;

  return lookup.byLowerTitle.get(clean.toLowerCase());
}

/**
 * 判断某篇知识库文档对当前鉴权角色与权限范围是否可读（绝不向受限角色泄露私密或越界文档）。
 * @param input 角色信息、权限边界与目标文档快照。
 * @returns 可读返回 true。
 */
export function canAuthReadKnowledgeDoc(input: {
  readonly role: security.AuthRole;                  /** 当前请求鉴权角色 */
  readonly userId?: string;                          /** 当前登录用户 ID */
  readonly allowedWorkspaces?: readonly string[];    /** 可选工作区白名单 */
  readonly allowedTags?: readonly string[];          /** 可选标签白名单 */
  readonly doc: BacklinkDocSnapshot;                 /** 待校验文档快照 */
}): boolean {
  if (input.role === 'anonymous') return false;
  if (input.role === 'boss_admin') return true;

  const docMeta = input.doc.meta ?? {};
  const docTags = input.doc.tags ?? [];
  const lowerTags = new Set(docTags.map((tagVal) => tagVal.trim().toLowerCase()));

  const isMarkedPrivate =
    docMeta['private'] === true
    || docMeta['visibility'] === 'private'
    || lowerTags.has('private')
    || lowerTags.has('私密')
    || lowerTags.has('权限.私密');

  if (isMarkedPrivate) {
    let ownerId = '';
    if (typeof docMeta['ownerId'] === 'string') {
      ownerId = docMeta['ownerId'].trim();
    }
    if (ownerId.length === 0 || input.userId === undefined || input.userId.trim() !== ownerId) {
      return false;
    }
  }

  if (input.allowedWorkspaces !== undefined) {
    let docWorkspace = '';
    if (typeof docMeta['workspace'] === 'string') {
      docWorkspace = docMeta['workspace'].trim();
    }
    if (docWorkspace.length > 0 && !input.allowedWorkspaces.includes(docWorkspace)) return false;
    if (docMeta['visibility'] === 'workspace' && docWorkspace.length === 0) return false;
  }

  if (input.allowedTags !== undefined && input.allowedTags.length > 0) {
    let matchedTag = false;
    for (const allowedTag of input.allowedTags) {
      if (lowerTags.has(allowedTag.trim().toLowerCase())) {
        matchedTag = true;
        break;
      }
    }
    if (!matchedTag) return false;
  }

  return true;
}

/**
 * 知识库双向链接与三栏 URN 边索引管理器（零旧表迁表，仅维护独立 `kb_links` 表）。
 */
export class BacklinkIndex {
  private readonly sql: KbLinksSqlAdapter;       /** 轻量 SQL 执行适配器 */
  private readonly maxLinksPerDoc: number;       /** 单文档最大双链上限 */
  private schemaReady = false;                   /** 边表是否已完成初始化 */
  private autoLinksIndexedOnce = false;          /** 本实例是否已完成一次历史文档自动双链惰性检查 */

  /**
   * 构造双向链接索引管理器实例。
   * @param options SQL 适配器与链接上限配置。
   */
  constructor(options: BacklinkIndexOptions) {
    this.sql = options.sql;
    this.maxLinksPerDoc = clampInteger(
      options.maxLinksPerDoc,
      DEFAULT_MAX_WIKILINKS_PER_DOC,
      1,
      HARD_MAX_WIKILINKS_PER_DOC,
    );
  }

  /**
   * 零旧表迁表初始化独立 `kb_links` 边表及索引；若库中存在 `kb_schema_version` 则遵循 `#762` 校验并登记组件版本。
   */
  ensureSchema(): void {
    if (this.schemaReady) return;

    const versionTableRow = this.sql.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kb_schema_version';",
    );
    const linksTableRow = this.sql.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${KB_LINKS_TABLE}';`,
    );

    if (versionTableRow !== null && linksTableRow !== null) {
      const existingVer = this.sql.get<{ version: number }>(
        'SELECT version FROM kb_schema_version WHERE component = ?;',
        [KB_LINKS_COMPONENT],
      );
      if (existingVer !== null && existingVer.version !== KB_LINKS_VERSION) {
        throw new BacklinkIndexError(
          500,
          'SCHEMA_VERSION_MISMATCH',
          `知识库双向链接边表组件版本不匹配（期望 ${String(KB_LINKS_VERSION)}，实际 ${String(existingVer.version)}）`,
        );
      }
    }

    this.sql.transaction(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${KB_LINKS_TABLE} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          src_urn TEXT NOT NULL,
          dst_urn TEXT NOT NULL,
          raw_target TEXT NOT NULL DEFAULT '',
          link_type TEXT NOT NULL DEFAULT 'wikilink',
          anchor TEXT NOT NULL DEFAULT '',
          snippet TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_kb_links_src
          ON ${KB_LINKS_TABLE} (src_urn);

        CREATE INDEX IF NOT EXISTS idx_kb_links_dst
          ON ${KB_LINKS_TABLE} (dst_urn);

        CREATE INDEX IF NOT EXISTS idx_kb_links_type_raw
          ON ${KB_LINKS_TABLE} (link_type, raw_target);
      `);

      if (versionTableRow !== null) {
        this.sql.run(
          `INSERT OR IGNORE INTO kb_schema_version (component, version, updated_at)
           VALUES (?, ?, ?);`,
          [KB_LINKS_COMPONENT, KB_LINKS_VERSION, Date.now()],
        );
      }
    });

    this.schemaReady = true;
  }

  /**
   * 查询边表当前记录总数。
   * @returns `kb_links` 总行数。
   */
  getTotalEdgeCount(): number {
    this.ensureSchema();
    const row = this.sql.get<{ total: number }>(`SELECT COUNT(*) AS total FROM ${KB_LINKS_TABLE};`);
    if (row === null) return 0;

    return row.total;
  }

  /**
   * 查询边表中是否已存在文档自动提取的 `wikilink` 或 `canvas` 边（用于防止先插入显式 URN 边短路掉老库惰性建索引）。
   * @returns 存在任意自动提取文档边返回 true，否则返回 false。
   */
  hasIndexedDocLinks(): boolean {
    this.ensureSchema();
    const row = this.sql.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM ${KB_LINKS_TABLE} WHERE link_type IN ('wikilink', 'canvas');`,
    );
    if (row === null) return false;

    return row.total > 0;
  }

  /**
   * 按自增主键 ID 查询单条边记录（供 DELETE /links 权限校验定位源/目标 URN，杜绝 IDOR）。
   * @param input 包含目标边主键 ID 的入参对象。
   * @returns 命中的边记录或 undefined。
   */
  getLinkById(input: { readonly id: number }): KbLinkEdgeRecord | undefined {
    this.ensureSchema();
    if (!Number.isInteger(input.id) || input.id <= 0) return undefined;

    const row = this.sql.get<RawKbLinkRow>(
      `SELECT * FROM ${KB_LINKS_TABLE} WHERE id = ?;`,
      [input.id],
    );
    if (row === null) return undefined;

    return mapRawLinkRow(row);
  }

  /**
   * 惰性全量同步：若边表尚无自动提取文档边（`wikilink`/`canvas`）且存在活跃文档，自动对全量文档执行一次出链解析建索引。
   * @param input 当前全库活跃文档列表。
   * @returns 实际触发全量重建返回 true，否则返回 false。
   */
  ensurePopulated(input: { readonly allDocs: readonly BacklinkDocSnapshot[] }): boolean {
    this.ensureSchema();
    if (this.autoLinksIndexedOnce) return false;
    if (input.allDocs.length === 0) return false;

    if (this.hasIndexedDocLinks()) {
      this.autoLinksIndexedOnce = true;
      return false;
    }

    this.reindexAllDocs({ allDocs: input.allDocs });
    return true;
  }

  /**
   * 重建全库所有活跃文档的自动提取链接（仅清理并重写 `wikilink` 与 `canvas` 边，完整保留显式跨实体 URN 绑定）。
   * @param input 全库文档快照列表与可选时间戳。
   * @returns 本次重建的文档数与写入边数。
   */
  reindexAllDocs(input: {
    readonly allDocs: readonly BacklinkDocSnapshot[];    /** 全库文档快照集合 */
    readonly nowMs?: number;                             /** 可选时间戳 */
  }): { readonly indexedDocs: number; readonly edgeCount: number } {
    this.ensureSchema();
    this.autoLinksIndexedOnce = true;
    const nowTs = input.nowMs ?? Date.now();
    const lookup = buildDocLookupMaps(input.allDocs);
    let indexedDocs = 0;
    let edgeCount = 0;

    this.sql.transaction(() => {
      this.sql.run(`DELETE FROM ${KB_LINKS_TABLE} WHERE link_type IN ('wikilink', 'canvas');`);
      for (const docItem of input.allDocs) {
        if (docItem.status !== 'active') {
          continue;
        }

        indexedDocs += 1;
        edgeCount += this.insertAutoLinksForDocInTx({
          doc: docItem,
          lookup,
          nowTs,
        });
      }
    });

    return { indexedDocs, edgeCount };
  }

  /**
   * 同步单篇文档的出链并顺带收敛受影响的入链解析状态（用于文档新增或更新时自动调用）。
   * @param input 变更文档、全库活跃文档与可选旧标题。
   * @returns 写入的自动出链条数。
   */
  syncDocLinks(input: SyncDocLinksInput): number {
    this.ensureSchema();
    const nowTs = input.nowMs ?? Date.now();
    const srcUrn = buildKbDocUrn({ docId: input.doc.id });
    const lookup = buildDocLookupMaps(input.allDocs);
    let insertedCount = 0;

    this.sql.transaction(() => {
      this.sql.run(
        `DELETE FROM ${KB_LINKS_TABLE}
         WHERE src_urn = ? AND link_type IN ('wikilink', 'canvas');`,
        [srcUrn],
      );

      if (input.doc.status === 'active') {
        insertedCount = this.insertAutoLinksForDocInTx({
          doc: input.doc,
          lookup,
          nowTs,
        });

        //G 当新建或改名文档后，仅收敛仍为未解析（dst_urn = ''）的自动双链与画布边，严禁劫持已解析指向同名旧文档的边。
        const lowerTitle = input.doc.title.trim().toLowerCase();
        this.sql.run(
          `UPDATE ${KB_LINKS_TABLE}
           SET dst_urn = ?, updated_at = ?
           WHERE link_type IN ('wikilink', 'canvas')
             AND dst_urn = ''
             AND src_urn != ?
             AND (raw_target = ? OR LOWER(raw_target) = ?);`,
          [srcUrn, nowTs, srcUrn, input.doc.id, lowerTitle],
        );
      }

      //M 若文档状态改为归档，清除指向该文档的自动解析边目标，避免归档文档污染活跃反链。
      if (input.doc.status !== 'active') {
        this.sql.run(
          `UPDATE ${KB_LINKS_TABLE}
           SET dst_urn = '', updated_at = ?
           WHERE link_type IN ('wikilink', 'canvas') AND dst_urn = ?;`,
          [nowTs, srcUrn],
        );
      }

      //M 若文档标题变更，重新核验既有指向本文档的标题型双链，不再匹配新标题时退回未解析或改指同名新文档。
      const prevTitle = (input.previousTitle ?? '').trim();
      if (prevTitle.length > 0 && prevTitle.toLowerCase() !== input.doc.title.trim().toLowerCase()) {
        const incomingRows = this.sql.all<RawKbLinkRow>(
          `SELECT * FROM ${KB_LINKS_TABLE}
           WHERE link_type = 'wikilink' AND dst_urn = ?;`,
          [srcUrn],
        );
        for (const incomingRow of incomingRows) {
          if (incomingRow.raw_target === input.doc.id) {
            continue;
          }

          const reResolved = resolveTargetDoc(incomingRow.raw_target, lookup);
          let nextDstUrn = '';
          if (reResolved !== undefined) {
            nextDstUrn = buildKbDocUrn({ docId: reResolved.id });
          }
          if (nextDstUrn !== incomingRow.dst_urn) {
            this.sql.run(
              `UPDATE ${KB_LINKS_TABLE} SET dst_urn = ?, updated_at = ? WHERE id = ?;`,
              [nextDstUrn, nowTs, incomingRow.id],
            );
          }
        }
      }
    });

    return insertedCount;
  }

  /**
   * 清理已删除文档关联的全部出链与入链脏边：
   * 删除该文档发出的所有边、删除显式/画布指向该文档的边，并将其他文档指向它的双链重算或降级为未解析，确保零残留脏边。
   * @param input 已删除文档 ID 及剩余活跃文档列表。
   */
  removeDocLinks(input: {
    readonly docId: string;                                    /** 已删除的文档 ID */
    readonly remainingDocs: readonly BacklinkDocSnapshot[];    /** 剩余活跃文档快照（用于重算同名双链） */
    readonly nowMs?: number;                                   /** 可选时间戳 */
  }): void {
    this.ensureSchema();
    const nowTs = input.nowMs ?? Date.now();
    const docUrn = buildKbDocUrn({ docId: input.docId });
    const docAnchorPrefix = `${escapeSqlLikePattern(docUrn)}#%`;
    const lookup = buildDocLookupMaps(input.remainingDocs);

    this.sql.transaction(() => {
      //M 1. 删除从被删文档出发的全部出链（含自动提取边与显式绑定边；ESCAPE '\' 防止 _/% 误删其他文档边）。
      this.sql.run(
        `DELETE FROM ${KB_LINKS_TABLE} WHERE src_urn = ? OR src_urn LIKE ? ESCAPE '\\';`,
        [docUrn, docAnchorPrefix],
      );

      //M 2. 删除所有非 wikilink 指向被删文档的边（含显式跨实体 URN 边与画布关联边）。
      this.sql.run(
        `DELETE FROM ${KB_LINKS_TABLE}
         WHERE link_type != 'wikilink' AND (dst_urn = ? OR dst_urn LIKE ? ESCAPE '\\');`,
        [docUrn, docAnchorPrefix],
      );

      //M 3. 其他文档正文中仍保留的 `[[目标]]` 双链：重算或降级为未解析（dst_urn=''），彻底消除指向已删文档的脏边。
      const danglingWikiRows = this.sql.all<RawKbLinkRow>(
        `SELECT * FROM ${KB_LINKS_TABLE}
         WHERE link_type = 'wikilink' AND (dst_urn = ? OR dst_urn LIKE ? ESCAPE '\\');`,
        [docUrn, docAnchorPrefix],
      );
      for (const row of danglingWikiRows) {
        const replacement = resolveTargetDoc(row.raw_target, lookup);
        let nextDstUrn = '';
        if (replacement !== undefined) {
          nextDstUrn = buildKbDocUrn({ docId: replacement.id });
        }
        this.sql.run(
          `UPDATE ${KB_LINKS_TABLE} SET dst_urn = ?, updated_at = ? WHERE id = ?;`,
          [nextDstUrn, nowTs, row.id],
        );
      }
    });
  }

  /**
   * 显式绑定跨实体 URN 关联边（如 `jimu://ctlist/<itemId>` ↔ `jimu://kb/<docId>`），同三元组幂等更新。
   * @param input 来源 URN、目标 URN、边类型及可选标签与摘要。
   * @returns 落库后的边记录。
   */
  createExplicitLink(input: CreateExplicitLinkInput): KbLinkEdgeRecord {
    this.ensureSchema();
    const parsedSrc = validateTriadUrn({ urn: input.srcUrn });
    const parsedDst = validateTriadUrn({ urn: input.dstUrn });
    if (parsedSrc.urn === parsedDst.urn) {
      throw new BacklinkIndexError(400, 'SELF_LINK_FORBIDDEN', '禁止创建指向自身的关联边');
    }

    const linkType = normalizeExplicitLinkType(input.linkType);
    let rawTarget = parsedDst.urn;
    if (typeof input.rawTarget === 'string' && input.rawTarget.trim().length > 0) {
      rawTarget = input.rawTarget.trim().slice(0, 200);
    }
    let snippet = '';
    if (typeof input.snippet === 'string') {
      snippet = input.snippet.trim().slice(0, 300);
    }
    const nowTs = input.nowMs ?? Date.now();

    return this.sql.transaction(() => {
      const existing = this.sql.get<RawKbLinkRow>(
        `SELECT * FROM ${KB_LINKS_TABLE}
         WHERE src_urn = ? AND dst_urn = ? AND link_type = ?;`,
        [parsedSrc.urn, parsedDst.urn, linkType],
      );
      if (existing !== null) {
        this.sql.run(
          `UPDATE ${KB_LINKS_TABLE}
           SET raw_target = ?, anchor = ?, snippet = ?, updated_at = ?
           WHERE id = ?;`,
          [rawTarget, parsedDst.anchor, snippet, nowTs, existing.id],
        );
        const refreshed = this.sql.get<RawKbLinkRow>(
          `SELECT * FROM ${KB_LINKS_TABLE} WHERE id = ?;`,
          [existing.id],
        );
        if (refreshed !== null) return mapRawLinkRow(refreshed);
      }

      this.sql.run(
        `INSERT INTO ${KB_LINKS_TABLE} (
           src_urn, dst_urn, raw_target, link_type, anchor, snippet, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?);`,
        [parsedSrc.urn, parsedDst.urn, rawTarget, linkType, parsedDst.anchor, snippet, nowTs],
      );
      const created = this.sql.get<RawKbLinkRow>(
        `SELECT * FROM ${KB_LINKS_TABLE}
         WHERE src_urn = ? AND dst_urn = ? AND link_type = ?
         ORDER BY id DESC LIMIT 1;`,
        [parsedSrc.urn, parsedDst.urn, linkType],
      );
      if (created === null) {
        throw new BacklinkIndexError(500, 'LINK_INSERT_FAILED', '写入跨实体关联边失败');
      }
      return mapRawLinkRow(created);
    });
  }

  /**
   * 解除显式跨实体 URN 关联边（支持按 `id` 或按 `(srcUrn, dstUrn[, linkType])` 删除）。
   * @param input 删除定位参数。
   * @returns 是否真实删除了边及删除行数。
   */
  deleteExplicitLink(input: DeleteExplicitLinkInput): { readonly deleted: boolean; readonly deletedCount: number } {
    this.ensureSchema();
    if (input.id !== undefined) {
      if (!Number.isInteger(input.id) || input.id <= 0) {
        throw new BacklinkIndexError(400, 'BAD_LINK_ID', '链接 id 必须为正整数');
      }
      const res = this.sql.run(
        `DELETE FROM ${KB_LINKS_TABLE}
         WHERE id = ? AND link_type NOT IN ('wikilink', 'canvas');`,
        [input.id],
      );
      return { deleted: res.changes > 0, deletedCount: res.changes };
    }

    if (input.srcUrn === undefined || input.dstUrn === undefined) {
      throw new BacklinkIndexError(400, 'BAD_INPUT', '删除链接必须提供 id，或同时提供 srcUrn 与 dstUrn');
    }
    const parsedSrc = validateTriadUrn({ urn: input.srcUrn });
    const parsedDst = validateTriadUrn({ urn: input.dstUrn });

    if (input.linkType !== undefined && input.linkType.trim().length > 0) {
      const normalizedType = normalizeExplicitLinkType(input.linkType);
      const res = this.sql.run(
        `DELETE FROM ${KB_LINKS_TABLE}
         WHERE src_urn = ? AND dst_urn = ? AND link_type = ?;`,
        [parsedSrc.urn, parsedDst.urn, normalizedType],
      );
      return { deleted: res.changes > 0, deletedCount: res.changes };
    }

    const res = this.sql.run(
      `DELETE FROM ${KB_LINKS_TABLE}
       WHERE src_urn = ? AND dst_urn = ? AND link_type NOT IN ('wikilink', 'canvas');`,
      [parsedSrc.urn, parsedDst.urn],
    );
    return { deleted: res.changes > 0, deletedCount: res.changes };
  }

  /**
   * 查询单篇文档的出链、反向链接与未解析双链目标（严格执行可读权限过滤，绝不泄露私密文档标题）。
   * @param input 目标文档 ID、活跃文档列表与可读性判定函数。
   * @returns 出链、反向链接与未解析目标集合。
   */
  getDocLinks(input: GetDocLinksInput): DocLinksQueryResult {
    this.ensureSchema();
    this.ensurePopulated({ allDocs: input.allDocs });

    const docUrn = buildKbDocUrn({ docId: input.docId });
    const docAnchorPrefix = `${escapeSqlLikePattern(docUrn)}#%`;
    const lookup = buildDocLookupMaps(input.allDocs);
    const canRead = input.canReadDoc ?? (() => true);

    const rawOutgoingRows = this.sql.all<RawKbLinkRow>(
      `SELECT * FROM ${KB_LINKS_TABLE}
       WHERE src_urn = ? OR src_urn LIKE ? ESCAPE '\\'
       ORDER BY id ASC;`,
      [docUrn, docAnchorPrefix],
    );

    const outgoing: ResolvedLinkItem[] = [];
    const unresolvedTargets: UnresolvedLinkTarget[] = [];
    const seenOutgoing = new Set<string>();
    const seenUnresolved = new Set<string>();

    for (const row of rawOutgoingRows) {
      if (row.dst_urn.length === 0) {
        const unresolvedKey = `${row.raw_target.toLowerCase()}#${row.anchor.toLowerCase()}#${row.link_type}`;
        if (!seenUnresolved.has(unresolvedKey)) {
          seenUnresolved.add(unresolvedKey);
          unresolvedTargets.push({
            rawTarget: row.raw_target,
            anchor: row.anchor,
            linkType: row.link_type,
            snippet: row.snippet,
          });
        }
        continue;
      }

      const resolvedItem = this.resolveUrnForDisplay({
        targetUrn: row.dst_urn,
        rawTarget: row.raw_target,
        linkType: row.link_type,
        anchor: row.anchor,
        snippet: row.snippet,
        lookup,
        canRead,
      });
      if (resolvedItem === null) {
        continue;
      }

      const outKey = `${resolvedItem.urn}|${resolvedItem.linkType}|${resolvedItem.anchor}`;
      if (seenOutgoing.has(outKey)) {
        continue;
      }
      seenOutgoing.add(outKey);
      outgoing.push(resolvedItem);
    }

    const rawIncomingRows = this.sql.all<RawKbLinkRow>(
      `SELECT * FROM ${KB_LINKS_TABLE}
       WHERE dst_urn = ? OR dst_urn LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC, id DESC;`,
      [docUrn, docAnchorPrefix],
    );

    const backlinks: ResolvedLinkItem[] = [];
    const seenBacklinks = new Set<string>();

    for (const row of rawIncomingRows) {
      if (row.src_urn === docUrn || row.src_urn.startsWith(`${docUrn}#`)) {
        continue;
      }

      const resolvedItem = this.resolveUrnForDisplay({
        targetUrn: row.src_urn,
        rawTarget: row.raw_target,
        linkType: row.link_type,
        anchor: row.anchor,
        snippet: row.snippet,
        lookup,
        canRead,
      });
      if (resolvedItem === null) {
        continue;
      }

      const backKey = `${resolvedItem.urn}|${resolvedItem.linkType}`;
      if (seenBacklinks.has(backKey)) {
        continue;
      }
      seenBacklinks.add(backKey);
      backlinks.push(resolvedItem);
    }

    return {
      docId: input.docId,
      urn: docUrn,
      outgoing,
      backlinks,
      unresolvedTargets,
    };
  }

  /**
   * 列出当前边表中全部已解析边记录（供图谱聚合与诊断调用）。
   * @param input 可选最大条数上限。
   * @returns 已解析边记录列表。
   */
  listResolvedEdges(input?: { readonly limit?: number }): KbLinkEdgeRecord[] {
    this.ensureSchema();
    const limit = clampInteger(input?.limit, HARD_MAX_GRAPH_EDGES, 1, HARD_MAX_GRAPH_EDGES);
    const rows = this.sql.all<RawKbLinkRow>(
      `SELECT * FROM ${KB_LINKS_TABLE}
       WHERE dst_urn != ''
       ORDER BY updated_at DESC, id DESC
       LIMIT ?;`,
      [limit],
    );
    return rows.map((row) => mapRawLinkRow(row));
  }

  /**
   * 在事务内部提取并写入单篇文档的 `wikilink` 与 `canvas` 自动出链记录。
   * @param input 文档快照、文档映射与时间戳。
   * @returns 写入记录条数。
   */
  private insertAutoLinksForDocInTx(input: {
    readonly doc: BacklinkDocSnapshot;    /** 待索引文档快照 */
    readonly lookup: DocLookupMaps;       /** 活跃文档查找映射 */
    readonly nowTs: number;               /** 写入毫秒时间戳 */
  }): number {
    const srcUrn = buildKbDocUrn({ docId: input.doc.id });
    let inserted = 0;

    //M 1. 解析 Markdown 正文中的 [[双链]]（已跳过围栏代码块与行内代码）。
    const wikiLinks = parseMarkdownWikiLinks({
      content: input.doc.content,
      maxLinks: this.maxLinksPerDoc,
    });
    for (const linkItem of wikiLinks) {
      const targetDoc = resolveTargetDoc(linkItem.rawTarget, input.lookup);
      if (targetDoc !== undefined && targetDoc.id === input.doc.id) {
        continue;
      }

      let dstUrn = '';
      if (targetDoc !== undefined) {
        dstUrn = buildKbDocUrn({ docId: targetDoc.id });
      }
      this.sql.run(
        `INSERT INTO ${KB_LINKS_TABLE} (
           src_urn, dst_urn, raw_target, link_type, anchor, snippet, updated_at
         ) VALUES (?, ?, ?, 'wikilink', ?, ?, ?);`,
        [srcUrn, dstUrn, linkItem.rawTarget, linkItem.anchor, linkItem.snippet, input.nowTs],
      );
      inserted += 1;
    }

    //M 2. 提取画布节点关联的知识库文档 ID。
    const canvasDocIds = input.doc.canvasNodeDocIds ?? [];
    const seenCanvasIds = new Set<string>();
    for (const rawDocId of canvasDocIds) {
      const cleanId = rawDocId.trim();
      if (cleanId.length === 0 || cleanId === input.doc.id || seenCanvasIds.has(cleanId)) {
        continue;
      }
      seenCanvasIds.add(cleanId);

      const targetDoc = input.lookup.byId.get(cleanId);
      let dstUrn = '';
      if (targetDoc !== undefined) {
        dstUrn = buildKbDocUrn({ docId: targetDoc.id });
      }
      this.sql.run(
        `INSERT INTO ${KB_LINKS_TABLE} (
           src_urn, dst_urn, raw_target, link_type, anchor, snippet, updated_at
         ) VALUES (?, ?, ?, 'canvas', '', '', ?);`,
        [srcUrn, dstUrn, cleanId, input.nowTs],
      );
      inserted += 1;
    }

    return inserted;
  }

  /**
   * 将边表 URN 映射为前端可读展示项，并对知识库实体强制执行可读权限裁剪。
   * @param input 目标 URN、边字段、文档查找表与权限回调。
   * @returns 可见展示项；若指向无权查看或已删除的知识文档则返回 null。
   */
  private resolveUrnForDisplay(input: {
    readonly targetUrn: string;                                 /** 目标实体 URN */
    readonly rawTarget: string;                                 /** 原始目标文本或标签 */
    readonly linkType: string;                                  /** 链接类型 */
    readonly anchor: string;                                    /** 可选锚点文本 */
    readonly snippet: string;                                   /** 上下文摘要片段 */
    readonly lookup: DocLookupMaps;                             /** 活跃文档查找映射 */
    readonly canRead: (doc: BacklinkDocSnapshot) => boolean;    /** 文档可读性判定回调 */
  }): ResolvedLinkItem | null {
    const parsedUrn = parseTriadUrnSafe({ urn: input.targetUrn });
    if (parsedUrn === undefined) return null;

    if (parsedUrn.kind === 'kb') {
      const kbDoc = input.lookup.byId.get(parsedUrn.entityId);
      if (kbDoc === undefined) return null;
      if (!input.canRead(kbDoc)) return null;

      return {
        urn: parsedUrn.urn,
        docId: kbDoc.id,
        entityKind: 'kb',
        entityId: kbDoc.id,
        title: kbDoc.title,
        linkType: input.linkType,
        snippet: input.snippet,
        anchor: input.anchor || parsedUrn.anchor,
        rawTarget: input.rawTarget,
      };
    }

    let externalTitle = `${parsedUrn.kind}:${parsedUrn.entityId}`;
    if (input.rawTarget.length > 0 && !input.rawTarget.startsWith('jimu://')) {
      externalTitle = input.rawTarget;
    }
    return {
      urn: parsedUrn.urn,
      docId: null,
      entityKind: parsedUrn.kind,
      entityId: parsedUrn.entityId,
      title: externalTitle,
      linkType: input.linkType,
      snippet: input.snippet,
      anchor: input.anchor || parsedUrn.anchor,
      rawTarget: input.rawTarget,
    };
  }
}
