/**
 * 积木 AI 桌面任务栏闪烁 + 浏览器页签标题闪烁 + 对话执行模式偏好工具（AttentionFlashUtils）：
 * 1. 新消息到达或 CLI 命令待审核时，节流调用 POST ./api/shell/attention 闪烁 Windows 任务栏图标；
 * 2. 若当前窗口失焦或在后台，同时交替闪烁 document.title，切回窗口后自动恢复原标题；
 * 3. 提供对话工具执行模式（approve 审核确认 / auto 自动放行）的本地持久化读写。
 * 调用方：ChatPollHelper.ts、ToolApprovalCards.tsx、ChatPane.tsx。
 */
import * as approvalApi from '../core/ApprovalApi.ts';
import * as storageUtils from './StorageUtils.ts';

/** localStorage 存储对话执行模式的键名。 */
const EXECUTION_MODE_STORAGE_KEY = 'jb:chat:execution-mode';

/** 任务栏闪烁节流最小间隔（3 秒，避免并发多条消息连续刷屏）。 */
const ATTENTION_THROTTLE_MS = 3_000;

/** 页签标题交替闪烁节奏（900 毫秒）。 */
const TITLE_BLINK_INTERVAL_MS = 900;

let lastFlashAt = 0;
let baseDocTitle = '';
let blinkTimerId: number | undefined;
let focusListenersBound = false;

/**
 * 停止浏览器页签标题闪烁并恢复原始页面标题。
 */
export function clearTitleAttentionFlash(): void {
  if (blinkTimerId !== undefined) {
    window.clearInterval(blinkTimerId);
    blinkTimerId = undefined;
  }
  if (typeof document !== 'undefined' && baseDocTitle.length > 0) {
    document.title = baseDocTitle;
  }
}

/**
 * 绑定一次性窗口聚焦与可见性恢复监听，用户回到界面时立即停止标题闪烁。
 */
function ensureFocusResetListeners(): void {
  if (focusListenersBound || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  focusListenersBound = true;
  window.addEventListener('focus', clearTitleAttentionFlash);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      clearTitleAttentionFlash();
    }
  });
}

/**
 * 在新消息到达或 CLI 命令待审核时触发任务栏闪烁与失焦页签标题闪烁提醒。
 * @param input 闪烁文案前缀（如「🔔 新消息」或「⚡ 待审核命令」）与是否强制闪烁任务栏。
 */
export function triggerNewMessageAttention(input: {
  readonly label: string;
  readonly forceFlash?: boolean;
}): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const now = Date.now();
  const isUnfocused = document.hidden || !document.hasFocus();
  if ((input.forceFlash === true || isUnfocused) && now - lastFlashAt >= ATTENTION_THROTTLE_MS) {
    lastFlashAt = now;
    void approvalApi.triggerShellAttention();
  }

  if (!isUnfocused) return;

  ensureFocusResetListeners();
  if (baseDocTitle.length === 0) {
    baseDocTitle = document.title;
  }
  clearTitleAttentionFlash();
  let showAlert = true;
  document.title = `【${input.label}】${baseDocTitle}`;
  blinkTimerId = window.setInterval(() => {
    showAlert = !showAlert;
    if (showAlert) {
      document.title = `【${input.label}】${baseDocTitle}`;
      return;
    }
    document.title = baseDocTitle;
  }, TITLE_BLINK_INTERVAL_MS);
}

/**
 * 读取本地缓存的对话 CLI 执行模式（默认安全审核确认模式 approve）。
 * @returns `'approve'` 或 `'auto'`。
 */
export function readExecutionMode(): approvalApi.ExecutionMode {
  const saved = storageUtils.readStorageString({ key: EXECUTION_MODE_STORAGE_KEY });
  if (saved === 'auto') return 'auto';

  return 'approve';
}

/**
 * 持久化对话 CLI 执行模式至浏览器 localStorage。
 * @param input 目标执行模式包装对象。
 */
export function writeExecutionMode(input: { readonly mode: approvalApi.ExecutionMode }): void {
  storageUtils.writeStorageString({ key: EXECUTION_MODE_STORAGE_KEY, value: input.mode });
}
