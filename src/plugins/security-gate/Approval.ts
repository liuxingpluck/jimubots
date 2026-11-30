/**
 * 统一审批闸门与工单管理核心模块（Cordis Service: approval，归属 security-gate 插件）：
 * 严守 SEC-01（所有审批决议强制走 security.decideApproval / requireVerified，严禁 trustedIp 伪造自批），
 * 支持可选低思考决策预审（decision.judge）协同、异步等待与超时自动拒绝、http/register 受保护路由及 dispose 全量唤醒清理。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { DecisionJudgeResult, DecisionService } from './Decision.ts';

declare module 'cordis' {
  interface Context {
    approval: ApprovalService;  /** 统一审批闸门与工单管理服务 */
  }
  interface Events {
    'approval/requested'(record: ApprovalRecord): void;    /** 新建待审批工单通知 */
    'approval/decided'(record: ApprovalRecord): void;      /** 审批工单决议落定通知 */
  }
}

/** 默认审批等待超时上限（毫秒）。 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;

/** 内存中保留的历史审批工单最大条数（防止长跑无界增长，pending 条目永不淘汰）。 */
const MAX_APPROVAL_RECORDS = 500;

/** 审批工单生命周期状态。 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'timeout' | 'cancelled';

/** 合法审批状态集合（用于接口参数校验）。 */
const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>([
  'pending',      /** 等待已核验人员审批 */
  'approved',     /** 已通过合法核验并批准 */
  'rejected',     /** 已被合法核验人员明确拒绝 */
  'timeout',      /** 等待超时后自动拒绝 */
  'cancelled',    /** 会话中止或服务关闭取消 */
]);

/** requestApproval 单对象入参（遵循 `#783` 规范）。 */
export interface RequestApprovalInput {
  readonly kind: string;                  /** 审批类型（如 write_file / run_command / command） */
  readonly summary: string;               /** 一句话审批摘要 */
  readonly detail: string;                /** 详细上下文（命令、路径或内容概要） */
  readonly sessionId: string;             /** 发起审批的会话 ID */
  readonly botId: string;                 /** 所属机器人 ID */
  readonly workspace: string;             /** 关联授权工作区名称 */
  readonly timeoutMs?: number;            /** 可选等待审批超时毫秒数 */
  readonly decisionModel?: string;        /** 可选指定预审低思考模型标识 */
  readonly decisionTimeoutMs?: number;    /** 可选指定预审模型超时毫秒数 */
  readonly signal?: AbortSignal;          /** 可选外部中止控制信号 */
}

/** decideApproval 单对象入参（遵循 `#783` 规范）。 */
export interface DecideApprovalInput {
  readonly auth: security.AuthContext;    /** HTTP/调用方鉴权上下文（SEC-01 唯一可信依据） */
  readonly requestId: string;             /** 目标审批工单 ID */
  readonly approve: boolean;              /** 是否批准执行 */
  readonly note?: string;                 /** 可选审批意见备注 */
  readonly trustedIp?: boolean;           /** 伪造可信标记兼容透传（SEC-01 严禁跳过核验） */
}

/** listApprovals 单对象入参（遵循 `#783` 规范）。 */
export interface ListApprovalsInput {
  readonly status?: ApprovalStatus;    /** 可选按工单状态过滤 */
}

/** getApproval 单对象入参（遵循 `#783` 规范）。 */
export interface GetApprovalInput {
  readonly requestId: string;    /** 待查询的审批工单 ID */
}

