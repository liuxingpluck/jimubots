/**
 * 积木 AI 极简后台定时扫描插件（Scheduler）强类型契约定义：
 * 1. 核心职责：定义定时扫描任务记录、筛选条件、增删改查单对象入参、手动触发与到期扫描结果类型；
 * 2. 领域对齐：坚守「会话 = 最低原子 → 归属工作区 → 关联 Bot」，全链路保留 createdFromSessionId 溯源；
 * 3. 核心导出：ScheduledJob / SchedulerMountConfig / SchedulerApi 等契约接口。
 */

/** 定时扫描插件挂载配置项（供 CreateAppOptions.scheduler 与测试探针按需控制自动扫描）。 */
export interface SchedulerMountConfig {
  readonly autoStart?: boolean;         /** 是否在挂载时自动启动 30 秒定时扫描循环（默认 true） */
  readonly scanIntervalMs?: number;     /** 可选扫描轮询间隔毫秒数（缺省 30000 毫秒） */
}

/** 单条后台定时扫描任务对外结构。 */
export interface ScheduledJob {
  readonly id: string;                      /** 20 位毫秒有序定时任务唯一编号 */
  readonly name: string;                    /** 定时任务名称 */
  readonly intervalMinutes: number;         /** 执行间隔分钟数（最小 1） */
  readonly prompt: string;                  /** 每次定时触发发给后台会话的指令与约束 */
  readonly workspaceId: string;             /** 归属工作区编号（默认 default） */
  readonly botId: string;                   /** 可选归属机器人编号（空串走默认机器人） */
  readonly model: string;                   /** 可选覆盖模型标识（空串用机器人或全局默认模型） */
  readonly createdFromSessionId: string;    /** 创建来源会话编号（用于全链路溯源） */
  readonly enabled: boolean;                /** 是否启用（true 启用 / false 暂停） */
  readonly lastRunAt: number | null;        /** 上次触发毫秒时间戳（尚未触发时为 null） */
  readonly lastSessionId: string;           /** 最近一次触发生成的后台会话编号 */
  readonly createdAt: number;               /** 创建毫秒时间戳 */
  readonly updatedAt: number;               /** 最近更新毫秒时间戳 */
}

/** 查询定时任务列表单对象入参。 */
export interface SchedulerListQuery {
  readonly enabled?: boolean;       /** 可选启停过滤（省略则返回全部规则） */
  readonly workspaceId?: string;    /** 可选按归属工作区编号过滤 */
}

/** 查询定时任务列表返回结果。 */
export interface SchedulerListResult {
  readonly ok: boolean;                      /** 查询成功标记 */
  readonly count: number;                    /** 命中条件的定时任务条数 */
  readonly jobs: readonly ScheduledJob[];    /** 定时任务规则数组 */
}

/** 新建定时扫描任务单对象入参。 */
export interface SchedulerCreateInput {
  readonly name: string;                     /** 定时任务名称（必填非空） */
  readonly intervalMinutes: number;          /** 执行间隔分钟数（整数，最小 1） */
  readonly prompt: string;                   /** 每次到点发给后台会话的指令与约束（必填非空） */
  readonly workspaceId?: string;             /** 可选归属工作区编号（缺省 default） */
  readonly botId?: string;                   /** 可选归属机器人编号（空串走默认机器人） */
  readonly model?: string;                   /** 可选覆盖模型标识（空串走机器人或全局默认模型） */
  readonly createdFromSessionId?: string;    /** 可选创建来源会话编号（用于全链路溯源） */
  readonly enabled?: boolean;                /** 可选初始启用状态（默认 true） */
}

/** 局部更新定时扫描任务单对象入参。 */
export interface SchedulerUpdateInput {
  readonly id: string;                  /** 目标定时任务 20 位编号 */
  readonly name?: string;               /** 可选新定时任务名称 */
  readonly intervalMinutes?: number;    /** 可选新执行间隔分钟数（整数，最小 1） */
  readonly prompt?: string;             /** 可选新触发指令正文 */
  readonly workspaceId?: string;        /** 可选新归属工作区编号 */
  readonly botId?: string;              /** 可选新归属机器人编号 */
  readonly model?: string;              /** 可选新覆盖模型标识 */
  readonly enabled?: boolean;           /** 可选新启停状态 */
}

/** 删除定时扫描任务返回结果。 */
export interface SchedulerDeleteResult {
  readonly deleted: boolean;    /** 删除完成标记 */
  readonly id: string;          /** 已删除的目标定时任务编号 */
}

/** 触发单条定时任务拉起后台 work 会话的返回结果。 */
export interface SchedulerTriggerResult {
  readonly ok: boolean;             /** 触发成功标记 */
  readonly jobId: string;           /** 本次触发的定时任务编号 */
  readonly sessionId: string;       /** 本次触发创建的后台 work 会话 20 位编号 */
  readonly workspaceId: string;     /** 后台会话归属工作区编号 */
  readonly botId: string;           /** 后台会话生效机器人编号 */
  readonly model: string;           /** 后台会话生效模型标识 */
  readonly triggeredAt: number;     /** 本次触发毫秒时间戳 */
  readonly job: ScheduledJob;       /** 回写 lastRunAt 与 lastSessionId 后的最新任务快照 */
}

/** 单轮到期定时任务扫描返回摘要。 */
export interface SchedulerScanResult {
  readonly scanned: number;                                 /** 本轮扫描到的启用定时任务总数 */
  readonly triggered: readonly SchedulerTriggerResult[];    /** 本轮到期并成功触发的任务结果列表 */
}

/** Scheduler 后台定时扫描服务对外暴露的白名单接口（与 manifest.exports 严格一致）。 */
export interface SchedulerApi {
  listJobs(input?: SchedulerListQuery): SchedulerListResult;    /** 列出全部或筛选后的定时任务规则 */
  getJob(id: string): ScheduledJob | undefined;                 /** 按编号读取单条定时任务规则 */
  createJob(input: SchedulerCreateInput): ScheduledJob;         /** 新建一条定时扫描任务规则 */
  updateJob(input: SchedulerUpdateInput): ScheduledJob;         /** 局部更新定时任务字段或启停状态 */
  deleteJob(id: string): SchedulerDeleteResult;                 /** 删除指定定时任务规则 */
  triggerJobNow(jobId: string): SchedulerTriggerResult;         /** 立即触发指定任务拉起后台 work 会话 */
  scanDueJobs(nowMs?: number): SchedulerScanResult;             /** 执行一次到期任务扫描并触发到期规则 */
}
