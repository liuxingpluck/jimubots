/**
 * 积木 AI 前端公共时间、耗时、会话短编号、文件尺寸与标签归一化纯函数模块：
 * 1. 集中收口全仓分散在 Logger、MessageBubble、MapNodeCard、MapInspectorParts、
 *    WorkspaceFilesDrawer、ChecklistApi 与 ChecklistHelpers 的格式化与标签清洗函数；
 * 2. 调用方：Logger.ts、ChecklistApi.ts、MessageBubble.tsx、MapNodeCard.tsx、
 *           MapInspectorParts.tsx、WorkspaceFilesDrawer.tsx、WorkspaceSessionChatPane.tsx、
 *           ChecklistStore.ts、ChecklistHelpers.ts、ChecklistBoard.tsx、ChecklistDetailPane.tsx、
 *           ChecklistBlockList.tsx。
 */

/** 一分钟对应的毫秒数。 */
const ONE_MINUTE_MS = 60_000;

/** 一小时对应的毫秒数。 */
const ONE_HOUR_MS = 3_600_000;

/** 一天对应的毫秒数。 */
const ONE_DAY_MS = 86_400_000;

/** 两天对应的毫秒数（用于「昨天」相对时间判定）。 */
const TWO_DAYS_MS = 172_800_000;

/** 判定单轮短时长可展示紧凑耗时、超过则改用最后活跃时钟的阈值（10 分钟）。 */
const SHORT_RUN_DURATION_LIMIT_MS = 10 * ONE_MINUTE_MS;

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
 * 调用方：MessageBubble.tsx、WorkspaceSessionChatPane.tsx。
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
 * 调用方：web/core/Logger.ts。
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
 * 格式化毫秒耗时为直观中文时长（如 1.2 秒）或紧凑英文时长（如 1.2s）。
 * 调用方：MapNodeCard.tsx、MapInspectorParts.tsx、MapInspector.tsx、WorkspaceSessionChatPane.tsx。
 * @param input 毫秒数值与可选输出风格（zh 中文详版 / compact 紧凑版）。
 * @returns 格式化后的耗时文本。
 */
export function formatDurationLabel(input: {
  /** 耗时毫秒数值。 */
  readonly ms: number;
  /** 输出文案风格（默认 zh 中文详版）。 */
  readonly style?: 'zh' | 'compact';
}): string {
  /** 非负合法耗时毫秒值。 */
  const safeMs = Math.max(0, input.ms);
  /** 是否采用紧凑英文缩写风格。 */
  const isCompact = input.style === 'compact';

  if (safeMs < 1000) {
    const rounded = String(Math.round(safeMs));
    if (isCompact) return `${rounded}ms`;

    return `${rounded} 毫秒`;
  }

  const sec = safeMs / 1000;
  if (sec < 60) {
    const secText = sec.toFixed(1);
    if (isCompact) return `${secText}s`;

    return `${secText} 秒`;
  }

  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  if (isCompact) return `${String(mins)}m${String(remSec)}s`;

  return `${String(mins)} 分 ${String(remSec)} 秒`;
}

/**
 * 将毫秒时间戳格式化为友好中文相对时间（刚刚 / N 分钟前 / N 小时前 / 昨天 / 日期）。
 * 调用方：ChecklistBoard.tsx、ChecklistDetailPane.tsx、ChecklistBlockList.tsx。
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
 * 将 20 位时间有序会话编号格式化为卡片短标签（HH:mm:ss #末4位）。
 * 调用方：MapNodeCard.tsx。
 * @param input 原始 20 位会话编号对象。
 * @returns 紧凑可读短编号标签。
 */
export function formatShortSessionId(input: {
  /** 完整 20 位会话编号字符串。 */
  readonly sessionId: string;
}): string {
  const sid = input.sessionId;
  if (sid.length < 18) return sid;

  return `${sid.slice(8, 10)}:${sid.slice(10, 12)}:${sid.slice(12, 14)} #${sid.slice(-4)}`;
}

