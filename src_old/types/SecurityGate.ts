/**
 * 安全审批闸门插件（`security-gate`）跨插件纯类型契约（零运行时代码）：
 * 供 `runtime-tools` 等消费方以 `import type` 引用审批状态、模式、红线判定、工单结构与预审结论类型。
 */

import type { Session } from '../Sessions.ts';
import type { ToolCall } from '../Tools.ts';

/** 低思考预审风险等级枚举。 */
export type DecisionRiskLevel = 'low' | 'medium' | 'high';

/** 低思考预审建议结论枚举。 */
export type DecisionVerdict = 'pass' | 'need_human' | 'reject';

/** 节点级审批放行模式枚举（manual 人工逐条审批 / ai_auto JEV 低风险自动放行）。 */
export type ApprovalMode = 'manual' | 'ai_auto';

/** Layer-1 确定性硬红线裁决枚举（pass 放行至下层 / force_human 强制转人工 / hard_block 强制拦截）。 */
export type ApprovalRedlineVerdict = 'pass' | 'force_human' | 'hard_block';

/** Layer-1 确定性硬红线评估结果快照。 */
export interface ApprovalRedlineResult {
  readonly verdict: ApprovalRedlineVerdict;    /** 红线裁决结果（pass / force_human / hard_block） */
  readonly ruleId: string;                     /** 命中的规则标识（未命中为空串） */
  readonly reason: string;                     /** 中文可读红线说明（未命中为空串） */
}

/** 节点级审批模式生效配置快照。 */
export interface ApprovalSettingsSnapshot {
  readonly mode: ApprovalMode;             /** 当前生效的审批模式 */
  readonly source: 'db' | 'config';        /** 生效值来源（db 持久化覆盖或 config 默认值） */
  readonly configDefault: ApprovalMode;    /** config.yaml 声明的默认审批模式 */
}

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
  readonly id: string;                         /** 审批工单唯一 ID */
  readonly kind: string;                       /** 审批动作类型 */
  readonly summary: string;                    /** 一句话审批摘要 */
  readonly detail: string;                     /** 审批动作详情 */
  readonly sessionId: string;                  /** 所属会话 ID */
  readonly botId: string;                      /** 所属机器人 ID */
  readonly workspace: string;                  /** 关联授权工作区名称 */
  readonly status: ApprovalStatus;             /** 当前审批状态 */
  readonly approved: boolean;                  /** 是否已获合法批准（仅 approved 为 true） */
  readonly note: string;                       /** 审批备注或拒绝/超时/取消原因 */
  readonly decidedBy?: string;                 /** 可选决议主体标识（如 ai:jev / redline / human:local_boss） */
  readonly decisionNote?: string;              /** 可选决议原因正文（与 note 保持语义一致） */
  readonly redline?: ApprovalRedlineResult;    /** 可选 Layer-1 硬红线评估快照 */
  readonly decision?: DecisionJudgeResult;     /** 可选低思考决策模型预审评分与大白话理由 */
  readonly createdAt: number;                  /** 工单创建毫秒时间戳 */
  readonly decidedAt: number | null;           /** 工单落定毫秒时间戳 */
  readonly expiresAt: number;                  /** 自动超时截止毫秒时间戳 */
}

/** 前置工具安全关口授权判定入参（遵循 `#783` 规范）。 */
export interface ToolGateAuthorizeInput {
  readonly session: Session;         /** 发起工具调用的会话实例 */
  readonly call: ToolCall;           /** 待审查的工具调用载荷 */
  readonly signal?: AbortSignal;     /** 可选外部中止控制信号 */
}

/** 前置工具安全关口授权判定结论。 */
export interface ToolGateAuthorizeResult {
  readonly approved: boolean;                        /** 是否允许执行目标工具 */
  readonly note: string;                             /** 放行或拦截原因说明 */
  readonly bypassed?: boolean;                       /** 是否因无策略或策略豁免直接放行 */
  readonly redline?: ApprovalRedlineResult;          /** 可选 Layer-1 硬红线评估快照 */
  readonly approval?: ApprovalRecordSnapshot;        /** 可选审批工单终态快照 */
}

/** 跨插件按需读取的 `securityGate` 前置关口服务最小纯类型接口（零跨插件值耦合）。 */
export interface SecurityGateServiceLike {
  authorizeToolCall(input: ToolGateAuthorizeInput): Promise<ToolGateAuthorizeResult>;    /** 执行前置安全审批裁决 */
  consumeToolTicket(args: object): boolean;                                              /** 消费一次性关口放行凭证 */
  hasApprovedTicket(args: object): boolean;                                              /** 检查是否持有放行凭证 */
}
