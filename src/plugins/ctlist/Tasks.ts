/**
 * 统一任务底座插件（Cordis Service: tasks）：
 * 收编个人清单与 AI 任务控制面为唯一 `tasks` 主表，严格遵守 `#762` schema_version 守卫、`#783` 单对象入参、
 * `409 lockTags` 互斥锁防撞车、`humanOnly / executor='human'` 硬守卫、零 Token 巡检预筛、
 * `control-plane-tasks.json` 一次性无损幂等导入、受 `SEC-01` 保护的 REST 路由与受控 AI 工具。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { FastifyReply } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as schema from './TasksSchema.ts';
import type { TaskExecutor, TaskPatrolMode, TaskRow, TaskStatus } from './TasksSchema.ts';

export {
  TASK_EXECUTORS,
  TASK_PATROL_MODES,
  TASK_STATUSES,
  TASKS_LATEST_DDL,
  TASKS_SCHEMA_COMPONENT,
  TASKS_SCHEMA_VERSION,
  tasks,
  tasksMysql,
  tasksTable,
} from './TasksSchema.ts';
export type { TaskExecutor, TaskPatrolMode, TaskRow, TaskStatus } from './TasksSchema.ts';

declare module 'cordis' {
  interface Context {
    tasks: TasksService;  /** 统一任务底座服务（个人清单 + AI 控制面） */
  }
  interface Events {
    'task/created'(task: TaskRecord): void;       /** 新建任务事件 */
    'task/updated'(task: TaskRecord): void;       /** 更新任务事件 */
    'task/dispatched'(task: TaskRecord): void;    /** 任务认领派发（切入 doing）事件 */
    'task/completed'(task: TaskRecord): void;     /** 任务完成（切入 done）事件 */
    'task/deleted'(taskId: string): void;         /** 任务删除事件 */
  }
}

/** 标题最大字符上限。 */
const MAX_TITLE_CHARS = 200;

/** 长文本（description / resultSummary）最大字符上限。 */
const MAX_TEXT_CHARS = 32_000;

/** 标签与互斥锁数组条数上限。 */
const MAX_ARRAY_ITEMS = 200;

/** 单条标签或锁名最大字符数。 */
const MAX_TAG_CHARS = 120;

/** 单个任务最多允许挂载的节点快链条数。 */
const MAX_LINK_ITEMS = 50;

/** 单条快链名称最大字符数。 */
const MAX_LINK_LABEL_CHARS = 120;

/** 单条快链地址最大字符数。 */
const MAX_LINK_URL_CHARS = 2048;

/** 单条快链分类最大字符数。 */
const MAX_LINK_KIND_CHARS = 60;

/** 跟帖发言人标识最大字符数。 */
const MAX_REPLY_AUTHOR_CHARS = 120;

/** 匹配空白字符正则（用于快链 URL 校验）。 */
const WHITESPACE_CHAR_RE = /\s/u;

/** 任务实体 ID 合法字符正则。 */
const VALID_TASK_ID_RE = /^[\w.:-]+$/u;

/** 标准 YYYY-MM-DD 日期格式正则。 */
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/u;

/** 默认待巡检候选状态集合（不含 doing / done / cancelled）。 */
const DEFAULT_PATROL_STATUSES: readonly TaskStatus[] = ['inbox', 'todo', 'blocked'];

/** 允许的跟帖发言角色枚举。 */
export const TASK_REPLY_ROLES = ['boss', 'human', 'bot'] as const;

/** 跟帖发言角色联合类型（老板 / 人工成员 / 机器人节点）。 */
export type TaskReplyRole = (typeof TASK_REPLY_ROLES)[number];

/** 允许在任务生命周期中识别的操作主体类型。 */
export type TaskActor = 'human' | 'bot' | 'patrol';

/** 节点或页面网址快链结构（经 SEC-05 协议安全校验）。 */
export interface TaskNodeLink {
  readonly label: string;    /** 快链显示名称（非空且限长） */
  readonly url: string;      /** 安全链接地址（仅放行 http/https 或安全相对路径） */
  readonly kind?: string;    /** 可选快链分类标识（如 workbench/doc/repo） */
}

/** 任务原子跟帖回复条目（落盘于 meta_json.replies）。 */
export interface TaskReplyItem {
  readonly id: string;             /** 跟帖唯一主键 ID（rep_<ts>_<rand>） */
  readonly author: string;         /** 跟帖发言人名称或节点标识 */
  readonly role: TaskReplyRole;    /** 发言角色（boss / human / bot） */
  readonly content: string;        /** 跟帖正文内容 */
  readonly createdAt: number;      /** 跟帖创建毫秒时间戳 */
}

/** v0.7 兼容任务时间线事件条目。 */
export interface TaskEventEntry {
  readonly at: number;      /** 事件发生毫秒时间戳 */
  readonly by: string;      /** 操作人或节点标识 */
  readonly kind: string;    /** 事件分类标识 */
  readonly text: string;    /** 事件正文说明 */
}

/** 兼容工作台与控制面扩展元数据结构（存入 meta_json 实现无损导入）。 */
export interface TaskMeta {
  readonly list?: string;                                /** 所属清单名称 */
  readonly quadrant?: string | null;                     /** 四象限归类（q1~q4） */
  readonly kind?: string;                                /** 任务形态（task/habit/countdown） */
  readonly doneCriteria?: string;                        /** 可验证验收标准 */
  readonly parentId?: string | null;                     /** 父任务 ID */
  readonly dueDate?: string | null;                      /** 原始 YYYY-MM-DD 到期日期 */
  readonly checkIns?: readonly string[];                 /** 习惯打卡日期列表 */
  readonly events?: readonly TaskEventEntry[];           /** 历史变更与心跳时间线 */
  readonly replies?: readonly TaskReplyItem[];           /** 原子追加的协同跟帖回复列表 */
  readonly icon?: string;                                /** 任务图标 */
  readonly trashedAt?: number | null;                    /** 软删除毫秒时间戳 */
  readonly sortOrder?: number;                           /** 手动排序权重 */
  readonly countdownMode?: 'down' | 'up';                /** 倒数日计算方向 */
  readonly lastHeartbeatAt?: number | null;              /** 最近心跳时间戳 */
  readonly dedupeKey?: string;                           /** 全渠道任务幂等入池唯一去重键 */
  readonly sourceRef?: Record<string, unknown>;          /** 来源渠道引用信息 */
  readonly legacyStatus?: string;                        /** 导入前的 v0.7 原始状态 */
  readonly legacyPriority?: string;                      /** 导入前的 v0.7 原始优先级 */
  readonly [extraKey: string]: unknown;                  /** 其他可扩展元数据键 */
}

/** 全渠道任务来源引用入参（支持飞书、Web、CTList、Relay 等适配器精确溯源与去重）。 */
export interface TaskSourceRefInput {
  readonly channel: string;                 /** 来源渠道标识（必填非空，如 feishu / web / ctlist / relay） */
  readonly tenantId?: string;               /** 可选租户标识 */
  readonly accountId?: string;              /** 可选账号标识 */
  readonly appId?: string;                  /** 可选应用标识（区分同一渠道多应用实例） */
  readonly conversationId?: string;         /** 可选会话、群聊或清单容器标识 */
  readonly threadId?: string;               /** 可选子线程或话题标识 */
  readonly eventId?: string;                /** 可选上游稳定事件 ID（如 message_id） */
  readonly actionId?: string;               /** 可选同一事件内动作子项 ID */
  readonly sourceUrl?: string;              /** 可选经 SEC-05 校验的安全来源链接 */
  readonly [extraKey: string]: unknown;     /** 其他可扩展非敏感来源属性 */
}

/** upsertTaskBySourceRef 单对象入参（遵循 `#783` 与 `#762` 零结构迁移规范）。 */
export interface UpsertTaskBySourceRefInput {
  readonly dedupeKey?: string;                   /** 可选显式幂等去重键（省略时按 sourceRef 生成） */
  readonly sourceRef: TaskSourceRefInput;        /** 必填全渠道来源引用对象 */
  readonly id?: string;                          /** 可选首次入池自定义任务 ID */
  readonly title: string;                        /** 必填非空任务标题 */
  readonly description?: string;                 /** 可选任务详细描述 */
  readonly status?: TaskStatus;                  /** 可选任务状态（新建默认 todo；重放更新不重开终态） */
  readonly priority?: number | string;           /** 可选优先级（0..3 或 P0..P3） */
  readonly executor?: TaskExecutor;              /** 可选执行主体（human / bot） */
  readonly patrol?: TaskPatrolMode;              /** 可选巡检模式 */
  readonly owner?: string;                       /** 可选负责人标识 */
  readonly workspace?: string;                   /** 可选关联授权工作区名称 */
  readonly sessionId?: string | null;            /** 可选执行会话 ID */
  readonly originSessionId?: string | null;      /** 可选源会话 ID */
  readonly lockTags?: readonly string[];         /** 可选占坑互斥锁标签列表 */
  readonly tags?: readonly string[];             /** 可选业务分类标签列表 */
  readonly dueAt?: number | string | null;       /** 可选截止毫秒时间戳或日期串 */
  readonly remindAt?: number | string | null;    /** 可选提醒时间戳或日期串 */
  readonly humanOnly?: boolean;                  /** 可选人类专属硬锁开关 */
  readonly pinnedEntry?: boolean;                /** 可选常驻置顶入口卡开关 */
  readonly targetAgent?: string;                 /** 可选目标协同中控标识 */
  readonly links?: readonly TaskNodeLink[];      /** 可选节点网址快链数组 */
  readonly resultSummary?: string;               /** 可选结果摘要 */
  readonly meta?: TaskMeta;                      /** 可选扩展元数据对象 */
  readonly actor?: TaskActor;                    /** 调用主体身份（默认 human） */
}

/** upsertTaskBySourceRef 幂等入池执行结果。 */
export interface UpsertTaskBySourceRefResult {
  readonly action: 'created' | 'updated' | 'replayed';    /** 入池结果（新建 / 原位更新 / 幂等重放） */
  readonly dedupeKey: string;                             /** 实际生效的来源唯一去重键 */
  readonly task: TaskRecord;                              /** 最新只读任务快照 */
  readonly protectedTerminal: boolean;                    /** 是否命中 done/cancelled 终态防重开保护 */
}

/** 对外暴露的强类型统一任务记录快照。 */
export interface TaskRecord {
  readonly id: string;                           /** 任务主键 ID */
  readonly title: string;                        /** 任务标题 */
  readonly description: string;                  /** 任务详细描述或方案简报 */
  readonly status: TaskStatus;                   /** 生命周期状态 */
  readonly priority: number;                     /** 优先级（0=最高 .. 3=最低） */
  readonly executor: TaskExecutor;               /** 执行主体类型（human / bot） */
  readonly patrol: TaskPatrolMode;               /** 巡检模式（none / watch / auto） */
  readonly owner: string;                        /** 负责人或认领节点 */
  readonly workspace: string;                    /** 关联授权工作区名称 */
  readonly sessionId: string | null;             /** 当前执行会话 ID（可空） */
  readonly originSessionId: string | null;       /** 源会话或分叉父会话 ID（可空） */
  readonly lockTags: readonly string[];          /** 占坑互斥锁标签列表 */
  readonly tags: readonly string[];              /** 业务分类标签列表 */
  readonly dueAt: number | null;                 /** 截止毫秒时间戳（可空） */
  readonly remindAt: number | null;              /** 提醒或下次巡检时间戳（可空） */
  readonly humanOnly: boolean;                   /** 人类专属硬锁标志（true 时严禁 AI 越权操作） */
  readonly pinnedEntry: boolean;                 /** 是否为常驻置顶协同入口卡 */
  readonly targetAgent: string;                  /** 目标协同中控标识（如 hanxin / zhouxiaoling） */
  readonly links: readonly TaskNodeLink[];       /** 节点或页面网址快链列表 */
  readonly resultSummary: string;                /** 执行结果或验收总结 */
  readonly meta: TaskMeta;                       /** 扩展元数据对象 */
  readonly createdAt: number;                    /** 创建毫秒时间戳 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
  readonly completedAt: number | null;           /** 完成毫秒时间戳（可空） */
}

/** 409 占坑互斥锁冲突明细项。 */
export interface TaskLockConflictDetail {
  readonly lockTag: string;    /** 发生冲突的占坑标签 */
  readonly taskId: string;     /** 当前正持有该锁的 doing 任务 ID */
  readonly title: string;      /** 当前持锁任务标题 */
  readonly owner: string;      /** 当前持锁负责人或节点 */
}

/** createTask 单对象入参（遵循 `#783` 规范）。 */
export interface CreateTaskInput {
  readonly id?: string;                          /** 可选自定义任务 ID（省略自动生成） */
  readonly title: string;                        /** 必填非空任务标题 */
  readonly description?: string;                 /** 任务描述或方案简报 */
  readonly status?: TaskStatus;                  /** 初始状态（默认 todo） */
  readonly priority?: number | string;           /** 优先级（0..3 或 P0..P3，默认 1） */
  readonly executor?: TaskExecutor;              /** 执行主体（默认 human） */
  readonly patrol?: TaskPatrolMode;              /** 巡检模式（默认 none） */
  readonly owner?: string;                       /** 负责人或节点标识 */
  readonly workspace?: string;                   /** 关联工作区名称 */
  readonly sessionId?: string | null;            /** 关联执行会话 ID */
  readonly originSessionId?: string | null;      /** 来源源会话 ID */
  readonly lockTags?: readonly string[];         /** 占坑互斥锁标签列表 */
  readonly tags?: readonly string[];             /** 分类标签列表 */
  readonly dueAt?: number | string | null;       /** 截止时间（毫秒时间戳或日期串） */
  readonly remindAt?: number | string | null;    /** 提醒时间（毫秒时间戳或日期串） */
  readonly humanOnly?: boolean;                  /** 人类专属硬锁开关（默认 false） */
  readonly pinnedEntry?: boolean;                /** 常驻置顶协同入口卡开关（默认 false） */
  readonly targetAgent?: string;                 /** 目标协同中控标识（如 hanxin / zhouxiaoling） */
  readonly links?: readonly TaskNodeLink[];      /** 节点网址快链数组 */
  readonly resultSummary?: string;               /** 结果摘要 */
  readonly meta?: TaskMeta;                      /** 扩展元数据对象 */
  readonly actor?: TaskActor;                    /** 调用主体身份（默认 human，AI 工具传 bot） */
}

/** getTask 单对象入参（遵循 `#783` 规范）。 */
export interface GetTaskInput {
  readonly id: string;  /** 目标任务主键 ID */
}

/** listTasks 单对象入参（遵循 `#783` 规范）。 */
export interface ListTasksInput {
  readonly executor?: TaskExecutor;                                /** 按执行主体筛选 */
  readonly status?: TaskStatus | readonly TaskStatus[];            /** 按单个或多个状态筛选 */
  readonly patrol?: TaskPatrolMode | readonly TaskPatrolMode[];    /** 按单个或多个巡检模式筛选 */
  readonly workspace?: string;                                     /** 按工作区筛选 */
  readonly owner?: string;                                         /** 按负责人筛选 */
  readonly query?: string;                                         /** 关键词模糊匹配（标题/描述/ID/标签） */
  readonly tag?: string;                                           /** 按单个分类标签筛选 */
  readonly lockTag?: string;                                       /** 按单个占坑锁标签筛选 */
  readonly humanOnly?: boolean;                                    /** 按 humanOnly 开关筛选 */
  readonly pinnedEntry?: boolean;                                  /** 按常驻置顶入口卡开关筛选 */
  readonly targetAgent?: string;                                   /** 按目标协同中控标识筛选 */
  readonly sessionId?: string;                                     /** 按绑定会话 ID 筛选 */
  readonly list?: string;                                          /** 按工作台清单分组名称筛选 */
  readonly quadrant?: string;                                      /** 按工作台四象限编码筛选 */
  readonly includeTrashed?: boolean;                               /** 是否包含软删除任务（默认 false） */
  readonly limit?: number;                                         /** 最大返回条数上限 */
}

/** updateTask 单对象入参（遵循 `#783` 规范）。 */
export interface UpdateTaskInput {
  readonly id: string;                           /** 目标任务主键 ID */
  readonly title?: string;                       /** 更新标题 */
  readonly description?: string;                 /** 更新详细描述 */
  readonly status?: TaskStatus;                  /** 更新生命周期状态 */
  readonly priority?: number | string;           /** 更新优先级（0..3 或 P0..P3） */
  readonly executor?: TaskExecutor;              /** 更新执行主体 */
  readonly patrol?: TaskPatrolMode;              /** 更新巡检策略 */
  readonly owner?: string;                       /** 更新负责人标识 */
  readonly workspace?: string;                   /** 更新关联工作区 */
  readonly sessionId?: string | null;            /** 更新执行会话 ID */
  readonly originSessionId?: string | null;      /** 更新源会话 ID */
  readonly lockTags?: readonly string[];         /** 更新占坑互斥锁标签列表 */
  readonly tags?: readonly string[];             /** 更新业务分类标签列表 */
  readonly dueAt?: number | string | null;       /** 更新截止时间戳 */
  readonly remindAt?: number | string | null;    /** 更新提醒时间戳 */
  readonly humanOnly?: boolean;                  /** 更新人类专属硬锁标志 */
  readonly pinnedEntry?: boolean;                /** 更新常驻置顶协同入口卡标志 */
  readonly targetAgent?: string;                 /** 更新目标协同中控标识 */
  readonly links?: readonly TaskNodeLink[];      /** 更新节点网址快链数组 */
  readonly resultSummary?: string;               /** 更新执行结果摘要 */
  readonly completedAt?: number | null;          /** 显式覆盖完成时间戳 */
  readonly meta?: TaskMeta;                      /** 增量合并扩展元数据 */
  readonly actor?: TaskActor;                    /** 调用主体身份（默认 human，AI 工具传 bot） */
}

/** appendReply 单对象入参（遵循 `#783` 规范）。 */
export interface AppendTaskReplyInput {
  readonly id: string;               /** 目标任务主键 ID */
  readonly author?: string;          /** 发言人显示名或节点标识（默认随 role 补全） */
  readonly role?: TaskReplyRole;     /** 发言角色（boss / human / bot，默认 human） */
  readonly content: string;          /** 必填非空跟帖正文 */
}

/** appendReply 原子追加返回结果。 */
export interface AppendTaskReplyResult {
  readonly task: TaskRecord;        /** 更新后的最新任务记录 */
  readonly reply: TaskReplyItem;    /** 本次原子追加生成的跟帖条目 */
}

/** exportTasksSnapshot 单对象入参（遵循 `#783` 规范）。 */
export interface ExportTasksSnapshotInput {
  readonly includeTrashed?: boolean;    /** 是否包含软删除任务（默认 true 保证全量留底） */
}

/** exportTasksSnapshot 返回的全量干净 JSON 快照结构。 */
export interface ExportTasksSnapshot {
  readonly exportedAt: number;              /** 快照导出毫秒时间戳 */
  readonly version: number;                 /** 任务结构版本号 */
  readonly count: number;                   /** 快照包含任务总条数 */
  readonly tasks: readonly TaskRecord[];    /** 经敏感字段脱敏的全量任务列表 */
}

/** deleteTask 单对象入参（遵循 `#783` 规范）。 */
export interface DeleteTaskInput {
  readonly id: string;           /** 待删除的任务主键 ID */
  readonly actor?: TaskActor;    /** 调用主体身份（默认 human） */
}

/** claimTask 单对象入参（遵循 `#783` 规范）。 */
export interface ClaimTaskInput {
  readonly id: string;                      /** 待认领执行的任务 ID */
  readonly owner?: string;                  /** 认领负责人或外部中控节点标识 */
  readonly sessionId?: string;              /** 绑定的执行会话 ID */
  readonly originSessionId?: string;        /** 来源分叉父会话 ID */
  readonly lockTags?: readonly string[];    /** 可选额外附加占坑互斥锁标签 */
  readonly actor?: TaskActor;               /** 调用主体身份（默认 bot） */
}

