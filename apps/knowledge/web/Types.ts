/**
 * JimuBots v0.8 独立知识库前端强类型契约：
 * 覆盖文档记录、交互画布节点/连线/视口、全库关系图谱、枚举下拉标签与 API 响应模型。
 */

/** 知识库文档类型枚举（Markdown 文档 / 交互画布 / 画布教程）。 */
export type KbDocType = 'markdown' | 'canvas' | 'tutorial';

/** 主题模式枚举（深色 / 浅色）。 */
export type KbThemeMode = 'dark' | 'light';

/** 左侧内置视角筛选枚举。 */
export type KbNavScope = 'all' | 'markdown' | 'canvas' | 'pinned';

/** 顶层主工作视图模式枚举（三栏编辑工作区 / 全库关系图谱）。 */
export type KbViewMode = 'workspace' | 'graph';

/** Markdown 编辑区视图布局枚举（左右分栏 / 仅编辑 / 仅预览）。 */
export type KbMarkdownLayout = 'split' | 'edit' | 'preview';

/** 3 秒自动保存轻量状态枚举。 */
export type KbAutoSaveStatus = 'idle' | 'editing' | 'saving' | 'saved' | 'error';

/** 交互画布视口平移与缩放状态。 */
export interface KbCanvasViewport {
  readonly x: number;       /** 画布水平平移偏移量（像素） */
  readonly y: number;       /** 画布垂直平移偏移量（像素） */
  readonly zoom: number;    /** 画布缩放倍率（0.35 ~ 2.2） */
}

/** 交互画布节点数据结构。 */
export interface KbCanvasNode {
  readonly id: string;             /** 节点唯一标识符 */
  readonly x: number;              /** 节点左上角横坐标 */
  readonly y: number;              /** 节点左上角纵坐标 */
  readonly width: number;          /** 节点卡片宽度 */
  readonly height: number;         /** 节点卡片高度 */
  readonly title: string;          /** 节点标题 */
  readonly summary: string;        /** 节点详细讲解或摘要文本 */
  readonly color: string;          /** 节点主题强调色十六进制或色板键 */
  readonly group?: string;         /** 可选分组标签名称 */
  readonly stepOrder?: number;     /** 可选教程演练步骤序号（正整数） */
  readonly linkedDocId?: string;   /** 可选关联的知识库文档 ID */
}

/** 交互画布有向连线数据结构。 */
export interface KbCanvasEdge {
  readonly id: string;       /** 连线唯一标识符 */
  readonly source: string;   /** 源节点 ID */
  readonly target: string;   /** 目标节点 ID */
  readonly label?: string;   /** 可选连线关系说明标签 */
}

/** 交互画布完整持久化数据结构。 */
export interface KbCanvasData {
  readonly nodes: readonly KbCanvasNode[];   /** 画布全部节点列表 */
  readonly edges: readonly KbCanvasEdge[];   /** 画布全部连线列表 */
  readonly viewport?: KbCanvasViewport;      /** 可选上次保存的视口位置与缩放 */
}

/** 知识库文档列表摘要记录。 */
export interface KbDocSummary {
  readonly id: string;                                  /** 文档唯一 ID */
  readonly title: string;                               /** 文档标题 */
  readonly docType: KbDocType;                          /** 文档类型 */
  readonly tags: readonly string[];                     /** 文档标签列表（含自由标签与 #属性.值 枚举标签） */
  readonly pinned: boolean;                             /** 是否置顶 */
  readonly status?: string;                             /** 可选状态标识 */
  readonly excerpt?: string;                            /** 可选列表摘要片段 */
  readonly summary?: string;                            /** 可选兼容摘要字段 */
  readonly nodeCount?: number;                          /** 可选画布节点计数 */
  readonly edgeCount?: number;                          /** 可选画布连线计数 */
  readonly linkCount?: number;                          /** 可选双链或引用计数 */
  readonly updatedAt: number | string;                  /** 最近更新时间戳或 ISO 字符串 */
  readonly createdAt?: number | string;                 /** 创建时间戳或 ISO 字符串 */
  readonly meta?: Readonly<Record<string, unknown>>;    /** 可选扩展元数据 */
}

/** 知识库文档完整详情记录。 */
export interface KbDocRecord extends KbDocSummary {
  readonly content: string;                                                /** Markdown 正文内容 */
  readonly canvas?: KbCanvasData | null;                                   /** 画布教程模式的节点与连线数据 */
  readonly contentStorage?: 'disk_md' | 'inline';                          /** 正文物理存储模式（磁盘 MD 或旧版行内） */
  readonly contentPath?: string | null;                                    /** 磁盘正文相对路径指针（如 docs/kb_xxx.md） */
  readonly contentHash?: string | null;                                    /** 磁盘正文 SHA-256 摘要（十六进制） */
  readonly contentIntegrity?: string;                                      /** 正文摘要完整性核验结论 */
}

