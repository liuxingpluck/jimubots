/**
 * 桌面端后台新回复提醒控制器（`#413`）：
 * 1. 当新 AI / Relay 回复到达且窗口处于隐藏或失焦状态时，每 1.2 秒轮换闪烁 `document.title`（`【新回复】积木AI` ↔ 原标题）；
 * 2. 同时异步 best-effort 调用 `POST ./api/system/attention` 触发桌面壳子原生任务栏/Dock 温和闪烁提醒；
 * 3. 当窗口恢复聚焦（`focus`）或重新可见（`visibilitychange`）时立即停闪并恢复原标题。
 */

/** 闪烁提醒时展示的新回复提示标题。 */
export const ATTENTION_BLINK_TITLE = '【新回复】积木AI';

/** 标题闪烁轮换周期（毫秒）。 */
export const ATTENTION_BLINK_INTERVAL_MS = 1_200;

/** 抽象文档环境依赖（便于单测在无 DOM 环境下纯逻辑验证）。 */
export interface AttentionDocumentLike {
  title: string;                       /** 当前页面标题 */
  readonly hidden?: boolean;           /** 当前标签页是否隐藏 */
  hasFocus?: () => boolean;            /** 当前文档是否拥有输入焦点 */
  addEventListener?: (type: string, listener: () => void) => void;       /** 注册事件监听 */
  removeEventListener?: (type: string, listener: () => void) => void;    /** 移除事件监听 */
}

/** 抽象窗口环境依赖（用于监听 focus 事件与定时器调度）。 */
export interface AttentionWindowLike {
  addEventListener?: (type: string, listener: () => void) => void;       /** 注册窗口事件监听 */
  removeEventListener?: (type: string, listener: () => void) => void;    /** 移除窗口事件监听 */
  setInterval?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;    /** 启动周期定时器 */
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;                         /** 清理周期定时器 */
}

/** 构造桌面注意力提醒控制器的可选入参（单对象 `#783`）。 */
export interface DesktopAttentionOptions {
  readonly doc?: AttentionDocumentLike;            /** 可选文档对象覆盖（默认全局 document） */
  readonly win?: AttentionWindowLike;              /** 可选窗口对象覆盖（默认全局 window） */
  readonly fetchFn?: typeof fetch;                 /** 可选 fetch 实现覆盖 */
  readonly getAuthToken?: () => string;            /** 可选读取当前 Bearer 令牌回调 */
  readonly attentionUrl?: string;                  /** 可选后端闪烁接口路径（默认 `./api/system/attention`） */
  readonly blinkTitle?: string;                    /** 可选闪烁标题文本 */
  readonly intervalMs?: number;                    /** 可选闪烁周期毫秒数（默认 1200） */
}

/** 桌面注意力提醒控制器对外接口。 */
export interface DesktopAttentionController {
  readonly isBackgrounded: () => boolean;          /** 判断当前窗口是否处于隐藏或失焦态 */
  readonly isBlinking: () => boolean;              /** 判断当前是否正处于标题闪烁态 */
  readonly setBaseTitle: (title: string) => void;  /** 同步页面正常态基础标题 */
  readonly notifyReplyArrived: () => boolean;      /** 收到新回复时按需启动标题闪烁并请求任务栏闪烁 */
  readonly clearAttention: () => void;             /** 立即停止闪烁并恢复基础标题 */
  readonly dispose: () => void;                    /** 卸载事件监听与定时器 */
}

/**
 * 判断给定文档当前是否处于后台隐藏或未聚焦态。
 * @param doc 文档对象引用。
 * @returns 隐藏或失焦返回 true。
 */
export function isDocumentBackgrounded(doc: AttentionDocumentLike | undefined): boolean {
  if (doc === undefined) return false;
  if (doc.hidden === true) return true;
  if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return true;

  return false;
}

/**
 * 创建桌面端未读标题闪烁与任务栏提醒控制器实例。
 * @param options 可选运行环境与鉴权令牌回调配置。
 * @returns 可复用的注意力提醒控制器。
 */
