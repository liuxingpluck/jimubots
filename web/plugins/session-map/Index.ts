/**
 * 积木 AI 会话地图插件（session-map）总装注册模块：
 * 向 WebBus 声明插件清单与动作，并联动机器人切换、会话完成与全局刷新事件。
 */
import type * as types from '../../core/Types.ts';
import type * as webBusMod from '../../core/WebBus.ts';
import * as botStoreMod from '../../stores/BotStore.ts';
import * as mapStoreMod from './MapStore.ts';

/** session-map 插件自声明能力清单。 */
export const SESSION_MAP_MANIFEST: types.WebPluginManifest = {
  id: 'session-map',
  name: '多并发会话地图',
  summary: '提供二维无限画布、并发泳道排版、分叉血缘连线与缩放概览工作台',
  emits: [],
  listens: ['bot/selected', 'session/selected', 'session/completed', 'ui/refresh-requested'],
  actions: {
    /** 切换到会话地图二维画布视图。 */
    openMap: () => {
      mapStoreMod.useMapStore.getState().setWorkspaceView({ view: 'map' });
      return { ok: true };
    },
    /** 切换回对话流视图。 */
    openChat: () => {
      mapStoreMod.useMapStore.getState().setWorkspaceView({ view: 'chat' });
      return { ok: true };
    },
    /** 立即刷新当前选中机器人的会话地图快照。 */
    refreshMap: async () => {
      const botId = botStoreMod.useBotStore.getState().selectedBotId;
      if (botId.length > 0) {
        await mapStoreMod.useMapStore.getState().loadMapSnapshot({ botId, silent: false });
      }
      return { ok: true };
    },
  },
};

/**
 * 向前端 WebBus 注册 session-map 插件及其联动事件监听。
 * @param input 包含 WebBus 实例的配置对象。
 * @returns 清理全部监听器的注销函数。
 */
export function registerSessionMapPlugin(input: { readonly bus: webBusMod.WebBus }): () => void {
  input.bus.registerPlugin({ manifest: SESSION_MAP_MANIFEST });

  const unlistenBot = input.bus.on({
    module: 'session-map',
    event: 'bot/selected',
    handlerName: 'onBotSelected',
    reason: '切换机器人时清空地图选中面板并按需拉取新机器人图谱',
    handler: (payload) => {
      const mapStore = mapStoreMod.useMapStore.getState();
      mapStore.selectNode({ sessionId: '' });
      if (mapStore.workspaceView === 'map') {
        void mapStore.loadMapSnapshot({ botId: payload.botId, silent: false });
      }
    },
  });

  const unlistenDone = input.bus.on({
    module: 'session-map',
    event: 'session/completed',
    handlerName: 'onSessionCompleted',
    reason: '并发会话落库结束后静默刷新会话地图节点终态与耗时',
    handler: () => {
      const mapStore = mapStoreMod.useMapStore.getState();
      const botId = botStoreMod.useBotStore.getState().selectedBotId;
      if (mapStore.workspaceView === 'map' && botId.length > 0) {
        void mapStore.loadMapSnapshot({ botId, silent: true });
      }
    },
  });

  const unlistenSelected = input.bus.on({
    module: 'session-map',
    event: 'session/selected',
    handlerName: 'onSessionSelected',
    reason: '处于地图视图时同步高亮侧栏选中的 20 位会话节点',
    handler: (payload) => {
      const mapStore = mapStoreMod.useMapStore.getState();
      if (mapStore.workspaceView === 'map' && payload.sessionId.trim().length > 0) {
        mapStore.selectNode({ sessionId: payload.sessionId });
      }
    },
  });

  const unlistenRefresh = input.bus.on({
    module: 'session-map',
    event: 'ui/refresh-requested',
    handlerName: 'onGlobalRefresh',
    reason: '响应顶栏全局刷新重拉当前机器人会话地图',
    handler: () => {
      const mapStore = mapStoreMod.useMapStore.getState();
      const botId = botStoreMod.useBotStore.getState().selectedBotId;
      if (mapStore.workspaceView === 'map' && botId.length > 0) {
        void mapStore.loadMapSnapshot({ botId, silent: false });
      }
    },
  });

  return () => {
    unlistenBot();
    unlistenSelected();
    unlistenDone();
    unlistenRefresh();
  };
}
