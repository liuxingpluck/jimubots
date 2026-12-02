/**
 * Bots 访问边界控制、工作区绑定与单会话录制开关模块（归属 `agent-core/bots` L6 层）：
 * 负责调用者归属与工作区白名单纵深防御校验、运行时工作区持久化绑定及单会话 `traceEnabled` 开关更新。
 */
import type { Session } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as security from '../../../utils/Security.ts';
import type { TraceService } from '../../trace/index.ts';
import * as schema from '../BotsSchema.ts';
import * as persist from './Persist.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';
import * as store from './Store.ts';
import type {
  BindSessionWorkspaceInput,
  SetSessionTraceEnabledInput,
  SetSessionTraceEnabledResult,
  StoredSessionRecord,
} from './Types.ts';

/**
 * 校验调用者（`actor`）在服务层发起或续聊时的会话归属与授权工作区白名单边界（P0-1 纵深防御）。
 * @param rt Bots 运行时状态容器。
 * @param params 包含调用者上下文、会话 ID、目标工作区及已存在会话快照的内部参数对象。
 */
export function assertActorReceiveMessageAllowed(
  rt: BotsRuntime,
  params: {
    readonly actor: security.AuthContext;              /** 服务端鉴权上下文 */
    readonly sessionId: string;                        /** 目标会话唯一 ID */
    readonly workspace: string;                        /** 目标工作区名称 */
    readonly existingSession?: StoredSessionRecord;    /** 可选数据库持久化会话记录 */
    readonly memSession?: Session;                     /** 可选内存会话实例 */
  },
): void {
  security.requireVerified(params.actor);
  if (params.actor.role === 'boss_admin') return;

  if (channelHelpers.isPeerSessionId(params.sessionId)) {
    throw new security.SecurityError('SEC-01', 403, '仅管理员可访问或插话 Mode A 友机隔离会话');
  }

  if (params.actor.role !== 'member' && params.actor.role !== 'guest') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权发起或续聊会话');
  }

  const allowedWs = params.actor.allowedWorkspaces;
  if (allowedWs !== undefined && allowedWs.length > 0 && !allowedWs.includes(params.workspace)) {
    throw new security.SecurityError('SEC-01', 403, `当前账号无权在未授权工作区执行对话：${params.workspace}`);
  }

  if (params.existingSession !== undefined || params.memSession !== undefined) {
    const mergedMeta: Record<string, unknown> = {
      ...(params.memSession?.row.meta ?? {}),
      ...(params.existingSession?.meta ?? {}),
    };
    let ownerRole = '';
    if (typeof mergedMeta.ownerRole === 'string') {
      ownerRole = mergedMeta.ownerRole.trim();
    }
    if (ownerRole === 'boss_admin') {
      throw new security.SecurityError('SEC-01', 403, '当前账号无权续聊管理员会话');
    }

    let authUserId = '';
    if (typeof params.actor.userId === 'string') {
      authUserId = params.actor.userId.trim();
    }
    let ownerUserId = '';
    if (typeof mergedMeta.ownerUserId === 'string') {
      ownerUserId = mergedMeta.ownerUserId.trim();
    }
    if (params.actor.role === 'guest') {
      if (authUserId.length === 0 || ownerUserId.length === 0 || ownerUserId !== authUserId) {
        throw new security.SecurityError('SEC-01', 403, '访客账号仅可续聊本人归属的会话');
      }
    }
    if (params.actor.role === 'member' && ownerUserId.length > 0) {
      if (authUserId.length === 0 || ownerUserId !== authUserId) {
        throw new security.SecurityError('SEC-01', 403, '当前成员无权续聊其他用户的会话');
      }
    }

    let sessionWs = '';
    if (typeof mergedMeta.workspace === 'string' && mergedMeta.workspace.trim().length > 0) {
      sessionWs = mergedMeta.workspace.trim();
    }
    if (sessionWs.length === 0 && params.existingSession !== undefined) {
      sessionWs = params.existingSession.workspace.trim();
    }
    if (allowedWs !== undefined && allowedWs.length > 0 && sessionWs.length > 0 && !allowedWs.includes(sessionWs)) {
      throw new security.SecurityError('SEC-01', 403, `当前账号无权续聊未授权工作区下的会话：${sessionWs}`);
    }
  }

  //G P0-1 TOCTOU 修复：仅在全部归属与工作区校验全部通过后，再向有界 LRU 字典登记会话白名单边界。
  if (allowedWs !== undefined && allowedWs.length > 0) {
    store.recordSessionAllowedWorkspaces(rt, params.sessionId, allowedWs);
  }
}

/**
 * 绑定并持久化会话的活跃工作区名称（供 `create_workspace` / `use_workspace` 在工具执行期直接调用，严禁再次竞争 `sessionQueue` 防死锁）。
 * 若当前会话绑定了非管理员账号的 `allowedWorkspaces` 授权边界，严禁越界切换至未授权工作区（P0-1）。
 * @param rt Bots 运行时状态容器。
 * @param input 会话 ID 与已登记工作区名称（单对象入参 `#783`）。
 */
