/**
 * 积木 AI 会话地图（Session Map）强类型定义：
 * 描述图谱节点（含前后台类型与多 Bot 归属三列）、树形分支连线、坐标网格、视口镜头与筛选状态。
 */
import type * as types from '../../core/Types.ts';

/** 机器人工作区视图模式（对话流 / 会话地图）。 */
export type WorkspaceViewMode = 'chat' | 'map';

/** 会话地图后端边语义类型（显式分叉/派生血缘 / 主干时序演进）。 */
export type SessionMapEdgeKind = 'fork' | 'sequence';

/** 前端连线展示语义变体（主干演进 / 后台 work 派生 / 手动分叉）。 */
export type MapForkEdgeVariant = 'sequence' | 'work' | 'fork';

/** 会话地图状态筛选选项。 */
export type MapStateFilter = 'all' | 'running' | 'done' | 'stopped' | 'failed';

/** 单个 20 位并发会话在地图中的快照节点数据。 */
export interface SessionMapNode {
  readonly id: string;                        /** 20 位时间有序会话编号 */
  readonly botId: string;                     /** 归属机器人 ID */
  readonly botName: string;                   /** 归属机器人展示名称 */
  readonly originBotId: string;               /** 来源机器人 ID */
  readonly currentBotId: string;              /** 当前正在处理的机器人 ID */
  readonly handledBotIds: readonly string[];  /** 历史处理过的机器人 ID 列表 */
  readonly kind: string;                      /** 会话类型（front 前台主干 / work 后台分支） */
  readonly state: types.SessionState;         /** 当前会话运行状态 */
  readonly steps: number;                     /** 累计模型推理步数 */
  readonly model: string;                     /** 使用的模型标识 */
  readonly createdAt: number;                 /** 会话创建毫秒时间戳 */
  readonly updatedAt: number;                 /** 会话最近更新毫秒时间戳 */
  readonly elapsedMs: number;                 /** 执行耗时毫秒数 */
  readonly promptPreview: string;             /** 首条用户提问短预览（≤160 字符） */
  readonly replyPreview: string;              /** 最终回复短预览（≤200 字符） */
  readonly messageCount: number;              /** 会话消息总条数 */
  readonly toolCallCount: number;             /** 工具调用总次数 */
  readonly forkFromSessionId: string | null;  /** 分叉/派生来源会话编号（根节点为 null） */
  readonly concurrentGroup: string;           /** 并发波次分组标识 */
}

/** 会话地图中的单条连线描述。 */
export interface SessionMapEdge {
  readonly id: string;                  /** 边唯一标识符 */
  readonly source: string;              /** 起点会话编号 */
  readonly target: string;              /** 终点会话编号 */
  readonly kind: SessionMapEdgeKind;    /** 连线类别（fork 或 sequence） */
}

/** GET /api/sessions/map 接口返回的完整图谱快照。 */
export interface SessionMapSnapshot {
  readonly ok: boolean;                       /** 接口响应成功标记 */
  readonly botId: string;                     /** 筛选的机器人 ID（全部为 all） */
  readonly count: number;                     /** 节点总数 */
  readonly nodes: readonly SessionMapNode[];  /** 按时间排序的会话节点列表 */
  readonly edges: readonly SessionMapEdge[];  /** 图谱边集合 */
  readonly generatedAt: number;               /** 服务端快照生成毫秒时间戳 */
}

/** 二维世界坐标点。 */
export interface MapPosition {
  readonly x: number;    /** 画布世界横坐标（像素） */
  readonly y: number;    /** 画布世界纵坐标（像素） */
}

/** 二维轴对齐矩形边界框。 */
export interface MapBounds {
  readonly left: number;      /** 左边界横坐标 */
  readonly right: number;     /** 右边界横坐标 */
  readonly top: number;       /** 上边界纵坐标 */
  readonly bottom: number;    /** 下边界纵坐标 */
}

/** 画布视口镜头状态（平移偏移 + 缩放比例）。 */
export interface MapViewport {
  readonly x: number;        /** 视口 X 平移像素偏移 */
  readonly y: number;        /** 视口 Y 平移像素偏移 */
  readonly scale: number;    /** 当前缩放倍率（0.25 ~ 1.8） */
}

/** 排版完成后的单个可渲染地图卡片几何描述。 */
export interface MapLayoutNode {
  readonly node: SessionMapNode;          /** 原始会话节点数据 */
  readonly position: MapPosition;         /** 生效渲染世界坐标（含手动拖拽覆盖） */
  readonly naturalPosition: MapPosition;  /** 自动树形布局计算坐标 */
  readonly waveIndex: number;             /** 所属时间波次下标（0 起） */
  readonly laneIndex: number;             /** 树形深度缩进层级（0 为主干根） */
  readonly width: number;                 /** 卡片渲染宽度（像素） */
  readonly height: number;                /** 卡片渲染高度（像素） */
  readonly isManuallyMoved: boolean;      /** 是否存在用户手动拖拽覆盖坐标 */
}

/** 生成用于 SVG 渲染的贝塞尔连线路径数据结构。 */
export interface MapEdgeCurve {
  readonly edge: SessionMapEdge;                  /** 原始图谱边元数据 */
  readonly pathD: string;                         /** 三次贝塞尔 SVG path d 字符串 */
  readonly isFork: boolean;                       /** 是否为显式派生/分叉连线 */
  readonly edgeVariant: MapForkEdgeVariant;       /** 视觉语义变体（主干/后台派生/手动分叉） */
  readonly isHighlighted: boolean;                /** 是否处于当前选中节点血缘高亮链 */
}
