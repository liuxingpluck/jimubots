/**
 * web-api 请求入参校验、权限预检与共享纯解析辅助函数。
 */
import type { Session, SessionState } from '../../../Sessions.ts';
import * as channelHelpers from '../../../utils/ChannelHelpers.ts';
import * as checks from '../../../utils/Checks.ts';
import * as configIO from '../../../utils/ConfigIO.ts';
import * as security from '../../../utils/Security.ts';
import type {
  BotSessionKind,
  ChatAttachment,
  RelayPendingMeta,
  SessionOwnerMeta,
  StoredSessionRecord,
  ThinkingEffort,
} from '../../../types/AgentCore.ts';
import type { PersistedActor } from '../../agent-core/BotIngressTypes.ts';
import * as routeTypes from './Types.ts';

/** POST /api/peer/message 唯一允许的入参白名单键名集合。 */
const ALLOWED_PEER_MESSAGE_KEYS = new Set(['botId', 'channel', 'accountId', 'peerId', 'text', 'model']);

/**
 * 从异常对象提取安全可读的错误文本。
 * @param error 捕获的异常。
 * @returns 错误详情字符串。
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;

  return String(error);
}

/**
 * 解析插件配置中的 SSE 心跳间隔毫秒数（缺省使用 15000ms）。
 * @param rawConfig 插件挂载配置。
 * @returns 合法的心跳间隔毫秒数。
 */
export function parseSseHeartbeatMs(rawConfig: unknown): number {
  if (checks.isRecord(rawConfig)) {
    const rawInterval = rawConfig.sseHeartbeatMs ?? rawConfig.sse_heartbeat_ms;
    if (typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 20) {
      return Math.floor(rawInterval);
    }
  }
  return routeTypes.DEFAULT_SSE_HEARTBEAT_MS;
}

/**
 * 严格校验并提取 POST /api/peer/message 入参 `{ botId, channel, accountId, peerId, text, model? }`，
 * 拒绝任何 sessionId/workspace/tools/attachments/systemPrompt 等越权覆盖字段。
 * @param rawBody Fastify 请求体。
 * @returns 校验通过的访客消息载荷或可读 400 错误提示。
 */
export function parsePeerMessageBody(
  rawBody: unknown,
):
  | { readonly ok: true; readonly value: routeTypes.ParsedPeerMessageBody }
  | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawBody)) return { ok: false, error: '请求体必须为 JSON 对象' };

  for (const rawKey of Object.keys(rawBody)) {
    if (!ALLOWED_PEER_MESSAGE_KEYS.has(rawKey)) {
      return { ok: false, error: `PeerApi 禁止传入未授权或越权控制字段：${rawKey}` };
    }
  }

  const fieldSpecs: Array<{ readonly key: 'botId' | 'channel' | 'accountId' | 'peerId'; readonly label: string }> = [
    { key: 'botId', label: 'botId' },
    { key: 'channel', label: 'channel' },
    { key: 'accountId', label: 'accountId' },
    { key: 'peerId', label: 'peerId' },
  ];
  const parsedIds: Record<string, string> = {};
  for (const spec of fieldSpecs) {
    const rawVal = rawBody[spec.key];
    if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
      return { ok: false, error: `缺少非空标识字段 ${spec.label}` };
    }
    const cleanVal = rawVal.trim();
    if (cleanVal.length > 128 || /[\0\r\n/\\]/u.test(cleanVal)) {
      return { ok: false, error: `标识字段 ${spec.label} 长度超限或包含非法控制字符/路径分隔符` };
    }
    parsedIds[spec.key] = cleanVal;
  }

  if (typeof rawBody.text !== 'string' || rawBody.text.trim().length === 0) {
    return { ok: false, error: '缺少非空纯文本消息字段 text' };
  }
  const cleanText = rawBody.text.trim();
  if (cleanText.length > 4000) return { ok: false, error: '访客消息正文 text 超出 4000 字符上限' };

  let model: string | undefined;
  if (rawBody.model !== undefined && rawBody.model !== null && rawBody.model !== '') {
    try {
      model = channelHelpers.normalizeModelOverride(rawBody.model);
    } catch (error: unknown) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  return {
    ok: true,
    value: {
      botId: parsedIds.botId,
      channel: parsedIds.channel,
      accountId: parsedIds.accountId,
      peerId: parsedIds.peerId,
      text: cleanText,
      model,
    },
  };
}

