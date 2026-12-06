/**
 * 积木 AI 机器人配置管理、外置 Webhook、飞书渠道状态与定时任务强类型契约定义（归位 web/types/）：
 * 1. 严格对齐后端 GET/PATCH ./api/bots、GET ./api/feishu/status 与 /api/scheduler/jobs* 接口；
 * 2. 调用方：web/types/Types.ts、web/core/BotAdminApi.ts、web/core/ApiClient.ts、
 *           web/plugins/bots-chat/BotConfigDrawer.tsx、BotSchedulerSection.tsx、BotChannelsSection.tsx。
 */

/** 机器人外置出站 Webhook 通知配置项。 */
export interface BotWebhookConfig {
  /** Webhook 条目唯一标识符。 */
  readonly id: string;
  /** Webhook 中文显示名称。 */
  readonly name: string;
  /** Webhook 目标回调地址（http:// 或 https://）。 */
  readonly url: string;
  /** 当前 Webhook 是否启用。 */
  readonly enabled: boolean;
}

/** 机器人绑定的飞书应用脱敏配置摘要。 */
export interface BotFeishuBinding {
  /** 飞书应用渠道是否启用。 */
  readonly enabled: boolean;
  /** 脱敏处理后的飞书 App ID。 */
  readonly appIdMasked: string;
}

/** PATCH ./api/bots/:botId 局部修改机器人配置入参。 */
export interface PatchBotConfigInput {
  /** 目标机器人配置唯一 ID。 */
  readonly botId: string;
  /** 可选新显示名称。 */
  readonly name?: string;
  /** 可选新默认模型标识。 */
  readonly model?: string;
  /** 可选新默认工作区 ID。 */
  readonly workspace?: string;
  /** 可选新系统提示词正文。 */
  readonly systemPrompt?: string;
  /** 可选外置中继 Worker 名称。 */
  readonly relayWorker?: string;
  /** 可选外置 Webhook 配置清单。 */
  readonly webhooks?: readonly BotWebhookConfig[];
}

/** PATCH ./api/bots/:botId 保存成功响应载荷（由调用方结合 BotProfile 使用）。 */
export interface PatchBotConfigResult<TBot> {
  /** 请求成功标记。 */
  readonly ok: boolean;
  /** 更新并热重载生效后的最新机器人配置。 */
  readonly bot: TBot;
}

/** 单条后台定时扫描任务数据结构（对齐后端 SchedulerTypes.ScheduledJob）。 */
export interface ScheduledJob {
  /** 20 位毫秒有序定时任务唯一编号。 */
  readonly id: string;
  /** 定时任务名称。 */
  readonly name: string;
  /** 执行间隔分钟数（整数，最小 1）。 */
  readonly intervalMinutes: number;
  /** 每次到点触发发送给后台会话的指令正文。 */
  readonly prompt: string;
  /** 归属工作区编号（空串由触发期按机器人默认工作区回退）。 */
  readonly workspaceId: string;
  /** 归属机器人编号。 */
  readonly botId: string;
  /** 可选覆盖模型标识。 */
  readonly model: string;
  /** 创建来源会话编号。 */
  readonly createdFromSessionId: string;
  /** 当前启停状态（true 启用 / false 暂停）。 */
  readonly enabled: boolean;
  /** 上次触发毫秒时间戳（尚未触发时为 null）。 */
  readonly lastRunAt: number | null;
  /** 最近一次触发创建的后台会话 20 位编号。 */
  readonly lastSessionId: string;
  /** 创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 最近更新毫秒时间戳。 */
  readonly updatedAt: number;
}

/** GET ./api/scheduler/jobs 查询参数。 */
export interface SchedulerListQuery {
  /** 可选启停过滤条件。 */
  readonly enabled?: boolean;
  /** 可选归属工作区筛选。 */
  readonly workspaceId?: string;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}

