/**
 * JimuBots 因果运转链互动架构图谱核心数据模型与纯算法引擎：
 * - 划分 8 大插件与公共核心独立配色分区（`ARCH_ZONES`），以规整线框呈现模块边界与跨区流向；
 * - 定义 4 条真实对应 src/ 运行路径的端到端因果主线，全量采用大白话中文主标 + 英文源码名副标；
 * - 显式区分 3 类图谱节点形态（variable ER 数据结构表 / function 处理模块 / event 独立事件块）；
 * - 支持静态蓝图浏览、插件分区高亮与真实运行历史快照（`nodeValues` / `hitNodeIds`）叠加透视。
 */
import type * as xyflow from '@xyflow/react';
import * as internalData from './CausalArchInternal.ts';
import * as zonesData from './CausalArchZones.ts';
import type * as types from './Types.ts';

export * from './CausalArchInternal.ts';
export * from './CausalArchZones.ts';

/** 图谱节点三类视觉几何形态枚举（变量 ER 表 / 函数 / 事件）。 */
export type CausalNodeKind = 'variable' | 'function' | 'event';

/** 四条核心因果运转主线唯一标识枚举。 */
export type CausalChainId = 'boot' | 'channel' | 'patrol' | 'trace';

/** 左侧主线筛选激活值（全部总览或单条主线）。 */
export type CausalChainFilterId = 'all' | CausalChainId;

/** 8 大插件与公共核心分区唯一标识枚举。 */
export type ArchZoneId =
  | 'core'
  | 'feishu'
  | 'agent-core'
  | 'collab'
  | 'ctlist'
  | 'memory-kb'
  | 'runtime-tools'
  | 'trace-web';

/** 全部链路总览筛选常量。 */
export const ALL_CHAINS_ID = 'all' as const;

/** 未命中当前高亮主线或因果邻域时的统一淡出透明度。 */
export const DIMMED_OPACITY = 0.16;

/** 回放模式下未命中节点的柔和背景透明度（仍可点击检查）。 */
export const REPLAY_IDLE_OPACITY = 0.24;

/** 跨主线桥接连线在总览态下的柔和基础透明度。 */
export const CROSS_CHAIN_IDLE_OPACITY = 0.42;

/** 插件分区大区容器定义（画布半透明配色线框背景 + 标题徽章）。 */
export interface ArchZoneSpec {
  readonly id: ArchZoneId;                    /** 分区唯一标识 */
  readonly order: number;                     /** 展示顺序（1..8） */
  readonly title: string;                     /** 大白话中文分区标题 */
  readonly dirPath: string;                   /** 对应真实代码目录路径 */
  readonly color: string;                     /** 分区主题边框与徽章主色 */
  readonly softBg: string;                    /** 分区半透明底色 */
  readonly description: string;               /** 一句话分区职责说明 */
  readonly bounds: {
    readonly x: number;                       /** 分区左上角 X 坐标 */
    readonly y: number;                       /** 分区左上角 Y 坐标 */
    readonly width: number;                   /** 分区宽度（px） */
    readonly height: number;                  /** 分区高度（px） */
  };
}

/** 单条因果运转主线元信息规格。 */
export interface CausalChainSpec {
  readonly id: CausalChainId;            /** 主线唯一标识 */
  readonly order: number;                /** 展示排序序号（1..4） */
  readonly name: string;                 /** 大白话中文主线名称 */
  readonly shortTitle: string;           /** 紧凑按钮主标题 */
  readonly englishTitle: string;         /** 专业副标题说明 */
  readonly color: string;                /** 主线主题高亮色 */
  readonly softBg: string;               /** 主线柔和底色 */
  readonly badgeLabel: string;           /** 主线运行特征徽标文案 */
  readonly isLoop: boolean;              /** 是否为闭环环形巡检主线 */
  readonly summary: string;              /** 一句话因果运行总览 */
  readonly triggerSummary: string;       /** A→B 确定因果链路概括 */
}

/** 节点数据结构字段预览条目（ER 表逐行展示与右侧检查器共用）。 */
export interface CausalFieldSpec {
  readonly name: string;    /** 字段或参数名 */
  readonly type: string;    /** TypeScript 类型签名 */
  readonly desc: string;    /** 中文作用说明 */
}

/** 架构图谱单个因果节点定义（映射真实 src/ 模块、变量或事件）。 */
export interface CausalArchNode {
  readonly id: string;                                        /** 节点唯一 ID */
  readonly kind: CausalNodeKind;                              /** 节点几何分类（variable / function / event） */
  readonly zoneId: ArchZoneId;                                /** 归属插件/核心分区 ID */
  readonly primaryChainId: CausalChainId;                     /** 归属主线 ID */
  readonly chainIds: readonly CausalChainId[];                /** 参与的因果主线列表 */
  readonly title: string;                                     /** 大白话中文主标题 */
  readonly filePath: string;                                  /** 真实对应源码相对路径 */
  readonly symbolName: string;                                /** 英文源码函数 / 接口 / 事件副标 */
  readonly summary: string;                                   /** 一句话因果职责描述 */
  readonly inputSpec: string;                                 /** 入口输入条件或触发来源描述 */
  readonly outputSpec: string;                                /** 变换后输出对象或广播载荷描述 */
  readonly fieldPreview: readonly string[];                   /** 节点等宽字段关键词预览 */
  readonly structuredFields: readonly CausalFieldSpec[];      /** ER 表体与检查器结构化字段清单 */
  readonly position: { readonly x: number; readonly y: number }; /** 画布坐标 */
}

/** 架构图谱单条有向因果连线定义（表达「有 A 必然触发 B」）。 */
export interface CausalArchEdge {
  readonly id: string;                /** 连线唯一 ID */
  readonly source: string;            /** 上游源节点 ID */
  readonly target: string;            /** 下游目标节点 ID */
  readonly chainId: CausalChainId;    /** 主归属因果主线 ID */
  readonly isCrossChain?: boolean;    /** 是否为跨主线协同桥接边 */
  readonly isLoopEdge?: boolean;      /** 是否为闭环回写弧线（主线 3 红环） */
  readonly label: string;             /** 连线清晰动作动词标签 */
  readonly condition: string;         /** A 必然触发 B 的精确触发条件 */
  readonly payloadDesc: string;       /** 沿连线传递的载荷数据结构说明 */
  readonly sourceHandle?: string;     /** 可选指定源端点 ID */
  readonly targetHandle?: string;     /** 可选指定目标端点 ID */
  readonly waypoints?: readonly { readonly x: number; readonly y: number }[]; /** 绕卡正交走廊拐点坐标 */
  readonly labelPoint?: { readonly x: number; readonly y: number };           /** 显式走廊留白区标签锚点 */
}

/** 三类节点几何图形元信息描述（用于图例、卡片渲染与详情徽标）。 */
export interface CausalNodeKindMeta {
  readonly kind: CausalNodeKind;       /** 节点分类标识 */
  readonly label: string;              /** 中文展示名称 */
  readonly shortBadge: string;         /** 卡片角标等宽短码 */
  readonly shapeKind: string;          /** 视觉几何形态编码 */
  readonly shapeLabel: string;         /** 几何形态中文说明 */
  readonly description: string;        /** 一句话视觉语义说明 */
}

/** 上下游因果关联条目（供右侧详情检查器渲染可点击跳转胶囊）。 */
export interface CausalNodeRelationItem {
  readonly edge: CausalArchEdge;       /** 关联的因果连线 */
  readonly node: CausalArchNode;       /** 相邻的上游或下游节点 */
}

/** 节点上下游完整因果关系快照。 */
export interface CausalNodeRelations {
  readonly upstream: readonly CausalNodeRelationItem[];      /** 上游因果（由谁必然触发） */
  readonly downstream: readonly CausalNodeRelationItem[];    /** 下游因果（必然触发谁） */
}

/** 因果高亮计算单对象入参（遵循单对象参数契约）。 */
export interface ComputeCausalHighlightInput {
  readonly activeChainId: CausalChainFilterId;       /** 当前选中的主线筛选 ID */
  readonly focusedNodeId?: string;                   /** 可选当前聚焦节点 ID */
  readonly focusedEdgeId?: string;                   /** 可选当前聚焦连线 ID */
  readonly focusedZoneId?: ArchZoneId;               /** 可选当前高亮的插件分区 ID */
  readonly isolateNodeLineage?: boolean;             /** 是否开启「仅看当前节点 A→B 上下游因果」 */
  readonly searchQuery?: string;                     /** 可选搜索关键词 */
  readonly activeSnapshot?: types.ArchSnapshotRecord; /** 可选当前选中的真实运行历史回放记录 */
}

/** 因果高亮计算纯结果快照（驱动画布淡出、流光动画、真实命中高亮与平滑聚焦）。 */
export interface CausalHighlightState {
  readonly activeChainId: CausalChainFilterId;               /** 生效中的主线筛选 */
  readonly focusedZoneId?: ArchZoneId;                       /** 当前聚焦的插件分区 ID */
  readonly isolateNodeLineage: boolean;                      /** 是否处于节点 A→B 孤立聚焦态 */
  readonly highlightedNodeIds: ReadonlySet<string>;          /** 当前高亮节点 ID 集合 */
  readonly dimmedNodeIds: ReadonlySet<string>;               /** 当前淡出节点 ID 集合 */
  readonly highlightedEdgeIds: ReadonlySet<string>;          /** 当前高亮连线 ID 集合 */
  readonly dimmedEdgeIds: ReadonlySet<string>;               /** 当前淡出连线 ID 集合 */
  readonly animatedEdgeIds: ReadonlySet<string>;             /** 启用流光动画的连线集合 */
  readonly liveHitNodeIds: ReadonlySet<string>;              /** 真实运行回放命中的节点集合 */
  readonly liveHitEdgeIds: ReadonlySet<string>;              /** 真实运行回放命中的连线集合 */
  readonly upstreamNodeIds: ReadonlySet<string>;             /** 聚焦节点的全量上游祖先集合 */
  readonly downstreamNodeIds: ReadonlySet<string>;           /** 聚焦节点的全量下游后继集合 */
  readonly searchMatchedNodeIds: ReadonlySet<string>;        /** 命中搜索关键词的节点 ID 集合 */
  readonly nodeOpacityById: ReadonlyMap<string, number>;     /** 每个节点的生效透明度 */
  readonly edgeOpacityById: ReadonlyMap<string, number>;     /** 每条连线的生效透明度 */
  readonly fitTargetNodeIds: readonly string[];              /** 建议平滑 fitView 聚焦的节点 ID 列表 */
}

/** React Flow 自定义架构节点携带的强类型渲染载荷。 */
export interface CausalFlowNodeData extends Record<string, unknown> {
  readonly archNode: CausalArchNode;         /** 底层架构节点定义 */
  readonly zoneSpec: ArchZoneSpec;           /** 所属插件分区元信息 */
  readonly chainColor: string;               /** 归属主线强调色 */
  readonly chainSoftBg: string;              /** 归属主线柔和底色 */
  readonly chainName: string;                /** 归属主线短名称 */
  readonly dimmed: boolean;                  /** 是否处于淡出态 */
  readonly opacity: number;                  /** 计算后透明度 */
  readonly isSelected: boolean;              /** 是否为当前选中节点 */
  readonly isSearchMatch: boolean;           /** 是否命中顶部搜索词 */
  readonly isLiveHit: boolean;               /** 是否在当前选中的真实回放中命中 */
  readonly liveValue?: types.ArchNodeLiveValue; /** 当前选中的真实回放节点脱敏值 */
  readonly relationRole: 'none' | 'focus' | 'upstream' | 'downstream'; /** 在 A→B 聚焦中的相对角色 */
}

/** React Flow 背景分区容器节点载荷。 */
export interface CausalFlowZoneData extends Record<string, unknown> {
  readonly zone: ArchZoneSpec;               /** 分区配置规格 */
  readonly nodeCount: number;                /** 分区内节点总数 */
  readonly liveHitCount: number;             /** 回放模式下该分区命中的节点数 */
  readonly pendingNoteCount: number;         /** Boss 暂存的该分区待办需求数量 */
  readonly isSelected: boolean;              /** 是否为当前点击高亮的分区 */
  readonly dimmed: boolean;                  /** 其他分区被聚焦时柔和淡出 */
}

/** React Flow 自定义连线携带的强类型渲染载荷。 */
export interface CausalFlowEdgeData extends Record<string, unknown> {
  readonly archEdge: CausalArchEdge;    /** 底层因果连线定义 */
  readonly strokeColor: string;         /** 连线与箭头颜色 */
  readonly dimmed: boolean;             /** 是否处于淡出态 */
  readonly opacity: number;             /** 计算后透明度 */
  readonly highlighted: boolean;        /** 是否属于当前高亮激活链路 */
  readonly isSelected: boolean;         /** 是否为当前选中连线 */
  readonly isLoopEdge: boolean;         /** 是否为闭环回写红线 */
  readonly isCrossChain: boolean;       /** 是否为跨主线桥接边 */
  readonly isLiveHit: boolean;          /** 是否在真实运行回放中被实际触发 */
}

/** 投影构建 React Flow 元素集合的单对象入参。 */
export interface BuildReactFlowElementsInput {
  readonly highlight: CausalHighlightState;                            /** 已计算的因果高亮状态 */
  readonly focusedNodeId?: string;                                     /** 当前选中节点 ID */
  readonly focusedEdgeId?: string;                                     /** 当前选中连线 ID */
  readonly focusedZoneId?: ArchZoneId;                                 /** 当前选中插件分区 ID */
  readonly activeSnapshot?: types.ArchSnapshotRecord;                  /** 可选当前选中的真实运行回放快照 */
  readonly pendingRequirementCounts?: ReadonlyMap<ArchZoneId, number>; /** 可选各分区未完成需求数量映射 */
}

