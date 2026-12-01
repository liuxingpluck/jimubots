/**
 * 积木AI工作台（清单版）前端纯函数工具集：
 * 包含相对 API 路径解析、子路径反代识别、状态元数据、四象限配置、等待时长格式化、
 * 习惯连续打卡计算、客户端极速筛选与输入解析。
 */
import type * as types from './Types.ts';

/** 主服务单口反代挂载的子路径前缀。 */
export const WORKBENCH_SUBPATH_PREFIX = '/workbench';

/** 基于当前页面目录的相对 API 根路径。 */
export const RELATIVE_WORKBENCH_API_BASE = './api/workbench';

/** 状态显示配置条目。 */
export interface StatusDisplayMeta {
  readonly key: types.ControlTaskStatus;    /** 状态键值 */
  readonly label: string;                   /** 中文全称 */
  readonly shortLabel: string;              /** 徽章短称 */
  readonly icon: string;                    /** 前缀图标 */
  readonly color: string;                   /** 主题强调色 */
}

/** 四象限显示配置条目。 */
export interface QuadrantDisplayMeta {
  readonly key: types.ControlTaskQuadrant;                /** 象限键值 */
  readonly code: string;                                  /** 短编号（Q1~Q4） */
  readonly label: string;                                 /** 中文说明 */
  readonly defaultPriority: types.ControlTaskPriority;    /** 对应推荐优先级 */
  readonly color: string;                                 /** 强调色 */
}

/** 习惯近 N 天打卡网格单日单元格。 */
export interface RecentDateCell {
  readonly dateStr: string;       /** 日期文本（YYYY-MM-DD） */
  readonly shortLabel: string;    /** 月日短标签（MM-DD） */
  readonly isToday: boolean;      /** 是否为本地今天 */
}

/** 左侧视图标题与图标展示元数据。 */
export interface ScopeTitleMeta {
  readonly icon: string;     /** 视图前缀图标 */
  readonly title: string;    /** 视图展示标题 */
}

/** 极速录入框解析出的标题与标签结果。 */
export interface QuickTitleParseResult {
  readonly title: string;      /** 清洗后的纯任务标题 */
  readonly tags: string[];     /** 提取并去重的标签列表 */
}

/** 任务状态完整元数据列表。 */
export const STATUS_META_LIST: readonly StatusDisplayMeta[] = [
  { key: 'pending_decision', label: '待拍板', shortLabel: '待拍板', icon: '⏳', color: '#f59e0b' },
  { key: 'running', label: '执行中', shortLabel: '执行中', icon: '⚡', color: '#3b82f6' },
  { key: 'ready', label: '可直接干', shortLabel: '可直接干', icon: '📋', color: '#10b981' },
  { key: 'blocked', label: '已阻塞/暂缓', shortLabel: '已阻塞', icon: '🧊', color: '#ef4444' },
  { key: 'done', label: '已完成', shortLabel: '已完成', icon: '✅', color: '#22c55e' },
  { key: 'cancelled', label: '已取消', shortLabel: '已取消', icon: '🚫', color: '#6b7280' },
];

/** 按状态键索引的元数据映射表。 */
export const STATUS_META_MAP: Readonly<Record<types.ControlTaskStatus, StatusDisplayMeta>> = {
  pending_decision: STATUS_META_LIST[0]!,    /** 待拍板展示配置 */
  running: STATUS_META_LIST[1]!,             /** 执行中展示配置 */
  ready: STATUS_META_LIST[2]!,               /** 可直接干展示配置 */
  blocked: STATUS_META_LIST[3]!,             /** 已阻塞展示配置 */
  done: STATUS_META_LIST[4]!,                /** 已完成展示配置 */
  cancelled: STATUS_META_LIST[5]!,           /** 已取消展示配置 */
};

/** 优先级色标映射。 */
export const PRIORITY_COLORS: Readonly<Record<types.ControlTaskPriority, string>> = {
  P0: '#ef4444',    /** P0 紧急最高（红色） */
  P1: '#f59e0b',    /** P1 重要推进（橙色） */
  P2: '#3b82f6',    /** P2 常规排期（蓝色） */
};

