/**
 * 积木 AI 对话插件（bots-chat）总装注册模块：
 * 向 WebBus 声明插件清单与暴露动作，并订阅 bot/selected 与 ui/refresh-requested 保持机器人连续聊天流联动。
 */
import type * as types from '../../core/Types.ts';
import type * as webBusMod from '../../core/WebBus.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as chatStoreMod from '../../stores/ChatStore.ts';

/** bots-chat 插件自声明能力清单。 */
export const BOTS_CHAT_MANIFEST: types.WebPluginManifest = {
  id: 'bots-chat',
  name: '智能对话工作台',
  summary: '提供机器人切换、统一连续聊天流与关联 20 位并发执行会话轨迹',
  emits: [],
  listens: ['bot/selected', 'ui/refresh-requested'],
  actions: {
    /** 切换当前选中的对话机器人。 */
    selectBot: (payload) => {
      if (typeof payload.botId === 'string' && payload.botId.trim().length > 0) {
        botStoreMod.useBotStore.getState().selectBot({ botId: payload.botId });
      }
      return { ok: true };
    },
    /** 在连续对话流中滚动定位并高亮指定 20 位并发会话。 */
    locateSession: (payload) => {
      if (typeof payload.sessionId === 'string' && payload.sessionId.trim().length > 0) {
        chatStoreMod.useChatStore.getState().locateSessionInStream({ sessionId: payload.sessionId });
      }
      return { ok: true };
    },
    /** 刷新机器人清单、可用模型、工具清单与当前机器人连续聊天流。 */
    refreshAll: async () => {
      const botStore = botStoreMod.useBotStore.getState();
      await Promise.all([
        botStore.loadHealth({ silent: true }),
        botStore.loadModels({ silent: true }),
        botStore.loadTools({ silent: true }),
      ]);
      const activeBotId = await botStore.loadBots({ silent: true });
      if (activeBotId.length > 0) {
        await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId, silent: true });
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
    reason: '切换机器人后加载该机器人的完整连续聊天记录',
    handler: (payload) => {
      const chatStore = chatStoreMod.useChatStore.getState();
      chatStore.clearForBotSwitch({ botId: payload.botId });
      void chatStore.loadBotMessages({ botId: payload.botId });
    },
  });

  const unlistenRefresh = input.bus.on({
    module: 'bots-chat',
    event: 'ui/refresh-requested',
    handlerName: 'onGlobalRefresh',
    reason: '响应顶栏全局刷新，重新拉取服务健康态、机器人列表与连续聊天记录',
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
          await chatStoreMod.useChatStore.getState().loadBotMessages({ botId: activeBotId });
        }
      })();
    },
  });

  return () => {
    unlistenBot();
    unlistenRefresh();
  };
}
