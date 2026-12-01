/**
 * 积木AI工作台（清单版）前端 REST API 客户端：
 * 基于当前页面路径自动拼接相对接口前缀（兼容 `/` 与 `/workbench/` 单口反代），
 * 自动携带本地或远端 Bearer 令牌，精准识别 401 鉴权拦截与 409 占坑防撞锁冲突。
 */
import type * as types from './Types.ts';
import * as utils from './WorkbenchUtils.ts';

/** 浏览器本地存储远端访问令牌的键名。 */
const TOKEN_STORAGE_KEY = 'jimubots.workbench.token';

/** 携带 409 占坑冲突明细的前端接口异常。 */
export class WorkbenchApiError extends Error {
  readonly statusCode: number;                        /** HTTP 响应状态码 */
  readonly code: string;                              /** 服务端错误码 */
  readonly conflicts: types.LockConflictDetail[];     /** 409 占坑冲突明细（如有） */

  /**
   * 构造工作台 API 异常。
   * @param statusCode HTTP 状态码。
   * @param code 错误码。
   * @param message 错误说明。
   * @param conflicts 冲突列表。
   */
  constructor(
    statusCode: number,
    code: string,
    message: string,
    conflicts: types.LockConflictDetail[] = [],
  ) {
    super(message);
    this.name = 'WorkbenchApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.conflicts = conflicts;
  }
}

/**
 * 拼接工作台相对 API 完整请求地址（供浏览器请求与单测校验）。
 * @param routePath 相对 `/api/workbench` 的接口路径（以 `/` 开头）。
 * @param pathname 可选显式页面路径，缺省读取 `window.location.pathname`。
 * @returns 可直接传给 `fetch` 的相对或前缀对齐 URL。
 */
export function buildWorkbenchApiUrl(routePath: string, pathname?: string): string {
  const apiBase = utils.resolveWorkbenchApiBase(pathname);
  return `${apiBase}${routePath}`;
}

/**
 * 从 URL 查询参数或 localStorage 读取远端访问令牌。
 * @returns 已保存令牌文本（无则返回空串）。
 */
export function getSavedAuthToken(): string {
  try {
    const queryToken = new URLSearchParams(window.location.search).get('token');
    if (queryToken !== null && queryToken.trim().length > 0) {
      const cleaned = queryToken.trim();
      window.localStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
      return cleaned;
    }

    const stored = window.localStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored !== null) return stored.trim();

    return '';
  } catch {
    return '';
  }
}

/**
 * 将远端访问令牌写入浏览器 localStorage。
 * @param nextToken 新令牌字符串。
 */
export function saveAuthToken(nextToken: string): void {
  try {
    const cleaned = nextToken.trim();
    if (cleaned.length === 0) {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      return;
    }

    window.localStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
  } catch {
    return;
  }
}

/**
 * 统一发起工作台 HTTP 请求并解析 JSON 响应。
 * @param routePath 相对 `/api/workbench` 的接口路径。
 * @param requestInit Fetch 请求选项。
 * @returns 解析后的强类型 JSON 对象。
 */
async function requestWorkbenchApi<T>(routePath: string, requestInit: RequestInit = {}): Promise<T> {
  const tokenText = getSavedAuthToken();
  const headersMap = new Headers(requestInit.headers);
  //M 若存在已保存的远端访问令牌且未显式覆盖，自动附加 Bearer 鉴权头。
  if (tokenText.length > 0 && !headersMap.has('authorization')) {
    headersMap.set('authorization', `Bearer ${tokenText}`);
  }
  if (requestInit.body !== undefined && !headersMap.has('content-type')) {
    headersMap.set('content-type', 'application/json');
  }

  const requestUrl = buildWorkbenchApiUrl(routePath);
  const response = await fetch(requestUrl, {
    ...requestInit,            /** 透传方法、请求体与取消信号 */
    headers: headersMap,       /** 注入鉴权与 JSON 内容类型请求头 */
  });
  const parsedBody = (await response.json().catch(() => ({}))) as types.ApiErrorBody;

  if (!response.ok) {
    //G 收到 401 时派发全局事件以弹出远端访问令牌输入框。
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('workbench:unauthorized'));
    }

    const errorMessage = parsedBody.error ?? `请求失败（HTTP ${String(response.status)}）`;
    const errorCode = parsedBody.code ?? `HTTP_${String(response.status)}`;
    let conflicts: types.LockConflictDetail[] = [];
    if (Array.isArray(parsedBody.conflicts)) {
      conflicts = parsedBody.conflicts;
    }
    throw new WorkbenchApiError(response.status, errorCode, errorMessage, conflicts);
  }

  return parsedBody as T;
}

/**
 * 拉取工作台全部任务、清单计数、活跃占坑锁与待拍板等待时长快照。
 * @param queryFilter 可选服务端筛选参数。
 * @param abortSignal 可选取消信号。
 * @returns 工作台完整快照。
 */
