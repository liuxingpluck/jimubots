/**
 * 积木AI工作台（清单版）前端强类型定义：
 * 与后端 REST API 响应结构完全对齐。
 */

/** 任务状态枚举。 */
export type ControlTaskStatus =
  | 'pending_decision'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'done'
  | 'cancelled';

/** 任务优先级枚举。 */
export type ControlTaskPriority = 'P0' | 'P1' | 'P2';

/** 任务执行主体枚举（human 个人清单 / bot AI 任务）。 */
export type ControlTaskExecutor = 'human' | 'bot';

/** 定时巡检模式枚举（none 不巡检 / watch 观察 / auto 自动巡检）。 */
export type ControlTaskPatrolMode = 'none' | 'watch' | 'auto';

/** 顶部执行主体筛选胶囊枚举。 */
export type ExecutorFilterMode = 'all' | ControlTaskExecutor;

/** 四象限归类枚举。 */
export type ControlTaskQuadrant = 'q1' | 'q2' | 'q3' | 'q4';

/** 时间线事件类型枚举。 */
export type ControlTaskEventKind =
  | 'created'
  | 'principle_update'
  | 'scope_change'
  | 'status'
  | 'heartbeat'
  | 'note'
  | 'redteam'
  | 'cancelled';

/** 任务种类。 */
export type ControlTaskKind = 'task' | 'habit' | 'countdown';

/** 主题模式。 */
export type WorkbenchThemeMode = 'dark' | 'light';

/** 左侧智能视图导航键。 */
export type SmartNavKey =
  | 'all'
  | 'pending_decision'
  | 'running'
  | 'ready'
  | 'blocked'
  | 'done';

/** 左侧选中的范围联合类型。 */
export type WorkbenchScope =
  | {
      readonly kind: 'smart';       /** 导航类型：智能视图 */
      readonly key: SmartNavKey;    /** 智能视图键名 */
    }
  | {
      readonly kind: 'quadrant';                 /** 导航类型：四象限 */
      readonly quadrant: ControlTaskQuadrant;    /** 四象限编码 */
    }
  | {
      readonly kind: 'list';        /** 导航类型：自定义清单 */
      readonly listName: string;    /** 清单名称 */
    };

/** 时间线单条事件记录。 */
export interface ControlTaskEvent {
  readonly at: number;                    /** 事件发生毫秒时间戳 */
  readonly by: string;                    /** 操作人或 AI 节点 */
  readonly kind: ControlTaskEventKind;    /** 事件类型 */
  readonly text: string;                  /** 事件正文说明 */
}

/** 自定义清单分组定义。 */
export interface TaskListDef {
  readonly id: string;            /** 清单唯一 ID */
  readonly name: string;          /** 清单显示名称 */
  readonly icon?: string;         /** 清单图标 */
  readonly color?: string;        /** 清单强调色 */
  readonly sortOrder?: number;    /** 排序权重 */
}

/** 工作台任务卡完整数据结构。 */
export interface ControlTask {
  readonly id: string;                                  /** 任务唯一 ID */
  readonly title: string;                               /** 任务标题 */
  readonly summary: string;                             /** 方案简报（支持 Markdown） */
  readonly status: ControlTaskStatus;                   /** 当前状态 */
  readonly priority: ControlTaskPriority;               /** 优先级（P0 / P1 / P2） */
  readonly executor: ControlTaskExecutor;               /** 执行主体类型（human / bot） */
  readonly patrol: ControlTaskPatrolMode;               /** 定时巡检模式（none / watch / auto） */
  readonly humanOnly: boolean;                          /** 仅人工确认（true 时禁止 AI 代点） */
  readonly owner: string;                               /** 认领人或 AI 节点 */
  readonly sessionId?: string | null;                   /** 当前关联执行会话 ID（可空） */
  readonly originSessionId?: string | null;             /** 来源或分叉源会话 ID（可空） */
  readonly workspace?: string;                          /** 关联工作区名称 */
  readonly lockTags: string[];                          /** 占坑防撞锁标签列表 */
  readonly list?: string;                               /** 所属清单名称 */
  readonly quadrant?: ControlTaskQuadrant | null;       /** 四象限归类 */
  readonly tags?: string[];                             /** 任务标签列表 */
  readonly doneCriteria: string;                        /** 验收标准 */
  readonly parentId?: string | null;                    /** 父任务 ID */
  readonly dueDate?: string | null;                     /** 到期日期 YYYY-MM-DD */
  readonly checkIns?: string[];                         /** 习惯打卡日期数组 */
  readonly events: ControlTaskEvent[];                  /** 时间线事件流 */
  readonly createdAt: number;                           /** 创建时间戳 */
  readonly updatedAt: number;                           /** 更新时间戳 */
  readonly lastHeartbeatAt: number | null;              /** 最近心跳时间戳 */
  readonly kind?: ControlTaskKind;                      /** 任务种类 */
  readonly icon?: string;                               /** 图标 */
  readonly trashedAt?: number | null;                   /** 软删除时间戳 */
  readonly sortOrder?: number;                          /** 排序权重 */
}

