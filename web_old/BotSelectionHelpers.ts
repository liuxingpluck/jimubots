/**
 * 前端机器人默认选中与 Spoke 远程导入后自动切换辅助模块：
 * 1. 识别未配置本地模型供应商的默认占位机器人（如 `mock/echo` 或空白模型）；
 * 2. 在 Spoke 首次启动若当前仍停留在未配置默认机器人且存在已接入远程友机机器人时，自动切换至远程机器人；
 * 3. 在导入 Hub 邀请链接或 YAML 后，按高确定性优先级定位刚导入的远程机器人供界面立即切换并持久化。
 */
import type * as types from './Types.ts';

/** 视为未配置有效本地模型的占位模型标识集合（小写归一化）。 */
const UNCONFIGURED_MODEL_PLACEHOLDERS = new Set<string>([
  '',
  'mock/echo',
  'unconfigured',
  'none',
  'default',
]);

/** 解析初始或刷新后应选中的机器人 ID 入参（单对象 `#783`）。 */
export interface ResolvePreferredBotIdInput {
  readonly currentBotId: string;                     /** 当前界面或本地缓存选中的机器人 ID */
  readonly bots: readonly types.BotProfile[];        /** 服务端最新下发的机器人列表 */
  readonly allowAutoSwitchToRemote?: boolean;        /** 是否允许从无配置本地默认机器人自动切至远程友机（默认 true） */
}

/** 导入 Spoke 配置后挑选目标远程机器人的入参（单对象 `#783`）。 */
export interface PickImportedRemoteBotInput {
  readonly bots: readonly types.BotProfile[];                        /** 刷新后的最新机器人列表 */
  readonly beforeIds: ReadonlySet<string>;                           /** 导入前已存在的机器人 ID 集合 */
  readonly importedResult?: types.ImportSpokeConfigResponse;         /** 可选后端导入接口返回载荷 */
}

/**
 * 判断机器人是否为未配置真实本地模型供应商的默认占位机器人（远程友机与外部独占 AI 始终视为已配置）。
 * @param bot 机器人摘要对象。
 * @returns 未配置有效本地模型返回 true。
 */
export function isUnconfiguredLocalDefaultBot(bot: types.BotProfile): boolean {
  if (bot.isRemotePeer === true) return false;
  if (bot.exclusiveHelper !== undefined) return false;

  const normalizedModel = bot.model.trim().toLowerCase();
  if (UNCONFIGURED_MODEL_PLACEHOLDERS.has(normalizedModel)) return true;

  return !normalizedModel.includes('/');
}

/**
 * 从机器人列表中挑选最活跃的远程友机机器人（优先已认证在线 > 已连接 > 任意已配置远程友机）。
 * @param bots 机器人列表。
 * @returns 命中的远程友机机器人或 undefined。
 */
export function findActiveRemotePeerBot(bots: readonly types.BotProfile[]): types.BotProfile | undefined {
  const remoteBots = bots.filter((entry) => entry.isRemotePeer === true);
  if (remoteBots.length === 0) return undefined;

  const authenticated = remoteBots.find(
    (entry) => entry.remoteStatus?.connected === true && entry.remoteStatus.authenticated === true,
  );
  if (authenticated !== undefined) return authenticated;

  const connected = remoteBots.find((entry) => entry.remoteStatus?.connected === true);
  if (connected !== undefined) return connected;

  return remoteBots[0];
}

/**
 * 计算列表加载或首次启动时的首选机器人 ID：
 * 若当前选中的是未配置本地默认机器人（或无有效选中且首项为未配置默认机器人），且列表存在远程友机机器人，则自动切至该远程机器人。
 * @param input 当前选中 ID、机器人列表及自动切换开关。
 * @returns 应生效的机器人 ID（列表为空返回空串）。
 */
export function resolvePreferredBotId(input: ResolvePreferredBotIdInput): string {
  if (input.bots.length === 0) return '';

  const allowAutoSwitch = input.allowAutoSwitchToRemote !== false;
  const remoteBot = findActiveRemotePeerBot(input.bots);
  const cleanCurrentId = input.currentBotId.trim();
  let currentBot: types.BotProfile | undefined;
  if (cleanCurrentId.length > 0) {
    currentBot = input.bots.find((entry) => entry.id === cleanCurrentId);
  }

  if (currentBot !== undefined) {
    if (allowAutoSwitch && remoteBot !== undefined && isUnconfiguredLocalDefaultBot(currentBot)) {
      return remoteBot.id;
    }
    return currentBot.id;
  }

  const firstBot = input.bots[0];
  if (firstBot === undefined) return '';

  if (allowAutoSwitch && remoteBot !== undefined && isUnconfiguredLocalDefaultBot(firstBot)) {
    return remoteBot.id;
  }
  return firstBot.id;
}

/**
 * 在 Spoke 邀请链接或 YAML 导入成功后，按确定性优先级定位刚导入的远程机器人：
 * 1. `importedResult.botId`；2. `importedResult.status.remoteBotId`；
 * 3. `remote_<targetBotId>` / `remote_<nodeId>`；4. 唯一新增机器人；5. 最活跃远程友机机器人。
 * @param input 刷新后列表、导入前 ID 集合与导入接口回执。
 * @returns 目标远程机器人摘要或 undefined。
 */
export function pickImportedRemoteBot(input: PickImportedRemoteBotInput): types.BotProfile | undefined {
  const res = input.importedResult;
  const candidateIds: string[] = [];
  const pushCandidate = (rawId: string | undefined): void => {
    const clean = rawId?.trim() ?? '';
    if (clean.length > 0 && !candidateIds.includes(clean)) {
      candidateIds.push(clean);
    }
  };

  pushCandidate(res?.botId);
  pushCandidate(res?.status?.remoteBotId);
  const targetBotId = res?.targetBotId?.trim() ?? '';
  if (targetBotId.length > 0) {
    pushCandidate(`remote_${targetBotId}`);
  }
  const nodeId = res?.nodeId?.trim() ?? '';
  if (nodeId.length > 0) {
    pushCandidate(`remote_${nodeId}`);
  }

  for (const candidateId of candidateIds) {
    const matched = input.bots.find((entry) => entry.id === candidateId);
    if (matched !== undefined) return matched;
  }

  const addedBots = input.bots.filter((entry) => !input.beforeIds.has(entry.id));
  if (addedBots.length === 1 && addedBots[0] !== undefined) return addedBots[0];

  return findActiveRemotePeerBot(input.bots);
}