/** 四象限配置数组。 */
export const QUADRANT_META_LIST: readonly QuadrantDisplayMeta[] = [
  { key: 'q1', code: 'Q1', label: '重要紧急', defaultPriority: 'P0', color: '#ef4444' },
  { key: 'q2', code: 'Q2', label: '重要不紧急', defaultPriority: 'P1', color: '#f59e0b' },
  { key: 'q3', code: 'Q3', label: '紧急不重要', defaultPriority: 'P2', color: '#3b82f6' },
  { key: 'q4', code: 'Q4', label: '不紧急不重要', defaultPriority: 'P2', color: '#10b981' },
];

/** 四象限映射表。 */
export const QUADRANT_META_MAP: Readonly<Record<types.ControlTaskQuadrant, QuadrantDisplayMeta>> = {
  q1: QUADRANT_META_LIST[0]!,    /** Q1 重要紧急 */
  q2: QUADRANT_META_LIST[1]!,    /** Q2 重要不紧急 */
  q3: QUADRANT_META_LIST[2]!,    /** Q3 紧急不重要 */
  q4: QUADRANT_META_LIST[3]!,    /** Q4 不紧急不重要 */
};

/** 时间线事件类型中文标签映射。 */
export const EVENT_KIND_LABELS: Readonly<Record<types.ControlTaskEventKind, string>> = {
  created: '新建任务',             /** 创建事件 */
  principle_update: '原则更新',    /** 原则修订 */
  scope_change: '范围调整',        /** 字段/范围修改 */
  status: '状态变更',              /** 状态流转 */
  heartbeat: '进展心跳',           /** 执行心跳 */
  note: '备注批示',                /** 人工备注或老板批示 */
  redteam: '红军审查',             /** 红军安全或质量审查 */
  cancelled: '取消记录',           /** 取消归档 */
};

/** 顶部执行主体筛选胶囊定义。 */
export interface ExecutorFilterOption {
  readonly key: types.ExecutorFilterMode;    /** 筛选键值（all / human / bot） */
  readonly label: string;                    /** 胶囊展示文本 */
}

/** 顶部执行主体筛选胶囊列表。 */
export const EXECUTOR_FILTER_OPTIONS: readonly ExecutorFilterOption[] = [
  { key: 'all', label: '全部' },
  { key: 'human', label: '我的清单 (human)' },
  { key: 'bot', label: 'AI 任务 (bot)' },
];

/** 执行主体下拉选项列表。 */
export const EXECUTOR_SELECT_OPTIONS: ReadonlyArray<{
  readonly value: types.ControlTaskExecutor;    /** 执行主体键值 */
  readonly label: string;                       /** 中文展示文本 */
}> = [
  { value: 'human', label: '👤 人工 (human)' },
  { value: 'bot', label: '🤖 AI (bot)' },
];

/** 巡检模式下拉选项列表。 */
export const PATROL_SELECT_OPTIONS: ReadonlyArray<{
  readonly value: types.ControlTaskPatrolMode;    /** 巡检模式键值 */
  readonly label: string;                         /** 中文展示文本 */
}> = [
  { value: 'none', label: '不巡检 (none)' },
  { value: 'watch', label: '👁️ 观察 (watch)' },
  { value: 'auto', label: '🔄 自动巡检 (auto)' },
];

/**
 * 读取当前浏览器的页面路径（无浏览器 location 时回退为 `/`）。
 * @param pathname 可选显式传入的测试路径。
 * @returns 规范化去空白后的路径字符串。
 */
function getCurrentPagePathname(pathname?: string): string {
  if (pathname !== undefined) return pathname.trim();

  const globalWithLocation = globalThis as { readonly location?: { readonly pathname?: string } };
  const pagePath = globalWithLocation.location?.pathname;
  if (typeof pagePath === 'string') return pagePath.trim();

  return '/';
}

/**
 * 基于当前页面路径解析工作台接口相对前缀：
 * - 在 `/`、`/index.html`、`/workbench/`、`/workbench/index.html` 下返回 `./api/workbench`；
 * - 在无尾斜杠的子路径 `/workbench` 下自动补全前缀 `/workbench/api/workbench`，确保 0 404。
 * @param pathname 可选显式页面路径（缺省读取 `window.location.pathname`）。
 * @returns 用于 `fetch` 拼接的 API 根路径（不含末尾斜杠）。
 */