/** POST ./api/scheduler/jobs 新建定时任务请求参数。 */
export interface SchedulerCreateInput {
  /** 定时任务名称（必填非空）。 */
  readonly name: string;
  /** 执行间隔分钟数（整数 >= 1）。 */
  readonly intervalMinutes: number;
  /** 每次触发执行的提示词指令（必填非空）。 */
  readonly prompt: string;
  /** 可选绑定工作区编号。 */
  readonly workspaceId?: string;
  /** 可选绑定机器人编号。 */
  readonly botId?: string;
  /** 可选覆盖模型标识。 */
  readonly model?: string;
  /** 可选创建来源会话编号。 */
  readonly createdFromSessionId?: string;
  /** 可选初始启用状态（默认 true）。 */
  readonly enabled?: boolean;
}

/** PATCH ./api/scheduler/jobs/:id 局部更新定时任务请求参数。 */
export interface SchedulerUpdateInput {
  /** 目标定时任务 20 位编号。 */
  readonly id: string;
  /** 可选新任务名称。 */
  readonly name?: string;
  /** 可选新执行间隔分钟数。 */
  readonly intervalMinutes?: number;
  /** 可选新指令正文。 */
  readonly prompt?: string;
  /** 可选新归属工作区编号。 */
  readonly workspaceId?: string;
  /** 可选新归属机器人编号。 */
  readonly botId?: string;
  /** 可选新覆盖模型标识。 */
  readonly model?: string;
  /** 可选新启停状态开关。 */
  readonly enabled?: boolean;
}

/** DELETE ./api/scheduler/jobs/:id 删除定时任务结果。 */
export interface SchedulerDeleteResult {
  /** 请求成功标记。 */
  readonly ok: boolean;
  /** 删除确认标记。 */
  readonly deleted: boolean;
  /** 已删除任务编号。 */
  readonly id: string;
}

/** POST ./api/scheduler/jobs/:id/run 立即试跑定时任务响应。 */
export interface SchedulerTriggerResult {
  /** 触发成功标记。 */
  readonly ok: boolean;
  /** 定时任务编号。 */
  readonly jobId: string;
  /** 本次触发拉起的后台 work 会话 20 位编号。 */
  readonly sessionId: string;
  /** 后台会话实际归属工作区编号。 */
  readonly workspaceId: string;
  /** 后台会话生效机器人编号。 */
  readonly botId: string;
  /** 后台会话生效模型标识。 */
  readonly model: string;
  /** 本次触发毫秒时间戳。 */
  readonly triggeredAt: number;
  /** 更新 lastRunAt 与 lastSessionId 后的最新任务快照。 */
  readonly job: ScheduledJob;
}

/** GET ./api/feishu/status 单应用运行状态快照。 */
export interface FeishuAppStatus {
  /** 脱敏后的飞书 App ID 前缀。 */
  readonly appIdPrefix: string;
  /** 绑定的目标机器人 ID。 */
  readonly botId: string;
  /** 当前应用是否启用。 */
  readonly enabled: boolean;
  /** 长连接是否在线。 */
  readonly connected: boolean;
  /** SDK 实时连接生命周期状态。 */
  readonly sdkState?: string;
  /** 最近一次收到飞书事件毫秒时间戳。 */
  readonly lastEventAt: number;
  /** 累计处理消息条数。 */
  readonly processedCount: number;
  /** 累计重连次数。 */
  readonly reconnectCount: number;
  /** 最近一次脱敏后的连接错误摘要。 */
  readonly lastError: string;
}

/** GET ./api/feishu/status 总响应快照。 */
export interface FeishuStatusSnapshot {
  /** 接口成功标记。 */
  readonly ok: boolean;
  /** 飞书渠道总开关是否启用。 */
  readonly enabled: boolean;
  /** 心跳超时秒数。 */
  readonly pingTimeoutSec?: number;
  /** 各飞书应用运行态快照列表。 */
  readonly apps: readonly FeishuAppStatus[];
}