/** 占坑锁持有者信息。 */
export interface ActiveLockHolder {
  readonly taskId: string;    /** 占锁任务 ID */
  readonly title: string;     /** 占锁任务标题 */
  readonly owner: string;     /** 占锁负责人 */
}

/** 409 占坑冲突明细项。 */
export interface LockConflictDetail {
  readonly lockTag: string;    /** 冲突占坑标签 */
  readonly taskId: string;     /** 持有者任务 ID */
  readonly title: string;      /** 持有者任务标题 */
  readonly owner: string;      /** 持有者负责人 */
}

/** GET /api/workbench/tasks 响应快照。 */
export interface TaskBoardSnapshot {
  readonly ok: true;                                                /** 请求成功标记 */
  readonly revision: number;                                        /** 账本修订号 */
  readonly tasks: ControlTask[];                                    /** 任务数组 */
  readonly lists: TaskListDef[];                                    /** 清单列表 */
  readonly counts: Record<ControlTaskStatus, number>;               /** 全局状态计数 */
  readonly executorCounts?: Record<ControlTaskExecutor, number>;    /** 按执行主体统计的活跃任务数 */
  readonly humanOnlyCount?: number;                                 /** 仅人工确认任务数 */
  readonly listCounts: Record<string, number>;                      /** 清单计数 */
  readonly quadrantCounts: Record<ControlTaskQuadrant, number>;     /** 四象限计数 */
  readonly activeLocks: Record<string, ActiveLockHolder>;           /** 当前活跃占坑锁 */
  readonly dispatchableIds: string[];                               /** 可派发 ready 任务 ID */
  readonly pendingWaitMsById: Record<string, number>;               /** 待拍板任务等待时长 */
}

/** 创建任务请求体。 */
export interface CreateTaskPayload {
  readonly title: string;                        /** 任务标题 */
  readonly summary?: string;                     /** 方案简报 */
  readonly status?: ControlTaskStatus;           /** 初始状态 */
  readonly priority?: ControlTaskPriority;       /** 优先级 */
  readonly executor?: ControlTaskExecutor;       /** 执行主体（human / bot） */
  readonly patrol?: ControlTaskPatrolMode;       /** 巡检模式（none / watch / auto） */
  readonly humanOnly?: boolean;                  /** 仅人工确认锁开关 */
  readonly owner?: string;                       /** 负责人 */
  readonly sessionId?: string | null;            /** 关联执行会话 ID */
  readonly originSessionId?: string | null;      /** 来源会话 ID */
  readonly lockTags?: string[];                  /** 占坑锁标签 */
  readonly list?: string;                        /** 所属清单 */
  readonly quadrant?: ControlTaskQuadrant;       /** 四象限 */
  readonly tags?: string[];                      /** 任务标签 */
  readonly doneCriteria?: string;                /** 验收标准 */
  readonly dueDate?: string | null;              /** 到期日期 */
  readonly kind?: ControlTaskKind;               /** 任务类型 */
  readonly by?: string;                          /** 创建人 */
}

/** 局部更新任务请求体。 */
export interface PatchTaskPayload {
  readonly title?: string;                           /** 更新标题 */
  readonly summary?: string;                         /** 更新方案简报 */
  readonly status?: ControlTaskStatus;               /** 更新状态 */
  readonly priority?: ControlTaskPriority;           /** 更新优先级 */
  readonly executor?: ControlTaskExecutor;           /** 更新执行主体 */
  readonly patrol?: ControlTaskPatrolMode;           /** 更新巡检模式 */
  readonly humanOnly?: boolean;                      /** 更新仅人工确认锁 */
  readonly owner?: string;                           /** 更新负责人 */
  readonly sessionId?: string | null;                /** 更新关联执行会话 ID */
  readonly originSessionId?: string | null;          /** 更新来源会话 ID */
  readonly lockTags?: string[];                      /** 更新占坑锁 */
  readonly list?: string;                            /** 更新清单 */
  readonly quadrant?: ControlTaskQuadrant | null;    /** 更新四象限 */
  readonly tags?: string[];                          /** 更新标签 */
  readonly doneCriteria?: string;                    /** 更新验收标准 */
  readonly dueDate?: string | null;                  /** 更新到期日 */
  readonly kind?: ControlTaskKind;                   /** 更新类型 */
  readonly by?: string;                              /** 操作人 */
  readonly reason?: string;                          /** 变更原因 */
}

