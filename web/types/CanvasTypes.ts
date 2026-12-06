/**
 * 积木 AI 聊天内嵌交互画布纯类型契约（归属 web/types/，零上游依赖）：
 * 1. 定义思维导图（mindmap）与流程图（flowchart）协议规范类型，与后端 HarnessPrompt.js 100% 对齐；
 * 2. 定义排版引擎输出节点、连线、包围盒与视口状态类型；
 * 3. 引用方：web/shared/ChatCanvasParser.ts、ChatCanvasFlowLayout.ts、ChatCanvasLayout.ts、
 *           ChatCanvasSvg.tsx、ChatCanvasCard.tsx。
 */

/** 聊天画布支持的图形类型枚举。 */
export type ChatCanvasKind = 'mindmap' | 'flowchart';

/** 流程图单个节点的语义类别（区分起止胶囊、条件判断切角菱形与常规步骤卡片）。 */
export type FlowNodeKind = 'start' | 'decision' | 'step' | 'end';

/** 规范化后的思维导图节点树结构。 */
export interface MindmapNodeSpec {
  /** 自动生成的唯一节点标识。 */
  readonly id: string;
  /** 节点展示文案（已去首尾空白）。 */
  readonly label: string;
  /** 当前节点所属层级深度（根节点为 0）。 */
  readonly depth: number;
  /** 归属一级分支索引（用于同分支视觉区分，根节点为 -1）。 */
  readonly branchIndex: number;
  /** 子节点数组（叶子节点为空数组）。 */
  readonly children: readonly MindmapNodeSpec[];
}

/** 规范化后的流程图单个节点结构。 */
export interface FlowchartNodeSpec {
  /** 节点唯一标识（对应连线 from / to 引用）。 */
  readonly id: string;
  /** 节点展示文案。 */
  readonly label: string;
  /** 节点视觉语义类别（start / decision / step / end）。 */
  readonly kind: FlowNodeKind;
}

/** 规范化后的流程图单条有向连线结构。 */
export interface FlowchartEdgeSpec {
  /** 起点节点 ID。 */
  readonly from: string;
  /** 终点节点 ID。 */
  readonly to: string;
  /** 可选连线条件或流转标签（如“是”“否”）。 */
  readonly label: string;
}

/** 思维导图协议规范对象。 */
export interface MindmapCanvasSpec {
  /** 画布图形类型固定为 mindmap。 */
  readonly type: 'mindmap';
  /** 画布顶栏展示标题。 */
  readonly title: string;
  /** 思维导图中心根节点树。 */
  readonly root: MindmapNodeSpec;
}

/** 流程图协议规范对象。 */
export interface FlowchartCanvasSpec {
  /** 画布图形类型固定为 flowchart。 */
  readonly type: 'flowchart';
  /** 画布顶栏展示标题。 */
  readonly title: string;
  /** 流程图全部节点定义列表。 */
  readonly nodes: readonly FlowchartNodeSpec[];
  /** 流程图全部有向连线定义列表。 */
  readonly edges: readonly FlowchartEdgeSpec[];
}

/** 聊天内嵌画布联合数据规范。 */
export type ChatCanvasSpec = MindmapCanvasSpec | FlowchartCanvasSpec;

/** 聊天画布 JSON 解析校验成功结果。 */
export interface ChatCanvasParseSuccess {
  /** 解析校验通过标记。 */
  readonly ok: true;
  /** 规范化后的画布协议对象。 */
  readonly spec: ChatCanvasSpec;
}

/** 聊天画布 JSON 解析校验失败结果。 */
export interface ChatCanvasParseFailure {
  /** 解析校验失败标记。 */
  readonly ok: false;
  /** 面向用户的温和中文失败说明。 */
  readonly reason: string;
}

/** 聊天画布协议解析联合返回结果。 */
export type ChatCanvasParseResult = ChatCanvasParseSuccess | ChatCanvasParseFailure;

