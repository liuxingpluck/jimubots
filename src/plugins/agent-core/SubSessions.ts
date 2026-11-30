/**
 * 后台子会话派发与追踪模块（Cordis Service: subsessions，归属 agent-core 插件）：
 * - 幂等向 `ctx.tools` 注册 `spawn_subsession` 与 `list_subsessions` 两个标准 Bot 工具；
 * - 异步非阻塞触发 `ctx.bots.receiveMessage`，维护内存注册表并同步写回父会话 `meta.subsessions`（零 DB 迁移 `#762`）；
 * - 子会话完成后更新状态（done / error）、回复预览与时间戳，并按需触发原生桌面通知 `ctx.notifyDesktop`；
 * - 经 `http/register`（及可选 `ctx.get('httpServer')`）暴露受 SEC-01 `requireVerified` 保护的
 *   `GET /api/sessions/:id/subsessions` 与 `POST /api/sessions/:id/subsessions` REST 接口。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools, ToolSpec } from '../../Tools.ts';
import * as channelHelpers from '../../utils/ChannelHelpers.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { SessionOwnerMeta } from './Bots.ts';
import * as schema from './BotsSchema.ts';
import * as sessionQueueMod from './SessionQueue.ts';
import type { QueueSettled } from './SessionQueue.ts';
import type { TurnPolicy } from './TurnPolicy.ts';

declare module 'cordis' {
  interface Context {
    subsessions: SubSessionsService;    /** 后台子会话派发与追踪服务 */
  }
}

declare module '../../utils/SessionHelpers.ts' {
  interface SessionMeta {
    subsessions?: SubSessionRecord[];    /** 关联后台子会话状态列表（持久化于 sessions.meta_json，零表迁移） */
  }
}

/** 后台子会话生命周期状态枚举。 */
export type SubSessionStatus = 'running' | 'done' | 'error';

/** 单条后台子会话追踪记录（同步保存于内存注册表与父会话 `meta.subsessions`）。 */
export interface SubSessionRecord {
  readonly subSessionId: string;        /** 子会话唯一 ID（格式 sub_<timestamp>_<random6>） */
  readonly parentSessionId: string;     /** 所属父会话 ID */
  readonly bot: string;                 /** 受理机器人 ID */
  readonly workspace: string;           /** 生效工作区名称 */
  readonly title: string;               /** 子任务展示标题 */
  readonly status: SubSessionStatus;    /** 当前状态（running / done / error） */
  readonly replyPreview?: string;       /** 完成后的回复预览文本（最多 240 字符） */
  readonly error?: string;              /** 失败时的错误摘要（最多 240 字符） */
  readonly createdAt: number;           /** 派发创建毫秒时间戳 */
  readonly finishedAt?: number;         /** 完成或失败毫秒时间戳 */
}

/** 派发后台子会话单对象入参（遵循 `#783` 规范）。 */
export interface SpawnSubSessionInput {
  readonly parentSessionId: string;         /** 父会话唯一 ID */
  readonly task: string;                    /** 派发给后台子会话执行的任务正文 */
  readonly bot?: string;                    /** 可选目标机器人 ID 或名称 */
  readonly workspace?: string;              /** 可选目标工作区名称 */
  readonly title?: string;                  /** 可选子任务标题（缺省自动取任务前 60 字符） */
  readonly notifyOnComplete?: boolean;      /** 完成后是否触发桌面原生通知（默认 true） */
  readonly actor?: security.AuthContext;    /** 可选调用者鉴权上下文（P0-1 工作区与租户透传） */
}

/** 派发后台子会话即时返回结果（绝不阻塞等待后台执行完毕）。 */
export interface SpawnSubSessionResult {
  readonly ok: true;                /** 派发受理成功标志 */
  readonly subSessionId: string;    /** 新建后台子会话唯一 ID */
  readonly status: 'running';       /** 初始运行态标志 */
  readonly message: string;         /** 中文状态提示 */
}

/** 查询父会话关联子会话列表单对象入参（遵循 `#783` 规范）。 */
export interface ListSubSessionsInput {
  readonly parentSessionId: string;    /** 父会话唯一 ID */
}

/** 幂等挂载后台子会话服务的单对象入参（遵循 `#783` 规范）。 */
export interface MountSubSessionsInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
}

/** 解析后的派发参数结构（HTTP 与 Tool 共用）。 */
interface ParsedSpawnBody {
  readonly task: string;                 /** 非空任务正文 */
  readonly bot?: string;                 /** 可选机器人标识 */
  readonly workspace?: string;           /** 可选工作区名称 */
  readonly title?: string;               /** 可选任务标题 */
  readonly notifyOnComplete: boolean;    /** 完成后是否发桌面通知 */
}

/** 可选桌面通知函数最小类型契约（避免反向硬依赖 web-api 插件）。 */
type OptionalDesktopNotifyFn = (input: {
  readonly title: string;    /** 通知标题 */
  readonly body: string;     /** 通知正文 */
  readonly url?: string;     /** 可选链接 */
}) => Promise<unknown>;

/** 后台子会话标题默认截断字符上限。 */
const MAX_SUBSESSION_TITLE_CHARS = 60;

/** 后台子会话完成回复预览或错误摘要最大字符上限。 */
const MAX_REPLY_PREVIEW_CHARS = 240;

/** 单个父会话保留的最近子会话记录条数上限（防 meta_json 无限膨胀）。 */
const MAX_SUBSESSIONS_PER_PARENT = 100;

