/**
 * 无状态多角色独立评审服务（Cordis Service: personas，归属 collab 协同插件）：
 * 1. 内置通用开源多角色模板（architect 架构审校 / security 安全审计 / product 产品原则评审 / qa 测试边界评审）；
 * 2. 严格无状态执行：仅读取传入快照/任务/代码摘要，剥离全部工具并直接调用 modelPi 推理，
 *    绝不创建或污染持久化 sessions 表与 bot_sessions/bot_messages，绝不向后置角色透传前置角色回答；
 * 3. 提供 reviewSnapshot(input) 与受 SEC-01 保护的 POST /api/personas/review（拒绝 guest 与 worker_relay）。
 */
import * as crypto from 'node:crypto';
import * as piAi from '@earendil-works/pi-ai';
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { ModelPiService } from '../agent-core/ModelPi.ts';

declare module 'cordis' {
  interface Context {
    personas: PersonasService;                                 /** 无状态多角色独立评审服务 */
  }
  interface Events {
    'personas/reviewed'(result: PersonasReviewResult): void;   /** 独立角色评审完成通知事件 */
  }
}

/** 评审最终放行判定结论枚举。 */
export type PersonaVerdict = 'PASS' | 'PASS_WITH_WARNINGS' | 'BLOCK';

/** 单条评审发现问题严重等级（P0 阻断 / P1 重要 / P2 建议）。 */
export type PersonaFindingSeverity = 'P0' | 'P1' | 'P2';

/** 单角色评审执行状态枚举。 */
export type PersonaRoleStatus = 'completed' | 'failed' | 'timed_out' | 'skipped' | 'cancelled';

/** 整次多角色评审总执行状态枚举。 */
export type PersonasReviewStatus = 'completed' | 'partial' | 'cancelled' | 'stale';

/** 评审角色模板元信息与系统提示词定义。 */
export interface PersonaTemplate {
  readonly id: string;              /** 角色唯一标识 ID */
  readonly title: string;           /** 通用开源角色显示名称 */
  readonly focus: string;           /** 评审关注维度简介 */
  readonly systemPrompt: string;    /** 角色专属独立评审系统提示词 */
}

/** 单条评审发现的问题明细。 */
export interface PersonaFinding {
  readonly personaId: string;                    /** 提出问题的评审角色 ID */
  readonly severity: PersonaFindingSeverity;     /** 问题严重级别（P0 / P1 / P2） */
  readonly title: string;                        /** 问题简明标题 */
  readonly detail: string;                       /** 详细质疑与原因分析 */
  readonly evidence?: string;                    /** 依据定位（文件/字段/逻辑位置） */
  readonly counterexample?: string;              /** 可复现反例或故障/风险路径 */
  readonly verifiableCondition?: string;         /** 整改后可验证通过条件 */
  readonly recommendation?: string;              /** 具体可执行的改进建议 */
}

/** Token 用量统计明细。 */
export interface PersonaTokenUsage {
  readonly inputTokens: number;     /** 输入 Token 数 */
  readonly outputTokens: number;    /** 输出 Token 数 */
  readonly totalTokens: number;     /** 合计 Token 数 */
}

/** 单个角色的独立评审输出。 */
export interface PersonaRoleReview {
  readonly personaId: string;                      /** 角色唯一标识 ID */
  readonly personaTitle: string;                   /** 角色显示名称 */
  readonly model: string;                          /** 本次调用所使用的模型标识 */
  readonly status: PersonaRoleStatus;              /** 单角色执行状态 */
  readonly verdict: PersonaVerdict;                /** 单角色判定结论 */
  readonly summary: string;                        /** 本角色评审结论摘要 */
  readonly findings: readonly PersonaFinding[];    /** 该角色发现的问题清单 */
  readonly counterAdvice?: string;                 /** 独立反共识忠告 */
  readonly errorCategory?: string;                 /** 失败或跳过分类编码 */
  readonly durationMs: number;                     /** 单角色评审耗时毫秒数 */
  readonly usage: PersonaTokenUsage;               /** 单角色 Token 用量统计 */
}

/** `reviewSnapshot` 单对象入参（遵循 `#783` 规范）。 */
export interface ReviewSnapshotInput {
  readonly taskId?: string;                      /** 可选关联任务 ID（只读标识，不写入任务或会话表） */
  readonly snapshotVersion?: string | number;    /** 可选调用方持有的快照版本号 */
  readonly currentVersion?: string | number;     /** 可选当前最新版本（与 snapshotVersion 不一致时标 stale） */
  readonly title?: string;                       /** 待评审对象标题或主题 */
  readonly snapshot?: unknown;                   /** 待评审结构化快照（自动剥离附件、个人标识与敏感密钥） */
  readonly summary?: string;                     /** 任务、需求或代码变更摘要文本 */
  readonly codeDiff?: string;                    /** 可选代码改动 Diff 片段 */
  readonly question?: string;                    /** 可选需要重点评审的核心问题 */
  readonly personas?: readonly string[];         /** 显式选择的评审角色 ID 集合（默认 architect + security） */
  readonly model?: string;                       /** 可选默认评审模型标识（provider/modelId） */
  readonly models?: readonly string[];           /** 可选异构模型候选列表（按角色独立分配） */
  readonly timeoutMs?: number;                   /** 可选单角色模型调用超时毫秒数（默认 30000） */
  readonly budgetTokens?: number;                /** 可选 Token 预算上限（非正数时跳过模型调用） */
  readonly signal?: AbortSignal;                 /** 可选外部中止信号 */
}

/** `reviewSnapshot` 结构化评审结果。 */
export interface PersonasReviewResult {
  readonly reviewId: string;                         /** 本次无状态评审唯一关联号 */
  readonly status: PersonasReviewStatus;             /** 评审整体状态（completed / partial / cancelled / stale） */
  readonly verdict: PersonaVerdict;                  /** 聚合放行判定（PASS / PASS_WITH_WARNINGS / BLOCK） */
  readonly stale: boolean;                           /** 输入快照版本是否已过期 */
  readonly taskId?: string;                          /** 关联任务 ID（如提供） */
  readonly snapshotVersion?: string;                 /** 归一化快照版本字符串（如提供） */
  readonly personas: readonly string[];              /** 本次参与评审的角色 ID 列表 */
  readonly findings: readonly PersonaFinding[];      /** 聚合后的全量问题清单（按 P0→P1→P2 排序） */
  readonly reviews: readonly PersonaRoleReview[];    /** 各角色独立评审结果明细 */
  readonly usage: PersonaTokenUsage;                 /** 汇总 Token 用量统计 */
  readonly stateless: true;                          /** 严格无状态执行标记（零持久化会话、零写工具） */
  readonly toolsCount: 0;                            /** 模型调用时工具集大小固定为 0 */
  readonly generatedAt: number;                      /** 结果生成毫秒时间戳 */
  readonly durationMs: number;                       /** 整次评审总耗时毫秒数 */
}

/** 注入给自定义无状态评审执行器的输入载荷（供测试桩或自定义适配器使用）。 */
export interface PersonaEvaluatorInput {
  readonly persona: PersonaTemplate;    /** 当前评审角色模板 */
  readonly model: string;               /** 分配的模型标识 */
  readonly systemPrompt: string;        /** 角色系统提示词 */
  readonly userPrompt: string;          /** 脱敏后的快照评审正文 */
  readonly tools: readonly never[];     /** 强制为空数组的工具列表（零写工具） */
  readonly signal: AbortSignal;         /** 超时与外部中止信号 */
}

/** 自定义无状态模型评审评估回调签名。 */
export type PersonaModelEvaluator = (
  input: PersonaEvaluatorInput,
) => Promise<PersonaModelRawPayload | string> | PersonaModelRawPayload | string;

/** 模型原始返回 JSON 结构。 */
export interface PersonaModelRawPayload {
  readonly verdict?: string;           /** 模型判定结论 */
  readonly summary?: string;           /** 评审总结 */
  readonly counterAdvice?: string;     /** 反共识忠告 */
  readonly findings?: unknown;         /** 结构化问题列表 */
  readonly usage?: {
    readonly inputTokens?: number;     /** 可选输入 Token 数 */
    readonly outputTokens?: number;    /** 可选输出 Token 数 */
    readonly totalTokens?: number;     /** 可选合计 Token 数 */
  };                                   /** 可选模型用量字段 */
}

