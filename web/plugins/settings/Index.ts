/**
 * 积木 AI 设置插件（settings）注册模块：
 * 向 WebBus 注册设置插件清单与开关/重载动作，供顶栏与引导插件联动调用。
 */
import type * as types from '../../core/Types.ts';
import type * as webBusMod from '../../core/WebBus.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';

/** settings 插件自声明能力清单。 */
export const SETTINGS_MANIFEST: types.WebPluginManifest = {
  id: 'settings',
  name: '系统状态与设置中心',
  summary: '查看服务状态、在线插件、数据库与三轨日志路径、脱敏配置并切换主题',
  emits: [],
  listens: ['ui/refresh-requested'],
  actions: {
    /** 打开系统设置抽屉并拉取最新脱敏配置快照。 */
    openDrawer: async () => {
      const uiStore = uiStoreMod.useUiStore.getState();
      uiStore.setSettingsOpen({ open: true });
      await uiStore.loadSettingsSnapshot();
      return { ok: true };
    },
    /** 关闭系统设置抽屉。 */
    closeDrawer: () => {
      uiStoreMod.useUiStore.getState().setSettingsOpen({ open: false });
      return { ok: true };
    },
    /** 触发后端重读 config.yaml。 */
    reloadConfig: async () => {
      await uiStoreMod.useUiStore.getState().reloadServerConfig();
      return { ok: true };
    },
  },
};

/**
 * 向前端 WebBus 注册 settings 插件及其全局刷新响应。
 * @param input 包含 WebBus 实例的配置对象。
 * @returns 清理监听的注销函数。
 */
export function registerSettingsPlugin(input: { readonly bus: webBusMod.WebBus }): () => void {
  input.bus.registerPlugin({ manifest: SETTINGS_MANIFEST });

  return input.bus.on({
    module: 'settings',
    event: 'ui/refresh-requested',
    handlerName: 'onRefreshSettings',
    reason: '全局刷新时若设置抽屉处于打开态则同步更新脱敏配置',
    handler: () => {
      const uiStore = uiStoreMod.useUiStore.getState();
      if (uiStore.settingsOpen) {
        void uiStore.loadSettingsSnapshot({ silent: true });
      }
    },
  });
}