/**
 * 将文件字节大小格式化为易读尺寸标签（B / KB / MB）。
 * 调用方：WorkspaceFilesDrawer.tsx。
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
 * 调用方：ChecklistApi.ts、ChecklistStore.ts、ChecklistHelpers.ts、ChecklistSidebar.tsx。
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
 * 调用方：ChecklistApi.ts、ChecklistHelpers.ts、ChecklistDetailPane.tsx、ChecklistCreateModal.tsx。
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
 * 格式化完整本地日期时间字符串（YYYY-MM-DD HH:mm:ss），供悬停提示精准显示。
 * 调用方：本模块 formatSessionTimeTooltip。
 * @param input 毫秒时间戳对象。
 * @returns 完整日期时间文本（无效时返回空串）。
 */
export function formatDateTimeLabel(input: {
  /** 待格式化的毫秒时间戳。 */
  readonly timestampMs: number;
}): string {
  if (!Number.isFinite(input.timestampMs) || input.timestampMs <= 0) return '';

  const d = new Date(input.timestampMs);
  const yyyy = String(d.getFullYear());
  const mm = padTwoDigits(d.getMonth() + 1);
  const dd = padTwoDigits(d.getDate());
  const hh = padTwoDigits(d.getHours());
  const mi = padTwoDigits(d.getMinutes());
  const ss = padTwoDigits(d.getSeconds());
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * 生成会话头部的「最后活跃 HH:mm:ss」自然展示文本，避免跨天续聊误算为数百分钟耗时。
 * 调用方：web/shared/session-map/MapInspectorParts.tsx。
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
 * 生成会话节点创建时间与最后活跃时间的完整悬停提示文案。
 * 调用方：web/shared/session-map/MapInspectorParts.tsx。
 * @param input 会话最近更新时间戳与创建时间戳。
 * @returns 悬停提示字符串。
 */
export function formatSessionTimeTooltip(input: {
  /** 会话最近更新毫秒时间戳。 */
  readonly updatedAt: number;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
}): string {
  const createdText = formatDateTimeLabel({ timestampMs: input.createdAt });
  const updatedText = formatDateTimeLabel({ timestampMs: input.updatedAt });
  if (createdText.length > 0 && updatedText.length > 0) {
    return `创建：${createdText} · 最后活跃：${updatedText}`;
  }
  if (updatedText.length > 0) return `最后活跃：${updatedText}`;
  if (createdText.length > 0) return `创建：${createdText}`;

  return '';
}

/**
 * 为会话地图卡片底栏生成自然的时间文本：短运行展示紧凑耗时，长跨度或已结束展示最后活跃时刻。
 * 调用方：web/shared/session-map/MapNodeCard.tsx。
 * @param input 会话更新/创建时间戳、原始耗时与运行状态。
 * @returns 紧凑卡片时间标签。
 */
export function formatSessionCardTimeLabel(input: {
  /** 会话最近更新毫秒时间戳。 */
  readonly updatedAt: number;
  /** 会话创建毫秒时间戳。 */
  readonly createdAt: number;
  /** 服务端节点耗时毫秒数。 */
  readonly elapsedMs: number;
  /** 当前运行状态标识。 */
  readonly state: string;
}): string {
  if (input.state === 'running' && input.elapsedMs >= 0 && input.elapsedMs < SHORT_RUN_DURATION_LIMIT_MS) {
    return formatDurationLabel({ ms: input.elapsedMs, style: 'compact' });
  }
  const activeClock = formatClockTime({ timestampMs: input.updatedAt });
  if (activeClock.length > 0) return activeClock;

  const createdClock = formatClockTime({ timestampMs: input.createdAt });
  if (createdClock.length > 0) return createdClock;

  return formatDurationLabel({ ms: Math.min(input.elapsedMs, SHORT_RUN_DURATION_LIMIT_MS), style: 'compact' });
}

/**
 * 解析会话展示用简短标题：优先显式标题，缺失时剥离引用前缀并压缩空白后回退首句摘要。
 * 调用方：WorkspaceSessionTree.tsx、WorkspaceSessionChatPane.tsx、MapInspectorParts.tsx。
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