/** 挂载无状态独立评审服务的单对象入参（遵循 `#783` 规范）。 */
export interface MountPersonasInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** Personas 领域校验异常（携带明确 HTTP 状态码与结构化错误码）。 */
export class PersonasError extends Error {
  readonly statusCode: number;    /** 映射的 HTTP 响应状态码 */
  readonly code: string;          /** 结构化错误编码 */

  /**
   * 构造 Personas 领域异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 结构化错误编码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'PersonasError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 默认每次未指定角色时启用的双角色集合（架构审校 + 安全审计）。 */
const DEFAULT_PERSONA_IDS: readonly string[] = ['architect', 'security'];

/** 单次独立评审最多允许并发调用的角色上限。 */
const MAX_PERSONAS_PER_REVIEW = 4;

/** 单角色调用默认超时上限（30 秒）。 */
const DEFAULT_PERSONA_TIMEOUT_MS = 30_000;

/** 单个快照文本段落最大保留字符数（防超大上下文拖慢或超限）。 */
const MAX_SECTION_CHARS = 16_000;

/** HTTP 请求体最大允许字节数（1 MiB）。 */
const PERSONAS_ROUTE_BODY_LIMIT = 1024 * 1024;

/** 需要从快照中剥离的隐私身份与附件字段集合。 */
const STRIPPED_SNAPSHOT_KEYS = new Set([
  'attachments',
  'dataurl',
  'contentbase64',
  'senderopenid',
  'openid',
  'unionid',
  'email',
  'phone',
  'mobile',
]);

/** 严重级别排序权重映射表（P0 最高优先）。 */
const SEVERITY_RANK: Readonly<Record<PersonaFindingSeverity, number>> = {
  P0: 0,    /** 阻断级别 */
  P1: 1,    /** 重要级别 */
  P2: 2,    /** 建议级别 */
};

/** 通用 JSON 输出格式要求（拼接到各角色系统提示词末尾）。 */
const OUTPUT_SCHEMA_INSTRUCTION = [
  '请严格仅输出一个 JSON 对象，不要包含额外前缀或后缀解释：',
  '{',
  '  "verdict": "PASS" | "PASS_WITH_WARNINGS" | "BLOCK",',
  '  "summary": "一句到三句简明结论",',
  '  "counterAdvice": "一条指出潜在盲区或更克制替代路径的独立建议",',
  '  "findings": [',
  '    {',
  '      "severity": "P0" | "P1" | "P2",',
  '      "title": "问题标题",',
  '      "detail": "质疑与分析说明",',
  '      "evidence": "文件/字段/逻辑依据",',
  '      "counterexample": "可复现反例或故障路径",',
  '      "verifiableCondition": "修复后的可验证条件",',
  '      "recommendation": "具体可执行整改方案"',
  '    }',
  '  ]',
  '}',
  '若未发现问题，verdict 设为 "PASS" 且 findings 为 []；存在阻断级缺陷（P0）时 verdict 必须为 "BLOCK"。',
].join('\n');

/** 内置通用开源多角色独立评审模板表（零私人称呼、零内部工程黑话）。 */
const BUILTIN_PERSONAS_LIST: readonly PersonaTemplate[] = [
  {
    id: 'architect',
    title: '架构审校',
    focus: '模块边界、单向依赖、状态一致性、并发幂等性与可维护性',
    systemPrompt: [
      '你是独立的技术架构审校专家。请站在外部资深架构师与长期维护者视角，对输入快照、设计或变更摘要做客观严格的审校。',
      '重点核查：1) 模块职责边界与单向依赖是否清晰，是否存在循环耦合或双轨并存；',
      '2) 状态流转、事务一致性、并发竞态与幂等重试是否存在漏洞；',
      '3) 数据库结构变更与持久化兼容是否安全可回滚；4) 是否存在过度设计或不可逆技术债。',
      OUTPUT_SCHEMA_INSTRUCTION,
    ].join('\n\n'),
  },
  {
    id: 'security',
    title: '安全审计',
    focus: '身份鉴权、权限边界、输入校验、防注入与凭据脱敏保护',
    systemPrompt: [
      '你是独立的应用安全审计专家。请站在安全审计视角，对输入快照、接口设计或变更摘要进行严格安全审计。',
      '重点核查：1) 是否存在未鉴权暴露、角色越权、水平越权或自审批风险；',
      '2) 是否防范路径穿越、命令注入、服务端请求伪造（SSRF）与恶意文件/媒体载荷；',
      '3) 日志、响应与导出快照中是否自动脱敏密码哈希、访问令牌与 API 密钥；',
      '4) 是否存在资源耗尽（请求体/响应体无上限、超时缺失）风险。',
      OUTPUT_SCHEMA_INSTRUCTION,
    ].join('\n\n'),
  },
  {
    id: 'product',
    title: '产品原则评审',
    focus: '通用开源心智、信息架构极简度、端到端闭环与用户体验一致性',
    systemPrompt: [
      '你是独立的开源产品架构评审官。请站在真实外部开源用户、团队管理员与开发者视角审视输入方案。',
      '重点核查：1) 面向用户的界面文案是否保持通用开源产品术语，绝不泄露私人称呼或内部工程黑话；',
      '2) 信息架构是否克制去重（不堆砌重复入口、不污染核心交互区、辅助调试态收归可折叠区）；',
      '3) 安全策略是否精准拦截攻击而不误伤合法本机或局域网使用场景；',
      '4) 前后端与路由是否形成真实可用的端到端闭环，是否存在隐性体验退化。',
      OUTPUT_SCHEMA_INSTRUCTION,
    ].join('\n\n'),
  },
  {
    id: 'qa',
    title: '测试边界评审',
    focus: '边界条件、异常与超时降级、部分失败处理与可验证验收标准',
    systemPrompt: [
      '你是独立的质量保障与边界测试评审专家。请聚焦异常路径、边界条件与可验证性进行审视。',
      '重点核查：1) 空输入、超长输入、畸形编码与非法字段是否均给出明确且可预期的错误响应；',
      '2) 超时、外部依赖不可用、部分失败与中途取消时是否能安全收敛且不残留脏状态；',
      '3) 是否具备客观、可自动验证的通过条件，避免模糊不可测的验收描述；',
      '4) 是否会破坏已有兼容性或历史回归契约。',
      OUTPUT_SCHEMA_INSTRUCTION,
    ].join('\n\n'),
  },
];

/** 角色 ID -> 模板查表映射。 */
const BUILTIN_PERSONA_MAP = new Map<string, PersonaTemplate>(
  BUILTIN_PERSONAS_LIST.map((template) => [template.id, template]),
);

/** 单个内置角色摘要信息（用于列出可用角色模板）。 */
export interface PersonaSummary {
  readonly id: string;       /** 角色唯一标识 ID */
  readonly title: string;    /** 角色显示名称 */
  readonly focus: string;    /** 评审关注维度简介 */
}

/** `parseFindingsList` 内部使用的可变发现条目结构。 */
interface MutablePersonaFinding {
  personaId: string;                     /** 提出问题的评审角色 ID */
  severity: PersonaFindingSeverity;      /** 问题严重级别（P0 / P1 / P2） */
  title: string;                         /** 问题简明标题 */
  detail: string;                        /** 详细质疑与原因分析 */
  evidence?: string;                     /** 依据定位（文件/字段/逻辑位置） */
  counterexample?: string;               /** 可复现反例或故障/风险路径 */
  verifiableCondition?: string;          /** 整改后可验证通过条件 */
  recommendation?: string;               /** 具体可执行的改进建议 */
}

/** 解析单角色模型输出后的结构化结果。 */
interface ParsedPersonaOutput {
  readonly verdict: PersonaVerdict;                /** 单角色判定结论 */
  readonly summary: string;                        /** 本角色评审结论摘要 */
  readonly findings: readonly PersonaFinding[];    /** 规范化发现问题清单 */
  readonly counterAdvice?: string;                 /** 可选独立反共识忠告 */
}

/** 快照版本陈旧性检测结果。 */
interface SnapshotStaleInfo {
  readonly stale: boolean;              /** 快照版本是否已过期 */
  readonly snapshotVersion?: string;    /** 归一化后的快照版本号 */
}

/** 构造总结果时使用的可变评审输出结构。 */
interface MutablePersonasReviewResult {
  reviewId: string;                         /** 本次无状态评审唯一关联号 */
  status: PersonasReviewStatus;             /** 评审整体状态 */
  verdict: PersonaVerdict;                  /** 聚合放行判定 */
  stale: boolean;                           /** 输入快照版本是否已过期 */
  taskId?: string;                          /** 可选关联任务 ID */
  snapshotVersion?: string;                 /** 可选快照版本号 */
  personas: readonly string[];              /** 参与评审的角色 ID 列表 */
  findings: readonly PersonaFinding[];      /** 聚合问题清单 */
  reviews: readonly PersonaRoleReview[];    /** 各角色独立评审明细 */
  usage: PersonaTokenUsage;                 /** 汇总 Token 用量统计 */
  stateless: true;                          /** 严格无状态执行标记 */
  toolsCount: 0;                            /** 模型调用工具集大小固定为 0 */
  generatedAt: number;                      /** 结果生成毫秒时间戳 */
  durationMs: number;                       /** 整次评审总耗时毫秒数 */
}

/** 单个角色执行无状态评审的内部参数包。 */
interface EvaluateSinglePersonaParams {
  readonly persona: PersonaTemplate;       /** 当前评审角色模板 */
  readonly roleIndex: number;              /** 角色下标（用于异构模型映射） */
  readonly input: ReviewSnapshotInput;     /** 原始评审入参 */
  readonly userPrompt: string;             /** 脱敏后的评审用户输入文本 */
  readonly timeoutMs: number;              /** 单角色模型调用超时上限毫秒数 */
}

/** 单个角色构建返回体时的可变明细结构。 */
interface MutablePersonaRoleReview {
  personaId: string;                       /** 角色唯一标识 ID */
  personaTitle: string;                    /** 角色显示名称 */
  model: string;                           /** 实际使用的模型标识 */
  status: PersonaRoleStatus;               /** 单角色执行状态 */
  verdict: PersonaVerdict;                 /** 单角色判定结论 */
  summary: string;                         /** 评审结论摘要 */
  findings: readonly PersonaFinding[];     /** 发现的问题清单 */
  counterAdvice?: string;                  /** 可选独立反共识忠告 */
  durationMs: number;                      /** 单角色评审耗时毫秒数 */
  usage: PersonaTokenUsage;                /** 单角色 Token 用量统计 */
}

/** 底层无状态模型调用的统一入参。 */
interface InvokeStatelessModelParams {
  readonly persona: PersonaTemplate;                  /** 当前评审角色模板 */
  readonly modelSpec: string;                         /** 目标模型标识（provider/modelId） */
  readonly modelPiSvc: ModelPiService | undefined;    /** 可选 ModelPi 服务实例 */
  readonly userPrompt: string;                        /** 脱敏后的用户侧提示词 */
  readonly signal: AbortSignal;                       /** 外部及超时联合中止信号 */
}

/** 底层无状态模型调用的统一返回结构。 */
interface InvokeStatelessModelOutput {
  readonly rawOutput: PersonaModelRawPayload | string;    /** 原始文本或结构化载荷 */
  readonly modelUsed: string;                             /** 实际执行的模型标识 */
  readonly usage: PersonaTokenUsage;                      /** 单次调用 Token 用量统计 */
}

/** 构造前置取消或预算跳过结果时的统一参数。 */
interface BuildFallbackResultParams {
  readonly reviewId: string;                                /** 评审关联号 */
  readonly taskId?: string;                                 /** 可选任务 ID */
  readonly snapshotVersion?: string;                        /** 可选快照版本号 */
  readonly stale: boolean;                                  /** 快照是否过期 */
  readonly selectedPersonas: readonly PersonaTemplate[];    /** 已选评审角色列表 */
  readonly startMs: number;                                 /** 评审开始毫秒时间戳 */
}

/** 提取 HTTP 请求体评审参数时使用的可变结构。 */
interface MutableReviewSnapshotInput {
  taskId?: string;                      /** 可选任务 ID */
  snapshotVersion?: string | number;    /** 可选请求快照版本号 */
  currentVersion?: string | number;     /** 可选当前最新版本号 */
  title?: string;                       /** 可选评审主题 */
  snapshot?: unknown;                   /** 可选结构化快照 */
  summary?: string;                     /** 可选摘要 */
  codeDiff?: string;                    /** 可选代码改动 Diff */
  question?: string;                    /** 可选聚焦问题 */
  personas?: readonly string[];         /** 可选角色 ID 列表 */
  model?: string;                       /** 可选默认模型 */
  models?: readonly string[];           /** 可选异构模型数组 */
  timeoutMs?: number;                   /** 可选超时毫秒数 */
  budgetTokens?: number;                /** 可选 Token 预算上限 */
}

/** 可选扩展 `modelPi.chat` 的无状态请求载荷。 */
interface ModelPiChatInput {
  readonly model?: string;             /** 目标模型标识 */
  readonly systemPrompt: string;       /** 角色系统提示词 */
  readonly prompt: string;             /** 脱敏后的评审提示文本 */
  readonly tools: readonly never[];    /** 强制为空的工具集合 */
  readonly signal: AbortSignal;        /** 中止控制信号 */
}

/** 兼容可选 `chat()` 直调能力的 ModelPi 结构视图。 */
interface ModelPiWithOptionalChat {
  readonly models: ModelPiService['models'];                                                          /** 模型注册表 */
  readonly chat?: (input: ModelPiChatInput) => Promise<PersonaModelRawPayload | string>;              /** 可选无状态对话接口 */
}

/**
 * 列出全部内置通用评审角色元信息（不含系统提示词细节或安全敏感信息）。
 * @returns 内置角色摘要数组。
 */
export function listBuiltinPersonas(): PersonaSummary[] {
  return BUILTIN_PERSONAS_LIST.map((item) => ({
    id: item.id,
    title: item.title,
    focus: item.focus,
  }));
}

/**
 * 清洗文本中的敏感凭据并按最大字符数安全截断。
 * @param rawText 原始文本。
 * @param maxChars 最大保留字符数。
 * @returns 脱敏且截断后的安全文本。
 */
function sanitizeAndBoundText(rawText: string, maxChars: number): string {
  const cleaned = security.maskInlineSecrets(rawText).trim();
  if (cleaned.length <= maxChars) return cleaned;

  return `${cleaned.slice(0, maxChars)}\n... [内容已按安全长度上限截断]`;
}

/**
 * 递归清洗结构化快照对象：剥离附件载荷与人员标识，并经 SEC-02 密钥脱敏。
 * @param value 任意 JSON 兼容快照值。
 * @param depth 当前递归深度。
 * @returns 可安全送入只读评审模型的快照副本。
 */
function sanitizeSnapshotValue(value: unknown, depth: number = 0): unknown {
  if (depth >= 12) return '[MaxDepth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeAndBoundText(value, MAX_SECTION_CHARS);
  if (typeof value === 'number' || typeof value === 'boolean') return value;

  if (Array.isArray(value)) {
    return value.slice(0, 200).map((entry) => sanitizeSnapshotValue(entry, depth + 1));
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') return String(value);
  if (typeof value !== 'object') return '[Function]';

  const sanitizedObj: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (checks.RESERVED_PROTO_KEYS.has(key)) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (STRIPPED_SNAPSHOT_KEYS.has(lowerKey)) {
      sanitizedObj[key] = '[STRIPPED]';
      continue;
    }
    if (security.isSensitiveKeyName(key)) {
      sanitizedObj[key] = '***';
      continue;
    }
    sanitizedObj[key] = sanitizeSnapshotValue(entry, depth + 1);
  }
  return security.maskSecretKeys(sanitizedObj);
}

/**
 * 解析并校验显式选择的评审角色列表（缺省回退 architect + security，未知角色抛出 400）。
 * @param rawPersonas 调用方传入的角色 ID 列表。
 * @returns 去重且经过校验的角色模板列表。
 */
function resolveSelectedPersonas(rawPersonas: readonly string[] | undefined): PersonaTemplate[] {
  if (rawPersonas === undefined || rawPersonas.length === 0) {
    return DEFAULT_PERSONA_IDS.map((id) => BUILTIN_PERSONA_MAP.get(id) as PersonaTemplate);
  }

  const selected: PersonaTemplate[] = [];
  const seenIds = new Set<string>();
  for (const rawId of rawPersonas) {
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      throw new PersonasError(400, 'BAD_INPUT', 'personas 数组元素必须为非空字符串');
    }
    const cleanId = rawId.trim().toLowerCase();
    const template = BUILTIN_PERSONA_MAP.get(cleanId);
    if (template === undefined) {
      throw new PersonasError(400, 'UNKNOWN_PERSONA', `不支持的评审角色：${rawId.trim()}`);
    }
    if (!seenIds.has(cleanId)) {
      seenIds.add(cleanId);
      selected.push(template);
    }
  }