export function resolveWorkbenchApiBase(pathname?: string): string {
  const currentPath = getCurrentPagePathname(pathname);
  if (currentPath.length === 0 || currentPath === '/') return RELATIVE_WORKBENCH_API_BASE;

  if (currentPath.endsWith('/') || currentPath.endsWith('.html')) {
    return RELATIVE_WORKBENCH_API_BASE;
  }

  //G 当反代未重定向无尾斜杠路径（如 `/workbench`）时，显式保留前缀以免 `./` 回落到根路径。
  const normalizedPrefix = currentPath.replace(/\/+$/u, '');
  return `${normalizedPrefix}/api/workbench`;
}

/**
 * 判断当前是否通过主服务单口反代路径 `/workbench/`（或 `/v8/workbench/` 等子路径前缀）打开工作台。
 * @param pathname 可选显式页面路径（缺省读取 `window.location.pathname`）。
 * @returns 命中 `/workbench` 挂载前缀返回 true。
 */
export function isWorkbenchSubpathMounted(pathname?: string): boolean {
  const currentPath = getCurrentPagePathname(pathname);
  if (currentPath === WORKBENCH_SUBPATH_PREFIX) return true;
  if (currentPath.startsWith(`${WORKBENCH_SUBPATH_PREFIX}/`)) return true;
  if (currentPath.endsWith(WORKBENCH_SUBPATH_PREFIX)) return true;

  return currentPath.includes(`${WORKBENCH_SUBPATH_PREFIX}/`);
}

/**
 * 获取从工作台子路径返回 JimuBots v0.8 主聊天页的相对跳转地址。
 * @returns 相对上一级目录地址 `../`。
 */
export function getBackToChatHref(): string {
  return '../';
}

/**
 * 获取本地日期 YYYY-MM-DD 字符串。
 * @param baseDate 可选 Date 实例，缺省为当前时间。
 * @returns YYYY-MM-DD 格式日期字符串。
 */
export function getLocalDateStr(baseDate: Date = new Date()): string {
  const yearStr = String(baseDate.getFullYear());
  const monthStr = String(baseDate.getMonth() + 1).padStart(2, '0');
  const dayStr = String(baseDate.getDate()).padStart(2, '0');
  return `${yearStr}-${monthStr}-${dayStr}`;
}

/**
 * 在 YYYY-MM-DD 基础上加减若干天。
 * @param baseDateStr 基准日期。
 * @param deltaDays 增减天数。
 * @returns 目标日期字符串。
 */
export function addDaysToDateStr(baseDateStr: string, deltaDays: number): string {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(baseDateStr);
  if (matched === null) return baseDateStr;

  const yearNum = Number(matched[1]);
  const monthNum = Number(matched[2]);
  const dayNum = Number(matched[3]);
  const shifted = new Date(yearNum, monthNum - 1, dayNum + deltaDays);
  return getLocalDateStr(shifted);
}

/**
 * 生成最近 N 天（截至今天）的日期列表，用于习惯打卡条展示。
 * @param todayStr 今天日期 YYYY-MM-DD。
 * @param dayCount 天数。
 * @returns 从旧到新的日期信息数组。
 */
export function getRecentDateCells(todayStr: string, dayCount: number): readonly RecentDateCell[] {
  const cells: RecentDateCell[] = [];
  for (let offset = dayCount - 1; offset >= 0; offset -= 1) {
    const dateStr = addDaysToDateStr(todayStr, -offset);
    const shortLabel = dateStr.slice(5);
    cells.push({
      dateStr,             /** 完整日期 YYYY-MM-DD */
      shortLabel,          /** 月日短标签 MM-DD */
      isToday: offset === 0,    /** 是否为今天 */
    });
  }
  return cells;
}

/**
 * 计算习惯任务的连续打卡天数（截至今天或昨天）。
 * @param checkIns 打卡日期数组。
 * @param todayStr 今天日期 YYYY-MM-DD。
 * @returns 连续打卡天数。
 */
export function getHabitStreakDays(checkIns: readonly string[] | undefined, todayStr: string): number {
  if (checkIns === undefined || checkIns.length === 0) return 0;

  const dateSet = new Set(checkIns);
  let cursorDate = todayStr;
  if (!dateSet.has(cursorDate)) {
    cursorDate = addDaysToDateStr(todayStr, -1);
  }
  let streakCount = 0;
  while (dateSet.has(cursorDate)) {
    streakCount += 1;
    cursorDate = addDaysToDateStr(cursorDate, -1);
  }
  return streakCount;
}

/**
 * 判断任务是否属于习惯打卡型卡片。
 * @param taskRecord 任务对象。
 * @returns 适合显示习惯打卡按钮返回 true。
 */
