/**
 * 积木 AI 多工作区（Workspaces）插件强类型契约定义：
 * 与 Bots 平行正交于 Sessions 之上，严格禁止任何字段存储或对外暴露宿主机绝对路径。
 */
import type { EntryTraceSnapshot, SessionState, ThinkingEffort } from './SessionTypes.ts';

/** 持久化工作区记录（workspaces 表映射，仅存相对 <dataDir>/workspaces/ 的安全相对路径）。 */
export interface WorkspaceRecord {
  readonly id: string;              /** 工作区安全短标识（^[A-Za-z0-9_-]{1,48}$） */
  readonly name: string;            /** 工作区中文显示名称 */
  readonly rootRelPath: string;     /** 相对 <dataDir>/workspaces/ 的安全相对路径 */
  readonly description: string;     /** 工作区说明文本 */
  readonly defaultBotId: string;    /** 默认关联机器人 ID（可为空串） */
  readonly createdAt: number;       /** 创建毫秒时间戳 */
  readonly updatedAt: number;       /** 最近更新毫秒时间戳 */
}

/** 含关联会话活跃度聚合统计的工作区摘要。 */
export interface WorkspaceSummary extends WorkspaceRecord {
  readonly sessionCount: number;    /** 关联会话总数量 */
  readonly runningCount: number;    /** 当前运行中会话数量 */
  readonly lastActiveAt: number;    /** 最近活跃会话毫秒时间戳（无会话为 0） */
}

/** 工作区内安全目录/文件列表条目（零宿主机绝对路径）。 */
export interface WorkspaceFileEntry {
  readonly name: string;             /** 目录或文件基名称 */
  readonly relPath: string;          /** 相对工作区根目录的正斜杠路径 */
  readonly kind: 'dir' | 'file';     /** 条目类型（目录或普通文件） */
  readonly size: number;             /** 字节大小（目录固定为 0） */
  readonly updatedAt: number;        /** 最近修改毫秒时间戳 */
}

/** 列出工作区相对文件/目录清单的返回结构。 */
export interface WorkspaceFilesResult {
  readonly workspaceId: string;                        /** 目标工作区 ID */
  readonly path: string;                               /** 归一化相对子路径（根目录为 .） */
  readonly entries: readonly WorkspaceFileEntry[];     /** 过滤敏感条目后的安全条目列表 */
  readonly truncated: boolean;                         /** 是否达到条目数上限而被截断 */
}

/** 创建新工作区单对象入参。 */
export interface CreateWorkspaceInput {
  readonly id: string;               /** 工作区安全短标识（防穿越校验） */
  readonly name?: string;            /** 可选中文显示名称（缺省回退 id） */
  readonly description?: string;     /** 可选工作区说明 */
  readonly defaultBotId?: string;    /** 可选默认机器人 ID */
}

/** 查询工作区文件列表单对象入参。 */
export interface WorkspaceFilesQuery {
  readonly workspaceId: string;    /** 目标工作区 ID */
  readonly subPath?: string;       /** 可选工作区内相对子路径（默认根目录 .） */
}

/** 在工作区内新建根会话或分叉子会话单对象入参。 */
export interface WorkspaceSessionInput {
  readonly workspaceId: string;                /** 目标工作区 ID */
  readonly text: string;                       /** 首条指令正文（必填非空） */
  readonly botId?: string;                     /** 可选指定机器人 ID 或名称 */
  readonly model?: string;                     /** 可选指定模型标识 */
  readonly kind?: string;                      /** 可选会话类型（front / work） */
  readonly forkFromSessionId?: string;         /** 可选分叉来源 20 位会话编号（须同工作区） */
  readonly sender?: string;                    /** 可选发起者标识 */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选模型思考强度档位 */
  readonly entryTrace?: EntryTraceSnapshot;    /** 可选入站入口与调用链追踪快照 */
}

/** 工作区内新建或分叉会话成功回执摘要。 */
export interface WorkspaceSessionStartResult {
  readonly workspaceId: string;                /** 所属工作区 ID */
  readonly sessionId: string;                  /** 新创建的 20 位会话编号 */
  readonly kind: string;                       /** 会话类型（front / work） */
  readonly botId: string;                      /** 解析后的执行机器人 ID */
  readonly botName: string;                    /** 执行机器人展示名称 */
  readonly model: string;                      /** 生效模型标识 */
  readonly thinkingEffort: ThinkingEffort;     /** 生效的模型思考强度档位 */
  readonly forkFromSessionId?: string;         /** 分叉来源 20 位会话编号（根会话省略） */
  readonly state: SessionState;                /** 当前运行状态 */
  readonly createdAt: number;                  /** 创建毫秒时间戳 */
}

/** 查询工作区树形会话地图单对象入参。 */
export interface WorkspaceSessionMapQuery {
  readonly workspaceId: string;          /** 目标工作区 ID */
  readonly limit?: number;               /** 可选返回节点数上限（默认 200） */
  readonly includeArchived?: boolean;    /** 可选是否包含已归档隐藏会话（默认 false） */
}

/** 工作区树形会话地图快照返回结构。 */
export interface WorkspaceSessionMapResult {
  readonly ok: boolean;                                  /** 接口成功标记 */
  readonly workspaceId: string;                          /** 所属工作区 ID */
  readonly count: number;                                /** 节点总数 */
  readonly archivedCount: number;                        /** 该工作区内已归档隐藏会话总数 */
  readonly nodes: readonly Record<string, unknown>[];    /** 会话节点列表（含多 Bot 归属与分叉血缘） */
  readonly edges: readonly Record<string, unknown>[];    /** 图谱边集合（fork / sequence） */
  readonly generatedAt: number;                          /** 快照生成毫秒时间戳 */
}

/** Workspaces 服务对外暴露的白名单接口（与 manifest.exports 严格一致）。 */
export interface WorkspacesApi {
  listWorkspaces(): Promise<WorkspaceSummary[]>;                                                    /** 列出工作区及统计 */
  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceSummary>;                          /** 安全创建工作区 */
  listWorkspaceFiles(input: WorkspaceFilesQuery): Promise<WorkspaceFilesResult>;                    /** 列出相对安全文件 */
  startOrForkSession(input: WorkspaceSessionInput): Promise<WorkspaceSessionStartResult>;           /** 发起或分叉会话 */
  buildWorkspaceSessionMap(input: WorkspaceSessionMapQuery): Promise<WorkspaceSessionMapResult>;    /** 组装工作区地图 */
}
