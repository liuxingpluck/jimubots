/**
 * JimuBots Tauri v2 原生桌面壳子前端窄桥接层：
 * 零新依赖，通过 withGlobalTauri 注入的 `window.__TAURI__` 与本机回环控制 API（:30185）
 * 提供最小窗口控制（最小化/最大化还原/关闭/边缘缩放）与原生多窗口唤起能力。
 */
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** Tauri 全局窗口实例最小结构约束。 */
interface TauriCurrentWindowApi {
  readonly label?: string;                                          /** 当前窗口标签 */
  readonly minimize?: () => Promise<void>;                          /** 最小化窗口 */
  readonly toggleMaximize?: () => Promise<void>;                    /** 切换最大化与还原 */
  readonly isMaximized?: () => Promise<boolean>;                    /** 查询是否已最大化 */
  readonly close?: () => Promise<void>;                             /** 关闭窗口（主窗口触发隐藏到托盘） */
  readonly startResizeDragging?: (dir: string) => Promise<void>;    /** 启动边缘拖拽缩放 */
  readonly onResized?: (cb: () => void) => Promise<() => void>;     /** 监听窗口尺寸变化 */
}

/** Tauri 全局对象最小结构约束。 */
interface TauriGlobalBridge {
  readonly core?: {
    readonly invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  readonly window?: {
    readonly getCurrentWindow?: () => TauriCurrentWindowApi;
  };
  readonly event?: {
    readonly listen?: (event: string, cb: () => void) => Promise<() => void>;
  };
}

/** 原生开窗分类提示枚举。 */
export type NativeWindowKindHint = 'same_origin' | 'program' | 'external';

/** 唤起原生窗口参数（#783 单对象入参）。 */
export interface OpenNativeWindowInput {
  readonly url: string;                          /** 目标 URL */
  readonly title?: string;                       /** 可选窗口标题 */
  readonly name?: string;                        /** 可选托管程序名（复用 prog-* 标签） */
  readonly kindHint?: NativeWindowKindHint;      /** 可选分类提示（最终由 Rust 端裁决） */
}

/** 唤起原生窗口结果。 */
export interface OpenNativeWindowResult {
  readonly ok: boolean;            /** 是否成功打开或聚焦 */
  readonly label?: string;         /** 目标原生窗口标签 */
  readonly kind?: string;          /** Rust 端实际分类结果 */
  readonly url?: string;           /** 规范化后 URL */
  readonly reused?: boolean;       /** 是否复用了已打开窗口 */
  readonly reason?: string;        /** 失败或被安全策略拒绝的原因 */
}

/** 默认壳子本机回环控制端口。 */
const DEFAULT_SHELL_CONTROL_PORT = 30185;

/** 前端允许主动发起打开的链接协议白名单。 */
const SAFE_WEB_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 读取并结构校验 Tauri 注入的全局桥接对象。
 * @returns 合法桥接对象或 undefined。
 */
function getTauriBridge(): TauriGlobalBridge | undefined {
  if (typeof window === 'undefined') return undefined;

  const hostWin = window as { readonly __TAURI__?: TauriGlobalBridge };
  const rawBridge = hostWin.__TAURI__;
  if (typeof rawBridge !== 'object' || rawBridge === null) return undefined;

  return rawBridge;
}

/**
 * 获取当前 Tauri 窗口控制句柄（非 Tauri 环境返回 undefined）。
 * @returns 窗口控制接口或 undefined。
 */
function getCurrentWindowHandle(): TauriCurrentWindowApi | undefined {
  const bridge = getTauriBridge();
  const getCurrentFn = bridge?.window?.getCurrentWindow;
  if (typeof getCurrentFn !== 'function') return undefined;

  try {
    return getCurrentFn();
  } catch {
    return undefined;
  }
}

/**
 * 判断当前是否运行在 JimuBots Tauri 原生桌面壳子内（普通浏览器与手机端恒为 false）。
 * @returns 处于原生壳内返回 true。
 */
export function isNativeShell(): boolean {
  if (getTauriBridge() === undefined) return false;

  return api.getInjectedShellVersion().length > 0;
}

/**
 * 读取当前所属原生窗口标签（如 `main` / `jb-*` / `prog-*` / `ext-*`）。
 * @returns 窗口标签文本（非壳子返回空串）。
 */
export function getCurrentWindowLabel(): string {
  const winHandle = getCurrentWindowHandle();
  if (winHandle === undefined || typeof winHandle.label !== 'string') return '';

  return winHandle.label.trim();
}

/**
 * 判断当前是否为主窗口 `main`（仅主窗口渲染无边框一体化纯黑顶栏）。
 * @returns 位于主窗口返回 true。
 */
export function isMainNativeWindow(): boolean {
  if (!isNativeShell()) return false;

  return getCurrentWindowLabel() === 'main';
}

/**
 * 读取壳子注入的控制 API 回环端口（缺省回退 30185）。
 * @returns 有效端口号。
 */
export function getShellControlPort(): number {
  if (typeof window === 'undefined') return DEFAULT_SHELL_CONTROL_PORT;

  const hostWin = window as unknown as { readonly __JIMUBOTS_SHELL_CONTROL_PORT__?: unknown };
  const rawPort = hostWin.__JIMUBOTS_SHELL_CONTROL_PORT__;
  if (typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) {
    return rawPort;
  }
  return DEFAULT_SHELL_CONTROL_PORT;
}

/**
 * 最小化当前原生窗口。
 * @returns 操作成功返回 true。
 */
export async function minimizeWindow(): Promise<boolean> {
  const winHandle = getCurrentWindowHandle();
  if (winHandle === undefined || typeof winHandle.minimize !== 'function') return false;

  try {
    await winHandle.minimize();
    return true;
  } catch {
    return false;
  }
}

/**
 * 切换当前原生窗口最大化与还原状态。
 * @returns 操作成功返回 true。
 */
export async function toggleMaximizeWindow(): Promise<boolean> {
  const winHandle = getCurrentWindowHandle();
  if (winHandle === undefined || typeof winHandle.toggleMaximize !== 'function') return false;

  try {
    await winHandle.toggleMaximize();
    return true;
  } catch {
    return false;
  }
}

/**
 * 关闭当前原生窗口（主窗口触发 Rust CloseRequested 隐藏到右下角托盘）。
 * @returns 操作成功返回 true。
 */
export async function closeWindow(): Promise<boolean> {
  const winHandle = getCurrentWindowHandle();
  if (winHandle === undefined || typeof winHandle.close !== 'function') return false;

  try {
    await winHandle.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * 查询当前原生窗口是否处于最大化状态。
 * @returns 最大化返回 true。
 */
export async function isWindowMaximized(): Promise<boolean> {
  const winHandle = getCurrentWindowHandle();
  if (winHandle === undefined || typeof winHandle.isMaximized !== 'function') return false;

  try {
    const maximized = await winHandle.isMaximized();
    return maximized === true;
  } catch {
    return false;
  }
}

/**
 * 触发无边框原生窗口边缘拖拽调整大小。
 * @param direction Tauri 边缘方向标识（如 North / South / East / West / SouthEast 等）。
 * @returns 调用成功返回 true。
 */
export async function startWindowResizeDragging(direction: string): Promise<boolean> {
  const winHandle = getCurrentWindowHandle();
  if (winHandle === undefined || typeof winHandle.startResizeDragging !== 'function') return false;

  try {
    await winHandle.startResizeDragging(direction);
    return true;
  } catch {
    return false;
  }
}

/**
 * 订阅原生窗口尺寸变化事件，用于同步标题栏最大化/还原按钮图标。
 * @param onResize 尺寸变化回调。
 * @returns 取消订阅清理函数。
 */
export async function subscribeWindowResized(onResize: () => void): Promise<() => void> {
  const winHandle = getCurrentWindowHandle();
  if (winHandle !== undefined && typeof winHandle.onResized === 'function') {
    try {
      const unlisten = await winHandle.onResized(() => {
        onResize();
      });
      return unlisten;
    } catch {
      return () => undefined;
    }
  }
  const bridge = getTauriBridge();
  const listenFn = bridge?.event?.listen;
  if (typeof listenFn === 'function') {
    try {
      const unlisten = await listenFn('tauri://resize', () => {
        onResize();
      });
      return unlisten;
    } catch {
      return () => undefined;
    }
  }
  return () => undefined;
}

/**
 * 通过本机回环控制 API（POST http://127.0.0.1:30185/shell/open-window）或受限 IPC 唤起 Tauri 原生窗口。
 * @param input 目标 URL、标题、程序名与分类提示。
 * @returns 原生开窗结果（若 URL 被安全守卫拦截则 ok=false 且携带 reason）。
 */
export async function openNativeWindow(input: OpenNativeWindowInput): Promise<OpenNativeWindowResult> {
  const trimmedUrl = input.url.trim();
  if (trimmedUrl.length === 0) return { ok: false, reason: '目标地址不能为空' };

  const controlPort = getShellControlPort();
  const controlUrl = `http://127.0.0.1:${String(controlPort)}/shell/open-window`;
  try {
    const resp = await fetch(controlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: trimmedUrl,
        title: input.title,
        name: input.name,
        kindHint: input.kindHint,
      }),
    });
    const parsed = (await resp.json().catch(() => ({}))) as Partial<OpenNativeWindowResult> & {
      readonly error?: string;
    };
    if (parsed.ok === true) {
      return {
        ok: true,
        label: parsed.label,
        kind: parsed.kind,
        url: parsed.url,
        reused: parsed.reused,
      };
    }
    return {
      ok: false,
      reason: parsed.reason ?? parsed.error ?? `打开原生窗口被拒绝（HTTP ${String(resp.status)}）`,
    };
  } catch {
    //G 若控制 API 端口不可达，兜底尝试受限 Tauri IPC（仅 main/jb-* 本地页具备权限）。
    const invokeFn = getTauriBridge()?.core?.invoke;
    if (typeof invokeFn === 'function') {
      try {
        const ipcRes = (await invokeFn('open_native_window', {
          url: trimmedUrl,
          title: input.title,
          name: input.name,
          kindHint: input.kindHint,
        })) as Partial<OpenNativeWindowResult>;
        if (ipcRes.ok === true) {
          return {
            ok: true,
            label: ipcRes.label,
            kind: ipcRes.kind,
            url: ipcRes.url,
            reused: ipcRes.reused,
          };
        }
        return {
          ok: false,
          reason: ipcRes.reason ?? '原生窗口拒绝打开该目标',
        };
      } catch (ipcErr: unknown) {
        if (ipcErr instanceof Error) return { ok: false, reason: ipcErr.message };

        return { ok: false, reason: String(ipcErr) };
      }
    }
    return { ok: false, reason: '桌面壳控制接口暂不可达' };
  }
}