/**
 * 校验并提取 POST /api/message 与 POST /api/message/async 共用入参字段。
 * @param rawBody Fastify 请求体。
 * @returns 校验通过的载荷或可读 400 错误提示。
 */
export function parseMessageBody(
  rawBody: unknown,
):
  | { readonly ok: true; readonly value: routeTypes.ParsedMessageBody }
  | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawBody)) return { ok: false, error: '请求体必须为 JSON 对象' };

  let attachments: readonly ChatAttachment[] | undefined;
  if (rawBody.attachments !== undefined && rawBody.attachments !== null) {
    try {
      const normalizedAttachments = channelHelpers.normalizeChatAttachments(rawBody.attachments);
      if (normalizedAttachments.length > 0) {
        attachments = normalizedAttachments;
      }
    } catch (error: unknown) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  let text = '';
  if (rawBody.text !== undefined && rawBody.text !== null) {
    if (typeof rawBody.text !== 'string') return { ok: false, error: '缺少非空字段 text' };

    text = rawBody.text;
  }
  if (text.trim().length === 0 && (attachments === undefined || attachments.length === 0)) {
    return { ok: false, error: '缺少非空字段 text' };
  }

  let bot: string | undefined;
  if (typeof rawBody.bot === 'string') {
    bot = rawBody.bot;
  }
  let from: string | undefined;
  if (typeof rawBody.from === 'string') {
    const normalizedFrom = rawBody.from.trim().toLowerCase();
    //G R-01：严禁 HTTP 客户端通过伪造内部保留来源前缀（peer:/feishu:/subsession:）绕过 A1 隔离门禁。
    if (
      normalizedFrom === 'peer'
      || normalizedFrom.startsWith('peer:')
      || normalizedFrom === 'feishu'
      || normalizedFrom.startsWith('feishu:')
      || normalizedFrom === 'subsession'
      || normalizedFrom.startsWith('subsession:')
    ) {
      return { ok: false, error: 'HTTP 入口禁止伪造内部保留来源前缀（peer:/feishu:/subsession:）' };
    }
    from = rawBody.from;
  }
  let workspace: string | undefined;
  if (typeof rawBody.workspace === 'string') {
    workspace = rawBody.workspace;
  }
  let sessionId: string | undefined;
  if (typeof rawBody.sessionId === 'string') {
    sessionId = rawBody.sessionId;
  }
  let taskId: string | undefined;
  if (typeof rawBody.taskId === 'string') {
    taskId = rawBody.taskId;
  }

  let model: string | undefined;
  if (rawBody.model !== undefined && rawBody.model !== null && rawBody.model !== '') {
    try {
      model = channelHelpers.normalizeModelOverride(rawBody.model);
    } catch (error: unknown) {
      return { ok: false, error: getErrorMessage(error) };
    }
  }

  let kind: BotSessionKind | undefined;
  if (rawBody.kind !== undefined && rawBody.kind !== null && rawBody.kind !== '') {
    if (rawBody.kind !== 'front' && rawBody.kind !== 'background') {
      return { ok: false, error: '非法的会话类型 kind（仅支持 front | background）' };
    }
    kind = rawBody.kind;
  }

  let thinkingEffort: ThinkingEffort | undefined;
  if (rawBody.thinkingEffort !== undefined && rawBody.thinkingEffort !== null && rawBody.thinkingEffort !== '') {
    if (typeof rawBody.thinkingEffort !== 'string') {
      return { ok: false, error: '非法的思考强度 thinkingEffort' };
    }
    const normalizedEffort = rawBody.thinkingEffort.trim().toLowerCase();
    if (normalizedEffort.length > 0) {
      if (!Object.hasOwn(routeTypes.THINKING_EFFORT_MAP, normalizedEffort)) {
        return { ok: false, error: `非法的思考强度 thinkingEffort：${rawBody.thinkingEffort}` };
      }
      thinkingEffort = routeTypes.THINKING_EFFORT_MAP[normalizedEffort];
    }
  }

  let debug: boolean | undefined;
  if (rawBody.debug !== undefined && rawBody.debug !== null) {
    if (typeof rawBody.debug !== 'boolean') return { ok: false, error: '参数 debug 必须为布尔值' };

    debug = rawBody.debug;
  }

  let traceEnabled: boolean | undefined;
  if (rawBody.traceEnabled !== undefined && rawBody.traceEnabled !== null) {
    if (typeof rawBody.traceEnabled !== 'boolean') {
      return { ok: false, error: '参数 traceEnabled 必须为布尔值' };
    }
    traceEnabled = rawBody.traceEnabled;
  }

  let clientMsgId: string | undefined;
  if (rawBody.clientMsgId !== undefined && rawBody.clientMsgId !== null && rawBody.clientMsgId !== '') {
    if (typeof rawBody.clientMsgId !== 'string') {
      return { ok: false, error: '参数 clientMsgId 必须为字符串' };
    }
    const cleanClientMsgId = rawBody.clientMsgId.trim();
    if (cleanClientMsgId.length > 0) {
      if (!/^[A-Za-z0-9_-]{1,64}$/u.test(cleanClientMsgId)) {
        return { ok: false, error: '参数 clientMsgId 须为 1-64 位字母、数字、下划线或短横线' };
      }
      clientMsgId = cleanClientMsgId;
    }
  }

  return {
    ok: true,
    value: {
      text,               /** 原始消息正文（携带附件时可为空串） */
      bot,                /** 可选目标机器人 */
      from,               /** 可选发送方 */
      workspace,          /** 可选工作区 */
      sessionId,          /** 可选会话 ID */
      kind,               /** 可选会话类型 */
      taskId,             /** 可选任务 ID */
      thinkingEffort,     /** 可选思考强度 */
      model,              /** 可选单轮模型覆盖标识 */
      attachments,        /** 可选图片或文本文件附件列表 */
      debug,              /** 可选单轮开启全链路事件轨迹调试录制 */
      traceEnabled,       /** 可选新建会话时直接持久化开启本会话调试录制 */
      clientMsgId,        /** 可选客户端幂等消息 ID */
    },
  };
}