/** 8 大插件独立配色大区与公共核心区定义（两两互不重叠且预留充足走道走廊）。 */
export const ARCH_ZONES: readonly ArchZoneSpec[] = [
  {
    id: 'core',
    order: 1,
    title: '公共核心区',
    dirPath: 'src/ & utils/',
    color: '#2563eb',
    softBg: 'rgba(37, 99, 235, 0.08)',
    description: '极简微内核底座：命令行启动、配置校验、插件拓扑装配、端口监听与核心会话容器。',
    bounds: { x: 20, y: 20, width: 2340, height: 320 },
  },
  {
    id: 'feishu',
    order: 2,
    title: 'feishu 飞书通道插件',
    dirPath: 'src/plugins/feishu/',
    color: '#0d9488',
    softBg: 'rgba(13, 148, 136, 0.08)',
    description: '多应用飞书长连接入站去重、标准入站事件派发与防串号安全分段回发。',
    bounds: { x: 20, y: 385, width: 700, height: 470 },
  },
  {
    id: 'agent-core',
    order: 3,
    title: 'agent-core 智能体核心插件',
    dirPath: 'src/plugins/agent-core/',
    color: '#4f46e5',
    softBg: 'rgba(79, 70, 229, 0.08)',
    description: '动态机器人注册、单会话串行排队、思考档位护栏与多模型推理工具循环。',
    bounds: { x: 1500, y: 385, width: 730, height: 270 },
  },
  {
    id: 'collab',
    order: 4,
    title: 'collab 多体协作与转发插件',
    dirPath: 'src/plugins/collab/',
    color: '#d97706',
    softBg: 'rgba(217, 119, 6, 0.08)',
    description: '前缀直通中继路由、极速网页决策、定时巡检节拍器与多角色无状态评审。',
    bounds: { x: 760, y: 385, width: 700, height: 960 },
  },
  {
    id: 'ctlist',
    order: 5,
    title: 'ctlist 任务清单与决策卡插件',
    dirPath: 'src/plugins/ctlist/',
    color: '#e11d48',
    softBg: 'rgba(225, 29, 72, 0.08)',
    description: '零费用到期任务预筛、互斥写锁认领执行与人工拍板统一决策卡片落盘。',
    bounds: { x: 1500, y: 1005, width: 1120, height: 340 },
  },
  {
    id: 'memory-kb',
    order: 6,
    title: 'memory & knowledge 记忆与知识库插件',
    dirPath: 'src/plugins/memory/ & knowledge/',
    color: '#059669',
    softBg: 'rgba(5, 150, 105, 0.08)',
    description: '本地向量图谱语义记忆、FTS5 自动降级与 Markdown 双向链接三栏引用图谱。',
    bounds: { x: 2290, y: 705, width: 690, height: 240 },
  },
  {
    id: 'runtime-tools',
    order: 7,
    title: 'runtime-tools 工具与视觉侧车插件',
    dirPath: 'src/plugins/runtime-tools/',
    color: '#0284c7',
    softBg: 'rgba(2, 132, 199, 0.08)',
    description: '严格本机回环直连视觉侧车服务（找色、模板匹配与离线优雅降级）。',
    bounds: { x: 2290, y: 385, width: 360, height: 255 },
  },
  {
    id: 'trace-web',
    order: 8,
    title: 'trace & web-api 追踪与网页接口插件',
    dirPath: 'src/plugins/trace/ & web-api/',
    color: '#9333ea',
    softBg: 'rgba(147, 51, 234, 0.08)',
    description: '非阻塞事件旁听、去重脱敏落库、SSE 实时直播推送、Gzip 压缩与会话导出。',
    bounds: { x: 20, y: 1520, width: 2780, height: 310 },
  },
];

/** 分区快速查找表（遵循 JM003 禁 switch）。 */
const ZONE_SPEC_MAP: ReadonlyMap<ArchZoneId, ArchZoneSpec> = new Map(
  ARCH_ZONES.map((zone) => [zone.id, zone]),
);

/** 三类图形节点元信息查表（遵循 JM003 禁 switch）。 */
export const NODE_KIND_META_MAP: Readonly<Record<CausalNodeKind, CausalNodeKindMeta>> = {
  variable: {
    kind: 'variable',
    label: 'ER 数据结构表',
    shortBadge: '{ } ER',
    shapeKind: 'double-rounded-rect',
    shapeLabel: '双线圆角 ER 表卡',
    description: 'ER 实体表形态卡片，逐行展示 TS 接口核心属性、类型、中文作用与回放真实值。',
  },
  function: {
    kind: 'function',
    label: '功能 / 处理模块',
    shortBadge: 'ƒ FN',
    shapeKind: 'left-accent-card',
    shapeLabel: '左侧色条模块卡',
    description: '带实心左侧色条的模块卡片，表示执行校验、路由、推理或持久化转换的处理单元。',
  },
  event: {
    kind: 'event',
    label: '独立事件块',
    shortBadge: '⚡ EVENT',
    shapeKind: 'diamond-badge',
    shapeLabel: '45° 菱形事件块',
    description: '45° 旋转菱形高亮徽章节点，表示总线派发或广播的关键状态跃迁事件。',
  },
};

/** 四条真实对应 src/ 的端到端因果运转主线定义（大白话中文主标 + 专业副标）。 */
export const CAUSAL_CHAINS: readonly CausalChainSpec[] = [
  {
    id: 'boot',
    order: 1,
    name: '1. 启动与装配',
    shortTitle: '启动与装配',
    englishTitle: 'CLI → 配置校验 → 插件装配',
    color: '#3b82f6',
    softBg: 'rgba(59, 130, 246, 0.15)',
    badgeLabel: '单向拓扑装配',
    isLoop: false,
    summary: '解析启动命令参数、校验并填充运行时配置，按依赖顺序装好全部插件并开放端口。',
    triggerSummary: 'CLI 参数 → 参数校验 → 运行时配置 → 按依赖装插件 → 就绪事件 → 端口与机器人上线',
  },
  {
    id: 'channel',
    order: 2,
    name: '2. 消息收发流',
    shortTitle: '消息收发流',
    englishTitle: '飞书/网页入站 → 路由 → 模型回复',
    color: '#14b8a6',
    softBg: 'rgba(20, 184, 166, 0.15)',
    badgeLabel: '双端入站回传',
    isLoop: false,
    summary: '飞书或网页消息进来后先去重和路由，再交由机器人串行调大模型与工具并原路回复。',
    triggerSummary: '消息入站 → 入站事件 → 前缀路由 → 会话入参表 → 模型推理与工具 → 出站事件 → 原路回信',
  },
  {
    id: 'patrol',
    order: 3,
    name: '3. 定时巡检与任务自动派单',
    shortTitle: '定时巡检与任务自动派单',
    englishTitle: '原巡检闭环线 · Swarm / CTList',
    color: '#ef4444',
    softBg: 'rgba(239, 68, 68, 0.16)',
    badgeLabel: '红色闭环自驱',
    isLoop: true,
    summary: '定时器零费用预筛到期自动任务，抢占工作区写锁派单执行或发人工拍板卡后闭环等待下轮。',
    triggerSummary: '巡检节拍器 → 节拍事件 → 扫描任务池 → 派单与写锁表 → 认领或拍板 → 决策卡事件 ↻ 回写下轮',
  },
  {
    id: 'trace',
    order: 4,
    name: '4. 实时日志追踪与网页直播推送',
    shortTitle: '实时日志追踪与网页直播推送',
    englishTitle: '原追踪 SSE 流 · Trace / SSE',
    color: '#a855f7',
    softBg: 'rgba(168, 85, 247, 0.16)',
    badgeLabel: '旁听脱敏推流',
    isLoop: false,
    summary: '非阻塞旁听模型、工具与审批关口，脱敏写入单调轨迹表并通过 SSE 实时推给网页工作台。',
    triggerSummary: '执行拦截点 → 旁听捕获 → 轨迹与归档表 → SSE 推流引擎 → 工作台实时面板 → 脱敏导出',
  },
];

/** 主线快速查找表（遵循 JM003 禁 switch）。 */
const CHAIN_SPEC_MAP: ReadonlyMap<CausalChainId, CausalChainSpec> = new Map(
  CAUSAL_CHAINS.map((chain) => [chain.id, chain]),
);

