/**
 * 积木 AI 思考强度枚举规整、模型支持档位解析、展示文案与作用域持久化工具模块（归位 web/utils/）：
 * 1. 支持 default / none / off / low / medium / high / xhigh / max / ultra 全部九档；
 * 2. 提供 resolveDefaultThinkingEffort({ levels, defaultLevel }) 与按模型目录查询支持档位纯函数；
 * 3. 零 React/AntD 依赖，供 web/stores/ChatStore.ts 与 web/shared/ThinkingEffortSelect.tsx 等共用。
 */
import type * as types from '../types/Types.ts';
import * as storageUtils from './StorageUtils.ts';

/** localStorage 按「作用域:模型」持久化思考强度的键名。 */
const THINKING_EFFORT_STORAGE_KEY = 'jimubots.web.thinkingEffortByScope';

/** 具体思考强度档位标准升序序列（不含虚构占位 default）。 */
export const CONCRETE_THINKING_EFFORT_ORDER: readonly types.ThinkingEffort[] = [
  'none',
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];

/** 思考强度全量枚举展示顺序。 */
export const THINKING_EFFORT_ORDER: readonly types.ThinkingEffort[] = [
  'default',
  ...CONCRETE_THINKING_EFFORT_ORDER,
];

/** 单档思考强度的完整文案与语义说明结构。 */
export interface ThinkingEffortDisplayMeta {
  /** 下拉选择器完整选项文案。 */
  readonly optionLabel: string;
  /** 气泡头栏与元信息栏徽章文案（default 为空串不展示）。 */
  readonly badgeLabel: string;
  /** 左侧对话树行尾极简短标签文案（default 为空串不占空间）。 */
  readonly treeLabel: string;
  /** 档位语义中文说明。 */
  readonly description: string;
}

/** 当前选中模型的思考强度支持能力规格。 */
export interface ModelReasoningSpec {
  /** 规整去重后的模型真实支持档位列表（不支持时为空数组）。 */
  readonly reasoningLevels: readonly types.ThinkingEffort[];
  /** 解析后的默认推荐思考档位（通常为次高档，不支持时为 undefined）。 */
  readonly defaultReasoningLevel: types.ThinkingEffort | undefined;
  /** 是否在模型目录中匹配到对应模型条目。 */
  readonly matched: boolean;
}

/** 思考强度枚举升序权重查表（用于对接口返回档位按强弱排序）。 */
const EFFORT_RANK_MAP: Readonly<Record<types.ThinkingEffort, number>> = {
  default: 0,
  none: 1,
  off: 2,
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
  ultra: 8,
};

/** 九档思考强度文案与语义说明查表。 */
export const THINKING_EFFORT_META_MAP: Readonly<
  Record<types.ThinkingEffort, ThinkingEffortDisplayMeta>
> = {
  default: {
    optionLabel: '默认',
    badgeLabel: '',
    treeLabel: '',
    description: '跟随模型或后台任务默认策略',
  },
  none: {
    optionLabel: '关闭 (none)',
    badgeLabel: '思考: 关',
    treeLabel: '无思',
    description: '关闭额外推理，最快直出回复',
  },
  off: {
    optionLabel: '关闭 (off)',
    badgeLabel: '思考: 关',
    treeLabel: '无思',
    description: '关闭额外推理，最快直出回复',
  },
  low: {
    optionLabel: '低 (low)',
    badgeLabel: '思考: 低',
    treeLabel: '低思',
    description: '轻量思考，适合简单问答',
  },
  medium: {
    optionLabel: '中 (medium)',
    badgeLabel: '思考: 中',
    treeLabel: '中思',
    description: '均衡思考深度，适合日常开发',
  },
  high: {
    optionLabel: '高 (high)',
    badgeLabel: '思考: 高',
    treeLabel: '高思',
    description: '深度思考，适合复杂架构与排错',
  },
  xhigh: {
    optionLabel: '超高 (xhigh)',
    badgeLabel: '思考: 超高',
    treeLabel: '超高',
    description: '超高深度思考，适合复杂推理与深度定位',
  },
  max: {
    optionLabel: '极高 (max)',
    badgeLabel: '思考: 极高',
    treeLabel: 'Max',
    description: '极高推理预算，适合高难度综合分析',
  },
  ultra: {
    optionLabel: '极限 (ultra)',
    badgeLabel: '思考: 极限',
    treeLabel: 'Ultra',
    description: '极限深度思考，投入最高可用推理预算',
  },
};

