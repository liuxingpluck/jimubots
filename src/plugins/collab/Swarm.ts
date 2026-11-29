/**
 * 后台蜂群协同与零 Token 巡检插件（Cordis Service: swarm）：
 * 1. `maxDepth = 1` 硬拦截：仅允许前台会话（kind === 'front'）派生后台蜂群（kind === 'background'），严禁后台套娃；
 * 2. 工作区读写锁：`readonly` 支持多任务并发共享，`write` 与任何 `readonly`/`write` 互斥（冲突抛 409 并清理锁）；
 * 3. `swarm_batches` + `swarm_members` 持久化汇合栅栏表（严守 `#762` schema_version v1）与 `waitBatch` 汇合等待；
 * 4. 级联中止：`abortBatch` 或父会话中止信号触发时立即中止全部在途后台子会话并释放工作区锁，零孤儿任务；
 * 5. 零 Token 周期巡检（`runPatrolTick`）：纯代码调用 `ctx.tasks?.findDuePatrolCandidates` 预筛，空队列 0 模型调用，
 *    仅命中到期 `executor === 'bot'` 且 `patrol === 'auto'` 任务时认领并拉起独立后台会话执行，绝不污染前台聊天窗口。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { FastifyReply } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type { ChatRequest, Session, SessionMessage } from '../../Sessions.ts';
import type { Tools } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import * as botsSchema from '../agent-core/BotsSchema.ts';
import type { BotsService, ThinkingEffort } from '../agent-core/Bots.ts';
import type { TaskRecord } from '../ctlist/Tasks.ts';
import * as schema from './SwarmSchema.ts';
import type {
  SwarmBatchRow,
  SwarmBatchStatus,
  SwarmLockMode,
  SwarmMemberRow,
  SwarmMemberStatus,
} from './SwarmSchema.ts';

export {
  SWARM_BATCH_STATUSES,
  SWARM_LATEST_DDL,
  SWARM_LOCK_MODES,
  SWARM_MEMBER_STATUSES,
  SWARM_SCHEMA_COMPONENT,
  SWARM_SCHEMA_VERSION,
  swarmBatches,
  swarmBatchesMysql,
  swarmBatchesTable,
  swarmMembers,
  swarmMembersMysql,
  swarmMembersTable,
} from './SwarmSchema.ts';
export type {
  SwarmBatchRow,
  SwarmBatchStatus,
  SwarmLockMode,
  SwarmMemberRow,
  SwarmMemberStatus,
} from './SwarmSchema.ts';

/** 单批次默认允许派生的最大子任务工人数量。 */
export const DEFAULT_MAX_WORKERS_PER_BATCH = 32;

/** 巡检与分叉继承源会话最近消息的默认条数上限。 */
const DEFAULT_FORK_MESSAGES_LIMIT = 100;

/** 默认的思考强度合法集合（含别名 max 规整）。 */
const THINKING_EFFORT_MAP: Readonly<Record<string, ThinkingEffort>> = {
  minimal: 'minimal',    /** 极简思考强度 */
  low: 'low',            /** 低思考强度 */
  medium: 'medium',      /** 中等思考强度 */
  high: 'high',          /** 高思考强度 */
  xhigh: 'xhigh',        /** 极高深度思考 */
  max: 'xhigh',          /** max 别名映射为 xhigh */
};

/** 合法批次状态集合。 */
const VALID_BATCH_STATUS_SET = new Set<string>(schema.SWARM_BATCH_STATUSES);

/** 合法子成员状态集合。 */
const VALID_MEMBER_STATUS_SET = new Set<string>(schema.SWARM_MEMBER_STATUSES);

/** 合法锁模式集合。 */
const VALID_LOCK_MODE_SET = new Set<string>(schema.SWARM_LOCK_MODES);

declare module 'cordis' {
  interface Context {
    swarm: SwarmService;  /** 后台蜂群协同与零 Token 巡检调度服务 */
  }
  interface Events {
    'swarm/batch-started'(batch: SwarmBatchRecord): void;         /** 蜂群批次启动事件 */
    'swarm/batch-completed'(batch: SwarmBatchRecord): void;       /** 蜂群批次全部完成事件 */
    'swarm/batch-aborted'(batch: SwarmBatchRecord): void;         /** 蜂群批次级联中止事件 */
    'swarm/patrol-dispatched'(item: PatrolDispatchItem): void;    /** 零 Token 巡检命中并派发执行事件 */
  }
}

/** 蜂群子任务执行上下文（供自定义 executor 或默认后台会话执行）。 */
export interface SwarmWorkerExecutionContext {
  readonly batchId: string;              /** 所属蜂群批次 ID */
  readonly memberId: string;             /** 当前子成员唯一 ID */
  readonly workerName: string;           /** 子任务工人角色名称 */
  readonly botId: string;                /** 分配执行的机器人 ID */
  readonly workspace: string;            /** 绑定的授权工作区名称 */
  readonly lockMode: SwarmLockMode;      /** 生效的工作区锁模式（readonly | write） */
  readonly childSessionId: string;       /** 派生出的后台子会话 ID */
  readonly originSessionId: string;      /** 分叉溯源最初源会话 ID */
  readonly forkFromNodeId: string;       /** 分叉锚点 turnNodeId */
  readonly taskId: string | null;        /** 可选关联任务 ID（可空） */
  readonly prompt: string;               /** 派发给后台子会话的执行提示词 */
  readonly signal: AbortSignal;          /** 级联中止控制信号 */
}

/** 蜂群子任务自定义执行回调返回值。 */
export interface SwarmWorkerExecutionResult {
  readonly reply: string;                 /** 子任务最终结果文本 */
  readonly status?: 'done' | 'failed';    /** 可选显式终态（默认 done） */
  readonly error?: string;                /** 可选失败摘要说明 */
}

/** 蜂群子任务自定义执行回调函数签名。 */
export type SwarmWorkerExecutor = (
  execCtx: SwarmWorkerExecutionContext,
) => Promise<SwarmWorkerExecutionResult | string> | SwarmWorkerExecutionResult | string;

/** swarm 插件可选挂载配置参数。 */
export interface SwarmPluginConfig {
  readonly patrolIntervalMs?: number;               /** 可选自动巡检定时器间隔毫秒数（默认 0 关闭） */
  readonly defaultWaitTimeoutMs?: number;           /** 可选 waitBatch 默认超时毫秒数 */
  readonly patrolWorkspace?: string;                /** 可选周期巡检限定工作区名称 */
  readonly patrolBotId?: string;                    /** 可选周期巡检默认执行机器人 ID */
  readonly maxWorkersPerBatch?: number;             /** 可选单批次最大子任务数上限 */
  readonly workerExecutor?: SwarmWorkerExecutor;    /** 可选自定义子任务执行回调 */
}

/** 工作区读写锁冲突明细项（409 响应附带）。 */
export interface WorkspaceLockConflictDetail {
  readonly workspace: string;               /** 发生冲突的工作区名称 */
  readonly requestedMode: SwarmLockMode;    /** 请求获取的锁模式 */
  readonly holderBatchId: string;           /** 当前持锁批次 ID */
  readonly holderMemberId: string;          /** 当前持锁子成员 ID */
  readonly holderWorkerName: string;        /** 当前持锁工人角色名称 */
  readonly holderMode: SwarmLockMode;       /** 当前已持有的锁模式 */
}

/** 工作区锁生命周期状态（held 持有中 / draining 中止排空中）。 */
export type WorkspaceLockState = 'held' | 'draining';

/** 活跃工作区读写锁快照条目。 */
export interface WorkspaceLockSnapshot {
  readonly lockId: string;                    /** 锁条目唯一 ID */
  readonly generation?: number;               /** 锁所有权单调递增代次 */
  readonly workspace: string;                 /** 锁定的工作区名称 */
  readonly lockMode: SwarmLockMode;           /** 锁模式（readonly | write） */
  readonly lockState?: WorkspaceLockState;    /** 锁生命周期状态（held / draining） */
  readonly batchId: string;                   /** 所属蜂群批次 ID */
  readonly memberId: string;                  /** 所属蜂群子成员 ID */
  readonly workerName: string;                /** 子任务角色名称 */
  readonly childSessionId: string;            /** 关联后台子会话 ID */
  readonly acquiredAt: number;                /** 获取锁的毫秒时间戳 */
}

/** 对外暴露的蜂群子成员只读记录快照。 */
export interface SwarmMemberRecord {
  readonly id: string;                   /** 子成员主键 ID */
  readonly batchId: string;              /** 所属批次 ID */
  readonly workerName: string;           /** 子任务工人角色名称 */
  readonly botId: string;                /** 执行任务的机器人配置 ID */
  readonly workspace: string;            /** 绑定的授权工作区名称 */
  readonly lockMode: SwarmLockMode;      /** 工作区锁模式（readonly | write） */
  readonly childSessionId: string;       /** 派生出的后台子会话 ID */
  readonly taskId: string | null;        /** 可选关联任务 ID（可空） */
  readonly status: SwarmMemberStatus;    /** 子成员状态 */
  readonly reply: string;                /** 子成员执行结果文本 */
  readonly error: string;                /** 子成员失败或中止说明 */
  readonly createdAt: number;            /** 创建毫秒时间戳 */
  readonly updatedAt: number;            /** 更新毫秒时间戳 */
}

/** 对外暴露的蜂群批次汇总栅栏只读快照。 */
export interface SwarmBatchRecord {
  readonly id: string;                               /** 批次主键 ID */
  readonly parentSessionId: string;                  /** 发起派生的前台父会话 ID */
  readonly originSessionId: string;                  /** 分叉溯源最初源会话 ID */
  readonly forkFromNodeId: string;                   /** 分叉锚点 turnNodeId */
  readonly status: SwarmBatchStatus;                 /** 批次状态（running | done | aborted | failed） */
  readonly totalWorkers: number;                     /** 子成员总数 */
  readonly completedWorkers: number;                 /** 已成功完成子成员数 */
  readonly failedWorkers: number;                    /** 失败或被中止子成员数 */
  readonly summary: string;                          /** 批次聚合结果摘要 */
  readonly members: readonly SwarmMemberRecord[];    /** 批次全部子成员明细列表 */
  readonly createdAt: number;                        /** 创建毫秒时间戳 */
  readonly updatedAt: number;                        /** 更新毫秒时间戳 */
  readonly finishedAt: number | null;                /** 结束毫秒时间戳（进行中为 null） */
}

/** 单个蜂群子任务工人定义（spawnBatch 入参成员）。 */
export interface SpawnSwarmWorkerInput {
  readonly workerName?: string;                /** 子任务工人角色名称（缺省按序号生成） */
  readonly name?: string;                      /** workerName 兼容别名 */
  readonly botId?: string;                     /** 可选指定机器人 ID 或名称（缺省沿用父会话机器人） */
  readonly workspace?: string;                 /** 可选绑定工作区名称（缺省沿用父会话或机器人工作区） */
  readonly lockMode?: SwarmLockMode;           /** 工作区读写锁模式（readonly / write，默认 readonly） */
  readonly prompt?: string;                    /** 派发给后台子会话的执行提示词 */
  readonly brief?: string;                     /** 可选前置任务简报（缺省复用 prompt） */
  readonly taskId?: string | null;             /** 可选关联任务 ID */
  readonly thinkingEffort?: ThinkingEffort;    /** 可选后台思考强度（默认 high） */
  readonly executor?: SwarmWorkerExecutor;     /** 可选当前工人专属执行回调 */
}

/** `spawnBatch` 单对象入参（遵循 `#783` 规范）。 */
export interface SpawnSwarmBatchInput {
  readonly parentSessionId: string;                      /** 发起派生的前台父会话 ID（后台会话硬禁止再派生） */
  readonly forkFromNodeId?: string;                      /** 可选分叉锚点 turnNodeId（省略取父会话最新节点） */
  readonly workers: readonly SpawnSwarmWorkerInput[];    /** 并发派生的后台子任务工人清单 */
  readonly maxMessages?: number;                         /** 可选分叉携带父会话最近消息条数上限（默认 100） */
  readonly signal?: AbortSignal;                         /** 可选父级中止控制信号（触发即级联中止全批次） */
  readonly executor?: SwarmWorkerExecutor;               /** 可选批次级自定义执行回调 */
}

/** `waitBatch` 单对象入参（遵循 `#783` 规范）。 */
export interface WaitSwarmBatchInput {
  readonly batchId: string;         /** 待等待汇合的蜂群批次 ID */
  readonly timeoutMs?: number;      /** 可选最大等待超时毫秒数（超时返回当前快照） */
}

/** `waitBatch` 返回结果快照（含超时与完成状态标记）。 */
export interface WaitSwarmBatchResult extends SwarmBatchRecord {
  readonly timedOut: boolean;       /** 本次等待是否因超时而返回当前快照 */
  readonly completed: boolean;      /** 批次是否已进入终态（done / aborted / failed） */
}

