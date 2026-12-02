/**
 * JimuBots #266 调用栈分层文档与全函数追踪纯类型契约（零运行时代码）：
 * 供静态 AST 扫描器、运行时 span 采集（trace）、HTTP 路由（playground）与独立前端页面（apps/stack-doc）共享。
 */

/** 调用链标识：启动链 / 一轮对话链。 */
export type StackDocChainId = 'boot' | 'turn';

/** 执行语义：入口 / 顺序 / 并发 / 串行关口 / 广播事件 / Rust 壳层。 */
export type StackDocExecKind = 'entry' | 'seq' | 'parallel' | 'gate' | 'event' | 'external_shell';

/** Cordis 派发方式，用于准确说明顺序、关口、广播与并发的真实语义。 */
export type StackDocDispatchMode = 'call' | 'serial' | 'parallel' | 'emit' | 'plugin' | 'spawn' | 'none';

/** 证据来源：静态 AST 推演 / 真实运行时捕获 / AST+运行时合流。 */
export type StackDocEvidenceSource = 'static_ast' | 'runtime_captured' | 'hybrid_merged';

/** 参数差异种类。 */
export type ParamDiffKind = 'added' | 'changed' | 'removed' | 'redacted' | 'unchanged';

/** 运行时跨度状态。 */
export type RuntimeSpanStatus = 'ok' | 'error' | 'bailed' | 'aborted' | 'running' | 'not_observed';

/** 运行时证据的采集通道。 */
export type RuntimeSpanSource =
  | 'als_span'
  | 'gate_bracket'
  | 'dispatch_event'
  | 'trace_record'
  | 'plugin_status'
  | 'arch_snapshot'
  | 'process_argv'
  | 'imported_json';

/** 脱敏后的纯 JSON 值；敏感项固定为 ***REDACTED***，超限项为 ***TRUNCATED(n)*** / ***DEPTH_LIMIT***。 */
export type RedactedJson =
  | null
  | boolean
  | number
  | string
  | RedactedJson[]
  | { [key: string]: RedactedJson };

/** 循环或动态列表的展开描述。 */
export interface StackDocRepeat {
  readonly kind: 'loop' | 'dynamic_list';         /** loop=多步推理/多工具；dynamic_list=插件挂载列表 */
  readonly counterKey: string;                    /** 实例键前缀，如 step、tool、plugin */
  readonly staticInstances: readonly string[];    /** 构建期已知实例（如拓扑排序后的插件名）；loop 为空 */
  readonly maxHint: string;                       /** 上限的源码符号，如 MAX_LOOP_STEPS；未知为空串 */
}

/** 单条参数差异；redacted 条目永不携带明文值，也不暴露是否发生变化。 */
export interface ParamDiffEntry {
  readonly path: string;             /** JSON Pointer 路径，如 /toolNames/3 */
  readonly kind: ParamDiffKind;      /** 差异种类 */
  readonly before: RedactedJson;     /** 变化前脱敏值（redacted 时恒为 ***REDACTED***） */
  readonly after: RedactedJson;      /** 变化后脱敏值（redacted 时恒为 ***REDACTED***） */
  readonly truncated: boolean;       /** 是否因大小或深度上限被截断 */
}

/** 差异计数摘要，供折叠卡片直接显示药丸。 */
export interface ParamDiffSummary {
  readonly added: number;        /** 新增键数 */
  readonly changed: number;      /** 变化键数 */
  readonly removed: number;      /** 删除键数 */
  readonly redacted: number;     /** 被脱敏键数 */
  readonly unchanged: number;    /** 未变化键数（仅计数，不出条目） */
}

