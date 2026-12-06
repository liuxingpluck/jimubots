/**
 * 积木 AI 前端 CLI 命令审核卡片与桌面任务栏闪烁 API 封装（ApprovalApi）：
 * 1. GET ./api/approvals：查询等待用户拍板的内置 run_command 命令审核卡片；
 * 2. POST ./api/approvals/:id/decide：提交允许、本会话自动放行或拒绝裁决；
 * 3. POST ./api/shell/attention：触发桌面壳 Windows 任务栏窗口闪烁提醒。
 * 调用方：web/utils/AttentionFlashUtils.ts、web/plugins/bots-chat/ToolApprovalCards.tsx。
 */
import * as httpBase from './HttpBase.ts';

/** 对话工具执行模式（approve 审核卡片确认 / auto 自动放行）。 */
export type ExecutionMode = 'approve' | 'auto';

/** 审核卡片裁决动作枚举。 */
export type ToolApprovalDecision = 'approve' | 'approve_all' | 'deny';

/** 单条挂起等待拍板的 CLI 命令审核卡片结构。 */
export interface ToolApprovalItem {
  readonly id: string;            /** 20 位审核卡片唯一 ID */
  readonly sessionId: string;     /** 关联 20 位会话编号 */
  readonly botId: string;         /** 所属机器人 ID */
  readonly toolName: string;      /** 工具名称（如 run_command） */
  readonly command: string;       /** 待执行的完整 CLI/Bash 命令 */
  readonly cwd: string;           /** 相对工作区执行子目录 */
  readonly reason: string;        /** AI 说明的执行原因 */
  readonly status: 'pending';     /** 当前挂起态 */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
}

/**
 * 查询当前挂起等待拍板的 CLI 命令审核卡片列表（GET ./api/approvals）。
 * @param input 可选机器人或会话过滤条件与静默标记。
 * @returns 待审核卡片数组。
 */
export async function fetchPendingApprovals(input?: {
  readonly botId?: string;
  readonly sessionId?: string;
  readonly silent?: boolean;
}): Promise<readonly ToolApprovalItem[]> {
  const params = new URLSearchParams();
  if (input !== undefined && input.botId !== undefined && input.botId.trim().length > 0) {
    params.set('botId', input.botId.trim());
  }
  if (input !== undefined && input.sessionId !== undefined && input.sessionId.trim().length > 0) {
    params.set('sessionId', input.sessionId.trim());
  }
  let path = './api/approvals';
  const queryStr = params.toString();
  if (queryStr.length > 0) {
    path = `./api/approvals?${queryStr}`;
  }
  let silent = true;
  if (input !== undefined && input.silent === false) {
    silent = false;
  }
  const res = await httpBase.requestJson<{ readonly items?: readonly ToolApprovalItem[] }>({
    path,
    reason: '查询待用户确认的 CLI 命令审核卡片列表',
    silent,
  });
  const rawList: unknown = res.items;
  if (res.items === undefined || !Array.isArray(rawList)) return [];

  return res.items;
}

/**
 * 提交用户对单条 CLI 命令审核卡片的允许、本会话自动放行或拒绝裁决。
 * @param input 卡片 ID、裁决枚举与可选备注。
 * @returns 提交是否成功。
 */
export async function decideToolApproval(input: {
  readonly id: string;
  readonly decision: ToolApprovalDecision;
  readonly note?: string;
}): Promise<{ readonly ok: boolean; readonly found?: boolean }> {
  const safeId = encodeURIComponent(input.id.trim());
  const body: Record<string, string> = { decision: input.decision };
  if (input.note !== undefined && input.note.trim().length > 0) {
    body.note = input.note.trim();
  }
  return httpBase.requestJson<{ readonly ok: boolean; readonly found?: boolean }>({
    path: `./api/approvals/${safeId}/decide`,
    method: 'POST',
    body,
    reason: `提交 CLI 命令审核卡片裁决（${input.decision}）`,
  });
}

/**
 * 请求后端触发桌面壳 Windows 任务栏闪烁提醒（POST ./api/shell/attention）。
 * @returns 桌面壳是否成功闪烁。
 */
export async function triggerShellAttention(): Promise<boolean> {
  try {
    const res = await httpBase.requestJson<{ readonly ok?: boolean; readonly flashed?: boolean }>({
      path: './api/shell/attention',
      method: 'POST',
      body: {},
      reason: '触发桌面壳任务栏闪烁提醒',
      silent: true,
    });
    return res.flashed === true;
  } catch {
    return false;
  }
}
