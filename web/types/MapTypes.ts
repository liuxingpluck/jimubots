/**
 * 积木 AI 会话地图（Session Map）强类型定义（归位 web/types/ 打破反向与循环依赖）：
 * 1. 描述图谱节点（含前后台类型与多 Bot 归属三列）、树形分支连线、坐标网格、视口镜头与筛选状态；
 * 2. 供 web/stores/MapStore.ts、web/stores/WorkspaceStore.ts、web/shared/session-map/* 及业务插件共用。
 */
import type * as types from './Types.ts';

/** 机器人工作区视图模式（对话流 / 会话地图）。 */
export type WorkspaceViewMode = 'chat' | 'map';

/** 会话地图后端边语义类型（显式分叉/派生血缘 / 主干时序演进）。 */
export type SessionMapEdgeKind = 'fork' | 'sequence';

/** 前端连线展示语义变体（主干演进 / 后台 work 派生 / 手动分叉 / 知识星图 / 跨区关联）。 */
export type MapForkEdgeVariant = 'sequence' | 'work' | 'fork' | 'knowledge' | 'crosslink';

/** 会话地图状态筛选选项。 */
export type MapStateFilter = 'all' | 'running' | 'done' | 'stopped' | 'failed';

/** 思考图 / 知识库节点语义类别（主题 / 强行约束 / 执行分支 / 知识沉淀 / 工具档案）。 */
export type ThinkingNodeType = 'topic' | 'constraint' | 'execution' | 'knowledge' | 'tool';

/** 思考图 / 知识库用法与约束登记状态。 */
export type ThinkingCheckStatus = 'used' | 'traversed' | 'followed' | 'waived' | 'pending';

/** 思考图卡片角色（普通会话 或 思考主题/约束/执行/知识/工具节点）。 */
export type MapCardGraphRole = 'session' | ThinkingNodeType;

/** 单条知识节点演进历史与会话副本快照记录。 */
export interface ThinkingNodeRevision {
  /** 版本递增序号。 */
  readonly version: number;
  /** 触发该版本变更的 20 位会话编号。 */
  readonly sessionId: string;
  /** 该版本标题快照。 */
  readonly title: string;
  /** 该版本正文摘要快照。 */
  readonly summary: string;
  /** 该版本附带的标签列表。 */
  readonly tags: readonly string[];
  /** 变更操作方标识。 */
  readonly actor: string;
  /** 变更落盘毫秒时间戳。 */
  readonly atMs: number;
}

