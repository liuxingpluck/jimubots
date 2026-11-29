/**
 * 积木AI工作台（清单版）核心类型契约：
 * 100% 兼容现役 control-plane-tasks.json 与 JimuBots v0.8 统一 tasks 表语义
 * （含 executor、patrol、humanOnly、sessionId、originSessionId），供后端存储、Fastify 路由与自动化测试共用。
 */

/** 任务状态枚举：待拍板 / 可直接干 / 执行中 / 已阻塞 / 已完成 / 已取消。 */
export const WORKBENCH_TASK_STATUSES = [
  'pending_decision',
  'ready',
  'running',
  'blocked',
  'done',
  'cancelled',
] as const;

/** 控制面任务状态联合类型。 */
export type ControlTaskStatus = (typeof WORKBENCH_TASK_STATUSES)[number];

/** 任务执行主体枚举：human 个人清单 / bot AI 任务。 */
export const WORKBENCH_TASK_EXECUTORS = ['human', 'bot'] as const;

/** 任务执行主体联合类型。 */
export type ControlTaskExecutor = (typeof WORKBENCH_TASK_EXECUTORS)[number];

/** 定时巡检模式枚举：none 不巡检 / watch 观察 / auto 自动巡检。 */
export const WORKBENCH_TASK_PATROL_MODES = ['none', 'watch', 'auto'] as const;

/** 定时巡检模式联合类型。 */
export type ControlTaskPatrolMode = (typeof WORKBENCH_TASK_PATROL_MODES)[number];

/** 任务优先级枚举。 */
export const WORKBENCH_TASK_PRIORITIES = ['P0', 'P1', 'P2'] as const;

/** 任务优先级联合类型。 */
export type ControlTaskPriority = (typeof WORKBENCH_TASK_PRIORITIES)[number];

/** 四象限归类枚举（q1 重要紧急 / q2 重要不紧急 / q3 紧急不重要 / q4 不紧急不重要）。 */
export const WORKBENCH_TASK_QUADRANTS = ['q1', 'q2', 'q3', 'q4'] as const;

/** 四象限联合类型。 */
export type ControlTaskQuadrant = (typeof WORKBENCH_TASK_QUADRANTS)[number];

/** 任务时间线事件类型枚举。 */
export const WORKBENCH_TASK_EVENT_KINDS = [
  'created',
  'principle_update',
  'scope_change',
  'status',
  'heartbeat',
  'note',
  'redteam',
  'cancelled',
] as const;

/** 任务时间线事件类型。 */
export type ControlTaskEventKind = (typeof WORKBENCH_TASK_EVENT_KINDS)[number];

/** 任务实体类型：普通任务 / 习惯打卡 / 倒数纪念日。 */
export const WORKBENCH_TASK_KINDS = ['task', 'habit', 'countdown'] as const;

/** 任务实体类型。 */
export type ControlTaskKind = (typeof WORKBENCH_TASK_KINDS)[number];

/** 任务时间线单条进展记录。 */
export interface ControlTaskEvent {
  readonly at: number;                    /** 事件发生毫秒时间戳 */
  readonly by: string;                    /** 操作人或 AI 节点标识 */
  readonly kind: ControlTaskEventKind;    /** 事件类型枚举 */
  readonly text: string;                  /** 事件正文说明 */
}

/** 自定义清单分组定义。 */
export interface TaskListDef {
  readonly id: string;            /** 清单唯一标识 */
  readonly name: string;          /** 清单显示名称 */
  readonly icon?: string;         /** 清单图标 Emoji */
  readonly color?: string;        /** 清单强调色 */
  readonly sortOrder?: number;    /** 排序权重（越小越靠前） */
}

/** 兼容 control-plane-tasks.json 与 v0.8 统一 tasks 表的核心任务卡结构。 */
export interface ControlTask {
  readonly id: string;                                  /** 任务唯一 ID */
  readonly title: string;                               /** 任务标题 */
  readonly summary: string;                             /** 方案简报（支持 Markdown） */
  readonly status: ControlTaskStatus;                   /** 当前状态 */
  readonly priority: ControlTaskPriority;               /** 优先级（P0 / P1 / P2） */
  readonly executor: ControlTaskExecutor;               /** 执行主体类型（human / bot，默认 human） */
  readonly patrol: ControlTaskPatrolMode;               /** 定时巡检模式（none / watch / auto，默认 none） */
  readonly humanOnly: boolean;                          /** 仅人工确认硬锁（true 时禁止 AI 代点或修改） */
  readonly owner: string;                               /** 认领人或负责 AI 节点 */
  readonly sessionId: string | null;                    /** 当前关联执行会话 ID（可空） */
  readonly originSessionId: string | null;              /** 来源或分叉源会话 ID（可空） */
  readonly lockTags: string[];                          /** 占坑互斥锁标签列表 */
  readonly workspace?: string;                          /** 关联工作区名称（来自统一 tasks 表） */
  readonly list?: string;                               /** 所属清单名称 */
  readonly quadrant?: ControlTaskQuadrant | null;       /** 四象限手动归类 */
  readonly tags?: string[];                             /** 任务标签列表 */
  readonly doneCriteria: string;                        /** 可验证验收标准 */
  readonly parentId?: string | null;                    /** 父任务 ID */
  readonly dueDate?: string | null;                     /** 到期日期（YYYY-MM-DD） */
  readonly dueAt?: number | null;                       /** 截止毫秒时间戳（可空） */
  readonly remindAt?: number | null;                    /** 提醒或巡检毫秒时间戳（可空） */
  readonly resultSummary?: string;                      /** 执行结果摘要（来自统一 tasks 表） */
  readonly checkIns?: string[];                         /** 习惯打卡日期列表（YYYY-MM-DD） */
  readonly events: ControlTaskEvent[];                  /** 变更与心跳时间线 */
  readonly createdAt: number;                           /** 创建毫秒时间戳 */
  readonly updatedAt: number;                           /** 最近更新毫秒时间戳 */
  readonly completedAt?: number | null;                 /** 完成毫秒时间戳（可空） */
  readonly lastHeartbeatAt: number | null;              /** 最近心跳时间戳 */
  readonly kind?: ControlTaskKind;                      /** 任务种类（task / habit / countdown） */
  readonly icon?: string;                               /** 任务图标 */
  readonly trashedAt?: number | null;                   /** 软删除时间戳 */
  readonly sortOrder?: number;                          /** 手动排序权重 */
  readonly countdownMode?: 'down' | 'up';               /** 倒数日计算方向 */
  readonly sourceRef?: Record<string, unknown>;         /** 来源渠道引用信息（兼容透传） */
}

