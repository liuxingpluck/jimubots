/**
 * 积木 AI 独立手机端公共时间、会话短编号、文件尺寸、标题与标签归一化纯函数模块：
 * 1. 统一格式化时钟时间、相对时间、文件尺寸、会话活跃时刻与短标题；
 * 2. 调用方：Logger.ts、ChecklistApi.ts、ChecklistStore.ts、MobileBotsView.tsx、
 *           MobileWorkspaceTreeView.tsx、MobileWorkspaceSessionView.tsx、
 *           MobileChecklistView.tsx、MobileChecklistDetailPage.tsx。
 */

/** 一分钟对应的毫秒数。 */
const ONE_MINUTE_MS = 60_000;

/** 一小时对应的毫秒数。 */
const ONE_HOUR_MS = 3_600_000;

/** 一天对应的毫秒数。 */
const ONE_DAY_MS = 86_400_000;

/** 两天对应的毫秒数（用于「昨天」相对时间判定）。 */
const TWO_DAYS_MS = 172_800_000;

/** 剥离会话首句预览前置 `【回复的消息：...】` 引用头的正则。 */
const LEADING_REPLY_PREFIX_RE = /^【回复的消息：[^\n】]*】\s*/u;

/**
 * 将非负整数补齐为两位固定宽度字符串（内部辅助）。
 * @param value 待补零的数字。
 * @returns 两位宽数字字符串。
 */
function padTwoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 将毫秒时间戳格式化为本地时钟文本（HH:mm:ss）。
 * 调用方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx。
 * @param input 包含毫秒时间戳的参数对象。
 * @returns 时分秒格式字符串（无效时间戳返回空串）。
 */
export function formatClockTime(input: {
  /** 待格式化的毫秒时间戳。 */
  readonly timestampMs: number;
}): string {
  if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) return '';

  const dateObj = new Date(input.timestampMs);
  const hh = padTwoDigits(dateObj.getHours());
  const mm = padTwoDigits(dateObj.getMinutes());
  const ss = padTwoDigits(dateObj.getSeconds());
  return `${hh}:${mm}:${ss}`;
}

/**
 * 格式化本地时分秒毫秒时钟文本（HH:mm:ss.SSS）。
 * 调用方：web-mobile/core/Logger.ts。
 * @param input 可选日期对象，默认当前系统时刻。
 * @returns 12 位本地精确时钟字符串。
 */
