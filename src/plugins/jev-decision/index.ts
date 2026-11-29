/**
 * JEV × AOBB 三层解耦浏览器快决策插件（Cordis Service: `jevDecision`）：
 * 1. Layer 1（`JevChoiceEngine`）：纯无状态领域无关多选快决策引擎（`POST /api/jev/choose`）；
 * 2. Layer 2（`AobbAtomicAdapter`）：零 AI 逻辑纯原子 AOBB 适配器（仅操控已开授权实例）；
 * 3. Layer 3（`DualLoopOrchestrator`）：System-1/System-2 双环编排器（`POST /api/jev/browser-loop` + 工具 `aobb_fast_loop`）；
 * 4. 全部 HTTP 路由统一受 SEC-01 `requireBossAdmin`（含 `requireVerified`）严格保护。
 */
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { PluginContract } from '../Contract.ts';
import * as aobbMod from './AobbAtomicAdapter.ts';
import type {
  AobbActionExecutionResult,
  AobbExecutionMode,
  AobbInstancesSnapshot,
  AobbPageObservation,
  AobbTransport,
  ExecuteAobbActionInput,
  ListAobbInstancesInput,
  ObserveAobbPageInput,
} from './AobbAtomicAdapter.ts';
import * as dualLoopMod from './DualLoopOrchestrator.ts';
import type { DualLoopBrowserTaskInput, DualLoopBrowserTaskResult } from './DualLoopOrchestrator.ts';
import * as jevChoiceMod from './JevChoiceEngine.ts';
import type {
  JevChoiceModelRunner,
  JevChoiceOption,
  JevChoiceProtocol,
  JevChoiceRequest,
  JevChoiceResult,
  JevClassifyQuestionsRequest,
  JevClassifyQuestionsResult,
  ReservedChoiceKey,
} from './JevChoiceEngine.ts';

export * from './AobbAtomicAdapter.ts';
export * from './DualLoopOrchestrator.ts';
export * from './JevChoiceEngine.ts';

declare module 'cordis' {
  interface Context {
    jevDecision: JevDecisionService;    /** JEV × AOBB 三层解耦快决策与双环编排服务 */
  }
}

/** 插件唯一标识名称。 */
export const name = 'jev-decision';

/** 插件语义化版本号。 */
export const version = '0.8.044';

/** Cordis 强依赖声明（等待配置骨架资源就绪）。 */
export const inject = ['resources'] as const;

/** Cordis 可选协同依赖声明（若存在 tools 骨架则自动注册 aobb_fast_loop 工具）。 */
export const optionalInject = ['tools'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'ext',
    summary: 'JEV × AOBB 三层解耦浏览器快决策引擎、原子适配与 System-1/2 双环编排扩展插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject,
    coreServices: ['resources', 'tools'],
  },
  reads: {
    configKeys: [
      'plugins[jev-decision].aobbBaseUrl',
      'plugins[jev-decision].allowedProfiles',
      'plugins[jev-decision].allowToolInteractive',
    ],
    envVars: [],
    tables: [],
    events: ['http/register'],
  },
  writes: {
    tables: [],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: ['jevDecision'],
  },
  exits: {
    routes: ['POST /api/jev/choose', 'POST /api/jev/browser-loop'],
    tools: ['aobb_fast_loop'],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 choiceEngine.dispose() 释放快决策资源；aobb_fast_loop 工具由 Tools.ts 自动注销，HTTP 路由需重启生效。',
} as const satisfies PluginContract;

/** `mountJevDecision` 幂等挂载单对象入参（遵循 `#783` 规范）。 */
export interface MountJevDecisionInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** 解析后的 `jev-decision` 插件运行期配置。 */
interface JevDecisionPluginConfig {
  readonly aobbBaseUrl?: string;                         /** 可选 AOBB 本机控制端口基址 */
  readonly defaultAllowedProfiles: readonly string[];    /** 可选默认授权 AOBB 实例白名单 */
  readonly allowToolInteractive: boolean;                /** 是否显式允许 LLM 工具调用开启 interactive 模式 */
}