/** 文档反向链接引用项。 */
export interface KbDocLinkRef {
  readonly id: string;            /** 引用来源文档 ID */
  readonly title: string;         /** 引用来源文档标题 */
  readonly docType?: KbDocType;   /** 引用来源文档类型 */
  readonly relation?: string;     /** 引用方式（如 wikilink / canvas） */
  readonly excerpt?: string;      /** 可选引用上下文摘要 */
}

/** 双向链接接口单条已解析出链/反向链接项。 */
export interface KbResolvedLinkItem {
  readonly urn: string;                        /** 对端标准 URN（如 jimu://kb/<id> 或 jimu://ctlist/<id>） */
  readonly docId: string | null;               /** 知识库文档 ID（外部跨实体 URN 为 null） */
  readonly entityKind: 'kb' | 'ctlist' | 'mem';/** 对端实体类别 */
  readonly entityId: string;                   /** 对端实体标识 */
  readonly title: string;                      /** 对端文档标题或外部实体展示名 */
  readonly linkType: string;                   /** 链接类型（wikilink / canvas / kb_ref / manual 等） */
  readonly snippet: string;                    /** 引用上下文摘要片段 */
  readonly anchor: string;                     /** 可选小节或块锚点 */
  readonly rawTarget: string;                  /** 原始目标文本 */
}

/** 双向链接接口单条未解析目标提示项。 */
export interface KbUnresolvedLinkTarget {
  readonly rawTarget: string;     /** 未匹配到已有文档的目标标题或 ID */
  readonly anchor: string;        /** 可选小节锚点 */
  readonly linkType: string;      /** 来源类型 */
  readonly snippet: string;       /** 引用上下文摘要片段 */
}

/** 文档双向链接与反链查询响应。 */
export interface KbDocLinksResponse {
  readonly ok: boolean;                                          /** 请求是否成功 */
  readonly docId: string;                                        /** 当前文档 ID */
  readonly urn: string;                                          /** 当前文档标准 URN */
  readonly outgoing: readonly KbResolvedLinkItem[];              /** 本文引用的已解析出链 */
  readonly backlinks: readonly KbResolvedLinkItem[];             /** 引用本文的反向链接 */
  readonly unresolvedTargets: readonly KbUnresolvedLinkTarget[]; /** 尚未解析匹配的出链目标 */
}

/** 全库标签统计项。 */
export interface KbTagCount {
  readonly tag: string;     /** 归一化标签名称（不含前导 #） */
  readonly count: number;   /** 使用该标签的文档数量 */
}

/** 全库知识关系图谱节点实体类别枚举。 */
export type KbGraphEntityKind = 'kb' | 'ctlist' | 'mem';

/** 全库知识关系图谱节点。 */
export interface KbGraphNode {
  readonly id: string;                       /** 节点唯一 ID（知识文档 ID 或外部实体 URN） */
  readonly title: string;                    /** 节点展示标题 */
  readonly docType?: KbDocType;              /** 可选文档类型（kb 文档使用） */
  readonly entityKind?: KbGraphEntityKind;   /** 可选三栏实体类别（默认 kb） */
  readonly entityId?: string;                /** 可选剥离前缀后的实体标识（如 ctlist 任务 ID） */
  readonly urn?: string;                     /** 可选标准三栏 URN（如 jimu://kb/<id>） */
  readonly tags?: readonly string[];         /** 可选文档标签列表 */
  readonly pinned?: boolean;                 /** 是否置顶 */
  readonly excerpt?: string;                 /** 节点悬停摘要 */
  readonly summary?: string;                 /** 兼容摘要字段 */
  readonly degree?: number;                  /** 后端返回的节点总连接度 */
  readonly linkCount?: number;               /** 兼容连接度计数 */
  readonly updatedAt?: number | string;      /** 最近更新时间 */
}

/** 全库知识关系图谱有向连线。 */
export interface KbGraphEdge {
  readonly id?: string;      /** 可选连线唯一 ID */
  readonly source: string;   /** 源文档 ID */
  readonly target: string;   /** 目标文档 ID */
  readonly label?: string;   /** 连线说明文本 */
  readonly kind?: string;    /** 连线来源类型（如 wikilink / canvas） */
}

/** 健康检查接口响应。 */
export interface KbHealthResponse {
  readonly ok: boolean;           /** 请求是否成功 */
  readonly service: string;       /** 独立服务标识（jimubots-knowledge） */
  readonly version: string;       /** 服务版本号 */
  readonly port: number;          /** 监听端口 */
  readonly dataDirName: string;   /** 独立数据目录名 */
  readonly docCount: number;      /** 当前文档总数 */
  readonly tagCount: number;      /** 当前标签总数 */
}

