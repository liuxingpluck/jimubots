/**
 * JimuBots 前端会话模型与运行态纯函数模块（零 React / AntD 依赖，便于 bun 单测）：
 * 1. 严格按 `botId` 隔离会话列表（彻底移除 `botName` 兜底跨 Bot 串会话风险）；
 * 2. 提供按 Bot 分桶截断（每 Bot 30 条、总上限 300 条）、本地「从列表隐藏」与每 Bot 最近查看记忆；
 * 3. 提供按 Bot 活动摘要聚合（未读数 / 本地运行中 / 外部 AI 待回执）；
 * 4. 提供基于会话证据的统一运行态派生 `deriveSessionRunState()`（彻底消除外部 AI 阻塞等待错觉）。
 */
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** 浏览器 localStorage 中保存已从列表隐藏的会话 ID 集合键名。 */
export const HIDDEN_SESSIONS_STORAGE_KEY = 'jimubots.web.hiddenSessions.v1';

/** 浏览器 localStorage 中保存每个 Bot 最近查看会话 ID 的映射键名。 */
export const LAST_SESSION_BY_BOT_STORAGE_KEY = 'jimubots.web.lastSessionByBot.v1';

/** 本地隐藏会话 ID 集合最大保存条数上限。 */
export const MAX_HIDDEN_SESSIONS = 500;

/** 单个机器人保留的最近会话条数上限（避免活跃机器人挤出冷门机器人的会话）。 */
export const MAX_SESSIONS_PER_BOT = 30;

/** 全局本地会话列表总条数上限。 */
export const MAX_TOTAL_SESSIONS = 300;

/** 外部 AI 无回执软超时阈值（90 秒，仅温和变更提示语气，不自动重试或拦截输入）。 */
export const RELAY_SOFT_TIMEOUT_MS = 90_000;

/** 会话状态展示标签与色标查表（遵循 JM003 禁 switch）。 */
export const SESSION_STATE_META: Readonly<
  Record<types.SessionState, { readonly label: string; readonly tagColor: string; readonly dotClass: string }>
> = {
  idle: { label: '空闲', tagColor: 'default', dotClass: 'jb-status-dot--muted' },          /** 初始空白或待命态 */
  running: { label: '运行中', tagColor: 'processing', dotClass: 'jb-status-dot--warn' },    /** 正在推理或执行工具 */
  done: { label: '已完成', tagColor: 'success', dotClass: 'jb-status-dot--ok' },            /** 本轮对话正常完成 */
  stopped: { label: '已停止', tagColor: 'warning', dotClass: 'jb-status-dot--warn' },       /** 被人工或风控中止 */
  failed: { label: '失败', tagColor: 'error', dotClass: 'jb-status-dot--err' },            /** 发生异常错误结束 */
};

/** 单个 Bot 的活动聚合摘要（用于左栏 Bot 列表的克制状态徽标）。 */
export interface BotActivitySummary {
  readonly runningCount: number;          /** state==='running' 且无 relayPending 的会话数 */
  readonly relayPendingCount: number;     /** 正在等待外部 AI 回执的会话数 */
  readonly unackedCount: number;          /** 待阅回复数（先按 botId 匹配，再按 exclusiveHelper.workerId 映射） */
}

/** 会话运行态分类枚举。 */
export type SessionRunKind =
  | 'idle'                 /** 空闲 */
  | 'delivering'           /** HTTP POST 投递中（毫秒级），不可停止 */
  | 'local_streaming'      /** 本地 LLM 推理中，可停止，阻塞热更新 */
  | 'relay_dispatched'     /** 已派发外部 AI，不可本地停止，不阻塞 */
  | 'relay_overdue';       /** 派发超过软超时仍无回执 */

/** 运行态派生结果。 */
export interface SessionRunState {
  readonly kind: SessionRunKind;                 /** 运行态分类 */
  readonly canStop: boolean;                     /** 是否显示「停止生成」按钮 */
  readonly blocksHotReload: boolean;             /** 是否阻塞自动热更新 */
  readonly relayWorkerName?: string;             /** 外部 AI 展示名 */
  readonly relayForwardedAt?: number;            /** 外部 AI 派发时间戳 */
}

