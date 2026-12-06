/**
 * 积木 AI 独立手机端机器人、模型/工具目录与服务健康状态切片（Zustand 5）：
 * 1. 管理在线机器人清单、当前激活机器人、按机器人保存的模型覆盖偏好及服务端健康摘要；
 * 2. 支持本地保存单机器人配置后即时刷新 bots 快照；
 * 3. 调用方：web-mobile/App.tsx、ChatStore.ts、JumpHelper.ts、MobileTopBar.tsx、
 *           MobileBottomNav.tsx、MobileBotsView.tsx、MobileBotPickers.tsx、
 *           MobileBotAdminDrawer.tsx、MobileWorkspaceSessionComposer.tsx。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as storageUtils from '../utils/StorageUtils.ts';

/** localStorage 记录上次选中机器人 ID 的键名。 */
const MOBILE_SELECTED_BOT_KEY = 'jimubots.mobile.selectedBot';

/** localStorage 记录按机器人选定模型覆盖映射的键名。 */
const MOBILE_SELECTED_MODEL_KEY = 'jimubots.mobile.selectedModelByBot';

/** 手机端机器人、目录与健康态切片契约定义。 */
export interface BotStoreState {
  /** 最近一次拉取到的服务端健康摘要信息。 */
  readonly health: types.HealthInfo | undefined;
  /** 后端服务当前是否在线可用。 */
  readonly online: boolean;
  /** config.yaml 中配置的全部可用机器人清单。 */
  readonly bots: readonly types.BotProfile[];
  /** 全部供应商脱敏可用模型清单。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 后端已注册的工具目录清单。 */
  readonly tools: readonly types.ToolCatalogEntry[];
  /** 当前选中的激活机器人 ID。 */
  readonly selectedBotId: string;
  /** 按机器人 ID 缓存的手动覆盖模型标识映射表。 */
  readonly selectedModelByBot: Readonly<Record<string, string>>;
  /** 是否正在请求拉取机器人列表。 */
  readonly loadingBots: boolean;
  /** 拉取后端 /api/health 服务健康态与在线插件列表。 */
  readonly loadHealth: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 拉取后端机器人清单并自动锁定有效选中机器人 ID。 */
  readonly loadBots: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<string>;
  /** 拉取后端可用模型目录清单。 */
  readonly loadModels: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 拉取后端已注册工具目录清单。 */
  readonly loadTools: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 切换当前选中的对话机器人，返回是否实际发生切换。 */
  readonly selectBot: (input: {
    /** 目标机器人唯一 ID。 */
    readonly botId: string;
  }) => boolean;
  /** 按机器人切换并持久化选定的覆盖模型标识。 */
  readonly selectBotModel: (input: {
    /** 目标机器人唯一 ID。 */
    readonly botId: string;
    /** 目标完整模型标识（provider/model）。 */
    readonly model: string;
  }) => void;
  /** 原地更新本地已缓存的单条机器人配置快照。 */
  readonly upsertBotProfile: (input: {
    /** 保存成功后的最新机器人配置对象。 */
    readonly bot: types.BotProfile;
  }) => void;
}

/**
 * 从浏览器 localStorage 安全读取按机器人保存的模型覆盖映射表（内部辅助）。
 * @returns 机器人 ID 到模型标识的安全字典。
 */
function readSavedModelByBot(): Record<string, string> {
  const parsed = storageUtils.readStorageJsonObject({ key: MOBILE_SELECTED_MODEL_KEY });
  if (parsed === undefined) return {};

  const nextMap: Record<string, string> = {};
  for (const [botId, modelVal] of Object.entries(parsed)) {
    if (storageUtils.isReservedProtoKey({ key: botId }) || typeof modelVal !== 'string') {
      continue;
    }
    const cleanBot = botId.trim();
    const cleanModel = modelVal.trim();
    if (cleanBot.length > 0 && cleanModel.length > 0) {
      nextMap[cleanBot] = cleanModel;
    }
  }
  return nextMap;
}

/**
 * 手机端全局机器人、目录与服务健康态 Zustand 5 Store 实例。
 * 调用方：web-mobile/App.tsx、ChatStore.ts、MobileTopBar.tsx、MobileBotsView.tsx 等。
 */
