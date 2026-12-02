/**
 * 积木 AI 前端竖线日志引擎：
 * 1. 在浏览器 Console 以分组着色样式实时打印与后端同款的竖线时间轴日志；
 * 2. 经 1 秒防抖缓冲批量调用 POST /api/client-logs，将日志落盘至 logs/web-YYYYMMDD.log；
 * 3. 自动跳过日志通道自身与高频静默轮询，防止噪声刷屏并支持页面卸载保活刷盘。
 */
import type * as types from './Types.ts';

/** 前端日志防抖批量上报等待时长（毫秒）。 */
const FLUSH_DEBOUNCE_MS = 1_000;

/** 单批上报后端的最大条目数上限。 */
const MAX_BATCH_SIZE = 50;

/** 本地未上报队列硬上限（防止断网期间无限堆积）。 */
const MAX_PENDING_QUEUE = 200;

/** 浏览器控制台各类标签着色映射表。 */
const TAG_STYLE_MAP: Readonly<Record<types.ClientLogTag, string>> = {
  MOUNT: 'color:#2dd4bf;font-weight:700',
  ACTION: 'color:#4c8dff;font-weight:700',
  EMIT: 'color:#a78bfa;font-weight:700',
  HANDLE: 'color:#34d399;font-weight:600',
  STATE: 'color:#fbbf24;font-weight:700',
  HTTP: 'color:#93c5fd;font-weight:600',
  INFO: 'color:#b2bdd0;font-weight:600',
  WARN: 'color:#f59e0b;font-weight:700',
  ERROR: 'color:#f87171;font-weight:700',
};

/** 待上报的日志缓冲队列。 */
const pendingEntries: types.ClientLogEntry[] = [];

/** 定时器句柄（未调度时为 undefined）。 */
let flushTimerId: number | undefined;

/** 是否已绑定页面卸载保活刷盘监听。 */
let lifecycleBound = false;

/** 是否正在执行异步批量上报。 */
let flushing = false;

/** 获取可选远端 Bearer 令牌的读取器回调。 */
let authTokenReader: (() => string) | undefined;

/**
 * 格式化本地时分秒毫秒文本（HH:mm:ss.SSS）。
 * @param input 可选日期对象，默认当前时刻。
 * @returns 12 位本地时钟字符串。
 */