/** 单个画布节点的文本折行与包围盒度量配置。 */
export interface NodeTextMeasureConfig {
  /** 文字字号（像素）。 */
  readonly fontSize: number;
  /** 单行行高（像素）。 */
  readonly lineHeight: number;
  /** 每行最大视觉字符单位数（按全角 1.0 计算）。 */
  readonly maxUnitsPerLine: number;
  /** 允许折行的最大行数。 */
  readonly maxLines: number;
  /** 左右单侧水平内边距。 */
  readonly padX: number;
  /** 上下单侧垂直内边距。 */
  readonly padY: number;
  /** 节点最小宽度。 */
  readonly minWidth: number;
  /** 节点最大宽度。 */
  readonly maxWidth: number;
}

/** 排版完成后的单个 SVG 画布节点几何与展示信息。 */
export interface CanvasLayoutNode {
  /** 节点唯一标识。 */
  readonly id: string;
  /** 节点完整原始文案（供悬停 tooltip 与无障碍读取）。 */
  readonly label: string;
  /** 按宽估算折行后的多行文本数组。 */
  readonly lines: readonly string[];
  /** 节点包围盒左上角世界横坐标。 */
  readonly x: number;
  /** 节点包围盒左上角世界纵坐标。 */
  readonly y: number;
  /** 节点包围盒像素宽度。 */
  readonly width: number;
  /** 节点包围盒像素高度。 */
  readonly height: number;
  /** 节点文字字号（像素）。 */
  readonly fontSize: number;
  /** 节点单行行高（像素）。 */
  readonly lineHeight: number;
  /** 节点视觉变体标识（区分导图层级或流程图节点种类）。 */
  readonly variant: 'root' | 'branch' | 'sub' | 'leaf' | FlowNodeKind;
  /** 节点所属深度（导图为树深，流程图为拓扑层号）。 */
  readonly depth: number;
  /** 思维导图一级分支序号（0 起循环配色，非分支为 -1）。 */
  readonly branchIndex: number;
}

/** 排版完成后的单条 SVG 连线路径与可选中点标签坐标。 */
export interface CanvasLayoutEdge {
  /** 连线唯一渲染键。 */
  readonly id: string;
  /** SVG path 的 d 路径描述字符串。 */
  readonly pathD: string;
  /** 起点锚点世界横坐标。 */
  readonly startX: number;
  /** 起点锚点世界纵坐标。 */
  readonly startY: number;
  /** 终点锚点世界横坐标。 */
  readonly endX: number;
  /** 终点锚点世界纵坐标。 */
  readonly endY: number;
  /** 是否在终点绘制有向箭头标记（流程图为 true，导图为 false）。 */
  readonly hasArrow: boolean;
  /** 是否属于向上折返的回边连线（采用虚线与强调色区分）。 */
  readonly isBackEdge: boolean;
  /** 连线所属层级深度（用于导图连线粗细与配色区分）。 */
  readonly depth: number;
  /** 连线中点标签文案（无标签为空串）。 */
  readonly label: string;
  /** 标签徽章中心世界横坐标。 */
  readonly labelX: number;
  /** 标签徽章中心世界纵坐标。 */
  readonly labelY: number;
  /** 标签徽章估算像素宽度。 */
  readonly labelWidth: number;
}

/** 图形整体排版包围盒尺寸（世界坐标系）。 */
export interface CanvasBounds {
  /** 整体包围盒像素宽度。 */
  readonly width: number;
  /** 整体包围盒像素高度。 */
  readonly height: number;
}

/** 纯函数排版引擎输出的完整可渲染画布模型。 */
export interface ChatCanvasLayoutResult {
  /** 画布图形类型（mindmap / flowchart）。 */
  readonly kind: ChatCanvasKind;
  /** 画布展示标题。 */
  readonly title: string;
  /** 全部已定坐标的节点列表。 */
  readonly nodes: readonly CanvasLayoutNode[];
  /** 全部已定路径的连线列表。 */
  readonly edges: readonly CanvasLayoutEdge[];
  /** 包含所有节点、曲线与标签的完整包围盒尺寸。 */
  readonly bounds: CanvasBounds;
  /** 节点总数统计。 */
  readonly nodeCount: number;
  /** 连线总数统计。 */
  readonly edgeCount: number;
}

/** 交互画布视口镜头平移与缩放状态。 */
export interface CanvasViewportState {
  /** 视口内容水平偏移像素。 */
  readonly x: number;
  /** 视口内容垂直偏移像素。 */
  readonly y: number;
  /** 当前缩放倍率。 */
  readonly scale: number;
}
