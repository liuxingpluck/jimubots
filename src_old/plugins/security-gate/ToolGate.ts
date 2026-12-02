/**
 * 前置事件驱动安全关口守门员（Cordis Service: securityGate，归属 security-gate 插件）：
 * - 挂载 `session/before-tool` 串行关口监听器，在 `tool.run()` 执行之前统一执行 Layer-1 硬红线、
 *   低思考 `decision` 预审与 `approval` 人工/JEV 审批漏斗；
 * - 拒绝/红线/超时时写入 `gate.deny`，由 `Tools.execute` 在工具体执行前直接拦截；
 * - 审批通过时在 `WeakSet<object>` 中签发与本次 `call.arguments` 绑定的一次性放行凭证，消除双重审批与 TOCTOU；
 * - 严格遵循 `#429` 可插拔策略：卸载本插件时通过 `ctx.effect` 自动移除 `session/before-tool` 监听与策略，
 *   未加载 `security-gate` 时代表完全放行。
 */
import * as cordis from 'cordis';
import type { Session } from '../../Sessions.ts';
import type { ToolGate } from '../../Tools.ts';
import type {
  SecurityGateServiceLike,
  ToolGateAuthorizeInput,
  ToolGateAuthorizeResult,
} from '../../types/SecurityGate.ts';
import * as checks from '../../utils/Checks.ts';
import * as redlines from './Redlines.ts';

declare module 'cordis' {
  interface Context {
    securityGate: SecurityGateService;  /** 前置事件驱动工具安全关口服务 */
  }
}

/** 工具策略求值上下文（汇总会话工作区、机器人与角色归因）。 */
export interface ToolGatePolicyContext {
  readonly session: Session;                 /** 发起工具调用的会话实例 */
  readonly args: Record<string, unknown>;    /** 工具原始参数对象 */
  readonly workspace: string;                /** 归一化目标工作区名称 */
  readonly botId: string;                    /** 归属机器人 ID */
  readonly actorRole?: string;               /** 触发者角色标识（guest / owner / boss_admin 等） */
}

/** 单个受控工具的前置安全策略声明。 */
export interface ToolGatePolicy {
  readonly toolName: string;                                                                            /** 目标工具名称 */
  readonly kind: string;                                                                                /** 审批工单动作类型 */
  readonly shouldRequireApproval?: (ctx: cordis.Context, policyCtx: ToolGatePolicyContext) => boolean;  /** 是否需要审批 */
  readonly buildSummary: (policyCtx: ToolGatePolicyContext) => string;                                  /** 构造一句话审批摘要 */
  readonly buildDetail: (policyCtx: ToolGatePolicyContext) => string;                                   /** 构造审批与红线详情 */
}

/** authorizeToolCall 内部/扩展入参（支持显式覆盖策略对象）。 */
export interface AuthorizeToolCallOptions extends ToolGateAuthorizeInput {
  readonly policy?: ToolGatePolicy;    /** 可选显式传入的工具策略（缺省按 call.name 查表） */
}

/** toolGate 模块运行期配置。 */
interface ToolGateRuntimeConfig {
  readonly requireWriteApproval?: boolean;    /** 可选覆盖：是否强制写文件走审批 */
  readonly autoApproveWhitelist?: boolean;    /** 可选覆盖：是否豁免白名单命令审批 */
}

/** mountToolGate 幂等挂载入参（遵循 `#783` 规范）。 */
export interface MountToolGateInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选分段配置对象 */
}

/** 仅用于无跨插件导入读取 `exec` 服务白名单放行开关的最小结构类型。 */
interface ExecWhitelistProbe {
  isAutoApproveWhitelist?: () => boolean;    /** 查询白名单命令是否豁免审批 */
}

/** 仅用于无跨插件导入读取 `fileTools` 服务写审批开关的最小结构类型。 */
interface FileToolsApprovalProbe {
  isRequireWriteApproval?: () => boolean;    /** 查询写文件是否强制走审批 */
}

