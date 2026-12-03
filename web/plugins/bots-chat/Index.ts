/**
 * 积木 AI 对话插件（bots-chat）总装注册模块：
 * 向 WebBus 声明插件清单与暴露动作，并订阅 bot/selected 与 ui/refresh-requested 事件保持联动。
 */
import type * as types from '../../core/Types.ts';
import type * as webBusMod from '../../core/WebBus.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';

/** bots-chat 插件自声明能力清单。 */
export const BOTS_CHAT_MANIFEST: types.WebPluginManifest = {
  id: 'bots-chat',
  name: '智能对话工作台',
  summary: '提供机器人切换、20位时间有序会话管理与 SSE 实时 Markdown 对话流',
  emits: [],
  listens: ['bot/selected', 'ui/refresh-requested'],
  actions: {
    /** 新建空白对话会话。 */
    newSession: () => {
      chatStoreMod.useChatStore.getState().startNewSession();
      return { ok: true };
    },
    /** 切换当前选中的对话机器人。 */
    selectBot: (payload) => {
      if (typeof payload.botId === 'string' && payload.botId.trim().length > 0) {
        botStoreMod.useBotStore.getState().selectBot({ botId: payload.botId });
      }
      return { ok: true };
    },
    /** 打开指定 20 位历史会话。 */
    selectSession: async (payload) => {
      if (typeof payload.sessionId === 'string' && payload.sessionId.trim().length > 0) {
        await chatStoreMod.useChatStore.getState().selectSession({ sessionId: payload.sessionId });
      }
      return { ok: true };
    },
    /** 刷新机器人清单、可用模型、工具清单与当前会话列表。 */
    refreshAll: async () => {
      const botStore = botStoreMod.useBotStore.getState();
      await Promise.all([
        botStore.loadHealth({ silent: true }),
        botStore.loadModels({ silent: true }),
        botStore.loadTools({ silent: true }),
      ]);
      const activeBotId = await botStore.loadBots({ silent: true });
      if (activeBotId.length > 0) {
        await chatStoreMod.useChatStore.getState().loadSessions({ botId: activeBotId, silent: true });
      }
      return { ok: true };
    },
  },
};

/**
 * 向前端 WebBus 注册 bots-chat 插件及其事件订阅。
 * @param input 包含 WebBus 实例的配置对象。
 * @returns 清理所有事件监听的注销函数。
 */
export function registerBotsChatPlugin(input: { readonly bus: webBusMod.WebBus }): () => void {
  input.bus.registerPlugin({ manifest: BOTS_CHAT_MANIFEST });

  const unlistenBot = input.bus.on({
    module: 'bots-chat',
    event: 'bot/selected',
    handlerName: 'onBotSelected',
    reason: '切换机器人后重置空白会话并拉取该机器人历史会话列表',
    handler: (payload) => {
      const chatStore = chatStoreMod.useChatStore.getState();
      chatStore.startNewSession();
      void chatStore.loadSessions({ botId: payload.botId });
    },
  });

  const unlistenRefresh = input.bus.on({
    module: 'bots-chat',
    event: 'ui/refresh-requested',
    handlerName: 'onGlobalRefresh',
    reason: '响应顶栏全局刷新，重新拉取服务健康态、机器人与会话列表',
    handler: () => {
      void (async () => {
        const botStore = botStoreMod.useBotStore.getState();
        await Promise.all([
          botStore.loadHealth(),
          botStore.loadModels({ silent: true }),
          botStore.loadTools({ silent: true }),
        ]);
        const activeBotId = await botStore.loadBots();
        if (activeBotId.length > 0) {
          await chatStoreMod.useChatStore.getState().loadSessions({ botId: activeBotId });
        }
      })();
    },
  });

  return () => {
    unlistenBot();
    unlistenRefresh();
  };
}
