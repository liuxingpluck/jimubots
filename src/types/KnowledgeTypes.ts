/**
 * 积木 AI 思考图、层次化知识库（Obsidian Vault）与智能决策契约类型，由 Types.ts 统一重导出。
 */

/** 语音/地图智能决策模型判定单对象入参。 */
export interface DecisionEvaluateInput {
  readonly botId?: string;              /** 目标机器人 ID */
  readonly transcript: string;          /** 本段语音转写或输入指令正文 */
  readonly activeSessionId?: string;    /** 当前界面选中的 20 位会话 ID */
  readonly model?: string;              /** 可选显式覆盖使用的决策模型 */
}

/** 语音/地图智能决策模型判定与执行结果。 */
export interface DecisionEvaluateResult {
  readonly ok: boolean;                   /** 判定执行是否成功 */
  readonly action: string;                /** 选定动作名称（hold / new_session / fork_session / strike_node 等） */
  readonly reason: string;                /** 决策原因短句 */
  readonly targetSessionId?: string;      /** 匹配到的目标/父会话 20 位 ID */
  readonly createdSessionId?: string;     /** 新创建的 20 位会话 ID */
  readonly updatedSessionId?: string;     /** 被编辑/划掉/停止的 20 位会话 ID */
  readonly mutated: boolean;              /** 本次是否实际改动了会话或地图 */
}

/** 思考图节点语义类别（主题 / 强行约束 / 执行分支 / 知识卡片 / 工具节点）。 */
export type ThinkingNodeType = 'topic' | 'constraint' | 'execution' | 'knowledge' | 'tool';

/** 思考节点演进副本历史快照记录。 */
export interface ThinkingNodeRevision {
  readonly version: number;              /** 演进递增版本号（从 1 起） */
  readonly sessionId: string;            /** 触发该版演进的会话编号 */
  readonly title: string;                /** 该版本留存的节点标题 */
  readonly summary: string;              /** 该版本留存的节点摘要正文 */
  readonly tags: readonly string[];      /** 该版本留存的知识标签数组 */
  readonly actor: string;                /** 触发演进的操作方标识 */
  readonly atMs: number;                 /** 版本生成毫秒时间戳 */
}

/** 单条持久化思考图与知识库节点记录。 */
export interface ThinkingNodeRecord {
  readonly id: string;                                    /** 思考节点唯一编号 */
  readonly botId: string;                                 /** 归属机器人 ID */
  readonly parentId: string;                              /** 父思考节点 ID（中心主题为空串） */
  readonly nodeType: ThinkingNodeType;                    /** 节点类别（含知识卡与工具节点） */
  readonly category: string;                              /** 自定义知识分类标签（缺省由 nodeType 映射） */
  readonly title: string;                                 /** 节点标题（最多 60 字符） */
  readonly summary: string;                               /** 节点描述、规则、知识或执行总结 */
  readonly mandatory: boolean;                            /** 是否为强行约束规则节点 */
  readonly sortOrder: number;                             /** 同层展示顺序号 */
  readonly sessionIds: readonly string[];                 /** 关联的 20 位会话编号列表 */
  readonly tags: readonly string[];                       /** 去重去空后的知识标签列表 */
  readonly links: readonly string[];                      /** 双向双链关联的思考节点 ID 列表 */
  readonly toolName: string;                              /** 关联工具名称（非工具节点为空串） */
  readonly sourceUrl: string;                             /** 可选来源 URL 或引用链接 */
  readonly revisions: readonly ThinkingNodeRevision[];    /** 演进副本历史快照（最多保留 30 条） */
  readonly createdAt: number;                             /** 创建毫秒时间戳 */
  readonly updatedAt: number;                             /** 最近更新毫秒时间戳 */
}

/** 单条强制约束与知识工具引用检查登记记录（防注意力稀释）。 */
export interface ThinkingCheckRecord {
  readonly id: string;            /** 登记记录唯一编号 */
  readonly botId: string;         /** 归属机器人 ID */
  readonly nodeId: string;        /** 关联思考节点 ID */
  readonly sessionId: string;     /** 关联 20 位会话编号（可为空串） */
  readonly actor: string;         /** 登记执行方（如 external/XiaoHe） */
  readonly status: string;        /** 状态（used/traversed/followed/waived/pending） */
  readonly note: string;          /** 已遵循依据、使用摘要或未遵循原因说明 */
  readonly orderIndex: number;    /** 单次会话调用轨迹顺序号（非负整数） */
  readonly usageKind: string;     /** 引用检查用途类别（knowledge/tool/constraint） */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
  readonly updatedAt: number;     /** 最近更新毫秒时间戳 */
}