/** 当前正被 running 任务占用的资源坑位信息。 */
export interface ActiveLockHolder {
  readonly taskId: string;    /** 占用锁的任务 ID */
  readonly title: string;     /** 占用锁的任务标题 */
  readonly owner: string;     /** 占用锁的负责人 */
}

/** 409 占坑锁冲突明细项。 */
export interface LockConflictDetail {
  readonly lockTag: string;    /** 发生冲突的占坑标签 */
  readonly taskId: string;     /** 当前持有锁的任务 ID */
  readonly title: string;      /** 当前持有锁的任务标题 */
  readonly owner: string;      /** 当前持有锁的负责人 */
}

/** control-plane-tasks.json 磁盘持久化文件结构。 */
export interface ControlPlaneFile {
  readonly version: 1;                  /** 文件格式版本号 */
  readonly revision: number;            /** 账本递增修订号 */
  readonly tasks: ControlTask[];        /** 全量任务数组 */
  readonly lists?: TaskListDef[];       /** 自定义清单定义数组 */
  readonly views?: unknown[];           /** 兼容保留动态视图字段 */
}

/** 查询任务列表的可选多维筛选参数。 */
export interface TaskQueryFilter {
  readonly statuses?: readonly ControlTaskStatus[];    /** 按状态筛选 */
  readonly executor?: ControlTaskExecutor;             /** 按执行主体筛选（human / bot） */
  readonly patrol?: ControlTaskPatrolMode;             /** 按巡检模式筛选（none / watch / auto） */
  readonly humanOnly?: boolean;                        /** 按仅人工锁标志筛选 */
  readonly sessionId?: string;                         /** 按关联会话 ID 筛选 */
  readonly list?: string;                              /** 按所属清单名称筛选 */
  readonly quadrant?: ControlTaskQuadrant;             /** 按有效四象限筛选 */
  readonly priority?: ControlTaskPriority;             /** 按优先级筛选 */
  readonly tag?: string;                               /** 按标签筛选 */
  readonly keyword?: string;                           /** 按关键字模糊搜索 */
  readonly includeTrashed?: boolean;                   /** 是否包含已进垃圾桶任务 */
}

/** GET /api/workbench/tasks 返回的工作台完整快照。 */
export interface TaskBoardSnapshot {
  readonly ok: true;                                               /** 请求成功标记 */
  readonly revision: number;                                       /** 当前账本修订号 */
  readonly tasks: ControlTask[];                                   /** 命中筛选条件并排序后的任务列表 */
  readonly lists: TaskListDef[];                                   /** 清单分组定义列表 */
  readonly counts: Record<ControlTaskStatus, number>;              /** 各状态活跃任务计数 */
  readonly executorCounts: Record<ControlTaskExecutor, number>;    /** 按执行主体（human / bot）统计的活跃任务数 */
  readonly humanOnlyCount: number;                                 /** 仅人工确认任务总数 */
  readonly listCounts: Record<string, number>;                     /** 各清单活跃任务计数 */
  readonly quadrantCounts: Record<ControlTaskQuadrant, number>;    /** 各象限未完成活跃任务计数 */
  readonly activeLocks: Record<string, ActiveLockHolder>;          /** 当前全局占坑互斥锁表 */
  readonly dispatchableIds: string[];                              /** 不撞锁可派发的 ready 任务 ID */
  readonly pendingWaitMsById: Record<string, number>;              /** 待拍板任务等待时长映射（毫秒） */
}

/** 与主服务 `tasks` 表双向同步的结果摘要。 */
export interface SyncMainTasksResult {
  readonly ok: true;                /** 接口调用成功标志（离线平滑降级时也为 true） */
  readonly online: boolean;         /** 主服务 tasks API 当前是否在线 */
  readonly synced: boolean;         /** 是否成功执行过双向同步 */
  readonly mainApiUrl: string;      /** 目标主服务 /api/tasks 接口地址 */
  readonly pulledCount: number;     /** 从主库拉取新增或更新到本地的任务条数 */
  readonly pushedCount: number;     /** 从本地推送到主库的任务条数 */
  readonly skippedCount: number;    /** 时间戳一致幂等跳过的任务条数 */
  readonly totalCount: number;      /** 同步后工作台本地任务总条数 */
  readonly revision: number;        /** 同步后工作台账本修订号 */
  readonly message: string;         /** 人类可读的同步结果或离线降级说明 */
}
