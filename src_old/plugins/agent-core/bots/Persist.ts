/**
 * Bots 会话恢复、元数据事务合并、Trace 增量归并及 Markdown 双轨落盘模块（归属 `agent-core/bots` L5 层）：
 * 封装会话实例化/恢复、防竞态 `meta_json` 序列化、备用模型链同步、工作区落盘解析与原子 Markdown 留档写入。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session, SessionMeta } from '../../../Sessions.ts';
import type { BotConfig } from '../../../utils/Checks.ts';
import * as security from '../../../utils/Security.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import type { DbSession } from '../../db/index.ts';
import type { TraceEventItem, TraceService } from '../../trace/index.ts';
import * as schema from '../BotsSchema.ts';
import * as markdownLog from './MarkdownLog.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import type { CapturedDebugTraceEvent } from './TraceDebug.ts';
import * as traceDebug from './TraceDebug.ts';
import type { BotSessionKind, MessageChannel, StoredSessionRecord } from './Types.ts';
import * as types from './Types.ts';

/**
 * 优先从内存 LRU 缓存或数据库持久化记录恢复已有会话，未命中则创建新会话实例（完整还原 kind）。
 * @param rt Bots 运行时状态容器。
 * @param input 包含目标会话 ID、模型标识、会话类型与可选库表快照的参数对象。
 * @returns 就绪的 Session 实例。
 */
export function resolveOrRestoreSession(
  rt: BotsRuntime,
  input: {
    readonly sessionId: string;               /** 目标会话 ID */
    readonly model: string;                   /** 当前机器人配置的模型标识 */
    readonly kind: BotSessionKind;            /** 会话类型（front / background / guest） */
    readonly stored?: StoredSessionRecord;    /** 数据库中已查得的持久化会话记录（如有） */
  },
): Session {
  //M 优先命中内存 LRU 缓存并同步刷新当前机器人模型标识。
  const cached = rt.ctx.sessions.get(input.sessionId);
  if (cached !== undefined) {
    cached.row.model = input.model;
    return cached;
  }

  //M 未命中内存时从持久化库恢复历史轨迹与扩展 meta 种子（完整保留 kind 与分叉血缘标识）。
  if (input.stored !== undefined) {
    if (input.stored.originSessionId.length > 0) {
      rt.forkedSessionIds.add(input.sessionId);
    }
    return rt.ctx.sessions.create({
      id: input.sessionId,                                      /** 复用的会话 ID */
      kind: input.stored.kind,                                  /** 还原数据库中的真实会话类型 */
      model: input.model,                                       /** 本轮模型标识 */
      seed: {                                                   /** 数据库恢复种子数据 */
        state: sessionCodec.toSessionState(input.stored.state),    /** 恢复状态机起始状态 */
        steps: input.stored.steps,                                 /** 已累计模型推理步数 */
        reply: input.stored.reply,                                 /** 历史最近回复文本 */
        messages: input.stored.transcript,                         /** 历史完整消息轨迹 */
        meta: input.stored.meta,                                   /** 历史插件扩展元数据 */
      },
    });
  }

  //M 全新会话：按指定会话类型新建空白 Session 实例（若存在首轮竞态暂存的 traceEnabled，一并注入）。
  const pendingTraceFlag = rt.pendingTraceEnabled.get(input.sessionId);
  let createSeed: { readonly meta: SessionMeta } | undefined;
  if (pendingTraceFlag !== undefined) {
    rt.pendingTraceEnabled.delete(input.sessionId);
    createSeed = { meta: { traceEnabled: pendingTraceFlag } };
  }
  return rt.ctx.sessions.create({
    id: input.sessionId,    /** 新生成的会话 ID */
    kind: input.kind,       /** 会话类型（front / background） */
    model: input.model,     /** 机器人配置的模型标识 */
    seed: createSeed,       /** 可选异步竞态暂存的会话元数据 */
  });
}

/**
 * 在受控 LRU 字典中记录最近一次显式切换的 `traceEnabled`，防止会话写回时与异步开关交错覆盖。
 * @param rt Bots 运行时状态容器。
 * @param sessionId 目标会话 ID。
 * @param enabled 最新持久录制开关值。
 */