/** releaseLock 单对象入参（遵循 `#783` 规范）。 */
export interface ReleaseLockInput {
  readonly id: string;                                        /** 待释放锁的任务 ID */
  readonly lockTags?: readonly string[];                      /** 可选仅释放指定锁标签（省略则释出活跃占用） */
  readonly nextStatus?: Exclude<TaskStatus, 'doing'>;         /** 可选释放锁后切换状态（doing 时默认切回 todo） */
  readonly resultSummary?: string;                            /** 可选附带结果摘要 */
  readonly actor?: TaskActor;                                 /** 调用主体身份（默认 human） */
}

/** findDuePatrolCandidates 单对象入参（遵循 `#783` 规范）。 */
export interface FindDuePatrolCandidatesInput {
  readonly nowMs?: number;                                    /** 参照当前毫秒时间戳（默认 Date.now()） */
  readonly workspace?: string;                                /** 可选限定工作区名称 */
  readonly owner?: string;                                    /** 可选限定负责人标识 */
  readonly patrolModes?: readonly ('watch' | 'auto')[];       /** 可选限定巡检模式（默认 watch 与 auto） */
  readonly statuses?: readonly TaskStatus[];                  /** 可选覆盖待处理状态集合 */
  readonly includeNotYetDue?: boolean;                        /** 是否包含未到 remindAt 的任务（默认 false） */
  readonly onlyPastDue?: boolean;                             /** 为 true 时仅返回已到期任务 */
  readonly limit?: number;                                    /** 返回候选条数上限 */
}

/** importControlPlaneJson 单对象入参（遵循 `#783` 规范）。 */
export interface ImportControlPlaneInput {
  readonly data?: unknown;                  /** 已解析的 control-plane-tasks.json 快照对象 */
  readonly snapshot?: unknown;              /** 兼容 snapshot 别名字段 */
  readonly filePath?: string;               /** 可选本地 JSON 文件只读路径 */
  readonly overwriteExisting?: boolean;     /** 是否覆盖已存在的同 ID 任务（默认 false：幂等跳过） */
}

/** importControlPlaneJson 执行结果统计。 */
export interface ImportControlPlaneResult {
  readonly totalInSource: number;               /** 源数据中包含的原始任务条数 */
  readonly importedCount: number;               /** 本次新写入数据库的任务条数 */
  readonly updatedCount: number;                /** 覆盖模式下的更新条数 */
  readonly skippedCount: number;                /** 幂等跳过的已存在任务条数 */
  readonly invalidCount: number;                /** 结构无效被忽略的条目数 */
  readonly importedIds: readonly string[];      /** 本次新写入的任务 ID 列表 */
  readonly skippedIds: readonly string[];       /** 本次幂等跳过的任务 ID 列表 */
}

/** 任务领域业务与守卫异常（携带 HTTP 状态码与结构化错误码）。 */
export class TasksError extends Error {
  readonly statusCode: number;    /** 对应的 HTTP 响应状态码 */
  readonly code: string;          /** 结构化业务错误码 */

  /**
   * 构造任务域异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 结构化错误码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'TasksError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 409 lockTags 占坑互斥锁冲突异常（附带持有者冲突明细）。 */
export class TaskLockConflictError extends TasksError {
  readonly conflicts: readonly TaskLockConflictDetail[];    /** 冲突标签与活跃持有者明细 */

  /**
   * 构造 409 占坑互斥锁冲突异常。
   * @param message 冲突摘要描述。
   * @param conflicts 冲突锁明细列表。
   */
  constructor(message: string, conflicts: readonly TaskLockConflictDetail[]) {
    super(409, 'LOCK_CONFLICT', message);
    this.name = 'TaskLockConflictError';
    this.conflicts = conflicts;
  }
}

/** v0.7 控制面状态到 v0.8 统一任务状态的映射表。 */
const LEGACY_STATUS_MAP: Readonly<Record<string, TaskStatus>> = {
  pending_decision: 'inbox',    /** 待拍板 -> 收集箱 */
  ready: 'todo',                /** 可直接干 -> 待办 */
  running: 'doing',             /** 执行中 -> 进行中 */
  blocked: 'blocked',           /** 已阻塞 -> 阻塞 */
  done: 'done',                 /** 已完成 -> 已完成 */
  cancelled: 'cancelled',       /** 已取消 -> 已取消 */
  inbox: 'inbox',               /** 收集箱透传 */
  todo: 'todo',                 /** 待办透传 */
  doing: 'doing',               /** 进行中透传 */
};

/** 状态排序权重（进行中与收集箱优先展示）。 */
const TASK_STATUS_ORDER: Readonly<Record<TaskStatus, number>> = {
  doing: 0,        /** 正在执行最高优先 */
  inbox: 1,        /** 收集箱/待拍板次之 */
  todo: 2,         /** 待办第三 */
  blocked: 3,      /** 阻塞第四 */
  done: 4,         /** 已完成收底 */
  cancelled: 5,    /** 已取消垫底 */
};

/** 合法任务状态集合。 */
const VALID_STATUS_SET = new Set<string>(schema.TASK_STATUSES);

/** 合法执行主体集合。 */
const VALID_EXECUTOR_SET = new Set<string>(schema.TASK_EXECUTORS);

/** 合法巡检模式集合。 */
const VALID_PATROL_SET = new Set<string>(schema.TASK_PATROL_MODES);

/** 合法跟帖发言角色集合。 */
const VALID_REPLY_ROLE_SET = new Set<string>(TASK_REPLY_ROLES);

/** 可变条件对象（用于增量拼装 Partial<TaskRow> 过滤条件）。 */
type MutableTaskWhere = {
  -readonly [K in keyof TaskRow]?: TaskRow[K];
};

/**
 * 校验并规整必填任务标题。
 * @param rawTitle 外部传入标题。
 * @returns 裁剪空白后的非空标题。
 */
function parseRequiredTitle(rawTitle: unknown): string {
  if (typeof rawTitle !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', 'title 必须为非空字符串');
  }

  const trimmed = rawTitle.trim();
  if (trimmed.length === 0) {
    throw new TasksError(400, 'BAD_INPUT', 'title 不能为空白');
  }
  if (trimmed.length > MAX_TITLE_CHARS) {
    throw new TasksError(400, 'BAD_INPUT', `title 长度不能超过 ${String(MAX_TITLE_CHARS)} 字符`);
  }
  return trimmed;
}

/**
 * 校验可选长文本字段。
 * @param rawText 原始文本入参。
 * @param fieldName 字段名称。
 * @returns 清洗后的字符串。
 */
function parseOptionalLongText(rawText: unknown, fieldName: string): string {
  if (rawText === undefined) return '';

  if (typeof rawText !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为字符串`);
  }
  if (rawText.length > MAX_TEXT_CHARS) {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 长度不能超过 ${String(MAX_TEXT_CHARS)} 字符`);
  }
  return rawText;
}

/**
 * 校验可选短标识字符串字段（并裁剪首尾空白）。
 * @param rawText 原始字符串。
 * @param fieldName 字段名称。
 * @param maxLen 允许最大长度。
 * @returns 裁剪后的字符串。
 */
function parseOptionalShortText(rawText: unknown, fieldName: string, maxLen = 191): string {
  if (rawText === undefined) return '';

  if (typeof rawText !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为字符串`);
  }

  const trimmed = rawText.trim();
  if (trimmed.length > maxLen) {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 长度不能超过 ${String(maxLen)} 字符`);
  }
  return trimmed;
}

/**
 * 校验可空关联 ID 字段（如 sessionId / originSessionId）。
 * @param rawValue 外部入参。
 * @param fieldName 字段名称。
 * @returns 非空字符串或 null（未传返回 undefined）。
 */
function parseNullableId(rawValue: unknown, fieldName: string): string | null | undefined {
  if (rawValue === undefined) return undefined;
  if (rawValue === null) return null;

  if (typeof rawValue !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为字符串或 null`);
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.length > 191) {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 长度不能超过 191 字符`);
  }
  return trimmed;
}

/**
 * 校验并规整自定义任务 ID。
 * @param rawId 自定义任务 ID。
 * @returns 合法 ID 或 undefined。
 */
function parseCustomTaskId(rawId: unknown): string | undefined {
  if (rawId === undefined) return undefined;

  if (typeof rawId !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', 'id 必须为字符串');
  }

  const trimmed = rawId.trim();
  if (trimmed.length === 0) return undefined;

  if (trimmed.length > 191 || !VALID_TASK_ID_RE.test(trimmed)) {
    throw new TasksError(400, 'BAD_INPUT', 'id 只能包含字母、数字、下划线、点、冒号或短横线且不超过 191 字符');
  }
  return trimmed;
}

/**
 * 校验任务状态枚举值（兼容直接枚举与 v0.7 状态别名）。
 * @param rawStatus 原始状态值。
 * @param fallback 缺省回退值。
 * @returns 合法 TaskStatus。
 */
function parseTaskStatus(rawStatus: unknown, fallback: TaskStatus = 'todo'): TaskStatus {
  if (rawStatus === undefined) return fallback;

  if (typeof rawStatus === 'string') {
    const cleanStatus = rawStatus.trim();
    if (VALID_STATUS_SET.has(cleanStatus)) return cleanStatus as TaskStatus;
  }

  throw new TasksError(400, 'BAD_INPUT', `status 必须为以下之一：${schema.TASK_STATUSES.join(' | ')}`);
}

/**
 * 校验执行主体枚举值（human / bot）。
 * @param rawExecutor 原始执行主体入参。
 * @param fallback 缺省值。
 * @returns 合法 TaskExecutor。
 */
function parseTaskExecutor(rawExecutor: unknown, fallback: TaskExecutor = 'human'): TaskExecutor {
  if (rawExecutor === undefined) return fallback;

  if (typeof rawExecutor === 'string') {
    const cleanExec = rawExecutor.trim();
    if (VALID_EXECUTOR_SET.has(cleanExec)) return cleanExec as TaskExecutor;
  }

  throw new TasksError(400, 'BAD_INPUT', `executor 必须为以下之一：${schema.TASK_EXECUTORS.join(' | ')}`);
}

/**
 * 校验巡检模式枚举值（none / watch / auto）。
 * @param rawPatrol 原始巡检模式入参。
 * @param fallback 缺省值。
 * @returns 合法 TaskPatrolMode。
 */
function parseTaskPatrol(rawPatrol: unknown, fallback: TaskPatrolMode = 'none'): TaskPatrolMode {
  if (rawPatrol === undefined) return fallback;

  if (typeof rawPatrol === 'string') {
    const cleanPatrol = rawPatrol.trim();
    if (VALID_PATROL_SET.has(cleanPatrol)) return cleanPatrol as TaskPatrolMode;
  }

  throw new TasksError(400, 'BAD_INPUT', `patrol 必须为以下之一：${schema.TASK_PATROL_MODES.join(' | ')}`);
}

/**
 * 校验优先级数值（0..3 整数，同时兼容 P0..P3 字符串）。
 * @param rawPriority 原始优先级。
 * @param fallback 缺省优先级。
 * @returns 0..3 整数优先级。
 */
function parseTaskPriority(rawPriority: unknown, fallback = 1): number {
  if (rawPriority === undefined) return fallback;

  if (typeof rawPriority === 'number') {
    if (!Number.isInteger(rawPriority) || rawPriority < 0 || rawPriority > 3) {
      throw new TasksError(400, 'BAD_INPUT', 'priority 必须为 0..3 的整数');
    }
    return rawPriority;
  }

  if (typeof rawPriority === 'string') {
    const upper = rawPriority.trim().toUpperCase();
    if (upper === 'P0' || upper === '0') return 0;
    if (upper === 'P1' || upper === '1') return 1;
    if (upper === 'P2' || upper === '2') return 2;
    if (upper === 'P3' || upper === '3') return 3;
  }

  throw new TasksError(400, 'BAD_INPUT', 'priority 必须为 0..3 或 P0..P3');
}

/**
 * 校验并去重字符串标签数组（用于 lockTags 与 tags）。
 * @param rawList 外部传入数组。
 * @param fieldName 字段名称。
 * @returns 去空白去重后的字符串数组。
 */
function normalizeTagArray(rawList: unknown, fieldName: string): string[] {
  if (rawList === undefined) return [];

  if (!Array.isArray(rawList)) {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为字符串数组`);
  }
  if (rawList.length > MAX_ARRAY_ITEMS) {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 最多允许 ${String(MAX_ARRAY_ITEMS)} 项`);
  }

  const seenTags = new Set<string>();
  const cleanTags: string[] = [];
  for (const rawEntry of rawList) {
    if (typeof rawEntry !== 'string') {
      throw new TasksError(400, 'BAD_INPUT', `${fieldName} 每项必须为字符串`);
    }

    const cleanTag = rawEntry.trim();
    if (cleanTag.length === 0 || seenTags.has(cleanTag)) {
      continue;
    }
    if (cleanTag.length > MAX_TAG_CHARS) {
      throw new TasksError(400, 'BAD_INPUT', `单个 ${fieldName} 长度不能超过 ${String(MAX_TAG_CHARS)} 字符`);
    }

    seenTags.add(cleanTag);
    cleanTags.push(cleanTag);
  }
  return cleanTags;
}

/**
 * 解析可选时间戳字段（支持安全整数毫秒、日期字符串或 null 清空）。
 * @param rawTimestamp 外部时间参数。
 * @param fieldName 字段名称。
 * @returns 毫秒时间戳、null 或 undefined（未传）。
 */
function parseNullableTimestamp(rawTimestamp: unknown, fieldName: string): number | null | undefined {
  if (rawTimestamp === undefined) return undefined;
  if (rawTimestamp === null || rawTimestamp === '') return null;

  if (typeof rawTimestamp === 'number') {
    if (!Number.isFinite(rawTimestamp) || rawTimestamp < 0) {
      throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为有效非负毫秒时间戳`);
    }
    return Math.floor(rawTimestamp);
  }

  if (typeof rawTimestamp === 'string') {
    const trimmed = rawTimestamp.trim();
    if (trimmed.length === 0) return null;

    const parsedMs = Date.parse(trimmed);
    if (!Number.isFinite(parsedMs) || parsedMs < 0) {
      throw new TasksError(400, 'BAD_INPUT', `${fieldName} 日期格式非法：${trimmed}`);
    }
    return parsedMs;
  }

  throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为时间戳、日期字符串或 null`);
}

/**
 * 解析可选布尔标志（非布尔类型直接抛 400）。
 * @param rawFlag 原始参数。
 * @param fieldName 字段名称。
 * @returns 布尔值或 undefined。
 */
function parseOptionalBoolean(rawFlag: unknown, fieldName: string): boolean | undefined {
  if (rawFlag === undefined) return undefined;

  if (typeof rawFlag !== 'boolean') {
    throw new TasksError(400, 'BAD_INPUT', `${fieldName} 必须为布尔值`);
  }
  return rawFlag;
}

/**
 * 规整操作主体身份标识（human / bot / patrol）。
 * @param rawActor 原始主体标识。
 * @param fallback 缺省主体身份。
 * @returns 合法 TaskActor。
 */
function parseTaskActor(rawActor: unknown, fallback: TaskActor): TaskActor {
  if (rawActor === undefined) return fallback;

  if (rawActor === 'human' || rawActor === 'bot' || rawActor === 'patrol') return rawActor;

  throw new TasksError(400, 'BAD_INPUT', 'actor 必须为 human | bot | patrol');
}

/**
 * 安全过滤并浅拷贝 TaskMeta 对象，彻底阻断原型链污染键。
 * @param rawMeta 原始元数据对象。
 * @returns 净化后的 TaskMeta。
 */
function sanitizeTaskMeta(rawMeta: unknown): TaskMeta {
  if (rawMeta === undefined || rawMeta === null) return {};

  if (!checks.isRecord(rawMeta)) {
    throw new TasksError(400, 'BAD_INPUT', 'meta 必须为纯 JSON 对象');
  }

  const sanitized: Record<string, unknown> = {};
  for (const [metaKey, metaVal] of Object.entries(rawMeta)) {
    if (checks.RESERVED_PROTO_KEYS.has(metaKey) || metaVal === undefined || typeof metaVal === 'function') {
      continue;
    }
    sanitized[metaKey] = metaVal;
  }
  return sanitized;
}

/**
 * 安全解析数据库中 JSON 字符串数组字段。
 * @param rawJson 数据库 JSON 字符串。
 * @returns 字符串数组。
 */
function parseJsonStringArray(rawJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

/**
 * 安全解析数据库中扩展元数据 JSON 字段。
 * @param rawJson 数据库 JSON 字符串。
 * @returns 净化后的 TaskMeta 对象。
 */
function parseJsonMeta(rawJson: string): TaskMeta {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!checks.isRecord(parsed)) return {};

    const cleaned: Record<string, unknown> = {};
    for (const [metaKey, metaVal] of Object.entries(parsed)) {
      if (checks.RESERVED_PROTO_KEYS.has(metaKey)) {
        continue;
      }
      cleaned[metaKey] = metaVal;
    }
    return cleaned;
  } catch {
    return {};
  }
}

/**
 * 判断字符串是否包含 ASCII 控制字符或空白字符（避免正则触发 no-control-regex）。
 * @param text 待检查字符串。
 * @returns 包含控制字符或空白返回 true。
 */
function hasForbiddenUrlChar(text: string): boolean {
  if (WHITESPACE_CHAR_RE.test(text)) return true;

  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 校验节点快链 URL 安全性（SEC-05）：仅放行 http://、https:// 或以 ./、../、/ 开头的安全相对路径，
 * 严格拦截 javascript:、data:、vbscript:、file:、协议相对 // 及控制字符。
 * @param rawUrl 待校验的快链地址。
 * @returns 裁剪空白后的安全链接字符串。
 */
function validateSafeNodeLinkUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', 'links[].url 必须为非空字符串');
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new TasksError(400, 'BAD_INPUT', 'links[].url 不能为空白');
  }
  if (trimmed.length > MAX_LINK_URL_CHARS) {
    throw new TasksError(400, 'BAD_INPUT', `links[].url 长度不能超过 ${String(MAX_LINK_URL_CHARS)} 字符`);
  }
  if (hasForbiddenUrlChar(trimmed)) {
    throw new security.SecurityError('SEC-05', 400, 'links[].url 禁止包含控制字符或空白字符');
  }

  //M 放行以 ./ 或 ../ 开头的安全相对路径，以及单斜杠 / 开头但非 // 或 /\ 的同源绝对路径。
  if (trimmed.startsWith('./') || trimmed.startsWith('../')) return trimmed;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      throw new security.SecurityError('SEC-05', 400, `links[].url 禁止协议相对或反斜杠路径：${trimmed}`);
    }
    return trimmed;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new security.SecurityError('SEC-05', 400, `links[].url 仅允许 http/https 或安全相对路径：${trimmed}`);
  }

  //G SEC-05：严格拦截 javascript:、data:、vbscript:、file: 等所有危险协议及内嵌账密。
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new security.SecurityError('SEC-05', 400, `links[].url 禁止危险协议：${parsedUrl.protocol}`);
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw new security.SecurityError('SEC-05', 400, 'links[].url 禁止内嵌账号密码（user:pass@）');
  }
  return trimmed;
}

/**
 * 校验并规整节点网址快链数组（label 非空限长 + url 经 SEC-05 严格校验）。
 * @param rawLinks 外部传入快链数组。
 * @returns 净化后的 TaskNodeLink 数组。
 */
