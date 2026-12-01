/**
 * 积木AI工作台与 JimuBots 主服务（`src/plugins/ctlist/Tasks.ts`）双向同步桥接模块：
 * 支持启动探测与 `POST /api/workbench/sync-main-tasks` 一键双向同步，
 * 完整映射 `executor`、`patrol`、`humanOnly`、`lockTags`、`sessionId` 与 `originSessionId`，
 * 主服务离线时平滑工作在本地 JSON 存储且零报错。
 */
import * as security from './Security.ts';
import * as taskStoreMod from './TaskStore.ts';
import type * as types from './Types.ts';

/** 默认 JimuBots 主服务任务接口地址（本机 30186）。 */
export const DEFAULT_MAIN_TASKS_API = 'http://127.0.0.1:30186/api/tasks';

/** 默认探测与同步网络超时毫秒数。 */
const DEFAULT_SYNC_TIMEOUT_MS = 2500;

/** 同步方向类型。 */
export type MainSyncDirection = 'both' | 'pull' | 'push';

/** 主库任务状态到工作台任务状态的双向映射表。 */
const MAIN_TO_WB_STATUS: Readonly<Record<string, types.ControlTaskStatus>> = {
  inbox: 'pending_decision',               /** 收集箱 -> 待拍板 */
  todo: 'ready',                           /** 待办 -> 可直接干 */
  doing: 'running',                        /** 进行中 -> 执行中 */
  blocked: 'blocked',                      /** 阻塞透传 */
  done: 'done',                            /** 已完成透传 */
  cancelled: 'cancelled',                  /** 已取消透传 */
  pending_decision: 'pending_decision',    /** 兼容工作台状态名 */
  ready: 'ready',                          /** 兼容工作台状态名 */
  running: 'running',                      /** 兼容工作台状态名 */
};

/** 工作台任务状态到主库统一 tasks 状态的映射表。 */
const WB_TO_MAIN_STATUS: Readonly<Record<types.ControlTaskStatus, string>> = {
  pending_decision: 'inbox',    /** 待拍板 -> 收集箱 */
  ready: 'todo',                /** 可直接干 -> 待办 */
  running: 'doing',             /** 执行中 -> 进行中 */
  blocked: 'blocked',           /** 已阻塞透传 */
  done: 'done',                 /** 已完成透传 */
  cancelled: 'cancelled',       /** 已取消透传 */
};

/** 工作台优先级到主库整数优先级的映射表。 */
const WB_TO_MAIN_PRIORITY: Readonly<Record<types.ControlTaskPriority, number>> = {
  P0: 0,    /** P0 紧急最高 */
  P1: 1,    /** P1 重要推进 */
  P2: 2,    /** P2 常规排期 */
};

/** 同步调用参数对象。 */
export interface MainSyncOptions {
  readonly mainApiUrl?: string;             /** 显式覆盖主服务地址 */
  readonly mainApiToken?: string;           /** 可选远端主服务 Bearer 令牌 */
  readonly direction?: MainSyncDirection;   /** 同步方向（默认 both 双向同步） */
  readonly timeoutMs?: number;              /** 单次网络请求超时毫秒数 */
}

/**
 * 解析当前生效的主服务 `/api/tasks` 接口地址（优先级：显式入参 > 环境变量 JIMUBOTS_MAIN_API > 默认 30186）。
 * @param overrideUrl 可选显式覆盖地址。
 * @returns 通过安全校验的 `.../api/tasks` URL。
 */
export function resolveMainTasksApiUrl(overrideUrl?: string): string {
  const envUrl = process.env.JIMUBOTS_MAIN_API;
  let candidate = DEFAULT_MAIN_TASKS_API;
  if (overrideUrl !== undefined && overrideUrl.trim().length > 0) {
    candidate = overrideUrl.trim();
  }
  if ((overrideUrl === undefined || overrideUrl.trim().length === 0) && envUrl !== undefined && envUrl.trim() !== '') {
    candidate = envUrl.trim();
  }
  return security.resolveSafeMainApiTasksUrl(candidate);
}