export function recordLatestTraceToggle(rt: BotsRuntime, sessionId: string, enabled: boolean): void {
  sessionHelpers.touchLruEntry(rt.latestSessionTraceToggle, sessionId, enabled);
  if (rt.latestSessionTraceToggle.size > 2000) {
    const oldestKey = rt.latestSessionTraceToggle.keys().next().value;
    if (oldestKey !== undefined) {
      rt.latestSessionTraceToggle.delete(oldestKey);
    }
  }
}

/**
 * 将内存会话元安全序列化为落库 JSON：若为常规前台对话仅由护栏自动填充的默认思考标记，
 * 且未被显式传入或插件改写，则保持纯净持久化以兼容既有外部元数据契约。
 * @param rt Bots 运行时状态容器。
 * @param session 会话实例。
 * @returns 序列化后的 meta_json 字符串。
 */
export function serializePersistMeta(rt: BotsRuntime, session: Session): string {
  if (session.row.kind === 'front') {
    const wasClamped = sessionCodec.guardFrontSessionMeta(session.row.meta);
    if (wasClamped) {
      rt.clampedThinkingSessions.add(session.row.id);
      rt.autoThinkingSessions.delete(session.row.id);
    }
  }

  const wasClampedInTurn = rt.clampedThinkingSessions.has(session.row.id);
  if (
    rt.autoThinkingSessions.has(session.row.id)
    && !wasClampedInTurn
    && session.row.meta.maxThinkingEffort === types.FRONT_MAX_THINKING_EFFORT
  ) {
    const stripped: SessionMeta = { ...session.row.meta };
    delete stripped.maxThinkingEffort;
    return JSON.stringify(stripped);
  }

  if (session.row.meta.maxThinkingEffort !== types.FRONT_MAX_THINKING_EFFORT) {
    rt.autoThinkingSessions.delete(session.row.id);
  }
  return JSON.stringify(session.row.meta);
}

/**
 * 在数据库独占写事务内合并内存与 DB 最新 `traceEnabled` 状态后再序列化 `meta_json`，
 * 彻底杜绝对话首/尾落盘与并发 `POST /api/sessions/:id/trace-mode` 相互覆写。
 * @param rt Bots 运行时状态容器。
 * @param tx 当前独占写事务句柄。
 * @param session 内存会话实例。
 * @returns 合并最新录制状态后的安全 `meta_json` 字符串。
 */
export async function serializePersistMetaInTx(rt: BotsRuntime, tx: DbSession, session: Session): Promise<string> {
  const latestDbRow = await tx.findOne(schema.botSessionsTable, { id: session.row.id });
  const pendingFlag = rt.pendingTraceEnabled.get(session.row.id);
  if (pendingFlag !== undefined) {
    rt.pendingTraceEnabled.delete(session.row.id);
    session.setMeta('traceEnabled', pendingFlag);
    recordLatestTraceToggle(rt, session.row.id, pendingFlag);
  }
  if (pendingFlag === undefined && rt.latestSessionTraceToggle.has(session.row.id)) {
    const latestToggle = rt.latestSessionTraceToggle.get(session.row.id);
    if (latestToggle !== undefined) {
      session.setMeta('traceEnabled', latestToggle);
    }
  }
  if (
    pendingFlag === undefined
    && !rt.latestSessionTraceToggle.has(session.row.id)
    && latestDbRow !== undefined
  ) {
    const dbMeta = sessionCodec.parseJsonObject(latestDbRow.metaJson);
    if (typeof dbMeta.traceEnabled === 'boolean') {
      session.setMeta('traceEnabled', dbMeta.traceEnabled);
    }
  }
  return serializePersistMeta(rt, session);
}

/**
 * 查询可选挂载的 trace 服务中本会话当前最大事件序号，用作本轮调试追踪的增量游标起点。
 * @param rt Bots 运行时状态容器。
 * @param sessionId 目标会话 ID。
 * @returns 游标起点序号；未挂载 trace 或查询失败返回 0。
 */
