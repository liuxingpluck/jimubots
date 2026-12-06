// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）会话发起前机器人解析与跨工作区分叉防线工具：
 * 1. 委派 resources.resolveBotAndModel 按 入参 botId -> 工作区 defaultBotId -> 系统默认机器人 解析执行 Bot 与模型；
 * 2. 委派 sessionStore.getSessionWorkspaceInfo 校验分叉来源 20 位父会话存在、未归档且严格归属于同一工作区。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as helpers from './WorkspaceHelpers.js';

/**
 * 解析目标机器人与生效模型（优先级：入参 botId → 工作区 defaultBotId → 默认机器人，拒绝未知显式 botId）。
 * 调用方：由 src/plugins/workspaces/WorkspaceSessionOps.js 的 startOrForkSession 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspace: import('../../types/Types.ts').WorkspaceRecord,
 *   readonly botId?: string,
 *   readonly model?: string,
 * }} input 总线、工作区记录与可选覆盖参数。
 * @returns {{ readonly botId: string, readonly botName: string, readonly model: string }} 机器人与模型摘要。
 */
export function resolveTargetBotAndModel(input) {
  const resolved = input.bus.CallFn({
    from: 'workspaces',
    plugin: 'resources',
    fn: 'resolveBotAndModel',
    args: [
      {
        botId: input.botId,
        fallbackBotId: input.workspace.defaultBotId,
        model: input.model,
        strictBot: true,
      },
    ],
    reason: '统一按优先级解析工作区会话的目标机器人与生效模型',
  });
  return {
    botId: resolved.botId,
    botName: resolved.botName,
    model: resolved.model,
  };
}

/**
 * 校验分叉来源父会话存在、未归档且严格归属于同一工作区（允许任意 front/work 节点继续分叉）。
 * 调用方：由 src/plugins/workspaces/WorkspaceSessionOps.js 的 startOrForkSession 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspaceId: string,
 *   readonly forkFromSessionId: string,
 * }} input 总线、目标工作区 ID 与父会话 ID。
 * @returns {Promise<void>} 校验通过完成承诺。
 */
export async function assertForkParentInWorkspace(input) {

  //==========================================================
  //  1. 校验 20 位会话编号格式并经 session-store 查询父会话归属
  //==========================================================
  const cleanForkId = input.forkFromSessionId.trim();                          // 裁剪空白后的父会话 20 位编号
  if (!recordUtils.ID20_RE.test(cleanForkId)) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: '无效的 forkFromSessionId，必须为 20 位数字' });
  }

  const parentInfo = await input.bus.CallFn({
    from: 'workspaces',
    plugin: 'sessionStore',
    fn: 'getSessionWorkspaceInfo',
    args: [cleanForkId],
    reason: '经 session-store 查询分叉来源父会话状态及所属工作区',
  });
  if (parentInfo === undefined) {
    throw helpers.createWorkspaceError({ statusCode: 404, message: `未找到分叉来源会话：${cleanForkId}` });
  }

  //==========================================================
  //  2. 拦截跨工作区分叉与已归档父会话分叉（统一 409 冲突）
  //==========================================================
  if (parentInfo.workspaceId !== input.workspaceId) {
    let actualWs = '未知';                                                     // 父会话当前归属工作区展示文本
    if (parentInfo.workspaceId.length > 0) {
      actualWs = parentInfo.workspaceId;
    }
    throw helpers.createWorkspaceError({
      statusCode: 409,
      message: `禁止跨工作区分叉会话：父会话属于 ${actualWs}，目标工作区为 ${input.workspaceId}`,
    });
  }
  if (parentInfo.state === 'archived' || parentInfo.archived === true) {
    throw helpers.createWorkspaceError({ statusCode: 409, message: `禁止分叉已归档会话：${cleanForkId}` });
  }
}