/** `getBatch` 单对象入参（遵循 `#783` 规范）。 */
export interface GetSwarmBatchInput {
  readonly batchId: string;         /** 待查询的蜂群批次 ID */
}

/** `listBatches` 单对象入参（遵循 `#783` 规范）。 */
export interface ListSwarmBatchesInput {
  readonly parentSessionId?: string;     /** 可选按父会话 ID 过滤 */
  readonly status?: SwarmBatchStatus;    /** 可选按批次状态过滤 */
  readonly limit?: number;               /** 可选返回最大批次条数 */
}

/** `abortBatch` 单对象入参（遵循 `#783` 规范）。 */
export interface AbortSwarmBatchInput {
  readonly batchId: string;         /** 待级联中止的蜂群批次 ID */
  readonly reason?: string;         /** 可选级联中止原因说明 */
}

/** `getActiveWorkspaceLocks` 可选过滤入参（遵循 `#783` 规范）。 */
export interface GetWorkspaceLocksInput {
  readonly workspace?: string;      /** 可选仅查看指定工作区的活跃锁 */
}

/** `runPatrolTick` 单对象入参（遵循 `#783` 规范）。 */
export interface RunPatrolTickInput {
  readonly nowMs?: number;                    /** 可选巡检参照毫秒时间戳（默认 Date.now()） */
  readonly workspace?: string;                /** 可选限定巡检工作区名称 */
  readonly owner?: string;                    /** 可选限定负责人标识 */
  readonly botId?: string;                    /** 可选执行巡检任务的机器人 ID */
  readonly onlyPastDue?: boolean;             /** 是否仅筛选已到期的定时任务 */
  readonly limit?: number;                    /** 单次巡检最多认领派发的任务条数 */
  readonly executor?: SwarmWorkerExecutor;    /** 可选测试注入的后台巡检执行回调 */
}

/** 单条巡检任务调度明细。 */
export interface PatrolDispatchItem {
  readonly taskId: string;                            /** 被巡检的任务 ID */
  readonly outcome: 'done' | 'failed' | 'skipped';    /** 本轮巡检处理结果 */
  readonly sessionId?: string;                        /** 派生的独立后台执行会话 ID */
  readonly reason?: string;                           /** 跳过或失败原因说明 */
}

/** `runPatrolTick` 周期巡检结果统计。 */
export interface RunPatrolTickResult {
  readonly scanned: number;                         /** 命中的到期 auto 任务条数（无任务为 0） */
  readonly dispatched: number;                      /** 本轮实际拉起后台执行的任务条数 */
  readonly skipped: number;                         /** 因 409 冲突或守卫拦截跳过的任务条数 */
  readonly items: readonly PatrolDispatchItem[];    /** 巡检执行明细清单 */
}

/** swarm 领域业务与护栏异常（携带 HTTP 状态码与结构化错误码）。 */
export class SwarmError extends Error {
  readonly statusCode: number;    /** 对应的 HTTP 响应状态码 */
  readonly code: string;          /** 结构化业务错误码 */

  /**
   * 构造蜂群领域异常实例。
   * @param statusCode HTTP 响应状态码。
   * @param code 结构化错误码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SwarmError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 409 工作区读写锁冲突异常（附带持锁明细）。 */
export class SwarmLockConflictError extends SwarmError {
  readonly conflicts: readonly WorkspaceLockConflictDetail[];  /** 发生冲突的工作区与持锁方明细 */