  if (selected.length > MAX_PERSONAS_PER_REVIEW) {
    throw new PersonasError(
      400,
      'TOO_MANY_PERSONAS',
      `单次无状态评审最多支持 ${String(MAX_PERSONAS_PER_REVIEW)} 个角色`,
    );
  }
  return selected;
}

/**
 * 将已脱敏输入组装为发给评审模型的标准化只读提示词。
 * @param input 已校验的评审输入参数。
 * @param sanitizedSnapshot 脱敏剥离后的快照对象。
 * @returns 用户侧评审输入文本。
 */
function buildReviewUserPrompt(input: ReviewSnapshotInput, sanitizedSnapshot: unknown): string {
  const parts: string[] = [];
  if (typeof input.taskId === 'string' && input.taskId.trim().length > 0) {
    parts.push(`关联任务标识: ${input.taskId.trim()}`);
  }
  if (input.snapshotVersion !== undefined) {
    parts.push(`快照版本: ${String(input.snapshotVersion)}`);
  }
  if (typeof input.title === 'string' && input.title.trim().length > 0) {
    parts.push(`评审主题: ${sanitizeAndBoundText(input.title, 400)}`);
  }
  if (typeof input.question === 'string' && input.question.trim().length > 0) {
    parts.push(`重点审视问题:\n${sanitizeAndBoundText(input.question, 4_000)}`);
  }
  if (typeof input.summary === 'string' && input.summary.trim().length > 0) {
    parts.push(`任务与方案摘要:\n${sanitizeAndBoundText(input.summary, MAX_SECTION_CHARS)}`);
  }
  if (typeof input.codeDiff === 'string' && input.codeDiff.trim().length > 0) {
    parts.push(`代码变更摘要:\n${sanitizeAndBoundText(input.codeDiff, MAX_SECTION_CHARS)}`);
  }
  if (sanitizedSnapshot !== undefined) {
    let serialized = '';
    if (typeof sanitizedSnapshot === 'string') {
      serialized = sanitizedSnapshot;
    }
    if (typeof sanitizedSnapshot !== 'string') {
      serialized = JSON.stringify(sanitizedSnapshot, null, 2) ?? '';
    }
    if (serialized.trim().length > 0) {
      parts.push(`结构化快照内容（已脱敏）:\n${sanitizeAndBoundText(serialized, MAX_SECTION_CHARS)}`);
    }
  }
  return parts.join('\n\n');
}

