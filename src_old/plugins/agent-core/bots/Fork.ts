/**
 * Bots 会话无损节点分叉与后台子会话派生模块（归属 `agent-core/bots` L9 层）：
 * 支持在源会话串行锁内只读切片任意历史节点、跨 Bot 分叉、继承工作区权限边界与一键派生后台深度思考子会话。
 */
import * as crypto from 'node:crypto';
import * as security from '../../../utils/Security.ts';
import * as schema from '../BotsSchema.ts';
import * as forkAlign from './ForkAlign.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import type {
  ForkSessionInput,
  ForkSessionResult,
  SpawnBackgroundSessionInput,
  SpawnBackgroundSessionResult,
} from './Types.ts';
import * as types from './Types.ts';

/**
 * 从源会话的指定节点（或最新节点）无损分叉全新会话（支持跨 Bot 挑历史中间节点，原会话零改动零污染）。
 * @param rt Bots 运行时状态容器。
 * @param input 分叉参数对象（单对象入参 `#783`）。
 * @returns 新创建的分叉会话完整摘要。
 */
export async function forkSession(rt: BotsRuntime, input: ForkSessionInput): Promise<ForkSessionResult> {
  const cleanSourceId = input.sourceSessionId.trim();
  if (cleanSourceId.length === 0) {
    throw new Error('forkSession 要求非空 sourceSessionId');
  }

  const requestedEffort = sessionCodec.parseThinkingEffort(input.thinkingEffort, true);
  const requestedKind = input.kind;
  if (requestedKind !== undefined) {
    sessionCodec.normalizeSessionKind(requestedKind);
  }

  let maxMessages = types.DEFAULT_RECENT_MESSAGES_LIMIT;
  if (input.maxMessages !== undefined) {
    if (!Number.isInteger(input.maxMessages) || input.maxMessages < 1) {
      throw new Error(`forkSession 的 maxMessages 必须为正整数：${String(input.maxMessages)}`);
    }
    maxMessages = input.maxMessages;
  }

  //M 在源会话串行锁内只读读取一致性快照，绝不修改源会话任何内存或数据库状态。
  return rt.sessionQueue.run(cleanSourceId, async () => {
    const sourceSession = await store.getSession(rt, cleanSourceId);
    if (sourceSession === undefined) {
      throw new Error(`未找到待分叉的源会话：${cleanSourceId}`);
    }
    if (sourceSession.kind === 'guest') {
      throw new security.SecurityError('SEC-01', 403, 'PeerApi 访客隔离会话禁止被分叉或派生');
    }

    let targetBotKey = sourceSession.botId;
    if (input.targetBotId !== undefined && input.targetBotId.trim().length > 0) {
      targetBotKey = input.targetBotId.trim();
    }
    const targetBot = rt.getBot(targetBotKey);
    if (targetBot === undefined) {
      throw new Error(`未找到分叉目标机器人：${targetBotKey}`);
    }

    const parentAllowedWs = store.getSessionAllowedWorkspaces(rt, cleanSourceId, sourceSession);
    const wsName = (input.workspace ?? sourceSession.workspace ?? targetBot.workspace).trim();
    if (parentAllowedWs !== undefined && parentAllowedWs.length > 0 && !parentAllowedWs.includes(wsName)) {
      throw new security.SecurityError('SEC-03', 403, `源会话归属账号无权分叉至未授权工作区：${wsName}`);
    }
    const wsInfo = rt.ctx.workspaces.getWorkspace(wsName);
    if (wsInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${wsName}`);
    }
    if (parentAllowedWs !== undefined && parentAllowedWs.length > 0 && !parentAllowedWs.includes(wsInfo.name)) {
      throw new security.SecurityError('SEC-03', 403, `源会话归属账号无权分叉至未授权工作区：${wsInfo.name}`);
    }

    const sourceMessages = await store.listSessionMessages(rt, cleanSourceId);
    const { snapshotMessages, resolvedNodeId } = forkAlign.resolveForkSnapshot(
      sourceSession,
      sourceMessages,
      input.forkFromNodeId,
    );

    //M 默认最多保留截止分叉点的最近 100 条消息，防止超长会话灌爆子会话上下文。
    const totalSourceMessages = snapshotMessages.length;
    let boundedSnapshot = snapshotMessages;
    if (snapshotMessages.length > maxMessages) {
      boundedSnapshot = snapshotMessages.slice(snapshotMessages.length - maxMessages);
    }
    const truncatedMessagesCount = totalSourceMessages - boundedSnapshot.length;

    //M 二次分叉沿用最初源会话 originSessionId；首次分叉记录直接源会话 ID。
    let originSessionId = sourceSession.id;
    if (sourceSession.originSessionId.length > 0) {
      originSessionId = sourceSession.originSessionId;
    }

    const targetKind = sessionCodec.normalizeSessionKind(requestedKind, sourceSession.kind);
    const taskId = input.taskId?.trim() ?? '';
    const cleanBrief = input.brief?.trim() ?? '';
    const cleanTags = sessionCodec.normalizeTags(input.tags);

    const forkedMeta = sessionCodec.cloneSafeMeta(sourceSession.meta);
    delete forkedMeta.brief;
    delete forkedMeta.tags;
    delete forkedMeta.fallbackModels;
    delete forkedMeta.traceEnabled;
    if (cleanBrief.length > 0) {
      forkedMeta.brief = cleanBrief;
    }
    if (cleanTags.length > 0) {
      forkedMeta.tags = cleanTags;
    }
    if (targetBot.fallbackModels !== undefined && targetBot.fallbackModels.length > 0) {
      forkedMeta.fallbackModels = [...targetBot.fallbackModels];
    }
    if (parentAllowedWs !== undefined && parentAllowedWs.length > 0) {
      forkedMeta.ownerAllowedWorkspaces = [...parentAllowedWs];
    }

    const effectiveEffort = sessionCodec.clampThinkingEffortForKind(targetKind, requestedEffort);
    forkedMeta.maxThinkingEffort = effectiveEffort;
    if (targetKind === 'front') {
      sessionCodec.guardFrontSessionMeta(forkedMeta);
    }

    const newSessionId = `ses_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    await rt.ctx.db.insert(schema.botSessionsTable, {
      id: newSessionId,                                    /** 新分叉会话主键 */
      botId: targetBot.id,                                 /** 目标机器人 ID */
      botName: targetBot.name,                             /** 目标机器人名 */
      workspace: wsInfo.name,                              /** 生效工作区名 */
      model: targetBot.model,                              /** 目标机器人模型 */
      state: 'idle',                                       /** 新会话初始空闲态 */
      steps: 0,                                            /** 新会话从零步开始累计 */
      reply: '',                                           /** 初始无本轮回复 */
      transcriptJson: JSON.stringify(boundedSnapshot),     /** 截断后的最近消息快照 */
      metaJson: JSON.stringify(forkedMeta),                /** 含简报与思考上限的扩展元数据 */
      kind: targetKind,                                    /** 会话类型（front / background） */
      originSessionId,                                     /** 最初源会话 ID */
      forkFromNodeId: resolvedNodeId,                      /** 分叉锚点节点 ID */
      taskId,                                              /** 可选关联任务 ID */
      createdAt: now,                                      /** 创建毫秒时间戳 */
      updatedAt: now,                                      /** 更新毫秒时间戳 */
    });

    rt.forkedSessionIds.add(newSessionId);
    if (parentAllowedWs !== undefined && parentAllowedWs.length > 0) {
      store.recordSessionAllowedWorkspaces(rt, newSessionId, parentAllowedWs);
    }
    rt.ctx.sessions.create({
      id: newSessionId,             /** 预热写入内存会话缓存 */
      kind: targetKind,             /** 同步会话类型以匹配可见工具权限 */
      model: targetBot.model,       /** 目标机器人模型标识 */
      seed: {
        state: 'idle',                 /** 空闲状态 */
        steps: 0,                      /** 零步开始 */
        reply: '',                     /** 空回复 */
        messages: boundedSnapshot,     /** 隔离后的最近消息快照 */
        meta: forkedMeta,              /** 隔离后的元数据 */
      },
    });

    return {
      sessionId: newSessionId,                                       /** 新建分叉会话 ID */
      sourceSessionId: sourceSession.id,                             /** 直接源会话 ID */
      originSessionId,                                               /** 最初源会话 ID */
      forkFromNodeId: resolvedNodeId,                                /** 锚定分叉节点 ID */
      kind: targetKind,                                              /** 会话类型 */
      taskId,                                                        /** 关联任务 ID */
      botId: targetBot.id,                                           /** 目标机器人 ID */
      botName: targetBot.name,                                       /** 目标机器人名 */
      workspace: wsInfo.name,                                        /** 生效工作区名 */
      model: targetBot.model,                                        /** 模型标识 */
      brief: cleanBrief,                                             /** 前台建议简报 */
      maxThinkingEffort: sessionCodec.resolveEffectiveMaxThinking(targetKind, forkedMeta),
      totalSourceMessages,                                           /** 源会话截断前总消息条数 */
      truncatedMessagesCount,                                        /** 被截断的更早消息条数 */
      transcript: boundedSnapshot,                                   /** 截断后的最近消息快照 */
      meta: sessionCodec.cloneSafeMeta(forkedMeta),                  /** 元数据副本 */
      createdAt: now,                                                /** 创建时间戳 */
    };
  });
}

/**
 * 便捷封装前台会话一键派生后台子会话（带原会话最近快照 + 前台建议 brief + kind='background' + 溯源血缘）。
 * @param rt Bots 运行时状态容器。
 * @param input 派生后台子会话参数（单对象入参 `#783`）。
 * @returns 新创建的后台子会话信息。
 */
export async function spawnBackgroundSession(
  rt: BotsRuntime,
  input: SpawnBackgroundSessionInput,
): Promise<SpawnBackgroundSessionResult> {
  const cleanParentId = input.parentSessionId.trim();
  if (cleanParentId.length === 0) {
    throw new Error('spawnBackgroundSession 要求非空 parentSessionId');
  }

  const cleanBrief = input.brief.trim();
  if (cleanBrief.length === 0) {
    throw new Error('spawnBackgroundSession 要求非空 brief 任务简报');
  }

  const cleanTags = sessionCodec.normalizeTags(input.tags);
  const forked = await forkSession(rt, {
    sourceSessionId: cleanParentId,                    /** 前台父会话 ID */
    forkFromNodeId: input.forkFromNodeId,              /** 可选指定父会话节点 */
    targetBotId: input.targetBotId,                    /** 可选后台机器人 */
    kind: 'background',                                /** 固定派生为后台子会话 */
    taskId: input.taskId,                              /** 可选关联任务 ID */
    workspace: input.workspace,                        /** 可选工作区覆盖 */
    brief: cleanBrief,                                 /** 前台建议任务简报 */
    thinkingEffort: input.thinkingEffort ?? 'high',    /** 后台默认允许 high 深度思考 */
    tags: cleanTags,                                   /** 归一化任务标签 */
    maxMessages: input.maxMessages,                    /** 可选最近消息携带上限 */
  });

  return {
    ...forked,
    tags: cleanTags,    /** 后台任务标签列表 */
  };
}
