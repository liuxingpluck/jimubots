/**
 * 积木 AI 独立手机端安全剪贴板写入工具模块：
 * 1. 优先调用 navigator.clipboard.writeText，移动端 HTTP 非 HTTPS 环境下自动降级为临时 textarea 复制；
 * 2. 调用方：MarkdownBody.tsx、ToolExecutionCard.tsx、ChatCanvasCard.tsx、
 *           MobileBotsView.tsx、MobileWorkspaceSessionView.tsx、MobileChecklistDetailPage.tsx。
 */

/**
 * 降级通过隐藏 textarea 执行传统剪贴板复制（兼容局域网 HTTP 手机浏览器）。
 * @param text 待复制纯文本。
 * @returns 复制成功返回 true。
 */
function fallbackCopyByTextarea(text: string): boolean {
  if (typeof document === 'undefined' || document.body === null) return false;

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'readonly');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/**
 * 安全写入系统剪贴板文本（失败静默降级返回 false，不抛出异常）。
 * 调用方：手机端全部一键复制操作按钮。
 * @param input 包含待复制文本的参数对象。
 * @returns 写入成功返回 true，空文本或环境不支持返回 false。
 */
export async function copyTextSafe(input: {
  /** 待写入系统剪贴板的纯文本内容。 */
  readonly text: string;
}): Promise<boolean> {
  if (input.text.length === 0) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(input.text);
      return true;
    } catch {
      return fallbackCopyByTextarea(input.text);
    }
  }
  return fallbackCopyByTextarea(input.text);
}
