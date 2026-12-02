/**
 * JimuBots 前端模块化能力开关与会话/上下文轻量辅助工具：
 * 解析 `/api/health` 下发的 `enabledNavs` 与 `capabilities`（缺失时全量默认 true 兼容旧版与测试），
 * 过滤交互式引导专题并复用 ContextPanel 纯函数以保持既有文件不超行数基线。
 */
import * as guideData from './GuideData.ts';
import type * as types from './Types.ts';

/** 完整版默认全部可见的主工作模式清单。 */
export const DEFAULT_ENABLED_NAVS: readonly types.PrimaryConsoleMode[] = [
  'bots',
  'tasks',
  'workspace',
  'tutorial',
];

/** 后端 `/api/health` 下发的前端功能开关与可见性描述对象。 */
export interface ConsoleCapabilities {
  readonly bots: boolean;                                 /** Bots 对话主模式是否启用 */
  readonly tasks: boolean;                                /** 任务清单主模式是否启用 */
  readonly workspace: boolean;                            /** 工作区主模式是否启用 */
  readonly arch: boolean;                                 /** 架构主模式与图谱是否启用 */
  readonly settings: boolean;                             /** 设置入口是否启用 */
  readonly guide: boolean;                                /** 交互式引导是否启用 */
  readonly theme: boolean;                                /** 主题切换是否启用 */
  readonly programs: boolean;                             /** 外部程序管理接口是否启用 */
  readonly approvals: boolean;                            /** 人工审批接口与页签是否启用 */
  readonly trace: boolean;                                /** 事件轨迹接口与页签是否启用 */
  readonly replyAck: boolean;                             /** 待阅回复收件箱是否启用 */
  readonly modelsHealth: boolean;                         /** 模型健康度监控接口是否启用 */
  readonly subSessions: boolean;                          /** 后台子会话派发与查询是否启用 */
  readonly ctlist: boolean;                               /** 关联任务清单接口与页签是否启用 */
  readonly peerNode: boolean;                             /** 节点互联与外部渠道导入是否启用 */
  readonly userMgmt: boolean;                             /** 多用户账号管理接口是否启用 */
  readonly exportSession: boolean;                        /** 会话导出 Markdown 接口是否启用 */
  readonly enabledNavs: readonly types.PrimaryConsoleMode[]; /** 允许显示的左侧主导航列表 */
}

/**
 * 校验未知值是否为纯键值字典。
 * @param rawValue 待判定值。
 * @returns 普通对象返回 true。
 */
function isPlainObject(rawValue: unknown): rawValue is Record<string, unknown> {
  return typeof rawValue === 'object' && rawValue !== null && !Array.isArray(rawValue);
}

/**
 * 读取布尔能力字段（未显式传布尔值时按缺省值返回）。
 * @param capsObj 原始能力字典。
 * @param key 能力字段名。
 * @param fallback 未声明时的默认布尔值。
 * @returns 解析后的布尔值。
 */
function readCapabilityFlag(capsObj: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const val = capsObj[key];
  if (typeof val === 'boolean') return val;

  return fallback;
}

/**
 * 构造完整开启的默认前端能力快照（保证旧服务端与既有前端测试 100% 向后兼容）。
 * @returns 全量启用的默认能力开关对象。
 */
export function createDefaultCapabilities(): ConsoleCapabilities {
  return {
    bots: true,
    tasks: true,
    workspace: true,
    arch: true,
    settings: true,
    guide: true,
    theme: true,
    programs: true,
    approvals: true,
    trace: true,
    replyAck: true,
    modelsHealth: true,
    subSessions: true,
    ctlist: true,
    peerNode: true,
    userMgmt: true,
    exportSession: true,
    enabledNavs: DEFAULT_ENABLED_NAVS,
  };
}

/**
 * 从 `/api/health` 响应解析模块化功能开关与主导航白名单。
 * @param health 后端健康探针返回对象（未加载完成前传 undefined）。
 * @returns 规整后的前端能力开关对象。
 */