/**
 * 将相对链接规范化为绝对 HTTP(S) URL，并拦截危险或协议处理器链接。
 * @param rawUrl 原始相对或绝对链接。
 * @returns 校验结果（含解析后 URL 或拦截原因）。
 */
export function resolveSafeHttpTarget(rawUrl: string): {
  readonly ok: boolean;        /** 是否属于可安全解析的 http/https 链接 */
  readonly url: string;        /** 解析后的完整 URL */
  readonly reason?: string;    /** 拒绝原因 */
} {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return { ok: false, url: '', reason: '链接地址为空' };

  const adapted = api.resolveAppRelativeHref(trimmed);
  let baseHref = 'http://127.0.0.1:30186/';
  if (typeof window !== 'undefined' && typeof window.location?.href === 'string') {
    baseHref = window.location.href;
  }

  let parsed: URL;
  try {
    parsed = new URL(adapted, baseHref);
  } catch {
    return { ok: false, url: '', reason: '无效的链接格式' };
  }

  if (!SAFE_WEB_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, url: '', reason: `已拦截不安全链接协议：${parsed.protocol}` };
  }
  return { ok: true, url: parsed.href };
}

/** 设置桌面壳主题与原生 DWM 毛玻璃材质参数（#783 单对象入参）。 */
export interface ApplyNativeShellThemeInput {
  readonly theme?: string;
  readonly backdrop?: types.ShellBackdropMode;
}

