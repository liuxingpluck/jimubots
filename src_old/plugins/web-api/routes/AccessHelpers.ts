/**
 * web-api 多租户会话访问校验与快照构造辅助模块。
 */
import type { Session } from '../../../Sessions.ts';
import * as security from '../../../utils/Security.ts';
import type { StoredSessionRecord } from '../../../types/AgentCore.ts';
import * as sessionExportMod from '../SessionExport.ts';
import * as parsers from './Parsers.ts';
import type * as routeTypes from './Types.ts';

/**
 * 校验轨迹调试模式接口访问权限：要求已核验身份，且明确拦截 `guest` 与 `worker_relay`（403 SEC-01）。
 * @param auth 当前请求鉴权上下文。
 */
export function assertTraceControlAllowed(auth: security.AuthContext): void {
  security.requireVerified(auth);
  if (auth.role === 'guest' || auth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权查看或修改事件轨迹录制设置');
  }
}

/**
 * 合并持久化记录、内存会话与异步受理记录中的元数据字典（供多租户归属与工作区校验使用）。
 * @param storedSession 可选数据库持久化会话记录。
 * @param memSession 可选内存会话实例。
 * @param asyncRun 可选异步受理记录。
 * @returns 合并后的只读会话元数据对象。
 */
export function mergeSessionMetaForAccess(
  storedSession?: StoredSessionRecord,
  memSession?: Session,
  asyncRun?: routeTypes.AsyncRunState,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...(memSession?.row.meta ?? {}),
    ...(storedSession?.meta ?? {}),
  };
  const asyncOwner = asyncRun?.owner;
  if (asyncOwner !== undefined) {
    const hasOwner =
      Object.hasOwn(merged, 'ownerUserId')
      || Object.hasOwn(merged, 'ownerUsername')
      || Object.hasOwn(merged, 'ownerRole');
    if (!hasOwner) {
      if (asyncOwner.ownerUserId !== undefined) {
        merged.ownerUserId = asyncOwner.ownerUserId;
      }
      if (asyncOwner.ownerUsername !== undefined) {
        merged.ownerUsername = asyncOwner.ownerUsername;
      }
      if (asyncOwner.ownerRole !== undefined) {
        merged.ownerRole = asyncOwner.ownerRole;
      }
    }
  }
  return merged;
}

/**
 * 从持久化记录、内存会话与异步受理记录推导目标会话所属工作区名。
 * @param storedSession 可选数据库持久化会话记录。
 * @param memSession 可选内存会话实例。
 * @param asyncRun 可选异步受理记录。
 * @param fallbackWorkspace 可选兜底工作区名。
 * @returns 工作区名或空串。
 */
export function resolveSessionWorkspace(
  storedSession?: StoredSessionRecord,
  memSession?: Session,
  asyncRun?: routeTypes.AsyncRunState,
  fallbackWorkspace?: string,
): string {
  const memWs = memSession?.getMeta<unknown>('workspace');
  if (typeof memWs === 'string' && memWs.trim().length > 0) return memWs.trim();

  if (typeof storedSession?.meta?.workspace === 'string' && storedSession.meta.workspace.trim().length > 0) {
    return storedSession.meta.workspace.trim();
  }
  if (storedSession !== undefined && storedSession.workspace.trim().length > 0) {
    return storedSession.workspace.trim();
  }
  if (asyncRun !== undefined && asyncRun.workspace.trim().length > 0) {
    return asyncRun.workspace.trim();
  }
  return (fallbackWorkspace ?? '').trim();
}

/**
 * 执行统一 P0-1 Fail-Closed 多租户会话访问校验（复用 `SessionExport.assertSessionAccessAllowed`）。
 * @param input 鉴权上下文、会话 ID 与可选持久化/内存/异步记录（`#783` 单对象入参）。
 */
export function assertTenantSessionAccess(input: {
  readonly auth: security.AuthContext;               /** 当前请求的 SEC-01 鉴权上下文 */
  readonly sessionId: string;                        /** 目标会话主键 ID */
  readonly storedSession?: StoredSessionRecord;      /** 可选持久化会话记录 */
  readonly memSession?: Session;                     /** 可选内存会话实例 */
  readonly asyncRun?: routeTypes.AsyncRunState;      /** 可选异步受理追踪记录 */
  readonly fallbackWorkspace?: string;               /** 可选兜底工作区名称 */
}): void {
  const mergedMeta = mergeSessionMetaForAccess(input.storedSession, input.memSession, input.asyncRun);
  const workspace = resolveSessionWorkspace(
    input.storedSession,
    input.memSession,
    input.asyncRun,
    input.fallbackWorkspace,
  );
  sessionExportMod.assertSessionAccessAllowed({
    auth: input.auth,
    sessionId: input.sessionId,
    storedKind: input.storedSession?.kind,
    memKind: input.memSession?.row.kind,
    asyncKind: input.asyncRun?.kind,
    workspace,
    sessionMeta: mergedMeta,
  });
}