/** `parseBrowserLoopPayload` 调用来源与权限控制选项。 */
interface ParseBrowserLoopOptions {
  readonly fromTool: boolean;                /** 是否来自 LLM 工具调用（aobb_fast_loop） */
  readonly allowToolInteractive: boolean;    /** 插件配置是否显式授权工具使用 interactive 模式 */
}

/** HTTP 请求体大小硬上限（512 KiB）。 */
const JEV_ROUTE_BODY_LIMIT = 512 * 1024;

/**
 * 解析并归一化 `jev-decision` 插件可选配置对象。
 * @param rawConfig 原始插件配置。
 * @returns 归一化插件配置。
 */
function parseJevPluginConfig(rawConfig: unknown): JevDecisionPluginConfig {
  let aobbBaseUrl: string | undefined;
  const defaultAllowedProfiles: string[] = [];
  let allowToolInteractive = false;

  if (checks.isRecord(rawConfig)) {
    const rawUrl = rawConfig.aobbBaseUrl ?? rawConfig.aobb_base_url;
    if (typeof rawUrl === 'string' && rawUrl.trim().length > 0) {
      aobbBaseUrl = rawUrl.trim();
    }
    const rawProfiles = rawConfig.allowedProfiles ?? rawConfig.allowed_profiles;
    if (Array.isArray(rawProfiles)) {
      for (const entry of rawProfiles) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          defaultAllowedProfiles.push(entry.trim());
        }
      }
    }
    if (rawConfig.allowToolInteractive === true || rawConfig.allow_tool_interactive === true) {
      allowToolInteractive = true;
    }
  }

  return {
    ...(aobbBaseUrl !== undefined && { aobbBaseUrl }),
    defaultAllowedProfiles,
    allowToolInteractive,
  };
}

/**
 * 校验并提取可选系统保留项覆盖映射。
 * @param rawReserved 原始 `reservedOptions` 字段值。
 * @returns 规范化字符串字典或 undefined。
 */
function parseHttpReservedOptions(rawReserved: unknown): Partial<Record<ReservedChoiceKey, string>> | undefined {
  if (rawReserved === undefined) return undefined;

  if (!checks.isRecord(rawReserved)) {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'reservedOptions 必须为对象');
  }

  const out: Partial<Record<ReservedChoiceKey, string>> = {};
  for (const reservedKey of jevChoiceMod.RESERVED_CHOICE_KEYS) {
    const customText = rawReserved[reservedKey];
    if (typeof customText === 'string' && customText.trim().length > 0) {
      out[reservedKey] = customText;
    }
  }
  return out;
}

/**
 * 校验并提取来自 HTTP 请求体的 `JevChoiceRequest` 载荷。
 * @param rawBody 原始 JSON 请求体。
 * @returns 校验通过的 `JevChoiceRequest`。
 */
function parseHttpChoicePayload(rawBody: unknown): JevChoiceRequest {
  if (!checks.isRecord(rawBody)) {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', '请求体必须为 JSON 对象');
  }
  if (typeof rawBody.goal !== 'string' || rawBody.goal.trim().length === 0) {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'goal 必须为非空字符串');
  }
  if (typeof rawBody.contextSummary !== 'string') {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'contextSummary 必须为字符串');
  }
  if (!Array.isArray(rawBody.options)) {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'options 必须为候选选项数组');
  }

  const reservedOptions = parseHttpReservedOptions(rawBody.reservedOptions);

  let providerId: string | undefined;
  if (rawBody.providerId !== undefined) {
    if (typeof rawBody.providerId !== 'string') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'providerId 必须为字符串');
    }
    providerId = rawBody.providerId;
  }

  let model: string | undefined;
  if (rawBody.model !== undefined) {
    if (typeof rawBody.model !== 'string') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'model 必须为字符串');
    }
    model = rawBody.model;
  }

  let protocol: JevChoiceProtocol | undefined;
  if (rawBody.protocol !== undefined) {
    if (
      typeof rawBody.protocol !== 'string'
      || jevChoiceMod.normalizeJevProtocolName(rawBody.protocol) === undefined
    ) {
      throw new jevChoiceMod.JevChoiceError(
        400,
        'BAD_INPUT',
        'protocol 仅支持 typesafe-system-one / openai-decisions / cloudflare-workers-ai-system-one / '
          + 'llama-cpp-classify / openai-completions',
      );
    }
    protocol = rawBody.protocol as JevChoiceProtocol;
  }

  let timeoutMs: number | undefined;
  if (rawBody.timeoutMs !== undefined) {
    if (typeof rawBody.timeoutMs !== 'number') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'timeoutMs 必须为数值');
    }
    timeoutMs = rawBody.timeoutMs;
  }

  let minConfidence: number | undefined;
  if (rawBody.minConfidence !== undefined) {
    if (typeof rawBody.minConfidence !== 'number' || !Number.isFinite(rawBody.minConfidence)) {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'minConfidence 必须为有限数值');
    }
    minConfidence = rawBody.minConfidence;
  }

  return {
    goal: rawBody.goal,
    contextSummary: rawBody.contextSummary,
    options: rawBody.options as readonly JevChoiceOption[],
    ...(reservedOptions !== undefined && { reservedOptions }),
    ...(providerId !== undefined && { providerId }),
    ...(model !== undefined && { model }),
    ...(protocol !== undefined && { protocol }),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(minConfidence !== undefined && { minConfidence }),
  };
}