/**
 * 归一化单条模型输出的评审结论字符串。
 * @param rawVerdict 原始 verdict 文本。
 * @returns 标准 PersonaVerdict 或 undefined。
 */
function normalizeVerdictText(rawVerdict: unknown): PersonaVerdict | undefined {
  if (typeof rawVerdict !== 'string') return undefined;

  const normalized = rawVerdict.trim().toUpperCase().replace(/[\s-]+/gu, '_');
  if (normalized === 'PASS') return 'PASS';

  if (normalized === 'PASS_WITH_WARNINGS' || normalized === 'WARNING' || normalized === 'WARNINGS') {
    return 'PASS_WITH_WARNINGS';
  }
  if (normalized === 'BLOCK' || normalized === 'REJECT' || normalized === 'FAIL') return 'BLOCK';

  return undefined;
}

/**
 * 归一化单条问题严重级别（默认 P1）。
 * @param rawSeverity 原始级别文本。
 * @returns P0 / P1 / P2。
 */
function normalizeSeverityText(rawSeverity: unknown): PersonaFindingSeverity {
  if (typeof rawSeverity !== 'string') return 'P1';

  const upper = rawSeverity.trim().toUpperCase();
  if (upper === 'P0' || upper === 'CRITICAL' || upper === 'BLOCKER') return 'P0';
  if (upper === 'P2' || upper === 'LOW' || upper === 'MINOR' || upper === 'INFO') return 'P2';

  return 'P1';
}

/**
 * 提取可选非空并脱敏的短字符串字段。
 * @param rawValue 原始字段值。
 * @param maxLen 最大长度上限。
 * @returns 清洗后的字符串或 undefined。
 */
function readOptionalFindingField(rawValue: unknown, maxLen: number): string | undefined {
  if (typeof rawValue !== 'string') return undefined;

  const cleaned = sanitizeAndBoundText(rawValue, maxLen);
  if (cleaned.length === 0) return undefined;

  return cleaned;
}

/**
 * 解析并清洗模型返回的 findings 清单。
 * @param rawFindings 原始 findings 字段。
 * @param personaId 当前评审角色 ID。
 * @returns 规范化后的 PersonaFinding 数组。
 */
function parseFindingsList(rawFindings: unknown, personaId: string): PersonaFinding[] {
  if (!Array.isArray(rawFindings)) return [];

  const result: PersonaFinding[] = [];
  for (const item of rawFindings.slice(0, 30)) {
    if (!checks.isRecord(item)) {
      continue;
    }
    const title = readOptionalFindingField(item.title, 300) ?? '评审关注点';
    const detail = readOptionalFindingField(item.detail ?? item.description ?? item.reason, 2_000) ?? title;
    const evidence = readOptionalFindingField(item.evidence ?? item.location, 600);
    const counterexample = readOptionalFindingField(item.counterexample, 1_000);
    const verifiableCondition = readOptionalFindingField(item.verifiableCondition ?? item.condition, 1_000);
    const recommendation = readOptionalFindingField(item.recommendation ?? item.fix, 1_000);

    const mutableFinding: MutablePersonaFinding = {
      personaId,
      severity: normalizeSeverityText(item.severity),
      title,
      detail,
    };
    if (evidence !== undefined) {
      mutableFinding.evidence = evidence;
    }
    if (counterexample !== undefined) {
      mutableFinding.counterexample = counterexample;
    }
    if (verifiableCondition !== undefined) {
      mutableFinding.verifiableCondition = verifiableCondition;
    }
    if (recommendation !== undefined) {
      mutableFinding.recommendation = recommendation;
    }
    result.push(mutableFinding);
  }
  return result;
}

/**
 * 从模型输出文本或结构化对象解析单角色判定、摘要与 findings 清单。
 * @param rawOutput 模型返回的原始文本或对象。
 * @param persona 当前评审角色模板。
 * @returns 解析后的判定、摘要、findings 与反共识建议。
 */
