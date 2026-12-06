/**
 * 积木 AI 前端统一业务接口客户端：
 * 1. 完整封装 ch_web_api 健康、鉴权、偏好、机器人、会话、多轮续聊（POST ./api/sessions/:id/messages）、
 *    对话与配置接口（全单对象传参）；
 * 2. 所有类型均来自 web/types/，零反向依赖 plugins/ 或 stores/；
 * 3. 调用方：web/stores/*、web/shared/SessionLogDrawer.tsx、web/plugins/*、web/App.tsx。
 */
import type * as mapTypes from '../types/MapTypes.ts';
import type * as types from '../types/Types.ts';
import * as botAdminApi from './BotAdminApi.ts';
import * as httpBase from './HttpBase.ts';
import * as sessionTraceApi from './SessionTraceApi.ts';
import * as workspaceApi from './WorkspaceApi.ts';

/** 读取、保存与监听全局 401 鉴权令牌函数透传。 */
export const getSavedAuthToken = httpBase.getSavedAuthToken;
export const saveAuthToken = httpBase.saveAuthToken;
export const onUnauthorized = httpBase.onUnauthorized;

/** 工作区管理与树形会话地图接口透传。 */
export const fetchWorkspaces = workspaceApi.fetchWorkspaces;
export const createWorkspace = workspaceApi.createWorkspace;
export const fetchWorkspaceFiles = workspaceApi.fetchWorkspaceFiles;
export const fetchWorkspaceSessionMap = workspaceApi.fetchWorkspaceSessionMap;
export const startOrForkWorkspaceSession = workspaceApi.startOrForkWorkspaceSession;

/** 机器人配置、定时任务 CRUD 与飞书渠道状态接口透传。 */
export const patchBotConfig = botAdminApi.patchBotConfig;
export const listSchedulerJobs = botAdminApi.listSchedulerJobs;
export const createSchedulerJob = botAdminApi.createSchedulerJob;
export const patchSchedulerJob = botAdminApi.patchSchedulerJob;
export const deleteSchedulerJob = botAdminApi.deleteSchedulerJob;
export const runSchedulerJob = botAdminApi.runSchedulerJob;
export const fetchFeishuStatus = botAdminApi.fetchFeishuStatus;

/** 会话执行轨迹、可读审计 Markdown、提示词文件全文与 VSCode 跳转接口透传。 */
export const fetchSessionLog = sessionTraceApi.fetchSessionLog;
export const fetchSessionReadableMd = sessionTraceApi.fetchSessionReadableMd;
export const fetchSessionPromptArtifact = sessionTraceApi.fetchSessionPromptArtifact;
export const fetchLogPayload = sessionTraceApi.fetchLogPayload;
export const openInVscode = sessionTraceApi.openInVscode;

/**
 * 规整可选静默布尔开关（内部辅助）。
 * @param input 可选配置对象。
 * @returns 是否静默输出日志。
 */
function isSilentFlag(input?: { readonly silent?: boolean }): boolean {
  return input !== undefined && input.silent === true;
}

/**
 * 拉取服务端健康探针与路径/插件摘要（GET ./api/health）。
 * 调用方：web/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 后端健康状态响应。
 */
export function fetchHealth(input?: { readonly silent?: boolean }): Promise<types.HealthInfo> {
  return httpBase.requestJson<types.HealthInfo>({
    path: './api/health',
    reason: '探测后端服务健康态与能力清单',
    silent: isSilentFlag(input),
  });
}

/**
 * 探测当前访问请求鉴权状态（GET ./api/auth/me）。
 * 调用方：web/stores/UiStore.ts。
 * @param input 可选静默日志开关。
 * @returns 当前登录用户与鉴权状态。
 */
export function fetchAuthMe(input?: { readonly silent?: boolean }): Promise<types.AuthMeResponse> {
  return httpBase.requestJson<types.AuthMeResponse>({
    path: './api/auth/me',
    reason: '探测当前浏览器鉴权身份',
    silent: isSilentFlag(input),
    suppressAuthEvent: true,
  });
}