/** 全部图谱因果节点清单（31 个真实映射 src/ 与 web/，分布于 8 大分区，大白话中文主标 + 英文副标）。 */
export const CAUSAL_ARCH_NODES: readonly CausalArchNode[] = [
  // =========================================================================
  // 链路 1（深蓝）：1. 启动与装配（Zone 1: core）
  // =========================================================================
  {
    id: 'boot-cli-argv',
    kind: 'variable',
    zoneId: 'core',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '启动时的 CLI 参数',
    filePath: 'src/CliEntry.ts',
    symbolName: 'process.argv.slice(2)',
    summary: '程序启动时从命令行读入的原始参数切片，决定运行子命令、端口、监听地址与数据目录。',
    inputSpec: '操作系统进程命令行参数向量 process.argv',
    outputSpec: 'readonly string[] 传给 mainMod.runMain(argv)',
    fieldPreview: ['subcommand', '--host', '--port', '--data'],
    structuredFields: [
      { name: 'argv[0]', type: "'version' | 'serve' | 'db-migrate'", desc: '启动执行的子命令分支' },
      { name: '--host', type: 'string', desc: '服务监听网卡地址（默认 127.0.0.1）' },
      { name: '--port', type: 'string | number', desc: '网页与接口监听端口（默认 30186）' },
      { name: '--data', type: 'string', desc: '数据与配置目录名（默认 jimubotsData）' },
    ],
    position: { x: 50, y: 90 },
  },
  {
    id: 'boot-parse-cli',
    kind: 'function',
    zoneId: 'core',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '入口校验与解析服务参数',
    filePath: 'src/utils/Checks.ts',
    symbolName: 'parseServeArgs() / checkServeOptions()',
    summary: '在程序最外层统一解析命令行标志、拦截非法路径穿越并检查端口范围是否合规。',
    inputSpec: '未校验的 argv.slice(1) 命令行参数数组',
    outputSpec: 'RawServeInput → 合并 config.yaml 生成 ServeOptions',
    fieldPreview: ['parseServeArgs()', 'checkServeOptions()', 'checkYamlConfig()'],
    structuredFields: [
      { name: 'parseServeArgs', type: '(args: readonly string[]) => RawServeInput', desc: '提取合法 CLI 启动参数字段' },
      { name: 'checkServeOptions', type: '(input: RawServeInput) => ServeOptions', desc: '校验数据目录与端口安全边界' },
      { name: 'isAbsoluteOrDrivePath', type: '(rawPath: string) => boolean', desc: '拦截非法绝对路径或盘符穿越' },
    ],
    position: { x: 470, y: 110 },
  },
  {
    id: 'boot-runtime-config',
    kind: 'variable',
    zoneId: 'core',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '运行时配置与装配对象',
    filePath: 'src/utils/Checks.ts',
    symbolName: 'JimuConfig & ServeOptions',
    summary: '一次性校验并冻结后的全局配置数据结构，保存服务端口、插件清单、机器人与工作区映射。',
    inputSpec: 'CLI 覆盖选项 + config.yaml 原始 YAML 解析树',
    outputSpec: '注入 ctx.resources.config 供全平台只读消费',
    fieldPreview: ['server', 'plugins[]', 'bots[]', 'workspaces{}'],
    structuredFields: [
      { name: 'server', type: '{ host, port, token, workerToken }', desc: '监听绑定地址与双角色鉴权令牌' },
      { name: 'plugins', type: 'readonly PluginMountConfig[]', desc: '已启用的内置插件清单与专属配置' },
      { name: 'bots', type: 'readonly BotConfig[]', desc: '机器人列表（模型、提示词、工作区）' },
      { name: 'workspaces', type: 'Readonly<Record<string, string>>', desc: '授权工作区名称与目录边界映射' },
    ],
    position: { x: 850, y: 90 },
  },
  {
    id: 'boot-load-plugins',
    kind: 'function',
    zoneId: 'core',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '按依赖顺序总装内置插件',
    filePath: 'src/plugins/Index.ts',
    symbolName: 'sortPluginsByDependencies() & src/Main.ts#createApp()',
    summary: '先挂载核心底座服务，再按插件前置依赖做拓扑排序依次装载，确保上游服务先就绪。',
    inputSpec: 'ctx.resources.config.plugins 启用插件清单',
    outputSpec: '全部生产插件按 DAG 顺序注册并写入 pluginStatus',
    fieldPreview: ['Resources', 'Tools', 'Sessions', 'DAG 12 Plugins'],
    structuredFields: [
      {
        name: 'sortPluginsByDependencies',
        type: '(names: readonly string[]) => string[]',
        desc: '依赖拓扑排序防止前置服务缺失',
      },
      { name: 'getPlugin', type: '(name: string) => BuiltinPluginModule', desc: '按名查找内置插件与兼容别名' },
      {
        name: 'src/Main.ts#createApp',
        type: '(opts: CreateAppOptions) => Promise<JimuApp>',
        desc: '总装核心底座、插件与 HTTP 服务',
      },
    ],
    position: { x: 1270, y: 110 },
  },
  {
    id: 'boot-event-ready',
    kind: 'event',
    zoneId: 'core',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '系统就绪开工事件',
    filePath: 'src/Main.ts',
    symbolName: "ctx.emit('ready', argv)",
    summary: '全部插件装配、路由注册且监听端口打开后发出的全局就绪信号，唤醒通道与巡检。',
    inputSpec: 'await httpServer.start() 端口绑定成功',
    outputSpec: '广播 argv: string[] 唤醒定时器、长连接与启动快照采集',
    fieldPreview: ['ctx.emit("ready")', 'http/register', 'argv[]'],
    structuredFields: [
      { name: 'eventName', type: "'ready'", desc: '全局开工广播事件名' },
      { name: 'argv', type: 'string[]', desc: '透传的命令行启动参数切片' },
      { name: 'predecessor', type: "ctx.serial('http/register')", desc: '前置串行路由挂载关口' },
    ],
    position: { x: 1660, y: 98 },
  },
  {
    id: 'boot-http-bots',
    kind: 'function',
    zoneId: 'core',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '启动网页端口与机器人注册表',
    filePath: 'src/Server.ts',
    symbolName: 'JimuHttpServer.start() & src/plugins/agent-core/Bots.ts#BotsService',
    summary: '打开 Fastify 5 网页与接口监听端口，同时完成机器人注册与历史会话状态恢复。',
    inputSpec: 'ServeOptions + 各插件注册的 HTTP 路由树',
    outputSpec: '监听端口就绪 + BotsService / 静态页面正式对外服务',
    fieldPreview: ['fastifyApp.listen()', 'BotsService', 'health probe'],
    structuredFields: [
      { name: 'JimuHttpServer.start', type: '() => Promise<{ host, port }>', desc: '绑定指定地址与监听端口' },
      {
        name: 'src/utils/WebStatic.ts#registerWebAndWorkbenchRoutes',
        type: '() => void',
        desc: '同源托管控制台、工作台与架构页',
      },
      {
        name: 'src/plugins/agent-core/Bots.ts#BotsService',
        type: 'cordis.Service',
        desc: '动态加载机器人清单与单会话队列',
      },
    ],
    position: { x: 2000, y: 110 },
  },

  // =========================================================================
  // 链路 2（青绿）：2. 消息收发流（Zones: feishu / collab / agent-core / runtime-tools / memory-kb）
  // =========================================================================
  {
    id: 'msg-ingress',
    kind: 'function',
    zoneId: 'feishu',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '飞书长连接与网页发消息入口',
    filePath: 'src/plugins/feishu/Transport.ts',
    symbolName: 'LarkSdkTransport / webApi POST ./api/message',
    summary: '统一双端收信网关：接收飞书长连接推送并幂等去重，或受理网页控制台发来的对话。',
    inputSpec: '飞书 im.message.receive_v1 推送或网页 JSON 请求',
    outputSpec: '按 (appId, message_id) 去重并提取附件后触发入站事件',
    fieldPreview: ['LarkSdkTransport', 'POST /api/message', 'TTL LRU 去重'],
    structuredFields: [
      {
        name: 'handleInboundEvent',
        type: '(ev: FeishuReceiveMessageEvent) => Promise<FeishuInboundResult>',
        desc: '飞书长连接消息归一化与去重处理',
      },
      { name: 'POST /api/message/async', type: '202 Accepted + sessionId', desc: '网页前端异步受理对话接口' },
      { name: 'getRequestAuth', type: '(req: FastifyRequest) => AuthContext', desc: '本机免令牌/远端 Bearer 强鉴权' },
    ],
    position: { x: 50, y: 460 },
  },
  {
    id: 'msg-event-inbound',
    kind: 'event',
    zoneId: 'feishu',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '收到渠道入站消息事件',
    filePath: 'src/plugins/feishu/index.ts',
    symbolName: "ctx.serial('channel/after-receive', payload)",
    summary: '渠道消息通过白名单与去重后广播的标准入站事件，携带应用号、会话号与身份标记。',
    inputSpec: '已通过白名单与幂等去重的渠道消息',
    outputSpec: '串行投递 FeishuAfterReceiveEvent 给下游路由判别器',
    fieldPreview: ['appId', 'chatId', 'isOwner', 'handled?'],
    structuredFields: [
      { name: 'channel', type: "'feishu'", desc: '入站来源渠道固定标识' },
      { name: 'isOwner', type: 'boolean', desc: '是否命中管理员或已配对主人身份' },
      { name: 'botId / sessionId', type: 'string', desc: '映射归属的机器人与稳定会话 ID' },
      { name: 'handled', type: 'boolean | undefined', desc: '下游中继接管标志（true 则跳过直投）' },
    ],
    position: { x: 460, y: 448 },
  },
  {
    id: 'msg-event-send',
    kind: 'event',
    zoneId: 'feishu',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '回复生成完毕发回渠道事件',
    filePath: 'src/plugins/feishu/index.ts',
    symbolName: "ctx.emit('channel/send', payload)",
    summary: '模型回答收尾或外部协作节点回信后发出的统一出站事件，锁定来源应用号防串号。',
    inputSpec: '最终文本回复 + 来源 appId / chatId / sessionId 上下文',
    outputSpec: '驱动渠道适配器按源回发并撤回输入态提示表情',
    fieldPreview: ['channel', 'appId', 'chatId', 'replyToMessageId'],
    structuredFields: [
      { name: 'channel', type: "'feishu' | 'http'", desc: '目标投递渠道标识' },
      { name: 'appId', type: 'string | undefined', desc: '多飞书应用防串号回发锁定键' },
      { name: 'text', type: 'string', desc: '经脱敏清洗后的待投递正文' },
    ],
    position: { x: 460, y: 662 },
  },
  {
    id: 'msg-egress',
    kind: 'function',
    zoneId: 'feishu',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '飞书分段回信与网页收尾推送',
    filePath: 'src/plugins/feishu/index.ts',
    symbolName: 'FeishuService.sendReply() & HTTP Response',
    summary: '按来源应用优先级防串号并自动按 4000 字节分段发飞书，或向网页推送本轮结束帧。',
    inputSpec: 'FeishuChannelSendPayload 或 Web SSE 订阅连接',
    outputSpec: 'SendReplyResult（安全分段回执）或网页终态响应',
    fieldPreview: ['splitTextByUtf8Bytes()', 'sendReply()', 'SSE done'],
    structuredFields: [
      { name: 'sendReply', type: '(input: SendReplyInput) => Promise<SendReplyResult>', desc: '安全分段异步回发飞书消息' },
      { name: 'sanitizeFeishuOutboundText', type: '(text: string) => string', desc: '出站敏感凭证二次脱敏过滤' },
      { name: 'sendDoneFrame', type: 'event: done', desc: '通知网页控制台本轮对话完结' },
    ],
    position: { x: 50, y: 674 },
  },
  {
    id: 'msg-route-relay',
    kind: 'function',
    zoneId: 'collab',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '前缀直通与外部协作路由判别',
    filePath: 'src/plugins/collab/Relay.ts',
    symbolName: 'handleFeishuAfterReceive()',
    summary: '检查消息是否带外部协作助手前缀或独占机器人规则，命中转中继队列，否则直投本地机器人。',
    inputSpec: 'FeishuAfterReceiveEvent（含前缀与发送者身份标记）',
    outputSpec: '命中转入中继队列并置 handled=true；未命中放行本地对话',
    fieldPreview: ['独占 Bot 规则', '前缀直通', '管理员直连'],
    structuredFields: [
      {
        name: 'handleFeishuAfterReceive',
        type: '(rawEvent: unknown) => Promise<void>',
        desc: '只读消费 channel/after-receive 判别路由',
      },
      { name: 'RelayHelperRule', type: '{ name, prefixes, kind }', desc: '外部协同助手前缀匹配规则表' },
      { name: 'relayPending', type: 'RelayPendingMeta', desc: '会话等待外部协同回信的挂起元数据' },
    ],
    position: { x: 800, y: 460 },
  },
  {
    id: 'msg-fast-decision',
    kind: 'function',
    zoneId: 'collab',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '极速网页单步决策引擎',
    filePath: 'src/plugins/collab/FastDecision.ts',
    symbolName: 'FastDecisionService',
    summary: '无状态 S0→S1→S2 网页单步决策：DOM 精简蒸馏、零工具极速响应与自动降级兜底。',
    inputSpec: 'FastWebDecideInput（经 DOM 蒸馏裁剪 ≤80 节点与防注入包装）',
    outputSpec: 'FastWebDecideResult（S0/S1/S2_RECOMMENDED、白名单校验 targetId）',
    fieldPreview: ['distillCompactDomSnapshot()', 'decide()', 'POST /api/collab/fast-decide'],
    structuredFields: [
      {
        name: 'FastDecisionService.decide',
        type: '(input: FastWebDecideInput) => Promise<FastWebDecideResult>',
        desc: '无状态极速网页单步决策，零会话写入',
      },
      {
        name: 'distillCompactDomSnapshot',
        type: '(input: DistillCompactDomInput) => DistilledCompactDomSnapshot',
        desc: '过滤脚本噪声并脱敏页面凭据',
      },
      {
        name: 'POST /api/collab/fast-decide',
        type: '受强鉴权保护（仅放行管理员与成员账号）',
        desc: '无状态决策接口，支持断连取消',
      },
    ],
    position: { x: 1180, y: 636 },
  },
  {
    id: 'msg-envelope-state',
    kind: 'variable',
    zoneId: 'agent-core',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '单次对话入参与会话持久化表',
    filePath: 'src/plugins/agent-core/Bots.ts',
    symbolName: 'ReceiveMessageInput & SessionRow',
    summary: '封装本轮用户正文、图片文件附件与数据库会话行，前台默认限制思考档位保证秒回体验。',
    inputSpec: '路由确认的目标 botId、sessionId、正文与附件列表',
    outputSpec: '落库 sessions 表并进入按 sessionId 串行执行队列',
    fieldPreview: ['sessionId', 'kind', 'maxThinkingEffort', 'transcript[]'],
    structuredFields: [
      { name: 'sessionId', type: 'string', desc: '持久化会话唯一主键' },
      { name: 'kind', type: "'front' | 'background' | 'guest'", desc: '区分前台秒回、后台任务与受限访客' },
      { name: 'maxThinkingEffort', type: 'ThinkingEffort', desc: '前台会话思考强度封顶护栏（≤ medium）' },
      { name: 'transcript', type: 'readonly SessionMessage[]', desc: '完整多轮对话与工具调用轨迹' },
    ],
    position: { x: 1530, y: 440 },
  },
  {
    id: 'msg-bots-model',
    kind: 'function',
    zoneId: 'agent-core',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '机器人串行排队与大模型推理',
    filePath: 'src/plugins/agent-core/Bots.ts',
    symbolName: 'BotsService.receiveMessage() → ModelPiService',
    summary: '按会话号严格串行执行主循环，调用多供应商大模型流式推理并过安全闸门执行工具。',
    inputSpec: 'ReceiveMessageInput + SessionRow 历史上下文窗口',
    outputSpec: 'ReceiveMessageResult（最终回复、步数、工具执行明细）',
    fieldPreview: ['Session.run()', 'handleBeforeModel()', 'pi-ai stream'],
    structuredFields: [
      {
        name: 'receiveMessage',
        type: '(input: ReceiveMessageInput) => Promise<ReceiveMessageResult>',
        desc: '按 sessionId 串行推进本轮模型对话',
      },
      { name: 'handleBeforeModel', type: '(req: ChatRequest) => Promise<void>', desc: '多协议模型流式调度与备用回退' },
      { name: 'Tools.execute', type: '(call, session, signal) => Promise<ToolOutcome>', desc: '过安全闸门执行已登记工具' },
    ],
    position: { x: 1950, y: 460 },
  },
  {
    id: 'msg-vision-sidecar',
    kind: 'function',
    zoneId: 'runtime-tools',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '本机视觉找色与识图工具桥',
    filePath: 'src/plugins/runtime-tools/VisionClient.ts',
    symbolName: 'VisionSidecarClient',
    summary: '锁定本机回环白名单直连视觉侧车服务执行找色与模板匹配，侧车离线时优雅降级。',
    inputSpec: '模型视觉工具调用（frameId / data / path / raw 四选一）',
    outputSpec: '命中坐标/匹配框结果或 { available: false, reason: "offline" }',
    fieldPreview: ['validateVisionBaseUrl()', 'registerFrame()', 'findTemplate()'],
    structuredFields: [
      {
        name: 'VisionSidecarClient',
        type: 'class (getHealth / registerFrame / findColor / findTemplate)',
        desc: '严格回环直连与超时熔断的视觉客户端',
      },
      {
        name: 'validateVisionBaseUrl',
        type: '(rawUrl: string) => string',
        desc: '仅放行本机回环地址并封禁运维端口防 SSRF',
      },
      {
        name: 'resolveVisionBaseUrl',
        type: '(input: ResolveVisionBaseUrlInput) => string',
        desc: '按显式配置、环境变量与托管探活解析地址',
      },
    ],
    position: { x: 2350, y: 460 },
  },
  {
    id: 'msg-jimumem-client',
    kind: 'function',
    zoneId: 'memory-kb',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '语义记忆检索与本地全文降级',
    filePath: 'src/plugins/memory/JimuMemClient.ts',
    symbolName: 'JimuMemClient',
    summary: '对接本机向量图谱记忆引擎执行多跳语义检索与脱敏写入，离线时无感降级本地 FTS5。',
    inputSpec: '隔离域记忆检索与文档摄取请求（默认受信任回环 :30188）',
    outputSpec: '脱敏多跳图谱命中列表 ParsedJimuMemHit[] 或本地 FTS5 结果',
    fieldPreview: ['probeHealth()', 'ingestDocs()', 'search()', 'FTS5 fallback'],
    structuredFields: [
      {
        name: 'JimuMemClient',
        type: 'class (probeHealth / ingestDocs / removeDoc / search)',
        desc: '外链防绕过校验与超时中止记忆客户端',
      },
      {
        name: 'normalizeAndValidateJimuMemUrl',
        type: '(input) => string',
        desc: '校验受信任本地地址并封禁非法外联',
      },
      {
        name: 'parseJimuMemSearchHits',
        type: '(input) => ParsedJimuMemHit[]',
        desc: '标准化检索结果并全量过凭据脱敏',
      },
    ],
    position: { x: 2320, y: 780 },
  },
  {
    id: 'kb-backlink-index',
    kind: 'function',
    zoneId: 'memory-kb',
    primaryChainId: 'channel',
    chainIds: ['channel'],
    title: '知识库双向链接与三栏引用图谱',
    filePath: 'src/plugins/knowledge/BacklinkIndex.ts',
    symbolName: 'BacklinkIndex',
    summary: '以独立 kb_links 边表维护 Markdown [[双链]] 与知识/任务/记忆三栏 URN 反向引用，零旧表迁移。',
    inputSpec: 'Markdown 知识文档快照、画布节点关联或显式三栏 URN 绑定',
    outputSpec: '按角色权限裁剪后的出链、反向链接与未解析目标图谱视图',
    fieldPreview: ['parseMarkdownWikiLinks()', 'validateTriadUrn()', 'kb_links'],
    structuredFields: [
      {
        name: 'BacklinkIndex',
        type: 'class (ensureSchema / syncDocLinks / getDocLinks)',
        desc: '零旧表迁表维护独立 kb_links 边表索引',
      },
      {
        name: 'parseMarkdownWikiLinks',
        type: '(input: ParseMarkdownWikiLinksInput) => ParsedWikiLink[]',
        desc: '跳过代码块与行内代码的 [[双链]] 解析器',
      },
      {
        name: 'canAuthReadKnowledgeDoc',
        type: '(input) => boolean',
        desc: '按角色、工作区与私密标签裁剪反向链接',
      },
    ],
    position: { x: 2700, y: 780 },
  },

  // =========================================================================
  // 链路 3（警示红 · 闭环环形线）：3. 定时巡检与任务自动派单（Zones: collab / ctlist）
  // =========================================================================
  {
    id: 'patrol-timer',
    kind: 'function',
    zoneId: 'collab',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '定时巡检周期节拍器',
    filePath: 'src/plugins/collab/Swarm.ts',
    symbolName: 'startPatrolTimerIfConfigured()',
    summary: '按配置的巡检间隔定时唤醒扫描并内置防重叠标志，同时接收闭环状态回写等待下轮。',
    inputSpec: '配置的 patrolIntervalMs (>0) 或上一轮巡检闭环回写信号',
    outputSpec: '非停机且无并发在途时触发 runPatrolTick() 节拍',
    fieldPreview: ['setInterval()', 'patrolTimerRunning', 'patrolIntervalMs'],
    structuredFields: [
      { name: 'startPatrolTimerIfConfigured', type: '() => void', desc: '初始化可自动 unref 的周期巡检定时器' },
      { name: 'patrolTimerRunning', type: 'boolean', desc: '防止上一轮未结束导致定时器重叠踩踏' },
      { name: 'patrolQueue.run', type: "('patrol_tick', fn) => Promise<T>", desc: '串行队列保证单实例节拍有序' },
    ],
    position: { x: 800, y: 856 },
  },
  {
    id: 'patrol-event-tick',
    kind: 'event',
    zoneId: 'collab',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '定时巡检节拍触发事件',
    filePath: 'src/plugins/collab/Swarm.ts',
    symbolName: 'runPatrolTick() & swarm/patrol-dispatched',
    summary: '巡检到点或手动触发事件：先执行零费用纯代码预筛，空队列直接结束绝不浪费模型额度。',
    inputSpec: '定时器到点或手动调用 POST ./api/swarm/patrol/tick',
    outputSpec: '进入待办任务池扫描；命中自动任务时广播 swarm/patrol-dispatched',
    fieldPreview: ['nowMs', 'onlyPastDue', '零 Token 守卫'],
    structuredFields: [
      { name: 'RunPatrolTickInput', type: '{ nowMs?, workspace?, botId?, limit? }', desc: '单对象巡检入参契约' },
      { name: 'PatrolDispatchItem', type: '{ taskId, outcome, childSessionId?, reason? }', desc: '单任务巡检执行明细' },
    ],
    position: { x: 1200, y: 844 },
  },
  {
    id: 'patrol-action-plan',
    kind: 'variable',
    zoneId: 'collab',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '自动派单计划与工作区写锁表',
    filePath: 'src/plugins/collab/Swarm.ts',
    symbolName: 'PatrolDispatchItem & WorkspaceLockSnapshot',
    summary: '记录本次认领的任务号、工作区独占写锁凭证、防撞车标签与独立后台执行会话号。',
    inputSpec: '筛选出的到期 TaskRecord + 目标执行 Bot 与工作区',
    outputSpec: '原子获取 write 写锁与 claimTask 占坑后的执行计划对象',
    fieldPreview: ['patrolBatchId', 'lockMode: "write"', 'patrolSessionId', 'taskId'],
    structuredFields: [
      { name: 'taskId', type: 'string', desc: '认领锁定的待办任务唯一主键' },
      { name: 'patrolSessionId', type: 'string', desc: '独立后台巡检子会话 ID（不污染前台）' },
      { name: 'lockMode', type: "'write' | 'readonly'", desc: '同工作区写锁互斥凭证（冲突抛 409）' },
      { name: 'lockTags', type: 'readonly string[]', desc: '跨任务防撞车占坑互斥标签' },
    ],
    position: { x: 1130, y: 1136 },
  },
  {
    id: 'patrol-personas-review',
    kind: 'function',
    zoneId: 'collab',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '多角色并行无状态方案评审',
    filePath: 'src/plugins/collab/Personas.ts',
    symbolName: 'PersonasService',
    summary: '以架构/安全/产品/测试四角色并行评审脱敏快照，零写工具、零会话落库且角色间互不可见。',
    inputSpec: 'ReviewSnapshotInput（脱敏快照、代码变更或任务摘要）',
    outputSpec: 'PersonasReviewResult（PASS / PASS_WITH_WARNINGS / BLOCK 与 P0-P2 清单）',
    fieldPreview: ['reviewSnapshot()', 'toolsCount: 0', 'stateless: true'],
    structuredFields: [
      {
        name: 'PersonasService.reviewSnapshot',
        type: '(input: ReviewSnapshotInput) => Promise<PersonasReviewResult>',
        desc: '严格无状态多角色并发评审，剥离工具且不污染会话表',
      },
      {
        name: 'listBuiltinPersonas',
        type: '() => PersonaSummary[]',
        desc: '返回内置开源通用评审角色模板摘要清单',
      },
      {
        name: 'POST /api/personas/review',
        type: '受强鉴权保护（拒绝访客与受限外部协同节点）',
        desc: '支持异构模型分配、超时取消与过期快照标注',
      },
    ],
    position: { x: 790, y: 1156 },
  },
  {
    id: 'patrol-scan-pool',
    kind: 'function',
    zoneId: 'ctlist',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '零费用扫描到期自动任务池',
    filePath: 'src/plugins/ctlist/Tasks.ts',
    symbolName: 'TasksService.findDuePatrolCandidates()',
    summary: '纯代码扫描数据库待办池，硬锁拦截人类专属任务，只放行到期且允许 AI 自动执行的任务。',
    inputSpec: '当前时间戳 nowMs、工作区筛选与 patrolModes: ["auto"]',
    outputSpec: 'filtered TaskRecord[] 候选列表（空数组立即 0 Token 返回）',
    fieldPreview: ['findDuePatrolCandidates()', 'humanOnly===false', "patrol==='auto'"],
    structuredFields: [
      { name: 'findDuePatrolCandidates', type: '(input) => Promise<TaskRecord[]>', desc: '零 Token 预筛到期可执行任务' },
      { name: 'humanOnlyGuard', type: 'humanOnly || executor !== "bot"', desc: '硬锁拦截人类专属任务防止 AI 越权' },
    ],
    position: { x: 1550, y: 1068 },
  },
  {
    id: 'patrol-claim-decide',
    kind: 'function',
    zoneId: 'ctlist',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '认领后台任务或生成人工拍板卡',
    filePath: 'src/plugins/ctlist/Checklist.ts',
    symbolName: 'src/plugins/ctlist/Tasks.ts#claimTask() & ChecklistService.createDecision()',
    summary: '认领自动任务拉起独立后台会话静默完成并回写结果；需要人工决策时生成统一拍板卡片。',
    inputSpec: '已持锁的 PatrolDispatchItem 执行计划或待拍板方案选项',
    outputSpec: '更新任务状态/摘要，或落盘决策卡至 <dataDir>/checklist/items.json',
    fieldPreview: ['claimTask()', 'spawnBackground', 'createDecision()'],
    structuredFields: [
      {
        name: 'src/plugins/ctlist/Tasks.ts#claimTask',
        type: '(input: ClaimTaskInput) => Promise<TaskRecord>',
        desc: '认领到期自动任务并校验写锁互斥',
      },
      {
        name: 'createDecision',
        type: '(input: CreateDecisionInput) => Promise<CreateDecisionResult>',
        desc: '生成带推荐方案的统一决策卡片',
      },
      { name: 'notifyDesktop', type: 'ctx.notifyDesktop({ title, body, url })', desc: '异步推送桌面通知提示人工拍板' },
    ],
    position: { x: 1950, y: 1168 },
  },
  {
    id: 'patrol-event-decision',
    kind: 'event',
    zoneId: 'ctlist',
    primaryChainId: 'patrol',
    chainIds: ['patrol'],
    title: '人工拍板决策卡已生成事件',
    filePath: 'src/plugins/ctlist/Checklist.ts',
    symbolName: "ctx.emit('ctlist/decision-created', payload)",
    summary: '决策卡片原子落盘后广播的事件，同步释放工作区写锁、刷新心跳并闭环等待下轮巡检。',
    inputSpec: 'DecisionCardRecord 成功持久化落盘',
    outputSpec: '通知工作台决策中心并闭环回写任务心跳，释放锁等待下轮节拍',
    fieldPreview: ['itemId', 'decision', '闭环回写定时器'],
    structuredFields: [
      { name: 'itemId', type: 'string', desc: '绑定的清单任务主键 ID' },
      { name: 'decision.status', type: "'pending' | 'resolved'", desc: '决策卡片实时拍板状态' },
      { name: 'loopFeedback', type: 'releaseLock + updateHeartbeat', desc: '释放工作区锁并回到定时器等待下轮巡检' },
    ],
    position: { x: 2360, y: 1156 },
  },

  // =========================================================================
  // 链路 4（紫罗兰）：4. 实时日志追踪与网页直播推送（Zone 8: trace-web）
  // =========================================================================
  {
    id: 'trace-exec-point',
    kind: 'function',
    zoneId: 'trace-web',
    primaryChainId: 'trace',
    chainIds: ['trace'],
    title: '模型与工具及审批拦截执行点',
    filePath: 'src/Sessions.ts',
    symbolName: 'serial(before-model/tool) & src/plugins/security-gate/Approval.ts#decideApproval()',
    summary: '会话主循环四道串行拦门关口与安全审批决议点，每次模型、工具与审批变化都从这里流过。',
    inputSpec: 'ChatRequest / ToolGate / ToolDone / DecideApprovalInput',
    outputSpec: '经内核调度分发产生可观测状态跃迁事件',
    fieldPreview: ['before-model', 'before-tool', 'decideApproval()'],
    structuredFields: [
      { name: 'session/before-model', type: 'ctx.serial(ChatRequest)', desc: '关口一：注入系统提示词与模型调度' },
      { name: 'session/before-tool', type: 'ctx.serial(ToolGate)', desc: '关口三：路径沙箱、命令守卫与审批拦门' },
      {
        name: 'src/plugins/security-gate/Approval.ts#decideApproval',
        type: '(input: DecideApprovalInput) => ApprovalRecord',
        desc: '强核验后落盘人工审批结果',
      },
    ],
    position: { x: 50, y: 1604 },
  },
  {
    id: 'trace-event-step',
    kind: 'event',
    zoneId: 'trace-web',
    primaryChainId: 'trace',
    chainIds: ['trace'],
    title: '非阻塞旁听捕获运行事件',
    filePath: 'src/plugins/trace/index.ts',
    symbolName: "ctx.on('internal/dispatch') & session/change",
    summary: 'Trace 插件在后台静默旁听所有内核事件（按需由 #debug 触发录制），出错绝不阻断主业务。',
    inputSpec: '内核事件派发或显式 trace.recordEvent(payload)',
    outputSpec: '提取脱敏关键变量 facts 与变更键 changedKeys 准备落库',
    fieldPreview: ['internal/dispatch', 'session/change', 'trace/record'],
    structuredFields: [
      { name: 'eventName', type: 'string', desc: '捕获到的事件名（如 session/before-tool）' },
      { name: 'changedKeys', type: 'readonly string[]', desc: '相比同会话上一次轨迹发生变化的变量键' },
      { name: 'nonBlockingGuard', type: 'try/catch warn only', desc: '旁听异常绝不阻断主业务执行' },
    ],
    position: { x: 460, y: 1592 },
  },
  {
    id: 'trace-span-duallog',
    kind: 'variable',
    zoneId: 'trace-web',
    primaryChainId: 'trace',
    chainIds: ['trace'],
    title: '轨迹事件表与脱敏归档快照',
    filePath: 'src/plugins/trace/Schema.ts',
    symbolName: 'TraceEventRow / ContextBlob / src/plugins/agent-core/Bots.ts#writeSessionMarkdownDualLogSafe',
    summary: '全局递增序号轨迹表、SHA-256 去重快照表以及可读 Markdown 双轨对话归档（全量脱敏）。',
    inputSpec: 'ExtractedDispatchInfo（经密码/Token/密钥全量清洗）',
    outputSpec: '写入 trace_events + context_blobs 与 sessions-md/*.md',
    fieldPreview: ['seq: number', 'blobHash (SHA-256)', 'changedKeys[]', 'sessions-md/'],
    structuredFields: [
      { name: 'seq', type: 'number', desc: '全局严格单调递增序号（支撑断点续传）' },
      { name: 'blobHash', type: 'string | null', desc: 'SHA-256 内容去重快照引用哈希' },
      { name: 'changedKeys', type: 'readonly string[]', desc: '本步相比上步发生变化的变量键名列表' },
      {
        name: 'src/plugins/agent-core/Bots.ts#writeSessionMarkdownDualLogSafe',
        type: '(input) => void',
        desc: '同步落盘脱敏后的可读 Markdown 对话归档',
      },
    ],
    position: { x: 820, y: 1584 },
  },
  {
    id: 'trace-sse-bus',
    kind: 'function',
    zoneId: 'trace-web',
    primaryChainId: 'trace',
    chainIds: ['trace'],
    title: '实时日志增量推流引擎',
    filePath: 'src/plugins/web-api/index.ts',
    symbolName: 'formatSseFrame() / GET ./api/sessions/:id/events',
    summary: '支持断线游标续传的 SSE 实时推流引擎，按 15 秒心跳保活把新轨迹与会话状态直播给浏览器。',
    inputSpec: '新落库的 TraceEventItem 与 session/change 内存通知',
    outputSpec: '输出标准 SSE 帧（event: trace / session / done）',
    fieldPreview: ['GET /events', '?afterSeq=', 'formatSseFrame()'],
    structuredFields: [
      { name: 'parseSseAfterSeq', type: '(req) => number', desc: '优先读取 Last-Event-ID 实现无重复续传' },
      { name: 'formatSseFrame', type: '({ id?, event, data }) => string', desc: '格式化标准 UTF-8 SSE 事件帧' },
    ],
    position: { x: 1260, y: 1604 },
  },
  {
    id: 'trace-workbench-ui',
    kind: 'variable',
    zoneId: 'trace-web',
    primaryChainId: 'trace',
    chainIds: ['trace'],
    title: '右侧工作台实时轨迹与决策面板',
    filePath: 'web/ContextPanel.tsx',
    symbolName: 'ContextPanel & apps/checklist/DecisionCenter.tsx#DecisionCenter View',
    summary: '前端实时消费 SSE 直播流并按需懒加载去重快照，同步刷新事件轨迹时间线与审批决策列表。',
    inputSpec: 'fetch SSE 流帧 + GET ./api/trace/blobs/:hash 按需展开',
    outputSpec: '渲染实时轨迹流、变量变化 diff 与待审批工单交互视图',
    fieldPreview: ['traceEvents[]', 'blobCache', 'approvalList[]', 'latestSeq'],
    structuredFields: [
      { name: 'traceEvents', type: 'readonly TraceEventItem[]', desc: '右侧轨迹时间线当前增量事件数组' },
      { name: 'blobCache', type: 'ReadonlyMap<string, TraceBlobRecord>', desc: '按 SHA-256 哈希按需拉取并缓存的快照' },
      { name: 'latestSeq', type: 'number', desc: '当前前端已同步到的最大事件序号游标' },
      {
        name: 'apps/checklist/DecisionCenter.tsx#DecisionCenter',
        type: 'React.JSX.Element',
        desc: '积木清单统一决策拍板中心极简视图组件',
      },
    ],
    position: { x: 1670, y: 1584 },
  },
  {
    id: 'trace-session-export',
    kind: 'function',
    zoneId: 'trace-web',
    primaryChainId: 'trace',
    chainIds: ['trace'],
    title: '会话脱敏导出为笔记与 JSON',
    filePath: 'src/plugins/web-api/SessionExport.ts',
    symbolName: 'formatSessionAsMarkdown',
    summary: '按角色与会话归属严格隔离后，将多轮对话与长工具输出折叠导出为 Obsidian Markdown 或 JSON。',
    inputSpec: 'GET /api/sessions/:id/export?format=md|json 与会话轨迹快照',
    outputSpec: '附带 YAML Frontmatter、脱敏正文与防头注入下载头的文档流',
    fieldPreview: ['formatSessionAsMarkdown()', 'formatSessionAsJson()', 'assertSessionExportAllowed()'],
    structuredFields: [
      {
        name: 'formatSessionAsMarkdown',
        type: '(input: FormatSessionMarkdownInput) => string',
        desc: '渲染带防注入 YAML Frontmatter 与折叠块的 Markdown',
      },
      {
        name: 'assertSessionExportAllowed',
        type: '(input: AssertSessionExportAccessInput) => void',
        desc: '严格校验角色与成员会话归属隔离，默认拒绝未授权导出',
      },
      {
        name: 'buildSessionExportHeaders',
        type: '(input: BuildExportHeadersInput) => Record<string, string>',
        desc: '生成安全文件名与 private, no-store 响应头防止头注入',
      },
    ],
    position: { x: 2110, y: 1604 },
  },
  {
    id: 'boot-http-gzip',
    kind: 'function',
    zoneId: 'trace-web',
    primaryChainId: 'boot',
    chainIds: ['boot'],
    title: '网页响应自动 Gzip 压缩钩子',
    filePath: 'src/plugins/web-api/Compression.ts',
    symbolName: 'registerGzipCompressionHook',
    summary: '在 Fastify onSend 阶段对 ≥1024B 文本/JSON 自动 Gzip 压缩，协变 Vary/ETag 并严格放行 SSE。',
    inputSpec: 'JimuHttpServer Fastify 实例与客户端 Accept-Encoding 请求头',
    outputSpec: '压缩更小时返回 Gzip Buffer 并追加 Vary: Accept-Encoding，流式与 SSE 原样透传',
    fieldPreview: ['clientAcceptsGzip()', 'isCompressibleContentType()', 'GZIP_MIN_PAYLOAD_BYTES'],
    structuredFields: [
      {
        name: 'registerGzipCompressionHook',
        type: '(input: RegisterGzipCompressionInput) => void',
        desc: '幂等挂载全站 HTTP 自动 Gzip onSend 压缩钩子',
      },
      {
        name: 'clientAcceptsGzip',
        type: '(acceptEncodingHeader) => boolean',
        desc: '按 RFC 9110 质量因子 q= 协变校验客户端 gzip 能力',
      },
      {
        name: 'isCompressibleContentType',
        type: '(contentTypeHeader) => boolean',
        desc: '校验可压缩文本/JSON 白名单并严格排除 text/event-stream',
      },
    ],
    position: { x: 2510, y: 1604 },
  },
];

