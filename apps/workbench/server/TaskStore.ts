/**
 * 积木AI工作台（清单版）任务原子存储引擎：
 * 负责读写 `<dataDir>/control-plane-tasks.json`（临时文件 + rename 原子落盘），
 * 并完整实现 409 占坑防撞锁校验、CRUD、时间线事件追加、习惯打卡、待拍板时长计算与只读导入。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as security from './Security.ts';
import * as types from './Types.ts';

/** 账本文件名（与现役控制面保持完全一致）。 */
export const TASK_STORE_FILE_NAME = 'control-plane-tasks.json';

/** 内置默认清单分组列表。 */
export const DEFAULT_WORKBENCH_LISTS: readonly types.TaskListDef[] = [
  { id: 'inbox', name: '收集箱', icon: '📥', sortOrder: 0 },
  { id: 'work', name: '工作任务', icon: '💼', sortOrder: 1 },
  { id: 'habit', name: '日常习惯', icon: '🔥', sortOrder: 2 },
  { id: 'study', name: '学习安排', icon: '📘', sortOrder: 3 },
  { id: 'memo', name: '个人备忘', icon: '📝', sortOrder: 4 },
];

/** 各状态中文展示标签。 */
export const STATUS_ZH_LABELS: Readonly<Record<types.ControlTaskStatus, string>> = {
  pending_decision: '待拍板',    /** 等待老板决策 */
  ready: '可直接干',             /** 就绪待领用 */
  running: '执行中',             /** 正在执行且持有占坑锁 */
  blocked: '阻塞',               /** 受外部依赖或条件阻塞 */
  done: '已完成',                /** 已验收完成 */
  cancelled: '已取消',           /** 已废弃取消 */
};

/** 执行主体中文展示标签。 */
export const EXECUTOR_ZH_LABELS: Readonly<Record<types.ControlTaskExecutor, string>> = {
  human: '人工 (human)',    /** 人类个人清单任务 */
  bot: 'AI (bot)',          /** 机器人/智能体任务 */
};

/** 巡检模式中文展示标签。 */
export const PATROL_ZH_LABELS: Readonly<Record<types.ControlTaskPatrolMode, string>> = {
  none: '不巡检',       /** 关闭自动巡检 */
  watch: '观察',        /** 仅观测提醒 */
  auto: '自动巡检',     /** 到期自动认领执行 */
};

/** 状态排序权重（待拍板与执行中置顶）。 */
const STATUS_SORT_ORDER: Readonly<Record<types.ControlTaskStatus, number>> = {
  pending_decision: 0,    /** 最高优先置顶 */
  running: 1,             /** 其次展示执行中 */
  ready: 2,               /** 然后展示可直接干 */
  blocked: 3,             /** 其后展示阻塞任务 */
  done: 4,                /** 已完成折入底部 */
  cancelled: 5,           /** 已取消垫底 */
};

/** 优先级排序权重。 */
const PRIORITY_SORT_ORDER: Readonly<Record<types.ControlTaskPriority, number>> = {
  P0: 0,    /** P0 紧急最高 */
  P1: 1,    /** P1 重要推进 */
  P2: 2,    /** P2 常规排期 */
};

/** 简报、验收标准与事件正文最大允许字符数。 */
const MAX_TEXT_CHARS = 16000;

/** 任务标题最大允许字符数。 */
const MAX_TITLE_CHARS = 200;

/** 单条任务保留的时间线事件上限。 */
const MAX_EVENTS_PER_TASK = 500;

/** 标签与占坑锁数组条数上限。 */
const MAX_ARRAY_ITEMS = 200;

/** 习惯打卡日期数组条数上限。 */
const MAX_CHECKIN_ITEMS = 5000;

/** JS Date 支持的安全毫秒时间戳上界。 */
const MAX_TIMESTAMP_MS = 8.64e15;

/** 标准 YYYY-MM-DD 日期校验正则。 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/** 任务实体 ID 允许字符集正则。 */
const ID_PATTERN = /^[\w.:-]+$/u;

/** 可变任务构建类型（仅在存储层内部组装时使用）。 */
type MutableControlTask = {
  -readonly [K in keyof types.ControlTask]: types.ControlTask[K];
};

/** 任务写入统一回执结构。 */
export interface TaskMutationResult {
  readonly revision: number;                                       /** 落盘后最新账本修订号 */
  readonly task: types.ControlTask;                                /** 落盘后的任务深拷贝副本 */
  readonly activeLocks: Record<string, types.ActiveLockHolder>;    /** 当前活跃占坑锁快照 */
  readonly dispatchableIds: string[];                              /** 不撞锁的可立即派发任务 ID */
}

/** 工作台聚合统计与锁状态汇总。 */
interface BoardMetaSummary {
  readonly counts: Record<types.ControlTaskStatus, number>;              /** 各状态任务计数 */
  readonly executorCounts: Record<types.ControlTaskExecutor, number>;    /** 各执行主体活跃任务计数 */
  readonly humanOnlyCount: number;                                       /** 仅人工确认任务计数 */
  readonly listCounts: Record<string, number>;                           /** 各清单任务计数 */
  readonly quadrantCounts: Record<types.ControlTaskQuadrant, number>;    /** 各四象限未完成任务计数 */
  readonly activeLocks: Record<string, types.ActiveLockHolder>;          /** 当前活跃占坑锁 */
  readonly dispatchableIds: string[];                                    /** 可立即派发任务 ID 列表 */
  readonly pendingWaitMsById: Record<string, number>;                    /** 待拍板任务等待时长映射 */
}

/** 习惯打卡切换返回回执。 */
export interface ToggleCheckInResult {
  readonly revision: number;           /** 落盘后最新账本修订号 */
  readonly task: types.ControlTask;    /** 更新打卡记录后的任务副本 */
}

/** 永久删除任务返回回执。 */
export interface DeleteTaskResult {
  readonly revision: number;                                       /** 落盘后最新修订号 */
  readonly deleted: string;                                        /** 被删除的任务 ID */
  readonly activeLocks: Record<string, types.ActiveLockHolder>;    /** 最新活跃占坑锁 */
  readonly dispatchableIds: string[];                              /** 最新可派发任务 ID */
}

/** 新建自定义清单返回回执。 */
export interface CreateListResult {
  readonly revision: number;              /** 落盘后最新修订号 */
  readonly list: types.TaskListDef;       /** 新建或已匹配的清单定义 */
  readonly lists: types.TaskListDef[];    /** 最新完整清单列表 */
}

/** 导入 JSON 快照返回回执。 */
export interface ImportSnapshotResult {
  readonly revision: number;         /** 落盘后最新修订号 */
  readonly importedCount: number;    /** 本次导入的任务条数 */
  readonly totalCount: number;       /** 导入后账本任务总数 */
}

/**
 * 生成带前缀的唯一可读标识。
 * @param idPrefix 前缀文本（如 ct / list）。
 * @returns 唯一标识字符串。
 */
function generateEntityId(idPrefix: string): string {
  const timeToken = Date.now().toString(36);
  const randHex = crypto.randomBytes(3).toString('hex');
  return `${idPrefix}-${timeToken}-${randHex}`;
}

/**
 * 格式化本地日期为 YYYY-MM-DD 字符串。
 * @param timestampMs 毫秒时间戳。
 * @returns 本地日期字符串。
 */
export function formatLocalDateStr(timestampMs: number): string {
  const localDate = new Date(timestampMs);
  const yearStr = String(localDate.getFullYear());
  const monthStr = String(localDate.getMonth() + 1).padStart(2, '0');
  const dayStr = String(localDate.getDate()).padStart(2, '0');
  return `${yearStr}-${monthStr}-${dayStr}`;
}

/**
 * 判断未知值是否为纯记录对象。
 * @param rawValue 待检查值。
 * @param fieldLabel 错误提示字段名。
 * @returns 合法键值对对象。
 */
function checkRecordObject(rawValue: unknown, fieldLabel: string): Record<string, unknown> {
  if (typeof rawValue !== 'object' || rawValue === null || Array.isArray(rawValue)) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为 JSON 对象`);
  }

  return rawValue as Record<string, unknown>;
}

/**
 * 校验必填非空短文本并裁剪空白。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @param maxLen 允许最大长度。
 * @returns 清洗后的非空文本。
 */
function checkRequiredText(rawValue: unknown, fieldLabel: string, maxLen: number): string {
  if (typeof rawValue !== 'string') {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为字符串`);
  }

  const trimmedText = rawValue.trim();
  if (trimmedText.length === 0) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 不能为空白`);
  }
  if (trimmedText.length > maxLen) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 不能超过 ${String(maxLen)} 字符`);
  }

  return trimmedText;
}

/**
 * 校验可选字符串字段；undefined 返回 undefined，非字符串或超长抛 400。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @param maxLen 最大长度限制。
 * @returns 清洗后的字符串或 undefined。
 */
function checkOptionalText(rawValue: unknown, fieldLabel: string, maxLen = MAX_TEXT_CHARS): string | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'string') {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为字符串`);
  }

  const trimmedText = rawValue.trim();
  if (trimmedText.length > maxLen) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 不能超过 ${String(maxLen)} 字符`);
  }

  return trimmedText;
}

/**
 * 校验允许传 null 或空串清空的可选文本字段。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @param maxLen 最大长度限制。
 * @returns 清洗后的文本、null 或 undefined。
 */
function checkNullableText(rawValue: unknown, fieldLabel: string, maxLen: number): string | null | undefined {
  if (rawValue === undefined) return undefined;
  if (rawValue === null) return null;

  if (typeof rawValue !== 'string') {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为字符串或 null`);
  }

  const trimmedText = rawValue.trim();
  if (trimmedText.length === 0) return null;

  if (trimmedText.length > maxLen) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 不能超过 ${String(maxLen)} 字符`);
  }

  return trimmedText;
}

