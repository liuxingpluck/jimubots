// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）会话发起前机器人解析与跨工作区分叉防线模块：
 * 1. 按 入参 botId -> 工作区 defaultBotId -> 系统默认机器人 解析执行 Bot 与模型；
 * 2. 校验分叉来源 20 位父会话存在且严格归属于同一工作区，允许任意节点派生但拦截跨区越权。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionMapDb from '../../utils/SessionMapDb.js';
import * as workspaceSchema from './Schema.js';

/** 20 位数字会话编号校验正则。 */
const SESSION_ID20_RE = /^\d{20}$/u;

/**
 * 解析目标机器人与生效模型（优先级：入参 botId → 工作区 defaultBotId → 默认机器人）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspace: import('../../Types.ts').WorkspaceRecord,
 *   readonly botId?: string,
 *   readonly model?: string,
 * }} input 总线、工作区记录与可选覆盖参数。
 * @returns {{ readonly botId: string, readonly botName: string, readonly model: string }} 机器人与模型摘要。
 */
export function resolveTargetBotAndModel(input) {
  let candidateBotId = '';
  if (typeof input.botId === 'string' && input.botId.trim().length > 0) {
    candidateBotId = input.botId.trim();
  }
  if (candidateBotId.length === 0 && input.workspace.defaultBotId.trim().length > 0) {
    candidateBotId = input.workspace.defaultBotId.trim();
  }

  let pickArg;
  if (candidateBotId.length > 0) {
    pickArg = candidateBotId;
  }
  const pickedBot = input.bus.callFn({
    from: 'workspaces',
    plugin: 'resources',
    fn: 'pickBot',
    args: [pickArg],
    reason: '按 入参 -> 工作区默认 -> 默认机器人 解析执行 Bot',
  });

  let botId = 'default';
  let botName = '默认助手';
  let activeModel = '';
  if (pickedBot !== undefined) {
    botId = pickedBot.id;
    botName = pickedBot.name;
    activeModel = pickedBot.model;
  }
  if (pickedBot === undefined && candidateBotId.length > 0) {
    botId = candidateBotId;
    botName = candidateBotId;
  }
  if (typeof input.model === 'string' && input.model.trim().length > 0) {
    activeModel = input.model.trim();
  }
  if (activeModel.length === 0) {
    const config = input.bus.readVal({
      from: 'workspaces',
      plugin: 'resources',
      key: 'config',
      reason: '读取全局 default_model 兜底工作区会话模型',
    });
    activeModel = recordUtils.readStringField({ record: config.raw, keys: ['default_model', 'defaultModel'] });
  }
  if (activeModel.length === 0) {
    throw new Error('未指定模型且机器人配置缺少 model 字段');
  }
  return { botId, botName, model: activeModel };
}

/**
 * 校验分叉来源父会话存在且严格归属于同一工作区（允许任意 front/work 节点继续分叉）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspaceId: string,
 *   readonly forkFromSessionId: string,
 * }} input 总线、目标工作区 ID 与父会话 ID。
 */
export function assertForkParentInWorkspace(input) {
  const cleanForkId = input.forkFromSessionId.trim();
  if (!SESSION_ID20_RE.test(cleanForkId)) {
    throw new Error('无效的 forkFromSessionId，必须为 20 位数字');
  }

  const memParent = input.bus.callFn({
    from: 'workspaces',
    plugin: 'sessions',
    fn: 'get',
    args: [cleanForkId],
    reason: '校验分叉来源父会话存在性及所属工作区',
  });
  if (memParent !== undefined) {
    const memWsId = sessionMapDb.resolveMemorySessionWorkspaceId(memParent);
    if (memWsId !== input.workspaceId) {
      let actualWs = '未知';
      if (memWsId.length > 0) actualWs = memWsId;
      throw new Error(`禁止跨工作区分叉会话：父会话属于 ${actualWs}，目标工作区为 ${input.workspaceId}`);
    }
    return;
  }

  const dbRows = input.bus.callFn({
    from: 'workspaces',
    plugin: 'store',
    fn: 'queryAll',
    args: [
      {
        sql: 'SELECT id, workspace, workspace_id, meta_json FROM sessions WHERE id = ? LIMIT 1',
        params: [cleanForkId],
      },
    ],
    reason: '从数据库校验离线分叉来源父会话及所属工作区',
  });
  if (dbRows.length === 0) {
    throw new Error(`未找到分叉来源会话：${cleanForkId}`);
  }
  const dbWsId = workspaceSchema.resolveRowWorkspaceId(dbRows[0]);
  if (dbWsId !== input.workspaceId) {
    let actualDbWs = '未知';
    if (dbWsId.length > 0) actualDbWs = dbWsId;
    throw new Error(`禁止跨工作区分叉会话：父会话属于 ${actualDbWs}，目标工作区为 ${input.workspaceId}`);
  }
}