function normalizeNodeLinks(rawLinks: unknown): TaskNodeLink[] {
  if (rawLinks === undefined) return [];

  if (!Array.isArray(rawLinks)) {
    throw new TasksError(400, 'BAD_INPUT', 'links 必须为数组');
  }
  if (rawLinks.length > MAX_LINK_ITEMS) {
    throw new TasksError(400, 'BAD_INPUT', `links 最多允许 ${String(MAX_LINK_ITEMS)} 项`);
  }

  const normalizedLinks: TaskNodeLink[] = [];
  for (const rawEntry of rawLinks) {
    if (!checks.isRecord(rawEntry)) {
      throw new TasksError(400, 'BAD_INPUT', 'links 每项必须为包含 label 与 url 的对象');
    }
    if (typeof rawEntry.label !== 'string') {
      throw new TasksError(400, 'BAD_INPUT', 'links[].label 必须为非空字符串');
    }

    const cleanLabel = rawEntry.label.trim();
    if (cleanLabel.length === 0) {
      throw new TasksError(400, 'BAD_INPUT', 'links[].label 不能为空白');
    }
    if (cleanLabel.length > MAX_LINK_LABEL_CHARS) {
      throw new TasksError(400, 'BAD_INPUT', `links[].label 长度不能超过 ${String(MAX_LINK_LABEL_CHARS)} 字符`);
    }

    const safeUrl = validateSafeNodeLinkUrl(rawEntry.url);
    let cleanKind: string | undefined;
    if (rawEntry.kind !== undefined && rawEntry.kind !== null) {
      if (typeof rawEntry.kind !== 'string') {
        throw new TasksError(400, 'BAD_INPUT', 'links[].kind 必须为字符串');
      }
      const trimmedKind = rawEntry.kind.trim();
      if (trimmedKind.length > MAX_LINK_KIND_CHARS) {
        throw new TasksError(400, 'BAD_INPUT', `links[].kind 长度不能超过 ${String(MAX_LINK_KIND_CHARS)} 字符`);
      }
      if (trimmedKind.length > 0) {
        cleanKind = trimmedKind;
      }
    }

    if (cleanKind !== undefined) {
      normalizedLinks.push({ label: cleanLabel, url: safeUrl, kind: cleanKind });
      continue;
    }
    normalizedLinks.push({ label: cleanLabel, url: safeUrl });
  }
  return normalizedLinks;
}

/**
 * 解析可选节点快链数组更新参数。
 * @param rawLinks 外部传入快链数组或 undefined。
 * @returns 校验后的快链数组或 undefined。
 */
function parseOptionalLinksUpdate(rawLinks: unknown): TaskNodeLink[] | undefined {
  if (rawLinks === undefined) return undefined;

  return normalizeNodeLinks(rawLinks);
}

/**
 * 安全解析数据库中节点快链 JSON 字段（忽略损坏项并过滤不安全地址）。
 * @param rawJson 数据库 links_json 文本。
 * @returns 合法的 TaskNodeLink 数组。
 */
function parseJsonNodeLinks(rawJson: string): TaskNodeLink[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];

    const validLinks: TaskNodeLink[] = [];
    for (const rawEntry of parsed) {
      if (!checks.isRecord(rawEntry) || typeof rawEntry.label !== 'string' || typeof rawEntry.url !== 'string') {
        continue;
      }
      const cleanLabel = rawEntry.label.trim();
      if (cleanLabel.length === 0 || cleanLabel.length > MAX_LINK_LABEL_CHARS) {
        continue;
      }
      try {
        const safeUrl = validateSafeNodeLinkUrl(rawEntry.url);
        if (typeof rawEntry.kind === 'string' && rawEntry.kind.trim().length > 0) {
          validLinks.push({ label: cleanLabel, url: safeUrl, kind: rawEntry.kind.trim() });
          continue;
        }
        validLinks.push({ label: cleanLabel, url: safeUrl });
      } catch {
        //G 跳过历史或损坏数据中的不安全链接。
      }
    }
    return validLinks;
  } catch {
    return [];
  }
}

/**
 * 校验跟帖发言角色（boss / human / bot）。
 * @param rawRole 原始角色参数。
 * @param fallback 缺省角色。
 * @returns 合法 TaskReplyRole。
 */
function parseTaskReplyRole(rawRole: unknown, fallback: TaskReplyRole = 'human'): TaskReplyRole {
  if (rawRole === undefined) return fallback;

  if (typeof rawRole === 'string') {
    const cleanRole = rawRole.trim();
    if (VALID_REPLY_ROLE_SET.has(cleanRole)) return cleanRole as TaskReplyRole;
  }

  throw new TasksError(400, 'BAD_INPUT', `role 必须为以下之一：${TASK_REPLY_ROLES.join(' | ')}`);
}

/**
 * 校验必填跟帖正文内容。
 * @param rawContent 原始跟帖内容。
 * @returns 裁剪空白后的非空跟帖文本。
 */
function parseRequiredReplyContent(rawContent: unknown): string {
  if (typeof rawContent !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', 'content 必须为非空字符串');
  }

  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    throw new TasksError(400, 'BAD_INPUT', 'content 不能为空白');
  }
  if (trimmed.length > MAX_TEXT_CHARS) {
    throw new TasksError(400, 'BAD_INPUT', `content 长度不能超过 ${String(MAX_TEXT_CHARS)} 字符`);
  }
  return trimmed;
}

/**
 * 安全提取 meta_json 中既有的 replies 数组（忽略损坏条目，保证原子追加不丢历史帖）。
 * @param rawReplies meta.replies 原始值。
 * @returns 合法 TaskReplyItem 数组副本。
 */
function parseStoredReplies(rawReplies: unknown): TaskReplyItem[] {
  if (!Array.isArray(rawReplies)) return [];

  const replies: TaskReplyItem[] = [];
  for (const rawItem of rawReplies) {
    if (!checks.isRecord(rawItem)) {
      continue;
    }
    if (typeof rawItem.id !== 'string' || typeof rawItem.content !== 'string') {
      continue;
    }
    let role: TaskReplyRole = 'human';
    if (typeof rawItem.role === 'string' && VALID_REPLY_ROLE_SET.has(rawItem.role)) {
      role = rawItem.role as TaskReplyRole;
    }
    let author: string = role;
    if (typeof rawItem.author === 'string' && rawItem.author.trim().length > 0) {
      author = rawItem.author.trim();
    }
    let createdAt = 0;
    if (typeof rawItem.createdAt === 'number' && Number.isFinite(rawItem.createdAt)) {
      createdAt = Math.floor(rawItem.createdAt);
    }
    replies.push({
      id: rawItem.id,              /** 已有跟帖主键 ID */
      author,                      /** 已有跟帖发言人 */
      role,                        /** 已有跟帖发言角色 */
      content: rawItem.content,    /** 已有跟帖正文 */
      createdAt,                   /** 已有跟帖创建时间戳 */
    });
  }
  return replies;
}

/**
 * 判断数据库布尔标志列（兼容 SQLite integer 1 与 MySQL boolean/tinyint）。
 * @param rawFlag 数据库原始值。
 * @returns 为真返回 true。
 */
function isBooleanRowFlag(rawFlag: unknown): boolean {
  return rawFlag === 1 || rawFlag === true;
}

/**
 * 将数据库持久化的 TaskRow 转换为对外只读领域模型 TaskRecord。
 * @param row 数据库原始行记录。
 * @returns 领域任务对象。
 */
function toTaskRecord(row: TaskRow): TaskRecord {
  let status: TaskStatus = 'todo';
  if (VALID_STATUS_SET.has(row.status)) {
    status = row.status as TaskStatus;
  }

  let executor: TaskExecutor = 'human';
  if (VALID_EXECUTOR_SET.has(row.executor)) {
    executor = row.executor as TaskExecutor;
  }

  let patrol: TaskPatrolMode = 'none';
  if (VALID_PATROL_SET.has(row.patrol)) {
    patrol = row.patrol as TaskPatrolMode;
  }

  return {
    id: row.id,                                            /** 任务主键 ID */
    title: row.title,                                      /** 任务标题 */
    description: row.description,                          /** 任务描述 */
    status,                                                /** 任务生命周期状态 */
    priority: row.priority,                                /** 优先级（0..3） */
    executor,                                              /** 执行主体类型 */
    patrol,                                                /** 巡检模式 */
    owner: row.owner,                                      /** 负责人标识 */
    workspace: row.workspace,                              /** 关联工作区名称 */
    sessionId: row.sessionId ?? null,                      /** 执行会话 ID（可空） */
    originSessionId: row.originSessionId ?? null,          /** 源会话 ID（可空） */
    lockTags: parseJsonStringArray(row.lockTagsJson),      /** 占坑互斥锁标签列表 */
    tags: parseJsonStringArray(row.tagsJson),              /** 分类标签列表 */
    dueAt: row.dueAt ?? null,                              /** 截止毫秒时间戳（可空） */
    remindAt: row.remindAt ?? null,                        /** 提醒毫秒时间戳（可空） */
    humanOnly: isBooleanRowFlag(row.humanOnly),            /** 人类专属硬锁标志 */
    pinnedEntry: isBooleanRowFlag(row.pinnedEntry),        /** 常驻置顶协同入口卡标志 */
    targetAgent: row.targetAgent ?? '',                    /** 目标协同中控标识 */
    links: parseJsonNodeLinks(row.linksJson ?? '[]'),      /** 节点网址快链列表 */
    resultSummary: row.resultSummary,                      /** 结果摘要 */
    meta: parseJsonMeta(row.metaJson),                     /** 扩展元数据对象 */
    createdAt: row.createdAt,                              /** 创建毫秒时间戳 */
    updatedAt: row.updatedAt,                              /** 更新毫秒时间戳 */
    completedAt: row.completedAt ?? null,                  /** 完成毫秒时间戳（可空） */
  };
}

/**
 * 判断任务是否已软删除进垃圾桶。
 * @param record 任务记录。
 * @returns 已软删除返回 true。
 */
function isTrashedTaskRecord(record: TaskRecord): boolean {
  return typeof record.meta.trashedAt === 'number' && record.meta.trashedAt > 0;
}

/**
 * 校验 humanOnly、executor 与 patrol 的一致性约束并产出归一化结果。
 * @param params 目标字段组合。
 * @returns 归一化后的执行主体与巡检模式。
 */
function resolveConsistentExecutorAndPatrol(params: {
  readonly humanOnly: boolean;                                      /** 人类专属锁开关 */
  readonly explicitExecutor: TaskExecutor | undefined;              /** 显式传入的执行主体 */
  readonly explicitPatrol: TaskPatrolMode | undefined;              /** 显式传入的巡检模式 */
  readonly fallbackExecutor: TaskExecutor;                          /** 缺省执行主体 */
  readonly fallbackPatrol: TaskPatrolMode;                          /** 缺省巡检模式 */
}): { readonly executor: TaskExecutor; readonly patrol: TaskPatrolMode } {
  if (params.humanOnly) {
    if (params.explicitExecutor === 'bot') {
      throw new TasksError(400, 'INVALID_HUMAN_ONLY_TASK', 'humanOnly=true 的任务禁止设置 executor=bot');
    }
    if (params.explicitPatrol === 'watch' || params.explicitPatrol === 'auto') {
      throw new TasksError(400, 'INVALID_HUMAN_ONLY_TASK', 'humanOnly=true 的任务禁止开启自动巡检 patrol');
    }
    return { executor: 'human', patrol: 'none' };
  }

  const nextExecutor = params.explicitExecutor ?? params.fallbackExecutor;
  let nextPatrol = params.explicitPatrol ?? params.fallbackPatrol;
  if (nextExecutor === 'human') {
    if (params.explicitPatrol === 'watch' || params.explicitPatrol === 'auto') {
      throw new TasksError(400, 'INVALID_PATROL_EXECUTOR', '仅 executor=bot 的任务支持启用 patrol=watch|auto');
    }
    nextPatrol = 'none';
  }

  return { executor: nextExecutor, patrol: nextPatrol };
}

/**
 * 解析 v0.7 control-plane-tasks.json 时间线事件记录。
 * @param rawEvent 原始事件对象。
 * @param fallbackAt 缺失时间戳时的回退时刻。
 * @returns 归一化事件条目或 undefined。
 */
function normalizeLegacyEvent(rawEvent: unknown, fallbackAt: number): TaskEventEntry | undefined {
  if (!checks.isRecord(rawEvent) || typeof rawEvent.text !== 'string') return undefined;

  let evAt = fallbackAt;
  if (typeof rawEvent.at === 'number' && Number.isFinite(rawEvent.at)) {
    evAt = Math.floor(rawEvent.at);
  }

  let evBy = 'central';
  if (typeof rawEvent.by === 'string' && rawEvent.by.trim().length > 0) {
    evBy = rawEvent.by.trim();
  }

  let evKind = 'note';
  if (typeof rawEvent.kind === 'string' && rawEvent.kind.trim().length > 0) {
    evKind = rawEvent.kind.trim();
  }

  return { at: evAt, by: evBy, kind: evKind, text: rawEvent.text };
}

/**
 * 解析并无损转换单条 v0.7 `control-plane-tasks.json` 任务为统一 `TaskRow`。
 * @param rawEntry 原始 JSON 任务记录。
 * @returns 转换后的 TaskRow；结构缺失 id/title 时返回 undefined。
 */
function convertLegacyControlTaskToRow(rawEntry: unknown): TaskRow | undefined {
  if (!checks.isRecord(rawEntry)) return undefined;
  if (typeof rawEntry.id !== 'string' || typeof rawEntry.title !== 'string') return undefined;

  const cleanId = rawEntry.id.trim();
  const cleanTitle = rawEntry.title.trim();
  if (cleanId.length === 0 || cleanTitle.length === 0 || !VALID_TASK_ID_RE.test(cleanId)) {
    return undefined;
  }

  let rawStatus = 'ready';
  if (typeof rawEntry.status === 'string' && rawEntry.status.trim().length > 0) {
    rawStatus = rawEntry.status.trim();
  }
  const mappedStatus: TaskStatus = LEGACY_STATUS_MAP[rawStatus] ?? 'todo';

  let mappedPriority = 1;
  let legacyPriorityLabel: string | undefined;
  if (typeof rawEntry.priority === 'number' && Number.isInteger(rawEntry.priority)) {
    mappedPriority = Math.min(3, Math.max(0, rawEntry.priority));
  }
  if (typeof rawEntry.priority === 'string' && rawEntry.priority.trim().length > 0) {
    legacyPriorityLabel = rawEntry.priority.trim();
    const upperPrio = legacyPriorityLabel.toUpperCase();
    if (upperPrio === 'P0' || upperPrio === '0') {
      mappedPriority = 0;
    }
    if (upperPrio === 'P1' || upperPrio === '1') {
      mappedPriority = 1;
    }
    if (upperPrio === 'P2' || upperPrio === '2') {
      mappedPriority = 2;
    }
    if (upperPrio === 'P3' || upperPrio === '3') {
      mappedPriority = 3;
    }
  }

  const nowMs = Date.now();
  let createdAt = nowMs;
  if (typeof rawEntry.createdAt === 'number' && Number.isFinite(rawEntry.createdAt)) {
    createdAt = Math.floor(rawEntry.createdAt);
  }
  let updatedAt = createdAt;
  if (typeof rawEntry.updatedAt === 'number' && Number.isFinite(rawEntry.updatedAt)) {
    updatedAt = Math.floor(rawEntry.updatedAt);
  }

  let completedAt: number | null = null;
  if (typeof rawEntry.completedAt === 'number' && Number.isFinite(rawEntry.completedAt)) {
    completedAt = Math.floor(rawEntry.completedAt);
  }
  if (completedAt === null && mappedStatus === 'done') {
    completedAt = updatedAt;
  }

  let rawLockTagsInput: unknown[] = [];
  if (Array.isArray(rawEntry.lockTags)) {
    rawLockTagsInput = rawEntry.lockTags;
  }
  const lockTags = normalizeTagArray(rawLockTagsInput, 'lockTags');

  let rawTagsInput: unknown[] = [];
  if (Array.isArray(rawEntry.tags)) {
    rawTagsInput = rawEntry.tags;
  }
  const tags = normalizeTagArray(rawTagsInput, 'tags');

  let description = '';
  if (typeof rawEntry.description === 'string') {
    description = rawEntry.description;
  }
  if (description.length === 0 && typeof rawEntry.summary === 'string') {
    description = rawEntry.summary;
  }

  let owner = '';
  if (typeof rawEntry.owner === 'string') {
    owner = rawEntry.owner.trim();
  }

  let workspace = '';
  if (typeof rawEntry.workspace === 'string') {
    workspace = rawEntry.workspace.trim();
  }

  const humanOnlyBool = rawEntry.humanOnly === true || rawEntry.human_only === true || rawEntry.humanOnly === 1;
  let legacyKind: string | undefined;
  if (typeof rawEntry.kind === 'string') {
    legacyKind = rawEntry.kind.trim();
  }

  let executor: TaskExecutor = 'human';
  if (humanOnlyBool) {
    executor = 'human';
  }
  if (!humanOnlyBool && (rawEntry.executor === 'bot' || rawEntry.executor === 'human')) {
    executor = rawEntry.executor;
  }
  if (!humanOnlyBool && rawEntry.executor === undefined) {
    const isPersonalKind = legacyKind === 'habit' || legacyKind === 'countdown';
    const isHumanOwner = owner === 'boss' || owner === 'human';
    if (!isPersonalKind && !isHumanOwner && (owner.length > 0 || lockTags.length > 0)) {
      executor = 'bot';
    }
  }

  let patrol: TaskPatrolMode = 'none';
  if (!humanOnlyBool && executor === 'bot' && typeof rawEntry.patrol === 'string') {
    if (VALID_PATROL_SET.has(rawEntry.patrol)) {
      patrol = rawEntry.patrol as TaskPatrolMode;
    }
  }

  let dueAt: number | null = null;
  if (typeof rawEntry.dueAt === 'number' && Number.isFinite(rawEntry.dueAt)) {
    dueAt = Math.floor(rawEntry.dueAt);
  }
  let dueDate: string | null | undefined;
  if (rawEntry.dueDate === null) {
    dueDate = null;
  }
  if (typeof rawEntry.dueDate === 'string' && rawEntry.dueDate.trim().length > 0) {
    dueDate = rawEntry.dueDate.trim();
    if (dueAt === null && DATE_ONLY_RE.test(dueDate)) {
      const parsedDateMs = Date.parse(`${dueDate}T00:00:00.000Z`);
      if (Number.isFinite(parsedDateMs)) {
        dueAt = parsedDateMs;
      }
    }
  }

  let remindAt: number | null = null;
  if (typeof rawEntry.remindAt === 'number' && Number.isFinite(rawEntry.remindAt)) {
    remindAt = Math.floor(rawEntry.remindAt);
  }

  let sessionId: string | null = null;
  if (typeof rawEntry.sessionId === 'string' && rawEntry.sessionId.trim().length > 0) {
    sessionId = rawEntry.sessionId.trim();
  }
  let originSessionId: string | null = null;
  if (typeof rawEntry.originSessionId === 'string' && rawEntry.originSessionId.trim().length > 0) {
    originSessionId = rawEntry.originSessionId.trim();
  }

  let resultSummary = '';
  if (typeof rawEntry.resultSummary === 'string') {
    resultSummary = rawEntry.resultSummary;
  }

  const metaObj: Record<string, unknown> = {
    legacyStatus: rawStatus,    /** 导入前的 v0.7 原始状态 */
  };
  if (legacyPriorityLabel !== undefined) {
    metaObj.legacyPriority = legacyPriorityLabel;
  }
  if (typeof rawEntry.list === 'string' && rawEntry.list.trim().length > 0) {
    metaObj.list = rawEntry.list.trim();
  }
  if (rawEntry.quadrant === null || typeof rawEntry.quadrant === 'string') {
    metaObj.quadrant = rawEntry.quadrant;
  }
  if (legacyKind !== undefined && legacyKind.length > 0) {
    metaObj.kind = legacyKind;
  }
  if (typeof rawEntry.doneCriteria === 'string') {
    metaObj.doneCriteria = rawEntry.doneCriteria;
  }
  if (rawEntry.parentId === null || typeof rawEntry.parentId === 'string') {
    metaObj.parentId = rawEntry.parentId;
  }
  if (dueDate !== undefined) {
    metaObj.dueDate = dueDate;
  }

  //M 兼容 v0.7 账本 checkIns 与 checkins 两种大小写形式，确保无损迁移。
  const rawCheckIns = rawEntry.checkIns ?? rawEntry.checkins;
  if (Array.isArray(rawCheckIns)) {
    metaObj.checkIns = rawCheckIns
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
  }
  if (Array.isArray(rawEntry.events)) {
    const parsedEvents: TaskEventEntry[] = [];
    for (const rawEv of rawEntry.events) {
      const normalizedEv = normalizeLegacyEvent(rawEv, createdAt);
      if (normalizedEv !== undefined) {
        parsedEvents.push(normalizedEv);
      }
    }
    metaObj.events = parsedEvents;
  }
  if (typeof rawEntry.icon === 'string' && rawEntry.icon.trim().length > 0) {
    metaObj.icon = rawEntry.icon.trim();
  }
  if (rawEntry.trashedAt === null || typeof rawEntry.trashedAt === 'number') {
    metaObj.trashedAt = rawEntry.trashedAt;
  }
  if (typeof rawEntry.sortOrder === 'number' && Number.isFinite(rawEntry.sortOrder)) {
    metaObj.sortOrder = rawEntry.sortOrder;
  }
  if (rawEntry.countdownMode === 'down' || rawEntry.countdownMode === 'up') {
    metaObj.countdownMode = rawEntry.countdownMode;
  }
  if (rawEntry.lastHeartbeatAt === null || typeof rawEntry.lastHeartbeatAt === 'number') {
    metaObj.lastHeartbeatAt = rawEntry.lastHeartbeatAt;
  }
  if (checks.isRecord(rawEntry.sourceRef)) {
    metaObj.sourceRef = sanitizeTaskMeta(rawEntry.sourceRef);
  }

  let humanOnlyInt = 0;
  if (humanOnlyBool) {
    humanOnlyInt = 1;
  }

  let pinnedEntryInt = 0;
  if (rawEntry.pinnedEntry === true || rawEntry.pinned_entry === true || rawEntry.pinnedEntry === 1) {
    pinnedEntryInt = 1;
  }

  let targetAgent = '';
  const rawTargetAgent = rawEntry.targetAgent ?? rawEntry.target_agent;
  if (typeof rawTargetAgent === 'string') {
    targetAgent = rawTargetAgent.trim().slice(0, 191);
  }

  let links: TaskNodeLink[] = [];
  if (Array.isArray(rawEntry.links)) {
    links = parseJsonNodeLinks(JSON.stringify(rawEntry.links));
  }

  return {
    id: cleanId,                               /** 任务主键 ID */
    title: cleanTitle,                         /** 任务标题 */
    description,                               /** 任务详细描述 */
    status: mappedStatus,                      /** 映射后的统一状态 */
    priority: mappedPriority,                  /** 映射后的整数优先级 */
    executor,                                  /** 推导或声明的执行主体 */
    patrol,                                    /** 巡检模式 */
    owner,                                     /** 负责人或节点 */
    workspace,                                 /** 关联工作区 */
    sessionId,                                 /** 执行会话 ID */
    originSessionId,                           /** 源会话 ID */
    lockTagsJson: JSON.stringify(lockTags),    /** 占坑互斥锁 JSON */
    tagsJson: JSON.stringify(tags),            /** 业务标签 JSON */
    dueAt,                                     /** 截止毫秒时间戳 */
    remindAt,                                  /** 提醒毫秒时间戳 */
    humanOnly: humanOnlyInt,                   /** 人类专属硬锁标志 */
    pinnedEntry: pinnedEntryInt,               /** 常驻置顶协同入口卡标志 */
    targetAgent,                               /** 目标协同中控标识 */
    linksJson: JSON.stringify(links),          /** 节点网址快链 JSON */
    resultSummary,                             /** 执行结果摘要 */
    metaJson: JSON.stringify(metaObj),         /** 完整工作台扩展元数据 JSON */
    createdAt,                                 /** 创建毫秒时间戳 */
    updatedAt,                                 /** 更新毫秒时间戳 */
    completedAt,                               /** 完成毫秒时间戳 */
  };
}