/** mountApproval 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountApprovalInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** 审批工单完整记录快照。 */
export interface ApprovalRecord {
  readonly id: string;                        /** 审批工单唯一 ID */
  readonly kind: string;                      /** 审批动作类型 */
  readonly summary: string;                   /** 一句话审批摘要 */
  readonly detail: string;                    /** 审批动作详情 */
  readonly sessionId: string;                 /** 所属会话 ID */
  readonly botId: string;                     /** 所属机器人 ID */
  readonly workspace: string;                 /** 关联授权工作区名称 */
  status: ApprovalStatus;                     /** 当前审批状态 */
  approved: boolean;                          /** 是否已获合法批准（仅 approved 为 true） */
  note: string;                               /** 审批备注或拒绝/超时/取消原因 */
  readonly decision?: DecisionJudgeResult;    /** 可选低思考决策模型预审评分与大白话理由 */
  readonly createdAt: number;                 /** 工单创建毫秒时间戳 */
  decidedAt: number | null;                   /** 工单落定毫秒时间戳 */
  readonly expiresAt: number;                 /** 自动超时截止毫秒时间戳 */
}

/** 内部挂起等待审批决议的异步句柄（确保超时与 dispose 时彻底清理）。 */
interface PendingApprovalWaiter {
  readonly timer: ReturnType<typeof setTimeout>;         /** 超时自动拒绝定时器 */
  readonly resolve: (record: ApprovalRecord) => void;    /** 唤醒挂起 Promise 的回调 */
  readonly removeAbortListener: () => void;              /** 解除外部 AbortSignal 监听的清理函数 */
}

/** 带 HTTP 状态码与错误码的审批业务异常（供 Server.ts 统一映射响应）。 */
export class ApprovalHttpError extends Error {
  readonly statusCode: number;    /** HTTP 建议状态码（400 / 404 / 409） */
  readonly code: string;          /** 结构化错误码 */

  /**
   * 构造审批 HTTP 业务异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 错误标识码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ApprovalHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * 判断可选 AbortSignal 是否处于已中止状态（规避 TS 跨 await 误收窄问题）。
 * @param signal 可选外部中止信号。
 * @returns 已中止返回 true。
 */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * 深拷贝单条审批记录快照，防止外部调用方直接篡改内部状态。
 * @param record 原始审批工单记录。
 * @returns 只读字段独立的快照副本。
 */
function cloneApprovalRecord(record: ApprovalRecord): ApprovalRecord {
  return {
    id: record.id,                  /** 审批工单唯一 ID */
    kind: record.kind,              /** 审批动作类型 */
    summary: record.summary,        /** 一句话审批摘要 */
    detail: record.detail,          /** 审批动作详情 */
    sessionId: record.sessionId,    /** 所属会话 ID */
    botId: record.botId,            /** 所属机器人 ID */
    workspace: record.workspace,    /** 关联授权工作区名称 */
    status: record.status,          /** 当前审批状态 */
    approved: record.approved,      /** 是否已获合法批准 */
    note: record.note,              /** 审批备注 */
    decision: record.decision,      /** 可选预审结果快照 */
    createdAt: record.createdAt,    /** 创建时间戳 */
    decidedAt: record.decidedAt,    /** 决议时间戳 */
    expiresAt: record.expiresAt,    /** 超时截止时间戳 */
  };
}

/**
 * approval 插件配置结构。
 */
interface ApprovalRuntimeConfig {
  readonly defaultTimeoutMs: number;    /** 默认审批等待超时毫秒数 */
}

/**
 * 解析 approval 插件配置项。
 * @param rawConfig 插件挂载参数。
 * @returns 归一化审批配置。
 */
function parseApprovalConfig(rawConfig: unknown): ApprovalRuntimeConfig {
  let defaultTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS;
  if (checks.isRecord(rawConfig)) {
    const rawTimeout = rawConfig.timeoutMs ?? rawConfig.timeout_ms;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      defaultTimeoutMs = Math.floor(rawTimeout);
    }
  }
  return {
    defaultTimeoutMs,    /** 归一化默认审批超时毫秒数 */
  };
}

/**
 * 安全提取单值 HTTP 请求头字符串（数组取首项）。
 * @param rawHeader Fastify 原始请求头值。
 * @returns 归一化字符串或 undefined。
 */
function readHeaderString(rawHeader: string | readonly string[] | undefined): string | undefined {
  if (typeof rawHeader === 'string') return rawHeader;
  if (Array.isArray(rawHeader) && typeof rawHeader[0] === 'string') return rawHeader[0];

  return undefined;
}

