// @ts-check
/**
 * 积木 AI 语音与会话地图决策动作分发及模型选取辅助模块（归属 decision 插件目录）：
 * 1. 核心职责：解析快速决策模型、匹配 20 位目标会话编号、注册 7 个标准动作处理器并同步地图节点元数据；
 * 2. 拆出原因：从 decision/Index.js 拆出语音动作明细，确保主服务文件精简聚焦且远低于 600 行红线；
 * 3. 核心导出：解析决策模型标识 / 匹配目标节点编号 / 创建标准动作表。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/**
 * 解析决策用模型标识：优先显式指定 > 默认模型/Bot 模型（排除 external-relay） > 任意 OpenAI 兼容模型。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly explicitModel?: string,
 * }} input 总线门面、机器人 ID 与可选显式指定模型。
 * @returns {string} 解析后的完整模型标识（provider/model），无可用模型时返回空串。
 */
export function 解析决策模型标识(input) {
  /**
   * 校验候选模型是否归属可直接推理的供应商。
   * @param {string} fullModel 完整模型标识。
   * @returns {boolean} 可直连调用返回 true。
   */
  const isCallable = (fullModel) => {
    if (fullModel.trim().length === 0) return false;

    const target = input.bus.CallFn({
      from: 'decision',
      plugin: 'resources',
      fn: 'resolveModel',
      args: [fullModel.trim()],
      reason: '校验候选决策模型是否可直接推理（排除 external-relay）',
    });
    if (target === undefined) return false;
    if (target.provider.api === 'external-relay') return false;

    return true;
  };

  if (typeof input.explicitModel === 'string' && isCallable(input.explicitModel)) {
    return input.explicitModel.trim();
  }

  const botConfig = input.bus.CallFn({
    from: 'decision',
    plugin: 'resources',
    fn: 'pickBot',
    args: [input.botId],
    reason: '读取当前机器人默认模型作为决策大脑优先候选',
  });
  if (botConfig !== undefined && isCallable(botConfig.model)) {
    return botConfig.model.trim();
  }

  const configSnapshot = input.bus.ReadVal({
    from: 'decision',
    plugin: 'resources',
    key: 'config',
    reason: '读取全局配置快照回退寻找便宜快速模型用于语音决策',
  });
  const defaultModel = recordUtils.readStringField({ record: configSnapshot.raw, keys: ['default_model'] });
  if (isCallable(defaultModel)) return defaultModel;

  for (const provider of Object.values(configSnapshot.providers)) {
    if (provider.api === 'external-relay' || provider.api === 'agy-cli' || provider.models.length === 0) {
      continue;
    }
    const candidate = `${provider.id}/${provider.models[0]}`;
    if (isCallable(candidate)) return candidate;
  }
  return '';
}

/**
 * 将模型给出的完整或尾号目标会话 ID 匹配回真实的 20 位会话编号。
 * @param {{
 *   readonly rawTargetId: string,
 *   readonly activeSessionId?: string,
 *   readonly nodes: readonly Record<string, unknown>[],
 * }} input 模型输出目标 ID、前端当前选中会话 ID 与地图节点列表。
 * @returns {string} 匹配成功的 20 位会话编号，无匹配时返回空串。
 */
