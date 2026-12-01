/**
 * Layer 3 — System-1 / System-2 双环浏览器编排器（`DualLoopOrchestrator.ts`）：
 * 组合 Layer 1（纯多选快决策引擎 `JevChoiceEngine`）与 Layer 2（纯原子 AOBB 适配器 `AobbAtomicAdapter`），
 * 为外环慢模型（System 2）提供单次可调用的多步自主内环工具函数 `runDualLoopBrowserTask`：
 * 1. 先采集紧凑 AOBB 多浏览器/标签页快照与当前页观测，严守授权配置白名单（绝不自启/关闭浏览器）；
 * 2. 每步首道运行 <5ms S0 确定性门禁（验证码 / Google Reauth / 登录 / 支付 / 高危不可逆操作），
 *    命中即刻零 Token 停机交回人工；
 * 3. 拼装省 Token 的 `A/B/C... + [ESCALATE_S2] / [ESCALATE_HUMAN] / [DONE]` 选项提交 Layer 1 快决策；
 * 4. 命中 `DONE` / `ESCALATE_S2` / `ESCALATE_HUMAN` 或达到 `maxSteps`（默认 8，上限 20）时优雅收口，
 *    将紧凑轨迹 `trace` 与末帧观测 `finalObservation` 交回外环 System-2 慢模型继续决策。
 */
import * as perfHooks from 'node:perf_hooks';
import * as aobbMod from './AobbAtomicAdapter.ts';
import type {
  AobbAtomicAdapter,
  AobbAtomicOption,
  AobbExecutionMode,
  AobbHumanGateMatch,
  AobbInstanceSummary,
  AobbInstancesSnapshot,
  AobbPageObservation,
} from './AobbAtomicAdapter.ts';
import * as jevChoiceMod from './JevChoiceEngine.ts';
import type {
  JevChoiceEngine,
  JevChoiceFallbackReason,
  JevChoiceModelRunner,
  JevChoiceOption,
  JevHttpFetch,
} from './JevChoiceEngine.ts';

/** 双环内环默认最大步数。 */
export const DEFAULT_DUAL_LOOP_MAX_STEPS = 8;

/** 双环内环允许的最大步数硬上限。 */
export const HARD_MAX_DUAL_LOOP_STEPS = 20;

/** 编排器内环退出终态分类。 */
export type DualLoopExitStatus =
  | 'done'
  | 'escalate_s2'
  | 'escalate_human'
  | 'max_steps_reached'
  | 'aborted';

/** 单步内环执行与决策轨迹条目。 */
export interface DualLoopStepTrace {
  readonly step: number;                /** 步数序号（从 1 开始） */
  readonly profileId: string;           /** 本步操作的 AOBB 实例 ID */
  readonly tabId: string;               /** 本步操作的标签页 ID */
  readonly url: string;                 /** 观测页面 URL（已脱敏截断） */
  readonly domHash: string;             /** 本步页面蒸馏结构 SHA-256 指纹 */
  readonly selectedKey: string;         /** System-1 选中的选项键 */
  readonly action: string;              /** 执行的原子动作类型 */
  readonly label: string;               /** 选中选项简明描述 */
  readonly confidence: number;          /** 本步决策置信度 */
  readonly executionOk: boolean;        /** 执行层是否成功执行 */
  readonly blocked?: boolean;           /** 是否被只读锁或敏感门禁拦截 */
  readonly detail: string;              /** 本步执行摘要或拦截说明 */
  readonly choiceLatencyMs: number;     /** 快决策模型耗时毫秒数 */
  readonly actionLatencyMs: number;     /** 原子动作执行耗时毫秒数 */
}

/** `runDualLoopBrowserTask` 单对象入参（遵循 `#783` 规范）。 */
export interface DualLoopBrowserTaskInput {
  readonly goal: string;                              /** 本轮子任务目标描述 */
  readonly mode: AobbExecutionMode;                   /** 安全模式（readonly / interactive） */
  readonly allowedProfiles: readonly string[];        /** 允许触碰的 AOBB 配置白名单 */
  readonly maxSteps?: number;                         /** 可选最大步数（默认 8，上限 20） */
  readonly profileId?: string;                        /** 可选优先使用的 AOBB 配置 ID */
  readonly tabId?: string;                            /** 可选优先使用的标签页 ID */
  readonly initialUrl?: string;                       /** 可选内环启动前导航的目标安全 URL */
  readonly providerId?: string;                       /** 可选快决策供应商 ID */
  readonly model?: string;                            /** 可选快决策模型标识 */
  readonly timeoutMs?: number;                        /** 可选单步快决策超时毫秒数 */
  readonly minConfidence?: number;                    /** 可选快决策最低置信度阈值 */
  readonly maxOptions?: number;                       /** 可选每步最多提取选项数 */
  readonly signal?: AbortSignal;                      /** 可选外部中止信号 */
  readonly choiceRunner?: JevChoiceModelRunner;       /** 可选离线单测快决策回调 */
  readonly fetchImpl?: JevHttpFetch;                  /** 可选底层 fetch 桩（单测用） */
}