/**
 * 截取单行摘要标题用于会话列表与头部切换器展示。
 * @param rawText 原始首句或文本。
 * @returns 截断后的摘要标题。
 */
export function buildSessionTitle(rawText: string): string {
  const normalized = rawText.replace(/\s+/gu, ' ').trim();
  if (normalized.length === 0) return '新对话';
  if (normalized.length <= 32) return normalized;

  return `${normalized.slice(0, 32)}…`;
}

/** 判断渠道字段是否标识为飞书渠道。 */
export function isFeishuChannelValue(rawChannel: string | undefined): boolean {
  if (rawChannel === undefined) return false;

  return rawChannel.trim().toLowerCase() === 'feishu';
}

/** 判断消息发送方标识是否来源于飞书渠道。 */
export function isFeishuFromValue(rawFrom: string | undefined): boolean {
  if (rawFrom === undefined) return false;

  return rawFrom.trim().toLowerCase().startsWith('feishu');
}

/**
 * 判断会话是否属于飞书渠道（优先读取 session.channel 与 session.meta.channel，并兼容 ses_feishu_ 前缀兜底）。
 * @param sessionId 会话主键 ID。
 * @param sessionChannel 会话渠道字段。
 * @param sessionMeta 会话扩展元数据。
 * @returns 属于飞书渠道返回 true。
 */
export function isFeishuSessionMeta(
  sessionId: string | undefined,
  sessionChannel?: string,
  sessionMeta?: Record<string, unknown>,
): boolean {
  if (isFeishuChannelValue(sessionChannel)) return true;

  if (sessionMeta !== undefined && typeof sessionMeta.channel === 'string') {
    if (isFeishuChannelValue(sessionMeta.channel)) return true;
  }
  if (sessionId !== undefined) {
    const trimmedId = sessionId.trim();
    if (trimmedId.startsWith('ses_feishu_') || trimmedId.startsWith('feishu_')) return true;
  }
  return false;
}

/**
 * 判断单条用户消息气泡是否来源于飞书渠道。
 * @param turnItem 展示层用户回合数据。
 * @param sessionId 所属会话 ID。
 * @param sessionChannel 所属会话渠道标识。
 * @param sessionMeta 所属会话扩展元数据。
 * @returns 属于飞书来源用户消息返回 true。
 */
export function isFeishuUserTurn(
  turnItem: types.ChatTurnDisplayItem,
  sessionId: string | undefined,
  sessionChannel?: string,
  sessionMeta?: Record<string, unknown>,
): boolean {
  if (isFeishuChannelValue(turnItem.channel) || isFeishuFromValue(turnItem.from)) return true;

  const hasExplicitChannel = turnItem.channel !== undefined && turnItem.channel.trim().length > 0;
  const hasExplicitFrom = turnItem.from !== undefined && turnItem.from.trim().length > 0;
  if (hasExplicitChannel || hasExplicitFrom) return false;

  return isFeishuSessionMeta(sessionId, sessionChannel, sessionMeta);
}

/**
 * 构造会话外部 AI 挂起态的稳定比对键（用于会话摘要与详情增量变更检测）。
 * @param rawPending 可选 RelayPendingMeta。
 * @returns 可稳定比较的字符串键。
 */
export function buildRelayPendingCompareKey(rawPending: types.RelayPendingMeta | undefined): string {
  if (rawPending === undefined) return '';

  return `${rawPending.workerId}:${rawPending.displayName}:${String(rawPending.relayMessageId ?? '')}`;
}

/**
 * 浅比对两份最近会话摘要列表是否核心展示字段完全一致（避免 2.5 秒静默同步引发无效重渲染）。
 * @param leftList 旧会话列表。
 * @param rightList 新会话列表。
 * @returns 完全一致返回 true。
 */