/**
 * 读取持久化前端偏好设置（GET ./api/auth/preferences）。
 * 调用方：web/stores/UiPrefsHelper.ts。
 * @param input 可选静默日志开关。
 * @returns 偏好字典对象。
 */
export async function fetchPreferences(input?: { readonly silent?: boolean }): Promise<types.WebPreferences> {
  const res = await httpBase.requestJson<{ readonly preferences?: types.WebPreferences }>({
    path: './api/auth/preferences',
    reason: '加载持久化的主题与引导进度偏好',
    silent: isSilentFlag(input),
  });
  if (res.preferences !== undefined) return res.preferences;

  return {};
}

/**
 * 增量保存前端偏好设置至 SQLite（PATCH ./api/auth/preferences）。
 * 调用方：web/stores/UiPrefsHelper.ts。
 * @param input 待合并的偏好字段补丁。
 * @returns 服务端保存后的最新偏好对象。
 */
export async function patchPreferences(input: {
  readonly preferences: types.WebPreferences;  /** 待增量写入的偏好补丁对象 */
}): Promise<types.WebPreferences> {
  const res = await httpBase.requestJson<{ readonly preferences?: types.WebPreferences }>({
    path: './api/auth/preferences',
    method: 'PATCH',
    body: { preferences: input.preferences },
    reason: '持久化界面主题与引导进度',
  });
  if (res.preferences !== undefined) return res.preferences;

  return input.preferences;
}

/**
 * 拉取全部已配置的机器人列表（GET ./api/bots）。
 * 调用方：web/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 机器人摘要数组。
 */
