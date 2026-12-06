/**
 * 积木 AI 跨视图直跳工作区具体会话与执行轨迹辅助模块（归位 web/stores/）：
 * 1. 承接机器人区气泡「会话 #xxxx · 轨迹」、机器人会话地图节点轨迹及定时任务上次执行会话的跳转；
 * 2. 自动解析会话所属工作区（显式参数 -> 已加载工作区快照 -> 会话详情接口 -> 机器人默认工作区 -> default）；
 * 3. 自动切换至「工作区」导航、选中对应工作区、锁定该会话并按需展开右侧执行轨迹抽屉；
 * 4. 调用方：web/plugins/bots-chat/ChatPane.tsx、web/plugins/session-map/SessionMapPane.tsx、
 *           web/plugins/bots-chat/BotSchedulerSection.tsx。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as logger from '../core/Logger.ts';
import type * as types from '../types/Types.ts';
import * as botStoreMod from './BotStore.ts';
import * as sessionLogStoreMod from './SessionLogStore.ts';
import * as uiStoreMod from './UiStore.ts';
import * as workspaceStoreMod from './WorkspaceStore.ts';

/** 跨视图直跳工作区会话或执行轨迹单对象入参契约。 */
export interface JumpWorkspaceTraceInput {
  /** 目标 20 位并发会话唯一编号。 */
  readonly sessionId: string;
  /** 可选明确已知的工作区编号（传入时优先直接使用）。 */
  readonly workspaceId?: string;
  /** 可选未知精确工作区时的兜底工作区编号（如当前机器人默认工作区）。 */
  readonly fallbackWorkspaceId?: string;
  /** 可选关联机器人编号（用于二次兜底解析机器人默认工作区）。 */
  readonly botId?: string;
  /** 可选已知会话模型标识。 */
  readonly model?: string;
  /** 可选已知会话运行态标记。 */
  readonly isRunning?: boolean;
  /** 可选执行轨迹抽屉初始视图页签（默认 timeline）。 */
  readonly viewMode?: types.SessionLogViewMode;
  /** 跳转到工作区选中该会话后是否立即展开右侧执行轨迹抽屉（默认 true）。 */
  readonly openTrace?: boolean;
}

/**
 * 从会话详情对象提取所属工作区编号（兼容 meta.workspaceId / meta.workspace / workspace）。
 * @param detail 会话详情响应对象。
 * @returns 提取到的非空工作区编号或空串。
 */
function extractWorkspaceFromDetail(detail: types.SessionDetail): string {
  const metaWsId = detail.meta.workspaceId;
  if (typeof metaWsId === 'string' && metaWsId.trim().length > 0) return metaWsId.trim();

  const metaWs = detail.meta.workspace;
  if (typeof metaWs === 'string' && metaWs.trim().length > 0) return metaWs.trim();
  if (detail.workspace.trim().length > 0) return detail.workspace.trim();

  return '';
}

/**
 * 依据传入提示、本地工作区缓存、服务端会话详情与机器人配置，解析会话真正所属的工作区编号。
 * @param input 会话编号与各层级工作区兜底上下文。
 * @returns 最终工作区编号、已知模型与已知运行态摘要。
 */