/** `runDualLoopBrowserTask` 交回外环慢模型的紧凑结构化结果。 */
export interface DualLoopBrowserTaskResult {
  readonly status: DualLoopExitStatus;                    /** 内环退出终态 */
  readonly escalatesToS2: boolean;                        /** 是否需要外环 System-2 慢模型介入接手 */
  readonly requiresHuman: boolean;                        /** 是否需要暂停自动化交由人工处理 */
  readonly humanGate?: AobbHumanGateMatch;                /** S0 人工门禁命中的原因详情 */
  readonly fallbackReason?: JevChoiceFallbackReason;      /** Layer 1 降级升级的结构化原因 */
  readonly reason: string;                                /** 简明中文退出/交接说明 */
  readonly profileId?: string;                            /** 最终活跃的 AOBB 实例 ID */
  readonly tabId?: string;                                /** 最终活跃的标签页 ID */
  readonly stepsExecuted: number;                         /** 实际执行的原子交互步数 */
  readonly maxSteps: number;                              /** 本次配置的最大步数预算 */
  readonly trace: readonly DualLoopStepTrace[];           /** 紧凑步级轨迹记录 */
  readonly finalObservation?: AobbPageObservation;        /** 末帧蒸馏页面观测快照 */
  readonly instancesSnapshot?: AobbInstancesSnapshot;     /** 多浏览器实例与标签页紧凑快照 */
  readonly totalLatencyMs: number;                        /** 双环内环总耗时毫秒数 */
  readonly stateless: true;                               /** 严格无状态执行标记 */
}

/** 构造 `DualLoopOrchestrator` 的单对象入参（遵循 `#783` 规范）。 */
export interface DualLoopOrchestratorDeps {
  readonly choiceEngine: JevChoiceEngine;     /** Layer 1 独立快决策引擎 */
  readonly aobbAdapter: AobbAtomicAdapter;    /** Layer 2 纯原子 AOBB 适配器 */
}

/** 单个字母选项最大表容量（A..Z）。 */
const ALPHABET_OPTION_KEYS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * 实时读取可选中止信号状态（规避跨 await 控制流窄化误判）。
 * @param signal 可选 AbortSignal 对象。
 * @returns 已中止返回 true。
 */
function isAbortSignalTriggered(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * 计算自起始高精度时间戳以来的非负耗时毫秒数。
 * @param startedAt `perfHooks.performance.now()` 起始值。
 * @returns 非负耗时毫秒数。
 */
function measureElapsedMs(startedAt: number): number {
  const delta = perfHooks.performance.now() - startedAt;
  if (!Number.isFinite(delta) || delta <= 0) return 0;

  return Number(delta.toFixed(3));
}

/**
 * 校验并归一化内环步数预算（默认 8，严格约束 1..20）。
 * @param rawMaxSteps 调用方可选传入的最大步数。
 * @returns 校验后的整数步数上限。
 */
function resolveDualLoopMaxSteps(rawMaxSteps: number | undefined): number {
  if (rawMaxSteps === undefined) return DEFAULT_DUAL_LOOP_MAX_STEPS;

  if (!Number.isInteger(rawMaxSteps) || rawMaxSteps < 1 || rawMaxSteps > HARD_MAX_DUAL_LOOP_STEPS) {
    throw new jevChoiceMod.JevChoiceError(
      400,
      'BAD_INPUT',
      `maxSteps 必须为 1 到 ${String(HARD_MAX_DUAL_LOOP_STEPS)} 之间的整数`,
    );
  }
  return rawMaxSteps;
}

/**
 * 校验并清洗授权 AOBB 配置名白名单（拒绝空清单，严守零越权默认拒绝底线）。
 * @param rawAllowedProfiles 原始允许列表。
 * @returns 去重且非空的授权配置名数组。
 */
function resolveValidatedAllowedProfiles(rawAllowedProfiles: readonly string[]): string[] {
  if (!Array.isArray(rawAllowedProfiles)) {
    throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'allowedProfiles 必须为非空配置名数组');
  }

  const cleanList: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawAllowedProfiles) {
    if (typeof entry !== 'string') {
      continue;
    }
    const clean = entry.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      cleanList.push(clean);
    }
  }
  if (cleanList.length === 0) {
    throw new aobbMod.AobbAdapterError(
      400,
      'ALLOWED_PROFILES_REQUIRED',
      '必须显式指定至少一个授权的 allowedProfiles',
    );
  }
  return cleanList;
}

