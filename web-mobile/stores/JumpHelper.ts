/**
 * 积木 AI 独立手机端跨视图会话跳转与执行轨迹直达辅助模块：
 * 1. 支持从「机器人」对话流卡片、快捷菜单及定时任务入口一键跳入工作区二级会话页；
 * 2. 可选同步弹出全屏 5 层树形执行轨迹弹层；
 * 3. 调用方：MobileBotsView.tsx、MobileBotSchedulerSection.tsx。
 */
import * as botStoreMod from './BotStore.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as uiStoreMod from './UiStore.ts';
import * as workspaceStoreMod from './WorkspaceStore.ts';

/**
 * 跳转至工作区指定 20 位并发会话二级页面，并按需直达 5 层树形执行轨迹弹层。
 * 调用方：MobileBotsView.tsx、MobileBotSchedulerSection.tsx。
 * @param input 会话编号、可选工作区 ID、可选机器人 ID、可选模型、运行态与是否展开轨迹弹层。
 * @returns 无返回值。
 */
export function jumpToWorkspaceSessionTrace(input: {
  /** 目标 20 位并发会话编号。 */
  readonly sessionId: string;
  /** 可选目标工作区唯一标识。 */
  readonly workspaceId?: string;
  /** 可选来源机器人 ID（未传工作区时用于反查默认工作区）。 */
  readonly botId?: string;
  /** 可选已知模型标识。 */
  readonly model?: string;
  /** 可选会话是否仍在运行中。 */
  readonly isRunning?: boolean;
  /** 跳转后是否立即弹出全屏 5 层树形执行轨迹弹层（默认 true）。 */
  readonly openTrace?: boolean;
}): void {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) return;

  const wsStore = workspaceStoreMod.useWorkspaceStore.getState();
  const botState = botStoreMod.useBotStore.getState();

  //==========================================================
  //  1. 解析目标工作区编号并先切至工作区导航页
  //==========================================================
  let targetWsId = '';
  if (input.workspaceId !== undefined && input.workspaceId.trim().length > 0) {
    targetWsId = input.workspaceId.trim();
  }
  if (targetWsId.length === 0 && input.botId !== undefined && input.botId.trim().length > 0) {
    const cleanBotId = input.botId.trim();
    const matchedBot = botState.bots.find((b) => b.id === cleanBotId);
    if (matchedBot !== undefined && matchedBot.workspace.trim().length > 0) {
      targetWsId = matchedBot.workspace.trim();
    }
  }
  if (targetWsId.length === 0) {
    targetWsId = wsStore.selectedWorkspaceId;
  }

  uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'workspace' });

  //==========================================================
  //  2. 校准工作区上下文并钻取进入二级会话对话页
  //==========================================================
  if (targetWsId.length > 0 && targetWsId !== wsStore.selectedWorkspaceId) {
    wsStore.selectWorkspace({ workspaceId: targetWsId });
  }
  wsStore.enterSessionView({ sessionId: cleanSessionId });

  const resolvedWs = workspaceStoreMod.useWorkspaceStore.getState().selectedWorkspaceId;
  if (resolvedWs.length > 0) {
    void workspaceStoreMod.useWorkspaceStore.getState().loadWorkspaceMap({
      workspaceId: resolvedWs,
      silent: true,
    });
  }

  //==========================================================
  //  3. 按需同步弹出全屏 5 层树形执行轨迹弹层
  //==========================================================
  if (input.openTrace !== false) {
    void sessionLogStoreMod.useSessionLogStore.getState().openSessionLog({
      sessionId: cleanSessionId,
      viewMode: 'timeline',
      model: input.model,
      isRunning: input.isRunning,
    });
  }
}