/**
 * 校验并提取来自 HTTP 请求体或 Agent 工具调用的 `DualLoopBrowserTaskInput` 载荷。
 * 来自 LLM 工具调用（`fromTool === true`）时若未配置非空 `defaultProfiles` 则直接 fail-closed 拒绝（403）；
 * 当配置了非空 `defaultProfiles` 时作为硬上限，任何 caller 传入的 `allowedProfiles` 必须求交集（交集为空直接 403）；
 * 来自 LLM 工具调用时强制 `minConfidence >= 0.72` 且强制 `mode: 'readonly'`（除非配置显式开启 `allowToolInteractive`）。
 * @param rawBody 原始参数对象。
 * @param defaultProfiles 插件配置中可选的白名单硬上限。
 * @param options 调用来源与交互权限选项。
 * @returns 校验通过的 `DualLoopBrowserTaskInput`。
 */
function parseBrowserLoopPayload(
  rawBody: unknown,
  defaultProfiles: readonly string[],
  options: ParseBrowserLoopOptions,
): DualLoopBrowserTaskInput {
  if (!checks.isRecord(rawBody)) {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', '请求载荷必须为 JSON 对象');
  }
  if (typeof rawBody.goal !== 'string' || rawBody.goal.trim().length === 0) {
    throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'goal 必须为非空字符串');
  }

  let mode: AobbExecutionMode = 'readonly';
  if (rawBody.mode !== undefined) {
    if (rawBody.mode !== 'readonly' && rawBody.mode !== 'interactive') {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'mode 必须为 readonly 或 interactive');
    }
    mode = rawBody.mode;
  }
  //G 来自 LLM 工具调用时，除非插件配置显式开启 allowToolInteractive，否则强制降级为 readonly 只读安全锁。
  if (options.fromTool && !options.allowToolInteractive) {
    mode = 'readonly';
  }

  const ceilingProfiles: string[] = [];
  const ceilingSet = new Set<string>();
  for (const cfgEntry of defaultProfiles) {
    const cleanCfg = cfgEntry.trim();
    if (cleanCfg.length > 0 && !ceilingSet.has(cleanCfg)) {
      ceilingSet.add(cleanCfg);
      ceilingProfiles.push(cleanCfg);
    }
  }

  //G LLM 工具路径禁止 fail-open：插件配置白名单为空时一律拒绝执行，防止提示词注入任意指定实例。
  if (options.fromTool && ceilingSet.size === 0) {
    throw new aobbMod.AobbAdapterError(
      403,
      'PROFILE_ALLOWLIST_REQUIRED',
      'PROFILE_ALLOWLIST_REQUIRED：aobb_fast_loop 工具要求插件配置非空 allowedProfiles 白名单',
    );
  }

  let allowedProfiles: string[] = [...ceilingProfiles];
  if (rawBody.allowedProfiles !== undefined) {
    if (!Array.isArray(rawBody.allowedProfiles)) {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'allowedProfiles 必须为字符串数组');
    }
    const requestedProfiles: string[] = [];
    const seenRequested = new Set<string>();
    for (const entry of rawBody.allowedProfiles) {
      if (typeof entry !== 'string') {
        throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'allowedProfiles 数组元素必须为字符串');
      }
      const cleanEntry = entry.trim();
      if (cleanEntry.length > 0 && !seenRequested.has(cleanEntry)) {
        seenRequested.add(cleanEntry);
        requestedProfiles.push(cleanEntry);
      }
    }
    if (ceilingSet.size > 0) {
      allowedProfiles = requestedProfiles.filter((entry) => ceilingSet.has(entry));
      if (allowedProfiles.length === 0) {
        throw new aobbMod.AobbAdapterError(
          403,
          'PROFILE_NOT_ALLOWED',
          '请求的 allowedProfiles 与插件配置白名单交集为空，已拒绝访问',
        );
      }
    }
    if (ceilingSet.size === 0) {
      allowedProfiles = requestedProfiles;
    }
  }

  let maxSteps: number | undefined;
  if (rawBody.maxSteps !== undefined) {
    if (typeof rawBody.maxSteps !== 'number') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'maxSteps 必须为整数');
    }
    maxSteps = rawBody.maxSteps;
  }

  let profileId: string | undefined;
  if (rawBody.profileId !== undefined) {
    if (typeof rawBody.profileId !== 'string') {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'profileId 必须为字符串');
    }
    profileId = rawBody.profileId;
  }

  let tabId: string | undefined;
  if (rawBody.tabId !== undefined) {
    if (typeof rawBody.tabId !== 'string') {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'tabId 必须为字符串');
    }
    tabId = rawBody.tabId;
  }

  let initialUrl: string | undefined;
  if (rawBody.initialUrl !== undefined) {
    if (typeof rawBody.initialUrl !== 'string') {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'initialUrl 必须为字符串');
    }
    initialUrl = rawBody.initialUrl;
  }

  let providerId: string | undefined;
  if (rawBody.providerId !== undefined) {
    if (typeof rawBody.providerId !== 'string') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'providerId 必须为字符串');
    }
    providerId = rawBody.providerId;
  }

  let model: string | undefined;
  if (rawBody.model !== undefined) {
    if (typeof rawBody.model !== 'string') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'model 必须为字符串');
    }
    model = rawBody.model;
  }

  let timeoutMs: number | undefined;
  if (rawBody.timeoutMs !== undefined) {
    if (typeof rawBody.timeoutMs !== 'number') {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'timeoutMs 必须为数值');
    }
    timeoutMs = rawBody.timeoutMs;
  }

  let minConfidence: number | undefined;
  if (rawBody.minConfidence !== undefined) {
    if (typeof rawBody.minConfidence !== 'number' || !Number.isFinite(rawBody.minConfidence)) {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'minConfidence 必须为有限数值');
    }
    minConfidence = rawBody.minConfidence;
  }
  //G 来自 LLM 工具调用时，禁止通过 prompt 注入把最低置信度压低到 0.72 以下。
  if (options.fromTool && (minConfidence === undefined || minConfidence < jevChoiceMod.DEFAULT_JEV_MIN_CONFIDENCE)) {
    minConfidence = jevChoiceMod.DEFAULT_JEV_MIN_CONFIDENCE;
  }

  let maxOptions: number | undefined;
  if (rawBody.maxOptions !== undefined) {
    if (typeof rawBody.maxOptions !== 'number') {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'maxOptions 必须为整数');
    }
    maxOptions = rawBody.maxOptions;
  }

  return {
    goal: rawBody.goal.trim(),
    mode,
    allowedProfiles,
    ...(maxSteps !== undefined && { maxSteps }),
    ...(profileId !== undefined && { profileId }),
    ...(tabId !== undefined && { tabId }),
    ...(initialUrl !== undefined && { initialUrl }),
    ...(providerId !== undefined && { providerId }),
    ...(model !== undefined && { model }),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(minConfidence !== undefined && { minConfidence }),
    ...(maxOptions !== undefined && { maxOptions }),
  };
}