export async function fetchBots(input?: { readonly silent?: boolean }): Promise<readonly types.BotProfile[]> {
  const res = await httpBase.requestJson<{ readonly bots?: readonly types.BotProfile[] }>({
    path: './api/bots',
    reason: '获取机器人列表',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.bots;
  if (res.bots === undefined || !Array.isArray(rawList)) return [];

  return res.bots;
}

/**
 * 拉取全部可用脱敏模型列表（GET ./api/models）。
 * 调用方：web/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 可用模型条目数组。
 */
export async function fetchModels(input?: { readonly silent?: boolean }): Promise<readonly types.ModelOptionItem[]> {
  const res = await httpBase.requestJson<{ readonly models?: readonly types.ModelOptionItem[] }>({
    path: './api/models',
    reason: '获取全部可用供应商模型列表',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.models;
  if (res.models === undefined || !Array.isArray(rawList)) return [];

  return res.models;
}

/**
 * 拉取全部已注册工具目录清单（GET ./api/tools）。
 * 调用方：web/stores/BotStore.ts。
 * @param input 可选静默日志开关。
 * @returns 工具元数据条目数组。
 */
export async function fetchTools(input?: { readonly silent?: boolean }): Promise<readonly types.ToolCatalogEntry[]> {
  const res = await httpBase.requestJson<{ readonly tools?: readonly types.ToolCatalogEntry[] }>({
    path: './api/tools',
    reason: '获取全部已注册工具清单',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.tools;
  if (res.tools === undefined || !Array.isArray(rawList)) return [];

  return res.tools;
}

/**
 * 分机器人拉取统一连续聊天流消息（GET ./api/bots/:botId/messages）。
 * 调用方：web/stores/ChatStore.ts。
 * @param input 目标机器人 ID、返回条数上限与可选静默开关。
 * @returns 按时间升序排列的连续聊天消息数组。
 */
export async function fetchBotMessages(input: {
  readonly botId: string;    /** 目标机器人唯一 ID */
  readonly limit?: number;   /** 可选返回消息条数上限 */
  readonly silent?: boolean; /** 是否静默输出 HTTP 日志 */
}): Promise<readonly types.BotChatMessage[]> {
  const cleanBotId = encodeURIComponent(input.botId.trim());
  const params = new URLSearchParams();
  if (input.limit !== undefined && input.limit > 0) {
    params.set('limit', String(input.limit));
  }
  let path = `./api/bots/${cleanBotId}/messages`;
  const queryStr = params.toString();
  if (queryStr.length > 0) {
    path = `./api/bots/${cleanBotId}/messages?${queryStr}`;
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
 * 拉取指定机器人的会话地图快照（GET ./api/sessions/map）。
 * 调用方：web/stores/MapStore.ts。
 * @param input 可选机器人 ID、节点数上限与静默开关。
 * @returns 会话地图节点与连线快照。
 */
export async function fetchSessionMap(input?: {
  readonly botId?: string;           /** 可选筛选的机器人 ID */
  readonly limit?: number;           /** 可选最大返回节点数 */
  readonly includeArchived?: boolean; /** 是否包含已归档会话节点 */
  readonly silent?: boolean;         /** 是否静默输出 HTTP 日志 */
}): Promise<mapTypes.SessionMapSnapshot> {

  //==========================================================
  //  1. 拼装会话地图查询参数并发起 GET 请求
  //==========================================================
  const params = new URLSearchParams();
  if (input !== undefined && input.botId !== undefined && input.botId.trim().length > 0) {
    params.set('botId', input.botId.trim());
  }
  if (input !== undefined && input.limit !== undefined && input.limit > 0) {
    params.set('limit', String(input.limit));
  }
  if (input !== undefined && input.includeArchived === true) {
    params.set('includeArchived', '1');
  }
  let path = './api/sessions/map';
  const queryStr = params.toString();
  if (queryStr.length > 0) {
    path = `./api/sessions/map?${queryStr}`;
  }
  const res = await httpBase.requestJson<Partial<mapTypes.SessionMapSnapshot>>({
    path,
    reason: '拉取会话地图节点与分叉血缘图谱快照',
    silent: isSilentFlag(input),
  });

  //==========================================================
  //  2. 规整节点、连线与生成时间戳并返回标准快照
  //==========================================================
  let nodes: readonly mapTypes.SessionMapNode[] = [];
  if (Array.isArray(res.nodes)) {
    nodes = res.nodes;
  }
  let edges: readonly mapTypes.SessionMapEdge[] = [];
  if (Array.isArray(res.edges)) {
    edges = res.edges;
  }
  let botId = 'all';
  if (typeof res.botId === 'string' && res.botId.length > 0) {
    botId = res.botId;
  }
  let generatedAt = Date.now();
  if (typeof res.generatedAt === 'number' && Number.isFinite(res.generatedAt)) {
    generatedAt = res.generatedAt;
  }
  let archivedCount: number | undefined;
  if (typeof res.archivedCount === 'number' && Number.isFinite(res.archivedCount)) {
    archivedCount = res.archivedCount;
  }
  return {
    ok: res.ok === true,
    botId,
    count: nodes.length,
    archivedCount,
    nodes,
    edges,
    generatedAt,
  };
}

/**
 * 拉取单个会话详情与完整历史消息轨迹（GET ./api/sessions/:id）。
 * 调用方：ChatDispatchHelper.ts、ChatPollHelper.ts、MapInspector.tsx、WorkspaceSessionChatPane.tsx。
 * @param input 目标 20 位会话编号与可选静默开关。
 * @returns 完整会话详情对象。
 */
export async function fetchSessionDetail(input: {
  readonly sessionId: string; /** 目标 20 位会话编号 */
  readonly silent?: boolean;  /** 是否静默输出 HTTP 日志 */
}): Promise<types.SessionDetail> {
  const cleanId = encodeURIComponent(input.sessionId);
  const res = await httpBase.requestJson<{ readonly session: types.SessionDetail }>({
    path: `./api/sessions/${cleanId}`,
    reason: '读取会话详情与历史消息记录',
    silent: isSilentFlag(input),
  });
  return res.session;
}

/**
 * 异步提交一条对话消息（POST ./api/message/async）。
 * 调用方：web/stores/ChatDispatchHelper.ts。
 * @param input 目标机器人、可选覆盖模型、可选续聊/分叉会话编号与文本正文。
 * @returns 异步受理结果（含 20 位会话编号）。
 */
export function sendMessageAsync(input: {
  readonly botId: string;                     /** 目标机器人 ID */
  readonly model?: string;                    /** 可选覆盖模型标识 */
  readonly thinkingEffort?: types.ThinkingEffort; /** 可选思考强度档位 */
  readonly executionMode?: 'auto' | 'approve';    /** 可选 CLI 工具执行模式 */
  readonly sessionId?: string;                /** 可选目标会话编号 */
  readonly forkFromSessionId?: string;        /** 可选分叉来源 20 位会话编号 */
  readonly text: string;                      /** 发送正文文本 */
}): Promise<types.SendMessageAsyncResult> {
  const body: Record<string, string> = { bot: input.botId, text: input.text };
  if (input.model !== undefined && input.model.trim().length > 0) {
    body.model = input.model.trim();
  }
  if (input.thinkingEffort !== undefined && input.thinkingEffort.trim().length > 0) {
    body.thinkingEffort = input.thinkingEffort;
  }
  if (input.executionMode === 'auto' || input.executionMode === 'approve') {
    body.executionMode = input.executionMode;
  }
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.trim().length > 0) {
    body.forkFromSessionId = input.forkFromSessionId.trim();
  }
  if (body.forkFromSessionId === undefined && input.sessionId !== undefined && input.sessionId.trim().length > 0) {
    body.sessionId = input.sessionId.trim();
  }
  return httpBase.requestJson<types.SendMessageAsyncResult>({
    path: './api/message/async',
    method: 'POST',
    body,
    reason: '提交异步对话消息',
  });
}

/**
 * 向已有会话继续追加多轮消息并支持动态覆盖本轮模型与思考强度（POST ./api/sessions/:id/messages）。
 * 调用方：web/plugins/workspaces/WorkspaceSessionChatPane.tsx。
 * @param input 目标会话编号、本轮用户正文、可选覆盖模型、思考强度与可选机器人 ID。
 * @returns HTTP 202 异步续聊受理回执（含生效模型与执行状态）。
 */
export function appendSessionMessage(
  input: types.AppendSessionMessageInput,
): Promise<types.AppendSessionMessageResult> {
  const safeId = encodeURIComponent(input.sessionId.trim());
  const body: Record<string, string> = { text: input.text };
  if (input.model !== undefined && input.model.trim().length > 0) {
    body.model = input.model.trim();
  }
  if (input.thinkingEffort !== undefined && input.thinkingEffort.trim().length > 0) {
    body.thinkingEffort = input.thinkingEffort;
  }
  if (input.botId !== undefined && input.botId.trim().length > 0) {
    body.botId = input.botId.trim();
  }
  return httpBase.requestJson<types.AppendSessionMessageResult>({
    path: `./api/sessions/${safeId}/messages`,
    method: 'POST',
    body,
    reason: `向已有会话 ${input.sessionId.trim()} 追加多轮对话消息`,
  });
}

/**
 * 主动停止正在运行的会话（POST ./api/sessions/:id/stop）。
 * 调用方：web/stores/ChatDispatchHelper.ts。
 * @param input 目标会话编号。
 * @returns 停止执行结果。
 */
export function stopSession(input: {
  readonly sessionId: string; /** 待手动停止的 20 位会话编号 */
}): Promise<types.StopSessionResult> {
  const cleanId = encodeURIComponent(input.sessionId);
  return httpBase.requestJson<types.StopSessionResult>({
    path: `./api/sessions/${cleanId}/stop`,
    method: 'POST',
    body: {},
    reason: '手动停止会话模型生成',
  });
}

/**
 * 局部更新会话标题或归档隐藏状态（PATCH ./api/sessions/:id）。
 * 调用方：web/stores/WorkspaceStore.ts。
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
    path: `./api/sessions/${cleanId}`,
    method: 'PATCH',
    body,
    reason: `更新会话 ${input.sessionId.trim()} 的标题或归档状态`,
  });
}

/**
 * 局部更新会话地图节点的标题、备注、划掉删除线状态与 AI 坐标（PATCH ./api/sessions/:id/map-meta）。
 * 调用方：web/plugins/session-map/MapInspector.tsx。
 * @param input 节点编号与待更新地图节点元信息。
 * @returns 更新后的节点元信息快照。
 */
export function patchSessionMapMeta(input: {
  readonly sessionId: string;                  /** 目标 20 位会话编号 */
  readonly title?: string;                     /** 可选新标题文本 */
  readonly note?: string;                      /** 可选节点备注文本 */
  readonly struck?: boolean;                   /** 可选划掉删除线标记 */
  readonly struckReason?: string;              /** 可选划掉原因 */
  readonly aiPosition?: mapTypes.MapPosition;  /** 可选 AI 地图坐标 */
}): Promise<{
  readonly ok: boolean;                        /** 接口成功标记 */
  readonly sessionId: string;                  /** 目标会话编号 */
  readonly title?: string;                     /** 生效标题 */
  readonly note?: string;                      /** 生效备注 */
  readonly struck: boolean;                    /** 是否已划掉作废 */
  readonly struckReason?: string;              /** 划掉原因 */
  readonly aiPosition?: mapTypes.MapPosition;  /** AI 坐标 */
}> {
  const cleanId = encodeURIComponent(input.sessionId.trim());
  const body: Record<string, unknown> = {};
  if (input.title !== undefined) {
    body.title = input.title;
  }
  if (input.note !== undefined) {
    body.note = input.note;
  }
  if (input.struck !== undefined) {
    body.struck = input.struck;
  }
  if (input.struckReason !== undefined) {
    body.struckReason = input.struckReason;
  }
  if (input.aiPosition !== undefined) {
    body.aiPosition = input.aiPosition;
  }
  return httpBase.requestJson({
    path: `./api/sessions/${cleanId}/map-meta`,
    method: 'PATCH',
    body,
    reason: `更新会话地图节点 ${input.sessionId.trim()} 扩展元信息`,
  });
}

/**
 * 获取脱敏后的服务端配置快照（GET ./api/settings）。
 * 调用方：web/stores/UiStore.ts。
 * @param input 可选静默开关。
 * @returns 脱敏配置字典。
 */
export async function fetchSettings(input?: { readonly silent?: boolean }): Promise<Record<string, unknown>> {
  const res = await httpBase.requestJson<{ readonly settings?: Record<string, unknown> }>({
    path: './api/settings',
    reason: '读取脱敏服务端配置快照',
    silent: isSilentFlag(input),
  });
  if (res.settings !== undefined) return res.settings;

  return {};
}

/**
 * 触发服务端热重读磁盘 config.yaml（POST ./api/settings/reload）。
 * 调用方：web/stores/UiStore.ts、web/App.tsx。
 * @returns 重载后的脱敏配置字典。
 */
export async function reloadSettings(): Promise<Record<string, unknown>> {
  const res = await httpBase.requestJson<{ readonly settings?: Record<string, unknown> }>({
    path: './api/settings/reload',
    method: 'POST',
    body: {},
    reason: '触发服务端重读 config.yaml',
  });
  if (res.settings !== undefined) return res.settings;

  return {};
}

/**
 * 规整单条伴生程序状态响应对象（内部辅助）。
 * @param raw 后端返回的未知数组项。
 * @returns 强类型伴生程序状态条目，非对象时返回 undefined。
 */
function normalizeProgramItem(raw: unknown): types.ProgramStatusItem | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;

  const rec = raw as Record<string, unknown>;
  let id = '';
  if (typeof rec.id === 'string') {
    id = rec.id.trim();
  }
  if (id.length === 0 && typeof rec.name === 'string') {
    id = rec.name.trim();
  }
  let name = id;
  if (typeof rec.title === 'string' && rec.title.trim().length > 0) {
    name = rec.title.trim();
  }
  if (name.length === 0 && typeof rec.name === 'string' && rec.name.trim().length > 0) {
    name = rec.name.trim();
  }
  if (id.length === 0 && name.length === 0) return undefined;

  if (id.length === 0) {
    id = name.toLowerCase();
  }

  let port = 0;
  if (typeof rec.port === 'number' && Number.isFinite(rec.port) && rec.port > 0) {
    port = Math.floor(rec.port);
  }
  if (port === 0 && typeof rec.url === 'string' && rec.url.trim().length > 0) {
    try {
      const parsedPort = Number(new URL(rec.url.trim()).port);
      if (Number.isFinite(parsedPort) && parsedPort > 0) {
        port = Math.floor(parsedPort);
      }
    } catch {
      port = 0;
    }
  }
  let version: string | undefined;
  if (typeof rec.version === 'string' && rec.version.trim().length > 0) {
    version = rec.version.trim();
  }
  let summary: string | undefined;
  if (typeof rec.summary === 'string' && rec.summary.trim().length > 0) {
    summary = rec.summary.trim();
  }
  if (summary === undefined && typeof rec.url === 'string' && rec.url.trim().length > 0) {
    summary = rec.url.trim();
    if (typeof rec.latencyMs === 'number' && Number.isFinite(rec.latencyMs)) {
      summary = `${summary} · 探测 ${String(Math.round(rec.latencyMs))}ms`;
    }
  }
  return { id, name, port, online: rec.online === true, version, summary };
}

/**
 * 拉取生态伴生程序在线状态列表（GET ./api/programs）。
 * 调用方：web/plugins/settings/SettingsView.tsx。
 * @param input 可选静默日志开关。
 * @returns 规范化伴生程序状态数组。
 */
export async function fetchPrograms(input?: {
  readonly silent?: boolean;
}): Promise<readonly types.ProgramStatusItem[]> {
  const res = await httpBase.requestJson<{ readonly programs?: readonly unknown[] }>({
    path: './api/programs',
    reason: '拉取生态伴生程序在线状态摘要',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.programs;
  if (res.programs === undefined || !Array.isArray(rawList)) return [];

  const list: types.ProgramStatusItem[] = [];
  for (const item of rawList) {
    const normalized = normalizeProgramItem(item);
    if (normalized !== undefined) {
      list.push(normalized);
    }
  }
  return list;
}

/**
 * 更新本地开发源码根目录与编辑器路径配置并持久化（PATCH ./api/settings/dev）。
 * 调用方：web/plugins/settings/SettingsView.tsx。
 * @param input 待更新的 sourceDir 与 editorPath 配置。
 * @returns 更新后源码可用状态与最新脱敏配置快照。
 */
export async function updateDevSettings(
  input: types.UpdateDevSettingsInput,
): Promise<types.UpdateDevSettingsResult> {
  const body: Record<string, string> = {};
  if (input.sourceDir !== undefined) {
    body.sourceDir = input.sourceDir.trim();
  }
  if (input.editorPath !== undefined) {
    body.editorPath = input.editorPath.trim();
  }
  const res = await httpBase.requestJson<Partial<types.UpdateDevSettingsResult>>({
    path: './api/settings/dev',
    method: 'PATCH',
    body,
    reason: '保存本地开发源码根目录与编辑器路径配置',
  });
  return {
    ok: res.ok === true,
    sourceAvailable: res.sourceAvailable,
    settings: res.settings,
  };
}
