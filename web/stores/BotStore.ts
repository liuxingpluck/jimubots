/**
 * 积木 AI 机器人与服务健康状态切片（Zustand 5）：
 * 管理在线机器人列表、当前选中机器人及服务端健康探针数据。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as webBusMod from '../core/WebBus.ts';
import * as catalogHelper from './BotCatalogHelper.ts';

/** localStorage 记录上次选中机器人 ID 的键名。 */
const SELECTED_BOT_KEY = 'jimubots.web.selectedBot';

/** 机器人与健康状态切片结构定义。 */
export interface BotStoreState {
  readonly health: types.HealthInfo | undefined;                                 /** 最近一次服务健康摘要 */
  readonly online: boolean;                                                      /** 后端接口是否在线 */
  readonly bots: readonly types.BotProfile[];                                    /** 当前可用机器人列表 */
  readonly models: readonly types.ModelOptionItem[];                             /** 全部可用脱敏模型清单 */
  readonly tools: readonly types.ToolCatalogEntry[];                             /** 全部已注册工具目录清单 */
  readonly selectedBotId: string;                                                /** 当前选中的机器人 ID */
  readonly selectedModelByBot: Readonly<Record<string, string>>;                 /** 按机器人保存的当前选定模型 */
  readonly loadingHealth: boolean;                                               /** 是否正在探活健康状态 */
  readonly loadingBots: boolean;                                                 /** 是否正在拉取机器人清单 */
  readonly errorMessage: string;                                                 /** 最近错误提示文本 */
  readonly loadHealth: (input?: { readonly silent?: boolean }) => Promise<void>; /** 拉取服务健康摘要 */
  readonly loadBots: (input?: { readonly silent?: boolean }) => Promise<string>; /** 拉取机器人清单并返回当前选中 ID */
  readonly loadModels: (input?: { readonly silent?: boolean }) => Promise<void>; /** 拉取全部可用模型列表 */
  readonly loadTools: (input?: { readonly silent?: boolean }) => Promise<void>;  /** 拉取全部已注册工具清单 */
  readonly selectBot: (input: { readonly botId: string }) => void;               /** 切换当前选中的机器人 */
  readonly selectBotModel: (input: {
    readonly botId: string;
    readonly model: string;
  }) => void;                                                                    /** 按机器人切换并保存选定模型 */
}

/**
 * 从浏览器 localStorage 读取上次选中的机器人编号。
 * @returns 上次保存的机器人 ID，缺省返回空串。
 */
function readSavedBotId(): string {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return '';

    const saved = window.localStorage.getItem(SELECTED_BOT_KEY);
    if (saved !== null) return saved.trim();

    return '';
  } catch {
    return '';
  }
}

/**
 * 将选中的机器人编号写入浏览器 localStorage。
 * @param input 待保存的机器人 ID。
 * @returns 无返回值。
 */
function persistSavedBotId(input: { readonly botId: string }): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;

    window.localStorage.setItem(SELECTED_BOT_KEY, input.botId);
  } catch {
    return;
  }
}