/** 文档列表接口查询参数。 */
export interface KbListDocsQuery {
  readonly q?: string;                  /** 关键词检索字符串 */
  readonly tags?: readonly string[];    /** 严格 AND 过滤标签数组 */
  readonly docType?: KbDocType;         /** 可选文档类型筛选 */
  readonly pinned?: boolean;            /** 可选置顶筛选 */
  readonly limit?: number;              /** 返回条数上限 */
}

/** 文档列表接口响应。 */
export interface KbListDocsResponse {
  readonly ok: boolean;                   /** 请求是否成功 */
  readonly count: number;                 /** 返回文档条数 */
  readonly docs: readonly KbDocSummary[]; /** 文档摘要列表 */
}

/** 新建文档接口入参。 */
export interface KbCreateDocInput {
  readonly title: string;                               /** 文档标题 */
  readonly docType?: KbDocType;                         /** 文档类型（默认 markdown） */
  readonly content?: string;                            /** 初始 Markdown 正文 */
  readonly canvas?: KbCanvasData;                       /** 初始画布数据 */
  readonly tags?: readonly string[];                    /** 初始标签列表 */
  readonly pinned?: boolean;                            /** 是否置顶 */
  readonly meta?: Readonly<Record<string, unknown>>;    /** 扩展元数据 */
}

/** 局部更新文档接口入参。 */
export interface KbPatchDocInput {
  readonly title?: string;                              /** 更新后的标题 */
  readonly docType?: KbDocType;                         /** 更新后的文档类型 */
  readonly content?: string;                            /** 更新后的正文 */
  readonly canvas?: KbCanvasData;                       /** 更新后的画布数据 */
  readonly tags?: readonly string[];                    /** 更新后的完整标签数组 */
  readonly pinned?: boolean;                            /** 更新后的置顶标记 */
  readonly status?: string;                             /** 更新后的状态字段 */
  readonly meta?: Readonly<Record<string, unknown>>;    /** 更新后的扩展元数据 */
  readonly expectedUpdatedAt?: number;                  /** 可选乐观锁期望 updatedAt（防并发写静默覆盖） */
}

/** 文档详情接口响应（含反向链接）。 */
export interface KbDocDetailResponse {
  readonly ok: boolean;                       /** 请求是否成功 */
  readonly doc: KbDocRecord;                  /** 文档完整记录 */
  readonly backlinks: readonly KbDocLinkRef[];/** 反向链接列表 */
}

/** 文档创建/更新接口响应。 */
export interface KbDocMutateResponse {
  readonly ok: boolean;       /** 请求是否成功 */
  readonly doc: KbDocRecord;  /** 落盘后的最新文档记录 */
}

/** 删除文档接口响应。 */
export interface KbDeleteResponse {
  readonly ok: boolean;   /** 删除是否成功 */
}

/** 标签云接口响应。 */
export interface KbTagsResponse {
  readonly ok: boolean;                 /** 请求是否成功 */
  readonly tags: readonly KbTagCount[]; /** 全库标签频次列表 */
}

/** 关系图谱接口响应。 */
export interface KbGraphResponse {
  readonly ok: boolean;                     /** 请求是否成功 */
  readonly nodes: readonly KbGraphNode[];   /** 图谱节点数组 */
  readonly edges: readonly KbGraphEdge[];   /** 图谱连线数组 */
  readonly truncated?: boolean;             /** 可选是否触发节点/边上限截断 */
}

/** 全库导出备份接口响应。 */
export interface KbExportResponse {
  readonly ok: boolean;                 /** 请求是否成功 */
  readonly exportedAt: string | number; /** 导出时间戳或 ISO 时间 */
  readonly version: string;             /** 导出格式版本 */
  readonly count: number;               /** 导出文档总数 */
  readonly docs: readonly KbDocRecord[];/** 全部文档完整记录 */
}

/** 统一搜索栏解析后的标签与关键词结果。 */
export interface KbParsedSearchQuery {
  readonly tags: readonly string[];      /** 解析出的 #标签 列表 */
  readonly keywords: readonly string[];  /** 空格拆分后的关键词列表 */
}

/** 枚举属性下拉标签组定义（`#属性.值`）。 */
export interface KbEnumTagGroup {
  readonly attrName: string;             /** 属性名（如 类型 / 状态 / 领域） */
  readonly color: string;                /** 标签展示色系标识 */
  readonly options: readonly string[];   /** 可选枚举值列表 */
}
