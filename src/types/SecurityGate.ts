/**
 * 安全审批闸门插件（`security-gate`）跨插件纯类型契约（零运行时代码）：
 * 供 `runtime-tools` 等消费方以 `import type` 引用审批状态、工单结构与预审结论类型。
 */

/** 低思考预审风险等级枚举。 */
export type DecisionRiskLevel = 'low' | 'medium' | 'high';

/** 低思考预审建议结论枚举。 */
export type DecisionVerdict = 'pass' | 'need_human' | 'reject';

/** 预审判定结构化输出。 */
export interface DecisionJudgeResult {
  readonly risk: DecisionRiskLevel;     /** 风险等级（low / medium / high） */
  readonly verdict: DecisionVerdict;    /** 建议结论（pass / need_human / reject） */
  readonly score: number;               /** 安全置信度评分（0~1，越高越安全） */
  readonly reason: string;              /** 大白话预审理由 */
  readonly model: string;               /** 实际参与判定的模型或降级标识 */
  readonly fallback: boolean;           /** 是否因缺模型/超时/异常触发安全降级 */
  readonly elapsedMs: number;           /** 预审耗时毫秒数 */
}

/** 审批工单生命周期状态。 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'timeout' | 'cancelled';

/** 审批工单公开只读记录快照。 */
export interface ApprovalRecordSnapshot {
  readonly id: string;                        /** 审批工单唯一 ID */
  readonly kind: string;                      /** 审批动作类型 */
  readonly summary: string;                   /** 一句话审批摘要 */
  readonly detail: string;                    /** 审批动作详情 */
  readonly sessionId: string;                 /** 所属会话 ID */
  readonly botId: string;                     /** 所属机器人 ID */
  readonly workspace: string;                 /** 关联授权工作区名称 */
  readonly status: ApprovalStatus;            /** 当前审批状态 */
  readonly approved: boolean;                 /** 是否已获合法批准（仅 approved 为 true） */
  readonly note: string;                      /** 审批备注或拒绝/超时/取消原因 */
  readonly decision?: DecisionJudgeResult;    /** 可选低思考决策模型预审评分与大白话理由 */
  readonly createdAt: number;                 /** 工单创建毫秒时间戳 */
  readonly decidedAt: number | null;          /** 工单落定毫秒时间戳 */
  readonly expiresAt: number;                 /** 自动超时截止毫秒时间戳 */
}
