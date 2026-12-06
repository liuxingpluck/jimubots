/**
 * 积木 AI 前端多工作区（Workspaces）强类型契约定义（归位 web/types/，彻底消除反向与循环依赖）：
 * 1. 与后端 WorkspaceTypes 严格对齐，零宿主机绝对路径暴露；
 * 2. 供 web/core/WorkspaceApi.ts、web/stores/WorkspaceStore.ts 及 web/plugins/workspaces/* 共用。
 */
import type * as mapTypes from './MapTypes.ts';
import type * as types from './Types.ts';

/** GET ./api/workspaces 返回的工作区摘要条目。 */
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

/** GET ./api/workspaces/:workspaceId/files 返回结果。 */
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

/** POST ./api/workspaces 新建工作区请求参数。 */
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

/** POST ./api/workspaces/:workspaceId/sessions 发起或分叉会话请求参数。 */
export interface StartWorkspaceSessionInput {
  /** 目标工作区 ID。 */
  readonly workspaceId: string;
  /** 首条指令正文。 */
  readonly text: string;
  /** 可选指定机器人 ID。 */
  readonly botId?: string;
  /** 可选指定模型标识（provider/model）。 */
  readonly model?: string;
  /** 可选指定思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 会话类型（front 前台主干 / work 后台分支）。 */
  readonly kind?: 'front' | 'work';
  /** 可选分叉来源 20 位会话编号。 */
  readonly forkFromSessionId?: string;
}

/** POST ./api/workspaces/:workspaceId/sessions 响应载荷。 */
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
  /** 生效思考强度档位。 */
  readonly thinkingEffort?: types.ThinkingEffort;
  /** 分叉来源会话编号（根会话无此字段）。 */
  readonly forkFromSessionId?: string;
  /** 会话运行状态。 */
  readonly state: types.SessionState;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
}

/** GET ./api/workspaces/:workspaceId/sessions/map 返回快照。 */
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
  readonly nodes: readonly mapTypes.SessionMapNode[];
  /** 分叉与主干边集合。 */
  readonly edges: readonly mapTypes.SessionMapEdge[];
  /** 快照生成毫秒时间戳。 */
  readonly generatedAt: number;
}