export function areSessionSummaryListsEqual(
  leftList: readonly types.LocalSessionSummary[],
  rightList: readonly types.LocalSessionSummary[],
): boolean {
  if (leftList.length !== rightList.length) return false;

  for (let idx = 0; idx < leftList.length; idx += 1) {
    const leftItem = leftList[idx];
    const rightItem = rightList[idx];
    if (leftItem === undefined || rightItem === undefined) return false;

    if (
      leftItem.id !== rightItem.id
      || leftItem.title !== rightItem.title
      || leftItem.botId !== rightItem.botId
      || leftItem.botName !== rightItem.botName
      || leftItem.state !== rightItem.state
      || leftItem.steps !== rightItem.steps
      || leftItem.kind !== rightItem.kind
      || leftItem.channel !== rightItem.channel
      || leftItem.updatedAt !== rightItem.updatedAt
      || buildRelayPendingCompareKey(leftItem.relayPending) !== buildRelayPendingCompareKey(rightItem.relayPending)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 读取本地已隐藏的会话 ID 集合（损坏或非数组时安全降级为空集合）。
 * @returns 隐藏会话 ID 集合。
 */
export function loadHiddenSessionIds(): Set<string> {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) {
      return new Set<string>();
    }
    const rawJson = window.localStorage.getItem(HIDDEN_SESSIONS_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return new Set<string>();

    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return new Set<string>();

    const cleanIds: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim().length > 0) {
        cleanIds.push(item.trim());
      }
    }
    return new Set<string>(cleanIds.slice(-MAX_HIDDEN_SESSIONS));
  } catch {
    return new Set<string>();
  }
}

/**
 * 持久化写入已隐藏的会话 ID 集合（自动按上限截断最新 500 条）。
 * @param hiddenIds 待保存的隐藏会话 ID 集合。
 */
export function saveHiddenSessionIds(hiddenIds: ReadonlySet<string>): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;

    const bounded = [...hiddenIds].slice(-MAX_HIDDEN_SESSIONS);
    window.localStorage.setItem(HIDDEN_SESSIONS_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    return;
  }
}

/**
 * 向隐藏会话集合追加一个会话 ID 并执行上限裁剪（纯函数，不直接修改入参）。
 * @param prevSet 原隐藏集合。
 * @param sessionId 待隐藏会话 ID。
 * @returns 更新后的新隐藏集合。
 */
export function addHiddenSessionId(prevSet: ReadonlySet<string>, sessionId: string): Set<string> {
  const cleanId = sessionId.trim();
  if (cleanId.length === 0) return new Set<string>(prevSet);

  const ordered = [...prevSet].filter((entry) => entry !== cleanId);
  ordered.push(cleanId);
  return new Set<string>(ordered.slice(-MAX_HIDDEN_SESSIONS));
}

/**
 * 从隐藏会话集合移除一个会话 ID（例如用户通过 ID 显式定位重新打开该会话）。
 * @param prevSet 原隐藏集合。
 * @param sessionId 待恢复可见的会话 ID。
 * @returns 更新后的新隐藏集合。
 */
export function removeHiddenSessionId(prevSet: ReadonlySet<string>, sessionId: string): Set<string> {
  const cleanId = sessionId.trim();
  if (!prevSet.has(cleanId)) return new Set<string>(prevSet);

  const nextSet = new Set<string>(prevSet);
  nextSet.delete(cleanId);
  return nextSet;
}

/**
 * 读取每个 Bot 上次查看会话 ID 映射（损坏时安全降级为空对象）。
 * @returns `Record<botId, sessionId>` 映射。
 */
export function loadLastSessionByBot(): Record<string, string> {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return {};

    const rawJson = window.localStorage.getItem(LAST_SESSION_BY_BOT_STORAGE_KEY);
    if (rawJson === null || rawJson.trim().length === 0) return {};

    const parsed: unknown = JSON.parse(rawJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

    const cleanMap: Record<string, string> = {};
    for (const [botId, sessionId] of Object.entries(parsed as Record<string, unknown>)) {
      if (botId.trim().length > 0 && typeof sessionId === 'string' && sessionId.trim().length > 0) {
        cleanMap[botId.trim()] = sessionId.trim();
      }
    }
    return cleanMap;
  } catch {
    return {};
  }
}