/**
 * 拼装省 Token 的内环上下文摘要（含运行模式、步数进度、多浏览器标签页概览、近几步轨迹及本步蒸馏快照）。
 * @param input 摘要拼装所需的全部只读观测数据。
 * @returns 紧凑文本上下文摘要。
 */
function buildStepContextSummary(input: {
  readonly mode: AobbExecutionMode;                 /** 执行安全模式 */
  readonly step: number;                            /** 当前步序号 */
  readonly maxSteps: number;                        /** 步数预算上限 */
  readonly activeProfileId: string;                 /** 当前活跃实例 ID */
  readonly activeTabId: string;                     /** 当前活跃标签页 ID */
  readonly instancesText: string;                   /** 多浏览器标签页紧凑快照 */
  readonly observation: AobbPageObservation;        /** 当前页蒸馏观测 */
  readonly trace: readonly DualLoopStepTrace[];     /** 历史已执行轨迹 */
  readonly prevDomHash?: string;                    /** 上一步页面指纹 */
}): string {
  const lines: string[] = [
    `[runtime] mode=${input.mode} step=${String(input.step)}/${String(input.maxSteps)} `
      + `profile=${input.activeProfileId} tab=${input.activeTabId}`,
  ];
  if (input.mode === 'readonly') {
    lines.push('[policy] 当前为只读模式（readonly），禁止选择 input、表单提交或变更类操作');
  }
  if (input.prevDomHash !== undefined) {
    lines.push(`[state] dom_unchanged_since_last_step=${String(input.prevDomHash === input.observation.domHash)}`);
  }
  lines.push(input.instancesText);

  if (input.trace.length > 0) {
    lines.push('[recent_steps]');
    const tail = input.trace.slice(-3);
    for (const item of tail) {
      lines.push(
        `  #${String(item.step)} ${item.selectedKey}(${item.action}) -> ok=${String(item.executionOk)} ${item.detail}`,
      );
    }
  }

  lines.push('[active_page_snapshot]');
  lines.push(input.observation.compactText);
  return lines.join('\n');
}

/** 同实例内供 `switch_tab` 备选的紧凑标签页摘要。 */
interface ExtraTabSummary {
  readonly tabId: string;    /** 标签页唯一 ID */
  readonly title: string;    /** 标签页标题 */
  readonly url: string;      /** 标签页地址 */
}

/**
 * 将页面原子选项与同一实例内其他非活跃标签页的 `switch_tab` 选项合并为 Layer 1 选项表。
 * @param input 页面观察选项、当前实例其余标签页与总选项数上限。
 * @returns 可执行原子选项数组与供 `JevChoiceEngine` 消费的领域无关选项数组。
 */
function combineStepOptions(input: {
  readonly pageOptions: readonly AobbAtomicOption[];    /** 页面提取的原子选项 */
  readonly extraTabs: readonly ExtraTabSummary[];       /** 同实例其余打开标签页 */
  readonly maxOptions: number;                          /** 单步总选项数上限 */
}): {
  readonly optionByKey: ReadonlyMap<string, AobbAtomicOption>;    /** 选项键到可执行原子动作的映射 */
  readonly choiceOptions: readonly JevChoiceOption[];             /** 传给 Layer 1 的纯选项描述列表 */
} {
  const optionByKey = new Map<string, AobbAtomicOption>();
  const choiceOptions: JevChoiceOption[] = [];

  for (const pageOpt of input.pageOptions) {
    optionByKey.set(pageOpt.key, pageOpt);
    choiceOptions.push({
      key: pageOpt.key,
      action: pageOpt.action,
      label: pageOpt.label,
      riskLevel: pageOpt.riskLevel,
      meta: {
        ...(pageOpt.targetRef !== undefined && { targetRef: pageOpt.targetRef }),
        ...(pageOpt.targetTabId !== undefined && { targetTabId: pageOpt.targetTabId }),
      },
    });
  }

  const slotCap = Math.min(ALPHABET_OPTION_KEYS.length, Math.max(input.maxOptions, input.pageOptions.length));
  let tabAdded = 0;
  for (const tab of input.extraTabs) {
    if (choiceOptions.length >= slotCap || tabAdded >= 2) {
      break;
    }

    const nextKey = ALPHABET_OPTION_KEYS[choiceOptions.length];
    if (nextKey === undefined || optionByKey.has(nextKey)) {
      break;
    }

    const switchOption: AobbAtomicOption = {
      key: nextKey,
      action: 'switch_tab',
      label: `[switch_tab] 切换至标签页 ${tab.tabId} (${tab.title || tab.url || 'untitled'})`,
      riskLevel: 'safe',
      targetTabId: tab.tabId,
    };
    optionByKey.set(nextKey, switchOption);
    choiceOptions.push({
      key: switchOption.key,
      action: switchOption.action,
      label: switchOption.label,
      riskLevel: switchOption.riskLevel,
      meta: { targetTabId: tab.tabId },
    });
    tabAdded += 1;
  }

  return { optionByKey, choiceOptions };
}