/** 全局机器人与健康态 Store 实例。 */
export const useBotStore = zustand.create<BotStoreState>(
  storeMiddleware.withStateLogging<BotStoreState>({
    storeName: 'BotStore',
    creator: (set, get) => ({
      health: undefined,
      online: false,
      bots: [],
      models: [],
      tools: [],
      selectedBotId: readSavedBotId(),
      selectedModelByBot: catalogHelper.readSavedModelByBot(),
      loadingHealth: false,
      loadingBots: false,
      errorMessage: '',

      /** 拉取后端 /api/health 状态、数据库与三轨日志路径和在线插件列表。 */
      async loadHealth(input): Promise<void> {
        let silent = false;
        if (input !== undefined && input.silent === true) {
          silent = true;
        }
        storeMiddleware.runWithStateMeta({
          storeName: 'BotStore',
          action: 'loadHealth',
          reason: '探活后端健康状态',
          fn: () => set({ loadingHealth: true }),
        });
        try {
          const health = await apiClient.fetchHealth({ silent });
          storeMiddleware.runWithStateMeta({
            storeName: 'BotStore',
            action: 'loadHealth',
            reason: '更新服务端健康摘要与在线插件列表',
            fn: () => set({ health, online: health.ok === true, loadingHealth: false, errorMessage: '' }),
          });
        } catch (err: unknown) {
          let errMsg = String(err);
          if (err instanceof Error) {
            errMsg = err.message;
          }
          storeMiddleware.runWithStateMeta({
            storeName: 'BotStore',
            action: 'loadHealth',
            reason: '服务端探活失败标记离线态',
            fn: () => set({ online: false, loadingHealth: false, errorMessage: errMsg }),
          });
        }
      },

      /** 拉取后端机器人清单并自动锁定有效选中机器人。 */
      async loadBots(input): Promise<string> {
        let silent = false;
        if (input !== undefined && input.silent === true) {
          silent = true;
        }
        storeMiddleware.runWithStateMeta({
          storeName: 'BotStore',
          action: 'loadBots',
          reason: '拉取配置中的机器人列表',
          fn: () => set({ loadingBots: true }),
        });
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
            persistSavedBotId({ botId: resolvedId });
          }

          storeMiddleware.runWithStateMeta({
            storeName: 'BotStore',
            action: 'loadBots',
            reason: '同步最新机器人列表与默认选中项',
            fn: () => set({ bots, selectedBotId: resolvedId, loadingBots: false, errorMessage: '' }),
          });
          return resolvedId;
        } catch (err: unknown) {
          let errMsg = String(err);
          if (err instanceof Error) {
            errMsg = err.message;
          }
          storeMiddleware.runWithStateMeta({
            storeName: 'BotStore',
            action: 'loadBots',
            reason: '拉取机器人清单失败',
            fn: () => set({ loadingBots: false, errorMessage: errMsg }),
          });
          return get().selectedBotId;
        }
      },

      /** 切换当前选中的对话机器人并经 WebBus 广播切换事件。 */
      selectBot(input): void {
        const cleanId = input.botId.trim();
        if (cleanId.length === 0) return;
        if (cleanId === get().selectedBotId) return;

        persistSavedBotId({ botId: cleanId });
        storeMiddleware.runWithStateMeta({
          storeName: 'BotStore',
          action: 'selectBot',
          reason: `切换当前对话机器人为 ${cleanId}`,
          fn: () => set({ selectedBotId: cleanId }),
        });
        webBusMod.webBus.emit({
          from: 'BotStore',
          event: 'bot/selected',
          payload: { botId: cleanId },
          reason: '通知会话与聊天区域刷新为新机器人上下文',
        });
      },

      /** 拉取全部可用供应商模型列表。 */
      async loadModels(input): Promise<void> {
        let silent = false;
        if (input !== undefined && input.silent === true) {
          silent = true;
        }
        try {
          const models = await apiClient.fetchModels({ silent });
          storeMiddleware.runWithStateMeta({
            storeName: 'BotStore',
            action: 'loadModels',
            reason: `同步可用模型清单（${String(models.length)} 项）`,
            fn: () => set({ models }),
          });
        } catch {
          return;
        }
      },

      /** 拉取全部已注册工具目录清单。 */
      async loadTools(input): Promise<void> {
        let silent = false;
        if (input !== undefined && input.silent === true) {
          silent = true;
        }
        try {
          const tools = await apiClient.fetchTools({ silent });
          storeMiddleware.runWithStateMeta({
            storeName: 'BotStore',
            action: 'loadTools',
            reason: `同步已注册工具清单（${String(tools.length)} 项）`,
            fn: () => set({ tools }),
          });
        } catch {
          return;
        }
      },

      /** 按机器人保存并切换当前选定模型。 */
      selectBotModel(input): void {
        const cleanBotId = input.botId.trim();
        const cleanModel = input.model.trim();
        if (cleanBotId.length === 0 || cleanModel.length === 0) return;
        if (get().selectedModelByBot[cleanBotId] === cleanModel) return;

        const nextMap = { ...get().selectedModelByBot, [cleanBotId]: cleanModel };
        catalogHelper.persistSavedModelByBot({ map: nextMap });
        storeMiddleware.runWithStateMeta({
          storeName: 'BotStore',
          action: 'selectBotModel',
          reason: `切换机器人 ${cleanBotId} 选定模型为 ${cleanModel}`,
          fn: () => set({ selectedModelByBot: nextMap }),
        });
      },
    }),
  }),
);