export async function getCurrentTraceCursorSeq(rt: BotsRuntime, sessionId: string): Promise<number> {
  const traceService: TraceService | undefined = rt.ctx.get('trace');
  if (traceService === undefined) return 0;

  try {
    const existingEvents = await traceService.querySessionTrace({
      sessionId,
      limit: 1000,
    });
    if (existingEvents.length === 0) return 0;

    return existingEvents[existingEvents.length - 1].seq;
  } catch {
    return 0;
  }
}

/**
 * 若挂载了 trace 服务，在本轮结束后安全提取增量四关口派发事件（`kind === 'dispatch'`），
 * 与实时捕获的 `trace/record` 事件按时间归并（上限 30 条防超长）。
 * @param rt Bots 运行时状态容器。
 * @param input 会话 ID、游标起点与实时捕获的 `trace/record` 事件列表。
 * @returns 归并截断后的展示事件列表与被省略条数。
 */
export async function buildMergedDebugTraceEvents(
  rt: BotsRuntime,
  input: {
    readonly sessionId: string;                                     /** 目标会话 ID */
    readonly afterSeq: number;                                      /** 本轮启动前的 trace seq 游标 */
    readonly realtimeEvents: readonly CapturedDebugTraceEvent[];    /** 实时监听捕获的 trace/record 事件 */
  },
): Promise<{ readonly events: readonly CapturedDebugTraceEvent[]; readonly omittedCount: number }> {
  const merged: CapturedDebugTraceEvent[] = [...input.realtimeEvents];
  const traceService: TraceService | undefined = rt.ctx.get('trace');
  if (traceService !== undefined) {
    try {
      const deltaItems: TraceEventItem[] = await traceService.querySessionTrace({
        sessionId: input.sessionId,
        afterSeq: input.afterSeq,
        limit: 200,
      });
      for (const traceItem of deltaItems) {
        if (traceItem.kind !== 'dispatch' || !traceDebug.DEBUG_DISPATCH_EVENT_NAMES.has(traceItem.eventName)) {
          continue;
        }
        merged.push({
          timestamp: traceItem.createdAt,
          eventName: traceItem.eventName,
          summary: traceDebug.summarizeTraceFields({ facts: traceItem.facts }),
        });
      }
    } catch {
      //G 调试追踪旁听查询异常绝不影响主业务回复返回。
    }
  }

  merged.sort((eventA, eventB) => eventA.timestamp - eventB.timestamp);
  if (merged.length <= traceDebug.MAX_DEBUG_TRACE_EVENTS) {
    return { events: merged, omittedCount: 0 };
  }

  return {
    events: merged.slice(0, traceDebug.MAX_DEBUG_TRACE_EVENTS),
    omittedCount: merged.length - traceDebug.MAX_DEBUG_TRACE_EVENTS,
  };
}

/**
 * 增量写入/更新人类可读原生 Markdown 双轨留档 `<dataDir>/sessions-md/<safeSessionId>.md`：
 * 受 `SEC-02` 脱敏与 `SEC-03` 单段安全路径保护，任何磁盘异常仅静默 warn 记录，绝不阻断对话回复。
 * @param rt Bots 运行时状态容器。
 * @param input 会话内存实例、机器人信息、生效工作区与渠道标记。
 */
