/**
 * 积木 AI 前端统一业务接口客户端：
 * 完整封装 ch_web_api 全部健康、鉴权、偏好、机器人、会话、对话与配置接口（全单对象传参）。
 */
import type * as mapTypes from '../plugins/session-map/MapTypes.ts';
import * as httpBase from './HttpBase.ts';
import type * as types from './Types.ts';
import * as workspaceApi from './WorkspaceApi.ts';

export const getSavedAuthToken = httpBase.getSavedAuthToken;
export const saveAuthToken = httpBase.saveAuthToken;
export const onUnauthorized = httpBase.onUnauthorized;
export const WebApiError = httpBase.WebApiError;
export const fetchWorkspaces = workspaceApi.fetchWorkspaces;
export const createWorkspace = workspaceApi.createWorkspace;
export const fetchWorkspaceFiles = workspaceApi.fetchWorkspaceFiles;
export const fetchWorkspaceSessionMap = workspaceApi.fetchWorkspaceSessionMap;
export const startOrForkWorkspaceSession = workspaceApi.startOrForkWorkspaceSession;

/**
 * 规整可选静默布尔开关。
 * @param input 可选配置对象。
 * @returns 是否静默输出日志。
 */
function isSilentFlag(input?: { readonly silent?: boolean }): boolean {
  return input !== undefined && input.silent === true;
}

/**
 * 拉取服务端健康探针与路径/插件摘要（GET ./api/health）。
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
 * @param input 待合并的偏好字段补丁。
 * @returns 服务端保存后的最新偏好对象。
 */
