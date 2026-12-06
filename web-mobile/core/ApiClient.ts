/**
 * 积木 AI 独立手机端统一业务接口客户端：
 * 1. 所有请求 100% 使用根相对路径 /api/...（适配 /m/、/m/index.html 与公网 FRPC 映射）；
 * 2. 调用方：web-mobile/stores/*、web-mobile/shared/*、web-mobile/views/*、web-mobile/App.tsx。
 */
import type * as types from '../types/Types.ts';
import * as botAdminApi from './BotAdminApi.ts';
import * as httpBase from './HttpBase.ts';
import * as workspaceApi from './WorkspaceApi.ts';

/** 读取本地缓存 Bearer 令牌函数透传。 */
export const getSavedAuthToken = httpBase.getSavedAuthToken;

/** 保存或清除本地 Bearer 令牌函数透传。 */
export const saveAuthToken = httpBase.saveAuthToken;

/** 订阅全局 401 未鉴权回调透传。 */
export const onUnauthorized = httpBase.onUnauthorized;

/** 拉取工作区列表接口透传。 */
export const fetchWorkspaces = workspaceApi.fetchWorkspaces;

/** 创建工作区接口透传。 */
export const createWorkspace = workspaceApi.createWorkspace;

/** 拉取工作区相对文件清单接口透传。 */
export const fetchWorkspaceFiles = workspaceApi.fetchWorkspaceFiles;

/** 拉取工作区树形会话目录接口透传。 */
export const fetchWorkspaceSessionMap = workspaceApi.fetchWorkspaceSessionMap;

/** 工作区发起根会话或分叉子会话接口透传。 */
export const startOrForkWorkspaceSession = workspaceApi.startOrForkWorkspaceSession;

/** 更新机器人配置写回 config.yaml 接口透传。 */
export const patchBotConfig = botAdminApi.patchBotConfig;

/** 查询定时扫描任务列表接口透传。 */
export const listSchedulerJobs = botAdminApi.listSchedulerJobs;

/** 新建定时扫描任务接口透传。 */
export const createSchedulerJob = botAdminApi.createSchedulerJob;

/** 更新定时扫描任务接口透传。 */
export const patchSchedulerJob = botAdminApi.patchSchedulerJob;

/** 删除定时扫描任务接口透传。 */
export const deleteSchedulerJob = botAdminApi.deleteSchedulerJob;

/** 手动立即试跑定时扫描任务接口透传。 */
export const runSchedulerJob = botAdminApi.runSchedulerJob;

/** 查询飞书渠道脱敏连接状态快照接口透传。 */
export const fetchFeishuStatus = botAdminApi.fetchFeishuStatus;

/**
 * 规整可选静默布尔开关（内部辅助）。
 * @param input 可选配置对象。
 * @returns 是否静默输出日志。
 */
function isSilentFlag(input?: {
  /** 是否静默 HTTP 日志。 */
  readonly silent?: boolean;
}): boolean {
  return input !== undefined && input.silent === true;
}

/**
 * 拉取服务端健康探针与路径/插件摘要（GET /api/health）。
 * 调用方：web-mobile/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 后端健康状态响应。
 */