/** 真实运行时跨度证据。 */
export interface RuntimeSpanEvidence {
  readonly spanId: string;                    /** 进程内单调跨度 ID */
  readonly parentSpanId: string;              /** 父跨度 ID；根为空串 */
  readonly anchorKey: string;                 /** 对应静态锚点，如 gate:session/before-model */
  readonly source: RuntimeSpanSource;         /** 运行时采集通道 */
  readonly seq: number;                       /** trace 单调序号；无则为 -1 */
  readonly startedAtMs: number;               /** 相对 performance.timeOrigin 的毫秒数 */
  readonly durationMs: number | null;         /** 耗时毫秒数；未知或运行中为 null */
  readonly status: RuntimeSpanStatus;         /** 运行状态 */
  readonly sessionId: string;                 /** 关联会话 ID；启动链为空串 */
  readonly turnId?: string;                   /** 所属单轮用户消息 ID；启动链或未绑定时为空串 */
  readonly stepIndex: number;                 /** runOneStep 步序号；不适用为 -1 */
  readonly toolIndex?: number;                /** 可选单步内工具调用序号；不适用为 -1 */
  readonly instanceKey?: string;              /** 可选动态列表实例名（如插件名） */
  readonly blobHash: string;                  /** context_blobs 的 SHA-256；无则为空串 */
  readonly changedKeys: readonly string[];    /** trace 提取的变化键名列表 */
}

/** 构建期 AST 提取元数据。 */
export interface AstExtractionMeta {
  readonly schemaVersion: 1;                                   /** 数据结构版本号 */
  readonly generatorVersion: string;                           /** Gen_Stack_Doc.ts 版本 */
  readonly appVersion: string;                                 /** package.json version，如 0.8.046 */
  readonly tsVersion: string;                                  /** typescript.version */
  readonly gitCommit: string;                                  /** 构建时 HEAD；非 git 环境为 unknown */
  readonly generatedAtIso: string;                             /** 构建 ISO 时间；--check 比对时忽略 */
  readonly sourceDigests: Readonly<Record<string, string>>;    /** 仓库相对路径到 sha256 的映射，检测漂移 */
  readonly unresolvedCallCount: number;                        /** 无法静态解析的动态调用数 */
  readonly warnings: readonly string[];                        /** 动态事件名、模板字符串等告警列表 */
  readonly functionIndexCount?: number;                        /** 全函数静态索引条目总数 */
  readonly runtimeAnchorCount?: number;                        /** 静态声明的运行时锚点总数 */
}

/** 调用栈分层节点（扁平先序存储，通过 childIds 组织成树）。 */
export interface StackDocNode {
  readonly id: string;                                     /** 实例 ID：anchorId 或 anchorId@instancePath */
  readonly anchorId: string;                               /** 静态锚点：chain/file#symbol[~callsite]，不含行号 */
  readonly instancePath: string;                           /** 模板为空串；实例如 step#1/tool#0 */
  readonly parentId: string;                               /** 父实例 ID；根为空串 */
  readonly childIds: readonly string[];                    /** 有序子节点实例 ID 列表 */
  readonly depth: number;                                  /** 节点深度（根为 0） */
  readonly order: number;                                  /** 同级排序序号 */
  readonly execKind: StackDocExecKind;                     /** 执行语义分类 */
  readonly dispatchMode: StackDocDispatchMode;             /** Cordis 派发方式 */
  readonly parallelGroupId: string;                        /** 同一 parallel/event 容器的子节点共享；否则为空串 */
  readonly eventName: string;                              /** gate/event 的事件名；否则为空串 */
  readonly gateOrder?: number;                             /** 四关口固定序号（1/2/3/4）；非四关口省略 */
  readonly file: string;                                   /** 仓库相对 POSIX 路径 */
  readonly startLine: number;                              /** 声明起始行（1 基，不含 JSDoc） */
  readonly endLine: number;                                /** 声明结束行（1 基） */
  readonly symbol: string;                                 /** 符号限定名，如 Session.runOneStep */
  readonly signature: string;                              /** 编译器提取的函数签名，上限 200 字符 */
  readonly docSummary: string;                             /** JSDoc 或 /// 首段；缺失为空串 */
  readonly docFull?: string;                               /** 完整 JSDoc 或 /// 说明文本（供右侧检视面板展示） */
  readonly repeat: StackDocRepeat | null;                  /** 循环/动态列表模板描述 */
  readonly evidenceSource: StackDocEvidenceSource;         /** 证据来源徽章 */
  readonly paramsBefore: RedactedJson;                     /** 进入前脱敏参数快照；无则为 null */
  readonly paramsAfter: RedactedJson;                      /** 离开后脱敏参数快照；无则为 null */
  readonly paramDiff: readonly ParamDiffEntry[];           /** 参数差异条目列表（不含 unchanged） */
  readonly diffSummary: ParamDiffSummary;                  /** 差异计数摘要 */
  readonly runtimeEvidence: RuntimeSpanEvidence | null;    /** 实例节点的真实运行时跨度证据 */
  readonly unanchored: boolean;                            /** 运行时出现但静态树中无对应锚点 */
}