function parsePersonaModelOutput(
  rawOutput: PersonaModelRawPayload | string,
  persona: PersonaTemplate,
): ParsedPersonaOutput {
  let parsedObj: unknown = rawOutput;
  let rawText = '';
  if (typeof rawOutput === 'string') {
    rawText = rawOutput.trim();
    const startIdx = rawText.indexOf('{');
    const endIdx = rawText.lastIndexOf('}');
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        parsedObj = JSON.parse(rawText.slice(startIdx, endIdx + 1)) as unknown;
      } catch {
        parsedObj = undefined;
      }
    }
  }

  if (checks.isRecord(parsedObj)) {
    const findings = parseFindingsList(parsedObj.findings, persona.id);
    const hasP0 = findings.some((entry) => entry.severity === 'P0');
    let verdict = normalizeVerdictText(parsedObj.verdict);
    if (verdict === undefined) {
      if (hasP0) {
        verdict = 'BLOCK';
      }
      if (!hasP0 && findings.length > 0) {
        verdict = 'PASS_WITH_WARNINGS';
      }
      if (!hasP0 && findings.length === 0) {
        verdict = 'PASS';
      }
    }
    if (hasP0 && verdict === 'PASS') {
      verdict = 'BLOCK';
    }

    const summary =
      readOptionalFindingField(parsedObj.summary, 1_200) ?? `${persona.title}已完成独立评审。`;
    const counterAdvice = readOptionalFindingField(parsedObj.counterAdvice, 800);
    if (counterAdvice !== undefined) {
      return {
        verdict: verdict!,
        summary,
        findings,
        counterAdvice,
      };
    }
    return {
      verdict: verdict!,
      summary,
      findings,
    };
  }

  //G 无法解析结构化 JSON 时绝不误报 PASS，依据文本信号收敛为 BLOCK 或 PASS_WITH_WARNINGS。
  const safeText = sanitizeAndBoundText(rawText || '模型未返回结构化评审 JSON', 1_200);
  const looksBlocked = /\bBLOCK\b|阻断放行|阻断/iu.test(safeText);
  let fallbackVerdict: PersonaVerdict = 'PASS_WITH_WARNINGS';
  let severity: PersonaFindingSeverity = 'P1';
  if (looksBlocked) {
    fallbackVerdict = 'BLOCK';
    severity = 'P0';
  }
  return {
    verdict: fallbackVerdict,
    summary: safeText,
    findings: [
      {
        personaId: persona.id,
        severity,
        title: `${persona.title}返回了非结构化文本结论`,
        detail: safeText,
        verifiableCondition: '评审输出需包含可解析的 JSON 结构化判定与问题列表',
      },
    ],
  };
}

/**
 * 按 `<providerId>/<modelId>` 解析模型标识。
 * @param rawSpec 模型配置字符串。
 * @returns 拆解后的供应商与模型 ID；格式不匹配返回 undefined。
 */
function parseModelPair(rawSpec: string): { readonly providerId: string; readonly modelId: string } | undefined {
  const clean = rawSpec.trim();
  const slashIdx = clean.indexOf('/');
  if (slashIdx <= 0 || slashIdx === clean.length - 1) return undefined;

  return {
    providerId: clean.slice(0, slashIdx).trim(),
    modelId: clean.slice(slashIdx + 1).trim(),
  };
}

/**
 * 依据字符长度粗略估算 Token 数（仅在模型未返回真实 usage 时兜底）。
 * @param text 文本内容。
 * @returns 非负整数估算 Token 数。
 */
function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;

  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * 剥离模型错误消息中的潜在密钥文本并归类失败原因编码（不向外部泄露底层敏感栈）。
 * @param error 捕获到的异常对象。
 * @returns 脱敏失败分类编码与简明描述。
 */
function classifyExecutionFailure(error: unknown): { readonly category: string; readonly message: string } {
  const rawMessage = sessionHelpers.getErrorSummary(error);
  const safeMessage = sanitizeAndBoundText(rawMessage, 240);
  if (/abort|cancel/iu.test(rawMessage)) return { category: 'CANCELLED', message: '评审已被中止' };
  if (/timeout|timed?\s*out/iu.test(rawMessage)) return { category: 'TIMEOUT', message: '模型调用超时' };

  if (/401|403|unauthorized|invalid_api_key/iu.test(rawMessage)) {
    return { category: 'AUTH_ERROR', message: '模型供应商鉴权失败' };
  }
  if (/429|rate[_ ]limit/iu.test(rawMessage)) {
    return { category: 'RATE_LIMITED', message: '模型调用触发速率限制' };
  }
  return { category: 'MODEL_ERROR', message: safeMessage || '模型推理调用失败' };
}

/**
 * 解析输入中版本标识是否触发过期快照判定（支持字符串与数字比较）。
 * @param input 评审输入参数。
 * @returns 是否过期及归一化版本号字符串。
 */
function detectSnapshotStale(input: ReviewSnapshotInput): SnapshotStaleInfo {
  let snapshotVersion: string | undefined;
  if (input.snapshotVersion !== undefined && String(input.snapshotVersion).trim().length > 0) {
    snapshotVersion = String(input.snapshotVersion).trim();
  }
  if (snapshotVersion === undefined || input.currentVersion === undefined) {
    return { stale: false, snapshotVersion };
  }

  const currentVersionText = String(input.currentVersion).trim();
  if (currentVersionText.length === 0) return { stale: false, snapshotVersion };

  return {
    stale: snapshotVersion !== currentVersionText,
    snapshotVersion,
  };
}

/**
 * 安全构建附带可选 taskId 与 snapshotVersion 的评审结果对象。
 * @param base 基础结果字段。
 * @param taskId 可选关联任务 ID。
 * @param snapshotVersion 可选快照版本字符串。
 * @returns 规范化 PersonasReviewResult 对象。
 */
function finalizeReviewResult(
  base: Omit<PersonasReviewResult, 'taskId' | 'snapshotVersion'>,
  taskId: string | undefined,
  snapshotVersion: string | undefined,
): PersonasReviewResult {
  const resultObj: MutablePersonasReviewResult = {
    reviewId: base.reviewId,
    status: base.status,
    verdict: base.verdict,
    stale: base.stale,
    personas: base.personas,
    findings: base.findings,
    reviews: base.reviews,
    usage: base.usage,
    stateless: true,
    toolsCount: 0,
    generatedAt: base.generatedAt,
    durationMs: base.durationMs,
  };
  if (typeof taskId === 'string' && taskId.trim().length > 0) {
    resultObj.taskId = taskId.trim();
  }
  if (snapshotVersion !== undefined) {
    resultObj.snapshotVersion = snapshotVersion;
  }
  return resultObj;
}

/**
 * 无状态多角色独立评审服务（Cordis Service: personas）。
 */
export class PersonasService extends cordis.Service {
  private evaluator: PersonaModelEvaluator | undefined;                          /** 可选测试注入评估回调 */
  private readonly activeControllers = new Set<AbortController>();               /** 在途评审中止控制器集合 */
  private disposed = false;                                                      /** 服务卸载标志 */

  /**
   * 构造无状态独立评审服务并注册 HTTP 路由与卸载清理钩子。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'personas');
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 注入或清除自定义无状态模型评估回调（仅供离线单元测试隔离调用）。
   * @param evaluator 评估回调函数或 undefined。
   */
  setEvaluator(evaluator: PersonaModelEvaluator | undefined): void {
    this.evaluator = evaluator;
  }

  /**
   * 列出内置通用开源评审角色模板列表。
   * @returns 角色摘要数组。
   */
  listPersonas(): ReturnType<typeof listBuiltinPersonas> {
    return listBuiltinPersonas();
  }

