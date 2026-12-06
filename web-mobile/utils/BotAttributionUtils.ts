/**
 * 积木 AI 独立手机端多 Bot 归属链组装与模型/机器人下拉选项构建纯函数模块：
 * 1. resolveBotAttribution：提取会话节点的来源机器人、当前机器人与协作链条；
 * 2. buildModelSelectOptions / buildBotSelectOptions：统一组装模型与机器人选项列表；
 * 3. 调用方：MobileBotAdminDrawer.tsx、MobileWorkspaceSessionView.tsx、
 *           MobileWorkspaceForkModal.tsx、MobileBotPickers.tsx。
 */
import type * as types from '../types/Types.ts';
import type * as wsTypes from '../types/WorkspaceTypes.ts';

/** 归一化后的多 Bot 归属链与展示摘要结构。 */
export interface BotAttributionInfo {
  /** 按流转先后去重排列的完整机器人 ID 协作链。 */
  readonly chain: readonly string[];
  /** 最初发起会话的来源机器人 ID。 */
  readonly origin: string;
  /** 当前正在负责执行的机器人 ID。 */
  readonly current: string;
  /** 是否发生过跨机器人转交协作（链长 >= 2）。 */
  readonly isMulti: boolean;
  /** 紧凑协作标签文本。 */
  readonly compactLabel: string;
}

/** 通用选择器选项条目结构。 */
export interface ModelSelectOption {
  /** 选项唯一标识值（空串代表跟随默认）。 */
  readonly value: string;
  /** 选项可读展示文本。 */
  readonly label: string;
}

/**
 * 归一化提取会话节点的来源机器人、当前机器人与完整多 Bot 协作链条。
 * 调用方：web-mobile/views/workspaces/MobileWorkspaceSessionView.tsx。
 * @param input 包含会话节点数据的参数对象。
 * @returns 归一化后的多 Bot 归属与展示摘要。
 */
export function resolveBotAttribution(input: {
  /** 会话地图节点快照。 */
  readonly node: wsTypes.SessionMapNode;
}): BotAttributionInfo {
  const node = input.node;
  const seen = new Set<string>();
  const chain: string[] = [];

  for (const cand of [node.originBotId, ...node.handledBotIds, node.currentBotId, node.botId]) {
    const clean = cand.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      chain.push(clean);
    }
  }

  const firstBot = chain[0];
  if (firstBot === undefined) {
    return {
      chain: [],
      origin: '',
      current: '',
      isMulti: false,
      compactLabel: '',
    };
  }

  if (chain.length === 1) {
    return {
      chain,
      origin: firstBot,
      current: firstBot,
      isMulti: false,
      compactLabel: firstBot,
    };
  }

  let origin = firstBot;
  if (node.originBotId.trim().length > 0) {
    origin = node.originBotId.trim();
  }

  const tailBot = chain[chain.length - 1];
  let current = origin;
  if (tailBot !== undefined) {
    current = tailBot;
  }
  if (node.currentBotId.trim().length > 0) {
    current = node.currentBotId.trim();
  }

  let compactLabel = `${origin} → ${current}`;
  if (chain.length > 2) {
    compactLabel = `${origin} → ${current} (${String(chain.length)})`;
  }

  return {
    chain,
    origin,
    current,
    isMulti: true,
    compactLabel,
  };
}

/**
 * 组装去重有序的模型选择器选项列表，确保当前选定模型与机器人默认模型始终可选可见。
 * 调用方：MobileBotAdminDrawer.tsx、MobileBotPickers.tsx、MobileWorkspaceSessionComposer.tsx。
 * @param input 服务端可用模型目录、可选首选模型、可选默认模型及可选空值占位标签。
 * @returns 去重后的模型选项数组。
 */
export function buildModelSelectOptions(input: {
  /** 服务端 /api/models 返回的可用脱敏模型目录。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 可选当前优先置顶的选定模型标识。 */
  readonly preferredModel?: string;
  /** 可选机器人默认配置模型标识。 */
  readonly defaultModel?: string;
  /** 可选空值默认项展示文案（不传则不插入空值项）。 */
  readonly defaultOptionLabel?: string;
}): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];
  const seen = new Set<string>();

  if (input.defaultOptionLabel !== undefined && input.defaultOptionLabel.trim().length > 0) {
    options.push({ value: '', label: input.defaultOptionLabel.trim() });
  }

  const addCandidate = (rawId: string | undefined): void => {
    if (rawId === undefined) return;

    const clean = rawId.trim();
    if (clean.length === 0 || seen.has(clean)) return;

    seen.add(clean);
    options.push({ value: clean, label: clean });
  };

  addCandidate(input.preferredModel);
  addCandidate(input.defaultModel);
  for (const item of input.models) {
    addCandidate(item.id);
  }
  return options;
}

/**
 * 组装机器人选择器选项列表（支持可选顶部默认空值项）。
 * 调用方：MobileWorkspaceForkModal.tsx、MobileWorkspaceSessionComposer.tsx。
 * @param input 全部可用机器人配置列表与可选空值占位标签。
 * @returns 供选择器使用的选项数组。
 */
export function buildBotSelectOptions(input: {
  /** 服务端返回的全部可用机器人配置列表。 */
  readonly bots: readonly types.BotProfile[];
  /** 可选空值默认项展示文案。 */
  readonly defaultOptionLabel?: string;
}): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];
  if (input.defaultOptionLabel !== undefined && input.defaultOptionLabel.trim().length > 0) {
    options.push({ value: '', label: input.defaultOptionLabel.trim() });
  }
  for (const bot of input.bots) {
    options.push({ value: bot.id, label: `${bot.name} (${bot.id})` });
  }
  return options;
}
