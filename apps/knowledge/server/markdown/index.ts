/**
 * 知识库双层架构核心导出入口（DB 元数据 SSOT 索引契约 + 原生磁盘 `.md` 原子仓储）：
 * 严禁在此目录内引入 `bun:sqlite`，确保底座库驱动隔离规则（Stage2_Db）始终 100% 绿灯。
 */
export {
  KB_CONTENT_REFS_COMPONENT,
  KB_CONTENT_REFS_VERSION,
  KB_DOCS_SUBDIR,
  KnowledgeMarkdownStorageError,
  MarkdownDocStore,
  computeMarkdownSha256,
  validateSafeDocIdentifier,
} from './MarkdownDocStore.ts';
export type {
  DeleteMarkdownDocInput,
  KbContentIntegrityStatus,
  KbContentStorageMode,
  MarkdownDocStoreOptions,
  MarkdownReadResult,
  MarkdownWriteResult,
  ReadMarkdownDocInput,
  SafeDocPathResolution,
  WriteMarkdownDocInput,
} from './MarkdownDocStore.ts';
export {
  BacklinkIndex,
  BacklinkIndexError,
  DEFAULT_MAX_GRAPH_EDGES,
  DEFAULT_MAX_GRAPH_NODES,
  DEFAULT_MAX_WIKILINKS_PER_DOC,
  HARD_MAX_GRAPH_EDGES,
  HARD_MAX_GRAPH_NODES,
  HARD_MAX_WIKILINKS_PER_DOC,
  KB_LINKS_COMPONENT,
  KB_LINKS_TABLE,
  KB_LINKS_VERSION,
  TRIAD_URN_PATTERN,
  buildKbDocUrn,
  canAuthReadKnowledgeDoc,
  escapeSqlLikePattern,
  parseMarkdownWikiLinks,
  parseTriadUrnSafe,
  validateTriadUrn,
} from './BacklinkIndex.ts';
export type {
  BacklinkDocSnapshot,
  BacklinkIndexOptions,
  CreateExplicitLinkInput,
  DeleteExplicitLinkInput,
  DocLinksQueryResult,
  GetDocLinksInput,
  KbLinkEdgeRecord,
  KbLinksSqlAdapter,
  ParsedTriadUrn,
  ParsedWikiLink,
  ResolvedLinkItem,
  SyncDocLinksInput,
  TriadEntityKind,
  UnresolvedLinkTarget,
} from './BacklinkIndex.ts';