/**
 * 解析 toolGate 可选运行期覆盖配置。
 * @param rawConfig 插件配置对象。
 * @returns 归一化配置快照。
 */
function parseToolGateConfig(rawConfig: unknown): ToolGateRuntimeConfig {
  if (!checks.isRecord(rawConfig)) return {};

  let requireWriteApproval: boolean | undefined;
  const rawWrite = rawConfig.requireWriteApproval ?? rawConfig.require_write_approval;
  if (typeof rawWrite === 'boolean') {
    requireWriteApproval = rawWrite;
  }

  let autoApproveWhitelist: boolean | undefined;
  const rawAuto = rawConfig.autoApproveWhitelist ?? rawConfig.auto_approve_whitelist;
  if (typeof rawAuto === 'boolean') {
    autoApproveWhitelist = rawAuto;
  }

  return {
    ...(requireWriteApproval !== undefined && { requireWriteApproval }),
    ...(autoApproveWhitelist !== undefined && { autoApproveWhitelist }),
  };
}

/**
 * 从会话与入参提取归一化目标工作区名（入参 workspace -> meta.workspace -> row.workspace -> default）。
 * @param session 当前会话实例。
 * @param args 工具入参对象。
 * @returns 非空工作区名称。
 */
function resolvePolicyWorkspace(session: Session, args: Record<string, unknown>): string {
  if (typeof args.workspace === 'string' && args.workspace.trim().length > 0) {
    return args.workspace.trim();
  }

  const metaWorkspace = session.getMeta('workspace');
  if (typeof metaWorkspace === 'string' && metaWorkspace.trim().length > 0) {
    return metaWorkspace.trim();
  }

  const rowRecord: unknown = session.row;
  if (checks.isRecord(rowRecord) && typeof rowRecord.workspace === 'string' && rowRecord.workspace.trim().length > 0) {
    return rowRecord.workspace.trim();
  }
  return 'default';
}

/**
 * 从会话行或扩展元数据提取归属机器人 ID（供审批工单归因）。
 * @param session 当前会话实例。
 * @returns 机器人 ID 文本。
 */
function resolvePolicyBotId(session: Session): string {
  const rowRecord: unknown = session.row;
  if (checks.isRecord(rowRecord) && typeof rowRecord.botId === 'string' && rowRecord.botId.trim().length > 0) {
    return rowRecord.botId.trim();
  }

  const metaBotId = session.getMeta('botId');
  if (typeof metaBotId === 'string' && metaBotId.trim().length > 0) return metaBotId.trim();

  return '';
}

/**
 * 从会话行与 `turnPolicy` 推导触发者角色标识（`guest` 角色永不允许 AI 自动放行）。
 * @param session 当前会话实例。
 * @returns 角色字符串或 undefined。
 */
function resolvePolicyActorRole(session: Session): string | undefined {
  if (session.row.kind === 'guest') return 'guest';

  const turnPolicy = session.getMeta<unknown>('turnPolicy');
  if (checks.isRecord(turnPolicy) && typeof turnPolicy.role === 'string' && turnPolicy.role.trim().length > 0) {
    return turnPolicy.role.trim().toLowerCase();
  }
  const activeActorRole = session.getMeta<unknown>('activeActorRole');
  if (typeof activeActorRole === 'string' && activeActorRole.trim().length > 0) {
    return activeActorRole.trim().toLowerCase();
  }
  return undefined;
}

/**
 * 无跨插件导入地安全探查 `exec` 服务是否配置了 `autoApproveWhitelist`。
 * @param ctx Cordis 上下文句柄。
 * @returns 开启白名单自动预批返回 true，否则返回 false。
 */
function readExecAutoApproveWhitelist(ctx: cordis.Context): boolean {
  const rawService = (ctx as unknown as { get(name: string): unknown }).get('exec');
  if (!checks.isRecord(rawService)) return false;

  const probe = rawService as ExecWhitelistProbe;
  return typeof probe.isAutoApproveWhitelist === 'function' && probe.isAutoApproveWhitelist() === true;
}