/**
 * Cordis 服务 `jevDecision`：统一暴露三层解耦快决策能力、AOBB 原子操控、双环路由与 `aobb_fast_loop` 工具。
 */
export class JevDecisionService extends cordis.Service {
  readonly choiceEngine: jevChoiceMod.JevChoiceEngine;           /** Layer 1 独立多选快决策引擎 */
  readonly aobbAdapter: aobbMod.AobbAtomicAdapter;               /** Layer 2 纯原子 AOBB 浏览器适配器 */
  readonly orchestrator: dualLoopMod.DualLoopOrchestrator;       /** Layer 3 System-1/System-2 双环编排器 */
  private readonly defaultAllowedProfiles: readonly string[];    /** 可选默认配置白名单硬上限 */
  private readonly allowToolInteractive: boolean;                /** 是否显式授权工具使用 interactive 模式 */
  private toolsRegistered = false;                               /** 幂等工具注册标志 */

  /**
   * 构造 JEV × AOBB 三层快决策 Cordis 服务并挂接安全路由与工具。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'jevDecision');
    const pluginCfg = parseJevPluginConfig(rawConfig);
    this.defaultAllowedProfiles = pluginCfg.defaultAllowedProfiles;
    this.allowToolInteractive = pluginCfg.allowToolInteractive;

    this.choiceEngine = new jevChoiceMod.JevChoiceEngine(ctx);
    this.aobbAdapter = new aobbMod.AobbAtomicAdapter({
      baseUrl: pluginCfg.aobbBaseUrl,
      defaultAllowedProfiles: pluginCfg.defaultAllowedProfiles,
    });
    this.orchestrator = new dualLoopMod.DualLoopOrchestrator({
      choiceEngine: this.choiceEngine,
      aobbAdapter: this.aobbAdapter,
    });

    this.registerTools();
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    ctx.effect(() => {
      return () => {
        this.choiceEngine.dispose();
      };
    });
  }

  /**
   * 注入或清除 Layer 1 快决策离线回调（供单测复用）。
   * @param runner 回调函数或 undefined。
   */
  setChoiceRunner(runner: JevChoiceModelRunner | undefined): void {
    this.choiceEngine.setRunner(runner);
  }