/** 全部因果连线清单（4 条主线确定因果链路 + 闭环红线 + 跨区桥接边 + 零遮挡正交走廊路由）。 */
export const CAUSAL_ARCH_EDGES: readonly CausalArchEdge[] = [
  // ---- 主线 1：启动与装配 ----
  {
    id: 'edge-boot-1',
    source: 'boot-cli-argv',
    target: 'boot-parse-cli',
    chainId: 'boot',
    label: '解析入参',
    condition: '进程启动并进入 runMain(argv) 时，必然将 CLI 参数切片交给入口解析器',
    payloadDesc: 'argv.slice(1): readonly string[]（子命令与监听参数标志）',
    labelPoint: { x: 388, y: 174 },
  },
  {
    id: 'edge-boot-2',
    source: 'boot-parse-cli',
    target: 'boot-runtime-config',
    chainId: 'boot',
    label: '生成配置快照',
    condition: 'parseServeArgs() 与 checkServeOptions() 校验通过后，必然合并生成冻结配置快照',
    payloadDesc: 'JimuConfig & ServeOptions（已剔除非法路径与越界端口）',
    labelPoint: { x: 772, y: 174 },
  },
  {
    id: 'edge-boot-3',
    source: 'boot-runtime-config',
    target: 'boot-load-plugins',
    chainId: 'boot',
    label: '按依赖装插件',
    condition: 'createApp() 持有 JimuConfig 后，必然先挂载骨架服务再按 DAG 拓扑排序装配插件',
    payloadDesc: 'ctx.resources.config.plugins + sortPluginsByDependencies() 拓扑序列',
    labelPoint: { x: 1188, y: 174 },
  },
  {
    id: 'edge-boot-4',
    source: 'boot-load-plugins',
    target: 'boot-event-ready',
    chainId: 'boot',
    label: '装配完成必触发',
    condition: '全部插件挂载与 http/register 串行路由注册完毕后，必然广播 ready 开工事件',
    payloadDesc: "ctx.emit('ready', argv)（携带命令行启动参数切片）",
    labelPoint: { x: 1577, y: 174 },
  },
  {
    id: 'edge-boot-5',
    source: 'boot-event-ready',
    target: 'boot-http-bots',
    chainId: 'boot',
    label: '激活端口与机器人',
    condition: '服务监听就绪并广播 ready 后，Fastify 端口与 Bot 注册表正式进入对外接单态',
    payloadDesc: 'JimuHttpServer 绑定端口句柄 + 已登记 BotConfig[] 列表',
    labelPoint: { x: 1916, y: 174 },
  },
  {
    id: 'edge-boot-6',
    source: 'boot-http-bots',
    target: 'boot-http-gzip',
    chainId: 'boot',
    sourceHandle: 'bottom-out',
    targetHandle: 'right-in',
    label: '挂载自动 Gzip 钩子',
    condition: 'JimuHttpServer 启动并挂载 web-api 路由时，必然幂等注册 onSend 透明 Gzip 压缩钩子',
    payloadDesc: 'RegisterGzipCompressionInput（按 RFC 9110 协商压缩并严格放行 SSE 流）',
    waypoints: [
      { x: 2121, y: 358 },
      { x: 3035, y: 358 },
      { x: 3035, y: 1668 },
    ],
    labelPoint: { x: 3035, y: 920 },
  },

  // ---- 主线 2：消息收发流 ----
  {
    id: 'edge-channel-1',
    source: 'msg-ingress',
    target: 'msg-event-inbound',
    chainId: 'channel',
    label: '去重派发入站',
    condition: '入站消息通过身份白名单与 (appId, message_id) 去重校验后，必然派发标准入站事件',
    payloadDesc: 'FeishuAfterReceiveEvent（含 appId / chatId / botId / isOwner / attachments）',
    labelPoint: { x: 367, y: 524 },
  },
  {
    id: 'edge-channel-2',
    source: 'msg-event-inbound',
    target: 'msg-route-relay',
    chainId: 'channel',
    label: '跨区路由判别',
    condition: "ctx.serial('channel/after-receive') 触发时，必然先由 Relay 消费者执行前缀与直通规则判别",
    payloadDesc: 'FeishuAfterReceiveEvent（含可选 handled 控制标志）',
    labelPoint: { x: 716, y: 524 },
  },
  {
    id: 'edge-channel-3',
    source: 'msg-route-relay',
    target: 'msg-envelope-state',
    chainId: 'channel',
    label: '组装会话入参表',
    condition: '未被 Relay 接管的消息必然映射稳定 sessionId 与 botId，组装为标准化入站载荷',
    payloadDesc: 'ReceiveMessageInput & SessionRow（附带前后台思考强度护栏）',
    labelPoint: { x: 1277, y: 524 },
  },
  {
    id: 'edge-channel-4',
    source: 'msg-envelope-state',
    target: 'msg-bots-model',
    chainId: 'channel',
    label: '入队串行调模型',
    condition: 'SessionRow 入队后，BotsService 必然按 sessionId 串行推进模型与工具主循环',
    payloadDesc: 'ChatRequest（system 提示词 + tools 清单 + 活跃窗口历史消息）',
    labelPoint: { x: 1868, y: 524 },
  },
  {
    id: 'edge-channel-5',
    source: 'msg-bots-model',
    target: 'msg-event-send',
    chainId: 'channel',
    sourceHandle: 'bottom-out',
    targetHandle: 'right-in',
    label: '生成回信发回飞书区',
    condition: '模型推理主循环到达 done / stopped / failed 终态时，必然触发标准化出站事件',
    payloadDesc: 'FeishuChannelSendPayload（channel / appId / chatId / replyText）',
    waypoints: [
      { x: 2071, y: 804 },
      { x: 690, y: 804 },
      { x: 690, y: 738 },
    ],
    labelPoint: { x: 1620, y: 804 },
  },
  {
    id: 'edge-channel-6',
    source: 'msg-event-send',
    target: 'msg-egress',
    chainId: 'channel',
    sourceHandle: 'left-out',
    targetHandle: 'right-in',
    label: '原应用分段回传',
    condition: '收到 channel/send 事件后，必然按 appId 锁定发送端并执行 4000 字节分段投递',
    payloadDesc: 'SendReplyResult（飞书分段 messageIds 或 Web SSE 终态帧）',
    labelPoint: { x: 367, y: 738 },
  },
  {
    id: 'edge-channel-7',
    source: 'msg-bots-model',
    target: 'msg-vision-sidecar',
    chainId: 'channel',
    label: '调用本机视觉工具',
    condition: '模型推理调用视觉找色或模板匹配工具时，必然经回环白名单直连本地 vision-rs Sidecar',
    payloadDesc: 'VisionFindColorInput / VisionFindTemplateInput → 命中坐标或 offline 降级结果',
    labelPoint: { x: 2262, y: 524 },
  },
  {
    id: 'edge-channel-8',
    source: 'msg-bots-model',
    target: 'msg-jimumem-client',
    chainId: 'channel',
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    label: '跨区检索语义记忆',
    condition: '会话上下文检索或记忆写入时，必然优先探测 jimumem 引擎并在离线时自动降级 FTS5',
    payloadDesc: 'JimuMemQueryInput / JimuMemIngestInput → ParsedJimuMemHit[]',
    waypoints: [
      { x: 2071, y: 678 },
      { x: 2432, y: 678 },
    ],
    labelPoint: { x: 2200, y: 678 },
  },
  {
    id: 'edge-channel-9',
    source: 'msg-bots-model',
    target: 'kb-backlink-index',
    chainId: 'channel',
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    label: '查询三栏双链图谱',
    condition: '会话上下文检索、知识文档双链写入或三栏引用查询时，通过独立 kb_links 边表解析 kb/ctlist/mem 关联',
    payloadDesc: 'jimu://(kb|ctlist|mem)/<id> → DocLinksQueryResult（按角色权限裁剪）',
    waypoints: [
      { x: 2071, y: 660 },
      { x: 2812, y: 660 },
    ],
    labelPoint: { x: 2610, y: 660 },
  },
  {
    id: 'edge-channel-10',
    source: 'msg-bots-model',
    target: 'msg-fast-decision',
    chainId: 'channel',
    sourceHandle: 'bottom-out',
    targetHandle: 'right-in',
    label: '极速网页单步决策',
    condition: '前台/后台会话调用 fast_web_decide 工具或无状态请求网页单步动作时，经 S0→S1→S2 快速收敛',
    payloadDesc: 'FastWebDecideInput（脱敏紧凑快照 ≤80 节点）→ FastWebDecideResult（toolsCount: 0）',
    waypoints: [{ x: 2071, y: 700 }],
    labelPoint: { x: 1700, y: 700 },
  },

  // ---- 主线 3：定时巡检与任务自动派单（含红色闭环回写边） ----
  {
    id: 'edge-patrol-1',
    source: 'patrol-timer',
    target: 'patrol-event-tick',
    chainId: 'patrol',
    label: '定时唤醒节拍',
    condition: '定时器到达 patrolIntervalMs 周期且无在途任务时，必然触发一次巡检节拍事件',
    payloadDesc: 'RunPatrolTickInput（nowMs / workspace / botId / patrolModes）',
    labelPoint: { x: 1112, y: 920 },
  },
  {
    id: 'edge-patrol-2',
    source: 'patrol-event-tick',
    target: 'patrol-scan-pool',
    chainId: 'patrol',
    label: '跨区零费用预筛',
    condition: 'runPatrolTick() 启动后，必然先纯代码扫描待办池，空队列直接 0 Token 结束',
    payloadDesc: '查询条件 { nowMs, patrolModes: ["auto"], onlyPastDue }',
    waypoints: [
      { x: 1472, y: 920 },
      { x: 1472, y: 1132 },
    ],
    labelPoint: { x: 1472, y: 920 },
  },
  {
    id: 'edge-patrol-3',
    source: 'patrol-scan-pool',
    target: 'patrol-action-plan',
    chainId: 'patrol',
    sourceHandle: 'left-out',
    targetHandle: 'right-in',
    label: '组装写锁派单表',
    condition: '筛出非 humanOnly 且 executor=bot 的到期任务后，必然组装含写锁凭证的执行计划',
    payloadDesc: 'PatrolDispatchItem + WorkspaceLockSnapshot（lockMode: "write"）',
    waypoints: [
      { x: 1468, y: 1132 },
      { x: 1468, y: 1201 },
    ],
    labelPoint: { x: 1468, y: 1152 },
  },
  {
    id: 'edge-patrol-4',
    source: 'patrol-action-plan',
    target: 'patrol-claim-decide',
    chainId: 'patrol',
    label: '认领执行或发拍板卡',
    condition: '工作区写锁与 claimTask 占坑成功后，必然执行后台任务或创建人工决策拍板卡',
    payloadDesc: '独立后台 patrolSessionId 推理任务或 CreateDecisionInput',
    waypoints: [
      { x: 1468, y: 1221 },
      { x: 1468, y: 1254 },
      { x: 1860, y: 1254 },
      { x: 1860, y: 1232 },
    ],
    labelPoint: { x: 1662, y: 1254 },
  },
  {
    id: 'edge-patrol-5',
    source: 'patrol-claim-decide',
    target: 'patrol-event-decision',
    chainId: 'patrol',
    label: '决策卡落盘必触发',
    condition: '决策卡片原子落盘至 items.json 后，必然广播 ctlist/decision-created 事件',
    payloadDesc: 'ChecklistDecisionCreatedEvent（itemId + DecisionCardRecord）',
    labelPoint: { x: 2267, y: 1232 },
  },
  {
    id: 'edge-patrol-6',
    source: 'patrol-event-decision',
    target: 'patrol-personas-review',
    chainId: 'patrol',
    sourceHandle: 'bottom-out',
    targetHandle: 'bottom-in',
    label: '触发多角色独立评审',
    condition: '高风险方案或决策快照需要独立审校时，可触发 PersonasService 无状态多角色并发复核',
    payloadDesc: 'ReviewSnapshotInput（零工具、零落库）→ PersonasReviewResult（PASS/BLOCK）',
    waypoints: [
      { x: 2453, y: 1428 },
      { x: 893, y: 1428 },
    ],
    labelPoint: { x: 1920, y: 1428 },
  },
  {
    id: 'edge-patrol-loop',
    source: 'patrol-event-decision',
    target: 'patrol-timer',
    chainId: 'patrol',
    isLoopEdge: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'bottom-in',
    label: '闭环回写 · 释放锁等下轮',
    condition: '巡检执行或决策卡创建收敛后，必然释放工作区锁、刷新任务心跳并回环等待下一巡检节拍',
    payloadDesc: '释放 WorkspaceLock + 更新 lastHeartbeatAt + 重置 patrolTimerRunning=false',
    waypoints: [
      { x: 2453, y: 1474 },
      { x: 742, y: 1474 },
      { x: 742, y: 1054 },
      { x: 903, y: 1054 },
    ],
    labelPoint: { x: 1380, y: 1474 },
  },

  // ---- 主线 4：实时日志追踪与网页直播推送 ----
  {
    id: 'edge-trace-1',
    source: 'trace-exec-point',
    target: 'trace-event-step',
    chainId: 'trace',
    label: '旁听捕获变化',
    condition: '任意模型、工具或审批关口在总线派发时，Trace 旁听器必然无阻塞捕获',
    payloadDesc: 'internal/dispatch(mode, event, args) 或 trace/record 载荷',
    labelPoint: { x: 367, y: 1668 },
  },
  {
    id: 'edge-trace-2',
    source: 'trace-event-step',
    target: 'trace-span-duallog',
    chainId: 'trace',
    label: '脱敏写入轨迹表',
    condition: '旁听器完成敏感凭证脱敏与 changedKeys 比对后，必然分配递增 seq 并落库归档',
    payloadDesc: 'TraceEventRow + SHA-256 去重 ContextBlob + DualLog Markdown',
    labelPoint: { x: 726, y: 1668 },
  },
  {
    id: 'edge-trace-3',
    source: 'trace-span-duallog',
    target: 'trace-sse-bus',
    chainId: 'trace',
    label: '按 seq 增量订阅',
    condition: '轨迹写入或 session/change 通知到达时，SSE 推送总线必然按游标增量序列化',
    payloadDesc: 'afterSeq 增量 TraceEventItem[] + SseSessionEventPayload',
    labelPoint: { x: 1168, y: 1668 },
  },
  {
    id: 'edge-trace-4',
    source: 'trace-sse-bus',
    target: 'trace-workbench-ui',
    chainId: 'trace',
    label: '直播推至网页端',
    condition: 'formatSseFrame() 输出标准 SSE 帧后，前端工作台必然实时刷新轨迹与决策面板',
    payloadDesc: 'event: trace / session / done + 按需拉取 SHA-256 快照内容',
    labelPoint: { x: 1577, y: 1668 },
  },
  {
    id: 'edge-trace-5',
    source: 'trace-workbench-ui',
    target: 'trace-session-export',
    chainId: 'trace',
    label: '按权限脱敏导出',
    condition: '用户在工作台发起会话导出时，必然经角色归属核验并脱敏生成 Obsidian Markdown 或 JSON',
    payloadDesc: 'GET /api/sessions/:id/export?format=md|json → 含 Frontmatter 的安全文档流',
    labelPoint: { x: 2018, y: 1668 },
  },

  // ---- 跨主线协同桥接边（总览与节点 A→B 溯源可见） ----
  {
    id: 'edge-cross-boot-channel',
    source: 'boot-event-ready',
    target: 'msg-bots-model',
    chainId: 'boot',
    isCrossChain: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    label: '唤醒智能体核心',
    condition: '系统 ready 事件落地后，BotsService 与 ModelPiService 正式接管入站会话推演',
    payloadDesc: '已装配的 ctx.bots / ctx.modelPi / ctx.tools 运行时上下文',
    waypoints: [
      { x: 1753, y: 358 },
      { x: 2062, y: 358 },
    ],
    labelPoint: { x: 1905, y: 358 },
  },
  {
    id: 'edge-cross-channel-patrol',
    source: 'msg-bots-model',
    target: 'patrol-claim-decide',
    chainId: 'channel',
    isCrossChain: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    label: '复用后台推理执行器',
    condition: '巡检认领后台任务时，必然通过 BotsService.spawnBackgroundSession() 复用统一模型循环',
    payloadDesc: 'kind="background" 独立子会话上下文与受控工具沙箱',
    labelPoint: { x: 2066, y: 895 },
  },
  {
    id: 'edge-cross-kb-patrol',
    source: 'kb-backlink-index',
    target: 'patrol-claim-decide',
    chainId: 'channel',
    isCrossChain: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    label: '提供知识库双链上下文',
    condition: 'CTList 清单块引用知识库文档时，通过 kb_links 三栏 URN 边提供双向溯源上下文',
    payloadDesc: 'jimu://ctlist/<itemId> ↔ jimu://kb/<docId> 显式引用边',
    waypoints: [
      { x: 2821, y: 972 },
      { x: 2112, y: 972 },
      { x: 2112, y: 1110 },
      { x: 2062, y: 1110 },
    ],
    labelPoint: { x: 2560, y: 972 },
  },
  {
    id: 'edge-cross-patrol-trace',
    source: 'patrol-claim-decide',
    target: 'trace-exec-point',
    chainId: 'trace',
    isCrossChain: true,
    sourceHandle: 'bottom-out',
    targetHandle: 'top-in',
    label: '全程留痕进入追踪区',
    condition: '巡检派发、工具调用与审批卡生成过程同步经过核心关口进入全量轨迹追踪',
    payloadDesc: 'TraceRecordPayload & ApprovalRecord 状态流转记录',
    waypoints: [
      { x: 2071, y: 1384 },
      { x: 162, y: 1384 },
    ],
    labelPoint: { x: 520, y: 1384 },
  },
];

