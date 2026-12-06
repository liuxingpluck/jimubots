/**
 * 积木 AI 机器人、可用模型/工具目录与服务健康状态切片（Zustand 5）：
 * 1. 管理在线机器人列表、当前选中机器人、按机器人持久化的模型偏好及服务端健康探针摘要；
 * 2. 全面复用 StorageUtils 安全读写本地缓存，关键切换动作输出精简显式日志；
 * 3. 调用方：App.tsx、BotSidebar.tsx、ChatPane.tsx、ChatStore.ts、MapStore.ts、
 *           SettingsDrawer.tsx、WorkspacesView.tsx、WorkspaceSidebar.tsx、WorkspaceSessionChatPane.tsx。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as storageUtils from '../utils/StorageUtils.ts';

/** localStorage 记录上次选中机器人 ID 的键名。 */
const SELECTED_BOT_KEY = 'jimubots.web.selectedBot';

/** localStorage 记录按机器人选定模型覆盖映射的键名。 */
const SELECTED_MODEL_BY_BOT_KEY = 'jimubots.web.selectedModelByBot';

/** 机器人、目录与服务健康状态切片接口定义。 */
export interface BotStoreState {
  /** 最近一次拉取到的服务端健康摘要信息。 */
  readonly health: types.HealthInfo | undefined;
  /** 后端服务当前是否处于在线可用状态。 */
  readonly online: boolean;
  /** config.yaml 中配置的全部可用机器人清单。 */
  readonly bots: readonly types.BotProfile[];
  /** 全部供应商脱敏可用模型清单。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 后端已注册的全部工具目录清单。 */
  readonly tools: readonly types.ToolCatalogEntry[];
  /** 当前选中的激活机器人 ID。 */
  readonly selectedBotId: string;
  /** 按机器人 ID 缓存的手动覆盖模型标识映射表。 */
  readonly selectedModelByBot: Readonly<Record<string, string>>;
  /** 是否正在请求拉取机器人列表。 */
  readonly loadingBots: boolean;
  /** 拉取后端 /api/health 服务健康态与在线插件列表。 */
  readonly loadHealth: (input?: {
    /** 是否静默拉取（静默模式不输出 HTTP 日志）。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 拉取后端机器人清单并自动锁定当前有效选中机器人 ID。 */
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
}

/**
 * 从浏览器 localStorage 安全读取按机器人保存的模型覆盖映射表（内部辅助）。
 * @returns 机器人 ID 到模型标识的安全字典。
 */
function readSavedModelByBot(): Record<string, string> {
  const parsed = storageUtils.readStorageJsonObject({ key: SELECTED_MODEL_BY_BOT_KEY });
  if (parsed === undefined) return {};

  /** 清洗过滤后的安全模型覆盖映射表。 */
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
 * 全局机器人、目录与服务健康态 Zustand 5 Store 实例。
 * 调用方：App.tsx、BotSidebar.tsx、ChatPane.tsx、ChatStore.ts、MapStore.ts、
 *        SettingsDrawer.tsx、WorkspacesView.tsx、WorkspaceSidebar.tsx、WorkspaceSessionChatPane.tsx。
 */
export const useBotStore = zustand.create<BotStoreState>((set, get) => ({
  health: undefined,
  online: false,
  bots: [],
  models: [],
  tools: [],
  selectedBotId: storageUtils.readStorageString({ key: SELECTED_BOT_KEY }).trim(),
  selectedModelByBot: readSavedModelByBot(),
  loadingBots: false,

  /** 拉取后端 /api/health 状态、数据库与三轨日志路径和在线插件列表。 */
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
      /** 原当前选中机器人 ID。 */
      const currentSelected = get().selectedBotId;
      /** 核验并回退后的最终生效机器人 ID。 */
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
        storageUtils.writeStorageString({ key: SELECTED_BOT_KEY, value: resolvedId });
      }
      set({ bots, selectedBotId: resolvedId, loadingBots: false });
      return resolvedId;
    } catch {
      set({ loadingBots: false });
      return get().selectedBotId;
    }
  },

  /** 切换当前选中的对话机器人并记录低频显式动作日志，返回是否实际发生变更。 */
  selectBot(input): boolean {
    const cleanId = input.botId.trim();
    if (cleanId.length === 0) return false;
    if (cleanId === get().selectedBotId) return false;

    storageUtils.writeStorageString({ key: SELECTED_BOT_KEY, value: cleanId });
    set({ selectedBotId: cleanId });
    logger.logLine({
      tag: 'ACTION',
      from: 'BotStore',
      target: 'selectBot',
      reason: '用户切换当前对话机器人',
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

    /** 更新后的按机器人模型覆盖映射表。 */
    const nextMap = { ...get().selectedModelByBot, [cleanBotId]: cleanModel };
    storageUtils.writeStorageJson({ key: SELECTED_MODEL_BY_BOT_KEY, value: nextMap });
    set({ selectedModelByBot: nextMap });
    logger.logLine({
      tag: 'ACTION',
      from: 'BotStore',
      target: 'selectBotModel',
      reason: '用户切换机器人选定模型',
      detail: `${cleanBotId} -> ${cleanModel}`,
    });
  },
}));