/** 机器人思考图完整查询结果快照。 */
export interface ThinkingGraphResult {
  readonly botId: string;                             /** 查询的机器人 ID */
  readonly nodes: readonly ThinkingNodeRecord[];      /** 思考节点有序列表 */
  readonly checks: readonly ThinkingCheckRecord[];    /** 强行约束登记历史列表 */
}

/** 创建或更新思考图节点的单对象入参。 */
export interface UpsertThinkingNodeInput {
  readonly id?: string;                         /** 可选既有节点 ID（缺省新建） */
  readonly botId: string;                       /** 归属机器人 ID */
  readonly parentId?: string;                   /** 可选父思考节点 ID */
  readonly nodeType?: ThinkingNodeType;         /** 节点类别（默认 topic） */
  readonly category?: string;                   /** 可选自定义知识分类标签 */
  readonly title: string;                       /** 节点标题（落盘截断前 60 字符） */
  readonly summary?: string;                    /** 节点正文、约束细节或知识内容 */
  readonly mandatory?: boolean;                 /** 是否为强行约束规则节点 */
  readonly sortOrder?: number;                  /** 同层排序权重 */
  readonly sessionIds?: readonly string[];      /** 可选全量替换关联会话列表 */
  readonly linkSessionId?: string;              /** 可选追加关联的单个 20 位会话编号 */
  readonly unlinkSessionId?: string;            /** 可选解除关联的单个 20 位会话编号 */
  readonly tags?: readonly string[];            /** 可选知识标签列表（自动去空去重） */
  readonly links?: readonly string[];           /** 可选全量替换双链节点 ID 列表 */
  readonly linkNodeId?: string;                 /** 可选双向建链目标节点 ID（双边同步） */
  readonly unlinkNodeId?: string;               /** 可选双向解链目标节点 ID（双边移除） */
  readonly toolName?: string;                   /** 可选关联工具名称 */
  readonly sourceUrl?: string;                  /** 可选来源 URL 或外部引用地址 */
  readonly actor?: string;                      /** 可选触发本次演进的操作方标识 */
  readonly sessionId?: string;                  /** 可选触发本次演进的 20 位会话编号 */
}

/** 登记强行约束或知识工具使用情况的单对象入参。 */
export interface RegisterThinkingCheckInput {
  readonly botId?: string;                                     /** 可选归属机器人 ID */
  readonly nodeId: string;                                     /** 目标约束或知识思考节点 ID */
  readonly sessionId?: string;                                 /** 可选关联 20 位会话编号 */
  readonly actor?: string;                                     /** 登记执行方标识 */
  readonly status?: string;                                    /** 状态（used/traversed/followed/waived/pending） */
  readonly note: string;                                       /** 必填：已遵守情况、引用说明或未遵循原因 */
  readonly orderIndex?: number;                                /** 可选单次会话调用轨迹顺序号（非负整数） */
  readonly usageKind?: 'knowledge' | 'tool' | 'constraint';    /** 可选引用检查类别（默认 knowledge） */
}

/** 知识库文档过滤查询单对象入参。 */
export interface KnowledgeListQuery {
  readonly botId?: string;       /** 可选机器人 ID（省略或 all 返回跨机器人文档） */
  readonly parentId?: string;    /** 可选父节点 ID 过滤（空串仅查顶层文档） */
  readonly category?: string;    /** 可选分类标签过滤 */
  readonly tag?: string;         /** 可选标签过滤 */
  readonly q?: string;           /** 可选关键词模糊检索（匹配标题/正文/分类/标签/来源） */
}

/** 知识库文档列表查询结果。 */
export interface KnowledgeListResult {
  readonly count: number;                           /** 命中知识文档条数 */
  readonly vaultRelDir: string;                     /** Obsidian 知识库磁盘同步相对根目录 */
  readonly categories: readonly string[];           /** 当前范围已存在分类列表 */
  readonly tags: readonly string[];                 /** 当前范围已存在标签列表 */
  readonly items: readonly ThinkingNodeRecord[];    /** 命中的知识文档节点列表 */
}

/** 知识库单文档详情与直属子节点查询结果。 */
export interface KnowledgeDocDetail {
  readonly item: ThinkingNodeRecord;                   /** 目标知识文档详情 */
  readonly children: readonly ThinkingNodeRecord[];    /** 直属下级文档列表 */
}

