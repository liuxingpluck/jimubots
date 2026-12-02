/**
 * JimuBots 前端 L1 链接拦截器：
 * 在 Tauri 桌面壳内捕获全页面 `<a target="_blank">` 与跨域外链点击（含模型输出 Markdown 链接），
 * 一律拦截并分派到 Tauri 原生隔离窗口（`jb-*` / `prog-*` / `ext-*`），彻底告别系统默认浏览器与危险协议处理器。
 */
import * as nativeShell from './NativeShell.ts';

/** 积木栈（Stack-Doc）独立页面默认同源路由路径（#440）。 */
export const STACK_DOC_ROUTE = '/stack-doc/';

/** 左侧「架构」菜单中积木栈入口展示文案。 */
export const STACK_DOC_MENU_LABEL = '积木栈（Stack-Doc）';

/** 左侧「架构」菜单中积木栈入口悬浮提示文案。 */
export const STACK_DOC_MENU_TOOLTIP = '打开积木栈实时调用链与架构评审';

/**
 * 一键打开积木栈（Stack-Doc）独立页面：
 * - 普通浏览器：通过 `window.open('/stack-doc/', '_blank', 'noopener,noreferrer')` 在新标签页打开，完整保留当前对话上下文；
 * - Tauri 桌面壳：通过 `openUrlPreferNative` 在同源原生隔离窗口打开，避免 WebView 弹窗拦截。
 */
export function openStackDocPage(): void {
  if (nativeShell.isNativeShell()) {
    void nativeShell.openUrlPreferNative({
      url: STACK_DOC_ROUTE,
      title: STACK_DOC_MENU_LABEL,
      kindHint: 'same_origin',
    });
    return;
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(STACK_DOC_ROUTE, '_blank', 'noopener,noreferrer');
  }
}

/**
 * 从点击事件目标向上查找最近的带 `href` 属性的 `<a>` 元素。
 * @param target 原始事件目标节点。
 * @returns 命中的锚点元素或 undefined。
 */
function findAnchorElement(target: EventTarget | null): HTMLAnchorElement | undefined {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return undefined;

  const found = target.closest('a[href]');
  if (found instanceof HTMLAnchorElement) return found;

  return undefined;
}

/**
 * 判断点击或中键点击事件是否应当交由原生窗口管理器拦截打开。
 * @param anchor 目标锚点元素。
 * @returns 需要接管返回 true。
 */
function shouldInterceptAnchor(anchor: HTMLAnchorElement): boolean {
  const rawHref = (anchor.getAttribute('href') ?? '').trim();
  if (rawHref.length === 0 || rawHref.startsWith('#')) return false;
  if (anchor.hasAttribute('download')) return true;
  if (anchor.target.trim().toLowerCase() === '_blank') return true;

  try {
    const parsed = new URL(rawHref, window.location.href);
    return parsed.origin !== window.location.origin;
  } catch {
    return true;
  }
}

/**
 * 以统一原生窗口（壳内）或新标签页（普通浏览器）安全打开链接，并在被安全策略拦截时触发提示回调。
 * @param rawUrl 原始目标地址。
 * @param options 可选标题、程序名、分类提示与拦截提示回调。
 * @returns 是否成功打开。
 */
export async function openExternalUrl(
  rawUrl: string,
  options?: {
    readonly title?: string;                              /** 可选窗口标题 */
    readonly name?: string;                               /** 可选托管程序名 */
    readonly kindHint?: nativeShell.NativeWindowKindHint; /** 可选分类提示 */
    readonly onBlocked?: (reason: string) => void;        /** 被拦截时提示回调 */
  },
): Promise<boolean> {
  const outcome = await nativeShell.openUrlPreferNative({
    url: rawUrl,
    title: options?.title,
    name: options?.name,
    kindHint: options?.kindHint,
  });
  if (!outcome.ok && outcome.reason !== undefined && options?.onBlocked !== undefined) {
    options.onBlocked(outcome.reason);
  }
  return outcome.ok;
}

/**
 * 在桌面壳内安装全局捕获阶段链接拦截器（L1 防线）；非壳环境直接返回空清理函数，零副作用。
 * @param onBlocked 链接被协议或内网策略拒绝时的提示回调。
 * @returns 卸载清理函数。
 */
export function installNativeLinkInterceptor(onBlocked?: (reason: string) => void): () => void {
  if (typeof document === 'undefined' || !nativeShell.isNativeShell()) return () => undefined;

  /** 拦截左键点击及修饰键新开窗口点击。 */
  const handleDocumentClick = (ev: MouseEvent): void => {
    if (ev.defaultPrevented || ev.button !== 0) return;

    const anchor = findAnchorElement(ev.target);
    if (anchor === undefined) return;
    if (!shouldInterceptAnchor(anchor) && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) return;

    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    const linkTitle = anchor.title.trim() || anchor.textContent?.trim() || undefined;
    ev.preventDefault();
    ev.stopPropagation();
    void openExternalUrl(rawHref, { title: linkTitle, onBlocked });
  };

  /** 拦截鼠标中键新开标签点击。 */
  const handleDocumentAuxClick = (ev: MouseEvent): void => {
    if (ev.defaultPrevented || ev.button !== 1) return;

    const anchor = findAnchorElement(ev.target);
    if (anchor === undefined) return;

    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    if (rawHref.length === 0 || rawHref.startsWith('#')) return;

    const linkTitle = anchor.title.trim() || anchor.textContent?.trim() || undefined;
    ev.preventDefault();
    ev.stopPropagation();
    void openExternalUrl(rawHref, { title: linkTitle, onBlocked });
  };

  document.addEventListener('click', handleDocumentClick, true);
  document.addEventListener('auxclick', handleDocumentAuxClick, true);

  return () => {
    document.removeEventListener('click', handleDocumentClick, true);
    document.removeEventListener('auxclick', handleDocumentAuxClick, true);
  };
}