  /**
   * 对传入快照/任务/代码摘要执行严格无状态多角色独立评审（单对象入参 `#783`）：
   * - 不创建持久化会话，不写数据库，不加载历史、记忆或写工具；
   * - 各角色相互独立执行（互不传递前置角色回答）。
   * @param input 评审快照与角色配置入参。
   * @returns 聚合判定结论、findings 清单与单角色明细。
   */
  async reviewSnapshot(input: ReviewSnapshotInput): Promise<PersonasReviewResult> {
    const startMs = Date.now();
    const reviewId = `rev_${crypto.randomBytes(6).toString('hex')}`;
    if (this.disposed) {
      throw new PersonasError(503, 'SERVICE_DISPOSED', '独立评审服务已停机');
    }

    const selectedPersonas = resolveSelectedPersonas(input.personas);
    const timeoutMs = this.resolveTimeoutMs(input.timeoutMs);
    let sanitizedSnapshot: unknown;
    if (input.snapshot !== undefined) {
      sanitizedSnapshot = sanitizeSnapshotValue(input.snapshot);
    }
    const userPrompt = buildReviewUserPrompt(input, sanitizedSnapshot);
    if (userPrompt.trim().length === 0) {
      throw new PersonasError(400, 'BAD_INPUT', '请提供非空的 snapshot、summary、codeDiff、title 或 question');
    }

    const staleInfo = detectSnapshotStale(input);
    const personaIds = selectedPersonas.map((item) => item.id);
    if (input.signal?.aborted === true) {
      return this.buildCancelledResult({
        reviewId,
        taskId: input.taskId,
        snapshotVersion: staleInfo.snapshotVersion,
        stale: staleInfo.stale,
        selectedPersonas,
        startMs,
      });
    }

    if (input.budgetTokens !== undefined && input.budgetTokens <= 0) {
      return this.buildBudgetSkippedResult({
        reviewId,
        taskId: input.taskId,
        snapshotVersion: staleInfo.snapshotVersion,
        stale: staleInfo.stale,
        selectedPersonas,
        startMs,
      });
    }

    //M 独立并行调度每个所选角色，各角色互不知晓彼此答案，彻底杜绝迎合锚定偏差。
    const rolePromises = selectedPersonas.map((persona, roleIndex) =>
      this.evaluateSinglePersona({
        persona,
        roleIndex,
        input,
        userPrompt,
        timeoutMs,
      }),
    );
    const roleReviews = await Promise.all(rolePromises);

    const allFindings: PersonaFinding[] = [];
    let totalIn = 0;
    let totalOut = 0;
    let totalTok = 0;
    let hasBlocked = false;
    let hasWarningsOrFailure = staleInfo.stale;
    let completedCount = 0;
    let cancelledCount = 0;

    for (const roleReview of roleReviews) {
      allFindings.push(...roleReview.findings);
      totalIn += roleReview.usage.inputTokens;
      totalOut += roleReview.usage.outputTokens;
      totalTok += roleReview.usage.totalTokens;
      if (roleReview.status === 'completed') {
        completedCount += 1;
      }
      if (roleReview.status === 'cancelled') {
        cancelledCount += 1;
      }
      if (roleReview.verdict === 'BLOCK') {
        hasBlocked = true;
      }
      if (roleReview.verdict === 'PASS_WITH_WARNINGS' || roleReview.status !== 'completed') {
        hasWarningsOrFailure = true;
      }
    }

    allFindings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

    let finalVerdict: PersonaVerdict = 'PASS';
    if (hasWarningsOrFailure) {
      finalVerdict = 'PASS_WITH_WARNINGS';
    }
    if (hasBlocked) {
      finalVerdict = 'BLOCK';
    }

    let finalStatus: PersonasReviewStatus = 'completed';
    if (completedCount < roleReviews.length) {
      finalStatus = 'partial';
    }
    if (cancelledCount === roleReviews.length && roleReviews.length > 0) {
      finalStatus = 'cancelled';
    }
    if (staleInfo.stale) {
      finalStatus = 'stale';
    }

    const result = finalizeReviewResult(
      {
        reviewId,
        status: finalStatus,
        verdict: finalVerdict,
        stale: staleInfo.stale,
        personas: personaIds,
        findings: allFindings,
        reviews: roleReviews,
        usage: {
          inputTokens: totalIn,
          outputTokens: totalOut,
          totalTokens: totalTok,
        },
        stateless: true,
        toolsCount: 0,
        generatedAt: Date.now(),
        durationMs: Math.max(0, Date.now() - startMs),
      },
      input.taskId,
      staleInfo.snapshotVersion,
    );

    this.ctx.emit('personas/reviewed', result);
    return result;
  }

  /**
   * 停机卸载时中止所有仍在执行的无状态评审请求。
   */
  dispose(): void {
    this.disposed = true;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  /**
   * 校验并返回有效的单角色调用超时毫秒数。
   * @param rawTimeoutMs 可选调用方传入超时参数。
   * @returns 校验后的正整数毫秒数。
   */
  private resolveTimeoutMs(rawTimeoutMs: number | undefined): number {
    if (rawTimeoutMs === undefined) return DEFAULT_PERSONA_TIMEOUT_MS;

    if (!Number.isFinite(rawTimeoutMs) || rawTimeoutMs <= 0) {
      throw new PersonasError(400, 'BAD_INPUT', 'timeoutMs 必须为正数毫秒');
    }
    return Math.min(120_000, Math.floor(rawTimeoutMs));
  }

  /**
   * 为指定角色解析要使用的模型标识（优先按角色下标匹配 models 异构列表，其次 input.model，最后选取可用健康模型）。
   * @param input 评审输入参数。
   * @param roleIndex 当前角色在列表中的下标。
   * @returns 候选 `<providerId>/<modelId>` 标识或空串。
   */
  private resolveModelForPersona(input: ReviewSnapshotInput, roleIndex: number): string {
    const rawModels: unknown = input.models;
    if (Array.isArray(rawModels) && rawModels.length > 0) {
      const modelCandidates = rawModels as readonly unknown[];
      const candidate = modelCandidates[roleIndex % modelCandidates.length];
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
    }
    if (typeof input.model === 'string' && input.model.trim().length > 0) return input.model.trim();

    const modelPiSvc = this.ctx.get('modelPi');
    if (modelPiSvc !== undefined) {
      const healthSnap = modelPiSvc.getModelHealthSnapshot();
      const cooldownSet = new Set(
        healthSnap.models.filter((entry) => entry.state === 'cooldown').map((entry) => entry.model),
      );
      const statuses = modelPiSvc.getProviderStatus();
      for (const provider of statuses) {
        if (provider.state !== 'ok' || provider.models.length === 0) {
          continue;
        }
        for (const mId of provider.models) {
          const fullSpec = `${provider.id}/${mId}`;
          if (!cooldownSet.has(fullSpec)) return fullSpec;
        }
      }
      for (const provider of statuses) {
        if (provider.state === 'ok' && provider.models.length > 0) {
          return `${provider.id}/${provider.models[0]}`;
        }
      }
    }
    return '';
  }

  /**
   * 在独立超时与外部中止控制下执行单个角色的纯无状态评审（绝对零写工具、零会话落库）。
   * @param params 角色调度参数。
   * @returns 单角色独立评审结果。
   */
  private async evaluateSinglePersona(params: EvaluateSinglePersonaParams): Promise<PersonaRoleReview> {
    const startedAt = Date.now();
    const targetModel = this.resolveModelForPersona(params.input, params.roleIndex);
    const modelPiSvc = this.ctx.get('modelPi');
    const chatCarrier = modelPiSvc as ModelPiWithOptionalChat | undefined;
    const hasCustomChat = chatCarrier !== undefined && typeof chatCarrier.chat === 'function';

    if (this.evaluator === undefined && !hasCustomChat && !this.canInvokeModelPiDirect(modelPiSvc, targetModel)) {
      return {
        personaId: params.persona.id,
        personaTitle: params.persona.title,
        model: targetModel || 'unconfigured',
        status: 'skipped',
        verdict: 'PASS_WITH_WARNINGS',
        summary: `${params.persona.title}已跳过：当前未就绪可用的只读评审模型。`,
        findings: [],
        errorCategory: 'NO_AVAILABLE_MODEL',
        durationMs: Math.max(0, Date.now() - startedAt),
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onParentAbort = (): void => {
      controller.abort();
    };
    params.input.signal?.addEventListener('abort', onParentAbort, { once: true });

    const timeoutPromise = new Promise<'__timeout__'>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve('__timeout__');
      }, params.timeoutMs);
      timer.unref();
    });

    const callPromise = this.invokeStatelessModel({
      persona: params.persona,
      modelSpec: targetModel,
      modelPiSvc,
      userPrompt: params.userPrompt,
      signal: controller.signal,
    }).then(
      (okOut) => ({ ok: true as const, value: okOut }),
      (err: unknown) => ({ ok: false as const, error: err }),
    );