export function isHabitCapableTask(taskRecord: types.ControlTask): boolean {
  if (taskRecord.kind === 'habit') return true;
  if (taskRecord.list === '日常习惯') return true;

  return (taskRecord.checkIns?.length ?? 0) > 0;
}

/**
 * 获取任务有效四象限（显式 quadrant 优先，否则由 P0/P1/P2 映射）。
 * @param taskRecord 任务对象。
 * @returns 四象限编码。
 */
export function getEffectiveQuadrant(taskRecord: types.ControlTask): types.ControlTaskQuadrant {
  if (taskRecord.quadrant === 'q1' || taskRecord.quadrant === 'q2') return taskRecord.quadrant;
  if (taskRecord.quadrant === 'q3' || taskRecord.quadrant === 'q4') return taskRecord.quadrant;
  if (taskRecord.priority === 'P0') return 'q1';
  if (taskRecord.priority === 'P1') return 'q2';

  return 'q3';
}

/**
 * 将等待毫秒数格式化为直观紧凑的中文时长徽标（如「已等 2.3h」「已等 18m」「已等 1.5d」）。
 * @param waitMs 等待毫秒数。
 * @returns 中文等待时长文本，小于 1 分钟显示「刚刚待拍板」。
 */
export function formatPendingWaitLabel(waitMs: number): string {
  if (waitMs < 60_000) return '刚刚待拍板';

  const minutes = waitMs / 60_000;
  if (minutes < 60) return `已等 ${String(Math.round(minutes))}m`;

  const hours = minutes / 60;
  if (hours < 24) return `已等 ${hours.toFixed(1)}h`;

  const days = hours / 24;
  return `已等 ${days.toFixed(1)}d`;
}

/**
 * 格式化事件或心跳毫秒时间戳。
 * @param timestampMs 毫秒时间戳。
 * @returns 简明中文日期时间字符串。
 */
export function formatEventTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString('zh-CN', {
    month: '2-digit',    /** 两位数月份 */
    day: '2-digit',      /** 两位数日期 */
    hour: '2-digit',     /** 两位数小时 */
    minute: '2-digit',   /** 两位数分钟 */
    hour12: false,       /** 强制 24 小时制 */
  });
}

/**
 * 解析逗号/空格分隔的标签输入文本为去重数组。
 * @param rawText 用户输入的标签或锁文本。
 * @returns 去重清洗后的标签数组。
 */
export function splitCommaTags(rawText: string): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const part of rawText.split(/[,，\s]+/u)) {
    const cleaned = part.trim().replace(/^#/u, '');
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      output.push(cleaned);
    }
  }
  return output;
}

/**
 * 从极速录入标题中抽取 `#标签`，返回纯标题与标签数组。
 * @param rawInput 输入框文本。
 * @returns 纯标题与抽取出的标签列表。
 */
export function parseQuickTitleAndTags(rawInput: string): QuickTitleParseResult {
  const extractedTags: string[] = [];
  const seenTags = new Set<string>();
  const withoutTags = rawInput.replace(/#([^\s#]+)/gu, (_full, rawTag: string) => {
    const cleanTag = rawTag.trim();
    if (cleanTag.length > 0 && !seenTags.has(cleanTag)) {
      seenTags.add(cleanTag);
      extractedTags.push(cleanTag);
    }
    return '';
  });

  return {
    title: withoutTags.replace(/\s+/gu, ' ').trim(),    /** 合并多余空白后的标题 */
    tags: extractedTags,                                 /** 去重后的 #标签数组 */
  };
}

/**
 * 判断任务是否命中当前左侧范围与顶部过滤条（含执行主体胶囊过滤）。
 * @param taskRecord 任务对象。
 * @param scope 左侧选中范围。
 * @param searchKeyword 顶部搜索关键词。
 * @param priorityFilter 顶部优先级过滤（all 或具体优先级）。
 * @param executorFilter 顶部执行主体过滤（all / human / bot）。
 * @returns 命中返回 true。
 */