export function formatLocalClockMs(input?: {
  /** 可选指定日期实例，缺省时取当前时刻。 */
  readonly date?: Date;
}): string {
  /** 目标日期实例。 */
  let target = new Date();
  if (input !== undefined && input.date !== undefined) {
    target = input.date;
  }
  const hh = padTwoDigits(target.getHours());
  const mm = padTwoDigits(target.getMinutes());
  const ss = padTwoDigits(target.getSeconds());
  const ms = String(target.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * 将毫秒时间戳格式化为友好中文相对时间（刚刚 / N 分钟前 / N 小时前 / 昨天 / 日期）。
 * 调用方：MobileBotSchedulerSection.tsx、MobileChecklistView.tsx、MobileChecklistDetailPage.tsx。
 * @param input 包含毫秒时间戳的参数对象。
 * @returns 面向界面展示的相对时间字符串。
 */
export function formatRelativeTimeLabel(input: {
  /** 毫秒时间戳。 */
  readonly timestamp: number;
}): string {
  const ts = input.timestamp;
  if (!Number.isFinite(ts) || ts <= 0) return '';

  const now = Date.now();
  const diff = now - ts;
  if (diff < ONE_MINUTE_MS) return '刚刚';
  if (diff < ONE_HOUR_MS) return `${String(Math.floor(diff / ONE_MINUTE_MS))} 分钟前`;
  if (diff < ONE_DAY_MS) return `${String(Math.floor(diff / ONE_HOUR_MS))} 小时前`;

  const dateObj = new Date(ts);
  const hh = padTwoDigits(dateObj.getHours());
  const mm = padTwoDigits(dateObj.getMinutes());
  if (diff < TWO_DAYS_MS) return `昨天 ${hh}:${mm}`;

  const month = padTwoDigits(dateObj.getMonth() + 1);
  const day = padTwoDigits(dateObj.getDate());
  const nowYear = new Date(now).getFullYear();
  if (dateObj.getFullYear() === nowYear) return `${month}-${day} ${hh}:${mm}`;

  return `${String(dateObj.getFullYear())}-${month}-${day}`;
}

/**
 * 将文件字节大小格式化为易读尺寸标签（B / KB / MB）。
 * 调用方：MobileWorkspaceFilesDrawer.tsx。
 * @param input 字节数值对象。
 * @returns 易读文件尺寸文本。
 */
export function formatFileSize(input: {
  /** 文件字节大小。 */
  readonly bytes: number;
}): string {
  if (input.bytes < 1024) return `${String(Math.max(0, input.bytes))} B`;

  const kb = input.bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;

  return `${(kb / 1024).toFixed(2)} MB`;
}

/**
 * 规整单个标签值（去除首尾空白及全部前导井号，非字符串返回空串）。
 * 调用方：ChecklistApi.ts、ChecklistStore.ts、ChecklistHelpers.ts。
 * @param input 包含未知或字符串原始标签值的对象。
 * @returns 清洗后的纯标签词（无效时返回空字符串）。
 */
export function normalizeTagText(input: {
  /** 原始标签文本或未知输入值。 */
  readonly raw: unknown;
}): string {
  if (typeof input.raw !== 'string') return '';

  return input.raw.trim().replace(/^#+/u, '').trim();
}

/**
 * 清洗并按原有顺序去重标签列表，过滤无效项与空白标签。
 * 调用方：ChecklistApi.ts、ChecklistHelpers.ts、MobileChecklistDetailPage.tsx。
 * @param input 包含原始标签数组的对象。
 * @returns 去重且有序的纯标签只读数组。
 */
export function normalizeTagList(input: {
  /** 待清洗的未知或字符串数组。 */
  readonly raw: unknown;
}): readonly string[] {
  if (!Array.isArray(input.raw)) return [];

  /** 已收录标签去重集合。 */
  const seen = new Set<string>();
  /** 规整后的标签输出数组。 */
  const result: string[] = [];

  for (const item of input.raw) {
    const cleanTag = normalizeTagText({ raw: item });
    if (cleanTag.length > 0 && !seen.has(cleanTag)) {
      seen.add(cleanTag);
      result.push(cleanTag);
    }
  }
  return result;
}

/**
 * 生成会话头部的「最后活跃 HH:mm:ss」自然展示文本（避免跨天续聊误算为数百分钟耗时）。
 * 调用方：MobileWorkspaceSessionView.tsx。
 * @param input 会话最近更新时间戳与创建时间戳。
 * @returns 面向头部元信息行的活跃时间文案。
 */
export function formatSessionActivityLabel(input: {
  /** 会话最近更新毫秒时间戳。 */
  readonly updatedAt: number;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
}): string {
  let targetTs = input.updatedAt;
  if (!Number.isFinite(targetTs) || targetTs <= 0) {
    targetTs = input.createdAt;
  }
  const clock = formatClockTime({ timestampMs: targetTs });
  if (clock.length > 0) return `最后活跃 ${clock}`;

  return '最近活跃';
}

/**
 * 解析会话展示用简短标题：优先显式标题，缺失时剥离引用前缀并压缩空白后回退首句摘要。
 * 调用方：MobileWorkspaceTreeView.tsx、MobileWorkspaceSessionView.tsx。
 * @param input 可选显式标题、可选首句提问预览与空态兜底文案。
 * @returns 干净紧凑的单行标题字符串。
 */
export function getSessionDisplayTitle(input: {
  /** 后端自动提炼或用户手动设置的简短标题。 */
  readonly title?: string;
  /** 首条用户提问摘要兜底。 */
  readonly promptPreview?: string;
  /** 均为空时的默认展示标题（默认「新对话」）。 */
  readonly fallback?: string;
}): string {
  if (typeof input.title === 'string' && input.title.trim().length > 0) {
    return input.title.replace(/\s+/gu, ' ').trim();
  }
  if (typeof input.promptPreview === 'string') {
    const stripped = input.promptPreview.trim().replace(LEADING_REPLY_PREFIX_RE, '');
    const collapsed = stripped.replace(/\s+/gu, ' ').trim();
    if (collapsed.length > 0) return collapsed;
  }
  if (typeof input.fallback === 'string' && input.fallback.trim().length > 0) {
    return input.fallback.trim();
  }
  return '新对话';
}

/**
 * 裁剪超长模型标识为适合手机窄屏徽章/按钮展示的紧凑短名。
 * 调用方：MobileBotsView.tsx、MobileWorkspaceSessionView.tsx。
 * @param input 完整模型标识（如 provider/model-name）。
 * @returns 紧凑显示名称。
 */
export function formatCompactModelName(input: {
  /** 完整模型标识字符串。 */
  readonly model: string;
}): string {
  const clean = input.model.trim();
  if (clean.length === 0) return '默认模型';

  const slashIdx = clean.indexOf('/');
  if (slashIdx >= 0 && slashIdx + 1 < clean.length) return clean.slice(slashIdx + 1);

  return clean;
}