export function fetchHealth(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.HealthInfo> {
  return httpBase.requestJson<types.HealthInfo>({
    path: '/api/health',
    reason: '探测后端服务健康态与能力清单',
    silent: isSilentFlag(input),
  });
}

/**
 * 探测当前访问请求鉴权状态（GET /api/auth/me）。
 * 调用方：web-mobile/stores/UiStore.ts。
 * @param input 可选静默日志开关。
 * @returns 当前登录用户与鉴权状态。
 */
export function fetchAuthMe(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.AuthMeResponse> {
  return httpBase.requestJson<types.AuthMeResponse>({
    path: '/api/auth/me',
    reason: '探测手机端访问鉴权状态',
    silent: isSilentFlag(input),
    suppressAuthEvent: true,
  });
}

/**
 * 读取持久化前端偏好设置（GET /api/auth/preferences）。
 * 调用方：web-mobile/stores/UiPrefsHelper.ts。
 * @param input 可选静默日志开关。
 * @returns 偏好字典对象。
 */
export async function fetchPreferences(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.WebPreferences> {
  const res = await httpBase.requestJson<{ readonly preferences?: types.WebPreferences }>({
    path: '/api/auth/preferences',
    reason: '加载持久化的手机端主题偏好',
    silent: isSilentFlag(input),
  });
  if (res.preferences !== undefined) return res.preferences;

  return {};
}

/**
 * 增量保存前端偏好设置至 SQLite（PATCH /api/auth/preferences）。
 * 调用方：web-mobile/stores/UiPrefsHelper.ts。
 * @param input 待合并的偏好字段补丁。
 * @returns 服务端保存后的最新偏好对象。
 */
export async function patchPreferences(input: {
  /** 待增量写入的偏好补丁对象。 */
  readonly preferences: types.WebPreferences;
}): Promise<types.WebPreferences> {
  const res = await httpBase.requestJson<{ readonly preferences?: types.WebPreferences }>({
    path: '/api/auth/preferences',
    method: 'PATCH',
    body: { preferences: input.preferences },
    reason: '持久化手机端界面主题偏好',
  });
  if (res.preferences !== undefined) return res.preferences;

  return input.preferences;
}

/**
 * 拉取全部已配置的机器人列表（GET /api/bots）。
 * 调用方：web-mobile/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 机器人摘要数组。
 */
export async function fetchBots(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<readonly types.BotProfile[]> {
  const res = await httpBase.requestJson<{ readonly bots?: readonly types.BotProfile[] }>({
    path: '/api/bots',
    reason: '获取机器人列表',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.bots;
  if (res.bots === undefined || !Array.isArray(rawList)) return [];

  return res.bots;
}

/**
 * 拉取全部可用脱敏模型列表（GET /api/models）。
 * 调用方：web-mobile/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 可用模型条目数组。
 */
export async function fetchModels(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<readonly types.ModelOptionItem[]> {
  const res = await httpBase.requestJson<{ readonly models?: readonly types.ModelOptionItem[] }>({
    path: '/api/models',
    reason: '获取全部可用供应商模型列表',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.models;
  if (res.models === undefined || !Array.isArray(rawList)) return [];

  return res.models;
}

/**
 * 拉取全部已注册工具目录清单（GET /api/tools）。
 * 调用方：web-mobile/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 工具元数据条目数组。
 */
export async function fetchTools(input?: {
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<readonly types.ToolCatalogEntry[]> {
  const res = await httpBase.requestJson<{ readonly tools?: readonly types.ToolCatalogEntry[] }>({
    path: '/api/tools',
    reason: '获取全部已注册工具清单',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.tools;
  if (res.tools === undefined || !Array.isArray(rawList)) return [];

  return res.tools;
}

/**
 * 分机器人拉取统一连续聊天流消息（GET /api/bots/:botId/messages）。
 * 调用方：web-mobile/stores/ChatStore.ts。
 * @param input 目标机器人 ID、返回条数上限与可选静默开关。
 * @returns 按时间升序排列的连续聊天消息数组。
 */
export async function fetchBotMessages(input: {
  /** 目标机器人唯一 ID。 */
  readonly botId: string;
  /** 可选返回消息条数上限。 */
  readonly limit?: number;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<readonly types.BotChatMessage[]> {
  const cleanBotId = encodeURIComponent(input.botId.trim());
  const params = new URLSearchParams();
  if (input.limit !== undefined && input.limit > 0) {
    params.set('limit', String(input.limit));
  }
  let path = `/api/bots/${cleanBotId}/messages`;
  const queryStr = params.toString();
  if (queryStr.length > 0) {
    path = `/api/bots/${cleanBotId}/messages?${queryStr}`;
  }
  const res = await httpBase.requestJson<{ readonly messages?: readonly types.BotChatMessage[] }>({
    path,
    reason: '拉取机器人统一连续聊天消息流',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.messages;
  if (res.messages === undefined || !Array.isArray(rawList)) return [];

  return res.messages;
}

/**
 * 拉取单个会话详情与完整历史消息轨迹（GET /api/sessions/:id）。
 * 调用方：ChatPollHelper.ts、ChatDispatchHelper.ts、useWorkspaceSessionDetail.ts。
 * @param input 目标 20 位会话编号与可选静默开关。
 * @returns 完整会话详情对象。
 */
export async function fetchSessionDetail(input: {
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.SessionDetail> {
  const cleanId = encodeURIComponent(input.sessionId);
  const res = await httpBase.requestJson<{ readonly session: types.SessionDetail }>({
    path: `/api/sessions/${cleanId}`,
    reason: '读取会话详情与历史消息记录',
    silent: isSilentFlag(input),
  });
  return res.session;
}

/**
 * 异步提交一条对话消息（POST /api/message/async）。
 * 调用方：web-mobile/stores/ChatDispatchHelper.ts。
 * @param input 目标机器人、可选覆盖模型、可选续聊/分叉会话编号与文本正文。
 * @returns 异步受理结果（含 20 位会话编号）。
 */
export function sendMessageAsync(input: {
  /** 目标机器人 ID。 */
  readonly botId: string;
  /** 可选覆盖模型标识。 */
  readonly model?: string;
  /** 可选目标会话编号。 */
  readonly sessionId?: string;
  /** 可选分叉来源 20 位会话编号。 */
  readonly forkFromSessionId?: string;
  /** 发送正文文本。 */
  readonly text: string;
}): Promise<types.SendMessageAsyncResult> {
  const body: Record<string, string> = { bot: input.botId, text: input.text };
  if (input.model !== undefined && input.model.trim().length > 0) {
    body.model = input.model.trim();
  }
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.trim().length > 0) {
    body.forkFromSessionId = input.forkFromSessionId.trim();
  }
  if (body.forkFromSessionId === undefined && input.sessionId !== undefined && input.sessionId.trim().length > 0) {
    body.sessionId = input.sessionId.trim();
  }
  return httpBase.requestJson<types.SendMessageAsyncResult>({
    path: '/api/message/async',
    method: 'POST',
    body,
    reason: '提交异步对话消息',
  });
}

/**
 * 向已有会话继续追加多轮消息并支持动态覆盖本轮模型（POST /api/sessions/:id/messages）。
 * 调用方：web-mobile/views/workspaces/MobileWorkspaceSessionComposer.tsx。
 * @param input 目标会话编号、本轮用户正文、可选覆盖模型与可选机器人 ID。
 * @returns HTTP 202 异步续聊受理回执。
 */
export function appendSessionMessage(
  input: types.AppendSessionMessageInput,
): Promise<types.AppendSessionMessageResult> {
  const safeId = encodeURIComponent(input.sessionId.trim());
  const body: Record<string, string> = { text: input.text };
  if (input.model !== undefined && input.model.trim().length > 0) {
    body.model = input.model.trim();
  }
  if (input.botId !== undefined && input.botId.trim().length > 0) {
    body.botId = input.botId.trim();
  }
  return httpBase.requestJson<types.AppendSessionMessageResult>({
    path: `/api/sessions/${safeId}/messages`,
    method: 'POST',
    body,
    reason: `向已有会话 ${input.sessionId.trim()} 追加多轮对话消息`,
  });
}

/**
 * 主动停止正在运行的会话（POST /api/sessions/:id/stop）。
 * 调用方：web-mobile/stores/ChatDispatchHelper.ts、MobileWorkspacesView.tsx。
 * @param input 目标会话编号。
 * @returns 停止执行结果。
 */
export function stopSession(input: {
  /** 待手动停止的 20 位会话编号。 */
  readonly sessionId: string;
}): Promise<types.StopSessionResult> {
  const cleanId = encodeURIComponent(input.sessionId);
  return httpBase.requestJson<types.StopSessionResult>({
    path: `/api/sessions/${cleanId}/stop`,
    method: 'POST',
    body: {},
    reason: '手动停止会话模型生成',
  });
}

/**
 * 局部更新会话标题或归档隐藏状态（PATCH /api/sessions/:id）。
 * 调用方：web-mobile/stores/WorkspaceStore.ts。
 * @param input 会话编号、可选归档标记与可选新标题文本。
 * @returns 服务端保存后的会话标题与归档状态摘要。
 */
export function patchSession(input: types.PatchSessionInput): Promise<types.PatchSessionResult> {
  const cleanId = encodeURIComponent(input.sessionId.trim());
  const body: Record<string, unknown> = {};
  if (input.archived !== undefined) {
    body.archived = input.archived;
  }
  if (input.title !== undefined) {
    body.title = input.title.trim();
  }
  return httpBase.requestJson<types.PatchSessionResult>({
    path: `/api/sessions/${cleanId}`,
    method: 'PATCH',
    body,
    reason: `更新会话 ${input.sessionId.trim()} 的标题或归档状态`,
  });
}

/**
 * 读取指定 20 位会话的完整服务端切片执行轨迹日志（GET /api/sessions/:id/log）。
 * 调用方：web-mobile/stores/SessionLogStore.ts。
 * @param input 目标会话编号与可选静默开关。
 * @returns 切片文件路径、按行切分日志正文与 N 层结构化调用树步骤。
 */
export async function fetchSessionLog(input: {
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.SessionLogResponse> {
  const cleanId = encodeURIComponent(input.sessionId);
  const res = await httpBase.requestJson<Partial<types.SessionLogResponse>>({
    path: `/api/sessions/${cleanId}/log`,
    reason: '读取单会话完整服务端执行轨迹日志',
    silent: isSilentFlag(input),
  });
  let lines: readonly string[] = [];
  const rawLines: unknown = res.lines;
  if (res.lines !== undefined && Array.isArray(rawLines)) {
    lines = res.lines;
  }
  let logPath = '';
  if (typeof res.logPath === 'string') {
    logPath = res.logPath;
  }
  let treeSteps: readonly types.StructuredTraceStep[] | undefined;
  const rawTreeSteps: unknown = res.treeSteps;
  if (res.treeSteps !== undefined && Array.isArray(rawTreeSteps)) {
    treeSteps = res.treeSteps;
  }
  return {
    ok: res.ok === true,
    sessionId: input.sessionId,
    logPath,
    lines,
    treeSteps,
  };
}

/**
 * 读取单条总线日志对应的脱敏完整载荷 JSON 快照（GET /api/logs/payload/:date/:file）。
 * 调用方：web-mobile/shared/MobileTraceOverlay.tsx。
 * @param input 日期目录名（8 位数字）与 JSON 文件名。
 * @returns 脱敏后的完整 JSON 数据对象。
 */
export async function fetchLogPayload(input: {
  /** 8 位日期目录名（YYYYMMDD）。 */
  readonly date: string;
  /** 载荷快照 JSON 文件名。 */
  readonly file: string;
}): Promise<unknown> {
  const safeDate = encodeURIComponent(input.date);
  const safeFile = encodeURIComponent(input.file);
  const res = await httpBase.requestJson<{ readonly data?: unknown }>({
    path: `/api/logs/payload/${safeDate}/${safeFile}`,
    reason: '查看总线载荷完整脱敏 JSON 快照',
    silent: true,
  });
  return res.data;
}