/**
 * 统一审批闸门与工单管理服务（Cordis Service: approval）。
 */
export class ApprovalService extends cordis.Service {
  private readonly records = new Map<string, ApprovalRecord>();           /** 工单 ID → 审批工单记录 */
  private readonly waiters = new Map<string, PendingApprovalWaiter>();    /** 工单 ID → 挂起异步等待句柄 */
  private readonly defaultTimeoutMs: number;                              /** 默认审批等待超时毫秒数 */
  private disposed = false;                                               /** 插件是否已卸载停机 */

  /**
   * 初始化审批闸门服务：监听 http/register 挂载受 SEC-01 保护路由，并在卸载时唤醒全部挂起 Promise。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'approval');
    this.defaultTimeoutMs = parseApprovalConfig(rawConfig).defaultTimeoutMs;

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
   * 发起审批请求并异步等待核验决议：
   * 若挂载了 decision 服务则先附带预审评分与理由，但高风险动作绝不凭模型自批绕过 SEC-01；
   * 超时或服务卸载时自动拒绝并唤醒 Promise，杜绝悬挂与内存泄漏。
   * @param input 单对象审批申请入参。
   * @returns 终态审批工单记录（approved 为 true 表示已通过核验放行）。
   */
  async requestApproval(input: RequestApprovalInput): Promise<ApprovalRecord> {
    const cleanKind = input.kind.trim();
    const cleanSummary = input.summary.trim();
    const cleanSessionId = input.sessionId.trim();
    const cleanWorkspace = input.workspace.trim();
    if (
      cleanKind.length === 0
      || cleanSummary.length === 0
      || cleanSessionId.length === 0
      || cleanWorkspace.length === 0
    ) {
      throw new ApprovalHttpError(
        400,
        'invalid_approval_request',
        'requestApproval 要求非空 kind、summary、sessionId 与 workspace',
      );
    }

    let timeoutMs = this.defaultTimeoutMs;
    if (input.timeoutMs !== undefined) {
      if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
        throw new ApprovalHttpError(400, 'invalid_timeout', 'timeoutMs 必须为正整数毫秒');
      }
      timeoutMs = Math.floor(input.timeoutMs);
    }

    const requestId = `apr_${crypto.randomBytes(6).toString('hex')}`;
    const cleanBotId = input.botId.trim();
    //G 服务已停机或请求信号已预先中止时直接返回 cancelled，不注册等待器。
    if (this.disposed || isSignalAborted(input.signal)) {
      const now = Date.now();
      return {
        id: requestId,                 /** 工单唯一 ID */
        kind: cleanKind,               /** 审批动作类型 */
        summary: cleanSummary,         /** 一句话审批摘要 */
        detail: input.detail,          /** 详细上下文 */
        sessionId: cleanSessionId,     /** 所属会话 ID */
        botId: cleanBotId,             /** 所属机器人 ID */
        workspace: cleanWorkspace,     /** 关联工作区名称 */
        status: 'cancelled',           /** 已取消状态 */
        approved: false,               /** 未批准 */
        note: '审批已取消（会话已中止或服务已卸载）',    /** 取消原因 */
        createdAt: now,                /** 创建时间 */
        decidedAt: now,                /** 结束时间 */
        expiresAt: now,                /** 截止时间 */
      };
    }

    //M 协同低思考决策模型（#789）：发起审批前先获取风险评分与大白话预审理由。
    //G 严守 SEC-01 底线：decision 结果仅作预审参考，绝不自动放行或绕过人工 requireVerified 核验。
    let decisionResult: DecisionJudgeResult | undefined;
    const decisionService = this.getDecisionService();
    if (decisionService !== undefined) {
      decisionResult = await decisionService.judge({
        kind: cleanKind,                       /** 待审核动作类型 */
        summary: cleanSummary,                 /** 一句话动作摘要 */
        detail: input.detail,                  /** 动作上下文详情 */
        workspace: cleanWorkspace,             /** 目标授权工作区 */
        model: input.decisionModel,            /** 可选低思考模型标识 */
        timeoutMs: input.decisionTimeoutMs,    /** 可选预审超时毫秒 */
        signal: input.signal,                  /** 透传中止控制信号 */
      });
    }