export async function bindSessionWorkspace(rt: BotsRuntime, input: BindSessionWorkspaceInput): Promise<void> {
  const cleanSessionId = input.sessionId.trim();
  const cleanWorkspace = input.workspace.trim();
  if (cleanSessionId.length === 0 || cleanWorkspace.length === 0) return;

  const wsInfo = rt.ctx.workspaces.getWorkspace(cleanWorkspace);
  if (wsInfo === undefined) {
    throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWorkspace}`);
  }

  const cached = rt.ctx.sessions.get(cleanSessionId);
  const stored = await store.getSession(rt, cleanSessionId);

  //G P0-1 工作区边界守卫：非管理员受限会话不可通过 use_workspace / create_workspace 逃出 allowedWorkspaces。
  let allowedBoundary = rt.sessionAllowedWorkspaces.get(cleanSessionId);
  if (allowedBoundary === undefined) {
    const rawMetaAllowed: unknown =
      cached?.getMeta<unknown>('ownerAllowedWorkspaces') ?? stored?.meta?.ownerAllowedWorkspaces;
    if (Array.isArray(rawMetaAllowed)) {
      const cleanedBoundary = rawMetaAllowed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
      if (cleanedBoundary.length > 0) {
        allowedBoundary = cleanedBoundary;
      }
    }
  }
  if (allowedBoundary !== undefined && allowedBoundary.length > 0 && !allowedBoundary.includes(wsInfo.name)) {
    throw new security.SecurityError(
      'SEC-01',
      403,
      `当前会话归属账号无权切换至未授权工作区：${wsInfo.name}`,
    );
  }

  if (cached !== undefined) {
    cached.setMeta('workspace', wsInfo.name);
  }

  if (stored === undefined) return;

  const nextMeta = sessionCodec.cloneSafeMeta(stored.meta);
  nextMeta.workspace = wsInfo.name;
  await rt.ctx.db.updateWhere(
    schema.botSessionsTable,
    {
      workspace: wsInfo.name,
      metaJson: JSON.stringify(nextMeta),
      updatedAt: Date.now(),
    },
    { id: cleanSessionId },
  );
}

/**
 * 登记异步首轮尚未建库前收到的单会话调试录制状态，待会话实例化时立即合并注入。
 * @param rt Bots 运行时状态容器。
 * @param input 目标会话 ID 与启用开关对象（`#783`）。
 */
export function setPendingTraceEnabled(rt: BotsRuntime, input: SetSessionTraceEnabledInput): void {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) return;

  rt.pendingTraceEnabled.set(cleanSessionId, input.enabled);
}

/**
 * 即时切换并持久化单会话 `session.meta.traceEnabled`（支持前台与后台会话，零 DB 迁移 `#762`）。
 * 不抢占长耗时 `sessionQueue`，直接事务合并更新 `meta_json` 并同步 `trace` 服务缓存。
 * @param rt Bots 运行时状态容器。
 * @param input 会话 ID 与目标开关布尔值（`#783`）。
 * @returns 会话是否存在与最新生效开关状态。
 */
export async function setSessionTraceEnabled(
  rt: BotsRuntime,
  input: SetSessionTraceEnabledInput,
): Promise<SetSessionTraceEnabledResult> {
  const cleanSessionId = input.sessionId.trim();
  if (cleanSessionId.length === 0) {
    throw new Error('setSessionTraceEnabled 要求非空 sessionId');
  }

  let found = false;
  const memSession = rt.ctx.sessions.get(cleanSessionId);
  if (memSession !== undefined) {
    found = true;
    memSession.setMeta('traceEnabled', input.enabled);
    persist.recordLatestTraceToggle(rt, cleanSessionId, input.enabled);
  }

  const dbUpdated = await rt.ctx.db.transaction(async (tx) => {
    const storedRow = await tx.findOne(schema.botSessionsTable, { id: cleanSessionId });
    if (storedRow === undefined) return false;

    persist.recordLatestTraceToggle(rt, cleanSessionId, input.enabled);
    const mergedMeta = sessionCodec.parseJsonObject(storedRow.metaJson);
    mergedMeta.traceEnabled = input.enabled;
    await tx.updateWhere(
      schema.botSessionsTable,
      {
        metaJson: JSON.stringify(mergedMeta),
        updatedAt: Date.now(),
      },
      { id: cleanSessionId },
    );
    return true;
  });

  if (dbUpdated) {
    found = true;
  }
  if (found) {
    rt.pendingTraceEnabled.delete(cleanSessionId);
    const traceService: TraceService | undefined = rt.ctx.get('trace');
    traceService?.setSessionTraceEnabled({ sessionId: cleanSessionId, enabled: input.enabled });
  }
  return {
    found,
    enabled: input.enabled,
  };
}