export function formatLocalClockMs(input?: { readonly date?: Date }): string {
  let target = new Date();
  if (input !== undefined && input.date !== undefined) {
    target = input.date;
  }
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  const ss = String(target.getSeconds()).padStart(2, '0');
  const ms = String(target.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * 注入认证令牌读取器，供日志上报携带 Bearer 请求头。
 * @param input 包含读取回调的配置对象。
 * @returns 无返回值。
 */
export function configureLoggerAuth(input: { readonly getToken: () => string }): void {
  authTokenReader = input.getToken;
}

/**
 * 清理字符串中的回车换行并截断超长文本，保持单行竖线可读性。
 * @param input 原始文本与最大字符上限。
 * @returns 清洗并截断后的安全文本。
 */
function clipSingleLine(input: { readonly text: string; readonly maxChars: number }): string {
  const normalized = input.text.replace(/[\r\n\t]+/gu, ' ').trim();
  if (normalized.length <= input.maxChars) return normalized;

  return `${normalized.slice(0, input.maxChars - 3)}...`;
}

/**
 * 构造浏览器 Console 实时打印的格式化竖线行。
 * @param entry 单条前端日志记录。
 * @returns 格式化后的单行文本。
 */
function formatConsoleLine(entry: types.ClientLogEntry): string {
  const tagText = `[${entry.tag}]`.padEnd(9, ' ');
  let targetHead = entry.from;
  if (entry.from.length > 0 && entry.target.length > 0) {
    targetHead = `${entry.from} -> ${entry.target}`;
  }
  if (entry.from.length === 0 && entry.target.length > 0) {
    targetHead = entry.target;
  }
  let detailPart = '';
  if (entry.detail.length > 0) {
    detailPart = ` | ${entry.detail}`;
  }
  let reasonText = `说明： ${entry.reason}`;
  if (entry.reason.startsWith('初始化：') || entry.reason.startsWith('说明：')) {
    reasonText = entry.reason;
  }
  return `│ ${entry.ts}  ${tagText} ${targetHead} | ${reasonText}${detailPart}`;
}

/**
 * 确保在浏览器关闭或切换后台时把剩余日志尽可能刷盘上报。
 * @returns 无返回值。
 */
function bindLifecycleFlushOnce(): void {
  if (lifecycleBound || typeof window === 'undefined' || typeof document === 'undefined') return;

  lifecycleBound = true;
  window.addEventListener('pagehide', () => {
    void flushClientLogs({ useKeepalive: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void flushClientLogs({ useKeepalive: true });
    }
  });
}

/**
 * 调度 1 秒防抖批量上报任务，避免每条交互都立即触发网络请求。
 * @returns 无返回值。
 */
function scheduleDebouncedFlush(): void {
  if (typeof window === 'undefined' || flushTimerId !== undefined) return;

  flushTimerId = window.setTimeout(() => {
    flushTimerId = undefined;
    void flushClientLogs({ useKeepalive: false });
  }, FLUSH_DEBOUNCE_MS);
}

/**
 * 将本地缓冲队列中的前端竖线日志批量发送至后端 POST /api/client-logs 落盘。
 * @param input 可选是否启用 keepalive 标志。
 * @returns 异步上报完成承诺。
 */
export async function flushClientLogs(input?: { readonly useKeepalive?: boolean }): Promise<void> {
  if (pendingEntries.length === 0 || typeof fetch !== 'function') return;
  if (flushing) return;

  if (flushTimerId !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(flushTimerId);
    flushTimerId = undefined;
  }

  const batch = pendingEntries.splice(0, MAX_BATCH_SIZE);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-jimubots-ui': '1',
  };
  if (authTokenReader !== undefined) {
    const token = authTokenReader();
    if (token.length > 0) {
      headers.authorization = `Bearer ${token}`;
    }
  }

  flushing = true;
  try {
    let keepaliveFlag = false;
    if (input !== undefined && input.useKeepalive === true) {
      keepaliveFlag = true;
    }
    const response = await fetch('./api/client-logs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries: batch }),
      keepalive: keepaliveFlag,
    });
    if (!response.ok) {
      // 上报失败时不无限回滚重试，避免 401 未登录或断网造成循环放大。
      return;
    }
  } catch {
    // 忽略瞬时网络异常，保障主界面交互丝滑不报错。
  } finally {
    flushing = false;
    if (pendingEntries.length > 0) {
      scheduleDebouncedFlush();
    }
  }
}

/**
 * 记录一条前端竖线日志：实时着色输出至浏览器 Console，并入队等待 1 秒防抖落盘。
 * @param input 日志标签、发起者、目标、原因与可选详情。
 * @returns 无返回值。
 */
export function logLine(input: {
  readonly tag: types.ClientLogTag;    /** 日志类别标签 */
  readonly from: string;               /** 发起模块或组件标识 */
  readonly target: string;             /** 目标对象、方法或接口 */
  readonly reason: string;             /** 业务原因中文说明 */
  readonly detail?: string;            /** 可选上下文详情摘要 */
}): void {
  let cleanDetail = '';
  if (input.detail !== undefined) {
    cleanDetail = input.detail;
  }
  const entry: types.ClientLogEntry = {
    ts: formatLocalClockMs(),
    tag: input.tag,
    from: clipSingleLine({ text: input.from, maxChars: 60 }),
    target: clipSingleLine({ text: input.target, maxChars: 80 }),
    reason: clipSingleLine({ text: input.reason, maxChars: 140 }),
    detail: clipSingleLine({ text: cleanDetail, maxChars: 220 }),
  };

  if (typeof console !== 'undefined') {
    const badgeStyle = TAG_STYLE_MAP[entry.tag];
    const formattedLine = formatConsoleLine(entry);
    console.log(`%c[WebBus]%c ${formattedLine}`, badgeStyle, 'color:inherit');
  }

  if (pendingEntries.length >= MAX_PENDING_QUEUE) {
    pendingEntries.shift();
  }
  pendingEntries.push(entry);
  bindLifecycleFlushOnce();
  scheduleDebouncedFlush();
}