    //G 二次检查：若预审等待期间服务已卸载或外部中止，立即安全退出不挂起 Promise。
    if (this.disposed || isSignalAborted(input.signal)) {
      const now = Date.now();
      return {
        id: requestId,                 /** 工单唯一 ID */
        kind: cleanKind,               /** 审批动作类型 */
        summary: cleanSummary,         /** 一句话审批摘要 */
        detail: input.detail,          /** 详细上下文 */
        sessionId: cleanSessionId,     /** 所属会话 ID */
        botId: cleanBotId,             /** 所属机器人 ID */
        workspace: cleanWorkspace,     /** 关联工作区名称 */
        status: 'cancelled',           /** 已取消状态 */
        approved: false,               /** 未批准 */
        note: '审批已取消（会话已中止或服务已卸载）',    /** 取消原因 */
        decision: decisionResult,      /** 保留已产出的预审结果 */
        createdAt: now,                /** 创建时间 */
        decidedAt: now,                /** 结束时间 */
        expiresAt: now,                /** 截止时间 */
      };
    }

    const createdAt = Date.now();
    const record: ApprovalRecord = {
      id: requestId,                       /** 审批工单唯一 ID */
      kind: cleanKind,                     /** 审批动作类型 */
      summary: cleanSummary,               /** 一句话审批摘要 */
      detail: input.detail,                /** 审批动作详情 */
      sessionId: cleanSessionId,           /** 发起审批的会话 ID */
      botId: cleanBotId,                   /** 所属机器人 ID */
      workspace: cleanWorkspace,           /** 关联授权工作区 */
      status: 'pending',                   /** 初始待审批状态 */
      approved: false,                     /** 初始未批准 */
      note: '',                            /** 初始备注为空 */
      decision: decisionResult,            /** 可选低思考模型预审评分 */
      createdAt,                           /** 创建毫秒时间戳 */
      decidedAt: null,                     /** 尚未决议 */
      expiresAt: createdAt + timeoutMs,    /** 超时截止毫秒时间戳 */
    };

    this.pruneHistoryIfNeeded();
    this.records.set(requestId, record);

    const waitPromise = new Promise<ApprovalRecord>((resolve) => {
      const onTimeout = (): void => {
        this.settlePending(requestId, 'timeout', false, `审批超时自动拒绝（>${String(timeoutMs)}ms）`);
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      timer.unref();

      const onAbort = (): void => {
        this.settlePending(requestId, 'cancelled', false, '关联会话已中止，取消挂起审批');
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });

      this.waiters.set(requestId, {
        timer,
        resolve,
        removeAbortListener: () => {
          input.signal?.removeEventListener('abort', onAbort);
        },
      });
    });