export function fetchTaskBoard(
  queryFilter: types.TaskBoardQueryFilter = {},
  abortSignal?: AbortSignal,
): Promise<types.TaskBoardSnapshot> {
  const searchParams = new URLSearchParams();
  if (queryFilter.status !== undefined && queryFilter.status !== '') {
    searchParams.set('status', queryFilter.status);
  }
  if (queryFilter.executor !== undefined) {
    searchParams.set('executor', queryFilter.executor);
  }
  if (queryFilter.patrol !== undefined) {
    searchParams.set('patrol', queryFilter.patrol);
  }
  if (queryFilter.humanOnly !== undefined) {
    searchParams.set('humanOnly', String(queryFilter.humanOnly));
  }
  if (queryFilter.sessionId !== undefined && queryFilter.sessionId !== '') {
    searchParams.set('sessionId', queryFilter.sessionId);
  }
  if (queryFilter.list !== undefined && queryFilter.list !== '') {
    searchParams.set('list', queryFilter.list);
  }
  if (queryFilter.quadrant !== undefined && queryFilter.quadrant !== '') {
    searchParams.set('quadrant', queryFilter.quadrant);
  }
  if (queryFilter.priority !== undefined && queryFilter.priority !== '') {
    searchParams.set('priority', queryFilter.priority);
  }
  if (queryFilter.tag !== undefined && queryFilter.tag !== '') {
    searchParams.set('tag', queryFilter.tag);
  }
  if (queryFilter.q !== undefined && queryFilter.q !== '') {
    searchParams.set('q', queryFilter.q);
  }

  const qs = searchParams.toString();
  let endpoint = '/tasks';
  if (qs.length > 0) {
    endpoint = `/tasks?${qs}`;
  }
  return requestWorkbenchApi<types.TaskBoardSnapshot>(endpoint, { signal: abortSignal });
}

/**
 * 新建任务卡。
 * @param taskInput 创建参数。
 * @returns 服务端落盘后的任务。
 */
export function createTask(taskInput: types.CreateTaskPayload): Promise<types.TaskMutationResponse> {
  return requestWorkbenchApi<types.TaskMutationResponse>('/tasks', {
    method: 'POST',                      /** 使用 POST 提交新建任务 */
    body: JSON.stringify(taskInput),     /** 序列化新建任务字段 */
  });
}

/**
 * 局部更新任务字段。
 * @param taskId 任务 ID。
 * @param patchInput 更新字段集合。
 * @returns 更新后的任务。
 */
export function patchTask(
  taskId: string,
  patchInput: types.PatchTaskPayload,
): Promise<types.TaskMutationResponse> {
  return requestWorkbenchApi<types.TaskMutationResponse>(`/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',                     /** 使用 PATCH 局部更新任务 */
    body: JSON.stringify(patchInput),    /** 序列化变更字段 */
  });
}

/**
 * 为任务追加时间线事件。
 * @param taskId 任务 ID。
 * @param eventInput 事件参数。
 * @returns 最新任务与事件对象。
 */
export function appendTaskEvent(
  taskId: string,
  eventInput: types.AppendEventPayload,
): Promise<types.TaskEventResponse> {
  return requestWorkbenchApi<types.TaskEventResponse>(`/tasks/${encodeURIComponent(taskId)}/events`, {
    method: 'POST',                      /** 使用 POST 追加事件 */
    body: JSON.stringify(eventInput),    /** 序列化事件类型与正文 */
  });
}

/**
 * 切换习惯打卡日期（缺省为今天）。
 * @param taskId 任务 ID。
 * @param dateStr 可选 YYYY-MM-DD 日期。
 * @returns 打卡更新后的任务。
 */
export function toggleTaskCheckIn(taskId: string, dateStr?: string): Promise<types.TaskMutationResponse> {
  const payload: { date?: string /** 目标打卡日期 */ } = {};
  if (dateStr !== undefined) {
    payload.date = dateStr;
  }
  return requestWorkbenchApi<types.TaskMutationResponse>(`/tasks/${encodeURIComponent(taskId)}/checkin`, {
    method: 'POST',                   /** 使用 POST 切换指定日期打卡状态 */
    body: JSON.stringify(payload),    /** 序列化目标日期 */
  });
}

/**
 * 永久删除任务卡。
 * @param taskId 任务 ID。
 * @returns 删除回执。
 */
export function deleteTask(taskId: string): Promise<types.TaskDeleteResponse> {
  return requestWorkbenchApi<types.TaskDeleteResponse>(`/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE',    /** 使用 DELETE 永久移除任务卡 */
  });
}

/**
 * 新建自定义清单分组。
 * @param listInput 清单名与图标。
 * @returns 更新后的清单列表。
 */
export function createTaskList(listInput: types.CreateTaskListPayload): Promise<types.CreateTaskListResponse> {
  return requestWorkbenchApi<types.CreateTaskListResponse>('/lists', {
    method: 'POST',                      /** 使用 POST 新建自定义清单 */
    body: JSON.stringify(listInput),     /** 序列化清单名称与图标 */
  });
}

/**
 * 导入一份 control-plane-tasks.json 快照副本。
 * @param snapshotData 解析后的 JSON 对象。
 * @param importMode merge 合并或 replace 替换。
 * @returns 导入统计结果。
 */
export function importTasksSnapshot(
  snapshotData: unknown,
  importMode: 'merge' | 'replace' = 'merge',
): Promise<types.ImportTasksResponse> {
  return requestWorkbenchApi<types.ImportTasksResponse>('/import', {
    method: 'POST',                                                   /** 使用 POST 提交导入快照 */
    body: JSON.stringify({ snapshot: snapshotData, mode: importMode }), /** 包装快照与合并模式 */
  });
}

/**
 * 触发与 JimuBots 主服务 `tasks` 表的双向同步（主服务离线时平滑返回 offline 摘要）。
 * @param direction 同步方向（默认 both 双向）。
 * @returns 同步统计结果。
 */
export function syncMainTasks(
  direction: 'both' | 'pull' | 'push' = 'both',
): Promise<types.SyncMainTasksResponse> {
  return requestWorkbenchApi<types.SyncMainTasksResponse>('/sync-main-tasks', {
    method: 'POST',                       /** 使用 POST 触发主库同步桥接 */
    body: JSON.stringify({ direction }),  /** 指定同步方向 */
  });
}
