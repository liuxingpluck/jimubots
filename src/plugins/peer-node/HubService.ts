/**
 * Hub 中控侧友机节点生命周期与反向 WebSocket 管理服务：
 * 1. 持久化节点清单（`<dataDir>/peers/nodes.json`）与限时/限次邀请表（`<dataDir>/peers/invites.json`）；
 * 2. 为每位好友维护独立审计与 3 目录连续性根目录（`<dataDir>/peers/<nodeId>/`）：
 *    - `chat-YYYY-MM-DD.md` 每日加密脱敏对话记录；
 *    - `audit-tools.jsonl` 远程工具调用明细审计日志；
 *    - `soul/SOUL.md`、`memory/MEMORY.md`、`skills/SKILLS.md` 连续性骨架；
 * 3. 管理反向 WebSocket 恒定时间认证、离线 `chat_out` 队列重连补发、`chat_in` 转入 `ctx.relay` 收件箱；
 * 4. 封装 `execRemoteTool`、`setNodeStatus` 熔断瞬断开关与 `buildNginxSnippet` 反向代理生成。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as cordis from 'cordis';
import * as yaml from 'yaml';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as scaffoldMod from './ContextScaffold.ts';
import * as typesMod from './Types.ts';
import type {
  ExecRemoteToolResult,
  PeerContextIndexSnapshot,
  PeerInviteRecord,
  PeerNodeCredential,
  PeerNodeRecord,
  PeerNodeStatus,
  PeerNodeSummary,
  PeerToolAuditEntry,
  PeerToolName,
  PeerWsChatOutFrame,
  PeerWsChatReplyFrame,
  PeerWsChatStatusFrame,
  PeerWsFrame,
  PeerWsToolReqFrame,
  PeerWsToolResFrame,
} from './Types.ts';

/** 反向 WebSocket 连接对象最小接口约定（兼容 `ws` / `@fastify/websocket`）。 */
export interface PeerSocketLike {
  readonly readyState: number;                                        /** WebSocket 状态码（1 为 OPEN） */
  send(data: string): void;                                           /** 发送文本帧 */
  close(code?: number, reason?: string): void;                        /** 优雅关闭连接 */
  on(event: string, listener: (...args: unknown[]) => void): void;    /** 注册事件监听器 */
  terminate?(): void;                                                 /** 可选强制立即断开底层连接 */
  ping?(): void;                                                      /** 可选发送原生 WS Ping 控制帧 */
}

/** 节点离线期间每个友机最多暂存的待推回复条数上限。 */
const MAX_QUEUED_CHAT_OUT = 200;

/** 远程工具调用默认等待超时（毫秒）。 */
const DEFAULT_REMOTE_TOOL_TIMEOUT_MS = 20_000;

/** 远程工具调用最大等待超时（毫秒）。 */
const MAX_REMOTE_TOOL_TIMEOUT_MS = 65_000;

/** 审计输出摘要最大保留字符数。 */
const MAX_AUDIT_OUTPUT_CHARS = 500;

/** 单节点并发未决远程工具调用上限（P1-5）。 */
const MAX_INFLIGHT_TOOLS_PER_NODE = 4;

/** Hub 侧接收 `tool_res.output` 的最大字符上限（128 KiB）。 */
const MAX_TOOL_RESULT_OUTPUT_CHARS = 128 * 1024;

/** 反向 WebSocket 单帧原始载荷硬上限（256 KiB，兼容 Bun/Node 运行时统一拦截）。 */
const MAX_WS_PAYLOAD_BYTES = 256 * 1024;

/** 单节点 `chat_in` 入站速率限制窗口（60 秒）及单窗上限（20 条）。 */
const CHAT_IN_RATE_WINDOW_MS = 60_000;
const CHAT_IN_MAX_PER_WINDOW = 20;

/** `lastSeenAt` 节流持久化周期（30 秒）。 */
const LAST_SEEN_FLUSH_INTERVAL_MS = 30_000;

/** Hub 主动 WebSocket 活性探测周期（30 秒）。 */
const HUB_WS_PING_INTERVAL_MS = 30_000;

/** 单节点保留的凭证历史最大条数上限。 */
const MAX_CREDENTIALS_PER_NODE = 100;

/** Hub 侧保留的已失效/已耗尽邀请最大条数上限。 */
const MAX_STORED_INVITES = 500;

/** 合法 Nginx `server_name` 主机名白名单正则（防配置注入）。 */
const SAFE_NGINX_HOST_RE = /^[a-z0-9.-]{1,253}$/iu;

/** 创建友机节点单对象入参（遵循 `#783`）。 */
export interface CreatePeerNodeInput {
  readonly nodeId: string;                            /** 节点唯一安全 ID */
  readonly displayName?: string;                      /** 可选展示名（默认等于 nodeId） */
  readonly workerId?: string;                         /** 可选绑定的 Hub Worker ID（默认 peer-<nodeId> 或目标 Bot 独占助手） */
  readonly targetBotId?: string;                      /** 可选 Hub 侧强绑定的目标机器人 ID（Mode A 固定路由） */
  readonly targetBotName?: string;                    /** 可选 Hub 侧强绑定的目标机器人展示名 */
  readonly allowedTools?: readonly PeerToolName[];    /** 可选开放工具白名单（默认仅只读 4 项） */
}

/** 创建邀请链接单对象入参（遵循 `#783`）。 */
export interface CreatePeerInviteInput {
  readonly nodeId: string;            /** 目标节点 ID */
  readonly publicBaseUrl: string;     /** Hub 公开根地址（如 https://hub.example.com） */
  readonly targetBotId?: string;      /** 可选绑定/更新节点的目标机器人 ID */
  readonly targetBotName?: string;    /** 可选绑定/更新节点的目标机器人展示名 */
  readonly ttlHours?: number;         /** 可选有效期小时数（默认 24，上限 720） */
  readonly maxUses?: number;          /** 可选最大使用次数（默认 1，上限 100） */
}

/** Hub 向友机推送聊天消息入参（遵循 `#783`）。 */
export interface SendToPeerInput {
  readonly nodeId: string;                /** 目标友机节点 ID */
  readonly text: string;                  /** 待推送回复正文 */
  readonly fromWorker?: string;           /** 可选发信 Worker ID */
  readonly requireFromWorker?: string;    /** 可选强制要求匹配 node.workerId 的发信方核验字段 */
  readonly replyToMessageId?: string;     /** 可选原协同消息 ID */
  readonly enqueueIfOffline?: boolean;    /** 离线时是否缓存待重连补发（默认 true） */
}

/** Hub 向友机推送 Mode A 终态回复或负责人插话入参（遵循 `#783`）。 */
export interface SendChatReplyToPeerInput {
  readonly nodeId: string;                      /** 目标友机节点 ID */
  readonly text: string;                        /** 回复正文 */
  readonly sender: 'assistant' | 'owner';       /** 回复者角色（assistant=AI 助手 / owner=主机负责人） */
  readonly senderName: string;                  /** 回复者展示名称 */
  readonly botId?: string;                      /** 可选目标机器人 ID（默认取节点强绑定 targetBotId） */
  readonly requestId?: string;                  /** 可选关联原 chat_send 请求 ID */
  readonly replyToMessageId?: string;           /** 可选关联协同消息 ID */
  readonly requireFromWorker?: string;          /** 可选发信 Worker 归属核验字段 */
  readonly enqueueIfOffline?: boolean;          /** 离线时是否缓存待重连补发（默认 true） */
}

/** Hub 调用友机远程工具入参（遵循 `#783`）。 */
export interface ExecRemoteToolInput {
  readonly nodeId: string;                    /** 目标友机节点 ID */
  readonly tool: PeerToolName;                /** 目标工具名称 */
  readonly args?: Record<string, unknown>;    /** 工具参数对象 */
  readonly timeoutMs?: number;                /** 可选执行超时毫秒数 */
}

/** 反向 WebSocket 认证判定结果。 */
export type AuthenticateWsTokenResult =
  | {
      readonly ok: true;                /** 认证成功标志 */
      readonly node: PeerNodeRecord;    /** 通过核验的活跃节点记录 */
      readonly tokenHash: string;       /** 已核验的凭证 SHA-256 哈希 */
    }
  | {
      readonly ok: false;                                    /** 认证失败标志 */
      readonly reason: 'invalid_token' | 'node_inactive';    /** 失败原因编码 */
      readonly node?: PeerNodeRecord;                        /** 可选命中的停用节点 */
    };

/** 正在等待友机回传 `tool_res` 的挂起任务句柄。 */
interface PendingToolExecution {
  readonly callId: string;                            /** 工具调用追踪 ID */
  readonly nodeId: string;                            /** 目标节点 ID */
  readonly tool: PeerToolName;                        /** 调用的工具名 */
  readonly sanitizedArgs: Record<string, unknown>;    /** 脱敏后入参 */
  readonly startedAt: number;                         /** 发起毫秒时间戳 */
  readonly timer: ReturnType<typeof setTimeout>;      /** 超时定时器 */
  resolve(res: ExecRemoteToolResult): void;           /** 成功或异常完成回调 */
}

/** 单节点入站 `chat_in` 令牌桶窗口计数状态。 */
interface ChatInRateBucket {
  count: number;          /** 当前窗口内已接收条数 */
  windowStart: number;    /** 当前滑动窗口起始毫秒时间戳 */
}

/** 哈希索引查表命中条目。 */
interface TokenHashIndexEntry {
  readonly nodeId: string;          /** 所属节点 ID */
  readonly credentialId: string;    /** 命中的凭证 ID */
}

/** Hub 节点审计与对话日志查询快照。 */
export interface PeerNodeAuditSnapshot {
  readonly nodeId: string;                               /** 节点 ID */
  readonly toolAudits: readonly PeerToolAuditEntry[];    /** 工具调用审计列表 */
  readonly chatFiles: readonly string[];                 /** 每日 Markdown 日志文件名 */
  readonly recentChatLines: readonly string[];           /** 最近对话行列表 */
}

/**
 * 计算友机令牌的 SHA-256 十六进制哈希摘要（持久化与内存索引均仅存摘要）。
 * @param token 明文令牌文本。
 * @returns 64 位小写十六进制哈希。
 */
function hashPeerToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * 恒定时间比对两个 UTF-8 字符串，防止令牌逐字节泄露。
 * @param actual 请求令牌。
 * @param expected 预期令牌。
 * @returns 完全一致返回 true。
 */
function constantTimeEqual(actual: string, expected: string): boolean {
  const bufA = Buffer.from(actual, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;

  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 计算 WebSocket 原始载荷的字节长度（用于解码 JSON 前的硬上限拦截）。
 * @param rawData WS 事件传入的第一参数。
 * @returns 原始字节长度。
 */
function measureWsRawByteLength(rawData: unknown): number {
  if (typeof rawData === 'string') return Buffer.byteLength(rawData, 'utf8');
  if (Buffer.isBuffer(rawData)) return rawData.byteLength;
  if (rawData instanceof ArrayBuffer) return rawData.byteLength;

  if (Array.isArray(rawData)) {
    let sum = 0;
    for (const part of rawData) {
      if (Buffer.isBuffer(part)) {
        sum += part.byteLength;
      }
    }
    return sum;
  }
  return 0;
}

/**
 * 解码 WebSocket `message` 事件收到的原始载荷（兼容 string / Buffer / ArrayBuffer / Buffer[]）。
 * @param rawData WS 事件传入的第一参数。
 * @returns UTF-8 文本。
 */
function decodeWsPayloadText(rawData: unknown): string {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (rawData instanceof ArrayBuffer) return Buffer.from(rawData).toString('utf8');
  if (Array.isArray(rawData)) return Buffer.concat(rawData as Buffer[]).toString('utf8');

  return '';
}

/**
 * 校验并规范化用于生成邀请链接与 Hub 地址的公开基础 URL。
 * @param rawBaseUrl 用户提供的 Hub 公开根地址。
 * @returns 去除末尾斜杠后的规范 URL 字符串。
 */
function normalizePublicBaseUrl(rawBaseUrl: unknown): string {
  if (typeof rawBaseUrl !== 'string' || rawBaseUrl.trim().length === 0) {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'publicBaseUrl 必须为非空 URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', `非法的 publicBaseUrl：${rawBaseUrl}`);
  }

  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'publicBaseUrl 禁止携带账号密码、查询参数或片段');
  }

  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && security.isLoopbackHostLiteral(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new typesMod.PeerNodeError(400, 'INSECURE_URL', 'publicBaseUrl 仅支持 https://（本机测试允许回环 http://）');
  }
  return parsed.toString().replace(/\/+$/u, '');
}