/** 合法思考强度枚举字符串集合。 */
const VALID_THINKING_EFFORTS = new Set<string>(THINKING_EFFORT_ORDER);

/** 合法具体思考强度枚举字符串集合（排除 default）。 */
const CONCRETE_THINKING_EFFORTS = new Set<string>(CONCRETE_THINKING_EFFORT_ORDER);

/**
 * 将未知输入规整为合法的 ThinkingEffort 枚举值（非法或空值回退 `'default'`）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx、web/plugins/workspaces/WorkspaceSessionTree.tsx。
 * @param input 待规整的原始值包装对象。
 * @returns 合法的 ThinkingEffort 枚举值。
 */
export function normalizeThinkingEffort(input: {
  /** 待规整的原始思考强度值。 */
  readonly value: unknown;
}): types.ThinkingEffort {
  if (typeof input.value === 'string') {
    const clean = input.value.trim().toLowerCase();
    if (VALID_THINKING_EFFORTS.has(clean)) return clean as types.ThinkingEffort;
  }
  return 'default';
}

/**
 * 判断思考强度是否为非 default 的真实具体档位（none/off/low/medium/high/xhigh/max/ultra）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx、web/shared/session-map/MapInspectorParts.tsx。
 * @param input 待检测的思考强度值包装对象。
 * @returns 属于具体有效档位时返回 true。
 */
export function isConcreteThinkingEffort(input: {
  /** 待检测思考强度值。 */
  readonly effort: unknown;
}): boolean {
  if (typeof input.effort !== 'string') return false;

  const clean = input.effort.trim().toLowerCase();
  return CONCRETE_THINKING_EFFORTS.has(clean);
}

/**
 * 规整并去重升序排列模型真实支持的思考强度档位列表（过滤非法值与 default）。
 * 调用方：本模块及 web/shared/ThinkingEffortSelect.tsx。
 * @param input 包含原始档位字符串数组的参数对象。
 * @returns 按从低到高排序且去重后的具体思考强度枚举数组。
 */
export function normalizeReasoningLevels(input: {
  /** 后端返回的模型支持档位列表。 */
  readonly levels?: readonly string[];
}): readonly types.ThinkingEffort[] {
  if (!Array.isArray(input.levels) || input.levels.length === 0) return [];

  const seen = new Set<types.ThinkingEffort>();
  const valid: types.ThinkingEffort[] = [];
  for (const rawItem of input.levels) {
    if (typeof rawItem !== 'string') {
      continue;
    }
    const clean = rawItem.trim().toLowerCase();
    if (!CONCRETE_THINKING_EFFORTS.has(clean)) {
      continue;
    }
    const typed = clean as types.ThinkingEffort;
    if (!seen.has(typed)) {
      seen.add(typed);
      valid.push(typed);
    }
  }
  valid.sort((a, b) => EFFORT_RANK_MAP[a] - EFFORT_RANK_MAP[b]);
  return valid;
}

/**
 * 解析当前模型默认思考档位（优先使用合法 defaultLevel，否则按最高档之下的第二档兜底计算）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx、本模块。
 * @param input 模型支持档位列表与后端推荐默认档位。
 * @returns 生效的默认具体档位（不支持调节时返回 undefined）。
 */
export function resolveDefaultThinkingEffort(input: {
  /** 模型真实支持的思考强度档位列表。 */
  readonly levels?: readonly string[];
  /** 后端计算好的默认推荐思考强度档位。 */
  readonly defaultLevel?: string;
}): types.ThinkingEffort | undefined {
  const validLevels = normalizeReasoningLevels({ levels: input.levels });
  if (validLevels.length === 0) return undefined;

  if (typeof input.defaultLevel === 'string') {
    const cleanDefault = input.defaultLevel.trim().toLowerCase();
    if (CONCRETE_THINKING_EFFORTS.has(cleanDefault)) {
      const typedDefault = cleanDefault as types.ThinkingEffort;
      if (validLevels.includes(typedDefault)) return typedDefault;
    }
  }
  if (validLevels.length >= 2) return validLevels[validLevels.length - 2];

  return validLevels[0];
}

/**
 * 按模型标识从全量模型目录中查询当前模型支持的真实思考档位与默认次高档。
 * 调用方：ChatPane.tsx、MapInspector.tsx、WorkspaceSessionComposer.tsx、WorkspaceForkBox.tsx、ChatStore.ts。
 * @param input 可用模型目录列表与目标模型标识。
 * @returns 规整后的模型思考能力规格对象。
 */
