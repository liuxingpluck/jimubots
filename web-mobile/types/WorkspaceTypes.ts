/**
 * 积木 AI 独立手机端工作区（Workspaces）与会话树节点强类型契约定义：
 * 1. 对齐 /api/workspaces* 与 /api/sessions/map 全部返回载荷，零宿主机绝对路径暴露；
 * 2. 调用方：web-mobile/core/WorkspaceApi.ts、web-mobile/stores/WorkspaceStore.ts、
 *           web-mobile/views/workspaces/*、web-mobile/utils/BotAttributionUtils.ts。
 */
import type * as types from './Types.ts';

/** 会话地图后端边语义类型（显式分叉/派生血缘 / 主干时序演进）。 */
export type SessionMapEdgeKind = 'fork' | 'sequence';

/** 单个 20 位并发会话在工作区树形目录中的快照节点数据。 */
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
  /** 会话是否已归档隐藏。 */
  readonly archived?: boolean;
  /** 会话归档毫秒时间戳。 */
  readonly archivedAt?: number;
  /** 并发波次分组标识。 */
  readonly concurrentGroup: string;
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

/** GET /api/workspaces 返回的工作区摘要条目。 */
export interface WorkspaceSummary {
  /** 工作区安全短标识。 */
  readonly id: string;
  /** 工作区中文显示名。 */
  readonly name: string;
  /** 相对工作区总根的安全相对路径。 */
  readonly rootRelPath: string;
  /** 工作区用途中文描述。 */
  readonly description: string;
  /** 默认关联机器人 ID。 */
  readonly defaultBotId: string;
  /** 关联会话总数量。 */
  readonly sessionCount: number;
  /** 当前运行中会话数量。 */
  readonly runningCount: number;
  /** 最近活跃会话毫秒时间戳（无会话为 0）。 */
  readonly lastActiveAt: number;
  /** 工作区创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 工作区最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** 工作区内安全目录或文件条目（零宿主机绝对路径）。 */
export interface WorkspaceFileEntry {
  /** 文件或目录基名称。 */
  readonly name: string;
  /** 相对工作区根的正斜杠路径。 */
  readonly relPath: string;
  /** 目录或文件类别。 */
  readonly kind: 'dir' | 'file';
  /** 文件字节大小（目录为 0）。 */
  readonly size: number;
  /** 最近修改毫秒时间戳。 */
  readonly updatedAt: number;
}

/** GET /api/workspaces/:workspaceId/files 返回结果。 */
export interface WorkspaceFilesResult {
  /** 请求成功标记。 */
  readonly ok: boolean;
  /** 目标工作区 ID。 */
  readonly workspaceId: string;
  /** 当前所在相对路径。 */
  readonly path: string;
  /** 文件与目录条目列表。 */
  readonly entries: readonly WorkspaceFileEntry[];
  /** 是否达到单次展示条数上限。 */
  readonly truncated: boolean;
}

/** POST /api/workspaces 新建工作区请求参数。 */
export interface CreateWorkspaceInput {
  /** 工作区安全短标识（1~48 位字母、数字、下划线或短横线）。 */
  readonly id: string;
  /** 可选中文显示名。 */
  readonly name?: string;
  /** 可选工作区说明。 */
  readonly description?: string;
  /** 可选默认关联机器人 ID。 */
  readonly defaultBotId?: string;
}

/** POST /api/workspaces/:workspaceId/sessions 发起或分叉会话请求参数。 */
export interface StartWorkspaceSessionInput {
  /** 目标工作区 ID。 */
  readonly workspaceId: string;
  /** 首条指令正文。 */
  readonly text: string;
  /** 可选指定机器人 ID。 */
  readonly botId?: string;
  /** 可选指定模型标识（provider/model）。 */
  readonly model?: string;
  /** 会话类型（front 前台主干 / work 后台分支）。 */
  readonly kind?: 'front' | 'work';
  /** 可选分叉来源 20 位会话编号。 */
  readonly forkFromSessionId?: string;
}

/** POST /api/workspaces/:workspaceId/sessions 响应载荷。 */
export interface WorkspaceSessionStartResult {
  /** 受理成功标记。 */
  readonly ok: boolean;
  /** 异步启动标记。 */
  readonly accepted: boolean;
  /** 所属工作区 ID。 */
  readonly workspaceId: string;
  /** 新创建 20 位会话编号。 */
  readonly sessionId: string;
  /** 会话类型标识（front / work）。 */
  readonly kind: string;
  /** 解析后的执行机器人 ID。 */
  readonly botId: string;
  /** 执行机器人展示名称。 */
  readonly botName: string;
  /** 生效模型标识。 */
  readonly model: string;
  /** 分叉来源会话编号（根会话无此字段）。 */
  readonly forkFromSessionId?: string;
  /** 会话运行状态。 */
  readonly state: types.SessionState;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
}

/** GET /api/workspaces/:workspaceId/sessions/map 返回快照。 */
export interface WorkspaceSessionMapSnapshot {
  /** 请求成功标记。 */
  readonly ok: boolean;
  /** 所属工作区 ID。 */
  readonly workspaceId: string;
  /** 节点总数量。 */
  readonly count: number;
  /** 已归档隐藏会话总数量（可选）。 */
  readonly archivedCount?: number;
  /** 会话节点列表。 */
  readonly nodes: readonly SessionMapNode[];
  /** 分叉与主干边集合。 */
  readonly edges: readonly SessionMapEdge[];
  /** 快照生成毫秒时间戳。 */
  readonly generatedAt: number;
}