export function createDesktopAttentionController(
  options: DesktopAttentionOptions = {},
): DesktopAttentionController {
  let doc = options.doc;
  if (doc === undefined && typeof document !== 'undefined') {
    doc = document;
  }
  let win = options.win;
  if (win === undefined && typeof window !== 'undefined') {
    win = window;
  }
  let fetchImpl = options.fetchFn;
  if (fetchImpl === undefined && typeof fetch !== 'undefined') {
    fetchImpl = fetch;
  }
  const attentionUrl = options.attentionUrl ?? './api/system/attention';
  const blinkTitle = options.blinkTitle ?? ATTENTION_BLINK_TITLE;
  const intervalMs = options.intervalMs ?? ATTENTION_BLINK_INTERVAL_MS;

  let baseTitle = doc?.title ?? '积木AI';
  let blinkTimer: ReturnType<typeof setInterval> | undefined;
  let showingAlertTitle = false;

  /** 停止标题轮换定时器并恢复原始标题。 */
  const clearAttention = (): void => {
    if (blinkTimer !== undefined) {
      if (win?.clearInterval !== undefined) {
        win.clearInterval(blinkTimer);
      }
      if (win?.clearInterval === undefined) {
        clearInterval(blinkTimer);
      }
      blinkTimer = undefined;
    }
    showingAlertTitle = false;
    if (doc !== undefined && doc.title !== baseTitle) {
      doc.title = baseTitle;
    }
  };

  /** 当窗口重获焦点或切回前台可见时自动停闪。 */
  const handleWindowActive = (): void => {
    if (!isDocumentBackgrounded(doc)) {
      clearAttention();
    }
  };

  win?.addEventListener?.('focus', handleWindowActive);
  doc?.addEventListener?.('visibilitychange', handleWindowActive);

  /** 异步 best-effort 通知后端触发本机桌面壳子任务栏温和闪烁。 */
  const triggerBackendAttention = (): void => {
    if (fetchImpl === undefined) return;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    const token = options.getAuthToken?.().trim() ?? '';
    if (token.length > 0) {
      headers.authorization = `Bearer ${token}`;
    }
    void Promise.resolve()
      .then(() =>
        fetchImpl(attentionUrl, {
          method: 'POST',
          headers,
          body: '{}',
          credentials: 'same-origin',
        }),
      )
      .catch(() => undefined);
  };

  return {
    isBackgrounded: (): boolean => isDocumentBackgrounded(doc),
    isBlinking: (): boolean => blinkTimer !== undefined,
    setBaseTitle: (nextTitle: string): void => {
      const cleaned = nextTitle.trim();
      if (cleaned.length === 0) return;

      baseTitle = cleaned;
      if (blinkTimer === undefined && doc !== undefined) {
        doc.title = cleaned;
      }
    },
    notifyReplyArrived: (): boolean => {
      if (!isDocumentBackgrounded(doc)) return false;

      if (doc !== undefined && blinkTimer === undefined) {
        showingAlertTitle = true;
        doc.title = blinkTitle;
        const tick = (): void => {
          if (!isDocumentBackgrounded(doc)) {
            clearAttention();
            return;
          }
          showingAlertTitle = !showingAlertTitle;
          if (showingAlertTitle) {
            doc.title = blinkTitle;
            return;
          }
          doc.title = baseTitle;
        };
        if (win?.setInterval !== undefined) {
          blinkTimer = win.setInterval(tick, intervalMs);
        }
        if (win?.setInterval === undefined) {
          blinkTimer = setInterval(tick, intervalMs);
        }
      }
      triggerBackendAttention();
      return true;
    },
    clearAttention,
    dispose: (): void => {
      clearAttention();
      win?.removeEventListener?.('focus', handleWindowActive);
      doc?.removeEventListener?.('visibilitychange', handleWindowActive);
    },
  };
}