  /**
   * 构造 409 工作区读写锁冲突异常。
   * @param message 冲突摘要描述。
   * @param conflicts 冲突工作区明细清单。
   */
  constructor(message: string, conflicts: readonly WorkspaceLockConflictDetail[]) {
    super(409, 'WORKSPACE_LOCK_CONFLICT', message);
    this.name = 'SwarmLockConflictError';
    this.conflicts = conflicts;
  }
}

/** 内部活跃工作区锁记录。 */
interface ActiveWorkspaceLock {
  readonly lockId: string;                 /** 锁条目唯一 ID */
  readonly generation: number;             /** 锁所有权单调递增代次（防迟到回调误放新锁） */
  readonly workspace: string;              /** 工作区名称 */
  readonly lockMode: SwarmLockMode;        /** 锁模式（readonly | write） */
  readonly batchId: string;                /** 所属批次或巡检 ID */
  readonly memberId: string;               /** 所属成员 ID */
  readonly workerName: string;             /** 工人角色名称 */
  readonly childSessionId: string;         /** 后台子会话 ID */
  readonly acquiredAt: number;             /** 获取毫秒时间戳 */
  lockState: WorkspaceLockState;           /** 锁生命周期状态（held / draining） */
}

/** 已通过入参校验并准备好派发的子任务执行计划。 */
interface PreparedWorkerPlan {
  readonly memberId: string;                    /** 成员主键 ID */
  readonly lockId: string;                      /** 唯一工作区锁条目 ID */
  readonly lockGeneration: number;              /** 获取该锁时的所有权代次 */
  readonly workerName: string;                  /** 工人角色名 */
  readonly botId: string;                       /** 机器人 ID */
  readonly botName: string;                     /** 机器人显示名 */
  readonly model: string;                       /** 机器人模型标识 */
  readonly workspace: string;                   /** 授权工作区名 */
  readonly lockMode: SwarmLockMode;             /** 锁模式 */
  readonly prompt: string;                      /** 派发提示词 */
  readonly brief: string;                       /** 简报内容 */
  readonly taskId: string | null;               /** 可选关联任务 ID */
  readonly thinkingEffort: ThinkingEffort;      /** 后台思考强度 */
  readonly executor?: SwarmWorkerExecutor;      /** 可选自定义执行器 */
  childSessionId: string;                       /** 派生后台子会话 ID */
}

/** 内存中跟踪的在途蜂群批次状态。 */
interface RuntimeSwarmBatch {
  readonly batchId: string;                                    /** 批次主键 ID */
  readonly parentSessionId: string;                            /** 前台父会话 ID */
  readonly originSessionId: string;                            /** 分叉溯源最初源会话 ID */
  readonly forkFromNodeId: string;                             /** 分叉锚点节点 ID */
  readonly workerControllers: Map<string, AbortController>;    /** memberId → 子任务中止控制器 */
  readonly childSessionIds: Map<string, string>;               /** memberId → 后台子会话 ID */
  readonly batchExecutor?: SwarmWorkerExecutor;                /** 可选批次级自定义执行回调 */
  readonly waitPromise: Promise<SwarmBatchRecord>;             /** 批次汇合等待 Promise */
  resolveWait: (batch: SwarmBatchRecord) => void;              /** 唤醒 waitBatch 的解析回调 */
  workersSettledPromise?: Promise<void>;                       /** 全部工人彻底退出收尾 Promise */
  aborted: boolean;                                            /** 是否已触发级联中止 */
  abortReason: string;                                         /** 中止原因文本 */
  finalized: boolean;                                          /** 是否已完成终态落库 */
  cleanupParentSignal?: () => void;                            /** 摘除父级 AbortSignal 监听器的清理回调 */
}

/** 归一化后的 swarm 插件运行时配置。 */
interface NormalizedSwarmConfig {
  readonly patrolIntervalMs: number;                /** 周期巡检定时器间隔（0 表示关闭） */
  readonly defaultWaitTimeoutMs?: number;           /** 默认等待超时毫秒数 */
  readonly patrolWorkspace?: string;                /** 可选默认巡检限定工作区 */
  readonly patrolBotId?: string;                    /** 可选默认巡检执行机器人 ID */
  readonly maxWorkersPerBatch: number;              /** 单批次最大允许工人数量 */
  readonly workerExecutor?: SwarmWorkerExecutor;    /** 可选全局自定义执行回调 */
}

/**
 * 校验并规整非空字符串参数。
 * @param rawValue 外部入参。
 * @param fieldName 字段名。
 * @returns 裁剪后的非空字符串。
 */
function parseRequiredText(rawValue: unknown, fieldName: string): string {
  if (typeof rawValue !== 'string') {
    throw new SwarmError(400, 'BAD_INPUT', `${fieldName} 必须为非空字符串`);
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    throw new SwarmError(400, 'BAD_INPUT', `${fieldName} 不能为空白`);
  }
  return trimmed;
}

/**
 * 校验并规整可选工作区读写锁模式（默认 readonly）。
 * @param rawMode 原始锁模式。
 * @returns 合法 SwarmLockMode。
 */
function parseLockMode(rawMode: unknown): SwarmLockMode {
  if (rawMode === undefined || rawMode === null || rawMode === '') return 'readonly';

  if (typeof rawMode === 'string') {
    const cleanMode = rawMode.trim();
    if (VALID_LOCK_MODE_SET.has(cleanMode)) return cleanMode as SwarmLockMode;
  }
  throw new SwarmError(400, 'BAD_INPUT', `lockMode 必须为 ${schema.SWARM_LOCK_MODES.join(' | ')}`);
}

/**
 * 校验并规整可选后台思考强度（默认 high）。
 * @param rawEffort 原始思考强度值。
 * @returns 合法 ThinkingEffort。
 */
function parseThinkingEffort(rawEffort: unknown): ThinkingEffort {
  if (rawEffort === undefined || rawEffort === null || rawEffort === '') return 'high';

  if (typeof rawEffort === 'string') {
    const normalized = rawEffort.trim().toLowerCase();
    if (Object.hasOwn(THINKING_EFFORT_MAP, normalized)) return THINKING_EFFORT_MAP[normalized];
  }
  throw new SwarmError(400, 'BAD_INPUT', `非法的思考强度 thinkingEffort：${JSON.stringify(rawEffort) ?? typeof rawEffort}`);
}

/**
 * 校验并规整可选批次状态枚举值。
 * @param rawStatus 原始状态字符串。
 * @returns 合法 SwarmBatchStatus。
 */
function parseBatchStatus(rawStatus: unknown): SwarmBatchStatus {
  if (typeof rawStatus === 'string') {
    const cleanStatus = rawStatus.trim();
    if (VALID_BATCH_STATUS_SET.has(cleanStatus)) return cleanStatus as SwarmBatchStatus;
  }
  throw new SwarmError(400, 'BAD_INPUT', `status 必须为 ${schema.SWARM_BATCH_STATUSES.join(' | ')}`);
}

/**
 * 判断两个锁模式之间是否存在读写互斥冲突（任意一方为 write 即冲突，双 readonly 共享放行）。
 * @param modeA 锁模式 A。
 * @param modeB 锁模式 B。
 * @returns 互斥冲突返回 true。
 */
function isLockModeConflict(modeA: SwarmLockMode, modeB: SwarmLockMode): boolean {
  return modeA === 'write' || modeB === 'write';
}

/**
 * 实时读取可选中止信号是否已触发（避免跨越 await 后的静态类型窄化误判）。
 * @param signal 可选 AbortSignal 对象。
 * @returns 已中止返回 true。
 */
function isAbortSignalTriggered(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * 将数据库行 swarm_members 转换为只读领域对象 SwarmMemberRecord。
 * @param row 数据库原始成员行。
 * @returns SwarmMemberRecord 快照。
 */
function toSwarmMemberRecord(row: SwarmMemberRow): SwarmMemberRecord {
  let status: SwarmMemberStatus = 'pending';
  if (VALID_MEMBER_STATUS_SET.has(row.status)) {
    status = row.status as SwarmMemberStatus;
  }

  let lockMode: SwarmLockMode = 'readonly';
  if (VALID_LOCK_MODE_SET.has(row.lockMode)) {
    lockMode = row.lockMode as SwarmLockMode;
  }

  return {
    id: row.id,                            /** 子成员主键 ID */
    batchId: row.batchId,                  /** 所属批次 ID */
    workerName: row.workerName,            /** 工人角色名称 */
    botId: row.botId,                      /** 执行机器人 ID */
    workspace: row.workspace,              /** 绑定工作区名 */
    lockMode,                              /** 工作区锁模式 */
    childSessionId: row.childSessionId,    /** 后台子会话 ID */
    taskId: row.taskId ?? null,            /** 关联任务 ID */
    status,                                /** 子成员状态 */
    reply: row.reply,                      /** 执行结果文本 */
    error: row.error,                      /** 失败或中止原因 */
    createdAt: row.createdAt,              /** 创建毫秒时间戳 */
    updatedAt: row.updatedAt,              /** 更新毫秒时间戳 */
  };
}

/**
 * 将数据库行 swarm_batches 与其子成员列表转换为对外 SwarmBatchRecord。
 * @param row 数据库原始批次行。
 * @param members 该批次全部子成员快照列表。
 * @returns SwarmBatchRecord 汇总快照。
 */
function toSwarmBatchRecord(row: SwarmBatchRow, members: readonly SwarmMemberRecord[]): SwarmBatchRecord {
  let status: SwarmBatchStatus = 'running';
  if (VALID_BATCH_STATUS_SET.has(row.status)) {
    status = row.status as SwarmBatchStatus;
  }

  return {
    id: row.id,                                /** 批次主键 ID */
    parentSessionId: row.parentSessionId,      /** 前台父会话 ID */
    originSessionId: row.originSessionId,      /** 最初源会话 ID */
    forkFromNodeId: row.forkFromNodeId,        /** 分叉锚点节点 ID */
    status,                                    /** 批次状态 */
    totalWorkers: row.totalWorkers,            /** 子成员总数 */
    completedWorkers: row.completedWorkers,    /** 成功完成计数 */
    failedWorkers: row.failedWorkers,          /** 失败或中止计数 */
    summary: row.summary,                      /** 聚合摘要文本 */
    members,                                   /** 全部子成员明细 */
    createdAt: row.createdAt,                  /** 创建毫秒时间戳 */
    updatedAt: row.updatedAt,                  /** 更新毫秒时间戳 */
    finishedAt: row.finishedAt ?? null,        /** 完成毫秒时间戳 */
  };
}

/**
 * 根据子成员执行结果汇总生成简洁可读的批次汇合摘要文本。
 * @param members 批次全部子成员列表。
 * @returns 汇合简报摘要字符串。
 */
function buildBatchSummaryText(members: readonly SwarmMemberRecord[]): string {
  const lines: string[] = [];
  for (const member of members) {
    if (member.status === 'done') {
      lines.push(`[${member.workerName}] done: ${member.reply}`);
      continue;
    }
    if (member.status === 'aborted') {
      lines.push(`[${member.workerName}] aborted: ${member.error || '已中止'}`);
      continue;
    }
    if (member.status === 'failed') {
      lines.push(`[${member.workerName}] failed: ${member.error || '执行失败'}`);
      continue;
    }
    lines.push(`[${member.workerName}] ${member.status}`);
  }
  return lines.join('\n');
}

/**
 * 从配置与插件挂载入参合并构造并校验 swarm 运行时配置。
 * @param yamlSection config.yaml 的 swarm 段原始配置。
 * @param pluginConfig 插件挂载参数。
 * @returns 归一化后的运行时配置。
 */
function resolveSwarmRuntimeConfig(yamlSection: unknown, pluginConfig: unknown): NormalizedSwarmConfig {
  const merged: Record<string, unknown> = {};
  if (checks.isRecord(yamlSection)) {
    for (const [key, entry] of Object.entries(yamlSection)) {
      merged[key] = entry;
    }
  }
  if (checks.isRecord(pluginConfig)) {
    for (const [key, entry] of Object.entries(pluginConfig)) {
      merged[key] = entry;
    }
  }

  let patrolIntervalMs = 0;
  if (merged.patrolIntervalMs !== undefined) {
    if (
      typeof merged.patrolIntervalMs !== 'number'
      || !Number.isFinite(merged.patrolIntervalMs)
      || merged.patrolIntervalMs < 0
    ) {
      throw new SwarmError(400, 'BAD_INPUT', 'swarm.patrolIntervalMs 必须为非负数字');
    }
    patrolIntervalMs = Math.floor(merged.patrolIntervalMs);
  }

  let defaultWaitTimeoutMs: number | undefined;
  if (merged.defaultWaitTimeoutMs !== undefined) {
    if (
      typeof merged.defaultWaitTimeoutMs !== 'number'
      || !Number.isFinite(merged.defaultWaitTimeoutMs)
      || merged.defaultWaitTimeoutMs < 1
    ) {
      throw new SwarmError(400, 'BAD_INPUT', 'swarm.defaultWaitTimeoutMs 必须为正数');
    }
    defaultWaitTimeoutMs = Math.floor(merged.defaultWaitTimeoutMs);
  }

  let patrolWorkspace: string | undefined;
  if (typeof merged.patrolWorkspace === 'string' && merged.patrolWorkspace.trim().length > 0) {
    patrolWorkspace = merged.patrolWorkspace.trim();
  }

  let patrolBotId: string | undefined;
  if (typeof merged.patrolBotId === 'string' && merged.patrolBotId.trim().length > 0) {
    patrolBotId = merged.patrolBotId.trim();
  }

  let maxWorkersPerBatch = DEFAULT_MAX_WORKERS_PER_BATCH;
  if (merged.maxWorkersPerBatch !== undefined) {
    if (
      typeof merged.maxWorkersPerBatch !== 'number'
      || !Number.isInteger(merged.maxWorkersPerBatch)
      || merged.maxWorkersPerBatch < 1
    ) {
      throw new SwarmError(400, 'BAD_INPUT', 'swarm.maxWorkersPerBatch 必须为正整数');
    }
    maxWorkersPerBatch = merged.maxWorkersPerBatch;
  }

  let workerExecutor: SwarmWorkerExecutor | undefined;
  if (typeof merged.workerExecutor === 'function') {
    workerExecutor = merged.workerExecutor as SwarmWorkerExecutor;
  }

  return {
    patrolIntervalMs,
    defaultWaitTimeoutMs,
    patrolWorkspace,
    patrolBotId,
    maxWorkersPerBatch,
    workerExecutor,
  };
}

/**
 * 校验并提取 HTTP 路径参数中的必填批次 ID。
 * @param rawParams Fastify 路由 params 对象。
 * @returns 合法非空批次 ID。
 */
function readRequiredBatchIdParam(rawParams: unknown): string {
  if (!checks.isRecord(rawParams) || typeof rawParams.id !== 'string') {
    throw new SwarmError(400, 'BAD_INPUT', '缺少有效的蜂群批次 ID');
  }

  const cleanId = rawParams.id.trim();
  if (cleanId.length === 0) {
    throw new SwarmError(400, 'BAD_INPUT', '蜂群批次 ID 不能为空');
  }
  return cleanId;
}

/**
 * 统一处理 swarm HTTP 路由异常：409 读写锁冲突透传 conflicts 数组，其余交由 Server 映射状态码。
 * @param thrownError 捕获到的异常对象。
 * @param reply Fastify 响应句柄。
 */
async function sendSwarmErrorOrRethrow(thrownError: unknown, reply: FastifyReply): Promise<void> {
  if (thrownError instanceof SwarmLockConflictError) {
    await reply.code(409).send({
      ok: false,                           /** 请求失败标志 */
      code: thrownError.code,              /** WORKSPACE_LOCK_CONFLICT 冲突错误码 */
      error: thrownError.message,          /** 冲突摘要描述 */
      conflicts: thrownError.conflicts,    /** 冲突工作区与持锁方明细 */
    });
    return;
  }

  throw thrownError;
}

/**
 * 格式化后台巡检任务提示词文本，确保后台子会话获得清晰独立的执行指令。
 * @param candidate 命中的自动巡检候选任务记录。
 * @returns 巡检执行提示词文本。
 */
function buildPatrolTaskPrompt(candidate: TaskRecord): string {
  const parts: string[] = [
    `[定时后台巡检任务 ${candidate.id}]`,
    `标题：${candidate.title}`,
  ];
  if (candidate.description.trim().length > 0) {
    parts.push(`详情：${candidate.description.trim()}`);
  }
  if (typeof candidate.meta.doneCriteria === 'string' && candidate.meta.doneCriteria.trim().length > 0) {
    parts.push(`验收标准：${candidate.meta.doneCriteria.trim()}`);
  }
  if (candidate.tags.length > 0) {
    parts.push(`标签：${candidate.tags.join(', ')}`);
  }
  return parts.join('\n');
}

/**
 * 后台蜂群协同与零 Token 周期巡检服务（Cordis Service: swarm）。
 */
export class SwarmService extends cordis.Service {
  private readonly rawPluginConfig: unknown;                                             /** 挂载时传入的原始插件配置 */
  private readonly runtimeConfig: NormalizedSwarmConfig;                                 /** 归一化运行时配置 */
  private readonly activeLocks = new Map<string, Map<string, ActiveWorkspaceLock>>();    /** workspace → (lockId → 锁) */
  private readonly activeBatches = new Map<string, RuntimeSwarmBatch>();                 /** batchId → 在途批次运行态 */
  private readonly activeSessionSignals = new Map<string, AbortSignal>();                /** childSessionId → 中止信号 */
  private readonly activePatrolControllers = new Set<AbortController>();                 /** 巡检执行中的中止控制器集合 */
  private readonly batchWriteQueue = new sessionHelpers.SerialKeyQueue();                /** 批次落库串行锁队列 */
  private readonly patrolQueue = new sessionHelpers.SerialKeyQueue();                    /** 巡检节拍串行防重入锁 */
  private lockGenerationSeq = 0;                                                         /** 全局单调递增工作区锁代次序列号 */
  private patrolTimer: ReturnType<typeof setInterval> | undefined;                       /** 可选周期巡检定时器 */
  private patrolTimerRunning = false;                                                    /** 定时节拍防重叠标志 */
  private toolsRegistered = false;                                                       /** 防止重复注册受控工具的标记 */
  private disposed = false;                                                              /** 服务是否已停机卸载 */

  /**
   * 构造后台蜂群协同服务并挂载 HTTP 路由、工具注册、前/后台中止联动与资源清理钩子。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件挂载配置。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'swarm');
    this.rawPluginConfig = rawConfig;
    const yamlSwarmSection = ctx.resources?.config?.raw?.swarm;
    this.runtimeConfig = resolveSwarmRuntimeConfig(yamlSwarmSection, this.rawPluginConfig);

    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    ctx.on('ready', () => {
      this.registerTools();
    });

    //G 关口一防漏网：若后台子会话在排队期间所属批次已被级联中止，在入模前立刻喊停。
    ctx.on('session/before-model', (req: ChatRequest) => {
      const boundSignal = this.activeSessionSignals.get(req.session.row.id);
      if (boundSignal !== undefined && boundSignal.aborted) {
        req.stop = '蜂群批次已级联中止';
      }
    });

    //G 级联中止联动：当前台父会话切换为 stopped 状态时，立刻级联中止名下全部在途蜂群批次。
    ctx.on('session/change', (session: Session) => {
      if (session.row.state !== 'stopped') return;

      const reason = session.row.reply || '父会话已停止，触发级联中止';
      for (const runtimeBatch of this.activeBatches.values()) {
        if (runtimeBatch.parentSessionId === session.row.id && !runtimeBatch.aborted) {
          this.triggerRuntimeAbort(runtimeBatch, reason);
          void this.finalizeAbortInDb(runtimeBatch.batchId, reason);
        }
      }
    });

    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 初始化 swarm 表结构版本（严守 `#762` 铁律）、注册受控工具并按配置启动可选巡检定时器。
   */
  async init(): Promise<void> {
    await this.ctx.db.ensureSchemaVersion(
      schema.SWARM_SCHEMA_COMPONENT,
      schema.SWARM_SCHEMA_VERSION,
      async () => {
        await this.ctx.db.executeDdl(schema.SWARM_LATEST_DDL);
      },
      async () => {
        const hasBatches = await this.ctx.db.tableExists(schema.swarmBatchesTable.tableName);
        if (hasBatches) return true;

        return this.ctx.db.tableExists(schema.swarmMembersTable.tableName);
      },
    );

    this.registerTools();
    this.startPatrolTimerIfConfigured();
  }

  /**
   * 校验父会话、工作区读写锁并发安全后，并发派生后台子会话蜂群（`#783` 单对象入参）。
   * 严守 `maxDepth = 1` 硬拦截：后台会话禁止再派生子蜂群；任一工作区读写锁冲突立即抛 409 且绝不残留锁。
   * @param input 蜂群派生参数对象。
   * @returns 已落库并启动的批次初始快照。
   */
  async spawnBatch(input: SpawnSwarmBatchInput): Promise<SwarmBatchRecord> {
    if (this.disposed) {
      throw new SwarmError(503, 'SERVICE_DISPOSED', 'swarm 服务已停机，无法派生蜂群');
    }
    if (isAbortSignalTriggered(input.signal)) {
      throw new SwarmError(409, 'PARENT_ABORTED', '父会话中止信号已触发，拒绝派生后台蜂群');
    }

    const cleanParentId = parseRequiredText(input.parentSessionId, 'parentSessionId');
    const rawWorkersUnknown: unknown = input.workers;
    if (!Array.isArray(rawWorkersUnknown) || input.workers.length === 0) {
      throw new SwarmError(400, 'BAD_INPUT', 'workers 必须为非空数组');
    }
    if (input.workers.length > this.runtimeConfig.maxWorkersPerBatch) {
      throw new SwarmError(
        400,
        'BAD_INPUT',
        `单批次最多允许派生 ${String(this.runtimeConfig.maxWorkersPerBatch)} 个后台工人`,
      );
    }

    const botsService = this.requireBotsService();
    const workspacesService = this.requireWorkspacesService();
    const sessionsService = this.requireSessionsService();

    //G 1. maxDepth = 1 硬拦截：仅允许前台会话（kind === 'front'）派生后台蜂群，严禁后台子会话套娃。
    const memParent = sessionsService.get(cleanParentId);
    const dbParent = await botsService.getSession(cleanParentId);
    const parentAsChild = await this.ctx.db.findOne(schema.swarmMembersTable, { childSessionId: cleanParentId });

    if (parentAsChild !== undefined) {
      throw new SwarmError(403, 'MAX_DEPTH_EXCEEDED', '违反 maxDepth = 1 护栏：后台子会话禁止再派生子蜂群');
    }
    if (memParent === undefined && dbParent === undefined) {
      throw new SwarmError(404, 'PARENT_SESSION_NOT_FOUND', `未找到父会话：${cleanParentId}`);
    }
    const parentKind = memParent?.row.kind ?? dbParent?.kind ?? 'front';
    if (parentKind !== 'front') {
      throw new SwarmError(
        403,
        'MAX_DEPTH_EXCEEDED',
        `违反 maxDepth = 1 护栏：仅 front 前台会话允许派生后台蜂群（当前类型：${parentKind}）`,
      );
    }
    if (isAbortSignalTriggered(input.signal)) {
      throw new SwarmError(409, 'PARENT_ABORTED', '父会话中止信号已触发，拒绝派生后台蜂群');
    }

    //M 2. 预解析并一次性校验全部工人的机器人、授权工作区（SEC-03）、锁模式与提示词。
    const batchId = `swb_${crypto.randomBytes(6).toString('hex')}`;
    const defaultBotId = dbParent?.botId;
    const defaultWorkspace = dbParent?.workspace;
    const preparedPlans: PreparedWorkerPlan[] = [];

    for (let idx = 0; idx < input.workers.length; idx += 1) {
      const workerSpec = input.workers[idx];
      const rawWorkerName = workerSpec.workerName ?? workerSpec.name ?? `worker-${String(idx + 1)}`;
      const workerName = parseRequiredText(rawWorkerName, `workers[${String(idx)}].workerName`);
      const botLookupKey = workerSpec.botId?.trim() || defaultBotId;
      const bot = botsService.getBot(botLookupKey);
      if (bot === undefined) {
        throw new SwarmError(404, 'BOT_NOT_FOUND', `未找到指定的机器人：${String(botLookupKey)}`);
      }

      const targetWorkspace = (workerSpec.workspace ?? defaultWorkspace ?? bot.workspace).trim();
      const wsInfo = workspacesService.getWorkspace(targetWorkspace);
      if (wsInfo === undefined) {
        throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${targetWorkspace}`);
      }

      const lockMode = parseLockMode(workerSpec.lockMode);
      const rawPrompt = workerSpec.prompt ?? workerSpec.brief ?? '';
      const cleanPrompt = parseRequiredText(rawPrompt, `workers[${String(idx)}].prompt`);
      let cleanBrief = cleanPrompt;
      if (workerSpec.brief !== undefined && workerSpec.brief.trim().length > 0) {
        cleanBrief = workerSpec.brief.trim();
      }
      let cleanTaskId: string | null = null;
      if (typeof workerSpec.taskId === 'string' && workerSpec.taskId.trim().length > 0) {
        cleanTaskId = workerSpec.taskId.trim();
      }
      const thinkingEffort = parseThinkingEffort(workerSpec.thinkingEffort);

      const lockGeneration = (this.lockGenerationSeq += 1);
      preparedPlans.push({
        memberId: `swm_${crypto.randomBytes(6).toString('hex')}`,
        lockId: `swl_${crypto.randomBytes(6).toString('hex')}`,
        lockGeneration,
        workerName,
        botId: bot.id,
        botName: bot.name,
        model: bot.model,
        workspace: wsInfo.name,
        lockMode,
        prompt: cleanPrompt,
        brief: cleanBrief,
        taskId: cleanTaskId,
        thinkingEffort,
        executor: workerSpec.executor,
        childSessionId: '',
      });
    }

    //G 3. 同步原子校验并获取全部工作区读写锁（批次内 + 全局活跃锁均查，冲突抛 409 且绝不漏锁）。
    const nowMs = Date.now();
    const candidateLocks: ActiveWorkspaceLock[] = preparedPlans.map((plan) => ({
      lockId: plan.lockId,
      generation: plan.lockGeneration,
      workspace: plan.workspace,
      lockMode: plan.lockMode,
      batchId,
      memberId: plan.memberId,
      workerName: plan.workerName,
      childSessionId: '',
      acquiredAt: nowMs,
      lockState: 'held',
    }));
    this.acquireLocksAtomically(candidateLocks);

    //M 4. 派生后台子会话（保留 originSessionId + forkFromNodeId）、写入栅栏表并并发拉起执行。
    try {
      let resolvedOriginSessionId = cleanParentId;
      if (dbParent !== undefined && dbParent.originSessionId.length > 0) {
        resolvedOriginSessionId = dbParent.originSessionId;
      }
      let resolvedForkNodeId = input.forkFromNodeId?.trim() ?? '';

      const parentIsRunning = memParent?.row.state === 'running';
      for (const plan of preparedPlans) {
        const forked = await this.createChildBackgroundSession({
          botsService,
          sessionsService,
          parentSessionId: cleanParentId,
          memParent,
          dbParentExists: dbParent !== undefined,
          parentIsRunning,
          originSessionId: resolvedOriginSessionId,
          forkFromNodeId: resolvedForkNodeId,
          maxMessages: input.maxMessages,
          batchId,
          plan,
        });
        plan.childSessionId = forked.childSessionId;
        resolvedOriginSessionId = forked.originSessionId;
        resolvedForkNodeId = forked.forkFromNodeId;
      }

      //M 同步更新内存锁中的 childSessionId 便于追踪排障。
      for (const plan of preparedPlans) {
        this.updateLockChildSessionId(plan.workspace, plan.lockId, plan.childSessionId);
      }

      const persistNow = Date.now();
      const batchRow: SwarmBatchRow = {
        id: batchId,
        parentSessionId: cleanParentId,
        originSessionId: resolvedOriginSessionId,
        forkFromNodeId: resolvedForkNodeId,
        status: 'running',
        totalWorkers: preparedPlans.length,
        completedWorkers: 0,
        failedWorkers: 0,
        summary: '',
        createdAt: persistNow,
        updatedAt: persistNow,
        finishedAt: null,
      };
      const memberRows: SwarmMemberRow[] = preparedPlans.map((plan) => ({
        id: plan.memberId,
        batchId,
        workerName: plan.workerName,
        botId: plan.botId,
        workspace: plan.workspace,
        lockMode: plan.lockMode,
        childSessionId: plan.childSessionId,
        taskId: plan.taskId,
        status: 'running',
        reply: '',
        error: '',
        createdAt: persistNow,
        updatedAt: persistNow,
      }));

      await this.ctx.db.transaction(async (tx) => {
        await tx.insert(schema.swarmBatchesTable, batchRow);
        for (const memberRow of memberRows) {
          await tx.insert(schema.swarmMembersTable, memberRow);
        }
      });

      if (isAbortSignalTriggered(input.signal)) {
        const abortedRecord = await this.abortAfterCreate(batchId, '父会话中止信号已触发');
        return abortedRecord;
      }

      let resolveWait!: (batch: SwarmBatchRecord) => void;
      const waitPromise = new Promise<SwarmBatchRecord>((resolve) => {
        resolveWait = resolve;
      });
      const workerControllers = new Map<string, AbortController>();
      const childSessionIds = new Map<string, string>();
      for (const plan of preparedPlans) {
        const controller = new AbortController();
        workerControllers.set(plan.memberId, controller);
        childSessionIds.set(plan.memberId, plan.childSessionId);
        this.activeSessionSignals.set(plan.childSessionId, controller.signal);
      }

      const runtimeBatch: RuntimeSwarmBatch = {
        batchId,
        parentSessionId: cleanParentId,
        originSessionId: resolvedOriginSessionId,
        forkFromNodeId: resolvedForkNodeId,
        workerControllers,
        childSessionIds,
        batchExecutor: input.executor,
        waitPromise,
        resolveWait,
        aborted: false,
        abortReason: '',
        finalized: false,
      };
      this.activeBatches.set(batchId, runtimeBatch);

      if (input.signal !== undefined) {
        const parentSignal = input.signal;
        /** 监听父会话 AbortSignal，触发时同步执行级联中止。 */
        const onParentAbort = (): void => {
          const abortReason = '父会话中止信号触发级联中止';
          this.triggerRuntimeAbort(runtimeBatch, abortReason);
          void this.finalizeAbortInDb(batchId, abortReason);
        };
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
        runtimeBatch.cleanupParentSignal = () => {
          parentSignal.removeEventListener('abort', onParentAbort);
        };
      }

      const initialSnapshot = toSwarmBatchRecord(
        batchRow,
        memberRows.map((row) => toSwarmMemberRecord(row)),
      );
      this.ctx.emit('swarm/batch-started', initialSnapshot);

      //M 5. 并发派生后台子会话任务（不阻塞 spawnBatch 返回，汇合由 waitBatch 负责）。
      const workerPromises = preparedPlans.map((plan) => {
        const controller = workerControllers.get(plan.memberId)!;
        return this.executeWorkerTask(runtimeBatch, plan, controller);
      });
      const workersSettledPromise = Promise.allSettled(workerPromises).then(() => undefined);
      runtimeBatch.workersSettledPromise = workersSettledPromise;
      void workersSettledPromise.then(async () => {
        await this.finalizeBatchIfNeeded(runtimeBatch);
      });

      return initialSnapshot;
    } catch (spawnError: unknown) {
      this.releaseBatchLocks(batchId);
      for (const plan of preparedPlans) {
        if (plan.childSessionId.length > 0) {
          this.activeSessionSignals.delete(plan.childSessionId);
        }
      }
      throw spawnError;
    }
  }

  /**
   * 等待指定蜂群批次全部子成员完成，或超时后返回当前聚合快照（`#783` 单对象入参）。
   * @param input 批次 ID 与可选超时毫秒数。
   * @returns 含 `timedOut` 与 `completed` 标识的批次快照。
   */
  async waitBatch(input: WaitSwarmBatchInput): Promise<WaitSwarmBatchResult> {
    const cleanBatchId = parseRequiredText(input.batchId, 'batchId');
    let timeoutMs = this.runtimeConfig.defaultWaitTimeoutMs;
    if (input.timeoutMs !== undefined) {
      if (typeof input.timeoutMs !== 'number' || !Number.isFinite(input.timeoutMs) || input.timeoutMs < 1) {
        throw new SwarmError(400, 'BAD_INPUT', 'timeoutMs 必须为正整数毫秒数');
      }
      timeoutMs = Math.floor(input.timeoutMs);
    }

    const runtimeBatch = this.activeBatches.get(cleanBatchId);
    if (runtimeBatch === undefined) {
      const existing = await this.getBatch({ batchId: cleanBatchId });
      if (existing === undefined) {
        throw new SwarmError(404, 'BATCH_NOT_FOUND', `未找到蜂群批次：${cleanBatchId}`);
      }
      return {
        ...existing,
        timedOut: false,
        completed: existing.status !== 'running',
      };
    }

    if (timeoutMs === undefined) {
      const finishedBatch = await runtimeBatch.waitPromise;
      return {
        ...finishedBatch,
        timedOut: false,
        completed: finishedBatch.status !== 'running',
      };
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      runtimeBatch.waitPromise.then((batch) => ({ kind: 'done' as const, batch })),
      new Promise<{ readonly kind: 'timeout' }>((resolve) => {
        timeoutHandle = setTimeout(() => {
          resolve({ kind: 'timeout' });
        }, timeoutMs);
      }),
    ]);
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }

    if (outcome.kind === 'done') {
      return {
        ...outcome.batch,
        timedOut: false,
        completed: outcome.batch.status !== 'running',
      };
    }

    const currentSnapshot = await this.getBatch({ batchId: cleanBatchId });
    if (currentSnapshot === undefined) {
      throw new SwarmError(404, 'BATCH_NOT_FOUND', `未找到蜂群批次：${cleanBatchId}`);
    }
    return {
      ...currentSnapshot,
      timedOut: currentSnapshot.status === 'running',
      completed: currentSnapshot.status !== 'running',
    };
  }

  /**
   * 按批次 ID 查询蜂群批次详情及全部子成员明细（`#783` 单对象入参）。
   * @param input 含 batchId 的查询对象。
   * @returns 批次快照或 undefined。
   */
  async getBatch(input: GetSwarmBatchInput): Promise<SwarmBatchRecord | undefined> {
    const cleanBatchId = parseRequiredText(input.batchId, 'batchId');
    const batchRow = await this.ctx.db.findOne(schema.swarmBatchesTable, { id: cleanBatchId });
    if (batchRow === undefined) return undefined;

    const memberRows = await this.ctx.db.findMany(schema.swarmMembersTable, {
      where: { batchId: cleanBatchId },
      orderBy: 'createdAt',
      orderDir: 'asc',
    });
    return toSwarmBatchRecord(
      batchRow,
      memberRows.map((row) => toSwarmMemberRecord(row)),
    );
  }

  /**
   * 列出持久化蜂群批次列表，支持按父会话 ID、状态过滤与条数限制（`#783` 单对象入参）。
   * @param input 可选过滤与条数限制参数对象。
   * @returns 按创建时间降序排列的批次快照数组。
   */
  async listBatches(input: ListSwarmBatchesInput = {}): Promise<SwarmBatchRecord[]> {
    const dbWhere: { parentSessionId?: string; status?: string } = {};
    if (input.parentSessionId !== undefined && input.parentSessionId.trim().length > 0) {
      dbWhere.parentSessionId = input.parentSessionId.trim();
    }
    if (input.status !== undefined) {
      dbWhere.status = parseBatchStatus(input.status);
    }

    let limit: number | undefined;
    if (input.limit !== undefined) {
      if (!Number.isInteger(input.limit) || input.limit < 1) {
        throw new SwarmError(400, 'BAD_INPUT', 'limit 必须为正整数');
      }
      limit = input.limit;
    }

    const batchRows = await this.ctx.db.findMany(schema.swarmBatchesTable, {
      where: dbWhere,
      orderBy: 'createdAt',
      orderDir: 'desc',
      limit,
    });

    const results: SwarmBatchRecord[] = [];
    for (const batchRow of batchRows) {
      const memberRows = await this.ctx.db.findMany(schema.swarmMembersTable, {
        where: { batchId: batchRow.id },
        orderBy: 'createdAt',
        orderDir: 'asc',
      });
      results.push(
        toSwarmBatchRecord(
          batchRow,
          memberRows.map((row) => toSwarmMemberRecord(row)),
        ),
      );
    }
    return results;
  }

  /**
   * 级联中止指定蜂群批次：立刻中止全部在途子会话的 AbortController、停止后台 Session 并立即释放工作区锁。
   * @param input 含 batchId 与可选原因的中止参数对象（`#783`）。
   * @returns 中止后的批次最新快照。
   */
  async abortBatch(input: AbortSwarmBatchInput): Promise<SwarmBatchRecord> {
    const cleanBatchId = parseRequiredText(input.batchId, 'batchId');
    let cleanReason = '用户或系统触发蜂群级联中止';
    if (input.reason !== undefined && input.reason.trim().length > 0) {
      cleanReason = input.reason.trim();
    }

    const runtimeBatch = this.activeBatches.get(cleanBatchId);
    if (runtimeBatch !== undefined) {
      this.triggerRuntimeAbort(runtimeBatch, cleanReason);
      return this.finalizeAbortInDb(cleanBatchId, cleanReason);
    }

    this.releaseBatchLocks(cleanBatchId);
    const existing = await this.getBatch({ batchId: cleanBatchId });
    if (existing === undefined) {
      throw new SwarmError(404, 'BATCH_NOT_FOUND', `未找到蜂群批次：${cleanBatchId}`);
    }
    if (existing.status !== 'running') return existing;

    return this.finalizeAbortInDb(cleanBatchId, cleanReason);
  }

  /**
   * 查看当前全平台活跃的工作区读写锁快照（支持可选按工作区过滤）。
   * @param input 可选工作区过滤对象（`#783`）。
   * @returns 活跃工作区锁快照数组。
   */
  getActiveWorkspaceLocks(input?: GetWorkspaceLocksInput): WorkspaceLockSnapshot[] {
    const filterWs = input?.workspace?.trim();
    const snapshots: WorkspaceLockSnapshot[] = [];
    for (const [wsName, lockMap] of this.activeLocks.entries()) {
      if (filterWs !== undefined && filterWs.length > 0 && wsName !== filterWs) {
        continue;
      }
      for (const lockEntry of lockMap.values()) {
        snapshots.push({ ...lockEntry });
      }
    }
    snapshots.sort((a, b) => a.acquiredAt - b.acquiredAt);
    return snapshots;
  }

  /**
   * 零 Token 周期巡检（`#783` 单对象入参）：
   * 1. 未挂载 `ctx.tasks` 或 `findDuePatrolCandidates` 无到期 `auto` 任务时立即返回全零计数（0 模型调用）；
   * 2. 命中到期 `executor === 'bot'` + `patrol === 'auto'` 任务时，依次 `claimTask`（409 跳过）并拉起独立后台会话执行，完成后回写任务状态与摘要；
   * 3. 绝不碰 `humanOnly` / `executor === 'human'` 任务，也绝不污染前台聊天会话。
   * @param input 可选巡检时间基准、工作区与执行器参数对象。
   * @returns 本轮巡检扫描、派发与跳过统计。
   */
  async runPatrolTick(input: RunPatrolTickInput = {}): Promise<RunPatrolTickResult> {
    if (this.disposed) return { scanned: 0, dispatched: 0, skipped: 0, items: [] };

    return this.patrolQueue.run('patrol_tick', async () => {
      const tasksService = this.ctx.get('tasks');
      if (tasksService === undefined) return { scanned: 0, dispatched: 0, skipped: 0, items: [] };

      const nowMs = input.nowMs ?? Date.now();
      const wsFilter = input.workspace?.trim() || this.runtimeConfig.patrolWorkspace;
      const ownerFilter = input.owner?.trim();
      const candidates = await tasksService.findDuePatrolCandidates({
        nowMs,
        workspace: wsFilter,
        owner: ownerFilter,
        patrolModes: ['auto'],
        onlyPastDue: input.onlyPastDue,
        limit: input.limit,
      });

      //G 零 Token 硬守卫：无任何到期 auto 任务时直接返回，0 模型调用、0 会话创建、0 写库。
      if (candidates.length === 0) return { scanned: 0, dispatched: 0, skipped: 0, items: [] };

      const botsService = this.requireBotsService();
      const workspacesService = this.requireWorkspacesService();
      const items: PatrolDispatchItem[] = [];
      let dispatched = 0;
      let skipped = 0;

      for (const candidate of candidates) {
        if (this.disposed) {
          skipped += 1;
          items.push({ taskId: candidate.id, outcome: 'skipped', reason: 'swarm 服务已停机' });
          continue;
        }

        //G 双重硬拦截：绝不触碰任何 humanOnly 或非 bot / 非 auto 任务。
        if (candidate.humanOnly || candidate.executor !== 'bot' || candidate.patrol !== 'auto') {
          skipped += 1;
          items.push({ taskId: candidate.id, outcome: 'skipped', reason: '违反 humanOnly/bot/auto 巡检守卫' });
          continue;
        }

        const chosenBot = this.resolvePatrolBot(botsService, candidate, input.botId);
        if (chosenBot === undefined) {
          skipped += 1;
          items.push({ taskId: candidate.id, outcome: 'skipped', reason: '未找到可用的执行机器人' });
          continue;
        }

        const effectiveWs = this.resolvePatrolWorkspace(workspacesService, candidate.workspace, chosenBot.workspace);
        if (effectiveWs === undefined) {
          skipped += 1;
          items.push({ taskId: candidate.id, outcome: 'skipped', reason: `未登记的工作区：${candidate.workspace}` });
          continue;
        }

        const patrolBatchId = `swp_${crypto.randomBytes(4).toString('hex')}`;
        const patrolMemberId = `swpm_${crypto.randomBytes(4).toString('hex')}`;
        const patrolLockId = `swpl_${crypto.randomBytes(6).toString('hex')}`;
        const patrolLockGeneration = (this.lockGenerationSeq += 1);
        const patrolSessionId = `ses_patrol_${crypto.randomBytes(6).toString('hex')}`;

        //M 认领前先检查工作区写锁互斥，避免抢占任务后因工作区锁定被迫回滚。
        try {
          this.acquireLocksAtomically([
            {
              lockId: patrolLockId,
              generation: patrolLockGeneration,
              workspace: effectiveWs,
              lockMode: 'write',
              batchId: patrolBatchId,
              memberId: patrolMemberId,
              workerName: `patrol:${candidate.id}`,
              childSessionId: patrolSessionId,
              acquiredAt: Date.now(),
              lockState: 'held',
            },
          ]);
        } catch (lockErr: unknown) {
          skipped += 1;
          items.push({
            taskId: candidate.id,
            outcome: 'skipped',
            reason: sessionHelpers.getErrorSummary(lockErr),
          });
          continue;
        }

        const controller = new AbortController();
        this.activePatrolControllers.add(controller);
        this.activeSessionSignals.set(patrolSessionId, controller.signal);

        try {
          //M 尝试认领任务（遇 409 lockTags 冲突或已被其他中控认领则安全跳过）。
          try {
            await tasksService.claimTask({
              id: candidate.id,
              owner: chosenBot.id,
              sessionId: patrolSessionId,
              actor: 'patrol',
            });
          } catch (claimErr: unknown) {
            skipped += 1;
            items.push({
              taskId: candidate.id,
              outcome: 'skipped',
              reason: sessionHelpers.getErrorSummary(claimErr),
            });
            continue;
          }

          //M 派发独立后台会话（kind === 'background'）静默执行，绝不污染前台聊天窗口。
          const patrolPrompt = buildPatrolTaskPrompt(candidate);
          const executorFn = input.executor ?? this.runtimeConfig.workerExecutor;
          let replyText = '';
          let execOk = true;
          let execError = '';

          try {
            if (executorFn !== undefined) {
              const customOut = await executorFn({
                batchId: patrolBatchId,
                memberId: patrolMemberId,
                workerName: `patrol:${candidate.id}`,
                botId: chosenBot.id,
                workspace: effectiveWs,
                lockMode: 'write',
                childSessionId: patrolSessionId,
                originSessionId: '',
                forkFromNodeId: '',
                taskId: candidate.id,
                prompt: patrolPrompt,
                signal: controller.signal,
              });
              if (typeof customOut === 'string') {
                replyText = customOut;
              }
              if (typeof customOut !== 'string') {
                replyText = customOut.reply;
                if (customOut.status === 'failed') {
                  execOk = false;
                  execError = customOut.error ?? (customOut.reply || '后台巡检执行失败');
                }
              }
            }
            if (executorFn === undefined) {
              const recvResult = await botsService.receiveMessage({
                bot: chosenBot.id,
                text: patrolPrompt,
                from: 'patrol',
                workspace: effectiveWs,
                sessionId: patrolSessionId,
                kind: 'background',
                taskId: candidate.id,
                thinkingEffort: 'high',
              });
              replyText = recvResult.reply;
              if (!recvResult.ok) {
                execOk = false;
                execError = recvResult.reply || `后台巡检会话状态异常：${recvResult.status}`;
              }
            }
          } catch (runErr: unknown) {
            execOk = false;
            execError = sessionHelpers.getErrorSummary(runErr);
          }

          if (execOk) {
            await tasksService.updateTask({
              id: candidate.id,
              status: 'done',
              sessionId: patrolSessionId,
              resultSummary: replyText,
              actor: 'patrol',
            });
            dispatched += 1;
            const item: PatrolDispatchItem = {
              taskId: candidate.id,
              outcome: 'done',
              sessionId: patrolSessionId,
            };
            items.push(item);
            this.ctx.emit('swarm/patrol-dispatched', item);
            continue;
          }

          await tasksService.updateTask({
            id: candidate.id,
            status: 'blocked',
            sessionId: patrolSessionId,
            resultSummary: `巡检执行失败：${execError}`,
            actor: 'patrol',
          });
          dispatched += 1;
          const failItem: PatrolDispatchItem = {
            taskId: candidate.id,
            outcome: 'failed',
            sessionId: patrolSessionId,
            reason: execError,
          };
          items.push(failItem);
          this.ctx.emit('swarm/patrol-dispatched', failItem);
        } finally {
          this.releaseLockById(effectiveWs, patrolLockId, patrolLockGeneration);
          this.activePatrolControllers.delete(controller);
          this.activeSessionSignals.delete(patrolSessionId);
        }
      }

      return {
        scanned: candidates.length,
        dispatched,
        skipped,
        items,
      };
    });
  }

  /**
   * 停机或插件卸载时彻底清理巡检定时器并级联中止全部在途蜂群批次与工作区锁。
   */
  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    if (this.patrolTimer !== undefined) {
      clearInterval(this.patrolTimer);
      this.patrolTimer = undefined;
    }

    for (const patrolCtrl of this.activePatrolControllers) {
      patrolCtrl.abort(new Error('swarm 服务已停机'));
    }
    this.activePatrolControllers.clear();

    const batchIds = [...this.activeBatches.keys()];
    for (const batchId of batchIds) {
      const runtimeBatch = this.activeBatches.get(batchId);
      if (runtimeBatch !== undefined) {
        this.triggerRuntimeAbort(runtimeBatch, '服务停机触发蜂群级联中止');
        void this.finalizeAbortInDb(batchId, '服务停机触发蜂群级联中止').catch(() => {
          //G 停机卸载阶段若底层 DB 先于插件关闭，忽略异步写库异常确保零未捕获崩溃。
        });
      }
    }
    this.activeLocks.clear();
  }

  /**
   * 注册受 `SEC-01` `requireVerified` 保护的蜂群管理与零 Token 巡检 HTTP 路由。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/swarm/batches：查询蜂群批次列表（受 SEC-01 requireVerified 保护）。
    app.get('/api/swarm/batches', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        let parentSessionId: string | undefined;
        if (typeof rawQuery.parentSessionId === 'string' && rawQuery.parentSessionId.trim().length > 0) {
          parentSessionId = rawQuery.parentSessionId.trim();
        }
        let status: SwarmBatchStatus | undefined;
        if (typeof rawQuery.status === 'string' && rawQuery.status.trim().length > 0) {
          status = parseBatchStatus(rawQuery.status);
        }
        let limit: number | undefined;
        if (typeof rawQuery.limit === 'string' && rawQuery.limit.trim().length > 0) {
          const parsedLimit = Number(rawQuery.limit.trim());
          if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
            throw new SwarmError(400, 'BAD_INPUT', 'limit 必须为正整数');
          }
          limit = parsedLimit;
        }
        const batches = await this.listBatches({ parentSessionId, status, limit });
        await reply.code(200).send({
          ok: true,
          count: batches.length,
          batches,
        });
      } catch (thrownError: unknown) {
        await sendSwarmErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2. GET /api/swarm/batches/:id：查询单个蜂群批次详情（受 SEC-01 requireVerified 保护）。
    app.get('/api/swarm/batches/:id', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const batchId = readRequiredBatchIdParam(req.params);
        const batch = await this.getBatch({ batchId });
        if (batch === undefined) {
          throw new SwarmError(404, 'BATCH_NOT_FOUND', `未找到蜂群批次：${batchId}`);
        }
        await reply.code(200).send({
          ok: true,
          batch,
        });
      } catch (thrownError: unknown) {
        await sendSwarmErrorOrRethrow(thrownError, reply);
      }
    });

    //M 3. POST /api/swarm/batches/:id/abort：触发级联中止指定蜂群批次（受 SEC-01 保护）。
    app.post('/api/swarm/batches/:id/abort', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const batchId = readRequiredBatchIdParam(req.params);
        let reason: string | undefined;
        if (req.body !== undefined && req.body !== null) {
          if (!checks.isRecord(req.body)) {
            throw new SwarmError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
          }
          if (typeof req.body.reason === 'string' && req.body.reason.trim().length > 0) {
            reason = req.body.reason.trim();
          }
        }
        const batch = await this.abortBatch({ batchId, reason });
        await reply.code(200).send({
          ok: true,
          batch,
        });
      } catch (thrownError: unknown) {
        await sendSwarmErrorOrRethrow(thrownError, reply);
      }
    });

    //M 4. GET /api/swarm/locks：查看当前全部活跃工作区读写锁快照（受 SEC-01 保护）。
    app.get('/api/swarm/locks', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        const rawQuery = (req.query ?? {}) as Record<string, unknown>;
        let workspace: string | undefined;
        if (typeof rawQuery.workspace === 'string' && rawQuery.workspace.trim().length > 0) {
          workspace = rawQuery.workspace.trim();
        }
        const locks = this.getActiveWorkspaceLocks({ workspace });
        await reply.code(200).send({
          ok: true,
          count: locks.length,
          locks,
        });
      } catch (thrownError: unknown) {
        await sendSwarmErrorOrRethrow(thrownError, reply);
      }
    });

    //M 5. POST /api/swarm/patrol/tick：手动触发一次零 Token 周期巡检节拍（受 SEC-01 保护）。
    app.post('/api/swarm/patrol/tick', async (req, reply) => {
      security.requireVerified(server.getRequestAuth(req));
      try {
        let body: Record<string, unknown> = {};
        if (req.body !== undefined && req.body !== null) {
          if (!checks.isRecord(req.body)) {
            throw new SwarmError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
          }
          body = req.body;
        }
        let nowMs: number | undefined;
        if (typeof body.nowMs === 'number' && Number.isFinite(body.nowMs)) {
          nowMs = body.nowMs;
        }
        let workspace: string | undefined;
        if (typeof body.workspace === 'string' && body.workspace.trim().length > 0) {
          workspace = body.workspace.trim();
        }
        let owner: string | undefined;
        if (typeof body.owner === 'string' && body.owner.trim().length > 0) {
          owner = body.owner.trim();
        }
        let botId: string | undefined;
        if (typeof body.botId === 'string' && body.botId.trim().length > 0) {
          botId = body.botId.trim();
        }
        let limit: number | undefined;
        if (typeof body.limit === 'number' && Number.isInteger(body.limit) && body.limit > 0) {
          limit = body.limit;
        }
        const tickResult = await this.runPatrolTick({
          nowMs,
          workspace,
          owner,
          botId,
          onlyPastDue: body.onlyPastDue === true,
          limit,
        });
        await reply.code(200).send({
          ok: true,
          ...tickResult,
        });
      } catch (thrownError: unknown) {
        await sendSwarmErrorOrRethrow(thrownError, reply);
      }
    });
  }

  /**
   * 校验并发工作区锁冲突（同时检查全局活跃锁与本批次内部各工人间互斥）并原子登记锁。
   * @param lockEntries 待获取的工作区锁条目列表。
   */
  private acquireLocksAtomically(lockEntries: readonly ActiveWorkspaceLock[]): void {
    const conflicts: WorkspaceLockConflictDetail[] = [];
    const stagedByWs = new Map<string, ActiveWorkspaceLock[]>();

    for (const candidate of lockEntries) {
      //M 1. 检查与当前全局已活跃工作区锁的读写互斥关系。
      const activeWsLocks = this.activeLocks.get(candidate.workspace);
      if (activeWsLocks !== undefined) {
        for (const holder of activeWsLocks.values()) {
          if (isLockModeConflict(candidate.lockMode, holder.lockMode)) {
            conflicts.push({
              workspace: candidate.workspace,
              requestedMode: candidate.lockMode,
              holderBatchId: holder.batchId,
              holderMemberId: holder.memberId,
              holderWorkerName: holder.workerName,
              holderMode: holder.lockMode,
            });
          }
        }
      }

      //M 2. 检查与同批次内前面工人之间的读写互斥关系（如批次内 write+readonly 或 write+write）。
      const batchHolders = stagedByWs.get(candidate.workspace);
      if (batchHolders !== undefined) {
        for (const peerHolder of batchHolders) {
          if (isLockModeConflict(candidate.lockMode, peerHolder.lockMode)) {
            conflicts.push({
              workspace: candidate.workspace,
              requestedMode: candidate.lockMode,
              holderBatchId: peerHolder.batchId,
              holderMemberId: peerHolder.memberId,
              holderWorkerName: peerHolder.workerName,
              holderMode: peerHolder.lockMode,
            });
          }
        }
      }

      const list = batchHolders ?? [];
      list.push(candidate);
      stagedByWs.set(candidate.workspace, list);
    }

    if (conflicts.length > 0) {
      const summary = conflicts
        .map((c) => `${c.workspace}(req=${c.requestedMode},held=${c.holderMode}:${c.holderWorkerName})`)
        .join(', ');
      throw new SwarmLockConflictError(`工作区读写锁冲突（409）：${summary}`, conflicts);
    }

    for (const entry of lockEntries) {
      let wsMap = this.activeLocks.get(entry.workspace);
      if (wsMap === undefined) {
        wsMap = new Map<string, ActiveWorkspaceLock>();
        this.activeLocks.set(entry.workspace, wsMap);
      }
      wsMap.set(entry.lockId, entry);
    }
  }

  /**
   * 补充更新已获取锁条目中的后台子会话 ID（保留代次与锁状态不变）。
   * @param workspace 工作区名称。
   * @param lockId 锁条目 ID。
   * @param childSessionId 后台子会话 ID。
   */
  private updateLockChildSessionId(workspace: string, lockId: string, childSessionId: string): void {
    const wsMap = this.activeLocks.get(workspace);
    if (wsMap === undefined) return;

    const existing = wsMap.get(lockId);
    if (existing === undefined) return;

    wsMap.set(lockId, {
      ...existing,
      childSessionId,
    });
  }

  /**
   * 按唯一 lockId 与可选代次精准释放单个工作区锁（绝不误删迟到回调之外的新世代锁）。
   * @param workspace 工作区名称。
   * @param lockId 锁条目唯一 ID。
   * @param expectedGeneration 可选锁所有权代次（传入时仅当代次匹配才允许释放）。
   * @returns 实际命中并删除返回 true。
   */
  private releaseLockById(workspace: string, lockId: string, expectedGeneration?: number): boolean {
    const wsMap = this.activeLocks.get(workspace);
    if (wsMap === undefined) return false;

    const existing = wsMap.get(lockId);
    if (existing === undefined) return false;

    if (expectedGeneration !== undefined && existing.generation !== expectedGeneration) {
      return false;
    }

    wsMap.delete(lockId);
    if (wsMap.size === 0) {
      this.activeLocks.delete(workspace);
    }
    return true;
  }

  /**
   * 将指定批次名下仍在持有的锁标记为 `draining`（排空中）：保留互斥占有直到工人真正退出，绝不提前放空锁。
   * @param batchId 批次主键 ID。
   */
  private markBatchLocksDraining(batchId: string): void {
    for (const wsMap of this.activeLocks.values()) {
      for (const entry of wsMap.values()) {
        if (entry.batchId === batchId) {
          entry.lockState = 'draining';
        }
      }
    }
  }

  /**
   * 释放指定蜂群批次名下持有的全部工作区锁（仅用于无在途工人、启动回滚或全员退出后的最终清扫）。
   * @param batchId 批次主键 ID。
   */
  private releaseBatchLocks(batchId: string): void {
    for (const [wsName, wsMap] of this.activeLocks.entries()) {
      for (const [lockId, entry] of wsMap.entries()) {
        if (entry.batchId === batchId) {
          wsMap.delete(lockId);
        }
      }
      if (wsMap.size === 0) {
        this.activeLocks.delete(wsName);
      }
    }
  }

  /**
   * 为单个工人派生后台子会话：常规静态父会话走 `bots.spawnBackgroundSession`，
   * 若父会话正处于运行态（如从前台工具 `swarm_spawn` 内部调用）则无锁安全分叉以规避 `sessionQueue` 死锁。
   * @param params 分叉上下文参数。
   * @returns 新子会话 ID 与溯源血缘字段。
   */
  private async createChildBackgroundSession(params: {
    readonly botsService: BotsService;           /** 机器人编排服务 */
    readonly sessionsService: SessionManager;    /** 内存会话管理服务 */
    readonly parentSessionId: string;            /** 前台父会话 ID */
    readonly memParent: Session | undefined;     /** 内存中的父会话实例 */
    readonly dbParentExists: boolean;            /** 父会话是否已在 bots 库落盘 */
    readonly parentIsRunning: boolean;           /** 父会话当前是否正持有 sessionQueue */
    readonly originSessionId: string;            /** 初始源会话 ID */
    readonly forkFromNodeId: string;             /** 可选分叉锚点节点 ID */
    readonly maxMessages?: number;               /** 最近消息携带上限 */
    readonly batchId: string;                    /** 所属批次 ID */
    readonly plan: PreparedWorkerPlan;           /** 已校验的工人计划 */
  }): Promise<{ readonly childSessionId: string; readonly originSessionId: string; readonly forkFromNodeId: string }> {
    //M 常规空闲/已结束父会话：直接委托 bots.spawnBackgroundSession 完成节点分叉。
    if (params.dbParentExists && !params.parentIsRunning) {
      const forked = await params.botsService.spawnBackgroundSession({
        parentSessionId: params.parentSessionId,
        forkFromNodeId: params.forkFromNodeId || undefined,
        targetBotId: params.plan.botId,
        workspace: params.plan.workspace,
        taskId: params.plan.taskId ?? undefined,
        brief: params.plan.brief,
        tags: ['swarm', params.batchId, params.plan.workerName],
        thinkingEffort: params.plan.thinkingEffort,
        maxMessages: params.maxMessages,
      });
      return {
        childSessionId: forked.sessionId,
        originSessionId: forked.originSessionId,
        forkFromNodeId: forked.forkFromNodeId,
      };
    }

    //M 父会话正在运行中（如工具调用内部）：避开父会话串行队列死锁，构造隔离的后台子会话快照。
    const maxLimit = params.maxMessages ?? DEFAULT_FORK_MESSAGES_LIMIT;
    const rawMessages: readonly SessionMessage[] = params.memParent?.messages ?? [];
    let slicedMessages = [...rawMessages];
    if (slicedMessages.length > maxLimit) {
      slicedMessages = slicedMessages.slice(slicedMessages.length - maxLimit);
    }
    const clonedMessages = JSON.parse(JSON.stringify(slicedMessages)) as SessionMessage[];

    let resolvedNodeId = params.forkFromNodeId;
    if (resolvedNodeId.length === 0 && params.dbParentExists) {
      const msgRows = await params.botsService.listSessionMessages(params.parentSessionId);
      for (let idx = msgRows.length - 1; idx >= 0; idx -= 1) {
        if (msgRows[idx].turnNodeId.length > 0) {
          resolvedNodeId = msgRows[idx].turnNodeId;
          break;
        }
      }
    }

    const childSessionId = `ses_${crypto.randomBytes(6).toString('hex')}`;
    const childMeta: Record<string, unknown> = {
      brief: params.plan.brief,
      tags: ['swarm', params.batchId, params.plan.workerName],
      maxThinkingEffort: params.plan.thinkingEffort,
    };
    const nowMs = Date.now();

    if (params.dbParentExists) {
      await this.ctx.db.insert(botsSchema.botSessionsTable, {
        id: childSessionId,
        botId: params.plan.botId,
        botName: params.plan.botName,
        workspace: params.plan.workspace,
        model: params.plan.model,
        state: 'idle',
        steps: 0,
        reply: '',
        transcriptJson: JSON.stringify(clonedMessages),
        metaJson: JSON.stringify(childMeta),
        kind: 'background',
        originSessionId: params.originSessionId,
        forkFromNodeId: resolvedNodeId,
        taskId: params.plan.taskId ?? '',
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    }

    params.sessionsService.create({
      id: childSessionId,
      kind: 'background',
      model: params.plan.model,
      seed: {
        state: 'idle',
        steps: 0,
        reply: '',
        messages: clonedMessages,
        meta: childMeta,
      },
    });

    return {
      childSessionId,
      originSessionId: params.originSessionId,
      forkFromNodeId: resolvedNodeId,
    };
  }

  /**
   * 并发执行单个蜂群子任务，完成后更新成员状态并确保精确释放自身工作区锁。
   * @param runtimeBatch 所属在途批次运行态。
   * @param plan 子任务执行计划。
   * @param controller 当前子任务独立中止控制器。
   */
  private async executeWorkerTask(
    runtimeBatch: RuntimeSwarmBatch,
    plan: PreparedWorkerPlan,
    controller: AbortController,
  ): Promise<void> {
    try {
      if (runtimeBatch.aborted || controller.signal.aborted || this.disposed) return;

      const execCtx: SwarmWorkerExecutionContext = {
        batchId: runtimeBatch.batchId,
        memberId: plan.memberId,
        workerName: plan.workerName,
        botId: plan.botId,
        workspace: plan.workspace,
        lockMode: plan.lockMode,
        childSessionId: plan.childSessionId,
        originSessionId: runtimeBatch.originSessionId,
        forkFromNodeId: runtimeBatch.forkFromNodeId,
        taskId: plan.taskId,
        prompt: plan.prompt,
        signal: controller.signal,
      };
      const executorFn = plan.executor ?? runtimeBatch.batchExecutor ?? this.runtimeConfig.workerExecutor;
      let replyText = '';
      let outcomeStatus: 'done' | 'failed' = 'done';
      let errorText = '';

      if (executorFn !== undefined) {
        const customOut = await executorFn(execCtx);
        if (typeof customOut === 'string') {
          replyText = customOut;
        }
        if (typeof customOut !== 'string') {
          replyText = customOut.reply;
          if (customOut.status === 'failed') {
            outcomeStatus = 'failed';
            errorText = customOut.error ?? (customOut.reply || '子任务执行失败');
          }
        }
      }
      if (executorFn === undefined) {
        const botsService = this.requireBotsService();
        const recvResult = await botsService.receiveMessage({
          bot: plan.botId,
          text: plan.prompt,
          from: `swarm:${runtimeBatch.batchId}`,
          workspace: plan.workspace,
          sessionId: plan.childSessionId,
          kind: 'background',
          taskId: plan.taskId ?? undefined,
          thinkingEffort: plan.thinkingEffort,
        });
        replyText = recvResult.reply;
        if (!recvResult.ok) {
          outcomeStatus = 'failed';
          errorText = recvResult.reply || `后台子会话状态异常：${recvResult.status}`;
        }
      }

      if (runtimeBatch.aborted || controller.signal.aborted) return;

      await this.recordMemberTerminalState({
        batchId: runtimeBatch.batchId,
        memberId: plan.memberId,
        status: outcomeStatus,
        reply: replyText,
        error: errorText,
      });
    } catch (workerErr: unknown) {
      if (runtimeBatch.aborted || controller.signal.aborted) return;

      const errSummary = sessionHelpers.getErrorSummary(workerErr);
      await this.recordMemberTerminalState({
        batchId: runtimeBatch.batchId,
        memberId: plan.memberId,
        status: 'failed',
        reply: '',
        error: errSummary,
      });
    } finally {
      this.releaseLockById(plan.workspace, plan.lockId, plan.lockGeneration);
      this.activeSessionSignals.delete(plan.childSessionId);
    }
  }

  /**
   * 在批次串行写入锁内原子更新子成员终态与批次完成计数，避免并发工人相互覆盖计数。
   * @param params 成员终态写入参数。
   */
  private async recordMemberTerminalState(params: {
    readonly batchId: string;              /** 所属批次 ID */
    readonly memberId: string;             /** 子成员主键 ID */
    readonly status: 'done' | 'failed';    /** 成员终态 */
    readonly reply: string;                /** 结果文本 */
    readonly error: string;                /** 失败原因文本 */
  }): Promise<void> {
    await this.batchWriteQueue.run(params.batchId, async () => {
      const runtimeBatch = this.activeBatches.get(params.batchId);
      if (runtimeBatch === undefined || runtimeBatch.aborted) return;

      const nowMs = Date.now();
      await this.ctx.db.updateWhere(
        schema.swarmMembersTable,
        {
          status: params.status,
          reply: params.reply,
          error: params.error,
          updatedAt: nowMs,
        },
        { id: params.memberId },
      );

      const memberRows = await this.ctx.db.findMany(schema.swarmMembersTable, {
        where: { batchId: params.batchId },
      });
      let completedWorkers = 0;
      let failedWorkers = 0;
      for (const row of memberRows) {
        if (row.status === 'done') {
          completedWorkers += 1;
        }
        if (row.status === 'failed' || row.status === 'aborted') {
          failedWorkers += 1;
        }
      }
      await this.ctx.db.updateWhere(
        schema.swarmBatchesTable,
        {
          completedWorkers,
          failedWorkers,
          updatedAt: nowMs,
        },
        { id: params.batchId },
      );
    });
  }

  /**
   * 全部子任务结束后在串行写入锁内将批次收敛为终态（done / failed）并唤醒等待方。
   * @param runtimeBatch 在途批次运行态对象。
   */
  private async finalizeBatchIfNeeded(runtimeBatch: RuntimeSwarmBatch): Promise<void> {
    let completedRecord: SwarmBatchRecord | undefined;
    await this.batchWriteQueue.run(runtimeBatch.batchId, async () => {
      if (runtimeBatch.finalized || runtimeBatch.aborted) return;

      runtimeBatch.finalized = true;
      const batchRow = await this.ctx.db.findOne(schema.swarmBatchesTable, { id: runtimeBatch.batchId });
      if (batchRow === undefined) return;

      const memberRows = await this.ctx.db.findMany(schema.swarmMembersTable, {
        where: { batchId: runtimeBatch.batchId },
        orderBy: 'createdAt',
        orderDir: 'asc',
      });
      const memberRecords = memberRows.map((row) => toSwarmMemberRecord(row));
      let completedWorkers = 0;
      let failedWorkers = 0;
      for (const rec of memberRecords) {
        if (rec.status === 'done') {
          completedWorkers += 1;
        }
        if (rec.status === 'failed' || rec.status === 'aborted') {
          failedWorkers += 1;
        }
      }

      let finalStatus: SwarmBatchStatus = 'done';
      if (failedWorkers > 0) {
        finalStatus = 'failed';
      }
      const nowMs = Date.now();
      const summaryText = buildBatchSummaryText(memberRecords);
      await this.ctx.db.updateWhere(
        schema.swarmBatchesTable,
        {
          status: finalStatus,
          completedWorkers,
          failedWorkers,
          summary: summaryText,
          updatedAt: nowMs,
          finishedAt: nowMs,
        },
        { id: runtimeBatch.batchId },
      );

      this.releaseBatchLocks(runtimeBatch.batchId);
      runtimeBatch.cleanupParentSignal?.();
      this.activeBatches.delete(runtimeBatch.batchId);
      completedRecord = toSwarmBatchRecord(
        {
          ...batchRow,
          status: finalStatus,
          completedWorkers,
          failedWorkers,
          summary: summaryText,
          updatedAt: nowMs,
          finishedAt: nowMs,
        },
        memberRecords,
      );
    });

    if (completedRecord !== undefined) {
      runtimeBatch.resolveWait(completedRecord);
      this.ctx.emit('swarm/batch-completed', completedRecord);
    }
  }

  /**
   * 同步执行内存级联中止：标记 aborted、将批次锁标记为 `draining`（排空中，不提前释放锁）、
   * 触发全部 AbortController 并喊停子 Session；锁仅在子任务真实退出后释放。
   * @param runtimeBatch 在途批次运行态对象。
   * @param reason 中止原因说明。
   */
  private triggerRuntimeAbort(runtimeBatch: RuntimeSwarmBatch, reason: string): void {
    if (runtimeBatch.aborted) return;

    runtimeBatch.aborted = true;
    runtimeBatch.abortReason = reason;
    runtimeBatch.cleanupParentSignal?.();
    this.markBatchLocksDraining(runtimeBatch.batchId);

    const abortErr = new SwarmError(409, 'BATCH_ABORTED', reason);
    for (const controller of runtimeBatch.workerControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(abortErr);
      }
    }

    const sessionsService = this.ctx.get('sessions');
    for (const childSessionId of runtimeBatch.childSessionIds.values()) {
      this.activeSessionSignals.delete(childSessionId);
      if (sessionsService !== undefined) {
        const childSession = sessionsService.get(childSessionId);
        if (childSession !== undefined && childSession.row.state === 'running') {
          childSession.stop(reason);
        }
      }
    }
  }

  /**
   * 先在串行锁外等待全批子任务彻底退出（释放各自持有锁），再在串行锁内落库中止终态并唤醒 waitBatch。
   * @param batchId 批次主键 ID。
   * @param reason 中止原因。
   * @returns 中止落库后的批次快照。
   */
  private async finalizeAbortInDb(batchId: string, reason: string): Promise<SwarmBatchRecord> {
    let abortedRecord!: SwarmBatchRecord;
    let newlyAborted = false;
    const runtimeBatch = this.activeBatches.get(batchId);

    //G 严格先等待正在排空的在途子工人退出并完成自身收尾，再允许释放锁与结算批次终态（杜绝与 batchWriteQueue 互锁）。
    if (!this.disposed && runtimeBatch?.workersSettledPromise !== undefined) {
      await runtimeBatch.workersSettledPromise;
    }

    await this.batchWriteQueue.run(batchId, async () => {
      const batchRow = await this.ctx.db.findOne(schema.swarmBatchesTable, { id: batchId });
      if (batchRow === undefined) {
        throw new SwarmError(404, 'BATCH_NOT_FOUND', `未找到蜂群批次：${batchId}`);
      }

      const memberRows = await this.ctx.db.findMany(schema.swarmMembersTable, {
        where: { batchId },
        orderBy: 'createdAt',
        orderDir: 'asc',
      });

      //G 若批次已在排空期间由 finalizeBatchIfNeeded / 前序中止收敛为终态，直接返回既有终态快照不覆写。
      if (batchRow.status !== 'running' || runtimeBatch?.finalized === true) {
        this.releaseBatchLocks(batchId);
        if (runtimeBatch !== undefined) {
          this.activeBatches.delete(batchId);
        }
        abortedRecord = toSwarmBatchRecord(
          batchRow,
          memberRows.map((row) => toSwarmMemberRecord(row)),
        );
        return;
      }

      const nowMs = Date.now();
      const updatedMemberRows: SwarmMemberRow[] = [];

      for (const row of memberRows) {
        if (row.status === 'pending' || row.status === 'running') {
          await this.ctx.db.updateWhere(
            schema.swarmMembersTable,
            {
              status: 'aborted',
              error: reason,
              updatedAt: nowMs,
            },
            { id: row.id },
          );
          updatedMemberRows.push({
            ...row,
            status: 'aborted',
            error: reason,
            updatedAt: nowMs,
          });
          continue;
        }
        updatedMemberRows.push(row);
      }

      const memberRecords = updatedMemberRows.map((row) => toSwarmMemberRecord(row));
      let completedWorkers = 0;
      let failedWorkers = 0;
      for (const rec of memberRecords) {
        if (rec.status === 'done') {
          completedWorkers += 1;
        }
        if (rec.status === 'failed' || rec.status === 'aborted') {
          failedWorkers += 1;
        }
      }
      const summaryText = buildBatchSummaryText(memberRecords);
      await this.ctx.db.updateWhere(
        schema.swarmBatchesTable,
        {
          status: 'aborted',
          completedWorkers,
          failedWorkers,
          summary: summaryText,
          updatedAt: nowMs,
          finishedAt: nowMs,
        },
        { id: batchId },
      );

      this.releaseBatchLocks(batchId);
      if (runtimeBatch !== undefined) {
        runtimeBatch.finalized = true;
        this.activeBatches.delete(batchId);
      }

      newlyAborted = true;
      abortedRecord = toSwarmBatchRecord(
        {
          ...batchRow,
          status: 'aborted',
          completedWorkers,
          failedWorkers,
          summary: summaryText,
          updatedAt: nowMs,
          finishedAt: nowMs,
        },
        memberRecords,
      );
    });

    if (runtimeBatch !== undefined) {
      runtimeBatch.resolveWait(abortedRecord);
    }
    if (newlyAborted) {
      this.ctx.emit('swarm/batch-aborted', abortedRecord);
    }
    return abortedRecord;
  }

  /**
   * 处理刚落库即发现父信号已中止的边界情况：立即清理锁并将批次标为 aborted。
   * @param batchId 批次 ID。
   * @param reason 中止原因。
   * @returns 已中止批次快照。
   */
  private async abortAfterCreate(batchId: string, reason: string): Promise<SwarmBatchRecord> {
    this.releaseBatchLocks(batchId);
    return this.finalizeAbortInDb(batchId, reason);
  }

  /**
   * 按配置周期启动不阻塞进程退出的后台巡检定时器（默认 patrolIntervalMs=0 不开启）。
   */
  private startPatrolTimerIfConfigured(): void {
    const intervalMs = this.runtimeConfig.patrolIntervalMs;
    if (intervalMs <= 0) return;

    this.patrolTimer = setInterval(() => {
      if (this.disposed || this.patrolTimerRunning) return;

      this.patrolTimerRunning = true;
      void this.runPatrolTick()
        .catch((err: unknown) => {
          console.warn(`[swarm] 后台定时巡检异常：${sessionHelpers.getErrorSummary(err)}`);
        })
        .finally(() => {
          this.patrolTimerRunning = false;
        });
    }, intervalMs);
    this.patrolTimer.unref();
  }

  /**
   * 解析巡检任务应选用的机器人配置。
   * @param botsService 机器人编排服务。
   * @param candidate 巡检候选任务记录。
   * @param overrideBotId 调用方显式指定机器人 ID。
   * @returns 匹配的机器人配置或 undefined。
   */
  private resolvePatrolBot(
    botsService: BotsService,
    candidate: TaskRecord,
    overrideBotId?: string,
  ): checks.BotConfig | undefined {
    if (overrideBotId !== undefined && overrideBotId.trim().length > 0) {
      return botsService.getBot(overrideBotId.trim());
    }
    if (candidate.owner.length > 0) {
      const ownerBot = botsService.getBot(candidate.owner);
      if (ownerBot !== undefined) return ownerBot;
    }
    if (this.runtimeConfig.patrolBotId !== undefined) {
      return botsService.getBot(this.runtimeConfig.patrolBotId);
    }
    return botsService.getBot();
  }

  /**
   * 解析巡检任务生效的安全工作区名称（空串回退至机器人默认工作区，未登记返回 undefined）。
   * @param workspacesService 工作区服务。
   * @param taskWorkspace 任务声明的工作区。
   * @param botDefaultWorkspace 机器人默认工作区。
   * @returns 合法工作区名称或 undefined。
   */
  private resolvePatrolWorkspace(
    workspacesService: WorkspaceManager,
    taskWorkspace: string,
    botDefaultWorkspace: string,
  ): string | undefined {
    let targetWs = botDefaultWorkspace;
    if (taskWorkspace.trim().length > 0) {
      targetWs = taskWorkspace.trim();
    }
    const info = workspacesService.getWorkspace(targetWs);
    if (info === undefined) return undefined;

    return info.name;
  }

  /**
   * 获取必需的 bots 服务实例，未挂载时显式抛出 503。
   * @returns BotsService 实例。
   */
  private requireBotsService(): BotsService {
    const botsService = this.ctx.get('bots');
    if (botsService === undefined) {
      throw new SwarmError(503, 'SERVICE_UNAVAILABLE', 'bots 服务未就绪');
    }
    return botsService;
  }

  /**
   * 获取必需的 workspaces 服务实例，未挂载时显式抛出 503。
   * @returns Workspaces 服务实例。
   */
  private requireWorkspacesService(): WorkspaceManager {
    const workspacesService = this.ctx.get('workspaces');
    if (workspacesService === undefined) {
      throw new SwarmError(503, 'SERVICE_UNAVAILABLE', 'workspaces 服务未就绪');
    }
    return workspacesService;
  }

  /**
   * 获取必需的 sessions 骨架服务实例，未挂载时显式抛出 503。
   * @returns Sessions 服务实例。
   */
  private requireSessionsService(): SessionManager {
    const sessionsService = this.ctx.get('sessions');
    if (sessionsService === undefined) {
      throw new SwarmError(503, 'SERVICE_UNAVAILABLE', 'sessions 服务未就绪');
    }
    return sessionsService;
  }

  /**
   * 向 `ctx.tools` 注册 4 个受控蜂群工具：
   * `swarm_spawn`（`sessionKinds: ['front']` 硬防后台套娃）、`swarm_wait`、`swarm_abort`、`swarm_status`。
   */
  private registerTools(): void {
    if (this.toolsRegistered) return;

    const toolsService: Tools | undefined = this.ctx.get('tools');
    if (toolsService === undefined) return;

    this.toolsRegistered = true;

    //M 1. swarm_spawn：仅限前台会话（sessionKinds: ['front']）派生后台蜂群，硬防后台套娃。
    toolsService.register({
      name: 'swarm_spawn',
      description: '从当前前台会话并发派生后台蜂群子会话（maxDepth=1 硬防后台套娃，自动校验工作区读写锁）。',
      parameters: {
        type: 'object',
        properties: {
          forkFromNodeId: { type: 'string', description: '可选分叉锚点 turnNodeId（省略取最新节点）' },
          maxMessages: { type: 'integer', minimum: 1, description: '可选分叉携带父会话最近消息条数上限' },
          workers: {
            type: 'array',
            minItems: 1,
            description: '后台子任务工人定义列表',
            items: {
              type: 'object',
              properties: {
                workerName: { type: 'string', description: '工人角色名称' },
                botId: { type: 'string', description: '可选执行机器人 ID 或名称' },
                workspace: { type: 'string', description: '可选绑定授权工作区名称' },
                lockMode: {
                  type: 'string',
                  enum: [...schema.SWARM_LOCK_MODES],
                  description: '工作区锁模式：readonly（可并发）或 write（独占互斥）',
                },
                prompt: { type: 'string', description: '派发给后台子会话的任务提示词（必填）' },
                brief: { type: 'string', description: '可选精简任务简报' },
                taskId: { type: 'string', description: '可选关联任务 ID' },
                thinkingEffort: {
                  type: 'string',
                  enum: ['minimal', 'low', 'medium', 'high', 'xhigh'],
                  description: '可选后台思考强度（默认 high）',
                },
              },
              required: ['prompt'],
              additionalProperties: false,
            },
          },
        },
        required: ['workers'],
        additionalProperties: false,
      },
      requiredParams: ['workers'],
      sessionKinds: ['front'],
      /** 执行受控 swarm_spawn 工具调用（仅前台会话可用）。 */
      run: async (args, session, signal) => {
        if (!Array.isArray(args.workers)) {
          throw new SwarmError(400, 'BAD_INPUT', 'workers 必须为数组');
        }
        const workers: SpawnSwarmWorkerInput[] = [];
        for (const rawEntry of args.workers) {
          if (!checks.isRecord(rawEntry)) {
            throw new SwarmError(400, 'BAD_INPUT', 'workers 每项必须为对象');
          }
          workers.push({
            workerName: rawEntry.workerName as string | undefined,
            botId: rawEntry.botId as string | undefined,
            workspace: rawEntry.workspace as string | undefined,
            lockMode: rawEntry.lockMode as SwarmLockMode | undefined,
            prompt: rawEntry.prompt as string | undefined,
            brief: rawEntry.brief as string | undefined,
            taskId: rawEntry.taskId as string | undefined,
            thinkingEffort: rawEntry.thinkingEffort as ThinkingEffort | undefined,
          });
        }

        let forkFromNodeId: string | undefined;
        if (typeof args.forkFromNodeId === 'string' && args.forkFromNodeId.trim().length > 0) {
          forkFromNodeId = args.forkFromNodeId.trim();
        }
        let maxMessages: number | undefined;
        if (typeof args.maxMessages === 'number') {
          maxMessages = args.maxMessages;
        }
        const batch = await this.spawnBatch({
          parentSessionId: session.row.id,
          forkFromNodeId,
          maxMessages,
          workers,
          signal,
        });
        return JSON.stringify({ ok: true, batch }, null, 2);
      },
    });

    //M 2. swarm_wait：等待指定蜂群批次全部工人完成或超时返回聚合快照。
    toolsService.register({
      name: 'swarm_wait',
      description: '等待指定蜂群批次汇合完成或超时返回当前汇总快照。',
      parameters: {
        type: 'object',
        properties: {
          batchId: { type: 'string', description: '待等待汇合的蜂群批次 ID（必填）' },
          timeoutMs: { type: 'integer', minimum: 1, description: '可选最大等待超时毫秒数' },
        },
        required: ['batchId'],
        additionalProperties: false,
      },
      requiredParams: ['batchId'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 swarm_wait 工具调用。 */
      run: async (args) => {
        let timeoutMs: number | undefined;
        if (typeof args.timeoutMs === 'number') {
          timeoutMs = args.timeoutMs;
        }
        const batch = await this.waitBatch({
          batchId: args.batchId as string,
          timeoutMs,
        });
        return JSON.stringify({ ok: true, batch }, null, 2);
      },
    });

    //M 3. swarm_abort：级联中止指定蜂群批次并立即释放工作区读写锁。
    toolsService.register({
      name: 'swarm_abort',
      description: '级联中止指定蜂群批次下全部在途后台子会话并立刻释放工作区读写锁。',
      parameters: {
        type: 'object',
        properties: {
          batchId: { type: 'string', description: '待中止的蜂群批次 ID（必填）' },
          reason: { type: 'string', description: '可选中止原因说明' },
        },
        required: ['batchId'],
        additionalProperties: false,
      },
      requiredParams: ['batchId'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 swarm_abort 工具调用。 */
      run: async (args) => {
        let reason: string | undefined;
        if (typeof args.reason === 'string' && args.reason.trim().length > 0) {
          reason = args.reason.trim();
        }
        const batch = await this.abortBatch({
          batchId: args.batchId as string,
          reason,
        });
        return JSON.stringify({ ok: true, batch }, null, 2);
      },
    });

    //M 4. swarm_status：只读查看蜂群批次状态、子成员进度与当前活跃工作区读写锁。
    toolsService.register({
      name: 'swarm_status',
      description: '查询蜂群批次执行进度、成员明细与当前活跃工作区读写锁快照（只读）。',
      parameters: {
        type: 'object',
        properties: {
          batchId: { type: 'string', description: '可选指定查询的蜂群批次 ID' },
          parentSessionId: { type: 'string', description: '可选按父会话 ID 筛选批次' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: '可选列表返回条数上限' },
        },
        additionalProperties: false,
      },
      requiredParams: [],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行只读 swarm_status 工具调用。 */
      run: async (args) => {
        const locks = this.getActiveWorkspaceLocks();
        if (typeof args.batchId === 'string' && args.batchId.trim().length > 0) {
          const batch = await this.getBatch({ batchId: args.batchId.trim() });
          if (batch === undefined) {
            throw new SwarmError(404, 'BATCH_NOT_FOUND', `未找到蜂群批次：${args.batchId.trim()}`);
          }
          return JSON.stringify({ ok: true, batch, locks }, null, 2);
        }

        let parentSessionId: string | undefined;
        if (typeof args.parentSessionId === 'string' && args.parentSessionId.trim().length > 0) {
          parentSessionId = args.parentSessionId.trim();
        }
        let limit: number | undefined;
        if (typeof args.limit === 'number') {
          limit = args.limit;
        }
        const batches = await this.listBatches({ parentSessionId, limit });
        return JSON.stringify({ ok: true, count: batches.length, batches, locks }, null, 2);
      },
    });
  }
}

/** 内部引用的 workspaces 服务类型别名。 */
type WorkspaceManager = cordis.Context['workspaces'];

/** 内部引用的 sessions 服务类型别名。 */
type SessionManager = cordis.Context['sessions'];

/** mountSwarm 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountSwarmInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/**
 * 幂等挂载 swarm 后台蜂群协同与零 Token 巡检服务，并异步执行 `#762` schema_version 校验与工具注册。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export async function mountSwarm(input: MountSwarmInput): Promise<void> {
  if (input.ctx.get('swarm') !== undefined) return;

  const service = new SwarmService(input.ctx, input.rawConfig);
  await service.init();
}