/**
 * 将字符串或字符串数组查询参数规范化为去空白数组。
 * @param rawValue 字符串或字符串数组。
 * @returns 非空数组或 undefined。
 */
function normalizeQueryList(rawValue: unknown): string[] | undefined {
  if (typeof rawValue === 'string') {
    const items = rawValue
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (items.length === 0) return undefined;

    return items;
  }
  if (Array.isArray(rawValue)) {
    const items = rawValue
      .filter((entry): entry is string => typeof entry === 'string')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (items.length === 0) return undefined;

    return items;
  }
  return undefined;
}

/**
 * 校验并提取 HTTP 路径参数中的必填任务 ID。
 * @param rawParams Fastify 路由参数对象。
 * @returns 合法非空任务 ID。
 */
function readRequiredTaskIdParam(rawParams: unknown): string {
  if (!checks.isRecord(rawParams) || typeof rawParams.id !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', '缺少有效的任务 ID');
  }

  const cleanId = rawParams.id.trim();
  if (cleanId.length === 0) {
    throw new TasksError(400, 'BAD_INPUT', '任务 ID 不能为空');
  }
  return cleanId;
}

/**
 * 校验只读导入文件路径安全性（严禁空字节与 `..` 目录穿越段）。
 * @param rawFilePath 外部传入文件路径。
 * @returns 解析后的绝对只读路径。
 */
function resolveSafeImportFilePath(rawFilePath: string): string {
  const trimmed = rawFilePath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, 'filePath 不能为空或包含空字节');
  }

  const segments = trimmed.split(/[\\/]+/u);
  if (segments.includes('..')) {
    throw new security.SecurityError('SEC-03', 403, `filePath 禁止包含目录穿越段 \`..\`：${trimmed}`);
  }
  return path.resolve(trimmed);
}

/**
 * 判断任务是否满足 listTasks 的全部筛选条件。
 * @param record 任务记录。
 * @param input 筛选条件对象。
 * @returns 命中返回 true。
 */
function matchesListFilter(record: TaskRecord, input: ListTasksInput): boolean {
  if (input.includeTrashed !== true && isTrashedTaskRecord(record)) return false;
  if (input.executor !== undefined && record.executor !== input.executor) return false;
  if (input.humanOnly !== undefined && record.humanOnly !== input.humanOnly) return false;
  if (input.pinnedEntry !== undefined && record.pinnedEntry !== input.pinnedEntry) return false;
  if (input.workspace !== undefined && record.workspace !== input.workspace.trim()) return false;
  if (input.owner !== undefined && record.owner !== input.owner.trim()) return false;
  if (input.sessionId !== undefined && record.sessionId !== input.sessionId.trim()) return false;

  if (input.targetAgent !== undefined && record.targetAgent !== input.targetAgent.trim()) {
    return false;
  }

  if (input.status !== undefined) {
    let statusList: readonly TaskStatus[] = [input.status as TaskStatus];
    if (Array.isArray(input.status)) {
      statusList = input.status;
    }
    if (statusList.length > 0 && !statusList.includes(record.status)) return false;
  }

  if (input.patrol !== undefined) {
    let patrolList: readonly TaskPatrolMode[] = [input.patrol as TaskPatrolMode];
    if (Array.isArray(input.patrol)) {
      patrolList = input.patrol;
    }
    if (patrolList.length > 0 && !patrolList.includes(record.patrol)) return false;
  }

  if (input.tag !== undefined && input.tag.trim().length > 0) {
    if (!record.tags.includes(input.tag.trim())) return false;
  }
  if (input.lockTag !== undefined && input.lockTag.trim().length > 0) {
    if (!record.lockTags.includes(input.lockTag.trim())) return false;
  }
  if (input.list !== undefined && input.list.trim().length > 0) {
    if (record.meta.list !== input.list.trim()) return false;
  }
  if (input.quadrant !== undefined && input.quadrant.trim().length > 0) {
    if (record.meta.quadrant !== input.quadrant.trim()) return false;
  }

  if (input.query !== undefined && input.query.trim().length > 0) {
    const kw = input.query.trim().toLowerCase();
    const hitId = record.id.toLowerCase().includes(kw);
    const hitTitle = record.title.toLowerCase().includes(kw);
    const hitDesc = record.description.toLowerCase().includes(kw);
    const hitOwner = record.owner.toLowerCase().includes(kw);
    const hitTargetAgent = record.targetAgent.toLowerCase().includes(kw);
    const hitWs = record.workspace.toLowerCase().includes(kw);
    const hitSummary = record.resultSummary.toLowerCase().includes(kw);
    const hitTags = record.tags.some((tagEntry) => tagEntry.toLowerCase().includes(kw));
    const hitLocks = record.lockTags.some((lockEntry) => lockEntry.toLowerCase().includes(kw));
    const hitLinks = record.links.some((linkEntry) => linkEntry.label.toLowerCase().includes(kw));
    if (
      !hitId
      && !hitTitle
      && !hitDesc
      && !hitOwner
      && !hitTargetAgent
      && !hitWs
      && !hitSummary
      && !hitTags
      && !hitLocks
      && !hitLinks
    ) {
      return false;
    }
  }

  return true;
}

/**
 * 统一处理任务路由异常：409 lockTags 冲突携带 conflicts 数组，其余交由 Server 映射状态码。
 * @param thrownError 捕获到的异常对象。
 * @param reply Fastify 响应句柄。
 */
async function sendRouteErrorOrRethrow(thrownError: unknown, reply: FastifyReply): Promise<void> {
  if (thrownError instanceof TaskLockConflictError) {
    await reply.code(409).send({
      ok: false,                           /** 请求失败标记 */
      code: thrownError.code,              /** LOCK_CONFLICT 冲突错误码 */
      error: thrownError.message,          /** 冲突摘要描述 */
      conflicts: thrownError.conflicts,    /** 冲突标签与活跃持有者明细 */
    });
    return;
  }

  throw thrownError;
}

/**
 * 统一任务底座服务（Cordis Service: tasks）：
 * 管理个人待办与 AI 控制面任务生命周期、409 lockTags 互斥锁、humanOnly 硬守卫、零 Token 巡检预筛与数据导入。
 */
export class TasksService extends cordis.Service {
  private toolsRegistered = false;    /** 防止重复向 ctx.tools 注册任务工具的幂等标记 */
  private disposed = false;           /** 服务是否已停机卸载 */

  /**
   * 构造统一任务底座服务并挂载 http/register 与 ready 生命周期钩子。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'tasks');
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    ctx.on('ready', () => {
      this.registerTools();
    });
    ctx.effect(() => {
      return () => {
        this.disposed = true;
      };
    });
  }

  /**
   * 安全获取已就绪的数据库服务句柄（兼容 ctlist 以 optionalInject 方式条件挂载 tasks）。
   * @returns 数据库服务实例。
   */
  private getDb(): cordis.Context['db'] {
    const dbService = this.ctx.get('db');
    if (dbService === undefined) {
      throw new Error('[tasks] 数据库服务 db 尚未就绪');
    }
    return dbService;
  }

  /**
   * 初始化 tasks 表结构版本（严守 `#762` 铁律）并在 tools 就绪时注册受控 AI 工具。
   */
  async init(): Promise<void> {
    await this.getDb().ensureSchemaVersion(
      schema.TASKS_SCHEMA_COMPONENT,
      schema.TASKS_SCHEMA_VERSION,
      async () => {
        await this.getDb().executeDdl(schema.TASKS_LATEST_DDL);
      },
      async () => {
        return this.getDb().tableExists(schema.tasksTable.tableName);
      },
    );

    this.registerTools();
  }

  /**
   * 创建新任务卡片（单对象入参 `#783`）：校验枚举、humanOnly 硬守卫及 doing 态 409 lockTags 冲突。
   * @param input 任务创建入参对象。
   * @returns 落库后的只读任务记录。
   */
  async createTask(input: CreateTaskInput): Promise<TaskRecord> {
    const actor = parseTaskActor(input.actor, 'human');
    const customId = parseCustomTaskId(input.id);
    const title = parseRequiredTitle(input.title);
    const description = parseOptionalLongText(input.description, 'description');
    const status = parseTaskStatus(input.status, 'todo');
    const priority = parseTaskPriority(input.priority, 1);
    const explicitExecutor = parseTaskExecutorOptional(input.executor);
    const explicitPatrol = parseTaskPatrolOptional(input.patrol);
    const humanOnly = parseOptionalBoolean(input.humanOnly, 'humanOnly') ?? false;
    const pinnedEntry = parseOptionalBoolean(input.pinnedEntry, 'pinnedEntry') ?? false;
    const targetAgent = parseOptionalShortText(input.targetAgent, 'targetAgent');
    const links = normalizeNodeLinks(input.links);
    const owner = parseOptionalShortText(input.owner, 'owner');
    const workspace = parseOptionalShortText(input.workspace, 'workspace');
    const sessionId = parseNullableId(input.sessionId, 'sessionId') ?? null;
    const originSessionId = parseNullableId(input.originSessionId, 'originSessionId') ?? null;
    const lockTags = normalizeTagArray(input.lockTags, 'lockTags');
    const tags = normalizeTagArray(input.tags, 'tags');
    const dueAt = parseNullableTimestamp(input.dueAt, 'dueAt') ?? null;
    const remindAt = parseNullableTimestamp(input.remindAt, 'remindAt') ?? null;
    const resultSummary = parseOptionalLongText(input.resultSummary, 'resultSummary');
    const meta = sanitizeTaskMeta(input.meta);

    const { executor, patrol } = resolveConsistentExecutorAndPatrol({
      humanOnly,
      explicitExecutor,
      explicitPatrol,
      fallbackExecutor: 'human',
      fallbackPatrol: 'none',
    });

    //G humanOnly / executor='human' 护栏：严禁 AI 直接创建处于执行中或已完成的人类任务。
    if (actor !== 'human' && (humanOnly || executor === 'human')) {
      if (status === 'doing' || status === 'done') {
        throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止代为创建已执行或已完成的人类专属任务');
      }
    }

    const taskId = customId ?? `tsk_${crypto.randomBytes(6).toString('hex')}`;
    const nowMs = Date.now();
    let completedAt: number | null = null;
    if (status === 'done') {
      completedAt = nowMs;
    }

    let humanOnlyFlag = 0;
    if (humanOnly) {
      humanOnlyFlag = 1;
    }

    let pinnedEntryFlag = 0;
    if (pinnedEntry) {
      pinnedEntryFlag = 1;
    }

    const row: TaskRow = {
      id: taskId,                                        /** 任务主键 ID */
      title,                                             /** 任务标题 */
      description,                                       /** 任务详细描述 */
      status,                                            /** 任务初始状态 */
      priority,                                          /** 优先级（0..3） */
      executor,                                          /** 执行主体 */
      patrol,                                            /** 巡检模式 */
      owner,                                             /** 负责人标识 */
      workspace,                                         /** 关联工作区 */
      sessionId,                                         /** 执行会话 ID */
      originSessionId,                                   /** 源会话 ID */
      lockTagsJson: JSON.stringify(lockTags),            /** 占坑锁 JSON */
      tagsJson: JSON.stringify(tags),                    /** 标签 JSON */
      dueAt,                                             /** 截止时间戳 */
      remindAt,                                          /** 提醒时间戳 */
      humanOnly: humanOnlyFlag,                          /** 人类专属硬锁标志 */
      pinnedEntry: pinnedEntryFlag,                      /** 常驻置顶协同入口卡标志 */
      targetAgent,                                       /** 目标协同中控标识 */
      linksJson: JSON.stringify(links),                  /** 节点网址快链 JSON */
      resultSummary,                                     /** 结果摘要 */
      metaJson: JSON.stringify(meta),                    /** 扩展元数据 JSON */
      createdAt: nowMs,                                  /** 创建时间戳 */
      updatedAt: nowMs,                                  /** 更新时间戳 */
      completedAt,                                       /** 完成时间戳 */
    };

    await this.getDb().transaction(async (tx) => {
      const duplicate = await tx.findOne(schema.tasksTable, { id: taskId });
      if (duplicate !== undefined) {
        throw new TasksError(409, 'DUPLICATE_ID', `任务 ID 已存在：${taskId}`);
      }
      if (status === 'doing' && lockTags.length > 0 && !isTrashedMeta(meta)) {
        await this.assertNoLockConflict(tx, lockTags, taskId);
      }
      await tx.insert(schema.tasksTable, row);
    });

    const createdRecord = toTaskRecord(row);
    this.emitTaskLifecycleEvents('created', createdRecord);
    return createdRecord;
  }