/**
 * 无跨插件导入地安全探查 `fileTools` 服务是否开启了 `requireWriteApproval`。
 * @param ctx Cordis 上下文句柄。
 * @returns 开启写文件审批返回 true，否则返回 false。
 */
function readFileToolsRequireWriteApproval(ctx: cordis.Context): boolean {
  const rawService = (ctx as unknown as { get(name: string): unknown }).get('fileTools');
  if (!checks.isRecord(rawService)) return false;

  const probe = rawService as FileToolsApprovalProbe;
  return typeof probe.isRequireWriteApproval === 'function' && probe.isRequireWriteApproval() === true;
}

/**
 * 读取工具参数中的命令文本（供 `run_command` 摘要与详情构造）。
 * @param args 工具入参对象。
 * @returns 清理后的命令字符串。
 */
function readCommandArg(args: Record<string, unknown>): string {
  if (typeof args.command === 'string' && args.command.trim().length > 0) {
    return args.command.trim();
  }
  return '<empty>';
}

/**
 * 读取工具参数中的文件路径文本（供 `write_file` 摘要与详情构造）。
 * @param args 工具入参对象。
 * @returns 清理后的相对路径字符串。
 */
function readPathArg(args: Record<string, unknown>): string {
  if (typeof args.path === 'string' && args.path.trim().length > 0) return args.path.trim();

  return '<empty>';
}

/**
 * 读取工具参数中的写入模式（overwrite / append）。
 * @param args 工具入参对象。
 * @returns 写入模式标签。
 */
function readWriteModeArg(args: Record<string, unknown>): string {
  if (typeof args.mode === 'string' && args.mode.trim().length > 0) return args.mode.trim();

  return 'overwrite';
}

/**
 * 计算 `write_file` 待写入文本的 UTF-8 字节长度。
 * @param args 工具入参对象。
 * @returns 字节数。
 */
function readWriteContentBytes(args: Record<string, unknown>): number {
  if (typeof args.content === 'string') return Buffer.byteLength(args.content, 'utf8');

  return 0;
}

/**
 * 前置事件驱动工具安全关口服务（Cordis Service: securityGate）。
 */
export class SecurityGateService extends cordis.Service implements SecurityGateServiceLike {
  private readonly policies = new Map<string, ToolGatePolicy>();    /** 工具名 -> 前置安全策略登记表 */
  private readonly approvedArgsTickets = new WeakSet<object>();     /** 经 session/before-tool 放行的一次性参数凭证 */
  private readonly requireWriteApprovalOverride?: boolean;          /** 可选写文件审批强制覆盖开关 */
  private readonly autoApproveWhitelistOverride?: boolean;          /** 可选白名单命令豁免覆盖开关 */
  private disposed = false;                                         /** 服务是否已卸载 */

  /**
   * 初始化前置安全关口服务：注册内置高危工具策略，挂载 `session/before-tool` 串行拦截器并绑定卸载清理。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'securityGate');
    const parsedConfig = parseToolGateConfig(rawConfig);
    this.requireWriteApprovalOverride = parsedConfig.requireWriteApproval;
    this.autoApproveWhitelistOverride = parsedConfig.autoApproveWhitelist;

    this.registerDefaultPolicies();

    //M 非 prepend 挂载到关口三（session/before-tool），使低成本 TurnPolicy/guest 拦截先于审批卡执行。
    const offBeforeTool = ctx.on('session/before-tool', async (gate: ToolGate) => {
      await this.handleBeforeToolGate(gate);
    });

    ctx.effect(() => {
      return () => {
        offBeforeTool();
        this.dispose();
      };
    });
  }

  /**
   * 声明或覆盖指定工具的前置安全关口策略，返回幂等注销函数（便于插件按生命周期动态热插拔）。
   * @param policy 工具安全策略定义。
   * @returns 恢复/注销该策略的清理回调。
   */
  declareToolPolicy(policy: ToolGatePolicy): () => void {
    const cleanName = policy.toolName.trim();
    if (cleanName.length === 0) {
      throw new Error('declareToolPolicy 要求非空 toolName');
    }

    const previousPolicy = this.policies.get(cleanName);
    this.policies.set(cleanName, policy);
    let released = false;
    return () => {
      if (released) return;

      released = true;
      if (this.policies.get(cleanName) !== policy) return;

      if (previousPolicy !== undefined) {
        this.policies.set(cleanName, previousPolicy);
        return;
      }
      this.policies.delete(cleanName);
    };
  }

