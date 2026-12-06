/**
 * 积木 AI 内置 CLI/Bash 命令审核卡片强类型契约定义（ApprovalTypes）：
 * 从 src/types/Types.ts 独立拆出以严格保持单文件 <= 600 行，并由 Types.ts 统一再导出。
 */

/** 单条挂起等待用户拍板的 CLI/Bash 命令审核卡片快照。 */
export interface ToolApprovalItem {
  readonly id: string;            /** 20 位审核卡片唯一 ID */
  readonly sessionId: string;     /** 发起调用的 20 位会话编号 */
  readonly botId: string;         /** 所属机器人 ID */
  readonly toolName: string;      /** 工具名称（如 run_command） */
  readonly command: string;       /** 待执行的完整 CLI/Bash 命令正文 */
  readonly cwd: string;           /** 相对工作区的执行子目录 */
  readonly reason: string;        /** AI 填写的执行理由说明 */
  readonly status: 'pending';     /** 当前挂起状态 */
  readonly createdAt: number;     /** 创建毫秒时间戳 */
}

/** 查询待审核命令卡片列表的可选过滤入参。 */
export interface ListPendingApprovalsInput {
  readonly botId?: string;        /** 可选按机器人 ID 过滤 */
  readonly sessionId?: string;    /** 可选按 20 位会话编号过滤 */
}

/** 用户对 CLI 命令审核卡片的裁决枚举。 */
export type ToolApprovalDecision = 'approve' | 'approve_all' | 'deny';

/** 提交审核卡片裁决单对象入参。 */
export interface DecideApprovalInput {
  readonly id: string;                        /** 目标审核卡片 ID */
  readonly decision: ToolApprovalDecision;    /** 裁决动作（允许 / 本会话自动放行 / 拒绝） */
  readonly note?: string;                     /** 可选附加备注 */
}

/** 审核状态机唤醒 Promise 后的内部裁决结果。 */
export interface ToolApprovalDecisionResult {
  readonly approved: boolean;                 /** 是否放行执行 */
  readonly decision: ToolApprovalDecision;    /** 最终裁决枚举 */
  readonly note: string;                      /** 备注或拒绝原因 */
}

/** HTTP 提交审核裁决的返回快照。 */
export interface DecideApprovalResponse {
  readonly ok: boolean;                       /** 处理是否成功 */
  readonly found: boolean;                    /** 是否找到对应挂起卡片 */
  readonly id: string;                        /** 卡片 ID */
  readonly decision: ToolApprovalDecision;    /** 提交的裁决 */
  readonly sessionId?: string;                /** 关联会话编号 */
}