/**
 * 以布尔方式判定目标会话对当前鉴权上下文是否可见（供 `GET /api/sessions` 列表过滤使用）。
 * @param input 鉴权上下文、会话 ID 与可选持久化/内存/异步记录。
 * @returns 可见返回 true。
 */
export function isTenantSessionVisible(input: {
  readonly auth: security.AuthContext;               /** 当前请求的 SEC-01 鉴权上下文 */
  readonly sessionId: string;                        /** 目标会话主键 ID */
  readonly storedSession?: StoredSessionRecord;      /** 可选持久化会话记录 */
  readonly memSession?: Session;                     /** 可选内存会话实例 */
  readonly asyncRun?: routeTypes.AsyncRunState;      /** 可选异步受理追踪记录 */
}): boolean {
  try {
    assertTenantSessionAccess(input);
    return true;
  } catch {
    return false;
  }
}

/**
 * 汇总异步受理记录、内存会话与数据库持久化快照，构造标准化的 `session` 与 `done` 事件载荷。
 * @param input 会话 ID、异步运行态映射表与可选内存/持久化记录。
 * @returns 汇总后的状态文本、session 载荷与 done 载荷。
 */
export function buildSessionSnapshot(input: {
  readonly sessionId: string;                                           /** 目标会话 ID */
  readonly asyncRuns: ReadonlyMap<string, routeTypes.AsyncRunState>;    /** 异步运行状态表 */
  readonly memSession: Session | undefined;                             /** 可选内存 Session 实例 */
  readonly storedSession?: StoredSessionRecord;                         /** 可选数据库持久化会话记录 */
}): {
  readonly state: string;                                            /** 当前综合状态 */
  readonly sessionPayload: routeTypes.SseSessionEventPayload;        /** event: session 载荷 */
  readonly donePayload: routeTypes.SseDoneEventPayload;              /** event: done 载荷 */
} {
  const { sessionId, asyncRuns, memSession, storedSession } = input;
  const asyncRun = asyncRuns.get(sessionId);
  let state = 'idle';
  if (storedSession !== undefined) {
    state = storedSession.state;
  }
  if (memSession !== undefined && (memSession.row.state !== 'idle' || storedSession === undefined)) {
    state = memSession.row.state;
  }
  if (storedSession?.state === 'running' && memSession?.row.state === 'idle') {
    state = 'running';
  }
  if (asyncRun !== undefined) {
    state = asyncRun.status;
    if (asyncRun.activeCount > 0) {
      state = 'running';
    }
  }
  if (asyncRun !== undefined && asyncRun.activeCount === 0 && asyncRun.lastResult !== undefined) {
    state = asyncRun.lastResult.status;
  }

  let steps = storedSession?.steps ?? 0;
  if (memSession !== undefined) {
    steps = memSession.row.steps;
  }
  if (asyncRun?.lastResult !== undefined) {
    steps = asyncRun.lastResult.steps;
  }

  let reply = storedSession?.reply ?? '';
  if (memSession !== undefined && memSession.row.reply.length > 0) {
    reply = memSession.row.reply;
  }
  if (asyncRun?.lastResult !== undefined) {
    reply = asyncRun.lastResult.reply;
  }
  if (reply.length === 0 && asyncRun?.lastError !== undefined) {
    reply = asyncRun.lastError;
  }

  const botId = asyncRun?.botId ?? storedSession?.botId;
  const botName = asyncRun?.botName ?? storedSession?.botName;
  const model = memSession?.row.model ?? storedSession?.model;
  const kind = memSession?.row.kind ?? asyncRun?.kind ?? storedSession?.kind;
  const relayPending = parsers.readRelayPendingFromSessions(memSession, storedSession) ?? null;
  const updatedAt = asyncRun?.updatedAt ?? storedSession?.updatedAt ?? Date.now();
  const sessionPayload: routeTypes.SseSessionEventPayload = {
    sessionId,
    state,
    status: state,
    botId,
    botName,
    steps,
    reply,
    model,
    kind,
    relayPending,
    updatedAt,
  };
  const donePayload: routeTypes.SseDoneEventPayload = {
    ok: state === 'done',
    sessionId,
    state,
    status: state,
    botId,
    botName,
    steps,
    reply,
    messageId: asyncRun?.lastResult?.messageId,
    turnNodeId: asyncRun?.lastResult?.turnNodeId,
    relayPending,
    error: asyncRun?.lastError,
    updatedAt,
  };
  return { state, sessionPayload, donePayload };
}