/**
 * 判断未知值是否为非数组普通对象。
 * @param rawVal 未知值。
 * @returns 是纯对象返回 true。
 */
function isPlainRecord(rawVal: unknown): rawVal is Record<string, unknown> {
  return typeof rawVal === 'object' && rawVal !== null && !Array.isArray(rawVal);
}

/**
 * 将主库整数或字符串优先级转换为工作台 P0/P1/P2 优先级。
 * @param rawPriority 主库 priority 值。
 * @returns P0、P1 或 P2。
 */
function mapMainPriorityToWorkbench(rawPriority: unknown): types.ControlTaskPriority {
  if (rawPriority === 0 || rawPriority === '0' || rawPriority === 'P0') return 'P0';

  if (rawPriority === 2 || rawPriority === 3 || rawPriority === '2' || rawPriority === '3' || rawPriority === 'P2') {
    return 'P2';
  }
  return 'P1';
}

/**
 * 将主库 `/api/tasks` 返回的单条 `TaskRecord` 无损转换为工作台 `ControlTask`。
 * @param rawMainTask 主库 JSON 记录对象。
 * @returns 规范化后的 ControlTask，结构无效时返回 undefined。
 */
export function convertMainTaskToWorkbench(rawMainTask: unknown): types.ControlTask | undefined {
  if (!isPlainRecord(rawMainTask)) return undefined;

  let metaObj: Record<string, unknown> = {};
  if (isPlainRecord(rawMainTask.meta)) {
    metaObj = rawMainTask.meta;
  }

  let wbStatus: types.ControlTaskStatus = 'ready';
  if (typeof rawMainTask.status === 'string') {
    wbStatus = MAIN_TO_WB_STATUS[rawMainTask.status.trim()] ?? 'ready';
  }

  let summaryText = '';
  if (typeof rawMainTask.description === 'string' && rawMainTask.description.length > 0) {
    summaryText = rawMainTask.description;
  }
  if (summaryText === '' && typeof rawMainTask.summary === 'string') {
    summaryText = rawMainTask.summary;
  }

  let dueDateVal: string | null | undefined;
  if (metaObj.dueDate === null || typeof metaObj.dueDate === 'string') {
    dueDateVal = metaObj.dueDate;
  }
  if (dueDateVal === undefined && typeof rawMainTask.dueDate === 'string') {
    dueDateVal = rawMainTask.dueDate;
  }
  if (dueDateVal === undefined && typeof rawMainTask.dueAt === 'number' && Number.isFinite(rawMainTask.dueAt)) {
    dueDateVal = taskStoreMod.formatLocalDateStr(rawMainTask.dueAt);
  }

  const candidateRecord: Record<string, unknown> = {
    id: rawMainTask.id,
    title: rawMainTask.title,
    summary: summaryText,
    status: wbStatus,
    priority: mapMainPriorityToWorkbench(rawMainTask.priority),
    executor: rawMainTask.executor,
    patrol: rawMainTask.patrol,
    humanOnly: rawMainTask.humanOnly,
    owner: rawMainTask.owner,
    workspace: rawMainTask.workspace,
    sessionId: rawMainTask.sessionId,
    originSessionId: rawMainTask.originSessionId,
    lockTags: rawMainTask.lockTags,
    tags: rawMainTask.tags,
    dueDate: dueDateVal,
    dueAt: rawMainTask.dueAt,
    remindAt: rawMainTask.remindAt,
    resultSummary: rawMainTask.resultSummary,
    completedAt: rawMainTask.completedAt,
    createdAt: rawMainTask.createdAt,
    updatedAt: rawMainTask.updatedAt,
    list: metaObj.list ?? rawMainTask.list,
    quadrant: metaObj.quadrant ?? rawMainTask.quadrant,
    kind: metaObj.kind ?? rawMainTask.kind,
    doneCriteria: metaObj.doneCriteria ?? rawMainTask.doneCriteria ?? '',
    parentId: metaObj.parentId ?? rawMainTask.parentId,
    checkIns: metaObj.checkIns ?? rawMainTask.checkIns ?? rawMainTask.checkins,
    events: metaObj.events ?? rawMainTask.events,
    icon: metaObj.icon ?? rawMainTask.icon,
    trashedAt: metaObj.trashedAt ?? rawMainTask.trashedAt,
    sortOrder: metaObj.sortOrder ?? rawMainTask.sortOrder,
    countdownMode: metaObj.countdownMode ?? rawMainTask.countdownMode,
    lastHeartbeatAt: metaObj.lastHeartbeatAt ?? rawMainTask.lastHeartbeatAt,
    sourceRef: metaObj.sourceRef ?? rawMainTask.sourceRef,
  };

  return taskStoreMod.normalizeTaskRecord(candidateRecord);
}