    try {
      const winner = await Promise.race([callPromise, timeoutPromise]);
      const elapsedMs = Math.max(0, Date.now() - startedAt);

      if (winner === '__timeout__' || timedOut) {
        return {
          personaId: params.persona.id,
          personaTitle: params.persona.title,
          model: targetModel || 'evaluator',
          status: 'timed_out',
          verdict: 'PASS_WITH_WARNINGS',
          summary: `${params.persona.title}模型调用超时（>${String(params.timeoutMs)}ms），本角色结论暂缺。`,
          findings: [],
          errorCategory: 'TIMEOUT',
          durationMs: elapsedMs,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        };
      }

      if (params.input.signal?.aborted === true || this.disposed) {
        return {
          personaId: params.persona.id,
          personaTitle: params.persona.title,
          model: targetModel || 'evaluator',
          status: 'cancelled',
          verdict: 'PASS_WITH_WARNINGS',
          summary: `${params.persona.title}评审已取消。`,
          findings: [],
          errorCategory: 'CANCELLED',
          durationMs: elapsedMs,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        };
      }

      if (!winner.ok) {
        const failure = classifyExecutionFailure(winner.error);
        let roleStatus: PersonaRoleStatus = 'failed';
        if (failure.category === 'TIMEOUT') {
          roleStatus = 'timed_out';
        }
        if (failure.category === 'CANCELLED') {
          roleStatus = 'cancelled';
        }
        return {
          personaId: params.persona.id,
          personaTitle: params.persona.title,
          model: targetModel || 'evaluator',
          status: roleStatus,
          verdict: 'PASS_WITH_WARNINGS',
          summary: `${params.persona.title}调用失败：${failure.message}`,
          findings: [],
          errorCategory: failure.category,
          durationMs: elapsedMs,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        };
      }

      const parsed = parsePersonaModelOutput(winner.value.rawOutput, params.persona);
      const roleOut: MutablePersonaRoleReview = {
        personaId: params.persona.id,
        personaTitle: params.persona.title,
        model: winner.value.modelUsed,
        status: 'completed',
        verdict: parsed.verdict,
        summary: parsed.summary,
        findings: parsed.findings,
        durationMs: elapsedMs,
        usage: winner.value.usage,
      };
      if (parsed.counterAdvice !== undefined) {
        roleOut.counterAdvice = parsed.counterAdvice;
      }
      return roleOut;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      params.input.signal?.removeEventListener('abort', onParentAbort);
      this.activeControllers.delete(controller);
    }
  }

  /**
   * 判断 modelPi 是否具备直接无状态调用指定模型的能力。
   * @param modelPiSvc 可选 ModelPi 服务实例。
   * @param modelSpec 目标模型标识（provider/modelId）。
   * @returns 可直调返回 true。
   */
  private canInvokeModelPiDirect(modelPiSvc: ModelPiService | undefined, modelSpec: string): boolean {
    if (modelPiSvc === undefined || modelSpec.length === 0) return false;

    const pair = parseModelPair(modelSpec);
    if (pair === undefined) return false;

    const piModel = modelPiSvc.models.getModel(pair.providerId, pair.modelId);
    if (piModel !== undefined) return true;

    return modelPiSvc.getProviderStatus().some((item) => item.id === pair.providerId && item.state === 'ok');
  }

  /**
   * 执行单次纯无状态模型调用（剥离全部工具 `tools: []`，零 session 创建、零写库）。
   * @param params 调用参数对象。
   * @returns 原始模型输出、实际模型名与 Token 用量。
   */
  private async invokeStatelessModel(params: InvokeStatelessModelParams): Promise<InvokeStatelessModelOutput> {
    if (this.evaluator !== undefined) {
      const evalOut = await this.evaluator({
        persona: params.persona,
        model: params.modelSpec || 'evaluator',
        systemPrompt: params.persona.systemPrompt,
        userPrompt: params.userPrompt,
        tools: [],
        signal: params.signal,
      });
      const evalUsage = this.extractEvaluatorUsage(evalOut, params.persona.systemPrompt, params.userPrompt);
      return {
        rawOutput: evalOut,
        modelUsed: params.modelSpec || 'evaluator',
        usage: evalUsage,
      };
    }

    //M 若 modelPi 上存在显式 chat 方法则优先直调（剥离工具且绝不落库会话）。
    const chatCarrier = params.modelPiSvc as ModelPiWithOptionalChat | undefined;
    if (chatCarrier !== undefined && typeof chatCarrier.chat === 'function') {
      const chatOut = await chatCarrier.chat({
        model: params.modelSpec || undefined,
        systemPrompt: params.persona.systemPrompt,
        prompt: params.userPrompt,
        tools: [],
        signal: params.signal,
      });
      const chatUsage = this.extractEvaluatorUsage(chatOut, params.persona.systemPrompt, params.userPrompt);
      return {
        rawOutput: chatOut,
        modelUsed: params.modelSpec || 'modelPi.chat',
        usage: chatUsage,
      };
    }

    const modelPiSvc = params.modelPiSvc;
    const pair = parseModelPair(params.modelSpec);
    if (modelPiSvc === undefined || pair === undefined) {
      throw new PersonasError(503, 'NO_AVAILABLE_MODEL', 'modelPi 服务或目标模型未就绪');
    }

    const resourcesSvc = this.ctx.get('resources');
    const providerCfg = resourcesSvc?.config?.providers?.[pair.providerId];
    let piModel = modelPiSvc.models.getModel(pair.providerId, pair.modelId);
    if (piModel === undefined && providerCfg !== undefined) {
      piModel = {
        id: pair.modelId,
        name: pair.modelId,
        api: providerCfg.api,
        provider: pair.providerId,
        baseUrl: providerCfg.baseUrl,
        input: ['text'],
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    }
    if (piModel === undefined) {
      throw new PersonasError(400, 'MODEL_NOT_FOUND', `未找到可用模型：${params.modelSpec}`);
    }

    //M 严格剥离全部工具（tools: []）并以纯内存 Context 直连 modelPi.models.completeSimple。
    const piContext: piAi.Context = {
      systemPrompt: params.persona.systemPrompt,
      messages: [
        {
          role: 'user',
          content: params.userPrompt,
          timestamp: Date.now(),
        },
      ],
      tools: [],
    };
    const streamOptions: piAi.SimpleStreamOptions = {
      signal: params.signal,
    };
    if (providerCfg !== undefined) {
      streamOptions.apiKey = providerCfg.apiKey;
      const proxyPolicy = netProxy.resolveProviderProxyPolicy({
        rawProxy: providerCfg.proxy,
        providerId: providerCfg.id,
      });
      const providerFetch = netProxy.createProviderFetch({ policy: proxyPolicy });
      if (providerFetch !== undefined) {
        streamOptions.fetch = providerFetch;
      }
      if (providerCfg.api === 'openai-codex-responses' && proxyPolicy.mode !== 'inherit') {
        streamOptions.transport = 'sse';
      }
    }

    const assistant = await modelPiSvc.models.completeSimple(piModel, piContext, streamOptions);
    if (assistant.stopReason === 'aborted') {
      throw new Error(assistant.errorMessage ?? '模型调用已中止（aborted）');
    }
    if (assistant.stopReason === 'error') {
      throw new Error(assistant.errorMessage ?? '模型调用失败（error）');
    }

    const textParts: string[] = [];
    for (const block of assistant.content) {
      if (block.type === 'text') {
        textParts.push(block.text);
      }
    }
    const rawText = textParts.join('');
    const usage = this.extractAssistantUsage(assistant, params.persona.systemPrompt, params.userPrompt, rawText);
    return {
      rawOutput: rawText,
      modelUsed: params.modelSpec,
      usage,
    };
  }

  /**
   * 从上游 AssistantMessage 或字符长度计算单角色 Token 用量统计。
   * @param assistant pi-ai 助手消息对象。
   * @param systemPrompt 系统提示词。
   * @param userPrompt 用户提示词。
   * @param replyText 模型返回正文。
   * @returns 归一化 Token 用量明细。
   */
  private extractAssistantUsage(
    assistant: piAi.AssistantMessage,
    systemPrompt: string,
    userPrompt: string,
    replyText: string,
  ): PersonaTokenUsage {
    const rawUsage = assistant.usage;
    const hasUpstream = rawUsage.input > 0 || rawUsage.output > 0 || rawUsage.totalTokens > 0;
    if (hasUpstream) {
      const inputTokens = Math.max(0, rawUsage.input);
      const outputTokens = Math.max(0, rawUsage.output);
      let totalTokens = inputTokens + outputTokens;
      if (rawUsage.totalTokens > 0) {
        totalTokens = rawUsage.totalTokens;
      }
      return { inputTokens, outputTokens, totalTokens };
    }

    const inputTokens = estimateTextTokens(systemPrompt) + estimateTextTokens(userPrompt);
    const outputTokens = estimateTextTokens(replyText);
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  /**
   * 从自定义 evaluator / chat 回调返回中提取 Token 用量（缺失时按字符长度估算）。
   * @param rawOutput 回调原始返回对象或字符串。
   * @param systemPrompt 系统提示词。
   * @param userPrompt 用户提示词。
   * @returns 归一化 Token 用量明细。
   */
  private extractEvaluatorUsage(
    rawOutput: PersonaModelRawPayload | string,
    systemPrompt: string,
    userPrompt: string,
  ): PersonaTokenUsage {
    if (checks.isRecord(rawOutput) && checks.isRecord(rawOutput.usage)) {
      let inTok = 0;
      if (typeof rawOutput.usage.inputTokens === 'number') {
        inTok = Math.max(0, rawOutput.usage.inputTokens);
      }
      let outTok = 0;
      if (typeof rawOutput.usage.outputTokens === 'number') {
        outTok = Math.max(0, rawOutput.usage.outputTokens);
      }
      let totalTok = inTok + outTok;
      if (typeof rawOutput.usage.totalTokens === 'number' && rawOutput.usage.totalTokens > 0) {
        totalTok = rawOutput.usage.totalTokens;
      }
      if (totalTok > 0) return { inputTokens: inTok, outputTokens: outTok, totalTokens: totalTok };
    }

    const inputTokens = estimateTextTokens(systemPrompt) + estimateTextTokens(userPrompt);
    let outputText = '';
    if (typeof rawOutput === 'string') {
      outputText = rawOutput;
    }
    if (typeof rawOutput !== 'string') {
      outputText = JSON.stringify(rawOutput) ?? '';
    }
    const outputTokens = estimateTextTokens(outputText);
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  /**
   * 构造外部信号已提前触发时的取消结果（零模型调用）。
   * @param params 基础上下文参数。
   * @returns 状态为 cancelled 的评审结果。
   */
  private buildCancelledResult(params: BuildFallbackResultParams): PersonasReviewResult {
    const reviews: PersonaRoleReview[] = params.selectedPersonas.map((persona) => ({
      personaId: persona.id,
      personaTitle: persona.title,
      model: 'cancelled',
      status: 'cancelled',
      verdict: 'PASS_WITH_WARNINGS',
      summary: `${persona.title}评审已被请求信号取消。`,
      findings: [],
      errorCategory: 'CANCELLED',
      durationMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }));
    return finalizeReviewResult(
      {
        reviewId: params.reviewId,
        status: 'cancelled',
        verdict: 'PASS_WITH_WARNINGS',
        stale: params.stale,
        personas: params.selectedPersonas.map((item) => item.id),
        findings: [],
        reviews,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        stateless: true,
        toolsCount: 0,
        generatedAt: Date.now(),
        durationMs: Math.max(0, Date.now() - params.startMs),
      },
      params.taskId,
      params.snapshotVersion,
    );
  }

  /**
   * 构造无可用预算时的跳过结果（零模型调用，不假称通过）。
   * @param params 基础上下文参数。
   * @returns 状态为 partial 且角色标为 skipped 的评审结果。
   */
  private buildBudgetSkippedResult(params: BuildFallbackResultParams): PersonasReviewResult {
    const reviews: PersonaRoleReview[] = params.selectedPersonas.map((persona) => ({
      personaId: persona.id,
      personaTitle: persona.title,
      model: 'skipped',
      status: 'skipped',
      verdict: 'PASS_WITH_WARNINGS',
      summary: `${persona.title}已跳过：可用 Token 预算不足。`,
      findings: [],
      errorCategory: 'BUDGET_EXHAUSTED',
      durationMs: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }));
    let finalStatus: PersonasReviewStatus = 'partial';
    if (params.stale) {
      finalStatus = 'stale';
    }
    return finalizeReviewResult(
      {
        reviewId: params.reviewId,
        status: finalStatus,
        verdict: 'PASS_WITH_WARNINGS',
        stale: params.stale,
        personas: params.selectedPersonas.map((item) => item.id),
        findings: [],
        reviews,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        stateless: true,
        toolsCount: 0,
        generatedAt: Date.now(),
        durationMs: Math.max(0, Date.now() - params.startMs),
      },
      params.taskId,
      params.snapshotVersion,
    );
  }

  /**
   * 注册受 SEC-01 保护的无状态评审 HTTP 接口（GET /api/personas 与 POST /api/personas/review）。
   * @param server JimuHttpServer 实例。
   */
  private registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/personas：列出内置通用评审角色列表（受 SEC-01 requireVerified 保护，拒绝 guest 与 worker_relay）。
    app.get('/api/personas', async (req) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'guest' || requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, '当前角色无权访问角色评审配置');
      }
      return {
        ok: true,
        personas: this.listPersonas(),
      };
    });

    //M 2. POST /api/personas/review：严格无状态独立多角色评审（受 requireVerified 保护且拒绝 guest / worker_relay）。
    app.post('/api/personas/review', { bodyLimit: PERSONAS_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      if (requestAuth.role === 'guest' || requestAuth.role === 'worker_relay') {
        throw new security.SecurityError('SEC-01', 403, '当前角色无权发起独立多角色评审');
      }

      const rawBody = req.body;
      if (!checks.isRecord(rawBody)) {
        await reply.code(400).send({
          ok: false,
          code: 'BAD_INPUT',
          error: '请求体必须为 JSON 对象',
        });
        return;
      }

      if (rawBody.personas !== undefined && !Array.isArray(rawBody.personas)) {
        await reply.code(400).send({
          ok: false,
          code: 'BAD_INPUT',
          error: 'personas 字段必须为字符串数组',
        });
        return;
      }
      if (rawBody.models !== undefined && !Array.isArray(rawBody.models)) {
        await reply.code(400).send({
          ok: false,
          code: 'BAD_INPUT',
          error: 'models 字段必须为字符串数组',
        });
        return;
      }

      const reviewInput = extractReviewRequestInput(rawBody);
      try {
        const result = await this.reviewSnapshot(reviewInput);
        await reply.code(200).send({
          ok: true,
          ...result,
        });
      } catch (err: unknown) {
        if (err instanceof security.SecurityError) {
          throw err;
        }
        if (err instanceof PersonasError) {
          await reply.code(err.statusCode).send({
            ok: false,
            code: err.code,
            error: err.message,
          });
          return;
        }
        await reply.code(500).send({
          ok: false,
          code: 'PERSONAS_INTERNAL_ERROR',
          error: sanitizeAndBoundText(sessionHelpers.getErrorSummary(err), 240),
        });
      }
    });
  }
}