/**
 * 持久化保存每个 Bot 上次查看会话 ID 映射。
 * @param map `Record<botId, sessionId>` 映射。
 */
export function saveLastSessionByBot(map: Readonly<Record<string, string>>): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;

    window.localStorage.setItem(LAST_SESSION_BY_BOT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    return;
  }
}

/**
 * 更新指定 Bot 的上次查看会话 ID（纯函数）。
 * @param input 包含原映射、`botId` 与 `sessionId` 的单对象入参。
 * @returns 更新后的新映射。
 */
export function setLastSessionForBot(input: {
  readonly prev: Readonly<Record<string, string>>;
  readonly botId: string;
  readonly sessionId: string;
}): Record<string, string> {
  const cleanBotId = input.botId.trim();
  const cleanSessionId = input.sessionId.trim();
  if (cleanBotId.length === 0 || cleanSessionId.length === 0) return { ...input.prev };
  if (input.prev[cleanBotId] === cleanSessionId) return { ...input.prev };

  return {
    ...input.prev,
    [cleanBotId]: cleanSessionId,
  };
}

/**
 * 按每 Bot 最多 30 条、全局最多 300 条对会话摘要进行降序截断，防止活跃 Bot 挤出冷门 Bot 的会话。
 * @param sessions 原始会话摘要数组。
 * @returns 按 `updatedAt` 降序排列且分桶截断后的会话摘要数组。
 */
export function capSessionsPerBot(
  sessions: readonly types.LocalSessionSummary[],
): types.LocalSessionSummary[] {
  const sorted = [...sessions].sort((leftItem, rightItem) => rightItem.updatedAt - leftItem.updatedAt);
  const countByBot = new Map<string, number>();
  const kept: types.LocalSessionSummary[] = [];

  for (const entry of sorted) {
    if (kept.length >= MAX_TOTAL_SESSIONS) {
      break;
    }
    const bucketKey = entry.botId.trim();
    const currentCount = countByBot.get(bucketKey) ?? 0;
    if (currentCount >= MAX_SESSIONS_PER_BOT) {
      continue;
    }
    countByBot.set(bucketKey, currentCount + 1);
    kept.push(entry);
  }
  return kept;
}

/**
 * 判断会话摘要是否严格归属于指定机器人（仅认 `botId`，严禁 `botName` 兜底匹配以消除跨 Bot 串会话风险）。
 * @param sessionSummary 会话摘要条目。
 * @param targetBot 目标机器人配置。
 * @returns 严格属于目标机器人返回 true。
 */
export function matchesBotSession(
  sessionSummary: types.LocalSessionSummary,
  targetBot: types.BotProfile,
): boolean {
  const cleanEntryBotId = sessionSummary.botId.trim();
  const cleanTargetBotId = targetBot.id.trim();
  if (cleanEntryBotId.length === 0 || cleanTargetBotId.length === 0) return false;

  return cleanEntryBotId === cleanTargetBotId;
}

/**
 * 按 `botId` 严格分桶提取当前机器人的前台与后台会话列表（过滤 guest、peer_ 与本地隐藏会话）。
 * @param input 会话全量列表、目标 `botId` 与隐藏会话 ID 集合。
 * @returns 归属该机器人的 `front` 与 `background` 会话数组（各自按 `updatedAt` 降序）。
 */
