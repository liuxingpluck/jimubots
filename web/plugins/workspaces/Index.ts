/**
 * 积木 AI 多工作区导航页插件（workspaces）总装注册模块：
 * 向 WebBus 声明插件清单与动作，并联动工作区切换与顶栏全局刷新。
 */
import type * as types from '../../core/Types.ts';
import type * as webBusMod from '../../core/WebBus.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';
import * as workspaceStoreMod from '../../stores/WorkspaceStore.ts';

/** workspaces 插件自声明能力清单。 */
export const WORKSPACES_MANIFEST: types.WebPluginManifest = {
  id: 'workspaces',
  name: '多工作区工作台',
  summary: '提供工作区管理、安全相对文件浏览与工作区内多级树形会话地图分叉',
  emits: [],
  listens: ['workspace/selected', 'ui/refresh-requested'],
  actions: {
    /** 切换到「工作区」主导航视图。 */
    openWorkspaces: () => {
      uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'workspace' });
      return { ok: true };
    },
    /** 选中指定工作区。 */
    selectWorkspace: (payload) => {
      if (typeof payload.workspaceId === 'string' && payload.workspaceId.trim().length > 0) {
        workspaceStoreMod.useWorkspaceStore.getState().selectWorkspace({ workspaceId: payload.workspaceId });
      }
      return { ok: true };
    },
    /** 刷新工作区列表与当前工作区会话地图。 */
    refreshWorkspaces: async () => {
      const wsStore = workspaceStoreMod.useWorkspaceStore.getState();
      const activeId = await wsStore.loadWorkspaces({ silent: false });
      if (activeId.length > 0) {
        await wsStore.loadWorkspaceMap({ workspaceId: activeId, silent: false });
      }
      return { ok: true };
    },
  },
};

/**
 * 向前端 WebBus 注册 workspaces 插件及其联动事件监听。
 * @param input 包含 WebBus 实例的配置对象。
 * @returns 注销监听器清理函数。
 */
export function registerWorkspacesPlugin(input: { readonly bus: webBusMod.WebBus }): () => void {
  input.bus.registerPlugin({ manifest: WORKSPACES_MANIFEST });

  const unlistenSelected = input.bus.on({
    module: 'workspaces',
    event: 'workspace/selected',
    handlerName: 'onWorkspaceSelected',
    reason: '切换工作区后自动拉取对应树形会话地图与文件清单',
    handler: (payload) => {
      const wsStore = workspaceStoreMod.useWorkspaceStore.getState();
      void wsStore.loadWorkspaceMap({ workspaceId: payload.workspaceId, silent: false });
      if (wsStore.filesDrawerOpen) {
        void wsStore.loadWorkspaceFiles({ workspaceId: payload.workspaceId, subPath: '.' });
      }
    },
  });

  const unlistenRefresh = input.bus.on({
    module: 'workspaces',
    event: 'ui/refresh-requested',
    handlerName: 'onGlobalRefresh',
    reason: '响应顶栏全局刷新重拉工作区列表与活跃地图',
    handler: () => {
      if (uiStoreMod.useUiStore.getState().activeNav !== 'workspace') return;

      void (async () => {
        const wsStore = workspaceStoreMod.useWorkspaceStore.getState();
        const activeId = await wsStore.loadWorkspaces({ silent: false });
        if (activeId.length > 0) {
          await wsStore.loadWorkspaceMap({ workspaceId: activeId, silent: false });
          if (wsStore.filesDrawerOpen) {
            await wsStore.loadWorkspaceFiles({ workspaceId: activeId, subPath: wsStore.filesPath, silent: true });
          }
        }
      })();
    },
  });

  return () => {
    unlistenSelected();
    unlistenRefresh();
  };
}
