/**
 * 积木 AI 机器人配置更新、后台定时任务 CRUD 与飞书状态查询 API 客户端（归位 web/core/）：
 * 1. 封装 PATCH ./api/bots/:botId、/api/scheduler/jobs* 全套 CRUD/试跑与 GET ./api/feishu/status；
 * 2. 全部采用单对象入参，透传至 web/core/ApiClient.ts 统一导出；
 * 3. 调用方：web/core/ApiClient.ts、web/plugins/bots-chat/BotConfigDrawer.tsx、BotSchedulerSection.tsx。
 */
import type * as types from '../types/Types.ts';
import * as httpBase from './HttpBase.ts';

/**
 * 局部更新指定机器人配置并持久化写回 config.yaml（PATCH ./api/bots/:botId）。
 * 调用方：web/plugins/bots-chat/BotConfigDrawer.tsx。
 * @param input 目标机器人 ID 与待更新配置字段。
 * @returns 保存并热重载生效后的最新机器人配置。
 */
export function patchBotConfig(
  input: types.PatchBotConfigInput,
): Promise<types.PatchBotConfigResult<types.BotProfile>> {
  const cleanBotId = encodeURIComponent(input.botId.trim());
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) {
    body.name = input.name;
  }
  if (input.model !== undefined) {
    body.model = input.model;
  }
  if (input.workspace !== undefined) {
    body.workspace = input.workspace;
  }
  if (input.systemPrompt !== undefined) {
    body.systemPrompt = input.systemPrompt;
  }
  if (input.relayWorker !== undefined) {
    body.relayWorker = input.relayWorker;
  }
  if (input.webhooks !== undefined) {
    body.webhooks = input.webhooks;
  }
  return httpBase.requestJson<types.PatchBotConfigResult<types.BotProfile>>({
    path: `./api/bots/${cleanBotId}`,
    method: 'PATCH',
    body,
    reason: `更新机器人 ${input.botId.trim()} 基础与渠道配置`,
  });
}

/**
 * 查询后台定时扫描任务列表（GET ./api/scheduler/jobs）。
 * 调用方：web/plugins/bots-chat/BotSchedulerSection.tsx。
 * @param input 可选启停过滤、工作区过滤与静默开关。
 * @returns 定时任务列表数组。
 */
export async function listSchedulerJobs(
  input?: types.SchedulerListQuery,
): Promise<readonly types.ScheduledJob[]> {
  const params = new URLSearchParams();
  if (input !== undefined && input.enabled !== undefined) {
    params.set('enabled', String(input.enabled));
  }
  if (input !== undefined && input.workspaceId !== undefined && input.workspaceId.trim().length > 0) {
    params.set('workspaceId', input.workspaceId.trim());
  }
  let path = './api/scheduler/jobs';
  const queryStr = params.toString();
  if (queryStr.length > 0) {
    path = `./api/scheduler/jobs?${queryStr}`;
  }
  const silent = input !== undefined && input.silent === true;
  const res = await httpBase.requestJson<{ readonly jobs?: readonly types.ScheduledJob[] }>({
    path,
    reason: '查询后台定时任务规则列表',
    silent,
  });
  const rawList: unknown = res.jobs;
  if (res.jobs === undefined || !Array.isArray(rawList)) return [];

  return res.jobs;
}

/**
 * 新建后台定时扫描任务（POST ./api/scheduler/jobs）。
 * 调用方：web/plugins/bots-chat/BotSchedulerSection.tsx。
 * @param input 定时任务名称、间隔分钟数、指令与归属配置。
 * @returns 创建并落库后的完整定时任务对象。
 */
export async function createSchedulerJob(
  input: types.SchedulerCreateInput,
): Promise<types.ScheduledJob> {
  const body: Record<string, unknown> = {
    name: input.name,
    intervalMinutes: input.intervalMinutes,
    prompt: input.prompt,
  };
  if (input.workspaceId !== undefined) {
    body.workspaceId = input.workspaceId;
  }
  if (input.botId !== undefined) {
    body.botId = input.botId;
  }
  if (input.model !== undefined) {
    body.model = input.model;
  }
  if (input.createdFromSessionId !== undefined) {
    body.createdFromSessionId = input.createdFromSessionId;
  }
  if (input.enabled !== undefined) {
    body.enabled = input.enabled;
  }
  const res = await httpBase.requestJson<{ readonly job: types.ScheduledJob }>({
    path: './api/scheduler/jobs',
    method: 'POST',
    body,
    reason: '新建后台定时扫描任务',
  });
  return res.job;
}