export function selectSessionsForBot(input: {
  readonly sessions: readonly types.LocalSessionSummary[];
  readonly botId: string;
  readonly hiddenIds?: ReadonlySet<string>;
}): {
  readonly front: types.LocalSessionSummary[];
  readonly background: types.LocalSessionSummary[];
} {
  const cleanBotId = input.botId.trim();
  if (cleanBotId.length === 0) return { front: [], background: [] };

  const front: types.LocalSessionSummary[] = [];
  const background: types.LocalSessionSummary[] = [];

  for (const entry of input.sessions) {
    if (entry.botId.trim() !== cleanBotId) {
      continue;
    }
    const cleanId = entry.id.trim().toLowerCase();
    if (cleanId.length === 0 || cleanId.startsWith('peer_') || entry.kind === 'guest') {
      continue;
    }
    if (input.hiddenIds !== undefined && input.hiddenIds.has(entry.id)) {
      continue;
    }
    if (entry.kind === 'background') {
      background.push(entry);
      continue;
    }
    front.push(entry);
  }

  front.sort((leftItem, rightItem) => rightItem.updatedAt - leftItem.updatedAt);
  background.sort((leftItem, rightItem) => rightItem.updatedAt - leftItem.updatedAt);
  return { front, background };
}

/**
 * 从会话列表中挑选严格归属于指定机器人的最新前台活跃会话（排除 guest / background / peer_ 与隐藏会话）。
 * @param sessionList 最近会话摘要列表。
 * @param targetBot 目标机器人配置。
 * @param hiddenIds 可选隐藏会话 ID 集合。
 * @returns 最新活跃前台会话摘要（无匹配返回 undefined）。
 */
export function findLatestSessionForBot(
  sessionList: readonly types.LocalSessionSummary[],
  targetBot: types.BotProfile | undefined,
  hiddenIds?: ReadonlySet<string>,
): types.LocalSessionSummary | undefined {
  if (targetBot === undefined) return undefined;

  let latestMatch: types.LocalSessionSummary | undefined;
  for (const entry of sessionList) {
    if (!api.isPrimarySelectableSession(entry)) {
      continue;
    }
    if (!matchesBotSession(entry, targetBot)) {
      continue;
    }
    if (hiddenIds !== undefined && hiddenIds.has(entry.id)) {
      continue;
    }
    if (latestMatch === undefined || entry.updatedAt > latestMatch.updatedAt) {
      latestMatch = entry;
    }
  }
  return latestMatch;
}

/**
 * 切入指定机器人时按优先级挑选目标会话：
 * 1. 该 Bot 存在未发空白草稿（`chat:new:<botId>` 非空）→ 返回 undefined 进入空白页恢复草稿；
 * 2. `lastSessionByBot[botId]` 仍在该 Bot 可见 front 列表中 → 返回该会话；
 * 3. 否则回退该 Bot 最新 front 会话；
 * 4. 均不存在 → 返回 undefined 进入空白页。
 * @param input 机器人、会话列表、隐藏集合、历史查看记忆与空白草稿标志。
 * @returns 推荐打开的会话摘要或 undefined。
 */
export function pickSessionForBotEntry(input: {
  readonly bot: types.BotProfile;
  readonly sessions: readonly types.LocalSessionSummary[];
  readonly hiddenIds: ReadonlySet<string>;
  readonly lastSessionByBot: Readonly<Record<string, string>>;
  readonly hasNewSessionDraft: boolean;
}): types.LocalSessionSummary | undefined {
  if (input.hasNewSessionDraft) return undefined;

  const { front } = selectSessionsForBot({
    sessions: input.sessions,
    botId: input.bot.id,
    hiddenIds: input.hiddenIds,
  });
  const rememberedId = input.lastSessionByBot[input.bot.id];
  if (rememberedId !== undefined && rememberedId.length > 0) {
    const rememberedMatch = front.find((entry) => entry.id === rememberedId);
    if (rememberedMatch !== undefined) return rememberedMatch;
  }

  return front[0];
}

/**
 * 智能合并本地 localStorage 会话摘要与服务端 GET ./api/sessions 返回列表：
 * 按 ID 去重、跳过 guest / peer_ 与用户已隐藏会话、按每 Bot 30 条 / 总数 300 条截断。
 * @param localList 当前本地会话列表。
 * @param serverList 服务端拉取的会话摘要列表。
 * @param hiddenIds 可选已隐藏会话 ID 集合。
 * @returns 合并并按 `updatedAt` 降序截断后的会话摘要列表。
 */