/** 允许调用子会话派发与查询工具的会话类型列表。 */
const SUBSESSION_TOOL_SESSION_KINDS: readonly string[] = ['front', 'work', 'background'];

/**
 * 按 Unicode 字符数安全截断文本并压缩首尾空白。
 * @param input 原始文本与最大字符上限。
 * @returns 截断后的文本。
 */
function truncateTextByChars(input: {
  readonly text: string;        /** 待截断原始文本 */
  readonly maxChars: number;    /** 允许最大字符数 */
}): string {
  const cleaned = input.text.replaceAll('\0', '').trim();
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= input.maxChars) return cleaned;

  return `${codePoints.slice(0, input.maxChars).join('')}…`;
}

/**
 * 从未知异常对象安全提取错误摘要文本。
 * @param error 捕获的异常对象。
 * @returns 可读错误字符串。
 */
function getErrorSummary(error: unknown): string {
  if (error instanceof Error) return error.message;

  return String(error);
}

/**
 * 校验并提取派发后台子会话参数（Tool 与 HTTP 共用严格类型校验）。
 * @param rawBody 原始未知参数对象。
 * @returns 校验通过的派发参数对象或可读中文错误。
 */
function parseSpawnPayload(
  rawBody: unknown,
): { readonly ok: true; readonly value: ParsedSpawnBody } | { readonly ok: false; readonly error: string } {
  if (!checks.isRecord(rawBody)) return { ok: false, error: '请求体必须为 JSON 对象' };

  if (typeof rawBody.task !== 'string' || rawBody.task.trim().length === 0) {
    return { ok: false, error: '参数 task 必须为非空字符串' };
  }
  const task = rawBody.task.trim();

  let bot: string | undefined;
  if (rawBody.bot !== undefined && rawBody.bot !== null) {
    if (typeof rawBody.bot !== 'string') return { ok: false, error: '参数 bot 必须为字符串' };

    const cleanBot = rawBody.bot.trim();
    if (cleanBot.length > 0) {
      bot = cleanBot;
    }
  }

  let workspace: string | undefined;
  if (rawBody.workspace !== undefined && rawBody.workspace !== null) {
    if (typeof rawBody.workspace !== 'string') return { ok: false, error: '参数 workspace 必须为字符串' };

    const cleanWorkspace = rawBody.workspace.trim();
    if (cleanWorkspace.length > 0) {
      workspace = cleanWorkspace;
    }
  }

  let title: string | undefined;
  if (rawBody.title !== undefined && rawBody.title !== null) {
    if (typeof rawBody.title !== 'string') return { ok: false, error: '参数 title 必须为字符串' };

    const cleanTitle = rawBody.title.trim();
    if (cleanTitle.length > 0) {
      title = truncateTextByChars({ text: cleanTitle, maxChars: MAX_SUBSESSION_TITLE_CHARS });
    }
  }

  let notifyOnComplete = true;
  if (rawBody.notifyOnComplete !== undefined) {
    if (typeof rawBody.notifyOnComplete !== 'boolean') {
      return { ok: false, error: '参数 notifyOnComplete 必须为布尔值' };
    }
    notifyOnComplete = rawBody.notifyOnComplete;
  }

  return {
    ok: true,
    value: {
      task,                /** 非空任务正文 */
      bot,                 /** 可选目标机器人 */
      workspace,           /** 可选目标工作区 */
      title,               /** 可选子任务标题 */
      notifyOnComplete,    /** 完成后是否发桌面通知 */
    },
  };
}

/**
 * 解析持久化 `meta.subsessions` 字段中的合法子会话记录数组（容错跳过损坏条目）。
 * @param rawList 原始未知 `meta.subsessions` 字段。
 * @returns 规范化的只读子会话记录数组。
 */
function parseStoredSubSessionList(rawList: unknown): SubSessionRecord[] {
  if (!Array.isArray(rawList)) return [];

  const parsedRecords: SubSessionRecord[] = [];
  for (const entry of rawList) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    if (
      typeof entry.subSessionId !== 'string'
      || typeof entry.parentSessionId !== 'string'
      || typeof entry.bot !== 'string'
      || typeof entry.workspace !== 'string'
      || typeof entry.title !== 'string'
      || typeof entry.createdAt !== 'number'
    ) {
      continue;
    }
    if (entry.status !== 'running' && entry.status !== 'done' && entry.status !== 'error') {
      continue;
    }

    let record: SubSessionRecord = {
      subSessionId: entry.subSessionId,
      parentSessionId: entry.parentSessionId,
      bot: entry.bot,
      workspace: entry.workspace,
      title: entry.title,
      status: entry.status,
      createdAt: entry.createdAt,
    };
    if (typeof entry.replyPreview === 'string') {
      record = { ...record, replyPreview: entry.replyPreview };
    }
    if (typeof entry.error === 'string') {
      record = { ...record, error: entry.error };
    }
    if (typeof entry.finishedAt === 'number') {
      record = { ...record, finishedAt: entry.finishedAt };
    }
    parsedRecords.push(record);
  }
  return parsedRecords;
}

/**
 * 构造单条后台子会话记录的浅拷贝，防止外部意外原地修改注册表数据。
 * @param record 原始子会话记录。
 * @returns 新拷贝对象。
 */
function cloneSubSessionRecord(record: SubSessionRecord): SubSessionRecord {
  return { ...record };
}

/**
 * 生成格式为 `sub_<timestamp>_<random6>` 的唯一子会话 ID。
 * @returns 唯一子会话 ID 字符串。
 */
