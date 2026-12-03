/**
 * 积木 AI 前端多工作区 HTTP 接口封装：
 * 封装 /api/workspaces* 全部 5 条路由（全单对象传参），供 WorkspaceStore 与组件统一调用。
 */
import type * as mapTypes from '../plugins/session-map/MapTypes.ts';
import * as httpBase from './HttpBase.ts';
import type * as types from './Types.ts';

/**
 * 拉取全部工作区摘要列表与统计计数（GET ./api/workspaces）。
 * @param input 可选静默日志开关。
 * @returns 工作区摘要数组。
 */
export async function fetchWorkspaces(input?: {
  readonly silent?: boolean;
}): Promise<readonly types.WorkspaceSummary[]> {
  const res = await httpBase.requestJson<{ readonly workspaces?: readonly types.WorkspaceSummary[] }>({
    path: './api/workspaces',
    reason: '获取工作区列表与会话聚合统计',
    silent: input !== undefined && input.silent === true,
  });
  const rawList: unknown = res.workspaces;
  if (res.workspaces === undefined || !Array.isArray(rawList)) return [];

  return res.workspaces;
}

/**
 * 安全创建新工作区（POST ./api/workspaces）。
 * @param input 工作区 ID、显示名、描述与默认机器人。
 * @returns 新建工作区摘要。
 */
export async function createWorkspace(input: types.CreateWorkspaceInput): Promise<types.WorkspaceSummary> {
  const body: Record<string, string> = { id: input.id.trim() };
  if (input.name !== undefined && input.name.trim().length > 0) {
    body.name = input.name.trim();
  }
  if (input.description !== undefined && input.description.trim().length > 0) {
    body.description = input.description.trim();
  }
  if (input.defaultBotId !== undefined && input.defaultBotId.trim().length > 0) {
    body.defaultBotId = input.defaultBotId.trim();
  }
  const res = await httpBase.requestJson<{ readonly workspace: types.WorkspaceSummary }>({
    path: './api/workspaces',
    method: 'POST',
    body,
    reason: `创建新工作区 ${body.id}`,
  });
  return res.workspace;
}

/**
 * 安全列出指定工作区下的相对文件与目录（GET ./api/workspaces/:workspaceId/files）。
 * @param input 工作区 ID、可选相对子路径与静默开关。
 * @returns 受控文件清单响应。
 */
export async function fetchWorkspaceFiles(input: {
  readonly workspaceId: string;
  readonly subPath?: string;
  readonly silent?: boolean;
}): Promise<types.WorkspaceFilesResult> {
  const safeWs = encodeURIComponent(input.workspaceId.trim());
  const params = new URLSearchParams();
  if (input.subPath !== undefined && input.subPath.trim().length > 0) {
    params.set('path', input.subPath.trim());
  }
  let path = `./api/workspaces/${safeWs}/files`;
  const qs = params.toString();
  if (qs.length > 0) {
    path = `./api/workspaces/${safeWs}/files?${qs}`;
  }
  const res = await httpBase.requestJson<Partial<types.WorkspaceFilesResult>>({
    path,
    reason: '查看工作区安全相对文件与目录清单',
    silent: input.silent === true,
  });
  let entries: readonly types.WorkspaceFileEntry[] = [];
  if (Array.isArray(res.entries)) {
    entries = res.entries;
  }
  let currentPath = '.';
  if (typeof res.path === 'string' && res.path.length > 0) {
    currentPath = res.path;
  }
  let resolvedWsId = input.workspaceId.trim();
  if (typeof res.workspaceId === 'string' && res.workspaceId.trim().length > 0) {
    resolvedWsId = res.workspaceId.trim();
  }
  return {
    ok: res.ok === true,
    workspaceId: resolvedWsId,
    path: currentPath,
    entries,
    truncated: res.truncated === true,
  };
}

/**
 * 拉取指定工作区的树形会话地图快照（GET ./api/workspaces/:workspaceId/sessions/map）。
 * @param input 工作区 ID、节点数上限与静默开关。
 * @returns 工作区树形会话地图快照。
 */
export async function fetchWorkspaceSessionMap(input: {
  readonly workspaceId: string;
  readonly limit?: number;
  readonly silent?: boolean;
}): Promise<types.WorkspaceSessionMapSnapshot> {
  const safeWs = encodeURIComponent(input.workspaceId.trim());
  const params = new URLSearchParams();
  if (input.limit !== undefined && input.limit > 0) {
    params.set('limit', String(input.limit));
  }
  let path = `./api/workspaces/${safeWs}/sessions/map`;
  const qs = params.toString();
  if (qs.length > 0) {
    path = `./api/workspaces/${safeWs}/sessions/map?${qs}`;
  }
  const res = await httpBase.requestJson<Partial<types.WorkspaceSessionMapSnapshot>>({
    path,
    reason: `拉取工作区 ${input.workspaceId} 的会话树形地图`,
    silent: input.silent === true,
  });
  let nodes: readonly mapTypes.SessionMapNode[] = [];
  if (Array.isArray(res.nodes)) {
    nodes = res.nodes;
  }
  let edges: readonly mapTypes.SessionMapEdge[] = [];
  if (Array.isArray(res.edges)) {
    edges = res.edges;
  }
  let generatedAt = Date.now();
  if (typeof res.generatedAt === 'number' && Number.isFinite(res.generatedAt)) {
    generatedAt = res.generatedAt;
  }
  let resolvedWsId = input.workspaceId.trim();
  if (typeof res.workspaceId === 'string' && res.workspaceId.trim().length > 0) {
    resolvedWsId = res.workspaceId.trim();
  }
  return {
    ok: res.ok === true,
    workspaceId: resolvedWsId,
    count: nodes.length,
    nodes,
    edges,
    generatedAt,
  };
}

/**
 * 在指定工作区内新建根会话或从任意同工作区节点分叉新并发会话（POST ./api/workspaces/:workspaceId/sessions）。
 * @param input 工作区 ID、指令文本、可选类型/Bot/模型/分叉父会话 ID。
 * @returns 会话受理与启动摘要。
 */
export function startOrForkWorkspaceSession(
  input: types.StartWorkspaceSessionInput,
): Promise<types.WorkspaceSessionStartResult> {
  const safeWs = encodeURIComponent(input.workspaceId.trim());
  const body: Record<string, string> = { text: input.text };
  if (input.botId !== undefined && input.botId.trim().length > 0) {
    body.botId = input.botId.trim();
  }
  if (input.model !== undefined && input.model.trim().length > 0) {
    body.model = input.model.trim();
  }
  if (input.kind === 'front' || input.kind === 'work') {
    body.kind = input.kind;
  }
  if (input.forkFromSessionId !== undefined && input.forkFromSessionId.trim().length > 0) {
    body.forkFromSessionId = input.forkFromSessionId.trim();
  }
  return httpBase.requestJson<types.WorkspaceSessionStartResult>({
    path: `./api/workspaces/${safeWs}/sessions`,
    method: 'POST',
    body,
    reason: '在工作区发起根会话或分叉并发子会话',
  });
}