/** 知识库单文档写入入参（兼容 content 与 summary）。 */
export interface UpsertKnowledgeDocInput extends UpsertThinkingNodeInput {
  readonly content?: string;    /** 可选 Markdown 正文别名（缺省读取 summary） */
}

/** 知识库批量导入树形条目入参。 */
export interface KnowledgeBatchImportItem {
  readonly title: string;                                      /** 文档标题 */
  readonly content?: string;                                   /** 文档 Markdown 正文 */
  readonly summary?: string;                                   /** 可选摘要别名 */
  readonly category?: string;                                  /** 可选自定义分类 */
  readonly nodeType?: ThinkingNodeType;                        /** 可选节点类型（默认 knowledge） */
  readonly mandatory?: boolean;                                /** 可选强行约束标记 */
  readonly tags?: readonly string[];                           /** 可选标签数组 */
  readonly links?: readonly string[];                          /** 可选关联节点 ID 数组 */
  readonly parentId?: string;                                  /** 可选显式父节点 ID */
  readonly parentTitle?: string;                               /** 可选父文档标题定位 */
  readonly sourceUrl?: string;                                 /** 可选来源 URL */
  readonly sortOrder?: number;                                 /** 可选同层排序权重 */
  readonly children?: readonly KnowledgeBatchImportItem[];     /** 可选嵌套子文档条目列表 */
}

/** 知识库批量幂等导入单对象入参。 */
export interface KnowledgeBatchImportInput {
  readonly botId?: string;                                 /** 目标机器人 ID（默认 xiaohe） */
  readonly actor?: string;                                 /** 可选导入操作方标识 */
  readonly items: readonly KnowledgeBatchImportItem[];     /** 待导入的知识文档树条目列表 */
}

/** 知识库批量导入执行回执。 */
export interface KnowledgeBatchImportResult {
  readonly ok: boolean;                             /** 导入是否成功 */
  readonly botId: string;                           /** 归属机器人 ID */
  readonly created: number;                         /** 本次新建文档数量 */
  readonly updated: number;                         /** 本次幂等更新文档数量 */
  readonly total: number;                           /** 本次处理条目总数 */
  readonly syncedFiles: number;                     /** 同步落盘的 Markdown 文件总数 */
  readonly items: readonly ThinkingNodeRecord[];    /** 导入并更新后的文档记录列表 */
}

/** 知识库原生 Markdown 磁盘同步执行回执。 */
export interface KnowledgeSyncVaultResult {
  readonly ok: boolean;              /** 同步是否成功 */
  readonly botId: string;            /** 目标机器人 ID（全量同步时为 all） */
  readonly vaultRelDir: string;      /** 同步根目录相对路径（knowledge/） */
  readonly writtenFiles: number;     /** 本次写入或更新的 Markdown 文件数 */
  readonly removedFiles: number;     /** 本次清理的陈旧 Markdown 文件数 */
}

/** Decision 智能决策与层次化知识库对外服务接口（与 manifest.exports 严格一致）。 */
export interface DecisionApi {
  evaluateUtterance(input: DecisionEvaluateInput): Promise<DecisionEvaluateResult>;             /** 判定意图 */
  listActionNames(): readonly string[];                                                         /** 动作清单 */
  getThinkingGraph(input: { readonly botId: string }): ThinkingGraphResult;                     /** 查思考图 */
  upsertThinkingNode(input: UpsertThinkingNodeInput): ThinkingNodeRecord;                       /** 写思考点 */
  deleteThinkingNode(input: { readonly nodeId: string }): { readonly deletedIds: string[] };    /** 删思考点 */
  registerThinkingCheck(input: RegisterThinkingCheckInput): ThinkingCheckRecord;                /** 记检查单 */
  listKnowledgeDocs(query?: KnowledgeListQuery): KnowledgeListResult;                           /** 查知识库 */
  getKnowledgeDoc(input: { readonly id: string }): KnowledgeDocDetail | undefined;              /** 读知识卡 */
  upsertKnowledgeDoc(input: UpsertKnowledgeDocInput): ThinkingNodeRecord;                       /** 写知识卡 */
  batchImportKnowledge(input: KnowledgeBatchImportInput): KnowledgeBatchImportResult;           /** 批量导入 */
  syncKnowledgeDiskVault(input?: { readonly botId?: string }): KnowledgeSyncVaultResult;        /** 同步磁盘 */
}