/** 节点快速索引表。 */
const NODE_BY_ID_MAP: ReadonlyMap<string, CausalArchNode> = new Map(
  CAUSAL_ARCH_NODES.map((node) => [node.id, node]),
);

/** 连线快速索引表。 */
const EDGE_BY_ID_MAP: ReadonlyMap<string, CausalArchEdge> = new Map(
  CAUSAL_ARCH_EDGES.map((edge) => [edge.id, edge]),
);

/**
 * 获取指定因果主线的元信息配置（缺省回退至第一条主线）。
 * @param chainId 主线唯一标识。
 * @returns 只读主线元信息。
 */
export function getChainSpec(chainId: CausalChainId): CausalChainSpec {
  const found = CHAIN_SPEC_MAP.get(chainId);
  if (found !== undefined) return found;

  return CAUSAL_CHAINS[0] as CausalChainSpec;
}

/**
 * 获取指定插件/核心分区的元信息配置（缺省回退至公共核心区）。
 * @param zoneId 分区唯一标识。
 * @returns 分区元信息。
 */
export function getZoneSpec(zoneId: ArchZoneId): ArchZoneSpec {
  const found = ZONE_SPEC_MAP.get(zoneId);
  if (found !== undefined) return found;

  return ARCH_ZONES[0] as ArchZoneSpec;
}