/**
 * 将工作台 `ControlTask` 打包为兼容主库 `POST /api/tasks/import` 的无损载荷。
 * @param taskRecord 工作台任务卡。
 * @returns 可写入主库 `tasks` 表的完整导入对象。
 */
export function convertWorkbenchTaskToMainImport(taskRecord: types.ControlTask): Record<string, unknown> {
  return {
    id: taskRecord.id,                                     /** 任务主键 ID */
    title: taskRecord.title,                               /** 任务标题 */
    description: taskRecord.summary,                       /** 主库任务详情 */
    summary: taskRecord.summary,                           /** 兼容简报字段 */
    status: WB_TO_MAIN_STATUS[taskRecord.status],          /** 统一 tasks 状态 */
    priority: WB_TO_MAIN_PRIORITY[taskRecord.priority],    /** 整数优先级 */
    executor: taskRecord.executor,                         /** 执行主体（human / bot） */
    patrol: taskRecord.patrol,                             /** 巡检模式（none / watch / auto） */
    humanOnly: taskRecord.humanOnly,                       /** 人类专属硬锁标志 */
    owner: taskRecord.owner,                               /** 负责人或 AI 节点 */
    workspace: taskRecord.workspace ?? '',                 /** 关联工作区 */
    sessionId: taskRecord.sessionId,                       /** 当前执行会话 ID */
    originSessionId: taskRecord.originSessionId,           /** 源会话 ID */
    lockTags: taskRecord.lockTags,                         /** 占坑互斥锁标签 */
    tags: taskRecord.tags ?? [],                           /** 业务标签列表 */
    dueDate: taskRecord.dueDate ?? null,                   /** 原始 YYYY-MM-DD 到期日 */
    dueAt: taskRecord.dueAt ?? null,                       /** 截止毫秒时间戳 */
    remindAt: taskRecord.remindAt ?? null,                 /** 提醒毫秒时间戳 */
    resultSummary: taskRecord.resultSummary ?? '',         /** 执行结果摘要 */
    completedAt: taskRecord.completedAt ?? null,           /** 完成时间戳 */
    list: taskRecord.list,                                 /** 所属清单名称 */
    quadrant: taskRecord.quadrant,                         /** 四象限归类 */
    kind: taskRecord.kind,                                 /** 任务实体种类 */
    doneCriteria: taskRecord.doneCriteria,                 /** 验收标准 */
    parentId: taskRecord.parentId,                         /** 父任务 ID */
    checkIns: taskRecord.checkIns,                         /** 习惯打卡记录 */
    events: taskRecord.events,                             /** 时间线事件流 */
    icon: taskRecord.icon,                                 /** 任务图标 */
    trashedAt: taskRecord.trashedAt,                       /** 软删除时间戳 */
    sortOrder: taskRecord.sortOrder,                       /** 手动排序权重 */
    countdownMode: taskRecord.countdownMode,               /** 倒数日计算方向 */
    lastHeartbeatAt: taskRecord.lastHeartbeatAt,           /** 最近心跳时间戳 */
    sourceRef: taskRecord.sourceRef,                       /** 来源引用信息 */
    createdAt: taskRecord.createdAt,                       /** 创建时间戳 */
    updatedAt: taskRecord.updatedAt,                       /** 最近更新时间戳 */
  };
}