export function mergeLocalAndServerSessions(
  localList: readonly types.LocalSessionSummary[],
  serverList: readonly types.ServerSessionSummary[],
  hiddenIds?: ReadonlySet<string>,
): types.LocalSessionSummary[] {
  const byId = new Map<string, types.LocalSessionSummary>();
  for (const localEntry of localList) {
    const cleanLocalId = localEntry.id.trim().toLowerCase();
    if (localEntry.kind === 'guest' || cleanLocalId.startsWith('peer_')) {
      continue;
    }
    if (hiddenIds !== undefined && hiddenIds.has(localEntry.id)) {
      continue;
    }
    byId.set(localEntry.id, localEntry);
  }

  for (const srvEntry of serverList) {
    const cleanServerId = srvEntry.id.trim().toLowerCase();
    if (srvEntry.kind === 'guest' || cleanServerId.startsWith('peer_')) {
      continue;
    }
    if (hiddenIds !== undefined && hiddenIds.has(srvEntry.id)) {
      continue;
    }

    const existing = byId.get(srvEntry.id);
    let resolvedTitle = buildSessionTitle(srvEntry.reply || srvEntry.id);
    if (existing !== undefined && existing.title.length > 0 && existing.title !== existing.id) {
      resolvedTitle = existing.title;
    }
    let resolvedModel = existing?.model ?? '';
    if (srvEntry.model !== undefined && srvEntry.model.length > 0) {
      resolvedModel = srvEntry.model;
    }
    let resolvedOrigin = existing?.originSessionId;
    if (srvEntry.originSessionId !== undefined && srvEntry.originSessionId.length > 0) {
      resolvedOrigin = srvEntry.originSessionId;
    }
    let resolvedKind = existing?.kind;
    if (srvEntry.kind === 'front' || srvEntry.kind === 'background' || srvEntry.kind === 'guest') {
      resolvedKind = srvEntry.kind;
    }
    let resolvedChannel = existing?.channel;
    if (srvEntry.channel !== undefined && srvEntry.channel.trim().length > 0) {
      resolvedChannel = srvEntry.channel.trim();
    }

    byId.set(srvEntry.id, {
      id: srvEntry.id,
      title: resolvedTitle,
      botId: srvEntry.botId || existing?.botId || '',
      botName: srvEntry.botName || existing?.botName || '助手',
      model: resolvedModel,
      workspace: srvEntry.workspace || existing?.workspace || 'default',
      state: srvEntry.state,
      steps: Math.max(srvEntry.steps, 0),
      kind: resolvedKind,
      channel: resolvedChannel,
      originSessionId: resolvedOrigin,
      taskId: srvEntry.taskId ?? existing?.taskId,
      relayPending: srvEntry.relayPending,
      updatedAt: Math.max(srvEntry.updatedAt, existing?.updatedAt ?? 0),
    });
  }

  return capSessionsPerBot([...byId.values()]);
}

/**
 * 由全局会话摘要与待阅回复列表聚合每个 Bot 的紧凑活动指标。
 * 归属规则：会话严格按 `botId`；待阅回复先按 `item.botId` 匹配，再按 `exclusiveHelper.workerId` 映射。
 * @param input 会话摘要、待阅回复列表、Bot 列表与可选隐藏集合。
 * @returns `Map<botId, BotActivitySummary>`。
 */