export const useBotStore = zustand.create<BotStoreState>((set, get) => ({
  health: undefined,
  online: false,
  bots: [],
  models: [],
  tools: [],
  selectedBotId: storageUtils.readStorageString({ key: MOBILE_SELECTED_BOT_KEY }).trim(),
  selectedModelByBot: readSavedModelByBot(),
  loadingBots: false,

  /** 拉取后端 /api/health 服务健康态与功能开关。 */
  async loadHealth(input): Promise<void> {
    const silent = input !== undefined && input.silent === true;
    try {
      const health = await apiClient.fetchHealth({ silent });
      set({ health, online: health.ok === true });
    } catch {
      set({ online: false });
    }
  },

  /** 拉取后端机器人清单并自动锁定有效选中机器人编号。 */
  async loadBots(input): Promise<string> {
    const silent = input !== undefined && input.silent === true;
    set({ loadingBots: true });

    try {
      const bots = await apiClient.fetchBots({ silent });
      const currentSelected = get().selectedBotId;
      let resolvedId = '';
      if (currentSelected.length > 0 && bots.some((item) => item.id === currentSelected)) {
        resolvedId = currentSelected;
      }
      if (resolvedId.length === 0 && bots.length > 0) {
        const firstBot = bots[0];
        if (firstBot !== undefined) {
          resolvedId = firstBot.id;
        }
      }
      if (resolvedId.length > 0) {
        storageUtils.writeStorageString({ key: MOBILE_SELECTED_BOT_KEY, value: resolvedId });
      }
      set({ bots, selectedBotId: resolvedId, loadingBots: false });
      return resolvedId;
    } catch {
      set({ loadingBots: false });
      return get().selectedBotId;
    }
  },

  /** 切换当前选中的对话机器人并记录低频显式动作日志，返回是否实际变更。 */
  selectBot(input): boolean {
    const cleanId = input.botId.trim();
    if (cleanId.length === 0) return false;
    if (cleanId === get().selectedBotId) return false;

    storageUtils.writeStorageString({ key: MOBILE_SELECTED_BOT_KEY, value: cleanId });
    set({ selectedBotId: cleanId });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileBotStore',
      target: 'selectBot',
      reason: '用户在手机端切换对话机器人',
      detail: cleanId,
    });
    return true;
  },

  /** 拉取全部可用供应商脱敏模型目录。 */
  async loadModels(input): Promise<void> {
    const silent = input !== undefined && input.silent === true;
    try {
      const models = await apiClient.fetchModels({ silent });
      set({ models });
    } catch {
      return;
    }
  },

  /** 拉取全部后端已注册工具目录清单。 */
  async loadTools(input): Promise<void> {
    const silent = input !== undefined && input.silent === true;
    try {
      const tools = await apiClient.fetchTools({ silent });
      set({ tools });
    } catch {
      return;
    }
  },

  /** 按机器人保存并切换当前选定模型，并输出一条显式动作日志。 */
  selectBotModel(input): void {
    const cleanBotId = input.botId.trim();
    const cleanModel = input.model.trim();
    if (cleanBotId.length === 0 || cleanModel.length === 0) return;
    if (get().selectedModelByBot[cleanBotId] === cleanModel) return;

    const nextMap = { ...get().selectedModelByBot, [cleanBotId]: cleanModel };
    storageUtils.writeStorageJson({ key: MOBILE_SELECTED_MODEL_KEY, value: nextMap });
    set({ selectedModelByBot: nextMap });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileBotStore',
      target: 'selectBotModel',
      reason: '用户在手机端切换机器人模型',
      detail: `${cleanBotId} -> ${cleanModel}`,
    });
  },

  /** 原地替换本地已保存的最新机器人配置快照。 */
  upsertBotProfile(input): void {
    const exists = get().bots.some((item) => item.id === input.bot.id);
    if (!exists) {
      set({ bots: [...get().bots, input.bot] });
      return;
    }
    const nextBots = get().bots.map((item) => {
      if (item.id === input.bot.id) return input.bot;

      return item;
    });
    set({ bots: nextBots });
  },
}));