/**
 * 构造调用主服务接口的请求头。
 * @param tokenText 可选 Bearer 令牌。
 * @param withJsonBody 是否附加 JSON 内容类型头。
 * @returns Fetch 请求头字典。
 */
function buildMainApiHeaders(tokenText: string, withJsonBody: boolean): Record<string, string> {
  const headersMap: Record<string, string> = {};
  if (tokenText.trim().length > 0) {
    headersMap.authorization = `Bearer ${tokenText.trim()}`;
  }
  if (withJsonBody) {
    headersMap['content-type'] = 'application/json';
  }
  return headersMap;
}

/**
 * 构造单条创建/更新 `/api/tasks` 回退载荷（兼容未挂载 `/import` 端点的主库服务）。
 * @param taskRecord 工作台任务卡。
 * @returns 符合 `POST /api/tasks` 或 `PATCH /api/tasks/:id` 的载荷。
 */
function buildSingleMainTaskPayload(taskRecord: types.ControlTask, includeId: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    title: taskRecord.title,                               /** 任务标题 */
    description: taskRecord.summary,                       /** 任务详细描述 */
    status: WB_TO_MAIN_STATUS[taskRecord.status],          /** 统一任务状态 */
    priority: WB_TO_MAIN_PRIORITY[taskRecord.priority],    /** 优先级整数 */
    executor: taskRecord.executor,                         /** 执行主体 */
    patrol: taskRecord.patrol,                             /** 巡检模式 */
    humanOnly: taskRecord.humanOnly,                       /** 人类专属硬锁标志 */
    owner: taskRecord.owner,                               /** 负责人 */
    workspace: taskRecord.workspace ?? '',                 /** 关联工作区 */
    sessionId: taskRecord.sessionId,                       /** 当前执行会话 ID */
    originSessionId: taskRecord.originSessionId,           /** 源会话 ID */
    lockTags: taskRecord.lockTags,                         /** 占坑锁标签 */
    tags: taskRecord.tags ?? [],                           /** 业务标签 */
    dueAt: taskRecord.dueAt ?? taskRecord.dueDate ?? null, /** 截止时间 */
    remindAt: taskRecord.remindAt ?? null,                 /** 提醒时间 */
    resultSummary: taskRecord.resultSummary ?? '',         /** 结果摘要 */
    actor: 'human',                                        /** 以人工同步主体推送 */
    meta: {
      list: taskRecord.list,                               /** 清单分组名 */
      quadrant: taskRecord.quadrant,                       /** 四象限编码 */
      kind: taskRecord.kind,                               /** 任务类型 */
      doneCriteria: taskRecord.doneCriteria,               /** 验收标准 */
      parentId: taskRecord.parentId,                       /** 父任务 ID */
      dueDate: taskRecord.dueDate,                         /** 原始到期日 */
      checkIns: taskRecord.checkIns,                       /** 打卡记录 */
      events: taskRecord.events,                           /** 时间线事件 */
      icon: taskRecord.icon,                               /** 图标 */
      trashedAt: taskRecord.trashedAt,                     /** 软删除时间戳 */
      sortOrder: taskRecord.sortOrder,                     /** 排序权重 */
      countdownMode: taskRecord.countdownMode,             /** 倒数方向 */
      lastHeartbeatAt: taskRecord.lastHeartbeatAt,         /** 心跳时间 */
      sourceRef: taskRecord.sourceRef,                     /** 来源引用 */
    },
  };
  if (includeId) {
    payload.id = taskRecord.id;
  }
  return payload;
}