export function resolveModelReasoningSpec(input: {
  /** 服务端返回的可用模型目录清单。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 当前生效模型标识（provider/model）。 */
  readonly modelId?: string;
}): ModelReasoningSpec {
  let cleanModel = '';
  if (typeof input.modelId === 'string') {
    cleanModel = input.modelId.trim();
  }
  if (cleanModel.length === 0 || input.models.length === 0) {
    return { reasoningLevels: [], defaultReasoningLevel: undefined, matched: false };
  }

  let matchedItem = input.models.find((item) => item.id.trim() === cleanModel);
  if (matchedItem === undefined) {
    const lowerTarget = cleanModel.toLowerCase();
    matchedItem = input.models.find((item) => item.id.trim().toLowerCase() === lowerTarget);
  }
  if (matchedItem === undefined) {
    return { reasoningLevels: [], defaultReasoningLevel: undefined, matched: false };
  }

  const levels = normalizeReasoningLevels({ levels: matchedItem.reasoningLevels });
  const defaultLevel = resolveDefaultThinkingEffort({
    levels,
    defaultLevel: matchedItem.defaultReasoningLevel,
  });
  return {
    reasoningLevels: levels,
    defaultReasoningLevel: defaultLevel,
    matched: true,
  };
}

/**
 * 格式化思考强度完整可读标签（如 `'关闭 (none)'` / `'高 (high)'` / `'超高 (xhigh)'`）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx、WorkspaceSessionTree.tsx、TurnSubCards.tsx。
 * @param input 包含目标思考强度枚举值的参数对象。
 * @returns 中文完整展示标签文本。
 */
export function formatThinkingEffortLabel(input: {
  /** 目标思考强度枚举值。 */
  readonly effort: types.ThinkingEffort;
}): string {
  const meta = THINKING_EFFORT_META_MAP[input.effort];
  if (meta !== undefined) return meta.optionLabel;

  return THINKING_EFFORT_META_MAP.default.optionLabel;
}

/**
 * 格式化气泡头栏使用的思考强度徽章短文案（如 `'思考: 高'` / `'思考: 超高'`）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx。
 * @param input 包含目标思考强度枚举值的参数对象。
 * @returns 徽章短文案（`'default'` 返回空串）。
 */
export function formatThinkingEffortBadgeLabel(input: {
  /** 目标思考强度枚举值。 */
  readonly effort: types.ThinkingEffort;
}): string {
  const meta = THINKING_EFFORT_META_MAP[input.effort];
  if (meta !== undefined) return meta.badgeLabel;

  return '';
}

/**
 * 格式化工作区对话树行内使用的极简思考强度标签（如 `'高思'` / `'超高'` / `'Max'` / `'Ultra'`）。
 * 调用方：web/plugins/workspaces/WorkspaceSessionTree.tsx。
 * @param input 包含目标思考强度枚举值的参数对象。
 * @returns 极简树行标签文案（`'default'` 返回空串）。
 */
export function formatThinkingEffortTreeLabel(input: {
  /** 目标思考强度枚举值。 */
  readonly effort: types.ThinkingEffort;
}): string {
  const meta = THINKING_EFFORT_META_MAP[input.effort];
  if (meta !== undefined) return meta.treeLabel;

  return '';
}

/**
 * 组合机器人/工作区基础作用域与当前选中模型，生成按模型隔离的持久化键（`${scopeKey}:${modelId}`）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx、本模块。
 * @param input 基础作用域键与可选当前生效模型标识。
 * @returns 规范化后的持久化键（基础作用域为空时返回空串）。
 */
export function buildScopedThinkingEffortKey(input: {
  /** 基础作用域键（如 `bot:dev` 或 `workspace:proj`）。 */
  readonly scopeKey: string;
  /** 可选当前生效模型标识（provider/model）。 */
  readonly modelId?: string;
}): string {
  const cleanScope = input.scopeKey.trim();
  if (cleanScope.length === 0) return '';

  let cleanModel = '';
  if (typeof input.modelId === 'string') {
    cleanModel = input.modelId.trim();
  }
  if (cleanModel.length > 0) return `${cleanScope}:${cleanModel}`;

  return cleanScope;
}

/**
 * 从 localStorage 安全读取全部作用域思考强度映射字典（内部辅助）。
 * @returns 作用域键到思考强度枚举的安全字典。
 */
