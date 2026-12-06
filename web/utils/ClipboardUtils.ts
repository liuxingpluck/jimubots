/**
 * 积木 AI 前端安全剪贴板写入工具模块：
 * 1. 统一兜底 navigator.clipboard.writeText 的权限拒绝或非安全上下文异常，杜绝未捕获 Rejection；
 * 2. 调用方：MarkdownBody.tsx、ToolExecutionCard.tsx、SessionLogDrawer.tsx、MessageBubble.tsx、
 *           MapInspector.tsx、WorkspaceSessionChatPane.tsx、ChecklistDetailPane.tsx。
 */

/**
 * 安全写入系统剪贴板文本（失败静默返回 false，不抛出异常）。
 * @param input 包含待复制文本的参数对象。
 * @returns 写入成功返回 true，空文本或环境不支持返回 false。
 */
export async function copyTextSafe(input: {
  /** 待写入系统剪贴板的纯文本内容。 */
  readonly text: string;
}): Promise<boolean> {
  if (input.text.length === 0) return false;
  if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return false;

  try {
    await navigator.clipboard.writeText(input.text);
    return true;
  } catch {
    return false;
  }
}