export function writeSessionMarkdownDualLogSafe(
  rt: BotsRuntime,
  input: {
    readonly session: Session;           /** 会话内存实例 */
    readonly botId: string;              /** 机器人配置 ID */
    readonly botName: string;            /** 机器人展示名称 */
    readonly workspace: string;          /** 当前生效工作区名 */
    readonly channel: MessageChannel;    /** 会话来源渠道标记 */
    readonly updatedAt: number;          /** 最新更新毫秒时间戳 */
  },
): void {
  try {
    const mdDir = rt.ctx.resources.getRuntimeDir(markdownLog.SESSIONS_MD_SUBDIR);
    const realMdDir = fs.realpathSync(mdDir);
    const fileName = markdownLog.buildSafeSessionMdFileName(input.session.row.id);
    const targetPath = path.resolve(realMdDir, fileName);
    if (path.dirname(targetPath) !== realMdDir) {
      throw new security.SecurityError('SEC-03', 403, `Markdown 留档路径越界：${fileName}`);
    }

    const content = markdownLog.renderSessionDualTrackMarkdown({
      sessionId: input.session.row.id,
      botId: input.botId,
      botName: input.botName,
      workspace: input.workspace,
      model: input.session.row.model,
      kind: sessionCodec.normalizeSessionKind(input.session.row.kind, 'front'),
      channel: input.channel,
      state: input.session.row.state,
      reply: input.session.row.reply,
      meta: input.session.row.meta,
      messages: input.session.messages,
      updatedAt: input.updatedAt,
    });

    const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = path.join(realMdDir, `.md.tmp.${suffix}`);
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (error: unknown) {
    const safeErr = markdownLog.scrubMarkdownSecretText(sessionHelpers.getErrorSummary(error));
    console.warn(`[bots] 写入人类可读 Markdown 会话留档失败（已静默降级不阻断回复）：${safeErr}`);
  }
}

/**
 * 按当前轮次机器人与实际模型同步或清理会话扩展 meta 中的 `fallbackModels`，
 * 仅当当前 Bot 显式配置了 `fallbackModels` 且命中其主模型时才写入，避免污染无备用链会话的持久化元数据。
 * @param rt Bots 运行时状态容器。
 * @param input 会话实例、当前机器人配置、实际模型及可选已有数据库持久化快照。
 */
export function syncSessionFallbackModelsMeta(
  rt: BotsRuntime,
  input: {
    readonly session: Session;                        /** 内存会话实例 */
    readonly bot: BotConfig;                          /** 当前轮次机器人配置 */
    readonly effectiveModel: string;                  /** 本轮实际模型标识 */
    readonly existingStored?: StoredSessionRecord;    /** 可选已有数据库持久化快照 */
  },
): void {
  const configuredFallbacks = input.bot.fallbackModels;
  const shouldApplyBotFallbacks =
    configuredFallbacks !== undefined
    && configuredFallbacks.length > 0
    && input.effectiveModel === input.bot.model;
  if (shouldApplyBotFallbacks) {
    input.session.setMeta('fallbackModels', [...configuredFallbacks]);
    rt.botManagedFallbackSessions.add(input.session.row.id);
    return;
  }

  const switchedFromOtherBot =
    input.existingStored !== undefined
    && input.existingStored.botId !== input.bot.id
    && Object.hasOwn(input.session.row.meta, 'fallbackModels');
  if (rt.botManagedFallbackSessions.has(input.session.row.id) || switchedFromOtherBot) {
    delete input.session.row.meta.fallbackModels;
    rt.botManagedFallbackSessions.delete(input.session.row.id);
  }
}

/**
 * 轮次结束时解析应当持久化的工作区名称：若本轮未显式传 workspace 且工具中途新绑定了有效工作区，以 `session.getMeta('workspace')` 为准。
 * @param rt Bots 运行时状态容器。
 * @param input 会话实例、轮初工作区与是否显式覆盖标志（单对象入参 `#783`）。
 * @returns 校验后的工作区名称。
 */
export function resolvePersistedTurnWorkspace(
  rt: BotsRuntime,
  input: {
    readonly session: Session;                 /** 会话内存实例 */
    readonly fallbackWorkspace: string;        /** 轮初工作区名称 */
    readonly hasExplicitWorkspace: boolean;    /** 本轮入站是否显式传入 workspace */
  },
): string {
  if (input.hasExplicitWorkspace) return input.fallbackWorkspace;

  const liveMetaWs = input.session.getMeta('workspace');
  if (typeof liveMetaWs === 'string' && liveMetaWs.trim().length > 0) {
    const registered = rt.ctx.workspaces.getWorkspace(liveMetaWs.trim());
    if (registered !== undefined) return registered.name;
  }
  return input.fallbackWorkspace;
}