    this.ctx.emit('approval/requested', cloneApprovalRecord(record));
    return waitPromise;
  }

  /**
   * 执行审批决议（SEC-01 总闸门）：强制调用 security.decideApproval(auth, ...)，绝不信任伪造 trustedIp。
   * @param input 单对象审批决议入参。
   * @returns 更新后的终态审批工单快照。
   */
  decideApproval(input: DecideApprovalInput): ApprovalRecord {
    const cleanId = input.requestId.trim();
    const existing = this.records.get(cleanId);

    //G SEC-01 核心红线：无论工单是否存在、是否携带 trustedIp，必须最先经 security.decideApproval 强制核验！
    const verifiedDecision = security.decideApproval(input.auth, {
      kind: existing?.kind ?? 'approval',    /** 待审批对象类型 */
      requestId: cleanId,                    /** 待审批工单 ID */
      approve: input.approve,                /** 审批决议结论 */
      trustedIp: input.trustedIp,            /** 伪造标记仅透传给底座测试覆盖，绝不跳过校验 */
    });

    if (cleanId.length === 0) {
      throw new ApprovalHttpError(400, 'missing_request_id', '审批工单 requestId 不能为空');
    }
    if (typeof input.approve !== 'boolean') {
      throw new ApprovalHttpError(400, 'invalid_approve_flag', 'approve 必须为布尔值');
    }
    if (existing === undefined) {
      throw new ApprovalHttpError(404, 'approval_not_found', `未找到审批工单：${cleanId}`);
    }
    if (existing.status !== 'pending') {
      throw new ApprovalHttpError(
        409,
        'approval_already_settled',
        `审批工单 ${cleanId} 已处于终态（${existing.status}），禁止重复决议`,
      );
    }

    let nextStatus: ApprovalStatus = 'rejected';
    let defaultNote = '审批已拒绝';
    if (verifiedDecision.approved) {
      nextStatus = 'approved';
      defaultNote = '审批已通过';
    }

    let finalNote = defaultNote;
    if (typeof input.note === 'string' && input.note.trim().length > 0) {
      finalNote = input.note.trim();
    }

    const settled = this.settlePending(cleanId, nextStatus, verifiedDecision.approved, finalNote);
    if (settled === undefined) {
      throw new ApprovalHttpError(409, 'approval_already_settled', `审批工单 ${cleanId} 已结束`);
    }
    return settled;
  }

  /**
   * 列出审批工单快照（支持按 status 过滤）。
   * @param input 单对象查询条件（可选 status）。
   * @returns 审批工单快照数组。
   */
  listApprovals(input: ListApprovalsInput = {}): ApprovalRecord[] {
    if (input.status !== undefined && !VALID_APPROVAL_STATUSES.has(input.status)) {
      throw new ApprovalHttpError(400, 'invalid_status', `非法审批状态筛选：${String(input.status)}`);
    }

    const resultList: ApprovalRecord[] = [];
    for (const record of this.records.values()) {
      if (input.status !== undefined && record.status !== input.status) {
        continue;
      }
      resultList.push(cloneApprovalRecord(record));
    }
    return resultList;
  }

  /**
   * 按工单 ID 查询单条审批记录快照。
   * @param input 单对象查询参数（含 requestId）。
   * @returns 审批记录快照或 undefined。
   */
  getApproval(input: GetApprovalInput): ApprovalRecord | undefined {
    const cleanId = input.requestId.trim();
    if (cleanId.length === 0) return undefined;

    const existing = this.records.get(cleanId);
    if (existing === undefined) return undefined;

    return cloneApprovalRecord(existing);
  }

  /**
   * 向 Fastify 5 服务挂载受 SEC-01 requireVerified 保护的审批查询与决议 HTTP 路由。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M GET /api/approvals：列出审批工单（P0-a′ 收紧为 boss_admin，防止 member/guest/worker_relay 窥探待审命令详情）。
    app.get('/api/approvals', async (req) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      let statusFilter: ApprovalStatus | undefined;
      if (checks.isRecord(req.query) && typeof req.query.status === 'string') {
        const rawStatus = req.query.status.trim();
        if (rawStatus.length > 0) {
          if (!VALID_APPROVAL_STATUSES.has(rawStatus as ApprovalStatus)) {
            throw new ApprovalHttpError(400, 'invalid_status', `不支持的审批状态查询：${rawStatus}`);
          }
          statusFilter = rawStatus as ApprovalStatus;
        }
      }

      return {
        ok: true,                                                   /** 查询成功标志 */
        approvals: this.listApprovals({ status: statusFilter }),    /** 审批工单列表快照 */
      };
    });

    //M POST /api/approvals/:id/decide：提交审批决议（P0-a′ 强校验显式管理员凭据或同源 UI 交互头，阻断本机子进程自批）。
    app.post<{ Params: { id: string } }>('/api/approvals/:id/decide', async (req) => {
      const auth = server.getRequestAuth(req);
      const boundPort = server.getPort();
      //G 入口首先强制执行防子进程自批守卫，阻断无显式令牌且无同源浏览器头信息的回环 POST。
      security.requireExplicitBossApprovalAuth({
        auth,
        hostHeader: readHeaderString(req.headers.host),
        originHeader: readHeaderString(req.headers.origin),
        refererHeader: readHeaderString(req.headers.referer),
        uiHeader: readHeaderString(req.headers[security.JIMU_UI_REQUEST_HEADER]),
        fetchSiteHeader: readHeaderString(req.headers['sec-fetch-site']),
        boundPort,
        allowSyntheticInjectHost: boundPort === 0,
      });

      if (!checks.isRecord(req.body)) {
        throw new ApprovalHttpError(400, 'invalid_body', '请求体必须为 JSON 对象');
      }
      if (typeof req.body.approve !== 'boolean') {
        throw new ApprovalHttpError(400, 'invalid_approve', '请求体字段 approve 必须为布尔值');
      }

      let note: string | undefined;
      if (typeof req.body.note === 'string') {
        note = req.body.note;
      }
      let trustedIp: boolean | undefined;
      if (typeof req.body.trustedIp === 'boolean') {
        trustedIp = req.body.trustedIp;
      }

      const settledRecord = this.decideApproval({
        auth,
        requestId: req.params.id,
        approve: req.body.approve,
        note,
        trustedIp,
      });
      return {
        ok: true,                   /** 审批操作成功标志 */
        approval: settledRecord,    /** 更新后的终态审批记录 */
      };
    });
  }

  /**
   * 插件卸载或容器关闭时唤醒并清理全部挂起 Promise 与定时器，确保零内存泄漏。
   */
  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    const pendingIds = [...this.waiters.keys()];
    for (const requestId of pendingIds) {
      this.settlePending(requestId, 'cancelled', false, '审批服务已关闭，取消挂起审批');
    }
    this.waiters.clear();
  }

  /**
   * 内部原子结算指定 pending 审批工单：清理定时器与信号监听、落定状态并唤醒挂起 Promise。
   * @param requestId 目标工单 ID。
   * @param status 终态状态。
   * @param approved 是否批准。
   * @param note 终态说明备注。
   * @returns 更新后的工单快照；若未命中或已结算则返回 undefined。
   */
  private settlePending(
    requestId: string,
    status: ApprovalStatus,
    approved: boolean,
    note: string,
  ): ApprovalRecord | undefined {
    const record = this.records.get(requestId);
    const waiter = this.waiters.get(requestId);
    if (record === undefined || record.status !== 'pending') return undefined;

    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      waiter.removeAbortListener();
      this.waiters.delete(requestId);
    }

    record.status = status;
    record.approved = approved;
    record.note = note;
    record.decidedAt = Date.now();

    const snapshot = cloneApprovalRecord(record);
    this.ctx.emit('approval/decided', snapshot);
    waiter?.resolve(snapshot);
    return snapshot;
  }

  /**
   * 在历史记录达到容量上限时淘汰最早的已终结工单（绝不淘汰 pending 中的工单）。
   */
  private pruneHistoryIfNeeded(): void {
    if (this.records.size < MAX_APPROVAL_RECORDS) return;

    for (const [recordId, entry] of this.records.entries()) {
      if (this.records.size < MAX_APPROVAL_RECORDS) {
        break;
      }
      if (entry.status === 'pending') {
        continue;
      }
      this.records.delete(recordId);
    }
  }

  /**
   * 安全获取可选挂载的 decision 预审服务实例（未挂载时返回 undefined）。
   * @returns DecisionService 实例或 undefined。
   */
  private getDecisionService(): DecisionService | undefined {
    return this.ctx.get('decision');
  }
}

/**
 * 幂等挂载 approval 统一审批闸门服务（已挂载时直接返回，防止与 security-gate 混配时重复注册路由）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountApproval(input: MountApprovalInput): void {
  if (input.ctx.get('approval') !== undefined) return;

  new ApprovalService(input.ctx, input.rawConfig);
}