/**
 * 查询归属于指定插件/核心分区的全部架构节点。
 * @param zoneId 分区 ID。
 * @returns 该分区下的节点列表。
 */
export function getNodesByZoneId(zoneId: ArchZoneId): readonly CausalArchNode[] {
  return CAUSAL_ARCH_NODES.filter((node) => node.zoneId === zoneId);
}

/**
 * 按节点 ID 精确查询架构图谱节点。
 * @param nodeId 节点 ID。
 * @returns 匹配的节点定义或 undefined。
 */
export function getNodeById(nodeId: string): CausalArchNode | undefined {
  return NODE_BY_ID_MAP.get(nodeId);
}

/**
 * 按连线 ID 精确查询架构图谱因果边。
 * @param edgeId 连线 ID。
 * @returns 匹配的连线定义或 undefined。
 */
export function getEdgeById(edgeId: string): CausalArchEdge | undefined {
  return EDGE_BY_ID_MAP.get(edgeId);
}

/**
 * 查询三类节点几何图形元信息（variable / function / event）。
 * @param kind 节点分类枚举。
 * @returns 节点图形与文案元信息。
 */
export function getNodeKindMeta(kind: CausalNodeKind): CausalNodeKindMeta {
  return NODE_KIND_META_MAP[kind];
}

/**
 * 计算任意节点的直接上游因果（由谁必然触发）与直接下游因果（必然触发谁）。
 * @param nodeId 目标节点 ID。
 * @returns 上下游节点与连线配对清单。
 */
export function getNodeCausalRelations(nodeId: string): CausalNodeRelations {
  const upstream: CausalNodeRelationItem[] = [];
  const downstream: CausalNodeRelationItem[] = [];

  for (const edge of CAUSAL_ARCH_EDGES) {
    if (edge.target === nodeId) {
      const sourceNode = NODE_BY_ID_MAP.get(edge.source);
      if (sourceNode !== undefined) {
        upstream.push({ edge, node: sourceNode });
      }
    }
    if (edge.source === nodeId) {
      const targetNode = NODE_BY_ID_MAP.get(edge.target);
      if (targetNode !== undefined) {
        downstream.push({ edge, node: targetNode });
      }
    }
  }
  return { upstream, downstream };
}

/**
 * 沿着有向图收集从起点出发的可达节点与沿途边 ID 集合（支持正向或反向追溯 A→B 完整因果链）。
 * @param startNodeId 起始节点 ID。
 * @param direction `'upstream'` 反向追溯祖先，`'downstream'` 正向追溯后继。
 * @returns 可达节点集合与沿途连线集合。
 */
function collectReachableLineage(
  startNodeId: string,
  direction: 'upstream' | 'downstream',
): { readonly nodeIds: Set<string>; readonly edgeIds: Set<string> } {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  if (!NODE_BY_ID_MAP.has(startNodeId)) return { nodeIds, edgeIds };

  const queue: string[] = [startNodeId];
  const visited = new Set<string>([startNodeId]);

  while (queue.length > 0) {
    const currentId = queue.shift();
    if (currentId === undefined) {
      continue;
    }
    for (const edge of CAUSAL_ARCH_EDGES) {
      let matches = false;
      let neighborId = '';
      if (direction === 'upstream' && edge.target === currentId) {
        matches = true;
        neighborId = edge.source;
      }
      if (direction === 'downstream' && edge.source === currentId) {
        matches = true;
        neighborId = edge.target;
      }
      if (!matches) {
        continue;
      }
      edgeIds.add(edge.id);
      if (!visited.has(neighborId)) {
        visited.add(neighborId);
        nodeIds.add(neighborId);
        queue.push(neighborId);
      }
    }
  }
  return { nodeIds, edgeIds };
}

/**
 * 按关键词搜索图谱节点（匹配中文主标、英文符号副标、源码路径、分区名、摘要与字段预览）。
 * @param query 搜索关键词。
 * @returns 命中的节点列表（空串返回空数组）。
 */