/**
 * 严格依据服务端已核验的 `requestAuth` 生成只读会话归属元信息（绝不采信请求体字段）。
 * 本机无账号免令牌回环（`local_loopback`）不额外注入 meta 键以保持既有无主回环元数据契约（导出层 Fail-Closed 天然拦截 member）。
 * @param auth 当前请求的 SEC-01 鉴权上下文。
 * @returns 只读会话归属元信息对象或 undefined。
 */
export function buildSessionOwnerFromAuth(auth: security.AuthContext): SessionOwnerMeta | undefined {
  let ownerUserId: string | undefined;
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) {
    ownerUserId = auth.userId.trim();
  }
  let ownerUsername: string | undefined;
  if (typeof auth.username === 'string' && auth.username.trim().length > 0) {
    ownerUsername = auth.username.trim();
  }
  if (auth.reason === 'local_loopback' && ownerUserId === undefined && ownerUsername === undefined) {
    return undefined;
  }
  return {
    ...(ownerUserId !== undefined && { ownerUserId }),
    ...(ownerUsername !== undefined && { ownerUsername }),
    ownerRole: auth.role,
  };
}

/**
 * 将已核验 HTTP 鉴权上下文投影为不含令牌的最小可持久化队列鉴权对象。
 * @param auth 服务端核验后的 AuthContext。
 * @returns 最小鉴权投影或 undefined。
 */
export function buildPersistedQueueActor(auth: security.AuthContext): PersistedActor | undefined {
  if (!auth.verified) return undefined;

  return {
    verified: true,
    isLocal: auth.isLocal,
    role: auth.role,
    ...(auth.userId !== undefined && { userId: auth.userId }),
    ...(auth.username !== undefined && { username: auth.username }),
    ...(auth.allowedWorkspaces !== undefined && { allowedWorkspaces: [...auth.allowedWorkspaces] }),
  };
}