/**
 * 将本地待推送任务集合写入主服务 `/api/tasks/import`（若 404 则回退单条 POST/PATCH）。
 * @param tasksApiUrl 规范化后的 `.../api/tasks` 地址。
 * @param tasksToPush 待推送任务列表。
 * @param remoteIdSet 主库已存在任务 ID 集合。
 * @param tokenText 可选 Bearer 令牌。
 * @param timeoutMs 请求超时毫秒数。
 * @returns 实际成功推送条数。
 */
async function pushTasksToMainApi(
  tasksApiUrl: string,
  tasksToPush: readonly types.ControlTask[],
  remoteIdSet: ReadonlySet<string>,
  tokenText: string,
  timeoutMs: number,
): Promise<number> {
  if (tasksToPush.length === 0) return 0;

  const importUrl = `${tasksApiUrl}/import`;
  const importRes = await fetch(importUrl, {
    method: 'POST',
    headers: buildMainApiHeaders(tokenText, true),
    body: JSON.stringify({
      tasks: tasksToPush.map(convertWorkbenchTaskToMainImport),
      overwriteExisting: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (importRes.ok) return tasksToPush.length;

  if (importRes.status !== 404 && importRes.status !== 405) {
    throw new Error(`主库导入接口返回 HTTP ${String(importRes.status)}`);
  }

  let pushedCount = 0;
  for (const localTask of tasksToPush) {
    const alreadyRemote = remoteIdSet.has(localTask.id);
    let targetUrl = tasksApiUrl;
    let methodName = 'POST';
    if (alreadyRemote) {
      targetUrl = `${tasksApiUrl}/${encodeURIComponent(localTask.id)}`;
      methodName = 'PATCH';
    }
    const singleRes = await fetch(targetUrl, {
      method: methodName,
      headers: buildMainApiHeaders(tokenText, true),
      body: JSON.stringify(buildSingleMainTaskPayload(localTask, !alreadyRemote)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (singleRes.ok) {
      pushedCount += 1;
    }
  }
  return pushedCount;
}

/**
 * 构造主服务离线或不可达时的平滑降级结果（零错误抛异常）。
 * @param taskStore 工作台存储实例。
 * @param mainApiUrl 目标主服务地址。
 * @param online 主服务是否在线。
 * @param message 说明文本。
 * @returns 同步结果对象。
 */
function buildFallbackSyncResult(
  taskStore: taskStoreMod.TaskStore,
  mainApiUrl: string,
  online: boolean,
  message: string,
): types.SyncMainTasksResult {
  const localCount = taskStore.getAllTasksSnapshot().length;
  return {
    ok: true,
    online,
    synced: false,
    mainApiUrl,
    pulledCount: 0,
    pushedCount: 0,
    skippedCount: 0,
    totalCount: localCount,
    revision: taskStore.getRevision(),
    message,
  };
}

/**
 * 与 JimuBots 主服务 `/api/tasks` 执行一次可幂等重跑的双向同步（按 `updatedAt` 最新者胜出）：
 * 主服务离线或超时时平滑保留本地存储并返回 `{ ok: true, online: false, synced: false }`。
 * @param taskStore 工作台存储实例。
 * @param options 同步地址、方向、令牌与超时设置。
 * @returns 同步统计结果与离线状态。
 */
export async function syncWithMainTasksService(
  taskStore: taskStoreMod.TaskStore,
  options: MainSyncOptions = {},
): Promise<types.SyncMainTasksResult> {
  const mainApiUrl = resolveMainTasksApiUrl(options.mainApiUrl);
  const direction = options.direction ?? 'both';
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const tokenText = options.mainApiToken ?? process.env.JIMUBOTS_MAIN_TOKEN ?? '';

  let listResponse: Response;
  try {
    listResponse = await fetch(`${mainApiUrl}?includeTrashed=true`, {
      method: 'GET',
      headers: buildMainApiHeaders(tokenText, false),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return buildFallbackSyncResult(
      taskStore,
      mainApiUrl,
      false,
      '主服务当前离线，工作台已平滑使用本地存储',
    );
  }

  if (listResponse.status === 401 || listResponse.status === 403) {
    return buildFallbackSyncResult(
      taskStore,
      mainApiUrl,
      true,
      `主服务鉴权受限（HTTP ${String(listResponse.status)}），工作台继续使用本地存储`,
    );
  }
  if (!listResponse.ok) {
    return buildFallbackSyncResult(
      taskStore,
      mainApiUrl,
      false,
      `主服务暂不可用（HTTP ${String(listResponse.status)}），工作台已平滑使用本地存储`,
    );
  }

  let rawPayload: unknown;
  try {
    rawPayload = await listResponse.json();
  } catch {
    return buildFallbackSyncResult(taskStore, mainApiUrl, false, '主服务返回非 JSON 响应，已保留本地存储');
  }

  let rawTaskList: unknown[] | undefined;
  if (Array.isArray(rawPayload)) {
    rawTaskList = rawPayload;
  }
  if (rawTaskList === undefined && isPlainRecord(rawPayload) && Array.isArray(rawPayload.tasks)) {
    rawTaskList = rawPayload.tasks;
  }
  if (rawTaskList === undefined) {
    return buildFallbackSyncResult(taskStore, mainApiUrl, true, '主服务返回格式不含 tasks 数组，已保留本地存储');
  }

  const remoteTasks: types.ControlTask[] = [];
  const remoteById = new Map<string, types.ControlTask>();
  for (const rawEntry of rawTaskList) {
    const converted = convertMainTaskToWorkbench(rawEntry);
    if (converted !== undefined) {
      remoteTasks.push(converted);
      remoteById.set(converted.id, converted);
    }
  }

  const localTasks = taskStore.getAllTasksSnapshot();
  const localById = new Map<string, types.ControlTask>();
  for (const localItem of localTasks) {
    localById.set(localItem.id, localItem);
  }

  const tasksToPull: types.ControlTask[] = [];
  let skippedCount = 0;
  for (const remoteItem of remoteTasks) {
    const localItem = localById.get(remoteItem.id);
    if (localItem === undefined) {
      if (direction !== 'push') {
        tasksToPull.push(remoteItem);
      }
      continue;
    }
    if (direction !== 'push' && remoteItem.updatedAt > localItem.updatedAt) {
      tasksToPull.push(remoteItem);
      continue;
    }
    if (remoteItem.updatedAt === localItem.updatedAt) {
      skippedCount += 1;
    }
  }

  const tasksToPush: types.ControlTask[] = [];
  if (direction !== 'pull') {
    for (const localItem of localTasks) {
      const remoteItem = remoteById.get(localItem.id);
      if (remoteItem === undefined || localItem.updatedAt > remoteItem.updatedAt) {
        tasksToPush.push(localItem);
      }
    }
  }

  const mergeResult = taskStore.mergeExternalTasks(tasksToPull);
  try {
    const remoteIds = new Set(remoteById.keys());
    const pushedCount = await pushTasksToMainApi(mainApiUrl, tasksToPush, remoteIds, tokenText, timeoutMs);
    const finalTotal = taskStore.getAllTasksSnapshot().length;
    return {
      ok: true,
      online: true,
      synced: true,
      mainApiUrl,
      pulledCount: mergeResult.mergedCount,
      pushedCount,
      skippedCount,
      totalCount: finalTotal,
      revision: taskStore.getRevision(),
      message: `主库双向同步完成：拉取 ${String(mergeResult.mergedCount)} 条，推送 ${String(pushedCount)} 条`,
    };
  } catch {
    const totalNow = taskStore.getAllTasksSnapshot().length;
    return {
      ok: true,
      online: true,
      synced: mergeResult.mergedCount > 0,
      mainApiUrl,
      pulledCount: mergeResult.mergedCount,
      pushedCount: 0,
      skippedCount,
      totalCount: totalNow,
      revision: mergeResult.revision,
      message: `已从主库拉取 ${String(mergeResult.mergedCount)} 条（回推失败，本地数据完好）`,
    };
  }
}