export function 匹配目标节点编号(input) {
  const cleanTarget = input.rawTargetId.trim().replace(/^#/u, '');
  if (cleanTarget.length > 0) {
    if (recordUtils.ID20_RE.test(cleanTarget)) return cleanTarget;

    for (const node of input.nodes) {
      const nodeId = recordUtils.readStringField({ record: node, keys: ['id'] });
      if (nodeId.endsWith(cleanTarget)) return nodeId;
    }
  }
  if (typeof input.activeSessionId === 'string' && recordUtils.ID20_RE.test(input.activeSessionId.trim())) {
    return input.activeSessionId.trim();
  }
  return '';
}

/**
 * 仅透传非空标题/备注/坐标给 sessionStore.updateSessionMapMeta。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionId: string,
 *   readonly title: string,
 *   readonly note: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 * }} input 总线门面与待更新字段集合。
 * @returns {Promise<void>} 更新完成承诺。
 */
async function syncNodeMeta(input) {
  /** @type {string | undefined} */
  let title;
  if (input.title.length > 0) title = input.title;
  /** @type {string | undefined} */
  let note;
  if (input.note.length > 0) note = input.note;
  if (title === undefined && note === undefined && input.aiPosition === undefined) return;

  await input.bus.CallFn({
    from: 'decision',
    plugin: 'sessionStore',
    fn: 'updateSessionMapMeta',
    args: [{ sessionId: input.sessionId, title, note, aiPosition: input.aiPosition }],
    reason: '语音决策同步写入会话地图节点标题、备注或指定坐标',
  });
}

/**
 * 向极简动作处理器映射表登记 7 个标准语音/地图决策动作。
 * 调用方：由 src/plugins/decision/Index.js 的 Decision.constructor 调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线门面实例。
 * @returns {Map<string, (ctx: {
 *   readonly botId: string,
 *   readonly targetSessionId: string,
 *   readonly title: string,
 *   readonly prompt: string,
 *   readonly note: string,
 *   readonly struckReason: string,
 *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
 * }) => Promise<{
 *   readonly createdSessionId?: string,
 *   readonly updatedSessionId?: string,
 *   readonly mutated: boolean,
 * }>>} 动作分发处理器映射表。
 */
export function 创建标准动作表(deps) {
  const bus = deps.bus;
  /**
   * @type {Map<string, (ctx: {
   *   readonly botId: string,
   *   readonly targetSessionId: string,
   *   readonly title: string,
   *   readonly prompt: string,
   *   readonly note: string,
   *   readonly struckReason: string,
   *   readonly aiPosition?: import('../../types/Types.ts').MapNodePosition,
   * }) => Promise<{
   *   readonly createdSessionId?: string,
   *   readonly updatedSessionId?: string,
   *   readonly mutated: boolean,
   * }>>}
   */
  const map = new Map();

  map.set('hold', async () => ({ mutated: false }));

  map.set('new_session', async (ctx) => {
    const outcome = await bus.CallFn({
      from: 'decision',
      plugin: 'bots',
      fn: 'receiveMessage',
      args: [{ channel: 'web', botId: ctx.botId, text: ctx.prompt }],
      reason: '语音决策触发：新建根对话会话',
    });
    const createdId = outcome.turn.session.row.id;
    await syncNodeMeta({ bus, sessionId: createdId, title: ctx.title, note: ctx.note, aiPosition: ctx.aiPosition });
    return { createdSessionId: createdId, mutated: true };
  });

  map.set('fork_session', async (ctx) => {
    /** @type {string | undefined} */
    let parentId;
    if (recordUtils.ID20_RE.test(ctx.targetSessionId)) parentId = ctx.targetSessionId;
    const outcome = await bus.CallFn({
      from: 'decision',
      plugin: 'bots',
      fn: 'receiveMessage',
      args: [{ channel: 'web', botId: ctx.botId, text: ctx.prompt, forkFromSessionId: parentId }],
      reason: '语音决策触发：从指定节点分叉开枝散叶并发新会话',
    });
    const createdId = outcome.turn.session.row.id;
    await syncNodeMeta({ bus, sessionId: createdId, title: ctx.title, note: ctx.note, aiPosition: ctx.aiPosition });
    return { createdSessionId: createdId, mutated: true };
  });

  map.set('append_session', async (ctx) => {
    const targetId = ctx.targetSessionId;
    if (recordUtils.ID20_RE.test(targetId)) {
      const memSession = bus.CallFn({
        from: 'decision',
        plugin: 'sessions',
        fn: 'peek',
        args: [targetId],
        reason: '检查待续聊目标会话是否正在运行中',
      });
      if (memSession !== undefined && memSession.row.state === 'running') {
        memSession.send(ctx.prompt);
        return { updatedSessionId: targetId, mutated: true };
      }
    }
    /** @type {string | undefined} */
    let forkId;
    if (recordUtils.ID20_RE.test(targetId)) forkId = targetId;
    const outcome = await bus.CallFn({
      from: 'decision',
      plugin: 'bots',
      fn: 'receiveMessage',
      args: [{ channel: 'web', botId: ctx.botId, text: ctx.prompt, forkFromSessionId: forkId }],
      reason: '语音决策触发：向已有节点续聊追加内容',
    });
    return { createdSessionId: outcome.turn.session.row.id, mutated: true };
  });

  map.set('update_node', async (ctx) => {
    if (!recordUtils.ID20_RE.test(ctx.targetSessionId)) return { mutated: false };
    await syncNodeMeta({
      bus, sessionId: ctx.targetSessionId, title: ctx.title, note: ctx.note, aiPosition: ctx.aiPosition,
    });
    return { updatedSessionId: ctx.targetSessionId, mutated: true };
  });

  map.set('strike_node', async (ctx) => {
    if (!recordUtils.ID20_RE.test(ctx.targetSessionId)) return { mutated: false };
    const memSession = bus.CallFn({
      from: 'decision',
      plugin: 'sessions',
      fn: 'peek',
      args: [ctx.targetSessionId],
      reason: '划掉旧节点前先停掉可能仍在运行的并发任务',
    });
    if (memSession !== undefined && memSession.row.state === 'running') {
      memSession.stop('语音指令划掉作废');
    }
    let reasonText = ctx.struckReason;
    if (reasonText.length === 0) reasonText = '语音指令划掉作废';
    await bus.CallFn({
      from: 'decision',
      plugin: 'sessionStore',
      fn: 'updateSessionMapMeta',
      args: [{ sessionId: ctx.targetSessionId, struck: true, struckReason: reasonText }],
      reason: '语音决策触发：为旧节点打上作废删除线并保留地图可见',
    });
    return { updatedSessionId: ctx.targetSessionId, mutated: true };
  });

  map.set('stop_session', async (ctx) => {
    if (!recordUtils.ID20_RE.test(ctx.targetSessionId)) return { mutated: false };
    const memSession = bus.CallFn({
      from: 'decision',
      plugin: 'sessions',
      fn: 'get',
      args: [ctx.targetSessionId],
      reason: '语音决策触发：立即喊停运行中会话',
    });
    if (memSession !== undefined && memSession.row.state === 'running') {
      memSession.stop('语音指令喊停');
      return { updatedSessionId: ctx.targetSessionId, mutated: true };
    }
    return { mutated: false };
  });

  return map;
}