export function parseConsoleCapabilities(health?: types.HealthResponse): ConsoleCapabilities {
  if (health === undefined) return createDefaultCapabilities();

  const rawHealth = health as unknown as Record<string, unknown>;
  const rawCaps = rawHealth.capabilities;
  let capsObj: Record<string, unknown> = {};
  if (isPlainObject(rawCaps)) {
    capsObj = rawCaps;
  }

  const bots = readCapabilityFlag(capsObj, 'bots', true);
  const tasks = readCapabilityFlag(capsObj, 'tasks', true);
  const workspace = readCapabilityFlag(capsObj, 'workspace', true);
  const arch = readCapabilityFlag(capsObj, 'arch', true);
  const modeEnableMap: Readonly<Record<types.PrimaryConsoleMode, boolean>> = {
    bots,
    tasks,
    workspace,
    tutorial: arch,
  };

  /** @type {types.PrimaryConsoleMode[]} */
  const parsedNavs: types.PrimaryConsoleMode[] = [];
  const rawNavs = rawHealth.enabledNavs;
  if (Array.isArray(rawNavs)) {
    for (const item of rawNavs as readonly unknown[]) {
      if (item === 'bots' || item === 'tasks' || item === 'workspace' || item === 'tutorial') {
        if (modeEnableMap[item] && !parsedNavs.includes(item)) {
          parsedNavs.push(item);
        }
      }
    }
  }
  if (!Array.isArray(rawNavs)) {
    for (const mode of DEFAULT_ENABLED_NAVS) {
      if (modeEnableMap[mode]) {
        parsedNavs.push(mode);
      }
    }
  }
  if (parsedNavs.length === 0) {
    parsedNavs.push('bots');
  }

  return {
    bots,
    tasks,
    workspace,
    arch,
    settings: readCapabilityFlag(capsObj, 'settings', true),
    guide: readCapabilityFlag(capsObj, 'guide', true),
    theme: readCapabilityFlag(capsObj, 'theme', true),
    programs: readCapabilityFlag(capsObj, 'programs', true),
    approvals: readCapabilityFlag(capsObj, 'approvals', true),
    trace: readCapabilityFlag(capsObj, 'trace', true),
    replyAck: readCapabilityFlag(capsObj, 'replyAck', true),
    modelsHealth: readCapabilityFlag(capsObj, 'modelsHealth', true),
    subSessions: readCapabilityFlag(capsObj, 'subSessions', true),
    ctlist: readCapabilityFlag(capsObj, 'ctlist', true),
    peerNode: readCapabilityFlag(capsObj, 'peerNode', true),
    userMgmt: readCapabilityFlag(capsObj, 'userMgmt', true),
    exportSession: readCapabilityFlag(capsObj, 'exportSession', true),
    enabledNavs: parsedNavs,
  };
}

/**
 * 按当前启用模块筛选可展示的交互引导专题与步骤，剔除已隐藏页面与未挂载功能卡片。
 * @param topics 全部交互引导专题数组。
 * @param caps 当前前端能力开关。
 * @returns 仅包含当前可见功能步骤的专题数组。
 */
export function filterGuideTopicsByCapabilities(
  topics: readonly guideData.GuideTopicSpec[],
  caps: ConsoleCapabilities,
): guideData.GuideTopicSpec[] {
  const navSet = new Set<types.PrimaryConsoleMode>(caps.enabledNavs);
  const modeEnableMap: Readonly<Record<types.PrimaryConsoleMode, boolean>> = {
    bots: caps.bots && navSet.has('bots'),
    tasks: caps.tasks && navSet.has('tasks'),
    workspace: caps.workspace && navSet.has('workspace'),
    tutorial: caps.arch && navSet.has('tutorial'),
  };

  /** @type {guideData.GuideTopicSpec[]} */
  const visibleTopics: guideData.GuideTopicSpec[] = [];
  for (const topic of topics) {
    if (!modeEnableMap[topic.mode]) {
      continue;
    }

    const keptSteps = topic.steps.filter((step) => {
      if (!modeEnableMap[step.mode]) return false;
      if (!caps.trace && step.id === 'bots-trace-drawer') return false;
      if (!caps.approvals && step.id === 'bots-approval-drawer') return false;
      if (!caps.userMgmt && step.id === 'auth-users-mgmt') return false;

      return true;
    });
    if (keptSteps.length === 0) {
      continue;
    }

    visibleTopics.push({ ...topic, steps: keptSteps });
  }
  return visibleTopics;
}

/**
 * 基于已过滤的可见专题执行关键词检索与当前页置顶排序。
 * @param searchQuery 用户输入的搜索关键词。
 * @param preferredMode 当前所处主工作模式。
 * @param caps 当前前端能力开关。
 * @returns 过滤与排序后的专题命中结果数组。
 */
export function filterGuideMatchesByCapabilities(
  searchQuery: string,
  preferredMode: types.PrimaryConsoleMode,
  caps: ConsoleCapabilities,
): guideData.GuideTopicFilterResult[] {
  const visibleTopics = filterGuideTopicsByCapabilities(guideData.GUIDE_TOPICS, caps);
  const visibleById = new Map<string, guideData.GuideTopicSpec>();
  for (const topic of visibleTopics) {
    visibleById.set(topic.id, topic);
  }

  const rawMatches = guideData.filterGuideTopics(searchQuery, preferredMode);
  const filteredResults: guideData.GuideTopicFilterResult[] = [];
  for (const matchItem of rawMatches) {
    const visibleTopic = visibleById.get(matchItem.topic.id);
    if (visibleTopic === undefined) {
      continue;
    }
    const visibleStepIds = new Set(visibleTopic.steps.map((step) => step.id));
    const filteredMatchedIds = matchItem.matchedStepIds.filter((stepId) => visibleStepIds.has(stepId));
    if (searchQuery.trim().length > 0 && filteredMatchedIds.length === 0) {
      continue;
    }

    filteredResults.push({
      topic: visibleTopic,
      isRecommendedForMode: matchItem.isRecommendedForMode,
      matchedStepIds: filteredMatchedIds,
    });
  }
  return filteredResults;
}