/**
 * 递归脱敏并清理远程工具入参，供 `audit-tools.jsonl` 持久化落盘。
 * @param rawArgs 原始参数对象。
 * @returns 经 SEC-02 脱敏后的纯对象快照。
 */
function sanitizeAuditArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const keyMasked = security.maskSecretKeys(rawArgs);
  const scrub = (node: unknown): unknown => {
    if (typeof node === 'string') return security.maskInlineSecrets(node);
    if (Array.isArray(node)) return node.map((item) => scrub(item));
    if (node === null || typeof node !== 'object') return node;

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = scrub(v);
    }
    return out;
  };
  const result = scrub(keyMasked);
  if (checks.isRecord(result)) return result;

  return {};
}

/**
 * 安全读取记录里的非空裁剪字符串（缺失或非字符串返回回退值）。
 * @param rawVal 未知值。
 * @param fallback 默认回退字符串。
 * @returns 非空裁剪串或回退值。
 */
function readNonEmptyString(rawVal: unknown, fallback: string): string {
  if (typeof rawVal === 'string' && rawVal.trim().length > 0) return rawVal.trim();

  return fallback;
}

/**
 * 构造 Mode A 严格按好友隔离的确定性会话 ID：`ses_peer_<targetBotId>_<nodeId>`。
 * @param targetBotId Hub 侧强绑定的目标机器人 ID。
 * @param nodeId 友机节点唯一 ID。
 * @returns 确定性隔离会话 ID。
 */
export function buildModeAPeerSessionId(targetBotId: string, nodeId: string): string {
  const safeBot = targetBotId.trim().replace(/[\s/\\:*?"<>|\0\r\n]+/gu, '_');
  const safeNode = scaffoldMod.validatePeerNodeId(nodeId);
  return `ses_peer_${safeBot}_${safeNode}`;
}

/** 离线可缓存的 Hub 下行聊天帧联合类型。 */
type OutboundPeerChatFrame = PeerWsChatOutFrame | PeerWsChatReplyFrame;

/**
 * 校验并规整可选的目标机器人 ID 字符串（缺失/空串返回 undefined，超长或含控制/路径符抛错）。
 * @param rawVal 原始入参值。
 * @returns 裁剪后的合法目标机器人 ID 或 undefined。
 */
function normalizeOptionalTargetBotId(rawVal: unknown): string | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;

  if (typeof rawVal !== 'string') {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'targetBotId 必须为字符串');
  }

  const trimmed = rawVal.trim();
  if (trimmed.length === 0) return undefined;

  if (trimmed.length > 128 || /[\0\r\n/\\]/u.test(trimmed)) {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'targetBotId 长度超限或包含非法控制字符/路径分隔符');
  }
  return trimmed;
}

/**
 * 校验并规整可选的目标机器人展示名称。
 * @param rawVal 原始入参值。
 * @returns 裁剪后的合法展示名或 undefined。
 */
function normalizeOptionalTargetBotName(rawVal: unknown): string | undefined {
  if (rawVal === undefined || rawVal === null) return undefined;

  if (typeof rawVal !== 'string') {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'targetBotName 必须为字符串');
  }

  const trimmed = rawVal.trim();
  if (trimmed.length === 0) return undefined;

  if (trimmed.length > 120 || /[\0\r\n]/u.test(trimmed)) {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'targetBotName 长度超限或包含非法控制字符');
  }
  return trimmed;
}

/**
 * Hub 端友机节点控制面、邀请分发、审计持久化与反向 WebSocket 消息路由器。
 */
export class HubService {
  private readonly ctx: cordis.Context;                                            /** Cordis 上下文句柄 */
  private readonly nodesById = new Map<string, PeerNodeRecord>();                  /** nodeId → 节点完整记录 */
  private readonly tokenHashIndex = new Map<string, TokenHashIndexEntry>();        /** sha256(token) → 节点凭证索引 */
  private readonly invitesByCode = new Map<string, PeerInviteRecord>();            /** code → 邀请记录 */
  private readonly activeSockets = new Map<string, PeerSocketLike>();              /** nodeId → 在线反向 WS */
  private readonly activeSocketCredentialIds = new Map<string, string>();          /** nodeId → 在线 WS 绑定凭证 ID */
  private readonly socketAlive = new Map<string, boolean>();                       /** nodeId → WS 最近探测活性标记 */
  private readonly pendingChatOut = new Map<string, OutboundPeerChatFrame[]>();    /** 离线待推消息队列 */
  private readonly relayRequestIdByMessageId = new Map<string, string>();          /** relayMessageId → requestId */
  private readonly pendingToolCalls = new Map<string, PendingToolExecution>();     /** 挂起待返回工具调用 */
  private readonly chatInBuckets = new Map<string, ChatInRateBucket>();            /** nodeId → chat_in 速率桶 */
  private lastSeenDirty = false;                                                   /** 节点活跃时间待写盘脏标记 */
  private lastSeenFlushTimer: ReturnType<typeof setInterval> | undefined;          /** lastSeenAt 节流写盘定时器 */
  private livenessTimer: ReturnType<typeof setInterval> | undefined;               /** Hub 30s WS 活性探测定时器 */
  private disposed = false;                                                        /** 服务销毁状态标记 */

  /**
   * 构造 Hub 侧管理服务并从 `<dataDir>/peers/` 恢复持久化节点与邀请列表。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    this.ctx = ctx;
    this.loadPersistedState();
    this.startBackgroundTimers();
  }

  /**
   * 启动 `lastSeenAt` 节流持久化定时器与 30s WebSocket 活性巡检定时器（均设为 unref）。
   */
  private startBackgroundTimers(): void {
    this.lastSeenFlushTimer = setInterval(() => {
      this.flushDirtyLastSeen();
    }, LAST_SEEN_FLUSH_INTERVAL_MS);
    this.lastSeenFlushTimer.unref?.();

    this.livenessTimer = setInterval(() => {
      this.runSocketLivenessSweep();
    }, HUB_WS_PING_INTERVAL_MS);
    this.livenessTimer.unref?.();
  }

  /**
   * 若内存中的 `lastSeenAt` 发生更新，则批量刷盘一次 `nodes.json`。
   */
  private flushDirtyLastSeen(): void {
    if (!this.lastSeenDirty || this.disposed) return;

    this.lastSeenDirty = false;
    try {
      this.persistNodes();
    } catch {
      this.lastSeenDirty = true;
    }
  }

  /**
   * 每 30s 向在线 Spoke 发送心跳探测帧，连续未响应则强制断链并结算挂起工具。
   */
  private runSocketLivenessSweep(): void {
    if (this.disposed) return;

    const now = Date.now();
    for (const [nodeId, sock] of Array.from(this.activeSockets.entries())) {
      const alive = this.socketAlive.get(nodeId) !== false;
      if (!alive) {
        this.disconnectNodeSocket(nodeId, 4001, 'Heartbeat ping timeout');
        this.rejectPendingToolsForNode(nodeId, '友机心跳超时断开');
        continue;
      }
      this.socketAlive.set(nodeId, false);
      this.safeSendFrame(sock, { type: 'ping', ts: now });
      try {
        sock.ping?.();
      } catch {
        //G 忽略非原生 ws 桩缺失 ping 方法的异常。
      }
    }
  }

  /**
   * 根据全量节点凭证列表重建 O(1) SHA-256 哈希查找索引。
   */
  private rebuildTokenHashIndex(): void {
    this.tokenHashIndex.clear();
    for (const node of this.nodesById.values()) {
      if (node.status === 'revoked') {
        continue;
      }
      const creds = node.credentials ?? [];
      for (const cred of creds) {
        if (!cred.revoked && cred.tokenHash.length === 64) {
          this.tokenHashIndex.set(cred.tokenHash, {
            nodeId: node.nodeId,
            credentialId: cred.id,
          });
        }
      }
    }
  }

  /**
   * 获取指定节点在 Hub 侧的专属审计与连续性根目录（`<dataDir>/peers/<nodeId>`）。
   * @param nodeId 已通过安全校验的节点 ID。
   * @returns 节点专属目录绝对路径。
   */
  getNodeAuditDir(nodeId: string): string {
    const safeId = scaffoldMod.validatePeerNodeId(nodeId);
    return path.join(this.ctx.resources.root, 'peers', safeId);
  }

  /**
   * 获取 `<dataDir>/peers/nodes.json` 持久化文件路径。
   * @returns `nodes.json` 绝对路径。
   */
  private getNodesFilePath(): string {
    return path.join(this.ctx.resources.root, 'peers', 'nodes.json');
  }

  /**
   * 获取 `<dataDir>/peers/invites.json` 持久化文件路径。
   * @returns `invites.json` 绝对路径。
   */
  private getInvitesFilePath(): string {
    return path.join(this.ctx.resources.root, 'peers', 'invites.json');
  }