/**
 * 校验并提取 GET /api/sessions 查询参数（支持 ?botId=&workspace=&kind=&limit=100）。
 * @param rawQuery Fastify 请求 query 对象。
 * @returns 校验通过的查询条件或可读 400 错误提示。
 */
export function parseSessionsListQuery(
  rawQuery: unknown,
):
  | { readonly ok: true; readonly value: routeTypes.ParsedSessionsListQuery }
  | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawQuery)) {
    return { ok: true, value: { limit: routeTypes.DEFAULT_SESSIONS_LIST_LIMIT } };
  }

  let botId: string | undefined;
  if (typeof rawQuery.botId === 'string' && rawQuery.botId.trim().length > 0) {
    botId = rawQuery.botId.trim();
  }

  let workspace: string | undefined;
  if (typeof rawQuery.workspace === 'string' && rawQuery.workspace.trim().length > 0) {
    workspace = rawQuery.workspace.trim();
  }

  let kind: BotSessionKind | undefined;
  if (typeof rawQuery.kind === 'string' && rawQuery.kind.trim().length > 0) {
    const cleanKind = rawQuery.kind.trim();
    if (cleanKind !== 'front' && cleanKind !== 'background' && cleanKind !== 'guest') {
      return { ok: false, error: '非法的会话类型 kind（仅支持 front | background | guest）' };
    }
    kind = cleanKind;
  }

  let limit = routeTypes.DEFAULT_SESSIONS_LIST_LIMIT;
  if (rawQuery.limit !== undefined && rawQuery.limit !== '') {
    if (typeof rawQuery.limit !== 'string' || !routeTypes.NON_NEGATIVE_INT_RE.test(rawQuery.limit.trim())) {
      return { ok: false, error: 'limit 必须为正整数' };
    }
    const parsedLimit = Number(rawQuery.limit.trim());
    if (
      !Number.isSafeInteger(parsedLimit)
      || parsedLimit < 1
      || parsedLimit > routeTypes.MAX_SESSIONS_LIST_LIMIT
    ) {
      return { ok: false, error: `limit 必须为 1~${String(routeTypes.MAX_SESSIONS_LIST_LIMIT)} 的整数` };
    }
    limit = parsedLimit;
  }

  return {
    ok: true,
    value: {
      botId,        /** 可选机器人 ID 过滤 */
      workspace,    /** 可选工作区名称过滤 */
      kind,         /** 可选会话类型过滤 */
      limit,        /** 返回条数上限 */
    },
  };
}

/**
 * 从 Cordis `internal/dispatch` 事件参数数组中尽力提取关联的 `sessionId`。
 * @param args Cordis 事件原始参数列表。
 * @returns 关联会话 ID；无关联返回 undefined。
 */
export function extractSessionIdFromArgs(args: readonly unknown[]): string | undefined {
  for (const arg of args) {
    if (!checks.isRecord(arg)) {
      continue;
    }
    if (checks.isRecord(arg.row) && typeof arg.row.id === 'string' && arg.row.id.trim().length > 0) {
      return arg.row.id.trim();
    }
    if (checks.isRecord(arg.session) && checks.isRecord(arg.session.row) && typeof arg.session.row.id === 'string') {
      const nestedId = arg.session.row.id.trim();
      if (nestedId.length > 0) return nestedId;
    }
    if (typeof arg.sessionId === 'string' && arg.sessionId.trim().length > 0) {
      return arg.sessionId.trim();
    }
    if (typeof arg.session === 'string' && arg.session.trim().length > 0) return arg.session.trim();
  }
  return undefined;
}

/**
 * 从可选内存 Session 与数据库会话快照中提取外部 Relay AI 转发挂起态元信息（仅含非空 workerId 时有效）。
 * @param memSession 可选内存 Session 实例。
 * @param storedSession 可选数据库持久化会话记录。
 * @returns 有效 RelayPendingMeta 或 undefined。
 */