  /**
   * 按全渠道来源引用 `sourceRef` + `dedupeKey` 执行事务级精确幂等入池（遵循 `#762` 零结构迁移与 `#783` 单对象入参）：
   * - 首次出现同一 `dedupeKey` 时原子建卡并写入 `meta_json.dedupeKey` 与 `meta_json.sourceRef`；
   * - 若已命中 `done` 或 `cancelled` 终态（或软删除任务），严格保护不被重放重开，返回 `protectedTerminal: true`；
   * - 若命中未完结任务且载荷无实质变化，幂等返回 `replayed`；有变化则安全原位更新并返回 `updated`。
   * @param input 全渠道任务幂等入池入参对象。
   * @returns 入池结果动作（created/updated/replayed）、去重键、最新任务快照与终态保护标记。
   */
  async upsertTaskBySourceRef(input: UpsertTaskBySourceRefInput): Promise<UpsertTaskBySourceRefResult> {
    const actor = parseTaskActor(input.actor, 'human');
    const explicitDedupeKey = parseOptionalDedupeKey(input.dedupeKey);
    const normalizedSourceRef = normalizeTaskSourceRef(input.sourceRef, explicitDedupeKey !== undefined);
    const dedupeKey = explicitDedupeKey ?? buildCanonicalSourceDedupeKey(normalizedSourceRef);

    const customId = parseCustomTaskId(input.id);
    const title = parseRequiredTitle(input.title);
    const explicitDescription = parseOptionalTextUpdate(input.description, 'description');
    const explicitStatus = parseOptionalStatusUpdate(input.status);
    const explicitPriority = parseOptionalPriorityUpdate(input.priority);
    const explicitExecutor = parseTaskExecutorOptional(input.executor);
    const explicitPatrol = parseTaskPatrolOptional(input.patrol);
    const explicitOwner = parseOptionalShortUpdate(input.owner, 'owner');
    const explicitWorkspace = parseOptionalShortUpdate(input.workspace, 'workspace');
    const explicitSessionId = parseNullableId(input.sessionId, 'sessionId');
    const explicitOriginSessionId = parseNullableId(input.originSessionId, 'originSessionId');
    const explicitLockTags = parseOptionalTagsUpdate(input.lockTags, 'lockTags');
    const explicitTags = parseOptionalTagsUpdate(input.tags, 'tags');
    const explicitDueAt = parseNullableTimestamp(input.dueAt, 'dueAt');
    const explicitRemindAt = parseNullableTimestamp(input.remindAt, 'remindAt');
    const explicitHumanOnly = parseOptionalBoolean(input.humanOnly, 'humanOnly');
    const explicitPinnedEntry = parseOptionalBoolean(input.pinnedEntry, 'pinnedEntry');
    const explicitTargetAgent = parseOptionalShortUpdate(input.targetAgent, 'targetAgent');
    const explicitLinks = parseOptionalLinksUpdate(input.links);
    const explicitResultSummary = parseOptionalTextUpdate(input.resultSummary, 'resultSummary');
    let extraMetaPatch: TaskMeta | undefined;
    if (input.meta !== undefined) {
      extraMetaPatch = sanitizeTaskMeta(input.meta);
    }

    const txOutcome = await this.getDb().transaction(async (tx): Promise<{
      readonly action: 'created' | 'updated' | 'replayed';    /** 事务执行动作类型 */
      readonly protectedTerminal: boolean;                    /** 终态防重开保护标记 */
      readonly previousStatus: TaskStatus;                    /** 更新前原始状态 */
      readonly finalRow: TaskRow;                             /** 最终数据库任务行 */
    }> => {
      const existingRows = await tx.findMany(schema.tasksTable);
      let matchedRow: TaskRow | undefined;
      for (const candidateRow of existingRows) {
        const candidateMeta = parseJsonMeta(candidateRow.metaJson);
        const candidateKey = extractExistingSourceDedupeKey(candidateMeta);
        if (candidateKey === dedupeKey) {
          matchedRow = candidateRow;
          break;
        }
      }

      if (matchedRow === undefined) {
        const createStatus = explicitStatus ?? 'todo';
        const createPriority = explicitPriority ?? 1;
        const createHumanOnly = explicitHumanOnly ?? false;
        const createPinnedEntry = explicitPinnedEntry ?? false;
        const { executor: createExecutor, patrol: createPatrol } = resolveConsistentExecutorAndPatrol({
          humanOnly: createHumanOnly,
          explicitExecutor,
          explicitPatrol,
          fallbackExecutor: 'human',
          fallbackPatrol: 'none',
        });

        //G humanOnly / executor='human' 护栏：严禁 AI 代为创建处于执行中或已完成的人类任务。
        if (actor !== 'human' && (createHumanOnly || createExecutor === 'human')) {
          if (createStatus === 'doing' || createStatus === 'done') {
            throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止代为创建已执行或已完成的人类专属任务');
          }
        }

        const taskId = customId ?? `tsk_${crypto.randomBytes(6).toString('hex')}`;
        const duplicate = await tx.findOne(schema.tasksTable, { id: taskId });
        if (duplicate !== undefined) {
          throw new TasksError(409, 'DUPLICATE_ID', `任务 ID 已存在：${taskId}`);
        }

        const createLockTags = explicitLockTags ?? [];
        const createTags = explicitTags ?? [];
        const createLinks = explicitLinks ?? [];
        const createMeta: TaskMeta = {
          ...(extraMetaPatch ?? {}),
          dedupeKey,
          sourceRef: normalizedSourceRef,
        };
        if (createStatus === 'doing' && createLockTags.length > 0 && !isTrashedMeta(createMeta)) {
          await this.assertNoLockConflict(tx, createLockTags, taskId);
        }

        const nowMs = Date.now();
        let completedAt: number | null = null;
        if (createStatus === 'done') {
          completedAt = nowMs;
        }
        let humanOnlyFlag = 0;
        if (createHumanOnly) {
          humanOnlyFlag = 1;
        }
        let pinnedEntryFlag = 0;
        if (createPinnedEntry) {
          pinnedEntryFlag = 1;
        }

        const insertedRow: TaskRow = {
          id: taskId,
          title,
          description: explicitDescription ?? '',
          status: createStatus,
          priority: createPriority,
          executor: createExecutor,
          patrol: createPatrol,
          owner: explicitOwner ?? '',
          workspace: explicitWorkspace ?? '',
          sessionId: explicitSessionId ?? null,
          originSessionId: explicitOriginSessionId ?? null,
          lockTagsJson: JSON.stringify(createLockTags),
          tagsJson: JSON.stringify(createTags),
          dueAt: explicitDueAt ?? null,
          remindAt: explicitRemindAt ?? null,
          humanOnly: humanOnlyFlag,
          pinnedEntry: pinnedEntryFlag,
          targetAgent: explicitTargetAgent ?? '',
          linksJson: JSON.stringify(createLinks),
          resultSummary: explicitResultSummary ?? '',
          metaJson: JSON.stringify(createMeta),
          createdAt: nowMs,
          updatedAt: nowMs,
          completedAt,
        };
        await tx.insert(schema.tasksTable, insertedRow);
        return {
          action: 'created',
          protectedTerminal: false,
          previousStatus: createStatus,
          finalRow: insertedRow,
        };
      }

      const existingRecord = toTaskRecord(matchedRow);

      //G 终态防重开保护：已 done、cancelled 或软删除任务严禁因重复渠道事件重新打开或改写。
      if (
        existingRecord.status === 'done'
        || existingRecord.status === 'cancelled'
        || isTrashedTaskRecord(existingRecord)
      ) {
        return {
          action: 'replayed',
          protectedTerminal: true,
          previousStatus: existingRecord.status,
          finalRow: matchedRow,
        };
      }

      //G humanOnly 与 executor='human' 硬守卫：非人类主体的源事件不可越权操控人类任务。
      if (actor !== 'human') {
        if (existingRecord.humanOnly) {
          throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'humanOnly 个人任务严禁 AI 或渠道事件修改');
        }
        if (existingRecord.executor === 'human') {
          const touchesExecution =
            explicitStatus === 'doing'
            || explicitStatus === 'done'
            || explicitStatus === 'cancelled'
            || explicitExecutor !== undefined
            || explicitPatrol !== undefined
            || explicitHumanOnly !== undefined
            || explicitSessionId !== undefined;
          if (touchesExecution) {
            throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'executor=human 的人类任务严禁 AI 代理执行、取消或代点完成');
          }
        }
      }

      const nextHumanOnly = explicitHumanOnly ?? existingRecord.humanOnly;
      const { executor: nextExecutor, patrol: nextPatrol } = resolveConsistentExecutorAndPatrol({
        humanOnly: nextHumanOnly,
        explicitExecutor,
        explicitPatrol,
        fallbackExecutor: existingRecord.executor,
        fallbackPatrol: existingRecord.patrol,
      });
      const nextStatus = explicitStatus ?? existingRecord.status;
      if (actor !== 'human' && (nextHumanOnly || nextExecutor === 'human')) {
        if (nextStatus === 'doing' || nextStatus === 'done') {
          throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止将任务设为人类专属态并直接置为 doing/done');
        }
      }

      const nextLockTags = explicitLockTags ?? [...existingRecord.lockTags];
      const nextTags = explicitTags ?? [...existingRecord.tags];
      const nextLinks = explicitLinks ?? [...existingRecord.links];
      const nextMeta: TaskMeta = {
        ...existingRecord.meta,
        ...(extraMetaPatch ?? {}),
        dedupeKey,
        sourceRef: normalizedSourceRef,
      };
      if (nextStatus === 'doing' && nextLockTags.length > 0 && !isTrashedMeta(nextMeta)) {
        await this.assertNoLockConflict(tx, nextLockTags, existingRecord.id);
      }

      let humanOnlyFlag = 0;
      if (nextHumanOnly) {
        humanOnlyFlag = 1;
      }
      const nextPinnedEntry = explicitPinnedEntry ?? existingRecord.pinnedEntry;
      let pinnedEntryFlag = 0;
      if (nextPinnedEntry) {
        pinnedEntryFlag = 1;
      }

      const nextDescription = explicitDescription ?? existingRecord.description;
      const nextPriority = explicitPriority ?? existingRecord.priority;
      const nextOwner = explicitOwner ?? existingRecord.owner;
      const nextWorkspace = explicitWorkspace ?? existingRecord.workspace;
      let nextSessionId = existingRecord.sessionId;
      if (explicitSessionId !== undefined) {
        nextSessionId = explicitSessionId;
      }
      let nextOriginSessionId = existingRecord.originSessionId;
      if (explicitOriginSessionId !== undefined) {
        nextOriginSessionId = explicitOriginSessionId;
      }
      let nextDueAt = existingRecord.dueAt;
      if (explicitDueAt !== undefined) {
        nextDueAt = explicitDueAt;
      }
      let nextRemindAt = existingRecord.remindAt;
      if (explicitRemindAt !== undefined) {
        nextRemindAt = explicitRemindAt;
      }
      const nextTargetAgent = explicitTargetAgent ?? existingRecord.targetAgent;
      const nextResultSummary = explicitResultSummary ?? existingRecord.resultSummary;

      const nextLockTagsJson = JSON.stringify(nextLockTags);
      const nextTagsJson = JSON.stringify(nextTags);
      const nextLinksJson = JSON.stringify(nextLinks);
      const nextMetaJson = JSON.stringify(nextMeta);

      const hasFieldMutation =
        title !== existingRecord.title
        || nextDescription !== existingRecord.description
        || nextStatus !== existingRecord.status
        || nextPriority !== existingRecord.priority
        || nextExecutor !== existingRecord.executor
        || nextPatrol !== existingRecord.patrol
        || nextOwner !== existingRecord.owner
        || nextWorkspace !== existingRecord.workspace
        || nextSessionId !== existingRecord.sessionId
        || nextOriginSessionId !== existingRecord.originSessionId
        || nextLockTagsJson !== matchedRow.lockTagsJson
        || nextTagsJson !== matchedRow.tagsJson
        || nextDueAt !== existingRecord.dueAt
        || nextRemindAt !== existingRecord.remindAt
        || humanOnlyFlag !== matchedRow.humanOnly
        || pinnedEntryFlag !== matchedRow.pinnedEntry
        || nextTargetAgent !== existingRecord.targetAgent
        || nextLinksJson !== matchedRow.linksJson
        || nextResultSummary !== existingRecord.resultSummary
        || nextMetaJson !== matchedRow.metaJson;

      if (!hasFieldMutation) {
        return {
          action: 'replayed',
          protectedTerminal: false,
          previousStatus: existingRecord.status,
          finalRow: matchedRow,
        };
      }

      const nowMs = Date.now();
      let nextCompletedAt = existingRecord.completedAt;
      if (nextStatus === 'done') {
        nextCompletedAt = nowMs;
      }

      const updatedRow: TaskRow = {
        id: existingRecord.id,
        title,
        description: nextDescription,
        status: nextStatus,
        priority: nextPriority,
        executor: nextExecutor,
        patrol: nextPatrol,
        owner: nextOwner,
        workspace: nextWorkspace,
        sessionId: nextSessionId,
        originSessionId: nextOriginSessionId,
        lockTagsJson: nextLockTagsJson,
        tagsJson: nextTagsJson,
        dueAt: nextDueAt,
        remindAt: nextRemindAt,
        humanOnly: humanOnlyFlag,
        pinnedEntry: pinnedEntryFlag,
        targetAgent: nextTargetAgent,
        linksJson: nextLinksJson,
        resultSummary: nextResultSummary,
        metaJson: nextMetaJson,
        createdAt: existingRecord.createdAt,
        updatedAt: nowMs,
        completedAt: nextCompletedAt,
      };
      await tx.updateWhere(schema.tasksTable, updatedRow, { id: existingRecord.id });
      return {
        action: 'updated',
        protectedTerminal: false,
        previousStatus: existingRecord.status,
        finalRow: updatedRow,
      };
    });

    const finalRecord = toTaskRecord(txOutcome.finalRow);
    if (txOutcome.action === 'created') {
      this.emitTaskLifecycleEvents('created', finalRecord);
    }
    if (txOutcome.action === 'updated') {
      this.emitTaskLifecycleEvents('updated', finalRecord, txOutcome.previousStatus);
    }
    return {
      action: txOutcome.action,
      dedupeKey,
      task: finalRecord,
      protectedTerminal: txOutcome.protectedTerminal,
    };
  }

  /**
   * 按 ID 查询单条任务记录（单对象入参 `#783`）。
   * @param input 含任务 ID 的查询对象。
   * @returns 匹配任务记录，不存在返回 undefined。
   */
  async getTask(input: GetTaskInput): Promise<TaskRecord | undefined> {
    const cleanId = parseRequiredIdValue(input.id);
    const row = await this.getDb().findOne(schema.tasksTable, { id: cleanId });
    if (row === undefined) return undefined;

    return toTaskRecord(row);
  }

  /**
   * 多维查询统一任务列表（单对象入参 `#783`），支持 executor、status、patrol、workspace、owner、query 等过滤。
   * @param input 可选多维筛选参数对象。
   * @returns 按优先级升序与更新时间降序排列的任务记录数组。
   */
  async listTasks(input: ListTasksInput = {}): Promise<TaskRecord[]> {
    const dbWhere: MutableTaskWhere = {};
    if (input.executor !== undefined) {
      dbWhere.executor = parseTaskExecutor(input.executor);
    }
    if (typeof input.status === 'string') {
      dbWhere.status = parseTaskStatus(input.status);
    }
    if (typeof input.patrol === 'string') {
      dbWhere.patrol = parseTaskPatrol(input.patrol);
    }
    if (input.workspace !== undefined) {
      dbWhere.workspace = input.workspace.trim();
    }
    if (input.owner !== undefined) {
      dbWhere.owner = input.owner.trim();
    }
    if (input.humanOnly !== undefined) {
      let humanFlag = 0;
      if (input.humanOnly) {
        humanFlag = 1;
      }
      dbWhere.humanOnly = humanFlag;
    }
    if (input.pinnedEntry !== undefined) {
      let pinnedFlag = 0;
      if (input.pinnedEntry) {
        pinnedFlag = 1;
      }
      dbWhere.pinnedEntry = pinnedFlag;
    }
    if (input.targetAgent !== undefined) {
      dbWhere.targetAgent = input.targetAgent.trim();
    }

    const rows = await this.getDb().findMany(schema.tasksTable, {
      where: dbWhere,
      orderBy: 'priority',
      orderDir: 'asc',
    });

    const matched: TaskRecord[] = [];
    for (const row of rows) {
      const record = toTaskRecord(row);
      if (matchesListFilter(record, input)) {
        matched.push(record);
      }
    }

    //M 优先把 pinnedEntry=true 的常驻入口卡排在前面，再按状态、优先级与更新时间排序。
    matched.sort((taskA, taskB) => {
      if (taskA.pinnedEntry !== taskB.pinnedEntry) {
        if (taskA.pinnedEntry) return -1;

        return 1;
      }

      const statusDiff = TASK_STATUS_ORDER[taskA.status] - TASK_STATUS_ORDER[taskB.status];
      if (statusDiff !== 0) return statusDiff;

      const prioDiff = taskA.priority - taskB.priority;
      if (prioDiff !== 0) return prioDiff;

      return taskB.updatedAt - taskA.updatedAt;
    });

    if (input.limit !== undefined && Number.isInteger(input.limit) && input.limit > 0) {
      return matched.slice(0, input.limit);
    }
    return matched;
  }

  /**
   * 更新任务字段或状态（单对象入参 `#783`）：强制执行 humanOnly 护栏与 409 lockTags 冲突检查。
   * @param input 任务局部更新参数对象。
   * @returns 更新落库后的任务记录。
   */
  async updateTask(input: UpdateTaskInput): Promise<TaskRecord> {
    const cleanId = parseRequiredIdValue(input.id);
    const actor = parseTaskActor(input.actor, 'human');

    const title = parseOptionalTitleUpdate(input.title);
    const description = parseOptionalTextUpdate(input.description, 'description');
    const nextStatusInput = parseOptionalStatusUpdate(input.status);
    const nextPriorityInput = parseOptionalPriorityUpdate(input.priority);
    const nextExecutorInput = parseTaskExecutorOptional(input.executor);
    const nextPatrolInput = parseTaskPatrolOptional(input.patrol);
    const nextOwnerInput = parseOptionalShortUpdate(input.owner, 'owner');
    const nextWorkspaceInput = parseOptionalShortUpdate(input.workspace, 'workspace');
    const nextSessionIdInput = parseNullableId(input.sessionId, 'sessionId');
    const nextOriginSessionIdInput = parseNullableId(input.originSessionId, 'originSessionId');
    const nextLockTagsInput = parseOptionalTagsUpdate(input.lockTags, 'lockTags');
    const nextTagsInput = parseOptionalTagsUpdate(input.tags, 'tags');
    const nextDueAtInput = parseNullableTimestamp(input.dueAt, 'dueAt');
    const nextRemindAtInput = parseNullableTimestamp(input.remindAt, 'remindAt');
    const nextHumanOnlyInput = parseOptionalBoolean(input.humanOnly, 'humanOnly');
    const nextPinnedEntryInput = parseOptionalBoolean(input.pinnedEntry, 'pinnedEntry');
    const nextTargetAgentInput = parseOptionalShortUpdate(input.targetAgent, 'targetAgent');
    const nextLinksInput = parseOptionalLinksUpdate(input.links);
    const nextSummaryInput = parseOptionalTextUpdate(input.resultSummary, 'resultSummary');
    const nextCompletedAtInput = parseNullableTimestamp(input.completedAt, 'completedAt');
    let metaPatch: TaskMeta | undefined;
    if (input.meta !== undefined) {
      metaPatch = sanitizeTaskMeta(input.meta);
    }

    let previousStatus: TaskStatus = 'todo';
    let updatedRow!: TaskRow;

    await this.getDb().transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.tasksTable, { id: cleanId });
      if (existingRow === undefined) {
        throw new TasksError(404, 'TASK_NOT_FOUND', `任务不存在：${cleanId}`);
      }

      const existingRecord = toTaskRecord(existingRow);
      previousStatus = existingRecord.status;

      //G humanOnly 与 executor='human' 硬守卫：严禁 AI / 自动巡检修改或勾选人类专属任务。
      if (actor !== 'human') {
        if (existingRecord.humanOnly) {
          throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'humanOnly 个人任务严禁 AI 或自动巡检修改与勾选');
        }
        if (existingRecord.executor === 'human') {
          const touchesExecution =
            nextStatusInput === 'doing'
            || nextStatusInput === 'done'
            || nextStatusInput === 'cancelled'
            || nextExecutorInput !== undefined
            || nextPatrolInput !== undefined
            || nextHumanOnlyInput !== undefined
            || nextSessionIdInput !== undefined;
          if (touchesExecution) {
            throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'executor=human 的人类任务严禁 AI 代理执行、取消或代点完成');
          }
        }
      }

      const nextHumanOnly = nextHumanOnlyInput ?? existingRecord.humanOnly;
      const { executor: nextExecutor, patrol: nextPatrol } = resolveConsistentExecutorAndPatrol({
        humanOnly: nextHumanOnly,
        explicitExecutor: nextExecutorInput,
        explicitPatrol: nextPatrolInput,
        fallbackExecutor: existingRecord.executor,
        fallbackPatrol: existingRecord.patrol,
      });

      const nextStatus = nextStatusInput ?? existingRecord.status;
      if (actor !== 'human' && (nextHumanOnly || nextExecutor === 'human')) {
        if (nextStatus === 'doing' || nextStatus === 'done') {
          throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止将任务设为人类专属态并直接置为 doing/done');
        }
      }

      const nextLockTags = nextLockTagsInput ?? [...existingRecord.lockTags];
      const nextTags = nextTagsInput ?? [...existingRecord.tags];
      let nextMeta = existingRecord.meta;
      if (metaPatch !== undefined) {
        nextMeta = { ...existingRecord.meta, ...metaPatch };
      }

      if (nextStatus === 'doing' && nextLockTags.length > 0 && !isTrashedMeta(nextMeta)) {
        await this.assertNoLockConflict(tx, nextLockTags, cleanId);
      }

      const nowMs = Date.now();
      let nextCompletedAt = existingRecord.completedAt;
      if (nextCompletedAtInput !== undefined) {
        nextCompletedAt = nextCompletedAtInput;
      }
      if (nextCompletedAtInput === undefined && nextStatus === 'done' && existingRecord.status !== 'done') {
        nextCompletedAt = nowMs;
      }
      if (nextCompletedAtInput === undefined && nextStatus !== 'done' && existingRecord.status === 'done') {
        nextCompletedAt = null;
      }

      let humanOnlyFlag = 0;
      if (nextHumanOnly) {
        humanOnlyFlag = 1;
      }

      const nextPinnedEntry = nextPinnedEntryInput ?? existingRecord.pinnedEntry;
      let pinnedEntryFlag = 0;
      if (nextPinnedEntry) {
        pinnedEntryFlag = 1;
      }
      const nextTargetAgent = nextTargetAgentInput ?? existingRecord.targetAgent;
      const nextLinks = nextLinksInput ?? existingRecord.links;

      let nextSessionId = existingRecord.sessionId;
      if (nextSessionIdInput !== undefined) {
        nextSessionId = nextSessionIdInput;
      }
      let nextOriginSessionId = existingRecord.originSessionId;
      if (nextOriginSessionIdInput !== undefined) {
        nextOriginSessionId = nextOriginSessionIdInput;
      }
      let nextDueAt = existingRecord.dueAt;
      if (nextDueAtInput !== undefined) {
        nextDueAt = nextDueAtInput;
      }
      let nextRemindAt = existingRecord.remindAt;
      if (nextRemindAtInput !== undefined) {
        nextRemindAt = nextRemindAtInput;
      }

      updatedRow = {
        id: cleanId,                                                           /** 任务主键 ID */
        title: title ?? existingRecord.title,                                  /** 更新后标题 */
        description: description ?? existingRecord.description,                /** 更新后描述 */
        status: nextStatus,                                                    /** 更新后状态 */
        priority: nextPriorityInput ?? existingRecord.priority,                /** 更新后优先级 */
        executor: nextExecutor,                                                /** 更新后执行主体 */
        patrol: nextPatrol,                                                    /** 更新后巡检策略 */
        owner: nextOwnerInput ?? existingRecord.owner,                         /** 更新后负责人 */
        workspace: nextWorkspaceInput ?? existingRecord.workspace,             /** 更新后工作区 */
        sessionId: nextSessionId,                                              /** 更新后执行会话 ID */
        originSessionId: nextOriginSessionId,                                  /** 更新后源会话 ID */
        lockTagsJson: JSON.stringify(nextLockTags),                            /** 更新后占坑锁 JSON */
        tagsJson: JSON.stringify(nextTags),                                    /** 更新后标签 JSON */
        dueAt: nextDueAt,                                                      /** 更新后截止时间戳 */
        remindAt: nextRemindAt,                                                /** 更新后提醒时间戳 */
        humanOnly: humanOnlyFlag,                                              /** 更新后人类硬锁标志 */
        pinnedEntry: pinnedEntryFlag,                                          /** 更新后常驻置顶入口卡标志 */
        targetAgent: nextTargetAgent,                                          /** 更新后目标协同中控标识 */
        linksJson: JSON.stringify(nextLinks),                                  /** 更新后节点网址快链 JSON */
        resultSummary: nextSummaryInput ?? existingRecord.resultSummary,       /** 更新后结果摘要 */
        metaJson: JSON.stringify(nextMeta),                                    /** 更新后元数据 JSON */
        createdAt: existingRecord.createdAt,                                   /** 保留原始创建时间 */
        updatedAt: nowMs,                                                      /** 刷新更新时间 */
        completedAt: nextCompletedAt,                                          /** 更新后完成时间 */
      };

      await tx.updateWhere(schema.tasksTable, updatedRow, { id: cleanId });
    });

    const updatedRecord = toTaskRecord(updatedRow);
    this.emitTaskLifecycleEvents('updated', updatedRecord, previousStatus);
    return updatedRecord;
  }

  /**
   * 删除指定任务记录（单对象入参 `#783`）。
   * @param input 含任务 ID 与调用主体的删除入参。
   * @returns 删除结果回执。
   */
  async deleteTask(input: DeleteTaskInput): Promise<{ readonly deleted: true; readonly id: string }> {
    const cleanId = parseRequiredIdValue(input.id);
    const actor = parseTaskActor(input.actor, 'human');

    await this.getDb().transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.tasksTable, { id: cleanId });
      if (existingRow === undefined) {
        throw new TasksError(404, 'TASK_NOT_FOUND', `任务不存在：${cleanId}`);
      }

      const existingRecord = toTaskRecord(existingRow);
      if (actor !== 'human' && (existingRecord.humanOnly || existingRecord.executor === 'human')) {
        throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止删除人类专属任务');
      }

      await tx.execute('DELETE FROM `tasks` WHERE `id` = ?', [cleanId]);
    });

    this.ctx.emit('task/deleted', cleanId);
    return { deleted: true, id: cleanId };
  }

  /**
   * 在单个数据库事务内原子追加一条跟帖回复至 `meta_json.replies`（单对象入参 `#783`），
   * 彻底根治并发跟帖互相覆盖的问题。
   * @param input 跟帖追加参数对象（含 id、content、可选 author 与 role）。
   * @returns 更新后的最新任务记录与本次追加的跟帖条目。
   */
  async appendReply(input: AppendTaskReplyInput): Promise<AppendTaskReplyResult> {
    const cleanId = parseRequiredIdValue(input.id);
    const cleanContent = parseRequiredReplyContent(input.content);
    const role = parseTaskReplyRole(input.role, 'human');
    let author = parseOptionalShortText(input.author, 'author', MAX_REPLY_AUTHOR_CHARS);
    if (author.length === 0) {
      author = role;
    }

    let previousStatus: TaskStatus = 'todo';
    let updatedRow!: TaskRow;
    let createdReply!: TaskReplyItem;

    await this.getDb().transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.tasksTable, { id: cleanId });
      if (existingRow === undefined) {
        throw new TasksError(404, 'TASK_NOT_FOUND', `任务不存在：${cleanId}`);
      }

      const existingRecord = toTaskRecord(existingRow);
      previousStatus = existingRecord.status;

      const existingMeta = parseJsonMeta(existingRow.metaJson);
      const existingReplies = parseStoredReplies(existingMeta.replies);
      const nowMs = Date.now();
      createdReply = {
        id: `rep_${String(nowMs)}_${crypto.randomBytes(4).toString('hex')}`,    /** 跟帖唯一主键 ID */
        author,                                                                 /** 发言人显示名或节点标识 */
        role,                                                                   /** 发言角色（boss / human / bot） */
        content: cleanContent,                                                  /** 跟帖正文内容 */
        createdAt: nowMs,                                                       /** 跟帖创建毫秒时间戳 */
      };

      const nextMeta: TaskMeta = {
        ...existingMeta,
        replies: [...existingReplies, createdReply],
      };

      updatedRow = {
        ...existingRow,
        metaJson: JSON.stringify(nextMeta),    /** 原子追加后的扩展元数据 JSON */
        updatedAt: nowMs,                      /** 刷新任务最近更新时间戳 */
      };
      await tx.updateWhere(schema.tasksTable, updatedRow, { id: cleanId });
    });

    const updatedRecord = toTaskRecord(updatedRow);
    this.emitTaskLifecycleEvents('updated', updatedRecord, previousStatus);
    return {
      task: updatedRecord,     /** 更新后的完整任务记录 */
      reply: createdReply,     /** 本次追加生成的跟帖条目 */
    };
  }

  /**
   * 导出全量干净 JSON 任务快照（单对象入参 `#783`），递归脱敏任何潜在敏感凭证供老板一键本地留底。
   * @param input 可选导出配置（默认包含全部未清理与软删除任务）。
   * @returns 含 exportedAt、version、count、tasks 的标准快照对象。
   */
  async exportTasksSnapshot(input: ExportTasksSnapshotInput = {}): Promise<ExportTasksSnapshot> {
    const includeTrashed = input.includeTrashed !== false;
    const allTasks = await this.listTasks({ includeTrashed });
    //G SEC-02：导出前对任务记录执行递归敏感字段脱敏，杜绝 meta 中意外残留凭证外泄。
    const sanitizedTasks = allTasks.map((taskItem) => security.maskSecretKeys(taskItem) as TaskRecord);

    return {
      exportedAt: Date.now(),                  /** 快照导出毫秒时间戳 */
      version: schema.TASKS_SCHEMA_VERSION,    /** 任务表结构版本号 */
      count: sanitizedTasks.length,            /** 快照内任务总条数 */
      tasks: sanitizedTasks,                   /** 全量干净任务记录数组 */
    };
  }

  /**
   * 认领并占用任务（单对象入参 `#783`）：
   * 强制拦死 `humanOnly` / `executor='human'` 越权认领，并在事务内校验 409 `lockTags` 互斥锁防双中控撞车。
   * @param input 任务认领入参对象。
   * @returns 切入 `doing` 并持锁后的最新任务记录。
   */
  async claimTask(input: ClaimTaskInput): Promise<TaskRecord> {
    const cleanId = parseRequiredIdValue(input.id);
    const actor = parseTaskActor(input.actor, 'bot');
    const nextOwner = parseOptionalShortText(input.owner, 'owner');
    const nextSessionId = parseNullableId(input.sessionId, 'sessionId');
    const nextOriginSessionId = parseNullableId(input.originSessionId, 'originSessionId');
    const extraLockTags = normalizeTagArray(input.lockTags, 'lockTags');

    let previousStatus: TaskStatus = 'todo';
    let claimedRow!: TaskRow;

    await this.getDb().transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.tasksTable, { id: cleanId });
      if (existingRow === undefined) {
        throw new TasksError(404, 'TASK_NOT_FOUND', `任务不存在：${cleanId}`);
      }

      const existing = toTaskRecord(existingRow);
      previousStatus = existing.status;

      //G humanOnly 任务严禁通过认领通道派发；executor='human' 严禁 bot/patrol 越权认领。
      if (existing.humanOnly) {
        throw new TasksError(403, 'HUMAN_ONLY_GUARD', `任务 ${cleanId} 为 humanOnly 人类专属待办，严禁 AI 认领执行`);
      }
      if (actor !== 'human' && existing.executor === 'human') {
        throw new TasksError(403, 'HUMAN_ONLY_GUARD', `任务 ${cleanId} 的 executor 为 human，严禁 AI 认领执行`);
      }

      if (existing.status === 'done' || existing.status === 'cancelled') {
        throw new TasksError(409, 'INVALID_TASK_STATE', `任务 ${cleanId} 已处于终态 ${existing.status}，无法认领`);
      }

      if (existing.status === 'doing') {
        const ownerMismatch = existing.owner.length > 0 && nextOwner.length > 0 && existing.owner !== nextOwner;
        const sessionMismatch =
          existing.sessionId !== null
          && nextSessionId !== undefined
          && nextSessionId !== null
          && existing.sessionId !== nextSessionId;
        const anonymousSteal = nextOwner.length === 0 && (nextSessionId === undefined || nextSessionId === null);
        if (ownerMismatch || sessionMismatch || anonymousSteal) {
          throw new TasksError(409, 'TASK_ALREADY_CLAIMED', `任务 ${cleanId} 已被 ${existing.owner || '其他节点'} 认领`);
        }
      }

      //M 合并已有锁标签与认领附加锁标签，确保预先声明的资源锁不被绕过。
      const mergedLockTags = normalizeTagArray([...existing.lockTags, ...extraLockTags], 'lockTags');
      if (mergedLockTags.length > 0 && !isTrashedMeta(existing.meta)) {
        await this.assertNoLockConflict(tx, mergedLockTags, cleanId);
      }

      const nowMs = Date.now();
      let resolvedOwner = existing.owner;
      if (nextOwner.length > 0) {
        resolvedOwner = nextOwner;
      }
      let resolvedSessionId = existing.sessionId;
      if (nextSessionId !== undefined) {
        resolvedSessionId = nextSessionId;
      }
      let resolvedOriginSessionId = existing.originSessionId;
      if (nextOriginSessionId !== undefined) {
        resolvedOriginSessionId = nextOriginSessionId;
      }

      claimedRow = {
        ...existingRow,
        status: 'doing',                                    /** 认领成功切入执行中 */
        owner: resolvedOwner,                               /** 记录认领人或节点 */
        sessionId: resolvedSessionId,                       /** 绑定执行会话 ID */
        originSessionId: resolvedOriginSessionId,           /** 保留或更新源会话 ID */
        lockTagsJson: JSON.stringify(mergedLockTags),       /** 生效中的占坑互斥锁 */
        updatedAt: nowMs,                                   /** 刷新更新时间 */
      };
      await tx.updateWhere(schema.tasksTable, claimedRow, { id: cleanId });
    });

    const claimedRecord = toTaskRecord(claimedRow);
    this.emitTaskLifecycleEvents('updated', claimedRecord, previousStatus);
    return claimedRecord;
  }

  /**
   * 释放任务占用的互斥锁（单对象入参 `#783`）：
   * 支持仅摘除指定 lockTags，或在未指定 lockTags 时将 doing 任务切回 todo/目标状态以释放坑位。
   * @param input 释放锁入参对象。
   * @returns 更新后的任务记录。
   */
  async releaseLock(input: ReleaseLockInput): Promise<TaskRecord> {
    const cleanId = parseRequiredIdValue(input.id);
    const actor = parseTaskActor(input.actor, 'human');
    const tagsToRelease = parseOptionalTagsUpdate(input.lockTags, 'lockTags');
    let explicitNextStatus: Exclude<TaskStatus, 'doing'> | undefined;
    if (input.nextStatus !== undefined) {
      const parsedNext = parseTaskStatus(input.nextStatus);
      if (parsedNext === 'doing') {
        throw new TasksError(400, 'BAD_INPUT', 'releaseLock 的 nextStatus 不能为 doing');
      }
      explicitNextStatus = parsedNext;
    }
    const nextSummary = parseOptionalTextUpdate(input.resultSummary, 'resultSummary');

    let previousStatus: TaskStatus = 'todo';
    let updatedRow!: TaskRow;

    await this.getDb().transaction(async (tx) => {
      const existingRow = await tx.findOne(schema.tasksTable, { id: cleanId });
      if (existingRow === undefined) {
        throw new TasksError(404, 'TASK_NOT_FOUND', `任务不存在：${cleanId}`);
      }

      const existing = toTaskRecord(existingRow);
      previousStatus = existing.status;

      if (actor !== 'human' && (existing.humanOnly || existing.executor === 'human')) {
        throw new TasksError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止操作人类专属任务的锁或状态');
      }

      let nextLockTags = [...existing.lockTags];
      if (tagsToRelease !== undefined) {
        const releaseSet = new Set(tagsToRelease);
        nextLockTags = nextLockTags.filter((tagEntry) => !releaseSet.has(tagEntry));
      }

      let nextStatus: TaskStatus = existing.status;
      if (explicitNextStatus !== undefined) {
        nextStatus = explicitNextStatus;
      }
      if (explicitNextStatus === undefined && tagsToRelease === undefined && existing.status === 'doing') {
        nextStatus = 'todo';
      }

      const nowMs = Date.now();
      let nextCompletedAt = existing.completedAt;
      if (nextStatus === 'done' && existing.status !== 'done') {
        nextCompletedAt = nowMs;
      }
      if (nextStatus !== 'done' && existing.status === 'done') {
        nextCompletedAt = null;
      }

      updatedRow = {
        ...existingRow,
        status: nextStatus,                                         /** 释放后的状态 */
        lockTagsJson: JSON.stringify(nextLockTags),                 /** 剩余互斥锁列表 */
        resultSummary: nextSummary ?? existing.resultSummary,       /** 可选结果摘要 */
        updatedAt: nowMs,                                           /** 更新时间戳 */
        completedAt: nextCompletedAt,                               /** 完成时间戳 */
      };
      await tx.updateWhere(schema.tasksTable, updatedRow, { id: cleanId });
    });

    const releasedRecord = toTaskRecord(updatedRow);
    this.emitTaskLifecycleEvents('updated', releasedRecord, previousStatus);
    return releasedRecord;
  }

  /**
   * 零 Token 纯代码数据库巡检预筛（单对象入参 `#783`）：
   * 只读查询 `executor = 'bot'`、`human_only = 0`、`patrol IN ('watch', 'auto')` 且处于待处理状态的任务，
   * 绝不调用模型、绝不写流水表，严守 `P0-4` 零 Token 过滤与零空跑污染铁律。
   * @param input 可选巡检时间基准、工作区与模式筛选参数。
   * @returns 满足巡检条件的候选任务列表（按优先级与到期紧迫度排序）。
   */
  async findDuePatrolCandidates(input: FindDuePatrolCandidatesInput = {}): Promise<TaskRecord[]> {
    const nowMs = input.nowMs ?? Date.now();
    const allowedModes = new Set<'watch' | 'auto'>(input.patrolModes ?? ['watch', 'auto']);
    const allowedStatuses = new Set<TaskStatus>(input.statuses ?? DEFAULT_PATROL_STATUSES);
    const wsFilter = input.workspace?.trim();
    const ownerFilter = input.owner?.trim();

    const dbWhere: MutableTaskWhere = {
      executor: 'bot',
      humanOnly: 0,
    };
    if (wsFilter !== undefined && wsFilter.length > 0) {
      dbWhere.workspace = wsFilter;
    }
    if (ownerFilter !== undefined && ownerFilter.length > 0) {
      dbWhere.owner = ownerFilter;
    }

    const botRows = await this.getDb().findMany(schema.tasksTable, {
      where: dbWhere,
      orderBy: 'priority',
      orderDir: 'asc',
    });

    const candidates: TaskRecord[] = [];
    for (const row of botRows) {
      const record = toTaskRecord(row);
      //G 双重硬过滤：绝不放行任何 humanOnly 或非 bot 任务进入巡检候选集。
      if (record.humanOnly || record.executor !== 'bot' || isTrashedTaskRecord(record)) {
        continue;
      }
      if (record.patrol === 'none' || !allowedModes.has(record.patrol)) {
        continue;
      }
      if (!allowedStatuses.has(record.status)) {
        continue;
      }
      if (input.includeNotYetDue !== true && record.remindAt !== null && record.remindAt > nowMs) {
        continue;
      }
      if (input.onlyPastDue === true) {
        const remindDue = record.remindAt !== null && record.remindAt <= nowMs;
        const deadlineDue = record.dueAt !== null && record.dueAt <= nowMs;
        if (!remindDue && !deadlineDue) {
          continue;
        }
      }
      candidates.push(record);
    }

    candidates.sort((taskA, taskB) => {
      const prioDiff = taskA.priority - taskB.priority;
      if (prioDiff !== 0) return prioDiff;

      const dueA = taskA.remindAt ?? taskA.dueAt ?? Number.MAX_SAFE_INTEGER;
      const dueB = taskB.remindAt ?? taskB.dueAt ?? Number.MAX_SAFE_INTEGER;
      if (dueA !== dueB) return dueA - dueB;

      return taskA.createdAt - taskB.createdAt;
    });

    if (input.limit !== undefined && Number.isInteger(input.limit) && input.limit > 0) {
      return candidates.slice(0, input.limit);
    }
    return candidates;
  }

  /**
   * 一次性无损导入 v0.7 `control-plane-tasks.json` 快照（单对象入参 `#783`）：
   * 支持传入已解析 JSON 或只读文件路径，默认幂等跳过已存在任务 ID（绝不修改源文件）。
   * @param input 导入来源与幂等覆盖开关。
   * @returns 详细导入计数与 ID 明细。
   */
  async importControlPlaneJson(input: ImportControlPlaneInput): Promise<ImportControlPlaneResult> {
    let payload: unknown = input.data ?? input.snapshot;
    if (payload === undefined && typeof input.filePath === 'string') {
      const safePath = resolveSafeImportFilePath(input.filePath);
      if (!fs.existsSync(safePath)) {
        throw new TasksError(404, 'FILE_NOT_FOUND', `找不到待导入的 JSON 文件：${safePath}`);
      }
      const rawText = fs.readFileSync(safePath, 'utf8');
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new TasksError(400, 'BAD_INPUT', '待导入文件不是合法 JSON');
      }
    }

    let rawTasksArray: unknown[] | undefined;
    if (Array.isArray(payload)) {
      rawTasksArray = payload;
    }
    if (rawTasksArray === undefined) {
      if (!checks.isRecord(payload) || !Array.isArray(payload.tasks)) {
        throw new TasksError(400, 'BAD_INPUT', '导入数据必须为包含 tasks 数组的 control-plane-tasks.json 结构');
      }
      rawTasksArray = payload.tasks;
    }

    const overwriteExisting = input.overwriteExisting === true;
    const dedupedById = new Map<string, TaskRow>();
    let invalidCount = 0;
    for (const rawEntry of rawTasksArray) {
      const convertedRow = convertLegacyControlTaskToRow(rawEntry);
      if (convertedRow === undefined) {
        invalidCount += 1;
        continue;
      }
      dedupedById.set(convertedRow.id, convertedRow);
    }

    const importedIds: string[] = [];
    const skippedIds: string[] = [];
    let updatedCount = 0;

    await this.getDb().transaction(async (tx) => {
      const existingRows = await tx.findMany(schema.tasksTable);
      const existingIdSet = new Set(existingRows.map((rowItem) => rowItem.id));

      for (const candidateRow of dedupedById.values()) {
        const alreadyExists = existingIdSet.has(candidateRow.id);
        if (alreadyExists && !overwriteExisting) {
          skippedIds.push(candidateRow.id);
          continue;
        }
        if (alreadyExists && overwriteExisting) {
          await tx.upsert(schema.tasksTable, candidateRow, 'id', [
            'title',
            'description',
            'status',
            'priority',
            'executor',
            'patrol',
            'owner',
            'workspace',
            'sessionId',
            'originSessionId',
            'lockTagsJson',
            'tagsJson',
            'dueAt',
            'remindAt',
            'humanOnly',
            'pinnedEntry',
            'targetAgent',
            'linksJson',
            'resultSummary',
            'metaJson',
            'updatedAt',
            'completedAt',
          ]);
          updatedCount += 1;
          continue;
        }

        await tx.upsert(schema.tasksTable, candidateRow, 'id', []);
        importedIds.push(candidateRow.id);
      }
    });

    return {
      totalInSource: rawTasksArray.length,       /** 源文件任务总条数 */
      importedCount: importedIds.length,         /** 本次新写入任务条数 */
      updatedCount,                              /** 覆盖模式更新条数 */
      skippedCount: skippedIds.length,           /** 幂等跳过已存在任务条数 */
      invalidCount,                              /** 无效跳过条数 */
      importedIds,                               /** 新写入的任务 ID 清单 */
      skippedIds,                                /** 跳过的任务 ID 清单 */
    };
  }

  /**
   * 注册受 `SEC-01` `requireVerified` 保护的 REST API 路由到 Fastify 5 服务。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/tasks：多维查询统一任务列表（受 SEC-01 requireVerified 保护）。
    app.get('/api/tasks', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        const filterInput = this.parseHttpListQuery(rawQuery);
        const taskList = await this.listTasks(filterInput);
        await reply.code(200).send({
          ok: true,                   /** 查询成功标志 */
          count: taskList.length,     /** 命中任务条数 */
          tasks: taskList,            /** 任务记录列表 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2. POST /api/tasks：创建统一任务卡（受 SEC-01 保护，doing 撞锁返回 409）。
    app.post('/api/tasks', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        if (!checks.isRecord(req.body)) {
          throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const createdTask = await this.createTask(this.parseHttpCreateBody(req.body));
        await reply.code(200).send({
          ok: true,             /** 创建成功标志 */
          task: createdTask,    /** 已落库任务记录 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 3. POST /api/tasks/import：一次性无损幂等导入 v0.7 control-plane-tasks.json（filePath 限本机 SEC-03）。
    app.post('/api/tasks/import', async (req, reply) => {
      const auth = server.getRequestAuth(req);
      security.requireVerified(auth);
      try {
        if (!checks.isRecord(req.body)) {
          throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const body = req.body;
        let filePath: string | undefined;
        if (typeof body.filePath === 'string' && body.filePath.trim().length > 0) {
          //G 远端 HTTP 请求禁止指定服务端本地 filePath 触发跨边界文件读取（SEC-03）。
          if (!auth.isLocal) {
            throw new security.SecurityError('SEC-03', 403, '禁止远端请求通过 filePath 读取服务端本地文件');
          }
          filePath = body.filePath.trim();
        }
        let dataPayload = body.data ?? body.snapshot;
        if (dataPayload === undefined && Array.isArray(body.tasks)) {
          dataPayload = body;
        }
        const importResult = await this.importControlPlaneJson({
          data: dataPayload,
          filePath,
          overwriteExisting: body.overwriteExisting === true,
        });
        await reply.code(200).send({
          ok: true,
          ...importResult,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 3b. GET /api/tasks/export：导出全量干净 JSON 快照（受 SEC-01 保护；必须注册于 /api/tasks/:id 之前）。
    app.get('/api/tasks/export', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        let includeTrashed = true;
        if (rawQuery.includeTrashed === 'false' || rawQuery.includeTrashed === '0') {
          includeTrashed = false;
        }
        const snapshot = await this.exportTasksSnapshot({ includeTrashed });
        await reply.code(200).send({
          ok: true,
          ...snapshot,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 3c. POST /api/tasks/upsert-source：全渠道 TaskSourceRef 事务级幂等入池（必须注册于 /api/tasks/:id 之前）。
    app.post('/api/tasks/upsert-source', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        if (!checks.isRecord(req.body)) {
          throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const upsertResult = await this.upsertTaskBySourceRef(this.parseHttpUpsertSourceBody(req.body));
        await reply.code(200).send({
          ok: true,
          action: upsertResult.action,
          dedupeKey: upsertResult.dedupeKey,
          task: upsertResult.task,
          protectedTerminal: upsertResult.protectedTerminal,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 4. GET /api/tasks/:id：按 ID 查询单条任务详情（受 SEC-01 保护）。
    app.get('/api/tasks/:id', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const taskId = readRequiredTaskIdParam(req.params);
        const taskRecord = await this.getTask({ id: taskId });
        if (taskRecord === undefined) {
          throw new TasksError(404, 'TASK_NOT_FOUND', `任务不存在：${taskId}`);
        }
        await reply.code(200).send({
          ok: true,            /** 查询成功标志 */
          task: taskRecord,    /** 命中的任务记录 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 5. PATCH /api/tasks/:id：局部更新任务字段或状态（受 SEC-01 保护，撞锁返回 409）。
    app.patch('/api/tasks/:id', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const taskId = readRequiredTaskIdParam(req.params);
        if (!checks.isRecord(req.body)) {
          throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const updatedTask = await this.updateTask(this.parseHttpUpdateBody(taskId, req.body));
        await reply.code(200).send({
          ok: true,             /** 更新成功标志 */
          task: updatedTask,    /** 更新后的任务记录 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 6. DELETE /api/tasks/:id：永久删除指定任务（受 SEC-01 保护）。
    app.delete('/api/tasks/:id', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const taskId = readRequiredTaskIdParam(req.params);
        const deleteOutcome = await this.deleteTask({ id: taskId });
        await reply.code(200).send({
          ok: true,
          ...deleteOutcome,
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 7. POST /api/tasks/:id/claim：认领任务并抢占 lockTags 互斥锁（撞锁返回 409，humanOnly 返回 403）。
    app.post('/api/tasks/:id/claim', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const taskId = readRequiredTaskIdParam(req.params);
        let body: Record<string, unknown> = {};
        if (req.body !== undefined && req.body !== null) {
          if (!checks.isRecord(req.body)) {
            throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
          }
          body = req.body;
        }
        const claimedTask = await this.claimTask({
          id: taskId,
          owner: parseOptionalTextParam(body.owner),
          sessionId: parseOptionalTextParam(body.sessionId),
          originSessionId: parseOptionalTextParam(body.originSessionId),
          lockTags: parseOptionalStringArrayParam(body.lockTags),
          actor: 'bot',
        });
        await reply.code(200).send({
          ok: true,             /** 认领成功标志 */
          task: claimedTask,    /** 已切入 doing 并持锁的任务记录 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 8. POST /api/tasks/:id/release：释放任务持有的 lockTags 互斥锁（受 SEC-01 保护）。
    app.post('/api/tasks/:id/release', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const taskId = readRequiredTaskIdParam(req.params);
        let body: Record<string, unknown> = {};
        if (req.body !== undefined && req.body !== null) {
          if (!checks.isRecord(req.body)) {
            throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
          }
          body = req.body;
        }
        let nextStatus: Exclude<TaskStatus, 'doing'> | undefined;
        if (typeof body.nextStatus === 'string') {
          const parsedNext = parseTaskStatus(body.nextStatus);
          if (parsedNext === 'doing') {
            throw new TasksError(400, 'BAD_INPUT', 'release 接口的 nextStatus 不能为 doing');
          }
          nextStatus = parsedNext;
        }
        const releasedTask = await this.releaseLock({
          id: taskId,
          lockTags: parseOptionalStringArrayParam(body.lockTags),
          nextStatus,
          resultSummary: parseOptionalTextParam(body.resultSummary),
        });
        await reply.code(200).send({
          ok: true,              /** 释放锁成功标志 */
          task: releasedTask,    /** 释放锁后的任务记录 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });

    //M 9. POST /api/tasks/:id/replies：单事务原子追加协同跟帖回复（受 SEC-01 保护，根治并发覆盖）。
    app.post('/api/tasks/:id/replies', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const taskId = readRequiredTaskIdParam(req.params);
        if (!checks.isRecord(req.body)) {
          throw new TasksError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
        }
        const appendResult = await this.appendReply({
          id: taskId,
          author: req.body.author as string | undefined,
          role: req.body.role as TaskReplyRole | undefined,
          content: req.body.content as string,
        });
        await reply.code(200).send({
          ok: true,                     /** 跟帖追加成功标志 */
          task: appendResult.task,      /** 更新后的任务记录 */
          reply: appendResult.reply,    /** 本次原子追加的跟帖条目 */
        });
      } catch (thrownError: unknown) {
        await sendRouteErrorOrRethrow(thrownError, reply);
      }
    });
  }

  /**
   * 事务内校验目标 `lockTags` 是否与其它活跃 `doing` 任务存在交集，存在则立即抛出 409 `TaskLockConflictError`。
   * @param tx 当前数据库事务会话。
   * @param lockTags 待检查占坑锁标签数组。
   * @param excludeTaskId 排除检查的任务 ID（自身）。
   */
  private async assertNoLockConflict(
    tx: { findMany: TasksService['ctx']['db']['findMany'] },
    lockTags: readonly string[],
    excludeTaskId: string,
  ): Promise<void> {
    if (lockTags.length === 0) return;

    const activeDoingRows = await tx.findMany(schema.tasksTable, {
      where: { status: 'doing' },
    });

    const conflicts: TaskLockConflictDetail[] = [];
    for (const activeRow of activeDoingRows) {
      if (activeRow.id === excludeTaskId) {
        continue;
      }
      const activeRecord = toTaskRecord(activeRow);
      if (isTrashedTaskRecord(activeRecord)) {
        continue;
      }
      for (const lockTag of lockTags) {
        if (activeRecord.lockTags.includes(lockTag)) {
          conflicts.push({
            lockTag,                        /** 冲突的占坑标签 */
            taskId: activeRecord.id,        /** 当前持有锁的任务 ID */
            title: activeRecord.title,      /** 当前持有锁的任务标题 */
            owner: activeRecord.owner,      /** 当前持有锁的负责人 */
          });
        }
      }
    }

    if (conflicts.length === 0) return;

    const conflictDesc = conflicts
      .map((detail) => `${detail.lockTag}(${detail.taskId}:${detail.owner || 'unassigned'})`)
      .join(', ');
    throw new TaskLockConflictError(`占坑互斥锁冲突（409）：${conflictDesc}`, conflicts);
  }

  /**
   * 根据任务状态跃迁向外广播 Cordis 任务生命周期通知事件。
   * @param actionKind created 或 updated。
   * @param task 最新任务快照。
   * @param prevStatus 更新前的旧状态。
   */
  private emitTaskLifecycleEvents(
    actionKind: 'created' | 'updated',
    task: TaskRecord,
    prevStatus?: TaskStatus,
  ): void {
    if (this.disposed) return;

    if (actionKind === 'created') {
      this.ctx.emit('task/created', task);
      if (task.status === 'doing') {
        this.ctx.emit('task/dispatched', task);
      }
      if (task.status === 'done') {
        this.ctx.emit('task/completed', task);
      }
      return;
    }

    this.ctx.emit('task/updated', task);
    if (task.status === 'doing' && prevStatus !== 'doing') {
      this.ctx.emit('task/dispatched', task);
    }
    if (task.status === 'done' && prevStatus !== 'done') {
      this.ctx.emit('task/completed', task);
    }
  }

  /**
   * 解析 HTTP `GET /api/tasks` 查询参数为强类型 `ListTasksInput`。
   * @param rawQuery Fastify 请求 query 对象。
   * @returns 校验后的筛选条件。
   */
  private parseHttpListQuery(rawQuery: Record<string, unknown>): ListTasksInput {
    let executor: TaskExecutor | undefined;
    if (typeof rawQuery.executor === 'string' && rawQuery.executor.trim().length > 0) {
      executor = parseTaskExecutor(rawQuery.executor);
    }

    let status: readonly TaskStatus[] | undefined;
    const rawStatuses = normalizeQueryList(rawQuery.status);
    if (rawStatuses !== undefined) {
      status = rawStatuses.map((statusPart) => parseTaskStatus(statusPart));
    }

    let patrol: readonly TaskPatrolMode[] | undefined;
    const rawPatrols = normalizeQueryList(rawQuery.patrol);
    if (rawPatrols !== undefined) {
      patrol = rawPatrols.map((patrolPart) => parseTaskPatrol(patrolPart));
    }

    let humanOnly: boolean | undefined;
    if (typeof rawQuery.humanOnly === 'string' && rawQuery.humanOnly.trim().length > 0) {
      const normalizedBool = rawQuery.humanOnly.trim().toLowerCase();
      if (normalizedBool === 'true' || normalizedBool === '1') {
        humanOnly = true;
      }
      if (normalizedBool === 'false' || normalizedBool === '0') {
        humanOnly = false;
      }
      if (humanOnly === undefined) {
        throw new TasksError(400, 'BAD_INPUT', 'humanOnly 查询参数必须为 true 或 false');
      }
    }

    let pinnedEntry: boolean | undefined;
    if (typeof rawQuery.pinnedEntry === 'string' && rawQuery.pinnedEntry.trim().length > 0) {
      const normalizedPinned = rawQuery.pinnedEntry.trim().toLowerCase();
      if (normalizedPinned === 'true' || normalizedPinned === '1') {
        pinnedEntry = true;
      }
      if (normalizedPinned === 'false' || normalizedPinned === '0') {
        pinnedEntry = false;
      }
      if (pinnedEntry === undefined) {
        throw new TasksError(400, 'BAD_INPUT', 'pinnedEntry 查询参数必须为 true 或 false');
      }
    }

    let queryText: string | undefined;
    const rawSearch = rawQuery.query ?? rawQuery.q;
    if (typeof rawSearch === 'string' && rawSearch.trim().length > 0) {
      queryText = rawSearch.trim();
    }

    let limit: number | undefined;
    if (typeof rawQuery.limit === 'string' && rawQuery.limit.trim().length > 0) {
      const parsedLimit = Number(rawQuery.limit.trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        throw new TasksError(400, 'BAD_INPUT', 'limit 必须为正整数');
      }
      limit = parsedLimit;
    }

    return {
      executor,
      status,
      patrol,
      workspace: parseOptionalTextParam(rawQuery.workspace),
      owner: parseOptionalTextParam(rawQuery.owner),
      query: queryText,
      tag: parseOptionalTextParam(rawQuery.tag),
      lockTag: parseOptionalTextParam(rawQuery.lockTag),
      humanOnly,
      pinnedEntry,
      targetAgent: parseOptionalTextParam(rawQuery.targetAgent),
      sessionId: parseOptionalTextParam(rawQuery.sessionId),
      list: parseOptionalTextParam(rawQuery.list),
      quadrant: parseOptionalTextParam(rawQuery.quadrant),
      includeTrashed: rawQuery.includeTrashed === 'true' || rawQuery.includeTrashed === '1',
      limit,
    };
  }

  /**
   * 从 HTTP POST /api/tasks 请求体构造 `CreateTaskInput`。
   * @param body 请求体纯 JSON 对象。
   * @returns 校验后交给 `createTask` 处理的参数对象。
   */
  private parseHttpCreateBody(body: Record<string, unknown>): CreateTaskInput {
    let actor: TaskActor = 'human';
    if (body.actor !== undefined) {
      actor = parseTaskActor(body.actor, 'human');
    }

    return {
      id: body.id as string | undefined,
      title: body.title as string,
      description: body.description as string | undefined,
      status: body.status as TaskStatus | undefined,
      priority: body.priority as number | string | undefined,
      executor: body.executor as TaskExecutor | undefined,
      patrol: body.patrol as TaskPatrolMode | undefined,
      owner: body.owner as string | undefined,
      workspace: body.workspace as string | undefined,
      sessionId: body.sessionId as string | null | undefined,
      originSessionId: body.originSessionId as string | null | undefined,
      lockTags: body.lockTags as readonly string[] | undefined,
      tags: body.tags as readonly string[] | undefined,
      dueAt: body.dueAt as number | string | null | undefined,
      remindAt: body.remindAt as number | string | null | undefined,
      humanOnly: body.humanOnly as boolean | undefined,
      pinnedEntry: body.pinnedEntry as boolean | undefined,
      targetAgent: body.targetAgent as string | undefined,
      links: body.links as readonly TaskNodeLink[] | undefined,
      resultSummary: body.resultSummary as string | undefined,
      meta: body.meta as TaskMeta | undefined,
      actor,
    };
  }

  /**
   * 从 HTTP POST /api/tasks/upsert-source 请求体构造 `UpsertTaskBySourceRefInput`。
   * @param body 请求体纯 JSON 对象。
   * @returns 校验后交给 `upsertTaskBySourceRef` 处理的参数对象。
   */
  private parseHttpUpsertSourceBody(body: Record<string, unknown>): UpsertTaskBySourceRefInput {
    let actor: TaskActor = 'human';
    if (body.actor !== undefined) {
      actor = parseTaskActor(body.actor, 'human');
    }

    return {
      dedupeKey: body.dedupeKey as string | undefined,
      sourceRef: body.sourceRef as TaskSourceRefInput,
      id: body.id as string | undefined,
      title: body.title as string,
      description: body.description as string | undefined,
      status: body.status as TaskStatus | undefined,
      priority: body.priority as number | string | undefined,
      executor: body.executor as TaskExecutor | undefined,
      patrol: body.patrol as TaskPatrolMode | undefined,
      owner: body.owner as string | undefined,
      workspace: body.workspace as string | undefined,
      sessionId: body.sessionId as string | null | undefined,
      originSessionId: body.originSessionId as string | null | undefined,
      lockTags: body.lockTags as readonly string[] | undefined,
      tags: body.tags as readonly string[] | undefined,
      dueAt: body.dueAt as number | string | null | undefined,
      remindAt: body.remindAt as number | string | null | undefined,
      humanOnly: body.humanOnly as boolean | undefined,
      pinnedEntry: body.pinnedEntry as boolean | undefined,
      targetAgent: body.targetAgent as string | undefined,
      links: body.links as readonly TaskNodeLink[] | undefined,
      resultSummary: body.resultSummary as string | undefined,
      meta: body.meta as TaskMeta | undefined,
      actor,
    };
  }

  /**
   * 从 HTTP PATCH /api/tasks/:id 请求体构造 `UpdateTaskInput`。
   * @param taskId 路径中的任务 ID。
   * @param body 请求体纯 JSON 对象。
   * @returns 校验后交给 `updateTask` 处理的参数对象。
   */
  private parseHttpUpdateBody(taskId: string, body: Record<string, unknown>): UpdateTaskInput {
    let actor: TaskActor = 'human';
    if (body.actor !== undefined) {
      actor = parseTaskActor(body.actor, 'human');
    }

    return {
      id: taskId,
      title: body.title as string | undefined,
      description: body.description as string | undefined,
      status: body.status as TaskStatus | undefined,
      priority: body.priority as number | string | undefined,
      executor: body.executor as TaskExecutor | undefined,
      patrol: body.patrol as TaskPatrolMode | undefined,
      owner: body.owner as string | undefined,
      workspace: body.workspace as string | undefined,
      sessionId: body.sessionId as string | null | undefined,
      originSessionId: body.originSessionId as string | null | undefined,
      lockTags: body.lockTags as readonly string[] | undefined,
      tags: body.tags as readonly string[] | undefined,
      dueAt: body.dueAt as number | string | null | undefined,
      remindAt: body.remindAt as number | string | null | undefined,
      humanOnly: body.humanOnly as boolean | undefined,
      pinnedEntry: body.pinnedEntry as boolean | undefined,
      targetAgent: body.targetAgent as string | undefined,
      links: body.links as readonly TaskNodeLink[] | undefined,
      resultSummary: body.resultSummary as string | undefined,
      completedAt: body.completedAt as number | null | undefined,
      meta: body.meta as TaskMeta | undefined,
      actor,
    };
  }

  /**
   * 可选向 `ctx.tools` 注册受控任务工具：`task_list`、`task_create`、`task_update`（严格校验 `humanOnly` 护栏）。
   */
  private registerTools(): void {
    if (this.toolsRegistered) return;

    const toolsService: Tools | undefined = this.ctx.get('tools');
    if (toolsService === undefined) return;

    this.toolsRegistered = true;

    //M 1. 只读任务查询工具：支持按 executor/status/patrol/workspace/owner/query 筛选。
    toolsService.register({
      name: 'task_list',
      description: '查询统一任务列表（支持按 executor、status、patrol、workspace、owner、query 过滤，只读）。',
      parameters: {
        type: 'object',
        properties: {
          executor: { type: 'string', enum: [...schema.TASK_EXECUTORS], description: '执行主体：human 或 bot' },
          status: { type: 'string', enum: [...schema.TASK_STATUSES], description: '任务生命周期状态' },
          patrol: { type: 'string', enum: [...schema.TASK_PATROL_MODES], description: '巡检模式' },
          workspace: { type: 'string', description: '关联工作区名称' },
          owner: { type: 'string', description: '负责人或 AI 节点标识' },
          query: { type: 'string', description: '关键词模糊检索词' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数上限（默认全部）' },
        },
        additionalProperties: false,
      },
      requiredParams: [],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行只读任务查询工具。 */
      run: async (args) => {
        let limitValue: number | undefined;
        if (typeof args.limit === 'number') {
          limitValue = args.limit;
        }
        const listResult = await this.listTasks({
          executor: parseTaskExecutorOptional(args.executor),
          status: parseOptionalStatusUpdate(args.status),
          patrol: parseTaskPatrolOptional(args.patrol),
          workspace: parseOptionalTextParam(args.workspace),
          owner: parseOptionalTextParam(args.owner),
          query: parseOptionalTextParam(args.query),
          limit: limitValue,
        });
        return JSON.stringify({ ok: true, count: listResult.length, tasks: listResult }, null, 2);
      },
    });

    //M 2. 受控任务创建工具：AI 不得代为创建处于 doing/done 状态的 humanOnly 或 human 个人任务。
    toolsService.register({
      name: 'task_create',
      description: '创建统一任务卡（严禁 AI 代为创建已完成或执行中的 humanOnly 个人任务）。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '任务标题（必填）' },
          description: { type: 'string', description: '任务详情或方案简报' },
          status: { type: 'string', enum: [...schema.TASK_STATUSES], description: '初始状态（默认 todo）' },
          priority: { type: 'integer', minimum: 0, maximum: 3, description: '优先级（0..3，默认 1）' },
          executor: { type: 'string', enum: [...schema.TASK_EXECUTORS], description: '执行主体（human/bot）' },
          patrol: { type: 'string', enum: [...schema.TASK_PATROL_MODES], description: '巡检模式' },
          owner: { type: 'string', description: '负责人标识' },
          workspace: { type: 'string', description: '关联工作区名称' },
          lockTags: { type: 'array', items: { type: 'string' }, description: '占坑互斥锁标签列表' },
          tags: { type: 'array', items: { type: 'string' }, description: '业务分类标签列表' },
          dueAt: { type: 'number', description: '截止毫秒时间戳' },
          remindAt: { type: 'number', description: '提醒毫秒时间戳' },
          humanOnly: { type: 'boolean', description: '是否标记为人类专属待办' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      requiredParams: ['title'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行受控任务创建工具（以 actor='bot' 触发 humanOnly 硬护栏）。 */
      run: async (args, session) => {
        const targetStatus = parseOptionalStatusUpdate(args.status);
        let boundSessionId: string | undefined;
        if (targetStatus === 'doing') {
          boundSessionId = session.row.id;
        }
        const createdTask = await this.createTask({
          title: args.title as string,
          description: args.description as string | undefined,
          status: targetStatus,
          priority: args.priority as number | string | undefined,
          executor: args.executor as TaskExecutor | undefined,
          patrol: args.patrol as TaskPatrolMode | undefined,
          owner: args.owner as string | undefined,
          workspace: args.workspace as string | undefined,
          sessionId: boundSessionId,
          lockTags: args.lockTags as readonly string[] | undefined,
          tags: args.tags as readonly string[] | undefined,
          dueAt: args.dueAt as number | string | null | undefined,
          remindAt: args.remindAt as number | string | null | undefined,
          humanOnly: args.humanOnly as boolean | undefined,
          actor: 'bot',
        });
        return JSON.stringify({ ok: true, task: createdTask }, null, 2);
      },
    });

    //M 3. 受控任务更新工具：严格拦截任何修改或勾选 humanOnly 个人任务的 AI 调用。
    toolsService.register({
      name: 'task_update',
      description: '更新非 humanOnly 任务状态与进度摘要（严禁 AI 修改或勾选 humanOnly 个人任务）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '目标任务 ID（必填）' },
          title: { type: 'string', description: '更新标题' },
          description: { type: 'string', description: '更新详情' },
          status: { type: 'string', enum: [...schema.TASK_STATUSES], description: '目标生命周期状态' },
          priority: { type: 'integer', minimum: 0, maximum: 3, description: '更新优先级（0..3）' },
          executor: { type: 'string', enum: [...schema.TASK_EXECUTORS], description: '更新执行主体' },
          patrol: { type: 'string', enum: [...schema.TASK_PATROL_MODES], description: '更新巡检模式' },
          owner: { type: 'string', description: '更新负责人' },
          workspace: { type: 'string', description: '更新工作区' },
          lockTags: { type: 'array', items: { type: 'string' }, description: '更新占坑互斥锁' },
          tags: { type: 'array', items: { type: 'string' }, description: '更新业务标签' },
          dueAt: { type: ['number', 'null'], description: '更新截止时间戳' },
          remindAt: { type: ['number', 'null'], description: '更新提醒时间戳' },
          humanOnly: { type: 'boolean', description: '更新人类专属标记' },
          resultSummary: { type: 'string', description: '执行结果或进展摘要' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      requiredParams: ['id'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行受控任务更新工具（以 actor='bot' 强制拦死对 humanOnly 任务的任何改动）。 */
      run: async (args, session) => {
        const targetStatus = parseOptionalStatusUpdate(args.status);
        let boundSessionId: string | undefined;
        if (targetStatus === 'doing') {
          boundSessionId = session.row.id;
        }
        const updatedTask = await this.updateTask({
          id: args.id as string,
          title: args.title as string | undefined,
          description: args.description as string | undefined,
          status: targetStatus,
          priority: args.priority as number | string | undefined,
          executor: args.executor as TaskExecutor | undefined,
          patrol: args.patrol as TaskPatrolMode | undefined,
          owner: args.owner as string | undefined,
          workspace: args.workspace as string | undefined,
          sessionId: boundSessionId,
          lockTags: args.lockTags as readonly string[] | undefined,
          tags: args.tags as readonly string[] | undefined,
          dueAt: args.dueAt as number | string | null | undefined,
          remindAt: args.remindAt as number | string | null | undefined,
          humanOnly: args.humanOnly as boolean | undefined,
          resultSummary: args.resultSummary as string | undefined,
          actor: 'bot',
        });
        return JSON.stringify({ ok: true, task: updatedTask }, null, 2);
      },
    });
  }
}

/**
 * 校验必填任务 ID 入参。
 * @param rawId 原始 ID。
 * @returns 合法非空 ID。
 */
function parseRequiredIdValue(rawId: unknown): string {
  if (typeof rawId !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', 'id 必须为非空字符串');
  }

  const trimmed = rawId.trim();
  if (trimmed.length === 0) {
    throw new TasksError(400, 'BAD_INPUT', 'id 不能为空');
  }
  return trimmed;
}

/**
 * 解析可选执行主体参数。
 * @param rawExecutor 原始执行主体入参。
 * @returns 合法 TaskExecutor 或 undefined。
 */
function parseTaskExecutorOptional(rawExecutor: unknown): TaskExecutor | undefined {
  if (rawExecutor === undefined) return undefined;

  return parseTaskExecutor(rawExecutor);
}

/**
 * 解析可选巡检模式参数。
 * @param rawPatrol 原始巡检模式入参。
 * @returns 合法 TaskPatrolMode 或 undefined。
 */
function parseTaskPatrolOptional(rawPatrol: unknown): TaskPatrolMode | undefined {
  if (rawPatrol === undefined) return undefined;

  return parseTaskPatrol(rawPatrol);
}

/**
 * 解析可选更新标题参数。
 * @param rawTitle 原始标题。
 * @returns 校验后标题或 undefined。
 */
function parseOptionalTitleUpdate(rawTitle: unknown): string | undefined {
  if (rawTitle === undefined) return undefined;

  return parseRequiredTitle(rawTitle);
}

/**
 * 解析可选长文本更新参数。
 * @param rawText 原始文本。
 * @param fieldName 字段名称。
 * @returns 校验后文本或 undefined。
 */
function parseOptionalTextUpdate(rawText: unknown, fieldName: string): string | undefined {
  if (rawText === undefined) return undefined;

  return parseOptionalLongText(rawText, fieldName);
}

/**
 * 解析可选短文本更新参数。
 * @param rawText 原始文本。
 * @param fieldName 字段名称。
 * @returns 校验后文本或 undefined。
 */
function parseOptionalShortUpdate(rawText: unknown, fieldName: string): string | undefined {
  if (rawText === undefined) return undefined;

  return parseOptionalShortText(rawText, fieldName);
}

/**
 * 解析可选状态更新参数。
 * @param rawStatus 原始状态值。
 * @returns 合法 TaskStatus 或 undefined。
 */
function parseOptionalStatusUpdate(rawStatus: unknown): TaskStatus | undefined {
  if (rawStatus === undefined) return undefined;

  return parseTaskStatus(rawStatus);
}

/**
 * 解析可选优先级更新参数。
 * @param rawPriority 原始优先级。
 * @returns 0..3 整数或 undefined。
 */
function parseOptionalPriorityUpdate(rawPriority: unknown): number | undefined {
  if (rawPriority === undefined) return undefined;

  return parseTaskPriority(rawPriority);
}

/**
 * 解析可选标签数组更新参数。
 * @param rawList 原始数组。
 * @param fieldName 字段名称。
 * @returns 去重数组或 undefined。
 */
function parseOptionalTagsUpdate(rawList: unknown, fieldName: string): string[] | undefined {
  if (rawList === undefined) return undefined;

  return normalizeTagArray(rawList, fieldName);
}

/**
 * 从未知参数提取可选字符串并去空白（非字符串返回 undefined）。
 * @param rawVal 原始查询或请求值。
 * @returns 非空裁剪字符串或 undefined。
 */
function parseOptionalTextParam(rawVal: unknown): string | undefined {
  if (typeof rawVal !== 'string') return undefined;

  const trimmed = rawVal.trim();
  if (trimmed.length === 0) return undefined;

  return trimmed;
}

/**
 * 从未知请求体安全读取可选字符串数组（非数组返回 undefined）。
 * @param rawList 原始数组。
 * @returns 字符串数组或 undefined。
 */
function parseOptionalStringArrayParam(rawList: unknown): string[] | undefined {
  if (rawList === undefined) return undefined;

  return normalizeTagArray(rawList, 'lockTags');
}

/**
 * 判断扩展元数据对象是否标记为已软删除进垃圾桶。
 * @param meta 元数据对象。
 * @returns 已软删除返回 true。
 */
function isTrashedMeta(meta: TaskMeta): boolean {
  return typeof meta.trashedAt === 'number' && meta.trashedAt > 0;
}

/** 匹配 ASCII 控制字符的辅助校验。 */
function hasSourceControlChars(text: string): boolean {
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 校验来源引用必填或可选字符串片段（保留大小写、拒空串和超长值）。 */
function parseSourceRefSegment(rawValue: unknown, fieldName: string, maxLen = 191): string | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', `sourceRef.${fieldName} 必须为字符串`);
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    throw new TasksError(400, 'BAD_INPUT', `sourceRef.${fieldName} 不能为空串`);
  }
  if (trimmed.length > maxLen) {
    throw new TasksError(400, 'BAD_INPUT', `sourceRef.${fieldName} 长度不能超过 ${String(maxLen)} 字符`);
  }
  if (hasSourceControlChars(trimmed)) {
    throw new TasksError(400, 'BAD_INPUT', `sourceRef.${fieldName} 禁止包含控制字符`);
  }
  return trimmed;
}

/**
 * 校验并归一化全渠道 `sourceRef` 对象（保留大小写、校核 SEC-05 `sourceUrl`、拒空串与原型链污染）。
 * @param rawSourceRef 外部传入的原始 sourceRef 对象。
 * @param hasExplicitDedupeKey 是否同时显式传入了 dedupeKey。
 * @returns 净化后的标准 sourceRef 记录对象。
 */
function normalizeTaskSourceRef(
  rawSourceRef: unknown,
  hasExplicitDedupeKey: boolean,
): TaskSourceRefInput {
  if (!checks.isRecord(rawSourceRef)) {
    throw new TasksError(400, 'BAD_INPUT', 'sourceRef 必须为普通 JSON 对象');
  }

  const channel = parseSourceRefSegment(rawSourceRef.channel, 'channel', 64);
  if (channel === undefined) {
    throw new TasksError(400, 'BAD_INPUT', 'sourceRef.channel 为必填非空字符串');
  }

  const tenantId = parseSourceRefSegment(rawSourceRef.tenantId, 'tenantId');
  const accountId = parseSourceRefSegment(rawSourceRef.accountId, 'accountId');
  const appId = parseSourceRefSegment(rawSourceRef.appId, 'appId');
  const conversationId = parseSourceRefSegment(rawSourceRef.conversationId, 'conversationId');
  const threadId = parseSourceRefSegment(rawSourceRef.threadId, 'threadId');
  const eventId = parseSourceRefSegment(rawSourceRef.eventId, 'eventId');
  const actionId = parseSourceRefSegment(rawSourceRef.actionId, 'actionId');

  const hasUpstreamIdentity =
    eventId !== undefined
    || actionId !== undefined
    || conversationId !== undefined
    || threadId !== undefined;
  if (!hasExplicitDedupeKey && !hasUpstreamIdentity) {
    throw new TasksError(
      400,
      'BAD_INPUT',
      'sourceRef 至少须包含 eventId / actionId / conversationId / threadId 之一，或显式提供 dedupeKey',
    );
  }

  let safeSourceUrl: string | undefined;
  if (rawSourceRef.sourceUrl !== undefined && rawSourceRef.sourceUrl !== null) {
    safeSourceUrl = validateSafeNodeLinkUrl(rawSourceRef.sourceUrl);
  }

  const normalized: Record<string, unknown> = { channel };
  for (const [extraKey, extraVal] of Object.entries(rawSourceRef)) {
    if (
      checks.RESERVED_PROTO_KEYS.has(extraKey)
      || extraVal === undefined
      || typeof extraVal === 'function'
      || extraKey === 'channel'
      || extraKey === 'tenantId'
      || extraKey === 'accountId'
      || extraKey === 'appId'
      || extraKey === 'conversationId'
      || extraKey === 'threadId'
      || extraKey === 'eventId'
      || extraKey === 'actionId'
      || extraKey === 'sourceUrl'
    ) {
      continue;
    }
    normalized[extraKey] = extraVal;
  }

  if (tenantId !== undefined) {
    normalized.tenantId = tenantId;
  }
  if (accountId !== undefined) {
    normalized.accountId = accountId;
  }
  if (appId !== undefined) {
    normalized.appId = appId;
  }
  if (conversationId !== undefined) {
    normalized.conversationId = conversationId;
  }
  if (threadId !== undefined) {
    normalized.threadId = threadId;
  }
  if (eventId !== undefined) {
    normalized.eventId = eventId;
  }
  if (actionId !== undefined) {
    normalized.actionId = actionId;
  }
  if (safeSourceUrl !== undefined) {
    normalized.sourceUrl = safeSourceUrl;
  }

  return normalized as TaskSourceRefInput;
}

/**
 * 将规范化来源元组按有序字段序列计算带版本前缀的 SHA-256 去重键（保留大小写）。
 * @param tupleFields 标准化后的来源标识片段对象。
 * @returns 带版本前缀 `src_v1_<32hex>` 的确定性去重键。
 */
function computeCanonicalTupleDedupeKey(tupleFields: {
  readonly channel: string;           /** 来源渠道标识 */
  readonly tenantId: string;          /** 租户标识 */
  readonly appId: string;             /** 应用标识 */
  readonly accountId: string;         /** 账号标识 */
  readonly conversationId: string;    /** 会话或容器标识 */
  readonly threadId: string;          /** 子线程标识 */
  readonly eventId: string;           /** 上游稳定事件 ID */
  readonly actionId: string;          /** 事件内动作子项 ID */
}): string {
  const canonicalTuple = [
    'v1',
    tupleFields.channel,
    tupleFields.tenantId,
    tupleFields.appId,
    tupleFields.accountId,
    tupleFields.conversationId,
    tupleFields.threadId,
    tupleFields.eventId,
    tupleFields.actionId,
  ];
  const digestHex = crypto.createHash('sha256').update(JSON.stringify(canonicalTuple), 'utf8').digest('hex');
  return `src_v1_${digestHex.slice(0, 32)}`;
}

/**
 * 按有序规范化来源字段序列生成确定性带版本 `dedupeKey`（保留大小写，区分不同 appId 与 actionId）。
 * @param sourceRef 已归一化的来源引用对象。
 * @returns 带版本前缀 `src_v1_<32hex>` 去重键。
 */
function buildCanonicalSourceDedupeKey(sourceRef: TaskSourceRefInput): string {
  return computeCanonicalTupleDedupeKey({
    channel: sourceRef.channel,
    tenantId: sourceRef.tenantId ?? '',
    appId: sourceRef.appId ?? '',
    accountId: sourceRef.accountId ?? '',
    conversationId: sourceRef.conversationId ?? '',
    threadId: sourceRef.threadId ?? '',
    eventId: sourceRef.eventId ?? '',
    actionId: sourceRef.actionId ?? '',
  });
}

/**
 * 校验可选显式 `dedupeKey`（若提供须为 1~256 字符非空且无控制字符）。
 * @param rawDedupeKey 外部传入的显式 dedupeKey。
 * @returns 清理后的 dedupeKey 或 undefined。
 */
function parseOptionalDedupeKey(rawDedupeKey: unknown): string | undefined {
  if (rawDedupeKey === undefined) return undefined;

  if (typeof rawDedupeKey !== 'string') {
    throw new TasksError(400, 'BAD_INPUT', 'dedupeKey 必须为字符串');
  }

  const trimmed = rawDedupeKey.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || hasSourceControlChars(trimmed)) {
    throw new TasksError(400, 'BAD_INPUT', 'dedupeKey 必须为 1~256 字符的非空合法字符串');
  }
  return trimmed;
}

/**
 * 从未知值提取并裁剪可选来源引用字符串片段（非字符串返回空串）。
 * @param val 未知来源字段值。
 * @returns 裁剪后的字符串或空串。
 */
function readOptionalSourceField(val: unknown): string {
  if (typeof val === 'string') return val.trim();

  return '';
}

/**
 * 从已存任务行尝试推导其兼容的来源去重键（优先读取 `meta.dedupeKey`，回退解析合法 `meta.sourceRef`）。
 * @param meta 解析后的任务扩展元数据对象。
 * @returns 该行对应的来源去重键，缺失返回 undefined。
 */
function extractExistingSourceDedupeKey(meta: TaskMeta): string | undefined {
  if (typeof meta.dedupeKey === 'string' && meta.dedupeKey.trim().length > 0) {
    return meta.dedupeKey.trim();
  }
  if (!checks.isRecord(meta.sourceRef) || typeof meta.sourceRef.channel !== 'string') {
    return undefined;
  }

  const cleanChannel = meta.sourceRef.channel.trim();
  if (cleanChannel.length === 0) return undefined;

  return computeCanonicalTupleDedupeKey({
    channel: cleanChannel,
    tenantId: readOptionalSourceField(meta.sourceRef.tenantId),
    appId: readOptionalSourceField(meta.sourceRef.appId),
    accountId: readOptionalSourceField(meta.sourceRef.accountId),
    conversationId: readOptionalSourceField(meta.sourceRef.conversationId),
    threadId: readOptionalSourceField(meta.sourceRef.threadId),
    eventId: readOptionalSourceField(meta.sourceRef.eventId),
    actionId: readOptionalSourceField(meta.sourceRef.actionId),
  });
}

/** mountTasks 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountTasksInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/**
 * 幂等挂载 tasks 统一任务底座服务，并异步执行 `#762` schema_version 校验与工具注册（已挂载时直接返回）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export async function mountTasks(input: MountTasksInput): Promise<void> {
  if (input.ctx.get('tasks') !== undefined) return;

  const service = new TasksService(input.ctx);
  await service.init();
}