  /**
   * 注入或替换 Layer 2 AOBB 传输层实现（供单测复用）。
   * @param transport 自定义 AOBB 传输桩。
   */
  setAobbTransport(transport: AobbTransport): void {
    this.aobbAdapter.setTransport(transport);
  }

  /**
   * 调用 Layer 1 独立多选快决策引擎。
   * @param input 目标、紧凑上下文与候选选项（`#783` 单对象入参）。
   * @returns 结构化快决策结果。
   */
  async choose(input: JevChoiceRequest): Promise<JevChoiceResult> {
    return this.choiceEngine.choose(input);
  }

  /**
   * 调用 Layer 1 基于 `@earendil-works/pi-ai` 执行多原语分类（Choice / Score / Bool(noul)）。
   * @param input 结构化状态、多原语问题字典与可选配置（`#783` 单对象入参）。
   * @returns 结构化多原语分类结果。
   */
  async classifyQuestions(input: JevClassifyQuestionsRequest): Promise<JevClassifyQuestionsResult> {
    return this.choiceEngine.classifyQuestions(input);
  }

  /**
   * 调用 Layer 2 列出已运行且在白名单内的 AOBB 浏览器实例与标签页。
   * @param input 可选配置白名单与中止信号（`#783` 单对象入参）。
   * @returns 实例与标签页紧凑快照。
   */
  async listInstancesAndTabs(input?: ListAobbInstancesInput): Promise<AobbInstancesSnapshot> {
    return this.aobbAdapter.listInstancesAndTabs(input);
  }

  /**
   * 调用 Layer 2 观测当前活动 AOBB 页面并提取原子选项。
   * @param input 实例 ID、标签页与白名单参数（`#783` 单对象入参）。
   * @returns 蒸馏观测结果。
   */
  async observePage(input: ObserveAobbPageInput): Promise<AobbPageObservation> {
    return this.aobbAdapter.observeActivePage(input);
  }