async function resolveTargetWorkspaceAndMeta(input: JumpWorkspaceTraceInput): Promise<{
  /** 最终锁定跳转的目标工作区编号。 */
  readonly workspaceId: string;
  /** 补充确认的模型标识。 */
  readonly model: string;
  /** 补充确认的是否运行中标记。 */
  readonly isRunning: boolean;
}> {

  //==========================================================
  //  1. 优先复用显式传入的工作区 ID 与本地当前工作区快照
  //==========================================================
  const cleanSid = input.sessionId.trim();
  let resolvedModel = '';
  if (input.model !== undefined && input.model.trim().length > 0) {
    resolvedModel = input.model.trim();
  }
  let resolvedRunning = input.isRunning === true;

  if (input.workspaceId !== undefined && input.workspaceId.trim().length > 0) {
    return {
      workspaceId: input.workspaceId.trim(),
      model: resolvedModel,
      isRunning: resolvedRunning,
    };
  }

  const wsState = workspaceStoreMod.useWorkspaceStore.getState();
  if (wsState.mapSnapshot !== undefined) {
    const matchedLocal = wsState.mapSnapshot.nodes.find((item) => item.id === cleanSid);
    if (matchedLocal !== undefined && wsState.mapSnapshot.workspaceId.trim().length > 0) {
      if (resolvedModel.length === 0 && matchedLocal.model.trim().length > 0) {
        resolvedModel = matchedLocal.model.trim();
      }
      resolvedRunning = matchedLocal.state === 'running';
      return {
        workspaceId: wsState.mapSnapshot.workspaceId.trim(),
        model: resolvedModel,
        isRunning: resolvedRunning,
      };
    }
  }

  //==========================================================
  //  2. 查询会话详情接口核实真实所属工作区，失败回退机器人默认工作区
  //==========================================================
  let resolvedWs: string;
  try {
    const detail = await apiClient.fetchSessionDetail({ sessionId: cleanSid, silent: true });
    resolvedWs = extractWorkspaceFromDetail(detail);
    if (resolvedModel.length === 0 && detail.model.trim().length > 0) {
      resolvedModel = detail.model.trim();
    }
    resolvedRunning = detail.state === 'running';
  } catch {
    resolvedWs = '';
  }

  if (
    resolvedWs.length === 0
    && input.fallbackWorkspaceId !== undefined
    && input.fallbackWorkspaceId.trim().length > 0
  ) {
    resolvedWs = input.fallbackWorkspaceId.trim();
  }
  if (resolvedWs.length === 0) {
    const botState = botStoreMod.useBotStore.getState();
    let targetBotId = botState.selectedBotId;
    if (input.botId !== undefined && input.botId.trim().length > 0) {
      targetBotId = input.botId.trim();
    }
    const matchedBot = botState.bots.find((item) => item.id === targetBotId);
    if (matchedBot !== undefined && matchedBot.workspace.trim().length > 0) {
      resolvedWs = matchedBot.workspace.trim();
    }
  }
  if (resolvedWs.length === 0) {
    resolvedWs = 'default';
  }

  return {
    workspaceId: resolvedWs,
    model: resolvedModel,
    isRunning: resolvedRunning,
  };
}

/**
 * 从任意视图（机器人聊天流、会话地图或定时任务）直跳对应「工作区 · 具体会话」并按需展开执行轨迹。
 * 调用方：ChatPane.tsx、SessionMapPane.tsx、BotSchedulerSection.tsx。
 * @param input 目标会话编号、可选工作区线索、轨迹视图页签与是否展开抽屉开关。
 * @returns 跳转与轨迹加载完成承诺。
 */
export async function jumpToWorkspaceSessionTrace(input: JumpWorkspaceTraceInput): Promise<void> {

  //==========================================================
  //  1. 校验目标会话编号并解析真实归属工作区与运行元数据
  //==========================================================
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) return;

  const resolved = await resolveTargetWorkspaceAndMeta(input);
  logger.logLine({
    tag: 'ACTION',
    from: 'WorkspaceJumpHelper',
    target: 'jumpToWorkspaceSessionTrace',
    reason: '从机器人区或定时任务直跳工作区会话与轨迹',
    detail: `ws=${resolved.workspaceId} session=${cleanSessionId}`,
  });

  //==========================================================
  //  2. 切换至「工作区」导航、选中目标工作区与目标会话并同步地图数据
  //==========================================================
  uiStoreMod.useUiStore.getState().setActiveNav({ nav: 'workspace' });
  const wsStoreBefore = workspaceStoreMod.useWorkspaceStore.getState();
  const hasWsInList = wsStoreBefore.workspaces.some((item) => item.id === resolved.workspaceId);
  if (!hasWsInList) {
    await wsStoreBefore.loadWorkspaces({ silent: true });
  }

  const wsStore = workspaceStoreMod.useWorkspaceStore.getState();
  if (wsStore.selectedWorkspaceId !== resolved.workspaceId) {
    wsStore.selectWorkspace({ workspaceId: resolved.workspaceId });
  }
  workspaceStoreMod.useWorkspaceStore.getState().selectNode({ sessionId: cleanSessionId });
  void workspaceStoreMod.useWorkspaceStore.getState().loadWorkspaceMap({
    workspaceId: resolved.workspaceId,
    silent: true,
  });

  //==========================================================
  //  3. 默认自动展开工作区右侧执行轨迹抽屉并切换至目标视图页签
  //==========================================================
  if (input.openTrace !== false) {
    await sessionLogStoreMod.useSessionLogStore.getState().openSessionLog({
      sessionId: cleanSessionId,
      viewMode: input.viewMode,
      model: resolved.model,
      isRunning: resolved.isRunning,
    });
  }
}