  /**
   * 查询指定工具已注册的前置安全策略。
   * @param toolName 工具名称。
   * @returns 策略对象或 undefined。
   */
  getToolPolicy(toolName: string): ToolGatePolicy | undefined {
    return this.policies.get(toolName);
  }

  /**
   * 列出当前生效的全部工具前置安全策略。
   * @returns 策略快照数组。
   */
  listToolPolicies(): readonly ToolGatePolicy[] {
    return [...this.policies.values()];
  }

  /**
   * 检查给定工具参数对象是否已持有经 `session/before-tool` 签发的放行凭证。
   * @param args 工具入参对象引用。
   * @returns 持有凭证返回 true。
   */
  hasApprovedTicket(args: object): boolean {
    return this.approvedArgsTickets.has(args);
  }

  /**
   * 消费一次性 `session/before-tool` 放行凭证（防重放与防绕过纵深防御）。
   * @param args 工具入参对象引用。
   * @returns 凭证存在并成功消费返回 true，否则返回 false。
   */
  consumeToolTicket(args: object): boolean {
    return this.approvedArgsTickets.delete(args);
  }

  /**
   * 对单次工具调用执行完整前置安全裁决：Layer-1 硬红线 -> 策略豁免判定 -> `approval.requestApproval`（含 `decision.judge`）。
   * @param input 会话、工具调用载荷、可选策略与中止信号。
   * @returns 结构化授权裁决结果。
   */
  async authorizeToolCall(input: AuthorizeToolCallOptions): Promise<ToolGateAuthorizeResult> {
    if (this.disposed) {
      return {
        approved: false,
        note: 'SEC-01 securityGate 服务已卸载，拒绝执行受控工具',
      };
    }

    const policy = input.policy ?? this.policies.get(input.call.name);
    if (policy === undefined) {
      return {
        approved: true,
        note: '',
        bypassed: true,
      };
    }

    const policyCtx: ToolGatePolicyContext = {
      session: input.session,                                                    /** 当前会话实例 */
      args: input.call.arguments,                                                /** 工具参数对象 */
      workspace: resolvePolicyWorkspace(input.session, input.call.arguments),    /** 目标授权工作区 */
      botId: resolvePolicyBotId(input.session),                                  /** 归属机器人 ID */
      actorRole: resolvePolicyActorRole(input.session),                          /** 触发者角色标识 */
    };
    const summary = policy.buildSummary(policyCtx);
    const detail = policy.buildDetail(policyCtx);

    //G Layer-1 0ms 不可逆破坏硬红线前置拦截：无论 manual / ai_auto 或白名单豁免，一律先于工具体直接阻断。
    const redlineResult = redlines.evaluateApprovalRedline({
      kind: policy.kind,
      summary,
      detail,
      workspace: policyCtx.workspace,
      actorRole: policyCtx.actorRole,
    });
    if (redlineResult.verdict === 'hard_block') {
      return {
        approved: false,
        note: `SEC-01 硬红线拦截（${redlineResult.ruleId}）：${redlineResult.reason}`,
        redline: redlineResult,
      };
    }

    //M 策略判定无需进入审批漏斗时（例如 write_file 默认未开启写审批，或 exec 配置白名单预批），签发凭证直接放行。
    const requiresApproval = policy.shouldRequireApproval?.(this.ctx, policyCtx) ?? true;
    if (!requiresApproval) {
      this.approvedArgsTickets.add(input.call.arguments);
      return {
        approved: true,
        note: '策略豁免审批放行',
        bypassed: true,
      };
    }

    const approvalService = this.ctx.get('approval');
    if (approvalService === undefined) {
      return {
        approved: false,
        note: 'SEC-01 approval 审批服务未挂载，拒绝执行受控工具',
      };
    }

    const approvalDecision = await approvalService.requestApproval({
      kind: policy.kind,
      summary,
      detail,
      sessionId: input.session.row.id,
      botId: policyCtx.botId,
      workspace: policyCtx.workspace,
      actorRole: policyCtx.actorRole,
      signal: input.signal,
    });
    if (!approvalDecision.approved) {
      return {
        approved: false,
        note: `SEC-01 工具执行未获审批通过：${approvalDecision.note}`,
        redline: approvalDecision.redline,
        approval: approvalDecision,
      };
    }

    this.approvedArgsTickets.add(input.call.arguments);
    return {
      approved: true,
      note: approvalDecision.note,
      redline: approvalDecision.redline,
      approval: approvalDecision,
    };
  }