function generateSubSessionId(): string {
  const timestamp = String(Date.now());
  const randomSixHex = crypto.randomBytes(3).toString('hex');
  return `sub_${timestamp}_${randomSixHex}`;
}

/**
 * 幂等向 `Tools` 服务注册单个工具（已存在同名工具则静默跳过）。
 * @param input 工具服务与待注册工具定义。
 */
function registerToolIfMissing(input: {
  readonly toolsSvc: Tools;       /** 工具骨架服务 */
  readonly toolSpec: ToolSpec;    /** 待注册工具定义 */
}): void {
  const existingTools = input.toolsSvc.listForKind('front');
  if (existingTools.some((entry) => entry.name === input.toolSpec.name)) return;

  input.toolsSvc.register(input.toolSpec);
}

/**
 * 后台子会话派发与追踪服务：
 * 让前台 Bot 自主派发非阻塞后台子会话，并统一提供工具查询与开放 REST API。
 */
export class SubSessionsService extends cordis.Service {
  private readonly recordsByParent = new Map<string, SubSessionRecord[]>();       /** parentSessionId → 子会话记录列表 */
  private readonly notifyBySubId = new Map<string, boolean>();                    /** subSessionId → 完成后是否弹窗通知 */
  private readonly parentSyncQueue = new sessionHelpers.SerialKeyQueue();         /** 同父会话 meta 写回串行化锁 */
  private readonly mountedServers = new WeakSet<JimuHttpServer>();                /** 已挂接路由的 HTTP 服务集合 */
  private toolsRegistered = false;                                                /** 是否已向 ctx.tools 注册工具 */
  private disposed = false;                                                       /** 服务是否已卸载停止 */