/** 单条调用链（boot 或 turn）。 */
export interface StackDocChain {
  readonly chainId: StackDocChainId;          /** 链标识 */
  readonly rootIds: readonly string[];        /** 根节点 ID 列表 */
  readonly nodes: readonly StackDocNode[];    /** DFS 先序扁平节点数组 */
  readonly runtimeSpanCount: number;          /** 成功合流的运行时跨度数 */
  readonly sessionId: string;                 /** turn 链所选会话 ID；boot 为空串 */
  readonly turnId?: string;                   /** turn 链所选单轮消息 ID；未按单轮筛选时省略或为空串 */
}

/** 全函数静态索引条目（构建期 100% 覆盖）。 */
export interface FunctionIndexEntry {
  readonly file: string;          /** 仓库相对 POSIX 路径 */
  readonly symbol: string;        /** 限定符号名 */
  readonly startLine: number;     /** 声明起始行（1 基） */
  readonly endLine: number;       /** 声明结束行（1 基） */
  readonly signature: string;     /** 函数签名 */
  readonly docSummary: string;    /** 文档首段 */
}

/** 当前进程启动记录摘要（用于启动链路顶部下拉展示）。 */
export interface StackDocBootSummary {
  readonly startedAtMs: number;        /** 启动就绪 Unix 毫秒时间戳 */
  readonly pluginCount: number;        /** 已成功挂载插件数量 */
  readonly mode: string;               /** 启动模式（Binary / DevBun） */
  readonly bootDurationMs: number;     /** 本次启动耗时（ms） */
}

/** 环形缓冲中可选择的单轮用户消息执行摘要（按原话展示，支持 `#调试` 标记）。 */
export interface StackDocTurnSummary {
  readonly turnId: string;               /** 单轮对话进程内唯一 ID */
  readonly sessionId: string;            /** 所属会话 ID */
  readonly userTextPreview: string;      /** 用户原话前 80 字（SEC-02 脱敏） */
  readonly channel: string;              /** 来源渠道（feishu / web / peer / relay / internal） */
  readonly botId: string;                /** 归属机器人 ID */
  readonly isDebug: boolean;             /** 是否包含 #调试 或 #debug 深度采集标记 */
  readonly startedAtMs: number;          /** 该轮开始 Unix 毫秒时间戳 */
  readonly durationMs: number | null;    /** 该轮总耗时（ms）；进行中为 null */
  readonly spanCount: number;            /** 该轮捕获到的跨度总数 */
  readonly replyPreview: string;         /** 回复摘要前 80 字（SEC-02 脱敏） */
}

/** 四件套核心骨架单个文件的代码行数快照（构建期零漂移实测）。 */
export interface StackDocSkeletonFileInfo {
  readonly file: string;         /** 相对仓库根目录路径，如 src/Main.ts */
  readonly pureLines: number;    /** 去除注释与空行后的纯代码行数 */
  readonly rawLines: number;     /** 含注释与空行的有效总行数 */
}

/** 单个生产插件的静态契约与插槽摘要（由 Guard_Plugin_Contracts AST 提取）。 */
export interface StackDocPluginSlotInfo {
  readonly name: string;                        /** 插件唯一标识名 */
  readonly version: string;                     /** 插件语义化版本号 */
  readonly layer: string;                       /** 架构分层（L0~L4 / ext） */
  readonly summary: string;                     /** 中文一句话职责摘要 */
  readonly gates: readonly string[];            /** 挂载的核心关口列表（如 session/before-tool） */
  readonly services: readonly string[];         /** 向 Cordis 容器提供的服务名列表 */
  readonly events: readonly string[];           /** 监听消费的 Cordis 事件名列表 */
  readonly emittedEvents: readonly string[];    /** 主动发射的 Cordis 事件名列表 */
  readonly routeCount: number;                  /** 注册的 HTTP/SSE/WS 路由数 */
  readonly toolCount: number;                   /** 注册的模型可调用工具数 */
  readonly lifecycle: string;                   /** 生命周期能力（hot-reloadable / restart-only） */
}