/** `POST /shell/theme` 返回的壳子实际应用结果。 */
export interface ApplyNativeShellThemeResult {
  readonly ok: boolean;
  readonly theme?: string;
  readonly backdrop?: types.ShellBackdropMode;
  readonly applied?: 'mica' | 'acrylic' | 'tabbed' | 'none' | 'deferred' | 'fallback' | 'native' | 'win10_fallback';
  readonly degraded?: boolean;
  readonly forced?: string;
  readonly reason?: string;
  readonly changed?: boolean;
}

/**
 * 订阅桌面壳首帧加载完成事件（`shell://theme-ready`），确保在显窗后再请求 DWM 材质。
 * @param onReady 就绪回调。
 * @returns 取消订阅函数。
 */
export async function subscribeShellThemeReady(onReady: () => void): Promise<() => void> {
  const bridge = getTauriBridge();
  const listenFn = bridge?.event?.listen;
  if (typeof listenFn !== 'function') return () => undefined;

  try {
    return await listenFn('shell://theme-ready', () => {
      onReady();
    });
  } catch {
    return () => undefined;
  }
}

/**
 * 调用桌面壳本机控制接口 `POST /shell/theme` 同步标题栏底色与 Windows DWM 材质；
 * 非桌面壳或接口不可达时温和降级为 `applied: 'fallback'` / `backdrop: 'none'`。
 * @param input 主题标识与目标材质。
 * @returns 实际应用的材质与降级信息。
 */