/** 追加时间线事件请求体。 */
export interface AppendEventPayload {
  readonly kind: ControlTaskEventKind;    /** 事件类型 */
  readonly text: string;                  /** 事件正文 */
  readonly by?: string;                   /** 操作人 */
  readonly status?: ControlTaskStatus;    /** 可选顺带切状态 */
}

/** 查询任务板的可选服务端筛选参数。 */
export interface TaskBoardQueryFilter {
  readonly status?: string;                   /** 状态筛选 */
  readonly executor?: ControlTaskExecutor;    /** 执行主体筛选 */
  readonly patrol?: ControlTaskPatrolMode;    /** 巡检模式筛选 */
  readonly humanOnly?: boolean;               /** 仅人工确认筛选 */
  readonly sessionId?: string;                /** 会话 ID 筛选 */
  readonly list?: string;                     /** 清单名称筛选 */
  readonly quadrant?: string;                 /** 四象限筛选 */
  readonly priority?: string;                 /** 优先级筛选 */
  readonly tag?: string;                      /** 标签筛选 */
  readonly q?: string;                        /** 关键字搜索 */
}

/** 服务端统一错误响应体。 */
export interface ApiErrorBody {
  readonly error?: string;                        /** 错误消息文本 */
  readonly code?: string;                         /** 服务端错误编码 */
  readonly conflicts?: LockConflictDetail[];      /** 409 占坑锁冲突明细 */
}

/** 创建、更新或打卡接口的任务写回响应体。 */
export interface TaskMutationResponse {
  readonly ok: true;               /** 请求成功标记 */
  readonly revision: number;       /** 落盘后最新账本修订号 */
  readonly task: ControlTask;      /** 落盘后的任务卡对象 */
}

/** 追加时间线事件接口响应体。 */
export interface TaskEventResponse {
  readonly ok: true;                    /** 请求成功标记 */
  readonly revision: number;            /** 落盘后最新账本修订号 */
  readonly task: ControlTask;           /** 更新后的任务卡对象 */
  readonly event: ControlTaskEvent;     /** 新增的时间线事件记录 */
}

/** 永久删除任务卡接口响应体。 */
export interface TaskDeleteResponse {
  readonly ok: true;            /** 请求成功标记 */
  readonly revision: number;    /** 落盘后最新账本修订号 */
  readonly deleted: string;     /** 被删除的任务 ID */
}

/** 新建自定义清单接口请求参数。 */
export interface CreateTaskListPayload {
  readonly name: string;     /** 清单名称 */
  readonly icon?: string;    /** 清单图标 Emoji */
}

/** 新建自定义清单接口响应体。 */
export interface CreateTaskListResponse {
  readonly ok: true;               /** 请求成功标记 */
  readonly revision: number;       /** 落盘后最新账本修订号 */
  readonly list: TaskListDef;      /** 新建或已匹配的清单定义 */
  readonly lists: TaskListDef[];   /** 最新完整清单定义列表 */
}

/** 导入 JSON 快照副本接口响应体。 */
export interface ImportTasksResponse {
  readonly ok: true;                  /** 请求成功标记 */
  readonly revision: number;          /** 落盘后最新账本修订号 */
  readonly importedCount: number;     /** 本次导入的任务条数 */
  readonly totalCount: number;        /** 导入后工作台任务总数 */
}

/** 主库任务双向同步接口响应体。 */
export interface SyncMainTasksResponse {
  readonly ok: true;                /** 请求成功标记 */
  readonly online: boolean;         /** 主服务 tasks API 当前是否在线 */
  readonly synced: boolean;         /** 是否完成了数据同步 */
  readonly mainApiUrl: string;      /** 目标主服务地址 */
  readonly pulledCount: number;     /** 从主库拉取的任务数 */
  readonly pushedCount: number;     /** 推送到主库的任务数 */
  readonly skippedCount: number;    /** 时间戳一致跳过的任务数 */
  readonly totalCount: number;      /** 当前本地任务总数 */
  readonly revision: number;        /** 最新账本修订号 */
  readonly message: string;         /** 人类可读状态说明 */
}