  /**
   * 初始化后台子会话派发服务：注册 Bot 工具、订阅 `http/register`、`session-queue/settled` 与卸载清理钩子。
   * @param ctx Cordis 插件上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'subsessions');
    this.registerSubSessionTools();
    this.tryAttachExistingHttpServer();

    ctx.on('ready', () => {
      this.registerSubSessionTools();
      this.tryAttachExistingHttpServer();
    });
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    ctx.on('session-queue/settled', (settled: QueueSettled) => {
      this.handleQueueSettled(settled);
    });
    ctx.effect(() => {
      return () => {
        this.disposed = true;
      };
    });
  }

  /**
   * 校验目标机器人与工作区并异步派发一条后台子会话（立即返回 `running`，绝不阻塞调用方）。
   * @param input 包含父会话 ID、任务文本及可选机器人/工作区/标题/通知开关的入参对象。
   * @returns 即时派发受理结果（含 `subSessionId`）。
   */
  async spawnSubSession(input: SpawnSubSessionInput): Promise<SpawnSubSessionResult> {
    const cleanParentId = input.parentSessionId.trim();
    if (cleanParentId.length === 0) {
      throw new Error('参数 parentSessionId 不能为空');
    }
    if (cleanParentId.startsWith('peer_') || channelHelpers.isPeerSessionId(cleanParentId)) {
      throw new security.SecurityError('SEC-01', 403, '友机/访客隔离会话禁止派发后台子会话');
    }
    const cleanTask = input.task.trim();
    if (cleanTask.length === 0) {
      throw new Error('参数 task 必须为非空字符串');
    }

    const parentStored = await this.ctx.bots.getSession(cleanParentId);
    const memParent = this.ctx.sessions.get(cleanParentId);
    const mergedParentMeta: Record<string, unknown> = {
      ...(parentStored?.meta ?? {}),
      ...(memParent?.row.meta ?? {}),
    };
    const parentAllowedWs = this.ctx.bots.getSessionAllowedWorkspaces(cleanParentId, parentStored);
    let inheritedTurnPolicy: TurnPolicy | undefined = this.ctx.bots.getActiveTurnPolicy(cleanParentId);
    if (
      inheritedTurnPolicy === undefined
      && (parentStored?.kind === 'guest' || memParent?.row.kind === 'guest' || input.actor?.role === 'guest')
    ) {
      inheritedTurnPolicy = {
        role: 'guest',
        privateContext: false,
      };
    }

    let inheritedOwner: SessionOwnerMeta | undefined;
    let ownerUserId: string | undefined;
    if (typeof mergedParentMeta.ownerUserId === 'string' && mergedParentMeta.ownerUserId.trim().length > 0) {
      ownerUserId = mergedParentMeta.ownerUserId.trim();
    }
    let ownerUsername: string | undefined;
    if (typeof mergedParentMeta.ownerUsername === 'string' && mergedParentMeta.ownerUsername.trim().length > 0) {
      ownerUsername = mergedParentMeta.ownerUsername.trim();
    }
    let ownerRole: security.AuthRole | undefined;
    if (
      mergedParentMeta.ownerRole === 'boss_admin'
      || mergedParentMeta.ownerRole === 'member'
      || mergedParentMeta.ownerRole === 'guest'
      || mergedParentMeta.ownerRole === 'worker_relay'
    ) {
      ownerRole = mergedParentMeta.ownerRole;
    }
    if (ownerUserId !== undefined || ownerUsername !== undefined || ownerRole !== undefined) {
      inheritedOwner = {
        ...(ownerUserId !== undefined && { ownerUserId }),
        ...(ownerUsername !== undefined && { ownerUsername }),
        ...(ownerRole !== undefined && { ownerRole }),
      };
    }

    let targetBotKey = input.bot?.trim();
    if ((targetBotKey === undefined || targetBotKey.length === 0) && parentStored !== undefined) {
      targetBotKey = parentStored.botId;
    }
    const resolvedBot = this.ctx.bots.getBot(targetBotKey);
    if (resolvedBot === undefined) {
      throw new Error(`未找到指定机器人：${String(targetBotKey ?? '')}`);
    }

    let targetWorkspace = input.workspace?.trim();
    if (targetWorkspace === undefined || targetWorkspace.length === 0) {
      targetWorkspace = parentStored?.workspace ?? resolvedBot.workspace;
    }

    //G P0-1 工作区白名单守卫：严格继承父会话 ownerAllowedWorkspaces 与调用者白名单，禁止子会话逃逸至未授权工作区。
    if (parentAllowedWs !== undefined && parentAllowedWs.length > 0 && !parentAllowedWs.includes(targetWorkspace)) {
      throw new security.SecurityError('SEC-03', 403, `父会话归属账号无权在未授权工作区派发子会话：${targetWorkspace}`);
    }
    if (
      input.actor !== undefined
      && input.actor.role !== 'boss_admin'
      && input.actor.allowedWorkspaces !== undefined
      && input.actor.allowedWorkspaces.length > 0
      && !input.actor.allowedWorkspaces.includes(targetWorkspace)
    ) {
      throw new security.SecurityError('SEC-03', 403, `当前账号无权在未授权工作区派发子会话：${targetWorkspace}`);
    }

    const workspaceInfo = this.ctx.workspaces.getWorkspace(targetWorkspace);
    if (workspaceInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${targetWorkspace}`);
    }
    if (parentAllowedWs !== undefined && parentAllowedWs.length > 0 && !parentAllowedWs.includes(workspaceInfo.name)) {
      throw new security.SecurityError('SEC-03', 403, `父会话归属账号无权在未授权工作区派发子会话：${workspaceInfo.name}`);
    }
    if (
      input.actor !== undefined
      && input.actor.role !== 'boss_admin'
      && input.actor.allowedWorkspaces !== undefined
      && input.actor.allowedWorkspaces.length > 0
      && !input.actor.allowedWorkspaces.includes(workspaceInfo.name)
    ) {
      throw new security.SecurityError('SEC-03', 403, `当前账号无权在未授权工作区派发子会话：${workspaceInfo.name}`);
    }

    let effectiveAllowedWorkspaces = parentAllowedWs;
    if (
      (effectiveAllowedWorkspaces === undefined || effectiveAllowedWorkspaces.length === 0)
      && input.actor !== undefined
      && input.actor.role !== 'boss_admin'
      && input.actor.allowedWorkspaces !== undefined
      && input.actor.allowedWorkspaces.length > 0
    ) {
      effectiveAllowedWorkspaces = input.actor.allowedWorkspaces;
    }

    let inheritedActor: security.AuthContext | undefined = input.actor;
    if (
      inheritedActor === undefined
      && (
        (effectiveAllowedWorkspaces !== undefined && effectiveAllowedWorkspaces.length > 0)
        || (inheritedOwner?.ownerRole !== undefined && inheritedOwner.ownerRole !== 'boss_admin')
      )
    ) {
      inheritedActor = {
        verified: true,
        isLocal: false,
        role: inheritedOwner?.ownerRole ?? 'member',
        ...(inheritedOwner?.ownerUserId !== undefined && { userId: inheritedOwner.ownerUserId }),
        ...(inheritedOwner?.ownerUsername !== undefined && { username: inheritedOwner.ownerUsername }),
        ...(effectiveAllowedWorkspaces !== undefined && effectiveAllowedWorkspaces.length > 0 && {
          allowedWorkspaces: [...effectiveAllowedWorkspaces],
        }),
        reason: 'inherited_parent_session',
      };
    }

    let resolvedTitle = input.title?.trim() ?? '';
    if (resolvedTitle.length === 0) {
      resolvedTitle = truncateTextByChars({ text: cleanTask, maxChars: MAX_SUBSESSION_TITLE_CHARS });
    }
    const notifyOnComplete = input.notifyOnComplete !== false;
    const subSessionId = generateSubSessionId();
    const initialRecord: SubSessionRecord = {
      subSessionId,                      /** 新生成后台子会话唯一 ID */
      parentSessionId: cleanParentId,    /** 所属父会话 ID */
      bot: resolvedBot.id,               /** 实际受理机器人 ID */
      workspace: workspaceInfo.name,     /** 已校验工作区名称 */
      title: resolvedTitle,              /** 子任务标题 */
      status: 'running',                 /** 初始运行态 */
      createdAt: Date.now(),             /** 派发毫秒时间戳 */
    };

    //M 先同步写入内存注册表与内存父会话 meta，确保调用方立刻可见 running 状态。
    this.upsertMemoryRecord(initialRecord);
    this.syncInMemoryParentMeta(cleanParentId);
    //M 后台异步回写数据库父会话 meta.subsessions（若已落库），不阻断即时返回。
    void this.persistParentMetaToDb(cleanParentId);

    //M 优先经持久化 sessionQueue 派发（含 returnTo 原子回流父会话）；未挂载队列时回退旧路径。
    const sessionQueueSvc = this.ctx.get('sessionQueue');
    if (sessionQueueSvc !== undefined) {
      this.notifyBySubId.set(subSessionId, notifyOnComplete);
      const projectedActor = sessionQueueMod.projectPersistedActor(inheritedActor);
      await sessionQueueSvc.enqueue({
        sessionId: subSessionId,
        claimKey: `sub:${subSessionId}:run`,
        kind: 'user',
        observedAt: initialRecord.createdAt,
        returnTo: cleanParentId,
        origin: {
          channel: 'subsession',
          childSessionId: subSessionId,
        },
        input: {
          bot: resolvedBot.id,
          workspace: workspaceInfo.name,
          kind: 'background',
          from: `subsession:${cleanParentId}`,
          text: cleanTask,
          ...(inheritedOwner !== undefined && { owner: inheritedOwner }),
          ...(projectedActor !== undefined && { actor: projectedActor }),
          ...(inheritedTurnPolicy !== undefined && { turnPolicy: inheritedTurnPolicy }),
        },
      });
    }
    if (sessionQueueSvc === undefined) {
      void this.runSubSessionInBackground({
        record: initialRecord,
        task: cleanTask,
        notifyOnComplete,
        owner: inheritedOwner,
        actor: inheritedActor,
        turnPolicy: inheritedTurnPolicy,
      });
    }

    return {
      ok: true,
      subSessionId,
      status: 'running',
      message: '后台子会话已启动',
    };
  }

  /**
   * 查询指定父会话关联的全部后台子会话列表（合并内存实时状态与持久化 `meta.subsessions`）。
   * @param input 包含目标父会话 ID 的单对象入参。
   * @returns 按创建时间排序的子会话记录数组。
   */
  async listSubSessions(input: ListSubSessionsInput): Promise<SubSessionRecord[]> {
    const cleanParentId = input.parentSessionId.trim();
    if (cleanParentId.length === 0) {
      throw new Error('参数 parentSessionId 不能为空');
    }

    const mergedById = new Map<string, SubSessionRecord>();

    //M 1. 先加载数据库持久化的历史 meta.subsessions（兼容服务重启后的查询）。
    const storedParent = await this.ctx.bots.getSession(cleanParentId);
    if (storedParent !== undefined) {
      const storedRecords = parseStoredSubSessionList(storedParent.meta.subsessions);
      for (const storedEntry of storedRecords) {
        mergedById.set(storedEntry.subSessionId, cloneSubSessionRecord(storedEntry));
      }
    }

    //M 2. 再合入当前内存父会话 meta（覆盖未落库的最新状态）。
    const memParent = this.ctx.sessions.get(cleanParentId);
    if (memParent !== undefined) {
      const memMetaRecords = parseStoredSubSessionList(memParent.getMeta<unknown>('subsessions'));
      for (const memEntry of memMetaRecords) {
        mergedById.set(memEntry.subSessionId, cloneSubSessionRecord(memEntry));
      }
    }

    //M 3. 最终以进程内实时注册表为准（含正在执行中的最新快照）。
    const liveRecords = this.recordsByParent.get(cleanParentId);
    if (liveRecords !== undefined) {
      for (const liveEntry of liveRecords) {
        mergedById.set(liveEntry.subSessionId, cloneSubSessionRecord(liveEntry));
      }
    }

    return [...mergedById.values()].sort((left, right) => left.createdAt - right.createdAt);
  }

  /**
   * 幂等向 Fastify 5 服务注册 `GET /api/sessions/:id/subsessions` 与 `POST /api/sessions/:id/subsessions`。
   * @param server JimuHttpServer 核心 HTTP 服务实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    if (this.mountedServers.has(server)) return;

    this.mountedServers.add(server);
    const fastifyApp = server.getFastify();

    //M 1. GET /api/sessions/:id/subsessions：查询指定会话关联的全部后台子会话。
    fastifyApp.get<{ Params: { id: string } }>('/api/sessions/:id/subsessions', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      const parentSessionId = req.params.id.trim();
      if (parentSessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }
      await this.assertParentSessionAccessForHttp(requestAuth, parentSessionId);

      const subsessions = await this.listSubSessions({ parentSessionId });
      await reply.code(200).send({
        ok: true,             /** 查询成功标志 */
        parentSessionId,      /** 目标父会话 ID */
        subsessions,          /** 关联后台子会话列表 */
      });
    });

    //M 2. POST /api/sessions/:id/subsessions：为指定会话派发后台子会话（参数同 spawn_subsession）。
    fastifyApp.post<{ Params: { id: string } }>('/api/sessions/:id/subsessions', async (req, reply) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      const parentSessionId = req.params.id.trim();
      if (parentSessionId.length === 0) {
        await reply.code(400).send({ ok: false, error: '会话 ID 不能为空' });
        return;
      }
      await this.assertParentSessionAccessForHttp(requestAuth, parentSessionId);

      const parsed = parseSpawnPayload(req.body);
      if (!parsed.ok) {
        await reply.code(400).send({ ok: false, error: parsed.error });
        return;
      }

      try {
        const result = await this.spawnSubSession({
          parentSessionId,
          task: parsed.value.task,
          bot: parsed.value.bot,
          workspace: parsed.value.workspace,
          title: parsed.value.title,
          notifyOnComplete: parsed.value.notifyOnComplete,
          actor: requestAuth,
        });
        await reply.code(200).send(result);
      } catch (error: unknown) {
        if (error instanceof security.SecurityError) {
          throw error;
        }
        await reply.code(400).send({ ok: false, error: getErrorSummary(error) });
      }
    });
  }

  /**
   * 校验子会话 HTTP 路由调用者是否有权访问或派发指定父会话（P0-1 Fail-Closed 多租户边界）。
   * @param auth 当前请求 SEC-01 鉴权上下文。
   * @param parentSessionId 目标父会话 ID。
   */
  private async assertParentSessionAccessForHttp(auth: security.AuthContext, parentSessionId: string): Promise<void> {
    if (auth.role === 'worker_relay' || auth.role === 'guest') {
      throw new security.SecurityError('SEC-01', 403, '当前角色无权访问或派发后台子会话');
    }
    if (auth.role === 'boss_admin') return;

    if (parentSessionId.startsWith('peer_') || channelHelpers.isPeerSessionId(parentSessionId)) {
      throw new security.SecurityError('SEC-01', 403, '当前成员无权访问访客或友机隔离会话');
    }
    const stored = await this.ctx.bots.getSession(parentSessionId);
    const mem = this.ctx.sessions.get(parentSessionId);
    if (stored === undefined && mem === undefined) {
      throw new security.SecurityError('SEC-01', 403, '父会话不存在或无权访问');
    }
    if (stored?.kind === 'guest' || mem?.row.kind === 'guest') {
      throw new security.SecurityError('SEC-01', 403, '当前成员无权访问访客隔离会话');
    }
    const mergedMeta: Record<string, unknown> = {
      ...(stored?.meta ?? {}),
      ...(mem?.row.meta ?? {}),
    };
    if (mergedMeta.ownerRole === 'boss_admin') {
      throw new security.SecurityError('SEC-01', 403, '当前成员无权访问管理员会话');
    }
    let ownerUserId = '';
    if (typeof mergedMeta.ownerUserId === 'string') {
      ownerUserId = mergedMeta.ownerUserId.trim();
    }
    let authUserId = '';
    if (typeof auth.userId === 'string') {
      authUserId = auth.userId.trim();
    }
    if (ownerUserId.length > 0 && (authUserId.length === 0 || ownerUserId !== authUserId)) {
      throw new security.SecurityError('SEC-01', 403, '当前成员无权访问其他用户的会话');
    }
    const allowedWs = auth.allowedWorkspaces;
    if (allowedWs !== undefined && allowedWs.length > 0) {
      let parentWs = (stored?.workspace ?? '').trim();
      if (typeof mergedMeta.workspace === 'string' && mergedMeta.workspace.trim().length > 0) {
        parentWs = mergedMeta.workspace.trim();
      }
      if (parentWs.length === 0 || !allowedWs.includes(parentWs)) {
        throw new security.SecurityError('SEC-01', 403, '当前成员无权访问未授权工作区下的会话');
      }
    }
  }

  /**
   * 尝试兼容 `ctx.get('httpServer')` 注入模式：若存在已提供 HTTP 服务实例则补挂子会话路由。
   */
  private tryAttachExistingHttpServer(): void {
    const candidateServer = this.ctx.get('httpServer') as JimuHttpServer | undefined;
    if (candidateServer === undefined || typeof candidateServer.getFastify !== 'function') return;

    this.registerRoutes(candidateServer);
  }

  /**
   * 幂等向 `ctx.tools` 注册 `spawn_subsession` 与 `list_subsessions` 两个标准 Bot 工具。
   */
  private registerSubSessionTools(): void {
    if (this.toolsRegistered) return;

    const toolsSvc: Tools | undefined = this.ctx.get('tools');
    if (toolsSvc === undefined) return;

    this.toolsRegistered = true;

    //M 1. spawn_subsession：非阻塞派发后台子会话，立刻返回 running 与子会话 ID。
    registerToolIfMissing({
      toolsSvc,
      toolSpec: {
        name: 'spawn_subsession',
        description: '异步派发一个独立的后台子会话执行耗时任务（立即返回不阻塞前台对话，完成后自动回写状态并通知）。',
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: '必填非空任务指令正文' },
            bot: { type: 'string', description: '可选指定执行的机器人 ID 或名称' },
            workspace: { type: 'string', description: '可选指定目标工作区名称' },
            title: { type: 'string', description: '可选子任务简短标题' },
            notifyOnComplete: { type: 'boolean', description: '完成后是否发本机桌面通知（默认 true）' },
          },
          required: ['task'],
          additionalProperties: false,
        },
        requiredParams: ['task'],
        sessionKinds: SUBSESSION_TOOL_SESSION_KINDS,
        run: async (args, session) => {
          const parsed = parseSpawnPayload(args);
          if (!parsed.ok) {
            throw new Error(parsed.error);
          }
          const result = await this.spawnSubSession({
            parentSessionId: session.row.id,
            task: parsed.value.task,
            bot: parsed.value.bot,
            workspace: parsed.value.workspace,
            title: parsed.value.title,
            notifyOnComplete: parsed.value.notifyOnComplete,
          });
          return JSON.stringify(result);
        },
      },
    });

    //M 2. list_subsessions：查询当前或指定父会话关联的全部后台子会话状态与回复预览。
    registerToolIfMissing({
      toolsSvc,
      toolSpec: {
        name: 'list_subsessions',
        description: '查询当前会话（或指定父会话）派发的全部后台子会话状态、回复预览与完成时间。',
        parameters: {
          type: 'object',
          properties: {
            parentSessionId: { type: 'string', description: '可选父会话 ID（缺省为当前会话 ID）' },
          },
          additionalProperties: false,
        },
        sessionKinds: SUBSESSION_TOOL_SESSION_KINDS,
        run: async (args, session) => {
          let targetParentId = session.row.id;
          if (args.parentSessionId !== undefined && args.parentSessionId !== null) {
            if (typeof args.parentSessionId !== 'string') {
              throw new Error('参数 parentSessionId 必须为字符串');
            }
            const trimmedParentId = args.parentSessionId.trim();
            if (trimmedParentId.length > 0) {
              targetParentId = trimmedParentId;
            }
          }
          const subsessions = await this.listSubSessions({ parentSessionId: targetParentId });
          return JSON.stringify({
            ok: true,
            parentSessionId: targetParentId,
            subsessions,
          });
        },
      },
    });
  }

  /**
   * 响应 `session-queue/settled`：统一收敛直接运行与重启恢复的子会话终态，同步更新父会话内存 meta 再落盘与通知。
   * @param settled 已到达终态的队列项通知载荷。
   */
  private handleQueueSettled(settled: QueueSettled): void {
    if (this.disposed) return;

    const parentSessionId = settled.item.returnTo.trim();
    if (parentSessionId.length === 0 || !settled.item.claimKey.startsWith('sub:')) return;

    const subSessionId = settled.item.sessionId;
    const notifyPref = this.notifyBySubId.get(subSessionId) ?? true;
    this.notifyBySubId.delete(subSessionId);

    const existingList = this.recordsByParent.get(parentSessionId) ?? [];
    const baseRecord = existingList.find((entry) => entry.subSessionId === subSessionId) ?? {
      subSessionId,
      parentSessionId,
      bot: settled.item.input.bot ?? 'default',
      workspace: settled.item.input.workspace ?? 'default',
      title: truncateTextByChars({ text: subSessionId, maxChars: MAX_SUBSESSION_TITLE_CHARS }),
      status: 'running' as const,
      createdAt: settled.item.createdAt,
    };

    const finishedAt = Date.now();
    let failDetail = `状态异常：${settled.outcome.status}`;
    if (settled.outcome.reply.trim().length > 0) {
      failDetail = settled.outcome.reply;
    }
    const hasReason = settled.outcome.reason !== undefined && settled.outcome.reason.trim().length > 0;
    if (hasReason && settled.outcome.reply.trim().length === 0) {
      failDetail = settled.outcome.reason!;
    }
    let finalRecord: SubSessionRecord = {
      ...baseRecord,
      status: 'error',
      error: truncateTextByChars({ text: failDetail, maxChars: MAX_REPLY_PREVIEW_CHARS }),
      finishedAt,
    };
    if (settled.outcome.ok) {
      finalRecord = {
        ...baseRecord,
        status: 'done',
        replyPreview: truncateTextByChars({ text: settled.outcome.reply, maxChars: MAX_REPLY_PREVIEW_CHARS }),
        finishedAt,
      };
    }

    //M 先同步更新内存注册表与父会话内存 meta，确保紧随其后的父会话 result 轮落盘时包含最新 done 状态。
    this.upsertMemoryRecord(finalRecord);
    this.syncInMemoryParentMeta(parentSessionId);
    void this.persistAndNotifySubSession({ finalRecord, notifyOnComplete: notifyPref });
  }

  /**
   * 将已到达终态的子会话记录持久化回父会话 `meta.subsessions`，并按需触发桌面完成通知。
   * @param input 终态子会话记录与通知开关单对象入参。
   */
  private async persistAndNotifySubSession(input: {
    readonly finalRecord: SubSessionRecord;    /** 已收敛终态的子会话记录 */
    readonly notifyOnComplete: boolean;        /** 是否触发桌面弹窗通知 */
  }): Promise<void> {
    if (this.disposed) return;

    await this.persistParentMetaToDb(input.finalRecord.parentSessionId);
    if (!this.disposed && input.notifyOnComplete) {
      await this.tryNotifyCompletion(input.finalRecord);
    }
  }

  /**
   * 在后台异步触发 `ctx.bots.receiveMessage` 并于结束后更新子会话状态、同步父会话 meta 及按需弹窗通知（无队列时的降级回退）。
   * @param input 初始子会话记录、任务文本及完成通知开关。
   */
  private async runSubSessionInBackground(input: {
    readonly record: SubSessionRecord;         /** 初始子会话追踪记录 */
    readonly task: string;                     /** 派发给后台子会话的任务正文 */
    readonly notifyOnComplete: boolean;        /** 完成后是否发桌面原生通知 */
    readonly owner?: SessionOwnerMeta;         /** 从父会话继承的只读归属元信息 */
    readonly actor?: security.AuthContext;     /** 从父会话或请求继承的鉴权与工作区白名单上下文 */
    readonly turnPolicy?: TurnPolicy;          /** 从父会话继承的单轮安全隔离策略 */
  }): Promise<void> {
    const { record, task, notifyOnComplete, owner, actor, turnPolicy } = input;
    let finalRecord: SubSessionRecord;

    try {
      const outcome = await this.ctx.bots.receiveMessage({
        sessionId: record.subSessionId,
        bot: record.bot,
        workspace: record.workspace,
        kind: 'background',
        from: `subsession:${record.parentSessionId}`,
        text: task,
        ...(owner !== undefined && { owner }),
        ...(actor !== undefined && { actor }),
        ...(turnPolicy !== undefined && { turnPolicy }),
      });

      const finishedAt = Date.now();
      let failDetail = `状态异常：${outcome.status}`;
      if (outcome.reply.trim().length > 0) {
        failDetail = outcome.reply;
      }
      finalRecord = {
        ...record,
        status: 'error',
        error: truncateTextByChars({ text: failDetail, maxChars: MAX_REPLY_PREVIEW_CHARS }),
        finishedAt,
      };
      if (outcome.ok) {
        finalRecord = {
          ...record,
          status: 'done',
          replyPreview: truncateTextByChars({ text: outcome.reply, maxChars: MAX_REPLY_PREVIEW_CHARS }),
          finishedAt,
        };
      }
    } catch (error: unknown) {
      finalRecord = {
        ...record,
        status: 'error',
        error: truncateTextByChars({ text: getErrorSummary(error), maxChars: MAX_REPLY_PREVIEW_CHARS }),
        finishedAt: Date.now(),
      };
    }

    if (this.disposed) return;

    this.upsertMemoryRecord(finalRecord);
    this.syncInMemoryParentMeta(record.parentSessionId);
    await this.persistParentMetaToDb(record.parentSessionId);

    if (notifyOnComplete) {
      await this.tryNotifyCompletion(finalRecord);
    }
  }

  /**
   * 新增或按 `subSessionId` 原地更新内存注册表中的子会话状态（超上限时淘汰最早记录）。
   * @param record 最新子会话追踪记录。
   */
  private upsertMemoryRecord(record: SubSessionRecord): void {
    const currentList = this.recordsByParent.get(record.parentSessionId) ?? [];
    const existingIndex = currentList.findIndex((entry) => entry.subSessionId === record.subSessionId);
    const nextList = [...currentList];
    if (existingIndex >= 0) {
      nextList[existingIndex] = cloneSubSessionRecord(record);
    }
    if (existingIndex < 0) {
      nextList.push(cloneSubSessionRecord(record));
    }

    if (nextList.length > MAX_SUBSESSIONS_PER_PARENT) {
      const boundedList = nextList.slice(nextList.length - MAX_SUBSESSIONS_PER_PARENT);
      this.recordsByParent.set(record.parentSessionId, boundedList);
      return;
    }
    this.recordsByParent.set(record.parentSessionId, nextList);
  }

  /**
   * 将内存注册表中的子会话数组同步写入内存父会话的 `meta.subsessions`。
   * @param parentSessionId 目标父会话 ID。
   */
  private syncInMemoryParentMeta(parentSessionId: string): void {
    const memParent = this.ctx.sessions.get(parentSessionId);
    if (memParent === undefined) return;

    const liveRecords = this.recordsByParent.get(parentSessionId) ?? [];
    memParent.setMeta(
      'subsessions',
      liveRecords.map((entry) => cloneSubSessionRecord(entry)),
    );
  }

  /**
   * 按父会话串行回写数据库 `sessions.meta_json` 中的 `subsessions` 数组（零表结构变更 `#762`）。
   * @param parentSessionId 目标父会话 ID。
   */
  private async persistParentMetaToDb(parentSessionId: string): Promise<void> {
    if (this.disposed) return;

    await this.parentSyncQueue.run(parentSessionId, async () => {
      if (this.disposed) return;

      try {
        const storedRow = await this.ctx.db.findOne(schema.botSessionsTable, { id: parentSessionId });
        if (storedRow === undefined) return;

        let parsedMeta: Record<string, unknown> = {};
        try {
          const decoded: unknown = JSON.parse(storedRow.metaJson);
          if (checks.isRecord(decoded)) {
            parsedMeta = { ...decoded };
          }
        } catch {
          parsedMeta = {};
        }

        const existingStored = parseStoredSubSessionList(parsedMeta.subsessions);
        const mergedById = new Map<string, SubSessionRecord>();
        for (const itemRecord of existingStored) {
          mergedById.set(itemRecord.subSessionId, cloneSubSessionRecord(itemRecord));
        }
        const liveRecords = this.recordsByParent.get(parentSessionId) ?? [];
        for (const liveRecord of liveRecords) {
          mergedById.set(liveRecord.subSessionId, cloneSubSessionRecord(liveRecord));
        }

        const sortedRecords = [...mergedById.values()].sort((left, right) => left.createdAt - right.createdAt);
        const boundedRecords = sortedRecords.slice(Math.max(0, sortedRecords.length - MAX_SUBSESSIONS_PER_PARENT));
        parsedMeta.subsessions = boundedRecords;

        await this.ctx.db.updateWhere(
          schema.botSessionsTable,
          {
            metaJson: JSON.stringify(parsedMeta),
            updatedAt: Date.now(),
          },
          { id: parentSessionId },
        );
      } catch {
        //G 父会话尚未落库或库已关闭时静默忽略，绝不影响后台子会话结果与主流程。
      }
    });
  }

  /**
   * 后台子会话完成或失败时按需调用可选 `ctx.notifyDesktop` 发送原生右下角弹窗通知。
   * @param finalRecord 已落定终态的子会话记录。
   */
  private async tryNotifyCompletion(finalRecord: SubSessionRecord): Promise<void> {
    const notifyFn = this.ctx.get('notifyDesktop') as OptionalDesktopNotifyFn | undefined;
    if (typeof notifyFn !== 'function') return;

    let notifyTitle = `后台任务已完成：${finalRecord.title}`;
    let notifyBody = finalRecord.replyPreview ?? '后台子会话已执行完成';
    if (finalRecord.status === 'error') {
      notifyTitle = `后台任务执行失败：${finalRecord.title}`;
      notifyBody = finalRecord.error ?? '后台子会话执行出现异常';
    }

    try {
      await notifyFn({
        title: notifyTitle,
        body: notifyBody,
      });
    } catch {
      //G 通知投递异常绝不向外抛出。
    }
  }
}

/**
 * 幂等挂载后台子会话派发与追踪服务（`ctx.subsessions`）。
 * @param input 包含 Cordis 上下文的单对象入参（遵循 `#783` 规范）。
 */
export function mountSubSessions(input: MountSubSessionsInput): void {
  if (input.ctx.get('subsessions') !== undefined) return;

  new SubSessionsService(input.ctx);
}