export async function patchPreferences(input: {
  readonly preferences: types.WebPreferences;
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
 * @param input 可选静默日志开关。
 * @returns 可用模型条目数组。
 */
export async function fetchModels(input?: {
  readonly silent?: boolean;
}): Promise<readonly types.ModelOptionItem[]> {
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
 * @param input 可选静默日志开关。
 * @returns 工具元数据条目数组。
 */
export async function fetchTools(input?: {
  readonly silent?: boolean;
}): Promise<readonly types.ToolCatalogEntry[]> {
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
 * @param input 目标机器人 ID、返回条数上限与可选静默开关。
 * @returns 按时间升序排列的连续聊天消息数组。
 */
export async function fetchBotMessages(input: {
  readonly botId: string;
  readonly limit?: number;
  readonly silent?: boolean;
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
 * 分机器人拉取最近历史会话列表（GET ./api/sessions）。
 * @param input 可选机器人 ID、返回条数上限与静默开关。
 * @returns 20 位时间序倒序排列的会话摘要数组。
 */
export async function fetchSessions(input?: {
  readonly botId?: string;
  readonly limit?: number;
  readonly silent?: boolean;
}): Promise<readonly types.SessionSummary[]> {
  const params = new URLSearchParams();
  if (input !== undefined && input.botId !== undefined && input.botId.trim().length > 0) {
    params.set('botId', input.botId.trim());
  }
  if (input !== undefined && input.limit !== undefined && input.limit > 0) {
    params.set('limit', String(input.limit));
  }
  let path = './api/sessions';
  const queryStr = params.toString();
  if (queryStr.length > 0) {
    path = `./api/sessions?${queryStr}`;
  }
  const res = await httpBase.requestJson<{ readonly sessions?: readonly types.SessionSummary[] }>({
    path,
    reason: '拉取机器人最近会话列表',
    silent: isSilentFlag(input),
  });
  const rawList: unknown = res.sessions;
  if (res.sessions === undefined || !Array.isArray(rawList)) return [];

  return res.sessions;
}

/**
 * 拉取指定机器人的会话地图快照（GET ./api/sessions/map）。
 * @param input 可选机器人 ID、节点数上限与静默开关。
 * @returns 会话地图节点与连线快照。
 */
export async function fetchSessionMap(input?: {
  readonly botId?: string;
  readonly limit?: number;
  readonly silent?: boolean;
}): Promise<mapTypes.SessionMapSnapshot> {
  const params = new URLSearchParams();
  if (input !== undefined && input.botId !== undefined && input.botId.trim().length > 0) {
    params.set('botId', input.botId.trim());
  }
  if (input !== undefined && input.limit !== undefined && input.limit > 0) {
    params.set('limit', String(input.limit));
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
  return {
    ok: res.ok === true,
    botId,
    count: nodes.length,
    nodes,
    edges,
    generatedAt,
  };
}

/**
 * 拉取单个会话详情与完整历史消息轨迹（GET ./api/sessions/:id）。
 * @param input 目标 20 位会话编号与可选静默开关。
 * @returns 完整会话详情对象。
 */
export async function fetchSessionDetail(input: {
  readonly sessionId: string;
  readonly silent?: boolean;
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
 * @param input 目标机器人、可选覆盖模型、可选续聊/分叉会话编号与文本正文。
 * @returns 异步受理结果（含 20 位会话编号）。
 */
export function sendMessageAsync(input: {
  readonly botId: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly forkFromSessionId?: string;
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
    path: './api/message/async',
    method: 'POST',
    body,
    reason: '提交异步对话消息',
  });
}

/**
 * 主动停止正在运行的会话（POST ./api/sessions/:id/stop）。
 * @param input 目标会话编号。
 * @returns 停止执行结果。
 */
export function stopSession(input: { readonly sessionId: string }): Promise<types.StopSessionResult> {
  const cleanId = encodeURIComponent(input.sessionId);
  return httpBase.requestJson<types.StopSessionResult>({
    path: `./api/sessions/${cleanId}/stop`,
    method: 'POST',
    body: {},
    reason: '手动停止会话模型生成',
  });
}

/**
 * 读取指定 20 位会话的完整服务端切片执行轨迹日志（GET ./api/sessions/:id/log）。
 * @param input 目标会话编号与可选静默开关。
 * @returns 切片文件路径与按行切分的日志正文。
 */
export async function fetchSessionLog(input: {
  readonly sessionId: string;
  readonly silent?: boolean;
}): Promise<types.SessionLogResponse> {
  const cleanId = encodeURIComponent(input.sessionId);
  const res = await httpBase.requestJson<Partial<types.SessionLogResponse>>({
    path: `./api/sessions/${cleanId}/log`,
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
  return {
    ok: res.ok === true,
    sessionId: input.sessionId,
    logPath,
    lines,
  };
}

/**
 * 获取脱敏后的服务端配置快照（GET ./api/settings）。
 * @param input 可选静默开关。
 * @returns 脱敏配置字典。
 */
export async function fetchSettings(input?: {
  readonly silent?: boolean;
}): Promise<Record<string, unknown>> {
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
 * 读取单条总线日志对应的脱敏完整载荷 JSON 快照（GET ./api/logs/payload/:date/:file）。
 * @param input 日期目录名（8 位数字）与 JSON 文件名。
 * @returns 脱敏后的完整 JSON 数据对象。
 */
export async function fetchLogPayload(input: {
  readonly date: string;
  readonly file: string;
}): Promise<unknown> {
  const safeDate = encodeURIComponent(input.date);
  const safeFile = encodeURIComponent(input.file);
  const res = await httpBase.requestJson<{ readonly data?: unknown }>({
    path: `./api/logs/payload/${safeDate}/${safeFile}`,
    reason: '查看总线载荷完整脱敏 JSON 快照',
    silent: true,
  });
  return res.data;
}

/**
 * 通知本地后端在 VSCode 中打开轨迹记录对应的相对源码位置（仅允许本机回环请求）。
 * @param input 相对 src/ 的源码位置字符串（如 plugins/ch_web_api/ChatHelpers.js:218）。
 * @returns 已打开确认结果。
 */
export function openInVscode(input: {
  readonly location: string;
}): Promise<{ readonly ok: boolean; readonly opened: string }> {
  return httpBase.requestJson<{ readonly ok: boolean; readonly opened: string }>({
    path: './api/dev/open-in-vscode',
    method: 'POST',
    body: { location: input.location },
    reason: '在本机 VSCode 中打开轨迹代码位置',
  });
}
