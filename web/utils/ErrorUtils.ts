/**
 * 积木 AI 前端公共异常文本提取纯函数模块：
 * 1. 统一从未知 catch 异常对象中提取面向用户的可读错误描述，替代全仓 9 处散落手写逻辑；
 * 2. 调用方：ChatStore.ts、ChatDispatchHelper.ts、ChecklistStore.ts、MapStore.ts、
 *           SessionLogStore.ts、UiPrefsHelper.ts、WorkspaceStore.ts、SessionLogDrawer.tsx、
 *           ChecklistBoard.tsx、ChecklistDetailPane.tsx、ChecklistBlockList.tsx、
 *           ChecklistCreateModal.tsx、WorkspacesView.tsx、WorkspaceSidebar.tsx、
 *           WorkspaceForkBox.tsx、WorkspaceSessionChatPane.tsx。
 */

/**
 * 将未知异常对象安全转换为可读错误提示文本。
 * @param input 包含未知异常对象与可选兜底提示文案的参数对象。
 * @returns 非空可读错误描述字符串。
 */
export function extractErrorMessage(input: {
  /** 捕获到的未知异常对象。 */
  readonly err: unknown;
  /** 无法提取有效文本时的可选中文兜底文案。 */
  readonly fallback?: string;
}): string {
  if (input.err instanceof Error && input.err.message.trim().length > 0) {
    return input.err.message.trim();
  }
  const rawText = String(input.err).trim();
  if (rawText.length > 0 && rawText !== '[object Object]') return rawText;

  if (input.fallback !== undefined && input.fallback.trim().length > 0) {
    return input.fallback.trim();
  }
  return '操作失败，请稍后重试';
}