  /**
   * 调用 Layer 2 执行单个原子浏览器动作（受只读锁与 S0 门禁保护）。
   * @param input 实例、标签页、原子选项与模式参数（`#783` 单对象入参）。
   * @returns 结构化动作执行结果。
   */
  async executeAction(input: ExecuteAobbActionInput): Promise<AobbActionExecutionResult> {
    return this.aobbAdapter.executeAtomicAction(input);
  }

  /**
   * 调用 Layer 3 执行 System-1 / System-2 双环浏览器子任务。
   * @param input 子任务目标、模式、白名单与控制参数（`#783` 单对象入参）。
   * @returns 含紧凑轨迹与末帧快照的退出结果。
   */
  async runBrowserLoop(input: DualLoopBrowserTaskInput): Promise<DualLoopBrowserTaskResult> {
    return this.orchestrator.runDualLoopBrowserTask(input);
  }

  /**
   * 若 `ctx.tools` 就绪，则幂等注册供 System-2 慢模型调用的 `aobb_fast_loop` 工具（不对 guest 暴露）。
   */
  private registerTools(): void {
    if (this.toolsRegistered) return;

    const toolsService: Tools | undefined = this.ctx.get('tools');
    if (toolsService === undefined) return;

    this.toolsRegistered = true;

    toolsService.register({
      name: 'aobb_fast_loop',
      description:
        'System-1/System-2 双环浏览器控制工具：通过 JEV 快决策引擎驱动授权 AOBB 实例完成低 Token 多步自主浏览，'
        + '遇登录/验证码/支付/高危操作秒级暂停交回人工，或遇复杂推理安全交回外环慢模型。',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: '子任务目标描述（必填）' },
          mode: {
            type: 'string',
            enum: ['readonly', 'interactive'],
            description:
              '安全执行模式：readonly 硬禁写与输入；interactive 需插件显式配置 allowToolInteractive=true，否则强制 readonly',
          },
          allowedProfiles: {
            type: 'array',
            items: { type: 'string' },
            description: '允许操控的已开 AOBB 配置白名单（受插件配置白名单硬上限交集约束）',
          },
          maxSteps: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: '内环最大步数上限（默认 8，最大 20）',
          },
          profileId: { type: 'string', description: '可选指定目标 AOBB 实例 ID' },
          tabId: { type: 'string', description: '可选指定目标标签页 ID' },
          initialUrl: { type: 'string', description: '可选内环启动前导航的安全 http/https 地址' },
          providerId: { type: 'string', description: '可选 JEV 供应商配置 ID（默认自动匹配 jev）' },
          model: { type: 'string', description: '可选指定快决策模型标识' },
          timeoutMs: {
            type: 'number',
            minimum: 500,
            maximum: 10000,
            description: '单步快决策超时毫秒数（默认 3000）',
          },
          minConfidence: {
            type: 'number',
            minimum: jevChoiceMod.DEFAULT_JEV_MIN_CONFIDENCE,
            maximum: 1,
            description: '快决策最低放行置信度（工具路径硬下限 0.72）',
          },
        },
        required: ['goal', 'allowedProfiles'],
        additionalProperties: false,
      },
      requiredParams: ['goal', 'allowedProfiles'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 aobb_fast_loop 工具调用。 */
      run: async (args, _session, signal) => {
        const parsedLoopInput = parseBrowserLoopPayload(args, this.defaultAllowedProfiles, {
          fromTool: true,
          allowToolInteractive: this.allowToolInteractive,
        });
        const loopResult = await this.runBrowserLoop({
          ...parsedLoopInput,
          signal,
        });
        return JSON.stringify({ ok: true, result: loopResult });
      },
    });
  }

  /**
   * 挂载受 SEC-01 `requireBossAdmin`（含 `requireVerified`）严格保护的 HTTP 路由：
   * `POST /api/jev/choose` 与 `POST /api/jev/browser-loop`。
   * @param server JimuHttpServer 实例。
   */
  private registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. Layer 1 纯多选快决策 HTTP 接口（仅限 boss_admin / 本机回环）。
    app.post('/api/jev/choose', { bodyLimit: JEV_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);

      let parsedRequest: JevChoiceRequest;
      try {
        parsedRequest = parseHttpChoicePayload(req.body);
      } catch (err: unknown) {
        if (err instanceof jevChoiceMod.JevChoiceError) {
          await reply.code(err.statusCode).send({ ok: false, code: err.code, error: err.message });
          return;
        }
        throw err;
      }

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!reply.raw.writableEnded) {
          abortController.abort();
        }
      };
      req.raw.on('close', onClose);
      reply.raw.on('close', onClose);

      try {
        const choiceResult = await this.choose({
          ...parsedRequest,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted || reply.raw.writableEnded) return;

        await reply.code(200).send({
          ok: true,
          ...choiceResult,
        });
      } catch (err: unknown) {
        if (abortController.signal.aborted || reply.raw.writableEnded) return;

        if (err instanceof security.SecurityError) {
          throw err;
        }
        if (err instanceof jevChoiceMod.JevChoiceError) {
          await reply.code(err.statusCode).send({ ok: false, code: err.code, error: err.message });
          return;
        }
        await reply.code(500).send({
          ok: false,
          code: 'JEV_CHOICE_INTERNAL_ERROR',
          error: security.maskInlineSecrets(sessionHelpers.getErrorSummary(err)),
        });
      } finally {
        req.raw.off('close', onClose);
        reply.raw.off('close', onClose);
      }
    });

    //M 2. Layer 3 System-1/System-2 双环浏览器控制 HTTP 接口（仅限 boss_admin / 本机回环）。
    app.post('/api/jev/browser-loop', { bodyLimit: JEV_ROUTE_BODY_LIMIT }, async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireBossAdmin(requestAuth);

      let parsedLoopInput: DualLoopBrowserTaskInput;
      try {
        parsedLoopInput = parseBrowserLoopPayload(req.body, this.defaultAllowedProfiles, {
          fromTool: false,
          allowToolInteractive: true,
        });
      } catch (err: unknown) {
        if (err instanceof jevChoiceMod.JevChoiceError || err instanceof aobbMod.AobbAdapterError) {
          await reply.code(err.statusCode).send({ ok: false, code: err.code, error: err.message });
          return;
        }
        throw err;
      }

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!reply.raw.writableEnded) {
          abortController.abort();
        }
      };
      req.raw.on('close', onClose);
      reply.raw.on('close', onClose);

      try {
        const loopResult = await this.runBrowserLoop({
          ...parsedLoopInput,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted || reply.raw.writableEnded) return;

        await reply.code(200).send({
          ok: true,
          ...loopResult,
        });
      } catch (err: unknown) {
        if (abortController.signal.aborted || reply.raw.writableEnded) return;

        if (err instanceof security.SecurityError) {
          throw err;
        }
        if (err instanceof jevChoiceMod.JevChoiceError || err instanceof aobbMod.AobbAdapterError) {
          await reply.code(err.statusCode).send({ ok: false, code: err.code, error: err.message });
          return;
        }
        await reply.code(500).send({
          ok: false,
          code: 'JEV_BROWSER_LOOP_INTERNAL_ERROR',
          error: security.maskInlineSecrets(sessionHelpers.getErrorSummary(err)),
        });
      } finally {
        req.raw.off('close', onClose);
        reply.raw.off('close', onClose);
      }
    });
  }
}

/**
 * 幂等挂载 JEV × AOBB 三层快决策与双环编排服务（已挂载时直接返回）。
 * @param input 包含 Cordis 上下文与可选配置的挂载入参对象。
 */
export function mountJevDecision(input: MountJevDecisionInput): void {
  if (input.ctx.get('jevDecision') !== undefined) return;

  new JevDecisionService(input.ctx, input.rawConfig);
}

/**
 * Cordis 插件标准装配入口：幂等挂载 `jevDecision` 服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  mountJevDecision({ ctx, rawConfig });
}
