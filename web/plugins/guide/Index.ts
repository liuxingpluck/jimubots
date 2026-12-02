/**
 * 积木 AI 交互式新手引导插件（guide）注册模块：
 * 向 WebBus 声明插件清单并暴露打开/关闭/完成步骤动作，实现首次使用引导与进度持久化。
 */
import type * as types from '../../core/Types.ts';
import type * as webBusMod from '../../core/WebBus.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';

/** guide 插件自声明能力清单。 */
export const GUIDE_MANIFEST: types.WebPluginManifest = {
  id: 'guide',
  name: '交互式新手引导',
  summary: '分步演示机器人选择、异步对话、三轨竖线日志与主题/设置，进度落盘至 SQLite',
  emits: [],
  listens: ['session/completed'],
  actions: {
    /** 打开交互式新手引导弹窗。 */
    openGuide: () => {
      uiStoreMod.useUiStore.getState().setGuideOpen({ open: true });
      return { ok: true };
    },
    /** 关闭交互式新手引导弹窗。 */
    closeGuide: () => {
      uiStoreMod.useUiStore.getState().setGuideOpen({ open: false });
      return { ok: true };
    },
    /** 标记指定引导步骤为已完成。 */
    completeStep: (payload) => {
      if (typeof payload.stepId === 'string' && payload.stepId.trim().length > 0) {
        uiStoreMod.useUiStore.getState().completeGuideStep({ stepId: payload.stepId });
      }
      return { ok: true };
    },
  },
};

/**
 * 向前端 WebBus 注册 guide 插件，并在首句对话完成后自动点亮对应引导步骤进度。
 * @param input 包含 WebBus 实例的配置对象。
 * @returns 清理监听的注销函数。
 */
export function registerGuidePlugin(input: { readonly bus: webBusMod.WebBus }): () => void {
  input.bus.registerPlugin({ manifest: GUIDE_MANIFEST });

  return input.bus.on({
    module: 'guide',
    event: 'session/completed',
    handlerName: 'onFirstChatCompleted',
    reason: '用户完成首次真实对话后自动记录引导步骤完成进度',
    handler: () => {
      uiStoreMod.useUiStore.getState().completeGuideStep({ stepId: 'send-first-chat' });
    },
  });
}