export function readRelayPendingFromSessions(
  memSession: Session | undefined,
  storedSession: StoredSessionRecord | undefined,
): RelayPendingMeta | undefined {
  const memVal = memSession?.getMeta<unknown>('relayPending');
  if (checks.isRecord(memVal) && typeof memVal.workerId === 'string' && memVal.workerId.trim().length > 0) {
    return memVal as unknown as RelayPendingMeta;
  }

  const storedVal = storedSession?.meta?.relayPending;
  if (storedVal !== undefined && typeof storedVal.workerId === 'string' && storedVal.workerId.trim().length > 0) {
    return storedVal;
  }
  return undefined;
}

/**
 * 规整状态字符串为终态或运行态。
 * @param rawStatus 原始状态文本。
 * @returns 合法的 SessionState。
 */
export function toNormalizedState(rawStatus: string): SessionState {
  if (rawStatus === 'running' || rawStatus === 'done' || rawStatus === 'stopped' || rawStatus === 'failed') {
    return rawStatus;
  }
  return 'idle';
}

/**
 * 判断单个 server 令牌字段是否发生真实变化（在原子写盘分支中保留非空旧令牌的 `"***"` 掩码不算变更）。
 * @param prevToken 旧配置中的令牌值。
 * @param nextToken 待检验配置中的令牌值。
 * @param allowMaskedPlaceholder 是否允许复用 `"***"` 掩码占位符。
 * @returns 发生真实变化返回 true。
 */
function isServerTokenChanged(prevToken: string, nextToken: string, allowMaskedPlaceholder: boolean): boolean {
  if (allowMaskedPlaceholder && prevToken.length > 0 && nextToken === '***') return false;

  return prevToken !== nextToken;
}

/**
 * 判断两份配置快照的 server 段是否发生变化（用于 SEC-02 限制仅本机可改 server 段）。
 * @param prev 旧配置快照。
 * @param next 新配置快照。
 * @param allowMaskedPlaceholder 是否允许 `"***"` 掩码占位符（仅原子写盘回填场景为 true）。
 * @returns server 监听地址、端口或任一鉴权令牌变更返回 true。
 */
function hasServerSectionChanged(
  prev: checks.JimuConfig,
  next: checks.JimuConfig,
  allowMaskedPlaceholder: boolean,
): boolean {
  //M 只要监听地址、端口、主令牌或外部协同令牌任一真实改变，即判定为修改了 server 敏感段。
  if (prev.server.host !== next.server.host) return true;
  if (prev.server.port !== next.server.port) return true;

  if (isServerTokenChanged(prev.server.token, next.server.token, allowMaskedPlaceholder)) {
    return true;
  }

  return isServerTokenChanged(prev.server.workerToken, next.server.workerToken, allowMaskedPlaceholder);
}

/**
 * 预校验配置更新权限与工作区路径合法性（远端请求禁止配置绝对路径或盘符工作区）。
 * @param auth 请求鉴权上下文。
 * @param current 当前内存中的生效配置。
 * @param preview 待应用的配置预览。
 * @param allowMaskedPlaceholder 是否处于允许回填 `"***"` 掩码的写盘场景。
 */
export function assertReloadAllowed(
  auth: security.AuthContext,
  current: checks.JimuConfig,
  preview: checks.JimuConfig,
  allowMaskedPlaceholder: boolean,
): void {
  //G SEC-02：修改 server 监听或令牌段额外强制限定本机回环来源（isLocal）。
  if (hasServerSectionChanged(current, preview, allowMaskedPlaceholder)) {
    security.assertConfigWriteAllowed(auth, 'server');
  }

  //G SEC-03：远端请求禁止将工作区指向宿主机绝对路径或 Windows 盘符路径。
  if (!auth.isLocal) {
    for (const [wsName, wsPath] of Object.entries(preview.workspaces)) {
      if (checks.isAbsoluteOrDrivePath(wsPath)) {
        throw new security.SecurityError('SEC-03', 403, `远端请求禁止配置绝对路径或盘符工作区：${wsName}`);
      }
    }
  }

  //G SEC-02：预校验供应商配置变更，严禁改 base_url 后自动复用或传 "***" 掩码旧密钥。
  configIO.verifyProviderSecretUpdates(current.providers, preview.providers);
}