/** Stack-Doc v7 核心底座与插件插槽总览快照（构建期 AST/文件实时抽取，零漂移）。 */
export interface StackDocArchitectureOverview {
  readonly skeletonBudget: number;                                /** 四件套纯代码行数硬红线（600） */
  readonly skeletonPureTotal: number;                             /** 四件套纯代码合计行数 */
  readonly skeletonRawTotal: number;                              /** 四件套含注释总行数 */
  readonly skeletonFiles: readonly StackDocSkeletonFileInfo[];    /** 4 个核心骨架文件逐文件行数 */
  readonly coreGates: readonly string[];                          /** 核心四关口串行事件名列表 */
  readonly coreBroadcasts: readonly string[];                     /** 会话生命周期广播事件名列表 */
  readonly plugins: readonly StackDocPluginSlotInfo[];            /** 全部生产插件契约与插槽元数据 */
}

/** 服务端 API 与离线页面共用的完整调用栈数据包。 */
export interface StackDocBundle {
  readonly meta: AstExtractionMeta;                                        /** 构建期 AST 元数据 */
  readonly chains: readonly StackDocChain[];                               /** boot / turn 调用链列表 */
  readonly evidenceMode: 'static_only' | 'runtime_merged' | 'imported';    /** 当前证据模式 */
  readonly downgradeReason: string;                                        /** 降级原因编码（无降级为空串） */
  readonly sourceRoot?: string;                                            /** 仅本机回环管理员可见的源码根路径（用于 VS Code 跳转） */
  readonly bootSummary?: StackDocBootSummary;                              /** 本次启动摘要（用于启动链下拉展示） */
  readonly secretsRevealed?: boolean;                                      /** 仅本机回环管理员显式请求明文检视时为 true */
  readonly architecture?: StackDocArchitectureOverview;                    /** 可选：核心底座与插件插槽总览数据（v7） */
}

/** 与某个运行时跨度绑定的脱敏参数快照对。 */
export interface StackDocNodeParams {
  readonly spanId: string;                /** 对应跨度 ID */
  readonly paramsBefore: RedactedJson;    /** 进入前脱敏快照 */
  readonly paramsAfter: RedactedJson;     /** 离开后脱敏快照 */
}

/** 环形缓冲中可选择的最近活跃会话摘要。 */
export interface StackDocSessionSummary {
  readonly sessionId: string;       /** 会话唯一 ID */
  readonly spanCount: number;       /** 该会话已捕获的跨度数 */
  readonly stepCount: number;       /** 该会话已捕获的最大推理步数 */
  readonly lastActiveMs: number;    /** 最近活跃时间戳（ms） */
}

/** stackdoc/collect 串行事件载荷：由 playground 发起、trace 填充（零跨插件导入事件桥）。 */
export interface StackDocCollectRequest {
  readonly chainId: StackDocChainId;            /** 请求的调用链标识 */
  readonly sessionId: string;                   /** turn 链目标会话；boot 为空串 */
  readonly turnId?: string;                     /** 可选 turn 链单轮消息 ID（严格过滤单句执行全链路） */
  readonly maxSpans: number;                    /** 允许返回的最大跨度数 */
  readonly listSessionsOnly?: boolean;          /** 为 true 时仅填充 recentSessions / recentTurns */
  readonly sessionLimit?: number;               /** 列出最近会话与单轮记录时的条数上限 */
  readonly revealSecrets?: boolean;             /** 仅允许本机回环管理员置 true 返回内存中明文快照 */
  spans: RuntimeSpanEvidence[];                 /** 由 trace 填充的运行时跨度列表 */
  nodeParams: StackDocNodeParams[];             /** 由 trace 填充的脱敏前后参数快照 */
  pluginOrder: string[];                        /** 由 trace 从 ctx.resources.pluginStatus 填充的插件顺序 */
  recentSessions: StackDocSessionSummary[];     /** 由 trace 填充的最近会话列表 */
  recentTurns?: StackDocTurnSummary[];          /** 由 trace 填充的最近单轮用户消息列表 */
  bootSummary?: StackDocBootSummary;            /** 由 trace 填充的本次启动摘要 */
  bootArgv?: string[];                          /** 由 trace 填充的脱敏 CLI argv（佐证 spawn_backend） */
  responded: boolean;                           /** trace 响应后置为 true；未响应视为 trace_disabled */
}