  /**
   * 卸载安全关口服务：标记停机并清空内存策略表。
   */
  dispose(): void {
    this.disposed = true;
    this.policies.clear();
  }

  /**
   * 处理 `session/before-tool` 串行关口事件：若前序关口已拦截则直接跳过，否则按策略审查并按需写入 `gate.deny`。
   * @param gate 关口三拦截载荷。
   */
  private async handleBeforeToolGate(gate: ToolGate): Promise<void> {
    if (this.disposed) return;
    if (gate.deny !== undefined || gate.stop !== undefined) return;

    const policy = this.policies.get(gate.call.name);
    if (policy === undefined) return;

    //M 若审批等待期间会话被外部喊停（session.stop），立即通过内部 AbortController 取消挂起审批防止卡死。
    const gateAbort = new AbortController();
    const offSessionChange = this.ctx.on('session/change', (changedSession: Session) => {
      if (changedSession.row.id === gate.session.row.id && changedSession.row.state !== 'running') {
        gateAbort.abort();
      }
    });
    try {
      const result = await this.authorizeToolCall({
        session: gate.session,
        call: gate.call,
        policy,
        signal: gateAbort.signal,
      });
      if (!result.approved) {
        gate.deny = result.note;
      }
    } finally {
      offSessionChange();
    }
  }

  /**
   * 注册内置默认高危工具策略（`run_command` 与 `write_file`）。
   */
  private registerDefaultPolicies(): void {
    this.declareToolPolicy({
      toolName: 'run_command',
      kind: 'run_command',
      shouldRequireApproval: (ctx) => {
        if (this.autoApproveWhitelistOverride === true) return false;
        if (this.autoApproveWhitelistOverride === false) return true;

        return !readExecAutoApproveWhitelist(ctx);
      },
      buildSummary: (policyCtx) => `执行项目检查命令：${readCommandArg(policyCtx.args)}`,
      buildDetail: (policyCtx) =>
        `workspace=${policyCtx.workspace}\ncommand=${readCommandArg(policyCtx.args)}`,
    });

    this.declareToolPolicy({
      toolName: 'write_file',
      kind: 'write_file',
      shouldRequireApproval: (ctx) => {
        if (this.requireWriteApprovalOverride === true) return true;
        if (this.requireWriteApprovalOverride === false) return false;

        return readFileToolsRequireWriteApproval(ctx);
      },
      buildSummary: (policyCtx) => `写入工作区文件：${readPathArg(policyCtx.args)}`,
      buildDetail: (policyCtx) =>
        `workspace=${policyCtx.workspace}\npath=${readPathArg(policyCtx.args)}`
        + `\nmode=${readWriteModeArg(policyCtx.args)}\nbytes=${String(readWriteContentBytes(policyCtx.args))}`,
    });
  }
}

/**
 * 幂等挂载 securityGate 前置工具安全关口服务（已挂载时直接返回）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountToolGate(input: MountToolGateInput): void {
  if (input.ctx.get('securityGate') !== undefined) return;

  new SecurityGateService(input.ctx, input.rawConfig);
}