/**
 * 从已验证为 JSON 对象的 HTTP 请求体提取 `ReviewSnapshotInput` 字段。
 * @param rawBody 请求体对象。
 * @returns 结构化评审输入。
 */
function extractReviewRequestInput(rawBody: Record<string, unknown>): ReviewSnapshotInput {
  const input: MutableReviewSnapshotInput = {};

  if (typeof rawBody.taskId === 'string') {
    input.taskId = rawBody.taskId;
  }
  if (typeof rawBody.snapshotVersion === 'string' || typeof rawBody.snapshotVersion === 'number') {
    input.snapshotVersion = rawBody.snapshotVersion;
  }
  if (typeof rawBody.currentVersion === 'string' || typeof rawBody.currentVersion === 'number') {
    input.currentVersion = rawBody.currentVersion;
  }
  if (typeof rawBody.title === 'string') {
    input.title = rawBody.title;
  }
  if (rawBody.snapshot !== undefined) {
    input.snapshot = rawBody.snapshot;
  }
  if (typeof rawBody.summary === 'string') {
    input.summary = rawBody.summary;
  }
  if (typeof rawBody.codeDiff === 'string') {
    input.codeDiff = rawBody.codeDiff;
  }
  if (typeof rawBody.question === 'string') {
    input.question = rawBody.question;
  }
  if (Array.isArray(rawBody.personas)) {
    input.personas = rawBody.personas as string[];
  }
  if (typeof rawBody.model === 'string') {
    input.model = rawBody.model;
  }
  if (Array.isArray(rawBody.models)) {
    input.models = rawBody.models as string[];
  }
  if (typeof rawBody.timeoutMs === 'number') {
    input.timeoutMs = rawBody.timeoutMs;
  }
  if (typeof rawBody.budgetTokens === 'number') {
    input.budgetTokens = rawBody.budgetTokens;
  }
  return input;
}

/**
 * 幂等挂载 personas 无状态独立评审服务（已挂载时直接返回）。
 * @param input 包含 Cordis 上下文与可选配置的挂载参数对象。
 */
export function mountPersonas(input: MountPersonasInput): void {
  if (input.ctx.get('personas') !== undefined) return;

  new PersonasService(input.ctx);
}