/** 单条后端思考图 / 知识库节点记录。 */
export interface ThinkingNodeItem {
  /** 思考/知识节点唯一编号（tg_ 开头）。 */
  readonly id: string;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 父节点 ID（向后兼容树形层级，中心节点为空串）。 */
  readonly parentId: string;
  /** 节点类别（topic / constraint / execution / knowledge / tool）。 */
  readonly nodeType: ThinkingNodeType;
  /** 可选自定义知识分类名称（支持任意用户或 AI 自定义类别）。 */
  readonly category?: string;
  /** 可选知识来源网址或引用路径。 */
  readonly sourceUrl?: string;
  /** 节点标题。 */
  readonly title: string;
  /** 主题摘要、强制规则内容、知识详情或工具说明。 */
  readonly summary: string;
  /** 是否为强行检查约束节点。 */
  readonly mandatory: boolean;
  /** 同级展示排序权重。 */
  readonly sortOrder: number;
  /** 关联的 20 位会话编号列表。 */
  readonly sessionIds: readonly string[];
  /** Obsidian 语义标签列表。 */
  readonly tags: readonly string[];
  /** 双向关联的其他知识节点 ID 列表。 */
  readonly links: readonly string[];
  /** 绑定的工具目录名称（非工具节点为空串）。 */
  readonly toolName: string;
  /** 知识演进历史与会话副本列表。 */
  readonly revisions: readonly ThinkingNodeRevision[];
  /** 创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** 单条会话用法启发或强制约束遵守情况登记记录。 */
export interface ThinkingCheckItem {
  /** 检查记录唯一编号。 */
  readonly id: string;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 关联知识或约束节点 ID。 */
  readonly nodeId: string;
  /** 关联 20 位会话编号。 */
  readonly sessionId: string;
  /** 登记执行方（如 external/XiaoHe 或 human/manual）。 */
  readonly actor: string;
  /** 执行与使用状态（used / traversed / followed / waived / pending）。 */
  readonly status: ThinkingCheckStatus;
  /** 会话内使用顺序号（1, 2, 3...，未指定为 0）。 */
  readonly orderIndex: number;
  /** 使用类别说明标识。 */
  readonly usageKind: string;
  /** 使用方法、启发依据或未遵循/弃用原因说明。 */
  readonly note: string;
  /** 创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** 机器人思考图接口响应快照。 */
export interface ThinkingGraphSnapshot {
  /** 接口响应成功标记。 */
  readonly ok: boolean;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 思考节点有序列表。 */
  readonly nodes: readonly ThinkingNodeItem[];
  /** 强行约束检查登记记录列表。 */
  readonly checks: readonly ThinkingCheckItem[];
}

/** 知识库文档清单接口（GET ./api/kb/docs）响应快照。 */
export interface KbDocsListResponse {
  /** 接口响应成功标记。 */
  readonly ok: boolean;
  /** 匹配返回的知识文档总数量。 */
  readonly count: number;
  /** 知识库 Vault 相对存储目录路径。 */
  readonly vaultRelDir: string;
  /** 全量去重分类名称列表。 */
  readonly categories: readonly string[];
  /** 全量去重语义标签列表。 */
  readonly tags: readonly string[];
  /** 规整后的知识文档节点有序列表。 */
  readonly items: readonly ThinkingNodeItem[];
}

/** 单个 20 位并发会话或思考图节点在画布中的快照数据。 */
export interface SessionMapNode {
  /** 20 位时间有序会话编号。 */
  readonly id: string;
  /** 归属机器人 ID。 */
  readonly botId: string;
  /** 归属机器人展示名称。 */
  readonly botName: string;
  /** 最初发起会话的来源机器人 ID。 */
  readonly originBotId: string;
  /** 当前正在处理会话的机器人 ID。 */
  readonly currentBotId: string;
  /** 历史参与处理过的机器人 ID 列表。 */
  readonly handledBotIds: readonly string[];
  /** 会话类型（front 前台主干 / work 后台分支）。 */
  readonly kind: string;
  /** 当前会话运行状态。 */
  readonly state: types.SessionState;
  /** 累计模型推理步数。 */
  readonly steps: number;
  /** 当前或最近使用的模型标识。 */
  readonly model: string;
  /** 当前或最近使用的思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 会话最近更新毫秒时间戳。 */
  readonly updatedAt: number;
  /** 执行耗时毫秒数。 */
  readonly elapsedMs: number;
  /** 首条用户提问短预览（≤160 字符）。 */
  readonly promptPreview: string;
  /** 最终回复短预览（≤200 字符）。 */
  readonly replyPreview: string;
  /** 会话消息总条数。 */
  readonly messageCount: number;
  /** 工具调用总次数。 */
  readonly toolCallCount: number;
  /** 分叉或派生来源会话编号（根节点为 null）。 */
  readonly forkFromSessionId: string | null;
  /** 可选直接父会话编号（与 forkFromSessionId 同用于树形挂接）。 */
  readonly parentSessionId?: string | null;
  /** 会话简短展示标题（后端自动提炼或用户手动重命名）。 */
  readonly title?: string;
  /** 会话标题来源（auto 自动提炼 / manual 用户手动修改）。 */
  readonly titleSource?: 'auto' | 'manual';
  /** 地图节点备注说明（可选）。 */
  readonly note?: string;
  /** 是否已划掉作废（保留可见但显示删除线）。 */
  readonly struck?: boolean;
  /** 节点划掉作废原因说明（可选）。 */
  readonly struckReason?: string;
  /** AI 决策模型指定坐标（未手动拖拽时生效）。 */
  readonly aiPosition?: MapPosition;
  /** 会话是否已归档隐藏。 */
  readonly archived?: boolean;
  /** 会话归档毫秒时间戳。 */
  readonly archivedAt?: number;
  /** 并发波次分组标识。 */
  readonly concurrentGroup: string;
  /** 卡片角色（普通会话 session 或思考节点 topic/constraint/execution）。 */
  readonly graphRole?: MapCardGraphRole;
  /** 是否为强行检查约束规则节点。 */
  readonly mandatory?: boolean;
  /** 思考节点关联的会话数量或会话 ID 列表。 */
  readonly linkedSessionIds?: readonly string[];
  /** 约束节点合规登记统计（已遵循 / 已说明豁免 / 待登记）。 */
  readonly checkStats?: {
    /** 已遵循次数。 */
    readonly followed: number;
    /** 说明原因豁免次数。 */
    readonly waived: number;
    /** 待检查次数。 */
    readonly pending: number;
  };
}

/** 会话地图中的单条连线描述。 */
export interface SessionMapEdge {
  /** 边唯一标识符。 */
  readonly id: string;
  /** 起点会话编号。 */
  readonly source: string;
  /** 终点会话编号。 */
  readonly target: string;
  /** 连线类别（fork 分叉派生 或 sequence 时序演进）。 */
  readonly kind: SessionMapEdgeKind;
}

/** GET ./api/sessions/map 接口返回的完整图谱快照。 */
export interface SessionMapSnapshot {
  /** 接口响应成功标记。 */
  readonly ok: boolean;
  /** 筛选的机器人 ID（全部为 all）。 */
  readonly botId: string;
  /** 节点总数量。 */
  readonly count: number;
  /** 当前作用域下已归档隐藏会话总数量（可选）。 */
  readonly archivedCount?: number;
  /** 按时间排序的会话节点列表。 */
  readonly nodes: readonly SessionMapNode[];
  /** 图谱边集合。 */
  readonly edges: readonly SessionMapEdge[];
  /** 服务端快照生成毫秒时间戳。 */
  readonly generatedAt: number;
}

/** 二维世界坐标点。 */
export interface MapPosition {
  /** 画布世界横坐标（像素）。 */
  readonly x: number;
  /** 画布世界纵坐标（像素）。 */
  readonly y: number;
}

/** 按作用域（机器人 ID 或工作区 ID）分组的手动节点坐标嵌套字典。 */
export type ScopedManualPositionsMap = Readonly<
  Record<string, Readonly<Record<string, MapPosition>>>
>;

/** 二维轴对齐矩形边界框。 */
export interface MapBounds {
  /** 左边界横坐标。 */
  readonly left: number;
  /** 右边界横坐标。 */
  readonly right: number;
  /** 上边界纵坐标。 */
  readonly top: number;
  /** 下边界纵坐标。 */
  readonly bottom: number;
}

/** 画布视口镜头状态（平移偏移 + 缩放比例）。 */
export interface MapViewport {
  /** 视口 X 平移像素偏移。 */
  readonly x: number;
  /** 视口 Y 平移像素偏移。 */
  readonly y: number;
  /** 当前缩放倍率（0.25 ~ 1.8）。 */
  readonly scale: number;
}

/** 排版完成后的单个可渲染地图卡片几何描述。 */
export interface MapLayoutNode {
  /** 原始会话节点数据。 */
  readonly node: SessionMapNode;
  /** 生效渲染世界坐标（含手动拖拽覆盖）。 */
  readonly position: MapPosition;
  /** 卡片渲染宽度（像素）。 */
  readonly width: number;
  /** 卡片渲染高度（像素）。 */
  readonly height: number;
}

/** 生成用于 SVG 渲染的贝塞尔连线路径数据结构。 */
export interface MapEdgeCurve {
  /** 原始图谱边元数据。 */
  readonly edge: SessionMapEdge;
  /** 三次贝塞尔 SVG path d 字符串。 */
  readonly pathD: string;
  /** 是否为显式派生或分叉连线。 */
  readonly isFork: boolean;
  /** 视觉语义变体（主干演进 / 后台派生 / 手动分叉）。 */
  readonly edgeVariant: MapForkEdgeVariant;
  /** 是否处于当前选中节点血缘高亮链。 */
  readonly isHighlighted: boolean;
}