function readAllSavedEfforts(): Record<string, types.ThinkingEffort> {
  const rawObj = storageUtils.readStorageJsonObject({ key: THINKING_EFFORT_STORAGE_KEY });
  if (rawObj === undefined) return {};

  const out: Record<string, types.ThinkingEffort> = {};
  for (const [scopeKey, rawVal] of Object.entries(rawObj)) {
    if (storageUtils.isReservedProtoKey({ key: scopeKey })) {
      continue;
    }
    const cleanScope = scopeKey.trim();
    if (cleanScope.length === 0) {
      continue;
    }
    out[cleanScope] = normalizeThinkingEffort({ value: rawVal });
  }
  return out;
}

/**
 * 从 localStorage 读取指定持久化键保存的具体思考强度（未记录或为 default 时返回 undefined）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx、本模块。
 * @param input 包含持久化作用域键的参数对象。
 * @returns 已保存的具体思考强度枚举，未保存或为 default 时返回 undefined。
 */
export function readSavedConcreteThinkingEffort(input: {
  /** 持久化作用域标识（如 `bot:dev:openai/gpt-5.4`）。 */
  readonly scopeKey: string;
}): types.ThinkingEffort | undefined {
  const cleanScope = input.scopeKey.trim();
  if (cleanScope.length === 0) return undefined;

  const savedMap = readAllSavedEfforts();
  const matched = savedMap[cleanScope];
  if (matched !== undefined && matched !== 'default') return matched;

  return undefined;
}

/**
 * 从 localStorage 读取指定作用域持久化的思考强度（兼容旧读取接口，未记录回退 `'default'`）。
 * 调用方：web/shared/ThinkingEffortSelect.tsx。
 * @param input 包含持久化作用域键的参数对象。
 * @returns 持久化思考强度枚举（未记录时返回 `'default'`）。
 */
export function readSavedThinkingEffort(input: {
  /** 持久化作用域标识（如 `bot:dev` 或 `workspace:proj`）。 */
  readonly scopeKey: string;
}): types.ThinkingEffort {
  const concrete = readSavedConcreteThinkingEffort(input);
  if (concrete !== undefined) return concrete;

  return 'default';
}

/**
 * 解析当前作用域与模型最终生效的具体思考强度（优先合法本地记忆，否则自动回落次高档）。
 * 调用方：web/stores/ChatStore.ts、web/shared/ThinkingEffortSelect.tsx。
 * @param input 基础作用域、模型标识、真实支持档位列表与后端默认档位。
 * @returns 生效的具体思考强度（模型不支持时返回 undefined）。
 */
export function resolveEffectiveThinkingEffort(input: {
  /** 基础作用域键（如 `bot:dev`）。 */
  readonly scopeKey: string;
  /** 当前模型标识。 */
  readonly modelId?: string;
  /** 当前模型支持档位列表。 */
  readonly levels?: readonly string[];
  /** 后端计算好的默认档位。 */
  readonly defaultLevel?: string;
}): types.ThinkingEffort | undefined {
  const validLevels = normalizeReasoningLevels({ levels: input.levels });
  if (validLevels.length === 0) return undefined;

  const fullScope = buildScopedThinkingEffortKey({
    scopeKey: input.scopeKey,
    modelId: input.modelId,
  });
  const saved = readSavedConcreteThinkingEffort({ scopeKey: fullScope });
  if (saved !== undefined && validLevels.includes(saved)) return saved;

  return resolveDefaultThinkingEffort({
    levels: validLevels,
    defaultLevel: input.defaultLevel,
  });
}

/**
 * 将指定作用域选定的思考强度写入 localStorage 持久化保存。
 * 调用方：web/shared/ThinkingEffortSelect.tsx。
 * @param input 包含持久化作用域键与目标思考强度的参数对象。
 * @returns 无返回值。
 */
export function saveThinkingEffort(input: {
  /** 持久化作用域标识（如 `bot:dev:openai/gpt-5.4`）。 */
  readonly scopeKey: string;
  /** 待持久化的思考强度枚举值。 */
  readonly effort: types.ThinkingEffort;
}): void {
  const cleanScope = input.scopeKey.trim();
  if (cleanScope.length === 0 || storageUtils.isReservedProtoKey({ key: cleanScope })) return;

  const savedMap = readAllSavedEfforts();
  const normalized = normalizeThinkingEffort({ value: input.effort });
  if (normalized === 'default') return;

  const nextMap: Record<string, types.ThinkingEffort> = { ...savedMap, [cleanScope]: normalized };
  storageUtils.writeStorageJson({ key: THINKING_EFFORT_STORAGE_KEY, value: nextMap });
}