export function searchCausalNodes(query: string): readonly CausalArchNode[] {
  const cleanQuery = query.trim().toLowerCase();
  if (cleanQuery.length === 0) return [];

  const matched: CausalArchNode[] = [];
  for (const node of CAUSAL_ARCH_NODES) {
    const zone = getZoneSpec(node.zoneId);
    const haystack = [
      node.title,
      node.filePath,
      node.symbolName,
      node.summary,
      zone.title,
      zone.dirPath,
      ...node.fieldPreview,
    ]
      .join(' ')
      .toLowerCase();
    if (haystack.includes(cleanQuery)) {
      matched.push(node);
    }
  }
  return matched;
}

/**
 * 将实时变量值格式化为简洁可读的单行预览文本（用于 ER 表内联展示）。
 * @param rawValue 已脱敏的属性值。
 * @returns 截断后的展示文本。
 */
export function formatLiveFieldPreview(rawValue: unknown): string {
  if (rawValue === null || rawValue === undefined) return '—';
  if (typeof rawValue === 'boolean' || typeof rawValue === 'number') return String(rawValue);
  if (typeof rawValue === 'bigint') return String(rawValue);
  if (typeof rawValue === 'symbol') return rawValue.toString();
  if (typeof rawValue === 'function') return '[函数]';
  if (Array.isArray(rawValue)) return `[${String(rawValue.length)} 项]`;

  if (typeof rawValue === 'string') {
    const compact = rawValue.replace(/\s+/gu, ' ').trim();
    if (compact.length <= 28) return compact;

    return `${compact.slice(0, 27)}…`;
  }

  const keys = Object.keys(rawValue);
  return `{${String(keys.length)} 键}`;
}

/**
 * 纯函数计算当前因果主线筛选、插件分区高亮、真实运行回放命中、A→B 节点聚焦与搜索状态表。
 * @param input 单对象入参。
 * @returns 完整高亮/淡出/动画集合与建议 fitView 节点清单。
 */
export function computeCausalHighlightState(input: ComputeCausalHighlightInput): CausalHighlightState {
  let validFocusedNode: string | undefined;
  if (input.focusedNodeId !== undefined && NODE_BY_ID_MAP.has(input.focusedNodeId)) {
    validFocusedNode = input.focusedNodeId;
  }

  let validFocusedEdge: CausalArchEdge | undefined;
  if (input.focusedEdgeId !== undefined) {
    validFocusedEdge = EDGE_BY_ID_MAP.get(input.focusedEdgeId);
  }

  let validFocusedZone: ArchZoneId | undefined;
  if (input.focusedZoneId !== undefined && ZONE_SPEC_MAP.has(input.focusedZoneId)) {
    validFocusedZone = input.focusedZoneId;
  }

  let upstreamNodeIds = new Set<string>();
  let downstreamNodeIds = new Set<string>();
  const lineageNodeIds = new Set<string>();
  const lineageEdgeIds = new Set<string>();

  if (validFocusedNode !== undefined) {
    const up = collectReachableLineage(validFocusedNode, 'upstream');
    const down = collectReachableLineage(validFocusedNode, 'downstream');
    upstreamNodeIds = up.nodeIds;
    downstreamNodeIds = down.nodeIds;
    lineageNodeIds.add(validFocusedNode);
    for (const id of up.nodeIds) {
      lineageNodeIds.add(id);
    }
    for (const id of down.nodeIds) {
      lineageNodeIds.add(id);
    }
    for (const id of up.edgeIds) {
      lineageEdgeIds.add(id);
    }
    for (const id of down.edgeIds) {
      lineageEdgeIds.add(id);
    }
  }

  const liveHitNodeIds = new Set<string>();
  const liveHitEdgeIds = new Set<string>();
  const hasSnapshot = input.activeSnapshot !== undefined;
  if (input.activeSnapshot !== undefined) {
    if (Array.isArray(input.activeSnapshot.hitNodeIds)) {
      for (const nid of input.activeSnapshot.hitNodeIds) {
        if (typeof nid === 'string' && NODE_BY_ID_MAP.has(nid)) {
          liveHitNodeIds.add(nid);
        }
      }
    }
    if (Array.isArray(input.activeSnapshot.hitEdgeIds)) {
      for (const eid of input.activeSnapshot.hitEdgeIds) {
        if (typeof eid === 'string' && EDGE_BY_ID_MAP.has(eid)) {
          liveHitEdgeIds.add(eid);
        }
      }
    }
    for (const edge of CAUSAL_ARCH_EDGES) {
      if (liveHitNodeIds.has(edge.source) && liveHitNodeIds.has(edge.target)) {
        liveHitEdgeIds.add(edge.id);
      }
    }
  }

  const isolateNodeLineage = input.isolateNodeLineage === true && validFocusedNode !== undefined;
  const searchMatchedNodeIds = new Set(searchCausalNodes(input.searchQuery ?? '').map((item) => item.id));

  const highlightedNodeIds = new Set<string>();
  const dimmedNodeIds = new Set<string>();
  const nodeOpacityById = new Map<string, number>();

  for (const node of CAUSAL_ARCH_NODES) {
    let isHighlighted = true;
    let dimmedOpacity = DIMMED_OPACITY;

    if (input.activeChainId !== ALL_CHAINS_ID && !node.chainIds.includes(input.activeChainId)) {
      isHighlighted = false;
    }
    if (validFocusedZone !== undefined && node.zoneId !== validFocusedZone) {
      isHighlighted = false;
    }
    if (hasSnapshot && !liveHitNodeIds.has(node.id)) {
      isHighlighted = false;
      dimmedOpacity = REPLAY_IDLE_OPACITY;
      if (input.activeChainId !== ALL_CHAINS_ID && !node.chainIds.includes(input.activeChainId)) {
        dimmedOpacity = DIMMED_OPACITY;
      }
    }
    if (isolateNodeLineage && !lineageNodeIds.has(node.id)) {
      isHighlighted = false;
      dimmedOpacity = DIMMED_OPACITY;
    }
    if (
      validFocusedEdge !== undefined
      && !isolateNodeLineage
      && !hasSnapshot
      && input.activeChainId === ALL_CHAINS_ID
      && validFocusedZone === undefined
    ) {
      if (node.id === validFocusedEdge.source || node.id === validFocusedEdge.target) {
        isHighlighted = true;
      }
    }

    if (isHighlighted) {
      highlightedNodeIds.add(node.id);
      nodeOpacityById.set(node.id, 1);
      continue;
    }
    dimmedNodeIds.add(node.id);
    nodeOpacityById.set(node.id, dimmedOpacity);
  }

  const highlightedEdgeIds = new Set<string>();
  const dimmedEdgeIds = new Set<string>();
  const animatedEdgeIds = new Set<string>();
  const edgeOpacityById = new Map<string, number>();

  for (const edge of CAUSAL_ARCH_EDGES) {
    const isCross = edge.isCrossChain === true;
    let isHighlighted = true;

    if (input.activeChainId !== ALL_CHAINS_ID) {
      isHighlighted = edge.chainId === input.activeChainId && !isCross;
    }
    if (validFocusedZone !== undefined) {
      const srcNode = NODE_BY_ID_MAP.get(edge.source);
      const tgtNode = NODE_BY_ID_MAP.get(edge.target);
      isHighlighted = isHighlighted && (srcNode?.zoneId === validFocusedZone || tgtNode?.zoneId === validFocusedZone);
    }
    if (hasSnapshot) {
      isHighlighted = isHighlighted && liveHitEdgeIds.has(edge.id);
    }
    if (isolateNodeLineage) {
      isHighlighted = isHighlighted && lineageEdgeIds.has(edge.id);
    }

    const touchesFocusedNode =
      validFocusedNode !== undefined && (edge.source === validFocusedNode || edge.target === validFocusedNode);
    const isSelectedEdge = validFocusedEdge !== undefined && edge.id === validFocusedEdge.id;

    if (!isHighlighted) {
      dimmedEdgeIds.add(edge.id);
      edgeOpacityById.set(edge.id, DIMMED_OPACITY);
      continue;
    }

    highlightedEdgeIds.add(edge.id);
    let edgeOpacity = 1;
    if (
      input.activeChainId === ALL_CHAINS_ID
      && !hasSnapshot
      && validFocusedZone === undefined
      && isCross
      && !touchesFocusedNode
      && !isSelectedEdge
    ) {
      edgeOpacity = CROSS_CHAIN_IDLE_OPACITY;
    }
    edgeOpacityById.set(edge.id, edgeOpacity);

    if (
      input.activeChainId !== ALL_CHAINS_ID
      || hasSnapshot
      || validFocusedZone !== undefined
      || isolateNodeLineage
      || touchesFocusedNode
      || isSelectedEdge
    ) {
      animatedEdgeIds.add(edge.id);
    }
  }

  let fitTargetNodeIds = CAUSAL_ARCH_NODES.map((node) => node.id);
  if (input.activeChainId !== ALL_CHAINS_ID || validFocusedZone !== undefined || isolateNodeLineage || hasSnapshot) {
    fitTargetNodeIds = [...highlightedNodeIds];
  }

  return {
    activeChainId: input.activeChainId,
    focusedZoneId: validFocusedZone,
    isolateNodeLineage,
    highlightedNodeIds,
    dimmedNodeIds,
    highlightedEdgeIds,
    dimmedEdgeIds,
    animatedEdgeIds,
    liveHitNodeIds,
    liveHitEdgeIds,
    upstreamNodeIds,
    downstreamNodeIds,
    searchMatchedNodeIds,
    nodeOpacityById,
    edgeOpacityById,
    fitTargetNodeIds,
  };
}

/**
 * 将架构领域节点、8 大插件分区背景与因果边投影为 `@xyflow/react` 可直接消费的元素集合。
 * - `nodes` 保持纯架构节点集合，与既有单测 100% 兼容；
 * - `zoneNodes` 为底图 8 大插件分区线框节点，画布按 `[...zoneNodes, ...nodes]` 合并渲染并完整同步缩放平移。
 * @param input 已计算的因果高亮快照与选中/回放上下文。
 * @returns 标准 React Flow `nodes`、`edges` 与 `zoneNodes` 数组。
 */
export function buildReactFlowElements(input: BuildReactFlowElementsInput): {
  readonly nodes: xyflow.Node<CausalFlowNodeData, CausalNodeKind>[];
  readonly edges: xyflow.Edge<CausalFlowEdgeData, 'causal'>[];
  readonly zoneNodes: xyflow.Node<CausalFlowZoneData, 'zone'>[];
} {
  const { highlight, focusedNodeId, focusedEdgeId, focusedZoneId, activeSnapshot, pendingRequirementCounts } = input;

  const zoneNodes: xyflow.Node<CausalFlowZoneData, 'zone'>[] = ARCH_ZONES.map((zone) => {
    const zoneMembers = CAUSAL_ARCH_NODES.filter((item) => item.zoneId === zone.id);
    const liveHitCount = zoneMembers.filter((item) => highlight.liveHitNodeIds.has(item.id)).length;
    const pendingNoteCount = pendingRequirementCounts?.get(zone.id) ?? 0;
    const isSelected = focusedZoneId === zone.id;
    const dimmed = focusedZoneId !== undefined && !isSelected;

    return {
      id: `zone-${zone.id}`,
      type: 'zone',
      position: { x: zone.bounds.x, y: zone.bounds.y },
      style: { width: zone.bounds.width, height: zone.bounds.height, pointerEvents: 'none' },
      zIndex: -10,
      draggable: false,
      selectable: false,
      focusable: false,
      data: {
        zone,
        nodeCount: zoneMembers.length,
        liveHitCount,
        pendingNoteCount,
        isSelected,
        dimmed,
      },
    };
  });

  const nodes: xyflow.Node<CausalFlowNodeData, CausalNodeKind>[] = CAUSAL_ARCH_NODES.map((archNode) => {
    const chainSpec = getChainSpec(archNode.primaryChainId);
    const zoneSpec = getZoneSpec(archNode.zoneId);
    const dimmed = highlight.dimmedNodeIds.has(archNode.id);
    const opacity = highlight.nodeOpacityById.get(archNode.id) ?? 1;
    const isSelected = focusedNodeId === archNode.id;
    const isLiveHit = highlight.liveHitNodeIds.has(archNode.id);
    let liveValue: types.ArchNodeLiveValue | undefined;
    if (
      activeSnapshot !== undefined
      && typeof activeSnapshot.nodeValues === 'object'
      && activeSnapshot.nodeValues !== null
    ) {
      liveValue = activeSnapshot.nodeValues[archNode.id];
    }

    let relationRole: CausalFlowNodeData['relationRole'] = 'none';
    if (isSelected) {
      relationRole = 'focus';
    }
    if (!isSelected && highlight.upstreamNodeIds.has(archNode.id)) {
      relationRole = 'upstream';
    }
    if (!isSelected && highlight.downstreamNodeIds.has(archNode.id)) {
      relationRole = 'downstream';
    }

    return {
      id: archNode.id,
      type: archNode.kind,
      position: { x: archNode.position.x, y: archNode.position.y },
      selected: isSelected,
      draggable: false,
      selectable: true,
      zIndex: 2,
      data: {
        archNode,
        zoneSpec,
        chainColor: chainSpec.color,
        chainSoftBg: chainSpec.softBg,
        chainName: chainSpec.shortTitle,
        dimmed,
        opacity,
        isSelected,
        isSearchMatch: highlight.searchMatchedNodeIds.has(archNode.id),
        isLiveHit,
        liveValue,
        relationRole,
      },
    };
  });

  const edges: xyflow.Edge<CausalFlowEdgeData, 'causal'>[] = CAUSAL_ARCH_EDGES.map((archEdge) => {
    const chainSpec = getChainSpec(archEdge.chainId);
    const dimmed = highlight.dimmedEdgeIds.has(archEdge.id);
    const opacity = highlight.edgeOpacityById.get(archEdge.id) ?? 1;
    const animated = highlight.animatedEdgeIds.has(archEdge.id);
    const isSelected = focusedEdgeId === archEdge.id;
    const isCrossChain = archEdge.isCrossChain === true;
    const isLoopEdge = archEdge.isLoopEdge === true;
    const highlighted = highlight.highlightedEdgeIds.has(archEdge.id) && !dimmed;
    const isLiveHit = highlight.liveHitEdgeIds.has(archEdge.id);

    return {
      id: archEdge.id,
      source: archEdge.source,
      target: archEdge.target,
      sourceHandle: archEdge.sourceHandle,
      targetHandle: archEdge.targetHandle,
      type: 'causal',
      animated,
      selected: isSelected,
      selectable: true,
      markerEnd: {
        type: 'arrow' as xyflow.MarkerType,
        color: chainSpec.color,
        width: 17,
        height: 17,
        strokeWidth: 2,
      },
      data: {
        archEdge,
        strokeColor: chainSpec.color,
        dimmed,
        opacity,
        highlighted,
        isSelected,
        isLoopEdge,
        isCrossChain,
        isLiveHit,
      },
    };
  });

  return { nodes, edges, zoneNodes };
}