/**
 * Layer 3 双环浏览器编排器（连接 Layer 1 独立快决策引擎与 Layer 2 纯原子 AOBB 适配器）。
 */
export class DualLoopOrchestrator {
  private readonly choiceEngine: JevChoiceEngine;     /** Layer 1 独立快决策引擎 */
  private readonly aobbAdapter: AobbAtomicAdapter;    /** Layer 2 纯原子浏览器适配器 */

  /**
   * 构造双环浏览器编排器实例。
   * @param deps 注入的 Layer 1 与 Layer 2 依赖组件（`#783` 单对象入参）。
   */
  constructor(deps: DualLoopOrchestratorDeps) {
    this.choiceEngine = deps.choiceEngine;
    this.aobbAdapter = deps.aobbAdapter;
  }

  /**
   * 执行 System-1 内环自主浏览/交互循环并在达成目标、需慢模型介入或触发 S0 人工门禁时交回外环 System-2。
   * @param input 目标、模式、授权配置白名单与可选控制参数（`#783` 单对象入参）。
   * @returns 含紧凑轨迹与末帧观测的双环退出结果。
   */
  async runDualLoopBrowserTask(input: DualLoopBrowserTaskInput): Promise<DualLoopBrowserTaskResult> {
    const startedAt = perfHooks.performance.now();
    if (typeof input.goal !== 'string' || input.goal.trim().length === 0) {
      throw new jevChoiceMod.JevChoiceError(400, 'BAD_INPUT', 'goal 必须为非空字符串');
    }
    if (input.mode !== 'readonly' && input.mode !== 'interactive') {
      throw new aobbMod.AobbAdapterError(400, 'BAD_INPUT', 'mode 必须为 readonly 或 interactive');
    }

    const goal = input.goal.trim();
    const allowedProfiles = resolveValidatedAllowedProfiles(input.allowedProfiles);
    const maxSteps = resolveDualLoopMaxSteps(input.maxSteps);
    if (input.profileId !== undefined && input.profileId.trim().length > 0) {
      const requestedProfile = input.profileId.trim();
      if (!allowedProfiles.includes(requestedProfile)) {
        throw new aobbMod.AobbAdapterError(
          403,
          'PROFILE_NOT_ALLOWED',
          `指定实例 ${requestedProfile} 不在 allowedProfiles 白名单内`,
        );
      }
    }

    if (isAbortSignalTriggered(input.signal)) {
      return {
        status: 'aborted',
        escalatesToS2: true,
        requiresHuman: false,
        reason: '浏览器双环任务在启动前已被中止',
        stepsExecuted: 0,
        maxSteps,
        trace: [],
        totalLatencyMs: measureElapsedMs(startedAt),
        stateless: true,
      };
    }

    const instancesSnapshot = await this.aobbAdapter.listInstancesAndTabs({
      allowedProfiles,
      signal: input.signal,
    });

    let activeInstance: AobbInstanceSummary | undefined = instancesSnapshot.instances[0];
    if (input.profileId !== undefined && input.profileId.trim().length > 0) {
      const targetId = input.profileId.trim();
      activeInstance = instancesSnapshot.instances.find(
        (inst) => inst.profileId === targetId || inst.name === targetId,
      );
    }

    if (activeInstance === undefined) {
      return {
        status: 'escalate_s2',
        escalatesToS2: true,
        requiresHuman: false,
        reason: '未发现正在运行的授权 AOBB 实例（严守不自动拉起/不触碰未授权浏览器原则），交回外环慢模型处理',
        stepsExecuted: 0,
        maxSteps,
        trace: [],
        instancesSnapshot,
        totalLatencyMs: measureElapsedMs(startedAt),
        stateless: true,
      };
    }

    const activeProfileId = activeInstance.profileId;
    let activeTabId = input.tabId?.trim() ?? '';
    if (activeTabId.length === 0) {
      const firstActive = activeInstance.tabs.find((t) => t.active);
      activeTabId = firstActive?.tabId ?? activeInstance.tabs[0]?.tabId ?? 'active';
    }

    const trace: DualLoopStepTrace[] = [];

    //M 可选启动前导航：在目标 AOBB AI 专属标签页打开安全 URL（受 SEC-05 校验）。
    if (typeof input.initialUrl === 'string' && input.initialUrl.trim().length > 0) {
      const navResult = await this.aobbAdapter.executeAtomicAction({
        profileId: activeProfileId,
        tabId: activeTabId,
        mode: input.mode,
        allowedProfiles,
        option: {
          key: 'NAV',
          action: 'navigate',
          label: `初始安全导航至 ${input.initialUrl.trim()}`,
          riskLevel: 'safe',
          targetUrl: input.initialUrl.trim(),
        },
        signal: input.signal,
      });
      if (navResult.blocked) {
        return {
          status: 'escalate_s2',
          escalatesToS2: true,
          requiresHuman: false,
          reason: navResult.detail,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: 0,
          maxSteps,
          trace,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }
      activeTabId = navResult.tabId;
    }

    let prevDomHash: string | undefined;
    let lastObservation: AobbPageObservation | undefined;
    let maxOptions = 12;
    if (typeof input.maxOptions === 'number' && Number.isFinite(input.maxOptions) && input.maxOptions > 0) {
      maxOptions = Math.min(ALPHABET_OPTION_KEYS.length, Math.floor(input.maxOptions));
    }

    for (let step = 1; step <= maxSteps; step += 1) {
      if (isAbortSignalTriggered(input.signal)) {
        return {
          status: 'aborted',
          escalatesToS2: true,
          requiresHuman: false,
          reason: '浏览器双环任务在执行中途被中止',
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          ...(lastObservation !== undefined && { finalObservation: lastObservation }),
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      //M 1. 观测当前 AOBB 页面紧凑快照与原子选项。
      const observation = await this.aobbAdapter.observeActivePage({
        profileId: activeProfileId,
        tabId: activeTabId,
        maxOptions,
        allowedProfiles,
        signal: input.signal,
      });
      activeTabId = observation.tabId;
      lastObservation = observation;

      //G 2. S0 确定性门禁检测（< 5ms，零模型消耗）：命中即刻暂停并要求人工介入。
      if (observation.humanGate !== undefined) {
        return {
          status: 'escalate_human',
          escalatesToS2: false,
          requiresHuman: true,
          humanGate: observation.humanGate,
          reason: observation.humanGate.reason,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          finalObservation: observation,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      //M 3. 拼装纯选择上下文并调用 Layer 1 快决策引擎（JevChoiceEngine）。
      const otherTabs = activeInstance.tabs.filter((t) => t.tabId !== activeTabId);
      const { optionByKey, choiceOptions } = combineStepOptions({
        pageOptions: observation.options,
        extraTabs: otherTabs,
        maxOptions,
      });

      const contextSummary = buildStepContextSummary({
        mode: input.mode,
        step,
        maxSteps,
        activeProfileId,
        activeTabId,
        instancesText: instancesSnapshot.compactText,
        observation,
        trace,
        prevDomHash,
      });

      const choiceResult = await this.choiceEngine.choose({
        goal,
        contextSummary,
        options: choiceOptions,
        providerId: input.providerId,
        model: input.model,
        timeoutMs: input.timeoutMs,
        minConfidence: input.minConfidence,
        signal: input.signal,
        runner: input.choiceRunner,
        fetchImpl: input.fetchImpl,
      });

      //M 4. 命中系统级保留项时干净退出内环并交回外环慢模型或人工。
      if (choiceResult.selectedKey === 'DONE') {
        return {
          status: 'done',
          escalatesToS2: false,
          requiresHuman: false,
          reason: choiceResult.reason,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          finalObservation: observation,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      if (choiceResult.selectedKey === 'ESCALATE_HUMAN') {
        return {
          status: 'escalate_human',
          escalatesToS2: false,
          requiresHuman: true,
          reason: choiceResult.reason,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          finalObservation: observation,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      if (choiceResult.selectedKey === 'ESCALATE_S2') {
        return {
          status: 'escalate_s2',
          escalatesToS2: true,
          requiresHuman: false,
          ...(choiceResult.fallbackReason !== undefined && { fallbackReason: choiceResult.fallbackReason }),
          reason: choiceResult.reason,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          finalObservation: observation,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      const selectedAtomicOption = optionByKey.get(choiceResult.selectedKey);
      if (selectedAtomicOption === undefined) {
        return {
          status: 'escalate_s2',
          escalatesToS2: true,
          requiresHuman: false,
          fallbackReason: 'INVALID_OPTION',
          reason: `内环选项映射未命中键 ${choiceResult.selectedKey}，已安全交回外环慢模型`,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          finalObservation: observation,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      //M 5. 执行 Layer 2 纯原子动作（受 readonly 只读安全锁与白名单双重守卫）。
      const actionResult = await this.aobbAdapter.executeAtomicAction({
        profileId: activeProfileId,
        tabId: activeTabId,
        option: selectedAtomicOption,
        mode: input.mode,
        allowedProfiles,
        inputValue: choiceResult.inputText,
        signal: input.signal,
      });

      trace.push({
        step,
        profileId: activeProfileId,
        tabId: activeTabId,
        url: observation.url,
        domHash: observation.domHash,
        selectedKey: choiceResult.selectedKey,
        action: selectedAtomicOption.action,
        label: selectedAtomicOption.label,
        confidence: choiceResult.confidence,
        executionOk: actionResult.ok,
        ...(actionResult.blocked && { blocked: true }),
        detail: actionResult.detail,
        choiceLatencyMs: choiceResult.latencyMs,
        actionLatencyMs: actionResult.latencyMs,
      });

      if (actionResult.blocked) {
        if (actionResult.blockReason === 'SENSITIVE_GATE_BLOCKED') {
          return {
            status: 'escalate_human',
            escalatesToS2: false,
            requiresHuman: true,
            reason: actionResult.detail,
            profileId: activeProfileId,
            tabId: activeTabId,
            stepsExecuted: trace.length,
            maxSteps,
            trace,
            finalObservation: observation,
            instancesSnapshot,
            totalLatencyMs: measureElapsedMs(startedAt),
            stateless: true,
          };
        }
        return {
          status: 'escalate_s2',
          escalatesToS2: true,
          requiresHuman: false,
          reason: actionResult.detail,
          profileId: activeProfileId,
          tabId: activeTabId,
          stepsExecuted: trace.length,
          maxSteps,
          trace,
          finalObservation: observation,
          instancesSnapshot,
          totalLatencyMs: measureElapsedMs(startedAt),
          stateless: true,
        };
      }

      prevDomHash = observation.domHash;
      activeTabId = actionResult.tabId;
    }

    //M 达到 maxSteps 上限后，采集末帧页面状态供外环慢模型决定下一步或验收。
    if (!isAbortSignalTriggered(input.signal)) {
      const postLoopObservation = await this.aobbAdapter
        .observeActivePage({
          profileId: activeProfileId,
          tabId: activeTabId,
          maxOptions,
          allowedProfiles,
          signal: input.signal,
        })
        .catch(() => lastObservation);
      if (postLoopObservation !== undefined) {
        lastObservation = postLoopObservation;
        if (postLoopObservation.humanGate !== undefined) {
          return {
            status: 'escalate_human',
            escalatesToS2: false,
            requiresHuman: true,
            humanGate: postLoopObservation.humanGate,
            reason: postLoopObservation.humanGate.reason,
            profileId: activeProfileId,
            tabId: postLoopObservation.tabId,
            stepsExecuted: trace.length,
            maxSteps,
            trace,
            finalObservation: postLoopObservation,
            instancesSnapshot,
            totalLatencyMs: measureElapsedMs(startedAt),
            stateless: true,
          };
        }
      }
    }

    return {
      status: 'max_steps_reached',
      escalatesToS2: true,
      requiresHuman: false,
      reason: `内环已达到最大步数预算（${String(maxSteps)} 步），已携完整轨迹与末帧快照交回外环慢模型`,
      profileId: activeProfileId,
      tabId: activeTabId,
      stepsExecuted: trace.length,
      maxSteps,
      trace,
      ...(lastObservation !== undefined && { finalObservation: lastObservation }),
      instancesSnapshot,
      totalLatencyMs: measureElapsedMs(startedAt),
      stateless: true,
    };
  }
}