/**
 * 局部更新定时扫描任务（PATCH ./api/scheduler/jobs/:id）。
 * 调用方：web/plugins/bots-chat/BotSchedulerSection.tsx。
 * @param input 目标任务 ID 及待修改字段。
 * @returns 更新后的完整定时任务对象。
 */
export async function patchSchedulerJob(
  input: types.SchedulerUpdateInput,
): Promise<types.ScheduledJob> {
  const cleanId = encodeURIComponent(input.id.trim());
  const body: Record<string, unknown> = {};
  if (input.name !== undefined) {
    body.name = input.name;
  }
  if (input.intervalMinutes !== undefined) {
    body.intervalMinutes = input.intervalMinutes;
  }
  if (input.prompt !== undefined) {
    body.prompt = input.prompt;
  }
  if (input.workspaceId !== undefined) {
    body.workspaceId = input.workspaceId;
  }
  if (input.botId !== undefined) {
    body.botId = input.botId;
  }
  if (input.model !== undefined) {
    body.model = input.model;
  }
  if (input.enabled !== undefined) {
    body.enabled = input.enabled;
  }
  const res = await httpBase.requestJson<{ readonly job: types.ScheduledJob }>({
    path: `./api/scheduler/jobs/${cleanId}`,
    method: 'PATCH',
    body,
    reason: `更新定时任务 ${input.id.trim()}`,
  });
  return res.job;
}

/**
 * 删除指定后台定时扫描任务（DELETE ./api/scheduler/jobs/:id）。
 * 调用方：web/plugins/bots-chat/BotSchedulerSection.tsx。
 * @param input 目标定时任务编号包装对象。
 * @returns 删除结果确认对象。
 */
export function deleteSchedulerJob(input: {
  /** 待删除的 20 位定时任务编号。 */
  readonly id: string;
}): Promise<types.SchedulerDeleteResult> {
  const cleanId = encodeURIComponent(input.id.trim());
  return httpBase.requestJson<types.SchedulerDeleteResult>({
    path: `./api/scheduler/jobs/${cleanId}`,
    method: 'DELETE',
    reason: `删除定时任务 ${input.id.trim()}`,
  });
}

/**
 * 手动立即试跑指定后台定时任务（POST ./api/scheduler/jobs/:id/run）。
 * 调用方：web/plugins/bots-chat/BotSchedulerSection.tsx。
 * @param input 目标定时任务编号包装对象。
 * @returns 本次触发生成的会话 ID 与最新任务快照。
 */
export function runSchedulerJob(input: {
  /** 待立即触发的 20 位定时任务编号。 */
  readonly id: string;
}): Promise<types.SchedulerTriggerResult> {
  const cleanId = encodeURIComponent(input.id.trim());
  return httpBase.requestJson<types.SchedulerTriggerResult>({
    path: `./api/scheduler/jobs/${cleanId}/run`,
    method: 'POST',
    body: {},
    reason: `手动立即运行定时任务 ${input.id.trim()}`,
  });
}

/**
 * 查询飞书渠道脱敏连接状态快照（GET ./api/feishu/status）。
 * 调用方：web/plugins/bots-chat/BotChannelsSection.tsx。
 * @param input 可选静默日志开关。
 * @returns 飞书多应用运行状态快照。
 */
export async function fetchFeishuStatus(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.FeishuStatusSnapshot> {
  const silent = input !== undefined && input.silent === true;
  const res = await httpBase.requestJson<Partial<types.FeishuStatusSnapshot>>({
    path: './api/feishu/status',
    reason: '查询飞书多应用脱敏状态快照',
    silent,
  });
  let apps: readonly types.FeishuAppStatus[] = [];
  if (Array.isArray(res.apps)) {
    apps = res.apps;
  }
  return {
    ok: res.ok === true,
    enabled: res.enabled === true,
    pingTimeoutSec: res.pingTimeoutSec,
    apps,
  };
}