/**
 * 校验枚举值是否落在指定允许集合内。
 * @param rawValue 待检查值。
 * @param allowedList 允许枚举数组。
 * @param fieldLabel 字段名。
 * @returns 强类型枚举值。
 */
function checkEnumValue<T extends string>(rawValue: unknown, allowedList: readonly T[], fieldLabel: string): T {
  if (typeof rawValue === 'string') {
    for (const candidateVal of allowedList) {
      if (candidateVal === rawValue) return candidateVal;
    }
  }

  throw new security.WorkbenchHttpError(
    400,
    'BAD_INPUT',
    `${fieldLabel} 必须是以下之一：${allowedList.join(' / ')}`,
  );
}

/**
 * 校验并去重字符串数组（用于 lockTags、tags、checkIns）。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @param maxItems 条数上限。
 * @param maxItemLen 单项长度上限。
 * @returns 去重后的字符串数组。
 */
function normalizeTextArray(
  rawValue: unknown,
  fieldLabel: string,
  maxItems: number,
  maxItemLen: number,
): string[] {
  if (!Array.isArray(rawValue)) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为数组`);
  }
  if (rawValue.length > maxItems) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 最多 ${String(maxItems)} 项`);
  }

  const seenValues = new Set<string>();
  const cleanValues: string[] = [];
  for (const rawEntry of rawValue) {
    if (typeof rawEntry !== 'string') {
      throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 每项必须为字符串`);
    }

    const cleanEntry = rawEntry.trim();
    if (cleanEntry.length === 0 || seenValues.has(cleanEntry)) {
      continue;
    }
    if (cleanEntry.length > maxItemLen) {
      throw new security.WorkbenchHttpError(
        400,
        'BAD_INPUT',
        `单个 ${fieldLabel} 长度不能超过 ${String(maxItemLen)} 字符`,
      );
    }

    seenValues.add(cleanEntry);
    cleanValues.push(cleanEntry);
  }
  return cleanValues;
}

/**
 * 校验可选 YYYY-MM-DD 到期日。
 * @param rawValue 外部入参。
 * @returns 日期字符串、null 或 undefined。
 */
function checkDueDateValue(rawValue: unknown): string | null | undefined {
  const normalizedDate = checkNullableText(rawValue, 'dueDate', 32);
  if (normalizedDate === undefined || normalizedDate === null) return normalizedDate;

  if (!DATE_PATTERN.test(normalizedDate)) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'dueDate 必须满足 YYYY-MM-DD 格式');
  }

  return normalizedDate;
}

/**
 * 校验可选四象限键值（允许 null 或空串清空）。
 * @param rawValue 外部入参。
 * @returns 四象限键值、null 或 undefined。
 */
function checkQuadrantValue(rawValue: unknown): types.ControlTaskQuadrant | null | undefined {
  if (rawValue === undefined) return undefined;
  if (rawValue === null || rawValue === '') return null;

  return checkEnumValue(rawValue, types.WORKBENCH_TASK_QUADRANTS, 'quadrant');
}

/**
 * 校验可选有限数字字段。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @returns 数值或 undefined。
 */
function checkOptionalNumber(rawValue: unknown, fieldLabel: string): number | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为有效数字`);
  }

  return rawValue;
}

/**
 * 校验可选软删除时间戳。
 * @param rawValue 外部入参。
 * @returns 非负整数时间戳、null 或 undefined。
 */
function checkTrashedAtValue(rawValue: unknown): number | null | undefined {
  if (rawValue === undefined) return undefined;
  if (rawValue === null) return null;

  if (typeof rawValue !== 'number' || !Number.isSafeInteger(rawValue)) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'trashedAt 必须为合法非负整数时间戳或 null');
  }
  if (rawValue < 0 || rawValue > MAX_TIMESTAMP_MS) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'trashedAt 必须为合法非负整数时间戳或 null');
  }

  return rawValue;
}

/**
 * 校验可选布尔参数（undefined 返回 undefined，非布尔抛 400）。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @returns 布尔值或 undefined。
 */
