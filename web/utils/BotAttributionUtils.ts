/**
 * 积木 AI 多 Bot 归属链组装与模型/机器人下拉选项构建纯函数模块：
 * 1. resolveBotAttribution：合并 MapNodeCard 与 MapInspectorParts 两处重复的多 Bot 协作链提取逻辑；
 * 2. buildModelSelectOptions / buildBotSelectOptions：统一组装模型与机器人下拉选择器选项；
 * 3. 调用方：MapNodeCard.tsx、MapInspectorParts.tsx、ChatContextBar.tsx、
 *           WorkspaceSidebar.tsx、WorkspaceForkBox.tsx、WorkspaceSessionComposer.tsx。
 */
import type * as mapTypes from '../types/MapTypes.ts';
import type * as types from '../types/Types.ts';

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
  /** 适合地图卡片底栏展示的紧凑标签文本。 */
  readonly compactLabel: string;
  /** 悬停提示展示的完整流转说明文本。 */
  readonly tooltip: string;
}

/** Ant Design Select 下拉选项条目结构。 */
export interface ModelSelectOption {
  /** 选项唯一模型标识值（空串代表跟随默认模型）。 */
  readonly value: string;
  /** 选项可读展示文本。 */
  readonly label: string;
}

/**
 * 归一化提取会话节点的来源机器人、当前机器人与完整多 Bot 协作链条。
 * 调用方：MapNodeCard.tsx、MapInspectorParts.tsx。
 * @param input 包含会话地图节点数据的参数对象。
 * @returns 归一化后的多 Bot 归属与展示摘要。
 */
export function resolveBotAttribution(input: {
  /** 会话地图节点快照。 */
  readonly node: mapTypes.SessionMapNode;
}): BotAttributionInfo {

  //==========================================================
  //  1. 按「来源 -> 历史处理 -> 当前 -> 主归属」顺序清洗去重组装链条
  //==========================================================
  const node = input.node;
  /** 已收录机器人 ID 去重集合。 */
  const seen = new Set<string>();
  /** 归一化后的协作链数组。 */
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
      tooltip: '',
    };
  }

  //==========================================================
  //  2. 单 Bot 返回简洁摘要，多 Bot 解析起止节点与协作轨迹
  //==========================================================
  if (chain.length === 1) {
    return {
      chain,
      origin: firstBot,
      current: firstBot,
      isMulti: false,
      compactLabel: firstBot,
      tooltip: `处理机器人：${firstBot}`,
    };
  }

  /** 最初发起会话的来源机器人 ID。 */
  let origin = firstBot;
  if (node.originBotId.trim().length > 0) {
    origin = node.originBotId.trim();
  }

  /** 当前正在处理会话的机器人 ID。 */
  const tailBot = chain[chain.length - 1];
  let current = origin;
  if (tailBot !== undefined) {
    current = tailBot;
  }
  if (node.currentBotId.trim().length > 0) {
    current = node.currentBotId.trim();
  }

  /** 卡片底栏紧凑协作文案。 */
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
    tooltip: `来源：${origin} ｜ 当前：${current} ｜ 轨迹：${chain.join(' → ')}`,
  };
}

/**
 * 组装去重有序的模型下拉选择器选项列表，确保当前选定模型与机器人默认模型始终可选可见。
 * 调用方：ChatContextBar.tsx、WorkspacesView.tsx、WorkspaceSessionChatPane.tsx。
 * @param input 服务端可用模型目录、可选首选模型、可选默认模型及可选空值占位标签。
 * @returns 去重后的模型下拉选项数组。
 */
export function buildModelSelectOptions(input: {
  /** 服务端 /api/models 返回的可用脱敏模型目录。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 可选当前优先置顶的选定模型标识。 */
  readonly preferredModel?: string;
  /** 可选机器人默认配置模型标识。 */
  readonly defaultModel?: string;
  /** 可选空值默认项展示文案（如「使用机器人默认模型」；不传则不插入空值项）。 */
  readonly defaultOptionLabel?: string;
}): ModelSelectOption[] {
  /** 结果选项列表。 */
  const options: ModelSelectOption[] = [];
  /** 已加入的模型标识去重集合。 */
  const seen = new Set<string>();

  if (input.defaultOptionLabel !== undefined && input.defaultOptionLabel.trim().length > 0) {
    options.push({ value: '', label: input.defaultOptionLabel.trim() });
  }

  /** 按顺序去重追加候选模型项。 */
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
 * 组装机器人下拉选择器选项列表（支持可选顶部默认空值项）。
 * 调用方：WorkspaceSidebar.tsx、WorkspaceForkBox.tsx、WorkspaceSessionComposer.tsx。
 * @param input 全部可用机器人配置列表与可选空值占位标签。
 * @returns 供 Ant Design Select 使用的选项数组。
 */
export function buildBotSelectOptions(input: {
  /** 服务端返回的全部可用机器人配置列表。 */
  readonly bots: readonly types.BotProfile[];
  /** 可选空值默认项展示文案（如「跟随系统默认 Bot」）。 */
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
