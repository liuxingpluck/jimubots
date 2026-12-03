/**
 * 积木 AI 前端多工作区（Workspaces）强类型契约定义：
 * 与后端 WorkspaceTypes 严格对齐，零宿主机绝对路径暴露。
 */
import type * as mapTypes from '../plugins/session-map/MapTypes.ts';
import type * as types from './Types.ts';

/** 前端顶部主导航页签枚举（机器人 / 工作区）。 */
export type WebNavId = 'bots' | 'workspace';

/** GET /api/workspaces 返回的工作区摘要条目。 */
export interface WorkspaceSummary {
  readonly id: string;              /** 工作区安全短标识 */
  readonly name: string;            /** 工作区中文显示名 */
  readonly rootRelPath: string;     /** 相对工作区总根的安全相对路径 */
  readonly description: string;     /** 工作区描述 */
  readonly defaultBotId: string;    /** 默认关联机器人 ID */
  readonly sessionCount: number;    /** 关联会话总数量 */
  readonly runningCount: number;    /** 当前运行中会话数量 */
  readonly lastActiveAt: number;    /** 最近活跃会话毫秒时间戳（无会话为 0） */
  readonly createdAt: number;       /** 创建毫秒时间戳 */
  readonly updatedAt: number;       /** 最近更新毫秒时间戳 */
}

/** 工作区内安全目录/文件条目（零宿主机绝对路径）。 */
export interface WorkspaceFileEntry {
  readonly name: string;            /** 文件或目录基名称 */
  readonly relPath: string;         /** 相对工作区根的正斜杠路径 */
  readonly kind: 'dir' | 'file';    /** 目录或文件类别 */
  readonly size: number;            /** 文件字节大小（目录为 0） */
  readonly updatedAt: number;       /** 最近修改毫秒时间戳 */
}

/** GET /api/workspaces/:workspaceId/files 返回结果。 */
export interface WorkspaceFilesResult {
  readonly ok: boolean;                               /** 请求成功标记 */
  readonly workspaceId: string;                       /** 目标工作区 ID */
  readonly path: string;                              /** 当前相对路径 */
  readonly entries: readonly WorkspaceFileEntry[];    /** 文件与目录条目列表 */
  readonly truncated: boolean;                        /** 是否达到条数上限 */
}

/** POST /api/workspaces 请求参数。 */
export interface CreateWorkspaceInput {
  readonly id: string;               /** 工作区安全短标识 */
  readonly name?: string;            /** 可选中文显示名 */
  readonly description?: string;     /** 可选工作区说明 */
  readonly defaultBotId?: string;    /** 可选默认机器人 ID */
}

/** POST /api/workspaces/:workspaceId/sessions 请求参数。 */
export interface StartWorkspaceSessionInput {
  readonly workspaceId: string;          /** 目标工作区 ID */
  readonly text: string;                 /** 指令正文 */
  readonly botId?: string;               /** 可选指定机器人 ID */
  readonly model?: string;               /** 可选指定模型标识 */
  readonly kind?: 'front' | 'work';      /** 会话类型（front 前台 / work 后台） */
  readonly forkFromSessionId?: string;   /** 可选分叉来源 20 位会话编号 */
}

/** POST /api/workspaces/:workspaceId/sessions 响应载荷。 */
export interface WorkspaceSessionStartResult {
  readonly ok: boolean;                  /** 受理成功标记 */
  readonly accepted: boolean;            /** 异步启动标记 */
  readonly workspaceId: string;          /** 所属工作区 ID */
  readonly sessionId: string;            /** 新创建 20 位会话编号 */
  readonly kind: string;                 /** 会话类型 */
  readonly botId: string;                /** 解析后的执行机器人 ID */
  readonly botName: string;              /** 执行机器人展示名称 */
  readonly model: string;                /** 生效模型标识 */
  readonly forkFromSessionId?: string;   /** 分叉来源会话编号 */
  readonly state: types.SessionState;    /** 会话运行状态 */
  readonly createdAt: number;            /** 创建毫秒时间戳 */
}

/** GET /api/workspaces/:workspaceId/sessions/map 返回快照。 */
export interface WorkspaceSessionMapSnapshot {
  readonly ok: boolean;                             /** 请求成功标记 */
  readonly workspaceId: string;                     /** 所属工作区 ID */
  readonly count: number;                           /** 节点总数 */
  readonly nodes: readonly mapTypes.SessionMapNode[]; /** 会话节点列表 */
  readonly edges: readonly mapTypes.SessionMapEdge[]; /** 分叉与主干边集合 */
  readonly generatedAt: number;                     /** 快照生成时间戳 */
}