/**
 * 汇总持久化记录、内存会话与后台异步受理状态，构建供会话导出模块消费的标准快照。
 * @param input 会话 ID 及可选持久化/内存/异步记录（`#783` 单对象入参）。
 * @returns 归一化后的 ExportableSessionSnapshot。
 */
export function buildExportableSessionSnapshot(input: {
  readonly sessionId: string;                      /** 目标会话主键 ID */
  readonly storedSession?: StoredSessionRecord;    /** 可选数据库持久化会话记录 */
  readonly memSession?: Session;                   /** 可选内存会话实例 */
  readonly asyncRun?: routeTypes.AsyncRunState;    /** 可选异步受理追踪记录 */
}): sessionExportMod.ExportableSessionSnapshot {
  const { sessionId, storedSession, memSession, asyncRun } = input;
  const nowTs = Date.now();
  if (storedSession !== undefined) {
    let mergedMeta = storedSession.meta;
    if (memSession !== undefined) {
      mergedMeta = { ...memSession.row.meta, ...storedSession.meta };
    }
    let effectiveTranscript = storedSession.transcript;
    if (memSession !== undefined && memSession.messages.length > storedSession.transcript.length) {
      effectiveTranscript = memSession.messages;
    }
    let effectiveState = storedSession.state;
    if (memSession?.row.state === 'running' || (asyncRun !== undefined && asyncRun.activeCount > 0)) {
      effectiveState = 'running';
    }
    return {
      id: storedSession.id,
      botId: storedSession.botId,
      botName: storedSession.botName,
      workspace: storedSession.workspace,
      model: storedSession.model,
      state: effectiveState,
      kind: storedSession.kind,
      channel: storedSession.channel,
      steps: memSession?.row.steps ?? storedSession.steps,
      reply: storedSession.reply,
      transcript: effectiveTranscript,
      meta: mergedMeta,
      createdAt: storedSession.createdAt,
      updatedAt: storedSession.updatedAt,
    };
  }

  const memMeta: Record<string, unknown> = { ...(memSession?.row.meta ?? {}) };
  const asyncOwner = asyncRun?.owner;
  if (asyncOwner !== undefined) {
    const hasOwnerInMem =
      Object.hasOwn(memMeta, 'ownerUserId')
      || Object.hasOwn(memMeta, 'ownerUsername')
      || Object.hasOwn(memMeta, 'ownerRole');
    if (!hasOwnerInMem) {
      if (asyncOwner.ownerUserId !== undefined) {
        memMeta.ownerUserId = asyncOwner.ownerUserId;
      }
      if (asyncOwner.ownerUsername !== undefined) {
        memMeta.ownerUsername = asyncOwner.ownerUsername;
      }
      if (asyncOwner.ownerRole !== undefined) {
        memMeta.ownerRole = asyncOwner.ownerRole;
      }
    }
  }
  let resolvedWorkspace = asyncRun?.workspace ?? 'default';
  if (typeof memMeta.workspace === 'string' && memMeta.workspace.trim().length > 0) {
    resolvedWorkspace = memMeta.workspace.trim();
  }
  let resolvedBotId = asyncRun?.botId ?? '';
  if (resolvedBotId.length === 0 && typeof memMeta.botId === 'string') {
    resolvedBotId = memMeta.botId.trim();
  }
  let resolvedBotName = asyncRun?.botName ?? '';
  if (resolvedBotName.length === 0 && typeof memMeta.botName === 'string') {
    resolvedBotName = memMeta.botName.trim();
  }
  if (resolvedBotName.length === 0) {
    resolvedBotName = resolvedBotId || '助手';
  }

  return {
    id: sessionId,
    botId: resolvedBotId,
    botName: resolvedBotName,
    workspace: resolvedWorkspace,
    model: memSession?.row.model ?? '',
    state: memSession?.row.state ?? asyncRun?.status ?? 'idle',
    kind: memSession?.row.kind ?? asyncRun?.kind ?? 'front',
    channel: asyncRun?.channel ?? 'http',
    steps: memSession?.row.steps ?? asyncRun?.lastResult?.steps ?? 0,
    reply: memSession?.row.reply ?? asyncRun?.lastResult?.reply ?? asyncRun?.lastError ?? '',
    transcript: memSession?.messages ?? [],
    meta: memMeta,
    createdAt: asyncRun?.createdAt ?? nowTs,
    updatedAt: asyncRun?.updatedAt ?? nowTs,
  };
}