  /**
   * 解析持久化文件中的单个节点记录并迁移旧版明文 `peerToken` 为 SHA-256 凭证哈希。
   * @param item 未知节点 JSON 对象。
   * @returns 校验通过的节点记录或 undefined。
   */
  private parsePersistedNodeRecord(item: unknown): PeerNodeRecord | undefined {
    if (!checks.isRecord(item) || typeof item.nodeId !== 'string') return undefined;

    const safeId = scaffoldMod.validatePeerNodeId(item.nodeId);
    const allowedTools = scaffoldMod.normalizeAllowedPeerTools(item.allowedTools, false);
    let status: PeerNodeRecord['status'] = 'active';
    if (item.status === 'paused' || item.status === 'revoked') {
      status = item.status;
    }

    let createdAt = Date.now();
    if (typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)) {
      createdAt = item.createdAt;
    }
    let updatedAt = Date.now();
    if (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)) {
      updatedAt = item.updatedAt;
    }
    let lastSeenAt: number | null = null;
    if (typeof item.lastSeenAt === 'number' && Number.isFinite(item.lastSeenAt)) {
      lastSeenAt = item.lastSeenAt;
    }

    const credentials: PeerNodeCredential[] = [];
    if (status !== 'revoked' && Array.isArray(item.credentials)) {
      for (const rawCred of item.credentials) {
        if (!checks.isRecord(rawCred)) {
          continue;
        }
        if (typeof rawCred.id !== 'string' || typeof rawCred.tokenHash !== 'string') {
          continue;
        }
        if (!/^[a-f0-9]{64}$/iu.test(rawCred.tokenHash)) {
          continue;
        }
        let credTs = createdAt;
        if (typeof rawCred.createdAt === 'number' && Number.isFinite(rawCred.createdAt)) {
          credTs = rawCred.createdAt;
        }
        credentials.push({
          id: rawCred.id,
          tokenHash: rawCred.tokenHash.toLowerCase(),
          createdAt: credTs,
          revoked: rawCred.revoked === true,
        });
      }
    }

    //M 兼容旧版明文 peerToken 落盘迁移：单向哈希入 credentials 并清空明文。
    if (status !== 'revoked' && credentials.length === 0 && typeof item.peerToken === 'string') {
      const legacyToken = item.peerToken.trim();
      if (legacyToken.length > 0) {
        credentials.push({
          id: `legacy_${crypto.randomBytes(4).toString('hex')}`,
          tokenHash: hashPeerToken(legacyToken),
          createdAt,
          revoked: false,
        });
      }
    }

    let targetBotId: string | undefined;
    if (typeof item.targetBotId === 'string' && item.targetBotId.trim().length > 0) {
      targetBotId = item.targetBotId.trim();
    }
    let targetBotName: string | undefined;
    if (typeof item.targetBotName === 'string' && item.targetBotName.trim().length > 0) {
      targetBotName = item.targetBotName.trim();
    }

    return {
      nodeId: safeId,
      displayName: readNonEmptyString(item.displayName, safeId),
      workerId: readNonEmptyString(item.workerId, `peer-${safeId}`),
      ...(targetBotId !== undefined && { targetBotId }),
      ...(targetBotName !== undefined && { targetBotName }),
      peerToken: '',
      credentials,
      status,
      allowedTools,
      createdAt,
      updatedAt,
      lastSeenAt,
    };
  }

  /**
   * 从磁盘恢复已保存的友机节点与邀请表（单条异常隔离且损坏文件自动备份）。
   */
  private loadPersistedState(): void {
    const nodesPath = this.getNodesFilePath();
    if (fs.existsSync(nodesPath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(nodesPath, 'utf8'));
        let list: unknown[] = [];
        if (checks.isRecord(parsed) && Array.isArray(parsed.nodes)) {
          list = parsed.nodes;
        }
        for (const item of list) {
          try {
            const rec = this.parsePersistedNodeRecord(item);
            if (rec !== undefined) {
              this.nodesById.set(rec.nodeId, rec);
            }
          } catch {
            //G 单条坏记录仅跳过该条目，严禁丢弃其余正常节点。
          }
        }
      } catch {
        //G 状态文件整体损坏时先保留备份，避免后续写入直接覆盖原现场。
        try {
          fs.copyFileSync(nodesPath, `${nodesPath}.corrupt.${String(Date.now())}`);
        } catch {
          //G 忽略备份失败。
        }
      }
    }
    this.rebuildTokenHashIndex();

    const invitesPath = this.getInvitesFilePath();
    if (fs.existsSync(invitesPath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(invitesPath, 'utf8'));
        let list: unknown[] = [];
        if (checks.isRecord(parsed) && Array.isArray(parsed.invites)) {
          list = parsed.invites;
        }
        for (const item of list) {
          try {
            if (!checks.isRecord(item) || typeof item.code !== 'string' || typeof item.nodeId !== 'string') {
              continue;
            }
            if (!typesMod.SAFE_INVITE_CODE_RE.test(item.code.trim())) {
              continue;
            }
            const safeNodeId = scaffoldMod.validatePeerNodeId(item.nodeId);
            let publicBaseUrl = '';
            if (typeof item.publicBaseUrl === 'string') {
              publicBaseUrl = item.publicBaseUrl;
            }
            let inviteUrl = '';
            if (typeof item.inviteUrl === 'string') {
              inviteUrl = item.inviteUrl;
            }
            let expiresAt = 0;
            if (typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)) {
              expiresAt = item.expiresAt;
            }
            let maxUses = 1;
            if (typeof item.maxUses === 'number' && Number.isFinite(item.maxUses)) {
              maxUses = item.maxUses;
            }
            let usedCount = 0;
            if (typeof item.usedCount === 'number' && Number.isFinite(item.usedCount)) {
              usedCount = item.usedCount;
            }
            let createdAt = Date.now();
            if (typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)) {
              createdAt = item.createdAt;
            }
            let invTargetBotId: string | undefined;
            if (typeof item.targetBotId === 'string' && item.targetBotId.trim().length > 0) {
              invTargetBotId = item.targetBotId.trim();
            }
            let invTargetBotName: string | undefined;
            if (typeof item.targetBotName === 'string' && item.targetBotName.trim().length > 0) {
              invTargetBotName = item.targetBotName.trim();
            }
            const rec: PeerInviteRecord = {
              code: item.code.trim(),
              nodeId: safeNodeId,
              ...(invTargetBotId !== undefined && { targetBotId: invTargetBotId }),
              ...(invTargetBotName !== undefined && { targetBotName: invTargetBotName }),
              publicBaseUrl,
              inviteUrl,
              expiresAt,
              maxUses,
              usedCount,
              revoked: item.revoked === true,
              createdAt,
            };
            this.invitesByCode.set(rec.code, rec);
          } catch {
            //G 跳过单条损坏邀请。
          }
        }
      } catch {
        try {
          fs.copyFileSync(invitesPath, `${invitesPath}.corrupt.${String(Date.now())}`);
        } catch {
          //G 忽略备份失败。
        }
      }
    }
  }

  /**
   * 原子持久化全量节点记录至 `<dataDir>/peers/nodes.json`。
   */
  private persistNodes(): void {
    const payload = JSON.stringify({ version: 1, nodes: Array.from(this.nodesById.values()) }, null, 2);
    scaffoldMod.writeFileAtomicSecure(this.getNodesFilePath(), payload);
  }

  /**
   * 原子持久化全量邀请记录至 `<dataDir>/peers/invites.json`。
   */
  private persistInvites(): void {
    const payload = JSON.stringify({ version: 1, invites: Array.from(this.invitesByCode.values()) }, null, 2);
    scaffoldMod.writeFileAtomicSecure(this.getInvitesFilePath(), payload);
  }

  /**
   * 依据可选 `targetBotId` / `targetBotName` 结合当前运行态 `bots` 服务归一化目标机器人绑定。
   * @param rawBotId 可选目标机器人 ID 或名称。
   * @param rawBotName 可选覆盖展示名称。
   * @returns 归一化后的 `{ targetBotId, targetBotName }`（均为空时返回空对象）。
   */
  private resolveTargetBotBinding(
    rawBotId: unknown,
    rawBotName: unknown,
  ): { readonly targetBotId?: string; readonly targetBotName?: string } {
    const cleanId = normalizeOptionalTargetBotId(rawBotId);
    const cleanName = normalizeOptionalTargetBotName(rawBotName);
    if (cleanId === undefined) return {};

    const botsSvc = this.ctx.get('bots');
    const matchedBot = botsSvc?.getBot(cleanId);
    if (matchedBot !== undefined) {
      return {
        targetBotId: matchedBot.id,
        targetBotName: cleanName ?? matchedBot.name,
      };
    }
    return {
      targetBotId: cleanId,
      targetBotName: cleanName ?? cleanId,
    };
  }

  /**
   * 将完整节点记录脱敏映射为对外安全摘要（绝不包含 `peerToken` 明文）。
   * @param rec 内部持久化节点记录。
   * @returns 脱敏且含实时在线/队列计数的新摘要对象。
   */
  private toNodeSummary(rec: PeerNodeRecord): PeerNodeSummary {
    const sock = this.activeSockets.get(rec.nodeId);
    const isOnline = sock !== undefined && sock.readyState === 1;
    const queued = this.pendingChatOut.get(rec.nodeId)?.length ?? 0;
    let resolvedBotName = rec.targetBotName;
    if (rec.targetBotId !== undefined) {
      const liveBot = this.ctx.get('bots')?.getBot(rec.targetBotId);
      if (liveBot !== undefined) {
        resolvedBotName = liveBot.name;
      }
    }
    return {
      nodeId: rec.nodeId,
      displayName: rec.displayName,
      workerId: rec.workerId,
      ...(rec.targetBotId !== undefined && { targetBotId: rec.targetBotId }),
      ...(resolvedBotName !== undefined && { targetBotName: resolvedBotName }),
      status: rec.status,
      allowedTools: [...rec.allowedTools],
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      lastSeenAt: rec.lastSeenAt,
      online: isOnline,
      queuedMessages: queued,
    };
  }

  /**
   * 创建新的远端友机节点，签发 48 位加密随机 `peer_token`，并自动初始化审计与 3 目录连续性骨架。
   * @param input 节点 ID、展示名、绑定 Worker ID、可选目标 Bot 与允许工具列表入参对象（`#783`）。
   * @returns 脱敏后的友机节点摘要。
   */
  createNode(input: CreatePeerNodeInput): PeerNodeSummary {
    const nodeId = scaffoldMod.validatePeerNodeId(input.nodeId);
    if (this.nodesById.has(nodeId)) {
      throw new typesMod.PeerNodeError(409, 'NODE_EXISTS', `友机节点 ${nodeId} 已存在`);
    }

    let displayName = nodeId;
    if (typeof input.displayName === 'string' && input.displayName.trim().length > 0) {
      const cleanName = input.displayName.trim();
      if (cleanName.length > 120 || /[\0\r\n]/u.test(cleanName)) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'displayName 长度或字符非法');
      }
      displayName = cleanName;
    }

    const botBinding = this.resolveTargetBotBinding(input.targetBotId, input.targetBotName);
    this.assertNoPeerSessionCollision({
      nodeId,
      targetBotId: botBinding.targetBotId,
    });

    let workerId = `peer-${nodeId}`;
    if (botBinding.targetBotId !== undefined) {
      const exclusiveInfo = this.ctx.get('relay')?.getExclusiveHelperInfo(botBinding.targetBotId);
      if (exclusiveInfo !== undefined) {
        workerId = exclusiveInfo.workerId;
      }
    }
    if (typeof input.workerId === 'string' && input.workerId.trim().length > 0) {
      const cleanWorker = input.workerId.trim();
      if (cleanWorker.length > 64 || /[\0\r\n]/u.test(cleanWorker)) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'workerId 长度或字符非法');
      }
      workerId = cleanWorker;
    }

    const allowedTools = scaffoldMod.normalizeAllowedPeerTools(input.allowedTools, true);
    const initialToken = `jbp_${crypto.randomBytes(24).toString('hex')}`;
    const now = Date.now();
    const rec: PeerNodeRecord = {
      nodeId,
      displayName,
      workerId,
      ...(botBinding.targetBotId !== undefined && { targetBotId: botBinding.targetBotId }),
      ...(botBinding.targetBotName !== undefined && { targetBotName: botBinding.targetBotName }),
      peerToken: '',
      credentials: [
        {
          id: `cred_${crypto.randomBytes(6).toString('hex')}`,
          tokenHash: hashPeerToken(initialToken),
          createdAt: now,
          revoked: false,
        },
      ],
      status: 'active',
      allowedTools,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: null,
    };
    this.nodesById.set(nodeId, rec);
    this.rebuildTokenHashIndex();
    this.persistNodes();

    const auditDir = this.getNodeAuditDir(nodeId);
    scaffoldMod.ensurePeerContextScaffold({ scope: 'hub', nodeId, nodeDir: auditDir });
    return this.toNodeSummary(rec);
  }

  /**
   * 列出当前登记的全部友机节点摘要（含实时在线状态与积压条数，零泄露凭证）。
   * @returns 按创建时间升序排列的节点摘要列表。
   */
  listNodes(): PeerNodeSummary[] {
    const out: PeerNodeSummary[] = [];
    for (const rec of this.nodesById.values()) {
      out.push(this.toNodeSummary(rec));
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  /**
   * 查询单个友机节点的脱敏安全摘要（不存在返回 undefined）。
   * @param nodeId 节点 ID。
   * @returns 节点摘要或 undefined。
   */
  getNodeSummary(nodeId: string): PeerNodeSummary | undefined {
    const cleanId = scaffoldMod.validatePeerNodeId(nodeId);
    const rec = this.nodesById.get(cleanId);
    if (rec === undefined) return undefined;

    return this.toNodeSummary(rec);
  }

  /**
   * 获取指定节点在 Hub 侧的 3 目录紧凑连续性索引（`soul/` + `memory/` + `skills/`）。
   * @param nodeId 节点 ID。
   * @returns 紧凑连续性索引快照。
   */
  getNodeContextIndex(nodeId: string): PeerContextIndexSnapshot {
    const cleanId = scaffoldMod.validatePeerNodeId(nodeId);
    const rec = this.nodesById.get(cleanId);
    if (rec === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${cleanId}`);
    }
    return scaffoldMod.loadPeerContextIndex({
      scope: 'hub',
      nodeId: cleanId,
      nodeDir: this.getNodeAuditDir(cleanId),
    });
  }

  /**
   * 启停或永久吊销友机节点状态（支持一键熔断：paused / revoked 时立即通知取消工具、断链、清队列并作废邀请）。
   * @param nodeId 目标节点 ID。
   * @param status 新生命周期状态（`active` | `paused` | `revoked`）。
   * @param options 可选操作参数（例如恢复时显式轮换令牌 `rotateToken`）。
   * @returns 更新后的节点摘要。
   */
  setNodeStatus(
    nodeId: string,
    status: PeerNodeStatus,
    options?: { readonly rotateToken?: boolean },
  ): PeerNodeSummary {
    const cleanId = scaffoldMod.validatePeerNodeId(nodeId);
    if (!typesMod.PEER_NODE_STATUSES.includes(status)) {
      throw new typesMod.PeerNodeError(400, 'BAD_STATUS', `非法的节点状态：${String(status)}`);
    }

    const existing = this.nodesById.get(cleanId);
    if (existing === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${cleanId}`);
    }
    if (existing.status === 'revoked' && status !== 'revoked') {
      throw new typesMod.PeerNodeError(409, 'NODE_REVOKED', '节点已永久吊销，不可恢复，请新建节点');
    }

    const now = Date.now();
    let nextCredentials = existing.credentials ?? [];
    if (status === 'revoked') {
      nextCredentials = [];
    }
    if (existing.status === 'paused' && status === 'active' && options?.rotateToken === true) {
      const rotatedToken = `jbp_${crypto.randomBytes(24).toString('hex')}`;
      nextCredentials = [
        {
          id: `cred_${crypto.randomBytes(6).toString('hex')}`,
          tokenHash: hashPeerToken(rotatedToken),
          createdAt: now,
          revoked: false,
        },
      ];
    }

    const updated: PeerNodeRecord = {
      ...existing,
      status,
      peerToken: '',
      credentials: nextCredentials,
      updatedAt: now,
    };
    this.nodesById.set(cleanId, updated);
    this.rebuildTokenHashIndex();
    this.persistNodes();

    const activeCredId = this.activeSocketCredentialIds.get(cleanId);
    if (status === 'active' && activeCredId !== undefined && !nextCredentials.some((c) => c.id === activeCredId)) {
      this.sendToolCancelForNode(cleanId, 'Node token rotated');
      this.disconnectNodeSocket(cleanId, 4003, 'Node token rotated');
      this.rejectPendingToolsForNode(cleanId, '节点凭证已轮换，原有连接已断开');
    }

    if (status !== 'active') {
      this.sendToolCancelForNode(cleanId, `Node status changed to ${status}`);
      this.disconnectNodeSocket(cleanId, 4003, `Node status changed to ${status}`);
      this.rejectPendingToolsForNode(cleanId, `节点已被切换为 ${status}`);
      this.pendingChatOut.delete(cleanId);

      let invitesModified = false;
      for (const [code, inv] of this.invitesByCode.entries()) {
        if (inv.nodeId === cleanId && !inv.revoked) {
          this.invitesByCode.set(code, { ...inv, revoked: true });
          invitesModified = true;
        }
      }
      if (invitesModified) {
        this.persistInvites();
      }
    }
    return this.toNodeSummary(updated);
  }

  /**
   * 轮换指定友机节点的全部反向连接凭证，立即踢下线旧连接并吊销过往 `peer_token`。
   * @param nodeId 目标节点 ID。
   * @returns 更新后的脱敏节点摘要。
   */
  rotateNodeToken(nodeId: string): PeerNodeSummary {
    const cleanId = scaffoldMod.validatePeerNodeId(nodeId);
    const existing = this.nodesById.get(cleanId);
    if (existing === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${cleanId}`);
    }
    if (existing.status === 'revoked') {
      throw new typesMod.PeerNodeError(409, 'NODE_REVOKED', '节点已永久吊销，无法轮换令牌');
    }

    const now = Date.now();
    const freshToken = `jbp_${crypto.randomBytes(24).toString('hex')}`;
    const updated: PeerNodeRecord = {
      ...existing,
      peerToken: '',
      credentials: [
        {
          id: `cred_${crypto.randomBytes(6).toString('hex')}`,
          tokenHash: hashPeerToken(freshToken),
          createdAt: now,
          revoked: false,
        },
      ],
      updatedAt: now,
    };
    this.nodesById.set(cleanId, updated);
    this.rebuildTokenHashIndex();
    this.persistNodes();

    this.sendToolCancelForNode(cleanId, 'Node token rotated');
    this.disconnectNodeSocket(cleanId, 4003, 'Node token rotated');
    this.rejectPendingToolsForNode(cleanId, '节点凭证已轮换，原有连接已断开');
    return this.toNodeSummary(updated);
  }

  /**
   * 为活跃友机节点生成限时且限次消费的加密随机邀请码与一键配置 URL（`/jb-cfg/<code>`）。
   * @param input 包含 `nodeId`、`publicBaseUrl`、可选 `ttlHours` 与 `maxUses` 的单对象入参（`#783`）。
   * @returns 新生成的持久化邀请记录。
   */
  createInvite(input: CreatePeerInviteInput): PeerInviteRecord {
    const nodeId = scaffoldMod.validatePeerNodeId(input.nodeId);
    const node = this.nodesById.get(nodeId);
    if (node === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${nodeId}`);
    }
    if (node.status !== 'active') {
      throw new typesMod.PeerNodeError(403, 'NODE_INACTIVE', `节点 ${nodeId} 当前状态为 ${node.status}，无法签发邀请`);
    }

    const publicBaseUrl = normalizePublicBaseUrl(input.publicBaseUrl);
    let ttlHours = 24;
    if (input.ttlHours !== undefined) {
      if (typeof input.ttlHours !== 'number' || !Number.isFinite(input.ttlHours) || input.ttlHours <= 0) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'ttlHours 必须为大于 0 的数字');
      }
      ttlHours = Math.min(input.ttlHours, 720);
    }

    let maxUses = 1;
    if (input.maxUses !== undefined) {
      if (!Number.isInteger(input.maxUses) || input.maxUses < 1) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'maxUses 必须为正整数');
      }
      maxUses = Math.min(input.maxUses, 100);
    }

    const code = crypto.randomBytes(16).toString('hex');
    const now = Date.now();

    let effectiveTargetBotId = node.targetBotId;
    let effectiveTargetBotName = node.targetBotName;
    if (input.targetBotId !== undefined) {
      const overrideBinding = this.resolveTargetBotBinding(input.targetBotId, input.targetBotName);
      effectiveTargetBotId = overrideBinding.targetBotId;
      effectiveTargetBotName = overrideBinding.targetBotName;
      if (effectiveTargetBotId !== undefined) {
        this.assertNoPeerSessionCollision({
          nodeId,
          targetBotId: effectiveTargetBotId,
          excludeNodeId: nodeId,
        });
        const updatedNode: PeerNodeRecord = {
          ...node,
          targetBotId: effectiveTargetBotId,
          targetBotName: effectiveTargetBotName,
          updatedAt: now,
        };
        this.nodesById.set(nodeId, updatedNode);
        this.persistNodes();
      }
    }
    if (effectiveTargetBotId !== undefined && effectiveTargetBotName === undefined) {
      effectiveTargetBotName = this.ctx.get('bots')?.getBot(effectiveTargetBotId)?.name ?? effectiveTargetBotId;
    }

    const record: PeerInviteRecord = {
      code,
      nodeId,
      ...(effectiveTargetBotId !== undefined && { targetBotId: effectiveTargetBotId }),
      ...(effectiveTargetBotName !== undefined && { targetBotName: effectiveTargetBotName }),
      publicBaseUrl,
      inviteUrl: `${publicBaseUrl}/jb-cfg/${code}`,
      expiresAt: now + Math.round(ttlHours * 3600_000),
      maxUses,
      usedCount: 0,
      revoked: false,
      createdAt: now,
    };
    this.invitesByCode.set(code, record);
    this.pruneStaleInvites();
    this.persistInvites();
    return record;
  }

  /**
   * 清理超出上限的已作废、已过期或已耗尽邀请记录，避免持久化表无限膨胀。
   */
  private pruneStaleInvites(): void {
    if (this.invitesByCode.size <= MAX_STORED_INVITES) return;

    const now = Date.now();
    const sorted = Array.from(this.invitesByCode.values()).sort((a, b) => a.createdAt - b.createdAt);
    for (const inv of sorted) {
      if (this.invitesByCode.size <= MAX_STORED_INVITES) {
        break;
      }
      const isInactive = inv.revoked || now >= inv.expiresAt || inv.usedCount >= inv.maxUses;
      if (isInactive) {
        this.invitesByCode.delete(inv.code);
      }
    }
  }

  /**
   * 列出当前全部邀请记录（对完整邀请码做掩码脱敏，防止管理端列表接口泄露长期携带码）。
   * @returns 脱敏后的邀请记录数组（按创建时间倒序）。
   */
  listInvites(): PeerInviteRecord[] {
    const out: PeerInviteRecord[] = [];
    for (const inv of this.invitesByCode.values()) {
      const maskedCode = `${inv.code.slice(0, 6)}***`;
      out.push({
        ...inv,
        code: maskedCode,
        inviteUrl: `${inv.publicBaseUrl}/jb-cfg/${maskedCode}`,
      });
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  /**
   * 原子校验并消费指定邀请码：核验存在性、未过期、未耗尽次数且目标节点 `active`，
   * 每次消费均独立签发一枚专属 `peer_token`（仅存 SHA-256 哈希，永不共享同一凭证），
   * 返回仅含 `peer_node:` 的专属 YAML 文本；无效一律返回 undefined（对应 HTTP 404）。
   * @param code 32 位以上随机邀请码。
   * @returns 专属 Spoke YAML 字符串或 undefined。
   */
  consumeInvite(code: string): string | undefined {
    if (typeof code !== 'string') return undefined;

    const cleanCode = code.trim();
    if (!typesMod.SAFE_INVITE_CODE_RE.test(cleanCode)) return undefined;

    const invite = this.invitesByCode.get(cleanCode);
    if (invite === undefined) return undefined;

    const now = Date.now();
    if (invite.revoked || now >= invite.expiresAt || invite.usedCount >= invite.maxUses) {
      return undefined;
    }

    const node = this.nodesById.get(invite.nodeId);
    if (node === undefined || node.status !== 'active') return undefined;

    //M 严格递增消费计数并为本次消费独立签发一枚可单独吊销/轮换的 peer_token。
    const consumed: PeerInviteRecord = {
      ...invite,
      usedCount: invite.usedCount + 1,
    };
    this.invitesByCode.set(cleanCode, consumed);
    this.persistInvites();

    const mintedToken = `jbp_${crypto.randomBytes(24).toString('hex')}`;
    const nextCred: PeerNodeCredential = {
      id: `cred_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash: hashPeerToken(mintedToken),
      createdAt: now,
      revoked: false,
    };
    const existingCreds = (node.credentials ?? []).filter((c) => !c.revoked);
    const boundedCreds = [...existingCreds.slice(-(MAX_CREDENTIALS_PER_NODE - 1)), nextCred];
    const updatedNode: PeerNodeRecord = {
      ...node,
      peerToken: '',
      credentials: boundedCreds,
      updatedAt: now,
    };
    this.nodesById.set(node.nodeId, updatedNode);
    this.rebuildTokenHashIndex();
    this.persistNodes();

    //G 若当前在线连接绑定的凭证超出保留上限而被淘汰，则立即断链并取消挂起工具。
    const activeCredId = this.activeSocketCredentialIds.get(node.nodeId);
    if (activeCredId !== undefined && !boundedCreds.some((c) => c.id === activeCredId)) {
      this.sendToolCancelForNode(node.nodeId, 'Credential pruned');
      this.disconnectNodeSocket(node.nodeId, 4003, 'Credential pruned');
      this.rejectPendingToolsForNode(node.nodeId, '节点凭证已超出保留上限并淘汰，旧连接已断开');
    }

    const effectiveTargetBotId = updatedNode.targetBotId ?? consumed.targetBotId;
    let effectiveTargetBotName = updatedNode.targetBotName ?? consumed.targetBotName;
    if (effectiveTargetBotId !== undefined) {
      const liveBot = this.ctx.get('bots')?.getBot(effectiveTargetBotId);
      if (liveBot !== undefined) {
        effectiveTargetBotName = liveBot.name;
      }
    }

    return yaml.stringify({
      peer_node: {
        mode: 'spoke',
        hub_url: consumed.publicBaseUrl,
        node_id: updatedNode.nodeId,
        peer_token: mintedToken,
        allowed_tools: [...updatedNode.allowedTools],
        ...(effectiveTargetBotId !== undefined && { target_bot_id: effectiveTargetBotId }),
        ...(effectiveTargetBotName !== undefined && { target_bot_name: effectiveTargetBotName }),
      },
    });
  }

  /**
   * 恒定时间比对校验 Spoke 反向 WebSocket 携带的 `peer_token`（O(1) SHA-256 索引 + timingSafeEqual）。
   * @param rawToken 提取自 Authorization 请求头的原始令牌。
   * @returns 校验结论（区分无效令牌与节点已被暂停/吊销）。
   */
  authenticateWsToken(rawToken: string): AuthenticateWsTokenResult {
    const token = rawToken.trim();
    if (token.length === 0) return { ok: false, reason: 'invalid_token' };

    const tokenHash = hashPeerToken(token);
    const hit = this.tokenHashIndex.get(tokenHash);
    if (hit === undefined) return { ok: false, reason: 'invalid_token' };

    const node = this.nodesById.get(hit.nodeId);
    if (node === undefined) return { ok: false, reason: 'invalid_token' };

    const matchedCred = (node.credentials ?? []).find((c) => c.id === hit.credentialId && !c.revoked);
    if (matchedCred === undefined || !constantTimeEqual(tokenHash, matchedCred.tokenHash)) {
      return { ok: false, reason: 'invalid_token' };
    }
    if (node.status !== 'active') return { ok: false, reason: 'node_inactive', node };

    return { ok: true, node, tokenHash };
  }

  /**
   * 挂接并激活已通过 `peer_token` 认证的 Spoke 反向 WebSocket 连接，
   * 先重新读取并二次校验节点最新状态与凭证哈希（消除升级窗口竞态），再下发 `auth_ok` 并冲刷离线队列。
   * @param node 已核验的活跃友机节点记录。
   * @param ws 底层 WebSocket 句柄。
   * @param presentedTokenHash 可选握手期校验通过的凭证 SHA-256 哈希。
   */
  attachSocket(node: PeerNodeRecord, ws: PeerSocketLike, presentedTokenHash?: string): void {
    if (this.disposed) {
      ws.close(1001, 'Hub shutting down');
      return;
    }

    const freshNode = this.nodesById.get(node.nodeId);
    if (freshNode === undefined || freshNode.status !== 'active') {
      ws.close(4003, 'Node no longer active');
      return;
    }
    let boundCredentialId: string | undefined;
    if (presentedTokenHash !== undefined) {
      const matchedCred = (freshNode.credentials ?? []).find(
        (c) => !c.revoked && constantTimeEqual(presentedTokenHash, c.tokenHash),
      );
      if (matchedCred === undefined) {
        ws.close(4003, 'Credential revoked or rotated');
        return;
      }
      boundCredentialId = matchedCred.id;
    }

    const prevSock = this.activeSockets.get(freshNode.nodeId);
    if (prevSock !== undefined && prevSock !== ws) {
      this.activeSocketCredentialIds.delete(freshNode.nodeId);
      try {
        prevSock.close(4000, 'Replaced by newer peer connection');
      } catch {
        //G 忽略旧连接已关闭时的异常。
      }
      try {
        prevSock.terminate?.();
      } catch {
        //G 忽略非原生 ws 桩缺失 terminate 或已销毁时的异常。
      }
    }

    this.activeSockets.set(freshNode.nodeId, ws);
    if (boundCredentialId !== undefined) {
      this.activeSocketCredentialIds.set(freshNode.nodeId, boundCredentialId);
    }
    this.socketAlive.set(freshNode.nodeId, true);
    this.touchNodeLastSeen(freshNode.nodeId);

    let liveTargetBotName = freshNode.targetBotName;
    if (freshNode.targetBotId !== undefined) {
      const liveBot = this.ctx.get('bots')?.getBot(freshNode.targetBotId);
      if (liveBot !== undefined) {
        liveTargetBotName = liveBot.name;
      }
    }
    const authOkFrame: PeerWsFrame = {
      type: 'auth_ok',
      nodeId: freshNode.nodeId,
      displayName: freshNode.displayName,
      allowedTools: [...freshNode.allowedTools],
      ...(freshNode.targetBotId !== undefined && { targetBotId: freshNode.targetBotId }),
      ...(liveTargetBotName !== undefined && { targetBotName: liveTargetBotName }),
      serverTime: Date.now(),
    };
    this.safeSendFrame(ws, authOkFrame);

    //M 重连后按 FIFO 顺序补发离线期间积压的回复消息。
    const queuedFrames = this.pendingChatOut.get(freshNode.nodeId);
    if (queuedFrames !== undefined && queuedFrames.length > 0) {
      this.pendingChatOut.delete(freshNode.nodeId);
      for (let idx = 0; idx < queuedFrames.length; idx += 1) {
        const sentOk = this.safeSendFrame(ws, queuedFrames[idx]);
        if (!sentOk) {
          this.pendingChatOut.set(freshNode.nodeId, queuedFrames.slice(idx));
          break;
        }
      }
    }

    ws.on('pong', () => {
      if (this.activeSockets.get(freshNode.nodeId) === ws) {
        this.socketAlive.set(freshNode.nodeId, true);
      }
    });
    ws.on('message', (rawData: unknown) => {
      this.handleWsMessage(freshNode.nodeId, ws, rawData);
    });
    ws.on('close', () => {
      if (this.activeSockets.get(freshNode.nodeId) === ws) {
        this.activeSockets.delete(freshNode.nodeId);
        this.activeSocketCredentialIds.delete(freshNode.nodeId);
        this.socketAlive.delete(freshNode.nodeId);
        this.rejectPendingToolsForNode(freshNode.nodeId, '友机反向 WebSocket 连接已断开');
      }
    });
    ws.on('error', () => {
      if (this.activeSockets.get(freshNode.nodeId) === ws) {
        this.activeSockets.delete(freshNode.nodeId);
        this.activeSocketCredentialIds.delete(freshNode.nodeId);
        this.socketAlive.delete(freshNode.nodeId);
        this.rejectPendingToolsForNode(freshNode.nodeId, '友机反向 WebSocket 连接发生传输错误');
      }
    });
  }

  /**
   * 从 Hub 主动向指定友机节点推送一条文本消息（在线直推 + 离线排队 + 落盘每日 Markdown 审计日志）。
   * @param input 包含 `nodeId`、`text` 与可选关联字段的单对象入参（`#783`）。
   * @returns 是否实时发出及投递消息 ID。
   */
  sendToPeer(input: SendToPeerInput): { readonly delivered: boolean; readonly messageId: string } {
    const nodeId = scaffoldMod.validatePeerNodeId(input.nodeId);
    const node = this.nodesById.get(nodeId);
    if (node === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${nodeId}`);
    }
    if (node.status !== 'active') {
      throw new typesMod.PeerNodeError(403, 'NODE_INACTIVE', `友机节点 ${nodeId} 当前状态为 ${node.status}，禁止发送消息`);
    }
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', '发送消息正文 text 不能为空');
    }
    if (input.requireFromWorker !== undefined) {
      const cleanExpectedWorker = input.requireFromWorker.trim();
      if (cleanExpectedWorker.length === 0 || cleanExpectedWorker !== node.workerId) {
        throw new security.SecurityError('SEC-01', 403, '消息发送方 Worker 与友机节点绑定身份不一致');
      }
    }

    const cleanText = input.text.trim();
    const now = Date.now();
    const messageId = `pout_${crypto.randomUUID()}`;
    const senderLabel = input.fromWorker?.trim() || node.workerId;

    scaffoldMod.appendDailyChatMarkdown({
      baseDir: this.getNodeAuditDir(nodeId),
      senderLabel: `AI (${senderLabel})`,
      text: cleanText,
      timestamp: now,
    });

    const frame: PeerWsChatOutFrame = {
      type: 'chat_out',
      id: messageId,
      text: cleanText,
      timestamp: now,
      fromWorker: senderLabel,
      replyToMessageId: input.replyToMessageId,
    };

    const sock = this.activeSockets.get(nodeId);
    let delivered = false;
    if (sock !== undefined && sock.readyState === 1) {
      delivered = this.safeSendFrame(sock, frame);
    }

    if (!delivered && input.enqueueIfOffline !== false) {
      const queue = this.pendingChatOut.get(nodeId) ?? [];
      if (queue.length >= MAX_QUEUED_CHAT_OUT) {
        queue.shift();
      }
      queue.push(frame);
      this.pendingChatOut.set(nodeId, queue);
    }

    if (!this.disposed) {
      this.ctx.emit('peer-node/chat-out', {
        nodeId,
        text: cleanText,
        delivered,
        timestamp: now,
      });
    }
    return { delivered, messageId };
  }

  /**
   * 校验候选 `(nodeId, targetBotId)` 生成的 Mode A / 传统隔离会话 ID 是否与任何其他未吊销（active / paused）节点冲突。
   * 彻底防止含下划线 ID（如 `sales` + `vip_alice` 与 `sales_vip` + `alice`）或 Mode A 与传统 `chat_in` 跨好友串会话。
   * @param input 候选节点 ID、可选目标机器人 ID 与可选排除自身节点 ID（单对象入参 `#783`）。
   */
  private assertNoPeerSessionCollision(input: {
    readonly nodeId: string;            /** 候选友机节点唯一 ID */
    readonly targetBotId?: string;      /** 可选绑定的目标机器人 ID */
    readonly excludeNodeId?: string;    /** 可选重绑定场景下排除检查的自身节点 ID */
  }): void {
    const candidateSids = new Set<string>([`ses_peer_${input.nodeId}`]);
    if (input.targetBotId !== undefined && input.targetBotId.trim().length > 0) {
      candidateSids.add(buildModeAPeerSessionId(input.targetBotId, input.nodeId));
    }

    for (const existing of this.nodesById.values()) {
      if (existing.status === 'revoked') {
        continue;
      }
      if (input.excludeNodeId !== undefined && existing.nodeId === input.excludeNodeId) {
        continue;
      }
      const existingSids: string[] = [`ses_peer_${existing.nodeId}`];
      if (existing.targetBotId !== undefined && existing.targetBotId.trim().length > 0) {
        existingSids.push(buildModeAPeerSessionId(existing.targetBotId, existing.nodeId));
      }
      for (const existingSid of existingSids) {
        if (candidateSids.has(existingSid)) {
          throw new typesMod.PeerNodeError(
            409,
            'PEER_SESSION_COLLISION',
            `节点 ${input.nodeId} 的隔离会话 ID（${existingSid}）与现有节点 ${existing.nodeId} 冲突，请更换节点 ID 或目标机器人`,
          );
        }
      }
    }
  }

  /**
   * 依据 Mode A 隔离会话 ID（`ses_peer_<targetBotId>_<nodeId>`）反向查找匹配的唯一活跃友机节点记录；
   * 若匹配超过 1 个节点则严格 fail-closed 返回 undefined，杜绝跨好友错发。
   * @param sessionId 会话 ID。
   * @param botId 可选当前会话绑定的机器人 ID。
   * @returns 唯一匹配的活跃节点记录或 undefined。
   */
  resolveNodeForPeerSession(sessionId: string, botId?: string): PeerNodeRecord | undefined {
    const cleanSid = sessionId.trim();
    if (!cleanSid.startsWith('ses_peer_')) return undefined;

    const cleanBotId = botId?.trim() ?? '';
    const matches: PeerNodeRecord[] = [];
    for (const node of this.nodesById.values()) {
      if (node.status !== 'active') {
        continue;
      }
      if (node.targetBotId !== undefined) {
        if (buildModeAPeerSessionId(node.targetBotId, node.nodeId) === cleanSid) {
          matches.push(node);
        }
        continue;
      }
      if (cleanBotId.length > 0 && buildModeAPeerSessionId(cleanBotId, node.nodeId) === cleanSid) {
        matches.push(node);
      }
    }
    if (matches.length !== 1) {
      if (matches.length > 1) {
        const matchedIds = matches.map((m) => m.nodeId).join(', ');
        console.error(`[peer-node] 会话 ${cleanSid} 命中多个活跃友机节点（${matchedIds}），已按 fail-closed 阻断转发`);
      }
      return undefined;
    }
    return matches[0];
  }

  /**
   * 向指定友机节点推送 Mode A 终态完整回复帧（`chat_reply`，支持 AI 助手回复与主机负责人随时插话）。
   * 严格校验节点活跃态与发信 Worker 归属（允许节点绑定的 `workerId` 或 `targetBotId` 的独占助手，阻断无关 Worker 越权）。
   * @param input 目标节点、正文、发送角色/名称及可选请求关联字段（`#783`）。
   * @returns 是否实时发出及投递消息 ID。
   */
  sendChatReplyToPeer(input: SendChatReplyToPeerInput): { readonly delivered: boolean; readonly messageId: string } {
    const nodeId = scaffoldMod.validatePeerNodeId(input.nodeId);
    const node = this.nodesById.get(nodeId);
    if (node === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${nodeId}`);
    }
    if (node.status !== 'active') {
      throw new typesMod.PeerNodeError(403, 'NODE_INACTIVE', `友机节点 ${nodeId} 当前状态为 ${node.status}，禁止发送消息`);
    }
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', '发送消息正文 text 不能为空');
    }

    if (input.requireFromWorker !== undefined) {
      const cleanExpectedWorker = input.requireFromWorker.trim();
      let targetExclusiveWorker: string | undefined;
      if (node.targetBotId !== undefined) {
        targetExclusiveWorker = this.ctx.get('relay')?.getExclusiveHelperInfo(node.targetBotId)?.workerId;
      }
      const matchesNodeWorker = cleanExpectedWorker.length > 0 && cleanExpectedWorker === node.workerId;
      const matchesExclusiveHelper =
        cleanExpectedWorker.length > 0
        && targetExclusiveWorker !== undefined
        && cleanExpectedWorker === targetExclusiveWorker;
      if (!matchesNodeWorker && !matchesExclusiveHelper) {
        throw new security.SecurityError('SEC-01', 403, '消息发送方 Worker 与友机节点绑定身份不一致');
      }
    }

    const cleanText = input.text.trim();
    const now = Date.now();
    const messageId = `prpl_${crypto.randomUUID()}`;
    const effectiveBotId = input.botId?.trim() || node.targetBotId || '';
    let defaultSenderName = node.targetBotName || '远程助手';
    if (input.sender === 'owner') {
      defaultSenderName = '主机负责人';
    }
    const senderName = input.senderName.trim() || defaultSenderName;

    let resolvedRequestId = input.requestId?.trim();
    if ((resolvedRequestId === undefined || resolvedRequestId.length === 0) && input.replyToMessageId !== undefined) {
      resolvedRequestId = this.consumeRelayRequestId(input.replyToMessageId);
    }

    let auditSenderLabel = `AI (${senderName})`;
    if (input.sender === 'owner') {
      auditSenderLabel = `Owner (${senderName})`;
    }
    scaffoldMod.appendDailyChatMarkdown({
      baseDir: this.getNodeAuditDir(nodeId),
      senderLabel: auditSenderLabel,
      text: cleanText,
      timestamp: now,
    });

    const frame: PeerWsChatReplyFrame = {
      type: 'chat_reply',
      id: messageId,
      ...(resolvedRequestId !== undefined && resolvedRequestId.length > 0 && { requestId: resolvedRequestId }),
      botId: effectiveBotId,
      text: cleanText,
      sender: input.sender,
      senderName,
      timestamp: now,
      ...(input.replyToMessageId !== undefined && { replyToMessageId: input.replyToMessageId }),
    };

    const sock = this.activeSockets.get(nodeId);
    let delivered = false;
    if (sock !== undefined && sock.readyState === 1) {
      delivered = this.safeSendFrame(sock, frame);
    }

    if (!delivered && input.enqueueIfOffline !== false) {
      const queue = this.pendingChatOut.get(nodeId) ?? [];
      if (queue.length >= MAX_QUEUED_CHAT_OUT) {
        queue.shift();
      }
      queue.push(frame);
      this.pendingChatOut.set(nodeId, queue);
    }

    if (!this.disposed) {
      this.ctx.emit('peer-node/chat-out', {
        nodeId,
        text: cleanText,
        delivered,
        timestamp: now,
      });
    }
    return { delivered, messageId };
  }

  /**
   * 登记 Relay 协同消息 ID 到 Spoke `chat_send` 请求 ID 的有界关联表（最多保留 1000 条）。
   * @param relayMessageId Relay 协同消息主键 ID。
   * @param requestId Spoke 发来的请求追踪 ID。
   */
  private rememberRelayRequestId(relayMessageId: string, requestId: string): void {
    this.relayRequestIdByMessageId.delete(relayMessageId);
    this.relayRequestIdByMessageId.set(relayMessageId, requestId);
    if (this.relayRequestIdByMessageId.size > 1000) {
      const oldest = this.relayRequestIdByMessageId.keys().next().value;
      if (oldest !== undefined) {
        this.relayRequestIdByMessageId.delete(oldest);
      }
    }
  }

  /**
   * 按 Relay 协同消息 ID 取出并消费关联的 Spoke `requestId`。
   * @param relayMessageId Relay 协同消息主键 ID。
   * @returns 关联的 `requestId` 或 undefined。
   */
  private consumeRelayRequestId(relayMessageId: string): string | undefined {
    const key = relayMessageId.trim();
    if (key.length === 0) return undefined;

    const hit = this.relayRequestIdByMessageId.get(key);
    if (hit !== undefined) {
      this.relayRequestIdByMessageId.delete(key);
    }
    return hit;
  }

  /**
   * 通过反向 WebSocket 下发 `tool_req` 到在线友机，等待 `tool_res` 并记录脱敏审计日志 `audit-tools.jsonl`。
   * @param input 节点 ID、工具名、参数与可选超时配置（`#783`）。
   * @returns 结构化工具执行结果。
   */
  async execRemoteTool(input: ExecRemoteToolInput): Promise<ExecRemoteToolResult> {
    const nodeId = scaffoldMod.validatePeerNodeId(input.nodeId);
    const node = this.nodesById.get(nodeId);
    if (node === undefined) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${nodeId}`);
    }
    if (node.status !== 'active') {
      throw new typesMod.PeerNodeError(
        403,
        'NODE_INACTIVE',
        `友机节点 ${nodeId} 当前状态为 ${node.status}，禁止执行远程工具`,
      );
    }
    if (typeof input.tool !== 'string' || !typesMod.PEER_TOOL_NAME_SET.has(input.tool)) {
      throw new typesMod.PeerNodeError(400, 'UNSUPPORTED_TOOL', `不支持的远端工具：${String(input.tool)}`);
    }
    if (!node.allowedTools.includes(input.tool)) {
      throw new typesMod.PeerNodeError(403, 'TOOL_NOT_ALLOWED', `工具 ${input.tool} 未加入节点 ${nodeId} 授权白名单`);
    }

    const sock = this.activeSockets.get(nodeId);
    if (sock === undefined || sock.readyState !== 1) {
      throw new typesMod.PeerNodeError(503, 'NODE_OFFLINE', `友机节点 ${nodeId} 当前离线，无法执行远程工具`);
    }

    let inflightCount = 0;
    for (const pending of this.pendingToolCalls.values()) {
      if (pending.nodeId === nodeId) {
        inflightCount += 1;
      }
    }
    if (inflightCount >= MAX_INFLIGHT_TOOLS_PER_NODE) {
      throw new typesMod.PeerNodeError(429, 'TOO_MANY_INFLIGHT', '该友机并发工具调用已达上限');
    }

    let rawArgs: Record<string, unknown> = {};
    if (input.args !== undefined) {
      if (!checks.isRecord(input.args)) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'exec args 必须为 JSON 对象');
      }
      rawArgs = input.args;
    }

    let timeoutMs = DEFAULT_REMOTE_TOOL_TIMEOUT_MS;
    if (input.timeoutMs !== undefined) {
      if (typeof input.timeoutMs !== 'number' || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'timeoutMs 必须为正数');
      }
      timeoutMs = Math.max(500, Math.min(Math.floor(input.timeoutMs), MAX_REMOTE_TOOL_TIMEOUT_MS));
    }

    const callId = `ptool_${crypto.randomUUID()}`;
    const sanitizedArgs = sanitizeAuditArgs(rawArgs);
    const startedAt = Date.now();

    const execResult = await new Promise<ExecRemoteToolResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingToolCalls.has(callId)) return;

        this.pendingToolCalls.delete(callId);
        const curSock = this.activeSockets.get(nodeId);
        if (curSock !== undefined && curSock.readyState === 1) {
          this.safeSendFrame(curSock, { type: 'tool_cancel', callId, reason: 'timeout' });
        }
        resolve({
          ok: false,
          callId,
          nodeId,
          tool: input.tool,
          output: '',
          error: `远程工具执行超时（>${String(timeoutMs)}ms）`,
          durationMs: Date.now() - startedAt,
        });
      }, timeoutMs);

      this.pendingToolCalls.set(callId, {
        callId,
        nodeId,
        tool: input.tool,
        sanitizedArgs,
        startedAt,
        timer,
        resolve,
      });

      const reqFrame: PeerWsToolReqFrame = {
        type: 'tool_req',
        callId,
        tool: input.tool,
        args: rawArgs,
        timeoutMs,
      };
      const sent = this.safeSendFrame(sock, reqFrame);
      if (!sent) {
        clearTimeout(timer);
        this.pendingToolCalls.delete(callId);
        resolve({
          ok: false,
          callId,
          nodeId,
          tool: input.tool,
          output: '',
          error: 'WebSocket 发送 tool_req 失败，连接已关闭',
          durationMs: Date.now() - startedAt,
        });
      }
    });

    this.appendToolAuditEntry({
      callId,
      nodeId,
      tool: input.tool,
      args: sanitizedArgs,
      result: execResult,
    });
    return execResult;
  }

  /**
   * 读取指定友机节点的近期工具执行审计条目与对话 Markdown 日志摘要（供 Boss 查询）。
   * @param nodeId 目标节点 ID。
   * @param limit 最大返回条数（默认 50，上限 200）。
   * @returns 脱敏审计条目数组及最新每日聊天日志文件名列表。
   */
  getAuditSnapshot(nodeId: string, limit = 50): PeerNodeAuditSnapshot {
    const cleanId = scaffoldMod.validatePeerNodeId(nodeId);
    if (!this.nodesById.has(cleanId)) {
      throw new typesMod.PeerNodeError(404, 'NODE_NOT_FOUND', `未找到友机节点：${cleanId}`);
    }

    const boundedLimit = Math.max(1, Math.min(Math.floor(limit), 200));
    const auditDir = this.getNodeAuditDir(cleanId);
    const jsonlPath = path.join(auditDir, 'audit-tools.jsonl');
    const toolAudits: PeerToolAuditEntry[] = [];

    if (fs.existsSync(jsonlPath)) {
      const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/u).filter((l) => l.trim().length > 0);
      const sliced = lines.slice(-boundedLimit);
      for (const line of sliced) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (checks.isRecord(parsed)) {
            toolAudits.push(parsed as unknown as PeerToolAuditEntry);
          }
        } catch {
          //G 跳过损坏审计单行。
        }
      }
    }

    const chatFiles: string[] = [];
    let recentChatLines: string[] = [];
    if (fs.existsSync(auditDir)) {
      const entries = fs.readdirSync(auditDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && /^chat-\d{4}-\d{2}-\d{2}\.md$/u.test(entry.name)) {
          chatFiles.push(entry.name);
        }
      }
      chatFiles.sort();
      const latestFile = chatFiles[chatFiles.length - 1];
      if (latestFile !== undefined) {
        const contentLines = fs
          .readFileSync(path.join(auditDir, latestFile), 'utf8')
          .split(/\r?\n/u)
          .filter((l) => l.trim().length > 0);
        recentChatLines = contentLines.slice(-boundedLimit);
      }
    }

    return {
      nodeId: cleanId,
      toolAudits,
      chatFiles,
      recentChatLines,
    };
  }

  /**
   * 生成可直接粘贴的 Nginx HTTPS + WebSocket 反向代理配置模板（映射 `/jb-cfg/` 与 `/jb-peer/`）。
   * @param publicBaseUrl Hub 公开访问根地址（默认 `https://hub.example.com`）。
   * @returns 格式化的 Nginx `server {}` 配置块文本。
   */
  buildNginxSnippet(publicBaseUrl = 'https://hub.example.com'): string {
    let serverHost = 'hub.example.com';
    try {
      const parsed = new URL(publicBaseUrl.trim());
      if (parsed.hostname.length > 0 && SAFE_NGINX_HOST_RE.test(parsed.hostname)) {
        serverHost = parsed.hostname;
      }
    } catch {
      serverHost = 'hub.example.com';
    }

    return [
      'server {',
      '    listen 443 ssl http2;',
      `    server_name ${serverHost};`,
      '    client_max_body_size 1m;',
      '',
      '    # TLS certificates (replace with your ACME / cert paths)',
      `    ssl_certificate     /etc/letsencrypt/live/${serverHost}/fullchain.pem;`,
      `    ssl_certificate_key /etc/letsencrypt/live/${serverHost}/privkey.pem;`,
      '',
      '    # One-time / time-limited Spoke config distribution (POST redemption)',
      '    location /jb-cfg/ {',
      '        proxy_pass http://127.0.0.1:30186;',
      '        proxy_http_version 1.1;',
      '        proxy_set_header Host $host;',
      '        proxy_set_header X-Real-IP $remote_addr;',
      '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '        proxy_set_header X-Forwarded-Proto $scheme;',
      '        proxy_buffering off;',
      '    }',
      '',
      '    # Spoke outbound reverse WebSocket tunnel',
      '    location /jb-peer/ {',
      '        access_log off;',
      '        proxy_pass http://127.0.0.1:30186;',
      '        proxy_http_version 1.1;',
      '        proxy_set_header Upgrade $http_upgrade;',
      '        proxy_set_header Connection "upgrade";',
      '        proxy_set_header Authorization $http_authorization;',
      '        proxy_set_header Host $host;',
      '        proxy_set_header X-Real-IP $remote_addr;',
      '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '        proxy_set_header X-Forwarded-Proto $scheme;',
      '        proxy_buffering off;',
      '        proxy_read_timeout 3600s;',
      '        proxy_send_timeout 3600s;',
      '    }',
      '}',
    ].join('\n');
  }

  /**
   * 优雅关闭 HubService：刷盘节流状态、清理全部后台定时器、断开连接并结算所有挂起工具调用。
   */
  dispose(): void {
    if (this.lastSeenDirty) {
      this.lastSeenDirty = false;
      try {
        this.persistNodes();
      } catch {
        //G 忽略停机收尾阶段的写入异常。
      }
    }
    this.disposed = true;
    if (this.lastSeenFlushTimer !== undefined) {
      clearInterval(this.lastSeenFlushTimer);
      this.lastSeenFlushTimer = undefined;
    }
    if (this.livenessTimer !== undefined) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = undefined;
    }
    for (const [nodeId] of Array.from(this.activeSockets.entries())) {
      this.disconnectNodeSocket(nodeId, 1001, 'Hub shutting down');
    }
    this.activeSockets.clear();
    this.activeSocketCredentialIds.clear();
    this.socketAlive.clear();
    this.chatInBuckets.clear();
    for (const [callId, pending] of Array.from(this.pendingToolCalls.entries())) {
      this.pendingToolCalls.delete(callId);
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        callId,
        nodeId: pending.nodeId,
        tool: pending.tool,
        output: '',
        error: 'Hub 服务已关闭',
        durationMs: Date.now() - pending.startedAt,
      });
    }
  }

  /**
   * 处理来自 Spoke 反向 WebSocket 的单条 JSON 帧（`ping`、`pong`、`chat_in`、`tool_res`）。
   * @param nodeId 已认证节点 ID。
   * @param ws 发送该帧的连接实例。
   * @param rawData 原始报文载荷。
   */
  private handleWsMessage(nodeId: string, ws: PeerSocketLike, rawData: unknown): void {
    if (this.disposed) return;
    if (this.activeSockets.get(nodeId) !== ws) return;

    if (measureWsRawByteLength(rawData) > MAX_WS_PAYLOAD_BYTES) {
      this.disconnectNodeSocket(nodeId, 1009, 'Message too big');
      this.rejectPendingToolsForNode(nodeId, '友机 WebSocket 单帧超出 256 KiB 上限，已断开连接');
      return;
    }

    const currentNode = this.nodesById.get(nodeId);
    if (currentNode === undefined || currentNode.status !== 'active') {
      this.disconnectNodeSocket(nodeId, 4003, 'Node no longer active');
      return;
    }

    const text = decodeWsPayloadText(rawData);
    if (text.trim().length === 0) return;

    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!checks.isRecord(frame) || typeof frame.type !== 'string') return;

    this.socketAlive.set(nodeId, true);
    this.touchNodeLastSeen(nodeId);

    if (frame.type === 'ping') {
      let ts = Date.now();
      if (typeof frame.ts === 'number') {
        ts = frame.ts;
      }
      this.safeSendFrame(ws, { type: 'pong', ts });
      return;
    }
    if (frame.type === 'pong') return;

    if (frame.type === 'chat_in') {
      void this.handleChatInFrame(currentNode, frame).catch(() => undefined);
      return;
    }

    if (frame.type === 'chat_send') {
      void this.handleChatSendFrame(currentNode, ws, frame).catch(() => undefined);
      return;
    }

    if (frame.type === 'tool_res') {
      this.handleToolResultFrame(nodeId, frame);
    }
  }

  /**
   * 校验单节点 `chat_in` 入站速率限制（每 60 秒窗口最多 20 条消息）。
   * @param nodeId 友机节点 ID。
   * @param now 当前毫秒时间戳。
   * @returns 未超限允许处理返回 true。
   */
  private allowChatInByRate(nodeId: string, now: number): boolean {
    const existing = this.chatInBuckets.get(nodeId);
    if (existing === undefined || now - existing.windowStart >= CHAT_IN_RATE_WINDOW_MS) {
      this.chatInBuckets.set(nodeId, { count: 1, windowStart: now });
      return true;
    }
    if (existing.count >= CHAT_IN_MAX_PER_WINDOW) return false;

    existing.count += 1;
    return true;
  }

  /**
   * 接收友机发来的 `chat_in` 消息：执行速率限制并用 Hub 时间戳落盘每日 Markdown 日志及转入 `ctx.relay`。
   * @param node 友机节点完整记录。
   * @param rawFrame 已校验为对象的 `chat_in` 报文。
   */
  private async handleChatInFrame(node: PeerNodeRecord, rawFrame: Record<string, unknown>): Promise<void> {
    if (typeof rawFrame.text !== 'string' || rawFrame.text.trim().length === 0) return;

    const ts = Date.now();
    if (!this.allowChatInByRate(node.nodeId, ts)) return;

    const cleanText = rawFrame.text.trim().slice(0, 64_000);
    scaffoldMod.appendDailyChatMarkdown({
      baseDir: this.getNodeAuditDir(node.nodeId),
      senderLabel: `Friend (${node.displayName})`,
      text: cleanText,
      timestamp: ts,
    });

    const relaySvc = this.ctx.get('relay');
    if (relaySvc !== undefined) {
      let chatInSessionId = `ses_peer_${node.nodeId}`;
      if (node.targetBotId !== undefined && node.targetBotId.trim().length > 0) {
        chatInSessionId = buildModeAPeerSessionId(node.targetBotId, node.nodeId);
      }
      await relaySvc.enqueueInbound({
        toWorker: node.workerId,
        fromWorker: `peer:${node.nodeId}`,
        sessionId: chatInSessionId,
        text: cleanText,
        direction: 'inbound',
        createdAt: ts,
      });
    }

    if (!this.disposed) {
      this.ctx.emit('peer-node/chat-in', {
        nodeId: node.nodeId,
        workerId: node.workerId,
        text: cleanText,
        timestamp: ts,
      });
    }
  }

  /**
   * 处理 Spoke 发来的 Mode A `chat_send` 对话请求帧：
   * 1. 严格锁定 Hub 侧为该节点强绑定的 `targetBotId`（绝不信任 Spoke 传来的 `botId` 或 `sessionId`）；
   * 2. 立即回传轻量非流式 `chat_status`（`已送达远程，处理中…`）；
   * 3. 强制按确定性会话 ID `ses_peer_<targetBotId>_<nodeId>` 隔离每个好友，并为消息加注 `[<displayName>]` 身份前缀；
   * 4. 双轨执行：目标 Bot 为独占外部 AI（`exclusive_bots`）时镜像落库并入队 Relay；否则以严格访客 `TurnPolicy` 调内部 LLM 并回推 `chat_reply`。
   * @param node 已认证的友机节点记录。
   * @param ws 当前活跃 WebSocket 连接。
   * @param rawFrame 解析后的 `chat_send` 报文对象。
   */
  private async handleChatSendFrame(
    node: PeerNodeRecord,
    ws: PeerSocketLike,
    rawFrame: Record<string, unknown>,
  ): Promise<void> {
    if (typeof rawFrame.text !== 'string' || rawFrame.text.trim().length === 0) return;

    const ts = Date.now();
    let requestId = `preq_${crypto.randomUUID()}`;
    if (typeof rawFrame.requestId === 'string' && rawFrame.requestId.trim().length > 0) {
      requestId = rawFrame.requestId.trim().slice(0, 128);
    }

    if (!this.allowChatInByRate(node.nodeId, ts)) {
      const rateLimitFrame: PeerWsChatStatusFrame = {
        type: 'chat_status',
        requestId,
        status: 'failed',
        message: '发送频率过高，请稍后再试',
        timestamp: ts,
      };
      this.safeSendFrame(ws, rateLimitFrame);
      return;
    }

    //G 严格采用 Hub 节点记录中强绑定的 targetBotId，绝不信任 Spoke 传入的 botId 越权跳转其他机器人。
    const pinnedBotId = node.targetBotId?.trim() ?? '';
    if (pinnedBotId.length === 0) {
      const unboundFrame: PeerWsChatStatusFrame = {
        type: 'chat_status',
        requestId,
        status: 'failed',
        message: '远程主机尚未为该友机绑定目标机器人',
        timestamp: ts,
      };
      this.safeSendFrame(ws, unboundFrame);
      return;
    }

    const botsSvc = this.ctx.get('bots');
    const targetBot = botsSvc?.getBot(pinnedBotId);
    if (botsSvc === undefined || targetBot === undefined) {
      const missingBotFrame: PeerWsChatStatusFrame = {
        type: 'chat_status',
        requestId,
        status: 'failed',
        message: '远程目标机器人当前不可用',
        botId: pinnedBotId,
        timestamp: ts,
      };
      this.safeSendFrame(ws, missingBotFrame);
      return;
    }

    const cleanText = rawFrame.text.trim().slice(0, 64_000);
    const taggedText = `[${node.displayName}] ${cleanText}`;
    const peerSessionId = buildModeAPeerSessionId(targetBot.id, node.nodeId);

    //M 1. 立即回传轻量非流式处理中状态帧（不推 token 流）。
    const statusFrame: PeerWsChatStatusFrame = {
      type: 'chat_status',
      requestId,
      status: 'processing',
      message: '已送达远程，处理中…',
      botId: targetBot.id,
      timestamp: ts,
    };
    this.safeSendFrame(ws, statusFrame);

    scaffoldMod.appendDailyChatMarkdown({
      baseDir: this.getNodeAuditDir(node.nodeId),
      senderLabel: `Friend (${node.displayName})`,
      text: cleanText,
      timestamp: ts,
    });

    const relaySvc = this.ctx.get('relay');
    const exclusiveHelper = relaySvc?.getExclusiveHelperInfo(targetBot.id);
    const cleanNodeWorkerId = node.workerId.trim();
    const hasExplicitWorker = cleanNodeWorkerId.length > 0 && cleanNodeWorkerId !== `peer-${node.nodeId}`;

    let relayTargetWorker = exclusiveHelper?.workerId;
    let relayDisplayName = exclusiveHelper?.displayName ?? node.targetBotName ?? cleanNodeWorkerId;
    if (hasExplicitWorker) {
      relayTargetWorker = cleanNodeWorkerId;
      relayDisplayName = node.targetBotName ?? cleanNodeWorkerId;
      if (exclusiveHelper !== undefined && cleanNodeWorkerId === exclusiveHelper.workerId) {
        relayDisplayName = exclusiveHelper.displayName;
      }
    }

    const routedWorkerId = relayTargetWorker ?? node.workerId;

    if (!this.disposed) {
      this.ctx.emit('peer-node/chat-in', {
        nodeId: node.nodeId,
        workerId: routedWorkerId,
        text: taggedText,
        timestamp: ts,
      });
    }

    //M 2. 路径 1：节点显式绑定外部 Worker 或目标 Bot 由外部协同 AI（exclusive_bots）独占接管 → 镜像入独立好友会话 + 入队 Relay。
    if (relaySvc !== undefined && relayTargetWorker !== undefined) {
      try {
        const enqueued = await relaySvc.enqueueInbound({
          toWorker: relayTargetWorker,
          fromWorker: `peer:${node.nodeId}`,
          sessionId: peerSessionId,
          text: taggedText,
          direction: 'inbound',
          createdAt: ts,
        });
        this.rememberRelayRequestId(String(enqueued.id), requestId);

        await botsSvc.mirrorInboundMessage({
          sessionId: peerSessionId,
          bot: targetBot.id,
          text: taggedText,
          from: `peer:${node.nodeId}`,
          channel: 'peer',
          workspace: targetBot.workspace,
          createdAt: ts,
          owner: { ownerRole: 'boss_admin' },
          relayPending: {
            workerId: relayTargetWorker,
            displayName: relayDisplayName,
            matchedPrefix: 'peer_mode_a',
            relayMessageId: enqueued.id,
            forwardedAt: ts,
          },
        });
      } catch {
        const failFrame: PeerWsChatStatusFrame = {
          type: 'chat_status',
          requestId,
          status: 'failed',
          message: '远程协同队列转发失败，请稍后重试',
          botId: targetBot.id,
          timestamp: Date.now(),
        };
        this.safeSendFrame(ws, failFrame);
      }
      return;
    }

    //M 3. 路径 2：目标 Bot 为普通内部 LLM 机器人 → 以严格访客 TurnPolicy（无 Bash、无私有基因）执行并推回完整终态回复。
    try {
      const llmRes = await botsSvc.receiveMessage({
        bot: targetBot.id,
        sessionId: peerSessionId,
        text: taggedText,
        from: `peer:${node.nodeId}`,
        channel: 'peer',
        workspace: targetBot.workspace,
        owner: { ownerRole: 'boss_admin' },
        turnPolicy: {
          role: 'guest',
          privateContext: false,
          memoryScopes: [`peer:${node.nodeId}`],
          toolAllowlist: ['memory_search', 'load_skill'],
        },
      });
      const finalReply = llmRes.reply.trim();
      if (finalReply.length > 0) {
        this.sendChatReplyToPeer({
          nodeId: node.nodeId,
          botId: targetBot.id,
          text: finalReply,
          sender: 'assistant',
          senderName: targetBot.name,
          requestId,
          enqueueIfOffline: true,
        });
        return;
      }
      const emptyFrame: PeerWsChatStatusFrame = {
        type: 'chat_status',
        requestId,
        status: 'failed',
        message: '远程助手未返回有效回复，请稍后重试',
        botId: targetBot.id,
        timestamp: Date.now(),
      };
      this.safeSendFrame(ws, emptyFrame);
    } catch {
      const errFrame: PeerWsChatStatusFrame = {
        type: 'chat_status',
        requestId,
        status: 'failed',
        message: '远程助手处理失败，请稍后重试',
        botId: targetBot.id,
        timestamp: Date.now(),
      };
      this.safeSendFrame(ws, errFrame);
    }
  }

  /**
   * 匹配并兑现友机回传的 `tool_res` 异步挂起请求（校验归属、截断超大输出并由 Hub 计算耗时）。
   * @param nodeId 连接绑定的节点 ID。
   * @param rawFrame 已校验为对象的 `tool_res` 报文。
   */
  private handleToolResultFrame(nodeId: string, rawFrame: Record<string, unknown>): void {
    let callId = '';
    if (typeof rawFrame.callId === 'string') {
      callId = rawFrame.callId;
    }
    if (callId.length === 0) return;

    const pending = this.pendingToolCalls.get(callId);
    if (pending === undefined || pending.nodeId !== nodeId) return;

    this.pendingToolCalls.delete(callId);
    clearTimeout(pending.timer);

    const typedFrame = rawFrame as unknown as Partial<PeerWsToolResFrame>;
    let outputText = '';
    let truncated = typedFrame.truncated === true;
    if (typeof typedFrame.output === 'string') {
      if (typedFrame.output.length > MAX_TOOL_RESULT_OUTPUT_CHARS) {
        outputText = typedFrame.output.slice(0, MAX_TOOL_RESULT_OUTPUT_CHARS);
        truncated = true;
      }
      if (typedFrame.output.length <= MAX_TOOL_RESULT_OUTPUT_CHARS) {
        outputText = typedFrame.output;
      }
    }

    const durationMs = Math.max(0, Date.now() - pending.startedAt);
    pending.resolve({
      ok: typedFrame.ok === true,
      callId,
      nodeId,
      tool: pending.tool,
      output: outputText,
      ...(typeof typedFrame.error === 'string' && typedFrame.error.length > 0 && {
        error: typedFrame.error.slice(0, 4096),
      }),
      durationMs,
      ...(truncated && { truncated: true }),
    });
  }

  /**
   * 向指定节点审计文件夹追加一条经 SEC-02 脱敏的工具调用审计 JSONL 行。
   * @param input 调用 ID、节点 ID、脱敏入参及工具结果。
   */
  private appendToolAuditEntry(input: {
    readonly callId: string;                    /** 调用追踪 ID */
    readonly nodeId: string;                    /** 节点 ID */
    readonly tool: PeerToolName;                /** 工具名称 */
    readonly args: Record<string, unknown>;     /** 脱敏入参 */
    readonly result: ExecRemoteToolResult;      /** 工具执行结果 */
  }): void {
    const auditDir = this.getNodeAuditDir(input.nodeId);
    fs.mkdirSync(auditDir, { recursive: true });
    const now = Date.now();
    let rawSnippet = input.result.error ?? '';
    if (input.result.ok) {
      rawSnippet = input.result.output;
    }
    const safeSnippet = security.maskInlineSecrets(rawSnippet).slice(0, MAX_AUDIT_OUTPUT_CHARS);

    const entry: PeerToolAuditEntry = {
      timestamp: new Date(now).toISOString(),
      ts: now,
      callId: input.callId,
      nodeId: input.nodeId,
      tool: input.tool,
      args: input.args,
      ok: input.result.ok,
      durationMs: input.result.durationMs,
      outputSnippet: safeSnippet,
      ...(input.result.error !== undefined && { error: security.maskInlineSecrets(input.result.error) }),
    };

    const jsonlPath = path.join(auditDir, 'audit-tools.jsonl');
    fs.appendFileSync(jsonlPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  /**
   * 节流刷新节点 `lastSeenAt` 活跃时间戳（仅内存更新并置脏标记，由 30s 后台定时器批量落盘）。
   * @param nodeId 节点 ID。
   */
  private touchNodeLastSeen(nodeId: string): void {
    const current = this.nodesById.get(nodeId);
    if (current === undefined) return;

    const now = Date.now();
    this.nodesById.set(nodeId, { ...current, lastSeenAt: now });
    this.lastSeenDirty = true;
  }

  /**
   * 在断连或熔断前向在线友机下发 `tool_cancel` 帧，立即中止其本地正在运行的工具进程。
   * @param nodeId 目标节点 ID。
   * @param reason 取消原因说明。
   */
  private sendToolCancelForNode(nodeId: string, reason: string): void {
    const sock = this.activeSockets.get(nodeId);
    if (sock === undefined || sock.readyState !== 1) return;

    for (const pending of this.pendingToolCalls.values()) {
      if (pending.nodeId !== nodeId) {
        continue;
      }
      this.safeSendFrame(sock, {
        type: 'tool_cancel',
        callId: pending.callId,
        reason,
      });
    }
  }

  /**
   * 立即断开并清理指定友机节点的活跃 WebSocket 连接。
   * @param nodeId 目标节点 ID。
   * @param code WS 关闭状态码。
   * @param reason 关闭原因文本。
   */
  private disconnectNodeSocket(nodeId: string, code: number, reason: string): void {
    this.socketAlive.delete(nodeId);
    this.activeSocketCredentialIds.delete(nodeId);
    const sock = this.activeSockets.get(nodeId);
    if (sock === undefined) return;

    this.activeSockets.delete(nodeId);
    try {
      sock.close(code, reason);
    } catch {
      //G 忽略已断开的异常。
    }
    try {
      sock.terminate?.();
    } catch {
      //G 忽略平台实现差异。
    }
  }

  /**
   * 立即结算并拒收指定节点名下全部未决的远程工具等待 Promise，防止连接中断后无限挂起。
   * @param nodeId 目标节点 ID。
   * @param errorText 返回给调用方的中文故障说明。
   */
  private rejectPendingToolsForNode(nodeId: string, errorText: string): void {
    for (const [callId, pending] of this.pendingToolCalls.entries()) {
      if (pending.nodeId !== nodeId) {
        continue;
      }
      this.pendingToolCalls.delete(callId);
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        callId,
        nodeId,
        tool: pending.tool,
        output: '',
        error: errorText,
        durationMs: Date.now() - pending.startedAt,
      });
    }
  }

  /**
   * 安全发送 JSON WebSocket 帧，遇到已失效套接字时静默返回 false。
   * @param ws 底层 WebSocket 句柄。
   * @param frame 待编码发送的协议帧。
   * @returns 发送成功返回 true。
   */
  private safeSendFrame(ws: PeerSocketLike, frame: PeerWsFrame): boolean {
    if (ws.readyState !== 1) return false;

    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
}