/**
 * 生成 20 位时间有序纯数字会话编号（YYYYMMDDHHmmss + 6 位随机数字），与后端会话 ID 规范一致。
 * @returns 20 位时间有序数字 ID 字符串。
 */
export function createTimeOrderedSessionId(): string {
  const now = new Date();
  const stamp =
    String(now.getFullYear())
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0')
    + String(now.getHours()).padStart(2, '0')
    + String(now.getMinutes()).padStart(2, '0')
    + String(now.getSeconds()).padStart(2, '0');
  let randomNum = Math.floor(Math.random() * 1_000_000);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    const firstVal = arr[0];
    if (firstVal !== undefined) {
      randomNum = firstVal % 1_000_000;
    }
  }
  return `${stamp}${String(randomNum).padStart(6, '0')}`;
}

/**
 * 格式化事件快照变量字典中的任意值为单行紧凑字符串。
 * @param factValue 原始变量值。
 * @returns 可读展示字符串。
 */
export function formatPanelFactValue(factValue: unknown): string {
  if (factValue === null) return 'null';
  if (factValue === undefined) return 'undefined';
  if (typeof factValue === 'string') return factValue;
  if (typeof factValue === 'number' || typeof factValue === 'boolean') return String(factValue);

  try {
    return JSON.stringify(factValue);
  } catch {
    return '[Unserializable]';
  }
}

/**
 * 美化脱敏后的轨迹 JSON 快照内容展示。
 * @param rawContent 原始快照字符串。
 * @returns 格式化后的文本或原文本。
 */
export function formatPanelBlobContent(rawContent: string): string {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return rawContent;

  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    return JSON.stringify(parsedJson, null, 2);
  } catch {
    return rawContent;
  }
}

/**
 * 格式化模型 Token 用量紧凑读数（例如 `1.2K` / `2.5M`）。
 * @param rawTokens 原始 Token 计数。
 * @returns 紧凑展示字符串。
 */
export function formatHealthTokenCount(rawTokens: number): string {
  if (!Number.isFinite(rawTokens) || rawTokens <= 0) return '0';
  if (rawTokens >= 1_000_000) return `${(rawTokens / 1_000_000).toFixed(1)}M`;
  if (rawTokens >= 1_000) return `${(rawTokens / 1_000).toFixed(1)}K`;

  return String(Math.round(rawTokens));
}

/**
 * 计算单个冷却中模型的实时剩余冷却秒数。
 * @param entry 模型健康度条目。
 * @param nowMs 当前毫秒时间戳。
 * @returns 剩余冷却秒数（非冷却态返回 0）。
 */
export function computeModelCooldownSec(entry: types.ModelHealthEntry, nowMs: number): number {
  if (entry.state !== 'cooldown') return 0;

  if (entry.cooldownUntil !== null && Number.isFinite(entry.cooldownUntil)) {
    const deltaMs = entry.cooldownUntil - nowMs;
    if (deltaMs <= 0) return 0;

    return Math.ceil(deltaMs / 1000);
  }
  if (entry.cooldownRemainingMs <= 0) return 0;

  return Math.ceil(entry.cooldownRemainingMs / 1000);
}

/**
 * 判断当前会话来源渠道（飞书 / 网页）。
 * @param input 会话 ID、渠道字段与扩展元数据。
 * @returns 来源渠道枚举 `'feishu' | 'web'`。
 */
export function resolveSessionSourceKind(input: {
  readonly sessionId: string | undefined;
  readonly channel?: string;
  readonly meta?: Record<string, unknown>;
}): 'feishu' | 'web' {
  if (input.channel !== undefined && input.channel.trim().toLowerCase() === 'feishu') {
    return 'feishu';
  }

  if (input.meta !== undefined && typeof input.meta.channel === 'string') {
    if (input.meta.channel.trim().toLowerCase() === 'feishu') return 'feishu';
  }
  if (input.sessionId !== undefined) {
    const cleanId = input.sessionId.trim();
    if (cleanId.startsWith('ses_feishu_') || cleanId.startsWith('feishu_')) return 'feishu';
  }
  return 'web';
}

/**
 * 将可选工作区列表与当前绑定工作区合并去重。
 * @param workspaces 后端授权工作区清单。
 * @param activeWorkspace 当前会话绑定工作区。
 * @returns 去重后的工作区名称数组。
 */
export function buildSelectableWorkspaceNames(
  workspaces: readonly types.WorkspaceProfile[],
  activeWorkspace: string,
): string[] {
  const nameList: string[] = [];
  const seen = new Set<string>();
  const cleanActive = activeWorkspace.trim();
  if (cleanActive.length > 0) {
    seen.add(cleanActive);
    nameList.push(cleanActive);
  }
  for (const wsProfile of workspaces) {
    const cleanName = wsProfile.name.trim();
    if (cleanName.length > 0 && !seen.has(cleanName)) {
      seen.add(cleanName);
      nameList.push(cleanName);
    }
  }
  return nameList;
}