/** 节点真实视觉尺寸表（用于正交路径估算与单测碰撞核验，遵循 JM003 禁用 switch）。 */
export const CAUSAL_NODE_RENDER_BOX: Readonly<
  Record<CausalNodeKind, { readonly width: number; readonly height: number }>
> = {
  variable: { width: 256, height: 168 },
  function: { width: 224, height: 128 },
  event: { width: 172, height: 152 },
};

/** 因果边 SVG 路径与标签中心坐标计算入参。 */
export interface ComputeCausalEdgeGeometryInput {
  readonly archEdge: CausalArchEdge;     /** 底层连线定义 */
  readonly sourceX: number;              /** 起点 X */
  readonly sourceY: number;              /** 起点 Y */
  readonly targetX: number;              /** 终点 X */
  readonly targetY: number;              /** 终点 Y */
}

/**
 * 纯函数计算单条因果连线的绕卡走廊 SVG 路径与无遮挡标签坐标（Pillar 4 核心）。
 * @param input 连线元信息与起终点实时连接桩坐标。
 * @returns SVG 路径字符串与走廊留白中心点坐标。
 */
export function computeCausalEdgeGeometry(input: ComputeCausalEdgeGeometryInput): zonesData.CausalEdgeGeometry {
  const { archEdge, sourceX, sourceY, targetX, targetY } = input;
  const routePoints: { readonly x: number; readonly y: number }[] = [
    { x: sourceX, y: sourceY },
  ];
  if (archEdge.waypoints !== undefined && archEdge.waypoints.length > 0) {
    for (const wp of archEdge.waypoints) {
      routePoints.push(wp);
    }
  }
  if (
    (archEdge.waypoints === undefined || archEdge.waypoints.length === 0)
    && Math.abs(sourceX - targetX) > 2
    && Math.abs(sourceY - targetY) > 2
  ) {
    const midX = (sourceX + targetX) / 2;
    routePoints.push({ x: midX, y: sourceY }, { x: midX, y: targetY });
  }
  routePoints.push({ x: targetX, y: targetY });

  let cornerRadius = 14;
  if (archEdge.isLoopEdge === true) {
    cornerRadius = 18;
  }
  const path = zonesData.buildRoundedOrthogonalPath(routePoints, cornerRadius);
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;
  if (archEdge.labelPoint !== undefined) {
    labelX = archEdge.labelPoint.x;
    labelY = archEdge.labelPoint.y;
  }

  return { path, labelX, labelY };
}

/**
 * 根据静态节点定义推算单条连线的近似起终点连接桩坐标（供单测与静态几何防重叠校验）。
 * @param edge 架构连线定义。
 * @returns 源连接桩与目标连接桩坐标。
 */
export function getApproximateEdgeEndpoints(edge: CausalArchEdge): {
  readonly sourceX: number;
  readonly sourceY: number;
  readonly targetX: number;
  readonly targetY: number;
} {
  const srcNode = NODE_BY_ID_MAP.get(edge.source);
  const tgtNode = NODE_BY_ID_MAP.get(edge.target);
  if (srcNode === undefined || tgtNode === undefined) {
    return { sourceX: 0, sourceY: 0, targetX: 0, targetY: 0 };
  }

  const srcBox = CAUSAL_NODE_RENDER_BOX[srcNode.kind];
  const tgtBox = CAUSAL_NODE_RENDER_BOX[tgtNode.kind];

  let sourceX = srcNode.position.x + srcBox.width;
  let sourceY = srcNode.position.y + srcBox.height / 2;
  if (edge.sourceHandle === 'bottom-out') {
    sourceX = srcNode.position.x + srcBox.width * 0.54;
    sourceY = srcNode.position.y + srcBox.height;
  }
  if (edge.sourceHandle === 'left-out') {
    sourceX = srcNode.position.x;
    sourceY = srcNode.position.y + srcBox.height / 2;
  }

  let targetX = tgtNode.position.x;
  let targetY = tgtNode.position.y + tgtBox.height / 2;
  if (edge.targetHandle === 'top-in') {
    targetX = tgtNode.position.x + tgtBox.width / 2;
    targetY = tgtNode.position.y;
  }
  if (edge.targetHandle === 'bottom-in') {
    targetX = tgtNode.position.x + tgtBox.width * 0.46;
    targetY = tgtNode.position.y + tgtBox.height;
  }
  if (edge.targetHandle === 'right-in') {
    targetX = tgtNode.position.x + tgtBox.width;
    targetY = tgtNode.position.y + tgtBox.height / 2;
  }

  return { sourceX, sourceY, targetX, targetY };
}

/** 单个跨区或区内连线关联视图条目。 */
export interface ZoneConnectionItem {
  readonly edge: CausalArchEdge;          /** 关联因果连线定义 */
  readonly sourceNode: CausalArchNode;    /** 源节点定义 */
  readonly targetNode: CausalArchNode;    /** 目标节点定义 */
  readonly peerZone?: ArchZoneSpec;       /** 对端插件分区规格（跨区时非空） */
}

/** 分区全部入站、出站及内部连线分类汇总视图。 */
export interface ZoneConnectionsSummary {
  readonly incoming: readonly ZoneConnectionItem[];    /** 其他分区触发本区节点的入站连线 */
  readonly outgoing: readonly ZoneConnectionItem[];    /** 本区节点流向其他分区的出站连线 */
  readonly internal: readonly ZoneConnectionItem[];    /** 本区内部节点间连线 */
}

/**
 * 统计指定插件/核心分区的入站触发、出站流向与区内内部因果连线。
 * @param zoneId 分区 ID。
 * @returns 分类汇总后的连线列表。
 */
export function getZoneConnections(zoneId: ArchZoneId): ZoneConnectionsSummary {
  const incoming: ZoneConnectionItem[] = [];
  const outgoing: ZoneConnectionItem[] = [];
  const internal: ZoneConnectionItem[] = [];

  for (const edge of CAUSAL_ARCH_EDGES) {
    const srcNode = NODE_BY_ID_MAP.get(edge.source);
    const tgtNode = NODE_BY_ID_MAP.get(edge.target);
    if (srcNode === undefined || tgtNode === undefined) {
      continue;
    }

    if (srcNode.zoneId === zoneId && tgtNode.zoneId === zoneId) {
      internal.push({ edge, sourceNode: srcNode, targetNode: tgtNode });
      continue;
    }
    if (tgtNode.zoneId === zoneId && srcNode.zoneId !== zoneId) {
      incoming.push({
        edge,
        sourceNode: srcNode,
        targetNode: tgtNode,
        peerZone: getZoneSpec(srcNode.zoneId),
      });
      continue;
    }
    if (srcNode.zoneId === zoneId && tgtNode.zoneId !== zoneId) {
      outgoing.push({
        edge,
        sourceNode: srcNode,
        targetNode: tgtNode,
        peerZone: getZoneSpec(tgtNode.zoneId),
      });
    }
  }

  return { incoming, outgoing, internal };
}

/** 单节点在当前快照下聚合出的脱敏运行变量明细。 */
export interface ZoneNodeLiveSnapshotEntry {
  readonly nodeId: string;                              /** 节点 ID */
  readonly nodeTitle: string;                           /** 节点中文标题 */
  readonly hit: boolean;                                /** 本次运行是否命中 */
  readonly hitCount?: number;                           /** 触发次数 */
  readonly durationMs?: number;                         /** 耗时毫秒数 */
  readonly status?: string;                             /** 节点执行状态 */
  readonly fields: Readonly<Record<string, unknown>>;   /** 脱敏字段键值 */
}

/** 分区运行时变量全量汇总结构（静态状态说明 + 实时运行快照叠加）。 */
export interface ZoneRuntimeSummary {
  readonly zoneId: ArchZoneId;
  readonly staticStateKeys: readonly zonesData.PluginRuntimeVarSpec[];
  readonly activeSnapshotLabel?: string;
  readonly runtimeBase?: types.ArchRuntimeBase;
  readonly liveNodeEntries: readonly ZoneNodeLiveSnapshotEntry[];
  readonly jsonPayloadText: string;
}

/**
 * 聚合指定插件分区的静态状态键定义与当前运行回放快照中的真实脱敏变量值。
 * @param input 单对象入参（分区 ID 与可选快照）。
 * @returns 结构化运行时变量视图及可直接复制的格式化 JSON。
 */
export function getZoneRuntimeSummary(input: {
  readonly zoneId: ArchZoneId;
  readonly activeSnapshot?: types.ArchSnapshotRecord;
}): ZoneRuntimeSummary {
  const blueprint = zonesData.getZoneBlueprint(input.zoneId);
  const zoneNodes = getNodesByZoneId(input.zoneId);
  const liveNodeEntries: ZoneNodeLiveSnapshotEntry[] = [];

  if (input.activeSnapshot !== undefined) {
    let hitIdsList: readonly string[] = [];
    if (Array.isArray(input.activeSnapshot.hitNodeIds)) {
      hitIdsList = input.activeSnapshot.hitNodeIds;
    }
    const hitSet = new Set(hitIdsList);
    for (const node of zoneNodes) {
      let nodeVal: types.ArchNodeLiveValue | undefined;
      if (typeof input.activeSnapshot.nodeValues === 'object' && input.activeSnapshot.nodeValues !== null) {
        nodeVal = input.activeSnapshot.nodeValues[node.id];
      }
      const isHit = hitSet.has(node.id);
      if (!isHit && nodeVal === undefined) {
        continue;
      }
      liveNodeEntries.push({
        nodeId: node.id,
        nodeTitle: node.title,
        hit: isHit,
        hitCount: nodeVal?.hitCount,
        durationMs: nodeVal?.durationMs,
        status: nodeVal?.status,
        fields: nodeVal?.fields ?? {},
      });
    }
  }

  const exportObj = {
    zoneId: input.zoneId,
    pluginKey: blueprint.pluginKey,
    snapshotLabel: input.activeSnapshot?.label ?? '静态蓝图模式（尚未载入实时运行回放）',
    runtimeBase: input.activeSnapshot?.runtimeBase ?? null,
    liveNodes: liveNodeEntries,
    stateDefaults: blueprint.runtimeStateKeys.map((item) => ({
      key: item.key,
      type: item.type,
      source: item.source,
      defaultValue: item.defaultValue,
    })),
  };

  return {
    zoneId: input.zoneId,
    staticStateKeys: blueprint.runtimeStateKeys,
    activeSnapshotLabel: input.activeSnapshot?.label,
    runtimeBase: input.activeSnapshot?.runtimeBase,
    liveNodeEntries,
    jsonPayloadText: JSON.stringify(exportObj, null, 2),
  };
}

/**
 * 将 `ZoneConnectionsSummary` 投影为内部画布构建器所需的轻量化跨区边摘要数组。
 * @param items 跨区关联条目录列表。
 * @returns 轻量化跨区端口边摘要列表。
 */
function toInternalPortEdgeSummaries(
  items: readonly ZoneConnectionItem[],
): internalData.InternalPortEdgeSummary[] {
  return items.map((item) => {
    let peerZoneSummary: internalData.InternalZoneMetaInput | undefined;
    if (item.peerZone !== undefined) {
      peerZoneSummary = {
        id: item.peerZone.id,
        title: item.peerZone.title,
        dirPath: item.peerZone.dirPath,
        color: item.peerZone.color,
        softBg: item.peerZone.softBg,
      };
    }
    return {
      edgeId: item.edge.id,
      label: item.edge.label,
      condition: item.edge.condition,
      payloadDesc: item.edge.payloadDesc,
      sourceNodeId: item.sourceNode.id,
      sourceNodeTitle: item.sourceNode.title,
      sourceZoneId: item.sourceNode.zoneId,
      targetNodeId: item.targetNode.id,
      targetNodeTitle: item.targetNode.title,
      targetZoneId: item.targetNode.zoneId,
      peerZone: peerZoneSummary,
    };
  });
}

/**
 * 构建指定插件或公共核心分区的二级内部函数级画布（零双向循环依赖统一入口）。
 * @param zoneId 分区唯一标识（`feishu` 使用 5 子区全链路精调布局，其余 7 区使用多泳道布局）。
 * @returns 插件内部完整函数/表/类型/端口拓扑图。
 */
export function buildPluginInternalGraph(zoneId: ArchZoneId): internalData.PluginInternalGraph {
  const zoneSpec = getZoneSpec(zoneId);
  const connections = getZoneConnections(zoneId);
  return internalData.buildPluginInternalGraphFromContext({
    zoneSpec: {
      id: zoneSpec.id,
      title: zoneSpec.title,
      dirPath: zoneSpec.dirPath,
      color: zoneSpec.color,
      softBg: zoneSpec.softBg,
    },
    incoming: toInternalPortEdgeSummaries(connections.incoming),
    outgoing: toInternalPortEdgeSummaries(connections.outgoing),
  });
}

/**
 * 构建飞书通道插件完整 5 子区函数级内部画布（便捷直呼别名）。
 * @returns 飞书插件内部全量拓扑图。
 */
export function buildFeishuInternalGraph(): internalData.PluginInternalGraph {
  return buildPluginInternalGraph('feishu');
}