function checkOptionalBoolean(rawValue: unknown, fieldLabel: string): boolean | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'boolean') {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为布尔值`);
  }

  return rawValue;
}

/**
 * 校验可选毫秒时间戳参数（支持 null 清空）。
 * @param rawValue 外部入参。
 * @param fieldLabel 字段名。
 * @returns 毫秒时间戳、null 或 undefined。
 */
function checkNullableTimestamp(rawValue: unknown, fieldLabel: string): number | null | undefined {
  if (rawValue === undefined) return undefined;
  if (rawValue === null) return null;

  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || rawValue < 0 || rawValue > MAX_TIMESTAMP_MS) {
    throw new security.WorkbenchHttpError(400, 'BAD_INPUT', `${fieldLabel} 必须为有效非负毫秒时间戳或 null`);
  }

  return Math.floor(rawValue);
}

/**
 * 校验 humanOnly、executor 与 patrol 三元一致性约束（对齐统一 tasks 表规则）：
 * - humanOnly=true 时强制 executor='human' 且 patrol='none'（显式传 bot/watch/auto 抛 400）；
 * - executor='human' 时巡检固定 patrol='none'（显式传 watch/auto 抛 400）。
 * @param params 目标与回退字段组合。
 * @returns 归一化后的执行主体与巡检模式。
 */
function resolveConsistentExecutorAndPatrol(params: {
  readonly humanOnly: boolean;                                          /** 仅人工硬锁标志 */
  readonly explicitExecutor: types.ControlTaskExecutor | undefined;     /** 显式传入的执行主体 */
  readonly explicitPatrol: types.ControlTaskPatrolMode | undefined;     /** 显式传入的巡检模式 */
  readonly fallbackExecutor: types.ControlTaskExecutor;                 /** 原有或默认执行主体 */
  readonly fallbackPatrol: types.ControlTaskPatrolMode;                 /** 原有或默认巡检模式 */
}): { readonly executor: types.ControlTaskExecutor; readonly patrol: types.ControlTaskPatrolMode } {
  if (params.humanOnly) {
    if (params.explicitExecutor === 'bot') {
      throw new security.WorkbenchHttpError(400, 'INVALID_HUMAN_ONLY_TASK', 'humanOnly=true 的任务禁止设置 executor=bot');
    }
    if (params.explicitPatrol === 'watch' || params.explicitPatrol === 'auto') {
      throw new security.WorkbenchHttpError(
        400,
        'INVALID_HUMAN_ONLY_TASK',
        'humanOnly=true 的任务禁止开启 patrol=watch|auto',
      );
    }
    return { executor: 'human', patrol: 'none' };
  }

  const nextExecutor = params.explicitExecutor ?? params.fallbackExecutor;
  let nextPatrol = params.explicitPatrol ?? params.fallbackPatrol;
  if (nextExecutor === 'human') {
    if (params.explicitPatrol === 'watch' || params.explicitPatrol === 'auto') {
      throw new security.WorkbenchHttpError(
        400,
        'INVALID_PATROL_EXECUTOR',
        '仅 executor=bot 的任务支持启用 patrol=watch|auto',
      );
    }
    nextPatrol = 'none';
  }

  return { executor: nextExecutor, patrol: nextPatrol };
}

/**
 * 判断任务是否已软删除进垃圾桶。
 * @param taskRecord 任务对象。
 * @returns 已入垃圾桶返回 true。
 */
function isTrashedTask(taskRecord: types.ControlTask): boolean {
  return taskRecord.trashedAt !== undefined && taskRecord.trashedAt !== null && taskRecord.trashedAt > 0;
}

/**
 * 计算任务的有效四象限（显式 quadrant 优先，否则按 P0->q1 / P1->q2 / P2->q3 推导）。
 * @param taskRecord 任务对象。
 * @returns 有效四象限键值。
 */
export function getEffectiveQuadrant(taskRecord: types.ControlTask): types.ControlTaskQuadrant {
  if (taskRecord.quadrant === 'q1' || taskRecord.quadrant === 'q2') return taskRecord.quadrant;
  if (taskRecord.quadrant === 'q3' || taskRecord.quadrant === 'q4') return taskRecord.quadrant;
  if (taskRecord.priority === 'P0') return 'q1';
  if (taskRecord.priority === 'P1') return 'q2';

  return 'q3';
}

/**
 * 计算待拍板任务从进入 pending_decision 状态至今的等待时长（毫秒）。
 * @param taskRecord 任务对象。
 * @param nowMs 当前参照毫秒时间戳。
 * @returns 非待拍板任务返回 0，待拍板任务返回等待毫秒数。
 */
export function getPendingDecisionWaitMs(taskRecord: types.ControlTask, nowMs: number = Date.now()): number {
  if (taskRecord.status !== 'pending_decision') return 0;

  let enteredAtMs: number | undefined;
  for (let idx = taskRecord.events.length - 1; idx >= 0; idx -= 1) {
    const taskEvent = taskRecord.events[idx];
    if (taskEvent === undefined) {
      continue;
    }

    const toPending =
      taskEvent.kind === 'status'
      && (taskEvent.text.includes('→ 待拍板') || taskEvent.text.includes('pending_decision'));
    const createdPending = taskEvent.kind === 'created' && taskEvent.text.includes('待拍板');
    if (toPending || createdPending) {
      enteredAtMs = taskEvent.at;
      break;
    }
  }

  const baseMs = enteredAtMs ?? taskRecord.updatedAt ?? taskRecord.createdAt;
  return Math.max(0, nowMs - baseMs);
}

/**
 * 深拷贝任务对象，防止外部修改污染内存缓存。
 * @param taskRecord 原始任务对象。
 * @returns 深拷贝后的新任务对象。
 */
function cloneTask(taskRecord: types.ControlTask): MutableControlTask {
  const clonedTask: MutableControlTask = {
    ...taskRecord,
    lockTags: [...taskRecord.lockTags],
    events: taskRecord.events.map((eventItem) => ({ ...eventItem })),
  };
  if (taskRecord.tags !== undefined) {
    clonedTask.tags = [...taskRecord.tags];
  }
  if (taskRecord.checkIns !== undefined) {
    clonedTask.checkIns = [...taskRecord.checkIns];
  }
  if (taskRecord.sourceRef !== undefined) {
    clonedTask.sourceRef = { ...taskRecord.sourceRef };
  }
  return clonedTask;
}

/**
 * 拷贝并按 sortOrder 排序清单列表。
 * @param taskLists 原始清单列表。
 * @returns 排序后的清单副本数组。
 */
function sortTaskLists(taskLists: readonly types.TaskListDef[]): types.TaskListDef[] {
  return taskLists
    .map((listItem) => ({ ...listItem }))
    .sort((listA, listB) => {
      const orderA = listA.sortOrder ?? Number.MAX_SAFE_INTEGER;
      const orderB = listB.sortOrder ?? Number.MAX_SAFE_INTEGER;
      return orderA - orderB;
    });
}

/**
 * 解析并规范化可选事件记录。
 * @param rawEvent 原始事件对象。
 * @param fallbackAt 缺失时间戳时的回退时刻。
 * @returns 规范化事件，非法则返回 undefined。
 */
function normalizeEventRecord(rawEvent: unknown, fallbackAt: number): types.ControlTaskEvent | undefined {
  if (typeof rawEvent !== 'object' || rawEvent === null || Array.isArray(rawEvent)) {
    return undefined;
  }

  const evMap = rawEvent as Record<string, unknown>;
  if (typeof evMap.text !== 'string') return undefined;

  let evKind: types.ControlTaskEventKind = 'note';
  if (typeof evMap.kind === 'string') {
    for (const candidateKind of types.WORKBENCH_TASK_EVENT_KINDS) {
      if (candidateKind === evMap.kind) {
        evKind = candidateKind;
      }
    }
  }

  let evAt = fallbackAt;
  if (typeof evMap.at === 'number' && Number.isFinite(evMap.at)) {
    evAt = evMap.at;
  }

  let evBy = 'central';
  if (typeof evMap.by === 'string' && evMap.by.trim().length > 0) {
    evBy = evMap.by.trim();
  }

  return { at: evAt, by: evBy, kind: evKind, text: evMap.text };
}

/**
 * 从磁盘或导入 JSON 记录中容错规范化单条任务（兼容 checkins 小写字段、缺省字段及统一 tasks 语义字段）。
 * @param rawEntry 未知 JSON 对象。
 * @returns 规范化后的 ControlTask，结构无效时返回 undefined。
 */
export function normalizeTaskRecord(rawEntry: unknown): types.ControlTask | undefined {
  if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
    return undefined;
  }

  const entryMap = rawEntry as Record<string, unknown>;
  if (typeof entryMap.id !== 'string' || typeof entryMap.title !== 'string') return undefined;

  const cleanId = entryMap.id.trim();
  const cleanTitle = entryMap.title.trim();
  if (cleanId.length === 0 || cleanTitle.length === 0) return undefined;

  let status: types.ControlTaskStatus = 'ready';
  if (typeof entryMap.status === 'string') {
    for (const candidateStatus of types.WORKBENCH_TASK_STATUSES) {
      if (candidateStatus === entryMap.status) {
        status = candidateStatus;
      }
    }
  }

  let priority: types.ControlTaskPriority = 'P1';
  if (typeof entryMap.priority === 'string') {
    for (const candidatePrio of types.WORKBENCH_TASK_PRIORITIES) {
      if (candidatePrio === entryMap.priority) {
        priority = candidatePrio;
      }
    }
  }

  let humanOnly = false;
  if (
    entryMap.humanOnly === true
    || entryMap.humanOnly === 1
    || entryMap.human_only === true
    || entryMap.human_only === 1
  ) {
    humanOnly = true;
  }

  let executor: types.ControlTaskExecutor = 'human';
  if (!humanOnly && (entryMap.executor === 'human' || entryMap.executor === 'bot')) {
    executor = entryMap.executor;
  }

  let patrol: types.ControlTaskPatrolMode = 'none';
  if (!humanOnly && executor === 'bot' && typeof entryMap.patrol === 'string') {
    for (const candidatePatrol of types.WORKBENCH_TASK_PATROL_MODES) {
      if (candidatePatrol === entryMap.patrol) {
        patrol = candidatePatrol;
      }
    }
  }

  let sessionId: string | null = null;
  if (typeof entryMap.sessionId === 'string' && entryMap.sessionId.trim().length > 0) {
    sessionId = entryMap.sessionId.trim();
  }

  let originSessionId: string | null = null;
  if (typeof entryMap.originSessionId === 'string' && entryMap.originSessionId.trim().length > 0) {
    originSessionId = entryMap.originSessionId.trim();
  }

  let createdAt = Date.now();
  if (typeof entryMap.createdAt === 'number' && Number.isFinite(entryMap.createdAt)) {
    createdAt = entryMap.createdAt;
  }

  let updatedAt = createdAt;
  if (typeof entryMap.updatedAt === 'number' && Number.isFinite(entryMap.updatedAt)) {
    updatedAt = entryMap.updatedAt;
  }

  let lastHeartbeatAt: number | null = null;
  if (typeof entryMap.lastHeartbeatAt === 'number' && Number.isFinite(entryMap.lastHeartbeatAt)) {
    lastHeartbeatAt = entryMap.lastHeartbeatAt;
  }

  const normalizedLockTags: string[] = [];
  if (Array.isArray(entryMap.lockTags)) {
    for (const tagValue of entryMap.lockTags) {
      if (typeof tagValue === 'string' && tagValue.trim().length > 0) {
        normalizedLockTags.push(tagValue.trim());
      }
    }
  }

  const normalizedEvents: types.ControlTaskEvent[] = [];
  if (Array.isArray(entryMap.events)) {
    for (const rawEvent of entryMap.events) {
      const parsedEvent = normalizeEventRecord(rawEvent, createdAt);
      if (parsedEvent !== undefined) {
        normalizedEvents.push(parsedEvent);
      }
    }
  }

  let summaryText = '';
  if (typeof entryMap.summary === 'string') {
    summaryText = entryMap.summary;
  }

  let ownerText = '';
  if (typeof entryMap.owner === 'string') {
    ownerText = entryMap.owner;
  }

  let criteriaText = '';
  if (typeof entryMap.doneCriteria === 'string') {
    criteriaText = entryMap.doneCriteria;
  }

  const taskResult: MutableControlTask = {
    id: cleanId,
    title: cleanTitle,
    summary: summaryText,
    status,
    priority,
    executor,
    patrol,
    humanOnly,
    owner: ownerText,
    sessionId,
    originSessionId,
    lockTags: normalizedLockTags,
    doneCriteria: criteriaText,
    events: normalizedEvents,
    createdAt,
    updatedAt,
    lastHeartbeatAt,
  };

  if (typeof entryMap.workspace === 'string' && entryMap.workspace.trim().length > 0) {
    taskResult.workspace = entryMap.workspace.trim();
  }
  if (typeof entryMap.list === 'string' && entryMap.list.trim().length > 0) {
    taskResult.list = entryMap.list.trim();
  }
  if (
    entryMap.quadrant === 'q1'
    || entryMap.quadrant === 'q2'
    || entryMap.quadrant === 'q3'
    || entryMap.quadrant === 'q4'
    || entryMap.quadrant === null
  ) {
    taskResult.quadrant = entryMap.quadrant;
  }
  if (Array.isArray(entryMap.tags)) {
    taskResult.tags = entryMap.tags
      .filter((tagEntry): tagEntry is string => typeof tagEntry === 'string' && tagEntry.trim().length > 0)
      .map((tagEntry) => tagEntry.trim());
  }
  if (entryMap.parentId === null || typeof entryMap.parentId === 'string') {
    taskResult.parentId = entryMap.parentId;
  }
  if (entryMap.dueDate === null || typeof entryMap.dueDate === 'string') {
    taskResult.dueDate = entryMap.dueDate;
  }
  if (entryMap.dueAt === null || (typeof entryMap.dueAt === 'number' && Number.isFinite(entryMap.dueAt))) {
    taskResult.dueAt = entryMap.dueAt;
  }
  if (entryMap.remindAt === null || (typeof entryMap.remindAt === 'number' && Number.isFinite(entryMap.remindAt))) {
    taskResult.remindAt = entryMap.remindAt;
  }
  if (typeof entryMap.resultSummary === 'string') {
    taskResult.resultSummary = entryMap.resultSummary;
  }
  if (
    entryMap.completedAt === null
    || (typeof entryMap.completedAt === 'number' && Number.isFinite(entryMap.completedAt))
  ) {
    taskResult.completedAt = entryMap.completedAt;
  }

  //M 兼容现役 checkIns 与外部输入 checkins 两种大小写形式。
  const rawCheckIns = entryMap.checkIns ?? entryMap.checkins;
  if (Array.isArray(rawCheckIns)) {
    taskResult.checkIns = rawCheckIns
      .filter((dateEntry): dateEntry is string => typeof dateEntry === 'string' && dateEntry.trim().length > 0)
      .map((dateEntry) => dateEntry.trim());
  }
  if (entryMap.kind === 'task' || entryMap.kind === 'habit' || entryMap.kind === 'countdown') {
    taskResult.kind = entryMap.kind;
  }
  if (typeof entryMap.icon === 'string' && entryMap.icon.trim().length > 0) {
    taskResult.icon = entryMap.icon.trim();
  }
  if (entryMap.trashedAt === null || typeof entryMap.trashedAt === 'number') {
    taskResult.trashedAt = entryMap.trashedAt;
  }
  if (typeof entryMap.sortOrder === 'number' && Number.isFinite(entryMap.sortOrder)) {
    taskResult.sortOrder = entryMap.sortOrder;
  }
  if (entryMap.countdownMode === 'down' || entryMap.countdownMode === 'up') {
    taskResult.countdownMode = entryMap.countdownMode;
  }
  if (typeof entryMap.sourceRef === 'object' && entryMap.sourceRef !== null && !Array.isArray(entryMap.sourceRef)) {
    taskResult.sourceRef = { ...(entryMap.sourceRef as Record<string, unknown>) };
  }

  return taskResult;
}

/**
 * 判断磁盘上的清单定义条目是否有效。
 * @param rawEntry 未知对象。
 * @returns 是合法 TaskListDef 返回 true。
 */
function isValidListRecord(rawEntry: unknown): rawEntry is types.TaskListDef {
  if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) return false;

  const entryMap = rawEntry as Record<string, unknown>;
  if (typeof entryMap.id !== 'string' || entryMap.id.trim().length === 0) return false;

  return typeof entryMap.name === 'string' && entryMap.name.trim().length > 0;
}

/**
 * 将创建或更新请求体中的扩展字段校验并写入可变任务对象。
 * @param requestBody 已校验的请求体对象。
 * @param taskId 任务唯一 ID。
 * @param targetTask 待写入的可变任务对象。
 */
function applyExtendedTaskFields(
  requestBody: Record<string, unknown>,
  taskId: string,
  targetTask: MutableControlTask,
): void {
  if ('kind' in requestBody && requestBody.kind !== undefined) {
    targetTask.kind = checkEnumValue(requestBody.kind, types.WORKBENCH_TASK_KINDS, 'kind');
  }
  if ('workspace' in requestBody && requestBody.workspace !== undefined) {
    const wsVal = checkOptionalText(requestBody.workspace, 'workspace', 191);
    if (wsVal === '') {
      delete targetTask.workspace;
    }
    if (wsVal !== undefined && wsVal !== '') {
      targetTask.workspace = wsVal;
    }
  }
  if ('list' in requestBody && requestBody.list !== undefined) {
    const listName = checkOptionalText(requestBody.list, 'list', 80);
    if (listName === '') {
      delete targetTask.list;
    }
    if (listName !== undefined && listName !== '') {
      targetTask.list = listName;
    }
  }
  if ('parentId' in requestBody && requestBody.parentId !== undefined) {
    const nextParentId = checkNullableText(requestBody.parentId, 'parentId', 120);
    if (nextParentId === taskId) {
      throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'parentId 不能等于任务自身 id');
    }
    targetTask.parentId = nextParentId;
  }
  if ('sessionId' in requestBody && requestBody.sessionId !== undefined) {
    const nextSessionId = checkNullableText(requestBody.sessionId, 'sessionId', 191);
    if (nextSessionId !== undefined) {
      targetTask.sessionId = nextSessionId;
    }
  }
  if ('originSessionId' in requestBody && requestBody.originSessionId !== undefined) {
    const nextOriginId = checkNullableText(requestBody.originSessionId, 'originSessionId', 191);
    if (nextOriginId !== undefined) {
      targetTask.originSessionId = nextOriginId;
    }
  }
  if ('quadrant' in requestBody && requestBody.quadrant !== undefined) {
    targetTask.quadrant = checkQuadrantValue(requestBody.quadrant);
  }
  if ('dueDate' in requestBody && requestBody.dueDate !== undefined) {
    targetTask.dueDate = checkDueDateValue(requestBody.dueDate);
  }
  if ('dueAt' in requestBody && requestBody.dueAt !== undefined) {
    targetTask.dueAt = checkNullableTimestamp(requestBody.dueAt, 'dueAt');
  }
  if ('remindAt' in requestBody && requestBody.remindAt !== undefined) {
    targetTask.remindAt = checkNullableTimestamp(requestBody.remindAt, 'remindAt');
  }
  if ('resultSummary' in requestBody && requestBody.resultSummary !== undefined) {
    targetTask.resultSummary = checkOptionalText(requestBody.resultSummary, 'resultSummary') ?? '';
  }
  if ('icon' in requestBody && requestBody.icon !== undefined) {
    const iconVal = checkOptionalText(requestBody.icon, 'icon', 32);
    if (iconVal === '') {
      delete targetTask.icon;
    }
    if (iconVal !== undefined && iconVal !== '') {
      targetTask.icon = iconVal;
    }
  }
  if ('tags' in requestBody && requestBody.tags !== undefined) {
    targetTask.tags = normalizeTextArray(requestBody.tags, 'tags', MAX_ARRAY_ITEMS, 60);
  }

  //M 兼容 checkIns 与 checkins 两种传参键名。
  const rawCheckIns = requestBody.checkIns ?? requestBody.checkins;
  if (rawCheckIns !== undefined) {
    targetTask.checkIns = normalizeTextArray(rawCheckIns, 'checkIns', MAX_CHECKIN_ITEMS, 32);
  }
  if ('trashedAt' in requestBody && requestBody.trashedAt !== undefined) {
    targetTask.trashedAt = checkTrashedAtValue(requestBody.trashedAt);
  }
  if ('sortOrder' in requestBody && requestBody.sortOrder !== undefined) {
    targetTask.sortOrder = checkOptionalNumber(requestBody.sortOrder, 'sortOrder');
  }
}

/**
 * 收集补丁更新前后的人类可读变更摘要。
 * @param currentTask 更新前任务。
 * @param updatedTask 更新后任务。
 * @returns 中文变更描述数组。
 */
function collectPatchChanges(currentTask: types.ControlTask, updatedTask: types.ControlTask): string[] {
  const changeList: string[] = [];
  if (updatedTask.status !== currentTask.status) {
    changeList.push(`状态 ${STATUS_ZH_LABELS[currentTask.status]} → ${STATUS_ZH_LABELS[updatedTask.status]}`);
  }
  if (updatedTask.priority !== currentTask.priority) {
    changeList.push(`优先级 ${currentTask.priority} → ${updatedTask.priority}`);
  }
  if (updatedTask.executor !== currentTask.executor) {
    changeList.push(`执行主体 ${EXECUTOR_ZH_LABELS[currentTask.executor]} → ${EXECUTOR_ZH_LABELS[updatedTask.executor]}`);
  }
  if (updatedTask.patrol !== currentTask.patrol) {
    changeList.push(`巡检模式 ${PATROL_ZH_LABELS[currentTask.patrol]} → ${PATROL_ZH_LABELS[updatedTask.patrol]}`);
  }
  if (updatedTask.humanOnly !== currentTask.humanOnly) {
    let lockAction = '解除仅人工锁';
    if (updatedTask.humanOnly) {
      lockAction = '开启仅人工确认锁（禁止 AI 代点）';
    }
    changeList.push(lockAction);
  }
  if (updatedTask.owner !== currentTask.owner) {
    let fromOwner = '未认领';
    if (currentTask.owner !== '') {
      fromOwner = currentTask.owner;
    }
    let toOwner = '未认领';
    if (updatedTask.owner !== '') {
      toOwner = updatedTask.owner;
    }
    changeList.push(`负责人 ${fromOwner} → ${toOwner}`);
  }
  if (updatedTask.sessionId !== currentTask.sessionId) {
    changeList.push(`会话绑定 ${currentTask.sessionId ?? '无'} → ${updatedTask.sessionId ?? '无'}`);
  }
  if (updatedTask.originSessionId !== currentTask.originSessionId) {
    changeList.push(`源会话 ${currentTask.originSessionId ?? '无'} → ${updatedTask.originSessionId ?? '无'}`);
  }
  if (JSON.stringify(updatedTask.lockTags) !== JSON.stringify(currentTask.lockTags)) {
    let lockText = '无';
    if (updatedTask.lockTags.length > 0) {
      lockText = updatedTask.lockTags.join(', ');
    }
    changeList.push(`占坑锁 [${lockText}]`);
  }
  if (updatedTask.title !== currentTask.title) {
    changeList.push(`标题改为「${updatedTask.title}」`);
  }
  if (updatedTask.summary !== currentTask.summary) {
    changeList.push('更新方案简报');
  }
  if (updatedTask.doneCriteria !== currentTask.doneCriteria) {
    changeList.push('更新验收标准');
  }
  if ((updatedTask.list ?? '工作任务') !== (currentTask.list ?? '工作任务')) {
    changeList.push(`清单调整为「${updatedTask.list ?? '工作任务'}」`);
  }
  if (updatedTask.quadrant !== currentTask.quadrant) {
    changeList.push(`四象限调整为 ${updatedTask.quadrant ?? '自动'}`);
  }
  return changeList;
}

/**
 * 推导局部更新对应的时间线事件类型。
 * @param customKind 请求显式指定类型。
 * @param currentStatus 原状态。
 * @param nextStatus 新状态。
 * @param isHeartbeat 是否触发心跳。
 * @param changeCount 字段变动条数。
 * @returns 事件类型枚举。
 */
function resolvePatchEventKind(
  customKind: types.ControlTaskEventKind | undefined,
  currentStatus: types.ControlTaskStatus,
  nextStatus: types.ControlTaskStatus,
  isHeartbeat: boolean,
  changeCount: number,
): types.ControlTaskEventKind {
  if (customKind !== undefined) return customKind;
  if (nextStatus === 'cancelled' && currentStatus !== 'cancelled') return 'cancelled';
  if (nextStatus !== currentStatus) return 'status';
  if (isHeartbeat && changeCount === 0) return 'heartbeat';

  return 'scope_change';
}

/**
 * 判断任务是否匹配筛选条件。
 * @param taskRecord 任务对象。
 * @param queryFilter 筛选条件。
 * @returns 命中筛选条件返回 true。
 */
function matchesTaskQueryFilter(taskRecord: types.ControlTask, queryFilter: types.TaskQueryFilter): boolean {
  if (queryFilter.includeTrashed !== true && isTrashedTask(taskRecord)) return false;

  if (queryFilter.executor !== undefined && taskRecord.executor !== queryFilter.executor) {
    return false;
  }
  if (queryFilter.patrol !== undefined && taskRecord.patrol !== queryFilter.patrol) return false;

  if (queryFilter.humanOnly !== undefined && taskRecord.humanOnly !== queryFilter.humanOnly) {
    return false;
  }
  if (queryFilter.sessionId !== undefined && queryFilter.sessionId !== '') {
    if (taskRecord.sessionId !== queryFilter.sessionId) return false;
  }

  if (queryFilter.statuses !== undefined && queryFilter.statuses.length > 0) {
    if (!queryFilter.statuses.includes(taskRecord.status)) return false;
  }
  if (queryFilter.list !== undefined && queryFilter.list !== '') {
    const taskListName = taskRecord.list ?? '工作任务';
    if (taskListName !== queryFilter.list) return false;
  }
  if (queryFilter.quadrant !== undefined) {
    if (getEffectiveQuadrant(taskRecord) !== queryFilter.quadrant) return false;
  }
  if (queryFilter.priority !== undefined) {
    if (taskRecord.priority !== queryFilter.priority) return false;
  }
  if (queryFilter.tag !== undefined && queryFilter.tag !== '') {
    const tagList = taskRecord.tags ?? [];
    if (!tagList.includes(queryFilter.tag)) return false;
  }
  if (queryFilter.keyword !== undefined && queryFilter.keyword.trim() !== '') {
    const lowerKw = queryFilter.keyword.trim().toLowerCase();
    const inId = taskRecord.id.toLowerCase().includes(lowerKw);
    const inTitle = taskRecord.title.toLowerCase().includes(lowerKw);
    const inSummary = taskRecord.summary.toLowerCase().includes(lowerKw);
    const inOwner = taskRecord.owner.toLowerCase().includes(lowerKw);
    const inTags = (taskRecord.tags ?? []).some((tagEntry) => tagEntry.toLowerCase().includes(lowerKw));
    const inLocks = taskRecord.lockTags.some((lockEntry) => lockEntry.toLowerCase().includes(lowerKw));
    if (!inId && !inTitle && !inSummary && !inOwner && !inTags && !inLocks) return false;
  }
  return true;
}

/**
 * 积木AI工作台（清单版）原子存储管理类。
 */
export class TaskStore {
  private readonly filePath: string;                /** control-plane-tasks.json 磁盘路径 */
  private revision = 0;                             /** 账本递增修订号 */
  private taskRecords: types.ControlTask[] = [];    /** 内存中保存的全量任务数组 */
  private taskLists: types.TaskListDef[] = [];      /** 自定义清单定义列表 */
  private preservedViews: unknown[] = [];           /** 兼容保留导入文件中的 views 字段 */

  /**
   * 构造 TaskStore 并从 `<dataDir>/control-plane-tasks.json` 初始化任务数据。
   * @param dataDir 数据目录路径。
   */
  constructor(dataDir: string) {
    const safeDir = security.checkSafeDataDir(dataDir);
    this.filePath = path.resolve(safeDir, TASK_STORE_FILE_NAME);
    this.taskLists = DEFAULT_WORKBENCH_LISTS.map((listItem) => ({ ...listItem }));
    this.loadFromDisk();
  }

  /**
   * 获取底层持久化 JSON 文件路径。
   * @returns 账本文件绝对路径。
   */
  getFilePath(): string {
    return this.filePath;
  }

  /**
   * 获取当前账本递增修订号。
   * @returns 当前版本号整数。
   */
  getRevision(): number {
    return this.revision;
  }

  /**
   * 按 ID 获取单张任务卡深拷贝副本。
   * @param taskId 任务唯一 ID。
   * @returns 任务副本或 undefined。
   */
  getTask(taskId: string): types.ControlTask | undefined {
    const foundTask = this.taskRecords.find((taskEntry) => taskEntry.id === taskId);
    if (foundTask === undefined) return undefined;

    return cloneTask(foundTask);
  }

  /**
   * 从磁盘读取并容错解析 control-plane-tasks.json。
   */
  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;

    const rawText = fs.readFileSync(this.filePath, 'utf8');
    const parsedData = JSON.parse(rawText) as Record<string, unknown>;
    const revValue = parsedData.revision;
    if (typeof revValue === 'number' && Number.isSafeInteger(revValue) && revValue >= 0) {
      this.revision = revValue;
    }
    if (Array.isArray(parsedData.tasks)) {
      const normalizedTasks: types.ControlTask[] = [];
      for (const rawTask of parsedData.tasks) {
        const parsedTask = normalizeTaskRecord(rawTask);
        if (parsedTask !== undefined) {
          normalizedTasks.push(parsedTask);
        }
      }
      this.taskRecords = normalizedTasks;
    }
    if (Array.isArray(parsedData.lists)) {
      const validLists = parsedData.lists.filter(isValidListRecord);
      if (validLists.length > 0) {
        this.taskLists = sortTaskLists(validLists);
      }
    }
    if (Array.isArray(parsedData.views)) {
      this.preservedViews = parsedData.views;
    }
  }

  /**
   * 临时文件 + rename 原子落盘，成功后更新内存快照。
   * @param nextRevision 新修订号。
   * @param nextTasks 新任务数组。
   * @param nextLists 新清单数组。
   */
  private saveToDisk(
    nextRevision: number,
    nextTasks: types.ControlTask[],
    nextLists: types.TaskListDef[] = this.taskLists,
  ): void {
    const payload: types.ControlPlaneFile = {
      version: 1,
      revision: nextRevision,
      tasks: nextTasks,
      lists: nextLists,
      views: this.preservedViews,
    };
    const serializedJson = `${JSON.stringify(payload, null, 2)}\n`;
    const parentDir = path.dirname(this.filePath);
    fs.mkdirSync(parentDir, { recursive: true });

    const uniqueSuffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpFilePath = `${this.filePath}.tmp.${uniqueSuffix}`;
    try {
      fs.writeFileSync(tmpFilePath, serializedJson, 'utf8');
      fs.renameSync(tmpFilePath, this.filePath);
    } catch (writeError: unknown) {
      if (fs.existsSync(tmpFilePath)) {
        fs.rmSync(tmpFilePath, { force: true });
      }
      throw writeError;
    }

    this.revision = nextRevision;
    this.taskRecords = nextTasks;
    this.taskLists = nextLists;
  }

  /**
   * 返回当前内存全量任务深拷贝快照（含已软删除任务，供主库双向同步比对使用）。
   * @returns 全量任务副本数组。
   */
  getAllTasksSnapshot(): types.ControlTask[] {
    return this.taskRecords.map(cloneTask);
  }

  /**
   * 幂等合并外部同步拉取的任务集合并原子落盘（空数组时零写盘、零修订号递增）。
   * @param incomingTasks 待写入或覆盖的任务数组。
   * @returns 合并条数与最新修订号。
   */
  mergeExternalTasks(incomingTasks: readonly types.ControlTask[]): {
    readonly mergedCount: number;    /** 写入或更新的任务条数 */
    readonly revision: number;       /** 落盘后最新账本修订号 */
  } {
    if (incomingTasks.length === 0) return { mergedCount: 0, revision: this.revision };

    const taskById = new Map<string, types.ControlTask>();
    for (const currentItem of this.taskRecords) {
      taskById.set(currentItem.id, cloneTask(currentItem));
    }

    let mergedCount = 0;
    for (const rawIncoming of incomingTasks) {
      const normalized = normalizeTaskRecord(rawIncoming);
      if (normalized !== undefined) {
        taskById.set(normalized.id, normalized);
        mergedCount += 1;
      }
    }

    if (mergedCount === 0) return { mergedCount: 0, revision: this.revision };

    const nextTasks = Array.from(taskById.values());
    this.saveToDisk(this.revision + 1, nextTasks);
    return { mergedCount, revision: this.revision };
  }

  /**
   * 计算全量统计计数、活跃占坑锁、可派发队列与待拍板等待时长。
   * @param nowMs 当前时间戳（用于计算待拍板等待时长）。
   * @returns 工作台聚合元数据。
   */
  private computeBoardMeta(nowMs: number = Date.now()): BoardMetaSummary {
    const counts: Record<types.ControlTaskStatus, number> = {
      pending_decision: 0,
      ready: 0,
      running: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
    };
    const executorCounts: Record<types.ControlTaskExecutor, number> = { human: 0, bot: 0 };
    let humanOnlyCount = 0;
    const listCounts: Record<string, number> = {};
    const quadrantCounts: Record<types.ControlTaskQuadrant, number> = { q1: 0, q2: 0, q3: 0, q4: 0 };
    const activeLocks: Record<string, types.ActiveLockHolder> = {};
    const pendingWaitMsById: Record<string, number> = {};

    for (const taskItem of this.taskRecords) {
      if (isTrashedTask(taskItem)) {
        continue;
      }
      counts[taskItem.status] += 1;

      if (taskItem.status !== 'cancelled') {
        executorCounts[taskItem.executor] += 1;
        if (taskItem.humanOnly) {
          humanOnlyCount += 1;
        }
      }

      const belongingList = taskItem.list ?? '工作任务';
      listCounts[belongingList] = (listCounts[belongingList] ?? 0) + 1;

      if (taskItem.status !== 'done' && taskItem.status !== 'cancelled') {
        const effectiveQ = getEffectiveQuadrant(taskItem);
        quadrantCounts[effectiveQ] += 1;
      }
      if (taskItem.status === 'pending_decision') {
        pendingWaitMsById[taskItem.id] = getPendingDecisionWaitMs(taskItem, nowMs);
      }
      if (taskItem.status !== 'running') {
        continue;
      }
      for (const lockTag of taskItem.lockTags) {
        if (activeLocks[lockTag] === undefined) {
          activeLocks[lockTag] = {
            taskId: taskItem.id,
            title: taskItem.title,
            owner: taskItem.owner,
          };
        }
      }
    }

    const readyCandidates = this.taskRecords.filter((taskItem) => {
      if (isTrashedTask(taskItem) || taskItem.status !== 'ready') return false;

      return taskItem.lockTags.every((lockTag) => activeLocks[lockTag] === undefined);
    });
    readyCandidates.sort((taskA, taskB) => {
      const prioDiff = PRIORITY_SORT_ORDER[taskA.priority] - PRIORITY_SORT_ORDER[taskB.priority];
      if (prioDiff !== 0) return prioDiff;

      return taskA.createdAt - taskB.createdAt;
    });

    return {
      counts,
      executorCounts,
      humanOnlyCount,
      listCounts,
      quadrantCounts,
      activeLocks,
      dispatchableIds: readyCandidates.map((taskItem) => taskItem.id),
      pendingWaitMsById,
    };
  }

  /**
   * 检查目标 lockTags 是否与其它正在 running 的非垃圾桶任务冲突；冲突时抛出 409 LockConflictError。
   * @param lockTags 待检查占坑标签数组。
   * @param excludeTaskId 排除的任务 ID（更新自身时跳过自己）。
   */
  private assertNoLockConflict(lockTags: readonly string[], excludeTaskId?: string): void {
    if (lockTags.length === 0) return;

    const conflicts: types.LockConflictDetail[] = [];
    for (const runningTask of this.taskRecords) {
      if (runningTask.status !== 'running' || isTrashedTask(runningTask) || runningTask.id === excludeTaskId) {
        continue;
      }
      for (const lockTag of lockTags) {
        if (runningTask.lockTags.includes(lockTag)) {
          conflicts.push({
            lockTag,
            taskId: runningTask.id,
            title: runningTask.title,
            owner: runningTask.owner,
          });
        }
      }
    }
    if (conflicts.length === 0) return;

    const conflictDesc = conflicts
      .map((conflictItem) => {
        let holderName = '未署名节点';
        if (conflictItem.owner !== '') {
          holderName = conflictItem.owner;
        }
        return `${conflictItem.lockTag}（正由 ${holderName} 执行「${conflictItem.title}」[${conflictItem.taskId}] 占用）`;
      })
      .join('；');
    throw new security.LockConflictError(`占坑防撞锁冲突，无法进入 running：${conflictDesc}`, conflicts);
  }

  /**
   * 汇总所有可见清单定义（含任务里出现但尚未显式建档的虚拟清单）。
   * @returns 排序后的清单定义列表。
   */
  private getResolvedLists(): types.TaskListDef[] {
    const byName = new Map<string, types.TaskListDef>();
    for (const listDef of this.taskLists) {
      byName.set(listDef.name, { ...listDef });
    }
    for (const taskItem of this.taskRecords) {
      if (isTrashedTask(taskItem)) {
        continue;
      }
      const listName = taskItem.list ?? '工作任务';
      if (!byName.has(listName)) {
        byName.set(listName, {
          id: `virtual-${listName}`,
          name: listName,
          icon: '📋',
          sortOrder: 99,
        });
      }
    }
    return sortTaskLists(Array.from(byName.values()));
  }

  /**
   * 按多维条件筛选并返回工作台完整快照。
   * @param queryFilter 可选状态/执行主体/巡检/清单/象限/优先级/标签/关键词筛选条件。
   * @returns 含任务、统计计数、活跃锁与待拍板等待时长的快照。
   */
  listTasks(queryFilter: types.TaskQueryFilter = {}): types.TaskBoardSnapshot {
    const metaInfo = this.computeBoardMeta();
    const matchedTasks = this.taskRecords
      .filter((taskItem) => matchesTaskQueryFilter(taskItem, queryFilter))
      .map(cloneTask)
      .sort((taskA, taskB) => {
        const statusDiff = STATUS_SORT_ORDER[taskA.status] - STATUS_SORT_ORDER[taskB.status];
        if (statusDiff !== 0) return statusDiff;

        const prioDiff = PRIORITY_SORT_ORDER[taskA.priority] - PRIORITY_SORT_ORDER[taskB.priority];
        if (prioDiff !== 0) return prioDiff;

        return taskB.updatedAt - taskA.updatedAt;
      });

    return {
      ok: true,
      revision: this.revision,
      tasks: matchedTasks,
      lists: this.getResolvedLists(),
      counts: metaInfo.counts,
      executorCounts: metaInfo.executorCounts,
      humanOnlyCount: metaInfo.humanOnlyCount,
      listCounts: metaInfo.listCounts,
      quadrantCounts: metaInfo.quadrantCounts,
      activeLocks: metaInfo.activeLocks,
      dispatchableIds: metaInfo.dispatchableIds,
      pendingWaitMsById: metaInfo.pendingWaitMsById,
    };
  }

  /**
   * 创建新任务卡（默认 status='ready'，默认 priority='P1'，进入 running 前强校验 409 撞锁与 humanOnly 守卫）。
   * @param rawBody 请求体 JSON 对象。
   * @param actor 调用主体身份（human 或 bot）。
   * @returns 写入后的任务与最新锁状态。
   */
  createTask(rawBody: unknown, actor: security.WorkbenchTaskActor = 'human'): TaskMutationResult {
    const requestBody = checkRecordObject(rawBody, '请求体');
    const customId = checkOptionalText(requestBody.id, 'id', 120);
    let taskId = generateEntityId('ct');
    if (customId !== undefined && customId !== '') {
      if (!ID_PATTERN.test(customId)) {
        throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'id 只能包含字母、数字、下划线、点、冒号或短横线');
      }
      if (this.taskRecords.some((existingTask) => existingTask.id === customId)) {
        throw new security.WorkbenchHttpError(409, 'DUPLICATE_ID', `任务 ID 已存在：${customId}`);
      }
      taskId = customId;
    }

    const titleText = checkRequiredText(requestBody.title, 'title', MAX_TITLE_CHARS);
    const summaryText = checkOptionalText(requestBody.summary, 'summary') ?? '';
    let initialStatus: types.ControlTaskStatus = 'ready';
    if (requestBody.status !== undefined) {
      initialStatus = checkEnumValue(requestBody.status, types.WORKBENCH_TASK_STATUSES, 'status');
    }

    let initialPriority: types.ControlTaskPriority = 'P1';
    if (requestBody.priority !== undefined) {
      initialPriority = checkEnumValue(requestBody.priority, types.WORKBENCH_TASK_PRIORITIES, 'priority');
    }

    const humanOnly = checkOptionalBoolean(requestBody.humanOnly, 'humanOnly') ?? false;
    let explicitExecutor: types.ControlTaskExecutor | undefined;
    if (requestBody.executor !== undefined) {
      explicitExecutor = checkEnumValue(requestBody.executor, types.WORKBENCH_TASK_EXECUTORS, 'executor');
    }
    let explicitPatrol: types.ControlTaskPatrolMode | undefined;
    if (requestBody.patrol !== undefined) {
      explicitPatrol = checkEnumValue(requestBody.patrol, types.WORKBENCH_TASK_PATROL_MODES, 'patrol');
    }
    const { executor, patrol } = resolveConsistentExecutorAndPatrol({
      humanOnly,
      explicitExecutor,
      explicitPatrol,
      fallbackExecutor: 'human',
      fallbackPatrol: 'none',
    });

    //G humanOnly 硬守卫：严禁 AI 直接创建已处于执行中或已完成的人类专属个人任务。
    if (actor !== 'human' && humanOnly && (initialStatus === 'running' || initialStatus === 'done')) {
      throw new security.WorkbenchHttpError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止代为创建已执行或已完成的 humanOnly 个人任务');
    }

    let lockTags: string[] = [];
    if (requestBody.lockTags !== undefined) {
      lockTags = normalizeTextArray(requestBody.lockTags, 'lockTags', MAX_ARRAY_ITEMS, 80);
    }

    const sessionId = checkNullableText(requestBody.sessionId, 'sessionId', 191) ?? null;
    const originSessionId = checkNullableText(requestBody.originSessionId, 'originSessionId', 191) ?? null;
    const ownerText = checkOptionalText(requestBody.owner, 'owner', 120) ?? '';
    const doneCriteriaText = checkOptionalText(requestBody.doneCriteria, 'doneCriteria') ?? '';
    const actorBy = checkOptionalText(requestBody.by, 'by', 120) || ownerText || 'boss';
    const nowMs = Date.now();
    const defaultNote = `创建任务（状态：${STATUS_ZH_LABELS[initialStatus]}，优先级：${initialPriority}）`;
    const initialNote = checkOptionalText(requestBody.initialNote, 'initialNote') || defaultNote;

    let initialHeartbeat: number | null = null;
    if (initialStatus === 'running') {
      initialHeartbeat = nowMs;
    }

    let completedAt: number | null = null;
    if (initialStatus === 'done') {
      completedAt = nowMs;
    }

    const newTask: MutableControlTask = {
      id: taskId,
      title: titleText,
      summary: summaryText,
      status: initialStatus,
      priority: initialPriority,
      executor,
      patrol,
      humanOnly,
      owner: ownerText,
      sessionId,
      originSessionId,
      lockTags,
      doneCriteria: doneCriteriaText,
      events: [{ at: nowMs, by: actorBy, kind: 'created', text: initialNote }],
      createdAt: nowMs,
      updatedAt: nowMs,
      completedAt,
      lastHeartbeatAt: initialHeartbeat,
    };
    applyExtendedTaskFields(requestBody, taskId, newTask);

    if (newTask.status === 'running' && !isTrashedTask(newTask)) {
      this.assertNoLockConflict(newTask.lockTags, taskId);
    }

    const nextTasks = [...this.taskRecords, newTask];
    this.saveToDisk(this.revision + 1, nextTasks);
    const metaInfo = this.computeBoardMeta();
    return {
      revision: this.revision,
      task: cloneTask(newTask),
      activeLocks: metaInfo.activeLocks,
      dispatchableIds: metaInfo.dispatchableIds,
    };
  }

  /**
   * 局部更新任务字段（切入或保持 running 时执行 409 占坑防撞锁校验；humanOnly 时拦死 AI/bot 修改）。
   * @param taskId 目标任务 ID。
   * @param rawBody 局部更新 JSON 对象。
   * @param actor 调用主体身份（human 或 bot）。
   * @returns 落盘后的任务与最新锁状态。
   */
  patchTask(taskId: string, rawBody: unknown, actor: security.WorkbenchTaskActor = 'human'): TaskMutationResult {
    const taskIndex = this.taskRecords.findIndex((taskEntry) => taskEntry.id === taskId);
    if (taskIndex < 0) {
      throw new security.WorkbenchHttpError(404, 'NOT_FOUND', `任务不存在：${taskId}`);
    }

    const requestBody = checkRecordObject(rawBody, '请求体');
    const currentTask = this.taskRecords[taskIndex];
    //G humanOnly 硬守卫：严禁 AI / bot 执行器修改或代点仅人工确认任务。
    if (actor !== 'human' && currentTask.humanOnly) {
      throw new security.WorkbenchHttpError(
        403,
        'HUMAN_ONLY_GUARD',
        'humanOnly 仅人工确认任务严禁 AI/bot 执行器修改或代点完成',
      );
    }

    const updatedTask = cloneTask(currentTask);

    if ('title' in requestBody && requestBody.title !== undefined) {
      updatedTask.title = checkRequiredText(requestBody.title, 'title', MAX_TITLE_CHARS);
    }
    if ('summary' in requestBody && requestBody.summary !== undefined) {
      updatedTask.summary = checkOptionalText(requestBody.summary, 'summary') ?? '';
    }
    if ('status' in requestBody && requestBody.status !== undefined) {
      updatedTask.status = checkEnumValue(requestBody.status, types.WORKBENCH_TASK_STATUSES, 'status');
    }
    if ('priority' in requestBody && requestBody.priority !== undefined) {
      updatedTask.priority = checkEnumValue(requestBody.priority, types.WORKBENCH_TASK_PRIORITIES, 'priority');
    }
    if ('lockTags' in requestBody && requestBody.lockTags !== undefined) {
      updatedTask.lockTags = normalizeTextArray(requestBody.lockTags, 'lockTags', MAX_ARRAY_ITEMS, 80);
    }
    if ('owner' in requestBody && requestBody.owner !== undefined) {
      updatedTask.owner = checkOptionalText(requestBody.owner, 'owner', 120) ?? '';
    }
    if ('doneCriteria' in requestBody && requestBody.doneCriteria !== undefined) {
      updatedTask.doneCriteria = checkOptionalText(requestBody.doneCriteria, 'doneCriteria') ?? '';
    }

    const nextHumanOnlyInput = checkOptionalBoolean(requestBody.humanOnly, 'humanOnly');
    let explicitExecutor: types.ControlTaskExecutor | undefined;
    if ('executor' in requestBody && requestBody.executor !== undefined) {
      explicitExecutor = checkEnumValue(requestBody.executor, types.WORKBENCH_TASK_EXECUTORS, 'executor');
    }
    let explicitPatrol: types.ControlTaskPatrolMode | undefined;
    if ('patrol' in requestBody && requestBody.patrol !== undefined) {
      explicitPatrol = checkEnumValue(requestBody.patrol, types.WORKBENCH_TASK_PATROL_MODES, 'patrol');
    }

    const nextHumanOnly = nextHumanOnlyInput ?? currentTask.humanOnly;
    const consistent = resolveConsistentExecutorAndPatrol({
      humanOnly: nextHumanOnly,
      explicitExecutor,
      explicitPatrol,
      fallbackExecutor: currentTask.executor,
      fallbackPatrol: currentTask.patrol,
    });
    updatedTask.humanOnly = nextHumanOnly;
    updatedTask.executor = consistent.executor;
    updatedTask.patrol = consistent.patrol;

    //G 防止 AI 将非 humanOnly 任务改为 humanOnly 并顺手直接置为 running 或 done。
    const isTerminalOrRunning = updatedTask.status === 'running' || updatedTask.status === 'done';
    if (actor !== 'human' && updatedTask.humanOnly && isTerminalOrRunning) {
      throw new security.WorkbenchHttpError(403, 'HUMAN_ONLY_GUARD', 'AI 禁止将任务设为仅人工并直接执行或代点完成');
    }

    applyExtendedTaskFields(requestBody, taskId, updatedTask);

    if (updatedTask.status === 'running' && !isTrashedTask(updatedTask)) {
      this.assertNoLockConflict(updatedTask.lockTags, taskId);
    }

    const nowMs = Date.now();
    if (updatedTask.status === 'done' && currentTask.status !== 'done') {
      updatedTask.completedAt = nowMs;
    }
    if (updatedTask.status !== 'done' && currentTask.status === 'done') {
      updatedTask.completedAt = null;
    }

    const actorBy = checkOptionalText(requestBody.by, 'by', 120) || updatedTask.owner || 'boss';
    const reasonText = checkOptionalText(requestBody.reason, 'reason') ?? '';
    let customEventKind: types.ControlTaskEventKind | undefined;
    if (requestBody.eventKind !== undefined) {
      customEventKind = checkEnumValue(requestBody.eventKind, types.WORKBENCH_TASK_EVENT_KINDS, 'eventKind');
    }

    const enteredRunning =
      updatedTask.status === 'running'
      && !isTrashedTask(updatedTask)
      && (currentTask.status !== 'running' || updatedTask.owner !== currentTask.owner);
    if (requestBody.heartbeat === true || enteredRunning) {
      updatedTask.lastHeartbeatAt = nowMs;
    }

    const changeItems = collectPatchChanges(currentTask, updatedTask);
    if (changeItems.length > 0 || reasonText !== '' || requestBody.heartbeat === true) {
      const eventKind = resolvePatchEventKind(
        customEventKind,
        currentTask.status,
        updatedTask.status,
        requestBody.heartbeat === true,
        changeItems.length,
      );
      const summaryLine = changeItems.join('；');
      let eventText = '上报心跳';
      if (reasonText !== '' && summaryLine !== '') {
        eventText = `${summaryLine}（${reasonText}）`;
      }
      if (reasonText !== '' && summaryLine === '') {
        eventText = reasonText;
      }
      if (reasonText === '' && summaryLine !== '') {
        eventText = summaryLine;
      }
      updatedTask.events.push({ at: nowMs, by: actorBy, kind: eventKind, text: eventText });
      if (updatedTask.events.length > MAX_EVENTS_PER_TASK) {
        updatedTask.events.splice(0, updatedTask.events.length - MAX_EVENTS_PER_TASK);
      }
    }
    updatedTask.updatedAt = nowMs;

    const nextTasks = this.taskRecords.slice();
    nextTasks[taskIndex] = updatedTask;
    this.saveToDisk(this.revision + 1, nextTasks);
    const metaInfo = this.computeBoardMeta();
    return {
      revision: this.revision,
      task: cloneTask(updatedTask),
      activeLocks: metaInfo.activeLocks,
      dispatchableIds: metaInfo.dispatchableIds,
    };
  }

  /**
   * 为指定任务追加时间线事件（note / heartbeat / status / scope_change 等）并刷新心跳时间戳。
   * @param taskId 目标任务 ID。
   * @param rawBody 事件输入 JSON 对象。
   * @param actor 调用主体身份（human 或 bot）。
   * @returns 追加事件后的任务卡与事件副本。
   */
  appendEvent(
    taskId: string,
    rawBody: unknown,
    actor: security.WorkbenchTaskActor = 'human',
  ): TaskMutationResult & { readonly event: types.ControlTaskEvent } {
    const taskIndex = this.taskRecords.findIndex((taskEntry) => taskEntry.id === taskId);
    if (taskIndex < 0) {
      throw new security.WorkbenchHttpError(404, 'NOT_FOUND', `任务不存在：${taskId}`);
    }

    const requestBody = checkRecordObject(rawBody ?? {}, '请求体');
    const currentTask = this.taskRecords[taskIndex];
    if (actor !== 'human' && currentTask.humanOnly) {
      throw new security.WorkbenchHttpError(
        403,
        'HUMAN_ONLY_GUARD',
        'humanOnly 仅人工确认任务严禁 AI/bot 执行器追加事件或更改状态',
      );
    }

    let eventKind: types.ControlTaskEventKind = 'note';
    if (requestBody.kind !== undefined) {
      eventKind = checkEnumValue(requestBody.kind, types.WORKBENCH_TASK_EVENT_KINDS, 'kind');
    }

    let nextStatus = currentTask.status;
    if (requestBody.status !== undefined) {
      nextStatus = checkEnumValue(requestBody.status, types.WORKBENCH_TASK_STATUSES, 'status');
      if (nextStatus === 'running' && !isTrashedTask(currentTask)) {
        this.assertNoLockConflict(currentTask.lockTags, taskId);
      }
    }
    if (requestBody.status === undefined && eventKind === 'cancelled') {
      nextStatus = 'cancelled';
    }

    const actorBy = checkOptionalText(requestBody.by, 'by', 120) || currentTask.owner || 'boss';
    let eventText = checkOptionalText(requestBody.text, 'text') ?? '';
    if (eventText === '' && eventKind !== 'heartbeat') {
      throw new security.WorkbenchHttpError(400, 'BAD_INPUT', '非心跳事件的 text 不能为空白');
    }
    if (eventText === '' && eventKind === 'heartbeat') {
      eventText = '进度心跳正常';
    }

    const nowMs = Date.now();
    const newEvent: types.ControlTaskEvent = { at: nowMs, by: actorBy, kind: eventKind, text: eventText };
    const updatedTask = cloneTask(currentTask);
    updatedTask.status = nextStatus;
    updatedTask.events.push(newEvent);
    if (updatedTask.events.length > MAX_EVENTS_PER_TASK) {
      updatedTask.events.splice(0, updatedTask.events.length - MAX_EVENTS_PER_TASK);
    }
    if (eventKind !== 'redteam') {
      updatedTask.lastHeartbeatAt = nowMs;
    }
    updatedTask.updatedAt = nowMs;

    const nextTasks = this.taskRecords.slice();
    nextTasks[taskIndex] = updatedTask;
    this.saveToDisk(this.revision + 1, nextTasks);
    const metaInfo = this.computeBoardMeta();
    return {
      revision: this.revision,
      task: cloneTask(updatedTask),
      event: newEvent,
      activeLocks: metaInfo.activeLocks,
      dispatchableIds: metaInfo.dispatchableIds,
    };
  }

  /**
   * 切换指定任务某天（缺省为本地今天 YYYY-MM-DD）的习惯打卡状态并按日期升序落盘。
   * @param taskId 目标任务 ID。
   * @param rawBody 可选 `{ date: 'YYYY-MM-DD' }` 请求体。
   * @param actor 调用主体身份（human 或 bot）。
   * @returns 落盘后的任务卡副本。
   */
  toggleCheckIn(
    taskId: string,
    rawBody: unknown = {},
    actor: security.WorkbenchTaskActor = 'human',
  ): ToggleCheckInResult {
    const taskIndex = this.taskRecords.findIndex((taskEntry) => taskEntry.id === taskId);
    if (taskIndex < 0) {
      throw new security.WorkbenchHttpError(404, 'NOT_FOUND', `任务不存在：${taskId}`);
    }

    const requestBody = checkRecordObject(rawBody ?? {}, '请求体');
    const currentTask = this.taskRecords[taskIndex];
    if (actor !== 'human' && currentTask.humanOnly) {
      throw new security.WorkbenchHttpError(
        403,
        'HUMAN_ONLY_GUARD',
        'humanOnly 仅人工确认任务严禁 AI/bot 执行器代点习惯打卡',
      );
    }

    let targetDate = formatLocalDateStr(Date.now());
    if (requestBody.date !== undefined) {
      const checkedDate = checkDueDateValue(requestBody.date);
      if (checkedDate === undefined || checkedDate === null) {
        throw new security.WorkbenchHttpError(400, 'BAD_INPUT', 'date 必须为合法的 YYYY-MM-DD 字符串');
      }
      targetDate = checkedDate;
    }

    const dateSet = new Set<string>(currentTask.checkIns ?? []);
    const alreadyChecked = dateSet.has(targetDate);
    if (alreadyChecked) {
      dateSet.delete(targetDate);
    }
    if (!alreadyChecked) {
      dateSet.add(targetDate);
    }
    const nextCheckIns = [...dateSet].sort();

    const updatedTask = cloneTask(currentTask);
    updatedTask.checkIns = nextCheckIns;
    updatedTask.updatedAt = Date.now();

    const nextTasks = this.taskRecords.slice();
    nextTasks[taskIndex] = updatedTask;
    this.saveToDisk(this.revision + 1, nextTasks);
    return {
      revision: this.revision,
      task: cloneTask(updatedTask),
    };
  }

  /**
   * 永久删除指定任务卡。
   * @param taskId 目标任务 ID。
   * @param actor 调用主体身份（human 或 bot）。
   * @returns 删除后的修订号与最新锁快照。
   */
  deleteTask(taskId: string, actor: security.WorkbenchTaskActor = 'human'): DeleteTaskResult {
    const existingTask = this.taskRecords.find((taskEntry) => taskEntry.id === taskId);
    if (existingTask === undefined) {
      throw new security.WorkbenchHttpError(404, 'NOT_FOUND', `任务不存在：${taskId}`);
    }
    if (actor !== 'human' && existingTask.humanOnly) {
      throw new security.WorkbenchHttpError(
        403,
        'HUMAN_ONLY_GUARD',
        'humanOnly 仅人工确认任务严禁 AI/bot 执行器删除',
      );
    }

    const nextTasks = this.taskRecords.filter((taskEntry) => taskEntry.id !== taskId);
    this.saveToDisk(this.revision + 1, nextTasks);
    const metaInfo = this.computeBoardMeta();
    return {
      revision: this.revision,
      deleted: taskId,
      activeLocks: metaInfo.activeLocks,
      dispatchableIds: metaInfo.dispatchableIds,
    };
  }

  /**
   * 新建自定义清单分组（同名清单幂等返回已存在项）。
   * @param rawBody `{ name, icon?, color? }` 请求体。
   * @returns 落盘后的新清单与完整清单列表。
   */
  createList(rawBody: unknown): CreateListResult {
    const requestBody = checkRecordObject(rawBody, '请求体');
    const listName = checkRequiredText(requestBody.name, 'name', 80);
    const existingList = this.taskLists.find((listItem) => listItem.name === listName);
    if (existingList !== undefined) {
      return {
        revision: this.revision,
        list: { ...existingList },
        lists: this.getResolvedLists(),
      };
    }

    const listIcon = checkOptionalText(requestBody.icon, 'icon', 32) || '📋';
    const listColor = checkOptionalText(requestBody.color, 'color', 32);
    let maxOrder = 0;
    for (const listItem of this.taskLists) {
      if (listItem.sortOrder !== undefined && listItem.sortOrder > maxOrder) {
        maxOrder = listItem.sortOrder;
      }
    }

    const newListDef: types.TaskListDef = {
      id: generateEntityId('list'),
      name: listName,
      icon: listIcon,
      sortOrder: maxOrder + 1,
    };
    let nextListWithColor: types.TaskListDef = newListDef;
    if (listColor !== undefined && listColor !== '') {
      nextListWithColor = { ...newListDef, color: listColor };
    }

    const nextLists = sortTaskLists([...this.taskLists, nextListWithColor]);
    this.saveToDisk(this.revision + 1, this.taskRecords, nextLists);
    return {
      revision: this.revision,
      list: { ...nextListWithColor },
      lists: this.getResolvedLists(),
    };
  }

  /**
   * 导入一份现役 control-plane-tasks.json 快照副本（绝不修改源文件，支持 merge 或 replace）。
   * @param rawSnapshot 解析后的 JSON 快照对象。
   * @param importMode 合并策略：merge 按 id 合并更新，replace 全量替换。
   * @returns 导入统计结果。
   */
  importSnapshot(rawSnapshot: unknown, importMode: 'merge' | 'replace' = 'merge'): ImportSnapshotResult {
    const snapshotObj = checkRecordObject(rawSnapshot, 'snapshot');
    if (!Array.isArray(snapshotObj.tasks)) {
      throw new security.WorkbenchHttpError(400, 'BAD_INPUT', '导入快照必须包含 tasks 数组');
    }

    const importedTasks: types.ControlTask[] = [];
    for (const rawTask of snapshotObj.tasks) {
      const normalized = normalizeTaskRecord(rawTask);
      if (normalized !== undefined) {
        importedTasks.push(normalized);
      }
    }

    let nextTasks: types.ControlTask[] = [];
    if (importMode === 'replace') {
      nextTasks = importedTasks;
    }
    if (importMode !== 'replace') {
      const taskById = new Map<string, types.ControlTask>();
      for (const currentItem of this.taskRecords) {
        taskById.set(currentItem.id, cloneTask(currentItem));
      }
      for (const incomingItem of importedTasks) {
        taskById.set(incomingItem.id, incomingItem);
      }
      nextTasks = Array.from(taskById.values());
    }

    let nextLists = this.taskLists;
    if (Array.isArray(snapshotObj.lists)) {
      const validLists = snapshotObj.lists.filter(isValidListRecord);
      if (validLists.length > 0) {
        const listByName = new Map<string, types.TaskListDef>();
        for (const curList of this.taskLists) {
          listByName.set(curList.name, { ...curList });
        }
        for (const incList of validLists) {
          listByName.set(incList.name, { ...incList });
        }
        nextLists = sortTaskLists(Array.from(listByName.values()));
      }
    }

    this.saveToDisk(this.revision + 1, nextTasks, nextLists);
    return {
      revision: this.revision,
      importedCount: importedTasks.length,
      totalCount: nextTasks.length,
    };
  }

  /**
   * 从本地指定 JSON 文件以只读方式导入一份控制面任务快照副本（绝不修改源文件内容）。
   * @param sourceFilePath 源 control-plane-tasks.json 文件路径。
   * @param importMode 合并策略（默认 merge）。
   * @returns 导入统计结果。
   */
  importFromReadOnlyFile(sourceFilePath: string, importMode: 'merge' | 'replace' = 'merge'): ImportSnapshotResult {
    const resolvedPath = path.resolve(sourceFilePath);
    if (!fs.existsSync(resolvedPath)) {
      throw new security.WorkbenchHttpError(404, 'NOT_FOUND', `找不到待导入的 JSON 文件：${resolvedPath}`);
    }

    const fileContent = fs.readFileSync(resolvedPath, 'utf8');
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fileContent);
    } catch {
      throw new security.WorkbenchHttpError(400, 'BAD_INPUT', '待导入文件不是合法 JSON');
    }

    return this.importSnapshot(parsedJson, importMode);
  }
}