export function matchesWorkbenchViewFilter(
  taskRecord: types.ControlTask,
  scope: types.WorkbenchScope,
  searchKeyword: string,
  priorityFilter: 'all' | types.ControlTaskPriority,
  executorFilter: types.ExecutorFilterMode = 'all',
): boolean {
  //G 默认视图过滤已软删除进垃圾桶的任务。
  if (taskRecord.trashedAt !== undefined && taskRecord.trashedAt !== null && taskRecord.trashedAt > 0) {
    return false;
  }
  const taskExecutor = taskRecord.executor ?? 'human';
  if (executorFilter !== 'all' && taskExecutor !== executorFilter) return false;
  if (priorityFilter !== 'all' && taskRecord.priority !== priorityFilter) return false;

  if (scope.kind === 'smart') {
    if (scope.key === 'all' && taskRecord.status === 'cancelled') return false;
    if (scope.key !== 'all' && taskRecord.status !== scope.key) return false;
  }
  if (scope.kind === 'quadrant') {
    if (taskRecord.status === 'done' || taskRecord.status === 'cancelled') return false;
    if (getEffectiveQuadrant(taskRecord) !== scope.quadrant) return false;
  }
  if (scope.kind === 'list') {
    const taskList = taskRecord.list ?? '工作任务';
    if (taskList !== scope.listName) return false;
  }

  const trimmedKw = searchKeyword.trim().toLowerCase();
  if (trimmedKw.length > 0) {
    const inId = taskRecord.id.toLowerCase().includes(trimmedKw);
    const inTitle = taskRecord.title.toLowerCase().includes(trimmedKw);
    const inSummary = taskRecord.summary.toLowerCase().includes(trimmedKw);
    const inOwner = taskRecord.owner.toLowerCase().includes(trimmedKw);
    const inTags = (taskRecord.tags ?? []).some((tagStr) => tagStr.toLowerCase().includes(trimmedKw));
    const inLocks = taskRecord.lockTags.some((lockStr) => lockStr.toLowerCase().includes(trimmedKw));
    if (!inId && !inTitle && !inSummary && !inOwner && !inTags && !inLocks) return false;
  }

  return true;
}

/**
 * 统计当前左侧视图与关键词下按执行主体划分的任务计数，用于顶部胶囊徽标展示。
 * @param tasks 全量任务列表。
 * @param scope 左侧选中范围。
 * @param searchKeyword 搜索关键词。
 * @param priorityFilter 优先级筛选。
 * @returns 全部、人工（human）与 AI（bot）任务数量。
 */
export function countTasksByExecutor(
  tasks: readonly types.ControlTask[],
  scope: types.WorkbenchScope,
  searchKeyword: string,
  priorityFilter: 'all' | types.ControlTaskPriority,
): { readonly all: number; readonly human: number; readonly bot: number } {
  let humanCount = 0;
  let botCount = 0;
  for (const taskEntry of tasks) {
    if (!matchesWorkbenchViewFilter(taskEntry, scope, searchKeyword, priorityFilter, 'all')) {
      continue;
    }
    if ((taskEntry.executor ?? 'human') === 'bot') {
      botCount += 1;
      continue;
    }
    humanCount += 1;
  }
  return {
    all: humanCount + botCount,    /** 总匹配数量 */
    human: humanCount,             /** 我的清单（human）数量 */
    bot: botCount,                 /** AI 任务（bot）数量 */
  };
}

/**
 * 计算当前左侧导航视图的标题与图标描述。
 * @param scope 当前选中的左侧导航范围。
 * @param taskLists 清单定义列表。
 * @returns 展示用图标与标题。
 */
export function getScopeTitleMeta(
  scope: types.WorkbenchScope,
  taskLists: readonly types.TaskListDef[],
): ScopeTitleMeta {
  if (scope.kind === 'smart') {
    if (scope.key === 'all') return { icon: '🗂️', title: '全部任务' };

    const statusMeta = STATUS_META_MAP[scope.key];
    return {
      icon: statusMeta.icon,      /** 状态对应前缀图标 */
      title: statusMeta.label,    /** 状态中文全称 */
    };
  }
  if (scope.kind === 'quadrant') {
    const quadMeta = QUADRANT_META_MAP[scope.quadrant];
    return {
      icon: '⚑',                                       /** 四象限旗帜图标 */
      title: `${quadMeta.code} · ${quadMeta.label}`,   /** 象限编号与中文名称 */
    };
  }

  const matchedList = taskLists.find((listDef) => listDef.name === scope.listName);
  return {
    icon: matchedList?.icon ?? '📋',    /** 清单图标或默认清单图标 */
    title: scope.listName,              /** 清单名称 */
  };
}