export async function applyNativeShellTheme(
  input: ApplyNativeShellThemeInput,
): Promise<ApplyNativeShellThemeResult> {
  if (!isNativeShell()) {
    return {
      ok: true,
      theme: input.theme,
      backdrop: 'none',
      applied: 'fallback',
      degraded: false,
      reason: 'not_native_shell',
    };
  }

  const controlPort = getShellControlPort();
  const controlUrl = `http://127.0.0.1:${String(controlPort)}/shell/theme`;
  try {
    const resp = await fetch(controlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        theme: input.theme,
        backdrop: input.backdrop ?? 'none',
      }),
    });
    const parsed = (await resp.json().catch(() => ({}))) as Partial<ApplyNativeShellThemeResult> & {
      readonly error?: string;
    };
    if (parsed.ok === true) {
      return {
        ok: true,
        theme: parsed.theme ?? input.theme,
        backdrop: parsed.backdrop ?? 'none',
        applied: parsed.applied ?? 'fallback',
        degraded: parsed.degraded === true,
        forced: parsed.forced,
        reason: parsed.reason,
        changed: parsed.changed,
      };
    }
    return {
      ok: false,
      theme: input.theme,
      backdrop: 'none',
      applied: 'fallback',
      degraded: true,
      reason: parsed.reason ?? parsed.error ?? `HTTP ${String(resp.status)}`,
    };
  } catch {
    return {
      ok: false,
      theme: input.theme,
      backdrop: 'none',
      applied: 'fallback',
      degraded: true,
      reason: 'control_api_unreachable',
    };
  }
}

/**
 * 统一链接打开入口：
 * 在 Tauri 原生壳内始终走原生隔离窗口（绝不唤起系统浏览器）；普通浏览器回退 `window.open`。
 * @param input 目标链接与窗口元信息。
 * @returns 打开结果（含拦截原因提示）。
 */
export async function openUrlPreferNative(input: OpenNativeWindowInput): Promise<OpenNativeWindowResult> {
  const resolved = resolveSafeHttpTarget(input.url);
  if (!resolved.ok) return { ok: false, reason: resolved.reason ?? '链接被安全策略拦截' };

  if (isNativeShell()) {
    return openNativeWindow({
      url: resolved.url,
      title: input.title,
      name: input.name,
      kindHint: input.kindHint,
    });
  }

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(resolved.url, '_blank', 'noopener,noreferrer');
  }
  return { ok: true, url: resolved.url, reused: false };
}