export function buildBotActivityMap(input: {
  readonly sessions: readonly types.LocalSessionSummary[];
  readonly unackedItems: readonly types.UnackedReplyItem[];
  readonly bots: readonly types.BotProfile[];
  readonly hiddenIds?: ReadonlySet<string>;
}): ReadonlyMap<string, BotActivitySummary> {
  const mutableMap = new Map<string, { runningCount: number; relayPendingCount: number; unackedCount: number }>();
  const botIdSet = new Set<string>();
  const workerIdToBotId = new Map<string, string>();

  for (const bot of input.bots) {
    botIdSet.add(bot.id);
    mutableMap.set(bot.id, { runningCount: 0, relayPendingCount: 0, unackedCount: 0 });
    const helperWorkerId = bot.exclusiveHelper?.workerId.trim();
    if (helperWorkerId !== undefined && helperWorkerId.length > 0 && !workerIdToBotId.has(helperWorkerId)) {
      workerIdToBotId.set(helperWorkerId, bot.id);
    }
  }

  for (const entry of input.sessions) {
    const cleanId = entry.id.trim().toLowerCase();
    if (cleanId.length === 0 || cleanId.startsWith('peer_') || entry.kind === 'guest') {
      continue;
    }
    if (input.hiddenIds !== undefined && input.hiddenIds.has(entry.id)) {
      continue;
    }
    const targetBotId = entry.botId.trim();
    const bucket = mutableMap.get(targetBotId);
    if (bucket === undefined) {
      continue;
    }
    if (entry.relayPending !== undefined) {
      bucket.relayPendingCount += 1;
      continue;
    }
    if (entry.state === 'running') {
      bucket.runningCount += 1;
    }
  }

  for (const ackItem of input.unackedItems) {
    let targetBotId: string | undefined;
    const rawItemBotId = ackItem.botId.trim();
    if (botIdSet.has(rawItemBotId)) {
      targetBotId = rawItemBotId;
    }
    if (targetBotId === undefined && rawItemBotId.length > 0) {
      targetBotId = workerIdToBotId.get(rawItemBotId);
    }
    if (targetBotId === undefined && ackItem.workerId !== undefined) {
      targetBotId = workerIdToBotId.get(ackItem.workerId.trim());
    }
    if (targetBotId === undefined) {
      continue;
    }
    const bucket = mutableMap.get(targetBotId);
    if (bucket !== undefined) {
      bucket.unackedCount += 1;
    }
  }

  return mutableMap;
}

/**
 * 基于当前会话实际证据（而非 Bot 配置）派生统一运行态，彻底消除外部 AI 阻塞等待错觉与 `@@` 误判窗口。
 * @param input 会话状态、外部挂起元信息、当前会话乐观气泡、投递中计数与当前时间戳。
 * @returns 强类型 `SessionRunState`。
 */
export function deriveSessionRunState(input: {
  readonly sessionState: types.SessionState;
  readonly relayPending: types.RelayPendingMeta | undefined;
  readonly activePending: readonly {
    readonly status: 'queued' | 'accepted' | 'failed';
    readonly isRelayBoundTurn: boolean;
  }[];
  readonly submittingPostCount: number;
  readonly nowMs: number;
}): SessionRunState {
  if (input.relayPending !== undefined) {
    const forwardedAt = input.relayPending.forwardedAt;
    const isOverdue = forwardedAt > 0 && input.nowMs - forwardedAt > RELAY_SOFT_TIMEOUT_MS;
    let runKind: SessionRunKind = 'relay_dispatched';
    if (isOverdue) {
      runKind = 'relay_overdue';
    }
    let workerLabel = input.relayPending.displayName.trim();
    if (workerLabel.length === 0) {
      workerLabel = input.relayPending.workerId;
    }
    return {
      kind: runKind,
      canStop: false,
      blocksHotReload: false,
      relayWorkerName: workerLabel,
      relayForwardedAt: forwardedAt,
    };
  }

  const activeNonFailed = input.activePending.filter((item) => item.status !== 'failed');
  if (activeNonFailed.length > 0 && activeNonFailed.every((item) => item.isRelayBoundTurn)) {
    if (input.submittingPostCount > 0) {
      return {
        kind: 'delivering',
        canStop: false,
        blocksHotReload: false,
      };
    }
    return {
      kind: 'relay_dispatched',
      canStop: false,
      blocksHotReload: false,
    };
  }

  if (input.submittingPostCount > 0) {
    return {
      kind: 'delivering',
      canStop: false,
      blocksHotReload: true,
    };
  }

  if (input.sessionState === 'running') {
    return {
      kind: 'local_streaming',
      canStop: true,
      blocksHotReload: true,
    };
  }

  return {
    kind: 'idle',
    canStop: false,
    blocksHotReload: false,
  };
}
